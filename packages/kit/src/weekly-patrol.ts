import { AisaasError } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from './adapters.js'
import { base64UrlEncodeBytes, sha256HexAsync } from './_crypto.js'
import {
  generateUnsubscribeToken,
  isValidEmail,
  normalizeEmail,
  type EmailSender,
} from './email.js'

/**
 * `@aisaaskit/kit/weekly-patrol` — Weekly auto-rescan + diff email digest skeleton.
 *
 * Powers the Free manual scan -> Pro weekly auto-patrol conversion & retention loop.
 * Composes `@aisaaskit/kit/adapters`, `@aisaaskit/kit/email`, and `@aisaaskit/kit/jobs`
 * (`runManagedCron` compatible via `summary`). Zero Node runtime dependencies.
 */

export const DEFAULT_FREE_MANUAL_SCAN_LIMIT = 3

export type PatrolMonitorStatus = 'active' | 'paused' | 'unsubscribed'
export type PatrolDatabaseLike = D1DatabaseLike | SqlDatabaseAdapter
export type PatrolDiffSeverity = 'none' | 'info' | 'warning' | 'critical'
export type PatrolEntitlementAction = 'manual_scan' | 'enable_weekly_patrol'

export interface PatrolFinding {
  id: string
  title: string
  severity?: 'info' | 'warning' | 'critical'
  detail?: string
}

export interface PatrolSnapshot {
  capturedAt: string
  score: number
  verdict?: string
  metrics?: Record<string, number>
  findings: PatrolFinding[]
}

export interface PatrolMetricDelta {
  key: string
  before: number
  after: number
  delta: number
}

export interface PatrolDiffResult {
  isBaseline: boolean
  scoreBefore: number | null
  scoreAfter: number
  scoreDelta: number
  addedFindings: PatrolFinding[]
  resolvedFindings: PatrolFinding[]
  metricDeltas: PatrolMetricDelta[]
  hasChanges: boolean
  severity: PatrolDiffSeverity
  summary: string
}

export interface PatrolEntitlementInput {
  isPro: boolean
  freeManualScansUsed: number
  freeManualScanLimit?: number
  action: PatrolEntitlementAction
}

export interface PatrolEntitlementDecision {
  allowed: boolean
  upgradeRequired: boolean
  reason: string
  remainingFreeScans: number
  triggerSource: 'weekly_patrol_upgrade' | 'manual_scan_limit' | null
}

export interface PatrolMonitorRecord {
  id: string
  userId: string
  email: string
  targetUrl: string
  toolId: string
  status: PatrolMonitorStatus
  isPro: boolean
  unsubscribeToken: string
  lastSnapshot: PatrolSnapshot | null
  lastDigestHash: string | null
  lastRunAt: string | null
  createdAt: string
  updatedAt: string
}

export interface UpsertPatrolMonitorInput {
  id?: string
  userId: string
  email: string
  targetUrl: string
  toolId: string
  status?: PatrolMonitorStatus
  isPro?: boolean
  lastSnapshot?: PatrolSnapshot | null
  now?: Date | string
}

export interface RecordPatrolRunInput {
  monitorId: string
  periodKey: string
  scoreBefore: number | null
  scoreAfter: number
  hasChanges: boolean
  severity: PatrolDiffSeverity
  emailSent: boolean
  digestHash: string
  summary: string
  now?: Date | string
}

export interface WeeklyPatrolStore {
  upsertMonitor(input: UpsertPatrolMonitorInput): Promise<PatrolMonitorRecord>
  listActiveMonitors(options?: { onlyPro?: boolean; limit?: number }): Promise<PatrolMonitorRecord[]>
  hasRunForPeriod(monitorId: string, periodKey: string): Promise<boolean>
  recordRunIfNew(input: RecordPatrolRunInput): Promise<{ inserted: boolean; runId: string }>
  markRunEmailSent(runId: string): Promise<void>
  updateMonitorAfterRun(
    monitorId: string,
    patch: { snapshot: PatrolSnapshot; digestHash: string; ranAt: string },
  ): Promise<void>
  unsubscribeByToken(
    token: string,
    now?: Date | string,
  ): Promise<{ unsubscribed: boolean; monitorId: string | null }>
}

export interface WeeklyPatrolDigestEmailInput {
  appName: string
  targetUrl: string
  reportUrl: string
  unsubscribeUrl: string
  periodKey: string
  diff: PatrolDiffResult
  recipientName?: string
  postalAddress?: string
  ctaLabel?: string
  campaign?: string
}

export interface WeeklyPatrolDigestEmailOutput {
  subject: string
  html: string
  text: string
  trackedUrl: string
}

export type WeeklyPatrolBatchItemStatus =
  | 'sent'
  | 'skipped_unchanged'
  | 'skipped_duplicate'
  | 'failed'

export interface WeeklyPatrolBatchItemResult {
  monitorId: string
  email: string
  targetUrl: string
  status: WeeklyPatrolBatchItemStatus
  hasChanges: boolean
  severity: PatrolDiffSeverity
  scoreBefore: number | null
  scoreAfter: number | null
  messageId?: string | null
  error?: string
}

export interface RunWeeklyPatrolBatchOptions {
  db: PatrolDatabaseLike
  sender: EmailSender
  appName: string
  baseUrl: string
  scanTarget: (monitor: PatrolMonitorRecord) => Promise<PatrolSnapshot>
  buildReportUrl?: (monitor: PatrolMonitorRecord, periodKey: string) => string
  buildUnsubscribeUrl?: (monitor: PatrolMonitorRecord) => string
  postalAddress?: string
  periodKey?: string
  sendWhenUnchanged?: boolean
  limit?: number
  now?: () => Date
}

export interface RunWeeklyPatrolBatchResult {
  periodKey: string
  scannedCount: number
  changedCount: number
  emailsSent: number
  skippedUnchanged: number
  skippedDuplicate: number
  failedCount: number
  items: WeeklyPatrolBatchItemResult[]
  summary: string
}

interface RawPatrolMonitorRow {
  id: string
  user_id: string
  email: string
  target_url: string
  tool_id: string
  status: PatrolMonitorStatus
  is_pro: number | boolean
  unsubscribe_token: string
  last_snapshot_json: string | null
  last_digest_hash: string | null
  last_run_at: string | null
  created_at: string
  updated_at: string
}

/**
 * Builds idempotent DDL statements for `patrol_monitors` and `patrol_runs`
 * (with `UNIQUE(monitor_id, period_key)` weekly idempotency).
 */
export function buildWeeklyPatrolSchemaStatements(
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const pkType = dialect === 'mysql' ? 'VARCHAR(128)' : 'TEXT'
  const shortType = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT'
  const hashType = dialect === 'mysql' ? 'VARCHAR(128)' : 'TEXT'
  return [
    `CREATE TABLE IF NOT EXISTS patrol_monitors (
  id ${pkType} PRIMARY KEY,
  user_id ${pkType} NOT NULL,
  email TEXT NOT NULL,
  target_url TEXT NOT NULL,
  tool_id ${shortType} NOT NULL,
  status ${shortType} NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'unsubscribed')),
  is_pro INTEGER NOT NULL DEFAULT 0,
  unsubscribe_token ${hashType} NOT NULL UNIQUE,
  last_snapshot_json TEXT,
  last_digest_hash ${hashType},
  last_run_at ${shortType},
  created_at ${shortType} NOT NULL,
  updated_at ${shortType} NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS patrol_runs (
  id ${pkType} PRIMARY KEY,
  monitor_id ${pkType} NOT NULL,
  period_key ${shortType} NOT NULL,
  score_before INTEGER,
  score_after INTEGER NOT NULL,
  has_changes INTEGER NOT NULL DEFAULT 0,
  severity ${shortType} NOT NULL DEFAULT 'none',
  email_sent INTEGER NOT NULL DEFAULT 0,
  digest_hash ${hashType},
  summary TEXT,
  created_at ${shortType} NOT NULL,
  UNIQUE(monitor_id, period_key),
  FOREIGN KEY (monitor_id) REFERENCES patrol_monitors(id) ON DELETE CASCADE
)`,
    `CREATE INDEX IF NOT EXISTS idx_patrol_monitors_active_pro ON patrol_monitors(status, is_pro, updated_at)`,
    `CREATE INDEX IF NOT EXISTS idx_patrol_runs_monitor_created ON patrol_runs(monitor_id, created_at)`,
  ]
}

export const WEEKLY_PATROL_SCHEMA_SQL: string = buildWeeklyPatrolSchemaStatements('sqlite')
  .map((stmt) => `${stmt};`)
  .join('\n\n')

/**
 * Evaluates free manual scan quota vs. Pro weekly auto-patrol entitlement.
 */
export function evaluatePatrolEntitlement(
  input: PatrolEntitlementInput,
): PatrolEntitlementDecision {
  const limit = Math.max(
    0,
    Math.floor(input.freeManualScanLimit ?? DEFAULT_FREE_MANUAL_SCAN_LIMIT),
  )
  const used = Math.max(0, Math.floor(input.freeManualScansUsed))
  const remainingFreeScans = Math.max(0, limit - used)

  if (input.isPro) {
    return {
      allowed: true,
      upgradeRequired: false,
      reason: 'pro_entitled',
      remainingFreeScans,
      triggerSource: null,
    }
  }

  if (input.action === 'enable_weekly_patrol') {
    return {
      allowed: false,
      upgradeRequired: true,
      reason: 'Weekly auto-patrol requires a Pro subscription.',
      remainingFreeScans,
      triggerSource: 'weekly_patrol_upgrade',
    }
  }

  if (used < limit) {
    return {
      allowed: true,
      upgradeRequired: false,
      reason: 'within_free_manual_limit',
      remainingFreeScans,
      triggerSource: null,
    }
  }

  return {
    allowed: false,
    upgradeRequired: true,
    reason: `Free manual scan limit (${limit}) reached. Upgrade to Pro for unlimited scans and weekly auto-patrol.`,
    remainingFreeScans: 0,
    triggerSource: 'manual_scan_limit',
  }
}

/**
 * Computes score delta, newly added/resolved findings, metric deltas, severity,
 * and a concise summary between two patrol snapshots.
 */
export function diffPatrolSnapshot(
  previous: PatrolSnapshot | null | undefined,
  current: PatrolSnapshot,
): PatrolDiffResult {
  if (!previous) {
    const addedFindings = [...current.findings]
    const severity: PatrolDiffSeverity = addedFindings.some((f) => f.severity === 'critical')
      ? 'critical'
      : addedFindings.some((f) => f.severity === 'warning')
        ? 'warning'
        : 'info'
    return {
      isBaseline: true,
      scoreBefore: null,
      scoreAfter: current.score,
      scoreDelta: 0,
      addedFindings,
      resolvedFindings: [],
      metricDeltas: [],
      hasChanges: true,
      severity,
      summary: `Baseline captured at ${current.score}/100 with ${addedFindings.length} finding(s).`,
    }
  }

  const scoreDelta = current.score - previous.score
  const prevById = new Map(previous.findings.map((f) => [f.id, f]))
  const currById = new Map(current.findings.map((f) => [f.id, f]))

  const addedFindings = current.findings.filter((f) => !prevById.has(f.id))
  const resolvedFindings = previous.findings.filter((f) => !currById.has(f.id))

  const prevMetrics = previous.metrics ?? {}
  const currMetrics = current.metrics ?? {}
  const metricKeys = Array.from(
    new Set([...Object.keys(prevMetrics), ...Object.keys(currMetrics)]),
  ).sort()

  const metricDeltas: PatrolMetricDelta[] = []
  for (const key of metricKeys) {
    const before = Number(prevMetrics[key] ?? 0)
    const after = Number(currMetrics[key] ?? 0)
    if (Number.isFinite(before) && Number.isFinite(after) && before !== after) {
      metricDeltas.push({ key, before, after, delta: after - before })
    }
  }

  const hasChanges =
    scoreDelta !== 0 ||
    addedFindings.length > 0 ||
    resolvedFindings.length > 0 ||
    metricDeltas.length > 0

  let severity: PatrolDiffSeverity = 'none'
  if (hasChanges) {
    if (addedFindings.some((f) => f.severity === 'critical') || scoreDelta <= -15) {
      severity = 'critical'
    } else if (
      addedFindings.some((f) => f.severity === 'warning') ||
      scoreDelta < 0 ||
      addedFindings.length > 0
    ) {
      severity = 'warning'
    } else {
      severity = 'info'
    }
  }

  let summary: string
  if (!hasChanges) {
    summary = `No changes detected (score steady at ${current.score}/100).`
  } else {
    const parts: string[] = []
    if (scoreDelta !== 0) {
      const sign = scoreDelta > 0 ? '+' : ''
      parts.push(`Score ${previous.score} -> ${current.score} (${sign}${scoreDelta})`)
    } else {
      parts.push(`Score steady at ${current.score}/100`)
    }
    if (addedFindings.length > 0) {
      parts.push(`${addedFindings.length} new issue(s)`)
    }
    if (resolvedFindings.length > 0) {
      parts.push(`${resolvedFindings.length} resolved`)
    }
    if (addedFindings.length === 0 && resolvedFindings.length === 0 && metricDeltas.length > 0) {
      parts.push(`${metricDeltas.length} metric change(s)`)
    }
    summary = `${parts.join('; ')}.`
  }

  return {
    isBaseline: false,
    scoreBefore: previous.score,
    scoreAfter: current.score,
    scoreDelta,
    addedFindings,
    resolvedFindings,
    metricDeltas,
    hasChanges,
    severity,
    summary,
  }
}

/**
 * Returns the ISO-8601 UTC week identifier (e.g. `'2026-W53'`).
 */
export function getIsoWeekPeriodKey(date: Date | string = new Date()): string {
  const raw = date instanceof Date ? date : new Date(date)
  if (!Number.isFinite(raw.getTime())) {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid date provided to getIsoWeekPeriodKey.')
  }
  const d = new Date(Date.UTC(raw.getUTCFullYear(), raw.getUTCMonth(), raw.getUTCDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&#39;'
      default:
        return ch
    }
  })
}

function assertHttpUrl(raw: string, field: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', `Invalid ${field}: "${raw}" is not a valid URL.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AisaasError('VALIDATION_ERROR', `Invalid ${field}: must use http:// or https://.`)
  }
  return parsed
}

/**
 * Builds an HTML + plain-text weekly patrol diff digest email with UTM tracking,
 * RFC 8058 unsubscribe link, and optional CAN-SPAM postal address.
 */
export function buildWeeklyPatrolDigestEmail(
  input: WeeklyPatrolDigestEmailInput,
): WeeklyPatrolDigestEmailOutput {
  const appName = input.appName.trim()
  if (!appName) {
    throw new AisaasError('VALIDATION_ERROR', 'buildWeeklyPatrolDigestEmail: appName is required.')
  }
  const reportUrl = assertHttpUrl(input.reportUrl, 'reportUrl')
  const unsubscribeUrl = assertHttpUrl(input.unsubscribeUrl, 'unsubscribeUrl').toString()
  const campaign = input.campaign?.trim() || `weekly_patrol_${input.periodKey}`

  reportUrl.searchParams.set('utm_source', 'email')
  reportUrl.searchParams.set('utm_medium', 'weekly_patrol')
  reportUrl.searchParams.set('utm_campaign', campaign)
  const trackedUrl = reportUrl.toString()

  const { diff } = input
  const deltaStr =
    diff.scoreDelta > 0 ? `+${diff.scoreDelta}` : diff.scoreDelta < 0 ? `${diff.scoreDelta}` : '0'
  const scoreHeadline =
    diff.scoreBefore !== null
      ? `${diff.scoreBefore} → ${diff.scoreAfter}/100 (${deltaStr})`
      : `${diff.scoreAfter}/100 (Baseline)`

  const subjectPrefix =
    diff.severity === 'critical'
      ? '[Alert] '
      : diff.severity === 'warning'
        ? '[Change] '
        : ''
  const subject = `${subjectPrefix}${appName} Weekly Patrol (${input.periodKey}): ${scoreHeadline}`

  const greeting = input.recipientName?.trim() ? `Hi ${input.recipientName.trim()},` : 'Hi there,'
  const ctaLabel = input.ctaLabel?.trim() || 'View Full Report'
  const postalAddress = input.postalAddress?.trim() || ''

  const addedHtml =
    diff.addedFindings.length > 0
      ? `<h2 style="margin:18px 0 8px;font-size:14px;color:#0f172a;">New Findings (${diff.addedFindings.length})</h2>
<ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.6;color:#334155;">
${diff.addedFindings.map((f) => `  <li><strong>[${escapeHtml((f.severity ?? 'info').toUpperCase())}]</strong> ${escapeHtml(f.title)}</li>`).join('\n')}
</ul>`
      : ''

  const resolvedHtml =
    diff.resolvedFindings.length > 0
      ? `<h2 style="margin:18px 0 8px;font-size:14px;color:#0f172a;">Resolved (${diff.resolvedFindings.length})</h2>
<ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.6;color:#334155;">
${diff.resolvedFindings.map((f) => `  <li>${escapeHtml(f.title)}</li>`).join('\n')}
</ul>`
      : ''

  const metricsHtml =
    diff.metricDeltas.length > 0
      ? `<h2 style="margin:18px 0 8px;font-size:14px;color:#0f172a;">Metric Changes</h2>
<ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.6;color:#334155;">
${diff.metricDeltas.map((m) => `  <li>${escapeHtml(m.key)}: ${m.before} &rarr; ${m.after} (${m.delta > 0 ? `+${m.delta}` : m.delta})</li>`).join('\n')}
</ul>`
      : ''

  const safePostalHtml = postalAddress
    ? `<br /><span style="color:#94a3b8;">${escapeHtml(postalAddress)}</span>`
    : ''

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;">
    <tr>
      <td style="padding:28px 28px 20px;">
        <p style="margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#64748b;">${escapeHtml(appName)} · Weekly Patrol (${escapeHtml(input.periodKey)})</p>
        <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:#0f172a;">Score: ${escapeHtml(scoreHeadline)}</h1>
        <p style="margin:0 0 12px;font-size:14px;color:#475569;">Target: <code>${escapeHtml(input.targetUrl)}</code></p>
        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(greeting)}</p>
        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(diff.summary)}</p>
        ${addedHtml}
        ${resolvedHtml}
        ${metricsHtml}
        <p style="margin:24px 0 16px;">
          <a href="${escapeHtml(trackedUrl)}" style="display:inline-block;padding:12px 20px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:8px;font-size:15px;font-weight:600;">${escapeHtml(ctaLabel)}</a>
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 28px 24px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#64748b;">
        You received this weekly patrol digest for ${escapeHtml(input.targetUrl)} from ${escapeHtml(appName)}.
        <a href="${escapeHtml(unsubscribeUrl)}" style="color:#475569;text-decoration:underline;">Unsubscribe</a>${safePostalHtml}
      </td>
    </tr>
  </table>
</body>
</html>`

  const textLines = [
    greeting,
    '',
    `${appName} Weekly Patrol (${input.periodKey}) for ${input.targetUrl}`,
    `Score: ${scoreHeadline}`,
    diff.summary,
    ...(diff.addedFindings.length > 0
      ? [
          '',
          'New Findings:',
          ...diff.addedFindings.map((f) => `- [${(f.severity ?? 'info').toUpperCase()}] ${f.title}`),
        ]
      : []),
    ...(diff.resolvedFindings.length > 0
      ? ['', 'Resolved:', ...diff.resolvedFindings.map((f) => `- ${f.title}`)]
      : []),
    '',
    `${ctaLabel}: ${trackedUrl}`,
    '',
    '---',
    `Unsubscribe: ${unsubscribeUrl}`,
    ...(postalAddress ? [postalAddress] : []),
  ]

  return {
    subject,
    html,
    text: textLines.join('\n'),
    trackedUrl,
  }
}

function isD1DatabaseLike(db: PatrolDatabaseLike): db is D1DatabaseLike {
  return 'prepare' in db && typeof db.prepare === 'function'
}

function resolveSqlAdapter(db: PatrolDatabaseLike): SqlDatabaseAdapter {
  return isD1DatabaseLike(db) ? createCloudflareD1Adapter(db) : db
}

function resolveNowIso(now?: Date | string): string {
  if (!now) return new Date().toISOString()
  if (now instanceof Date) return now.toISOString()
  const ms = Date.parse(now)
  if (!Number.isFinite(ms)) {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid timestamp provided.')
  }
  return new Date(ms).toISOString()
}

function generatePrefixedId(prefix: string): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return `${prefix}_${base64UrlEncodeBytes(bytes)}`
}

function safeParseSnapshot(raw: string | null | undefined): PatrolSnapshot | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<PatrolSnapshot>
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.score === 'number' &&
      Array.isArray(parsed.findings)
    ) {
      return {
        capturedAt: typeof parsed.capturedAt === 'string' ? parsed.capturedAt : '',
        score: parsed.score,
        verdict: typeof parsed.verdict === 'string' ? parsed.verdict : undefined,
        metrics:
          parsed.metrics && typeof parsed.metrics === 'object' && !Array.isArray(parsed.metrics)
            ? (parsed.metrics as Record<string, number>)
            : undefined,
        findings: parsed.findings as PatrolFinding[],
      }
    }
  } catch {
    // ignore malformed snapshot JSON
  }
  return null
}

function mapMonitorRow(row: RawPatrolMonitorRow): PatrolMonitorRecord {
  return {
    id: row.id,
    userId: row.user_id,
    email: row.email,
    targetUrl: row.target_url,
    toolId: row.tool_id,
    status: row.status,
    isPro: row.is_pro === 1 || row.is_pro === true,
    unsubscribeToken: row.unsubscribe_token,
    lastSnapshot: safeParseSnapshot(row.last_snapshot_json),
    lastDigestHash: row.last_digest_hash ?? null,
    lastRunAt: row.last_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Creates a SQL/D1-backed store for managing weekly patrol monitors and
 * weekly idempotent run records.
 */
export function createWeeklyPatrolStore(db: PatrolDatabaseLike): WeeklyPatrolStore {
  const adapter = resolveSqlAdapter(db)
  const dialect: SqlDialect = adapter.dialect ?? 'sqlite'

  return {
    async upsertMonitor(input: UpsertPatrolMonitorInput): Promise<PatrolMonitorRecord> {
      if (!isValidEmail(input.email)) {
        throw new AisaasError('VALIDATION_ERROR', 'Valid monitor email is required.')
      }
      const normalizedEmail = normalizeEmail(input.email)
      const targetUrl = assertHttpUrl(input.targetUrl, 'targetUrl').toString()
      const userId = input.userId.trim()
      const toolId = input.toolId.trim()
      if (!userId || !toolId) {
        throw new AisaasError('VALIDATION_ERROR', 'userId and toolId are required.')
      }

      const nowIso = resolveNowIso(input.now)
      const status: PatrolMonitorStatus = input.status ?? 'active'
      const isProInt = input.isPro ? 1 : 0
      const snapshotJson =
        input.lastSnapshot !== undefined
          ? input.lastSnapshot
            ? JSON.stringify(input.lastSnapshot)
            : null
          : undefined

      if (input.id) {
        const existing = await adapter.first<RawPatrolMonitorRow>(
          `SELECT * FROM patrol_monitors WHERE id = ?`,
          [input.id],
        )
        if (existing) {
          const nextSnapshotJson =
            snapshotJson !== undefined ? snapshotJson : existing.last_snapshot_json
          await adapter.run(
            `UPDATE patrol_monitors
             SET email = ?, target_url = ?, tool_id = ?, status = ?, is_pro = ?,
                 last_snapshot_json = ?, updated_at = ?
             WHERE id = ?`,
            [normalizedEmail, targetUrl, toolId, status, isProInt, nextSnapshotJson, nowIso, input.id],
          )
          return mapMonitorRow({
            ...existing,
            email: normalizedEmail,
            target_url: targetUrl,
            tool_id: toolId,
            status,
            is_pro: isProInt,
            last_snapshot_json: nextSnapshotJson,
            updated_at: nowIso,
          })
        }
      }

      const id = input.id?.trim() || generatePrefixedId('ptm')
      const unsubscribeToken = generateUnsubscribeToken(24)
      const initialSnapshotJson = snapshotJson ?? null

      await adapter.run(
        `INSERT INTO patrol_monitors (
          id, user_id, email, target_url, tool_id, status, is_pro,
          unsubscribe_token, last_snapshot_json, last_digest_hash, last_run_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        [
          id,
          userId,
          normalizedEmail,
          targetUrl,
          toolId,
          status,
          isProInt,
          unsubscribeToken,
          initialSnapshotJson,
          nowIso,
          nowIso,
        ],
      )

      return {
        id,
        userId,
        email: normalizedEmail,
        targetUrl,
        toolId,
        status,
        isPro: Boolean(input.isPro),
        unsubscribeToken,
        lastSnapshot: input.lastSnapshot ?? null,
        lastDigestHash: null,
        lastRunAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
    },

    async listActiveMonitors(
      options: { onlyPro?: boolean; limit?: number } = {},
    ): Promise<PatrolMonitorRecord[]> {
      const onlyPro = options.onlyPro !== false
      const limit =
        typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
          ? Math.floor(options.limit)
          : 200
      const sql = onlyPro
        ? `SELECT * FROM patrol_monitors WHERE status = 'active' AND is_pro = 1 ORDER BY updated_at ASC LIMIT ?`
        : `SELECT * FROM patrol_monitors WHERE status = 'active' ORDER BY updated_at ASC LIMIT ?`
      const rows = await adapter.query<RawPatrolMonitorRow>(sql, [limit])
      return rows.map(mapMonitorRow)
    },

    async hasRunForPeriod(monitorId: string, periodKey: string): Promise<boolean> {
      const row = await adapter.first<{ id: string }>(
        `SELECT id FROM patrol_runs WHERE monitor_id = ? AND period_key = ?`,
        [monitorId, periodKey],
      )
      return row !== null
    },

    async recordRunIfNew(input: RecordPatrolRunInput): Promise<{ inserted: boolean; runId: string }> {
      const runId = generatePrefixedId('ptr')
      const nowIso = resolveNowIso(input.now)
      const insertSql =
        dialect === 'mysql'
          ? `INSERT IGNORE INTO patrol_runs (
              id, monitor_id, period_key, score_before, score_after,
              has_changes, severity, email_sent, digest_hash, summary, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          : `INSERT INTO patrol_runs (
              id, monitor_id, period_key, score_before, score_after,
              has_changes, severity, email_sent, digest_hash, summary, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (monitor_id, period_key) DO NOTHING`

      const res = await adapter.run(insertSql, [
        runId,
        input.monitorId,
        input.periodKey,
        input.scoreBefore,
        input.scoreAfter,
        input.hasChanges ? 1 : 0,
        input.severity,
        input.emailSent ? 1 : 0,
        input.digestHash,
        input.summary,
        nowIso,
      ])
      return { inserted: res.changes > 0, runId }
    },

    async markRunEmailSent(runId: string): Promise<void> {
      await adapter.run(`UPDATE patrol_runs SET email_sent = 1 WHERE id = ?`, [runId])
    },

    async updateMonitorAfterRun(
      monitorId: string,
      patch: { snapshot: PatrolSnapshot; digestHash: string; ranAt: string },
    ): Promise<void> {
      await adapter.run(
        `UPDATE patrol_monitors
         SET last_snapshot_json = ?, last_digest_hash = ?, last_run_at = ?, updated_at = ?
         WHERE id = ?`,
        [JSON.stringify(patch.snapshot), patch.digestHash, patch.ranAt, patch.ranAt, monitorId],
      )
    },

    async unsubscribeByToken(
      token: string,
      now?: Date | string,
    ): Promise<{ unsubscribed: boolean; monitorId: string | null }> {
      const trimmed = typeof token === 'string' ? token.trim() : ''
      if (!trimmed) return { unsubscribed: false, monitorId: null }

      const existing = await adapter.first<{ id: string; status: PatrolMonitorStatus }>(
        `SELECT id, status FROM patrol_monitors WHERE unsubscribe_token = ?`,
        [trimmed],
      )
      if (!existing) return { unsubscribed: false, monitorId: null }

      const nowIso = resolveNowIso(now)
      await adapter.run(
        `UPDATE patrol_monitors SET status = 'unsubscribed', updated_at = ? WHERE id = ?`,
        [nowIso, existing.id],
      )
      return { unsubscribed: true, monitorId: existing.id }
    },
  }
}

/**
 * Executes a weekly patrol batch across all active Pro monitors with per-week
 * idempotency (`periodKey`), snapshot diffing, unchanged-skip guard, and
 * RFC 8058 digest email delivery.
 */
export async function runWeeklyPatrolBatch(
  options: RunWeeklyPatrolBatchOptions,
): Promise<RunWeeklyPatrolBatchResult> {
  const nowFn = options.now ?? (() => new Date())
  const nowDate = nowFn()
  const nowIso = nowDate.toISOString()
  const periodKey = options.periodKey?.trim() || getIsoWeekPeriodKey(nowDate)
  const baseUrl = assertHttpUrl(options.baseUrl, 'baseUrl')
  const store = createWeeklyPatrolStore(options.db)

  const buildReportUrl =
    options.buildReportUrl ??
    ((monitor: PatrolMonitorRecord, pk: string) => {
      const u = new URL('/', baseUrl)
      u.searchParams.set('patrol_monitor', monitor.id)
      u.searchParams.set('period', pk)
      return u.toString()
    })

  const buildUnsubscribeUrl =
    options.buildUnsubscribeUrl ??
    ((monitor: PatrolMonitorRecord) => {
      const u = new URL('/api/patrol/unsubscribe', baseUrl)
      u.searchParams.set('token', monitor.unsubscribeToken)
      return u.toString()
    })

  const monitors = await store.listActiveMonitors({ onlyPro: true, limit: options.limit })

  let scannedCount = 0
  let changedCount = 0
  let emailsSent = 0
  let skippedUnchanged = 0
  let skippedDuplicate = 0
  let failedCount = 0
  const items: WeeklyPatrolBatchItemResult[] = []

  for (const monitor of monitors) {
    try {
      const alreadyRan = await store.hasRunForPeriod(monitor.id, periodKey)
      if (alreadyRan) {
        skippedDuplicate += 1
        items.push({
          monitorId: monitor.id,
          email: monitor.email,
          targetUrl: monitor.targetUrl,
          status: 'skipped_duplicate',
          hasChanges: false,
          severity: 'none',
          scoreBefore: monitor.lastSnapshot?.score ?? null,
          scoreAfter: monitor.lastSnapshot?.score ?? null,
        })
        continue
      }

      const currentSnapshot = await options.scanTarget(monitor)
      scannedCount += 1

      const diff = diffPatrolSnapshot(monitor.lastSnapshot, currentSnapshot)
      if (diff.hasChanges) {
        changedCount += 1
      }

      const digestHash = await sha256HexAsync(
        JSON.stringify({
          score: currentSnapshot.score,
          findings: currentSnapshot.findings,
          metrics: currentSnapshot.metrics ?? {},
        }),
      )

      const claim = await store.recordRunIfNew({
        monitorId: monitor.id,
        periodKey,
        scoreBefore: diff.scoreBefore,
        scoreAfter: diff.scoreAfter,
        hasChanges: diff.hasChanges,
        severity: diff.severity,
        emailSent: false,
        digestHash,
        summary: diff.summary,
        now: nowIso,
      })

      if (!claim.inserted) {
        skippedDuplicate += 1
        items.push({
          monitorId: monitor.id,
          email: monitor.email,
          targetUrl: monitor.targetUrl,
          status: 'skipped_duplicate',
          hasChanges: diff.hasChanges,
          severity: diff.severity,
          scoreBefore: diff.scoreBefore,
          scoreAfter: diff.scoreAfter,
        })
        continue
      }

      const shouldSend = diff.hasChanges || options.sendWhenUnchanged === true
      if (!shouldSend) {
        await store.updateMonitorAfterRun(monitor.id, {
          snapshot: currentSnapshot,
          digestHash,
          ranAt: nowIso,
        })
        skippedUnchanged += 1
        items.push({
          monitorId: monitor.id,
          email: monitor.email,
          targetUrl: monitor.targetUrl,
          status: 'skipped_unchanged',
          hasChanges: false,
          severity: 'none',
          scoreBefore: diff.scoreBefore,
          scoreAfter: diff.scoreAfter,
        })
        continue
      }

      const unsubscribeUrl = buildUnsubscribeUrl(monitor)
      const reportUrl = buildReportUrl(monitor, periodKey)
      const digest = buildWeeklyPatrolDigestEmail({
        appName: options.appName,
        targetUrl: monitor.targetUrl,
        reportUrl,
        unsubscribeUrl,
        periodKey,
        diff,
        postalAddress: options.postalAddress,
      })

      const sendRes = await options.sender.send({
        to: monitor.email,
        subject: digest.subject,
        html: digest.html,
        text: digest.text,
        unsubscribeUrl,
        idempotencyKey: `patrol:${monitor.id}:${periodKey}`,
        tags: {
          kind: 'weekly_patrol',
          period: periodKey,
          tool: monitor.toolId,
        },
      })

      if (!sendRes.ok) {
        failedCount += 1
        items.push({
          monitorId: monitor.id,
          email: monitor.email,
          targetUrl: monitor.targetUrl,
          status: 'failed',
          hasChanges: diff.hasChanges,
          severity: diff.severity,
          scoreBefore: diff.scoreBefore,
          scoreAfter: diff.scoreAfter,
          error: sendRes.error ?? 'Failed to send patrol digest email',
        })
        continue
      }

      await store.markRunEmailSent(claim.runId)
      await store.updateMonitorAfterRun(monitor.id, {
        snapshot: currentSnapshot,
        digestHash,
        ranAt: nowIso,
      })

      emailsSent += 1
      items.push({
        monitorId: monitor.id,
        email: monitor.email,
        targetUrl: monitor.targetUrl,
        status: 'sent',
        hasChanges: diff.hasChanges,
        severity: diff.severity,
        scoreBefore: diff.scoreBefore,
        scoreAfter: diff.scoreAfter,
        messageId: sendRes.messageId,
      })
    } catch (err) {
      failedCount += 1
      items.push({
        monitorId: monitor.id,
        email: monitor.email,
        targetUrl: monitor.targetUrl,
        status: 'failed',
        hasChanges: false,
        severity: 'none',
        scoreBefore: monitor.lastSnapshot?.score ?? null,
        scoreAfter: null,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const summary = `period=${periodKey} scanned=${scannedCount} changed=${changedCount} sent=${emailsSent} skipped_unchanged=${skippedUnchanged} skipped_duplicate=${skippedDuplicate} failed=${failedCount}`

  return {
    periodKey,
    scannedCount,
    changedCount,
    emailsSent,
    skippedUnchanged,
    skippedDuplicate,
    failedCount,
    items,
    summary,
  }
}
