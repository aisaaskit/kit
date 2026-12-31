---
name: aisaaskit-seo-geo
description: "[L2 Guard] Enforces Section 3.6 SEO/GEO standards: technical SEO audit, zero-JS SSR first paint, canonical/hreflang, Schema/JSON-LD FAQ parity, CLS guards, GSC indexing, AI search citations, OpenSEO, and IndexNow. Not for visual styling (use aisaaskit-ui-craft)."
---

# AISaaS SEO & GEO Component Guard (`aisaaskit-seo-geo`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S4 (SEO/GEO Static & Launch Guard)** · Kind: `guard` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Enforcing Section 3.6 SEO/GEO invariants during S2–S4 builds or S5 search visibility optimization across AISaaS pages.
- Running technical SEO audits, diagnosing GSC indexing or AI search citation gaps, expanding keywords, or pushing IndexNow + Bing feeds.

## 2. When NOT to Use (Routing)
- **Visual design, layout archetypes, AI imagery & screenshot critique** → `aisaaskit-ui-craft`.
- **8D funnel/economics diagnosis & 14-day conversion experiments** → `aisaaskit-loop-growth`.
- **Pre-build new-site niche discovery** → `aisaaskit-site-discovery`.

## 3. Core Pipeline & Commands

| Check / Lever | Engineering Standard | Core Commands |
|---|---|---|
| **1. Zero-JS SSR Paint** | `>=60` visible SSR words (copy, tables, Answer Capsules, FAQs) in initial HTML; zero blind login walls on free public tools | `aisaaskit project qa seo --project <id> --json` |
| **2. Semantic & Schema** | Use `AnswerCard`, `ComparisonTable`, `FaqAccordion`, `ResponsivePicture`, `ResultSpacer`, `RelatedLinks` + `@aisaaskit/kit/seo`; 1 `<h1>`, `<title> <=60` chars, `canonical`/`hreflang`, `og:image`, 1:1 `FAQPage` JSON-LD | `aisaaskit project qa smoke --url https://<domain>/ --json` · `aisaaskit project qa walkthrough --project <id> --url https://<domain>/ --browser --json` · `aisaaskit project verify --project <id> --json` |
| **3. Static Assets & CWV** | Clean `/llms.txt`, AI-crawler `/robots.txt`, `/sitemap.xml` (`<image:image>`), `; charset=utf-8` text assets, verbatim `/google*.html`, `ResponsivePicture` + `ResultSpacer`, native `<a href>` | Verified by `project qa smoke` & `project qa seo` |
| **4. Indexing & OpenSEO** | Zero-login indexing (`seo-verify` -> commit verification files + AI `robots.txt` -> deploy -> verify -> IndexNow + Bing -> `growth openseo init`) + 3-engine AI Visibility baseline (`~$0.07`) | `aisaaskit growth seo-verify --project <id> --action verify --engines gsc,bing --env production --json` · `aisaaskit growth indexnow --domain <domain> --env production --with-bing --dry-run --json` · `aisaaskit growth openseo init --project <id> --domain <domain> --prompts "<prompts>" --env production --dry-run --json` · `aisaaskit growth openseo run --project <id> --mode ai-visibility --env production --dry-run --json` |

## 4. References (Load On Demand)
- GEO levers, `seo-matrix` & `keyword-expand` CLI, 3-engine OpenSEO caps, Copilot `<details>` exemption & observation-window rules: [references/seo-geo-levers.md](./references/seo-geo-levers.md)
- Takeover rubric (`O1–O4`/`S1–S4`): [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon & Host 2PC handoff: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Above-the-Fold Placement Guard (`AnswerCard` Below Primary UI)**: On tool pages (`/`, `/audit`) and `/pricing`, keep primary tool inputs and pricing grids above the fold and render full GEO `AnswerCard` blocks **below** them in SSR DOM (or keep any above-the-fold summary `<= 2 lines`).
2. **Non-FAQ `<details>` Ban (Copilot Exempted)**: Reserve native `<details><summary>` for `FaqAccordion` backed 1:1 by `FAQPage` JSON-LD — **exempting** `details.agent-tool` tool-call cards inside Agent Copilot containers (`[data-agent-chat]`); use `<button aria-expanded>` + `<div role="region">` elsewhere (`smoke.faq_jsonld_parity`).
3. **Observation-Window Guard**: Run `aisaaskit growth experiment list --project <id> --env production --json` before editing live copy; while an experiment window is open, freeze body copy, `<title>`/`<h1>`/meta, and `/llms.txt` text (technical metadata, a11y & SDK/security fixes only).
4. **AI-Citation Blindspot & 3-Engine OpenSEO Cap**: US volume (`discover keywords`) can read `0`/`null` for competitors cited **#1** by ChatGPT/Gemini/Google AIO — init & pause the 3-engine tracker (`chatgpt,gemini,google_ai_overview`, `$0.09/mo`) via `growth openseo init`, then run the `~$0.07` baseline via `growth openseo run --mode ai-visibility --dry-run`. NEVER leave 5-engine Claude/Perplexity weekly checks active (`$5.37/mo`, 60× cost).
5. **Dual Ship Mode**: Interactive CLI deploys verified SSR/schema/canonical/robots/sitemap/IndexNow fixes + walkthrough synchronously; Patrol `scoped_repair` worktrees follow `../aisaaskit-platform-evolve/references/daemon-handoff-contract.md` (local build/test/commit only; Host 2PC deploys — never subagent `deploy push`). Never call `scrape_page` or publish thin AI filler.
6. **Thin-Directory, Snapshot `noindex`, `/reports/index.json` & Dual-Track Locks**: Emit `noindex, follow` on `<3`-entity directory pages; keep `/s/:token` & `/r/:token` `noindex, nofollow` + `Cache-Control: no-store` + `Referrer-Policy: no-referrer` while exposing desensitized flagship samples at `/reports/index.json`; check `keyword_locks` (`app_tool` vs `site_comparison`) before adding hub/comparison pSEO pages.
