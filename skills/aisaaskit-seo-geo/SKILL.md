---
name: aisaaskit-seo-geo
description: "[L2 Guard] Enforces 2026 SEO & GEO readiness checks: technical SEO audit, zero-JS SSR first paint, canonical/hreflang, Schema/JSON-LD FAQ parity, CLS guards, GSC indexing, AI search citations, OpenSEO, and IndexNow. Not for visual styling (use aisaaskit-ui-craft)."
---

# AISaaS SEO & GEO Component Guard (`aisaaskit-seo-geo`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S4** · Kind: `guard` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Enforcing 2026 SEO & GEO checks (SSR, Schema/`VideoObject`, IndexNow, Bing, `/llms*.txt`, OpenSEO) across S2–S5 builds and visibility audits.

## 2. When NOT to Use (Routing)
- Visual design & 8-dim critique → `aisaaskit-ui-craft`; 8D funnel/experiments → `aisaaskit-loop-growth`; S0 discovery → `aisaaskit-site-discovery`.

## 3. Core Pipeline & Commands

| Check / Lever | Engineering Standard | Core Commands |
|---|---|---|
| **1. Zero-JS SSR** | `>=60` SSR words; zero blind login walls; **ban raw `new Date()` in SSR** (prevents cross-year React `#418`) | `aisaaskit project qa seo --project <id> --json` |
| **2. Schema & UX** | `AnswerCard` (`<=30%` body text), `ComparisonTable`, `FaqAccordion`, `ResponsivePicture`, `ResultSpacer`, `@aisaaskit/kit/seo`; 1 `<h1>`, `<title> <=60`, `canonical`/`hreflang`, `og:image`, 1:1 `FAQPage`, `VideoObject` + Range `206` MP4 | `aisaaskit project qa smoke --url https://<domain>/ --json` · `aisaaskit project qa walkthrough --project <id> --url https://<domain>/ --browser --json` · `aisaaskit project verify --project <id> --json` |
| **3. Static & CWV** | Clean `/llms.txt` (+ `/llms-full.txt`), AI `/robots.txt`, `/sitemap.xml`, `; charset=utf-8` text assets, single IndexNow key file, verbatim `/google*.html`, native `<a href>` | Verified by `project qa smoke` & `project qa seo` |
| **4. Indexing** | Zero-login indexing (`seo-verify` -> files + AI `robots.txt` -> deploy -> verify -> IndexNow + Bing -> `growth openseo init`) + 3-engine baseline (`~$0.07`) | `aisaaskit growth seo-verify --project <id> --action verify --engines gsc,bing --env production --json` · `aisaaskit growth indexnow --domain <domain> --sitemap https://<domain>/sitemap.xml --env production --with-bing --dry-run --json` · `aisaaskit growth openseo init --project <id> --domain <domain> --prompts "<prompts>" --env production --dry-run --json` · `aisaaskit growth openseo run --project <id> --mode ai-visibility --env production --dry-run --json` |

## 4. References (Load On Demand)
- Authoritative BYO `0 cr` vs Managed rates, `AnswerCard <=30%`, `VideoObject`/Range `206`, SSR date hygiene, dynamic `msvalidate.01`, `/llms-full.txt` & OpenSEO caps: [references/seo-geo-levers.md](./references/seo-geo-levers.md)
- Takeover (`O1–O4`/`S1–S4`) & Host-2PC: [human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Above-the-Fold, `AnswerCard <=30%` & `<details>` Ban**: Keep tool inputs and pricing grids above the fold; place full `AnswerCard` **below** (or keep above-the-fold summary `<= 2 lines`) and cap `AnswerCard <= 30%` of body text. Reserve `<details><summary>` for `FaqAccordion` + 1:1 `FAQPage` JSON-LD (exempting `details.agent-tool` in `[data-agent-chat]`); use `<button aria-expanded>` elsewhere (`smoke.faq_jsonld_parity`).
2. **Bing Dual Verify, Single IndexNow Key & SSR Hygiene**: Serve `/BingSiteAuth.xml` AND `<meta name="msvalidate.01">` on **every** SSR/dynamic route (`seo.bing_permanent_verification`), `; charset=utf-8` on text SEO assets, **exactly ONE** pinned 32-hex IndexNow key file (`seo.indexnow_key_pinned`), rebuilt `dist/llms.txt`, `VideoObject` + HTTP `206` Range MP4s, and zero bare `new Date()` in SSR.
3. **Experiment Window & Backlink Pivot**: Check `growth experiment list` before copy edits (freeze active targets). Once technical SEO/SSR/indexing are green with flat clicks, pivot to backlinks, directories, and distribution.
4. **AI-Citation Blindspot & 3-Engine Cap**: US volume can read `0`/`null` for AI-cited rivals — init paused 3-engine tracker (`chatgpt,gemini,google_ai_overview`, `$0.09/mo`) via `growth openseo init`, run `~$0.07` baseline (`growth openseo run --mode ai-visibility --dry-run`); NEVER leave 5-engine weekly active (`$5.37/mo`) or call `scrape_page`.
5. **Thin-Directory, Privacy & Host-2PC**: Emit `noindex, follow` on `<3`-entity hubs; keep `/s/:token` & `/r/:token` `noindex, nofollow` + `no-store` + `no-referrer`; expose `/reports/index.json`; check `keyword_locks`; follow Host-2PC.
