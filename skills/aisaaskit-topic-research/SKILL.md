---
name: aisaaskit-topic-research
description: >-
  Deep technical, market, pricing, ecosystem, or policy topic research workflow
  (strictly read-only, zero code edits or deploys). Synthesizes multi-source
  evidence into structured comparison tables, risks, and Go/No-Go recommendations.
layer: L1
work_order_type: research
default_autonomy: A2
---

# AISaaS Topic Research Workflow (`aisaaskit-topic-research`)

Execute deep, evidence-backed technical, market, pricing, ecosystem, or policy research. **Strictly read-only**: NEVER modify application code, commit to site repos, alter production D1/DNS/billing, or deploy.

## Hard Rules

1. **Zero Side Effects**: No code edits, no deployments, no external posts, no paid API spend over budget without human approval.
2. **Evidence Over Speculation**: Every claim, price, policy limit, or benchmark must cite a live CLI readout, official doc/URL, or dated primary source. Never fabricate volume, pricing, or benchmark numbers — explicitly label gaps as `unverified`.
3. **Human Review Gate**: Always return `resolution: "needs_review"` so a human reviews the report and decides whether to spawn downstream dev or growth tickets.

## Standard 4-Step Procedure

### Step 1: Ground in Fleet & Platform Context
Check existing AISaaS portfolio constraints, live site metrics, and durable operational memory before searching externally:
```bash
aisaaskit project list --env production --json
aisaaskit ops memory search --query "<topic>" --env production --json
aisaaskit growth diagnose --project <id> --days 28 --env production --json
aisaaskit growth seo --project <id> --days 28 --env production --json
```
For new opportunity or ecosystem pain validation, also run zero-cost discovery probes:
```bash
aisaaskit discover brief --seed "<topic>" --site-type tool --json
aisaaskit discover pain --query "<topic>" --limit 10 --json
```

### Step 2: Multi-Source External Verification
Cross-check at least 2–3 authoritative primary sources (official docs, pricing pages, changelogs, regulatory/platform policies, or empirical benchmarks):
- Capture exact effective dates, pricing tiers, hard quotas/limits, licensing/trademark clauses, and lock-in constraints.
- Note any conflicts between marketing claims and technical documentation or community issue threads.

### Step 3: Synthesize Decision-Ready Report
Deliver a crisp, structured brief containing:
1. **Executive Verdict**: Clear `Go` / `Watch` / `No-Go` (or ranked Option A/B/C) with 2-sentence rationale.
2. **Structured Comparison Table**: Options/vendors/approaches across cost, capability, latency/limits, maintenance burden, and ecosystem fit.
3. **Risks & Redlines**: Policy/trademark exposure, vendor lock-in, unit-economics ceiling, and explicit blind spots.
4. **Prioritized Recommendations**: Top 3 actionable next steps with target `project_id`, expected impact, and suggested follow-up work order type.

### Step 4: Finalize for Human Review
- Never auto-implement findings inside a research work order.
- Conclude with `resolution: "needs_review"` and concrete `next_actions[]` so the user or intake loop can approve execution.

## Cross-Agent Handoff, Daemon JSON & Credential Contract

- **Cross-Agent Memory Continuity**: Always read `PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT` first — inherit `verified_facts` and `completed_steps`, NEVER repeat `dead_ends`, and directly address human review comments in `threads` and project `memories`.
- **Unified CLI & Vault Discipline**: Prefer `aisaaskit` CLI (`ops ticket`, `ops cluster`, `ops memory`, `growth ...`) and the Console encrypted credentials vault (`POST /v1/control/credentials/resolve` or `aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`). Never print plaintext secrets.
- **Daemon Structured JSON Output**: When invoked by the autonomous daemon, conclude with strict JSON containing `verdict` (`passed|failed|inconclusive`), `resolution` (`needs_review|blocked`; always `"needs_review"` for completed research reports), `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, and `evidence_refs[]`.
