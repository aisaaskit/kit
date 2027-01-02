import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import * as nodeUtil from 'node:util'
import { EXIT_CODES, TargetEnvSchema, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import type { VaultResolveResponse } from '../../../core/credential-vault.js'
import { CliExecutionError, okResult, type CommandResult } from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import {
  assertWranglerInstalled,
  createWranglerNotInstalledError,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
} from '../../../core/wrangler.js'
import {
  ENV_DISALLOWED_CONTROL_RE,
  ENV_PLAIN_SAFE_RE,
  PADDLE_CREDENTIAL_KEY_RE,
  PADDLE_PRICE_ID_KEY_RE,
  SECRET_CLASSIFY_RE,
  SECRET_KEY_NAME_RE,
  WRANGLER_ENV_TIMEOUT_MS,
  type EnvStdinOverride,
  type RemoteWorkerSecretListResult,
} from './types.js'
import {
  formatWranglerErrorTail,
  inspectWranglerEnvironments,
  resolveWranglerEnvArgs,
} from './wrangler-jsonc.js'
function parseEnvCompat(content: string): Record<string, string | undefined> {
  const nativeParseEnv = (
    nodeUtil as unknown as { parseEnv?: (raw: string) => Record<string, string | undefined> }
  ).parseEnv
  if (typeof nativeParseEnv === 'function') {
    return nativeParseEnv(content)
  }
  const out: Record<string, string | undefined> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    if (!key) continue
    let val = line.slice(eqIdx + 1).trim()
    if (val.length >= 2) {
      const q = val[0]
      if ((q === "'" || q === '"' || q === '`') && val.endsWith(q)) {
        val = val.slice(1, -1)
        if (q === '"') {
          val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
        }
      } else {
        const hashIdx = val.indexOf(' #')
        if (hashIdx >= 0) val = val.slice(0, hashIdx).trim()
      }
    }
    out[key] = val
  }
  return out
}

export function parseEnvFileEntries(filePath: string): Array<{ key: string; value: string }> {
  if (!existsSync(filePath)) return []
  const content = readFileSync(filePath, 'utf8')
  const parsed = parseEnvCompat(content)
  const entries: Array<{ key: string; value: string }> = []
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      entries.push({ key, value })
    }
  }
  return entries
}
export function isTrackedPaddleKey(key: string): boolean {
  return PADDLE_CREDENTIAL_KEY_RE.test(key) || PADDLE_PRICE_ID_KEY_RE.test(key)
}
let envStdinOverride: EnvStdinOverride = null

/**
 * Test hook to inject a stdin stream or provider for `env set --value-stdin`
 * without mutating fd 0. Pass `null` to restore default `process.stdin`.
 */
export function setEnvStdinForTesting(source: EnvStdinOverride): void {
  envStdinOverride = source
}

async function readReadableStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readSecretFromStdin(): Promise<string> {
  if (typeof envStdinOverride === 'function') {
    return await envStdinOverride()
  }
  if (envStdinOverride !== null) {
    return await readReadableStreamUtf8(envStdinOverride)
  }
  if (process.stdin.isTTY) {
    throw new CliExecutionError({
      code: 'STDIN_IS_TTY',
      category: 'args',
      reason:
        '--value-stdin / --stdin requires piped stdin input (stdin is a TTY). Pipe the secret value via stdin instead of passing it on the command line.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: "Example: printf '%s' \"$SECRET\" | aisaaskit project env set --env sandbox --key MY_SECRET --value-stdin --remote --json",
    })
  }
  return await readReadableStreamUtf8(process.stdin)
}

export function redactSecretFromText(text: string, secret: string): string {
  if (!text || !secret) return text
  return text.split(secret).join('***REDACTED***')
}

export function redactAllSecretsFromText(text: string, secrets: Iterable<string>): string {
  let out = text
  for (const secret of secrets) {
    if (secret) out = redactSecretFromText(out, secret)
  }
  return out
}
export function extractVaultSecretValue(
  vaultRes: VaultResolveResponse | null,
  credKey: string,
  envVarName: string,
): string | null {
  if (!vaultRes) return null
  const fromTop = vaultRes.env_vars?.[envVarName]
  if (typeof fromTop === 'string' && fromTop.trim().length > 0) return fromTop.trim()
  const item = vaultRes.credentials?.[credKey]
  const fromItemEnv = item?.env_vars?.[envVarName]
  if (typeof fromItemEnv === 'string' && fromItemEnv.trim().length > 0) return fromItemEnv.trim()
  const fromPayload = item?.payload?.value
  if (typeof fromPayload === 'string' && fromPayload.trim().length > 0) return fromPayload.trim()
  return null
}
export function parseWranglerSecretListOutput(output: string): string[] {
  const trimmed = output.trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('[')
    const end = trimmed.lastIndexOf(']')
    if (start < 0 || end < start) {
      throw new Error('Expected JSON array from wrangler secret list --format json')
    }
    parsed = JSON.parse(trimmed.slice(start, end + 1))
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Expected JSON array from wrangler secret list --format json')
  }
  const names = new Set<string>()
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim().length > 0) {
      names.add(item.trim())
    } else if (
      item &&
      typeof item === 'object' &&
      typeof (item as { name?: unknown }).name === 'string'
    ) {
      const name = (item as { name: string }).name.trim()
      if (name.length > 0) names.add(name)
    }
  }
  return Array.from(names).sort()
}
export function fetchRemoteWorkerSecretNames(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  configPathOverride?: string,
): RemoteWorkerSecretListResult {
  const target = resolveWranglerEnvArgs(projectDir, env, {
    strictMissingEnv: true,
    configPath: configPathOverride,
  })
  assertWranglerInstalled(projectDir)
  const args = ['secret', 'list', '--format', 'json', ...target.envArgs]
  const res = runWranglerWithAuthFallback(args, {
    cwd: projectDir,
    timeoutMs: WRANGLER_ENV_TIMEOUT_MS,
  })
  if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
    const tail = formatWranglerErrorTail(res.stdout, res.stderr)
    throw createWranglerNotInstalledError(projectDir, res.error?.message ?? tail)
  }
  if (res.error || res.status !== 0) {
    const tail = formatWranglerErrorTail(res.stdout, res.stderr)
    throw new CliExecutionError({
      code: 'WRANGLER_SECRET_LIST_FAILED',
      category: 'remote',
      reason: `Failed to list Cloudflare Worker secrets for "${env}" (exit ${res.status ?? 'error'}): ${res.error?.message ?? tail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }
  let names: string[]
  try {
    names = parseWranglerSecretListOutput(res.stdout)
  } catch (err) {
    throw new CliExecutionError({
      code: 'WRANGLER_SECRET_LIST_PARSE_FAILED',
      category: 'remote',
      reason: `Failed to parse JSON output from \`wrangler secret list --format json\` for "${env}": ${(err as Error).message}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: false,
    })
  }
  return {
    names,
    authFallbackUsed: res.retriedWithoutApiToken,
    command: ['wrangler', ...args],
    workerName: target.workerName,
  }
}
export function parseEnvFileKeys(filePath: string): string[] {
  if (!existsSync(filePath)) return []
  const keys = new Set<string>()
  const content = readFileSync(filePath, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line
    const eqIdx = normalized.indexOf('=')
    if (eqIdx <= 0) continue
    const key = normalized.slice(0, eqIdx).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      keys.add(key)
    }
  }
  return Array.from(keys).sort()
}
export function formatEnvValue(key: string, value: string): string {
  if (ENV_DISALLOWED_CONTROL_RE.test(value)) {
    throw new CliExecutionError({
      code: 'ENV_VALUE_UNREPRESENTABLE',
      category: 'args',
      reason: `Value for "${key}" contains newline or control characters that cannot round-trip losslessly through Node --env-file / util.parseEnv.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Remove newline/control characters for local .env files, or use --remote to push directly to Cloudflare Worker.',
    })
  }

  const candidates: string[] = []
  if (ENV_PLAIN_SAFE_RE.test(value)) {
    candidates.push(value)
  }
  if (!value.includes("'")) {
    candidates.push(`'${value}'`)
  }
  if (!value.includes('"') && !value.includes('\\') && !value.includes('$')) {
    candidates.push(`"${value}"`)
  }
  if (!value.includes('`')) {
    candidates.push(`\`${value}\``)
  }
  if (!value.includes('"') && (value.includes('\\') || value.includes('$'))) {
    candidates.push(`"${value}"`)
  }

  for (const candidate of candidates) {
    const formattedLine = `${key}=${candidate}`
    const parsed = parseEnvCompat(formattedLine)
    if (Object.prototype.hasOwnProperty.call(parsed, key) && parsed[key] === value) {
      return candidate
    }
  }

  throw new CliExecutionError({
    code: 'ENV_VALUE_UNREPRESENTABLE',
    category: 'args',
    reason: `Value for "${key}" cannot round-trip losslessly through Node --env-file / util.parseEnv.`,
    exitCode: EXIT_CODES.INVALID_ARGS,
    hint: 'Avoid combining single quotes, double quotes, and backticks (or incompatible escapes) in a local .env file value, or use --remote to push directly to Cloudflare Worker.',
  })
}

function upsertEnvFileKey(filePath: string, key: string, formattedLine: string): void {
  const existingLines = existsSync(filePath)
    ? readFileSync(filePath, 'utf8').split(/\r?\n/)
    : []
  let replaced = false
  const nextLines = existingLines.map((line) => {
    const trimmed = line.trim()
    const normalized = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIdx = normalized.indexOf('=')
    if (eqIdx > 0 && normalized.slice(0, eqIdx).trim() === key) {
      replaced = true
      return formattedLine
    }
    return line
  })
  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
    nextLines.pop()
  }
  if (!replaced) {
    nextLines.push(formattedLine)
  }
  writeFileSync(filePath, nextLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
  chmodSync(filePath, 0o600)
}

export function extractRequiredEnvKeysFromConfig(projectDir: string): string[] {
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (!existsSync(cfgPath)) return []
  const content = readFileSync(cfgPath, 'utf8')
  const keys = new Set<string>()

  for (const arrMatch of content.matchAll(/(?:requiredEnv|envVars|required_env)\s*:\s*\[([^\]]*)\]/g)) {
    for (const item of arrMatch[1].matchAll(/['"]([A-Z][A-Z0-9_]*)['"]/g)) {
      keys.add(item[1])
    }
  }
  for (const procMatch of content.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
    keys.add(procMatch[1])
  }
  return Array.from(keys).sort()
}
export async function executeEnvSet(ctx: CommandContext, commandId: string): Promise<CommandResult> {
  const env = ctx.env
  if (!env) {
    throw new CliExecutionError({
      code: 'MISSING_REQUIRED_ENV',
      category: 'args',
      reason: 'env set requires explicit --env <local|sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const remote = getBooleanFlag(ctx.flags, 'remote')
  const valueStdin = getBooleanFlag(ctx.flags, 'value-stdin') || getBooleanFlag(ctx.flags, 'stdin')

  if (remote && env === 'local') {
    throw new CliExecutionError({
      code: 'REMOTE_NOT_SUPPORTED_FOR_LOCAL',
      category: 'args',
      reason: 'env set --remote is only supported with --env sandbox or --env production.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  let key = getStringFlag(ctx.flags, 'key')
  let value = getStringFlag(ctx.flags, 'value')

  if (!key && ctx.positionals[0]) {
    const eqIdx = ctx.positionals[0].indexOf('=')
    if (eqIdx > 0 && value === undefined) {
      key = ctx.positionals[0].slice(0, eqIdx)
      value = ctx.positionals[0].slice(eqIdx + 1)
    } else {
      key = ctx.positionals[0]
      if (value === undefined && ctx.positionals[1] !== undefined) {
        value = ctx.positionals[1]
      }
    }
  }

  if (!key || !SECRET_KEY_NAME_RE.test(key)) {
    throw new CliExecutionError({
      code: 'INVALID_SECRET_KEY',
      category: 'args',
      reason: `Invalid secret key "${key ?? ''}". Must match /^[A-Z][A-Z0-9_]*$/.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (valueStdin && value !== undefined) {
    throw new CliExecutionError({
      code: 'CONFLICTING_SECRET_INPUT',
      category: 'args',
      reason: 'Pass either --value or --value-stdin / --stdin, not both.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (valueStdin) {
    const rawStdin = await readSecretFromStdin()
    value = rawStdin.replace(/\r?\n$/, '')
  }

  if (value === undefined || value.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_SECRET_VALUE',
      category: 'args',
      reason: 'Secret --value (or --value-stdin / --stdin) must be a non-empty string.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (remote && /[\r\n]/.test(value)) {
    throw new CliExecutionError({
      code: 'INVALID_SECRET_VALUE',
      category: 'args',
      reason: 'Secret --value (or --value-stdin / --stdin) must be a non-empty single-line string.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const configOverride = getStringFlag(ctx.flags, 'config')
  const envFile = resolve(dir, `.env.${env}`)

  const resolvedRemoteTarget =
    env !== 'local'
      ? resolveWranglerEnvArgs(dir, env, {
          strictMissingEnv: remote && !ctx.dryRun,
          configPath: configOverride,
        })
      : null

  const cloudflarePlan =
    env !== 'local' && resolvedRemoteTarget
      ? {
          worker_name: resolvedRemoteTarget.workerName,
          command: ['wrangler', 'secret', 'put', key, ...resolvedRemoteTarget.envArgs],
        }
      : null

  if (remote && env !== 'local') {
    if (ctx.dryRun) {
      return okResult(
        commandId,
        {
          env,
          key,
          masked: '***',
          value_masked: '***REDACTED***',
          value_length: value.length,
          dry_run: true,
          updated: false,
          remote: true,
          remote_pushed: false,
          auth_fallback_used: false,
          cloudflare_plan: cloudflarePlan,
        },
        { verdict: 'passed' },
      )
    }

    if (env === 'production' && !ctx.yes) {
      throw new CliExecutionError({
        code: 'CONFIRMATION_REQUIRED',
        category: 'authorization',
        reason:
          'Pushing a remote Cloudflare Worker secret to production requires explicit --yes confirmation.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Pass --dry-run to preview or --yes to confirm pushing the secret to production.',
      })
    }

    assertWranglerInstalled(dir)
    const envArgs = resolvedRemoteTarget?.envArgs ?? ['--env', env]
    const putRes = runWranglerWithAuthFallback(['secret', 'put', key, ...envArgs], {
      cwd: dir,
      input: `${value}\n`,
      timeoutMs: WRANGLER_ENV_TIMEOUT_MS,
    })

    if ((putRes.error || putRes.status !== 0) && isWranglerMissingResult(putRes)) {
      const safeDetail = redactSecretFromText(
        putRes.error?.message ?? formatWranglerErrorTail(putRes.stdout, putRes.stderr),
        value,
      )
      throw createWranglerNotInstalledError(dir, safeDetail)
    }

    if (putRes.error || putRes.status !== 0) {
      const safeTail = redactSecretFromText(
        putRes.error?.message ?? formatWranglerErrorTail(putRes.stdout, putRes.stderr),
        value,
      )
      throw new CliExecutionError({
        code: 'WRANGLER_SECRET_PUT_FAILED',
        category: 'remote',
        reason: `Failed to push Cloudflare Worker secret "${key}" to "${env}" (exit ${putRes.status ?? 'error'}): ${safeTail}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }

    const notices: string[] = []
    if (putRes.retriedWithoutApiToken) {
      notices.push(
        'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
      )
    }

    return okResult(
      commandId,
      {
        env,
        key,
        masked: '***',
        value_masked: '***REDACTED***',
        value_length: value.length,
        dry_run: false,
        updated: true,
        remote: true,
        remote_pushed: true,
        auth_fallback_used: putRes.retriedWithoutApiToken,
        cloudflare_plan: cloudflarePlan,
      },
      { verdict: 'passed', notices },
    )
  }

  const formattedValue = formatEnvValue(key, value)
  const formattedLine = `${key}=${formattedValue}`

  if (!ctx.dryRun) {
    upsertEnvFileKey(envFile, key, formattedLine)
  }

  return okResult(
    commandId,
    {
      env,
      key,
      masked: '***',
      value_masked: '***REDACTED***',
      value_length: value.length,
      env_file: envFile,
      file_mode: '0600',
      dry_run: ctx.dryRun,
      updated: !ctx.dryRun,
      remote: false,
      remote_pushed: false,
      auth_fallback_used: false,
      cloudflare_plan: cloudflarePlan,
    },
    { verdict: 'passed' },
  )
}
export function executeEnvSecretsList(ctx: CommandContext, commandId: string): CommandResult {
  const envRaw = getStringFlag(ctx.flags, 'env')
  let envFilter: TargetEnv | undefined
  if (envRaw !== undefined) {
    const parsed = TargetEnvSchema.safeParse(envRaw)
    if (!parsed.success) {
      throw new CliExecutionError({
        code: 'INVALID_ENV',
        category: 'args',
        reason: `Invalid --env "${envRaw}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    envFilter = parsed.data
  }

  const remote = getBooleanFlag(ctx.flags, 'remote')
  if (remote && (!envFilter || envFilter === 'local')) {
    throw new CliExecutionError({
      code: 'REMOTE_REQUIRES_TARGET_ENV',
      category: 'args',
      reason: 'env secrets --remote requires explicit --env sandbox or --env production.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project env secrets --env sandbox --remote --json',
    })
  }

  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const configOverride = getStringFlag(ctx.flags, 'config')
  const envFileCandidates: Array<{ file: string; env: string }> = [
    { file: '.env', env: 'local' },
    { file: '.env.local', env: 'local' },
    { file: '.env.dev', env: 'local' },
    { file: '.env.sandbox', env: 'sandbox' },
    { file: '.env.production', env: 'production' },
  ]

  const sources: Array<{ source: string; env: string; keys: string[] }> = []
  const allKeys = new Set<string>()

  for (const candidate of envFileCandidates) {
    if (envFilter && candidate.env !== envFilter) continue
    const fullPath = resolve(dir, candidate.file)
    if (!existsSync(fullPath)) continue
    const keys = parseEnvFileKeys(fullPath)
    sources.push({ source: candidate.file, env: candidate.env, keys })
    for (const k of keys) allKeys.add(k)
  }

  const { configPath, environments } = inspectWranglerEnvironments(dir, configOverride)
  if (configPath) {
    for (const envSummary of environments) {
      if (envFilter && envSummary.env !== envFilter) continue
      const secretLikeKeys = envSummary.vars_keys.filter((k) => SECRET_CLASSIFY_RE.test(k))
      if (secretLikeKeys.length > 0) {
        sources.push({
          source: `${relative(dir, configPath)}#env.${envSummary.env}`,
          env: envSummary.env,
          keys: secretLikeKeys,
        })
        for (const k of secretLikeKeys) allKeys.add(k)
      }
    }
  }

  const notices: string[] = []
  let remoteSecretNames: string[] | undefined
  let remoteSecretsChecked = false
  let authFallbackUsed = false

  if (remote && (envFilter === 'sandbox' || envFilter === 'production')) {
    const remoteRes = fetchRemoteWorkerSecretNames(dir, envFilter, configOverride)
    remoteSecretNames = remoteRes.names
    remoteSecretsChecked = true
    authFallbackUsed = remoteRes.authFallbackUsed
    sources.push({
      source: `cloudflare:worker:${envFilter}:secrets`,
      env: envFilter,
      keys: remoteSecretNames,
    })
    for (const k of remoteSecretNames) allKeys.add(k)
    if (authFallbackUsed) {
      notices.push(
        'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
      )
    }
  } else if (!remote && (envFilter === 'sandbox' || envFilter === 'production')) {
    notices.push(
      `Remote Cloudflare Worker secrets were not queried for env "${envFilter}"; pass --remote to list remote secret key names.`,
    )
  }

  const sortedKeys = Array.from(allKeys).sort()
  return okResult(
    commandId,
    {
      dir,
      env: envFilter ?? 'all',
      values_masked: true,
      count: sortedKeys.length,
      keys: sortedKeys,
      sources,
      remote_secrets_checked: remoteSecretsChecked,
      ...(remoteSecretNames !== undefined ? { remote_secret_names: remoteSecretNames } : {}),
      ...(remoteSecretsChecked ? { auth_fallback_used: authFallbackUsed } : {}),
    },
    { notices },
  )
}
