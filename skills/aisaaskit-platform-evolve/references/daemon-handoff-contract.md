# Daemon JSON, Cross-Agent Handoff & Vault Credential Contract (Single Source of Truth)

Authoritative runtime contract shared by all AISaaS skills for autonomous patrol agents, Host-2PC execution, Vault secrets, and safe shell quoting.

## 1. Cross-Agent Continuity & Vault Discipline
- Read `PRIOR TICKET MEMORY & CROSS-AGENT HANDOFF CONTEXT` first; inherit `verified_facts` / `completed_steps`, never repeat `dead_ends`, and address ticket `threads` + `aisaaskit ops memory search --project <id> --query '<topic>' --env production --json`.
- Prefer `aisaaskit` CLI subcommands over raw HTTP/D1 scripts; resolve shared secrets strictly in memory via Console Vault (`POST /v1/control/credentials/resolve` or `aisaaskit console cred exec --keys <KEY> --env production --cmd '<cmd>'`). **Never print, log, or commit plaintext secrets.**

## 2. Execution Mode Split (Interactive CLI vs. Patrol Daemon Host-2PC)
- **Interactive CLI**: Execute verified deploys directly (`project deploy plan` -> `project deploy push --plan latest --env <sandbox|production> --verify`) and record `release_id` + rollback version ID.
- **Patrol Daemon Worktree (`/var/tmp/wt-*`, `scoped_repair`)**: Run build, typecheck, tests, local QA, and **local `git commit` ONLY**. **NEVER run `project deploy push`, `project deploy ship`, `wrangler deploy`, or `git push`** inside a daemon worktree — Orchestrator Host 2PC (`hostDeployRunner`) handles locks and deployment.

## 3. Shell Quoting & Heredoc Discipline
- **NEVER pass backticks (`` ` ``) or `$` inside zsh/bash double-quoted `"..."` CLI args** (triggers command substitution). Always write multi-line/Markdown payloads via `cat <<'EOF' > ./payload.md` + `--file ./payload.md` (or single-quoted literals `'...'`).

## 4. Daemon Structured JSON Output Contract
Conclude autonomous patrol runs with strict JSON containing:
- `verdict`: `"passed" | "failed" | "inconclusive"` (`inconclusive` wins when required evidence is missing).
- `resolution`: `"fixed" | "needs_review" | "blocked"` (read-only research/discovery/L4 work orders always return `"needs_review"` or `"blocked"`).
- `summary`, `verified_facts[]`, `completed_steps[]`, `dead_ends[]`, `next_actions[]`, `open_blockers[]` (`O1–O4`/`S1–S4`), and `evidence_refs[]` (commit SHAs, Worker version IDs, screenshots, ticket/change IDs).
