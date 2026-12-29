import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { registerCommerce, type CommerceApp, type CommerceContext, type CommerceDb } from '../../../kit/dist/commerce.js'
import {
  createCommerceCreditsHooks,
  createCreditsLedger,
  createSqlCreditsLedgerStore,
} from '../../../kit/dist/credits.js'
import { stripJsCommentsPreservingLines } from '../core/js-lexer.js'
import { runCli } from '../index.js'
import { capabilityReport, probeCapabilities } from '../services/project/capabilities/index.js'
import {
  autoDetectBillingConfig,
  buildSyntheticSessionSql,
  runCreditsLedgerBillingSuite,
  runEntitlementBillingSuite,
} from '../services/project/qa-billing.js'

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

describe('qa billing @aisaaskit/kit/commerce auto-detection & session seeding', () => {
  it('auto-detects kit_commerce mode, mp cookie, /api/billing/webhook, and pack amountCents', () => {
    const dir = makeTempDir('aisaas-qa-billing-kit-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
    writeFileSync(
      join(dir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'listvaro',
        d1_databases: [{ binding: 'DB', database_name: 'listvaro-local-db', migrations_dir: 'database/migrations' }],
      }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'server', 'commerce.ts'),
      `import { createCommerce } from '@aisaaskit/kit/commerce'
export const COMMERCE_PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 1900, credits: 500 },
  { id: 'credits_pack', mode: 'one_time', amountCents: 2400, credits: 500 },
]
export const commerce = createCommerce({ plans: COMMERCE_PLANS })
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'server', 'credits-routes.ts'),
      `app.get('/api/credits', h); app.all('/api/credits/checkout', h);`,
      'utf8',
    )

    const detected = autoDetectBillingConfig(dir)
    expect(detected.commerce_mode).toBe('kit_commerce')
    expect(detected.cookie_name).toBe('mp')
    expect(detected.session_hash_mode).toBe('raw_sha256')
    expect(detected.credits_path).toBe('/api/credits')
    expect(detected.checkout_path).toBe('/api/credits/checkout')
    expect(detected.webhook_path).toBe('/api/billing/webhook')
    expect(detected.partial_refund_minor_cents).toBe(1200)
  })

  it('preserves legacy detection for users/sessions + /api/paddle/pro-webhook apps', () => {
    const dir = makeTempDir('aisaas-qa-billing-legacy-')
    mkdirSync(join(dir, 'worker'), { recursive: true })
    writeFileSync(
      join(dir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'dtcshield',
        d1_databases: [{ binding: 'DB', database_name: 'dtcshield-db' }],
      }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'worker', 'index.ts'),
      `const SESSION_COOKIE_NAME = 'dtc_session'
const CREDITS_PACK_PRICE_CENTS = 2900
app.get('/api/credits', h)
app.post('/api/pro/credits-checkout', h)
app.post('/api/paddle/pro-webhook', h)`,
      'utf8',
    )

    const detected = autoDetectBillingConfig(dir)
    expect(detected.commerce_mode).toBe('legacy')
    expect(detected.cookie_name).toBe('dtc_session')
    expect(detected.session_hash_mode).toBe('prefixed_session_sha256')
    expect(detected.webhook_path).toBe('/api/paddle/pro-webhook')
    expect(detected.partial_refund_minor_cents).toBe(1450)
  })

  it('builds kit/commerce session SQL with raw SHA-256 token and epoch ms expires', () => {
    const token = 'b'.repeat(64)
    const expectedHash = createHash('sha256').update(token).digest('hex')
    const nowMs = 1_700_000_000_000
    const sql = buildSyntheticSessionSql(
      {
        tables: new Set(['accounts', 'sessions']),
        sessionColumns: new Set(['id', 'account', 'expires']),
      },
      'acct_sbx_1',
      token,
      nowMs,
    )
    expect(sql).toContain(`INSERT INTO accounts(id, pro) VALUES('acct_sbx_1', 0);`)
    expect(sql).toContain(
      `INSERT INTO sessions(id, account, expires) VALUES('${expectedHash}', 'acct_sbx_1', ${nowMs + 86_400_000});`,
    )
  })

  it('builds legacy users/sessions SQL with session:-prefixed SHA-256 token', () => {
    const token = 'b'.repeat(64)
    const expectedHash = createHash('sha256').update(`session:${token}`).digest('hex')
    const nowMs = 1_700_000_000_000
    const sql = buildSyntheticSessionSql(
      {
        tables: new Set(['users', 'sessions']),
        sessionColumns: new Set(['token_hash', 'user_id', 'created_at', 'expires_at']),
      },
      'user_sbx_1',
      token,
      nowMs,
    )
    expect(sql).toContain(`INSERT INTO users(id, provider, provider_subject`)
    expect(sql).toContain(`INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES('${expectedHash}', 'user_sbx_1'`)
  })

  it('branches default tool-first apps without credits capability to entitlement suite (not credits ledger)', async () => {
    const dir = makeTempDir('aisaas-qa-billing-entitlement-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(dir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'barcodelabelkit',
        d1_databases: [{ binding: 'DB', database_name: 'barcodelabelkit-db', migrations_dir: 'database/migrations' }],
      }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      `export const aisaasConfig = {
  projectId: 'barcodelabelkit',
  capabilities: ['analytics', 'seo', 'auth', 'billing'],
} as const
`,
      'utf8',
    )
    writeFileSync(
      join(dir, '.aisaas', 'profile.yaml'),
      `project_id: barcodelabelkit\ncapabilities: [analytics, seo, auth, billing]\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'server', 'commerce.ts'),
      `import { createCommerce } from '@aisaaskit/kit/commerce'
/**
 * Customize prices, add credit packs (\`grantsPro: false\`, \`credits\`), etc.
 */
export const COMMERCE_PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 1900, priceEnvKeys: ['PADDLE_MONTHLY_PRICE_ID'] },
  { id: 'lifetime', mode: 'one_time', amountCents: 4900, priceEnvKeys: ['PADDLE_LIFETIME_PRICE_ID'] },
]
export const commerce = createCommerce({ plans: COMMERCE_PLANS })
`,
      'utf8',
    )

    const detected = autoDetectBillingConfig(dir)
    expect(detected.commerce_mode).toBe('kit_commerce')
    expect(detected.credits_enabled).toBe(false)
    expect(detected.billing_suite).toBe('entitlement')
    expect(detected.has_lifetime_plan).toBe(true)
    expect(detected.account_status_path).toBe('/api/account/me')

    const dryRes = await runCli(['project', 'qa', 'billing', '--dir', dir, '--dry-run', '--json'])
    expect(dryRes.exitCode).toBe(0)
    const parsed = JSON.parse(dryRes.stdout)
    expect(parsed.data.billing_suite).toBe('entitlement')
    expect(parsed.data.planned_steps).toEqual([
      'unauth_account_401',
      'checkout_get_405',
      'free_user_baseline_not_pro',
      'invalid_webhook_sig_401',
      'subscription_entitlement_grant',
      'post_upgrade_quota_uplift',
      'subscription_refund_revocation',
      'lifetime_entitlement_grant',
      'lifetime_refund_revocation',
    ])
    expect(parsed.data.planned_steps).not.toContain('unauth_credits_401')
    expect(parsed.data.planned_steps).not.toContain('credits_pack_fifo_grant')
  })

  it('selects credits_ledger suite when credits capability is declared in aisaas.config.ts', async () => {
    const dir = makeTempDir('aisaas-qa-billing-credits-cap-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    writeFileSync(
      join(dir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'creditapp',
        d1_databases: [{ binding: 'DB', database_name: 'creditapp-db' }],
      }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      `export const aisaasConfig = {
  projectId: 'creditapp',
  capabilities: ['analytics', 'seo', 'auth', 'billing', 'credits'],
} as const
`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'server', 'commerce.ts'),
      `import { createCommerce } from '@aisaaskit/kit/commerce'
export const commerce = createCommerce({ plans: [] })
`,
      'utf8',
    )

    const detected = autoDetectBillingConfig(dir)
    expect(detected.credits_enabled).toBe(true)
    expect(detected.billing_suite).toBe('credits_ledger')

    const dryRes = await runCli(['project', 'qa', 'billing', '--dir', dir, '--dry-run', '--json'])
    expect(dryRes.exitCode).toBe(0)
    const parsed = JSON.parse(dryRes.stdout)
    expect(parsed.data.billing_suite).toBe('credits_ledger')
    expect(parsed.data.planned_steps).toContain('unauth_credits_401')
    expect(parsed.data.planned_steps).toContain('credits_pack_fifo_grant')
  })

  it('executes 8/8 entitlement suite steps end-to-end against real @aisaaskit/kit/commerce HTTP server', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec(`
      CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT, expires INTEGER);
    `)
    const db: CommerceDb = {
      prepare(sql: string) {
        const stmt = sqlite.prepare(sql)
        const makeBound = (args: unknown[]) => {
          const bound = {
            bind(...nextArgs: unknown[]) {
              return makeBound(nextArgs)
            },
            run: async () => {
              const info = stmt.run(...(args as never[]))
              return { meta: { changes: Number(info.changes ?? 0) } }
            },
            first: async <T = Record<string, unknown>>() => (stmt.get(...(args as never[])) as T | undefined) ?? null,
            all: async <T = Record<string, unknown>>() => ({
              results: stmt.all(...(args as never[])) as T[],
            }),
          }
          return bound
        }
        return makeBound([])
      },
      async batch(list) {
        const out = []
        for (const item of list) out.push(await item.run())
        return out
      },
    }

    const userId = 'acct_entitlement_e2e_01'
    const sessionToken = 's'.repeat(64)
    sqlite.exec(
      buildSyntheticSessionSql(
        { tables: new Set(['accounts', 'sessions']), sessionColumns: new Set(['id', 'account', 'expires']) },
        userId,
        sessionToken,
      ),
    )

    type MW = { pattern: string; handler: (c: CommerceContext, next: () => Promise<void>) => Promise<void | Response> }
    type RT = { method: string; path: string; handler: (c: CommerceContext) => Promise<Response> | Response }
    const middlewares: MW[] = []
    const routes: RT[] = []
    const app: CommerceApp = {
      use: (pattern, handler) => middlewares.push({ pattern, handler }),
      get: (path, handler) => routes.push({ method: 'GET', path, handler }),
      post: (path, handler) => routes.push({ method: 'POST', path, handler }),
      patch: (path, handler) => routes.push({ method: 'PATCH', path, handler }),
    }

    registerCommerce(app, {
      projectId: 'barcodelabelkit',
      plans: [
        {
          id: 'pro_monthly',
          label: 'Pro Monthly',
          mode: 'subscription',
          interval: 'month',
          amountCents: 1900,
          priceEnvKeys: ['PADDLE_MONTHLY_PRICE_ID'],
        },
        {
          id: 'lifetime',
          label: 'Lifetime Pass',
          mode: 'one_time',
          amountCents: 4900,
          priceEnvKeys: ['PADDLE_LIFETIME_PRICE_ID'],
        },
      ],
    })

    const webhookSecret = 'pdl_ntfset_e2e_entitlement_secret_012345'
    const env = {
      DB: db,
      ENVIRONMENT: 'local',
      PADDLE_ENV: 'sandbox',
      PADDLE_API_KEY: 'pdl_sdbx_apikey_test',
      PADDLE_CLIENT_TOKEN: 'test_client_token',
      PADDLE_WEBHOOK_SECRET: webhookSecret,
      PADDLE_MONTHLY_PRICE_ID: 'pri_01sbxpro0001',
      PADDLE_LIFETIME_PRICE_ID: 'pri_01sbxlifetime0001',
    }

    const requestedPaths: string[] = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      requestedPaths.push(url.pathname)
      const method = (req.method ?? 'GET').toUpperCase()
      const resHeaders = new Headers()
      const c: CommerceContext = {
        env,
        req: {
          url: url.toString(),
          method,
          header: (name) => {
            const v = req.headers[name.toLowerCase()]
            return Array.isArray(v) ? v.join(', ') : v
          },
          query: (name) => url.searchParams.get(name) ?? undefined,
          text: async () => rawBody,
          json: async () => JSON.parse(rawBody),
        },
        header(name, value, opts) {
          if (opts?.append) resHeaders.append(name, value)
          else resHeaders.set(name, value)
        },
        json: (data, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }),
        text: (data, status = 200) => new Response(data, { status }),
        html: (data, status = 200) =>
          new Response(data, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
        redirect: (location, status = 302) => new Response(null, { status, headers: { Location: location } }),
      }

      const matches = (pattern: string, pathname: string) =>
        pattern === '*' || (pattern.endsWith('/*') ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern)
      const matchingMw = middlewares.filter((m) => matches(m.pattern, url.pathname))
      const route = routes.find((r) => r.method === method && r.path === url.pathname)
      let finalRes: Response = new Response('Not Found', { status: 404 })
      const runAt = async (idx: number): Promise<void> => {
        if (idx < matchingMw.length) {
          const maybe = await matchingMw[idx]!.handler(c, () => runAt(idx + 1))
          if (maybe instanceof Response) finalRes = maybe
          return
        }
        if (route) finalRes = await route.handler(c)
      }
      await runAt(0)
      const merged = new Headers(finalRes.headers)
      resHeaders.forEach((v, k) => merged.set(k, v))
      res.statusCode = finalRes.status
      merged.forEach((v, k) => res.setHeader(k, v))
      res.end(await finalRes.text())
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const baseUrl = `http://127.0.0.1:${port}`

      const dir = makeTempDir('aisaas-qa-billing-ent-e2e-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export const aisaasConfig = { projectId: 'barcodelabelkit', capabilities: ['analytics', 'seo', 'auth', 'billing'] } as const\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { createCommerce } from '@aisaaskit/kit/commerce'\nexport const COMMERCE_PLANS = [{ id: 'pro_monthly', mode: 'subscription', amountCents: 1900, priceEnvKeys: ['PADDLE_MONTHLY_PRICE_ID'] }, { id: 'lifetime', mode: 'one_time', amountCents: 4900, priceEnvKeys: ['PADDLE_LIFETIME_PRICE_ID'] }]\nexport const commerce = createCommerce({ plans: COMMERCE_PLANS })\n`,
        'utf8',
      )
      const detected = autoDetectBillingConfig(dir)
      expect(detected.billing_suite).toBe('entitlement')

      const steps = await runEntitlementBillingSuite({
        baseUrl,
        detected,
        authHeaders: { cookie: `mp=${sessionToken}`, origin: baseUrl },
        userId,
        proPrice: 'pri_01sbxpro0001',
        lifetimePrice: 'pri_01sbxlifetime0001',
        webhookSecret,
      })

      expect(steps).toHaveLength(9)
      for (const step of steps) {
        expect(step.passed, `${step.id} failed: ${step.detail}`).toBe(true)
      }
      // Entitlement suite must never hit unmounted /api/credits endpoints
      expect(requestedPaths.some((p) => p.includes('/credits'))).toBe(false)
    } finally {
      server.close()
      sqlite.close()
    }
  })
})

describe('qa billing credits wiring detection (B09)', () => {
  const toolFirstTemplate = resolve(
    fileURLToPath(new URL('.', import.meta.url)),
    '../../../../templates/tool-first',
  )

  function writeCreditsApp(dir: string, capabilities: string[], serverSource: string) {
    mkdirSync(join(dir, 'server'), { recursive: true })
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      `export const aisaasConfig = { projectId: 'creditapp', capabilities: ${JSON.stringify(capabilities)} } as const\n`,
      'utf8',
    )
    writeFileSync(join(dir, 'server', 'index.ts'), serverSource, 'utf8')
  }

  it('selects entitlement for the standard tool-first template (credits maintenance is capability-gated)', () => {
    const dir = makeTempDir('aisaas-qa-billing-tpl-')
    for (const entry of ['server', 'shared', 'aisaas.config.ts', 'wrangler.jsonc']) {
      cpSync(join(toolFirstTemplate, entry), join(dir, entry), { recursive: true })
    }
    const detected = autoDetectBillingConfig(dir)
    expect(detected.credits_enabled).toBe(false)
    expect(detected.billing_suite).toBe('entitlement')
    expect(detected.credits_wiring_missing).toEqual([])
    expect(detected.credits_capability.state).toBe('not_declared')
    expect(detected.credits_capability.declared).toBe(false)
    expect(detected.credits_capability.route_wired).toBe(false)
    expect(detected.credits_capability.runtime_verified).toBe(false)

    // capabilityReport('credits') must NOT treat the conditional dynamic import in tool-first as installed
    const cap = capabilityReport(dir, 'credits')
    expect(cap.state).toBe('declared')
    expect(cap.missing.some((m) => m.includes('server/credits.ts'))).toBe(true)
  })

  it('does not treat conditional dynamic imports, type-only imports (even without semicolons), or comments as explicit wiring', () => {
    const dir = makeTempDir('aisaas-qa-billing-cond-')
    writeCreditsApp(
      dir,
      ['auth', 'billing'],
      `import { Hono } from 'hono'
import type { CreditBalanceSnapshot } from '@aisaaskit/kit/credits'
// TODO: wire /api/credits and createCommerceCreditsHooks() later
export async function maintain(env) {
  if (!enabled('credits')) return
  const { createCreditsLedger } = await import('@aisaaskit/kit/credits')
  await createCreditsLedger(env.DB).expireStale()
}
export type Snapshot = CreditBalanceSnapshot
`,
    )
    const detected = autoDetectBillingConfig(dir)
    expect(detected.credits_enabled).toBe(false)
    expect(detected.billing_suite).toBe('entitlement')
    expect(detected.credits_capability.state).toBe('not_declared')
  })

  it('selects credits_ledger with no gap when credits are statically imported and routed, and flags manifest drift if undeclared', () => {
    const dir = makeTempDir('aisaas-qa-billing-wired-')
    writeCreditsApp(
      dir,
      ['auth', 'billing'],
      `import { createCreditsLedger } from '@aisaaskit/kit/credits'
app.get('/api/credits', (c) => c.json(createCreditsLedger(c.env.DB)))
`,
    )
    const detected = autoDetectBillingConfig(dir)
    expect(detected.billing_suite).toBe('credits_ledger')
    expect(detected.credits_wiring_missing).toEqual([])
    expect(detected.credits_capability.route_wired).toBe(true)
    expect(detected.credits_capability.declared).toBe(false)
    expect(detected.credits_capability.divergence.length).toBeGreaterThan(0)
  })

  it('reports an explicit gap when credits are declared but no credits route is wired', async () => {
    const dir = makeTempDir('aisaas-qa-billing-declared-')
    writeCreditsApp(dir, ['auth', 'billing', 'credits'], `export const x = 1\n`)
    const detected = autoDetectBillingConfig(dir)
    expect(detected.billing_suite).toBe('credits_ledger')
    expect(detected.credits_wiring_missing.some((m) => m.includes('/api/credits'))).toBe(true)
    expect(detected.credits_wiring_missing.some((m) => m.includes('aisaas_credit_grants'))).toBe(true)
    expect(detected.credits_wiring_missing.some((m) => m.includes('server/credits.ts'))).toBe(true)
    expect(detected.credits_capability.state).toBe('declared')
    expect(detected.credits_capability.declared).toBe(true)
    expect(detected.credits_capability.route_wired).toBe(false)
    expect(detected.credits_capability.runtime_verified).toBe(false)
    expect(detected.credits_wiring_missing).toEqual(detected.credits_capability.missing)

    const dry = await runCli(['project', 'qa', 'billing', '--dir', dir, '--dry-run', '--json'])
    expect(dry.exitCode).toBe(0)
    const dryParsed = JSON.parse(dry.stdout)
    expect(dryParsed.verdict).toBe('inconclusive')
    expect(dryParsed.data.runtime_verified).toBe(false)
    expect(dryParsed.data.credits_wiring_missing).toEqual(detected.credits_wiring_missing)
    expect(dryParsed.data.planned_steps).toContain('credits_pack_webhook_replay_idempotent')

    const run = await runCli(['project', 'qa', 'billing', '--dir', dir, '--json'])
    expect(run.exitCode).toBe(3)
    const parsed = JSON.parse(run.stdout)
    expect(parsed.ok).toBe(false)
    expect(parsed.error.code).toBe('QA_BILLING_CREDITS_NOT_WIRED')
    expect(JSON.stringify(parsed.error)).toContain('/api/credits')
    expect(parsed.data.credits_wiring_missing).toEqual(detected.credits_wiring_missing)
    expect(parsed.data.credits_capability.state).toBe('declared')
  })

  it('executes credits_ledger suite end-to-end (grant, FIFO pack, webhook replay idempotency, partial/full refund, 0 leaked reservations)', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec(`
      CREATE TABLE accounts(id TEXT PRIMARY KEY, pro INTEGER DEFAULT 0);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, account TEXT, expires INTEGER);
    `)
    const db: CommerceDb = {
      prepare(sql: string) {
        const stmt = sqlite.prepare(sql)
        const makeBound = (args: unknown[]) => ({
          bind(...nextArgs: unknown[]) {
            return makeBound(nextArgs)
          },
          run: async () => {
            const info = stmt.run(...(args as never[]))
            return { meta: { changes: Number(info.changes ?? 0) } }
          },
          first: async <T = Record<string, unknown>>() => (stmt.get(...(args as never[])) as T | undefined) ?? null,
          all: async <T = Record<string, unknown>>() => ({
            results: stmt.all(...(args as never[])) as T[],
          }),
        })
        return makeBound([])
      },
      async batch(list) {
        const out = []
        for (const item of list) out.push(await item.run())
        return out
      },
    }

    const ledger = createCreditsLedger(createSqlCreditsLedgerStore(db))
    await ledger.init()

    const userId = 'acct_credits_e2e_01'
    const sessionToken = 'c'.repeat(64)
    const tokenHash = createHash('sha256').update(sessionToken).digest('hex')
    sqlite.exec(
      buildSyntheticSessionSql(
        { tables: new Set(['accounts', 'sessions']), sessionColumns: new Set(['id', 'account', 'expires']) },
        userId,
        sessionToken,
      ),
    )

    type MW = { pattern: string; handler: (c: CommerceContext, next: () => Promise<void>) => Promise<void | Response> }
    type RT = { method: string; path: string; handler: (c: CommerceContext) => Promise<Response> | Response }
    const middlewares: MW[] = []
    const routes: RT[] = []
    const app: CommerceApp = {
      use: (pattern, handler) => middlewares.push({ pattern, handler }),
      get: (path, handler) => routes.push({ method: 'GET', path, handler }),
      post: (path, handler) => routes.push({ method: 'POST', path, handler }),
      patch: (path, handler) => routes.push({ method: 'PATCH', path, handler }),
    }

    const plans = [
      {
        id: 'pro_monthly',
        label: 'Pro Monthly',
        mode: 'subscription' as const,
        interval: 'month' as const,
        amountCents: 1900,
        credits: 400,
        priceEnvKeys: ['PADDLE_MONTHLY_PRICE_ID'],
      },
      {
        id: 'credits_pack',
        label: '200 Credits Pack',
        mode: 'one_time' as const,
        amountCents: 1500,
        grantsPro: false,
        credits: 200,
        priceEnvKeys: ['PADDLE_CREDITS_PACK_PRICE_ID'],
      },
    ]

    registerCommerce(app, {
      projectId: 'creditapp',
      plans,
      hooks: createCommerceCreditsHooks({ getLedger: () => ledger }),
    })

    app.get('/api/credits', async (c) => {
      const cookie = c.req.header('cookie') ?? ''
      const m = /(?:^|;\s*)mp=([^;]+)/.exec(cookie)
      if (!m || createHash('sha256').update(m[1]!).digest('hex') !== tokenHash) {
        return c.json({ ok: false, error: 'Unauthorized' }, 401)
      }
      const balance = await ledger.getBalance(userId)
      return c.json({
        available: balance.available,
        reserved: balance.reserved,
        topup_configured: true,
        active_grants: balance.activeGrants.map((g) => ({
          source: g.source,
          remaining: g.remainingAmount,
        })),
      })
    })

    const webhookSecret = 'pdl_ntfset_credits_e2e_secret_012345'
    const env = {
      DB: db,
      ENVIRONMENT: 'local',
      PADDLE_ENV: 'sandbox',
      PADDLE_API_KEY: 'pdl_sdbx_apikey_test',
      PADDLE_CLIENT_TOKEN: 'test_client_token',
      PADDLE_WEBHOOK_SECRET: webhookSecret,
      PADDLE_MONTHLY_PRICE_ID: 'pri_01sbxpro0001',
      PADDLE_CREDITS_PACK_PRICE_ID: 'pri_01sbxpack0001',
    }

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const method = (req.method ?? 'GET').toUpperCase()
      const resHeaders = new Headers()
      const c: CommerceContext = {
        env,
        req: {
          url: url.toString(),
          method,
          header: (name) => {
            const v = req.headers[name.toLowerCase()]
            return Array.isArray(v) ? v.join(', ') : v
          },
          query: (name) => url.searchParams.get(name) ?? undefined,
          text: async () => rawBody,
          json: async () => JSON.parse(rawBody),
        },
        header(name, value, opts) {
          if (opts?.append) resHeaders.append(name, value)
          else resHeaders.set(name, value)
        },
        json: (data, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }),
        text: (data, status = 200) => new Response(data, { status }),
        html: (data, status = 200) =>
          new Response(data, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
        redirect: (location, status = 302) => new Response(null, { status, headers: { Location: location } }),
      }
      const matches = (pattern: string, pathname: string) =>
        pattern === '*' || (pattern.endsWith('/*') ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern)
      const matchingMw = middlewares.filter((m) => matches(m.pattern, url.pathname))
      const route = routes.find((r) => r.method === method && r.path === url.pathname)
      let finalRes: Response = new Response('Not Found', { status: 404 })
      const runAt = async (idx: number): Promise<void> => {
        if (idx < matchingMw.length) {
          const maybe = await matchingMw[idx]!.handler(c, () => runAt(idx + 1))
          if (maybe instanceof Response) finalRes = maybe
          return
        }
        if (route) finalRes = await route.handler(c)
      }
      await runAt(0)
      const merged = new Headers(finalRes.headers)
      resHeaders.forEach((v, k) => merged.set(k, v))
      res.statusCode = finalRes.status
      merged.forEach((v, k) => res.setHeader(k, v))
      res.end(await finalRes.text())
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const baseUrl = `http://127.0.0.1:${port}`

      const dir = makeTempDir('aisaas-qa-billing-credits-e2e-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export const aisaasConfig = { projectId: 'creditapp', capabilities: ['auth', 'billing', 'credits'] } as const\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'database', 'migrations', '0004_credits.sql'),
        'CREATE TABLE aisaas_credit_grants(id TEXT); CREATE TABLE aisaas_credit_reservations(id TEXT); CREATE TABLE aisaas_credit_ledger(id TEXT);\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'commerce.ts'),
        `import { createCommerce } from '@aisaaskit/kit/commerce'
import { createCommerceCreditsHooks } from '@aisaaskit/kit/credits'
export const COMMERCE_PLANS = [
  { id: 'pro_monthly', mode: 'subscription', amountCents: 1900, credits: 400 },
  { id: 'credits_pack', mode: 'one_time', amountCents: 1500, grantsPro: false, credits: 200 },
]
export const commerce = createCommerce({ plans: COMMERCE_PLANS, hooks: createCommerceCreditsHooks({}) })
`,
        'utf8',
      )
      writeFileSync(join(dir, 'server', 'index.ts'), `app.get('/api/credits', h)\n`, 'utf8')

      const detected = autoDetectBillingConfig(dir)
      expect(detected.billing_suite).toBe('credits_ledger')
      expect(detected.credits_wiring_missing).toEqual([])
      expect(detected.credits_capability.state).toBe('installed')

      const result = await runCreditsLedgerBillingSuite({
        baseUrl,
        detected,
        authHeaders: { cookie: `mp=${sessionToken}`, origin: baseUrl },
        userId,
        proPrice: 'pri_01sbxpro0001',
        packPrice: 'pri_01sbxpack0001',
        webhookSecret,
        queryLeakedReservations: () => {
          const row = sqlite
            .prepare("SELECT COUNT(*) AS cnt FROM aisaas_credit_reservations WHERE status = 'reserved'")
            .get() as { cnt?: number }
          return Number(row?.cnt ?? 0)
        },
      })

      for (const step of result.steps) {
        expect(step.passed, `${step.id} failed: ${step.detail}`).toBe(true)
      }
      expect(result.steps.map((s) => s.id)).toContain('credits_pack_webhook_replay_idempotent')
      expect(result.leakedReservations).toBe(0)
      expect(result.balanceProgression).toEqual([0, 400, 600, 500, 100])

      // Verify reservation & release leaves 0 leaked reservations and restores available balance
      const queryReserved = () => {
        const row = sqlite
          .prepare("SELECT COUNT(*) AS cnt FROM aisaas_credit_reservations WHERE status = 'reserved'")
          .get() as { cnt?: number }
        return Number(row?.cnt ?? 0)
      }
      await ledger.reserve({
        operationId: 'op-release-verify',
        accountId: userId,
        feature: 'analyze',
        amount: 25,
      })
      expect(queryReserved()).toBe(1)
      expect((await ledger.getBalance(userId)).available).toBe(75)
      await ledger.release('op-release-verify', 'qa_release')
      expect(queryReserved()).toBe(0)
      expect((await ledger.getBalance(userId)).available).toBe(100)
    } finally {
      server.close()
      sqlite.close()
    }
  })

  it('probeCapabilities distinguishes mounted /api/credits (401) from unmounted /api/credits (404)', async () => {
    let creditsStatus = 401
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, service: 'demo', env: 'local' }))
        return
      }
      if (path === '/api/auth/status') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ local: true, billing: true }))
        return
      }
      if (path === '/api/credits') {
        res.writeHead(creditsStatus, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: creditsStatus === 401 ? 'Unauthorized' : 'Not Found' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const baseUrl = `http://127.0.0.1:${port}`

      const mounted = await probeCapabilities(baseUrl, 'demo', 'local', ['auth', 'billing', 'credits'])
      expect(mounted.configured).toBe(true)
      expect(mounted.credits).toBe(true)

      creditsStatus = 404
      const unmounted = await probeCapabilities(baseUrl, 'demo', 'local', ['auth', 'billing', 'credits'])
      expect(unmounted.configured).toBe(false)
      expect(unmounted.credits).toBe(false)
    } finally {
      server.close()
    }
  })

  it('P0-13: strips comments cleanly on real templates/tool-first/server/index.ts with /"/g regex and keeps entitlement suite', async () => {
    const dir = makeTempDir('aisaas-p013-tool-first-')
    for (const entry of ['server', 'shared', 'aisaas.config.ts', 'wrangler.jsonc']) {
      cpSync(join(toolFirstTemplate, entry), join(dir, entry), { recursive: true })
    }
    const serverIndexPath = join(dir, 'server', 'index.ts')
    const original = (await import('node:fs')).readFileSync(serverIndexPath, 'utf8')
    expect(original).toContain(`.replace(/"/g, '&quot;')`)
    const lines = original.split('\n')
    const injectIdx = Math.min(450, lines.length - 1)
    lines.splice(
      injectIdx,
      0,
      '// TODO: future /api/credits and createCommerceCreditsHooks() wiring notes',
      '/* block note mentioning /api/credits and createCommerceCreditsHooks() */',
    )
    const modified = lines.join('\n')
    writeFileSync(serverIndexPath, modified, 'utf8')

    const stripped = stripJsCommentsPreservingLines(modified)
    expect(stripped.split('\n')).toHaveLength(modified.split('\n').length)
    expect(stripped).toContain(`.replace(/"/g, '&quot;')`)
    expect(stripped).not.toContain('/api/credits')
    expect(stripped).not.toContain('createCommerceCreditsHooks()')

    const detected = autoDetectBillingConfig(dir)
    expect(detected.credits_enabled).toBe(false)
    expect(detected.billing_suite).toBe('entitlement')
    expect(detected.credits_capability.state).toBe('not_declared')
  })

  it('P0-13: lexer handles regex char classes/escapes, division, unclosed quotes at newline, and avoids cross-file/frontend TSX pollution', () => {
    const snippet = [
      `const r1 = /["'/]/g // strip after char class`,
      `const r2 = /\\/"/g // strip after escaped slash`,
      `function check(x: number) { return /"/g.test(String(x)) } // strip after return regex`,
      `const arrow = (s: string) => /"/g.test(s) // strip after arrow regex`,
      `if (true) /"/g.test('a') // strip after if-paren regex`,
      `switch (true) { case /"/g.test('a'): break } // strip after case regex`,
      `const tpl = \`val=\${"a".replace(/"/g, '&quot;')}\` // strip after template expr regex`,
      `const ratio = (10 + 2) / 3 / 2 // strip after division`,
      `const broken = "unterminated string`,
      `// strip comment on line after unterminated quote`,
      `const jsx = "<p>Don't panic</p>"`,
    ].join('\n')
    const stripped = stripJsCommentsPreservingLines(snippet)
    expect(stripped.split('\n')).toHaveLength(snippet.split('\n').length)
    expect(stripped).not.toContain('strip after char class')
    expect(stripped).not.toContain('strip after escaped slash')
    expect(stripped).not.toContain('strip after return regex')
    expect(stripped).not.toContain('strip after arrow regex')
    expect(stripped).not.toContain('strip after if-paren regex')
    expect(stripped).not.toContain('strip after case regex')
    expect(stripped).not.toContain('strip after template expr regex')
    expect(stripped).not.toContain('strip after division')
    expect(stripped).not.toContain('strip comment on line after unterminated quote')

    // Cross-file isolation + frontend src/**/*.tsx must NOT pollute backend credits route detection
    const dir = makeTempDir('aisaas-p013-cross-file-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'src', 'components'), { recursive: true })
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      `export const aisaasConfig = { projectId: 'cleanapp', capabilities: ['auth', 'billing'] } as const\n`,
      'utf8',
    )
    writeFileSync(join(dir, 'server', 'a.ts'), `const broken = "unterminated\n`, 'utf8')
    writeFileSync(
      join(dir, 'server', 'z.ts'),
      `// TODO: wire /api/credits and createCommerceCreditsHooks()\nexport const ok = true\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'src', 'components', 'CreditsBanner.tsx'),
      `export function CreditsBanner() { fetch('/api/credits'); return <p>Don't run out</p> }\n`,
      'utf8',
    )

    const detected = autoDetectBillingConfig(dir)
    expect(detected.credits_enabled).toBe(false)
    expect(detected.billing_suite).toBe('entitlement')
    expect(detected.credits_capability.route_wired).toBe(false)
  })

  it('B09: unifies capabilityReport and autoDetectBillingConfig parity (empty server/credits.ts, missing migrations, inline type imports, re-exports, double quotes, no-manifest comments)', async () => {
    // 1. Empty server/credits.ts + migrations + declared credits (no import, no route) -> BOTH declared
    const emptyDir = makeTempDir('aisaas-b09-empty-credits-')
    mkdirSync(join(emptyDir, 'server'), { recursive: true })
    mkdirSync(join(emptyDir, 'database', 'migrations'), { recursive: true })
    writeFileSync(
      join(emptyDir, 'aisaas.config.ts'),
      `export const aisaasConfig = { projectId: 'emptycred', capabilities: ['auth', 'billing', 'credits'] } as const\n`,
      'utf8',
    )
    writeFileSync(
      join(emptyDir, 'database', 'migrations', '0004_credits.sql'),
      'CREATE TABLE aisaas_credit_grants(id TEXT); CREATE TABLE aisaas_credit_reservations(id TEXT); CREATE TABLE aisaas_credit_ledger(id TEXT);\n',
      'utf8',
    )
    writeFileSync(join(emptyDir, 'server', 'credits.ts'), '// placeholder only\n', 'utf8')
    const emptyReport = capabilityReport(emptyDir, 'credits')
    const emptyDetected = autoDetectBillingConfig(emptyDir)
    expect(emptyReport.state).toBe('declared')
    expect(emptyDetected.credits_capability.state).toBe('declared')
    expect(emptyReport.missing).toEqual(emptyDetected.credits_capability.missing)
    expect(emptyReport.missing.some((m) => m.includes('server/credits.ts'))).toBe(true)
    expect(emptyReport.missing.some((m) => m.includes('/api/credits'))).toBe(true)

    // 2. Route wired + static import, but MISSING migrations -> dry-run inconclusive, live exits 3 with data
    const noMigDir = makeTempDir('aisaas-b09-no-mig-')
    mkdirSync(join(noMigDir, 'server'), { recursive: true })
    writeFileSync(
      join(noMigDir, 'aisaas.config.ts'),
      `export const aisaasConfig = { projectId: 'nomig', capabilities: ['auth', 'billing', 'credits'] } as const\n`,
      'utf8',
    )
    writeFileSync(
      join(noMigDir, 'server', 'index.ts'),
      `import { createCreditsLedger } from '@aisaaskit/kit/credits'\napp.get("/api/credits", (c) => c.json(createCreditsLedger(c.env.DB)))\n`,
      'utf8',
    )
    const noMigReport = capabilityReport(noMigDir, 'credits')
    const noMigDetected = autoDetectBillingConfig(noMigDir)
    expect(noMigReport.state).toBe('declared')
    expect(noMigDetected.credits_capability.state).toBe('declared')
    expect(noMigDetected.credits_wiring_missing).toEqual(noMigReport.missing)
    expect(noMigDetected.credits_wiring_missing.some((m) => m.includes('aisaas_credit_grants'))).toBe(true)

    const noMigDry = await runCli(['project', 'qa', 'billing', '--dir', noMigDir, '--dry-run', '--json'])
    expect(noMigDry.exitCode).toBe(0)
    const noMigDryParsed = JSON.parse(noMigDry.stdout)
    expect(noMigDryParsed.verdict).toBe('inconclusive')
    expect(noMigDryParsed.data.credits_wiring_missing).toEqual(noMigReport.missing)

    const noMigLive = await runCli(['project', 'qa', 'billing', '--dir', noMigDir, '--json'])
    expect(noMigLive.exitCode).toBe(3)
    const noMigLiveParsed = JSON.parse(noMigLive.stdout)
    expect(noMigLiveParsed.error.code).toBe('QA_BILLING_CREDITS_NOT_WIRED')
    expect(noMigLiveParsed.data.credits_wiring_missing).toEqual(noMigReport.missing)
    expect(noMigLiveParsed.data.credits_capability.state).toBe('declared')

    // 3. Inline type-only import MUST NOT count as runtime import
    const inlineTypeDir = makeTempDir('aisaas-b09-inline-type-')
    writeCreditsApp(
      inlineTypeDir,
      ['auth', 'billing'],
      `import { type CreditBalanceSnapshot, type CreditsLedger } from '@aisaaskit/kit/credits'\nexport type T = [CreditBalanceSnapshot, CreditsLedger]\n`,
    )
    expect(autoDetectBillingConfig(inlineTypeDir).billing_suite).toBe('entitlement')
    expect(capabilityReport(inlineTypeDir, 'credits').missing.some((m) => m.includes('server/credits.ts'))).toBe(true)

    // 4. Re-export (`export { ... }` & `export *`) + double-quoted "/api/credits" + migrations -> installed
    for (const reexportStmt of [
      `export { createCreditsLedger } from '@aisaaskit/kit/credits'`,
      `export * from '@aisaaskit/kit/credits'`,
    ]) {
      const reDir = makeTempDir('aisaas-b09-reexport-')
      mkdirSync(join(reDir, 'server'), { recursive: true })
      mkdirSync(join(reDir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(reDir, 'aisaas.config.ts'),
        `export const aisaasConfig = { projectId: 'reapp', capabilities: ['auth', 'billing', 'credits'] } as const\n`,
        'utf8',
      )
      writeFileSync(
        join(reDir, 'database', 'migrations', '0004_credits.sql'),
        'CREATE TABLE aisaas_credit_grants(id TEXT); CREATE TABLE aisaas_credit_reservations(id TEXT); CREATE TABLE aisaas_credit_ledger(id TEXT);\n',
        'utf8',
      )
      writeFileSync(
        join(reDir, 'server', 'index.ts'),
        `${reexportStmt}\n// mentions /api/account/credits in comment only\napp.get("/api/credits", h)\n`,
        'utf8',
      )
      const rep = capabilityReport(reDir, 'credits')
      const det = autoDetectBillingConfig(reDir)
      expect(rep.state).toBe('installed')
      expect(rep.missing).toEqual([])
      expect(det.credits_path).toBe('/api/credits')
      expect(det.credits_capability.state).toBe('installed')
      expect(det.credits_wiring_missing).toEqual([])
    }

    // 5. No-manifest repo with ONLY comments mentioning /api/credits MUST stay entitlement
    const noManifestDir = makeTempDir('aisaas-b09-no-manifest-comment-')
    mkdirSync(join(noManifestDir, 'server'), { recursive: true })
    writeFileSync(
      join(noManifestDir, 'server', 'index.ts'),
      `// Legacy note: /api/credits /api/account/credits /api/pro/credits-checkout\nexport const ok = true\n`,
      'utf8',
    )
    const noManifestDetected = autoDetectBillingConfig(noManifestDir)
    expect(noManifestDetected.credits_enabled).toBe(false)
    expect(noManifestDetected.billing_suite).toBe('entitlement')
  })

  it('B09: qa billing --paddle-sandbox blocks unwired credits in dry-run & live and exposes runtime_verified/credits_wiring_missing/credits_capability', async () => {
    const dir = makeTempDir('aisaas-b09-paddle-sbx-')
    writeCreditsApp(dir, ['auth', 'billing', 'credits'], `export const ok = true\n`)

    const dry = await runCli([
      'project', 'qa',
      'billing',
      '--dir',
      dir,
      '--paddle-sandbox',
      '--url',
      'https://demo-sandbox.example.workers.dev',
      '--dry-run',
      '--json',
    ])
    expect(dry.exitCode).toBe(0)
    const dryParsed = JSON.parse(dry.stdout)
    expect(dryParsed.verdict).toBe('inconclusive')
    expect(dryParsed.data.runtime_verified).toBe(false)
    expect(dryParsed.data.credits_wiring_missing.length).toBeGreaterThan(0)
    expect(dryParsed.data.credits_capability.state).toBe('declared')

    const live = await runCli([
      'project', 'qa',
      'billing',
      '--dir',
      dir,
      '--paddle-sandbox',
      '--url',
      'https://demo-sandbox.example.workers.dev',
      '--json',
    ])
    expect(live.exitCode).toBe(3)
    const liveParsed = JSON.parse(live.stdout)
    expect(liveParsed.ok).toBe(false)
    expect(liveParsed.error.code).toBe('QA_BILLING_CREDITS_NOT_WIRED')
    expect(liveParsed.data.credits_wiring_missing.length).toBeGreaterThan(0)
    expect(liveParsed.data.credits_capability.state).toBe('declared')

    // Fully wired credits project -> --paddle-sandbox --dry-run passes with empty credits_wiring_missing
    const wiredDir = makeTempDir('aisaas-b09-paddle-sbx-wired-')
    mkdirSync(join(wiredDir, 'server'), { recursive: true })
    mkdirSync(join(wiredDir, 'database', 'migrations'), { recursive: true })
    writeFileSync(
      join(wiredDir, 'aisaas.config.ts'),
      `export const aisaasConfig = { projectId: 'wiredsbx', capabilities: ['auth', 'billing', 'credits'] } as const\n`,
      'utf8',
    )
    writeFileSync(
      join(wiredDir, 'database', 'migrations', '0004_credits.sql'),
      'CREATE TABLE aisaas_credit_grants(id TEXT); CREATE TABLE aisaas_credit_reservations(id TEXT); CREATE TABLE aisaas_credit_ledger(id TEXT);\n',
      'utf8',
    )
    writeFileSync(
      join(wiredDir, 'server', 'index.ts'),
      `import { createCreditsLedger } from '@aisaaskit/kit/credits'\napp.get('/api/credits', (c) => c.json(createCreditsLedger(c.env.DB)))\n`,
      'utf8',
    )
    const wiredDry = await runCli([
      'project', 'qa',
      'billing',
      '--dir',
      wiredDir,
      '--paddle-sandbox',
      '--url',
      'https://demo-sandbox.example.workers.dev',
      '--dry-run',
      '--json',
    ])
    expect(wiredDry.exitCode).toBe(0)
    const wiredDryParsed = JSON.parse(wiredDry.stdout)
    expect(wiredDryParsed.ok).toBe(true)
    expect(wiredDryParsed.verdict).toBe('inconclusive')
    expect(wiredDryParsed.can_proceed).toBe(false)
    expect(wiredDryParsed.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(wiredDryParsed.data.preview_only).toBe(true)
    expect(wiredDryParsed.data.verification_scope).toBe('preview')
    expect(wiredDryParsed.data.runtime_verified).toBe(false)
    expect(wiredDryParsed.data.passed).toBe(false)
    expect(wiredDryParsed.data.credits_wiring_missing).toEqual([])
    expect(wiredDryParsed.data.credits_capability.state).toBe('installed')
  })

  it('B09: probeCapabilities probes credits without auth, rejects SPA 200 HTML, and supports /api/account/credits', async () => {
    let mode: 'spa_html' | 'account_credits_json' | 'credits_404' = 'spa_html'
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, service: 'demo', env: 'local' }))
        return
      }
      if (path === '/api/auth/status') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ local: true, billing: true }))
        return
      }
      if (path === '/api/credits') {
        if (mode === 'spa_html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html><body>SPA fallback</body></html>')
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not Found' }))
        return
      }
      if (path === '/api/account/credits' && mode === 'account_credits_json') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unauthorized' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const baseUrl = `http://127.0.0.1:${port}`

      // 1. Credits declared WITHOUT auth + SPA 200 HTML fallback -> must NOT falsely pass
      mode = 'spa_html'
      const spaNoAuth = await probeCapabilities(baseUrl, 'demo', 'local', ['credits'])
      expect(spaNoAuth.credits).toBe(false)
      expect(spaNoAuth.configured).toBe(false)

      // 2. Credits WITH auth + SPA 200 HTML fallback -> must reject HTML
      const spaWithAuth = await probeCapabilities(baseUrl, 'demo', 'local', ['auth', 'credits'])
      expect(spaWithAuth.credits).toBe(false)
      expect(spaWithAuth.configured).toBe(false)

      // 3. Credits WITHOUT auth + /api/account/credits returning 401 JSON -> must pass
      mode = 'account_credits_json'
      const accountCreditsOnly = await probeCapabilities(baseUrl, 'demo', 'local', ['credits'])
      expect(accountCreditsOnly.credits).toBe(true)
      expect(accountCreditsOnly.configured).toBe(true)

      // 4. Credits WITHOUT auth + both 404 -> must fail
      mode = 'credits_404'
      const missingCredits = await probeCapabilities(baseUrl, 'demo', 'local', ['credits'])
      expect(missingCredits.credits).toBe(false)
      expect(missingCredits.configured).toBe(false)
    } finally {
      server.close()
    }
  })
})
