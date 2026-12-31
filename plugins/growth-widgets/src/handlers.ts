import { isValidEmail, normalizeEmail } from '@aisaaskit/kit/email'
import { canonicalizeEmailForAntiAbuse } from '@aisaaskit/kit/shield'
import type {
  ConsoleTicketWebhookConfig,
  FeedbackCategory,
  FeedbackSubmission,
  GrowthWidgetsHandlerOptions,
  GrowthWidgetsHonoAppLike,
  GrowthWidgetsHonoContextLike,
  ReferralAttributionEvent,
  ReferralTrigger,
  ResolvedReferrer,
} from './types.js'

const DEFAULT_HONEYPOT_FIELDS = ['website', 'company_url'] as const
const REFERRAL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const ALLOWED_FEEDBACK_CATEGORIES: ReadonlySet<string> = new Set([
  'bug',
  'feature',
  'feedback',
  'other',
])
const ALLOWED_REFERRAL_TRIGGERS: ReadonlySet<string> = new Set(['signup', 'first_purchase'])
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000
const MAX_FEEDBACK_MESSAGE_LENGTH = 5_000
const RESERVED_PUBLIC_METADATA_KEYS: ReadonlySet<string> = new Set([
  'accountid',
  'account_id',
  'role',
  'admin',
  'isadmin',
  'is_admin',
])

function workerdSafeFetch(customFetch?: typeof fetch): typeof fetch {
  if (typeof customFetch === 'function' && customFetch !== globalThis.fetch) {
    return customFetch
  }
  return (input, init) => globalThis.fetch(input, init)
}

export function generateDefaultReferralCode(length = 8): string {
  const len = Math.max(6, Math.min(16, Math.floor(length)))
  const bytes = new Uint8Array(len)
  crypto.getRandomValues(bytes)
  let code = ''
  for (let i = 0; i < len; i++) {
    code += REFERRAL_CODE_ALPHABET[bytes[i]! % REFERRAL_CODE_ALPHABET.length]
  }
  return code
}

function normalizeBasePath(basePath?: string): string {
  if (!basePath || !basePath.trim() || basePath.trim() === '/') return ''
  const trimmed = basePath.trim().replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function cleanString(value: unknown, maxLength = 256): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, maxLength)
}

function cleanPageUrl(value: unknown): string | null {
  const raw = cleanString(value, 1024)
  if (!raw) return null
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    // ignore invalid URL
  }
  return null
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) }
  }
  return {}
}

/**
 * Strips privileged/reserved keys (`accountId`, `account_id`, `role`, `admin`, etc.)
 * from untrusted public payloads before storing metadata.
 */
function sanitizePublicMetadata(value: unknown): Record<string, unknown> {
  const raw = parseMetadata(value)
  const clean: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (RESERVED_PUBLIC_METADATA_KEYS.has(k.trim().toLowerCase())) {
      continue
    }
    clean[k] = v
  }
  return clean
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  })
}

async function parseJsonOrFormBody(req: Request): Promise<Record<string, unknown> | null> {
  const contentType = (req.headers.get('content-type') ?? '').toLowerCase()
  const raw = await req.text()
  if (!raw.trim()) return {}

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(raw)
    const out: Record<string, unknown> = {}
    params.forEach((v, k) => {
      out[k] = v
    })
    return out
  }

  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function isHoneypotTripped(
  payload: Record<string, unknown>,
  honeypotFields: readonly string[],
): boolean {
  for (const field of honeypotFields) {
    const val = payload[field]
    if (typeof val === 'string' && val.trim().length > 0) {
      return true
    }
  }
  return false
}

function sanitizeErrorMessage(err: unknown, secret?: string): Error {
  const msg = err instanceof Error ? err.message : String(err)
  const safe =
    secret && secret.trim().length > 0 ? msg.split(secret.trim()).join('[REDACTED]') : msg
  return new Error(safe)
}

async function forwardFeedbackToConsoleWebhook(
  config: ConsoleTicketWebhookConfig,
  submission: FeedbackSubmission,
): Promise<{ forwarded: boolean; ticketId: string | null }> {
  if (
    config.categories &&
    config.categories.length > 0 &&
    !config.categories.includes(submission.category)
  ) {
    return { forwarded: false, ticketId: null }
  }

  let targetUrl: URL
  try {
    targetUrl = new URL(config.url)
  } catch {
    config.onError?.(new Error('Invalid Console ticket webhook URL'), submission)
    return { forwarded: false, ticketId: null }
  }
  if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
    config.onError?.(new Error('Console ticket webhook URL must use http(s)://'), submission)
    return { forwarded: false, ticketId: null }
  }

  const fetchFn = workerdSafeFetch(config.fetchImpl)
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_WEBHOOK_TIMEOUT_MS
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  }
  if (config.token && config.token.trim().length > 0) {
    headers.authorization = `Bearer ${config.token.trim()}`
  }

  const titlePrefix = submission.category === 'bug' ? '[Bug]' : `[${submission.category}]`
  const firstLine = submission.message.split(/\r?\n/, 1)[0]?.trim() ?? submission.message
  const ticketPayload = {
    source: 'growth_widgets_feedback',
    feedback_id: submission.id,
    project_id: config.projectId ?? null,
    env: config.env ?? null,
    category: submission.category,
    title: `${titlePrefix} ${firstLine.slice(0, 110)}`,
    description: submission.message,
    reporter_email: submission.email,
    account_id: submission.accountId,
    page_url: submission.pageUrl,
    rating: submission.rating,
    metadata: submission.metadata,
    created_at: new Date(submission.createdAtMs).toISOString(),
  }

  try {
    const res = await fetchFn(targetUrl.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(ticketPayload),
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    })

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {})
      config.onError?.(
        new Error(`Console ticket webhook rejected redirect HTTP ${res.status}`),
        submission,
      )
      return { forwarded: false, ticketId: null }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      config.onError?.(
        new Error(`Console ticket webhook failed with HTTP ${res.status}`),
        submission,
      )
      return { forwarded: false, ticketId: null }
    }

    let ticketId: string | null = null
    try {
      const text = await res.text()
      if (text.trim()) {
        const parsed = JSON.parse(text) as Record<string, unknown>
        const rawId =
          parsed.ticket_id ??
          parsed.ticketId ??
          parsed.id ??
          (parsed.data && typeof parsed.data === 'object'
            ? (parsed.data as Record<string, unknown>).id ??
              (parsed.data as Record<string, unknown>).ticket_id
            : undefined)
        if (typeof rawId === 'string' && rawId.trim()) {
          ticketId = rawId.trim()
        }
      }
    } catch {
      // ignore non-JSON 2xx webhook response
    }

    return { forwarded: true, ticketId }
  } catch (err) {
    config.onError?.(sanitizeErrorMessage(err, config.token), submission)
    return { forwarded: false, ticketId: null }
  }
}

export interface GrowthWidgetsHandler {
  handleWaitlist(req: Request): Promise<Response>
  handleReferralClaim(req: Request): Promise<Response>
  handleFeedback(req: Request): Promise<Response>
  handleRequest(req: Request): Promise<Response>
}

export function createGrowthWidgetsHandler(
  options: GrowthWidgetsHandlerOptions,
): GrowthWidgetsHandler {
  const basePath = normalizeBasePath(options.basePath)
  const referralPositionBoost = Math.max(0, Math.floor(options.referralPositionBoost ?? 0))
  const defaultReferrerCredits = Math.max(0, Math.floor(options.referrerCredits ?? 50))
  const defaultRefereeCredits = Math.max(0, Math.floor(options.refereeCredits ?? 50))
  const honeypotFields = options.honeypotFields ?? DEFAULT_HONEYPOT_FIELDS
  const now = options.now ?? (() => Date.now())
  const generateId = options.generateId ?? (() => crypto.randomUUID())
  const generateReferralCode =
    options.generateReferralCode ?? (() => generateDefaultReferralCode(8))

  const corsHeaders: Record<string, string> = options.corsOrigin
    ? {
        'access-control-allow-origin': options.corsOrigin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, authorization',
      }
    : {}

  const allocateUniqueReferralCode = async (): Promise<string> => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateReferralCode().trim().toUpperCase()
      if (!candidate) continue
      const collision = await options.store.getWaitlistByReferralCode(candidate)
      if (!collision) return candidate
    }
    return `REF${crypto.randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`
  }

  const handleWaitlist = async (req: Request): Promise<Response> => {
    const method = req.method.toUpperCase()
    if (method === 'OPTIONS' && options.corsOrigin) {
      return new Response(null, { status: 204, headers: corsHeaders })
    }

    if (method === 'GET') {
      const url = new URL(req.url, 'https://growth.invalid')
      const code = cleanString(url.searchParams.get('code') ?? url.searchParams.get('referralCode'), 64)
      if (!code) {
        return jsonResponse(
          { ok: false, error: 'missing_referral_code', message: 'Query param "code" is required.' },
          400,
          corsHeaders,
        )
      }
      const status = await options.store.getWaitlistStatusByReferralCode(
        code.toUpperCase(),
        referralPositionBoost,
      )
      if (!status) {
        return jsonResponse(
          { ok: false, error: 'not_found', message: 'Referral code not found.' },
          404,
          corsHeaders,
        )
      }
      return jsonResponse({ ok: true, ...status }, 200, corsHeaders)
    }

    if (method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Use POST or GET for waitlist.' },
        405,
        { allow: 'GET, POST', ...corsHeaders },
      )
    }

    const payload = await parseJsonOrFormBody(req)
    if (payload === null) {
      return jsonResponse(
        { ok: false, error: 'invalid_payload', message: 'Invalid JSON request body.' },
        400,
        corsHeaders,
      )
    }

    if (isHoneypotTripped(payload, honeypotFields)) {
      return jsonResponse(
        {
          ok: true,
          alreadyJoined: false,
          position: 1,
          totalCount: 1,
          referralCount: 0,
          referralCode: generateDefaultReferralCode(8),
        },
        200,
        corsHeaders,
      )
    }

    const rawEmail = typeof payload.email === 'string' ? payload.email : ''
    if (!isValidEmail(rawEmail)) {
      return jsonResponse(
        { ok: false, error: 'invalid_email', message: 'Please provide a valid email address.' },
        400,
        corsHeaders,
      )
    }
    const email = normalizeEmail(rawEmail)
    const url = new URL(req.url, 'https://growth.invalid')

    const existing = await options.store.getWaitlistByEmail(email)
    if (existing) {
      const joined = await options.store.joinWaitlist({
        id: existing.id,
        email,
        referralCode: existing.referralCode,
        nowMs: now(),
        referralPositionBoost,
      })
      return jsonResponse(
        {
          ok: true,
          id: joined.entry.id,
          email: joined.entry.email,
          referralCode: joined.entry.referralCode,
          referredByCode: joined.entry.referredByCode,
          position: joined.position,
          totalCount: joined.totalCount,
          referralCount: joined.referralCount,
          alreadyJoined: true,
        },
        200,
        corsHeaders,
      )
    }

    const rawRef =
      cleanString(payload.referredByCode ?? payload.referred_by_code ?? payload.ref, 64) ??
      cleanString(url.searchParams.get('ref'), 64)
    let referredByCode: string | null = null
    if (rawRef) {
      const normalizedRef = rawRef.toUpperCase()
      const canonicalJoinEmail = canonicalizeEmailForAntiAbuse(email)
      const referrerEntry = await options.store.getWaitlistByReferralCode(normalizedRef)
      if (
        referrerEntry &&
        canonicalizeEmailForAntiAbuse(referrerEntry.email) !== canonicalJoinEmail
      ) {
        referredByCode = referrerEntry.referralCode
      } else if (!referrerEntry && options.resolveReferrer) {
        const externalReferrer = await options.resolveReferrer(normalizedRef)
        if (
          externalReferrer &&
          (!externalReferrer.referrerEmail ||
            canonicalizeEmailForAntiAbuse(externalReferrer.referrerEmail) !== canonicalJoinEmail)
        ) {
          referredByCode = externalReferrer.referralCode.toUpperCase()
        }
      }
    }

    const referralCode = await allocateUniqueReferralCode()
    const joined = await options.store.joinWaitlist({
      id: generateId(),
      email,
      name: cleanString(payload.name, 120),
      referralCode,
      referredByCode,
      source: cleanString(payload.source, 120) ?? cleanString(url.searchParams.get('source'), 120),
      utmSource:
        cleanString(payload.utm_source ?? payload.utmSource, 120) ??
        cleanString(url.searchParams.get('utm_source'), 120),
      utmMedium:
        cleanString(payload.utm_medium ?? payload.utmMedium, 120) ??
        cleanString(url.searchParams.get('utm_medium'), 120),
      utmCampaign:
        cleanString(payload.utm_campaign ?? payload.utmCampaign, 120) ??
        cleanString(url.searchParams.get('utm_campaign'), 120),
      metadata: sanitizePublicMetadata(payload.metadata),
      nowMs: now(),
      referralPositionBoost,
    })

    return jsonResponse(
      {
        ok: true,
        id: joined.entry.id,
        email: joined.entry.email,
        referralCode: joined.entry.referralCode,
        referredByCode: joined.entry.referredByCode,
        position: joined.position,
        totalCount: joined.totalCount,
        referralCount: joined.referralCount,
        alreadyJoined: joined.alreadyJoined,
      },
      joined.alreadyJoined ? 200 : 201,
      corsHeaders,
    )
  }

  const handleReferralClaim = async (req: Request): Promise<Response> => {
    const method = req.method.toUpperCase()
    if (method === 'OPTIONS' && options.corsOrigin) {
      return new Response(null, { status: 204, headers: corsHeaders })
    }
    if (method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Use POST for referral claims.' },
        405,
        { allow: 'POST', ...corsHeaders },
      )
    }

    // Fail-closed authentication: require server-verified referee identity by default
    let refereeAccountId: string | null = null
    let refereeEmail: string | null = null

    if (options.resolveAuthenticatedReferee) {
      const authenticated = await options.resolveAuthenticatedReferee(req)
      const verifiedAccountId = cleanString(authenticated?.refereeAccountId, 128)
      if (!authenticated || !verifiedAccountId) {
        return jsonResponse(
          {
            ok: false,
            error: 'unauthorized',
            message: 'Authenticated referee session is required to claim a referral.',
          },
          401,
          corsHeaders,
        )
      }
      refereeAccountId = verifiedAccountId
      const verifiedEmail = cleanString(authenticated.refereeEmail, 254)
      refereeEmail = verifiedEmail && isValidEmail(verifiedEmail) ? normalizeEmail(verifiedEmail) : null
    } else if (!options.trustUnauthenticatedReferralClaimPayload) {
      return jsonResponse(
        {
          ok: false,
          error: 'referral_auth_not_configured',
          message:
            'Referral claims require server-side authentication (configure resolveAuthenticatedReferee).',
        },
        403,
        corsHeaders,
      )
    }

    const payload = await parseJsonOrFormBody(req)
    if (payload === null) {
      return jsonResponse(
        { ok: false, error: 'invalid_payload', message: 'Invalid JSON request body.' },
        400,
        corsHeaders,
      )
    }

    const rawCode = cleanString(
      payload.referralCode ?? payload.referral_code ?? payload.code,
      64,
    )
    if (!options.resolveAuthenticatedReferee) {
      refereeAccountId = cleanString(
        payload.refereeAccountId ?? payload.referee_account_id ?? payload.accountId ?? payload.account_id,
        128,
      )
      const rawRefereeEmail = cleanString(payload.refereeEmail ?? payload.referee_email ?? payload.email, 254)
      refereeEmail = rawRefereeEmail && isValidEmail(rawRefereeEmail) ? normalizeEmail(rawRefereeEmail) : null
    }

    const rawTrigger = cleanString(payload.trigger, 32) ?? 'signup'
    if (!ALLOWED_REFERRAL_TRIGGERS.has(rawTrigger)) {
      return jsonResponse(
        {
          ok: false,
          error: 'invalid_trigger',
          message: 'trigger must be "signup" or "first_purchase".',
        },
        400,
        corsHeaders,
      )
    }
    const trigger = rawTrigger as ReferralTrigger

    if (!rawCode) {
      return jsonResponse(
        { ok: false, error: 'missing_referral_code', message: 'referralCode is required.' },
        400,
        corsHeaders,
      )
    }
    if (!refereeAccountId) {
      return jsonResponse(
        {
          ok: false,
          error: 'missing_referee_account_id',
          message: 'refereeAccountId is required.',
        },
        400,
        corsHeaders,
      )
    }

    const referralCode = rawCode.toUpperCase()
    let referrer: ResolvedReferrer | null = null
    if (options.resolveReferrer) {
      referrer = await options.resolveReferrer(referralCode)
    }
    if (!referrer) {
      const waitlistReferrer = await options.store.getWaitlistByReferralCode(referralCode)
      if (waitlistReferrer) {
        // NEVER read accountId from public waitlist metadata to prevent credit-grant hijacking
        referrer = {
          referrerId: waitlistReferrer.id,
          referrerEmail: waitlistReferrer.email,
          referralCode: waitlistReferrer.referralCode,
        }
      }
    }

    if (!referrer) {
      return jsonResponse(
        { ok: false, error: 'invalid_referral_code', message: 'Referral code was not found.' },
        404,
        corsHeaders,
      )
    }

    const canonicalReferrerEmail = referrer.referrerEmail
      ? canonicalizeEmailForAntiAbuse(referrer.referrerEmail)
      : null
    const canonicalRefereeEmail = refereeEmail
      ? canonicalizeEmailForAntiAbuse(refereeEmail)
      : null

    if (
      referrer.referrerId === refereeAccountId ||
      (canonicalReferrerEmail &&
        canonicalRefereeEmail &&
        canonicalReferrerEmail === canonicalRefereeEmail)
    ) {
      return jsonResponse(
        {
          ok: false,
          error: 'self_referral_not_allowed',
          message: 'You cannot claim your own referral code.',
        },
        400,
        corsHeaders,
      )
    }

    const nowMs = now()
    const { record, alreadyClaimed } = await options.store.createReferralClaim({
      claimId: generateId(),
      referralCode: referrer.referralCode,
      referrerId: referrer.referrerId,
      referrerEmail: referrer.referrerEmail ?? null,
      refereeAccountId,
      refereeEmail,
      trigger,
      referrerCredits: defaultReferrerCredits,
      refereeCredits: defaultRefereeCredits,
      metadata: parseMetadata(payload.metadata),
      nowMs,
    })

    let creditsGranted = record.status === 'credited'
    if (!alreadyClaimed) {
      if (options.credits) {
        await options.credits({
          claim: record,
          referrerId: record.referrerId,
          refereeAccountId: record.refereeAccountId,
          referrerCredits: record.referrerCredits,
          refereeCredits: record.refereeCredits,
          trigger: record.trigger,
          referralCode: record.referralCode,
        })
        await options.store.markReferralClaimCredited(record.claimId)
        creditsGranted = true
      } else if (options.creditsLedger) {
        if (record.referrerCredits > 0) {
          await options.creditsLedger.grant({
            grantId: `ref_referrer:${record.claimId}`,
            accountId: record.referrerId,
            amount: record.referrerCredits,
            source: 'promo',
            sourceRef: `referral:${record.claimId}`,
            metadata: {
              role: 'referrer',
              referralCode: record.referralCode,
              refereeAccountId: record.refereeAccountId,
              trigger: record.trigger,
            },
          })
        }
        if (record.refereeCredits > 0) {
          await options.creditsLedger.grant({
            grantId: `ref_referee:${record.claimId}`,
            accountId: record.refereeAccountId,
            amount: record.refereeCredits,
            source: 'promo',
            sourceRef: `referral:${record.claimId}`,
            metadata: {
              role: 'referee',
              referralCode: record.referralCode,
              referrerId: record.referrerId,
              trigger: record.trigger,
            },
          })
        }
        await options.store.markReferralClaimCredited(record.claimId)
        creditsGranted = true
      }

      if (options.onAttributionEvent) {
        const attributionEvent: ReferralAttributionEvent = {
          event: 'referral_claimed',
          claimId: record.claimId,
          referralCode: record.referralCode,
          referrerId: record.referrerId,
          refereeAccountId: record.refereeAccountId,
          trigger: record.trigger,
          referrerCredits: record.referrerCredits,
          refereeCredits: record.refereeCredits,
          occurredAt: new Date(record.createdAtMs).toISOString(),
          metadata: record.metadata,
        }
        await options.onAttributionEvent(attributionEvent)
      }
    }

    return jsonResponse(
      {
        ok: true,
        claimId: record.claimId,
        referralCode: record.referralCode,
        referrerId: record.referrerId,
        refereeAccountId: record.refereeAccountId,
        trigger: record.trigger,
        referrerCredits: record.referrerCredits,
        refereeCredits: record.refereeCredits,
        alreadyClaimed,
        creditsGranted,
      },
      alreadyClaimed ? 200 : 201,
      corsHeaders,
    )
  }

  const handleFeedback = async (req: Request): Promise<Response> => {
    const method = req.method.toUpperCase()
    if (method === 'OPTIONS' && options.corsOrigin) {
      return new Response(null, { status: 204, headers: corsHeaders })
    }
    if (method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Use POST for feedback submissions.' },
        405,
        { allow: 'POST', ...corsHeaders },
      )
    }

    const payload = await parseJsonOrFormBody(req)
    if (payload === null) {
      return jsonResponse(
        { ok: false, error: 'invalid_payload', message: 'Invalid JSON request body.' },
        400,
        corsHeaders,
      )
    }

    if (isHoneypotTripped(payload, honeypotFields)) {
      return jsonResponse(
        { ok: true, id: generateId(), category: 'feedback', ticketForwarded: false },
        200,
        corsHeaders,
      )
    }

    const rawMessage = typeof payload.message === 'string' ? payload.message.trim() : ''
    if (!rawMessage) {
      return jsonResponse(
        { ok: false, error: 'missing_message', message: 'Feedback message is required.' },
        400,
        corsHeaders,
      )
    }
    if (rawMessage.length > MAX_FEEDBACK_MESSAGE_LENGTH) {
      return jsonResponse(
        {
          ok: false,
          error: 'message_too_long',
          message: `Feedback message must be at most ${MAX_FEEDBACK_MESSAGE_LENGTH} characters.`,
        },
        400,
        corsHeaders,
      )
    }

    const rawCategory = (cleanString(payload.category, 32) ?? 'feedback').toLowerCase()
    const category: FeedbackCategory = ALLOWED_FEEDBACK_CATEGORIES.has(rawCategory)
      ? (rawCategory as FeedbackCategory)
      : 'other'

    const rawEmail = cleanString(payload.email, 254)
    if (rawEmail && !isValidEmail(rawEmail)) {
      return jsonResponse(
        { ok: false, error: 'invalid_email', message: 'Provided email address is invalid.' },
        400,
        corsHeaders,
      )
    }
    const email = rawEmail ? normalizeEmail(rawEmail) : null

    let rating: number | null = null
    if (payload.rating !== undefined && payload.rating !== null && payload.rating !== '') {
      const parsedRating = Number(payload.rating)
      if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
        return jsonResponse(
          { ok: false, error: 'invalid_rating', message: 'rating must be an integer from 1 to 5.' },
          400,
          corsHeaders,
        )
      }
      rating = parsedRating
    }

    const submission = await options.store.saveFeedback({
      id: generateId(),
      category,
      message: rawMessage,
      email,
      pageUrl: cleanPageUrl(payload.pageUrl ?? payload.page_url ?? payload.url),
      rating,
      accountId: cleanString(payload.accountId ?? payload.account_id, 128),
      userAgent: cleanString(req.headers.get('user-agent'), 256),
      metadata: parseMetadata(payload.metadata),
      nowMs: now(),
    })

    let ticketForwarded = false
    let ticketId: string | null = null
    if (options.consoleTicketWebhook) {
      const forwardResult = await forwardFeedbackToConsoleWebhook(
        options.consoleTicketWebhook,
        submission,
      )
      ticketForwarded = forwardResult.forwarded
      ticketId = forwardResult.ticketId
      if (ticketForwarded) {
        await options.store.markFeedbackForwarded(submission.id, ticketId)
      }
    }

    return jsonResponse(
      {
        ok: true,
        id: submission.id,
        category: submission.category,
        ticketForwarded,
        ...(ticketId ? { ticketId } : {}),
      },
      201,
      corsHeaders,
    )
  }

  const waitlistPath = `${basePath}/waitlist`
  const referralsClaimPath = `${basePath}/referrals/claim`
  const feedbackPath = `${basePath}/feedback`

  const handleRequest = async (req: Request): Promise<Response> => {
    const url = new URL(req.url, 'https://growth.invalid')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (pathname === waitlistPath) {
      return handleWaitlist(req)
    }
    if (pathname === referralsClaimPath) {
      return handleReferralClaim(req)
    }
    if (pathname === feedbackPath) {
      return handleFeedback(req)
    }

    return jsonResponse(
      { ok: false, error: 'not_found', message: `Unknown growth-widgets route: ${pathname}` },
      404,
      corsHeaders,
    )
  }

  return {
    handleWaitlist,
    handleReferralClaim,
    handleFeedback,
    handleRequest,
  }
}

/**
 * Mounts `/waitlist`, `/referrals/claim`, and `/feedback` onto any Hono-compatible app
 * without taking a hard runtime dependency on Hono.
 */
export function registerGrowthWidgetsRoutes(
  app: GrowthWidgetsHonoAppLike,
  options: GrowthWidgetsHandlerOptions,
): GrowthWidgetsHandler {
  const handler = createGrowthWidgetsHandler(options)
  const basePath = normalizeBasePath(options.basePath)

  const waitlistPath = `${basePath}/waitlist`
  const referralsClaimPath = `${basePath}/referrals/claim`
  const feedbackPath = `${basePath}/feedback`

  app.get(waitlistPath, (c: GrowthWidgetsHonoContextLike) => handler.handleWaitlist(c.req.raw))
  app.post(waitlistPath, (c: GrowthWidgetsHonoContextLike) => handler.handleWaitlist(c.req.raw))
  app.post(referralsClaimPath, (c: GrowthWidgetsHonoContextLike) =>
    handler.handleReferralClaim(c.req.raw),
  )
  app.post(feedbackPath, (c: GrowthWidgetsHonoContextLike) => handler.handleFeedback(c.req.raw))

  if (typeof app.options === 'function' && options.corsOrigin) {
    app.options(waitlistPath, (c: GrowthWidgetsHonoContextLike) => handler.handleWaitlist(c.req.raw))
    app.options(referralsClaimPath, (c: GrowthWidgetsHonoContextLike) =>
      handler.handleReferralClaim(c.req.raw),
    )
    app.options(feedbackPath, (c: GrowthWidgetsHonoContextLike) => handler.handleFeedback(c.req.raw))
  }

  return handler
}

export const createGrowthWidgetsHonoAdapter = registerGrowthWidgetsRoutes
