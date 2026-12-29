# Competitor Teardown Mode (`competitor_research` · Level 3 Reference)

Load this reference when running `aisaaskit-research` in **Competitor Mode** (structured competitor teardown and counter-move planning).

## Standard 4-Step Competitor Teardown Procedure

### Step 1: Capture Own-Site Baseline (`aisaaskit` CLI)
Pull our current 28-day performance, conversion funnel, SEO/indexing health, and prior competitor memories:
```bash
aisaaskit growth diagnose --project <id> --days 28 --env production --json
aisaaskit growth funnel --project <id> --days 28 --env production --json
aisaaskit growth seo --project <id> --days 28 --env production --json
aisaaskit ops memory search --project <id> --query 'competitor' --env production --json
```

### Step 2: Zero-Cost Competitor Structural Scrape & Stack Probe
Run local deterministic inspection on each target competitor URL (home, core tool/landing, and pricing pages):
```bash
aisaaskit discover spy --url 'https://<competitor-domain>' --json
aisaaskit discover serp --query '<target-keyword>' --json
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
