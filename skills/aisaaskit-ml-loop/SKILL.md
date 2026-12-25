---
name: aisaaskit-ml-loop
description: L2 flywheel workflow for curating PII-redacted datasets, maintaining TS/Python rule parity, training and evaluating 3-5B vertical models, quantizing, and managing canary 4-tier routing.
---

# AISaaS 3–5B Vertical Small-Model Flywheel (L2)

Use this workflow to distill high-cost frontier LLM workflows into fast, low-cost 3–5B vertical LoRA models with deterministic rule-engine parity and strict quality/cost gates.

## Hard Governance Rules

1. **Privacy & Consent Gate**: Export production traces ONLY from sites with `privacyConsent.trainingOptIn: true` and always keep PII redaction enabled (`--redact-pii`). Never include children's pages or unredacted PII.
2. **Single-Source Rule Parity**: Never hand-edit generated TypeScript or Python rule files. Always compile from `spec/domain-rules.yaml` via `aisaaskit ml model sync-spec` and verify `parityPassed: true`.
3. **Frozen Golden Evaluation**: Never evaluate candidate checkpoints on the training split and never mutate a frozen golden set in place.
4. **A4 Human Approval Gates**:
   - Over-budget GPU training runs in `aisaaskit ml model train` require explicit A4 human approval.
   - Promoting a canary model to 100% production traffic (`aisaaskit ml model route --action promote`) requires explicit A4 human approval.
5. **Single-Canary Mutex**: `aisaaskit ml model deploy` acquires the site-wide `canary_mutex`. Never deploy a concurrent ML canary while an SDK, growth, or skill canary holds the lock.

## Standard Sequence

### Auth Preflight (before Step 0)
- Run `aisaaskit whoami --env <env> --json` for every env this workflow touches (`production` and `sandbox`); purely local steps (`--env local`, `--dir`) can skip.
- If `data.authenticated` is false or that env's profile is missing, stop and ask the user to run `aisaaskit login --env <env>`; never work around it with raw wrangler/D1/curl.
- Treat any result with `error.code == "AUTH_REQUIRED"` or notice `AUTH_REQUIRED_LOCAL_ONLY` as not logged in: never report that data as live Control Plane data.
- Cloudflare-side commands (`deploy push`, `env set --remote`, `deploy releases --remote`) use Wrangler auth, separate from `aisaaskit login`.

### 0. Online GPU Provider & Cloud Lock Readiness
- Check configured compute providers (`together` for SFT/DPO + Serverless LoRA L1, `modal` for custom `rules.py` GRPO + 4B VLM L1.5, `cf-workers-ai` for edge LoRA, and `dashboard-locks` for cloud `canary_mutex`):
  - `aisaaskit ml provider status --json`
  - `aisaaskit ml provider status --probe --json`

### 1. Data Flywheel & Curated Splits
- Export production escalations, L2 distillations, and guardrail DPO pairs with PII redaction:
  - `aisaaskit ml dataset export --from prod-traces --traces data/traces.json --policy data/policy.json --since 30d --redact-pii --json`
- Optionally execute a real `.py`/`.mjs` synthetic generator script (or built-in synthesizer) with deterministic ground-truth labels and normalized `[0..1000]` `bbox_norm`:
  - `aisaaskit ml dataset synth --generator scripts/synth-labels.py --count 5000 --spec spec/domain-rules.yaml --json`
- Deduplicate by content hash, verify labels against domain spec, and build leak-free `train`/`val`/`frozen_golden` splits:
  - `aisaaskit ml dataset curate --dedup --verify-spec --split golden --spec spec/domain-rules.yaml --input data/exported.json --json`
- Audit curated dataset for split leakage, residual PII, invalid citations, and class imbalance before spending GPU budget:
  - `aisaaskit ml dataset audit --dataset data/curated.json --spec spec/domain-rules.yaml --json`

### 2. Rule-vs-Model Parity Sync
- Compile unified domain rules into deterministic TypeScript runtime (`rules.ts`) and Python verifier (`rules.py`) bundles and verify cross-language parity:
  - `aisaaskit ml model sync-spec --spec spec/domain-rules.yaml --json`

### 3. Budget-Gated Training, Golden Eval & Quantization
- Plan first (`--provider` alone stays plan-only and never bills GPU); pass `--submit` explicitly to dispatch to `together` (SFT/DPO) or `modal` (SFT/DPO/GRPO with auto-bundled `rules.py` verifier):
  - `aisaaskit ml model train --stage sft --base qwen3.5-4b --config train_configs/sft.json --env sandbox --provider together --dataset data/curated.json --json`
  - `aisaaskit ml model train --stage sft --base qwen3.5-4b --config train_configs/sft.json --env sandbox --provider together --submit --dataset data/curated.json --json`
  - `aisaaskit ml model train --stage grpo --base qwen3.5-4b --config train_configs/grpo.json --env sandbox --provider modal --submit --spec spec/domain-rules.yaml --dataset data/curated.json --json`
- Evaluate candidate checkpoint on the frozen golden suite and optionally report the scorecard + ML flywheel snapshot to Dashboard (`/evolution`):
  - `aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --json`
  - `aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --report --project <id> --env production --json`
- Quantize only a checkpoint that passed golden evaluation (pass `--submit` for remote Modal quantization):
  - `aisaaskit ml model quantize --candidate <ckpt> --format fp8 --provider modal --submit --env sandbox --json`

### 4. Cloud-Locked Canary Deployment, 4-Tier Routing & Unit Economics
- Deploy candidate to canary traffic (1–50%) on `modal-vllm`, `together`, or `cf-workers-ai` while acquiring the Dashboard cloud `canary_mutex` (`/v1/control/locks/acquire`):
  - `aisaaskit ml model deploy --candidate <ckpt-fp8> --target modal-vllm --canary 10 --env sandbox --use-cloud-lock --submit --json`
- Monitor 4-tier routing status and verify AI token cost margin improvements:
  - `aisaaskit ml model route --action status --env production --json`
  - `aisaaskit growth economics --project <id> --days 7 --env production --json`
  - `aisaaskit growth economics --env local --json`
- Promote to 100% production traffic (A4 human approval required) or roll back immediately on regression:
  - `aisaaskit ml model route --action promote --env production --candidate <ckpt-fp8> --use-cloud-lock --submit --json`
  - `aisaaskit ml model route --action rollback --env production --use-cloud-lock --submit --json`
