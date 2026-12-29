import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  DEPLOY_ASSET_PROBE_CONCURRENCY,
  DEPLOY_ASSET_PROBE_MAX_ASSETS,
  extractAllSameOriginStaticAssets,
} from '../services/project/deploy/index.js'
import {
  PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS,
  PAIN_SIGNAL_MAX_RAW_TITLE_CHARS,
  assessPainSignalQuality,
  filterAndNormalizePainSignals,
  normalizePainSignalTitle,
  runPainMining,
  type FetchLike,
} from '../services/discover/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TK-88aa7cd6aa9a: deploy verify probes ALL unique same-origin static assets with bounded concurrency & cap', () => {
  it('extractAllSameOriginStaticAssets extracts all unique same-origin scripts, stylesheets, and icons while skipping external, data:, comments, and JSON-LD', () => {
    const html = `<!doctype html>
<html>
<head>
  <!-- <script src="/_astro/commented.js"></script> -->
  <script type="application/ld+json" src="/ignored-ld.json">{}</script>
  <script src="https://cdn.other-host.example/analytics.js"></script>
  <script src="data:text/javascript,console.log(1)"></script>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />
  <link rel="stylesheet" href="/_astro/BaseLayout.abc123.css" />
  <link rel="stylesheet" href="/_astro/ToolWorkbench.def456.css" />
  <link rel="stylesheet" href="/_astro/BaseLayout.abc123.css" />
  <link rel="icon" href="data:image/svg+xml,<svg/>" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  <script type="module" src="/_astro/hoisted.111.js"></script>
  <script type="module" src="/_astro/ToolWorkbench.222.js"></script>
  <script type="module" src="/_astro/ToolWorkbench.222.js"></script>
  <script src="/_astro/ChartIsland.333.js"></script>
</head>
<body><h1>Multi-bundle page</h1></body>
</html>`

    const assets = extractAllSameOriginStaticAssets(html, 'https://app.example.com/')
    expect(assets).toEqual([
      { kind: 'script', path: '/_astro/hoisted.111.js', url: 'https://app.example.com/_astro/hoisted.111.js' },
      { kind: 'script', path: '/_astro/ToolWorkbench.222.js', url: 'https://app.example.com/_astro/ToolWorkbench.222.js' },
      { kind: 'script', path: '/_astro/ChartIsland.333.js', url: 'https://app.example.com/_astro/ChartIsland.333.js' },
      { kind: 'stylesheet', path: '/_astro/BaseLayout.abc123.css', url: 'https://app.example.com/_astro/BaseLayout.abc123.css' },
      { kind: 'stylesheet', path: '/_astro/ToolWorkbench.def456.css', url: 'https://app.example.com/_astro/ToolWorkbench.def456.css' },
      { kind: 'icon', path: '/favicon.svg', url: 'https://app.example.com/favicon.svg' },
      { kind: 'icon', path: '/apple-touch-icon.png', url: 'https://app.example.com/apple-touch-icon.png' },
    ])
  })

  it('fails deploy verify when the 1st script/CSS return 200 but the 2nd/3rd JS or CSS bundle returns 404, exposing asset_probe_summary', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (pathname === '/api/health') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (pathname === '/') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(`<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="/_astro/index.ok.css" />
  <link rel="stylesheet" href="/_astro/BaseLayout.missing.css" />
  <link rel="icon" href="/favicon.svg" />
  <script type="module" src="/_astro/hoisted.ok.js"></script>
  <script type="module" src="/_astro/ToolWorkbench.missing.js"></script>
</head>
<body><h1>Multi-bundle failure</h1></body>
</html>`)
        return
      }
      if (
        pathname === '/_astro/index.ok.css' ||
        pathname === '/_astro/hoisted.ok.js' ||
        pathname === '/favicon.svg'
      ) {
        res.statusCode = 200
        res.end('ok')
        return
      }
      res.statusCode = 404
      res.end('Not Found')
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const appDir = makeTempDir('aisaas-v0214-verify-multi-fail-')
    writeFileSync(join(appDir, 'aisaas.config.ts'), `export default { projectId: 'multi-bundle-fail' }\n`)

    const prevMax = process.env.AISAAS_VERIFY_MAX_ATTEMPTS
    try {
      process.env.AISAAS_VERIFY_MAX_ATTEMPTS = '1'
      const res = await runCli([
        'project', 'deploy',
        'verify',
        '--env',
        'sandbox',
        '--site-url',
        baseUrl,
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const env = JSON.parse(res.stdout) as {
        ok: boolean
        error: { code: string; reason: string }
        data: {
          verified: boolean
          assets_ready: boolean
          asset_checks: Array<{ kind: string; path: string; ok: boolean; status: number }>
          asset_probe_summary: {
            total_discovered: number
            checked: number
            passed: number
            failed: number
            capped: boolean
          }
        }
      }
      expect(env.ok).toBe(false)
      expect(env.error.code).toBe('DEPLOY_VERIFY_FAILED')
      expect(env.error.reason).toContain('/_astro/ToolWorkbench.missing.js')
      expect(env.error.reason).toContain('/_astro/BaseLayout.missing.css')
      expect(env.data.verified).toBe(false)
      expect(env.data.assets_ready).toBe(false)
      expect(env.data.asset_checks).toHaveLength(5)
      expect(env.data.asset_probe_summary).toEqual({
        total_discovered: 5,
        checked: 5,
        passed: 3,
        failed: 2,
        capped: false,
      })
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      if (prevMax === undefined) delete process.env.AISAAS_VERIFY_MAX_ATTEMPTS
      else process.env.AISAAS_VERIFY_MAX_ATTEMPTS = prevMax
    }
  })

  it('caps probed assets at 24 and bounds concurrent probes to <= 4 while reporting accurate asset_probe_summary', async () => {
    let activeProbes = 0
    let maxConcurrentProbes = 0
    const probedPaths: string[] = []

    const scriptsHtml = Array.from(
      { length: 20 },
      (_, i) => `<script type="module" src="/_astro/chunk-${i + 1}.js"></script>`,
    ).join('\n')
    const stylesHtml = Array.from(
      { length: 8 },
      (_, i) => `<link rel="stylesheet" href="/_astro/style-${i + 1}.css" />`,
    ).join('\n')
    const iconsHtml = Array.from(
      { length: 2 },
      (_, i) => `<link rel="icon" href="/icon-${i + 1}.png" />`,
    ).join('\n')

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (pathname === '/api/health') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (pathname === '/') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(`<!doctype html><html><head>${stylesHtml}${iconsHtml}${scriptsHtml}</head><body><h1>30 assets</h1></body></html>`)
        return
      }
      probedPaths.push(pathname)
      activeProbes += 1
      if (activeProbes > maxConcurrentProbes) {
        maxConcurrentProbes = activeProbes
      }
      setTimeout(() => {
        activeProbes -= 1
        res.statusCode = 200
        res.end('asset-body')
      }, 15)
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const appDir = makeTempDir('aisaas-v0214-verify-cap-')
    writeFileSync(join(appDir, 'aisaas.config.ts'), `export default { projectId: 'multi-bundle-cap' }\n`)

    const prevMax = process.env.AISAAS_VERIFY_MAX_ATTEMPTS
    try {
      process.env.AISAAS_VERIFY_MAX_ATTEMPTS = '1'
      const res = await runCli([
        'project', 'deploy',
        'verify',
        '--env',
        'sandbox',
        '--site-url',
        baseUrl,
        '--allow-untracked-release',
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout) as {
        notices: string[]
        data: {
          verified: boolean
          assets_ready: boolean
          asset_checks: unknown[]
          asset_probe_summary: {
            total_discovered: number
            checked: number
            passed: number
            failed: number
            capped: boolean
          }
        }
      }
      expect(env.data.verified).toBe(true)
      expect(env.data.assets_ready).toBe(true)
      expect(env.data.asset_checks).toHaveLength(DEPLOY_ASSET_PROBE_MAX_ASSETS)
      expect(probedPaths).toHaveLength(DEPLOY_ASSET_PROBE_MAX_ASSETS)
      expect(maxConcurrentProbes).toBeGreaterThanOrEqual(1)
      expect(maxConcurrentProbes).toBeLessThanOrEqual(DEPLOY_ASSET_PROBE_CONCURRENCY)
      expect(env.data.asset_probe_summary).toEqual({
        total_discovered: 30,
        checked: 24,
        passed: 24,
        failed: 0,
        capped: true,
      })
      expect(env.notices.some((n) => n.includes('30') && n.includes('24'))).toBe(true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
      if (prevMax === undefined) delete process.env.AISAAS_VERIFY_MAX_ATTEMPTS
      else process.env.AISAAS_VERIFY_MAX_ATTEMPTS = prevMax
    }
  })
})

describe('TK-2c91faa90e57: pain-signal quality filter, title normalization, and filtered_noise_count', () => {
  it('rejects >300-char dumps, multi-paragraph markdown README dumps, URL walls, and zero-overlap GitHub/Reddit signals; normalizes & caps valid titles to 180 chars with …', () => {
    // 1. 40,000-char geopolitical README dump (real-world bug-free-memory regression)
    const dump40k = `someone/bug-free-memory — # Global Geopolitics\n\n${'invoice pdf tracker news '.repeat(1600)}`
    expect(dump40k.length).toBeGreaterThan(30_000)
    const dumpRes = assessPainSignalQuality({ source: 'github', title: dump40k }, 'invoice pdf generator')
    expect(dumpRes.accepted).toBe(false)
    expect(dumpRes.reason).toBe('raw_title_too_long')

    // 2. >300-char raw title without newlines
    const raw320 = `invoice pdf generator ${'details '.repeat(40)}`.trim()
    expect(raw320.length).toBeGreaterThan(PAIN_SIGNAL_MAX_RAW_TITLE_CHARS)
    expect(assessPainSignalQuality({ source: 'github', title: raw320 }, 'invoice pdf generator')).toMatchObject({
      accepted: false,
      reason: 'raw_title_too_long',
    })

    // 3. Multi-paragraph markdown README dump (under 300 chars)
    const mdDump = 'org/repo — # Heading\n\n## Section\nInvoice pdf notes'
    expect(assessPainSignalQuality({ source: 'github', title: mdDump }, 'invoice pdf generator')).toMatchObject({
      accepted: false,
      reason: 'markdown_readme_dump',
    })

    // 4. URL wall
    const urlWall = 'invoice pdf links https://a.example/1 https://b.example/2 https://c.example/3'
    expect(assessPainSignalQuality({ source: 'reddit', title: urlWall }, 'invoice pdf generator')).toMatchObject({
      accepted: false,
      reason: 'url_wall',
    })

    // 5. Zero lexical token overlap with seed keywords from GitHub / Reddit
    expect(
      assessPainSignalQuality(
        { source: 'github', title: 'someone/bug-free-memory — Daily geopolitical headlines archive' },
        'invoice pdf generator',
      ),
    ).toMatchObject({
      accepted: false,
      reason: 'zero_seed_token_overlap',
    })
    expect(
      assessPainSignalQuality(
        { source: 'reddit', title: '[r/worldnews] Diplomatic summit updates from Geneva' },
        'invoice pdf generator',
      ),
    ).toMatchObject({
      accepted: false,
      reason: 'zero_seed_token_overlap',
    })

    // 6. Valid signal (220 raw chars with messy whitespace) -> accepted, collapsed, capped <= 180 with …
    const messyValid =
      'acme/invoice-pdf-kit   —   Open-source   invoice   PDF   generator   for freelancers needing multi-currency VAT calculations, clean client receipts, recurring billing templates, and instant browser export'
    expect(messyValid.length).toBeGreaterThan(PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS)
    expect(messyValid.length).toBeLessThanOrEqual(PAIN_SIGNAL_MAX_RAW_TITLE_CHARS)
    const okRes = assessPainSignalQuality({ source: 'github', title: messyValid }, 'invoice pdf generator')
    expect(okRes.accepted).toBe(true)
    expect(okRes.normalized_title.length).toBeLessThanOrEqual(PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS)
    expect(okRes.normalized_title.endsWith('…')).toBe(true)
    expect(okRes.normalized_title).not.toMatch(/\s{2,}/)

    expect(normalizePainSignalTitle('  hello\t\n  world  ')).toBe('hello world')

    // 7. Batch helper tracks filtered_noise_count
    const batch = filterAndNormalizePainSignals(
      [
        { source: 'github', title: dump40k, score: 9999, comments: 500, url: 'https://github.com/x/bug-free-memory' },
        { source: 'reddit', title: '[r/worldnews] Unrelated geopolitical thread', score: 800, comments: 120, url: 'https://reddit.com/r/worldnews/1' },
        { source: 'github', title: messyValid, score: 45, comments: 6, url: 'https://github.com/acme/invoice-pdf-kit' },
      ],
      'invoice pdf generator',
    )
    expect(batch.filtered_noise_count).toBe(2)
    expect(batch.signals).toHaveLength(1)
    expect(batch.signals[0].title.length).toBeLessThanOrEqual(180)
  })

  it('excludes 40,000-char bug-free-memory README dumps and noisy Reddit posts in runPainMining and discover brief while tracking filtered_noise_count', async () => {
    const dump40kDescription = `# Global Geopolitics\n\n${'invoice pdf generator geopolitical dump '.repeat(1000)}`
    const longValidDesc =
      'Lightweight browser invoice PDF generator supporting multi-currency tax breakdowns, client line items, instant print export, and local-first storage for freelancers and agencies'

    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.includes('suggestqueries.google.com')) {
        return new Response(JSON.stringify(['invoice pdf generator', ['invoice pdf generator free', 'invoice pdf generator online']]), {
          status: 200,
        })
      }
      if (u.includes('hn.algolia.com')) {
        return new Response(
          JSON.stringify({
            hits: [
              {
                objectID: 'hn-1',
                title: 'Ask HN:   Best lightweight   invoice PDF generator?',
                points: 38,
                num_comments: 14,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.github.com/search/repositories')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: 'noise/bug-free-memory',
                description: dump40kDescription,
                stargazers_count: 9800,
                open_issues_count: 250,
                html_url: 'https://github.com/noise/bug-free-memory',
              },
              {
                full_name: 'acme/invoice-pdf-generator',
                description: longValidDesc,
                stargazers_count: 140,
                open_issues_count: 12,
                html_url: 'https://github.com/acme/invoice-pdf-generator',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.github.com/search/issues')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                title: '## README Dump\n\nInvoice PDF links https://a.example https://b.example https://c.example',
                body: 'Invoice pdf generator issue body.',
                html_url: 'https://github.com/noise/spam-repo/issues/1',
                repository_url: 'https://api.github.com/repos/noise/spam-repo',
                comments: 500,
                reactions: { total_count: 50 },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('api.pullpush.io')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                subreddit: 'geopolitics',
                title: 'Weekly geopolitical digest across five continents',
                score: 4200,
                num_comments: 900,
                permalink: '/r/geopolitics/comments/xyz/weekly_digest/',
              },
              {
                subreddit: 'freelance',
                title: 'What free invoice PDF generator do you actually trust?',
                score: 52,
                num_comments: 21,
                permalink: '/r/freelance/comments/abc/invoice_pdf_generator/',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (u.includes('rdap.verisign.com') || u.includes('rdap.org')) {
        return new Response('Not Found', { status: 404 })
      }
      if (u.includes('lite.duckduckgo.com')) {
        return new Response(
          `<a class="result-link" href="https://www.reddit.com/r/freelance/comments/abc/invoice_pdf_generator/">Best Invoice PDF Generator Tools</a>
           <a class="result-link" href="https://medium.com/freelance/invoice-pdf-generator-guide">Invoice PDF Generator Guide</a>`,
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    // 1. Direct runPainMining check
    const pain = await runPainMining('invoice pdf generator', { limit: 5, fetchImpl: mockFetch })
    expect(pain.filtered_noise_count).toBe(3)
    expect(pain.signals.some((s) => s.url.includes('bug-free-memory'))).toBe(false)
    expect(pain.signals.some((s) => s.url.includes('spam-repo'))).toBe(false)
    expect(pain.signals.some((s) => s.url.includes('geopolitics'))).toBe(false)
    expect(pain.signals).toHaveLength(3)
    for (const sig of pain.signals) {
      expect(sig.title.length).toBeLessThanOrEqual(PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS)
      expect(sig.title).not.toMatch(/\s{2,}/)
    }
    const ghRepoSig = pain.signals.find((s) => s.url.includes('acme/invoice-pdf-generator'))
    expect(ghRepoSig?.title.endsWith('…')).toBe(true)

    // 2. End-to-end `discover brief --seed` CLI check
    vi.stubGlobal('fetch', mockFetch)
    const briefRes = await runCli(['discover', 'brief', '--seed', 'invoice pdf generator', '--json'])
    expect(briefRes.exitCode).toBe(EXIT_CODES.OK)
    const briefEnv = JSON.parse(briefRes.stdout) as {
      ok: boolean
      notices: string[]
      data: {
        filtered_noise_count: number
        top_pain_signals: Array<{ title: string; url: string }>
      }
    }
    expect(briefEnv.ok).toBe(true)
    expect(briefEnv.data.filtered_noise_count).toBe(3)
    expect(briefEnv.data.top_pain_signals.some((s) => s.url.includes('bug-free-memory'))).toBe(false)
    expect(briefEnv.data.top_pain_signals.every((s) => s.title.length <= 180)).toBe(true)
    expect(briefEnv.notices.some((n) => n.includes('3 noisy/oversized pain signal'))).toBe(true)
  })
})

describe('TK-be9a17c9eaf1: CLI base <cmd> transparent dispatch alias', () => {
  it('dispatches `base whoami`, `base doctor`, `base version`, `base config`, `base self-update`, `base login --help`, and `base logout --help` transparently', async () => {
    const baseWhoami = await runCli(['base', 'whoami', '--json'])
    const topWhoami = await runCli(['whoami', '--json'])
    expect(baseWhoami.exitCode).toBe(EXIT_CODES.OK)
    expect(topWhoami.exitCode).toBe(EXIT_CODES.OK)
    const baseWhoamiEnv = JSON.parse(baseWhoami.stdout)
    const topWhoamiEnv = JSON.parse(topWhoami.stdout)
    expect(baseWhoamiEnv.command_id).toBe('base.whoami')
    expect(baseWhoamiEnv.data).toEqual(topWhoamiEnv.data)

    const baseDoctor = await runCli(['base', 'doctor', '--scope', 'toolchain', '--json'])
    const topDoctor = await runCli(['doctor', '--scope', 'toolchain', '--json'])
    expect(baseDoctor.exitCode).toBe(EXIT_CODES.OK)
    const baseDoctorEnv = JSON.parse(baseDoctor.stdout)
    const topDoctorEnv = JSON.parse(topDoctor.stdout)
    expect(baseDoctorEnv.command_id).toBe('base.doctor')
    expect(baseDoctorEnv.data.scope).toBe('toolchain')
    expect(baseDoctorEnv.data.healthy).toBe(topDoctorEnv.data.healthy)

    const baseVersion = await runCli(['base', 'version', '--json'])
    const topVersion = await runCli(['version', '--json'])
    expect(baseVersion.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(baseVersion.stdout).command_id).toBe('base.version')
    expect(JSON.parse(baseVersion.stdout).data).toEqual(JSON.parse(topVersion.stdout).data)

    // Flags before `base` also resolve cleanly
    const prefixedFlags = await runCli(['--json', 'base', 'version'])
    expect(prefixedFlags.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(prefixedFlags.stdout).command_id).toBe('base.version')

    // Remaining base commands
    const baseConfig = await runCli(['base', 'config', '--action', 'list', '--json'])
    expect(baseConfig.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(baseConfig.stdout).command_id).toBe('base.config')

    const baseSelfUpdate = await runCli(['base', 'update', '--help', '--json'])
    expect(baseSelfUpdate.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(baseSelfUpdate.stdout).command_id).toBe('base.update')

    const baseLoginHelp = await runCli(['base', 'login', '--help', '--json'])
    expect(baseLoginHelp.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(baseLoginHelp.stdout).command_id).toBe('base.login')

    const baseLogoutHelp = await runCli(['base', 'logout', '--help', '--json'])
    expect(baseLogoutHelp.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(baseLogoutHelp.stdout).command_id).toBe('base.logout')
  })

  it('keeps `aisaas base` service help working and rejects unknown or non-base subcommands with UNKNOWN_COMMAND', async () => {
    const baseHelp = await runCli(['base', '--json'])
    expect(baseHelp.exitCode).toBe(EXIT_CODES.OK)
    const helpEnv = JSON.parse(baseHelp.stdout)
    expect(helpEnv.command_id).toBe('cli.help')
    expect(helpEnv.data.service).toBe('base')

    // Unknown base subcommand -> UNKNOWN_COMMAND (exit 2)
    const unknownBase = await runCli(['base', 'nonexistent', '--json'])
    expect(unknownBase.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(unknownBase.stdout).error.code).toBe('UNKNOWN_COMMAND')

    // Non-base command prefixed with `base` must NOT dispatch cross-service
    const crossService = await runCli(['base', 'deploy', 'status', '--json'])
    expect(crossService.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(crossService.stdout).error.code).toBe('UNKNOWN_COMMAND')

    // Error inside aliased base command preserves accurate command_id (`base.doctor`)
    const badScope = await runCli(['base', 'doctor', '--scope', 'bogus', '--json'])
    expect(badScope.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const badScopeEnv = JSON.parse(badScope.stdout)
    expect(badScopeEnv.command_id).toBe('base.doctor')
  })
})
