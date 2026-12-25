import {
  ConfirmationModeSchema,
  EffectSchema,
  EXIT_CODES,
  OutputModeSchema,
  RiskLevelSchema,
  TargetEnvSchema,
  type CommandSpec,
  type JsonSchema,
  type TargetEnv,
} from '@aisaaskit/core/contracts'
import {
  getBooleanFlag,
  getStringFlag,
  type FlagValue,
  type OutputFormat,
} from './argv.js'
import { authRequiredError } from './auth-required.js'
import { resolveConsoleConnection, type ConsoleTargetEnv } from './console-client.js'
import { CLI_API_VERSION, CLI_VERSION } from './constants.js'
import { CliExecutionError, okResult, type CommandResult } from './envelope.js'
import { resolveTargetContext } from './app-links.js'
import { evaluateGlobalCliPolicy } from './update-notifier.js'

const CLI_POLICY_BYPASS_COMMANDS = new Set([
  'base.update',
  'base.version',
  'base.doctor',
  'base.login',
  'base.logout',
  'base.whoami',
  'base.config',
  'schema.query',
  'console.policy.show',
  'console.policy.set',
  'console.policy.sync',
])

export interface PluginStatusEntry {
  plugin_id: string
  version: string
  service: string
  source: string
  cli_api: string
  status: 'loaded' | 'rejected'
  compatible: boolean
  rejection_reason?: string
  exit_code?: number
  command_count: number
  requires: string[]
}

export interface CommandContext {
  cwd: string
  positionals: string[]
  flags: Record<string, FlagValue>
  format: OutputFormat
  dryRun: boolean
  yes: boolean
  nonInteractive: boolean
  env?: TargetEnv
  project?: string
  app?: string
  projectDir?: string
  registry: CommandRegistry
  pluginStatuses: PluginStatusEntry[]
  stderr: (line: string) => void
}

export type CommandHandler = (ctx: CommandContext) => Promise<CommandResult> | CommandResult

export interface RegisteredCommand {
  spec: CommandSpec
  service: string
  owner: string // 'builtin' or plugin_id
  handler: CommandHandler
}

export interface ServiceMetadata {
  service: string
  owner: string
  summary: string
}

const SERVICE_SUMMARIES: Record<string, string> = {
  base: 'Authentication, unified doctor self-audit, config, and CLI updates',
  console: 'AISaaS Console lifecycle, connection profiles, and SDK version policy',
  workspace: 'AISaaS Console workspaces: list, use, create, members, and invite',
  discover: 'Pre-build zero-cost market discovery: 1-shot brief, autocomplete, SERP, pain mining, spy, and domain',
  wiki: 'Unified Karpathy LLM Wiki knowledge base & multi-source opportunity radar (index, read, write, query, compile, lint, export, graduate, sync, topic, source)',
  project: 'Project lifecycle & fleet registry: init, adopt, add, link, list, register, freeze, dev, build, verify, upgrade, inspect, logs, and graph',
  db: 'Database schema status, SQL generation, backups, read-only queries, and gated migrations',
  env: 'Environment binding inspection, cross-env isolation check, diff, provision, and secret management',
  deploy: 'Deployment planning, build-proof lineage, gated push, composite ship, status, verify, releases, and rollback',
  ai: 'AI gateways, per-project dynamic model routing, and agent eval harness (run, compare, harvest)',
  qa: 'Active quality gates: HTTP smoke, AppGraph-targeted headless walkthrough, and SSR/SEO audit',
  ops: 'Operations work orders (tickets), agent cluster, claim leases, handoffs, and durable operational memory',
  growth: 'Portfolio audit, 8D project diagnosis, breakdowns, funnels, economics, SEO, experiments, distributions, outreach, email, and promotion',
  mail: 'Zero-secret Gmail operations backed by AISaaS Console Encrypted Vault (profile, list, read, draft, send, modify)',
  skill: 'Multi-agent skill listing, installation, symptom resolution, and lockfile sync',
  mcp: 'Read-only Model Context Protocol (MCP) stdio server and coding-agent config generator',
  plugin: 'Installed CLI plugin inspection',
  schema: 'Progressive 4-level JSON contract discovery for AI agents',
}

export class CommandRegistry {
  private readonly byId = new Map<string, RegisteredCommand>()
  private readonly byPathKey = new Map<string, RegisteredCommand>()
  private readonly serviceOwners = new Map<string, ServiceMetadata>()

  registerService(service: string, owner: string, summary?: string): void {
    const existing = this.serviceOwners.get(service)
    if (existing && existing.owner !== owner) {
      throw new CliExecutionError({
        code: 'SERVICE_OWNERSHIP_CONFLICT',
        category: 'contract',
        reason: `Service "${service}" is already owned by "${existing.owner}"; "${owner}" cannot claim it.`,
        exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        hint: 'Each CLI plugin must register a unique top-level service name.',
      })
    }
    if (!existing) {
      this.serviceOwners.set(service, {
        service,
        owner,
        summary: summary ?? SERVICE_SUMMARIES[service] ?? `Service "${service}"`,
      })
    }
  }

  getServiceOwner(service: string): string | undefined {
    return this.serviceOwners.get(service)?.owner
  }

  hasCommandId(id: string): boolean {
    return this.byId.has(id)
  }

  hasPath(path: readonly string[]): boolean {
    return this.byPathKey.has(path.join(' '))
  }

  register(
    spec: CommandSpec,
    handler: CommandHandler,
    opts?: { service?: string; owner?: string },
  ): void {
    validateCommandSpec(spec)

    const owner = opts?.owner ?? 'builtin'
    const service = opts?.service ?? deriveServiceFromPath(spec.path)

    // Enforce service ownership
    const existingOwner = this.serviceOwners.get(service)
    if (existingOwner && existingOwner.owner !== owner) {
      throw new CliExecutionError({
        code: 'SERVICE_OWNERSHIP_CONFLICT',
        category: 'contract',
        reason: `Command "${spec.id}" cannot register under service "${service}" owned by "${existingOwner.owner}".`,
        exitCode: EXIT_CODES.CONTRACT_CONFLICT,
      })
    }

    // Plugin namespace rule: non-builtin commands MUST start with [service, ...]
    if (owner !== 'builtin' && spec.path[0] !== service) {
      throw new CliExecutionError({
        code: 'PLUGIN_NAMESPACE_ESCAPE',
        category: 'contract',
        reason: `Plugin "${owner}" command "${spec.id}" path "${spec.path.join(' ')}" escapes owned service "${service}".`,
        exitCode: EXIT_CODES.CONTRACT_CONFLICT,
      })
    }

    // Enforce unique ID
    if (this.byId.has(spec.id)) {
      throw new CliExecutionError({
        code: 'DUPLICATE_COMMAND_ID',
        category: 'contract',
        reason: `Duplicate command id "${spec.id}".`,
        exitCode: EXIT_CODES.CONTRACT_CONFLICT,
      })
    }

    // Enforce unique full path
    const pathKey = spec.path.join(' ')
    if (this.byPathKey.has(pathKey)) {
      throw new CliExecutionError({
        code: 'DUPLICATE_COMMAND_PATH',
        category: 'contract',
        reason: `Duplicate command path "${pathKey}".`,
        exitCode: EXIT_CODES.CONTRACT_CONFLICT,
      })
    }

    if (!existingOwner) {
      this.registerService(service, owner)
    }

    const entry: RegisteredCommand = { spec, service, owner, handler }
    this.byId.set(spec.id, entry)
    this.byPathKey.set(pathKey, entry)
  }

  getById(id: string): RegisteredCommand | undefined {
    return this.byId.get(id)
  }

  getByPath(path: readonly string[]): RegisteredCommand | undefined {
    return this.byPathKey.get(path.join(' '))
  }

  listAll(): RegisteredCommand[] {
    return Array.from(this.byId.values()).sort((a, b) => a.spec.id.localeCompare(b.spec.id))
  }

  matchCommand(positionals: readonly string[]): {
    command?: RegisteredCommand
    restPositionals: string[]
  } {
    for (let len = Math.min(positionals.length, 5); len >= 1; len--) {
      const candidate = positionals.slice(0, len).join(' ')
      const matched = this.byPathKey.get(candidate)
      if (matched) {
        return {
          command: matched,
          restPositionals: positionals.slice(len),
        }
      }
    }
    return { command: undefined, restPositionals: [...positionals] }
  }

  async execute(
    command: RegisteredCommand,
    ctx: CommandContext,
  ): Promise<CommandResult> {
    const { spec } = command

    // Help shortcut (no side effects)
    if (getBooleanFlag(ctx.flags, 'help')) {
      return okResult(spec.id, {
        help: true,
        command: spec,
      })
    }

    // Dry-run support enforcement
    if (ctx.dryRun && !spec.supports.dryRun) {
      throw new CliExecutionError({
        code: 'DRY_RUN_UNSUPPORTED',
        category: 'args',
        reason: `Command "${spec.path.join(' ')}" does not support --dry-run.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Run without --dry-run or inspect the command contract with `aisaaskit schema`.',
      })
    }

    // Enforce --env for remote write / destructive commands
    const rawEnvInput = getStringFlag(ctx.flags, 'env')
    const specEnvProp = (
      spec.inputSchema as { properties?: { env?: { enum?: unknown[]; default?: unknown } } }
    )?.properties?.env
    const specEnvEnum = specEnvProp?.enum
    // Ergonomic alias: accept `--env prod` as `--env production` unless a command explicitly enumerates `prod`
    let envRaw = rawEnvInput
    if (
      envRaw === 'prod' &&
      !(Array.isArray(specEnvEnum) && specEnvEnum.includes('prod'))
    ) {
      envRaw = 'production'
      ctx.flags.env = 'production'
    }
    let parsedEnv: TargetEnv | undefined
    if (envRaw !== undefined) {
      const parsed = TargetEnvSchema.safeParse(envRaw)
      if (parsed.success) {
        parsedEnv = parsed.data
        ctx.env = parsedEnv
      } else if (!(specEnvEnum && specEnvEnum.includes(envRaw))) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}". Expected one of: ${specEnvEnum ? specEnvEnum.join(', ') : 'local, sandbox, production'}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
    } else if (spec.effects.remote === 'write' || spec.effects.remote === 'destructive') {
      if (typeof specEnvProp?.default === 'string') {
        const parsedDefault = TargetEnvSchema.safeParse(specEnvProp.default)
        if (parsedDefault.success) {
          parsedEnv = parsedDefault.data
          ctx.env = parsedEnv
        }
      }
      const hasAllowedSpecDefault =
        typeof specEnvProp?.default === 'string' &&
        Array.isArray(specEnvEnum) &&
        specEnvEnum.includes(specEnvProp.default)
      if (!parsedEnv && !hasAllowedSpecDefault) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: `Remote write/destructive command "${spec.path.join(' ')}" requires explicit --env <local|sandbox|production>.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Re-run with --env sandbox or --env production.`,
        })
      }
    }

    // Normalize kebab-case <-> snake_case flags so plugins using snake_case accept standard kebab-case flags
    normalizeSchemaFlags(spec, ctx.flags)

    // Concurrency-safe bidirectional --project / --app <-> local_dir target resolution
    const allowUnlinkedCwdMismatch =
      spec.id === 'project.link' || spec.id === 'project.register' || spec.id === 'project.init'
    const target = resolveTargetContext({
      cwd: ctx.cwd,
      flags: ctx.flags,
      allowUnlinkedCwdMismatch,
    })
    ctx.project = target.appId
    ctx.app = target.appId
    ctx.projectDir = target.projectDir

    const specProps = (spec.inputSchema as { properties?: Record<string, unknown> } | undefined)
      ?.properties
    const FLEET_WIDE_COMMANDS = new Set([
      'growth.audit',
      'project.list',
      'ops.ticket.list',
      'ops.loops',
      'ops.cluster.status',
      'ops.cluster.category.list',
      'ops.cluster.dispatch',
      'wiki.topic.list',
      'wiki.topic.update',
      'wiki.topic.promote',
      'patrol.daemon',
      'patrol.status',
      'patrol.loops',
      'patrol.agent.locks',
      'patrol.evolve.list',
      'patrol.eval.run',
      'patrol.eval.compare',
      'patrol.eval.report',
      'patrol.evolve.propose',
    ])
    const hadExplicitDir = ctx.flags.dir !== undefined
    const explicitAppAlias = getStringFlag(ctx.flags, 'app')?.trim() || undefined
    if (
      ctx.flags.project === undefined &&
      explicitAppAlias &&
      specProps &&
      'project' in specProps
    ) {
      ctx.flags.project = explicitAppAlias
    } else if (
      ctx.flags.project === undefined &&
      target.appId &&
      !getBooleanFlag(ctx.flags, 'all') &&
      !FLEET_WIDE_COMMANDS.has(spec.id) &&
      specProps &&
      'project' in specProps
    ) {
      ctx.flags.project = target.appId
    }
    if (
      ctx.flags.dir === undefined &&
      spec.id !== 'project.init' &&
      spec.id !== 'project.link' &&
      spec.id !== 'base.update' &&
      spec.id !== 'plugin.list' &&
      !spec.id.startsWith('discover.') &&
      !spec.id.startsWith('console.') &&
      specProps &&
      'dir' in specProps &&
      (ctx.flags.project !== undefined || target.appExplicitOrMatched)
    ) {
      ctx.flags.dir = target.projectDir
    }

    // Validate input schema flags (required fields + scalar enum/number/string validation)
    validateInputFlags(spec, ctx.flags, ctx.positionals, ctx.env)
    const unknownFlagNotices = collectUnknownFlagNotices(spec, ctx.flags)

    // Global CLI dual-line version policy gate (min_required / blocked_versions hard block; recommended soft notice)
    const enforcePolicy =
      process.env.AISAAS_NO_UPDATE_CHECK !== '1' &&
      (process.env.VITEST !== 'true' || process.env.AISAAS_ENFORCE_CLI_POLICY === '1')
    const cliPolicyEval = enforcePolicy ? evaluateGlobalCliPolicy() : null
    if (
      cliPolicyEval &&
      cliPolicyEval.status === 'blocked_min_required' &&
      !CLI_POLICY_BYPASS_COMMANDS.has(spec.id)
    ) {
      throw new CliExecutionError({
        code: 'CLI_VERSION_BLOCKED',
        category: 'gate',
        reason: cliPolicyEval.reason ?? `CLI v${CLI_VERSION} is blocked by policy.`,
        exitCode: EXIT_CODES.GATE_FAILED,
        hint: 'Upgrade immediately with `aisaaskit update --apply` or `npm i -g aisaaskit@latest`.',
        details: {
          current_version: cliPolicyEval.current_version,
          latest: cliPolicyEval.latest,
          recommended: cliPolicyEval.recommended,
          min_required: cliPolicyEval.min_required,
          blocked_versions: cliPolicyEval.blocked_versions,
          source: cliPolicyEval.source,
        },
      })
    }

    // Centralized dws-style pre-dispatch AISaaS Console auth gate
    enforcePreDispatchAuthGate(spec, ctx, hadExplicitDir)

    // Enforce confirmation gates for built-in commands (respecting custom approval handlers)
    const CUSTOM_CONFIRMATION_COMMANDS = new Set(['deploy.push', 'deploy.ship', 'db.seed'])
    if (
      command.owner === 'builtin' &&
      !CUSTOM_CONFIRMATION_COMMANDS.has(spec.id) &&
      !ctx.dryRun &&
      !ctx.yes
    ) {
      const effectiveEnv = ctx.env ?? getStringFlag(ctx.flags, 'env')
      if (
        spec.confirmation === 'required' ||
        (spec.confirmation === 'production' && effectiveEnv === 'production')
      ) {
        throw new CliExecutionError({
          code: 'CONFIRMATION_REQUIRED',
          category: 'authorization',
          reason: `Command "${spec.path.join(' ')}" requires explicit --yes confirmation${spec.confirmation === 'production' ? ' in production' : ''}.`,
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: spec.supports.dryRun
            ? 'Pass --dry-run to preview or --yes to confirm execution.'
            : 'Pass --yes to confirm execution.',
        })
      }
    }

    const result = await command.handler(ctx)
    for (const notice of unknownFlagNotices) {
      if (!result.envelope.notices.includes(notice)) {
        result.envelope.notices.push(notice)
      }
    }
    if (
      cliPolicyEval &&
      cliPolicyEval.status === 'warn_recommended' &&
      cliPolicyEval.notice &&
      !CLI_POLICY_BYPASS_COMMANDS.has(spec.id) &&
      !result.envelope.notices.includes(cliPolicyEval.notice)
    ) {
      result.envelope.notices.push(cliPolicyEval.notice)
    }
    return result
  }

  // --- 4-level progressive schema discovery ---

  getSchemaCatalog(): Record<string, unknown> {
    const serviceMap = new Map<string, RegisteredCommand[]>()
    for (const cmd of this.listAll()) {
      const list = serviceMap.get(cmd.service) ?? []
      list.push(cmd)
      serviceMap.set(cmd.service, list)
    }

    const services = Array.from(serviceMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([service, cmds]) => {
        const meta = this.serviceOwners.get(service)
        const groups = new Set<string>()
        for (const c of cmds) {
          if (c.spec.path.length >= 2) {
            groups.add(c.spec.path[1])
          } else {
            groups.add(c.spec.path[0])
          }
        }
        return {
          service,
          owner: meta?.owner ?? 'builtin',
          summary: meta?.summary ?? '',
          command_count: cmds.length,
          groups: Array.from(groups).sort(),
        }
      })

    return {
      schema_version: 1,
      level: 'catalog',
      cli_version: CLI_VERSION,
      cli_api: CLI_API_VERSION,
      services,
    }
  }

  getSchemaForQuery(
    query: string | undefined,
    opts?: { compact?: boolean; all?: boolean },
  ): Record<string, unknown> {
    if (opts?.all) {
      return {
        schema_version: 1,
        level: 'all',
        cli_version: CLI_VERSION,
        cli_api: CLI_API_VERSION,
        exit_codes: EXIT_CODES,
        services: (this.getSchemaCatalog().services as unknown[]),
        commands: this.listAll().map((c) => c.spec),
      }
    }

    if (!query || query.trim() === '') {
      return this.getSchemaCatalog()
    }

    const trimmed = query.trim()

    // Direct lookup by dot-notation command_id (e.g., "env.diff", "ops.ticket.create", "base.version")
    const exactById = this.byId.get(trimmed)
    if (exactById) {
      return {
        schema_version: 1,
        level: 'command',
        compact: Boolean(opts?.compact),
        command: opts?.compact ? compactSpec(exactById.spec) : exactById.spec,
      }
    }

    const rawTokens = trimmed.split(/\s+/)
    const tokens =
      rawTokens.length === 1 && rawTokens[0].includes('.')
        ? rawTokens[0].split('.').filter(Boolean)
        : rawTokens

    // Exact command match -> Level 4 (single command spec)
    const exact = this.byPathKey.get(tokens.join(' '))
    if (exact && (tokens.length >= 2 || (tokens.length === 1 && !this.serviceOwners.has(tokens[0])))) {
      return {
        schema_version: 1,
        level: 'command',
        compact: Boolean(opts?.compact),
        command: opts?.compact ? compactSpec(exact.spec) : exact.spec,
      }
    }

    // Level 2: single token matching a service name
    if (tokens.length === 1) {
      const serviceName = tokens[0]
      const cmds = this.listAll().filter((c) => c.service === serviceName)
      if (cmds.length === 0) {
        // Also check exact single-token command like `whoami`
        if (exact) {
          return {
            schema_version: 1,
            level: 'command',
            compact: Boolean(opts?.compact),
            command: opts?.compact ? compactSpec(exact.spec) : exact.spec,
          }
        }
        throw new CliExecutionError({
          code: 'SCHEMA_NOT_FOUND',
          category: 'args',
          reason: `Unknown service or command "${query}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run `aisaaskit schema --json` to list available services.',
        })
      }

      const groupMap = new Map<string, RegisteredCommand[]>()
      for (const c of cmds) {
        const groupKey =
          c.spec.path.length >= 3
            ? c.spec.path[1]
            : c.spec.path.length === 2
              ? c.spec.path[1]
              : c.spec.path[0]
        const list = groupMap.get(groupKey) ?? []
        list.push(c)
        groupMap.set(groupKey, list)
      }

      const groups = Array.from(groupMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([group, list]) => ({
          group,
          path: list[0].spec.path.length >= 3 ? `${serviceName} ${group}` : list[0].spec.path.join(' '),
          is_resource_group: list.length > 1 || list[0].spec.path.length >= 3,
          commands: list.map((c) => ({
            id: c.spec.id,
            path: c.spec.path.join(' '),
            summary: c.spec.summary,
            auth: c.spec.auth ?? 'none',
            risk: c.spec.risk,
            effects: c.spec.effects,
          })),
        }))

      const meta = this.serviceOwners.get(serviceName)
      return {
        schema_version: 1,
        level: 'service',
        service: serviceName,
        owner: meta?.owner ?? 'builtin',
        summary: meta?.summary ?? '',
        groups,
      }
    }

    // Level 3: prefix match "<service> <resource>" (e.g., "qa finding", "app graph")
    const prefix = tokens.join(' ') + ' '
    const matching = this.listAll().filter((c) => (c.spec.path.join(' ') + ' ').startsWith(prefix))
    if (matching.length > 0) {
      return {
        schema_version: 1,
        level: 'resource',
        service: matching[0].service,
        resource: tokens.join(' '),
        commands: matching.map((c) => ({
          id: c.spec.id,
          path: c.spec.path.join(' '),
          summary: c.spec.summary,
          auth: c.spec.auth ?? 'none',
          risk: c.spec.risk,
          effects: c.spec.effects,
          confirmation: c.spec.confirmation,
          supports: c.spec.supports,
          examples: c.spec.examples,
        })),
      }
    }

    throw new CliExecutionError({
      code: 'SCHEMA_NOT_FOUND',
      category: 'args',
      reason: `No command or resource matched schema query "${query}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit schema --json` to browse available services.',
    })
  }
}

function deriveServiceFromPath(path: readonly string[]): string {
  const first = path[0]
  if (
    first === 'whoami' ||
    first === 'doctor' ||
    first === 'version' ||
    first === 'login' ||
    first === 'logout' ||
    first === 'config' ||
    first === 'update'
  ) {
    return 'base'
  }
  return first
}

function compactSpec(spec: CommandSpec): Record<string, unknown> {
  return {
    id: spec.id,
    path: spec.path,
    summary: spec.summary,
    auth: spec.auth ?? 'none',
    inputSchema: spec.inputSchema,
    effects: spec.effects,
    risk: spec.risk,
    confirmation: spec.confirmation,
    mayIncurCost: spec.mayIncurCost,
    supports: spec.supports,
    examples: spec.examples,
  }
}

function enforcePreDispatchAuthGate(
  spec: CommandSpec,
  ctx: CommandContext,
  explicitDirFlag = false,
): void {
  const authMode = spec.auth
  if (!authMode || authMode === 'none') return

  // Dry-run previews compute local payloads without mutating remote Console state.
  if (ctx.dryRun) return

  const rawEnv = ctx.env ?? getStringFlag(ctx.flags, 'env')
  const explicitTargetEnv: ConsoleTargetEnv | undefined =
    rawEnv === 'production' || rawEnv === 'sandbox' || rawEnv === 'local' ? rawEnv : undefined

  if (authMode === 'required') {
    // Respect explicit offline escape hatches
    if (
      getBooleanFlag(ctx.flags, 'local') ||
      explicitTargetEnv === 'local' ||
      (spec.id === 'growth.economics' && Boolean(getStringFlag(ctx.flags, 'file'))) ||
      (spec.id === 'project.link' && !getStringFlag(ctx.flags, 'scan')) ||
      (spec.id === 'project.logs' &&
        (Boolean(getStringFlag(ctx.flags, 'file')) ||
          (explicitDirFlag && !explicitTargetEnv))) ||
      (spec.id === 'ai.eval.harvest' &&
        !getBooleanFlag(ctx.flags, 'push') &&
        (Boolean(getStringFlag(ctx.flags, 'from-eval')) ||
          Boolean(getStringFlag(ctx.flags, 'session-file'))))
    ) {
      return
    }

    const conn = resolveConsoleConnection({
      targetEnv: explicitTargetEnv,
      flags: ctx.flags,
      cwd: ctx.cwd,
      processEnv: process.env,
      allowMissing: true,
    })

    if (!conn.baseUrl || !conn.token) {
      const missing: Array<'url' | 'token'> = []
      if (!conn.baseUrl) missing.push('url')
      if (!conn.token) missing.push('token')
      const extraHint =
        spec.id === 'project.list'
          ? 'Or pass `--local` to list local project directories without signing in.'
          : spec.id === 'project.logs'
            ? 'Or pass `--local` or `--file <logs.jsonl>` to inspect local logs offline.'
            : spec.id.startsWith('ops.ticket.')
              ? 'Or pass `--env local` to work with local tickets offline.'
              : undefined
      throw authRequiredError({
        env: conn.env,
        legacyCode: 'MISSING_CONSOLE_CREDENTIALS',
        missing,
        ...(extraHint ? { extraHint } : {}),
      })
    }
    return
  }

  if (authMode === 'optional') {
    const doctorRemote = spec.id === 'base.doctor' && getBooleanFlag(ctx.flags, 'remote')
    const explicitPush =
      (spec.id === 'ai.eval.run' && getBooleanFlag(ctx.flags, 'push')) ||
      (spec.id === 'project.upgrade' && getBooleanFlag(ctx.flags, 'report'))
    if (!doctorRemote && !explicitPush) return

    const conn = resolveConsoleConnection({
      targetEnv: explicitTargetEnv,
      flags: ctx.flags,
      cwd: ctx.cwd,
      processEnv: process.env,
      allowMissing: true,
    })

    if (doctorRemote) {
      if (!conn.baseUrl) {
        throw authRequiredError({
          env: conn.env,
          legacyCode: 'MISSING_CONSOLE_CREDENTIALS',
          missing: conn.token ? ['url'] : ['url', 'token'],
        })
      }
      return
    }

    if (!conn.baseUrl || !conn.token) {
      const missing: Array<'url' | 'token'> = []
      if (!conn.baseUrl) missing.push('url')
      if (!conn.token) missing.push('token')
      throw authRequiredError({
        env: conn.env,
        legacyCode: 'MISSING_CONSOLE_CREDENTIALS',
        missing,
      })
    }
  }
}

export function validateCommandSpec(spec: CommandSpec): void {
  if (!spec.id || typeof spec.id !== 'string' || !/^[a-z][a-z0-9._-]*$/.test(spec.id)) {
    throw new CliExecutionError({
      code: 'INVALID_COMMAND_SPEC',
      category: 'contract',
      reason: `Invalid CommandSpec.id "${String(spec.id)}".`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
  if (!Array.isArray(spec.path) || spec.path.length === 0 || spec.path.some((p) => !p || typeof p !== 'string')) {
    throw new CliExecutionError({
      code: 'INVALID_COMMAND_SPEC',
      category: 'contract',
      reason: `Invalid CommandSpec.path for "${spec.id}".`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
  if (!EffectSchema.safeParse(spec.effects?.local).success || !EffectSchema.safeParse(spec.effects?.remote).success) {
    throw new CliExecutionError({
      code: 'INVALID_COMMAND_SPEC',
      category: 'contract',
      reason: `Invalid CommandSpec.effects for "${spec.id}".`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
  if (!RiskLevelSchema.safeParse(spec.risk).success) {
    throw new CliExecutionError({
      code: 'INVALID_COMMAND_SPEC',
      category: 'contract',
      reason: `Invalid CommandSpec.risk for "${spec.id}".`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
  if (!ConfirmationModeSchema.safeParse(spec.confirmation).success) {
    throw new CliExecutionError({
      code: 'INVALID_COMMAND_SPEC',
      category: 'contract',
      reason: `Invalid CommandSpec.confirmation for "${spec.id}".`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
  if (
    spec.auth !== undefined &&
    spec.auth !== 'none' &&
    spec.auth !== 'optional' &&
    spec.auth !== 'required'
  ) {
    throw new CliExecutionError({
      code: 'INVALID_COMMAND_SPEC',
      category: 'contract',
      reason: `Invalid CommandSpec.auth "${String(spec.auth)}" for "${spec.id}".`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
  if (!OutputModeSchema.safeParse(spec.outputMode).success) {
    throw new CliExecutionError({
      code: 'INVALID_COMMAND_SPEC',
      category: 'contract',
      reason: `Invalid CommandSpec.outputMode for "${spec.id}".`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
}

function normalizeSchemaFlags(spec: CommandSpec, flags: Record<string, FlagValue>): void {
  const schema = spec.inputSchema as JsonSchema & {
    properties?: Record<string, unknown>
  }
  if (!schema || typeof schema !== 'object' || !schema.properties) return

  for (const propName of Object.keys(schema.properties)) {
    if (flags[propName] !== undefined) continue
    const kebab = propName.replace(/_/g, '-')
    const snake = propName.replace(/-/g, '_')
    if (kebab !== propName && flags[kebab] !== undefined) {
      flags[propName] = flags[kebab]
    } else if (snake !== propName && flags[snake] !== undefined) {
      flags[propName] = flags[snake]
    }
  }
}

const GLOBAL_META_FLAGS = new Set([
  'json',
  'format',
  'dry-run',
  'dry_run',
  'yes',
  'y',
  'quiet',
  'q',
  'verbose',
  'no-color',
  'no_color',
  'help',
  'h',
  'version',
  'v',
  'V',
  'plugins-dir',
  'plugins_dir',
  'allow-insecure-http',
  'allow_insecure_http',
  'url',
  'token',
  'app',
  'project',
  'dir',
  'env',
  'console-env',
  'console_env',
  'context',
  'workspace',
  'non-interactive',
  'non_interactive',
])

function levenshteinDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]!
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost)
      prev = tmp
    }
  }
  return dp[n]!
}

function collectUnknownFlagNotices(
  spec: CommandSpec,
  flags: Record<string, unknown>,
): string[] {
  const schemaProps = (spec.inputSchema as { properties?: Record<string, unknown> } | undefined)
    ?.properties
  if (!schemaProps) return []

  const known = new Set<string>(GLOBAL_META_FLAGS)
  const declaredKeys = Object.keys(schemaProps)
  for (const key of declaredKeys) {
    known.add(key)
    known.add(key.replace(/-/g, '_'))
    known.add(key.replace(/_/g, '-'))
  }

  const notices: string[] = []
  for (const rawFlag of Object.keys(flags)) {
    if (known.has(rawFlag)) continue
    let best: string | null = null
    let bestDist = Infinity
    for (const candidate of declaredKeys) {
      const dist = levenshteinDistance(rawFlag.toLowerCase(), candidate.toLowerCase())
      if (dist < bestDist) {
        bestDist = dist
        best = candidate
      }
    }
    const maxAllowed = Math.max(2, Math.floor(rawFlag.length / 2))
    const suggestion =
      best && bestDist <= maxAllowed ? ` Did you mean "--${best}"?` : ''
    const normalizedFlag = rawFlag.toLowerCase().replace(/_/g, '-')
    const contextualHint =
      spec.id === 'project.register' &&
      (normalizedFlag === 'journey' ||
        normalizedFlag === 'funnels' ||
        normalizedFlag === 'funnel' ||
        normalizedFlag === 'first-value' ||
        normalizedFlag === 'paid-outcome')
        ? ' Configure funnels/journey in `.aisaas/profile.yaml` (`funnels:` / `journey:`) or pass a manifest via `--file`.'
        : ''
    const cmdText = spec.path.join(' ')
    notices.push(
      `UNKNOWN_FLAG: Flag "--${rawFlag}" is not declared by "${cmdText}" and was ignored.${suggestion}${contextualHint} Inspect \`aisaaskit schema "${cmdText}" --compact --json\`.`,
    )
  }
  return notices
}

function validateInputFlags(
  spec: CommandSpec,
  flags: Record<string, FlagValue>,
  positionals: readonly string[] = [],
  resolvedEnv?: TargetEnv,
): void {
  const schema = spec.inputSchema as JsonSchema & {
    properties?: Record<
      string,
      {
        type?: string
        enum?: unknown[]
        minimum?: number
        maximum?: number
        default?: unknown
        description?: string
      }
    >
    required?: string[]
  }
  if (!schema || typeof schema !== 'object') return
  const props = schema.properties ?? {}

  // Enforce schema.required (allowing env resolved via default, positional arguments for non-env fields,
  // and command-specific rich error handlers such as deploy.push's MISSING_DEPLOY_PLAN hint)
  const CUSTOM_REQUIRED_KEYS: Record<string, Set<string>> = {
    'deploy.push': new Set(['plan']),
  }
  if (Array.isArray(schema.required)) {
    const customKeys = CUSTOM_REQUIRED_KEYS[spec.id]
    for (const reqKey of schema.required) {
      if (customKeys?.has(reqKey)) continue
      if (flags[reqKey] !== undefined) continue
      if (reqKey === 'env' && resolvedEnv !== undefined) continue
      const propDef = props[reqKey]
      if (propDef && propDef.default !== undefined) continue
      if (reqKey !== 'env' && positionals.length > 0) continue
      throw new CliExecutionError({
        code: reqKey === 'env' ? 'MISSING_REQUIRED_ENV' : 'MISSING_REQUIRED_FLAG',
        category: 'args',
        reason: `Command "${spec.path.join(' ')}" requires --${reqKey}.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: `Re-run with --${reqKey} <value> or inspect \`aisaaskit schema "${spec.path.join(' ')}" --json\`.`,
      })
    }
  }

  // Validate enum, boolean coercion, string/numeric scalar types, and bounds on provided flags
  for (const [propName, propDef] of Object.entries(props)) {
    const val = flags[propName]
    if (val === undefined) continue
    if (propDef.type === 'boolean') {
      if (typeof val === 'string') {
        const lowered = val.trim().toLowerCase()
        if (lowered === 'false' || lowered === '0') {
          flags[propName] = false
        } else if (lowered === 'true' || lowered === '1') {
          flags[propName] = true
        } else {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid boolean value "${val}" for --${propName}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }
      continue
    }

    if (propDef.type === 'string' && typeof val === 'boolean') {
      throw new CliExecutionError({
        code: 'INVALID_FLAG_VALUE',
        category: 'args',
        reason: `Flag --${propName} requires a string value.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    if (propDef.enum) {
      const items = Array.isArray(val) ? val : [val]
      for (const item of items) {
        if (typeof item !== 'string' || !propDef.enum.includes(item)) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid value "${typeof item === 'boolean' ? '' : String(item)}" for --${propName}. Expected one of: ${propDef.enum.join(', ')}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }
    }

    if (propDef.type === 'integer' || propDef.type === 'number') {
      if (typeof val === 'boolean') {
        throw new CliExecutionError({
          code: 'INVALID_FLAG_VALUE',
          category: 'args',
          reason: `Flag --${propName} requires a ${propDef.type} value.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const items = Array.isArray(val) ? val : [val]
      for (const item of items) {
        const trimmed = String(item).trim()
        const num = Number(trimmed)
        if (!trimmed || !Number.isFinite(num) || (propDef.type === 'integer' && !Number.isInteger(num))) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid ${propDef.type} value "${String(item)}" for --${propName}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        if (typeof propDef.minimum === 'number' && num < propDef.minimum) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Value ${num} for --${propName} must be >= ${propDef.minimum}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        if (typeof propDef.maximum === 'number' && num > propDef.maximum) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Value ${num} for --${propName} must be <= ${propDef.maximum}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }
    }
  }
}
