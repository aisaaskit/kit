---
name: aisaaskit-loop-sdk
description: "[L1 Loop 2] Platform SDK, CLI & template repair (L2_sdk_cli_qa_repair): audits and fixes @aisaaskit/{core,contracts,kit,agent,game-sdk,extractors}, sandbox-runner, CLI schemas, templates, and plugins. Not for single-site app bugs (aisaaskit-loop-qa)."
---

# Loop 2: SDK & CLI QA & Repair (`aisaaskit-loop-sdk`)

> Layer: **L1** · Role: `platform_ops` · Stage: **Ops (Loop 2)** · Loop: `L2_sdk_cli_qa_repair` · Entry: `aisaaskit-platform-evolve`

## 1. When to Use
- Repairing auto-routed `tool_or_cli_error` defects from any loop's `LoopLog` (preserving `caused_by_log_id`) or multi-site recurring defects (`>=2` sites).
- Running pre-release SDK/CLI self-audits, dual-line version policy compliance, `package_architecture_boundaries` enforcement across the 4-tier architecture, plugin namespace isolation checks, or `schema --all` contract parity fixes.

## 2. When NOT to Use (Routing)
- **Single-site application bugs not caused by shared SDK/CLI** → use `aisaaskit-loop-qa`.
- **Single-variable Skill/Workflow/Routing blind-replay evolution or `wiki_curate`** → use `aisaaskit-platform-evolve` (`L4_meta_evolve`).
- **Normal single-site feature development** → use `aisaaskit-dev`.

## 3. Core Pipeline & Commands

| Phase | Action & Gate | Core Commands |
|---|---|---|
| **0. Ground** | Check known platform pitfalls before touching code | `aisaaskit discover wiki query '<topic>' --env production --json` |
| **1. `detect`** | Validate `schema --all` contract parity, exit codes `0..9`, plugin isolation & skill integrity | `aisaaskit doctor --scope all --json` · `aisaaskit doctor --scope skills --json` · `aisaaskit schema --all --json` |
| **2. `diagnose`** | Isolate root cause across the 4-tier architecture (`@aisaaskit/core`, `@aisaaskit/contracts`; `@aisaaskit/kit`, `@aisaaskit/agent`, `@aisaaskit/game-sdk`, `@aisaaskit/extractors`; `services/sandbox-runner`, CLI, templates; pure CLI `plugins/*`) without violating `package_architecture_boundaries` | `aisaaskit plugin list --json` · `aisaaskit project list --env production --json` |
| **3. `act`** | In isolated temp worktree (`/var/tmp/wt-*`): add failing unit/contract test first, then minimal backward-compatible patch | Targeted `vitest run` + `pnpm --filter <pkg> build` & `typecheck` |
| **4. `verify`** | Scoped repairs: targeted build/typecheck/tests + `doctor --scope contract\|plugins`. Releases / schema changes: all **Four Base Gates** | `aisaaskit doctor --scope contract --json` · `aisaaskit doctor --scope plugins --json` · `aisaaskit project init <slug> --dir <tmp> --json` · `aisaaskit project adopt --dir <path> --dry-run --json` |
| **5. `attribute`** | Freeze in-flight site `aisaas.lock`; acquire cloud `canary_mutex` on 1 pilot site before fleet upgrade tickets (daemon worktrees stop at local `git commit`) | `aisaaskit project upgrade --project <id> --dry-run --json` · `aisaaskit skill install --global --agent all --json` |

## 4. References (Load On Demand)
- Full CLI/SDK audit commands, dual-line version policy (`console policy`), plugin/skill checks & Four Base Release Gates: [references/sdk-audit-checklist.md](./references/sdk-audit-checklist.md)
- Auth preflight contract: [../aisaaskit-dev/references/auth-preflight.md](../aisaaskit-dev/references/auth-preflight.md)
- Action-First vs `O1–O4`/`S1–S4` human takeover rubric: [../aisaaskit-intake-triage/references/human-takeover-policy.md](../aisaaskit-intake-triage/references/human-takeover-policy.md)
- Daemon JSON, Host-2PC execution split, shell quoting & Vault contract: [../aisaaskit-platform-evolve/references/daemon-handoff-contract.md](../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Zero Silent Breaking Contracts**: Never break CLI schemas, exit codes, or L0 gates silently; cross-site platform steps use `project_id: "_platform"` and preserve `caused_by_log_id`.
2. **4-Tier Architecture & Boundary Isolation (`package_architecture_boundaries`)**: Never leak `@aisaaskit/contracts`, `@aisaaskit/agent`, or vertical plugin logic (`game`, `ml`, `patrol`) into `@aisaaskit/core` or `@aisaaskit/kit`; keep `@aisaaskit/game-sdk` and `@aisaaskit/extractors` free of `node:*` imports, `services/sandbox-runner` free of runtime SDK/contracts deps, and `plugins/*` as pure CLI extensions (verified by `aisaaskit ops meta gate --dir . --json`).
3. **Fast Scoped Gate vs Full Release Gate**: Use targeted package tests for scoped worktree fixes, and require all Four Base Gates + `aisaaskit ops meta gate --full --json` (including `cli_adversarial_guardrails` and `git.runtime_gitignore` in `project verify`) for releases or schema changes.
4. **Action-First & Host-2PC Boundary**: Non-breaking SDK/CLI fixes passing verification close directly (`resolution: "fixed"`, stopping at local branch `git commit` inside Patrol Daemon worktrees per `daemon-handoff-contract.md`); escalate ONLY on breaking public contract changes (`S4`) or registry auth/2FA blockers (`O2`/`O3`).
