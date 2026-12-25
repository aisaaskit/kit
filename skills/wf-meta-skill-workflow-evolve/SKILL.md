---
name: wf-meta-skill-workflow-evolve
description: >-
  L4 Closed-Loop 4 (L4_meta_evolve) meta-optimization orchestrator consuming
  LoopLog x AppGraph telemetry from Loops 1-3 to propose single-variable Skill,
  Workflow DAG, or Model Routing improvements verified via blind replay and
  strictly gated by A4 human approval and the read-only protection zone.
layer: L4
loop_id: L4_meta_evolve
workflow_id: wf-meta-skill-workflow-evolve
work_order_type: evolution
default_autonomy: A4
---

# Loop 4 (Meta-Loop): Skill & Workflow Evolution (`wf-meta-skill-workflow-evolve`)

Improves L1–L3 Skills, Workflow DAG topology, and `Role x ModelProfile` routing using immutable `LoopLog` evidence and blind held-out replays without introducing silent regressions.

## Decision Tree & Ordered Steps

1. **`detect` (`command` · `evaluator`)** — `aisaaskit ops loops --failures --env production --json`
   - Aggregate immutable `LoopLog` entries across `loop_id x phase x failure_category x skill_version x model_profile_id x graph_node_id` to isolate slowest, costliest, highest-rework, and highest-flaky nodes.
2. **`diagnose` (`skill` · `evaluator`)** — bucket every failure strictly into the 8 `FailureCategory` enums:
   - `tool_or_cli_error` or multi-site (`>= 2`) `product_defect` -> emit `arbitrate` `LoopLog` (`caused_by_log_id`) and auto-route to Loop 2 (`wf-sdk-cli-qa-repair`).
   - `skill_gap` / `model_limitation` -> qualify for a Loop 4 candidate proposal.
3. **`plan` (`command` · `planner`)** — `aisaaskit ai eval harvest --project <id> --env sandbox --json` & `aisaaskit skill history <skill_id> --env production --json`
   - Enforce **single-variable isolation** (change only ONE primary factor per candidate: one skill, one DAG transition, or one routing rule).
   - **Read-Only Protection Zone Hard Wall**: Immediately reject any candidate touching L0 hard gates, `ALWAYS_REQUIRE_HUMAN` (`A4`) guardrails, hidden eval ground-truth answers, or `wf-meta-skill-workflow-evolve` promotion logic.
4. **`verify` (`gate` · `evaluator`)** — `aisaaskit ai eval compare --project <id> --baseline <base_run> --candidate <cand_run> --env sandbox --json`
   - Run blind replay against frozen hidden cases with IDENTICAL `suite_id`, `base_commit`, `sdk_version`, `scoring_rule_version`, and budget.
   - Output exact 4-enum verdict (`improved | regressed | unchanged | inconclusive`); denominator=0 is `insufficient_data` (never success). Any P0 miss, coverage shrinkage, or budget overrun is `regressed` and non-promotable.
5. **`learn` (`gate` · `evaluator`)** — `aisaaskit skill publish <skill_id> --bump patch --note "<approved-proposal>" --env production --dry-run --json` (**Permanent `A4` Human Approval**)
   - Promotion requires explicit maintainer approval (`skill_lock_promotion` is permanently `A4`). After approval, publish & sync under cloud `canary_mutex`; revert immediately to the prior immutable semver via `aisaaskit skill history <skill_id> --version <prev_version> --env production --json` and `aisaaskit skill sync --skill <skill_id> --global --env production --json` on regression.

## Level 3 References (Read On Demand)
- Full LoopLog/agent pool harvesting, eval scorecard, A4 promotion, rollback & skill sync CLI commands: [references/replay-and-promotion.md](./references/replay-and-promotion.md).

## Redlines & Cross-Agent Contract
- Never auto-promote without human `--approval-token`, never read hidden eval answers, and never weaken protection zones.
- Inherit `verified_facts` / `completed_steps` from ticket memory; resolve secrets via Console vault (`aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`); never print plaintext secrets.
- When invoked by the autonomous daemon, conclude with strict JSON (`verdict`, `resolution` — always `"needs_review"` pending A4 approval or `"blocked"`, `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, `evidence_refs[]`).
