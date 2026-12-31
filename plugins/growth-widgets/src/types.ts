import type { D1DatabaseLike, SqlDatabaseAdapter, SqlDialect } from '@aisaaskit/kit/adapters'

export type GrowthWidgetsSqlBackend = SqlDatabaseAdapter | D1DatabaseLike

export type ReferralTrigger = 'signup' | 'first_purchase'

export type FeedbackCategory = 'bug' | 'feature' | 'feedback' | 'other'

export interface WaitlistEntry {
  id: string
  email: string
  name: string | null
  referralCode: string
  referredByCode: string | null
  source: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  metadata: Record<string, unknown>
  createdAtMs: number
}

export interface WaitlistJoinResult {
  entry: WaitlistEntry
  alreadyJoined: boolean
  position: number
  totalCount: number
  referralCount: number
}

export interface WaitlistStatusSnapshot {
  referralCode: string
  position: number
  totalCount: number
  referralCount: number
}

export interface ReferralClaimRecord {
  claimId: string
  referralCode: string
  referrerId: string
  referrerEmail: string | null
  refereeAccountId: string
  refereeEmail: string | null
  trigger: ReferralTrigger
  referrerCredits: number
  refereeCredits: number
  status: 'claimed' | 'credited'
  metadata: Record<string, unknown>
  createdAtMs: number
}

export interface FeedbackSubmission {
  id: string
  category: FeedbackCategory
  message: string
  email: string | null
  pageUrl: string | null
  rating: number | null
  accountId: string | null
  userAgent: string | null
  metadata: Record<string, unknown>
  ticketForwarded: boolean
  ticketId: string | null
  createdAtMs: number
}

export interface GrowthWidgetsStore {
  init(): Promise<void>
  joinWaitlist(input: {
    id: string
    email: string
    name?: string | null
    referralCode: string
    referredByCode?: string | null
    source?: string | null
    utmSource?: string | null
    utmMedium?: string | null
    utmCampaign?: string | null
    metadata?: Record<string, unknown>
    nowMs: number
    referralPositionBoost?: number
  }): Promise<WaitlistJoinResult>
  getWaitlistByEmail(email: string): Promise<WaitlistEntry | null>
  getWaitlistByReferralCode(referralCode: string): Promise<WaitlistEntry | null>
  getWaitlistStatusByReferralCode(
    referralCode: string,
    referralPositionBoost?: number,
  ): Promise<WaitlistStatusSnapshot | null>
  createReferralClaim(input: {
    claimId: string
    referralCode: string
    referrerId: string
    referrerEmail?: string | null
    refereeAccountId: string
    refereeEmail?: string | null
    trigger: ReferralTrigger
    referrerCredits: number
    refereeCredits: number
    metadata?: Record<string, unknown>
    nowMs: number
  }): Promise<{ record: ReferralClaimRecord; alreadyClaimed: boolean }>
  markReferralClaimCredited(claimId: string): Promise<void>
  getReferralClaim(
    refereeAccountId: string,
    trigger: ReferralTrigger,
  ): Promise<ReferralClaimRecord | null>
  saveFeedback(input: {
    id: string
    category: FeedbackCategory
    message: string
    email?: string | null
    pageUrl?: string | null
    rating?: number | null
    accountId?: string | null
    userAgent?: string | null
    metadata?: Record<string, unknown>
    nowMs: number
  }): Promise<FeedbackSubmission>
  markFeedbackForwarded(id: string, ticketId: string | null): Promise<void>
  listFeedback(options?: { limit?: number; category?: FeedbackCategory }): Promise<FeedbackSubmission[]>
}

export interface SqlGrowthWidgetsStoreOptions {
  tablePrefix?: string
  dialect?: SqlDialect
}

export interface ResolvedReferrer {
  referrerId: string
  referrerEmail?: string | null
  referralCode: string
}

export interface AuthenticatedReferee {
  refereeAccountId: string
  refereeEmail?: string | null
}

export interface ReferralCreditGrantInput {
  claim: ReferralClaimRecord
  referrerId: string
  refereeAccountId: string
  referrerCredits: number
  refereeCredits: number
  trigger: ReferralTrigger
  referralCode: string
}

export interface ReferralAttributionEvent {
  event: 'referral_claimed'
  claimId: string
  referralCode: string
  referrerId: string
  refereeAccountId: string
  trigger: ReferralTrigger
  referrerCredits: number
  refereeCredits: number
  occurredAt: string
  metadata?: Record<string, unknown>
}

export interface ConsoleTicketWebhookConfig {
  url: string
  token?: string
  projectId?: string
  env?: string
  /** Optional subset of feedback categories to auto-forward (defaults to all categories). */
  categories?: readonly FeedbackCategory[]
  timeoutMs?: number
  fetchImpl?: typeof fetch
  onError?: (err: unknown, submission: FeedbackSubmission) => void
}

export interface CreditsLedgerLike {
  grant(input: {
    grantId?: string
    accountId: string
    amount: number
    source: 'promo' | 'manual' | 'welcome' | 'subscription' | 'topup' | 'rollover'
    sourceRef?: string | null
    metadata?: Record<string, unknown>
  }): Promise<unknown>
}

export interface GrowthWidgetsHandlerOptions {
  store: GrowthWidgetsStore
  /** Base path prefix for `handleRequest` / Hono adapter (default: `''`, matching `/waitlist`, `/referrals/claim`, `/feedback`). */
  basePath?: string
  /** Positions moved up per successful referral when calculating queue rank (default: 0). */
  referralPositionBoost?: number
  /** Default credits awarded to referrer on referral claim (default: 50). */
  referrerCredits?: number
  /** Default credits awarded to referee on referral claim (default: 50). */
  refereeCredits?: number
  /** Optional custom resolver for referral codes (checked before falling back to waitlist entry id). */
  resolveReferrer?: (referralCode: string) => Promise<ResolvedReferrer | null> | ResolvedReferrer | null
  /**
   * Server-side trusted authentication hook for `POST /referrals/claim`.
   * Must resolve the authenticated referee identity from server session / JWT; returning `null`
   * fails closed with HTTP 401. Required by default (HTTP 403 if omitted) unless
   * `trustUnauthenticatedReferralClaimPayload: true` is explicitly configured for trusted internal callers.
   */
  resolveAuthenticatedReferee?: (
    req: Request,
  ) => Promise<AuthenticatedReferee | null> | AuthenticatedReferee | null
  /**
   * Explicitly opt into trusting `refereeAccountId`/`refereeEmail` from the JSON body when
   * `resolveAuthenticatedReferee` is not provided (e.g. trusted internal service-to-service routes or tests).
   * Defaults to `false` (fail-closed).
   */
  trustUnauthenticatedReferralClaimPayload?: boolean
  /** Optional callback to grant credits to both parties on referral claim. */
  credits?: (input: ReferralCreditGrantInput) => Promise<void> | void
  /** Optional `@aisaaskit/kit/credits` CreditsLedger instance used if `credits` callback is omitted. */
  creditsLedger?: CreditsLedgerLike
  /** Optional attribution event sink fired once per newly claimed referral. */
  onAttributionEvent?: (event: ReferralAttributionEvent) => Promise<void> | void
  /** Optional Console ticket webhook forwarder for feedback/bug submissions. */
  consoleTicketWebhook?: ConsoleTicketWebhookConfig
  /** Optional CORS origin header value. */
  corsOrigin?: string
  /** Honeypot field names silently dropped with 200 OK. */
  honeypotFields?: readonly string[]
  now?: () => number
  generateId?: () => string
  generateReferralCode?: () => string
}

export interface GrowthWidgetsHonoContextLike {
  req: {
    raw: Request
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHonoHandler = (c: any) => Promise<Response> | Response

export interface GrowthWidgetsHonoAppLike {
  get(path: string, ...handlers: AnyHonoHandler[]): unknown
  post(path: string, ...handlers: AnyHonoHandler[]): unknown
  options?(path: string, ...handlers: AnyHonoHandler[]): unknown
}
