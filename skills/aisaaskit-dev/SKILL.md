---
name: aisaaskit-dev
description: "[L1 Workflow] S1-S4 project init, Tier-1 repo adoption, capability wiring, SDK upgrades, AppGraph verify, and Cloudflare deploy (build new SaaS app, wire auth/billing/credits/MCP, provision D1/secrets, push sandbox or production). Not for S0 discovery or S5 growth."
---

# AISaaS Development & Deploy Workflow (`aisaaskit-dev`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S1–S4 (Init, Build, Verify & Deploy)** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Scaffolding a Workers + web app (`project init`) or adopting an existing repo (`project adopt --tier1`).
- Designing domain UI/UX (`aisaaskit-ui-craft`), wiring `@aisaaskit/kit` / `@aisaaskit/agent` capabilities, upgrading SDKs, verifying AppGraph & `sdk.managed_modules`, or deploying to sandbox/production.

## 2. When NOT to Use (Routing)
- **Pre-build market/keyword/domain discovery** → `aisaaskit-site-discovery`.
- **Post-deploy browser QA & ticket handoff** → `aisaaskit-project-walkthrough`.
- **Domain Profiles, AI imagery & 8-dim critique** → `aisaaskit-ui-craft`.
- **SSR/Schema/GEO/IndexNow guardrails** → `aisaaskit-seo-geo`.
- **Platform SDK/CLI monorepo fixes** → `aisaaskit-loop-sdk`.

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
1. **Thin-Template / Thick-SDK `sdk.managed_modules` Boundary**: Never add custom business code inside `commerce`, `tracking-server`, `tracking-browser`, or `billing-ui` (degrades to `ejected`, fails `project verify --strict`, loses SDK upgrades). Inject via hooks (`createCommerce({ hooks: { extendAccountMe } })`), register `/api/account/me` middleware **before** `registerCommerce`, and file `--project _platform --type sdk_bug` tickets when hooks are missing.
2. **Clean-Tree `project add`, Remote Preflight & `zsh` Safety**: Require clean `git status` before `project add`; check `git log` + `project deploy releases --remote` before coding/shipping; re-run `project deploy verify` after a few seconds on stale edge cache; use `--file` or `<<'EOF'` for backticks in `zsh`.
3. **UI Craft, Agent Eval & Billing/D1 Guardrails**: Pass `aisaaskit-ui-craft` 8-dim PNG gate (`>= 4/5`); assert SQL rows on `SqlWorkspaceFS` evals (not in-memory `env.fs`) and separate `X-AISaaS-QA: 1` LLM token batches in `growth economics`; repeat `triggers.crons` in `env.sandbox` & `env.production`; rename colliding D1 tables to `legacy_v1_*`; use `INSTR(col, ?) = 1` over `LIKE` > 50 bytes.
4. **Multi-Env & Dual Ship Mode**: Pass explicit `--env` and `--config`; keep `RESEND_API_KEY` **Production-only**; close stale `HTTP 530` tickets post-cutover. **Interactive CLI** ships deploy + walkthrough synchronously; **Patrol `scoped_repair` worktrees** build/test/commit locally only (Host 2PC deploys; never subagent `deploy push`).
