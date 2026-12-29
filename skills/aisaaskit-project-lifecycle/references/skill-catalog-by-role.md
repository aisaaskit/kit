# Bundled Skill Catalog by Layer & Role Group

All 14 bundled AISaaS skills use canonical `aisaaskit-*` naming, strict 3-layer taxonomy (`L0` / `L1` / `L2`), and 4 role groups (`entry`, `project_pipeline`, `platform_ops`, `specialist`).

Inspect live metadata anytime via `aisaaskit skill list --json` or filter with `--role <group>` / `--layer <L0|L1|L2>`.

## 1. L0 · Entry Routers (`role_group: entry` · 2)

| Skill | Layer | Stage | Loop | Purpose |
|---|---|---|---|---|
| `aisaaskit-project-lifecycle` | L0 | S0–S5 | — | Single-project entry: Solo Local & Console Connected 6-stage lifecycle paired with `aisaaskit next` |
| `aisaaskit-platform-evolve` | L0 | M0–M4 | `L4_meta_evolve` | Platform self-evolution entry, fleet `wiki_curate` governance & Loop 4 meta-optimizer (`ops meta next`, `ops meta gate`, blind replay, A4 promotion & skill rollback) |

## 2. L1 · Project Pipeline (`role_group: project_pipeline` · 4)

| Skill | Layer | Stage | Loop | Purpose |
|---|---|---|---|---|
| `aisaaskit-site-discovery` | L1 | S0 | — | Pre-build S0 commercial feasibility, Console Vault OpenSEO keyword clusters, SERP/paywall spy, domain check, and Wiki `site/*` dedup + Pre-Mortem brief |
| `aisaaskit-dev` | L1 | S1–S4 | — | Init/adopt, capability wiring, SDK dual-line governance, AppGraph verification, and gated deploy |
| `aisaaskit-project-walkthrough` | L1 | S3–S4 | — | AppGraph-targeted (`--affected-by latest`), QA-isolated tri-viewport browser & business-journey walkthroughs |
| `aisaaskit-loop-growth` | L1 | S5 | `L3_saas_growth_conversion` | 8-dimension growth diagnosis, D1 funnel forensics, SEO/GEO acquisition, unit economics, and 14-day experiments |

## 3. L1 · Platform Operations (`role_group: platform_ops` · 3)

> Power multi-site Console fleets, automated patrol loops, and SDK maintenance.

| Skill | Layer | Scope | Loop | Purpose |
|---|---|---|---|---|
| `aisaaskit-intake-triage` | L1 | Ops | — | Front-desk intake routing (`answer_data` / `clarify` / `dispatch`) across Feishu, Console, and CLI |
| `aisaaskit-loop-qa` | L1 | Ops (Loop 1) | `L1_saas_qa_repair` | Closed-loop single-site defect triage, isolated worktree repair, sandbox verification, and A1–A4 release |
| `aisaaskit-loop-sdk` | L1 | Ops (Loop 2) | `L2_sdk_cli_qa_repair` | `@aisaaskit/{core,contracts,kit,agent,game-sdk,extractors}` / CLI / template contract audits and canary SDK rollouts |

## 4. L2 · Specialists & Extensions (`role_group: specialist` · 5)

| Skill | Layer | Stage | Kind | Purpose |
|---|---|---|---|---|
| `aisaaskit-ui-craft` | L2 | S2–S3 | `guard` | Architectural spaciousness, layout archetypes, anti-AI-slop rules, AI imagery, and multimodal screenshot critique |
| `aisaaskit-seo-geo` | L2 | S2–S4 | `guard` | Zero-JS SSR first paint, canonical/hreflang, FAQ JSON-LD parity, CLS guards, GEO levers, and IndexNow |
| `aisaaskit-research` | L2 | S0 / S5 | `extension` | Dual-mode read-only research: deep topic/market/policy synthesis (`topic`) & competitor teardowns (`competitor`) |
| `aisaaskit-game-release` | L2 | S2–S4 (Game) | `extension` | HTML5 portal & CN mini-game (WeChat/Douyin/XHS) 4MB budgets, ad hygiene, and policy-gated publishing |
| `aisaaskit-ml-loop` | L2 | S2–S5 (ML) | `extension` | 3–5B vertical small-model flywheel: dataset curation, TS/Python rule parity, eval, and canary routing |
