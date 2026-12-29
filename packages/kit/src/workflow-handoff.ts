import { AisaasError } from '@aisaaskit/core'
import { z } from 'zod'

/**
 * `@aisaaskit/kit/workflow-handoff` — Same-persona cross-tool "Next Workflow Step"
 * handoff builder & SSR renderer.
 *
 * Pre-fills inputs across tools in the same hub/persona cluster, enforces strict
 * URL & origin allowlisting, appends internal attribution UTM parameters, and
 * emits structured tracking payloads (`workflow_next_step_clicked`).
 */

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const DEFAULT_MAX_PARAM_LENGTH = 512

export const WorkflowStepParamMappingSchema = z.record(
  z.string().trim().min(1).max(64),
  z.string().trim().min(1).max(64),
)

export type WorkflowStepParamMapping = z.infer<typeof WorkflowStepParamMappingSchema>

export const WorkflowStepWhenSchema = z.object({
  minScore: z.number().min(0).max(100).optional(),
  maxScore: z.number().min(0).max(100).optional(),
  onlyWhenIssuesFound: z.boolean().optional(),
  excludeSelfToolId: z.boolean().optional(),
})

export type WorkflowStepWhen = z.infer<typeof WorkflowStepWhenSchema>

export const WorkflowStepDefinitionSchema = z.object({
  id: z.string().trim().min(1, 'step id is required').max(64),
  toToolId: z.string().trim().min(1, 'toToolId is required').max(64),
  hubSlug: z.string().trim().min(1).max(64).optional(),
  title: z.string().trim().min(1, 'title is required').max(120),
  description: z.string().trim().min(1, 'description is required').max(280),
  ctaLabel: z.string().trim().min(1).max(60).default('Continue'),
  targetUrl: z.string().trim().min(1, 'targetUrl is required').max(512),
  paramMapping: WorkflowStepParamMappingSchema.default({}),
  requiresPro: z.boolean().default(false),
  badge: z.string().trim().min(1).max(32).optional(),
  when: WorkflowStepWhenSchema.optional(),
})

export type WorkflowStepDefinition = z.input<typeof WorkflowStepDefinitionSchema>

export interface WorkflowHandoffContext {
  fromToolId: string
  inputs?: Record<string, string | number | boolean | null | undefined>
  score?: number | null
  issuesCount?: number | null
  artifactId?: string | null
}

export interface BuildNextWorkflowStepUrlOptions {
  allowedOrigins?: readonly string[]
  currentOrigin?: string
  utmSource?: string
  utmMedium?: string
  maxParamLength?: number
}

export interface ResolvedWorkflowStep {
  id: string
  toToolId: string
  hubSlug: string | null
  title: string
  description: string
  ctaLabel: string
  badge: string | null
  requiresPro: boolean
  href: string
  trackingProps: {
    from_tool: string
    to_tool: string
    hub_slug: string | null
    requires_pro: boolean
  }
}

export interface RenderNextWorkflowStepHtmlOptions extends BuildNextWorkflowStepUrlOptions {
  heading?: string
  subtitle?: string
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

function normalizeAllowedOrigins(
  allowedOrigins?: readonly string[],
  currentOrigin?: string,
): Set<string> {
  const out = new Set<string>()
  const candidates = [...(allowedOrigins ?? []), ...(currentOrigin ? [currentOrigin] : [])]
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    try {
      const parsed = new URL(raw.trim())
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.add(parsed.origin.toLowerCase())
      }
    } catch {
      // ignore invalid origin entries
    }
  }
  return out
}

/**
 * Builds a safe, pre-filled cross-tool handoff URL with param clamping and
 * internal UTM attribution. Rejects dangerous schemes and non-allowlisted
 * external origins.
 */
export function buildNextWorkflowStepUrl(
  step: WorkflowStepDefinition,
  context: WorkflowHandoffContext,
  opts: BuildNextWorkflowStepUrlOptions = {},
): string {
  const parsedStep = WorkflowStepDefinitionSchema.parse(step)
  const rawTarget = parsedStep.targetUrl.trim()

  if (!rawTarget || CONTROL_CHAR_RE.test(rawTarget) || rawTarget.includes('\\')) {
    throw new AisaasError('VALIDATION_ERROR', `Invalid workflow step targetUrl: "${rawTarget}"`)
  }
  if (rawTarget.startsWith('//')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Protocol-relative workflow step URLs are not allowed: "${rawTarget}"`,
    )
  }

  const isRelative = rawTarget.startsWith('/')
  let targetUrl: URL

  if (isRelative) {
    try {
      targetUrl = new URL(rawTarget, 'https://hub.internal')
    } catch {
      throw new AisaasError('VALIDATION_ERROR', `Malformed relative targetUrl: "${rawTarget}"`)
    }
    if (targetUrl.origin !== 'https://hub.internal') {
      throw new AisaasError('VALIDATION_ERROR', `Invalid relative targetUrl: "${rawTarget}"`)
    }
  } else {
    try {
      targetUrl = new URL(rawTarget)
    } catch {
      throw new AisaasError('VALIDATION_ERROR', `Invalid workflow step targetUrl: "${rawTarget}"`)
    }
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Unsupported URL scheme "${targetUrl.protocol}" in workflow step targetUrl.`,
      )
    }
    const allowed = normalizeAllowedOrigins(opts.allowedOrigins, opts.currentOrigin)
    if (!allowed.has(targetUrl.origin.toLowerCase())) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Untrusted external origin "${targetUrl.origin}" is not in allowedOrigins.`,
      )
    }
  }

  const maxParamLength =
    typeof opts.maxParamLength === 'number' &&
    Number.isFinite(opts.maxParamLength) &&
    opts.maxParamLength > 0
      ? Math.floor(opts.maxParamLength)
      : DEFAULT_MAX_PARAM_LENGTH

  const inputs = context.inputs ?? {}
  for (const [contextKey, queryParam] of Object.entries(parsedStep.paramMapping)) {
    const rawValue =
      inputs[contextKey] !== undefined
        ? inputs[contextKey]
        : contextKey === 'artifactId'
          ? context.artifactId
          : undefined
    if (rawValue === null || rawValue === undefined) continue
    const strValue = String(rawValue).trim()
    if (!strValue) continue
    targetUrl.searchParams.set(queryParam, strValue.slice(0, maxParamLength))
  }

  const fromTool = context.fromToolId.trim()
  if (fromTool) {
    targetUrl.searchParams.set('from_tool', fromTool.slice(0, 64))
  }
  targetUrl.searchParams.set('utm_source', (opts.utmSource ?? 'internal_handoff').trim())
  targetUrl.searchParams.set('utm_medium', (opts.utmMedium ?? 'next_workflow_step').trim())
  targetUrl.searchParams.set('utm_campaign', parsedStep.hubSlug ?? parsedStep.id)

  if (isRelative) {
    return `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`
  }
  return targetUrl.toString()
}

/**
 * Evaluates step `when` predicates against current tool run context and returns
 * resolved handoff cards with safe URLs and standardized tracking props.
 */
export function resolveNextWorkflowSteps(
  steps: readonly WorkflowStepDefinition[],
  context: WorkflowHandoffContext,
  opts: BuildNextWorkflowStepUrlOptions = {},
): ResolvedWorkflowStep[] {
  const resolved: ResolvedWorkflowStep[] = []
  const fromTool = context.fromToolId.trim()

  for (const rawStep of steps) {
    const parsed = WorkflowStepDefinitionSchema.parse(rawStep)
    const when = parsed.when

    const excludeSelf = when?.excludeSelfToolId ?? true
    if (excludeSelf && fromTool && parsed.toToolId === fromTool) {
      continue
    }

    if (typeof when?.minScore === 'number') {
      if (typeof context.score !== 'number' || context.score < when.minScore) {
        continue
      }
    }

    if (typeof when?.maxScore === 'number') {
      if (typeof context.score !== 'number' || context.score > when.maxScore) {
        continue
      }
    }

    if (when?.onlyWhenIssuesFound === true) {
      if (typeof context.issuesCount !== 'number' || context.issuesCount <= 0) {
        continue
      }
    }

    const href = buildNextWorkflowStepUrl(parsed, context, opts)
    resolved.push({
      id: parsed.id,
      toToolId: parsed.toToolId,
      hubSlug: parsed.hubSlug ?? null,
      title: parsed.title,
      description: parsed.description,
      ctaLabel: parsed.ctaLabel,
      badge: parsed.badge ?? (parsed.requiresPro ? 'Pro' : null),
      requiresPro: parsed.requiresPro,
      href,
      trackingProps: {
        from_tool: fromTool,
        to_tool: parsed.toToolId,
        hub_slug: parsed.hubSlug ?? null,
        requires_pro: parsed.requiresPro,
      },
    })
  }

  return resolved
}

/**
 * Framework-agnostic accessible HTML section for SSR / static tool pages
 * (bottom block of a Verdict-First Deliverable).
 */
export function renderNextWorkflowStepHtml(
  steps: readonly WorkflowStepDefinition[],
  context: WorkflowHandoffContext,
  opts: RenderNextWorkflowStepHtmlOptions = {},
): string {
  const resolved = resolveNextWorkflowSteps(steps, context, opts)
  if (resolved.length === 0) return ''

  const heading = escapeHtml(opts.heading?.trim() || 'Next Workflow Step')
  const subtitle = opts.subtitle?.trim()
    ? `<p style="margin:4px 0 0;font-size:13px;color:#52525b;">${escapeHtml(opts.subtitle.trim())}</p>`
    : ''

  const cardsHtml = resolved
    .map((step) => {
      const badgeHtml = step.badge
        ? `<span style="display:inline-block;padding:2px 8px;border-radius:9999px;font-size:11px;font-weight:600;background:#f4f4f5;color:#18181b;border:1px solid #e4e4e7;">${escapeHtml(step.badge)}</span>`
        : ''
      return `<article style="display:flex;flex-direction:column;justify-content:space-between;gap:12px;padding:16px;border-radius:10px;border:1px solid #e4e4e7;background:#ffffff;">
  <div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <h3 style="margin:0;font-size:14px;font-weight:600;color:#09090b;">${escapeHtml(step.title)}</h3>
      ${badgeHtml}
    </div>
    <p style="margin:6px 0 0;font-size:13px;line-height:1.5;color:#52525b;">${escapeHtml(step.description)}</p>
  </div>
  <div>
    <a href="${escapeHtml(step.href)}" data-track="workflow_next_step_clicked" data-from-tool="${escapeHtml(step.trackingProps.from_tool)}" data-to-tool="${escapeHtml(step.trackingProps.to_tool)}" style="display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border-radius:8px;background:#09090b;color:#ffffff;font-size:13px;font-weight:600;text-decoration:none;">${escapeHtml(step.ctaLabel)} &rarr;</a>
  </div>
</article>`
    })
    .join('\n')

  return `<section aria-label="${heading}" data-workflow-handoff="true" style="margin-top:20px;padding:16px;border-radius:12px;border:1px solid #e4e4e7;background:#fafafa;">
  <header style="margin-bottom:12px;">
    <h2 style="margin:0;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#3f3f46;">${heading}</h2>
    ${subtitle}
  </header>
  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;">
    ${cardsHtml}
  </div>
</section>`
}
