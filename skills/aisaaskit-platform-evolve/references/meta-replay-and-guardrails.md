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

## 5. Skill Invocation Adoption Loop & Brand/Voice Prerequisite Check
Inspect full CLI flag schemas with `aisaaskit schema "ops skill-metrics" --json`.

### A. Skill Invocation Adoption Telemetry (`ops skill-metrics`)
Every non-trivial skill invocation (especially copy, discovery, growth, and triage skills) logs real operator adoption so Loop 4 optimizes on **observed rework** rather than vibes:
```bash
aisaaskit ops skill-metrics log --env production --json
aisaaskit ops skill-metrics report --env production --json
```
Required telemetry fields to track and aggregate per skill version:
| Field | Purpose | Decision Signal |
|---|---|---|
| **`actual_skill_version`** | Exact installed semver executed by the runtime | Separates genuine prompt defects from stale local/global skill drift |
| **`adoption_status`** | Operator disposition (`adopted_as_is`, `light_edit`, `heavy_rewrite`, `rejected`) | Primary adoption quality metric across versions |
| **`edit_minutes`** | Human minutes spent rewriting or fixing output | Quantifies hidden rework cost (triggers Loop 4 when median spikes) |
| **`has_factual_error`** | Boolean flag for fabricated metric, broken URL, wrong price, or false claim | Hard redline — immediately triggers deterministic regex demotion (Section 6) |

### B. Brand/Voice Prerequisite Gate (`product/brand-profile` & `product/voice-guide`)
Before blaming a skill (`skill_gap`) for off-tone copy, high `edit_minutes`, or rejected marketing/outreach drafts, verify both canonical Wiki context docs exist and contain **zero unfilled placeholders** (`TBD`, `[TODO]`, `<placeholder>`, template boilerplate):
```bash
aisaaskit discover wiki read product/brand-profile --env production --json
aisaaskit discover wiki read product/voice-guide --env production --json
```
- **Hard Prerequisite Rule**: If `product/brand-profile` or `product/voice-guide` is missing or contains placeholder blocks, **block skill-quality judgment and Loop 4 skill edits**—author/complete the brand & voice docs first so the eval signal is not confounded by missing product context.

## 6. Cross-Model Critic-Judge Rule, L1 2h Delay Queue & Daily Action Brief
Inspect full CLI flag schemas with `aisaaskit schema "ops delay-queue" --json` and `aisaaskit schema "ops brief" --json`.

### A. Cross-Model Critic-Judge & Deterministic Regex Demotion
- **Heterogeneous Model Requirement**: Never let the same model family grade its own generated copy, skill diffs, or outreach drafts. Route critique/judging to a **distinct model family** (cross-model critic-judge) to break self-confirmation bias.
- **Channel Calibration Set**: Anchor every critic-judge prompt with a versioned channel-specific **good/bad calibration set** (e.g., X cold-start posts, Reddit help replies, cold emails, discovery briefs) so scores stay comparable across runs.
- **Automatic Veto on Hard Factual / Security Errors**: Any hard factual error (`has_factual_error: true`, invented numbers, wrong pricing, broken URL) or security/privacy leak (secret, PII, internal domain, unverified claim) is an **automatic hard veto**—never averaged out by high tone/style scores.
- **Mandatory Demotion to Deterministic Regex / Static Check**: Every recurring hard factual or security veto caught by the critic-judge MUST be **demoted into a deterministic regex or static validator** (e.g., `growth promote media` leak check, `skills-contract-hygiene` leak regex, or pre-send linter) so future runs block the defect deterministically at `$0` LLM cost.

### B. L1 2-Hour Delay Queue (`ops delay-queue`) & Daily Action Brief (`ops brief`)
- **L1 2h Delay Queue**: Non-urgent L1 outbound/mutation jobs (e.g., scheduled social posts, directory updates, lifecycle nudges, safe low-risk config syncs) enqueue into a **2-hour delay window** before execution so operators have a low-friction async veto window without manual approval bottlenecks:
  ```bash
  aisaaskit ops delay-queue list --env production --json
  aisaaskit ops delay-queue veto --env production --json
  aisaaskit ops delay-queue flush --dry-run --env production --json
  aisaaskit ops delay-queue flush --env production --json
  ```
- **Daily Action Brief**: Run the consolidated daily operator brief each morning to review pending L1 delay-queue items (veto if needed), skill adoption/rework regressions (`ops skill-metrics report`), `reconciling` distribution assets, and top `ops meta next` friction sinks in one pass:
  ```bash
  aisaaskit ops brief --env production --json
  ```
