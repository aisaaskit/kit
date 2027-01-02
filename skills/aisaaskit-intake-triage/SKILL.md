---
name: aisaaskit-intake-triage
description: "[L1 Ops] Front-desk request triage across Feishu, Console, and CLI: live fleet data Q&A (answer_data, 0 ticket), ambiguity check (clarify, 0 ticket), or ticket dispatch. Not for single-app dev (aisaaskit-project-lifecycle) or direct code repair (aisaaskit-loop-qa)."
---

# AISaaS Front-Desk Intake & Triage (`aisaaskit-intake-triage`)

> Layer: **L1** · Role: `platform_ops` · Scope: **Fleet Intake Ops** · Single-app devs start at `aisaaskit-project-lifecycle`

## 1. When to Use
- Grounding natural-language requests from Feishu, Console `SmartIntakePanel`, or CLI (`aisaaskit ops cluster intake`) against live fleet state to answer directly, clarify, or dispatch a ticket.

## 2. When NOT to Use (Routing)
- Single-project build/deploy → `aisaaskit-project-lifecycle` (`aisaaskit next`); Executing dispatched repair/growth/SEO/research → bound L1/L2 skill (`aisaaskit-loop-qa`, `aisaaskit-loop-sdk`, `aisaaskit-loop-growth`, `aisaaskit-seo-geo`).

## 3. Core Pipeline & Commands

### Pre-Routing Grounding (single-quote free-text strings; never double-quote backticks/`$`)
```bash
aisaaskit project list --env production --json
aisaaskit ops ticket list --all --env production --json
aisaaskit ops cluster status --env production --json
aisaaskit ops cluster category list --env production --json
aisaaskit ops cron list --env production --json
aisaaskit ops cluster intake --text '<user request>' --source cli --env production --json
```

### Strict 3-Mode Routing Table

| Mode | Trigger | Required Action | Ticket Rule |
|---|---|---|---|
| **`answer_data`** | Read-only query (traffic, SEO, funnel, economics, tickets, cluster, crons, memories) | Query live CLI (`aisaaskit growth diagnose --project <id> --env production --json` · `aisaaskit growth funnel --project <id> --env production --json` · `aisaaskit growth seo --project <id> --env production --json` · `aisaaskit ops memory search --query '<topic>' --env production --json`) and reply with exact numbers + timestamps | **ZERO ticket** |
| **`clarify`** | Missing `project_id`, ambiguous scope, priority conflict, or possible open duplicate | Inspect projects & open tickets first; ask 2–3 concrete data-grounded questions | **ZERO ticket** |
| **`dispatch`** | Clear, actionable task with unambiguous `project_id` (or `_platform`) and category | Classify via `ops cluster category list`, create `ready` ticket (single-quote/`<<'EOF'`), dispatch, and report `ticket_id` + `agent_id` + `skill_id` | `aisaaskit ops ticket create --project <id> --type <category> --title '<title>' --priority P2 --env production --json` · `aisaaskit ops cluster dispatch --env production --json` |

## 4. References (Load On Demand)
- Authoritative Action-First whitelist, `O1–O4`/`S1–S4` rubric & Feishu escalation protocol: [references/human-takeover-policy.md](./references/human-takeover-policy.md)
- Daemon JSON, Host-2PC & Vault contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Zero Speculative Tickets**: Never open tickets for `answer_data` or `clarify`.
2. **Dynamic Category Routing**: Always read live `task_categories` (`ops cluster category list`); never hardcode stale mappings.
3. **Deduplicate & Safe Quoting**: Check open tickets (`ops ticket list --all`) first; never wrap backticks/`$` in double quotes.
4. **Action-First Escalation Boundary**: Escalate (`in_review`, `assignee_agent_id: "human-owner"` + Feishu card) ONLY on `O1–O4`/`S1–S4` per `references/human-takeover-policy.md`.
