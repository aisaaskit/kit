# Loop 1 QA Triage, Cron Isolation & Distillation Runbook (Level 3 Reference)

Load this reference during Loop 1 (`aisaaskit-loop-qa` / `L1_saas_qa_repair`). For Host-2PC, Vault & `<<'EOF'` quoting, see [daemon-handoff-contract.md](../../aisaaskit-platform-evolve/references/daemon-handoff-contract.md).

## 1. Tri-Viewport Evidence Gate (`1280x800`, `1024x768`, `390x844`)
- Every browser walkthrough in Phases 2, 5, and 6 evaluates `1280x800`, `1024x768` (`/billing` `CLS <= 0.05`), and `390x844` with `?utm_source=qa` and same-origin `X-AISaaS-QA: 1`.
- Exit `0` with missing PNGs, missing DOM trace, or any 8-Dim score `< 4/5` is `inconclusive`/`blocked`, never `passed`.

## 2. Deduplication, Cron Stabilization & Specialist Resolution
- Dedupe active defects by `(project_id, env, journey, symptom, error_signature)`: `aisaaskit ops ticket list --env sandbox --json`
- Pause/resume/run crons only when background triggers interfere with reproduction:
  - `aisaaskit ops cron list --env production --json`
  - `aisaaskit ops cron pause --job <jobName> --env production --json`
  - `aisaaskit ops cron resume --job <jobName> --env production --json`
  - `aisaaskit ops cron run --job <jobName> --env production --json`
- Resolve L2 specialist: `aisaaskit skill resolve --category bug --symptom <symptom> --json`

## 3. Release Sequence & Distillation Split
- **Interactive CLI**: `project verify` -> `deploy plan --env sandbox` -> `deploy push --env sandbox --plan latest --verify` -> `qa walkthrough --env sandbox --browser` -> `deploy plan --env production` -> `deploy push --env production --plan latest --verify --yes` -> `qa walkthrough --env production --affected-by latest`.
- **Patrol Daemon Worktrees (`/var/tmp/wt-*`)**: Local `project verify`, regression tests, `--serve` walkthrough, and local `git commit` ONLY (Host 2PC deploys).
- **Distillation Split**: Single-site logic -> fix site only; `>=2`-site runtime guard -> `@aisaaskit/kit`; machine-verifiable pre-deploy invariant -> `@aisaaskit/cli` gate; operational heuristic -> `skills/`.
