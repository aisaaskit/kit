import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { formatHuman } from '../core/format.js'
import {
  auditHtmlDocument,
  auditProjectSeoGeo,
  buildSeoMatrixSiteRow,
  detectIndexNowKeyInDirs,
  executeIndexNowPush,
  inspectLlmsTxtContent,
  inspectRobotsAiCrawlerPolicy,
  probeLiveSiteSeoSignals,
  runCli,
  sanitizeBingErrorMessage,
  summarizeSeoMatrix,
} from '../index.js'

const tempDirs: string[] = []
const activeServers: Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startTestServer(
  handler: RequestListener,
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  activeServers.push(server)
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
  return { server, url: `http://127.0.0.1:${addr.port}` }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>((r) => srv.close(() => r()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('2025-2026 SEO/GEO Audit Gates (auditHtmlDocument, auditProjectSeoGeo, qa seo --url)', () => {
  const fillerWords = Array.from({ length: 75 }, (_, i) => `keyword${i}`).join(' ')

  it('evaluates all 6 new 2025-2026 SEO/GEO gates on HTML + robots.txt + llms.txt + sitemap.xml', () => {
    const fullHtml = `<!doctype html>
<html lang="en">
<head>
  <title>Name Tracing Generator | Fast Printable PDF</title>
  <link rel="canonical" href="https://example.com/" />
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />
  <link rel="alternate" hreflang="en" href="https://example.com/" />
  <link rel="alternate" hreflang="es" href="https://example.com/es/" />
  <link rel="alternate" hreflang="x-default" href="https://example.com/" />
  <meta property="og:image" content="https://example.com/samples/hero.jpg" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:image" content="https://example.com/samples/hero.jpg" />
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    url: 'https://example.com/',
    primaryImageOfPage: {
      '@type': 'ImageObject',
      url: 'https://example.com/samples/hero.jpg',
      width: 1200,
      height: 630,
    },
  })}</script>
</head>
<body>
  <h1>Name Tracing Worksheets</h1>
  <div class="geo-capsule"><p><strong>Short answer:</strong> Print custom name tracing PDFs in 10 seconds.</p></div>
  <table><thead><tr><th>Tool</th><th>Free</th></tr></thead><tbody><tr><td>Ours</td><td>Yes</td></tr></tbody></table>
  <p>${fillerWords}</p>
</body>
</html>`

    const robotsAllow = [
      'User-agent: *',
      'Allow: /',
      'User-agent: GPTBot',
      'Allow: /',
      'User-agent: OAI-SearchBot',
      'Allow: /',
      'User-agent: ClaudeBot',
      'Allow: /',
      'User-agent: PerplexityBot',
      'Allow: /',
      'User-agent: Google-Extended',
      'Allow: /',
      'Sitemap: https://example.com/sitemap.xml',
    ].join('\n')

    const llmsMd = '# Example Site\n\n> Free printable worksheets.\n\n## Tools\n\n- [Home](https://example.com/)\n'
    const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>https://example.com/</loc>
    <image:image><image:loc>https://example.com/samples/hero.jpg</image:loc></image:image>
  </url>
</urlset>`

    const report = auditHtmlDocument(fullHtml, {
      url: 'https://example.com/',
      statusCode: 200,
      robotsTxt: robotsAllow,
      llmsTxt: llmsMd,
      sitemapXml,
    })

    expect(report.passed).toBe(true)
    const byId = new Map(report.checks.map((c) => [c.id, c]))

    expect(byId.get('smoke.max_image_preview_large')?.severity).toBe('error')
    expect(byId.get('smoke.max_image_preview_large')?.details?.present).toBe(true)

    expect(byId.get('smoke.serp_thumbnail_ready')?.severity).toBe('error')
    expect(byId.get('smoke.serp_thumbnail_ready')?.details).toMatchObject({
      ready: true,
      og_image: true,
      twitter_image: true,
      image_object_jsonld: true,
    })

    expect(byId.get('smoke.ai_crawler_policy')?.passed).toBe(true)
    expect(byId.get('smoke.ai_crawler_policy')?.details?.policy).toBe('explicit_allow')

    expect(byId.get('smoke.llms_txt_present')?.passed).toBe(true)
    expect(byId.get('smoke.llms_txt_present')?.details?.valid).toBe(true)

    expect(byId.get('smoke.geo_answer_capsule_or_table')?.severity).toBe('error')
    expect(byId.get('smoke.geo_answer_capsule_or_table')?.details).toMatchObject({
      ready: true,
      has_answer_capsule: true,
      has_table: true,
    })

    expect(byId.get('smoke.image_sitemap_and_hreflang')?.details).toMatchObject({
      hreflang_count: 3,
      sitemap_image_count: 1,
    })

    // Blocking GPTBot + HTML fallback llms.txt fails cleanly
    const blockedRobots = 'User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n'
    const badReport = auditHtmlDocument(
      `<!doctype html><html><head><title>Plain Page</title><link rel="canonical" href="https://example.com/" /><meta name="robots" content="index, follow" /></head><body><h1>Plain</h1><p>${fillerWords}</p></body></html>`,
      {
        url: 'https://example.com/',
        statusCode: 200,
        robotsTxt: blockedRobots,
        llmsTxt: '<!doctype html><html><body>404</body></html>',
      },
    )

    const badById = new Map(badReport.checks.map((c) => [c.id, c]))
    expect(badById.get('smoke.max_image_preview_large')?.severity).toBe('warning')
    expect(badById.get('smoke.serp_thumbnail_ready')?.severity).toBe('warning')
    expect(badById.get('smoke.geo_answer_capsule_or_table')?.severity).toBe('warning')
    expect(badById.get('smoke.ai_crawler_policy')?.passed).toBe(false)
    expect(badById.get('smoke.ai_crawler_policy')?.details?.blocked).toEqual(['GPTBot'])
    expect(badById.get('smoke.llms_txt_present')?.passed).toBe(false)
    expect(badReport.passed).toBe(false)
  })

  it('flags blocked AI crawlers in static auditProjectSeoGeo and validates qa seo --url live probe', async () => {
    const dir = makeTempDir('aisaas-seo-2026-static-')
    mkdirSync(join(dir, 'worker', 'public'), { recursive: true })
    mkdirSync(join(dir, 'worker', 'src'), { recursive: true })
    writeFileSync(
      join(dir, 'worker', 'public', 'index.html'),
      '<!doctype html><html><head><title>Worker Tool</title><link rel="canonical" href="https://x.test/" /><meta name="description" content="desc" /></head><body><h1>Tool</h1></body></html>',
    )
    writeFileSync(
      join(dir, 'worker', 'src', 'index.ts'),
      'export const jsonLd = `<script type="application/ld+json">{}</script>`; export const routes = ["/sitemap.xml"];',
    )
    writeFileSync(
      join(dir, 'worker', 'public', 'robots.txt'),
      'User-agent: *\nAllow: /\n\nUser-agent: ClaudeBot\nDisallow: /\n',
    )
    writeFileSync(join(dir, 'worker', 'public', 'llms.txt'), '# Worker Tool\n\n> Summary text here.\n')
    writeFileSync(join(dir, 'worker', 'public', 'sitemap.xml'), '<urlset></urlset>\n')

    const staticReport = auditProjectSeoGeo(dir)
    const aiCheck = staticReport.checks.find((c) => c.id === 'geo.ai_crawler_policy')
    expect(aiCheck?.passed).toBe(false)
    expect(aiCheck?.details?.blocked).toEqual(['ClaudeBot'])

    const live = await startTestServer((req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nAllow: /\nUser-agent: GPTBot\nAllow: /\n')
        return
      }
      if (req.url === '/llms.txt') {
        res.writeHead(200, { 'content-type': 'text/markdown' })
        res.end('# Live Tool\n\n> Fast online utility.\n\n- [Home](http://127.0.0.1/)\n')
        return
      }
      if (req.url === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end('<urlset xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"><url><loc>http://127.0.0.1/</loc><image:image><image:loc>http://127.0.0.1/a.jpg</image:loc></image:image></url></urlset>')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(
        `<!doctype html><html><head><title>Live Tool — Fast</title><link rel="canonical" href="http://127.0.0.1/" /><meta name="robots" content="index, follow, max-image-preview:large" /><meta property="og:image" content="http://127.0.0.1/og.jpg" /><meta name="twitter:image" content="http://127.0.0.1/og.jpg" /></head><body><h1>Live Tool</h1><p class="answer-capsule">Short answer: instant tool.</p><p>${fillerWords}</p></body></html>`,
      )
    })

    const cliRes = await runCli(['qa', 'seo', '--url', `${live.url}/`, '--json'])
    expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(cliRes.stdout) as {
      ok: boolean
      data: { mode: string; passed: boolean; checks: Array<{ id: string; passed: boolean }> }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.mode).toBe('live_url')
    expect(parsed.data.passed).toBe(true)
    expect(parsed.data.checks.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        'smoke.max_image_preview_large',
        'smoke.serp_thumbnail_ready',
        'smoke.ai_crawler_policy',
        'smoke.llms_txt_present',
        'smoke.geo_answer_capsule_or_table',
        'smoke.image_sitemap_and_hreflang',
      ]),
    )
  })

  it('parses robots AI crawler policy and llms.txt markdown heuristics accurately', () => {
    const p1 = inspectRobotsAiCrawlerPolicy('User-agent: *\nAllow: /\n')
    expect(p1.policy).toBe('allow_all')
    expect(p1.allowed_all).toBe(true)

    const p2 = inspectRobotsAiCrawlerPolicy('User-agent: *\nDisallow: /\nUser-agent: GPTBot\nAllow: /\n')
    expect(p2.policy).toBe('partial_block')
    expect(p2.explicitly_allowed).toEqual(['GPTBot'])
    expect(p2.blocked).toContain('ClaudeBot')

    expect(inspectLlmsTxtContent('# Title\n\n> Summary text with links.\n- [Home](https://a.com/)').valid).toBe(true)
    expect(inspectLlmsTxtContent('<!doctype html><html><body>Not found</body></html>').valid).toBe(false)
    expect(inspectLlmsTxtContent('   ').valid).toBe(false)
  })
})

describe('growth indexnow-push (auto-detect key, sitemap, dry-run, Bing Vault & SubmitFeed fallback)', () => {
  it('registers growth indexnow-push and growth seo-matrix in schema growth --json', async () => {
    const res = await runCli(['schema', 'growth', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(res.stdout) as {
      data: { groups: Array<{ commands: Array<{ id: string; path: string }> }> }
    }
    const ids = new Set(env.data.groups.flatMap((g) => g.commands.map((c) => c.id)))
    expect(ids.has('growth.indexnow.push')).toBe(true)
    expect(ids.has('growth.seo.matrix')).toBe(true)
  })

  it('auto-detects 32-char hex key file under --public-dir and supports --dry-run via CLI', async () => {
    const dir = makeTempDir('aisaas-indexnow-key-')
    const publicDir = join(dir, 'public')
    mkdirSync(publicDir, { recursive: true })
    const hexKey = 'bcf446d0659e31f84f580ce3768b8330'
    writeFileSync(join(publicDir, `${hexKey}.txt`), `${hexKey}\n`, 'utf8')

    const detected = detectIndexNowKeyInDirs([publicDir])
    expect(detected?.key).toBe(hexKey)

    const cliRes = await runCli(
      [
        'growth',
        'indexnow-push',
        '--domain',
        'aisaaskit.app',
        '--public-dir',
        publicDir,
        '--urls',
        'https://aisaaskit.app/,https://aisaaskit.app/docs',
        '--dry-run',
        '--json',
      ],
      { cwd: dir },
    )
    expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(cliRes.stdout) as {
      ok: boolean
      data: {
        dry_run: boolean
        domain: string
        key_source: string
        key_location: string
        url_count: number
        indexnow: { attempted: boolean; submitted: boolean; dry_run: boolean }
      }
    }
    expect(env.ok).toBe(true)
    expect(env.data.dry_run).toBe(true)
    expect(env.data.domain).toBe('aisaaskit.app')
    expect(env.data.key_source).toBe('public_dir_autodetect')
    expect(env.data.key_location).toBe(`https://aisaaskit.app/${hexKey}.txt`)
    expect(env.data.url_count).toBe(2)
    expect(env.data.indexnow.attempted).toBe(false)
  })

  it('supports unified `growth indexnow` with --domain, --public-dir, --with-bing, --dry-run and keeps `growth indexnow-push` alias behavior consistent', async () => {
    const dir = makeTempDir('aisaas-indexnow-unified-')
    const publicDir = join(dir, 'public')
    mkdirSync(publicDir, { recursive: true })
    const hexKey = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    writeFileSync(join(publicDir, `${hexKey}.txt`), `${hexKey}\n`, 'utf8')

    const commonArgs = [
      '--domain',
      'aisaaskit.app',
      '--public-dir',
      publicDir,
      '--urls',
      'https://aisaaskit.app/,https://aisaaskit.app/pricing',
      '--with-bing',
      '--dry-run',
      '--json',
    ]

    const primaryRes = await runCli(['growth', 'indexnow', ...commonArgs], { cwd: dir })
    expect(primaryRes.exitCode).toBe(EXIT_CODES.OK)
    const primaryEnv = JSON.parse(primaryRes.stdout) as {
      ok: boolean
      command_id: string
      notices: string[]
      data: {
        dry_run: boolean
        submitted: boolean
        domain: string
        host: string
        key_source: string
        key_location: string
        url_count: number
        indexnow: { attempted: boolean; submitted: boolean; dry_run: boolean }
        bing: { enabled: boolean; attempted: boolean; method: string; dry_run: boolean }
      }
    }

    expect(primaryEnv.ok).toBe(true)
    expect(primaryEnv.command_id).toBe('growth.indexnow')
    expect(primaryEnv.data.dry_run).toBe(true)
    expect(primaryEnv.data.submitted).toBe(false)
    expect(primaryEnv.data.domain).toBe('aisaaskit.app')
    expect(primaryEnv.data.key_source).toBe('public_dir_autodetect')
    expect(primaryEnv.data.key_location).toBe(`https://aisaaskit.app/${hexKey}.txt`)
    expect(primaryEnv.data.url_count).toBe(2)
    expect(primaryEnv.data.indexnow.attempted).toBe(false)
    expect(primaryEnv.data.bing.enabled).toBe(true)
    expect(primaryEnv.data.bing.attempted).toBe(false)
    expect(primaryEnv.data.bing.method).toBe('SubmitUrlBatch')

    const aliasRes = await runCli(['growth', 'indexnow-push', ...commonArgs], { cwd: dir })
    expect(aliasRes.exitCode).toBe(EXIT_CODES.OK)
    const aliasEnv = JSON.parse(aliasRes.stdout) as typeof primaryEnv
    expect(aliasEnv.ok).toBe(true)
    expect(aliasEnv.command_id).toBe('growth.indexnow.push')
    expect(aliasEnv.data).toEqual(primaryEnv.data)
    expect(aliasEnv.notices.some((n) => n.includes('growth indexnow'))).toBe(true)

    // Verify schema documents unified primary command and alias recommendation
    const schemaRes = await runCli(['schema', 'growth', '--json'])
    const schemaEnv = JSON.parse(schemaRes.stdout) as {
      data: { groups: Array<{ commands: Array<{ id: string; summary: string }> }> }
    }
    const allCmds = schemaEnv.data.groups.flatMap((g) => g.commands)
    const aliasSpec = allCmds.find((c) => c.id === 'growth.indexnow.push')
    expect(aliasSpec?.summary).toContain('growth indexnow')
  })

  it('submits sitemap URLs to IndexNow and Bing Vault SubmitUrlBatch, falling back to SubmitFeed on quota exceeded without leaking secrets', async () => {
    const secretBingKey = 'super_secret_bing_key_99887766'
    const calls: Array<{ url: string; body?: string }> = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ url, body })

      if (url === 'https://demo.test/sitemap.xml') {
        return new Response(
          `<?xml version="1.0"?><urlset><url><loc>https://demo.test/</loc></url><url><loc>https://demo.test/pricing</loc></url></urlset>`,
          { status: 200, headers: { 'content-type': 'application/xml' } },
        )
      }
      if (url === 'https://api.indexnow.org/indexnow') {
        return new Response('', { status: 200 })
      }
      if (url.includes('/SubmitUrlBatch')) {
        return new Response(JSON.stringify({ ErrorCode: 2, Message: 'Daily quota exceeded for site' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/SubmitFeed')) {
        return new Response(JSON.stringify({ d: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const resolveVaultMock = vi.fn(async () => ({
      ok: true,
      source: 'credential_vault' as const,
      count: 1,
      credentials: {
        bing_api_key: {
          cred_key: 'bing_api_key',
          source: 'database' as const,
          status: 'healthy',
          payload: { value: secretBingKey },
          env_vars: { BING_API_KEY: secretBingKey },
        },
      },
      env_vars: { BING_API_KEY: secretBingKey },
    }))

    const result = await executeIndexNowPush(
      {
        domain: 'demo.test',
        key: '0123456789abcdef0123456789abcdef',
        sitemapUrl: 'https://demo.test/sitemap.xml',
        withBing: true,
        dryRun: false,
        env: 'production',
      },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        resolveVaultImpl: resolveVaultMock,
        envMap: {},
      },
    )

    expect(result.url_count).toBe(2)
    expect(result.indexnow.submitted).toBe(true)
    expect(result.indexnow.http_status).toBe(200)
    expect(result.bing.enabled).toBe(true)
    expect(result.bing.vault_source).toBe('database')
    expect(result.bing.quota_exceeded).toBe(true)
    expect(result.bing.fallback_used).toBe(true)
    expect(result.bing.method).toBe('SubmitFeed')
    expect(result.bing.submitted).toBe(true)
    expect(result.bing.feed_url).toBe('https://demo.test/sitemap.xml')
    expect(resolveVaultMock).toHaveBeenCalledTimes(1)
    // Verify SubmitFeed payload
    const feedCall = calls.find((c) => c.url.includes('/SubmitFeed'))
    expect(feedCall?.body).toContain('"feedUrl":"https://demo.test/sitemap.xml"')
    // Zero plaintext secret leakage in serialized result
    expect(JSON.stringify(result)).not.toContain(secretBingKey)
    expect(
      sanitizeBingErrorMessage(`https://ssl.bing.com/api?apikey=${secretBingKey}&x=1`),
    ).not.toContain(secretBingKey)
  })
})

describe('growth seo-matrix (Console SEO + live HTTP probe joint report & human table)', () => {
  it('merges Console /seo telemetry with live HTTP probes and renders human-readable matrix table', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://nts.test/') {
        return new Response(
          `<!doctype html><html><head>
            <title>Name Tracing Sheets</title>
            <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />
            <meta property="og:image" content="https://nts.test/samples/a.jpg" />
            <meta name="twitter:image" content="https://nts.test/samples/a.jpg" />
            <link rel="alternate" hreflang="en" href="https://nts.test/" />
            <link rel="alternate" hreflang="es" href="https://nts.test/es/" />
          </head><body><div class="geo-capsule">Short answer: print tracing sheets.</div></body></html>`,
          { status: 200 },
        )
      }
      if (url === 'https://nts.test/sitemap.xml') {
        return new Response(
          `<urlset xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
            <url><loc>https://nts.test/</loc><image:image><image:loc>https://nts.test/samples/a.jpg</image:loc></image:image></url>
            <url><loc>https://nts.test/cursive-a</loc><image:image><image:loc>https://nts.test/samples/b.jpg</image:loc></image:image></url>
          </urlset>`,
          { status: 200 },
        )
      }
      if (url === 'https://nts.test/robots.txt') {
        return new Response('User-agent: *\nAllow: /\nUser-agent: GPTBot\nAllow: /\n', { status: 200 })
      }
      if (url === 'https://nts.test/llms.txt') {
        return new Response('# Name Tracing Sheets\n\n> Printable worksheets.\n- [Home](https://nts.test/)\n', {
          status: 200,
        })
      }
      return new Response('', { status: 404 })
    })

    const probe = await probeLiveSiteSeoSignals('nts.test', fetchMock as unknown as typeof fetch)
    expect(probe.reachable).toBe(true)
    expect(probe.max_image_preview_large).toBe(true)
    expect(probe.og_image_present).toBe(true)
    expect(probe.image_sitemap_count).toBe(2)
    expect(probe.hreflang_count).toBe(2)
    expect(probe.ai_crawler_policy).toBe('explicit_allow')
    expect(probe.llms_txt_ok).toBe(true)

    const row = buildSeoMatrixSiteRow(
      { project_id: 'nts', name: 'Name Tracing Sheets', domain: 'nts.test' },
      {
        data_state: 'healthy',
        gsc: { impressions: 240, clicks: 12, ctr_pct: 5, avg_position: 14.2 },
        indexing_summary: {
          google_indexed: 65,
          google_total: 80,
          google_rate_pct: 81.25,
          bing_indexed: 72,
          bing_total: 80,
          bing_rate_pct: 90,
        },
        unindexed_urls: ['https://nts.test/u1', 'https://nts.test/u2'],
        top_queries: [
          { query: 'name tracing worksheet', impressions: 80, clicks: 4, ctrPct: 5, position: 6.2 },
          { query: 'cursive letter p', impressions: 40, clicks: 2, ctrPct: 5, position: 15.1 },
          { query: 'deep tail query', impressions: 10, clicks: 0, ctrPct: 0, position: 42.5 },
        ],
        openseo: {
          tracked_keywords: 18,
          ranked_keywords: 4,
          top10_keywords: 2,
          ai_observations: 50,
          ai_mentions: 7,
          ai_mention_rate_pct: 14,
          ai_citations: 3,
          ai_citation_rate_pct: 6,
          geo_intelligence: { engines_cited: 2, engines_total: 5 },
        },
      },
      probe,
    )

    expect(row.gsc.pos_1_20_count).toBe(2)
    expect(row.indexing.unindexed_count).toBe(2)
    expect(row.openseo.ai_citations).toBe(3)
    expect(row.gaps).toContain('google_index_below_85pct')
    expect(row.gaps).not.toContain('missing_max_image_preview_large')

    const totals = summarizeSeoMatrix([row])
    expect(totals).toMatchObject({
      projects_total: 1,
      gsc_impressions: 240,
      gsc_clicks: 12,
      pos_1_20_queries_total: 2,
      unindexed_total: 2,
      openseo_tracked_keywords: 18,
      openseo_ai_citations: 3,
    })

    // Human table formatter renders matrix cleanly
    const rendered = formatHuman(
      {
        exitCode: 0,
        envelope: {
          schema_version: 1,
          command_id: 'growth.seo.matrix',
          run_id: 'run-test',
          request_id: 'req-test',
          ok: true,
          status: 'completed',
          verdict: 'passed',
          data: {
            env: 'production',
            days: 28,
            live_probe: true,
            project_count: 1,
            totals,
            sites: [row],
          },
          error: null,
          notices: [],
        },
      },
      { color: false },
    )
    expect(rendered).toContain('AISaaS SEO/GEO Matrix')
    expect(rendered).toContain('GSC(I/C/P20)')
    expect(rendered).toContain('nts')
    expect(rendered).toContain('240/12/2')
    expect(rendered).toContain('65/80')
    expect(rendered).toContain('18kw/3cit')

    // End-to-end CLI invocation against mock Console API with --no-live-probe
    const mockConsole = await startTestServer((req, res) => {
      if (req.url === '/v1/control/projects') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            projects: [
              { project_id: 'nts', name: 'Name Tracing Sheets', domain: 'nts.test' },
              { project_id: 'wac', name: 'Winter Arc', domain: 'wac.test' },
            ],
          }),
        )
        return
      }
      if (req.url?.startsWith('/v1/projects/nts/environments/production/seo')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data_state: 'healthy',
            gsc: { impressions: 100, clicks: 5, ctr_pct: 5, avg_position: 11 },
            indexing: { google_indexed: 70, google_total: 80, google_rate_pct: 87.5, bing_indexed: 60, bing_total: 80, bing_rate_pct: 75 },
            top_queries: [{ query: 'name tracing', impressions: 50, clicks: 3, ctrPct: 6, position: 8.4 }],
            openseo: { tracked_keywords: 12, ai_citations: 1, ai_mentions: 4 },
          }),
        )
        return
      }
      if (req.url?.startsWith('/v1/projects/wac/environments/production/seo')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data_state: 'healthy',
            gsc: { impressions: 300, clicks: 9, ctr_pct: 3, avg_position: 16 },
            indexing: { google_indexed: 50, google_total: 57, google_rate_pct: 87.7, bing_indexed: 50, bing_total: 57, bing_rate_pct: 87.7 },
            top_queries: [],
            openseo: { tracked_keywords: 20, ai_citations: 2, ai_mentions: 6 },
          }),
        )
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    const cliRes = await runCli([
      'growth',
      'seo-matrix',
      '--env',
      'production',
      '--days',
      '28',
      '--no-live-probe',
      '--url',
      mockConsole.url,
      '--token',
      'test-token',
      '--allow-insecure-http',
      '--json',
    ])
    expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
    const cliEnv = JSON.parse(cliRes.stdout) as {
      ok: boolean
      data: {
        project_count: number
        live_probe: boolean
        totals: { gsc_impressions: number; gsc_clicks: number; openseo_ai_citations: number }
        sites: Array<{ project_id: string }>
      }
    }
    expect(cliEnv.ok).toBe(true)
    expect(cliEnv.data.project_count).toBe(2)
    expect(cliEnv.data.live_probe).toBe(false)
    expect(cliEnv.data.totals.gsc_impressions).toBe(400)
    expect(cliEnv.data.totals.gsc_clicks).toBe(14)
    expect(cliEnv.data.totals.openseo_ai_citations).toBe(3)
  })
})
