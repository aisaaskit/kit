import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  detectLegacyEnvFiles,
  loadGlobalConfig,
  maskContextProfile,
  removeContextProfile,
  resolveGlobalConfigPath,
  setActiveContext,
  upsertContextProfile,
  type ContextDefaultEnv,
  type ControlPlaneAdapter,
} from '../../core/context-store.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry } from '../../core/registry.js'

const CONTEXT_LIST_SPEC: CommandSpec = {
  id: 'console.profile.list',
  path: ['console', 'profile', 'list'],
  summary: 'List configured AISaaS Console connection profiles (secrets masked), active profile, and legacy env fallback presence',
  inputSchema: {
    type: 'object',
    properties: {},
  },
  outputSchema: {
    type: 'object',
    properties: {
      config_path: { type: 'string' },
      active_context: { type: ['string', 'null'] },
      count: { type: 'number' },
      contexts: { type: 'array', items: { type: 'object' } },
      legacy_fallback: { type: 'object' },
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
  useWhen: ['Listing configured AISaaS Console connection profiles and checking which profile is active'],
  avoidWhen: [],
  examples: ['aisaaskit console profile list --json'],
}

const CONTEXT_SHOW_SPEC: CommandSpec = {
  id: 'console.profile.show',
  path: ['console', 'profile', 'show'],
  summary: 'Show the active (or named) AISaaS Console profile with masked token preview',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Optional context name (positional [name] also supported; defaults to active context)',
      },
      context: {
        type: 'string',
        description: 'Optional context name override (also honors AISAAS_CONTEXT env var)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      config_path: { type: 'string' },
      active: { type: 'boolean' },
      context: { type: 'object' },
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
  useWhen: ['Inspecting the currently active or named AISaaS Console profile without exposing raw secrets'],
  avoidWhen: [],
  examples: [
    'aisaaskit console profile show --json',
    'aisaaskit console profile show prod --json',
  ],
}

const CONTEXT_ADD_SPEC: CommandSpec = {
  id: 'console.profile.add',
  path: ['console', 'profile', 'add'],
  summary: 'Create or update a named AISaaS Console profile in ~/.config/aisaas/config.json (mode 0600)',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Context name (positional <name> also supported; ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$)',
      },
      url: {
        type: 'string',
        description: 'AISaaS Console base URL (http:// or https://, required)',
      },
      workspace: {
        type: 'string',
        description: 'Optional workspace ID or slug bound to this context',
      },
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'local'],
        description: 'Default target environment for this context (defaults to "production")',
      },
      adapter: {
        type: 'string',
        enum: ['cloudflare', 'vercel', 'docker'],
        description: 'Control Plane deployment adapter (defaults to "cloudflare")',
      },
      token: {
        type: 'string',
        description: 'Optional bearer token stored securely in config.json (0600, never printed raw)',
      },
      use: {
        type: 'boolean',
        description: 'Switch active context to this profile immediately (auto-enabled for first context)',
      },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Control Plane URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      config_path: { type: 'string' },
      active_context: { type: ['string', 'null'] },
      activated: { type: 'boolean' },
      context: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Registering a self-hosted or cloud AISaaS Console endpoint as a reusable CLI profile'],
  avoidWhen: [],
  examples: [
    'aisaaskit console profile add prod --url https://console.example.com --workspace acme --use --json',
    'aisaaskit console profile add local --url http://127.0.0.1:8787 --env local --adapter cloudflare --json',
  ],
}

const CONTEXT_USE_SPEC: CommandSpec = {
  id: 'console.profile.use',
  path: ['console', 'profile', 'use'],
  summary: 'Switch active_context to an existing configured AISaaS Console profile',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Context name to activate (positional <name> also supported)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      config_path: { type: 'string' },
      active_context: { type: 'string' },
      context: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Switching the default AISaaS Console profile used by subsequent CLI commands'],
  avoidWhen: [],
  examples: ['aisaaskit console profile use prod --json'],
}

const CONTEXT_REMOVE_SPEC: CommandSpec = {
  id: 'console.profile.remove',
  path: ['console', 'profile', 'remove'],
  summary: 'Remove a named AISaaS Console profile from ~/.config/aisaas/config.json',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Context name to remove (positional <name> also supported)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      config_path: { type: 'string' },
      removed: { type: 'string' },
      cleared_active: { type: 'boolean' },
      active_context: { type: ['string', 'null'] },
      remaining_count: { type: 'number' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Deleting an obsolete AISaaS Console profile from local CLI configuration'],
  avoidWhen: [],
  examples: ['aisaaskit console profile remove staging --json'],
}

function resolveRequiredNameArg(
  positionals: string[],
  flagVal: string | undefined,
  usage: string,
): string {
  const candidate = (positionals[0] ?? flagVal ?? '').trim()
  if (!candidate) {
    throw new CliExecutionError({
      code: 'MISSING_CONTEXT_NAME',
      category: 'args',
      reason: 'Missing required context name.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Usage: ${usage}`,
    })
  }
  return candidate
}

export function registerContextService(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')

  registry.register(CONTEXT_LIST_SPEC, () => {
    const configPath = resolveGlobalConfigPath()
    const config = loadGlobalConfig()
    const legacy = detectLegacyEnvFiles()
    const contexts = Object.values(config.contexts)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((profile) => ({
        ...maskContextProfile(profile),
        active: config.active_context === profile.name,
      }))

    return okResult('console.profile.list', {
      config_path: configPath,
      active_context: config.active_context ?? null,
      count: contexts.length,
      contexts,
      legacy_fallback: {
        present: legacy.present,
        prod_env: legacy.prod_env,
        sandbox_env: legacy.sandbox_env,
      },
    })
  }, { service: 'console', owner: 'builtin' })

  registry.register(CONTEXT_SHOW_SPEC, (ctx) => {
    const configPath = resolveGlobalConfigPath()
    const config = loadGlobalConfig()
    const requested = (
      ctx.positionals[0] ??
      getStringFlag(ctx.flags, 'name') ??
      getStringFlag(ctx.flags, 'context') ??
      process.env.AISAAS_CONTEXT ??
      ''
    ).trim()
    const targetName = requested || config.active_context || ''

    if (!targetName) {
      throw new CliExecutionError({
        code: 'NO_ACTIVE_CONTEXT',
        category: 'args',
        reason: 'No active Console profile is configured and no profile name was specified.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Add a profile with `aisaaskit console profile add <name> --url <url> --use` or pass a name: `aisaaskit console profile show <name>`.',
      })
    }

    const profile = config.contexts[targetName]
    if (!profile) {
      throw new CliExecutionError({
        code: 'CONTEXT_NOT_FOUND',
        category: 'args',
        reason: `Console profile "${targetName}" does not exist.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Run `aisaaskit console profile list --json` to inspect configured profiles.',
      })
    }

    return okResult('console.profile.show', {
      config_path: configPath,
      active: config.active_context === profile.name,
      context: maskContextProfile(profile),
    })
  }, { service: 'console', owner: 'builtin' })

  registry.register(CONTEXT_ADD_SPEC, (ctx) => {
    const name = resolveRequiredNameArg(
      ctx.positionals,
      getStringFlag(ctx.flags, 'name'),
      'aisaaskit console profile add <name> --url <console_url> [--workspace <slug>] [--env <production|sandbox|local>] [--adapter <cloudflare|vercel|docker>] [--token <token>] [--use]',
    )
    const rawUrl = getStringFlag(ctx.flags, 'url')
    if (!rawUrl || !rawUrl.trim()) {
      throw new CliExecutionError({
        code: 'MISSING_REQUIRED_FLAG',
        category: 'args',
        reason: 'Missing required flag --url <console_url>.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Example: `aisaaskit console profile add prod --url https://console.example.com --use`',
      })
    }

    const workspace = getStringFlag(ctx.flags, 'workspace')
    const defaultEnv = getStringFlag(ctx.flags, 'env') as ContextDefaultEnv | undefined
    const adapter = getStringFlag(ctx.flags, 'adapter') as ControlPlaneAdapter | undefined
    const token = getStringFlag(ctx.flags, 'token')
    const setActive = getBooleanFlag(ctx.flags, 'use')
    const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')

    const saved = upsertContextProfile({
      name,
      dashboard_url: rawUrl,
      workspace,
      default_env: defaultEnv,
      adapter,
      token,
      setActive,
      allowInsecureHttp,
    })

    return okResult('console.profile.add', {
      config_path: saved.config_path,
      active_context: saved.config.active_context ?? null,
      activated: saved.activated,
      context: maskContextProfile(saved.profile),
    })
  }, { service: 'console', owner: 'builtin' })

  registry.register(CONTEXT_USE_SPEC, (ctx) => {
    const name = resolveRequiredNameArg(
      ctx.positionals,
      getStringFlag(ctx.flags, 'name'),
      'aisaaskit console profile use <name>',
    )
    const updated = setActiveContext(name)
    return okResult('console.profile.use', {
      config_path: updated.config_path,
      active_context: updated.config.active_context!,
      context: maskContextProfile(updated.profile),
    })
  }, { service: 'console', owner: 'builtin' })

  registry.register(CONTEXT_REMOVE_SPEC, (ctx) => {
    const name = resolveRequiredNameArg(
      ctx.positionals,
      getStringFlag(ctx.flags, 'name'),
      'aisaaskit console profile remove <name>',
    )
    const removed = removeContextProfile(name)
    return okResult('console.profile.remove', {
      config_path: removed.config_path,
      removed: removed.removed.name,
      cleared_active: removed.cleared_active,
      active_context: removed.config.active_context ?? null,
      remaining_count: Object.keys(removed.config.contexts).length,
    })
  }, { service: 'console', owner: 'builtin' })
}
