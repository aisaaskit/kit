import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { autoDetectBillingConfig, buildSyntheticSessionSql } from '../services/qa-billing.js'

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
        name: 'rankcraft',
        d1_databases: [{ binding: 'DB', database_name: 'rankcraft-local-db', migrations_dir: 'database/migrations' }],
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
        name: 'shopguard',
        d1_databases: [{ binding: 'DB', database_name: 'shopguard-db' }],
      }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'worker', 'index.ts'),
      `const SESSION_COOKIE_NAME = 'dtc_session'
const CREDITS_PACK_PRICE_CENTS = 2900
// /api/credits /api/pro/credits-checkout /api/paddle/pro-webhook`,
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
})
