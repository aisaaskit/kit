---
name: aisaaskit-site-discovery
description: "[L1 Workflow] S0/S0.5 discovery: Upwork/Trends radar, US(2840) 4-kw KD & zero_oauth fit, SERP/paywall spy, seed leads, smoke-test gate, keyword-lock & Wiki dedup. Not for coding (aisaaskit-dev), live growth (aisaaskit-loop-growth), or wiki_curate (aisaaskit-platform-evolve)."
---

# AISaaS Pre-Build Site Discovery (`aisaaskit-site-discovery`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S0–S0.5 (Discovery & Smoke-Test)** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Pre-build S0/S0.5 validation before `aisaaskit project init`: Upwork/Freelancer action-keyword radar + Trends Rising/Breakout, US(2840) 4-kw KD + `delivery_fit`, SERP/paywall spy, seed leads + `early-access/<slug>` smoke tests, dual-track keyword locks, and `GO` / `MERGE_INTO:<site>` / `WATCH` / `NO-GO` briefs.

## 2. When NOT to Use (Routing)
- **Fleet `wiki_curate`, orphan link hygiene, topic promotion, Know-How** → `aisaaskit-platform-evolve`.
- **Scaffolding, coding, verifying, or deploying an approved app** → `aisaaskit-dev`.
- **Live-site traffic, conversion, or SEO optimization** → `aisaaskit-loop-growth` or `aisaaskit-seo-geo`.
- **Read-only topic/policy research or 6D competitor teardowns** → `aisaaskit-research`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Preflight** | Check auth and `$0`-revenue prod sites before proposing new domains | `aisaaskit whoami --env production --json` · `aisaaskit project list --env production --json` |
| **1. Radar & Dedup** | Check `site/*` dossiers first; run Upwork/Freelancer action-keyword radar, Trends Rising/Breakout & baseline brief | `aisaaskit discover wiki index --env production --json` · `aisaaskit discover wiki query 'site/' --env production --json` · `aisaaskit discover brief --seed '<seed>' --site-type <tool\|ai_tool\|game_portal> --trends --json` |
| **2. KD, Fit & SERP** | Run unified US(`2840`) 4-kw exact KD + `zero_oauth` `delivery_fit`, 15–30 kw cluster (`>=3,000/mo`) & Page-1 SERP probe | `aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json` · `aisaaskit discover serp --query '<kw>' --json` |
| **3. Spy & Domain** | Confirm >=2 `paid_saas` competitors, HTTP `402` trigger, pain & domains | `aisaaskit discover spy --urls 'https://<c1>,https://<c2>' --json` · `aisaaskit discover pain --query '<pain>' --limit 10 --json` · `aisaaskit discover domain --names 'a.com,b.app' --available-only --json` |
| **4. S0.5 Smoke & Lock** | Harvest/prune seed leads, tick 10-min `early-access/<slug>` smoke tests & check dual-track lock (`app_tool`/`site_comparison`) | `aisaaskit discover lead list --env production --json` · `aisaaskit discover lead harvest --env production --json` · `aisaaskit discover lead prune-noise --dry-run --env production --json` · `aisaaskit discover smoke-test lifecycle-tick --dry-run --env production --json` · `aisaaskit discover keyword-lock check --env production --json` |
| **5. Wiki Writeback** | Write Pre-Mortem via `<<'EOF'` to `./brief.md` (declines -> `pitfall/*`) & lint | `aisaaskit discover wiki write synthesis/new-site-discovery-YYYY-MM-DD --type synthesis --title '<title>' --file ./brief.md --env production --json` · `aisaaskit discover wiki lint --fix --env production --json` |
| **6. Handoff** | Prefer `/tools/<slug>` on an existing site; `project init` only after S0.5, WIP & human sign-off | `aisaaskit project init <slug> --template tool-first --domain <domain>` |

## 4. Commercial Viability & Kill Gates (Pre-Mortem)
1. **Free Incumbent (`FREE_INCUMBENT_KILLER`)**: Name #1 free Page-1 incumbent; >=2 free giants in top-5 -> **`NO-GO`** without workflow moat (batch, MCP, approval link, local privacy).
2. **Paywall & Frequency (`LOW_FREQUENCY_SUBSCRIPTION_MISMATCH`)**: Name exact `402` trigger & annual hits/user; ban subscriptions on `once_per_year` tools.
3. **US(2840) 4-Kw KD, `delivery_fit` & Paid Proof**: Rank via US(`2840`) 4-kw KD + `delivery_fit` (`zero_oauth` > heavy OAuth/scraping); require 15–30 kw (`>=3,000/mo` or non-SEO) + >=2 `paid_saas` competitors; flag `HIGH_CPC_LEADGEN_TRAP` (CPC `>=$15` + free giants).
4. **Hub Default, S0.5 Smoke & Lock**: Overlap -> `MERGE_INTO:<site>` (`/tools/<slug>`, S5 spin-out). Net-new -> S0.5 smoke test (`>=10` touches start 7d clock; pass `>=3–5`; auto-extend cold pages) + `app_tool`/`site_comparison` lock.
5. **5-Yr Trends & 1P Moat**: `<6`-wk spikes (`SHORT_PULSE_TREND_ONLY`) -> `MERGE_INTO:<hub>`; block 3+yr declines (`DECLINING_TREND_DEMAND`) & static forms lacking 1P evidence + monitor (`STATIC_FORM_NO_MOAT_SUBSCRIPTION`).
6. **WIP Freeze**: Block `project init`/domain buy while >=3 commercial prod sites sit at `$0` rev.

## 5. References (Load On Demand)
- Action-keyword radar, US(2840) 4-kw KD & `delivery_fit`, S0.5 `lead`/`smoke-test`/`keyword-lock` & brief template: [references/discovery-cli-and-openseo.md](./references/discovery-cli-and-openseo.md)
- Auth preflight: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Daemon JSON, Host-2PC, shell quoting & Vault contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 6. Hard Invariants
1. **Dedup, Lock & Merge-Before-Mint**: Check `site/*`, `project list`, and dual-track `keyword-lock` first; prefer `MERGE_INTO:<site>`.
2. **CLI Vault OpenSEO & Zero Fabrication**: Use `discover keywords`/`brief`/`serp` first (no external MCP OAuth unless Vault key missing); mark unavailable metrics `pending_openseo_auth`.
3. **Honest S0.5 Clock & Lead Hygiene**: Start 7d smoke-test clock only after `>=10` touches (auto-extend cold pages); reject `self_promo` & pre-2024 leads; log declines to `pitfall/*`.
4. **WIP Freeze & Sign-Off**: Block `project init`/domain buy at >=3 `$0`-rev prod sites or without human sign-off (`S4`); write via `--file` & lint Wiki.
