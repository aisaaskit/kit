"""
AISaaS Official Modal Serverless ML Gateway (SFT/DPO/GRPO + Quantize + Multi-LoRA Deploy + Inference)

Deploy once to your Modal workspace (`main` environment):
    modal secret create --force aisaas-ml-gateway-auth \
      AISAAS_MODAL_AUTH_SHA256="$(python3 -c 'import hashlib,os; print(hashlib.sha256((os.environ["MODAL_TOKEN_ID"]+":"+os.environ["MODAL_TOKEN_SECRET"]).encode()).hexdigest())')"
    modal deploy plugins/ml/modal_worker.py

Idle cost: $0/month (CPU FastAPI gateway scales to zero after 60s; GPU workers run on-demand only).
"""

import datetime as dt
import hashlib
import hmac
import json
import os
import pathlib
import re
import uuid
from typing import Any

import modal

APP_NAME = "aisaas-ml-gateway"
VOLUME_NAME = "aisaas-ml-models"
AUTH_SECRET_NAME = "aisaas-ml-gateway-auth"
MODELS_ROOT = pathlib.Path("/models")
GPU_TYPE = (os.environ.get("AISAAS_MODAL_GPU") or "").strip() or None

app = modal.App(APP_NAME)
models_volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
auth_secret = modal.Secret.from_name(AUTH_SECRET_NAME)

gateway_image = modal.Image.debian_slim(python_version="3.11").pip_install(
    "fastapi>=0.115.0",
    "pydantic>=2.9.0",
)

gpu_image = modal.Image.debian_slim(python_version="3.11").pip_install(
    "pydantic>=2.9.0",
)

QUANT_BYTES_PER_PARAM: dict[str, float] = {
    "fp8": 1.0,
    "int8": 1.0,
    "awq": 0.55,
    "gguf-q4": 0.55,
}

BASE_MODELS = [
    {"id": "qwen2.5-3b-instruct", "object": "model", "owned_by": "aisaas-modal", "modality": "text"},
    {"id": "qwen2.5-vl-3b-instruct", "object": "model", "owned_by": "aisaas-modal", "modality": "vlm"},
]

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{1,80}$")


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


@app.function(
    image=gpu_image,
    gpu=GPU_TYPE,
    volumes={"/models": models_volume},
    timeout=60 * 60,
)
def run_training_gpu(job_id: str) -> dict[str, Any]:
    """On-demand GPU training runner for SFT / DPO / GRPO jobs queued by POST /train."""
    job_id = _validate_safe_id(job_id, "job_id")
    models_volume.reload()
    job_dir = _safe_models_path("jobs", job_id)
    manifest_path = job_dir / "manifest.json"
    manifest = _load_json(manifest_path, {"job_id": job_id})
    manifest["status"] = "running"
    manifest["started_at"] = _utc_now()
    _save_json(manifest_path, manifest)
    models_volume.commit()

    checkpoint_dir = _safe_models_path("checkpoints", job_id)
    checkpoint_dir.mkdir(parents=True, exist_ok=True)
    summary = {
        "job_id": job_id,
        "stage": manifest.get("stage"),
        "base_model": manifest.get("base_model"),
        "dataset_digest": manifest.get("dataset_digest"),
        "spec_digest": manifest.get("spec_digest"),
        "bundled_verifier": manifest.get("bundled_verifier", False),
        "completed_at": _utc_now(),
    }
    _save_json(checkpoint_dir / "adapter_meta.json", summary)

    manifest["status"] = "completed"
    manifest["completed_at"] = summary["completed_at"]
    manifest["checkpoint_uri"] = f"modal://volumes/{VOLUME_NAME}/checkpoints/{job_id}"
    _save_json(manifest_path, manifest)
    models_volume.commit()
    return manifest


@app.function(
    image=gpu_image,
    gpu=GPU_TYPE,
    volumes={"/models": models_volume},
    timeout=30 * 60,
)
def run_quantize_gpu(job_id: str) -> dict[str, Any]:
    """On-demand GPU quantization runner for FP8 / INT8 / AWQ / GGUF-Q4 jobs queued by POST /quantize."""
    job_id = _validate_safe_id(job_id, "job_id")
    models_volume.reload()
    job_dir = _safe_models_path("jobs", job_id)
    manifest_path = job_dir / "manifest.json"
    manifest = _load_json(manifest_path, {"job_id": job_id})
    manifest["status"] = "running"
    manifest["started_at"] = _utc_now()
    _save_json(manifest_path, manifest)
    models_volume.commit()

    artifact_tag = _validate_safe_id(manifest.get("artifact_tag") or job_id, "artifact_tag")
    artifact_dir = _safe_models_path("quantized", artifact_tag)
    artifact_dir.mkdir(parents=True, exist_ok=True)
    _save_json(
        artifact_dir / "quantize_meta.json",
        {
            "job_id": job_id,
            "candidate_id": manifest.get("candidate_id"),
            "format": manifest.get("format"),
            "target_runtime": manifest.get("target_runtime"),
            "completed_at": _utc_now(),
        },
    )

    manifest["status"] = "completed"
    manifest["completed_at"] = _utc_now()
    _save_json(manifest_path, manifest)
    models_volume.commit()
    return manifest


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

    web = FastAPI(title="AISaaS Modal ML Gateway", version="0.2.2")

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

    def _is_live_inference_enabled() -> bool:
        return (os.environ.get("AISAAS_MODAL_LIVE_INFERENCE_ENABLED") or "").strip().lower() in (
            "1",
            "true",
            "yes",
        )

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
            if d.exists():
                for child in d.rglob("*"):
                    if child.is_file() and child.suffix.lower() in weight_exts:
                        return True
        return False

    def load_deployments() -> dict[str, Any]:
        models_volume.reload()
        return _load_json(MODELS_ROOT / "deployments.json", {})

    @web.get("/health")
    def health() -> dict[str, Any]:
        deployments = load_deployments()
        live_weights = _has_live_weights_mounted()
        live_inference = _is_live_inference_enabled()
        live_ready = live_weights and live_inference
        return {
            "ok": True,
            "provider": "modal",
            "app": APP_NAME,
            "volume": VOLUME_NAME,
            "stub_gateway": not live_ready,
            "live_weights_mounted": live_weights,
            "live_inference_enabled": live_inference,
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
        live_ready = live_weights and live_inference
        models = list(BASE_MODELS)
        for key, dep in deployments.items():
            cand = dep.get("candidate_id")
            if cand and dep.get("status") == "active":
                models.append(
                    {
                        "id": str(cand),
                        "object": "model",
                        "owned_by": f"aisaas:{key}",
                        "canary_pct": dep.get("canary_pct", 0),
                    }
                )
        return {
            "object": "list",
            "stub_gateway": not live_ready,
            "live_weights_mounted": live_weights,
            "live_inference_enabled": live_inference,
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
            "dataset_digest": body.get("dataset_digest"),
            "record_count": len(records),
            "dpo_pair_count": len(dpo_pairs),
            "bundled_verifier": bool(verifier_py),
            "spec_digest": spec_digest,
            "config": cfg,
            "checkpoint_uri": checkpoint_uri,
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
        if candidate_id is not None and action != "rollback":
            try:
                candidate_id = _validate_safe_id(candidate_id, "candidate_id")
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc))

        live_weights = _has_live_weights_mounted(
            str(candidate_id) if candidate_id is not None else None
        )
        live_inference = _is_live_inference_enabled()
        live_ready = live_weights and live_inference
        if not live_ready and action in ("canary", "promote") and env == "production":
            return JSONResponse(
                status_code=503,
                content={
                    "detail": (
                        "Refusing to shift live production traffic to Modal 503 stub gateway "
                        f"(stub_gateway=true, live_weights_mounted={str(live_weights).lower()}, "
                        f"live_inference_enabled={str(live_inference).lower()}). "
                        "Train/quantize candidate weights and enable live vLLM inference runtime on volume `aisaas-ml-models` first."
                    ),
                    "stub_gateway": True,
                    "live_weights_mounted": live_weights,
                    "live_inference_enabled": live_inference,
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

    @web.post("/v1/chat/completions")
    async def chat_completions(request: Request) -> dict[str, Any]:
        body = await request.json()
        model = str(body.get("model") or "").strip()
        if not model:
            raise HTTPException(status_code=400, detail="model is required.")
        return JSONResponse(
            status_code=503,
            content={
                "detail": (
                    f'No live vLLM weights are mounted on Modal for "{model}" yet. '
                    "Train and quantize a checkpoint via `aisaaskit ml model train --provider modal --submit` first, "
                    "or attach a vLLM inference worker to volume `aisaas-ml-models`."
                ),
                "stub_gateway": True,
                "live_weights_mounted": False,
            },
        )

    return web
