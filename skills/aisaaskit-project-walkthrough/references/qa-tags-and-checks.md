# QA Traffic Hygiene, Smoke Checks, Billing QA & Rollback (Level 3 Reference)

Load this reference during pre/post-deploy QA under `aisaaskit-project-walkthrough`. For the authoritative 8-Dim Visual + UX Scorecard & `--critique-receipt` rules, see [eight-dim-critique-rubric.md](../../aisaaskit-ui-craft/references/eight-dim-critique-rubric.md); for Host-2PC & `zsh` quoting, see [daemon-handoff-contract.md](../../aisaaskit-platform-evolve/references/daemon-handoff-contract.md).

## 1. Mandatory QA Traffic Hygiene & Paddle CORS Guard
Every smoke request, browser visit, or Playwright check MUST carry a QA marker (and declare it in the final report):
- **AISaaS `tool-first` / `game-portal` Sites**: `?utm_source=qa` + header `X-AISaaS-QA: 1` (sets `is_qa=1` in D1; does **not** waive real upstream LLM token billing).
- **Adopted Legacy Sites**: `?utm_source=qa` or `/?internal=1` (first visit persists internal flag in `localStorage`).
- **Playwright CORS Warning (`X-AISaaS-QA: 1`)**: NEVER pass `extraHTTPHeaders: { 'X-AISaaS-QA': '1' }` to `browser.newContext(...)` — it leaks to third-party iframes (`sandbox-buy.paddle.com` -> `sandbox-checkout-service.paddle.com`) and fails Paddle's CORS preflight. Always scope to `targetOrigin` via `context.route('**/*', ...)`:
  ```js
  await context.route('**/*', async (route) => {
    const req = route.request()
    if (new URL(req.url()).origin === targetOrigin) {
      await route.continue({ headers: { ...req.headers(), 'X-AISaaS-QA': '1' } })
      return
    }
    await route.continue()
  })
  ```

## 2. Deterministic SSR & Technical SEO Smoke
- `aisaaskit project qa smoke --project <id> --env sandbox --all-pages --json`
- `aisaaskit project qa smoke --dir . --serve --all-pages --json`
- Verify: `http://` -> `301`/`308` `https://` + HSTS; HTTP `200` on key routes; self-referencing `canonical` (ignoring `?utm_source=qa`); zero accidental `noindex`; unique `<title>` (`<=60`) & `<meta description>` (`<=160`); `; charset=utf-8` on `/llms*.txt`, `/robots.txt`, `/sitemap*.xml`, `/BingSiteAuth.xml`, `/.well-known/mcp/server-card.json`; verbatim `/google*.html`; prod CSP allowing `static.cloudflareinsights.com`.
- **3-Architecture SSR Split**: **All stacks** (React SPA, Astro MPA, Tier-1 Worker) require zero-JS SSR visible copy, `1024×768` `/billing` `CLS <= 0.05`, tri-viewport 8-dim PNG `>=4/5`, and unique `<title>`. **React SPA only**: verify `visual.zero_js_fouc` (`entry-server.tsx` + `hydrateRoot`) and `<Link>` `document.title` sync on `/billing` <-> `/account` and `/pricing` <-> `/`.
- Run capability parity: `aisaaskit project qa billing --mode sandbox --dir . --json` and `aisaaskit project qa mcp --url https://<host>/api/mcp --json`.

## 3. Tri-Viewport Interactive Browser QA & Sealed Bundles
Verify **`1024×768`**, **`1280×800`**, and **`390×844`** from the QA-tagged URL:
1. **Layout, Console & `/billing` CLS**: Zero horizontal overflow, zero `console.error`/`pageerror`/CSP errors, `[hidden]` stays hidden, and `/billing` at `1024×768` (unauthenticated & authenticated with dynamic plan badges) holds `CLS <= 0.05` (`flex-col sm:flex-row` + `max-w-2xl` + `shrink-0`).
2. **Blind 8-Dim Visual + UX Gate**: Open captured `1024px`/`1280px`/`390px` + post-run PNGs via `read_file` in a zero-context blind reviewer and score all 8 dims (`>=4/5`; see [eight-dim-critique-rubric.md](../../aisaaskit-ui-craft/references/eight-dim-critique-rubric.md) for rubric + `--critique-receipt` CLI validation).
3. **4-State Probe, Sealed Bundles & Prod Guard**: Run `--probe-4state` or `--journey tests/business.mjs` (zero free-tool login wall). Decouple capture (`--mode capture-only --bundle-dir <dir>`) from replay (`--mode reeval --bundle-dir <dir>`). On `--env production`, destructive/billing steps halt cleanly (`PROD_GUARD_STOPPED` -> `unverified`, kept in denominator) unless `--allow-prod-write` is passed.
4. **Paddle Sandbox Checkout, Google-OAuth & Lifetime Guard**:
   - **Google-OAuth-Only Sites**: Run `aisaaskit project qa billing --mode sandbox --dir . --json` first (deterministic Miniflare HMAC, grant, refund, `post_upgrade_quota_uplift`, `Lifetime-blocks-Pro-Monthly`). Log `O1/O3` if live Paddle overlay lacks `--auth-cookie`.
   - With an auth cookie: `aisaaskit project qa billing --dir . --paddle-sandbox --url https://<sandbox-host> --auth-cookie "<cookie>" --json`.
   - **Lifetime-Blocks-Pro-Monthly Guard**: Confirm users with active Lifetime see Pro Monthly disabled on `/pricing` & `/billing` and direct checkout API calls rejected (while `credits_pack` add-ons remain allowed).
   - **Paddle Test Mode Selector**: Click `button:has-text("Subscribe now"), button:has-text("Pay now")` — NEVER `button[type="submit"]` (which clicks PayPal in Paddle Test Mode).
5. **Headless Telemetry, `500ms`/`40px` Guard & Linux Chromium Env**:
   - Override default `HeadlessChrome` UA when auditing `/e` beacons via `addInitScript` while keeping `?utm_source=qa`; verify `createEngagementTracker` (`500ms`/`40px`) and `persistLandingAttribution()` (`is_sample: true`).
   - Respect `deploy.active_experiment_scope_guard` (pure backend `scope_safe: true` passes; frozen `target_page` edits require `--override-experiment-guard`).
   - On headless Linux/CI: `NODE_PATH="<path-to-node_modules>" PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/usr/bin/chromium" aisaaskit project qa walkthrough --project <id> --env sandbox --browser --all-pages --json`

## 4. Fix-Retest-Rollback Loop & Ticket Commands
- On P0/P1 failure: fix -> rebuild -> full test -> redeploy -> re-verify until green; if unfixable fast, roll back (`aisaaskit project deploy rollback --project <id> --env production --release <release_id> --yes --json`) and re-smoke. Always record QA marker, commit SHA, Worker Version ID, and `rollback_version`.
- Pass explicit `--env` on remote writes (`aisaaskit ops ticket update <ticket_id> --status done --env production --json`, `aisaaskit growth change log --project <id> --env production --category qa --summary "<change>" --json`, `aisaaskit growth indexnow --domain <domain> --env production --json`) and pass multi-line markdown via `--file` / `<<'EOF'`.
- **Ticket CLI**:
  - Local: `aisaaskit ops ticket create --type bug --title "<defect>" --priority P1 --symptoms <node_id> --env local --json` · `list` · `show` · `close <id> --reason fixed --env local --json`
  - Remote: `aisaaskit ops ticket create --project <id> --type bug --title "<defect>" --priority P1 --env sandbox --json` · `claim <id> --agent <agent_id> --ttl-seconds 300 --env sandbox --json` · `comment <id> --author <agent_id> --author-kind agent --body "<evidence>" --env sandbox --json` · `update <id> --status in_review --note "<evidence>" --env sandbox --json` · `handoff <id> --agent <agent_id> --from-role qa --to-role coder --summary "<facts>" --next-actions "<next>" --env sandbox --json`
