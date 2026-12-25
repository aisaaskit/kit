---
name: aisaaskit-dev
description: End-to-end L1 workflow for initializing, adopting, wiring capabilities, enforcing dual-line SDK version governance, verifying AppGraph contracts, and safely deploying an AISaaS Cloudflare application.
---

# AISaaS Development Workflow (L1)

Use this workflow when scaffolding a new AISaaS product, adopting an existing site, wiring standard capabilities, upgrading SDK versions, or shipping a verified release.

## Hard Rules
1. **Read Before Acting**: Run `aisaaskit wiki query "<topic>" --env production --json` to check known `pitfall/*` & `playbook/*` before scaffolding, editing, or deploying.
2. Discover command parameters on demand via progressive schema (`aisaaskit schema --json` -> `aisaaskit schema <domain> --json` -> `aisaaskit schema "<full path>" --compact --json`) and always pass `--json`.
3. Target apps concurrency-safely via `aisaaskit project link --scan ~/repos --json` and explicit `--project <id>` (never mutable `cd` loops).
4. **Action-First Ship Rule**: For already-authorized sites with tests + browser walkthrough green and no destructive DB/DNS/live-pricing/new-domain changes, generate `--plan <plan_id>`, deploy directly, verify live, and log the rollback version ID without hesitating. Stop for human takeover ONLY on Objective Blockers (`O1–O4`, e.g., missing OAuth/secret) or Subjective Gates (`S1–S4`: destructive DB, DNS, live pricing, new domain purchase/launch).
5. Never skip `aisaaskit project graph diff`, `aisaaskit project verify`, `aisaaskit env check`, or local browser walkthrough before deployment (plus `aisaaskit qa billing` / `qa mcp` when `billing` or `mcp-server` is enabled).
6. Enforce dual-line SDK version governance (`@aisaaskit/cli`, `@aisaaskit/core`, `@aisaaskit/kit`) via `aisaaskit doctor`, `aisaaskit update`, and `aisaaskit project upgrade`.
7. **Billing, Credits & Cutover Redlines**: Keep `credits_pack` unit price `>=` monthly subscription unit price (never invert MRR); never make exhausted paid accounts worse than free users; wire hourly `triggers.crons` + `scheduled()` (`ledger.runMaintenance()`) whenever Credits Ledger is enabled; before cutting over a reused production D1, inspect `sqlite_master` / `PRAGMA table_info` / `d1_migrations` and rename colliding legacy tables (`legacy_v1_*`) non-destructively (never `DROP`).

## Decision Tree & Ordered Sequence
0. **Auth Preflight & Discovery**:
   - Check auth: `aisaaskit whoami --env production --json` (and `sandbox`); run `aisaaskit login --env <env>` if unauthenticated.
   - Link/inspect fleet: `aisaaskit project list --env production --json`. For brand-new sites, run `aisaaskit-site-discovery` (`aisaaskit discover brief --seed "<niche>" --json` + `aisaaskit discover spy`) first.
1. **Bootstrap, Adopt, Design Spec & Wire Capabilities**:
   - New app: `aisaaskit project init <name> --template tool-first --dir <path> --json` then `aisaaskit project link --project <id> --dir <path> --json`.
   - Existing app preview: `aisaaskit project adopt --dir <path> --dry-run --json`.
   - **Pre-UI Design Spec, Archetype & First-Class Visual Asset Gate (`aisaaskit-ui-craft`)**: Before writing custom UI code, load `aisaaskit-ui-craft` to lock: (a) Layout Archetype (`Studio / Workbench`, `Editorial / Generator`, or `Directory / Portal`) and architectural spaciousness ("专业大气" `py-14`–`py-20` narrative rhythm vs high-density studio workbench, `<=4` header links), and (b) **mandatory bespoke AI image generation** via `image-generator` subagent (Antigravity) or `imagegen` MCP/CLI (Codex/Claude Code) + Node `sharp` WebP/PNG conversion — shipping Square Brand Emblem (`favicon-32x32.png`, `apple-touch-icon.png`, `favicon.svg`), `1200×630` Social OG (`og-image.png`/`.webp`, zero `/preview-placeholder.svg`), and 1–2 art-directed in-page visuals via `<ResponsivePicture>`.
   - Wire standard capabilities (`auth`, `billing`, `analytics`, `seo`, `ai`, `game`, `ml`, `extractor`): `aisaaskit project add billing --project <id> --json`. Keep Google OAuth as default auth and reuse `@aisaaskit/extractors` instead of hand-rolling scrapers.
2. **SDK Governance & Global Skill Sync**:
   - `aisaaskit doctor --project <id> --json`, `aisaaskit doctor --scope skills --json`, `aisaaskit skill install --global --agent all --json`, `aisaaskit project upgrade --project <id> --dry-run --json`.
3. **AppGraph, UI Polish & Pre-Deploy Walkthrough**:
   - `aisaaskit project graph export --project <id> --json`, `aisaaskit project graph diff <base-graph.json> <head-graph.json> --json` (exit `7` blocks breaking changes), `aisaaskit project graph push --project <id> --env sandbox --json`.
   - `aisaaskit project verify --project <id> --json` and local auto-serve walkthrough with screenshots: `aisaaskit qa walkthrough --project <id> --serve --browser --all-pages --screenshots-dir .aisaas/screenshots --json`.
   - **UI Craft & Multimodal Visual Critique (`aisaaskit-ui-craft`)**: Inspect actual `1024px`, `1280px`, and `390px` screenshot PNGs via `read_file` for header overlap, clipping, architectural spaciousness & visual hierarchy, above-the-fold density, bespoke visual asset integration (zero gibberish text / zero `preview-placeholder.svg`), and demo smell before deploying.
4. **Env Provisioning, DB Migrate & Deploy**:
   - `aisaaskit env provision --project <id> --env sandbox --dry-run --json`, `aisaaskit env check --project <id> --env sandbox --json`, `aisaaskit db migrate --project <id> --env sandbox --dry-run --json`.
   - `aisaaskit deploy plan --project <id> --env sandbox --json`, `aisaaskit deploy push --project <id> --env sandbox --plan <plan_id> --verify --json`, `aisaaskit deploy verify --project <id> --env sandbox --json`.

## Level 3 References (Read On Demand)
- Full dual-line SDK governance, `@aisaaskit/kit@0.3.x` subpaths, Google OAuth & `@aisaaskit/extractors` rules, visual asset/UI polish gate, Cloudflare auth fallback, secrets/DB/deploy redline matrix & platform friction reporting: [references/deploy-and-sdk-gates.md](./references/deploy-and-sdk-gates.md).

## Cross-Agent Handoff & Credential Contract
- Inherit `verified_facts` / `completed_steps` from ticket memory; never repeat `dead_ends`; resolve shared fleet secrets (`paddle_sandbox_api_key`, `paddle_live_api_key`, `google_login_oauth_client`, `mcp_registry_ed25519_*`, `devto_api_key` — see `references/deploy-and-sdk-gates.md` §6) via Console vault (`aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"` or `POST /v1/control/credentials/resolve`) BEFORE escalating O3; never print plaintext secrets.
- When invoked by the autonomous daemon, conclude with strict JSON (`verdict`, `resolution`, `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, `evidence_refs[]`).
