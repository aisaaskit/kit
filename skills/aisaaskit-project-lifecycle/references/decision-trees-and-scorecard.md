# Decision Trees & Sandbox Graduation Scorecard (Level 3 Reference)

Load this reference during **S0.5 (Validation)**, **S1 (Scaffolding)**, **S3 (Sandbox Graduation)**, or **S5 (Growth Tier Routing)**.

## 1. S0.5 Pre-Build Validation & S1 Template Matrix
Never jump straight from an idea to a standalone custom domain. Run zero-domain validation first (`aisaaskit-site-discovery`):
- **Track A — Parasitic Incubation (`MERGE_INTO:<site>`)**: If audience/keywords overlap a live site or WTP is unproven, ship as `/tools/<slug>` under an existing high-DR production site (or fold validated sandbox assets into it). Spin out in S5 only after organic clicks + `upgrade_intent` (and `<3` `$0`-rev prod sites).
- **Track B — Pre-Build Smoke-Test**: Capture vetted leads (`discover lead`), run a 10-min `aisaaskit.app/early-access/<slug>` smoke test (`>=10` outreach touches start 7d clock; pass `>=3–5` sample submissions; cold pages auto-extend), and lock keywords (`discover keyword-lock check`: `app_tool` vs `site_comparison`).

| Situation | Recommended Path | Command |
|---|---|---|
| **S0.5 Track A · Overlap / unproven WTP** | Parasitic `/tools/<slug>` on existing site (`MERGE_INTO:<site>`) | `aisaaskit project list --env production --json` · `aisaaskit project verify --dir . --json` |
| **S0.5 Track B · Net-new niche proof** | 10-min preheat smoke test + dual-track keyword lock | `aisaaskit discover lead list --env production --json` · `aisaaskit discover lead harvest --env production --json` · `aisaaskit discover lead prune-noise --dry-run --env production --json` · `aisaaskit discover smoke-test lifecycle-tick --dry-run --env production --json` · `aisaaskit discover keyword-lock check --env production --json` |
| Validated standalone SaaS/tool | `tool-first` | `aisaaskit project init <slug> --template tool-first --json` |
| Docs/marketing tool without billing | `tool-first --minimal` | `aisaaskit project init <slug> --template tool-first --minimal --json` |
| HTML5 / CN mini-game hub | `game-portal` | `aisaaskit project init <slug> --template game-portal --json` |
| Existing Astro/Next/Vite/Worker repo | Non-invasive adoption | `aisaaskit project adopt --dir . --json` |

## 2. S1 Monetization Archetype Decision Matrix
- **Free Tool / Lead-Gen**: SSR + fast core + email/cross-product CTA (skip heavy billing).
- **Ads / Sponsorship**: High-volume utility or game portal with low compute cost, strong CWV (`ResultSpacer`), single ad provider.
- **One-Time Purchase**: Low-frequency (`once_per_year`) tools, templates, printable packs, lifetime unlock -> checkout + webhook idempotency + `project qa billing --mode sandbox --dir . --json`.
- **Credits + Subscription**: Recurring AI/API-metered tools (never `once_per_year`) -> Plan-A Credits-First (`@aisaaskit/kit`), monotonic ladder, mandatory `triggers.crons` + `scheduled()`.

## 3. S3 Sandbox-to-Production 7-Gate Graduation Scorecard
Do **not** buy a domain or deploy production until all **7 applicable gates** pass on the exact current sandbox release:

| Gate | Pass Criteria | Command / Skill |
|---|---|---|
| **1. Business Journey** | Always applicable. Zero 5xx/console errors; core flow passes on sandbox (`?utm_source=qa`, `required > 0`, `failed = 0`, `runtime_verified = true`) | `aisaaskit project qa walkthrough --env sandbox --browser --dir . --json` (`aisaaskit-project-walkthrough`) |
| **2. SEO / GEO & SSR** | Web apps. Zero-JS SSR, canonical/meta/OG, FAQ JSON-LD parity & `robots.txt` verified | `aisaaskit project qa seo --url https://<sandbox-domain>/ --env sandbox --dir . --json` (`aisaaskit-seo-geo`) |
| **3. UI Craft & Responsive** | Web apps. Tri-viewport PNGs (`1280x800`, `1024x768`, `390x844`, `screenshots_count > 0`), zero overflow/CLS; blind 8-Dim review `>=4/5` (`pending_human_review` until reviewed) | Inspect `.aisaas/walkthrough/*.png` (`aisaaskit-ui-craft`) |
| **4. Speed & Stability** | Always applicable. Clean `/api/health`, bundle parity & sandbox deployment readback | `aisaaskit project deploy verify --env sandbox --dir . --json` |
| **5. Commercial & Cron** | Monetized apps. Runtime-verified (`local_miniflare`/`payment_sandbox`, never `--dry-run`) HMAC, grant/refund clawback, monotonic ladder & credits `triggers.crons` | `aisaaskit project qa billing --mode sandbox --dir . --json` + `aisaaskit project verify --dir . --json` |
| **6. Deliverable & Paywall** | Always applicable. Real end-to-end deliverable; separate `402` check vs partial export; no overly generous welcome credits | `project qa walkthrough` + `project qa billing` |
| **7. Endogenous Distribution** | Public apps. Live Hosted MCP (`/api/mcp`) OR shareable/embeddable artifact (`?embed=1`, public report/approval link) | `aisaaskit project qa mcp --url https://<sandbox-domain>/api/mcp --json` |

### Evidence Binding & S4 Exit Checklist
- **Strict Version Binding**: Bind `project_id`, `env`, `release_id`, `commit_sha`/`build_digest`, `executed_at`, and `verification_scope`; latest failure always overrides older pass; never equate `verdict=inconclusive`, `required=0`, `preview`-only, or 0-screenshot runs with graduation.
- **S5 Entry & S4 Exit Checklist**: Requires live production readback (`project deploy verify --env production`) PLUS:
  1. **Expose `/reports/index.json`**: 3–5 PII-scrubbed flagship sample reports (keep raw `/s/:token` & `/r/:token` `noindex, nofollow`).
  2. **Wake S0.5 Leads**: `aisaaskit growth distribution wake-leads --project <id> --env production --json` (or `aisaaskit growth email campaign --project <id> --kind welcome --to <emails> --env production --dry-run --json`).
  3. **Directory Listing**: Mark production project `public_listed=1` for `aisaaskit.app/apps`.

## 4. S5 Growth Tier Action Routing
| Tier | Bottleneck | First Commands |
|---|---|---|
| **0–100 UV (Cold Start)** | Zero authority / unindexed URLs | `aisaaskit growth promote kit --dir . --schedule --json` · `aisaaskit growth publish adapters --env production --json` · `aisaaskit growth publish list --env production --json` · `aisaaskit growth promote gap --project <id> --env production --json` · `aisaaskit growth promote radar --dir . --json` · `aisaaskit growth outreach targets --project <id> --env production --json` |
| **100–1000 UV (Conversion)** | Activation or checkout drop-off | `aisaaskit growth review weekly --dry-run --env production --json` · `aisaaskit growth diagnose --project <id> --env production --json` · `aisaaskit growth experiment create --project <id> --hypothesis '<single-variable hypothesis>' --env production --json` |
| **1000+ UV (Compounding)** | Margin, long-tail SEO, retention | `aisaaskit growth economics --project <id> --env production --json` · `aisaaskit growth keyword-expand --project <id> --env production --json` · `aisaaskit growth email campaign --project <id> --kind newsletter --to <emails> --env production --dry-run --json` |

*(For full Multi-Platform Publish Queue `schedule`/`approve`/`cancel`/`run-due`, 2-Stage Growth Sprint & Week-1 snapshots, load `aisaaskit-loop-growth`.)*
