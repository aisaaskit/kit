# L4 Blind Replay, Evaluation & A4 Promotion Playbook (Level 3 Reference)

Load this reference during Loop 4 (`wf-meta-skill-workflow-evolve`) telemetry harvesting, single-variable proposal synthesis, blind replay verification, and A4 human-gated promotion or rollback.

## 0. Auth Preflight
- Run `aisaaskit whoami --env <env> --json` (`production` and `sandbox`) before touching remote Control Plane data.
- Stop and ask the user to run `aisaaskit login --env <env>` if unauthenticated; never report `AUTH_REQUIRED` / `AUTH_REQUIRED_LOCAL_ONLY` fallback output as live Control Plane data.

## 1. Harvest LoopLog Telemetry, Agent Cluster Health & Failure Hotspots
- Loop executions, runtime errors, and unit economics:
  - `aisaaskit ops loops --loop-id L1_saas_qa_repair --env production --json`
  - `aisaaskit ops loops --failures --limit 50 --env production --json`
  - `aisaaskit project logs --project <id> --level error --json`
  - `aisaaskit growth breakdown --project <id> --by error --days 7 --env production --json`
  - `aisaaskit growth economics --project <id> --env production --json`
  - `aisaaskit growth economics --env local --json`
- Agent cluster capacity, routing, and dispatch state:
  - `aisaaskit ops cluster status --env production --json`
  - `aisaaskit ops cluster category list --env production --json`
  - `aisaaskit ops cluster pause --id <agent_id> --env sandbox --json`
  - `aisaaskit ops cluster resume --id <agent_id> --env sandbox --json`
  - `aisaaskit ops ticket list --all --env sandbox --json`

## 2. Baseline Eval & Single-Variable Proposal
- Harvest failure sessions into held-out eval cases and run the baseline eval suite:
  - `aisaaskit ai eval harvest --project <id> --limit 20 --env sandbox --json`
  - `aisaaskit ai eval run --project <id> --suite <suite> --baseline --env sandbox --json`
- Inspect immutable skill history and synthesize one single-variable proposal (one skill, one workflow step, or one model routing rule) from LoopLog hotspots:
  - `aisaaskit skill history <skill_id> --env production --json`
  - `aisaaskit ai routing show --project <id> --env sandbox --json`

## 3. Blind Replay Gate & Scorecard Comparison
- Validate read-only protection zones and run blind replay against frozen hidden cases (identical `suite`, `base_commit`, `sdk_version`, `scoring_rule_version`, and budget):
  - `aisaaskit ai eval run --project <id> --suite <suite> --env sandbox --json`
  - `aisaaskit ai eval compare --project <id> --baseline <baseline_run_id> --candidate <candidate_run_id> --env sandbox --json`
- **Promotion eligibility**: ONLY when `ai eval compare` returns `verdict: improved` with zero canary survival regressions. Denominator=0 is `inconclusive` (never success). Any P0 miss, coverage shrinkage, or budget overrun is `regressed`.

## 4. A4 Human-Gated Promotion, Rollback & Skill Distribution
- Skill & routing promotion is permanently `A4` (`ALWAYS_REQUIRE_HUMAN`) and requires explicit human sign-off on an `in_review` evolution ticket:
  - `aisaaskit skill publish <skill_id> --bump patch --note "<changelog>" --env production --dry-run --json`
  - `aisaaskit skill publish <skill_id> --bump patch --note "<changelog>" --env production --json`
- Roll back immediately to the previous immutable version on any post-promotion metric or gate regression:
  - `aisaaskit skill history <skill_id> --version <prev_version> --env production --json`
  - `aisaaskit ai routing set --project <id> --file routing.json --env sandbox --dry-run --json`
- Audit and distribute verified skill updates across local and global coding-agent directories:
  - `aisaaskit doctor --scope skills --json`
  - `aisaaskit skill sync --global --env production --dry-run --json`
  - `aisaaskit skill install --global --agent all --dry-run --json`
  - `aisaaskit skill install --global --agent all --json`
