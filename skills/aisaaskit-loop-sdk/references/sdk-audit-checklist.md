# SDK & CLI Contract Audit Checklist (Level 3 Reference)

Load this reference during Loop 2 (`aisaaskit-loop-sdk`) audits, dual-line SDK compliance, or plugin/contract triage. For auth preflight, see [auth-preflight.md](../../aisaaskit-dev/references/auth-preflight.md).

## 1. Progressive Schema & Full Contract Export
- `aisaaskit schema --json` (L1) · `aisaaskit schema growth --json` (L2) · `aisaaskit schema 'growth experiment' --json` (L3) · `aisaaskit schema 'growth experiment evaluate' --compact --json` (L4) · `aisaaskit schema --all --json` (CI snapshot)

## 2. Dual-Line SDK Policy & Fleet Compliance
- `aisaaskit project list --env production --json`
- `aisaaskit console policy show --matrix --env production --json`
- `aisaaskit console policy set --env production --core-recommended <semver> --kit-recommended <semver> --dry-run --json`
- `aisaaskit console policy sync --env production --dry-run --json`
- `aisaaskit project upgrade --project <id> --dry-run --json` · `aisaaskit project upgrade --project <id> --report --env production --json`
- `aisaaskit update --dry-run --json` · `aisaaskit project verify --project <id> --json`

## 3. Plugins, Skills & Starter Self-Audit
- Plugins (colliding services, path traversal, incompatible `cli_api` must exit `9` `CONTRACT_CONFLICT`): `aisaaskit plugin list --json` · `aisaaskit doctor --scope plugins --json`
- Skills (zero broken commands, zero digest drift, 6 runtimes synced): `aisaaskit skill list --json` · `aisaaskit skill install --global --agent all --dry-run --json` · `aisaaskit doctor --scope skills --json`
- Contract & starter template: `aisaaskit doctor --json` · `aisaaskit doctor --scope contract --json` · `aisaaskit project qa seo --dir ./templates/tool-first --json`

## 4. Four Base Release Gates
1. `schema --all` bidirectional diff + exit codes `0..9` + plugin isolation suite.
2. Cold-start `aisaaskit project init` in empty dir through build + paid journey test.
3. Existing-site `aisaaskit project adopt --dry-run` backward compatibility regression.
4. Multi-agent smoke (fresh discovery, JSON parsing, failure recovery).
