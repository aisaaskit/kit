# Topic Research Mode (`research` · Level 3 Reference)

Load this reference when running `aisaaskit-research` in **Topic Mode** (technical, market, pricing, ecosystem, or policy research).

## Standard 4-Step Topic Research Procedure

### Step 1: Ground in Fleet & Platform Context
Check existing AISaaS portfolio constraints, live site metrics, and durable operational memory before searching externally:
```bash
aisaaskit project list --env production --json
aisaaskit ops memory search --query '<topic>' --env production --json
aisaaskit growth diagnose --project <id> --days 28 --env production --json
aisaaskit growth seo --project <id> --days 28 --env production --json
```
For new opportunity or ecosystem pain validation, run zero-cost discovery probes:
```bash
aisaaskit discover brief --seed '<topic>' --site-type tool --json
aisaaskit discover pain --query '<topic>' --limit 10 --json
```

### Step 2: Multi-Source External Verification
Cross-check at least 2–3 authoritative primary sources (official docs, pricing pages, changelogs, regulatory/platform policies, or empirical benchmarks):
- Capture exact effective dates, pricing tiers, hard quotas/limits, licensing/trademark clauses, and lock-in constraints (when probing authenticated Vault-backed APIs in read-only mode, resolve keys in memory via `aisaaskit console cred exec --keys <KEY> --env production --cmd '<cmd>'`).
- Note any conflicts between marketing claims and technical documentation or community issue threads.

### Step 3: Synthesize Decision-Ready Report
Deliver a crisp, structured brief containing:
1. **Executive Verdict**: Clear `Go` / `Watch` / `No-Go` (or ranked Option A/B/C) with a 2-sentence rationale.
2. **Structured Comparison Table**: Options/vendors/approaches across cost, capability, latency/limits, maintenance burden, and ecosystem fit.
3. **Risks & Redlines**: Policy/trademark exposure, vendor lock-in, unit-economics ceiling, and explicit blind spots.
4. **Prioritized Recommendations**: Top 3 actionable next steps with target `project_id`, expected impact, and suggested follow-up work order type.

### Step 4: Finalize for Human Review
- Never auto-implement findings inside a research work order.
- Conclude with `resolution: "needs_review"` and concrete `next_actions[]` so the user or intake loop can approve downstream execution.
