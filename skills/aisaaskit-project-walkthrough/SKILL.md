---
name: aisaaskit-project-walkthrough
description: "[L1 Workflow] AppGraph-targeted (--affected-by latest) QA-isolated browser QA walkthrough, billing/MCP smoke check, 8-dim PNG visual+UX gate, and ticket handoff (verify live routes, test checkout, inspect page errors). Not for full Loop 1 auto-repair (use aisaaskit-loop-qa)."
---

# AISaaS Project Walkthrough & QA (`aisaaskit-project-walkthrough`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S3–S4 (Sandbox & Post-Deploy QA)** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Pre/post-deploy QA-isolated Playwright walkthroughs, smoke/billing/MCP gates, 8-Dim PNG critiques, and defect ticket handoffs.

## 2. When NOT to Use (Routing)
- Loop 1 auto-repair → `aisaaskit-loop-qa`; UI craft → `aisaaskit-ui-craft`; SEO/GEO → `aisaaskit-seo-geo`; 8D growth/experiments → `aisaaskit-loop-growth`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Auth & Scope** | Verify auth and scope changed routes via AppGraph diff | `aisaaskit whoami --env sandbox --json` · `aisaaskit project graph export --project <id> --json` · `aisaaskit project graph diff <base> <head> --json` |
| **1. Browser Walkthrough** | Run QA-tagged tri-viewport (`1280×800`, `1024×768`, `390×844`) Playwright walkthrough; check universal gates + React SPA `<Link>` `document.title` sync | `aisaaskit project qa walkthrough --project <id> --env sandbox --browser --all-pages --viewport 1280x800 --screenshots-dir .aisaas/screenshots --json` · `aisaaskit project qa walkthrough --project <id> --env production --affected-by latest --json` |
| **2. 8-Dim & Capability Gates** | Score `1024px`/`1280px`/`390px` PNGs via `read_file` (`>= 4/5`); run smoke, SEO, sandbox Miniflare billing QA & MCP gates | `aisaaskit project qa smoke --project <id> --env sandbox --all-pages --json` · `aisaaskit project qa seo --project <id> --json` · `aisaaskit project qa billing --mode sandbox --dir . --json` · `aisaaskit project qa mcp --url https://<host>/api/mcp --json` |
| **3. Triage & Handoff** | Record 8-dim scores & findings, check logs, fix-on-sight or hand off (`--file` or `<<'EOF'` in `zsh`) | `aisaaskit project logs --project <id> --level error --json` · `aisaaskit ops ticket create --project <id> --type bug --title "<defect>" --priority P1 --env sandbox --json` · `aisaaskit ops ticket handoff <ticket_id> --agent <agent_id> --from-role qa --to-role coder --file ./handoff.md --env sandbox --json` |

## 4. References (Load On Demand)
- QA markers, 3-architecture gate split, Google-OAuth billing QA, Paddle selectors, ticket CLI & rollback: [references/qa-tags-and-checks.md](./references/qa-tags-and-checks.md)
- Domain Profiles & 8-Dim Scorecard: [../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md](../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md)
- Auth preflight: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Action-First vs `O1–O4`/`S1–S4` rubric: [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon JSON & Vault contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Same-Origin QA Header, 1P Telemetry Hygiene & Cost Awareness**: Every live probe MUST carry `?utm_source=qa` (or `/?internal=1`) and same-origin `X-AISaaS-QA: 1` via `context.route('**/*', ...)` — NEVER global `extraHTTPHeaders` (breaks Paddle CORS). Verify real-user 1P telemetry uses `500ms` dwell + `40px` scroll debounce (`createEngagementTracker`) and `sample` split tagging (`persistLandingAttribution`) so bounces/demos never distort funnels; `X-AISaaS-QA: 1` does not waive upstream LLM billing.
2. **Evidence Over Claims, Scope-Aware Experiment Window & 8-Dim Gate**: Never report `passed` without screenshots/journey evidence (`inconclusive` wins); open `1024px`/`1280px`/`390px` PNGs via `read_file` and score all 8 dims (`< 4/5` = P1). Respect Scope-Aware experiment windows (`deploy.active_experiment_scope_guard`: backend-only `scope_safe: true` deploys pass; frozen route edits require `--override-experiment-guard`).
3. **3-Architecture Gate Split**: **All stacks** MUST pass zero-JS SSR first paint, `1024×768` `/billing` `CLS <= 0.05`, tri-viewport 8-dim PNG `>= 4/5`, and unique route `<title>`. **React SPA only**: verify `entry-server.tsx` + `hydrateRoot` zero-FOUC and `<Link>` `document.title` updates (`/billing` <-> `/account`).
4. **Google-OAuth Billing QA & Lifetime Guard**: On Google-OAuth-only sites, run `project qa billing --mode sandbox --dir . --json` unattended (signature, grant, refund, `post_upgrade_quota_uplift`, `billing.byo_vs_managed_parity`, **Lifetime-blocks-Pro-Monthly**) and log `O1/O3` if live Paddle overlay lacks `--auth-cookie`.
5. **Explicit `--env`, `zsh` Quoting & Platform Escalation**: Pass `--env` on all remote writes, avoid double-quoted backticks in `zsh` (`--file`/`<<'EOF'`), and file SDK/CLI bugs to `--project _platform --type sdk_bug`.
