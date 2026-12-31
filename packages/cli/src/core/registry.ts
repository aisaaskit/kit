import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
} from '@aisaaskit/contracts'
import {
  getBooleanFlag,
  getStringFlag,
  normalizeBooleanToken,
  normalizeFlags,
  type FlagValue,
  type OutputFormat,
} from './argv.js'
import { authRequiredError } from './auth-required.js'
import { resolveConsoleConnection, type ConsoleTargetEnv } from './console-client.js'
import {
  BUILTIN_SERVICES,
  CLI_API_VERSION,
  CLI_VERSION,
  RESERVED_TOP_LEVEL_TOKENS,
} from './constants.js'
import { CliExecutionError, okResult, type CommandResult } from './envelope.js'
import { resolveTargetContext } from './app-links.js'
import { attemptAutoSelfUpdateAndRerun, type SelfUpdateSpawnFn } from './self-update.js'
import {
  CLI_POLICY_BYPASS_COMMANDS,
  SYNC_POLICY_REFRESH_TIMEOUT_MS,
  ensureFreshGlobalCliPolicy,
} from './update-notifier.js'

export { CLI_POLICY_BYPASS_COMMANDS }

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
  cliVersion?: string
  env?: TargetEnv
  project?: string
  app?: string
  projectDir?: string
  registry: CommandRegistry
  pluginStatuses: PluginStatusEntry[]
  stderr: (line: string) => void
  rawArgv?: readonly string[]
  entryFilePath?: string
  selfUpdateSpawnFn?: SelfUpdateSpawnFn
  policyFetchImpl?: typeof fetch
  policyRefreshTimeoutMs?: number
}

export type CommandHandler = (ctx: CommandContext) => Promise<CommandResult> | CommandResult

export interface RegisteredCommand {
  spec: CommandSpec
  service: string
  subNamespace?: string
  owner: string // 'builtin' or plugin_id
  handler: CommandHandler
}

export interface ServiceMetadata {
  service: string
  owner: string
  summary: string
}

export interface CliCapabilitySummary {
  cli_version: string
  cli_api: string
  cli_entry_path: string
  builtin_command_count: number
  plugin_command_count: number
  total_command_count: number
  capability_digest: string
}

export function resolveCliEntryPath(explicitEntryFilePath?: string): string {
  const rawCandidate =
    explicitEntryFilePath?.trim() ||
    (typeof process.argv[1] === 'string' && process.argv[1].trim().length > 0
      ? process.argv[1].trim()
      : fileURLToPath(import.meta.url))
  try {
    return realpathSync(rawCandidate)
  } catch {
    return resolve(rawCandidate)
  }
}

const SERVICE_SUMMARIES: Record<string, string> = {
  base: 'Lifecycle next-step guide, authentication, doctor self-audit, config, and CLI updates',
  schema: 'Progressive 4-level JSON contract discovery for AI agents',
  discover: 'Pre-build market discovery & LLM Wiki: brief, keywords, suggest, SERP, pain mining, spy, domain, and wiki',
  project: 'Project lifecycle, resources, deployment & QA: init, adopt, build, verify, db, env, graph, assets, deploy, and qa',
  growth: 'Portfolio audit, 8D diagnosis, funnels, economics, SEO/GEO, experiments, outreach, email, promotion, and mail',
  game: 'HTML5 & CN mini-game release, ad audits, channel policies, walkthrough, and packaging',
  ml: 'Vertical 3-5B dataset curation, rule parity, training, eval, quantization, and routing',
  console: 'Control Plane lifecycle, profiles, workspaces, SDK version policy, Vault credentials, collectors, and AI routing/eval',
  ops: 'Tickets, agent cluster, cron jobs, locks, logs, loops, inbox, memory, meta self-evolution, and patrol plugin',
  skill: 'Multi-agent skill listing, install, resolution, knowhow, sync, history, rollback, and publish',
  plugin: 'Official CLI plugin inspection and installation (game, ml, patrol)',
}

const NON_PLUGIN_SUBNAMESPACE_ROOTS = new Set<string>([
  'base',
  'schema',
  'skill',
  'plugin',
  'next',
  'login',
  'logout',
  'whoami',
  'doctor',
  'update',
  'config',
  'version',
])

const SCOPED_SUBNAMESPACE_RE = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/

export class CommandRegistry {
  private readonly byId = new Map<string, RegisteredCommand>()
  private readonly byPathKey = new Map<string, RegisteredCommand>()
  private readonly serviceOwners = new Map<string, ServiceMetadata>()
  private readonly subNamespaceOwners = new Map<string, ServiceMetadata>()

  hasSubNamespaceConflict(namespace: string, owner: string): string | undefined {
    const segments = namespace.split('.').filter(Boolean)
    const topLevel = segments[0]
    if (!topLevel || segments.length < 2) return 'builtin'

    if (owner !== 'builtin' && NON_PLUGIN_SUBNAMESPACE_ROOTS.has(topLevel)) {
      return 'builtin'
    }

    const existingSub = this.subNamespaceOwners.get(namespace)
    if (existingSub && existingSub.owner !== owner) {
      return existingSub.owner
    }

    for (const [existingNs, meta] of this.subNamespaceOwners.entries()) {
      if (meta.owner === owner) continue
      if (namespace.startsWith(`${existingNs}.`) || existingNs.startsWith(`${namespace}.`)) {
        return meta.owner
      }
    }

    const topMeta = this.serviceOwners.get(topLevel)
    if (topMeta && topMeta.owner !== 'builtin' && topMeta.owner !== owner) {
      return topMeta.owner
    }

    for (const cmd of this.byId.values()) {
      if (cmd.owner === owner) continue
      if (
        cmd.spec.path.length >= segments.length &&
        segments.every((seg, idx) => cmd.spec.path[idx] === seg)
      ) {
        return cmd.owner
      }
    }

    return undefined
  }

  registerService(service: string, owner: string, summary?: string): void {
    if (service.includes('.')) {
      if (!SCOPED_SUBNAMESPACE_RE.test(service)) {
        throw new CliExecutionError({
          code: 'INVALID_COMMAND_SPEC',
          category: 'contract',
          reason: `Invalid scoped sub-namespace "${service}".`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          hint: 'Use lowercase dot-separated segments such as "ops.patrol".',
        })
      }
      const conflictOwner = this.hasSubNamespaceConflict(service, owner)
      if (conflictOwner) {
        throw new CliExecutionError({
          code: 'SERVICE_OWNERSHIP_CONFLICT',
          category: 'contract',
          reason: `Sub-namespace "${service}" is already owned by "${conflictOwner}"; "${owner}" cannot claim it.`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          hint: 'Each CLI plugin must register a unique top-level domain or scoped sub-namespace.',
        })
      }
      const topLevel = service.split('.')[0]!
      if (!this.serviceOwners.has(topLevel)) {
        const isBuiltinTop = (BUILTIN_SERVICES as readonly string[]).includes(topLevel)
        this.serviceOwners.set(topLevel, {
          service: topLevel,
          owner: isBuiltinTop ? 'builtin' : owner,
          summary: SERVICE_SUMMARIES[topLevel] ?? `Service "${topLevel}"`,
        })
      }
      if (!this.subNamespaceOwners.has(service)) {
        this.subNamespaceOwners.set(service, {
          service,
          owner,
          summary: summary ?? `Sub-namespace "${service}"`,
        })
      }
      return
    }

    if (owner !== 'builtin' && RESERVED_TOP_LEVEL_TOKENS.has(service)) {
      throw new CliExecutionError({
        code: 'SERVICE_OWNERSHIP_CONFLICT',
        category: 'contract',
        reason: `Service "${service}" is reserved for builtin commands; "${owner}" cannot claim it.`,
        exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        hint: 'Claim a unique top-level domain or a scoped sub-namespace such as "ops.<name>".',
      })
    }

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
    if (service.includes('.')) {
      return this.subNamespaceOwners.get(service)?.owner
    }
    return this.serviceOwners.get(service)?.owner
  }

  getSubNamespaceOwner(namespace: string): string | undefined {
    return this.subNamespaceOwners.get(namespace)?.owner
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
    const requestedService = opts?.service ?? deriveServiceFromPath(spec.path)
    const isScoped = requestedService.includes('.')
    const effectiveService = isScoped ? requestedService.split('.')[0]! : requestedService

    if (isScoped) {
      if (!SCOPED_SUBNAMESPACE_RE.test(requestedService)) {
        throw new CliExecutionError({
          code: 'INVALID_COMMAND_SPEC',
          category: 'contract',
          reason: `Invalid scoped sub-namespace "${requestedService}" for command "${spec.id}".`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        })
      }
      const segments = requestedService.split('.')
      const conflictOwner = this.hasSubNamespaceConflict(requestedService, owner)
      if (conflictOwner) {
        throw new CliExecutionError({
          code: 'SERVICE_OWNERSHIP_CONFLICT',
          category: 'contract',
          reason: `Command "${spec.id}" cannot register under sub-namespace "${requestedService}" owned by "${conflictOwner}".`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        })
      }
      const matchesPrefix =
        spec.path.length >= segments.length &&
        segments.every((seg, idx) => spec.path[idx] === seg)
      if (owner !== 'builtin' && !matchesPrefix) {
        throw new CliExecutionError({
          code: 'PLUGIN_NAMESPACE_ESCAPE',
          category: 'contract',
          reason: `Plugin "${owner}" command "${spec.id}" path "${spec.path.join(' ')}" escapes owned sub-namespace "${requestedService}".`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        })
      }
    } else {
      if (owner !== 'builtin' && RESERVED_TOP_LEVEL_TOKENS.has(requestedService)) {
        throw new CliExecutionError({
          code: 'SERVICE_OWNERSHIP_CONFLICT',
          category: 'contract',
          reason: `Command "${spec.id}" cannot claim reserved builtin service "${requestedService}".`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        })
      }
      // Enforce service ownership
      const existingOwner = this.serviceOwners.get(requestedService)
      if (existingOwner && existingOwner.owner !== owner) {
        throw new CliExecutionError({
          code: 'SERVICE_OWNERSHIP_CONFLICT',
          category: 'contract',
          reason: `Command "${spec.id}" cannot register under service "${requestedService}" owned by "${existingOwner.owner}".`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        })
      }

      // Plugin namespace rule: non-builtin commands MUST start with [service, ...]
      if (owner !== 'builtin' && spec.path[0] !== requestedService) {
        throw new CliExecutionError({
          code: 'PLUGIN_NAMESPACE_ESCAPE',
          category: 'contract',
          reason: `Plugin "${owner}" command "${spec.id}" path "${spec.path.join(' ')}" escapes owned service "${requestedService}".`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
        })
      }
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

    if (isScoped) {
      if (!this.subNamespaceOwners.has(requestedService)) {
        this.registerService(requestedService, owner)
      }
    } else if (!this.serviceOwners.has(requestedService)) {
      this.registerService(requestedService, owner)
    }

    const normalizedSpec = normalizeRegisteredCommandSpec(spec)
    const entry: RegisteredCommand = {
      spec: normalizedSpec,
      service: effectiveService,
      ...(isScoped ? { subNamespace: requestedService } : {}),
      owner,
      handler,
    }
    this.byId.set(normalizedSpec.id, entry)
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
    for (let len = Math.min(positionals.length, 6); len >= 1; len--) {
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

    // Normalize once more for callers that bypass runCli (MCP, pipelines, tests).
    normalizeFlags(ctx.flags)
    if (getBooleanFlag(ctx.flags, 'dry-run')) ctx.dryRun = true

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

    // Resume support enforcement (mirrors --dry-run so unsupported --resume is never silently dropped)
    const specHasResumeProp = Boolean(
      (spec.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties?.resume,
    )
    if (ctx.flags.resume !== undefined && !spec.supports.resume && !specHasResumeProp) {
      throw new CliExecutionError({
        code: 'RESUME_UNSUPPORTED',
        category: 'args',
        reason: `Command "${spec.path.join(' ')}" does not support --resume.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Run without --resume or inspect the command contract with `aisaaskit schema`.',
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
    let envDefaultNotice: string | undefined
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
      // Deletes, outbound sends, publishes, and commands without a safe default never fall into production implicitly.
      const defaultsToProduction =
        specEnvProp?.default === 'production' || specEnvProp?.default === 'prod'
      if (requiresExplicitEnvFlag(spec)) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: `Remote write/destructive command "${spec.path.join(' ')}" requires explicit --env <local|sandbox|production>.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Re-run with --env sandbox to try it safely, or --env production to target production on purpose.',
        })
      }
      if (typeof specEnvProp?.default === 'string') {
        const parsedDefault = TargetEnvSchema.safeParse(specEnvProp.default)
        if (parsedDefault.success) {
          parsedEnv = parsedDefault.data
          ctx.env = parsedEnv
          const isReadOnlyWithoutApply =
            spec.id === 'ops.inbox.triage' && !getBooleanFlag(ctx.flags, 'apply')
          if (defaultsToProduction && !isReadOnlyWithoutApply) {
            envDefaultNotice = `ENV_DEFAULTED: "${spec.path.join(' ')}" targeted production because --env was omitted. Pass --env explicitly to make the target intentional.`
          }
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
      'ops.cron.list',
      'ops.lock.list',
      'discover.wiki.topic.list',
      'discover.wiki.topic.update',
      'discover.wiki.topic.promote',
      'ops.patrol.daemon',
      'ops.patrol.status',
      'ops.patrol.loops',
      'ops.patrol.agent.locks',
      'ops.patrol.evolve.list',
      'ops.patrol.eval.run',
      'ops.patrol.eval.compare',
      'ops.patrol.eval.report',
      'ops.patrol.evolve.propose',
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
      !(spec.id.startsWith('console.') && !spec.id.startsWith('console.ai.')) &&
      specProps &&
      'dir' in specProps &&
      (ctx.flags.project !== undefined || target.appExplicitOrMatched)
    ) {
      ctx.flags.dir = target.projectDir
    }

    // Validate input schema flags (required fields + scalar enum/number/string validation)
    validateInputFlags(spec, ctx.flags, ctx.positionals, ctx.env)
    const unknownFlagNotices = collectUnknownFlagNotices(spec, ctx.flags)
    const mutates =
      spec.effects.local === 'write' ||
      spec.effects.local === 'destructive' ||
      spec.effects.remote === 'write' ||
      spec.effects.remote === 'destructive'
    if (mutates && unknownFlagNotices.length > 0) {
      throw new CliExecutionError({
        code: 'UNKNOWN_FLAG',
        category: 'args',
        reason: `Refusing to run write command "${spec.path.join(' ')}" with undeclared flags. ${unknownFlagNotices.map((n) => n.replace(/^UNKNOWN_FLAG: /, '').replace(' and was ignored.', '.')).join(' ')}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: `Inspect \`aisaaskit schema "${spec.path.join(' ')}" --compact --json\` for supported flags.`,
      })
    }
    // Global CLI dual-line version policy gate (min_required / blocked_versions hard block; recommended soft notice)
    const isBypassCommand = CLI_POLICY_BYPASS_COMMANDS.has(spec.id)
    const enforcePolicy =
      !isBypassCommand &&
      process.env.AISAAS_NO_UPDATE_CHECK !== '1' &&
      ((process.env.VITEST !== 'true' && process.env.NODE_ENV !== 'test') ||
        process.env.AISAAS_ENFORCE_CLI_POLICY === '1')
    const cliPolicyEval = enforcePolicy
      ? (
          await ensureFreshGlobalCliPolicy({
            env: process.env,
            fetchImpl: ctx.policyFetchImpl,
            timeoutMs: ctx.policyRefreshTimeoutMs ?? SYNC_POLICY_REFRESH_TIMEOUT_MS,
            commandAuth: spec.auth ?? 'none',
            remoteEffect: spec.effects.remote,
            flags: ctx.flags,
            cwd: ctx.cwd,
            targetEnv: ctx.env,
          })
        ).evaluation
      : null
    if (cliPolicyEval && cliPolicyEval.status === 'blocked_min_required') {
      const autoOutcome = attemptAutoSelfUpdateAndRerun({
        rawArgv: ctx.rawArgv ?? spec.path,
        cwd: ctx.cwd,
        env: process.env,
        entryFilePath: ctx.entryFilePath,
        commandId: spec.id,
        reason: cliPolicyEval.reason ?? undefined,
        spawnFn: ctx.selfUpdateSpawnFn,
        stderr: ctx.stderr,
      })
      if (autoOutcome.attempted && autoOutcome.ok && autoOutcome.rerun_exit_code !== undefined) {
        const passthrough = okResult(spec.id, {
          auto_updated: true,
          rerun_exit_code: autoOutcome.rerun_exit_code,
          update_result: autoOutcome.update_result,
        })
        return {
          ...passthrough,
          exitCode: autoOutcome.rerun_exit_code,
          suppressStdout: true,
        }
      }
      throw new CliExecutionError({
        code: 'CLI_VERSION_BLOCKED',
        category: 'gate',
        reason: autoOutcome.attempted
          ? `${cliPolicyEval.reason ?? `CLI v${CLI_VERSION} is blocked by policy.`} Auto-upgrade failed: ${autoOutcome.error ?? 'unknown error'}`
          : (cliPolicyEval.reason ?? `CLI v${CLI_VERSION} is blocked by policy.`),
        exitCode: EXIT_CODES.GATE_FAILED,
        hint: autoOutcome.attempted
          ? autoOutcome.manual_hint
          : 'Upgrade immediately with `aisaaskit update --apply` or `npm i -g aisaaskit@latest`.',
        details: {
          current_version: cliPolicyEval.current_version,
          latest: cliPolicyEval.latest,
          recommended: cliPolicyEval.recommended,
          min_required: cliPolicyEval.min_required,
          blocked_versions: cliPolicyEval.blocked_versions,
          source: cliPolicyEval.source,
          ...(autoOutcome.exempt_reason ? { auto_update_exempt: autoOutcome.exempt_reason } : {}),
        },
      })
    }

    // Centralized dws-style pre-dispatch AISaaS Console auth gate
    if (
      command.owner !== 'builtin' &&
      spec.auth === undefined &&
      !ctx.dryRun &&
      (spec.effects.remote === 'write' ||
        spec.effects.remote === 'destructive' ||
        spec.mayIncurCost)
    ) {
      throw new CliExecutionError({
        code: 'PLUGIN_AUTH_UNDECLARED',
        category: 'policy',
        reason: `External plugin command "${spec.id}" performs remote writes or may incur cost without declaring an explicit "auth" policy in commands.json.`,
        exitCode: EXIT_CODES.FORBIDDEN,
        hint: 'Add `"auth": "none" | "optional" | "required"` to the command spec in commands.json, or run with --dry-run to inspect safely.',
      })
    }
    enforcePreDispatchAuthGate(spec, ctx, hadExplicitDir)

    // Enforce confirmation gates for built-in commands (respecting custom approval handlers)
    const CUSTOM_CONFIRMATION_COMMANDS = new Set([
      'project.deploy.push',
      'project.deploy.ship',
      'project.db.seed',
    ])
    if (
      command.owner === 'builtin' &&
      !CUSTOM_CONFIRMATION_COMMANDS.has(spec.id) &&
      !ctx.dryRun &&
      !ctx.yes
    ) {
      const effectiveEnv = (ctx.env ?? getStringFlag(ctx.flags, 'env') ?? '').trim().toLowerCase()
      if (
        spec.confirmation === 'required' ||
        (spec.confirmation === 'production' &&
          (effectiveEnv === 'production' || effectiveEnv === 'all'))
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
    decorateMachineFields(result, spec, ctx, target.projectDir, mutates)
    for (const notice of envDefaultNotice ? [envDefaultNotice, ...unknownFlagNotices] : unknownFlagNotices) {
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

  // --- Capability fingerprint & 4-level progressive schema discovery ---

  getCapabilitySummary(entryFilePath?: string): CliCapabilitySummary {
    const all = this.listAll()
    let builtinCount = 0
    let pluginCount = 0
    const hash = createHash('sha256')
    hash.update(`cli_version=${CLI_VERSION}\ncli_api=${CLI_API_VERSION}\n`)
    for (const cmd of all) {
      if (cmd.owner === 'builtin') builtinCount++
      else pluginCount++
      hash.update(`${cmd.owner}|${cmd.spec.id}|${cmd.spec.path.join(' ')}\n`)
    }
    return {
      cli_version: CLI_VERSION,
      cli_api: CLI_API_VERSION,
      cli_entry_path: resolveCliEntryPath(entryFilePath),
      builtin_command_count: builtinCount,
      plugin_command_count: pluginCount,
      total_command_count: all.length,
      capability_digest: hash.digest('hex'),
    }
  }

  getSchemaCatalog(opts?: { entryFilePath?: string }): Record<string, unknown> {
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
        const groupCounts: Record<string, number> = {}
        for (const c of cmds) {
          const groupKey = c.spec.path.length >= 2 ? c.spec.path[1] : c.spec.path[0]
          groupCounts[groupKey] = (groupCounts[groupKey] ?? 0) + 1
        }
        return {
          service,
          owner: meta?.owner ?? 'builtin',
          summary: meta?.summary ?? '',
          command_count: cmds.length,
          groups: Object.keys(groupCounts).sort(),
          group_counts: groupCounts,
        }
      })

    const capability = this.getCapabilitySummary(opts?.entryFilePath)
    return {
      schema_version: 1,
      level: 'catalog',
      cli_version: capability.cli_version,
      cli_api: capability.cli_api,
      cli_entry_path: capability.cli_entry_path,
      builtin_command_count: capability.builtin_command_count,
      plugin_command_count: capability.plugin_command_count,
      total_command_count: capability.total_command_count,
      capability_digest: capability.capability_digest,
      services,
    }
  }

  getSchemaForQuery(
    query: string | undefined,
    opts?: { compact?: boolean; all?: boolean; entryFilePath?: string },
  ): Record<string, unknown> {
    if (opts?.all) {
      const catalog = this.getSchemaCatalog({ entryFilePath: opts.entryFilePath })
      return {
        schema_version: 1,
        level: 'all',
        cli_version: catalog.cli_version,
        cli_api: catalog.cli_api,
        cli_entry_path: catalog.cli_entry_path,
        builtin_command_count: catalog.builtin_command_count,
        plugin_command_count: catalog.plugin_command_count,
        total_command_count: catalog.total_command_count,
        capability_digest: catalog.capability_digest,
        exit_codes: EXIT_CODES,
        services: catalog.services as unknown[],
        commands: this.listAll().map((c) => c.spec),
      }
    }

    if (!query || query.trim() === '') {
      return this.getSchemaCatalog({ entryFilePath: opts?.entryFilePath })
    }

    const trimmed = query.trim()

    // Direct lookup by dot-notation command_id (e.g., "project.env.diff", "ops.ticket.create", "base.version")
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

    // Level 3: prefix match "<service> <resource>" (e.g., "project qa", "project graph")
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
    first === 'next' ||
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
    auth: spec.auth ?? 'unknown',
    auth_declared: spec.auth !== undefined,
    permissions: spec.permissions,
    inputSchema: spec.inputSchema,
    effects: spec.effects,
    risk: spec.risk,
    confirmation: spec.confirmation,
    mayIncurCost: spec.mayIncurCost,
    supports: spec.supports,
    result_fields: ['ok', 'status', 'verdict', 'can_proceed', 'target', 'execution'],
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
      (spec.id === 'console.ai.eval.harvest' &&
        !getBooleanFlag(ctx.flags, 'push') &&
        (Boolean(getStringFlag(ctx.flags, 'from-eval')) ||
          Boolean(getStringFlag(ctx.flags, 'session-file'))))
    ) {
      return
    }

    let authFlags = ctx.flags
    if (spec.id === 'growth.distribution.reconcile' || spec.id === 'discover.lead.add') {
      const explicitConsoleUrl = getStringFlag(ctx.flags, 'console-url')?.trim()
      const explicitContentUrl =
        getStringFlag(ctx.flags, 'live-url')?.trim() ||
        getStringFlag(ctx.flags, 'lead-url')?.trim()
      const hasUrlFlag = Boolean(getStringFlag(ctx.flags, 'url')?.trim())
      const hasTokenFlag = Boolean(getStringFlag(ctx.flags, 'token')?.trim())
      if (explicitConsoleUrl) {
        authFlags = { ...ctx.flags, url: explicitConsoleUrl }
      } else if (!explicitContentUrl && hasUrlFlag && !hasTokenFlag) {
        const copy = { ...ctx.flags }
        delete copy.url
        authFlags = copy
      }
    }

    const conn = resolveConsoleConnection({
      targetEnv: explicitTargetEnv,
      flags: authFlags,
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
      (spec.id === 'console.ai.eval.run' && getBooleanFlag(ctx.flags, 'push')) ||
      (spec.id === 'project.upgrade' && getBooleanFlag(ctx.flags, 'report'))
    const ticketRemote =
      (spec.id === 'ops.ticket.list' || spec.id === 'ops.ticket.show') &&
      explicitTargetEnv !== 'local' &&
      (explicitTargetEnv === 'sandbox' ||
        explicitTargetEnv === 'production' ||
        (spec.id === 'ops.ticket.list' && getBooleanFlag(ctx.flags, 'dispatchable')))
    if (!doctorRemote && !explicitPush && !ticketRemote) return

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
      const extraHint = ticketRemote
        ? 'Or pass `--env local` to work with local tickets offline.'
        : undefined
      throw authRequiredError({
        env: conn.env,
        legacyCode: 'MISSING_CONSOLE_CREDENTIALS',
        missing,
        ...(extraHint ? { extraHint } : {}),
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

// Remote writes whose spec defaults to production but that delete, send outbound
// messages or publish: these require an explicit --env (even with --dry-run).
// Other production-default Console writes keep their default and get an ENV_DEFAULTED notice.
export const EXPLICIT_ENV_COMMANDS = new Set([
  'console.collector.delete',
  'console.cred.delete',
  'growth.distribution.delete',
  'growth.email.campaign',
  'growth.outreach.followup',
  'growth.outreach.send',
  'growth.mail.send',
  'skill.publish',
  'skill.rollback',
  'console.workspace.invite',
])

/**
 * Single source of truth for whether omitting `--env` on a command fails with
 * `MISSING_REQUIRED_ENV`. Shared by `CommandRegistry.register()` (schema/help/MCP
 * metadata normalization) and `CommandRegistry.execute()` (runtime enforcement).
 */
export function requiresExplicitEnvFlag(spec: CommandSpec): boolean {
  const remoteWrite =
    spec.effects.remote === 'write' || spec.effects.remote === 'destructive'
  if (!remoteWrite) return false

  const envProp = (
    spec.inputSchema as { properties?: { env?: { enum?: unknown[]; default?: unknown } } } | undefined
  )?.properties?.env
  const defaultsToProduction =
    envProp?.default === 'production' || envProp?.default === 'prod'

  if (
    defaultsToProduction &&
    (spec.effects.remote === 'destructive' || EXPLICIT_ENV_COMMANDS.has(spec.id))
  ) {
    return true
  }

  const hasValidDefault =
    typeof envProp?.default === 'string' &&
    (TargetEnvSchema.safeParse(envProp.default).success ||
      (Array.isArray(envProp.enum) && envProp.enum.includes(envProp.default)))
  return !hasValidDefault
}

const MISLEADING_ENV_DEFAULT_RE =
  /\s*\((?:default|defaults)\s*(?::|to)\s*[^)]*production[^)]*\)/gi

function normalizeRegisteredCommandSpec(spec: CommandSpec): CommandSpec {
  if (!requiresExplicitEnvFlag(spec)) return spec

  const inputSchema = (
    spec.inputSchema && typeof spec.inputSchema === 'object'
      ? { ...spec.inputSchema }
      : { type: 'object', properties: {} }
  ) as JsonSchema & {
    properties?: Record<string, Record<string, unknown>>
    required?: string[]
  }

  const properties: Record<string, Record<string, unknown>> = {
    ...(inputSchema.properties ?? {}),
  }
  const existingEnv: Record<string, unknown> =
    properties.env && typeof properties.env === 'object'
      ? { ...properties.env }
      : { type: 'string', enum: ['local', 'sandbox', 'production'] }

  // Never advertise a production default when runtime rejects omitted --env.
  delete existingEnv.default

  const rawDesc = typeof existingEnv.description === 'string' ? existingEnv.description : ''
  const cleanedDesc = rawDesc
    .replace(MISLEADING_ENV_DEFAULT_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const requiredSuffix = 'required; pass --env explicitly'
  if (!cleanedDesc) {
    existingEnv.description = `Target environment (${requiredSuffix})`
  } else if (!/explicit|required/i.test(cleanedDesc)) {
    existingEnv.description = `${cleanedDesc} (${requiredSuffix})`
  } else {
    existingEnv.description = cleanedDesc
  }

  properties.env = existingEnv
  const existingRequired = Array.isArray(inputSchema.required) ? [...inputSchema.required] : []
  if (!existingRequired.includes('env')) {
    existingRequired.push('env')
  }

  return {
    ...spec,
    inputSchema: {
      ...inputSchema,
      properties,
      required: existingRequired,
    },
  }
}

const GLOBAL_META_FLAGS = new Set([
  'json',
  'brief',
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

function hasEntries(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0
}

/**
 * B01: derive target / execution / can_proceed once for every registry-dispatched command,
 * so JSON, human and MCP consumers share the same decision. Handlers may pre-set any field.
 */
function decorateMachineFields(
  result: CommandResult,
  spec: CommandSpec,
  ctx: CommandContext,
  projectDir: string | undefined,
  mutates: boolean,
): void {
  const env = result.envelope
  const data = (env.data && typeof env.data === 'object' ? env.data : {}) as Record<string, unknown>
  const remoteMayWrite = spec.effects.remote === 'write' || spec.effects.remote === 'destructive'
  if (env.target === undefined) {
    const project = getStringFlag(ctx.flags, 'project') ?? ctx.project
    env.target = {
      project_id: project ?? null,
      dir: projectDir ?? null,
      env: ctx.env ?? getStringFlag(ctx.flags, 'env') ?? null,
    }
  }
  if (env.execution === undefined) {
    const preview =
      ctx.dryRun ||
      data.dry_run === true ||
      data.preview_only === true ||
      data.simulated === true
    const localOnly =
      ctx.env === 'local' ||
      getBooleanFlag(ctx.flags, 'local') ||
      data.source === 'local_state'
    const inferredRemoteApplied =
      typeof data.remote_applied === 'boolean'
        ? data.remote_applied
        : data.deployed === true || data.remote_executed === true || data.pushed === true
          ? true
          : null
    env.execution = {
      mode: preview ? 'preview' : mutates ? 'apply' : 'read',
      remote_applied: preview || !remoteMayWrite || localOnly ? false : inferredRemoteApplied,
    }
  }
  if (env.can_proceed === undefined) {
    env.can_proceed =
      env.ok &&
      env.status === 'completed' &&
      env.verdict !== 'failed' &&
      env.verdict !== 'inconclusive' &&
      data.preview_only !== true &&
      data.authenticated !== false &&
      data.promotable !== false &&
      !hasEntries(data.blockers) &&
      !hasEntries(data.preview_blockers)
  }
  if (env.next_actions === undefined && Array.isArray(data.next_actions)) {
    env.next_actions = data.next_actions
  }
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
    'project.deploy.push': new Set(['plan']),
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
      const items = Array.isArray(val) ? val : [val]
      const resolved = items.map((item) => normalizeBooleanToken(propName, item))
      if (resolved.some((b) => b !== resolved[0])) {
        throw new CliExecutionError({
          code: 'DUPLICATE_FLAG_CONFLICT',
          category: 'args',
          reason: `Flag --${propName} was passed multiple times with conflicting boolean values.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Pass --${propName} once.`,
        })
      }
      flags[propName] = resolved[0]!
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
          const rawDisplay = typeof item === 'boolean' ? '' : String(item)
          const hint =
            spec.id === 'ops.ticket.close' &&
            (propName === 'reason' || propName === 'resolution')
              ? `Use --reason fixed (or one of: ${propDef.enum.join(', ')}) and pass free-text explanations via --note <text>, e.g.: --reason fixed --note ${JSON.stringify(rawDisplay || 'details')}`
              : undefined
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid value "${rawDisplay}" for --${propName}. Expected one of: ${propDef.enum.join(', ')}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            ...(hint ? { hint } : {}),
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
