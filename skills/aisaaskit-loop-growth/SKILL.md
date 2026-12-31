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
| **1. `detect`** | Sync watermarks, inversions, `blind_spots`, weekly review & `<30` 7d guard | `aisaaskit growth sync status --env production --json` · `aisaaskit growth audit --days 7 --env production --json` · `aisaaskit growth review weekly --dry-run --env production --json` |
| **2. `diagnose`** | 8D audit, `2a`/`2b`, content ROI, 4-layer economics, 5–10 non-QA trails & 4-path drop-off | `aisaaskit growth diagnose --project <id> --days 7 --env production --json` · `aisaaskit growth funnel --project <id> --days 28 --env production --json` · `aisaaskit growth distribution content-funnel --project <id> --env production --json` · `aisaaskit growth promote roi --project <id> --days 14 --env production --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` |
| **3. `plan`** | Single-variable `canary_mutex`; register `<asset_id>`, 1280×720 media, schedule queue & retire drafts | `aisaaskit growth experiment create --project <id> --env production --file ./experiment.json --json` · `aisaaskit growth promote media --url https://<domain> --project <id> --capture-before-after --dry-run --json` · `aisaaskit growth promote kit --project <id> --schedule --env production --json` · `aisaaskit growth publish adapters --env production --json` · `aisaaskit growth distribution retire --project <id> --env production --json` |
| **4. `act`** | CLI: sync build->deploy->walkthrough->log; Patrol: local commit (Host 2PC). Queue & reconcile | `aisaaskit project qa walkthrough --project <id> --env production --browser --json` · `aisaaskit growth change log --project <id> --env production --file ./change.json --json` · `aisaaskit growth publish list --env production --json` · `aisaaskit growth publish run-due --dry-run --env production --json` · `aisaaskit growth distribution reconcile --project <id> --env production --json` |
| **5. `attribute`** | Evaluate after `window_days` & `min_sample_size`; P0/P1 hotfix sets `confounded_by_release` | `aisaaskit growth experiment evaluate --project <id> --env production --json` |

## 4. References (Load On Demand)
- 8D audit, `2a`/`2b`, Asset-First UTM/`ak_pl`, publish queue, media, 4-path & D1 forensics: [references/growth-ops-and-funnel.md](./references/growth-ops-and-funnel.md)
- Archetypes & D1 hygiene: [references/site-profiles-index.md](./references/site-profiles-index.md)
- Auth preflight: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Takeover rubric (`O1–O4`/`S1–S4`): [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon JSON, handoff & Vault: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Asset-First Attribution**: Register in `distribution_assets` first -> `<asset_id>`; inject `utm_content=<asset_id>` and decouple `ak_pl=<placement>` (`bio`, `pinned`, `reply_<lead_id>`). NEVER put `bio` into `utm_content`.
2. **Honest `2a`/`2b` Telemetry & Guards**: Split `2a` (`sample_viewed`) vs `2b` (`own_input_preview_done`). Never count `email_sent` as D7–D13 return; keep platform-omitted clicks `null` (`unavailable_platform_omitted`, never `0`). `<30` 7d visitors = alert only (no auto-prune/pause); ban 28d removal of SEO long-tail pages. Fix stale watermarks/tracking inversions first (`aisaaskit-loop-qa`); separate QA LLM token batches in `growth economics`.
3. **Reconciling & Anti-Mispublish**: External publish/send timeout (`remote_applied=unknown`/`RECONCILING_REQUIRED`) enters `reconciling` -> read-back via `growth distribution reconcile` before retry; escalate to human after 3 unknowns. Mark superseded drafts `retired` (`growth distribution retire`) with replacement pointer.
4. **Dual Ship Mode, Single-Canary & `zsh` Safety**: Interactive CLI ships+logs synchronously (syncs `.aisaas/state/growth-ledger.json`); Patrol `scoped_repair` builds/tests/commits locally only (never subagent `deploy push`, hand off to Host 2PC). Hold 1 experiment/site; pass multi-line/backtick payloads via `--file`/`<<'EOF'`; escalate only on `O1–O4`/`S1–S4`.
5. **High-Leverage Distribution & Stop-Loss**: X cold start = 0 links in main post + UTM link in Reply #1/#2 staggered 2–3h; pair vertical apps with `github_rules_repo`; harvest replies (`social_metrics_reply_watch`); 2×14d at `<10%` D7–D13 + `$0` rev -> Weekly Patrol Digest or `aisaaskit project freeze --project <id> --env production --json`.
