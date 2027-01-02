# 2-Stage Growth Sprint, 8D Diagnosis, D1 Forensics & Experiment Freeze (Level 3 Reference)

Load this reference during Loop 3 (`aisaaskit-loop-growth`) audits, D1 non-QA forensics, 2-Stage Growth Sprints, or experiment governance. Authoritative source for the **Active Experiment Freeze Whitelist**. For auth preflight, see [auth-preflight.md](../../aisaaskit-dev/references/auth-preflight.md); for Host-2PC & `zsh` heredoc quoting, see [daemon-handoff-contract.md](../../aisaaskit-platform-evolve/references/daemon-handoff-contract.md); for BYO `0 cr` vs Platform-Managed credit rates, see [seo-geo-levers.md](../../aisaaskit-seo-geo/references/seo-geo-levers.md).

## 1. 2-Stage Growth Sprint SOP (Battle-Tested High-Leverage Cadence)
Run growth sprints in two clean parallelized stages so zero engineering or paid credits are wasted:
- **Stage 1 — Concurrent Free Intelligence + Capped GEO + Experiment Boundary Check**:
  1. **Free Telemetry & Indexing**: Run `growth diagnose`, `growth funnel`, `growth seo`, `growth economics`, and 5–10 real D1 session-trail queries (`SELECT` only) in parallel.
  2. **BYOK `0 cr` Keyword Research**: Expand target cluster via `discover keywords` (BYOK OpenSEO, `0 cr`, 24h cache) and check `discover keyword-lock check`.
  3. **Budget-Capped GEO Sweep (`<= 25 cr` / sprint)**: Preview with `aisaaskit growth geo sweep --project <id> --env production --dry-run --json` first; cap actual spend strictly at `<= 25 cr` per sprint.
  4. **Active Experiment Boundary Audit**: Run `aisaaskit growth experiment list --project <id> --env production --json` to lock the exact frozen `target_page` boundary before planning any code edits.
- **Stage 2 — Concurrent Full-Stack Ship + S3 90%-Ready Outreach Draft Pack**:
  1. **Engineering Ship (Non-Frozen or Approved Experiment Surfaces)**: Implement minimal evidence-backed changes (incl. Post-Result Capability Ladder below), run `build -> test -> deploy -> QA walkthrough -> growth change log` synchronously (or local worktree commit in Patrol Host-2PC mode).
  2. **S3 Outreach Draft Pack (90% Pre-Handoff Rule)**: In parallel, prepare ready-to-click drafts without crossing S3 auto-send boundaries:
     - **Gmail Drafts** via `growth mail draft` / `growth outreach draft --create-gmail-draft`;
     - **`dev.to` Article Draft** queued in `awaiting_a4` (`growth publish schedule --platform devto ...`);
     - **Short/Reels Video Script + Storyboard** (`growth promote video --dry-run`);
     - **Single `in_review` Ticket (`assignee_agent_id: "human-owner"`)** summarizing exact assets, draft IDs, and 1-click publish/send steps.

### Post-Result Capability Ladder (Non-Login-Wall Conversion Principle)
When a visitor completes a free `2b` own-input action, **NEVER block the core result behind a login wall and NEVER ship a dead-end "Saved!" toast with no utility**. Mount a 3-rung **Post-Result Capability Ladder** beside the deliverable:
1. **Rung 1 (Instant Free Value, Zero Login)**: Complete verdict/preview + Copy / lightweight export so visitors immediately trust output quality.
2. **Rung 2 (High-Utility Workflow Step, Soft Auth / Free Allowance)**: Concrete next job (shareable read-only client link `/s/:token`, multi-row batch compare, structured CSV/PDF artifact, or saved history tied to a real workflow).
3. **Rung 3 (Natural HTTP `402` Commercial Boundary)**: High-volume batch processing, deep AI/API-metered audit, automated Weekly Patrol Digest monitoring, or team/white-label export.

## 2. Full-Picture 8-Dimension Diagnosis (Blind-Spot Gate)
Never propose edits from top-line UV/GSC alone. Audit all **8 dimensions** and disclose `data_coverage.blind_spots`: (1) traffic & channel conversion, (2) AI referrals & single-page concentration, (3) funnel drop-offs & tracking inversions (`downstream > upstream`), (4) landing conversion leaks, (5) Google/Bing indexing & rank `<=15` zero-click GSC queries (respect 48h lag), (6) MCP/extension adoption, (7) 4-layer unit economics (MRR/Gross/Net/Contribution) + revenue/distribution assets, (8) 1P device/segment splits.
- Key commands:
  - `aisaaskit project list --env production --json`
  - `aisaaskit growth audit --days 7 --digest --triage --env production --json`
  - `aisaaskit growth sync status --project <id> --env production --json` · `aisaaskit growth sync run --env production --days 7 --json`
  - `aisaaskit growth diagnose --project <id> --days 7 --env production --json` · `--since latest_change`
  - `aisaaskit growth funnel --project <id> --days 28 --env production --json`
  - `aisaaskit growth breakdown --project <id> --by <query|page|source|ai|device|game|mcp|error> --days 7 --env production --json`
  - `aisaaskit growth seo --project <id> --days 28 --env production --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` · `--env local`
  - `aisaaskit ops ticket list --dispatchable --env production --json` · `aisaaskit ops ticket close <act_id> --reason dismissed --note "<rationale>" --env production --json`

## 3. Direct D1 Non-QA Session-Trail Forensics (5–10 Real Visitors)
Before editing conversion UI/APIs:
1. Sample **5–10 real (non-QA, non-bot)** sessions around the sharpest cliff via read-only `SELECT` (see [site-profiles-index.md](./site-profiles-index.md)).
2. Order by `ts ASC` and inspect entry/UTM/viewport, event timing, error codes/`429`/timeouts, scroll depth at exit, and repeat usage.
3. Write the **3-line forensic chain**: (a) **Observed Macro Cliff**, (b) **Session-Trail Evidence (`K/N` sessions)**, (c) **Minimal Fix + Verification Metric**. If drop is low sample, active window, or transient blip, record and do **not** ship speculative edits.

## 4. `2a`/`2b` Honest Telemetry, Retention Stop-Loss & 4-Path Matrix
- **`2a` vs `2b` Split**: Always separate **`2a` (`sample_viewed`)** from **`2b` (`own_input_preview_done`)** using `createEngagementTracker({ minDwellMs: 500, minScrollY: 40 })` + `persistLandingAttribution()` (`@aisaaskit/kit/browser`).
- **Non-Fabrication & Sample Guards**:
  - Never count `email_sent` as D7–D13 return; `d7_d13_return_rate` counts real repeat value events in `[t0+7d, t0+14d)` (`immature_window`/`unmeasured` != `0%`).
  - Record platform-omitted metrics as **`null`** (`unavailable_platform_omitted`, never `0`).
  - **`< 30` 7d Visitors**: Alert/observe only — NEVER auto-prune/pause/kill on sub-30 noise.
  - **Ban 28d SEO Long-Tail Deletion**: Never delete/unpublish long-tail SEO pages at Day 28.
- **`peer_share_conversion` & Week-1 Snapshots**: Track `share_created -> share_opened (is_peer: true) -> peer_first_value` (`viral_k_factor`). During cold-start Week 1, pre-run 3–5 flagship snapshots on `/s/` or `/r/` and expose `/reports/index.json`.
- **Two-Round 14d Retention Stop-Loss**: After `>=2` consecutive 14d experiments with `d7_d13_return_rate < 10%` AND confirmed `$0` revenue -> ship a recurring pull-back hook (**Weekly Patrol Digest**) OR run `aisaaskit project freeze --project <id> --env production --reason "2x14d_low_retention_zero_rev" --json`.

### Four-Path Drop-Off Accountability Matrix
| Drop-Off Pattern | Root Accountability | Required Action |
|---|---|---|
| **1. Low landing clicks / visits** | Channel/topic/angle mismatch or X main-post link throttle | Iterate angle/visual (`growth promote media`), enforce X 0-link rule; respect `<30` guard |
| **2. High `2a`, low `2b`** | Hero/CTA/first-input friction | Clarify above-the-fold upload/paste CTA, add `zero_oauth` sample-to-own bridge, run 1-var experiment |
| **3. `2b` error or login-wall drop** | Product/UX/auth defect | Audit 5–10 D1 Session-Trails -> route directly to `aisaaskit-loop-qa` / `aisaaskit-dev` |
| **4. `2b` done, no D7–D13 / paid** | Missing recurring trigger or WTP gap | Send 1-question micro-interview (`growth email campaign` / `growth mail draft`) -> log to Wiki `pitfall/*` |

## 5. Active Experiment Freeze Whitelist & Dual Ledger Registration (Authoritative)
- **Single-Canary & Scope-Aware Freeze Whitelist (`deploy.active_experiment_scope_guard`)**:
  - Max 1 active experiment/site; never churn frozen `target_page` copy, `<title>`/`<h1>`/meta, `/llms.txt`, or tested layouts before both `window_days` and `min_sample_size` complete.
  - **Whitelisted (`scope_safe: true`) During Active Windows**: Pure technical metadata (`canonical`/`hreflang`/`robots`/HSTS/charset/sitemap/Bing verification), a11y fixes, backend/D1/SDK/security patches, and brand-new non-target routes pass automatically.
  - **Override**: Only P0/P1 regressions override via `--override-experiment-guard` (sets `confounded_by_release`).
- **Automatic Dual Registration** (auto-syncs local `.aisaas/state/growth-ledger.json`):
  - `aisaaskit growth change log --project <id> --env production --summary "<change>" --hypothesis "<hyp>" --expected-metric <metric> --commit-sha <sha> --deploy-id <release_id> --json`
  - `aisaaskit growth experiment create --project <id> --env production --change-id <change_id> --name "<name>" --hypothesis "<hyp>" --primary-metric first_value_rate --window-days 14 --min-sample-size 200 --json`
  - Lifecycle: `growth change list`, `growth experiment list`, `growth experiment evaluate`, `growth experiment stop <experiment_id> --project <id> --env production --verdict rollback --reason "<reason>" --json`.
