---
name: aisaaskit-game-release
description: "[L2 Extension] HTML5 game portal & CN mini-game (WeChat/Douyin/XHS) release: game build, 4MB package budgets, portal channel packs, canvas gameplay QA, ad hygiene audit, and A4-gated publishing. Not for SaaS apps (use aisaaskit-dev)."
---

# AISaaS Game & Mini-Game Release (`aisaaskit-game-release`)

> Layer: **L2** · Role: `specialist` · Stage: **S2–S4 (Game Vertical)** · Kind: `extension` · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Scaffolding, building, packaging, verifying, or preparing a release for HTML5 game portals (Playgama, Poki, CrazyGames, GameDistribution, Itch, Y8, Kongregate) or CN mini-games (WeChat `wx`, Douyin `tt`, Xiaohongshu `xhs`).

## 2. When NOT to Use (Routing)
- **Standard tool/AI SaaS development, billing, or Cloudflare deploys** → use `aisaaskit-dev`.
- **Generic DOM/React UI craft or non-game SEO audits** → use `aisaaskit-ui-craft` or `aisaaskit-seo-geo`.
- **Cross-site growth experiments and unit economics** → use `aisaaskit-loop-growth`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Auth Preflight** | Check Control Plane auth before remote policy/distribution calls | `aisaaskit whoami --env production --json` |
| **1. Add & Build** | Register title in `games.json` and build target bundle with 4.00 MB primary budget gate + XHS shim | `aisaaskit game add <slug> --engine <html5\|cocos\|phaser> --json` · `aisaaskit game build <slug> --target <web\|wx\|tt\|xhs> --json` |
| **2. Channel Pack** | Package channel-compliant artifact stripping main-site nav, AdSense & blocked fonts; confirm 0 violations | `aisaaskit game pack <slug> --channel <playgama\|crazygames\|gd\|poki\|itch\|y8\|kongregate\|wx\|tt\|xhs> --json` |
| **3. Walkthrough, Playtest & Ads** | Verify Canvas/WebGL non-blank boot, screenshots, blur pause/resume, scroll lock, CLS=0, interactive playtest (pixel/state delta + FPS), Play Next reachability & single ad-provider hygiene | `aisaaskit game walkthrough <slug> --target <web\|portal\|minigame> --json` · `aisaaskit game playtest <slug> --json` · `aisaaskit game ads audit --env production --json` |
| **4. Policy & Publish** | Sync channel policies, check qualifications, upload preview with `--yes` (A4 human gate for official submission) & log distribution | `aisaaskit game policy sync --channel <channel> --json` · `aisaaskit game policy check <slug> --channel <channel> --json` · `aisaaskit game publish <slug> --channel <channel> --env sandbox --dry-run --json` · `aisaaskit game publish <slug> --channel <channel> --env sandbox --mode preview_upload --yes --json` · `aisaaskit growth distribution add --project <id> --env production --channel <channel> --target-name "<portal listing>" --status submitted --json` |

## 4. References (Load On Demand)
- Full channel matrix, 4.00 MB budget & zip packaging, ad audit, preview upload & distribution CLI runbook: [references/game-channel-runbook.md](./references/game-channel-runbook.md)
- Auth preflight contract: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Action-First vs `O1–O4`/`S1–S4` human takeover rubric (S2/A4 legal & channel filings): [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon JSON, handoff & Vault credential contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **4.00 MB Primary Package Budget**: CN mini-game primary packages (`wx`, `tt`, `xhs`) MUST pass the strict `4.00 MB` budget gate; offload heavy media/levels to subpackages or CDN.
2. **Channel Strip Hygiene**: External portal packs MUST strip main-site navigation shells, AdSense scripts, and blocked external font links.
3. **Single Ad Provider & Zero-Ad Kids Rule**: Maintain exactly one active `ad_provider`, valid `ads.txt`, zero `stripAdsense` residue, and strictly zero ads on kids/school routes.
4. **Permanent A4 Qualification Gate**: Official channel submissions and filings (software copyright, ICP/ISBN, age ratings) are permanently human-gated; never bypass qualification or submit unattended.
