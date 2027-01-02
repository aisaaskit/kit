# Asset-First Distribution, Multi-Platform Publish Queue & Outreach (Level 3 Reference)

Load this reference during Loop 3 (`aisaaskit-loop-growth`) distribution, YouTube/`dev.to`/X/MCP publishing, reconciling, Gmail/GEO outreach, or weekly fleet review.

## 1. Asset-First Attribution (`<asset_id>` vs `ak_pl`) & Reconciling Guardrails
Inspect full schemas via `aisaaskit schema "growth distribution" --json`.
- **Asset-First Registration**:
  1. Register first via `aisaaskit growth distribution add --project <id> --env production --channel directory --target-name "<dir>" --submitted-url https://<domain> --status submitted --json` to mint `<asset_id>`.
  2. Bind `utm_content=<asset_id>` 1:1 to the registered asset; pass placement separately via `ak_pl=<placement>` (`bio`, `pinned`, `reply_<lead_id>`, `readme`, `footer`, `sched_youtube`). **NEVER put `bio`/`pinned` into `utm_content`.**
- **Reconciling on Unknown Timeout**: If publish/send times out (`remote_applied = unknown`), the asset enters `reconciling`. **Never blindly retry** — run read-back verification first; retry ONLY if `remote_applied = false`; escalate to human after **3 consecutive unknowns**:
  ```bash
  aisaaskit growth distribution reconcile --project <id> --env production --json
  ```
- **Retire & Ledger Hygiene**: Retire superseded drafts with `replaced_by_asset_id` so stale copy is never auto-published, verify live directory backlinks, sync GitHub Awesome-list PRs, and preview deletions before deleting:
  ```bash
  aisaaskit growth distribution list --project <id> --env production --json
  aisaaskit growth distribution retire --project <id> --env production --json
  aisaaskit growth distribution verify-directories --project <id> --env production --json
  aisaaskit growth distribution sync-prs --project <id> --env production --apply --json
  aisaaskit growth distribution delete <asset_id> --project <id> --env production --dry-run --json
  aisaaskit growth distribution content-funnel --project <id> --env production --json
  ```

## 2. Channel Playbooks, YouTube Direct Pipeline & Directory Reality
- **YouTube Direct Publish (`youtube` + `youtube_draft`)**:
  - **`youtube` (`L1_delayed`, cap `2/d`)**: Verified YouTube Data API v3 public direct upload pipeline. Schedule with an HTTPS MP4 URL (`--media` / `--media-urls`), title `<= 95` chars, and Asset-First tracking (`?utm_source=youtube&utm_content=<asset_id>&ak_pl=sched_youtube`).
  - **`youtube_draft` (`A4_human_approval`)**: Use when human review is required before upload or when testing a new creative angle (`--platform youtube_draft --media-urls <https-url>`).
  - Run `growth promote video-gate` on the MP4 before scheduling either channel.
- **`dev.to` API Publishing**: Resolve `devto_api_key` (`DEVTO_API_KEY`) from Console Vault (`POST https://dev.to/api/articles`, `Accept: application/vnd.forem.api-v1+json`) or schedule via `--platform devto` (use `awaiting_a4` for S3-reviewed posts); verify via `GET https://dev.to/api/articles/me?per_page=5`.
- **X (Twitter) Cold-Start Rule**: **0 external links in the main post** (`<=280` chars, avoids algorithmic suppression & 13.3× API link surcharge); place the Asset-First UTM link in **Reply #1 / Reply #2**, staggered 2–3h apart.
- **GitHub Open-Source Rules Repo (`kind: github_rules_repo`)**: Pair vertical apps with an MIT-licensed rules/schemas/fixtures repo registered in `distribution_assets` for durable dev backlinks and GEO citations.
- **Hosted MCP Directories**:
  1. **Official MCP Registry (`registry.modelcontextprotocol.io`)** — primary source of truth (`MCP_REGISTRY_PUBLIC_KEY` -> `/.well-known/mcp-registry-auth` -> `mcp-publisher login http ... && mcp-publisher publish`).
  2. **Glama (`glama.ai/mcp/servers`)** — submit Hosted endpoint (`https://<domain>/api/mcp`, verified via `/.well-known/glama.json`).
  3. **Skip Smithery & PulseMCP**: Smithery shut down 2026-10-31; PulseMCP paused manual submissions and syncs from the Official Registry.
- **Other Platform Limits**: Chrome Web Store caps new publisher accounts on initial listings; Pinterest API v5 Trial remains sandbox-only until Standard Access approval.
- **Reply Harvesting (`social_metrics_reply_watch`)**: Harvest real commenter questions into `opportunity_seed_leads` linked via `source_asset_id`.

## 3. Multi-Platform Publish Queue, 2-Stage `qa-check` & Weekly Fleet Review
- **Inspect Adapters, Kit & Promote Tools**:
  ```bash
  aisaaskit growth publish adapters --env production --json
  aisaaskit growth promote kit --project <id> --schedule --env production --json
  aisaaskit growth promote radar --project <id> --query "<problem>" --competitor "<competitor>" --json
  aisaaskit growth promote gap --project <id> --env production --verify --json
  aisaaskit growth promote roi --project <id> --days 14 --env production --json
  ```
- **Deterministic 2-Stage `qa-check` (`pass` | `needs_media` | `fail`)**:
  - **Stage 1 (`pre_media`)**: Catches title/body price/percentage mismatch, `{{...}}`/`TODO`/`localhost` leaks, X `>280`-char or main-post link violations, and `utm_content=bio` before rendering media:
    `aisaaskit growth publish qa-check --file ./post.md --platform devto --stage pre_media --json`
  - **Stage 2 (`pre_publish`)**: Runs on `<schedule_id>` after media attachment; missing required media exits `7` (`needs_media`, never `pass`):
    `aisaaskit growth publish qa-check <schedule_id> --stage pre_publish --env production --json`
- **Schedule, Auto-Draft, Approve, Cancel, Flush & Sync Metrics**:
  ```bash
  aisaaskit growth publish auto-draft --dry-run --env production --json
  aisaaskit growth publish schedule --project <id> --platform devto --title "<title>" --body-file ./post.md --canonical-url https://<domain>/blog/post --tags webdev,saas --env production --dry-run --json
  aisaaskit growth publish schedule --project <id> --platform youtube --title "<title>" --body "<desc>" --media https://<domain>/media/short.mp4 --env production --dry-run --json
  aisaaskit growth publish list --project <id> --env production --json
  aisaaskit growth publish approve <schedule_id> --scheduled-for 2027-01-01T13:00:00Z --env production --dry-run --json
  aisaaskit growth publish approve <schedule_id> --published-url https://reddit.com/r/saas/comments/xyz --env production --dry-run --json
  aisaaskit growth publish cancel <schedule_id> --env production --dry-run --json
  aisaaskit growth publish run-due --dry-run --env production --json
  aisaaskit growth publish sync-metrics --project <id> --env production --json
  ```
- **Weekly Automated Fleet Growth Review**:
  ```bash
  aisaaskit growth review weekly --dry-run --env production --json
  aisaaskit growth review weekly --notify-feishu --auto-create-work-orders --env production --json
  ```

## 4. Native Gmail, GEO Outreach & Lifecycle Email (`gmail_oauth` Vault)
Console Vault resolves `gmail_oauth` in memory (zero local secret files; use `--file` or `<<'EOF'` for multi-line bodies in `zsh`):
- **Direct Gmail**:
  - `aisaaskit growth mail profile --env production --json` · `aisaaskit growth mail list --query "<q>" --limit 10 --env production --json` · `aisaaskit growth mail read <message_id> --env production --json`
  - `aisaaskit growth mail draft --to <email> --subject "<subj>" --body "<body>" --env production --json`
  - `aisaaskit growth mail send --to <email> --subject "<subj>" --body "<body>" --env production --dry-run --json`
  - `aisaaskit growth mail modify <message_id> --remove-label UNREAD --env production --json`
- **GEO / Backlink Outreach Loop** (dedup + daily cap + thread reply sync):
  - `aisaaskit growth outreach targets --project <id> --env production --json`
  - `aisaaskit growth outreach draft --project <id> --to <email> --domain <domain> --angle geo_citation --create-gmail-draft --env production --json`
  - `aisaaskit growth outreach send --project <id> --to <email> --subject "<subj>" --body "<body>" --domain <domain> --daily-cap 20 --env production --dry-run --json`
  - `aisaaskit growth outreach status --project <id> --sync-replies --followup-days 3 --env production --json`
  - `aisaaskit growth outreach followup --project <id> --followup-days 3 --env production --dry-run --json`
- **Lifecycle & Newsletter Drip (`@aisaaskit/kit/email`)**:
  - `aisaaskit growth email templates --kind welcome --project <id> --json` · `aisaaskit growth email subscribers --project <id> --env production --json`
  - `aisaaskit growth email campaign --project <id> --kind welcome --to <email> --provider gmail --env production --dry-run --json`
- **IndexNow Quick Ping**:
  - `aisaaskit growth indexnow --project <id> --env production --urls https://<domain>/,https://<domain>/pricing --key <key> --dry-run --json`
