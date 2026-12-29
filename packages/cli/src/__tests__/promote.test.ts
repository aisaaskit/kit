import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  analyzePromotionGap,
  buildTrackedUrl,
  computePromotionRoi,
  generatePromotionKit,
  handleMcpRpcMessage,
  resolvePromoteAppContext,
  runCli,
  runPromoteRadar,
} from '../index.js'
import { normalizeDistributionChannel } from '../services/growth/index.js'

const tempDirs: string[] = []
function makeTempApp(meta: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'aisaas-promote-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'aisaas.json'), JSON.stringify(meta, null, 2), 'utf8')
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('aisaas growth promote (kit, radar, gap, roi) & MCP exposure', () => {
  it('generates multi-channel launch kit with standardized UTM links and 280-char safe X thread', async () => {
    const dir = makeTempApp({
      project_id: 'dtcshield',
      name: 'DTCShield',
      domain: 'dtcshield.com',
      site_type: 'ai_tool',
      description: 'FDA & Meta Health compliance checker for Shopify supplement brands.',
    })

    const res = await runCli([
      'growth',
      'promote',
      'kit',
      '--dir',
      dir,
      '--campaign',
      'q1-launch',
      '--channels',
      'directory,x,reddit,producthunt,newsletter',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = parsed.data as ReturnType<typeof generatePromotionKit>
    expect(data.app_id).toBe('dtcshield')
    expect(data.campaign).toBe('q1-launch')
    expect(data.utm_links.x).toContain('utm_source=x')
    expect(data.utm_links.x).toContain('utm_campaign=q1-launch')
    expect(data.utm_links.reddit).toContain('utm_source=reddit')

    const xThread = data.assets.x_thread as {
      approval_required: string
      tweets: Array<{ within_280: boolean; text: string }>
    }
    expect(xThread.approval_required).toBe('A4_HUMAN')
    expect(xThread.tweets.length).toBe(3)
    expect(xThread.tweets.every((t) => t.within_280)).toBe(true)

    const dirCard = data.assets.directory_card as { short_tagline_60: string; submitted_url: string }
    expect(dirCard.short_tagline_60.length).toBeLessThanOrEqual(60)
    expect(dirCard.submitted_url).toContain('utm_source=directory')
  })

  it('scores high-intent fresh help threads above generic noise and enforces A4 reply drafts', async () => {
    const app = resolvePromoteAppContext({
      appId: 'dtcshield',
      explicitUrl: 'https://dtcshield.com',
      explicitSiteType: 'ai_tool',
    })
    const nowMs = Date.parse('2026-12-22T00:00:00.000Z')
    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('hn.algolia.com')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                objectID: '101',
                title: 'Looking for a fast alternative to manual Shopify FDA compliance audits?',
                points: 42,
                num_comments: 6,
                created_at: '2026-12-21T12:00:00.000Z',
              },
              {
                objectID: '102',
                title: 'Shopify compliance roundup 2024',
                points: 5,
                num_comments: 80,
                created_at: '2024-01-01T00:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('api.github.com')) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ data: { children: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const report = await runPromoteRadar({
      app,
      query: 'shopify compliance',
      days: 14,
      limit: 5,
      nowMs,
      fetchImpl: mockFetch as typeof fetch,
    })

    expect(report.opportunities.length).toBeGreaterThanOrEqual(2)
    expect(report.opportunities[0].title).toContain('Looking for a fast alternative')
    expect(report.opportunities[0].intent_score).toBeGreaterThan(report.opportunities[1].intent_score)
    expect(report.opportunities[0].approval_required).toBe('A4_HUMAN')
    expect(report.opportunities[0].tracked_landing_url).toContain('utm_source=hackernews')
    expect(report.opportunities[0].reply_draft).toContain('Full disclosure')
  })

  it('diffs directory gaps by site type and detects dead backlinks when --verify is enabled', async () => {
    const app = resolvePromoteAppContext({
      appId: 'dtcshield',
      explicitUrl: 'https://dtcshield.com',
      explicitSiteType: 'ai_tool',
    })

    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('saashub')) return new Response('', { status: 200 })
      return new Response('', { status: 404 })
    }

    const gap = await analyzePromotionGap({
      app,
      existingAssets: [
        {
          channel: 'directory',
          target_name: 'SaaSHub',
          listing_url: 'https://www.saashub.com/dtcshield',
          status: 'live',
        },
        {
          kind: 'outreach',
          channel: 'gmail',
          title: 'Cold Outreach Batch 3',
          url: 'https://dtcshield.com/r',
          status: 'submitted',
        },
        {
          channel: 'directory',
          target_name: 'Old Dead Dir',
          listing_url: 'https://dead-dir.example.com/dtcshield',
          status: 'submitted',
        },
      ],
      verifyLinks: true,
      fetchImpl: mockFetch as typeof fetch,
    })

    expect(gap.missing_targets.some((t) => t.id === 'saashub')).toBe(false)
    expect(gap.missing_targets.some((t) => t.id === 'alternativeto')).toBe(true)
    expect(gap.missing_targets.some((t) => t.id === 'itch-io')).toBe(false) // game_portal excluded
    expect(gap.dead_links_count).toBeGreaterThanOrEqual(1)
    expect(gap.dead_links?.some((d) => d.target_name === 'Old Dead Dir')).toBe(true)
  })

  it('parses real aisaas.config.ts production domain and ai_tool type automatically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aisaas-promote-cfg-'))
    tempDirs.push(dir)
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      `export const aisaasConfig = {
  projectId: 'dtcshield',
  name: 'DTCShield',
  domains: { production: 'https://dtcshield.com' },
  ai: { provider: 'openrouter' },
  billing: { provider: 'paddle' },
} as const`,
      'utf8',
    )
    const app = resolvePromoteAppContext({ projectDir: dir, appId: 'dtcshield' })
    expect(app.base_url).toBe('https://dtcshield.com')
    expect(app.site_type).toBe('ai_tool')
    expect(app.pricing_url).toBe('https://dtcshield.com/pricing')
  })

  it('computes channel ROI/RPV recommendations and surfaces UTM blind spots via mock Dashboard', async () => {
    const roi = computePromotionRoi({
      appId: 'dtcshield',
      windowDays: 14,
      channels: [
        { channel: 'direct', visitors: 200, conversions: 10 },
        { channel: 'social', visitors: 80, conversions: 20 },
        { channel: 'referral', visitors: 60, conversions: 0 },
      ],
      distributions: [],
      totalRevenueUsd: 150,
      totalAiCostUsd: 12.5,
    })

    expect(roi.summary.net_margin_usd).toBe(137.5)
    expect(roi.channels[0].channel).toBe('social')
    expect(roi.channels[0].recommendation).toBe('SCALE')
    const referral = roi.channels.find((c) => c.channel === 'referral')
    expect(referral?.recommendation).toBe('PRUNE')
    expect(roi.blind_spots.some((b) => b.includes('Direct traffic'))).toBe(true)
    expect(roi.blind_spots.some((b) => b.includes('No external distribution'))).toBe(true)

    // End-to-end CLI `promote roi` against an ephemeral local mock Dashboard
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.includes('/breakdown')) {
        res.end(JSON.stringify({ rows: [{ channel: 'social', visitors: 50, conversions: 10 }] }))
      } else if (req.url?.includes('/distributions')) {
        res.end(JSON.stringify({ assets: [{ channel: 'directory', target_name: 'SaaSHub', status: 'live' }] }))
      } else if (req.url?.includes('/revenue')) {
        res.end(JSON.stringify({ total_revenue_usd: 98, ai_usage_cost_usd: 8 }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found' }))
      }
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const addr = server.address() as { port: number }
    try {
      const cliRes = await runCli([
        'growth',
        'promote',
        'roi',
        '--project',
        'dtcshield',
        '--env',
        'production',
        '--days',
        '14',
        '--url',
        `http://127.0.0.1:${addr.port}`,
        '--token',
        'test-tok',
        '--json',
      ])
      expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
      const body = JSON.parse(cliRes.stdout).data as {
        summary: { total_revenue_usd: number; net_margin_usd: number; tracked_distributions: number }
      }
      expect(body.summary.total_revenue_usd).toBe(98)
      expect(body.summary.net_margin_usd).toBe(90)
      expect(body.summary.tracked_distributions).toBe(1)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('exposes promote tools in progressive schema and read-only MCP tools/list + tools/call', async () => {
    const schemaRes = await runCli(['schema', 'growth promote', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaData = JSON.parse(schemaRes.stdout).data as { commands: Array<{ id: string }> }
    expect(schemaData.commands.map((c) => c.id).sort()).toEqual([
      'growth.promote.gap',
      'growth.promote.kit',
      'growth.promote.mcp-registry',
      'growth.promote.radar',
      'growth.promote.roi',
    ])

    const dir = makeTempApp({ project_id: 'demo-tool', name: 'DemoTool', domain: 'demotool.io' })
    const mcpRes = await handleMcpRpcMessage(
      {
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: {
          name: 'aisaas_growth_promote_kit',
          arguments: { dir, campaign: 'mcp-test' },
        },
      },
      { cwd: dir, runCliFn: runCli },
    )
    const callResult = mcpRes?.result as { isError: boolean; content: Array<{ text: string }> }
    expect(callResult.isError).toBe(false)
    expect(callResult.content[0].text).toContain('utm_campaign=mcp-test')

    // Helper sanity check
    expect(
      buildTrackedUrl('https://example.com', { source: 'x', medium: 'social', campaign: 'Launch V1!' }),
    ).toBe('https://example.com/?utm_source=x&utm_medium=social&utm_campaign=launch-v1')
  })

  it('activates MCP and extension catalog targets conditionally and normalizes distribution channels', async () => {
    // Without MCP or extension signals, conditional targets stay excluded
    const plainApp = resolvePromoteAppContext({
      appId: 'plaintool',
      explicitUrl: 'https://plaintool.app',
      explicitSiteType: 'tool',
    })
    const plainGap = await analyzePromotionGap({ app: plainApp, existingAssets: [] })
    const plainIds = plainGap.missing_targets.map((t) => t.id)
    expect(plainIds).toContain('uneed')
    expect(plainIds).toContain('saasearch')
    expect(plainIds).toContain('firstindexed')
    expect(plainIds).not.toContain('glama-mcp')
    expect(plainIds).not.toContain('official-mcp-registry')
    expect(plainIds).not.toContain('mcptry')
    expect(plainIds).not.toContain('extensionlaunch')

    // With MCP + extension assets, conditional targets activate and match accurately
    const mcpExtGap = await analyzePromotionGap({
      app: plainApp,
      existingAssets: [
        {
          kind: 'store_extension',
          channel: 'chrome_web_store',
          title: 'PlainTool Chrome Extension',
          url: 'https://chromewebstore.google.com/detail/abc',
          status: 'live',
        },
        {
          kind: 'directory',
          channel: 'directory',
          title: 'Glama MCP Directory',
          url: 'https://glama.ai/mcp/servers/plaintool',
          status: 'live',
        },
        {
          kind: 'directory',
          channel: 'directory',
          title: 'mcptry',
          url: 'https://mcptry.com/servers/app.plaintool/plaintool',
          status: 'live',
        },
      ],
    })
    const matchedIds = mcpExtGap.matched_targets.map((t) => t.id)
    const missingIds = mcpExtGap.missing_targets.map((t) => t.id)
    expect(matchedIds).toContain('glama-mcp')
    expect(matchedIds).toContain('mcptry')
    expect(missingIds).toContain('official-mcp-registry')
    expect(missingIds).toContain('extensionlaunch')

    // Channel alias normalization
    expect(normalizeDistributionChannel('chrome-web-store')).toBe('chrome_web_store')
    expect(normalizeDistributionChannel('CWS')).toBe('chrome_web_store')
    expect(normalizeDistributionChannel('github')).toBe('github_pr')
    expect(normalizeDistributionChannel('product-hunt')).toBe('producthunt')
    expect(normalizeDistributionChannel('show-hn')).toBe('hackernews')
    expect(normalizeDistributionChannel('Twitter')).toBe('x')
    expect(normalizeDistributionChannel('directory')).toBe('directory')
  })
})
