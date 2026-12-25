---
name: wf-sdk-cli-qa-repair
description: >-
  L1 Closed-Loop 2 (L2_sdk_cli_qa_repair) orchestrator for @aisaaskit/core,
  @aisaaskit/kit, CLI, templates, and plugin contract audits, dual-line SDK
  version governance, four-gate verification, and single-site canary rollout.
layer: L1
loop_id: L2_sdk_cli_qa_repair
workflow_id: wf-sdk-cli-qa-repair
work_order_type: sdk_bug
default_autonomy: A2
---

# Loop 2: SDK & CLI QA & Repair (`wf-sdk-cli-qa-repair`)

Audits and repairs shared SDK/CLI defects, dual-line SDK version drift, plugin isolation conflicts, and multi-site recurring defects (`>= 2` sites) escalated from Loop 1 or Loop 3.

## Trigger Sources
- Auto-routed `tool_or_cli_error` from any loop's `LoopLog` (preserving `caused_by_log_id`).
- Same `product_defect` / `failure_code` recurring across `>= 2` independent sites.
- Pre-release SDK/CLI self-audit, dual-line policy compliance, or `schema --all` contract drift.

## Decision Tree & Ordered Steps

0. **Read Before Acting**: Run `aisaaskit wiki query "<topic>" --env production --json` to check known `pitfall/*` & `playbook/*` before touching code.
1. **`detect` (`command` · `inspector`)** — `aisaaskit doctor --scope all --json`
   - Validates `aisaaskit schema --all --json` contract compatibility, exit codes (`0..9`), plugin namespace isolation, and skill integrity (`aisaaskit doctor --scope skills --json`).
2. **`diagnose` (`skill` · `diagnostician`)** — isolate root cause across `@aisaaskit/core`, `@aisaaskit/kit`, CLI, templates, or optional plugins without leaking vertical plugins into `@aisaaskit/core`.
3. **`act` (`skill` · `repairer`)** — isolated `git worktree`
   - Add failing unit/contract test first, then apply minimal backward-compatible fix. Silent breaking contract changes are forbidden.
4. **`verify` (`gate` · `validator`)** — **Fast Targeted Verification Gate (Scoped Repairs) & Four Base Gates (Releases)**:
   - **Fast Targeted Verification Gate (Default for Scoped Worktree Repairs)**: When repairing a scoped CLI/SDK/plugin bug in a worktree, run `pnpm --filter <affected-pkg> build`, `pnpm --filter <affected-pkg> typecheck`, and targeted `vitest run` on affected test files + contract regression suites (plus `aisaaskit doctor --scope contract --json` or `aisaaskit doctor --scope plugins --json` as applicable) instead of blindly running all 94 test files (including long soak/e2e suites), which consumes 10–15m per ticket on shared CPU.
   - **Mandatory Four Base Gates (Required for Releases, Cross-Package/Schema Changes, or Full Pre-Release Audits)**:
     - `schema --all` contract diff + exit code + plugin isolation suite.
     - Cold-start `aisaaskit project init` in an empty directory through build + paid journey test.
     - Existing-site `aisaaskit project adopt --dry-run` backward compatibility regression.
     - Multi-agent smoke (fresh session discovery, JSON parsing, and failure recovery).
5. **`attribute` (`gate` · `validator`)** — Controlled Rollout
   - Freeze in-flight site tickets at their existing `aisaas.lock` snapshot; acquire cloud `canary_mutex` (`single-canary-per-site`) on one pilot site before opening staged upgrade tickets.

## Level 3 References (Read On Demand)
- Full CLI/SDK audit commands, dual-line version policy (`console policy show/set/sync`, `project upgrade`), plugin & skill integrity checks: [references/sdk-audit-checklist.md](./references/sdk-audit-checklist.md).

## Redlines & Cross-Agent Contract
- **Action-First Repair**: Non-breaking SDK/CLI fixes passing all four base gates are repaired, committed, verified, and auto-closed (`resolution: "fixed"`) directly without hesitation. Escalate to `in_review` (`human-owner`) ONLY for breaking public contract changes (`S4`) or external registry publishing blocked by missing auth/2FA (`O2`/`O3`).
- Cross-site platform steps use `project_id: "_platform"` and preserve `caused_by_log_id`. Never weaken L0 gates or contract schemas.
- Inherit `verified_facts` / `completed_steps` from ticket memory; never repeat `dead_ends`; resolve secrets via Console vault (`aisaaskit growth cred exec --keys <KEY> --env production --cmd "<cmd>"`) and never print plaintext secrets.
- When invoked by the autonomous daemon, conclude with strict JSON (`verdict`, `resolution`, `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]`, `evidence_refs[]`).
