import type { CommandSpec } from '@aisaaskit/contracts'
import { SUPPORTED_SKILL_AGENTS } from './types.js'

export const SKILL_LIST_SPEC: CommandSpec = {
  id: 'skill.list',
  path: ['skill', 'list'],
  summary:
    'List bundled AISaaS skills grouped by role (entry, project_pipeline, specialist, platform_ops) with layer (L0-L2), stage, loop_id, digest, and required command IDs',
  inputSchema: {
    type: 'object',
    properties: {
      layer: { type: 'string', enum: ['L0', 'L1', 'L2'] },
      role: {
        type: 'string',
        enum: ['entry', 'project_pipeline', 'specialist', 'platform_ops'],
        description: 'Optional role group filter (entry | project_pipeline | specialist | platform_ops)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      skills: { type: 'array' },
      role_groups: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Discovering available skills by lifecycle role group or L0-L2 layer'],
  avoidWhen: [],
  examples: [
    'aisaaskit skill list --json',
    'aisaaskit skill list --role project_pipeline --json',
    'aisaaskit skill list --layer L0',
  ],
}

export const SKILL_INSTALL_SPEC: CommandSpec = {
  id: 'skill.install',
  path: ['skill', 'install'],
  summary: 'Install and sync bundled/workspace AISaaS skills into project-scoped or user-global (--global) Coding Agent directories with conflict protection',
  inputSchema: {
    type: 'object',
    properties: {
      agent: {
        type: 'string',
        description: 'Target agent (codex|claude|antigravity|cursor|agents|windsurf|all) or comma-separated agents (defaults to all when --global is set)',
      },
      target: {
        type: 'string',
        description: 'Alias for --agent or custom output directory path',
      },
      source: {
        type: 'string',
        description: 'Optional extra skills source directory to discover alongside bundled/workspace skills',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd; ignored when --global is set unless discovering workspace skills)' },
      workspace: {
        type: 'boolean',
        description: 'Install/sync skills into current workspace ./.agent/skills (defaults --agent to antigravity when omitted)',
      },
      global: { type: 'boolean', description: 'Install into user-global agent skill directories under home (~)' },
      home: { type: 'string', description: 'Override home directory for --global (or set AISAAS_HOME_DIR)' },
      only: {
        type: 'string',
        description: 'Comma-separated skill IDs to install or upgrade selectively without touching other skills (e.g. aisaaskit-dev,aisaaskit-loop-growth)',
      },
      'prune-legacy': {
        type: 'boolean',
        description: 'Remove replaced/merged legacy skill directories from target folders (defaults to true for --global or --force)',
      },
      'skip-conflicting': {
        type: 'boolean',
        description:
          'Skip skills with local customization conflicts instead of failing with SKILL_SETUP_CONFLICT (exit 9), while still installing/updating non-conflicting skills',
      },
      force: { type: 'boolean', description: 'Overwrite conflicting customized local skill files' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      agent: { type: 'string' },
      scope: { type: 'string', enum: ['project', 'global'] },
      dry_run: { type: 'boolean' },
      source_roots: { type: 'array' },
      discovered_count: { type: 'number' },
      target_dir: { type: 'string' },
      targets: { type: 'array' },
      installed_count: { type: 'number' },
      unchanged_count: { type: 'number' },
      skipped_conflicts_count: { type: 'number' },
      pruned_legacy_count: { type: 'number' },
      installed: { type: 'array' },
      unchanged: { type: 'array' },
      skipped_conflicts: { type: 'array' },
      pruned_legacy: { type: 'array' },
      legacy_detected: { type: 'array' },
      conflicts: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Installing or syncing AISaaS and workspace skills across Codex, Claude Code, Antigravity, Cursor, Windsurf, .agents, or custom skill folders'],
  avoidWhen: ['Overwriting customized skills without reviewing conflicts'],
  examples: [
    'aisaaskit skill install --agent codex --json',
    'aisaaskit skill install --global --agent all --json',
    'aisaaskit skill install --agent codex --only aisaaskit-dev,aisaaskit-loop-growth --json',
    'aisaaskit skill install --agent codex,claude --source ./custom-skills --dry-run --json',
  ],
}

export const SKILL_RESOLVE_SPEC: CommandSpec = {
  id: 'skill.resolve',
  path: ['skill', 'resolve'],
  summary: 'Resolve matching L0-L2 skills by category, symptom, or layer',
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string' },
      symptom: { type: 'string' },
      layer: { type: 'string', enum: ['L0', 'L1', 'L2'] },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      matched: {
        type: 'array',
        description:
          'Each match carries executable, available, missing[{command, optional, service, plugin}], blocked_by[{type, service, package, required_cli_api, commands, reason, install}], local_alternatives[{command_id, command, reason}], modes{local_commands, cloud_commands, requires_login_for_local}, and permissions{base, mapped, step, unexplained}',
      },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Dynamically selecting the right specialist skill for a finding category or symptom'],
  avoidWhen: [],
  examples: [
    'aisaaskit skill resolve --category seo --json',
    'aisaaskit skill resolve --symptom faq_mismatch --json',
  ],
}

export const SKILL_PUBLISH_SPEC: CommandSpec = {
  id: 'skill.publish',
  path: ['skill', 'publish'],
  summary: 'Validate and publish one or all local skills (manifest.yaml, SKILL.md, references/*.md) to the Control Plane Skill Registry',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Skill ID to publish (positional [<skill_id>] also supported)' },
      all: { type: 'boolean', description: 'Publish all discovered skills' },
      bump: { type: 'string', enum: ['patch', 'minor', 'major'], description: 'Optional semver bump applied to manifest.yaml before publishing' },
      note: { type: 'string', description: 'Changelog note recorded on the published skill version' },
      source: { type: 'string', description: 'Optional extra skills source directory' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target Control Plane environment (required; pass --env explicitly)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      env: { type: 'string' },
      count: { type: 'number' },
      published: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['workspace.write', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Publishing validated skills and their Level 3 references/*.md to the cloud Skill Registry'],
  avoidWhen: ['Publishing unvalidated or broken skill manifests'],
  examples: [
    'aisaaskit skill publish aisaaskit-loop-growth --bump patch --note "Updated funnel forensics" --env production --dry-run --json',
    'aisaaskit skill publish --all --env production --json',
  ],
}

export const SKILL_KNOWHOW_ADD_SPEC: CommandSpec = {
  id: 'skill.knowhow.add',
  path: ['skill', 'knowhow', 'add'],
  summary: 'Write or append a Level 3 references/<topic>.md know-how doc locally and optionally publish it to the Control Plane Skill Registry',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Target skill ID (positional <skill_id> also supported)' },
      topic: { type: 'string', description: 'Topic slug for references/<topic>.md (required)' },
      title: { type: 'string', description: 'Section/document title (required)' },
      content: { type: 'string', description: 'Markdown body content (required unless --file is set)' },
      file: { type: 'string', description: 'Path to a markdown file whose contents will be used as know-how content' },
      append: { type: 'boolean', description: 'Append as a dated section instead of overwriting an existing topic file' },
      bump: { type: 'string', enum: ['patch', 'minor', 'major'], default: 'patch', description: 'Semver bump (patch|minor|major)' },
      note: { type: 'string', description: 'Optional changelog note' },
      publish: { type: 'boolean', description: 'Also publish know-how via POST /v1/control/skills/:skillId/knowhow' },
      dir: { type: 'string', description: 'Repository directory containing skills/ (defaults to cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
    required: ['topic', 'title'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      skill_id: { type: 'string' },
      topic: { type: 'string' },
      reference_path: { type: 'string' },
      appended: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      local_written: { type: 'boolean' },
      published: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Capturing durable operational know-how into a skill references/<topic>.md file and optionally publishing to the cloud registry'],
  avoidWhen: ['Storing plaintext secrets or one-off scratch notes in skill references'],
  examples: [
    'aisaaskit skill knowhow add aisaaskit-loop-growth --topic gsc-lag --title "GSC 48h Lag" --content "Always wait 48h before evaluating clicks." --env production --dry-run --json',
    'aisaaskit skill knowhow add aisaaskit-loop-growth --topic gsc-lag --title "GSC 48h Lag" --file ./note.md --append --publish --env production --json',
  ],
}

export const SKILL_SYNC_SPEC: CommandSpec = {
  id: 'skill.sync',
  path: ['skill', 'sync'],
  summary: 'Sync published skills (manifest.yaml, SKILL.md, references/*.md) from the Control Plane Skill Registry to local or global agent directories',
  inputSchema: {
    type: 'object',
    properties: {
      skill: { type: 'string', description: 'Optional single skill ID to sync (positional [<skill_id>] or --id also supported)' },
      id: { type: 'string', description: 'Alias for --skill' },
      global: { type: 'boolean', description: 'Sync into all 6 user-global coding agent skill directories' },
      agent: { type: 'string', description: 'Optional agent filter (codex|claude|antigravity|cursor|agents|windsurf|all)' },
      dir: { type: 'string', description: 'Project directory for non-global sync (defaults to cwd)' },
      home: { type: 'string', description: 'Override home directory for --global' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
      force: {
        type: 'boolean',
        description:
          'Overwrite conflicting local skill edits at the same version or remove extra local reference files',
      },
      'skip-conflicting': {
        type: 'boolean',
        description:
          'Skip skills/targets with local customization conflicts instead of failing with SKILL_SETUP_CONFLICT',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      env: { type: 'string' },
      scope: { type: 'string', enum: ['local', 'global'] },
      dependencies: { type: 'array' },
      synced_count: { type: 'number' },
      unchanged_count: { type: 'number' },
      skipped_conflicts_count: { type: 'number' },
      synced: { type: 'array' },
      unchanged: { type: 'array' },
      skipped_conflicts: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.write', 'dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Pulling the latest published skill versions and references from the Control Plane onto local or global agent folders'],
  avoidWhen: [],
  examples: [
    'aisaaskit skill sync --global --env production --dry-run --json',
    'aisaaskit skill sync --skill aisaaskit-loop-growth --global --env production --json',
  ],
}

export const SKILL_HISTORY_SPEC: CommandSpec = {
  id: 'skill.history',
  path: ['skill', 'history'],
  summary: 'Inspect a skill record, Level 3 reference file list, and immutable version history from the Control Plane Skill Registry',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Skill ID (positional <skill_id> also supported)' },
      version: { type: 'string', description: 'Optional specific semver version to inspect' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      skill: { type: 'object' },
      reference_files: { type: 'array' },
      versions: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing skill version history, changelogs, authors, and reference files before rolling back or publishing'],
  avoidWhen: [],
  examples: ['aisaaskit skill history aisaaskit-loop-growth --env production --json'],
}

export const SKILL_ROLLBACK_SPEC: CommandSpec = {
  id: 'skill.rollback',
  path: ['skill', 'rollback'],
  summary: 'Roll back a published skill in the Control Plane Skill Registry to a previous semver version and optionally re-sync global agent dirs',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Skill ID (positional <skill_id> also supported)' },
      version: { type: 'string', description: 'Target semver version to roll back to (required)' },
      'sync-global': { type: 'boolean', description: 'Immediately sync the rolled-back skill into all 6 global agent directories' },
      home: { type: 'string', description: 'Override home directory for --sync-global' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target Control Plane environment (required; pass --env explicitly)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
    required: ['version', 'env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      env: { type: 'string' },
      skill_id: { type: 'string' },
      rolled_back_from: { type: 'string' },
      target_version: { type: 'string' },
      skill: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reverting a published skill regression to a known-good prior semver version'],
  avoidWhen: [],
  examples: [
    'aisaaskit skill rollback aisaaskit-loop-growth --version 3.0.0 --env production --dry-run --json',
    'aisaaskit skill rollback aisaaskit-loop-growth --version 3.0.0 --sync-global --env production --json',
  ],
}

