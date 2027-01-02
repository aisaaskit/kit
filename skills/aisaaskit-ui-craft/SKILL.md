---
name: aisaaskit-ui-craft
description: "[L2 Guard] Enforces Domain Aesthetic Profiles, pre-UI Design Brief, layout archetypes, domain-grade UX flows, UI redesign, anti-AI-slop styling, AI brand imagery, and scored 8-dim PNG screenshot critique. Not for SEO/Schema (use aisaaskit-seo-geo)."
---

# AISaaS UI Craft & Visual Quality Guard (`aisaaskit-ui-craft`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S3** · Kind: `guard` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Locking a **Domain Aesthetic Profile**, **Layout Archetype**, and 6-line **Design Brief** before UI work; building domain-grade 4-state UX, bespoke AI brand/OG imagery, and running the blind **8-Dim Visual + UX Critique**.

## 2. When NOT to Use (Routing)
- SSR/Schema/IndexNow → `aisaaskit-seo-geo`; Browser QA & billing/MCP → `aisaaskit-project-walkthrough`; Capability wiring & deploy → `aisaaskit-dev`.

## 3. Core Pipeline & Commands

| Gate | Requirement | Verification / Action |
|---|---|---|
| **1. Profile & Brief** | Pick 1 of 5 **Domain Aesthetic Profiles** (`Precision B2B`, `Warm Editorial`, `Creative Studio`, `Data & Finance`, `Consumer Utility`) + 1 **Layout Archetype** (`Studio / Workbench`, `Editorial / Generator`, `Directory / Portal`) + 6-line **Design Brief** | Load [references/layout-archetypes-and-anti-slop.md](./references/layout-archetypes-and-anti-slop.md) and set tokens in `globals.css` |
| **2. Domain UX** | 3-second clarity + **1-click realistic presets**, **4-state UX** (`Empty`, named `Loading`, input-preserving `Error`, verdict-first `Deliverable` + Copy/Export), native microcopy (ban `"Submit"`/`"Output"`/`"Result"`), `⌘Enter`, mobile ergonomics | Exercise sample -> run -> result -> export + error recovery on desktop & mobile |
| **3. AI Imagery** | Generate profile-matched Brand Emblem, `1200×630` OG (`og-image.png`/`.webp`), and 1–2 `<ResponsivePicture>` visuals (**AGY**: `image-generator`; **Codex/Claude**: `imagegen`) + Node `sharp` | `aisaaskit project assets optimize --dir . --input assets-src --out public/images --json` |
| **4. Anti-Slop & Parity** | Ban radial hero glow, rainbow pills, `>4` nav links, duplicate `Pricing`+`Billing` in `<nav>`; enforce `flex-col sm:flex-row` + `max-w-2xl` + `shrink-0` headers, `h-7` card slots, `variant="solid"` pills, `>= 36px` tap targets, zero-JS SSR & `CLS <= 0.05` | `aisaaskit project verify --project <id> --json` · `aisaaskit project qa seo --project <id> --json` · `aisaaskit project qa smoke --dir . --serve --all-pages --json` |
| **5. Blind 8-Dim PNG** | Capture `1280×800`, `1024×768`, `390×844` + 4-state deliverable PNGs into a sealed bundle and run zero-context blind **8-Dim Critique (`>= 4/5`)** | `aisaaskit project qa walkthrough --project <id> --serve --browser --all-pages --probe-4state --bundle-dir .aisaas/bundles/latest --screenshots-dir .aisaas/screenshots --json` |

## 4. References (Load On Demand)
- 5 Domain Profiles, Design Brief, 3 Archetypes, 3-stack split & AGY/Codex image pipeline: [references/layout-archetypes-and-anti-slop.md](./references/layout-archetypes-and-anti-slop.md)
- Authoritative **8-Dim Visual + UX Critique Rubric** & blind receipt gate: [references/eight-dim-critique-rubric.md](./references/eight-dim-critique-rubric.md)
- Daemon JSON & handoff contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Design Brief & Industry Fit**: Never ship uncustomized `tool-first` styling or force B&W tokens onto warm/editorial/consumer/creative verticals; lock Profile + Archetype + 6-line Design Brief first.
2. **Above-the-Fold Primary UI**: Keep `#tool-form` + 1-click samples and pricing grids (`data-plan-card`) above the fold; place verbose GEO `AnswerCard` blocks **below** them (or keep above-the-fold summary `<= 2 lines`).
3. **3-Architecture Gate Split**: **All stacks** (React SPA, Astro MPA, Tier-1 Worker) must pass zero-JS SSR, `1024×768` `/billing` `CLS <= 0.05`, tri-viewport 8-dim PNG `>= 4/5`, and unique `<title>`. **React SPA only**: enforce `entry-server.tsx` + `hydrateRoot` zero-FOUC and `<Link>` `document.title` sync.
4. **Zero Placeholders & Blind 8-Dim Gate**: Ship bespoke OG/brand assets (zero `/preview-placeholder.svg` or gibberish text) with explicit `width`/`height`; score `1024px`/`1280px`/`390px` + deliverable PNGs (`>= 4/5`) via zero-context blind review with SHA-256 anchors.
5. **Nav Dedup, Card Parity & DOM Contracts**: Keep only `Pricing` in `<nav>` (route `Billing` via `Account Center -> Manage Billing`, Footer, `⌘K`), guard badge headers (`flex-col sm:flex-row` + `max-w-2xl` + `shrink-0`), enforce `h-7` card slots, `variant="solid"` dark pills, `>= 36px × 36px` tap targets, single `<h1>`, zero free-tool login wall, and `#workbench`/`#tool-form`/`#analysis-result`/`data-plan-card`/`data-pricing-cta`.
