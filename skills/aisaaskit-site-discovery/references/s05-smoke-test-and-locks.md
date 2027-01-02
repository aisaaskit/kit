# S0.5 Seed Leads, Pre-Build Smoke-Test Gate, Keyword Locks & Brief Writeback (Level 3 Reference)

Load this reference during S0.5 (`aisaaskit-site-discovery`) to run zero-domain buyer validation (`discover lead`, `discover smoke-test`, `discover keyword-lock`) and write Pre-Mortem briefs to Wiki. Inspect full schemas via `aisaaskit schema "discover lead" --json`, `aisaaskit schema "discover smoke-test" --json`, and `aisaaskit schema "discover keyword-lock" --json`.

## 1. Seed Leads Capture & Hygiene (`discover lead`)
```bash
aisaaskit discover lead list --env production --json
aisaaskit discover lead add --title "<pain headline>" --source-platform reddit --url "https://reddit.com/r/..." --env production --json
aisaaskit discover lead update --env production --json
aisaaskit discover lead harvest --limit-per-project 10 --env production --json
aisaaskit discover lead prune-noise --dry-run --min-score 40 --env production --json
```
- **Hard Quality Filter**: Reject `self_promo` threads (vendor spam/affiliate lists) and pre-2024 stale threads (by original `published_at`).
- **Decline Feedback Loop**: Log structured declines via `discover lead update` AND write objections to Wiki `pitfall/<slug>` via `discover wiki write --file` so dead ends are never repeated.

## 2. 10-Min Pre-Build Smoke-Test Gate (`discover smoke-test`)
Host a lightweight 10-minute preheat page on `aisaaskit.app/early-access/<slug>` (problem statement + sample preview + submission form; zero custom-domain spend):
```bash
aisaaskit discover smoke-test create --slug "<slug>" --title "<preheat headline>" --env production --json
aisaaskit discover smoke-test list --env production --json
aisaaskit discover smoke-test touch --env production --json
aisaaskit discover smoke-test status --env production --json
aisaaskit discover smoke-test evaluate <smoke_id> --dry-run --env production --json
aisaaskit discover smoke-test evaluate <smoke_id> --env production --json
aisaaskit discover smoke-test lifecycle-tick --dry-run --max-auto-create 2 --env production --json
```
- **Outreach-Triggered 7-Day Clock**: Countdown starts ONLY after `>= 10` real outreach touches are logged (`discover smoke-test touch`).
- **Pass Threshold**: `>= 3–5` qualified sample submissions (real files/workflows/email commitments; vanity clicks do not pass).
- **Anti-False-Kill**: Pages with `< 10` logged touches auto-extend rather than false-killing a cold page. Retain passed leads for S4 wake-up (`growth distribution wake-leads`).

### Preheat Verification & `preheat-handoff.v1` Contract (`discover smoke-test verify`)
Verify every live preheat page deterministically before outreach or promo video capture (exit `7` on any failure):
```bash
aisaaskit discover smoke-test verify --url "https://example.com/early-access/my-tool" --dry-run --json
aisaaskit discover smoke-test verify --url "https://example.com/early-access/my-tool" --smoke-id smoke-1 --browser --out ./preheat-handoff.json --out-dir ./evidence --json
aisaaskit discover smoke-test verify --slug my-tool --base-url "https://example.com" --test-email qa@example.com --browser --hook "Stop manual checks,Preview in 10s" --key-numbers "10s audit,0 logins" --out ./preheat-handoff.json --json
```
- **HTTP/HTML Gates**: HTTP `200`, `<title>` & `<h1>`, `<meta name="robots" content="noindex">` (unless `--allow-indexed`), `og:image` `HEAD 200` (`image/*`), `<form>`/CTA presence, QA UTM preservation, zero leaks (`undefined`, `NaN`, `TODO_REPLACE`, `#gf_ticket=`, `sk-live-`).
- **Dual-Viewport Browser (`--browser`)**: Playwright with `X-AISaaS-QA: 1` + `?utm_source=qa&utm_medium=preheat_verify` at `1440×900` & `390×844` (zero overflow, `before_state !== after_state`, optional `--test-email` `200`/`201`, saves `desktop-before.png`, `desktop-after.png`, `mobile-390x844.png`). Writes `preheat-handoff.v1` ONLY when `overall_status: "verified"`.

## 3. Dual-Track Keyword Lock (`discover keyword-lock`)
Prevent cross-site cannibalization across the fleet before claiming keywords:
```bash
aisaaskit discover keyword-lock list --env production --json
aisaaskit discover keyword-lock check --env production --json
aisaaskit discover keyword-lock acquire --env production --json
aisaaskit discover keyword-lock release --env production --json
```
- **`app_tool`**: Owned by standalone interactive tool apps (`/`, `/tools/<slug>`, `/audit`); blocks hub/sibling collision on transactional head terms.
- **`site_comparison`**: Owned by persona hubs / pSEO comparison directories (`X vs Y`, `best <category>`, `<competitor> alternative`).
- Always `check` before `acquire`; immediately `release` on `NO-GO`, freeze, or merge.

## 4. Structured Pre-Mortem Brief, Wiki Writeback & Handoff
Deliver a concise brief covering: (1) Verdict (`GO` / `MERGE_INTO:<site>` / `WATCH` / `NO-GO`) + WIP freeze & `site/*` dedup, (2) 6-gate Pre-Mortem audit (incumbent/moat, `402` button + frequency, CPC trap, `MERGE_BEFORE_MINT`), (3) 15–30 kw matrix (`reachable_cluster_vol`, or `pending_openseo_auth`), (4) `>=2` `paid_saas` proofs + Day-1 wedge, (5) product/loop/funnel spec, (6) domain shortlist (standalone `GO` only).

Write back safely via `<<'EOF'` + `--file` (per [daemon-handoff-contract.md](../../aisaaskit-platform-evolve/references/daemon-handoff-contract.md)):
```bash
cat <<'EOF' > ./brief.md
# Pre-Mortem Discovery Brief
- Verdict, `[[site/*]]` / `[[pitfall/*]]` links, HTTP `402` gate, and $49/mo competitor proof.
EOF
aisaaskit discover wiki write synthesis/new-site-discovery-YYYY-MM-DD --type synthesis --title '<proposal title>' --file ./brief.md --env production --json
aisaaskit discover wiki lint --fix --env production --json
```
Run `aisaaskit project init <slug> --template tool-first --domain <chosen-domain>` ONLY after all kill gates, S0.5 proof, WIP freeze, and `S4` human sign-off pass.
