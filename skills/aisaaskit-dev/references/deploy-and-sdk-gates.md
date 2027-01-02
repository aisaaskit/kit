# Dual-Line SDK Governance, UI Polish & Deploy Gates (Level 3 Reference)

Load this reference during `aisaaskit-dev` capability wiring, SDK version upgrades, visual asset polish, environment provisioning, or release execution.

## 1. Auth Preflight & Repo Linking
- Run `aisaaskit whoami --env <env> --json` (`production` / `sandbox`) before remote Control Plane calls; purely local steps (`--env local`, `--dir`) may skip.
- Never report `AUTH_REQUIRED` / `AUTH_REQUIRED_LOCAL_ONLY` fallback output as live Control Plane state.
- Link fleet repos once: `aisaaskit project link --scan ~/repos --json`; check linkage/SDK/freeze status: `aisaaskit project list --env production --json`.
- Cloudflare commands (`project deploy push`, `project env set --remote`, `project deploy releases --remote`) use Wrangler auth, separate from `aisaaskit login`.
- **Tier-1 Non-Invasive Adoption SOP (`0.3.32+`)**:
  - Preview and apply without touching existing `worker/*.js` or billing runtimes: `aisaaskit project adopt --dir <path> --project <id> --tier1 --dry-run --json` -> `aisaaskit project adopt --dir <path> --project <id> --tier1 --json`. This scaffolds `aisaas.config.ts`, `.aisaas/profile.yaml`, `aisaas.lock` (`adoption_tier: tier1`), and `@aisaaskit/core`+`@aisaaskit/kit` deps, and inspects Wrangler `[assets].directory` for `llms.txt`/`robots.txt`/`sitemap.xml`.
  - **Worktree `--project` Rule**: Always pass explicit `--project <id>` when running `project adopt --tier1` inside a git worktree so the worktree directory basename never overrides `projectId`/`name`.
  - **Raw ESM / Miniflare `telemetry-lite` Guard**: When a legacy repo runs raw `worker/*.js` tests directly in Miniflare (which cannot resolve bare npm specifiers like `@aisaaskit/kit`), keep `worker/*.js` untouched under `--tier1` and emit telemetry via a lightweight zero-dependency `telemetry-lite` helper (`fetch` -> `POST /e`) instead of adding bare npm imports to `worker/*.js`.

## 2. Capability Patterns & `@aisaaskit/kit@0.4.x` / `@aisaaskit/agent` Subpaths
- **Thin-Template / Thick-SDK `sdk.managed_modules` Boundary**:
  - `commerce`, `tracking-server`, `tracking-browser`, and `billing-ui` are thin SDK-managed modules. NEVER pile custom business logic directly into those managed files; doing so degrades their state to `ejected`, blocks `aisaaskit project verify --project <id> --strict --json`, and forfeits future SDK upgrades.
  - Inject business customizations exclusively via official SDK hooks (e.g. `createCommerce({ hooks: { extendAccountMe } })`), and register any custom middleware extending `/api/account/me` **before** `registerCommerce`.
  - When a required extension hook is missing, file `aisaaskit ops ticket create --project _platform --env production --type sdk_bug --title "<missing hook>" --priority P1 --json` instead of ejecting managed modules.
- **Clean-Tree Before `project add`**: Confirm `git status` is clean before running `aisaaskit project add <capability> --project <id> --json` so generated wiring never overwrites uncommitted customizations.
- **`@aisaaskit/agent` Eval & QA Cost Hygiene**:
  - Agent eval suites using `SqlWorkspaceFS` MUST assert SQL-persisted results directly rather than inspecting in-memory `env.fs` alone.
  - `X-AISaaS-QA: 1` isolates D1 visitor funnels (`is_qa=1`) but does **not** waive real upstream LLM token billing; separate high-frequency QA/eval inference batches when reviewing gross margins in `growth economics`.
- **Default Authentication (Google / Gmail OAuth)**: `tool-first` ships `/login`, `/account`, `/billing`, `/pricing` wired to Google OAuth with external CSP-safe scripts and `[hidden] { display: none !important; }`. Keep Google OAuth as default; do **not** build custom email/password signup or reset unless explicitly requested.
- **Reusable Extractors (`@aisaaskit/extractors`)**: Never hand-roll scrapers for video, transcript/ASR, social comments, web crawling, or rule+LLM analysis — wire via `aisaaskit project add extractor --modules video,transcript,comments,web,analyze --project <id> --json` or `aisaaskit project init <name> --with extractors`.
- **Universal `@aisaaskit/kit@0.4.x` Subpaths**: `/adapters` (D1/KV/Postgres/Redis + `batch()`), `/billing` (Stripe + Paddle), `/commerce` (Google OAuth + Paddle checkout/webhooks + repeatable credit packs), `/credits` (D1-native Hybrid Credits Ledger: bucketed `credit_grants` + FIFO expiry/rollover + atomic `reserve`/`commit`/`release` + immutable `credit_ledger` + refund clawback + `runMaintenance()` + `ensureIntroCreditsUnlock()` + `calculateModelCredits` + drop-in `createCommerceCreditsHooks`), `/jobs` (`runManagedCron` / `reportCronRun` for timing & reporting site `scheduled()` runs to Console `/v1/control/cron/report` + resumable/idempotent job helpers), `/auth` & `/auth-bridge` (Session/PKCE/API Key + Better Auth/Clerk/Supabase), `/email` (D1 subscriber capture, RFC 8058 one-click unsubscribe, Resend/webhook sender & idempotent lifecycle drip batches), `/client` (SSE streaming), `/browser` (telemetry), `/http` (Fetch/Hono/Next handlers), `/flags` (cached feature flags & model routing). Agent/MCP/sandbox runtimes live in `@aisaaskit/agent` (`/eval`, `/skills`, `/sandbox`, `/workspace-fs`, `/mcp-client`, `/mcp-server`).
- **Plan A Credits Governance (4 Hard Rules)**:
  1. **Monotonic Pricing Ladder**: Permanent `credits_pack` `$ / credit` MUST be `>=` expiring monthly subscription `$ / credit` (recommended `+25%–45%` premium) so top-ups never cannibalize MRR (`project verify` enforces `billing.pricing_ladder_monotonic`).
  2. **Never Paid-Worse-Than-Free & Instant Quota Uplift**: Paid upgrades MUST immediately lift free-tier daily usage quotas across all endpoints and UI gates (verified by `post_upgrade_quota_uplift` in `project qa billing`); when a paid account hits `0` credits, fall back cleanly to free preview quota OR return explicit `402 insufficient_credits` (never misleading `429 daily_*_limit`).
  3. **Intro Window Auto-Unlock**: Any subscription plan with a refund-window `introCredits < credits` cap MUST wire idempotent Day-N unlock (`ensureIntroCreditsUnlock` lazily on balance/allowance reads AND proactively in Cron, sharing the same `sourceRef` so refunds revoke both).
  4. **Cron Maintenance, Wrangler v4 Non-Inheritable Triggers, Telemetry & Nullable `metadata_json`**: Every Credits Ledger app MUST declare `triggers.crons` (e.g. `0 * * * *`) + Worker `scheduled()` calling `ledger.runMaintenance()` (`reclaimExpiredReservations` + `expireGrants`) wrapped with `runManagedCron` (`@aisaaskit/kit/jobs`) so run duration/status/errors are reported to Console (`POST /v1/control/cron/report`, silently skipped if `AISAAS_CONSOLE_URL`/`AISAAS_CONTROL_TOKEN` are unset). **Wrangler v4 Critical Rule**: `triggers.crons` is **non-inheritable** across named environments — explicitly repeat `"triggers": { "crons": [...] }` inside BOTH `env.sandbox` AND `env.production` (top-level `triggers.crons` do **not** execute on named-env deployments!; enforced by `project verify` check `wrangler.named_env_crons`). Align D1 `metadata_json` columns to nullable `TEXT` (matching `@aisaaskit/kit/credits` DDL) or bind `'{}'` so `INSERT OR IGNORE` never silently drops Welcome Credits.
  5. **Edge Security Coding Four Iron Rules & Cloudflare D1 50-Byte `LIKE` Guard**:
     - **Ban Raw `x-forwarded-for`**: Never read `x-forwarded-for` directly in server/Worker code for IP rate limiting or attribution — always call `extractClientIp(request)` from `@aisaaskit/kit/auth` (enforced by `security.no_untrusted_xff`).
     - **Ban `redirect: 'error'` on Cloudflare Workers**: Cloudflare Workers `fetch()` throws `TypeError` on `redirect: 'error'`; always use `redirect: 'manual'` + explicit 3xx handling or `safeFetch` from `@aisaaskit/kit/ssrf` (enforced by `security.no_cf_redirect_error`).
     - **D1 Batch, Chunked `IN` & 50-Byte `LIKE` Limit**: Batch dependent writes via `db.batch(...)`, chunk large `IN (...)` lists (`<= 50` params per query), and NEVER pass dynamic strings that can exceed 50 bytes to `LIKE` (Cloudflare D1 enforces `SQLITE_MAX_LIKE_PATTERN_LENGTH = 50` and throws `LIKE or GLOB pattern too complex [code: 7500]`, whereas local Node SQLite does not!). Use `json_extract(...)`, `INSTR(col, ?) = 1` / `INSTR(col, ?) > 0`, or `substr(...) = ?` instead, and NEVER mask SQL errors with `.catch(() => null)`.
     - **Production Custom-Domain `workers_dev: false`**: Any production Worker bound to a custom domain MUST declare `workers_dev: false` in `wrangler.jsonc`/`wrangler.toml` (enforced by `wrangler.prod_hygiene`).
  6. **Commercial Loss-Prevention & BYO `0 cr` Parity**:
     - Paid webhooks MUST assert `total > 0` (`assertPositivePaidBillingAmount` / `verifyAndNormalizeBillingWebhook`) to reject negative Credit Memos; key renewal grants on `plan_cycle:${subId}:${periodStart}` and compute mid-cycle upgrades via `computePlanUpgradeCreditDelta`; resolve real-time quotas via `resolveEffectivePlan` (`paused`/`unpaid`/`past_due` immediately downgrade to `free` while preserving `plan_id` for `resumed`); gate paid privileges with `hasNetPaidCredits`; refund failed consumptions via `refundAllocation` back to original buckets (discard expired monthly credits, NEVER launder into permanent `topup`).
     - Enforce `billing.byo_vs_managed_parity` (`project qa billing`): BYO/BYOK capabilities documented as `0 cr` MUST never silently deduct credits in backend code (fail closed if unsupported), and MIT open-source modules or Roadmap/Coming-Soon items MUST never be labeled as paid/Pro-only deliverables.
     - Run `aisaaskit project verify --security --json` and `aisaaskit project upgrade --security --apply --install --json` to detect and patch local SDK drift & stale `aisaas.lock`.
- **MCP Telemetry & QA Isolation**: Wire `createMcpAnalyticsTelemetryHook()` from `@aisaaskit/agent/mcp-server` (reusing `recordServerEvent({ request })`) so MCP events dual-write `status`+`http_status`, preserve `error_code`, tag failures `surface: 'mcp_server'`, emit `mcp_quota_hit` on 429/`quota_exceeded`, and force QA hits `traffic: 'internal'` (never masked by `utm_source: 'mcp_server'`).
- Register app metadata, manage scheduled crons, or freeze alerts during maintenance:
  - `aisaaskit project register --project <id> --env production --json`
  - `aisaaskit project freeze --project <id> --env production --reason "<maintenance>" --json`
  - `aisaaskit project inspect --project <id> --json`
  - `aisaaskit project logs --project <id> --level error --json`
  - `aisaaskit ops cron list --env production --json` / `aisaaskit ops cron pause <jobName> --env production --json` / `aisaaskit ops cron resume <jobName> --env production --json` / `aisaaskit ops cron run <jobName> --env production --json`

## 3. Dual-Line SDK Version Governance & Skill Sync
- Inspect CLI, SDK, and skill compliance (`recommended` warnings vs `min_required` / `blocked_versions` gates):
  - `aisaaskit doctor --project <id> --json`
  - `aisaaskit doctor --scope skills --json`
- Sync bundled skills globally:
  - `aisaaskit skill install --global --agent all --json`
- Update global CLI or remediate app packages & `aisaas.lock`:
  - `aisaaskit update --dry-run --json`
  - `aisaaskit project upgrade --project <id> --dry-run --json`
  - `aisaaskit project upgrade --project <id> --apply --report --env production --json`

## 4. Visual Assets, Architectural Authority & UI Polish Gate (`aisaaskit-ui-craft`)
- Load `aisaaskit-ui-craft` before building UI to select the canonical Layout Archetype (`Studio / Workbench`, `Editorial / Generator`, or `Directory / Portal`), enforce architectural spaciousness ("专业大气": `py-14`–`py-20` narrative rhythm contrasting with high-density studio surfaces, restrained obsidian feature anchors, `<=4` top-level header links, isomorphic build-time React SSR via `entry-server.tsx` + `hydrateRoot` with zero raw-text FOUC), and ban AI-slop defaults (no blue radial hero glow, no 3+ rainbow pill stacks, no textarea over 6 floating KPI boxes).
- **First-Class Multi-Runtime Image Generation (MANDATORY)**: Before sandbox release, invoke the active runtime's image generator (`image-generator` subagent / image generation tool in Antigravity; `imagegen` MCP/CLI in Codex/Claude Code) to produce: (a) Square Brand Emblem (`favicon-32x32.png`, `apple-touch-icon.png`, crisp `favicon.svg`), (b) `1200×630` Social OG (`og-image.png` + `og-image.webp` — completely replacing `preview-placeholder.svg`), and (c) 1–2 bespoke in-page visuals art-directed to the exact canvas tone with zero gibberish text and zero cheesy 3D stock cartoons.
- Optimize into WebP assets, `1200x630` OG image, and PNG favicons (`16x16`, `32x32`, `180x180` `apple-touch-icon.png`) via `aisaaskit project assets optimize --project <id> --json` (bundled Node `sharp`, zero per-repo install; or direct Node `sharp`, never Python `PIL`), mount in-page visuals via `<ResponsivePicture>` with explicit `width`/`height` for zero CLS, and visually inspect actual `1024px`, `1280px`, and `390px` screenshot PNGs from `aisaaskit project qa walkthrough` via `read_file`.
- Adapt typography and data visualizations to the vertical (`Plus Jakarta Sans` + `JetBrains Mono` + `tabular-nums` for financial/metrics tables, Split-Pane interactive Data Grids with inline filter tabs, Tailwind v4 industrial primitives).

## 5. Environment Provisioning, Secrets, DB & Deploy Gates
- Provision missing Cloudflare D1/R2 and patch placeholder `database_id` values in `wrangler.jsonc`:
  - `aisaaskit project env provision --project <id> --env sandbox --dry-run --json`
  - `aisaaskit project env provision --project <id> --env sandbox --json`
- Verify resource isolation & secrets (never leak secrets to client bundles):
  - `aisaaskit project env check --project <id> --env sandbox --json`
  - `aisaaskit project env secrets --project <id> --env sandbox --json`
  - `aisaaskit project env set --project <id> --env sandbox --key <KEY> --dry-run --json`
- Remote SQL migrations:
  - `aisaaskit project db status --project <id> --env sandbox --json`
  - `aisaaskit project db migrate --project <id> --env sandbox --dry-run --json`
  - `aisaaskit project db migrate --project <id> --env sandbox --json`
- **Remote Release Preflight & Clean-Tree Discipline**: Before starting edits or cutting a release, check `git log` and `aisaaskit project deploy releases --project <id> --env sandbox --remote --json` (or `--env production`) to spot unregistered remote deployments pushed by other sessions.
- **Cloudflare Auth Fallback & Explicit `--config` Rule**: `project env provision`, `project db migrate`, and `project deploy push` automatically fall back from invalid/scoped `CLOUDFLARE_API_TOKEN` to local Wrangler OAuth — do **not** wrap `aisaaskit` commands. When invoking raw `npx wrangler ...` directly (e.g. ad-hoc D1 queries or legacy/dual-Worker deploys), DO prefix with `env -u CLOUDFLARE_API_TOKEN` and ALWAYS pass explicit `--config <wrangler.toml|wrangler.jsonc>` on `wrangler deploy` so Wrangler never targets the wrong Worker config.
- **Multi-Env Explicit `--env` Guard**: Whenever `wrangler.jsonc` / `wrangler.toml` defines named `env` blocks (`env.production`, `env.sandbox`, etc. alongside top-level `ENVIRONMENT="local"`), ALWAYS pass explicit `--env production` or `--env sandbox` — omitting `--env` silently targets the top-level local worker instead of production:
  - `env -u CLOUDFLARE_API_TOKEN npx wrangler secret put <KEY> --config wrangler.jsonc --env production`
  - `env -u CLOUDFLARE_API_TOKEN npx wrangler deploy --config wrangler.jsonc --env production`
- **Sandbox Email Isolation (Production-Only `RESEND_API_KEY`)**: NEVER provision `RESEND_API_KEY` into `env.sandbox` (keep it **Production-only**). Sandbox crons, drip loops, and QA walkthroughs must never be able to send external emails to real inboxes; verify `project env secrets --project <id> --env sandbox --json` omits `RESEND_API_KEY`.
- **Sandbox → Custom-Domain Production Cutover Checklist**:
  1. **Reused Production D1**: Run `SELECT name, sql FROM sqlite_master WHERE type='table'` + `SELECT name FROM d1_migrations` before migrating. Non-destructively `ALTER TABLE <colliding> RENAME TO legacy_v1_<colliding>` (never `DROP` historical tables/events) and keep dual-write mirrors where Console historical funnels read legacy `events`.
  2. **Custom-Domain CSP & Env Vars**: Allow `https://static.cloudflareinsights.com` (`script-src`) and `https://cloudflareinsights.com` (`connect-src`) for Cloudflare Web Analytics beacons injected only on custom domains; set `PADDLE_ENV="production"` (not `"live"`), verify Google OAuth callback URI includes the production apex, and preserve legacy URL equity via `301` redirects.
  3. **Custom-Domain Console Uptime Hygiene**: Immediately after binding a custom domain and confirming live HTTP `200`, inspect and close any stale `HTTP 530` P0 uptime ticket (`aisaaskit ops ticket close <ticket_id> --reason fixed --note "custom domain bound and live 200 verified" --env production --json`) so patrol agents do not misclassify the live production site as Sandbox-only.
- **Plan, Push, Verify & Dual Ship Mode (Interactive CLI vs Patrol Worktree)**:
  - **Interactive CLI Sessions**: Execute synchronous deploy + post-deploy verification in one turn:
    - `aisaaskit project deploy plan --project <id> --env sandbox --json`
    - `aisaaskit project deploy push --project <id> --env sandbox --plan <plan_id> --dry-run --json`
    - `aisaaskit project deploy push --project <id> --env sandbox --plan <plan_id> --verify --json`
    - `aisaaskit project deploy ship --project <id> --env production --approval-token <token> --yes --json` (runs targeted post-deploy `project qa walkthrough --env production --affected-by latest` unless `--skip-walkthrough`)
    - If `deploy push --verify` encounters transient stale edge asset cache right after upload, wait a few seconds and re-run `aisaaskit project deploy verify --project <id> --env sandbox --json`.
  - **Patrol Daemon Isolated Worktree (`scoped_repair`)**: Follow `../aisaaskit-platform-evolve/references/daemon-handoff-contract.md` — run local build, tests, and worktree git commit only. NEVER run `project deploy push` directly inside the subagent; hand off to Host 2PC for unified release.
  - Track expiring Vault tokens with `aisaaskit console cred set --key <key> --value <secret> --expires-at <YYYY-MM-DD> --env production --json` (surfaced via `expiring_soon` <=14d in `console cred list`/`check` and `doctor --remote`).
- **Platform Friction Reporting & `zsh` Quoting Hygiene**: File CLI/SDK gaps immediately via `aisaaskit ops ticket create --project _platform --env production --type sdk_bug --title "<concise defect>" --priority P1 --json` (or `aisaaskit ops loops --failures --env production --json`). When passing multi-line markdown or text containing backticks to CLI flags, use `--file` (where supported, e.g. `project register --file`) or a single-quoted heredoc (`<<'EOF'`) instead of double quotes so `zsh` never evaluates backticks as command substitution.

## 6. Console Vault Shared Credentials & Zero-Manual Provisioning (Verified)
Before filing an `O3` human-takeover ticket for missing Paddle, Google OAuth, or MCP Registry keys, ALWAYS resolve the shared fleet credentials stored in AISaaS Console Vault (`POST /v1/control/credentials/resolve` or `aisaaskit console cred exec --keys <KEY> --env production --cmd "<command>"`):

| Console Vault `cred_key` | Auto-Mapped Env Var (`cred exec`) | Verified Scope & Direct Automation |
|---|---|---|
| `paddle_sandbox_api_key` | `PADDLE_SANDBOX_API_KEY` | Paddle Sandbox (`https://sandbox-api.paddle.com`), `All read + All write` (58/58). Directly `POST /products`, `POST /prices`, `POST /notification-settings` and push secrets to `<app>-sandbox` Worker via `wrangler secret bulk`. |
| `paddle_sandbox_client_token` | `PADDLE_SANDBOX_CLIENT_TOKEN` | Shared Paddle Sandbox client-side token (`test_...`) for Paddle.js overlay checkout. |
| `paddle_live_api_key` | `PADDLE_LIVE_API_KEY` | Paddle Live (`https://api.paddle.com`), `All read + All write` (52/52). Use ONLY after explicit S1 live-pricing authorization to create live products/prices/webhooks. |
| `paddle_live_client_token` | `PADDLE_LIVE_CLIENT_TOKEN` | Shared Paddle Live client-side token (`live_...`). |
| `google_login_oauth_client` | `payload.client_id`, `payload.client_secret` | Shared `In production` Google OAuth Web Client (shared production GCP OAuth project). Reuse credentials on new Workers; only add `https://<domain>/api/auth/google/callback` in GCP Console if the domain is new. |
| `mcp_registry_ed25519_public_key` | `MCP_REGISTRY_ED25519_PUBLIC_KEY` | Fleet Ed25519 Base64 public key — push as Worker secret `MCP_REGISTRY_PUBLIC_KEY` to activate `/.well-known/mcp-registry-auth`. |
| `mcp_registry_ed25519_private_key` | `MCP_REGISTRY_ED25519_PRIVATE_KEY` | Fleet Ed25519 hex private key — run `mcp-publisher login http -domain <domain> -private-key "$MCP_REGISTRY_ED25519_PRIVATE_KEY" && mcp-publisher publish` with a `2025-12-11` schema `server.json` (reverse-DNS `com.<domain>/<slug>`, description `<=100` chars). |
| `devto_api_key` | `DEVTO_API_KEY` | DEV Community (`dev.to` / Forem) publishing key (`POST https://dev.to/api/articles` with header `api-key: $DEVTO_API_KEY` & `Accept: application/vnd.forem.api-v1+json`). |

- **Paddle Domain Gate**: Confirm target Worker domain (`<app>-sandbox.<account>.workers.dev` or live custom domain) is listed as `Checkout approved` under Paddle **Settings -> Website approval** before running Paddle.js checkout QA.
- **Zero Plaintext Leak Rule**: Never echo resolved secret values to stdout, tickets, git commits, or logs.
