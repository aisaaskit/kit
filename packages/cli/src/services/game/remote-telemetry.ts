import { projectApiPath } from '@aisaaskit/contracts'
import { resolveConsoleConnection } from '../../core/console-client.js'
import { asPlainRecord, requestDashboard, toFiniteNumber } from '../../core/dashboard-client.js'
import type { AdSlotTelemetry, GeoAsnRpmRow } from './ads.js'

export interface RemoteAdRevenueSummary {
  adsense_usd: number
  adsense_impressions: number
  adsense_rpm: number
  adsterra_usd: number
  adsterra_cpm: number
}

export interface RemoteCountryTrafficRow {
  country: string
  visitors: number
  events: number
}

export interface RemoteAdTelemetryResult {
  source: 'remote_dashboard' | 'unavailable' | 'skipped'
  projectId: string
  env: 'sandbox' | 'production'
  windowDays: number
  ads: RemoteAdRevenueSummary | null
  slotTelemetry?: AdSlotTelemetry
  geoAsnTelemetry?: GeoAsnRpmRow[]
  topCountries: RemoteCountryTrafficRow[]
  warning: string | null
}

export type RemoteDashboardFetcher = (
  method: string,
  path: string,
) => Promise<Record<string, unknown>>

export interface FetchRemoteAdTelemetryOptions {
  projectId: string
  env: 'sandbox' | 'production'
  days?: number
  cwd?: string
  flags?: Record<string, unknown>
  fetcher?: RemoteDashboardFetcher
}

const RENDERED_EVENTS = new Set([
  'ad_slot_rendered',
  'ad_rendered',
  'ad_request',
  'ad_slot_request',
  'h5_ad_break_requested',
  'h5_ad_request',
  'ad_break_requested',
])
const LOADED_EVENTS = new Set([
  'ad_slot_loaded',
  'ad_loaded',
  'ad_script_loaded',
  'h5_ad_sdk_ready',
  'h5_ad_loaded',
])
const FILLED_EVENTS = new Set([
  'ad_slot_filled',
  'ad_filled',
  'ad_impression',
  'ad_slot_impression',
  'h5_ad_viewed',
  'h5_ad_break_filled',
  'ad_break_viewed',
])

function extractSlotTelemetryFromEvents(rows: unknown): AdSlotTelemetry | undefined {
  if (!Array.isArray(rows)) return undefined
  let rendered = 0
  let loaded = 0
  let filled = 0
  for (const item of rows) {
    const rec = asPlainRecord(item)
    if (!rec) continue
    const name = String(rec.event_name ?? rec.event ?? '').trim().toLowerCase()
    const count = toFiniteNumber(rec.event_count ?? rec.count) ?? 0
    if (count <= 0) continue
    if (RENDERED_EVENTS.has(name)) rendered += count
    else if (LOADED_EVENTS.has(name)) loaded += count
    else if (FILLED_EVENTS.has(name)) filled += count
  }
  if (rendered <= 0) return undefined
  return { rendered, loaded, filled }
}

function extractGeoAsnTelemetry(raw: unknown): GeoAsnRpmRow[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: GeoAsnRpmRow[] = []
  for (const item of raw) {
    const rec = asPlainRecord(item)
    if (!rec) continue
    const country = String(rec.country ?? '').trim().toUpperCase()
    const asn = toFiniteNumber(rec.asn)
    const asOrg = String(rec.asOrg ?? rec.as_org ?? rec.org ?? '').trim()
    const impressions = toFiniteNumber(rec.impressions)
    const revenueUsd = toFiniteNumber(rec.revenueUsd ?? rec.revenue_usd)
    if (!country || asn === undefined || impressions === undefined || revenueUsd === undefined) {
      continue
    }
    out.push({
      country,
      asn: Math.trunc(asn),
      asOrg: asOrg || `AS${Math.trunc(asn)}`,
      impressions,
      revenueUsd,
    })
  }
  return out.length > 0 ? out : undefined
}

function extractTopCountries(rows: unknown): RemoteCountryTrafficRow[] {
  if (!Array.isArray(rows)) return []
  const out: RemoteCountryTrafficRow[] = []
  for (const item of rows) {
    const rec = asPlainRecord(item)
    if (!rec) continue
    const country = String(rec.country ?? '').trim().toUpperCase()
    if (!country) continue
    out.push({
      country,
      visitors: toFiniteNumber(rec.visitors) ?? 0,
      events: toFiniteNumber(rec.events) ?? 0,
    })
  }
  return out.sort((a, b) => b.visitors - a.visitors || b.events - a.events).slice(0, 10)
}

function extractRemoteAdsSummary(revRaw: Record<string, unknown> | null): RemoteAdRevenueSummary | null {
  if (!revRaw) return null
  const adsObj = asPlainRecord(revRaw.ads)
  const totalsObj = asPlainRecord(revRaw.totals)
  if (!adsObj && !totalsObj) return null
  return {
    adsense_usd: toFiniteNumber(adsObj?.adsense_usd ?? totalsObj?.adsense_usd) ?? 0,
    adsense_impressions: toFiniteNumber(adsObj?.adsense_impressions) ?? 0,
    adsense_rpm: toFiniteNumber(adsObj?.adsense_rpm) ?? 0,
    adsterra_usd: toFiniteNumber(adsObj?.adsterra_usd ?? totalsObj?.adsterra_usd) ?? 0,
    adsterra_cpm: toFiniteNumber(adsObj?.adsterra_cpm) ?? 0,
  }
}

export async function fetchRemoteAdTelemetry(
  opts: FetchRemoteAdTelemetryOptions,
): Promise<RemoteAdTelemetryResult> {
  const windowDays = opts.days && opts.days > 0 ? Math.trunc(opts.days) : 7

  let doFetch: RemoteDashboardFetcher
  if (opts.fetcher) {
    doFetch = opts.fetcher
  } else {
    const conn = resolveConsoleConnection({
      targetEnv: opts.env,
      flags: (opts.flags ?? {}) as Record<string, string | boolean | string[]>,
      cwd: opts.cwd ?? process.cwd(),
      allowMissing: true,
    })
    if (!conn.baseUrl?.trim() || !conn.token?.trim()) {
      return {
        source: 'unavailable',
        projectId: opts.projectId,
        env: opts.env,
        windowDays,
        ads: null,
        topCountries: [],
        warning: `Control Plane credentials unavailable for env="${opts.env}"; ran local static ad audit only.`,
      }
    }
    const controlConn = {
      baseUrl: conn.baseUrl.trim(),
      token: conn.token.trim(),
      env: conn.env,
      workspaceId: conn.workspaceId,
      contextName: conn.contextName,
      allowInsecureHttp: Boolean(conn.allowInsecureHttp),
    }
    doFetch = (method, path) => requestDashboard<Record<string, unknown>>(controlConn, method, path)
  }

  const revPath = projectApiPath(opts.projectId, opts.env, `/revenue?days=${windowDays}`)
  const eventsPath = projectApiPath(
    opts.projectId,
    opts.env,
    `/breakdown?by=event&days=${windowDays}`,
  )
  const countryPath = projectApiPath(
    opts.projectId,
    opts.env,
    `/breakdown?by=country&days=${windowDays}`,
  )

  const [revRes, eventsRes, countryRes] = await Promise.allSettled([
    doFetch('GET', revPath),
    doFetch('GET', eventsPath),
    doFetch('GET', countryPath),
  ])

  const revData = revRes.status === 'fulfilled' ? asPlainRecord(revRes.value) : null
  const eventsData = eventsRes.status === 'fulfilled' ? asPlainRecord(eventsRes.value) : null
  const countryData = countryRes.status === 'fulfilled' ? asPlainRecord(countryRes.value) : null

  if (!revData && !eventsData && !countryData) {
    const firstErr =
      revRes.status === 'rejected'
        ? revRes.reason
        : eventsRes.status === 'rejected'
          ? eventsRes.reason
          : countryRes.status === 'rejected'
            ? countryRes.reason
            : 'unknown error'
    const reason = firstErr instanceof Error ? firstErr.message : String(firstErr)
    return {
      source: 'unavailable',
      projectId: opts.projectId,
      env: opts.env,
      windowDays,
      ads: null,
      topCountries: [],
      warning: `Failed to fetch Control Plane ad telemetry: ${reason}`,
    }
  }

  const ads = extractRemoteAdsSummary(revData)
  const slotTelemetry = extractSlotTelemetryFromEvents(eventsData?.rows)
  const geoAsnTelemetry =
    extractGeoAsnTelemetry(revData?.geo_asn_telemetry ?? revData?.geoAsnTelemetry) ??
    extractGeoAsnTelemetry(countryData?.geo_asn_telemetry)
  const topCountries = extractTopCountries(countryData?.rows)

  const partialWarnings: string[] = []
  if (revRes.status === 'rejected') {
    partialWarnings.push(`revenue endpoint failed: ${String(revRes.reason)}`)
  }
  if (eventsRes.status === 'rejected') {
    partialWarnings.push(`event breakdown endpoint failed: ${String(eventsRes.reason)}`)
  }
  if (countryRes.status === 'rejected') {
    partialWarnings.push(`country breakdown endpoint failed: ${String(countryRes.reason)}`)
  }

  return {
    source: 'remote_dashboard',
    projectId: opts.projectId,
    env: opts.env,
    windowDays,
    ads,
    ...(slotTelemetry ? { slotTelemetry } : {}),
    ...(geoAsnTelemetry ? { geoAsnTelemetry } : {}),
    topCountries,
    warning: partialWarnings.length > 0 ? partialWarnings.join('; ') : null,
  }
}
