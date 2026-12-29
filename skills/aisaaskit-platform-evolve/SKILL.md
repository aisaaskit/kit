---
name: aisaaskit-platform-evolve
description: "[L0 Entry · Loop 4] Platform self-evolution (M0-M4), fleet friction & LoopLog triage, Wiki curation (wiki_curate), single-variable Skill/DAG/Routing blind replay, A4 rollout & skill rollback. Not for single-app dev (aisaaskit-project-lifecycle)."
---

# AISaaS Platform Self-Evolution & Meta-Loop (`aisaaskit-platform-evolve`)

> Layer: **L0** · Role: `entry` · Stage: **M0–M4** · Loop: `L4_meta_evolve` · First Command: `aisaaskit ops meta next --env production --json`

## 1. When to Use
- Auditing fleet operational friction (tripped breakers, stale crons, `in_review` clusters, ghost deliveries, locks, SDK/skill drift) and picking the lowest durable platform sink.
- Executing Loop 4 (`L4_meta_evolve`): classifying `LoopLog` hotspots into 8 `FailureCategory` enums, running single-variable Skill/DAG/Routing blind replay, and gating promotion behind `A4` approval.
- Running fleet `wiki_curate` governance: deduplicating Wiki pages, fixing orphan `[[wikilinks]]`, gating `>= 80`-score topic promotion, and graduating `pitfall/*` lessons into Skill Know-How.

## 2. When NOT to Use (Routing)
- **Single-app build, deploy, or growth** → `aisaaskit-project-lifecycle` (`aisaaskit next`).
- **Single-project S0 pre-build niche/OpenSEO/domain validation** → `aisaaskit-site-discovery`.
- **Concrete SDK, CLI, template, or plugin bugs (`sdk_bug`)** → `aisaaskit-loop-sdk`.
- **Isolated single-site functional defects (`bug`)** → `aisaaskit-loop-qa`.

## 3. Core Pipeline & Commands

| Step | Goal & Gate | Core Commands |
|---|---|---|
| **M0 · Friction** | Aggregate breakers, crons, `in_review` clusters, locks & `LoopLog` hotspots | `aisaaskit ops meta next --env production --json` · `aisaaskit ops loops --failures --env production --json` · `aisaaskit ops cluster breaker list --env production --json` |
| **M1 · Route & Curate** | Route `tool_or_cli_error`/`>=2`-site bugs to Loop 2, `skill_gap`/`model_limitation` to Loop 4, and curate Wiki / graduate Know-How | `aisaaskit console ai eval harvest --project <id> --env sandbox --json` · `aisaaskit discover wiki lint --fix --env production --json` · `aisaaskit skill knowhow add <skill_id> --topic <slug> --title '<title>' --file ./note.md --append --publish --env production --json` |
| **M2 · Gate & Replay** | In `/var/tmp/wt-*`: pass full platform gate + blind replay (`improved \| regressed \| unchanged \| inconclusive`) | `aisaaskit ops meta gate --dir . --full --json` · `aisaaskit doctor --scope skills --json` · `aisaaskit console ai eval compare --project <id> --baseline <base_run> --candidate <cand_run> --env sandbox --json` |
| **M3 · A4 Rollout** | Publish Vault npm release or A4-approved skill update; preview single agent before global sync & 1-site canary | `aisaaskit console policy sync --env production --promote-recommended --json` · `aisaaskit skill publish <skill_id> --bump patch --note '<approved>' --env production --dry-run --json` · `aisaaskit skill sync --skill <skill_id> --global --env production --json` |
| **M4 · Audit & Rollback** | Track 7d first-pass rate, close time, cost/ticket & `0` ghost/breakers; roll back on regression and reset verified breakers | `aisaaskit skill list --json` · `aisaaskit skill rollback <skill_id> --version <prev_version> --sync-global --env production --json` · `aisaaskit ops cluster breaker reset --project <id> --env production --json` |

## 4. References (Load On Demand)
- M1 attribution sink matrix, M2 checklists, M3 release sequence & M4 scorecard: [references/attribution-and-rollout.md](./references/attribution-and-rollout.md)
- Loop 4 blind replay, protection zones, A4 promotion & rollback runbook: [references/meta-replay-and-guardrails.md](./references/meta-replay-and-guardrails.md)
- Fleet Karpathy LLM Wiki curation (`wiki_curate`), promotion gates & Know-How graduation: [references/wiki-curate-mode.md](./references/wiki-curate-mode.md)
- Cross-Agent Handoff, Host-2PC split, shell quoting & Daemon JSON contract: [references/daemon-handoff-contract.md](./references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Protection Zone Hard Wall**: Reject any candidate touching L0 hard gates, `ALWAYS_REQUIRE_HUMAN` (`A4`) guardrails, hidden eval ground-truth answers, or `aisaaskit-platform-evolve` promotion logic.
2. **Single-Variable Honest Replay**: Change ONE factor per Loop 4 candidate under identical `suite_id`, `base_commit`, `sdk_version`, and `scoring_rule_version` (denominator=0 is `inconclusive`).
3. **Permanent A4 Approval**: Never auto-promote Skill/DAG/Routing changes without human sign-off (`resolution: "needs_review"` in daemon mode); require `ops meta gate --dir . --full --json` green before SDK publish.
4. **Host-2PC & Canary First**: Edit in `/var/tmp/wt-*` per `daemon-handoff-contract.md` (local commit only in daemon worktrees, `<<'EOF'` for Markdown), restart daemon only when `ops lock list` is clear, and canary 1 site first.
