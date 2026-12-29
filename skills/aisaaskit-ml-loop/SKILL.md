---
name: aisaaskit-ml-loop
description: "[L2 Extension] 3-5B vertical small-model flywheel: fine-tune LoRA, PII-redacted trace datasets, TS/Python rule parity, budget-gated GPU training, frozen golden eval, FP8 quantization, and canary model routing. Not for project dev (use aisaaskit-dev)."
---

# AISaaS 3–5B Vertical Small-Model Flywheel (`aisaaskit-ml-loop`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S5 (ML Vertical)** · Kind: `extension` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Distilling high-cost frontier LLM workflows into fast, low-cost 3–5B vertical LoRA models with deterministic TS/Python rule parity, frozen golden evaluation, quantization, and cloud-locked canary routing.

## 2. When NOT to Use (Routing)
- **Standard web app scaffolding, billing, or Worker deploys** → use `aisaaskit-dev`.
- **Skill/DAG/Model-Routing meta-optimization across patrol agents** → use `aisaaskit-platform-evolve` (`L4_evolve`).
- **General SaaS funnel or SEO growth work** → use `aisaaskit-loop-growth`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Auth & Providers** | Verify Console auth and GPU/lock provider readiness; deploy/upgrade the bundled Modal GPU worker (`L4,A10G,L40S,T4`) when needed | `aisaaskit whoami --env production --json` · `aisaaskit ml provider status --probe --json` · `aisaaskit ml provider deploy --provider modal --sync-console --env production --json` |
| **1. Data Flywheel** | Export opted-in traces with `--redact-pii`, optionally synthesize, dedup & split into leak-free `train`/`val`/`frozen_golden`, then audit | `aisaaskit ml dataset export --from prod-traces --traces data/traces.json --policy data/policy.json --since 30d --redact-pii --json` · `aisaaskit ml dataset curate --dedup --verify-spec --split golden --spec spec/domain-rules.yaml --input data/exported.json --json` · `aisaaskit ml dataset audit --dataset data/curated.json --spec spec/domain-rules.yaml --json` |
| **2. Rule Parity** | Compile `spec/domain-rules.yaml` into deterministic `rules.ts` & `rules.py` and verify `parityPassed: true` | `aisaaskit ml model sync-spec --spec spec/domain-rules.yaml --json` |
| **3. Smoke Train, Wait & Test** | Run a 20–50 sample smoke run (~\$0.05) BEFORE full training; wait via `ml model status --job <id> --wait`, verify live inference via `ml model test --model <id> --prompt '<text>' --expect-json`, score on frozen golden suite, then quantize | `aisaaskit ml model train --stage sft --base qwen2.5-3b-instruct --config train_configs/sft.json --env sandbox --provider modal --submit --dataset data/curated.json --yes --json` · `aisaaskit ml model status --job <job-id> --provider modal --wait --json` · `aisaaskit ml model test --model <job-id> --prompt "..." --expect-json --json` · `aisaaskit ml model list --provider modal --json` · `aisaaskit ml model eval --candidate <ckpt> --suite golden --spec spec/domain-rules.yaml --predictions data/preds.json --json` · `aisaaskit ml model quantize --candidate <ckpt> --format fp8 --provider modal --submit --env sandbox --json` |
| **4. Console Mount & Canary** | Register the verified model in AISaaS Console (`console ai gateways set` / `console ai models set` or `--register-console`), run 1–50% canary under `canary_mutex`, verify economics, then A4-gated promote | `aisaaskit ml model deploy --candidate <ckpt-fp8> --target modal-vllm --canary 10 --env sandbox --use-cloud-lock --submit --register-console --json` · `aisaaskit console ai models list --env production --json` · `aisaaskit ml model route --action status --env production --yes --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` |

## 4. References (Load On Demand)
- Full 11-command ML CLI runbook (synth, GRPO `--submit`, Console eval reporting, 100% promote & rollback): [references/ml-cli-runbook.md](./references/ml-cli-runbook.md)
- Auth preflight contract: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Action-First vs `O1–O4`/`S1–S4` human takeover rubric (S1 GPU spend & A4 full promotion): [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon JSON, handoff & Vault credential contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Privacy & Consent Gate**: Export traces ONLY from sites with `privacyConsent.trainingOptIn: true` and always keep `--redact-pii` enabled; never include children's pages or raw PII.
2. **Single-Source Rule Parity**: Never hand-edit generated `rules.ts` or `rules.py`; always compile via `ml model sync-spec` and assert `parityPassed: true`.
3. **Frozen Golden Eval**: Never evaluate on the training split and never mutate a frozen golden set in place.
4. **Permanent A4 Approval & Single-Canary Mutex**: Over-budget GPU runs and 100% production traffic promotion (`ml model route --action promote --env production`) require A4 human approval; never deploy a canary while another `canary_mutex` holds the site lock.
