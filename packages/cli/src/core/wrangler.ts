import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { CliExecutionError } from './envelope.js'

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
}

export interface RunWranglerResult {
  cmd: string
  args: string[]
  command: string[]
  status: number | null
  stdout: string
  stderr: string
  error?: Error
  retriedWithoutApiToken: boolean
}

const CLOUDFLARE_AUTH_FAILURE_PATTERNS: RegExp[] = [
  /authentication\s+error/i,
  /\[code:\s*10000\]/i,
  /\bcode\s*:\s*10000\b/i,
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

/**
 * Run Wrangler with non-interactive CI defaults and automatic OAuth fallback when
 * a stale/scoped `CLOUDFLARE_API_TOKEN` triggers a Cloudflare authentication error.
 */
export function runWranglerWithAuthFallback(
  args: string[],
  opts: RunWranglerOptions,
): RunWranglerResult {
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
    stdout: firstStdout,
    stderr: firstStderr,
    error: first.error,
    retriedWithoutApiToken: false,
  }
}
