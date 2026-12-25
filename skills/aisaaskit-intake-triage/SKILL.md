---
name: aisaaskit-intake-triage
description: >-
  Unified Front-Desk Analysis Agent protocol across Feishu, Console
  (SmartIntakePanel), and CLI (aisaaskit ops cluster intake). Routes requests into
  answer_data (zero ticket), clarify (zero ticket), or dispatch (create & assign).
layer: L1
work_order_type: ops
default_autonomy: A1
---

# AISaaS Front-Desk Intake & Triage Protocol (`aisaaskit-intake-triage`)

Unified Front-Desk Analysis Agent protocol across **Feishu**, **Console (`SmartIntakePanel`)**, and **CLI (`aisaaskit ops cluster intake`)**. Classifies every incoming natural-language request into exactly one of three modes before creating any ticket.

## Pre-Routing Context Grounding

Before deciding a routing mode, inspect live Control Plane state rather than guessing:
```bash
aisaaskit project list --env production --json
aisaaskit ops ticket list --all --env production --json
aisaaskit ops cluster status --env production --json
aisaaskit ops cluster category list --env production --json
```
CLI unified intake entrypoint:
```bash
aisaaskit ops cluster intake --text "<user request>" --source cli --env production --json
```

## 3-Mode Routing Rules (Strict)

### Mode 1: `answer_data` — Direct Read-Only Answer (**ZERO Ticket Creation**)
- **When**: User asks a read-only question about traffic, GSC/SEO/GEO metrics, funnels, unit economics, open tickets, cluster/agent status, or stored memories.
- **Action**: Query live data via `aisaaskit` CLI (`growth diagnose`, `growth funnel`, `growth seo`, `ops ticket list`, `ops cluster status`, `ops memory search`) or Console D1, and reply directly with exact numbers and timestamps.
- **Hard Rule**: **NEVER** create a ticket for pure read-only queries.

### Mode 2: `clarify` — Data-Grounded Clarification (**ZERO Ticket Creation**)
- **When**: Request is ambiguous or underspecified (missing target `project_id`, unclear goal/scope, conflicting priorities, or potential duplicate of an existing open ticket).
- **Action**: Inspect live projects (`project list`) and open tickets (`ops ticket list --all`) first, then return **2–3 concrete, data-grounded clarifying questions** (listing matching projects or overlapping open ticket IDs so the user can reply in one line).
- **Hard Rule**: **NEVER** create a speculative ticket while scope is ambiguous.

### Mode 3: `dispatch` — Structured Work Order Creation & Assignment
- **When**: Request is a clear, actionable task (bug fix, feature build, QA walkthrough, growth/SEO optimization, topic research, competitor teardown, or SDK/ops task).
- **Action**:
  1. Dynamically classify against live `task_categories` (`ops cluster category list` — never hardcode stale category maps).
  2. Resolve exact `project_id` (or `_platform` for SDK/CLI/Console work) and `priority` (`P0`–`P3`); check open tickets to avoid duplicates.
  3. Create a `ready` ticket and dispatch to the highest-scoring online specialist Agent + bound Skill:
     ```bash
     aisaaskit ops ticket create --project <id> --type <category> --title "<concise title>" --priority P2 --env production --json
     aisaaskit ops cluster dispatch --env production --json
     ```
  4. Report `ticket_id`, assigned `agent_id`, bound `skill_id`, and priority back to the requester.

## Action-First Autonomy & Human-Takeover Boundary (Objective vs. Subjective)
- **Default = Execute Directly (Zero Hesitation)**: Whenever CLI, API, code, test, deploy, or Console Vault credentials exist and no redline below is hit, execute end-to-end and auto-close — NEVER pause to ask permission.
- **Escalate (`in_review` + `assignee_agent_id: "human-owner"` + Feishu card) ONLY when hitting**:
  - **Objective Blockers (`O1–O4`)**: No-API login-only web console (`O1`), CAPTCHA/2FA/security challenge (`O2`), missing/expired API or MCP auth (`O3` — attach a freshly generated one-click OAuth link if available), or hard external quota/circuit breaker (`O4`).
  - **Subjective Gates (`S1–S4`)**: Real-money spend / live pricing changes (`S1`), irreversible destructive DB / DNS / official filings (`S2`), public external posting / sending emails (`S3` — prepare full copy or Gmail draft via `aisaaskit mail draft` first), or strategic Go/No-Go / L4 promotion (`S4`).
- Full Objective vs. Subjective matrix, 90% pre-handoff checklist, and direct-execution whitelist: [references/human-takeover-policy.md](./references/human-takeover-policy.md).

## Cross-Agent Handoff, Daemon JSON & Credential Contract

- **Cross-Agent Memory Continuity**: Always read `PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT` first — inherit `verified_facts` and `completed_steps`, NEVER repeat `dead_ends`, and directly address human review comments in `threads` and project `memories`.
- **Unified CLI & Vault Discipline**: Prefer `aisaaskit` CLI (`ops ticket`, `ops cluster`, `ops memory`, `growth ...`) and the Console encrypted credentials vault (`POST /v1/control/credentials/resolve` or `aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`). Never print plaintext secrets.
- **Daemon Structured JSON Output**: When invoked by the autonomous daemon, conclude with strict JSON containing `verdict` (`passed|failed|inconclusive`), `resolution` (`fixed|needs_review|blocked`), `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, and `evidence_refs[]`.
