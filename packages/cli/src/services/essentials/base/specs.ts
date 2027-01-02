import type { CommandSpec } from '@aisaaskit/contracts'

export const DEFAULT_DASHBOARD_URL = 'https://console.aisaaskit.app'
export const DEFAULT_LOGIN_TIMEOUT_SECONDS = 180

export const LOGIN_SPEC: CommandSpec = {
  id: 'base.login',
  path: ['login'],
  summary: 'Authenticate the AISaaS CLI via browser OAuth (mints a revocable per-device token) or a Console-issued scoped CI/CD token',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: `AISaaS Console URL (defaults to ${DEFAULT_DASHBOARD_URL})`,
      },
      token: {
        type: 'string',
        description: 'Console-issued scoped bearer token (minted in Console /access) for non-interactive CI/CD',
      },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Credentials environment profile (defaults to production)',
      },
      'no-browser': {
        type: 'boolean',
        description: 'Print authorization URL to stderr without opening a browser (for headless SSH)',
      },
      timeout: {
        type: 'number',
        description: `Browser callback timeout in seconds (defaults to ${DEFAULT_LOGIN_TIMEOUT_SECONDS})`,
      },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Console URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      authenticated: { type: 'boolean' },
      env: { type: 'string' },
      dashboard_url: { type: 'string' },
      credentials_file: { type: 'string' },
      mode: { type: 'string' },
      workspace_id: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'none',
  risk: 'low',
  permissions: ['auth.login'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Authenticating CLI access to AISaaS Console via OAuth (or scoped CI/CD token)'],
  avoidWhen: ['Authenticating end users inside a generated SaaS app'],
  examples: [
    'aisaaskit login --json',
    'aisaaskit login --no-browser --json',
    'aisaaskit login --env sandbox --url https://console-sandbox.aisaaskit.app --no-browser --json',
    'aisaaskit login --token <scoped-token> --json',
  ],
}

export const LOGOUT_SPEC: CommandSpec = {
  id: 'base.logout',
  path: ['logout'],
  summary: 'Revoke active CLI token(s) server-side (best-effort) and remove saved local AISaaS Console credentials',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'all'],
        default: 'all',
        description: 'Target credentials profile to revoke and remove (defaults to all environments and profiles)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      logged_out: { type: 'boolean' },
      env: { type: 'string' },
      revoked_remote: { type: 'boolean' },
      revoked_count: { type: 'number' },
      removed_files: { type: 'array', items: { type: 'string' } },
      cleared_contexts: { type: 'array', items: { type: 'string' } },
      cleared_environments: { type: 'array', items: { type: 'string' } },
      summary: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'none',
  risk: 'low',
  permissions: ['auth.logout'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Revoking per-device CLI token(s) and clearing saved AISaaS Console credentials on logout'],
  avoidWhen: [],
  examples: [
    'aisaaskit logout --json',
    'aisaaskit logout --env production --json',
    'aisaaskit logout --env sandbox --json',
    'aisaaskit logout --env all --json',
  ],
}

export const WHOAMI_SPEC: CommandSpec = {
  id: 'base.whoami',
  path: ['whoami'],
  summary: 'Show developer identity source, saved CLI credentials status (secrets masked), Cloudflare binding presence, and bound project',
  inputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Optional credentials profile to prioritize',
      },
      context: {
        type: 'string',
        description: 'Optional named Console profile from ~/.config/aisaas/config.json',
      },
      remote: {
        type: 'boolean',
        description:
          'Probe the resolved AISaaS Console endpoint with the active token to verify the session is live (catches expired/revoked tokens)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      authenticated: { type: 'boolean' },
      credentials_present: { type: 'boolean' },
      session_verified: { type: 'boolean' },
      session_status: {
        type: 'string',
        enum: ['verified', 'unverified', 'expired', 'forbidden', 'unreachable', 'unauthenticated'],
      },
      verification_mode: { type: 'string', enum: ['local', 'remote'] },
      session_error: { type: ['object', 'null'] },
      reauth_command: { type: ['string', 'null'] },
      auth_source: { type: 'string' },
      linked_app: { type: ['string', 'null'] },
      dashboard_url: { type: ['string', 'null'] },
      credentials_file: { type: ['string', 'null'] },
      project_bound: { type: 'boolean' },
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
  useWhen: ['Checking current developer auth and project context before running deploy or env commands'],
  avoidWhen: ['Need to inspect end-user application accounts'],
  examples: [
    'aisaaskit whoami --json',
    'aisaaskit whoami --env sandbox --remote --json',
  ],
}

export const DOCTOR_SPEC: CommandSpec = {
  id: 'base.doctor',
  path: ['doctor'],
  summary: 'Unified diagnostic self-audit across toolchain, SDK dual-line policy, plugins, skills, and CLI contracts',
  inputSchema: {
    type: 'object',
    properties: {
      scope: {
        type: 'string',
        enum: ['all', 'toolchain', 'sdk', 'skills', 'plugins', 'contract', 'telemetry'],
        default: 'all',
        description: 'Diagnostic scope to inspect (default: all)',
      },
      project: { type: 'string', description: 'Optional target project ID' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        default: 'production',
        description: 'Target AISaaS Console environment when checking live policy with --remote or telemetry readiness (default: production)',
      },
      remote: {
        type: 'boolean',
        description:
          'Check live AISaaS Console connectivity and evaluate SDK versions against live policy',
      },
      'remote-secrets': {
        type: 'boolean',
        description:
          'Query remote Cloudflare Worker secrets via wrangler secret list when verifying 1P telemetry readiness',
      },
      'probe-telemetry': {
        type: 'boolean',
        description:
          'Send 1 QA-tagged (utm_source=qa) event to the target site /e endpoint and verify AISaaS Console receives it',
      },
      'site-url': {
        type: 'string',
        description: 'Optional target site base URL override for --probe-telemetry',
      },
      'plugins-dir': {
        type: 'string',
        description: 'Optional directory containing plugin manifest(s) to verify',
      },
      'templates-dir': {
        type: 'string',
        description: 'Optional templates root directory for contract self-audit',
      },
      agent: {
        type: 'string',
        enum: ['codex', 'claude', 'antigravity', 'cursor', 'agents', 'windsurf', 'all'],
        description: 'Optional coding agent filter for skill inspection',
      },
      workspace: {
        type: 'boolean',
        description: 'Enforce current workspace ./.agent/skills sync check during skill diagnostics',
      },
      home: {
        type: 'string',
        description: 'Optional home directory override for global skill inspection',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      healthy: { type: 'boolean' },
      project_detected: { type: 'boolean' },
      scope: { type: 'string' },
      cli_version: { type: 'string' },
      cli_api: { type: 'string' },
      dir: { type: 'string' },
      checks: { type: 'array' },
      details: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying local environment readiness, SDK compliance, plugins, skills, and CLI contracts'],
  avoidWhen: ['Running production remote health checks (use project deploy verify)'],
  examples: [
    'aisaaskit doctor --json',
    'aisaaskit doctor --scope skills --json',
    'aisaaskit doctor --scope contract --json',
    'aisaaskit doctor --remote --env production --json',
  ],
}

export const VERSION_SPEC: CommandSpec = {
  id: 'base.version',
  path: ['version'],
  summary: 'Print AISaaS CLI version, CLI API contract version, and Node runtime',
  inputSchema: { type: 'object', properties: {} },
  outputSchema: {
    type: 'object',
    properties: {
      cli_version: { type: 'string' },
      cli_api: { type: 'string' },
      node_version: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking CLI version compatibility or logging tool metadata'],
  avoidWhen: [],
  examples: ['aisaaskit version --json'],
}

export const CONFIG_SPEC: CommandSpec = {
  id: 'base.config',
  path: ['config'],
  summary: 'Read or write local AISaaS CLI preferences (~/.config/aisaas/preferences.json, 0600, sensitive keys masked)',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['get', 'set', 'list'],
        default: 'list',
        description: 'Config operation (default: list)',
      },
      key: { type: 'string', description: 'Config key name (required for get/set)' },
      value: { type: 'string', description: 'Config value (required for set)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string' },
      config_file: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Managing local CLI defaults and user preferences in ~/.config/aisaas/preferences.json'],
  avoidWhen: ['Storing project-level production secrets (use project env set)'],
  examples: [
    'aisaaskit config --json',
    'aisaaskit config --action set --key default_env --value sandbox --json',
    'aisaaskit config --action get --key default_env --json',
  ],
}

export const UPDATE_SPEC: CommandSpec = {
  id: 'base.update',
  path: ['update'],
  summary: 'Inspect CLI version and git checkout status, or run git pull --ff-only / npm global upgrade with --apply and auto-sync global skills',
  inputSchema: {
    type: 'object',
    properties: {
      apply: {
        type: 'boolean',
        description: 'Run git pull --ff-only (git checkout) or npm i -g (package install) and sync global agent skills (defaults to read-only check)',
      },
      dir: {
        type: 'string',
        description: 'Optional git checkout directory to inspect (defaults to CLI repo root)',
      },
      'sync-skills': {
        type: 'boolean',
        description: 'Automatically sync bundled skills into all 6 global agent directories after --apply while preserving locally edited skills (defaults to true)',
      },
      'force-skills': {
        type: 'boolean',
        description: 'Overwrite locally customized global skill files during post-update skill sync (defaults to false)',
      },
      'no-sync-skills': {
        type: 'boolean',
        description: 'Skip automatic global agent skills sync after --apply',
      },
      'no-skills': {
        type: 'boolean',
        description: 'Alias for --no-sync-skills: skip global agent skills sync after --apply',
      },
      home: {
        type: 'string',
        description: 'Override home directory for global skill sync (or set AISAAS_HOME_DIR)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      current_version: { type: 'string' },
      cli_api: { type: 'string' },
      install_kind: { type: 'string' },
      applied: { type: 'boolean' },
      plan: { type: 'array' },
      dual_package_drift: { type: 'object' },
      skills_sync: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking for CLI updates or safely pulling latest commits on a clean checkout'],
  avoidWhen: ['Upgrading a dirty git worktree without committing local changes'],
  examples: ['aisaaskit update --json', 'aisaaskit update --apply --dry-run --json'],
}

export const SCHEMA_SPEC: CommandSpec = {
  id: 'schema.query',
  path: ['schema'],
  summary: 'Progressive 4-level discovery of CLI services, groups, resource ops, and command contracts',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Optional service, resource, or full command path' },
      compact: { type: 'boolean', description: 'Compact output for single command spec' },
      all: { type: 'boolean', description: 'Export complete CLI contract for CI diffing' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      schema_version: { type: 'number' },
      level: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Discovering CLI commands, schemas, side effects, and examples before calling them'],
  avoidWhen: [],
  examples: [
    'aisaaskit schema --json',
    'aisaaskit schema project --json',
    'aisaaskit schema "project qa" --json',
    'aisaaskit schema "project graph" --json',
    'aisaaskit schema "project graph push" --compact --json',
    'aisaaskit schema --all --json',
  ],
}

