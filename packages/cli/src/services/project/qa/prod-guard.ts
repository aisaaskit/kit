import type { TargetEnv } from '@aisaaskit/contracts'

export type WalkthroughVerificationStatus =
  | 'passed'
  | 'failed'
  | 'unverified'
  | 'not_evaluated'

export type WalkthroughUnverifiedReasonCode =
  | 'STATIC_ONLY_UNVERIFIED'
  | 'ROUTES_SCOPE_SKIPPED'
  | 'PROD_GUARD_STOPPED'
  | 'DEPENDENT_STEP_UNVERIFIED'
  | 'UNSUPPORTED_STEP_ACTION'
  | 'BROWSER_EVIDENCE_MISSING'
  | 'CAPTURE_ONLY_NO_EVAL'
  | 'BUNDLE_INTEGRITY_UNVERIFIED'

export type ProdGuardCategory =
  | 'destructive_write'
  | 'external_send'
  | 'billing_mutation'
  | 'stress_workload'
  | 'prod_mutation'

export interface ProdGuardDecision {
  blocked: boolean
  category?: ProdGuardCategory
  reason_code?: 'PROD_GUARD_STOPPED'
  matched_token?: string
  detail?: string
}

export interface EvaluateProdGuardInput {
  env?: TargetEnv | string
  action?: string
  method?: string
  endpointOrPath?: string
  payload?: unknown
  risk?: string
  allowProdWrite?: boolean
}

export interface WalkthroughJourneySummaryInput {
  id: string
  status: 'passed' | 'failed' | 'skipped'
  verification_status?: WalkthroughVerificationStatus
  unverified_reason?: WalkthroughUnverifiedReasonCode
  detail?: string
}

export interface BuildWalkthroughPassSummaryInput {
  journeys: ReadonlyArray<WalkthroughJourneySummaryInput>
  runtimeVerified?: boolean
  extraIssuesCount?: number
  extraUnverifiedCount?: number
  executionCompleted?: boolean
}

export interface WalkthroughPassSummary {
  selected_journeys: string[]
  not_evaluated_journeys: string[]
  passed_journeys: string[]
  failed_journeys: string[]
  unverified_journeys: string[]
  selected_count: number
  evaluated_count: number
  passed_count: number
  failed_count: number
  unverified_count: number
  not_evaluated_count: number
  pass_rate_denominator: number
  pass_rate: number | null
  execution_completed: boolean
  business_verdict: 'passed' | 'issues_found' | 'failed' | 'unverified' | 'not_evaluated'
  business_passed: boolean
  protection_stops: Array<{
    id: string
    reason_code: WalkthroughUnverifiedReasonCode
    detail?: string
  }>
}

interface TokenPattern {
  token: string
  regex: RegExp
}

const EXPLICIT_READONLY_RISKS = new Set(['readonly', 'read_only', 'read-only'])

const EXPLICIT_RISK_CATEGORY_MAP: Record<string, ProdGuardCategory> = {
  destructive: 'destructive_write',
  destructive_write: 'destructive_write',
  'destructive-write': 'destructive_write',
  external_send: 'external_send',
  'external-send': 'external_send',
  outbound: 'external_send',
  billing: 'billing_mutation',
  billing_write: 'billing_mutation',
  'billing-write': 'billing_mutation',
  billing_mutation: 'billing_mutation',
  'billing-mutation': 'billing_mutation',
  stress: 'stress_workload',
  stress_workload: 'stress_workload',
  'stress-workload': 'stress_workload',
  load_test: 'stress_workload',
  'load-test': 'stress_workload',
  fault_injection: 'stress_workload',
  'fault-injection': 'stress_workload',
  chaos: 'stress_workload',
}

const EXTERNAL_SEND_WORD_TOKENS = [
  'send-email',
  'send_email',
  'send-sms',
  'send_sms',
  'broadcast',
  'mass-notify',
  'mass_notify',
  'outbound',
  'webhook-push',
  'webhook_push',
] as const

const EXTERNAL_SEND_PATTERNS: ReadonlyArray<TokenPattern> = [
  ...EXTERNAL_SEND_WORD_TOKENS.map((token) => ({
    token,
    regex: new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, 'i'),
  })),
  { token: 'send-email', regex: /(?:^|[^a-z0-9])send\s+email(?=$|[^a-z0-9])/i },
  { token: 'send-sms', regex: /(?:^|[^a-z0-9])send\s+sms(?=$|[^a-z0-9])/i },
  { token: 'mass-notify', regex: /(?:^|[^a-z0-9])mass\s+notify(?=$|[^a-z0-9])/i },
  { token: 'webhook-push', regex: /(?:^|[^a-z0-9])webhook\s+push(?=$|[^a-z0-9])/i },
  {
    token: '/notify/send',
    regex: /(?:^|[^a-z0-9])notify\/send(?=$|[^a-z0-9])/i,
  },
]

const BILLING_MUTATION_PATTERNS: ReadonlyArray<TokenPattern> = [
  { token: '/checkout', regex: /(?:^|[^a-z0-9])checkouts?(?=$|[^a-z0-9])/i },
  { token: '/refund', regex: /(?:^|[^a-z0-9])refunds?(?=$|[^a-z0-9])/i },
  { token: '/charge', regex: /(?:^|[^a-z0-9])charges?(?=$|[^a-z0-9])/i },
  { token: '/subscribe', regex: /(?:^|[^a-z0-9])subscribe(?=$|[^a-z0-9])/i },
  {
    token: '/cancel-subscription',
    regex: /(?:^|[^a-z0-9])cancel[-_\s]subscriptions?(?=$|[^a-z0-9])/i,
  },
  { token: '/topup', regex: /(?:^|[^a-z0-9])topups?(?=$|[^a-z0-9])/i },
  { token: '/recharge', regex: /(?:^|[^a-z0-9])recharges?(?=$|[^a-z0-9])/i },
  { token: '/paddle/webhook', regex: /(?:^|[^a-z0-9])paddle\/webhooks?(?=$|[^a-z0-9])/i },
  { token: '/stripe/webhook', regex: /(?:^|[^a-z0-9])stripe\/webhooks?(?=$|[^a-z0-9])/i },
  { token: '/billing/portal', regex: /(?:^|[^a-z0-9])billing\/portal(?=$|[^a-z0-9])/i },
  { token: '/billing/webhook', regex: /(?:^|[^a-z0-9])billing\/webhooks?(?=$|[^a-z0-9])/i },
]

const DESTRUCTIVE_WRITE_PATTERNS: ReadonlyArray<TokenPattern> = [
  { token: '/delete', regex: /(?:^|[^a-z0-9])delete(?=$|[^a-z0-9])/i },
  { token: '/drop', regex: /(?:^|[^a-z0-9-])drop(?=$|[^a-z0-9])/i },
  { token: '/purge', regex: /(?:^|[^a-z0-9])purge(?=$|[^a-z0-9])/i },
  { token: '/wipe', regex: /(?:^|[^a-z0-9])wipe(?=$|[^a-z0-9])/i },
  { token: '/destroy', regex: /(?:^|[^a-z0-9])destroy(?=$|[^a-z0-9])/i },
  { token: '/reset-db', regex: /(?:^|[^a-z0-9])reset[-_\s]db(?=$|[^a-z0-9])/i },
  { token: '/truncate', regex: /(?:^|[^a-z0-9])truncate(?=$|[^a-z0-9])/i },
]

const STRESS_WORKLOAD_TOKENS = [
  'stress',
  'load_test',
  'load-test',
  'fault_injection',
  'fault-injection',
  'chaos',
] as const

const STRESS_WORKLOAD_PATTERNS: ReadonlyArray<TokenPattern> = STRESS_WORKLOAD_TOKENS.map(
  (token) => ({
    token,
    regex: new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, 'i'),
  }),
)

const PAYLOAD_ACTION_KEYS = new Set([
  'action',
  'type',
  'op',
  'operation',
  'intent',
  'command',
  'event',
  'method',
  'tool',
  'name',
  'handler',
  'job',
  'task',
  'channel',
  'kind',
  'mode',
  'scenario',
  'profile',
  'route',
  'endpoint',
  'target',
  'query',
  'mutation',
  'operationname',
  'mutationname',
])

const GRAPHQL_MUTATION_RE =
  /(?:^|[\s;])mutation\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*)?(?:\([^)]*\)\s*)?\{/i
const MAX_PAYLOAD_ARRAY_ITEMS = 25

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function safeDecodeURIComponent(raw: string): string {
  let cur = raw
  for (let pass = 0; pass < 2; pass += 1) {
    try {
      const next = decodeURIComponent(cur)
      if (next === cur) break
      cur = next
    } catch {
      const next = cur.replace(/%[0-9a-fA-F]{2}/g, (match) => {
        try {
          return decodeURIComponent(match)
        } catch {
          return match
        }
      })
      if (next === cur) break
      cur = next
    }
  }
  return cur
}

function splitCamelCaseTokens(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
}

function isGraphqlMutationText(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  return /^\s*mutation\b/i.test(trimmed) || GRAPHQL_MUTATION_RE.test(trimmed)
}

function normalizeTargetPathAndQuery(rawTarget?: string): {
  pathname: string
  splitPathname: string
  search: string
  decodedSearch: string
  splitSearch: string
  searchParams: URLSearchParams
} {
  const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : ''
  if (!trimmed) {
    return {
      pathname: '',
      splitPathname: '',
      search: '',
      decodedSearch: '',
      splitSearch: '',
      searchParams: new URLSearchParams(),
    }
  }
  try {
    const parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(trimmed.startsWith('/') ? trimmed : `/${trimmed}`, 'http://prod-guard.local')
    const decodedPathnameRaw = safeDecodeURIComponent(parsed.pathname)
    const decodedSearchRaw = safeDecodeURIComponent(parsed.search)
    return {
      pathname: decodedPathnameRaw.toLowerCase(),
      splitPathname: splitCamelCaseTokens(decodedPathnameRaw),
      search: parsed.search.toLowerCase(),
      decodedSearch: decodedSearchRaw.toLowerCase(),
      splitSearch: splitCamelCaseTokens(decodedSearchRaw),
      searchParams: parsed.searchParams,
    }
  } catch {
    const qIdx = trimmed.indexOf('?')
    const rawPath = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed
    const rawSearch = qIdx >= 0 ? trimmed.slice(qIdx) : ''
    const decodedPathnameRaw = safeDecodeURIComponent(
      rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
    )
    const decodedSearchRaw = safeDecodeURIComponent(rawSearch)
    return {
      pathname: decodedPathnameRaw.toLowerCase(),
      splitPathname: splitCamelCaseTokens(decodedPathnameRaw),
      search: rawSearch.toLowerCase(),
      decodedSearch: decodedSearchRaw.toLowerCase(),
      splitSearch: splitCamelCaseTokens(decodedSearchRaw),
      searchParams: new URLSearchParams(rawSearch),
    }
  }
}

interface ExtractedPayloadSignals {
  actionValues: string[]
  flagKeys: string[]
  rawStrings: string[]
  maxConcurrency: number
  hasGraphqlMutation: boolean
}

function inspectPayloadSignals(payload: unknown): ExtractedPayloadSignals {
  const signals: ExtractedPayloadSignals = {
    actionValues: [],
    flagKeys: [],
    rawStrings: [],
    maxConcurrency: 1,
    hasGraphqlMutation: false,
  }
  if (payload === undefined || payload === null) {
    return signals
  }

  const pushActionValue = (rawStr: string): void => {
    const trimmed = rawStr.trim()
    if (!trimmed) return
    const lower = trimmed.toLowerCase()
    signals.actionValues.push(lower)
    const camelSplit = splitCamelCaseTokens(trimmed)
    if (camelSplit !== lower) {
      signals.actionValues.push(camelSplit)
    }
  }

  let root: unknown = payload
  if (typeof payload === 'string') {
    const trimmed = payload.trim()
    if (!trimmed) return signals
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        root = JSON.parse(trimmed)
      } catch {
        signals.rawStrings.push(trimmed.toLowerCase())
        if (isGraphqlMutationText(trimmed)) {
          signals.hasGraphqlMutation = true
          pushActionValue(trimmed)
        }
        return signals
      }
    } else {
      signals.rawStrings.push(trimmed.toLowerCase())
      pushActionValue(trimmed)
      if (isGraphqlMutationText(trimmed)) {
        signals.hasGraphqlMutation = true
      }
      return signals
    }
  }

  const seen = new Set<object>()
  let budget = 200

  const visit = (node: unknown, depth: number): void => {
    if (budget <= 0 || depth > 6 || node === null || node === undefined) return
    if (typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)

    if (Array.isArray(node)) {
      const limit = Math.min(node.length, MAX_PAYLOAD_ARRAY_ITEMS)
      for (let idx = 0; idx < limit; idx += 1) {
        if (budget <= 0) break
        budget -= 1
        const item = node[idx]
        if (typeof item === 'string') {
          signals.rawStrings.push(item.toLowerCase())
        } else if (typeof item === 'object' && item !== null) {
          visit(item, depth + 1)
        }
      }
      return
    }

    const nestedChildren: unknown[] = []
    for (const [rawKey, value] of Object.entries(node as Record<string, unknown>)) {
      if (budget <= 0) break
      budget -= 1
      const trimmedKey = rawKey.trim()
      const key = trimmedKey.toLowerCase()

      if (key === 'concurrency') {
        const numeric =
          typeof value === 'number'
            ? value
            : typeof value === 'string' && value.trim() !== ''
              ? Number(value)
              : NaN
        if (Number.isFinite(numeric) && numeric > signals.maxConcurrency) {
          signals.maxConcurrency = numeric
        }
      }

      if (
        (typeof value === 'boolean' && value) ||
        (typeof value === 'number' && Number.isFinite(value) && value > 0) ||
        (typeof value === 'string' && value.trim().length > 0 && value.trim().toLowerCase() !== 'false')
      ) {
        signals.flagKeys.push(key)
        const splitKey = splitCamelCaseTokens(trimmedKey)
        if (splitKey !== key) {
          signals.flagKeys.push(splitKey)
        }
      }

      if (typeof value === 'string') {
        const trimmedVal = value.trim()
        const lowerVal = trimmedVal.toLowerCase()
        if (lowerVal) {
          signals.rawStrings.push(lowerVal)
          if (PAYLOAD_ACTION_KEYS.has(key)) {
            pushActionValue(trimmedVal)
          }
          if ((key === 'query' || key === 'mutation') && isGraphqlMutationText(trimmedVal)) {
            signals.hasGraphqlMutation = true
          }
        }
      } else if (typeof value === 'object' && value !== null) {
        nestedChildren.push(value)
      }
    }

    for (const child of nestedChildren) {
      if (budget <= 0) break
      visit(child, depth + 1)
    }
  }

  visit(root, 0)
  return signals
}

function matchFirstPattern(
  patterns: ReadonlyArray<TokenPattern>,
  candidates: ReadonlyArray<string>,
): string | undefined {
  for (const { token, regex } of patterns) {
    for (const candidate of candidates) {
      if (candidate && regex.test(candidate)) {
        return token
      }
    }
  }
  return undefined
}

function buildBlockedDecision(
  category: ProdGuardCategory,
  matchedToken: string,
  action: string,
  method: string,
  endpointOrPath?: string,
): ProdGuardDecision {
  const opLabel = [method || undefined, action || undefined, endpointOrPath?.trim() || undefined]
    .filter(Boolean)
    .join(' ')
  return {
    blocked: true,
    category,
    reason_code: 'PROD_GUARD_STOPPED',
    matched_token: matchedToken,
    detail: `Production guard stopped ${category}${opLabel ? ` on ${opLabel}` : ''} (matched "${matchedToken}").`,
  }
}

function detectExplicitStressParameters(
  action: string,
  searchParams: URLSearchParams,
  payloadSignals: ExtractedPayloadSignals,
): string | undefined {
  if (payloadSignals.maxConcurrency > 1) {
    return 'concurrency>1'
  }
  const queryConcurrencyRaw = searchParams.get('concurrency')
  if (queryConcurrencyRaw !== null && Number(queryConcurrencyRaw) > 1) {
    return 'concurrency>1'
  }

  for (const [rawKey, rawVal] of searchParams.entries()) {
    const k = rawKey.trim().toLowerCase()
    const v = rawVal.trim().toLowerCase()
    const matchedKey = matchFirstPattern(
      STRESS_WORKLOAD_PATTERNS,
      v !== 'false' && v !== '0' ? [k] : [],
    )
    if (matchedKey) return matchedKey
    if (
      k === 'mode' ||
      k === 'risk' ||
      k === 'scenario' ||
      k === 'profile' ||
      k === 'test' ||
      k === 'workload'
    ) {
      const matchedVal = matchFirstPattern(STRESS_WORKLOAD_PATTERNS, [v])
      if (matchedVal) return matchedVal
    }
  }

  const explicitStressCandidates = [
    action,
    ...payloadSignals.flagKeys,
    ...payloadSignals.actionValues,
  ]
  const matchedExplicit = matchFirstPattern(STRESS_WORKLOAD_PATTERNS, explicitStressCandidates)
  if (matchedExplicit) {
    return matchedExplicit
  }

  const multiWordStressPatterns = STRESS_WORKLOAD_PATTERNS.filter(
    (p) => p.token.includes('_') || p.token.includes('-'),
  )
  return matchFirstPattern(multiWordStressPatterns, payloadSignals.rawStrings)
}

export function evaluateWalkthroughProdGuard(input: EvaluateProdGuardInput): ProdGuardDecision {
  const env = typeof input.env === 'string' ? input.env.trim().toLowerCase() : ''
  if (env !== 'production' || input.allowProdWrite === true) {
    return { blocked: false }
  }

  const rawAction = typeof input.action === 'string' ? input.action.trim() : ''
  const action = rawAction.toLowerCase()
  const splitAction = splitCamelCaseTokens(rawAction)
  const method = typeof input.method === 'string' ? input.method.trim().toUpperCase() : ''
  const rawRisk = typeof input.risk === 'string' ? input.risk.trim().toLowerCase() : ''
  const isExplicitReadOnlyRisk = EXPLICIT_READONLY_RISKS.has(rawRisk)

  // 1. Explicit risk declaration always takes top priority in production.
  //    Unknown non-empty risk tags fail-closed as `prod_mutation`.
  if (rawRisk && !isExplicitReadOnlyRisk) {
    const explicitCategory = EXPLICIT_RISK_CATEGORY_MAP[rawRisk]
    if (explicitCategory) {
      return buildBlockedDecision(explicitCategory, rawRisk, action, method, input.endpointOrPath)
    }
    return buildBlockedDecision('prod_mutation', rawRisk, action, method, input.endpointOrPath)
  }

  const { pathname, splitPathname, search, decodedSearch, splitSearch, searchParams } =
    normalizeTargetPathAndQuery(input.endpointOrPath)
  const payloadSignals = inspectPayloadSignals(input.payload)
  const explicitStressToken = detectExplicitStressParameters(action, searchParams, payloadSignals)
  if (explicitStressToken) {
    return buildBlockedDecision(
      'stress_workload',
      explicitStressToken,
      action,
      method,
      input.endpointOrPath,
    )
  }

  // 2. Read-only exemption: pure page visits (`action === 'visit'`) or GET/HEAD requests
  // without a non-visit write action or GraphQL mutation must NEVER false-block HTML/read routes
  // such as `/pricing`, `/billing`, `/account`, or `/checkout/success`.
  const isMutatingMethod =
    method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
  const isReadOnlyMethod = method === 'GET' || method === 'HEAD'
  const hasNonVisitAction = action !== '' && action !== 'visit'
  const isReadOnlyAccess =
    !payloadSignals.hasGraphqlMutation &&
    ((action === 'visit' && !isMutatingMethod) || (!hasNonVisitAction && isReadOnlyMethod))

  if (isReadOnlyAccess) {
    return { blocked: false }
  }

  // 3. Write / mutation checks in production.
  if (method === 'DELETE') {
    return buildBlockedDecision(
      'destructive_write',
      'HTTP DELETE',
      action,
      method,
      input.endpointOrPath,
    )
  }

  const writeActionAndPayloadCandidates = [
    pathname,
    splitPathname,
    search,
    decodedSearch,
    splitSearch,
    action,
    splitAction,
    ...payloadSignals.actionValues,
    ...payloadSignals.flagKeys,
  ]

  const matchedExternalSend = matchFirstPattern(
    EXTERNAL_SEND_PATTERNS,
    writeActionAndPayloadCandidates,
  )
  if (matchedExternalSend) {
    return buildBlockedDecision(
      'external_send',
      matchedExternalSend,
      action,
      method,
      input.endpointOrPath,
    )
  }

  const matchedBillingMutation = matchFirstPattern(
    BILLING_MUTATION_PATTERNS,
    writeActionAndPayloadCandidates,
  )
  if (matchedBillingMutation) {
    return buildBlockedDecision(
      'billing_mutation',
      matchedBillingMutation,
      action,
      method,
      input.endpointOrPath,
    )
  }

  const matchedDestructiveWrite = matchFirstPattern(
    DESTRUCTIVE_WRITE_PATTERNS,
    writeActionAndPayloadCandidates,
  )
  if (matchedDestructiveWrite) {
    return buildBlockedDecision(
      'destructive_write',
      matchedDestructiveWrite,
      action,
      method,
      input.endpointOrPath,
    )
  }

  const matchedPathStress = matchFirstPattern(
    STRESS_WORKLOAD_PATTERNS,
    writeActionAndPayloadCandidates,
  )
  if (matchedPathStress) {
    return buildBlockedDecision(
      'stress_workload',
      matchedPathStress,
      action,
      method,
      input.endpointOrPath,
    )
  }

  if (payloadSignals.hasGraphqlMutation) {
    return buildBlockedDecision(
      'prod_mutation',
      'graphql_mutation',
      action,
      method,
      input.endpointOrPath,
    )
  }

  // 4. Fail-closed default-deny for unannotated mutating HTTP methods / write actions in production
  //    unless explicitly declared `risk: 'readonly' | 'read_only' | 'read-only'`.
  if (
    !isExplicitReadOnlyRisk &&
    (isMutatingMethod || action === 'submit' || action === 'mutate' || action === 'write')
  ) {
    return buildBlockedDecision(
      'prod_mutation',
      method || action,
      action,
      method,
      input.endpointOrPath,
    )
  }

  return { blocked: false }
}

export function buildWalkthroughPassSummary(
  input: BuildWalkthroughPassSummaryInput,
): WalkthroughPassSummary {
  const selected_journeys: string[] = []
  const not_evaluated_journeys: string[] = []
  const passed_journeys: string[] = []
  const failed_journeys: string[] = []
  const unverified_journeys: string[] = []
  const protection_stops: WalkthroughPassSummary['protection_stops'] = []

  for (const j of input.journeys) {
    const isNotEvaluated =
      j.verification_status === 'not_evaluated' ||
      (j.verification_status === undefined && j.status === 'skipped' && !j.unverified_reason)

    if (isNotEvaluated) {
      not_evaluated_journeys.push(j.id)
      continue
    }

    selected_journeys.push(j.id)

    if (j.verification_status !== undefined) {
      if (j.verification_status === 'failed') {
        failed_journeys.push(j.id)
      } else if (j.verification_status === 'unverified') {
        unverified_journeys.push(j.id)
        if (j.unverified_reason) {
          protection_stops.push({
            id: j.id,
            reason_code: j.unverified_reason,
            ...(j.detail !== undefined ? { detail: j.detail } : {}),
          })
        }
      } else if (j.verification_status === 'passed') {
        passed_journeys.push(j.id)
      } else {
        unverified_journeys.push(j.id)
      }
    } else if (j.status === 'failed') {
      failed_journeys.push(j.id)
    } else if (Boolean(j.unverified_reason)) {
      unverified_journeys.push(j.id)
      if (j.unverified_reason) {
        protection_stops.push({
          id: j.id,
          reason_code: j.unverified_reason,
          ...(j.detail !== undefined ? { detail: j.detail } : {}),
        })
      }
    } else if (j.status === 'passed') {
      passed_journeys.push(j.id)
    } else {
      unverified_journeys.push(j.id)
    }
  }

  const selected_count = selected_journeys.length
  const passed_count = passed_journeys.length
  const failed_count = failed_journeys.length
  const unverified_count = unverified_journeys.length
  const not_evaluated_count = not_evaluated_journeys.length
  const evaluated_count = passed_count + failed_count
  const pass_rate_denominator = selected_count
  const pass_rate =
    selected_count > 0 ? Number((passed_count / selected_count).toFixed(4)) : null
  const execution_completed = input.executionCompleted ?? true
  const runtimeVerified = Boolean(input.runtimeVerified)

  let business_verdict: WalkthroughPassSummary['business_verdict']
  if (selected_count === 0) {
    if ((input.extraIssuesCount ?? 0) > 0) {
      business_verdict = 'issues_found'
    } else if ((input.extraUnverifiedCount ?? 0) > 0) {
      business_verdict = 'unverified'
    } else {
      business_verdict = 'not_evaluated'
    }
  } else if (failed_count > 0) {
    business_verdict = 'failed'
  } else if ((input.extraIssuesCount ?? 0) > 0) {
    business_verdict = 'issues_found'
  } else if (
    unverified_count > 0 ||
    (input.extraUnverifiedCount ?? 0) > 0 ||
    !runtimeVerified
  ) {
    business_verdict = 'unverified'
  } else if (passed_count === selected_count && selected_count > 0 && runtimeVerified) {
    business_verdict = 'passed'
  } else {
    business_verdict = 'unverified'
  }

  return {
    selected_journeys,
    not_evaluated_journeys,
    passed_journeys,
    failed_journeys,
    unverified_journeys,
    selected_count,
    evaluated_count,
    passed_count,
    failed_count,
    unverified_count,
    not_evaluated_count,
    pass_rate_denominator,
    pass_rate,
    execution_completed,
    business_verdict,
    business_passed: business_verdict === 'passed',
    protection_stops,
  }
}
