---
name: aisaaskit-site-discovery
description: End-to-end L1 discovery workflow for validating a brand-new tool, AI tool, or mini-game site before running `aisaaskit project init`, prioritizing CLI Console Vault OpenSEO (`discover keywords` / `discover brief` / `discover serp`) with external MCP fallback, DuckDuckGo suggest fallback, multi-domain checks, and Wiki `site/*` de-duplication & writeback.
---

# AISaaS New-Site Discovery Workflow (L1)

Run this workflow **before** scaffolding any new site (`aisaaskit project init`). Its goal is to turn a raw niche or keyword idea into an evidence-backed **Go / Watch / Skip** proposal combining zero-cost CLI discovery signals, the built-in OAuth-free Console Vault OpenSEO channel (`aisaaskit discover keywords` / `discover brief` / `discover serp`), and Karpathy LLM Wiki de-duplication & writeback.

## Rules

1. Never recommend building a site solely from intuition — back every recommendation with concrete search demand, community pain signals, SERP weakness, competitor monetization evidence, and domain availability.
2. Always check existing fleet apps AND Wiki `site/*` fleet dossiers FIRST (`aisaaskit wiki index --env production --json`, `aisaaskit wiki read site/<slug> --env production --json`, `aisaaskit project list --env production --json`, plus `discover brief`'s automatic online AppGraph 460+ page/tool/game route collision scan and `--exclude-dir` sibling check) to avoid cannibalizing an existing site or sub-tool.
3. **Prefer CLI Built-in Console Vault OpenSEO Over External MCP**: Run zero-cost CLI signals (`aisaaskit discover brief`, `aisaaskit discover suggest`, `aisaaskit discover serp`, `aisaaskit discover domain`, `aisaaskit discover pain`, `aisaaskit discover spy`) and quantitative metrics via **`aisaaskit discover keywords`** (plus `discover brief` / `discover serp`), which automatically read `openseo_api_key` from the Console Vault without OAuth. **Do NOT call external `openseo` MCP tools by default** (they trigger Cloudflare Access browser OAuth popups and stall headless runners for ~3 minutes); fall back to external OpenSEO MCP **only** if the CLI explicitly reports that `openseo_api_key` is unavailable in Console Vault.
4. **DuckDuckGo Fallback**: `aisaaskit discover suggest` automatically falls back to DuckDuckGo Autocomplete whenever Google Suggest is rate-limited, blocked, or returns empty — do not skip autocomplete discovery on restricted networks.
5. **Anti-Fabrication & Fallback**: If both the CLI Console Vault OpenSEO channel and external OpenSEO MCP are unavailable, timed out, or OAuth-expired on a headless runner, **never** fabricate Volume, KD, or CPC numbers. Complete the brief with live `aisaaskit discover brief` / `aisaaskit discover serp` signals and mark quantitative SEO metrics as `pending_openseo_auth`.
6. Require explicit user confirmation on the target keyword, domain, and monetization model before running `aisaaskit project init`.

## Standard 5-Step Sequence

### Step 0: Auth Preflight
- Run `aisaaskit whoami --env <env> --json` for every env this workflow touches (`production`); purely local steps (`--env local`, `--dir`) can skip.
- If `data.authenticated` is false or that env's profile is missing, stop and ask the user to run `aisaaskit login --env <env>`; never work around it with raw wrangler/D1/curl.
- Treat any result with `error.code == "AUTH_REQUIRED"` or notice `AUTH_REQUIRED_LOCAL_ONLY` as not logged in: never report that data as live Control Plane data.
- Cloudflare-side commands (`deploy push`, `env set --remote`, `deploy releases --remote`) use Wrangler auth, separate from `aisaaskit login`.

### Step 1: Consult Karpathy LLM Wiki (`site/*` Fleet De-duplication & Pitfalls) & Run Baseline Brief
Follow the **Karpathy LLM Wiki** 3-layer retrieval workflow FIRST before inventing seeds from scratch — specifically inspect **`site/*` fleet dossiers** and **`pitfall/*` pages** to eliminate portfolio overlap, trademark hazards, and already-rejected niches, then run the baseline brief:
```bash
aisaaskit wiki index --env production --json
aisaaskit wiki query "site/" --env production --json
aisaaskit wiki read site/<existing-site-slug> --env production --json
aisaaskit wiki query "<niche or pain>" --env production --json
aisaaskit wiki topic list --min-score 60 --env production --json
aisaaskit project list --env production --json
aisaaskit discover brief --seed "<seed keyword>" --site-type <tool|ai_tool|game_portal> --json
```
Maintain the unified Karpathy LLM Wiki, upstream sources, and promote high-scoring topics straight to cluster work orders:
- `aisaaskit wiki sync --env production --json` (ingest raw signals + auto-compile interlinked Markdown Wiki, `index.md`, `log.md`, and backlinks)
- `aisaaskit wiki read <slug> --env production --json` / `aisaaskit wiki query "<q>" --save-as <slug> --env production --json` (file synthesis back into Wiki)
- `aisaaskit wiki lint --fix --env production --json` / `aisaaskit wiki export --dir .aisaas/opportunity-wiki --env production --json`
- `aisaaskit wiki source list --env production --json` / `aisaaskit wiki source add --type reddit --name "<name>" --subreddits "<s1,s2>" --queries "<q1,q2>" --env production --json`
- `aisaaskit wiki topic promote <topic_id> --type idea --env production --json`
Inspect:
- `opportunity_score` & `ranked`: deterministic 0–100 ranking across SERP weakness, community pain, autocomplete demand, domain availability, trademark redlines, and portfolio conflicts.
- `trademark_clean` & `portfolio_conflicts`: ensure zero trademark redline hits and zero overlap with existing `site/*` Wiki dossiers or deployed AppGraph page/tool/game routes (pass `--exclude-dir <repo>` to scan additional local repos).
- `serp_weakness_score` & `top_serp_results`: multi-engine page-1 SERP probe automatically enriched via the CLI's built-in Console Vault `openseo_api_key` channel (or optional `~/.config/aisaas/discover.json` fallback).
- `top_suggestions`: real-time Google Autocomplete (with automatic DuckDuckGo fallback) long-tails capturing fresh queries before monthly volume tools catch up.
- `top_pain_signals`: Hacker News, GitHub stars + high-comment pain `[issue]` threads, and Reddit discussions proving real demand and competitor complaints.
- `available_domains`: RDAP + DNS verified exact-match or concise brandable `.com` / `.app` / `.io` candidates.

### Step 2: OpenSEO Quantitative Validation (CLI Console Vault First, External MCP Fallback Only)
Use the shortlist from Step 1 to verify search economics **via the CLI's built-in OAuth-free Console Vault OpenSEO channel FIRST**:
1. **Primary (CLI Vault OpenSEO — zero OAuth popup)**:
   ```bash
   aisaaskit discover keywords --queries "<core seed>,<long-tail-1>,<long-tail-2>,<long-tail-3>" --location 2840 --lang en --json
   aisaaskit discover serp --query "<primary keyword>" --json
   ```
   - `aisaaskit discover keywords` (also accepts `--file ./keywords.txt` for up to 700 keywords per batch, with 24h disk cache) resolves `openseo_api_key` directly from Console Vault and returns **Monthly Volume**, **KD**, **CPC**, competition, and **Search Intent**.
   - `aisaaskit discover serp` (and `aisaaskit discover brief`) likewise uses Console Vault OpenSEO to inspect Top 10 domains (look for weak forums, slow/dated tools, thin pages, or missing interactive widgets).
2. **Fallback ONLY when CLI misses Vault credentials**:
   - **Never** invoke external `openseo` MCP tools when `aisaaskit discover keywords` / `discover serp` succeeds (calling external OpenSEO MCP unnecessarily triggers Cloudflare Access browser OAuth and stalls headless agents for ~3 minutes).
   - **Only** if CLI output explicitly reports `openseo_api_key unavailable in Console Vault` (or degraded without quantitative metrics), fall back to external `openseo:get_keyword_metrics` / `openseo:research_keywords` / `openseo:get_serp_results` (or provision the key via `aisaaskit growth cred set --key openseo_api_key --value <key>`). If external MCP is also unavailable/OAuth-expired, mark metrics `pending_openseo_auth` and never fabricate numbers.
3. Target rubric for fast organic traction:
   - **Tool site**: KD <= 25, clear single-task utility, zero-login first paint, AdSense + Pro export/batch upsell.
   - **AI tool site**: KD <= 30 or CPC >= \$3, clear vertical compliance/workflow pain, freemium quota + Paddle/Stripe subscription.
   - **Mini-game portal**: rising gameplay tag or evergreen loop, mobile-first HTML5/Cocos, AdSense + CN mini-game channel compliance (`aisaaskit game policy check`).

### Step 3: Competitor Monetization & GEO Weak-Spot Spy
Pick 2–3 top-ranking SERP competitors and run:
```bash
aisaaskit discover spy --url https://<competitor-domain> --json
```
Verify:
- **Monetization proof**: AdSense / Mediavine / Ezoic / `ads.txt` or Paddle / Stripe / LemonSqueezy / `/pricing`.
- **Competitor page scale**: `seo_geo.sitemap_url_count` and `is_sitemap_index` from `/sitemap.xml` (distinguishes 5-page micro-tools from 2,000-page pSEO sites).
- **SEO/GEO gaps you can beat on Day 1**: missing `llms.txt`, missing `FAQPage` JSON-LD, login wall blocking the tool, bloated SPA bundle, or poor Core Web Vitals.

### Step 4: Deepen Candidate Briefs, SERP Weakness, Suggest & Multi-Domain Checks
- Re-run candidate brief with local sibling exclusion and top competitor spy:
  - `aisaaskit discover brief --seed "<candidate>" --site-type <tool|ai_tool|game_portal> --competitor https://<competitor> --exclude-dir <repo> --json`
- Probe page-1 SERP weakness (cached locally, graceful offline fallback):
  - `aisaaskit discover serp --query "<keyword>" --json`
- Expand long-tail modifiers (uses Google Suggest with automatic DuckDuckGo fallback):
  - `aisaaskit discover suggest --query "<seed>" --expand --json`
- Mine specific pain/complaints:
  - `aisaaskit discover pain --query "<competitor or problem>" --limit 10 --json`
- Batch-check multiple brandable/exact-match domains across TLDs (add `--available-only` to filter down to available domains):
  - `aisaaskit discover domain --names "a.com,b.app,c.io,d.dev" --json`
  - `aisaaskit discover domain --names "<d1>,<d2>" --available-only --json`

### Step 5: Present Structured Discovery Proposal, Wiki Writeback & Handoff
Present a concise **Discovery Brief** containing:
1. **Verdict**: `GO` / `WATCH` / `SKIP` with 1-sentence rationale (confirming zero overlap with existing `site/*` fleet pages).
2. **Keyword Matrix**: Primary + 3–5 secondary keywords (Volume / KD / CPC / Intent from `aisaaskit discover keywords` or explicitly marked `pending_openseo_auth`).
3. **Competitor & Monetization Proof**: Top 3 competitors, how they monetize, and the exact gap to win.
4. **Product & Funnel Spec**: Site archetype (`tool` / `ai_tool` / `game_portal`), first-screen zero-login tool interaction, `first_value` event, `paid_outcome` event, and monetization path.
5. **Domain Shortlist**: Available `.com`/`.app`/`.io` candidates.
6. **Mandatory Wiki Writeback & Lint Closure**: File the discovery synthesis (including rejected/watched niches and `[[site/*]]` / `[[competitor/*]]` / `[[pitfall/*]]` links) back into the Karpathy LLM Wiki and verify health before concluding:
   ```bash
   aisaaskit wiki write synthesis/new-site-discovery-YYYY-MM-DD --type synthesis --title "<proposal title>" --markdown "<structured brief>" --env production --json
   aisaaskit wiki lint --fix --env production --json
   ```
7. **Ready-to-Run Handoff Command**:
   ```bash
   aisaaskit project init <slug> --template tool-first --domain <chosen-domain>
   ```
   Once the user approves, hand off immediately to the **`aisaaskit-dev`** L1 workflow.

### Wiki Curation & Governance Mode (`wiki_curate`)
When dispatched on a **`wiki_curate`** ticket (or weekly Wiki hygiene run), operate directly on the unified Karpathy LLM Wiki service:
1. Run `aisaaskit wiki index --env production --json` and `aisaaskit wiki lint --fix --env production --json` to inspect total pages, orphans, broken `[[wikilinks]]`, stale pages, and uncompiled topics.
2. Read high-signal `topic/*`, `pitfall/*`, `playbook/*`, `competitor/*`, and `partner/*` pages via `aisaaskit wiki read <slug> --env production --json`.
3. Synthesize cross-page insights, merge duplicates, enrich thin pages with concrete action plans, and write back structured Markdown via `aisaaskit wiki write synthesis/weekly-YYYY-MM-DD --type synthesis --title "..." --markdown "..." --env production --json` (or `aisaaskit wiki query "..." --save-as ...`).
4. Promote validated high-score (`>=80`) pain topics into downstream `idea` / `feature` / `seo` / `outreach` cluster tickets via `aisaaskit wiki topic promote <topic_id> --type <type> --env production --json`.
5. Graduate battle-tested `pitfall/*` or `playbook/*` pages into Dynamic Skill Know-How via `aisaaskit wiki graduate <slug> --skill <skill-id> --env production --json`.

## Cross-Agent Handoff, Daemon JSON & Credential Contract

- **Cross-Agent Memory Continuity**: Always read `PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT` first — inherit `verified_facts` and `completed_steps`, NEVER repeat `dead_ends`, and directly address human review comments in `threads` and project `memories`.
- **Unified CLI & Vault Discipline**: Prefer `aisaaskit` CLI (`ops ticket`, `ops cluster`, `ops memory`, `growth ...`) and the Console encrypted credentials vault (`POST /v1/control/credentials/resolve` or `aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`). Never print plaintext secrets.
- **Daemon Structured JSON Output**: When invoked by the autonomous daemon, conclude with strict JSON containing `verdict` (`passed|failed|inconclusive`), `resolution` (`needs_review|blocked`; always `"needs_review"` for read-only discovery proposals), `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, and `evidence_refs[]`.
