---
name: aisaaskit-dev
description: "[L1 Workflow] S1-S4 project init, Tier-1 repo adoption, capability wiring, SDK upgrades, AppGraph verify, and Cloudflare deploy (build new SaaS app, wire auth/billing/credits/MCP, provision D1/secrets, push sandbox or production). Not for S0 discovery or S5 growth."
---

# AISaaS Development & Deploy Workflow (`aisaaskit-dev`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S1–S4** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Scaffolding (`project init`), Tier-1 adoption (`project adopt --tier1`), wiring `@aisaaskit/kit@0.8.x` / `@aisaaskit/agent` capabilities, SDK batch upgrades, `project verify`, or Cloudflare deploys.

## 2. When NOT to Use (Routing)
- S0 discovery → `aisaaskit-site-discovery`; Browser QA → `aisaaskit-project-walkthrough`; UI craft → `aisaaskit-ui-craft`; SEO/GEO → `aisaaskit-seo-geo`; SDK/CLI fixes → `aisaaskit-loop-sdk`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Preflight** | Verify auth, schema, Wiki pitfalls, `git log` & remote releases | `aisaaskit whoami --env production --json` · `aisaaskit schema project --json` · `aisaaskit discover wiki query "<topic>" --env production --json` · `aisaaskit project deploy releases --project <id> --env sandbox --remote --json` |
| **1. Init & Wire** | Scaffold or `--tier1` adopt; lock `aisaaskit-ui-craft` Design Brief before UI edits; clean tree before `project add` | `aisaaskit project init <name> --template tool-first --dir <path> --json` · `aisaaskit project adopt --dir <path> --project <id> --tier1 --dry-run --json` · `aisaaskit project add billing --project <id> --json` |
| **2. SDK Sync** | Audit dual-line versions (`cli`/`core`/`kit@0.8.x`), lockfile & skills | `aisaaskit doctor --project <id> --json` · `aisaaskit skill install --global --agent all --json` · `aisaaskit project upgrade --project <id> --dry-run --json` |
| **3. Verify Gate** | Diff AppGraph (exit `7`), enforce `--strict` managed modules, tri-viewport walkthrough & blind 8-dim PNG (`>=4/5`) | `aisaaskit project graph diff <base> <head> --json` · `aisaaskit project verify --project <id> --strict --json` · `aisaaskit project qa walkthrough --project <id> --serve --browser --all-pages --json` |
| **4. Ship** | Check/migrate, plan, push & verify (dual-Worker: `web` before `api`; Patrol `scoped_repair`: local commit only for Host 2PC) | `aisaaskit project env check --project <id> --env sandbox --json` · `aisaaskit project deploy plan --project <id> --env sandbox --json` · `aisaaskit project deploy push --project <id> --env sandbox --plan <plan_id> --verify --json` |

## 4. References (Load On Demand)
- `@aisaaskit/kit@0.8.x` subpaths, Credits/D1/Wrangler v4, dual-Worker & safe-iteration SOP: [references/deploy-and-sdk-gates.md](./references/deploy-and-sdk-gates.md)
- Tier-1 adoption, dual-line SDK upgrade checklist & Console Vault credentials: [references/vault-and-adoption.md](./references/vault-and-adoption.md)
- Auth preflight: [references/auth-preflight.md](./references/auth-preflight.md)
- Domain Profiles & 8-Dim Gate: [../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md](../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md)
- Takeover (`O1–O4`/`S1–S4`) & Host-2PC: [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Managed-Module Boundary**: Never edit business logic inside `commerce`/`tracking-*`/`billing-ui` (`ejected` fails `project verify --strict`); extend via hooks (`extendAccountMe`) mounted before `registerCommerce`, and file `--project _platform --type sdk_bug` for missing hooks.
2. **Edge Security & D1 Iron Rules**: Use `extractClientIp` (ban raw `x-forwarded-for`), `redirect: 'manual'`/`safeFetch` (ban `redirect: 'error'`), `db.batch()` + chunked `IN` + **ban `LIKE` > 50 bytes** (`INSTR(col, ?) = 1`/`json_extract`, never `.catch(() => null)`), `workers_dev: false` on custom-domain prod, and repeat `triggers.crons` in `env.sandbox` & `env.production`.
3. **Commercial Reconciliation & BYO `0 cr`**: Enforce `total > 0` on paid webhooks, `plan_cycle` idempotency, `resolveEffectivePlan`, bucketed `refundAllocation` (never launder expired monthly credits to `topup`), and `billing.byo_vs_managed_parity`.
4. **Multi-Env, Dual-Worker & Ship Discipline**: Clean tree before `project add`; pass explicit `--config` and `--env production` / `--env sandbox` when named `env` blocks exist; deploy `web` before `api` on dual-Worker sites; keep `RESEND_API_KEY` Production-only; obey active-experiment non-frozen boundaries & Host-2PC split (`daemon-handoff-contract.md`).
