# Dual-Line SDK Governance, UI Polish & Deploy Gates (Level 3 Reference)

Load this reference during `aisaaskit-dev` capability wiring, SDK version upgrades, visual asset polish, environment provisioning, or release execution.

## 1. Auth Preflight & Repo Linking
- Run `aisaaskit whoami --env <env> --json` (`production` / `sandbox`) before remote Control Plane calls; purely local steps (`--env local`, `--dir`) may skip.
- Never report `AUTH_REQUIRED` / `AUTH_REQUIRED_LOCAL_ONLY` fallback output as live Control Plane state.
- Link fleet repos once: `aisaaskit project link --scan ~/repos --json`; check linkage/SDK/freeze status: `aisaaskit project list --env production --json`.
- Cloudflare commands (`deploy push`, `env set --remote`, `deploy releases --remote`) use Wrangler auth, separate from `aisaaskit login`.

## 2. Capability Patterns & `@aisaaskit/kit@0.3.x` Subpaths
- **Default Authentication (Google / Gmail OAuth)**: `tool-first` ships `/login`, `/account`, `/billing`, `/pricing` wired to Google OAuth with external CSP-safe scripts and `[hidden] { display: none !important; }`. Keep Google OAuth as default; do **not** build custom email/password signup or reset unless explicitly requested.
- **Reusable Extractors (`@aisaaskit/extractors`)**: Never hand-roll scrapers for video, transcript/ASR, social comments, web crawling, or rule+LLM analysis — wire via `aisaaskit project add extractor --modules video,transcript,comments,web,analyze --project <id> --json` or `aisaaskit project init <name> --with extractors`.
- **Universal `@aisaaskit/kit@0.3.x` Subpaths**: `/adapters` (D1/KV/Postgres/Redis + `batch()`), `/billing` (Stripe + Paddle), `/commerce` (Google OAuth + Paddle checkout/webhooks + repeatable credit packs), `/credits` (D1-native Hybrid Credits Ledger: bucketed `credit_grants` + FIFO expiry/rollover + atomic `reserve`/`commit`/`release` + immutable `credit_ledger` + refund clawback + `runMaintenance()` + `ensureIntroCreditsUnlock()` + `calculateModelCredits` + drop-in `createCommerceCreditsHooks`), `/auth` & `/auth-bridge` (Session/PKCE/API Key + Better Auth/Clerk/Supabase), `/email` (D1 subscriber capture, RFC 8058 one-click unsubscribe, Resend/webhook sender & idempotent lifecycle drip batches), `/client` (SSE streaming), `/browser` (telemetry), `/http` (Fetch/Hono/Next handlers), `/flags` (cached feature flags & model routing).
- **Plan A Credits Governance (4 Hard Rules)**:
  1. **Monotonic Pricing Ladder**: Permanent `credits_pack` `$ / credit` MUST be `>=` expiring monthly subscription `$ / credit` (recommended `+25%–45%` premium) so top-ups never cannibalize MRR (`project verify` enforces `billing.pricing_ladder_monotonic`).
  2. **Never Paid-Worse-Than-Free**: When a paid account hits `0` credits, either fall back cleanly to free small-batch daily preview quota OR return explicit `402 insufficient_credits` (never misleading `429 daily_*_limit` while logged-out users still succeed).
  3. **Intro Window Auto-Unlock**: Any subscription plan with a refund-window `introCredits < credits` cap MUST wire idempotent Day-N unlock (`ensureIntroCreditsUnlock` lazily on balance/allowance reads AND proactively in Cron, sharing the same `sourceRef` so refunds revoke both).
  4. **Cron Maintenance & Nullable `metadata_json`**: Every Credits Ledger app MUST declare `triggers.crons` (e.g. `0 * * * *`) + Worker `scheduled()` calling `ledger.runMaintenance()` (`reclaimExpiredReservations` + `expireGrants`). Align D1 `metadata_json` columns to nullable `TEXT` (matching `@aisaaskit/kit/credits` DDL) or bind `'{}'` so `INSERT OR IGNORE` never silently drops Welcome Credits.
- Register app metadata or freeze alerts during maintenance:
  - `aisaaskit project register --project <id> --env production --json`
  - `aisaaskit project freeze --project <id> --env production --reason "<maintenance>" --json`
  - `aisaaskit project inspect --project <id> --json`
  - `aisaaskit project logs --project <id> --level error --json`

## 3. Dual-Line SDK Version Governance & Skill Sync
- Inspect CLI, SDK, and skill compliance (`recommended` warnings vs `min_required` / `blocked_versions` gates):
  - `aisaaskit doctor --project <id> --json`
  - `aisaaskit doctor --scope skills --json`
- Sync bundled skills globally and check optional read-only MCP probe config:
  - `aisaaskit skill install --global --agent all --json`
  - `aisaaskit mcp config --client claude --json`
  - `aisaaskit mcp serve --dry-run --json`
- Update global CLI or remediate app packages & `aisaas.lock`:
  - `aisaaskit update --dry-run --json`
  - `aisaaskit project upgrade --project <id> --dry-run --json`
  - `aisaaskit project upgrade --project <id> --apply --report --env production --json`

## 4. Visual Assets, Architectural Authority & UI Polish Gate (`aisaaskit-ui-craft`)
- Load `aisaaskit-ui-craft` before building UI to select the canonical Layout Archetype (`Studio / Workbench`, `Editorial / Generator`, or `Directory / Portal`), enforce architectural spaciousness ("专业大气": `py-14`–`py-20` narrative rhythm contrasting with high-density studio surfaces, restrained obsidian feature anchors, `<=4` top-level header links, isomorphic build-time React SSR via `entry-server.tsx` + `hydrateRoot` with zero raw-text FOUC), and ban AI-slop defaults (no blue radial hero glow, no 3+ rainbow pill stacks, no textarea over 6 floating KPI boxes).
- **First-Class Multi-Runtime Image Generation (MANDATORY)**: Before sandbox release, invoke the active runtime's image generator (`image-generator` subagent / Nano Banana in Antigravity; `imagegen` MCP/CLI in Codex/Claude Code) to produce: (a) Square Brand Emblem (`favicon-32x32.png`, `apple-touch-icon.png`, crisp `favicon.svg`), (b) `1200×630` Social OG (`og-image.png` + `og-image.webp` — completely replacing `preview-placeholder.svg`), and (c) 1–2 bespoke in-page visuals art-directed to the exact canvas tone with zero gibberish text and zero cheesy 3D stock cartoons.
- Optimize into WebP assets, `1200x630` OG image, and PNG favicons (`16x16`, `32x32`, `180x180` `apple-touch-icon.png`) via `aisaaskit project assets optimize --project <id> --json` (bundled Node `sharp`, zero per-repo install; or direct Node `sharp`, never Python `PIL`), mount in-page visuals via `<ResponsivePicture>` with explicit `width`/`height` for zero CLS, and visually inspect actual `1024px`, `1280px`, and `390px` screenshot PNGs from `aisaaskit qa walkthrough` via `read_file`.
- Adapt typography and data visualizations to the vertical (`Plus Jakarta Sans` + `JetBrains Mono` + `tabular-nums` for financial/metrics tables, Split-Pane interactive Data Grids with inline filter tabs, Tailwind v4 industrial primitives).

## 5. Environment Provisioning, Secrets, DB & Deploy Gates
- Provision missing Cloudflare D1/R2 and patch placeholder `database_id` values in `wrangler.jsonc`:
  - `aisaaskit env provision --project <id> --env sandbox --dry-run --json`
  - `aisaaskit env provision --project <id> --env sandbox --json`
- Verify resource isolation & secrets (never leak secrets to client bundles):
  - `aisaaskit env check --project <id> --env sandbox --json`
  - `aisaaskit env secrets --project <id> --env sandbox --json`
  - `aisaaskit env set --project <id> --env sandbox --key <KEY> --dry-run --json`
- Remote SQL migrations:
  - `aisaaskit db status --project <id> --env sandbox --json`
  - `aisaaskit db migrate --project <id> --env sandbox --dry-run --json`
  - `aisaaskit db migrate --project <id> --env sandbox --json`
- **Cloudflare Auth Fallback Rule**: `aisaaskit env provision`, `db migrate`, and `deploy push` automatically fall back from invalid/scoped `CLOUDFLARE_API_TOKEN` to local Wrangler OAuth — do **not** wrap `aisaaskit` commands. When invoking raw `npx wrangler ...` directly (e.g. ad-hoc D1 queries or dual-Worker deploys), DO prefix with `env -u CLOUDFLARE_API_TOKEN`.
- **Sandbox → Custom-Domain Production Cutover Checklist**:
  1. **Reused Production D1**: Run `SELECT name, sql FROM sqlite_master WHERE type='table'` + `SELECT name FROM d1_migrations` before migrating. Non-destructively `ALTER TABLE <colliding> RENAME TO legacy_v1_<colliding>` (never `DROP` historical tables/events) and keep dual-write mirrors where Console historical funnels read legacy `events`.
  2. **Custom-Domain CSP & Env Vars**: Allow `https://static.cloudflareinsights.com` (`script-src`) and `https://cloudflareinsights.com` (`connect-src`) for Cloudflare Web Analytics beacons injected only on custom domains; set `PADDLE_ENV="production"` (not `"live"`), verify Google OAuth callback URI includes the production apex, and preserve legacy URL equity via `301` redirects.
- **Plan, Push, Verify**:
  - `aisaaskit deploy plan --project <id> --env sandbox --json`
  - `aisaaskit deploy push --project <id> --env sandbox --plan <plan_id> --dry-run --json`
  - `aisaaskit deploy push --project <id> --env sandbox --plan <plan_id> --verify --json`
  - `aisaaskit deploy verify --project <id> --env sandbox --json`
- **Platform Friction Reporting**: file CLI/SDK gaps immediately via `aisaaskit ops ticket create --project _platform --env production --type sdk_bug --title "<concise defect>" --priority P1 --json` (or `aisaaskit ops loops --failures --env production --json`).

## 6. Console Vault Shared Credentials & Zero-Manual Provisioning (Verified)
Before filing an `O3` human-takeover ticket for missing Paddle, Google OAuth, or MCP Registry keys, ALWAYS resolve the shared fleet credentials stored in AISaaS Console Vault (`POST /v1/control/credentials/resolve` or `aisaaskit growth cred exec --keys <KEY> --env production --cmd "..."`):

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
