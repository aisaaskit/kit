---
name: aisaaskit-project-lifecycle
description: "[L0 Entry] Primary single-project lifecycle router (S0-S5) for Solo Local or Console Connected mode: where to start, next command, stage check, sandbox graduation, launch, and cold-start growth. Not for platform SDK/Skill ops or Wiki curation (aisaaskit-platform-evolve)."
---

# AISaaS Single-Project Lifecycle (`aisaaskit-project-lifecycle`)

> Layer: **L0** · Role: `entry` · Stage: **S0–S5** · First Command: `aisaaskit next --json` (alias `aisaaskit project guide`)

## 1. When to Use
- Starting a session on a single web product (tool, AI tool, SaaS, or game portal) from idea (`S0`) to compounding growth (`S5`).
- Determining which stage a repo is in, which gates remain, and which L1/L2 skill to invoke next—either in **Solo Local** (zero Console login, covers S0–S4 + core S5) or **Console Connected** (`aisaaskit login --json`, adds fleet D1 funnels, 8D diagnosis, experiments, Vault, and cluster ops).

## 2. When NOT to Use (Routing)
- **Maintaining the AISaaS SDK, CLI, templates, Patrol daemon, bundled skills, or fleet `wiki_curate`** → use `aisaaskit-platform-evolve` (`aisaaskit ops meta next`).
- **Front-desk multi-site request triage (answer vs clarify vs dispatch)** → use `aisaaskit-intake-triage`.
- **Deep single-stage execution** → jump directly to the stage skill (`aisaaskit-site-discovery`, `aisaaskit-dev`, `aisaaskit-project-walkthrough`, or `aisaaskit-loop-growth`).

## 3. Core Pipeline & Commands

| Stage | Goal & Exit Gate | Primary Commands | Sub-Skills |
|---|---|---|---|
| **S0 · Discovery** | Go/No-Go verdict backed by demand, SERP, domain & Wiki `site/*` dedup | `aisaaskit discover brief '<seed>' --json` | `aisaaskit-site-discovery`, `aisaaskit-research` |
| **S0.5 / S1 · Incubate or Init** | Default to parasitic `/tools/<slug>` on an existing site if overlapping; otherwise scaffold `tool-first`/`game-portal` or adopt | `aisaaskit project init <slug> --template tool-first --json` · `aisaaskit project adopt --dir . --json` | `aisaaskit-dev` |
| **S2 · Build & Gates** | Static build, AppGraph, credits-cron, UI craft, and SSR/SEO checks green | `aisaaskit project verify --dir . --json` · `aisaaskit project qa seo --dir . --json` | `aisaaskit-dev`, `aisaaskit-ui-craft`, `aisaaskit-seo-geo` |
| **S3 · Sandbox QA** | Pass all 7 Sandbox Graduation gates on `*.workers.dev` before domain buy | `aisaaskit project deploy plan --env sandbox --dir . --json` · `aisaaskit project deploy push --env sandbox --plan latest --verify --dir . --json` · `aisaaskit project qa walkthrough --env sandbox --browser --dir . --json` · `aisaaskit project qa billing --mode sandbox --dir . --json` | `aisaaskit-project-walkthrough`, `aisaaskit-ui-craft` |
| **S4 · Prod Launch** | Custom domain live, `/api/health` green, 1P `/e`, Cron & IndexNow active | `aisaaskit project deploy plan --env production --dir . --json` · `aisaaskit project deploy push --env production --plan latest --verify --yes --dir . --json` · `aisaaskit project deploy verify --env production --dir . --json` · `aisaaskit doctor --scope telemetry --env production --dir . --json` · `aisaaskit growth indexnow --project <id> --urls <url> --env production --json` | `aisaaskit-dev`, `aisaaskit-seo-geo` |
| **S5 · Growth Loop** | Tiered growth: 0–100 UV cold start, 100–1000 UV conversion, 1000+ UV scale (full tier commands in references) | `aisaaskit growth promote kit --dir . --json` · `aisaaskit growth diagnose --project <id> --env production --json` · `aisaaskit growth economics --project <id> --env production --json` | `aisaaskit-loop-growth`, `aisaaskit-seo-geo` |

## 4. References (Load On Demand)
- S1 template/monetization matrices, S3 Sandbox-to-Production Graduation Scorecard, and full S5 traffic-tier CLI playbooks: [references/decision-trees-and-scorecard.md](./references/decision-trees-and-scorecard.md)
- Complete 14-skill catalog by `L0`/`L1`/`L2` layer and 4 role groups: [references/skill-catalog-by-role.md](./references/skill-catalog-by-role.md)

## 5. Hard Invariants
1. **First Command Rule**: Run `aisaaskit next --json` first (100% local, zero network calls) instead of guessing project stage.
2. **Validate Before Domain Spend**: Complete S3 Sandbox QA on `*.workers.dev` and pass all 7 Graduation Scorecard gates (including Paywall Tightness and Endogenous Distribution) before buying a custom domain or launching S4.
3. **Mode Fidelity**: Keep S0–S4 fully runnable in Solo Local mode; require `aisaaskit login --json` only for Console-connected fleet telemetry, experiments, and Vault secrets.
4. **Vertical Opt-In**: Load `aisaaskit-game-release` only for HTML5/CN mini-game portals and `aisaaskit-ml-loop` only for 3–5B small-model distillation.
5. **Week-1 Flagship Snapshots**: In S4/S5 cold-start Week 1, pre-run 3–5 real flagship-company snapshots (`/s/` or `/r/`) for outreach icebreaking to validate `first_value_rate` (see references).
