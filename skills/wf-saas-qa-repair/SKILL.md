---
name: wf-saas-qa-repair
description: >-
  L1 Closed-Loop 1 (L1_saas_qa_repair) orchestrator for single-site functional
  walkthrough, defect triage, isolated worktree repair, independent Sandbox
  verification, and A1-A4 governed release with AppGraph targeting and LoopLog emission.
layer: L1
loop_id: L1_saas_qa_repair
workflow_id: wf-saas-qa-repair
work_order_type: bug
default_autonomy: A2
---

# Loop 1: SaaS QA & Repair (`wf-saas-qa-repair`)

Orchestrates end-to-end defect discovery, deduplication, specialist repair, independent verification, and controlled release for an individual AISaaS site (tool, AI tool, or game portal).

## L1 / L2 Skill Composition
- **L1 Skills**: `aisaaskit-app-walkthrough`, `aisaaskit-dev`
- **L2 Specialist Family** (resolved via `aisaaskit skill resolve`):
  - `aisaaskit-ui-craft` (`ui`, `ux`, `layout`: `mobile_button_occluded`, `horizontal_overflow`, `cls_shift`, `low_contrast`)
  - `seo-geo-component-guard` (`seo`, `geo`, `ssr`: `missing_canonical`, `faq_jsonld_mismatch`, `zero_js_fouc`)
  - `aisaaskit-game-release` (Canvas/WebGL walkthrough, portal packaging & ad hygiene for `game-portal` apps)

## Ordered Steps (`command` / `skill` / `gate`)

1. **`plan` (`command` · `planner`)** — `aisaaskit project graph diff <base> <head> --json`
   - Compute `affected_node_ids[]` and reject any `breaking` graph change before deploy.
2. **`detect` (`command` · `inspector`)** — `aisaaskit qa walkthrough --env sandbox --affected-by latest --json`
   - Must inject QA tags (`?utm_source=qa` / `is_internal=1`) and capture desktop (`1366x900`) + mobile (`390x844`) browser evidence (`browser_screenshot`, `dom_trace`).
   - **L0 Hard Gate**: Exit code `0` with a long text report but missing browser evidence MUST be recorded as `verdict: inconclusive` (`blocked`), NEVER `passed`.
3. **`diagnose` (`skill` · `triage` / `diagnostician`)** — `aisaaskit ops ticket list --env sandbox --json` & `aisaaskit skill resolve --category bug --symptom <symptom> --json`
   - Deduplicate by `(project_id, env, journey, symptom, error_signature)`; append occurrences instead of duplicating findings.
   - If the same `failure_code` recurs across `>= 2` sites or hits `tool_or_cli_error`, emit an `arbitrate` `LoopLog` (`caused_by_log_id`) and auto-route to `sdk_bug` (`wf-sdk-cli-qa-repair`).
4. **`act` (`skill` · `repairer`)** — isolated `git worktree`
   - Write a failing regression test that reproduces the defect on the unmodified commit FIRST.
   - Apply the minimal fix; never exceed declared `write_scope`.
   - Two consecutive failures with the same `error_signature` and no new evidence immediately trip the circuit breaker (`blocked`).
5. **`verify` (`gate` · `reviewer` / `validator`)** — `aisaaskit project verify --json` → `aisaaskit deploy push --env sandbox --json` → `aisaaskit qa walkthrough --project <id> --env sandbox --browser --json`
   - **Conflict-of-Interest Gate**: Verifier MUST satisfy `instance_independent` AND `session_independent` (and `model_family_independent` for billing/migration changes). Self-verification by the producer is hard-blocked.
   - Producing a new `artifact_digest` automatically marks all prior verdicts on older artifacts as `superseded: true`.
6. **`attribute` (`gate` · `validator`)** — `aisaaskit deploy plan --env production --json`
   - Persist run snapshot BEFORE emitting any success notification; snapshot failure transitions the run to `failed` with zero success notifications.
   - **Action-First Autonomy Boundary**: P0/P1 outage mitigations, rollbacks, and verified non-breaking repairs on authorized sites with zero destructive DB/DNS/billing mutations ship directly with `plan_id` + live readback + rollback ID and auto-close (`resolution: "fixed"`). Escalate to `in_review` (`human-owner` + Feishu card) ONLY when hitting an Objective Blocker (`O1–O4`: missing API/auth, CAPTCHA/2FA, circuit breaker) or Subjective Gate (`S1–S4`: destructive DB, DNS, live pricing, or billing/migration changes lacking independent verification). See `aisaaskit-intake-triage/references/human-takeover-policy.md`.
   - Production findings cannot move `verified -> closed` without production readback `release_id`.

## Cross-Loop Arbitration & `LoopLog` Contract
- P0/P1 repairs hold highest global priority (`100`) and preempt active `experiment_window_tag`, automatically tagging overlapping experiments `confounded_by_release`.
- P2/P3 repairs automatically defer while an active `experiment_window_tag` is open.
- Every step emits an immutable `LoopLogEntry` binding `project_id`, `env`, `ticket_id`, `run_id`, `attempt_id`, `graph_node_ids[]`, `outcome`, `verdict`, and 8-enum `failure_category` + `failure_code`.

## Cross-Agent Handoff, Daemon JSON & Credential Contract

- **Cross-Agent Memory Continuity**: Always read `PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT` first — inherit `verified_facts` and `completed_steps`, NEVER repeat `dead_ends`, and directly address human review comments in `threads` and project `memories`.
- **Unified CLI & Vault Discipline**: Prefer `aisaaskit` CLI (`ops ticket`, `ops cluster`, `ops memory`, `growth ...`) and the Console encrypted credentials vault (`POST /v1/control/credentials/resolve` or `aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`). Never print plaintext secrets.
- **Daemon Structured JSON Output**: When invoked by the autonomous daemon, conclude with strict JSON containing `verdict` (`passed|failed|inconclusive`), `resolution` (`fixed|needs_review|blocked`), `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, and `evidence_refs[]`.
