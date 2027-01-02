---
name: aisaaskit-loop-qa
description: "[L1 Loop 1] Single-site bug & incident repair orchestrator (L1_saas_qa_repair): defect triage, isolated worktree fix, tri-viewport Sandbox QA walkthrough, and governed release. Not for SDK/CLI bugs (aisaaskit-loop-sdk) or growth experiments (aisaaskit-loop-growth)."
---

# Loop 1: SaaS QA & Repair Orchestrator (`aisaaskit-loop-qa`)

> Layer: **L1** · Role: `platform_ops` · Stage: **Ops (Loop 1)** · Loop: `L1_saas_qa_repair` · Entry: `aisaaskit-platform-evolve`

## 1. When to Use
- Single-site defect triage, isolated worktree repair, independent Sandbox verification, and governed release (`bug`/`incident`/`paid_but_not_activated`).

## 2. When NOT to Use (Routing)
- `tool_or_cli_error` or `>=2`-site defect → `aisaaskit-loop-sdk` (`sdk_bug`); Growth experiments → `aisaaskit-loop-growth`; Meta-evolution → `aisaaskit-platform-evolve`.

## 3. Core Pipeline & Commands

### L1 / L2 Skill Composition
- **L1 Workflows**: `aisaaskit-project-walkthrough`, `aisaaskit-dev`
- **L2 Specialists** (via `aisaaskit skill resolve`): `aisaaskit-ui-craft`, `aisaaskit-seo-geo`, `aisaaskit-game-release`

### Ordered Steps

| Phase | Action & Gate | Core Commands |
|---|---|---|
| **1. `plan`** | Compute affected AppGraph nodes; reject breaking graph diffs | `aisaaskit project graph diff <base> <head> --json` |
| **2. `detect`** | QA-isolated tri-viewport (`1280x800`, `1024x768`, `390x844`) browser walkthrough | `aisaaskit project qa walkthrough --env sandbox --affected-by latest --json` |
| **3. `diagnose`** | Dedupe by `(project_id, env, journey, symptom, error_signature)`, check crons & resolve specialist | `aisaaskit ops ticket list --env sandbox --json` · `aisaaskit ops cron list --env production --json` · `aisaaskit skill resolve --category bug --symptom <symptom> --json` |
| **4. `act`** | In `/var/tmp/wt-*`: write failing regression test FIRST, then minimal fix in `write_scope` | Minimal patch + regression test + local branch `git commit` |
| **5. `verify`** | Independent verifier verifies on Sandbox (Interactive CLI pushes `--plan latest`; Patrol Daemon stops at local commit for Host 2PC) | `aisaaskit project verify --json` · `aisaaskit project deploy plan --env sandbox --json` · `aisaaskit project deploy push --env sandbox --plan latest --json` · `aisaaskit project qa walkthrough --project <id> --env sandbox --browser --json` |
| **6. `attribute`** | Persist snapshot before notifying; Interactive CLI ships prod + `release_id`; Patrol Daemon hands off to Host 2PC | `aisaaskit project deploy plan --env production --json` · `aisaaskit project deploy push --env production --plan latest --verify --yes --json` · `aisaaskit project qa walkthrough --env production --affected-by latest --json` |

## 4. References (Load On Demand)
- Tri-viewport gate, cron commands & distillation split: [references/loop-qa-runbook.md](./references/loop-qa-runbook.md)
- QA tags, Playwright CORS & rollback: [../aisaaskit-project-walkthrough/references/qa-tags-and-checks.md](../aisaaskit-project-walkthrough/references/qa-tags-and-checks.md)
- Takeover (`O1–O4`/`S1–S4`) & Host-2PC contract: [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Zero Ghost Delivery**: Never close `done` without passing regression test, fresh `artifact_digest`, tri-viewport screenshots/DOM traces (`>=4/5` blind 8-Dim), and live `release_id` (or Host-2PC receipt). Exit `0` without evidence = `inconclusive`.
2. **Independence, Breaker & Distillation**: Producer cannot self-verify; 2 identical `error_signature` failures without new evidence trip the breaker (`blocked`). Shared `>=2`-site root causes escalate to Loop 2 (`sdk_bug`) / Loop 4.
3. **Cross-Loop Arbitration**: P0/P1 repairs preempt active experiments (`confounded_by_release`); P2/P3 respect `deploy.active_experiment_scope_guard` (`scope_safe: true` backend deploys proceed; frozen routes defer).
4. **Persist-Before-Notify & Host-2PC**: Persist snapshot before notifying; follow Host-2PC split (`daemon-handoff-contract.md`) and escalate ONLY on `O1–O4`/`S1–S4`.
