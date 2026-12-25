---
name: aisaaskit-game-release
description: L2 release workflow for HTML5 portal and CN mini-game targets (WeChat, Douyin, XHS) covering asset size budgets, gameplay walkthroughs, ad hygiene audits, and qualification-gated publishing.
---

# AISaaS Game & Mini-Game Release Workflow (L2)

Use this workflow when adding, building, packaging, verifying, or preparing a release for HTML5 game portals (Playgama, Poki, CrazyGames, GameDistribution, Itch, Y8, Kongregate) or CN mini-game platforms (WeChat `wx`, Douyin `tt`, Xiaohongshu `xhs`).

## Hard Release Invariants

1. **4.00 MB Primary Package Budget**: CN mini-game primary packages (`wx`, `tt`, `xhs`) MUST pass the strict `4.00 MB` budget gate in `aisaaskit game build`. Offload heavy media/levels to subpackages or CDN bundles.
2. **Channel Strip Hygiene**: External portal packs (`aisaaskit game pack`) MUST strip main-site navigation shells, AdSense scripts, and blocked external font links.
3. **Single Ad Provider Atomicity & Kids Rule**: Maintain exactly one active `ad_provider`, zero leftover `stripAdsense` residue, valid `ads.txt`, and strictly zero ads on kids/school routes.
4. **A4 Qualification & Submission Gate**: Official channel submission and qualification actions (software copyright, ICP/ISBN filing, age-rating attestation) are permanently A4 human-gated. Never attempt `--bypass-qualification` or unattended official submission.

## Standard Sequence

### 0. Auth Preflight
- Run `aisaaskit whoami --env <env> --json` for every env this workflow touches (`production` and `sandbox`); purely local steps (`--env local`, `--dir`) can skip.
- If `data.authenticated` is false or that env's profile is missing, stop and ask the user to run `aisaaskit login --env <env>`; never work around it with raw wrangler/D1/curl.
- Treat any result with `error.code == "AUTH_REQUIRED"` or notice `AUTH_REQUIRED_LOCAL_ONLY` as not logged in: never report that data as live Control Plane data.
- Cloudflare-side commands (`deploy push`, `env set --remote`, `deploy releases --remote`) use Wrangler auth, separate from `aisaaskit login`.

### 1. Scaffold & Build (with 4.00 MB Budget Gate)
- Scaffold a new game entry and register it in `games.json` (when creating a new title):
  - `aisaaskit game add <slug> --engine <html5|cocos|phaser> --json`
- Build target bundle with asset-db integrity retry, XHS shim injection (for `xhs`), and primary budget check:
  - `aisaaskit game build <slug> --target <web|wx|tt|xhs> --json`
  - `aisaaskit game build --all --target xhs --json`

### 2. Channel Packaging
- Package clean channel-compliant build artifacts:
  - `aisaaskit game pack <slug> --channel <playgama|crazygames|gd|poki|itch|y8|kongregate|wx|tt|xhs> --json`
- Confirm `violations` is empty and total `bytes` meets target channel constraints.

### 3. Gameplay Walkthrough & Ad Monetization Audit
- Verify Canvas/WebGL readiness, blur pause/resume, scroll lock, async CLS=0, and Play Next graph reachability (zero `orphanSlugs`):
  - `aisaaskit game walkthrough <slug> --target <web|portal|minigame> --json`
- Audit ad provider configuration, `ads.txt`, fill-loss ratios, kids/school zero-ad rule, and country/ASN effective RPM anomalies:
  - `aisaaskit game ads audit --env production --json`

### 4. Policy Sync, Qualification Precheck, Gated Publish & Distribution Tracking
- Sync versioned channel policy packs before preflight checks:
  - `aisaaskit game policy sync --channel <wx|tt|xhs|playgama|itch|poki|adsense> --json`
- Run channel compliance preflight (qualifications, age ratings, package budget, AI redlines, AdSense readiness):
  - `aisaaskit game policy check <slug> --channel <wx|tt|xhs|playgama|itch|poki|adsense> --json`
- Preview upload or prepare the A4-gated release plan (human signs off official submission):
  - `aisaaskit game publish <slug> --channel <channel> --env sandbox --dry-run --json`
  - `aisaaskit game publish <slug> --channel <channel> --env sandbox --mode preview_upload --json`
- Log external portal submission and monitor per-game engagement:
  - `aisaaskit growth distribution add --project <id> --env production --channel <channel> --target-name "<portal listing>" --status submitted --json`
  - `aisaaskit growth breakdown --project <id> --by game --days 7 --env production --json`
