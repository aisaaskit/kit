---
name: aisaaskit-site-discovery
description: "[L1 Workflow] S0/S0.5 discovery: Upwork/Trends radar, US(2840) 4-kw KD & zero_oauth fit, SERP/paywall spy, seed leads, smoke-test gate, keyword-lock & Wiki dedup. Not for coding (aisaaskit-dev), live growth (aisaaskit-loop-growth), or wiki_curate (aisaaskit-platform-evolve)."
---

# AISaaS Pre-Build Site Discovery (`aisaaskit-site-discovery`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S0–S0.5** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- S0/S0.5 validation before `project init`: Opportunity Radar (4 anti-false-positive rules), Upwork/Trends, US(2840) 4-kw KD + `delivery_fit`, SERP/paywall spy, S0.5 leads/smoke-test/keyword-lock, and `GO`/`MERGE_INTO:<site>`/`WATCH`/`NO-GO` briefs.

## 2. When NOT to Use (Routing)
- `wiki_curate`/Know-How → `aisaaskit-platform-evolve`; Build/deploy → `aisaaskit-dev`; Live growth/SEO → `aisaaskit-loop-growth`/`aisaaskit-seo-geo`; Read-only research → `aisaaskit-research`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Preflight** | Check auth & `$0`-rev prod count (`>=3` blocks new domains) | `aisaaskit whoami --env production --json` · `aisaaskit project list --env production --json` |
| **1. Radar** | Check `site/*` first; run Upwork/Trends radar & brief under 4 anti-FP rules | `aisaaskit discover wiki index --env production --json` · `aisaaskit discover wiki query 'site/' --env production --json` · `aisaaskit discover brief --seed '<seed>' --site-type <tool\|ai_tool\|game_portal> --trends --json` |
| **2. KD & Fit** | Run US(`2840`) 4-kw exact KD + `zero_oauth` `delivery_fit`, 15–30 kw cluster & SERP | `aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json` · `aisaaskit discover serp --query '<kw>' --json` |
| **3. Spy** | Confirm `>=2` `paid_saas` rivals, `402` trigger, pain & domains | `aisaaskit discover spy --urls 'https://<c1>,https://<c2>' --json` · `aisaaskit discover pain --query '<pain>' --limit 10 --json` · `aisaaskit discover domain --names 'a.com,b.app' --available-only --json` |
| **4. S0.5 Gate** | Harvest/prune leads, tick 10-min `early-access/<slug>` smoke test & keyword lock | `aisaaskit discover lead list --env production --json` · `aisaaskit discover lead harvest --env production --json` · `aisaaskit discover lead prune-noise --dry-run --env production --json` · `aisaaskit discover smoke-test lifecycle-tick --dry-run --env production --json` · `aisaaskit discover keyword-lock check --env production --json` |
| **5. Writeback** | Write Pre-Mortem via `<<'EOF'` to `./brief.md` (declines -> `pitfall/*`) & lint | `aisaaskit discover wiki write synthesis/new-site-discovery-YYYY-MM-DD --type synthesis --title '<title>' --file ./brief.md --env production --json` · `aisaaskit discover wiki lint --fix --env production --json` |
| **6. Handoff** | Default `MERGE_INTO:<site>` (`/tools/<slug>` or sandbox reuse); `project init` only after S0.5 + WIP + `S4` | `aisaaskit project init <slug> --template tool-first --domain <domain>` |

## 4. References (Load On Demand)
- **Radar 4 Anti-FP Rules**, `MERGE_BEFORE_MINT`, Upwork/Trends, 4-kw KD, `delivery_fit` & 6 Kill Gates: [references/discovery-cli-and-openseo.md](./references/discovery-cli-and-openseo.md)
- S0.5 Leads, 10-Min Smoke-Test + `preheat-handoff.v1`, Keyword Lock & Brief template: [references/s05-smoke-test-and-locks.md](./references/s05-smoke-test-and-locks.md)
- Auth, Credit Rates & Host-2PC: [auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md) · [seo-geo-levers.md](../aisaaskit-seo-geo/references/seo-geo-levers.md) · [daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Radar 4 Anti-FP Rules**: (a) Demote/cap Trustpilot support/billing/ban rants; (b) Reject generic/single-token/pure-nav keyword mismatches; (c) Decay recency strictly by original `published_at` (block pre-2024 threads); (d) Cap supply-side/0-star farmed repos & tag multi-tenant heavy-backend ideas `heavy_infra`.
2. **Merge-Before-Mint & Reuse**: Check `site/*`, `project list`, and `keyword-lock` first; prefer `MERGE_INTO:<site>` (`/tools/<slug>` or folding validated sandbox assets into a live site) over minting a new domain.
3. **6 Kill Gates & WIP Freeze**: Require workflow moat (`FREE_INCUMBENT_KILLER`), real `402` + recurring hits, `>=3,000/mo` cluster (or non-SEO loop) + `>=2` `paid_saas` proofs, durable 5-yr Trends, 1P evidence + monitor for subscriptions, and `<3` `$0`-rev prod sites.
4. **Honest S0.5 Clock**: Start 7d clock only after `>=10` touches (pass `>=3–5`; auto-extend cold pages); reject `self_promo` & pre-2024 leads; CLI Vault OpenSEO first (`pending_openseo_auth` if unavailable); `--file` Wiki writeback + lint.
