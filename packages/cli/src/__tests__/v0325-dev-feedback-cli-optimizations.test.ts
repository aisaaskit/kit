import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import { inspectWranglerD1Target, resolveProjectMigrationsDir, scanMigrations } from '../services/project/db.js'
import { autoDetectBillingConfig } from '../services/project/qa-billing.js'
import { parseSinceDurationMs } from '../services/project/runtime.js'
import { capabilityReport } from '../services/project/capabilities/index.js'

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

describe('v0.3.25 dev-feedback CLI reverse-optimizations', () => {
  it('P0-1: parses multi-line TOML [[d1_databases]] with migrations_dir and scans real migrations', () => {
    const dir = makeTempDir('aisaas-toml-d1-')
    mkdirSync(join(dir, 'worker', 'migrations'), { recursive: true })
    writeFileSync(
      join(dir, 'wrangler.toml'),
      [
        'name = "anglecue-api"',
        'main = "worker/index.js"',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_name = "launch-lens-events"',
        'database_id = "413622b0-1022-46ae-8261-61ab24ff82a6"',
        'migrations_dir = "worker/migrations"',
        '',
        '[[ratelimits]]',
        'name = "RL"',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(dir, 'worker', 'migrations', '066-credits-ledger.sql'),
      'CREATE TABLE IF NOT EXISTS aisaas_credit_grants (grant_id TEXT PRIMARY KEY);',
      'utf8',
    )

    const target = inspectWranglerD1Target(dir, 'production')
    expect(target.hasD1Binding).toBe(true)
    expect(target.binding).toBe('DB')
    expect(target.databaseName).toBe('launch-lens-events')
    expect(target.databaseId).toBe('413622b0-1022-46ae-8261-61ab24ff82a6')
    expect(target.migrationsDir).toBe('worker/migrations')

    const migDir = resolveProjectMigrationsDir(dir, 'local')
    expect(migDir).toBe(join(dir, 'worker', 'migrations'))

    const migrations = scanMigrations(dir, 'local')
    expect(migrations.map((m) => m.file)).toEqual(['066-credits-ledger.sql'])
  })

  it('P0-2: deploy status accepts --env prod alias, falls back to top-level worker_name, and discovers secondary workers', async () => {
    const dir = makeTempDir('aisaas-multi-worker-')
    writeFileSync(join(dir, 'wrangler.toml'), 'name = "anglecue-api"\nmain = "worker/index.js"\n', 'utf8')
    writeFileSync(join(dir, 'wrangler.web.toml'), 'name = "anglecue-web"\nmain = "web/index.js"\n', 'utf8')

    const res = await runCli(['project', 'deploy', 'status', '--dir', dir, '--env', 'prod', '--json'])
    const parsed = JSON.parse(res.stdout)
    expect(parsed.ok).toBe(true)
    expect(parsed.data.env).toBe('production')
    expect(parsed.data.worker_name).toBe('anglecue-api')
    expect(parsed.data.secondary_workers).toEqual([
      { wrangler_config: 'wrangler.web.toml', worker_name: 'anglecue-web' },
    ])
  })

  it('P0-3: qa billing --dry-run auto-detects dual-worker TOML, routes, and cookie name', async () => {
    const dir = makeTempDir('aisaas-qa-billing-')
    mkdirSync(join(dir, 'worker', 'migrations'), { recursive: true })
    writeFileSync(
      join(dir, 'wrangler.toml'),
      'name = "demo-api"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "demo-db"\nmigrations_dir = "worker/migrations"\n',
      'utf8',
    )
    writeFileSync(join(dir, 'wrangler.web.toml'), 'name = "demo-web"\n', 'utf8')
    writeFileSync(
      join(dir, 'worker', 'index.js'),
      `const SESSION_COOKIE_NAME = 'demo_session';\nconst routes = ['/api/credits', '/api/pro/credits-checkout', '/api/paddle/pro-webhook'];\n`,
      'utf8',
    )

    const detected = autoDetectBillingConfig(dir)
    expect(detected.cookie_name).toBe('demo_session')
    expect(detected.checkout_path).toBe('/api/pro/credits-checkout')
    expect(detected.webhook_path).toBe('/api/paddle/pro-webhook')
    expect(detected.secondary_web_config).toBe('wrangler.web.toml')

    const res = await runCli(['project', 'qa', 'billing', '--dir', dir, '--dry-run', '--json'])
    const parsed = JSON.parse(res.stdout)
    expect(parsed.ok).toBe(true)
    expect(parsed.data.planned_steps).toContain('negative_signed_partial_refund_clawback')
  })

  it('P1-4: project runtime --dry-run accepts --env prod and parses since durations', async () => {
    expect(parseSinceDurationMs('30m')).toBe(30 * 60 * 1000)
    expect(parseSinceDurationMs('12h')).toBe(12 * 3600 * 1000)
    expect(parseSinceDurationMs('2d')).toBe(2 * 86400 * 1000)

    const dir = makeTempDir('aisaas-project-runtime-')
    writeFileSync(
      join(dir, 'wrangler.toml'),
      'name = "demo-api"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "demo-db"\n',
      'utf8',
    )
    const res = await runCli(['project', 'runtime', '--dir', dir, '--env', 'prod', '--since', '24h', '--dry-run', '--json'])
    const parsed = JSON.parse(res.stdout)
    expect(parsed.ok).toBe(true)
    expect(parsed.data.env).toBe('production')
    expect(parsed.data.d1_database).toBe('demo-db')
  })

  it('P1-5: billing capability audit recognizes @aisaaskit/kit/credits 3-table schema & routes', () => {
    const dir = makeTempDir('aisaas-cap-credits-')
    mkdirSync(join(dir, 'worker', 'migrations'), { recursive: true })
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, 'server', 'index.ts'),
      `export const routes = ['/api/credits/checkout', '/api/paddle/pro-webhook', '/api/credits'];\nexport const fn = 'getCreditBalance';\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'worker', 'migrations', '010-credits-ledger.sql'),
      'CREATE TABLE aisaas_credit_grants (id TEXT); CREATE TABLE aisaas_credit_reservations (id TEXT); CREATE TABLE aisaas_credit_ledger (id TEXT);',
      'utf8',
    )
    writeFileSync(
      join(dir, 'tests', 'business.mjs'),
      'export const test = () => "upgrade checkout entitlement export subscription webhook 401";',
      'utf8',
    )
    const report = capabilityReport(dir, 'billing')
    expect(report.state).toBe('installed')
    expect(report.missing).toEqual([])
  })
})
