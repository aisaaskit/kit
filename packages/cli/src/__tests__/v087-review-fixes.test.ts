import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  extractOwnSiteLinksForQa,
  verifyOwnSiteLinksLive,
} from '../services/growth/content-qa.js'
import { evaluateActiveExperimentScopeGuard } from '../services/project/deploy/experiment-guard.js'
import { handleDeployPlan } from '../services/project/deploy/plan.js'
import {
  handleDeployPush,
  resolveEffectivePushTopology,
} from '../services/project/deploy/push.js'
import { resolveProfileDeployTopology } from '../services/project/deploy/shared.js'
import {
  auditIndexNowKeyPinned,
  auditNoBareNewDate,
  auditNoUnguardedD1Like,
} from '../services/project/distill-gates.js'
import {
  analyzePricingParity,
  probePricingCheckoutCtas,
} from '../services/project/qa/pricing-parity.js'
import {
  auditReportsIndexVideoLinkage,
  collectSampleSitemapCandidates,
} from '../services/project/qa/smoke.js'
import { measureAnswerCardStartRatio } from '../services/project/seo-audit.js'
import { auditTrackingEventParity } from '../services/project/verify.js'
import type { CommandContext } from '../core/registry.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR || '/var/tmp'
  const dir = mkdtempSync(join(base, prefix))
  tempDirs.push(dir)
  return dir
}

function makeCtx(cwd: string, flags: Record<string, string | boolean>): CommandContext {
  return {
    cwd,
    flags,
    positionals: [],
    format: 'json',
    dryRun: false,
    yes: false,
    nonInteractive: true,
    ...(typeof flags.env === 'string' ? { env: flags.env } : {}),
    registry: new Map(),
    pluginStatuses: [],
    stderr: () => {},
  } as unknown as CommandContext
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

describe('v0.8.7 adversarial review P0 + 10 CLI P1 fixes', () => {
  describe('P0-1: single-worker deploy plan must never fall back to multi-worker profileTopology', () => {
    it('keeps effectiveTopology empty for single-worker plan and checks missing_configs on fallback', async () => {
      const dir = makeTempDir('p0-single-worker-')
      mkdirSync(join(dir, '.aisaas', 'state', 'plans'), { recursive: true })
      mkdirSync(join(dir, 'worker'), { recursive: true })
      writeFileSync(join(dir, 'wrangler.web.jsonc'), JSON.stringify({ name: 'demo-web' }), 'utf8')
      writeFileSync(join(dir, 'worker', 'wrangler.jsonc'), JSON.stringify({ name: 'demo-api' }), 'utf8')
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        `project_id: demo-multi
deploy:
  workers:
    - name: web
      wrangler_config: wrangler.web.jsonc
    - name: api
      wrangler_config: worker/wrangler.jsonc
`,
        'utf8',
      )

      const topo = resolveProfileDeployTopology(dir)
      expect(topo.workers).toHaveLength(2)

      // Single-worker plan (`wrangler_config` set, `deploy_topology` absent) -> MUST NOT fall back!
      const singleRes = resolveEffectivePushTopology(
        { wrangler_config: 'wrangler.web.jsonc' },
        topo,
      )
      expect(singleRes.effectiveTopology).toEqual([])
      expect(singleRes.usedProfileFallback).toBe(false)
      expect(singleRes.pushConfigOverride).toBe('wrangler.web.jsonc')

      // Legacy plan (neither wrangler_config nor deploy_topology) falls back and validates missing_configs
      rmSync(join(dir, 'worker', 'wrangler.jsonc'))
      const planId = 'plan-sandbox-abcdef0123'
      writeFileSync(
        join(dir, '.aisaas', 'state', 'plans', `${planId}.json`),
        JSON.stringify(
          {
            plan_id: planId,
            project_id: 'demo-multi',
            env: 'sandbox',
            worker_name: 'demo-web',
            commit_sha: '0000000000000000000000000000000000000000',
            clean_head: true,
            graph_digest: 'abc',
            build_proof_path: '.aisaas/state/build-proof-sandbox.json',
            build_proof_digest: 'def',
            pending_migrations: [],
            has_destructive_migrations: false,
            resources: { d1_ids: [], r2_buckets: [], kv_ids: [] },
            requires_approval: false,
            created_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
            blockers: [],
            preview_only: false,
          },
          null,
          2,
        ),
        'utf8',
      )

      const pushRes = await handleDeployPush(
        makeCtx(dir, { env: 'sandbox', plan: planId, dir }),
      )
      expect(pushRes.envelope.ok).toBe(false)
      expect(pushRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(pushRes.envelope.error?.code).toBe('DEPLOY_TOPOLOGY_CONFIG_MISSING')
    })
  })

  describe('CLI P1-1: resolveProfileDeployTopology detects cycles, duplicate_names, unknown_dependencies', () => {
    it('collects and blocks invalid deploy topology in plan', () => {
      const dir = makeTempDir('topo-invalid-')
      mkdirSync(join(dir, '.aisaas'), { recursive: true })
      writeFileSync(join(dir, 'wrangler.a.jsonc'), JSON.stringify({ name: 'a' }), 'utf8')
      writeFileSync(join(dir, 'wrangler.b.jsonc'), JSON.stringify({ name: 'b' }), 'utf8')
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        `project_id: topo-bad
deploy:
  workers:
    - name: api
      wrangler_config: wrangler.a.jsonc
      depends_on:
        - web
        - missing_worker
    - name: web
      wrangler_config: wrangler.b.jsonc
      depends_on:
        - api
    - name: web
      wrangler_config: wrangler.b.jsonc
`,
        'utf8',
      )

      const topo = resolveProfileDeployTopology(dir)
      expect(topo.duplicate_names).toEqual(['web'])
      expect(topo.unknown_dependencies).toEqual(['api -> missing_worker'])
      expect(topo.cycles).toHaveLength(1)
      expect(topo.cycles[0]).toContain('api -> web -> api')

      const planRes = handleDeployPlan(makeCtx(dir, { env: 'sandbox', dir }))
      expect(planRes.envelope.ok).toBe(false)
      expect(planRes.envelope.error?.code).toBe('DEPLOY_TOPOLOGY_INVALID')
    })
  })

  describe('CLI P1-2: content-qa live HTTP 200 SSRF protection, body cancel, link cap & code stripping', () => {
    it('strips code blocks and quotes/backticks from extracted URLs', () => {
      const { links } = extractOwnSiteLinksForQa({
        siteDomain: 'demo.example.com',
        body: [
          'Check "https://demo.example.com/guide" and `https://demo.example.com/inline-code`.',
          '```ts',
          'const url = "https://demo.example.com/fenced-code"',
          '```',
          "Also see 'https://demo.example.com/pricing'.",
        ].join('\n'),
      })
      expect(links).toEqual([
        'https://demo.example.com/guide',
        'https://demo.example.com/pricing',
      ])
    })

    it('blocks redirects to private metadata IPs, cancels response bodies, and enforces maxLinks + concurrency', async () => {
      let cancelCount = 0
      let inFlight = 0
      let maxInFlight = 0
      const makeCancelableResponse = (status: number, headers?: Record<string, string>) => {
        const res = new Response('payload', { status, headers })
        const origBody = res.body
        if (origBody) {
          const origCancel = origBody.cancel.bind(origBody)
          origBody.cancel = async (reason?: unknown) => {
            cancelCount += 1
            return origCancel(reason)
          }
        }
        return res
      }

      const ssrfFetch: typeof fetch = async (input) => {
        const url = String(input)
        if (url.includes('/evil-redirect')) {
          return makeCancelableResponse(302, { location: 'http://169.254.169.254/latest/meta-data/' })
        }
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 10))
        inFlight -= 1
        return makeCancelableResponse(200)
      }

      const ssrfResults = await verifyOwnSiteLinksLive(
        ['https://demo.example.com/evil-redirect'],
        { fetchImpl: ssrfFetch },
      )
      expect(ssrfResults).toHaveLength(1)
      expect(ssrfResults[0]?.ok).toBe(false)
      expect(ssrfResults[0]?.error).toMatch(/private|loopback|link-local|blocked/i)

      const manyLinks = Array.from({ length: 30 }, (_, i) => `https://demo.example.com/p/${i}`)
      const bounded = await verifyOwnSiteLinksLive(manyLinks, {
        fetchImpl: ssrfFetch,
        maxLinks: 20,
        concurrency: 3,
      })
      expect(bounded).toHaveLength(20)
      expect(bounded.every((r) => r.ok)).toBe(true)
      expect(maxInFlight).toBeLessThanOrEqual(3)
      expect(cancelCount).toBeGreaterThanOrEqual(20)
    })
  })

  describe('CLI P1-3: smoke auditReportsIndexVideoLinkage SSRF guard & body cancellation', () => {
    it('blocks private metadata video_url/canonical_url and cancels response bodies', async () => {
      let canceledBodies = 0
      const makeTrackedResponse = (body: string | null, status: number, headers?: Record<string, string>) => {
        const res = new Response(body, { status, headers })
        if (res.body) {
          const origCancel = res.body.cancel.bind(res.body)
          res.body.cancel = async (reason?: unknown) => {
            canceledBodies += 1
            return origCancel(reason)
          }
        }
        return res
      }

      const seenHeaders: Array<{ url: string; qaHeader: string | null }> = []
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        const h = new Headers(init?.headers)
        seenHeaders.push({ url, qaHeader: h.get('x-aisaas-qa') })
        if (url.endsWith('/reports/index.json')) {
          return makeTrackedResponse(
            JSON.stringify([
              {
                id: 'ssrf-item',
                video_url: 'http://169.254.169.254/latest/meta-data/',
                canonical_url: 'https://demo.example.com/broken-canon',
              },
              {
                id: 'cdn-item',
                video_url: 'https://cdn.other.example/video.mp4',
                canonical_url: 'https://demo.example.com/broken-canon',
              },
            ]),
            200,
            { 'content-type': 'application/json' },
          )
        }
        if (url.includes('cdn.other.example/video.mp4')) {
          return makeTrackedResponse('mp4bytes', 206, { 'content-type': 'video/mp4' })
        }
        return makeTrackedResponse('Not found', 404, { 'content-type': 'text/html' })
      }

      const check = await auditReportsIndexVideoLinkage('https://demo.example.com', mockFetch)
      expect(check).not.toBeNull()
      expect(check?.passed).toBe(false)
      expect(check?.message).toMatch(/SSRF|blocked/i)
      // Cross-origin CDN request must NOT receive X-AISaaS-QA
      const cdnReq = seenHeaders.find((r) => r.url.includes('cdn.other.example'))
      expect(cdnReq?.qaHeader).toBeNull()
      // Both vRes (206) and non-OK cRes (404) bodies must be canceled
      expect(canceledBodies).toBeGreaterThanOrEqual(3)
    })
  })

  describe('CLI P1-4: --sample-sitemap reuses discoverSitemapPaths / parseSitemapXml', () => {
    it('expands sitemapindex, decodes CDATA and &amp;, and filters .xml/.pdf assets', async () => {
      const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc><![CDATA[https://demo.example.com/sitemap-pages.xml]]></loc></sitemap>
</sitemapindex>`
      const childXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://demo.example.com/</loc></url>
  <url><loc><![CDATA[https://demo.example.com/guides/a&amp;b]]></loc></url>
  <url><loc>https://demo.example.com/docs/brochure.pdf</loc></url>
  <url><loc>https://demo.example.com/feed.xml</loc></url>
</urlset>`

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input)
        if (url.endsWith('/sitemap.xml')) return new Response(indexXml, { status: 200 })
        if (url.endsWith('/sitemap-pages.xml')) return new Response(childXml, { status: 200 })
        return new Response('404', { status: 404 })
      }

      const candidates = await collectSampleSitemapCandidates(
        indexXml,
        'https://demo.example.com',
        '/',
        { fetchImpl: mockFetch },
      )
      expect(candidates.map((c) => c.path)).toEqual(['/guides/a&b'])
    })
  })

  describe('CLI P1-5: ssr.no_bare_new_date minBalance lookback & full-line while loop', () => {
    it('flags render-body new Date() after a closed sibling useEffect and second new Date() on same line', () => {
      const dir = makeTempDir('ssr-date-087-')
      mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
      writeFileSync(
        join(dir, 'web', 'src', 'pages', 'SiblingEffect.tsx'),
        `import { useEffect } from 'react'
export function SiblingEffect() {
  useEffect(() => {
    console.log('mounted')
  }, [])
  const renderedAt = new Date().toISOString()
  return <div>{renderedAt}</div>
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'web', 'src', 'pages', 'MultiDateLine.tsx'),
        `export function MultiDateLine() {
  const label = \`© \${new Date().getUTCFullYear()} — \${new Date().toISOString()}\`
  return <div>{label}</div>
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'web', 'src', 'pages', 'SafeInsideEffect.tsx'),
        `import { useEffect, useState } from 'react'
export function SafeInsideEffect() {
  const [ts, setTs] = useState('')
  useEffect(() => {
    if (typeof window !== 'undefined') {
      console.log('ready')
    }
    setTs(new Date().toISOString())
  }, [])
  return <div>{ts}</div>
}\n`,
        'utf8',
      )

      const res = auditNoBareNewDate(dir)
      expect(res.passed).toBe(false)
      const offendingFiles = res.violations.map((v) => v.file).sort()
      expect(offendingFiles).toEqual([
        'web/src/pages/MultiDateLine.tsx',
        'web/src/pages/SiblingEffect.tsx',
      ])
    })
  })

  describe('CLI P1-6: db.no_unguarded_d1_like SQL context / truncateLikePattern / bare ESCAPE & IndexNow realpathSync', () => {
    it('ignores non-SQL prose, allows truncateLikePattern, flags bare ESCAPE, and dedupes symlinked IndexNow files', () => {
      const dir = makeTempDir('d1-like-indexnow-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      // Non-SQL prose -> pass
      writeFileSync(
        join(dir, 'server', 'prose.ts'),
        `export function promptUser(item: string) {
  return \`Would you like \${item}?\`
}\n`,
        'utf8',
      )
      // Guarded with truncateLikePattern -> pass
      writeFileSync(
        join(dir, 'server', 'safe.ts'),
        `import { truncateLikePattern } from '@aisaaskit/kit'
export async function searchSafe(db: any, q: string) {
  const bounded = truncateLikePattern(q, 48)
  return db.prepare('SELECT id FROM items WHERE title LIKE ?').bind(\`%\${bounded}%\`).all()
}\n`,
        'utf8',
      )
      // Bare ESCAPE '\\' without escapeLike/truncateLikePattern -> FAIL
      writeFileSync(
        join(dir, 'server', 'bare-escape.ts'),
        `export async function searchBareEscape(db: any, q: string) {
  return db.prepare("SELECT id FROM items WHERE title LIKE ? ESCAPE '\\\\'").bind(q).all()
}\n`,
        'utf8',
      )

      const likeAudit = auditNoUnguardedD1Like(dir)
      expect(likeAudit.passed).toBe(false)
      expect(likeAudit.violations.map((v) => v.file)).toEqual(['server/bare-escape.ts'])

      // Symlinked worker/public -> public should NOT trigger INDEXNOW_DUPLICATE_KEY_FILES
      mkdirSync(join(dir, 'public'), { recursive: true })
      mkdirSync(join(dir, 'worker'), { recursive: true })
      writeFileSync(
        join(dir, 'public', '0123456789abcdef0123456789abcdef.txt'),
        '0123456789abcdef0123456789abcdef\n',
      )
      symlinkSync(join(dir, 'public'), join(dir, 'worker', 'public'))

      const indexNowAudit = auditIndexNowKeyPinned(dir)
      expect(indexNowAudit.passed).toBe(true)
      expect(indexNowAudit.discovered_files).toHaveLength(1)
    })
  })

  describe('CLI P1-7: experiment-guard linear glob, leading /+ stripping, fail-closed corrupt ledger', () => {
    it('matches leading slash paths linearly without ReDoS and fails closed on corrupt growth-ledger.json', () => {
      const dir = makeTempDir('exp-guard-087-')
      mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })

      // 1. ReDoS resistance + leading slash normalization
      const started = Date.now()
      const redosCheck = evaluateActiveExperimentScopeGuard(dir, {
        activeExperiments: [
          {
            id: 'exp-glob',
            target_page: '/pricing',
            frozen_paths: [
              '///web/src/Hero.tsx',
              'a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b',
            ],
          },
        ],
        changedFiles: [`${'a'.repeat(5000)}c`, '/web/src/Hero.tsx'],
      })
      expect(Date.now() - started).toBeLessThan(200)
      expect(redosCheck.passed).toBe(false)
      expect(redosCheck.conflicts[0]?.matched_files).toEqual(['/web/src/Hero.tsx'])

      // 2. Corrupt growth-ledger.json fails closed unless --override-experiment-guard is set
      writeFileSync(
        join(dir, '.aisaas', 'state', 'growth-ledger.json'),
        '{ "experiments": [ broken json ',
        'utf8',
      )
      const corruptFail = evaluateActiveExperimentScopeGuard(dir, {
        changedFiles: ['server/health.ts'],
      })
      expect(corruptFail.passed).toBe(false)
      expect(corruptFail.code).toBe('EXPERIMENT_LEDGER_CORRUPT')

      const corruptOverride = evaluateActiveExperimentScopeGuard(dir, {
        changedFiles: ['server/health.ts'],
        override: true,
      })
      expect(corruptOverride.passed).toBe(true)
      expect(corruptOverride.overridden).toBe(true)
      expect(corruptOverride.code).toBe('EXPERIMENT_LEDGER_CORRUPT')
    })
  })

  describe('CLI P1-8: pricing-parity CTA SSRF/QA-header scoping, (tier, interval) bucketing & numeric /llms.txt', () => {
    it('separates monthly vs annual buckets and normalizes $29.00 vs $29 across /pricing and /llms.txt', () => {
      const report = analyzePricingParity(
        'https://demo.example.com',
        [
          {
            path: '/pricing',
            url: 'https://demo.example.com/pricing',
            status_code: 200,
            html: '<main><h1>Pricing</h1><p>Pro $29.00/mo or Pro $278/yr. Enterprise $1,200/yr.</p></main>',
          },
          {
            path: '/developers',
            url: 'https://demo.example.com/developers',
            status_code: 200,
            html: '<main><p>Pro $29/mo and Pro $278/yr.</p></main>',
          },
        ],
        {
          config: {
            tiers: [
              { name: 'Pro', price: 29, interval: 'month' },
              { name: 'Pro', price: 278, interval: 'year' },
            ],
          },
          llmsTxt: '# Pricing\n- Pro: $29/mo ($278/yr)\n- Enterprise: $1200/yr\n',
        },
      )
      expect(report.passed).toBe(true)
      expect(report.findings).toEqual([])
    })

    it('probes CTAs via fetchSafePublicUrl, sends X-AISaaS-QA only to same-origin, and cancels bodies', async () => {
      let cancelCount = 0
      const observed: Array<{ url: string; qaHeader: string | null }> = []
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        observed.push({ url, qaHeader: new Headers(init?.headers).get('x-aisaas-qa') })
        const res = new Response('ok', { status: 200 })
        if (res.body) {
          const origCancel = res.body.cancel.bind(res.body)
          res.body.cancel = async (reason?: unknown) => {
            cancelCount += 1
            return origCancel(reason)
          }
        }
        return res
      }

      const probes = await probePricingCheckoutCtas(
        'https://demo.example.com',
        [
          { href: '/pro-checkout', source: 'pricing_cta' },
          { href: 'https://checkout.paddle.example/pay', source: 'pricing_cta' },
          { href: 'http://169.254.169.254/latest/meta-data/', source: 'pricing_cta' },
        ],
        { fetchImpl: mockFetch },
      )

      expect(probes).toHaveLength(3)
      expect(probes[0]?.ok).toBe(true)
      expect(probes[1]?.ok).toBe(true)
      expect(probes[2]?.ok).toBe(false)
      expect(probes[2]?.status_code).toBe(0)

      expect(observed.find((o) => o.url.includes('demo.example.com'))?.qaHeader).toBe('1')
      expect(observed.find((o) => o.url.includes('checkout.paddle.example'))?.qaHeader).toBeNull()
      expect(cancelCount).toBeGreaterThanOrEqual(2)
    })
  })

  describe('CLI P1-9: verify.ts isServerFile worker/public exclusion + spread & as const allowlist support', () => {
    it('flags frontend events in worker/public, allows src/server & spread/as-const allowlists', () => {
      const dir = makeTempDir('verify-tracking-087-')
      mkdirSync(join(dir, 'shared'), { recursive: true })
      mkdirSync(join(dir, 'src', 'server'), { recursive: true })
      mkdirSync(join(dir, 'worker', 'public'), { recursive: true })

      writeFileSync(
        join(dir, 'shared', 'base-events.ts'),
        `export const BASE_EVENTS = ['page_view', 'page_engaged'] as const\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'src', 'server', 'analytics.ts'),
        `import { BASE_EVENTS } from '../../shared/base-events.js'
export const ALLOWED_EVENTS = new Set([...BASE_EVENTS, 'checkout_created'] as const)
export function logServerOnly() {
  trackEvent('internal_server_event')
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'worker', 'public', 'app.js'),
        `trackEvent('page_engaged')
trackEvent('checkout_created')
trackEvent('unallowed_client_event')\n`,
        'utf8',
      )

      const report = auditTrackingEventParity(dir)
      expect(report.passed).toBe(false)
      // `page_engaged` (from spread BASE_EVENTS) and `checkout_created` (as const) are allowed;
      // `internal_server_event` in `src/server/` is excluded as server file;
      // `unallowed_client_event` in `worker/public/app.js` MUST be flagged!
      expect((report.unallowed_server_events ?? []).map((f) => `${f.file}:${f.event_name}`)).toEqual([
        'worker/public/app.js:unallowed_client_event',
      ])
    })
  })

  describe('CLI P1-10: measureAnswerCardStartRatio strips script/style/noscript/comments before matching main/body', () => {
    it('ignores <main> inside <script> and HTML comments and measures against the real <main>', () => {
      const html = `<!doctype html><html><head>
        <script>const tpl = "<main>fake script main without answer card</main>";</script>
        <!-- <main>commented out old main</main> -->
        <style>/* <main>style fake</main> */</style>
        <noscript><main>noscript fake</main></noscript>
      </head><body>
        <main>
          <h1>Real Guide</h1>
          <div data-answer-card><p>Direct answer right at the top.</p></div>
          <p>${'real article body content '.repeat(80)}</p>
        </main>
      </body></html>`

      const measured = measureAnswerCardStartRatio(html)
      expect(measured.container).toBe('main')
      expect(measured.found).toBe(true)
      expect(measured.start_ratio).not.toBeNull()
      expect(measured.start_ratio!).toBeLessThan(0.1)
    })
  })
})
