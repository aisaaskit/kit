# Platform Evolution Attribution & Rollout Playbook

Load this reference during **M1 (Attribution Routing)**, **M2 (Gate Hardening)**, **M3 (Controlled Rollout)**, or **M4 (7-Day Outcome Audit)**.

## 1. M1 Detailed Attribution Matrix

| Observed Signal | Wrong Fix (Symptom Patch) | Right Platform Sink | Verification Command |
|---|---|---|---|
| Outbound Worker `fetch` fails on older CF `compatibility_date` | Patch one site's `wrangler.jsonc` | Fix in `@aisaaskit/kit` (`redirect: 'manual'` + explicit 3xx block) and enforce in `ops meta gate` | `aisaaskit ops meta gate --dir . --json` |
| Credits ledger runs without reservation cleanup | Remind agents in chat | Add static guard in `project verify` + surface in `aisaaskit next` + default cron in `templates/tool-first` | `aisaaskit project verify --dir . --json` |
| Daemon closes ticket `done` without live deploy | Manually inspect each PR | Enforce `hostDeployRunner` + cloud `deploy:<project>:<env>` lock + repo circuit breaker | `aisaaskit ops cluster breaker list --env production --json` |
| Agents repeatedly pick retired flags or wrong stage | Add more prose paragraphs | Add machine-verifiable CLI command (`aisaaskit next`), tighten `SKILL.md`, verify via `doctor --scope skills` | `aisaaskit doctor --scope skills --json` |

### Distillation Sink Split Criteria & Zero Ghost Delivery
- **Zero Ghost Delivery Iron Rule**: Any ticket or rollout claiming completion without verifiable evidence receipts (commit SHA, passing build/tests, current `artifact_digest` QA receipt, and live `release_id` or Host-2PC handoff) is counted as a **ghost delivery** (`M4` target = `0`, immediate rollout halt).
- **Three-Layer Distillation Priority** (always pick the lowest/strongest deterministic layer):
  1. **SDK Primitive (`packages/kit`)**: Cross-site runtime logic or loss-prevention contract reused by `>= 2` apps (e.g., billing negative-amount guard, bucketed credit refunds, Edge analytics relay, static SEO UTF-8 middleware).
  2. **CLI Hard Gate (`packages/cli`)**: Deterministic pre-deploy/QA invariant that fails closed with structured exit code `7` (e.g., `seo.bing_permanent_verification`, `seo.indexnow_key_pinned`, `deploy.active_experiment_scope_guard`, `security.no_cf_redirect_error`, `security.no_untrusted_xff`, `wrangler.prod_hygiene`, `sdk.local_version_drift`, `billing.byo_vs_managed_parity`).
  3. **Skill Redline (`skills/`)**: Concise operational heuristic or cross-stage routing rule only after SDK/CLI deterministic guards are already in place (respect `SKILL.md` byte budgets; place detailed playbooks in `references/`).

## 2. M2 Pre-Release Gate Checklist

Always run `aisaaskit ops meta gate --dir . --full --json` and verify every gate passes:
1. **`skills_hygiene`**: All 14 bundled `aisaaskit-*` skills pass strict `L0`/`L1`/`L2` layer checks, 4-role-group counts (`entry=2`, `project_pipeline=4`, `platform_ops=3`, `specialist=5`), minimal frontmatter (`name` + `description <= 300` chars, `SKILL.md <= 5,400B`), bidirectional `requires.commands` / `requires.skills` closure, reference link integrity, zero-leak, and CLI command/flag parity checks.
2. **`cf_workers_edge_compat`**: Zero forbidden `redirect: 'error'` calls in `packages/{core,kit,agent,game-sdk,extractors}/src/`.
3. **`dual_line_version_consistency`**: `CLI_VERSION`, `DEFAULT_SDK_VERSION_POLICY` (`packages/contracts/src/version-policy.ts`), all 11 publishable `package.json` versions (plus `plugins/patrol/plugin.json`), `services/sandbox-runner/src/server.ts` (`SANDBOX_RUNNER_VERSION`), `plugins/patrol/src/dashboard-http-client.ts` (`DAEMON_USER_AGENT`), and `templates/*` (`package.json` + `aisaas.lock`) match identically.
4. **`package_architecture_boundaries`**: Clean separation across `@aisaaskit/core`, `@aisaaskit/contracts`, `@aisaaskit/kit`, `@aisaaskit/agent`, `@aisaaskit/game-sdk`, `@aisaaskit/extractors`, `plugins/*`, and `services/sandbox-runner`.
5. **`monorepo_build` & `monorepo_typecheck`**: Clean full workspace build and TypeScript check (`--full`).

## 3. M3 Dual-Line Release & Canary Sequence

1. Verify clean tree and full test pass on release branch.
2. Publish all 11 synchronized packages (9 `@aisaaskit/*` + `aisaaskit` + `create-aisaaskit`) to npm using Vault-resolved credentials (never print plaintext tokens).
3. Sync Console SDK version policy:
   - `aisaaskit console policy sync --env production --promote-recommended --json`
4. Verify one skill on one agent first, then explicitly widen scope to sync bundled skills across all 6 local coding-agent runtimes (auto-prunes the 9 replaced/merged legacy directories):
   - `aisaaskit skill install --agent codex --only <skill_id> --dry-run --json`
   - `aisaaskit skill install --global --agent all --dry-run --json`
   - `aisaaskit skill install --global --agent all --json`
   - `aisaaskit doctor --scope skills --json`
5. Confirm `aisaaskit ops lock list --env production --json` shows no active repo/deploy collision before restarting patrol daemon.
6. Run 1-site canary verification before promoting changes fleet-wide.

## 4. M4 7-Day Outcome Scorecard & Recovery

| Platform KPI | Target Direction | Rollback Trigger |
|---|---|---|
| First-pass ticket resolution rate | Increase (`>= +5%` or stable high) | Drops `> 5%` over 7 days |
| Mean time to close (`claim -> done`) | Decrease | Regresses `> 20%` without scope expansion |
| Token / inference cost per closed ticket | Decrease or flat | Spikes `> 25%` with no quality gain |
| Ghost deliveries & repo breaker trips | `0` | Any new ghost delivery or repeated breaker trip caused by the release |

- **Immediate Skill Rollback**: `aisaaskit skill rollback <skill_id> --version <prev_version> --sync-global --env production --json`
- **Post-Fix Repo Breaker Reset**: `aisaaskit ops cluster breaker reset --project <id> --env production --json`
