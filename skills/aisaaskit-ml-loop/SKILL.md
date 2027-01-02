---
name: aisaaskit-ml-loop
description: "[L2 Extension] 3-5B vertical small-model flywheel: fine-tune LoRA, PII-redacted trace datasets, TS/Python rule parity, budget-gated GPU training, frozen golden eval, FP8 quantization, and canary model routing. Not for project dev (use aisaaskit-dev)."
---

# AISaaS 3–5B Vertical Small-Model Flywheel (`aisaaskit-ml-loop`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S5 (ML Vertical)** · Kind: `extension` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Distilling high-cost frontier LLM workflows into 3–5B vertical LoRA models with TS/Python rule parity, frozen golden eval, FP8 quantization, and cloud-locked canary routing.

## 2. When NOT to Use (Routing)
- Standard web app dev/deploys → `aisaaskit-dev`; Patrol skill/routing meta-evolution → `aisaaskit-platform-evolve`; SaaS funnel/SEO growth → `aisaaskit-loop-growth`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Providers** | Verify auth, GPU/lock readiness & deploy bundled Modal GPU worker (`L4,A10G,L40S,T4`) | `aisaaskit whoami --env production --json` · `aisaaskit ml provider status --probe --json` · `aisaaskit ml provider deploy --provider modal --sync-console --env production --json` |
| **1. Dataset** | Export opted-in traces with `--redact-pii`, dedup & split into `train`/`val`/`frozen_golden`, then audit | `aisaaskit ml dataset export --from prod-traces --traces data/traces.json --policy data/policy.json --since 30d --redact-pii --json` · `aisaaskit ml dataset curate --dedup --verify-spec --split golden --spec spec/domain-rules.yaml --input data/exported.json --json` · `aisaaskit ml dataset audit --dataset data/curated.json --spec spec/domain-rules.yaml --json` |
| **2. Parity** | Compile `spec/domain-rules.yaml` into `rules.ts` + `rules.py` and assert `parityPassed: true` | `aisaaskit ml model sync-spec --spec spec/domain-rules.yaml --json` |
| **3. Train & Eval** | Run 20–50 sample smoke run (`~$0.05`) BEFORE full run; wait, live-test JSON output, score on frozen golden suite, then FP8 quantize | `aisaaskit ml model train --stage sft --base qwen2.5-3b-instruct --config train_configs/sft.json --env sandbox --provider modal --submit --dataset data/curated.json --yes --json` · `aisaaskit ml model status --job <job-id> --provider modal --wait --json` · `aisaaskit ml model test --model <job-id> --prompt "..." --expect-json --json` · `aisaaskit ml model list --provider modal --json` · `aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --json` · `aisaaskit ml model quantize --candidate <ckpt> --format fp8 --provider modal --submit --env sandbox --json` |
| **4. Canary** | Register in Console (`--register-console`), run 1–50% canary under `canary_mutex`, verify economics, then A4-gated promote | `aisaaskit ml model deploy --candidate <ckpt-fp8> --target modal-vllm --canary 10 --env sandbox --use-cloud-lock --submit --register-console --json` · `aisaaskit console ai models list --env production --json` · `aisaaskit ml model route --action status --env production --yes --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` |

## 4. References (Load On Demand)
- Full 11-command ML CLI runbook (synth, GRPO, Console gateway/eval, 100% promote & rollback): [references/ml-cli-runbook.md](./references/ml-cli-runbook.md)
- Auth, Takeover (`S1`/`A4`) & Host-2PC: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md) · [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Privacy & Consent**: Export ONLY from `privacyConsent.trainingOptIn: true` with `--redact-pii`; exclude kids pages and raw PII.
2. **Rule Parity**: Never hand-edit `rules.ts`/`rules.py`; compile via `ml model sync-spec` (`parityPassed: true`).
3. **Frozen Golden Eval**: Never evaluate on train split or mutate a frozen golden suite.
4. **A4 & `canary_mutex`**: Over-budget GPU runs and 100% prod promotion (`ml model route --action promote --env production`) require A4 sign-off; respect `canary_mutex`.
