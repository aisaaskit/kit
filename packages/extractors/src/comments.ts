import {
  ProviderError,
  cancelResponseQuietly,
  createTimedAbort,
  readJsonWithAbort,
  roundUsd,
  safeEmitEvent,
  safeEmitUsage,
  scrubSecrets,
  toNonNegativeInt,
} from './_internal.js'
import {
  generateOperationId,
  type CommentItem,
  type ExtractorTelemetry,
  type FetchLike,
  type ProviderAttempt,
  type VideoPlatform,
} from './types.js'
import { parseVideoUrl } from './video.js'

export interface CommentPageRequest {
  target: string
  videoId?: string
  platform?: VideoPlatform
  cursor?: string | number | null
  limit: number
  signal?: AbortSignal
  fetchImpl: FetchLike
  timeoutMs: number
}

export interface CommentPageResponse {
  comments: CommentItem[]
  nextCursor?: string | number | null
  hasMore: boolean
  total?: number
  httpStatus?: number
  costUsd?: number
}

export interface CommentProvider {
  name: string
  platforms?: VideoPlatform[]
  fetchPage: (req: CommentPageRequest) => Promise<CommentPageResponse>
}

export interface ScrapeCreatorsCommentProviderOptions {
  apiKey: string
  baseUrl?: string
  timeoutMs?: number
  costPerRequestUsd?: number
  name?: string
}

export interface TikHubCommentProviderOptions {
  apiKey: string
  baseUrl?: string
  timeoutMs?: number
  costPerRequestUsd?: number
  name?: string
}

export interface CommentExtractorOptions extends ExtractorTelemetry {
  providers: CommentProvider[]
  maxPages?: number
  maxComments?: number
  pageSize?: number
  minIntervalMs?: number
  filterSpam?: boolean | ((comment: CommentItem) => boolean)
  dedupe?: boolean
  timeoutMs?: number
  sleepImpl?: (ms: number) => Promise<void>
  fetchImpl?: FetchLike
}

export interface CommentExtractOptions {
  videoId?: string
  platform?: VideoPlatform
  maxPages?: number
  maxComments?: number
  signal?: AbortSignal
  operationId?: string
}

export interface CommentExtractionResult {
  ok: boolean
  comments: CommentItem[]
  pagesFetched: number
  hasMore: boolean
  total?: number
  provider: string
  operationId: string
  attempts: ProviderAttempt[]
  filteredCount: number
  dedupedCount: number
  latencyMs: number
  error?: string
}

export interface CommentExtractor {
  extract(target: string, options?: CommentExtractOptions): Promise<CommentExtractionResult>
}

const SPAM_PATTERNS: RegExp[] = [
  /\b(?:dm|message|text|whatsapp|telegram)\s+(?:me|us)\s+(?:for|on|at)\b/i,
  /\b(?:crypto|forex|binary\s+options|guaranteed\s+profit|make\s+\$\d+k?\s+(?:daily|weekly|a\s+day))\b/i,
  /\b(?:follow\s+for\s+follow|f4f|l4l|check\s+my\s+bio\s+for\s+free)\b/i,
  /(?:https?:\/\/\S+(?:\s+|$)){3,}/i,
  /(.)\1{9,}/u,
]

/**
 * Heuristic spam / noise classifier for social video comments.
 */
export function isLikelySpamComment(comment: CommentItem): boolean {
  const text = comment.text.trim()
  if (!text) return true
  if (SPAM_PATTERNS.some((re) => re.test(text))) return true
  // Pure @mention spam with 3+ mentions and no other words
  const withoutMentions = text.replace(/@[\w.]+/g, '').trim()
  const mentionCount = (text.match(/@[\w.]+/g) ?? []).length
  if (mentionCount >= 3 && withoutMentions.length === 0) return true
  return false
}

function normalizeTikTokRawComments(rawComments: unknown): CommentItem[] {
  if (!Array.isArray(rawComments)) return []
  const items: CommentItem[] = []
  for (const raw of rawComments) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const text = typeof r.text === 'string' ? r.text.trim().slice(0, 10_000) : ''
    if (!text) continue
    const id = String(r.cid ?? r.id ?? '').trim()
    const user = (r.user ?? {}) as Record<string, unknown>
    const authorHandle =
      typeof user.unique_id === 'string' && user.unique_id.trim()
        ? user.unique_id.trim()
        : undefined
    const authorName =
      typeof user.nickname === 'string' && user.nickname.trim()
        ? user.nickname.trim()
        : undefined
    const createTime = Number(r.create_time ?? r.createTime)
    const createdAt =
      Number.isFinite(createTime) && createTime > 0
        ? new Date(createTime * 1000).toISOString()
        : typeof r.createdAt === 'string' && r.createdAt
          ? r.createdAt
          : undefined
    items.push({
      id,
      text,
      ...(authorHandle ? { authorHandle } : {}),
      ...(authorName ? { authorName } : {}),
      likes: toNonNegativeInt(r.digg_count ?? r.likes) ?? 0,
      replies: toNonNegativeInt(r.reply_comment_total ?? r.replies) ?? 0,
      ...(createdAt ? { createdAt } : {}),
      ...(typeof r.comment_language === 'string' && r.comment_language
        ? { language: r.comment_language }
        : {}),
      ...(r.stick_position === 1 || r.is_pinned === true ? { pinned: true } : {}),
      ...(r.reply_id && String(r.reply_id) !== '0' ? { parentId: String(r.reply_id) } : {}),
      raw,
    })
  }
  return items
}

/**
 * Built-in ScrapeCreators TikTok comments provider (`/v1/tiktok/video/comments`).
 */
export function createScrapeCreatorsCommentProvider(
  options: ScrapeCreatorsCommentProviderOptions,
): CommentProvider {
  const name = options.name ?? 'scrapecreators_comments'
  const baseUrl = (options.baseUrl ?? 'https://api.scrapecreators.com').replace(/\/+$/, '')
  const costPerRequestUsd = options.costPerRequestUsd ?? 0.002

  return {
    name,
    platforms: ['tiktok'],
    async fetchPage(req): Promise<CommentPageResponse> {
      const apiKey = options.apiKey.trim()
      if (!apiKey) {
        throw new ProviderError('provider_not_configured', `${name} apiKey is required`)
      }
      const videoUrl = req.videoId
        ? `https://www.tiktok.com/@i/video/${encodeURIComponent(req.videoId)}`
        : req.target
      const query = new URLSearchParams({ url: videoUrl })
      if (req.cursor !== undefined && req.cursor !== null && String(req.cursor) !== '' && String(req.cursor) !== '0') {
        query.set('cursor', String(req.cursor))
      }
      const timed = createTimedAbort(options.timeoutMs ?? req.timeoutMs, req.signal)
      let response: Response
      let body: Record<string, unknown> | null
      try {
        response = await req.fetchImpl(`${baseUrl}/v1/tiktok/video/comments?${query.toString()}`, {
          method: 'GET',
          signal: timed.signal,
          headers: { 'x-api-key': apiKey, accept: 'application/json' },
        })

        if (!response.ok) {
          await cancelResponseQuietly(response)
          throw new ProviderError(`http_${response.status}`, `${name} returned HTTP ${response.status}`, {
            httpStatus: response.status,
            retryable: response.status === 429 || response.status >= 500,
          })
        }

        body = await readJsonWithAbort<Record<string, unknown>>(response, timed.signal)
      } catch (err) {
        if (err instanceof ProviderError) throw err
        throw new ProviderError(
          timed.isTimedOut() ? 'timeout' : 'network_error',
          scrubSecrets(err instanceof Error ? err.message : String(err), [apiKey]),
          { retryable: true },
        )
      } finally {
        timed.cleanup()
      }

      if (!body || typeof body !== 'object' || body.success === false) {
        throw new ProviderError('invalid_response', `${name} returned invalid comments payload`, {
          httpStatus: response.status,
        })
      }

      const comments = normalizeTikTokRawComments(body.comments)
      return {
        comments,
        nextCursor: body.cursor !== undefined ? (body.cursor as string | number) : null,
        hasMore: Boolean(Number(body.has_more ?? 0)) || body.has_more === true,
        ...(toNonNegativeInt(body.total) !== undefined ? { total: toNonNegativeInt(body.total) } : {}),
        httpStatus: response.status,
        costUsd: costPerRequestUsd,
      }
    },
  }
}

/**
 * Built-in TikHub TikTok comments provider (`/api/v1/tiktok/app/v3/fetch_video_comments`).
 */
export function createTikHubCommentProvider(
  options: TikHubCommentProviderOptions,
): CommentProvider {
  const name = options.name ?? 'tikhub_comments'
  const baseUrl = (options.baseUrl ?? 'https://api.tikhub.io').replace(/\/+$/, '')
  const costPerRequestUsd = options.costPerRequestUsd ?? 0.001

  return {
    name,
    platforms: ['tiktok'],
    async fetchPage(req): Promise<CommentPageResponse> {
      const apiKey = options.apiKey.trim()
      if (!apiKey) {
        throw new ProviderError('provider_not_configured', `${name} apiKey is required`)
      }
      if (!req.videoId) {
        throw new ProviderError('missing_video_id', `${name} requires a TikTok video ID`)
      }
      const query = new URLSearchParams({
        aweme_id: req.videoId,
        cursor: String(req.cursor ?? 0),
        count: String(Math.min(50, Math.max(1, req.limit))),
      })
      const timed = createTimedAbort(options.timeoutMs ?? req.timeoutMs, req.signal)
      let response: Response
      let body: Record<string, unknown> | null
      try {
        response = await req.fetchImpl(
          `${baseUrl}/api/v1/tiktok/app/v3/fetch_video_comments?${query.toString()}`,
          {
            method: 'GET',
            signal: timed.signal,
            headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
          },
        )
        body = await readJsonWithAbort<Record<string, unknown>>(response, timed.signal)
      } catch (err) {
        if (err instanceof ProviderError) throw err
        throw new ProviderError(
          timed.isTimedOut() ? 'timeout' : 'network_error',
          scrubSecrets(err instanceof Error ? err.message : String(err), [apiKey]),
          { retryable: true },
        )
      } finally {
        timed.cleanup()
      }

      const appCode = Number(body?.code)
      if (!response.ok || (Number.isInteger(appCode) && appCode >= 400)) {
        const status = response.ok ? appCode : response.status
        throw new ProviderError(`http_${status}`, `${name} returned status ${status}`, {
          httpStatus: response.status,
          retryable: status === 400 || status === 429 || status >= 500,
        })
      }

      const data = (body?.data ?? null) as Record<string, unknown> | null
      if (!data || !Array.isArray(data.comments)) {
        throw new ProviderError('comments_unavailable', `${name} returned no comments array`, {
          httpStatus: response.status,
        })
      }

      const comments = normalizeTikTokRawComments(data.comments)
      return {
        comments,
        nextCursor: data.cursor !== undefined ? (data.cursor as string | number) : null,
        hasMore: Boolean(Number(data.has_more ?? 0)) || data.has_more === true,
        ...(toNonNegativeInt(data.total) !== undefined ? { total: toNonNegativeInt(data.total) } : {}),
        httpStatus: response.status,
        costUsd: costPerRequestUsd,
      }
    },
  }
}

/**
 * Creates a paginated multi-provider comment extractor with cursor loop-safety,
 * rate-limit spacing (`minIntervalMs`), ID/text deduplication, and spam/empty filtering.
 */
export function createCommentExtractor(options: CommentExtractorOptions): CommentExtractor {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const defaultMaxPages = Math.max(1, options.maxPages ?? 5)
  const defaultMaxComments = Math.max(1, options.maxComments ?? 200)
  const pageSize = Math.max(1, options.pageSize ?? 50)
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? 0)
  const timeoutMs = options.timeoutMs ?? 15_000
  const shouldDedupe = options.dedupe ?? true
  const sleep =
    options.sleepImpl ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  const spamPredicate: ((comment: CommentItem) => boolean) | null =
    typeof options.filterSpam === 'function'
      ? options.filterSpam
      : options.filterSpam === false
        ? null
        : isLikelySpamComment

  return {
    async extract(target: string, extractOptions: CommentExtractOptions = {}): Promise<CommentExtractionResult> {
      const startedAt = Date.now()
      const operationId = extractOptions.operationId ?? generateOperationId('cmt')
      const maxPages = Math.max(1, extractOptions.maxPages ?? defaultMaxPages)
      const maxComments = Math.max(1, extractOptions.maxComments ?? defaultMaxComments)

      let platform: VideoPlatform | undefined = extractOptions.platform
      let videoId: string | undefined = extractOptions.videoId
      let canonicalTarget = target.trim()

      if (!videoId || !platform) {
        try {
          const parsed = parseVideoUrl(canonicalTarget)
          platform = platform ?? parsed.platform
          videoId = videoId ?? (parsed.videoId ?? undefined)
          canonicalTarget = parsed.canonicalUrl
        } catch {
          // Allow raw video IDs to pass straight through when target is not a URL.
          if (!videoId && /^\d{6,30}$/.test(canonicalTarget)) {
            videoId = canonicalTarget
          }
        }
      }

      const attempts: ProviderAttempt[] = []
      let lastError = 'No compatible comment provider configured'

      for (const provider of options.providers) {
        if (
          provider.platforms &&
          platform &&
          platform !== 'unknown' &&
          !provider.platforms.includes(platform)
        ) {
          attempts.push({
            provider: provider.name,
            ok: false,
            latencyMs: 0,
            skipped: true,
            errorCode: 'unsupported_platform',
          })
          continue
        }

        const collected: CommentItem[] = []
        const seenIds = new Set<string>()
        const seenTexts = new Set<string>()
        const seenCursors = new Set<string>()
        let cursor: string | number | null | undefined = undefined
        let pagesFetched = 0
        let hasMore = false
        let total: number | undefined
        let filteredCount = 0
        let dedupedCount = 0
        let failedOnFirstPage = false
        let lastRequestAt = 0

        for (let pageIdx = 0; pageIdx < maxPages && collected.length < maxComments; pageIdx += 1) {
          if (pageIdx > 0 && minIntervalMs > 0) {
            const elapsed = Date.now() - lastRequestAt
            if (elapsed < minIntervalMs) {
              await sleep(minIntervalMs - elapsed)
            }
          }

          const pageStarted = Date.now()
          lastRequestAt = pageStarted
          const attemptId = `${operationId}:${provider.name}:p${pageIdx + 1}`

          try {
            const page = await provider.fetchPage({
              target: canonicalTarget,
              videoId,
              platform,
              cursor,
              limit: Math.min(pageSize, maxComments - collected.length),
              signal: extractOptions.signal,
              fetchImpl,
              timeoutMs,
            })

            const pageLatency = Math.max(0, Date.now() - pageStarted)
            pagesFetched += 1
            if (page.total !== undefined) total = page.total

            attempts.push({
              provider: provider.name,
              ok: true,
              latencyMs: pageLatency,
              ...(page.httpStatus !== undefined ? { httpStatus: page.httpStatus } : {}),
            })

            safeEmitUsage(options.onUsage, {
              operation_id: operationId,
              attempt_id: attemptId,
              module: 'comments',
              provider: provider.name,
              unit_type: 'comments_page',
              units: 1,
              cost_usd: roundUsd(page.costUsd ?? 0),
              latency_ms: pageLatency,
              ok: true,
              http_status: page.httpStatus ?? 200,
              error_code: null,
              occurred_at: new Date().toISOString(),
              meta: { page: pageIdx + 1, rawCount: page.comments.length },
            })

            for (const item of page.comments) {
              if (collected.length >= maxComments) break
              const cleanText = String(item.text ?? '').trim()
              if (!cleanText) {
                filteredCount += 1
                continue
              }
              const normalizedItem: CommentItem = {
                ...item,
                id: String(item.id ?? '').trim(),
                text: cleanText,
                likes: toNonNegativeInt(item.likes) ?? 0,
                replies: toNonNegativeInt(item.replies) ?? 0,
              }

              if (spamPredicate && spamPredicate(normalizedItem)) {
                filteredCount += 1
                continue
              }

              if (shouldDedupe) {
                if (normalizedItem.id && seenIds.has(normalizedItem.id)) {
                  dedupedCount += 1
                  continue
                }
                const textKey = `${(normalizedItem.authorHandle ?? '').toLowerCase()}::${normalizedItem.text.toLowerCase().replace(/\s+/g, ' ')}`
                if (seenTexts.has(textKey)) {
                  dedupedCount += 1
                  continue
                }
                if (normalizedItem.id) seenIds.add(normalizedItem.id)
                seenTexts.add(textKey)
              }

              collected.push(normalizedItem)
            }

            safeEmitEvent(options.onEvent, {
              type: 'comments.page_fetched',
              module: 'comments',
              operation_id: operationId,
              provider: provider.name,
              latency_ms: pageLatency,
              ok: true,
              occurred_at: new Date().toISOString(),
              data: { page: pageIdx + 1, collected: collected.length, hasMore: page.hasMore },
            })

            hasMore = Boolean(page.hasMore)
            if (!hasMore || page.nextCursor === undefined || page.nextCursor === null || page.nextCursor === '') {
              break
            }

            const cursorKey = String(page.nextCursor)
            if (seenCursors.has(cursorKey) || (cursor !== undefined && String(cursor) === cursorKey)) {
              // Guard against infinite pagination loops from stuck upstream cursors.
              hasMore = false
              break
            }
            seenCursors.add(cursorKey)
            cursor = page.nextCursor
          } catch (err) {
            const pageLatency = Math.max(0, Date.now() - pageStarted)
            const errorCode = err instanceof ProviderError ? err.code : 'provider_error'
            const httpStatus = err instanceof ProviderError ? err.httpStatus : undefined
            const errorMessage = err instanceof Error ? err.message : String(err)
            lastError = errorMessage

            attempts.push({
              provider: provider.name,
              ok: false,
              latencyMs: pageLatency,
              ...(httpStatus !== undefined ? { httpStatus } : {}),
              errorCode,
              errorMessage,
            })

            safeEmitUsage(options.onUsage, {
              operation_id: operationId,
              attempt_id: attemptId,
              module: 'comments',
              provider: provider.name,
              unit_type: 'comments_page',
              units: 1,
              cost_usd: 0,
              latency_ms: pageLatency,
              ok: false,
              http_status: httpStatus ?? null,
              error_code: errorCode,
              occurred_at: new Date().toISOString(),
            })

            safeEmitEvent(options.onEvent, {
              type: 'comments.provider_failed',
              module: 'comments',
              operation_id: operationId,
              provider: provider.name,
              latency_ms: pageLatency,
              ok: false,
              error: errorMessage,
              occurred_at: new Date().toISOString(),
            })

            if (pagesFetched === 0) {
              failedOnFirstPage = true
            }
            break
          }
        }

        if (failedOnFirstPage) {
          // Fall back to the next provider when page 1 fails before any comments are collected.
          continue
        }

        const totalLatency = Math.max(0, Date.now() - startedAt)
        safeEmitEvent(options.onEvent, {
          type: 'comments.extracted',
          module: 'comments',
          operation_id: operationId,
          provider: provider.name,
          latency_ms: totalLatency,
          ok: true,
          occurred_at: new Date().toISOString(),
          data: {
            count: collected.length,
            pagesFetched,
            filteredCount,
            dedupedCount,
          },
        })

        return {
          ok: true,
          comments: collected,
          pagesFetched,
          hasMore,
          ...(total !== undefined ? { total } : {}),
          provider: provider.name,
          operationId,
          attempts,
          filteredCount,
          dedupedCount,
          latencyMs: totalLatency,
        }
      }

      const totalLatency = Math.max(0, Date.now() - startedAt)
      return {
        ok: false,
        comments: [],
        pagesFetched: 0,
        hasMore: false,
        provider: 'none',
        operationId,
        attempts,
        filteredCount: 0,
        dedupedCount: 0,
        latencyMs: totalLatency,
        error: lastError,
      }
    },
  }
}

export interface CsvExportOptions {
  includeBom?: boolean
  columns?: ReadonlyArray<
    'id' | 'authorHandle' | 'authorName' | 'text' | 'likes' | 'replies' | 'createdAt' | 'language' | 'pinned' | 'parentId'
  >
}

const DEFAULT_CSV_COLUMNS: NonNullable<CsvExportOptions['columns']> = [
  'id',
  'authorHandle',
  'authorName',
  'text',
  'likes',
  'replies',
  'createdAt',
]

const FORMULA_INJECTION_RE = /^[\s\u0000-\u001f]*[=+\-@\t\r]/

function escapeCsvCell(value: unknown, neutralizeFormula: boolean): string {
  if (value === null || value === undefined) return ''
  let str = String(value)
  if (neutralizeFormula && str.length > 0 && FORMULA_INJECTION_RE.test(str)) {
    str = `'${str}`
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

/**
 * Exports comments to RFC 4180 CSV with spreadsheet formula-injection neutralization
 * (prefixes cells starting with `=`, `+`, `-`, `@`, `\t`, `\r` with `'`).
 */
export function exportCommentsToCsv(
  comments: ReadonlyArray<CommentItem>,
  options: CsvExportOptions = {},
): string {
  const columns = options.columns ?? DEFAULT_CSV_COLUMNS
  const numericCols = new Set(['likes', 'replies'])
  const rows: string[] = [columns.map((c) => escapeCsvCell(c, false)).join(',')]

  for (const comment of comments) {
    const line = columns
      .map((col) => {
        const val = comment[col]
        const isNumeric = numericCols.has(col) && typeof val === 'number' && Number.isFinite(val) && val >= 0
        return escapeCsvCell(val, !isNumeric)
      })
      .join(',')
    rows.push(line)
  }

  const csv = rows.join('\r\n')
  return options.includeBom ? `\uFEFF${csv}` : csv
}

export interface JsonExportOptions {
  pretty?: boolean
  metadata?: Record<string, unknown>
}

/**
 * Exports comments to JSON (either raw array or envelope with optional `metadata`).
 */
export function exportCommentsToJson(
  comments: ReadonlyArray<CommentItem>,
  options: JsonExportOptions = {},
): string {
  const sanitized = comments.map(({ raw: _raw, ...rest }) => rest)
  const payload = options.metadata
    ? { metadata: options.metadata, count: sanitized.length, comments: sanitized }
    : sanitized
  return JSON.stringify(payload, null, options.pretty === false ? undefined : 2)
}

export interface MarkdownExportOptions {
  title?: string
  sourceUrl?: string
}

function escapeMdInline(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

/**
 * Exports comments to a clean GitHub-Flavored Markdown table.
 */
export function exportCommentsToMarkdown(
  comments: ReadonlyArray<CommentItem>,
  options: MarkdownExportOptions = {},
): string {
  const lines: string[] = []
  if (options.title) {
    lines.push(`# ${options.title}`, '')
  }
  if (options.sourceUrl) {
    lines.push(`Source: ${options.sourceUrl}`, '')
  }
  lines.push('| Author | Comment | Likes | Replies | Date |')
  lines.push('| --- | --- | ---: | ---: | --- |')
  for (const c of comments) {
    const author = escapeMdInline(c.authorHandle ? `@${c.authorHandle}` : c.authorName ?? 'anonymous')
    const text = escapeMdInline(c.text)
    const date = c.createdAt ? c.createdAt.slice(0, 10) : ''
    lines.push(`| ${author} | ${text} | ${c.likes} | ${c.replies} | ${date} |`)
  }
  return lines.join('\n')
}
