import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  executeYamlJourneySteps,
  REQUIRED_BLIND_CRITIQUE_DIMENSIONS,
  runPlaywrightWalkthrough,
  writeWalkthroughEvidenceBundle,
} from '../services/project/qa/index.js'
import { resolveFailClosedWalkthroughTargetEnv } from '../services/project/qa/shared.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

describe('qa walkthrough tri-state guards, production write guard, and sealed bundle reeval CLI modes', () => {
  it('exposes mode, bundle-dir, probe-4state, allow-prod-write, and pass_summary in project.qa.walkthrough schema', async () => {
    const res = await runCli(['schema', 'project qa walkthrough', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout) as {
      data: {
        command: {
          inputSchema: { properties: Record<string, unknown> }
          outputSchema: { properties: Record<string, unknown> }
        }
      }
    }
    const inProps = parsed.data.command.inputSchema.properties
    const outProps = parsed.data.command.outputSchema.properties
    expect(inProps).toHaveProperty('mode')
    expect(inProps).toHaveProperty('bundle-dir')
    expect(inProps).toHaveProperty('probe-4state')
    expect(inProps).toHaveProperty('allow-prod-write')
    expect(inProps).toHaveProperty('critique-receipt')
    expect(inProps).toHaveProperty('author-session-id')
    expect(inProps).toHaveProperty('author-agent-id')
    expect(outProps).toHaveProperty('mode')
    expect(outProps).toHaveProperty('pass_summary')
    expect(outProps).toHaveProperty('evidence_bundle')
    expect(outProps).toHaveProperty('bundle_evaluation')
    expect(outProps).toHaveProperty('blind_critique')
  })

  it('never marks unsupported YAML journey actions as passed, and blocks production mutations as PROD_GUARD_STOPPED -> unverified', async () => {
    let hitCount = 0
    const server = createServer((req, res) => {
      hitCount += 1
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          `<!doctype html><html lang="en"><head><title>Guard Test</title><link rel="canonical" href="http://127.0.0.1/"></head><body><h1>Guard Test</h1><p>${'word '.repeat(75)}</p></body></html>`,
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      // 1. Unsupported action is strictly unverified & non-passing (never silent passed: true)
      const unknownActionRes = await executeYamlJourneySteps(baseUrl, [
        { action: 'visit', path: '/', expect: { status: 200 } },
        { action: 'hover_magic_widget', path: '/' },
      ])
      expect(unknownActionRes.passed).toBe(false)
      expect(unknownActionRes.verification_status).toBe('unverified')
      expect(unknownActionRes.reason_code).toBe('UNSUPPORTED_STEP_ACTION')
      expect(unknownActionRes.steps[1]?.passed).toBe(false)
      expect(unknownActionRes.steps[1]?.reason_code).toBe('UNSUPPORTED_STEP_ACTION')

      // 2. Production guard intercepts billing/destructive mutation BEFORE network call, cascaded downstream step becomes DEPENDENT_STEP_UNVERIFIED
      hitCount = 0
      const prodGuardRes = await executeYamlJourneySteps(
        baseUrl,
        [
          { action: 'visit', path: '/', expect: { status: 200 } },
          { action: 'submit', method: 'POST', endpoint: '/api/billing/checkout', payload: { plan: 'pro' } },
          { action: 'visit', path: '/account', expect: { status: 200 } },
        ],
        fetch,
        { env: 'production' },
      )
      expect(hitCount).toBe(1) // Only step 1 hit server; step 2 & 3 stopped before network!
      expect(prodGuardRes.passed).toBe(false)
      expect(prodGuardRes.verification_status).toBe('unverified')
      expect(prodGuardRes.reason_code).toBe('PROD_GUARD_STOPPED')
      expect(prodGuardRes.steps[1]?.reason_code).toBe('PROD_GUARD_STOPPED')
      expect(prodGuardRes.steps[2]?.reason_code).toBe('DEPENDENT_STEP_UNVERIFIED')

      // 3. Explicit allowProdWrite permits the mutation when authorized
      const allowedRes = await executeYamlJourneySteps(
        baseUrl,
        [{ action: 'submit', method: 'POST', endpoint: '/api/billing/checkout', payload: { plan: 'pro' } }],
        fetch,
        { env: 'production', allowProdWrite: true },
      )
      expect(allowedRes.passed).toBe(true)
      expect(allowedRes.verification_status).toBe('passed')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('runs CLI --mode reeval --bundle-dir completely offline (zero browser, zero server) and detects tampered/missing screenshots', async () => {
    const bundleDir = makeTempDir('aisaas-cli-reeval-')
    const shotsSrcDir = makeTempDir('aisaas-cli-reeval-shots-')
    const desktopShot = join(shotsSrcDir, 'desktop-root.png')
    const mobileShot = join(shotsSrcDir, 'mobile-root.png')
    writeFileSync(desktopShot, TINY_PNG)
    writeFileSync(mobileShot, TINY_PNG)

    writeWalkthroughEvidenceBundle({
      bundleDir,
      projectId: 'reeval-demo',
      env: 'sandbox',
      targetUrl: 'https://reeval-demo.example.com/?utm_source=qa',
      commitSha: '1234567',
      pages: [
        {
          path: '/',
          role: 'public',
          url: 'https://reeval-demo.example.com/?utm_source=qa',
          status: 200,
          cls_score: 0.01,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          desktop_snapshot: {
            viewport: 'desktop',
            viewportWidth: 1280,
            viewportHeight: 800,
            documentScrollWidth: 1280,
            documentClientWidth: 1280,
          },
          mobile_snapshot: {
            viewport: 'mobile',
            viewportWidth: 390,
            viewportHeight: 844,
            documentScrollWidth: 390,
            documentClientWidth: 390,
          },
          screenshots: [
            { viewport: 'desktop', state: 'landing', file_path: desktopShot },
            { viewport: 'mobile', state: 'landing', file_path: mobileShot },
          ],
        },
      ],
    })

    // 1. Valid sealed bundle -> CLI --mode reeval passes offline with business_passed=true
    const passRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--json',
    ])
    expect(passRes.exitCode).toBe(EXIT_CODES.OK)
    const passEnv = JSON.parse(passRes.stdout) as {
      ok: boolean
      verdict: string
      can_proceed: boolean
      notices: string[]
      data: {
        mode: string
        project_id: string | null
        env: string | null
        runtime_verified: boolean
        browser_verified: boolean
        screenshots_count: number
        pass_summary: { business_verdict: string; business_passed: boolean; pass_rate: number }
        bundle_evaluation: { evaluation_id: string; evaluation_path: string; integrity_verified: boolean }
      }
    }
    expect(passEnv.ok).toBe(true)
    expect(passEnv.verdict).toBe('passed')
    expect(passEnv.can_proceed).toBe(false)
    expect(passEnv.notices.join(' ')).toContain('does not substitute for a live runtime graduation receipt')
    expect(passEnv.data.mode).toBe('reeval')
    expect(passEnv.data.project_id).toBe('reeval-demo')
    expect(passEnv.data.env).toBe('sandbox')
    expect(passEnv.data.runtime_verified).toBe(false)
    expect(passEnv.data.browser_verified).toBe(false)
    expect(passEnv.data.screenshots_count).toBe(2)
    expect(passEnv.data.bundle_evaluation.integrity_verified).toBe(true)
    expect(existsSync(passEnv.data.bundle_evaluation.evaluation_path)).toBe(true)
    expect(passEnv.data.pass_summary).toMatchObject({
      business_verdict: 'passed',
      business_passed: true,
      pass_rate: 1,
    })

    // 1b. Passing a regular file (capture_manifest.json) to --bundle-dir MUST return INVALID_ARGS (not ENOTDIR crash)
    const fileAsBundleDirRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      join(bundleDir, 'capture_manifest.json'),
      '--json',
    ])
    expect(fileAsBundleDirRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const fileErrEnv = JSON.parse(fileAsBundleDirRes.stdout) as {
      ok: boolean
      error?: { code: string }
    }
    expect(fileErrEnv.ok).toBe(false)
    expect(fileErrEnv.error?.code).toBe('INVALID_BUNDLE_DIR')

    // 2. Delete a sealed screenshot inside bundle -> reeval MUST NOT pass; degrades to verdict=inconclusive & BUNDLE_INTEGRITY_UNVERIFIED
    const bundledDesktopCopy = join(bundleDir, 'screenshots', 'desktop-root.png')
    if (existsSync(bundledDesktopCopy)) {
      unlinkSync(bundledDesktopCopy)
    }
    const tamperedRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--json',
    ])
    expect(tamperedRes.exitCode).toBe(EXIT_CODES.OK)
    const tamperedEnv = JSON.parse(tamperedRes.stdout) as {
      ok: boolean
      verdict: string
      data: {
        pass_summary: { business_verdict: string; business_passed: boolean }
        bundle_evaluation: { reason_code: string; integrity_verified: boolean }
      }
    }
    expect(tamperedEnv.verdict).toBe('inconclusive')
    expect(tamperedEnv.data.bundle_evaluation.integrity_verified).toBe(false)
    expect(tamperedEnv.data.bundle_evaluation.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')
    expect(tamperedEnv.data.pass_summary.business_verdict).toBe('unverified')
    expect(tamperedEnv.data.pass_summary.business_passed).toBe(false)

    // 3. Failing layout snapshot in bundle -> reeval returns GATE_FAILED
    const badBundleDir = makeTempDir('aisaas-cli-reeval-bad-')
    writeFileSync(desktopShot, TINY_PNG)
    writeWalkthroughEvidenceBundle({
      bundleDir: badBundleDir,
      projectId: 'reeval-bad',
      env: 'sandbox',
      targetUrl: 'https://reeval-bad.example.com/?utm_source=qa',
      pages: [
        {
          path: '/',
          role: 'public',
          url: 'https://reeval-bad.example.com/?utm_source=qa',
          status: 200,
          cls_score: 0.25, // Exceeds 0.1 CLS threshold!
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          desktop_snapshot: {
            viewport: 'desktop',
            viewportWidth: 1280,
            viewportHeight: 800,
            documentScrollWidth: 1600, // Horizontal overflow!
            documentClientWidth: 1280,
          },
          screenshots: [{ viewport: 'desktop', state: 'landing', file_path: desktopShot }],
        },
      ],
    })
    const failRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      badBundleDir,
      '--json',
    ])
    expect(failRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const failEnv = JSON.parse(failRes.stdout) as {
      ok: boolean
      verdict: string
      data: { pass_summary: { business_verdict: string; business_passed: boolean } }
    }
    expect(failEnv.ok).toBe(false)
    expect(failEnv.verdict).toBe('failed')
    expect(failEnv.data.pass_summary.business_verdict).toBe('failed')
    expect(failEnv.data.pass_summary.business_passed).toBe(false)
  })

  it('fails closed to production for custom remote HTTPS URLs without --env, activates prod guard, and never writes walkthrough-local.json', async () => {
    const appDir = makeTempDir('aisaas-fail-closed-prod-')
    const initRes = await runCli(
      ['project', 'init', 'Custom Prod Domain', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Direct helper checks
    expect(resolveFailClosedWalkthroughTargetEnv(undefined, 'https://custom-prod-domain.com', appDir, false)).toBe('production')
    expect(resolveFailClosedWalkthroughTargetEnv(undefined, 'https://app-sandbox.workers.dev', appDir, false)).toBe('sandbox')
    expect(resolveFailClosedWalkthroughTargetEnv(undefined, 'http://127.0.0.1:8787', appDir, false)).toBe('local')
    expect(resolveFailClosedWalkthroughTargetEnv(undefined, undefined, appDir, true)).toBe('local')
    expect(resolveFailClosedWalkthroughTargetEnv('sandbox', 'https://custom-prod-domain.com', appDir, false)).toBe('sandbox')

    // Write a YAML journey containing a billing checkout mutation that MUST be intercepted on unknown remote HTTPS URLs
    mkdirSync(join(appDir, '.aisaas', 'journeys'), { recursive: true })
    writeFileSync(
      join(appDir, '.aisaas', 'journeys', 'core-tool-journey.yaml'),
      `id: core-tool-journey
graph_node_ids:
  - page:/
steps:
  - action: visit
    path: /
    expect:
      status: 200
  - action: submit
    method: POST
    endpoint: /api/billing/checkout
    payload:
      plan: pro
`,
      'utf8',
    )

    let checkoutPostHit = false
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (u.startsWith('https://custom-prod-domain.com')) {
        const parsed = new URL(u)
        if (parsed.pathname === '/api/billing/checkout' && (init?.method ?? 'GET').toUpperCase() === 'POST') {
          checkoutPostHit = true
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        if (parsed.pathname === '/robots.txt') {
          return new Response('User-agent: *\nAllow: /\n', { status: 200 })
        }
        if (parsed.pathname === '/llms.txt') {
          return new Response('# Custom Prod\n', { status: 200 })
        }
        if (parsed.pathname === '/sitemap.xml') {
          return new Response('<?xml version="1.0"?><urlset></urlset>', { status: 200 })
        }
        return new Response(
          `<!doctype html><html lang="en"><head><title>Custom Prod Domain</title><link rel="canonical" href="https://custom-prod-domain.com/" /><link rel="icon" href="/favicon.svg" /></head><body><h1>Custom Prod Domain</h1><p>${'word '.repeat(75)}</p></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }
      return origFetch(input, init)
    }) as typeof fetch

    try {
      const res = await runCli([
        'project',
        'qa',
        'walkthrough',
        '--dir',
        appDir,
        '--url',
        'https://custom-prod-domain.com',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout) as {
        verdict: string
        can_proceed: boolean
        data: {
          env: string
          verification_scope: string
          pass_summary: {
            business_verdict: string
            protection_stops: Array<{ id: string; reason_code: string }>
          }
        }
      }
      expect(checkoutPostHit).toBe(false)
      expect(env.verdict).toBe('inconclusive')
      expect(env.can_proceed).toBe(false)
      expect(env.data.env).toBe('production')
      expect(env.data.verification_scope).toBe('production_readback')
      expect(env.data.pass_summary.business_verdict).toBe('unverified')
      expect(env.data.pass_summary.protection_stops).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'core-tool-journey', reason_code: 'PROD_GUARD_STOPPED' }),
        ]),
      )
      expect(existsSync(join(appDir, '.aisaas', 'state', 'walkthrough-local.json'))).toBe(false)
      expect(existsSync(join(appDir, '.aisaas', 'state', 'walkthrough-production.json'))).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('rejects invalid --url values (e.g. localhost:8787) with INVALID_ARGS instead of throwing TypeError', async () => {
    const appDir = makeTempDir('aisaas-invalid-url-')
    for (const badUrl of ['localhost:8787', 'not-a-valid-url', 'ftp://example.com']) {
      const res = await runCli([
        'project',
        'qa',
        'walkthrough',
        '--dir',
        appDir,
        '--url',
        badUrl,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const parsed = JSON.parse(res.stdout) as { ok: boolean; error?: { code: string } }
      expect(parsed.ok).toBe(false)
      expect(parsed.error?.code).toBe('INVALID_WALKTHROUGH_URL')
    }
  })

  it('--mode capture-only preserves existing passing walkthrough receipt, emits can_proceed=false, and seals zero_js_snapshot in capture_manifest.json', async () => {
    const appDir = makeTempDir('aisaas-capture-only-safe-')
    const initRes = await runCli(
      ['project', 'init', 'Capture Only Safe', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Pre-seed a passing sandbox graduation receipt that MUST NOT be overwritten by capture-only or --routes
    mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
    const receiptPath = join(appDir, '.aisaas', 'state', 'walkthrough-sandbox.json')
    const sentinelReceipt = JSON.stringify(
      {
        ok: true,
        verdict: 'passed',
        can_proceed: true,
        release_id: 'rel-existing-s4-sentinel',
        verification_scope: 'sandbox_deployed',
      },
      null,
      2,
    )
    writeFileSync(receiptPath, sentinelReceipt, 'utf8')

    const mockPwPath = join(appDir, 'mock-pw-capture.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      return {
        async newContext(opts) {
          const isZeroJs = opts && opts.javaScriptEnabled === false;
          const isMobile = Boolean(opts && opts.isMobile);
          return {
            async route() {},
            async newPage() {
              return {
                on() {},
                async addInitScript() {},
                async setViewportSize() {},
                async goto() { return { status: () => 200 }; },
                async waitForLoadState() {},
                async evaluate(fn) {
                  const src = fn.toString();
                  if (src.includes('__AISAAS_CLS__')) return { score: 0.01, sources: [] };
                  if (isZeroJs || src.includes('hasSsrShell')) {
                    return {
                      viewportWidth: 1280,
                      viewportHeight: 800,
                      documentScrollWidth: 1280,
                      documentClientWidth: 1280,
                      hasStylesheets: true,
                      headerExists: true,
                      headerHeight: 56,
                      headerOverflowPx: 0,
                      rawTextLength: 320,
                      styledElementCount: 18,
                      hasSsrShell: true,
                    };
                  }
                  if (src.includes('compactDesktopSnapshot')) {
                    return {
                      overflow: false,
                      compactDesktopSnapshot: {
                        viewport: 'compact_desktop',
                        viewportWidth: 1024,
                        viewportHeight: 768,
                        documentScrollWidth: 1024,
                        documentClientWidth: 1024,
                      },
                    };
                  }
                  return {
                    overflow: false,
                    cspViolations: [],
                    hiddenOverrides: [],
                    visualSnapshot: {
                      viewport: isMobile ? 'mobile' : 'desktop',
                      viewportWidth: isMobile ? 390 : 1280,
                      viewportHeight: isMobile ? 844 : 800,
                      documentScrollWidth: isMobile ? 390 : 1280,
                      documentClientWidth: isMobile ? 390 : 1280,
                    },
                  };
                },
                async screenshot(optsArg) { fs.writeFileSync(optsArg.path, Buffer.from(${JSON.stringify(TINY_PNG.toString('base64'))}, 'base64')); },
                async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head><body>ok</body></html>'; },
                request: { async get() { return { status: () => 200 }; } },
              };
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )

    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname === '/api/tool/analyze') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (u.pathname === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nDisallow: /\n')
        return
      }
      if (u.pathname === '/llms.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('# Demo\n')
        return
      }
      if (u.pathname === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end('<?xml version="1.0"?><urlset></urlset>')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<!doctype html><html lang="en"><head><title>Capture Safe</title><meta name="robots" content="noindex, nofollow" /><link rel="canonical" href="http://127.0.0.1${u.pathname}" /><link rel="icon" href="/favicon.svg" /></head><body><h1>Capture Safe</h1><p>${'word '.repeat(75)}</p></body></html>`,
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const bundleDir = makeTempDir('aisaas-capture-bundle-out-')
    const prevPw = process.env.AISAAS_PLAYWRIGHT_PATH

    try {
      process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath
      const captureRes = await runCli([
        'project',
        'qa',
        'walkthrough',
        '--dir',
        appDir,
        '--env',
        'sandbox',
        '--url',
        baseUrl,
        '--mode',
        'capture-only',
        '--bundle-dir',
        bundleDir,
        '--json',
      ])
      expect(captureRes.exitCode).toBe(EXIT_CODES.OK)
      const capEnv = JSON.parse(captureRes.stdout) as {
        verdict: string
        can_proceed: boolean
        data: {
          mode: string
          runtime_verified: boolean
          browser_verified: boolean
          evidence_bundle?: { manifest_path: string }
        }
      }
      expect(capEnv.verdict).toBe('inconclusive')
      expect(capEnv.can_proceed).toBe(false)
      expect(capEnv.data.mode).toBe('capture-only')
      expect(capEnv.data.runtime_verified).toBe(false)
      expect(capEnv.data.browser_verified).toBe(false)
      // Existing passing S4 receipt MUST remain untouched!
      expect(readFileSync(receiptPath, 'utf8')).toBe(sentinelReceipt)

      // Sealed capture_manifest.json MUST preserve zero_js_snapshot!
      const manifest = JSON.parse(
        readFileSync(join(bundleDir, 'capture_manifest.json'), 'utf8'),
      ) as {
        pages: Array<{ path: string; zero_js_snapshot?: { hasStylesheets: boolean; rawTextLength: number } }>
      }
      expect(manifest.pages[0]?.zero_js_snapshot).toMatchObject({
        hasStylesheets: true,
        rawTextLength: 320,
      })

      // Also verify --routes partial scope sets graduation_eligible=false, verdict=inconclusive, can_proceed=false, and preserves receipt
      const partialRes = await runCli([
        'project',
        'qa',
        'walkthrough',
        '--dir',
        appDir,
        '--env',
        'sandbox',
        '--url',
        baseUrl,
        '--browser',
        '--routes',
        '/',
        '--json',
      ])
      expect(partialRes.exitCode).toBe(EXIT_CODES.OK)
      const partialEnv = JSON.parse(partialRes.stdout) as {
        verdict: string
        can_proceed: boolean
        data: {
          decision_scope: { graduation_eligible: boolean; can_satisfy_decisions: string[] }
          pass_summary: { business_verdict: string; business_passed: boolean }
        }
      }
      expect(partialEnv.verdict).toBe('inconclusive')
      expect(partialEnv.can_proceed).toBe(false)
      expect(partialEnv.data.decision_scope.graduation_eligible).toBe(false)
      expect(partialEnv.data.decision_scope.can_satisfy_decisions).not.toContain('sandbox_browser_walkthrough')
      expect(partialEnv.data.pass_summary.business_verdict).toBe('unverified')
      expect(partialEnv.data.pass_summary.business_passed).toBe(false)
      expect(readFileSync(receiptPath, 'utf8')).toBe(sentinelReceipt)
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('skips emptyHeroProbe, --before-click, and agent toggle clicks on production, and propagates 4-state PROD_GUARD_STOPPED and CTA_CLICK_FAILED', async () => {
    const shotDir = makeTempDir('aisaas-prod-browser-guard-')
    const locatorClicks: string[] = []
    let emptyHeroSetupEvaluated = false
    let desktopSkipToggleArg: unknown = null

    const mockProdPw = {
      chromium: {
        async launch() {
          return {
            async newContext(opts?: Record<string, unknown>) {
              const isMobile = Boolean(opts?.isMobile)
              return {
                async route() {},
                async newPage() {
                  return {
                    on() {},
                    async addInitScript() {},
                    async setViewportSize() {},
                    async goto() {
                      return { status: () => 200 }
                    },
                    async waitForLoadState() {},
                    locator(selector: string) {
                      return {
                        first: () => ({
                          waitFor: async () => {},
                          click: async () => {
                            locatorClicks.push(selector)
                          },
                        }),
                        click: async () => {
                          locatorClicks.push(selector)
                        },
                      }
                    },
                    async evaluate(fn: (arg?: unknown) => unknown, arg?: unknown) {
                      const src = fn.toString()
                      if (src.includes('__AISAAS_CLS__')) return { score: 0.01, sources: [] }
                      if (src.includes('empty_hero_setup')) {
                        emptyHeroSetupEvaluated = true
                        return { probe_marker: 'empty_hero_setup', detected_hero_form: true }
                      }
                      if (src.includes('has_primary_form')) {
                        return {
                          has_primary_form: true,
                          primary_form_selector: '#tool-form',
                          primary_cta_selector: '[data-primary-cta]',
                          sample_button_selector: '[data-sample="demo"]',
                          sample_button_text: 'Load Sample Audit',
                          cta_text: 'Analyze Risk',
                          visible_microcopy_texts: ['Load Sample Audit', 'Analyze Risk'],
                        }
                      }
                      if (src.includes('hiddenOverrides')) {
                        desktopSkipToggleArg = arg
                        return {
                          overflow: false,
                          cspViolations: [],
                          hiddenOverrides: [],
                          visualSnapshot: {
                            viewport: 'desktop',
                            viewportWidth: 1280,
                            viewportHeight: 800,
                            documentScrollWidth: 1280,
                            documentClientWidth: 1280,
                            agentOutputsToggle: {
                              toggleSelector: '[data-agent-outputs-toggle]',
                              drawerSelector: '[data-agent-outputs]',
                              initialAriaExpanded: 'false',
                              initialDrawerVisible: false,
                              interactionTested: !arg,
                            },
                          },
                        }
                      }
                      return {
                        overflow: false,
                        cspViolations: [],
                        visualSnapshot: {
                          viewport: isMobile ? 'mobile' : 'desktop',
                          viewportWidth: isMobile ? 390 : 1280,
                          viewportHeight: isMobile ? 844 : 800,
                          documentScrollWidth: isMobile ? 390 : 1280,
                          documentClientWidth: isMobile ? 390 : 1280,
                        },
                      }
                    },
                    async screenshot(optsArg: { path: string }) {
                      writeFileSync(optsArg.path, TINY_PNG)
                    },
                    async content() {
                      return '<html><head><link rel="icon" href="/favicon.svg" /></head><body>ok</body></html>'
                    },
                    request: { async get() { return { status: () => 200 } } },
                  }
                },
                async close() {},
              }
            },
            async close() {},
          }
        },
      },
    }

    // 1. Production run without allowProdInteraction -> zero clicks!
    const prodRes = await runPlaywrightWalkthrough({
      url: 'https://live-prod.example.com/',
      screenshotDir: shotDir,
      env: 'production',
      mobileCheck: true,
      zeroJsCheck: false,
      beforeClick: 'button[data-demo]',
      probeFourState: true,
      playwrightLoader: async () => mockProdPw,
    })
    expect(prodRes.available).toBe(true)
    if (!prodRes.available) return
    expect(locatorClicks).toEqual([])
    expect(emptyHeroSetupEvaluated).toBe(false)
    expect(desktopSkipToggleArg).toBe(true)
    expect(prodRes.before_click_actions).toEqual([
      expect.objectContaining({
        route: '/',
        selector: 'button[data-demo]',
        clicked: false,
        reason: 'PROD_GUARD_STOPPED',
      }),
    ])
    expect(prodRes.four_state_probes?.[0]).toMatchObject({
      verification_status: 'unverified',
      skipped_reason: 'PROD_GUARD_STOPPED',
    })

    // 2. CLI end-to-end propagation of 4-state PROD_GUARD_STOPPED -> verdict=inconclusive, can_proceed=false
    const appDir = makeTempDir('aisaas-prod-4state-cli-')
    await runCli(['project', 'init', 'Prod Guard Cli', '--template', 'tool-first', '--dir', appDir, '--json'], { cwd: appDir })
    const mockPwPath = join(appDir, 'mock-pw-prod4.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      return {
        async newContext() {
          return {
            async route() {},
            async newPage() {
              return {
                on() {},
                async addInitScript() {},
                async setViewportSize() {},
                async goto() { return { status: () => 200 }; },
                async waitForLoadState() {},
                locator() { return { first: () => ({ click: async () => { throw new Error('must not click in prod'); } }), click: async () => { throw new Error('must not click in prod'); } }; },
                async evaluate(fn) {
                  const src = fn.toString();
                  if (src.includes('__AISAAS_CLS__')) return { score: 0.01, sources: [] };
                  if (src.includes('has_primary_form')) {
                    return {
                      has_primary_form: true,
                      primary_form_selector: '#tool-form',
                      primary_cta_selector: '[data-primary-cta]',
                      sample_button_selector: '[data-sample="demo"]',
                      sample_button_text: 'Load Sample Audit',
                      cta_text: 'Analyze Risk',
                      visible_microcopy_texts: ['Load Sample Audit', 'Analyze Risk'],
                    };
                  }
                  return { overflow: false, cspViolations: [], hiddenOverrides: [] };
                },
                async screenshot(o) { fs.writeFileSync(o.path, Buffer.from(${JSON.stringify(TINY_PNG.toString('base64'))}, 'base64')); },
                async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head><body>ok</body></html>'; },
                request: { async get() { return { status: () => 200 }; } },
              };
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )
    const srv = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname === '/api/tool/analyze') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        return
      }
      if (u.pathname === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nAllow: /\n')
        return
      }
      if (u.pathname === '/llms.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('# Prod\n')
        return
      }
      if (u.pathname === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end('<?xml version="1.0"?><urlset></urlset>')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<!doctype html><html lang="en"><head><title>Prod Guard</title><link rel="canonical" href="http://127.0.0.1/" /><link rel="icon" href="/favicon.svg" /></head><body><h1>Prod Guard</h1><p>${'word '.repeat(75)}</p></body></html>`,
      )
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const srvUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
    const prevPw = process.env.AISAAS_PLAYWRIGHT_PATH
    try {
      process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath
      const cliProdRes = await runCli([
        'project',
        'qa',
        'walkthrough',
        '--dir',
        appDir,
        '--env',
        'production',
        '--url',
        srvUrl,
        '--browser',
        '--probe-4state',
        '--skip-zero-js',
        '--json',
      ])
      expect(cliProdRes.exitCode).toBe(EXIT_CODES.OK)
      const cliProdEnv = JSON.parse(cliProdRes.stdout) as {
        verdict: string
        can_proceed: boolean
        data: {
          pass_summary: {
            business_verdict: string
            protection_stops: Array<{ id: string; reason_code: string }>
          }
        }
      }
      expect(cliProdEnv.verdict).toBe('inconclusive')
      expect(cliProdEnv.can_proceed).toBe(false)
      expect(cliProdEnv.data.pass_summary.business_verdict).toBe('unverified')
      expect(cliProdEnv.data.pass_summary.protection_stops).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason_code: 'PROD_GUARD_STOPPED' })]),
      )
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      await new Promise<void>((r) => srv.close(() => r()))
    }

    // 3. Local CTA_CLICK_FAILED (interaction_executed: false, verification_status: 'failed') MUST fail walkthrough!
    const ctaFailPw = {
      chromium: {
        async launch() {
          return {
            async newContext() {
              return {
                async route() {},
                async newPage() {
                  return {
                    on() {},
                    async addInitScript() {},
                    async setViewportSize() {},
                    async goto() { return { status: () => 200 } },
                    async waitForLoadState() {},
                    locator(selector: string) {
                      return {
                        first: () => ({
                          click: async () => {
                            if (selector.includes('primary-cta')) {
                              throw new Error('Element intercepted by modal overlay')
                            }
                          },
                        }),
                        click: async () => {
                          if (selector.includes('primary-cta')) {
                            throw new Error('Element intercepted by modal overlay')
                          }
                        },
                      }
                    },
                    async evaluate(fn: () => unknown) {
                      const src = fn.toString()
                      if (src.includes('__AISAAS_CLS__')) return { score: 0.01, sources: [] }
                      if (src.includes('has_primary_form')) {
                        return {
                          has_primary_form: true,
                          primary_form_selector: '#tool-form',
                          primary_cta_selector: '[data-primary-cta]',
                          sample_button_selector: '[data-sample="demo"]',
                          sample_button_text: 'Load Sample Audit',
                          cta_text: 'Analyze Risk',
                          visible_microcopy_texts: ['Load Sample Audit', 'Analyze Risk'],
                        }
                      }
                      return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                    },
                    async screenshot(optsArg: { path: string }) {
                      writeFileSync(optsArg.path, TINY_PNG)
                    },
                    async content() {
                      return '<html><head><link rel="icon" href="/favicon.svg" /></head><body>ok</body></html>'
                    },
                    request: { async get() { return { status: () => 200 } } },
                  }
                },
                async close() {},
              }
            },
            async close() {},
          }
        },
      },
    }
    const ctaFailRes = await runPlaywrightWalkthrough({
      url: 'http://127.0.0.1:8787/',
      screenshotDir: makeTempDir('aisaas-cta-fail-'),
      env: 'local',
      mobileCheck: false,
      zeroJsCheck: false,
      emptyHeroProbe: false,
      probeFourState: true,
      playwrightLoader: async () => ctaFailPw,
    })
    expect(ctaFailRes.available).toBe(true)
    if (!ctaFailRes.available) return
    expect(ctaFailRes.verdict).toBe('failed')
    expect(ctaFailRes.four_state_probes?.[0]).toMatchObject({
      interaction_executed: false,
      verification_status: 'failed',
      skipped_reason: 'CTA_CLICK_FAILED',
    })
    expect(ctaFailRes.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'UX_CTA_CLICK_FAILED', severity: 'P1' })]),
    )
  })

  it('isolates emptyHeroProbe HTTP 400 + reloads clean page before 4-state probe, catches post-4-state HTTP 500/pageerror, avoids route slug collisions, and restores desktop viewport on mobile fallback', async () => {
    // Part A: emptyHeroProbe returns expected HTTP 400 + shows stale alert; clean reload clears alert;
    // then 4-state probe succeeds cleanly with 0 false failures!
    let gotoCount = 0
    let staleEmptyAlertActive = false
    let fourStateTriggered = false
    const listenersA: Record<string, Array<(...args: any[]) => void>> = {}
    const resizeHistoryA: Array<{ width: number; height: number }> = []

    const makeMockPw = (mode: 'clean_after_empty_400' | 'post_4state_500_and_pageerror') => ({
      chromium: {
        async launch() {
          return {
            async newContext() {
              // Omit context.route to also exercise mobile fallback viewport restore!
              return {
                async newPage() {
                  return {
                    on(ev: string, fn: (...args: any[]) => void) {
                      ;(listenersA[ev] ||= []).push(fn)
                    },
                    async addInitScript() {},
                    async setViewportSize(size: { width: number; height: number }) {
                      resizeHistoryA.push(size)
                    },
                    async goto() {
                      gotoCount += 1
                      // Clean reload clears stale empty-hero alert
                      staleEmptyAlertActive = false
                      return { status: () => 200 }
                    },
                    async waitForLoadState() {},
                    async waitForTimeout() {},
                    locator(selector: string) {
                      const doClick = async () => {
                        if (selector.includes('data-aisaas-probe-cta')) {
                          // Empty-hero submit triggers expected HTTP 400 validation + inline alert
                          staleEmptyAlertActive = true
                          for (const fn of listenersA.request ?? []) {
                            fn({ url: () => 'http://127.0.0.1:8787/api/analyze', resourceType: () => 'fetch', method: () => 'POST' })
                          }
                          for (const fn of listenersA.response ?? []) {
                            fn({
                              status: () => 400,
                              url: () => 'http://127.0.0.1:8787/api/analyze',
                              request: () => ({ method: () => 'POST' }),
                            })
                          }
                        } else if (selector.includes('data-primary-cta')) {
                          fourStateTriggered = true
                          if (mode === 'post_4state_500_and_pageerror') {
                            for (const fn of listenersA.response ?? []) {
                              fn({
                                status: () => 500,
                                url: () => 'http://127.0.0.1:8787/api/analyze',
                                request: () => ({ method: () => 'POST' }),
                              })
                            }
                            for (const fn of listenersA.pageerror ?? []) {
                              fn(new Error('Uncaught TypeError: cannot render result card'))
                            }
                          }
                        }
                      }
                      return { first: () => ({ click: doClick }), click: doClick }
                    },
                    async evaluate(fn: () => unknown) {
                      const src = fn.toString()
                      if (src.includes('__AISAAS_CLS__')) return { score: 0.01, sources: [] }
                      if (src.includes('empty_hero_setup')) {
                        return {
                          probe_marker: 'empty_hero_setup',
                          detected_hero_form: true,
                          input_selector: '#hero-input',
                          cta_selector: '[data-primary-cta]',
                        }
                      }
                      if (src.includes('empty_hero_inspect')) {
                        return {
                          probe_marker: 'empty_hero_inspect',
                          dom_mutation_count: 1,
                          inline_validation_detected: true,
                          validation_message: 'Please enter a URL',
                        }
                      }
                      if (src.includes('has_primary_form')) {
                        return {
                          has_primary_form: true,
                          primary_form_selector: '#tool-form',
                          primary_cta_selector: '[data-primary-cta]',
                          sample_button_selector: '[data-sample="demo"]',
                          sample_button_text: 'Load Sample Audit',
                          cta_text: 'Analyze Risk',
                          visible_microcopy_texts: ['Load Sample Audit', 'Analyze Risk'],
                        }
                      }
                      if (src.includes('has_loading_indicator')) {
                        if (mode === 'post_4state_500_and_pageerror') {
                          return {
                            elapsed_ms: 40,
                            has_loading_indicator: false,
                            loading_text: null,
                            cta_disabled: false,
                            has_deliverable: false,
                            has_error_banner: true,
                          }
                        }
                        return {
                          elapsed_ms: 40,
                          has_loading_indicator: false,
                          loading_text: null,
                          cta_disabled: false,
                          has_deliverable: fourStateTriggered && !staleEmptyAlertActive,
                          has_error_banner: staleEmptyAlertActive,
                        }
                      }
                      return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                    },
                    async screenshot(optsArg: { path: string }) {
                      writeFileSync(optsArg.path, TINY_PNG)
                    },
                    async content() {
                      return '<html><head><link rel="icon" href="/favicon.svg" /></head><body>ok</body></html>'
                    },
                    request: { async get() { return { status: () => 200 } } },
                  }
                },
                async close() {},
              }
            },
            async close() {},
          }
        },
      },
    })

    // 1. Clean 4-state run after empty-hero HTTP 400 validation: MUST pass, reload cleanly, isolate 400, and restore desktop viewport!
    const cleanRes = await runPlaywrightWalkthrough({
      url: 'http://127.0.0.1:8787/',
      screenshotDir: makeTempDir('aisaas-probe-order-clean-'),
      env: 'local',
      mobileCheck: true,
      zeroJsCheck: false,
      probeFourState: true,
      playwrightLoader: async () => makeMockPw('clean_after_empty_400'),
    })
    expect(cleanRes.available).toBe(true)
    if (!cleanRes.available) return
    expect(gotoCount).toBe(2) // Initial load + clean reload after emptyHeroProbe.clicked!
    expect(cleanRes.verdict).toBe('passed')
    expect(cleanRes.failed_requests).toEqual([]) // Expected 400 from emptyHeroProbe was isolated!
    expect(cleanRes.four_state_probes?.[0]).toMatchObject({
      verification_status: 'passed',
      deliverable_reached: true,
      error_banner_reached: false,
    })
    // Mobile fallback MUST have restored desktop viewport (1280x800) after mobile check (390x844)!
    expect(resizeHistoryA[resizeHistoryA.length - 1]).toEqual({ width: 1280, height: 800 })

    // 2. Post-4-state HTTP 500 + uncaught JS pageerror MUST fail pageFailures & override four_state_probe.verification_status to 'failed'!
    for (const k of Object.keys(listenersA)) delete listenersA[k]
    gotoCount = 0
    fourStateTriggered = false
    const crashRes = await runPlaywrightWalkthrough({
      url: 'http://127.0.0.1:8787/',
      screenshotDir: makeTempDir('aisaas-probe-order-crash-'),
      env: 'local',
      mobileCheck: false,
      zeroJsCheck: false,
      emptyHeroProbe: false,
      probeFourState: true,
      playwrightLoader: async () => makeMockPw('post_4state_500_and_pageerror'),
    })
    expect(crashRes.available).toBe(true)
    if (!crashRes.available) return
    expect(crashRes.verdict).toBe('failed')
    expect(crashRes.failed_requests).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: 500 })]),
    )
    expect(crashRes.page_errors).toEqual(
      expect.arrayContaining([expect.stringContaining('cannot render result card')]),
    )
    expect(crashRes.four_state_probes?.[0]?.verification_status).toBe('failed')
    expect(crashRes.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'UX_INTERACTION_RUNTIME_ERROR', severity: 'P1' }),
      ]),
    )
    expect(crashRes.failures.some((f) => f.includes('failed request'))).toBe(true)
    expect(crashRes.failures.some((f) => f.includes('uncaught page error'))).toBe(true)

    // 3. Route slug collision safety: '/' vs '/root' and '/a/b' vs '/a-b' produce 4 distinct desktop PNG paths!
    const shotsDir = makeTempDir('aisaas-slug-collision-')
    const slugPw = {
      chromium: {
        async launch() {
          return {
            async newContext() {
              return {
                async newPage() {
                  return {
                    on() {},
                    async addInitScript() {},
                    async goto() { return { status: () => 200 } },
                    async waitForLoadState() {},
                    async evaluate(fn: () => unknown) {
                      const src = fn.toString()
                      if (src.includes('__AISAAS_CLS__')) return { score: 0.01, sources: [] }
                      return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                    },
                    async screenshot(optsArg: { path: string }) {
                      writeFileSync(optsArg.path, TINY_PNG)
                    },
                    async content() {
                      return '<html><head><link rel="icon" href="/favicon.svg" /></head><body>ok</body></html>'
                    },
                    request: { async get() { return { status: () => 200 } } },
                  }
                },
                async close() {},
              }
            },
            async close() {},
          }
        },
      },
    }
    const slugRes = await runPlaywrightWalkthrough({
      url: 'http://127.0.0.1:8787/',
      screenshotDir: shotsDir,
      screenshotsDir: shotsDir,
      routes: ['/', '/root', '/a/b', '/a-b'],
      mobileCheck: false,
      zeroJsCheck: false,
      emptyHeroProbe: false,
      playwrightLoader: async () => slugPw,
    })
    expect(slugRes.available).toBe(true)
    if (!slugRes.available) return
    const desktopShotPaths = (slugRes.pages ?? []).map((p) => p.screenshot_path)
    expect(desktopShotPaths).toHaveLength(4)
    expect(new Set(desktopShotPaths).size).toBe(4)
    expect(desktopShotPaths[0]).toMatch(/desktop-root\.png$/)
    expect(desktopShotPaths[1]).toMatch(/desktop-route-root\.png$/)
  })

  it('hard-gates --critique-receipt on --mode reeval (valid independent receipt passes, author self-review and <4/5 block as GATE_FAILED, bad args return INVALID_ARGS, tampered bundle stays inconclusive)', async () => {
    const bundleDir = makeTempDir('aisaas-cli-blind-bundle-')
    const shotsSrcDir = makeTempDir('aisaas-cli-blind-shots-')
    const receiptsDir = makeTempDir('aisaas-cli-blind-receipts-')
    const desktopShot = join(shotsSrcDir, 'desktop-root.png')
    const mobileShot = join(shotsSrcDir, 'mobile-root.png')
    writeFileSync(desktopShot, TINY_PNG)
    writeFileSync(mobileShot, TINY_PNG)

    const sealed = writeWalkthroughEvidenceBundle({
      bundleDir,
      bundleId: 'bundle-blind-cli-001',
      projectId: 'blind-demo',
      env: 'sandbox',
      targetUrl: 'https://blind-demo.example.com/?utm_source=qa',
      commitSha: 'abcdef1',
      pages: [
        {
          path: '/',
          role: 'public',
          url: 'https://blind-demo.example.com/?utm_source=qa',
          status: 200,
          cls_score: 0.01,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          desktop_snapshot: {
            viewport: 'desktop',
            viewportWidth: 1280,
            viewportHeight: 800,
            documentScrollWidth: 1280,
            documentClientWidth: 1280,
          },
          mobile_snapshot: {
            viewport: 'mobile',
            viewportWidth: 390,
            viewportHeight: 844,
            documentScrollWidth: 390,
            documentClientWidth: 390,
          },
          screenshots: [
            { viewport: 'desktop', state: 'landing', file_path: desktopShot },
            { viewport: 'mobile', state: 'landing', file_path: mobileShot },
          ],
        },
      ],
    })

    const desktopRelPath = sealed.manifest.artifacts[0]!.rel_path
    const mobileSha256 = sealed.manifest.artifacts[1]!.sha256

    const makeDimensions = (overrideScores?: Partial<Record<string, number>>) =>
      REQUIRED_BLIND_CRITIQUE_DIMENSIONS.map((dimId, idx) => ({
        dimension_id: dimId,
        score: overrideScores?.[dimId] ?? (idx % 2 === 0 ? 5 : 4),
        artifact_ref: idx === 7 ? mobileSha256 : desktopRelPath,
        observed_evidence: `Observed concrete visual layout and copy cues on ${dimId} across captured PNGs.`,
      }))

    // 1. Valid 8-dim independent receipt on valid sealed bundle -> OK + verdict=passed + blind_critique_verified=true
    const validReceiptPath = join(receiptsDir, 'valid-receipt.json')
    writeFileSync(
      validReceiptPath,
      JSON.stringify(
        {
          bundle_id: sealed.manifest.bundle_id,
          reviewer_agent_id: 'independent-critic-agent',
          reviewer_session_id: 'sess-critic-999',
          reviewed_at: '2027-01-02T00:00:00Z',
          dimensions: makeDimensions(),
        },
        null,
        2,
      ),
      'utf8',
    )
    const passRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      validReceiptPath,
      '--author-agent-id',
      'generator-agent-001',
      '--author-session-id',
      'sess-generator-001',
      '--json',
    ])
    expect(passRes.exitCode).toBe(EXIT_CODES.OK)
    const passEnv = JSON.parse(passRes.stdout) as {
      ok: boolean
      verdict: string
      can_proceed: boolean
      data: {
        blind_critique: { passed: boolean; reason_code: string; average_score: number }
        decision_scope: { blind_critique_verified: boolean; human_visual_review_required: boolean }
        pass_summary: { business_verdict: string; business_passed: boolean; passed_count: number }
        evidence_refs: string[]
      }
    }
    expect(passEnv.ok).toBe(true)
    expect(passEnv.verdict).toBe('passed')
    expect(passEnv.can_proceed).toBe(false)
    expect(passEnv.data.blind_critique.passed).toBe(true)
    expect(passEnv.data.blind_critique.reason_code).toBe('BLIND_CRITIQUE_PASSED')
    expect(passEnv.data.blind_critique.average_score).toBeGreaterThanOrEqual(4)
    expect(passEnv.data.decision_scope.blind_critique_verified).toBe(true)
    expect(passEnv.data.decision_scope.human_visual_review_required).toBe(false)
    expect(passEnv.data.pass_summary.business_verdict).toBe('passed')
    expect(passEnv.data.pass_summary.business_passed).toBe(true)
    expect(passEnv.data.pass_summary.passed_count).toBe(2)
    expect(passEnv.data.evidence_refs).toContain('blind-critique:passed')

    // 2a. Author self-review via matching --author-agent-id -> GATE_FAILED
    const selfReviewAgentRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      validReceiptPath,
      '--author-agent-id',
      'independent-critic-agent',
      '--json',
    ])
    expect(selfReviewAgentRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const selfAgentEnv = JSON.parse(selfReviewAgentRes.stdout) as {
      ok: boolean
      error?: { code: string }
      data: {
        blind_critique: { passed: boolean; reason_code: string }
        pass_summary: { business_passed: boolean; business_verdict: string }
      }
    }
    expect(selfAgentEnv.ok).toBe(false)
    expect(selfAgentEnv.error?.code).toBe('WALKTHROUGH_BLIND_CRITIQUE_FAILED')
    expect(selfAgentEnv.data.blind_critique.passed).toBe(false)
    expect(selfAgentEnv.data.blind_critique.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')
    expect(selfAgentEnv.data.pass_summary.business_passed).toBe(false)

    // 2b. Author self-review via matching --author-session-id -> GATE_FAILED
    const selfReviewSessionRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      validReceiptPath,
      '--author-session-id',
      'sess-critic-999',
      '--json',
    ])
    expect(selfReviewSessionRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const selfSessionEnv = JSON.parse(selfReviewSessionRes.stdout) as {
      error?: { code: string }
      data: { blind_critique: { reason_code: string }; pass_summary: { business_passed: boolean } }
    }
    expect(selfSessionEnv.error?.code).toBe('WALKTHROUGH_BLIND_CRITIQUE_FAILED')
    expect(selfSessionEnv.data.blind_critique.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')
    expect(selfSessionEnv.data.pass_summary.business_passed).toBe(false)

    // 2c. Missing reviewer_agent_id while --author-agent-id is enforced -> GATE_FAILED
    const anonReceiptPath = join(receiptsDir, 'anon-receipt.json')
    writeFileSync(
      anonReceiptPath,
      JSON.stringify(
        {
          bundle_id: sealed.manifest.bundle_id,
          dimensions: makeDimensions(),
        },
        null,
        2,
      ),
      'utf8',
    )
    const anonRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      anonReceiptPath,
      '--author-agent-id',
      'generator-agent-001',
      '--json',
    ])
    expect(anonRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const anonEnv = JSON.parse(anonRes.stdout) as {
      error?: { code: string }
      data: { blind_critique: { reason_code: string }; pass_summary: { business_passed: boolean } }
    }
    expect(anonEnv.error?.code).toBe('WALKTHROUGH_BLIND_CRITIQUE_FAILED')
    expect(anonEnv.data.blind_critique.reason_code).toBe('AUTHOR_SELF_REVIEW_FORBIDDEN')
    expect(anonEnv.data.pass_summary.business_passed).toBe(false)

    // 3. Any dimension scored < 4 (3/5) -> GATE_FAILED + UI_CRAFT_BLIND_CRITIQUE_P1 finding
    const lowScoreReceiptPath = join(receiptsDir, 'low-score-receipt.json')
    writeFileSync(
      lowScoreReceiptPath,
      JSON.stringify(
        {
          bundle_id: sealed.manifest.bundle_id,
          reviewer_agent_id: 'independent-critic-agent',
          dimensions: makeDimensions({ above_the_fold_focus_and_cta_gravity: 3 }),
        },
        null,
        2,
      ),
      'utf8',
    )
    const lowScoreRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      lowScoreReceiptPath,
      '--author-agent-id',
      'generator-agent-001',
      '--json',
    ])
    expect(lowScoreRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const lowScoreEnv = JSON.parse(lowScoreRes.stdout) as {
      ok: boolean
      error?: { code: string }
      data: {
        blind_critique: { passed: boolean; reason_code: string; failing_dimensions: string[] }
        findings: Array<{ code: string; severity: string; path: string; message: string }>
        pass_summary: { business_passed: boolean }
      }
    }
    expect(lowScoreEnv.ok).toBe(false)
    expect(lowScoreEnv.error?.code).toBe('WALKTHROUGH_BLIND_CRITIQUE_FAILED')
    expect(lowScoreEnv.data.blind_critique.passed).toBe(false)
    expect(lowScoreEnv.data.blind_critique.reason_code).toBe('DIMENSION_SCORE_BELOW_THRESHOLD')
    expect(lowScoreEnv.data.blind_critique.failing_dimensions).toEqual([
      'above_the_fold_focus_and_cta_gravity',
    ])
    expect(lowScoreEnv.data.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'UI_CRAFT_BLIND_CRITIQUE_P1',
          severity: 'P1',
        }),
      ]),
    )
    expect(lowScoreEnv.data.pass_summary.business_passed).toBe(false)

    // 4. Invalid args: missing --bundle-dir, directory as --critique-receipt, invalid JSON, capture-only combo
    const missingBundleRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--critique-receipt',
      validReceiptPath,
      '--json',
    ])
    expect(missingBundleRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingBundleRes.stdout).error?.code).toBe('MISSING_BUNDLE_DIR')

    const dirAsReceiptRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      receiptsDir,
      '--json',
    ])
    expect(dirAsReceiptRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(dirAsReceiptRes.stdout).error?.code).toBe('INVALID_CRITIQUE_RECEIPT')

    const badJsonPath = join(receiptsDir, 'bad-json.json')
    writeFileSync(badJsonPath, '{not valid json', 'utf8')
    const badJsonRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      badJsonPath,
      '--json',
    ])
    expect(badJsonRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badJsonRes.stdout).error?.code).toBe('INVALID_CRITIQUE_RECEIPT')

    const arrayJsonPath = join(receiptsDir, 'array-json.json')
    writeFileSync(arrayJsonPath, '[]', 'utf8')
    const arrayJsonRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      arrayJsonPath,
      '--json',
    ])
    expect(arrayJsonRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(arrayJsonRes.stdout).error?.code).toBe('INVALID_CRITIQUE_RECEIPT')

    const missingFileRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      join(receiptsDir, 'does-not-exist.json'),
      '--json',
    ])
    expect(missingFileRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingFileRes.stdout).error?.code).toBe('INVALID_CRITIQUE_RECEIPT')

    const captureOnlyComboRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'capture-only',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      validReceiptPath,
      '--json',
    ])
    expect(captureOnlyComboRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(captureOnlyComboRes.stdout).error?.code).toBe('INVALID_WALKTHROUGH_FLAGS')

    // 4b. Failing deterministic bundle + passing blind critique receipt MUST still return GATE_FAILED (WALKTHROUGH_REEVAL_FAILED)
    const failingBundleDir = makeTempDir('aisaas-cli-blind-fail-bundle-')
    const failingSealed = writeWalkthroughEvidenceBundle({
      bundleDir: failingBundleDir,
      bundleId: 'bundle-blind-fail-001',
      projectId: 'blind-fail-demo',
      env: 'sandbox',
      targetUrl: 'https://blind-fail.example.com/?utm_source=qa',
      pages: [
        {
          path: '/',
          role: 'public',
          url: 'https://blind-fail.example.com/?utm_source=qa',
          status: 200,
          cls_score: 0.3,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          screenshots: [{ viewport: 'desktop', state: 'landing', file_path: desktopShot }],
        },
      ],
    })
    const failingBundleReceiptPath = join(receiptsDir, 'passing-for-failing-bundle.json')
    writeFileSync(
      failingBundleReceiptPath,
      JSON.stringify(
        {
          bundle_id: failingSealed.manifest.bundle_id,
          reviewer_agent_id: 'independent-critic-agent',
          dimensions: REQUIRED_BLIND_CRITIQUE_DIMENSIONS.map((dimId) => ({
            dimension_id: dimId,
            score: 5,
            artifact_ref: failingSealed.manifest.artifacts[0]!.rel_path,
            observed_evidence: `Verified visual craft on ${dimId} with crisp spacing and typography.`,
          })),
        },
        null,
        2,
      ),
      'utf8',
    )
    const failBundleWithPassCritiqueRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      failingBundleDir,
      '--critique-receipt',
      failingBundleReceiptPath,
      '--author-agent-id',
      'generator-agent-001',
      '--json',
    ])
    expect(failBundleWithPassCritiqueRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const failBundleEnv = JSON.parse(failBundleWithPassCritiqueRes.stdout) as {
      error?: { code: string }
      data: {
        blind_critique: { passed: boolean }
        pass_summary: { business_passed: boolean }
      }
    }
    expect(failBundleEnv.error?.code).toBe('WALKTHROUGH_REEVAL_FAILED')
    expect(failBundleEnv.data.blind_critique.passed).toBe(true)
    expect(failBundleEnv.data.pass_summary.business_passed).toBe(false)

    // 5. Tampered screenshot bundle + valid receipt -> still inconclusive (BUNDLE_INTEGRITY_UNVERIFIED), never bypassed!
    writeFileSync(join(bundleDir, desktopRelPath), Buffer.from('tampered-png-bytes'))
    const tamperedWithReceiptRes = await runCli([
      'project',
      'qa',
      'walkthrough',
      '--mode',
      'reeval',
      '--bundle-dir',
      bundleDir,
      '--critique-receipt',
      validReceiptPath,
      '--author-agent-id',
      'generator-agent-001',
      '--json',
    ])
    expect(tamperedWithReceiptRes.exitCode).toBe(EXIT_CODES.OK)
    const tamperedEnv = JSON.parse(tamperedWithReceiptRes.stdout) as {
      verdict: string
      can_proceed: boolean
      notices: string[]
      data: {
        blind_critique?: unknown
        decision_scope: { human_visual_review_required: boolean; blind_critique_verified?: boolean }
        bundle_evaluation: { integrity_verified: boolean; reason_code: string }
        pass_summary: { business_verdict: string; business_passed: boolean }
      }
    }
    expect(tamperedEnv.verdict).toBe('inconclusive')
    expect(tamperedEnv.can_proceed).toBe(false)
    expect(tamperedEnv.data.bundle_evaluation.integrity_verified).toBe(false)
    expect(tamperedEnv.data.bundle_evaluation.reason_code).toBe('BUNDLE_INTEGRITY_UNVERIFIED')
    expect(tamperedEnv.data.blind_critique).toBeUndefined()
    expect(tamperedEnv.data.decision_scope.human_visual_review_required).toBe(true)
    expect(tamperedEnv.data.decision_scope.blind_critique_verified).toBeUndefined()
    expect(tamperedEnv.data.pass_summary.business_verdict).toBe('unverified')
    expect(tamperedEnv.data.pass_summary.business_passed).toBe(false)
    expect(tamperedEnv.notices.join(' ')).toContain('Blind critique receipt was not accepted')
  })

  it('validates --critique-receipt in --mode full when --bundle-dir seals a bundle and gates failed critique as WALKTHROUGH_FAILED', async () => {
    const appDir = makeTempDir('aisaas-full-blind-app-')
    const bundleDir = makeTempDir('aisaas-full-blind-bundle-')
    const receiptsDir = makeTempDir('aisaas-full-blind-receipt-')
    await runCli(['project', 'init', 'Full Blind Demo', '--template', 'tool-first', '--dir', appDir, '--json'], {
      cwd: appDir,
    })

    const mockPwPath = join(appDir, 'mock-pw-full-blind.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      return {
        async newContext() {
          return {
            async route() {},
            async newPage() {
              return {
                on() {},
                async addInitScript() {},
                async setViewportSize() {},
                async goto() { return { status: () => 200 }; },
                async waitForLoadState() {},
                async evaluate(fn) {
                  const src = fn.toString();
                  if (src.includes('__AISAAS_CLS__')) return { score: 0.01, sources: [] };
                  return { overflow: false, cspViolations: [], hiddenOverrides: [] };
                },
                async screenshot(o) { fs.writeFileSync(o.path, Buffer.from(${JSON.stringify(TINY_PNG.toString('base64'))}, 'base64')); },
                async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head><body>ok</body></html>'; },
                request: { async get() { return { status: () => 200 }; } },
              };
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )

    const srv = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname === '/api/tool/analyze') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        return
      }
      if (u.pathname === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nDisallow: /\n')
        return
      }
      if (u.pathname === '/llms.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('# Demo\n')
        return
      }
      if (u.pathname === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end('<?xml version="1.0"?><urlset></urlset>')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<!doctype html><html lang="en"><head><title>Full Blind Demo</title><meta name="robots" content="noindex, nofollow" /><link rel="canonical" href="http://127.0.0.1/" /><link rel="icon" href="/favicon.svg" /></head><body><h1>Full Blind Demo</h1><p>${'word '.repeat(75)}</p></body></html>`,
      )
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const srvUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`

    const staleReceiptPath = join(receiptsDir, 'stale-receipt.json')
    writeFileSync(
      staleReceiptPath,
      JSON.stringify({
        bundle_id: 'stale-bundle-from-earlier-run',
        reviewer_agent_id: 'independent-critic-agent',
        dimensions: [],
      }),
      'utf8',
    )

    const prevPw = process.env.AISAAS_PLAYWRIGHT_PATH
    try {
      process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath
      const fullRes = await runCli([
        'project',
        'qa',
        'walkthrough',
        '--dir',
        appDir,
        '--env',
        'sandbox',
        '--url',
        srvUrl,
        '--browser',
        '--skip-zero-js',
        '--bundle-dir',
        bundleDir,
        '--critique-receipt',
        staleReceiptPath,
        '--author-agent-id',
        'generator-agent-001',
        '--json',
      ])
      expect(fullRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const fullEnv = JSON.parse(fullRes.stdout) as {
        ok: boolean
        error?: { code: string }
        data: {
          blind_critique: { passed: boolean; reason_code: string }
          findings: Array<{ code: string; severity: string }>
          journeys: Array<{ id: string; status: string }>
          pass_summary: { business_passed: boolean }
        }
      }
      expect(fullEnv.ok).toBe(false)
      expect(fullEnv.error?.code).toBe('WALKTHROUGH_FAILED')
      expect(fullEnv.data.blind_critique.passed).toBe(false)
      expect(fullEnv.data.blind_critique.reason_code).toBe('BUNDLE_ID_MISMATCH')
      expect(fullEnv.data.journeys).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'blind-critique', status: 'failed' })]),
      )
      expect(fullEnv.data.findings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'BUNDLE_ID_MISMATCH', severity: 'P1' })]),
      )
      expect(fullEnv.data.pass_summary.business_passed).toBe(false)
    } finally {
      if (prevPw === undefined) delete process.env.AISAAS_PLAYWRIGHT_PATH
      else process.env.AISAAS_PLAYWRIGHT_PATH = prevPw
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })
})
