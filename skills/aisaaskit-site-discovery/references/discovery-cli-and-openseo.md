# Discovery CLI, Console Vault OpenSEO & Commercial Viability Kill Gates (Level 3 Reference)

Load this reference during `aisaaskit-site-discovery` (S0) when running baseline briefs, Console Vault OpenSEO cluster batches, competitor monetization spies, multi-domain checks, or writing Pre-Mortem discovery briefs back to the Wiki.

## 1. Step 1: Fleet De-Duplication (`site/*`), WIP Freeze & Baseline Brief
Verify Console auth (`aisaaskit whoami --env production --json`; if unauthenticated, run `aisaaskit login --env production`) and check existing portfolio dossiers (`site/*`), `pitfall/*` pages, and live production revenue status before inventing seeds:
```bash
aisaaskit discover wiki index --env production --json
aisaaskit discover wiki query 'site/' --env production --json
aisaaskit discover wiki read site/<existing-site-slug> --env production --json
aisaaskit discover wiki query '<niche or pain>' --env production --json
aisaaskit discover wiki topic list --min-score 60 --env production --json
aisaaskit project list --env production --json
aisaaskit discover brief --seed '<seed keyword>' --site-type <tool|ai_tool|game_portal> --trends --json
```
Inspect key output fields:
- `opportunity_score`, `score_breakdown` & `ranked`: 0–100 deterministic score across SERP weakness, user pain (distinct from supply repos), autocomplete demand, domain availability, OpenSEO economics, trademark redlines, portfolio conflicts, and `free_substitution_penalty` (`-20` to `-30` when >=2 free incumbents occupy top-5).
- `commercial_viability`: deterministic Pre-Mortem verdict (`commercial_verdict`: `go` | `merge_into_existing` | `watch` | `no_go`), `free_incumbent_killers` (`top5_free_killer_count`, `high_free_substitution_risk`, `has_indie_on_page1`), `usage_frequency_hint`, `cpc_trap_warning`, `merge_recommended_project` (`MERGE_INTO:<site>`), `first_party_evidence`, `persona_hub_default`, `trends_evergreen`, and `kill_gate_failures`.
- `trends_evergreen`: optional 5-year weekly Google Trends + 30-day rising query assessment fetched via DataForSEO (`--trends` or auto when DataForSEO is configured; cached under `~/.config/aisaas/cache/trends`, gracefully omitted when credentials are absent). Classifies curves as `evergreen`, `short_pulse` (`<6` active peak weeks), `declining` (3+ consecutive declining annual peaks or 3-year `>=35%` drop), `rising_new`, or `insufficient`.
- `trademark_clean`, `portfolio_conflicts`, & `soft_conflicts`: verify zero trademark hits and review any overlap with existing `site/*` pages, tracked keywords/competitors, or deployed AppGraph routes (add `--exclude-dir <repo>` for local siblings).
- `serp_weakness_score` & `top_serp_results`: page-1 SERP probe automatically enriched via CLI Console Vault `openseo_api_key`.
- `top_suggestions`, `top_pain_signals`, & `available_domains`: Google/DDG autocomplete, HN/GitHub/Reddit pain threads, and RDAP+DNS verified `.com`/`.app`/`.io` candidates.

## 1.5 Upwork / Freelancer Action-Keyword Radar & Trends Rising/Breakout Reverse-Mining
Before brainstorming tool names from scratch, mine **already-paid recurring labor** and **early breakout demand**:

### A. Upwork / Freelancer Action-Keyword Radar
Search paid freelance job posts (Upwork, Freelancer, Fiverr, agency RFPs) by **workflow, cadence, and handover action phrases** rather than software categories—jobs with fixed budgets or ongoing weekly/monthly retainers prove immediate willingness-to-pay:
| Signal Dimension | Action Keywords to Mine | What It Proves |
|---|---|---|
| **Recurring Ops Cadence** | `"every Monday"`, `"every week"`, `"monthly close"`, `"recurring report"`, `"end of month"` | Repeat usage (`>= 12–52x/yr`), eligible for subscription/credits |
| **Manual Transform / Audit** | `"manual reconciliation"`, `"reconcile CSV"`, `"clean up spreadsheet"`, `"cross-check"`, `"flag discrepancies"` | Deterministic rules/parser wedge with verifiable accuracy |
| **Self-Serve Handover Pain** | `"change fields myself"`, `"handover"`, `"so my team can run it"`, `"without calling a developer"`, `"editable template"` | Buyer wants a repeatable self-serve tool instead of bespoke consulting |
| **Deliverable Boundary** | `"export to PDF"`, `"client-ready report"`, `"audit trail"`, `"upload bank/invoice/log file"` | Natural HTTP `402` paywall boundary + shareable artifact loop |

Convert repeating paid job specs (3+ independent recent posts with budget/retainer proof) into candidate seeds and capture concrete buyer posts as S0.5 seed leads (`discover lead add`).

### B. Google Trends Rising / Breakout Reverse-Mining
Pair action-keyword mining with Google Trends **Rising / Breakout** queries (`discover brief --trends --json` 5-year weekly curve + 30-day rising/breakout terms):
- Reverse-mine `"Breakout"` and `+200%+` rising operational queries into problem nouns (e.g., new compliance rules, platform export formats, fee/tax schema updates) before high-DR SEO incumbents build dedicated tools.
- Immediately verify curve durability against Gate 5 (`evergreen` / `rising_new` vs `<6`-week `short_pulse` -> `MERGE_INTO:<hub>`).

## 2. Step 2: Unified US(2840) 4-Keyword Exact KD Benchmark, `delivery_fit` & OpenSEO Cluster
### A. Unified US(`2840`) 4-Keyword Exact KD Benchmark (Cross-Candidate Ranking)
To compare candidate niches apples-to-apples before investing in full 15–30 keyword expansion, run a standardized **4-Keyword Exact Benchmark** in **US (`--location 2840 --lang en`)** via CLI Vault OpenSEO:
1. **1 Core Head Term** (exact category/tool noun),
2. **2 Workflow/Format Long-Tail Modifiers** (e.g., `<core> csv`, `<core> pdf`, `<core> free`, `<core> checklist`),
3. **1 Commercial/Comparison Modifier** (e.g., `<core> software`, `<core> alternative`, `<core> automation`).

```bash
aisaaskit discover keywords --queries '<head>,<modifier-1>,<modifier-2>,<commercial-mod>' --location 2840 --lang en --json
```
Rank candidate niches strictly by:
1. **Average KD** across the 4 benchmark terms (lower wins; flag avg KD `> 40` unless backed by strong non-SEO distribution),
2. **Lowest Long-Tail KD** (must identify at least one realistic Page-1 beachhead `<= 25`),
3. **CPC** (commercial intent confirmation; still screen `>= $15` + free giants under `HIGH_CPC_LEADGEN_TRAP`).

### B. `delivery_fit` Screen (`zero_oauth` Preferred)
Score every candidate on **`delivery_fit`** before approving standalone build:
| `delivery_fit` Tier | Delivery Pattern | Priority & Rule |
|---|---|---|
| **`zero_oauth` (Preferred)** | Direct file upload (CSV/PDF/JSON/XLSX), raw text/code paste, or public URL audit — instant first value with zero OAuth consent | **Default GO preference**: fastest S2 build, lowest friction (`2a -> 2b`), zero third-party API breakage |
| **`light_webhook_or_key`** | Single user-supplied read-only API key or webhook export after a working `zero_oauth` sample mode | **Conditional GO**: MUST still deliver real `zero_oauth` preview on first screen |
| **`heavy_oauth_or_scraping`** | Requires multi-tenant OAuth app review (QuickBooks/Xero/Meta/Google Ads write scopes) or fragile authenticated scraping | **Defer / Deprioritize**: reject at S0 unless validated by `>= 5` paid smoke-test commitments and clear moat |

### C. Full 15–30 Keyword Cluster & SERP Probe (CLI First, External MCP Fallback Only)
Once a candidate wins the 4-keyword benchmark and `delivery_fit` screen, expand 15–30 realistic cluster modifiers (`suggest --expand` + competitor headings) and run a single batch lookup via the OAuth-free CLI Console Vault channel:
```bash
aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json
aisaaskit discover keywords --queries '<core seed>,<long-tail-1>,<long-tail-2>' --location 2840 --lang en --json
aisaaskit discover serp --query '<primary keyword>' --json
```
- `discover keywords` defaults to BYOK OpenSEO (`0 cr`, up to 700 keywords/batch with a 24h local cache) and also supports Console Platform-Managed lookup (`--managed`: `1 cr / batch <= 25 keywords`, previewable at `0 cr` via `aisaaskit discover keywords --queries '<seed>' --managed --dry-run --json`).
- **Wiki Eval Cost Clarity**: `aisaaskit discover wiki eval run --split all --env production --json` runs deterministic retrieval scoring at `0 cr`; adding `--dispatch-judge` costs `2 cr` (preview with `aisaaskit discover wiki eval run --split all --env production --dispatch-judge --dry-run --json`).
- **No Unnecessary External MCP**: Do NOT invoke external `openseo` MCP tools by default (they trigger Cloudflare Access OAuth popups and stall headless runners ~3m). Fall back ONLY if CLI explicitly reports `openseo_api_key` unavailable in Console Vault.
- **Anti-Fabrication**: If both CLI Vault and fallback MCP are unavailable, complete the brief with live `discover brief` / `discover serp` signals and mark quantitative metrics `pending_openseo_auth`.

## 3. Commercial Viability & 4 Mandatory Kill Gates (Pre-Mortem)
Low KD (`<= 25`) + a single-task utility is **NOT** sufficient for `GO`. Every candidate must survive all 4 kill gates plus the Portfolio WIP Freeze:

1. **Gate 1 — Free Incumbent Killer Check (`FREE_INCUMBENT_KILLER`)**:
   - Explicitly name who ranks #1 free no-login on Page 1 (e.g., Google Rich Results Test, `validator.schema.org`, OmniCalculator, Calculator.net, Canva, HubSpot, Shopify, Ahrefs, Semrush, W3C, MxToolbox, Smallpdf/iLovePDF).
   - If >=2 official or giant free utilities dominate top-5 (`high_free_substitution_risk: true`), **default `NO-GO`** unless you have an unmistakable workflow moat that free single-shot tools cannot match (batch/CSV processing, hosted MCP endpoint, shareable client approval link, or zero-upload local-browser privacy).
2. **Gate 2 — Paywall & Frequency Reality (`LOW_FREQUENCY_SUBSCRIPTION_MISMATCH`)**:
   - Specify the exact button/action that triggers HTTP `402` and triggers checkout, plus realistic usage frequency (hits/year per user).
   - **Ban monthly subscriptions on `once_per_year` utilities** (e.g., return/privacy policy generators, one-off DIY calculators, setup-once schema/meta generators). Either monetize via one-time packs, ads, or lead-gen capture for a parent product—or kill the idea.
3. **Gate 3 — Cluster Demand & Page-1 Indie Proof (`TINY_SEARCH_DEMAND` / `HIGH_CPC_LEADGEN_TRAP`)**:
   - Require a **15–30 keyword OpenSEO cluster batch** with `reachable_cluster_vol >= 3,000/mo` for SEO-led sites, OR document an explicit non-SEO distribution channel (hosted MCP registry, directory/community launch, or embedded B2B workflow).
   - Verify **>=2 independent `paid_saas` competitors** (real Stripe/Paddle/Polar/pricing tiers — NOT `ad_only` or `free_lead_magnet`) exist in the niche, and check `has_indie_on_page1` to confirm non-giant sites can actually rank.
   - **High-CPC Lead-Gen Trap Warning**: High CPC (`>= $15`) combined with free giant incumbents (`cpc_trap_warning: true`) reflects enterprise lead-gen ad bidding, NOT standalone tool willingness-to-pay.
4. **Gate 4 — Persona Hub Default, Merge-Before-Mint & S5 Spin-Out Graduation (S0.5, `MERGE_BEFORE_MINT`)**:
   - **Persona Hub Default**: If the target audience, tracked keywords, or competitors overlap an existing production site (e.g., ecommerce compliance → existing ecommerce/compliance site, dev/SEO utilities → existing dev/SEO hub such as `aisaaskit`, B2B list utilities → existing B2B list-ops site), **DEFAULT to `MERGE_INTO:<site>`**.
   - Ship first as `/tools/<slug>` under an existing persona hub's Domain Rating, analytics, and Paddle/Stripe checkout (`persona_hub_default`). Standalone domain spin-out is an **`S5` graduation action** unlocked ONLY after proving real organic clicks + `upgrade_intent`.
5. **Gate 5 — 5-Year Trends Evergreen vs `<6`-Week Short-Pulse Interception (`SHORT_PULSE_TREND_ONLY` / `DECLINING_TREND_DEMAND`)**:
   - Inspect 5-year weekly Google Trends (`discover brief --trends --json` when DataForSEO is configured) to distinguish durable `evergreen` / `rising_new` demand from transient `<6`-week viral spikes (`short_pulse`) and 3+ year shrinking demand (`declining`).
   - **Short-Pulse Interception (`SHORT_PULSE_TREND_ONLY`)**: Never run standalone `project init` for a `<6`-week hype pulse. When a matched hub exists, force `MERGE_INTO:<hub_site>` to capture spike traffic as an article or `/tools/<slug>` sub-tool; without a hub candidate, return `no_go`.
   - **Declining Demand (`DECLINING_TREND_DEMAND`)**: 3+ consecutive declining annual peak years (or 3-year `>=35%` peak drop) triggers `no_go`.
6. **Gate 6 — External First-Party Evidence + Recurring Monitor Hook Hard Screen (`STATIC_FORM_NO_MOAT_SUBSCRIPTION`)**:
   - Pure static-form text generators (policy, disclaimer, template, bio, slogan, caption, copy, cover letter, resume, prompt, business name, contract, checklist, meta tag, robots/llms.txt, schema, FAQ, terms generators) are **blocked** from monthly subscription billing (`ai_tool` / `expectsSubscription`) unless `first_party_evidence.moat_verified` is confirmed via BOTH external first-party evidence (live external URL fetch/crawl/audit, Wayback/historical snapshot diff, or external regulatory/standards DB such as FDA/FTC/GDPR/HIPAA/WCAG/SOC2/ISO) AND a recurring monitor hook (weekly/daily patrol, alerts, scheduled cron, continuous watch, digest).
7. **Portfolio WIP Revenue Freeze**:
   - **Never** propose `aisaaskit project init` or a new domain purchase while **>=3 active commercial production sites remain at `$0` revenue**. Redirect effort to monetizing existing sites or parasitic `/tools/<slug>` experiments instead.

### Archetype Fit Notes (Subject to All 4 Kill Gates)
- **Tool / Utility**: Recurring workflow or high-volume cluster (`>= 3,000/mo`), zero-login first paint, clear workflow moat over free incumbents, one-time pack / Pro batch export / ad RPM aligned to usage frequency.
- **AI Tool / SaaS**: Recurring B2B/creator pain (`recurring` frequency), explicit HTTP `402` paywall boundary, >=2 independent `paid_saas` proofs, freemium quota sized so users hit upgrade within 1–2 real sessions + Paddle/Stripe credits/subscription.
- **Mini-Game Portal**: Rising gameplay tag or evergreen replay loop, mobile-first HTML5/Cocos, AdSense + CN mini-game channel compliance (`aisaaskit game policy check`).

## 4. Step 3: Competitor Monetization Spy, Expansion & Domain Checks
Batch-inspect 2–5 top-ranking SERP competitors to verify `monetization_tier` (`paid_saas` vs `ad_only` vs `free_lead_magnet`), `free_utility_threat`, sitemap scale (`seo_geo.sitemap_url_count`), and Day-1 SEO/GEO gaps (`llms.txt`, `FAQPage` JSON-LD, login wall):
```bash
aisaaskit discover spy --urls 'https://<competitor-1>,https://<competitor-2>,https://<competitor-3>' --json
aisaaskit discover spy --url 'https://<competitor-domain>' --json
aisaaskit discover brief --seed '<candidate>' --site-type <tool|ai_tool|game_portal> --competitor 'https://<competitor>' --exclude-dir <repo> --json
aisaaskit discover suggest --query '<seed>' --expand --json
aisaaskit discover pain --query '<competitor or problem>' --limit 10 --json
aisaaskit discover domain --names 'a.com,b.app,c.io,d.dev' --available-only --json
```

## 4.5 Step 4 (S0.5): Seed Leads, Pre-Build Smoke-Test Gate & Dual-Track Keyword Lock
Before running `aisaaskit project init` for any standalone idea (or while validating an S0.5 wedge), prove real buyer demand with **zero full-app build and zero custom-domain spend**. Inspect full command schemas via `aisaaskit schema "discover lead" --json`, `aisaaskit schema "discover smoke-test" --json`, and `aisaaskit schema "discover keyword-lock" --json`.

### A. Seed Leads Capture & Hygiene (`discover lead`)
Build a real outreach/validation list from Upwork posts, Reddit/HN/forum pain threads, or post-publish reply harvests:
```bash
aisaaskit discover lead list --env production --json
aisaaskit discover lead add --title "<pain headline>" --source-platform reddit --url "https://reddit.com/r/..." --env production --json
aisaaskit discover lead update --env production --json
aisaaskit discover lead harvest --limit-per-project 10 --env production --json
aisaaskit discover lead prune-noise --dry-run --min-score 40 --env production --json
```
- **Hard Quality Filter**:
  - **Reject `self_promo` threads** (vendor spam, launch promos, affiliate lists — never count supply posts as buyer demand).
  - **Reject pre-2024 stale posts** (enforce recent pain freshness; archive historical context only).
- **Decline Feedback Loop -> Wiki `pitfall/*`**: Whenever leads decline, report a free workaround, or reveal a missing must-have integration, record the structured decline status via `discover lead update` AND write the synthesized objection back to Wiki `pitfall/<slug>` via `discover wiki write --file` so future discovery cycles avoid repeating dead ends.

### B. 10-Minute Pre-Build Smoke-Test Gate (`discover smoke-test`)
Spin up a lightweight 10-minute preheat page hosted on **`aisaaskit.app/early-access/<slug>`** (problem statement + sample output preview + real sample/file submission form — no custom domain, no backend app yet):
```bash
aisaaskit discover smoke-test create --slug "<slug>" --title "<preheat headline>" --env production --json
aisaaskit discover smoke-test list --env production --json
aisaaskit discover smoke-test touch --env production --json
aisaaskit discover smoke-test status --env production --json
aisaaskit discover smoke-test evaluate <smoke_id> --dry-run --env production --json
aisaaskit discover smoke-test evaluate <smoke_id> --env production --json
aisaaskit discover smoke-test lifecycle-tick --dry-run --max-auto-create 2 --env production --json
```
- **Outreach-Triggered 7-Day Clock**: The **7-day validation countdown starts ONLY after `>= 10` real outreach touches** are logged (`discover smoke-test touch`) to vetted seed leads or target communities.
- **Pass Threshold**: **`>= 3–5` qualified sample submissions** (real user files, pasted workflows, or concrete early-access commitments with email — vanity clicks alone do not pass).
- **Anti-False-Kill Rule**: If a page has **`< 10` logged outreach touches**, **auto-extend** the observation window and schedule outreach rather than false-killing a cold page with `NO-GO`.
- **On Pass**: Retain the seed leads list so S4 Prod Launch wakes them immediately (`growth distribution wake-leads`).

### B.1 Preheat Page Verification & `preheat-handoff.v1` Contract (`discover smoke-test verify`)
Before running outreach or downstream promo/video capture against a live preheat page, verify it deterministically (Node/TS + optional Playwright, zero live funnel pollution):
```bash
aisaaskit discover smoke-test verify --url "https://example.com/early-access/my-tool" --dry-run --json
aisaaskit discover smoke-test verify --url "https://example.com/early-access/my-tool" --smoke-id smoke-1 --browser --out ./preheat-handoff.json --out-dir ./evidence --json
aisaaskit discover smoke-test verify --slug my-tool --base-url "https://example.com" --test-email qa@example.com --browser --hook "Stop manual checks,Preview in 10s" --key-numbers "10s audit,0 logins" --out ./preheat-handoff.json --json
```
- **Deterministic HTTP & HTML Gates**: Verifies HTTP `200`, decoded `<title>` and `<h1>`, `<meta name="robots" content="noindex">` (pass `--allow-indexed` only for public SEO preheat pages), `og:image` / `--expected-og` / `--expected-hero` (`HEAD 200` + `image/*`), `<form>` or interactive CTA presence, QA UTM preservation, and leak-free rendered HTML (rejects `undefined`, `NaN`, `TODO_REPLACE`, `#gf_ticket=`, `sk-live-`).
- **Dual-Viewport Browser & QA-Isolated Lead Check (`--browser`)**: Uses Playwright/Chromium with `X-AISaaS-QA: 1` and `?utm_source=qa&utm_medium=preheat_verify` across desktop (`1440×900`) and mobile (`390×844`), asserting zero horizontal overflow (`scrollWidth <= innerWidth + 2`), real `before_state !== after_state` interaction, optional `--test-email` HTTP `200`/`201` + visible confirmation, and saving `desktop-before.png`, `desktop-after.png`, and `mobile-390x844.png` into `--out-dir`.
- **`preheat-handoff.v1` Contract & Hard Fail Gate**: Writes `--out <path>` ONLY when every gate passes (`schema_version: "preheat-handoff.v1"`, `verification.overall_status: "verified"`, `capture_target_url` containing `utm_source=qa`, non-empty `video_seed.hook_variants`, `key_numbers`, `boundary_disclaimer`). Any gate failure exits with code `7` (`GATE_FAILED`).

### C. Dual-Track Keyword Lock (`discover keyword-lock`)
Prevent cross-site cannibalization across the AISaaS fleet before claiming keywords for a new standalone app or hub comparison page:
```bash
aisaaskit discover keyword-lock list --env production --json
aisaaskit discover keyword-lock check --env production --json
aisaaskit discover keyword-lock acquire --env production --json
aisaaskit discover keyword-lock release --env production --json
```
| Lock Track | Owner Scope | Allowed Pages | Prevents |
|---|---|---|---|
| **`app_tool`** | Dedicated standalone app (`tool-first` / `ai_tool`) | Interactive tool landing pages (`/`, `/tools/<slug>`, `/audit`) | Hub articles or sibling apps targeting the same transactional tool head term |
| **`site_comparison`** | Persona hub or pSEO comparison directory | `X vs Y`, `best <category>`, `<competitor> alternative` pages | Standalone micro-apps cannibalizing hub comparison clusters |

Always `check` before `acquire`; immediately `release` locks if a smoke test fails (`NO-GO`) or a project is frozen/merged.

## 5. Step 5–6: Structured Pre-Mortem Brief, Safe Wiki Writeback & Handoff
Deliver a concise **Discovery Brief** with:
1. **Verdict**: `GO` / `MERGE_INTO:<site>` / `WATCH` / `NO-GO` + 1-sentence rationale (confirming WIP freeze status and `site/*` overlap check).
2. **Pre-Mortem Kill-Gate Audit**: #1 free Page-1 incumbent & workflow moat; exact `402` paywall button + annual usage frequency; high-CPC trap check; `MERGE_INTO:<site>` vs standalone justification.
3. **15–30 Keyword Cluster Matrix**: Primary + cluster total (`reachable_cluster_vol`, Volume / KD / CPC / Intent, or `pending_openseo_auth`).
4. **Paid Competitor Proof**: >=2 independent `paid_saas` URLs (`monetization_tier`, pricing tiers, sitemap scale) + Day-1 winning wedge.
5. **Product, Distribution & Funnel Spec**: Archetype, zero-login first-screen interaction, endogenous distribution loop (Hosted MCP or shareable/embed artifact), `first_value` & `paid_outcome` events.
6. **Domain Shortlist** (only if standalone `GO`, not `MERGE_INTO:<site>`): Available `.com` / `.app` / `.io` options.
7. **Mandatory Wiki Writeback & Lint Closure (`--file` + Single-Quoted Heredoc)**:
   Never wrap Markdown containing backticks or `$` prices in double quotes; write `./brief.md` via `<<'EOF'` first:
```bash
cat <<'EOF' > ./brief.md
# Pre-Mortem Discovery Brief
- Verdict, `[[site/*]]` / `[[pitfall/*]]` links, HTTP `402` gate, and $49/mo competitor proof.
EOF
aisaaskit discover wiki write synthesis/new-site-discovery-YYYY-MM-DD --type synthesis --title '<proposal title>' --file ./brief.md --env production --json
aisaaskit discover wiki lint --fix --env production --json
```
8. **Approved Handoff Command** (only after passing all 4 kill gates + WIP freeze + explicit human approval on keyword, domain, and monetization):
```bash
aisaaskit project init <slug> --template tool-first --domain <chosen-domain>
```
