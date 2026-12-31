---
name: aisaaskit-loop-growth
description: "[L1 Loop 3] Orchestrates 8D growth audits, check site traffic, D1 funnel drops, non-QA session forensics, SEO/GEO acquisition, unit economics, outreach/distribution, and 14-day conversion experiments. Not for functional bugs (use aisaaskit-loop-qa)."
---

# Loop 3: Growth & Conversion Orchestrator (`aisaaskit-loop-growth`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S5** · Loop: `L3_saas_growth_conversion` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Checking traffic, running 8D growth audits, D1 non-QA session forensics, 4-layer economics, distribution/outreach, and 14-day conversion experiments.

## 2. When NOT to Use (Routing)
- Functional/tracking bugs → `aisaaskit-loop-qa`; S0 discovery → `aisaaskit-site-discovery`; SEO/GEO guards → `aisaaskit-seo-geo`; Read-only research → `aisaaskit-research`.

## 3. Core Pipeline & Commands

| Phase | Action & Gate | Core Commands |
|---|---|---|
| **1. `detect`** | Sync watermarks, inversions, `blind_spots`, weekly review & `<30` 7d guard | `aisaaskit growth sync status --env production --json` · `aisaaskit growth audit --days 7 --env production --json` · `aisaaskit growth review weekly --dry-run --env production --json` |
| **2. `diagnose`** | 8D audit, `2a`/`2b`, content ROI, 4-layer economics & 4-path drop-off | `aisaaskit growth diagnose --project <id> --days 7 --env production --json` · `aisaaskit growth funnel --project <id> --days 28 --env production --json` · `aisaaskit growth distribution content-funnel --project <id> --env production --json` · `aisaaskit growth promote roi --project <id> --days 14 --env production --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` |
| **3. `plan`** | Single-variable `canary_mutex`, `<asset_id>`, media, auto-draft & queue | `aisaaskit growth experiment create --project <id> --env production --file ./experiment.json --json` · `aisaaskit growth promote media --url https://<domain> --project <id> --capture-before-after --dry-run --json` · `aisaaskit growth promote kit --project <id> --schedule --env production --json` · `aisaaskit growth publish auto-draft --dry-run --env production --json` · `aisaaskit growth publish adapters --env production --json` · `aisaaskit growth distribution retire --project <id> --env production --json` |
| **4. `act`** | Sync deploy/log or Patrol commit; 2-stage QA, queue, metrics & reconcile | `aisaaskit project qa walkthrough --project <id> --env production --browser --json` · `aisaaskit growth change log --project <id> --env production --file ./change.json --json` · `aisaaskit growth publish qa-check --file ./post.md --platform devto --stage pre_media --json` · `aisaaskit growth publish list --env production --json` · `aisaaskit growth publish run-due --dry-run --env production --json` · `aisaaskit growth publish sync-metrics --project <id> --env production --json` · `aisaaskit growth distribution reconcile --project <id> --env production --json` |
| **5. `attribute`** | Evaluate after `window_days` & `min_sample_size`; P0/P1 sets `confounded_by_release` | `aisaaskit growth experiment evaluate --project <id> --env production --json` |

## 4. References (Load On Demand)
- 8D audit, `2a`/`2b`, Asset-First UTM/`ak_pl`, 2-stage QA, publish queue, media & 4-path forensics: [references/growth-ops-and-funnel.md](./references/growth-ops-and-funnel.md)
- Archetypes & D1 hygiene: [references/site-profiles-index.md](./references/site-profiles-index.md)
- Auth preflight: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Takeover rubric (`O1–O4`/`S1–S4`): [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon JSON, handoff & Vault: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Asset-First Attribution & 1P Anti-Bounce Telemetry**: Register in `distribution_assets` -> `<asset_id>`; bind `utm_content=<asset_id>` and decouple `ak_pl=<placement>` (NEVER put `bio` in `utm_content`). Enforce `500ms` dwell + `40px` scroll debounce (`createEngagementTracker`) and persist SPA landing attribution + `sample` split tags (`persistLandingAttribution`) so `2a` (`sample_viewed`) never pollutes `2b` (`own_input_preview_done`).
2. **Honest Telemetry & Sample Guards**: Never count `email_sent` as D7–D13 return; keep platform-omitted clicks `null` (`unavailable_platform_omitted`, never `0`). `<30` 7d visitors = alert only (no auto-prune/pause); ban 28d deletion of SEO long-tail pages. Fix stale watermarks/inversions first (`aisaaskit-loop-qa`); separate QA LLM tokens in `growth economics`.
3. **Scope-Aware Experiment Window & Reconciling**: `deploy plan`/`push` enforces `deploy.active_experiment_scope_guard` (changes touching frozen experiment `target_page` hard-block; override only via `--override-experiment-guard`; pure backend/infra changes with zero overlap pass `scope_safe: true`). Publish timeouts (`remote_applied=unknown`) enter `reconciling` -> `growth distribution reconcile` before retry (max 3 unknowns -> human); retire superseded drafts via `growth distribution retire`.
4. **Dual Ship & Single-Canary**: Interactive CLI ships+logs synchronously; Patrol `scoped_repair` commits locally only (Host 2PC deploys). Hold 1 experiment/site; pass multi-line/backtick payloads via `--file`/`<<'EOF'`; escalate only on `O1–O4`/`S1–S4`.
5. **Two-Stage QA, Distribution & Stop-Loss**: Run `growth publish qa-check` (`pre_media` -> `pre_publish`, never conflate `needs_media` with `pass`); X cold start = 0 links in main post (<=280 chars) + Reply #1 UTM (staggered 2–3h); pair vertical apps with `github_rules_repo`; harvest replies (`social_metrics_reply_watch`); 2×14d at `<10%` D7–D13 + `$0` rev -> Weekly Patrol Digest or `aisaaskit project freeze --project <id> --env production --json`.
