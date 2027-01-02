import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { PlaywrightPageLike } from './types.js'

export const EXACT_SLOP_MICROCOPY_TERMS = [
  'submit',
  'output',
  'result',
  'input',
  'enter text here',
  'sample 1',
  'sample 2',
  'sample 3',
  'lorem ipsum',
  'no results yet',
  'something went wrong',
] as const

const EXACT_SLOP_MICROCOPY_SET = new Set<string>(EXACT_SLOP_MICROCOPY_TERMS)

const HEADING_TAB_EXEMPT_TERMS = new Set<string>(['submit', 'input', 'output', 'result'])

const SENSITIVE_API_KEY_RE =
  /(?:^|[_\-.])(token|tokens|access_token|refresh_token|id_token|secret|secrets|client_secret|api_key|api_keys|apikey|private_key|signing_key|encryption_key|access_key|password|passwd|pwd|credential|credentials|authorization|cookie|cookies|set_cookie|session|sessions|session_id|jwt|bearer)(?:$|[_\-.])/i

const DANGEROUS_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const BULKY_API_KEY_RE = /^(raw|raw_body|html|stack|trace)$/i

const TOP_LEVEL_SAFE_SCALAR_KEYS = [
  'ok',
  'status',
  'code',
  'error_code',
  'total',
  'count',
] as const

const MAX_SANITIZED_DEPTH = 5
const MAX_SANITIZED_ARRAY_ITEMS = 25
const MAX_SANITIZED_STRING_CHARS = 512

export interface MicrocopySlopFinding {
  raw_text: string
  normalized_text: string
  matched_term: string
  match_kind: 'exact' | 'substring'
  message: string
}

export interface FourStateEmptyScan {
  has_primary_form: boolean
  primary_form_selector: string | null
  primary_cta_selector: string | null
  sample_button_selector: string | null
  sample_button_text: string | null
  cta_text: string | null
  visible_microcopy_texts: string[]
}

export interface DuringFrameSample {
  frame_index: number
  elapsed_ms: number
  has_loading_indicator: boolean
  loading_text: string | null
  cta_disabled: boolean
  has_deliverable: boolean
  has_error_banner: boolean
}

export type InteractionVerificationStatus =
  | 'passed'
  | 'failed'
  | 'unverified'
  | 'not_evaluated'

export type InteractionSkippedReason =
  | 'PROD_GUARD_STOPPED'
  | 'NO_INTERACTIVE_WORKBENCH'
  | 'LOCATOR_UNAVAILABLE'
  | 'CTA_NOT_FOUND'
  | 'CTA_CLICK_FAILED'

export interface ProbeFourStateInteractionOptions {
  page: PlaywrightPageLike
  route: string
  env?: 'local' | 'sandbox' | 'production'
  screenshotDir?: string
  slug?: string
  duringFrameIntervalMs?: number
  maxDuringFrames?: number
  allowProdInteraction?: boolean
}

export interface FourStateInteractionProbeResult {
  route: string
  env: 'local' | 'sandbox' | 'production'
  interaction_executed: boolean
  verification_status: InteractionVerificationStatus
  skipped_reason?: InteractionSkippedReason
  empty_state: FourStateEmptyScan
  slop_microcopy_findings: MicrocopySlopFinding[]
  sample_clicked: boolean
  cta_clicked: boolean
  during_frames: DuringFrameSample[]
  saw_loading_feedback: boolean
  saw_cta_disabled_guard: boolean
  deliverable_reached: boolean
  error_banner_reached: boolean
  false_ready_detected: boolean
  t_action_to_feedback_ms: number | null
  t_action_to_deliverable_ms: number | null
  deliverable_screenshot_path?: string
}

function normalizeMicrocopyCandidate(raw: string): string {
  return raw
    .trim()
    .replace(/^[\s\p{P}\p{S}]+/u, '')
    .replace(/[\s\p{P}\p{S}]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Detects generic template/placeholder microcopy while avoiding false positives
 * on domain-specific labels such as "Audit Contract Risk", "Submit Redline", or "Export Result PDF".
 */
export function detectSlopMicrocopy(texts: readonly string[]): MicrocopySlopFinding[] {
  const findings: MicrocopySlopFinding[] = []
  for (const raw of texts) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue

    if (trimmed.length > 160) {
      const sample = trimmed.slice(0, 2000).replace(/\s+/g, ' ').toLowerCase()
      if (sample.includes('lorem ipsum')) {
        findings.push({
          raw_text: trimmed.slice(0, 200),
          normalized_text: 'lorem ipsum',
          matched_term: 'lorem ipsum',
          match_kind: 'substring',
          message: `Placeholder copy "${trimmed.slice(0, 80)}..." contains "lorem ipsum". Replace with authentic domain sample content.`,
        })
      }
      continue
    }

    const normalized = normalizeMicrocopyCandidate(trimmed)
    if (!normalized) continue

    if (EXACT_SLOP_MICROCOPY_SET.has(normalized)) {
      findings.push({
        raw_text: trimmed,
        normalized_text: normalized,
        matched_term: normalized,
        match_kind: 'exact',
        message: `Generic template microcopy "${trimmed}" matches banned label "${normalized}". Replace with domain-native practitioner microcopy.`,
      })
      continue
    }

    if (normalized.includes('lorem ipsum')) {
      findings.push({
        raw_text: trimmed,
        normalized_text: normalized,
        matched_term: 'lorem ipsum',
        match_kind: 'substring',
        message: `Placeholder copy "${trimmed}" contains "lorem ipsum". Replace with authentic domain sample content.`,
      })
    }
  }
  return findings
}

function normalizeKeyForMatch(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-.]+/g, '_')
    .toLowerCase()
}

function isSensitiveApiKey(key: string): boolean {
  if (SENSITIVE_API_KEY_RE.test(key)) return true
  const snake = normalizeKeyForMatch(key)
  return SENSITIVE_API_KEY_RE.test(snake)
}

function isBulkyApiKey(key: string): boolean {
  if (BULKY_API_KEY_RE.test(key)) return true
  const snake = normalizeKeyForMatch(key)
  return BULKY_API_KEY_RE.test(snake)
}

function redactInlineSecretsInString(input: string): string {
  let out = input
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]')
  out = out.replace(/\b(Authorization\s*:\s*)Basic\s+[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
  out = out.replace(
    /\bBasic\s+(?=[A-Za-z0-9+/]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/]{8,}={0,2}\b/g,
    '[REDACTED]',
  )
  out = out.replace(/\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}(?:\.[A-Za-z0-9_-]+)?/g, '[REDACTED]')
  out = out.replace(/\b(?:[sr]k[-_]|whsec_)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
  out = out.replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
  out = out.replace(/\b(?:__Host-)?aisaas_session\s*=\s*[^\s;,"']+/gi, '[REDACTED]')
  out = out.replace(
    /\b(?:session_id|access_token|refresh_token|id_token|api_key|apikey|client_secret|password|token|secret|jwt|x-amz-signature)\s*=\s*[^\s&;,"']+/gi,
    '[REDACTED]',
  )
  out = out.replace(/([?&])code=[^\s&;,"']+/gi, '$1code=[REDACTED]')
  if (out.length > MAX_SANITIZED_STRING_CHARS) {
    return `${out.slice(0, MAX_SANITIZED_STRING_CHARS)}…[truncated]`
  }
  return out
}

function sanitizeNestedValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return redactInlineSecretsInString(value)
  if (typeof value !== 'object') return String(value)

  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_SANITIZED_DEPTH) return '[MaxDepth]'
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      return value
        .slice(0, MAX_SANITIZED_ARRAY_ITEMS)
        .map((item) => sanitizeNestedValue(item, depth + 1, seen))
    }

    const out: Record<string, unknown> = {}
    for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
      if (DANGEROUS_PROTOTYPE_KEYS.has(key) || isSensitiveApiKey(key) || isBulkyApiKey(key)) {
        continue
      }
      out[key] = sanitizeNestedValue(entryVal, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/**
 * Extracts a safe, credential-free business summary from an API JSON payload.
 * Recursively strips sensitive credential/session keys and bulky raw/html/stack/trace fields,
 * redacts inline Bearer/Basic/JWT/sk-/whsec_/URL/session tokens in string values, and exposes top-level safe scalars
 * alongside `top_level_keys`.
 */
export function sanitizeApiSummaryPayload(raw: unknown): Record<string, unknown> {
  let target = raw
  if (typeof target === 'string') {
    const trimmed = target.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        target = JSON.parse(trimmed) as unknown
      } catch {
        return {
          summary_text: redactInlineSecretsInString(trimmed),
          top_level_keys: [],
        }
      }
    } else {
      return {
        summary_text: redactInlineSecretsInString(trimmed),
        top_level_keys: [],
      }
    }
  }

  if (!target || typeof target !== 'object') {
    return { top_level_keys: [] }
  }

  if (Array.isArray(target)) {
    const seen = new WeakSet<object>()
    return {
      count: target.length,
      items: sanitizeNestedValue(target, 0, seen),
      top_level_keys: [],
    }
  }

  const seen = new WeakSet<object>()
  const sanitizedRecord = sanitizeNestedValue(target, 0, seen) as Record<string, unknown>
  const topLevelKeys = Object.keys(sanitizedRecord)

  const summary: Record<string, unknown> = {}
  for (const scalarKey of TOP_LEVEL_SAFE_SCALAR_KEYS) {
    if (Object.prototype.hasOwnProperty.call(sanitizedRecord, scalarKey)) {
      const val = sanitizedRecord[scalarKey]
      if (val === null || typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string') {
        summary[scalarKey] = val
      }
    }
  }

  for (const [key, val] of Object.entries(sanitizedRecord)) {
    if (key === 'top_level_keys') {
      summary.payload_top_level_keys = val
      continue
    }
    if (!Object.prototype.hasOwnProperty.call(summary, key)) {
      summary[key] = val
    }
  }

  summary.top_level_keys = topLevelKeys
  return summary
}

function normalizeEmptyScan(raw: unknown): FourStateEmptyScan {
  if (!raw || typeof raw !== 'object') {
    return {
      has_primary_form: false,
      primary_form_selector: null,
      primary_cta_selector: null,
      sample_button_selector: null,
      sample_button_text: null,
      cta_text: null,
      visible_microcopy_texts: [],
    }
  }
  const rec = raw as Partial<FourStateEmptyScan>
  const primaryFormSelector =
    typeof rec.primary_form_selector === 'string' && rec.primary_form_selector.trim()
      ? rec.primary_form_selector.trim()
      : null
  const primaryCtaSelector =
    typeof rec.primary_cta_selector === 'string' && rec.primary_cta_selector.trim()
      ? rec.primary_cta_selector.trim()
      : null
  const sampleButtonSelector =
    typeof rec.sample_button_selector === 'string' && rec.sample_button_selector.trim()
      ? rec.sample_button_selector.trim()
      : null
  const texts = Array.isArray(rec.visible_microcopy_texts)
    ? rec.visible_microcopy_texts.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : []

  return {
    has_primary_form:
      typeof rec.has_primary_form === 'boolean' ? rec.has_primary_form : Boolean(primaryFormSelector),
    primary_form_selector: primaryFormSelector,
    primary_cta_selector: primaryCtaSelector,
    sample_button_selector: sampleButtonSelector,
    sample_button_text:
      typeof rec.sample_button_text === 'string' && rec.sample_button_text.trim()
        ? rec.sample_button_text.trim()
        : null,
    cta_text: typeof rec.cta_text === 'string' && rec.cta_text.trim() ? rec.cta_text.trim() : null,
    visible_microcopy_texts: texts,
  }
}

function normalizeDuringFrame(
  raw: unknown,
  frameIndex: number,
  fallbackElapsedMs: number,
): DuringFrameSample {
  const rec = raw && typeof raw === 'object' ? (raw as Partial<DuringFrameSample>) : {}
  return {
    frame_index: frameIndex,
    elapsed_ms:
      typeof rec.elapsed_ms === 'number' && Number.isFinite(rec.elapsed_ms) && rec.elapsed_ms >= 0
        ? Math.round(rec.elapsed_ms)
        : Math.max(0, Math.round(fallbackElapsedMs)),
    has_loading_indicator: Boolean(rec.has_loading_indicator),
    loading_text:
      typeof rec.loading_text === 'string' && rec.loading_text.trim()
        ? rec.loading_text.trim()
        : null,
    cta_disabled: Boolean(rec.cta_disabled),
    has_deliverable: Boolean(rec.has_deliverable),
    has_error_banner: Boolean(rec.has_error_banner),
  }
}

async function waitInterval(page: PlaywrightPageLike, ms: number): Promise<void> {
  if (ms <= 0) return
  if (typeof page.waitForTimeout === 'function') {
    await page.waitForTimeout(ms)
    return
  }
  await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, ms))
}

/**
 * Probes 4-State UX (Empty -> Loading -> Error / Deliverable) on a Playwright page:
 * 1. Passively scans the initial Empty state for primary workbench form, 1-click sample/preset button,
 *    primary CTA, and template-slop microcopy.
 * 2. Skips interaction safely (`not_evaluated`) when no primary form or sample preset button is present.
 * 3. Enforces a hard production mutation guard (`PROD_GUARD_STOPPED` / `unverified`) unless explicitly allowed.
 * 4. Clicks the sample preset + primary CTA, samples `during_frames`, detects loading/deliverable/error/false-ready states,
 *    and captures `deliverable-<slug>.png` when a result or error state is reached.
 */
export async function probeFourStateInteractionOnPage(
  opts: ProbeFourStateInteractionOptions,
): Promise<FourStateInteractionProbeResult> {
  const env = opts.env ?? 'local'
  const hasExplicitMaxFrames = opts.maxDuringFrames !== undefined
  const maxDuringFrames = Math.max(1, opts.maxDuringFrames ?? 48)
  const duringFrameIntervalMs = Math.max(
    0,
    opts.duringFrameIntervalMs ?? (hasExplicitMaxFrames ? 200 : 250),
  )

  const rawEmptyScan = await opts.page.evaluate(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return {
        has_primary_form: false,
        primary_form_selector: null,
        primary_cta_selector: null,
        sample_button_selector: null,
        sample_button_text: null,
        cta_text: null,
        visible_microcopy_texts: [] as string[],
        heading_or_tab_texts: [] as string[],
      }
    }

    const isVisible = (el: Element | null): boolean => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      let cur: Element | null = el
      while (cur) {
        if (cur.hasAttribute('hidden')) return false
        const st = window.getComputedStyle(cur)
        if (
          !st ||
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          (st.opacity !== '' && Number(st.opacity) === 0)
        ) {
          return false
        }
        if (
          cur !== el &&
          (st.overflow === 'hidden' ||
            st.overflow === 'clip' ||
            st.overflowX === 'hidden' ||
            st.overflowX === 'clip' ||
            st.overflowY === 'hidden' ||
            st.overflowY === 'clip')
        ) {
          const parentRect = cur.getBoundingClientRect()
          if (parentRect.width <= 0 || parentRect.height <= 0) return false
        }
        if (cur === document.body || cur === document.documentElement) break
        cur = cur.parentElement
      }
      return true
    }

    const getVisibleText = (node: Element | null): string => {
      if (!node) return ''
      const htmlEl = node as HTMLElement
      const raw = typeof htmlEl.innerText === 'string' ? htmlEl.innerText : (node.textContent ?? '')
      return raw.replace(/\s+/g, ' ').trim()
    }

    const escapeAttrVal = (val: string): string => val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')

    const buildSelector = (el: Element, preferredAttrs: readonly string[]): string => {
      if (el.id) return `[id="${escapeAttrVal(el.id)}"]`
      for (const attr of preferredAttrs) {
        if (el.hasAttribute(attr)) {
          const val = el.getAttribute(attr)
          return val ? `[${attr}="${escapeAttrVal(val)}"]` : `[${attr}]`
        }
      }
      const tag = el.tagName.toLowerCase()
      const text = getVisibleText(el)
      if (tag === 'button' && text.length > 0 && text.length <= 48) {
        return `button:has-text("${escapeAttrVal(text)}")`
      }
      return tag
    }

    const formCandidates: Array<{ sel: string; el: Element | null }> = [
      { sel: '#tool-form', el: document.querySelector('#tool-form') },
      { sel: '[data-primary-form]', el: document.querySelector('[data-primary-form]') },
      { sel: 'main form', el: document.querySelector('main form') },
    ]
    let primaryFormEl: Element | null = null
    let primaryFormSelector: string | null = null
    for (const c of formCandidates) {
      if (c.el && isVisible(c.el)) {
        primaryFormEl = c.el
        primaryFormSelector = c.sel
        break
      }
    }

    const sampleAttrAttrs = ['data-sample', 'data-preset', 'data-sample-key', 'data-demo'] as const
    let sampleBtnEl: Element | null = null
    let sampleButtonSelector: string | null = null
    for (const attr of sampleAttrAttrs) {
      const matches = Array.from(document.querySelectorAll(`[${attr}]`))
      const visibleMatch = matches.find((el) => isVisible(el))
      if (visibleMatch) {
        sampleBtnEl = visibleMatch
        sampleButtonSelector = buildSelector(visibleMatch, sampleAttrAttrs)
        break
      }
    }

    if (!sampleBtnEl) {
      const scopeRoot =
        primaryFormEl?.closest('#workbench, main, section') ?? primaryFormEl ?? document.querySelector('main')
      if (scopeRoot) {
        const nearbyButtons = Array.from(scopeRoot.querySelectorAll('button'))
        for (const btn of nearbyButtons) {
          if (!isVisible(btn)) continue
          if ((btn as HTMLButtonElement).type === 'submit' || btn.hasAttribute('data-primary-cta')) {
            continue
          }
          const txt = getVisibleText(btn)
          if (/\b(try\s+example|sample|example|preset)\b/i.test(txt)) {
            sampleBtnEl = btn
            sampleButtonSelector = buildSelector(btn, sampleAttrAttrs)
            break
          }
        }
      }
    }

    const ctaSelectors = [
      '[data-primary-cta]',
      '#tool-form button[type="submit"]',
      'main form button[type="submit"]',
      'form button[type="submit"]',
      '#tool-form button:not([data-sample]):not([data-preset]):not([data-sample-key]):not([data-demo])',
      '#tool-form button',
    ]
    let ctaEl: Element | null = null
    let primaryCtaSelector: string | null = null
    for (const sel of ctaSelectors) {
      const matches = Array.from(document.querySelectorAll(sel))
      const visibleCta = matches.find((el) => isVisible(el) && el !== sampleBtnEl)
      if (visibleCta) {
        ctaEl = visibleCta
        primaryCtaSelector = buildSelector(visibleCta, ['data-primary-cta'])
        if (primaryCtaSelector === 'button') {
          primaryCtaSelector = sel
        }
        break
      }
    }

    const seenTexts = new Set<string>()
    const microcopyTexts: string[] = []
    const pushText = (rawTxt: string | null | undefined) => {
      if (!rawTxt) return
      const clean = rawTxt.replace(/\s+/g, ' ').trim()
      if (!clean || seenTexts.has(clean)) return
      seenTexts.add(clean)
      microcopyTexts.push(clean)
    }

    const seenHeadingOrTab = new Set<string>()
    const headingOrTabTexts: string[] = []
    const pushHeadingOrTabText = (rawTxt: string | null | undefined) => {
      if (!rawTxt) return
      const clean = rawTxt.replace(/\s+/g, ' ').trim()
      if (!clean || seenHeadingOrTab.has(clean)) return
      seenHeadingOrTab.add(clean)
      headingOrTabTexts.push(clean)
    }

    const interactiveAndEmptyNodes = Array.from(
      document.querySelectorAll(
        'button:not([role="tab"]), [role="button"]:not([role="tab"]), input[type="submit"], input[type="button"], [data-empty-state]',
      ),
    )
    for (const node of interactiveAndEmptyNodes) {
      if (!isVisible(node)) continue
      if (node.tagName.toLowerCase() === 'input') {
        pushText((node as HTMLInputElement).value)
      } else {
        pushText(getVisibleText(node))
      }
    }

    const headingAndTabNodes = Array.from(
      document.querySelectorAll('h1, h2, h3, h4, [role="tab"]'),
    )
    for (const node of headingAndTabNodes) {
      if (!isVisible(node)) continue
      pushHeadingOrTabText(getVisibleText(node))
    }

    const inputsWithPlaceholder = Array.from(
      document.querySelectorAll('textarea[placeholder], input:not([type="hidden"])[placeholder]'),
    )
    for (const inp of inputsWithPlaceholder) {
      if (!isVisible(inp)) continue
      pushText(inp.getAttribute('placeholder'))
    }

    return {
      has_primary_form: Boolean(primaryFormSelector),
      primary_form_selector: primaryFormSelector,
      primary_cta_selector: primaryCtaSelector,
      sample_button_selector: sampleButtonSelector,
      sample_button_text: sampleBtnEl ? getVisibleText(sampleBtnEl) : null,
      cta_text: ctaEl ? getVisibleText(ctaEl) : null,
      visible_microcopy_texts: microcopyTexts,
      heading_or_tab_texts: headingOrTabTexts,
    }
  })

  const emptyState = normalizeEmptyScan(rawEmptyScan)
  const rawHeadingOrTab =
    rawEmptyScan &&
    typeof rawEmptyScan === 'object' &&
    Array.isArray((rawEmptyScan as { heading_or_tab_texts?: unknown }).heading_or_tab_texts)
      ? ((rawEmptyScan as { heading_or_tab_texts: unknown[] }).heading_or_tab_texts.filter(
          (t): t is string => typeof t === 'string' && t.trim().length > 0,
        ))
      : []

  const directFindings = detectSlopMicrocopy(emptyState.visible_microcopy_texts)
  const headingTabFindings = detectSlopMicrocopy(rawHeadingOrTab).filter(
    (f) => !HEADING_TAB_EXEMPT_TERMS.has(f.matched_term),
  )
  const seenFindingKey = new Set(directFindings.map((f) => `${f.normalized_text}|${f.matched_term}`))
  const slopFindings: MicrocopySlopFinding[] = [...directFindings]
  for (const hf of headingTabFindings) {
    const key = `${hf.normalized_text}|${hf.matched_term}`
    if (!seenFindingKey.has(key)) {
      seenFindingKey.add(key)
      slopFindings.push(hf)
    }
  }

  const baseSkippedResult = (
    verificationStatus: InteractionVerificationStatus,
    skippedReason: InteractionSkippedReason,
  ): FourStateInteractionProbeResult => ({
    route: opts.route,
    env,
    interaction_executed: false,
    verification_status: verificationStatus,
    skipped_reason: skippedReason,
    empty_state: emptyState,
    slop_microcopy_findings: slopFindings,
    sample_clicked: false,
    cta_clicked: false,
    during_frames: [],
    saw_loading_feedback: false,
    saw_cta_disabled_guard: false,
    deliverable_reached: false,
    error_banner_reached: false,
    false_ready_detected: false,
    t_action_to_feedback_ms: null,
    t_action_to_deliverable_ms: null,
  })

  if (!emptyState.has_primary_form || !emptyState.sample_button_selector) {
    return baseSkippedResult('not_evaluated', 'NO_INTERACTIVE_WORKBENCH')
  }

  if (env === 'production' && !opts.allowProdInteraction) {
    return baseSkippedResult('unverified', 'PROD_GUARD_STOPPED')
  }

  if (typeof opts.page.locator !== 'function') {
    return baseSkippedResult('unverified', 'LOCATOR_UNAVAILABLE')
  }

  if (!emptyState.primary_cta_selector) {
    return baseSkippedResult('unverified', 'CTA_NOT_FOUND')
  }

  let sampleClicked = false
  try {
    const rawSampleLoc = opts.page.locator(emptyState.sample_button_selector)
    const sampleLoc = typeof rawSampleLoc.first === 'function' ? rawSampleLoc.first() : rawSampleLoc
    await sampleLoc.click({ timeout: 2000 })
    sampleClicked = true
  } catch {
    // Fault-tolerant sample click: proceed to primary CTA probe
  }

  const tAction = Date.now()
  let ctaClicked = false
  try {
    const rawCtaLoc = opts.page.locator(emptyState.primary_cta_selector)
    const ctaLoc = typeof rawCtaLoc.first === 'function' ? rawCtaLoc.first() : rawCtaLoc
    await ctaLoc.click({ timeout: 2000 })
    ctaClicked = true
  } catch {
    return {
      ...baseSkippedResult('failed', 'CTA_CLICK_FAILED'),
      sample_clicked: sampleClicked,
    }
  }

  const duringFrames: DuringFrameSample[] = []
  for (let frameIndex = 0; frameIndex < maxDuringFrames; frameIndex += 1) {
    if (frameIndex > 0) {
      await waitInterval(opts.page, duringFrameIntervalMs)
    }

    const rawFrame = await opts.page.evaluate(() => {
      if (typeof document === 'undefined' || typeof window === 'undefined') {
        return {
          has_loading_indicator: false,
          loading_text: null,
          cta_disabled: false,
          has_deliverable: false,
          has_error_banner: false,
        }
      }

      const isVisible = (el: Element | null): boolean => {
        if (!el) return false
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        let cur: Element | null = el
        while (cur) {
          if (cur.hasAttribute('hidden')) return false
          const st = window.getComputedStyle(cur)
          if (
            !st ||
            st.display === 'none' ||
            st.visibility === 'hidden' ||
            (st.opacity !== '' && Number(st.opacity) === 0)
          ) {
            return false
          }
          if (
            cur !== el &&
            (st.overflow === 'hidden' ||
              st.overflow === 'clip' ||
              st.overflowX === 'hidden' ||
              st.overflowX === 'clip' ||
              st.overflowY === 'hidden' ||
              st.overflowY === 'clip')
          ) {
            const parentRect = cur.getBoundingClientRect()
            if (parentRect.width <= 0 || parentRect.height <= 0) return false
          }
          if (cur === document.body || cur === document.documentElement) break
          cur = cur.parentElement
        }
        return true
      }

      const getVisibleText = (node: Element | null): string => {
        if (!node) return ''
        const htmlEl = node as HTMLElement
        const raw = typeof htmlEl.innerText === 'string' ? htmlEl.innerText : (node.textContent ?? '')
        return raw.replace(/\s+/g, ' ').trim()
      }

      const loadingNodes = Array.from(
        document.querySelectorAll(
          '[aria-busy="true"], [role="progressbar"], [data-loading="true"], .animate-pulse, .skeleton, .spinner',
        ),
      ).filter((el) => isVisible(el))

      let loadingText: string | null = null
      for (const node of loadingNodes) {
        const txt = getVisibleText(node)
        if (txt) {
          loadingText = txt.slice(0, 120)
          break
        }
      }

      const ctaCandidates = Array.from(
        document.querySelectorAll(
          '[data-primary-cta], #tool-form button[type="submit"], main form button[type="submit"], form button[type="submit"], #tool-form button',
        ),
      )
      const ctaDisabled = ctaCandidates.some(
        (el) =>
          (el as HTMLButtonElement).disabled === true ||
          el.hasAttribute('disabled') ||
          el.getAttribute('aria-disabled') === 'true',
      )

      const deliverableNodes = Array.from(
        document.querySelectorAll('#analysis-result, [data-deliverable], [data-result]'),
      ).filter((el) => {
        if (!isVisible(el)) return false
        const txt = getVisibleText(el)
        return txt.length > 0 || el.children.length > 0
      })

      const errorNodes = Array.from(
        document.querySelectorAll('[role="alert"], [data-error]'),
      ).filter((el) => {
        if (!isVisible(el)) return false
        const txt = getVisibleText(el)
        return txt.length > 0
      })

      return {
        has_loading_indicator: loadingNodes.length > 0,
        loading_text: loadingText,
        cta_disabled: ctaDisabled,
        has_deliverable: deliverableNodes.length > 0,
        has_error_banner: errorNodes.length > 0,
      }
    })

    const sample = normalizeDuringFrame(rawFrame, frameIndex, Date.now() - tAction)
    duringFrames.push(sample)

    if ((sample.has_deliverable || sample.has_error_banner) && !sample.has_loading_indicator) {
      break
    }

    if (
      !hasExplicitMaxFrames &&
      frameIndex >= 5 &&
      !duringFrames.some(
        (f) => f.has_loading_indicator || f.cta_disabled || f.has_deliverable || f.has_error_banner,
      )
    ) {
      break
    }
  }

  const sawLoadingFeedback = duringFrames.some((f) => f.has_loading_indicator)
  const sawCtaDisabledGuard = duringFrames.some((f) => f.cta_disabled)
  const deliverableReached = duringFrames.some((f) => f.has_deliverable)
  const errorBannerReached = duringFrames.some((f) => f.has_error_banner)

  const lastFrame = duringFrames[duringFrames.length - 1]
  const stuckLoadingAtEnd = Boolean(lastFrame?.has_loading_indicator)
  const deadResponse = !sawLoadingFeedback && !deliverableReached && !errorBannerReached
  const falseReadyDetected = stuckLoadingAtEnd || deadResponse

  const firstFeedbackFrame = duringFrames.find(
    (f) => f.has_loading_indicator || f.cta_disabled || f.has_deliverable || f.has_error_banner,
  )
  const firstDeliverableFrame = duringFrames.find((f) => f.has_deliverable)

  let deliverableScreenshotPath: string | undefined
  if (opts.screenshotDir && (deliverableReached || errorBannerReached)) {
    mkdirSync(opts.screenshotDir, { recursive: true })
    const targetPath = join(opts.screenshotDir, `deliverable-${opts.slug || 'root'}.png`)
    await opts.page.screenshot({
      path: targetPath,
      animations: 'disabled',
    })
    deliverableScreenshotPath = targetPath
  }

  const verificationStatus: InteractionVerificationStatus =
    !falseReadyDetected && (deliverableReached || errorBannerReached) ? 'passed' : 'failed'

  return {
    route: opts.route,
    env,
    interaction_executed: true,
    verification_status: verificationStatus,
    empty_state: emptyState,
    slop_microcopy_findings: slopFindings,
    sample_clicked: sampleClicked,
    cta_clicked: ctaClicked,
    during_frames: duringFrames,
    saw_loading_feedback: sawLoadingFeedback,
    saw_cta_disabled_guard: sawCtaDisabledGuard,
    deliverable_reached: deliverableReached,
    error_banner_reached: errorBannerReached,
    false_ready_detected: falseReadyDetected,
    t_action_to_feedback_ms: firstFeedbackFrame ? firstFeedbackFrame.elapsed_ms : null,
    t_action_to_deliverable_ms: firstDeliverableFrame ? firstDeliverableFrame.elapsed_ms : null,
    ...(deliverableScreenshotPath ? { deliverable_screenshot_path: deliverableScreenshotPath } : {}),
  }
}
