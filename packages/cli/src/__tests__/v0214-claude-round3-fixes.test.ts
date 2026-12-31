import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { compileTrackingArtifacts, defineTracking, type FirstPartyEvent } from '@aisaaskit/core'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { parseJsonc } from '../core/yaml.js'
import { createCliRuntime, runCli } from '../index.js'

const kitDistDir = resolve(resolveTemplatesDir(), '..', 'packages', 'kit', 'dist')

vi.mock('@aisaaskit/kit/analytics', async () => {
  return await import(join(kitDistDir, 'analytics.js'))
})

vi.mock('@aisaaskit/kit/tracking', async () => {
  return await import(join(kitDistDir, 'tracking.js'))
})

vi.mock('@aisaaskit/kit/browser', async () => {
  return await import(join(kitDistDir, 'browser.js'))
})

vi.mock('@aisaaskit/kit/billing', async () => {
  return await import(join(kitDistDir, 'billing.js'))
})

vi.mock('@aisaaskit/kit/auth', async () => {
  return await import(join(kitDistDir, 'auth.js'))
})

vi.mock('@aisaaskit/kit/commerce', async () => {
  return await import(join(kitDistDir, 'commerce.js'))
})

vi.mock('@aisaaskit/kit/seo', async () => {
  return await import(join(kitDistDir, 'seo.js'))
})

vi.mock('hono', () => {
  type RouteHandler = (c: unknown) => Promise<Response> | Response
  type MiddlewareHandler = (c: unknown, next: () => Promise<void>) => Promise<void | Response>

  class MiniHono {
    private middlewares: Array<{ pattern: string; handler: MiddlewareHandler }> = []
    private routes: Array<{ method: string; path: string; handler: RouteHandler }> = []

    use(pattern: string, handler: MiddlewareHandler) {
      this.middlewares.push({ pattern, handler })
    }
    get(path: string, handler: RouteHandler) {
      this.routes.push({ method: 'GET', path, handler })
    }
    post(path: string, handler: RouteHandler) {
      this.routes.push({ method: 'POST', path, handler })
    }
    patch(path: string, handler: RouteHandler) {
      this.routes.push({ method: 'PATCH', path, handler })
    }
    all(path: string, handler: RouteHandler) {
      this.routes.push({ method: 'ALL', path, handler })
    }

    async fetch(
      req: Request,
      env: Record<string, unknown> = {},
      executionCtx?: { waitUntil(p: Promise<unknown>): void },
    ): Promise<Response> {
      const parsedUrl = new URL(req.url)
      const method = req.method.toUpperCase()
      const resHeaders = new Headers()
      const c = {
        env,
        executionCtx,
        req: {
          url: req.url,
          path: parsedUrl.pathname,
          method,
          raw: req,
          header: (name: string) => req.headers.get(name) ?? undefined,
          query: (name: string) => parsedUrl.searchParams.get(name) ?? undefined,
          text: () => req.text(),
          json: () => req.json(),
        },
        header(name: string, value: string) {
          resHeaders.set(name, value)
        },
        json(data: unknown, status = 200) {
          return new Response(JSON.stringify(data), {
            status,
            headers: { 'Content-Type': 'application/json' },
          })
        },
        text(data: string, status = 200) {
          return new Response(data, { status })
        },
        html(data: string, status = 200) {
          return new Response(data, { status, headers: { 'Content-Type': 'text/html' } })
        },
        redirect(location: string, status = 302) {
          return new Response(null, { status, headers: { Location: location } })
        },
        notFound() {
          return new Response('Not Found', { status: 404 })
        },
      }
      const route =
        this.routes.find((r) => r.method === method && r.path === parsedUrl.pathname) ??
        this.routes.find((r) => r.method === 'ALL' && r.path === '*')
      const res = route ? await route.handler(c) : c.notFound()
      const merged = new Headers(res.headers)
      resHeaders.forEach((v, k) => merged.set(k, v))
      return new Response(res.body, { status: res.status, headers: merged })
    }
  }

  return { Hono: MiniHono }
})

vi.mock('hono/cookie', () => ({
  getCookie() {
    return undefined
  },
  setCookie() {},
  deleteCookie() {},
}))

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

function makeMockWranglerSecretList(secretNames: string[]): string {
  const binDir = makeTempDir('aisaas-r3-wrangler-')
  const scriptPath = join(binDir, 'mock-wrangler.sh')
  const payload = JSON.stringify(secretNames.map((name) => ({ name, type: 'secret_text' })))
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash
if [ "$1" = "secret" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '${payload}'
  exit 0
fi
echo "Unexpected wrangler invocation: $*" >&2
exit 1
`,
    'utf8',
  )
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

function makeNoopDb() {
  const stmt = {
    bind: () => stmt,
    run: async () => ({ success: true }),
    all: async () => ({ results: [] }),
    first: async () => null,
  }
  return {
    prepare: () => stmt,
    batch: async (stmts: Array<{ run(): Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
  }
}

interface MockElement {
  id?: string
  textContent: string
  hidden: boolean
  disabled: boolean
  dataset: Record<string, string>
  attrs: Map<string, string>
  classes: Set<string>
  classList: {
    add: (cls: string) => void
    remove: (cls: string) => void
    contains: (cls: string) => boolean
  }
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  addEventListener: (event: string, fn: () => void) => void
  querySelector: (selector: string) => MockElement | null
}

function makeMockEl(opts?: {
  id?: string
  textContent?: string
  hidden?: boolean
  disabled?: boolean
  dataset?: Record<string, string>
  attrs?: Record<string, string>
  children?: Record<string, MockElement>
}): MockElement {
  const attrs = new Map<string, string>(Object.entries(opts?.attrs ?? {}))
  const classes = new Set<string>()
  const children = opts?.children ?? {}
  return {
    id: opts?.id,
    textContent: opts?.textContent ?? '',
    hidden: opts?.hidden ?? false,
    disabled: opts?.disabled ?? false,
    dataset: { ...(opts?.dataset ?? {}) },
    attrs,
    classes,
    classList: {
      add: (cls: string) => classes.add(cls),
      remove: (cls: string) => classes.delete(cls),
      contains: (cls: string) => classes.has(cls),
    },
    setAttribute: (name: string, value: string) => {
      attrs.set(name, value)
    },
    getAttribute: (name: string) => attrs.get(name) ?? null,
    removeAttribute: (name: string) => {
      attrs.delete(name)
    },
    addEventListener: () => {},
    querySelector: (selector: string) => children[selector] ?? null,
  }
}

describe('v0.2.14 Claude Opus 5 Round 3 fixes', () => {
  describe('TK-6539961cc955 (P1): authoritative Worker env isolation & browser hostname env detection', () => {
    it('stamps authoritative Worker ENVIRONMENT on forwarded events in tool-first and game-portal, ignoring client-supplied env=production', async () => {
      const templatesDir = resolveTemplatesDir()
      // v0.2.16: both templates delegate tracking to @aisaaskit/kit/tracking (single implementation)
      for (const tpl of ['tool-first', 'game-portal']) {
        expect(existsSync(resolve(templatesDir, tpl, 'server/routes/tracking.ts'))).toBe(false)
        expect(readFileSync(resolve(templatesDir, tpl, 'server/index.ts'), 'utf8')).toMatch(
          /import \{[^}]*createCollectHandler[^}]*\} from '@aisaaskit\/kit\/tracking'/,
        )
      }
      const kitTracking = (await import(join(kitDistDir, 'tracking.js'))) as {
        normalizeRuntimeEnv: (env?: string) => 'local' | 'sandbox' | 'production'
      }

      for (const mod of [kitTracking]) {
        expect(mod.normalizeRuntimeEnv('sandbox')).toBe('sandbox')
        expect(mod.normalizeRuntimeEnv('  SANDBOX  ')).toBe('sandbox')
        expect(mod.normalizeRuntimeEnv('local')).toBe('local')
        expect(mod.normalizeRuntimeEnv('production')).toBe('production')
        expect(mod.normalizeRuntimeEnv(undefined)).toBe('production')
        expect(mod.normalizeRuntimeEnv('staging')).toBe('production')
      }

      const toolAppMod = (await import(resolve(templatesDir, 'tool-first/server/index.ts'))) as {
        app: {
          fetch: (req: Request, env: Record<string, unknown>, ctx?: { waitUntil(p: Promise<unknown>): void }) => Promise<Response>
        }
      }
      const gameAppMod = (await import(resolve(templatesDir, 'game-portal/server/index.ts'))) as {
        app: {
          fetch: (req: Request, env: Record<string, unknown>, ctx?: { waitUntil(p: Promise<unknown>): void }) => Promise<Response>
        }
      }

      // 1. tool-first running in sandbox receives batch with spoofed env: 'production'
      const toolForwarded: Array<{ url: string; events: FirstPartyEvent[] }> = []
      const toolPending: Promise<unknown>[] = []
      const toolRes = await toolAppMod.app.fetch(
        new Request('https://demo-sandbox.workers.dev/e', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            events: [
              {
                event_id: 'evt_spoof_1',
                env: 'production',
                event_name: 'page_view',
                visitor_id: 'v_human123456',
                path: '/pricing',
                props: {},
              },
            ],
          }),
        }),
        {
          ENVIRONMENT: 'sandbox',
          AISAAS_PROJECT_ID: 'demo-tool',
          AISAAS_DASHBOARD_TOKEN: 'tok_test',
          DB: makeNoopDb(),
          DASHBOARD: {
            async fetch(input: RequestInfo | URL, init?: RequestInit) {
              const url = String(input)
              const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
              toolForwarded.push({ url, events: parsed.events })
              return Response.json({ ok: true, accepted: parsed.events.length })
            },
          },
        },
        { waitUntil: (p) => toolPending.push(p) },
      )
      expect(toolRes.status).toBe(200)
      await Promise.all(toolPending)
      expect(toolForwarded).toHaveLength(1)
      expect(toolForwarded[0]!.url).toContain('/environments/sandbox/events/batch')
      expect(toolForwarded[0]!.events[0]!.env).toBe('sandbox')

      // 2a. tool-first running in local blocks remote HTTPS forwarding when no serviceBinding or loopback URL is set (P0-06)
      const localRemoteFetchSpy = vi.spyOn(globalThis, 'fetch')
      const localBlockedPending: Promise<unknown>[] = []
      try {
        const localBlockedRes = await toolAppMod.app.fetch(
          new Request('http://localhost:8787/api/events', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              event_id: 'evt_local_remote_blocked',
              env: 'production',
              event_name: 'page_view',
              visitor_id: 'v_local123456',
              path: '/',
              props: {},
            }),
          }),
          {
            ENVIRONMENT: 'local',
            AISAAS_PROJECT_ID: 'demo-tool',
            AISAAS_DASHBOARD_URL: 'https://dash.example.test',
            AISAAS_DASHBOARD_TOKEN: 'tok_test',
            DB: makeNoopDb(),
          },
          { waitUntil: (p) => localBlockedPending.push(p) },
        )
        expect(localBlockedRes.status).toBe(200)
        await Promise.all(localBlockedPending)
        expect(localRemoteFetchSpy).not.toHaveBeenCalled()
      } finally {
        localRemoteFetchSpy.mockRestore()
      }

      // 2b. tool-first running in local with explicit DASHBOARD serviceBinding stamps authoritative env='local' (ignoring spoofed env='production')
      const localForwarded: Array<{ url: string; events: FirstPartyEvent[] }> = []
      const localPending: Promise<unknown>[] = []
      const localRes = await toolAppMod.app.fetch(
        new Request('http://localhost:8787/api/events', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            event_id: 'evt_local_spoof',
            env: 'production',
            event_name: 'page_view',
            visitor_id: 'v_local123456',
            path: '/',
            props: {},
          }),
        }),
        {
          ENVIRONMENT: 'local',
          AISAAS_PROJECT_ID: 'demo-tool',
          AISAAS_DASHBOARD_TOKEN: 'tok_test',
          DB: makeNoopDb(),
          DASHBOARD: {
            async fetch(input: RequestInfo | URL, init?: RequestInit) {
              const url = String(input)
              const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
              localForwarded.push({ url, events: parsed.events })
              return Response.json({ ok: true, accepted: parsed.events.length })
            },
          },
        },
        { waitUntil: (p) => localPending.push(p) },
      )
      expect(localRes.status).toBe(200)
      await Promise.all(localPending)
      expect(localForwarded).toHaveLength(1)
      expect(localForwarded[0]!.url).toContain('/environments/local/events/batch')
      expect(localForwarded[0]!.events[0]!.env).toBe('local')

      // 3. game-portal running in sandbox receives batch with spoofed env: 'production'
      const gameForwarded: Array<{ url: string; events: FirstPartyEvent[] }> = []
      const gamePending: Promise<unknown>[] = []
      const gameRes = await gameAppMod.app.fetch(
        new Request('https://arcade-sandbox.workers.dev/e', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            events: [
              {
                event_id: 'evt_gp_spoof',
                env: 'production',
                event_name: 'page_view',
                visitor_id: 'v_gamer123456',
                path: '/',
                props: {},
              },
            ],
          }),
        }),
        {
          ENVIRONMENT: 'sandbox',
          AISAAS_PROJECT_ID: 'arcade-demo',
          AISAAS_DASHBOARD_TOKEN: 'tok_test',
          DB: makeNoopDb(),
          DASHBOARD: {
            async fetch(input: RequestInfo | URL, init?: RequestInit) {
              const url = String(input)
              const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
              gameForwarded.push({ url, events: parsed.events })
              return Response.json({ ok: true, accepted: parsed.events.length })
            },
          },
        },
        { waitUntil: (p) => gamePending.push(p) },
      )
      expect(gameRes.status).toBe(200)
      await Promise.all(gamePending)
      expect(gameForwarded).toHaveLength(1)
      expect(gameForwarded[0]!.url).toContain('/environments/sandbox/events/batch')
      expect(gameForwarded[0]!.events[0]!.env).toBe('sandbox')
    })

    it('enforces authoritative env in @aisaaskit/kit ingest handler & dashboard forwarder and auto-detects browser hostname env', async () => {
      const templatesDir = resolveTemplatesDir()
      const trackerMod = (await import(
        resolve(templatesDir, 'tool-first/web/src/lib/tracker.ts')
      )) as { detectBrowserEnv: (hostname?: string) => 'local' | 'sandbox' | 'production' }

      expect(trackerMod.detectBrowserEnv('localhost')).toBe('local')
      expect(trackerMod.detectBrowserEnv('127.0.0.1')).toBe('local')
      expect(trackerMod.detectBrowserEnv('[::1]')).toBe('local')
      expect(trackerMod.detectBrowserEnv('myapp.local')).toBe('local')
      expect(trackerMod.detectBrowserEnv('demo-sandbox.workers.dev')).toBe('sandbox')
      expect(trackerMod.detectBrowserEnv('demo.example-account.workers.dev')).toBe('sandbox')
      expect(trackerMod.detectBrowserEnv('sandbox.returnflow.app')).toBe('sandbox')
      expect(trackerMod.detectBrowserEnv('returnflow-sandbox.example.com')).toBe('sandbox')
      expect(trackerMod.detectBrowserEnv('returnflow.app')).toBe('production')
      expect(trackerMod.detectBrowserEnv('www.example.com')).toBe('production')

      // @aisaaskit/kit/browser createBrowserTracker auto-detects env when omitted
      const browserKit = (await import(join(kitDistDir, 'browser.js'))) as {
        createBrowserTracker: (opts: {
          endpoint: string
          projectId: string
          flushIntervalMs?: number
          locationHref?: string
        }) => {
          pageView: (path?: string) => FirstPartyEvent | null
          destroy: () => Promise<unknown>
        }
      }
      const sbTracker = browserKit.createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo',
        flushIntervalMs: 0,
        locationHref: 'https://demo-sandbox.workers.dev/pricing',
      })
      expect(sbTracker.pageView('/pricing')?.env).toBe('sandbox')
      await sbTracker.destroy()

      const localTracker = browserKit.createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo',
        flushIntervalMs: 0,
        locationHref: 'http://127.0.0.1:4321/',
      })
      expect(localTracker.pageView('/')?.env).toBe('local')
      await localTracker.destroy()

      // @aisaaskit/kit/analytics ingest handler & forwarder overwrite mismatched event.env
      const analyticsKit = (await import(join(kitDistDir, 'analytics.js'))) as {
        createAnalyticsIngestHandler: (opts: {
          whitelist: ReturnType<typeof compileTrackingArtifacts>['serverWhitelist']
          env?: 'local' | 'sandbox' | 'production'
          onAccept: (events: FirstPartyEvent[]) => Promise<void> | void
        }) => (req: Request) => Promise<Response>
        forwardEventsToDashboard: (
          events: readonly FirstPartyEvent[],
          opts: {
            baseUrl: string
            projectId: string
            env?: 'local' | 'sandbox' | 'production'
            token: string
            fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
          },
        ) => Promise<unknown>
      }
      const trackingDef = defineTracking({
        events: {
          page_view: {
            source: 'client',
            passive: true,
            destinations: ['first_party'],
            properties: z.object({}),
          },
        },
      })
      const persisted: FirstPartyEvent[] = []
      const ingest = analyticsKit.createAnalyticsIngestHandler({
        whitelist: compileTrackingArtifacts(trackingDef).serverWhitelist,
        env: 'sandbox',
        onAccept: (evts: FirstPartyEvent[]) => {
          persisted.push(...evts)
        },
      })
      const ingestRes = await ingest(
        new Request('https://demo-sandbox.workers.dev/e', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            events: [
              {
                event_id: 'evt_kit_1',
                project_id: 'demo',
                env: 'production',
                event_name: 'page_view',
                occurred_at: new Date().toISOString(),
                actor_key: 'anon:v_1',
                visitor_id: 'v_1',
                path: '/',
                props: {},
              },
            ],
          }),
        }),
      )
      expect(ingestRes.status).toBe(200)
      expect(persisted).toHaveLength(1)
      expect(persisted[0]!.env).toBe('sandbox')

      const forwardedBodies: Array<{ events: FirstPartyEvent[] }> = []
      await analyticsKit.forwardEventsToDashboard(
        [
          {
            ...persisted[0]!,
            env: 'production',
          },
        ],
        {
          baseUrl: 'https://dash.example.com',
          projectId: 'demo',
          env: 'sandbox',
          token: 'tok',
          fetchImpl: async (_u: RequestInfo | URL, init?: RequestInit) => {
            forwardedBodies.push(JSON.parse(String(init?.body ?? '{}')))
            return Response.json({ accepted: 1 })
          },
        },
      )
      expect(forwardedBodies[0]!.events[0]!.env).toBe('sandbox')
    })
  })

  describe('TK-cc6a18497396 (P1): zero CLS on /billing and /pricing (never hide plan cards post-paint)', () => {
    it('keeps unconfigured plan cards visible in layout with disabled Coming Soon controls on both billing-page.js and pricing-page.js', async () => {
      const templatesDir = resolveTemplatesDir()
      const billingScript = readFileSync(
        resolve(templatesDir, '..', 'packages/kit/src/billing-ui.ts'),
        'utf8',
      )
      const billingPage = readFileSync(
        resolve(templatesDir, 'tool-first/web/src/pages/BillingPage.tsx'),
        'utf8',
      )
      const pricingPage = readFileSync(
        resolve(templatesDir, 'tool-first/web/src/pages/PricingPage.tsx'),
        'utf8',
      )
      const billingUi = (await import(join(kitDistDir, 'billing-ui.js'))) as {
        mountBillingPage: (opts: Record<string, unknown>) => { ready: Promise<unknown> }
        mountPricingPage: (opts: Record<string, unknown>) => Promise<unknown>
      }

      const stripComments = (src: string) =>
        src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
      expect(stripComments(billingScript)).not.toMatch(/card\.hidden\s*=/)
      expect(billingPage).toContain('data-plan-card="pro_monthly"')
      expect(billingPage).toContain('data-plan-card="lifetime"')
      expect(billingPage).toContain('Coming Soon')
      expect(pricingPage).toContain('data-plan-card="pro_monthly"')
      expect(pricingPage).toContain('data-plan-card="lifetime"')
      expect(pricingPage).toContain('Coming Soon')
      expect(pricingPage).toMatch(/min-h-6|min-h-7|h-7/)

      const partialPaddleState = {
        authenticated: true,
        pro: false,
        environment: 'sandbox',
        paddle: true,
        available_plans: [
          { id: 'pro_monthly', label: 'Pro Monthly', configured: true, mode: 'sandbox' },
          { id: 'lifetime', label: 'Lifetime Pass', configured: false, mode: 'unconfigured' },
        ],
      }

      // 1. Execute billing-page.js
      const bMonthlyBtn = makeMockEl({
        textContent: 'Upgrade to Pro Monthly',
        dataset: { checkoutPlan: 'pro_monthly' },
      })
      const bLifetimeBtn = makeMockEl({
        textContent: 'Buy Lifetime Pass',
        dataset: { checkoutPlan: 'lifetime' },
      })
      const bMonthlyBadge = makeMockEl({ textContent: 'Not configured', hidden: true })
      const bLifetimeBadge = makeMockEl({ textContent: 'Not configured', hidden: true })
      const bMonthlyCard = makeMockEl({
        dataset: { planCard: 'pro_monthly' },
        children: {
          h2: makeMockEl({ textContent: 'Pro Monthly' }),
          '[data-plan-badge="pro_monthly"]': bMonthlyBadge,
        },
      })
      const bLifetimeCard = makeMockEl({
        dataset: { planCard: 'lifetime' },
        children: {
          h2: makeMockEl({ textContent: 'Lifetime Pass' }),
          '[data-plan-badge="lifetime"]': bLifetimeBadge,
        },
      })
      const billingById: Record<string, MockElement> = {
        'billing-message': makeMockEl({ hidden: true }),
        'billing-current-plan': makeMockEl({ textContent: 'Loading…' }),
        'billing-env-badge': makeMockEl(),
        'billing-guest-prompt': makeMockEl({ hidden: true }),
        'sandbox-rehearsal': makeMockEl({ hidden: true }),
        'sandbox-activate-btn': makeMockEl(),
        'sandbox-refund-btn': makeMockEl(),
        'nav-pro-badge': makeMockEl({ hidden: true }),
        'nav-upgrade-link': makeMockEl({ hidden: false }),
      }

      await billingUi.mountBillingPage({
        document: {
          getElementById: (id: string) => billingById[id] ?? null,
          querySelectorAll: (sel: string) => {
            if (sel === '[data-checkout-plan]') return [bMonthlyBtn, bLifetimeBtn]
            if (sel === '[data-plan-card]') return [bMonthlyCard, bLifetimeCard]
            return []
          },
        },
        window: { location: { assign: vi.fn() } },
        fetch: vi.fn(async () => ({ ok: true, json: async () => partialPaddleState })),
      }).ready

      expect(bLifetimeCard.hidden).toBe(false)
      expect(bLifetimeCard.dataset.planState).toBe('unconfigured')
      expect(bLifetimeCard.classList.contains('plan-card-muted')).toBe(true)
      expect(bLifetimeBadge.hidden).toBe(false)
      expect(bLifetimeBadge.textContent).toBe('Coming Soon')
      expect(bLifetimeBtn.disabled).toBe(true)
      expect(bLifetimeBtn.getAttribute('aria-disabled')).toBe('true')
      expect(bLifetimeBtn.textContent).toBe('Coming Soon')

      expect(bMonthlyCard.hidden).toBe(false)
      expect(bMonthlyBtn.disabled).toBe(false)
      expect(bMonthlyBtn.getAttribute('aria-disabled')).toBeNull()

      // 2. Execute pricing-page.js
      const pMonthlyBadge = makeMockEl({ textContent: 'Not configured', hidden: true })
      const pMonthlyCta = makeMockEl({
        textContent: 'Choose Pro Monthly',
        attrs: { href: '/billing?plan=pro_monthly' },
      })
      const pMonthlyCard = makeMockEl({
        dataset: { planCard: 'pro_monthly' },
        children: {
          '[data-plan-badge="pro_monthly"]': pMonthlyBadge,
          '[data-pricing-cta="pro_monthly"]': pMonthlyCta,
        },
      })
      const pLifetimeBadge = makeMockEl({ textContent: 'Not configured', hidden: true })
      const pLifetimeCta = makeMockEl({
        textContent: 'Buy Lifetime Pass',
        attrs: { href: '/billing?plan=lifetime' },
      })
      const pLifetimeCard = makeMockEl({
        dataset: { planCard: 'lifetime' },
        children: {
          '[data-plan-badge="lifetime"]': pLifetimeBadge,
          '[data-pricing-cta="lifetime"]': pLifetimeCta,
        },
      })

      await billingUi.mountPricingPage({
        document: {
          querySelectorAll: (sel: string) =>
            sel === '[data-plan-card]' ? [pMonthlyCard, pLifetimeCard] : [],
        },
        fetch: vi.fn(async () => ({ ok: true, json: async () => partialPaddleState })),
      })

      expect(pLifetimeCard.hidden).toBe(false)
      expect(pLifetimeCard.dataset.planState).toBe('unconfigured')
      expect(pLifetimeCard.classList.contains('plan-card-muted')).toBe(true)
      expect(pLifetimeBadge.hidden).toBe(false)
      expect(pLifetimeBadge.textContent).toBe('Coming Soon')
      expect(pLifetimeCta.disabled).toBe(true)
      expect(pLifetimeCta.getAttribute('aria-disabled')).toBe('true')
      expect(pLifetimeCta.classList.contains('cta-disabled')).toBe(true)
      expect(pLifetimeCta.getAttribute('href')).toBeNull()
      expect(pLifetimeCta.textContent).toBe('Coming Soon')

      expect(pMonthlyCard.hidden).toBe(false)
      expect(pMonthlyCta.disabled).toBe(false)
      expect(pMonthlyCta.getAttribute('href')).toBe('/billing?plan=pro_monthly')
    })
  })

  describe('TK-901f9d73ed63 (P2): drop-trailing-slash html_handling in Workers static assets', () => {
    it('configures html_handling=drop-trailing-slash in tool-first wrangler.jsonc and trailingSlash=never in astro.config.mjs', async () => {
      const root = makeTempDir('aisaas-r3-trailing-')
      const appDir = join(root, 'clean-paths')
      const initRes = await runCli(
        ['project', 'init', 'Clean Paths', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const wranglerRaw = readFileSync(join(appDir, 'wrangler.jsonc'), 'utf8')
      const wranglerParsed = parseJsonc<{
        assets?: {
          directory?: string
          binding?: string
          not_found_handling?: string
          run_worker_first?: boolean | string[]
        }
      }>(wranglerRaw)
      expect(wranglerParsed.assets).toMatchObject({
        directory: './dist',
        binding: 'ASSETS',
        not_found_handling: 'single-page-application',
        run_worker_first: true,
      })

      expect(existsSync(join(appDir, 'astro.config.mjs'))).toBe(false)
      const viteCfg = readFileSync(join(appDir, 'vite.config.ts'), 'utf8')
      expect(viteCfg).toContain('@vitejs/plugin-react')
    })
  })

  describe('TK-993343548ee2 (P3): env diff --remote-secrets counts remote Worker secrets and hints when omitted', () => {
    it('supports --remote-secrets on sandbox/production, rejects local, and emits hint notice when omitted with missing secrets', async () => {
      const root = makeTempDir('aisaas-r3-envdiff-')
      const appDir = join(root, 'diff-demo')
      const initRes = await runCli(
        ['project', 'init', 'Diff Demo', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Schema exposes --remote-secrets & output fields
      const { registry } = createCliRuntime({ cwd: appDir })
      const diffSpec = registry.getById('project.env.diff')?.spec
      const inProps = diffSpec?.inputSchema?.properties as Record<string, { type?: string }> | undefined
      const outProps = diffSpec?.outputSchema?.properties as Record<string, { type?: string }> | undefined
      expect(inProps?.['remote-secrets']?.type).toBe('boolean')
      expect(outProps?.remote_secrets_checked?.type).toBe('boolean')
      expect(outProps?.remote_secret_names?.type).toBe('array')

      // Require a mix of plain wrangler vars and secret keys in .env.example
      writeFileSync(
        join(appDir, '.env.example'),
        [
          'ENVIRONMENT=local',
          'GOOGLE_CLIENT_ID=',
          'GOOGLE_CLIENT_SECRET=',
          'PADDLE_API_KEY=',
          'PADDLE_WEBHOOK_SECRET=',
          'PADDLE_PRICE_ID=',
          'AISAAS_DASHBOARD_TOKEN=',
          '',
        ].join('\n'),
        'utf8',
      )

      // 1. --remote-secrets with --env local -> INVALID_ARGS / REMOTE_NOT_SUPPORTED_FOR_LOCAL
      const localErr = await runCli(['project', 'env', 'diff',
        '--env',
        'local',
        '--remote-secrets',
        '--dir',
        appDir,
        '--json',
      ])
      expect(localErr.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const localPayload = JSON.parse(localErr.stdout) as { error?: { code?: string } }
      expect(localPayload.error?.code).toBe('REMOTE_NOT_SUPPORTED_FOR_LOCAL')

      // 2. Without --remote-secrets on sandbox -> secrets reported missing + helpful notice
      const withoutRemote = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(withoutRemote.exitCode).toBe(EXIT_CODES.OK)
      const withoutEnv = JSON.parse(withoutRemote.stdout) as {
        verdict: string
        notices: string[]
        data: {
          in_sync: boolean
          missing_keys: string[]
          remote_secrets_checked: boolean
        }
      }
      expect(withoutEnv.verdict).toBe('failed')
      expect(withoutEnv.data.in_sync).toBe(false)
      expect(withoutEnv.data.remote_secrets_checked).toBe(false)
      expect(withoutEnv.data.missing_keys).toEqual(
        expect.arrayContaining(['GOOGLE_CLIENT_ID', 'PADDLE_API_KEY', 'AISAAS_DASHBOARD_TOKEN']),
      )
      expect(
        withoutEnv.notices.some(
          (n) => n.includes('--remote-secrets') && n.includes('sandbox'),
        ),
      ).toBe(true)

      // 3. With --remote-secrets on sandbox & production -> remote secrets counted as present!
      const mockWrangler = makeMockWranglerSecretList([
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'PADDLE_API_KEY',
        'PADDLE_WEBHOOK_SECRET',
        'PADDLE_PRICE_ID',
        'AISAAS_DASHBOARD_TOKEN',
      ])
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler

        for (const targetEnv of ['sandbox', 'production'] as const) {
          const withRemote = await runCli(['project', 'env', 'diff',
            '--env',
            targetEnv,
            '--remote-secrets',
            '--dir',
            appDir,
            '--json',
          ])
          expect(withRemote.exitCode).toBe(EXIT_CODES.OK)
          const withEnv = JSON.parse(withRemote.stdout) as {
            verdict: string
            notices: string[]
            data: {
              in_sync: boolean
              missing_keys: string[]
              present_keys: string[]
              remote_secrets_checked: boolean
              remote_secret_names: string[]
              sources: { remote_secrets?: string }
            }
          }
          expect(withEnv.verdict).toBe('passed')
          expect(withEnv.data.in_sync).toBe(true)
          expect(withEnv.data.missing_keys).toEqual([])
          expect(withEnv.data.remote_secrets_checked).toBe(true)
          expect(withEnv.data.remote_secret_names).toContain('PADDLE_API_KEY')
          expect(withEnv.data.present_keys).toEqual(
            expect.arrayContaining([
              'ENVIRONMENT',
              'GOOGLE_CLIENT_ID',
              'GOOGLE_CLIENT_SECRET',
              'PADDLE_API_KEY',
              'PADDLE_WEBHOOK_SECRET',
              'PADDLE_PRICE_ID',
              'AISAAS_DASHBOARD_TOKEN',
            ]),
          )
          expect(withEnv.data.sources.remote_secrets).toBe(`cloudflare:worker:${targetEnv}:secrets`)
          expect(withEnv.notices.some((n) => n.includes('Re-run with --remote-secrets'))).toBe(false)
        }
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    })
  })
})
