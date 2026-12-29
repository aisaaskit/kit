---
name: aisaaskit-intake-triage
description: "[L1 Ops] Front-desk request triage across Feishu, Console, and CLI: live fleet data Q&A (answer_data, 0 ticket), ambiguity check (clarify, 0 ticket), or ticket dispatch. Not for single-app dev (aisaaskit-project-lifecycle) or direct code repair (aisaaskit-loop-qa)."
---

# AISaaS Front-Desk Intake & Triage (`aisaaskit-intake-triage`)

> Layer: **L1** · Role: `platform_ops` · Scope: **Platform / Fleet Intake Ops** · Single-app devs start at `aisaaskit-project-lifecycle`

## 1. When to Use
- Receiving natural-language user requests from Feishu, Console `SmartIntakePanel`, or CLI (`aisaaskit ops cluster intake`) that must be grounded against live fleet data and routed cleanly.
- Deciding whether a request should be answered directly with live numbers, clarified, or converted into a dispatched cluster ticket.

## 2. When NOT to Use (Routing)
- **Single-project step-by-step build or deploy guidance** → use `aisaaskit-project-lifecycle` (`aisaaskit next`).
- **Executing the dispatched repair, growth, SEO, or research task itself** → hand off to the bound L1/L2 skill (`aisaaskit-loop-qa`, `aisaaskit-loop-sdk`, `aisaaskit-loop-growth`, `aisaaskit-seo-geo`, etc.).

## 3. Core Pipeline & Commands

### Pre-Routing Context Grounding
Always inspect live Control Plane state before choosing a mode (pass free-text strings in single quotes `'...'`, never double quotes with backticks or `$`):
```bash
aisaaskit project list --env production --json
aisaaskit ops ticket list --all --env production --json
aisaaskit ops cluster status --env production --json
aisaaskit ops cluster category list --env production --json
aisaaskit ops cron list --env production --json
aisaaskit ops cluster intake --text '<user request>' --source cli --env production --json
```

### Strict 3-Mode Routing Table

| Mode | Trigger Condition | Required Action | Ticket Rule |
|---|---|---|---|
| **`answer_data`** | Pure read-only query (traffic, GSC/SEO, funnel, economics, tickets, cluster, crons, memories) | Query live CLI (`aisaaskit growth diagnose --project <id> --env production --json` · `aisaaskit growth funnel --project <id> --env production --json` · `aisaaskit growth seo --project <id> --env production --json` · `aisaaskit ops memory search --query '<topic>' --env production --json`) and reply with exact numbers + timestamps | **ZERO ticket** |
| **`clarify`** | Missing `project_id`, ambiguous scope, conflicting priority, or possible duplicate of an open ticket | Inspect live projects & open tickets first; ask 2–3 concrete, data-grounded questions | **ZERO ticket** |
| **`dispatch`** | Clear, actionable task with unambiguous target `project_id` (or `_platform`) and category | Classify dynamically via `ops cluster category list`, create `ready` ticket (single-quote or `<<'EOF'` text fields), dispatch, and report `ticket_id` + `agent_id` + `skill_id` | `aisaaskit ops ticket create --project <id> --type <category> --title '<title>' --priority P2 --env production --json` · `aisaaskit ops cluster dispatch --env production --json` |

## 4. References (Load On Demand)
- Single-source Action-First execution whitelist, `O1–O4` / `S1–S4` human-takeover rubric, 90% pre-handoff checklist & Feishu escalation protocol: [references/human-takeover-policy.md](./references/human-takeover-policy.md)
- Daemon JSON, Host-2PC execution split, shell quoting & Vault credential contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Zero Speculative Tickets**: NEVER create a ticket for read-only data questions (`answer_data`) or underspecified requests (`clarify`).
2. **Dynamic Category Routing**: Always read live `task_categories` (`ops cluster category list`); never hardcode stale category-to-skill mappings.
3. **Deduplicate & Quote Safely**: Check active open tickets (`ops ticket list --all`) before creating a ticket; never wrap text containing backticks or `$` inside double-quoted CLI arguments.
4. **Action-First Escalation Boundary**: Escalate (`status: "in_review"`, `assignee_agent_id: "human-owner"` + Feishu card) ONLY on `O1–O4` or `S1–S4` per `references/human-takeover-policy.md`.
