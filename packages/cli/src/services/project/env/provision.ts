import { readFileSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import {
  assertWranglerInstalled,
  CLOUDFLARE_D1_TRANSIENT_RETRY_BACKOFFS_MS,
  createWranglerNotInstalledError,
  isNetworkTransientCloudflareD1Error,
  isTransientCloudflareD1Error,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
  runWranglerWithTransientRetry,
} from '../../../core/wrangler.js'
import {
  D1_ALREADY_EXISTS_RE,
  WRANGLER_ENV_TIMEOUT_MS,
  type PaddleSecretsSyncResult,
} from './types.js'
import {
  formatWranglerErrorTail,
  isPlaceholderD1Id,
  isPlaceholderKvId,
  loadWranglerConfig,
  patchWranglerD1DatabaseId,
  patchWranglerKvNamespaceId,
  resolveExplicitOrDefaultWranglerConfig,
  resolveWranglerEnvArgs,
} from './wrangler-jsonc.js'
import { syncPaddleSecretsToWrangler } from './paddle.js'
export function parseWranglerKvListOutput(output: string): Map<string, string> {
  const map = new Map<string, string>()
  const jsonStart = output.indexOf('[')
  const jsonEnd = output.lastIndexOf(']')
  if (jsonStart < 0 || jsonEnd < jsonStart) return map
  try {
    const parsed = JSON.parse(output.slice(jsonStart, jsonEnd + 1)) as Array<{
      id?: string
      title?: string
    }>
    if (Array.isArray(parsed)) {
      for (const row of parsed) {
        const title = typeof row?.title === 'string' ? row.title.trim() : ''
        const id = typeof row?.id === 'string' ? row.id.trim() : ''
        if (title && id && !isPlaceholderKvId(id)) {
          map.set(title, id)
        }
      }
    }
  } catch {
    // ignore malformed output
  }
  return map
}

export function parseWranglerKvCreateId(output: string): string | null {
  const explicitJson = /"id"\s*:\s*"([a-f0-9]{32})"/i.exec(output)
  if (explicitJson?.[1] && !isPlaceholderKvId(explicitJson[1])) return explicitJson[1]
  const explicitToml = /\bid\s*=\s*['"]([a-f0-9]{32})['"]/i.exec(output)
  if (explicitToml?.[1] && !isPlaceholderKvId(explicitToml[1])) return explicitToml[1]
  for (const m of output.matchAll(/\b([a-f0-9]{32})\b/gi)) {
    if (m[1] && !isPlaceholderKvId(m[1])) return m[1]
  }
  return null
}

export function parseWranglerQueuesListOutput(output: string): Set<string> {
  const queues = new Set<string>()
  const trimmed = output.trim()

  const tryAddFromArray = (arr: unknown[]): void => {
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        queues.add(item.trim())
      } else if (item && typeof item === 'object') {
        const rec = item as { queue_name?: unknown; name?: unknown }
        const name =
          typeof rec.queue_name === 'string'
            ? rec.queue_name.trim()
            : typeof rec.name === 'string'
              ? rec.name.trim()
              : ''
        if (name) queues.add(name)
      }
    }
  }

  // 1. JSON array or object output
  const jsonArrStart = trimmed.indexOf('[')
  const jsonArrEnd = trimmed.lastIndexOf(']')
  if (jsonArrStart >= 0 && jsonArrEnd > jsonArrStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonArrStart, jsonArrEnd + 1)) as unknown
      if (Array.isArray(parsed)) {
        tryAddFromArray(parsed)
        if (queues.size > 0 || trimmed.startsWith('[')) {
          return queues
        }
      }
    } catch {
      // fall through
    }
  }

  const jsonObjStart = trimmed.indexOf('{')
  const jsonObjEnd = trimmed.lastIndexOf('}')
  if (jsonObjStart >= 0 && jsonObjEnd > jsonObjStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonObjStart, jsonObjEnd + 1)) as {
        queues?: unknown
        result?: unknown
      }
      if (Array.isArray(parsed?.queues)) {
        tryAddFromArray(parsed.queues)
        if (queues.size > 0 || trimmed.startsWith('{')) {
          return queues
        }
      }
      if (Array.isArray(parsed?.result)) {
        tryAddFromArray(parsed.result)
        if (queues.size > 0 || trimmed.startsWith('{')) {
          return queues
        }
      }
    } catch {
      // fall through
    }
  }

  // 2. Unicode/ASCII table output (e.g. `│ id │ name │ created_on │ ... │`)
  let nameColIdx = -1
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || (!line.includes('│') && !line.includes('|'))) continue
    if (/^[┌├└─┬┼┴+\-=\s]+$/.test(line)) continue
    const rawCells = line.split(/[│|]/)
    const cells = rawCells
      .slice(1, rawCells.length > 1 ? rawCells.length - 1 : rawCells.length)
      .map((c) => c.trim())
    if (cells.length === 0) continue

    if (nameColIdx < 0) {
      const idx = cells.findIndex((c) => /^(?:name|queue[_ ]?name)$/i.test(c))
      if (idx >= 0) {
        nameColIdx = idx
        continue
      }
    } else if (cells[nameColIdx]) {
      const candidate = cells[nameColIdx]
      if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(candidate)) {
        queues.add(candidate)
      }
    }
  }

  // 3. Key-value fallback (`name: <queue>` / `queue_name: <queue>`)
  for (const match of output.matchAll(/^\s*(?:queue_name|name)\s*:\s*([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})\s*$/gim)) {
    if (match[1]) queues.add(match[1].trim())
  }

  return queues
}

export function parseWranglerD1ListOutput(output: string): Map<string, string> {
  const map = new Map<string, string>()
  const jsonStart = output.indexOf('[')
  if (jsonStart < 0) return map
  try {
    const parsed = JSON.parse(output.slice(jsonStart)) as Array<{
      uuid?: string
      id?: string
      name?: string
    }>
    if (Array.isArray(parsed)) {
      for (const row of parsed) {
        const name = typeof row.name === 'string' ? row.name.trim() : ''
        const uuid = typeof row.uuid === 'string' ? row.uuid.trim() : typeof row.id === 'string' ? row.id.trim() : ''
        if (name && uuid && !isPlaceholderD1Id(uuid)) {
          map.set(name, uuid)
        }
      }
    }
  } catch {
    // ignore malformed output
  }
  return map
}

export function parseWranglerD1CreateId(output: string): string | null {
  const explicitJson = /"database_id"\s*:\s*"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})"/i.exec(output)
  if (explicitJson?.[1] && !isPlaceholderD1Id(explicitJson[1])) return explicitJson[1]
  const explicitToml = /database_id\s*=\s*['"]([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})['"]/i.exec(output)
  if (explicitToml?.[1] && !isPlaceholderD1Id(explicitToml[1])) return explicitToml[1]
  for (const m of output.matchAll(/\b([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/gi)) {
    if (m[1] && !isPlaceholderD1Id(m[1])) return m[1]
  }
  return null
}

export function parseWranglerR2ListOutput(output: string): Set<string> {
  const buckets = new Set<string>()
  const jsonStart = output.indexOf('[')
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(output.slice(jsonStart)) as Array<{ name?: string }>
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item?.name === 'string' && item.name.trim()) {
            buckets.add(item.name.trim())
          }
        }
      }
    } catch {
      // fall through to line parser
    }
  }
  for (const match of output.matchAll(/^\s*name\s*:\s*([a-z0-9][a-z0-9-]{1,62})\s*$/gim)) {
    if (match[1]) buckets.add(match[1].trim())
  }
  return buckets
}
export async function executeEnvProvision(ctx: CommandContext, commandId: string): Promise<CommandResult> {
  const envRaw = ctx.env ?? getStringFlag(ctx.flags, 'env')
  if (envRaw !== 'sandbox' && envRaw !== 'production') {
    throw new CliExecutionError({
      code: 'MISSING_OR_INVALID_ENV',
      category: 'args',
      reason: 'project env provision requires explicit --env <sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project env provision --env sandbox --dry-run --json',
    })
  }
  const env: 'sandbox' | 'production' = envRaw
  const withPaddleSandbox = getBooleanFlag(ctx.flags, 'with-paddle-sandbox')
  const provisionCatalog = getBooleanFlag(ctx.flags, 'provision-catalog')
  const vaultEnvRaw = (getStringFlag(ctx.flags, 'vault-env') ?? 'production').trim().toLowerCase()
  if (withPaddleSandbox && env !== 'sandbox') {
    throw new CliExecutionError({
      code: 'PADDLE_SANDBOX_ENV_MISMATCH',
      category: 'args',
      reason: '--with-paddle-sandbox can only be used with --env sandbox (never production).',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Use `aisaaskit project env secrets-sync --env production --provider paddle --yes` for production Paddle secrets.',
    })
  }
  if (vaultEnvRaw !== 'production' && vaultEnvRaw !== 'sandbox') {
    throw new CliExecutionError({
      code: 'INVALID_VAULT_ENV',
      category: 'args',
      reason: `Invalid --vault-env "${vaultEnvRaw}". Expected "production" or "sandbox".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (env === 'production' && !ctx.yes && !ctx.dryRun) {
    throw new CliExecutionError({
      code: 'CONFIRMATION_REQUIRED',
      category: 'authorization',
      reason: 'Provisioning production Cloudflare resources requires explicit --yes confirmation.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      hint: 'Preview changes first with `aisaaskit project env provision --env production --dry-run --json`, or re-run with `--yes` to apply.',
    })
  }
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const configOverride = getStringFlag(ctx.flags, 'config')
  const resolvedConfig = resolveExplicitOrDefaultWranglerConfig(dir, configOverride)
  if (!resolvedConfig) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_MISSING',
      category: 'args',
      reason: 'Wrangler config (wrangler.jsonc / wrangler.json / wrangler.toml) not found.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolvedConfig.absolute
  const relConfigPath = relative(dir, configPath)
  const parsedConfig = loadWranglerConfig(configPath)
  const hasExplicitMultiEnv = Boolean(parsedConfig.env?.sandbox || parsedConfig.env?.production)
  const hasExplicitEnvBlock = Boolean(parsedConfig.env?.[env])
  const targetCfg = parsedConfig.env?.[env] ?? (!hasExplicitMultiEnv ? parsedConfig : undefined)

  if (!targetCfg) {
    throw new CliExecutionError({
      code: 'TARGET_ENV_NOT_CONFIGURED',
      category: 'args',
      reason: `Environment "${env}" is not defined in ${relConfigPath}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const baseAppName = (parsedConfig.name ?? 'aisaas-app').trim() || 'aisaas-app'
  const workerName = targetCfg.name ?? `${baseAppName}-${env}`
  const kvTitlePrefix = baseAppName.endsWith(`-${env}`) ? baseAppName : `${baseAppName}-${env}`
  const resolvedEnvTarget = resolveWranglerEnvArgs(dir, env, { configPath: configOverride })

  const d1Entries = (targetCfg.d1_databases ?? []).map((entry) => {
    const binding = entry.binding?.trim() || 'DB'
    const databaseName = entry.database_name?.trim() || `${workerName}-${binding.toLowerCase()}`
    const databaseId = entry.database_id?.trim() || ''
    return {
      binding,
      database_name: databaseName,
      database_id: databaseId,
      needs_provision: isPlaceholderD1Id(databaseId),
    }
  })

  const d1ToCreate = d1Entries
    .filter((d) => d.needs_provision)
    .map((d) => ({
      binding: d.binding,
      database_name: d.database_name,
      current_database_id: d.database_id || null,
    }))
  const d1AlreadyConfigured = d1Entries
    .filter((d) => !d.needs_provision)
    .map((d) => ({
      binding: d.binding,
      database_name: d.database_name,
      database_id: d.database_id,
    }))

  const r2ToCreate = (targetCfg.r2_buckets ?? [])
    .map((r) => ({
      binding: r.binding?.trim() || 'STORAGE',
      bucket_name: r.bucket_name?.trim() || '',
    }))
    .filter((r) => r.bucket_name.length > 0)

  const kvEntries = (targetCfg.kv_namespaces ?? []).map((entry) => {
    const binding = entry.binding?.trim() || 'KV'
    const id = entry.id?.trim() || ''
    const title = `${kvTitlePrefix}-${binding.toLowerCase()}`
    return {
      binding,
      title,
      id,
      needs_provision: isPlaceholderKvId(id),
    }
  })

  const kvToCreate = kvEntries
    .filter((k) => k.needs_provision)
    .map((k) => ({
      binding: k.binding,
      title: k.title,
      current_id: k.id || null,
    }))

  const kvAlreadyConfigured = kvEntries
    .filter((k) => !k.needs_provision)
    .map((k) => ({
      binding: k.binding,
      title: k.title,
      id: k.id,
    }))

  const queueMap = new Map<
    string,
    { queue: string; bindings: Set<string>; roles: Set<'producer' | 'consumer'> }
  >()
  for (const producer of targetCfg.queues?.producers ?? []) {
    const queue = producer.queue?.trim() || ''
    if (!queue) continue
    const entry = queueMap.get(queue) ?? {
      queue,
      bindings: new Set<string>(),
      roles: new Set<'producer' | 'consumer'>(),
    }
    if (producer.binding?.trim()) entry.bindings.add(producer.binding.trim())
    entry.roles.add('producer')
    queueMap.set(queue, entry)
  }
  for (const consumer of targetCfg.queues?.consumers ?? []) {
    const queue = consumer.queue?.trim() || ''
    if (!queue) continue
    const entry = queueMap.get(queue) ?? {
      queue,
      bindings: new Set<string>(),
      roles: new Set<'producer' | 'consumer'>(),
    }
    entry.roles.add('consumer')
    queueMap.set(queue, entry)
  }

  const queuesToCreate = Array.from(queueMap.values()).map((q) => {
    const bindings = Array.from(q.bindings)
    return {
      queue: q.queue,
      binding: bindings[0] ?? null,
      bindings,
      roles: Array.from(q.roles),
    }
  })

  if (ctx.dryRun) {
    let paddleSandboxSyncPreview: Omit<PaddleSecretsSyncResult, 'notices'> | undefined
    const dryRunNotices: string[] = []
    if (withPaddleSandbox) {
      const preview = await syncPaddleSecretsToWrangler({
        dir,
        cwd: ctx.cwd,
        env: 'sandbox',
        vaultEnv: vaultEnvRaw,
        configOverride,
        provisionCatalog,
        dryRun: true,
        yes: ctx.yes,
        flags: ctx.flags,
      })
      dryRunNotices.push(...preview.notices)
      const { notices: _n, ...rest } = preview
      paddleSandboxSyncPreview = rest
    }
    const plannedActions = [
      ...d1ToCreate.map(
        (d) =>
          `Ensure/create D1 database "${d.database_name}" (binding ${d.binding}) and patch database_id in ${relConfigPath}`,
      ),
      ...r2ToCreate.map((r) => `Ensure/create R2 bucket "${r.bucket_name}" (binding ${r.binding})`),
      ...kvToCreate.map(
        (k) =>
          `Ensure/create KV namespace "${k.title}" (binding ${k.binding}) and patch id in ${relConfigPath}`,
      ),
      ...queuesToCreate.map(
        (q) =>
          `Ensure/create Cloudflare Queue "${q.queue}"${q.bindings.length > 0 ? ` (bindings: ${q.bindings.join(', ')})` : ` (${q.roles.join('/')})`}`,
      ),
      ...(paddleSandboxSyncPreview
        ? [
            `Sync Paddle Sandbox secrets (${paddleSandboxSyncPreview.synced_keys.join(', ')}) from Console Vault (${vaultEnvRaw}) to Worker via \`wrangler secret bulk\` stdin (zero temp files)`,
          ]
        : []),
    ]
    return okResult(
      commandId,
      {
        env,
        dry_run: true,
        wrangler_config_path: configPath,
        relative_config_path: relConfigPath,
        d1_to_create: d1ToCreate,
        d1_already_configured: d1AlreadyConfigured,
        r2_to_create: r2ToCreate,
        kv_to_create: kvToCreate,
        kv_already_configured: kvAlreadyConfigured,
        queues_to_create: queuesToCreate,
        patched_config: false,
        planned_actions: plannedActions,
        ...(paddleSandboxSyncPreview ? { paddle_sandbox_sync: paddleSandboxSyncPreview } : {}),
      },
      { verdict: 'passed', notices: dryRunNotices },
    )
  }

  const notices: string[] = []
  let retriedAuth = false
  const runWrangler = (args: string[]) => {
    assertWranglerInstalled(dir)
    const res = runWranglerWithAuthFallback(args, {
      cwd: dir,
      timeoutMs: WRANGLER_ENV_TIMEOUT_MS,
    })
    if (res.retriedWithoutApiToken) retriedAuth = true
    if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
      const tail = formatWranglerErrorTail(res.stdout, res.stderr)
      throw createWranglerNotInstalledError(dir, res.error?.message ?? tail)
    }
    return res
  }
  const runWranglerD1WithRetry = async (args: string[]) => {
    assertWranglerInstalled(dir)
    const { res, attempts, retriedTransient } = await runWranglerWithTransientRetry(args, {
      cwd: dir,
      timeoutMs: WRANGLER_ENV_TIMEOUT_MS,
    })
    if (res.retriedWithoutApiToken) retriedAuth = true
    if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
      const tail = formatWranglerErrorTail(res.stdout, res.stderr)
      throw createWranglerNotInstalledError(dir, res.error?.message ?? tail)
    }
    if (retriedTransient && !res.error && !res.signal && res.status === 0) {
      notices.push(
        `Recovered from transient Cloudflare D1 error during \`wrangler ${args.slice(0, 2).join(' ')}\` on attempt ${attempts}.`,
      )
    }
    return res
  }

  const d1Created: Array<{ binding: string; database_name: string; database_id: string }> = []
  const d1Reused: Array<{ binding: string; database_name: string; database_id: string }> = []
  const r2Created: Array<{ binding: string; bucket_name: string }> = []
  const r2Reused: Array<{ binding: string; bucket_name: string }> = []
  const kvProvisioned: Array<{ binding: string; title: string; id: string }> = []
  const kvExisting: Array<{ binding: string; title: string; id: string }> = [
    ...kvAlreadyConfigured,
  ]
  const queuesProvisioned: Array<{
    queue: string
    binding: string | null
    bindings: string[]
    roles: Array<'producer' | 'consumer'>
  }> = []
  const queuesExisting: Array<{
    queue: string
    binding: string | null
    bindings: string[]
    roles: Array<'producer' | 'consumer'>
  }> = []

  let rawConfig = readFileSync(configPath, 'utf8')
  let patchedAny = false

  if (d1ToCreate.length > 0) {
    const listRes = await runWranglerD1WithRetry(['d1', 'list', '--json'])
    if (listRes.error || listRes.signal || listRes.status !== 0) {
      const combinedList = `${listRes.stdout}\n${listRes.stderr}`
      const tail = formatWranglerErrorTail(listRes.stdout, listRes.stderr)
      throw new CliExecutionError({
        code: 'WRANGLER_D1_LIST_FAILED',
        category: 'remote',
        reason: `Failed to list Cloudflare D1 databases (${listRes.signal ? `signal ${listRes.signal}` : `exit ${listRes.status ?? 'error'}`}): ${listRes.error?.message ?? tail}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable:
          !listRes.signal && isNetworkTransientCloudflareD1Error(combinedList, listRes.error),
      })
    }
    const existingD1 = parseWranglerD1ListOutput(listRes.stdout)
    let patchedD1 = false

    for (const item of d1ToCreate) {
      let resolvedUuid = existingD1.get(item.database_name) ?? null
      if (resolvedUuid) {
        d1Reused.push({
          binding: item.binding,
          database_name: item.database_name,
          database_id: resolvedUuid,
        })
      } else {
        const backoffs = CLOUDFLARE_D1_TRANSIENT_RETRY_BACKOFFS_MS
        let attempt = 0
        let claimedExisting = false
        while (true) {
          const createRes = runWrangler(['d1', 'create', item.database_name])
          const combined = `${createRes.stdout}\n${createRes.stderr}`
          if (!createRes.error && !createRes.signal && createRes.status === 0) {
            resolvedUuid = parseWranglerD1CreateId(combined)
            if (!resolvedUuid) {
              const refreshRes = await runWranglerD1WithRetry(['d1', 'list', '--json'])
              if (!refreshRes.error && !refreshRes.signal && refreshRes.status === 0) {
                resolvedUuid =
                  parseWranglerD1ListOutput(refreshRes.stdout).get(item.database_name) ?? null
              }
            }
            if (attempt > 0) {
              notices.push(
                `Recovered from transient Cloudflare D1 error during \`wrangler d1 create\` on attempt ${attempt + 1}.`,
              )
            }
            break
          }

          if (createRes.signal) {
            throw new CliExecutionError({
              code: 'WRANGLER_D1_CREATE_FAILED',
              category: 'remote',
              reason: `Failed to create D1 database "${item.database_name}" (signal ${createRes.signal}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
              retryable: false,
            })
          }

          const isAlreadyExists = D1_ALREADY_EXISTS_RE.test(combined)
          const isTransient = isTransientCloudflareD1Error(combined, createRes.error)
          if (isAlreadyExists || isTransient) {
            const refreshRes = await runWranglerD1WithRetry(['d1', 'list', '--json'])
            if (!refreshRes.error && !refreshRes.signal && refreshRes.status === 0) {
              const refreshedMap = parseWranglerD1ListOutput(refreshRes.stdout)
              const existingUuid = refreshedMap.get(item.database_name) ?? null
              if (existingUuid) {
                resolvedUuid = existingUuid
                claimedExisting = true
                existingD1.set(item.database_name, existingUuid)
                notices.push(
                  `Claimed existing Cloudflare D1 database "${item.database_name}" (${existingUuid}) via \`wrangler d1 list\` after \`wrangler d1 create\` returned ${isAlreadyExists ? 'already-exists' : 'a transient error'}.`,
                )
                break
              }
            }
            if (isTransient && attempt < backoffs.length) {
              await new Promise((resolvePromise) => setTimeout(resolvePromise, backoffs[attempt]!))
              attempt += 1
              continue
            }
          }

          throw new CliExecutionError({
            code: 'WRANGLER_D1_CREATE_FAILED',
            category: 'remote',
            reason: `Failed to create D1 database "${item.database_name}" (exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: isNetworkTransientCloudflareD1Error(combined, createRes.error),
          })
        }

        if (!resolvedUuid) {
          throw new CliExecutionError({
            code: 'WRANGLER_D1_ID_PARSE_FAILED',
            category: 'remote',
            reason: `Created D1 database "${item.database_name}" but could not parse its UUID from Wrangler output.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
        if (claimedExisting) {
          d1Reused.push({
            binding: item.binding,
            database_name: item.database_name,
            database_id: resolvedUuid,
          })
        } else {
          d1Created.push({
            binding: item.binding,
            database_name: item.database_name,
            database_id: resolvedUuid,
          })
        }
      }

      const patch = patchWranglerD1DatabaseId(rawConfig, configPath, {
        env,
        binding: item.binding,
        databaseName: item.database_name,
        hasExplicitEnvBlock,
        newId: resolvedUuid,
      })
      if (patch.patched) {
        rawConfig = patch.content
        patchedD1 = true
        patchedAny = true
      }
    }

    if (patchedD1) {
      writeFileSync(configPath, rawConfig, 'utf8')
    }
  }

  if (r2ToCreate.length > 0) {
    const r2ListRes = runWrangler(['r2', 'bucket', 'list'])
    if (r2ListRes.error || r2ListRes.status !== 0) {
      const tail = formatWranglerErrorTail(r2ListRes.stdout, r2ListRes.stderr)
      throw new CliExecutionError({
        code: 'WRANGLER_R2_LIST_FAILED',
        category: 'remote',
        reason: `Failed to list Cloudflare R2 buckets (exit ${r2ListRes.status ?? 'error'}): ${r2ListRes.error?.message ?? tail}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }
    const existingR2 = parseWranglerR2ListOutput(`${r2ListRes.stdout}\n${r2ListRes.stderr}`)

    for (const item of r2ToCreate) {
      if (existingR2.has(item.bucket_name)) {
        r2Reused.push(item)
        continue
      }
      const createRes = runWrangler(['r2', 'bucket', 'create', item.bucket_name])
      const combined = `${createRes.stdout}\n${createRes.stderr}`
      if (createRes.status === 0) {
        r2Created.push(item)
      } else if (/already\s+exists/i.test(combined)) {
        r2Reused.push(item)
      } else {
        throw new CliExecutionError({
          code: 'WRANGLER_R2_CREATE_FAILED',
          category: 'remote',
          reason: `Failed to create R2 bucket "${item.bucket_name}" (exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: true,
        })
      }
    }
  }

  if (kvToCreate.length > 0) {
    const kvListRes = runWrangler(['kv', 'namespace', 'list'])
    if (kvListRes.error || kvListRes.status !== 0) {
      const tail = formatWranglerErrorTail(kvListRes.stdout, kvListRes.stderr)
      throw new CliExecutionError({
        code: 'WRANGLER_KV_LIST_FAILED',
        category: 'remote',
        reason: `Failed to list Cloudflare KV namespaces (exit ${kvListRes.status ?? 'error'}): ${kvListRes.error?.message ?? tail}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }
    const existingKv = parseWranglerKvListOutput(kvListRes.stdout)
    const findExistingKvId = (
      kvMap: Map<string, string>,
      item: { binding: string; title: string },
    ): string | null => {
      const candidates = [
        item.title,
        `${workerName}-${item.binding}`,
        `${workerName}-${item.binding.toLowerCase()}`,
        `${baseAppName}_${env}-${item.binding}`,
      ]
      for (const candidate of candidates) {
        const exact = kvMap.get(candidate)
        if (exact) return exact
      }
      const lowerCandidates = new Set(candidates.map((c) => c.toLowerCase()))
      for (const [title, id] of kvMap.entries()) {
        if (lowerCandidates.has(title.toLowerCase())) {
          return id
        }
      }
      return null
    }

    let patchedKv = false
    for (const item of kvToCreate) {
      let resolvedId = findExistingKvId(existingKv, item)
      if (resolvedId) {
        kvExisting.push({
          binding: item.binding,
          title: item.title,
          id: resolvedId,
        })
      } else {
        const createRes = runWrangler([
          'kv',
          'namespace',
          'create',
          item.binding,
          ...resolvedEnvTarget.envArgs,
        ])
        const combined = `${createRes.stdout}\n${createRes.stderr}`
        if (createRes.error || createRes.status !== 0) {
          if (/already\s+exists/i.test(combined)) {
            const refreshRes = runWrangler(['kv', 'namespace', 'list'])
            if (refreshRes.status === 0) {
              resolvedId = findExistingKvId(parseWranglerKvListOutput(refreshRes.stdout), item)
            }
          }
          if (resolvedId) {
            kvExisting.push({
              binding: item.binding,
              title: item.title,
              id: resolvedId,
            })
          } else {
            throw new CliExecutionError({
              code: 'WRANGLER_KV_CREATE_FAILED',
              category: 'remote',
              reason: `Failed to create KV namespace "${item.title}" (binding ${item.binding}, exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
              retryable: true,
            })
          }
        } else {
          resolvedId = parseWranglerKvCreateId(combined)
          if (!resolvedId) {
            const refreshRes = runWrangler(['kv', 'namespace', 'list'])
            if (refreshRes.status === 0) {
              resolvedId = findExistingKvId(parseWranglerKvListOutput(refreshRes.stdout), item)
            }
          }
          if (!resolvedId) {
            throw new CliExecutionError({
              code: 'WRANGLER_KV_ID_PARSE_FAILED',
              category: 'remote',
              reason: `Created KV namespace "${item.title}" (binding ${item.binding}) but could not parse its 32-hex ID from Wrangler output.`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
            })
          }
          kvProvisioned.push({
            binding: item.binding,
            title: item.title,
            id: resolvedId,
          })
        }
      }

      const patch = patchWranglerKvNamespaceId(rawConfig, configPath, {
        env,
        binding: item.binding,
        hasExplicitEnvBlock,
        newId: resolvedId,
      })
      if (patch.patched) {
        rawConfig = patch.content
        patchedKv = true
        patchedAny = true
      }
    }

    if (patchedKv) {
      writeFileSync(configPath, rawConfig, 'utf8')
    }
  }

  if (queuesToCreate.length > 0) {
    const queuesListRes = runWrangler(['queues', 'list'])
    if (queuesListRes.error || queuesListRes.status !== 0) {
      const tail = formatWranglerErrorTail(queuesListRes.stdout, queuesListRes.stderr)
      throw new CliExecutionError({
        code: 'WRANGLER_QUEUES_LIST_FAILED',
        category: 'remote',
        reason: `Failed to list Cloudflare Queues (exit ${queuesListRes.status ?? 'error'}): ${queuesListRes.error?.message ?? tail}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
      })
    }
    const existingQueues = parseWranglerQueuesListOutput(
      `${queuesListRes.stdout}\n${queuesListRes.stderr}`,
    )

    for (const item of queuesToCreate) {
      if (existingQueues.has(item.queue)) {
        queuesExisting.push(item)
        continue
      }
      const createRes = runWrangler(['queues', 'create', item.queue])
      const combined = `${createRes.stdout}\n${createRes.stderr}`
      if (createRes.status === 0) {
        queuesProvisioned.push(item)
      } else if (/already\s+exists|queue\s+name\s+is\s+already\s+taken|code:\s*11009/i.test(combined)) {
        queuesExisting.push(item)
      } else {
        throw new CliExecutionError({
          code: 'WRANGLER_QUEUE_CREATE_FAILED',
          category: 'remote',
          reason: `Failed to create Cloudflare Queue "${item.queue}" (exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: true,
        })
      }
    }
  }

  let paddleSandboxSync: Omit<PaddleSecretsSyncResult, 'notices'> | undefined
  if (withPaddleSandbox) {
    const syncRes = await syncPaddleSecretsToWrangler({
      dir,
      cwd: ctx.cwd,
      env: 'sandbox',
      vaultEnv: vaultEnvRaw,
      configOverride,
      provisionCatalog,
      dryRun: false,
      yes: ctx.yes,
      flags: ctx.flags,
    })
    if (syncRes.auth_fallback_used) retriedAuth = true
    for (const n of syncRes.notices) {
      if (!notices.includes(n)) notices.push(n)
    }
    const { notices: _n, ...rest } = syncRes
    paddleSandboxSync = rest
  }

  if (retriedAuth) {
    const authNotice =
      'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.'
    if (!notices.includes(authNotice)) notices.push(authNotice)
  }

  return okResult(
    commandId,
    {
      env,
      dry_run: false,
      wrangler_config_path: configPath,
      relative_config_path: relConfigPath,
      d1_to_create: d1ToCreate,
      d1_created: d1Created,
      d1_reused: d1Reused,
      d1_already_configured: d1AlreadyConfigured,
      r2_to_create: r2ToCreate,
      r2_created: r2Created,
      r2_reused: r2Reused,
      kv_to_create: kvToCreate,
      kv_provisioned: kvProvisioned,
      kv_existing: kvExisting,
      kv_already_configured: kvAlreadyConfigured,
      queues_to_create: queuesToCreate,
      queues_provisioned: queuesProvisioned,
      queues_existing: queuesExisting,
      patched_config: patchedAny,
      retried_without_api_token: retriedAuth,
      ...(paddleSandboxSync ? { paddle_sandbox_sync: paddleSandboxSync } : {}),
    },
    { verdict: 'passed', notices },
  )
}
