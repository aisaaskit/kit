---
name: seo-geo-component-guard
description: L2 specialist guard enforcing Section 3.6 SEO/GEO engineering standards for @aisaaskit/kit components, SSR first paint, schema/canonical/hreflang checks, 2025-2026 empirical GEO levers, and GSC/IndexNow feedback.
---

# SEO & GEO Component Guard (L2)

Enforce all four Section 3.6 hard invariants on every public page and `@aisaaskit/kit` template, paired with empirical 2025–2026 SEO/GEO levers.

## Four Mandatory Invariants

1. **Zero-JS Static/SSR First Paint**:
   - Core landing copy, tool instructions, comparison tables, Answer Capsules (`Short answer:` / `.geo-capsule` / `.answer-capsule`), and FAQs MUST ship in initial SSR HTML (minimum 60 visible SSR words).
   - Never gate free public tools behind a blind login wall.
2. **GEO Semantic Components, SERP Thumbnails, Canonical/Hreflang & Structured Data Parity**:
   - Use `@aisaaskit/kit` SEO/GEO components (`AnswerCard`, `ComparisonTable`, `FaqAccordion`, `ResponsivePicture`, `ResultSpacer`, `RelatedLinks`) and `@aisaaskit/kit/seo` head helpers (`buildPageHeadMeta` / `renderPageHeadHtml`), which enable `index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1` by default on indexable production pages and render optional `primaryImageOfPage` (`ImageObject`) + `hreflangLinks` arrays.
   - Exactly one `<h1>` per page; `<title>` within 60 characters; valid `<link rel="canonical">` (plus bidirectional `hreflang` and `x-default` on multi-locale sites); SERP thumbnail parity (`og:image` + `twitter:image` and/or `primaryImageOfPage` `ImageObject` JSON-LD).
   - `FaqAccordion` MUST generate `FAQPage` JSON-LD from the **exact same data array** as visible `<details>` text.
   - Maintain clean non-empty Markdown `/llms.txt`, AI-crawler-friendly `/robots.txt` (`GPTBot`/`OAI-SearchBot`/`ClaudeBot`/`PerplexityBot`/`Google-Extended`), and `/sitemap.xml` (prefer `<image:image>` entries for key brand/diagram assets). Always emit `; charset=utf-8` on textual static assets (`/llms.txt`, `/robots.txt`, `/sitemap.xml`) so Cloudflare Workers Static Assets never cause UTF-8 mojibake, and pass `/google*.html` verification files through verbatim (never wrap in SPA HTML).
3. **Core Web Vitals & Zero-CLS Containers**:
   - Use `ResponsivePicture` (`<picture>` with `avif`/`webp` and explicit `width`/`height`).
   - Wrap async output regions in `ResultSpacer` with an explicit `min-height`.
4. **Native Crawlable Links & Clean Rendering**:
   - Use native SSR `<a href>` in `RelatedLinks` (never JS `onClick`-only routing) with zero literal `undefined` leaks.

## Verification & Post-Deploy Feedback Commands
- Static & live SEO/GEO 2025–2026 audit: `aisaaskit qa seo --project <id> --json`, `aisaaskit qa seo --url https://<domain>/ --json`, `aisaaskit qa smoke --url <url> --json`
- Headless browser walkthrough & verification gate: `aisaaskit qa walkthrough --project <id> --url <url> --browser --json`, `aisaaskit project graph export --project <id> --json`, `aisaaskit project verify --project <id> --json`
- Cross-site & single-site SEO/GEO joint war-room matrix (Console GSC/indexing/OpenSEO + live HTTP probes): `aisaaskit growth seo-matrix --project <id> --env production --days 28 --json`, `aisaaskit growth seo-matrix --env production --days 28`
- Production-site keyword expansion (auto-seed from GSC + OpenSEO zero-hit prompts + sitemap, anti-cannibalization `new_page` vs `expand_existing` clustering, optional budget-capped OpenSEO volume check, Rank Tracker sync & `ready` SEO ticket dispatch): `aisaaskit growth keyword-expand --project <id> --env production --dry-run --json`, `aisaaskit growth keyword-expand --project <id> --env production --lang es --with-volume --budget-cap-usd 0.25 --track --dispatch --max-tickets 2 --json`
- Post-deploy GSC indexing & IndexNow + Bing Vault push (with automatic `SubmitFeed` quota fallback): `aisaaskit growth seo --project <id> --days 7 --env production --json`, `aisaaskit growth indexnow --domain <domain> --env production --sitemap https://<domain>/sitemap.xml --public-dir ./public --with-bing --dry-run --json`

## Level 3 References (Read On Demand)
- 2025–2026 empirical GEO/SEO execution levers (SSR Answer Capsules, Information Gain tables, positions 4–20), free-first OpenSEO stack, zero-cost competitor benchmarking (`aisaaskit discover spy`), and budget-guarded keyword discovery (`aisaaskit growth keyword-expand`): [references/seo-geo-levers.md](./references/seo-geo-levers.md).

## Redlines & Cross-Agent Contract
- **Action-First SEO/GEO**: Directly ship SSR Answer Capsules, schema/canonical/hreflang/robots/llms/sitemap fixes, and IndexNow/Bing/GSC API submissions on authorized sites without asking. Escalate ONLY on Objective Blockers (`O1–O3`: no-API console/CAPTCHA/missing auth) or Subjective Gates (`S1`/`S3`: over-budget paid queries or public directory posting after preparing copy/assets). Never call unavailable `scrape_page` or publish thin AI filler.
- Inherit `verified_facts` / `completed_steps` from ticket memory; resolve secrets via Console vault (`aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`); never print plaintext secrets.
- When invoked by the autonomous daemon, conclude with strict JSON (`verdict`, `resolution`, `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, `evidence_refs[]`).
