# 8-Dimension Visual + UX Critique Scorecard & Blind Gate (Single Source of Truth)

Authoritative visual & UX review rubric shared by `aisaaskit-ui-craft`, `aisaaskit-project-walkthrough`, `aisaaskit-dev`, and `aisaaskit-loop-qa`.

## 1. Capture & Blind Review Protocol
1. Capture screenshots at **`1024×768`**, **`1280×800`**, and **`390×844`** (both initial landing state and post-interaction deliverable state via `--probe-4state`) into a sealed bundle (`--bundle-dir .aisaas/bundles/latest`).
2. Run 8-Dim scoring in a **clean zero-source-context blind reviewer** (never same-session author self-review). Open every PNG directly via `read_file` and anchor every dimension to a verified screenshot path/SHA-256 from `capture_manifest.json` plus concrete observed visual/copy evidence (`>= 12` chars).
3. **Hard Release Gate**: Every single dimension MUST score **`>= 4/5`**. Any single dimension `< 4/5` is an automatic **P1 UI/UX defect** — fix, rebuild, re-capture PNGs, and re-score before shipping.

## 2. 8-Dimension Scorecard (1–5)

| # | Dimension | 5/5 Benchmark (Commercial Leader) | Automatic Fail Trigger (`<= 3/5`, Blocks Release) |
|---|---|---|---|
| **1** | **Domain Taste & Brand Fit** | Palette, typography, radius, and mood look native to category leaders | Uncustomized B&W clone on a warm/consumer/creative vertical, or clashing amateur colors |
| **2** | **Header, Nav & Layout Geometry** | Single crisp `52px` row at `1024px`/`1280px`; consistent cross-route width; clean `390px` header; zero overlap | Nav wraps to 2 lines, touches logo/auth, shifts across routes, clips text, or duplicates `Pricing`+`Billing` |
| **3** | **Above-the-Fold Focus & CTA Gravity** | 3-second value clarity + 1 unmistakable primary CTA + interactive workspace above the fold at `1024px`/`1280px` | Bloated hero or verbose GEO text pushes primary tool below fold, or competing loud buttons |
| **4** | **Typographic Authority & Visual Hierarchy** | Clear 3-tier heading/body/mono contrast, `tabular-nums`, generous band rhythm (`py-14`/`py-20`) | Cramped identical card wall, flat grey-on-grey hierarchy, misaligned 3-col pricing card baselines (`h-7` missing) |
| **5** | **Domain Sample Realism & Microcopy** | Preloaded or 1-click authentic practitioner presets; natural industry labels, units, and verbs | Blank-box dead end, `"Lorem ipsum"`/`"test"`, or `"Submit"`/`"Output"`/`"Result"` wrapper copy |
| **6** | **Interactive Flow, States & Deliverable Craft** | Named loading state, input-preserving recoverable errors, verdict-first deliverable with Copy/Export & progressive disclosure | Frozen button, raw JSON/Markdown wall dump, lost input on error, or unstyled plain-text output |
| **7** | **Bespoke Visual Asset Craft** | Profile-matched brand emblem, `1200×630` OG, and in-page visuals blend into canvas with zero artifacts | `/preview-placeholder.svg` still referenced, gibberish AI text, boxed background mismatch, or cheesy 3D cartoons |
| **8** | **Responsive Ergonomics & Zero AI-Slop** | Usable `390×844` mobile workbench, `>= 36px` tap targets, zero horizontal overflow, zero radial hero glow or rainbow pill stacks | Endless stacked mobile tunnel, tiny `<36px` links, horizontal scroll, neon/radial glow, or stacked rainbow badges |

## 3. Hard-Gated CLI Receipt Validation (`--critique-receipt`)
Validate an independent reviewer's 8-Dim JSON receipt directly against the sealed `capture_manifest.json`:
```bash
aisaaskit project qa walkthrough --mode reeval --bundle-dir <dir> --critique-receipt <receipt.json> --author-agent-id <generator-id> --json
```
*(Pass `--author-session-id <session-id>` when isolating generator/reviewer sessions.)*
- **Fail Codes (Exit `7` `GATE_FAILED`)**: Author self-review or missing reviewer ID (`AUTHOR_SELF_REVIEW_FORBIDDEN`), any dimension `< 4/5` (`DIMENSION_SCORE_BELOW_THRESHOLD` -> `UI_CRAFT_BLIND_CRITIQUE_P1`), incomplete/unanchored evidence (`INCOMPLETE_DIMENSIONS`, `NUMERIC_SCORE_WITHOUT_EVIDENCE`, `BUNDLE_ID_MISMATCH`).
- **Pass Precedence**: Only when bundle integrity + deterministic checks pass AND all 8 independent dims score `>= 4/5` does `blind_critique_verified` flip to `true` (`human_visual_review_required: false`). Tampered/missing bundles stay `inconclusive`; `--critique-receipt` cannot pair with `--mode capture-only` (`INVALID_ARGS`).
