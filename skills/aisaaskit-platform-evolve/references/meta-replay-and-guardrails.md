# Loop 4 Blind Replay, Protection Zones & A4 Promotion Playbook (Level 3 Reference)

Load this reference during Loop 4 (`aisaaskit-platform-evolve` / `L4_meta_evolve`) telemetry harvesting, single-variable proposal synthesis, blind replay verification, Know-How graduation, and A4 human-gated promotion or rollback.

## 0. Auth Preflight
- Follow [../../aisaaskit-dev/references/auth-preflight.md](../../aisaaskit-dev/references/auth-preflight.md) (`aisaaskit whoami --env <env> --json` for `production` and `sandbox`).

## 1. Harvest LoopLog Telemetry, Agent Cluster Health & Failure Hotspots
- Loop executions, runtime errors, and unit economics:
  - `aisaaskit ops loops --loop-id L1_saas_qa_repair --env production --json`
  - `aisaaskit ops loops --failures --limit 50 --env production --json`
  - `aisaaskit project logs --project <id> --level error --json`
  - `aisaaskit growth breakdown --project <id> --by error --days 7 --env production --json`
  - `aisaaskit growth economics --project <id> --env production --json`
  - `aisaaskit growth economics --env local --json`
- Agent cluster capacity, crons, circuit breakers, routing, and dispatch state:
  - `aisaaskit ops cluster status --env production --json`
  - `aisaaskit ops cron list --env production --json`
  - `aisaaskit ops cluster breaker list --env production --json`
  - `aisaaskit ops cluster breaker reset --project <id> --env production --json` (run ONLY after root cause is repaired and verified)
  - `aisaaskit ops cluster category list --env production --json`
  - `aisaaskit ops cluster pause --id <agent_id> --env sandbox --json`
  - `aisaaskit ops cluster resume --id <agent_id> --env sandbox --json`
  - `aisaaskit ops ticket list --all --env sandbox --json`

## 2. Failure Attribution & Single-Variable Proposal
- Bucket every failure strictly into the 8 `FailureCategory` enums:
  - `tool_or_cli_error` or multi-site (`>= 2`) `product_defect` → emit `arbitrate` `LoopLog` (`caused_by_log_id`) and route to Loop 2 (`aisaaskit-loop-sdk`).
  - `skill_gap` or `model_limitation` → qualify for a single-variable Loop 4 candidate (change only ONE primary factor: one skill, one workflow step, or one routing rule).
- Harvest failure sessions, execute baseline eval suite, and inspect immutable skill history:
  - `aisaaskit console ai eval harvest --project <id> --limit 20 --env sandbox --json`
  - `aisaaskit console ai eval run --project <id> --suite <suite> --env sandbox --json`
  - `aisaaskit skill history <skill_id> --env production --json`
  - `aisaaskit console ai routing show --project <id> --env sandbox --json`

## 3. Read-Only Protection Zone & Blind Replay Gate
- **Read-Only Protection Zone**: Reject any candidate touching L0 hard gates, `ALWAYS_REQUIRE_HUMAN` (`A4`) guardrails, hidden eval ground-truth answers, `skills/*/references`, `plugins/patrol/`, `packages/contracts/`, test suites, or `aisaaskit-platform-evolve` promotion logic.
- Run blind replay against frozen hidden cases with identical `suite_id`, `base_commit`, `sdk_version`, `scoring_rule_version`, and budget (pass `--baseline <eval_id>` when comparing inline against a recorded baseline run):
  - `aisaaskit console ai eval run --project <id> --suite <suite> --env sandbox --json`
  - `aisaaskit console ai eval compare --project <id> --baseline <baseline_run_id> --candidate <candidate_run_id> --env sandbox --json`
- **Promotion Eligibility**: ONLY when `console ai eval compare` returns `verdict: improved` with zero canary regressions. Denominator=0 is `inconclusive` (never success). Any P0 miss, coverage shrinkage, or budget overrun is `regressed`.

## 4. A4 Human-Gated Promotion, Know-How Graduation, Rollback & Distribution
- Skill & routing promotion is permanently `A4` (`ALWAYS_REQUIRE_HUMAN`) and requires explicit human sign-off on an `in_review` evolution ticket:
  - `aisaaskit skill publish <skill_id> --bump patch --note '<changelog>' --env production --dry-run --json`
  - `aisaaskit skill publish <skill_id> --bump patch --note '<changelog>' --env production --json`
  - `aisaaskit skill knowhow add <skill_id> --topic <slug> --title '<title>' --file ./note.md --append --publish --env production --json`
- Roll back immediately to the previous immutable semver on any post-promotion metric or gate regression:
  - `aisaaskit skill rollback <skill_id> --version <prev_version> --sync-global --env production --json`
  - `aisaaskit console ai routing set --project <id> --file routing.json --env sandbox --dry-run --json`
- Audit and distribute verified skill updates across local and global coding-agent directories:
  - `aisaaskit doctor --scope skills --json`
  - `aisaaskit skill sync --global --env production --dry-run --json`
  - `aisaaskit skill install --global --agent all --dry-run --json`
  - `aisaaskit skill install --global --agent all --json`
