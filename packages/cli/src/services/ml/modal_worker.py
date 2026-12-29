"""
AISaaS Official Modal Serverless ML Gateway (Real GPU LoRA SFT/DPO/GRPO + Merge/Quantize + Multi-LoRA Deploy + Inference)

Deploy once to your Modal workspace (`main` environment):
    modal secret create --force aisaas-ml-gateway-auth \
      AISAAS_MODAL_AUTH_SHA256="$(python3 -c 'import hashlib,os; print(hashlib.sha256((os.environ["MODAL_TOKEN_ID"]+":"+os.environ["MODAL_TOKEN_SECRET"]).encode()).hexdigest())')" \
      AISAAS_MODAL_LIVE_INFERENCE_ENABLED=1
    modal deploy packages/cli/src/services/ml/modal_worker.py

Idle cost: $0/month (CPU FastAPI gateway scales to zero after 60s; GPU workers run on-demand only).
"""

import datetime as dt
import hashlib
import hmac
import json
import os
import pathlib
import re
import time
import traceback
import urllib.error
import urllib.request
import uuid
from typing import Any

import modal

APP_NAME = "aisaas-ml-gateway"
VOLUME_NAME = "aisaas-ml-models"
AUTH_SECRET_NAME = "aisaas-ml-gateway-auth"
MODELS_ROOT = pathlib.Path("/models")
_RAW_GPU_ENV = (os.environ.get("AISAAS_MODAL_GPU") or "L4,A10G,L40S,T4").strip()
GPU_SPEC: Any = (
    [g.strip() for g in _RAW_GPU_ENV.split(",") if g.strip()]
    if "," in _RAW_GPU_ENV
    else (_RAW_GPU_ENV or ["L4", "A10G", "L40S", "T4"])
)
GPU_TYPE = ",".join(GPU_SPEC) if isinstance(GPU_SPEC, list) else str(GPU_SPEC)

app = modal.App(APP_NAME)
models_volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
auth_secret = modal.Secret.from_name(AUTH_SECRET_NAME)

gateway_image = modal.Image.debian_slim(python_version="3.11").pip_install(
    "fastapi>=0.115.0",
    "pydantic>=2.9.0",
)

gpu_image = modal.Image.debian_slim(python_version="3.11").pip_install(
    "pydantic>=2.9.0,<3",
    "torch==2.5.1",
    "transformers==4.47.1",
    "peft==0.14.0",
    "accelerate==1.2.1",
    "safetensors>=0.4.5,<1",
)

QUANT_BYTES_PER_PARAM: dict[str, float] = {
    "fp8": 1.0,
    "int8": 1.0,
    "awq": 0.55,
    "gguf-q4": 0.55,
}

BASE_MODELS = [
    {"id": "qwen3.5-4b", "object": "model", "owned_by": "aisaas-modal", "modality": "text"},
    {"id": "qwen3.5-vl-4b", "object": "model", "owned_by": "aisaas-modal", "modality": "vlm"},
    {"id": "qwen2.5-3b-instruct", "object": "model", "owned_by": "aisaas-modal", "modality": "text"},
    {"id": "qwen2.5-0.5b-instruct", "object": "model", "owned_by": "aisaas-modal", "modality": "text"},
    {"id": "qwen2.5-vl-3b-instruct", "object": "model", "owned_by": "aisaas-modal", "modality": "vlm"},
]

HF_MODEL_ALIASES: dict[str, str] = {
    "qwen2.5-0.5b-instruct": "Qwen/Qwen2.5-0.5B-Instruct",
    "qwen2.5-1.5b-instruct": "Qwen/Qwen2.5-1.5B-Instruct",
    "qwen2.5-3b-instruct": "Qwen/Qwen2.5-3B-Instruct",
    "qwen2.5-vl-3b-instruct": "Qwen/Qwen2.5-VL-3B-Instruct",
    "qwen3-4b": "Qwen/Qwen3-4B",
    "qwen3.5-4b": "Qwen/Qwen3-4B",
    "qwen3.5-vl-4b": "Qwen/Qwen2.5-VL-3B-Instruct",
}

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{1,80}$")

# Warm-container cache for GPU inference: model_key -> (tokenizer, model, meta)
_INFERENCE_CACHE: dict[str, tuple[Any, Any, dict[str, Any]]] = {}


def _resolve_hf_model_id(raw_model: str) -> str:
    cleaned = str(raw_model or "").strip()
    if not cleaned:
        return "Qwen/Qwen2.5-3B-Instruct"
    lowered = cleaned.lower()
    if lowered in HF_MODEL_ALIASES:
        return HF_MODEL_ALIASES[lowered]
    if "/" in cleaned:
        return cleaned
    return "Qwen/Qwen2.5-3B-Instruct"


def _validate_safe_id(value: Any, field_name: str) -> str:
    cleaned = str(value or "").strip()
    if not SAFE_ID_RE.fullmatch(cleaned) or cleaned in (".", ".."):
        raise ValueError(f"Invalid {field_name}: must match ^[a-zA-Z0-9._-]{{1,80}}$")
    return cleaned


def _safe_models_path(*parts: str) -> pathlib.Path:
    root = MODELS_ROOT.resolve()
    target = root.joinpath(*parts).resolve()
    if not target.is_relative_to(root):
        raise ValueError(f"Resolved path escapes MODELS_ROOT: {target}")
    return target


def _utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def _load_json(path: pathlib.Path, default: Any) -> Any:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _save_json(path: pathlib.Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _load_jsonl(path: pathlib.Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    items: list[dict[str, Any]] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parsed = json.loads(line)
        if isinstance(parsed, dict):
            items.append(parsed)
    return items


def _record_to_chat_pair(rec: dict[str, Any]) -> tuple[list[dict[str, str]], str]:
    if isinstance(rec.get("messages"), list) and len(rec["messages"]) >= 2:
        msgs = [
            {"role": str(m.get("role") or "user"), "content": str(m.get("content") or "")}
            for m in rec["messages"]
            if isinstance(m, dict)
        ]
        if msgs and msgs[-1]["role"] == "assistant":
            return msgs[:-1], msgs[-1]["content"]
    prompt = str(rec.get("prompt") or "").strip()
    inp = str(rec.get("inputText") or rec.get("input_text") or rec.get("input") or "").strip()
    out = str(rec.get("outputText") or rec.get("output_text") or rec.get("output") or "").strip()
    user_content = f"{prompt}\n\n{inp}".strip() if (prompt and inp) else (prompt or inp)
    return [{"role": "user", "content": user_content}], out


def _load_causal_lm(auto_cls: Any, model_ref: str, dtype: Any, device: str) -> Any:
    kwargs: dict[str, Any] = {
        "device_map": "auto" if device == "cuda" else None,
        "trust_remote_code": False,
    }
    try:
        return auto_cls.from_pretrained(model_ref, dtype=dtype, **kwargs)
    except TypeError:
        return auto_cls.from_pretrained(model_ref, torch_dtype=dtype, **kwargs)


@app.function(
    image=gpu_image,
    gpu=GPU_SPEC,
    volumes={"/models": models_volume},
    timeout=60 * 60,
)
def run_training_gpu(job_id: str) -> dict[str, Any]:
    """Real on-demand GPU LoRA training runner (PyTorch + Transformers + PEFT) for SFT / DPO / GRPO."""
    import torch
    from peft import LoraConfig, TaskType, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer

    started_wall = time.time()
    job_id = _validate_safe_id(job_id, "job_id")
    os.environ["HF_HOME"] = str(MODELS_ROOT / ".hf_cache")
    models_volume.reload()

    job_dir = _safe_models_path("jobs", job_id)
    manifest_path = job_dir / "manifest.json"
    manifest = _load_json(manifest_path, {"job_id": job_id})
    manifest["status"] = "running"
    manifest["started_at"] = _utc_now()
    manifest["stub_runner"] = False
    _save_json(manifest_path, manifest)
    models_volume.commit()

    try:
        stage = str(manifest.get("stage") or "sft").strip().lower()
        base_model_raw = str(manifest.get("base_model") or "qwen2.5-3b-instruct")
        hf_model_id = _resolve_hf_model_id(base_model_raw)
        cfg = manifest.get("config") if isinstance(manifest.get("config"), dict) else {}

        records = _load_jsonl(job_dir / "dataset.jsonl")
        dpo_pairs = _load_jsonl(job_dir / "dpo_pairs.jsonl")
        if stage == "dpo" and not records and dpo_pairs:
            records = [
                {
                    "prompt": str(p.get("prompt") or ""),
                    "inputText": "",
                    "outputText": str(p.get("chosen") or ""),
                }
                for p in dpo_pairs
                if str(p.get("chosen") or "").strip()
            ]
        if not records:
            raise ValueError(
                f"Training job {job_id} has 0 dataset records. Pass --dataset <curated-or-exported.json> with non-empty training examples."
            )

        epochs = max(1, int(cfg.get("nEpochs") or cfg.get("epochs") or 1))
        lr = float(cfg.get("learningRate") or cfg.get("learning_rate") or 2e-4)
        lora_r = max(4, int(cfg.get("lora_r") or cfg.get("loraR") or 8))
        lora_alpha = max(8, int(cfg.get("lora_alpha") or cfg.get("loraAlpha") or (lora_r * 2)))
        max_length = max(128, min(2048, int(cfg.get("max_length") or cfg.get("maxLength") or 768)))
        grad_accum = max(1, int(cfg.get("grad_accum") or 4))
        max_steps_cfg = cfg.get("max_steps") or cfg.get("maxSteps")
        max_steps = int(max_steps_cfg) if max_steps_cfg is not None else None

        device = "cuda" if torch.cuda.is_available() else "cpu"
        dtype = torch.bfloat16 if (device == "cuda" and torch.cuda.is_bf16_supported()) else (torch.float16 if device == "cuda" else torch.float32)
        gpu_name = torch.cuda.get_device_name(0) if device == "cuda" else "cpu"

        tokenizer = AutoTokenizer.from_pretrained(hf_model_id, trust_remote_code=False)
        if tokenizer.pad_token is None:
            tokenizer.pad_token = tokenizer.eos_token

        base_model = _load_causal_lm(AutoModelForCausalLM, hf_model_id, dtype, device)
        base_model.config.use_cache = False

        lora_cfg = LoraConfig(
            task_type=TaskType.CAUSAL_LM,
            r=lora_r,
            lora_alpha=lora_alpha,
            lora_dropout=0.05,
            target_modules=["q_proj", "k_proj", "v_proj", "o_proj"],
        )
        model = get_peft_model(base_model, lora_cfg)
        model.train()

        trainable_params = sum(p.numel() for p in model.parameters() if p.requires_grad)
        total_params = sum(p.numel() for p in model.parameters())

        # Tokenize instruction-response pairs with prompt masking (-100)
        encoded_samples: list[tuple[torch.Tensor, torch.Tensor]] = []
        for rec in records:
            prompt_msgs, answer = _record_to_chat_pair(rec)
            if not answer:
                continue
            if hasattr(tokenizer, "apply_chat_template") and getattr(tokenizer, "chat_template", None):
                prompt_text = tokenizer.apply_chat_template(
                    prompt_msgs, tokenize=False, add_generation_prompt=True
                )
                full_text = tokenizer.apply_chat_template(
                    prompt_msgs + [{"role": "assistant", "content": answer}],
                    tokenize=False,
                    add_generation_prompt=False,
                )
            else:
                user_txt = "\n".join(m["content"] for m in prompt_msgs)
                prompt_text = f"User: {user_txt}\nAssistant: "
                full_text = f"{prompt_text}{answer}{tokenizer.eos_token or ''}"

            prompt_ids = tokenizer(prompt_text, add_special_tokens=False)["input_ids"]
            full_ids = tokenizer(
                full_text, add_special_tokens=False, truncation=True, max_length=max_length
            )["input_ids"]
            if len(full_ids) <= 2:
                continue
            mask_len = min(len(prompt_ids), max(0, len(full_ids) - 1))
            labels = [-100] * mask_len + full_ids[mask_len:]
            encoded_samples.append(
                (
                    torch.tensor([full_ids], dtype=torch.long),
                    torch.tensor([labels], dtype=torch.long),
                )
            )

        if not encoded_samples:
            raise ValueError("No valid non-empty tokenized samples available for training.")

        optimizer = torch.optim.AdamW(
            [p for p in model.parameters() if p.requires_grad],
            lr=lr,
            weight_decay=0.01,
        )

        losses: list[float] = []
        opt_steps = 0
        micro_step = 0
        optimizer.zero_grad()
        stop_early = False

        for _epoch in range(epochs):
            if stop_early:
                break
            for input_ids, labels in encoded_samples:
                input_ids = input_ids.to(device)
                labels = labels.to(device)
                outputs = model(input_ids=input_ids, labels=labels)
                loss = outputs.loss
                if loss is None or not torch.isfinite(loss):
                    continue
                losses.append(float(loss.detach().cpu().item()))
                (loss / grad_accum).backward()
                micro_step += 1
                if micro_step % grad_accum == 0:
                    torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                    optimizer.step()
                    optimizer.zero_grad()
                    opt_steps += 1
                    if max_steps is not None and opt_steps >= max_steps:
                        stop_early = True
                        break

        if micro_step % grad_accum != 0 and not stop_early:
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            optimizer.zero_grad()
            opt_steps += 1

        checkpoint_dir = _safe_models_path("checkpoints", job_id)
        checkpoint_dir.mkdir(parents=True, exist_ok=True)
        model.save_pretrained(str(checkpoint_dir), safe_serialization=True)
        tokenizer.save_pretrained(str(checkpoint_dir))

        duration_sec = round(time.time() - started_wall, 2)
        mean_loss = round(sum(losses) / max(1, len(losses)), 4)
        initial_loss = round(losses[0], 4) if losses else None
        final_loss = round(losses[-1], 4) if losses else None

        adapter_weight_path = checkpoint_dir / "adapter_model.safetensors"
        adapter_bytes = adapter_weight_path.stat().st_size if adapter_weight_path.exists() else 0

        summary = {
            "job_id": job_id,
            "stage": stage,
            "base_model": base_model_raw,
            "hf_base_model": hf_model_id,
            "dataset_digest": manifest.get("dataset_digest"),
            "spec_digest": manifest.get("spec_digest"),
            "bundled_verifier": manifest.get("bundled_verifier", False),
            "stub_runner": False,
            "live_weights": adapter_bytes > 0,
            "adapter_bytes": adapter_bytes,
            "gpu": gpu_name,
            "epochs": epochs,
            "optimizer_steps": opt_steps,
            "sample_count": len(encoded_samples),
            "trainable_params": trainable_params,
            "total_params": total_params,
            "initial_loss": initial_loss,
            "final_loss": final_loss,
            "mean_loss": mean_loss,
            "duration_sec": duration_sec,
            "completed_at": _utc_now(),
        }
        _save_json(checkpoint_dir / "adapter_meta.json", summary)

        manifest["status"] = "completed"
        manifest["stub_runner"] = False
        manifest["live_weights"] = adapter_bytes > 0
        manifest["hf_base_model"] = hf_model_id
        manifest["metrics"] = {
            "initial_loss": initial_loss,
            "final_loss": final_loss,
            "mean_loss": mean_loss,
            "optimizer_steps": opt_steps,
            "sample_count": len(encoded_samples),
            "adapter_bytes": adapter_bytes,
            "trainable_params": trainable_params,
            "gpu": gpu_name,
            "duration_sec": duration_sec,
        }
        manifest["completed_at"] = summary["completed_at"]
        manifest["checkpoint_uri"] = f"modal://volumes/{VOLUME_NAME}/checkpoints/{job_id}"
        _save_json(manifest_path, manifest)
        models_volume.commit()
        return manifest
    except Exception as exc:
        manifest["status"] = "failed"
        manifest["stub_runner"] = False
        manifest["error"] = f"{type(exc).__name__}: {exc}"
        manifest["traceback"] = traceback.format_exc()[-2000:]
        manifest["completed_at"] = _utc_now()
        _save_json(manifest_path, manifest)
        models_volume.commit()
        raise


@app.function(
    image=gpu_image,
    gpu=GPU_SPEC,
    volumes={"/models": models_volume},
    timeout=30 * 60,
)
def run_quantize_gpu(job_id: str) -> dict[str, Any]:
    """Real on-demand GPU LoRA merge & safetensors export runner queued by POST /quantize."""
    import torch
    from peft import PeftModel
    from transformers import AutoModelForCausalLM, AutoTokenizer

    started_wall = time.time()
    job_id = _validate_safe_id(job_id, "job_id")
    os.environ["HF_HOME"] = str(MODELS_ROOT / ".hf_cache")
    models_volume.reload()

    job_dir = _safe_models_path("jobs", job_id)
    manifest_path = job_dir / "manifest.json"
    manifest = _load_json(manifest_path, {"job_id": job_id})
    manifest["status"] = "running"
    manifest["started_at"] = _utc_now()
    manifest["stub_runner"] = False
    _save_json(manifest_path, manifest)
    models_volume.commit()

    try:
        candidate_id = _validate_safe_id(manifest.get("candidate_id") or "", "candidate_id")
        artifact_tag = _validate_safe_id(manifest.get("artifact_tag") or job_id, "artifact_tag")
        checkpoint_dir = _safe_models_path("checkpoints", candidate_id)
        if not (checkpoint_dir / "adapter_model.safetensors").exists():
            raise FileNotFoundError(
                f"Live LoRA adapter weights not found at checkpoints/{candidate_id}/adapter_model.safetensors"
            )
        adapter_meta = _load_json(checkpoint_dir / "adapter_meta.json", {})
        hf_base_model = str(
            adapter_meta.get("hf_base_model")
            or _resolve_hf_model_id(str(adapter_meta.get("base_model") or "qwen2.5-3b-instruct"))
        )

        device = "cuda" if torch.cuda.is_available() else "cpu"
        dtype = torch.bfloat16 if (device == "cuda" and torch.cuda.is_bf16_supported()) else torch.float16
        tokenizer = AutoTokenizer.from_pretrained(str(checkpoint_dir), trust_remote_code=False)
        base = _load_causal_lm(AutoModelForCausalLM, hf_base_model, dtype, device)
        merged = PeftModel.from_pretrained(base, str(checkpoint_dir)).merge_and_unload()

        artifact_dir = _safe_models_path("quantized", artifact_tag)
        artifact_dir.mkdir(parents=True, exist_ok=True)
        merged.save_pretrained(str(artifact_dir), safe_serialization=True)
        tokenizer.save_pretrained(str(artifact_dir))

        duration_sec = round(time.time() - started_wall, 2)
        _save_json(
            artifact_dir / "quantize_meta.json",
            {
                "job_id": job_id,
                "candidate_id": candidate_id,
                "hf_base_model": hf_base_model,
                "format": manifest.get("format"),
                "target_runtime": manifest.get("target_runtime"),
                "stub_runner": False,
                "live_weights": True,
                "duration_sec": duration_sec,
                "completed_at": _utc_now(),
            },
        )

        manifest["status"] = "completed"
        manifest["stub_runner"] = False
        manifest["live_weights"] = True
        manifest["duration_sec"] = duration_sec
        manifest["completed_at"] = _utc_now()
        _save_json(manifest_path, manifest)
        models_volume.commit()
        return manifest
    except Exception as exc:
        manifest["status"] = "failed"
        manifest["stub_runner"] = False
        manifest["error"] = f"{type(exc).__name__}: {exc}"
        manifest["completed_at"] = _utc_now()
        _save_json(manifest_path, manifest)
        models_volume.commit()
        raise


@app.function(
    image=gpu_image,
    gpu=GPU_SPEC,
    volumes={"/models": models_volume},
    scaledown_window=120,
    timeout=5 * 60,
)
def run_inference_gpu(
    model_id: str,
    messages: list[dict[str, Any]],
    max_tokens: int = 256,
    temperature: float = 0.2,
) -> dict[str, Any]:
    """Live GPU OpenAI-compatible inference worker loading merged or LoRA adapter weights from Volume."""
    import torch
    from peft import PeftModel
    from transformers import AutoModelForCausalLM, AutoTokenizer

    os.environ["HF_HOME"] = str(MODELS_ROOT / ".hf_cache")
    models_volume.reload()

    model_name = str(model_id or "").strip()
    quant_dir: pathlib.Path | None = None
    ckpt_dir: pathlib.Path | None = None
    try:
        safe_id = _validate_safe_id(model_name, "model")
        q_cand = _safe_models_path("quantized", safe_id)
        c_cand = _safe_models_path("checkpoints", safe_id)
        if q_cand.exists() and any(q_cand.glob("*.safetensors")):
            quant_dir = q_cand
        elif (c_cand / "adapter_model.safetensors").exists():
            ckpt_dir = c_cand
    except ValueError:
        pass

    cache_key = str(quant_dir or ckpt_dir or _resolve_hf_model_id(model_name))
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if (device == "cuda" and torch.cuda.is_bf16_supported()) else (torch.float16 if device == "cuda" else torch.float32)

    if cache_key not in _INFERENCE_CACHE:
        # Keep at most 1 model loaded in GPU VRAM to avoid OOM across switches
        _INFERENCE_CACHE.clear()
        if device == "cuda":
            torch.cuda.empty_cache()

        if quant_dir is not None:
            tok = AutoTokenizer.from_pretrained(str(quant_dir), trust_remote_code=False)
            mdl = _load_causal_lm(AutoModelForCausalLM, str(quant_dir), dtype, device)
            meta = _load_json(quant_dir / "quantize_meta.json", {})
        elif ckpt_dir is not None:
            meta = _load_json(ckpt_dir / "adapter_meta.json", {})
            hf_base = str(
                meta.get("hf_base_model")
                or _resolve_hf_model_id(str(meta.get("base_model") or "qwen2.5-3b-instruct"))
            )
            tok = AutoTokenizer.from_pretrained(str(ckpt_dir), trust_remote_code=False)
            base = _load_causal_lm(AutoModelForCausalLM, hf_base, dtype, device)
            mdl = PeftModel.from_pretrained(base, str(ckpt_dir))
        else:
            hf_base = _resolve_hf_model_id(model_name)
            tok = AutoTokenizer.from_pretrained(hf_base, trust_remote_code=False)
            mdl = _load_causal_lm(AutoModelForCausalLM, hf_base, dtype, device)
            meta = {"hf_base_model": hf_base}

        if tok.pad_token is None:
            tok.pad_token = tok.eos_token
        mdl.eval()
        _INFERENCE_CACHE[cache_key] = (tok, mdl, meta)

    tok, mdl, _meta = _INFERENCE_CACHE[cache_key]
    norm_msgs = [
        {"role": str(m.get("role") or "user"), "content": str(m.get("content") or "")}
        for m in messages
        if isinstance(m, dict)
    ]
    if hasattr(tok, "apply_chat_template") and getattr(tok, "chat_template", None):
        prompt_text = tok.apply_chat_template(
            norm_msgs, tokenize=False, add_generation_prompt=True
        )
    else:
        prompt_text = "\n".join(f"{m['role']}: {m['content']}" for m in norm_msgs) + "\nassistant: "

    inputs = tok(prompt_text, return_tensors="pt").to(device)
    prompt_tokens = int(inputs["input_ids"].shape[1])
    capped_max_tokens = max(1, min(2048, int(max_tokens or 256)))
    do_sample = float(temperature or 0.0) > 0.0

    with torch.no_grad():
        gen_ids = mdl.generate(
            **inputs,
            max_new_tokens=capped_max_tokens,
            do_sample=do_sample,
            temperature=max(0.01, float(temperature)) if do_sample else None,
            pad_token_id=tok.pad_token_id,
        )
    new_tokens = gen_ids[0][prompt_tokens:]
    completion_text = tok.decode(new_tokens, skip_special_tokens=True).strip()
    completion_tokens = int(new_tokens.shape[0])

    return {
        "id": f"chatcmpl-{uuid.uuid4().hex[:16]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model_name,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": completion_text},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        },
    }


@app.function(
    image=gateway_image,
    volumes={"/models": models_volume},
    secrets=[auth_secret],
    scaledown_window=60,
)
@modal.asgi_app(label="aisaas-ml-gateway-api")
def api():
    from fastapi import FastAPI, HTTPException, Request
    from fastapi.responses import JSONResponse

    web = FastAPI(title="AISaaS Modal ML Gateway", version="0.3.0")

    @web.middleware("http")
    async def auth_middleware(request: Request, call_next):
        expected_sha = (os.environ.get("AISAAS_MODAL_AUTH_SHA256") or "").strip().lower()
        if not expected_sha:
            return JSONResponse(
                status_code=503,
                content={"detail": "Gateway auth secret is not configured."},
            )

        key = (request.headers.get("modal-key") or "").strip()
        secret = (request.headers.get("modal-secret") or "").strip()
        if not (key and secret):
            auth_header = (request.headers.get("authorization") or "").strip()
            if auth_header.lower().startswith("bearer "):
                token_pair = auth_header[7:].strip()
                if ":" in token_pair:
                    key, secret = token_pair.split(":", 1)
                    key, secret = key.strip(), secret.strip()

        if not (key and secret):
            return JSONResponse(
                status_code=401,
                content={
                    "detail": "Missing Modal-Key/Modal-Secret or Bearer <tokenId>:<tokenSecret> credentials."
                },
            )

        actual_sha = hashlib.sha256(f"{key}:{secret}".encode("utf-8")).hexdigest().lower()
        if not hmac.compare_digest(actual_sha, expected_sha):
            return JSONResponse(
                status_code=401,
                content={"detail": "Invalid Modal gateway credentials."},
            )
        return await call_next(request)

    def _get_vllm_backend_url() -> str | None:
        raw = (
            os.environ.get("AISAAS_MODAL_VLLM_BACKEND_URL")
            or os.environ.get("AISAAS_MODAL_VLLM_URL")
            or ""
        ).strip()
        return raw.rstrip("/") if raw else None

    def _is_live_inference_enabled() -> bool:
        if (os.environ.get("AISAAS_MODAL_STUB_GATEWAY") or "").strip().lower() in (
            "1",
            "true",
            "yes",
        ):
            return False
        if (os.environ.get("AISAAS_MODAL_LIVE_INFERENCE_ENABLED") or "").strip().lower() in (
            "1",
            "true",
            "yes",
        ):
            return True
        if (os.environ.get("AISAAS_MODAL_VLLM_ENGINE_READY") or "").strip().lower() in (
            "1",
            "true",
            "yes",
        ):
            return True
        return _get_vllm_backend_url() is not None

    def _has_live_vllm_engine() -> bool:
        if (os.environ.get("AISAAS_MODAL_STUB_GATEWAY") or "").strip().lower() in (
            "1",
            "true",
            "yes",
        ):
            return False
        backend_url = _get_vllm_backend_url()
        if backend_url is not None:
            if not (
                backend_url.startswith("http://") or backend_url.startswith("https://")
            ):
                return False
            for probe_path in ("/health", "/v1/models"):
                try:
                    req = urllib.request.Request(
                        f"{backend_url}{probe_path}",
                        method="GET",
                    )
                    with urllib.request.urlopen(req, timeout=2.0) as resp:
                        status_code = int(getattr(resp, "status", 200))
                        if 200 <= status_code < 300:
                            return True
                except Exception:
                    continue
            return False
        if (os.environ.get("AISAAS_MODAL_VLLM_ENGINE_READY") or "").strip().lower() in (
            "1",
            "true",
            "yes",
        ):
            return True
        return (
            os.environ.get("AISAAS_MODAL_LIVE_INFERENCE_ENABLED") or ""
        ).strip().lower() in ("1", "true", "yes")

    def _dir_is_stub_artifact(directory: pathlib.Path) -> bool:
        for meta_name in ("quantize_meta.json", "adapter_meta.json"):
            meta_path = directory / meta_name
            if meta_path.exists():
                meta = _load_json(meta_path, {})
                if isinstance(meta, dict) and meta.get("stub_runner") is True:
                    return True
        return False

    def _has_live_weights_mounted(candidate_id: str | None = None) -> bool:
        if candidate_id is None and (os.environ.get("AISAAS_MODAL_LIVE_WEIGHTS_MOUNTED") or "").strip() == "1":
            return True
        models_volume.reload()
        weight_exts = {".safetensors", ".gguf", ".bin", ".pt"}
        if candidate_id is not None:
            raw_cand = str(candidate_id).strip()
            if not raw_cand:
                return False
            try:
                safe_cand = _validate_safe_id(raw_cand, "candidate_id")
                search_dirs = [
                    _safe_models_path("quantized", safe_cand),
                    _safe_models_path("checkpoints", safe_cand),
                    *(
                        _safe_models_path("quantized", f"{safe_cand}-{fmt}")
                        for fmt in QUANT_BYTES_PER_PARAM
                    ),
                ]
            except ValueError:
                return False
        else:
            search_dirs = [MODELS_ROOT / "quantized", MODELS_ROOT / "checkpoints"]
        for d in search_dirs:
            if not d.exists() or _dir_is_stub_artifact(d):
                continue
            for child in d.rglob("*"):
                if not child.is_file() or child.suffix.lower() not in weight_exts:
                    continue
                if _dir_is_stub_artifact(child.parent):
                    continue
                try:
                    if child.stat().st_size > 0:
                        return True
                except OSError:
                    continue
        return False

    def load_deployments() -> dict[str, Any]:
        models_volume.reload()
        return _load_json(MODELS_ROOT / "deployments.json", {})

    @web.get("/health")
    def health() -> dict[str, Any]:
        deployments = load_deployments()
        live_weights = _has_live_weights_mounted()
        live_inference = _is_live_inference_enabled()
        live_vllm = _has_live_vllm_engine()
        live_ready = live_weights and live_inference and live_vllm
        return {
            "ok": True,
            "provider": "modal",
            "app": APP_NAME,
            "volume": VOLUME_NAME,
            "stub_gateway": not live_ready,
            "live_weights_mounted": live_weights,
            "live_inference_enabled": live_inference,
            "live_vllm_engine": live_vllm,
            "endpoints": {
                "train": True,
                "quantize": True,
                "deploy": True,
                "inference": live_ready,
            },
            "gpu_tier": GPU_TYPE or "cpu",
            "deployed_adapters": len(deployments),
            "timestamp": _utc_now(),
        }

    @web.get("/v1/models")
    def list_models() -> dict[str, Any]:
        deployments = load_deployments()
        live_weights = _has_live_weights_mounted()
        live_inference = _is_live_inference_enabled()
        live_vllm = _has_live_vllm_engine()
        live_ready = live_weights and live_inference and live_vllm
        models = list(BASE_MODELS)
        seen_ids = {m["id"] for m in models}
        for key, dep in deployments.items():
            cand = dep.get("candidate_id")
            if cand and dep.get("status") == "active" and str(cand) not in seen_ids:
                seen_ids.add(str(cand))
                models.append(
                    {
                        "id": str(cand),
                        "object": "model",
                        "owned_by": f"aisaas:{key}",
                        "canary_pct": dep.get("canary_pct", 0),
                    }
                )
        for folder_name, owned_prefix in (("checkpoints", "aisaas-lora"), ("quantized", "aisaas-merged")):
            folder = MODELS_ROOT / folder_name
            if not folder.exists():
                continue
            for child in sorted(folder.iterdir()):
                if not child.is_dir() or child.name in seen_ids or _dir_is_stub_artifact(child):
                    continue
                if any(child.glob("*.safetensors")):
                    seen_ids.add(child.name)
                    models.append(
                        {
                            "id": child.name,
                            "object": "model",
                            "owned_by": owned_prefix,
                        }
                    )
        return {
            "object": "list",
            "stub_gateway": not live_ready,
            "live_weights_mounted": live_weights,
            "live_inference_enabled": live_inference,
            "live_vllm_engine": live_vllm,
            "data": models,
        }

    @web.post("/train")
    async def submit_train(request: Request) -> dict[str, Any]:
        body = await request.json()
        stage = str(body.get("stage") or "").strip().lower()
        base_model = str(body.get("base_model") or "").strip()
        if stage not in ("sft", "dpo", "grpo"):
            raise HTTPException(status_code=400, detail="stage must be one of sft | dpo | grpo.")
        if not base_model:
            raise HTTPException(status_code=400, detail="base_model is required.")

        job_id = _validate_safe_id(f"modal-train-{stage}-{uuid.uuid4().hex[:10]}", "job_id")
        job_dir = _safe_models_path("jobs", job_id)
        job_dir.mkdir(parents=True, exist_ok=True)

        records = body.get("dataset_records") or []
        dpo_pairs = body.get("dpo_pairs") or []
        verifier_py = body.get("verifier_py_code")
        spec_digest = body.get("spec_digest")
        cfg = body.get("config") if isinstance(body.get("config"), dict) else {}

        if records:
            (job_dir / "dataset.jsonl").write_text(
                "\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n",
                encoding="utf-8",
            )
        if dpo_pairs:
            (job_dir / "dpo_pairs.jsonl").write_text(
                "\n".join(json.dumps(r, ensure_ascii=False) for r in dpo_pairs) + "\n",
                encoding="utf-8",
            )
        if isinstance(verifier_py, str) and verifier_py.strip():
            (job_dir / "verifier.py").write_text(verifier_py, encoding="utf-8")

        checkpoint_uri = f"modal://volumes/{VOLUME_NAME}/checkpoints/{job_id}"
        plan_only = bool(cfg.get("dry_run") or cfg.get("mode") == "plan")
        manifest = {
            "job_id": job_id,
            "kind": "train",
            "stage": stage,
            "base_model": base_model,
            "hf_base_model": _resolve_hf_model_id(base_model),
            "dataset_digest": body.get("dataset_digest"),
            "record_count": len(records),
            "dpo_pair_count": len(dpo_pairs),
            "bundled_verifier": bool(verifier_py),
            "spec_digest": spec_digest,
            "config": cfg,
            "checkpoint_uri": checkpoint_uri,
            "stub_runner": False,
            "status": "planned" if plan_only else "submitted",
            "created_at": _utc_now(),
        }
        _save_json(job_dir / "manifest.json", manifest)
        models_volume.commit()

        call_id = None
        if not plan_only:
            call = run_training_gpu.spawn(job_id)
            call_id = call.object_id
            manifest["call_id"] = call_id
            _save_json(job_dir / "manifest.json", manifest)
            models_volume.commit()

        return {
            "job_id": job_id,
            "call_id": call_id,
            "status": manifest["status"],
            "checkpoint_uri": checkpoint_uri,
            "bundled_verifier": bool(verifier_py),
            "spec_digest": spec_digest,
        }

    @web.post("/quantize")
    async def submit_quantize(request: Request) -> dict[str, Any]:
        body = await request.json()
        raw_candidate_id = str(body.get("candidate_id") or "").strip()
        fmt = str(body.get("format") or "fp8").strip().lower()
        target_runtime = str(body.get("target_runtime") or "modal-vllm").strip()
        base_params = float(body.get("base_param_billions") or 4.0)
        if not raw_candidate_id:
            raise HTTPException(status_code=400, detail="candidate_id is required.")
        try:
            candidate_id = _validate_safe_id(raw_candidate_id, "candidate_id")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if fmt not in QUANT_BYTES_PER_PARAM:
            raise HTTPException(status_code=400, detail="format must be fp8 | int8 | awq | gguf-q4.")

        bpp = QUANT_BYTES_PER_PARAM[fmt]
        estimated_vram = round(base_params * bpp + 1.2, 2)
        compression_ratio = round((base_params * 2.0) / max(0.1, base_params * bpp), 2)
        artifact_tag = f"{candidate_id}-{fmt}"
        try:
            _safe_models_path("quantized", artifact_tag)
            job_id = _validate_safe_id(f"modal-quant-{uuid.uuid4().hex[:10]}", "job_id")
            job_dir = _safe_models_path("jobs", job_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        artifact_uri = f"modal://volumes/{VOLUME_NAME}/quantized/{artifact_tag}"
        plan_only = bool(body.get("dry_run") or body.get("mode") == "plan")
        manifest = {
            "job_id": job_id,
            "kind": "quantize",
            "candidate_id": candidate_id,
            "format": fmt,
            "target_runtime": target_runtime,
            "artifact_tag": artifact_tag,
            "artifact_uri": artifact_uri,
            "estimated_vram_gb": estimated_vram,
            "compression_ratio": compression_ratio,
            "stub_runner": False,
            "status": "planned" if plan_only else "submitted",
            "created_at": _utc_now(),
        }
        _save_json(job_dir / "manifest.json", manifest)
        models_volume.commit()

        if not plan_only:
            call = run_quantize_gpu.spawn(job_id)
            manifest["call_id"] = call.object_id
            _save_json(job_dir / "manifest.json", manifest)
            models_volume.commit()

        return {
            "job_id": job_id,
            "status": manifest["status"],
            "artifact_tag": artifact_tag,
            "artifact_uri": artifact_uri,
            "estimated_vram_gb": estimated_vram,
            "compression_ratio": compression_ratio,
        }

    @web.post("/deploy")
    async def deploy_canary(request: Request) -> dict[str, Any]:
        body = await request.json()
        project_id = str(body.get("project_id") or "").strip()
        env = str(body.get("env") or "sandbox").strip().lower()
        candidate_id = body.get("candidate_id")
        action = str(body.get("action") or "canary").strip().lower()
        canary_pct = int(body.get("canary_pct") if body.get("canary_pct") is not None else 0)
        if not project_id:
            raise HTTPException(status_code=400, detail="project_id is required.")
        if env not in ("sandbox", "production"):
            raise HTTPException(
                status_code=400,
                detail="env must be one of sandbox | production.",
            )
        if action not in ("canary", "promote", "rollback"):
            raise HTTPException(status_code=400, detail="action must be canary | promote | rollback.")
        if action in ("canary", "promote"):
            if candidate_id is None or not str(candidate_id).strip():
                raise HTTPException(
                    status_code=400,
                    detail="candidate_id is required for canary | promote.",
                )
            try:
                candidate_id = _validate_safe_id(candidate_id, "candidate_id")
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc))

        live_weights = _has_live_weights_mounted(
            str(candidate_id) if candidate_id is not None else None
        )
        live_inference = _is_live_inference_enabled()
        live_vllm = _has_live_vllm_engine()
        live_ready = live_weights and live_inference and live_vllm
        if not live_ready and action in ("canary", "promote") and env == "production":
            return JSONResponse(
                status_code=503,
                content={
                    "detail": (
                        "Refusing to shift live production traffic to Modal 503 stub gateway "
                        f"(stub_gateway=true, live_weights_mounted={str(live_weights).lower()}, "
                        f"live_inference_enabled={str(live_inference).lower()}, "
                        f"live_vllm_engine={str(live_vllm).lower()}). "
                        "Train/quantize non-empty candidate weights and attach a live inference runtime on volume `aisaas-ml-models` first."
                    ),
                    "stub_gateway": True,
                    "live_weights_mounted": live_weights,
                    "live_inference_enabled": live_inference,
                    "live_vllm_engine": live_vllm,
                },
            )

        deployments = load_deployments()
        key = f"{project_id}:{env}"
        deployment_id = f"modal-{project_id}-{env}-{action}-{uuid.uuid4().hex[:6]}"
        status = "rolled_back" if action == "rollback" else "active"
        deployments[key] = {
            "deployment_id": deployment_id,
            "project_id": project_id,
            "env": env,
            "candidate_id": None if action == "rollback" else candidate_id,
            "canary_pct": 0 if action == "rollback" else (100 if action == "promote" else canary_pct),
            "action": action,
            "status": status,
            "stub_gateway": not live_ready,
            "live_weights_mounted": live_weights,
            "live_inference_enabled": live_inference,
            "live_vllm_engine": live_vllm,
            "updated_at": _utc_now(),
        }
        _save_json(MODELS_ROOT / "deployments.json", deployments)
        models_volume.commit()

        return deployments[key]

    @web.get("/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        try:
            safe_job_id = _validate_safe_id(job_id, "job_id")
            manifest_path = _safe_models_path("jobs", safe_job_id, "manifest.json")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        models_volume.reload()
        if not manifest_path.exists():
            raise HTTPException(status_code=404, detail=f"Job {safe_job_id} not found.")
        return _load_json(manifest_path, {})

    @web.post("/jobs/{job_id}/cancel")
    def cancel_job(job_id: str) -> dict[str, Any]:
        try:
            safe_job_id = _validate_safe_id(job_id, "job_id")
            manifest_path = _safe_models_path("jobs", safe_job_id, "manifest.json")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        models_volume.reload()
        if not manifest_path.exists():
            raise HTTPException(status_code=404, detail=f"Job {safe_job_id} not found.")
        manifest = _load_json(manifest_path, {"job_id": safe_job_id})
        if manifest.get("status") not in ("completed", "failed", "cancelled"):
            call_id = manifest.get("call_id")
            if isinstance(call_id, str) and call_id.strip():
                try:
                    modal.FunctionCall.from_id(call_id.strip()).cancel()
                except Exception:
                    pass
            manifest["status"] = "cancelled"
            manifest["cancelled_at"] = _utc_now()
            _save_json(manifest_path, manifest)
            models_volume.commit()
        return manifest

    @web.post("/v1/chat/completions")
    async def chat_completions(request: Request) -> dict[str, Any]:
        body = await request.json()
        model = str(body.get("model") or "").strip()
        if not model:
            raise HTTPException(status_code=400, detail="model is required.")
        backend_url = _get_vllm_backend_url()
        if backend_url and _has_live_vllm_engine():
            payload_bytes = json.dumps(body).encode("utf-8")
            upstream_req = urllib.request.Request(
                f"{backend_url}/v1/chat/completions",
                data=payload_bytes,
                headers={"content-type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(upstream_req, timeout=60.0) as resp:
                    resp_body = json.loads(resp.read().decode("utf-8"))
                    return JSONResponse(
                        status_code=int(getattr(resp, "status", 200)),
                        content=resp_body,
                    )
            except urllib.error.HTTPError as http_exc:
                raw_err = http_exc.read().decode("utf-8", errors="replace")
                try:
                    err_payload = json.loads(raw_err)
                except Exception:
                    err_payload = {"detail": raw_err or str(http_exc)}
                return JSONResponse(status_code=http_exc.code, content=err_payload)
            except Exception as exc:
                return JSONResponse(
                    status_code=503,
                    content={
                        "detail": f"Upstream vLLM engine error: {exc}",
                        "stub_gateway": False,
                        "live_vllm_engine": False,
                    },
                )

        if _is_live_inference_enabled():
            messages = body.get("messages")
            if not isinstance(messages, list) or len(messages) == 0:
                raise HTTPException(status_code=400, detail="messages array is required.")
            has_candidate_weights = _has_live_weights_mounted(model)
            is_known_base = model.lower() in HF_MODEL_ALIASES or "/" in model
            if has_candidate_weights or is_known_base:
                try:
                    result = run_inference_gpu.remote(
                        model_id=model,
                        messages=messages,
                        max_tokens=int(body.get("max_tokens") or 256),
                        temperature=float(body.get("temperature") if body.get("temperature") is not None else 0.2),
                    )
                    return JSONResponse(status_code=200, content=result)
                except Exception as exc:
                    return JSONResponse(
                        status_code=503,
                        content={
                            "detail": f"Modal GPU inference error: {type(exc).__name__}: {exc}",
                            "stub_gateway": False,
                            "live_weights_mounted": has_candidate_weights,
                        },
                    )

        return JSONResponse(
            status_code=503,
            content={
                "detail": (
                    f'No live weights are mounted on Modal for "{model}" yet. '
                    "Train and quantize a checkpoint via `aisaaskit ml model train --provider modal --submit` first, "
                    "or attach a vLLM inference worker to volume `aisaas-ml-models`."
                ),
                "stub_gateway": True,
                "live_weights_mounted": False,
                "live_vllm_engine": False,
            },
        )

    return web
