import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseArgv } from '../core/argv.js'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli, runPlaywrightWalkthrough } from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

describe('qa seo-audit, qa smoke, qa sdk-audit, qa findings, obs loops, and skill setup/doctor', () => {
  it('qa seo-audit verifies templates/tool-first meets all Section 3.6 SEO/GEO invariants', async () => {
    const templateDir = resolve(resolveTemplatesDir(), 'tool-first')
    const res = await runCli(['project', 'qa', 'seo', '--dir', templateDir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      passed: boolean
      checks: Array<{ id: string; passed: boolean }>
    }
    expect(data.passed).toBe(true)
    const ids = data.checks.map((c) => c.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        'seo.h1_single',
        'seo.canonical',
        'seo.title_budget',
        'geo.discovery_files',
        'geo.answer_card',
        'geo.comparison_table',
        'geo.faq_jsonld_parity',
        'cwv.result_spacer',
        'seo.related_links_native_anchor',
        'cwv.responsive_picture',
        'seo.zero_undefined_leak',
        'geo.zero_login_wall',
      ]),
    )
    expect(data.checks.every((c) => c.passed)).toBe(true)
  })

  it('qa smoke verifies SSR HTML word count, canonical, title <= 60, and FAQ JSON-LD parity', async () => {
    const dir = makeTempDir('aisaas-smoke-')
    const goodHtml = join(dir, 'good.html')
    const fillerWords = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    writeFileSync(
      goodHtml,
      `<!doctype html>
<html>
<head>
  <title>Clean Instant Tool — Fast Check</title>
  <link rel="canonical" href="https://example.com/" />
  <meta name="robots" content="index, follow" />
</head>
<body>
  <h1>Clean Instant Tool</h1>
  <p>${fillerWords}</p>
  <details><summary>Is it free?</summary><p>Yes, it is completely free to start.</p></details>
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: 'Is it free?',
        acceptedAnswer: { '@type': 'Answer', text: 'Yes, it is completely free to start.' },
      },
    ],
  })}</script>
</body>
</html>`,
      'utf8',
    )

    const goodRes = await runCli(['project', 'qa', 'smoke', '--file', goodHtml, '--json'])
    expect(goodRes.exitCode).toBe(EXIT_CODES.OK)

    // Mismatched FAQ JSON-LD fails with exit 7
    const badHtml = join(dir, 'bad.html')
    writeFileSync(
      badHtml,
      `<!doctype html>
<html>
<head>
  <title>Bad Page</title>
  <link rel="canonical" href="https://example.com/" />
</head>
<body>
  <h1>Bad Page</h1>
  <p>${fillerWords}</p>
  <details><summary>Visible question</summary><p>Visible answer</p></details>
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: 'Hidden spoofed question',
        acceptedAnswer: { '@type': 'Answer', text: 'Not rendered on page' },
      },
    ],
  })}</script>
</body>
</html>`,
      'utf8',
    )

    const badRes = await runCli(['project', 'qa', 'smoke', '--file', badHtml, '--json'])
    expect(badRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
  })

  it('qa smoke verifies @graph FAQPage (including array @type and NBSP/entity normalization) and catches @graph mismatches', async () => {
    const dir = makeTempDir('aisaas-smoke-graph-')
    const fillerWords = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')

    const graphHtml = join(dir, 'graph-ok.html')
    writeFileSync(
      graphHtml,
      `<!doctype html>
<html>
<head>
  <title>Winter Arc Rules &amp; Guide</title>
  <link rel="canonical" href="https://example.com/ru/winter-arc-rules" />
</head>
<body>
  <h1>Winter Arc Rules</h1>
  <p>${fillerWords}</p>
  <details><summary>Какие правила у&nbsp;Winter Arc?</summary><p>Официального свода правил нет &mdash; 3&ndash;6 привычек на 90 дней.</p></details>
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Article', headline: 'Winter Arc Rules' },
      {
        '@type': ['FAQPage'],
        mainEntity: [
          {
            '@type': 'Question',
            name: 'Какие правила у\u00a0Winter Arc?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Официального свода правил нет \u2014 3\u20136 привычек на 90 дней.',
            },
          },
        ],
      },
    ],
  })}</script>
</body>
</html>`,
      'utf8',
    )

    const okRes = await runCli(['project', 'qa', 'smoke', '--file', graphHtml, '--json'])
    expect(okRes.exitCode).toBe(EXIT_CODES.OK)
    const okData = JSON.parse(okRes.stdout).data as {
      passed: boolean
      metrics: { faq_jsonld_count: number }
    }
    expect(okData.passed).toBe(true)
    expect(okData.metrics.faq_jsonld_count).toBe(1)

    const badGraphHtml = join(dir, 'graph-bad.html')
    writeFileSync(
      badGraphHtml,
      `<!doctype html>
<html>
<head>
  <title>Graph Mismatch Page</title>
  <link rel="canonical" href="https://example.com/mismatch" />
</head>
<body>
  <h1>Graph Mismatch</h1>
  <p>${fillerWords}</p>
  <details><summary>Visible Question?</summary><p>Visible answer text.</p></details>
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'FAQPage',
        mainEntity: [
          {
            '@type': 'Question',
            name: 'Visible Question?',
            acceptedAnswer: { '@type': 'Answer', text: 'Completely different JSON-LD answer.' },
          },
        ],
      },
    ],
  })}</script>
</body>
</html>`,
      'utf8',
    )

    const badGraphRes = await runCli(['project', 'qa', 'smoke', '--file', badGraphHtml, '--json'])
    expect(badGraphRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const badData = JSON.parse(badGraphRes.stdout).data as {
      passed: boolean
      metrics: { faq_jsonld_count: number }
    }
    expect(badData.passed).toBe(false)
    expect(badData.metrics.faq_jsonld_count).toBe(1)
  })

  it('qa seo-audit probes Astro site/ srcDir and dynamic/dist discovery files', async () => {
    const dir = makeTempDir('aisaas-astro-site-dir-')
    mkdirSync(join(dir, 'site', 'pages'), { recursive: true })
    mkdirSync(join(dir, 'site', 'layouts'), { recursive: true })
    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'dist'), { recursive: true })

    // Worker entry under src/ (no src/pages), Astro pages under site/pages
    writeFileSync(join(dir, 'src', 'index.js'), 'export default { fetch() { return new Response("ok") } }\n', 'utf8')
    writeFileSync(
      join(dir, 'site', 'layouts', 'Base.astro'),
      '<head><link rel="canonical" href="https://example.com/" /></head>\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'site', 'pages', 'index.astro'),
      '---\nconst title = "Astro Site Dir Tool"\n---\n<h1>Astro Site Dir Tool</h1>\n',
      'utf8',
    )
    writeFileSync(join(dir, 'site', 'pages', 'robots.txt.js'), 'export function GET() { return new Response("User-agent: *") }\n', 'utf8')
    writeFileSync(join(dir, 'site', 'pages', 'sitemap.xml.ts'), 'export function GET() { return new Response("<urlset/>") }\n', 'utf8')
    writeFileSync(join(dir, 'dist', 'llms.txt'), '# Astro Site Dir Tool\n', 'utf8')

    const res = await runCli(['project', 'qa', 'seo', '--dir', dir, '--json'])
    const data = JSON.parse(res.stdout).data as {
      checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
    }
    const byId = Object.fromEntries(data.checks.map((c) => [c.id, c]))
    expect(byId['seo.h1_single']?.passed).toBe(true)
    expect(byId['seo.canonical']?.passed).toBe(true)
    expect(byId['seo.title_budget']?.passed).toBe(true)
    expect(byId['geo.discovery_files']?.passed).toBe(true)
    expect(byId['geo.discovery_files']?.details).toEqual({
      robots: true,
      llms: true,
      sitemap: true,
    })
  })

  it('app adopt detects Astro site/pages, site/content/pages/*.html, Next src/app/**/page.*, root worker, and dynamic llms.txt', async () => {
    const astroDir = makeTempDir('aisaas-adopt-astro-')
    mkdirSync(join(astroDir, 'site', 'pages'), { recursive: true })
    mkdirSync(join(astroDir, 'site', 'content', 'pages'), { recursive: true })
    mkdirSync(join(astroDir, 'src'), { recursive: true })
    writeFileSync(join(astroDir, 'package.json'), JSON.stringify({ dependencies: { astro: '^5.0.0' } }), 'utf8')
    writeFileSync(join(astroDir, 'site', 'pages', '[...page].astro'), '<h1>Hello</h1>\n', 'utf8')
    writeFileSync(join(astroDir, 'site', 'pages', 'llms.txt.js'), 'export function GET() {}\n', 'utf8')
    writeFileSync(join(astroDir, 'site', 'content', 'pages', 'dry-january.html'), '<h1>Dry Jan</h1>\n', 'utf8')
    writeFileSync(join(astroDir, 'src', 'index.js'), 'export default { fetch() {} }\n', 'utf8')

    const astroRes = await runCli(['project', 'adopt', '--dir', astroDir, '--dry-run', '--json'])
    expect(astroRes.exitCode).toBe(EXIT_CODES.OK)
    const astroData = JSON.parse(astroRes.stdout).data as {
      detected: { framework: string; route_count: number; routes: string[]; server_routes: string[] }
      gaps: Array<{ area: string; message: string }>
    }
    expect(astroData.detected.framework).toBe('astro')
    expect(astroData.detected.route_count).toBe(3)
    expect(astroData.detected.routes).toEqual(
      expect.arrayContaining([
        'site/pages/[...page].astro',
        'site/pages/llms.txt.js',
        'site/content/pages/dry-january.html',
      ]),
    )
    expect(astroData.detected.server_routes).toContain('src/index.js')
    expect(astroData.gaps.some((g) => g.area === 'seo_geo')).toBe(false)

    const nextDir = makeTempDir('aisaas-adopt-next-')
    mkdirSync(join(nextDir, 'src', 'app', 'tools', 'byte-counter'), { recursive: true })
    writeFileSync(join(nextDir, 'package.json'), JSON.stringify({ dependencies: { next: '^15.0.0' } }), 'utf8')
    writeFileSync(join(nextDir, 'src', 'app', 'page.tsx'), 'export default function Home() {}\n', 'utf8')
    writeFileSync(
      join(nextDir, 'src', 'app', 'tools', 'byte-counter', 'page.tsx'),
      'export default function ByteCounter() {}\n',
      'utf8',
    )
    writeFileSync(join(nextDir, 'src', 'worker.ts'), 'export default { fetch() {} }\n', 'utf8')

    const nextRes = await runCli(['project', 'adopt', '--dir', nextDir, '--dry-run', '--json'])
    expect(nextRes.exitCode).toBe(EXIT_CODES.OK)
    const nextData = JSON.parse(nextRes.stdout).data as {
      detected: { framework: string; route_count: number; routes: string[]; server_routes: string[] }
    }
    expect(nextData.detected.framework).toBe('next')
    expect(nextData.detected.route_count).toBe(2)
    expect(nextData.detected.routes).toEqual(
      expect.arrayContaining(['src/app/page.tsx', 'src/app/tools/byte-counter/page.tsx']),
    )
    expect(nextData.detected.server_routes).toContain('src/worker.ts')
  })

  it('doctor --scope contract passes and ticket create/list/close persists local state', async () => {
    const auditRes = await runCli(['doctor', '--scope', 'contract', '--json'])
    expect(auditRes.exitCode).toBe(EXIT_CODES.OK)

    const dir = makeTempDir('aisaas-findings-')
    const createRes = await runCli([
      'ops',
      'ticket',
      'create',
      '--project',
      'demo-tool',
      '--env',
      'local',
      '--type',
      'seo',
      '--title',
      'Missing canonical tag',
      '--priority',
      'P1',
      '--dir',
      dir,
      '--json',
    ])
    expect(createRes.exitCode).toBe(EXIT_CODES.OK)
    const payload = JSON.parse(createRes.stdout).data as Record<string, unknown>
    const tObj = (payload.ticket as Record<string, unknown>) ?? payload
    const createdId = String(tObj.ticket_id ?? tObj.id ?? '')

    const closeRes = await runCli([
      'ops',
      'ticket',
      'close',
      createdId,
      '--env',
      'local',
      '--reason',
      'fixed',
      '--dir',
      dir,
      '--json',
    ])
    expect(closeRes.exitCode).toBe(EXIT_CODES.OK)

    const listRes = await runCli([
      'ops',
      'ticket',
      'list',
      '--env',
      'local',
      '--dir',
      dir,
      '--json',
    ])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
  })

  it('app logs reads local structured runtime logs with level filtering', async () => {
    const dir = makeTempDir('aisaas-app-logs-')
    mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'state', 'logs.jsonl'),
      [
        JSON.stringify({ log_id: 'log-001', level: 'info', message: 'Started worker' }),
        JSON.stringify({ log_id: 'log-002', level: 'error', message: 'D1 query timeout' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const res = await runCli([
      'project',
      'logs',
      '--level',
      'error',
      '--dir',
      dir,
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as { count: number; entries: Array<{ log_id: string }> }
    expect(data.count).toBe(1)
    expect(data.entries[0].log_id).toBe('log-002')
  })

  it('skill install installs to agent dirs, updates aisaas.lock, passes doctor --scope skills, and protects local edits', async () => {
    const dir = makeTempDir('aisaas-skills-')
    const setupRes = await runCli([
      'skill',
      'install',
      '--agent',
      'codex',
      '--dir',
      dir,
      '--json',
    ])
    expect(setupRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(dir, 'aisaas.lock'))).toBe(true)

    const doctorRes = await runCli(['doctor', '--scope', 'skills', '--dir', dir, '--json'])
    expect(doctorRes.exitCode).toBe(EXIT_CODES.OK)

    writeFileSync(
      join(dir, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md'),
      '# Locally customized skill\n',
      'utf8',
    )
    const conflictRes = await runCli([
      'skill',
      'install',
      '--agent',
      'codex',
      '--dir',
      dir,
      '--json',
    ])
    expect(conflictRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)

    const resolveRes = await runCli(['skill', 'resolve', '--category', 'seo', '--json'])
    expect(resolveRes.exitCode).toBe(EXIT_CODES.OK)
    const matched = (JSON.parse(resolveRes.stdout).data as { matched: Array<{ id: string }> }).matched
    expect(matched.map((m) => m.id)).toContain('aisaaskit-seo-geo')
  })
})

function createMockPlaywright(opts: {
  cls?: number
  desktopOverflow?: boolean
  mobileOverflow?: boolean
  consoleErrors?: string[]
  pageErrors?: string[]
  failedResponses?: Array<{ url: string; status: number; method?: string }>
  throwOnGoto?: Error
} = {}) {
  const listeners = new Map<string, Array<(...args: any[]) => void>>()
  let launchOpts: Record<string, unknown> | undefined
  let contextOpts: Record<string, unknown> | undefined
  let navigatedUrl: string | undefined
  let initScripts: unknown[] = []
  let viewportHistory: Array<{ width: number; height: number }> = []
  let screenshotOpts: { path: string; fullPage?: boolean } | undefined
  let browserClosed = false
  let contextClosed = false
  let evaluateCall = 0

  const page = {
    on(event: string, fn: (...args: any[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    async addInitScript(script: unknown) {
      initScripts.push(script)
    },
    async setViewportSize(size: { width: number; height: number }) {
      viewportHistory.push(size)
    },
    async goto(url: string) {
      navigatedUrl = url
      if (opts.throwOnGoto) throw opts.throwOnGoto
      for (const msg of opts.consoleErrors ?? []) {
        for (const fn of listeners.get('console') ?? []) {
          fn({ type: () => 'error', text: () => msg })
        }
      }
      // Also emit a non-error console log to ensure only errors are captured
      for (const fn of listeners.get('console') ?? []) {
        fn({ type: () => 'log', text: () => 'harmless info log' })
      }
      for (const errMsg of opts.pageErrors ?? []) {
        for (const fn of listeners.get('pageerror') ?? []) {
          fn(new Error(errMsg))
        }
      }
      for (const res of opts.failedResponses ?? []) {
        for (const fn of listeners.get('response') ?? []) {
          fn({
            status: () => res.status,
            url: () => res.url,
            request: () => ({ method: () => res.method ?? 'GET' }),
          })
        }
      }
    },
    async waitForLoadState() {},
    async evaluate() {
      evaluateCall++
      if (evaluateCall === 1) return opts.cls ?? 0
      if (evaluateCall === 2) return opts.desktopOverflow ?? false
      return opts.mobileOverflow ?? false
    },
    async screenshot(sOpts: { path: string; fullPage?: boolean }) {
      screenshotOpts = sOpts
      writeFileSync(sOpts.path, Buffer.from('fake-png-bytes'))
    },
  }

  const context = {
    async newPage() {
      return page
    },
    async close() {
      contextClosed = true
    },
  }

  const browser = {
    async newContext(cOpts?: Record<string, unknown>) {
      contextOpts = cOpts
      return context
    },
    async close() {
      browserClosed = true
    },
  }

  const module = {
    chromium: {
      async launch(lOpts?: Record<string, unknown>) {
        launchOpts = lOpts
        return browser
      },
    },
  }

  return {
    module,
    getState: () => ({
      launchOpts,
      contextOpts,
      navigatedUrl,
      initScripts,
      viewportHistory,
      screenshotOpts,
      browserClosed,
      contextClosed,
    }),
  }
}

describe('qa walkthrough Playwright browser support', () => {
  it('returns structured unavailable fallback when Playwright is not installed', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-missing-')
    const result = await runPlaywrightWalkthrough({
      url: 'https://example.com',
      screenshotDir,
      playwrightLoader: async () => {
        throw new Error('Cannot find module playwright')
      },
    })

    expect(result).toEqual({
      available: false,
      reason: 'playwright_not_installed',
      hint: expect.stringMatching(/playwright/i),
    })
  })

  it('passes cleanly on healthy page, tags QA URL & header, saves screenshot, and closes browser', async () => {
    const screenshotDir = join(makeTempDir('aisaas-pw-pass-'), 'shots')
    const mock = createMockPlaywright({
      cls: 0.02,
      desktopOverflow: false,
      mobileOverflow: false,
      failedResponses: [{ url: 'https://example.com/favicon.ico', status: 404 }],
    })

    const prevExecPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = '/usr/bin/chromium'
    let result: Awaited<ReturnType<typeof runPlaywrightWalkthrough>>
    try {
      result = await runPlaywrightWalkthrough({
        url: 'https://example.com/tool?ref=home',
        screenshotDir,
        viewport: { width: 1440, height: 900 },
        mobileCheck: true,
        playwrightLoader: async () => mock.module,
      })
    } finally {
      if (prevExecPath === undefined) {
        delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      } else {
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = prevExecPath
      }
    }

    expect(result.available).toBe(true)
    if (!result.available) return

    const state = mock.getState()
    expect(result.verdict).toBe('passed')
    expect(result.url).toBe('https://example.com/tool?ref=home&utm_source=qa')
    expect(state.navigatedUrl).toBe('https://example.com/tool?ref=home&utm_source=qa')
    expect(state.launchOpts).toMatchObject({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
      executablePath: '/usr/bin/chromium',
    })
    expect(state.contextOpts).toEqual({
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'X-AISaaS-QA': '1' },
    })
    expect(state.initScripts.length).toBe(1)
    expect(state.viewportHistory).toEqual([
      { width: 1024, height: 768 },
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ])
    expect(result.console_errors).toEqual([])
    expect(result.page_errors).toEqual([])
    expect(result.failed_requests).toEqual([])
    expect(result.cls_score).toBe(0.02)
    expect(result.horizontal_overflow_desktop).toBe(false)
    expect(result.horizontal_overflow_mobile).toBe(false)
    expect(result.screenshot_path).toMatch(/walkthrough-.*\.png$/)
    expect(existsSync(result.screenshot_path)).toBe(true)
    expect(state.browserClosed).toBe(true)
    expect(state.contextClosed).toBe(true)
  })

  it('fails walkthrough on console errors, uncaught page errors, and records >=400 responses', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-console-')
    const mock = createMockPlaywright({
      cls: 0.01,
      consoleErrors: ['Uncaught TypeError: Cannot read properties of undefined'],
      pageErrors: ['ReferenceError: foo is not defined'],
      failedResponses: [{ url: 'https://example.com/api/data', status: 500, method: 'POST' }],
    })

    const result = await runPlaywrightWalkthrough({
      url: 'https://example.com/?utm_source=custom_qa',
      screenshotDir,
      playwrightLoader: async () => mock.module,
    })

    expect(result.available).toBe(true)
    if (!result.available) return

    expect(result.url).toBe('https://example.com/?utm_source=custom_qa')
    expect(result.verdict).toBe('failed')
    expect(result.console_errors).toEqual(['Uncaught TypeError: Cannot read properties of undefined'])
    expect(result.page_errors).toEqual(['ReferenceError: foo is not defined'])
    expect(result.failed_requests).toEqual([
      { url: 'https://example.com/api/data', status: 500, method: 'POST' },
    ])
    expect(mock.getState().browserClosed).toBe(true)
  })

  it('fails walkthrough when CLS exceeds 0.1 threshold', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-cls-')
    const mock = createMockPlaywright({ cls: 0.24 })

    const result = await runPlaywrightWalkthrough({
      url: 'https://example.com',
      screenshotDir,
      playwrightLoader: async () => mock.module,
    })

    expect(result.available).toBe(true)
    if (!result.available) return

    expect(result.verdict).toBe('failed')
    expect(result.cls_score).toBe(0.24)
    expect(result.failures.some((f) => /CLS/i.test(f))).toBe(true)
    expect(mock.getState().browserClosed).toBe(true)
  })

  it('fails walkthrough on mobile horizontal overflow at 390x844 and always closes browser on errors', async () => {
    const screenshotDir = makeTempDir('aisaas-pw-mobile-')
    const mockOverflow = createMockPlaywright({
      cls: 0,
      desktopOverflow: false,
      mobileOverflow: true,
    })

    const overflowRes = await runPlaywrightWalkthrough({
      url: 'https://example.com',
      screenshotDir,
      playwrightLoader: async () => mockOverflow.module,
    })
    expect(overflowRes.available).toBe(true)
    if (overflowRes.available) {
      expect(overflowRes.verdict).toBe('failed')
      expect(overflowRes.horizontal_overflow_desktop).toBe(false)
      expect(overflowRes.horizontal_overflow_mobile).toBe(true)
    }
    expect(mockOverflow.getState().browserClosed).toBe(true)

    const mockThrow = createMockPlaywright({ throwOnGoto: new Error('net::ERR_CONNECTION_REFUSED') })
    await expect(
      runPlaywrightWalkthrough({
        url: 'https://example.com',
        screenshotDir,
        playwrightLoader: async () => mockThrow.module,
      }),
    ).rejects.toThrow('net::ERR_CONNECTION_REFUSED')
    expect(mockThrow.getState().browserClosed).toBe(true)
  })

  it('integrates --browser, --screenshot-dir, and --viewport into qa walkthrough CLI command', async () => {
    const parsed = parseArgv(['qa', 'walkthrough', '--browser', '--url', 'https://example.com'])
    expect(parsed.flags['browser']).toBe(true)
    expect(parsed.flags['url']).toBe('https://example.com')

    // Missing --url with --browser fails with INVALID_ARGS
    const missingUrl = await runCli(['project', 'qa', 'walkthrough', '--browser', '--json'])
    expect(missingUrl.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    // End-to-end CLI invocation with local HTTP server + AISAAS_PLAYWRIGHT_PATH mock
    const dir = makeTempDir('aisaas-walkthrough-cli-')
    const screenshotDir = join(dir, 'custom-shots')
    const mockPwPath = join(dir, 'mock-playwright.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      let evalIdx = 0;
      const page = {
        on() {},
        async addInitScript() {},
        async setViewportSize() {},
        async goto() {},
        async waitForLoadState() {},
        async evaluate() {
          evalIdx++;
          return evalIdx === 1 ? 0.03 : false;
        },
        async screenshot(opts) {
          fs.writeFileSync(opts.path, Buffer.from('png'));
        },
      };
      return {
        async newContext() {
          return { async newPage() { return page; }, async close() {} };
        },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )

    const fillerWords = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Walkthrough Demo</title><link rel="canonical" href="http://127.0.0.1/" /></head><body><h1>Walkthrough Demo</h1><p>${fillerWords}</p></body></html>`)
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const addr = server.address() as { port: number }
    const prevPwPath = process.env.AISAAS_PLAYWRIGHT_PATH
    process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath

    try {
      const templateDir = resolve(resolveTemplatesDir(), 'tool-first')
      const res = await runCli([
        'project', 'qa',
        'walkthrough',
        '--dir',
        templateDir,
        '--url',
        `http://127.0.0.1:${addr.port}/`,
        '--browser',
        '--screenshot-dir',
        screenshotDir,
        '--viewport',
        '1366x768',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout) as {
        verdict: string
        data: {
          journeys: Array<{ id: string; status: string }>
          evidence_refs: string[]
          browser_evidence: {
            available: boolean
            verdict: string
            cls_score: number
            viewport: { width: number; height: number }
            screenshot_path: string
          }
        }
      }
      expect(env.data.journeys).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'seo-geo-static-guard', status: 'passed' }),
          expect.objectContaining({ id: 'live-smoke', status: 'passed' }),
          expect.objectContaining({ id: 'browser-walkthrough', status: 'passed' }),
        ]),
      )
      expect(env.data.browser_evidence.available).toBe(true)
      expect(env.data.browser_evidence.verdict).toBe('passed')
      expect(env.data.browser_evidence.cls_score).toBe(0.03)
      expect(env.data.browser_evidence.viewport).toEqual({ width: 1366, height: 768 })
      expect(existsSync(env.data.browser_evidence.screenshot_path)).toBe(true)
      expect(env.data.evidence_refs).toContain(`screenshot:${env.data.browser_evidence.screenshot_path}`)
    } finally {
      if (prevPwPath === undefined) {
        delete process.env.AISAAS_PLAYWRIGHT_PATH
      } else {
        process.env.AISAAS_PLAYWRIGHT_PATH = prevPwPath
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })
})
