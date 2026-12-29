import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { authRequiredError } from '../../core/auth-required.js'
import {
  createConsoleAuthHttpError,
  formatPlanOrCreditGateError,
  resolveConsoleConnection,
} from '../../core/console-client.js'
import { CLI_VERSION } from '../../core/constants.js'
import { assertSecureConsoleUrl } from '../../core/context-store.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../../core/registry.js'
import { normalizeDistributionChannel } from '../growth/index.js'
import { resolvePromoteAppContext } from '../growth/promote.js'

export type InboxBucket =
  | 'customer_support'
  | 'directory_status'
  | 'seo_alert'
  | 'partnership_lead'
  | 'payment_infra'
  | 'noise_or_pitch'

export interface InboundEmailInput {
  id: string
  thread_id?: string
  from: string
  to?: string
  subject: string
  date?: string
  body?: string
  snippet?: string
  labels?: string[]
}

export interface DirectoryStatusSignal {
  directory: string
  channel: string
  kind: 'directory' | 'github_pr'
  detected_status: 'submitted' | 'approved' | 'live' | 'rejected' | 'needs_update'
  needs_verification: boolean
  listing_url?: string
  action_url?: string
}

export interface ClassifiedInboundEmail {
  id: string
  from: string
  to?: string
  subject: string
  date?: string
  bucket: InboxBucket
  priority: 'P0' | 'P1' | 'P2' | 'P3' | 'none'
  reason: string
  is_test?: boolean
  directory_signal?: DirectoryStatusSignal
}

export interface RecommendedDistributionUpdate {
  email_id: string
  target_name: string
  channel: string
  kind: 'directory' | 'github_pr'
  status: 'submitted' | 'approved' | 'live' | 'rejected' | 'needs_update'
  url?: string
  notes: string
}

export interface RecommendedInboxTicket {
  email_id: string
  type: 'bug' | 'ops' | 'seo' | 'growth'
  priority: 'P0' | 'P1' | 'P2'
  title: string
  description: string
  bucket: InboxBucket
}

export interface InboxTriageReport {
  project_id: string
  source: 'gmail' | 'file'
  query?: string
  total_scanned: number
  counts: Record<InboxBucket, number>
  items: ClassifiedInboundEmail[]
  recommended_distribution_updates: RecommendedDistributionUpdate[]
  recommended_tickets: RecommendedInboxTicket[]
  applied?: {
    distributions_upserted: number
    tickets_created: number
    tickets_skipped_duplicate: number
  }
}

interface KnownDirectoryRule {
  name: string
  hostRe: RegExp
  kind: 'directory' | 'github_pr'
  channel: string
}

const KNOWN_DIRECTORY_RULES: readonly KnownDirectoryRule[] = [
  { name: 'SaaSHub', hostRe: /\bsaashub\.com\b/i, kind: 'directory', channel: 'directory' },
  { name: 'AlternativeTo', hostRe: /\balternativeto\.net\b/i, kind: 'directory', channel: 'directory' },
  { name: 'Glama MCP Directory', hostRe: /\bglama\.ai\b/i, kind: 'directory', channel: 'directory' },
  { name: 'mcptry', hostRe: /\bmcptry\.com\b/i, kind: 'directory', channel: 'directory' },
  { name: 'SaaSearch', hostRe: /\bsaasearch\.io\b/i, kind: 'directory', channel: 'directory' },
  { name: 'FirstIndexed', hostRe: /\bfirstindexed\.(?:com|net)\b/i, kind: 'directory', channel: 'directory' },
  { name: 'Uneed', hostRe: /\buneed\.best\b/i, kind: 'directory', channel: 'directory' },
  { name: 'AI Tools for Marketers', hostRe: /\baitoolsmarketer\.com\b/i, kind: 'directory', channel: 'directory' },
  { name: 'ListedAI', hostRe: /\blistedai\.co\b/i, kind: 'directory', channel: 'directory' },
  { name: 'LaunchingNext', hostRe: /\blaunchingnext\.com\b/i, kind: 'directory', channel: 'directory' },
  { name: 'Product Hunt', hostRe: /\bproducthunt\.com\b/i, kind: 'directory', channel: 'producthunt' },
  { name: 'PulseMCP', hostRe: /\bpulsemcp\.com\b/i, kind: 'directory', channel: 'directory' },
  { name: 'Smithery', hostRe: /\bsmithery\.ai\b/i, kind: 'directory', channel: 'directory' },
  { name: 'Microlaunch', hostRe: /\bmicrolaunch\.net\b/i, kind: 'directory', channel: 'directory' },
  { name: 'Peerlist Launchpad', hostRe: /\bpeerlist\.io\b/i, kind: 'directory', channel: 'directory' },
  { name: 'DevHunt', hostRe: /\bdevhunt\.org\b/i, kind: 'directory', channel: 'directory' },
  { name: 'GitHub', hostRe: /\bnotifications@github\.com\b/i, kind: 'github_pr', channel: 'github_pr' },
]

function sanitizeHttpUrl(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined
  const trimmed = candidate.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    // ignore malformed URL
  }
  return undefined
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesTokenBoundary(haystack: string, token: string): boolean {
  const trimmed = token.trim()
  if (!trimmed) return false
  const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(trimmed)}(?:$|[^A-Za-z0-9_-])`)
  return re.test(haystack)
}

function extractFirstUrl(text: string, filterRe: RegExp, matchHostnameOnly = false): string | undefined {
  const urls = text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []
  for (const raw of urls) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '')
    const valid = sanitizeHttpUrl(cleaned)
    if (!valid) continue
    if (matchHostnameOnly) {
      try {
        const host = new URL(valid).hostname
        if (filterRe.test(host)) return valid
      } catch {
        // ignore invalid URL
      }
    } else if (filterRe.test(valid)) {
      return valid
    }
  }
  return undefined
}

export function classifyInboundEmail(email: InboundEmailInput): ClassifiedInboundEmail {
  const from = (email.from ?? '').trim()
  const subject = (email.subject ?? '').trim()
  const body = (email.body ?? email.snippet ?? '').trim()
  const combined = `${from}\n${subject}\n${body}`
  const subjectAndBody = `${subject}\n${body}`

  // 1. Known high-volume newsletter / digest / scam noise
  if (
    /\bredditmail\.com\b/i.test(from) ||
    /\bmail\.beehiiv\.com\b/i.test(from) ||
    /\bsubstack\.com\b/i.test(from)
  ) {
    return {
      id: email.id,
      from,
      to: email.to,
      subject,
      date: email.date,
      bucket: 'noise_or_pitch',
      priority: 'none',
      reason: 'Automated digest or newsletter subscription',
    }
  }

  // Classic Chinese .cn domain squatter scam
  if (
    /china\s*\(cn\)\s*domain\s*names|internet\s*keyword\s*and\s*china|network\s*service.*domain\s*name\s*registration\s*center/i.test(
      subjectAndBody,
    )
  ) {
    return {
      id: email.id,
      from,
      to: email.to,
      subject,
      date: email.date,
      bucket: 'noise_or_pitch',
      priority: 'none',
      reason: 'Domain registration scam (.cn keyword squatting)',
    }
  }

  // 2. SEO / Search Console / Bing Webmaster alerts
  if (
    /\bsc-noreply@google\.com\b/i.test(from) ||
    /\bbingwebmaster\b|bing\.com/i.test(from)
  ) {
    const isIndexIssue =
      /无法被编入索引|not\s+indexed|blocked\s+by\s+robots|robots\.txt|redirect|canonical|coverage\s+issue|indexing\s+issue|新原因导致/i.test(
        subjectAndBody,
      )
    const isResolvedOrPositive =
      /已成功修正|successfully\s+fixed|恭喜|congratulations|milestone|提升.*搜索|监控/i.test(subject)
    return {
      id: email.id,
      from,
      to: email.to,
      subject,
      date: email.date,
      bucket: 'seo_alert',
      priority: isIndexIssue && !isResolvedOrPositive ? 'P1' : 'P3',
      reason:
        isIndexIssue && !isResolvedOrPositive
          ? 'Search engine indexing or crawl alert requiring audit'
          : 'Search console status or milestone update',
    }
  }

  // 3. Payment / Domain / Infrastructure notifications
  if (
    /\b(paddle\.com|creem\.io|stripe\.com|cloudflare\.(?:com|net)|noreply-accounts@google\.com)\b/i.test(
      from,
    )
  ) {
    const isTest = /\[TEST\]|\btest\.creem\.io\b|\bTEST:/i.test(combined)
    const isUrgent =
      !isTest &&
      /\b(suspended|rejected|failed|chargeback|dispute|action\s+required|expired)\b/i.test(subjectAndBody)
    return {
      id: email.id,
      from,
      to: email.to,
      subject,
      date: email.date,
      bucket: 'payment_infra',
      priority: isUrgent ? 'P0' : isTest ? 'none' : 'P3',
      is_test: isTest,
      reason: isTest
        ? 'Sandbox/test payment or billing receipt'
        : isUrgent
          ? 'Production payment or infrastructure alert'
          : 'Billing, domain, or account infrastructure notice',
    }
  }

  // 4. Known directory / MCP registry / GitHub awesome-list notifications
  for (const rule of KNOWN_DIRECTORY_RULES) {
    if (!rule.hostRe.test(from)) continue

    // Filter out upsell-only promos from Glama/etc. when no approval/claim event happened
    if (
      rule.name === 'Glama MCP Directory' &&
      /put\s+.*\s+in\s+front\s+of/i.test(subject)
    ) {
      return {
        id: email.id,
        from,
        to: email.to,
        subject,
        date: email.date,
        bucket: 'noise_or_pitch',
        priority: 'none',
        reason: 'Directory paid-placement upsell email',
      }
    }

    const needsVerification =
      /\b(verify|verification|confirm\s+your|claim\s+(?:the\s+)?listing|claim\s+it\s+here)\b/i.test(
        subjectAndBody,
      ) && !/\bapproved:\s*claim\b/i.test(subject)

    let detectedStatus: DirectoryStatusSignal['detected_status'] = 'submitted'
    if (
      /\b(merged|is\s+now\s+listed|is\s+listed\s+on|closed\s+#\d+\s+as\s+completed|you\s+now\s+manage)\b/i.test(
        subjectAndBody,
      )
    ) {
      detectedStatus = 'live'
    } else if (/\b(was\s+approved|approved:\s*claim)\b/i.test(subjectAndBody)) {
      detectedStatus = 'approved'
    } else if (/\b(rejected|declined|closed\s+#\d+\.)\b/i.test(subjectAndBody)) {
      detectedStatus = 'rejected'
    }

    const actionUrl = needsVerification
      ? extractFirstUrl(body, /verif|claim|confirm/i)
      : undefined
    const listingUrl =
      rule.kind === 'github_pr'
        ? extractFirstUrl(body, /github\.com\/[^/]+\/[^/]+\/(?:pull|issues)\/\d+/i)
        : extractFirstUrl(
            body,
            new RegExp(rule.hostRe.source.replace(/\\b/g, ''), 'i'),
            true,
          )

    return {
      id: email.id,
      from,
      to: email.to,
      subject,
      date: email.date,
      bucket: 'directory_status',
      priority: needsVerification ? 'P2' : 'P3',
      reason: needsVerification
        ? `${rule.name}: listing action required (verify/claim)`
        : `${rule.name}: submission status detected as ${detectedStatus}`,
      directory_signal: {
        directory: rule.name,
        channel: rule.channel,
        kind: rule.kind,
        detected_status: detectedStatus,
        needs_verification: needsVerification,
        ...(listingUrl ? { listing_url: listingUrl } : {}),
        ...(actionUrl ? { action_url: actionUrl } : {}),
      },
    }
  }

  // 5. Cold sales pitches / PH upvote bots / agency outreach
  if (
    /\b(upvote|upvoted\s+you\s+on\s+ph|launchpact|upvot\w*\s+network|fiverr\.com|fixed\s+price:\s*(?:us)?\$|inbound\s+growth|manual\s+qa\s+pass|qa\s+help\s+for|drafted\s+a\s+listing|ready\s+to\s+claim|scored\s+\d+\/\d+|per-job\s+usdc|trust\s+on\s+sourceforge|explained\s+in\s+30\s+seconds|backlinklog|launchbuff|launchesyou|ownfeed|peerpush|launchzone|viberank|instructjet|extensionbooster|extensionlaunch|mybzz|caretta|tools\.cafe)\b/i.test(
      combined,
    ) ||
    /\breply\s+["']?(?:no|stop)["']?\s+and\s+i\s+won['’]t\s+follow\s+up\b/i.test(body)
  ) {
    // Exception: genuine peer SaaS asking to be listed in our comparison article / fact check
    const isComparisonInclusion =
      /\b(for\s+your\s+list\s+of|comparison|facts\s+for\s+your|free\s+pro\s+access\s+to\s+test)\b/i.test(
        subjectAndBody,
      )
    if (!isComparisonInclusion) {
      return {
        id: email.id,
        from,
        to: email.to,
        subject,
        date: email.date,
        bucket: 'noise_or_pitch',
        priority: 'none',
        reason: 'Unsolicited agency pitch, upvote service, or directory cold outreach',
      }
    }
  }

  // 6. Real customer support / refund / billing / bug report
  if (
    /\b(refund|cancel\s+(?:my\s+)?subscription|double\s+charged|billing\s+issue|quota|daily\s+limit|not\s+working|can['’]t\s+log\s*in|bug\s+report|purchased\s+the.*subscription)\b/i.test(
      subjectAndBody,
    )
  ) {
    const isRefund = /\b(refund|chargeback|double\s+charged)\b/i.test(subjectAndBody)
    return {
      id: email.id,
      from,
      to: email.to,
      subject,
      date: email.date,
      bucket: 'customer_support',
      priority: isRefund ? 'P1' : 'P2',
      reason: isRefund
        ? 'Customer refund or billing dispute request'
        : 'Customer product support or quota/bug inquiry',
    }
  }

  // 7. Peer partnership / comparison-page inclusion / fact-check inquiry
  if (
    /\b(for\s+your\s+list\s+of|comparison|facts\s+for\s+your|partner|affiliate|backlink\s+exchange|guest\s+post|free\s+pro\s+access)\b/i.test(
      subjectAndBody,
    )
  ) {
    return {
      id: email.id,
      from,
      to: email.to,
      subject,
      date: email.date,
      bucket: 'partnership_lead',
      priority: 'P2',
      reason: 'Inbound content inclusion, fact-check, or peer partnership lead',
    }
  }

  // Default fallback: classify unlabeled cold email as noise_or_pitch unless clearly addressed to support with a question
  return {
    id: email.id,
    from,
    to: email.to,
    subject,
    date: email.date,
    bucket: 'noise_or_pitch',
    priority: 'none',
    reason: 'Unclassified outbound/promotional email (no support, directory, or SEO signal)',
  }
}

export function triageInboundEmails(
  emails: readonly InboundEmailInput[],
  opts: {
    projectId: string
    source: 'gmail' | 'file'
    query?: string
  },
): InboxTriageReport {
  const counts: Record<InboxBucket, number> = {
    customer_support: 0,
    directory_status: 0,
    seo_alert: 0,
    partnership_lead: 0,
    payment_infra: 0,
    noise_or_pitch: 0,
  }

  const items: ClassifiedInboundEmail[] = []
  const distUpdates: RecommendedDistributionUpdate[] = []
  const tickets: RecommendedInboxTicket[] = []

  for (const email of emails) {
    const classified = classifyInboundEmail(email)
    items.push(classified)
    counts[classified.bucket] += 1

    if (classified.bucket === 'customer_support') {
      tickets.push({
        email_id: email.id,
        type: 'bug',
        priority: classified.priority === 'P1' ? 'P1' : 'P2',
        title: `[Inbox Support] ${email.subject || 'Customer inquiry'}`.slice(0, 120),
        description: `From: ${email.from}${email.date ? ` (${email.date})` : ''}\nGmail/Msg ID: ${email.id}\nReason: ${classified.reason}`,
        bucket: 'customer_support',
      })
    } else if (classified.bucket === 'seo_alert' && classified.priority === 'P1') {
      tickets.push({
        email_id: email.id,
        type: 'seo',
        priority: 'P1',
        title: `[Inbox SEO] ${email.subject || 'Search Console indexing alert'}`.slice(0, 120),
        description: `From: ${email.from}${email.date ? ` (${email.date})` : ''}\nMsg ID: ${email.id}\nInspect Search Console report and verify robots.txt/canonical rules.`,
        bucket: 'seo_alert',
      })
    } else if (classified.bucket === 'partnership_lead') {
      tickets.push({
        email_id: email.id,
        type: 'growth',
        priority: 'P2',
        title: `[Inbox Partner] ${email.subject || 'Inbound partnership lead'}`.slice(0, 120),
        description: `From: ${email.from}${email.date ? ` (${email.date})` : ''}\nMsg ID: ${email.id}\nEvaluate comparison-page inclusion, reciprocal backlink, or affiliate opportunity.`,
        bucket: 'partnership_lead',
      })
    } else if (classified.bucket === 'directory_status' && classified.directory_signal) {
      const sig = classified.directory_signal
      distUpdates.push({
        email_id: email.id,
        target_name: sig.directory,
        channel: normalizeDistributionChannel(sig.channel),
        kind: sig.kind,
        status: sig.detected_status,
        ...(sig.listing_url ? { url: sig.listing_url } : {}),
        notes: `Detected from inbox (${email.id}): ${email.subject}`,
      })
      if (sig.needs_verification) {
        tickets.push({
          email_id: email.id,
          type: 'ops',
          priority: 'P2',
          title: `[Inbox Verify] ${sig.directory} verification/claim required`.slice(0, 120),
          description: `From: ${email.from}${email.date ? ` (${email.date})` : ''}\nMsg ID: ${email.id}${sig.action_url ? `\nAction URL: ${sig.action_url}` : ''}`,
          bucket: 'directory_status',
        })
      }
    } else if (classified.bucket === 'payment_infra' && classified.priority === 'P0') {
      tickets.push({
        email_id: email.id,
        type: 'ops',
        priority: 'P0',
        title: `[Inbox Alert] ${email.subject || 'Payment/infra urgent alert'}`.slice(0, 120),
        description: `From: ${email.from}${email.date ? ` (${email.date})` : ''}\nMsg ID: ${email.id}`,
        bucket: 'payment_infra',
      })
    }
  }

  return {
    project_id: opts.projectId,
    source: opts.source,
    ...(opts.query ? { query: opts.query } : {}),
    total_scanned: emails.length,
    counts,
    items,
    recommended_distribution_updates: distUpdates,
    recommended_tickets: tickets,
  }
}

function parseRawGmailMessage(id: string, raw: string): InboundEmailInput {
  const sepIdx = raw.indexOf('\n---')
  const headerPart = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw.slice(0, 1200)
  const bodyPart = sepIdx >= 0 ? raw.slice(sepIdx + 4).trim() : ''

  const readHeader = (name: string): string => {
    const re = new RegExp(`^${name}:\\s*(.+)$`, 'im')
    return re.exec(headerPart)?.[1]?.trim() ?? ''
  }

  // Preserve anchor href URLs before stripping HTML tags so verification/claim links survive
  const plainBody = bodyPart
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<a\b[^>]*\bhref=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, ' $2 ($1) ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 6000)

  return {
    id,
    from: readHeader('From'),
    to: readHeader('To') || undefined,
    subject: readHeader('Subject'),
    date: readHeader('Date') || undefined,
    body: plainBody,
  }
}

function fetchGmailMessages(query: string, max: number): InboundEmailInput[] {
  let listStdout: string
  try {
    listStdout = execFileSync(
      'gmail',
      ['readonly', 'search', query, '--max', String(max), '--json'],
      { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new CliExecutionError({
      code: 'PREREQUISITE_MISSING',
      category: 'environment',
      reason: `Failed to invoke local 'gmail' CLI (${msg}).`,
      hint: 'Ensure the Gmail CLI plugin is installed and authenticated, or pass --source file --file <emails.json> for offline triage.',
      exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
    })
  }

  let refs: Array<{ id?: string; threadId?: string }> = []
  try {
    const parsed = JSON.parse(listStdout)
    if (Array.isArray(parsed)) refs = parsed
  } catch {
    refs = []
  }

  const out: InboundEmailInput[] = []
  for (const ref of refs.slice(0, max)) {
    if (!ref.id) continue
    try {
      const raw = execFileSync('gmail', ['readonly', 'get', ref.id], {
        encoding: 'utf8',
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const parsed = parseRawGmailMessage(ref.id, raw)
      if (ref.threadId) parsed.thread_id = ref.threadId
      out.push(parsed)
    } catch {
      // Skip individual unreadable message instead of failing entire triage pass
    }
  }
  return out
}

async function applyTriageToControlPlane(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  projectId: string,
  report: InboxTriageReport,
): Promise<NonNullable<InboxTriageReport['applied']>> {
  const consoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ??
    getStringFlag(ctx.flags, 'console_env')?.trim()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  const conn = resolveConsoleConnection({
    targetEnv: env,
    ...(consoleEnv ? { consoleEnv } : {}),
    flags: ctx.flags,
    cwd: ctx.cwd,
    allowMissing: true,
  })
  const rawBaseUrl = (conn.baseUrl || '').trim()
  const token = (conn.token || '').trim()
  if (!rawBaseUrl || !token) {
    throw authRequiredError({
      env: consoleEnv ?? env,
      legacyCode: 'DASHBOARD_AUTH_MISSING',
      missing: [
        ...(!rawBaseUrl ? (['url'] as const) : []),
        ...(!token ? (['token'] as const) : []),
      ],
    })
  }
  const baseUrl = assertSecureConsoleUrl(rawBaseUrl, {
    allowInsecureHttp: Boolean(conn.allowInsecureHttp),
  })

  const workspaceId = conn.workspaceId
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-aisaas-cli-version': CLI_VERSION,
    authorization: `Bearer ${token}`,
    ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
  }

  const requestJson = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const url = `${baseUrl.replace(/\/+$/, '')}${path}`
    const res = await fetch(url, {
      method,
      headers,
      redirect: 'error',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    const gateError = formatPlanOrCreditGateError({
      status: res.status,
      body: data,
      consoleUrl: baseUrl,
      endpoint: path,
      env,
    })
    if (gateError) {
      throw gateError
    }
    if (res.status === 401 || res.status === 403) {
      throw createConsoleAuthHttpError({
        status: res.status,
        env,
        endpoint: url,
        body: data,
        consoleUrl: baseUrl,
      })
    }
    if (!res.ok) {
      throw new CliExecutionError({
        code: 'CONSOLE_HTTP_ERROR',
        category: 'network',
        reason: `AISaaS Console ${path} returned HTTP ${res.status}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
    return data as T
  }

  let distributionsUpserted = 0
  if (report.recommended_distribution_updates.length > 0) {
    const distRes = await requestJson<{ assets?: Array<Record<string, unknown>> }>(
      'GET',
      projectApiPath(projectId, env, '/distributions'),
    )
    const existingAssets = Array.isArray(distRes?.assets) ? distRes.assets : []

    for (const upd of report.recommended_distribution_updates) {
      const normTarget = upd.target_name.toLowerCase().replace(/[^a-z0-9]+/g, '')
      const existing = existingAssets.find((a) => {
        const titleNorm = String(a.title ?? a.target_name ?? '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '')
        const urlMatch = upd.url && String(a.url ?? '') === upd.url
        return Boolean(urlMatch || (normTarget.length >= 4 && titleNorm.includes(normTarget)))
      })

      // Skip downgrading an already-live asset back to submitted
      if (existing && String(existing.status ?? '') === 'live' && upd.status !== 'live') {
        continue
      }
      if (existing && String(existing.status ?? '') === upd.status) {
        continue
      }

      const safeUrl = sanitizeHttpUrl(
        upd.url ?? (typeof existing?.url === 'string' ? existing.url : undefined),
      )

      await requestJson('POST', projectApiPath(projectId, env, '/distributions'), {
        ...(existing?.asset_id ? { asset_id: String(existing.asset_id) } : {}),
        kind: upd.kind,
        channel: upd.channel,
        title: String(existing?.title ?? upd.target_name),
        target_name: String(existing?.target_name ?? existing?.title ?? upd.target_name),
        status: upd.status,
        ...(safeUrl ? { url: safeUrl } : {}),
        notes: upd.notes,
      })
      distributionsUpserted += 1
    }
  }

  let ticketsCreated = 0
  let ticketsSkippedDuplicate = 0
  if (report.recommended_tickets.length > 0) {
    const existingTicketsRes = await requestJson<{ tickets?: Array<Record<string, unknown>> }>(
      'GET',
      `${controlApiPath('/tickets')}?project_id=${encodeURIComponent(projectId)}&env=${encodeURIComponent(env)}&limit=500`,
    )
    const existingTickets = Array.isArray(existingTicketsRes?.tickets) ? existingTicketsRes.tickets : []
    // Keep ALL ticket statuses (including done/rejected) so resolved emails within the lookback window are never recreated.
    const existingTitles = new Set(
      existingTickets
        .map((t) => String(t.title ?? '').trim().toLowerCase())
        .filter(Boolean),
    )
    const existingDescriptions = existingTickets
      .map((t) => String(t.description ?? ''))
      .filter(Boolean)

    for (const tk of report.recommended_tickets) {
      const titleLower = tk.title.trim().toLowerCase()
      const alreadyExists =
        existingTitles.has(titleLower) ||
        existingDescriptions.some((desc) => matchesTokenBoundary(desc, tk.email_id))
      if (alreadyExists) {
        ticketsSkippedDuplicate += 1
        continue
      }
      await requestJson('POST', controlApiPath('/tickets'), {
        project_id: projectId,
        app_id: projectId,
        env,
        type: tk.type,
        priority: tk.priority,
        title: tk.title,
        description: tk.description,
        symptoms: ['inbox_triage', tk.bucket],
      })
      existingTitles.add(titleLower)
      existingDescriptions.push(tk.description)
      ticketsCreated += 1
    }
  }

  return {
    distributions_upserted: distributionsUpserted,
    tickets_created: ticketsCreated,
    tickets_skipped_duplicate: ticketsSkippedDuplicate,
  }
}

const OPS_INBOX_TRIAGE_SPEC: CommandSpec = {
  id: 'ops.inbox.triage',
  path: ['ops', 'inbox', 'triage'],
  summary:
    'Triage inbound project emails (Gmail CLI or JSON export) into support, directory status, SEO alerts, partner leads, and noise, with optional --apply sync to Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Control Plane environment when --apply is set',
      },
      source: {
        type: 'string',
        enum: ['gmail', 'file'],
        default: 'gmail',
        description: 'Inbound email source: local gmail CLI or JSON file (--file)',
      },
      file: {
        type: 'string',
        description: 'Path to JSON file containing inbound email array (required when --source file)',
      },
      query: {
        type: 'string',
        description: 'Optional custom Gmail search query override',
      },
      days: {
        type: 'number',
        default: 14,
        description: 'Rolling lookback window in days for --source gmail (default: 14)',
      },
      max: {
        type: 'number',
        default: 40,
        description: 'Maximum emails to fetch and classify (default: 40)',
      },
      apply: {
        type: 'boolean',
        default: false,
        description: 'Idempotently sync detected directory updates and high-signal tickets to AISaaS Console',
      },
      dir: {
        type: 'string',
        description: 'Optional local project directory for resolving project name/domain',
      },
      url: {
        type: 'string',
        description: 'Optional AISaaS Console URL override when --apply is set',
      },
      token: {
        type: 'string',
        description: 'Optional AISaaS Console API token override when --apply is set',
      },
      'allow-insecure-http': {
        type: 'boolean',
        default: false,
        description: 'Allow non-HTTPS localhost Console URL in tests/local dev',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      total_scanned: { type: 'number' },
      counts: { type: 'object' },
      recommended_distribution_updates: { type: 'array' },
      recommended_tickets: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['inbox.read', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Auditing support@ or Gmail inbox for missed customer refunds, directory approvals/verification links, GSC indexing alerts, and peer partnership leads',
  ],
  avoidWhen: ['Sending outbound emails (use Gmail CLI directly)'],
  examples: [
    'aisaaskit ops inbox triage --project my-app --days 14 --json',
    'aisaaskit ops inbox triage --project my-app --source file --file ./emails.json --json',
    'aisaaskit ops inbox triage --project my-app --days 7 --env production --apply --json',
  ],
}

export function registerInboxService(registry: CommandRegistry): void {
  registry.registerService('ops', 'builtin')
  registry.register(
    OPS_INBOX_TRIAGE_SPEC,
    async (ctx) => {
      const explicitDir = getStringFlag(ctx.flags, 'dir')
      const explicitProject = getStringFlag(ctx.flags, 'project') ?? ctx.project
      const appCtx = resolvePromoteAppContext({
        projectDir: explicitDir ?? ctx.cwd,
        appId: explicitProject,
      })
      const projectId = (explicitProject ?? appCtx.app_id).trim()

      const fileFlag = getStringFlag(ctx.flags, 'file')?.trim()
      const sourceRaw = (getStringFlag(ctx.flags, 'source') ?? (fileFlag ? 'file' : 'gmail'))
        .trim()
        .toLowerCase()
      const source: 'gmail' | 'file' = sourceRaw === 'file' ? 'file' : 'gmail'

      const maxRaw = Number(getStringFlag(ctx.flags, 'max') ?? '40')
      const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(200, Math.floor(maxRaw)) : 40
      const daysRaw = Number(getStringFlag(ctx.flags, 'days') ?? '14')
      const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(365, Math.floor(daysRaw)) : 14

      let emails: InboundEmailInput[] = []
      let queryUsed: string | undefined

      if (source === 'file') {
        if (!fileFlag) {
          throw new CliExecutionError({
            code: 'MISSING_FILE',
            category: 'args',
            reason: 'Flag --file <path> is required when --source file is used.',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const absPath = resolve(ctx.cwd, fileFlag)
        if (!existsSync(absPath)) {
          throw new CliExecutionError({
            code: 'FILE_NOT_FOUND',
            category: 'args',
            reason: `Inbound email JSON file not found: ${absPath}`,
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
            reason: `Failed to parse ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const rawList = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { emails?: unknown }).emails)
            ? (parsed as { emails: unknown[] }).emails
            : null
        if (!rawList) {
          throw new CliExecutionError({
            code: 'INVALID_JSON_FILE',
            category: 'args',
            reason: 'Expected a JSON array of email objects (or { emails: [...] }).',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        emails = rawList
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .slice(0, max)
          .map((item, idx) => ({
            id: String(item.id ?? `file-msg-${idx + 1}`),
            thread_id: typeof item.thread_id === 'string' ? item.thread_id : undefined,
            from: String(item.from ?? ''),
            to: typeof item.to === 'string' ? item.to : undefined,
            subject: String(item.subject ?? ''),
            date: typeof item.date === 'string' ? item.date : undefined,
            body: typeof item.body === 'string' ? item.body : undefined,
            snippet: typeof item.snippet === 'string' ? item.snippet : undefined,
            labels: Array.isArray(item.labels) ? item.labels.map(String) : undefined,
          }))
      } else {
        const rawCandidates = [projectId, appCtx.name, appCtx.domain]
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => v.length > 0)
        const preferred = rawCandidates.filter((v) => v.length >= 3)
        const effectiveCandidates = preferred.length > 0 ? preferred : rawCandidates
        const terms = Array.from(
          new Set(
            effectiveCandidates.map((v) => (v.includes(' ') ? `"${v}"` : v)),
          ),
        )
        const termClause = terms.length > 0 ? ` (${terms.join(' OR ')})` : ''
        const defaultQuery = `in:anywhere${termClause} -in:sent -from:redditmail.com newer_than:${days}d`
        queryUsed = getStringFlag(ctx.flags, 'query')?.trim() || defaultQuery
        emails = fetchGmailMessages(queryUsed, max)
      }

      const report = triageInboundEmails(emails, {
        projectId,
        source,
        query: queryUsed,
      })

      const applyRequested = getBooleanFlag(ctx.flags, 'apply')
      const apply = applyRequested && !ctx.dryRun
      if (apply) {
        const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
        const env: 'sandbox' | 'production' = envRaw === 'sandbox' ? 'sandbox' : 'production'
        report.applied = await applyTriageToControlPlane(ctx, env, projectId, report)
      }

      const result = okResult(OPS_INBOX_TRIAGE_SPEC.id, report)
      result.envelope.execution = {
        mode: ctx.dryRun ? 'preview' : apply ? 'apply' : 'read',
        remote_applied: apply,
      }
      return result
    },
    { service: 'ops', owner: 'builtin' },
  )
}
