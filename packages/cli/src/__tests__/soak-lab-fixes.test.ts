import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli } from '../index.js'
import { deriveSandboxDomain, sanitizeDomain } from '../services/project/index.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import {
  probeSerpWithCache,
  runGoogleSuggest,
  type FetchLike,
} from '../services/discover/index.js'
import {
  compileAppGraph,
  pushAppGraphToDashboard,
  resolveGraphDashboardConfig,
} from '../services/project/graph.js'
import { auditProjectSeoGeo } from '../services/project/seo-audit.js'
import { runAppUpgrade } from '../services/project/version-policy.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Soak lab P0/P1/P2 regressions (Wave-1 & Wave-2)', () => {
  it('Bug 1 (P0): app upgrade resolves per-package policy recommended versions and NEVER downgrades @aisaaskit/kit', async () => {
    const root = makeTempDir('aisaas-upgrade-nodowngrade-')
    const appDir = join(root, 'demo')
    const initRes = await runCli(
      ['project', 'init', 'Demo Tool', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Case A: core=^0.1.0, kit=^0.2.0 -> upgrades core to ^0.1.4 and kit to ^0.2.4 (never downgrades kit to ^0.1.4!)
    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    pkg.dependencies['@aisaaskit/core'] = '^0.1.0'
    pkg.dependencies['@aisaaskit/kit'] = '^0.2.0'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    const plan = runAppUpgrade(appDir, { apply: true, dryRun: false })
    expect(plan.applied).toBe(true)
    const updatedPkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    expect(updatedPkg.dependencies['@aisaaskit/core']).toBe(
      `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}`,
    )
    expect(updatedPkg.dependencies['@aisaaskit/kit']).toBe(
      `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended}`,
    )
    expect(plan.after.status).toBe('up_to_date')

    // Case B: kit already higher (^0.5.0) than policy recommended (0.2.2) or explicit --target 0.2.0 -> NEVER downgrade!
    updatedPkg.dependencies['@aisaaskit/kit'] = '^0.5.0'
    writeFileSync(pkgPath, JSON.stringify(updatedPkg, null, 2) + '\n', 'utf8')

    const noDowngrade = runAppUpgrade(appDir, { targetVersion: '0.2.0', apply: true, dryRun: false })
    const afterPkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    expect(afterPkg.dependencies['@aisaaskit/kit']).toBe('^0.5.0')
    expect(noDowngrade.package_changes.find((c) => c.package === '@aisaaskit/kit')?.action).toBe('unchanged')
  })

  it('Bug 2 (P0): kit tracking (used by both templates) classifies sandbox human traffic as human, preserves visitor-* IDs, detects ?qa=1/?qa=true, and accepts batches', async () => {
    const templatesDir = resolveTemplatesDir()
    // v0.2.16: templates no longer carry their own server/routes/tracking.ts; they wire @aisaaskit/kit/tracking.
    for (const tpl of ['tool-first', 'game-portal']) {
      expect(existsSync(resolve(templatesDir, tpl, 'server/routes/tracking.ts'))).toBe(false)
      expect(readFileSync(resolve(templatesDir, tpl, 'server/index.ts'), 'utf8')).toMatch(
        /import \{[^}]*createCollectHandler[^}]*\} from '@aisaaskit\/kit\/tracking'/,
      )
    }
    const kitTracking = await import(resolve(templatesDir, '..', 'packages', 'kit', 'dist', 'tracking.js'))

    for (const [label, mod] of [['kit', kitTracking]] as const) {
      // 1. Real human traffic on sandbox MUST be human (is_internal: false)
      const sandboxHuman = mod.classifyTraffic(
        new Request('https://app-sandbox.workers.dev/e', { method: 'POST' }),
        { event_name: 'page_view', visitor_id: 'visitor-abc123', path: '/', props: {} },
        'sandbox',
      )
      expect(sandboxHuman.is_internal, `${label} sandbox human`).toBe(false)
      expect(sandboxHuman.traffic, `${label} sandbox human traffic`).toBe('human')

      // 2. qa-* and ephemeral-* prefixes ARE internal
      const qaPrefix = mod.classifyTraffic(
        new Request('https://app.example.com/e', { method: 'POST' }),
        { event_name: 'page_view', visitor_id: 'qa-bot-1', path: '/', props: {} },
        'production',
      )
      expect(qaPrefix.is_internal, `${label} qa- prefix`).toBe(true)

      const ephPrefix = mod.classifyTraffic(
        new Request('https://app.example.com/e', { method: 'POST' }),
        { event_name: 'page_view', visitor_id: 'ephemeral-anon', path: '/', props: {} },
        'production',
      )
      expect(ephPrefix.is_internal, `${label} ephemeral- prefix`).toBe(true)

      // 3. ?qa=1 and ?qa=true and X-AISaaS-QA: 1 are internal
      const qaParam1 = mod.classifyTraffic(
        new Request('https://app-sandbox.workers.dev/e?qa=1', { method: 'POST' }),
        { event_name: 'page_view', visitor_id: 'visitor-abc123', path: '/', props: {} },
        'sandbox',
      )
      expect(qaParam1.is_internal, `${label} ?qa=1`).toBe(true)

      const qaParamTrue = mod.classifyTraffic(
        new Request('https://app-sandbox.workers.dev/e?qa=true', { method: 'POST' }),
        { event_name: 'page_view', visitor_id: 'visitor-abc123', path: '/', props: {} },
        'sandbox',
      )
      expect(qaParamTrue.is_internal, `${label} ?qa=true`).toBe(true)

      const qaHeader = mod.classifyTraffic(
        new Request('https://app-sandbox.workers.dev/e', {
          method: 'POST',
          headers: { 'X-AISaaS-QA': '1' },
        }),
        { event_name: 'page_view', visitor_id: 'visitor-abc123', path: '/', props: {} },
        'sandbox',
      )
      expect(qaHeader.is_internal, `${label} X-AISaaS-QA`).toBe(true)

      // 4. Accepts both single event object and { events: [...] } batch payloads
      const single = mod.parseCollectEventPayloads({
        event_name: 'page_view',
        visitor_id: 'visitor-1',
        path: '/',
      })
      expect(single.ok).toBe(true)
      if (single.ok) {
        expect(single.isBatch).toBe(false)
        expect(single.events).toHaveLength(1)
      }

      const batch = mod.parseCollectEventPayloads({
        events: [
          { event_name: 'page_view', visitor_id: 'visitor-1', path: '/' },
          { event_name: 'page_view', visitor_id: 'visitor-2', path: '/pricing' },
        ],
      })
      expect(batch.ok).toBe(true)
      if (batch.ok) {
        expect(batch.isBatch).toBe(true)
        expect(batch.events).toHaveLength(2)
      }
    }

    // 5. Freshly scaffolded tool-first and game-portal pass `aisaas doctor` with 0 warnings
    //    and game-portal has aligned events, placeholder SVG covers, and ROBOTS_NOINDEX support
    const root = makeTempDir('aisaas-templates-check-')
    for (const tpl of ['tool-first', 'game-portal'] as const) {
      const appDir = join(root, `fresh-${tpl}`)
      const initRes = await runCli(
        ['project', 'init', `Fresh ${tpl}`, '--template', tpl, '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'))
      expect(pkg.dependencies['@aisaaskit/core']).toBe(
        `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}`,
      )
      expect(pkg.dependencies['@aisaaskit/kit']).toBe(
        `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended}`,
      )

      const docRes = await runCli(['doctor', '--dir', appDir, '--json'], { cwd: root })
      expect(docRes.exitCode).toBe(EXIT_CODES.OK)
      const docEnv = JSON.parse(docRes.stdout)
      expect(docEnv.data.healthy).toBe(true)
      expect(docEnv.data.sdk_version_status).toBe('up_to_date')
      expect(docEnv.notices).toHaveLength(0)

      const serverSrc = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      expect(serverSrc).toContain("app.post('/e'")
      expect(serverSrc).toContain("app.post('/api/events'")
      // Dashboard forwarding (DASHBOARD service binding) lives in @aisaaskit/kit/tracking since v0.2.16
      expect(serverSrc).toContain("from '@aisaaskit/kit/tracking'")
      if (tpl === 'tool-first') {
        const commerceSrc = readFileSync(join(appDir, 'server', 'commerce.ts'), 'utf8')
        expect(commerceSrc).toContain('@aisaaskit/kit/commerce')
        expect(commerceSrc).toContain('createCommerce')
      }
    }

    const gpDir = join(root, 'fresh-game-portal')
    const gpTrackingSrc = readFileSync(join(gpDir, 'shared', 'tracking.ts'), 'utf8')
    for (const ev of ['page_view', 'game_loaded', 'game_started', 'game_completed']) {
      expect(gpTrackingSrc).toContain(`${ev}:`)
    }
    const gpCatalog = JSON.parse(readFileSync(join(gpDir, 'content', 'games.json'), 'utf8')) as {
      games: Array<{ cover: { fallback: string; avif?: string; webp?: string } }>
    }
    for (const g of gpCatalog.games) {
      expect(g.cover.avif).toBeUndefined()
      expect(g.cover.webp).toBeUndefined()
      expect(g.cover.fallback).toMatch(/^\/covers\/.+\.svg$/)
      expect(existsSync(join(gpDir, 'public', g.cover.fallback.slice(1)))).toBe(true)
    }
    const gpServer = readFileSync(join(gpDir, 'server', 'index.ts'), 'utf8')
    expect(gpServer).toContain('isSandboxNoindex')
    expect(gpServer).toContain('buildPageHeadMeta')
    const gpIndexHtml = readFileSync(join(gpDir, 'index.html'), 'utf8')
    expect(gpIndexHtml).not.toContain('content="index, follow"')
  })

  it('Bug 3 (P1): app init --domain strips https:// and trailing /, and never creates sandbox.*.workers.dev double-subdomain', async () => {
    expect(sanitizeDomain('https://My-Tool.example.com/')).toBe('my-tool.example.com')
    expect(sanitizeDomain('http://demo.example-account.workers.dev/foo')).toBe('demo.example-account.workers.dev')
    expect(deriveSandboxDomain('https://my-tool.example.com/')).toBe('sandbox.my-tool.example.com')
    expect(deriveSandboxDomain('https://my-tool.example-account.workers.dev/')).toBe(
      'my-tool-sandbox.example-account.workers.dev',
    )
    expect(deriveSandboxDomain('my-tool-sandbox.example-account.workers.dev')).toBe(
      'my-tool-sandbox.example-account.workers.dev',
    )

    const root = makeTempDir('aisaas-domain-sanitize-')

    // Case 1: Custom domain with protocol and trailing slash
    const customDir = join(root, 'custom-site')
    const customInit = await runCli(
      [
        'project',
        'init',
        'Custom Site',
        '--template',
        'tool-first',
        '--domain',
        'https://my-tool.example.com/',
        '--dir',
        customDir,
        '--json',
      ],
      { cwd: root },
    )
    expect(customInit.exitCode).toBe(EXIT_CODES.OK)
    const customCfg = readFileSync(join(customDir, 'aisaas.config.ts'), 'utf8')
    expect(customCfg).not.toContain('https://https://')
    expect(customCfg).toContain("production: 'https://my-tool.example.com'")
    expect(customCfg).toContain("sandbox: 'https://sandbox.my-tool.example.com'")

    // Case 2: *.workers.dev domain -> <worker>-sandbox.<rest>, never sandbox.*.workers.dev
    const workerDir = join(root, 'worker-site')
    const workerInit = await runCli(
      [
        'project',
        'init',
        'Worker Site',
        '--template',
        'game-portal',
        '--domain',
        'https://arcade-app.example-account.workers.dev/',
        '--dir',
        workerDir,
        '--json',
      ],
      { cwd: root },
    )
    expect(workerInit.exitCode).toBe(EXIT_CODES.OK)
    const workerCfg = readFileSync(join(workerDir, 'aisaas.config.ts'), 'utf8')
    expect(workerCfg).not.toContain('https://https://')
    expect(workerCfg).not.toContain('sandbox.arcade-app')
    expect(workerCfg).toContain("sandbox: 'https://arcade-app-sandbox.example-account.workers.dev'")
    expect(workerCfg).toContain("production: 'https://arcade-app.example-account.workers.dev'")

    // Case 3: already-sandbox *.workers.dev domain -> reused directly
    const sbWorkerDir = join(root, 'sb-worker-site')
    const sbInit = await runCli(
      [
        'project',
        'init',
        'SB Worker',
        '--template',
        'tool-first',
        '--domain',
        'https://crm-sandbox.example-account.workers.dev/',
        '--dir',
        sbWorkerDir,
        '--json',
      ],
      { cwd: root },
    )
    expect(sbInit.exitCode).toBe(EXIT_CODES.OK)
    const sbCfg = readFileSync(join(sbWorkerDir, 'aisaas.config.ts'), 'utf8')
    expect(sbCfg).toContain("sandbox: 'https://crm-sandbox.example-account.workers.dev'")
    expect(sbCfg).not.toContain('sandbox-sandbox')
  })

  it('Bug 4 (P1): discover SERP pins English locale & encodes multi-word queries, filters off-topic suggestions, and sets suggested_domain=null when all domains are registered', async () => {
    const cacheDir = makeTempDir('aisaas-discover-quality-')
    const seenRequests: Array<{ url: string; body: string }> = []

    const serpFetch: FetchLike = async (input, init) => {
      const u = String(input)
      const body = typeof init?.body === 'string' ? init.body : ''
      seenRequests.push({ url: u, body })
      if (u.includes('lite.duckduckgo.com')) {
        // Return a mix of Chinese Baidu/Zhihu results and valid English results
        return new Response(
          `<a class="result-link" href="https://zhidao.baidu.com/question/123">百度知道</a>
           <a class="result-link" href="https://www.zhihu.com/question/456">知乎讨论</a>
           <a class="result-link" href="https://www.reddit.com/r/coldemail/1">Cold Email Spam Checker Tips</a>
           <a class="result-link" href="https://mailtester.example.com/">Cold Email Deliverability Test</a>`,
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const serpRes = await probeSerpWithCache({
      query: 'cold email spam checker',
      dir: cacheDir,
      fetchImpl: serpFetch,
    })
    expect(serpRes.degraded).toBe(false)
    expect(seenRequests[0].body).toContain('q=cold%20email%20spam%20checker')
    expect(seenRequests[0].body).toContain('kl=us-en')
    // Chinese Baidu/Zhihu portals filtered out for English query
    expect(serpRes.results.map((r) => r.domain)).toEqual(['reddit.com', 'mailtester.example.com'])

    // Off-topic suggestion filtering on --expand
    const suggestFetch: FetchLike = async (input) => {
      const q = new URL(String(input)).searchParams.get('q') ?? ''
      return new Response(
        JSON.stringify([
          q,
          [
            'how to make pancakes',
            'best free video games',
            'saas runway calculator spreadsheet',
            'startup runway forecast template',
          ],
        ]),
        { status: 200 },
      )
    }
    const sugRes = await runGoogleSuggest('saas runway calculator', {
      expand: true,
      fetchImpl: suggestFetch,
    })
    const keywords = sugRes.suggestions.map((s) => s.keyword)
    expect(keywords).not.toContain('how to make pancakes')
    expect(keywords).not.toContain('best free video games')
    expect(keywords[0]).toBe('saas runway calculator spreadsheet')
    expect(keywords).toContain('startup runway forecast template')

    // discover brief when ALL candidate domains are registered -> suggested_domain=null & no registered domain in next_init_command
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('suggestqueries.google.com') || u.includes('duckduckgo.com/ac/')) {
        return new Response(
          JSON.stringify(['saas runway', ['saas runway calculator', 'saas runway template']]),
          { status: 200 },
        )
      }
      if (u.includes('hn.algolia.com')) return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      if (u.includes('api.github.com')) return new Response(JSON.stringify({ items: [] }), { status: 200 })
      if (u.includes('pullpush.io') || u.includes('reddit.com')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      if (u.includes('rdap.')) {
        // Every domain returns 200 (registered)
        return new Response(JSON.stringify({ ldhName: 'registered.com' }), { status: 200 })
      }
      if (u.includes('lite.duckduckgo.com')) {
        return new Response(
          `<a class="result-link" href="https://www.reddit.com/r/saas/1">SaaS Runway Discussion</a>`,
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    })

    const briefRes = await runCli([
      'discover',
      'brief',
      '--seed',
      'saas',
      'runway',
      'calculator',
      '--json',
    ])
    expect(briefRes.exitCode).toBe(EXIT_CODES.OK)
    const briefEnv = JSON.parse(briefRes.stdout)
    expect(briefEnv.data.seed).toBe('saas runway calculator')
    expect(briefEnv.data.available_domains).toEqual([])
    expect(briefEnv.data.suggested_domain).toBeNull()
    expect(briefEnv.data.next_init_command).not.toContain('--domain')
    expect(briefEnv.notices.some((n: string) => /no available/i.test(n))).toBe(true)
  })

  it('Bug 5 (P1) & Wave-2 Fix 2: qa seo-audit recognizes @aisaaskit/kit/seo helpers, ignores arbitrary TS title strings, and strips <script> from zero_undefined_leak', () => {
    const dir = makeTempDir('aisaas-seo-kit-helpers-')
    mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'layouts'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'components'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'data'), { recursive: true })
    mkdirSync(join(dir, 'public'), { recursive: true })

    writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n')
    writeFileSync(join(dir, 'public', 'llms.txt'), '# Runway Calc\n')
    writeFileSync(join(dir, 'public', 'sitemap.xml'), '<urlset></urlset>\n')

    // Arbitrary data file that sorts BEFORE landing.ts and has a 90-char feature card title
    writeFileSync(
      join(dir, 'web', 'src', 'data', 'cards.ts'),
      `export const FEATURE_CARDS = [
  { title: 'This is a deliberately long feature card title exceeding sixty characters by a wide margin' },
]
`,
      'utf8',
    )

    // Layout uses @aisaaskit/kit/seo renderPageHeadHtml (no literal rel="canonical" in .astro!)
    writeFileSync(
      join(dir, 'web', 'src', 'layouts', 'BaseLayout.astro'),
      `---
import { buildPageHeadMeta, renderPageHeadHtml } from '@aisaaskit/kit/seo'
const meta = buildPageHeadMeta({
  title: 'SaaS Runway Calculator',
  description: 'Model burn rate and cash runway.',
  canonicalUrl: 'https://runway.example.com/',
  env: 'production',
})
const headHtml = renderPageHeadHtml(meta)
---
<!doctype html>
<html>
  <head set:html={headHtml}></head>
  <body><slot /></body>
</html>
`,
      'utf8',
    )

    // Entry page includes valid JS `typeof crypto !== 'undefined'` inside <script>
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'index.astro'),
      `---
import BaseLayout from '../layouts/BaseLayout.astro'
const faqs = [
  { question: 'How is runway calculated?', answer: 'Cash divided by monthly net burn.' },
  { question: 'Is it free?', answer: 'Yes, completely free.' },
]
---
<BaseLayout>
  <h1>SaaS Runway Calculator</h1>
  <ResponsivePicture src="/a.svg" alt="a" width={640} height={360} />
  <ResultSpacer minHeightPx={120}>ok</ResultSpacer>
  <AnswerCard summary="TLDR" />
  <ComparisonTable caption="Specs" rows={[]} />
  <FaqAccordion items={faqs} />
  <RelatedLinks links={[]} />
  <script>
    const id = typeof crypto !== 'undefined' ? crypto.randomUUID() : 'fallback';
    console.log(id);
  </script>
</BaseLayout>
`,
      'utf8',
    )

    writeFileSync(join(dir, 'web', 'src', 'components', 'AnswerCard.astro'), '<section><slot /></section>')
    writeFileSync(join(dir, 'web', 'src', 'components', 'ComparisonTable.astro'), '<table><thead><tr><th>A</th></tr></thead><tbody></tbody></table>')
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'FaqAccordion.astro'),
      `---
const faqJsonLd = { '@type': 'FAQPage', mainEntity: items.map((item) => ({ name: item.question, acceptedAnswer: { text: item.answer } })) }
---
{items.map((item) => <details><summary>{item.question}</summary><p>{item.answer}</p></details>)}
<script type="application/ld+json" set:html={JSON.stringify(faqJsonLd)} />`,
    )
    writeFileSync(join(dir, 'web', 'src', 'components', 'ResultSpacer.astro'), '<div style="min-height: 120px"><slot /></div>')
    writeFileSync(join(dir, 'web', 'src', 'components', 'RelatedLinks.astro'), '<a href="/next/">Next</a>')
    writeFileSync(join(dir, 'web', 'src', 'components', 'ResponsivePicture.astro'), '<picture><img src="/a.svg" width="640" height="360" /></picture>')

    const report = auditProjectSeoGeo(dir)
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
    expect(byId['seo.canonical']?.passed).toBe(true)
    expect(byId['seo.title_budget']?.passed).toBe(true)
    expect(byId['seo.title_budget']?.details?.title).toBe('SaaS Runway Calculator')
    expect(byId['seo.zero_undefined_leak']?.passed).toBe(true)
    expect(report.passed).toBe(true)

    // Real visible template leak outside <script> MUST still fail
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'AnswerCard.astro'),
      '<section><p>Score: undefined</p></section>',
    )
    const leakedReport = auditProjectSeoGeo(dir)
    expect(leakedReport.checks.find((c) => c.id === 'seo.zero_undefined_leak')?.passed).toBe(false)
  })

  it('Bug 7 (P2): app add ml scaffolds ml/datasets/.gitkeep + spec/domain-rules.yaml for app verify, and doctor recognizes --env + builtin_default note', async () => {
    const root = makeTempDir('aisaas-ml-doctor-')
    const appDir = join(root, 'ml-app')
    const initRes = await runCli(
      ['project', 'init', 'ML App', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // app add ml scaffolds starter files so app verify passes cleanly
    const addMlRes = await runCli(['project', 'add', 'ml', '--dir', appDir, '--json'], { cwd: root })
    expect(addMlRes.exitCode).toBe(EXIT_CODES.OK)
    const addMlData = JSON.parse(addMlRes.stdout).data as {
      state: string
      modified_files: string[]
    }
    expect(addMlData.state).toBe('installed')
    expect(existsSync(join(appDir, 'ml', 'datasets', '.gitkeep'))).toBe(true)
    expect(existsSync(join(appDir, 'spec', 'domain-rules.yaml'))).toBe(true)

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: root })
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(verifyRes.stdout).data.passed).toBe(true)

    // doctor --help shows --env
    const helpRes = await runCli(['doctor', '--help'])
    expect(helpRes.exitCode).toBe(EXIT_CODES.OK)
    expect(helpRes.stdout).toContain('--env')

    // doctor --env sandbox notes builtin_default vs --remote
    const docLocal = await runCli(['doctor', '--dir', appDir, '--env', 'sandbox', '--json'])
    expect(docLocal.exitCode).toBe(EXIT_CODES.OK)
    const docLocalData = JSON.parse(docLocal.stdout).data as {
      env: string
      sdk_policy_source: string
      policy_note: string
      checks: Array<{ name: string; detail: string }>
    }
    expect(docLocalData.env).toBe('sandbox')
    expect(docLocalData.sdk_policy_source).toBe('builtin_default')
    expect(docLocalData.policy_note).toContain('builtin_default')
    expect(docLocalData.policy_note).toContain('--remote')

    // doctor --remote --env sandbox sends env=sandbox to Dashboard
    let seenUrl = ''
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/health') {
        res.statusCode = 200
        res.end(JSON.stringify({ ok: true }))
        return
      }
      seenUrl = req.url ?? ''
      res.statusCode = 503
      res.end('down')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    const prevSandboxUrl = process.env.DASHBOARD_SANDBOX_URL
    const prevDashUrl = process.env.AISAAS_DASHBOARD_URL
    try {
      delete process.env.AISAAS_DASHBOARD_URL
      process.env.DASHBOARD_SANDBOX_URL = `http://127.0.0.1:${port}`
      await runCli(['doctor', '--remote', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(seenUrl).toBe('/v1/control/sdk-policy?env=sandbox')
    } finally {
      server.close()
      if (prevSandboxUrl === undefined) delete process.env.DASHBOARD_SANDBOX_URL
      else process.env.DASHBOARD_SANDBOX_URL = prevSandboxUrl
      if (prevDashUrl === undefined) delete process.env.AISAAS_DASHBOARD_URL
      else process.env.AISAAS_DASHBOARD_URL = prevDashUrl
    }
  })

  it('Wave-2 Fix 1 (P0): db migrate --env sandbox invokes real wrangler d1 migrations apply --remote and fails honestly on wrangler error', async () => {
    const root = makeTempDir('aisaas-db-migrate-remote-')
    const appDir = join(root, 'crm-app')
    const initRes = await runCli(
      ['project', 'init', 'CRM App', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const binDir = makeTempDir('aisaas-db-wrangler-bin-')
    const argLog = join(binDir, 'args.txt')
    const okBin = join(binDir, 'wrangler-ok.sh')
    const failBin = join(binDir, 'wrangler-fail.sh')

    writeFileSync(
      okBin,
      `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "CLOUDFLARE_API_TOKEN must be unset for OAuth" >&2
  exit 2
fi
if [ "\${CI:-}" != "true" ]; then
  echo "CI=true must be set" >&2
  exit 3
fi
echo "$*" > "${argLog}"
echo "Applied 3 migrations remotely"
exit 0
`,
      'utf8',
    )
    chmodSync(okBin, 0o755)

    writeFileSync(
      failBin,
      `#!/usr/bin/env bash
echo "Authentication error: remote D1 unavailable" >&2
exit 1
`,
      'utf8',
    )
    chmodSync(failBin, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    try {
      // 1. Failing wrangler MUST fail db migrate (non-zero) and NOT write local migration state
      process.env.AISAAS_WRANGLER_BIN = failBin
      const failRes = await runCli(['project', 'db', 'migrate',
        '--env',
        'sandbox',
        '--yes',
        '--dir',
        appDir,
        '--json',
      ])
      expect(failRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      expect(JSON.parse(failRes.stdout).error.code).toBe('WRANGLER_D1_MIGRATE_FAILED')
      expect(existsSync(join(appDir, '.aisaas', 'state', 'migrations-sandbox.json'))).toBe(false)

      // 2. Passing wrangler executes `d1 migrations apply DB --remote --env sandbox`, strips CLOUDFLARE_API_TOKEN, sets CI=true
      process.env.CLOUDFLARE_API_TOKEN = 'must-be-stripped'
      process.env.AISAAS_WRANGLER_BIN = okBin
      const okRes = await runCli(['project', 'db', 'migrate',
        '--env',
        'sandbox',
        '--yes',
        '--dir',
        appDir,
        '--json',
      ])
      expect(okRes.exitCode).toBe(EXIT_CODES.OK)
      const okData = JSON.parse(okRes.stdout).data as {
        mode: string
        remote_executed: boolean
        binding: string
        command: string[]
      }
      expect(okData.mode).toBe('wrangler_d1_remote')
      expect(okData.remote_executed).toBe(true)
      expect(okData.binding).toBe('DB')
      expect(readFileSync(argLog, 'utf8').trim()).toBe(
        `d1 migrations apply DB --remote --env sandbox --config ${join(appDir, 'wrangler.jsonc')} -y`,
      )
      expect(existsSync(join(appDir, '.aisaas', 'state', 'migrations-sandbox.json'))).toBe(true)

      // 3. --local-only records local_ledger honestly without executing remote wrangler
      const localOnlyRes = await runCli(['project', 'db', 'migrate',
        '--env',
        'sandbox',
        '--local-only',
        '--dir',
        appDir,
        '--json',
      ])
      expect(localOnlyRes.exitCode).toBe(EXIT_CODES.OK)
      const localOnlyData = JSON.parse(localOnlyRes.stdout).data as {
        mode: string
        remote_executed: boolean
      }
      expect(localOnlyData.mode).toBe('local_ledger')
      expect(localOnlyData.remote_executed).toBe(false)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
    }
  }, 15_000)

  it('Wave-2 Fix 3 (P2): capability.auth passes without <Workspace in index.astro when dedicated login.astro/workspace.astro exists', async () => {
    const root = makeTempDir('aisaas-auth-cap-')
    const appDir = join(root, 'crm-auth')
    const initRes = await runCli(
      ['project', 'init', 'CRM Auth', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    await runCli(['project', 'add', 'auth', '--dir', appDir, '--json'], { cwd: root })

    // Remove <Workspace from public landing page HomePage.tsx; LoginPage.tsx still exists
    const indexPath = join(appDir, 'web', 'src', 'pages', 'HomePage.tsx')
    const origIndex = readFileSync(indexPath, 'utf8')
    writeFileSync(indexPath, origIndex.replace('<Workspace lastAnalysis={lastAnalysis} />', ''), 'utf8')

    expect(existsSync(join(appDir, 'web', 'src', 'pages', 'LoginPage.tsx'))).toBe(true)
    const authCap = capabilityReport(appDir, 'auth')
    expect(authCap.state).toBe('installed')
    expect(authCap.missing).toEqual([])
  })

  it('Pre-publish Fix 1: qa smoke --env sandbox|production auto-resolves URL from releases.json / aisaas.config.ts and defaults sandbox allowNoindex=true', async () => {
    const fillerWords = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/sandbox') {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow')
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<!doctype html>
<html>
<head>
  <title>Auto Smoke Target</title>
  <link rel="canonical" href="https://example.com/" />
</head>
<body>
  <h1>Auto Smoke Target</h1>
  <p>${fillerWords}</p>
</body>
</html>`)
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const port = (server.address() as AddressInfo).port
    const sandboxUrl = `http://127.0.0.1:${port}/sandbox`
    const prodUrl = `http://127.0.0.1:${port}/prod`

    try {
      const dir = makeTempDir('aisaas-qa-smoke-auto-')
      mkdirSync(join(dir, '.aisaas'), { recursive: true })
      writeFileSync(
        join(dir, '.aisaas', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-sandbox-1',
            project_id: 'demo',
            env: 'sandbox',
            commit_sha: 'abc1234',
            artifact_digest: 'sha256:123',
            deployed_at: '2026-12-20T10:00:00.000Z',
            deployed_url: sandboxUrl,
          },
        ]),
        'utf8',
      )
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default {\n  projectId: 'demo',\n  domains: {\n    production: '${prodUrl}',\n  },\n}\n`,
        'utf8',
      )

      // 1. --env sandbox without --url auto-resolves from .aisaas/releases.json and passes with noindex
      const sbRes = await runCli(['project', 'qa', 'smoke', '--env', 'sandbox', '--dir', dir, '--json'])
      expect(sbRes.exitCode).toBe(EXIT_CODES.OK)
      const sbData = JSON.parse(sbRes.stdout).data as {
        passed: boolean
        resolved_from: string
        robots_policy: { allowNoindex: boolean; requireNoindex: boolean }
      }
      expect(sbData.passed).toBe(true)
      expect(sbData.resolved_from).toBe('releases')
      expect(sbData.robots_policy.allowNoindex).toBe(true)

      // 2. Explicit --allow-noindex=false overrides sandbox default and fails when noindex is present
      const sbOverride = await runCli([
        'project', 'qa',
        'smoke',
        '--env',
        'sandbox',
        '--allow-noindex=false',
        '--dir',
        dir,
        '--json',
      ])
      expect(sbOverride.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const sbOverrideData = JSON.parse(sbOverride.stdout).data as {
        robots_policy: { allowNoindex: boolean; requireNoindex: boolean }
      }
      expect(sbOverrideData.robots_policy.allowNoindex).toBe(false)

      // 3. --env production without --url falls back to aisaas.config.ts domains.production
      const prodRes = await runCli(['project', 'qa', 'smoke', '--env', 'production', '--dir', dir, '--json'])
      expect(prodRes.exitCode).toBe(EXIT_CODES.OK)
      const prodData = JSON.parse(prodRes.stdout).data as {
        passed: boolean
        resolved_from: string
      }
      expect(prodData.passed).toBe(true)
      expect(prodData.resolved_from).toBe('config')
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('Pre-publish Fix 2: obs errors, obs costs, and obs logs query remote Dashboard when --project and --env are given, and fall back to local_state with notice', async () => {
    const requestedPaths: string[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      requestedPaths.push(`${url.pathname}${url.search}`)
      if (req.headers.authorization !== 'Bearer tok_obs_remote') {
        res.statusCode = 401
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.setHeader('Content-Type', 'application/json')
      if (url.pathname === '/v1/projects/demo-saas/environments/sandbox/errors') {
        res.end(
          JSON.stringify({
            project_id: 'demo-saas',
            env: 'sandbox',
            days: 7,
            window_from: '2026-12-13',
            window_to: '2026-12-20',
            generated_at: '2026-12-20T16:00:00.000Z',
            event_failures: [
              {
                event_name: 'tool_failed',
                error_code: 'UPSTREAM_TIMEOUT',
                path: '/api/tool',
                cnt: 4,
                unique_visitors: 2,
              },
            ],
            mcp_errors: { err: 1, real_server_errors: 1 },
            open_findings: [{ finding_id: 'F-1', severity: 'P1', status: 'open' }],
          }),
        )
        return
      }
      if (url.pathname === '/v1/projects/demo-saas/environments/sandbox/unit-economics') {
        res.end(
          JSON.stringify({
            project_id: 'demo-saas',
            env: 'sandbox',
            currency: 'USD',
            data_state: 'healthy',
            updated_at: '2026-12-20T16:00:00.000Z',
            layers: {
              mrr_usd: 120,
              gross_orders_usd: 150,
              refunds_usd: 0,
              net_revenue_usd: 150,
              payment_fees_usd: 5,
              ai_usage_cost_usd: 12.345,
              contribution_margin_usd: 132.655,
            },
            usage_summary: {
              total_attempts: 42,
              unique_operations: 38,
              retry_attempts: 4,
            },
            negative_margin_subscribers: [],
          }),
        )
        return
      }
      if (url.pathname === '/v1/control/loop-logs') {
        res.end(
          JSON.stringify({
            total: 2,
            logs: [
              { log_id: 'l-1', project_id: 'demo-saas', env: 'sandbox', outcome: 'completed', verdict: 'passed' },
              { log_id: 'l-2', project_id: 'demo-saas', env: 'sandbox', outcome: 'failed', verdict: 'failed' },
            ],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const prevUrl = process.env.AISAAS_DASHBOARD_URL
    const prevToken = process.env.AISAAS_CONTROL_TOKEN
    try {
      process.env.AISAAS_DASHBOARD_URL = baseUrl
      process.env.AISAAS_CONTROL_TOKEN = 'tok_obs_remote'

      const dir = makeTempDir('aisaas-obs-remote-')

      // 1. app logs --errors -> remote_dashboard
      const errRes = await runCli([
        'project',
        'logs',
        '--errors',
        '--project',
        'demo-saas',
        '--env',
        'sandbox',
        '--dir',
        dir,
        '--json',
      ])
      expect(errRes.exitCode).toBe(EXIT_CODES.OK)
      const errData = JSON.parse(errRes.stdout).data as {
        source: string
        total_errors: number
        groups: Array<{ code: string; count: number }>
      }
      expect(errData.source).toBe('remote_dashboard')
      expect(errData.total_errors).toBe(5)
      expect(errData.groups[0]).toMatchObject({ code: 'UPSTREAM_TIMEOUT', count: 4 })

      // 2. growth economics -> remote_dashboard
      const costRes = await runCli([
        'growth',
        'economics',
        '--project',
        'demo-saas',
        '--env',
        'sandbox',
        '--dir',
        dir,
        '--json',
      ])
      expect(costRes.exitCode).toBe(EXIT_CODES.OK)
      const costData = JSON.parse(costRes.stdout).data as Record<string, unknown>
      const unitEcon = (costData.unit_economics as Record<string, unknown>) ?? costData
      const layers = (unitEcon.layers as Record<string, unknown>) ?? {}
      expect(layers.ai_usage_cost_usd).toBe(12.345)

      // 3. app logs -> remote_dashboard (with --level error filter)
      const logRes = await runCli([
        'project',
        'logs',
        '--project',
        'demo-saas',
        '--env',
        'sandbox',
        '--level',
        'error',
        '--dir',
        dir,
        '--json',
      ])
      expect(logRes.exitCode).toBe(EXIT_CODES.OK)
      const logData = JSON.parse(logRes.stdout).data as {
        source: string
        count: number
        entries: Array<{ log_id: string }>
      }
      expect(logData.source).toBe('remote_dashboard')
      expect(logData.count).toBe(1)
      expect(logData.entries[0].log_id).toBe('l-2')

      expect(requestedPaths).toContain('/v1/projects/demo-saas/environments/sandbox/errors')
      expect(
        requestedPaths.some(
          (p) =>
            p === '/v1/projects/demo-saas/environments/sandbox/unit-economics' ||
            p.startsWith('/v1/projects/demo-saas/environments/sandbox/unit-economics?'),
        ),
      ).toBe(true)
      expect(requestedPaths.some((p) => p.startsWith('/v1/control/loop-logs?'))).toBe(true)

      // 4. Remote unavailable (401) on app logs -> falls back to local_state with explicit notice
      process.env.AISAAS_CONTROL_TOKEN = 'wrong_token'
      const fallbackRes = await runCli([
        'project',
        'logs',
        '--project',
        'demo-saas',
        '--env',
        'sandbox',
        '--dir',
        dir,
        '--json',
      ])
      expect(fallbackRes.exitCode).toBe(EXIT_CODES.OK)
      const fallbackEnvelope = JSON.parse(fallbackRes.stdout) as {
        data: { source: string }
        notices: string[]
      }
      expect(fallbackEnvelope.data.source).toBe('local_state')
      expect(fallbackEnvelope.notices.some((n) => n.includes('HTTP 401'))).toBe(true)
    } finally {
      if (prevUrl === undefined) delete process.env.AISAAS_DASHBOARD_URL
      else process.env.AISAAS_DASHBOARD_URL = prevUrl
      if (prevToken === undefined) delete process.env.AISAAS_CONTROL_TOKEN
      else process.env.AISAAS_CONTROL_TOKEN = prevToken
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('Pre-publish Fix 4: template wrangler.jsonc files comment out cross-account DASHBOARD service bindings by default and configure HTTPS AISAAS_DASHBOARD_URL', () => {
    const templatesDir = resolveTemplatesDir()
    for (const tpl of ['tool-first', 'game-portal'] as const) {
      const raw = readFileSync(resolve(templatesDir, tpl, 'wrangler.jsonc'), 'utf8')
      expect(raw, `${tpl} optional same-account comment`).toContain('// "services": [{ "binding": "DASHBOARD", "service": "aisaas-dashboard" }]')
      expect(raw, `${tpl} sandbox HTTPS Console URL`).toContain('"AISAAS_DASHBOARD_URL": "https://console.aisaaskit.app"')
      expect(raw, `${tpl} prod HTTPS Console URL`).toContain('"AISAAS_DASHBOARD_URL": "https://console.aisaaskit.app"')
      const uncommented = raw
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n')
      expect(uncommented).not.toContain('"service": "aisaas-dashboard"')
    }
  })

  it('P1 #7a: app graph push resolves sandbox/prod credentials (including sandbox.env and wrangler.jsonc vars.DASHBOARD_URL), retries transient transport failures, and classifies DASHBOARD_UNREACHABLE as retryable', async () => {
    const fakeHome = makeTempDir('aisaas-graph-home-')
    const projectDir = makeTempDir('aisaas-graph-proj-')
    mkdirSync(join(projectDir, '.aisaas'), { recursive: true })
    mkdirSync(join(projectDir, 'server'), { recursive: true })
    writeFileSync(
      join(projectDir, 'aisaas.config.ts'),
      `export default { projectId: 'graph-retry-demo' }\n`,
      'utf8',
    )
    writeFileSync(
      join(projectDir, 'wrangler.jsonc'),
      `{
  "name": "graph-retry-demo",
  "env": {
    "sandbox": {
      "vars": { "DASHBOARD_URL": "https://wrangler-sb.example.com" }
    },
    "production": {
      "vars": { "DASHBOARD_URL": "https://wrangler-prod.example.com" }
    }
  }
}\n`,
      'utf8',
    )

    const envKeys = [
      'HOME',
      'AISAAS_CONTROL_URL',
      'AISAAS_DASHBOARD_URL',
      'DASHBOARD_URL',
      'DASHBOARD_SANDBOX_URL',
      'DASHBOARD_PROD_URL',
      'AISAAS_CONTROL_TOKEN',
      'AISAAS_API_TOKEN',
      'DASHBOARD_API_TOKEN',
      'AISAAS_TOKEN',
    ] as const
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))

    try {
      for (const k of envKeys) delete process.env[k]
      process.env.HOME = fakeHome

      // 1. Falls back to wrangler.jsonc env.<env>.vars.DASHBOARD_URL when env vars & config files are absent
      expect(resolveGraphDashboardConfig({ env: 'sandbox', projectDir }).baseUrl).toBe(
        'https://wrangler-sb.example.com',
      )
      expect(resolveGraphDashboardConfig({ env: 'production', projectDir }).baseUrl).toBe(
        'https://wrangler-prod.example.com',
      )

      // 2. Reads ~/.config/aisaas/sandbox.env via resolveControlPlaneCredentials('sandbox')
      mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
      writeFileSync(
        join(fakeHome, '.config', 'aisaas', 'sandbox.env'),
        'DASHBOARD_SANDBOX_URL=https://saved-sb.example.com\nDASHBOARD_API_TOKEN=tok_saved_sb\n',
        'utf8',
      )
      expect(resolveGraphDashboardConfig({ env: 'sandbox', projectDir })).toEqual({
        baseUrl: 'https://saved-sb.example.com',
        token: 'tok_saved_sb',
      })

      // 3. Respects DASHBOARD_SANDBOX_URL over generic AISAAS_DASHBOARD_URL for sandbox
      process.env.AISAAS_DASHBOARD_URL = 'https://generic-prod.example.com'
      process.env.DASHBOARD_SANDBOX_URL = 'https://explicit-sb.example.com'
      expect(resolveGraphDashboardConfig({ env: 'sandbox', projectDir }).baseUrl).toBe(
        'https://explicit-sb.example.com',
      )

      // 4. Retries 2 times on transient transport errors and succeeds on attempt 3
      const graph = compileAppGraph(projectDir)
      let calls = 0
      const flakyFetch = vi.fn(async () => {
        calls += 1
        if (calls < 3) {
          const err = new TypeError('fetch failed') as TypeError & { cause?: { code: string } }
          err.cause = { code: calls === 1 ? 'ECONNRESET' : 'ETIMEDOUT' }
          throw err
        }
        return new Response(JSON.stringify({ ok: true, graph_id: 'g-retry-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      })
      const okRes = await pushAppGraphToDashboard(graph, 'sandbox', {
        projectDir,
        fetchImpl: flakyFetch as unknown as typeof fetch,
        retryDelaysMs: [1, 1],
      })
      expect(okRes.ok).toBe(true)
      expect(okRes.attempts).toBe(3)
      expect(okRes.graph_id).toBe('g-retry-ok')
      expect(flakyFetch).toHaveBeenCalledTimes(3)

      // 5. Final transport failure returns code DASHBOARD_UNREACHABLE with retryable: true
      const alwaysFailFetch = vi.fn(async () => {
        const err = new TypeError('fetch failed') as TypeError & { cause?: { code: string } }
        err.cause = { code: 'ECONNRESET' }
        throw err
      })
      const failRes = await pushAppGraphToDashboard(graph, 'sandbox', {
        projectDir,
        fetchImpl: alwaysFailFetch as unknown as typeof fetch,
        retryDelaysMs: [1, 1],
      })
      expect(failRes.ok).toBe(false)
      expect(failRes.code).toBe('DASHBOARD_UNREACHABLE')
      expect(failRes.retryable).toBe(true)
      expect(failRes.attempts).toBe(3)
      expect(alwaysFailFetch).toHaveBeenCalledTimes(3)

      // 6. CLI `aisaas project graph push --env sandbox` exposes DASHBOARD_UNREACHABLE & retryable: true (not UNEXPECTED_ERROR)
      vi.stubGlobal('fetch', alwaysFailFetch)
      const cliFail = await runCli([
        'project',
        'graph',
        'push',
        '--env',
        'sandbox',
        '--dir',
        projectDir,
        '--json',
      ])
      expect(cliFail.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      const errEnvelope = JSON.parse(cliFail.stdout) as {
        ok: boolean
        error: { code: string; retryable: boolean }
      }
      expect(errEnvelope.ok).toBe(false)
      expect(errEnvelope.error.code).toBe('DASHBOARD_UNREACHABLE')
      expect(errEnvelope.error.retryable).toBe(true)
    } finally {
      for (const k of envKeys) {
        const prev = savedEnv[k]
        if (prev === undefined) delete process.env[k]
        else process.env[k] = prev
      }
    }
  }, 15_000)

  it('P1 #7b: AppGraph scanner ignores middleware conditional /api/... string checks and extracts real router & route-table declarations', () => {
    const dir = makeTempDir('aisaas-graph-routes-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'route-scan-demo' }\n`, 'utf8')
    writeFileSync(
      join(dir, 'server', 'index.ts'),
      `import { Hono } from 'hono'
const app = new Hono()
const router = new Hono()

// Middleware conditional checks MUST NOT become ANY routes
app.use('/api/*', async (c, next) => {
  const path = c.req.path
  const pathname = new URL(c.req.url).pathname
  if (path.startsWith('/api/admin')) {
    return c.text('forbidden', 403)
  }
  if (pathname === '/api/internal-health') {
    return c.text('blocked', 403)
  }
  if (new URL(c.req.url).pathname.includes('/api/debug-trace')) {
    return c.text('no debug', 403)
  }
  const cached = cache.get('/api/not-a-route')
  void cached
  await next()
})

// Real router registrations
app.get('/api/status', (c) => c.json({ ok: true }))
app.post('/api/scan', (c) => c.json({ ok: true }))
router.put('/api/settings', (c) => c.json({ ok: true }))
app.all('/api/proxy', (c) => c.json({ ok: true }))
app.on(['GET', 'POST'], '/api/webhook', (c) => c.json({ ok: true }))

// Explicit route table declarations
const routeMap = {
  'DELETE /api/items': () => new Response('ok'),
}
const routeDefs = [
  { method: 'PATCH', path: '/api/profile' },
]
void routeMap
void routeDefs
`,
      'utf8',
    )

    const graph = compileAppGraph(dir)
    const actions = graph.nodes.filter((n) => n.kind === 'action')
    const actionIds = actions.map((a) => a.id).sort()

    expect(actionIds).toEqual([
      'action:items',
      'action:profile',
      'action:proxy',
      'action:scan',
      'action:settings',
      'action:status',
      'action:webhook',
    ])
    expect(actionIds).not.toContain('action:admin')
    expect(actionIds).not.toContain('action:internal_health')
    expect(actionIds).not.toContain('action:debug_trace')
    expect(actionIds).not.toContain('action:not_a_route')
    expect(actions.find((a) => a.id === 'action:status')?.meta.http).toBe('GET /api/status')
    expect(actions.find((a) => a.id === 'action:scan')?.meta.http).toBe('POST /api/scan')
    expect(actions.find((a) => a.id === 'action:proxy')?.meta.http).toBe('ALL /api/proxy')
    expect(actions.find((a) => a.id === 'action:webhook')?.meta.http).toBe('GET|POST /api/webhook')
    expect(actions.find((a) => a.id === 'action:items')?.meta.http).toBe('DELETE /api/items')
    expect(actions.find((a) => a.id === 'action:profile')?.meta.http).toBe('PATCH /api/profile')
  })

  it('P2 #8b: qa smoke --env sandbox checks /robots.txt for Allow: / indexing leak', async () => {
    const fillerWords = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    let robotsMode: 'allow' | 'disallow' | 'not_found' = 'allow'

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/robots.txt') {
        if (robotsMode === 'not_found') {
          res.statusCode = 404
          res.end('Not found')
          return
        }
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end(
          robotsMode === 'allow'
            ? 'User-agent: *\nAllow: /\n'
            : 'User-agent: *\nDisallow: /\n',
        )
        return
      }
      if (url.pathname === '/sandbox') {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow')
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<!doctype html>
<html>
<head>
  <title>Sandbox Robots Check</title>
  <link rel="canonical" href="https://example.com/" />
</head>
<body>
  <h1>Sandbox Robots Check</h1>
  <p>${fillerWords}</p>
</body>
</html>`)
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const port = (server.address() as AddressInfo).port
    const sandboxUrl = `http://127.0.0.1:${port}/sandbox`
    const prodUrl = `http://127.0.0.1:${port}/prod`

    try {
      // 1. Sandbox with `Allow: /` in /robots.txt -> fails smoke.sandbox_robots_txt
      robotsMode = 'allow'
      const leakRes = await runCli(['project', 'qa', 'smoke', '--env', 'sandbox', '--url', sandboxUrl, '--json'])
      expect(leakRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const leakData = JSON.parse(leakRes.stdout).data as {
        passed: boolean
        checks: Array<{ id: string; passed: boolean; message: string }>
      }
      expect(leakData.passed).toBe(false)
      const leakCheck = leakData.checks.find((c) => c.id === 'smoke.sandbox_robots_txt')
      expect(leakCheck?.passed).toBe(false)
      expect(leakCheck?.message).toContain('Allow: /')

      // 2. Sandbox with `Disallow: /` in /robots.txt -> passes smoke.sandbox_robots_txt
      robotsMode = 'disallow'
      const safeRes = await runCli(['project', 'qa', 'smoke', '--env', 'sandbox', '--url', sandboxUrl, '--json'])
      expect(safeRes.exitCode).toBe(EXIT_CODES.OK)
      const safeData = JSON.parse(safeRes.stdout).data as {
        passed: boolean
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(safeData.passed).toBe(true)
      expect(safeData.checks.find((c) => c.id === 'smoke.sandbox_robots_txt')?.passed).toBe(true)

      // 3. Sandbox with 404 /robots.txt -> passes (no explicit Allow: /)
      robotsMode = 'not_found'
      const missingRes = await runCli(['project', 'qa', 'smoke', '--env', 'sandbox', '--url', sandboxUrl, '--json'])
      expect(missingRes.exitCode).toBe(EXIT_CODES.OK)
      const missingData = JSON.parse(missingRes.stdout).data as {
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(missingData.checks.find((c) => c.id === 'smoke.sandbox_robots_txt')?.passed).toBe(true)

      // 4. Production with `Allow: /` -> does NOT trigger smoke.sandbox_robots_txt
      robotsMode = 'allow'
      const prodRes = await runCli(['project', 'qa', 'smoke', '--env', 'production', '--url', prodUrl, '--json'])
      expect(prodRes.exitCode).toBe(EXIT_CODES.OK)
      const prodData = JSON.parse(prodRes.stdout).data as {
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(prodData.checks.some((c) => c.id === 'smoke.sandbox_robots_txt')).toBe(false)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('v0.2.4 Fix 1: base.doctor outside a project dir skips project-level checks (project_detected=false), while explicit --dir or partial project still fails', async () => {
    const scratchDir = makeTempDir('aisaas-doctor-scratch-')

    // 1. Running `aisaas doctor` from scratch dir without --dir/--project skips project checks and stays healthy
    const outsideRes = await runCli(['doctor', '--scope', 'toolchain', '--json'], {
      cwd: scratchDir,
    })
    expect(outsideRes.exitCode).toBe(EXIT_CODES.OK)
    const outsideData = JSON.parse(outsideRes.stdout).data as {
      healthy: boolean
      project_detected: boolean
      checks: Array<{ name: string; ok: boolean; skipped?: boolean; detail: string }>
    }
    expect(outsideData.healthy).toBe(true)
    expect(outsideData.project_detected).toBe(false)
    for (const checkName of ['aisaas_config', 'profile_yaml', 'lockfile']) {
      const ch = outsideData.checks.find((c) => c.name === checkName)
      expect(ch?.ok, checkName).toBe(true)
      expect(ch?.skipped, checkName).toBe(true)
      expect(ch?.detail, checkName).toContain('cwd is not an AISaaS project')
    }

    const outsideSdk = await runCli(['doctor', '--scope', 'sdk', '--json'], { cwd: scratchDir })
    expect(outsideSdk.exitCode).toBe(EXIT_CODES.OK)
    const outsideSdkData = JSON.parse(outsideSdk.stdout).data as {
      healthy: boolean
      project_detected: boolean
      checks: Array<{ name: string; ok: boolean; skipped?: boolean }>
    }
    expect(outsideSdkData.healthy).toBe(true)
    expect(outsideSdkData.project_detected).toBe(false)
    expect(outsideSdkData.checks.find((c) => c.name === 'sdk_version_policy')?.skipped).toBe(true)

    // 2. Explicit --dir pointing to an empty/broken dir MUST still fail missing manifests
    const explicitRes = await runCli(
      ['doctor', '--scope', 'toolchain', '--dir', scratchDir, '--json'],
      { cwd: scratchDir },
    )
    expect(explicitRes.exitCode).toBe(EXIT_CODES.OK)
    const explicitData = JSON.parse(explicitRes.stdout).data as {
      healthy: boolean
      checks: Array<{ name: string; ok: boolean; skipped?: boolean }>
    }
    expect(explicitData.healthy).toBe(false)
    expect(explicitData.checks.find((c) => c.name === 'aisaas_config')?.ok).toBe(false)

    // 3. Partial project dir (has wrangler.jsonc without aisaas.config.ts/profile.yaml) MUST still fail
    const partialDir = makeTempDir('aisaas-doctor-partial-')
    writeFileSync(join(partialDir, 'wrangler.jsonc'), '{"name":"partial"}\n', 'utf8')
    const partialRes = await runCli(['doctor', '--scope', 'toolchain', '--json'], {
      cwd: partialDir,
    })
    const partialData = JSON.parse(partialRes.stdout).data as {
      healthy: boolean
      project_detected: boolean
      checks: Array<{ name: string; ok: boolean }>
    }
    expect(partialData.project_detected).toBe(true)
    expect(partialData.healthy).toBe(false)
    expect(partialData.checks.find((c) => c.name === 'profile_yaml')?.ok).toBe(false)
  })

  it('v0.2.4 Fix 2: db.migrate --env local runs local wrangler D1 with CI=true, WRANGLER_HIDE_BANNER=true, stripped CLOUDFLARE_API_TOKEN, and fails with D1_LOCAL_MIGRATE_FAILED on error', async () => {
    const root = makeTempDir('aisaas-db-migrate-local-')
    const appDir = join(root, 'local-d1-app')
    const initRes = await runCli(
      ['project', 'init', 'Local D1 App', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const binDir = makeTempDir('aisaas-local-wrangler-bin-')
    const argLog = join(binDir, 'local-args.txt')
    const okBin = join(binDir, 'wrangler-local-ok.sh')
    const failBin = join(binDir, 'wrangler-local-fail.sh')

    writeFileSync(
      okBin,
      `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "CLOUDFLARE_API_TOKEN must be deleted" >&2
  exit 2
fi
if [ "\${CI:-}" != "true" ] || [ "\${WRANGLER_HIDE_BANNER:-}" != "true" ]; then
  echo "CI=true and WRANGLER_HIDE_BANNER=true required" >&2
  exit 3
fi
echo "$*" > "${argLog}"
echo "Applied local D1 migrations"
exit 0
`,
      'utf8',
    )
    chmodSync(okBin, 0o755)

    writeFileSync(
      failBin,
      `#!/usr/bin/env bash
echo "SQL syntax error near TABLE" >&2
exit 1
`,
      'utf8',
    )
    chmodSync(failBin, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    const prevFlag = process.env.AISAAS_D1_LOCAL_WRANGLER_TEST
    try {
      process.env.AISAAS_D1_LOCAL_WRANGLER_TEST = '1'
      process.env.CLOUDFLARE_API_TOKEN = 'must-not-leak'

      // 1. Failing local wrangler throws D1_LOCAL_MIGRATE_FAILED without updating migrations-local.json
      process.env.AISAAS_WRANGLER_BIN = failBin
      const failRes = await runCli(['project', 'db', 'migrate', '--env', 'local', '--dir', appDir, '--json'])
      expect(failRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      const failEnv = JSON.parse(failRes.stdout)
      expect(failEnv.error.code).toBe('D1_LOCAL_MIGRATE_FAILED')
      expect(failEnv.error.reason).toContain('SQL syntax error')
      expect(existsSync(join(appDir, '.aisaas', 'state', 'migrations-local.json'))).toBe(false)

      // 2. Passing local wrangler applies migrations and sets wrangler_applied: true
      process.env.AISAAS_WRANGLER_BIN = okBin
      const okRes = await runCli(['project', 'db', 'migrate', '--env', 'local', '--dir', appDir, '--json'])
      expect(okRes.exitCode).toBe(EXIT_CODES.OK)
      const okData = JSON.parse(okRes.stdout).data as {
        mode: string
        wrangler_applied: boolean
        binding: string
      }
      expect(okData.mode).toBe('wrangler_d1_local')
      expect(okData.wrangler_applied).toBe(true)
      expect(okData.binding).toBe('DB')
      expect(readFileSync(argLog, 'utf8').trim()).toBe(
        `d1 migrations apply DB --local --config ${join(appDir, 'wrangler.jsonc')}`,
      )
      expect(existsSync(join(appDir, '.aisaas', 'state', 'migrations-local.json'))).toBe(true)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
      if (prevFlag === undefined) delete process.env.AISAAS_D1_LOCAL_WRANGLER_TEST
      else process.env.AISAAS_D1_LOCAL_WRANGLER_TEST = prevFlag
    }
  })

  it('v0.2.4 Fix 3: app.init next_steps, app.add --dry-run verdict & auth/billing metadata, and app.dev --wrangler + CLOUDFLARE_API_TOKEN stripping', async () => {
    const root = makeTempDir('aisaas-app-dx-v024-')
    const appDir = join(root, 'dx-v024')
    const initRes = await runCli(
      ['project', 'init', 'DX V024', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    const initData = JSON.parse(initRes.stdout).data as { next_steps: string[] }
    expect(initData.next_steps).toEqual([
      `aisaaskit project link --project dx-v024 --dir ${appDir} --json`,
      `aisaaskit project qa walkthrough --dir ${appDir} --serve --browser --all-pages --json`,
    ])

    // app add billing --dry-run -> verdict passed + required_env_vars + already_scaffolded_files
    const billingDry = await runCli([
      'project',
      'add',
      'billing',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])
    expect(billingDry.exitCode).toBe(EXIT_CODES.OK)
    const billingEnv = JSON.parse(billingDry.stdout) as {
      verdict: string
      data: { required_env_vars: string[]; already_scaffolded_files: string[] }
    }
    expect(billingEnv.verdict).toBe('passed')
    expect(billingEnv.data.required_env_vars).toEqual([
      'PADDLE_ENV',
      'PADDLE_API_KEY',
      'PADDLE_WEBHOOK_SECRET',
      'PADDLE_PRICE_ID',
      'PADDLE_CLIENT_TOKEN',
    ])
    expect(billingEnv.data.already_scaffolded_files).toContain('server/commerce.ts')

    // app add auth --dry-run -> verdict passed + GOOGLE_CLIENT_ID/SECRET + server/commerce.ts
    const authDry = await runCli(['project', 'add', 'auth', '--dir', appDir, '--dry-run', '--json'])
    expect(authDry.exitCode).toBe(EXIT_CODES.OK)
    const authEnv = JSON.parse(authDry.stdout) as {
      verdict: string
      data: { required_env_vars: string[]; already_scaffolded_files: string[] }
    }
    expect(authEnv.verdict).toBe('passed')
    expect(authEnv.data.required_env_vars).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])
    expect(authEnv.data.already_scaffolded_files).toContain('server/commerce.ts')

    // app dev --wrangler --non-interactive builds exact npx wrangler dev command
    const devWrangler = await runCli([
      'project',
      'dev',
      '--dir',
      appDir,
      '--wrangler',
      '--port',
      '8788',
      '--host',
      '127.0.0.1',
      '--non-interactive',
      '--json',
    ])
    expect(devWrangler.exitCode).toBe(EXIT_CODES.OK)
    const devData = JSON.parse(devWrangler.stdout).data as {
      wrangler: boolean
      command: string[]
      port: number
    }
    expect(devData.wrangler).toBe(true)
    expect(devData.port).toBe(8788)
    expect(devData.command).toEqual([
      'npx',
      'wrangler',
      'dev',
      '--local',
      '--port',
      '8788',
      '--ip',
      '127.0.0.1',
      '--inspector-port',
      '0',
      '--config',
      join(appDir, 'wrangler.jsonc'),
    ])

    // app dev real spawn strips CLOUDFLARE_API_TOKEN from child env
    const tokenCheckDir = makeTempDir('aisaas-dev-env-')
    writeFileSync(
      join(tokenCheckDir, 'package.json'),
      JSON.stringify({
        name: 'dev-env-fixture',
        scripts: {
          dev: 'node -e "if (process.env.CLOUDFLARE_API_TOKEN) process.exit(42); process.exit(0)"',
        },
      }),
      'utf8',
    )
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    try {
      process.env.CLOUDFLARE_API_TOKEN = 'must-be-deleted-in-dev'
      const devRun = await runCli(['project', 'dev', '--dir', tokenCheckDir, '--json'])
      expect(devRun.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(devRun.stdout).data.spawned).toBe(true)
    } finally {
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
    }
  }, 15_000)
})
