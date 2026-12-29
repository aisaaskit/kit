import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { auditSdkMainPathWiring } from '../services/project/index.js'
import {
  addCreditsCapability,
  capabilityReport,
  wireCreditsIntoCommerceSource,
  wireCreditsRouteIntoServerIndex,
} from '../services/project/capabilities/index.js'
import {
  auditPricingLadderMonotonicity,
  auditPricingLadderMonotonicityFromSources,
} from '../services/project/credits-governance.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function assertValidTypeScriptSyntax(source: string, fileName = 'test.ts'): string {
  const out = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  })
  const syntaxErrors = (out.diagnostics ?? []).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  )
  expect(syntaxErrors, `TypeScript syntax diagnostics for ${fileName}`).toEqual([])
  return out.outputText
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.4.4 Credits Auto-Wiring, HMAC Audit, Shared Pricing & Minimal SPA Guard Hardening', () => {
  describe('1. [P0-1] Safe credits route prerequisites & minimal /spa-shell.html 404 guard', () => {
    it('project init --template tool-first --minimal --with credits leaves server/index.ts cleanly compilable and reports state: declared', async () => {
      const root = makeTempDir('aisaas-v044-minimal-credits-')
      const appDir = join(root, 'min-credit')

      const res = await runCli(
        [
          'project',
          'init',
          'Min Credit',
          '--template',
          'tool-first',
          '--minimal',
          '--with',
          'credits',
          '--dir',
          appDir,
          '--json',
        ],
        { cwd: root },
      )
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const indexSrc = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      expect(existsSync(join(appDir, 'server', 'commerce.ts'))).toBe(false)
      expect(indexSrc).not.toContain('./commerce')
      expect(indexSrc).not.toContain("app.get('/api/credits'")
      expect(indexSrc).not.toContain("enabled('credits')")
      assertValidTypeScriptSyntax(indexSrc, 'server/index.ts')

      const cap = capabilityReport(appDir, 'credits')
      expect(cap.state).toBe('declared')
      expect(cap.missing.some((m) => m.includes('/api/credits'))).toBe(true)
    })

    it('project add credits on game-portal and custom apps missing server/commerce.ts or enabled() leaves server/index.ts untouched with explicit notice', async () => {
      // (a) game-portal template lacks server/commerce.ts and enabled()
      const gpRoot = makeTempDir('aisaas-v044-gp-credits-')
      const gpDir = join(gpRoot, 'portal')
      const gpInit = await runCli(
        ['project', 'init', 'Arcade Portal', '--template', 'game-portal', '--dir', gpDir, '--json'],
        { cwd: gpRoot },
      )
      expect(gpInit.exitCode).toBe(EXIT_CODES.OK)

      const gpIndexBefore = readFileSync(join(gpDir, 'server', 'index.ts'), 'utf8')
      const gpAdd = addCreditsCapability(gpDir)
      expect(readFileSync(join(gpDir, 'server', 'index.ts'), 'utf8')).toBe(gpIndexBefore)
      expect(gpAdd.files_written).not.toContain('server/index.ts')
      expect(gpAdd.state).toBe('declared')
      expect(gpAdd.missing.some((m) => m.includes('/api/credits'))).toBe(true)
      expect(gpAdd.notices.some((n) => /skipped auto-wiring GET \/api\/credits/i.test(n))).toBe(true)
      expect(gpAdd.next_steps.join('\n')).toContain('createCommerce(')
      expect(gpAdd.next_steps.join('\n')).not.toContain('registerCommerce(app, { hooks })')

      // (b) Custom app where server/commerce.ts only has commented-out exports & server/index.ts lacks enabled
      const customDir = makeTempDir('aisaas-v044-custom-credits-')
      mkdirSync(join(customDir, 'server'), { recursive: true })
      writeFileSync(
        join(customDir, 'aisaas.config.ts'),
        `export const aisaasConfig = { projectId: 'custom', capabilities: ['analytics'] } as const\n`,
        'utf8',
      )
      writeFileSync(
        join(customDir, 'server', 'commerce.ts'),
        `// export const getSession = () => null\n// export function resolvePlanPriceId() { return null }\nexport const custom = true\n`,
        'utf8',
      )
      const customIndexBefore = `import { Hono } from 'hono'\n// const enabled = () => true\nexport const app = new Hono()\nexport default app\n`
      writeFileSync(join(customDir, 'server', 'index.ts'), customIndexBefore, 'utf8')

      const customAdd = addCreditsCapability(customDir)
      expect(readFileSync(join(customDir, 'server', 'index.ts'), 'utf8')).toBe(customIndexBefore)
      expect(customAdd.state).toBe('declared')
      expect(
        customAdd.notices.some(
          (n) => n.includes('getSession') && n.includes('resolvePlanPriceId') && n.includes('enabled'),
        ),
      ).toBe(true)
      expect(capabilityReport(customDir, 'credits').state).toBe('declared')
    })

    it('minimalServerIndex blocks direct /spa-shell.html requests with HTTP 404 and noindex header even when ASSETS serves it', async () => {
      const root = makeTempDir('aisaas-v044-minimal-spa-shell-')
      const appDir = join(root, 'min-spa')
      const initRes = await runCli(
        [
          'project',
          'init',
          'Min Spa',
          '--template',
          'tool-first',
          '--minimal',
          '--dir',
          appDir,
          '--json',
        ],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const indexSrc = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      const compiledJs = assertValidTypeScriptSyntax(indexSrc, 'server/index.ts')

      // Execute compiled minimalServerIndex against a minimal Hono stub + mock ASSETS returning 200 for /spa-shell.html
      let catchAllHandler: ((c: unknown) => Promise<Response>) | null = null
      class MockHono {
        use() {}
        get() {}
        all(path: string, handler: (c: unknown) => Promise<Response>) {
          if (path === '*') catchAllHandler = handler
        }
      }
      const mockRequire = (id: string) => {
        if (id === 'hono') return { Hono: MockHono }
        if (id === '@aisaaskit/kit/seo') {
          return {
            buildFaqPageJsonLd: () => ({}),
            buildWebApplicationJsonLd: () => ({}),
            createUtf8StaticTextMiddleware: () => async () => {},
          }
        }
        if (id.includes('landing')) {
          return { FAQ_ITEMS: [], LANDING_META: { description: 'Demo' } }
        }
        throw new Error(`Unexpected require: ${id}`)
      }
      const mod = { exports: {} }
      new Function('require', 'module', 'exports', compiledJs)(mockRequire, mod, mod.exports)

      expect(catchAllHandler).toBeTypeOf('function')

      let assetsCalled = false
      const makeCtx = (url: string) => ({
        req: { url, method: 'GET', raw: new Request(url) },
        env: {
          ENVIRONMENT: 'production',
          ASSETS: {
            async fetch() {
              assetsCalled = true
              return new Response('<!doctype html><html><body></body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html' },
              })
            },
          },
        },
        text: (body: string, status = 200, headers?: Record<string, string>) =>
          new Response(body, { status, headers }),
      })

      const spaRes = await catchAllHandler!(makeCtx('https://example.com/spa-shell.html'))
      expect(spaRes.status).toBe(404)
      expect(spaRes.headers.get('x-robots-tag')).toContain('noindex')
      expect(assetsCalled).toBe(false)

      const spaSlashRes = await catchAllHandler!(makeCtx('https://example.com/spa-shell.html/'))
      expect(spaSlashRes.status).toBe(404)
      expect(assetsCalled).toBe(false)

      const homeRes = await catchAllHandler!(makeCtx('https://example.com/'))
      expect(homeRes.status).toBe(200)
      expect(assetsCalled).toBe(true)
    })
  })

  describe('2. [P1-2] Robust credits auto-wiring, Cache-Control: no-store & active_grants projection', () => {
    it('wires untyped COMMERCE_PLANS without trailing commas, bounded pro_monthly credits, commented-out TODOs, semicolon registerCommerce, and custom hooks safely', () => {
      // (a) Untyped COMMERCE_PLANS, no trailing comma on amountCents or last plan, next plan already has credits:, plus commented-out credits_pack & hooks
      const untypedCommerce = `import { createCommerce } from '@aisaaskit/kit/commerce'
import { enabled } from './workspace'

// id: 'credits_pack'
export const COMMERCE_PLANS = [
  {
    id: 'pro_monthly',
    mode: 'subscription',
    amountCents: 1900
  },
  {
    id: 'starter_pack',
    mode: 'one_time',
    amountCents: 900,
    credits: 300
  }
]

export const commerce = createCommerce({
  plans: COMMERCE_PLANS,
  // hooks: oldHooks,
  billingEnabled: () => enabled('billing')
})
`
      const wiredCommerce = wireCreditsIntoCommerceSource(untypedCommerce)
      expect(wiredCommerce.changed).toBe(true)
      expect(wiredCommerce.commerceHooksWired).toBe(true)
      expect(wiredCommerce.creditsPackPresent).toBe(true)
      expect(wiredCommerce.notices).toEqual([])
      assertValidTypeScriptSyntax(wiredCommerce.next, 'server/commerce.ts')

      // pro_monthly got credits: 2000 despite starter_pack having credits: 300 and amountCents lacking trailing comma
      expect(wiredCommerce.next).toMatch(
        /id:\s*'pro_monthly'[\s\S]*?amountCents:\s*1900,\s*\n\s*credits:\s*2000,/,
      )
      // credits_pack appended after inserting missing comma after previous element's '}'
      expect(wiredCommerce.next).toContain("id: 'credits_pack'")
      expect(wiredCommerce.next).toContain('hooks: createProjectCreditsHooks()')
      expect(wiredCommerce.next).toContain("import { createProjectCreditsHooks } from './credits'")

      // Idempotent second pass
      const secondPass = wireCreditsIntoCommerceSource(wiredCommerce.next)
      expect(secondPass.changed).toBe(false)
      expect(secondPass.commerceHooksWired).toBe(true)
      expect(secondPass.creditsPackPresent).toBe(true)

      // (b) Existing custom hooks beyond 1200-char createCommerce prefix: NO duplicate hooks:, commerceHooksWired=false, explicit notice
      const longAnalyticsPadding = `  // padding\n  metadata: {\n${Array.from(
        { length: 40 },
        (_, i) => `    field_${i}: 'value_${i}_padding_text_for_long_config_block',`,
      ).join('\n')}\n  },`
      const customHooksCommerce = `import { createCommerce } from '@aisaaskit/kit/commerce'
import { myCustomHooks } from './custom-hooks'

export const COMMERCE_PLANS = [
  {
    id: 'pro_monthly',
    mode: 'subscription',
    amountCents: 1900,
    credits: 2000,
  },
]

export const commerce = createCommerce({
  plans: COMMERCE_PLANS,
${longAnalyticsPadding}
  hooks: myCustomHooks,
})
`
      const customHooksRes = wireCreditsIntoCommerceSource(customHooksCommerce)
      assertValidTypeScriptSyntax(customHooksRes.next, 'server/commerce.ts')
      expect(customHooksRes.commerceHooksWired).toBe(false)
      expect(customHooksRes.creditsPackPresent).toBe(true)
      expect(customHooksRes.next.match(/\bhooks\s*:/g)?.length).toBe(1)
      expect(customHooksRes.next).not.toContain('hooks: createProjectCreditsHooks()')
      expect(customHooksRes.next).not.toContain("import { createProjectCreditsHooks } from './credits'")
      expect(customHooksRes.notices.some((n) => n.includes('already defines custom `hooks`'))).toBe(
        true,
      )
    })

    it('ignores // TODO: /api/credits comments, matches registerCommerce(app); with semicolon, and falls back before app.get("*", ...)', () => {
      // (a) Comment mentioning /api/credits + registerCommerce(app); with semicolon
      const indexWithCommentAndSemi = `import { Hono } from 'hono';
import { registerCommerce } from './commerce';
import { enabled } from './workspace';

// TODO: /api/credits balance endpoint
export const app = new Hono();
registerCommerce(app);
app.get('*', (c) => c.text('spa'));
export default app;
`
      const wiredSemi = wireCreditsRouteIntoServerIndex(indexWithCommentAndSemi)
      expect(wiredSemi.changed).toBe(true)
      assertValidTypeScriptSyntax(wiredSemi.next, 'server/index.ts')
      expect(wiredSemi.next).toContain("app.get('/api/credits'")
      expect(wiredSemi.next).toContain('getSession')
      expect(wiredSemi.next).toContain('resolvePlanPriceId')
      expect(wiredSemi.next).toContain("import { getAccountCreditSummary } from './credits'")
      expect(wiredSemi.next.indexOf("app.get('/api/credits'")).toBeGreaterThan(
        wiredSemi.next.indexOf('registerCommerce(app);'),
      )
      expect(wiredSemi.next.indexOf("app.get('/api/credits'")).toBeLessThan(
        wiredSemi.next.indexOf("app.get('*'"),
      )

      // (b) No registerCommerce(app), only app.get('*', ...) catch-all -> mounts BEFORE app.get('*')
      const indexWithGetCatchAll = `import { Hono } from 'hono'
import { enabled } from './workspace'

export const app = new Hono()
app.get('*', (c) => c.text('fallback'))
export default app
`
      const wiredCatchAll = wireCreditsRouteIntoServerIndex(indexWithGetCatchAll)
      expect(wiredCatchAll.changed).toBe(true)
      assertValidTypeScriptSyntax(wiredCatchAll.next, 'server/index.ts')
      expect(wiredCatchAll.next.indexOf("app.get('/api/credits'")).toBeLessThan(
        wiredCatchAll.next.indexOf("app.get('*'"),
      )
    })

    it('generated GET /api/credits sets Cache-Control: no-store on both 401 and 200 and projects clean snake_case active_grants without internal leaks', async () => {
      const baseIndex = `import { Hono } from 'hono'
import { registerCommerce } from './commerce'
import { enabled } from './workspace'

export const app = new Hono()
registerCommerce(app)
export default app
`
      const wired = wireCreditsRouteIntoServerIndex(baseIndex)
      expect(wired.changed).toBe(true)
      const compiledJs = assertValidTypeScriptSyntax(wired.next, 'server/index.ts')

      expect(wired.next).toContain("c.header('Cache-Control', 'no-store')")
      expect(wired.next).not.toContain('active_grants: summary.balance.activeGrants,')

      // Runtime-execute the generated GET /api/credits route
      let creditsHandler: ((c: unknown) => Promise<Response>) | null = null
      class MockHono {
        get(path: string, handler: (c: unknown) => Promise<Response>) {
          if (path === '/api/credits') creditsHandler = handler
        }
      }

      let mockSessionUser: { account: string } | null = null
      const mockRequire = (id: string) => {
        if (id === 'hono') return { Hono: MockHono }
        if (id === './workspace') return { enabled: () => true }
        if (id === './commerce') {
          return {
            registerCommerce: () => {},
            getSession: async () => mockSessionUser,
            resolvePlanPriceId: () => ({ priceId: 'pri_pack_123' }),
          }
        }
        if (id === './credits') {
          return {
            getAccountCreditSummary: async () => ({
              accountId: 'acct_secret_internal',
              available: 1200,
              reserved: 100,
              totalRemaining: 1300,
              nextExpiresAtMs: 1800000000000,
              activeGrantsCount: 2,
              balance: {
                accountId: 'acct_secret_internal',
                available: 1200,
                reserved: 100,
                totalRemaining: 1300,
                nextExpiresAtMs: 1800000000000,
                activeGrants: [
                  {
                    grantId: 'gr_sub_1',
                    accountId: 'acct_secret_internal',
                    source: 'subscription',
                    planId: 'pro_monthly',
                    sourceRef: 'txn_private_sub_999',
                    initialAmount: 2000,
                    remainingAmount: 300,
                    reservedAmount: 100,
                    rolloverCap: 500,
                    expiresAtMs: 1800000000000,
                    revokedAtMs: null,
                    metadata: { internalSecret: 'do-not-leak' },
                    createdAtMs: 1700000000000,
                  },
                  {
                    grantId: 'gr_topup_1',
                    accountId: 'acct_secret_internal',
                    source: 'topup',
                    planId: 'credits_pack',
                    sourceRef: 'txn_private_topup_888',
                    initialAmount: 1000,
                    remainingAmount: 1000,
                    reservedAmount: 0,
                    rolloverCap: null,
                    expiresAtMs: null,
                    revokedAtMs: null,
                    metadata: { stripeOrPaddlePayload: 'secret' },
                    createdAtMs: 1700000001000,
                  },
                ],
              },
            }),
          }
        }
        throw new Error(`Unexpected require: ${id}`)
      }

      const mod = { exports: {} }
      new Function('require', 'module', 'exports', compiledJs)(mockRequire, mod, mod.exports)
      expect(creditsHandler).toBeTypeOf('function')

      const makeCtx = () => {
        const resHeaders = new Headers()
        return {
          env: { DB: {}, ENVIRONMENT: 'production' },
          header: (k: string, v: string) => resHeaders.set(k, v),
          json: (body: unknown, status = 200) => {
            resHeaders.set('content-type', 'application/json')
            return new Response(JSON.stringify(body), { status, headers: resHeaders })
          },
        }
      }

      // 401 unauthenticated response carries Cache-Control: no-store
      mockSessionUser = null
      const unauthRes = await creditsHandler!(makeCtx())
      expect(unauthRes.status).toBe(401)
      expect(unauthRes.headers.get('cache-control')).toBe('no-store')

      // 200 authenticated response carries Cache-Control: no-store & projected snake_case active_grants
      mockSessionUser = { account: 'acct_secret_internal' }
      const okRes = await creditsHandler!(makeCtx())
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('cache-control')).toBe('no-store')
      const payload = (await okRes.json()) as {
        ok: boolean
        available: number
        reserved: number
        topup_configured: boolean
        active_grants: Array<Record<string, unknown>>
      }
      expect(payload.ok).toBe(true)
      expect(payload.available).toBe(1200)
      expect(payload.reserved).toBe(100)
      expect(payload.topup_configured).toBe(true)
      expect(payload.active_grants).toEqual([
        {
          grant_id: 'gr_sub_1',
          source: 'subscription',
          plan_id: 'pro_monthly',
          remaining: 300,
          reserved: 100,
          available: 200,
          expires_at_ms: 1800000000000,
          rollover_cap: 500,
        },
        {
          grant_id: 'gr_topup_1',
          source: 'topup',
          plan_id: 'credits_pack',
          remaining: 1000,
          reserved: 0,
          available: 1000,
          expires_at_ms: null,
          rollover_cap: null,
        },
      ])
      const rawJson = JSON.stringify(payload)
      expect(rawJson).not.toContain('acct_secret_internal')
      expect(rawJson).not.toContain('txn_private_sub_999')
      expect(rawJson).not.toContain('sourceRef')
      expect(rawJson).not.toContain('metadata')
      expect(rawJson).not.toContain('do-not-leak')
    })

    it('addCreditsCapability emits honest next_steps without stale registerCommerce(app, { hooks }) when custom hooks exist', () => {
      const dir = makeTempDir('aisaas-v044-custom-hooks-app-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export const aisaasConfig = { projectId: 'hookapp', capabilities: ['billing'] } as const\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { createCommerce } from '@aisaaskit/kit/commerce'
export const COMMERCE_PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 1900 }
]
export const commerce = createCommerce({
  plans: COMMERCE_PLANS,
  hooks: { onAccountCreated: async () => {} },
})
export const getSession = commerce.getSession
export const resolvePlanPriceId = commerce.resolvePlanPriceId
export const registerCommerce = (app: unknown) => app
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { Hono } from 'hono'
import { registerCommerce } from './commerce'
const enabled = () => true
export const app = new Hono()
registerCommerce(app)
export default app
`,
        'utf8',
      )

      const res = addCreditsCapability(dir)
      expect(res.notices.some((n) => n.includes('already defines custom `hooks`'))).toBe(true)
      expect(res.next_steps.join('\n')).toContain('createCommerce(')
      expect(res.next_steps.join('\n')).not.toContain('registerCommerce(app, { hooks })')
    })
  })

  describe('3. [P1-4] hand_written_paddle_hmac catches Paddle & billing webhooks even when server/commerce.ts uses kit/commerce', () => {
    function makeSdkProject(prefix: string): string {
      const dir = makeTempDir(prefix)
      mkdirSync(join(dir, 'server', 'actions'), { recursive: true })
      mkdirSync(join(dir, 'server', 'utils'), { recursive: true })
      const recCore = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
      const recKit = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'hmac-hardening-demo',
          dependencies: { '@aisaaskit/core': `^${recCore}`, '@aisaaskit/kit': `^${recKit}` },
        }),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { createCommerce } from '@aisaaskit/kit/commerce'\nexport const commerce = createCommerce({ plans: [] })\n`,
        'utf8',
      )
      return dir
    }

    it('catches hand-written Paddle ts=/h1= HMAC in server/paddleWebhook.ts and /api/webhook even when commerceUsesKit is true', () => {
      const dir = makeSdkProject('aisaas-v044-hmac-catch-')

      // 1. Explicit Paddle ts=/h1= in camelCase server/paddleWebhook.ts
      writeFileSync(
        join(dir, 'server', 'paddleWebhook.ts'),
        `export async function verifyPaddle(sig: string, body: string, key: CryptoKey) {
  const parts = Object.fromEntries(sig.split(';').map((p) => p.split('=')))
  const raw = 'ts=' + parts.ts + ';h1=' + parts.h1
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), new TextEncoder().encode(raw + body))
}\n`,
        'utf8',
      )

      // 2. Explicit paddle-signature + HMAC in a custom /api/webhook route file
      writeFileSync(
        join(dir, 'server', 'customRoute.ts'),
        `export function mount(app: any) {
  app.post('/api/webhook', async (c: any) => {
    const sig = c.req.header('paddle-signature')
    return crypto.subtle.verify('HMAC', {} as CryptoKey, new Uint8Array(), new TextEncoder().encode(sig))
  })
}\n`,
        'utf8',
      )

      // 3. Generic HMAC in camelCase billing filenames (server/billingWebhook.ts & server/verifyPaddle.ts)
      writeFileSync(
        join(dir, 'server', 'billingWebhook.ts'),
        `export async function verify(key: CryptoKey, data: BufferSource) {
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), data)
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'verifyPaddle.ts'),
        `export async function verify(key: CryptoKey, data: BufferSource) {
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), data)
}\n`,
        'utf8',
      )

      // 4. Unrelated non-billing HMAC utility + developer webhook-testing action remain allowed
      writeFileSync(
        join(dir, 'server', 'utils', 'sessionToken.ts'),
        `export async function verifyToken(key: CryptoKey, token: string) {
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), new TextEncoder().encode(token))
}\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'actions', 'verifyWebhookSignature.ts'),
        `export async function verifyWebhookSignature(key: CryptoKey, payload: string) {
  return crypto.subtle.verify('HMAC', key, new Uint8Array(), new TextEncoder().encode(payload))
}\n`,
        'utf8',
      )

      const audit = auditSdkMainPathWiring(dir)
      const hmacFiles = audit.hand_written_duplicates
        .filter((d) => d.kind === 'hand_written_paddle_hmac')
        .map((d) => d.file)
        .sort()

      expect(hmacFiles).toEqual([
        'server/billingWebhook.ts',
        'server/customRoute.ts',
        'server/paddleWebhook.ts',
        'server/verifyPaddle.ts',
      ])
    })

    it('catches explicit Paddle ts=/h1= even inside an innocuously named server utility when commerceUsesKit is true', () => {
      const dir = makeSdkProject('aisaas-v044-hmac-innocuous-')
      writeFileSync(
        join(dir, 'server', 'utils', 'sigHelper.ts'),
        `export function parseHeader(header: string) {
  const hasTs = header.includes('ts=')
  const hasH1 = header.includes('h1=')
  return hasTs && hasH1
}\n`,
        'utf8',
      )

      const audit = auditSdkMainPathWiring(dir)
      const hmacFiles = audit.hand_written_duplicates
        .filter((d) => d.kind === 'hand_written_paddle_hmac')
        .map((d) => d.file)

      expect(hmacFiles).toEqual(['server/utils/sigHelper.ts'])
    })
  })

  describe('4. [P2-1] credits-governance resolves outer camelCase keys, dotted credits, and prioritizes shared/ over server/', () => {
    it('resolves PRICING_PLANS.proMonthly.amountCents and PRICING_PLANS.proMonthly.credits on disk and prioritizes shared/ over shadowing server/ stubs', () => {
      const dir = makeTempDir('aisaas-v044-pricing-meta-')
      mkdirSync(join(dir, 'shared'), { recursive: true })
      mkdirSync(join(dir, 'server'), { recursive: true })

      // Shared source of truth uses camelCase outer keys proMonthly & creditsPack
      writeFileSync(
        join(dir, 'shared', 'pricing.ts'),
        `export const PRICING_PLANS = {
  proMonthly: {
    id: 'pro_monthly',
    amountCents: 1900,
    credits: 2000,
  },
  creditsPack: {
    id: 'credits_pack',
    amountCents: 1500,
    credits: 1000,
  },
} as const
`,
        'utf8',
      )

      // Decoy/local stub in server/ with same id/outer key and inverted pricing MUST NOT shadow shared/pricing.ts
      writeFileSync(
        join(dir, 'server', 'catalogStub.ts'),
        `export const DISPLAY_PREVIEW = {
  proMonthly: {
    id: 'pro_monthly',
    amountCents: 9900,
    credits: 100,
  },
}
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { PRICING_PLANS } from '../shared/pricing'
export const COMMERCE_PLANS = [
  {
    id: PRICING_PLANS.proMonthly.id,
    mode: 'subscription',
    amountCents: PRICING_PLANS.proMonthly.amountCents,
    credits: PRICING_PLANS.proMonthly.credits,
  },
  {
    id: PRICING_PLANS.creditsPack.id,
    mode: 'one_time',
    grantsPro: false,
    amountCents: PRICING_PLANS.creditsPack.amountCents,
    credits: PRICING_PLANS.creditsPack.credits,
  },
]
`,
        'utf8',
      )

      const audit = auditPricingLadderMonotonicity(dir)
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(true)
      expect(audit.inversions).toEqual([])
      expect(audit.subscriptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'pro_monthly', amountCents: 1900, credits: 2000 }),
        ]),
      )
      expect(audit.topups).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'credits_pack', amountCents: 1500, credits: 1000 }),
        ]),
      )
    })

    it('detects inversion via dotted credits from shared/ even when server/ files are passed before shared/ to auditPricingLadderMonotonicityFromSources', () => {
      const serverStub = {
        relPath: 'server/aaa-stub.ts',
        stripped: `export const MOCK = { proMonthly: { id: 'pro_monthly', amountCents: 100, credits: 99999 } }`,
      }
      const serverCommerce = {
        relPath: 'server/commerce.ts',
        stripped: `export const COMMERCE_PLANS = [
  {
    id: PRICING_PLANS.proMonthly.id,
    mode: 'subscription',
    amountCents: PRICING_PLANS.proMonthly.amountCents,
    credits: PRICING_PLANS.proMonthly.credits,
  },
  {
    id: PRICING_PLANS.creditsPack.id,
    mode: 'one_time',
    grantsPro: false,
    amountCents: PRICING_PLANS.creditsPack.amountCents,
    credits: PRICING_PLANS.creditsPack.credits,
  },
]`,
      }
      const sharedPricing = {
        relPath: 'shared/pricing.ts',
        stripped: `export const PRICING_PLANS = {
  proMonthly: { id: 'pro_monthly', amountCents: 1900, credits: 200 },
  creditsPack: { id: 'credits_pack', amountCents: 1500, credits: 500 },
}`,
      }

      // Pass server files BEFORE shared/pricing.ts to verify shared/ still takes precedence
      const audit = auditPricingLadderMonotonicityFromSources([
        serverStub,
        serverCommerce,
        sharedPricing,
      ])
      expect(audit.applicable).toBe(true)
      expect(audit.passed).toBe(false)
      expect(audit.inversions).toHaveLength(1)
      expect(audit.inversions[0]).toMatchObject({
        subscriptionId: 'pro_monthly',
        subscriptionAmountCents: 1900,
        subscriptionCredits: 200,
        topupId: 'credits_pack',
        topupAmountCents: 1500,
        topupCredits: 500,
      })
    })
  })
})
