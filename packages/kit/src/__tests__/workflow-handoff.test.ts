import { describe, expect, it } from 'vitest'
import {
  buildNextWorkflowStepUrl,
  renderNextWorkflowStepHtml,
  resolveNextWorkflowSteps,
  type WorkflowStepDefinition,
} from '../workflow-handoff.js'

describe('@aisaaskit/kit/workflow-handoff', () => {
  const steps: WorkflowStepDefinition[] = [
    {
      id: 'step_schema_fix',
      toToolId: 'schema_generator',
      hubSlug: 'seo-hub',
      title: 'Generate Missing FAQ Schema',
      description: 'Pre-fill your target URL and generate valid JSON-LD markup in one click.',
      ctaLabel: 'Generate Schema',
      targetUrl: '/tools/schema-generator',
      paramMapping: { url: 'target_url', artifactId: 'source_report' },
      requiresPro: false,
      when: { maxScore: 85, onlyWhenIssuesFound: true },
    },
    {
      id: 'step_sister_site',
      toToolId: 'speed_monitor',
      hubSlug: 'seo-hub',
      title: 'Set Up Weekly Speed Patrol',
      description: 'Track Core Web Vitals regressions automatically on our sister tool.',
      ctaLabel: 'Open Speed Patrol',
      targetUrl: 'https://speed.seohub.example/audit',
      paramMapping: { url: 'url' },
      requiresPro: true,
      badge: 'Pro',
      when: { minScore: 50 },
    },
    {
      id: 'step_self',
      toToolId: 'seo_checker',
      title: 'Re-run Self',
      description: 'Should be excluded when fromToolId matches.',
      targetUrl: '/tools/seo-checker',
      when: { excludeSelfToolId: true },
    },
  ]

  it('builds safe handoff URLs with param mapping, clamping, UTM attribution, and origin allowlist', () => {
    const relHref = buildNextWorkflowStepUrl(steps[0], {
      fromToolId: 'seo_checker',
      artifactId: 'shr_99',
      inputs: { url: 'https://merchant.example/pricing' },
    })
    const parsed = new URL(relHref, 'https://seohub.example')
    expect(parsed.pathname).toBe('/tools/schema-generator')
    expect(parsed.searchParams.get('target_url')).toBe('https://merchant.example/pricing')
    expect(parsed.searchParams.get('source_report')).toBe('shr_99')
    expect(parsed.searchParams.get('from_tool')).toBe('seo_checker')
    expect(parsed.searchParams.get('utm_source')).toBe('internal_handoff')
    expect(parsed.searchParams.get('utm_medium')).toBe('next_workflow_step')
    expect(parsed.searchParams.get('utm_campaign')).toBe('seo-hub')

    // Rejects untrusted external origin unless allowlisted
    expect(() =>
      buildNextWorkflowStepUrl(steps[1], {
        fromToolId: 'seo_checker',
        inputs: { url: 'https://merchant.example' },
      }),
    ).toThrow(/origin|allowlist|untrusted/i)

    // Allows explicitly allowlisted hub origin
    const allowedHref = buildNextWorkflowStepUrl(
      steps[1],
      {
        fromToolId: 'seo_checker',
        inputs: { url: 'https://merchant.example' },
      },
      { allowedOrigins: ['https://speed.seohub.example'] },
    )
    expect(allowedHref).toContain('https://speed.seohub.example/audit?')
    expect(allowedHref).toContain('from_tool=seo_checker')

    // Blocks javascript: scheme
    expect(() =>
      buildNextWorkflowStepUrl(
        {
          id: 'xss',
          toToolId: 'evil',
          title: 'XSS',
          description: 'Bad',
          targetUrl: 'javascript:alert(1)',
        },
        { fromToolId: 'seo_checker' },
      ),
    ).toThrow(/url|scheme|protocol/i)

    // Clamps oversized query params
    const clampedHref = buildNextWorkflowStepUrl(
      steps[0],
      { fromToolId: 'seo_checker', inputs: { url: 'a'.repeat(1000) } },
      { maxParamLength: 64 },
    )
    const clampedParsed = new URL(clampedHref, 'https://seohub.example')
    expect(clampedParsed.searchParams.get('target_url')?.length).toBe(64)
  })

  it('filters steps by score/issues/self predicates and renders accessible SSR HTML', () => {
    const resolved = resolveNextWorkflowSteps(
      steps,
      {
        fromToolId: 'seo_checker',
        score: 72,
        issuesCount: 3,
        inputs: { url: 'https://merchant.example' },
      },
      { allowedOrigins: ['https://speed.seohub.example'] },
    )

    expect(resolved.map((s) => s.id)).toEqual(['step_schema_fix', 'step_sister_site'])
    expect(resolved[0].trackingProps).toEqual({
      from_tool: 'seo_checker',
      to_tool: 'schema_generator',
      hub_slug: 'seo-hub',
      requires_pro: false,
    })

    // High score + 0 issues filters out step_schema_fix
    const highScore = resolveNextWorkflowSteps(
      steps,
      {
        fromToolId: 'seo_checker',
        score: 96,
        issuesCount: 0,
        inputs: { url: 'https://merchant.example' },
      },
      { allowedOrigins: ['https://speed.seohub.example'] },
    )
    expect(highScore.map((s) => s.id)).toEqual(['step_sister_site'])

    // SSR HTML helper
    const html = renderNextWorkflowStepHtml(
      steps,
      {
        fromToolId: 'seo_checker',
        score: 72,
        issuesCount: 2,
        inputs: { url: 'https://merchant.example' },
      },
      { allowedOrigins: ['https://speed.seohub.example'] },
    )
    expect(html).toContain('Generate Missing FAQ Schema')
    expect(html).toContain('data-track="workflow_next_step_clicked"')
    expect(html).toContain('from_tool=seo_checker')
  })
})
