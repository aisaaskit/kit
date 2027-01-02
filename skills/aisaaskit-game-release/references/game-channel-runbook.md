# HTML5 Portal & CN Mini-Game Channel Runbook (Level 3 Reference)

Load this reference during `aisaaskit-game-release` builds, portal packs, ad audits, or A4 preview uploads.

## 1. Build (4.00 MB Budget) & Channel Packs
```bash
aisaaskit game add <slug> --engine html5 --title "<Game Title>" --orientation portrait --json
aisaaskit game build <slug> --target web --json
aisaaskit game build <slug> --target wx --json
aisaaskit game build --all --target xhs --json
aisaaskit game pack <slug> --channel playgama --zip-out dist/playgama.zip --json
aisaaskit game pack <slug> --channel poki --json
aisaaskit game pack <slug> --channel crazygames --json
aisaaskit game pack <slug> --channel wx --json
```
- CN mini-games (`wx`, `tt`, `xhs`) must stay `<= 4.00 MB` primary package (offload media to subpackages/CDN).
- Supported `--channel`: `playgama`, `crazygames`, `gd`, `poki`, `itch`, `y8`, `kongregate`, `wx`, `tt`, `xhs` (strip main-site nav, AdSense & disallowed fonts).

## 2. Walkthrough, Ad Audit & Policy/Preview Publish
```bash
aisaaskit game walkthrough <slug> --target web --max-game-ready-ms 3000 --json
aisaaskit game walkthrough <slug> --target minigame --json
aisaaskit game ads audit --project <id> --env production --json
aisaaskit game policy sync --channel wx --json
aisaaskit game policy check <slug> --channel wx --json
aisaaskit game publish <slug> --channel wx --env sandbox --dry-run --json
aisaaskit game publish <slug> --channel wx --env sandbox --mode preview_upload --yes --json
aisaaskit growth distribution add --project <id> --env production --channel playgama --target-name "<portal listing>" --status submitted --json
aisaaskit growth breakdown --project <id> --by game --days 7 --env production --json
```
- Enforce **one** `ad_provider`, valid `ads.txt`, zero `stripAdsense` residue, and **zero ads** on kids/school routes. Official store submissions/filings remain permanently human-gated (`O1/S2`; never pass `--bypass-qualification` unattended).
