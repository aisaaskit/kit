# Growth Operations, 8-Dimension Diagnosis & D1 Funnel Forensics (Level 3 Reference)

Load this reference during Loop 3 (`aisaaskit-loop-growth`) fleet audits, single-site 8-dimension diagnoses, D1 non-QA session forensics, distribution campaigns, or experiment evaluations.

## 0. Auth Preflight & Concurrency-Safe Targeting
- Run `aisaaskit whoami --env <env> --json` (`production` / `sandbox`) before remote reads/writes; never report `AUTH_REQUIRED` / `AUTH_REQUIRED_LOCAL_ONLY` fallback data as live Control Plane state.
- Link local repos once via `aisaaskit project link --scan ~/repos --json` and always pass explicit `--project <id>`.

## 1. Full-Picture Fleet Audit & 8-Dimension Diagnosis (Blind-Spot Gate)
Never propose optimizations from top-line UV/GSC totals alone. Review all **8 dimensions** together and explicitly disclose `data_coverage.blind_spots`:
1. Traffic & channel conversion
2. AI referrals & single-page concentration risk
3. Funnel dropoffs & tracking inversions (`downstream > upstream`)
4. Landing page conversion leaks
5. Google/Bing indexing & high-rank zero-click GSC queries (`position <= 15`, `clicks == 0`; respect 48h GSC lag)
6. MCP & browser extension adoption
7. 4-layer unit economics (MRR, Gross, Net, Contribution Margin), SaaS/AdSense/Adsterra revenue & distribution assets
8. Native 1P device/segment splits

Key CLI commands:
- Fleet portfolio audit & triage:
  - `aisaaskit project list --env production --json`
  - `aisaaskit growth audit --days 7 --digest --triage --env production --json`
- Sync health & on-demand backfill (never act on conversion drops while watermarks are stale or tracking inversions fire):
  - `aisaaskit growth sync status --project <id> --env production --json`
  - `aisaaskit growth sync run --env production --days 7 --json`
- Single-app diagnosis & orthogonal breakdowns:
  - `aisaaskit growth diagnose --project <id> --days 7 --env production --json`
  - `aisaaskit growth diagnose --project <id> --since latest_change --env production --json`
  - `aisaaskit growth funnel --project <id> --days 28 --env production --json`
  - `aisaaskit growth breakdown --project <id> --by <query|page|source|ai|device|game|mcp|error> --days 7 --env production --json`
- Dispatchable action-center alerts & ticket closure:
  - `aisaaskit ops ticket list --dispatchable --env production --json`
  - `aisaaskit ops ticket close <act_id> --reason dismissed --note "<rationale>" --env production --json`

## 2. Direct D1 Non-QA Session-Trail Forensics (5–10 Real Visitors)
Aggregate funnel counts hide *why* visitors drop off. Before editing conversion UI/APIs:
1. Sample **5–10 recent real (non-QA, non-bot)** sessions around the sharpest macro cliff via strictly read-only `SELECT` queries (never `DELETE`/`UPDATE`/`DROP`; see `references/site-profiles-index.md` for per-site D1 hygiene filters).
2. Order each session chronologically (`ts ASC`) and extract: entry/intent (landing, referrer/UTM, viewport), event timing (landing → action → result → CTA/exit), friction signals (error codes, HTTP `429`, timeouts, scroll depth at exit), and repeat/fast-tool behavior.
3. Write the **3-line forensic chain** before coding:
   - **Observed Macro Cliff**: `<step A> -> <step B> (<X>% drop over Nd)`
   - **Session-Trail Evidence**: `<K>/<N> real sessions hit <exact sequence / error / scroll depth>`
   - **Minimal Fix + Verification Metric**: `<smallest UI/API change>` -> `<expected_metric>` (`up|down`)
4. If the drop is low sample size, an active observation window, or a transient upstream blip, record the finding and do **not** ship speculative code.

## 3. SEO/IndexNow, Unit Economics, Distribution & Promotion
- Indexing & IndexNow (preview with `--dry-run` first):
  - `aisaaskit growth seo --project <id> --days 28 --env production --json`
  - `aisaaskit growth indexnow --project <id> --env production --urls https://<domain>/,https://<domain>/pricing --key <key> --dry-run --json`
- 4-layer unit economics & maintenance freeze:
  - `aisaaskit growth economics --project <id> --days 7 --env production --json`
  - `aisaaskit growth economics --env local --json`
  - `aisaaskit project freeze --project <id> --env production --reason "<window>" --json`
- Distribution & A4-gated creator promotion:
  - `aisaaskit growth distribution list --project <id> --env production --json`
  - `aisaaskit growth distribution add --project <id> --env production --channel directory --target-name "<dir>" --submitted-url https://<domain> --status submitted --json`
  - `aisaaskit growth promote kit --project <id> --campaign <slug> --json`
  - `aisaaskit growth promote radar --project <id> --query "<problem>" --competitor "<competitor>" --json`
  - `aisaaskit growth promote gap --project <id> --env production --verify --json`
  - `aisaaskit growth promote roi --project <id> --days 14 --env production --json`
- Native Email, GEO Outreach & Lifecycle Drip (`gmail_oauth` resolved in memory from Console Vault — zero local secret files):
  - Inbox & direct Gmail ops: `aisaaskit growth mail profile --env production --json`, `aisaaskit growth mail list --query "<q>" --limit 10 --env production --json`, `aisaaskit growth mail read <message_id> --env production --json`, `aisaaskit growth mail draft --to <email> --subject "<subj>" --body "<body>" --env production --json`, `aisaaskit growth mail send --to <email> --subject "<subj>" --body "<body>" --env production --dry-run --json`, `aisaaskit growth mail modify <message_id> --remove-label UNREAD --env production --json`
  - GEO / Backlink Outreach Loop (built-in dedup + daily send cap + Console distribution attribution + Gmail thread reply tracking):
    - `aisaaskit growth outreach targets --project <id> --env production --json`
    - `aisaaskit growth outreach draft --project <id> --to <email> --domain <domain> --angle geo_citation --create-gmail-draft --env production --json`
    - `aisaaskit growth outreach send --project <id> --to <email> --subject "<subj>" --body "<body>" --domain <domain> --daily-cap 20 --env production --dry-run --json`
    - `aisaaskit growth outreach status --project <id> --sync-replies --followup-days 3 --env production --json`
    - `aisaaskit growth outreach followup --project <id> --followup-days 3 --env production --dry-run --json`
  - Lifecycle & Newsletter Email (`@aisaaskit/kit/email` D1 capture + drip):
    - `aisaaskit growth email templates --kind welcome --project <id> --json`
    - `aisaaskit growth email subscribers --project <id> --env production --json`
    - `aisaaskit growth email campaign --project <id> --kind welcome --to <email> --provider gmail --env production --dry-run --json`
  - **`zsh` Shell Quoting Hygiene**: Never pass multi-line markdown or strings containing backticks inside double quotes (`"..."`) in `zsh` (triggers command substitution). Use `--file` on commands supporting payload files (`growth change log --file`, `growth experiment create --file`, `growth distribution add --file`) or build variables via a single-quoted heredoc (`BODY=$(cat <<'EOF' ... EOF)`).

## 4. Synchronous Ship Iron Rule, Dual Registration & Experiment Discipline
- **Synchronous Ship Iron Rule (Interactive CLI vs Patrol Worktree)**:
  - **Interactive CLI Sessions**: Never background `build`, `test`, `deploy`, or `walkthrough` across turns, and never exit with placeholder status. Complete `git pull -> edit -> build -> full test -> deploy -> QA walkthrough (rollback on fail) -> dual change log` in one synchronous run.
  - **Patrol Daemon Isolated Worktree (`scoped_repair`)**: Follow `../aisaaskit-platform-evolve/references/daemon-handoff-contract.md` — execute local build, tests, and worktree git commit only. NEVER run `project deploy push` directly inside the subagent; hand off to Host 2PC for unified deployment and post-deploy verification.
- **Single-Canary-Per-Site & Observation Window**: Run at most one active experiment/canary per app; never declare winner or churn titles/layouts before both `window_days` and `min_sample_size` complete (unless a P0 error/revenue regression fires).
- **Automatic Dual Change & Experiment Registration (Console + Local Ledger)**:
  1. Log in AISaaS Console: `aisaaskit growth change log --project <id> --env production --summary "<change>" --hypothesis "<hypothesis>" --expected-metric <metric> --commit-sha <sha> --deploy-id <release_id> --json`
  2. Create bounded experiment: `aisaaskit growth experiment create --project <id> --env production --change-id <change_id> --name "<name>" --hypothesis "<hypothesis>" --primary-metric first_value_rate --window-days 14 --min-sample-size 200 --json`
  3. Both CLI commands automatically project and atomically sync the project's local `.aisaas/state/growth-ledger.json` (`changes`, `experiments`, and `active_hypotheses` with commit SHA, baseline, `eval_after`, `min_sample_size`) whenever a local project repo is resolved — no manual double-write required.
- Experiment lifecycle:
  - `aisaaskit growth change list --project <id> --env production --json`
  - `aisaaskit growth experiment list --project <id> --env production --json`
  - `aisaaskit growth experiment evaluate --project <id> --env production --json` (auto-resolves the sole running experiment, or pass `<experiment_id>` / `--id <experiment_id>`)
  - `aisaaskit growth experiment stop <experiment_id> --project <id> --env production --verdict rollback --reason "<reason>" --json`

## 5. Automated External Publishing & Directory Reality (Console Vault Verified)
- **`dev.to` Engineering Articles via API (Zero Browser)**: Resolve `devto_api_key` (`DEVTO_API_KEY`) from Console Vault and publish directly via `POST https://dev.to/api/articles` (`-H "api-key: $DEVTO_API_KEY" -H "Accept: application/vnd.forem.api-v1+json"`, JSON body `{"article":{"title","body_markdown","published":true,"tags":[...],"main_image":"<https_url>"}}`). Verify with `GET https://dev.to/api/articles/me?per_page=5`.
- **Hosted MCP Directory Priority (Verified 2026-12)**:
  1. **Official MCP Registry (`registry.modelcontextprotocol.io`) — Primary CLI Source of Truth**: Push `MCP_REGISTRY_PUBLIC_KEY` from Console Vault (`mcp_registry_ed25519_public_key`) to the production Worker, verify `/.well-known/mcp-registry-auth` returns `200`, then publish with `mcp-publisher login http -domain <domain> -private-key "$MCP_REGISTRY_ED25519_PRIVATE_KEY" && mcp-publisher publish`.
  2. **Glama (`glama.ai/mcp/servers`)**: Submit via the **Hosted endpoint** tab (`https://<domain>/api/mcp`; ownership verified via `/.well-known/glama.json`).
  3. **Do NOT file tickets for Smithery or PulseMCP manual submission**: Smithery shut down submissions/accounts/CLI on 2026-10-31; PulseMCP paused manual submissions and syncs from the Official MCP Registry.
- **Platform API & Quota Constraints**:
  - **Chrome Web Store**: Newer publisher accounts may be capped on initial published extensions until tenure/activity review; save drafts or use a verified publisher account with available quota.
  - **YouTube / Pinterest APIs**: YouTube Data API v3 uploads stay forced `private` until app verification; Pinterest API v5 Trial is sandbox-only until Standard Access approval. Use browser upload/scheduling until verified.

## 6. Dual-Flywheel Metrics, Cold-Start Snapshots & Retention Stop-Loss Valve
- **`d7_d13_return_rate` (Matured 14d Non-QA Retention)**: Automatically surfaced by `aisaaskit growth funnel --project <id> --days 28 --env production --json`, `aisaaskit growth diagnose --project <id> --days 7 --env production --json`, and `aisaaskit growth audit --days 7 --env production --json`. Excludes QA/internal/bot events, anchors each non-QA visitor on their earliest `first_value` timestamp (`t0`), includes only matured cohorts (`t0 <= as_of - 14d`), and counts visitors who complete a repeat value event (`tool_generated`, `export_copied`, `csv_exported`, `share_created`, `repeat_usage`, `second_usage_completed`) within Day 7–13 (`[t0+7d, t0+14d)`). Treat `status: "immature_window"` or `"unmeasured"` as pending—never as `0%` retention.
- **`peer_share_conversion` (Viral Share Loop & K-Factor)**: Tracks `share_created` -> `share_opened` (`is_peer: true`, excluding owner self-opens) -> `peer_first_value` against `total_first_value`, reporting `peer_share_of_activations`, `peer_open_to_activation_rate`, `viral_k_per_share` (`peer_first_value / share_created`), and `viral_k_factor` (`peer_first_value / total_first_value`).
- **Two-Round 14d Retention Stop-Loss Valve (`P1 low_d7_d13_retention_zero_revenue`)**: When a project completes `>= 2` consecutive 14-day experiments with measured `d7_d13_return_rate < 10%` AND confirmed `$0` revenue (never triggered when revenue telemetry is missing), `growth diagnose` and `growth audit` emit a P1 `retention_stop_loss` recommendation:
  1. Ship a recurring pull-back hook (**Weekly Patrol Digest** / scheduled monitoring alert), **OR**
  2. Stop zero-retention bleed via `aisaaskit project freeze --project <id> --env production --reason "2x14d_low_retention_zero_rev" --json`.
- **Week-1 Cold-Start Flagship Snapshots (`/s/` or `/r/`)**: During 0–100 UV cold-start Week 1, pre-run 3–5 real flagship-company problem snapshots on shareable read-only routes (`/s/` or `/r/`) for community/outreach icebreaking to validate `first_value_rate` and seed initial `peer_share_conversion` signal before scaling outreach.
