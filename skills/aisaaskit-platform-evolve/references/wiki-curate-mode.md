# Karpathy LLM Wiki Curation & Governance Mode (`wiki_curate`)

Load this reference when dispatched on a platform-level `wiki_curate` work order or running weekly Karpathy LLM Wiki hygiene under `aisaaskit-platform-evolve`.

## Standard 5-Step Wiki Curation Sequence
1. **Audit Index, Health Monitor & Automated Governance**: Inspect total pages, automation health/drift findings, orphans, broken `[[wikilinks]]`, stale dossiers, zombie/noise topics, and uncompiled topics:
   ```bash
   aisaaskit discover wiki index --env production --json
   aisaaskit discover wiki monitor --env production --json
   aisaaskit discover wiki govern --dry-run --env production --json
   aisaaskit discover wiki govern --env production --json
   aisaaskit discover wiki lint --fix --env production --json
   ```
2. **Sync Upstream Sources & Compile Topics (When Scheduled)**:
   ```bash
   aisaaskit discover wiki source list --env production --json
   aisaaskit discover wiki source add --type reddit --name '<name>' --subreddits '<s1,s2>' --queries '<q1,q2>' --env production --json
   aisaaskit discover wiki sync --env production --json
   aisaaskit discover wiki compile --env production --json
   ```
3. **Read High-Signal Pages & Synthesize Safely (`--file` + `<<'EOF'`)**:
   - Read key `site/*`, `topic/*`, `pitfall/*`, `playbook/*`, `competitor/*`, and `partner/*` pages:
     `aisaaskit discover wiki read <slug> --env production --json`
   - Merge duplicates, enrich thin pages with concrete evidence, and write back structured Markdown via a single-quoted heredoc file (never wrap Markdown containing backticks or `$` prices inside double-quoted `--markdown "..."`):
     ```bash
     cat <<'EOF' > ./weekly-synthesis.md
     # Weekly Wiki Synthesis
     - Consolidated duplicate `site/*` & `pitfall/*` notes and pricing observations ($49/mo benchmark).
     EOF
     aisaaskit discover wiki write synthesis/weekly-YYYY-MM-DD --type synthesis --title '<title>' --file ./weekly-synthesis.md --env production --json
     ```
   - File targeted query syntheses directly into Wiki:
     `aisaaskit discover wiki query '<question>' --save-as <slug> --env production --json`
4. **Promote Validated High-Score Topics (`>= 80`)**:
   - Inspect candidate high-score topics first:
     `aisaaskit discover wiki topic list --min-score 80 --env production --json`
   - **Mandatory `new_site_idea` Promotion Gate**: Before promoting any `new_site_idea` topic into a downstream `idea` ticket, verify BOTH:
     - **>=2 non-supply sources**: genuine user pain evidence (Reddit/HN threads, user issues, support complaints — NOT GitHub tool-supply repos or directory lists).
     - **>=1 verified paid competitor URL**: run `aisaaskit discover spy --url 'https://<competitor>' --json` and confirm `monetization_tier: "paid_saas"` (real Stripe/Paddle/Polar or paid pricing tiers, not `ad_only` or `free_lead_magnet`).
   - Topics missing either proof stay in `topic/*` as `watch` / `needs_evidence` rather than generating downstream build proposals.
   - Convert topics that pass these gates into downstream `idea`, `feature`, `seo`, or `outreach` cluster tickets:
     `aisaaskit discover wiki topic promote <topic_id> --type <type> --env production --json`
5. **Graduate Durable Lessons into Skill Know-How & Export Snapshot**:
   - Graduate battle-tested `pitfall/*` or `playbook/*` pages into Dynamic Skill Know-How (via Wiki graduation or direct `--file` note publication):
     ```bash
     aisaaskit discover wiki graduate <slug> --skill <skill_id> --env production --json
     aisaaskit skill knowhow add <skill_id> --topic <slug> --title '<title>' --file ./note.md --append --publish --env production --json
     ```
   - Optional local snapshot export:
     `aisaaskit discover wiki export --dir .aisaas/opportunity-wiki --env production --json`
