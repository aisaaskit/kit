# Per-Site Growth Playbooks Index (Template)

When running Loop 3 (`wf-saas-growth-conversion`) across a multi-site portfolio, maintain an optional per-site playbook (`profiles/<project-id>/SKILL.md`) and experiment state ledger (`state/<project-id>.json`) outside the public SDK repository.

## Example Portfolio Routing Table

| Site | Console `--project` ID | Domain | QA Marker | Per-Site Playbook |
| --- | --- | --- | --- | --- |
| **ShopGuard (Example)** | `shopguard` | `shopguard.example.com` | `?utm_source=qa` | `profiles/shopguard/SKILL.md` |
| **AdPulse (Example)** | `adpulse` | `adpulse.example.com` | `?utm_source=qa` | `profiles/adpulse/SKILL.md` |
| **RankCraft (Example)** | `rankcraft` | `rankcraft.example.com` | `?utm_source=qa` | `profiles/rankcraft/SKILL.md` |

## D1 Forensic Hygiene Filters (Read-Only `SELECT` Only)
- Exclude QA & internal synthetic sessions (`is_qa = 0` and `utm_source NOT IN ('qa', 'validation')`).
- Exclude automated preview bots and sub-2-second head-check probes before diagnosing conversion cliffs.
