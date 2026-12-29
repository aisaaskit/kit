import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli } from '../index.js'
import { detectManagedModules, planModuleAdoption } from '../services/project/managed-modules.js'

const REPO_ROOT = resolve(resolveTemplatesDir(), '..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFiles(root: string, files: Record<string, string>): string {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  return root
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function importKitDist<T = Record<string, unknown>>(subfile: string): Promise<T> {
  const url = pathToFileURL(resolve(REPO_ROOT, 'packages', 'kit', 'dist', subfile)).href
  return (await import(url)) as T
}

async function importAgentDist<T = Record<string, unknown>>(subfile: string): Promise<T> {
  const url = pathToFileURL(resolve(REPO_ROOT, 'packages', 'agent', 'dist', subfile)).href
  return (await import(url)) as T
}

describe('v0.2.17 finishing touches & E2E agent compile seam check', () => {
  // ---------------------------------------------------------------------------
  // 1. createAgentLoop alias (packages/agent/src/index.ts)
  // ---------------------------------------------------------------------------
  it('exports createAgentLoop alias identical to createAgent from @aisaaskit/agent and accepts single or array MCP clients', async () => {
    const agentMod = await importAgentDist<{
      createAgent: (opts: unknown) => unknown
      createAgentLoop: (opts: unknown) => unknown
    }>('index.js')
    expect(typeof agentMod.createAgent).toBe('function')
    expect(agentMod.createAgentLoop).toBe(agentMod.createAgent)

    const mcpMod = await importAgentDist<{
      createMcpAgentTools: (clients: unknown) => Promise<Array<{ name: string }>>
    }>('mcp-client.js')
    const fakeClient = {
      name: 'demo',
      sessionId: null,
      initialize: async () => ({ protocolVersion: '2025-03-26', capabilities: {} }),
      listTools: async () => [{ name: 'ping', description: 'Ping tool', inputSchema: { type: 'object', properties: {} } }],
      callTool: async () => ({ ok: true, isError: false, content: [] }),
      listResources: async () => [],
      readResource: async () => [],
      close: async () => {},
    }
    const fromSingle = await mcpMod.createMcpAgentTools(fakeClient)
    const fromArray = await mcpMod.createMcpAgentTools([fakeClient])
    expect(fromSingle.map((t) => t.name)).toEqual(['demo__ping'])
    expect(fromArray.map((t) => t.name)).toEqual(['demo__ping'])
  })

  // ---------------------------------------------------------------------------
  // 2. TK-e7c433a443b1 (packages/kit/src/commerce.ts — extendAccountMe)
  // ---------------------------------------------------------------------------
  it('TK-e7c433a443b1: merges CommerceHooks.extendAccountMe fields into GET /api/account/me and degrades safely on hook error', async () => {
    const { registerCommerce } = await importKitDist<{
      registerCommerce: (app: Record<string, unknown>, config: Record<string, unknown>) => unknown
    }>('commerce.js')

    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec(`
      CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE account_profiles(
        account TEXT PRIMARY KEY,
        email TEXT,
        display_name TEXT NOT NULL DEFAULT '',
        company_name TEXT,
        avatar_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE billing_orders(
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        plan TEXT NOT NULL,
        provider TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)

    const rawToken = 'tok-extend-me'
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')
    sqlite.prepare('INSERT INTO accounts(id, pro) VALUES (?, ?)').run('acct_ext', 1)
    sqlite.prepare('INSERT INTO sessions(id, account, expires) VALUES (?, ?, ?)').run(
      tokenHash,
      'acct_ext',
      Date.now() + 60_000,
    )
    sqlite
      .prepare(
        'INSERT INTO account_profiles(account, email, display_name, company_name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('acct_ext', 'pro@example.com', 'Ada', 'Analytical Co', null, 100, 200)
    sqlite
      .prepare(
        'INSERT INTO billing_orders(id, account, plan, provider, amount_cents, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('ord_99', 'acct_ext', 'lifetime', 'paddle', 4900, 'USD', 'paid', 150)

    const DB = {
      prepare(sql: string) {
        const stmt = sqlite.prepare(sql)
        const bind = (args: unknown[]) => ({
          bind: (...next: unknown[]) => bind(next),
          run: async () => stmt.run(...(args as never[])),
          all: async () => ({ results: stmt.all(...(args as never[])) }),
          first: async () => stmt.get(...(args as never[])) ?? null,
        })
        return bind([])
      },
      async batch(stmts: Array<{ run(): Promise<unknown> }>) {
        for (const s of stmts) await s.run()
      },
    }

    let shouldThrow = false
    let capturedCtx = null as Record<string, unknown> | null
    const routes: Array<{ method: string; path: string; handler: (c: unknown) => Promise<Response> }> = []
    const app = {
      use() {},
      get: (path: string, handler: (c: unknown) => Promise<Response>) => routes.push({ method: 'GET', path, handler }),
      post: (path: string, handler: (c: unknown) => Promise<Response>) => routes.push({ method: 'POST', path, handler }),
      patch: (path: string, handler: (c: unknown) => Promise<Response>) => routes.push({ method: 'PATCH', path, handler }),
    }

    registerCommerce(app, {
      plans: [{ id: 'lifetime', label: 'Lifetime Pass', mode: 'one_time', amountCents: 4900 }],
      hooks: {
        async extendAccountMe(ctx: Record<string, unknown>) {
          capturedCtx = ctx
          if (shouldThrow) throw new Error('quota backend offline')
          return {
            credits_remaining: 420,
            entitlements: ['csv_export', 'batch_agent'],
          }
        },
      },
    })

    const callMe = async () => {
      const req = new Request('https://app.example/api/account/me', {
        headers: { cookie: `mp=${rawToken}` },
      })
      const headers = new Headers()
      const c = {
        env: { DB, ENVIRONMENT: 'sandbox' },
        req: {
          url: req.url,
          header: (n: string) => req.headers.get(n) ?? undefined,
          query: () => undefined,
          text: () => req.text(),
          json: () => req.json(),
        },
        header: (n: string, v: string) => headers.set(n, v),
        json: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers }),
        text: (d: string, s = 200) => new Response(d, { status: s, headers }),
        html: (d: string, s = 200) => new Response(d, { status: s, headers }),
        redirect: (l: string, s = 302) => Response.redirect(l, s),
      }
      const route = routes.find((r) => r.method === 'GET' && r.path === '/api/account/me')!
      return route.handler(c)
    }

    try {
      const res = await callMe()
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.credits_remaining).toBe(420)
      expect(body.entitlements).toEqual(['csv_export', 'batch_agent'])
      expect(body.pro).toBe(true)
      expect(body.active_plan).toBe('lifetime')
      expect(capturedCtx).toMatchObject({
        accountId: 'acct_ext',
        pro: true,
        activePlan: 'lifetime',
      })
      expect(Array.isArray(capturedCtx?.orders)).toBe(true)
      expect(capturedCtx?.db).toBe(DB)

      // Hook failure logs and still returns core /api/account/me 200
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      shouldThrow = true
      const fallbackRes = await callMe()
      expect(fallbackRes.status).toBe(200)
      const fallbackBody = (await fallbackRes.json()) as Record<string, unknown>
      expect(fallbackBody.pro).toBe(true)
      expect(fallbackBody.credits_remaining).toBeUndefined()
      expect(errSpy).toHaveBeenCalled()
    } finally {
      sqlite.close()
    }
  })

  // ---------------------------------------------------------------------------
  // 3. TK-788785b3dc07 (templates/tool-first/server/commerce.ts — commerce / getSession / session exports)
  // ---------------------------------------------------------------------------
  it('TK-788785b3dc07: templates/tool-first/server/commerce.ts exports commerce, getSession, and session alias', () => {
    const templateCommerceSrc = readFileSync(
      resolve(resolveTemplatesDir(), 'tool-first', 'server', 'commerce.ts'),
      'utf8',
    )
    expect(templateCommerceSrc).toMatch(/export\s+const\s+commerce\s*=\s*createCommerce\s*\(/)
    expect(templateCommerceSrc).toMatch(/export\s+const\s+getSession\s*=\s*commerce\.getSession\b/)
    expect(templateCommerceSrc).toMatch(/export\s+const\s+session\s*=\s*commerce\.getSession\b/)
  })

  // ---------------------------------------------------------------------------
  // 4. TK-4f29fdb68b85 & 5. TK-6a547ab5fb8c (packages/kit/src/billing-ui.ts)
  // ---------------------------------------------------------------------------
  it('TK-4f29fdb68b85: mountAccountPage invokes onAccountLoaded(me, status) and attaches .account on resolved value with zero duplicate fetch', async () => {
    const { mountAccountPage } = await importKitDist<{
      mountAccountPage: (opts: Record<string, unknown>) => Promise<Record<string, unknown> | null>
    }>('billing-ui.js')

    const makeEl = (id: string, hidden = false) => ({
      id,
      textContent: '',
      hidden,
      disabled: false,
      value: '',
      dataset: {} as Record<string, string>,
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      appendChild() {},
    })
    const els = new Map([
      ['account-loading', makeEl('account-loading', false)],
      ['account-guest', makeEl('account-guest', true)],
      ['account-member', makeEl('account-member', true)],
      ['account-plan-badge', makeEl('account-plan-badge', false)],
      ['profile-email', makeEl('profile-email', false)],
    ])
    const document = {
      getElementById: (id: string) => els.get(id) ?? null,
      querySelectorAll: () => [],
      createElement: () => makeEl('td'),
    }

    const fetchCalls: string[] = []
    const fetch = async (url: string) => {
      fetchCalls.push(url)
      if (url === '/api/auth/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            authenticated: true,
            pro: true,
            active_plan: 'pro_monthly',
            account: { id: 'u1', display_name: 'Nav Name', pro: true },
            available_plans: [{ id: 'pro_monthly', label: 'Pro Monthly', configured: true }],
          }),
        }
      }
      if (url === '/api/account/me') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            pro: true,
            active_plan: 'pro_monthly',
            profile: { email: 'ada@example.com', display_name: 'Ada' },
            orders: [],
            credits: 88,
          }),
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }

    const callbackEvents: Array<{ credits: unknown; authDisplayName: unknown; memberHidden: boolean }> = []
    const resolved = await mountAccountPage({
      document,
      fetch,
      async onAccountLoaded(account: Record<string, unknown>, status: Record<string, unknown>) {
        await Promise.resolve()
        callbackEvents.push({
          credits: account.credits,
          authDisplayName: (status.account as Record<string, unknown> | undefined)?.display_name,
          memberHidden: els.get('account-member')!.hidden,
        })
      },
    })

    // Zero duplicate /api/account/me fetch
    expect(fetchCalls).toEqual(['/api/auth/status', '/api/account/me'])
    expect(callbackEvents).toEqual([
      { credits: 88, authDisplayName: 'Nav Name', memberHidden: false },
    ])
    expect(resolved?.authenticated).toBe(true)
    expect((resolved?.account as Record<string, unknown>)?.credits).toBe(88)
    expect(((resolved?.account as Record<string, unknown>)?.profile as Record<string, unknown>)?.email).toBe(
      'ada@example.com',
    )
  })

  it('TK-6a547ab5fb8c: mountBillingPage sets data-signed-in, omits duplicate guest sign-in sentence when #billing-guest-prompt exists, and honors custom labels', async () => {
    const { mountBillingPage } = await importKitDist<{
      mountBillingPage: (opts: Record<string, unknown>) => {
        ready: Promise<unknown>
        render: (state: Record<string, unknown>) => void
      }
    }>('billing-ui.js')

    const makeBillingDoc = (includeGuestPrompt: boolean) => {
      const attrs = new Map<string, Record<string, string>>()
      const makeNode = (id: string, hidden = false) => {
        attrs.set(id, {})
        return {
          textContent: '',
          hidden,
          disabled: false,
          dataset: {} as Record<string, string>,
          setAttribute(k: string, v: string) {
            attrs.get(id)![k] = v
          },
          removeAttribute(k: string) {
            delete attrs.get(id)![k]
          },
          getAttribute(k: string) {
            return attrs.get(id)![k] ?? null
          },
          addEventListener() {},
        }
      }
      const map = new Map<string, ReturnType<typeof makeNode>>([
        ['billing-status-bar', makeNode('billing-status-bar')],
        ['billing-current-plan', makeNode('billing-current-plan')],
        ['billing-env-badge', makeNode('billing-env-badge')],
      ])
      if (includeGuestPrompt) {
        map.set('billing-guest-prompt', makeNode('billing-guest-prompt', true))
      }
      return {
        map,
        document: {
          getElementById: (id: string) => map.get(id) ?? null,
          querySelectorAll: () => [],
        },
      }
    }

    // 1. Default DOM with #billing-guest-prompt: no duplicate "sign in" text in #billing-current-plan
    const withPrompt = makeBillingDoc(true)
    const guestCtrl = mountBillingPage({
      document: withPrompt.document,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ authenticated: false, environment: 'sandbox', available_plans: [] }),
      }),
    })
    await guestCtrl.ready
    expect(withPrompt.map.get('billing-status-bar')!.getAttribute('data-signed-in')).toBe('false')
    expect(withPrompt.map.get('billing-status-bar')!.dataset.signedIn).toBe('false')
    expect(withPrompt.map.get('billing-guest-prompt')!.hidden).toBe(false)
    expect(withPrompt.map.get('billing-current-plan')!.textContent).toBe('Guest')
    expect(withPrompt.map.get('billing-current-plan')!.textContent.toLowerCase()).not.toContain('sign in')

    // Re-render as signed-in Pro without resolved plan -> data-signed-in="true"
    guestCtrl.render({ authenticated: true, pro: true, active_plan: null, available_plans: [] })
    expect(withPrompt.map.get('billing-status-bar')!.getAttribute('data-signed-in')).toBe('true')
    expect(withPrompt.map.get('billing-current-plan')!.textContent).toBe('Current plan: PRO (Active)')

    // 2. Without #billing-guest-prompt: keeps full fallback guest instruction
    const withoutPrompt = makeBillingDoc(false)
    await mountBillingPage({
      document: withoutPrompt.document,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ authenticated: false, available_plans: [] }),
      }),
    }).ready
    expect(withoutPrompt.map.get('billing-current-plan')!.textContent).toContain('Not signed in')

    // 3. Custom labels override guestStatus, currentPlanPrefix, and proFallback
    const custom = makeBillingDoc(true)
    const customCtrl = mountBillingPage({
      document: custom.document,
      labels: {
        guestStatus: 'Browsing anonymously',
        currentPlanPrefix: 'Tier:',
        proFallback: 'Studio Pass',
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ authenticated: false, available_plans: [] }),
      }),
    })
    await customCtrl.ready
    expect(custom.map.get('billing-current-plan')!.textContent).toBe('Browsing anonymously')
    customCtrl.render({ authenticated: true, pro: false, available_plans: [] })
    expect(custom.map.get('billing-current-plan')!.textContent).toBe('Tier: Free')
    customCtrl.render({ authenticated: true, pro: true, active_plan: null, available_plans: [] })
    expect(custom.map.get('billing-current-plan')!.textContent).toBe('Tier: Studio Pass (Active)')
  })

  // ---------------------------------------------------------------------------
  // 6. TK-2fc4616f8cc4 & TK-b683c2eba06c (packages/cli/src/services/managed-modules.ts)
  // ---------------------------------------------------------------------------
  it('TK-2fc4616f8cc4: records all 6 billing-ui thin shims in evidence.managed_imports on a fresh tool-first app', async () => {
    const root = makeTempDir('aisaas-v0217-shims-')
    const appDir = join(root, 'shims-demo')
    const initRes = await runCli([
      'project',
      'init',
      'Shims Demo',
      '--template',
      'tool-first',
      '--dir',
      appDir,
      '--json',
    ])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const report = detectManagedModules(appDir)
    const billingUiMod = report.modules.find((m) => m.module === 'billing-ui')!
    expect(billingUiMod.status).toBe('managed')
    expect(billingUiMod.evidence.managed_imports.map((i) => i.file).sort()).toEqual([
      'public/js/paddle-pay.js',
    ])
  })

  it('TK-b683c2eba06c: suppresses false TK-342daec3dc25 hits for optional-chaining/truthiness-checked .first() and reports custom_symbols & diff_summary on MODULE_CUSTOMIZED', () => {
    const safeApp = writeFiles(makeTempDir('aisaas-v0217-safe-first-'), {
      'package.json': JSON.stringify({ name: 'safe-commerce-app' }),
      'aisaas.config.ts': "export default { projectId: 'safe-commerce-app' }\n",
      'node_modules/@aisaaskit/kit/package.json': JSON.stringify({
        name: '@aisaaskit/kit',
        exports: { './commerce': './dist/commerce.js' },
      }),
      'server/commerce.ts': `const PADDLE_API = 'https://api.paddle.com'
export async function grantTeamBonusCredits(db: any, accountId: string) {
  const profile = await db.prepare('SELECT email FROM account_profiles WHERE account=?').bind(accountId).first<{ email: string }>()
  const emailDomain = profile?.email?.split('@')[1] ?? ''
  const sub = await db.prepare('SELECT status FROM subscriptions WHERE account=?').bind(accountId).first<{ status: string }>()
  if (!sub) return { granted: false, emailDomain }
  return { granted: sub.status === 'active', emailDomain }
}

export function registerCustomCommerce(app: any) {
  app.post('/api/billing/webhook', async (c: any) => {
    const sig = c.req.header('paddle-signature')
    const existing = await c.env.DB.prepare('SELECT id FROM paddle_events WHERE id=?').bind(sig).first<{ id: string }>()
    if (existing) {
      return c.json({ duplicate: existing.id })
    }
    if (sig === 'transaction_checkout_url_domain_is_not_approved') return c.json({ ok: false })
    await c.env.DB.prepare('UPDATE subscriptions SET status=? WHERE id=?').bind('active', sig).run()
    return fetch(PADDLE_API + '/transactions')
  })
}
`,
    })

    const report = detectManagedModules(safeApp)
    const commerce = report.modules.find((m) => m.module === 'commerce')!
    expect(commerce.status).toBe('ejected')
    // All three .first() calls use `profile?.`, `if (!sub) return`, or `if (existing) { ... }` -> zero false positives!
    expect(commerce.missing_fixes.filter((f) => f.ticket === 'TK-342daec3dc25')).toEqual([])

    const plan = planModuleAdoption(safeApp, 'commerce', { apply: false })
    expect(plan.can_apply).toBe(false)
    const blocker = plan.blockers.find((b) => b.code === 'MODULE_CUSTOMIZED')!
    expect(blocker).toBeDefined()
    expect(blocker.custom_symbols).toEqual(
      expect.arrayContaining(['grantTeamBonusCredits', 'registerCustomCommerce']),
    )
    expect(blocker.diff_summary).toMatchObject({
      baseline: 'current-cli-template',
    })
    expect(blocker.diff_summary!.app_loc).toBeGreaterThan(10)
    expect(blocker.diff_summary!.added_lines).toBeGreaterThan(5)
    expect(blocker.message).toContain('grantTeamBonusCredits')
    expect(plan.customized_files?.[0]?.custom_symbols).toContain('grantTeamBonusCredits')

    // Contrast: unguarded raw return / JSON serialization of .first() without `?? null` IS still flagged
    writeFileSync(
      join(safeApp, 'server/commerce.ts'),
      `${readFileSync(join(safeApp, 'server/commerce.ts'), 'utf8')}\nexport async function unsafeLookup(db: any) {\n  const rawOrder = await db.prepare('SELECT * FROM billing_orders LIMIT 1').first()\n  return { order: rawOrder }\n}\n`,
      'utf8',
    )
    const unsafeReport = detectManagedModules(safeApp)
    const unsafeCommerce = unsafeReport.modules.find((m) => m.module === 'commerce')!
    expect(unsafeCommerce.missing_fixes.filter((f) => f.ticket === 'TK-342daec3dc25')).toHaveLength(1)
    expect(unsafeCommerce.missing_fixes.find((f) => f.ticket === 'TK-342daec3dc25')?.occurrences).toBe(1)
  })

  // ---------------------------------------------------------------------------
  // 7. Real E2E Scaffold + TypeScript `tsc --noEmit` Seam Verification
  // ---------------------------------------------------------------------------
  it(
    'scaffolds a temp app (app init + app add agent --with-sandbox) and passes real tsc --noEmit across server/agent.ts, server/commerce.ts, and server/index.ts',
    async () => {
      const root = makeTempDir('aisaas-v0217-e2e-tsc-')
      const appDir = join(root, 'e2e-agent-app')

      const initRes = await runCli([
        'project',
        'init',
        'E2E Agent App',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const addRes = await runCli([
        'project',
        'add',
        'agent',
        '--with-sandbox',
        '--dir',
        appDir,
        '--json',
      ])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      // Link workspace @aisaaskit/kit, @aisaaskit/core, @aisaaskit/agent, zod, @types, and provide structural hono d.ts
      mkdirSync(join(appDir, 'node_modules', '@aisaaskit'), { recursive: true })
      symlinkSync(
        resolve(REPO_ROOT, 'packages', 'kit'),
        join(appDir, 'node_modules', '@aisaaskit', 'kit'),
        'dir',
      )
      symlinkSync(
        resolve(REPO_ROOT, 'packages', 'core'),
        join(appDir, 'node_modules', '@aisaaskit', 'core'),
        'dir',
      )
      symlinkSync(
        resolve(REPO_ROOT, 'packages', 'agent'),
        join(appDir, 'node_modules', '@aisaaskit', 'agent'),
        'dir',
      )
      symlinkSync(
        resolve(REPO_ROOT, 'packages', 'kit', 'node_modules', 'zod'),
        join(appDir, 'node_modules', 'zod'),
        'dir',
      )
      symlinkSync(
        resolve(REPO_ROOT, 'packages', 'cli', 'node_modules', '@types'),
        join(appDir, 'node_modules', '@types'),
        'dir',
      )

      writeFiles(appDir, {
        'node_modules/hono/package.json': JSON.stringify({
          name: 'hono',
          version: '4.7.0',
          type: 'module',
          exports: {
            '.': { types: './index.d.ts' },
            './cookie': { types: './cookie.d.ts' },
          },
        }),
        'node_modules/hono/index.d.ts': `export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException(): void
}
export interface HonoRequest {
  raw: Request
  url: string
  path: string
  method: string
  header(name: string): string | undefined
  query(name: string): string | undefined
  text(): Promise<string>
  json<T = any>(): Promise<T>
}
export interface Context<E extends { Bindings?: any } = any> {
  env: E extends { Bindings: infer B } ? B : Record<string, unknown>
  req: HonoRequest
  res: Response
  executionCtx: ExecutionContext
  header(name: string, value: string, options?: { append?: boolean }): void
  json(data: unknown, status?: number, headers?: Record<string, string>): Response
  text(data: string, status?: number, headers?: Record<string, string>): Response
  html(data: string, status?: number, headers?: Record<string, string>): Response | Promise<Response>
  redirect(location: string, status?: number): Response
  notFound(): Response
}
export type Handler<E extends { Bindings?: any } = any> = (
  c: Context<E>,
  next: () => Promise<void>,
) => Response | Promise<Response | void> | void
export class Hono<E extends { Bindings?: any } = any> {
  get(path: string, ...handlers: Handler<E>[]): this
  post(path: string, ...handlers: Handler<E>[]): this
  patch(path: string, ...handlers: Handler<E>[]): this
  use(path: string, ...handlers: Handler<E>[]): this
  all(path: string, ...handlers: Handler<E>[]): this
  onError(handler: (err: Error, c: Context<E>) => Response | Promise<Response>): this
  fetch(request: Request, env?: E extends { Bindings: infer B } ? B : unknown, executionCtx?: ExecutionContext): Promise<Response>
}
`,
        'node_modules/hono/cookie.d.ts': `import type { Context } from './index.js'
export function getCookie(c: Context<any>, name: string): string | undefined
export function setCookie(c: Context<any>, name: string, value: string, opt?: Record<string, unknown>): void
export function deleteCookie(c: Context<any>, name: string, opt?: Record<string, unknown>): void
`,
        // Add a route consumer verifying TK-788785b3dc07 getSession / session / commerce exports compile cleanly
        'server/session-consumer-check.ts': `import type { Context } from 'hono'
import type { EnvBindings } from './index'
import { commerce, getSession, session } from './commerce'

export async function checkProFromThinWrapper(c: Context<{ Bindings: EnvBindings }>): Promise<boolean> {
  const s1 = await getSession(c)
  const s2 = await session(c)
  const plans = commerce.getAvailablePlans(c.env)
  return Boolean(s1?.pro || s2?.pro) && plans.length > 0
}
`,
      })

      const tscBin = resolve(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
      const tscOutput = execFileSync(
        process.execPath,
        [
          tscBin,
          '--noEmit',
          '--target',
          'ES2023',
          '--module',
          'ESNext',
          '--moduleResolution',
          'Bundler',
          '--strict',
          '--skipLibCheck',
          join(appDir, 'server', 'agent.ts'),
          join(appDir, 'server', 'commerce.ts'),
          join(appDir, 'server', 'index.ts'),
          join(appDir, 'server', 'session-consumer-check.ts'),
        ],
        { cwd: appDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      )
      expect(tscOutput.trim()).toBe('')
    },
    30_000,
  )
})
