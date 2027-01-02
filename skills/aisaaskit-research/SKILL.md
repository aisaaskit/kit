---
name: aisaaskit-research
description: "[L2 Specialist] Dual-mode read-only research: deep topic, pricing, market & policy feasibility synthesis (topic mode) and 6D competitor teardowns & paywall gap analysis (competitor mode). Zero code edits; not for S0 domain/Wiki init (aisaaskit-site-discovery)."
---

# AISaaS Deep Topic & Competitor Research (`aisaaskit-research`)

> Layer: **L2** · Role: `specialist` · Stage: **S0 / S5 (Read-Only)** · Kind: `extension` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- **Topic Mode (`research`)**: Technical, market, pricing, or policy feasibility synthesis with multi-source comparisons and `Go / Watch / No-Go` verdicts.
- **Competitor Mode (`competitor_research`)**: 6-dimension teardowns (positioning, pricing/paywall, UX funnel, SEO/GEO, tech stack, `P0–P2` counter-moves) against our live baseline.

## 2. When NOT to Use (Routing)
- S0 new-site discovery/domain/Wiki brief → `aisaaskit-site-discovery`; Fleet `wiki_curate` → `aisaaskit-platform-evolve`; Implementing approved changes → `aisaaskit-dev`/`aisaaskit-loop-growth`/`aisaaskit-seo-geo`; Quick read-only metrics → `aisaaskit-intake-triage`.

## 3. Core Pipeline & Commands

| Step | Topic Mode (`research`) | Competitor Mode (`competitor_research`) |
|---|---|---|
| **1. Ground** | `aisaaskit project list --env production --json` · `aisaaskit ops memory search --query '<topic>' --env production --json` · `aisaaskit growth diagnose --project <id> --days 28 --env production --json` · `aisaaskit growth seo --project <id> --days 28 --env production --json` | `aisaaskit growth diagnose --project <id> --days 28 --env production --json` · `aisaaskit growth funnel --project <id> --days 28 --env production --json` · `aisaaskit growth seo --project <id> --days 28 --env production --json` · `aisaaskit ops memory search --project <id> --query 'competitor' --env production --json` |
| **2. Zero-Cost Probes** | `aisaaskit discover brief --seed '<topic>' --site-type tool --json` · `aisaaskit discover pain --query '<topic>' --limit 10 --json` + 2–3 primary docs/pricing sources | `aisaaskit discover spy --url 'https://<competitor-domain>' --json` · `aisaaskit discover serp --query '<target-keyword>' --json` (0 credits before paid tools) |
| **3. Output** | Executive Verdict (`Go/Watch/No-Go`), Comparison Table, Risks & Top 3 next steps | 6-Dimension Gap Matrix + 3–5 prioritized `P0–P2` counter-moves |
| **4. Gate** | Return `resolution: "needs_review"` with `next_actions[]` | Return `resolution: "needs_review"` for human approval |

## 4. References (Load On Demand)
- Topic Mode workflow & synthesis template: [references/topic-mode.md](./references/topic-mode.md)
- Competitor Mode 6D teardown & gap template: [references/competitor-mode.md](./references/competitor-mode.md)
- Daemon JSON & Vault contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Strictly Read-Only**: Never edit code, commit, mutate prod D1/DNS/billing, post externally, or deploy.
2. **Zero-Cost First**: Read own-site baselines via `growth` CLI (`diagnose`/`funnel`/`seo`); run `discover spy`/`serp`/`pain` before paid queries.
3. **Zero Fabrication**: Cite live CLI outputs or dated primary sources; label missing facts `unverified`.
4. **Always `needs_review`**: Never auto-implement findings inside a research ticket (`S4`).
