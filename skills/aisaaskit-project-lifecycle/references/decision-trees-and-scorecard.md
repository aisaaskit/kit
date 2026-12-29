# Decision Trees & Sandbox Graduation Scorecard

Load this reference during **S0.5 (Parasitic Validation)**, **S1 (Architecture & Scaffolding)**, **S3 (Sandbox Graduation)**, or **S5 (Growth Tier Selection)**.

## 1. S0.5 Parasitic Validation & S1 Template Decision Matrix

**Default to S0.5 Parasitic Validation before minting a standalone domain**: whenever a new tool overlaps an existing production site's audience or has unproven willingness-to-pay, ship it first as `/tools/<slug>` on an existing high-DR production site (`MERGE_INTO:<site>`) to inherit domain authority, analytics, and Paddle/Stripe checkout. Only graduate to standalone `project init` + custom domain after real organic clicks + `upgrade_intent` events (and only when fewer than 3 active commercial production sites sit at `$0` revenue).

| Situation | Recommended Path | Command |
|---|---|---|
| **S0.5 · Overlapping audience or unproven WTP** | Parasitic incubation as `/tools/<slug>` on an existing production site (`MERGE_INTO:<site>`); zero new domain spend | `aisaaskit project list --env production --json` · ship route in existing repo and run `aisaaskit project verify --dir . --json` |
| Net-new validated standalone utility, AI tool, or SaaS app (all S0 kill gates + WIP freeze passed) | `tool-first` template | `aisaaskit project init <slug> --template tool-first --json` |
| Lightweight docs/marketing/content tool without billing boilerplate | `tool-first --minimal` | `aisaaskit project init <slug> --template tool-first --minimal --json` |
| HTML5 browser game portal or CN mini-game hub | `game-portal` template | `aisaaskit project init <slug> --template game-portal --json` |
| Existing Astro, Next, Vite, or Cloudflare Worker repo | Non-invasive adoption | `aisaaskit project adopt --dir . --json` |

## 2. S1 Monetization Archetype Decision Matrix

| Monetization Model | Best Fit | Required Capabilities / Checks |
|---|---|---|
| **Free Tool / Lead-Gen** | Zero-friction utility capturing organic search or feeding a flagship product | Pure SSR + fast interactive core + email capture or cross-product CTA; skip heavy billing |
| **Ads / Sponsorship** | High-volume utility or game portal with low per-session compute cost | Strong Core Web Vitals, zero layout shift (`ResultSpacer`), clean ad hygiene |
| **One-Time Purchase** | Low-frequency (`once_per_year`) utilities, templates, printable packs, lifetime unlock | Checkout + webhook idempotency + `project qa billing --mode sandbox --dir . --json` |
| **Credits + Subscription** | Recurring AI/API-metered tools with variable inference cost (never for `once_per_year` utilities) | Plan-A Credits-First ledger (`@aisaaskit/kit`), monotonic pricing ladder, **mandatory `triggers.crons` + `scheduled()` maintenance** |

## 3. S3 Sandbox-to-Production Graduation Scorecard

Do **not** buy a custom domain or deploy to production until a valid **current-version sandbox release** exists and all **7 applicable graduation gates** pass on that exact sandbox release:

| Dimension | Pass Criteria & Applicability | Verification Command / Skill |
|---|---|---|
| **1. Business Journey (Functional)** | Always applicable. Zero 5xx/console errors; primary user flow succeeds end-to-end on deployed sandbox (`?utm_source=qa`) with `required > 0`, `failed = 0`, `runtime_verified = true` | `aisaaskit project qa walkthrough --env sandbox --browser --dir . --json` (`aisaaskit-project-walkthrough`) |
| **2. SEO / GEO & SSR** | Applicable for web apps (N/A only if explicitly declared `api_only` / non-web). Live sandbox SSR first paint, canonical/meta/OG, FAQ JSON-LD parity, and `robots.txt` verified | `aisaaskit project qa seo --url https://<sandbox-domain>/ --env sandbox --dir . --json` (`aisaaskit-seo-geo`) |
| **3. UI Craft & Responsive** | Applicable for web apps (N/A only if `api_only`). Deployed sandbox tri-viewport browser screenshots (`1280x800`, `1024x768`, `390x844`, `screenshots_count > 0`) with zero horizontal overflow or CLS violation. **Automated checks never replace manual human visual review** (remains `pending_human_review` until reviewed) | Inspect `.aisaas/walkthrough/*.png` (`aisaaskit-ui-craft`) |
| **4. Speed & Stability** | Always applicable. Clean `/api/health`, asset bundle parity, and current sandbox deployment readback verified | `aisaaskit project deploy verify --env sandbox --dir . --json` |
| **5. Commercial & Cron** | Applicable if monetized (`billing`/`credits`/`commerce` capability); N/A only for free/lead-gen/ads-only apps with explicit reason. Runtime-verified (`local_miniflare` or `payment_sandbox`, never `--dry-run` preview) checkout, HMAC signature rejection, grant/refund clawback, monotonic ladder, and credits `triggers.crons` | `aisaaskit project qa billing --mode sandbox --dir . --json` + `aisaaskit project verify --dir . --json` |
| **6. Deliverable Output & Paywall Tightness** | Always applicable. Real end-to-end deliverable output verified (not static graph-only checks or empty exports); for commercial apps, verify HTTP `402`/access denial separately from partial export and forbid overly generous welcome credits or unimplemented claims | `aisaaskit project qa walkthrough --env sandbox --browser --dir . --json` + `aisaaskit project qa billing --mode sandbox --dir . --json` |
| **7. Endogenous Distribution Entry** | Applicable for public products (N/A only if explicitly declared private/internal). At least one live built-in loop verified on sandbox: compliant Hosted MCP (`/api/mcp`) OR shareable/embeddable artifact (`?embed=1`, public report/approval link, or attributed export CTA) | `aisaaskit project qa mcp --url https://<sandbox-domain>/api/mcp --json` or verify share/embed loop in `aisaaskit project qa walkthrough --env sandbox --browser --dir . --json` |

### Evidence Binding & Stage Transition Rules (S3 -> S4 -> S5)

- **Strict Version Binding**: Every release and QA evidence record must bind `project_id`, `env`, `release_id`, `commit_sha` (or `build_digest`), `executed_at`, and `verification_scope` (`preview` | `static` | `local_browser` | `local_miniflare` | `sandbox_deployed` | `payment_sandbox` | `production_readback`).
- **Latest Result Wins**: Within the current version/release, a newer failure **always** overrides an older pass. Evidence from another project, an older commit/release, or missing required fields is rejected.
- **No False Graduation Passes**: Never equate top-level `ok=true`, `verdict=inconclusive`, `required=0`, `can_proceed=false`, `runtime_verified=false`, `preview`/`static`-only checks, or 0-screenshot walkthroughs with `sandbox_qa_passed` or S4 production deployment readiness.
- **S5 Entry Gate**: Entering S5 (`S5_GROWTH_LOOP`) requires a valid current-project successful production release **plus** `production_readback` verification (`aisaaskit project deploy verify --env production --dir . --json`). Local standalone (`solo_local`) development remains fully supported throughout S0–S5.

## 4. S5 Growth Tier Action Routing

| Traffic / Revenue Tier | Primary Bottleneck | First Commands to Run |
|---|---|---|
| **0–100 UV (Cold Start)** | Zero authority / `InLinks = 0` / unindexed URLs | `aisaaskit growth promote kit --dir . --json` · `aisaaskit growth promote gap --project <id> --env production --json` · `aisaaskit growth promote radar --dir . --json` · `aisaaskit growth outreach targets --project <id> --env production --json` |
| **100–1000 UV (Conversion)** | Landing-to-activation or activation-to-checkout drop-off | `aisaaskit growth diagnose --project <id> --env production --json` · `aisaaskit growth experiment create --project <id> --hypothesis '<single-variable hypothesis>' --env production --json` |
| **1000+ UV / Revenue (Compounding)** | Margin efficiency, long-tail expansion, retention | `aisaaskit growth economics --project <id> --env production --json` · `aisaaskit growth keyword-expand --project <id> --env production --json` · `aisaaskit growth email campaign --project <id> --kind newsletter --to <emails> --env production --dry-run --json` |

### Cold-Start Week 1 Flagship Snapshots & Persona Hub Graduation

- **Week-1 Flagship Snapshots (S4/S5 Cold Start)**: Immediately after S4 production launch (`0–100 UV`), pre-run **3–5 real flagship-company problem snapshots** on shareable read-only routes (`/s/` or `/r/`) for community and outreach icebreaking. Use these concrete proof artifacts to validate `first_value_rate` with real target buyers before scaling directory submissions or outbound campaigns.
- **Persona Hub `/tools/<slug>` -> S5 Standalone Graduation**: When incubating a utility parasitically under `/tools/<slug>` on an existing Persona Hub (S0.5), graduate to a standalone domain and dedicated S5 loop only after verifying sustained organic clicks, real `first_value` / `upgrade_intent` (or peer-share activation), and `< 3` active `$0`-revenue commercial sites in the fleet.
