# 2025–2026 Empirical SEO/GEO Levers & Budget-Guarded Discovery (Level 3 Reference)

Load this reference when diagnosing search visibility, AI citations, indexing gaps, competitor structural advantages, or keyword opportunities under `aisaaskit-seo-geo`.

## 1. Free-First Diagnostic Stack & Platform vs BYO Credit Rates
- **Platform-Managed vs BYO Credit Transparency (always preview with `--dry-run` first)**:
  - **`0 cr` (BYO / Pro Included)**: `growth seo-verify` (`seo/verify`, BYO GSC/Bing, included in Pro), `growth sync run` (`seo/collectors` for BYO GSC/Bing, included in Pro), `growth indexnow`, `discover keywords` (BYOK OpenSEO), `discover wiki eval run` (deterministic mode), and `@aisaaskit/plugin-patrol` (Open-Source BYO Runner).
  - **Platform-Managed (Console Credits, FIFO)**: `growth geo sweep` (`1 cr` Perplexity, `2 cr` each for ChatGPT / Gemini / Claude; `7 cr` full 4-engine prompt sweep; Platform-Managed only, `--dry-run` is `0 cr` preview), `growth geo-evolve` (`1 cr / run`, `0 cr` on `--dry-run`), `discover keywords --managed` (`1 cr / batch <= 25 keywords`), and `discover wiki eval run --dispatch-judge` (`2 cr`).
  - Preview credit breakdown & wallet balance before any metered call:
    - `aisaaskit growth geo sweep --project <id> --env production --engines perplexity,chatgpt,gemini,claude --dry-run --json`
    - `aisaaskit growth geo-evolve --env production --dry-run --json`
- **Zero-Manual-Login Launch Indexing Pipeline (New Sites & Rebuilds)**:
  1. **Fetch Verification Tokens**: Run `aisaaskit growth seo-verify --project <id> --action token --env production --json` to generate/retrieve Google Search Console and Bing Webmaster verification tokens without manual browser login.
  2. **Commit Verification Files & Explicit AI-Crawler `robots.txt`**: Commit `public/google*.html`, `public/BingSiteAuth.xml`, and `public/<32hex>.txt` (IndexNow key) alongside an explicit AI-crawler allowlist in `public/robots.txt` (`GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `PerplexityBot`, `Google-Extended`), then deploy production.
  3. **Verify & Submit Sitemap + IndexNow + Bing**:
     - `aisaaskit growth seo-verify --project <id> --action verify --engines gsc,bing --env production --json` (checks `sc-domain:<apex>` vs `https://<apex>/` URL-prefix property type automatically — never pass `sc-domain:` to a URL-prefix property, which returns `403`).
     - `aisaaskit growth indexnow --domain <apex> --env production --sitemap https://<apex>/sitemap.xml --public-dir ./public --with-bing --json` (pushes IndexNow + Bing `SubmitUrlBatch` for ChatGPT Search).
  4. **Bootstrap Cost-Safe OpenSEO & Run Cheap Baseline**:
     - `aisaaskit growth openseo init --project <id> --domain <apex> --env production --dry-run --json` -> remove `--dry-run` to idempotently create the OpenSEO project, bind the verified GSC property, create a `manual` desktop Rank Tracker, and (when `--prompts` is supplied) save a **3-engine** AI Visibility tracker with weekly checks **paused** by default.
     - After major rebuilds/pivots, never leave stale pre-pivot keywords or retired competitors in OpenSEO: update `update_project_context`, replace Rank Tracker keywords (`remove_rank_tracking_keywords` + `add_rank_tracking_keywords`), and update cost-safe 3-engine AI Visibility prompts (`save_ai_visibility_tracker` + `set_ai_visibility_schedule(enabled=false)`).
- **AI-Citation vs Search-Volume Blindspot & OpenSEO Cost Guardrail**:
  - **Volume Blindspot**: Traditional US keyword volume (`aisaaskit discover keywords --queries "<seed>" --json` / DataForSEO) can return `0` or `null` for an emerging vertical competitor (e.g., `financial-cents` in accounting practice workflows) that ChatGPT, Gemini, and Google AI Overviews cite **#1**. Never dismiss a competitor or skip comparison pages solely because US monthly volume reads `0` — run a cheap **3-engine AI Visibility baseline** (`~$0.07` one-off via `aisaaskit growth openseo run --project <id> --mode ai-visibility --env production --dry-run --json`) right after launch to uncover real AI-cited competitors and third-party listicles (`get_ai_visibility_sources`).
  - **60× Cost Guardrail (3 Engines vs 5 Engines)**: Always default AI Visibility to the **3 search-cited engines (`chatgpt,gemini,google_ai_overview`, `~$0.09/mo`)**. NEVER leave OpenSEO's default 5-engine `claude` + `perplexity` weekly checks running (`$5.37/mo` — **60× cost** for redundant non-search citations). `growth openseo init` enforces both guardrails automatically (3-engine default + `set_ai_visibility_schedule(enabled=false)` unless `--enable-schedule` is explicitly opted in).
- **AISaaS Console (`growth` service)**:
  - `aisaaskit growth seo --project <id> --days 28 --env production --json` (top GSC queries/pages, Google/Bing indexing coverage, unindexed URLs for internal-link upgrades or IndexNow).
  - `aisaaskit growth diagnose --project <id> --days 28 --env production --json` (CTR opportunities, low-conversion landings, indexing gaps, blind-spot disclosures).
  - Use Console encrypted credentials vault (`aisaaskit console cred exec --keys <KEY> --env production --cmd "<command>"`) rather than reading plaintext local keys.
- **Free Read-Only OpenSEO MCP Tools**:
  - `get_search_console_performance` (7d/28d by `query` and `page`; respect GSC's 2-day lag).
  - `get_search_opportunities` (GSC positions 4–20 crossed with engagement — highest ROI).
  - `get_rank_tracker` & `get_rank_history` (check **actual ranking URL** to spot brand-query misalignment or guide-vs-tool cannibalization).
  - `get_ai_visibility_results(competitorGap=true)` (exact prompts where competitors are cited by ChatGPT/Claude/Perplexity/Gemini/Google AIO while we are absent).
  - `get_ai_visibility_sources` (third-party directories/listicles most cited by AI answers — draft outreach notes for human approval, never auto-post).
  - `submit_indexnow_urls` / `growth indexnow` (free instant ping to Bing & ChatGPT Search).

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
- **Trigger & Dedupe**: Only mine on 7-day cycle or genuinely uncovered GSC queries outside 48h cooldown; cross-check `covered_keywords`, `seen_gsc_queries`, `backlog`, `rejected_keywords`, and **dual-track fleet `keyword_locks`** (`aisaaskit discover keyword-lock check --env production --json`) first so `site_comparison` hub/comparison pSEO pages never cannibalize `app_tool` keywords locked by standalone apps (and vice versa).
- **Low-Cost Selection**: Limit to 3–5 focused seeds + `get_serp_results` on top 2–3 candidates (~200–400 credits). Prioritize interactive tool terms and `X vs Y` / `alternative` comparisons (`KD ≤ 25`, US volume `≥ 200` or `≥ 100` & CPC `≥ $3` for high-ACV B2B); avoid SERPs where `.gov`/giants hold `≥6/10`.
- **Mandatory Recording**: Log paid discovery spend and rationale via `aisaaskit growth keyword-expand --project <id> --env production --with-volume --budget-cap-usd 0.25 --json` or project operational memory (`aisaaskit ops memory add --project <id> --key "seo.budget_spend" --content "<credits and rationale>" --env production --json`).

## 4. 2025–2026 Empirical GEO & SEO Execution Levers
1. **SSR Answer Capsule (Top 30% Density)**: Over 40% of LLM citations come from the top 30% of page text. Put a direct, fact-dense 2–3 sentence answer (exact numbers, limits, clauses, pricing) immediately under key H2/H3 headings in raw SSR HTML (`GPTBot`/`PerplexityBot`/`ClaudeBot` rarely execute heavy client JS).
2. **Information Gain via First-Party Tables & Boundaries**: Ship structured comparison tables (pricing, free tier, real test boundaries) and task-specific FAQs — never generic rewrites.
3. **Positions 4–20 First**: Front-load intent keywords in `<title>` (`≤60` chars), write action-oriented `<meta name="description">` (`≤160` chars), strengthen internal links, and prevent guide pages from cannibalizing tool pages.
4. **Entity Disambiguation Schema**: Keep clean JSON-LD (`Organization`, `SoftwareApplication`/`Product`, `FAQPage`, `HowTo`) strictly aligned with visible SSR content.
5. **Tool-First UX**: Keep the interactive tool immediately usable above the fold; place explanatory copy and Answer Capsules **below** the tool.
6. **Reject Low-ROI Fluff**: Keep one clean `/llms.txt` and move on; never publish thin AI-paraphrased filler articles.

## 5. Production Guardrails: Non-FAQ Disclosures, UTF-8 Assets & Active Experiment Windows
- **Non-FAQ Collapsible `<details>` Ban (`smoke.faq_jsonld_parity`, Agent Copilot Exempted)**: Reserve `<details><summary>` exclusively for `FaqAccordion` items backed 1:1 by `FAQPage` JSON-LD — **exempting** `details.agent-tool` tool-call disclosure cards inside Agent Copilot containers (`[data-agent-chat]`). Using `<details>` for homepage menus, game/tool controls, or collapsible help panels outside `[data-agent-chat]` triggers a P1 `smoke.faq_jsonld_parity` failure; replace non-FAQ disclosures with `<button aria-expanded="false" aria-controls="...">` + `<div role="region">`.
- **Textual Static Assets, Bing Dual Verification & Immutable IndexNow Key**:
  - Mount `createStaticSeoHeadersMiddleware()` from `@aisaaskit/kit/seo` so `/robots.txt`, `/llms*.txt`, `/sitemap*.xml`, and `/BingSiteAuth.xml` always declare `; charset=utf-8` (enforced by `geo.utf8_static_text_headers`).
  - Ship **Bing Dual Permanent Verification** on production (`renderBingSiteAuthXml(code)` at `/BingSiteAuth.xml` + `bingSiteVerification` -> `<meta name="msvalidate.01">`, enforced by `seo.bing_permanent_verification`).
  - **IndexNow Key Immutability**: Pin `indexnow_key_hash` (SHA-256 of the 32-hex key) in `aisaas.lock` or `.aisaas/profile.yaml`; `project verify` & `project deploy push` enforce `seo.indexnow_key_pinned` and hard-block deletion or drift unless `--allow-indexnow-key-rotation` is explicitly passed.
  - **Main-Repo `dist/llms.txt` Rebuild**: Always edit source `public/llms.txt` in the primary repo and run a full build so `dist/llms.txt` stays byte-synced (`geo.llms_txt_sync`); never hand-edit only `dist/llms.txt` or deploy stale static output.
  - **On-Site SEO Stop-Loss -> External Backlinks**: Once technical SEO (`qa seo`), SSR Answer Capsules, and GSC/Bing indexing are green and organic impressions plateau, stop diminishing-returns on-site copy churn and pivot execution to high-leverage external backlinks (directories, GitHub rules repos, comparative mentions, outreach).
- **SEO War-Room, Keyword Expansion & IndexNow Commands**:
  - `aisaaskit growth seo-matrix --project <id> --env production --days 28 --json`
  - `aisaaskit growth seo-matrix --env production --days 28`
  - `aisaaskit growth keyword-expand --project <id> --env production --lang es --with-volume --budget-cap-usd 0.25 --track --dispatch --max-tickets 2 --json`
  - `aisaaskit growth indexnow --domain <domain> --env production --sitemap https://<domain>/sitemap.xml --public-dir ./public --with-bing --dry-run --json`
- **A/B Experiment Observation-Window Whitelist**: Always run `aisaaskit growth experiment list --project <id> --env production --json` before touching copy on a live site. During an active observation window, enforce **zero body copy, zero `<title>`/`<h1>`/meta description, and zero `/llms.txt` edits**; restrict changes strictly to pure technical metadata (`canonical`/`hreflang`/`robots`/HSTS/charset/sitemap), accessibility (`a11y`), and SDK/security upgrades.
- **Programmatic Directory Thin-Page `noindex` Guard**: Any programmatic aggregation, hub, or directory page (e.g., topic, industry, or category hubs) backed by **fewer than 3 real, unique entities** (`entity_count < 3`) MUST emit `<meta name="robots" content="noindex, follow">` (or `noindex, nofollow`) and stay excluded from `/sitemap.xml` until `>= 3` real entities exist. This prevents thin-shell directory demotion across the entire domain.
- **Read-Only Share Snapshot Crawl & Privacy Guard (`/s/:token`, `/r/:token`)**: Tokenized read-only share/report snapshot routes (`/s/:token`, `/r/:token`) MUST default to `<meta name="robots" content="noindex, nofollow">` (plus `X-Robots-Tag: noindex, nofollow`), `Cache-Control: no-store`, and `Referrer-Policy: no-referrer` so private or ephemeral snapshots never leak into search indexes or third-party referer headers.
- **Desensitized Flagship Sample Index (`/reports/index.json`)**: While keeping raw tokenized snapshots `noindex`, expose a curated, PII-scrubbed `/reports/index.json` (`Content-Type: application/json; charset=utf-8`) listing 3–5 public flagship sample reports (title, sanitized metrics, canonical sample URL, updated timestamp) so `aisaaskit.app/apps` can safely reverse-feed live proof cards without exposing private user data.
