import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  UsageCostRecordSchema,
  type CommandSpec,
  type TargetEnv,
  type UsageCostRecord,
} from '@aisaaskit/core/contracts'
import { loadAppLinksState } from '../core/app-links.js'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import { authRequiredError } from '../core/auth-required.js'
import {
  attachIdempotentRequestHeaders,
  isRetryableHttp5xxResponse,
  resolveConsoleConnection,
  resolveWriteRetryDelaysMs,
} from '../core/console-client.js'
import { CLI_VERSION } from '../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../core/registry.js'
import { syncQAEvents } from './events-sync.js'
import {
  buildSeoMatrixSiteRow,
  executeIndexNowPush,
  normalizeDomainHost,
  probeLiveSiteSeoSignals,
  runWithConcurrency,
  summarizeSeoMatrix,
  type SeoMatrixProjectMeta,
} from './seo-growth-ops.js'
import { createConsoleAuthHttpError } from './version-policy.js'

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])

class DashboardHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly path: string,
    public readonly env?: string,
    public readonly attempts: number = 1,
    public readonly requestId?: string,
  ) {
    super(
      typeof body === 'object' && body !== null && 'error' in body
        ? `AISaaS Console ${path} returned HTTP ${status}: ${String((body as Record<string, unknown>).message ?? (body as Record<string, unknown>).detail ?? (body as Record<string, unknown>).error)}`
        : `AISaaS Console ${path} returned HTTP ${status}`,
    )
    this.name = 'DashboardHttpError'
  }
}

function isUnmatchedRoute404(err: unknown): boolean {
  if (!(err instanceof DashboardHttpError) || err.status !== 404) return false
  if (typeof err.body === 'string') return true
  if (err.body === null || err.body === undefined) return true
  if (typeof err.body === 'object' && !('error' in (err.body as Record<string, unknown>))) {
    return true
  }
  return false
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((r) => setTimeout(r, ms))
}

function isRetryableMethod(method: string, body?: unknown): boolean {
  const upper = method.toUpperCase()
  if (upper === 'GET') return true
  if (upper === 'POST' && body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const key = (body as Record<string, unknown>).idempotency_key
    return typeof key === 'string' && key.trim().length > 0
  }
  return false
}

interface ControlPlaneConnection {
  baseUrl: string
  token: string
  env?: string
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}

function resolveDashboardConnection(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  opts?: { optional?: boolean },
): ControlPlaneConnection | null {
  const conn = resolveConsoleConnection({
    targetEnv: env,
    flags: ctx.flags,
    cwd: ctx.cwd,
    allowMissing: true,
  })
  const baseUrl = (conn.baseUrl || '').trim()
  const token = (conn.token || '').trim()
  const allowInsecureHttp = Boolean(conn.allowInsecureHttp)

  if (!baseUrl) {
    if (opts?.optional) return null
    throw authRequiredError({
      env: conn.env,
      legacyCode: 'MISSING_CONTROL_URL',
      missing: token ? ['url'] : ['url', 'token'],
    })
  }

  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, { allowInsecureHttp })

  if (!token) {
    if (opts?.optional) return null
    throw authRequiredError({
      env: conn.env,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }

  return {
    baseUrl: safeBaseUrl,
    token,
    env: conn.env,
    workspaceId: conn.workspaceId,
    contextName: conn.contextName,
    allowInsecureHttp,
  }
}

async function requestDashboard<T = Record<string, unknown>>(
  conn: ControlPlaneConnection,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const safeBaseUrl = assertSecureConsoleUrl(conn.baseUrl, {
    allowInsecureHttp: conn.allowInsecureHttp,
  })
  if (!conn.token || !conn.token.trim()) {
    throw authRequiredError({
      env: conn.env ?? 'production',
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }
  const activeWorkspace = conn.workspaceId ?? resolveActiveWorkspaceId(undefined, {
    contextName: conn.contextName,
  })
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${conn.token}`,
    'User-Agent': `aisaas-cli/${CLI_VERSION}`,
    ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  const requestId = attachIdempotentRequestHeaders(headers, method)

  const canRetry = isRetryableMethod(method, body)
  const serialized = body !== undefined ? JSON.stringify(body) : undefined
  const retryDelays = resolveWriteRetryDelaysMs()
  const maxRetries = retryDelays.length

  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetch(`${safeBaseUrl}${path}`, {
        method,
        headers,
        body: serialized,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      })
    } catch (err) {
      if (canRetry && attempt < maxRetries) {
        await sleep(retryDelays[attempt] ?? 3000)
        continue
      }
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new CliExecutionError({
        code: isTimeout ? 'DASHBOARD_TIMEOUT' : 'DASHBOARD_NETWORK_ERROR',
        category: 'remote',
        reason: err instanceof Error ? err.message : String(err),
        exitCode: isTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
        details: { attempts: attempt + 1, request_id: requestId },
      })
    }

    const text = await res.text()
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
    }

    if (!res.ok) {
      const shouldRetry =
        attempt < maxRetries &&
        ((canRetry && RETRYABLE_HTTP_STATUSES.has(res.status)) ||
          isRetryableHttp5xxResponse(res.status, data, res.headers, { allowPlain5xx: true }))
      if (shouldRetry) {
        await sleep(retryDelays[attempt] ?? 3000)
        continue
      }
      throw new DashboardHttpError(res.status, data, path, conn.env, attempt + 1, requestId)
    }

    return data as T
  }
}

function wrapDashboardError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  if (err instanceof DashboardHttpError) {
    if (err.status === 401 || err.status === 403) {
      throw createConsoleAuthHttpError({
        status: err.status,
        env: err.env ?? 'production',
        endpoint: err.path,
        body: err.body,
      })
    }
    const exitCode =
      err.status === 409 ? EXIT_CODES.CONTRACT_CONFLICT : EXIT_CODES.EXECUTION_FAILED
    throw new CliExecutionError({
      code: `HTTP_${err.status}`,
      category: 'dashboard_api',
      reason: err.message,
      exitCode,
      retryable: err.status >= 500 || err.status === 429,
      details: {
        attempts: err.attempts,
        ...(err.requestId ? { request_id: err.requestId } : {}),
      },
      data: err.body,
    })
  }
  throw new CliExecutionError({
    code: 'GROWTH_EXECUTION_FAILED',
    category: 'execution',
    reason: err instanceof Error ? err.message : String(err),
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

function parsePositiveInt(raw: FlagValue | undefined, fallback: number): number {
  if (raw === undefined || raw === true || raw === false) return fallback
  const str = Array.isArray(raw) ? raw[0] : raw
  const n = Number.parseInt(String(str ?? '').trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function parseOptionalInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : undefined
}

function parseOptionalFloat(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

function parseStringList(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return []
  if (Array.isArray(raw)) {
    return raw
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const trimmed = String(raw).trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean)
      }
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function loadJsonFileInput(cwd: string, fileFlag: string | undefined): Record<string, unknown> {
  if (!fileFlag || !fileFlag.trim()) return {}
  const absPath = resolve(cwd, fileFlag.trim())
  if (!existsSync(absPath)) {
    throw new CliExecutionError({
      code: 'FILE_NOT_FOUND',
      category: 'args',
      reason: `JSON payload file not found: ${absPath}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8'))
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Failed to parse JSON payload file ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Expected JSON object in ${absPath}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return { ...(parsed as Record<string, unknown>) }
}

function resolveRemoteEnv(ctx: CommandContext, fallback: 'sandbox' | 'production' = 'production'): 'sandbox' | 'production' {
  const raw = getStringFlag(ctx.flags, 'env') ?? ctx.env
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function requireAppId(ctx: CommandContext, opts?: { allowPositional?: boolean }): string {
  const explicitFlagApp = (getStringFlag(ctx.flags, 'project') ?? '').trim()

  if (opts?.allowPositional && ctx.positionals.length > 0) {
    const isRedundantSameAppPositional =
      ctx.positionals.length === 1 &&
      Boolean(explicitFlagApp) &&
      ctx.positionals[0] === explicitFlagApp
    if (ctx.positionals.length > 1 || (explicitFlagApp && !isRedundantSameAppPositional)) {
      throw new CliExecutionError({
        code: 'INVALID_ARGS',
        category: 'args',
        reason: explicitFlagApp
          ? `Unexpected positional argument "${ctx.positionals.join(' ')}" when --project "${explicitFlagApp}" is already specified.`
          : `Unexpected positional arguments "${ctx.positionals.join(' ')}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass flags explicitly (e.g. `--project <id> --env production`) or inspect the command contract with `aisaaskit schema growth --json`.',
      })
    }
  }

  const appId = (
    explicitFlagApp ||
    ctx.project ||
    (opts?.allowPositional ? ctx.positionals[0] : undefined) ||
    ''
  ).trim()
  if (!appId) {
    throw new CliExecutionError({
      code: 'MISSING_PROJECT_ID',
      category: 'args',
      reason: 'Required --project <project_id> is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass `--project <id>` explicitly or `cd` into a linked project directory (`aisaaskit project link`).',
    })
  }
  return appId
}

function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return []
  const lines = readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const items: T[] = []
  for (const line of lines) {
    try {
      items.push(JSON.parse(line) as T)
    } catch {
      // skip corrupt line
    }
  }
  return items
}

function buildPortfolioDigestMarkdown(
  env: string,
  days: number,
  source: Record<string, unknown>,
): string {
  const sites = Array.isArray(source.sites)
    ? (source.sites as Array<Record<string, unknown>>)
    : []
  const totals =
    source.totals && typeof source.totals === 'object'
      ? (source.totals as Record<string, unknown>)
      : {}
  const dateLabel = String(source.generated_at ?? new Date().toISOString()).slice(0, 10)
  const lines: string[] = [
    `AISaaS Growth Digest (${env}, ${days}d) — ${dateLabel}`,
    `Totals: ${String(totals.visitors ?? 0)} visitors (prev ${String(totals.visitors_prev ?? 0)}, delta ${String(totals.visitors_delta_pct ?? '-')}%) | GSC ${String(totals.gsc_clicks ?? 0)} clicks / ${String(totals.gsc_impressions ?? 0)} impr | Revenue $${String(totals.revenue_usd ?? 0)}`,
  ]
  if (sites.length > 0) {
    lines.push('')
    for (const s of sites) {
      const id = String(s.project_id ?? s.app_id ?? 'unknown')
      const dom = s.domain ? ` (${String(s.domain)})` : ''
      const cwsDiag = asPlainRecord(s.cws_diagnostics)
      const cwsTag =
        cwsDiag?.bot_install_inflation_suspected === true ? ' | [P2 cws_bot_install_inflation]' : ''
      lines.push(
        `- ${id}${dom}: ${String(s.visitors ?? 0)} UV | conv ${String(s.conversion ?? s.primary_conversion_rate ?? '-')} | GSC ${String(s.gsc_clicks ?? 0)}/${String(s.gsc_impressions ?? 0)} | health=${String(s.health ?? 'ok')}${cwsTag}`,
      )
    }
  }
  return lines.join('\n')
}

const DISTRIBUTION_CHANNEL_ALIASES: Readonly<Record<string, string>> = {
  'chrome-web-store': 'chrome_web_store',
  chromewebstore: 'chrome_web_store',
  cws: 'chrome_web_store',
  github: 'github_pr',
  'github-pr': 'github_pr',
  pr: 'github_pr',
  'product-hunt': 'producthunt',
  ph: 'producthunt',
  'hacker-news': 'hackernews',
  'show-hn': 'hackernews',
  hn: 'hackernews',
  'indie-hackers': 'indiehackers',
  ih: 'indiehackers',
  twitter: 'x',
}

export function normalizeDistributionChannel(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  return DISTRIBUTION_CHANNEL_ALIASES[trimmed] ?? trimmed
}

export interface CwsBotInstallInflationAlert {
  code: 'cws_bot_install_inflation'
  severity: 'P2'
  source: 'cws'
  project_id?: string
  title: string
  message: string
  metrics: {
    installs: number
    pageViews: number
    install_to_pageview_ratio: number
    latestUsers7d: number
    extension_usage?: number
  }
  true_activation_metrics: readonly ['latestUsers7d', 'extension_usage']
  recommendation: string
}

export interface CwsDiagnostics {
  bot_install_inflation_suspected: boolean
  code?: 'cws_bot_install_inflation'
  severity?: 'P2'
  installs: number
  page_views: number
  install_to_pageview_ratio: number
  latest_users_7d: number
  extension_usage?: number
  true_activation_metrics: readonly ['latestUsers7d', 'extension_usage']
  message: string
}

export interface McpFunnelSummary {
  handshakes: number
  tool_calls: number
  tool_successes: number
  tool_errors: number
  handshake_to_call_pct: number | null
  tool_success_rate_pct: number | null
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * Detect Chrome Web Store crawler/sandbox install inflation:
 * `installs >= 20`, `installs / Math.max(pageViews, 1) >= 5`, and `latestUsers7d <= Math.max(10, installs * 0.15)`.
 */
export function detectCwsBotInstallInflation(
  payload: Record<string, unknown>,
): { diagnostics: CwsDiagnostics; alert: CwsBotInstallInflationAlert | null } | null {
  const cws = asPlainRecord(payload.cws)
  if (!cws) return null
  const summary = asPlainRecord(cws.summary) ?? cws

  const installs = toFiniteNumber(summary.installs ?? cws.installs)
  if (installs === undefined) return null

  const pageViews = toFiniteNumber(
    summary.pageViews ?? summary.page_views ?? cws.pageViews ?? cws.page_views,
  )
  const latestUsers7d = toFiniteNumber(
    summary.latestUsers7d ??
      summary.latest_users_7d ??
      cws.latestUsers7d ??
      cws.latest_users_7d,
  )
  if (pageViews === undefined || latestUsers7d === undefined) return null
  if (installs < 0 || pageViews < 0 || latestUsers7d < 0) return null

  const extObj = asPlainRecord(payload.extension)
  const extensionUsage = toFiniteNumber(
    summary.extension_usage ??
      summary.extensionUsage ??
      cws.extension_usage ??
      cws.extensionUsage ??
      payload.extension_usage ??
      extObj?.usage ??
      extObj?.events,
  )

  const ratio = Number((installs / Math.max(pageViews, 1)).toFixed(2))
  const inflated =
    installs >= 20 &&
    installs / Math.max(pageViews, 1) >= 5 &&
    latestUsers7d <= Math.max(10, installs * 0.15)

  const message = inflated
    ? `CWS installs (${installs}) is ${ratio}x pageViews (${pageViews}) while latestUsers7d is only ${latestUsers7d}. Installs are likely inflated by Chrome Web Store crawlers/automated sandboxes; track latestUsers7d and extension_usage as true activation.`
    : `CWS installs (${installs}) vs pageViews (${pageViews}) and latestUsers7d (${latestUsers7d}) is within normal bounds.`

  const diagnostics: CwsDiagnostics = {
    bot_install_inflation_suspected: inflated,
    ...(inflated ? { code: 'cws_bot_install_inflation' as const, severity: 'P2' as const } : {}),
    installs,
    page_views: pageViews,
    install_to_pageview_ratio: ratio,
    latest_users_7d: latestUsers7d,
    ...(extensionUsage !== undefined ? { extension_usage: extensionUsage } : {}),
    true_activation_metrics: ['latestUsers7d', 'extension_usage'] as const,
    message,
  }

  const alert: CwsBotInstallInflationAlert | null = inflated
    ? {
        code: 'cws_bot_install_inflation',
        severity: 'P2',
        source: 'cws',
        title: 'Chrome Web Store installs likely inflated by crawlers/sandboxes',
        message,
        metrics: {
          installs,
          pageViews,
          install_to_pageview_ratio: ratio,
          latestUsers7d,
          ...(extensionUsage !== undefined ? { extension_usage: extensionUsage } : {}),
        },
        true_activation_metrics: ['latestUsers7d', 'extension_usage'] as const,
        recommendation:
          'Ignore raw CWS installs spikes; evaluate real extension activation via latestUsers7d and first-party extension_usage events.',
      }
    : null

  return { diagnostics, alert }
}

function appendUniqueGrowthAlert(
  existing: unknown,
  alert: CwsBotInstallInflationAlert,
): unknown[] {
  const list = Array.isArray(existing) ? [...existing] : []
  const alreadyHas = list.some((item) => {
    const rec = asPlainRecord(item)
    return (
      rec?.code === alert.code &&
      (rec?.project_id ?? undefined) === (alert.project_id ?? undefined)
    )
  })
  if (!alreadyHas) list.push(alert)
  return list
}

function enrichPayloadWithCwsDiagnostics(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const detection = detectCwsBotInstallInflation(payload)
  if (!detection) return payload
  return {
    ...payload,
    cws_diagnostics: detection.diagnostics,
    ...(detection.alert
      ? { alerts: appendUniqueGrowthAlert(payload.alerts, detection.alert) }
      : {}),
  }
}

function enrichAuditPayloadWithCws(
  source: Record<string, unknown>,
): Record<string, unknown> {
  let out = enrichPayloadWithCwsDiagnostics(source)
  if (Array.isArray(out.sites)) {
    let topAlerts: unknown[] | undefined = Array.isArray(out.alerts) ? [...out.alerts] : undefined
    const enrichedSites = out.sites.map((site) => {
      const rec = asPlainRecord(site)
      if (!rec) return site
      const detection = detectCwsBotInstallInflation(rec)
      if (!detection) return rec
      if (detection.alert) {
        const projectId =
          typeof rec.project_id === 'string' && rec.project_id.trim()
            ? rec.project_id.trim()
            : typeof rec.app_id === 'string' && rec.app_id.trim()
              ? rec.app_id.trim()
              : undefined
        topAlerts = appendUniqueGrowthAlert(topAlerts, {
          ...detection.alert,
          ...(projectId ? { project_id: projectId } : {}),
        })
      }
      return {
        ...rec,
        cws_diagnostics: detection.diagnostics,
        ...(detection.alert
          ? { alerts: appendUniqueGrowthAlert(rec.alerts, detection.alert) }
          : {}),
      }
    })
    out = {
      ...out,
      sites: enrichedSites,
      ...(topAlerts !== undefined ? { alerts: topAlerts } : {}),
    }
  }
  return out
}

function attachDiagnoseMcpFunnel(rec: Record<string, unknown>): Record<string, unknown> {
  const mcpObj = asPlainRecord(rec.mcp)
  const hasMcpSummary = asPlainRecord(rec.mcp_summary) !== null
  if (!hasMcpSummary && !mcpObj) return rec

  const sourcePayload: Record<string, unknown> = mcpObj
    ? {
        ...mcpObj,
        ...(hasMcpSummary && !mcpObj.mcp_summary ? { mcp_summary: rec.mcp_summary } : {}),
      }
    : rec

  const rows: unknown[] = Array.isArray(sourcePayload.rows)
    ? sourcePayload.rows
    : Array.isArray(sourcePayload.tools)
      ? sourcePayload.tools
      : Array.isArray(sourcePayload.calls)
        ? sourcePayload.calls
        : Array.isArray(sourcePayload.endpoints)
          ? sourcePayload.endpoints
          : Array.isArray(sourcePayload.items)
            ? sourcePayload.items
            : []

  return {
    ...rec,
    mcp_funnel: computeMcpFunnel(sourcePayload, rows),
  }
}

const HANDSHAKE_METHOD_NAMES = new Set([
  'initialize',
  'tools/list',
  'ping',
  'discover',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
])

/**
 * Compute unified MCP funnel summary metrics (`handshake_to_call_pct`, `tool_success_rate_pct`)
 * from Console `/mcp` breakdown responses.
 */
export function computeMcpFunnel(
  payload: Record<string, unknown>,
  rows: readonly unknown[],
): McpFunnelSummary {
  const mcpSummary = asPlainRecord(payload.mcp_summary)
  const baseSummary = asPlainRecord(payload.summary)
  const summary: Record<string, unknown> | null =
    mcpSummary || baseSummary
      ? {
          ...(baseSummary ?? {}),
          ...Object.fromEntries(
            Object.entries(mcpSummary ?? {}).filter(([, v]) => v !== undefined),
          ),
        }
      : null
  const funnel = asPlainRecord(payload.funnel)
  const counts = asPlainRecord(payload.counts)
  const events = asPlainRecord(payload.events)
  const byKind = asPlainRecord(payload.by_kind)

  let handshakes = toFiniteNumber(
    payload.handshakes ??
      summary?.handshakeCalls ??
      summary?.handshakes ??
      funnel?.handshakes ??
      counts?.handshakes ??
      events?.mcp_handshake ??
      byKind?.handshake,
  )

  if (handshakes === undefined) {
    const initCount = Math.max(0, toFiniteNumber(payload.initialize_count ?? summary?.initialize_count) ?? 0)
    const listCount = Math.max(0, toFiniteNumber(payload.tools_list_count ?? summary?.tools_list_count) ?? 0)
    const pingCount = Math.max(0, toFiniteNumber(payload.ping_count ?? summary?.ping_count) ?? 0)
    const discoverCount = Math.max(0, toFiniteNumber(payload.discover_count ?? summary?.discover_count) ?? 0)
    const methodSum = initCount + listCount + pingCount + discoverCount
    if (methodSum > 0) {
      handshakes = methodSum
    } else {
      let rowHandshakes = 0
      for (const item of rows) {
        const rec = asPlainRecord(item)
        if (!rec) continue
        const kind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : ''
        const method = typeof rec.method === 'string' ? rec.method.toLowerCase() : ''
        if (kind === 'handshake' || HANDSHAKE_METHOD_NAMES.has(method)) {
          rowHandshakes += Math.max(0, toFiniteNumber(rec.calls ?? rec.count ?? rec.total) ?? 0)
        }
      }
      handshakes = rowHandshakes
    }
  }
  handshakes = Math.max(0, handshakes)

  const explicitToolCalls = toFiniteNumber(
    payload.tool_calls ??
      summary?.toolCalls ??
      summary?.tool_calls ??
      funnel?.tool_calls ??
      counts?.tool_calls ??
      events?.mcp_tool_call ??
      byKind?.tool_call,
  )
  const genericTotalCalls = toFiniteNumber(payload.total_calls ?? summary?.total_calls)

  let rowCallsSum = 0
  let rowSuccessSum = 0
  let toolRowCount = 0

  for (const item of rows) {
    const rec = asPlainRecord(item)
    if (!rec) continue
    const kind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : ''
    const method = typeof rec.method === 'string' ? rec.method.toLowerCase() : ''
    if (kind === 'handshake' || HANDSHAKE_METHOD_NAMES.has(method)) continue

    toolRowCount++
    const calls = Math.max(0, toFiniteNumber(rec.calls ?? rec.count ?? rec.total) ?? 0)
    rowCallsSum += calls
    const succ = toFiniteNumber(rec.successes ?? rec.ok_calls ?? rec.succeeded ?? rec.success_count)
    const errs = toFiniteNumber(rec.errors ?? rec.error_calls ?? rec.failed ?? rec.error_count)
    if (succ !== undefined) {
      rowSuccessSum += Math.max(0, Math.min(calls, succ))
    } else if (errs !== undefined) {
      rowSuccessSum += Math.max(0, calls - Math.max(0, errs))
    } else {
      rowSuccessSum += calls
    }
  }

  const toolCalls = Math.max(
    0,
    explicitToolCalls ?? (rows.length > 0 ? rowCallsSum : (genericTotalCalls ?? 0)),
  )

  const camelToolErr = toFiniteNumber(summary?.toolErr)
  const camelToolAuthFail = toFiniteNumber(summary?.toolAuthFail)
  const explicitErrors = toFiniteNumber(
    payload.tool_errors ??
      summary?.tool_errors ??
      (camelToolErr !== undefined || camelToolAuthFail !== undefined
        ? Math.max(0, camelToolErr ?? 0) + Math.max(0, camelToolAuthFail ?? 0)
        : undefined) ??
      funnel?.tool_errors ??
      summary?.errors ??
      payload.errors_count,
  )
  const explicitSuccesses = toFiniteNumber(
    payload.tool_successes ??
      summary?.toolOk ??
      summary?.tool_successes ??
      funnel?.tool_successes ??
      summary?.success_calls ??
      payload.success_calls,
  )

  let toolSuccesses: number
  if (explicitSuccesses !== undefined) {
    toolSuccesses = Math.max(0, Math.min(toolCalls, explicitSuccesses))
  } else if (explicitErrors !== undefined) {
    toolSuccesses = Math.max(0, toolCalls - Math.max(0, explicitErrors))
  } else if (toolRowCount > 0) {
    toolSuccesses = Math.max(0, Math.min(toolCalls, rowSuccessSum))
  } else {
    toolSuccesses = toolCalls
  }
  const toolErrors = Math.max(0, toolCalls - toolSuccesses)

  const handshakeToCallPct =
    handshakes > 0 ? Number(((toolCalls / handshakes) * 100).toFixed(2)) : null
  const toolSuccessRatePct =
    toolCalls > 0 ? Number(((toolSuccesses / toolCalls) * 100).toFixed(2)) : null

  return {
    handshakes,
    tool_calls: toolCalls,
    tool_successes: toolSuccesses,
    tool_errors: toolErrors,
    handshake_to_call_pct: handshakeToCallPct,
    tool_success_rate_pct: toolSuccessRatePct,
  }
}

function inferDistributionKind(
  explicitKind: string | undefined,
  channel: string,
): 'directory' | 'outreach' | 'store_extension' | 'github_pr' | 'newsletter' | 'other' {
  const validKinds = new Set([
    'directory',
    'outreach',
    'store_extension',
    'github_pr',
    'newsletter',
    'other',
  ])
  if (explicitKind && validKinds.has(explicitKind)) {
    return explicitKind as
      | 'directory'
      | 'outreach'
      | 'store_extension'
      | 'github_pr'
      | 'newsletter'
      | 'other'
  }
  const low = channel.toLowerCase()
  if (low.includes('github') || low === 'pr') return 'github_pr'
  if (low.includes('chrome') || low.includes('cws') || low.includes('extension') || low.includes('store')) {
    return 'store_extension'
  }
  if (low.includes('newsletter') || low.includes('substack')) return 'newsletter'
  if (low.includes('outreach') || low.includes('reddit') || low === 'x' || low.includes('twitter')) {
    return 'outreach'
  }
  if (validKinds.has(low)) {
    return low as 'directory' | 'outreach' | 'store_extension' | 'github_pr' | 'newsletter' | 'other'
  }
  return 'directory'
}

function toUtcDateString(ms: number): string {
  const d = new Date(ms)
  const utcDayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  return new Date(utcDayMs).toISOString().slice(0, 10)
}

function normalizeRevenueWindow(
  revenue: unknown,
  fallbackDays: number,
  now: Date = new Date(),
): unknown {
  if (!revenue || typeof revenue !== 'object' || Array.isArray(revenue)) {
    return revenue
  }
  const obj = revenue as Record<string, unknown>
  const windowDays =
    typeof obj.window_days === 'number' && Number.isFinite(obj.window_days) && obj.window_days > 0
      ? Math.trunc(obj.window_days)
      : typeof obj.days === 'number' && Number.isFinite(obj.days) && obj.days > 0
        ? Math.trunc(obj.days)
        : fallbackDays

  const hasWindowFrom = typeof obj.window_from === 'string' && obj.window_from.trim().length > 0
  const hasWindowTo = typeof obj.window_to === 'string' && obj.window_to.trim().length > 0
  if (hasWindowFrom && hasWindowTo) {
    return revenue
  }

  const DAY_MS = 86_400_000
  const anchorCandidate =
    typeof obj.generated_at === 'string'
      ? obj.generated_at
      : typeof obj.as_of === 'string'
        ? obj.as_of
        : undefined
  const parsedAnchor = anchorCandidate ? Date.parse(anchorCandidate) : Number.NaN

  let windowTo: string
  let windowFrom: string

  if (hasWindowTo) {
    windowTo = (obj.window_to as string).trim()
    const parsedTo = Date.parse(windowTo)
    const toMs = Number.isFinite(parsedTo) ? parsedTo : now.getTime()
    windowFrom = hasWindowFrom ? (obj.window_from as string).trim() : toUtcDateString(toMs - windowDays * DAY_MS)
  } else if (hasWindowFrom) {
    windowFrom = (obj.window_from as string).trim()
    if (Number.isFinite(parsedAnchor)) {
      windowTo = toUtcDateString(parsedAnchor)
    } else {
      const parsedFrom = Date.parse(windowFrom)
      windowTo = Number.isFinite(parsedFrom)
        ? toUtcDateString(parsedFrom + windowDays * DAY_MS)
        : toUtcDateString(now.getTime())
    }
  } else {
    const toMs = Number.isFinite(parsedAnchor) ? parsedAnchor : now.getTime()
    windowTo = toUtcDateString(toMs)
    windowFrom = toUtcDateString(toMs - windowDays * DAY_MS)
  }

  return {
    ...obj,
    ...(obj.window_days === undefined ? { window_days: windowDays } : {}),
    window_from: windowFrom,
    window_to: windowTo,
  }
}

const STOP_EXPERIMENT_VERDICTS = [
  'win',
  'loss',
  'inconclusive',
  'rollback',
  'keep',
  'improved',
  'regressed',
  'unchanged',
] as const

function isPlaceholderCommitSha(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && /^0+$/.test(trimmed)
}

function isPlaceholderReleaseId(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && (/^rel[-_]?0+$/i.test(trimmed) || /^0+$/.test(trimmed))
}

function resolveChangeProjectDir(ctx: CommandContext, appId: string): string {
  const explicitDir = getStringFlag(ctx.flags, 'dir')?.trim()
  if (explicitDir) {
    return resolve(ctx.cwd, explicitDir)
  }
  if (appId) {
    const linked = loadAppLinksState().apps?.[appId]
    if (linked?.local_dir && existsSync(linked.local_dir)) {
      return resolve(linked.local_dir)
    }
  }
  if (ctx.projectDir && existsSync(ctx.projectDir)) {
    return resolve(ctx.projectDir)
  }
  return resolve(ctx.cwd)
}

function readGitHeadCommit(projectDir: string): string | null {
  if (!existsSync(projectDir)) return null
  try {
    const res = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    })
    if (res.status !== 0) return null
    const sha = (res.stdout ?? '').trim()
    if (sha.length >= 7 && /^[0-9a-f]+$/i.test(sha) && !isPlaceholderCommitSha(sha)) {
      return sha
    }
    return null
  } catch {
    return null
  }
}

interface LocalReleaseEntry {
  release_id: string
  env?: string
  commit_sha?: string
  deployed_at?: string
  created_at?: string
}

function readLocalReleaseEntries(projectDir: string): Array<{
  entry: LocalReleaseEntry
  ts: number
  sourcePriority: number
  order: number
}> {
  const candidates = [
    resolve(projectDir, '.aisaas', 'state', 'releases.json'),
    resolve(projectDir, '.aisaas', 'releases.json'),
  ]
  const entries: Array<{
    entry: LocalReleaseEntry
    ts: number
    sourcePriority: number
    order: number
  }> = []
  let order = 0
  for (let sourcePriority = 0; sourcePriority < candidates.length; sourcePriority++) {
    const file = candidates[sourcePriority]
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { releases?: unknown }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const releaseId = typeof rec.release_id === 'string' ? rec.release_id.trim() : ''
        if (!releaseId || isPlaceholderReleaseId(releaseId)) continue
        const recEnv = typeof rec.env === 'string' && rec.env.trim() ? rec.env.trim() : undefined
        const commitSha =
          typeof rec.commit_sha === 'string' && rec.commit_sha.trim()
            ? rec.commit_sha.trim()
            : undefined
        const deployedAt =
          typeof rec.deployed_at === 'string' && rec.deployed_at.trim()
            ? rec.deployed_at.trim()
            : undefined
        const createdAt =
          typeof rec.created_at === 'string' && rec.created_at.trim()
            ? rec.created_at.trim()
            : undefined
        const effectiveTsRaw = deployedAt || createdAt
        const ts = effectiveTsRaw ? Date.parse(effectiveTsRaw) : Number.NaN
        entries.push({
          entry: {
            release_id: releaseId,
            ...(recEnv ? { env: recEnv } : {}),
            ...(commitSha ? { commit_sha: commitSha } : {}),
            ...(deployedAt ? { deployed_at: deployedAt } : {}),
            ...(createdAt ? { created_at: createdAt } : {}),
          },
          ts: Number.isFinite(ts) ? ts : -Infinity,
          sourcePriority,
          order: order++,
        })
      }
    } catch {
      // Ignore malformed releases.json
    }
  }
  entries.sort((a, b) => {
    if (b.ts !== a.ts) return b.ts - a.ts
    if (a.sourcePriority !== b.sourcePriority) return a.sourcePriority - b.sourcePriority
    return b.order - a.order
  })
  return entries
}

function readLatestLocalRelease(
  projectDir: string,
  env: 'sandbox' | 'production',
): LocalReleaseEntry | null {
  const matched = readLocalReleaseEntries(projectDir).filter((item) => item.entry.env === env)
  return matched[0]?.entry ?? null
}

function findLocalReleaseById(
  projectDir: string,
  releaseId: string,
  env: 'sandbox' | 'production',
): LocalReleaseEntry | null {
  const all = readLocalReleaseEntries(projectDir)
  const exactEnvMatch = all.find(
    (item) => item.entry.release_id === releaseId && item.entry.env === env,
  )
  if (exactEnvMatch) return exactEnvMatch.entry
  const anyMatch = all.find((item) => item.entry.release_id === releaseId)
  return anyMatch?.entry ?? null
}

// ============================================================================
// 17 Orthogonal Growth CommandSpecs
// ============================================================================

const GROWTH_AUDIT_SPEC: CommandSpec = {
  id: 'growth.audit',
  path: ['growth', 'audit'],
  summary: 'Run full-picture 8-dimension cross-site portfolio audit with blind-spot disclosure, optional alert triage (--triage), and executive digest (--digest)',
  inputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
      digest: { type: 'boolean', description: 'Include executive markdown growth digest' },
      triage: { type: 'boolean', description: 'Idempotently triage portfolio alerts into action items before fetching audit' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      days: { type: 'number' },
      sites: { type: 'array' },
      portfolio_blind_spots: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Starting any daily or weekly cross-site growth review across all apps in the fleet'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth audit --days 7 --env production --json',
    'aisaaskit growth audit --days 7 --digest --triage --env production --json',
  ],
}

const GROWTH_DIAGNOSE_SPEC: CommandSpec = {
  id: 'growth.diagnose',
  path: ['growth', 'diagnose'],
  summary: 'Run 8-dimension 360-degree conversion, SEO, funnel, AI referral, and blind-spot diagnosis for a single app',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved from --project, cwd, or linked project)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
      since: { type: 'string', description: 'Optional anchor (e.g. latest_change or ISO timestamp)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      data_coverage: { type: 'object' },
      opportunities: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Diagnosing traffic, conversion drops, indexing gaps, and data blind spots on a single app'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth diagnose --project chaos --days 7 --env production --json',
    'aisaaskit growth diagnose --project chaos --since latest_change --env production --json',
  ],
}

const GROWTH_BREAKDOWN_SPEC: CommandSpec = {
  id: 'growth.breakdown',
  path: ['growth', 'breakdown'],
  summary: 'Drill down into single-app analytics by source, page, query, country, language, cohort, ai, device, game, mcp, or error',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      by: {
        type: 'string',
        enum: ['source', 'page', 'query', 'country', 'language', 'cohort', 'ai', 'device', 'game', 'mcp', 'error'],
        description: 'Breakdown dimension',
      },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
      limit: { type: 'number', description: 'Maximum rows to return (default: 20)' },
    },
    required: ['by'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      by: { type: 'string' },
      window_days: { type: 'number' },
      days: { type: 'number' },
      rows: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting granular slices (queries, landing pages, AI referrals, MCP calls, or runtime errors) flagged by diagnose'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth breakdown --project chaos --by query --days 7 --limit 20 --env production --json',
    'aisaaskit growth breakdown --project chaos --by ai --days 7 --env production --json',
    'aisaaskit growth breakdown --project chaos --by mcp --days 7 --env production --json',
    'aisaaskit growth breakdown --project chaos --by error --days 7 --env production --json',
  ],
}

const GROWTH_FUNNEL_SPEC: CommandSpec = {
  id: 'growth.funnel',
  path: ['growth', 'funnel'],
  summary: 'Inspect first-party conversion funnel steps, drop-off rates, QA traffic exclusion, and tracking inversions',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      steps: { type: 'array' },
      first_value_rate: { type: ['number', 'null'] },
      tracking_inversions: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Analyzing step-by-step user activation funnel conversion and checking for tracking inversions'],
  avoidWhen: [],
  examples: ['aisaaskit growth funnel --project chaos --days 7 --env production --json'],
}

const GROWTH_ECONOMICS_SPEC: CommandSpec = {
  id: 'growth.economics',
  path: ['growth', 'economics'],
  summary: 'Inspect unified 4-layer unit economics + SaaS/ad revenue from Control Plane, or local AI UsageCostRecord ledger (--env local)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment (use local for .aisaas/state/costs.jsonl)' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
      dir: { type: 'string', description: 'Local project directory for costs.jsonl' },
      file: { type: 'string', description: 'Explicit local UsageCostRecord JSONL path' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      app_id: { type: ['string', 'null'] },
      env: { type: 'string' },
      unit_economics: { type: 'object' },
      revenue: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'usage.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing MRR, AdSense/Paddle revenue, AI token cost margins, negative-margin subscribers, or local costs.jsonl'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth economics --project chaos --days 7 --env production --json',
    'aisaaskit growth economics --env local --json',
  ],
}

const GROWTH_SEO_SPEC: CommandSpec = {
  id: 'growth.seo',
  path: ['growth', 'seo'],
  summary: 'Inspect Google Search Console clicks/impressions/CTR, Google & Bing index coverage, OpenSEO AI visibility & rankings, and unindexed URL samples',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      gsc_clicks: { type: 'number' },
      gsc_impressions: { type: 'number' },
      openseo: { type: 'object' },
      unindexed_sample: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reviewing search indexing health, OpenSEO AI visibility/rankings, high-rank zero-click queries, and unindexed pages'],
  avoidWhen: [],
  examples: ['aisaaskit growth seo --project chaos --days 7 --env production --json'],
}

const GROWTH_INDEXNOW_INPUT_PROPERTIES = {
  project: { type: 'string', description: 'Optional linked project ID to resolve default domain & public directory' },
  domain: { type: 'string', description: 'Target site domain (e.g. aisaaskit.app)' },
  env: {
    type: 'string',
    enum: ['sandbox', 'production'],
    default: 'production',
    description: 'Target environment for Console DB Vault credential resolution (default: production)',
  },
  urls: { type: 'string', description: 'Comma-separated URLs or JSON array of URLs to submit' },
  sitemap: { type: 'string', description: 'Sitemap XML URL to crawl and push (supports sitemapindex; pass bare --sitemap with --domain to use https://<domain>/sitemap.xml)' },
  key: { type: 'string', description: '32-char hex IndexNow verification key (auto-detected from --public-dir or INDEXNOW_KEY env when omitted)' },
  'public-dir': {
    type: 'string',
    description: 'Directory containing <32-hex-key>.txt verification file (defaults to ./public, ./worker/public, ./web/public)',
  },
  'key-location': { type: 'string', description: 'Explicit IndexNow key file URL (default: https://<domain>/<key>.txt)' },
  'with-bing': {
    type: 'boolean',
    description: 'Also submit via Bing Webmaster SubmitUrlBatch using bing_api_key from Console DB Vault (falls back to SubmitFeed on quota limit)',
  },
  file: { type: 'string', description: 'Optional JSON payload file containing urls/key/domain/sitemap' },
  'allow-insecure-http': { type: 'boolean', description: 'Allow http:// Console URL for local testing' },
} as const

const GROWTH_INDEXNOW_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    dry_run: { type: 'boolean' },
    submitted: { type: 'boolean' },
    domain: { type: 'string' },
    host: { type: 'string' },
    app_id: { type: ['string', 'null'] },
    env: { type: 'string' },
    key_source: { type: 'string' },
    key_location: { type: 'string' },
    sitemap_url: { type: ['string', 'null'] },
    url_count: { type: 'number' },
    urls: { type: 'array' },
    indexnow: { type: 'object' },
    bing: { type: 'object' },
  },
}

const GROWTH_INDEXNOW_SPEC: CommandSpec = {
  id: 'growth.indexnow',
  path: ['growth', 'indexnow'],
  summary:
    'Push sitemap or explicit URLs to IndexNow (auto-detecting 32-char hex key under --public-dir) and optionally Bing Webmaster API via Console DB Vault with SubmitFeed quota fallback',
  inputSchema: {
    type: 'object',
    properties: GROWTH_INDEXNOW_INPUT_PROPERTIES,
  },
  outputSchema: GROWTH_INDEXNOW_OUTPUT_SCHEMA,
  effects: { local: 'read', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read', 'network.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Pushing newly published or updated canonical URLs or full sitemaps to IndexNow and Bing Webmaster Tools right after deployment'],
  avoidWhen: ['Submitting non-canonical, staging, or noindex URLs'],
  examples: [
    'aisaaskit growth indexnow --domain aisaaskit.app --urls https://aisaaskit.app/ --with-bing --dry-run --json',
    'aisaaskit growth indexnow --domain aisaaskit.app --env production --sitemap https://aisaaskit.app/sitemap.xml --public-dir ./public --with-bing --json',
    'aisaaskit growth indexnow --project chaos --env production --urls https://alchemix.com/,https://alchemix.com/games --key my-key --dry-run --json',
  ],
}

const GROWTH_CHANGE_LOG_SPEC: CommandSpec = {
  id: 'growth.change.log',
  path: ['growth', 'change', 'log'],
  summary: 'Record an idempotent release or growth change with commit lineage, hypothesis, expected metric, and guardrails',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      dir: { type: 'string', description: 'Local project repository directory (defaults to linked --project dir or cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      key: { type: 'string', description: 'Idempotency key (defaults to deterministic hash of summary + commit)' },
      category: { type: 'string', description: 'Change category (e.g. copy, seo, pricing, onboarding, ui)' },
      summary: { type: 'string', description: 'Concise summary title of the shipped change' },
      title: { type: 'string', description: 'Alias for --summary' },
      'commit-sha': { type: 'string', description: 'Git commit SHA (min 7 chars; auto-read from git rev-parse HEAD if omitted)' },
      'release-id': { type: 'string', description: 'Release identifier (alias for --deploy-id; auto-read from .aisaas/state/releases.json if omitted)' },
      'deploy-id': { type: 'string', description: 'Release or deployment identifier (auto-read from .aisaas/state/releases.json if omitted)' },
      'deployed-at': { type: 'string', description: 'ISO-8601 deployment timestamp override (defaults to matched release deployed_at || created_at in .aisaas/state/releases.json, or current time)' },
      hypothesis: { type: 'string', description: 'Falsifiable causal hypothesis for this change' },
      'expected-metric': { type: 'string', description: 'Primary metric expected to move (e.g. first_value_rate)' },
      direction: { type: 'string', enum: ['up', 'down'], description: 'Expected metric movement direction (default: up)' },
      guardrails: { type: 'string', description: 'Comma-separated guardrail metrics' },
      'finding-ids': { type: 'string', description: 'Comma-separated ticket or finding IDs addressed' },
      file: { type: 'string', description: 'Optional JSON file with change payload fields' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      change_id: { type: 'string' },
      idempotent_replay: { type: 'boolean' },
      change: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Logging a deployed product, SEO, or conversion change before opening an experiment observation window'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth change log --project chaos --env production --summary "Hero CTA copy update" --hypothesis "Clearer CTA lifts tool starts" --expected-metric first_value_rate --commit-sha abc1234 --deploy-id rel-01 --json',
    'aisaaskit growth change log --project chaos --env production --file change.json --json',
  ],
}

const GROWTH_CHANGE_LIST_SPEC: CommandSpec = {
  id: 'growth.change.list',
  path: ['growth', 'change', 'list'],
  summary: 'List recorded product and growth changes for an app',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      key: { type: 'string', description: 'Optional idempotency key filter' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      changes: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reviewing recent shipped changes to correlate metric shifts'],
  avoidWhen: [],
  examples: ['aisaaskit growth change list --project chaos --env production --json'],
}

const GROWTH_EXPERIMENT_CREATE_SPEC: CommandSpec = {
  id: 'growth.experiment.create',
  path: ['growth', 'experiment', 'create'],
  summary: 'Create a bounded observation-window growth experiment linked to a logged change',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      'change-id': { type: 'string', description: 'Linked change_id from `growth change log`' },
      name: { type: 'string', description: 'Short experiment name' },
      hypothesis: { type: 'string', description: 'Falsifiable experiment hypothesis' },
      'primary-metric': { type: 'string', description: 'Primary 1P evaluation metric (e.g. first_value_rate)' },
      'baseline-value': { type: 'number', description: 'Optional baseline metric value before change' },
      'min-sample-size': { type: 'number', description: 'Minimum sample size required before verdict (default: 100)' },
      'window-days': { type: 'number', description: 'Observation window duration in days (default: 14)' },
      'target-page': { type: 'string', description: 'Optional target route path' },
      guardrails: { type: 'string', description: 'Optional comma-separated guardrail metrics' },
      file: { type: 'string', description: 'Optional JSON file with experiment parameters' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      experiment_id: { type: 'string' },
      status: { type: 'string' },
      window_days: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Starting a disciplined observation window after deploying a single-canary growth change'],
  avoidWhen: ['Another experiment or ML canary is already active on the same app'],
  examples: [
    'aisaaskit growth experiment create --project chaos --env production --change-id chg-01 --name "Hero CTA" --hypothesis "Higher tool starts" --primary-metric first_value_rate --window-days 14 --min-sample-size 200 --json',
  ],
}

const GROWTH_EXPERIMENT_LIST_SPEC: CommandSpec = {
  id: 'growth.experiment.list',
  path: ['growth', 'experiment', 'list'],
  summary: 'List active and historical growth experiments for an app',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      experiments: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking running experiments and observation window completion dates'],
  avoidWhen: [],
  examples: ['aisaaskit growth experiment list --project chaos --env production --json'],
}

const GROWTH_EXPERIMENT_EVALUATE_SPEC: CommandSpec = {
  id: 'growth.experiment.evaluate',
  path: ['growth', 'experiment', 'evaluate'],
  summary: 'Evaluate an experiment against its observation window, minimum sample size, and native 1P conversion events',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      id: { type: 'string', description: 'Experiment ID (can also be passed as positional <id>)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      experiment_id: { type: 'string' },
      verdict: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Computing experiment verdict once window_days and min_sample_size are satisfied'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth experiment evaluate exp-01 --project chaos --env production --json',
    'aisaaskit growth experiment evaluate --id exp-01 --project chaos --env production --json',
  ],
}

const GROWTH_EXPERIMENT_STOP_SPEC: CommandSpec = {
  id: 'growth.experiment.stop',
  path: ['growth', 'experiment', 'stop'],
  summary: 'Stop a running experiment and record final verdict and rationale',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      id: { type: 'string', description: 'Experiment ID (can also be passed as positional <id>)' },
      verdict: {
        type: 'string',
        enum: [...STOP_EXPERIMENT_VERDICTS],
        description: 'Final verdict (win, loss, inconclusive, rollback, keep, improved, regressed, unchanged)',
      },
      reason: { type: 'string', description: 'Reason for stopping the experiment' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      stopped_at: { type: 'string' },
      verdict: { type: ['string', 'null'] },
      verdict_id: { type: ['string', 'null'] },
      reason: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Closing a completed experiment or halting early due to a P0 guardrail regression'],
  avoidWhen: ['Aborting an healthy experiment inside its observation window without P0 evidence'],
  examples: [
    'aisaaskit growth experiment stop exp-01 --project chaos --env production --verdict rollback --reason "P0 regression" --json',
  ],
}

const GROWTH_DISTRIBUTION_ADD_SPEC: CommandSpec = {
  id: 'growth.distribution.add',
  path: ['growth', 'distribution', 'add'],
  summary: 'Register or update an external distribution submission (directory, store extension, outreach, GitHub PR, newsletter)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      'asset-id': { type: 'string', description: 'Optional existing asset_id to update in-place without creating a duplicate' },
      channel: {
        type: 'string',
        description:
          'Distribution channel name (canonical: directory, community, producthunt, hackernews, indiehackers, github_pr, chrome_web_store, gmail, reddit, x, newsletter; common aliases auto-normalized)',
      },
      'target-name': { type: 'string', description: 'Target directory, publication, or listing title' },
      'target-url': { type: 'string', description: 'Destination directory or submission page URL' },
      'submitted-url': { type: 'string', description: 'Live listing or submitted campaign URL' },
      status: {
        type: 'string',
        enum: ['planned', 'submitted', 'approved', 'live', 'rejected', 'needs_update'],
        description: 'Submission lifecycle status (default: submitted)',
      },
      'cost-usd': { type: 'number', description: 'Optional listing or sponsorship cost in USD' },
      notes: { type: 'string', description: 'Optional submission notes or follow-up details' },
      kind: {
        type: 'string',
        enum: ['directory', 'outreach', 'store_extension', 'github_pr', 'newsletter', 'other'],
        description: 'Optional asset kind override',
      },
      'utm-campaign': { type: 'string', description: 'Optional UTM campaign tag' },
      'local-version': { type: 'string', description: 'Optional local package/extension version' },
      'live-version': { type: 'string', description: 'Optional live store version' },
      file: { type: 'string', description: 'Optional JSON payload file' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      asset_id: { type: 'string' },
      channel: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Logging external launches, directory submissions, extension store updates, and backlink outreach'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth distribution add --project chaos --env production --channel directory --target-name "There Is An AI For That" --submitted-url https://alchemix.com --status submitted --json',
  ],
}

const GROWTH_DISTRIBUTION_LIST_SPEC: CommandSpec = {
  id: 'growth.distribution.list',
  path: ['growth', 'distribution', 'list'],
  summary: 'List tracked external distribution submissions and version drift for an app',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      channel: { type: 'string', description: 'Optional channel filter' },
      status: { type: 'string', description: 'Optional status filter' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'number' },
      assets: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing directory coverage, pending submissions, and store extension version parity'],
  avoidWhen: [],
  examples: ['aisaaskit growth distribution list --project chaos --env production --json'],
}

const GROWTH_DISTRIBUTION_DELETE_SPEC: CommandSpec = {
  id: 'growth.distribution.delete',
  path: ['growth', 'distribution', 'delete'],
  summary: 'Delete a tracked distribution asset by asset_id (e.g. duplicate or obsolete submission)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      'asset-id': { type: 'string', description: 'Distribution asset ID to delete (or pass as positional argument)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      deleted: { type: 'boolean' },
      asset_id: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Removing duplicate or erroneous distribution ledger rows'],
  avoidWhen: [],
  examples: ['aisaaskit growth distribution delete dist-6c84ed0ae65e --project adpulse --env production --json'],
}

const GROWTH_DISTRIBUTION_SYNC_PRS_SPEC: CommandSpec = {
  id: 'growth.distribution.sync_prs',
  path: ['growth', 'distribution', 'sync-prs'],
  summary: 'Sync live GitHub PR state (open/merged/closed) and blocking comments for tracked github_pr distribution assets',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      apply: { type: 'boolean', description: 'Write drifted PR statuses (merged -> live, closed -> rejected) back to Console' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      checked_count: { type: 'number' },
      drift_count: { type: 'number' },
      updated_count: { type: 'number' },
      prs: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking whether tracked Awesome-list / directory GitHub PRs were merged, closed, or blocked by bot comments'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth distribution sync-prs --project adpulse --env production --json',
    'aisaaskit growth distribution sync-prs --project adpulse --env production --apply --json',
  ],
}

const GROWTH_SYNC_STATUS_SPEC: CommandSpec = {
  id: 'growth.sync.status',
  path: ['growth', 'sync', 'status'],
  summary: 'Inspect unified data source health watermarks and recent analytics sync runs (single app or fleet-wide)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID (omit or pass --all for fleet-wide check)' },
      all: { type: 'boolean', description: 'Inspect across all apps in the fleet' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      limit: { type: 'number', description: 'Max recent sync runs to return (default: 20)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      sources_health: { type: ['object', 'array'] },
      recent_runs: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying tracking freshness, GSC/GA4/1P watermarks, and recent sync runs before diagnosing metrics'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth sync status --env production --json',
    'aisaaskit growth sync status --project chaos --env production --json',
  ],
}

const GROWTH_SYNC_RUN_SPEC: CommandSpec = {
  id: 'growth.sync.run',
  path: ['growth', 'sync', 'run'],
  summary: 'Trigger native D1 rollup & external collectors (GSC, Bing, OpenSEO, AdSense, Adsterra, CWS) or sync Wrangler D1 QA events (--local-events)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional single or comma-separated project IDs (omit or pass --all for fleet-wide)' },
      all: { type: 'boolean', description: 'Sync all apps (or replay all QA events when --local-events is set)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
      mode: { type: 'string', enum: ['all', 'rollup', 'collectors'], description: 'Native sync mode: all (rollup + fast collectors), rollup, or collectors' },
      collectors: { type: 'string', description: 'Comma-separated collectors (gsc,google_indexing,bing_indexing,openseo,adsterra,adsense,cws)' },
      'local-events': { type: 'boolean', description: 'Sync Wrangler D1 internal QA events via syncQAEvents' },
      dir: { type: 'string', description: 'Local project directory for --local-events' },
      remote: { type: 'boolean', description: 'Query remote sandbox Wrangler D1 when --local-events is set' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write', 'logs.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Triggering on-demand native D1 rollup and external SEO/ad collectors or syncing sandbox QA events'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth sync run --env production --days 7 --json',
    'aisaaskit growth sync run --env production --collectors gsc,bing_indexing,openseo --json',
    'aisaaskit growth sync run --project chaos --env production --mode rollup --json',
    'aisaaskit growth sync run --project chaos --env sandbox --local-events --dry-run --json',
  ],
}

const GROWTH_COLLECTOR_LIST_SPEC: CommandSpec = {
  id: 'growth.collector.list',
  path: ['growth', 'collector', 'list'],
  summary: 'List configured native external data collectors (GSC, Bing, OpenSEO, AdSense, Adsterra, CWS) and last run statuses',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional filter by project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
    },
  },
  outputSchema: { type: 'object', properties: { count: { type: 'number' }, collectors: { type: 'array' } } },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting which automated external collectors are enabled per project'],
  avoidWhen: [],
  examples: ['aisaaskit growth collector list --env production --json'],
}

const GROWTH_COLLECTOR_SET_SPEC: CommandSpec = {
  id: 'growth.collector.set',
  path: ['growth', 'collector', 'set'],
  summary: 'Create, update, enable, or disable a native external collector in Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      type: {
        type: 'string',
        enum: ['gsc', 'google_indexing', 'bing_indexing', 'openseo', 'adsense', 'adsterra', 'cws', 'cloudflare'],
        description: 'Collector type',
      },
      enabled: { type: 'boolean', default: true, description: 'Enable or disable the collector (default: true)' },
      config: { type: 'string', description: 'Optional JSON config object (e.g. {"gsc_property":"https://example.com/"})' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project', 'type'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Enabling or configuring GSC, Bing, OpenSEO, AdSense, Adsterra, or CWS collectors without manual SQL'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth collector set --project aisaaskit --type gsc --config \'{"gsc_property":"https://aisaaskit.app/"}\' --json',
  ],
}

const GROWTH_COLLECTOR_DELETE_SPEC: CommandSpec = {
  id: 'growth.collector.delete',
  path: ['growth', 'collector', 'delete'],
  summary: 'Remove a configured native external collector from Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      type: { type: 'string', description: 'Collector type to remove' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project', 'type'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, deleted: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Removing an unwanted collector configuration'],
  avoidWhen: [],
  examples: ['aisaaskit growth collector delete --project chaos --type cloudflare --json'],
}

const GROWTH_SEO_VERIFY_SPEC: CommandSpec = {
  id: 'growth.seo.verify',
  path: ['growth', 'seo-verify'],
  summary: 'Issue verification tokens or execute automated Google Search Console + Bing Webmaster site verification, sitemap submission, and collector onboarding',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      engines: { type: 'string', description: 'Comma-separated engines: gsc,bing (default: gsc,bing)' },
      action: { type: 'string', enum: ['token', 'verify', 'submit_sitemap'], default: 'verify', description: 'Action: token (fetch verification files), verify (verify + register + submit sitemap + enable collectors), or submit_sitemap' },
      domain: { type: 'string', description: 'Optional domain override' },
      'gsc-property': { type: 'string', description: 'Optional GSC property URL override' },
      sitemap: { type: 'string', description: 'Optional sitemap URL override' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, engines: { type: 'object' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Onboarding a newly deployed production domain into Google Search Console and Bing Webmaster Tools via API'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth seo-verify --project aisaaskit --action token --json',
    'aisaaskit growth seo-verify --project aisaaskit --action verify --engines gsc,bing --json',
  ],
}

const GROWTH_EVAL_SPEC: CommandSpec = {
  id: 'growth.eval',
  path: ['growth', 'eval'],
  summary: 'Trigger on-demand SEO/GEO rubric v5 evaluation for a project in Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, eval: { type: 'object' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running an immediate SEO/GEO rubric v5 health & score check after a deployment'],
  avoidWhen: [],
  examples: ['aisaaskit growth eval --project chaos --env production --json'],
}

const GROWTH_UPTIME_SPEC: CommandSpec = {
  id: 'growth.uptime',
  path: ['growth', 'uptime'],
  summary: 'Trigger on-demand live HTTP uptime probe for one project or the entire fleet in Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID (omit for all projects)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying live availability and latency of production sites from Control Plane'],
  avoidWhen: [],
  examples: ['aisaaskit growth uptime --project shopguard --env production --json'],
}

const GROWTH_GEO_EVOLVE_SPEC: CommandSpec = {
  id: 'growth.geo.evolve',
  path: ['growth', 'geo-evolve'],
  summary: 'Run autonomous GEO evaluation + deduplicated SEO/GEO evolution ticket loop in Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID (omit for all active sites)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
      'dry-run': { type: 'boolean', description: 'Preview candidate GEO evolution tickets without creating them' },
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, evaluated: { type: 'number' }, tickets_created: { type: 'number' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Evaluating live GEO scores across prod sites and emitting deduplicated optimization tickets'],
  avoidWhen: [],
  examples: ['aisaaskit growth geo-evolve --env production --json'],
}

const GROWTH_CRED_LIST_SPEC: CommandSpec = {
  id: 'growth.cred.list',
  path: ['growth', 'cred', 'list'],
  summary: 'List encrypted platform credentials, masked previews, and health status from the Console DB Credential Vault',
  inputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, credentials: { type: 'array' } } },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking status and expiry of platform credentials stored in the Console DB Vault'],
  avoidWhen: [],
  examples: ['aisaaskit growth cred list --json'],
}

const GROWTH_CRED_SET_SPEC: CommandSpec = {
  id: 'growth.cred.set',
  path: ['growth', 'cred', 'set'],
  summary: 'Encrypt and upsert a platform credential into the Console DB Credential Vault (zero local files)',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Credential key (e.g. bing_api_key, openseo_api_key, adsterra_api_token, google_oauth)' },
      value: { type: 'string', description: 'API key, token, or refresh_token value (encrypted AES-GCM in D1)' },
      'base-url': { type: 'string', description: 'Optional base URL (e.g. https://mcp.example.com)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
    required: ['key', 'value'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, credential: { type: 'object' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Saving or rotating a platform API key centrally in the Console DB Vault'],
  avoidWhen: [],
  examples: ['aisaaskit growth cred set --key bing_api_key --value <secret> --json'],
}

const GROWTH_CRED_DELETE_SPEC: CommandSpec = {
  id: 'growth.cred.delete',
  path: ['growth', 'cred', 'delete'],
  summary: 'Remove a database credential override from the Console DB Credential Vault',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Credential key to delete' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
    required: ['key'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, deleted: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Removing a stored DB override in the Console Credential Vault'],
  avoidWhen: [],
  examples: ['aisaaskit growth cred delete --key openseo_api_key --json'],
}

const GROWTH_CRED_CHECK_SPEC: CommandSpec = {
  id: 'growth.cred.check',
  path: ['growth', 'cred', 'check'],
  summary: 'Probe all (or one) Console DB Vault credentials, auto-renew OAuth tokens, and alert Feishu if expired',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Optional single credential key to check' },
      notify: { type: 'boolean', default: true, description: 'Send Feishu group human-takeover alert on expiry' },
      'force-notify': { type: 'boolean', default: false, description: 'Bypass 12h Feishu notification cooldown' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, healthy: { type: 'number' }, expired: { type: 'number' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Probing health and auto-renewing platform credentials stored in Console DB Vault'],
  avoidWhen: [],
  examples: ['aisaaskit growth cred check --json'],
}

const BLOCKED_CRED_EXEC_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
])

const CONSOLE_BEARER_ENV_KEYS = [
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_BOOTSTRAPPED_TOKEN',
] as const

function collectVaultSecretRedactions(
  resolved: {
    env_vars?: Record<string, string>
    credentials?: Record<
      string,
      {
        payload?: Record<string, unknown>
        env_vars?: Record<string, string>
      }
    >
  },
  extraSecrets: readonly string[] = [],
): string[] {
  const candidates = new Set<string>()
  const isPlainBaseOriginUrl = (key: string, val: string): boolean => {
    if (!/(?:_BASE_URL|_API_URL|_MCP_URL|_ORIGIN)$/i.test(key)) return false
    try {
      const parsed = new URL(val)
      return (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        !parsed.username &&
        !parsed.password &&
        (parsed.pathname === '/' || parsed.pathname === '') &&
        !parsed.search
      )
    } catch {
      return false
    }
  }
  const addStringVariants = (trimmed: string): void => {
    candidates.add(trimmed)
    if (trimmed.length >= 6) {
      const jsonEscaped = JSON.stringify(trimmed).slice(1, -1)
      if (jsonEscaped && jsonEscaped !== trimmed) {
        candidates.add(jsonEscaped)
      }
      const encoded = encodeURIComponent(trimmed)
      if (encoded !== trimmed) {
        candidates.add(encoded)
        const encodedLower = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())
        if (encodedLower !== encoded) {
          candidates.add(encodedLower)
        }
      }
      candidates.add(Buffer.from(trimmed, 'utf8').toString('base64'))
      candidates.add(Buffer.from(trimmed, 'utf8').toString('base64url'))
      candidates.add(Buffer.from(`${trimmed}\n`, 'utf8').toString('base64'))
      candidates.add(Buffer.from(`${trimmed}\n`, 'utf8').toString('base64url'))
    }
  }
  const visited = new WeakSet<object>()
  const addCandidate = (raw: unknown, keyHint = '', depth = 0): void => {
    if (raw === null || raw === undefined || depth > 12) return
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (trimmed.length < 3) return
      if (keyHint && isPlainBaseOriginUrl(keyHint, trimmed)) return
      addStringVariants(trimmed)
      if (trimmed.includes('\n') || trimmed.includes('\r')) {
        for (const rawLine of trimmed.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (line.length < 12) continue
          if (/^-----+(?:BEGIN|END)\b.*-----+$/i.test(line)) continue
          addStringVariants(line)
        }
      }
      return
    }
    if (Array.isArray(raw)) {
      if (visited.has(raw)) return
      visited.add(raw)
      for (const entry of raw) {
        addCandidate(entry, keyHint, depth + 1)
      }
      return
    }
    if (typeof raw === 'object') {
      if (visited.has(raw)) return
      visited.add(raw)
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (k === 'base_url' && typeof v === 'string' && isPlainBaseOriginUrl('BASE_URL', v.trim())) {
          continue
        }
        addCandidate(v, k, depth + 1)
      }
    }
  }

  for (const [k, v] of Object.entries(resolved.env_vars ?? {})) {
    addCandidate(v, k)
  }
  for (const item of Object.values(resolved.credentials ?? {})) {
    if (item?.payload && typeof item.payload === 'object') {
      addCandidate(item.payload, '')
    }
    for (const [ek, ev] of Object.entries(item?.env_vars ?? {})) {
      addCandidate(ev, ek)
    }
  }
  for (const s of extraSecrets) {
    addCandidate(s)
  }

  return Array.from(candidates).sort((a, b) => b.length - a.length)
}

function escapeRegExpLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function redactCredExecOutput(text: string, secrets: readonly string[]): string {
  if (!text || secrets.length === 0) return text
  let out = text
  for (const secret of secrets) {
    if (!secret) continue
    if (out.includes(secret)) {
      out = out.split(secret).join('***REDACTED***')
    }
    if (/%[0-9a-fA-F]{2}/.test(secret)) {
      const pattern = secret
        .split(/(%[0-9a-fA-F]{2})/)
        .map((part) => {
          if (/^%[0-9a-fA-F]{2}$/.test(part)) {
            const hex = part.slice(1)
            const hexPattern = hex
              .split('')
              .map((ch) =>
                /[a-fA-F]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch,
              )
              .join('')
            return `%${hexPattern}`
          }
          return escapeRegExpLiteral(part)
        })
        .join('')
      const re = new RegExp(pattern, 'g')
      out = out.replace(re, '***REDACTED***')
    }
  }
  return out
}

const GROWTH_CRED_EXEC_SPEC: CommandSpec = {
  id: 'growth.cred.exec',
  path: ['growth', 'cred', 'exec'],
  summary: 'Run a local command with fresh decrypted credentials injected in-memory from the Console DB Vault (zero local secret files, output redacted)',
  inputSchema: {
    type: 'object',
    required: ['keys'],
    properties: {
      keys: {
        type: 'string',
        description: 'Required comma-separated credential keys to inject (empty full-vault dumps are rejected)',
      },
      cmd: {
        type: 'string',
        description: 'Command string to execute in non-login bash (-c), or omit and pass safe argv after `--` (or `--argv`)',
      },
      argv: {
        type: 'string',
        description: 'JSON array of argv tokens `[bin, ...args]` executed directly without a shell',
      },
      'timeout-ms': {
        type: 'integer',
        minimum: 100,
        default: 60000,
        description: 'Child process execution timeout in milliseconds (default: 60000)',
      },
      'keep-console-token': {
        type: 'boolean',
        default: false,
        description: 'Preserve AISAAS_CONSOLE_TOKEN in the child environment (stripped by default)',
      },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      exit_code: { type: 'number' },
      injected_vars: { type: 'array' },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Executing local scripts or tools using central Console DB Vault credentials instead of local .env files'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth cred exec --keys openseo_api_key -- curl -sS https://example.com --json',
    'aisaaskit growth cred exec --keys openseo_api_key --cmd "curl -sS -H \\"Authorization: Bearer $OPENSEO_API_KEY\\" $OPENSEO_MCP_URL" --json',
  ],
}

const GROWTH_INDEXNOW_PUSH_SPEC: CommandSpec = {
  id: 'growth.indexnow.push',
  path: ['growth', 'indexnow-push'],
  summary:
    'Compatibility alias for `aisaaskit growth indexnow` (recommended: use `growth indexnow` directly). Push sitemap or explicit URLs to IndexNow and optionally Bing Webmaster API via Console DB Vault with SubmitFeed quota fallback',
  inputSchema: {
    type: 'object',
    properties: GROWTH_INDEXNOW_INPUT_PROPERTIES,
  },
  outputSchema: GROWTH_INDEXNOW_OUTPUT_SCHEMA,
  effects: { local: 'read', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.write', 'dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Compatibility alias for scripts still calling `growth indexnow-push`; prefer `aisaaskit growth indexnow`'],
  avoidWhen: ['Submitting non-canonical, staging, or noindex URLs'],
  examples: [
    'aisaaskit growth indexnow-push --domain aisaaskit.app --env production --urls https://aisaaskit.app/ --dry-run --json',
    'aisaaskit growth indexnow-push --domain aisaaskit.app --env production --sitemap https://aisaaskit.app/sitemap.xml --public-dir ./public --with-bing --json',
  ],
}

const GROWTH_SEO_MATRIX_SPEC: CommandSpec = {
  id: 'growth.seo.matrix',
  path: ['growth', 'seo-matrix'],
  summary:
    'Generate a joint SEO/GEO matrix combining Console GSC/indexing/OpenSEO telemetry with live HTTP probes (max-image-preview:large, image sitemap, hreflang, og:image, AI crawlers, llms.txt)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional single or comma-separated project IDs (omit to scan all active production projects in Console)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'GSC/telemetry lookback window in days (default: 28)' },
      'live-probe': { type: 'boolean', default: true, description: 'Enable concurrent live HTTP probes on homepage, sitemap.xml, robots.txt, and llms.txt (default: true; pass --live-probe=false or --no-live-probe to disable)' },
      'no-live-probe': { type: 'boolean', description: 'Disable live HTTP probes and use Console telemetry only' },
      concurrency: { type: 'number', description: 'Max concurrent sites to query/probe (default: 4)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      days: { type: 'number' },
      live_probe: { type: 'boolean' },
      totals: { type: 'object' },
      sites: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running cross-site or single-site 2025-2026 SEO + GEO war-room audits merging GSC, indexing, OpenSEO AI visibility, and live HTML/sitemap/robots/llms probes'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth seo-matrix --project nts --env production --json',
    'aisaaskit growth seo-matrix --env production --days 28 --live-probe',
  ],
}

// ============================================================================
// Service Registration
// ============================================================================

export function registerGrowthService(registry: CommandRegistry): void {
  registry.registerService('growth', 'builtin')

  // 1. growth.audit
  registry.register(
    GROWTH_AUDIT_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const days = parsePositiveInt(ctx.flags.days, 7)
      const wantDigest = getBooleanFlag(ctx.flags, 'digest')
      const wantTriage = getBooleanFlag(ctx.flags, 'triage')
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        let triageResult: unknown = undefined
        if (wantTriage) {
          const triagePayload = { env, days, dry_run: ctx.dryRun }
          try {
            triageResult = await requestDashboard(
              conn,
              'POST',
              controlApiPath('/action-items/triage-alerts'),
              triagePayload,
            )
          } catch (err) {
            if (isUnmatchedRoute404(err)) {
              triageResult = await requestDashboard(
                conn,
                'POST',
                controlApiPath('/triage-alerts'),
                triagePayload,
              )
            } else {
              throw err
            }
          }
        }

        const qs = new URLSearchParams({ env, days: String(days) })
        const auditData = await requestDashboard<Record<string, unknown>>(
          conn,
          'GET',
          controlApiPath(`/audit?${qs.toString()}`),
        )

        const enrichedAuditData =
          auditData && typeof auditData === 'object'
            ? enrichAuditPayloadWithCws(auditData)
            : auditData

        let digestResult: unknown = undefined
        if (wantDigest) {
          try {
            digestResult = await requestDashboard(
              conn,
              'POST',
              controlApiPath('/digest'),
              { env, days, dry_run: ctx.dryRun },
            )
          } catch (err) {
            if (isUnmatchedRoute404(err)) {
              let portfolioSource: Record<string, unknown> =
                enrichedAuditData && typeof enrichedAuditData === 'object'
                  ? enrichedAuditData
                  : {}
              try {
                const fetchedPortfolio = await requestDashboard<Record<string, unknown>>(
                  conn,
                  'GET',
                  controlApiPath(`/portfolio?${qs.toString()}`),
                )
                portfolioSource =
                  fetchedPortfolio && typeof fetchedPortfolio === 'object'
                    ? enrichAuditPayloadWithCws(fetchedPortfolio)
                    : portfolioSource
              } catch {
                // fall back to formatting from enrichedAuditData
              }
              digestResult = {
                env,
                window_days: days,
                summary_markdown: buildPortfolioDigestMarkdown(env, days, portfolioSource),
              }
            } else {
              throw err
            }
          }
        }

        const merged: Record<string, unknown> = {
          ...(enrichedAuditData && typeof enrichedAuditData === 'object'
            ? enrichedAuditData
            : { audit: enrichedAuditData }),
          ...(triageResult !== undefined ? { triage: triageResult } : {}),
          ...(digestResult !== undefined ? { digest: digestResult } : {}),
        }
        return okResult(GROWTH_AUDIT_SPEC.id, merged)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 2. growth.diagnose
  registry.register(
    GROWTH_DIAGNOSE_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const days = parsePositiveInt(ctx.flags.days, 7)
      const since = getStringFlag(ctx.flags, 'since')?.trim()
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const qs = new URLSearchParams({ days: String(days) })
        if (since) qs.set('since', since)
        const data = await requestDashboard<unknown>(
          conn,
          'GET',
          projectApiPath(appId, env, `/diagnose?${qs.toString()}`),
        )
        const rec = asPlainRecord(data)
        const enriched = rec
          ? attachDiagnoseMcpFunnel(enrichPayloadWithCwsDiagnostics(rec))
          : data
        return okResult(GROWTH_DIAGNOSE_SPEC.id, enriched)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 3. growth.breakdown
  registry.register(
    GROWTH_BREAKDOWN_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const by = getStringFlag(ctx.flags, 'by')?.trim()
      if (!by) {
        throw new CliExecutionError({
          code: 'MISSING_BY_DIMENSION',
          category: 'args',
          reason: 'Required --by <source|page|query|country|language|cohort|ai|device|game|mcp|error> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const days = parsePositiveInt(ctx.flags.days, 7)
      const limit = parsePositiveInt(ctx.flags.limit, 20)
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        let path: string
        if (by === 'mcp') {
          const qs = new URLSearchParams({ days: String(days) })
          path = projectApiPath(appId, env, `/mcp?${qs.toString()}`)
        } else if (by === 'error') {
          const qs = new URLSearchParams({ days: String(days) })
          path = projectApiPath(appId, env, `/errors?${qs.toString()}`)
        } else {
          const apiBy = by === 'ai' ? 'ai_referrals' : by
          const qs = new URLSearchParams({
            by: apiBy,
            days: String(days),
            limit: String(limit),
          })
          path = projectApiPath(appId, env, `/breakdown?${qs.toString()}`)
        }
        const raw = await requestDashboard<unknown>(conn, 'GET', path)
        const obj: Record<string, unknown> =
          raw && typeof raw === 'object' && !Array.isArray(raw)
            ? { ...(raw as Record<string, unknown>) }
            : Array.isArray(raw)
              ? { rows: raw }
              : { value: raw }

        const resolvedWindowDays =
          typeof obj.window_days === 'number' && Number.isFinite(obj.window_days)
            ? obj.window_days
            : typeof obj.days === 'number' && Number.isFinite(obj.days)
              ? obj.days
              : days

        let resolvedRows: unknown[]
        if (Array.isArray(obj.rows)) {
          resolvedRows = obj.rows
        } else if (by === 'error') {
          resolvedRows = Array.isArray(obj.open_findings)
            ? obj.open_findings
            : Array.isArray(obj.errors)
              ? obj.errors
              : Array.isArray(obj.findings)
                ? obj.findings
                : Array.isArray(obj.items)
                  ? obj.items
                  : []
        } else if (by === 'mcp') {
          resolvedRows = Array.isArray(obj.tools)
            ? obj.tools
            : Array.isArray(obj.calls)
              ? obj.calls
              : Array.isArray(obj.endpoints)
                ? obj.endpoints
                : Array.isArray(obj.items)
                  ? obj.items
                  : []
        } else {
          resolvedRows = Array.isArray(obj.items) ? obj.items : []
        }

        const limitedRows =
          ctx.flags.limit !== undefined ? resolvedRows.slice(0, limit) : resolvedRows

        const returnedBy = typeof obj.by === 'string' && obj.by.trim() ? obj.by.trim() : by
        const expectedBy = by === 'ai' ? 'ai_referrals' : by
        const fallbackOccurred = returnedBy !== by && returnedBy !== expectedBy
        const notices: string[] = []
        if (fallbackOccurred) {
          notices.push(
            `Requested breakdown dimension "--by ${by}" is unavailable on this data source; Console returned "${returnedBy}" instead.`,
          )
        }

        const baseNormalized: Record<string, unknown> = {
          ...obj,
          by: returnedBy,
          ...(fallbackOccurred ? { requested_by: by, fallback_occurred: true } : {}),
          window_days: resolvedWindowDays,
          rows: limitedRows,
          ...(by === 'mcp' ? { mcp_funnel: computeMcpFunnel(obj, resolvedRows) } : {}),
        }
        const normalized = enrichPayloadWithCwsDiagnostics(baseNormalized)
        return okResult(GROWTH_BREAKDOWN_SPEC.id, normalized, notices.length > 0 ? { notices } : undefined)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 4. growth.funnel
  registry.register(
    GROWTH_FUNNEL_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const hasDays = ctx.flags.days !== undefined
      const days = parsePositiveInt(ctx.flags.days, 7)
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const suffix = hasDays ? `/funnel?days=${encodeURIComponent(String(days))}` : '/funnel'
        const data = await requestDashboard(conn, 'GET', projectApiPath(appId, env, suffix))
        return okResult(GROWTH_FUNNEL_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 5. growth.economics
  registry.register(
    GROWTH_ECONOMICS_SPEC,
    async (ctx) => {
      const rawEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env
      const explicitFile = getStringFlag(ctx.flags, 'file')?.trim()
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
      const appIdCandidate = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? ctx.positionals[0] ?? '').trim()

      if (rawEnv === 'local' || Boolean(explicitFile)) {
        const file = resolve(dir, explicitFile ?? '.aisaas/state/costs.jsonl')
        const raw = readJsonl<unknown>(file)
        const valid: UsageCostRecord[] = []
        for (const item of raw) {
          const parsed = UsageCostRecordSchema.safeParse(item)
          if (parsed.success) {
            if (!rawEnv || rawEnv === 'local' || parsed.data.env === rawEnv) {
              valid.push(parsed.data)
            }
          }
        }

        let totalCost = 0
        let totalIn = 0
        let totalOut = 0
        const byModel: Record<
          string,
          { calls: number; cost_usd: number; tokens_in: number; tokens_out: number }
        > = {}
        const byFeature: Record<string, { calls: number; cost_usd: number }> = {}

        for (const rec of valid) {
          totalCost += rec.cost_usd
          totalIn += rec.tokens_in
          totalOut += rec.tokens_out
          const mk = `${rec.provider}/${rec.model}`
          byModel[mk] ??= { calls: 0, cost_usd: 0, tokens_in: 0, tokens_out: 0 }
          byModel[mk].calls++
          byModel[mk].cost_usd = Number((byModel[mk].cost_usd + rec.cost_usd).toFixed(6))
          byModel[mk].tokens_in += rec.tokens_in
          byModel[mk].tokens_out += rec.tokens_out

          byFeature[rec.feature] ??= { calls: 0, cost_usd: 0 }
          byFeature[rec.feature].calls++
          byFeature[rec.feature].cost_usd = Number((byFeature[rec.feature].cost_usd + rec.cost_usd).toFixed(6))
        }

        const requestedEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'local'
        return okResult(GROWTH_ECONOMICS_SPEC.id, {
          source: 'local_state',
          app_id: appIdCandidate || null,
          env: requestedEnv,
          file,
          total_calls: valid.length,
          total_cost_usd: Number(totalCost.toFixed(6)),
          total_tokens_in: totalIn,
          total_tokens_out: totalOut,
          by_model: byModel,
          by_feature: byFeature,
        })
      }

      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const days = parsePositiveInt(ctx.flags.days, 7)
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const qs = new URLSearchParams({ days: String(days) })
        const [unitEconomics, revenue] = await Promise.all([
          requestDashboard(conn, 'GET', projectApiPath(appId, env, '/unit-economics')),
          requestDashboard(conn, 'GET', projectApiPath(appId, env, `/revenue?${qs.toString()}`)).catch(
            (e) => (e instanceof DashboardHttpError && e.status === 404 ? null : Promise.reject(e)),
          ),
        ])
        const normalizedRevenue = normalizeRevenueWindow(revenue, days)
        return okResult(GROWTH_ECONOMICS_SPEC.id, {
          source: 'remote_dashboard',
          app_id: appId,
          env,
          days,
          unit_economics: unitEconomics,
          revenue: normalizedRevenue,
        })
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 6. growth.seo
  registry.register(
    GROWTH_SEO_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const days = parsePositiveInt(ctx.flags.days, 7)
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const qs = new URLSearchParams({ days: String(days) })
        let data: unknown
        try {
          data = await requestDashboard(
            conn,
            'GET',
            projectApiPath(appId, env, `/seo/performance?${qs.toString()}`),
          )
        } catch (err) {
          if (isUnmatchedRoute404(err)) {
            data = await requestDashboard(
              conn,
              'GET',
              projectApiPath(appId, env, `/seo?${qs.toString()}`),
            )
          } else {
            throw err
          }
        }
        return okResult(GROWTH_SEO_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // Shared handler for `growth indexnow` (primary) and `growth indexnow-push` (compatibility alias)
  const executeGrowthIndexNowCommand = async (
    ctx: CommandContext,
    commandId: string,
    opts?: { isAlias?: boolean },
  ) => {
    const env = resolveRemoteEnv(ctx, 'production')
    const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
    const appId = (
      getStringFlag(ctx.flags, 'project') ??
      ctx.project ??
      (typeof fileData.app === 'string' ? fileData.app : undefined) ??
      (typeof fileData.project === 'string' ? fileData.project : undefined) ??
      ''
    ).trim()
    const linked = appId ? loadAppLinksState().apps?.[appId] : undefined
    const domain =
      (
        getStringFlag(ctx.flags, 'domain') ??
        (typeof fileData.domain === 'string' ? fileData.domain : undefined) ??
        linked?.domain ??
        ''
      ).trim() || undefined
    const key =
      (
        getStringFlag(ctx.flags, 'key') ??
        (typeof fileData.key === 'string' ? fileData.key : undefined) ??
        ''
      ).trim() || undefined
    const keyLocation =
      (
        getStringFlag(ctx.flags, 'key-location') ??
        (typeof fileData.key_location === 'string' ? fileData.key_location : undefined) ??
        (typeof fileData['key-location'] === 'string' ? String(fileData['key-location']) : undefined) ??
        ''
      ).trim() || undefined

    const rawSitemapFlag = ctx.flags.sitemap
    let sitemapUrl =
      getStringFlag(ctx.flags, 'sitemap')?.trim() ||
      (typeof fileData.sitemap === 'string' ? fileData.sitemap.trim() : undefined) ||
      undefined
    if (!sitemapUrl && rawSitemapFlag === true && domain) {
      sitemapUrl = `https://${normalizeDomainHost(domain)}/sitemap.xml`
    }

    const rawUrls = ctx.flags.urls ?? fileData.urls ?? fileData.url_list ?? fileData.urlList
    const urls = parseStringList(rawUrls)
    const withBing = getBooleanFlag(ctx.flags, 'with-bing')
    const explicitPublicDir = getStringFlag(ctx.flags, 'public-dir')?.trim()

    const baseDir =
      linked?.local_dir && existsSync(linked.local_dir)
        ? resolve(linked.local_dir)
        : resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
    const publicDirs = explicitPublicDir
      ? [resolve(ctx.cwd, explicitPublicDir)]
      : [
          resolve(baseDir, 'public'),
          resolve(baseDir, 'worker', 'public'),
          resolve(baseDir, 'web', 'public'),
          baseDir,
        ]

    const flagUrl = getStringFlag(ctx.flags, 'url')?.trim()
    const flagToken = getStringFlag(ctx.flags, 'token')?.trim()
    const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')

    try {
      const result = await executeIndexNowPush({
        domain,
        key,
        keyLocation,
        publicDirs,
        sitemapUrl,
        urls,
        withBing,
        dryRun: ctx.dryRun,
        env,
        consoleOpts: {
          ...(flagUrl ? { url: flagUrl } : {}),
          ...(flagToken ? { token: flagToken } : {}),
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        },
      })

      const output = {
        ...result,
        submitted: result.indexnow.submitted,
        app_id: appId || null,
        env,
        ...(result.indexnow.http_status !== undefined ? { http_status: result.indexnow.http_status } : {}),
      }

      const notices: string[] = []
      if (opts?.isAlias) {
        notices.push('Compatibility alias: prefer `aisaaskit growth indexnow` directly.')
      }
      if (result.dry_run) {
        notices.push('Dry-run preview: no IndexNow or Bing Webmaster submission sent.')
      }
      if (result.bing.enabled && result.bing.fallback_used) {
        notices.push(
          `Bing SubmitUrlBatch quota reached; automatically fell back to SubmitFeed (${result.bing.feed_url ?? ''}).`,
        )
      }
      if (!result.dry_run && (!result.indexnow.submitted || (result.bing.enabled && !result.bing.submitted))) {
        const reasons = [
          !result.indexnow.submitted ? `indexnow: ${result.indexnow.error ?? 'failed'}` : null,
          result.bing.enabled && !result.bing.submitted ? `bing: ${result.bing.error ?? 'failed'}` : null,
        ].filter(Boolean)
        throw new CliExecutionError({
          code: 'INDEXNOW_PUSH_FAILED',
          category: 'remote',
          reason: reasons.join('; '),
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          data: output,
        })
      }

      return okResult(commandId, output, {
        verdict: 'passed',
        ...(notices.length > 0 ? { notices } : {}),
      })
    } catch (err) {
      if (err instanceof CliExecutionError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      let code: string | null = null
      if (/No URLs to submit/i.test(msg)) code = 'MISSING_URLS'
      else if (/Invalid URL|Unsupported URL/i.test(msg)) code = 'INVALID_URL'
      else if (/URL host mismatch/i.test(msg)) code = 'INDEXNOW_HOST_MISMATCH'
      else if (/IndexNow key not found/i.test(msg)) code = 'MISSING_INDEXNOW_KEY'
      else if (/Unable to determine target/i.test(msg)) code = 'INVALID_INDEXNOW_PUSH_ARGS'

      throw new CliExecutionError({
        code: code ?? 'INDEXNOW_PUSH_FAILED',
        category: code ? 'args' : 'remote',
        reason: msg,
        exitCode: code ? EXIT_CODES.INVALID_ARGS : EXIT_CODES.EXECUTION_FAILED,
      })
    }
  }

  // 7. growth.indexnow
  registry.register(
    GROWTH_INDEXNOW_SPEC,
    async (ctx) => executeGrowthIndexNowCommand(ctx, GROWTH_INDEXNOW_SPEC.id, { isAlias: false }),
    { service: 'growth', owner: 'builtin' },
  )

  // 8. growth.change.log
  registry.register(
    GROWTH_CHANGE_LOG_SPEC,
    async (ctx) => {
      const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
      const appId =
        (
          getStringFlag(ctx.flags, 'project') ??
          ctx.project ??
          (typeof fileData.app === 'string' ? fileData.app : undefined) ??
          (typeof fileData.project_id === 'string' ? fileData.project_id : undefined) ??
          ''
        ).trim() || requireAppId(ctx)
      const env = resolveRemoteEnv(ctx, 'production')

      const summary = (
        getStringFlag(ctx.flags, 'summary') ??
        getStringFlag(ctx.flags, 'title') ??
        (typeof fileData.summary === 'string' ? fileData.summary : undefined) ??
        (typeof fileData.title === 'string' ? fileData.title : undefined) ??
        ''
      ).trim()
      if (!summary) {
        throw new CliExecutionError({
          code: 'MISSING_CHANGE_SUMMARY',
          category: 'args',
          reason: 'Required --summary "<change title>" (or --title, or summary/title in --file) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const category = (
        getStringFlag(ctx.flags, 'category') ??
        (typeof fileData.category === 'string' ? fileData.category : undefined) ??
        ''
      ).trim() || undefined
      const hypothesis = (
        getStringFlag(ctx.flags, 'hypothesis') ??
        (typeof fileData.hypothesis === 'string' ? fileData.hypothesis : undefined) ??
        summary
      ).trim()
      const expectedMetric = (
        getStringFlag(ctx.flags, 'expected-metric') ??
        (typeof fileData.expected_metric === 'string' ? fileData.expected_metric : undefined) ??
        (typeof fileData.metric === 'string' ? fileData.metric : undefined) ??
        'primary_conversion_rate'
      ).trim()
      const directionRaw =
        getStringFlag(ctx.flags, 'direction') ??
        (typeof fileData.direction === 'string' ? fileData.direction : undefined) ??
        'up'
      const direction: 'up' | 'down' = directionRaw === 'down' ? 'down' : 'up'

      const projectDir = resolveChangeProjectDir(ctx, appId)
      const latestRelease = readLatestLocalRelease(projectDir, env)

      const explicitCommitSha = (
        getStringFlag(ctx.flags, 'commit-sha') ??
        (typeof fileData.commit_sha === 'string' ? fileData.commit_sha : undefined) ??
        ''
      ).trim()
      let commitSha: string | null = null
      if (explicitCommitSha) {
        if (isPlaceholderCommitSha(explicitCommitSha)) {
          throw new CliExecutionError({
            code: 'INVALID_COMMIT_SHA',
            category: 'args',
            reason: `Placeholder --commit-sha "${explicitCommitSha}" is not allowed. Omit --commit-sha to auto-read from git HEAD or pass a real commit SHA.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        if (explicitCommitSha.length < 7) {
          throw new CliExecutionError({
            code: 'INVALID_COMMIT_SHA',
            category: 'args',
            reason: `Invalid --commit-sha "${explicitCommitSha}": commit SHA must be at least 7 characters.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        commitSha = explicitCommitSha
      } else {
        const gitHead = readGitHeadCommit(projectDir)
        const releaseSha =
          latestRelease?.commit_sha &&
          latestRelease.commit_sha.length >= 7 &&
          !isPlaceholderCommitSha(latestRelease.commit_sha)
            ? latestRelease.commit_sha
            : null
        commitSha = gitHead ?? releaseSha
      }

      const explicitReleaseId = (
        getStringFlag(ctx.flags, 'release-id') ??
        getStringFlag(ctx.flags, 'deploy-id') ??
        (typeof fileData.release_id === 'string' ? fileData.release_id : undefined) ??
        (typeof fileData.deploy_id === 'string' ? fileData.deploy_id : undefined) ??
        ''
      ).trim()
      let releaseId: string | null = null
      let matchedRelease: LocalReleaseEntry | null = null
      if (explicitReleaseId) {
        if (isPlaceholderReleaseId(explicitReleaseId)) {
          throw new CliExecutionError({
            code: 'INVALID_RELEASE_ID',
            category: 'args',
            reason: `Placeholder --release-id / --deploy-id "${explicitReleaseId}" is not allowed. Omit it to auto-read from .aisaas/state/releases.json or pass a real release ID.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        releaseId = explicitReleaseId
        matchedRelease = findLocalReleaseById(projectDir, explicitReleaseId, env)
      } else {
        matchedRelease = latestRelease
        releaseId = latestRelease?.release_id ?? null
      }

      if (
        !commitSha &&
        matchedRelease?.commit_sha &&
        matchedRelease.commit_sha.length >= 7 &&
        !isPlaceholderCommitSha(matchedRelease.commit_sha)
      ) {
        commitSha = matchedRelease.commit_sha
      }

      const guardrails = parseStringList(ctx.flags.guardrails ?? fileData.guardrails)
      const findingIds = parseStringList(
        ctx.flags['finding-ids'] ?? fileData.finding_ids ?? fileData['finding-ids'],
      )
      const explicitDeployedAt = (
        getStringFlag(ctx.flags, 'deployed-at') ??
        (typeof fileData.deployed_at === 'string' ? fileData.deployed_at : undefined) ??
        ''
      ).trim()
      const matchedReleaseTimestamp =
        matchedRelease?.deployed_at || matchedRelease?.created_at || undefined
      const deployedAt =
        explicitDeployedAt || matchedReleaseTimestamp || new Date().toISOString()
      const idempotencyKey = (
        getStringFlag(ctx.flags, 'key') ??
        (typeof fileData.idempotency_key === 'string' ? fileData.idempotency_key : undefined) ??
        (typeof fileData.key === 'string' ? fileData.key : undefined) ??
        `chg-${createHash('sha256').update(`${appId}:${env}:${commitSha ?? ''}:${releaseId ?? ''}:${summary}`).digest('hex').slice(0, 16)}`
      ).trim()

      const payload: Record<string, unknown> = {
        ...fileData,
        app_id: appId,
        project_id: appId,
        env,
        idempotency_key: idempotencyKey,
        title: summary,
        summary,
        ...(category ? { category } : {}),
        hypothesis,
        metric: expectedMetric,
        expected_metric: expectedMetric,
        direction,
        guardrails,
        release_id: releaseId,
        deploy_id: releaseId,
        commit_sha: commitSha,
        finding_ids: findingIds,
        deployed_at: deployedAt,
      }

      if (ctx.dryRun) {
        return okResult(GROWTH_CHANGE_LOG_SPEC.id, { dry_run: true, payload })
      }

      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(
          conn,
          'POST',
          projectApiPath(appId, env, '/changes'),
          payload,
        )
        return okResult(GROWTH_CHANGE_LOG_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 9. growth.change.list
  registry.register(
    GROWTH_CHANGE_LIST_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const key = getStringFlag(ctx.flags, 'key')?.trim()
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const suffix = key ? `/changes?key=${encodeURIComponent(key)}` : '/changes'
        const data = await requestDashboard(conn, 'GET', projectApiPath(appId, env, suffix))
        return okResult(GROWTH_CHANGE_LIST_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 10. growth.experiment.create
  registry.register(
    GROWTH_EXPERIMENT_CREATE_SPEC,
    async (ctx) => {
      const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
      const appId =
        (
          getStringFlag(ctx.flags, 'project') ??
          ctx.project ??
          (typeof fileData.app === 'string' ? fileData.app : undefined) ??
          (typeof fileData.project_id === 'string' ? fileData.project_id : undefined) ??
          ''
        ).trim() || requireAppId(ctx)
      const env = resolveRemoteEnv(ctx, 'production')

      const changeId = (
        getStringFlag(ctx.flags, 'change-id') ??
        (typeof fileData.change_id === 'string' ? fileData.change_id : undefined) ??
        (typeof fileData['change-id'] === 'string' ? String(fileData['change-id']) : undefined) ??
        ''
      ).trim()
      if (!changeId) {
        throw new CliExecutionError({
          code: 'MISSING_CHANGE_ID',
          category: 'args',
          reason: 'Required --change-id <change_id> (or change_id in --file) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const name = (
        getStringFlag(ctx.flags, 'name') ??
        (typeof fileData.name === 'string' ? fileData.name : undefined) ??
        `Experiment for ${changeId}`
      ).trim()
      const hypothesis = (
        getStringFlag(ctx.flags, 'hypothesis') ??
        (typeof fileData.hypothesis === 'string' ? fileData.hypothesis : undefined) ??
        name
      ).trim()
      const primaryMetric = (
        getStringFlag(ctx.flags, 'primary-metric') ??
        (typeof fileData.primary_metric === 'string' ? fileData.primary_metric : undefined) ??
        'first_value_rate'
      ).trim()
      const baselineValue = parseOptionalFloat(
        ctx.flags['baseline-value'] ?? fileData.baseline_value,
      )
      const minSampleSize = parseOptionalInt(
        ctx.flags['min-sample-size'] ?? fileData.min_sample_size,
      )
      const windowDays = parseOptionalInt(ctx.flags['window-days'] ?? fileData.window_days)
      const targetPage = (
        getStringFlag(ctx.flags, 'target-page') ??
        (typeof fileData.target_page === 'string' ? fileData.target_page : undefined) ??
        ''
      ).trim() || undefined
      const guardrails = parseStringList(ctx.flags.guardrails ?? fileData.guardrails)

      const payload: Record<string, unknown> = {
        ...fileData,
        change_id: changeId,
        name,
        hypothesis,
        primary_metric: primaryMetric,
        ...(targetPage ? { target_page: targetPage } : {}),
        ...(guardrails.length > 0 ? { guardrails } : {}),
        ...(baselineValue !== undefined ? { baseline_value: baselineValue } : {}),
        ...(minSampleSize !== undefined ? { min_sample_size: minSampleSize } : {}),
        ...(windowDays !== undefined ? { window_days: windowDays } : {}),
      }

      if (ctx.dryRun) {
        return okResult(GROWTH_EXPERIMENT_CREATE_SPEC.id, {
          dry_run: true,
          app_id: appId,
          env,
          payload,
        })
      }

      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(
          conn,
          'POST',
          projectApiPath(appId, env, '/experiments'),
          payload,
        )
        return okResult(GROWTH_EXPERIMENT_CREATE_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 11. growth.experiment.list
  registry.register(
    GROWTH_EXPERIMENT_LIST_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const data = await requestDashboard(conn, 'GET', projectApiPath(appId, env, '/experiments'))
        return okResult(GROWTH_EXPERIMENT_LIST_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 12. growth.experiment.evaluate
  registry.register(
    GROWTH_EXPERIMENT_EVALUATE_SPEC,
    async (ctx) => {
      const expId = (getStringFlag(ctx.flags, 'id') ?? ctx.positionals[0] ?? '').trim()
      if (!expId) {
        throw new CliExecutionError({
          code: 'MISSING_EXPERIMENT_ID',
          category: 'args',
          reason: 'Required experiment ID (<id> or --id <experiment_id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const appId = requireAppId(ctx)
      const env = resolveRemoteEnv(ctx, 'production')
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        let data: unknown
        try {
          data = await requestDashboard(
            conn,
            'GET',
            projectApiPath(appId, env, `/experiments/${encodeURIComponent(expId)}/evaluate`),
          )
        } catch (err) {
          if (isUnmatchedRoute404(err)) {
            data = await requestDashboard(
              conn,
              'GET',
              projectApiPath(appId, env, `/experiments/${encodeURIComponent(expId)}/verdict`),
            )
          } else {
            throw err
          }
        }
        const notices: string[] = []
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const rec = data as Record<string, unknown>
          const verdict = rec.verdict && typeof rec.verdict === 'object' ? (rec.verdict as Record<string, unknown>) : null
          const exp = rec.experiment && typeof rec.experiment === 'object' ? (rec.experiment as Record<string, unknown>) : null
          const sampleSize = typeof verdict?.sample_size === 'number' ? verdict.sample_size : null
          const startedAtMs = typeof exp?.started_at === 'string' ? Date.parse(exp.started_at) : NaN
          if (sampleSize === 0 && Number.isFinite(startedAtMs) && Date.now() - startedAtMs > 12 * 3600_000) {
            notices.push(
              'Experiment sample_size is 0 in Console after >12h. Console evaluation reads native 1P events; if this project is bridge-only, verify experiment exposure counts in the app D1 database or enable native 1P event ingestion.',
            )
          }
        }
        return okResult(GROWTH_EXPERIMENT_EVALUATE_SPEC.id, data, notices.length > 0 ? { notices } : undefined)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 13. growth.experiment.stop
  registry.register(
    GROWTH_EXPERIMENT_STOP_SPEC,
    async (ctx) => {
      const expId = (getStringFlag(ctx.flags, 'id') ?? ctx.positionals[0] ?? '').trim()
      if (!expId) {
        throw new CliExecutionError({
          code: 'MISSING_EXPERIMENT_ID',
          category: 'args',
          reason: 'Required experiment ID (<id> or --id <experiment_id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const appId = requireAppId(ctx)
      const env = resolveRemoteEnv(ctx, 'production')
      const verdictRaw = (
        getStringFlag(ctx.flags, 'verdict') ??
        getStringFlag(ctx.flags, 'outcome') ??
        ''
      ).trim()
      const verdict = verdictRaw ? verdictRaw.toLowerCase() : undefined
      if (
        verdict &&
        !(STOP_EXPERIMENT_VERDICTS as readonly string[]).includes(verdict)
      ) {
        throw new CliExecutionError({
          code: 'INVALID_FLAG_VALUE',
          category: 'args',
          reason: `Invalid value "${verdictRaw}" for --verdict. Expected one of: ${STOP_EXPERIMENT_VERDICTS.join(', ')}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const reason = getStringFlag(ctx.flags, 'reason')?.trim()

      const payload: Record<string, unknown> = {
        ...(verdict ? { verdict } : {}),
        ...(reason ? { reason } : {}),
      }

      if (ctx.dryRun) {
        return okResult(GROWTH_EXPERIMENT_STOP_SPEC.id, {
          dry_run: true,
          app_id: appId,
          env,
          experiment_id: expId,
          ...payload,
        })
      }

      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(
          conn,
          'POST',
          projectApiPath(appId, env, `/experiments/${encodeURIComponent(expId)}/stop`),
          payload,
        )
        return okResult(GROWTH_EXPERIMENT_STOP_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 14. growth.distribution.add
  registry.register(
    GROWTH_DISTRIBUTION_ADD_SPEC,
    async (ctx) => {
      const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
      const appId =
        (
          getStringFlag(ctx.flags, 'project') ??
          ctx.project ??
          (typeof fileData.app === 'string' ? fileData.app : undefined) ??
          (typeof fileData.project_id === 'string' ? fileData.project_id : undefined) ??
          ''
        ).trim() || requireAppId(ctx)
      const env = resolveRemoteEnv(ctx, 'production')

      const rawChannel = (
        getStringFlag(ctx.flags, 'channel') ??
        (typeof fileData.channel === 'string' ? fileData.channel : undefined) ??
        ''
      ).trim()
      if (!rawChannel) {
        throw new CliExecutionError({
          code: 'MISSING_CHANNEL',
          category: 'args',
          reason: 'Required --channel <channel> (or channel in --file) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const channel = normalizeDistributionChannel(rawChannel)

      const targetName = (
        getStringFlag(ctx.flags, 'target-name') ??
        (typeof fileData.target_name === 'string' ? fileData.target_name : undefined) ??
        (typeof fileData.title === 'string' ? fileData.title : undefined) ??
        channel
      ).trim()
      const targetUrl = (
        getStringFlag(ctx.flags, 'target-url') ??
        (typeof fileData.target_url === 'string' ? fileData.target_url : undefined) ??
        ''
      ).trim() || undefined
      const submittedUrl = (
        getStringFlag(ctx.flags, 'submitted-url') ??
        (typeof fileData.submitted_url === 'string' ? fileData.submitted_url : undefined) ??
        (typeof fileData.url === 'string' ? fileData.url : undefined) ??
        ''
      ).trim() || undefined
      const status = (
        getStringFlag(ctx.flags, 'status') ??
        (typeof fileData.status === 'string' ? fileData.status : undefined) ??
        'submitted'
      ).trim()
      const costUsd = parseOptionalFloat(ctx.flags['cost-usd'] ?? fileData.cost_usd)
      const notes = (
        getStringFlag(ctx.flags, 'notes') ??
        (typeof fileData.notes === 'string' ? fileData.notes : undefined) ??
        ''
      ).trim() || undefined
      const explicitKind = (
        getStringFlag(ctx.flags, 'kind') ??
        (typeof fileData.kind === 'string' ? fileData.kind : undefined) ??
        ''
      ).trim() || undefined
      const kind = inferDistributionKind(explicitKind, channel)
      const utmCampaign = (
        getStringFlag(ctx.flags, 'utm-campaign') ??
        (typeof fileData.utm_campaign === 'string' ? fileData.utm_campaign : undefined) ??
        ''
      ).trim() || undefined
      const localVersion = (
        getStringFlag(ctx.flags, 'local-version') ??
        (typeof fileData.local_version === 'string' ? fileData.local_version : undefined) ??
        ''
      ).trim() || undefined
      const liveVersion = (
        getStringFlag(ctx.flags, 'live-version') ??
        (typeof fileData.live_version === 'string' ? fileData.live_version : undefined) ??
        ''
      ).trim() || undefined
      const assetId = (
        getStringFlag(ctx.flags, 'asset-id') ??
        (typeof fileData.asset_id === 'string' ? fileData.asset_id : undefined) ??
        ''
      ).trim() || undefined
      const effectiveUrl = submittedUrl ?? targetUrl

      const payload: Record<string, unknown> = {
        ...fileData,
        ...(assetId ? { asset_id: assetId } : {}),
        kind,
        channel,
        title: targetName,
        target_name: targetName,
        status,
        ...(effectiveUrl ? { url: effectiveUrl } : {}),
        ...(targetUrl ? { target_url: targetUrl } : {}),
        ...(submittedUrl ? { submitted_url: submittedUrl } : {}),
        ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
        ...(notes ? { notes } : {}),
        ...(utmCampaign ? { utm_campaign: utmCampaign } : {}),
        ...(localVersion ? { local_version: localVersion } : {}),
        ...(liveVersion ? { live_version: liveVersion } : {}),
      }

      if (ctx.dryRun) {
        return okResult(GROWTH_DISTRIBUTION_ADD_SPEC.id, {
          dry_run: true,
          app_id: appId,
          env,
          payload,
        })
      }

      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(
          conn,
          'POST',
          projectApiPath(appId, env, '/distributions'),
          payload,
        )
        return okResult(GROWTH_DISTRIBUTION_ADD_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 15. growth.distribution.list
  registry.register(
    GROWTH_DISTRIBUTION_LIST_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const channel = getStringFlag(ctx.flags, 'channel')?.trim()
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const qs = new URLSearchParams()
        if (channel) qs.set('channel', channel)
        if (status) qs.set('status', status)
        const suffix = qs.toString() ? `/distributions?${qs.toString()}` : '/distributions'
        const data = await requestDashboard<Record<string, unknown>>(
          conn,
          'GET',
          projectApiPath(appId, env, suffix),
        )
        if (data && typeof data === 'object' && Array.isArray(data.assets) && (channel || status)) {
          const filtered = (data.assets as Array<Record<string, unknown>>).filter((a) => {
            if (channel && String(a.channel ?? '') !== channel) return false
            if (status && String(a.status ?? '') !== status) return false
            return true
          })
          return okResult(GROWTH_DISTRIBUTION_LIST_SPEC.id, {
            ...data,
            total: filtered.length,
            assets: filtered,
          })
        }
        return okResult(GROWTH_DISTRIBUTION_LIST_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 15a. growth.distribution.delete
  registry.register(
    GROWTH_DISTRIBUTION_DELETE_SPEC,
    async (ctx) => {
      const assetId = (getStringFlag(ctx.flags, 'asset-id') ?? ctx.positionals[0] ?? '').trim()
      if (!assetId) {
        throw new CliExecutionError({
          code: 'MISSING_ASSET_ID',
          category: 'args',
          reason: 'Required distribution <asset_id> (or --asset-id <id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run `aisaaskit growth distribution list --project <id> --env production --json` to inspect asset IDs.',
        })
      }
      const appId = requireAppId(ctx)
      const env = resolveRemoteEnv(ctx, 'production')
      if (ctx.dryRun) {
        return okResult(GROWTH_DISTRIBUTION_DELETE_SPEC.id, {
          dry_run: true,
          app_id: appId,
          env,
          asset_id: assetId,
        })
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(
          conn,
          'DELETE',
          projectApiPath(appId, env, `/distributions/${encodeURIComponent(assetId)}`),
        )
        return okResult(GROWTH_DISTRIBUTION_DELETE_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 15b. growth.distribution.sync_prs
  registry.register(
    GROWTH_DISTRIBUTION_SYNC_PRS_SPEC,
    async (ctx) => {
      const appId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const apply = getBooleanFlag(ctx.flags, 'apply') && !ctx.dryRun
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const listData = await requestDashboard<Record<string, unknown>>(
          conn,
          'GET',
          projectApiPath(appId, env, '/distributions'),
        )
        const assets = Array.isArray(listData?.assets)
          ? (listData.assets as Array<Record<string, unknown>>)
          : []
        const prUrlRegex = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/(\d+)/i
        const prShortRegex = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/
        const repoSlugRegex = /\b([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\b/
        const prNumRegex = /#(\d+)\b/
        const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
        const ghHeaders: Record<string, string> = {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'AISaaS-CLI/0.3',
          ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
        }

        const prs: Array<Record<string, unknown>> = []
        let driftCount = 0
        let updatedCount = 0

        for (const asset of assets) {
          const isGithubAsset =
            String(asset.channel ?? '').toLowerCase() === 'github_pr' ||
            String(asset.kind ?? '').toLowerCase() === 'github_pr'
          const candidates = [asset.target_url, asset.url, asset.title, asset.notes]
            .map((v) => (typeof v === 'string' ? v : ''))
            .join(' ')
          let owner = ''
          let repo = ''
          let prNumber = 0
          let itemType: 'pull' | 'issues' = 'pull'
          const urlMatch = prUrlRegex.exec(candidates)
          if (urlMatch) {
            owner = urlMatch[1]
            repo = urlMatch[2]
            itemType = urlMatch[3].toLowerCase() === 'issues' ? 'issues' : 'pull'
            prNumber = Number(urlMatch[4])
          } else if (isGithubAsset) {
            const shortMatch = prShortRegex.exec(candidates)
            if (shortMatch) {
              const [o, r] = shortMatch[1].split('/')
              owner = o
              repo = r
              prNumber = Number(shortMatch[2])
            } else {
              const notesStr = [asset.title, asset.notes].map((v) => (typeof v === 'string' ? v : '')).join(' ')
              const cleanNotes = notesStr.replace(/https?:\/\/\S+/g, ' ')
              const slugMatch = repoSlugRegex.exec(cleanNotes)
              const numMatch = prNumRegex.exec(cleanNotes)
              if (slugMatch && numMatch) {
                owner = slugMatch[1]
                repo = slugMatch[2]
                prNumber = Number(numMatch[1])
              }
            }
          }
          if (!owner || !repo || !Number.isFinite(prNumber) || prNumber <= 0) continue
          const prUrl = `https://github.com/${owner}/${repo}/${itemType}/${prNumber}`
          const consoleStatus = String(asset.status ?? 'submitted')

          let ghState: 'open' | 'merged' | 'completed' | 'closed' | 'unknown' = 'unknown'
          let expectedStatus = consoleStatus
          let latestComment: string | null = null
          let fetchError: string | null = null

          try {
            const apiSegment = itemType === 'issues' ? 'issues' : 'pulls'
            const prRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/${apiSegment}/${prNumber}`, {
              headers: ghHeaders,
              signal: AbortSignal.timeout(10_000),
            })
            if (!prRes.ok) {
              fetchError = `github_http_${prRes.status}`
            } else {
              const prJson = (await prRes.json()) as {
                state?: string
                state_reason?: string | null
                merged?: boolean
                merged_at?: string | null
                comments?: number
              }
              if (itemType === 'issues') {
                if (prJson.state === 'open') {
                  ghState = 'open'
                  expectedStatus = 'submitted'
                } else if (prJson.state === 'closed') {
                  if (prJson.state_reason === 'not_planned') {
                    ghState = 'closed'
                    expectedStatus = 'rejected'
                  } else {
                    ghState = 'completed'
                    expectedStatus = 'live'
                  }
                }
              } else if (prJson.merged || prJson.merged_at) {
                ghState = 'merged'
                expectedStatus = 'live'
              } else if (prJson.state === 'closed') {
                ghState = 'closed'
                expectedStatus = 'rejected'
              } else if (prJson.state === 'open') {
                ghState = 'open'
                expectedStatus = 'submitted'
              }
              if (typeof prJson.comments === 'number' && prJson.comments > 0) {
                const cRes = await fetch(
                  `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=5`,
                  { headers: ghHeaders, signal: AbortSignal.timeout(8_000) },
                )
                if (cRes.ok) {
                  const comments = (await cRes.json()) as Array<{ user?: { login?: string }; body?: string }>
                  const last = comments[comments.length - 1]
                  if (last?.body) {
                    const snippet = last.body.replace(/\s+/g, ' ').trim().slice(0, 180)
                    latestComment = `${last.user?.login ?? 'user'}: ${snippet}`
                  }
                }
              }
            }
          } catch (err) {
            fetchError = err instanceof Error ? err.message : String(err)
          }

          const hasDrift = ghState !== 'unknown' && expectedStatus !== consoleStatus
          if (hasDrift) driftCount += 1

          let updated = false
          if (hasDrift && apply) {
            await requestDashboard(conn, 'POST', projectApiPath(appId, env, '/distributions'), {
              ...(asset.asset_id ? { asset_id: String(asset.asset_id) } : {}),
              channel: String(asset.channel ?? 'github_pr'),
              kind: String(asset.kind ?? 'github_pr'),
              target_name: String(asset.title ?? asset.target_name ?? `${owner}/${repo}#${prNumber}`),
              title: String(asset.title ?? `${owner}/${repo}#${prNumber}`),
              target_url: prUrl,
              url: String(asset.url ?? prUrl),
              submitted_url: String(asset.url ?? prUrl),
              status: expectedStatus,
              notes: `Synced from GitHub ${itemType === 'issues' ? 'Issue' : 'PR'} (${ghState}): ${prUrl}`,
            })
            updated = true
            updatedCount += 1
          }

          prs.push({
            asset_id: asset.asset_id ?? null,
            title: asset.title ?? `${owner}/${repo}#${prNumber}`,
            repo: `${owner}/${repo}`,
            pr_number: prNumber,
            pr_url: prUrl,
            console_status: consoleStatus,
            github_state: ghState,
            expected_status: expectedStatus,
            drift: hasDrift,
            updated,
            ...(latestComment ? { latest_comment: latestComment } : {}),
            ...(fetchError ? { error: fetchError } : {}),
          })
        }

        return okResult(GROWTH_DISTRIBUTION_SYNC_PRS_SPEC.id, {
          project_id: appId,
          env,
          checked_count: prs.length,
          drift_count: driftCount,
          updated_count: updatedCount,
          dry_run: ctx.dryRun || !apply,
          prs,
        })
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 16. growth.sync.status
  registry.register(
    GROWTH_SYNC_STATUS_SPEC,
    async (ctx) => {
      const isAll = getBooleanFlag(ctx.flags, 'all')
      const appId = isAll ? undefined : (getStringFlag(ctx.flags, 'project') ?? ctx.project)?.trim() || undefined
      const env = resolveRemoteEnv(ctx, 'production')
      const limit = parsePositiveInt(ctx.flags.limit, 20)
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        const qs = new URLSearchParams({ env, limit: String(limit) })
        if (appId) {
          qs.set('app', appId)
          qs.set('project_id', appId)
        }

        try {
          const [sourcesCheck, syncStatus] = await Promise.all([
            requestDashboard<unknown>(conn, 'GET', controlApiPath(`/sources/check?${qs.toString()}`)),
            requestDashboard<Record<string, unknown>>(
              conn,
              'GET',
              controlApiPath(`/sync/status?${qs.toString()}`),
            ),
          ])
          const runs = Array.isArray(syncStatus?.runs)
            ? syncStatus.runs
            : Array.isArray(syncStatus?.sync_runs)
              ? syncStatus.sync_runs
              : Array.isArray(syncStatus?.recent_runs)
                ? syncStatus.recent_runs
                : syncStatus
          return okResult(GROWTH_SYNC_STATUS_SPEC.id, {
            env,
            app_id: appId ?? null,
            fleet_wide: !appId,
            sources_health: sourcesCheck,
            recent_runs: Array.isArray(runs) ? runs.slice(0, limit) : runs,
          })
        } catch (err) {
          if (!isUnmatchedRoute404(err)) throw err
        }

        // Real Control Plane per-project fallback (/v1/projects/:id/environments/:env/{sources,sync-runs})
        let targetIds: string[] = []
        if (appId) {
          targetIds = [appId]
        } else {
          const projRes = await requestDashboard<{ projects?: Array<{ project_id?: string }> }>(
            conn,
            'GET',
            controlApiPath('/projects'),
          )
          targetIds = (projRes.projects ?? [])
            .map((p) => String(p.project_id ?? '').trim())
            .filter(Boolean)
        }

        const perProject = await Promise.all(
          targetIds.map(async (pid) => {
            const [sources, runsRes] = await Promise.all([
              requestDashboard<Record<string, unknown>>(
                conn,
                'GET',
                projectApiPath(pid, env, '/sources'),
              ),
              requestDashboard<{ sync_runs?: Array<Record<string, unknown>> }>(
                conn,
                'GET',
                projectApiPath(pid, env, '/sync-runs'),
              ),
            ])
            const taggedRuns: Array<Record<string, unknown>> = (runsRes.sync_runs ?? []).map((r) => ({
              app_id: pid,
              project_id: pid,
              ...r,
            }))
            return { app_id: pid, sources, runs: taggedRuns }
          }),
        )

        const allRuns = perProject
          .flatMap((p) => p.runs)
          .sort((a, b) =>
            String(b.started_at ?? b.created_at ?? '').localeCompare(
              String(a.started_at ?? a.created_at ?? ''),
            ),
          )
          .slice(0, limit)

        return okResult(GROWTH_SYNC_STATUS_SPEC.id, {
          env,
          app_id: appId ?? null,
          fleet_wide: !appId,
          sources_health: appId && perProject.length === 1 ? perProject[0].sources : perProject.map((p) => ({ app_id: p.app_id, ...p.sources })),
          recent_runs: allRuns,
        })
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 17. growth.sync.run
  registry.register(
    GROWTH_SYNC_RUN_SPEC,
    async (ctx) => {
      const localEvents = getBooleanFlag(ctx.flags, 'local-events')
      const isAll = getBooleanFlag(ctx.flags, 'all')
      const rawEnv = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production') as TargetEnv

      if (localEvents) {
        const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
        const appId = getStringFlag(ctx.flags, 'project')?.trim() || ctx.project
        const remote = getBooleanFlag(ctx.flags, 'remote')
        const urlOverride = getStringFlag(ctx.flags, 'url')?.trim()
        const tokenOverride = getStringFlag(ctx.flags, 'token')?.trim()
        try {
          const synced = await syncQAEvents({
            dir,
            app: appId,
            env: rawEnv,
            remote,
            dryRun: ctx.dryRun,
            all: isAll,
            ...(urlOverride ? { dashboardUrl: urlOverride } : {}),
            ...(tokenOverride ? { token: tokenOverride } : {}),
          })
          return okResult(GROWTH_SYNC_RUN_SPEC.id, synced, { verdict: 'passed' })
        } catch (err) {
          if (err instanceof CliExecutionError) throw err
          throw new CliExecutionError({
            code: 'EVENTS_SYNC_FAILED',
            category: 'execution',
            reason: err instanceof Error ? err.message : String(err),
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
      }

      if (rawEnv === 'local') {
        throw new CliExecutionError({
          code: 'INVALID_SYNC_ENV',
          category: 'args',
          reason: 'Remote analytics sync requires `--env sandbox` or `--env production` (or pass `--local-events --env sandbox` for D1 QA events).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const env: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'
      const days = parsePositiveInt(ctx.flags.days, 7)
      const rawApp = isAll ? '' : (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim()
      const apps = parseStringList(rawApp)
      const mode = getStringFlag(ctx.flags, 'mode')?.trim()
      const collectors = parseStringList(getStringFlag(ctx.flags, 'collectors') ?? '')

      if (ctx.dryRun) {
        return okResult(GROWTH_SYNC_RUN_SPEC.id, {
          dry_run: true,
          env,
          days,
          mode: mode || (collectors.length > 0 ? 'collectors' : 'all'),
          collectors,
          all: isAll || apps.length === 0,
          apps,
        })
      }

      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const body: Record<string, unknown> = {
          env,
          days,
          all: isAll || apps.length === 0,
          ...(mode ? { mode } : {}),
          ...(collectors.length > 0 ? { collectors } : {}),
          ...(apps.length === 1 ? { app: apps[0], project_id: apps[0] } : {}),
          ...(apps.length > 0 ? { apps } : {}),
        }

        try {
          const data = await requestDashboard(conn, 'POST', controlApiPath('/sync/run'), body)
          return okResult(GROWTH_SYNC_RUN_SPEC.id, data)
        } catch (err) {
          if (!isUnmatchedRoute404(err)) throw err
        }

        // Control Plane /v1/control/sync/trigger (native D1 rollup + external collectors)
        if (apps.length <= 1) {
          const triggerBody: Record<string, unknown> = {
            env,
            days,
            ...(mode ? { mode } : {}),
            ...(collectors.length > 0 ? { collectors } : {}),
            ...(apps.length === 1 ? { project_id: apps[0] } : {}),
          }
          const data = await requestDashboard(conn, 'POST', controlApiPath('/sync/trigger'), triggerBody)
          return okResult(GROWTH_SYNC_RUN_SPEC.id, data)
        }

        const results = await Promise.all(
          apps.map((pid) =>
            requestDashboard(conn, 'POST', controlApiPath('/sync/trigger'), {
              project_id: pid,
              env,
              days,
              ...(mode ? { mode } : {}),
              ...(collectors.length > 0 ? { collectors } : {}),
            }),
          ),
        )
        return okResult(GROWTH_SYNC_RUN_SPEC.id, {
          ok: true,
          env,
          days,
          apps,
          results,
        })
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 18. growth.collector.list
  registry.register(
    GROWTH_COLLECTOR_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const qs = new URLSearchParams({ env })
        if (projectId) qs.set('project_id', projectId)
        const data = await requestDashboard(conn, 'GET', `${controlApiPath('/collectors')}?${qs.toString()}`)
        return okResult(GROWTH_COLLECTOR_LIST_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 19. growth.collector.set
  registry.register(
    GROWTH_COLLECTOR_SET_SPEC,
    async (ctx) => {
      const projectId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const collectorType = getStringFlag(ctx.flags, 'type')?.trim()
      if (!collectorType) {
        throw new CliExecutionError({
          code: 'MISSING_COLLECTOR_TYPE',
          category: 'args',
          reason: 'Required `--type <gsc|google_indexing|bing_indexing|openseo|adsense|adsterra|cws|cloudflare>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const rawEnabled = ctx.flags.enabled
      const enabled = rawEnabled === false || String(rawEnabled ?? '').toLowerCase() === 'false' ? false : true
      const rawCfg = getStringFlag(ctx.flags, 'config')?.trim()
      let configObj: Record<string, unknown> = {}
      if (rawCfg) {
        try {
          const parsed = JSON.parse(rawCfg) as unknown
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('config must be a JSON object')
          }
          configObj = parsed as Record<string, unknown>
        } catch (err) {
          throw new CliExecutionError({
            code: 'INVALID_COLLECTOR_CONFIG',
            category: 'args',
            reason: `Invalid JSON for --config: ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'PUT', controlApiPath('/collectors'), {
          project_id: projectId,
          env,
          collector_type: collectorType,
          enabled,
          config: configObj,
        })
        return okResult(GROWTH_COLLECTOR_SET_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 20. growth.collector.delete
  registry.register(
    GROWTH_COLLECTOR_DELETE_SPEC,
    async (ctx) => {
      const projectId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const collectorType = getStringFlag(ctx.flags, 'type')?.trim()
      if (!collectorType) {
        throw new CliExecutionError({
          code: 'MISSING_COLLECTOR_TYPE',
          category: 'args',
          reason: 'Required `--type <collector_type>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const qs = new URLSearchParams({ project_id: projectId, env, collector_type: collectorType })
        const data = await requestDashboard(conn, 'DELETE', `${controlApiPath('/collectors')}?${qs.toString()}`)
        return okResult(GROWTH_COLLECTOR_DELETE_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 21. growth.seo.verify (path: growth seo-verify)
  registry.register(
    GROWTH_SEO_VERIFY_SPEC,
    async (ctx) => {
      const projectId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const engines = parseStringList(getStringFlag(ctx.flags, 'engines') ?? 'gsc,bing')
      const action = getStringFlag(ctx.flags, 'action')?.trim() || 'verify'
      const domain = getStringFlag(ctx.flags, 'domain')?.trim()
      const gscProperty = getStringFlag(ctx.flags, 'gsc-property')?.trim()
      const sitemapUrl = getStringFlag(ctx.flags, 'sitemap')?.trim()
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'POST', controlApiPath('/seo/verify'), {
          project_id: projectId,
          env,
          engines,
          action,
          ...(domain ? { domain } : {}),
          ...(gscProperty ? { gsc_property: gscProperty } : {}),
          ...(sitemapUrl ? { sitemap_url: sitemapUrl } : {}),
        })
        return okResult(GROWTH_SEO_VERIFY_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 22. growth.eval
  registry.register(
    GROWTH_EVAL_SPEC,
    async (ctx) => {
      const projectId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'POST', controlApiPath('/eval/run'), {
          project_id: projectId,
          env,
        })
        return okResult(GROWTH_EVAL_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 23. growth.uptime
  registry.register(
    GROWTH_UPTIME_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'POST', controlApiPath('/uptime/check'), {
          env,
          ...(projectId ? { project_id: projectId } : {}),
        })
        return okResult(GROWTH_UPTIME_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 24. growth.geo.evolve
  registry.register(
    GROWTH_GEO_EVOLVE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const dryRun = getBooleanFlag(ctx.flags, 'dry-run')
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'POST', controlApiPath('/geo/evolve'), {
          env,
          ...(projectId ? { project_id: projectId } : {}),
          ...(dryRun ? { dry_run: true } : {}),
        })
        return okResult(GROWTH_GEO_EVOLVE_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 25. growth.cred.list
  registry.register(
    GROWTH_CRED_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'GET', controlApiPath('/credentials'))
        return okResult(GROWTH_CRED_LIST_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 26. growth.cred.set
  registry.register(
    GROWTH_CRED_SET_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const key = getStringFlag(ctx.flags, 'key')?.trim().toLowerCase()
      const value = getStringFlag(ctx.flags, 'value')?.trim()
      const baseUrl = getStringFlag(ctx.flags, 'base-url')?.trim()
      if (!key || !value) {
        throw new CliExecutionError({
          code: 'MISSING_CRED_ARGS',
          category: 'args',
          reason: 'Required `--key <cred_key>` and `--value <secret>` are missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const payload =
          key === 'google_oauth'
            ? { cred_key: key, refresh_token: value }
            : { cred_key: key, value, ...(baseUrl ? { base_url: baseUrl } : {}) }
        const data = await requestDashboard(conn, 'PUT', controlApiPath('/credentials'), payload)
        return okResult(GROWTH_CRED_SET_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 27. growth.cred.delete
  registry.register(
    GROWTH_CRED_DELETE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const key = getStringFlag(ctx.flags, 'key')?.trim().toLowerCase()
      if (!key) {
        throw new CliExecutionError({
          code: 'MISSING_CRED_KEY',
          category: 'args',
          reason: 'Required `--key <cred_key>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const qs = new URLSearchParams({ cred_key: key })
        const data = await requestDashboard(conn, 'DELETE', `${controlApiPath('/credentials')}?${qs.toString()}`)
        return okResult(GROWTH_CRED_DELETE_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 28. growth.cred.check
  registry.register(
    GROWTH_CRED_CHECK_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const key = getStringFlag(ctx.flags, 'key')?.trim().toLowerCase() || undefined
      const notify = ctx.flags.notify === undefined ? true : getBooleanFlag(ctx.flags, 'notify')
      const forceNotify = getBooleanFlag(ctx.flags, 'force-notify')
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'POST', controlApiPath('/credentials/check'), {
          ...(key ? { cred_key: key } : {}),
          notify_feishu: notify,
          force_notify: forceNotify,
        })
        return okResult(GROWTH_CRED_CHECK_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 29. growth.cred.exec
  registry.register(
    GROWTH_CRED_EXEC_SPEC,
    async (ctx) => {
      if (
        process.env.AISAAS_BLOCK_CRED_EXEC === '1' ||
        process.env.AISAAS_EXECUTION_MODE === 'read_only'
      ) {
        throw new CliExecutionError({
          code: 'CRED_EXEC_BLOCKED_READ_ONLY',
          category: 'auth',
          reason:
            'Refusing to execute `growth cred exec` in read-only mode (AISAAS_BLOCK_CRED_EXEC=1 or AISAAS_EXECUTION_MODE=read_only).',
          exitCode: EXIT_CODES.FORBIDDEN,
          hint: 'Run credentialed commands outside read-only analysis or replay sandboxes.',
        })
      }
      const env = resolveRemoteEnv(ctx, 'production')
      const rawKeys = getStringFlag(ctx.flags, 'keys')?.trim() ?? ''
      const keys = rawKeys
        ? parseStringList(rawKeys).map((k) => k.trim().toLowerCase()).filter(Boolean)
        : []
      if (keys.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_CRED_KEYS',
          category: 'args',
          reason:
            'Required non-empty `--keys <cred_key[,cred_key2]>` is missing; full Vault dumps are rejected.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Specify explicit Vault credential keys, e.g. `--keys openseo_api_key`.',
        })
      }

      const cmd = getStringFlag(ctx.flags, 'cmd')?.trim()
      const argvFlagRaw = getStringFlag(ctx.flags, 'argv')?.trim()
      let parsedArgvFlag: string[] | undefined
      if (argvFlagRaw) {
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(argvFlagRaw)
        } catch {
          throw new CliExecutionError({
            code: 'INVALID_ARGV',
            category: 'args',
            reason: 'Flag `--argv` must be a valid JSON array of strings, e.g. `["curl","-sS","https://example.com"]`.',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        if (
          !Array.isArray(parsedJson) ||
          parsedJson.length === 0 ||
          parsedJson.some((item) => typeof item !== 'string') ||
          !parsedJson[0]?.trim()
        ) {
          throw new CliExecutionError({
            code: 'INVALID_ARGV',
            category: 'args',
            reason: 'Flag `--argv` must be a non-empty JSON string array starting with an executable name.',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        parsedArgvFlag = parsedJson as string[]
      }

      const positionalArgv = ctx.positionals.length > 0 ? [...ctx.positionals] : undefined
      const directArgv = parsedArgvFlag ?? positionalArgv
      const modeCount =
        (cmd ? 1 : 0) + (parsedArgvFlag ? 1 : 0) + (positionalArgv ? 1 : 0)
      if (modeCount > 1) {
        throw new CliExecutionError({
          code: 'CONFLICTING_EXEC_ARGS',
          category: 'args',
          reason: 'Pass only one of `--cmd "<command>"`, `--argv \'[...]\'`, or `-- <bin> [args...]`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!cmd && !directArgv) {
        throw new CliExecutionError({
          code: 'MISSING_CMD',
          category: 'args',
          reason: 'Required `--cmd "<command>"` or `-- <bin> [args...]` (or `--argv`) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const timeoutMs = parsePositiveInt(ctx.flags['timeout-ms'], 60_000)
      const keepConsoleToken =
        getBooleanFlag(ctx.flags, 'keep-console-token') ||
        keys.includes('aisaas_console_token')

      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const resolved = (await requestDashboard(conn, 'POST', controlApiPath('/credentials/resolve'), {
          keys,
        })) as {
          env_vars?: Record<string, string>
          credentials?: Record<
            string,
            { payload?: Record<string, unknown>; env_vars?: Record<string, string> }
          >
        }
        const rawEnvVars = resolved?.env_vars ?? {}
        const safeInjectedVars: Record<string, string> = {}
        for (const [k, v] of Object.entries(rawEnvVars)) {
          const upper = k.trim().toUpperCase()
          if (BLOCKED_CRED_EXEC_ENV_KEYS.has(upper) || upper === 'PATH') {
            continue
          }
          if (typeof v === 'string') {
            safeInjectedVars[k] = v
          }
        }

        const childEnv: NodeJS.ProcessEnv = { ...process.env }
        for (const blockedKey of Object.keys(childEnv)) {
          if (BLOCKED_CRED_EXEC_ENV_KEYS.has(blockedKey.toUpperCase())) {
            delete childEnv[blockedKey]
          }
        }
        if (!keepConsoleToken) {
          for (const tokenKey of CONSOLE_BEARER_ENV_KEYS) {
            delete childEnv[tokenKey]
          }
        }
        Object.assign(childEnv, safeInjectedVars)

        const execBin = directArgv ? directArgv[0]! : 'bash'
        const execArgs = directArgv ? directArgv.slice(1) : ['-c', cmd!]
        const child = spawnSync(execBin, execArgs, {
          cwd: ctx.cwd,
          env: childEnv,
          encoding: 'utf8',
          shell: false,
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
        })

        const secretsToRedact = collectVaultSecretRedactions(resolved, [conn.token])
        const redactedStdout = redactCredExecOutput(child.stdout ?? '', secretsToRedact)
        const redactedStderr = redactCredExecOutput(child.stderr ?? '', secretsToRedact)
        const injectedVarNames = Object.keys(safeInjectedVars).sort()
        const errCode = (child.error as NodeJS.ErrnoException | undefined)?.code

        if (errCode === 'ETIMEDOUT') {
          throw new CliExecutionError({
            code: 'CRED_EXEC_TIMEOUT',
            category: 'execution',
            reason: `Child command timed out after ${timeoutMs}ms.`,
            exitCode: EXIT_CODES.TIMEOUT,
            retryable: true,
            data: {
              ok: false,
              exit_code: child.status ?? 124,
              timed_out: true,
              timeout_ms: timeoutMs,
              injected_vars: injectedVarNames,
              stdout: redactedStdout,
              stderr: redactedStderr,
            },
          })
        }

        if (child.error || child.status !== 0) {
          const exitCode = typeof child.status === 'number' && child.status !== 0 ? child.status : 1
          const errDetail = child.error
            ? redactCredExecOutput(child.error.message, secretsToRedact)
            : redactedStderr.trim().slice(-400) || `exit status ${exitCode}`
          throw new CliExecutionError({
            code: 'CRED_EXEC_COMMAND_FAILED',
            category: 'execution',
            reason: `Child command exited with code ${exitCode}: ${errDetail}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            data: {
              ok: false,
              exit_code: exitCode,
              injected_vars: injectedVarNames,
              stdout: redactedStdout,
              stderr: redactedStderr,
            },
          })
        }

        return okResult(GROWTH_CRED_EXEC_SPEC.id, {
          ok: true,
          exit_code: 0,
          mode: directArgv ? 'argv' : 'bash',
          injected_vars: injectedVarNames,
          stdout: redactedStdout,
          stderr: redactedStderr,
        })
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )

  // 30. growth.indexnow.push (thin compatibility alias for `growth indexnow`)
  registry.register(
    GROWTH_INDEXNOW_PUSH_SPEC,
    async (ctx) => executeGrowthIndexNowCommand(ctx, GROWTH_INDEXNOW_PUSH_SPEC.id, { isAlias: true }),
    { service: 'growth', owner: 'builtin' },
  )

  // 31. growth.seo.matrix (path: growth seo-matrix)
  registry.register(
    GROWTH_SEO_MATRIX_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const days = parsePositiveInt(ctx.flags.days, 28)
      const concurrency = parsePositiveInt(ctx.flags.concurrency, 4)
      const liveProbeEnabled = getBooleanFlag(ctx.flags, 'no-live-probe')
        ? false
        : ctx.flags['live-probe'] === undefined
          ? true
          : getBooleanFlag(ctx.flags, 'live-probe')
      const explicitProjects = parseStringList(getStringFlag(ctx.flags, 'project') ?? '')
      const conn = resolveDashboardConnection(ctx, env)!

      try {
        let projectMetas: SeoMatrixProjectMeta[] = []
        const listRes = await requestDashboard<{ projects?: Array<Record<string, unknown>> }>(
          conn,
          'GET',
          controlApiPath('/projects'),
        ).catch(() => ({ projects: [] as Array<Record<string, unknown>> }))

        const catalogById = new Map<string, SeoMatrixProjectMeta>()
        for (const p of listRes.projects ?? []) {
          const pid = String(p.project_id ?? p.app_id ?? '').trim()
          if (!pid) continue
          catalogById.set(pid, {
            project_id: pid,
            name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : pid,
            domain: typeof p.domain === 'string' && p.domain.trim() ? normalizeDomainHost(p.domain) : null,
            site_type: typeof p.site_type === 'string' ? p.site_type : null,
            is_frozen: Boolean(p.is_frozen),
            status: typeof p.status === 'string' ? p.status : null,
          })
        }

        if (explicitProjects.length > 0) {
          const linkedApps = loadAppLinksState().apps ?? {}
          projectMetas = explicitProjects.map((pid) => {
            const fromConsole = catalogById.get(pid)
            if (fromConsole) return fromConsole
            const linked = linkedApps[pid]
            return {
              project_id: pid,
              name: pid,
              domain: linked?.domain ? normalizeDomainHost(linked.domain) : null,
            }
          })
        } else {
          projectMetas = [...catalogById.values()].filter((p) => {
            const st = (p.status ?? '').toLowerCase()
            if (st === 'archived' || st === 'deleted' || st === 'inactive') return false
            return Boolean(p.domain)
          })
        }

        const qs = new URLSearchParams({ days: String(days) })
        const rows = await runWithConcurrency(projectMetas, concurrency, async (proj) => {
          const seoPromise = (async (): Promise<{ data: Record<string, unknown> | null; error?: string }> => {
            try {
              const data = await requestDashboard<Record<string, unknown>>(
                conn,
                'GET',
                projectApiPath(proj.project_id, env, `/seo?${qs.toString()}`),
              )
              return { data }
            } catch (err) {
              if (isUnmatchedRoute404(err)) {
                try {
                  const data = await requestDashboard<Record<string, unknown>>(
                    conn,
                    'GET',
                    projectApiPath(proj.project_id, env, `/seo/performance?${qs.toString()}`),
                  )
                  return { data }
                } catch (err2) {
                  return { data: null, error: err2 instanceof Error ? err2.message : String(err2) }
                }
              }
              return { data: null, error: err instanceof Error ? err.message : String(err) }
            }
          })()

          const probePromise =
            liveProbeEnabled && proj.domain
              ? probeLiveSiteSeoSignals(proj.domain)
              : Promise.resolve(null)

          const [seoRes, probeRes] = await Promise.all([seoPromise, probePromise])
          return buildSeoMatrixSiteRow(proj, seoRes.data, probeRes, seoRes.error)
        })

        const totals = summarizeSeoMatrix(rows)
        return okResult(
          GROWTH_SEO_MATRIX_SPEC.id,
          {
            env,
            days,
            live_probe: liveProbeEnabled,
            generated_at: new Date().toISOString(),
            project_count: rows.length,
            totals,
            sites: rows,
          },
          { verdict: 'passed' },
        )
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'growth', owner: 'builtin' },
  )
}
