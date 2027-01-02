---
name: aisaaskit-loop-growth
description: "[L1 Loop 3] Orchestrates 8D growth audits, check site traffic, D1 funnel drops, non-QA session forensics, SEO/GEO acquisition, unit economics, outreach/distribution, and 14-day conversion experiments. Not for functional bugs (use aisaaskit-loop-qa)."
---

# Loop 3: Growth & Conversion Orchestrator (`aisaaskit-loop-growth`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S5** · Loop: `L3_saas_growth_conversion` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Traffic/8D audits, 2-Stage Growth Sprints, D1 non-QA forensics, 4-layer economics, publishing/outreach, and 14-day experiments.

## 2. When NOT to Use (Routing)
- Functional/tracking bugs → `aisaaskit-loop-qa`; S0 discovery → `aisaaskit-site-discovery`; SEO/GEO guards → `aisaaskit-seo-geo`; Read-only research → `aisaaskit-research`.

## 3. Core Pipeline & Commands

| Phase | Action & Gate | Core Commands |
|---|---|---|
| **1. `detect`** | Sync watermarks, inversions, `blind_spots`, weekly review & `<30` 7d guard | `aisaaskit growth sync status --env production --json` · `aisaaskit growth audit --days 7 --env production --json` · `aisaaskit growth review weekly --dry-run --env production --json` |
| **2. `diagnose`** | **Stage 1 Sprint**: free D1/GSC/BYOK (`0 cr`) + capped GEO sweep (`<=25 cr`) + active experiment check + 8D/economics | `aisaaskit growth diagnose --project <id> --days 7 --env production --json` · `aisaaskit growth funnel --project <id> --days 28 --env production --json` · `aisaaskit growth distribution content-funnel --project <id> --env production --json` · `aisaaskit growth promote roi --project <id> --days 14 --env production --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` |
| **3. `plan`** | 1-var `canary_mutex`, Post-Result Capability Ladder, `<asset_id>`, media & queue | `aisaaskit growth experiment create --project <id> --env production --file ./experiment.json --json` · `aisaaskit growth promote media --url https://<domain> --project <id> --capture-before-after --dry-run --json` · `aisaaskit growth promote kit --project <id> --schedule --env production --json` · `aisaaskit growth publish auto-draft --dry-run --env production --json` · `aisaaskit growth publish adapters --env production --json` · `aisaaskit growth distribution retire --project <id> --env production --json` |
| **4. `act`** | **Stage 2 Sprint**: ship & log + S3 draft pack (Gmail drafts, `devto` `awaiting_a4`, Short script, `human-owner` ticket); 2-stage QA & reconcile | `aisaaskit project qa walkthrough --project <id> --env production --browser --json` · `aisaaskit growth change log --project <id> --env production --file ./change.json --json` · `aisaaskit growth publish qa-check --file ./post.md --platform devto --stage pre_media --json` · `aisaaskit growth publish list --env production --json` · `aisaaskit growth publish run-due --dry-run --env production --json` · `aisaaskit growth publish sync-metrics --project <id> --env production --json` · `aisaaskit growth distribution reconcile --project <id> --env production --json` |
| **5. `attribute`** | Evaluate after `window_days` & `min_sample_size`; P0/P1 marks `confounded_by_release` | `aisaaskit growth experiment evaluate --project <id> --env production --json` |

## 4. References (Load On Demand)
- 2-Stage Sprint SOP, Capability Ladder, 8D/D1 forensics, `2a`/`2b` & experiment freeze: [references/growth-ops-and-funnel.md](./references/growth-ops-and-funnel.md)
- Asset-First UTM/`ak_pl`, YouTube `L1_delayed`/`youtube_draft`, Publish Queue & Outreach: [references/distribution-and-publish.md](./references/distribution-and-publish.md)
- Promo media, `preheat-handoff`, video render & `video-gate`: [references/promo-media-and-video.md](./references/promo-media-and-video.md) · Archetypes: [references/site-profiles-index.md](./references/site-profiles-index.md)
- Auth, Credits, Takeover & Host-2PC: [auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md) · [seo-geo-levers.md](../aisaaskit-seo-geo/references/seo-geo-levers.md) · [human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Asset-First & Anti-Bounce**: Mint `<asset_id>` (`utm_content=<asset_id>`, `ak_pl=<placement>`, never `utm_content=bio`); enforce `500ms`/`40px` (`createEngagementTracker`) & `persistLandingAttribution` (`2a` != `2b`).
2. **Honest Telemetry**: Never count `email_sent` as D7–D13 return; omitted platform clicks = `null` (`unavailable_platform_omitted`); `<30` 7d UV = observe only; ban 28d SEO page deletion; separate QA LLM tokens.
3. **Experiment Scope & Capability Ladder**: 1 canary/site (`deploy.active_experiment_scope_guard`: `scope_safe: true` backend passes; frozen routes require `--override-experiment-guard`). After `2b` results, show a non-login-wall Capability Ladder (no save-only toasts).
4. **Reconciling, 2-Stage QA & Stop-Loss**: Timeouts -> `reconciling` -> `reconcile` (max 3 unknowns -> human); `retire` stale drafts; `qa-check` `pre_media` -> `pre_publish`; X = 0 links in main post + Reply #1 UTM; 2×14d `<10%` D7–D13 + `$0` -> Weekly Patrol Digest or `project freeze`; obey Host-2PC.
