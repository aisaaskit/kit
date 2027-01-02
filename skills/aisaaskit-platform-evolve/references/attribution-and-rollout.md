# Platform Evolution Attribution & Rollout Playbook (Level 3 Reference)

Load this reference during **M1 (Attribution)**, **M2 (Gate Hardening)**, **M3 (Rollout)**, or **M4 (7-Day Audit)**.

## 1. M1 Attribution Matrix & Distillation Priority
| Observed Signal | Wrong Fix | Right Platform Sink | Verification |
|---|---|---|---|
| Worker `fetch` fails on older `compatibility_date` | Patch 1 site | `@aisaaskit/kit` (`redirect: 'manual'`) + `ops meta gate` | `aisaaskit ops meta gate --dir . --json` |
| Credits ledger lacks reservation cleanup | Chat reminder | `project verify` static guard + `aisaaskit next` + template cron | `aisaaskit project verify --dir . --json` |
| Daemon closes `done` without live deploy | Manual PR review | `hostDeployRunner` + `deploy:<p>:<env>` lock + breaker | `aisaaskit ops cluster breaker list --env production --json` |
| Agents pick retired flags / wrong stage | More prose | Machine CLI (`aisaaskit next`) + lean `SKILL.md` | `aisaaskit doctor --scope skills --json` |

- **Zero Ghost Delivery**: Every `done` closure needs commit SHA, passing tests, current `artifact_digest` QA receipt, and live `release_id` or Host-2PC receipt (`M4` target = `0`).
- **Distillation Priority**: (1) `@aisaaskit/kit` runtime primitive (`>=2` sites) -> (2) `@aisaaskit/cli` exit-`7` hard gate -> (3) concise `skills/` redline (detailed playbooks in `references/`).

## 2. M2 Pre-Release Gate Checklist (`aisaaskit ops meta gate --dir . --full --json`)
1. **`skills_hygiene`**: 14 `aisaaskit-*` skills pass `L0`/`L1`/`L2` + 4-role counts, frontmatter (`name` + `description <= 320` chars), `SKILL.md <= 6,500B` (total `<= 72,000B`), `requires.commands`/`requires.skills` closure, link integrity, zero leaks, CLI parity.
2. **`cf_workers_edge_compat`**: Zero `redirect: 'error'` in `packages/{core,kit,agent,game-sdk,extractors}/src/`.
3. **`dual_line_version_consistency`**: `CLI_VERSION`, `DEFAULT_SDK_VERSION_POLICY`, all 11 publishable `package.json` + `plugins/patrol/plugin.json`, `SANDBOX_RUNNER_VERSION`, `DAEMON_USER_AGENT`, and `templates/*` match identically.
4. **`package_architecture_boundaries`**, **`monorepo_build`**, **`monorepo_typecheck`**: Clean 4-tier boundaries and full workspace build/typecheck.

## 3. M3 Dual-Line Release & Canary Sequence
1. Verify clean tree and full tests on release branch; publish all 11 packages via Vault npm creds (zero plaintext leaks).
2. Sync Console policy: `aisaaskit console policy sync --env production --promote-recommended --json`.
3. Preview 1 skill on 1 agent, then widen to all 6 runtimes (auto-prunes legacy dirs):
   - `aisaaskit skill install --agent codex --only <skill_id> --dry-run --json`
   - `aisaaskit skill install --global --agent all --dry-run --json` -> remove `--dry-run`
   - `aisaaskit doctor --scope skills --json`
4. Confirm `aisaaskit ops lock list --env production --json` is clear before restarting patrol daemon; canary 1 site first.

## 4. M4 7-Day Scorecard & Recovery
| KPI | Target | Rollback Trigger |
|---|---|---|
| First-pass resolution rate | Up (`>=+5%` / high) | Drops `>5%` over 7d |
| Mean close time (`claim -> done`) | Down | Regresses `>20%` |
| Inference cost / closed ticket | Down or flat | Spikes `>25%` without quality gain |
| Ghost deliveries & breaker trips | `0` | Any new ghost delivery or breaker trip |

- **Skill Rollback**: `aisaaskit skill rollback <skill_id> --version <prev_version> --sync-global --env production --json`
- **Breaker Reset**: `aisaaskit ops cluster breaker reset --project <id> --env production --json`
