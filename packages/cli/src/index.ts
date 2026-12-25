import { EXIT_CODES, type ExitCode } from '@aisaaskit/core/contracts'
import {
  getArrayFlag,
  getBooleanFlag,
  resolveOutputFormat,
  parseArgv,
} from './core/argv.js'
import { CLI_API_VERSION, CLI_VERSION } from './core/constants.js'
import {
  CliExecutionError,
  errorResult,
  okResult,
  type CommandResult,
} from './core/envelope.js'
import { formatHuman } from './core/format.js'
import { loadPluginsIntoRegistry } from './core/plugins.js'
import { recordCliExecutionTelemetry } from './core/telemetry.js'
import {
  CommandRegistry,
  type CommandContext,
  type PluginStatusEntry,
  type RegisteredCommand,
} from './core/registry.js'
import { registerAgentEvalService } from './services/agent-eval.js'
import { registerAgentRoutingService } from './services/agent-routing.js'
import { registerAppService } from './services/app.js'
import { registerBaseService } from './services/base.js'
import { registerClusterCommands } from './services/cluster.js'
import { registerContextService } from './services/context.js'
import { registerControlService } from './services/control.js'
import { registerDbService } from './services/db.js'
import { registerDeployService } from './services/deploy.js'
import { registerDiscoverService } from './services/discover.js'
import { registerEnvService } from './services/env.js'
import { registerEmailGrowthCommands } from './services/email-growth.js'
import { registerGrowthService } from './services/growth.js'
import { registerKeywordExpandCommands } from './services/keyword-expand.js'
import { registerOpenSeoRunCommands } from './services/openseo-run.js'
import { registerInboxService } from './services/inbox.js'
import { registerMailService } from './services/mail.js'
import { registerMcpService } from './services/mcp.js'
import { registerPromoteService } from './services/promote.js'
import { registerProjectAssetsCommands } from './services/project-assets.js'
import { registerQaService } from './services/qa.js'
import { registerQaBillingCommands } from './services/qa-billing.js'
import { registerOpsLogsCommands } from './services/ops-logs.js'
import { registerSandboxVerifyService } from './services/sandbox-verify.js'
import { registerSkillService } from './services/skill.js'
import { registerTicketService } from './services/ticket.js'
import { registerSdkPolicyCommands } from './services/version-policy.js'
import { registerWikiService } from './services/wiki.js'
import { registerWorkspaceService } from './services/workspace.js'

export interface CliRuntime {
  registry: CommandRegistry
  pluginStatuses: PluginStatusEntry[]
}

export function createCliRuntime(opts?: {
  cwd?: string
  pluginDirs?: string[]
}): CliRuntime {
  const cwd = opts?.cwd ?? process.cwd()
  const registry = new CommandRegistry()

  registerBaseService(registry)
  registerControlService(registry)
  registerContextService(registry)
  registerSdkPolicyCommands(registry)
  registerWorkspaceService(registry)
  registerDiscoverService(registry)
  registerWikiService(registry)
  registerAppService(registry)
  registerProjectAssetsCommands(registry)
  registerDbService(registry)
  registerEnvService(registry)
  registerDeployService(registry)
  registerAgentRoutingService(registry)
  registerAgentEvalService(registry)
  registerSandboxVerifyService(registry)
  registerQaService(registry)
  registerQaBillingCommands(registry)
  registerTicketService(registry)
  registerClusterCommands(registry)
  registerOpsLogsCommands(registry)
  registerInboxService(registry)
  registerGrowthService(registry)
  registerKeywordExpandCommands(registry)
  registerOpenSeoRunCommands(registry)
  registerEmailGrowthCommands(registry)
  registerPromoteService(registry)
  registerMailService(registry)
  registerSkillService(registry)
  registerMcpService(registry)

  const pluginStatuses = loadPluginsIntoRegistry(registry, cwd, opts?.pluginDirs ?? [])
  return { registry, pluginStatuses }
}

export interface RunCliOptions {
  cwd?: string
  pluginDirs?: string[]
  onStderr?: (line: string) => void
  disableTelemetry?: boolean
}

export interface RunCliOutput {
  exitCode: ExitCode
  stdout: string
  stderr: string
  result: CommandResult
}

export async function runCli(
  argv: readonly string[],
  opts?: RunCliOptions,
): Promise<RunCliOutput> {
  const cwd = opts?.cwd ?? process.cwd()
  const parsed = parseArgv(argv)
  const extraPluginDirs = [
    ...(opts?.pluginDirs ?? []),
    ...getArrayFlag(parsed.flags, 'plugins-dir'),
  ]

  const stderrLines: string[] = []
  const stderrFn = (line: string) => {
    stderrLines.push(line)
    opts?.onStderr?.(line)
  }

  const startedAt = Date.now()
  let format: 'human' | 'json' | 'jsonl' = getBooleanFlag(parsed.flags, 'json') ? 'json' : 'human'
  let registry: CommandRegistry | undefined
  let result: CommandResult
  let telemetryFlags = parsed.flags
  try {
    const runtime = createCliRuntime({
      cwd,
      pluginDirs: extraPluginDirs,
    })
    registry = runtime.registry
    const pluginStatuses = runtime.pluginStatuses

    const preDispatched =
      parsed.positionals.length > 0
        ? resolveDispatchedCommand(registry, parsed.positionals).command
        : undefined
    const preSpecProps = (
      preDispatched?.spec.inputSchema as { properties?: Record<string, unknown> } | undefined
    )?.properties
    format = resolveOutputFormat(parsed.flags, {
      commandDeclaresFormatFlag: Boolean(preSpecProps && 'format' in preSpecProps),
    })

    // Surface non-blocking rejected plugin warnings to stderr (built-ins stay working!)
    for (const p of pluginStatuses) {
      if (p.status === 'rejected') {
        stderrFn(`[plugin-rejected] ${p.plugin_id} (${p.service}): ${p.rejection_reason}`)
      }
    }

    // Top-level `--help` or empty invocation
    if (parsed.positionals.length === 0) {
      if (getBooleanFlag(parsed.flags, 'version')) {
        const versionCmd = registry.getById('base.version')!
        result = await registry.execute(
          versionCmd,
          makeCtx(cwd, [], parsed.flags, format, registry, pluginStatuses, stderrFn),
        )
      } else {
        result = okResult('cli.help', {
          cli_version: CLI_VERSION,
          cli_api: CLI_API_VERSION,
          usage: 'aisaaskit <domain> [resource] <command> [--project <id>] [--env <env>]',
          hint: 'Run `aisaaskit schema --json` for progressive command contract discovery.',
          catalog: registry.getSchemaCatalog(),
        })
      }
    } else {
      const {
        command,
        restPositionals,
        retiredV1,
        positionalToFlag,
        defaultFlags,
        notice: aliasNotice,
      } = resolveDispatchedCommand(
        registry,
        parsed.positionals,
      )
      if (retiredV1) {
        const suggestions = buildRetiredCommandSuggestions(
          registry,
          parsed.positionals,
          retiredV1.hint,
        )
        const didYouMean =
          suggestions.length > 0
            ? ` Did you mean: ${suggestions.map((s) => `\`aisaaskit ${s}\``).join(', ')}?`
            : ''
        throw new CliExecutionError({
          code: 'UNKNOWN_COMMAND',
          category: 'args',
          reason: `Unknown command "${retiredV1.matchedPath}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `${retiredV1.hint}${didYouMean}`,
          data: {
            attempted: retiredV1.matchedPath,
            suggestions,
          },
        })
      }
      if (!command) {
        const attempted = parsed.positionals.join(' ')
        try {
          const schemaData = registry.getSchemaForQuery(attempted)
          result = okResult('cli.help', schemaData)
        } catch {
          const suggestions = suggestClosestCommands(registry, parsed.positionals)
          const hint =
            suggestions.length > 0
              ? `Did you mean: ${suggestions.map((s) => `\`aisaaskit ${s}\``).join(', ')}? Run \`aisaaskit --help\` or \`aisaaskit schema\` to list available domains and commands.`
              : 'Run `aisaaskit --help` or `aisaaskit schema` to list available domains and commands.'
          throw new CliExecutionError({
            code: 'UNKNOWN_COMMAND',
            category: 'args',
            reason: `Unknown command "${attempted}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            hint,
            data: {
              attempted,
              suggestions,
            },
          })
        }
      } else {
        const effectiveFlags = { ...parsed.flags }
        if (defaultFlags) {
          for (const [flagKey, flagVal] of Object.entries(defaultFlags)) {
            if (effectiveFlags[flagKey] === undefined) {
              effectiveFlags[flagKey] = flagVal
            }
          }
        }
        telemetryFlags = effectiveFlags
        let effectivePositionals = restPositionals
        if (
          positionalToFlag &&
          effectivePositionals.length === 1 &&
          effectiveFlags[positionalToFlag] === undefined &&
          !effectivePositionals[0].startsWith('-')
        ) {
          effectiveFlags[positionalToFlag] = effectivePositionals[0]
          effectivePositionals = []
        }
        if (aliasNotice) {
          stderrFn(aliasNotice)
        }
        const ctx = makeCtx(
          cwd,
          effectivePositionals,
          effectiveFlags,
          format,
          registry,
          pluginStatuses,
          stderrFn,
        )
        result = await registry.execute(command, ctx)
        if (aliasNotice) {
          const existingNotices = Array.isArray(result.envelope.notices)
            ? result.envelope.notices
            : []
          if (!existingNotices.includes(aliasNotice)) {
            result = {
              ...result,
              envelope: {
                ...result.envelope,
                notices: [aliasNotice, ...existingNotices],
              },
            }
          }
        }
      }
    }
  } catch (err) {
    const commandId =
      (registry ? resolveDispatchedCommand(registry, parsed.positionals).command?.spec.id : undefined) ??
      'cli.dispatch'
    if (err instanceof CliExecutionError) {
      result = errorResult(commandId, err)
    } else {
      result = errorResult(
        commandId,
        new CliExecutionError({
          code: 'UNEXPECTED_ERROR',
          category: 'execution',
          reason: (err as Error)?.message ?? String(err),
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        }),
      )
    }
  }

  if (opts?.disableTelemetry !== true) {
    recordCliExecutionTelemetry({
      cwd,
      flags: telemetryFlags,
      result,
      durationMs: Date.now() - startedAt,
    })
  }

  let stdout = ''
  if (format === 'json') {
    stdout = JSON.stringify(result.envelope) + '\n'
  } else if (format === 'jsonl') {
    if (result.jsonlItems && result.jsonlItems.length > 0) {
      stdout = result.jsonlItems.map((item) => JSON.stringify(item)).join('\n') + '\n'
    } else {
      stdout = JSON.stringify(result.envelope) + '\n'
    }
  } else {
    stdout = formatHuman(result) + '\n'
  }

  return {
    exitCode: result.exitCode,
    stdout,
    stderr: stderrLines.length > 0 ? stderrLines.join('\n') + '\n' : '',
    result,
  }
}

const RETIRED_V1_COMMAND_HINTS: Record<string, string> = {
  'growth overview':
    'Retired. Use `aisaaskit growth diagnose --project <id> --env <env> --json` for a single project or `aisaaskit growth audit --env <env> --json` for portfolio overview.',
  'growth revenue':
    'Retired. Use `aisaaskit growth economics --project <id> --env <env> --json`.',
  'growth mcp':
    'Retired. Use `aisaaskit growth breakdown --project <id> --by mcp --env <env> --json`.',
  'growth opportunities':
    'Retired. Use `aisaaskit growth diagnose --project <id> --env <env> --json` (or `aisaaskit growth audit --env <env> --json`).',
  'growth seo performance':
    'Retired. Use `aisaaskit growth seo --project <id> --env <env> --json`.',
  'growth seo indexnow':
    'Retired. Use `aisaaskit growth indexnow --project <id> --urls <url1,url2> --env <env> --json`.',
  'obs loops': 'Retired. Use `aisaaskit patrol loops --summary --json`.',
  'obs logs':
    'Retired. Use `aisaaskit project logs --project <id> --env <env> --json` or `aisaaskit patrol loops --summary --json`.',
  'obs errors':
    'Retired. Use `aisaaskit project logs --project <id> --env <env> --json` or `aisaaskit patrol loops --summary --json`.',
  'obs costs':
    'Retired. Use `aisaaskit growth economics --project <id> --env <env> --json`.',
  'app init': 'Renamed in v0.3. Use `aisaaskit project init <name> --json`.',
  'app adopt': 'Renamed in v0.3. Use `aisaaskit project adopt --dir <path> --json`.',
  'app add': 'Renamed in v0.3. Use `aisaaskit project add <capability> --json`.',
  'app build': 'Renamed in v0.3. Use `aisaaskit project build --json`.',
  'app dev': 'Renamed in v0.3. Use `aisaaskit project dev`.',
  'app upgrade': 'Renamed in v0.3. Use `aisaaskit project upgrade --dry-run --json`.',
  'app list': 'Renamed in v0.3. Use `aisaaskit project list --json`.',
  'app link': 'Renamed in v0.3. Use `aisaaskit project link <id> --json`.',
  'app graph': 'Renamed in v0.3. Use `aisaaskit project graph export|query|diff|push --json`.',
  'ticket list': 'Renamed in v0.3. Use `aisaaskit ops ticket list --env <env> --json`.',
  'ticket create': 'Renamed in v0.3. Use `aisaaskit ops ticket create --project <id> --title <title> --env <env> --json`.',
  'ticket show': 'Renamed in v0.3. Use `aisaaskit ops ticket show <id> --env <env> --json`.',
  'ticket get': 'Renamed in v0.3. Use `aisaaskit ops ticket show <id> --env <env> --json` (alias: `ops ticket get <id>`).',
  'ticket claim': 'Renamed in v0.3. Use `aisaaskit ops ticket claim <id> --env <env> --json`.',
  'ticket handoff': 'Renamed in v0.3. Use `aisaaskit ops ticket handoff <id> --env <env> --json`.',
  'ticket comment': 'Renamed in v0.3. Use `aisaaskit ops ticket comment <id> --body <text> --env <env> --json`.',
  'ticket close': 'Renamed in v0.3. Use `aisaaskit ops ticket close <id> --env <env> --json`.',
  'ticket reopen': 'Renamed in v0.3. Use `aisaaskit ops ticket reopen <id> --env <env> --json`.',
  'sdk policy': 'Renamed in v0.3. Use `aisaaskit console policy show|set|sync --env production --json`.',
  'context list': 'Renamed in v0.3. Use `aisaaskit console profile list --json`.',
  'context use': 'Renamed in v0.3. Use `aisaaskit console profile use <name> --json`.',
}

function findRetiredV1Command(
  positionals: readonly string[],
): { matchedPath: string; hint: string } | null {
  for (let len = Math.min(positionals.length, 3); len >= 2; len--) {
    const key = positionals.slice(0, len).join(' ').toLowerCase()
    const hint = RETIRED_V1_COMMAND_HINTS[key]
    if (hint) {
      return { matchedPath: positionals.slice(0, len).join(' '), hint }
    }
  }
  return null
}

export interface SafeCommandAlias {
  from: readonly string[]
  to: readonly string[]
  positionalToFlag?: string
  defaultFlags?: Readonly<Record<string, string | boolean>>
  notice?: string
}

export const SAFE_COMMAND_ALIASES: readonly SafeCommandAlias[] = [
  { from: ['project', 'show'], to: ['project', 'inspect'], positionalToFlag: 'project' },
  { from: ['project', 'info'], to: ['project', 'inspect'], positionalToFlag: 'project' },
  { from: ['project', 'ls'], to: ['project', 'list'] },
  { from: ['workspace', 'ls'], to: ['workspace', 'list'] },
  { from: ['console', 'profile', 'ls'], to: ['console', 'profile', 'list'] },
  { from: ['ops', 'ticket', 'ls'], to: ['ops', 'ticket', 'list'] },
  { from: ['ops', 'ticket', 'get'], to: ['ops', 'ticket', 'show'] },
  { from: ['skill', 'ls'], to: ['skill', 'list'] },
  { from: ['env', 'ls'], to: ['env', 'list'] },
  { from: ['plugin', 'ls'], to: ['plugin', 'list'] },
  {
    from: ['app', 'verify'],
    to: ['project', 'verify'],
    notice:
      'Alias notice: `aisaaskit app verify` routes to `aisaaskit project verify`. Prefer `aisaaskit project verify` in new scripts.',
  },
  {
    from: ['qa', 'seo-audit'],
    to: ['qa', 'seo'],
    notice:
      'Alias notice: `aisaaskit qa seo-audit` routes to `aisaaskit qa seo`. Prefer `aisaaskit qa seo` in new scripts.',
  },
  {
    from: ['qa', 'sdk-audit'],
    to: ['doctor'],
    defaultFlags: { scope: 'contract' },
    notice:
      'Alias notice: `aisaaskit qa sdk-audit` routes to `aisaaskit doctor --scope contract`. Prefer `aisaaskit doctor --scope contract` in new scripts.',
  },
]

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length

  const prev = new Array<number>(b.length + 1)
  const curr = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    const ai = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j++) {
      const cost = ai === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]
  }
  return prev[b.length]
}

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 0
  return Math.max(0, 1 - levenshteinDistance(a, b) / maxLen)
}

export function suggestClosestCommands(
  registry: CommandRegistry,
  positionals: readonly string[],
  limit = 3,
): string[] {
  const attemptedTokens = positionals
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && !t.startsWith('-'))
  if (attemptedTokens.length === 0) return []

  const fullAttempted = attemptedTokens.join(' ')
  const scored: Array<{ path: string; score: number }> = []

  for (const cmd of registry.listAll()) {
    const cmdTokens = cmd.spec.path.map((t) => t.toLowerCase())
    const fullCandidate = cmdTokens.join(' ')
    const fullSim = tokenSimilarity(fullAttempted, fullCandidate)

    let candSum = 0
    for (const ct of cmdTokens) {
      let best = 0
      for (const at of attemptedTokens) {
        const sim = tokenSimilarity(at, ct)
        if (sim > best) best = sim
      }
      candSum += best
    }
    const candCoverage = candSum / cmdTokens.length

    let attemptSum = 0
    for (const at of attemptedTokens) {
      let best = 0
      for (const ct of cmdTokens) {
        const sim = tokenSimilarity(at, ct)
        if (sim > best) best = sim
      }
      attemptSum += best
    }
    const attemptCoverage = attemptSum / attemptedTokens.length

    const tokenScore = 0.55 * candCoverage + 0.45 * attemptCoverage
    let bonus = 0
    const firstSim = tokenSimilarity(attemptedTokens[0], cmdTokens[0])
    if (attemptedTokens[0] === cmdTokens[0]) {
      bonus += 0.25
    } else if (firstSim >= 0.65) {
      bonus += 0.15 * firstSim
    }
    if (
      fullAttempted.startsWith(fullCandidate + ' ') ||
      fullCandidate.startsWith(fullAttempted + ' ')
    ) {
      bonus += 0.2
    }

    const score = 0.35 * fullSim + 0.65 * tokenScore + bonus
    if (score >= 0.42) {
      scored.push({ path: cmd.spec.path.join(' '), score })
    }
  }

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return scored.slice(0, limit).map((s) => s.path)
}

function buildRetiredCommandSuggestions(
  registry: CommandRegistry,
  positionals: readonly string[],
  hint: string,
  limit = 3,
): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  const pushUnique = (path: string) => {
    if (!seen.has(path)) {
      seen.add(path)
      ordered.push(path)
    }
  }

  for (const match of hint.matchAll(/`aisaas(?:kit)?\s+([^`]+)`/g)) {
    const tokens = match[1]
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0 && !t.startsWith('-') && !t.startsWith('<'))
    if (tokens.length === 0) continue
    const matched = registry.matchCommand(tokens)
    if (matched.command) {
      pushUnique(matched.command.spec.path.join(' '))
    }
  }

  for (const fuzzy of suggestClosestCommands(registry, positionals, limit)) {
    pushUnique(fuzzy)
  }

  return ordered.slice(0, limit)
}

function findSafeAliasCommand(
  registry: CommandRegistry,
  positionals: readonly string[],
): {
  command: RegisteredCommand
  restPositionals: string[]
  positionalToFlag?: string
  defaultFlags?: Readonly<Record<string, string | boolean>>
  notice?: string
} | null {
  for (const alias of SAFE_COMMAND_ALIASES) {
    if (positionals.length < alias.from.length) continue
    let matches = true
    for (let i = 0; i < alias.from.length; i++) {
      if (positionals[i].toLowerCase() !== alias.from[i]) {
        matches = false
        break
      }
    }
    if (!matches) continue
    const target = registry.getByPath(alias.to)
    if (target) {
      return {
        command: target,
        restPositionals: positionals.slice(alias.from.length),
        positionalToFlag: alias.positionalToFlag,
        defaultFlags: alias.defaultFlags,
        notice: alias.notice,
      }
    }
  }
  return null
}

function resolveDispatchedCommand(
  registry: CommandRegistry,
  positionals: readonly string[],
): {
  command?: RegisteredCommand
  restPositionals: string[]
  retiredV1?: { matchedPath: string; hint: string }
  positionalToFlag?: string
  defaultFlags?: Readonly<Record<string, string | boolean>>
  notice?: string
} {
  const retired = findRetiredV1Command(positionals)
  if (retired) {
    return { command: undefined, restPositionals: [...positionals], retiredV1: retired }
  }
  const direct = registry.matchCommand(positionals)
  if (direct.command) {
    return direct
  }
  if (positionals[0] === 'base' && positionals.length >= 2) {
    const aliased = registry.matchCommand(positionals.slice(1))
    if (aliased.command && aliased.command.service === 'base') {
      return aliased
    }
  }
  const safeAlias = findSafeAliasCommand(registry, positionals)
  if (safeAlias) {
    return safeAlias
  }
  return direct
}

function makeCtx(
  cwd: string,
  positionals: string[],
  flags: Record<string, string | boolean | string[]>,
  format: 'human' | 'json' | 'jsonl',
  registry: CommandRegistry,
  pluginStatuses: PluginStatusEntry[],
  stderr: (line: string) => void,
): CommandContext {
  return {
    cwd,
    positionals,
    flags,
    format,
    dryRun: getBooleanFlag(flags, 'dry-run'),
    yes: getBooleanFlag(flags, 'yes'),
    nonInteractive: getBooleanFlag(flags, 'non-interactive'),
    registry,
    pluginStatuses,
    stderr,
  }
}

export { CommandRegistry } from './core/registry.js'
export { formatHuman } from './core/format.js'
export { CliExecutionError } from './core/envelope.js'
export { resolveConfigDir, resolveConfigFile, resolveHomeDir } from './core/paths.js'
export { writeFileAtomicSecure } from './core/atomic-fs.js'
export {
  ConsoleHttpError,
  consoleFetchJson,
  resolveConsoleConnection,
  resolveOptionalConsoleCredentials,
  type ConsoleConnection,
  type ConsoleFetchOptions,
  type ConsoleTargetEnv,
  type ResolveConsoleConnectionOptions,
} from './core/console-client.js'
export {
  applyContextProfileToEnv,
  assertSecureConsoleUrl,
  loadGlobalConfig,
  maskContextProfile,
  maskToken,
  removeContextProfile,
  resolveActiveWorkspaceId,
  resolveBootstrapContext,
  saveGlobalConfig,
  setActiveContext,
  setActiveContextWorkspace,
  upsertContextProfile,
  type AisaasContextProfile,
  type AisaasGlobalConfig,
  type BootstrapContextResolution,
  type ContextEntry,
  type MaskedContextProfile,
} from './core/context-store.js'
export { WORKSPACE_INVITE_ROLES, type WorkspaceInviteRole } from './services/workspace.js'
export {
  CONTROL_PLANE_ADAPTERS,
  patchControlWranglerJsonc,
  type ControlPlaneConfig,
  type ControlPlaneDeployAdapter,
  type ControlPlaneDeployPlan,
  type ControlPlaneDeployResult,
  type ControlPlaneStatusReport,
} from './services/control.js'
export { compileAppGraph, diffAppGraphs, queryAppGraph } from './services/graph.js'
export {
  AI_CRAWLER_AGENTS,
  auditProjectSeoGeo,
  auditHtmlDocument,
  auditFontDisplayInSources,
  extractVisibleFaqQuestionsFromHtml,
  inspectHtmlSeoGeo2026Signals,
  inspectLlmsTxtContent,
  inspectRobotsAiCrawlerPolicy,
  type AiCrawlerAgent,
  type FontFaceDisplayAuditResult,
  type HtmlSeoGeo2026Signals,
  type LlmsTxtAuditResult,
  type RobotsAiCrawlerPolicyResult,
} from './services/seo-audit.js'
export {
  buildSeoMatrixSiteRow,
  detectIndexNowKeyInDirs,
  executeIndexNowPush,
  fetchSitemapUrls,
  isBingQuotaExceeded,
  normalizeDomainHost,
  parseSitemapXmlUrls,
  probeLiveSiteSeoSignals,
  sanitizeBingErrorMessage,
  summarizeSeoMatrix,
  type IndexNowPushDeps,
  type IndexNowPushInput,
  type IndexNowPushResult,
  type LiveSeoProbeResult,
  type SeoMatrixProjectMeta,
  type SeoMatrixSiteRow,
} from './services/seo-growth-ops.js'
export { runEnvCheck } from './services/env.js'
export {
  runPlaywrightWalkthrough,
  sampleDynamicAuditPages,
  parseViewport,
  computeContrastRatio,
  evaluateEmptyHeroSubmitProbe,
  evaluateVisualLayoutSnapshot,
  evaluateZeroJsSnapshot,
  parseAuthCookieHeader,
  detectDeclaredProjectCapabilities,
  rotateWalkthroughScreenshots,
  selectPriorityWalkthroughScreenshots,
  executeYamlJourneySteps,
  discoverMachineAndVerificationEndpoints,
  checkMachineAndVerificationEndpoints,
  type DynamicRouteSampleGroup,
  type SampleDynamicPagesResult,
  type EmptyHeroSubmitProbeResult,
  type WalkthroughStructuredFinding,
  type VisualLayoutDomSnapshot,
  type VisualLayoutCheckFinding,
  type ContrastElementSnapshot,
  type ZeroJsDomSnapshot,
  type InteractiveElementRectSnapshot,
  type TextClipElementSnapshot,
  type ImageElementSnapshot,
  type YamlJourneyStepResult,
  type YamlJourneyExecutionResult,
  type MachineEndpointCheckResult,
} from './services/qa.js'
export {
  auditTrackingEventParity,
  type TrackingEventParityFinding,
  type TrackingEventParityReport,
} from './services/app.js'
export {
  addExtensionCapability,
  verifyExtensionArchiveRoot,
  type AddExtensionCapabilityOptions,
  type AddExtensionCapabilityResult,
  type ExtensionArchiveVerificationResult,
} from './services/capabilities.js'
export {
  MCP_PROTOCOL_VERSION,
  MCP_READONLY_TOOLS,
  buildCliArgvForMcpTool,
  buildMcpClientConfig,
  handleMcpRpcMessage,
  runMcpStdioServer,
} from './services/mcp.js'
export {
  CURATED_PROMOTE_DIRECTORY,
  analyzePromotionGap,
  buildTrackedUrl,
  computePromotionRoi,
  generatePromotionKit,
  resolvePromoteAppContext,
  runPromoteRadar,
  scoreAndDraftRadarOpportunity,
} from './services/promote.js'
export {
  classifyInboundEmail,
  triageInboundEmails,
  type ClassifiedInboundEmail,
  type InboundEmailInput,
  type InboxBucket,
  type InboxTriageReport,
} from './services/inbox.js'
export {
  MAIL_USER_AGENT,
  resolveGmailToken,
  gmailGetProfile,
  gmailListMessages,
  gmailReadMessage,
  gmailCreateDraft,
  gmailSendMessage,
  gmailModifyMessage,
  gmailGetThread,
} from './services/mail.js'
export {
  extractOutreachTargetsFromSeoPayload,
  generateOutreachEmail,
  renderLifecycleEmailTemplate,
} from './services/email-growth.js'
export {
  buildExpansionTicketFingerprint,
  buildExpansionQueries,
  checkKeywordTrademarks,
  classifyCandidateAgainstSite,
  clusterCandidates,
  detectKeywordIntent,
  executeKeywordExpand,
  enrichSitemapEntriesWithLocaleTitles,
  extractAutoSeeds,
  extractHtmlTitleAndH1,
  GROWTH_KEYWORD_EXPAND_SPEC,
  parseSitemapEntries,
  registerKeywordExpandCommands,
  resolveDefaultModifiers,
  selectBalancedCandidates,
  slugifyKeywordPath,
  type AlreadyCoveredItem,
  type DispatchResult,
  type ExpandExistingCluster,
  type KeywordCandidate,
  type KeywordClassification,
  type KeywordExpandDeps,
  type KeywordExpandInput,
  type KeywordExpandOutput,
  type KeywordIntent,
  type NewPageCluster,
  type SeedItem,
  type SitemapEntry,
  type TrackResult,
  type VolumeCheckResult,
} from './services/keyword-expand.js'
export {
  executeOpenSeoRun,
  GROWTH_OPENSEO_RUN_SPEC,
  registerOpenSeoRunCommands,
  type OpenSeoAiVisibilityCostPreview,
  type OpenSeoAiVisibilityRunResult,
  type OpenSeoRankRunResult,
  type OpenSeoRankTrackerCostPreview,
  type OpenSeoRunConfig,
  type OpenSeoRunDeps,
  type OpenSeoRunInput,
  type OpenSeoRunMode,
  type OpenSeoRunResult,
} from './services/openseo-run.js'
