# HTML5 Portal & CN Mini-Game Channel Runbook (Level 3 Reference)

Load this reference during `aisaaskit-game-release` builds, portal channel packaging, ad hygiene audits, qualification preflights, or A4-gated preview uploads.

## 1. Register & Build With 4.00 MB Primary Package Gate
```bash
# Register a new title in games.json
aisaaskit game add <slug> --engine html5 --title "<Game Title>" --orientation portrait --json

# Build single title or full catalog for Web / CN mini-game targets (wx, tt, xhs)
aisaaskit game build <slug> --target web --json
aisaaskit game build <slug> --target wx --json
aisaaskit game build --all --target xhs --json
```
- **4.00 MB Primary Package Ceiling**: WeChat (`wx`), Douyin (`tt`), and Xiaohongshu (`xhs`) primary packages MUST stay `<= 4.00 MB`; stream heavy audio, textures, and later levels from subpackages or HTTPS CDN assets.

## 2. External Portal & Mini-Game Channel Packaging
Strip main-site navigation chrome, AdSense scripts, and disallowed external font links before zipping channel artifacts:
```bash
aisaaskit game pack <slug> --channel playgama --zip-out dist/playgama.zip --json
aisaaskit game pack <slug> --channel poki --json
aisaaskit game pack <slug> --channel crazygames --json
aisaaskit game pack <slug> --channel wx --json
```
- Supported `--channel` targets: `playgama`, `crazygames`, `gd`, `poki`, `itch`, `y8`, `kongregate`, `wx`, `tt`, `xhs`.

## 3. Gameplay Walkthrough & Ad Hygiene Audit
Verify Canvas/WebGL boot (`max-game-ready-ms`), tab blur/focus audio & loop pause/resume, touch scroll lock, `CLS = 0`, Play Next reachability, and single ad-provider compliance:
```bash
aisaaskit game walkthrough <slug> --target web --max-game-ready-ms 3000 --json
aisaaskit game walkthrough <slug> --target minigame --json
aisaaskit game ads audit --project <id> --env production --json
```
- Maintain **one** active `ad_provider`, valid `ads.txt`, zero `stripAdsense` residue in channel zips, and **zero ads** on kids/school routes.

## 4. Policy Preflight, Preview Upload & Distribution Ledger
```bash
# Sync latest channel rules and run local qualification check
aisaaskit game policy sync --channel wx --json
aisaaskit game policy check <slug> --channel wx --json

# Dry-run preflight, then upload preview artifact (confirmation required -> pass --yes in non-interactive CLI)
aisaaskit game publish <slug> --channel wx --env sandbox --dry-run --json
aisaaskit game publish <slug> --channel wx --env sandbox --mode preview_upload --yes --json

# Record external portal submission and review per-game telemetry breakdown
aisaaskit growth distribution add --project <id> --env production --channel playgama --target-name "<portal listing>" --status submitted --json
aisaaskit growth breakdown --project <id> --by game --days 7 --env production --json
```
- **Permanent A4 Human Gate**: Official store submissions and regulatory filings (software copyright, ISBN/ICP, age ratings) are permanently human-gated (`O1/S2`); never pass `--bypass-qualification` unattended.
