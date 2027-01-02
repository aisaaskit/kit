import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import { evaluatePublishContentQa, evaluatePublishContentQaAsync } from '../services/growth/content-qa.js'
import { runVideoGate, type VideoExecFn } from '../services/growth/promote/video-gate.js'
import { evaluateActiveExperimentScopeGuard, loadLocalActiveExperiments } from '../services/project/deploy/experiment-guard.js'
import { resolveProfileDeployTopology } from '../services/project/deploy/shared.js'
import {
  auditIndexNowKeyPinned,
  auditNoBareNewDate,
  auditNoUnguardedD1Like,
} from '../services/project/distill-gates.js'
import {
  detectManagedModules,
  MANAGED_MODULE_IDS,
  planModuleAdoption,
} from '../services/project/managed-modules.js'
import {
  analyzePricingParity,
  loadProjectPricingParityConfig,
} from '../services/project/qa/pricing-parity.js'
import { auditHtmlDocument, measureAnswerCardStartRatio } from '../services/project/seo-audit.js'
import { auditTrackingEventParity } from '../services/project/verify.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR || '/var/tmp'
  const dir = mkdtempSync(join(base, prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('CLI v0.8.6 P0/P1/P2 Hard Gates & DX Upgrades', () => {
  describe('1. experiment-guard: reads .aisaas/state/growth-ledger.json and blocks frozen_paths/target_page', () => {
    it('loads active experiments from growth-ledger.json and never silently returns 0', () => {
      const dir = makeTempDir('exp-ledger-')
      mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(
        join(dir, '.aisaas', 'state', 'growth-ledger.json'),
        JSON.stringify(
          {
            schema_version: 1,
            project_id: 'demo-app',
            experiments: [
              {
                experiment_id: 'exp-ledger-pricing-01',
                status: 'running',
                target_page: '/pricing',
                frozen_paths: ['web/src/components/PricingCards.tsx', 'server/pricing-copy/*'],
                started_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
                window_days: 14,
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      )

      const loaded = loadLocalActiveExperiments(dir)
      expect(loaded).toHaveLength(1)
      expect(loaded[0]?.id).toBe('exp-ledger-pricing-01')

      // Touching frozen_paths (even under server/) must block
      const frozenHit = evaluateActiveExperimentScopeGuard(dir, {
        changedFiles: ['server/pricing-copy/tiers.ts'],
      })
      expect(frozenHit.active_experiments_count).toBe(1)
      expect(frozenHit.passed).toBe(false)
      expect(frozenHit.code).toBe('ACTIVE_EXPERIMENT_SCOPE_CONFLICT')
      expect(frozenHit.message).toContain('exp-ledger-pricing-01')

      // Touching unrelated backend file passes with scope_safe: true
      const safe = evaluateActiveExperimentScopeGuard(dir, {
        changedFiles: ['server/health.ts'],
      })
      expect(safe.active_experiments_count).toBe(1)
      expect(safe.passed).toBe(true)
      expect(safe.scope_safe).toBe(true)
    })
  })

  describe('2. publish qa-check: live HTTP 200 own-site links (HEAD->GET fallback, --offline) & utm_content=dist-* binding', () => {
    it('enforces utm_content=dist-* asset binding consistency and catches 404 hallucinated own-site links', async () => {
      // Mismatched utm_content vs assetId
      const badUtm = evaluatePublishContentQa({
        title: 'How we cut build time by 40%',
        body: 'We cut build time by 40% with incremental bundling. Read more at https://demo.example.com/guide?utm_source=devto&utm_content=dist-wrong123 for full benchmarks.',
        platform: 'devto',
        assetId: 'dist-expected999',
      })
      expect(badUtm.verdict).toBe('fail')
      expect(badUtm.failed_gates).toContain('utm_content_asset_mismatch')

      // Conflicting dist-* IDs in same body
      const conflictUtm = evaluatePublishContentQa({
        title: 'Two links check',
        body: 'First link https://demo.example.com/a?utm_content=dist-aaa and second link https://demo.example.com/b?utm_content=dist-bbb with enough words here.',
        platform: 'devto',
      })
      expect(conflictUtm.verdict).toBe('fail')
      expect(conflictUtm.failed_gates).toContain('utm_content_asset_mismatch')

      // Mock fetch: /ok returns 405 on HEAD -> 200 on GET; /hallucinated returns 404
      const calls: Array<{ url: string; method: string }> = []
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        const method = String(init?.method ?? 'GET').toUpperCase()
        calls.push({ url, method })
        if (url.includes('/ok')) {
          return new Response(method === 'HEAD' ? null : 'ok', {
            status: method === 'HEAD' ? 405 : 200,
          })
        }
        return new Response('Not Found', { status: 404 })
      }

      const failBroken = await evaluatePublishContentQaAsync({
        title: 'Checking live internal links',
        body: 'Visit https://demo.example.com/ok?utm_content=dist-100 and https://demo.example.com/hallucinated?utm_content=dist-100 for details today.',
        platform: 'devto',
        assetId: 'dist-100',
        siteDomain: 'demo.example.com',
        fetchImpl: mockFetch,
      })
      expect(failBroken.verdict).toBe('fail')
      expect(failBroken.failed_gates).toContain('broken_own_site_link')
      expect(calls.some((c) => c.url.includes('/ok') && c.method === 'HEAD')).toBe(true)
      expect(calls.some((c) => c.url.includes('/ok') && c.method === 'GET')).toBe(true)

      // Only valid link passes via HEAD->GET fallback
      const passLive = await evaluatePublishContentQaAsync({
        title: 'Checking valid internal link',
        body: 'Visit https://demo.example.com/ok?utm_content=dist-100 for full documentation, deployment notes, and verified setup benchmarks.',
        platform: 'devto',
        assetId: 'dist-100',
        siteDomain: 'demo.example.com',
        fetchImpl: mockFetch,
      })
      expect(passLive.verdict).toBe('pass')

      // --offline skips live HTTP probe
      const offlinePass = await evaluatePublishContentQaAsync({
        title: 'Offline mode check',
        body: 'Visit https://demo.example.com/hallucinated?utm_content=dist-100 for offline draft testing and editorial review without live network calls.',
        platform: 'devto',
        assetId: 'dist-100',
        siteDomain: 'demo.example.com',
        offline: true,
        fetchImpl: mockFetch,
      })
      expect(offlinePass.verdict).toBe('pass')
    })
  })

  describe('3. SEO/GEO: geo.answer_card_top30, --sample-sitemap + /llms-full.txt, and /reports/index.json video_url linkage', () => {
    it('enforces geo.answer_card_top30 <= 30% on content pages and exempts legal routes', () => {
      const topHtml = `<!doctype html><html><head><title>Fast Tool</title><link rel="canonical" href="https://demo.test/" /></head><body><main><h1>Fast Tool</h1><div class="geo-capsule"><p>Short answer: instant verification.</p></div><p>${'detail word '.repeat(120)}</p></main></body></html>`
      const mTop = measureAnswerCardStartRatio(topHtml)
      expect(mTop.found).toBe(true)
      expect(mTop.start_ratio!).toBeLessThanOrEqual(0.3)
      const okRep = auditHtmlDocument(topHtml, { url: 'https://demo.test/', statusCode: 200 })
      expect(okRep.checks.find((c) => c.id === 'geo.answer_card_top30')?.passed).toBe(true)

      const lateHtml = `<!doctype html><html><head><title>Late Answer Card</title><link rel="canonical" href="https://demo.test/guide" /></head><body><main><h1>Guide</h1><p>${'preamble content '.repeat(120)}</p><section data-answer-card="true"><p>Short answer buried at bottom.</p></section></main></body></html>`
      const mLate = measureAnswerCardStartRatio(lateHtml)
      expect(mLate.found).toBe(true)
      expect(mLate.start_ratio!).toBeGreaterThan(0.3)
      const failRep = auditHtmlDocument(lateHtml, { url: 'https://demo.test/guide', statusCode: 200 })
      expect(failRep.checks.find((c) => c.id === 'geo.answer_card_top30')?.passed).toBe(false)

      // Legal route automatically exempt even if buried
      const privacyRep = auditHtmlDocument(lateHtml, {
        url: 'https://demo.test/privacy',
        statusCode: 200,
      })
      expect(privacyRep.checks.find((c) => c.id === 'geo.answer_card_top30')?.passed).toBe(true)
    })

    it('samples sitemap secondary routes + /llms-full.txt + /reports/index.json video_url linkage in qa seo and qa smoke', async () => {
      let serveBrokenVideo = false
      const server = createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        const origin = `http://${req.headers.host}`
        if (u.pathname === '/robots.txt') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('User-agent: *\nAllow: /\n')
          return
        }
        if (u.pathname === '/llms.txt' || u.pathname === '/llms-full.txt') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(`# Demo App\n\n> Summary\n\n- [Home](${origin}/)\n`)
          return
        }
        if (u.pathname === '/sitemap.xml') {
          res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' })
          res.end(
            `<?xml version="1.0"?><urlset><url><loc>${origin}/</loc></url><url><loc>${origin}/guides/setup</loc></url></urlset>`,
          )
          return
        }
        if (u.pathname === '/BingSiteAuth.xml') {
          res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' })
          res.end('<?xml version="1.0"?><users><user>AABBCC112233</user></users>')
          return
        }
        if (u.pathname === '/reports/index.json') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify([
              {
                id: 'rep-1',
                video_url: `${origin}/videos/demo.mp4`,
                canonical_url: `${origin}/guides/setup`,
              },
            ]),
          )
          return
        }
        if (u.pathname === '/videos/demo.mp4') {
          if (serveBrokenVideo) {
            res.writeHead(404, { 'content-type': 'text/plain' })
            res.end('Not Found')
            return
          }
          res.writeHead(206, {
            'content-type': 'video/mp4',
            'content-range': 'bytes 0-3/4',
          })
          res.end('mp4!')
          return
        }
        if (u.pathname === '/' || u.pathname === '/guides/setup') {
          const isGuide = u.pathname === '/guides/setup'
          const videoLd = isGuide
            ? `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'VideoObject', name: 'Setup Demo' })}</script>`
            : ''
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><html><head>
            <title>${isGuide ? 'Setup Guide' : 'Demo Home'}</title>
            <link rel="canonical" href="${origin}${u.pathname}" />
            <meta name="msvalidate.01" content="AABBCC112233" />
            <meta name="robots" content="index, follow, max-image-preview:large" />
            <meta property="og:image" content="${origin}/og.png" />
            <meta name="twitter:image" content="${origin}/og.png" />
            ${videoLd}
          </head><body><main>
            <h1>${isGuide ? 'Setup Guide' : 'Demo Home'}</h1>
            <div class="answer-capsule"><p>Short answer: verified setup flow.</p></div>
            <p>${'verified content word '.repeat(75)}</p>
          </main></body></html>`)
          return
        }
        res.writeHead(404)
        res.end('Not found')
      })

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const seoPass = await runCli([
          'project',
          'qa',
          'seo',
          '--url',
          baseUrl,
          '--sample-sitemap',
          '2',
          '--strict-bing',
          '--json',
        ])
        expect(seoPass.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(seoPass.stdout)
        expect(env.data.llms_full_txt.present).toBe(true)
        expect(env.data.sampled_pages).toHaveLength(1)
        expect(env.data.sampled_pages[0].path).toBe('/guides/setup')
        expect(env.data.checks.find((c: { id: string }) => c.id === 'seo.reports_video_linkage')?.passed).toBe(true)

        // Broken video_url causes qa smoke to fail closed
        serveBrokenVideo = true
        const smokeFail = await runCli(['project', 'qa', 'smoke', '--url', baseUrl, '--json'])
        expect(smokeFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const smokeEnv = JSON.parse(smokeFail.stdout)
        expect(smokeEnv.data.checks.find((c: { id: string }) => c.id === 'seo.reports_video_linkage')?.passed).toBe(
          false,
        )
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('4. distill-gates: INDEXNOW_DUPLICATE_KEY_FILES, db.no_unguarded_d1_like, ssr.no_bare_new_date', () => {
    it('flags >1 IndexNow key files, unguarded D1 LIKE ?, and bare render-body new Date()', () => {
      const dir = makeTempDir('distill-086-')
      mkdirSync(join(dir, 'public'), { recursive: true })
      writeFileSync(join(dir, 'public', '0123456789abcdef0123456789abcdef.txt'), '0123456789abcdef0123456789abcdef\n')
      writeFileSync(join(dir, 'public', 'fedcba9876543210fedcba9876543210.txt'), 'fedcba9876543210fedcba9876543210\n')

      const dupIndexNow = auditIndexNowKeyPinned(dir)
      expect(dupIndexNow.passed).toBe(false)
      expect(dupIndexNow.code).toBe('INDEXNOW_DUPLICATE_KEY_FILES')
      expect(dupIndexNow.duplicate_files).toHaveLength(2)

      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'server', 'search.ts'),
        `export async function findUsers(db: any, q: string) {
  return db.prepare('SELECT id FROM users WHERE email LIKE ?').bind(q).all()
}\n`,
        'utf8',
      )
      const likeFail = auditNoUnguardedD1Like(dir)
      expect(likeFail.passed).toBe(false)
      expect(likeFail.violations).toHaveLength(1)

      writeFileSync(
        join(dir, 'server', 'search.ts'),
        `export async function findUsers(db: any, q: string) {
  const safe = escapeLike(q)
  return db.prepare("SELECT id FROM users WHERE email LIKE ? ESCAPE '\\\\'").bind(safe).all()
}\n`,
        'utf8',
      )
      expect(auditNoUnguardedD1Like(dir).passed).toBe(true)

      mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
      writeFileSync(
        join(dir, 'web', 'src', 'pages', 'HomePage.tsx'),
        `export function HomePage() {
  const label = new Date().toLocaleDateString()
  return <div>{label}</div>
}\n`,
        'utf8',
      )
      const dateFail = auditNoBareNewDate(dir)
      expect(dateFail.passed).toBe(false)
      expect(dateFail.violations).toHaveLength(1)

      writeFileSync(
        join(dir, 'web', 'src', 'pages', 'HomePage.tsx'),
        `import { useEffect, useState } from 'react'
export function HomePage() {
  const [label, setLabel] = useState('')
  useEffect(() => {
    setLabel(new Date().toLocaleDateString())
  }, [])
  const handleClick = () => {
    setLabel(new Date().toISOString())
  }
  return <button onClick={() => setLabel(String(new Date().getTime()))}>{label} © {new Date().getUTCFullYear()}</button>
}\n`,
        'utf8',
      )
      expect(auditNoBareNewDate(dir).passed).toBe(true)
    })
  })

  describe('5. pricing-parity: config-driven tiers, forbidden_legacy_prices, /llms.txt parity, and CTA reachability', () => {
    it('has zero hardcoded AngleCue Transcript Lite regex and validates config tiers, llms.txt, and CTA links', () => {
      const src = readFileSync(
        resolve(import.meta.dirname, '..', 'services', 'project', 'qa', 'pricing-parity.ts'),
        'utf8',
      )
      expect(src).not.toContain('Transcript\\s+Lite')

      const dir = makeTempDir('pricing-cfg-')
      mkdirSync(join(dir, 'shared'), { recursive: true })
      writeFileSync(
        join(dir, 'shared', 'pricing.ts'),
        `export const FORBIDDEN_LEGACY_PRICES = ['$19/mo']
export const TIERS = [{ id: 'pro', name: 'Pro', price: 29 }]\n`,
        'utf8',
      )
      const cfg = loadProjectPricingParityConfig(dir)
      expect(cfg.tiers?.[0]).toEqual({ name: 'Pro', price: 29 })
      expect(cfg.forbidden_legacy_prices).toEqual(['$19/mo'])

      const fail = analyzePricingParity(
        'https://demo.test',
        [
          {
            path: '/pricing',
            url: 'https://demo.test/pricing',
            status_code: 200,
            html: '<h1>Pricing</h1><p>Pro $29/mo</p><a href="/pro-checkout">Upgrade</a>',
          },
        ],
        {
          config: cfg,
          llmsTxt: '# Demo\nPro plan is $19/mo.\n',
          ctaProbes: [
            {
              href: '/pro-checkout',
              resolved_url: 'https://demo.test/pro-checkout',
              status_code: 404,
              ok: false,
              source: 'pricing_cta',
            },
          ],
        },
      )
      expect(fail.passed).toBe(false)
      const ids = fail.findings.map((f) => f.id)
      expect(ids).toContain('parity.forbidden_legacy_price')
      expect(ids).toContain('parity.llms_pricing_mismatch')
      expect(ids).toContain('parity.broken_checkout_cta')
    })
  })

  describe('6. verify.ts: auditTrackingEventParity scans server/worker allowlists & engaged_view vs page_engaged', () => {
    it('flags frontend events missing from ALLOWED_EVENTS and highlights engaged_view vs page_engaged', () => {
      const dir = makeTempDir('tracking-allowlist-')
      mkdirSync(join(dir, 'worker'), { recursive: true })
      mkdirSync(join(dir, 'web', 'src'), { recursive: true })
      writeFileSync(
        join(dir, 'worker', 'tracking.ts'),
        `export const ALLOWED_CLIENT_EVENTS = new Set(['page_view', 'page_engaged', 'cta_click'])\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'web', 'src', 'app.tsx'),
        `export function boot() {
  trackEvent('page_view')
  trackEvent('engaged_view')
}\n`,
        'utf8',
      )

      const report = auditTrackingEventParity(dir)
      expect(report.passed).toBe(false)
      expect(report.server_allowlist_files).toContain('worker/tracking.ts')
      expect(report.unallowed_server_events?.some((e) => e.event_name === 'engaged_view')).toBe(true)
      expect(report.warnings.some((w) => w.includes('engaged_view') && w.includes('page_engaged'))).toBe(true)
    })
  })

  describe('7. managed-modules: 10 ManagedModuleId modules & project adopt <module> --diff', () => {
    it('supports ai-meter/shield/email/flags/ssrf/telemetry-lite and outputs unified diff hunks with --diff', () => {
      for (const mod of ['ai-meter', 'shield', 'email', 'flags', 'ssrf', 'telemetry-lite'] as const) {
        expect(MANAGED_MODULE_IDS).toContain(mod)
      }

      const dir = makeTempDir('managed-diff-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'server', 'ssrf.ts'),
        `export function validateOutboundUrl(url: string) {
  if (url.includes('169.254.169.254')) throw new Error('blocked')
  return fetch(url, { redirect: 'manual' })
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'email.ts'),
        `import { createEmailClient } from '@aisaaskit/kit/email'
export const mailer = createEmailClient({ provider: 'console' })\n`,
        'utf8',
      )

      const report = detectManagedModules(dir)
      expect(report.modules.find((m) => m.module === 'ssrf')?.status).toBe('ejected')
      expect(report.modules.find((m) => m.module === 'email')?.status).toBe('managed')

      const plan = planModuleAdoption(dir, 'ssrf', { apply: false, includeDiff: true })
      expect(plan.diff_hunks).toBeDefined()
      expect(plan.diff_hunks?.length).toBe(1)
      expect(plan.diff_hunks?.[0]?.unified_diff).toContain('@@ ')
      expect(plan.diff_hunks?.[0]?.unified_diff).toContain('validateOutboundUrl')
    })
  })

  describe('8. deploy topology: .aisaas/profile.yaml multi-worker order & custom wrangler_config', () => {
    it('resolves web -> api deployment topology via depends_on and custom wrangler_config paths', () => {
      const dir = makeTempDir('deploy-topology-')
      mkdirSync(join(dir, '.aisaas'), { recursive: true })
      mkdirSync(join(dir, 'worker'), { recursive: true })
      writeFileSync(join(dir, 'wrangler.web.jsonc'), JSON.stringify({ name: 'demo-web' }), 'utf8')
      writeFileSync(join(dir, 'worker', 'wrangler.jsonc'), JSON.stringify({ name: 'demo-api' }), 'utf8')
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        `project_id: demo-topo
deploy:
  workers:
    - name: api
      wrangler_config: worker/wrangler.jsonc
      depends_on:
        - web
    - name: web
      wrangler_config: wrangler.web.jsonc
`,
        'utf8',
      )

      const topo = resolveProfileDeployTopology(dir)
      expect(topo.missing_configs).toEqual([])
      expect(topo.workers.map((w) => `${w.name}:${w.wrangler_config}`)).toEqual([
        'web:wrangler.web.jsonc',
        'api:worker/wrangler.jsonc',
      ])
      expect(topo.default_wrangler_config).toBe('wrangler.web.jsonc')
    })
  })

  describe('9. video-gate: opening 3s pure-white/white-flash detection & graceful ffmpeg ENOENT', () => {
    it('detects opening white-flash segments and degrades cleanly when ffmpeg is missing', async () => {
      const baseProbe = {
        format: {
          format_name: 'mov,mp4,m4a',
          duration: '20.000',
          size: '250000',
          bit_rate: '100000',
        },
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            pix_fmt: 'yuv420p',
            width: 1080,
            height: 1920,
            avg_frame_rate: '30/1',
          },
        ],
      }

      const whiteFlashExec: VideoExecFn = async (_bin, args) => {
        if (args.includes('-show_streams')) {
          return { stdout: JSON.stringify(baseProbe), stderr: '' }
        }
        if (args.some((a) => a.includes('negate,blackdetect'))) {
          return {
            stdout: '',
            stderr: '[blackdetect @ 0x1] black_start:0.000 black_end:0.450 black_duration:0.450\n',
          }
        }
        return { stdout: '', stderr: '' }
      }

      const failWhite = await runVideoGate({
        filePath: '/tmp/white-flash.mp4',
        aspect: '9:16',
        execFn: whiteFlashExec,
        existsFn: () => true,
        statFn: () => ({ size: 250_000 }),
      })
      expect(failWhite.ok).toBe(false)
      expect(failWhite.failed_gates).toContain('no_opening_white_flash')
      expect(failWhite.opening_white_segments).toHaveLength(1)

      const missingFfmpegExec: VideoExecFn = async (_bin, args) => {
        if (args.includes('-show_streams')) {
          return { stdout: JSON.stringify(baseProbe), stderr: '' }
        }
        throw new Error('spawn ffmpeg ENOENT')
      }
      const missingRes = await runVideoGate({
        filePath: '/tmp/no-ffmpeg.mp4',
        aspect: '9:16',
        execFn: missingFfmpegExec,
        existsFn: () => true,
        statFn: () => ({ size: 250_000 }),
      })
      expect(missingRes.ok).toBe(false)
      const whiteGate = missingRes.gates.find((g) => g.id === 'no_opening_white_flash')
      expect(whiteGate?.passed).toBe(false)
      expect(whiteGate?.note).toBe('ffmpeg_unavailable')
      expect(whiteGate?.message).toContain('install ffmpeg')
    })
  })

  describe('10. skill doctor/install --workspace & discover keyword-metrics alias', () => {
    it('installs workspace ./.agent/skills and detects drift in skill doctor --workspace', async () => {
      const dir = makeTempDir('skill-ws-')
      const installRes = await runCli(['skill', 'install', '--workspace', '--dir', dir, '--json'])
      expect(installRes.exitCode).toBe(EXIT_CODES.OK)

      const cleanDoc = await runCli(['skill', 'doctor', '--workspace', '--dir', dir, '--json'])
      expect(cleanDoc.exitCode).toBe(EXIT_CODES.OK)
      const cleanEnv = JSON.parse(cleanDoc.stdout)
      expect(cleanEnv.data.details.skills.workspace_install.exists).toBe(true)
      expect(cleanEnv.data.details.skills.workspace_install.drifted).toEqual([])

      // Introduce drift in ./.agent/skills/aisaaskit-dev/SKILL.md
      const targetMd = join(dir, '.agent', 'skills', 'aisaaskit-dev', 'SKILL.md')
      writeFileSync(targetMd, `${readFileSync(targetMd, 'utf8')}\n<!-- local drift -->\n`, 'utf8')

      // Even without --workspace, auto-inspects ./.agent/skills and warns
      const autoWarnDoc = await runCli(['skill', 'doctor', '--dir', dir, '--json'])
      const autoEnv = JSON.parse(autoWarnDoc.stdout)
      expect(
        autoEnv.data.details.skills.warnings.some((w: { name: string }) => w.name === 'skill.workspace_drift:antigravity'),
      ).toBe(true)

      // With --workspace, fails closed on drift
      const wsFail = await runCli(['skill', 'doctor', '--workspace', '--dir', dir, '--json'])
      expect(wsFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    })

    it('supports discover keyword-metrics alias and emits clear BYOK OpenSEO guidance when unconfigured', async () => {
      const cacheDir = makeTempDir('kw-cache-')
      const prevKey = process.env.OPENSEO_API_KEY
      const prevUrl = process.env.OPENSEO_BASE_URL
      delete process.env.OPENSEO_API_KEY
      delete process.env.OPENSEO_BASE_URL
      try {
        const res = await runCli([
          'discover',
          'keyword-metrics',
          '--queries',
          'csv validator',
          '--cache-dir',
          cacheDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout)
        expect(env.command_id).toBe('discover.keywords')
        expect(env.notices.some((n: string) => n.includes('discover keyword-metrics'))).toBe(true)
        if (env.data.degraded && env.data.degrade_reason === 'missing_openseo_credentials') {
          expect(env.data.byok_setup_guidance?.missing_byok_openseo).toBe(true)
          expect(env.notices.some((n: string) => n.includes('--managed'))).toBe(true)
        }
      } finally {
        if (prevKey !== undefined) process.env.OPENSEO_API_KEY = prevKey
        if (prevUrl !== undefined) process.env.OPENSEO_BASE_URL = prevUrl
      }
    })
  })
})
