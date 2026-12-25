---
name: aisaaskit-competitor-research
description: >-
  Structured competitor teardown workflow (positioning, pricing/paywall, UX
  funnel, SEO/GEO visibility gap, tech stack, and prioritized counter-moves;
  strictly read-only, zero code edits or deploys).
layer: L1
work_order_type: competitor_research
default_autonomy: A2
---

# AISaaS Competitor Research Workflow (`aisaaskit-competitor-research`)

Produce surgical, evidence-based competitor teardowns comparing target competitors against our live AISaaS site baseline. **Strictly read-only**: NEVER edit site code, commit changes, or deploy.

## Hard Rules

1. **Modern Telemetry Only**: Read own-site baselines exclusively via `console.aisaaskit.app` / `aisaaskit` `growth` CLI (`diagnose`, `funnel`, `seo`). **NEVER** reference retired legacy dashboard MCPs or hand-written scraper curls.
2. **Zero-Cost Local Scraping First**: Use `aisaaskit discover spy` and `aisaaskit discover serp` (0 credits) before ever proposing paid SERP/backlink queries.
3. **Human Review Gate**: Always conclude with `resolution: "needs_review"` so a human approves counter-moves before shipping code or experiments.

## Standard 4-Step Procedure

### Step 1: Capture Own-Site Baseline (`aisaaskit` CLI)
Pull our current 28-day performance, conversion funnel, SEO/indexing health, and prior competitor memories:
```bash
aisaaskit growth diagnose --project <id> --days 28 --env production --json
aisaaskit growth funnel --project <id> --days 28 --env production --json
aisaaskit growth seo --project <id> --days 28 --env production --json
aisaaskit ops memory search --project <id> --query "competitor" --env production --json
```

### Step 2: Zero-Cost Competitor Structural Scrape & Stack Probe
Run local deterministic inspection on each target competitor URL (home, core tool/landing, and pricing pages):
```bash
aisaaskit discover spy --url "https://<competitor-domain>" --json
aisaaskit discover serp --query "<target-keyword>" --json
```
Extract and record:
- **SEO/GEO Structure**: `<title>` & `<meta description>` lengths, H1–H3 outline, JSON-LD schema types (`FAQPage`, `HowTo`, `SoftwareApplication`), SSR word count, `/sitemap.xml` scale, and `/llms.txt`.
- **UX & Funnel Immediacy**: Above-the-fold CTA, zero-login vs login wall, interactive tool immediacy, sample input friction, and export/share triggers.
- **Pricing & Stack**: Monetization model (ads vs freemium vs subscription), pricing table tiers/anchors, billing provider, and frontend/edge stack signals.

### Step 3: Build Side-by-Side Competitor vs. Us Gap Matrix
Compare every audited competitor against our baseline across 6 dimensions:
| Dimension | Competitor(s) | Our Site (`<project_id>`) | Verified Gap / Advantage |
|---|---|---|---|
| Positioning & Hook | ... | ... | ... |
| Pricing & Paywall | ... | ... | ... |
| UX Funnel & Time-to-Value | ... | ... | ... |
| SEO / SSR & Schema | ... | ... | ... |
| GEO / AI Citation Readiness | ... | ... | ... |
| Tech Stack & Speed | ... | ... | ... |

### Step 4: Prioritize Counter-Moves & Return `needs_review`
Propose 3–5 concrete, non-generic counter-moves ranked `P0`–`P2` (each specifying target URL/module, differentiation angle, expected metric direction, and observation-window guardrails). Always return `resolution: "needs_review"`.

## Cross-Agent Handoff, Daemon JSON & Credential Contract

- **Cross-Agent Memory Continuity**: Always read `PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT` first — inherit `verified_facts` and `completed_steps`, NEVER repeat `dead_ends`, and directly address human review comments in `threads` and project `memories`.
- **Unified CLI & Vault Discipline**: Prefer `aisaaskit` CLI (`ops ticket`, `ops cluster`, `ops memory`, `growth ...`) and the Console encrypted credentials vault (`POST /v1/control/credentials/resolve` or `aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`). Never print plaintext secrets.
- **Daemon Structured JSON Output**: When invoked by the autonomous daemon, conclude with strict JSON containing `verdict` (`passed|failed|inconclusive`), `resolution` (`needs_review|blocked`; always `"needs_review"` for completed teardowns), `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, and `evidence_refs[]`.
