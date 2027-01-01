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
- **Single-Canary-Per-Site & Scope-Aware Experiment Window Layering**:
  - Run at most one active experiment/canary per app; never declare winner or churn frozen target copy/layouts before both `window_days` and `min_sample_size` complete (unless a P0 error/revenue regression fires).
  - **Scope-Aware Layering (`deploy.active_experiment_scope_guard`)**: `project deploy plan` and `project deploy push` diff `git diff --name-only` against active experiment `target_page` / `frozen_paths`. Pure backend/infra/migration/security fixes with zero overlap pass automatically with `scope_safe: true` without disrupting the experiment window; frontend changes touching frozen experiment routes hard-block unless `--override-experiment-guard` is explicitly supplied.
- **1P Anti-Bounce Telemetry (`500ms` / `40px`) & `sample` Split Tagging**:
  - Use `createEngagementTracker({ minDwellMs: 500, minScrollY: 40 })` from `@aisaaskit/kit/browser` so instant bounces and prefetch previews never inflate `engaged_view`.
  - Use `persistLandingAttribution()` to preserve first-touch UTM/referrer and `is_sample` / `sample_key` split tags across SPA navigations so demo/sample runs (`2a`) remain cleanly separated from organic own-input activations (`2b`).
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

## 6. Dual-Flywheel Metrics, `2a`/`2b` Honest Telemetry & Retention Stop-Loss Valve
- **`2a` vs `2b` Activation Funnel Split**: Never lump demo clicks and real user runs into a single conversion number:
  - **`2a` (`sample_viewed`)**: Visitor loads or runs a pre-populated demo/flagship sample (proves landing relevance & curiosity).
  - **`2b` (`own_input_preview_done`)**: Visitor supplies their **own** file, paste, or URL and completes a real preview/audit (true activation).
- **Honest Telemetry & Non-Fabrication Rules**:
  - **Never count email delivery (`email_sent`) as D7–D13 return**: `d7_d13_return_rate` counts ONLY real user-initiated repeat value events (`tool_generated`, `own_input_preview_done`, `export_copied`, `csv_exported`, `share_created`, `repeat_usage`, `second_usage_completed`) within `[t0+7d, t0+14d)` for matured non-QA cohorts (`t0 <= as_of - 14d`). Treat `status: "immature_window"` or `"unmeasured"` as pending—never `0%`.
  - **Never fabricate `0` for platform-omitted metrics**: When an external channel API omits outbound clicks or impressions (e.g., X Basic/free tier, Reddit view limits, directory listings without click stats), record **`null`** with reason **`unavailable_platform_omitted`** — NEVER coerce missing data to `0` or penalize ROI against it.
  - **Low-Sample Guard (`< 30` 7d Visitors)**: Whenever a page, asset, or channel has **`< 30` non-QA visitors over 7 days**, emit an informational alert/observation ONLY — **NEVER auto-prune, auto-pause, or kill** a distribution asset or experiment on sub-30 sample noise.
  - **Ban 28-Day Removal of SEO Long-Tail Pages**: Never delete or unpublish programmatic/long-tail SEO pages at Day 28 due to low early traffic; search discovery, indexing, and rank stabilization routinely exceed 28 days (fix technical/internal-link gaps or enrich content instead).
- **`peer_share_conversion` (Viral Share Loop & K-Factor)**: Tracks `share_created` -> `share_opened` (`is_peer: true`, excluding owner self-opens) -> `peer_first_value` against `total_first_value`, reporting `peer_share_of_activations`, `peer_open_to_activation_rate`, `viral_k_per_share` (`peer_first_value / share_created`), and `viral_k_factor` (`peer_first_value / total_first_value`).
- **Two-Round 14d Retention Stop-Loss Valve (`P1 low_d7_d13_retention_zero_revenue`)**: When a project completes `>= 2` consecutive 14-day experiments with measured `d7_d13_return_rate < 10%` AND confirmed `$0` revenue (never triggered when revenue telemetry is missing), `growth diagnose` and `growth audit` emit a P1 `retention_stop_loss` recommendation:
  1. Ship a recurring pull-back hook (**Weekly Patrol Digest** / scheduled monitoring alert), **OR**
  2. Stop zero-retention bleed via `aisaaskit project freeze --project <id> --env production --reason "2x14d_low_retention_zero_rev" --json`.
- **Week-1 Cold-Start Flagship Snapshots (`/s/`, `/r/` & `/reports/index.json`)**: During 0–100 UV cold-start Week 1, pre-run 3–5 real flagship-company problem snapshots on shareable read-only routes (`/s/` or `/r/`) and expose their desensitized index at `/reports/index.json` (reverse-feeding `aisaaskit.app/apps`) for community/outreach icebreaking to validate `first_value_rate` and seed `peer_share_conversion` before scaling outreach.

## 7. Asset-First Attribution, Reconciling Guardrails & High-Leverage Playbooks

### A. Asset-First Attribution Rule (`<asset_id>` vs `ak_pl`)
Every outbound link (social posts, replies, directories, newsletters, GitHub repos, emails) MUST follow Asset-First registration:
1. **Register first** in `distribution_assets` via `aisaaskit growth distribution add --project <id> --env production ... --json` to mint a canonical **`<asset_id>`**.
2. **Bind `utm_content=<asset_id>`** strictly to the registered asset ID so every click, `2a`/`2b` activation, and checkout joins 1:1 back to the exact creative/post in `content-funnel` and `promote roi`.
3. **Decouple placement via `ak_pl=<placement>`**: pass placement context separately (`ak_pl=bio`, `ak_pl=pinned`, `ak_pl=reply_<lead_id>`, `ak_pl=readme`, `ak_pl=footer`).
4. **Hard Ban**: **NEVER put `bio`, `pinned`, or generic placement labels into `utm_content`** — doing so destroys per-asset attribution and collides across campaigns.

### B. Reconciling & Anti-Mispublish Guardrails (`reconcile` & `retire`)
Inspect schemas with `aisaaskit schema "growth distribution" --json`.
- **Reconciling State on Unknown Publish/Send Timeout**:
  - Whenever an external publish or email send times out or returns ambiguous status (`remote_applied = unknown` / `RECONCILING_REQUIRED`), the asset enters **`reconciling`** state.
  - **NEVER blindly retry** a publish/send in `reconciling` state. First run read-back verification:
    ```bash
    aisaaskit growth distribution reconcile --project <id> --env production --json
    ```
  - Only retry if read-back confirms `remote_applied = false`. After **3 consecutive `unknown` read-backs**, **stop retrying and escalate to human verification** to prevent duplicate posts or double-emailed leads.
- **Retiring Superseded Drafts (`retired`) & Ledger Hygiene (`verify-directories` / `sync-prs` / `delete`)**:
  - Whenever copy, screenshots, or campaign URLs are rewritten or replaced, explicitly retire the older draft with a pointer (`replaced_by_asset_id`) so neither humans nor scheduled agents accidentally publish stale copy:
    ```bash
    aisaaskit growth distribution retire --project <id> --env production --json
    ```
  - Periodically verify live directory backlinks, reconcile GitHub Awesome-list PR states, and remove duplicate/erroneous ledger rows (always preview `--dry-run` before deleting):
    ```bash
    aisaaskit growth distribution verify-directories --project <id> --env production --json
    aisaaskit growth distribution sync-prs --project <id> --env production --apply --json
    aisaaskit growth distribution delete <asset_id> --project <id> --env production --dry-run --json
    ```

### C. High-Leverage Distribution Playbooks & Per-Content Attribution
- **X (Twitter) Cold-Start Rule (0 Links in Main Post)**:
  - Keep **0 external links in the main post** (avoids algorithmic link suppression and the **13.3× API link surcharge** on link-bearing posts).
  - Put the Asset-First UTM link (`?utm_source=x&utm_medium=social&utm_content=<asset_id>&ak_pl=reply_<id>`) in **Reply #1 / Reply #2**, staggered **2–3 hours** apart (or pair with a native visual/GIF in the main post).
- **GitHub Open-Source Rules Repo Hook (`kind: github_rules_repo`)**:
  - Pair each vertical app with a clean, MIT-licensed open-source rules / schemas / checklists repo (e.g., validation rules, compliance checklists, parser fixtures) registered in `distribution_assets` with `kind: github_rules_repo` (`--file` payload or `--kind github_rules_repo`). Earns durable developer backlinks, GitHub search traffic, and high-trust GEO citations at zero ad spend.
- **Lightweight Visual Factory (`growth promote media`)**:
  - Generate standardized, leak-checked distribution visuals before publishing:
    ```bash
    aisaaskit growth promote media --project <id> --env production --json
    ```
  - Produces **3-viewport screenshots** (desktop/tablet/mobile), a **15s MP4/GIF** walkthrough clip, a **1200×630 OG card**, and runs a **deterministic leak check** (blocks localhost URLs, test tokens, PII, or placeholder text before assets leave the workspace).
- **Post-Publish Reply Harvesting & Per-Content Funnel**:
  - Run `social_metrics_reply_watch` after posts go live to harvest genuine commenter questions/pain directly into **`opportunity_seed_leads`** linked via **`source_asset_id`** (closing the loop back into S0.5 discovery & wake-up outreach).
  - Measure true per-asset conversion (impressions/clicks with `null` honesty -> landing -> `2a` -> `2b` -> revenue) via:
    ```bash
    aisaaskit growth distribution content-funnel --project <id> --env production --json
    aisaaskit growth promote roi --project <id> --days 14 --env production --json
    ```

### D. Four-Path Drop-Off Accountability Matrix
Always classify a campaign or funnel bottleneck into one of these 4 exact paths before proposing edits:

| Drop-Off Pattern | Root Accountability | Required Action |
|---|---|---|
| **1. Low landing clicks / visits** | **Channel / topic / angle mismatch** (weak hook, wrong subreddit/audience, or link throttled in X main post) | Iterate topic angle, test visual hook via `growth promote media`, verify X 0-link main post rule; respect `<30` 7d low-sample guard |
| **2. High `2a` (`sample_viewed`), low `2b` (`own_input_preview_done`)** | **Hero / CTA / first-input friction** (users browse sample but stall uploading/pasting their own data) | Clarify above-the-fold upload/paste CTA, add `zero_oauth` drag-and-drop / sample-to-own bridge, run bounded single-variable experiment |
| **3. `2b` error or login-wall drop** | **Product / UX / auth defect** | Inspect **5–10 non-QA Session-Trails** (Section 2) to pinpoint exact error code/step and route directly to product fix (`aisaaskit-loop-qa` / `aisaaskit-dev`) |
| **4. `2b` completed, no D7–D13 return or paid conversion** | **Missing recurring trigger or WTP gap** | Send a **1-question micro-interview email** (`growth email campaign` / `growth mail draft`) to active `2b` users asking what prevented repeat/paid use -> log findings back into Wiki `pitfall/*` or `playbook/*` (via `aisaaskit-platform-evolve` / `aisaaskit-site-discovery`) |

### E. Multi-Platform Publish Queue, Before/After Media & Weekly Fleet Review
- **Inspect Configured Publishers**:
  ```bash
  aisaaskit growth publish adapters --env production --json
  ```
- **Capture QA-Isolated `1280×720` Before/After Visuals** (injects `utm_source=qa` and `X-AISaaS-QA: 1`, writes into `.aisaas/media/<project>/`, never pollutes live funnels):
  ```bash
  aisaaskit growth promote media --url https://<domain> --project <id> --capture-before-after --dry-run --json
  ```
- **Generate Kit & Auto-Schedule Qualifying Channels** (`github_rules_repo` / `x_official` as `L1_delayed`, `reddit_draft` as `A4_human_approval`, carrying exact `utm_content=<asset_id>&ak_pl=...`):
  ```bash
  aisaaskit growth promote kit --project <id> --schedule --env production --json
  ```
- **Two-Stage Content Review & Deterministic 3-State `qa-check` (`pass` | `needs_media` | `fail`)**:
  - **Stage 1 (`pre_media`)**: Run before visual asset creation to catch title/body monetary & percentage mismatches (`$19` in title vs `$29` in body), unreplaced `{{...}}`/`TODO`/`localhost` leaks, unverified guarantee claims, X >280-char / main-post external links, and invalid `utm_content=bio` placements without blocking on missing visuals:
    ```bash
    aisaaskit growth publish qa-check --file ./post.md --platform devto --stage pre_media --json
    ```
  - **Stage 2 (`pre_publish`)**: Run on the final scheduled draft (`--schedule-id <id>`) after media attachment (`--require-media` for visual channels). Missing required media returns strict `needs_media` (exit `7`) — never treat missing media as `pass`.
    ```bash
    aisaaskit growth publish qa-check <schedule_id> --stage pre_publish --env production --json
    ```
- **Direct Schedule, Auto-Draft, Sync Metrics, Approve (with staggered `--scheduled-for`), Cancel & Dispatch Due Posts**:
  ```bash
  aisaaskit growth publish auto-draft --dry-run --env production --json
  aisaaskit growth publish schedule --project <id> --platform devto --title "<title>" --body-file ./post.md --canonical-url https://<domain>/blog/post --tags webdev,saas --env production --dry-run --json
  aisaaskit growth publish list --project <id> --env production --json
  aisaaskit growth publish approve <schedule_id> --scheduled-for 2027-01-01T13:00:00Z --env production --dry-run --json
  aisaaskit growth publish approve <schedule_id> --published-url https://reddit.com/r/saas/comments/xyz --env production --dry-run --json
  aisaaskit growth publish cancel <schedule_id> --env production --dry-run --json
  aisaaskit growth publish run-due --dry-run --env production --json
  aisaaskit growth publish sync-metrics --project <id> --env production --json
  ```
- **Weekly Automated Fleet Growth Review** (supports `--dry-run`, `--notify-feishu`, `--auto-create-work-orders`):
  ```bash
  aisaaskit growth review weekly --dry-run --env production --json
  aisaaskit growth review weekly --notify-feishu --auto-create-work-orders --env production --json
  ```

### F. Pre-Shoot Preheat Admission, Deterministic Promo Video Render & Video-Gate
Before shooting or rendering short-form promo videos (`9:16` Shorts/Reels or `16:9` product demos), enforce three deterministic gates in sequence:
1. **Pre-Shoot `preheat-handoff` Admission Gate**:
   - Reject any `preheat-handoff.v1`/`v2` unless `verification.overall_status === "verified"`, `live_url` is a safe public `https://` URL, `capture_target_url` contains `utm_source=qa` or `utm_source=internal` (never pollute live human funnels), `video_seed.hook_variants` has `>= 1` entry, `video_seed.key_numbers` is non-empty when provided, and `video_seed.boundary_disclaimer` is non-empty.
2. **Deterministic Render + Leak Scan (`growth promote video`)**:
   - Preview the storyboard and leak scan with `--dry-run`, then render a real `H.264 / yuv420p / +faststart` MP4 (`1080×1920` for `9:16`, `1280×720` for `16:9`) plus `poster.png`, 4-frame `contact-strip.png`, `video-handoff.json`, and automatic `video-gate` verification:
     ```bash
     aisaaskit growth promote video --handoff ./preheat-handoff.json --aspect 9:16 --dry-run --json
     aisaaskit growth promote video --handoff ./preheat-handoff.json --aspect 9:16 --render --json
     ```
3. **Standalone Deterministic Video Quality Gate (`growth promote video-gate`)**:
   - Audits any MP4 via `ffprobe` + FFmpeg `blackdetect` (+ optional `--require-audio` `volumedetect` >= `-55 dB`) across 7 hard checks (`file_exists_and_non_empty`, `video_stream_codec`, `resolution_and_aspect`, `duration_window`, `faststart_moov`, `no_black_frame_collapse`, `audio_track_check`) and exits `7` (`GATE_FAILED`) on failure:
     ```bash
     aisaaskit growth promote video-gate --file ./promo-9x16.mp4 --aspect 9:16 --extract-review-frames --json
     aisaaskit growth promote video-gate --file ./promo-16x9.mp4 --aspect 16:9 --handoff ./preheat-handoff.json --json
     ```
4. **Spoiler-Free Blind Visual Audit Checklist** (generated in `blind_audit_checklist` alongside `poster.png` + `contact-strip.png`):
   - Review strictly in order without author spoilers: **(1) Title & Poster click-intent** (clear value in <= 2s) -> **(2) 0–3s opening hook retention** (frame 1 contrast, zero blank/logo stall) -> **(3) Before/After visual proof** (frames 2–3 concrete transformation) -> **(4) Zero leaked tokens/PII/broken UI** (`#gf_ticket=`, API keys, `undefined`/`NaN`/`TODO_REPLACE`) -> **(5) CTA, key numbers & boundary disclaimer parity** with the live landing page.
