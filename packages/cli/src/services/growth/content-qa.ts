// Deterministic Three-State Content QA Gate (`pass` | `needs_media` | `fail`)
// Enforces factual consistency, link hygiene, and media readiness across distribution stages.

import { CliExecutionError } from '../../core/envelope.js'
import { fetchSafePublicUrl } from '../discover/shared.js'

export type ContentQaVerdict = 'pass' | 'needs_media' | 'fail'
export type ContentQaGateStatus = 'pass' | 'needs_media' | 'fail'
export type ContentReviewStage = 'pre_media' | 'pre_publish'

export interface ContentQaGateResult {
  id: string
  code: string
  name: string
  status: ContentQaGateStatus
  message: string
}

export interface ContentQaResult {
  verdict: ContentQaVerdict
  platform: string
  stage: ContentReviewStage
  pass_count: number
  total_gates: number
  failed_gates: string[]
  needs_media_gates: string[]
  gates: ContentQaGateResult[]
}

export interface ContentQaInput {
  title?: string | null
  body: string
  platform?: string | null
  trackedUrl?: string | null
  assetId?: string | null
  siteDomain?: string | null
  siteDomains?: string[]
  mediaUrls?: string[]
  mediaCount?: number
  requireMedia?: boolean
  stage?: ContentReviewStage
  minWords?: number
}

export interface ContentQaAsyncInput extends ContentQaInput {
  offline?: boolean
  fetchImpl?: typeof fetch
  linkTimeoutMs?: number
}

export interface OwnSiteLinkCheckItem {
  url: string
  method: 'HEAD' | 'GET'
  status: number
  ok: boolean
  error?: string
}

interface NumericToken {
  raw: string
  kind: 'money' | 'percent' | 'number'
  value: number
  currency?: string
}

function normalizeNumberString(raw: string, unitRaw?: string): number {
  const cleaned = raw.replace(/,/g, '').trim()
  const base = Number.parseFloat(cleaned)
  if (!Number.isFinite(base)) return Number.NaN
  const unit = (unitRaw ?? '').toLowerCase()
  if (unit === 'k') return base * 1_000
  if (unit === 'm') return base * 1_000_000
  if (unit === 'b') return base * 1_000_000_000
  return base
}

function numericValuesEqual(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  if ((a < 0) !== (b < 0)) return false
  return Math.abs(a - b) <= Math.max(1e-6, Math.abs(a) * 0.001)
}

function extractNumericTokens(text: string, includeBareNumbers: boolean): NumericToken[] {
  const tokens: NumericToken[] = []
  let masked = text

  const moneyRe =
    /(?<![0-9A-Za-z])([+-−])?\s*([$€£¥])\s*([+-−])?([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)(?:([kKmMbB])(?![A-Za-z]))?(?:\s*[–—-]\s*(?:([$€£¥])\s*)?([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)(?:([kKmMbB])(?![A-Za-z]))?)?/g
  masked = masked.replace(moneyRe, (full, sign1, curr, sign2, num1, unit1, curr2, num2, unit2) => {
    const isNeg = sign1 === '-' || sign1 === '−' || sign2 === '-' || sign2 === '−'
    const v1 = normalizeNumberString(num1, unit1)
    if (Number.isFinite(v1)) {
      tokens.push({
        raw: `${isNeg ? '-' : ''}${curr}${num1}${unit1 ?? ''}`,
        kind: 'money',
        value: isNeg ? -v1 : v1,
        currency: curr,
      })
    }
    if (num2) {
      const v2 = normalizeNumberString(num2, unit2)
      if (Number.isFinite(v2)) {
        tokens.push({
          raw: `${curr2 || curr}${num2}${unit2 ?? ''}`,
          kind: 'money',
          value: v2,
          currency: curr2 || curr,
        })
      }
    }
    return ' '.repeat(full.length)
  })

  const percentRe = /(?<![0-9A-Za-z])([+-−])?([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*%/g
  masked = masked.replace(percentRe, (full, sign, num) => {
    const isNeg = sign === '-' || sign === '−'
    const v = normalizeNumberString(num)
    if (Number.isFinite(v)) {
      tokens.push({
        raw: `${isNeg ? '-' : ''}${num}%`,
        kind: 'percent',
        value: isNeg ? -v : v,
      })
    }
    return ' '.repeat(full.length)
  })

  if (includeBareNumbers) {
    const bareRe =
      /(?<![0-9A-Za-z])([+-−])?([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)(?:([kKmMbB])(?![A-Za-z]))?(?![0-9A-Za-z])/g
    for (const m of masked.matchAll(bareRe)) {
      const isNeg = m[1] === '-' || m[1] === '−'
      const v = normalizeNumberString(m[2]!, m[3])
      if (Number.isFinite(v)) {
        tokens.push({
          raw: `${isNeg ? '-' : ''}${m[2]!}${m[3] ?? ''}`,
          kind: 'number',
          value: isNeg ? -v : v,
        })
      }
    }
  }
  return tokens
}

function stripMarkdownCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ')
}

function countContentUnits(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  const latinWords = trimmed
    .replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
    .split(/\s+/)
    .filter((w) => /[a-zA-Z0-9]/.test(w)).length
  return cjkCount + latinWords
}

export function parseMarkdownTitleAndBody(raw: string): {
  title?: string
  platform?: string
  body: string
} {
  let text = raw ?? ''
  let title: string | undefined
  let platform: string | undefined
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (fmMatch) {
    const fmLines = fmMatch[1]!.split(/\r?\n/)
    for (const line of fmLines) {
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim())
      if (!kv) continue
      const key = kv[1]!.toLowerCase()
      const val = kv[2]!.trim().replace(/^["']|["']$/g, '')
      if (key === 'title' && val) title = val
      if ((key === 'platform' || key === 'channel') && val) platform = val
    }
    text = fmMatch[2]!
  }
  if (!title) {
    const lines = text.split(/\r?\n/)
    const idx = lines.findIndex((l) => l.trim().length > 0)
    if (idx !== -1) {
      const h1 = /^#\s+(.+)$/.exec(lines[idx]!.trim())
      if (h1) {
        title = h1[1]!.trim()
        lines.splice(idx, 1)
        text = lines.join('\n').trim()
      }
    }
  }
  return { title, platform, body: text }
}

export function evaluatePublishContentQa(input: ContentQaInput): ContentQaResult {
  const rawBody = input.body ?? ''
  const parsed = parseMarkdownTitleAndBody(rawBody)
  const platform = ((input.platform ?? '').trim() || (parsed.platform ?? '')).toLowerCase()
  const stage: ContentReviewStage = input.stage ?? 'pre_publish'
  const title = (input.title ?? '').trim() || (parsed.title ?? '')
  const bodyForCheck = parsed.body

  const gates: ContentQaGateResult[] = []
  const isX = platform === 'x_official' || platform === 'x' || platform === 'twitter'
  const isYouTube = platform === 'youtube' || platform === 'youtube_draft'
  const maxTitleLen = isYouTube ? 100 : 140

  // Gate 1: Title length
  if (isX && !title) {
    gates.push({
      id: 'title_length',
      code: 'title_length',
      name: 'Title length',
      status: 'pass',
      message: 'X post allows omitting standalone title',
    })
  } else if (title.length < 4 || title.length > maxTitleLen) {
    gates.push({
      id: 'title_length',
      code: 'gate_1_title_length',
      name: 'Title length',
      status: 'fail',
      message: `Title must be 4..${maxTitleLen} chars (got ${title.length})`,
    })
  } else {
    gates.push({
      id: 'title_length',
      code: 'title_length',
      name: 'Title length',
      status: 'pass',
      message: `Title length valid (${title.length} chars)`,
    })
  }

  // Gate 2: Body length & X 280-char main post cap
  const units = countContentUnits(bodyForCheck)
  const minUnits = input.minWords !== undefined ? Math.max(1, input.minWords) : 10
  const xSegments = isX ? bodyForCheck.split(/\r?\n---\r?\n/).map((s) => s.trim()).filter(Boolean) : []
  const mainXSegment = isX ? (xSegments[0] ?? bodyForCheck.trim()) : ''

  if (units < minUnits) {
    gates.push({
      id: 'body_length',
      code: 'gate_2_body_length',
      name: 'Body length',
      status: 'fail',
      message: `Body too short: requires >= ${minUnits} words/chars (got ${units})`,
    })
  } else if (isX && mainXSegment.length > 280) {
    gates.push({
      id: 'body_length',
      code: 'gate_2_x_max_280_chars',
      name: 'Body length',
      status: 'fail',
      message: `X main post exceeds 280 chars (got ${mainXSegment.length})`,
    })
  } else {
    gates.push({
      id: 'body_length',
      code: 'body_length',
      name: 'Body length',
      status: 'pass',
      message: `Body length valid (${units} units)`,
    })
  }

  // Gate 3: No template / placeholder / localhost leak (excludes fenced & inline code blocks for prose tokens)
  const proseOnly = stripMarkdownCodeBlocks(`${title}\n${bodyForCheck}`)
  const hasMustacheLeak = /(?<!\$)\{\{[^}]+\}\}/.test(proseOnly)
  const hasProsePlaceholder = /\b(undefined|NaN|TODO|TBD)\b/.test(proseOnly)
  const hasLocalhostLeak =
    /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?/i.test(proseOnly)
  if (hasMustacheLeak || hasProsePlaceholder || hasLocalhostLeak) {
    gates.push({
      id: 'no_template_leak',
      code: 'gate_3_no_template_leak',
      name: 'No template or localhost leak',
      status: 'fail',
      message: hasLocalhostLeak
        ? 'Detected localhost/127.0.0.1/[::1] URL leak in prose'
        : 'Detected unreplaced placeholder (undefined / NaN / TODO / TBD / {{...}})',
    })
  } else {
    gates.push({
      id: 'no_template_leak',
      code: 'no_template_leak',
      name: 'No template or localhost leak',
      status: 'pass',
      message: 'No template placeholder or localhost leak detected',
    })
  }

  // Gate 4: No unverified superlatives / guarantees
  if (
    /(100%\s+guaranteed|miracle|#1\s+best\s+ever|guaranteed\s+roi|绝对保证|稳赚不赔|全网第一)/i.test(
      proseOnly,
    )
  ) {
    gates.push({
      id: 'no_unverified_superlative',
      code: 'gate_4_no_unverified_superlative',
      name: 'No unverified guarantees',
      status: 'fail',
      message: 'Contains unverified superlative or guaranteed-outcome claim',
    })
  } else {
    gates.push({
      id: 'no_unverified_superlative',
      code: 'no_unverified_superlative',
      name: 'No unverified guarantees',
      status: 'pass',
      message: 'No unverified guarantees detected',
    })
  }

  // Gate 5: Title vs Body monetary/percentage numeric consistency (signed + currency-preserving)
  const titleTokens = extractNumericTokens(title, false)
  const bodyAllTokens = extractNumericTokens(bodyForCheck, true)
  const mismatched: string[] = []
  for (const tTok of titleTokens) {
    let matched = false
    if (tTok.kind === 'percent') {
      matched = bodyAllTokens.some(
        (b) => b.kind === 'percent' && numericValuesEqual(tTok.value, b.value),
      )
    } else if (tTok.kind === 'money') {
      matched = bodyAllTokens.some((b) => {
        if (!numericValuesEqual(tTok.value, b.value)) return false
        if (b.kind === 'money') return !tTok.currency || !b.currency || tTok.currency === b.currency
        return b.kind === 'number'
      })
    }
    if (!matched) mismatched.push(tTok.raw)
  }
  if (mismatched.length > 0) {
    gates.push({
      id: 'title_body_number_consistency',
      code: 'title_body_number_mismatch',
      name: 'Title/body numeric consistency',
      status: 'fail',
      message: `Title numeric claim(s) missing or conflicting in body: ${mismatched.join(', ')}`,
    })
  } else {
    gates.push({
      id: 'title_body_number_consistency',
      code: 'title_body_number_consistency',
      name: 'Title/body numeric consistency',
      status: 'pass',
      message:
        titleTokens.length > 0
          ? `Verified title numeric claims in body (${titleTokens.map((t) => t.raw).join(', ')})`
          : 'No monetary/percentage claims in title',
    })
  }

  // Gate 6: X cold-start 0-link main post rule
  if (isX && /https?:\/\/\S+/i.test(mainXSegment)) {
    gates.push({
      id: 'channel_link_policy',
      code: 'x_main_post_external_link',
      name: 'Channel link policy',
      status: 'fail',
      message: 'X main post must contain 0 external links (move tracked URL to Reply #1 after ---)',
    })
  } else {
    gates.push({
      id: 'channel_link_policy',
      code: 'channel_link_policy',
      name: 'Channel link policy',
      status: 'pass',
      message: isX ? 'X main post has 0 external links' : 'Channel link policy satisfied',
    })
  }

  // Gate 7: Asset-First Attribution UTM hygiene & dist-* asset ID binding consistency
  const urlsToCheck = [
    ...(input.trackedUrl ? [input.trackedUrl] : []),
    ...(bodyForCheck.match(/https?:\/\/[^\s)>\]]+/gi) ?? []),
  ].map((u) => u.replace(/[.,;:!?]+$/, ''))
  const badUtmContent = urlsToCheck.find((u) =>
    /[?&]utm_content=(?:bio|pinned|profile|linktree)(?:&|$)/i.test(u),
  )

  const expectedAssetId = (input.assetId ?? '').trim()
  const distUtmBindings: Array<{ url: string; utmContent: string }> = []
  const allUtmContents: Array<{ url: string; utmContent: string }> = []
  for (const rawUrl of urlsToCheck) {
    try {
      const parsedUrl = new URL(rawUrl)
      const utmContent = parsedUrl.searchParams.get('utm_content')?.trim() ?? ''
      if (!utmContent) continue
      allUtmContents.push({ url: rawUrl, utmContent })
      if (/^dist[-_]/i.test(utmContent)) {
        distUtmBindings.push({ url: rawUrl, utmContent })
      }
    } catch {
      // ignore malformed URLs
    }
  }

  let utmBindingMismatchReason: string | null = null
  if (expectedAssetId) {
    const mismatched = allUtmContents.filter(
      (entry) => entry.utmContent.toLowerCase() !== expectedAssetId.toLowerCase(),
    )
    if (mismatched.length > 0) {
      utmBindingMismatchReason = `utm_content binding mismatch: expected "${expectedAssetId}", found ${mismatched
        .map((m) => `"${m.utmContent}"`)
        .join(', ')}`
    }
  } else if (distUtmBindings.length > 1) {
    const distinctDistIds = Array.from(new Set(distUtmBindings.map((d) => d.utmContent)))
    if (distinctDistIds.length > 1) {
      utmBindingMismatchReason = `Conflicting utm_content=dist-* asset IDs in same draft: ${distinctDistIds.join(' vs ')}`
    }
  }

  if (badUtmContent) {
    gates.push({
      id: 'attribution_utm_hygiene',
      code: 'invalid_utm_content_placement',
      name: 'Asset-First UTM hygiene',
      status: 'fail',
      message:
        'utm_content must carry <asset_id>, never placement values like bio/pinned (use ak_pl= instead)',
    })
  } else if (utmBindingMismatchReason) {
    gates.push({
      id: 'attribution_utm_hygiene',
      code: 'utm_content_asset_mismatch',
      name: 'Asset-First UTM hygiene',
      status: 'fail',
      message: utmBindingMismatchReason,
    })
  } else {
    gates.push({
      id: 'attribution_utm_hygiene',
      code: 'attribution_utm_hygiene',
      name: 'Asset-First UTM hygiene',
      status: 'pass',
      message: expectedAssetId
        ? `Asset-First UTM attribution parameters clean and bound to asset "${expectedAssetId}"`
        : 'Asset-First UTM attribution parameters clean',
    })
  }

  // Gate 8: Visual media completeness (strict three-state: `needs_media`, never conflated with `pass`)
  const mediaUrls = (input.mediaUrls ?? []).map((u) => u.trim()).filter(Boolean)
  const effectiveMediaCount = Math.max(input.mediaCount ?? 0, mediaUrls.length)
  if (input.requireMedia && stage === 'pre_publish' && effectiveMediaCount === 0) {
    gates.push({
      id: 'media_completeness',
      code: 'missing_required_media',
      name: 'Media completeness',
      status: 'needs_media',
      message: `Visual media required for pre_publish review on ${platform || 'channel'} (got 0 images/videos)`,
    })
  } else {
    gates.push({
      id: 'media_completeness',
      code: 'media_completeness',
      name: 'Media completeness',
      status: 'pass',
      message:
        effectiveMediaCount > 0
          ? `Visual media attached (${effectiveMediaCount} asset(s))`
          : stage === 'pre_media'
            ? 'pre_media stage: text verified prior to visual asset attachment'
            : 'No mandatory visual media required for this channel',
    })
  }

  const failed_gates = gates.filter((g) => g.status === 'fail').map((g) => g.code)
  const needs_media_gates = gates.filter((g) => g.status === 'needs_media').map((g) => g.id)
  const pass_count = gates.filter((g) => g.status === 'pass').length
  const verdict: ContentQaVerdict =
    failed_gates.length > 0 ? 'fail' : needs_media_gates.length > 0 ? 'needs_media' : 'pass'

  return {
    verdict,
    platform: platform || 'generic',
    stage,
    pass_count,
    total_gates: gates.length,
    failed_gates,
    needs_media_gates,
    gates,
  }
}

function normalizeHostForOwnSiteCheck(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')
}

function hostMatchesOwnSite(candidateHost: string, ownHosts: ReadonlySet<string>): boolean {
  const norm = candidateHost.toLowerCase().replace(/^www\./, '')
  if (!norm) return false
  for (const own of ownHosts) {
    if (norm === own || norm.endsWith(`.${own}`)) return true
  }
  return false
}

export function extractOwnSiteLinksForQa(input: {
  body: string
  trackedUrl?: string | null
  siteDomain?: string | null
  siteDomains?: readonly string[]
}): { ownHosts: string[]; links: string[] } {
  const ownHostSet = new Set<string>()
  for (const rawDomain of [
    ...(input.siteDomain ? [input.siteDomain] : []),
    ...(input.siteDomains ?? []),
  ]) {
    const norm = normalizeHostForOwnSiteCheck(rawDomain)
    if (norm) ownHostSet.add(norm)
  }
  if (input.trackedUrl) {
    try {
      const trackedHost = normalizeHostForOwnSiteCheck(new URL(input.trackedUrl).hostname)
      if (trackedHost) ownHostSet.add(trackedHost)
    } catch {
      // ignore invalid trackedUrl
    }
  }

  if (ownHostSet.size === 0) {
    return { ownHosts: [], links: [] }
  }

  const parsed = parseMarkdownTitleAndBody(input.body ?? '')
  // Strip fenced and inline code blocks before extracting live links so code examples are not probed
  const bodyWithoutCode = parsed.body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
  const rawUrls = [
    ...(input.trackedUrl ? [input.trackedUrl] : []),
    ...(bodyWithoutCode.match(/https?:\/\/[^\s)><\]"'`]+/gi) ?? []),
  ]

  const links: string[] = []
  const seen = new Set<string>()
  for (const raw of rawUrls) {
    const cleaned = raw.replace(/[.,;:!?'"`]+$/, '')
    try {
      const u = new URL(cleaned)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      if (!hostMatchesOwnSite(u.hostname, ownHostSet)) continue
      const normalized = u.toString()
      if (!seen.has(normalized)) {
        seen.add(normalized)
        links.push(normalized)
      }
    } catch {
      // ignore malformed URLs
    }
  }
  return { ownHosts: Array.from(ownHostSet), links }
}

const DEFAULT_OWN_SITE_LINK_CHECK_LIMIT = 20
const DEFAULT_OWN_SITE_LINK_CONCURRENCY = 4

export async function verifyOwnSiteLinksLive(
  links: readonly string[],
  opts: {
    fetchImpl?: typeof fetch
    timeoutMs?: number
    maxLinks?: number
    concurrency?: number
  } = {},
): Promise<OwnSiteLinkCheckItem[]> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 10_000
  const maxLinks = Math.max(1, Math.floor(opts.maxLinks ?? DEFAULT_OWN_SITE_LINK_CHECK_LIMIT))
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? DEFAULT_OWN_SITE_LINK_CONCURRENCY))
  const boundedLinks = links.slice(0, maxLinks)
  const results = new Array<OwnSiteLinkCheckItem>(boundedLinks.length)

  const checkSingle = async (url: string): Promise<OwnSiteLinkCheckItem> => {
    const headers = {
      'X-AISaaS-QA': '1',
      'User-Agent': 'aisaaskit-publish-qa/1.0',
    }
    let headStatus = 0
    let headOk = false
    let lastError: string | undefined
    try {
      const headRes = await fetchSafePublicUrl(
        url,
        { method: 'HEAD', headers },
        timeoutMs,
        fetchFn,
      )
      headStatus = headRes.status
      headOk = headRes.status === 200
      await headRes.body?.cancel().catch(() => {})
    } catch (err) {
      if (err instanceof CliExecutionError && err.code === 'UNSAFE_PUBLIC_URL') {
        return { url, method: 'HEAD', status: 0, ok: false, error: err.reason }
      }
      lastError = err instanceof Error ? err.message : String(err)
    }

    if (headOk) {
      return { url, method: 'HEAD', status: headStatus, ok: true }
    }

    // Fallback to GET when HEAD fails or returns non-200 (e.g. 405 Method Not Allowed or edge redirect/404)
    try {
      const getRes = await fetchSafePublicUrl(
        url,
        { method: 'GET', headers },
        timeoutMs,
        fetchFn,
      )
      const status = getRes.status
      await getRes.body?.cancel().catch(() => {})
      const ok = status === 200
      return {
        url,
        method: 'GET',
        status,
        ok,
        ...(!ok ? { error: `HTTP ${status}` } : {}),
      }
    } catch (err) {
      return {
        url,
        method: 'GET',
        status: 0,
        ok: false,
        error: err instanceof CliExecutionError ? err.reason : err instanceof Error ? err.message : lastError ?? String(err),
      }
    }
  }

  let cursor = 0
  const workerCount = Math.min(concurrency, boundedLinks.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < boundedLinks.length) {
        const idx = cursor
        cursor += 1
        results[idx] = await checkSingle(boundedLinks[idx]!)
      }
    }),
  )

  return results
}

export async function evaluatePublishContentQaAsync(
  input: ContentQaAsyncInput,
): Promise<ContentQaResult & { own_site_link_checks?: OwnSiteLinkCheckItem[] }> {
  const base = evaluatePublishContentQa(input)
  const { links } = extractOwnSiteLinksForQa({
    body: input.body,
    trackedUrl: input.trackedUrl,
    siteDomain: input.siteDomain,
    siteDomains: input.siteDomains,
  })

  if (links.length === 0) {
    return base
  }

  const gates = [...base.gates]
  let linkChecks: OwnSiteLinkCheckItem[] = []

  if (input.offline) {
    gates.push({
      id: 'own_site_links_live',
      code: 'own_site_links_live',
      name: 'Own-site links live HTTP 200',
      status: 'pass',
      message: `Skipped live HTTP 200 check for ${links.length} own-site link(s) (--offline)`,
    })
  } else {
    linkChecks = await verifyOwnSiteLinksLive(links, {
      fetchImpl: input.fetchImpl,
      timeoutMs: input.linkTimeoutMs,
    })
    const broken = linkChecks.filter((c) => !c.ok)
    if (broken.length > 0) {
      gates.push({
        id: 'own_site_links_live',
        code: 'broken_own_site_link',
        name: 'Own-site links live HTTP 200',
        status: 'fail',
        message: `Own-site link(s) failed live HTTP 200 check: ${broken
          .map((b) => `${b.url} (${b.status > 0 ? `HTTP ${b.status}` : b.error ?? 'network error'})`)
          .join(', ')}`,
      })
    } else {
      gates.push({
        id: 'own_site_links_live',
        code: 'own_site_links_live',
        name: 'Own-site links live HTTP 200',
        status: 'pass',
        message: `Verified ${linkChecks.length} own-site link(s) returned HTTP 200`,
      })
    }
  }

  const failed_gates = gates.filter((g) => g.status === 'fail').map((g) => g.code)
  const needs_media_gates = gates.filter((g) => g.status === 'needs_media').map((g) => g.id)
  const pass_count = gates.filter((g) => g.status === 'pass').length
  const verdict: ContentQaVerdict =
    failed_gates.length > 0 ? 'fail' : needs_media_gates.length > 0 ? 'needs_media' : 'pass'

  return {
    ...base,
    verdict,
    pass_count,
    total_gates: gates.length,
    failed_gates,
    needs_media_gates,
    gates,
    ...(linkChecks.length > 0 ? { own_site_link_checks: linkChecks } : {}),
  }
}
