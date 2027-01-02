---
name: aisaaskit-game-release
description: "[L2 Extension] HTML5 game portal & CN mini-game (WeChat/Douyin/XHS) release: game build, 4MB package budgets, portal channel packs, canvas gameplay QA, ad hygiene audit, and A4-gated publishing. Not for SaaS apps (use aisaaskit-dev)."
---

# AISaaS Game & Mini-Game Release (`aisaaskit-game-release`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S4 (Game Vertical)** · Kind: `extension` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Scaffolding, building, packaging, verifying, or preparing releases for HTML5 portals (Playgama, Poki, CrazyGames, GameDistribution, Itch, Y8, Kongregate) or CN mini-games (`wx`, `tt`, `xhs`).

## 2. When NOT to Use (Routing)
- Standard SaaS dev/billing/deploys → `aisaaskit-dev`; Non-game UI/SEO → `aisaaskit-ui-craft`/`aisaaskit-seo-geo`; Growth experiments → `aisaaskit-loop-growth`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Auth** | Verify Control Plane auth before remote policy/distribution calls | `aisaaskit whoami --env production --json` |
| **1. Build** | Register in `games.json` and build under strict 4.00 MB primary budget + XHS shim | `aisaaskit game add <slug> --engine <html5\|cocos\|phaser> --json` · `aisaaskit game build <slug> --target <web\|wx\|tt\|xhs> --json` |
| **2. Pack** | Build channel pack stripping main-site nav, AdSense & blocked fonts (0 violations) | `aisaaskit game pack <slug> --channel <playgama\|crazygames\|gd\|poki\|itch\|y8\|kongregate\|wx\|tt\|xhs> --json` |
| **3. QA & Ads** | Verify Canvas/WebGL boot, blur pause/resume, scroll lock, CLS=0, interactive playtest (FPS/state delta), Play Next & single ad-provider hygiene | `aisaaskit game walkthrough <slug> --target <web\|portal\|minigame> --json` · `aisaaskit game playtest <slug> --json` · `aisaaskit game ads audit --env production --json` |
| **4. Policy & Publish** | Sync policies, check qualifications, upload preview (`--yes`, A4 gate for official submit) & log distribution | `aisaaskit game policy sync --channel <channel> --json` · `aisaaskit game policy check <slug> --channel <channel> --json` · `aisaaskit game publish <slug> --channel <channel> --env sandbox --dry-run --json` · `aisaaskit game publish <slug> --channel <channel> --env sandbox --mode preview_upload --yes --json` · `aisaaskit growth distribution add --project <id> --env production --channel <channel> --target-name "<portal listing>" --status submitted --json` |

## 4. References (Load On Demand)
- Channel matrix, 4.00 MB budget, ad audit & preview upload runbook: [references/game-channel-runbook.md](./references/game-channel-runbook.md)
- Auth, Takeover (`S2`/`A4`) & Host-2PC: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md) · [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **4.00 MB Primary Budget**: CN mini-games (`wx`, `tt`, `xhs`) MUST pass the 4.00 MB primary package cap (offload media to subpackages/CDN).
2. **Channel Strip Hygiene**: External portal packs must strip main-site nav shells, AdSense scripts, and blocked external fonts.
3. **Single Ad Provider & Zero-Ad Kids**: Exactly one active `ad_provider`, valid `ads.txt`, zero `stripAdsense` residue, zero ads on kids/school routes.
4. **Permanent A4 Gate**: Official channel submissions and regulatory filings (software copyright, ICP/ISBN, age ratings) are permanently human-gated.
