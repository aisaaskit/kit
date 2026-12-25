---
name: aisaaskit-app-walkthrough
description: L1 workflow for AppGraph-targeted (--affected-by latest), QA-isolated headless browser and business-journey walkthroughs, structured ticket triage, and cross-agent ticket handoffs.
---

# AISaaS Application Walkthrough Workflow (L1)

Verify application journeys after code changes or deployments without polluting production business analytics.

## Hard Rules
1. **Target Resolution**: Resolve target repos via `aisaaskit project list --env production --json` and pass explicit `--project <id>` (linked via `aisaaskit project link`).
2. **Mandatory QA Isolation**: Every live HTTP and browser probe MUST carry `?utm_source=qa` (or `/?internal=1` on adopted legacy sites) and `X-AISaaS-QA: 1` (auto-injected by `aisaaskit qa smoke` and `qa walkthrough`).
3. **AppGraph-Driven Targeting**: Prefer `--affected-by latest` (compares against last deployed AppGraph) over blind full-site scans.
4. **Real Browser + Journey Evidence**: Run headless Playwright (`--browser`, `--journey tests/business.mjs`, desktop `1280×800` & `1024×768` + mobile `390×844`) and prefer `--serve` for local pre-deploy verification.
5. **Mandatory Multimodal Visual Critique (`aisaaskit-ui-craft`)**: Numeric checks (CLS, overflow) are insufficient on their own. After capturing Playwright screenshots at `1024px`, `1280px`, and `390px`, open the actual PNGs via `read_file` to inspect header overlap/wrapping, element clipping, visual hierarchy, above-the-fold tool density, and demo/AI-slop smell before declaring walkthrough `passed`.
6. **Evidence Over Claims & Fix-on-Sight**: Never report `passed` when required evidence is missing (`inconclusive` takes precedence; explicit failure overrides all). When walkthrough reveals actionable defects on authorized sites (outside active observation-window title locks), fix, re-verify, deploy, and close immediately — escalate to `in_review` (`human-owner`) ONLY on Objective Blockers (`O1–O4`) or Subjective Gates (`S1–S4`).

## Ordered Sequence
0. **Auth Preflight**: Run `aisaaskit whoami --env <env> --json` for touched remote envs (`production`/`sandbox`); never treat `AUTH_REQUIRED` fallback data as live Control Plane state.
1. **Scope Impact via AppGraph**:
   - `aisaaskit project graph export --project <id> --json`
   - `aisaaskit project graph query <node_id> --project <id> --json`
   - `aisaaskit project graph diff <base-graph.json> <head-graph.json> --json`
2. **Execute Walkthrough, Browser Audit, Visual Critique & Smoke**:
   - Sandbox dual-viewport browser walkthrough + screenshots: `aisaaskit qa walkthrough --project <id> --env sandbox --browser --all-pages --viewport 1280x800 --screenshots-dir .aisaas/screenshots --json`
   - Compact-desktop overlap audit (`1024px`): `aisaaskit qa walkthrough --project <id> --env sandbox --browser --all-pages --viewport 1024x768 --screenshots-dir .aisaas/screenshots-1024 --json`
   - **Multimodal PNG Critique**: Open the captured `1024px`, `1280px`, and `390px` PNGs with `read_file` and verify zero header overlap/wrapping, zero element clipping, clean hierarchy, above-the-fold usability, and zero placeholder/demo smell (see `aisaaskit-ui-craft`).
   - AppGraph-targeted walkthrough: `aisaaskit qa walkthrough --project <id> --affected-by latest --json`
   - Local auto-serve browser + business journey: `aisaaskit qa walkthrough --dir . --serve --browser --all-pages --journey tests/business.mjs --json`
   - Authenticated account/billing audit: pass `--auth-cookie` (remote sandbox) or `--serve --auth-session` (local seeded D1) to verify `/account` & `/billing` contrast, badges, and checkout UI.
   - Capability-specific gates (MANDATORY when declared): run `aisaaskit qa billing --dir . --json` when `billing` is wired (verifies 401/405/welcome-or-0 baseline, HMAC webhooks, FIFO grants, repeatable top-ups, partial/full refunds, and pricing ladder) and `aisaaskit qa mcp --url https://<host>/api/mcp --json` when `mcp-server` is wired (verifies 7/7 JSON-RPC compliance).
   - Multi-page smoke & static SEO/GEO audit: `aisaaskit qa smoke --project <id> --env sandbox --all-pages --json`, `aisaaskit qa smoke --dir . --serve --all-pages --json`, `aisaaskit qa seo --project <id> --json` (confirm non-HTML endpoints `/llms.txt`, `/robots.txt`, `/sitemap.xml`, `/google*.html` return HTTP `200` with `; charset=utf-8` and zero mojibake).
3. **Record, Triage & Hand Off Defects**:
   - Local offline tickets: `aisaaskit ops ticket create --type bug --title "<defect>" --priority P1 --symptoms <node_id> --env local --json`, `aisaaskit ops ticket list --env local --json`, `aisaaskit ops ticket show <ticket_id> --env local --json`, `aisaaskit ops ticket close <ticket_id> --reason fixed --env local --json`
   - Remote cross-agent tickets: `aisaaskit ops ticket create --project <id> --type bug --title "<defect>" --priority P1 --env sandbox --json`, `aisaaskit ops ticket claim <ticket_id> --agent <agent_id> --ttl-seconds 300 --env sandbox --json`, `aisaaskit ops ticket comment <ticket_id> --author <agent_id> --author-kind agent --body "<evidence>" --env sandbox --json`, `aisaaskit ops ticket handoff <ticket_id> --agent <agent_id> --from-role qa --to-role coder --summary "<facts>" --next-actions "<next>" --env sandbox --json`
4. **Inspect Runtime / Loop Logs & Report Platform Friction**:
   - `aisaaskit project logs --project <id> --level error --json` and `aisaaskit ops loops --loop-id L1_saas_qa_repair --env production --json`
   - File CLI/SDK defects immediately via `aisaaskit ops ticket create --project _platform --env production --type sdk_bug --title "<defect>" --priority P1 --json`.

## Level 3 References (Read On Demand)
- Per-site QA traffic markers (`?utm_source=qa` / `/?internal=1`), deterministic SSR/HSTS/canonical smoke (`aisaaskit qa smoke`), dual-viewport browser/CLS/core-flow checklist, and synchronous rollback loop: [references/qa-tags-and-checks.md](./references/qa-tags-and-checks.md).

## Cross-Agent Handoff & Credential Contract
- Inherit `verified_facts` / `completed_steps` from ticket memory; never repeat `dead_ends`; resolve secrets via Console vault (`aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`); never print plaintext secrets.
- When invoked by the autonomous daemon, conclude with strict JSON (`verdict`, `resolution`, `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, `evidence_refs[]`).
