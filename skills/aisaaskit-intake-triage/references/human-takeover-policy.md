# Action-First Execution & Human-Takeover Policy (Single Source of Truth)

Authoritative rubric deciding when an agent MUST execute autonomously to completion vs. escalate (`status: "in_review"`, `assignee_agent_id: "human-owner"` + Feishu notification).

## Core Iron Rule: Action-First + 90% Pre-Handoff
- Execute directly whenever CLI, API, code, tests, deploy, or Vault credentials are available and no `O1–O4` or `S1–S4` gate triggers.
- When escalation is required, complete **everything automatable first** (code, tests, drafts, screenshots, form fields, asset bundles, or one-click OAuth URL) and hand the human ONLY the irreducible final click/decision.

## 1. Objective Blockers (`O1–O4` — Machine/Protocol-Blocked)
| Code | Category | Examples | Mandatory Agent Prep |
|---|---|---|---|
| **O1** | **No-API / Login-Only Console** | Feishu Open Platform rename/publish, AdSense site review, GCP first-time API enablement, third-party directory/PH web forms, app-store appeals | Supply exact copy, fields, screenshots, URL & step-by-step click list after confirming no API/CLI exists |
| **O2** | **CAPTCHA / 2FA / Challenge** | Turnstile, hCaptcha, reCAPTCHA, SMS/TOTP 2FA, Passkey, X `account/access` | **Never bypass or solve CAPTCHAs.** Stop immediately and record exact URL/account |
| **O3** | **Missing / Expired Auth** | Vault credential `unconfigured`/`expired`/`401`/`403` (first-time `gmail_oauth`, expired `google_oauth`, unlogged npm publish) | Check Vault (`aisaaskit console cred exec --keys <KEY> --env production --cmd '<cmd>'`) first; attach `POST /v1/control/credentials/google/auth-url` link or exact missing Secret name |
| **O4** | **Hard Quota / Breaker** | Daily API quota exhausted (GSC inspection), awaiting offline reply, or 2 identical failures tripping circuit breaker | Attach error signature, retry window & `dead_ends[]` |

## 2. Subjective Gates (`S1–S4` — Human-Owned Risk)
| Code | Category | Examples | Mandatory Agent Prep |
|---|---|---|---|
| **S1** | **Real Money & Live Pricing** | Buying domains, paid SaaS, `>2,000` OpenSEO cr/batch, over-budget GPU training, changing live Paddle/Stripe prices/tiers/refunds | Quantify exact cost, ROI & dry-run diff |
| **S2** | **Irreversible High-Blast-Radius** | Deleting prod DB business rows, editing prod DNS, decommissioning live sites, legal/regulatory filings (ICP/ISBN/copyright/mini-game review) | Document blast radius, backup/rollback plan & dry-run output |
| **S3** | **Public Identity & Outreach** | Publishing public posts/replies/DMs (X, Reddit, PH, directories) or sending external cold/outreach emails | Finish copy, visuals, Gmail drafts (`growth mail draft`) or submission packs; leave ONLY final Send/Publish |
| **S4** | **Strategic & L4 Protection Zone** | New site Go/No-Go (`idea`), post-research pivots, breaking public API/SDK contracts, L4 protection-zone / skill-lock promotions | Deliver evidence-backed ranked `P0–P2` decision table |

## 3. Autonomous Execution Whitelist (Zero Hesitation)
1. **Code, Bugs & QA**: Bug/UI fixes, non-breaking SDK/CLI repairs, P0/P1 rollbacks, regression tests, tri-viewport walkthroughs (`?utm_source=qa` / `/?internal=1`).
2. **SEO / GEO & Safe Growth**: SSR Answer Capsules, JSON-LD, internal links, non-locked meta, `robots.txt`/`llms*.txt`/`sitemap.xml`, IndexNow/Bing/GSC API, safe experiments & change logging.
3. **Authorized Deploys & Ops**: Verified deploys on authorized sites (interactive CLI ships directly; Patrol Daemon commits locally for Host 2PC per [daemon-handoff-contract.md](../../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)), non-destructive D1 migrations, collectors, skill sync, cluster registration & memory updates.
4. **Read-Only Telemetry & Drafts**: D1/Console/GSC/OpenSEO/Gmail reads (`growth mail list`/`read`), zero-cost spy/research, Gmail drafts (`growth mail draft`) & local outreach packs.

## 4. Dual-Step Escalation Protocol
1. **Ticket**: Set `status: "in_review"` and `assignee_agent_id: "human-owner"`, citing exact blocker code (`O1–O4`/`S1–S4`), completed 90% artifacts/URLs, and the single concrete human action.
2. **Feishu**: Console pushes a 2-element Feishu card via Official App Bot (`feishu_outbox`), or call `lark-cli im +messages-send --as bot` outside Console with `ticket_id` + Console URL.
