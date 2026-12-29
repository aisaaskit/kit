import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCliRuntime } from '../index.js'
import { resolvePromoteAppContext } from '../services/growth/promote.js'
import { analyzePricingParity, discoverSitemapPaths, parseSitemapXml, runMcpComplianceProbe } from '../services/project/qa/index.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('v0.3.10 CLI growth & QA enhancements', () => {
  it('parseSitemapXml extracts same-origin HTML paths and ignores assets & external hosts', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://anglecue.app/</loc></url>
  <url><loc>https://anglecue.app/developers</loc></url>
  <url><loc>https://anglecue.app/assets/anglecue-chrome-extension.zip</loc></url>
  <url><loc>https://other.example/page</loc></url>
  <url><loc>https://anglecue.app/developers</loc></url>
</urlset>`
    const parsed = parseSitemapXml(xml, 'https://anglecue.app')
    expect(parsed.isIndex).toBe(false)
    expect(parsed.paths).toEqual(['/', '/developers'])
  })

  it('discoverSitemapPaths expands sitemapindex 1 level deep and enforces maxPages', async () => {
    const indexXml = `<sitemapindex><sitemap><loc>https://anglecue.app/sitemap-a.xml</loc></sitemap></sitemapindex>`
    const childXml = `<urlset><url><loc>https://anglecue.app/</loc></url><url><loc>https://anglecue.app/pricing</loc></url><url><loc>https://anglecue.app/developers</loc></url></urlset>`
    const mockFetch = (async (url: string | URL) => {
      const s = String(url)
      if (s.endsWith('/sitemap.xml')) return new Response(indexXml, { status: 200 })
      if (s.endsWith('/sitemap-a.xml')) return new Response(childXml, { status: 200 })
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const res = await discoverSitemapPaths(true, 'https://anglecue.app', '/tmp', 2, mockFetch)
    expect(res.sitemapUrl).toBe('https://anglecue.app/sitemap.xml')
    expect(res.discoveredCount).toBe(3)
    expect(res.paths).toEqual(['/', '/pricing'])
  })

  it('runMcpComplianceProbe passes compliant Streamable HTTP server and fails on notifications/initialized with id error', async () => {
    const makeFetch = (failNotifWithId: boolean): typeof fetch =>
      (async (_url, init) => {
        const msg = JSON.parse(String(init?.body ?? '{}')) as { id?: unknown; method?: string }
        if (msg.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'anglecue-mcp', version: '1.1.0' } },
          })
        }
        if (msg.method === 'notifications/initialized') {
          if (msg.id === undefined) return new Response(null, { status: 202 })
          if (failNotifWithId) {
            return Response.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
          }
          return Response.json({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
        if (msg.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'extract_transcript' }] } })
        }
        if (msg.method === 'prompts/list') return Response.json({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } })
        if (msg.method === 'resources/list') return Response.json({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } })
        if (msg.method === 'resources/templates/list') return Response.json({ jsonrpc: '2.0', id: msg.id, result: { resourceTemplates: [] } })
        if (msg.method === 'ping') return Response.json({ jsonrpc: '2.0', id: msg.id, result: {} })
        if (msg.method === 'tools/call') {
          return Response.json({
            jsonrpc: '2.0',
            id: msg.id,
            result: { isError: true, content: [{ type: 'text', text: '{"error":"api_key_required","get_api_key_url":"https://anglecue.app/developers"}' }] },
          })
        }
        return Response.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
      }) as typeof fetch

    const okReport = await runMcpComplianceProbe('https://anglecue.app/api/mcp', { fetchImpl: makeFetch(false) })
    expect(okReport.passed).toBe(true)
    expect(okReport.server_name).toBe('anglecue-mcp')
    expect(okReport.tools).toEqual(['extract_transcript'])
    expect(okReport.checks.find((c) => c.id === 'mcp.unauth_tool_call')?.details?.auth_guide_url_detected).toBe(true)

    const badReport = await runMcpComplianceProbe('https://anglecue.app/api/mcp', { fetchImpl: makeFetch(true) })
    expect(badReport.passed).toBe(false)
    expect(badReport.checks.find((c) => c.id === 'mcp.notification_with_id')?.passed).toBe(false)
  })

  it('resolvePromoteAppContext resolves linked domain from apps.json instead of *.example.com', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-promote-link-'))
    tempDirs.push(tmp)
    const prevHome = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_HOME_DIR = tmp
    try {
      const cfgDir = join(tmp, '.config', 'aisaas')
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(
        join(cfgDir, 'apps.json'),
        JSON.stringify({
          schema_version: 1,
          apps: {
            anglecue: {
              app_id: 'anglecue',
              name: 'AngleCue',
              domain: 'anglecue.app',
              local_dir: null,
            },
          },
        }),
      )
      const ctx = resolvePromoteAppContext({ appId: 'anglecue', projectDir: tmp })
      expect(ctx.domain).toBe('anglecue.app')
      expect(ctx.base_url).toBe('https://anglecue.app')
      expect(ctx.name).toBe('AngleCue')
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
    }
  })

  it('registers project.qa.mcp, project.qa.pricing_parity, growth.distribution.delete, and growth.distribution.sync_prs in CLI runtime', () => {
    const { registry } = createCliRuntime({ cwd: '/tmp' })
    const ids = new Set(registry.listAll().map((c) => c.spec.id))
    expect(ids.has('project.qa.mcp')).toBe(true)
    expect(ids.has('project.qa.pricing_parity')).toBe(true)
    expect(ids.has('growth.distribution.delete')).toBe(true)
    expect(ids.has('growth.distribution.sync_prs')).toBe(true)
  })

  it('analyzePricingParity catches /pricing Free "–" vs /developers free API key drift and passes when aligned', () => {
    const drifted = analyzePricingParity('https://anglecue.app', [
      {
        path: '/pricing',
        url: 'https://anglecue.app/pricing',
        status_code: 200,
        html: '<table><tr><th>REST API v1 &amp; Hosted MCP Server</th><td>–</td><td>Included</td></tr></table><p>Transcript Lite $7.99/month</p>',
      },
      {
        path: '/developers',
        url: 'https://anglecue.app/developers',
        status_code: 200,
        html: '<p>Sign in with Google for an instant free API key (15/day). Upgrade to Transcript Lite ($7.99/mo).</p>',
      },
    ])
    expect(drifted.passed).toBe(false)
    expect(drifted.findings.some((f) => f.id === 'parity.free_api_key_mismatch')).toBe(true)

    const aligned = analyzePricingParity('https://anglecue.app', [
      {
        path: '/pricing',
        url: 'https://anglecue.app/pricing',
        status_code: 200,
        html: '<table><tr><th>REST API v1 &amp; Hosted MCP Server</th><td>Free API key (15/day, free sign-in)</td><td>Included</td></tr></table><p>Transcript Lite $7.99/month</p>',
      },
      {
        path: '/developers',
        url: 'https://anglecue.app/developers',
        status_code: 200,
        html: '<p>Sign in with Google for an instant free API key (15/day). Upgrade to Transcript Lite ($7.99/mo).</p>',
      },
    ])
    expect(aligned.passed).toBe(true)
    expect(aligned.findings).toHaveLength(0)
  })
})
