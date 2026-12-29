import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseArgv } from '../core/argv.js'
import { runCli } from '../index.js'
import { compileAppGraph } from '../services/project/graph.js'

describe('v0.3.7 architecture & CLI contract review hardening', () => {
  it('parses all newly registered boolean flags without swallowing following positionals and maps -v/-V', () => {
    const p1 = parseArgv(['project', 'add', '--with-sandbox', 'agent', '--dry-run', '--json'])
    expect(p1.positionals).toEqual(['project', 'add', 'agent'])
    expect(p1.flags['with-sandbox']).toBe(true)

    const p2 = parseArgv(['project', 'freeze', '--clear', 'my-app', '--env', 'production'])
    expect(p2.positionals).toEqual(['project', 'freeze', 'my-app'])
    expect(p2.flags['clear']).toBe(true)

    const p3 = parseArgv(['project', 'graph', 'query', '--fresh', 'tracking_event:page_view'])
    expect(p3.positionals).toEqual(['project', 'graph', 'query', 'tracking_event:page_view'])
    expect(p3.flags['fresh']).toBe(true)

    expect(parseArgv(['-v']).flags['version']).toBe(true)
    expect(parseArgv(['-V']).flags['version']).toBe(true)
  })

  it('supports -v --json, schema --query, and retired v1->v2 migration hints', async () => {
    const ver = await runCli(['-v', '--json'])
    expect(ver.exitCode).toBe(0)
    expect(ver.result.envelope.command_id).toBe('base.version')

    const sch = await runCli(['schema', '--query', 'project', '--json'])
    expect(sch.exitCode).toBe(0)
    const schData = sch.result.envelope.data as { level?: string; service?: string }
    expect(schData.level).toBe('service')
    expect(schData.service).toBe('project')

    const retired = await runCli(['app', 'init', '--json'])
    expect(retired.exitCode).toBe(2)
    expect(retired.result.envelope.error?.hint).toContain('aisaaskit project init')

    // v0.5.0 zero-compatibility: retired legacy aliases (`app verify`, `project qa sdk-audit`) fail closed with UNKNOWN_COMMAND
    const retiredVerify = await runCli(['app', 'verify', '--help', '--json'])
    expect(retiredVerify.exitCode).toBe(2)
    expect(retiredVerify.result.envelope.error?.code).toBe('UNKNOWN_COMMAND')
    expect((retiredVerify.result.envelope.data as { suggestions?: string[] })?.suggestions?.[0]).toBe(
      'project verify',
    )
    expect(retiredVerify.result.envelope.error?.hint).toContain('aisaaskit project verify')

    const retiredAudit = await runCli(['project', 'qa', 'sdk-audit', '--json'])
    expect(retiredAudit.exitCode).toBe(2)
    expect(retiredAudit.result.envelope.error?.code).toBe('UNKNOWN_COMMAND')

    // Canonical contract audit and v0.5.0 safe short alias work cleanly
    const canonicalAudit = await runCli(['doctor', '--scope', 'contract', '--json'])
    expect(canonicalAudit.exitCode).toBe(0)
    expect(canonicalAudit.result.envelope.command_id).toBe('base.doctor')
    expect((canonicalAudit.result.envelope.data as { scope?: string })?.scope).toBe('contract')

    const safeLsAlias = await runCli(['project', 'ls', '--help', '--json'])
    expect(safeLsAlias.exitCode).toBe(0)
    expect(safeLsAlias.result.envelope.command_id).toBe('project.list')
  })

  it('allows --message alias on ops ticket comment without requiring --body', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-tk-msg-'))
    try {
      const created = await runCli(
        ['ops', 'ticket', 'create', '--project', 'demo', '--title', 'Test ticket', '--env', 'local', '--dir', tmp, '--json'],
        { cwd: tmp },
      )
      expect(created.exitCode).toBe(0)
      const tid = (created.result.envelope.data as { ticket?: { ticket_id?: string }; ticket_id?: string })?.ticket?.ticket_id ??
        (created.result.envelope.data as { ticket_id?: string })?.ticket_id
      expect(tid).toBeTruthy()
      const res = await runCli(
        ['ops', 'ticket', 'comment', '--id', String(tid), '--message', 'hello world', '--env', 'local', '--dir', tmp, '--json'],
        { cwd: tmp },
      )
      expect(res.exitCode).toBe(0)
      expect(res.result.envelope.ok).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('allows read-only SQL REPLACE() function in db query while blocking REPLACE INTO', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-db-replace-'))
    try {
      const okRes = await runCli(
        ['project', 'db', 'query', '--sql', "SELECT REPLACE('a-b', '-', '_') AS clean", '--env', 'local', '--dry-run', '--json'],
        { cwd: tmp },
      )
      expect(okRes.exitCode).toBe(0)

      const blockedRes = await runCli(
        ['project', 'db', 'query', '--sql', "REPLACE INTO users (id) VALUES ('1')", '--env', 'local', '--dry-run', '--json'],
        { cwd: tmp },
      )
      expect(blockedRes.exitCode).toBe(6)
      expect(blockedRes.result.envelope.error?.code).toBe('SQL_WRITE_FORBIDDEN')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('does not treat CLOUDFLARE_API_TOKEN alone as AISaaS Console authentication in whoami', async () => {
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    const prevHome = process.env.AISAAS_HOME_DIR
    const prevConsole = process.env.AISAAS_CONSOLE_TOKEN
    const prevDash = process.env.DASHBOARD_API_TOKEN
    const prevCtrl = process.env.AISAAS_CONTROL_TOKEN
    const prevTok = process.env.AISAAS_TOKEN
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-whoami-cf-'))
    try {
      process.env.AISAAS_HOME_DIR = tmp
      process.env.CLOUDFLARE_API_TOKEN = 'cf_test_only_token'
      delete process.env.AISAAS_CONSOLE_TOKEN
      delete process.env.DASHBOARD_API_TOKEN
      delete process.env.AISAAS_CONTROL_TOKEN
      delete process.env.AISAAS_TOKEN

      const res = await runCli(['whoami', '--json'], { cwd: tmp })
      expect(res.exitCode).toBe(0)
      const data = res.result.envelope.data as {
        authenticated: boolean
        cloudflare_authenticated: boolean
      }
      expect(data.authenticated).toBe(false)
      expect(data.cloudflare_authenticated).toBe(true)
    } finally {
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
      if (prevConsole !== undefined) process.env.AISAAS_CONSOLE_TOKEN = prevConsole
      if (prevDash !== undefined) process.env.DASHBOARD_API_TOKEN = prevDash
      if (prevCtrl !== undefined) process.env.AISAAS_CONTROL_TOKEN = prevCtrl
      if (prevTok !== undefined) process.env.AISAAS_TOKEN = prevTok
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('extracts src/api routes, raw SQL UPDATE/DELETE/JOIN edges, multiple entitlements/models, and avoids noindex false positives', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-graph-hardening-'))
    try {
      mkdirSync(join(tmp, 'src', 'api'), { recursive: true })
      mkdirSync(join(tmp, 'database'), { recursive: true })
      mkdirSync(join(tmp, 'web', 'src', 'pages'), { recursive: true })

      writeFileSync(
        join(tmp, 'database', 'schema.ts'),
        `export const orders = sqliteTable('orders', { id: text('id') })\nexport const users = sqliteTable('users', { id: text('id') })\n`,
      )
      writeFileSync(
        join(tmp, 'src', 'api', 'sync.ts'),
        [
          `// Commented out: feature: 'phantom_entitlement', model: 'phantom-model'`,
          `export async function handle(db: any) {`,
          `  const gates = [{ feature: 'pro_sync' }, { feature: 'batch_export' }]`,
          `  const models = [{ model: 'gpt-4o-mini' }, { model: 'claude-3-5-haiku' }]`,
          `  await db.run('UPDATE orders SET status = 1 JOIN users ON users.id = orders.id')`,
          `  await db.run('DELETE FROM orders WHERE id = ?')`,
          `}`,
        ].join('\n'),
      )
      writeFileSync(
        join(tmp, 'web', 'src', 'pages', 'HomePage.tsx'),
        `// Do not set noindex here\nexport function HomePage() { const noindex = false; return <main><h1>Hello</h1></main> }\n`,
      )

      const graph = compileAppGraph(tmp)
      const nodeIds = new Set(graph.nodes.map((n) => n.id))
      expect(nodeIds.has('action:sync')).toBe(true)
      expect(nodeIds.has('entitlement:pro_sync')).toBe(true)
      expect(nodeIds.has('entitlement:batch_export')).toBe(true)
      expect(nodeIds.has('entitlement:phantom_entitlement')).toBe(false)
      expect(nodeIds.has('model:gpt-4o-mini')).toBe(true)
      expect(nodeIds.has('model:claude-3-5-haiku')).toBe(true)
      expect(nodeIds.has('model:phantom-model')).toBe(false)

      const homePage = graph.nodes.find((n) => n.id === 'page:/')
      expect(homePage?.meta?.noindex).toBe(false)

      expect(graph.edges.some((e) => e.from === 'action:sync' && e.to === 'table:orders' && e.kind === 'writes')).toBe(true)
      expect(graph.edges.some((e) => e.from === 'action:sync' && e.to === 'table:users' && e.kind === 'reads')).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
