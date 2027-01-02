# Archetype Growth Playbooks & D1 Forensic Hygiene Filters (Level 3 Reference)

Resolve `--project <id>` via `aisaaskit project list --env production --json` and inspect `.aisaas/state/growth-ledger.json` + `aisaaskit ops memory search --project <id> --env production --json`.

| Archetype | Runtime | QA Marker | Primary Conversion Levers |
|---|---|---|---|
| **Tool-First SaaS** | `tool-first` (`@aisaaskit/kit`) | `?utm_source=qa` + `X-AISaaS-QA: 1` | Above-the-fold zero-login workbench -> `2b` result -> Capability Ladder / Pro |
| **AI Credits Workbench** | `tool-first` + `kit/credits` | `?utm_source=qa` + `X-AISaaS-QA: 1` | Welcome credits preview -> masked high-value output -> packs & subscription ladder |
| **HTML5 Game Portal** | `game-portal` + `game-sdk` | `?utm_source=qa` + `X-AISaaS-QA: 1` | SSR entry -> Play Now boot -> Play Next loop & single ad-provider fill |
| **Adopted Legacy Site** | `adopted` Worker / static | `?utm_source=qa` or `/?internal=1` | SSR Answer Capsules, pos 4–20 CTR lift, internal links to interactive tools |

- **D1 Read-Only Hygiene (`SELECT` Only)**: Exclude `is_qa = 1`, `utm_source IN ('qa', 'validation')`, `<2s` bot bounces, and synthetic monitors. Cross-check billing tables via `aisaaskit project db query --project <id> --env production --sql "SELECT id, status FROM subscriptions LIMIT 10" --json` (never `UPDATE`/`DELETE`/`DROP`). Segment game telemetry (`game_loaded`, `game_ready`, `game_started`, `play_next`) by viewport & source excluding `utm_source = 'qa'`.
- **CLI Helpers**: `aisaaskit growth diagnose --project <id> --days 7 --env production --json` · `aisaaskit growth economics --project <id> --days 7 --env production --json` · `aisaaskit discover spy --url "https://example.com" --json` · `aisaaskit project qa smoke --project <id> --env production --all-pages --json`.
