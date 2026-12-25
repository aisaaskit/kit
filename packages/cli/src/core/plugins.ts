import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  EXIT_CODES,
  PluginManifestSchema,
  type CommandSpec,
  type PluginManifest,
} from '@aisaaskit/core/contracts'
import { CLI_API_VERSION, RESERVED_TOP_LEVEL_TOKENS } from './constants.js'
import { CliExecutionError, okResult } from './envelope.js'
import {
  CommandRegistry,
  validateCommandSpec,
  type PluginStatusEntry,
} from './registry.js'
import { parseYaml } from './yaml.js'

const SQLITE_WARNING_FILTER_INSTALLED = Symbol.for(
  '@aisaaskit/cli.sqliteExperimentalWarningFilterInstalled',
)
const DISABLE_EXPERIMENTAL_WARNING_FLAG = '--disable-warning=ExperimentalWarning'

export function isSqliteExperimentalWarning(
  warning: string | Error,
  typeOrOptions?: unknown,
): boolean {
  const message =
    typeof warning === 'string'
      ? warning
      : typeof warning?.message === 'string'
        ? warning.message
        : ''
  if (!/\bsqlite\b/i.test(message)) return false

  let warningType = ''
  if (typeof warning === 'object' && warning !== null && typeof warning.name === 'string') {
    warningType = warning.name
  }
  if (typeof typeOrOptions === 'string' && typeOrOptions.length > 0) {
    warningType = typeOrOptions
  } else if (
    typeof typeOrOptions === 'object' &&
    typeOrOptions !== null &&
    typeof (typeOrOptions as { type?: unknown }).type === 'string'
  ) {
    warningType = (typeOrOptions as { type: string }).type
  }
  return warningType === 'ExperimentalWarning'
}

export function installSqliteExperimentalWarningFilter(): void {
  const proc = process as NodeJS.Process & { [SQLITE_WARNING_FILTER_INSTALLED]?: boolean }
  if (proc[SQLITE_WARNING_FILTER_INSTALLED]) return
  proc[SQLITE_WARNING_FILTER_INSTALLED] = true

  const originalEmitWarning = process.emitWarning.bind(process)
  const wrappedEmitWarning: typeof process.emitWarning = (
    warning: string | Error,
    ...args: unknown[]
  ) => {
    if (isSqliteExperimentalWarning(warning, args[0])) {
      return
    }
    return (originalEmitWarning as (...callArgs: unknown[]) => void)(warning, ...args)
  }
  process.emitWarning = wrappedEmitWarning
}

export function buildPluginChildNodeOptions(
  existingNodeOptions = process.env.NODE_OPTIONS,
): string {
  const current = (existingNodeOptions ?? '').trim()
  if (
    /(?:^|\s)--disable-warning=(?:ExperimentalWarning|['"]?ExperimentalWarning['"]?)(?:\s|$)/.test(
      current,
    ) ||
    /(?:^|\s)--no-warnings(?:\s|$|=)/.test(current)
  ) {
    return current
  }
  return current
    ? `${current} ${DISABLE_EXPERIMENTAL_WARNING_FLAG}`
    : DISABLE_EXPERIMENTAL_WARNING_FLAG
}

export interface DiscoveredPlugin {
  dir: string
  manifestPath: string
  source: string
  rootDir?: string
}

type SemverTuple = [number, number, number]

function parseSemverTuple(version: string): SemverTuple | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

export function isCliApiCompatible(range: string, currentVersion = CLI_API_VERSION): boolean {
  const cur = parseSemverTuple(currentVersion)
  if (!cur) return false
  const [curMajor, curMinor, curPatch] = cur
  const trimmed = range.trim()
  if (trimmed === '*') return true

  const exact = parseSemverTuple(trimmed)
  if (exact) {
    return compareSemver(cur, exact) === 0
  }

  const caretMatch = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(trimmed)
  if (caretMatch) {
    const target: SemverTuple = [Number(caretMatch[1]), Number(caretMatch[2]), Number(caretMatch[3])]
    if (compareSemver(cur, target) < 0) return false
    if (target[0] > 0) return curMajor === target[0]
    if (target[1] > 0) return curMajor === 0 && curMinor === target[1]
    return curMajor === 0 && curMinor === 0 && curPatch === target[2]
  }

  const tildeMatch = /^~(\d+)\.(\d+)\.(\d+)$/.exec(trimmed)
  if (tildeMatch) {
    const target: SemverTuple = [Number(tildeMatch[1]), Number(tildeMatch[2]), Number(tildeMatch[3])]
    return curMajor === target[0] && curMinor === target[1] && curPatch >= target[2]
  }

  const minorXMatch = /^(\d+)\.(\d+)\.(x|\*)$/i.exec(trimmed)
  if (minorXMatch) {
    return curMajor === Number(minorXMatch[1]) && curMinor === Number(minorXMatch[2])
  }

  const majorXMatch = /^(\d+)\.(x|\*)(\.(x|\*))?$/i.exec(trimmed)
  if (majorXMatch) {
    return curMajor === Number(majorXMatch[1])
  }

  const rangeMatch = /^(>=|>)\s*(\d+\.\d+\.\d+)\s*(<=|<)\s*(\d+\.\d+\.\d+)$/.exec(trimmed)
  if (rangeMatch) {
    const lowerOp = rangeMatch[1]
    const lower = parseSemverTuple(rangeMatch[2])
    const upperOp = rangeMatch[3]
    const upper = parseSemverTuple(rangeMatch[4])
    if (!lower || !upper) return false
    const lowerCmp = compareSemver(cur, lower)
    const upperCmp = compareSemver(cur, upper)
    const lowerOk = lowerOp === '>=' ? lowerCmp >= 0 : lowerCmp > 0
    const upperOk = upperOp === '<=' ? upperCmp <= 0 : upperCmp < 0
    return lowerOk && upperOk
  }

  return false
}

function resolveRealPathOrAncestor(targetPath: string): string {
  if (existsSync(targetPath)) {
    return realpathSync(targetPath)
  }
  const missingSegments: string[] = []
  let current = resolve(targetPath)
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return resolve(targetPath)
    missingSegments.unshift(relative(parent, current))
    current = parent
  }
  return join(realpathSync(current), ...missingSegments)
}

function isPathWithinDir(baseDir: string, targetRelPath: string): { ok: boolean; resolved: string } {
  if (isAbsolute(targetRelPath)) {
    return { ok: false, resolved: targetRelPath }
  }
  const base = resolve(baseDir)
  const resolved = resolve(base, targetRelPath)
  const rel = relative(base, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, resolved }
  }
  try {
    const realBase = existsSync(base) ? realpathSync(base) : base
    const realTarget = resolveRealPathOrAncestor(resolved)
    const realRel = relative(realBase, realTarget)
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      return { ok: false, resolved: realTarget }
    }
    return { ok: true, resolved: realTarget }
  } catch {
    return { ok: false, resolved }
  }
}

function findManifestFilesInDir(dir: string): string[] {
  const found: string[] = []
  for (const fixed of ['manifest.yaml', 'manifest.json', 'plugin.json']) {
    const p = resolve(dir, fixed)
    if (existsSync(p)) found.push(p)
  }
  if (found.length > 0) return found
  try {
    for (const entry of readdirSync(dir)) {
      if (/^plugin-[a-z0-9-]+\.json$/i.test(entry)) {
        found.push(resolve(dir, entry))
      }
    }
  } catch {
    // ignore unreadable dirs
  }
  return found.sort()
}

export function discoverPluginDirs(cwd: string, extraDirs: string[] = []): DiscoveredPlugin[] {
  const roots: Array<{ rootDir: string; candidates: Array<{ dir: string; source: string }> }> = []

  const envDirs = process.env.AISAAS_PLUGINS_DIR
    ? process.env.AISAAS_PLUGINS_DIR.split(delimiter).filter(Boolean)
    : []

  const safeIsDir = (p: string): boolean => {
    try {
      return statSync(p).isDirectory()
    } catch {
      return false
    }
  }

  const safeReadDir = (p: string): string[] => {
    try {
      return readdirSync(p)
    } catch {
      return []
    }
  }

  for (const d of [...extraDirs, ...envDirs]) {
    const abs = resolve(cwd, d)
    if (!existsSync(abs)) continue
    const candidates: Array<{ dir: string; source: string }> = []
    if (findManifestFilesInDir(abs).length > 0) {
      candidates.push({ dir: abs, source: abs })
    } else if (safeIsDir(abs)) {
      for (const entry of safeReadDir(abs)) {
        const sub = resolve(abs, entry)
        if (safeIsDir(sub)) {
          candidates.push({ dir: sub, source: sub })
        }
      }
    }
    if (candidates.length > 0) {
      roots.push({ rootDir: abs, candidates })
    }
  }

  const localPluginsDir = resolve(cwd, '.aisaas', 'plugins')
  if (existsSync(localPluginsDir) && safeIsDir(localPluginsDir)) {
    const candidates: Array<{ dir: string; source: string }> = []
    for (const entry of safeReadDir(localPluginsDir)) {
      const sub = resolve(localPluginsDir, entry)
      if (safeIsDir(sub)) {
        candidates.push({ dir: sub, source: `.aisaas/plugins/${entry}` })
      }
    }
    if (candidates.length > 0) {
      roots.push({ rootDir: localPluginsDir, candidates })
    }
  }

  const seen = new Set<string>()
  const result: DiscoveredPlugin[] = []
  for (const root of roots) {
    const rootItems: DiscoveredPlugin[] = []
    for (const c of root.candidates) {
      for (const manifestPath of findManifestFilesInDir(c.dir)) {
        if (seen.has(manifestPath)) continue
        seen.add(manifestPath)
        rootItems.push({ dir: c.dir, manifestPath, source: c.source, rootDir: root.rootDir })
      }
    }
    rootItems.sort((a, b) => a.manifestPath.localeCompare(b.manifestPath))
    result.push(...rootItems)
  }
  return result
}

export function loadPluginsIntoRegistry(
  registry: CommandRegistry,
  cwd: string,
  extraPluginDirs: string[] = [],
): PluginStatusEntry[] {
  const discovered = discoverPluginDirs(cwd, extraPluginDirs)
  const statuses: PluginStatusEntry[] = []
  const loadedPluginRoots = new Map<string, string>()

  for (const item of discovered) {
    const status = validateAndLoadSinglePlugin(registry, item, loadedPluginRoots)
    if (status === null) continue
    statuses.push(status)
    if (status.status === 'loaded') {
      loadedPluginRoots.set(status.plugin_id, item.rootDir ?? item.dir)
    }
  }

  return statuses
}

function validateAndLoadSinglePlugin(
  registry: CommandRegistry,
  item: DiscoveredPlugin,
  loadedPluginRoots: Map<string, string>,
): PluginStatusEntry | null {
  let rawManifest: unknown
  try {
    const content = readFileSync(item.manifestPath, 'utf8')
    rawManifest = item.manifestPath.endsWith('.json') ? JSON.parse(content) : parseYaml(content)
  } catch (err) {
    return {
      plugin_id: `unknown(${item.source})`,
      version: '0.0.0',
      service: 'unknown',
      source: item.source,
      cli_api: 'unknown',
      status: 'rejected',
      compatible: false,
      rejection_reason: `Failed to parse plugin manifest: ${(err as Error).message}`,
      exit_code: EXIT_CODES.CONTRACT_CONFLICT,
      command_count: 0,
      requires: [],
    }
  }

  const parsed = PluginManifestSchema.safeParse(rawManifest)
  if (!parsed.success) {
    return {
      plugin_id: String((rawManifest as Record<string, unknown>)?.plugin_id ?? `unknown(${item.source})`),
      version: String((rawManifest as Record<string, unknown>)?.version ?? '0.0.0'),
      service: String((rawManifest as Record<string, unknown>)?.service ?? 'unknown'),
      source: item.source,
      cli_api: String((rawManifest as Record<string, unknown>)?.cli_api ?? 'unknown'),
      status: 'rejected',
      compatible: false,
      rejection_reason: `Invalid PluginManifest: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      exit_code: EXIT_CODES.CONTRACT_CONFLICT,
      command_count: 0,
      requires: [],
    }
  }

  const manifest: PluginManifest = parsed.data

  const reject = (reason: string, compatible = true): PluginStatusEntry => ({
    plugin_id: manifest.plugin_id,
    version: manifest.version,
    service: manifest.service,
    source: item.source,
    cli_api: manifest.cli_api,
    status: 'rejected',
    compatible,
    rejection_reason: reason,
    exit_code: EXIT_CODES.CONTRACT_CONFLICT,
    command_count: 0,
    requires: manifest.requires,
  })

  const existingRoot = loadedPluginRoots.get(manifest.plugin_id)
  if (existingRoot !== undefined) {
    const currentRoot = item.rootDir ?? item.dir
    if (existingRoot !== currentRoot) {
      return null
    }
    return reject(`Duplicate plugin_id "${manifest.plugin_id}".`)
  }

  // 1. CLI API semver compatibility
  if (!isCliApiCompatible(manifest.cli_api)) {
    return reject(
      `Incompatible cli_api "${manifest.cli_api}" (current CLI API is ${CLI_API_VERSION}).`,
      false,
    )
  }

  // 2. Service ownership & reserved built-in collision check (1 plugin = 1 top-level service)
  if (RESERVED_TOP_LEVEL_TOKENS.has(manifest.service) || registry.getServiceOwner(manifest.service)) {
    const owner = registry.getServiceOwner(manifest.service) ?? 'builtin'
    return reject(
      `Service collision: top-level service "${manifest.service}" is already owned by "${owner}".`,
    )
  }

  // 3. Prevent path escape for `commands` and `entry`
  const commandsCheck = isPathWithinDir(item.dir, manifest.commands)
  if (!commandsCheck.ok) {
    return reject(`Path escape detected in manifest.commands: "${manifest.commands}".`)
  }
  const entryCheck = isPathWithinDir(item.dir, manifest.entry)
  if (!entryCheck.ok) {
    return reject(`Path escape detected in manifest.entry: "${manifest.entry}".`)
  }

  if (!existsSync(commandsCheck.resolved)) {
    return reject(`Commands contract file not found: "${manifest.commands}".`)
  }

  // 4. Read & validate static commands.json (schema reads manifest only, never executes untrusted entry!)
  let commandSpecs: CommandSpec[]
  try {
    const parsedCmds = JSON.parse(readFileSync(commandsCheck.resolved, 'utf8'))
    const arr = Array.isArray(parsedCmds)
      ? parsedCmds
      : Array.isArray(parsedCmds?.commands)
        ? parsedCmds.commands
        : null
    if (!arr) {
      return reject('commands.json must be an array of CommandSpec or { commands: CommandSpec[] }.')
    }
    commandSpecs = arr as CommandSpec[]
  } catch (err) {
    return reject(`Failed to parse commands file "${manifest.commands}": ${(err as Error).message}`)
  }

  if (commandSpecs.length === 0) {
    return reject('Plugin must declare at least one command in commands.json.')
  }

  // 5. Atomic pre-validation of ALL commands before registering ANY
  const seenIds = new Set<string>()
  const seenPaths = new Set<string>()
  for (const spec of commandSpecs) {
    try {
      validateCommandSpec(spec)
    } catch (err) {
      return reject((err as Error).message)
    }

    // Strict namespace check: every command path MUST start with manifest.service
    if (spec.path[0] !== manifest.service) {
      return reject(
        `Namespace escape: command "${spec.id}" declares path "${spec.path.join(' ')}" outside owned service "${manifest.service}".`,
      )
    }
    if (seenIds.has(spec.id) || registry.hasCommandId(spec.id)) {
      return reject(`Command ID collision: "${spec.id}".`)
    }
    const pathKey = spec.path.join(' ')
    if (seenPaths.has(pathKey) || registry.hasPath(spec.path)) {
      return reject(`Command path collision: "${pathKey}".`)
    }
    seenIds.add(spec.id)
    seenPaths.add(pathKey)
  }

  // 6. Check self-cycle in requires
  for (const reqId of manifest.requires) {
    if (seenIds.has(reqId)) {
      return reject(`Dependency cycle: plugin "${manifest.plugin_id}" requires its own command "${reqId}".`)
    }
  }

  // 7. Register service and commands atomically
  registry.registerService(
    manifest.service,
    manifest.plugin_id,
    `Plugin service "${manifest.service}" (${manifest.plugin_id}@${manifest.version})`,
  )

  for (const spec of commandSpecs) {
    registry.register(
      spec,
      async (ctx) => {
        if (
          !ctx.dryRun &&
          !ctx.yes &&
          (spec.confirmation === 'required' ||
            (spec.confirmation === 'production' && ctx.env === 'production'))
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
        const liveEntryCheck = isPathWithinDir(item.dir, manifest.entry)
        if (!liveEntryCheck.ok) {
          throw new CliExecutionError({
            code: 'PLUGIN_PATH_ESCAPE',
            category: 'policy',
            reason: `Plugin "${manifest.plugin_id}" entry "${manifest.entry}" escapes plugin directory.`,
            exitCode: EXIT_CODES.FORBIDDEN,
          })
        }
        if (!existsSync(liveEntryCheck.resolved)) {
          throw new CliExecutionError({
            code: 'PLUGIN_ENTRY_MISSING',
            category: 'capability',
            reason: `Plugin "${manifest.plugin_id}" entry "${manifest.entry}" is not built or missing.`,
            exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
          })
        }
        installSqliteExperimentalWarningFilter()
        const prevNodeOptions = process.env.NODE_OPTIONS
        process.env.NODE_OPTIONS = buildPluginChildNodeOptions(prevNodeOptions)
        try {
          const mod = (await import(pathToFileURL(liveEntryCheck.resolved).href)) as {
            execute?: (id: string, ctx: unknown) => Promise<unknown>
            handlers?: Record<string, (ctx: unknown) => Promise<unknown>>
          }
        const unwrapPluginOut = (out: unknown) => {
          if (out && typeof out === 'object' && 'schema_version' in out && 'ok' in out) {
            const env = out as {
              ok: boolean
              data?: unknown
              jsonlItems?: unknown[]
              verdict?: 'passed' | 'failed' | 'inconclusive' | 'not_applicable'
              notices?: string[]
              error?: {
                code?: string
                category?: string
                reason?: string
                hint?: string
                retryable?: boolean
                exit_code?: number
              } | null
            }
            if (!env.ok) {
              throw new CliExecutionError({
                code: env.error?.code ?? 'PLUGIN_EXECUTION_FAILED',
                category: env.error?.category ?? 'plugin',
                reason: env.error?.reason ?? `Plugin command "${spec.id}" failed`,
                hint: env.error?.hint,
                retryable: env.error?.retryable ?? false,
                exitCode: (env.error?.exit_code ?? EXIT_CODES.EXECUTION_FAILED) as never,
                data: env.data ?? null,
                verdict: env.verdict,
              })
            }
            return okResult(spec.id, env.data ?? null, {
              verdict: env.verdict,
              notices: env.notices,
              jsonlItems: Array.isArray(env.jsonlItems) ? env.jsonlItems : undefined,
            })
          }
          if (out && typeof out === 'object' && !Array.isArray(out)) {
            const rec = out as Record<string, unknown>
            const reasons = Array.isArray(rec.reasons)
              ? rec.reasons.map(String).join('; ')
              : undefined
            if (rec.blocked === true || rec.rejected_by_protection_zone === true) {
              const isReadonly =
                rec.rejected_by_protection_zone === true || rec.decision === 'blocked_readonly'
              const isReplayGate =
                !isReadonly &&
                typeof reasons === 'string' &&
                reasons.toLowerCase().includes('not promotable')
              throw new CliExecutionError({
                code: isReadonly
                  ? 'PROTECTION_ZONE_BLOCKED'
                  : isReplayGate
                    ? 'REPLAY_GATE_FAILED'
                    : 'A4_APPROVAL_REQUIRED',
                category: isReadonly ? 'policy' : isReplayGate ? 'gate' : 'authorization',
                reason:
                  reasons ||
                  `Command "${spec.path.join(' ')}" was blocked by safety policy (${String(rec.decision ?? 'blocked')}).`,
                exitCode: isReadonly
                  ? EXIT_CODES.FORBIDDEN
                  : isReplayGate
                    ? EXIT_CODES.GATE_FAILED
                    : EXIT_CODES.AWAITING_AUTH,
                data: out,
                verdict: 'failed',
              })
            }
            if (rec.verdict === 'regressed' && rec.promotable === false) {
              throw new CliExecutionError({
                code: 'REGRESSION_GATE_FAILED',
                category: 'gate',
                reason:
                  reasons || `Regression detected by "${spec.path.join(' ')}" (promotable=false).`,
                exitCode: EXIT_CODES.GATE_FAILED,
                data: out,
                verdict: 'failed',
              })
            }
            if (typeof rec.error === 'string' && rec.error.endsWith('_not_found')) {
              throw new CliExecutionError({
                code: rec.error.toUpperCase(),
                category: 'args',
                reason: `${rec.error}${rec.agent_id ? `: ${String(rec.agent_id)}` : rec.run_id ? `: ${String(rec.run_id)}` : ''}`,
                exitCode: EXIT_CODES.INVALID_ARGS,
                data: out,
              })
            }
            if (
              rec.status === 'failed' &&
              typeof rec.exit_code === 'number' &&
              rec.exit_code > 0
            ) {
              const validCode = [1, 2, 3, 4, 5, 6, 7, 8, 9].includes(rec.exit_code)
                ? rec.exit_code
                : EXIT_CODES.EXECUTION_FAILED
              throw new CliExecutionError({
                code: 'PLUGIN_EXECUTION_FAILED',
                category: 'execution',
                reason:
                  typeof rec.error === 'string' && rec.error
                    ? rec.error
                    : `Plugin command "${spec.path.join(' ')}" exited with code ${rec.exit_code}.`,
                exitCode: validCode as never,
                data: out,
                verdict: 'failed',
              })
            }
            const jsonlItems = Array.isArray(rec.jsonl_items)
              ? (rec.jsonl_items as unknown[])
              : undefined
            if (jsonlItems) {
              const cleaned = { ...rec }
              delete cleaned.jsonl_items
              return okResult(spec.id, cleaned, { jsonlItems })
            }
          }
          return okResult(spec.id, out)
        }
        const mapPluginThrownError = (err: unknown): never => {
          if (err instanceof CliExecutionError) throw err
          const e = err as {
            code?: string
            name?: string
            message?: string
            status?: number
            exitCode?: number
            details?: unknown
          }
          const msg = e?.message ?? String(err)
          const rawCode = typeof e?.code === 'string' ? e.code : ''
          if (typeof e?.exitCode === 'number' && [1, 2, 3, 4, 5, 6, 7, 8, 9].includes(e.exitCode)) {
            throw new CliExecutionError({
              code: rawCode || 'PLUGIN_ERROR',
              category: 'plugin',
              reason: msg,
              exitCode: e.exitCode as never,
            })
          }
          if (rawCode === 'UNAUTHORIZED' || e?.status === 401) {
            throw new CliExecutionError({
              code: 'UNAUTHORIZED',
              category: 'authorization',
              reason: msg,
              exitCode: EXIT_CODES.AWAITING_AUTH,
            })
          }
          if (rawCode === 'FORBIDDEN' || e?.status === 403 || msg.startsWith('SECURITY_VIOLATION:')) {
            throw new CliExecutionError({
              code: rawCode || 'FORBIDDEN',
              category: 'policy',
              reason: msg,
              exitCode: EXIT_CODES.FORBIDDEN,
            })
          }
          if (rawCode === 'OFFLINE' || e?.name === 'TimeoutError' || e?.name === 'AbortError') {
            throw new CliExecutionError({
              code: rawCode || 'TIMEOUT',
              category: 'network',
              reason: msg,
              retryable: true,
              exitCode: EXIT_CODES.TIMEOUT,
            })
          }
          if (rawCode === 'CONFLICT' || e?.status === 409) {
            throw new CliExecutionError({
              code: 'CONFLICT',
              category: 'contract',
              reason: msg,
              exitCode: EXIT_CODES.CONTRACT_CONFLICT,
            })
          }
          if (
            e?.name === 'DagValidationError' ||
            ['CYCLE_DETECTED', 'OVERLAPPING_WRITE_SCOPE', 'MISSING_VERIFICATION_CRITERIA'].includes(
              rawCode,
            )
          ) {
            throw new CliExecutionError({
              code: rawCode || 'DAG_VALIDATION_FAILED',
              category: 'gate',
              reason: msg,
              exitCode: EXIT_CODES.GATE_FAILED,
              data: e?.details ?? null,
              verdict: 'failed',
            })
          }
          if (
            rawCode === 'INVALID_ARGS' ||
            rawCode === 'INVALID_CONFIG' ||
            /requires --|not found:|Unknown workflow|Invalid --|could not load baseline/i.test(msg)
          ) {
            throw new CliExecutionError({
              code: rawCode || 'INVALID_ARGS',
              category: 'args',
              reason: msg,
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
          throw err
        }
        // Coerce boolean/integer/number/array/object flags declared in plugin CommandSpec.inputSchema
        const pluginFlags: Record<string, unknown> = { ...ctx.flags }
        const props = (spec.inputSchema as { properties?: Record<string, { type?: string }> })?.properties
        if (props) {
          for (const [k, def] of Object.entries(props)) {
            const rawVal = pluginFlags[k]
            if (typeof rawVal !== 'string') continue
            if (def?.type === 'boolean') {
              const low = rawVal.trim().toLowerCase()
              if (low === 'false' || low === '0') pluginFlags[k] = false
              else if (low === 'true' || low === '1') pluginFlags[k] = true
            } else if (
              (def?.type === 'integer' || def?.type === 'number') &&
              rawVal.trim() !== '' &&
              Number.isFinite(Number(rawVal))
            ) {
              pluginFlags[k] = Number(rawVal)
            } else if (def?.type === 'array') {
              const trimmed = rawVal.trim()
              if (trimmed.startsWith('[')) {
                try {
                  const parsed = JSON.parse(trimmed)
                  if (Array.isArray(parsed)) pluginFlags[k] = parsed
                } catch {
                  pluginFlags[k] = trimmed.split(',').map((s) => s.trim()).filter(Boolean)
                }
              } else {
                pluginFlags[k] = trimmed ? trimmed.split(',').map((s) => s.trim()).filter(Boolean) : []
              }
            } else if (def?.type === 'object') {
              const trimmed = rawVal.trim()
              if (trimmed.startsWith('{')) {
                try {
                  const parsed = JSON.parse(trimmed)
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    pluginFlags[k] = parsed
                  }
                } catch {
                  // leave raw string for downstream validation
                }
              }
            }
          }
        }
        const pluginCtx = { ...ctx, flags: pluginFlags }
        try {
          if (mod.handlers && typeof mod.handlers[spec.id] === 'function') {
            const out = await mod.handlers[spec.id](pluginCtx)
            return unwrapPluginOut(out)
          }
          if (typeof mod.execute === 'function') {
            const out = await mod.execute(spec.id, pluginCtx)
            return unwrapPluginOut(out)
          }
        } catch (err) {
          return mapPluginThrownError(err)
        }
        throw new CliExecutionError({
          code: 'PLUGIN_HANDLER_NOT_FOUND',
          category: 'capability',
          reason: `Plugin "${manifest.plugin_id}" entry does not export a handler for "${spec.id}".`,
          exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
        })
        } finally {
          if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS
          else process.env.NODE_OPTIONS = prevNodeOptions
        }
      },
      { service: manifest.service, owner: manifest.plugin_id },
    )
  }

  return {
    plugin_id: manifest.plugin_id,
    version: manifest.version,
    service: manifest.service,
    source: item.source,
    cli_api: manifest.cli_api,
    status: 'loaded',
    compatible: true,
    command_count: commandSpecs.length,
    requires: manifest.requires,
  }
}
