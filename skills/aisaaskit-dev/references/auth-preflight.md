# Auth Preflight Contract (Single Source of Truth)

Shared authentication preflight contract referenced by all AISaaS skills before executing remote Control Plane or Cloudflare operations.

## 1. Control Plane Auth Check
- Run `aisaaskit whoami --env <env> --json` for every remote environment this workflow touches (`production` and/or `sandbox`).
- Purely local commands (`--env local`, `--dir`, offline scans) may skip this check.
- If `data.authenticated` is `false` or the target environment profile is missing, stop and ask the user to run `aisaaskit login --env <env>`. Never bypass authentication with raw Wrangler, D1, or curl calls.

## 2. Strict Offline / Fallback Guard
- Treat any CLI output containing `error.code == "AUTH_REQUIRED"` or notice `AUTH_REQUIRED_LOCAL_ONLY` as unauthenticated.
- Never present offline/local fallback output as live Control Plane data.

## 3. Separate Cloudflare Wrangler Auth
- Cloudflare edge operations (`project deploy push`, `project env set --remote`, `project deploy releases --remote`) rely on Wrangler authentication, which is independent of `aisaaskit login`.
- `project env provision`, `project db migrate`, and `project deploy push` automatically fall back from invalid/scoped `CLOUDFLARE_API_TOKEN` to local Wrangler OAuth. When invoking raw `npx wrangler ...` directly, prefix with `env -u CLOUDFLARE_API_TOKEN` and always pass explicit `--config <wrangler.toml|wrangler.jsonc>` and `--env <env>` (when named env blocks exist).
