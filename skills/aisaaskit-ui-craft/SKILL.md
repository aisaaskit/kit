---
name: aisaaskit-ui-craft
description: L2 specialist guard enforcing architectural spaciousness ("专业大气"), pre-UI layout archetype selection (Studio/Workbench, Editorial/Generator, Directory/Portal), anti-demo/anti-AI-slop rules, first-class multi-runtime AI image generation (AGY image-generator / Codex imagegen + sharp), and mandatory multimodal visual critique gates.
---

# AISaaS UI Craft & Visual Quality Guard (L2)

Enforce commercial-grade visual authority, architectural spaciousness, bespoke AI-generated brand/editorial visual assets, and multimodal screenshot verification across every AISaaS product surface before sandbox or production release.

## 1. Architectural Spaciousness & Visual Authority ("专业大气")

Commercial authority comes from **restraint, scale contrast, and breathing room** — never cramped box stacks:
- **Generous Narrative Rhythm**: Use `py-14` to `py-20` (and `space-y-14` to `space-y-20`) between narrative/SEO sections below the fold; avoid claustrophobic stacked borders.
- **Scale & Density Contrast**: Contrast **spacious editorial bands** (`max-w-5xl` / `max-w-6xl`, clean typographic hierarchy, confident display scale) against **precision high-density workbench surfaces** (`max-w-[1400px]` studio shell, hairline dividers, `tabular-nums` data grids).
- **Restrained Visual Anchors**: Use 1 restrained dark Obsidian (`#09090B` / `bg-zinc-950`) feature or conversion band as a deliberate visual anchor rather than spraying blue gradients across every card.

## 2. Mandatory Pre-UI Layout Archetype Selection

Before writing or refactoring UI components, declare the product's **Design Spec & Layout Archetype**:

1. **`Studio / Workbench`** *(data, dev, CSV, SEO, compliance, and analyzer tools)*:
   - Full-width `max-w-[1400px]` workspace shell on `/` (`max-w-6xl` on subpages).
   - Crisp `52px` (`h-[52px]`) sticky header with `<=4` top-level links (`whitespace-nowrap shrink-0`) + `⌘K` command palette trigger.
   - Optional horizontal tool switcher rail for multi-tool suites.
   - Desktop 2-column **Split-Pane** (`lg:grid-cols-12`, e.g., `5/7` input-to-output) inside a unified bordered `StudioFrame`.
   - Sticky-header interactive **Data Grid** with integrated filter tabs, search input, and compact monospace `StudioStatusBar` (`tabular-nums`).
2. **`Editorial / Generator`** *(contracts, printables, worksheets, and creative generators)*:
   - Atmospheric, domain-adapted display + body typography pairing.
   - Split live-preview canvas with tactile paper/artifact framing and zero-friction print/export actions.
3. **`Directory / Portal`** *(games, calculators, and multi-item catalogs)*:
   - Tight, high-signal hero strip + instant filterable grid + fast-launch cards with consistent aspect-ratio cover artwork.

## 3. First-Class Multi-Runtime Image Generation Gate (MANDATORY)

Bespoke visual identity is a **core shipping requirement**, not an optional footnote. Generate all required assets BEFORE sandbox/production launch using the active runtime's image generator:
- **Antigravity (`agy`)**: invoke the `image-generator` subagent (Nano Banana).
- **Codex / Claude Code**: invoke `imagegen` MCP / CLI.
- **Required Deliverables** (processed via Node `sharp` into optimized WebP + PNG; mounted via `<ResponsivePicture>` with explicit `width`/`height` for zero CLS):
  1. **Square Brand Emblem**: `public/favicon-32x32.png`, `public/apple-touch-icon.png` (`180×180`), and crisp vector `public/favicon.svg`.
  2. **`1200×630` Social OG Graphic**: `public/og-image.png` + `public/og-image.webp` — replace `preview-placeholder.svg` completely in `index.html` and SEO metadata (**ZERO** `/preview-placeholder.svg` shipped).
  3. **1–2 Bespoke In-Page Visuals** matched to the archetype (e.g., atmospheric hero backdrop for `Editorial / Generator`, crisp architectural pipeline/ecosystem diagram graphic for B2B `Studio / Workbench`, bespoke cover art for `Directory / Portal`) — strictly art-directed to match the exact site canvas tone (`#FAFAFA` or `#09090B`), **zero gibberish text inside images**, **zero cheesy 3D stock cartoons**.

## 4. Anti-Demo / Anti-AI-Slop Hard Rules

- **FORBID** default blue/indigo radial-gradient top header glow (`radial-gradient(...)` hero haze).
- **FORBID** stacking 3+ generic rainbow pill badges above `<h1>`.
- **FORBID** stacking a giant `<textarea>` on top of 6 floating rounded KPI boxes when a Split-Pane Data Grid with inline filter tabs fits.
- **FORBID** cramming `>4` top-level nav links into `<header>` (guaranteed overlap/wrapping at `1024px` / `1280px`).
- **REQUIRE** domain-adapted typography pairing (e.g., `Plus Jakarta Sans` / `Inter` + `JetBrains Mono` + `tabular-nums`), neutral industrial surface hierarchy (`#FAFAFA` canvas, `#FFFFFF` panels, `#F4F4F5` chrome, `1px` `#E4E4E7` hairline borders, `#09090B` Obsidian primary CTA), and semantic status colors (`Emerald` / `Amber` / `Rose`) **ONLY** for real data states.
- **REQUIRE** **0ms Build-Time Isomorphic React SSR (Zero Raw-Text FOUC)**: pre-hydration HTML rendered via `web/src/entry-server.tsx` (`scripts/prerender.mjs`) into `<div id="root"><!--AISAAS_SSR_ROOT--></div>` and hydrated with `hydrateRoot` MUST match the live client component tree 1:1 with compiled Tailwind CSS linked in `<head>`, passing `visual.zero_js_fouc` with near-zero CLS (`<= 0.005`).
- **REQUIRE** **Explicit Solid Dark Variants & WCAG Contrast (`>= 3:1`)**: in Tailwind v4 projects whose `cn()` does not run `tailwind-merge`, NEVER override a light-surface `<Badge>` / `<Button>` with `bg-zinc-950 text-white` via `className` (CSS cascade order causes unreadable black-on-black badges). Always define and use an explicit `variant="solid"` and verify `visual.low_contrast` (`0` violations) across `/`, `/pricing`, `/account`, and `/billing`.

## 5. Mandatory Multimodal Visual Critique Gate

Numeric checks (CLS, overflow) alone do **not** catch header overlap, cramped rhythm, poor hierarchy, or demo smell. Before declaring QA passed:

1. Capture Playwright screenshots at **`1024px` (`1024×768`)**, **`1280px` (`1280×800`)**, and **`390px` (`390×844`)**:
   - `aisaaskit qa walkthrough --project <id> --serve --browser --all-pages --viewport 1280x800 --screenshots-dir .aisaas/screenshots --json`
   - `aisaaskit qa walkthrough --project <id> --serve --browser --all-pages --viewport 1024x768 --screenshots-dir .aisaas/screenshots-1024 --json`
   - `aisaaskit qa seo --project <id> --json`
   - `aisaaskit qa smoke --dir . --serve --all-pages --json`
   - `aisaaskit project verify --project <id> --json`
2. Open and visually inspect the actual saved PNGs via `read_file` across `1024px`, `1280px`, and `390px`.
3. Grade and fix any defect across: **header overlap/wrapping**, **element clipping**, **architectural spaciousness & hierarchy**, **above-the-fold tool density**, **bespoke visual asset integration**, and **demo/AI-slop smell**.

## Level 3 Reference (Read On Demand)
- Concrete Tailwind v4 token specs, Studio/Editorial/Directory blueprints, art-direction prompt templates for AGY (`image-generator`) & Codex (`imagegen`), Node `sharp` asset pipeline, and multimodal critique rubric: [references/layout-archetypes-and-anti-slop.md](./references/layout-archetypes-and-anti-slop.md).

## Redlines & Cross-Agent Contract
- Preserve all `@aisaaskit/kit` SEO/GEO invariants (`ResultSpacer`, `ResponsivePicture` with explicit `width`/`height`, single `<h1>`, zero login wall, native `<a href>`) and DOM contracts (`#workbench`, `#tool-form`, `#analysis-result`, `#nav-auth-*`, `data-plan-card`, `data-pricing-cta`).
- Inherit `verified_facts` / `completed_steps` from ticket memory; never claim visual QA passed without inspecting actual PNGs; never print plaintext secrets.
- When invoked by the autonomous daemon, conclude with strict JSON (`verdict`, `resolution`, `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, `evidence_refs[]`).
