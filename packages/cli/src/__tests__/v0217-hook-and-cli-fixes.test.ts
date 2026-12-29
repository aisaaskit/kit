import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli } from '../index.js'
import { auditTemplateMigrationDrift, extractSqlSchemaObjects } from '../services/project/index.js'
import { compileAppGraph, diffAppGraphs } from '../services/project/graph.js'
import {
  runPlaywrightWalkthrough,
  sanitizeBeforeClickErrorReason,
  summarizeBeforeClickActions,
} from '../services/project/qa/index.js'

interface TestStatement {
  bind(...values: unknown[]): TestStatement
  run(): unknown
  all?(): unknown
  first<T = unknown>(): unknown
}

interface TestDb {
  prepare(query: string): TestStatement
  batch(statements: TestStatement[]): unknown
}

interface TestProfileRow {
  account: string
  email: string | null
  display_name: string | null
  company_name: string | null
  avatar_url: string | null
  created_at: number
  updated_at: number
}

interface TestOrderRow {
  id: string
  account: string
  plan: string
  provider: string
  amount_cents: number
  currency: string
  status: string
  created_at: number
}

interface TestAccountStore {
  getSession(tokenHash: string, nowMs: number): Promise<{ account: string; pro: number } | null>
  deleteSession(tokenHash: string): Promise<void>
  hasAccount(accountId: string): Promise<boolean>
  setPro(accountId: string, pro: boolean): Promise<void>
  getProfile(accountId: string): Promise<TestProfileRow | null>
  upsertProfile(
    accountId: string,
    patch: {
      displayName: string | null
      companyName: string | null
      existing: TestProfileRow | null
      nowMs: number
    },
  ): Promise<TestProfileRow>
  upsertOAuthProfile?(input: {
    accountId: string
    email: string | null
    displayName: string
    avatarUrl: string | null
    nowMs: number
  }): Promise<void>
  listOrders(accountId: string): Promise<TestOrderRow[]>
  upsertBillingOrder?(input: {
    id: string
    accountId: string
    plan: string
    provider: string
    amountCents: number
    currency: string
    status: string
    createdAt: number
  }): Promise<void>
  updateBillingOrderStatus?(input: { id: string; status: string; fromStatus?: string }): Promise<void>
  getLatestSubscription(accountId: string): Promise<unknown>
}

interface TestCommerceContext {
  env?: unknown
  req: {
    url: string
    header(name: string): string | undefined
    query(name: string): string | undefined
    text(): Promise<string>
    json(): Promise<unknown>
  }
  header(name: string, value: string, options?: { append?: boolean }): void
  json(data: unknown, status?: number): Response
  text(data: string, status?: number): Response
  html(data: string, status?: number): Response | Promise<Response>
  redirect(location: string, status?: number): Response
}

async function loadKitCommerce(): Promise<{
  createD1AccountStore: (db: TestDb) => TestAccountStore
  registerCommerce: (
    app: {
      use(path: string, handler: unknown): void
      get(path: string, handler: (c: TestCommerceContext) => Promise<Response>): void
      post(path: string, handler: (c: TestCommerceContext) => Promise<Response>): void
      patch(path: string, handler: (c: TestCommerceContext) => Promise<Response>): void
    },
    config: {
      plans: ReadonlyArray<{
        id: string
        label: string
        mode: 'subscription' | 'one_time'
        amountCents: number
        priceEnvKey?: string
      }>
      accountStore?: TestAccountStore
    },
  ) => unknown
}> {
  const commerceUrl = pathToFileURL(
    resolve(resolveTemplatesDir(), '..', 'packages', 'kit', 'dist', 'commerce.js'),
  ).href
  return (await import(commerceUrl)) as ReturnType<typeof loadKitCommerce> extends Promise<infer R>
    ? R
    : never
}

const tempDirs: string[] = []
const originalAisaasHome = process.env.AISAAS_HOME_DIR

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

function makeMockExecutable(scriptBody: string): string {
  const binDir = makeTempDir('aisaas-v0217-bin-')
  const binPath = join(binDir, 'mock-wrangler.sh')
  writeFileSync(binPath, `#!/usr/bin/env bash\n${scriptBody}\n`, { mode: 0o755 })
  chmodSync(binPath, 0o755)
  return binPath
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function initGitRepoWithCommit(dir: string): string {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'qa@aisaas.test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'AISaaS QA'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# v0.2.17 test repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'ignore' })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (originalAisaasHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalAisaasHome
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.17 platform ticket fixes', () => {
  // -------------------------------------------------------------------------
  // 1. TK-d0f8149c5ad5 (P1 — packages/kit/src/commerce.ts)
  // -------------------------------------------------------------------------
  describe('TK-d0f8149c5ad5: commerce accountStore delegation & non-null OAuth display_name', () => {
    it('createD1AccountStore implements upsertOAuthProfile, upsertBillingOrder, and updateBillingOrderStatus and never writes NULL display_name', async () => {
      const { createD1AccountStore } = await loadKitCommerce()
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
      const DB: TestDb = {
        prepare(sql: string): TestStatement {
          const stmt = sqlite.prepare(sql)
          const makeBound = (args: unknown[]): TestStatement => ({
            bind(...nextArgs: unknown[]) {
              return makeBound(nextArgs)
            },
            run: async () => stmt.run(...(args as never[])),
            all: async () => ({ results: stmt.all(...(args as never[])) }),
            first: async <T>() => (stmt.get(...(args as never[])) as T | undefined) ?? null,
          })
          return makeBound([])
        },
        async batch(statements: TestStatement[]) {
          for (const s of statements) await s.run()
        },
      }

      try {
        const store = createD1AccountStore(DB)
        expect(typeof store.upsertOAuthProfile).toBe('function')
        expect(typeof store.upsertBillingOrder).toBe('function')
        expect(typeof store.updateBillingOrderStatus).toBe('function')

        await store.upsertOAuthProfile!({
          accountId: 'acct_1',
          email: 'user@example.com',
          displayName: '',
          avatarUrl: null,
          nowMs: 1000,
        })
        const p1 = await store.getProfile('acct_1')
        expect(p1?.display_name).toBe('')
        expect(p1?.email).toBe('user@example.com')

        // Subsequent OAuth login with real name populates empty display_name
        await store.upsertOAuthProfile!({
          accountId: 'acct_1',
          email: 'user@example.com',
          displayName: 'Grace Hopper',
          avatarUrl: 'https://img.example/g.png',
          nowMs: 2000,
        })
        const p2 = await store.getProfile('acct_1')
        expect(p2?.display_name).toBe('Grace Hopper')

        // Subsequent OAuth login with empty displayName preserves non-empty display_name
        await store.upsertOAuthProfile!({
          accountId: 'acct_1',
          email: 'user@example.com',
          displayName: '',
          avatarUrl: null,
          nowMs: 3000,
        })
        const p3 = await store.getProfile('acct_1')
        expect(p3?.display_name).toBe('Grace Hopper')

        await store.upsertBillingOrder!({
          id: 'ord_1',
          accountId: 'acct_1',
          plan: 'pro_monthly',
          provider: 'paddle',
          amountCents: 1900,
          currency: 'USD',
          status: 'pending',
          createdAt: 1000,
        })
        await store.upsertBillingOrder!({
          id: 'ord_1',
          accountId: 'acct_1',
          plan: 'pro_monthly',
          provider: 'paddle',
          amountCents: 1900,
          currency: 'USD',
          status: 'paid',
          createdAt: 1500,
        })
        await store.updateBillingOrderStatus!({
          id: 'ord_1',
          status: 'partially_refunded',
          fromStatus: 'paid',
        })
        const orders = await store.listOrders('acct_1')
        expect(orders).toEqual([
          {
            id: 'ord_1',
            account: 'acct_1',
            plan: 'pro_monthly',
            provider: 'paddle',
            amount_cents: 1900,
            currency: 'USD',
            status: 'partially_refunded',
            created_at: 1000,
          },
        ])
      } finally {
        sqlite.close()
      }
    })

    it('delegates Google OAuth callback and sandbox orders through custom accountStore without hitting raw account_profiles/billing_orders SQL', async () => {
      const { registerCommerce } = await loadKitCommerce()
      const sqlite = new DatabaseSync(':memory:')
      sqlite.exec(`
        CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
        CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
      `)
      const DB: TestDb = {
        prepare(sql: string): TestStatement {
          if (/account_profiles|billing_orders/i.test(sql)) {
            throw new Error(`Forbidden raw SQL executed against custom schema: ${sql}`)
          }
          const stmt = sqlite.prepare(sql)
          const makeBound = (args: unknown[]): TestStatement => ({
            bind(...nextArgs: unknown[]) {
              return makeBound(nextArgs)
            },
            run: async () => stmt.run(...(args as never[])),
            all: async () => ({ results: stmt.all(...(args as never[])) }),
            first: async <T>() => (stmt.get(...(args as never[])) as T | undefined) ?? null,
          })
          return makeBound([])
        },
        async batch(statements: TestStatement[]) {
          for (const s of statements) await s.run()
        },
      }

      const profiles = new Map<string, { email: string | null; displayName: string }>()
      const orders: Array<{ id: string; accountId: string; status: string }> = []
      const customStore: TestAccountStore = {
        async getSession(tokenHash, nowMs) {
          const row = sqlite
            .prepare(
              'SELECT account, pro FROM sessions JOIN accounts ON accounts.id=sessions.account WHERE sessions.id=? AND sessions.expires>?',
            )
            .get(tokenHash, nowMs) as { account: string; pro: number } | undefined
          return row ?? null
        },
        async deleteSession(tokenHash) {
          sqlite.prepare('DELETE FROM sessions WHERE id=?').run(tokenHash)
        },
        async hasAccount(accountId) {
          return Boolean(sqlite.prepare('SELECT id FROM accounts WHERE id=?').get(accountId))
        },
        async setPro(accountId, pro) {
          sqlite.prepare('UPDATE accounts SET pro=? WHERE id=?').run(pro ? 1 : 0, accountId)
        },
        async getProfile(accountId) {
          const p = profiles.get(accountId)
          if (!p) return null
          return {
            account: accountId,
            email: p.email,
            display_name: p.displayName,
            company_name: null,
            avatar_url: null,
            created_at: 1,
            updated_at: 1,
          }
        },
        async upsertProfile(accountId, patch) {
          const displayName = patch.displayName ?? ''
          profiles.set(accountId, { email: patch.existing?.email ?? null, displayName })
          return (await this.getProfile(accountId))!
        },
        async upsertOAuthProfile({ accountId, email, displayName }) {
          profiles.set(accountId, { email, displayName })
        },
        async listOrders(accountId) {
          return orders
            .filter((o) => o.accountId === accountId)
            .map((o) => ({
              id: o.id,
              account: o.accountId,
              plan: 'pro_monthly',
              provider: 'sandbox',
              amount_cents: 1900,
              currency: 'USD',
              status: o.status,
              created_at: 1,
            }))
        },
        async upsertBillingOrder({ id, accountId, status }) {
          orders.push({ id, accountId, status })
        },
        async getLatestSubscription() {
          return null
        },
      }

      const routes: Array<{
        method: string
        path: string
        handler: (c: TestCommerceContext) => Promise<Response>
      }> = []
      const app = {
        use(_path: string, _h: unknown) {},
        get(path: string, h: (c: TestCommerceContext) => Promise<Response>) {
          routes.push({ method: 'GET', path, handler: h })
        },
        post(path: string, h: (c: TestCommerceContext) => Promise<Response>) {
          routes.push({ method: 'POST', path, handler: h })
        },
        patch(path: string, h: (c: TestCommerceContext) => Promise<Response>) {
          routes.push({ method: 'PATCH', path, handler: h })
        },
      }
      const plans = [
        {
          id: 'pro_monthly',
          label: 'Pro Monthly',
          mode: 'subscription' as const,
          amountCents: 1900,
          priceEnvKey: 'PADDLE_PRICE_ID',
        },
      ]
      registerCommerce(app, { plans, accountStore: customStore })

      const dispatch = async (urlStr: string, init: RequestInit, env: Record<string, unknown>) => {
        const req = new Request(urlStr, init)
        const u = new URL(req.url)
        const headers = new Headers()
        const c: TestCommerceContext = {
          env,
          req: {
            url: req.url,
            header: (n) => req.headers.get(n) ?? undefined,
            query: (n) => u.searchParams.get(n) ?? undefined,
            text: () => req.text(),
            json: () => req.json(),
          },
          header(n, v, o) {
            if (o?.append) headers.append(n, v)
            else headers.set(n, v)
          },
          json: (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers }),
          text: (d, s = 200) => new Response(d, { status: s, headers }),
          html: (d, s = 200) => new Response(d, { status: s, headers }),
          redirect: (loc, s = 302) => {
            headers.set('Location', loc)
            return new Response(null, { status: s, headers })
          },
        }
        const matched = routes.find((r) => r.method === req.method && r.path === u.pathname)!
        return matched.handler(c)
      }

      try {
        vi.stubGlobal(
          'fetch',
          vi.fn(async (url: string) => {
            if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'tok' })
            return Response.json({ sub: 'sub-custom-1', email_verified: true, email: 'c@example.com' })
          }),
        )
        const env = {
          DB,
          ENVIRONMENT: 'sandbox',
          GOOGLE_CLIENT_ID: 'gid',
          GOOGLE_CLIENT_SECRET: 'gsec',
        }
        const startRes = await dispatch('https://app.example/api/auth/google', {}, env)
        const cookies = startRes.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join('; ')
        const state = new URL(startRes.headers.get('Location')!).searchParams.get('state')!
        const cbRes = await dispatch(
          `https://app.example/api/auth/google/callback?code=abc&state=${state}`,
          { headers: { cookie: cookies } },
          env,
        )
        expect(cbRes.status).toBe(302)
        const expectedAcct = createHash('sha256').update('google:sub-custom-1').digest('hex')
        expect(profiles.get(expectedAcct)).toEqual({ email: 'c@example.com', displayName: '' })

        const sessionCookie = cbRes.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join('; ')
        const actRes = await dispatch(
          'https://app.example/api/billing/sandbox-activate',
          { method: 'POST', headers: { cookie: sessionCookie } },
          env,
        )
        expect(actRes.status).toBe(200)
        expect(orders).toHaveLength(1)
        expect(orders[0]?.status).toBe('paid')
      } finally {
        sqlite.close()
      }
    })
  })

  // -------------------------------------------------------------------------
  // 2. TK-fd59d43f9711 (P3 — packages/cli/src/services/graph.ts)
  // -------------------------------------------------------------------------
  describe('TK-fd59d43f9711: AppGraph synthesizes managed @aisaaskit/kit/commerce routes & page_calls edges', () => {
    const EXPECTED_COMMERCE_ACTIONS: ReadonlyArray<[string, string]> = [
      ['action:auth_status', 'GET /api/auth/status'],
      ['action:auth_logout', 'POST /api/auth/logout'],
      ['action:auth_google', 'GET /api/auth/google'],
      ['action:auth_google_callback', 'GET /api/auth/google/callback'],
      ['action:account_me', 'GET /api/account/me'],
      ['action:account_profile', 'PATCH /api/account/profile'],
      ['action:billing_config', 'GET /api/billing/config'],
      ['action:billing_checkout', 'POST /api/billing/checkout'],
      ['action:billing_pay', 'GET /api/billing/pay'],
      ['action:billing_webhook', 'POST /api/billing/webhook'],
      ['action:billing_sandbox_activate', 'POST /api/billing/sandbox-activate'],
      ['action:billing_sandbox_refund', 'POST /api/billing/sandbox-refund'],
    ]

    it('synthesizes all 12 commerce routes for registerCommerce & createCommerce().register, skips explicit overrides without duplicates, and connects page_calls edges', () => {
      const dir = writeFiles(makeTempDir('aisaas-v0217-graph-commerce-'), {
        'aisaas.config.ts': "export default { projectId: 'commerce-graph-app' }\n",
        'server/commerce.ts': `import { createCommerce } from '@aisaaskit/kit/commerce'
const commerce = createCommerce({ plans: [] })
export function mountCommerce(app: any) {
  commerce.register(app)
}
`,
        'server/index.ts': `import { Hono } from 'hono'
import { mountCommerce } from './commerce'
const app = new Hono()
// Explicit custom override for /api/auth/status must NOT produce a duplicate node
app.get('/api/auth/status', (c) => c.json({ custom: true }))
app.post('/api/tool/run', (c) => c.json({ ok: true }))
mountCommerce(app)
export default app
`,
        'web/src/pages/login.astro': `<main><a href="/api/auth/google">Continue with Google</a></main>\n`,
        'web/src/pages/account.astro': `<main><script>fetch('/api/account/me'); fetch('/api/account/profile', { method: 'PATCH' }); fetch('/api/auth/logout', { method: 'POST' })</script></main>\n`,
        'web/src/pages/billing.astro': `<main><script src="/js/billing.js" defer></script></main>\n`,
        'public/js/billing.js': `fetch('/api/billing/config'); fetch('/api/billing/checkout', { method: 'POST' }); fetch('/api/billing/sandbox-activate', { method: 'POST' })\n`,
      })

      const graph = compileAppGraph(dir)
      const actionNodes = graph.nodes.filter((n) => n.kind === 'action')
      const actionIds = actionNodes.map((n) => n.id)
      // Zero duplicates
      expect(new Set(actionIds).size).toBe(actionIds.length)

      for (const [id, expectedHttp] of EXPECTED_COMMERCE_ACTIONS) {
        const node = actionNodes.find((n) => n.id === id)
        expect(node, `missing ${id}`).toBeDefined()
        expect(node?.meta.http).toBe(expectedHttp)
      }
      // Explicit /api/auth/status retains its explicit server/index.ts source
      expect(actionNodes.find((n) => n.id === 'action:auth_status')?.source.file).toBe('server/index.ts')
      // Synthesized routes point to server/commerce.ts `.register(app)` call site
      expect(actionNodes.find((n) => n.id === 'action:billing_checkout')?.source.file).toBe('server/commerce.ts')

      const pageCalls = (pageId: string) =>
        graph.edges
          .filter((e) => e.from === pageId && e.kind === 'page_calls')
          .map((e) => e.to)
          .sort()

      expect(pageCalls('page:/login')).toEqual(['action:auth_google'])
      expect(pageCalls('page:/account')).toEqual([
        'action:account_me',
        'action:account_profile',
        'action:auth_logout',
      ])
      expect(pageCalls('page:/billing')).toEqual([
        'action:billing_checkout',
        'action:billing_config',
        'action:billing_sandbox_activate',
      ])
    })

    it('produces zero REFERENCED_ACTION_REMOVED breaking changes when migrating explicit routes to registerCommerce and ignores type-only/commented imports', () => {
      const beforeDir = writeFiles(makeTempDir('aisaas-v0217-graph-before-'), {
        'aisaas.config.ts': "export default { projectId: 'migrate-demo' }\n",
        'server/index.ts': `import { Hono } from 'hono'
const app = new Hono()
app.get('/api/auth/status', h)
app.post('/api/auth/logout', h)
app.get('/api/auth/google', h)
app.get('/api/auth/google/callback', h)
app.get('/api/account/me', h)
app.patch('/api/account/profile', h)
app.get('/api/billing/config', h)
app.post('/api/billing/checkout', h)
app.get('/api/billing/pay', h)
app.post('/api/billing/webhook', h)
app.post('/api/billing/sandbox-activate', h)
app.post('/api/billing/sandbox-refund', h)
`,
        'web/src/pages/billing.astro': `<script>fetch('/api/billing/checkout', { method: 'POST' })</script>\n`,
      })

      const afterDir = writeFiles(makeTempDir('aisaas-v0217-graph-after-'), {
        'aisaas.config.ts': "export default { projectId: 'migrate-demo' }\n",
        'server/index.ts': `import { Hono } from 'hono'
import { registerCommerce } from '@aisaaskit/kit/commerce'
const app = new Hono()
registerCommerce(app, { plans: [] })
`,
        'web/src/pages/billing.astro': `<script>fetch('/api/billing/checkout', { method: 'POST' })</script>\n`,
      })

      const diff = diffAppGraphs(compileAppGraph(beforeDir), compileAppGraph(afterDir))
      expect(diff.has_breaking).toBe(false)
      expect(diff.removed_nodes).toEqual([])
      expect(diff.removed_edges).toEqual([])

      // Type-only or commented-out imports must NOT synthesize routes
      const typeOnlyDir = writeFiles(makeTempDir('aisaas-v0217-graph-typeonly-'), {
        'aisaas.config.ts': "export default { projectId: 'type-only-demo' }\n",
        'server/index.ts': `import type { PlanDefinition } from '@aisaaskit/kit/commerce'
// import { registerCommerce } from '@aisaaskit/kit/commerce'
// registerCommerce(app, { plans: [] })
export const plans: PlanDefinition[] = []
`,
      })
      const typeOnlyGraph = compileAppGraph(typeOnlyDir)
      expect(typeOnlyGraph.nodes.filter((n) => n.kind === 'action')).toEqual([])
    })
  })

  // -------------------------------------------------------------------------
  // 3. TK-64e07ca1f5e9 (P2 — packages/cli/src/services/app.ts)
  // -------------------------------------------------------------------------
  describe('TK-64e07ca1f5e9: SQLite table-rebuild RENAME TO tracking & A4 non-destructive ALTER TABLE tip', () => {
    it('transfers columns and indexes across DROP TABLE + ALTER TABLE RENAME TO in single-file and multi-file migrations', async () => {
      // 1. Direct parser verification for both SQLite rebuild patterns
      const singleFileRebuild = extractSqlSchemaObjects(`
        CREATE TABLE paddle_subscriptions (
          subscription_id TEXT PRIMARY KEY,
          account TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE paddle_subscriptions_v2 (
          subscription_id TEXT PRIMARY KEY,
          account TEXT NOT NULL,
          customer_id TEXT,
          price_id TEXT,
          plan TEXT NOT NULL DEFAULT 'pro_monthly',
          status TEXT NOT NULL,
          current_period_end TEXT,
          updated_at TEXT NOT NULL
        );
        DROP TABLE IF EXISTS paddle_subscriptions;
        ALTER TABLE paddle_subscriptions_v2 RENAME TO paddle_subscriptions;
        CREATE INDEX idx_paddle_subscriptions_account ON paddle_subscriptions (account, status);
      `)
      expect(singleFileRebuild.tables).toEqual(['paddle_subscriptions'])
      expect(singleFileRebuild.table_columns.paddle_subscriptions).toEqual([
        'account',
        'current_period_end',
        'customer_id',
        'plan',
        'price_id',
        'status',
        'subscription_id',
        'updated_at',
      ])

      // 2. Multi-file project migration rebuild passes auditTemplateMigrationDrift with zero false missing columns
      const root = makeTempDir('aisaas-v0217-rebuild-')
      const appDir = join(root, 'rebuild-app')
      const initRes = await runCli([
        'project',
        'init',
        'Rebuild App',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Replace 0004_user_center.sql with an older partial table + 0006_rebuild_user_center.sql using table-rebuild
      writeFileSync(
        join(appDir, 'database', 'migrations', '0004_user_center.sql'),
        `CREATE TABLE account_profiles (
  account TEXT PRIMARY KEY,
  email TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE billing_orders (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  plan TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`,
        'utf8',
      )
      writeFileSync(
        join(appDir, 'database', 'migrations', '0006_rebuild_user_center.sql'),
        `CREATE TABLE account_profiles_v2 (
  account TEXT PRIMARY KEY,
  email TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  company_name TEXT,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
DROP TABLE account_profiles;
ALTER TABLE account_profiles_v2 RENAME TO account_profiles;

ALTER TABLE billing_orders RENAME TO billing_orders_old;
CREATE TABLE billing_orders (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  plan TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'paddle',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
DROP TABLE IF EXISTS billing_orders_old;
CREATE INDEX IF NOT EXISTS idx_billing_orders_account_created ON billing_orders (account, created_at DESC);
`,
        'utf8',
      )

      const cleanAudit = auditTemplateMigrationDrift(appDir)
      expect(cleanAudit.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
      expect(cleanAudit.changed_template_schema_objects).toEqual({
        changed_tables: [],
        changed_indexes: [],
      })
      expect(cleanAudit.drifted_template_migrations).toEqual([])

      // 3. When real schema drift exists, app.upgrade notice includes tip recommending ALTER TABLE ... ADD COLUMN for A4 DROP TABLE gates
      rmSync(join(appDir, 'database', 'migrations', '0006_rebuild_user_center.sql'))
      const upgradeRes = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'])
      expect(upgradeRes.exitCode).toBe(EXIT_CODES.OK)
      const upgradeOut = JSON.parse(upgradeRes.stdout) as { notices: string[] }
      const driftNotice = upgradeOut.notices.find((n) => n.includes('Template schema drift detected'))
      expect(driftNotice).toBeDefined()
      expect(driftNotice).toContain('ALTER TABLE ... ADD COLUMN')
      expect(driftNotice).toContain('A4')
      expect(driftNotice).toContain('DROP TABLE')
    })
  })

  // -------------------------------------------------------------------------
  // 4. TK-280a5fdad6a5 (P3 — packages/cli/src/services/env.ts)
  // -------------------------------------------------------------------------
  describe('TK-280a5fdad6a5: env.diff required_any primary Paddle price aliases & optional secondary plan price IDs', () => {
    it('passes in_sync when either PADDLE_MONTHLY_PRICE_ID or PADDLE_PRICE_ID is configured and reports secondary price IDs in optional_missing_keys', async () => {
      const dir = writeFiles(makeTempDir('aisaas-v0217-env-diff-'), {
        'wrangler.jsonc': JSON.stringify({
          name: 'billing-diff-app',
          vars: { ENVIRONMENT: 'local' },
          env: {
            sandbox: {
              name: 'billing-diff-app-sandbox',
              vars: { ENVIRONMENT: 'sandbox', PADDLE_ENV: 'sandbox' },
            },
          },
        }),
        '.env.example': [
          'ENVIRONMENT=sandbox',
          'PADDLE_ENV=sandbox',
          'PADDLE_API_KEY=',
          'PADDLE_CLIENT_TOKEN=',
          'PADDLE_WEBHOOK_SECRET=',
          'PADDLE_PRICE_ID=',
          'PADDLE_MONTHLY_PRICE_ID=',
          'PADDLE_LIFETIME_PRICE_ID=',
          'PADDLE_PACK_200_PRICE_ID=',
          'PADDLE_ONE_OFF_PRICE_ID=',
          '',
        ].join('\n'),
        '.env.sandbox': [
          'PADDLE_API_KEY=pdl_sdbx_apikey_123456',
          'PADDLE_CLIENT_TOKEN=test_tok_123456',
          'PADDLE_WEBHOOK_SECRET=pdl_ntfset_123456',
          'PADDLE_MONTHLY_PRICE_ID=pri_01monthly',
          '',
        ].join('\n'),
      })

      // 1. Configured PADDLE_MONTHLY_PRICE_ID only -> in_sync: true!
      const monthlyRes = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', dir, '--json'])
      expect(monthlyRes.exitCode).toBe(EXIT_CODES.OK)
      const monthlyOut = JSON.parse(monthlyRes.stdout) as {
        verdict: string
        data: {
          in_sync: boolean
          missing_keys: string[]
          optional_keys: string[]
          optional_missing_keys: string[]
          required_any: Array<{
            keys: string[]
            declared_keys: string[]
            satisfied: boolean
            satisfied_by: string[]
          }>
        }
      }
      expect(monthlyOut.verdict).toBe('passed')
      expect(monthlyOut.data.in_sync).toBe(true)
      expect(monthlyOut.data.missing_keys).toEqual([])
      expect(monthlyOut.data.optional_keys).toEqual([
        'PADDLE_LIFETIME_PRICE_ID',
        'PADDLE_ONE_OFF_PRICE_ID',
        'PADDLE_PACK_200_PRICE_ID',
      ])
      expect(monthlyOut.data.optional_missing_keys).toEqual([
        'PADDLE_LIFETIME_PRICE_ID',
        'PADDLE_ONE_OFF_PRICE_ID',
        'PADDLE_PACK_200_PRICE_ID',
      ])
      expect(monthlyOut.data.required_any).toEqual([
        {
          keys: ['PADDLE_MONTHLY_PRICE_ID', 'PADDLE_PRICE_ID'],
          declared_keys: ['PADDLE_MONTHLY_PRICE_ID', 'PADDLE_PRICE_ID'],
          satisfied: true,
          satisfied_by: ['PADDLE_MONTHLY_PRICE_ID'],
        },
      ])

      // 2. Configured legacy PADDLE_PRICE_ID only -> also in_sync: true!
      writeFileSync(
        join(dir, '.env.sandbox'),
        [
          'PADDLE_API_KEY=pdl_sdbx_apikey_123456',
          'PADDLE_CLIENT_TOKEN=test_tok_123456',
          'PADDLE_WEBHOOK_SECRET=pdl_ntfset_123456',
          'PADDLE_PRICE_ID=pri_01legacy',
          '',
        ].join('\n'),
        'utf8',
      )
      const legacyRes = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', dir, '--json'])
      const legacyOut = JSON.parse(legacyRes.stdout) as typeof monthlyOut
      expect(legacyOut.data.in_sync).toBe(true)
      expect(legacyOut.data.missing_keys).toEqual([])
      expect(legacyOut.data.required_any[0]?.satisfied).toBe(true)
      expect(legacyOut.data.required_any[0]?.satisfied_by).toEqual(['PADDLE_PRICE_ID'])

      // 3. Neither PADDLE_MONTHLY_PRICE_ID nor PADDLE_PRICE_ID configured (only secondary lifetime configured) -> in_sync: false!
      writeFileSync(
        join(dir, '.env.sandbox'),
        [
          'PADDLE_API_KEY=pdl_sdbx_apikey_123456',
          'PADDLE_CLIENT_TOKEN=test_tok_123456',
          'PADDLE_WEBHOOK_SECRET=pdl_ntfset_123456',
          'PADDLE_LIFETIME_PRICE_ID=pri_01life',
          '',
        ].join('\n'),
        'utf8',
      )
      const missingPrimaryRes = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', dir, '--json'])
      const missingPrimaryOut = JSON.parse(missingPrimaryRes.stdout) as typeof monthlyOut
      expect(missingPrimaryOut.verdict).toBe('failed')
      expect(missingPrimaryOut.data.in_sync).toBe(false)
      expect(missingPrimaryOut.data.required_any[0]?.satisfied).toBe(false)
      expect(missingPrimaryOut.data.missing_keys).toEqual([
        'PADDLE_MONTHLY_PRICE_ID',
        'PADDLE_PRICE_ID',
      ])
      expect(missingPrimaryOut.data.optional_missing_keys).toEqual([
        'PADDLE_ONE_OFF_PRICE_ID',
        'PADDLE_PACK_200_PRICE_ID',
      ])
    })
  })

  // -------------------------------------------------------------------------
  // 5. TK-99ecd7f6ccf6 (P3 — packages/cli/src/services/qa.ts)
  // -------------------------------------------------------------------------
  describe('TK-99ecd7f6ccf6: qa.walkthrough --before-click ANSI stripping, single-line reasons, and before_click_summary', () => {
    it('strips ANSI escape codes, truncates multi-line Playwright Call log errors to first line, and outputs before_click_summary', async () => {
      const ansiError =
        "\x1b[2mTimeoutError: locator.waitFor: Timeout 1500ms exceeded.\x1b[22m\nCall log:\n  \x1b[2m- waiting for locator('#run-demo').first() to be visible\x1b[22m\n"
      expect(sanitizeBeforeClickErrorReason(ansiError)).toBe(
        'TimeoutError: locator.waitFor: Timeout 1500ms exceeded.',
      )

      const summary = summarizeBeforeClickActions(
        ['#demo-btn'],
        [
          { route: '/', selector: '#demo-btn', clicked: true, elapsed_ms: 12 },
          { route: '/pricing', selector: '#demo-btn', clicked: false, elapsed_ms: 50, reason: 'not_visible' },
          { route: '/about', selector: '#demo-btn', clicked: false, elapsed_ms: 49, reason: 'not_visible' },
        ],
      )
      expect(summary).toEqual({
        selectors: ['#demo-btn'],
        total_attempts: 3,
        clicked: 1,
        skipped: 2,
        clicked_routes: ['/'],
        skipped_routes: ['/pricing', '/about'],
      })

      // End-to-end runPlaywrightWalkthrough + CLI walkthrough check
      const tempDir = makeTempDir('aisaas-v0217-qa-bc-')
      const screenshotDir = join(tempDir, 'shots')
      let currentRoute = '/'
      const mockPage = {
        on() {},
        async addInitScript() {},
        async goto(url: string) {
          currentRoute = new URL(url).pathname
          return { status: () => 200 }
        },
        async waitForLoadState() {},
        locator(sel: string) {
          const route = currentRoute
          const target = {
            first() {
              return target
            },
            async waitFor() {
              if (route !== '/' && sel === '#demo-btn') {
                throw new Error(ansiError)
              }
            },
            async click() {
              if (sel === '#intercepted-btn') {
                throw new Error(
                  '\x1b[31mTimeoutError: locator.click: Timeout 1500ms exceeded.\x1b[39m\nCall log:\n  - element is obscured by modal',
                )
              }
            },
          }
          return target
        },
        async waitForTimeout() {},
        async evaluate() {
          return 0
        },
        async screenshot(opts: { path: string }) {
          writeFileSync(opts.path, Buffer.from('png'))
        },
        async content() {
          return '<html><head><link rel="icon" href="/favicon.svg" /></head><body></body></html>'
        },
      }
      const pwRes = await runPlaywrightWalkthrough({
        url: 'https://example.com/',
        screenshotDir,
        extraPaths: ['/pricing', '/account'],
        beforeClick: ['#demo-btn', '#intercepted-btn'],
        beforeWaitMs: 0,
        playwrightLoader: async () => ({
          chromium: {
            async launch() {
              return {
                async newContext() {
                  return {
                    async newPage() {
                      return mockPage
                    },
                    async close() {},
                  }
                },
                async close() {},
              }
            },
          },
        }),
      })
      expect(pwRes.available).toBe(true)
      if (!pwRes.available) return
      expect(pwRes.before_click_actions).toHaveLength(6)
      for (const action of pwRes.before_click_actions ?? []) {
        if (action.reason) {
          expect(action.reason).not.toMatch(/\x1b\[[0-9;]*m/)
          expect(action.reason).not.toContain('\n')
          expect(action.reason).not.toContain('Call log:')
        }
      }
      expect(
        pwRes.before_click_actions?.find((a) => a.route === '/pricing' && a.selector === '#demo-btn')?.reason,
      ).toBe('not_visible_or_not_found: TimeoutError: locator.waitFor: Timeout 1500ms exceeded.')
      expect(
        pwRes.before_click_actions?.find((a) => a.route === '/' && a.selector === '#intercepted-btn')?.reason,
      ).toBe('TimeoutError: locator.click: Timeout 1500ms exceeded.')
      expect(pwRes.before_click_summary).toEqual({
        selectors: ['#demo-btn', '#intercepted-btn'],
        total_attempts: 6,
        clicked: 1,
        skipped: 5,
        clicked_routes: ['/'],
        skipped_routes: ['/', '/pricing', '/account'],
      })

      // CLI output also exposes before_click_summary
      const mockPwFile = join(tempDir, 'mock-pw.cjs')
      writeFileSync(
        mockPwFile,
        `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      return {
        async newContext() {
          return {
            async newPage() {
              let route = '/';
              return {
                on() {},
                async addInitScript() {},
                async setViewportSize() {},
                async goto(u) { route = new URL(u).pathname; return { status: () => 200 }; },
                async waitForLoadState() {},
                locator() {
                  const t = {
                    first() { return t; },
                    async waitFor() {
                      if (route !== '/') throw new Error('\\x1b[2mTimeoutError: waiting for #cta\\x1b[22m\\nCall log:\\n  - hidden');
                    },
                    async click() {},
                  };
                  return t;
                },
                async waitForTimeout() {},
                async evaluate() { return 0; },
                async screenshot(o) { fs.writeFileSync(o.path, Buffer.from('png')); },
                async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head><body></body></html>'; },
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
      const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
      const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(
          `<!doctype html><html><head><link rel="icon" href="/favicon.svg" /><title>Before Click Summary Test</title><link rel="canonical" href="http://127.0.0.1/" /></head><body><h1>Demo</h1><p>${words}</p></body></html>`,
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      try {
        await withEnv({ AISAAS_PLAYWRIGHT_PATH: mockPwFile }, async () => {
          const cliRes = await runCli([
            'project', 'qa',
            'walkthrough',
            '--dir',
            join(resolveTemplatesDir(), 'tool-first'),
            '--url',
            baseUrl,
            '--browser',
            '--all-pages',
            '--screenshot-dir',
            join(tempDir, 'cli-shots'),
            '--before-click',
            '#cta',
            '--before-wait-ms',
            '0',
            '--json',
          ])
          expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
          const out = JSON.parse(cliRes.stdout)
          expect(out.data.before_click_summary).toMatchObject({
            selectors: ['#cta'],
            clicked: 1,
            clicked_routes: ['/'],
          })
          expect(out.data.before_click_summary.skipped).toBeGreaterThan(0)
          expect(out.data.before_click_summary.skipped_routes).not.toContain('/')
          for (const n of out.notices as string[]) {
            expect(n).not.toMatch(/\x1b\[[0-9;]*m/)
            expect(n).not.toContain('Call log:')
          }
        })
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  // -------------------------------------------------------------------------
  // 6. TK-31feb764b479 (P3 — packages/cli/src/services/growth.ts)
  // -------------------------------------------------------------------------
  describe('TK-31feb764b479: growth.change.log defaults deployed_at to matched release deployed_at || created_at', () => {
    it('uses release deployed_at or created_at for auto-read and explicit --release-id/--deploy-id unless --deployed-at overrides', async () => {
      const repoDir = makeTempDir('aisaas-v0217-growth-chg-')
      const fakeHome = makeTempDir('aisaas-v0217-home-')
      process.env.AISAAS_HOME_DIR = fakeHome
      initGitRepoWithCommit(repoDir)

      mkdirSync(join(repoDir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(
        join(repoDir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-prod-created-only',
            project_id: 'chaos',
            env: 'production',
            commit_sha: '1111111aaaaaaa',
            created_at: '2026-12-19T06:15:00.000Z',
          },
          {
            release_id: 'rel-prod-latest',
            project_id: 'chaos',
            env: 'production',
            commit_sha: '2222222bbbbbbb',
            deployed_at: '2026-12-20T14:00:00.000Z',
          },
        ]),
        'utf8',
      )

      // 1. Auto-read latest production release -> uses its deployed_at ('2026-12-20T14:00:00.000Z')
      const autoRes = await runCli([
        'growth',
        'change',
        'log',
        '--project',
        'chaos',
        '--dir',
        repoDir,
        '--env',
        'production',
        '--summary',
        'Auto release timestamp',
        '--dry-run',
        '--json',
      ])
      expect(autoRes.exitCode).toBe(EXIT_CODES.OK)
      const autoPayload = JSON.parse(autoRes.stdout).data.payload as Record<string, unknown>
      expect(autoPayload.release_id).toBe('rel-prod-latest')
      expect(autoPayload.deployed_at).toBe('2026-12-20T14:00:00.000Z')

      // 2. Explicit --deploy-id matching older record with only created_at -> uses created_at ('2026-12-19T06:15:00.000Z')
      const createdFallbackRes = await runCli([
        'growth',
        'change',
        'log',
        '--project',
        'chaos',
        '--dir',
        repoDir,
        '--env',
        'production',
        '--summary',
        'Backfill older release change',
        '--deploy-id',
        'rel-prod-created-only',
        '--dry-run',
        '--json',
      ])
      expect(createdFallbackRes.exitCode).toBe(EXIT_CODES.OK)
      const createdPayload = JSON.parse(createdFallbackRes.stdout).data.payload as Record<string, unknown>
      expect(createdPayload.release_id).toBe('rel-prod-created-only')
      expect(createdPayload.deployed_at).toBe('2026-12-19T06:15:00.000Z')

      // 3. Explicit --deployed-at overrides matched release timestamp
      const overrideRes = await runCli([
        'growth',
        'change',
        'log',
        '--project',
        'chaos',
        '--dir',
        repoDir,
        '--env',
        'production',
        '--summary',
        'Explicit timestamp override',
        '--deployed-at',
        '2026-12-21T09:45:00.000Z',
        '--dry-run',
        '--json',
      ])
      expect(overrideRes.exitCode).toBe(EXIT_CODES.OK)
      const overridePayload = JSON.parse(overrideRes.stdout).data.payload as Record<string, unknown>
      expect(overridePayload.release_id).toBe('rel-prod-latest')
      expect(overridePayload.deployed_at).toBe('2026-12-21T09:45:00.000Z')
    })
  })

  // -------------------------------------------------------------------------
  // 7. TK-bf1b409c94a0 (P3 — packages/cli/src/services/deploy.ts)
  // -------------------------------------------------------------------------
  describe('TK-bf1b409c94a0: deploy.releases --remote per-deployment reconciliation & window_drift_detected', () => {
    it('annotates remote_deployments with recorded & matched_release_id across local + Dashboard ledgers and flags window_drift_detected even when head matches', async () => {
      const appDir = makeTempDir('aisaas-v0217-deploy-rel-')
      const initRes = await runCli([
        'project',
        'init',
        'Window Drift App',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const mockDeployments = [
        {
          id: 'dep-1',
          created_on: '2026-12-19T10:00:00.000Z',
          author_email: 'dev@example.com',
          source: 'wrangler',
          versions: [{ version_id: '11111111-1111-4111-8111-111111111111', percentage: 100 }],
        },
        {
          id: 'dep-2-manual',
          created_on: '2026-12-20T10:00:00.000Z',
          author_email: 'hotfix@example.com',
          source: 'wrangler',
          versions: [{ version_id: '22222222-2222-4222-8222-222222222222', percentage: 100 }],
        },
        {
          id: 'dep-3-head',
          created_on: '2026-12-21T10:00:00.000Z',
          author_email: 'ci@example.com',
          source: 'wrangler',
          versions: [{ version_id: '33333333-3333-4333-8333-333333333333', percentage: 100 }],
        },
      ]
      const mockWrangler = makeMockExecutable(`cat <<'EOF'\n${JSON.stringify(mockDeployments)}\nEOF`)

      // Local ledger records dep-3-head; Dashboard ledger records dep-1; dep-2-manual is unrecorded!
      mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(
        join(appDir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-local-head',
            project_id: 'window-drift-app',
            env: 'sandbox',
            commit_sha: 'abcdef1',
            artifact_digest: 'sha256:head',
            provider_version_id: '33333333-3333-4333-8333-333333333333',
            deployed_at: '2026-12-21T10:00:05.000Z',
          },
        ]),
        'utf8',
      )

      const dashServer = createServer((req, res) => {
        if (req.url?.includes('/releases')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              releases: [
                {
                  release_id: 'rel-dash-initial',
                  project_id: 'window-drift-app',
                  env: 'sandbox',
                  commit_sha: '1234567',
                  artifact_digest: 'sha256:init',
                  provider_version_id: '11111111-1111-4111-8111-111111111111',
                  deployed_at: '2026-12-19T10:00:05.000Z',
                },
              ],
            }),
          )
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise<void>((r) => dashServer.listen(0, '127.0.0.1', () => r()))
      const dashUrl = `http://127.0.0.1:${(dashServer.address() as AddressInfo).port}`

      try {
        await withEnv({ AISAAS_WRANGLER_BIN: mockWrangler }, async () => {
          // 1. Head matches (in_sync: true, drift_detected: false) while dep-2-manual is unrecorded -> window_drift_detected: true + warning notice
          const res = await runCli([
            'project', 'deploy',
            'releases',
            '--env',
            'sandbox',
            '--project',
            'window-drift-app',
            '--url',
            dashUrl,
            '--token',
            'tok-123',
            '--remote',
            '--dir',
            appDir,
            '--json',
          ])
          expect(res.exitCode).toBe(EXIT_CODES.OK)
          const out = JSON.parse(res.stdout) as {
            notices: string[]
            data: {
              in_sync: boolean | null
              drift_detected: boolean
              window_drift_detected: boolean
              unrecorded_remote_count: number
              unrecorded_remote_deployments: string[]
              remote_deployments: Array<{
                id: string
                version_id: string | null
                recorded: boolean
                matched_release_id: string | null
              }>
            }
          }
          expect(out.data.in_sync).toBe(true)
          expect(out.data.drift_detected).toBe(false)
          expect(out.data.window_drift_detected).toBe(true)
          expect(out.data.unrecorded_remote_count).toBe(1)
          expect(out.data.unrecorded_remote_deployments).toEqual([
            '22222222-2222-4222-8222-222222222222',
          ])
          expect(out.data.remote_deployments).toEqual([
            expect.objectContaining({
              id: 'dep-3-head',
              recorded: true,
              matched_release_id: 'rel-local-head',
            }),
            expect.objectContaining({
              id: 'dep-2-manual',
              recorded: false,
              matched_release_id: null,
            }),
            expect.objectContaining({
              id: 'dep-1',
              recorded: true,
              matched_release_id: 'rel-dash-initial',
            }),
          ])
          expect(
            out.notices.some(
              (n) =>
                n.includes('Window drift warning') &&
                n.includes('22222222-2222-4222-8222-222222222222'),
            ),
          ).toBe(true)

          // 2. Once dep-2-manual is also recorded in local releases.json -> window_drift_detected: false, count: 0
          writeFileSync(
            join(appDir, '.aisaas', 'state', 'releases.json'),
            JSON.stringify([
              {
                release_id: 'rel-local-hotfix',
                project_id: 'window-drift-app',
                env: 'sandbox',
                commit_sha: '9999999',
                artifact_digest: 'sha256:hotfix',
                provider_version_id: '22222222-2222-4222-8222-222222222222',
                deployed_at: '2026-12-20T10:00:05.000Z',
              },
              {
                release_id: 'rel-local-head',
                project_id: 'window-drift-app',
                env: 'sandbox',
                commit_sha: 'abcdef1',
                artifact_digest: 'sha256:head',
                provider_version_id: '33333333-3333-4333-8333-333333333333',
                deployed_at: '2026-12-21T10:00:05.000Z',
              },
            ]),
            'utf8',
          )
          const cleanRes = await runCli([
            'project', 'deploy',
            'releases',
            '--env',
            'sandbox',
            '--project',
            'window-drift-app',
            '--url',
            dashUrl,
            '--token',
            'tok-123',
            '--remote',
            '--dir',
            appDir,
            '--json',
          ])
          const cleanOut = JSON.parse(cleanRes.stdout) as typeof out
          expect(cleanOut.data.in_sync).toBe(true)
          expect(cleanOut.data.drift_detected).toBe(false)
          expect(cleanOut.data.window_drift_detected).toBe(false)
          expect(cleanOut.data.unrecorded_remote_count).toBe(0)
          expect(cleanOut.data.unrecorded_remote_deployments).toEqual([])
          expect(cleanOut.notices.some((n) => n.includes('Window drift warning'))).toBe(false)
        })
      } finally {
        await new Promise<void>((r) => dashServer.close(() => r()))
      }
    })
  })
})
