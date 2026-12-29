# Archetype Growth Playbooks & D1 Forensic Hygiene Filters (Level 3 On-Demand)

When running Loop 3 (`aisaaskit-loop-growth`) on a linked AISaaS site, resolve its `--project <id>` via `aisaaskit project list --env production --json` and inspect its local change ledger (`.aisaas/state/growth-ledger.json`) alongside project operational memories (`aisaaskit ops memory search --project <id> --env production --json`).

## Archetype Routing & QA Traffic Markers

| Archetype | Template / Runtime | Required QA Marker | Primary Conversion & Monetization Levers |
|---|---|---|---|
| **Tool-First SaaS** | `tool-first` (`@aisaaskit/kit`) | `?utm_source=qa` + `X-AISaaS-QA: 1` | Above-the-fold zero-login workbench -> sample/first value -> export/batch/API or Pro upgrade |
| **AI Credits Workbench** | `tool-first` + `@aisaaskit/kit/credits` | `?utm_source=qa` + `X-AISaaS-QA: 1` | Welcome credits preview -> masked high-value result -> repeatable credit packs & subscription ladder |
| **HTML5 Game Portal** | `game-portal` + `@aisaaskit/game-sdk` (`aisaaskit-game-release`) | `?utm_source=qa` + `X-AISaaS-QA: 1` | Category/guide SSR entry -> Play Now canvas boot -> Play Next internal loop & ad/rewarded fill |
| **Adopted Legacy Site** | `adopted` Worker / static site | `?utm_source=qa` or `/?internal=1` | SSR Answer Capsules, positions 4–20 CTR lift, internal links to interactive tools |

## D1 Non-QA Forensic Hygiene Filters (Read-Only `SELECT` Only)
- **Standard `@aisaaskit/kit` Event Tables**: exclude `is_qa = 1`, `utm_source IN ('qa', 'validation')`, headless preview crawlers (`<2s` single-event bot bounces), and known synthetic monitor user-agents.
- **Credits & Commerce Tables**: cross-check `users`, `credit_grants`, `credit_ledger`, and `subscriptions` via `aisaaskit project db query --project <id> --env production --sql "SELECT id, status FROM subscriptions LIMIT 10" --json` (strictly read-only `SELECT`; never `UPDATE`/`DELETE`/`DROP`).
- **Game Portal Telemetry**: segment `game_loaded`, `game_ready`, `game_started`, and `play_next` events by device viewport (`desktop` vs `mobile`) and traffic source while excluding `utm_source = 'qa'`.

## Standard CLI Diagnostic Helpers (Zero External Scripts)
- App baseline & 8D diagnosis: `aisaaskit growth diagnose --project <id> --days 7 --env production --json`
- Unit economics & margin guard: `aisaaskit growth economics --project <id> --days 7 --env production --json`
- Zero-cost competitor structural probe: `aisaaskit discover spy --url "https://example.com" --json`
- Deterministic SSR & SEO smoke: `aisaaskit project qa smoke --project <id> --env production --all-pages --json`
