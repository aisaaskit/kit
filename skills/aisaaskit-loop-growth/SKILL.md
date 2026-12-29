---
name: aisaaskit-loop-growth
description: "[L1 Loop 3] Orchestrates 8D growth audits, check site traffic, D1 funnel drops, non-QA session forensics, SEO/GEO acquisition, unit economics, outreach/distribution, and 14-day conversion experiments. Not for functional bugs (use aisaaskit-loop-qa)."
---

# Loop 3: Growth & Conversion Orchestrator (`aisaaskit-loop-growth`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S5** · Loop: `L3_saas_growth_conversion` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Checking live site traffic, running weekly/daily 8D growth audits, investigating D1 funnel drops via non-QA session trails, auditing 4-layer unit economics, or running distribution/outreach and 14-day conversion experiments.

## 2. When NOT to Use (Routing)
- **Functional outages, broken journeys, or tracking bugs** → route to `aisaaskit-loop-qa` before running conversion experiments.
- **Pre-build new-site discovery** → use `aisaaskit-site-discovery`.
- **Static SSR/Schema/FAQ/IndexNow component rules** → compose `aisaaskit-seo-geo`.
- **Read-only competitor teardown or deep topic research** → compose `aisaaskit-research`.

## 3. Core Pipeline & Commands

| Phase | Action & Gate | Core Commands |
|---|---|---|
| **1. `detect`** | Verify sync watermarks, tracking inversions & `data_coverage.blind_spots` before attributing any drop | `aisaaskit growth sync status --env production --json` · `aisaaskit growth audit --days 7 --env production --json` |
| **2. `diagnose`** | Run 8D diagnosis, funnel, SEO & 4-layer economics; inspect 5–10 real non-QA D1 session trails and write 3-line forensic chain | `aisaaskit growth diagnose --project <id> --days 7 --env production --json` · `aisaaskit growth funnel --project <id> --days 28 --env production --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` · `aisaaskit growth seo --project <id> --days 28 --env production --json` |
| **3. `plan`** | Lock single-variable hypothesis, baseline, primary metric, guardrails & window under `canary_mutex` | `aisaaskit growth experiment create --project <id> --env production --file ./experiment.json --json` |
| **4. `act`** | **Interactive CLI**: synchronous edit → build → test → deploy → `project qa walkthrough` → change log (CLI auto-syncs local `.aisaas/state/growth-ledger.json`). **Patrol `scoped_repair` worktree**: local build/test/commit only (Host 2PC deploys) | `aisaaskit project qa walkthrough --project <id> --env production --browser --json` · `aisaaskit growth change log --project <id> --env production --file ./change.json --json` |
| **5. `attribute`** | Evaluate only after `window_days` & `min_sample_size` complete (CLI auto-resolves the project's single running experiment when `<id>` is omitted); P0/P1 hotfix preemption marks `confounded_by_release` | `aisaaskit growth experiment evaluate --project <id> --env production --json` |

## 4. References (Load On Demand)
- Full 8D audit, D1 session forensics, IndexNow, promotion/outreach/email CLI, dual registration & external directory reality: [references/growth-ops-and-funnel.md](./references/growth-ops-and-funnel.md)
- Archetype playbooks (tool-first, AI credits, game portal, legacy) & D1 forensic hygiene filters: [references/site-profiles-index.md](./references/site-profiles-index.md)
- Auth preflight contract: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Action-First vs `O1–O4`/`S1–S4` human takeover rubric: [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon JSON, handoff & Vault credential contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Telemetry-First & QA Cost Hygiene**: Never attribute conversion drops while sync watermarks are stale or tracking inversions fire (`aisaaskit-loop-qa` first). Track `mcp_quota_hit` alongside `mcp_tool_call`; separate QA/eval LLM token batches (`X-AISaaS-QA: 1` isolates D1 funnels without waiving upstream LLM token billing) when reading `growth economics`; check expiring Vault tokens (`<=14d`) via `aisaaskit console cred list --env production --json`.
2. **Dual Ship Mode (Interactive CLI vs Patrol Worktree)**: **Interactive CLI sessions** complete build, test, deploy, QA walkthrough (rollback on fail), and change/experiment registration (`growth change log` and `growth experiment create` automatically project into local `.aisaas/state/growth-ledger.json` alongside Console) synchronously in one turn. **Patrol Daemon Isolated Worktrees (`scoped_repair`)** follow `../aisaaskit-platform-evolve/references/daemon-handoff-contract.md` — build, test, and commit locally in the worktree, NEVER run `deploy push` inside the subagent, and hand off to Host 2PC.
3. **Single-Canary & Anti-Churn**: Hold one experiment per site; never churn copy/titles during active observation windows; 2 opposite edits on one module within 24h trip the ping-pong breaker.
4. **Action-First Growth & `zsh` Safety**: Ship safe SSR/SEO/GEO fixes, internal links, and IndexNow directly; pass multi-line/backtick payloads via `--file` or `<<'EOF'` heredoc (never double quotes in `zsh`). Escalate ONLY on `O1–O4` or `S1–S4` (e.g., `>2,000` credits/batch, live pricing, public outreach after drafting via `growth mail draft`).
5. **Flywheel & Stop-Loss**: Track `d7_d13_return_rate` & `peer_share_conversion`; after 2×14d rounds at `<10%` D7–D13 + `$0` rev, add a Weekly Patrol Digest hook or run `aisaaskit project freeze --project <id> --env production --json`.
