# Loop 4 Blind Replay, Skill Adoption, Critic-Judge & L1 Queue (Level 3 Reference)

Load this reference during Loop 4 (`aisaaskit-platform-evolve` / `L4_meta_evolve`) telemetry harvesting, blind replay, adoption tracking, critic-judge review, L1 delay queue, and A4 rollout/rollback. For auth preflight, see [auth-preflight.md](../../aisaaskit-dev/references/auth-preflight.md).

## 1. Harvest LoopLog Telemetry & Cluster Health
- `aisaaskit ops loops --loop-id L1_saas_qa_repair --env production --json` · `aisaaskit ops loops --failures --limit 50 --env production --json`
- `aisaaskit project logs --project <id> --level error --json` · `aisaaskit growth breakdown --project <id> --by error --days 7 --env production --json`
- `aisaaskit growth economics --project <id> --env production --json` · `aisaaskit growth economics --env local --json`
- `aisaaskit ops cluster status --env production --json` · `aisaaskit ops cron list --env production --json` · `aisaaskit ops cluster category list --env production --json`
- `aisaaskit ops cluster breaker list --env production --json` · `aisaaskit ops cluster breaker reset --project <id> --env production --json` (only after verified fix)
- `aisaaskit ops cluster pause --id <agent_id> --env sandbox --json` · `aisaaskit ops cluster resume --id <agent_id> --env sandbox --json` · `aisaaskit ops ticket list --all --env sandbox --json`

## 2. Attribution, Protection Zone & Blind Replay Gate
- Bucket into the 8 `FailureCategory` enums: `tool_or_cli_error` or `>=2`-site `product_defect` -> Loop 2 (`aisaaskit-loop-sdk`, preserving `caused_by_log_id`); `skill_gap` / `model_limitation` -> single-variable Loop 4 candidate (change ONE factor only).
- **Read-Only Protection Zone**: Reject candidates modifying L0 hard gates, `A4` guardrails, hidden eval ground truth, `skills/*/references`, `plugins/patrol/`, `packages/contracts/`, test suites, or `aisaaskit-platform-evolve` promotion logic.
- Harvest & compare against frozen hidden cases (identical `suite_id`, `base_commit`, `sdk_version`, `scoring_rule_version`, budget):
  - `aisaaskit console ai eval harvest --project <id> --limit 20 --env sandbox --json`
  - `aisaaskit console ai eval run --project <id> --suite <suite> --env sandbox --json`
  - `aisaaskit console ai eval compare --project <id> --baseline <baseline_run_id> --candidate <candidate_run_id> --env sandbox --json`
  - `aisaaskit skill history <skill_id> --env production --json` · `aisaaskit console ai routing show --project <id> --env sandbox --json`
- **Promotion Eligibility**: ONLY on `verdict: improved` with zero canary regressions (`denominator=0` -> `inconclusive`; any P0 miss / budget overrun -> `regressed`).

## 3. A4 Promotion, Know-How, Rollback & Distribution
- Permanently `A4` (`in_review` evolution ticket required):
  - `aisaaskit skill publish <skill_id> --bump patch --note '<changelog>' --env production --dry-run --json` -> apply
  - `aisaaskit skill knowhow add <skill_id> --topic <slug> --title '<title>' --file ./note.md --append --publish --env production --json`
  - `aisaaskit skill rollback <skill_id> --version <prev_version> --sync-global --env production --json`
  - `aisaaskit console ai routing set --project <id> --file routing.json --env sandbox --dry-run --json`
  - `aisaaskit doctor --scope skills --json` · `aisaaskit skill sync --global --env production --dry-run --json` · `aisaaskit skill install --global --agent all --dry-run --json` -> apply

## 4. Skill Adoption Telemetry & Brand/Voice Prerequisite
- Track real operator rework via `aisaaskit ops skill-metrics log --env production --json` & `aisaaskit ops skill-metrics report --env production --json` (`actual_skill_version`, `adoption_status` [`adopted_as_is` | `light_edit` | `heavy_rewrite` | `rejected`], `edit_minutes`, `has_factual_error`).
- **Brand/Voice Prerequisite**: Before blaming a skill (`skill_gap`) for off-tone copy or high `edit_minutes`, verify both Wiki docs exist with zero placeholders (`TBD`/`[TODO]`):
  - `aisaaskit discover wiki read product/brand-profile --env production --json`
  - `aisaaskit discover wiki read product/voice-guide --env production --json`
  If missing or incomplete, **block Loop 4 skill edits** until brand/voice context is authored.

## 5. Cross-Model Critic-Judge, L1 2h Delay Queue & Daily Brief
- **Heterogeneous Critic-Judge**: Never grade copy/diffs with the same model family; anchor with a versioned channel good/bad calibration set. Any `has_factual_error: true` or secret/PII leak is an **automatic veto** AND MUST be **demoted into a deterministic regex/static validator** (`$0` LLM cost).
- **L1 2h Delay Queue (`ops delay-queue`)**: Non-urgent L1 outbound/config jobs wait 2h for async veto:
  - `aisaaskit ops delay-queue list --env production --json` · `aisaaskit ops delay-queue veto --env production --json` · `aisaaskit ops delay-queue flush --dry-run --env production --json` -> apply
- **Daily Action Brief**: `aisaaskit ops brief --env production --json` (reviews pending L1 queue, skill rework regressions, `reconciling` assets & top `ops meta next` sinks).
