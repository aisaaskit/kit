#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  getArrayFlag,
  getBooleanFlag,
  normalizeFlags,
  parseArgv,
  resolveOutputFormat,
} from './core/argv.js'
import {
  applyContextProfileToEnv,
  resolveBootstrapContext,
} from './core/context-store.js'
import { CliExecutionError, errorResult } from './core/envelope.js'
import { formatHuman } from './core/format.js'
import { resolveConfigDir } from './core/paths.js'
import {
  discoverSiblingScopedPlugins,
  installSqliteExperimentalWarningFilter,
} from './core/plugins.js'
import {
  evaluateGlobalCliPolicy,
  hasConfiguredConsoleCredentials,
} from './core/update-notifier.js'
import { runCli, runMcpStdioServer } from './index.js'

installSqliteExperimentalWarningFilter()

// Gracefully exit when downstream pipes (e.g. `| head`) close stdout early.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'EPIPE') {
    process.exit(0)
  }
  throw err
})

function extractExplicitEnvFlag(argv: readonly string[]): { value?: string; conflict?: string[] } {
  const seen: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') break
    if (token === '--env' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      const v = argv[i + 1].trim()
      if (v) seen.push(v)
      i++
    } else if (token.startsWith('--env=')) {
      const v = token.slice('--env='.length).trim()
      if (v) seen.push(v)
    }
  }
  const distinct = Array.from(new Set(seen))
  if (distinct.length > 1) return { conflict: distinct }
  return { value: distinct[0] }
}

function extractExplicitConsoleEnvFlag(
  argv: readonly string[],
): { value?: 'production' | 'sandbox'; conflict?: string[] } {
  const seen: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') break
    if (
      (token === '--console-env' || token === '--console_env') &&
      argv[i + 1] &&
      !argv[i + 1].startsWith('-')
    ) {
      const v = argv[i + 1].trim()
      if (v) seen.push(v)
      i++
    } else if (token.startsWith('--console-env=')) {
      const v = token.slice('--console-env='.length).trim()
      if (v) seen.push(v)
    } else if (token.startsWith('--console_env=')) {
      const v = token.slice('--console_env='.length).trim()
      if (v) seen.push(v)
    }
  }
  const distinct = Array.from(new Set(seen))
  if (distinct.length > 1) return { conflict: distinct }
  const found = distinct[0]
  if (found === 'production' || found === 'sandbox') return { value: found }
  return {}
}

function bootstrapGlobalCliEnv(argv: string[]): CliExecutionError | null {
  const configRoot = resolveConfigDir({ env: process.env })

  // 1. Multi-context config.json takes precedence: --context > AISAAS_CONTEXT > active_context
  const resolvedContext = resolveBootstrapContext({
    argv,
    env: process.env,
  })

  // Fail fast when an explicit --context or AISAAS_CONTEXT does not exist (never silently fall back to prod.env!)
  if (resolvedContext.missing_requested) {
    return new CliExecutionError({
      code: 'CONTEXT_NOT_FOUND',
      category: 'args',
      reason: `Context "${resolvedContext.requested_name}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit console profile list --json` to inspect configured profiles, or `aisaaskit console profile add <name> --url <url>` to create one.',
    })
  }

  const envCheck = extractExplicitEnvFlag(argv)
  if (envCheck.conflict) {
    return new CliExecutionError({
      code: 'DUPLICATE_FLAG_CONFLICT',
      category: 'args',
      reason: `Flag --env was passed multiple times with different values: ${envCheck.conflict.map((v) => JSON.stringify(v)).join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass --env once; the CLI never picks the last value for target flags.',
    })
  }
  const consoleEnvCheck = extractExplicitConsoleEnvFlag(argv)
  if (consoleEnvCheck.conflict) {
    return new CliExecutionError({
      code: 'DUPLICATE_FLAG_CONFLICT',
      category: 'args',
      reason: `Flag --console-env was passed multiple times with different values: ${consoleEnvCheck.conflict.map((v) => JSON.stringify(v)).join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass --console-env once.',
    })
  }
  const explicitEnvFlag = envCheck.value
  const explicitConsoleEnvRaw =
    consoleEnvCheck.value ??
    (process.env.AISAAS_CONSOLE_ENV === 'production' || process.env.AISAAS_CONSOLE_ENV === 'sandbox'
      ? process.env.AISAAS_CONSOLE_ENV
      : undefined)
  const targetEnv = explicitConsoleEnvRaw ?? explicitEnvFlag ?? process.env.AISAAS_ENV

  // When explicit --env (e.g. --env sandbox or --env local) contradicts the implicit active_context
  // default_env (and --context / AISAAS_CONTEXT / --console-env was NOT explicitly passed),
  // do NOT apply the mismatched profile!
  const explicitContextRequested =
    resolvedContext.source === 'flag' || resolvedContext.source === 'env'
  const profileEnv = resolvedContext.profile?.default_env ?? 'production'
  const activeProfileMatchesEnv = explicitConsoleEnvRaw
    ? explicitContextRequested || profileEnv === explicitConsoleEnvRaw
    : !explicitEnvFlag || explicitContextRequested || profileEnv === explicitEnvFlag

  if (resolvedContext.profile && activeProfileMatchesEnv) {
    applyContextProfileToEnv(resolvedContext.profile, process.env)
  } else if (targetEnv !== 'local') {
    // 2. Seamless backward-compatible fallback to legacy prod.env / sandbox.env
    // NEVER fall back to sandbox.env when targeting production (or default unspecified env) — prevents cross-env token bleed after logout!
    const useSandbox = targetEnv === 'sandbox'
    const envFile = useSandbox ? join(configRoot, 'sandbox.env') : join(configRoot, 'prod.env')

    // Snapshot caller-supplied credentials BEFORE reading fallback env files so we NEVER overwrite them!
    const callerUrl =
      process.env.AISAAS_CONSOLE_URL ||
      process.env.AISAAS_CONTROL_URL ||
      process.env.AISAAS_DASHBOARD_URL ||
      process.env.DASHBOARD_URL
    const callerToken =
      process.env.AISAAS_CONSOLE_TOKEN ||
      process.env.AISAAS_CONTROL_TOKEN ||
      process.env.AISAAS_DASHBOARD_TOKEN ||
      process.env.DASHBOARD_API_TOKEN ||
      process.env.AISAAS_API_TOKEN ||
      process.env.AISAAS_TOKEN
    const hadCallerUrl = Boolean(callerUrl)
    const hadCallerToken = Boolean(callerToken)

    const fileVars: Record<string, string> = {}
    if (existsSync(envFile)) {
      try {
        for (const rawLine of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
          const line = rawLine.trim().replace(/^export\s+/, '')
          if (!line || line.startsWith('#')) continue
          const eq = line.indexOf('=')
          if (eq <= 0) continue
          const key = line.slice(0, eq).trim()
          const val = line
            .slice(eq + 1)
            .trim()
            .replace(/^['"]|['"]$/g, '')
          fileVars[key] = val
          const isTokenKey =
            key === 'AISAAS_CONSOLE_TOKEN' ||
            key === 'AISAAS_CONTROL_TOKEN' ||
            key === 'AISAAS_DASHBOARD_TOKEN' ||
            key === 'DASHBOARD_API_TOKEN' ||
            key === 'AISAAS_API_TOKEN' ||
            key === 'AISAAS_TOKEN'
          const isUrlKey =
            key === 'AISAAS_CONSOLE_URL' ||
            key === 'AISAAS_CONTROL_URL' ||
            key === 'AISAAS_DASHBOARD_URL' ||
            key === 'DASHBOARD_URL' ||
            key === 'DASHBOARD_SANDBOX_URL' ||
            key === 'DASHBOARD_PROD_URL'
          if (isTokenKey && hadCallerToken) continue
          if (isUrlKey && hadCallerUrl) continue
          if (process.env[key] === undefined) {
            process.env[key] = val
          }
        }
      } catch {
        // ignore unreadable user env file
      }
    }

    const fileUrl =
      fileVars.AISAAS_CONSOLE_URL ??
      fileVars.AISAAS_CONTROL_URL ??
      fileVars.AISAAS_DASHBOARD_URL ??
      (useSandbox ? fileVars.DASHBOARD_SANDBOX_URL : fileVars.DASHBOARD_PROD_URL) ??
      (useSandbox ? process.env.DASHBOARD_SANDBOX_URL : process.env.DASHBOARD_PROD_URL)
    const fileToken =
      fileVars.AISAAS_CONSOLE_TOKEN ??
      fileVars.AISAAS_CONTROL_TOKEN ??
      fileVars.AISAAS_DASHBOARD_TOKEN ??
      fileVars.DASHBOARD_API_TOKEN ??
      fileVars.AISAAS_API_TOKEN ??
      fileVars.AISAAS_TOKEN

    const effectiveUrl = callerUrl ?? fileUrl
    if (effectiveUrl) {
      if (!process.env.AISAAS_CONSOLE_URL) process.env.AISAAS_CONSOLE_URL = effectiveUrl
      if (!process.env.AISAAS_DASHBOARD_URL) process.env.AISAAS_DASHBOARD_URL = effectiveUrl
      if (!process.env.AISAAS_CONTROL_URL) process.env.AISAAS_CONTROL_URL = effectiveUrl
    }

    const effectiveToken = callerToken ?? fileToken
    if (effectiveToken) {
      if (!process.env.AISAAS_CONSOLE_TOKEN) process.env.AISAAS_CONSOLE_TOKEN = effectiveToken
      if (!process.env.AISAAS_CONTROL_TOKEN) process.env.AISAAS_CONTROL_TOKEN = effectiveToken
      if (!process.env.DASHBOARD_API_TOKEN) process.env.DASHBOARD_API_TOKEN = effectiveToken
    }

    if (!hadCallerUrl && process.env.AISAAS_DASHBOARD_URL) {
      process.env.AISAAS_BOOTSTRAPPED_URL = process.env.AISAAS_DASHBOARD_URL
    }
    if (!hadCallerToken && process.env.AISAAS_CONTROL_TOKEN) {
      process.env.AISAAS_BOOTSTRAPPED_TOKEN = '1'
    }
  }

  // Auto-discover sibling @aisaaskit/plugin-* packages (e.g. npm install -g, nested aisaaskit wrapper,
  // <cwd>/node_modules/@aisaaskit, NPM_CONFIG_PREFIX / global Node root) and ~/.config/aisaas/plugins
  const here = dirname(fileURLToPath(import.meta.url))
  const autoPluginDirs = discoverSiblingScopedPlugins(here, {
    cwd: process.cwd(),
    execPath: process.execPath,
  })
  const userPluginsDir = join(configRoot, 'plugins')
  if (existsSync(userPluginsDir)) {
    autoPluginDirs.push(userPluginsDir)
  }
  if (autoPluginDirs.length > 0) {
    const existing = process.env.AISAAS_PLUGINS_DIR
      ? process.env.AISAAS_PLUGINS_DIR.split(delimiter).filter(Boolean)
      : []
    const merged = Array.from(new Set([...existing, ...autoPluginDirs]))
    process.env.AISAAS_PLUGINS_DIR = merged.join(delimiter)
  }

  return null
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const bootstrapError = bootstrapGlobalCliEnv(argv)
  if (bootstrapError) {
    const parsed = parseArgv(argv)
    let format: 'human' | 'json' | 'jsonl' = getBooleanFlag(parsed.flags, 'json') ? 'json' : 'human'
    try {
      format = resolveOutputFormat(parsed.flags)
    } catch {
      // keep fallback format
    }
    const errRes = errorResult('cli.bootstrap', bootstrapError)
    if (format === 'json' || format === 'jsonl') {
      process.stdout.write(JSON.stringify(errRes.envelope) + '\n')
    } else {
      process.stdout.write(formatHuman(errRes) + '\n')
    }
    process.exitCode = errRes.exitCode
    return
  }

  const parsedMain = parseArgv(argv)
  let mainFlagsNormalized = true
  try {
    normalizeFlags(parsedMain.flags)
  } catch {
    // Let runCli emit the canonical JSON/human error envelope without entering mcp serve.
    mainFlagsNormalized = false
  }
  if (
    mainFlagsNormalized &&
    parsedMain.positionals[0] === 'mcp' &&
    parsedMain.positionals[1] === 'serve' &&
    !getBooleanFlag(parsedMain.flags, 'help') &&
    !getBooleanFlag(parsedMain.flags, 'dry-run')
  ) {
    const pluginDirs = getArrayFlag(parsedMain.flags, 'plugins-dir')
    await runMcpStdioServer({
      cwd: process.cwd(),
      ...(pluginDirs.length > 0 ? { pluginDirs } : {}),
      runCliFn: (toolArgv, toolOpts) => runCli(toolArgv, toolOpts),
    })
    return
  }
  const policyRefreshEnabled =
    !process.env.CI &&
    process.env.AISAAS_NO_UPDATE_CHECK !== '1' &&
    process.env.NODE_ENV !== 'test' &&
    !getBooleanFlag(parsedMain.flags, 'offline') &&
    !getBooleanFlag(parsedMain.flags, 'dry-run')
  let resolvedFormat: 'human' | 'json' | 'jsonl' = 'human'
  try {
    resolvedFormat = resolveOutputFormat(parsedMain.flags)
  } catch {
    resolvedFormat = 'human'
  }
  const isHumanOutput = resolvedFormat === 'human' && !argv.includes('--jsonl')

  const isHelpOrVersionInvocation =
    argv.length === 0 ||
    getBooleanFlag(parsedMain.flags, 'help') ||
    getBooleanFlag(parsedMain.flags, 'version') ||
    parsedMain.positionals[0] === 'version'

  const out = await runCli(argv, {
    cwd: process.cwd(),
    onStderr: (line) => {
      process.stderr.write(line + '\n')
    },
  })
  if (out.stdout) {
    process.stdout.write(out.stdout)
  }
  const isUpdateCommand = argv[0] === 'update'
  const policyEval =
    policyRefreshEnabled && !isHelpOrVersionInvocation && !isUpdateCommand
      ? evaluateGlobalCliPolicy({
          soloLocal: !hasConfiguredConsoleCredentials({ env: process.env }),
        })
      : null
  if (
    policyRefreshEnabled &&
    isHumanOutput &&
    !isUpdateCommand &&
    !isHelpOrVersionInvocation &&
    Boolean(process.stderr?.isTTY) &&
    policyEval?.banner &&
    !out.stdout.includes('CLI_VERSION_BLOCKED') &&
    !out.stdout.includes('Update recommended:') &&
    !out.stdout.includes('Update available:')
  ) {
    process.stderr.write(`\n${policyEval.banner}\n`)
  }
  process.exitCode = out.exitCode
}

main().catch((err) => {
  process.stderr.write(`Fatal CLI error: ${(err as Error)?.message ?? String(err)}\n`)
  process.exitCode = 1
})
