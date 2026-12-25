# Layout Archetypes, Art-Direction Prompt Templates & Visual Critique Rubric (Level 3 Reference)

Load this reference when drafting a pre-UI Design Spec, configuring spatial rhythm, generating bespoke AI brand/editorial imagery across AGY or Codex, or running the Multimodal Visual Critique Gate under `aisaaskit-ui-craft`.

## 1. Architectural Spaciousness & Visual Authority ("专业大气")

Design every page as an intentional composition of **breathing editorial space** and **precision operational density**:

| Layer | Spacing & Framing Spec | Visual Intent |
|---|---|---|
| **Global Shell** | Header `h-[52px]`; Studio route `max-w-[1400px]`, narrative/subpage container `max-w-5xl` / `max-w-6xl` | Full-bleed operational reach on the tool; calm readable measure (`65–75ch`) for prose and FAQ |
| **Narrative Band Rhythm** | `py-14 sm:py-20` (`mt-14 sm:mt-16` / `space-y-14 sm:space-y-16`) between major sections | Eliminates cramped box-pile feel; gives every section executive gravity |
| **Typographic Authority** | Hero `<h1>`: `text-3xl sm:text-4xl lg:text-[42px] font-bold tracking-tight`; section `<h2>`: `text-xl sm:text-2xl font-semibold tracking-tight`; micro labels: `font-mono text-[11px] uppercase tracking-wider text-zinc-500` | Immediate 3-tier hierarchy without neon colors or decorative pills |
| **Obsidian Visual Anchor** | At most 1 restrained dark band (`bg-zinc-950 text-white border border-zinc-900 rounded-xl`) per landing/pricing page for flagship capability or final conversion CTA | Grounds the light `#FAFAFA` canvas with deliberate contrast |

## 2. Archetype Blueprints & Concrete Tailwind Patterns

### Archetype A: `Studio / Workbench`
Best for: CSV/JSON/SEO/code/compliance analyzers, B2B diagnostic suites, SaaS utilities (`templates/tool-first` default).

- **Industrial Neutral Tokens (`globals.css`)**:
  - Canvas: `#FAFAFA` (`--canvas`) — flat neutral backdrop, zero hero radial glow.
  - Panel surface: `#FFFFFF` (`--surface`) with `1px solid #E4E4E7` hairline borders.
  - Chrome bars (header, table `<thead>`, toolbar, status bar): `#F4F4F5` (`--chrome`).
  - Primary ink & CTA: Obsidian `#09090B` (`bg-zinc-950 text-white hover:bg-zinc-800`).
  - Semantic status colors (**ONLY** for real data outcomes): Emerald (`pass`/`ready`), Amber (`warn`/`polish`), Rose (`fail`/`error`).
- **Typography Pairing**: `Plus Jakarta Sans` (or `Inter`) + `JetBrains Mono` + `tabular-nums` (CRITICAL: both `DEFAULT_HTML_CSP` in `server/index.ts` and `KIT_CHECKOUT_CSP` in `server/kit.ts` MUST allow `https://fonts.googleapis.com` in `style-src` and `https://fonts.gstatic.com` in `font-src` so Chromium reports zero CSP violations during `qa walkthrough --browser`).
- **Tailwind `cn` Utility Discipline**: `tool-first`'s lightweight `cn()` joins classes without `tailwind-merge`. Never override base display or color utilities via `className` (e.g. passing `hidden sm:inline-flex` into `buttonClasses(...)` which already emits `inline-flex`, or overriding `text-white` on `<Badge>`). Use dedicated component variants (`<Badge variant="solid">`) or outer responsive wrapper elements (`<span className="hidden sm:inline-flex">`).
- **Pre-Hydration SSR Paint Parity (Zero Raw-Text Flash / Zero CLS)**: Build-time React SSR HTML rendered by `web/src/entry-server.tsx` into `<div id="root"><!--AISAAS_SSR_ROOT--></div>` and hydrated via `hydrateRoot` MUST match the exact 52px header, hero scale, and 2-column split-pane workbench geometry — keeping 100% real crawlable SSR content visible while eliminating unstyled pre-hydration text flash and CLS spikes on page refresh.
- **Header Geometry (`h-[52px]`)**: Hard cap **`<= 4` top-level nav links** (`whitespace-nowrap shrink-0`), compact `⌘K` Command Palette button, zero wrapping/overlap at `1024px`/`1280px`.
- **Reusable Studio Primitives (`web/src/components/ui/`)**:
  - `split-pane.tsx`: `StudioFrame` -> `StudioTopBar` -> `StudioSplitBody` (`lg:grid-cols-12`, `SplitPaneLeft` `lg:col-span-5` + `SplitPaneRight` `lg:col-span-7`) -> `StudioStatusBar`.
  - `data-grid.tsx`: Sticky `<thead>` (`sticky top-0 z-10 bg-zinc-50/95`) + inline filter pill bar (`tabular-nums` counts) + search input + clean empty state.
  - `tabs.tsx`: `SegmentedTabs` (`role="tablist"`).
  - `toast.tsx`: `ToastHost` + `emitToast()`.
  - `command-palette.tsx`: `CommandPalette` (`⌘K` / `Ctrl+K`).

### Archetype B: `Editorial / Generator`
Best for: printable contracts, tracing sheets, certificates, brand/copy generators.

- **Typography**: Editorial display serif (`Newsreader` / `Instrument Serif` / `Fraunces`) paired with crisp sans (`Plus Jakarta Sans`) and monospace metadata.
- **Layout**: Spacious header with subtle bespoke atmospheric artwork + side-by-side controls rail (`lg:col-span-4/5`) and tactile paper preview canvas (`lg:col-span-8/7`) with persistent above-the-fold Print / Export PDF CTA.

### Archetype C: `Directory / Portal`
Best for: game portals, multi-tool hubs, curated catalogs.

- **Layout**: Tight hero strip (`<= 140px`) + immediate category filter pills + search + uniform aspect-ratio card grid (`grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`) using `<ResponsivePicture>` with explicit `width`/`height` and bespoke art-directed cover visuals.

## 3. Anti-Slop Before / After Matrix

| Anti-Pattern (FORBIDDEN) | Production Standard (REQUIRED) |
|---|---|
| Blue/indigo `radial-gradient` hero glow over white page | Flat `#FAFAFA` industrial canvas with `1px` `#E4E4E7` surface separation and optional single obsidian anchor band |
| 3–5 colorful rounded pills stacked above `<h1>` | Zero decorative pill stacks; lead with crisp `<h1>`, concise subtitle, and immediate interactive workspace |
| Giant full-width `<textarea>` stacked above 6 floating rounded KPI boxes | Desktop 2-column `SplitPane` (`lg:grid-cols-12`) pairing editor on the left with structured readout / sticky-header `DataGrid` + inline filter tabs on the right |
| 5+ top-level links crammed in `<header>` overlapping at `1024px`/`1280px` | Hard cap `<= 4` top-level links (`whitespace-nowrap shrink-0`); secondary links in `⌘K` palette, switcher rail, or footer |
| Shipping `/preview-placeholder.svg` or raw cheesy 3D stock cartoons | Bespoke AI-generated Brand Emblem + `1200×630` OG asset + 1–2 art-directed in-page visuals converted via Node `sharp` |

## 4. First-Class Multi-Runtime Image Generation & Node `sharp` Pipeline

### Required Deliverables Per Site
1. **Square Brand Emblem**: `public/favicon.svg` + `public/favicon-32x32.png` + `public/apple-touch-icon.png` (`180×180`).
2. **Social OG Card (`1200×630`)**: `public/og-image.png` + `public/og-image.webp` (wire both `og:image` and `twitter:image` in `index.html`, replacing `preview-placeholder.svg` 100%).
3. **1–2 Bespoke In-Page Visuals** mounted via `<ResponsivePicture>` with explicit `width`/`height` (zero CLS):
   - *Studio / Workbench*: Clean architectural pipeline/workflow diagram or geometric precision surface visual matching `#FAFAFA` or `#09090B`.
   - *Editorial / Generator*: Quiet, atmospheric tactile paper / studio desk backdrop or editorial spot illustration.
   - *Directory / Portal*: Art-directed cohesive cover cards or portal hero banner.

### Concrete Art-Direction Prompt Templates

#### Runtime 1: Antigravity (`agy` — invoke `image-generator` subagent / Nano Banana)
Pass a crisp, negative-constrained brief to `invoke_subagent(TypeName="image-generator", Role="Brand Visual Designer", Prompt=...)`:

- **Brand Emblem Prompt Template (1:1 square)**:
  > Minimalist geometric brand emblem for `<PRODUCT_NAME>`, a `<DOMAIN>` tool. Precision Swiss-industrial aesthetic: crisp obsidian `#09090B` geometric mark on clean off-white `#FAFAFA` background with a single restrained `<ACCENT_COLOR>` structural accent. Flat vector-like precision, balanced negative space, centered with generous padding, scalable to 32px favicon. Strictly NO text, NO letters, NO gradients, NO 3D glossy cartoons, NO drop shadows. Save to `/tmp/brand-emblem.png` (or `<repo>/assets-src/brand-emblem.png`).

- **Social OG Graphic Prompt Template (16:9 -> crop/resize to `1200×630` via `sharp`)**:
  > High-craft minimalist editorial product visual for `<PRODUCT_NAME>` (`<DOMAIN>`). Wide landscape composition on a matte `#09090B` obsidian (or `#FAFAFA` light gallery) canvas featuring abstract architectural grid lines, precision layered geometric cards/waveforms representing `<CORE_MECHANIC>`, crisp hairline strokes, subtle studio lighting, generous breathing room on the left third. Strictly NO text, NO gibberish letters, NO fake UI screenshots, NO stock 3D robots or neon glow. Save to `<repo>/assets-src/og-raw.png`.

- **In-Page Architectural / Editorial Visual Template (16:9 or 4:3)**:
  > Studio / Workbench: "Minimalist Swiss architectural pipeline illustration on exact `#FAFAFA` flat background depicting `<INPUT -> ENGINE -> VERIFIED OUTPUT>` using crisp hairline charcoal `#18181B` geometry, subtle zinc `#E4E4E7` planes, and a single emerald `#059669` verification node. Editorial technical publication aesthetic (Linear / Stripe press quality). Strictly ZERO text, ZERO pseudo-letters, ZERO 3D cartoons."
  > Editorial / Generator: "Calm overhead studio photograph / editorial artwork of crisp uncoated archival paper sheet on a warm stone `#F4F4F5` surface with subtle architectural sunlight shadows and a single matte black technical pen. High negative space, serene luxury stationery aesthetic. Strictly ZERO text or letters."

#### Runtime 2: Codex / Claude Code (`imagegen` MCP / CLI)
Invoke `imagegen` with identical negative constraints (`no text, no gibberish letters, no cheesy 3D cartoons, exact canvas tone match`):
```bash
# Example Codex/CLI generation + deterministic Node sharp conversion
# 1. Generate raw PNGs via imagegen MCP/CLI into ./assets-src/ (emblem-raw.png, og-raw.png, hero-raw.png)
# 2. Convert deterministically with Node sharp (NEVER Python PIL):
node -e "
import sharp from 'sharp';
await sharp('assets-src/emblem-raw.png').resize(32, 32).png().toFile('public/favicon-32x32.png');
await sharp('assets-src/emblem-raw.png').resize(180, 180).png().toFile('public/apple-touch-icon.png');
await sharp('assets-src/og-raw.png').resize(1200, 630, { fit: 'cover' }).png({ quality: 90 }).toFile('public/og-image.png');
await sharp('assets-src/og-raw.png').resize(1200, 630, { fit: 'cover' }).webp({ quality: 86 }).toFile('public/og-image.webp');
await sharp('assets-src/hero-raw.png').resize(1200, 675, { fit: 'cover' }).webp({ quality: 86 }).toFile('public/visual-architecture.webp');
"
```
Mount in-page visuals exclusively via `<ResponsivePicture src="/visual-architecture.webp" width={1200} height={675} alt="..." />` to preserve zero CLS.

## 5. Mandatory Multimodal Visual Critique Rubric

Capture screenshots at **`1024×768`**, **`1280×800`**, and **`390×844`**, then open every PNG directly with `read_file`:

| Gate Dimension | Pass Criteria | Automatic Fail Trigger |
|---|---|---|
| **1. Header Overlap & Wrapping** | Single crisp `52px` row at `1024px` & `1280px`; clean non-overlapping header at `390px` | Nav item wraps onto 2 lines, touches logo/auth controls, or overflows horizontally |
| **2. Element Clipping** | All buttons, inputs, table headers, and cards have complete text and clean padding | Truncated primary CTA labels, clipped modals/dropdowns, cut-off edges |
| **3. Architectural Spaciousness & Hierarchy** | Confident scale contrast between spacious narrative sections (`py-14`/`py-20`) and crisp high-density workbench; clean 3-tier hierarchy | Cramped wall of identical cards, competing blue buttons, flat grey-on-grey text |
| **4. Above-the-Fold Tool Density** | Primary interactive tool (input + action + output canvas) is immediately usable above the fold at `1024×768` and `1280×800` | Bloated hero pushes the actual tool below the fold |
| **5. Bespoke Visual Asset Craft** | Real brand emblem, `1200×630` OG asset, and art-directed in-page visuals blend seamlessly into canvas tone with zero gibberish text | `/preview-placeholder.svg` still referenced, gibberish AI text, mismatched background boxes, or cheesy 3D stock cartoons |
| **6. Demo / AI-Slop Smell** | Indistinguishable from a commercial Linear/Stripe/Vercel-caliber product | Blue hero glow, stacked rainbow pill badges, giant textarea over 6 floating KPI boxes |
