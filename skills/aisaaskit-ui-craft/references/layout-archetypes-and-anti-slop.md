# Domain Aesthetic Profiles, Layout Archetypes, UX Craft & AI Imagery (Level 3 Reference)

Load this reference before drafting a pre-UI Design Brief, picking tokens/archetypes, implementing 4-state UX, or generating AI brand/OG imagery under `aisaaskit-ui-craft`. For the authoritative 8-Dim Visual + UX Scorecard, see [eight-dim-critique-rubric.md](./eight-dim-critique-rubric.md).

## 1. Five Domain Aesthetic Profiles (Stop Shipping Identical Clones)
Pick the 1 profile matching category leaders in the product's actual industry and set its tokens in `web/src/styles/globals.css`:

| Profile | Best Verticals | Canvas / Surface / Border | Ink & Accent | Typography | Radius & Rhythm |
|---|---|---|---|---|---|
| **1. `Precision B2B`** | DevTools, SEO, Compliance, Security, Analyzers | `#FAFAFA` / `#FFFFFF` / `#E4E4E7` (`#F4F4F5` chrome) | `#09090B` + Cobalt `#1D4ED8` or Emerald `#047857` | `Plus Jakarta Sans` + `JetBrains Mono` (`tabular-nums`) | `rounded-lg`, flat `1px`, max 1 Obsidian anchor band |
| **2. `Warm Editorial`** | Contracts, Education, Legal, Publishing, Planners | `#FAF7F2` / `#FFFFFF` / `#E7E1D6` | `#1C1917` + Terracotta `#B45309`, Pine `#166534`, or Burgundy `#881337` | `Newsreader`/`Fraunces` + `Plus Jakarta Sans` + mono | `py-16 sm:py-24`, tactile `rounded-xl` paper cards |
| **3. `Creative Studio`** | Media/Image/Video/Audio, Brand & Copy Canvases | `#F8F8F7` (or `#0E0F12` darkroom) | High-contrast neutral + Indigo `#4F46E5` or Vermilion `#DC2626` on primary CTA | `Space Grotesk`/`Sora` + `JetBrains Mono` | Preview stage `>=60%` viewport; calm minimal chrome |
| **4. `Data & Finance`** | ROI/Pricing Calculators, Ledgers, Ops/Risk | `#F7F9FB` / `#FFFFFF` / `#DCE3EC` | `#0F172A` + semantic Emerald/Amber/Crimson on deltas only | `Inter`/`IBM Plex Sans` + `JetBrains Mono` (`tabular-nums`) | 3–4 KPI strip (never 6 boxes), dense sortable tables |
| **5. `Consumer Utility`** | Habit/Challenge, Health, Travel, Game Portals | `#FFFFFF`/`#F8FAFC` / `#E2E8F0` | `#0F172A` + Teal `#0F766E`, Coral `#EA580C`, or Cobalt `#2563EB` | `DM Sans`/`Plus Jakarta Sans` + mono counters | `rounded-2xl`, light tactile shadow, 1 unmistakable CTA |

- **CSP Font Requirement**: When loading Google Fonts, allow `https://fonts.googleapis.com` (`style-src`) and `https://fonts.gstatic.com` (`font-src`) in both `DEFAULT_HTML_CSP` (`server/index.ts`) and `KIT_CHECKOUT_CSP` (`server/kit.ts`).
- **Mandatory 6-Line Pre-UI Design Brief**: Declare before coding: (1) Profile + Layout Archetype, (2) Target practitioner & brand mood, (3) Token lock (`--canvas`/`--surface`/`--border`/`--ink`/`--accent`/fonts/radius), (4) Above-the-fold interactive hero at `1280×800`/`1024×768`/`390×844`, (5) 2–3 realistic 1-click domain presets (never `"test"`/`"Lorem ipsum"`), (6) Primary deliverable & export format (verdict -> breakdown -> Copy/PDF/CSV/MD).

## 2. Architectural Spaciousness & Three Layout Archetypes
- **Spaciousness Spec**: Header `h-[52px]`; Studio `max-w-[1400px]`, narrative `max-w-5xl`/`max-w-6xl`; band rhythm `py-14 sm:py-20`; Hero `<h1>` `text-3xl sm:text-4xl lg:text-[42px] font-bold tracking-tight`; section `<h2>` `text-xl sm:text-2xl font-semibold`; micro labels `font-mono text-[11px] uppercase tracking-wider`; max 1 high-contrast anchor band per page.
- **Archetype A · `Studio / Workbench`** (`tool-first` default):
  - Override tokens in `globals.css`; use `cn()` (`twMerge`) and explicit variants (`<Badge variant="solid">`, `buttonClasses('outline', 'md')`).
  - **3-Stack SSR Split**: All stacks require zero-JS SSR first paint, `1024×768` `/billing` `CLS <= 0.05`, tri-viewport 8-dim PNG `>=4/5`, and unique `<title>`. React SPA additionally requires `web/src/entry-server.tsx` + `hydrateRoot` zero-FOUC and `<Link>` `document.title` sync (do not impose React `hydrateRoot` on Astro MPA or Tier-1 Adopted Workers).
  - **Header & Nav Dedup**: Hard cap `<=4` top-level nav links (`whitespace-nowrap shrink-0`) + `⌘K`. NEVER put both `Pricing` and `Billing` in `<nav>`: keep `Pricing` in `<nav>` and route `Billing` via `Upgrade Pro`, `Account Center -> Manage Billing`, Footer, and `⌘K`.
  - **Zero-CLS Flex Header, Pricing Parity & Mobile Tap Floor**: Pair dynamic badge headers (`/billing`) with `flex-col sm:flex-row` + `max-w-2xl` + `shrink-0` (prevents `>0.6` `1024×768` CLS); reserve uniform `h-7` (`mb-2 h-7 flex items-center`) on every 3-col pricing/billing card; use `variant="solid"` on dark pills; enforce `>= 36px × 36px` mobile tap targets (`min-h-[36px] min-w-[36px] px-2.5 sm:min-h-0 sm:min-w-0 sm:px-0`) on short links (`Sign In`, `Billing`, `About`, `Terms`).
  - **Primitives (`web/src/components/ui/`)**: `StudioFrame`/`StudioSplitBody` (`lg:grid-cols-12`, `5/7` split), sticky `DataGrid` (`tabular-nums`), `SegmentedTabs`, `ToastHost`, `CommandPalette`.
- **Archetype B · `Editorial / Generator`**: Display serif + crisp sans; controls rail (`lg:col-span-4/5`) beside tactile paper preview canvas (`lg:col-span-8/7`) with persistent above-the-fold Print/Export PDF CTA.
- **Archetype C · `Directory / Portal`**: Tight hero strip (`<=140px`) + category pills + search + uniform card grid (`<ResponsivePicture>` with explicit `width`/`height`).

## 3. Domain-Grade Interaction UX & Anti-Slop Rules
1. **3-Second Clarity & 1-Click Samples**: 2–3 named domain-realistic presets inside the input toolbar (zero registration required).
2. **Complete 4-State Feedback**: Purposeful `Empty` state -> named-step `Loading` + layout-stable skeleton -> input-preserving practitioner `Error` with fix action -> verdict-first `Deliverable` with Copy/Export + progressive disclosure (never raw JSON/Markdown dumps).
3. **Domain-Native Microcopy & Single Primary CTA**: Ban `"Submit"`/`"Output"`/`"Result"`/`"Enter text here"`; keep 1 solid primary CTA per workspace (ghost/outline for secondary controls).
4. **Mobile Workbench (`390×844`) & Keyboard**: Avoid 2,000px vertical tunnels (use `Input | Output` tabs or smooth-scroll to `#analysis-result` + `"Edit inputs"` chip); wire `⌘Enter`/`Ctrl+Enter`, `Escape`, `⌘K`, and `150–200ms ease-out` transitions (`prefers-reduced-motion`).
5. **Anti-Slop Bans**: Zero blue/indigo `radial-gradient` hero glow, zero 3–5 rainbow pills stacked above `<h1>`, zero full-width `<textarea>` over 6 floating KPI boxes, zero `/preview-placeholder.svg` or cheesy 3D stock cartoons.

## 4. Multi-Runtime AI Image Generation & Node `sharp` Pipeline
Deliver per site: (1) Square Brand Emblem (`favicon.svg`, `favicon-32x32.png`, `apple-touch-icon.png`), (2) `1200×630` Social OG (`og-image.png` + `.webp`, replacing `preview-placeholder.svg` 100%), (3) 1–2 art-directed `<ResponsivePicture>` visuals matching exact `<CANVAS_HEX>` with explicit `width`/`height` and **strictly ZERO text, ZERO pseudo-letters, ZERO 3D glossy cartoons**.

- **Antigravity (`agy` — `image-generator` subagent)**: The `image-generator` subagent writes `.jpg` files strictly into the conversation **artifact directory** (it has no shell/copy tools). Let it return the artifact `.jpg` paths, copy them into `assets-src/`, and optimize via bundled Node `sharp`:
  ```bash
  mkdir -p assets-src
  cp "<artifact-dir>/<brand-emblem>.jpg" assets-src/brand-icon.jpg
  cp "<artifact-dir>/<og-visual>.jpg" assets-src/og-raw.jpg
  cp "<artifact-dir>/<hero-visual>.jpg" assets-src/hero-raw.jpg
  aisaaskit project assets optimize --dir . --input assets-src --out public/images \
    --og assets-src/og-raw.jpg --favicon assets-src/brand-icon.jpg --json
  ```
- **Codex / Claude Code (`imagegen` MCP/CLI)**: Pass identical negative constraints (`no text, no gibberish letters, no cheesy 3D cartoons, exact canvas hex`), then run `aisaaskit project assets optimize --dir . --input assets-src --out public/images --json` (never Python `PIL`).
