# {{APP_NAME}}

React 19 + TypeScript + Vite + Tailwind CSS + Hono application deployed on Cloudflare Workers with Static Assets.

The analyzer accepts anonymous text, checks heading structure, links and length, and returns suggestions. It stores summary metrics in D1. CSV downloads require Pro access.

## Local verification

Use Node.js 20+ and pnpm 10. Run the commands below in the generated project. Re-running `project add` is safe. Billing enables auth automatically. The first dev start builds the Vite bundle, applies local D1 migrations, and starts the Worker.

```sh
aisaaskit project add billing
pnpm install
pnpm typecheck
pnpm test
aisaaskit project build
aisaaskit project dev --port 4321
```

In a second terminal, use a local Chromium executable via `CHROME_BIN` or run `pnpm exec playwright install chromium` once.

```sh
aisaaskit project verify --url http://127.0.0.1:4321 --env local
aisaaskit project qa walkthrough --url http://127.0.0.1:4321 --browser --journey tests/business.mjs --json
aisaaskit growth sync run --local-events --env sandbox --dry-run
```

## Sandbox & Production

Replace the placeholder domain, D1 IDs, and R2 buckets with isolated Cloudflare resources. Set provider credentials as Worker secrets:
- Google OAuth: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, callback `/api/auth/google/callback`
- Paddle Billing: `PADDLE_ENV` (`sandbox` or `production`), `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_MONTHLY_PRICE_ID` (fallback `PADDLE_PRICE_ID`), optional `PADDLE_LIFETIME_PRICE_ID`

## Connect AISaaS Console Telemetry

Authenticate with AISaaS Console, configure the Worker telemetry token secret, and ship to sandbox to verify telemetry ingestion:

```sh
aisaaskit login
wrangler secret put AISAAS_DASHBOARD_TOKEN --env production
aisaaskit project deploy ship --env sandbox
```

Set `AISAAS_DASHBOARD_URL` (or `AISAAS_CONSOLE_URL`) in `wrangler.jsonc` vars and configure `AISAAS_DASHBOARD_TOKEN` as a Worker secret in each environment (`sandbox` and `production`).
