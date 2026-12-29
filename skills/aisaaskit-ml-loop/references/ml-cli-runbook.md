# 3-5B Vertical Small-Model CLI Runbook (Level 3 Reference)

Load this reference during `aisaaskit-ml-loop` execution for exact `ml` provider, dataset, parity, training, evaluation, quantization, and canary routing CLI commands.

## 0. Online GPU Provider, Modal Deploy & Cloud Lock Readiness
Verify configured providers (`together`, `modal`, `cf-workers-ai`, `dashboard-locks`) and deploy/update the bundled Modal multi-GPU worker (`L4,A10G,L40S,T4` fallback with CUDA 12 pinned `torch==2.5.1` + `/models/.hf_cache`):
```bash
aisaaskit ml provider status --json
aisaaskit ml provider status --probe --json
aisaaskit ml provider deploy --provider modal --gpu L4,A10G,L40S,T4 --sync-console --env production --json
```
- **Modal Payment Gate (`S1`)**: If Modal returns `MODAL_PAYMENT_METHOD_REQUIRED` (`Please add a payment method`), pause and hand over Modal Billing to the human owner immediately; never retry in a loop.
- **Multi-GPU Scheduling**: Always keep the default fallback list `L4,A10G,L40S,T4` so jobs do not starve on a single congested GPU pool.
- **Smoke-First Rule**: Always run a 20–50 sample × 1–2 epoch smoke job (~\$0.05) and verify loss convergence + non-empty `adapter_model.safetensors` + `ml model test --model <id> --prompt '<text>' --expect-json` BEFORE launching large full-dataset runs.

## 1. Data Flywheel & Leak-Free Splits
```bash
# Export prod escalations / DPO pairs with mandatory PII redaction
aisaaskit ml dataset export --from prod-traces --traces data/traces.json --policy data/policy.json --since 30d --redact-pii --json

# Optional deterministic synthetic generator with normalized [0..1000] bbox_norm
aisaaskit ml dataset synth --generator scripts/synth-labels.py --count 5000 --spec spec/domain-rules.yaml --json

# Content-hash dedup, spec verification, and leak-free train/val/frozen_golden split
aisaaskit ml dataset curate --dedup --verify-spec --split golden --spec spec/domain-rules.yaml --input data/exported.json --json

# Pre-training leakage, PII, citation, and class-balance audit
aisaaskit ml dataset audit --dataset data/curated.json --spec spec/domain-rules.yaml --json
```

## 2. Single-Source TS / Python Rule Parity
Compile `spec/domain-rules.yaml` into deterministic TypeScript (`rules.ts`) and Python (`rules.py`) verifiers and verify `parityPassed: true`:
```bash
aisaaskit ml model sync-spec --spec spec/domain-rules.yaml --json
```

## 3. Budget-Gated Training, Frozen Golden Eval & Quantization
- `--provider` alone stays plan-only and never bills GPU; pass `--submit` explicitly to dispatch.
- Over-budget training runs require A4 human approval.
```bash
# Plan-only SFT dry estimate
aisaaskit ml model train --stage sft --base qwen3.5-4b --config train_configs/sft.json --env sandbox --provider together --dataset data/curated.json --yes --json

# Submit SFT to Together or GRPO (with bundled rules.py verifier) to Modal
aisaaskit ml model train --stage sft --base qwen3.5-4b --config train_configs/sft.json --env sandbox --provider together --submit --dataset data/curated.json --yes --json
aisaaskit ml model train --stage grpo --base qwen3.5-4b --config train_configs/grpo.json --env sandbox --provider modal --submit --spec spec/domain-rules.yaml --dataset data/curated.json --yes --json

# Poll / wait until completion, inspect loss & GPU metrics, list remote checkpoints, and live-test inference
aisaaskit ml model status --job <job-id> --provider modal --wait --json
aisaaskit ml model status --job <job-id> --provider modal --cancel --json
aisaaskit ml model list --provider modal --json
aisaaskit ml model test --model <job-id> --prompt "Audit: Our tea cures flu." --expect-json --json

# Register gateway & verified model in AISaaS Console (or pass --register-console on deploy/promote)
aisaaskit console ai gateways set --id modal-ml --name "Modal ML" --provider openai-compatible --base-url <modal-v1-url> --secret-name MODAL_ML_API_KEY --env production --json
aisaaskit console ai models set --gateway modal-ml --model <job-id> --input-per-1m 0.05 --output-per-1m 0.15 --env production --json
aisaaskit console ai models list --gateway modal-ml --env production --json

# Evaluate checkpoint on frozen golden suite and optionally report to Console (/evolution)
aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --json
aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --report --project <id> --env production --json

# Quantize ONLY after golden eval passes
aisaaskit ml model quantize --candidate <ckpt> --format fp8 --provider modal --submit --env sandbox --json
```

## 4. Cloud-Locked Canary Deploy, 4-Tier Routing & Economics
```bash
# Acquire site-wide canary_mutex and deploy 1-50% canary traffic
aisaaskit ml model deploy --candidate <ckpt-fp8> --target modal-vllm --canary 10 --env sandbox --use-cloud-lock --submit --json

# Monitor 4-tier routing and verify AI token cost margin improvements
aisaaskit ml model route --action status --env production --yes --json
aisaaskit growth economics --project <id> --days 7 --env production --json
aisaaskit growth economics --env local --json

# Promote to 100% production (A4 human approval required) or roll back immediately
aisaaskit ml model route --action promote --env production --candidate <ckpt-fp8> --use-cloud-lock --submit --yes --json
aisaaskit ml model route --action rollback --env production --use-cloud-lock --submit --yes --json
```
