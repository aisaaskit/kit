---
name: aisaaskit-dev
description: "[L1 Workflow] S1-S4 project init, Tier-1 repo adoption, capability wiring, SDK upgrades, AppGraph verify, and Cloudflare deploy (build new SaaS app, wire auth/billing/credits/MCP, provision D1/secrets, push sandbox or production). Not for S0 discovery or S5 growth."
---

# AISaaS Development & Deploy Workflow (`aisaaskit-dev`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S1–S4 (Init, Build, Verify & Deploy)** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Scaffolding (`project init`) or Tier-1 adopting (`project adopt --tier1`) an app, wiring `@aisaaskit/kit`/`@aisaaskit/agent` capabilities, upgrading SDKs, running `project verify`, or deploying.

## 2. When NOT to Use (Routing)
- S0 discovery → `aisaaskit-site-discovery`; Browser QA → `aisaaskit-project-walkthrough`; UI craft → `aisaaskit-ui-craft`; SEO/GEO → `aisaaskit-seo-geo`; SDK/CLI fixes → `aisaaskit-loop-sdk`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Preflight** | Check auth, schema, Wiki pitfalls, `git log` & unregistered remote deploys | `aisaaskit whoami --env production --json` · `aisaaskit schema project --json` · `aisaaskit discover wiki query "<topic>" --env production --json` · `aisaaskit project deploy releases --project <id> --env sandbox --remote --json` |
| **1. Init & Wire** | Scaffold or `--tier1` adopt; lock `aisaaskit-ui-craft` Design Brief before UI edits; clean `git status` before `project add` | `aisaaskit project init <name> --template tool-first --dir <path> --json` · `aisaaskit project adopt --dir <path> --project <id> --tier1 --dry-run --json` · `aisaaskit project add billing --project <id> --json` |
| **2. SDK Sync** | Audit dual-line SDK versions (`cli`/`core`/`kit`) and global skills | `aisaaskit doctor --project <id> --json` · `aisaaskit skill install --global --agent all --json` · `aisaaskit project upgrade --project <id> --dry-run --json` |
| **3. Verify Gate** | Diff AppGraph (exit `7` blocks breaks), enforce `--strict` managed modules, tri-viewport walkthrough & 8-dim PNG score (`>= 4/5`) | `aisaaskit project graph diff <base> <head> --json` · `aisaaskit project verify --project <id> --strict --json` · `aisaaskit project qa walkthrough --project <id> --serve --browser --all-pages --json` |
| **4. Ship** | **Interactive CLI**: check/migrate, plan, push & verify (re-run `deploy verify` on stale edge cache). **Patrol `scoped_repair`**: local build/test/commit only (Host 2PC deploys) | `aisaaskit project env check --project <id> --env sandbox --json` · `aisaaskit project deploy plan --project <id> --env sandbox --json` · `aisaaskit project deploy push --project <id> --env sandbox --plan <plan_id> --verify --json` |

## 4. References (Load On Demand)
- Managed modules, Tier-1 adoption, SDK subpaths, Credits/D1/Wrangler & Vault: [references/deploy-and-sdk-gates.md](./references/deploy-and-sdk-gates.md)
- Auth preflight: [references/auth-preflight.md](./references/auth-preflight.md)
- Domain Profiles & 8-Dim Gate: [../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md](../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md)
- Takeover rubric (`O1–O4`/`S1–S4`): [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon & Host 2PC contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Managed-Module Boundary**: Never edit business logic inside `commerce`/`tracking-*`/`billing-ui` (`ejected` fails `project verify --strict`); inject via hooks (`extendAccountMe`), mount `/api/account/me` middleware before `registerCommerce`, and file `--project _platform --type sdk_bug` for missing hooks.
2. **Edge Security & D1 Five Iron Rules**: (a) Ban raw `x-forwarded-for` — use `extractClientIp` (`security.no_untrusted_xff`); (b) Ban `redirect: 'error'` on Workers (`security.no_cf_redirect_error`, use `redirect: 'manual'`); (c) D1 `batch()` + chunked `IN` + **ban `LIKE` > 50 bytes** (use `json_extract`/`INSTR`/`substr`, never `.catch(() => null)` swallowing SQL errors); (d) Custom-domain prod Workers require `workers_dev: false` (`wrangler.prod_hygiene`); (e) Repeat `triggers.crons` in `env.sandbox` & `env.production`; rename colliding D1 tables `legacy_v1_*`.
3. **Commercial Reconciliation & BYO `0 cr`**: Enforce `total > 0` on paid webhooks, `plan_cycle` idempotency + upgrade delta, `resolveEffectivePlan` (`paused`/`unpaid`/`past_due` -> `free`), bucketed `refundAllocation` (discard expired monthly credits, never launder to `topup`), and `billing.byo_vs_managed_parity` (BYO `0 cr` vs managed; never mark MIT/Roadmap paid).
4. **Clean-Tree, Multi-Env & Dual Ship**: Clean `git status` before `project add`; explicit `--env`/`--config`; `RESEND_API_KEY` Production-only; `--file`/`<<'EOF'` in `zsh`; 8-dim PNG `>=4/5`; assert SQL on `SqlWorkspaceFS` evals. Interactive CLI ships+verifies synchronously; Patrol `scoped_repair` commits locally only (Host 2PC deploys).
