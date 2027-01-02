---
name: aisaaskit-project-walkthrough
description: "[L1 Workflow] AppGraph-targeted (--affected-by latest) QA-isolated browser QA walkthrough, billing/MCP smoke check, 8-dim PNG visual+UX gate, and ticket handoff (verify live routes, test checkout, inspect page errors). Not for full Loop 1 auto-repair (use aisaaskit-loop-qa)."
---

# AISaaS Project Walkthrough & QA (`aisaaskit-project-walkthrough`)

> Layer: **L1** · Role: `project_pipeline` · Stage: **S3–S4** · Entry: `aisaaskit-project-lifecycle`

## 1. When to Use
- Pre/post-deploy QA-isolated Playwright walkthroughs, smoke/billing/MCP gates, blind 8-Dim PNG critiques, and defect ticket handoffs.

## 2. When NOT to Use (Routing)
- Loop 1 auto-repair → `aisaaskit-loop-qa`; UI craft → `aisaaskit-ui-craft`; SEO/GEO → `aisaaskit-seo-geo`; 8D growth/experiments → `aisaaskit-loop-growth`.

## 3. Core Pipeline & Commands

| Step | Action | Core Commands |
|---|---|---|
| **0. Auth & Scope** | Verify auth and scope changed routes via AppGraph diff | `aisaaskit whoami --env sandbox --json` · `aisaaskit project graph export --project <id> --json` · `aisaaskit project graph diff <base> <head> --json` |
| **1. Walkthrough** | Run QA-tagged tri-viewport (`1280×800`, `1024×768`, `390×844`) Playwright walkthrough (`--probe-4state`, `--bundle-dir`); verify universal gates + SPA `<Link>` `document.title` sync | `aisaaskit project qa walkthrough --project <id> --env sandbox --browser --all-pages --probe-4state --bundle-dir .aisaas/bundles/latest --screenshots-dir .aisaas/screenshots --json` · `aisaaskit project qa walkthrough --mode reeval --bundle-dir .aisaas/bundles/latest --json` · `aisaaskit project qa walkthrough --project <id> --env production --affected-by latest --json` |
| **2. Gates** | Blind-score `1024px`/`1280px`/`390px` PNGs (`>= 4/5`); run smoke, SEO, sandbox Miniflare billing QA & MCP gates | `aisaaskit project qa smoke --project <id> --env sandbox --all-pages --json` · `aisaaskit project qa seo --project <id> --json` · `aisaaskit project qa billing --mode sandbox --dir . --json` · `aisaaskit project qa mcp --url https://<host>/api/mcp --json` |
| **3. Triage** | Record 8-dim scores, check logs, fix-on-sight or hand off (`--file`/`<<'EOF'`) | `aisaaskit project logs --project <id> --level error --json` · `aisaaskit ops ticket create --project <id> --type bug --title "<defect>" --priority P1 --env sandbox --json` · `aisaaskit ops ticket handoff <ticket_id> --agent <agent_id> --from-role qa --to-role coder --file ./handoff.md --env sandbox --json` |

## 4. References (Load On Demand)
- QA markers, Paddle CORS/selectors, 3-stack split, billing QA, ticket CLI & rollback: [references/qa-tags-and-checks.md](./references/qa-tags-and-checks.md)
- Authoritative 8-Dim Scorecard & Domain Profiles: [../aisaaskit-ui-craft/references/eight-dim-critique-rubric.md](../aisaaskit-ui-craft/references/eight-dim-critique-rubric.md) · [../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md](../aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md)
- Auth, Takeover (`O1–O4`/`S1–S4`) & Host-2PC: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md) · [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Same-Origin QA Header & 1P Hygiene**: Carry `?utm_source=qa` (or `/?internal=1`) + same-origin `X-AISaaS-QA: 1` via `context.route('**/*', ...)` — NEVER global `extraHTTPHeaders` (breaks Paddle CORS). Verify `500ms`/`40px` (`createEngagementTracker`) & `sample` split (`persistLandingAttribution`); QA header does not waive LLM billing.
2. **Tri-State Evidence & Blind 8-Dim Gate**: Never report `passed` without runtime/PNG receipts (`unverified`/`inconclusive` wins; `PROD_GUARD_STOPPED` stays in denominator). Use `--mode capture-only`/`reeval` (`--bundle-dir`), blind-score PNGs (`>= 4/5`, `< 4/5` = P1) with SHA-256 anchors, and respect `deploy.active_experiment_scope_guard`.
3. **3-Architecture Split**: **All stacks** require zero-JS SSR, `1024×768` `/billing` `CLS <= 0.05`, tri-viewport 8-dim PNG `>= 4/5`, and unique `<title>`. **React SPA only**: verify `entry-server.tsx` + `hydrateRoot` zero-FOUC and `<Link>` `document.title` sync.
4. **Google-OAuth Billing QA & Lifetime Guard**: Run `project qa billing --mode sandbox --dir . --json` unattended (HMAC, grant, refund, `post_upgrade_quota_uplift`, `billing.byo_vs_managed_parity`, **Lifetime-blocks-Pro-Monthly**) and log `O1/O3` if live Paddle overlay lacks `--auth-cookie`.
5. **Remote Safety**: Pass explicit `--env` on remote writes, use `--file`/`<<'EOF'` per `daemon-handoff-contract.md`, and file CLI/SDK defects to `--project _platform --type sdk_bug`.
