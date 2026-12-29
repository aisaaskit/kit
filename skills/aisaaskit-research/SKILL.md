---
name: aisaaskit-research
description: "[L2 Specialist] Dual-mode read-only research: deep topic, pricing, market & policy feasibility synthesis (topic mode) and 6D competitor teardowns & paywall gap analysis (competitor mode). Zero code edits; not for S0 domain/Wiki init (aisaaskit-site-discovery)."
---

# AISaaS Deep Topic & Competitor Research (`aisaaskit-research`)

> Layer: **L2** · Role: `specialist` · Stage: **S0 / S5 (Read-Only Research)** · Kind: `extension` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- **Topic Mode (`research`)**: Technical, market, pricing, ecosystem, or policy feasibility research requiring multi-source comparison tables, risks, and `Go / Watch / No-Go` recommendations.
- **Competitor Mode (`competitor_research`)**: Surgical competitor teardowns comparing positioning, pricing/paywall, UX funnel, SEO/GEO visibility gaps, tech stack, and prioritized `P0–P2` counter-moves against our live baseline.

## 2. When NOT to Use (Routing)
- **End-to-end S0 new-site keyword/domain feasibility & Pre-Mortem Wiki brief** → use `aisaaskit-site-discovery`.
- **Fleet-wide `wiki_curate` tickets or Know-How graduation** → use `aisaaskit-platform-evolve`.
- **Implementing approved counter-moves, experiments, or code changes** → hand off to `aisaaskit-dev`, `aisaaskit-loop-growth`, or `aisaaskit-seo-geo`.
- **Quick single-metric read-only status questions** → handle directly via `aisaaskit-intake-triage` (`answer_data`).

## 3. Core Pipeline & Commands

| Step | Topic Mode (`research`) | Competitor Mode (`competitor_research`) |
|---|---|---|
| **1. Ground Baseline** | `aisaaskit project list --env production --json` · `aisaaskit ops memory search --query '<topic>' --env production --json` · `aisaaskit growth diagnose --project <id> --days 28 --env production --json` · `aisaaskit growth seo --project <id> --days 28 --env production --json` | `aisaaskit growth diagnose --project <id> --days 28 --env production --json` · `aisaaskit growth funnel --project <id> --days 28 --env production --json` · `aisaaskit growth seo --project <id> --days 28 --env production --json` · `aisaaskit ops memory search --project <id> --query 'competitor' --env production --json` |
| **2. Zero-Cost Probes** | `aisaaskit discover brief --seed '<topic>' --site-type tool --json` · `aisaaskit discover pain --query '<topic>' --limit 10 --json` + 2–3 primary docs/pricing/policy sources | `aisaaskit discover spy --url 'https://<competitor-domain>' --json` · `aisaaskit discover serp --query '<target-keyword>' --json` (0 credits before paid tools) |
| **3. Structured Output** | Executive Verdict (`Go/Watch/No-Go`), Comparison Table, Risks & Redlines, Top 3 prioritized next steps | 6-Dimension Competitor vs. Us Gap Matrix + 3–5 concrete `P0–P2` counter-moves |
| **4. Human Gate** | Return `resolution: "needs_review"` with concrete `next_actions[]` | Return `resolution: "needs_review"` so human approves counter-moves |

## 4. References (Load On Demand)
- Detailed Topic Mode procedure, source cross-check rules & synthesis template: [references/topic-mode.md](./references/topic-mode.md)
- Detailed Competitor Mode 6-dimension teardown checklist & gap matrix template: [references/competitor-mode.md](./references/competitor-mode.md)
- Daemon JSON, Host-2PC, shell quoting & Vault credential contract (`resolution: "needs_review"`): [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Strictly Read-Only (Zero Side Effects)**: NEVER edit code, commit to site repos, alter production D1/DNS/billing, post externally, or deploy.
2. **Modern Telemetry & Zero-Cost First**: Read own-site baselines exclusively via the `growth` CLI (`diagnose`/`funnel`/`seo`); run zero-cost `discover spy` / `serp` / `pain` before proposing any paid query.
3. **Zero Fabrication**: Every price, policy limit, or benchmark must cite a live CLI readout or dated primary source; label missing data `unverified`.
4. **Always Return `needs_review`**: Never auto-implement findings inside a research ticket; stop at human review (`S4`).
