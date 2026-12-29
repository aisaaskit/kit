---
name: aisaaskit-site-discovery
description: "[L1 Workflow] S0 pre-build site discovery & niche validation: keyword volume (CLI Vault OpenSEO), SERP/domain check, competitor paywall spy, and Wiki site/* dedup. Not for coding/deploys (aisaaskit-dev), live growth (aisaaskit-loop-growth), or wiki_curate (aisaaskit-platform-evolve)."
---

# AISaaS Pre-Build Site Discovery (`aisaaskit-site-discovery`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S0 (Discovery & Validation)** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Pre-build validation for a net-new tool, AI tool, or mini-game idea before `aisaaskit project init`: auditing OpenSEO keyword clusters, Page-1 SERP incumbents, competitor paywalls, domains, and read-only `site/*` overlap to file a `GO` / `MERGE_INTO:<site>` / `WATCH` / `NO-GO` Pre-Mortem brief.

## 2. When NOT to Use (Routing)
- **Periodic fleet `wiki_curate` tickets, orphan link hygiene, topic promotion, or Know-How graduation** → `aisaaskit-platform-evolve`.
- **Scaffolding, coding, verifying, or deploying an approved app** → `aisaaskit-dev`.
- **Live-site traffic, conversion, or SEO optimization** → `aisaaskit-loop-growth` or `aisaaskit-seo-geo`.
- **Read-only topic/policy research or 6D competitor teardowns** → `aisaaskit-research` (`topic` / `competitor`).

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Preflight** | Check Console auth and active `$0`-revenue prod sites before proposing new domains | `aisaaskit whoami --env production --json` · `aisaaskit project list --env production --json` |
| **1. Dedup & Brief** | Check `site/*` Wiki dossiers first, then run baseline brief (`commercial_viability`, `MERGE_INTO:<site>`, 5yr `--trends`) | `aisaaskit discover wiki index --env production --json` · `aisaaskit discover wiki query 'site/' --env production --json` · `aisaaskit discover brief --seed '<seed>' --site-type <tool\|ai_tool\|game_portal> --trends --json` |
| **2. Cluster & SERP** | Batch 15–30 OpenSEO keywords (`reachable_cluster_vol >= 3,000/mo`) + probe Page-1 free incumbents | `aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json` · `aisaaskit discover serp --query '<kw>' --json` |
| **3. Spy & Domain** | Confirm >=2 `paid_saas` competitors, HTTP `402` trigger, user pain, and available domains | `aisaaskit discover spy --urls 'https://<c1>,https://<c2>' --json` · `aisaaskit discover pain --query '<pain>' --limit 10 --json` · `aisaaskit discover domain --names 'a.com,b.app' --available-only --json` |
| **4. Wiki Writeback** | Write Pre-Mortem brief via `<<'EOF'` to `./brief.md` (no double-quoted Markdown) and lint Wiki | `aisaaskit discover wiki write synthesis/new-site-discovery-YYYY-MM-DD --type synthesis --title '<title>' --file ./brief.md --env production --json` · `aisaaskit discover wiki lint --fix --env production --json` |
| **5. Handoff** | Prefer `/tools/<slug>` on an existing site; run `project init` only after human approval & WIP pass | `aisaaskit project init <slug> --template tool-first --domain <domain>` |

## 4. Commercial Viability & Mandatory Kill Gates (Pre-Mortem)
1. **Free Incumbent Killer (`FREE_INCUMBENT_KILLER`)**: Name #1 free no-login Page-1 incumbent; if >=2 giant free utilities occupy top-5, default **`NO-GO`** without a clear workflow moat (batch, hosted MCP, approval link, or local privacy).
2. **Paywall & Frequency (`LOW_FREQUENCY_SUBSCRIPTION_MISMATCH`)**: Name the exact HTTP `402` button and annual hits/user; ban monthly subscriptions on `once_per_year` tools.
3. **Cluster Demand & Paid Proof**: Require 15–30 OpenSEO keywords (`reachable_cluster_vol >= 3,000/mo` or non-SEO channel) + >=2 `paid_saas` (non-`ad_only`) competitors; flag CPC `>= $15` + free giants as `HIGH_CPC_LEADGEN_TRAP`.
4. **Persona Hub Default & Merge-Before-Mint (S0.5)**: Default overlapping niches to `MERGE_INTO:<site>` (`/tools/<slug>` inside the matched hub first; standalone domain spin-out is an `S5` graduation step only after real organic clicks + `upgrade_intent`).
5. **5-Year Trends & First-Party Moat Screen**: Intercept `<6`-week viral spikes (`SHORT_PULSE_TREND_ONLY`) into `MERGE_INTO:<hub>`, block 3+yr declines (`DECLINING_TREND_DEMAND`), and block static-form subscriptions lacking external first-party evidence + recurring monitor hook (`STATIC_FORM_NO_MOAT_SUBSCRIPTION`).
6. **Portfolio WIP Freeze**: Never propose `project init` or domain spend while >=3 commercial prod sites sit at `$0` revenue.

## 5. References (Load On Demand)
- Full OpenSEO CLI vs MCP rules, `suggest --expand` / `wiki read` / `topic list`, 4+1 Kill Gates & `<<'EOF'` brief template: [references/discovery-cli-and-openseo.md](./references/discovery-cli-and-openseo.md)
- Auth preflight: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Daemon JSON, Host-2PC, shell quoting & Vault contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 6. Hard Invariants
1. **Dedup & Merge-Before-Mint**: Check `site/*` dossiers and `project list` first; prefer `MERGE_INTO:<site>` over minting overlapping standalone domains.
2. **CLI Vault OpenSEO First**: Use `aisaaskit discover keywords` / `brief` / `serp` first; never trigger external OpenSEO MCP OAuth popups unless CLI reports missing Vault key.
3. **Zero Fabrication**: Never invent Volume, KD, or CPC; mark unavailable metrics `pending_openseo_auth`.
4. **WIP Freeze & Human Sign-Off**: Never run `project init` or buy domains while >=3 prod sites sit at `$0` revenue or without human sign-off (`S4`); write synthesis via `--file` and run `discover wiki lint --fix`.
