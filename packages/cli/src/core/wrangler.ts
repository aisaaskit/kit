import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, extname, join, relative, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from './envelope.js'
import { resolveAllWranglerConfigPaths, resolveWranglerConfigPath } from './project-paths.js'

export interface ResolvedWranglerBin {
  cmd: string
  prefixArgs: string[]
}

export interface RunWranglerOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  forceUnsetApiToken?: boolean
  homeDir?: string
  maxBuffer?: number
  /** Optional stdin payload piped safely to the child process (never logged or returned). */
  input?: string
  /**
   * Explicitly opt in to running `wrangler deploy` / `wrangler secret put|bulk|delete`
   * without `--env` when the target wrangler config defines named `env` blocks.
   */
  allowImplicitDefaultEnv?: boolean
}

export interface RunWranglerResult {
  cmd: string
  args: string[]
  command: string[]
  status: number | null
  signal?: NodeJS.Signals | null
  stdout: string
  stderr: string
  error?: Error
  retriedWithoutApiToken: boolean
}

const CLOUDFLARE_AUTH_FAILURE_PATTERNS: RegExp[] = [
  /authentication\s+error/i,
  /\[code:\s*10000\]/i,
  /\bcode\s*:\s*10000\b/i,
  /\[code:\s*7403\]/i,
  /\bcode\s*:\s*7403\b/i,
  /\[code:\s*9109\]/i,
  /\bcode\s*:\s*9109\b/i,
  /unauthorized\s+to\s+access\s+requested\s+resource/i,
  /invalid\s+access\s+token/i,
  /invalid\s+api\s+token/i,
  /unable\s+to\s+authenticate\s+request/i,
  /insufficient\s+permissions/i,
  /does\s+not\s+have\s+permission/i,
  /requires\s+the\s+following\s+permissions/i,
  /not\s+authorized\s+to\s+access/i,
  /\bCLOUDFLARE_API_TOKEN\b/,
  /failed\s+to\s+fetch\s+user\s+info/i,
]

const WRANGLER_MISSING_PATTERNS: RegExp[] = [
  /canceled\s+due\s+to\s+missing\s+packages/i,
  /could\s+not\s+determine\s+executable/i,
  /command\s+not\s+found/i,
  /not\s+recognized\s+as\s+an?\s+internal\s+or\s+external\s+command/i,
  /cannot\s+find\s+(?:module|package)\s+['"]?wrangler['"]?/i,
  /\bENOENT\b/,
]

function wranglerBinName(): string {
  return process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
}

function findLocalWranglerBin(projectDir: string): string | null {
  const binName = wranglerBinName()
  let current = resolve(projectDir)
  while (true) {
    const candidate = join(current, 'node_modules', '.bin', binName)
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function findExecutableOnPath(binName: string, envPath?: string): string | null {
  const pathVal = envPath ?? process.env.PATH ?? ''
  if (!pathVal) return null
  for (const dir of pathVal.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, binName)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Check whether Wrangler is available via `AISAAS_WRANGLER_BIN`, local/ancestor
 * `node_modules/.bin/wrangler` (Node module resolution), or global PATH.
 */
export function hasLocalOrGlobalWrangler(projectDir: string, envPath?: string): boolean {
  const override = process.env.AISAAS_WRANGLER_BIN?.trim()
  if (override) return true
  if (findLocalWranglerBin(projectDir)) return true
  return findExecutableOnPath(wranglerBinName(), envPath) !== null
}

/**
 * Detect missing Wrangler binary / uninstalled package output (e.g. `npx --no-install`,
 * `command not found`, `ENOENT`, exit 127) so callers do not misclassify it as a remote API error.
 */
export function isWranglerMissingOutput(output: string): boolean {
  if (!output) return false
  return WRANGLER_MISSING_PATTERNS.some((re) => re.test(output))
}

export function isWranglerMissingResult(
  res: Pick<RunWranglerResult, 'status' | 'stdout' | 'stderr' | 'error'>,
): boolean {
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code
  if (errCode === 'ENOENT') return true
  if (res.status === 127) return true
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}\n${res.error?.message ?? ''}`
  return isWranglerMissingOutput(combined)
}

export function createWranglerNotInstalledError(
  projectDir: string,
  details?: string,
): CliExecutionError {
  const suffix = details?.trim() ? ` Details: ${details.trim().slice(-400)}` : ''
  return new CliExecutionError({
    code: 'WRANGLER_NOT_INSTALLED',
    category: 'capability',
    reason: `Wrangler CLI is not installed for "${projectDir}" (no local node_modules/.bin/wrangler or global wrangler on PATH). Run \`pnpm install\` (or \`npm install\`) in the project directory first.${suffix}`,
    exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
    retryable: false,
    hint: 'Run `pnpm install` (or `npm install`) in the project directory, or install wrangler globally (`pnpm add -g wrangler`), then retry.',
    data: {
      project_dir: projectDir,
      wrangler_installed: false,
    },
  })
}

export function assertWranglerInstalled(projectDir: string, envPath?: string): void {
  if (!hasLocalOrGlobalWrangler(projectDir, envPath)) {
    throw createWranglerNotInstalledError(projectDir)
  }
}

/**
 * Resolve the Wrangler binary cleanly without interactive `npx` download prompts.
 * Order:
 * 1. `AISAAS_WRANGLER_BIN` override (used in tests and custom toolchains)
 * 2. `<projectDir>` (or ancestor) `node_modules/.bin/wrangler`
 * 3. `wrangler` already installed on PATH
 * 4. `npx --no-install wrangler`
 */
export function resolveWranglerBin(projectDir: string, envPath?: string): ResolvedWranglerBin {
  const override = process.env.AISAAS_WRANGLER_BIN?.trim()
  if (override) {
    return { cmd: override, prefixArgs: [] }
  }

  const localBin = findLocalWranglerBin(projectDir)
  if (localBin) {
    return { cmd: localBin, prefixArgs: [] }
  }

  const globalBin = findExecutableOnPath(wranglerBinName(), envPath)
  if (globalBin) {
    return { cmd: globalBin, prefixArgs: [] }
  }

  return { cmd: 'npx', prefixArgs: ['--no-install', 'wrangler'] }
}

/**
 * Check common Wrangler OAuth configuration file locations.
 */
export function hasWranglerOAuthConfig(homeDir?: string): boolean {
  const home = homeDir ?? process.env.HOME ?? homedir()
  const candidates = [
    join(home, '.wrangler', 'config', 'default.toml'),
    join(home, 'Library', 'Preferences', '.wrangler', 'config', 'default.toml'),
    join(home, '.config', '.wrangler', 'config', 'default.toml'),
    join(home, '.config', 'wrangler', 'config', 'default.toml'),
  ]
  if (!homeDir && process.env.XDG_CONFIG_HOME) {
    candidates.push(join(process.env.XDG_CONFIG_HOME, '.wrangler', 'config', 'default.toml'))
    candidates.push(join(process.env.XDG_CONFIG_HOME, 'wrangler', 'config', 'default.toml'))
  }
  if (!homeDir && process.env.WRANGLER_HOME) {
    candidates.push(join(process.env.WRANGLER_HOME, 'config', 'default.toml'))
  }
  return candidates.some((p) => existsSync(p))
}

/**
 * Detect Cloudflare API token / authentication failures in Wrangler stdout/stderr.
 */
export function isCloudflareAuthFailure(output: string): boolean {
  if (!output) return false
  return CLOUDFLARE_AUTH_FAILURE_PATTERNS.some((re) => re.test(output))
}

function isWranglerMutatingEnvSensitiveCommand(args: string[]): string | null {
  if (args.includes('--help') || args.includes('-h')) return null
  if (args[0] === 'deploy') return 'deploy'
  if (
    args[0] === 'secret' &&
    (args[1] === 'put' || args[1] === 'bulk' || args[1] === 'delete')
  ) {
    return `secret ${args[1]}`
  }
  return null
}

function hasExplicitWranglerEnvArg(args: string[]): boolean {
  for (const arg of args) {
    if (arg === '--env' || arg === '-e') return true
    if (arg.startsWith('--env=') || arg.startsWith('-e=')) return true
  }
  return false
}

function extractWranglerConfigArg(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if ((arg === '--config' || arg === '-c') && args[i + 1]) {
      return args[i + 1]!
    }
    if (arg.startsWith('--config=')) return arg.slice('--config='.length)
    if (arg.startsWith('-c=')) return arg.slice('-c='.length)
  }
  return null
}

export function stripJsoncCommentsAndTrailingCommasLight(raw: string): string {
  const src = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  let withoutComments = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    const next = src[i + 1]
    if (inString) {
      withoutComments += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      withoutComments += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++
      if (i < src.length) withoutComments += src[i]!
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      let sawNewline = false
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') {
          withoutComments += '\n'
          sawNewline = true
        }
        i++
      }
      if (!sawNewline) withoutComments += ' '
      i += 1
      continue
    }
    withoutComments += ch
  }

  let cleaned = ''
  inString = false
  escaped = false
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!
    if (inString) {
      cleaned += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < withoutComments.length && /\s/.test(withoutComments[j]!)) j++
      if (withoutComments[j] === '}' || withoutComments[j] === ']') continue
    }
    cleaned += ch
  }
  return cleaned
}

function detectNamedWranglerEnvBlocks(
  cwd: string,
  args: string[],
): { relativePath: string; namedEnvs: string[] } | null {
  const explicit = extractWranglerConfigArg(args)
  const candidates = explicit
    ? [explicit]
    : [
        'wrangler.jsonc',
        'wrangler.json',
        'wrangler.toml',
        'worker/wrangler.jsonc',
        'worker/wrangler.json',
        'worker/wrangler.toml',
      ]
  const absPath = candidates.map((c) => resolve(cwd, c)).find((p) => existsSync(p))
  if (!absPath) return null

  let raw: string
  try {
    raw = readFileSync(absPath, 'utf8')
  } catch {
    return null
  }

  const namedSet = new Set<string>()
  if (absPath.endsWith('.toml')) {
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*\[env\.([A-Za-z0-9_-]+)(?:\.[^\]]+)?\]\s*(?:#.*)?$/.exec(line)
      if (m && m[1] !== 'local') namedSet.add(m[1]!)
    }
  } else {
    try {
      const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommasLight(raw)) as {
        env?: Record<string, unknown>
      }
      if (parsed && typeof parsed.env === 'object' && parsed.env !== null) {
        for (const key of Object.keys(parsed.env)) {
          const trimmed = key.trim()
          if (trimmed && trimmed !== 'local') namedSet.add(trimmed)
        }
      }
    } catch {
      return null
    }
  }

  const namedEnvs = Array.from(namedSet).sort()
  if (namedEnvs.length === 0) return null
  return {
    relativePath: relative(cwd, absPath).split('\\').join('/'),
    namedEnvs,
  }
}

/**
 * Run Wrangler with non-interactive CI defaults and automatic OAuth fallback when
 * a stale/scoped `CLOUDFLARE_API_TOKEN` triggers a Cloudflare authentication error.
 */
export function runWranglerWithAuthFallback(
  args: string[],
  opts: RunWranglerOptions,
): RunWranglerResult {
  if (!opts.allowImplicitDefaultEnv && !hasExplicitWranglerEnvArg(args)) {
    const op = isWranglerMutatingEnvSensitiveCommand(args)
    if (op) {
      const multiEnv = detectNamedWranglerEnvBlocks(opts.cwd, args)
      if (multiEnv) {
        const preferredEnv = multiEnv.namedEnvs.includes('production')
          ? 'production'
          : multiEnv.namedEnvs[0]!
        throw new CliExecutionError({
          code: 'WRANGLER_EXPLICIT_ENV_REQUIRED',
          category: 'args',
          reason: `Refusing to run \`wrangler ${op}\` without explicit --env because ${multiEnv.relativePath} defines named env block(s): ${multiEnv.namedEnvs.join(', ')}. Omitting --env silently targets the top-level local worker.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Re-run with explicit --env production|sandbox (e.g. \`wrangler ${op} --env ${preferredEnv}\`).`,
          data: {
            config_path: multiEnv.relativePath,
            named_envs: multiEnv.namedEnvs,
            command: ['wrangler', ...args],
          },
        })
      }
    }
  }

  const { cmd, prefixArgs } = resolveWranglerBin(opts.cwd, opts.env?.PATH)
  const fullArgs = [...prefixArgs, ...args]

  const ciValue = opts.env?.CI?.trim()
  const baseEnv: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
    CI: ciValue || 'true',
    WRANGLER_HIDE_BANNER: 'true',
    WRANGLER_SEND_METRICS: 'false',
  }

  const hadApiToken = Boolean(
    baseEnv.CLOUDFLARE_API_TOKEN && baseEnv.CLOUDFLARE_API_TOKEN.trim().length > 0,
  )
  if (opts.forceUnsetApiToken) {
    delete baseEnv.CLOUDFLARE_API_TOKEN
  }

  const invoke = (env: NodeJS.ProcessEnv): SpawnSyncReturns<string> =>
    spawnSync(cmd, fullArgs, {
      cwd: opts.cwd,
      env,
      encoding: 'utf8',
      stdio: opts.input !== undefined ? 'pipe' : ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeoutMs,
      maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    })

  const first = invoke(baseEnv)
  const firstStdout = first.stdout ?? ''
  const firstStderr = first.stderr ?? ''
  const firstCombined = `${firstStdout}\n${firstStderr}`

  if (
    !opts.forceUnsetApiToken &&
    hadApiToken &&
    !first.signal &&
    (first.error || first.status !== 0) &&
    isCloudflareAuthFailure(firstCombined) &&
    hasWranglerOAuthConfig(opts.homeDir)
  ) {
    const retryEnv: NodeJS.ProcessEnv = { ...baseEnv }
    delete retryEnv.CLOUDFLARE_API_TOKEN
    const second = invoke(retryEnv)
    return {
      cmd,
      args: fullArgs,
      command: [cmd, ...fullArgs],
      status: second.status,
      signal: second.signal ?? null,
      stdout: second.stdout ?? '',
      stderr: second.stderr ?? '',
      error: second.error,
      retriedWithoutApiToken: true,
    }
  }

  return {
    cmd,
    args: fullArgs,
    command: [cmd, ...fullArgs],
    status: first.status,
    signal: first.signal ?? null,
    stdout: firstStdout,
    stderr: firstStderr,
    error: first.error,
    retriedWithoutApiToken: false,
  }
}

export const CLOUDFLARE_D1_TRANSIENT_RETRY_BACKOFFS_MS = [1500, 3000] as const

const CLOUDFLARE_D1_SQL_NON_TRANSIENT_RE =
  /\b(?:no such table|no such column|syntax error|near\s+["'`]|SQLITE_ERROR|SQLITE_CONSTRAINT|SQLITE_MISUSE|duplicate column name|table\s+\S+\s+already exists|UNIQUE constraint failed|FOREIGN KEY constraint failed|NOT NULL constraint failed)\b|\[code:\s*7500\]/i

const CLOUDFLARE_D1_HTTP_5XX_RE =
  /(?:\b50[234]\s+(?:bad\s+gateway|service\s+unavailable|gateway\s+time-?out|upstream)\b|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|response(?:\s*code|\s*status)?|error(?:\s*code)?|api|(?:returned|received)(?:\s+(?:http|status|code|response))?)\s*[:=#]?\s*50[234]\b)/i

const CLOUDFLARE_D1_NETWORK_TRANSIENT_RE = new RegExp(
  `${CLOUDFLARE_D1_HTTP_5XX_RE.source}|\\b(?:ETIMEDOUT|ECONNRESET)\\b`,
  'i',
)

const CLOUDFLARE_D1_PROPAGATION_AUTH_RE =
  /\[code:\s*(?:7403|9109)\]|\bcode\s*:\s*(?:7403|9109)\b|not\s+authorized\s+to\s+access\s+this\s+service/i

/**
 * Detect genuine network / HTTP 502/503/504 transient errors (excluding auth/permission
 * propagation codes like 7403/9109 so exhausted permission errors do not report `retryable: true`).
 */
export function isNetworkTransientCloudflareD1Error(output: string, error?: Error): boolean {
  const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  const combined = [output, error?.message ?? '', errCode].filter(Boolean).join('\n')
  if (!combined.trim()) return false
  if (CLOUDFLARE_D1_SQL_NON_TRANSIENT_RE.test(combined)) return false
  return (
    errCode === 'ETIMEDOUT' ||
    errCode === 'ECONNRESET' ||
    CLOUDFLARE_D1_NETWORK_TRANSIENT_RE.test(combined)
  )
}

/**
 * Detect Cloudflare D1 eventual-consistency / propagation auth codes (`7403` / `9109` /
 * `not authorized to access this service`) that merit bounded in-command retry but should
 * be marked `retryable: false` once retries are exhausted.
 */
export function isCloudflareD1AuthPropagationError(output: string, error?: Error): boolean {
  const combined = [output, error?.message ?? ''].filter(Boolean).join('\n')
  if (!combined.trim()) return false
  if (CLOUDFLARE_D1_SQL_NON_TRANSIENT_RE.test(combined)) return false
  return CLOUDFLARE_D1_PROPAGATION_AUTH_RE.test(combined)
}

/**
 * Detect transient Cloudflare D1 / edge API errors during `project db migrate` and
 * `project env provision` (`d1 list` / `d1 create`) that merit bounded retry.
 * Real SQL syntax / schema errors and invalid access tokens always return false so they fail fast.
 */
export function isTransientCloudflareD1Error(output: string, error?: Error): boolean {
  return (
    isNetworkTransientCloudflareD1Error(output, error) ||
    isCloudflareD1AuthPropagationError(output, error)
  )
}

export interface WranglerTransientRetryOptions {
  backoffsMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

/**
 * Execute a Wrangler command with bounded retry (up to 3 attempts; default backoff 1500ms, 3000ms)
 * on transient Cloudflare D1 / network errors (`[code: 7403]`, `[code: 9109]`,
 * `not authorized to access this service`, HTTP 502/503/504, `ETIMEDOUT`, `ECONNRESET`).
 * Real SQL errors, invalid access tokens, and signal-terminated processes fail immediately.
 */
export async function runWranglerWithTransientRetry(
  args: string[],
  opts: RunWranglerOptions,
  retryOpts?: WranglerTransientRetryOptions,
  runner: typeof runWranglerWithAuthFallback = runWranglerWithAuthFallback,
): Promise<{
  res: RunWranglerResult
  attempts: number
  retriedTransient: boolean
}> {
  const backoffs = retryOpts?.backoffsMs ?? CLOUDFLARE_D1_TRANSIENT_RETRY_BACKOFFS_MS
  const sleep = retryOpts?.sleep ?? defaultSleep
  let attempt = 0
  while (true) {
    const res = runner(args, opts)
    if (!res.error && !res.signal && res.status === 0) {
      return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
    }
    if (res.signal) {
      return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
    }
    if (isWranglerMissingResult(res)) {
      return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
    }
    const combined = `${res.stdout}\n${res.stderr}`
    if (attempt < backoffs.length && isTransientCloudflareD1Error(combined, res.error)) {
      await sleep(backoffs[attempt]!)
      attempt += 1
      continue
    }
    return { res, attempts: attempt + 1, retriedTransient: attempt > 0 }
  }
}

export type WranglerNamedCronEnv = 'sandbox' | 'production'

export const WRANGLER_NAMED_ENV_CRONS_HINT =
  'Wrangler v4 does not inherit top-level triggers.crons into named env blocks; repeat triggers.crons inside env.production / env.sandbox.'

export interface WranglerFileNamedEnvCronsInspection {
  file: string
  abs_path: string
  top_level_crons: string[]
  declared_named_envs: WranglerNamedCronEnv[]
  named_env_crons: Partial<Record<WranglerNamedCronEnv, string[]>>
  explicit_named_env_crons?: Partial<Record<WranglerNamedCronEnv, boolean>>
  missing_named_envs: WranglerNamedCronEnv[]
  passed: boolean
}

export interface WranglerNamedEnvCronsAuditResult {
  applicable: boolean
  passed: boolean
  skipped: boolean
  files: WranglerFileNamedEnvCronsInspection[]
  missing_named_envs: Array<{ file: string; env: WranglerNamedCronEnv }>
  hint?: string
  message: string
}

function normalizeCronList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function stripTomlCommentOutsideStrings(line: string): string {
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false
        continue
      }
      if (quote === '"' && ch === '\\') {
        escaped = true
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function normalizeTomlHeaderPath(rawHeader: string): string {
  return rawHeader.replace(/\s*\.\s*/g, '.').trim()
}

function parseTomlWranglerCrons(raw: string): {
  topLevelCrons: string[]
  hasExplicitTopLevelCrons: boolean
  declaredNamedEnvs: WranglerNamedCronEnv[]
  namedEnvCrons: Partial<Record<WranglerNamedCronEnv, string[]>>
  hasExplicitNamedEnvCrons: Partial<Record<WranglerNamedCronEnv, boolean>>
} {
  const cleanRaw = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const topSet = new Set<string>()
  let hasExplicitTopLevelCrons = false
  const declaredSet = new Set<WranglerNamedCronEnv>()
  const envSets: Record<WranglerNamedCronEnv, Set<string>> = {
    sandbox: new Set<string>(),
    production: new Set<string>(),
  }
  const explicitEnvFlags: Record<WranglerNamedCronEnv, boolean> = {
    sandbox: false,
    production: false,
  }

  let currentSection: string | null = null
  let activeCronsTarget: Set<string> | null = null

  const pushQuotedStrings = (segment: string, target: Set<string>) => {
    for (const m of segment.matchAll(/["']([^"']+)["']/g)) {
      const val = m[1]!.trim()
      if (val) target.add(val)
    }
  }

  const markExplicitForTarget = (target: Set<string>) => {
    if (target === topSet) hasExplicitTopLevelCrons = true
    else if (target === envSets.sandbox) explicitEnvFlags.sandbox = true
    else if (target === envSets.production) explicitEnvFlags.production = true
  }

  const consumeBracketList = (rest: string, target: Set<string>) => {
    markExplicitForTarget(target)
    const closeIdx = rest.indexOf(']')
    if (closeIdx >= 0) {
      pushQuotedStrings(rest.slice(0, closeIdx), target)
    } else {
      pushQuotedStrings(rest, target)
      activeCronsTarget = target
    }
  }

  const targetForSection = (section: string | null): Set<string> | null => {
    if (section === 'triggers') return topSet
    if (section === 'env.sandbox.triggers') return envSets.sandbox
    if (section === 'env.production.triggers') return envSets.production
    return null
  }

  const inlineTargetForSection = (section: string | null): Set<string> | null => {
    if (section === null) return topSet
    if (section === 'env.sandbox') return envSets.sandbox
    if (section === 'env.production') return envSets.production
    return null
  }

  for (const rawLine of cleanRaw.split(/\r?\n/)) {
    const line = stripTomlCommentOutsideStrings(rawLine).trim()
    if (!line) continue

    if (activeCronsTarget) {
      const closeIdx = line.indexOf(']')
      if (closeIdx >= 0) {
        pushQuotedStrings(line.slice(0, closeIdx), activeCronsTarget)
        activeCronsTarget = null
      } else {
        pushQuotedStrings(line, activeCronsTarget)
      }
      continue
    }

    const headerMatch = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(line)
    if (headerMatch) {
      currentSection = normalizeTomlHeaderPath(headerMatch[1]!)
      const envMatch = /^env\.(sandbox|production)(?:\.|$)/.exec(currentSection)
      if (envMatch) {
        declaredSet.add(envMatch[1] as WranglerNamedCronEnv)
      }
      continue
    }

    const dottedEnvMatch = /^env\s*\.\s*(sandbox|production)\s*\./.exec(line)
    if (currentSection === null && dottedEnvMatch) {
      const envKey = dottedEnvMatch[1] as WranglerNamedCronEnv
      declaredSet.add(envKey)
      const dottedTriggersCrons =
        /^env\s*\.\s*(sandbox|production)\s*\.\s*triggers\s*\.\s*crons\s*=\s*\[(.*)$/.exec(line)
      if (dottedTriggersCrons) {
        consumeBracketList(dottedTriggersCrons[2]!, envSets[envKey])
        continue
      }
      const dottedInlineTriggers =
        /^env\s*\.\s*(sandbox|production)\s*\.\s*triggers\s*=\s*\{[^}]*\bcrons\s*=\s*\[([^\]]*)\]/.exec(
          line,
        )
      if (dottedInlineTriggers) {
        markExplicitForTarget(envSets[envKey])
        pushQuotedStrings(dottedInlineTriggers[2]!, envSets[envKey])
        continue
      }
    }

    const triggersTarget = targetForSection(currentSection)
    if (triggersTarget) {
      const cronsMatch = /^crons\s*=\s*\[(.*)$/.exec(line)
      if (cronsMatch) {
        consumeBracketList(cronsMatch[1]!, triggersTarget)
        continue
      }
    }

    const inlineTarget = inlineTargetForSection(currentSection)
    if (inlineTarget) {
      const dottedCronsMatch = /^triggers\s*\.\s*crons\s*=\s*\[(.*)$/.exec(line)
      if (dottedCronsMatch) {
        consumeBracketList(dottedCronsMatch[1]!, inlineTarget)
        continue
      }
      const inlineMatch = /^triggers\s*=\s*\{[^}]*\bcrons\s*=\s*\[([^\]]*)\]/.exec(line)
      if (inlineMatch) {
        markExplicitForTarget(inlineTarget)
        pushQuotedStrings(inlineMatch[1]!, inlineTarget)
      }
    }
  }

  const declaredNamedEnvs: WranglerNamedCronEnv[] = (['sandbox', 'production'] as const).filter(
    (e) => declaredSet.has(e),
  )
  const namedEnvCrons: Partial<Record<WranglerNamedCronEnv, string[]>> = {}
  const hasExplicitNamedEnvCrons: Partial<Record<WranglerNamedCronEnv, boolean>> = {}
  for (const envName of declaredNamedEnvs) {
    namedEnvCrons[envName] = Array.from(envSets[envName])
    hasExplicitNamedEnvCrons[envName] = explicitEnvFlags[envName]
  }
  return {
    topLevelCrons: Array.from(topSet),
    hasExplicitTopLevelCrons,
    declaredNamedEnvs,
    namedEnvCrons,
    hasExplicitNamedEnvCrons,
  }
}

export function inspectWranglerNamedEnvCronsForFile(
  absPath: string,
  relativePath?: string,
): WranglerFileNamedEnvCronsInspection | null {
  if (!existsSync(absPath)) return null
  let raw: string
  try {
    raw = readFileSync(absPath, 'utf8')
  } catch {
    return null
  }

  const fileLabel = relativePath ?? absPath
  const ext = extname(absPath).toLowerCase()
  let topLevelCrons: string[] = []
  let declaredNamedEnvs: WranglerNamedCronEnv[] = []
  const namedEnvCrons: Partial<Record<WranglerNamedCronEnv, string[]>> = {}
  const explicitNamedEnvCrons: Partial<Record<WranglerNamedCronEnv, boolean>> = {}

  if (ext === '.toml') {
    const parsedToml = parseTomlWranglerCrons(raw)
    topLevelCrons = parsedToml.topLevelCrons
    declaredNamedEnvs = parsedToml.declaredNamedEnvs
    Object.assign(namedEnvCrons, parsedToml.namedEnvCrons)
    Object.assign(explicitNamedEnvCrons, parsedToml.hasExplicitNamedEnvCrons)
  } else {
    try {
      const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommasLight(raw)) as {
        triggers?: { crons?: unknown }
        env?: Record<string, { triggers?: { crons?: unknown } } | null | undefined>
      }
      topLevelCrons = normalizeCronList(parsed?.triggers?.crons)
      if (parsed && typeof parsed.env === 'object' && parsed.env !== null) {
        for (const envName of ['sandbox', 'production'] as const) {
          const envBlock = parsed.env[envName]
          if (envBlock && typeof envBlock === 'object') {
            declaredNamedEnvs.push(envName)
            namedEnvCrons[envName] = normalizeCronList(envBlock.triggers?.crons)
            explicitNamedEnvCrons[envName] = Array.isArray(envBlock.triggers?.crons)
          }
        }
      }
    } catch {
      return null
    }
  }

  const missingNamedEnvs: WranglerNamedCronEnv[] =
    topLevelCrons.length > 0
      ? declaredNamedEnvs.filter(
          (e) => !explicitNamedEnvCrons[e] && (namedEnvCrons[e]?.length ?? 0) === 0,
        )
      : []

  return {
    file: fileLabel,
    abs_path: absPath,
    top_level_crons: topLevelCrons,
    declared_named_envs: declaredNamedEnvs,
    named_env_crons: namedEnvCrons,
    explicit_named_env_crons: explicitNamedEnvCrons,
    missing_named_envs: missingNamedEnvs,
    passed: missingNamedEnvs.length === 0,
  }
}

/**
 * Audit Wrangler v4 named-environment `triggers.crons` inheritance across all Wrangler configs
 * in a project. In Wrangler v4, top-level `triggers.crons` is NOT inherited by named environments
 * (`env.sandbox`, `env.production`), so each declared named env must repeat `triggers.crons`.
 */
export function inspectWranglerNamedEnvCrons(
  projectDir: string,
  configPathOverride?: string,
): WranglerNamedEnvCronsAuditResult {
  const root = resolve(projectDir)
  const configs = configPathOverride?.trim()
    ? [
        {
          absolute: resolve(root, configPathOverride.trim()),
          relative: relative(root, resolve(root, configPathOverride.trim())).split('\\').join('/'),
        },
      ]
    : resolveAllWranglerConfigPaths(root)

  const files: WranglerFileNamedEnvCronsInspection[] = []
  for (const cfg of configs) {
    const inspected = inspectWranglerNamedEnvCronsForFile(cfg.absolute, cfg.relative)
    if (inspected) files.push(inspected)
  }

  const applicableFiles = files.filter(
    (f) => f.top_level_crons.length > 0 && f.declared_named_envs.length > 0,
  )
  if (applicableFiles.length === 0) {
    return {
      applicable: false,
      passed: true,
      skipped: true,
      files,
      missing_named_envs: [],
      message:
        'Skipped named-env cron inheritance check (no Wrangler config defines both top-level triggers.crons and named env.sandbox/env.production blocks).',
    }
  }

  const missing: Array<{ file: string; env: WranglerNamedCronEnv }> = []
  for (const f of applicableFiles) {
    for (const envName of f.missing_named_envs) {
      missing.push({ file: f.file, env: envName })
    }
  }

  if (missing.length === 0) {
    const summary = applicableFiles
      .map((f) => `${f.file} (${f.declared_named_envs.map((e) => `env.${e}`).join(', ')})`)
      .join('; ')
    return {
      applicable: true,
      passed: true,
      skipped: false,
      files,
      missing_named_envs: [],
      message: `All declared named Wrangler env blocks explicitly define triggers.crons: ${summary}.`,
    }
  }

  const missingDesc = missing.map((m) => `${m.file}: env.${m.env}`).join(', ')
  return {
    applicable: true,
    passed: false,
    skipped: false,
    files,
    missing_named_envs: missing,
    hint: WRANGLER_NAMED_ENV_CRONS_HINT,
    message: `Named Wrangler env block(s) missing explicit triggers.crons (${missingDesc}). ${WRANGLER_NAMED_ENV_CRONS_HINT}`,
  }
}

interface JsoncPropSpan {
  key: string
  keyStart: number
  valueStart: number
  valueEnd: number
}

function skipJsoncWsAndComments(raw: string, idx: number, limit: number): number {
  let i = idx
  while (i < limit) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && raw[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(raw[i] === '*' && raw[i + 1] === '/')) i++
      i = Math.min(limit, i + 2)
      continue
    }
    break
  }
  return i
}

function findJsoncStringEnd(raw: string, startQuoteIdx: number, limit: number): number {
  let i = startQuoteIdx + 1
  let escaped = false
  while (i < limit) {
    const ch = raw[i]!
    if (escaped) {
      escaped = false
    } else if (ch === '\\') {
      escaped = true
    } else if (ch === '"') {
      return i
    }
    i++
  }
  return -1
}

function findJsoncContainerEnd(
  raw: string,
  openIdx: number,
  openChar: '{' | '[',
  closeChar: '}' | ']',
  limit: number,
): number {
  let depth = 0
  let i = openIdx
  while (i < limit) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (ch === '"') {
      const end = findJsoncStringEnd(raw, i, limit)
      if (end === -1) return -1
      i = end + 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && raw[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(raw[i] === '*' && raw[i + 1] === '/')) i++
      i = Math.min(limit, i + 2)
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

function scanJsoncObjectProps(
  raw: string,
  openBraceIdx: number,
  closeBraceIdx: number,
): JsoncPropSpan[] {
  const props: JsoncPropSpan[] = []
  let i = skipJsoncWsAndComments(raw, openBraceIdx + 1, closeBraceIdx)
  while (i < closeBraceIdx) {
    if (raw[i] !== '"') break
    const keyStart = i
    const keyEnd = findJsoncStringEnd(raw, i, closeBraceIdx)
    if (keyEnd === -1) break
    let key: string
    try {
      key = JSON.parse(raw.slice(keyStart, keyEnd + 1)) as string
    } catch {
      break
    }
    i = skipJsoncWsAndComments(raw, keyEnd + 1, closeBraceIdx)
    if (raw[i] !== ':') break
    const valueStart = skipJsoncWsAndComments(raw, i + 1, closeBraceIdx)
    if (valueStart >= closeBraceIdx) break
    let valueEnd: number
    const vch = raw[valueStart]!
    if (vch === '{') {
      valueEnd = findJsoncContainerEnd(raw, valueStart, '{', '}', closeBraceIdx + 1)
    } else if (vch === '[') {
      valueEnd = findJsoncContainerEnd(raw, valueStart, '[', ']', closeBraceIdx + 1)
    } else if (vch === '"') {
      valueEnd = findJsoncStringEnd(raw, valueStart, closeBraceIdx)
    } else {
      let j = valueStart
      while (j < closeBraceIdx) {
        const c = raw[j]!
        if (c === ',' || c === '}' || c === '/' || /\s/.test(c)) break
        j++
      }
      valueEnd = j - 1
    }
    if (valueEnd < valueStart) break
    props.push({ key, keyStart, valueStart, valueEnd })
    i = skipJsoncWsAndComments(raw, valueEnd + 1, closeBraceIdx)
    if (raw[i] === ',') {
      i = skipJsoncWsAndComments(raw, i + 1, closeBraceIdx)
    }
  }
  return props
}

function detectLineIndentAt(raw: string, offset: number): string {
  const lineStart = raw.lastIndexOf('\n', offset) + 1
  const prefix = raw.slice(lineStart, offset)
  const m = /^[ \t]*/.exec(prefix)
  return m ? m[0]! : ''
}

function planJsoncTriggersInsertion(
  raw: string,
  openBraceIdx: number,
  closeBraceIdx: number,
  crons: readonly string[],
): { start: number; end: number; replacement: string } | null {
  const props = scanJsoncObjectProps(raw, openBraceIdx, closeBraceIdx)
  const triggersProp = props.find((p) => p.key === 'triggers')
  const cronsLiteral = JSON.stringify(crons)

  if (triggersProp && raw[triggersProp.valueStart] === '{') {
    const trigProps = scanJsoncObjectProps(raw, triggersProp.valueStart, triggersProp.valueEnd)
    const cronsProp = trigProps.find((p) => p.key === 'crons')
    if (cronsProp) {
      return {
        start: cronsProp.valueStart,
        end: cronsProp.valueEnd + 1,
        replacement: cronsLiteral,
      }
    }
    const baseIndent = detectLineIndentAt(raw, triggersProp.keyStart)
    const propIndent =
      trigProps.length > 0 ? detectLineIndentAt(raw, trigProps[0]!.keyStart) : `${baseIndent}  `
    return {
      start: triggersProp.valueStart + 1,
      end: triggersProp.valueStart + 1,
      replacement: `\n${propIndent}"crons": ${cronsLiteral}${trigProps.length > 0 ? ',' : ''}`,
    }
  }

  if (triggersProp) {
    const baseIndent = detectLineIndentAt(raw, triggersProp.keyStart)
    const innerIndent = `${baseIndent}  `
    return {
      start: triggersProp.valueStart,
      end: triggersProp.valueEnd + 1,
      replacement: `{\n${innerIndent}"crons": ${cronsLiteral}\n${baseIndent}}`,
    }
  }

  const baseIndent = detectLineIndentAt(raw, openBraceIdx)
  const propIndent =
    props.length > 0 ? detectLineIndentAt(raw, props[0]!.keyStart) : `${baseIndent}  `
  const innerIndent = `${propIndent}  `
  return {
    start: openBraceIdx + 1,
    end: openBraceIdx + 1,
    replacement: `\n${propIndent}"triggers": {\n${innerIndent}"crons": ${cronsLiteral}\n${propIndent}}${props.length > 0 ? ',' : ''}`,
  }
}

function splitTomlLines(raw: string): Array<{ text: string; eol: string }> {
  const out: Array<{ text: string; eol: string }> = []
  const re = /([^\r\n]*)(\r?\n|$)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    if (m[0] === '' && m.index >= raw.length) break
    out.push({ text: m[1]!, eol: m[2]! })
    if (m.index + m[0].length >= raw.length) break
  }
  return out
}

function updateTomlInlineTriggersLine(lineText: string, cronsLiteral: string): string | null {
  const stripped = stripTomlCommentOutsideStrings(lineText)
  const eqIdx = stripped.indexOf('=')
  if (eqIdx === -1) return null
  const openBrace = stripped.indexOf('{', eqIdx + 1)
  if (openBrace === -1) return null

  let closeBrace = -1
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = openBrace + 1; i < stripped.length; i++) {
    const ch = stripped[i]!
    if (quote) {
      if (quote === '"' && escaped) escaped = false
      else if (quote === '"' && ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '}') {
      closeBrace = i
      break
    }
  }
  if (closeBrace === -1) return null

  const inside = lineText.slice(openBrace + 1, closeBrace)
  let nextInside: string
  if (/\bcrons\s*=/.test(inside)) {
    nextInside = inside.replace(/\bcrons\s*=\s*(?:\[[^\]]*\]|[^,}]*)/, `crons = ${cronsLiteral}`)
  } else if (inside.trim() === '') {
    nextInside = ` crons = ${cronsLiteral} `
  } else {
    nextInside = ` ${inside.trim()}, crons = ${cronsLiteral} `
  }
  return `${lineText.slice(0, openBrace + 1)}${nextInside}${lineText.slice(closeBrace)}`
}

function upsertTomlTriggersCrons(
  source: string,
  scope: 'top-level' | WranglerNamedCronEnv,
  cronsLiteral: string,
): string {
  const lines = splitTomlLines(source)
  const targetSection = scope === 'top-level' ? 'triggers' : `env.${scope}.triggers`
  const parentSection = scope === 'top-level' ? null : `env.${scope}`

  const headerSections: Array<{ idx: number; section: string; isArrayTable: boolean }> = []
  for (let i = 0; i < lines.length; i++) {
    const stripped = stripTomlCommentOutsideStrings(lines[i]!.text).trim()
    const m = /^(\[\[?)\s*([^\]]+?)\s*\]\]?$/.exec(stripped)
    if (m) {
      headerSections.push({
        idx: i,
        section: normalizeTomlHeaderPath(m[2]!),
        isArrayTable: m[1] === '[[',
      })
    }
  }

  const sectionEndForHeaderPos = (headerPos: number): number =>
    headerPos + 1 < headerSections.length ? headerSections[headerPos + 1]!.idx : lines.length

  const replaceValueSpan = (
    startIdx: number,
    endLimit: number,
    keyPrefix: string,
  ): string => {
    const firstStripped = stripTomlCommentOutsideStrings(lines[startIdx]!.text)
    const eqIdx = firstStripped.indexOf('=')
    const rhs = eqIdx >= 0 ? firstStripped.slice(eqIdx + 1).trim() : ''
    let endIdx = startIdx
    if (rhs.startsWith('[') && !rhs.includes(']')) {
      for (let j = startIdx + 1; j < endLimit; j++) {
        endIdx = j
        if (stripTomlCommentOutsideStrings(lines[j]!.text).includes(']')) break
      }
    }
    const indent = /^[ \t]*/.exec(lines[startIdx]!.text)?.[0] ?? ''
    const trailingEol = lines[endIdx]!.eol || '\n'
    lines.splice(startIdx, endIdx - startIdx + 1, {
      text: `${indent}${keyPrefix} = ${cronsLiteral}`,
      eol: trailingEol,
    })
    return lines.map((l) => l.text + l.eol).join('')
  }

  // 1. Existing [triggers] / [env.<scope>.triggers] table (tolerates whitespace inside brackets)
  const targetHeaderPos = headerSections.findIndex(
    (h) => !h.isArrayTable && h.section === targetSection,
  )
  if (targetHeaderPos !== -1) {
    const startIdx = headerSections[targetHeaderPos]!.idx
    const endIdx = sectionEndForHeaderPos(targetHeaderPos)
    for (let i = startIdx + 1; i < endIdx; i++) {
      const stripped = stripTomlCommentOutsideStrings(lines[i]!.text).trim()
      if (/^crons\s*=/.test(stripped)) {
        return replaceValueSpan(i, endIdx, 'crons')
      }
    }
    if (!lines[startIdx]!.eol) lines[startIdx]!.eol = '\n'
    lines.splice(startIdx + 1, 0, { text: `crons = ${cronsLiteral}`, eol: '\n' })
    return lines.map((l) => l.text + l.eol).join('')
  }

  // 2. Existing inline `triggers = { ... }` or dotted `triggers.crons = ...` in parent section
  let parentStart = 0
  let parentEnd = headerSections.length > 0 ? headerSections[0]!.idx : lines.length
  let hasParentSection = true
  if (parentSection !== null) {
    const parentPos = headerSections.findIndex(
      (h) => !h.isArrayTable && h.section === parentSection,
    )
    if (parentPos !== -1) {
      parentStart = headerSections[parentPos]!.idx + 1
      parentEnd = sectionEndForHeaderPos(parentPos)
    } else {
      hasParentSection = false
    }
  }

  if (hasParentSection) {
    for (let i = parentStart; i < parentEnd; i++) {
      const stripped = stripTomlCommentOutsideStrings(lines[i]!.text).trim()
      if (/^triggers\s*\.\s*crons\s*=/.test(stripped)) {
        return replaceValueSpan(i, parentEnd, 'triggers.crons')
      }
      if (/^triggers\s*=\s*\{/.test(stripped)) {
        const updatedLine = updateTomlInlineTriggersLine(lines[i]!.text, cronsLiteral)
        if (updatedLine !== null) {
          lines[i]!.text = updatedLine
          return lines.map((l) => l.text + l.eol).join('')
        }
      }
    }
  }

  // 2b. Top-level dotted `env.<scope>.triggers...` when scope is a named env
  if (scope !== 'top-level') {
    const topEnd = headerSections.length > 0 ? headerSections[0]!.idx : lines.length
    const dottedCronsRe = new RegExp(`^env\\s*\\.\\s*${scope}\\s*\\.\\s*triggers\\s*\\.\\s*crons\\s*=`)
    const dottedInlineRe = new RegExp(`^env\\s*\\.\\s*${scope}\\s*\\.\\s*triggers\\s*=\\s*\\{`)
    for (let i = 0; i < topEnd; i++) {
      const stripped = stripTomlCommentOutsideStrings(lines[i]!.text).trim()
      if (dottedCronsRe.test(stripped)) {
        return replaceValueSpan(i, topEnd, `env.${scope}.triggers.crons`)
      }
      if (dottedInlineRe.test(stripped)) {
        const updatedLine = updateTomlInlineTriggersLine(lines[i]!.text, cronsLiteral)
        if (updatedLine !== null) {
          lines[i]!.text = updatedLine
          return lines.map((l) => l.text + l.eol).join('')
        }
      }
    }
  }

  // 3. Append new table section
  const sep = source.endsWith('\n') ? '\n' : '\n\n'
  return `${source}${sep}[${targetSection}]\ncrons = ${cronsLiteral}\n`
}

/**
 * Inject or propagate `triggers.crons` into a Wrangler JSONC/JSON/TOML source string
 * (preserving comments and formatting), ensuring every declared `env.sandbox` and
 * `env.production` block ALSO receives explicit `triggers.crons` per Wrangler v4 rules.
 */
export function ensureWranglerTriggersCronsInSource(
  raw: string,
  ext: string,
  opts?: {
    defaultCrons?: readonly string[]
    onlyPropagateTopLevel?: boolean
  },
): {
  next: string
  changed: boolean
  updatedScopes: string[]
  crons: string[]
} {
  const defaultCrons = normalizeCronList(opts?.defaultCrons ?? ['0 * * * *'])
  const onlyPropagateTopLevel = Boolean(opts?.onlyPropagateTopLevel)
  const lowerExt = ext.toLowerCase()

  if (lowerExt === '.toml') {
    const parsed = parseTomlWranglerCrons(raw)
    const effectiveCrons =
      parsed.topLevelCrons.length > 0
        ? parsed.topLevelCrons
        : onlyPropagateTopLevel
          ? []
          : defaultCrons
    if (effectiveCrons.length === 0) {
      return { next: raw, changed: false, updatedScopes: [], crons: [] }
    }

    let next = raw
    const updatedScopes: string[] = []
    const cronsLiteral = JSON.stringify(effectiveCrons)

    if (parsed.topLevelCrons.length === 0 && !onlyPropagateTopLevel) {
      next = upsertTomlTriggersCrons(next, 'top-level', cronsLiteral)
      updatedScopes.push('top-level')
    }
    for (const envName of parsed.declaredNamedEnvs) {
      if (
        parsed.hasExplicitNamedEnvCrons[envName] ||
        (parsed.namedEnvCrons[envName]?.length ?? 0) > 0
      ) {
        continue
      }
      next = upsertTomlTriggersCrons(next, envName, cronsLiteral)
      updatedScopes.push(`env.${envName}`)
    }

    return {
      next,
      changed: updatedScopes.length > 0 && next !== raw,
      updatedScopes,
      crons: effectiveCrons,
    }
  }

  // JSON / JSONC
  let parsed: {
    triggers?: { crons?: unknown }
    env?: Record<string, { triggers?: { crons?: unknown } } | null | undefined>
  }
  try {
    parsed = JSON.parse(stripJsoncCommentsAndTrailingCommasLight(raw))
  } catch {
    return { next: raw, changed: false, updatedScopes: [], crons: [] }
  }

  const topLevelCrons = normalizeCronList(parsed?.triggers?.crons)
  const effectiveCrons =
    topLevelCrons.length > 0 ? topLevelCrons : onlyPropagateTopLevel ? [] : defaultCrons
  if (effectiveCrons.length === 0) {
    return { next: raw, changed: false, updatedScopes: [], crons: [] }
  }

  const rootOpen = skipJsoncWsAndComments(raw, 0, raw.length)
  if (raw[rootOpen] !== '{') {
    return { next: raw, changed: false, updatedScopes: [], crons: [] }
  }
  const rootClose = findJsoncContainerEnd(raw, rootOpen, '{', '}', raw.length)
  if (rootClose === -1) {
    return { next: raw, changed: false, updatedScopes: [], crons: [] }
  }

  const edits: Array<{ start: number; end: number; replacement: string }> = []
  const updatedScopes: string[] = []

  if (topLevelCrons.length === 0 && !onlyPropagateTopLevel) {
    const edit = planJsoncTriggersInsertion(raw, rootOpen, rootClose, effectiveCrons)
    if (edit) {
      edits.push(edit)
      updatedScopes.push('top-level')
    }
  }

  const rootProps = scanJsoncObjectProps(raw, rootOpen, rootClose)
  const envProp = rootProps.find((p) => p.key === 'env')
  if (envProp && raw[envProp.valueStart] === '{') {
    const envProps = scanJsoncObjectProps(raw, envProp.valueStart, envProp.valueEnd)
    for (const envName of ['sandbox', 'production'] as const) {
      const targetProp = envProps.find((p) => p.key === envName)
      if (!targetProp || raw[targetProp.valueStart] !== '{') continue
      const hasExplicitEnvCrons = Array.isArray(parsed?.env?.[envName]?.triggers?.crons)
      if (hasExplicitEnvCrons) continue
      const edit = planJsoncTriggersInsertion(
        raw,
        targetProp.valueStart,
        targetProp.valueEnd,
        effectiveCrons,
      )
      if (edit) {
        edits.push(edit)
        updatedScopes.push(`env.${envName}`)
      }
    }
  }

  if (edits.length === 0) {
    return { next: raw, changed: false, updatedScopes: [], crons: effectiveCrons }
  }

  // Apply edits in descending offset order so earlier indices stay valid
  edits.sort((a, b) => b.start - a.start)
  let next = raw
  for (const edit of edits) {
    next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end)
  }

  // Safety check: ensure result remains valid JSONC
  try {
    JSON.parse(stripJsoncCommentsAndTrailingCommasLight(next))
  } catch {
    return { next: raw, changed: false, updatedScopes: [], crons: effectiveCrons }
  }

  return {
    next,
    changed: next !== raw,
    updatedScopes,
    crons: effectiveCrons,
  }
}

export function ensureWranglerTriggersCronsInProject(
  projectDir: string,
  opts?: {
    defaultCrons?: readonly string[]
    onlyPropagateTopLevel?: boolean
    dryRun?: boolean
    configPathOverride?: string
  },
): {
  changed: boolean
  file: string | null
  updatedScopes: string[]
  crons: string[]
} {
  const root = resolve(projectDir)
  const resolved = opts?.configPathOverride?.trim()
    ? {
        absolute: resolve(root, opts.configPathOverride.trim()),
        relative: relative(root, resolve(root, opts.configPathOverride.trim())).split('\\').join('/'),
      }
    : resolveWranglerConfigPath(root)
  if (!resolved || !existsSync(resolved.absolute)) {
    return { changed: false, file: null, updatedScopes: [], crons: [] }
  }
  const orig = readFileSync(resolved.absolute, 'utf8')
  const res = ensureWranglerTriggersCronsInSource(orig, extname(resolved.absolute), {
    defaultCrons: opts?.defaultCrons,
    onlyPropagateTopLevel: opts?.onlyPropagateTopLevel,
  })
  if (res.changed && !opts?.dryRun) {
    writeFileSync(resolved.absolute, res.next, 'utf8')
  }
  return {
    changed: res.changed,
    file: res.changed ? resolved.relative : null,
    updatedScopes: res.updatedScopes,
    crons: res.crons,
  }
}
