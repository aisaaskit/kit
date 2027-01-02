# Opportunity Radar Anti-False-Positive Rules, KD Benchmark & Kill Gates (Level 3 Reference)

Load this reference during S0 (`aisaaskit-site-discovery`) for radar screening, Upwork/Trends mining, US(2840) 4-kw KD + `delivery_fit`, OpenSEO clusters, and Commercial Kill Gates. For S0.5 seed leads, smoke-tests, keyword locks & Pre-Mortem template, see [s05-smoke-test-and-locks.md](./s05-smoke-test-and-locks.md). For BYO `0 cr` vs Platform-Managed credit rates, see [seo-geo-levers.md](../../aisaaskit-seo-geo/references/seo-geo-levers.md).

## 0. Pinned Checklist: Opportunity Radar 4 Anti-False-Positive Iron Rules & `MERGE_BEFORE_MINT`
Apply these 4 deterministic screens BEFORE promoting any radar signal into a discovery brief or ticket:
1. **Trustpilot Pure Support / Billing / Account-Ban Rant Cap**: Demote and hard-cap review complaints that are purely customer service delays, refund/billing disputes, or platform account-ban rants (not product workflow or missing-tool pain) so they never inflate demand scores.
2. **Keyword Alignment Guard (Ban Generic / Single-Token / Pure-Nav Mismatch)**: Reject single-token overlaps, generic stopword matches, or pure navigational brand queries when linking search volume to a candidate pain thread — require exact multi-token workflow intent alignment.
3. **Strict Original `published_at` Recency Decay (Block Archaeological Threads)**: Score freshness strictly from the source post's original `published_at` timestamp (never scrape/ingest time) and drop archaeological pre-2024 threads masquerading as current pain.
4. **Pure Supply-Side / 0-Star Cross-Week Repo Farming Cap + `heavy_infra` + Sandbox Asset Reuse (`MERGE_BEFORE_MINT`)**:
   - Hard-cap pure supply-side lists ("awesome-*", directory dumps) and 0-star repos farmed across weeks as non-demand noise.
   - Classify multi-tenant OAuth, deep ERP/accounting write-integrations, or heavy runtime compliance pipelines as **`heavy_infra`** and defer at S0 unless backed by `>=5` paid smoke-test commitments.
   - **`MERGE_BEFORE_MINT` Asset Reuse**: Before proposing a new domain, check existing sandbox incubator assets and live fleet hubs — **prefer folding validated sandbox utilities into an existing live domain (`/tools/<slug>`)** to compound Domain Rating, analytics, and checkout instead of minting a cold domain.

## 1. Step 1: Fleet Dedup (`site/*`), WIP Freeze & Baseline Brief
Check auth ([auth-preflight.md](../../aisaaskit-dev/references/auth-preflight.md)), existing portfolio dossiers (`site/*`), `pitfall/*`, and `$0`-revenue prod counts:
```bash
aisaaskit discover wiki index --env production --json
aisaaskit discover wiki query 'site/' --env production --json
aisaaskit discover wiki read site/<existing-site-slug> --env production --json
aisaaskit discover wiki query '<niche or pain>' --env production --json
aisaaskit discover wiki topic list --min-score 60 --env production --json
aisaaskit project list --env production --json
aisaaskit discover brief --seed '<seed keyword>' --site-type <tool|ai_tool|game_portal> --trends --json
```
Inspect `opportunity_score`, `commercial_viability` (`go` | `merge_into_existing` | `watch` | `no_go`, `free_incumbent_killers`, `usage_frequency_hint`, `cpc_trap_warning`, `merge_recommended_project`, `first_party_evidence`, `trends_evergreen`, `kill_gate_failures`), `trademark_clean`, `portfolio_conflicts`, `serp_weakness_score`, and `available_domains`.

## 2. Upwork / Freelancer Action-Keyword Radar & Trends Breakout Mining
- **Upwork / Freelancer Action-Keyword Radar**: Mine paid freelance jobs with budgets/retainers by workflow phrases (3+ independent recent posts -> seed + S0.5 leads):
  - **Recurring Cadence**: `"every Monday"`, `"every week"`, `"monthly close"`, `"recurring report"`, `"end of month"` (`>=12–52x/yr`).
  - **Manual Transform / Audit**: `"manual reconciliation"`, `"reconcile CSV"`, `"clean up spreadsheet"`, `"cross-check"`, `"flag discrepancies"`.
  - **Self-Serve Handover**: `"change fields myself"`, `"handover"`, `"so my team can run it"`, `"without calling a developer"`, `"editable template"`.
  - **Deliverable Boundary**: `"export to PDF"`, `"client-ready report"`, `"audit trail"`, `"upload bank/invoice/log file"` (natural `402` boundary).
- **Google Trends Rising / Breakout (`discover brief --trends`)**: Reverse-mine `"Breakout"` and `+200%+` operational queries into problem nouns before high-DR incumbents build tools, then screen durability against Gate 5 (`evergreen`/`rising_new` vs `<6`-wk `short_pulse`).

## 3. Step 2: Unified US(2840) 4-Keyword Exact KD, `delivery_fit` & Cluster Probe
- **Unified US(`2840`) 4-Keyword Benchmark**: Compare candidates apples-to-apples via 1 head term + 2 workflow/format modifiers + 1 commercial/comparison modifier:
  ```bash
  aisaaskit discover keywords --queries '<head>,<modifier-1>,<modifier-2>,<commercial-mod>' --location 2840 --lang en --json
  ```
  Rank by: (1) lowest average KD (flag `>40` without non-SEO loop), (2) lowest long-tail KD (`<=25` beachhead), (3) CPC intent (screen `>=$15` + free giants under `HIGH_CPC_LEADGEN_TRAP`).
- **`delivery_fit` Screen**:
  - **`zero_oauth` (Default GO)**: Direct CSV/PDF/JSON/XLSX upload, paste, or public URL audit -> instant first value, zero OAuth consent.
  - **`light_webhook_or_key` (Conditional GO)**: Single read-only API key/webhook after a working `zero_oauth` first-screen preview.
  - **`heavy_oauth_or_scraping` / `heavy_infra` (Defer)**: Multi-tenant OAuth review or fragile authenticated scraping -> reject at S0 without `>=5` paid smoke-test commitments.
- **15–30 Keyword Cluster & SERP (CLI Vault First, Zero External MCP by Default)**:
  ```bash
  aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json
  aisaaskit discover keywords --queries '<seed>' --managed --dry-run --json
  aisaaskit discover serp --query '<primary keyword>' --json
  aisaaskit discover wiki eval run --split all --env production --json
  aisaaskit discover wiki eval run --split all --env production --dispatch-judge --dry-run --json
  ```
  Do not call external `openseo` MCP tools unless CLI reports Vault `openseo_api_key` unavailable; mark missing volume `pending_openseo_auth` (never fabricate).

## 4. Six Mandatory Commercial Kill Gates + WIP Freeze
1. **Gate 1 — `FREE_INCUMBENT_KILLER`**: Name #1 free Page-1 incumbent; `>=2` free giants in top-5 -> `NO-GO` without unmistakable workflow moat (batch/CSV, hosted MCP, shareable approval link, local-browser privacy).
2. **Gate 2 — `LOW_FREQUENCY_SUBSCRIPTION_MISMATCH`**: Name exact `402` trigger & annual hits/user; ban subscriptions on `once_per_year` utilities (use one-time packs/ads/lead-gen or kill).
3. **Gate 3 — `TINY_SEARCH_DEMAND` / `HIGH_CPC_LEADGEN_TRAP`**: Require 15–30 kw batch with `reachable_cluster_vol >= 3,000/mo` (or explicit non-SEO loop) + `>=2` independent `paid_saas` competitors + `has_indie_on_page1` check; flag CPC `>=$15` + free giants.
4. **Gate 4 — `MERGE_BEFORE_MINT` & Persona Hub Default**: Overlap with any live fleet site -> default `MERGE_INTO:<site>` (`/tools/<slug>`). Standalone spin-out is an S5 graduation unlocked only after real organic clicks + `upgrade_intent`.
5. **Gate 5 — 5-Yr Trends (`SHORT_PULSE_TREND_ONLY` / `DECLINING_TREND_DEMAND`)**: `<6`-wk hype spikes -> `MERGE_INTO:<hub>` (or `no_go` without hub); 3+ declining annual peaks or 3-yr `>=35%` drop -> `no_go`.
6. **Gate 6 — `STATIC_FORM_NO_MOAT_SUBSCRIPTION`**: Block static-form text generators from monthly subscriptions unless `first_party_evidence.moat_verified` confirms BOTH external 1P evidence (live crawl/audit/snapshot/regulatory DB) AND a recurring monitor hook (patrol/alerts/cron/digest).
7. **Portfolio WIP Freeze**: Block `project init` and new domain purchases while `>=3` active commercial production sites sit at `$0` revenue.

## 5. Step 3: Competitor Monetization Spy & Domain Check
Batch-inspect 2–5 Page-1 competitors for `monetization_tier` (`paid_saas` vs `ad_only`/`free_lead_magnet`), `free_utility_threat`, `sitemap_url_count`, and Day-1 SEO/GEO gaps:
```bash
aisaaskit discover spy --urls 'https://<c1>,https://<c2>,https://<c3>' --json
aisaaskit discover brief --seed '<candidate>' --site-type <tool|ai_tool|game_portal> --competitor 'https://<c1>' --exclude-dir <repo> --json
aisaaskit discover suggest --query '<seed>' --expand --json
aisaaskit discover pain --query '<competitor or problem>' --limit 10 --json
aisaaskit discover domain --names 'a.com,b.app,c.io,d.dev' --available-only --json
```
*(Game portals also check `aisaaskit game policy check`.)*
