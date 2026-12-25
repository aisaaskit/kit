# 2025–2026 Empirical SEO/GEO Levers & Budget-Guarded Discovery (Level 3 Reference)

Load this reference when diagnosing search visibility, AI citations, indexing gaps, competitor structural advantages, or keyword opportunities under `seo-geo-component-guard`.

## 1. Free-First Diagnostic Stack (Always Run Before Paid Tools)
- **Post-Launch & Pivot Synchronization Checklist**:
  1. **GSC Property Type Guard**: Check whether the site's Search Console property is `sc-domain:<apex>` OR URL-prefix (`https://<apex>/`, e.g., `https://example.com/`) before calling Webmasters API — passing `sc-domain:` to a URL-prefix site returns `403`.
  2. **Push All 3 Discovery Pipes**: Submit updated `sitemap.xml` via GSC API (`PUT /sitemaps/...`), then run `aisaaskit growth indexnow --domain <apex> --env production --sitemap https://<apex>/sitemap.xml --public-dir ./public --with-bing --json` (pushes IndexNow + Bing `SubmitUrlBatch` for ChatGPT Search).
  3. **Align OpenSEO After Major Rebuilds/Pivots**: Never leave stale pre-pivot keywords or retired competitors in OpenSEO — update `update_project_context` (new positioning + competitors), replace Rank Tracker keywords (`remove_rank_tracking_keywords` + `add_rank_tracking_keywords`), and archive/replace 5-engine AI Visibility prompts (`save_ai_visibility_tracker`) immediately after launch.
- **AISaaS Console (`growth` service)**:
  - `aisaaskit growth seo --project <id> --days 28 --env production --json` (top GSC queries/pages, Google/Bing indexing coverage, unindexed URLs for internal-link upgrades or IndexNow).
  - `aisaaskit growth diagnose --project <id> --days 28 --env production --json` (CTR opportunities, low-conversion landings, indexing gaps, blind-spot disclosures).
  - Use Console encrypted credentials vault (`aisaaskit growth cred exec --keys <KEY> --env production --cmd "..."`) rather than reading plaintext local keys.
- **Free Read-Only OpenSEO MCP Tools**:
  - `get_search_console_performance` (7d/28d by `query` and `page`; respect GSC's 2-day lag).
  - `get_search_opportunities` (GSC positions 4–20 crossed with engagement — highest ROI).
  - `get_rank_tracker` & `get_rank_history` (check **actual ranking URL** to spot brand-query misalignment or guide-vs-tool cannibalization).
  - `get_ai_visibility_results(competitorGap=true)` (exact prompts where competitors are cited by ChatGPT/Claude/Perplexity/Gemini/Google AIO while we are absent).
  - `get_ai_visibility_sources` (third-party directories/listicles most cited by AI answers — draft outreach notes for human approval, never auto-post).
  - `submit_indexnow_urls` / `aisaaskit growth indexnow` (free instant ping to Bing & ChatGPT Search).

## 2. Zero-Cost Local Competitor Benchmarking
- Self-hosted OpenSEO `scrape_page` is unavailable (`CONTEXT_API_KEY` not configured) — **NEVER call `scrape_page`**.
- Audit at most 1 overdue watchlist competitor per cycle locally at 0 credits:
  - `aisaaskit discover spy --url "https://example.com/target-page" --json`
- Compare Title/Meta length, H1–H3 outline, JSON-LD types, SSR word count, above-the-fold tool immediacy, and comparison tables; convert findings into concrete counter-moves.

## 3. Budget-Guarded Keyword Discovery
Check budget and economics before any paid OpenSEO call (`research_keywords`, `get_keyword_metrics`, `get_serp_results`, `get_backlinks_overview`):
- `aisaaskit growth economics --project <id> --env production --json`
- `aisaaskit growth keyword-expand --project <id> --env production --dry-run --json`
- **Hard Caps**: `≤600 credits/site/week`, `≤5,000 credits/global/month`, `>2,000 credits/batch` requires explicit human approval (`A4`). `BUDGET_EXCEEDED_READONLY` enforces **0 paid calls**.
- **Trigger & Dedupe**: Only mine on 7-day cycle or genuinely uncovered GSC queries outside 48h cooldown; cross-check `covered_keywords`, `seen_gsc_queries`, `backlog`, and `rejected_keywords` first.
- **Low-Cost Selection**: Limit to 3–5 focused seeds + `get_serp_results` on top 2–3 candidates (~200–400 credits). Prioritize interactive tool terms and `X vs Y` / `alternative` comparisons (`KD ≤ 25`, US volume `≥ 200` or `≥ 100` & CPC `≥ $3` for high-ACV B2B); avoid SERPs where `.gov`/giants hold `≥6/10`.
- **Mandatory Recording**: Log paid discovery spend and rationale via `aisaaskit growth keyword-expand --project <id> --env production --with-volume --budget-cap-usd 0.25 --json` or project operational memory (`aisaaskit ops memory add --project <id> --key "seo.budget_spend" --content "<credits and rationale>" --env production --json`).

## 4. 2025–2026 Empirical GEO & SEO Execution Levers
1. **SSR Answer Capsule (Top 30% Density)**: Over 40% of LLM citations come from the top 30% of page text. Put a direct, fact-dense 2–3 sentence answer (exact numbers, limits, clauses, pricing) immediately under key H2/H3 headings in raw SSR HTML (`GPTBot`/`PerplexityBot`/`ClaudeBot` rarely execute heavy client JS).
2. **Information Gain via First-Party Tables & Boundaries**: Ship structured comparison tables (pricing, free tier, real test boundaries) and task-specific FAQs — never generic rewrites.
3. **Positions 4–20 First**: Front-load intent keywords in `<title>` (`≤60` chars), write action-oriented `<meta name="description">` (`≤160` chars), strengthen internal links, and prevent guide pages from cannibalizing tool pages.
4. **Entity Disambiguation Schema**: Keep clean JSON-LD (`Organization`, `SoftwareApplication`/`Product`, `FAQPage`, `HowTo`) strictly aligned with visible SSR content.
5. **Tool-First UX**: Keep the interactive tool immediately usable above the fold; place explanatory copy and Answer Capsules **below** the tool.
6. **Reject Low-ROI Fluff**: Keep one clean `/llms.txt` and move on; never publish thin AI-paraphrased filler articles.
