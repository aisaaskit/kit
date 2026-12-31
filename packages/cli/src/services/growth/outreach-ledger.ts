import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
  closeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { EXIT_CODES, projectApiPath } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { writeFileAtomicSecure } from '../../core/atomic-fs.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleTargetEnv,
} from '../../core/console-client.js'
import { CliExecutionError } from '../../core/envelope.js'
import { resolveConfigDir, resolveHomeDir } from '../../core/paths.js'
import type { CommandContext } from '../../core/registry.js'
import type { GmailThreadDetail } from './mail.js'

export type OutreachAngle = 'geo_citation' | 'directory' | 'partnership' | 'backlink'
export type LifecycleEmailKind = 'welcome' | 'activation_nudge' | 'export_delivery' | 'winback'
export type CampaignEmailKind = LifecycleEmailKind | 'newsletter'

export type OutreachEntryStatus =
  | 'sent'
  | 'replied'
  | 'awaiting_reply'
  | 'due_for_followup'
  | 'bounced'
  | 'auto_reply'
  | 'reconciling'

export interface OutreachLedgerEntry {
  id: string
  project_id: string
  to: string
  domain: string
  campaign: string
  angle: OutreachAngle
  contact?: string
  subject: string
  thread_id: string | null
  message_id: string | null
  status: OutreachEntryStatus
  sent_at: string
  last_followup_at?: string
  last_reply_at?: string
  followups: number
}

export interface CampaignSendEntry {
  id: string
  project_id: string
  kind: CampaignEmailKind
  campaign: string
  to: string
  provider: 'gmail' | 'resend'
  message_id: string | null
  sent_at: string
}

export interface OutreachLedger {
  version: 1
  entries: OutreachLedgerEntry[]
  campaign_sends: CampaignSendEntry[]
}

export interface GlobalDailyCapStore {
  version: 1
  last_gmail_account?: string
  counts: Record<string, Record<string, number>>
}

const LOCK_DEFAULT_TIMEOUT_MS = 5_000
const LOCK_DEFAULT_STALE_MS = 30_000
const LOCK_RETRY_INTERVAL_MS = 25

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

export function utcDayKey(isoOrDate: string | Date = new Date()): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate
  if (Number.isNaN(d.getTime())) return ''
  return d.toISOString().slice(0, 10)
}

export function daysSince(iso: string, nowMs = Date.now()): number {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return 0
  return Math.max(0, (nowMs - ts) / (24 * 60 * 60 * 1000))
}

export function resolveOutreachLedgerPath(ctx: CommandContext): string {
  const explicit = getStringFlag(ctx.flags, 'ledger')?.trim()
  if (explicit) return resolve(ctx.cwd, explicit)
  const explicitDir = getStringFlag(ctx.flags, 'dir')?.trim()
  const baseDir = explicitDir
    ? resolve(ctx.cwd, explicitDir)
    : ctx.projectDir
      ? resolve(ctx.projectDir)
      : resolve(ctx.cwd)
  const home = resolveHomeDir()
  if (baseDir === home || !existsSync(baseDir)) {
    return join(resolveConfigDir(), 'state', 'outreach-ledger.json')
  }
  return resolve(baseDir, '.aisaas', 'outreach-ledger.json')
}

export function resolveGlobalDailyCapPath(): string {
  return join(resolveConfigDir(), 'state', 'outreach-daily-cap.json')
}

/**
 * Global account-level daily-cap tracking is always active in real CLI runs, and in tests
 * whenever the test isolates `AISAAS_CONFIG_DIR` / `AISAAS_HOME_DIR` or opts in with
 * `AISAAS_ENFORCE_GLOBAL_CAP=1`. Under Vitest with only the shared `setup-isolation.ts` HOME,
 * skipping the global file prevents unrelated `it()` blocks from leaking daily counts into each other.
 */
export function shouldUseGlobalDailyCap(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AISAAS_ENFORCE_GLOBAL_CAP === '1') return true
  if (env.VITEST === 'true' && !env.AISAAS_CONFIG_DIR?.trim() && !env.AISAAS_HOME_DIR?.trim()) {
    return false
  }
  return true
}

/**
 * Acquire an exclusive `.lock` sidecar file around read-modify-write operations on a ledger or
 * quota file, with bounded retry and stale-lock recovery.
 */
export async function withFileLock<T>(
  targetPath: string,
  fn: () => T | Promise<T>,
  opts?: { timeoutMs?: number; staleMs?: number },
): Promise<T> {
  const resolvedTarget = resolve(targetPath)
  const parentDir = dirname(resolvedTarget)
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 })
  }

  const lockPath = `${resolvedTarget}.lock`
  const timeoutMs = opts?.timeoutMs ?? LOCK_DEFAULT_TIMEOUT_MS
  const staleMs = opts?.staleMs ?? LOCK_DEFAULT_STALE_MS
  const deadline = Date.now() + timeoutMs

  let acquired = false
  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, `${process.pid}:${Date.now()}\n`)
      } finally {
        closeSync(fd)
      }
      acquired = true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') {
        throw err
      }
      // Recover stale lock left behind by a crashed process
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        // Lock disappeared between check and stat; retry immediately
        continue
      }

      if (Date.now() >= deadline) {
        throw new CliExecutionError({
          code: 'OUTREACH_LEDGER_LOCK_TIMEOUT',
          category: 'execution',
          reason: `Timed out waiting for ledger lock "${lockPath}" after ${timeoutMs}ms.`,
          hint: 'Wait for any concurrent outreach/campaign command to finish or remove a stale .lock file.',
          exitCode: EXIT_CODES.TIMEOUT,
          retryable: true,
        })
      }
      await sleepMs(LOCK_RETRY_INTERVAL_MS)
    }
  }

  try {
    return await fn()
  } finally {
    try {
      unlinkSync(lockPath)
    } catch {
      // ignore unlock cleanup errors
    }
  }
}

function backupCorruptFile(filePath: string): string {
  const backupPath = `${filePath}.corrupt.${Date.now()}.bak`
  try {
    copyFileSync(filePath, backupPath)
  } catch {
    // best-effort backup
  }
  return backupPath
}

export function readOutreachLedger(ledgerPath: string): OutreachLedger {
  if (!existsSync(ledgerPath)) {
    return { version: 1, entries: [], campaign_sends: [] }
  }
  const raw = readFileSync(ledgerPath, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const backupPath = backupCorruptFile(ledgerPath)
    throw new CliExecutionError({
      code: 'OUTREACH_LEDGER_CORRUPTED',
      category: 'execution',
      reason: `Outreach ledger "${ledgerPath}" contains corrupted JSON (${err instanceof Error ? err.message : String(err)}). Backed up to "${backupPath}" without wiping history.`,
      hint: `Inspect and repair "${backupPath}" or restore a valid JSON ledger at "${ledgerPath}".`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      data: { ledger_path: ledgerPath, backup_path: backupPath },
    })
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const backupPath = backupCorruptFile(ledgerPath)
    throw new CliExecutionError({
      code: 'OUTREACH_LEDGER_CORRUPTED',
      category: 'execution',
      reason: `Outreach ledger "${ledgerPath}" has invalid root structure (expected JSON object). Backed up to "${backupPath}" without wiping history.`,
      hint: `Inspect and repair "${backupPath}" before retrying.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      data: { ledger_path: ledgerPath, backup_path: backupPath },
    })
  }

  const obj = parsed as Partial<OutreachLedger>
  if (
    (obj.entries !== undefined && !Array.isArray(obj.entries)) ||
    (obj.campaign_sends !== undefined && !Array.isArray(obj.campaign_sends))
  ) {
    const backupPath = backupCorruptFile(ledgerPath)
    throw new CliExecutionError({
      code: 'OUTREACH_LEDGER_CORRUPTED',
      category: 'execution',
      reason: `Outreach ledger "${ledgerPath}" has invalid entries/campaign_sends fields. Backed up to "${backupPath}" without wiping history.`,
      hint: `Inspect and repair "${backupPath}" before retrying.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      data: { ledger_path: ledgerPath, backup_path: backupPath },
    })
  }

  return {
    version: 1,
    entries: Array.isArray(obj.entries) ? obj.entries : [],
    campaign_sends: Array.isArray(obj.campaign_sends) ? obj.campaign_sends : [],
  }
}

export function writeOutreachLedger(ledgerPath: string, ledger: OutreachLedger): void {
  writeFileAtomicSecure(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 0o600)
}

export function readGlobalDailyCapStore(storePath = resolveGlobalDailyCapPath()): GlobalDailyCapStore {
  if (!existsSync(storePath)) {
    return { version: 1, counts: {} }
  }
  const raw = readFileSync(storePath, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const backupPath = backupCorruptFile(storePath)
    throw new CliExecutionError({
      code: 'OUTREACH_CAP_STORE_CORRUPTED',
      category: 'execution',
      reason: `Global daily cap file "${storePath}" contains corrupted JSON (${err instanceof Error ? err.message : String(err)}). Backed up to "${backupPath}".`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      data: { store_path: storePath, backup_path: backupPath },
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const backupPath = backupCorruptFile(storePath)
    throw new CliExecutionError({
      code: 'OUTREACH_CAP_STORE_CORRUPTED',
      category: 'execution',
      reason: `Global daily cap file "${storePath}" has invalid root structure. Backed up to "${backupPath}".`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      data: { store_path: storePath, backup_path: backupPath },
    })
  }
  const rec = parsed as Partial<GlobalDailyCapStore>
  return {
    version: 1,
    ...(typeof rec.last_gmail_account === 'string' && rec.last_gmail_account
      ? { last_gmail_account: rec.last_gmail_account }
      : {}),
    counts:
      rec.counts && typeof rec.counts === 'object' && !Array.isArray(rec.counts)
        ? (rec.counts as Record<string, Record<string, number>>)
        : {},
  }
}

export function getGlobalAccountDailyCount(
  accountKey: string,
  todayKey: string,
  storePath = resolveGlobalDailyCapPath(),
): number {
  if (!shouldUseGlobalDailyCap()) return 0
  const store = readGlobalDailyCapStore(storePath)
  const dayCounts = store.counts[todayKey]
  if (!dayCounts || typeof dayCounts !== 'object') return 0
  const val = dayCounts[accountKey.toLowerCase()]
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : 0
}

export function getGlobalLastGmailAccount(storePath = resolveGlobalDailyCapPath()): string | undefined {
  if (!shouldUseGlobalDailyCap()) return undefined
  const store = readGlobalDailyCapStore(storePath)
  return store.last_gmail_account
}

export async function recordGlobalAccountSend(
  accountKey: string,
  todayKey: string,
  opts?: { gmailAccount?: string; storePath?: string },
): Promise<number> {
  if (!shouldUseGlobalDailyCap()) return 0
  const storePath = opts?.storePath ?? resolveGlobalDailyCapPath()
  return withFileLock(storePath, () => {
    const store = readGlobalDailyCapStore(storePath)
    const normalizedKey = accountKey.toLowerCase()
    const dayBucket = { ...(store.counts[todayKey] ?? {}) }
    const nextCount = (Number(dayBucket[normalizedKey] ?? 0) || 0) + 1
    dayBucket[normalizedKey] = nextCount
    store.counts[todayKey] = dayBucket
    if (opts?.gmailAccount) {
      store.last_gmail_account = opts.gmailAccount.toLowerCase()
    }
    // Prune days older than 14 days to keep the global cap file small
    const keptDays = Object.keys(store.counts).sort().slice(-14)
    const pruned: Record<string, Record<string, number>> = {}
    for (const day of keptDays) {
      pruned[day] = store.counts[day]!
    }
    store.counts = pruned
    writeFileAtomicSecure(storePath, `${JSON.stringify(store, null, 2)}\n`, 0o600)
    return nextCount
  })
}

export function countOutreachEntriesToday(ledger: OutreachLedger, todayKey: string): number {
  let count = 0
  for (const e of ledger.entries) {
    if (utcDayKey(e.sent_at) === todayKey) count += 1
    if (e.last_followup_at && utcDayKey(e.last_followup_at) === todayKey) count += 1
  }
  return count
}

export function countCampaignEntriesToday(
  ledger: OutreachLedger,
  todayKey: string,
  provider: 'gmail' | 'resend',
): number {
  let count = 0
  for (const c of ledger.campaign_sends) {
    if (c.provider === provider && utcDayKey(c.sent_at) === todayKey) count += 1
  }
  return count
}

export function countOutreachSendsToday(ledger: OutreachLedger, todayKey: string): number {
  return (
    countOutreachEntriesToday(ledger, todayKey) +
    countCampaignEntriesToday(ledger, todayKey, 'gmail')
  )
}

export function countCampaignSendsToday(
  ledger: OutreachLedger,
  todayKey: string,
  provider: 'gmail' | 'resend',
): number {
  if (provider === 'gmail') {
    return (
      countCampaignEntriesToday(ledger, todayKey, 'gmail') +
      countOutreachEntriesToday(ledger, todayKey)
    )
  }
  return countCampaignEntriesToday(ledger, todayKey, provider)
}

/**
 * Extract the bare lowercased email address from an RFC 5322 address header such as
 * `"Editor, Team" <editor@example.com>` or `editor@example.com`.
 * Returns `''` if no valid email address is found.
 */
export function extractBareEmailAddress(headerValue: string): string {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return ''
  const trimmed = headerValue.trim()
  const angleMatch = /<([^<>\s@]+@[^<>\s@]+)>/.exec(trimmed)
  if (angleMatch?.[1]) {
    return angleMatch[1].trim().toLowerCase()
  }
  // Remove optional RFC 5322 comments like `(Display Name)`
  const withoutComments = trimmed.replace(/\([^)]*\)/g, ' ').trim()
  const plainMatch = /([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63})/.exec(
    withoutComments,
  )
  return plainMatch?.[1] ? plainMatch[1].trim().toLowerCase() : ''
}

const BOUNCE_SENDER_RE = /^(?:mailer-daemon|postmaster)@/i
const BOUNCE_SYSTEM_SENDER_RE = /^(?:mailer-daemon|postmaster|noreply|no-reply|bounce|bounces|mail-daemon)@/i
const BOUNCE_SUBJECT_RE =
  /\b(?:delivery status notification|undeliverable|mail delivery (?:failed|subsystem)|returned mail|delivery failure|address not found)\b/i
const AUTO_SUBMITTED_RE = /^auto-(?:replied|generated|notified)\b/i
const AUTO_PRECEDENCE_RE = /^(?:bulk|auto[_-]?reply|junk|list)\b/i
const OOO_SUBJECT_RE =
  /\b(?:out of (?:the )?office|automatic reply|auto-?reply|auto-?response|away from (?:the )?office|on vacation|ooo)\b/i

export interface ThreadClassificationResult {
  outcome: 'replied' | 'bounced' | 'auto_reply' | 'none'
  eventDate?: string
  matchedMessageId?: string
}

/**
 * Classify a Gmail thread against an outreach ledger entry:
 * - Hard bounces (`mailer-daemon`/`postmaster`/`Return-Path: <>`) -> `'bounced'`
 * - Auto-replies (`Auto-Submitted: auto-replied`, `Precedence: bulk|auto_reply`, OOO subjects) -> `'auto_reply'`
 * - Real replies from recipient (exact parsed address match, or non-SENT inbound message) -> `'replied'`
 * Human replies take precedence over earlier OOO auto-replies; bounces take precedence over auto-replies.
 */
export function classifyThreadMessages(
  entry: Pick<OutreachLedgerEntry, 'to' | 'message_id'>,
  thread: GmailThreadDetail,
  opts?: { ownEmail?: string },
): ThreadClassificationResult {
  const recipientEmail = extractBareEmailAddress(entry.to)
  const ownEmail = opts?.ownEmail ? extractBareEmailAddress(opts.ownEmail) : ''

  let replyMatch: { date: string; id: string } | undefined
  let bounceMatch: { date: string; id: string } | undefined
  let autoReplyMatch: { date: string; id: string } | undefined

  for (const msg of thread.messages) {
    if (entry.message_id && msg.id === entry.message_id) continue

    const fromEmail = extractBareEmailAddress(msg.from)
    const isSentByUs =
      (msg.labels.includes('SENT') && !msg.labels.includes('INBOX')) ||
      (Boolean(ownEmail) && fromEmail === ownEmail)

    const returnPath = (msg.return_path ?? '').trim()
    const autoSubmitted = (msg.auto_submitted ?? '').trim()
    const precedence = (msg.precedence ?? '').trim()
    const subject = (msg.subject ?? '').trim()

    // 1. Hard bounce detection (even if Gmail does not add INBOX label)
    const isHardBounce =
      BOUNCE_SENDER_RE.test(fromEmail) ||
      returnPath === '<>' ||
      (BOUNCE_SUBJECT_RE.test(subject) && BOUNCE_SYSTEM_SENDER_RE.test(fromEmail))

    if (isHardBounce) {
      if (!bounceMatch) {
        bounceMatch = { date: msg.date || '', id: msg.id }
      }
      continue
    }

    if (isSentByUs) continue

    // 2. Auto-reply / OOO detection
    const isAutoReply =
      (Boolean(autoSubmitted) &&
        autoSubmitted.toLowerCase() !== 'no' &&
        AUTO_SUBMITTED_RE.test(autoSubmitted)) ||
      (Boolean(precedence) && AUTO_PRECEDENCE_RE.test(precedence)) ||
      OOO_SUBJECT_RE.test(subject)

    if (isAutoReply) {
      if (!autoReplyMatch) {
        autoReplyMatch = { date: msg.date || '', id: msg.id }
      }
      continue
    }

    // 3. Genuine human reply: exact email match (works even if archived out of INBOX!)
    //    or inbound message in INBOX not sent by us.
    const isFromExactRecipient = Boolean(recipientEmail) && fromEmail === recipientEmail
    const isInboundHuman =
      msg.labels.includes('INBOX') &&
      !msg.labels.includes('SENT') &&
      (!ownEmail || fromEmail !== ownEmail)

    if (isFromExactRecipient || isInboundHuman) {
      replyMatch = { date: msg.date || '', id: msg.id }
    }
  }

  if (replyMatch) {
    return {
      outcome: 'replied',
      eventDate: replyMatch.date || undefined,
      matchedMessageId: replyMatch.id,
    }
  }
  if (bounceMatch) {
    return {
      outcome: 'bounced',
      eventDate: bounceMatch.date || undefined,
      matchedMessageId: bounceMatch.id,
    }
  }
  if (autoReplyMatch) {
    return {
      outcome: 'auto_reply',
      eventDate: autoReplyMatch.date || undefined,
      matchedMessageId: autoReplyMatch.id,
    }
  }
  return { outcome: 'none' }
}

export interface ConsoleOutreachSyncResult {
  ok: boolean
  synced: boolean
  offline_fallback: boolean
  entry?: Record<string, unknown>
  reason?: string
}

export interface ConsoleOutreachListResult {
  ok: boolean
  entries: OutreachLedgerEntry[]
  offline_fallback: boolean
  reason?: string
}

/**
 * Sync an outreach ledger entry to AISaaS Console D1 (`POST ${projBase}/outreach-entries`).
 * Gracefully falls back to local ledger when Console credentials are unconfigured or unreachable.
 */
export async function syncOutreachEntryToConsole(
  ctx: Pick<CommandContext, 'flags' | 'cwd'>,
  env: ConsoleTargetEnv,
  projectId: string,
  entry: OutreachLedgerEntry,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ConsoleOutreachSyncResult> {
  try {
    const targetEnv: 'sandbox' | 'production' = env === 'sandbox' ? 'sandbox' : 'production'
    const conn = resolveConsoleConnection({
      flags: ctx.flags,
      cwd: ctx.cwd,
      targetEnv,
      allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      allowMissing: true,
    })
    if (!conn.baseUrl || !conn.token) {
      return {
        ok: false,
        synced: false,
        offline_fallback: true,
        reason: 'console_not_configured',
      }
    }
    const data = await consoleFetchJson<Record<string, unknown>>(
      conn,
      projectApiPath(projectId, targetEnv, '/outreach-entries'),
      {
        method: 'POST',
        body: entry,
        timeoutMs: opts?.timeoutMs ?? 8_000,
        maxRetries: 0,
        fetchImpl: opts?.fetchImpl,
      },
    )
    return {
      ok: true,
      synced: true,
      offline_fallback: false,
      entry: data,
    }
  } catch (err) {
    return {
      ok: false,
      synced: false,
      offline_fallback: true,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * List outreach entries from AISaaS Console D1 (`GET ${projBase}/outreach-entries`).
 * Gracefully falls back to empty list (`offline_fallback: true`) when offline or Solo Local.
 */
export async function listOutreachEntriesFromConsole(
  ctx: Pick<CommandContext, 'flags' | 'cwd'>,
  env: ConsoleTargetEnv,
  projectId: string,
  opts?: {
    status?: OutreachEntryStatus
    campaign?: string
    fetchImpl?: typeof fetch
    timeoutMs?: number
  },
): Promise<ConsoleOutreachListResult> {
  try {
    const targetEnv: 'sandbox' | 'production' = env === 'sandbox' ? 'sandbox' : 'production'
    const conn = resolveConsoleConnection({
      flags: ctx.flags,
      cwd: ctx.cwd,
      targetEnv,
      allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      allowMissing: true,
    })
    if (!conn.baseUrl || !conn.token) {
      return {
        ok: false,
        entries: [],
        offline_fallback: true,
        reason: 'console_not_configured',
      }
    }
    const qs = new URLSearchParams()
    if (opts?.status) qs.set('status', opts.status)
    if (opts?.campaign) qs.set('campaign', opts.campaign)
    const suffix = qs.toString() ? `/outreach-entries?${qs.toString()}` : '/outreach-entries'
    const data = await consoleFetchJson<Record<string, unknown>>(
      conn,
      projectApiPath(projectId, targetEnv, suffix),
      {
        method: 'GET',
        timeoutMs: opts?.timeoutMs ?? 8_000,
        fetchImpl: opts?.fetchImpl,
      },
    )
    const rawEntries = Array.isArray(data?.entries)
      ? data.entries
      : Array.isArray(data?.items)
        ? data.items
        : []
    const entries = rawEntries.filter(
      (item): item is OutreachLedgerEntry =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    )
    return {
      ok: true,
      entries,
      offline_fallback: false,
    }
  } catch (err) {
    return {
      ok: false,
      entries: [],
      offline_fallback: true,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}
