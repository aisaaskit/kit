import { describe, it, afterEach, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { syncQAEvents } from '../services/ops/events-sync.js'

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qa-sync-'))
  dirs.push(dir)
  mkdirSync(join(dir, '.aisaas'))
  writeFileSync(
    join(dir, '.aisaas/profile.yaml'),
    'project_id: demo\nfunnels:\n  - id: tool\n    events: [tool_started, tool_generated]\n',
  )
  const path = join(dir, '.wrangler/state/v3/d1/local')
  mkdirSync(path, { recursive: true })
  const db = new DatabaseSync(join(path, 'project.sqlite'))
  db.exec(`CREATE TABLE first_party_events(event_id,event_name,visitor_id,path,occurred_at,is_internal);
   INSERT INTO first_party_events VALUES
   ('qa','tool_generated','v1','/?private=1','2026-12-19T00:00:00Z',1),
   ('real','tool_generated','v2','/','2026-12-19T00:00:00Z',0);`)
  db.close()
  return {
    dir,
    env: 'sandbox',
    all: false,
    dryRun: false,
    token: 'test',
    dashboardUrl: 'http://127.0.0.1:9012',
  }
}
describe('QA events sync', () => {
  it('refuses non-sandbox targets and does not send dry-run events', async () => {
    const opts = fixture()
    const send = vi.fn()
    vi.stubGlobal('fetch', send)
    await expect(syncQAEvents({ ...opts, env: 'production' })).rejects.toThrow('sandbox')
    await expect(syncQAEvents({ ...opts, dryRun: true })).resolves.toMatchObject({
      total_local: 1,
      accepted: 0,
    })
    expect(send).not.toHaveBeenCalled()
  })
  it('fails closed on incomplete ack and only checkpoints after a full batch confirmation', async () => {
    const opts = fixture()
    let calls = 0
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      if (url.pathname === '/v1/control/projects') {
        expect(init.method).toBe('GET')
        return Response.json({ projects: [{ project_id: 'demo' }] })
      }
      if (url.pathname.endsWith('/funnel')) return Response.json({ total_human_events: 0, excluded_qa_or_internal_events: 501 })
      expect(url.pathname).toBe('/v1/projects/demo/environments/sandbox/events/batch')
      const { events } = JSON.parse(String(init.body))
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        event_id: 'qa',
        path: '/',
        is_internal: true,
        traffic: 'internal',
        actor_key: 'v1',
      })
      calls++
      return Response.json({ accepted: [], duplicates: calls === 1 ? [] : ['qa'], rejected: [] })
    })
    await expect(syncQAEvents(opts)).rejects.toThrow('Incomplete')
    await expect(syncQAEvents(opts)).resolves.toMatchObject({ duplicates: 1 })
    await expect(syncQAEvents(opts)).resolves.toMatchObject({ unsynced_count: 0 })
    await expect(syncQAEvents({ ...opts, dashboardUrl: 'http://127.0.0.1:9013' })).resolves.toMatchObject({
      duplicates: 1,
    })
    expect(calls).toBe(3)
  })
})

function remoteFixture() {
  const opts = fixture()
  const { dir } = opts
  const binding = {
    binding: 'DB',
    database_id: 'aaaa1111-bbbb-4ccc-8ddd-eeee22223333',
    database_name: 'demo-sandbox-db',
  }
  const config = {
    env: { sandbox: { name: 'demo-sandbox', vars: { ENVIRONMENT: 'sandbox' }, d1_databases: [binding] } },
  }
  writeFileSync(join(dir, 'wrangler.jsonc'), JSON.stringify(config))
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
  writeFileSync(
    join(dir, 'node_modules/.bin/wrangler'),
    `#!/usr/bin/env node
const assert=require('node:assert/strict')
const args=process.argv.slice(2)
assert.deepEqual(args.slice(0,-1), ['d1','execute','DB','--config','wrangler.jsonc','--remote','--env','sandbox','--json','--command'])
const sql=args.at(-1)
assert.ok(sql.startsWith('SELECT rowid AS seq,event_id,event_name,visitor_id,path,occurred_at,is_internal FROM first_party_events WHERE is_internal=1 AND rowid > '))
assert.ok(sql.endsWith(' ORDER BY rowid LIMIT 500'))
const cursor=Number(sql.split('rowid > ')[1].split(' ')[0])
assert.ok(cursor===0||cursor===1000)
const results=Array.from({length:cursor?1:500},(_,i)=>{
 const seq=cursor+2*(i+1)
 return {seq,event_id:'ev-'+seq,event_name:'tool_generated',visitor_id:'v',is_internal:1,path:'/report?private=1',occurred_at:'2026-12-19T00:00:00Z'}
})
console.log(JSON.stringify([{success:true,results}]))
`,
    { mode: 0o700 },
  )
  return { ...opts, remote: true, config, binding }
}

it('remote sandbox reads only QA rows with keyset pagination and isolates saved credentials', async () => {
  const opts = remoteFixture()
  vi.stubEnv('HOME', opts.dir)
  try {
    mkdirSync(join(opts.dir, '.config/aisaas'), { recursive: true })
    writeFileSync(
      join(opts.dir, '.config/aisaas/sandbox.env'),
      'DASHBOARD_API_TOKEN=fixture-only\nDASHBOARD_SANDBOX_URL=https://qa.example.org\n',
    )
    const send = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.origin).toBe('https://qa.example.org')
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-only')
      if (url.pathname === '/v1/control/projects')
        return Response.json({ projects: [{ project_id: 'demo' }] })
      if (url.pathname.endsWith('/funnel')) return Response.json({ total_human_events: 0, excluded_qa_or_internal_events: 501 })
      const { events } = JSON.parse(String(init.body))
      expect(events[0].path).toBe('/report')
      expect(events[0].seq).toBeUndefined()
      return Response.json({
        accepted: events.map((e: { event_id: string }) => e.event_id),
        duplicates: [],
        rejected: [],
      })
    })
    vi.stubGlobal('fetch', send)
    const config = { ...opts, token: undefined, dashboardUrl: undefined }
    await expect(syncQAEvents({ ...config, dashboardUrl: 'https://override.example.org' })).rejects.toThrow(
      'Configure',
    )
    await expect(syncQAEvents({ ...config, dryRun: true })).resolves.toMatchObject({
      source: 'remote',
      total_remote: 501,
    })
    expect(send).not.toHaveBeenCalled()
    await expect(syncQAEvents(config)).resolves.toMatchObject({ accepted: 501, excluded_qa_events: 501 })
    expect(send).toHaveBeenCalledTimes(4)
    await expect(syncQAEvents(config)).resolves.toMatchObject({ unsynced_count: 0 })
  } finally {
    vi.unstubAllEnvs()
  }
})

it('rejects remote environment and project mismatches before issuing a query', async () => {
  const opts = remoteFixture()
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const item of [
    { ...opts.config, d1_databases: [opts.binding] },
    { env: { ...opts.config.env, production: { d1_databases: [opts.binding] } } },
    { env: { sandbox: { ...opts.config.env.sandbox, name: 'other-project' } } },
    { env: { sandbox: { ...opts.config.env.sandbox, vars: { ENVIRONMENT: 'production' } } } },
  ]) {
    writeFileSync(join(opts.dir, 'wrangler.jsonc'), JSON.stringify(item))
    await expect(syncQAEvents(opts)).rejects.toThrow('isolated sandbox DB')
  }
  expect(send).not.toHaveBeenCalled()
})
