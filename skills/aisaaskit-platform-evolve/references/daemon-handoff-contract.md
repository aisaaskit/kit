# Daemon JSON, Cross-Agent Handoff & Vault Credential Contract (Single Source of Truth)

Shared runtime contract referenced by AISaaS workflow, loop, and specialist skills when executed by autonomous patrol agents or cross-agent handoff pipelines.

## 1. Cross-Agent Memory Continuity
- Always read `PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT` before taking any action.
- Inherit verified `verified_facts` and `completed_steps` rather than re-running redundant probes.
- NEVER repeat documented `dead_ends` unless new evidence invalidates the previous failure cause.
- Directly address human review comments in ticket `threads` and project `memories` (`aisaaskit ops memory search --project <id> --query '<topic>' --env production --json`).

## 2. Unified CLI & Encrypted Vault Discipline
- Prefer `aisaaskit` CLI subcommands (`ops ticket`, `ops cluster`, `ops cron`, `ops memory`, `growth`) over raw ad-hoc HTTP/D1 scripts.
- Resolve shared secrets exclusively in memory through the AISaaS Console encrypted credentials vault (`POST /v1/control/credentials/resolve` or `aisaaskit console cred exec --keys <KEY> --env production --cmd '<cmd>'`).
- **Zero Plaintext Leak Rule**: NEVER echo, log, commit, or write plaintext secrets/tokens into replies, tickets, memory files, or git commits.

## 3. Execution Mode Split (Interactive CLI vs. Patrol Daemon Host-2PC)
- **Interactive CLI Session**: Operators and interactive coding-agent sessions execute verified deployments directly (`project deploy plan` -> `project deploy push --plan latest --env <sandbox|production> --verify`) and read back live `release_id` + rollback version IDs.
- **Patrol Daemon Isolated Worktree (`scoped_repair`)**: When running as a dispatched subagent inside an isolated temp worktree dir (`/var/tmp/wt-*`), you MUST complete build, typecheck, regression tests, local QA gates, and a **local `git commit` on the worktree branch ONLY**.
- **Hard Daemon No-Deploy Redline**: Inside a Patrol Daemon worktree, **NEVER run `project deploy push`, `project deploy ship`, `wrangler deploy`, or `git push`**. Controlled sandbox/production publishing, `deploy:<project>:<env>` lock acquisition, and post-deploy readback are executed exclusively by the **Orchestrator Host 2PC (`hostDeployRunner`)**.

## 4. Shell Quoting & Heredoc Discipline (Zero Command-Injection)
- Multi-line Markdown briefs, ticket descriptions, commit notes, and QA evidence frequently contain inline code backticks (`` `...` ``) and dollar-sign literals (`$49/mo`, `$0.09`).
- **Hard Shell Quoting Redline**: **NEVER wrap text containing backticks (`` ` ``) or `$` inside zsh/bash double-quoted `"..."` CLI arguments** — the shell evaluates `` `...` `` and `$(...)` before Node starts, which can execute arbitrary commands and overwrite repository files.
- **Mandatory Safe Passing**: Always write multi-line or Markdown payloads via a **single-quoted heredoc** (`cat <<'EOF' > ./payload.md`) and pass `--file ./payload.md`, or use single-quoted literals (`'...'`) / `$(cat <<'EOF' ... EOF)` when `--file` is unavailable.

## 5. Daemon Structured JSON Output Contract
When invoked by the autonomous patrol daemon, conclude your final response with strict JSON matching:
- `verdict`: `"passed" | "failed" | "inconclusive"` (`inconclusive` takes precedence whenever required evidence is missing).
- `resolution`: `"fixed" | "needs_review" | "blocked"` (read-only research/discovery/L4-evolution work orders always return `"needs_review"` or `"blocked"`).
- `summary`: Concise 1–3 sentence factual summary of outcome and commit/rollback/artifact pointers.
- `verified_facts[]`: Concrete observations backed by command output or live probes.
- `completed_steps[]`: Commands, patches, local worktree commit SHAs (in Host-2PC daemon mode), or verifications finished in this attempt.
- `dead_ends[]`: Failed hypotheses or blocked paths that subsequent attempts must not repeat.
- `next_actions[]`: Concrete follow-up steps (or the single irreducible human action when `needs_review`).
- `open_blockers[]`: Active `O1–O4` / `S1–S4` blockers with code and required resolution.
- `evidence_refs[]`: Commit SHAs, Worker version IDs, screenshot paths, report paths, or ticket/change IDs.
