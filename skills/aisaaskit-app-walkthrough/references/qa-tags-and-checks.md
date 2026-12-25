# QA Traffic Hygiene, Smoke Checks & Browser Evidence Checklist (Level 3 Reference)

Load this reference when running pre-deploy or post-deploy verification under `aisaaskit-app-walkthrough` across live or staging sites.

## 1. Mandatory QA Traffic Hygiene (Never Skip)
Opening live sites without a QA marker inflates real-visitor D1 counts and corrupts conversion metrics. Every smoke request, browser visit, or Playwright check MUST carry the site's marker and declare it in the final report:

| Site / Runtime | Required QA Marker | Analytics Effect |
|---|---|---|
| **AISaaS `tool-first` Sites (default)** | `?utm_source=qa` + header `X-AISaaS-QA: 1` | Auto-injected by `aisaaskit qa smoke` / `qa walkthrough`; sets `is_qa=1` in D1 |
| **AISaaS `game-portal` Sites** | `?utm_source=qa` + header `X-AISaaS-QA: 1` | Excluded from real-player D1 & Console funnels |
| **Adopted Legacy Sites** | `?utm_source=qa` or `/?internal=1` (first visit) | Filtered as QA or persists internal flag in `localStorage` |

## 2. Deterministic SSR & Technical SEO Smoke
- Standard CLI smoke (zero LLM cost, non-zero exit on critical failure):
  - `aisaaskit qa smoke --project <id> --env sandbox --all-pages --json`
  - `aisaaskit qa smoke --dir . --serve --all-pages --json`
- Must verify:
  - Apex `http://` -> `301`/`308` to `https://` + `Strict-Transport-Security` (HSTS).
  - HTTP `200` on all key landing/tool routes (and `/healthz` where applicable).
  - Self-referencing `<link rel="canonical">` (ignoring `?utm_source=qa`) and zero accidental `noindex` (`<meta name="robots">` / `X-Robots-Tag`).
  - `<title>` (`≤60` chars), `<meta name="description">` (`≤160` chars), `<meta name="viewport">`.
  - Raw HTML SSR visible word count (no JS execution) confirms Answer Capsules and key copy are crawlable, and `visual.zero_js_fouc` confirms isomorphic React SSR (`entry-server.tsx` + `hydrateRoot`) renders cleanly without unstyled raw-text flash.
  - Non-HTML discovery & verification assets (`/llms.txt`, `/robots.txt`, `/sitemap.xml`, `/google*.html`, `/BingSiteAuth.xml`, `/.well-known/mcp/server-card.json`) return HTTP `200`, declare `; charset=utf-8` (zero UTF-8 mojibake on `—`/`⇄`/`·`), and pass `/google*.html` verbatim without SPA HTML injection.
  - Capability parity: run `aisaaskit qa billing` (when `billing` is enabled) and `aisaaskit qa mcp` (when `mcp-server` is enabled), plus live custom-domain CSP check (`static.cloudflareinsights.com` beacon allowed on production apex).

## 3. Multi-Viewport Interactive & Multimodal Visual Browser QA
When UI, JS, routing, copy/CTA, or auth/checkout changed, verify at **Compact Desktop `1024×768`**, **Desktop `1280×800`** (or `1366×900`), and **Mobile `390×844`** starting from the QA-tagged URL:
1. **Layout & Console Hygiene**:
   - Zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`).
   - Zero uncaught `console.error` / `pageerror` exceptions and zero CSP violations.
   - Zero unexpected `4xx`/`5xx` on core endpoints; `[hidden]` CSS elements actually stay hidden.
   - No severe above-the-fold CLS; primary interactive tool remains immediately usable above the fold.
2. **Mandatory Multimodal PNG Critique (`aisaaskit-ui-craft`)**:
   - Open the captured `1024px`, `1280px`, and `390px` screenshot PNGs via `read_file` before declaring pass.
   - Verify zero header link overlap or unintended 2-line wrapping, zero element clipping, clean 3-level visual hierarchy, strong above-the-fold workbench density, and zero demo/AI-slop smell (no placeholder OG SVG, no blue hero glow, no stacked rainbow pill badges).
3. **End-to-End Core User Flow**:
   - Execute at least one real core interaction (e.g. sample scan, transcript extraction + Copy, solver board + Play Next game canvas load, or `--journey tests/business.mjs`) and confirm **zero blind login walls** on free public tools.
4. **Headless Chromium Telemetry Note**:
   - Default `HeadlessChrome` UA is filtered by bot rules; when explicitly auditing event payloads, set a standard Chrome UA and wrap `window.fetch` via `addInitScript` for `keepalive` beacons while keeping `?utm_source=qa`. On headless Linux CI hosts, pass `executablePath: '/usr/bin/chromium'` if Playwright's cached shell binary is missing.

## 4. Synchronous Fix-Retest-Rollback Loop
- Never end a run with an unverified or broken deploy.
- On P0/P1 failure: fix -> rebuild -> full test suite -> redeploy -> re-run smoke + browser checks until green.
- If a live regression cannot be fixed quickly in the same run: roll back immediately (`aisaaskit deploy rollback` or `wrangler rollback --config ...`), then re-run smoke to confirm recovery.
- Record in report: QA marker used, smoke summary, deployed commit SHA, new Worker Version ID, and previous `rollback_version` ID.
