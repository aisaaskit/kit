---
name: aisaaskit-platform-evolve
description: "[L0 Entry · Loop 4] Platform self-evolution (M0-M4), fleet friction & LoopLog triage, Wiki curation (wiki_curate), single-variable Skill/DAG/Routing blind replay, A4 rollout & skill rollback. Not for single-app dev (aisaaskit-project-lifecycle)."
---

# AISaaS Platform Self-Evolution & Meta-Loop (`aisaaskit-platform-evolve`)

> Layer: **L0** · Role: `entry` · Stage: **M0–M4** · Loop: `L4_meta_evolve` · First Command: `aisaaskit ops meta next --env production --json`

## 1. When to Use
- Fleet friction audits (breakers, crons, `in_review`, ghost deliveries, locks, SDK/skill drift), daily briefs, L1 2h delay queue, Loop 4 (`L4_meta_evolve`) blind replay, A4 rollout/rollback, and `wiki_curate`.

## 2. When NOT to Use (Routing)
- Single-app lifecycle → `aisaaskit-project-lifecycle`; S0 discovery → `aisaaskit-site-discovery`; SDK/CLI bugs → `aisaaskit-loop-sdk`; Single-site bugs → `aisaaskit-loop-qa`.

## 3. Core Pipeline & Commands

| Step | Goal & Gate | Core Commands |
|---|---|---|
| **M0 · Friction & Brief** | Aggregate breakers, crons, `in_review`, locks, `LoopLog`, skill adoption, L1 2h delay queue & daily brief | `aisaaskit ops meta next --env production --json` · `aisaaskit ops brief --env production --json` · `aisaaskit ops skill-metrics report --env production --json` · `aisaaskit ops delay-queue list --env production --json` · `aisaaskit ops loops --failures --env production --json` |
| **M1 · Route & Curate** | Route `>=2`-site/CLI bugs -> Loop 2; check `brand-profile`/`voice-guide` before judging skills; log adoption, curate Wiki & graduate Know-How | `aisaaskit ops skill-metrics log --env production --json` · `aisaaskit console ai eval harvest --project <id> --env sandbox --json` · `aisaaskit discover wiki lint --fix --env production --json` · `aisaaskit skill knowhow add <skill_id> --topic <slug> --title '<title>' --file ./note.md --append --publish --env production --json` |
| **M2 · Gate & Replay** | In isolated temp dir (`/var/tmp/wt-*`): platform gate, blind replay (`improved \| regressed \| unchanged \| inconclusive`) & critic-judge | `aisaaskit ops meta gate --dir . --full --json` · `aisaaskit doctor --scope skills --json` · `aisaaskit console ai eval compare --project <id> --baseline <base_run> --candidate <cand_run> --env sandbox --json` |
| **M3 · A4 Rollout** | Publish Vault npm or A4 skill update; single-agent preview -> global sync & 1-site canary; veto L1 delayed jobs if needed | `aisaaskit console policy sync --env production --promote-recommended --json` · `aisaaskit skill publish <skill_id> --bump patch --note '<approved>' --env production --dry-run --json` · `aisaaskit skill sync --skill <skill_id> --global --env production --json` · `aisaaskit ops delay-queue veto --env production --json` |
| **M4 · Audit & Rollback** | Track 7d first-pass rate, close time, cost, `adoption_status`/`edit_minutes` & `0` ghost/breakers; rollback & reset verified breakers | `aisaaskit skill list --json` · `aisaaskit skill rollback <skill_id> --version <prev_version> --sync-global --env production --json` · `aisaaskit ops cluster breaker reset --project <id> --env production --json` |

## 4. References (Load On Demand)
- M1 sink matrix, M2 checklists, M3 release & M4 scorecard: [references/attribution-and-rollout.md](./references/attribution-and-rollout.md)
- Blind replay, skill adoption, Brand/Voice check, cross-model critic-judge, L1 2h delay queue, daily brief & rollback: [references/meta-replay-and-guardrails.md](./references/meta-replay-and-guardrails.md)
- Fleet Karpathy LLM Wiki curation (`wiki_curate`), promotion gates & Know-How: [references/wiki-curate-mode.md](./references/wiki-curate-mode.md)
- Cross-Agent Handoff, Host-2PC, shell quoting & Daemon JSON contract: [references/daemon-handoff-contract.md](./references/daemon-handoff-contract.md)

## 5. Hard Invariants
1. **Protection Zone & Zero Ghost Delivery**: Reject candidates touching L0 gates, `A4` guardrails, hidden eval ground truth, or `aisaaskit-platform-evolve` promotion logic. Enforce **Zero Ghost Delivery**: `0` unverified closures (`artifact_digest` + build/test + live readback/Host-2PC receipt required before `done`).
2. **Distillation Sink Triage (SDK vs CLI vs Skill)**: Prefer machine-enforced sinks over prose: reusable runtime logic across `>=2` sites -> `@aisaaskit/kit` primitive; statically/live-checkable redline -> `@aisaaskit/cli` hard gate; workflow/decision heuristic only -> `skills/` redline. Never bloat `SKILL.md` when a CLI gate can fail closed.
3. **Single-Variable Replay, Brand/Voice Prereq & Critic-Judge**: Change ONE factor under identical `suite_id`/`base_commit`/`sdk_version`/`scoring_rule_version` (denominator=0 -> `inconclusive`). Block skill blame if `product/brand-profile` or `product/voice-guide` has placeholders. Review with a heterogeneous critic-judge; hard factual/security errors = automatic veto AND demotion into deterministic checks.
4. **A4 Approval, L1 2h Queue & Host-2PC**: Never auto-promote Skill/DAG/Routing without A4 sign-off; hold non-urgent L1 actions in `ops delay-queue`; edit in isolated temp dir (`/var/tmp/wt-*`, local commit only in daemon worktrees, `<<'EOF'`), restart daemon when `ops lock list` is clear, and canary 1 site first.
