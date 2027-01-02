# Karpathy LLM Wiki Curation & Governance Mode (`wiki_curate`)

Load this reference for platform `wiki_curate` tickets or weekly Wiki hygiene under `aisaaskit-platform-evolve`.

## 5-Step Wiki Curation Sequence
1. **Audit, Monitor & Govern**:
   ```bash
   aisaaskit discover wiki index --env production --json
   aisaaskit discover wiki monitor --env production --json
   aisaaskit discover wiki govern --dry-run --env production --json
   aisaaskit discover wiki govern --env production --json
   aisaaskit discover wiki lint --fix --env production --json
   ```
2. **Sync Sources & Compile Topics**:
   ```bash
   aisaaskit discover wiki source list --env production --json
   aisaaskit discover wiki source add --type reddit --name '<name>' --subreddits '<s1,s2>' --queries '<q1,q2>' --env production --json
   aisaaskit discover wiki sync --env production --json
   aisaaskit discover wiki compile --env production --json
   ```
3. **Read & Synthesize Safely (`<<'EOF'` + `--file`)**:
   - Read pages (`aisaaskit discover wiki read <slug> --env production --json`), save queries (`aisaaskit discover wiki query '<question>' --save-as <slug> --env production --json`), and write syntheses via heredoc (per [daemon-handoff-contract.md](./daemon-handoff-contract.md)):
     ```bash
     cat <<'EOF' > ./weekly-synthesis.md
     # Weekly Wiki Synthesis
     - Consolidated duplicate `site/*` & `pitfall/*` notes ($49/mo benchmark).
     EOF
     aisaaskit discover wiki write synthesis/weekly-YYYY-MM-DD --type synthesis --title '<title>' --file ./weekly-synthesis.md --env production --json
     ```
4. **Promote High-Score Topics (`>= 80`)**:
   - `aisaaskit discover wiki topic list --min-score 80 --env production --json`
   - **`new_site_idea` Gate**: Verify BOTH `>=2` non-supply user-pain sources (not GitHub lists) AND `>=1` `paid_saas` competitor (`aisaaskit discover spy --url 'https://<competitor>' --json`). Missing either -> keep as `watch`.
   - Promote passed topics: `aisaaskit discover wiki topic promote <topic_id> --type <type> --env production --json`.
5. **Graduate Know-How & Export**:
   - `aisaaskit discover wiki graduate <slug> --skill <skill_id> --env production --json`
   - `aisaaskit skill knowhow add <skill_id> --topic <slug> --title '<title>' --file ./note.md --append --publish --env production --json`
   - `aisaaskit discover wiki export --dir .aisaas/opportunity-wiki --env production --json`
