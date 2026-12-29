import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ResolveConsoleConnectionOptions } from '../../core/console-client.js'
import { resolveVaultCredentials } from '../../core/credential-vault.js'
import type {
  FetchLike,
  TrendSeriesPoint,
  TrendsCurveClassification,
  TrendsEvergreenAssessment,
} from './types.js'
import {
  buildDiscoverVaultOptions,
  fetchWithTimeout,
  readResponseTextWithTimeout,
  resolveHomeDir,
} from './shared.js'

export type { TrendSeriesPoint, TrendsCurveClassification, TrendsEvergreenAssessment }

const DATAFORSEO_TRENDS_URL =
  'https://api.dataforseo.com/v3/keywords_data/google_trends/explore/live'

interface DataForSeoTrendsCredentials {
  login: string
  password: string
}

function parseDataForSeoCredentialPair(raw: string): DataForSeoTrendsCredentials | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let pair = trimmed
  if (/^basic\s+/i.test(pair)) {
    try {
      pair = Buffer.from(pair.replace(/^basic\s+/i, '').trim(), 'base64').toString('utf8')
    } catch {
      return null
    }
  } else if (!pair.includes(':') && /^[A-Za-z0-9+/=]{8,}$/.test(pair)) {
    try {
      const decoded = Buffer.from(pair, 'base64').toString('utf8')
      if (decoded.includes(':')) {
        pair = decoded
      }
    } catch {
      return null
    }
  }
  const sepIdx = pair.indexOf(':')
  if (sepIdx <= 0 || sepIdx >= pair.length - 1) return null
  const login = pair.slice(0, sepIdx).trim()
  const password = pair.slice(sepIdx + 1).trim()
  if (!login || !password) return null
  return { login, password }
}

async function resolveDataForSeoTrendsCredentials(
  fetchImpl?: FetchLike,
  consoleOpts?: ResolveConsoleConnectionOptions,
): Promise<DataForSeoTrendsCredentials | null> {
  let login = process.env.DATAFORSEO_LOGIN?.trim()
  let password = process.env.DATAFORSEO_PASSWORD?.trim()
  if ((!login || !password) && process.env.DATAFORSEO_CREDENTIALS?.trim()) {
    const parsed = parseDataForSeoCredentialPair(process.env.DATAFORSEO_CREDENTIALS)
    if (parsed) {
      login = login || parsed.login
      password = password || parsed.password
    }
  }

  if (!login || !password) {
    const discoverJsonPath = join(resolveHomeDir(), '.config', 'aisaas', 'discover.json')
    if (existsSync(discoverJsonPath)) {
      try {
        const cfg = JSON.parse(readFileSync(discoverJsonPath, 'utf8')) as Record<string, unknown>
        const pick = (keys: readonly string[]) => {
          for (const k of keys) {
            const v = cfg[k]
            if (typeof v === 'string' && v.trim()) return v.trim()
          }
          return undefined
        }
        if (!login) login = pick(['dataforseo_login', 'dataforseoLogin', 'DATAFORSEO_LOGIN'])
        if (!password) {
          password = pick(['dataforseo_password', 'dataforseoPassword', 'DATAFORSEO_PASSWORD'])
        }
        if (!login || !password) {
          const combined = pick([
            'dataforseo_credentials',
            'dataforseoCredentials',
            'DATAFORSEO_CREDENTIALS',
          ])
          const parsed = combined ? parseDataForSeoCredentialPair(combined) : null
          if (parsed) {
            login = login || parsed.login
            password = password || parsed.password
          }
        }
      } catch {
        // ignore invalid discover.json
      }
    }
  }

  if (login && password) {
    return { login, password }
  }

  // Fallback to Console Credential Vault (`dataforseo_credentials` in `login:password` format)
  try {
    const vault = await resolveVaultCredentials(
      buildDiscoverVaultOptions(
        ['dataforseo_credentials', 'dataforseo_login', 'dataforseo_password'],
        fetchImpl as typeof fetch | undefined,
        consoleOpts,
      ),
    )
    const combinedRaw = (
      vault?.credentials?.dataforseo_credentials?.payload?.value ||
      vault?.credentials?.dataforseo_credentials?.env_vars?.DATAFORSEO_CREDENTIALS ||
      vault?.env_vars?.DATAFORSEO_CREDENTIALS ||
      ''
    ).trim()
    if (combinedRaw) {
      const parsed = parseDataForSeoCredentialPair(combinedRaw)
      if (parsed) return parsed
    }
    const vaultLogin = (
      vault?.credentials?.dataforseo_login?.payload?.value ||
      vault?.credentials?.dataforseo_credentials?.env_vars?.DATAFORSEO_LOGIN ||
      vault?.env_vars?.DATAFORSEO_LOGIN ||
      ''
    ).trim()
    const vaultPass = (
      vault?.credentials?.dataforseo_password?.payload?.value ||
      vault?.credentials?.dataforseo_credentials?.env_vars?.DATAFORSEO_PASSWORD ||
      vault?.env_vars?.DATAFORSEO_PASSWORD ||
      ''
    ).trim()
    if (vaultLogin && vaultPass) {
      return { login: vaultLogin, password: vaultPass }
    }
  } catch {
    // Graceful degradation if Console Vault is unreachable or unauthenticated
  }

  return null
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return Number(((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(2))
}

function writeCacheFileSafely(cacheDir: string, cacheFile: string, payload: unknown): void {
  let tmpCache: string | undefined
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    tmpCache = `${cacheFile}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpCache, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpCache, cacheFile)
  } catch {
    if (tmpCache) {
      try {
        unlinkSync(tmpCache)
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

export function analyzeTrendsCurve(
  points: readonly TrendSeriesPoint[],
  opts?: {
    rising30dQueries?: readonly string[]
    provider?: string
    windowYears?: number
  },
): TrendsEvergreenAssessment {
  const windowYears =
    typeof opts?.windowYears === 'number' && Number.isFinite(opts.windowYears) && opts.windowYears > 0
      ? opts.windowYears
      : 5
  const rising30dQueries = Array.from(
    new Set(
      (opts?.rising30dQueries ?? [])
        .map((q) => (typeof q === 'string' ? q.trim() : ''))
        .filter(Boolean),
    ),
  )

  const validPoints = points
    .filter(
      (p) =>
        p &&
        typeof p.date === 'string' &&
        p.date.trim().length > 0 &&
        typeof p.value === 'number' &&
        Number.isFinite(p.value) &&
        p.value >= 0,
    )
    .map((p) => ({ date: p.date.trim(), value: p.value }))
    .sort((a, b) => a.date.localeCompare(b.date))

  if (validPoints.length < 12) {
    const vals = validPoints.map((p) => p.value)
    return {
      ...(opts?.provider ? { provider: opts.provider } : {}),
      window_years: windowYears,
      point_count: validPoints.length,
      peak_value: vals.length > 0 ? Math.max(...vals) : 0,
      median_value: computeMedian(vals),
      active_peak_weeks: 0,
      annual_peaks: [],
      consecutive_declining_peak_years: 0,
      pulse_detected: false,
      declining_detected: false,
      rising_30d_queries: rising30dQueries,
      classification: 'insufficient',
      reason: `Insufficient Google Trends history (${validPoints.length} point(s) < 12).`,
    }
  }

  const values = validPoints.map((p) => p.value)
  const peakValue = Math.max(...values)
  const medianValue = computeMedian(values)
  const activeThreshold = peakValue * 0.4
  const activePeakWeeks = peakValue > 0 ? values.filter((v) => v >= activeThreshold).length : 0

  // Group weekly points by calendar year (years with >= 12 weekly points)
  const byYear = new Map<number, number[]>()
  for (const pt of validPoints) {
    const m = /^(\d{4})/.exec(pt.date)
    if (!m) continue
    const year = Number.parseInt(m[1]!, 10)
    if (!Number.isInteger(year)) continue
    let arr = byYear.get(year)
    if (!arr) {
      arr = []
      byYear.set(year, arr)
    }
    arr.push(pt.value)
  }

  const annualPeaks = Array.from(byYear.entries())
    .filter(([, arr]) => arr.length >= 12)
    .sort((a, b) => a[0] - b[0])
    .map(([year, arr]) => ({
      year,
      peak: Math.max(...arr),
      point_count: arr.length,
    }))

  // Count consecutive strictly declining annual peak drops ending at the latest year
  let consecutiveDecliningPeakYears = 0
  for (let i = annualPeaks.length - 1; i >= 1; i--) {
    if (annualPeaks[i - 1]!.peak > annualPeaks[i]!.peak) {
      consecutiveDecliningPeakYears++
    } else {
      break
    }
  }

  const hasFourYearTripleDrop = annualPeaks.length >= 4 && consecutiveDecliningPeakYears >= 3
  const hasThreeYearSteepDrop =
    annualPeaks.length >= 3 &&
    consecutiveDecliningPeakYears >= 2 &&
    annualPeaks[annualPeaks.length - 3]!.peak > 0 &&
    (annualPeaks[annualPeaks.length - 3]!.peak - annualPeaks[annualPeaks.length - 1]!.peak) /
      annualPeaks[annualPeaks.length - 3]!.peak >=
      0.35
  const decliningDetected = hasFourYearTripleDrop || hasThreeYearSteepDrop

  // Rising 30d new-term surge: near-zero earlier baseline + recent surge >= 40 + non-empty rising30dQueries
  const recentWindowSize = Math.min(12, Math.max(4, Math.floor(validPoints.length * 0.1)))
  const earlierPoints = validPoints.slice(0, Math.max(1, validPoints.length - recentWindowSize))
  const recentPoints = validPoints.slice(-recentWindowSize)
  const earlierValues = earlierPoints.map((p) => p.value)
  const recentValues = recentPoints.map((p) => p.value)
  const earlierMedian = computeMedian(earlierValues)
  const earlierMax = earlierValues.length > 0 ? Math.max(...earlierValues) : 0
  const recentMax = recentValues.length > 0 ? Math.max(...recentValues) : 0
  const risingNewDetected =
    rising30dQueries.length > 0 &&
    earlierPoints.length >= 12 &&
    earlierMedian <= 5 &&
    earlierMax <= 15 &&
    recentMax >= 40

  const lowOffPeakBaseline = medianValue <= peakValue * 0.15 || medianValue <= 10
  const pulseDetected =
    !risingNewDetected &&
    peakValue >= 20 &&
    activePeakWeeks > 0 &&
    activePeakWeeks < 6 &&
    lowOffPeakBaseline

  let classification: TrendsCurveClassification
  let reason: string

  if (risingNewDetected) {
    classification = 'rising_new'
    reason = `Emerging term detected: near-zero historical baseline (median=${earlierMedian}, max=${earlierMax}) with recent surge to ${recentMax} and ${rising30dQueries.length} rising 30d query signal(s).`
  } else if (pulseDetected) {
    classification = 'short_pulse'
    reason = `Short viral pulse detected: only ${activePeakWeeks} active week(s) >=40% of peak (${peakValue}) with low off-peak baseline (median=${medianValue}).`
  } else if (decliningDetected) {
    const latestPeaksStr = annualPeaks
      .slice(-4)
      .map((a) => `${a.year}:${a.peak}`)
      .join(' -> ')
    classification = 'declining'
    reason = `Multi-year declining demand detected (${consecutiveDecliningPeakYears} consecutive yearly peak drop(s): ${latestPeaksStr}).`
  } else if (peakValue >= 15) {
    classification = 'evergreen'
    reason = `Evergreen multi-year demand confirmed (${activePeakWeeks} active week(s) across ${annualPeaks.length} year(s), peak=${peakValue}, median=${medianValue}).`
  } else {
    classification = 'insufficient'
    reason = `Near-zero Google Trends volume across window (peak=${peakValue}, median=${medianValue}).`
  }

  return {
    ...(opts?.provider ? { provider: opts.provider } : {}),
    window_years: windowYears,
    point_count: validPoints.length,
    peak_value: peakValue,
    median_value: medianValue,
    active_peak_weeks: activePeakWeeks,
    annual_peaks: annualPeaks,
    consecutive_declining_peak_years: consecutiveDecliningPeakYears,
    pulse_detected: pulseDetected,
    declining_detected: decliningDetected,
    rising_30d_queries: rising30dQueries,
    classification,
    reason,
  }
}

function parseDataForSeoGraphPoints(json: unknown): TrendSeriesPoint[] {
  if (!json || typeof json !== 'object') return []
  const tasks = (json as { tasks?: Array<{ result?: Array<{ items?: Array<Record<string, unknown>> }> }> })
    .tasks
  const items = tasks?.[0]?.result?.[0]?.items
  if (!Array.isArray(items)) return []

  const points: TrendSeriesPoint[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.type === 'string' && item.type !== 'google_trends_graph') continue
    const data = item.data
    if (!Array.isArray(data)) continue
    for (const row of data) {
      if (!row || typeof row !== 'object') continue
      const rec = row as Record<string, unknown>
      let date: string | undefined
      if (typeof rec.date_from === 'string' && rec.date_from.trim()) {
        date = rec.date_from.trim().slice(0, 10)
      } else if (typeof rec.date === 'string' && rec.date.trim()) {
        date = rec.date.trim().slice(0, 10)
      } else if (typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp)) {
        date = new Date(rec.timestamp * 1000).toISOString().slice(0, 10)
      }
      let value: number | undefined
      if (Array.isArray(rec.values) && typeof rec.values[0] === 'number' && Number.isFinite(rec.values[0])) {
        value = rec.values[0]
      } else if (typeof rec.value === 'number' && Number.isFinite(rec.value)) {
        value = rec.value
      }
      if (date && value !== undefined && value >= 0) {
        points.push({ date, value })
      }
    }
  }
  return points
}

function parseDataForSeoRisingQueries(json: unknown): string[] {
  if (!json || typeof json !== 'object') return []
  const tasks = (json as { tasks?: Array<{ result?: Array<{ items?: Array<Record<string, unknown>> }> }> })
    .tasks
  const items = tasks?.[0]?.result?.[0]?.items
  if (!Array.isArray(items)) return []

  const out: string[] = []
  const seen = new Set<string>()
  const pushQuery = (raw: unknown) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.type === 'string' && item.type !== 'google_trends_queries_list') continue
    const data = item.data
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const rising = (data as Record<string, unknown>).rising
      if (Array.isArray(rising)) {
        for (const entry of rising) {
          if (entry && typeof entry === 'object') {
            pushQuery((entry as Record<string, unknown>).query)
          }
        }
      }
    } else if (Array.isArray(data)) {
      for (const entry of data) {
        if (entry && typeof entry === 'object') {
          pushQuery((entry as Record<string, unknown>).query)
        }
      }
    }
  }
  return out
}

export async function fetchDataForSeoTrends(opts: {
  query: string
  cacheDir?: string
  cacheTtlHours?: number
  timeoutMs?: number
  offline?: boolean
  noCache?: boolean
  dryRun?: boolean
  fetchImpl?: FetchLike
  consoleOpts?: ResolveConsoleConnectionOptions
}): Promise<TrendsEvergreenAssessment | null> {
  const query = opts.query.trim()
  if (!query) return null

  const ttlHours =
    typeof opts.cacheTtlHours === 'number' &&
    Number.isFinite(opts.cacheTtlHours) &&
    opts.cacheTtlHours > 0
      ? opts.cacheTtlHours
      : 24
  const ttlMs = ttlHours * 3600 * 1000
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 25_000
  const cacheDir = opts.cacheDir
    ? resolve(opts.cacheDir)
    : join(resolveHomeDir(), '.config', 'aisaas', 'cache', 'trends')
  const normalizedQuery = query.toLowerCase()
  const cacheKey = createHash('sha256').update(normalizedQuery).digest('hex').slice(0, 16)
  const cacheFile = join(cacheDir, `trends-${cacheKey}.json`)

  if (!opts.noCache && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
        query?: string
        cached_at?: number
        assessment?: TrendsEvergreenAssessment
      }
      const matchesQuery =
        typeof cached.query === 'string' && cached.query.trim().toLowerCase() === normalizedQuery
      if (
        matchesQuery &&
        typeof cached.cached_at === 'number' &&
        Number.isFinite(cached.cached_at) &&
        Date.now() - cached.cached_at < ttlMs &&
        cached.assessment
      ) {
        return {
          ...cached.assessment,
          cache_hit: true,
        }
      }
    } catch {
      // ignore corrupt cache
    }
  }

  if (opts.offline || opts.dryRun) {
    return null
  }

  const fetchImpl = opts.fetchImpl ?? fetch
  const creds = await resolveDataForSeoTrendsCredentials(fetchImpl, opts.consoleOpts)
  if (!creds) {
    return null
  }
  const basic = Buffer.from(`${creds.login}:${creds.password}`).toString('base64')
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Basic ${basic}`,
  }

  try {
    const [fiveYearSettled, rising30dSettled] = await Promise.allSettled([
      fetchWithTimeout(
        DATAFORSEO_TRENDS_URL,
        {
          method: 'POST',
          headers,
          body: JSON.stringify([
            {
              keywords: [query],
              location_code: 2840,
              language_code: 'en',
              time_range: 'past_5_years',
              type: 'web',
              item_types: ['google_trends_graph'],
            },
          ]),
        },
        timeoutMs,
        fetchImpl,
      ),
      fetchWithTimeout(
        DATAFORSEO_TRENDS_URL,
        {
          method: 'POST',
          headers,
          body: JSON.stringify([
            {
              keywords: [query],
              location_code: 2840,
              language_code: 'en',
              time_range: 'past_30_days',
              type: 'web',
              item_types: ['google_trends_queries_list'],
            },
          ]),
        },
        timeoutMs,
        fetchImpl,
      ),
    ])

    if (fiveYearSettled.status !== 'fulfilled' || !fiveYearSettled.value.ok) {
      return null
    }
    const fiveYearText = await readResponseTextWithTimeout(fiveYearSettled.value, timeoutMs)
    const fiveYearJson = JSON.parse(fiveYearText) as unknown
    const points = parseDataForSeoGraphPoints(fiveYearJson)
    if (points.length === 0) {
      return null
    }

    let rising30dQueries: string[] = []
    if (rising30dSettled.status === 'fulfilled' && rising30dSettled.value.ok) {
      try {
        const risingText = await readResponseTextWithTimeout(rising30dSettled.value, timeoutMs)
        rising30dQueries = parseDataForSeoRisingQueries(JSON.parse(risingText) as unknown)
      } catch {
        // non-fatal; proceed with 5-year graph alone
      }
    }

    const assessment: TrendsEvergreenAssessment = {
      ...analyzeTrendsCurve(points, {
        rising30dQueries,
        provider: 'dataforseo',
        windowYears: 5,
      }),
      cache_hit: false,
    }

    writeCacheFileSafely(cacheDir, cacheFile, {
      query,
      cached_at: Date.now(),
      assessment,
    })

    return assessment
  } catch {
    return null
  }
}
