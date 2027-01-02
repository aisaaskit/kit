# QA Traffic Hygiene, Smoke Checks & Browser Evidence Checklist (Level 3 Reference)

Load this reference when running pre-deploy or post-deploy verification under `aisaaskit-project-walkthrough` across live or staging sites.

## 1. Mandatory QA Traffic Hygiene (Never Skip)
Opening live sites without a QA marker inflates real-visitor D1 counts and corrupts conversion metrics. Every smoke request, browser visit, or Playwright check MUST carry the site's marker and declare it in the final report:

| Site / Runtime | Required QA Marker | Analytics Effect |
|---|---|---|
| **AISaaS `tool-first` Sites (default)** | `?utm_source=qa` + header `X-AISaaS-QA: 1` | Auto-injected by `aisaaskit project qa smoke` / `project qa walkthrough`; sets `is_qa=1` in D1 |
| **AISaaS `game-portal` Sites** | `?utm_source=qa` + header `X-AISaaS-QA: 1` | Excluded from real-player D1 & Console funnels |
| **Adopted Legacy Sites** | `?utm_source=qa` or `/?internal=1` (first visit) | Filtered as QA or persists internal flag in `localStorage` |

> **LLM Cost Hygiene Note**: `X-AISaaS-QA: 1` isolates D1 visitor funnels (`is_qa=1`) but does **not** waive real upstream LLM token billing on AI/agent endpoints; account for QA/eval inference batches when auditing `growth economics` gross margin.

> **CORS Warning for Custom Playwright Scripts (`X-AISaaS-QA: 1`)**:
> Never pass `extraHTTPHeaders: { 'X-AISaaS-QA': '1' }` to `browser.newContext(...)`. Playwright sends `extraHTTPHeaders` to **every** origin, including third-party iframes (`sandbox-buy.paddle.com` -> `sandbox-checkout-service.paddle.com`), which triggers and fails Paddle's CORS preflight because `X-AISaaS-QA` is not an allowed cross-origin request header. Always scope `X-AISaaS-QA: 1` to the target origin via `context.route('**/*', ...)`:
> ```js
> await context.route('**/*', async (route) => {
>   const req = route.request()
>   if (new URL(req.url()).origin === targetOrigin) {
>     await route.continue({ headers: { ...req.headers(), 'X-AISaaS-QA': '1' } })
>     return
>   }
>   await route.continue()
> })
> ```

## 2. Deterministic SSR & Technical SEO Smoke
- Standard CLI smoke (zero LLM cost, non-zero exit on critical failure):
  - `aisaaskit project qa smoke --project <id> --env sandbox --all-pages --json`
  - `aisaaskit project qa smoke --dir . --serve --all-pages --json`
- Must verify:
  - Apex `http://` -> `301`/`308` to `https://` + `Strict-Transport-Security` (HSTS).
  - HTTP `200` on all key landing/tool routes (and `/healthz` where applicable).
  - Self-referencing `<link rel="canonical">` (ignoring `?utm_source=qa`) and zero accidental `noindex` (`<meta name="robots">` / `X-Robots-Tag`).
  - `<title>` (`≤60` chars, unique and accurate per route), `<meta name="description">` (`≤160` chars), `<meta name="viewport">`.
  - **Universal vs React-SPA-Only SSR/Hydration Split**:
    - **Universal Gates (React SPA / Astro MPA / Tier-1 Adopted Worker — all mandatory)**: Raw HTML zero-JS SSR visible content (Answer Capsules and key copy crawlable without JS), `1024×768` `/billing` & core route `CLS <= 0.05`, tri-viewport (`1280×800`, `1024×768`, `390×844`) 8-dim PNG Visual+UX score `>= 4/5`, and unique accurate `<title>` across routes.
    - **React SPA Template-Specific Gate**: `visual.zero_js_fouc` confirms isomorphic React SSR (`web/src/entry-server.tsx` + `hydrateRoot`) hydrates with zero unstyled raw-text flash (do **not** impose React `hydrateRoot` checks onto Astro MPA or native Tier-1 Adopted Worker sites).
  - Non-HTML discovery & verification assets (`/llms.txt`, `/robots.txt`, `/sitemap.xml`, `/google*.html`, `/BingSiteAuth.xml`, `/.well-known/mcp/server-card.json`) return HTTP `200`, declare `; charset=utf-8` (zero UTF-8 mojibake on `—`/`⇄`/`·`), and pass `/google*.html` verbatim without SPA HTML injection.
  - Capability parity: run `aisaaskit project qa billing --mode sandbox --dir . --json` (when `billing` is enabled) and `aisaaskit project qa mcp --url https://<host>/api/mcp --json` (when `mcp-server` is enabled), plus live custom-domain CSP check (`static.cloudflareinsights.com` beacon allowed on production apex).

## 3. Multi-Viewport Interactive & Multimodal Visual Browser QA
When UI, JS, routing, copy/CTA, or auth/checkout changed, verify at **Compact Desktop `1024×768`**, **Desktop `1280×800`** (or `1366×900`), and **Mobile `390×844`** starting from the QA-tagged URL:
1. **Layout & Console Hygiene**:
   - Zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`).
   - Zero uncaught `console.error` / `pageerror` exceptions and zero CSP violations.
   - Zero unexpected `4xx`/`5xx` on core endpoints; `[hidden]` CSS elements actually stay hidden.
   - No severe above-the-fold CLS; primary interactive tool remains immediately usable above the fold.
   - **`1024×768` `/billing` CLS Verification**: Explicitly test `/billing` at `1024×768` (both unauthenticated and authenticated states with dynamic plan/subscription status badges) and confirm `CLS <= 0.05` (guarding against the `>0.6` flex-wrap reflow when dynamic badges hydrate next to headings without `flex-col sm:flex-row` + `max-w-2xl` + `shrink-0`).
   - **React SPA `document.title` Updates Across `<Link>` Transitions**: On React SPA template sites, click client-side `<Link>` transitions (specifically `/billing` <-> `/account` and `/pricing` <-> `/`) and assert `document.title` updates dynamically to match the destination route (do **not** apply SPA client-router checks to Astro MPA or native Tier-1 Adopted Worker full-page navigations, which only require unique server-rendered `<title>` per route).
2. **Mandatory 8-Dimension Multimodal PNG & Product-UX Critique (`aisaaskit-ui-craft`)**:
   - Zero console/HTTP errors and green automated DOM checks do **not** equal a commercial-grade product. Open the captured `1024px`, `1280px`, and `390px` PNGs (both landing state and post-run deliverable state) directly via `read_file` and score all **8 dimensions (1–5)** from `aisaaskit-ui-craft`:
     1. **Domain Taste & Brand Fit**: Palette, typography, radius, and mood look native to the industry's category leaders (not an uncustomized B&W clone on a warm/consumer/creative vertical).
     2. **Header, Nav & Layout Geometry**: Single crisp `52px` header at `1024px`/`1280px`, consistent cross-route header width, clean `390px` header, zero overlap/clipping, zero duplicate `Pricing`+`Billing` in `<nav>`.
     3. **Above-the-Fold Focus & CTA Gravity**: A first-time visitor understands the value within 3 seconds, sees one unmistakable primary CTA, and can use the primary interactive tool above the fold without secondary controls competing visually.
     4. **Typographic Authority & Visual Hierarchy**: Crisp 3-tier scale contrast, `tabular-nums`, generous section breathing room, aligned 3-column pricing/billing card baselines (`h-7` badge slot).
     5. **Domain Sample Realism & Microcopy**: 1-click authentic practitioner sample presets work cleanly; authentic domain labels and CTAs (zero `"Submit"`, `"Output"`, `"Result"`, or `"Lorem ipsum"` wrapper copy).
     6. **Interactive Flow, States & Deliverable Craft**: Real domain progress feedback during runs, recoverable errors preserving input, and verdict-first deliverable output with Copy/Export & progressive disclosure (zero raw JSON/Markdown wall dump).
     7. **Bespoke Visual Asset Craft**: Real profile-matched brand emblem, `1200×630` OG asset, and art-directed in-page visuals (zero `/preview-placeholder.svg`, zero gibberish AI text, zero mismatched box backgrounds).
     8. **Responsive Ergonomics & Zero AI-Slop**: Usable `390×844` mobile workbench flow (not an endless stacked scroll tunnel), `>= 36px` mobile tap targets, zero blue radial hero glow or stacked rainbow pill badges.
   - **Hard Gate & Independent Blind Critique**: Record the 8 scores in the walkthrough report. Every dimension score MUST cite a verified screenshot path/SHA-256 from `capture_manifest.json` (`--bundle-dir`) plus concrete observed visual/copy evidence (`>= 12` chars); run 8-Dim scoring in a clean zero-source-context blind reviewer rather than same-session author self-review. **Any dimension `< 4/5` is a P1 UI/UX defect** — fix-on-sight (on authorized sites) or file a structured P1 ticket, rebuild, re-capture PNGs, and re-score before shipping.
   - **Hard-Gated CLI Receipt Validation (`--critique-receipt`, `--author-agent-id`, `--author-session-id`)**: Validate an independent reviewer's 8-Dim JSON receipt directly against the sealed `capture_manifest.json`:
     `aisaaskit project qa walkthrough --mode reeval --bundle-dir <dir> --critique-receipt <receipt.json> --author-agent-id <generator-id> --json`
     (pass `--author-session-id <session-id>` as well when isolating generator/reviewer sessions).
     - **Gate Semantics**: Exits `GATE_FAILED` (`WALKTHROUGH_BLIND_CRITIQUE_FAILED`) on author self-review or missing reviewer identity while author identity is enforced (`AUTHOR_SELF_REVIEW_FORBIDDEN`), on any dimension `< 4/5` (`DIMENSION_SCORE_BELOW_THRESHOLD` -> `UI_CRAFT_BLIND_CRITIQUE_P1`), or on incomplete/unanchored scores (`INCOMPLETE_DIMENSIONS`, `NUMERIC_SCORE_WITHOUT_EVIDENCE`, `BUNDLE_ID_MISMATCH`).
     - **Pass & Integrity Precedence**: When the bundle passes integrity and deterministic gates and all 8 independent dimensions score `>= 4/5`, `decision_scope.blind_critique_verified` flips to `true` and `decision_scope.human_visual_review_required` flips to `false`. A tampered or missing screenshot bundle remains `inconclusive` (`BUNDLE_INTEGRITY_UNVERIFIED`) and never accepts a critique receipt; `--critique-receipt` cannot be combined with `--mode capture-only` (`INVALID_ARGS`).
3. **End-to-End Core User Flow, 4-State Probe & Production Guard**:
   - Execute at least one real core interaction (`--probe-4state` for 1-click sample -> loading during-frames -> deliverable screenshot + template microcopy scan, or `--journey tests/business.mjs`) and confirm **zero blind login walls** on free public tools.
   - Sealed evidence bundles (`--mode capture-only --bundle-dir <dir>`) decouple browser capture from offline evaluation (`--mode reeval --bundle-dir <dir>`) for zero-browser single-variable replay.
   - On `--env production`, destructive/billing/outbound mutation steps stop safely before execution (`PROD_GUARD_STOPPED` -> `unverified`) unless `--allow-prod-write` is explicitly passed; `unverified` items stay in `pass_summary` denominator and never count as `passed`.
4. **Paddle Sandbox Checkout, Google-OAuth-Only Sites & Refund Verification**:
   - **Google-OAuth-Only Sites (Unattended First)**: When a site disables password signup/login outside `local` and uses pure Google OAuth, run `aisaaskit project qa billing --mode sandbox --dir . --json` first to verify webhook HMAC signatures, entitlement activation, refund clawback, `post_upgrade_quota_uplift`, and `Lifetime-blocks-Pro-Monthly` deterministically in local Miniflare. If live Paddle overlay browser QA requires a real Google OAuth session and no `--auth-cookie` is available, record the `O1/O3` human-auth boundary cleanly.
   - When an authenticated session cookie is available, run `aisaaskit project qa billing --dir . --paddle-sandbox --url https://<sandbox-host> --auth-cookie "<cookie>" --json` to validate live sandbox checkout session creation, `/billing` & `/account` post-grant state, and refund clawback end-to-end.
   - **Lifetime-Blocks-Pro-Monthly Double-Subscribe Guard**: When a site sells both a one-time Lifetime plan and a recurring Pro Monthly subscription, verify that an authenticated user holding an active Lifetime entitlement sees Pro Monthly disabled / guarded on `/pricing` & `/billing` and that direct checkout API calls for Pro Monthly are rejected (preventing accidental double-charging), while repeatable `credits_pack` add-ons remain purchasable if enabled.
   - When automating Paddle Test Mode checkout UI directly in Playwright, NEVER set global `extraHTTPHeaders` with `X-AISaaS-QA: 1` (use same-origin `context.route('**/*', ...)` above), and click `button:has-text("Subscribe now"), button:has-text("Pay now")` rather than `button[type="submit"]` (which matches the PayPal button in Paddle Test Mode).
5. **Headless Chromium Telemetry, 500ms/40px Engagement Guard & Scope-Aware Experiment Windows**:
   - Default `HeadlessChrome` UA is filtered by bot rules; when auditing event payloads, set a standard Chrome UA and wrap `window.fetch` via `addInitScript` for `keepalive` beacons while keeping `?utm_source=qa`.
   - Verify 1P engagement events enforce `500ms` dwell + `40px` scroll debounce (`createEngagementTracker`) and that demo/sample clicks carry `is_sample: true` / `sample_key` via `persistLandingAttribution()` so demo sessions (`2a`) never contaminate real activations (`2b`).
   - Respect Scope-Aware experiment windows (`deploy.active_experiment_scope_guard`): pure backend/infra/QA-safe deploys pass with `scope_safe: true`, whereas edits touching frozen experiment `target_page` routes must not deploy without explicit `--override-experiment-guard`.
   - On headless Linux/CI hosts without global Playwright or cached browser binaries, inject both `NODE_PATH` and `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`:
     `NODE_PATH="<path-to-node_modules>" PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/usr/bin/chromium" aisaaskit project qa walkthrough --project <id> --env sandbox --browser --all-pages --json`

## 4. Synchronous Fix-Retest-Rollback Loop
- Never end a run with an unverified or broken deploy.
- On P0/P1 failure: fix -> rebuild -> full test suite -> redeploy -> re-run smoke + browser checks until green.
- If a live regression cannot be fixed quickly in the same run: roll back immediately (`aisaaskit project deploy rollback --project <id> --env production --release <release_id> --yes --json` or `wrangler rollback --config ...`), then re-run smoke to confirm recovery.
- Record in report: QA marker used, smoke summary, deployed commit SHA, new Worker Version ID, and previous `rollback_version` ID.
- **Explicit `--env` & `zsh` Quoting Safety on Remote Writes**: Always pass `--env production` or `--env sandbox` when running remote write commands (`aisaaskit ops ticket update <ticket_id> --status done --env production --json`, `aisaaskit growth change log --project <id> --env production --category qa --summary "<change>" --json`, `aisaaskit growth indexnow --domain <domain> --env production --json`) to avoid `MISSING_REQUIRED_ENV`. When ticket descriptions, comments, or handoff notes include multi-line markdown or backticks, pass `--file` (on `ops ticket handoff` / `growth change log`) or a single-quoted heredoc (`<<'EOF'`) instead of double quotes so `zsh` never executes backticks. Coordinate growth/SEO follow-ups via canonical skills `aisaaskit-loop-growth`, `aisaaskit-seo-geo`, and `aisaaskit-project-walkthrough`.
- **Local & Remote Ticket Commands**:
  - Local offline: `aisaaskit ops ticket create --type bug --title "<defect>" --priority P1 --symptoms <node_id> --env local --json`, `aisaaskit ops ticket list --env local --json`, `aisaaskit ops ticket show <ticket_id> --env local --json`, `aisaaskit ops ticket close <ticket_id> --reason fixed --env local --json`
  - Remote cross-agent: `aisaaskit ops ticket create --project <id> --type bug --title "<defect>" --priority P1 --env sandbox --json`, `aisaaskit ops ticket claim <ticket_id> --agent <agent_id> --ttl-seconds 300 --env sandbox --json`, `aisaaskit ops ticket comment <ticket_id> --author <agent_id> --author-kind agent --body "<evidence>" --env sandbox --json`, `aisaaskit ops ticket update <ticket_id> --status in_review --note "<evidence>" --env sandbox --json`, `aisaaskit ops ticket handoff <ticket_id> --agent <agent_id> --from-role qa --to-role coder --summary "<facts>" --next-actions "<next>" --env sandbox --json`
