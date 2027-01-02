# Tier-1 Adoption, `@aisaaskit/kit@0.8.x` Upgrade Checklist & Console Vault (Level 3 Reference)

Load this reference when adopting legacy repos (`--tier1`), executing cross-site SDK `0.8.x` batch upgrades, or provisioning shared Paddle/OAuth/MCP/dev.to credentials from Console Vault.

## 1. Repo Linking & Tier-1 Non-Invasive Adoption
- Link fleet repos once: `aisaaskit project link --scan ~/repos --json`; audit linkage/SDK/freeze state: `aisaaskit project list --env production --json`.
- **Tier-1 Adoption SOP**: Preview and apply without altering legacy `worker/*.js` or billing runtimes:
  - `aisaaskit project adopt --dir <path> --project <id> --tier1 --dry-run --json` -> remove `--dry-run`
  - Scaffolds `aisaas.config.ts`, `.aisaas/profile.yaml`, `aisaas.lock` (`adoption_tier: tier1`), `@aisaaskit/core` + `@aisaaskit/kit`, and inspects `[assets].directory` for `llms.txt`/`robots.txt`/`sitemap.xml`.
- **Worktree `--project` Rule**: Always pass explicit `--project <id>` inside a git worktree so the worktree folder basename never overrides `projectId`.
- **Raw ESM / Miniflare Guard**: If legacy tests execute raw `worker/*.js` directly in Miniflare (no bare npm specifier resolution), keep `worker/*.js` untouched and emit 1P telemetry via zero-dependency `telemetry-lite` (`fetch` -> `POST /e`).

## 2. Dual-Line SDK Governance & Cross-Site `0.8.x` Batch Upgrade Checklist
- Inspect compliance & global CLI/skills:
  - `aisaaskit doctor --project <id> --json` · `aisaaskit doctor --scope skills --json`
  - `aisaaskit update --dry-run --json` · `aisaaskit skill install --global --agent all --json`
- **Cross-Site `@aisaaskit/kit@0.8.x` Batch Upgrade Acceptance Checklist**:
  1. **Dry-Run & Drift Audit**: `aisaaskit project upgrade --project <id> --dry-run --json` + `aisaaskit project verify --security --json` (confirm clean git tree and active experiment boundaries first).
  2. **Apply & Sync Lockfile**: `aisaaskit project upgrade --project <id> --security --apply --install --json` (updates `@aisaaskit/{core,kit,agent,extractors,game-sdk}` + `aisaas.lock`).
  3. **Adopt New `0.8.x` Primitives Where Applicable**: Replace ad-hoc D1 `LIKE` (`>50B`) with `kit/db`, custom scroll trackers with `kit/browser`, manual entitlement switches with `kit/billing-ui`, batch fetches with `kit/ssrf` `safeFetchBatch`, video/date schemas with `kit/seo`, and MP4 Range responses with `kit/edge` (`206`).
  4. **Verify Gates**: Run `pnpm build && pnpm test`, `aisaaskit project verify --project <id> --strict --json`, and `aisaaskit project qa walkthrough --project <id> --env sandbox --browser --affected-by latest --json`.
  5. **Deploy & Report**: Ship (`web` before `api` on dual-Worker sites), confirm live readback (`project deploy verify`), and report compliance to Console:
     `aisaaskit project upgrade --project <id> --apply --report --env production --json`

## 3. UI & Visual Polish Gate (Pointer)
- Lock Domain Aesthetic Profile, Layout Archetype, 6-line Design Brief, AI imagery (`aisaaskit project assets optimize --project <id> --json`), and blind 8-Dim PNG critique (`>= 4/5`) per [layout-archetypes-and-anti-slop.md](../../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md) and [eight-dim-critique-rubric.md](../../aisaaskit-ui-craft/references/eight-dim-critique-rubric.md).

## 4. Console Vault Shared Credentials (Zero-Manual Provisioning)
Resolve shared fleet credentials in memory via `POST /v1/control/credentials/resolve` or `aisaaskit console cred exec --keys <KEY> --env production --cmd "<command>"` before filing any `O3` takeover ticket. **Never print or commit plaintext secrets.**

| Console Vault `cred_key` | Auto-Mapped Env Var | Scope & Direct Automation |
|---|---|---|
| `paddle_sandbox_api_key` | `PADDLE_SANDBOX_API_KEY` | Paddle Sandbox (`sandbox-api.paddle.com`, 58/58 rw): `POST /products`, `/prices`, `/notification-settings` + `wrangler secret bulk`. |
| `paddle_sandbox_client_token` | `PADDLE_SANDBOX_CLIENT_TOKEN` | Paddle Sandbox client token (`test_...`) for Paddle.js overlay. |
| `paddle_live_api_key` | `PADDLE_LIVE_API_KEY` | Paddle Live (`api.paddle.com`, 52/52 rw): **S1-gated** for live products/prices/webhooks only. |
| `paddle_live_client_token` | `PADDLE_LIVE_CLIENT_TOKEN` | Paddle Live client token (`live_...`). |
| `google_login_oauth_client` | `payload.client_id`, `payload.client_secret` | Shared production Google OAuth Web Client; add `https://<domain>/api/auth/google/callback` in GCP Console for new domains. |
| `mcp_registry_ed25519_public_key` | `MCP_REGISTRY_ED25519_PUBLIC_KEY` | Push as Worker secret `MCP_REGISTRY_PUBLIC_KEY` for `/.well-known/mcp-registry-auth`. |
| `mcp_registry_ed25519_private_key` | `MCP_REGISTRY_ED25519_PRIVATE_KEY` | Run `mcp-publisher login http -domain <domain> -private-key "$MCP_REGISTRY_ED25519_PRIVATE_KEY" && mcp-publisher publish` (`2025-12-11` `server.json`, desc `<=100` chars). |
| `devto_api_key` | `DEVTO_API_KEY` | DEV Community API (`POST https://dev.to/api/articles`, `Accept: application/vnd.forem.api-v1+json`). |

- **Paddle Domain Gate**: Confirm Worker domain is `Checkout approved` under Paddle **Settings -> Website approval** before checkout QA.
