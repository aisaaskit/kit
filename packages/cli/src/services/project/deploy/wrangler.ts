import { existsSync, readFileSync } from 'node:fs'
import { posix, relative, resolve } from 'node:path'
import { EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import { CliExecutionError } from '../../../core/envelope.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import {
  assertWranglerInstalled,
  createWranglerNotInstalledError,
  isCloudflareAuthFailure,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
  stripJsoncCommentsAndTrailingCommasLight,
  stripTomlCommentOutsideStrings,
} from '../../../core/wrangler.js'
import {
  formatWranglerErrorTail,
  getWranglerExplicitEnvPreflightWarning,
  inspectWranglerEnvironments,
  inspectWranglerNamedEnvBlocks,
} from '../env/index.js'
import {
  DEFAULT_WRANGLER_DEPLOY_RETRY_BACKOFF_MS,
  DEFAULT_WRANGLER_DEPLOY_TIMEOUT_MS,
  type RemoteWorkerDeployment,
} from './types.js'
import {
  collectDefaultDeploySecrets,
  readConfiguredProjectMeta,
  redactShipText,
} from './shared.js'

function isWorkersDevUrl(raw: string): boolean {
  const host =
    raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0]
      ?.replace(/:\d+$/, '') ?? ''
  return host.endsWith('.workers.dev')
}

function normalizeCustomDomainUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    const host = u.hostname.toLowerCase()
    if (!host.includes('.') || host === 'developers.cloudflare.com' || host.endsWith('.workers.dev')) {
      return null
    }
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function countBracketDeltaOutsideStrings(segment: string): number {
  let delta = 0
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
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
    if (ch === '[') delta++
    else if (ch === ']') delta--
  }
  return delta
}

function extractTomlInlineCustomDomains(buf: string): string[] {
  const out: string[] = []
  const tomlRouteRe =
    /\{[^{}]*\bpattern\s*=\s*["']([^"']+)["'][^{}]*\bcustom_domain\s*=\s*true\b[^{}]*\}|\{[^{}]*\bcustom_domain\s*=\s*true\b[^{}]*\bpattern\s*=\s*["']([^"']+)["'][^{}]*\}/g
  for (const m of buf.matchAll(tomlRouteRe)) {
    const pattern = (m[1] ?? m[2] ?? '').trim().replace(/\/\*$/, '')
    const norm = normalizeCustomDomainUrl(pattern)
    if (norm) out.push(norm)
  }
  return out
}

export function readWranglerCustomDomainUrl(configPath: string | null, env: TargetEnv): string | null {
  if (env !== 'production' || !configPath || !existsSync(configPath)) return null
  try {
    const raw = readFileSync(configPath, 'utf8')
    if (configPath.toLowerCase().endsWith('.toml')) {
      const cleanRaw = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
      let hasAnyEnvBlock = false
      let currentSection: string | null = null
      let arrayRouteScope: 'top' | 'production' | 'other' | null = null
      let currentTableRoute: { pattern?: string; customDomain?: boolean } | null = null
      let inlineArrayScope: 'top' | 'production' | null = null
      let inlineArrayDepth = 0
      let inlineArrayBuf = ''
      const topLevelMatches: string[] = []
      const productionMatches: string[] = []

      const pushToScope = (scope: 'top' | 'production', url: string) => {
        if (scope === 'production') productionMatches.push(url)
        else topLevelMatches.push(url)
      }

      const flushTableRoute = () => {
        if (
          (arrayRouteScope === 'top' || arrayRouteScope === 'production') &&
          currentTableRoute?.customDomain === true &&
          currentTableRoute.pattern
        ) {
          const norm = normalizeCustomDomainUrl(currentTableRoute.pattern.trim().replace(/\/\*$/, ''))
          if (norm) pushToScope(arrayRouteScope, norm)
        }
        currentTableRoute = null
      }

      const flushInlineArray = () => {
        if (inlineArrayScope && inlineArrayBuf) {
          for (const url of extractTomlInlineCustomDomains(inlineArrayBuf)) {
            pushToScope(inlineArrayScope, url)
          }
        }
        inlineArrayScope = null
        inlineArrayDepth = 0
        inlineArrayBuf = ''
      }

      for (const rawLine of cleanRaw.split(/\r?\n/)) {
        const line = stripTomlCommentOutsideStrings(rawLine).trim()
        if (!line) continue

        if (inlineArrayScope) {
          inlineArrayBuf += ` ${line}`
          inlineArrayDepth += countBracketDeltaOutsideStrings(line)
          if (inlineArrayDepth <= 0) {
            flushInlineArray()
          }
          continue
        }

        const arrayHeaderMatch = /^\[\[\s*([^\]]+?)\s*\]\]$/.exec(line)
        if (arrayHeaderMatch) {
          flushTableRoute()
          const section = arrayHeaderMatch[1]!.replace(/\s*\.\s*/g, '.').trim()
          currentSection = section
          if (/^env\./.test(section)) hasAnyEnvBlock = true
          if (section === 'env.production.routes') {
            arrayRouteScope = 'production'
            currentTableRoute = {}
          } else if (section === 'routes') {
            arrayRouteScope = 'top'
            currentTableRoute = {}
          } else {
            arrayRouteScope = 'other'
          }
          continue
        }

        const headerMatch = /^\[\s*([^\]]+?)\s*\]$/.exec(line)
        if (headerMatch) {
          flushTableRoute()
          arrayRouteScope = null
          const section = headerMatch[1]!.replace(/\s*\.\s*/g, '.').trim()
          currentSection = section
          if (/^env\./.test(section)) hasAnyEnvBlock = true
          continue
        }

        if (arrayRouteScope === 'top' || arrayRouteScope === 'production') {
          currentTableRoute ??= {}
          const patternMatch = /^pattern\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line)
          if (patternMatch) {
            currentTableRoute.pattern = patternMatch[1] ?? patternMatch[2]
            continue
          }
          const customMatch = /^custom_domain\s*=\s*(true|false)\b/.exec(line)
          if (customMatch) {
            currentTableRoute.customDomain = customMatch[1] === 'true'
            continue
          }
          continue
        }

        if (currentSection === null && /^env\s*\./.test(line)) {
          hasAnyEnvBlock = true
          const dottedProdRoutes = /^env\s*\.\s*production\s*\.\s*routes\s*=\s*(\[.*)$/.exec(line)
          if (dottedProdRoutes) {
            const rhs = dottedProdRoutes[1]!
            const depth = countBracketDeltaOutsideStrings(rhs)
            if (depth <= 0) {
              for (const url of extractTomlInlineCustomDomains(rhs)) pushToScope('production', url)
            } else {
              inlineArrayScope = 'production'
              inlineArrayDepth = depth
              inlineArrayBuf = rhs
            }
            continue
          }
          const dottedProdRoute = /^env\s*\.\s*production\s*\.\s*route\s*=\s*(\{.*)$/.exec(line)
          if (dottedProdRoute) {
            for (const url of extractTomlInlineCustomDomains(dottedProdRoute[1]!)) {
              pushToScope('production', url)
            }
            continue
          }
        }

        const activeScope: 'top' | 'production' | null =
          currentSection === null
            ? 'top'
            : currentSection === 'env.production'
              ? 'production'
              : null
        if (!activeScope) continue

        const routesMatch = /^routes\s*=\s*(\[.*)$/.exec(line)
        if (routesMatch) {
          const rhs = routesMatch[1]!
          const depth = countBracketDeltaOutsideStrings(rhs)
          if (depth <= 0) {
            for (const url of extractTomlInlineCustomDomains(rhs)) pushToScope(activeScope, url)
          } else {
            inlineArrayScope = activeScope
            inlineArrayDepth = depth
            inlineArrayBuf = rhs
          }
          continue
        }

        const singleRouteMatch = /^route\s*=\s*(\{.*)$/.exec(line)
        if (singleRouteMatch) {
          for (const url of extractTomlInlineCustomDomains(singleRouteMatch[1]!)) {
            pushToScope(activeScope, url)
          }
        }
      }

      flushTableRoute()
      flushInlineArray()

      const matches = hasAnyEnvBlock ? productionMatches : topLevelMatches
      if (matches.length === 0) return null
      return matches.find((u) => !/^https:\/\/www\./i.test(u)) ?? matches[0] ?? null
    }

    // JSON / JSONC: strip comments and trailing commas first, then scope strictly to env.production.routes
    const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommasLight(raw)) as Record<
      string,
      unknown
    >
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const envObj =
      parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)
        ? (parsed.env as Record<string, unknown>)
        : null
    const hasEnvBlocks = Boolean(envObj && Object.keys(envObj).length > 0)
    const targetScope = hasEnvBlocks
      ? envObj?.production && typeof envObj.production === 'object' && !Array.isArray(envObj.production)
        ? (envObj.production as Record<string, unknown>)
        : null
      : parsed
    if (!targetScope) return null

    const rawRoutes = Array.isArray(targetScope.routes)
      ? targetScope.routes
      : targetScope.route && typeof targetScope.route === 'object' && !Array.isArray(targetScope.route)
        ? [targetScope.route]
        : []
    const matches: string[] = []
    for (const item of rawRoutes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      if (rec.custom_domain !== true || typeof rec.pattern !== 'string') continue
      const pattern = rec.pattern.trim().replace(/\/\*$/, '')
      const norm = normalizeCustomDomainUrl(pattern)
      if (norm) matches.push(norm)
    }
    if (matches.length === 0) return null
    return matches.find((u) => !/^https:\/\/www\./i.test(u)) ?? matches[0] ?? null
  } catch {
    return null
  }
}

export function parseWranglerDeployOutput(
  output: string,
  opts?: { env?: TargetEnv; preferredDomain?: string | null },
): {
  versionId: string | null
  deployedUrl: string | null
} {
  const versionMatch = output.match(/Current\s+Version\s+ID:\s*([0-9a-f-]{8,})/i)
  const versionId = versionMatch?.[1]?.trim() ?? null

  const urlCandidates: string[] = []
  const customDomainCandidates: string[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    const urlMatch = line.match(/^(https:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[^\s]*)?)$/)
    if (urlMatch?.[1]) {
      const cleaned = urlMatch[1].replace(/\/$/, '')
      if (!cleaned.includes('developers.cloudflare.com')) {
        urlCandidates.push(cleaned)
        if (!isWorkersDevUrl(cleaned)) {
          customDomainCandidates.push(cleaned)
        }
      }
      continue
    }
    // Wrangler prints custom domain routes as: "listvaro.com (custom domain)"
    const customDomainMatch = line.match(
      /^([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?:\/\*?)?\s+\((?:custom domain|zone name:[^)]+)\)$/i,
    )
    if (customDomainMatch?.[1]) {
      const norm = normalizeCustomDomainUrl(customDomainMatch[1])
      if (norm && !customDomainCandidates.includes(norm)) {
        customDomainCandidates.push(norm)
      }
    }
  }
  if (urlCandidates.length === 0) {
    const fallbackMatches = output.match(/https:\/\/[a-zA-Z0-9.-]+\.workers\.dev/g) ?? []
    for (const u of fallbackMatches) urlCandidates.push(u)
  }

  const targetEnv = opts?.env
  if (targetEnv === 'sandbox') {
    const deployedUrl = urlCandidates[0] ?? customDomainCandidates[0] ?? null
    return { versionId, deployedUrl }
  }

  const preferredCustomUrl = normalizeCustomDomainUrl(opts?.preferredDomain)
  if (customDomainCandidates.length > 0) {
    if (preferredCustomUrl) {
      const exact = customDomainCandidates.find(
        (u) => u.toLowerCase() === preferredCustomUrl.toLowerCase(),
      )
      if (exact) return { versionId, deployedUrl: exact }
    }
    const apexPreferred =
      customDomainCandidates.find((u) => !/^https:\/\/www\./i.test(u)) ?? customDomainCandidates[0]
    return { versionId, deployedUrl: apexPreferred ?? null }
  }

  if (targetEnv === 'production' && preferredCustomUrl) {
    return { versionId, deployedUrl: preferredCustomUrl }
  }

  const deployedUrl = urlCandidates[0] ?? null
  return { versionId, deployedUrl }
}

const WRANGLER_DEPLOY_TRANSIENT_RE =
  /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|No internet connection or network connectivity problems|Cloudflare auth server could not be reached|socket hang up|EAI_AGAIN/i

const WRANGLER_DEPLOY_NON_TRANSIENT_RE =
  /authentication\s+error|invalid\s+(?:access|api)\s+token|\[code:\s*10000\]|syntax\s*error|parse\s*error|missing\s+binding|invalid\s+binding|exceeded.*size|script.*too\s+large|bundle.*size|size\s+limit|invalid\s+configuration/i

export function resolveWranglerDeployTimeoutMs(): number {
  const raw = process.env.AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed)
    }
  }
  return DEFAULT_WRANGLER_DEPLOY_TIMEOUT_MS
}

export function isTransientWranglerDeployError(output: string, error?: Error): boolean {
  const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  const combined = [output, error?.message ?? '', errCode].filter(Boolean).join('\n')
  if (!combined.trim()) return false
  if (isCloudflareAuthFailure(combined) || WRANGLER_DEPLOY_NON_TRANSIENT_RE.test(combined)) {
    return false
  }
  return errCode === 'ETIMEDOUT' || WRANGLER_DEPLOY_TRANSIENT_RE.test(combined)
}

export async function executeWranglerDeploy(
  dir: string,
  env: TargetEnv,
  configPathOverride?: string,
  deploymentMessage?: string,
): Promise<{
  versionId: string | null
  deployedUrl: string | null
  command: string
  retriedWithoutApiToken: boolean
  retriedTransientNetwork: boolean
}> {
  const target = resolveWranglerDeploymentTarget(dir, env, configPathOverride)
  const args = ['deploy', ...target.envArgs, ...(deploymentMessage ? ['--message', deploymentMessage] : [])]
  const timeoutMs = resolveWranglerDeployTimeoutMs()

  let attempt = 0
  let res = runWranglerWithAuthFallback(args, { cwd: dir, timeoutMs })
  let combined = `${res.stdout}\n${res.stderr}`

  if (
    !deploymentMessage &&
    (res.error || res.status !== 0) &&
    !isWranglerMissingResult(res) &&
    isTransientWranglerDeployError(combined, res.error)
  ) {
    await new Promise((r) => setTimeout(r, DEFAULT_WRANGLER_DEPLOY_RETRY_BACKOFF_MS))
    attempt = 1
    res = runWranglerWithAuthFallback(args, { cwd: dir, timeoutMs })
    combined = `${res.stdout}\n${res.stderr}`
  }

  if (res.error || res.status !== 0) {
    const deploySecrets = collectDefaultDeploySecrets()
    const formattedTail = redactShipText(formatWranglerErrorTail(res.stdout, res.stderr), deploySecrets)
    const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    const errMsg = res.error?.message ? redactShipText(res.error.message, deploySecrets) : undefined
    const reasonDetail = timedOut
      ? formattedTail
        ? `timed out after ${timeoutMs}ms (${errMsg}) — ${formattedTail}`
        : `timed out after ${timeoutMs}ms (${errMsg ?? 'ETIMEDOUT'})`
      : formattedTail || errMsg || `wrangler exited with status ${res.status ?? 1}`
    throw new CliExecutionError({
      code: 'WRANGLER_DEPLOY_FAILED',
      category: 'remote',
      reason: redactShipText(
        `wrangler deploy failed (exit ${res.status ?? 'error'}): ${reasonDetail}`,
        deploySecrets,
      ),
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: timedOut || isTransientWranglerDeployError(combined, res.error),
      data: {
        env,
        exit_status: res.status ?? null,
        retried_without_api_token: res.retriedWithoutApiToken,
        attempts: attempt + 1,
        timeout_ms: timeoutMs,
        ...(timedOut ? { timed_out: true } : {}),
        output_tail: formattedTail,
      },
    })
  }

  const preferredDomain =
    env === 'production'
      ? (readConfiguredProjectMeta(dir, env).domain ??
          readWranglerCustomDomainUrl(target.configPath, env))
      : null
  const parsed = parseWranglerDeployOutput(combined, { env, preferredDomain })
  return {
    versionId: parsed.versionId,
    deployedUrl: parsed.deployedUrl,
    command: res.command.join(' '),
    retriedWithoutApiToken: res.retriedWithoutApiToken,
    retriedTransientNetwork: attempt > 0,
  }
}

const UNSUPPORTED_JSON_FLAG_RE =
  /unknown\s+argument(?:s)?:\s*json|unexpected\s+argument.*--json|invalid\s+option.*--json|unrecognized\s+option.*--json/i

export function stripAnsiCodes(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

export function cleanOptionalText(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  if (!trimmed || trimmed === '-' || trimmed === '—' || trimmed.toLowerCase() === 'n/a') {
    return null
  }
  return trimmed
}

function extractVersionIdFromValue(raw: string): string | null {
  const cleaned = raw.trim()
  if (!cleaned || cleaned === '-') return null
  // Handle "(100%) <version-id>" or "100% <version-id>"
  const pctMatch = cleaned.match(/\(?\d+(?:\.\d+)?%\)?\s+([0-9a-zA-Z_-]{6,})/)
  if (pctMatch?.[1]) return pctMatch[1]
  // Handle UUID anywhere in the value
  const uuidMatch = cleaned.match(
    /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i,
  )
  if (uuidMatch?.[1]) return uuidMatch[1]
  const firstToken = cleaned.split(/\s+/)[0]
  return firstToken && firstToken.length >= 4 ? firstToken : null
}

export function tryParseJsonPayload(cleaned: string): unknown | undefined {
  const trimmed = cleaned.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    const lines = cleaned.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const lineTrim = lines[i]!.trimStart()
      if (!lineTrim.startsWith('[') && !lineTrim.startsWith('{')) continue
      const candidate = lines.slice(i).join('\n').trim()
      const closeChar = lineTrim.startsWith('[') ? ']' : '}'
      const lastClose = candidate.lastIndexOf(closeChar)
      if (lastClose <= 0) continue
      try {
        return JSON.parse(candidate.slice(0, lastClose + 1))
      } catch {
        // continue scanning
      }
    }
    return undefined
  }
}

export function extractJsonDeploymentArray(parsed: unknown): Record<string, unknown>[] | null {
  const pickArray = (v: unknown): unknown[] | null => {
    if (Array.isArray(v)) return v
    if (!v || typeof v !== 'object') return null
    const obj = v as Record<string, unknown>
    for (const key of ['deployments', 'items', 'data']) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[]
    }
    if (obj.result !== undefined) {
      return pickArray(obj.result)
    }
    return null
  }
  const arr = pickArray(parsed)
  if (!arr) return null
  return arr.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
}

function finalizeRemoteDeployments(
  rawEntries: Array<RemoteWorkerDeployment & { _explicitActive?: boolean }>,
  opts?: { defaultOldestFirst?: boolean },
): RemoteWorkerDeployment[] {
  if (rawEntries.length === 0) return []
  const indexed = rawEntries.map((entry, idx) => ({
    entry,
    idx,
    ts: entry.created_on ? Date.parse(entry.created_on) : Number.NaN,
  }))
  const hasAnyValidTs = indexed.some((x) => Number.isFinite(x.ts))
  if (hasAnyValidTs) {
    indexed.sort((a, b) => {
      const aValid = Number.isFinite(a.ts)
      const bValid = Number.isFinite(b.ts)
      if (aValid && bValid && b.ts !== a.ts) return b.ts - a.ts
      if (aValid && !bValid) return -1
      if (!aValid && bValid) return 1
      return opts?.defaultOldestFirst ? b.idx - a.idx : a.idx - b.idx
    })
  } else if (opts?.defaultOldestFirst) {
    indexed.reverse()
  }

  const hasExplicitActiveTrue = indexed.some((x) => x.entry._explicitActive && x.entry.active)
  return indexed.map((x, position) => ({
    id: x.entry.id,
    version_id: x.entry.version_id,
    created_on: x.entry.created_on,
    author: x.entry.author,
    source: x.entry.source,
    active: hasExplicitActiveTrue ? Boolean(x.entry._explicitActive && x.entry.active) : position === 0,
  }))
}

function parseTableDeployments(
  cleaned: string,
): Array<RemoteWorkerDeployment & { _explicitActive?: boolean }> | null {
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const sepRe = /[│|]/
  const tableLines = lines.filter((l) => sepRe.test(l))
  if (tableLines.length < 2) return null

  const splitCells = (line: string): string[] => {
    const trimmed = line.replace(/^[│|]/, '').replace(/[│|]$/, '')
    return trimmed.split(/[│|]/).map((c) => c.trim())
  }
  const isDividerRow = (cells: string[]): boolean =>
    cells.length > 0 && cells.every((c) => /^[-─━=+:\s]*$/.test(c))

  let headerIdx = -1
  let headerKeys: Array<'id' | 'version_id' | 'created_on' | 'author' | 'source' | 'active' | null> = []
  for (let i = 0; i < tableLines.length; i++) {
    const cells = splitCells(tableLines[i]!)
    if (isDividerRow(cells)) continue
    const mapped = cells.map((c) => {
      const norm = c.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (norm === 'id' || norm === 'deployment id' || norm === 'deployment') return 'id' as const
      if (norm === 'version id' || norm === 'version' || norm === 'versions' || norm === 'version s') {
        return 'version_id' as const
      }
      if (norm === 'created on' || norm === 'created' || norm === 'timestamp' || norm === 'date') {
        return 'created_on' as const
      }
      if (norm === 'author' || norm === 'author email' || norm === 'email') return 'author' as const
      if (norm === 'source') return 'source' as const
      if (norm === 'active' || norm === 'status') return 'active' as const
      return null
    })
    const matchedCount = mapped.filter(Boolean).length
    if (matchedCount >= 2 && (mapped.includes('id') || mapped.includes('version_id'))) {
      headerIdx = i
      headerKeys = mapped
      break
    }
  }

  if (headerIdx < 0) return null

  const entries: Array<RemoteWorkerDeployment & { _explicitActive?: boolean }> = []
  for (let i = headerIdx + 1; i < tableLines.length; i++) {
    const cells = splitCells(tableLines[i]!)
    if (isDividerRow(cells)) continue
    let id: string | null = null
    let versionId: string | null = null
    let createdOn: string | null = null
    let author: string | null = null
    let source: string | null = null
    let active = false
    let explicitActive = false

    for (let c = 0; c < headerKeys.length; c++) {
      const key = headerKeys[c]
      const rawCell = cells[c] ?? ''
      if (!key) continue
      if (key === 'id') id = cleanOptionalText(rawCell)
      else if (key === 'version_id') versionId = extractVersionIdFromValue(rawCell)
      else if (key === 'created_on') createdOn = cleanOptionalText(rawCell)
      else if (key === 'author') author = cleanOptionalText(rawCell)
      else if (key === 'source') source = cleanOptionalText(rawCell)
      else if (key === 'active') {
        const low = rawCell.trim().toLowerCase()
        if (low.length > 0 && low !== '-') {
          explicitActive = true
          active = /^(?:true|yes|active|current|1|✓|✔|\*)$/.test(low) || /\bactive\b/.test(low) || rawCell.includes('🟢')
        }
      }
    }

    const finalId = id ?? versionId
    if (!finalId) continue
    entries.push({
      id: finalId,
      version_id: versionId ?? id,
      created_on: createdOn,
      author,
      source,
      active,
      _explicitActive: explicitActive,
    })
  }
  return entries
}

function parseBlockDeployments(
  cleaned: string,
): Array<RemoteWorkerDeployment & { _explicitActive?: boolean }> {
  interface DraftBlock {
    id: string | null
    versionId: string | null
    versionPct: number
    createdOn: string | null
    author: string | null
    source: string | null
    active: boolean
    explicitActive: boolean
    inVersions: boolean
  }

  const makeEmpty = (): DraftBlock => ({
    id: null,
    versionId: null,
    versionPct: -1,
    createdOn: null,
    author: null,
    source: null,
    active: false,
    explicitActive: false,
    inVersions: false,
  })

  const hasContent = (b: DraftBlock): boolean =>
    Boolean(b.id || b.versionId || b.createdOn || b.author || b.source)

  const blocks: DraftBlock[] = []
  let current = makeEmpty()

  const flush = () => {
    if (hasContent(current)) {
      blocks.push(current)
      current = makeEmpty()
    }
  }

  const recordVersionCandidate = (block: DraftBlock, val: string) => {
    const pctMatch = val.match(/\((\d+(?:\.\d+)?)%\)\s+([0-9a-zA-Z_-]{6,})/)
    if (pctMatch?.[2]) {
      const pct = Number(pctMatch[1])
      if (pct > block.versionPct || !block.versionId) {
        block.versionId = pctMatch[2]
        block.versionPct = pct
      }
      return
    }
    const extracted = extractVersionIdFromValue(val)
    if (extracted && !block.versionId) {
      block.versionId = extracted
      block.versionPct = 100
    }
  }

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      flush()
      continue
    }

    // Detect standalone active indicator lines like "🟢 Active" or "(active)"
    if (/^(?:🟢\s*)?(?:\()?active(?:\))?$/i.test(trimmed)) {
      current.active = true
      current.explicitActive = true
      continue
    }

    const indent = rawLine.length - rawLine.trimStart().length

    // Indented continuation under Version(s): e.g. "(50%) <uuid>" or nested "Created:" / "Tag:" / "Message:"
    if (indent >= 4 && current.inVersions) {
      if (/\(\d+(?:\.\d+)?%\)\s+[0-9a-zA-Z_-]{6,}/.test(trimmed)) {
        recordVersionCandidate(current, trimmed)
      }
      continue
    }

    const kvMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9 ()_-]{0,24}):\s*(.*)$/)
    if (!kvMatch) continue

    const rawKey = kvMatch[1]!.toLowerCase().replace(/\s+/g, ' ').trim()
    const rawVal = kvMatch[2]!.trim()

    if (rawKey === 'deployment id' || rawKey === 'id') {
      if (current.id || current.versionId) flush()
      current.inVersions = false
      const activeSuffix = /\(\s*active\s*\)|🟢/i.test(rawVal)
      const cleanedId = rawVal.replace(/\(\s*active\s*\)|🟢/gi, '').trim()
      current.id = cleanOptionalText(cleanedId)
      if (activeSuffix) {
        current.active = true
        current.explicitActive = true
      }
    } else if (rawKey === 'version id' || rawKey === 'version' || rawKey === 'versions' || rawKey === 'version(s)') {
      current.inVersions = true
      recordVersionCandidate(current, rawVal)
    } else if (rawKey === 'created' || rawKey === 'created on') {
      if (current.createdOn && (current.versionId || current.id)) flush()
      current.inVersions = false
      current.createdOn = cleanOptionalText(rawVal)
    } else if (rawKey === 'author' || rawKey === 'author email' || rawKey === 'email') {
      current.inVersions = false
      current.author = cleanOptionalText(rawVal)
    } else if (rawKey === 'source') {
      current.inVersions = false
      current.source = cleanOptionalText(rawVal)
    } else if (rawKey === 'active' || rawKey === 'status') {
      current.inVersions = false
      const low = rawVal.toLowerCase()
      if (low && low !== '-') {
        current.explicitActive = true
        current.active = /^(?:true|yes|active|current|1)$/.test(low) || /\bactive\b/.test(low) || rawVal.includes('🟢')
      }
    } else {
      current.inVersions = false
    }
  }
  flush()

  return blocks
    .filter((b) => Boolean(b.id || b.versionId))
    .map((b) => ({
      id: b.id ?? b.versionId!,
      version_id: b.versionId ?? b.id,
      created_on: b.createdOn,
      author: b.author,
      source: b.source,
      active: b.active,
      _explicitActive: b.explicitActive,
    }))
}

export function parseWranglerDeploymentsOutput(output: string): {
  deployments: RemoteWorkerDeployment[]
  format: 'json' | 'text'
} {
  const cleaned = stripAnsiCodes(output)
  const parsedJson = tryParseJsonPayload(cleaned)
  if (parsedJson !== undefined) {
    const items = extractJsonDeploymentArray(parsedJson)
    if (items !== null) {
      const normalized = items
        .map((item): (RemoteWorkerDeployment & { _explicitActive?: boolean }) | null => {
          const meta =
            item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
              ? (item.metadata as Record<string, unknown>)
              : undefined

          let versionId = cleanOptionalText(item.version_id ?? item.versionId)
          if (!versionId && Array.isArray(item.versions) && item.versions.length > 0) {
            let bestPct = -1
            for (const v of item.versions) {
              if (!v || typeof v !== 'object') continue
              const vObj = v as Record<string, unknown>
              const vid = cleanOptionalText(vObj.version_id ?? vObj.versionId ?? vObj.id)
              const pct = typeof vObj.percentage === 'number' ? vObj.percentage : 0
              if (vid && (pct > bestPct || !versionId)) {
                versionId = vid
                bestPct = pct
              }
            }
          }

          const rawId = cleanOptionalText(item.id ?? item.deployment_id ?? item.deploymentId)
          const id = rawId ?? versionId
          if (!id) return null

          const createdOn = cleanOptionalText(
            item.created_on ?? item.createdOn ?? meta?.created_on ?? item.timestamp,
          )
          const author = cleanOptionalText(
            item.author_email ??
              item.author ??
              item.authorEmail ??
              meta?.author_email ??
              meta?.author ??
              meta?.author_id,
          )
          const source = cleanOptionalText(item.source ?? meta?.source)

          let explicitActive = false
          let active = false
          if (typeof item.active === 'boolean') {
            explicitActive = true
            active = item.active
          } else if (typeof item.status === 'string' && item.status.trim().length > 0) {
            explicitActive = true
            active = item.status.trim().toLowerCase() === 'active'
          }

          return {
            id,
            version_id: versionId ?? rawId,
            created_on: createdOn,
            author,
            source,
            active,
            _explicitActive: explicitActive,
          }
        })
        .filter((x): x is RemoteWorkerDeployment & { _explicitActive?: boolean } => x !== null)

      return {
        deployments: finalizeRemoteDeployments(normalized, { defaultOldestFirst: true }),
        format: 'json',
      }
    }
  }

  if (!cleaned.trim() || /no\s+deployments?\s+(?:found|available|yet)/i.test(cleaned)) {
    return { deployments: [], format: 'text' }
  }

  const tableEntries = parseTableDeployments(cleaned)
  if (tableEntries !== null) {
    return {
      deployments: finalizeRemoteDeployments(tableEntries, { defaultOldestFirst: false }),
      format: 'text',
    }
  }

  const blockEntries = parseBlockDeployments(cleaned)
  return {
    deployments: finalizeRemoteDeployments(blockEntries, { defaultOldestFirst: true }),
    format: 'text',
  }
}

export function resolveWranglerDeploymentTarget(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): {
  configPath: string | null
  workerName: string | null
  envArgs: string[]
  namedEnvs: string[]
  preflightWarning: string | null
} {
  const explicitRel = configPathOverride?.trim()
  const explicitAbs = explicitRel ? resolve(projectDir, explicitRel) : null
  const resolved =
    explicitAbs && existsSync(explicitAbs)
      ? {
          absolute: explicitAbs,
          relative: relative(projectDir, explicitAbs).split('\\').join(posix.sep),
        }
      : resolveWranglerConfigPath(projectDir)
  const { environments } = inspectWranglerEnvironments(projectDir, explicitRel)
  const namedEnvInfo = inspectWranglerNamedEnvBlocks(projectDir, explicitRel)
  const hasExplicitMultiEnv = namedEnvInfo.hasNamedEnvBlocks
  const envSummary = environments.find((e) => e.env === env)
  const localSummary = environments.find((e) => e.env === 'local')

  if (env !== 'local' && hasExplicitMultiEnv && !namedEnvInfo.namedEnvs.includes(env)) {
    throw new CliExecutionError({
      code: 'TARGET_ENV_NOT_CONFIGURED',
      category: 'args',
      reason: `Environment "${env}" is not defined in ${namedEnvInfo.relativePath ?? 'wrangler config'} (defined named env blocks: ${namedEnvInfo.namedEnvs.join(', ')}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Specify an explicit configured environment (${namedEnvInfo.namedEnvs.map((n) => `--env ${n}`).join(' or ')}) or add env.${env} to the wrangler config.`,
      data: {
        env,
        config_path: namedEnvInfo.relativePath,
        named_envs: namedEnvInfo.namedEnvs,
      },
    })
  }

  const workerName =
    envSummary?.worker_name ??
    (!hasExplicitMultiEnv ? (localSummary?.worker_name ?? null) : null)

  const envArgs: string[] = []
  if (resolved) {
    envArgs.push('--config', resolved.relative)
  }
  if (env !== 'local') {
    const isSingleEnvConfig = Boolean(resolved) && !hasExplicitMultiEnv
    if (!isSingleEnvConfig) {
      envArgs.push('--env', env)
    }
  }

  const preflightWarning =
    env === 'local' && hasExplicitMultiEnv
      ? getWranglerExplicitEnvPreflightWarning(projectDir, 'local', explicitRel)
      : null

  return {
    configPath: resolved?.absolute ?? null,
    workerName,
    envArgs,
    namedEnvs: namedEnvInfo.namedEnvs,
    preflightWarning,
  }
}

export function fetchRemoteWorkerDeployments(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): {
  deployments: RemoteWorkerDeployment[]
  format: 'json' | 'text'
  workerName: string | null
  command: string
  retriedWithoutApiToken: boolean
  rawStdoutEmpty: boolean
} {
  const target = resolveWranglerDeploymentTarget(projectDir, env, configPathOverride)
  assertWranglerInstalled(projectDir)

  const jsonArgs = ['deployments', 'list', ...target.envArgs, '--json']
  let res = runWranglerWithAuthFallback(jsonArgs, { cwd: projectDir })
  let retriedWithoutApiToken = res.retriedWithoutApiToken

  if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
    const tail = `${res.stdout}\n${res.stderr}`.trim().slice(-1500)
    throw createWranglerNotInstalledError(projectDir, res.error?.message ?? tail)
  }

  // Fallback to text output on older Wrangler versions that reject --json
  if (!res.error && res.status !== 0 && UNSUPPORTED_JSON_FLAG_RE.test(`${res.stdout}\n${res.stderr}`)) {
    const textArgs = ['deployments', 'list', ...target.envArgs]
    res = runWranglerWithAuthFallback(textArgs, { cwd: projectDir })
    retriedWithoutApiToken = retriedWithoutApiToken || res.retriedWithoutApiToken
    if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
      const tail = `${res.stdout}\n${res.stderr}`.trim().slice(-1500)
      throw createWranglerNotInstalledError(projectDir, res.error?.message ?? tail)
    }
  }

  const combined = `${res.stdout}\n${res.stderr}`
  if (res.error || res.status !== 0) {
    const tail = combined
      .trim()
      .split(/\r?\n/)
      .slice(-12)
      .join('\n')
      .slice(-1500)
    const authFailure = isCloudflareAuthFailure(combined)
    throw new CliExecutionError({
      code: 'WRANGLER_DEPLOYMENTS_LIST_FAILED',
      category: 'remote',
      reason: `Failed to list remote Cloudflare Worker deployments for "${env}" (exit ${res.status ?? 'error'}): ${res.error?.message ?? tail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
      hint: authFailure
        ? 'Cloudflare authentication failed. Run `wrangler login` or unset/refresh CLOUDFLARE_API_TOKEN and retry.'
        : 'Check wrangler.jsonc/wrangler.toml, target --env, and Cloudflare account permissions, then retry.',
      data: {
        env,
        worker_name: target.workerName,
        exit_status: res.status ?? null,
        retried_without_api_token: retriedWithoutApiToken,
        auth_failure: authFailure,
        output_tail: tail,
      },
    })
  }

  const parsed = parseWranglerDeploymentsOutput(res.stdout)
  return {
    deployments: parsed.deployments,
    format: parsed.format,
    workerName: target.workerName,
    command: res.command.join(' '),
    retriedWithoutApiToken,
    rawStdoutEmpty: res.stdout.trim().length === 0,
  }
}
