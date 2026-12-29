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

## 2. Step 2: Console Vault OpenSEO Cluster Metrics (CLI First, External MCP Fallback Only)
Never judge a niche on a single keyword. Expand 15–30 realistic cluster modifiers (`suggest --expand` + competitor headings) and run a single batch lookup via the OAuth-free CLI Console Vault channel:
```bash
aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json
aisaaskit discover keywords --queries '<core seed>,<long-tail-1>,<long-tail-2>' --location 2840 --lang en --json
aisaaskit discover serp --query '<primary keyword>' --json
```
- `discover keywords` supports up to 700 keywords/batch with a 24h local cache and returns Volume, KD, CPC, competition, and Search Intent.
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

## 5. Step 4–5: Structured Pre-Mortem Brief, Safe Wiki Writeback & Handoff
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
