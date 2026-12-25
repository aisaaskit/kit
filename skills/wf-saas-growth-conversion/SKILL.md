---
name: wf-saas-growth-conversion
description: >-
  L3 Closed-Loop 3 (L3_saas_growth_conversion) orchestrator for multi-site
  8-dimension growth audits, D1 non-QA funnel forensics, SEO/GEO acquisition,
  4-layer unit economics, distribution, and confound-protected conversion
  experiments.
layer: L3
loop_id: L3_saas_growth_conversion
workflow_id: wf-saas-growth-conversion
work_order_type: growth
default_autonomy: A2
---

# Loop 3: SaaS Growth & Conversion Optimization (`wf-saas-growth-conversion`)

Drives measurable improvements in SEO/GEO acquisition, first-value activation, paid conversion, ad monetization, distribution, and 4-layer unit economics while enforcing telemetry hygiene and experiment causality.

## Decision Tree & Ordered Steps

1. **`detect` (`gate` · `growth-analyst`)** — `aisaaskit growth sync status --env production --json` & `aisaaskit growth audit --days 7 --env production --json`
   - **Telemetry-First & Blind-Spot Iron Rule**: Verify sync watermarks, tracking inversions, and `data_coverage.blind_spots` BEFORE attributing any metric drop. If tracking is broken, open a Loop 1 `bug` ticket and block conversion edits.
2. **`diagnose` (`skill` · `growth-analyst`)** — `aisaaskit growth diagnose --project <id> --days 7 --env production --json`, `aisaaskit growth funnel --project <id> --days 28 --env production --json`, `aisaaskit growth economics --project <id> --days 7 --env production --json`, `aisaaskit growth seo --project <id> --days 28 --env production --json`
   - Follow up macro cliffs with 5–10 real non-QA D1 session trails before coding.
   - Respect archetype boundaries: **Free tools** (no blind login walls; optimize export/batch/API), **AI tools** (paywall masking, refund guards, 3–5B small-model margin), **Game portals** (solver-to-game handoff, tiered indexing, ad fill & per-country RPM).
   - Route broken functional journeys to Loop 1 (`wf-saas-qa-repair`) before starting an experiment.
3. **`plan` (`skill` · `planner`)** — `aisaaskit growth experiment create --project <id> --env production --json`
   - Fix hypothesis, baseline, primary metric, guardrails, minimum sample, and observation window under cloud `canary_mutex` (`single-canary-per-site`).
4. **`act` (`command` · `builder` + `inspector`)** — **Synchronous Ship & Mandatory QA Walkthrough**
   - Complete edit -> build -> full test -> deploy -> dual-viewport `aisaaskit qa walkthrough` (rollback on fail) -> dual change log (`aisaaskit growth change log --project <id> --env production --json` + `.aisaas/state/growth-ledger.json`) synchronously before exiting.
5. **`attribute` (`gate` · `evaluator`)** — `aisaaskit growth experiment evaluate --project <id> --env production --json`
   - Never conclude before `window_days` and `min_sample_size` complete (unless a P0 error/revenue regression fires). P0/P1 hotfix preemption marks experiments `confounded_by_release`.

## Level 3 References (Read On Demand)
- Full 8-dimension audit, D1 non-QA session forensics, IndexNow, 4-layer economics, promotion loop & experiment CLI commands: [references/growth-ops-and-funnel.md](./references/growth-ops-and-funnel.md).
- Archetype growth playbooks, QA traffic markers & D1 forensic hygiene filters: [references/site-profiles-index.md](./references/site-profiles-index.md).

## Hard Guardrails & Cross-Agent Contract
- **Action-First Growth Execution**: Ship safe SSR/SEO/GEO improvements, internal links, IndexNow/Bing submissions, and non-destructive conversion experiments end-to-end without pausing for approval (`resolution: "fixed"`). Escalate to `in_review` (`human-owner`) ONLY on Objective Blockers (`O1–O4`: no-API admin console, CAPTCHA, expired/missing OAuth — attach a one-click auth link) or Subjective Gates (`S1–S4`: paid spend `>2,000` credits/batch, live pricing/DNS/DB delete, public outreach posting or sending emails — complete copy/assets or Gmail drafts via `aisaaskit mail draft` first). Never churn active observation windows.
- Two consecutive opposite-direction edits on the same module within 24h trip the ping-pong breaker (`blocked`).
- Inherit `verified_facts` / `completed_steps` from ticket memory; resolve platform credentials (`devto_api_key`, `mcp_registry_ed25519_*`, `paddle_*`, `google_login_oauth_client` — see `references/growth-ops-and-funnel.md` §5) via Console vault (`aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"` or `POST /v1/control/credentials/resolve`); never print plaintext secrets.
- When invoked by the autonomous daemon, conclude with strict JSON (`verdict`, `resolution`, `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, `evidence_refs[]`).
