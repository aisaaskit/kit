# Loop 1 QA Triage, Cron Isolation & Host-2PC Release Runbook

Load this reference during Loop 1 (`aisaaskit-loop-qa` / `L1_saas_qa_repair`) diagnosis, cron stabilization, independent Sandbox verification, and interactive vs. daemon release execution.

## 1. Tri-Viewport Evidence Gate (`1280x800`, `1024x768`, `390x844`)
- Every browser walkthrough in Phases 2, 5, and 6 MUST evaluate all three canonical viewports (`1280x800` desktop, `1024x768` tablet/laptop `/billing` CLS `<= 0.05`, and `390x844` mobile) with `?utm_source=qa` and same-origin `X-AISaaS-QA: 1`.
- Exit code `0` with missing PNG screenshots, missing DOM trace, or any 8-Dim Visual + UX score `< 4/5` is `inconclusive` / `blocked`, never `passed`.

## 2. Deduplication, Cron Stabilization & Specialist Resolution (Phase 3)
- Deduplicate active defects by `(project_id, env, journey, symptom, error_signature)` before opening or mutating tickets:
  - `aisaaskit ops ticket list --env sandbox --json`
- Inspect scheduled jobs and temporarily pause/resume/run crons only when background triggers interfere with deterministic reproduction or credits maintenance:
  - `aisaaskit ops cron list --env production --json`
  - `aisaaskit ops cron pause --job <jobName> --env production --json`
  - `aisaaskit ops cron resume --job <jobName> --env production --json`
  - `aisaaskit ops cron run --job <jobName> --env production --json`
- Resolve L2 specialist guards dynamically by symptom:
  - `aisaaskit skill resolve --category bug --symptom <symptom> --json`

## 3. Execution Mode Split: Interactive CLI vs. Patrol Daemon Host-2PC (Phases 5–6)
- **Interactive CLI Sessions**: Execute full plan -> push -> verify sequence directly and record `release_id` + rollback version ID:
  ```bash
  aisaaskit project verify --json
  aisaaskit project deploy plan --env sandbox --json
  aisaaskit project deploy push --env sandbox --plan latest --verify --json
  aisaaskit project qa walkthrough --project <id> --env sandbox --browser --json
  aisaaskit project deploy plan --env production --json
  aisaaskit project deploy push --env production --plan latest --verify --yes --json
  aisaaskit project qa walkthrough --env production --affected-by latest --json
  ```
- **Patrol Daemon Isolated Temp Worktrees (`/var/tmp/wt-*`, `scoped_repair`)**:
  - Run `aisaaskit project verify --json`, targeted regression tests, and local `--serve` QA walkthroughs, then commit locally (`git commit`) on the isolated worktree branch.
  - **NEVER run `project deploy push`, `project deploy ship`, `wrangler deploy`, or `git push`** inside a daemon worktree—sandbox/production publishing and post-deploy readback are executed exclusively by Orchestrator Host 2PC (`hostDeployRunner`).
  - Obey strict Vault & shell quoting rules: inject shared secrets via `aisaaskit console cred exec --keys <KEY> --env production --cmd '<cmd>'` (never echo plaintext tokens) and write multi-line ticket/QA Markdown via `cat <<'EOF' > ./note.md` (`--file`), never double-quoted `"..."` containing backticks or `$`.

## 4. Zero Ghost Delivery & Distillation Split Criteria
- **Zero Ghost Delivery Iron Rule**: A repair is NEVER complete on verbal assurance, static diff inspection, or dry-run output alone. Every `done` closure MUST attach: (1) commit SHA + failing-then-passing regression test output, (2) `project verify` & tri-viewport walkthrough receipts matching the current `artifact_digest`, and (3) deployed `release_id` + post-deploy readback receipt (or Host-2PC handoff receipt in daemon worktrees).
- **Distillation Split Criteria (Site Fix vs Platform Sink)**:
  - **Fix Site Only**: Domain-specific business logic, copy, layout, or single-site data migration.
  - **Distill to `@aisaaskit/kit` SDK Primitive**: Reusable runtime guard/helper needed by `>=2` sites (e.g., billing loss-prevention, bucketed credits refund, Edge analytics relay, static SEO headers).
  - **Distill to `@aisaaskit/cli` Hard Gate**: Machine-verifiable invariant that should fail closed before deploy (`project verify`, `deploy plan`/`push`, `qa seo`, `qa billing`).
  - **Distill to `skills/` Redline**: Operational decision heuristic or workflow guardrail that cannot be purely statically checked.
