import { controlApiPath } from '@aisaaskit/contracts'
import {
  consoleFetchJson,
  type ConsoleConnection,
} from './console-client.js'

export const MANAGED_KEYWORD_METRICS_BATCH_SIZE = 25

/**
 * Canonical Console credit rates (aligned with https://aisaaskit.app/pricing):
 * - Platform-Managed metered operations consume Console Patrol & GEO credits (FIFO: monthly first, top-up packs never expire).
 * - BYO / BYOK operations consume 0 platform credits.
 */
export const GEO_ENGINE_CREDIT_RATES = {
  perplexity: 1,
  chatgpt: 2,
  google_aio: 2,
  claude: 2,
} as const

export type CanonicalGeoSweepEngine = keyof typeof GEO_ENGINE_CREDIT_RATES

export const DEFAULT_GEO_SWEEP_ENGINES: readonly CanonicalGeoSweepEngine[] = [
  'perplexity',
  'chatgpt',
  'google_aio',
  'claude',
] as const

export const CONSOLE_CREDIT_RATES = {
  managed_keyword_metrics_per_batch: 1,
  managed_keyword_metrics_batch_size: MANAGED_KEYWORD_METRICS_BATCH_SIZE,
  geo_evolve: 1,
  wiki_eval_judge: 2,
  wiki_eval_deterministic: 0,
  seo_verify_byo: 0,
  seo_collectors_byo: 0,
  patrol_byo_runner: 0,
  byok: 0,
  geo_engines: GEO_ENGINE_CREDIT_RATES,
} as const

export type CreditBillingMode = 'byok' | 'platform_managed'

export interface CreditPreflightBreakdownItem {
  item: string
  label: string
  unit_credits: number
  quantity: number
  subtotal_credits: number
  billing_mode: CreditBillingMode
  note?: string
}

export interface ConsoleWalletProbeResult {
  available: boolean
  balance: number | null
  monthly_included: number | null
  plan: string | null
  source: 'control_wallet' | 'console_billing_plans' | 'unavailable'
  reason?: string
}

export interface CreditPreflightEstimate {
  operation: string
  billing_mode: CreditBillingMode
  estimated_credits: number
  unit_rate_label: string
  breakdown: CreditPreflightBreakdownItem[]
  wallet: ConsoleWalletProbeResult
  sufficient_balance: boolean | null
  dry_run: boolean
  summary: string
}

export function normalizeGeoSweepEngine(raw: string): CanonicalGeoSweepEngine | null {
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!cleaned) return null
  if (cleaned === 'perplexity' || cleaned === 'pplx') return 'perplexity'
  if (cleaned === 'chatgpt' || cleaned === 'openai' || cleaned === 'gpt') return 'chatgpt'
  if (
    cleaned === 'google_aio' ||
    cleaned === 'gemini' ||
    cleaned === 'google' ||
    cleaned === 'aio' ||
    cleaned === 'google_ai_overview'
  ) {
    return 'google_aio'
  }
  if (cleaned === 'claude' || cleaned === 'anthropic') return 'claude'
  return null
}

export function formatGeoEngineLabel(engine: CanonicalGeoSweepEngine): string {
  switch (engine) {
    case 'perplexity':
      return 'Perplexity'
    case 'chatgpt':
      return 'ChatGPT'
    case 'google_aio':
      return 'Gemini (Google AIO)'
    case 'claude':
      return 'Claude'
  }
}

export function parseGeoSweepEngines(raw?: string | string[] | null): CanonicalGeoSweepEngine[] {
  const parts = Array.isArray(raw)
    ? raw.flatMap((v) => String(v).split(/[,\s]+/))
    : typeof raw === 'string' && raw.trim()
      ? raw.split(/[,\s]+/)
      : []

  if (parts.length === 0) {
    return [...DEFAULT_GEO_SWEEP_ENGINES]
  }

  const out: CanonicalGeoSweepEngine[] = []
  const seen = new Set<CanonicalGeoSweepEngine>()
  for (const part of parts) {
    const normalized = normalizeGeoSweepEngine(part)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

function asObj(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function pickFiniteNum(
  sources: ReadonlyArray<Record<string, unknown> | null>,
  keys: readonly string[],
): number | null {
  for (const src of sources) {
    if (!src) continue
    for (const key of keys) {
      const val = src[key]
      if (typeof val === 'number' && Number.isFinite(val)) return val
      if (typeof val === 'string' && val.trim() !== '') {
        const parsed = Number(val)
        if (Number.isFinite(parsed)) return parsed
      }
    }
  }
  return null
}

function pickNonEmptyStr(
  sources: ReadonlyArray<Record<string, unknown> | null>,
  keys: readonly string[],
): string | null {
  for (const src of sources) {
    if (!src) continue
    for (const key of keys) {
      const val = src[key]
      if (typeof val === 'string' && val.trim().length > 0) return val.trim()
    }
  }
  return null
}

function extractWalletSnapshot(
  raw: unknown,
  source: 'control_wallet' | 'console_billing_plans',
): ConsoleWalletProbeResult | null {
  const root = asObj(raw)
  if (!root) return null
  const walletObj = asObj(root.wallet)
  const billingObj = asObj(root.billing)
  const entitlementObj = asObj(root.entitlements) ?? asObj(billingObj?.entitlements)
  const creditsObj =
    asObj(root.patrol_credits) ??
    asObj(root.credits) ??
    asObj(walletObj?.patrol_credits) ??
    asObj(walletObj?.credits) ??
    asObj(billingObj?.patrol_credits) ??
    asObj(billingObj?.credits) ??
    asObj(entitlementObj?.patrol_credits) ??
    asObj(entitlementObj?.credits)
  const planObj =
    asObj(root.active_plan) ??
    asObj(root.current_plan) ??
    asObj(root.plan) ??
    asObj(billingObj?.plan) ??
    asObj(walletObj?.plan)

  const numSources = [creditsObj, walletObj, billingObj, entitlementObj, root]
  const balance = pickFiniteNum(numSources, [
    'balance',
    'available_credits',
    'remaining_credits',
    'patrol_credits_balance',
    'credits_balance',
    'total_credits',
  ])
  if (balance === null) return null

  const monthlyIncluded = pickFiniteNum(numSources, [
    'monthly_included',
    'included',
    'monthly_credits',
    'patrol_credits_monthly',
    'patrol_credits_monthly_included',
  ])
  const plan =
    pickNonEmptyStr([planObj], ['name', 'label', 'id', 'tier']) ??
    pickNonEmptyStr([walletObj, billingObj, entitlementObj, root], [
      'plan_name',
      'plan',
      'plan_id',
      'tier',
    ])

  return {
    available: true,
    balance,
    monthly_included: monthlyIncluded,
    plan,
    source,
  }
}

export function unavailableWallet(reason = 'offline_or_unconfigured'): ConsoleWalletProbeResult {
  return {
    available: false,
    balance: null,
    monthly_included: null,
    plan: null,
    source: 'unavailable',
    reason,
  }
}

export interface WalletProbeConnection {
  baseUrl: string
  token?: string | null
  workspaceId?: string
  env?: string
  allowInsecureHttp?: boolean
}

/**
 * Lightweight pre-flight Console wallet lookup.
 * Attempts GET /v1/control/billing/wallet first, then falls back to GET /v1/console/billing/plans.
 * Never throws — gracefully degrades when offline, unauthenticated, or unsupported.
 */
export async function probeConsoleWalletBalance(
  conn: WalletProbeConnection | null | undefined,
  opts?: {
    workspaceId?: string
    timeoutMs?: number
    fetchImpl?: typeof fetch
  },
): Promise<ConsoleWalletProbeResult> {
  if (!conn || !conn.baseUrl || !conn.token) {
    return unavailableWallet('not_configured')
  }

  const normalizedConn: ConsoleConnection = {
    env: conn.env === 'sandbox' ? 'sandbox' : 'production',
    baseUrl: conn.baseUrl,
    token: conn.token,
    ...(conn.workspaceId ? { workspaceId: conn.workspaceId } : {}),
    ...(conn.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
  }

  const timeoutMs = opts?.timeoutMs ?? 2500
  const ws = opts?.workspaceId?.trim() || conn.workspaceId?.trim() || ''
  const qs = ws ? `?workspace=${encodeURIComponent(ws)}` : ''
  const candidates: Array<{ path: string; source: 'control_wallet' | 'console_billing_plans' }> = [
    { path: `${controlApiPath('/billing/wallet')}${qs}`, source: 'control_wallet' },
    { path: `/v1/console/billing/plans${qs}`, source: 'console_billing_plans' },
  ]

  let lastReason = 'wallet_unavailable'
  for (const candidate of candidates) {
    try {
      const payload = await consoleFetchJson<Record<string, unknown>>(normalizedConn, candidate.path, {
        method: 'GET',
        timeoutMs,
        ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      })
      const snapshot = extractWalletSnapshot(payload, candidate.source)
      if (snapshot) return snapshot
      lastReason = 'wallet_balance_missing'
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : null
      if (status === 404) {
        lastReason = 'wallet_endpoint_not_found'
        continue
      }
      if (status === 401 || status === 403) {
        lastReason = `http_${status}`
        continue
      }
      lastReason = err instanceof Error ? err.message : 'network_error'
    }
  }

  return unavailableWallet(lastReason)
}

export function formatCreditPreflightSummary(estimate: Omit<CreditPreflightEstimate, 'summary'>): string {
  const modeLabel =
    estimate.billing_mode === 'byok'
      ? 'BYOK (0 cr)'
      : `Platform-Managed (${estimate.estimated_credits} cr)`

  const detailParts = estimate.breakdown.map((b) =>
    b.billing_mode === 'byok'
      ? `${b.label} 0 cr`
      : b.quantity === 1
        ? `${b.label} ${b.subtotal_credits} cr`
        : `${b.label} ${b.quantity}x${b.unit_credits} cr = ${b.subtotal_credits} cr`,
  )
  const detailSuffix = detailParts.length > 0 ? ` [${detailParts.join(', ')}]` : ''
  const dryRunPrefix = estimate.dry_run ? '[Dry-Run · 0 cr charged] ' : ''

  if (estimate.billing_mode === 'byok' && estimate.estimated_credits === 0) {
    return `${dryRunPrefix}${modeLabel}${detailSuffix}`
  }

  const balanceSegment = estimate.wallet.available && estimate.wallet.balance !== null
    ? `current balance: ${estimate.wallet.balance} cr${
        estimate.sufficient_balance === false ? ' (insufficient)' : ''
      }`
    : 'current balance: unavailable (showing unit estimate only)'

  return `${dryRunPrefix}${modeLabel}: est. ${estimate.estimated_credits} cr${detailSuffix} · ${balanceSegment}`
}

function finalizeEstimate(base: Omit<CreditPreflightEstimate, 'summary'>): CreditPreflightEstimate {
  return {
    ...base,
    summary: formatCreditPreflightSummary(base),
  }
}

export function buildDiscoverKeywordsCreditPreflight(opts: {
  uncachedCount: number
  billingMode: CreditBillingMode
  wallet?: ConsoleWalletProbeResult
  dryRun?: boolean
}): CreditPreflightEstimate {
  const wallet = opts.wallet ?? unavailableWallet()
  const dryRun = Boolean(opts.dryRun)
  const uncached = Math.max(0, Math.trunc(opts.uncachedCount))

  if (opts.billingMode === 'byok') {
    return finalizeEstimate({
      operation: 'discover.keywords',
      billing_mode: 'byok',
      estimated_credits: 0,
      unit_rate_label: 'BYOK OpenSEO MCP: 0 cr (Platform-Managed alternative: 1 cr / batch <= 25 keywords)',
      breakdown: [
        {
          item: 'byok_openseo_keyword_metrics',
          label: 'BYOK OpenSEO MCP',
          unit_credits: 0,
          quantity: uncached,
          subtotal_credits: 0,
          billing_mode: 'byok',
          note: 'Uses your own OpenSEO credentials (0 platform credits)',
        },
      ],
      wallet,
      sufficient_balance: true,
      dry_run: dryRun,
    })
  }

  const batches = uncached > 0 ? Math.ceil(uncached / MANAGED_KEYWORD_METRICS_BATCH_SIZE) : 0
  const estimatedCredits = batches * CONSOLE_CREDIT_RATES.managed_keyword_metrics_per_batch
  const sufficient =
    wallet.available && wallet.balance !== null ? wallet.balance >= estimatedCredits : null

  return finalizeEstimate({
    operation: 'discover.keywords',
    billing_mode: 'platform_managed',
    estimated_credits: estimatedCredits,
    unit_rate_label: '1 cr / batch (<= 25 keywords)',
    breakdown: [
      {
        item: 'managed_keyword_metrics',
        label: `Managed keyword metrics (${uncached} kw, <=${MANAGED_KEYWORD_METRICS_BATCH_SIZE}/batch)`,
        unit_credits: CONSOLE_CREDIT_RATES.managed_keyword_metrics_per_batch,
        quantity: batches,
        subtotal_credits: estimatedCredits,
        billing_mode: 'platform_managed',
        note: 'Console hosted DataForSEO/OpenSEO keyword volume proxy',
      },
    ],
    wallet,
    sufficient_balance: sufficient,
    dry_run: dryRun,
  })
}

export function buildGeoSweepCreditPreflight(opts: {
  engines: readonly CanonicalGeoSweepEngine[]
  promptCount: number
  billingMode?: CreditBillingMode
  wallet?: ConsoleWalletProbeResult
  dryRun?: boolean
}): CreditPreflightEstimate {
  const wallet = opts.wallet ?? unavailableWallet()
  const dryRun = Boolean(opts.dryRun)
  const billingMode: CreditBillingMode = opts.billingMode ?? 'platform_managed'
  const promptCount = Math.max(1, Math.trunc(opts.promptCount))
  const engines = opts.engines.length > 0 ? opts.engines : DEFAULT_GEO_SWEEP_ENGINES

  const breakdown: CreditPreflightBreakdownItem[] = engines.map((engine) => {
    const unitRate = billingMode === 'byok' ? 0 : GEO_ENGINE_CREDIT_RATES[engine]
    return {
      item: `geo_engine:${engine}`,
      label: formatGeoEngineLabel(engine),
      unit_credits: unitRate,
      quantity: promptCount,
      subtotal_credits: unitRate * promptCount,
      billing_mode: billingMode,
      note:
        billingMode === 'byok'
          ? 'BYOK provider credentials (0 platform credits)'
          : `${GEO_ENGINE_CREDIT_RATES[engine]} cr / prompt`,
    }
  })

  const perPromptCredits = breakdown.reduce((sum, b) => sum + b.unit_credits, 0)
  const estimatedCredits = breakdown.reduce((sum, b) => sum + b.subtotal_credits, 0)
  const sufficient =
    billingMode === 'byok'
      ? true
      : wallet.available && wallet.balance !== null
        ? wallet.balance >= estimatedCredits
        : null

  return finalizeEstimate({
    operation: 'growth.geo.sweep',
    billing_mode: billingMode,
    estimated_credits: estimatedCredits,
    unit_rate_label:
      billingMode === 'byok'
        ? 'BYOK AI engine keys: 0 cr'
        : `${perPromptCredits} cr / prompt (Perplexity 1 cr, ChatGPT/Gemini/Claude 2 cr each)`,
    breakdown,
    wallet,
    sufficient_balance: sufficient,
    dry_run: dryRun,
  })
}

export function buildGeoEvolveCreditPreflight(opts: {
  wallet?: ConsoleWalletProbeResult
  dryRun?: boolean
}): CreditPreflightEstimate {
  const wallet = opts.wallet ?? unavailableWallet()
  const dryRun = Boolean(opts.dryRun)
  const estimatedCredits = CONSOLE_CREDIT_RATES.geo_evolve
  const sufficient =
    wallet.available && wallet.balance !== null ? wallet.balance >= estimatedCredits : null

  return finalizeEstimate({
    operation: 'growth.geo.evolve',
    billing_mode: 'platform_managed',
    estimated_credits: estimatedCredits,
    unit_rate_label: '1 cr / run (0 cr on --dry-run)',
    breakdown: [
      {
        item: 'geo_evolve',
        label: 'GEO Evolution Loop',
        unit_credits: CONSOLE_CREDIT_RATES.geo_evolve,
        quantity: 1,
        subtotal_credits: estimatedCredits,
        billing_mode: 'platform_managed',
        note: 'Autonomous GEO evaluation & deduplicated evolution ticket loop',
      },
    ],
    wallet,
    sufficient_balance: sufficient,
    dry_run: dryRun,
  })
}

export function buildWikiEvalCreditPreflight(opts: {
  dispatchJudge: boolean
  wallet?: ConsoleWalletProbeResult
  dryRun?: boolean
}): CreditPreflightEstimate {
  const wallet = opts.wallet ?? unavailableWallet()
  const dryRun = Boolean(opts.dryRun)

  if (!opts.dispatchJudge) {
    return finalizeEstimate({
      operation: 'discover.wiki.eval.run',
      billing_mode: 'byok',
      estimated_credits: 0,
      unit_rate_label: 'Deterministic Wiki Eval: 0 cr (add --dispatch-judge for 2 cr Judge run)',
      breakdown: [
        {
          item: 'wiki_eval_deterministic',
          label: 'Deterministic Retrieval Eval',
          unit_credits: 0,
          quantity: 1,
          subtotal_credits: 0,
          billing_mode: 'byok',
          note: 'Zero-credit deterministic scoring; Judge dispatch costs 2 cr',
        },
      ],
      wallet,
      sufficient_balance: true,
      dry_run: dryRun,
    })
  }

  const estimatedCredits = CONSOLE_CREDIT_RATES.wiki_eval_judge
  const sufficient =
    wallet.available && wallet.balance !== null ? wallet.balance >= estimatedCredits : null

  return finalizeEstimate({
    operation: 'discover.wiki.eval.run',
    billing_mode: 'platform_managed',
    estimated_credits: estimatedCredits,
    unit_rate_label: '2 cr / run (Wiki Eval Judge)',
    breakdown: [
      {
        item: 'wiki_eval_judge',
        label: 'Wiki Eval Judge',
        unit_credits: CONSOLE_CREDIT_RATES.wiki_eval_judge,
        quantity: 1,
        subtotal_credits: estimatedCredits,
        billing_mode: 'platform_managed',
        note: 'Dispatches Agent Cluster Judge review ticket',
      },
    ],
    wallet,
    sufficient_balance: sufficient,
    dry_run: dryRun,
  })
}
