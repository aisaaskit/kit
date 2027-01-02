# 3–5B Vertical Small-Model CLI Runbook (Level 3 Reference)

Load this reference during `aisaaskit-ml-loop` for exact `ml` provider, dataset, parity, training, evaluation, quantization, and canary commands.

## 0. GPU Providers & Modal Deploy
```bash
aisaaskit ml provider status --json
aisaaskit ml provider status --probe --json
aisaaskit ml provider deploy --provider modal --gpu L4,A10G,L40S,T4 --sync-console --env production --json
```
- **Modal Payment (`S1`)**: Pause and hand over immediately on `MODAL_PAYMENT_METHOD_REQUIRED`; never loop-retry.
- **Multi-GPU & Smoke-First**: Keep `L4,A10G,L40S,T4` fallback; always verify a 20–50 sample smoke run (`~$0.05`, non-empty `adapter_model.safetensors`, passing `ml model test`) before full-dataset training.

## 1. Data Flywheel & Rule Parity
```bash
aisaaskit ml dataset export --from prod-traces --traces data/traces.json --policy data/policy.json --since 30d --redact-pii --json
aisaaskit ml dataset synth --generator scripts/synth-labels.py --count 5000 --spec spec/domain-rules.yaml --json
aisaaskit ml dataset curate --dedup --verify-spec --split golden --spec spec/domain-rules.yaml --input data/exported.json --json
aisaaskit ml dataset audit --dataset data/curated.json --spec spec/domain-rules.yaml --json
aisaaskit ml model sync-spec --spec spec/domain-rules.yaml --json
```

## 2. Training, Eval & Quantization (`--submit` required to bill GPU; over-budget = `A4`)
```bash
aisaaskit ml model train --stage sft --base qwen3.5-4b --config train_configs/sft.json --env sandbox --provider together --dataset data/curated.json --yes --json
aisaaskit ml model train --stage sft --base qwen3.5-4b --config train_configs/sft.json --env sandbox --provider together --submit --dataset data/curated.json --yes --json
aisaaskit ml model train --stage grpo --base qwen3.5-4b --config train_configs/grpo.json --env sandbox --provider modal --submit --spec spec/domain-rules.yaml --dataset data/curated.json --yes --json
aisaaskit ml model status --job <job-id> --provider modal --wait --json
aisaaskit ml model status --job <job-id> --provider modal --cancel --json
aisaaskit ml model list --provider modal --json
aisaaskit ml model test --model <job-id> --prompt "Audit: Our tea cures flu." --expect-json --json
aisaaskit console ai gateways set --id modal-ml --name "Modal ML" --provider openai-compatible --base-url <modal-v1-url> --secret-name MODAL_ML_API_KEY --env production --json
aisaaskit console ai models set --gateway modal-ml --model <job-id> --input-per-1m 0.05 --output-per-1m 0.15 --env production --json
aisaaskit console ai models list --gateway modal-ml --env production --json
aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --json
aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --report --project <id> --env production --json
aisaaskit ml model quantize --candidate <ckpt> --format fp8 --provider modal --submit --env sandbox --json
```

## 3. Cloud-Locked Canary, Routing & Economics
```bash
aisaaskit ml model deploy --candidate <ckpt-fp8> --target modal-vllm --canary 10 --env sandbox --use-cloud-lock --submit --json
aisaaskit ml model route --action status --env production --yes --json
aisaaskit growth economics --project <id> --days 7 --env production --json
aisaaskit growth economics --env local --json
aisaaskit ml model route --action promote --env production --candidate <ckpt-fp8> --use-cloud-lock --submit --yes --json
aisaaskit ml model route --action rollback --env production --use-cloud-lock --submit --yes --json
```
