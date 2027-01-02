---
name: aisaaskit-loop-sdk
description: "[L1 Loop 2] Platform SDK, CLI & template repair (L2_sdk_cli_qa_repair): audits and fixes @aisaaskit/{core,contracts,kit,agent,game-sdk,extractors}, sandbox-runner, CLI schemas, templates, and plugins. Not for single-site app bugs (aisaaskit-loop-qa)."
---

# Loop 2: SDK & CLI QA & Repair (`aisaaskit-loop-sdk`)

> Layer: **L1** · Role: `platform_ops` · Stage: **Ops (Loop 2)** · Loop: `L2_sdk_cli_qa_repair` · Entry: `aisaaskit-platform-evolve`

## 1. When to Use
- Fixing `tool_or_cli_error` defects from `LoopLog` (preserving `caused_by_log_id`) or `>=2`-site recurring SDK/CLI defects; pre-release self-audits, dual-line version compliance, `package_architecture_boundaries`, plugin isolation, or `schema --all` parity.

## 2. When NOT to Use (Routing)
- Single-site app bugs → `aisaaskit-loop-qa`; Skill/DAG/Routing blind replay or `wiki_curate` → `aisaaskit-platform-evolve`; Single-site feature dev → `aisaaskit-dev`.

## 3. Core Pipeline & Commands

| Phase | Action & Gate | Core Commands |
|---|---|---|
| **0. Ground** | Check known platform pitfalls first | `aisaaskit discover wiki query '<topic>' --env production --json` |
| **1. `detect`** | Validate `schema --all` parity, exit codes `0..9`, plugin isolation & skill hygiene | `aisaaskit doctor --scope all --json` · `aisaaskit doctor --scope skills --json` · `aisaaskit schema --all --json` |
| **2. `diagnose`** | Isolate root cause across the 4-tier architecture (`core`/`contracts`; `kit`/`agent`/`game-sdk`/`extractors`; `sandbox-runner`/CLI/templates; pure CLI `plugins/*`) | `aisaaskit plugin list --json` · `aisaaskit project list --env production --json` |
| **3. `act`** | In `/var/tmp/wt-*`: add failing unit/contract test first, then minimal backward-compatible patch | Targeted `vitest run` + `pnpm --filter <pkg> build` & `typecheck` |
| **4. `verify`** | Scoped fix: targeted tests + `doctor --scope contract\|plugins`. Release/schema change: all **Four Base Gates** | `aisaaskit doctor --scope contract --json` · `aisaaskit doctor --scope plugins --json` · `aisaaskit project init <slug> --dir <tmp> --json` · `aisaaskit project adopt --dir <path> --dry-run --json` |
| **5. `attribute`** | Freeze in-flight `aisaas.lock`; acquire `canary_mutex` on 1 pilot site before fleet upgrades (daemon stops at local commit) | `aisaaskit project upgrade --project <id> --dry-run --json` · `aisaaskit skill install --global --agent all --json` |

## 4. References (Load On Demand)
- Full CLI/SDK audit commands, dual-line policy, plugin/skill checks & Four Base Gates: [references/sdk-audit-checklist.md](./references/sdk-audit-checklist.md)
- Auth, Takeover (`O1–O4`/`S1–S4`) & Host-2PC: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md) · [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md) · [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Zero Silent Breaking Contracts**: Never break CLI schemas, exit codes, or L0 gates; use `project_id: "_platform"` and preserve `caused_by_log_id`.
2. **4-Tier Boundary Isolation (`package_architecture_boundaries`)**: Never leak `@aisaaskit/contracts`, `@aisaaskit/agent`, MCP, or plugin logic into `@aisaaskit/core` or `@aisaaskit/kit`; keep `game-sdk`/`extractors` free of `node:*`, `services/sandbox-runner` free of runtime SDK deps, and `plugins/*` pure CLI (`aisaaskit ops meta gate --dir . --json`).
3. **Scoped vs Full Release Gate**: Targeted tests for scoped fixes; all Four Base Gates + `ops meta gate --full` (incl. `cli_adversarial_guardrails` & `git.runtime_gitignore`) for releases/schema changes.
4. **Action-First & Host-2PC**: Verified non-breaking fixes close directly (`resolution: "fixed"`, local commit only in Patrol worktrees per `daemon-handoff-contract.md`); escalate ONLY on breaking public contracts (`S4`) or registry auth/2FA (`O2`/`O3`).
