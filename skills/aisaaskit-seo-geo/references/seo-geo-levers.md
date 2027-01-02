# Empirical SEO/GEO Levers, Credit Rates & Production Guards (Level 3 Reference)

Load this reference under `aisaaskit-seo-geo` for search visibility, AI citations, indexing, `VideoObject`/Range `206`, SSR date hygiene, and OpenSEO budget guards. Authoritative source for **BYO `0 cr` vs Platform-Managed Credit Rates**.

## 1. Free-First Stack & Authoritative BYO `0 cr` vs Platform-Managed Credit Rates
Always preview metered commands with `--dry-run` (`0 cr`) first:
- **`0 cr` (BYO / Pro Included)**: `growth seo-verify` (BYO GSC/Bing), `growth sync run` (BYO collectors), `growth indexnow`, `discover keywords` (BYOK OpenSEO, 24h cache), `discover wiki eval run` (deterministic), `@aisaaskit/plugin-patrol` (Open-Source BYO Runner).
- **Platform-Managed (Console Credits, FIFO)**: `growth geo sweep` (`1 cr` Perplexity, `2 cr` each ChatGPT/Gemini/Claude; `7 cr` full 4-engine prompt; `--dry-run` is `0 cr`), `growth geo-evolve` (`1 cr/run`), `discover keywords --managed` (`1 cr / batch <= 25 kw`), `discover wiki eval run --dispatch-judge` (`2 cr`).
  - Preview: `aisaaskit growth geo sweep --project <id> --env production --engines perplexity,chatgpt,gemini,claude --dry-run --json` · `aisaaskit growth geo-evolve --env production --dry-run --json`
- **Zero-Manual-Login Launch Indexing Pipeline**:
  1. `aisaaskit growth seo-verify --project <id> --action token --env production --json` (fetch GSC & Bing tokens without browser login).
  2. Commit `public/google*.html`, `public/BingSiteAuth.xml`, **exactly ONE** `public/<32hex>.txt` (IndexNow key), and explicit AI-crawler `public/robots.txt` allowlist (`GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `PerplexityBot`, `Google-Extended`), then deploy prod.
  3. `aisaaskit growth seo-verify --project <id> --action verify --engines gsc,bing --env production --json` (auto-handles `sc-domain:` vs URL-prefix properties — passing `sc-domain:` to a URL-prefix property returns `403`).
  4. `aisaaskit growth indexnow --domain <apex> --env production --sitemap https://<apex>/sitemap.xml --public-dir ./public --with-bing --json` (IndexNow + Bing `SubmitUrlBatch` for ChatGPT Search).
  5. Bootstrap OpenSEO: `aisaaskit growth openseo init --project <id> --domain <apex> --env production --dry-run --json` -> apply (creates project, binds GSC, sets `manual` desktop Rank Tracker, saves paused 3-engine AI tracker). After pivots/rebuilds, purge stale pre-pivot keywords/competitors via `update_project_context`, `remove_rank_tracking_keywords`/`add_rank_tracking_keywords`, and `save_ai_visibility_tracker`.
- **AI-Citation Blindspot & 60× Cost Guardrail**:
  - Traditional US search volume (`discover keywords`) can read `0`/`null` for competitors cited **#1** by ChatGPT/Gemini/Google AIO. Run a one-off **3-engine AI Visibility baseline** (`~$0.07` via `aisaaskit growth openseo run --project <id> --mode ai-visibility --env production --dry-run --json`) to discover real AI-cited rivals & listicles (`get_ai_visibility_sources`).
  - **60× Cap**: Default strictly to **`chatgpt,gemini,google_ai_overview` (`$0.09/mo`)** with weekly schedule **paused**. NEVER leave 5-engine `claude` + `perplexity` weekly checks active (`$5.37/mo`).
- **Free Read-Only Diagnostics**: `growth seo --project <id> --days 28 --env production --json`, `growth diagnose --project <id> --days 28 --env production --json`, and read-only OpenSEO MCP (`get_search_console_performance` [48h lag], `get_search_opportunities` [pos 4–20], `get_rank_tracker`, `get_ai_visibility_results(competitorGap=true)`, `get_ai_visibility_sources`, `submit_indexnow_urls`). Never call `scrape_page` (`CONTEXT_API_KEY` absent) — audit at most 1 rival locally at `0 cr` via `aisaaskit discover spy --url "https://example.com/target-page" --json`.

## 2. Budget-Guarded Keyword Discovery
Check economics before paid OpenSEO calls (`<=600 cr/site/wk`, `<=5,000 cr/global/mo`, `>2,000 cr/batch` requires `A4`; `BUDGET_EXCEEDED_READONLY` = `0` paid calls):
- `aisaaskit growth economics --project <id> --env production --json`
- `aisaaskit growth keyword-expand --project <id> --env production --dry-run --json`
- `aisaaskit discover keyword-lock check --env production --json` (prevent `site_comparison` vs `app_tool` cannibalization).
- Mine 3–5 seeds + top 2–3 SERPs (~200–400 cr), prioritizing tool & `X vs Y` / `alternative` queries (`KD <= 25`, US vol `>= 200` or `>= 100` & CPC `>= $3`); skip SERPs with `>=6/10` `.gov`/giants. Log spend via `aisaaskit growth keyword-expand --project <id> --env production --with-volume --budget-cap-usd 0.25 --json` or `aisaaskit ops memory add --project <id> --key "seo.budget_spend" --content "<credits and rationale>" --env production --json`.

## 3. Empirical GEO Levers, `AnswerCard <=30%`, `VideoObject` & SSR Hygiene
1. **`AnswerCard <= 30%` Body Text Hard Line**: Over 40% of LLM citations come from top-30% SSR text, but verbose answer boxes cannibalize UX. Render fact-dense 2–3 sentence Answer Capsules **below** the primary tool/pricing UI (or keep any above-the-fold summary `<= 2 lines`) and enforce **`AnswerCard <= 30%` of total visible page body text**.
2. **`VideoObject` JSON-LD + Safari MP4 HTTP Range `206`**: Whenever a landing or guide page embeds a self-hosted MP4 promo/walkthrough, emit complete `VideoObject` JSON-LD (`name`, `description`, `thumbnailUrl`, `uploadDate`, `contentUrl`, `duration` via `@aisaaskit/kit/seo`) AND serve the MP4 through `@aisaaskit/kit/edge` HTTP **`206 Partial Content`** (`Accept-Ranges: bytes`, `Content-Range`) so Safari/iOS playback never fails.
3. **SSR Ban Raw `new Date()` (Cross-Year React `#418` Prevention)**: NEVER call bare `new Date()` or `Date.now()` inside SSR-rendered components (e.g., `© ${new Date().getFullYear()}` or relative date badges). Build-time vs client timezone/year crossings trigger React hydration error `#418` — inject a deterministic build/request date string or use `@aisaaskit/kit/seo` SSR-safe date helpers.
4. **Information Gain, Pos 4–20 & Entity Schema**: Ship first-party comparison tables & task-specific FAQs; front-load intent in `<title>` (`<=60`) + `<meta description>` (`<=160`); align `Organization`, `SoftwareApplication`/`Product`, `FAQPage`, `HowTo`, and `VideoObject` JSON-LD strictly with visible SSR HTML; reject thin AI-paraphrased filler.

## 4. Production Guardrails: Dynamic `msvalidate.01`, Single IndexNow Key & `/llms-full.txt`
- **Non-FAQ `<details>` Ban**: Reserve `<details><summary>` exclusively for `FaqAccordion` backed 1:1 by `FAQPage` JSON-LD (exempting `details.agent-tool` in `[data-agent-chat]`); use `<button aria-expanded>` elsewhere (`smoke.faq_jsonld_parity`).
- **Dynamic Pages `<meta name="msvalidate.01">` + `/BingSiteAuth.xml`**: Serve `/BingSiteAuth.xml` (`renderBingSiteAuthXml(code)`) AND inject `<meta name="msvalidate.01" content="...">` into the shared root HTML layout so **all dynamic/programmatic routes** (not just `/`) pass `seo.bing_permanent_verification`.
- **Single Immutable IndexNow Key File**: Keep **exactly ONE** 32-hex `<key>.txt` file in `public/` (remove obsolete duplicate key files before rotating) and pin `indexnow_key_hash` in `aisaas.lock`/`.aisaas/profile.yaml` (`seo.indexnow_key_pinned` hard-blocks drift without `--allow-indexnow-key-rotation`).
- **`/llms.txt` & `/llms-full.txt` Spec + UTF-8 Headers**:
  - Mount `createStaticSeoHeadersMiddleware()` (`@aisaaskit/kit/seo`) so `/robots.txt`, `/llms.txt`, `/llms-full.txt`, `/sitemap*.xml`, and `/BingSiteAuth.xml` always emit `; charset=utf-8` (`geo.utf8_static_text_headers`).
  - Keep `/llms.txt` a clean concise index (`< 4 KB`) rebuilt from main repo `public/llms.txt` (`geo.llms_txt_sync`); add `/llms-full.txt` (full structured markdown of capabilities, pricing boundaries, API/MCP schemas & canonical links) whenever deep docs or multi-tool specs aid AI citation retrieval.
- **On-Site SEO Stop-Loss & War-Room CLI**: Once technical SEO/SSR/indexing are green and clicks plateau, pivot to external backlinks, directories, and `github_rules_repo`.
  - `aisaaskit growth seo-matrix --project <id> --env production --days 28 --json` · `aisaaskit growth seo-matrix --env production --days 28`
  - `aisaaskit growth keyword-expand --project <id> --env production --lang es --with-volume --budget-cap-usd 0.25 --track --dispatch --max-tickets 2 --json`
  - `aisaaskit growth indexnow --domain <domain> --env production --sitemap https://<domain>/sitemap.xml --public-dir ./public --with-bing --dry-run --json`
- **Active Experiment Window, Thin Directories & Private Snapshots**:
  - Check `aisaaskit growth experiment list --project <id> --env production --json` before copy edits (zero copy/`<title>`/`<h1>`/`/llms.txt` edits on frozen experiment targets; see `aisaaskit-loop-growth` freeze whitelist).
  - Emit `noindex, follow` (and exclude from `/sitemap.xml`) on programmatic hubs with `< 3` unique entities; keep `/s/:token` & `/r/:token` `noindex, nofollow` + `no-store` + `no-referrer`; expose PII-scrubbed `/reports/index.json` (`charset=utf-8`).
