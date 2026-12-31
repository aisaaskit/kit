---
name: aisaaskit-project-lifecycle
description: "[L0 Entry] Primary single-project lifecycle router (S0-S5) for Solo Local or Console Connected mode: where to start, next command, stage check, sandbox graduation, launch, and cold-start growth. Not for platform SDK/Skill ops or Wiki curation (aisaaskit-platform-evolve)."
---

# AISaaS Single-Project Lifecycle (`aisaaskit-project-lifecycle`)

> Layer: **L0** · Role: `entry` · Stage: **S0–S5** · First Command: `aisaaskit next --json` (alias `aisaaskit project guide`)

## 1. When to Use
- Driving a single web product (tool, AI tool, SaaS, game portal) from `S0` to `S5`.
- Detecting stage, remaining gates, and next L1/L2 skill in **Solo Local** (zero login, S0–S4 + core S5) or **Console Connected** (`aisaaskit login --json`, adds fleet D1 funnels, 8D diagnosis, experiments, Vault & cluster ops).

## 2. When NOT to Use (Routing)
- **Maintaining the AISaaS SDK, CLI, templates, Patrol daemon, bundled skills, or fleet `wiki_curate`** → use `aisaaskit-platform-evolve` (`aisaaskit ops meta next`).
- **Front-desk multi-site request triage (answer vs clarify vs dispatch)** → use `aisaaskit-intake-triage`.
- **Deep single-stage execution** → jump directly to the stage skill (`aisaaskit-site-discovery`, `aisaaskit-dev`, `aisaaskit-project-walkthrough`, or `aisaaskit-loop-growth`).

## 3. Core Pipeline & Commands

| Stage | Goal & Exit Gate | Primary Commands | Sub-Skills |
|---|---|---|---|
| **S0 · Discovery** | Go/No-Go verdict backed by demand, SERP, domain & Wiki `site/*` dedup | `aisaaskit discover brief '<seed>' --json` | `aisaaskit-site-discovery`, `aisaaskit-research` |
| **S0.5 / S1 · Validate, Incubate or Init** | Parasitic `/tools/<slug>` (`MERGE_INTO:<site>`) if overlapping; else S0.5 Smoke-Test (`lead` + `smoke-test` + `keyword-lock`), then scaffold/adopt | `aisaaskit discover smoke-test lifecycle-tick --dry-run --env production --json` · `aisaaskit discover keyword-lock check --env production --json` · `aisaaskit project init <slug> --template tool-first --json` · `aisaaskit project adopt --dir . --json` | `aisaaskit-site-discovery`, `aisaaskit-dev` |
| **S2 · Build & Gates** | Static build, AppGraph, credits-cron, UI craft, and SSR/SEO checks green | `aisaaskit project verify --dir . --json` · `aisaaskit project qa seo --dir . --json` | `aisaaskit-dev`, `aisaaskit-ui-craft`, `aisaaskit-seo-geo` |
| **S3 · Sandbox QA** | Pass all 7 Sandbox Graduation gates on `*.workers.dev` before domain buy | `aisaaskit project deploy plan --env sandbox --dir . --json` · `aisaaskit project deploy push --env sandbox --plan latest --verify --dir . --json` · `aisaaskit project qa walkthrough --env sandbox --browser --dir . --json` · `aisaaskit project qa billing --mode sandbox --dir . --json` | `aisaaskit-project-walkthrough`, `aisaaskit-ui-craft` |
| **S4 · Prod Launch** | Domain live, `/api/health`, `/e`, Cron, IndexNow, `/reports/index.json`, wake S0.5 leads & `public_listed=1` in `aisaaskit.app/apps` | `aisaaskit project deploy plan --env production --dir . --json` · `aisaaskit project deploy push --env production --plan latest --verify --yes --dir . --json` · `aisaaskit project deploy verify --env production --dir . --json` · `aisaaskit doctor --scope telemetry --env production --dir . --json` · `aisaaskit growth indexnow --project <id> --urls <url> --env production --json` · `aisaaskit growth distribution wake-leads --project <id> --env production --json` | `aisaaskit-dev`, `aisaaskit-seo-geo` |
| **S5 · Growth Loop** | Tiered growth: 0–100 UV cold start, 100–1000 UV conversion, 1000+ UV scale (full tier commands in references) | `aisaaskit growth promote kit --dir . --schedule --json` · `aisaaskit growth publish list --env production --json` · `aisaaskit growth review weekly --dry-run --env production --json` · `aisaaskit growth diagnose --project <id> --env production --json` | `aisaaskit-loop-growth`, `aisaaskit-seo-geo` |

## 4. References (Load On Demand)
- S0.5 validation, S1 matrices, S3 Scorecard, S4 exit checklist & S5 tier playbooks: [references/decision-trees-and-scorecard.md](./references/decision-trees-and-scorecard.md)
- Complete 14-skill catalog by `L0`/`L1`/`L2` layer and 4 role groups: [references/skill-catalog-by-role.md](./references/skill-catalog-by-role.md)

## 5. Hard Invariants
1. **First Command Rule**: Run `aisaaskit next --json` first (100% local, zero network calls) instead of guessing stage.
2. **Validate Before Domain Spend**: Pass S0.5 smoke-test/incubation + all 7 S3 Sandbox Graduation gates on `*.workers.dev` before buying a custom domain or launching S4.
3. **Mode Fidelity**: Keep S0–S4 runnable in Solo Local; require `aisaaskit login --json` only for Console fleet telemetry, experiments & Vault.
4. **Vertical Opt-In**: Load `aisaaskit-game-release` only for HTML5/CN mini-games and `aisaaskit-ml-loop` only for 3–5B small-model distillation.
5. **S4 Exit Reverse-Feed & Lead Wake-Up**: Expose desensitized `/reports/index.json` (flagship samples for `aisaaskit.app/apps`), wake S0.5 seed leads (`growth distribution wake-leads` or `growth email campaign`), and list in `aisaaskit.app/apps` (`public_listed=1`).
