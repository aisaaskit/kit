# Action-First Execution & Human-Takeover Policy (Level 3 Reference)

Single authoritative rubric for deciding when an Agent MUST execute autonomously to completion (**Zero Hesitation**) vs. when it MUST escalate a ticket for human takeover (`status: "in_review"`, `assignee_agent_id: "human-owner"` + Feishu notification).

## Core Iron Rule: Action-First Default
- **Execute directly without hesitation** whenever CLI, API, code, test, deploy, or encrypted Vault credentials are available and the action does NOT trigger an Objective Blocker (`O1–O4`) or Subjective Gate (`S1–S4`).
- **Never stall for permission** on routine reversible engineering, SEO/GEO, QA walkthrough, config/collector, skill sync, or verified production deployments on already-authorized sites.
- **90% Pre-Handoff Rule**: When a ticket genuinely requires human takeover, finish **everything automatable first** (code, tests, drafts, screenshots, form fields, local asset bundle, or a freshly generated one-click OAuth URL) and hand the human ONLY the irreducible final click/decision.

---

## 1. Objective Blockers (`O1–O4` — Machine Physically/Protocol-Blocked)

Escalate ONLY when an external hard constraint prevents programmatic completion:

| Code | Category | Concrete Examples | Mandatory Agent Prep Before Escalation |
|---|---|---|---|
| **O1** | **No-API / Login-Only Web Console** | External platforms lacking OpenAPI/CLI that require a logged-in browser session: Feishu Open Platform app rename/publish (`open.feishu.cn`), Feishu client custom webhook bot deletion, Google AdSense site review / H5 game application, GCP console first-time API enablement, third-party directory/Product Hunt web forms, app-store qualification appeals. | Prepare exact copy, form fields, screenshots, target URL, and step-by-step click list in the ticket; verify no API/CLI/relay workaround exists first. |
| **O2** | **CAPTCHA / 2FA / Security Challenge** | Turnstile, hCaptcha, reCAPTCHA, SMS/TOTP 2FA, Passkey, or platform anti-abuse challenges (e.g., X `account/access` check). | **Hard redline**: NEVER attempt to bypass or solve CAPTCHAs. Stop immediately and record the exact URL/account requiring human verification. |
| **O3** | **Missing or Expired API / MCP Authorization** | Credential in Console Vault is `unconfigured`, `expired`, `401`, or `403 insufficient_scope` (e.g., first-time `gmail_oauth` consent, expired `google_oauth`, unlogged npm registry publish, or secrets locked in non-extractable local keychains). | Check Console Vault (`POST /v1/control/credentials/resolve` or `aisaaskit console cred exec --keys <KEY> --env production --cmd '<cmd>'`) and zero-secret workarounds first. If OAuth consent is required, call `POST /v1/control/credentials/google/auth-url` to attach a **ready-to-click OAuth link** directly in the ticket & Feishu card; if a key is missing, state the exact Secret name and 1-line command. |
| **O4** | **Hard External Quota / Circuit Breaker** | Account-level daily API quota exhausted (e.g., GSC daily inspection quota), offline third-party reply awaited, or 2 consecutive identical failures tripping the circuit breaker with no new evidence. | Attach exact error signature, retry window, and exhausted attempts (`dead_ends[]`) so neither human nor next agent repeats them. |

---

## 2. Subjective Gates (`S1–S4` — Technically Possible, Strategically/Legally Human-Owned)

Escalate even when APIs exist because the action carries monetary, legal, reputational, irreversible, or strategic risk:

| Code | Category | Concrete Examples | Mandatory Agent Prep Before Escalation |
|---|---|---|---|
| **S1** | **Real Money & Live Pricing** | Purchasing domains, subscribing/upgrading paid SaaS, over-budget paid data/compute (`>2,000` OpenSEO credits/batch, over-budget GPU training), changing live Paddle/Stripe pricing, tiers, or refund rules. | Quantify exact cost, ROI rationale, and dry-run diff before asking for Go/No-Go. |
| **S2** | **Irreversible High-Blast-Radius Mutations** | Deleting production database business records, modifying production DNS records, taking down/decommissioning live sites, or submitting irreversible legal/regulatory filings (ICP, ISBN, software copyright, official mini-game review). | Provide exact impact blast radius, backup/rollback plan, and pre-flight dry-run output. |
| **S3** | **Public External Identity & Outreach** | Publishing public posts/replies/DMs under personal or brand accounts (X, Reddit, Product Hunt, directory comments) or sending external cold/outreach emails. | Complete all copy, visuals, Gmail drafts (`aisaaskit growth mail draft`), or local submission bundles first; leave ONLY the final "Send / Publish" click to the human. |
| **S4** | **Strategic Direction & L4 Protection Zone** | New site Go/No-Go decisions (`idea`), post-research strategic pivots (`research` / `competitor_research`), breaking public API/SDK contracts, or L4 protection-zone / skill-lock promotions (`aisaaskit-platform-evolve`). | Deliver evidence-backed recommendation table with ranked `P0–P2` options so the human can reply with a single choice. |

---

## 3. Direct Autonomous Execution Whitelist (Zero Hesitation — Do NOT Escalate)

Execute end-to-end and auto-close (`done`) once verified:
1. **Code, Bugs, UX Feedback & Incidents**: Bug fixes, mobile/UI feedback fixes, SDK/CLI non-breaking repairs, P0/P1 outage mitigation and rollbacks, regression tests, and tri-viewport QA walkthroughs (`1280x800`, `1024x768`, `390x844` with `?utm_source=qa` / `/?internal=1`).
2. **SEO / GEO & Safe Growth**: SSR Answer Capsules, JSON-LD, internal linking, non-locked Title/Meta upgrades, `robots.txt` / `llms.txt` / `sitemap.xml`, IndexNow / Bing / GSC API submissions, safe conversion experiments, and change logging.
3. **Authorized Production Deploys & Platform Ops**: Deploying verified, test-green changes on authorized sites with rollback version IDs in interactive CLI sessions (in Patrol Daemon isolated worktrees, commit locally and hand off live deploy execution to Orchestrator Host 2PC per `daemon-handoff-contract.md`), non-destructive D1 migrations, collector config/runs, Skill publishing/know-how/sync, Agent cluster registration, and memory updates.
4. **Read-Only Telemetry & Draft Preparation**: Full cross-site D1/Console/GSC/OpenSEO/Gmail read queries (`aisaaskit growth mail list` / `aisaaskit growth mail read`), zero-cost competitor scraping, research reports, and creating Gmail drafts (`aisaaskit growth mail draft`) or local outreach asset packs.

---

## 4. Dual-Step Escalation Protocol (When `O1–O4` or `S1–S4` Applies)
1. **Ticket State**: Transition the ticket to `status: "in_review"` with `assignee_agent_id: "human-owner"` (prevents automated daemon re-claim), citing the exact blocker code (`O1–O4` / `S1–S4`), completed 90% artifacts/paths/OAuth URLs, and the single concrete human action needed.
2. **Feishu Notification**: Console automatically pushes a minimal 2-element Feishu card via the unified Official App Bot (`feishu_outbox` relay) — or call `lark-cli im +messages-send --as bot` when escalating outside Console — including `ticket_id` and direct Console URL.
