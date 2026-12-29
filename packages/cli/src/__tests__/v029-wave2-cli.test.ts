import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import { compileAppGraph } from '../services/project/graph.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.9 Wave 2 CLI P1 defect fixes', () => {
  describe('TK-4fffcdb121d9: AppGraph merges multiple HTTP methods on the same route path', () => {
    it('merges separate app.post and app.get declarations on the same path into sorted GET|POST and unions emits/table edges', async () => {
      const dir = makeTempDir('aisaas-graph-merge-methods-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'shared'), { recursive: true })
      mkdirSync(join(dir, 'database'), { recursive: true })

      writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'feedfinch-demo' }\n`, 'utf8')
      writeFileSync(
        join(dir, 'database', 'schema.ts'),
        `export const archives = sqliteTable('archives', {})\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'shared', 'tracking.ts'),
        `export const tracking = {
  events: {
    archive_saved: { source: 'server', passive: false, destinations: ['first_party'] },
    archive_viewed: { source: 'server', passive: false, destinations: ['first_party'] },
    item_created: { source: 'server', passive: false, destinations: ['first_party'] },
    item_listed: { source: 'server', passive: false, destinations: ['first_party'] },
    item_deleted: { source: 'server', passive: false, destinations: ['first_party'] },
  },
}
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'archive.ts'),
        `import { Hono } from 'hono'
const app = new Hono()

app.post('/api/archive', async (c) => {
  await db.insert(archives).values({})
  emit(c, 'archive_saved')
  return c.json({ ok: true })
})

app.get('/api/archive', async (c) => {
  const rows = await db.select().from(archives)
  emit(c, 'archive_viewed')
  return c.json({ rows })
})

app.on(['POST', 'GET'], '/api/sync', async (c) => c.json({ ok: true }))
app.get('/api/sync', async (c) => c.json({ ok: true }))

export default app
`,
        'utf8',
      )
      // Cross-file registrations on the same path (/api/items)
      writeFileSync(
        join(dir, 'server', 'items-write.ts'),
        `export function registerItemWrites(app: any) {
  app.post('/api/items', async (c: any) => {
    emit(c, 'item_created')
    return c.json({ ok: true })
  })
  app.delete('/api/items', async (c: any) => {
    emit(c, 'item_deleted')
    return c.json({ ok: true })
  })
}
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'items-read.ts'),
        `export function registerItemReads(app: any) {
  app.get('/api/items', async (c: any) => {
    emit(c, 'item_listed')
    return c.json({ items: [] })
  })
}
`,
        'utf8',
      )

      const graph = compileAppGraph(dir)
      const archiveNode = graph.nodes.find((n) => n.id === 'action:archive')
      expect(archiveNode?.meta.http).toBe('GET|POST /api/archive')

      const archiveEmits = graph.edges
        .filter((e) => e.from === 'action:archive' && e.kind === 'emits')
        .map((e) => e.to)
        .sort()
      expect(archiveEmits).toEqual(['tracking_event:archive_saved', 'tracking_event:archive_viewed'])

      const archiveTableKinds = graph.edges
        .filter((e) => e.from === 'action:archive' && e.to === 'table:archives')
        .map((e) => e.kind)
        .sort()
      expect(archiveTableKinds).toEqual(['reads', 'writes'])

      // Deduplicated & sorted methods even when app.on + app.get overlap
      const syncNode = graph.nodes.find((n) => n.id === 'action:sync')
      expect(syncNode?.meta.http).toBe('GET|POST /api/sync')

      // Cross-file merging on /api/items
      const itemsNode = graph.nodes.find((n) => n.id === 'action:items')
      expect(itemsNode?.meta.http).toBe('DELETE|GET|POST /api/items')
      const itemsEmits = graph.edges
        .filter((e) => e.from === 'action:items' && e.kind === 'emits')
        .map((e) => e.to)
        .sort()
      expect(itemsEmits).toEqual([
        'tracking_event:item_created',
        'tracking_event:item_deleted',
        'tracking_event:item_listed',
      ])

      // CLI `app graph export --no-write --json` reflects the merged methods
      const expRes = await runCli(['project', 'graph', 'export', '--dir', dir, '--no-write', '--json'])
      expect(expRes.exitCode).toBe(EXIT_CODES.OK)
      const exported = JSON.parse(expRes.stdout).data.graph as {
        nodes: Array<{ id: string; meta: { http?: string } }>
      }
      expect(exported.nodes.find((n) => n.id === 'action:archive')?.meta.http).toBe(
        'GET|POST /api/archive',
      )
    })
  })

  describe('TK-b994eed157c4: app verify --strict supports pure Google OAuth apps without legacy workspace.ts routes', () => {
    it('passes capability.auth, capability.billing, and app verify --strict when legacy workspace auth/demo/export routes are removed and archive/export lives in server/archive.ts', async () => {
      const root = makeTempDir('aisaas-pure-oauth-')
      const appDir = join(root, 'feedfinch')

      const initRes = await runCli(
        ['project', 'init', 'FeedFinch', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const addRes = await runCli(['project', 'add', 'billing', '--dir', appDir, '--json'], { cwd: root })
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      // Remove legacy local-key register/login/logout & legacy billing/demo + billing/export from server/workspace.ts
      const workspacePath = join(appDir, 'server', 'workspace.ts')
      const origWorkspace = readFileSync(workspacePath, 'utf8')
      const cutIdx = origWorkspace.indexOf("  app.post('/api/auth/register'")
      expect(cutIdx).toBeGreaterThan(0)
      const strippedWorkspace = `${origWorkspace.slice(0, cutIdx)}\n}\n`
      expect(strippedWorkspace).not.toContain('/api/auth/login')
      expect(strippedWorkspace).not.toContain('/api/auth/register')
      expect(strippedWorkspace).not.toContain('/api/auth/logout')
      expect(strippedWorkspace).not.toContain('/api/billing/demo')
      expect(strippedWorkspace).not.toContain('/api/billing/export')
      writeFileSync(workspacePath, strippedWorkspace, 'utf8')

      // Add server/archive.ts owning /api/archive + /api/export
      writeFileSync(
        join(appDir, 'server', 'archive.ts'),
        `import type { Hono } from 'hono'

export function registerArchive(app: Hono<any>) {
  app.post('/api/archive', async (c) => c.json({ ok: true }))
  app.get('/api/archive', async (c) => c.json({ items: [] }))
  app.get('/api/export', async (c) => c.text('csv'))
}
`,
        'utf8',
      )

      expect(capabilityReport(appDir, 'auth')).toEqual({
        name: 'auth',
        state: 'installed',
        missing: [],
      })
      expect(capabilityReport(appDir, 'billing')).toEqual({
        name: 'billing',
        state: 'installed',
        missing: [],
      })

      const verifyRes = await runCli(['project', 'verify', '--strict', '--dir', appDir, '--json'], {
        cwd: root,
      })
      expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
      const verifyBody = JSON.parse(verifyRes.stdout) as { ok: boolean; data: { passed: boolean } }
      expect(verifyBody.ok).toBe(true)
      expect(verifyBody.data.passed).toBe(true)
    })

    it('supports custom server file layouts for legacy auth and custom Paddle billing while still rejecting genuinely missing routes', () => {
      const dir = makeTempDir('aisaas-custom-cap-layout-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })

      writeFileSync(
        join(dir, 'database', 'migrations', '0002_accounts.sql'),
        'CREATE TABLE accounts (id TEXT); CREATE TABLE sessions (id TEXT);\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'database', 'migrations', '0003_commerce.sql'),
        'CREATE TABLE paddle_orders (id TEXT); CREATE TABLE paddle_events (id TEXT);\n',
        'utf8',
      )
      writeFileSync(join(dir, 'web', 'src', 'pages', 'login.astro'), '<h1>Sign in</h1>\n', 'utf8')
      writeFileSync(
        join(dir, 'tests', 'business.mjs'),
        `// register login logout checkout export 401\n`,
        'utf8',
      )

      // 1. No auth or billing routes at all -> both fail
      writeFileSync(join(dir, 'server', 'index.ts'), 'export default {}\n', 'utf8')
      expect(capabilityReport(dir, 'auth').state).toBe('declared')
      expect(capabilityReport(dir, 'billing').state).toBe('declared')

      // 2. Legacy auth routes in server/auth.ts (no workspace.ts, no commerce.ts) -> auth passes
      writeFileSync(
        join(dir, 'server', 'auth.ts'),
        `app.post('/api/auth/register', h); app.post('/api/auth/login', h); app.post('/api/auth/logout', h);\n`,
        'utf8',
      )
      expect(capabilityReport(dir, 'auth')).toEqual({ name: 'auth', state: 'installed', missing: [] })

      // 3. Billing route WITHOUT entitlement/export/archive -> billing still fails
      writeFileSync(
        join(dir, 'server', 'billing.ts'),
        `app.post('/api/billing/paddle', h); app.post('/api/webhooks/paddle', h);\n`,
        'utf8',
      )
      expect(capabilityReport(dir, 'billing').state).toBe('declared')

      // 4. Adding server/archive.ts with /api/archive satisfies billing entitlement/export/archive
      writeFileSync(
        join(dir, 'server', 'archive.ts'),
        `app.get('/api/archive', h);\n`,
        'utf8',
      )
      expect(capabilityReport(dir, 'billing')).toEqual({
        name: 'billing',
        state: 'installed',
        missing: [],
      })
    })
  })

  describe('TK-77aeeb9d8bfd: env.diff surfaces 2-of-3 keys and avoids flagging wrangler vars as extra_keys without .env.example', () => {
    it('reports missing_by_env and partial_var_keys for 2-of-3 keys like OPENROUTER_MODEL and keeps extra_keys empty when .env.example is absent', async () => {
      const dir = makeTempDir('aisaas-env-diff-v029-')
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'hscodekit',
            vars: {
              ENVIRONMENT: 'local',
              SHARED_FLAG: 'on',
              LOCAL_ONLY: '1',
            },
            env: {
              sandbox: {
                name: 'hscodekit-sandbox',
                vars: {
                  ENVIRONMENT: 'sandbox',
                  SHARED_FLAG: 'on',
                  OPENROUTER_MODEL: 'openai/gpt-4o-mini',
                  SANDBOX_ONLY: '1',
                },
              },
              production: {
                name: 'hscodekit-prod',
                vars: {
                  ENVIRONMENT: 'production',
                  SHARED_FLAG: 'on',
                  OPENROUTER_MODEL: 'openai/gpt-4o-mini',
                  PROD_ONLY: '1',
                },
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      )

      // No .env.example exists!
      const resNoExample = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', dir, '--json'])
      expect(resNoExample.exitCode).toBe(EXIT_CODES.OK)
      const dataNoExample = JSON.parse(resNoExample.stdout).data as {
        in_sync: boolean
        required_count: number
        extra_count: number
        extra_keys: string[]
        wrangler_var_keys: string[]
        configured_keys: string[]
        sources: { example_file: string | null }
        environments_diff: {
          shared_var_keys: string[]
          only_in_local: string[]
          only_in_sandbox: string[]
          only_in_production: string[]
          missing_by_env: Record<'local' | 'sandbox' | 'production', string[]>
          partial_var_keys: Record<string, string[]>
        }
      }

      expect(dataNoExample.sources.example_file).toBeNull()
      expect(dataNoExample.in_sync).toBe(true)
      expect(dataNoExample.required_count).toBe(0)
      expect(dataNoExample.extra_count).toBe(0)
      expect(dataNoExample.extra_keys).toEqual([])
      expect(dataNoExample.wrangler_var_keys).toEqual([
        'ENVIRONMENT',
        'OPENROUTER_MODEL',
        'SANDBOX_ONLY',
        'SHARED_FLAG',
      ])
      expect(dataNoExample.configured_keys).toEqual(dataNoExample.wrangler_var_keys)

      // 2-of-3 key OPENROUTER_MODEL is NEVER dropped!
      expect(dataNoExample.environments_diff.shared_var_keys).toEqual(['ENVIRONMENT', 'SHARED_FLAG'])
      expect(dataNoExample.environments_diff.only_in_local).toEqual(['LOCAL_ONLY'])
      expect(dataNoExample.environments_diff.only_in_sandbox).toEqual(['SANDBOX_ONLY'])
      expect(dataNoExample.environments_diff.only_in_production).toEqual(['PROD_ONLY'])
      expect(dataNoExample.environments_diff.missing_by_env).toEqual({
        local: ['OPENROUTER_MODEL', 'PROD_ONLY', 'SANDBOX_ONLY'],
        sandbox: ['LOCAL_ONLY', 'PROD_ONLY'],
        production: ['LOCAL_ONLY', 'SANDBOX_ONLY'],
      })
      expect(dataNoExample.environments_diff.partial_var_keys).toEqual({
        LOCAL_ONLY: ['local'],
        OPENROUTER_MODEL: ['sandbox', 'production'],
        PROD_ONLY: ['production'],
        SANDBOX_ONLY: ['sandbox'],
      })

      // When .env.example IS present, extra_keys and present_keys compare accurately against it
      writeFileSync(join(dir, '.env.example'), 'ENVIRONMENT=\nSHARED_FLAG=\nREQUIRED_MISSING=\n', 'utf8')
      const resWithExample = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', dir, '--json'])
      expect(resWithExample.exitCode).toBe(EXIT_CODES.OK)
      const dataWithExample = JSON.parse(resWithExample.stdout).data as {
        in_sync: boolean
        present_keys: string[]
        missing_keys: string[]
        extra_keys: string[]
        extra_count: number
        sources: { example_file: string | null }
      }
      expect(dataWithExample.sources.example_file).toBe('.env.example')
      expect(dataWithExample.in_sync).toBe(false)
      expect(dataWithExample.present_keys).toEqual(['ENVIRONMENT', 'SHARED_FLAG'])
      expect(dataWithExample.missing_keys).toEqual(['REQUIRED_MISSING'])
      expect(dataWithExample.extra_keys).toEqual(['OPENROUTER_MODEL', 'SANDBOX_ONLY'])
      expect(dataWithExample.extra_count).toBe(2)
    })
  })

  describe('TK-3e4fe189a35b: ticket.close does not double-write close note comment when Dashboard already persisted it', () => {
    it('skips fallback POST /comments when PATCH returns thread_seq > 0 (Dashboard v0.2.8+)', async () => {
      const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        calls.push({ method, url, body })

        if (method === 'PATCH' && url.endsWith('/v1/control/tickets/TK-101')) {
          return new Response(
            JSON.stringify({
              ticket_id: 'TK-101',
              status: 'done',
              thread_seq: 1,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ error: 'unexpected_call' }), { status: 500 })
      })

      const res = await runCli([
        'ops',
        'ticket',
        'close',
        'TK-101',
        '--env',
        'sandbox',
        '--reason',
        'fixed',
        '--note',
        'Fixed root cause in PR #7',
        '--author',
        'coder-1',
        '--url',
        'https://dash.test',
        '--token',
        'tok-test',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as Record<string, unknown>
      expect(data.status).toBe('done')
      expect(data.note).toBe('Fixed root cause in PR #7')
      expect(data.note_recorded).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.method).toBe('PATCH')
    })

    it('skips fallback POST /comments when POST /close returns note_persisted: true', async () => {
      const calls: Array<{ method: string; url: string }> = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        calls.push({ method, url })

        if (method === 'PATCH' && url.endsWith('/v1/control/tickets/TK-102')) {
          return new Response('Method Not Allowed', { status: 405 })
        }
        if (method === 'POST' && url.endsWith('/v1/control/tickets/TK-102/close')) {
          return new Response(
            JSON.stringify({
              ticket_id: 'TK-102',
              status: 'done',
              note_persisted: true,
              thread_seq: 2,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ error: 'unexpected_call' }), { status: 500 })
      })

      const res = await runCli([
        'ops',
        'ticket',
        'close',
        'TK-102',
        '--env',
        'production',
        '--reason',
        'fixed',
        '--note',
        'Verified in prod',
        '--url',
        'https://dash.test',
        '--token',
        'tok-test',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as Record<string, unknown>
      expect(data.note_recorded).toBe(true)
      expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
        'PATCH /v1/control/tickets/TK-102',
        'POST /v1/control/tickets/TK-102/close',
      ])
    })

    it('still posts fallback comment when Dashboard returns thread_seq === 0 or explicit note_persisted === false', async () => {
      for (const mockPatchPayload of [
        { ticket_id: 'TK-103', status: 'done', thread_seq: 0 },
        { ticket_id: 'TK-103', status: 'done', thread_seq: 3, note_persisted: false },
      ]) {
        const calls: Array<{ method: string; url: string }> = []
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          const method = init?.method ?? 'GET'
          calls.push({ method, url })

          if (method === 'PATCH' && url.endsWith('/v1/control/tickets/TK-103')) {
            return new Response(JSON.stringify(mockPatchPayload), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          if (method === 'POST' && url.endsWith('/v1/control/tickets/TK-103/comments')) {
            return new Response(JSON.stringify({ ok: true, comment_id: 'cmt-fallback' }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
        })

        const res = await runCli([
          'ops',
          'ticket',
          'close',
          'TK-103',
          '--env',
          'sandbox',
          '--reason',
          'fixed',
          '--note',
          'Legacy dashboard fallback note',
          '--url',
          'https://dash.test',
          '--token',
          'tok-test',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        expect(JSON.parse(res.stdout).data.note_recorded).toBe(true)
        expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
          'PATCH /v1/control/tickets/TK-103',
          'POST /v1/control/tickets/TK-103/comments',
        ])
      }
    })
  })
})
