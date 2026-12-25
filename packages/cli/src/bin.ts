#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { getArrayFlag, getBooleanFlag, parseArgv, resolveOutputFormat } from './core/argv.js'
import {
  applyContextProfileToEnv,
  resolveBootstrapContext,
} from './core/context-store.js'
import { CliExecutionError, errorResult } from './core/envelope.js'
import { formatHuman } from './core/format.js'
import { resolveConfigDir } from './core/paths.js'
import { installSqliteExperimentalWarningFilter } from './core/plugins.js'
import { evaluateGlobalCliPolicy, refreshGlobalCliPolicy } from './core/update-notifier.js'
import { runCli, runMcpStdioServer } from './index.js'

installSqliteExperimentalWarningFilter()

// Gracefully exit when downstream pipes (e.g. `| head`) close stdout early.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'EPIPE') {
    process.exit(0)
  }
  throw err
})

function extractExplicitEnvFlag(argv: readonly string[]): string | undefined {
  let found: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') break
    if (token === '--env' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      found = argv[i + 1].trim()
      i++
    } else if (token.startsWith('--env=')) {
      found = token.slice('--env='.length).trim()
    }
  }
  return found && found.length > 0 ? found : undefined
}

function extractExplicitConsoleEnvFlag(argv: readonly string[]): 'production' | 'sandbox' | undefined {
  let found: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') break
    if (
      (token === '--console-env' || token === '--console_env') &&
      argv[i + 1] &&
      !argv[i + 1].startsWith('-')
    ) {
      found = argv[i + 1].trim()
      i++
    } else if (token.startsWith('--console-env=')) {
      found = token.slice('--console-env='.length).trim()
    } else if (token.startsWith('--console_env=')) {
      found = token.slice('--console_env='.length).trim()
    }
  }
  if (found === 'production' || found === 'sandbox') return found
  return undefined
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

  const explicitEnvFlag = extractExplicitEnvFlag(argv)
  const explicitConsoleEnvRaw =
    extractExplicitConsoleEnvFlag(argv) ??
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

  // Auto-discover sibling @aisaaskit/plugin-* packages (e.g. npm install -g) and ~/.config/aisaas/plugins
  const here = dirname(fileURLToPath(import.meta.url))
  const scopeDir = resolve(here, '..', '..')
  const autoPluginDirs: string[] = []
  try {
    if (existsSync(scopeDir) && statSync(scopeDir).isDirectory()) {
      for (const entry of readdirSync(scopeDir)) {
        if (entry.startsWith('plugin-')) {
          const candidate = resolve(scopeDir, entry)
          if (statSync(candidate).isDirectory()) autoPluginDirs.push(candidate)
        }
      }
    }
  } catch {
    // ignore
  }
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
  if (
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
    process.env.NODE_ENV !== 'test'
  let resolvedFormat: 'human' | 'json' | 'jsonl' = 'human'
  try {
    resolvedFormat = resolveOutputFormat(parsedMain.flags)
  } catch {
    resolvedFormat = 'human'
  }
  const isHumanOutput = resolvedFormat === 'human' && !argv.includes('--jsonl')

  let policyEval = policyRefreshEnabled ? evaluateGlobalCliPolicy() : null
  if (policyRefreshEnabled && policyEval?.stale) {
    const refreshPromise = refreshGlobalCliPolicy({ timeoutMs: 2_000 })
    // On first-ever run (no cache yet) or bare `aisaaskit` help, wait up to 500ms so the user
    // sees live recommended / min_required lines immediately without blocking slow networks.
    if (policyEval.source === 'none' || argv.length === 0) {
      await Promise.race([
        refreshPromise,
        new Promise<void>((r) => {
          const t = setTimeout(r, 500)
          t.unref?.()
        }),
      ])
      policyEval = evaluateGlobalCliPolicy()
    } else {
      void refreshPromise
    }
  }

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
  if (
    policyRefreshEnabled &&
    isHumanOutput &&
    !isUpdateCommand &&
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
