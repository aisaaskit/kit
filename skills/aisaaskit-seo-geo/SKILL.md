---
name: aisaaskit-seo-geo
description: "[L2 Guard] Enforces 2026 SEO & GEO readiness checks: technical SEO audit, zero-JS SSR first paint, canonical/hreflang, Schema/JSON-LD FAQ parity, CLS guards, GSC indexing, AI search citations, OpenSEO, and IndexNow. Not for visual styling (use aisaaskit-ui-craft)."
---

# AISaaS SEO & GEO Component Guard (`aisaaskit-seo-geo`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S4 (SEO/GEO Static & Launch Guard)** · Kind: `guard` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Enforcing 2026 SEO & GEO readiness checks (SSR, Schema, IndexNow, Bing, OpenSEO) during S2–S5 builds or search visibility optimization.

## 2. When NOT to Use (Routing)
- Visual design & 8-dim critique → `aisaaskit-ui-craft`; 8D funnel/experiments → `aisaaskit-loop-growth`; S0 niche discovery → `aisaaskit-site-discovery`.

## 3. Core Pipeline & Commands

| Check / Lever | Engineering Standard | Core Commands |
|---|---|---|
| **1. Zero-JS SSR Paint** | `>=60` visible SSR words (copy, tables, Answer Capsules, FAQs) in initial HTML; zero blind login walls on free public tools | `aisaaskit project qa seo --project <id> --json` |
| **2. Semantic & Schema** | Use `AnswerCard`, `ComparisonTable`, `FaqAccordion`, `ResponsivePicture`, `ResultSpacer`, `RelatedLinks` + `@aisaaskit/kit/seo`; 1 `<h1>`, `<title> <=60` chars, `canonical`/`hreflang`, `og:image`, 1:1 `FAQPage` JSON-LD | `aisaaskit project qa smoke --url https://<domain>/ --json` · `aisaaskit project qa walkthrough --project <id> --url https://<domain>/ --browser --json` · `aisaaskit project verify --project <id> --json` |
| **3. Static Assets & CWV** | Clean `/llms.txt`, AI-crawler `/robots.txt`, `/sitemap.xml` (`<image:image>`), `; charset=utf-8` text assets, verbatim `/google*.html`, `ResponsivePicture` + `ResultSpacer`, native `<a href>` | Verified by `project qa smoke` & `project qa seo` |
| **4. Indexing & OpenSEO** | Zero-login indexing (`seo-verify` -> commit verification files + AI `robots.txt` -> deploy -> verify -> IndexNow + Bing -> `growth openseo init`) + 3-engine AI Visibility baseline (`~$0.07`) | `aisaaskit growth seo-verify --project <id> --action verify --engines gsc,bing --env production --json` · `aisaaskit growth indexnow --domain <domain> --sitemap https://<domain>/sitemap.xml --env production --with-bing --dry-run --json` · `aisaaskit growth openseo init --project <id> --domain <domain> --prompts "<prompts>" --env production --dry-run --json` · `aisaaskit growth openseo run --project <id> --mode ai-visibility --env production --dry-run --json` |

## 4. References (Load On Demand)
- GEO levers, `seo-matrix` & `keyword-expand` CLI, 3-engine OpenSEO caps, Copilot `<details>` exemption & observation-window rules: [references/seo-geo-levers.md](./references/seo-geo-levers.md)
- Takeover rubric (`O1–O4`/`S1–S4`): [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon & Host 2PC handoff: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Above-the-Fold & Non-FAQ `<details>` Ban**: Keep primary tool inputs and pricing grids above the fold (render full `AnswerCard` **below** in SSR DOM, or keep any above-the-fold summary `<= 2 lines`). Reserve `<details><summary>` for `FaqAccordion` backed 1:1 by `FAQPage` JSON-LD — exempting `details.agent-tool` inside `[data-agent-chat]`; use `<button aria-expanded>` elsewhere (`smoke.faq_jsonld_parity`).
2. **Bing Dual Verification, Immutable IndexNow Key & `dist/llms.txt` Rebuild**: Production sites MUST serve both `/BingSiteAuth.xml` (200 XML) AND `<meta name="msvalidate.01">` (`seo.bing_permanent_verification`) plus `; charset=utf-8` on `/robots.txt`, `/llms*.txt`, `/sitemap*.xml`, `/BingSiteAuth.xml` (`geo.utf8_static_text_headers`, `createStaticSeoHeadersMiddleware`). Pin `indexnow_key_hash` in `aisaas.lock`/`.aisaas/profile.yaml` (`seo.indexnow_key_pinned` hard-blocks deletion/edits without `--allow-indexnow-key-rotation`). Always rebuild `dist/llms.txt` from the main repo source (`geo.llms_txt_sync`).
3. **Observation-Window Guard & On-Site SEO Stop-Loss -> Backlinks**: Run `aisaaskit growth experiment list --project <id> --env production --json` before copy edits; freeze experiment target copy/meta during active windows. Once technical SEO + SSR + indexing are green with flat clicks, stop endless on-site micro-tweaks and shift effort to external backlinks, directories, and community distribution.
4. **AI-Citation Blindspot & 3-Engine OpenSEO Cap**: US volume can read `0`/`null` for competitors cited **#1** by ChatGPT/Gemini/Google AIO — init paused 3-engine tracker (`chatgpt,gemini,google_ai_overview`, `$0.09/mo`) via `growth openseo init`, run `~$0.07` baseline (`growth openseo run --mode ai-visibility --dry-run`). NEVER leave 5-engine weekly checks active (`$5.37/mo`).
5. **Dual Ship Mode, Thin-Directory & Snapshot Privacy**: Interactive CLI ships+verifies synchronously; Patrol worktrees commit locally only (Host 2PC deploys). Emit `noindex, follow` on `<3`-entity directories; keep `/s/:token` & `/r/:token` `noindex, nofollow` + `no-store` + `no-referrer`; expose desensitized `/reports/index.json`; check `keyword_locks` before hub/comparison pages. Never call `scrape_page`.
