---
name: aisaaskit-ui-craft
description: "[L2 Guard] Enforces Domain Aesthetic Profiles, pre-UI Design Brief, layout archetypes, domain-grade UX flows, UI redesign, anti-AI-slop styling, AI brand imagery, and scored 8-dim PNG screenshot critique. Not for SEO/Schema (use aisaaskit-seo-geo)."
---

# AISaaS UI Craft & Visual Quality Guard (`aisaaskit-ui-craft`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S3 (Build & Sandbox Visual/UX QA)** · Kind: `guard` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Before writing or refactoring UI: lock the **Domain Aesthetic Profile**, **Layout Archetype**, and 6-line **Design Brief** so products look native to their industry rather than generic clones.
- Building domain-grade UX (3-second clarity, 1-click realistic samples, 4-state feedback, verdict-first deliverables, mobile ergonomics), bespoke AI brand/OG imagery, and the scored **8-Dim Visual + UX Critique**.

## 2. When NOT to Use (Routing)
- **SSR word count, canonical/hreflang, JSON-LD, robots/sitemap/IndexNow** → `aisaaskit-seo-geo`.
- **Functional Playwright journeys, billing/MCP QA & ticket handoffs** → `aisaaskit-project-walkthrough`.
- **Capability wiring, D1 migrations & Wrangler deploys** → `aisaaskit-dev`.

## 3. Core Pipeline & Commands

| Gate | Requirement | Verification / Action |
|---|---|---|
| **1. Profile & Design Brief** | Pick 1 of 5 **Domain Aesthetic Profiles** (`Precision B2B`, `Warm Editorial`, `Creative Studio`, `Data & Finance`, `Consumer Utility`) + 1 **Layout Archetype** (`Studio / Workbench`, `Editorial / Generator`, `Directory / Portal`) + 6-line **Design Brief** | Load [references/layout-archetypes-and-anti-slop.md](./references/layout-archetypes-and-anti-slop.md) and write tokens in `globals.css` |
| **2. Domain Interaction UX** | Ship 3-second clarity + **1-click realistic presets**, **4-state UX** (`Empty`, named-step `Loading`, input-preserving `Error`, verdict-first `Deliverable` with Copy/Export), authentic microcopy (ban `"Submit"`/`"Output"`/`"Result"`), `⌘Enter`, and mobile ergonomics | Exercise sample -> run -> result -> export + error recovery on desktop & mobile |
| **3. First-Class AI Imagery** | Generate profile-matched assets (**AGY**: `image-generator`; **Codex/Claude**: `imagegen`) + Node `sharp`: Brand Emblem, `1200×630` OG (`og-image.png`/`.webp`), and 1–2 `<ResponsivePicture>` visuals | `aisaaskit project assets optimize --dir . --input assets-src --out public/images --json` |
| **4. Anti-Slop & 3-Stack Parity** | Ban radial hero glow, rainbow pills, `>4` nav links, and duplicate `Pricing`+`Billing` in `<nav>`; enforce `flex-col sm:flex-row` + `max-w-2xl` + `shrink-0` headers, `h-7` card slots, `variant="solid"` pills, `>= 36px` tap targets, and universal zero-JS SSR + `CLS <= 0.05` | `aisaaskit project verify --project <id> --json` · `aisaaskit project qa seo --project <id> --json` · `aisaaskit project qa smoke --dir . --serve --all-pages --json` |
| **5. Scored 8-Dim PNG Critique** | Capture `1280×800`, `1024×768`, `390×844` + 4-state deliverable PNGs into a sealed bundle and run zero-context blind **8-Dim Critique (`>= 4/5`)** | `aisaaskit project qa walkthrough --project <id> --serve --browser --all-pages --probe-4state --bundle-dir .aisaas/bundles/latest --screenshots-dir .aisaas/screenshots --json` |

## 4. References (Load On Demand)
- **5 Domain Profiles**, Design Brief, 3 Archetypes, 3-stack split, AGY/Codex prompts & **8-Dim Scorecard**: [references/layout-archetypes-and-anti-slop.md](./references/layout-archetypes-and-anti-slop.md)
- Daemon JSON & handoff contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Mandatory Design Brief & Industry Fit**: Never ship raw uncustomized `tool-first` styling or force B&W tokens onto warm/editorial/consumer/creative domains; lock Profile + Archetype + 6-line Design Brief first.
2. **Above-the-Fold Primary UI & 3-Second Trial**: Keep primary tool inputs (`#tool-form`) + 1-click samples and pricing grids (`data-plan-card`) above the fold; place verbose GEO `AnswerCard` blocks **below** them (or keep above-the-fold summary `<= 2 lines`).
3. **3-Architecture Gate Split**: **All stacks** (React SPA, Astro MPA, Tier-1 Adopted Worker) MUST pass zero-JS SSR first paint, `1024×768` `/billing` `CLS <= 0.05`, tri-viewport (`1280×800`, `1024×768`, `390×844`) 8-dim PNG `>= 4/5`, and unique route `<title>`. **React SPA only**: enforce `web/src/entry-server.tsx` + `hydrateRoot` zero-FOUC and `<Link>` `document.title` sync.
4. **Zero Placeholder Imagery & Blind 8-Dim Gate**: Ship profile-matched OG & brand assets (`ZERO` `/preview-placeholder.svg` or gibberish AI text) with explicit `width`/`height`; score `1024px`/`1280px`/`390px` + deliverable PNGs (`>= 4/5`) via zero-context blind review with artifact SHA-256 anchors (no author self-scoring).
5. **Nav Dedup, Card Parity & DOM Contracts**: Keep only `Pricing` in `<nav>` (route `Billing` via `Account Center -> Manage Billing`, Footer, `⌘K`), guard badge headers (`flex-col sm:flex-row` + `max-w-2xl` + `shrink-0`), enforce `h-7` card slots, `variant="solid"` dark pills, `>= 36px × 36px` tap targets, single `<h1>`, zero free-tool login wall, native `<a href>`, and `#workbench` / `#tool-form` / `#analysis-result` / `data-plan-card` / `data-pricing-cta`.
