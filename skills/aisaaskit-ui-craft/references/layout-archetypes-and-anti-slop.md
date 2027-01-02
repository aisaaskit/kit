# Domain Aesthetic Profiles, Layout Archetypes, UX Craft & 8-Dim Critique Rubric (Level 3 Reference)

Load this reference before drafting a pre-UI Design Brief, choosing industry-authentic design tokens and layout archetypes, engineering domain-grade interaction UX, generating bespoke AI brand/editorial imagery across AGY or Codex, or running the 8-Dimension Visual + UX Critique Gate under `aisaaskit-ui-craft`.

## 1. Domain Aesthetic Profiles (Industry Taste Matrix — Stop Shipping Identical Clones)

Never default blindly to identical black-and-white styling across every vertical. Pick the **1 Domain Aesthetic Profile** that matches how category leaders in the product's actual industry look and feel, then customize its single domain accent and typography:

| Profile | Best Verticals | Canvas / Surface / Border | Primary Ink & Signature Accent | Typography Pairing | Material, Radius & Rhythm |
|---|---|---|---|---|---|
| **1. `Precision B2B`** | DevTools, SEO, Compliance, Security, API/Code/CSV Analyzers | `#FAFAFA` / `#FFFFFF` / `#E4E4E7` hairline (chrome `#F4F4F5`) | `#09090B` Obsidian + 1 crisp structural accent (Cobalt `#1D4ED8` or Emerald `#047857`) | `Plus Jakarta Sans` (or `Inter`) + `JetBrains Mono` (`tabular-nums`) | Sharp `rounded-lg` (`8px`), flat `1px` borders, zero decorative shadow, max 1 Obsidian `#09090B` anchor band |
| **2. `Warm Editorial`** | Contracts, Education, Agriculture/Seasonal Planners, Legal, Publishing, Journaling | `#FAF7F2` warm archival paper / `#FFFFFF` / `#E7E1D6` stone hairline | `#1C1917` Espresso ink + Terracotta `#B45309`, Botanical Pine `#166534`, or Deep Burgundy `#881337` | Display Serif (`Newsreader` / `Fraunces` / `Instrument Serif`) + `Plus Jakarta Sans` + mono metadata | Generous editorial breathing room (`py-16 sm:py-24`), tactile paper cards (`rounded-xl`), subtle warm elevation |
| **3. `Creative Studio`** | Media/Image/Video/Audio, Copy & Brand Generators, Interactive Canvases | `#F8F8F7` gallery neutral (or deliberate `#0E0F12` darkroom canvas when media/color fidelity benefits) / crisp stepped surfaces | High-contrast neutral ink + 1 restrained signature accent (Indigo `#4F46E5` or Vermilion `#DC2626`) strictly on primary CTA & active selection | Expressive grotesque (`Space Grotesk` / `Sora` / `Plus Jakarta Sans`) + `JetBrains Mono` | Preview stage commands `>= 60%` viewport area; calm minimal chrome that lets user creations be the hero |
| **4. `Data & Finance`** | Pricing/ROI Calculators, Unit Economics, Audit Ledgers, Ops/Risk Dashboards | `#F7F9FB` cool slate tint / `#FFFFFF` crisp sheets / `#DCE3EC` grid rules | `#0F172A` Deep Navy ink + semantic Emerald/Amber/Crimson **strictly** for numeric deltas & risk states | `Inter` (or `IBM Plex Sans`) + `JetBrains Mono` / `IBM Plex Mono` with universal `tabular-nums` | Executive 3–4 KPI strip (never 6 floating boxes), dense sortable/filterable tables, scannable alignment |
| **5. `Consumer Utility`** | Habit/Challenge Apps, Health/Fitness, Travel, Everyday Tools, Game Portals | `#FFFFFF` or `#F8FAFC` bright clean canvas / elevated soft surfaces / `#E2E8F0` borders | `#0F172A` crisp slate ink + confident domain-emotion accent (Teal `#0F766E`, Warm Coral `#EA580C`, or Cobalt `#2563EB` — never generic purple-blue AI gradient) | Friendly geometric sans (`DM Sans` / `Plus Jakarta Sans`) + mono for counters/codes | Approachable `rounded-2xl` surfaces, light tactile shadow, unmistakable single primary CTA, crisp instant feedback |

> **CSP Font Requirement**: Whenever using Google Fonts (`Plus Jakarta Sans`, `Newsreader`, `Fraunces`, `Space Grotesk`, `DM Sans`, `JetBrains Mono`), BOTH `DEFAULT_HTML_CSP` in `server/index.ts` and `KIT_CHECKOUT_CSP` in `server/kit.ts` MUST allow `https://fonts.googleapis.com` in `style-src` and `https://fonts.gstatic.com` in `font-src` so Chromium reports zero CSP violations during `project qa walkthrough --browser`.

### Mandatory Pre-UI Design Brief (Lock Before Writing Components)
Before coding page UI, declare this compact 6-line brief (in working notes or PR/design comment) and implement its exact tokens in `web/src/styles/globals.css`:
1. **Domain Aesthetic Profile + Layout Archetype**: e.g., `Warm Editorial` + `Editorial / Generator`.
2. **Target Practitioner & Brand Mood**: 1 sentence defining who uses this and what top commercial benchmark it should rival.
3. **Token Lock**: exact `--canvas`, `--surface`, `--border`, `--ink`, `--accent`, display/body/mono fonts, and radius scale.
4. **Above-the-Fold Hero Object**: the exact interactive artifact users see and touch within 3 seconds at `1280×800`, `1024×768`, and `390×844`.
5. **1-Click Realistic Domain Samples**: 2–3 authentic industry presets preloaded or triggerable in 1 click (never `"test"`, `"sample text"`, or `"Lorem ipsum"`).
6. **Primary Deliverable & Export Format**: exact output card structure (executive verdict -> structured breakdown -> Copy / Export PDF / CSV / Markdown).

## 2. Architectural Spaciousness & Visual Authority ("专业大气")

Design every page as an intentional composition of **breathing editorial space** and **precision operational density**:

| Layer | Spacing & Framing Spec | Visual Intent |
|---|---|---|
| **Global Shell** | Header `h-[52px]`; Studio route `max-w-[1400px]`, narrative/subpage container `max-w-5xl` / `max-w-6xl` (`max-w-[1280px]` unified header/content parity) | Full-bleed operational reach on the tool; calm readable measure (`65–75ch`) for prose and FAQ |
| **Narrative Band Rhythm** | `py-14 sm:py-20` (`mt-14 sm:mt-16` / `space-y-14 sm:space-y-16`) between major sections | Eliminates cramped box-pile feel; gives every section executive gravity |
| **Typographic Authority** | Hero `<h1>`: `text-3xl sm:text-4xl lg:text-[42px] font-bold tracking-tight`; section `<h2>`: `text-xl sm:text-2xl font-semibold tracking-tight`; micro labels: `font-mono text-[11px] uppercase tracking-wider` | Immediate 3-tier hierarchy without neon colors or decorative pills |
| **Contrast Anchor Band** | At most 1 restrained high-contrast anchor band (matching profile's deep ink surface) per landing/pricing page for flagship capability or final conversion CTA | Grounds the page canvas with deliberate visual rhythm |

## 3. Archetype Blueprints & Concrete Tailwind Patterns

### Archetype A: `Studio / Workbench`
Best for: CSV/JSON/SEO/code/compliance analyzers, B2B diagnostic suites, SaaS utilities (`templates/tool-first` default).

- **Token & Utility Discipline**: Override CSS custom properties (`--canvas`, `--surface`, `--chrome`, `--border`, `--ink`, `--accent`) in `globals.css` to match the chosen Domain Aesthetic Profile rather than leaving defaults untouched. `tool-first`'s `cn()` uses `tailwind-merge` (`twMerge`) to deduplicate conflicting Tailwind utilities cleanly; prefer dedicated component variants (`<Badge variant="solid">`, `buttonClasses('outline', 'md')`) for semantic intent and use `className` for contextual layout tweaks (`w-full`, `min-h-[36px] sm:min-h-0`).
- **3-Architecture SSR & Hydration Split (React SPA vs Astro MPA vs Tier-1 Adopted Worker)**:
  - **Universal Across All 3 Architectures**: Zero-JS SSR crawlable first paint, `1024×768` `/billing` & core route `CLS <= 0.05`, tri-viewport (`1280×800`, `1024×768`, `390×844`) 8-dim PNG Visual+UX score `>= 4/5`, and unique accurate `<title>` across routes.
  - **React SPA (`templates/tool-first`) Specific**: Build-time React SSR HTML rendered by `web/src/entry-server.tsx` into `<div id="root"><!--AISAAS_SSR_ROOT--></div>` and hydrated via `hydrateRoot` MUST match the exact 52px header, hero scale, and 2-column split-pane workbench geometry (zero unstyled pre-hydration text flash), and client-side `<Link>` transitions MUST update `document.title` dynamically. Do **not** force React `hydrateRoot` or SPA router checks onto Astro MPA or native Tier-1 Adopted Worker sites.
- **Header Geometry (`h-[52px]`) & Top-Nav `Pricing` vs `Billing` Deduplication**: Hard cap **`<= 4` top-level nav links** (`whitespace-nowrap shrink-0`), compact `⌘K` Command Palette button, zero wrapping/overlap at `1024px`/`1280px`. **NEVER put both `Pricing` and `Billing` in primary `<nav>`**: keep `Pricing` in top `<nav>`, and route `Billing` through `Upgrade Pro`, `Account Center -> Manage Billing`, Footer, and `⌘K`.
- **Zero-CLS Flex Header, Pricing Card Baseline Parity & Mobile Tap Targets**:
  - **Dynamic Badge Header Reflow Guard (`1024×768` CLS)**: Page headers paired with async/dynamic status badges (such as `/billing` plan/subscription pills) MUST use `flex-col sm:flex-row` + `max-w-2xl` on the heading block + `shrink-0` on the status badge container so late-hydrating badges never push or wrap the title (`1024×768` CLS spikes `>0.6` without this guard).
  - **3-Column Pricing / Billing Card Baseline Parity**: Reserve a uniform `h-7` badge slot (`mb-2 h-7 flex items-center`) on **every** card in 3-column pricing and billing grids (even cards without a "Popular" or "Current Plan" pill) so headings, prices, feature lists, and CTA buttons align cleanly across columns.
  - **Dark Pill Contrast (`variant="solid"`)**: Always use explicit `variant="solid"` on dark pills/badges (e.g., active plan or dark highlights) instead of ad-hoc dark background overrides over default light badge classes.
  - **Mobile Tap-Target Floor (`>= 36px × 36px`)**: Short header and footer links (`Sign In`, `Billing`, `About`, `Terms`) MUST enforce `>= 36px × 36px` touch hitboxes on mobile (`inline-flex items-center justify-center min-h-[36px] min-w-[36px] px-2.5 sm:min-h-0 sm:min-w-0 sm:px-0`) so mobile accessibility audits pass without crowding desktop spacing.
- **Reusable Studio Primitives (`web/src/components/ui/`)**:
  - `split-pane.tsx`: `StudioFrame` -> `StudioTopBar` -> `StudioSplitBody` (`lg:grid-cols-12`, `SplitPaneLeft` `lg:col-span-5` + `SplitPaneRight` `lg:col-span-7`) -> `StudioStatusBar`.
  - `data-grid.tsx`: Sticky `<thead>` (`sticky top-0 z-10`) + inline filter pill bar (`tabular-nums` counts) + search input + clean empty state.
  - `tabs.tsx`: `SegmentedTabs` (`role="tablist"`).
  - `toast.tsx`: `ToastHost` + `emitToast()`.
  - `command-palette.tsx`: `CommandPalette` (`⌘K` / `Ctrl+K`).

### Archetype B: `Editorial / Generator`
Best for: printable contracts, tracing sheets, certificates, seasonal calendars, brand/copy generators.

- **Typography**: Editorial display serif (`Newsreader` / `Instrument Serif` / `Fraunces`) paired with crisp sans (`Plus Jakarta Sans`) and monospace metadata.
- **Layout**: Spacious header with subtle bespoke atmospheric artwork + side-by-side controls rail (`lg:col-span-4/5`) and tactile paper preview canvas (`lg:col-span-8/7`) with persistent above-the-fold Print / Export PDF CTA.

### Archetype C: `Directory / Portal`
Best for: game portals, multi-tool hubs, curated catalogs.

- **Layout**: Tight hero strip (`<= 140px`) + immediate category filter pills + search + uniform aspect-ratio card grid (`grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`) using `<ResponsivePicture>` with explicit `width`/`height` and bespoke art-directed cover visuals.

## 4. Domain-Grade Interaction & State UX Standards (No "Form Wrapper" Smell)

Visual layout alone does not make a product feel professional. Every interactive product MUST meet all 6 UX standards:

1. **3-Second Clarity & 1-Click Realistic Trial**:
   - First-time visitors must understand the exact value and be able to see real output in **1 click** without registering or typing from scratch.
   - Ship 2–3 named **domain-realistic sample presets** (e.g., `"SaaS MSA Redline"`, `"Zone 6B Spring Frost Plan"`, `"E-commerce Checkout Funnel"`) directly inside the input toolbar — never generic `"Sample 1"` or `"Lorem ipsum"`.
2. **Complete 4-State Interactive Feedback**:
   - **Empty**: Purposeful starter state showing what the deliverable looks like + 1-click sample buttons (never an empty white box saying `"No results yet"`).
   - **Loading / Streaming**: Named domain steps (`"Checking 18 schema rules..."`, `"Calculating seasonal frost dates..."`) + layout-stable skeleton matching final result geometry (zero jump, zero frozen UI); allow canceling long runs.
   - **Recoverable Error**: Preserve user input; explain what went wrong in practitioner language + offer an immediate fix button (`"Retry"`, `"Load valid example"`, `"Highlight invalid line"`). Never show raw stack traces or generic `"Something went wrong"`.
   - **Deliverable Result**: **Verdict-first progressive disclosure** — surface the top decision/score/recommendation card first, place a crisp action bar (`Copy`, `Download PDF/CSV/MD`, `Reset`) right beside it, and organize detailed evidence into `SegmentedTabs`, collapsible rows, or sticky `DataGrid`. Never dump raw JSON or unstyled Markdown walls.
3. **Domain-Native Microcopy**:
   - Ban generic template strings (`"Submit"`, `"Input"`, `"Output"`, `"Result"`, `"Enter text here"`).
   - Use authentic practitioner labels, units, and action verbs (`"Audit Contract Risk"`, `"Export Print-Ready Sheet"`, `"Compare Unit Economics"`).
4. **Visual Hierarchy & Primary CTA Dominance**:
   - Exactly **one** unmistakable primary solid CTA per active workspace/section; secondary controls (`Load Sample`, `Clear`, `Settings`) use ghost/outline styling so nothing competes visually with the primary action.
5. **Mobile Workbench Ergonomics (`390×844`)**:
   - Do NOT let complex desktop split-panes blindly stack into a 2,000px vertical tunnel where running an action happens off-screen.
   - On `< lg` viewports, either provide a clean `Input | Output` segmented switcher, auto-scroll smoothly to `#analysis-result` with a visible `"Edit inputs"` jump chip on completion, or collapse advanced options into an expandable disclosure so the primary input + CTA remain above the fold.
6. **Keyboard Fluency & Restrained Motion**:
   - Support `⌘Enter` / `Ctrl+Enter` to trigger the primary workbench action, `Escape` to close drawers/modals, and `⌘K` for command navigation.
   - Keep transitions crisp and functional (`150–200ms ease-out`, respecting `prefers-reduced-motion: reduce`); avoid bouncy/gimmicky entrance animations that delay interaction.

## 5. Anti-Slop Before / After Matrix

| Anti-Pattern (FORBIDDEN) | Production Standard (REQUIRED) |
|---|---|
| Cloning identical default `#FAFAFA`/`#09090B` styling onto warm editorial, consumer, or creative products | Select 1 of 5 **Domain Aesthetic Profiles** matching industry taste + lock a 6-line Design Brief before coding |
| Generic blank `<textarea>` + `"Submit"` button + raw JSON/Markdown output dump | 1-click realistic domain presets + domain-native CTA + verdict-first deliverable card with Copy/Export & progressive disclosure |
| Blue/indigo `radial-gradient` hero glow over white page | Profile-authentic flat/editorial canvas with crisp `1px` surface separation and at most 1 restrained contrast anchor band |
| 3–5 colorful rounded pills stacked above `<h1>` | Zero decorative pill stacks; lead with crisp `<h1>`, concise subtitle, and immediate interactive workspace |
| Giant full-width `<textarea>` stacked above 6 floating rounded KPI boxes | Desktop 2-column `SplitPane` (`lg:grid-cols-12`) pairing editor on the left with structured readout / sticky-header `DataGrid` + inline filter tabs on the right |
| 5+ top-level links or duplicate `Pricing` + `Billing` crammed in `<header>` overlapping at `1024px`/`1280px` | Hard cap `<= 4` top-level links (`whitespace-nowrap shrink-0`), keep only `Pricing` in `<nav>` (route `Billing` via `Upgrade Pro`, `Account Center -> Manage Billing`, Footer, and `⌘K`) |
| Unbounded flex header + missing `h-7` slots on 3-col pricing/billing cards + tiny `<36px` mobile footer links | `flex-col sm:flex-row` + `max-w-2xl` + `shrink-0` dynamic badge headers (zero `1024×768` CLS), uniform `h-7` badge slots across 3-col cards, `variant="solid"` on dark pills, `>= 36px × 36px` mobile tap targets (`Sign In`, `Billing`, `About`, `Terms`) |
| Shipping `/preview-placeholder.svg` or raw cheesy 3D stock cartoons | Bespoke profile-matched AI Brand Emblem + `1200×630` OG asset + 1–2 art-directed in-page visuals converted via Node `sharp` |

## 6. First-Class Multi-Runtime Image Generation & Node `sharp` Pipeline

### Required Deliverables Per Site
1. **Square Brand Emblem**: `public/favicon.svg` + `public/favicon-32x32.png` + `public/apple-touch-icon.png` (`180×180`).
2. **Social OG Card (`1200×630`)**: `public/og-image.png` + `public/og-image.webp` (wire both `og:image` and `twitter:image` in `index.html`, replacing `preview-placeholder.svg` 100%).
3. **1–2 Bespoke In-Page Visuals** mounted via `<ResponsivePicture>` with explicit `width`/`height` (zero CLS), art-directed to match the chosen **Domain Aesthetic Profile's** exact canvas tone, palette, and lighting mood:
   - *Precision B2B / Data & Finance*: Clean architectural pipeline/workflow diagram or geometric precision surface visual matching canvas tone.
   - *Warm Editorial*: Quiet, atmospheric tactile archival paper, botanical/studio desk composition, or editorial spot illustration.
   - *Creative Studio / Consumer Utility*: Cohesive art-directed product metaphor, studio photography, or portal cover cards.

### Concrete Art-Direction Prompt Templates

#### Runtime 1: Antigravity (`agy` — invoke `image-generator` subagent / image generation tool)
Pass a crisp, negative-constrained brief to `invoke_subagent(TypeName="image-generator", Role="Brand Visual Designer", Prompt=...)`.

> **Important AGY Subagent Constraint**: The Antigravity `image-generator` subagent only writes `.jpg` files into the conversation artifact directory and has **no** shell or file-copy tools. Do **not** instruct it to save directly to `<repo>/assets-src/*.png` or `/tmp/...`. Instead, let it reply with the saved artifact `.jpg` paths, copy those files into `<repo>/assets-src/`, and run `aisaaskit project assets optimize` to convert them into `public/og-image.png` + `.webp`, PNG favicons, and WebP in-page visuals.

- **Brand Emblem Prompt Template (1:1 square)**:
  > Minimalist geometric brand emblem for `<PRODUCT_NAME>`, a `<DOMAIN>` product in `<AESTHETIC_PROFILE>` style. Crisp `<PRIMARY_INK>` mark on clean `<CANVAS_HEX>` background with a single restrained `<ACCENT_HEX>` structural accent. Flat vector-like precision, balanced negative space, centered with generous padding, legible down to 32px favicon. Strictly NO text, NO letters, NO gradients, NO 3D glossy cartoons, NO drop shadows.

- **Social OG Graphic Prompt Template (16:9 -> crop/resize to `1200×630` via `aisaaskit project assets optimize`)**:
  > High-craft editorial product visual for `<PRODUCT_NAME>` (`<DOMAIN>`), styled for `<AESTHETIC_PROFILE>`. Wide landscape composition on a matte `<CANVAS_OR_ANCHOR_HEX>` surface featuring refined architectural/tactile composition representing `<CORE_MECHANIC>`, restrained `<ACCENT_HEX>` focal cue, subtle natural/studio lighting, generous breathing room on the left third. Strictly NO text, NO gibberish letters, NO fake UI screenshots, NO stock 3D robots or neon glow.

- **In-Page Visual Template (16:9 or 4:3)**:
  > Match the exact `<CANVAS_HEX>` background so the visual sits seamlessly on the page with zero boxed edges. Specify concrete material/lighting matching the Domain Aesthetic Profile (Swiss hairline vector for `Precision B2B`, sunlit tactile paper/desk craft for `Warm Editorial`, clean gallery object for `Creative Studio`, crisp analytical geometry for `Data & Finance`, warm daylight editorial craft for `Consumer Utility`). Strictly ZERO text, ZERO pseudo-letters, ZERO cheesy 3D cartoons.

- **Post-Generation Copy & Optimize Pipeline (AGY)**:
  ```bash
  # 1. Copy the .jpg files returned by image-generator from the conversation artifact dir into assets-src/
  mkdir -p assets-src
  cp "<artifact-dir>/<brand-emblem>.jpg" assets-src/brand-icon.jpg
  cp "<artifact-dir>/<og-visual>.jpg" assets-src/og-raw.jpg
  cp "<artifact-dir>/<hero-visual>.jpg" assets-src/hero-raw.jpg

  # 2. Generate public/og-image.png + public/og-image.webp, PNG favicons (16/32/180), and WebP visuals via bundled sharp
  aisaaskit project assets optimize --dir . --input assets-src --out public/images \
    --og assets-src/og-raw.jpg --favicon assets-src/brand-icon.jpg --json
  ```

#### Runtime 2: Codex / Claude Code (`imagegen` MCP / CLI)
Invoke `imagegen` with identical negative constraints (`no text, no gibberish letters, no cheesy 3D cartoons, exact canvas tone match`), then convert deterministically via `aisaaskit project assets optimize --dir . --input assets-src --out public/images --json` or Node `sharp` (NEVER Python PIL). Mount in-page visuals exclusively via `<ResponsivePicture src="/images/..." width={1200} height={675} alt="..." />` to preserve zero CLS.

## 7. Mandatory 8-Dimension Visual + UX Critique Scorecard (Hard Gate: Every Dim `>= 4/5`)

Capture screenshots at **`1024×768`**, **`1280×800`**, and **`390×844`** (both initial landing state and post-interaction result state), open every PNG directly with `read_file`, and score each dimension **1–5** before declaring pass:

| # | Dimension | 5/5 Benchmark (Commercial Leader) | Automatic Fail Trigger (`<= 3/5`, Blocks Release) |
|---|---|---|---|
| **1** | **Domain Taste & Brand Fit** | Palette, typography, radius, and mood look unmistakably native to the product's industry leaders | Generic uncustomized B&W template clone on a warm/consumer/creative domain, or clashing amateur colors |
| **2** | **Header, Nav & Layout Geometry** | Single crisp `52px` row at `1024px` & `1280px`; consistent cross-route header width; clean `390px` header; zero clipping/overlap | Nav item wraps onto 2 lines, touches logo/auth, shifts across routes, clips text, or duplicates `Pricing`+`Billing` |
| **3** | **Above-the-Fold Focus & CTA Gravity** | 3-second value comprehension + unmistakable single primary CTA + interactive workspace visible above the fold at `1024px` & `1280px` | Bloated hero or GEO text pushes primary tool below fold, or multiple loud buttons compete for attention |
| **4** | **Typographic Authority & Visual Hierarchy** | Clear 3-tier heading/body/mono contrast, `tabular-nums`, generous section breathing rhythm (`py-14`/`py-20`), calm scan path | Cramped wall of identical cards, flat grey-on-grey hierarchy, broken 3-col card baseline alignment |
| **5** | **Domain Sample Realism & Microcopy** | Preloaded or 1-click authentic practitioner presets; natural industry labels, units, and action verbs | Blank-box dead end, `"Lorem ipsum"`/`"test"` dummy text, or `"Submit"`/`"Output"`/`"Result"` wrapper copy |
| **6** | **Interactive Flow, States & Deliverable Craft** | Named loading/progress state, input-preserving recoverable errors, verdict-first deliverable with Copy/Export & progressive disclosure | Frozen button, raw JSON/Markdown wall dump, lost input on error, or unstyled plain-text output |
| **7** | **Bespoke Visual Asset Craft** | Profile-matched brand emblem, `1200×630` OG, and in-page visuals blend seamlessly into canvas with zero artifacts | `/preview-placeholder.svg` still referenced, gibberish AI text, mismatched box background, or cheesy 3D stock cartoons |
| **8** | **Responsive Ergonomics & Zero AI-Slop** | Usable `390×844` mobile workbench flow, `>= 36px` tap targets, zero horizontal overflow, zero blue radial hero glow or rainbow pill stacks | Unusable endless mobile scroll tunnel, tiny `<36px` links, horizontal scroll, neon/radial AI glow, or stacked rainbow badges |

**Verdict Rule**: Record the 8-row score table (e.g., `Domain Taste: 5/5, Geometry: 5/5, ...`) in the walkthrough report. **Any single dimension `< 4/5` = P1 UI/UX defect** — fix, rebuild, re-capture PNGs, and re-score before shipping.
