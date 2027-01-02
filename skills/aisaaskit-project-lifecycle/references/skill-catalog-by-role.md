# Bundled Skill Catalog by Layer & Role Group

All 14 bundled `aisaaskit-*` skills follow 3 layers (`L0`/`L1`/`L2`) and 4 role groups (`entry`, `project_pipeline`, `platform_ops`, `specialist`). Inspect anytime via `aisaaskit skill list --json`.

| Skill | Layer | Role | Stage / Loop | Purpose |
|---|---|---|---|---|
| `aisaaskit-project-lifecycle` | L0 | `entry` | S0–S5 | Single-project entry router (Solo Local / Console Connected) paired with `aisaaskit next` |
| `aisaaskit-platform-evolve` | L0 | `entry` | M0–M4 (`L4_meta_evolve`) | Platform self-evolution, `wiki_curate`, blind replay, A4 promotion & skill rollback |
| `aisaaskit-site-discovery` | L1 | `project_pipeline` | S0–S0.5 | Opportunity Radar, 4-kw KD + `delivery_fit`, SERP/paywall spy, smoke-test, keyword lock & Wiki dedup |
| `aisaaskit-dev` | L1 | `project_pipeline` | S1–S4 | Init/adopt, `@aisaaskit/kit@0.8.x` wiring, SDK governance, AppGraph verify & Cloudflare deploy |
| `aisaaskit-project-walkthrough` | L1 | `project_pipeline` | S3–S4 | AppGraph-targeted (`--affected-by latest`), QA-isolated tri-viewport browser & billing/MCP QA |
| `aisaaskit-loop-growth` | L1 | `project_pipeline` | S5 (`L3_saas_growth_conversion`) | 2-Stage Growth Sprints, 8D audits, D1 forensics, publishing/outreach & 14d experiments |
| `aisaaskit-intake-triage` | L1 | `platform_ops` | Ops | Front-desk intake routing (`answer_data` / `clarify` / `dispatch`) across Feishu, Console & CLI |
| `aisaaskit-loop-qa` | L1 | `platform_ops` | Ops (`L1_saas_qa_repair`) | Single-site bug triage, isolated worktree fix, Sandbox verification & governed release |
| `aisaaskit-loop-sdk` | L1 | `platform_ops` | Ops (`L2_sdk_cli_qa_repair`) | `@aisaaskit/*` SDK, CLI, template & plugin contract audits and canary rollouts |
| `aisaaskit-ui-craft` | L2 | `specialist` | S2–S3 (`guard`) | Domain Profiles, Design Brief, archetypes, anti-slop, AI imagery & blind 8-Dim PNG gate |
| `aisaaskit-seo-geo` | L2 | `specialist` | S2–S4 (`guard`) | Zero-JS SSR, Schema/`VideoObject`, FAQ parity, IndexNow, Bing, `/llms*.txt` & OpenSEO caps |
| `aisaaskit-research` | L2 | `specialist` | S0/S5 (`extension`) | Read-only topic feasibility (`topic`) & 6D competitor teardowns (`competitor`) |
| `aisaaskit-game-release` | L2 | `specialist` | S2–S4 (`extension`) | HTML5 portal & CN mini-game (`wx`/`tt`/`xhs`) 4MB budgets, ad hygiene & A4 publish |
| `aisaaskit-ml-loop` | L2 | `specialist` | S2–S5 (`extension`) | 3–5B small-model flywheel: PII-redacted datasets, rule parity, golden eval, FP8 & canary routing |
