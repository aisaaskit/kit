import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../core/argv.js'
import { CliExecutionError, okResult, type CommandResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import { syncQAEvents } from '../ops/events-sync.js'
import {
  asPlainRecord,
  isUnmatchedRoute404,
  parsePositiveInt,
  parseStringList,
  requestDashboard,
  requireAppId,
  resolveDashboardConnection,
  resolveRemoteEnv,
  toFiniteNumber,
  wrapDashboardError,
} from './client.js'
import {
  HANDSHAKE_METHOD_NAMES,
  type CwsBotInstallInflationAlert,
  type CwsDiagnostics,
  type McpFunnelSummary,
} from './types.js'
import {
  attachFlywheelDiagnostics,
  buildRetentionStopLossAlert,
  type RetentionStopLossAlert,
  type RetentionStopLossRecommendation,
} from './flywheel-metrics.js'

function parseDaysFlag(raw: FlagValue | undefined, fallback = 7): number {
  if (raw === undefined) return fallback
  if (typeof raw === 'boolean') {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${String(raw)}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const str = String(Array.isArray(raw) ? raw[raw.length - 1] : raw).trim()
  if (!/^-?\d+$/.test(str)) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${str}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const parsed = Number.parseInt(str, 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${str}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return parsed
}

function buildPortfolioDigestMarkdown(
  env: string,
  days: number,
  source: Record<string, unknown>,
): string {
  const sites = Array.isArray(source.sites)
    ? (source.sites as Array<Record<string, unknown>>)
    : []
  const rawTotals = asPlainRecord(source.totals)
  const rawSummary = asPlainRecord(source.summary)
  const totals =
    rawTotals && Object.keys(rawTotals).length > 0 ? rawTotals : (rawSummary ?? {})
  const dateLabel = String(source.generated_at ?? new Date().toISOString()).slice(0, 10)
  const visitors = totals.visitors ?? totals.total_visitors ?? 0
  const visitorsPrev = totals.visitors_prev ?? totals.total_visitors_prev ?? 0
  const visitorsDeltaPct = totals.visitors_delta_pct ?? totals.total_visitors_delta_pct ?? '-'
  const gscClicks = totals.gsc_clicks ?? totals.total_gsc_clicks ?? 0
  const gscImpressions = totals.gsc_impressions ?? totals.total_gsc_impressions ?? 0
  const revenueUsd = totals.revenue_usd ?? totals.total_revenue_usd ?? 0
  const lines: string[] = [
    `AISaaS Growth Digest (${env}, ${days}d) — ${dateLabel}`,
    `Totals: ${String(visitors)} visitors (prev ${String(visitorsPrev)}, delta ${String(visitorsDeltaPct)}%) | GSC ${String(gscClicks)} clicks / ${String(gscImpressions)} impr | Revenue $${String(revenueUsd)}`,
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

/**
 * Detect Chrome Web Store crawler/sandbox install inflation:
 * `installs >= 20`, `installs / Math.max(pageViews, 1) >= 5`, and `latestUsers7d <= Math.max(10, installs * 0.15)`.
 */
export function detectCwsBotInstallInflation(
  payload: Record<string, unknown>,
): { diagnostics: CwsDiagnostics; alert: CwsBotInstallInflationAlert | null } | null {
  const mcpAndExt = asPlainRecord(payload.mcp_and_extensions)
  const cws =
    asPlainRecord(payload.cws) ??
    asPlainRecord(mcpAndExt?.cws) ??
    asPlainRecord(mcpAndExt?.chrome_web_store) ??
    asPlainRecord(mcpAndExt?.extension) ??
    (mcpAndExt &&
    (mcpAndExt.installs !== undefined ||
      mcpAndExt.cws_installs !== undefined ||
      mcpAndExt.pageViews !== undefined ||
      mcpAndExt.page_views !== undefined)
      ? mcpAndExt
      : null)
  if (!cws) return null
  const summary = asPlainRecord(cws.summary) ?? cws

  const installs = toFiniteNumber(
    summary.installs ?? summary.cws_installs ?? cws.installs ?? cws.cws_installs,
  )
  if (installs === undefined) return null

  const pageViews = toFiniteNumber(
    summary.pageViews ??
      summary.page_views ??
      summary.cws_page_views ??
      cws.pageViews ??
      cws.page_views ??
      cws.cws_page_views,
  )
  const latestUsers7d = toFiniteNumber(
    summary.latestUsers7d ??
      summary.latest_users_7d ??
      summary.cws_latest_users_7d ??
      cws.latestUsers7d ??
      cws.latest_users_7d ??
      cws.cws_latest_users_7d,
  )
  if (pageViews === undefined || latestUsers7d === undefined) return null
  if (installs < 0 || pageViews < 0 || latestUsers7d < 0) return null

  const extObj = asPlainRecord(payload.extension) ?? asPlainRecord(mcpAndExt?.extension)
  const extensionUsage = toFiniteNumber(
    summary.extension_usage ??
      summary.extensionUsage ??
      cws.extension_usage ??
      cws.extensionUsage ??
      mcpAndExt?.extension_usage ??
      mcpAndExt?.extensionUsage ??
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
  alert: CwsBotInstallInflationAlert | RetentionStopLossAlert,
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

function enrichAuditPayloadWithFlywheel(
  source: Record<string, unknown>,
): Record<string, unknown> {
  let out = attachFlywheelDiagnostics(source)
  if (Array.isArray(out.sites)) {
    let topAlerts: unknown[] | undefined = Array.isArray(out.alerts) ? [...out.alerts] : undefined
    const enrichedSites = out.sites.map((site) => {
      const rec = asPlainRecord(site)
      if (!rec) return site
      const projectId =
        typeof rec.project_id === 'string' && rec.project_id.trim()
          ? rec.project_id.trim()
          : typeof rec.app_id === 'string' && rec.app_id.trim()
            ? rec.app_id.trim()
            : undefined
      const enrichedSite = attachFlywheelDiagnostics(rec, { projectId })
      const stopLoss = enrichedSite.retention_stop_loss as
        | RetentionStopLossRecommendation
        | undefined
      const siteAlert = stopLoss ? buildRetentionStopLossAlert(stopLoss, projectId) : null
      if (siteAlert) {
        topAlerts = appendUniqueGrowthAlert(topAlerts, siteAlert)
      }
      return enrichedSite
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
  const mcpAndExt = asPlainRecord(rec.mcp_and_extensions)
  const mcpObj =
    asPlainRecord(rec.mcp) ??
    asPlainRecord(mcpAndExt?.mcp) ??
    (mcpAndExt &&
    (mcpAndExt.handshakes !== undefined ||
      mcpAndExt.handshakeCalls !== undefined ||
      mcpAndExt.tool_calls !== undefined ||
      mcpAndExt.toolCalls !== undefined ||
      asPlainRecord(mcpAndExt.mcp_summary) !== null ||
      asPlainRecord(mcpAndExt.summary) !== null ||
      Array.isArray(mcpAndExt.by_tool) ||
      Array.isArray(mcpAndExt.by_method) ||
      Array.isArray(mcpAndExt.tools))
      ? mcpAndExt
      : null)
  const mcpSummaryObj =
    asPlainRecord(rec.mcp_summary) ??
    asPlainRecord(mcpAndExt?.mcp_summary) ??
    asPlainRecord(mcpObj?.mcp_summary)
  const hasMcpSummary = mcpSummaryObj !== null
  if (!hasMcpSummary && !mcpObj) return rec

  const sourcePayload: Record<string, unknown> = mcpObj
    ? {
        ...mcpObj,
        ...(hasMcpSummary && !mcpObj.mcp_summary ? { mcp_summary: mcpSummaryObj } : {}),
      }
    : { ...rec, mcp_summary: mcpSummaryObj }

  const byTool = Array.isArray(sourcePayload.by_tool) ? sourcePayload.by_tool : []
  const byMethod = Array.isArray(sourcePayload.by_method) ? sourcePayload.by_method : []
  const rows: unknown[] = Array.isArray(sourcePayload.rows)
    ? sourcePayload.rows
    : byTool.length > 0
      ? byTool
      : byMethod.length > 0
        ? byMethod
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
  const byMethodRows = Array.isArray(payload.by_method) ? payload.by_method : []
  const byToolRows = Array.isArray(payload.by_tool) ? payload.by_tool : []

  let handshakes = toFiniteNumber(
    payload.handshakes ??
      payload.handshake_calls ??
      summary?.handshakeCalls ??
      summary?.handshake_calls ??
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
      const handshakeSource = byMethodRows.length > 0 ? byMethodRows : rows
      let rowHandshakes = 0
      for (const item of handshakeSource) {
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

  const toolSourceRows =
    byToolRows.length > 0
      ? byToolRows
      : rows.length > 0
        ? rows
        : byMethodRows

  let rowCallsSum = 0
  let rowSuccessSum = 0
  let toolRowCount = 0

  for (const item of toolSourceRows) {
    const rec = asPlainRecord(item)
    if (!rec) continue
    const kind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : ''
    const method = typeof rec.method === 'string' ? rec.method.toLowerCase() : ''
    if (kind === 'handshake' || HANDSHAKE_METHOD_NAMES.has(method)) continue

    toolRowCount++
    const calls = Math.max(0, toFiniteNumber(rec.calls ?? rec.count ?? rec.total ?? rec.tool_calls) ?? 0)
    rowCallsSum += calls
    const succ = toFiniteNumber(
      rec.successes ?? rec.ok_calls ?? rec.ok ?? rec.succeeded ?? rec.success_count,
    )
    const errs = toFiniteNumber(
      rec.errors ?? rec.error_calls ?? rec.err ?? rec.failed ?? rec.error_count,
    )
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
    explicitToolCalls ?? (toolSourceRows.length > 0 ? rowCallsSum : (genericTotalCalls ?? 0)),
  )

  const camelToolErr = toFiniteNumber(summary?.toolErr ?? summary?.tool_err)
  const camelToolAuthFail = toFiniteNumber(summary?.toolAuthFail ?? summary?.tool_auth_fail)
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
      summary?.tool_ok ??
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

export const GROWTH_AUDIT_SPEC: CommandSpec = {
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
      d7_d13_return_rate: { type: 'object' },
      peer_share_conversion: { type: 'object' },
      trial_split: { type: 'object' },
      retention_stop_loss: { type: 'object' },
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

export const GROWTH_DIAGNOSE_SPEC: CommandSpec = {
  id: 'growth.diagnose',
  path: ['growth', 'diagnose'],
  summary: 'Run 8-dimension 360-degree conversion, SEO, funnel, AI referral, and blind-spot diagnosis for a single project',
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
      d7_d13_return_rate: { type: 'object' },
      peer_share_conversion: { type: 'object' },
      trial_split: { type: 'object' },
      retention_stop_loss: { type: 'object' },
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
  useWhen: ['Diagnosing traffic, conversion drops, indexing gaps, and data blind spots on a single project'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth diagnose --project chaos --days 7 --env production --json',
    'aisaaskit growth diagnose --project chaos --since latest_change --env production --json',
  ],
}

export const GROWTH_BREAKDOWN_SPEC: CommandSpec = {
  id: 'growth.breakdown',
  path: ['growth', 'breakdown'],
  summary: 'Drill down into single-project analytics by source, page, query, country, language, cohort, ai, device, game, mcp, or error',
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

export const GROWTH_FUNNEL_SPEC: CommandSpec = {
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
      d7_d13_return_rate: { type: 'object' },
      peer_share_conversion: { type: 'object' },
      trial_split: { type: 'object' },
      retention_stop_loss: { type: 'object' },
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

export const GROWTH_SYNC_STATUS_SPEC: CommandSpec = {
  id: 'growth.sync.status',
  path: ['growth', 'sync', 'status'],
  summary: 'Inspect unified data source health watermarks and recent analytics sync runs (single project or fleet-wide)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID (omit or pass --all for fleet-wide check)' },
      all: { type: 'boolean', description: 'Inspect across all projects in the fleet' },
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

export const GROWTH_SYNC_RUN_SPEC: CommandSpec = {
  id: 'growth.sync.run',
  path: ['growth', 'sync', 'run'],
  summary:
    'Trigger native D1 rollup & external collectors (GSC/Bing: 0 cr BYO included in Pro; plus OpenSEO/AdSense/Adsterra/CWS) or sync Wrangler D1 QA events (--local-events)',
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

export async function handleGrowthAudit(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveRemoteEnv(ctx, 'production')
  const days = parseDaysFlag(ctx.flags.days, 7)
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
        ? enrichAuditPayloadWithFlywheel(enrichAuditPayloadWithCws(auditData))
        : auditData

    let digestResult: unknown = undefined
    if (wantDigest) {
      const portfolioSource: Record<string, unknown> =
        enrichedAuditData && typeof enrichedAuditData === 'object'
          ? enrichedAuditData
          : {}
      digestResult = {
        env,
        window_days: days,
        summary_markdown: buildPortfolioDigestMarkdown(env, days, portfolioSource),
      }
    }

    const merged: Record<string, unknown> = {
      ...(enrichedAuditData && typeof enrichedAuditData === 'object'
        ? enrichedAuditData
        : { audit: enrichedAuditData }),
      ...(triageResult !== undefined ? { triage: triageResult } : {}),
      ...(digestResult !== undefined ? { digest: digestResult } : {}),
    }
    const result = okResult(GROWTH_AUDIT_SPEC.id, merged)
    result.envelope.execution = {
      mode: ctx.dryRun ? 'preview' : wantTriage ? 'apply' : 'read',
      remote_applied: ctx.dryRun ? false : wantTriage,
    }
    return result
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthDiagnose(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const days = parseDaysFlag(ctx.flags.days, 7)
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
      ? attachFlywheelDiagnostics(
          attachDiagnoseMcpFunnel(enrichPayloadWithCwsDiagnostics(rec)),
          { projectId: appId },
        )
      : data
    return okResult(GROWTH_DIAGNOSE_SPEC.id, enriched)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthBreakdown(ctx: CommandContext): Promise<CommandResult> {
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
  const days = parseDaysFlag(ctx.flags.days, 7)
  const limit = parsePositiveInt(ctx.flags.limit, 20)
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    let path: string
    if (by === 'mcp') {
      const qs = new URLSearchParams({ days: String(days), limit: String(limit) })
      path = projectApiPath(appId, env, `/mcp?${qs.toString()}`)
    } else if (by === 'error') {
      const qs = new URLSearchParams({ days: String(days), limit: String(limit) })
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
    } else if (by === 'ai') {
      resolvedRows = Array.isArray(obj.by_source)
        ? obj.by_source
        : Array.isArray(obj.sources)
          ? obj.sources
          : Array.isArray(obj.items)
            ? obj.items
            : []
    } else if (by === 'error') {
      const mergedErrors: unknown[] = []
      const appendTagged = (arr: unknown, source: string) => {
        if (!Array.isArray(arr)) return
        for (const item of arr) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>
            mergedErrors.push(rec.source ? rec : { source, ...rec })
          } else {
            mergedErrors.push(item)
          }
        }
      }
      appendTagged(obj.open_findings, 'open_findings')
      appendTagged(obj.event_failures, 'event_failures')
      appendTagged(obj.snapshot_error_breakdown, 'snapshot_error_breakdown')
      if (mergedErrors.length > 0) {
        resolvedRows = mergedErrors
      } else {
        resolvedRows = Array.isArray(obj.errors)
          ? obj.errors
          : Array.isArray(obj.findings)
            ? obj.findings
            : Array.isArray(obj.items)
              ? obj.items
              : []
      }
    } else if (by === 'mcp') {
      const byTool = Array.isArray(obj.by_tool) ? obj.by_tool : []
      const byMethod = Array.isArray(obj.by_method) ? obj.by_method : []
      if (byTool.length > 0) {
        resolvedRows = byTool
      } else if (byMethod.length > 0) {
        resolvedRows = byMethod
      } else {
        resolvedRows = Array.isArray(obj.tools)
          ? obj.tools
          : Array.isArray(obj.calls)
            ? obj.calls
            : Array.isArray(obj.endpoints)
              ? obj.endpoints
              : Array.isArray(obj.items)
                ? obj.items
                : []
      }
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
}

export async function handleGrowthFunnel(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const hasDays = ctx.flags.days !== undefined
  const days = parseDaysFlag(ctx.flags.days, 7)
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const suffix = hasDays ? `/funnel?days=${encodeURIComponent(String(days))}` : '/funnel'
    const data = await requestDashboard(conn, 'GET', projectApiPath(appId, env, suffix))
    const rec = asPlainRecord(data)
    const enriched = rec ? attachFlywheelDiagnostics(rec, { projectId: appId }) : data
    return okResult(GROWTH_FUNNEL_SPEC.id, enriched)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthSyncStatus(ctx: CommandContext): Promise<CommandResult> {
  const isAll = getBooleanFlag(ctx.flags, 'all')
  const appId = isAll ? undefined : (getStringFlag(ctx.flags, 'project') ?? ctx.project)?.trim() || undefined
  const env = resolveRemoteEnv(ctx, 'production')
  const limit = parsePositiveInt(ctx.flags.limit, 20)
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    // Query real Control Plane per-project endpoints directly (/v1/projects/:id/environments/:env/{sources,sync-runs})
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
}

export async function handleGrowthSyncRun(ctx: CommandContext): Promise<CommandResult> {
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
      const workspaceId = getStringFlag(ctx.flags, 'workspace')?.trim()
      const contextName = getStringFlag(ctx.flags, 'context')?.trim()
      const synced = await syncQAEvents({
        dir,
        app: appId,
        env: rawEnv,
        remote,
        dryRun: ctx.dryRun,
        all: isAll,
        ...(urlOverride ? { dashboardUrl: urlOverride } : {}),
        ...(tokenOverride ? { token: tokenOverride } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(contextName ? { contextName } : {}),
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
  const days = parseDaysFlag(ctx.flags.days, 7)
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
    // Control Plane /v1/control/sync/trigger directly (native D1 rollup + external collectors)
    if (apps.length <= 1) {
      const triggerBody: Record<string, unknown> = {
        env,
        days,
        ...(mode ? { mode } : {}),
        ...(collectors.length > 0 ? { collectors } : {}),
        ...(apps.length === 1 ? { project_id: apps[0] } : {}),
      }
      try {
        const data = await requestDashboard(conn, 'POST', controlApiPath('/sync/trigger'), triggerBody)
        return okResult(GROWTH_SYNC_RUN_SPEC.id, data)
      } catch (err) {
        if (!isUnmatchedRoute404(err)) throw err
        const legacyBody: Record<string, unknown> = {
          env,
          days,
          all: isAll || apps.length === 0,
          ...(mode ? { mode } : {}),
          ...(collectors.length > 0 ? { collectors } : {}),
          ...(apps.length === 1 ? { app: apps[0], project_id: apps[0] } : {}),
          ...(apps.length > 0 ? { apps } : {}),
        }
        const data = await requestDashboard(conn, 'POST', controlApiPath('/sync/run'), legacyBody)
        return okResult(GROWTH_SYNC_RUN_SPEC.id, data)
      }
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
}
