# SDK & CLI Contract Audit Checklist (Level 3 Reference)

Load this reference during Loop 2 (`aisaaskit-loop-sdk` / `L2_sdk_cli_qa_repair`) audits, dual-line SDK compliance reviews, or plugin/contract conflict triage.

## 0. Auth Preflight
- Run `aisaaskit whoami --env production --json` before touching remote Control Plane data; purely local steps (`--env local`, `--dir`) may skip.
- If `data.authenticated` is false or the env profile is missing, stop and ask the user to run `aisaaskit login --env <env>`; never work around it with raw wrangler/D1/curl.
- Treat `error.code == "AUTH_REQUIRED"` or `AUTH_REQUIRED_LOCAL_ONLY` as unauthenticated; never report local fallback output as live Control Plane data.
- Cloudflare-side commands (`project deploy push`, `project env set --remote`, `project deploy releases --remote`) use Wrangler auth, separate from `aisaaskit login`; resolve shared registry/Vault secrets in memory via `aisaaskit console cred exec --keys <KEY> --env production --cmd '<cmd>'`.

## 1. Progressive Schema & Full Contract Export
- Level 1 domain catalog: `aisaaskit schema --json`
- Level 2 domain groups: `aisaaskit schema growth --json`
- Level 3 resource operations: `aisaaskit schema 'growth experiment' --json`
- Level 4 single command spec: `aisaaskit schema 'growth experiment evaluate' --compact --json`
- Full deterministic CI snapshot: `aisaaskit schema --all --json`

## 2. Dual-Line SDK Version Policy, Fleet Compliance & App Verification
- Fleet apps, repo linkage, Git status, and SDK versions:
  - `aisaaskit project list --env production --json`
- Control Plane SDK version lines (`latest`, `recommended`, `min_required`, `blocked_versions`) & multi-site matrix:
  - `aisaaskit console policy show --matrix --env production --json`
- Preview or update policy lines (enforces `min_required <= recommended <= latest`):
  - `aisaaskit console policy set --env production --core-recommended <semver> --kit-recommended <semver> --dry-run --json`
  - `aisaaskit console policy sync --env production --dry-run --json`
- Preview SDK & `aisaas.lock` upgrades or report versions/capabilities to Console (`/sdk`):
  - `aisaaskit project upgrade --project <id> --dry-run --json`
  - `aisaaskit project upgrade --project <id> --report --env production --json`
- Check global CLI self-update readiness:
  - `aisaaskit update --dry-run --json`
- Full app verification gate (includes `sdk.version_policy`):
  - `aisaaskit project verify --project <id> --json`

## 3. Plugin Isolation & Ownership (`doctor --scope plugins`)
- `aisaaskit plugin list --json`
- `aisaaskit doctor --scope plugins --json`
- Verify colliding service names, namespace escapes, path traversals, and incompatible `cli_api` versions fail with exit code `9` (`CONTRACT_CONFLICT`) while built-in domains continue working.

## 4. Skill Manifest, Reference & Global Install Integrity (`doctor --scope skills`)
- `aisaaskit skill list --json`
- `aisaaskit skill install --global --agent all --dry-run --json`
- `aisaaskit doctor --scope skills --json`
- Confirm zero invalid command references in `manifest.yaml` / `SKILL.md`, zero lockfile or `references/*.md` digest drift, and 100% synced global installs across all coding agent directories.

## 5. End-to-End CLI Contract & Starter Template Self-Audit (`doctor --scope contract`)
- `aisaaskit doctor --json`
- `aisaaskit doctor --scope contract --json`
- `aisaaskit project qa seo --dir ./templates/tool-first --json`

## 6. Four Base Release Gates (All Must Be Green)
1. `schema --all` bidirectional contract diff + exit codes `0..9` + plugin isolation suite.
2. Cold-start `aisaaskit project init` in an empty directory through build + paid journey test.
3. Existing-site `aisaaskit project adopt --dry-run` backward compatibility regression.
4. Multi-agent smoke (fresh session discovery, JSON parsing, and failure recovery).
