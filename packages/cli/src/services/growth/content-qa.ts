// Deterministic Three-State Content QA Gate (`pass` | `needs_media` | `fail`)
// Enforces factual consistency, link hygiene, and media readiness across distribution stages.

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
  mediaUrls?: string[]
  mediaCount?: number
  requireMedia?: boolean
  stage?: ContentReviewStage
  minWords?: number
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

  // Gate 7: Asset-First Attribution UTM hygiene
  const urlsToCheck = [
    ...(input.trackedUrl ? [input.trackedUrl] : []),
    ...(bodyForCheck.match(/https?:\/\/[^\s)>\]]+/gi) ?? []),
  ]
  const badUtmContent = urlsToCheck.find((u) =>
    /[?&]utm_content=(?:bio|pinned|profile|linktree)(?:&|$)/i.test(u),
  )
  if (badUtmContent) {
    gates.push({
      id: 'attribution_utm_hygiene',
      code: 'invalid_utm_content_placement',
      name: 'Asset-First UTM hygiene',
      status: 'fail',
      message:
        'utm_content must carry <asset_id>, never placement values like bio/pinned (use ak_pl= instead)',
    })
  } else {
    gates.push({
      id: 'attribution_utm_hygiene',
      code: 'attribution_utm_hygiene',
      name: 'Asset-First UTM hygiene',
      status: 'pass',
      message: 'Asset-First UTM attribution parameters clean',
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
