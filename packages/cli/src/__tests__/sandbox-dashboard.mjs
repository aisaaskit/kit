// Run against a built Dashboard and an existing generated project containing local QA events.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [repo, project, bin] = process.argv.slice(2)
const { createNodeSqliteAdapter } = await import(pathToFileURL(resolve(repo, 'dist/db/node-sqlite.js')))
const { createApp } = await import(pathToFileURL(resolve(repo, 'dist/worker/app.js')))
const apiToken = crypto.randomUUID()
const db = await createNodeSqliteAdapter(':memory:')
const app = createApp({ db, apiToken })
const server = createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const response = await app.request(req.url, {
      headers: req.headers,
      method: req.method,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    })
    res.writeHead(response.status, { 'content-type': 'application/json' })
    res.end(await response.text())
  } catch {
    res.writeHead(500).end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const env = {
    ...process.env,
    AISAAS_CONTROL_TOKEN: apiToken,
    AISAAS_DASHBOARD_URL: 'http://127.0.0.1:' + server.address().port,
  }
  async function run(...flags) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [resolve(bin), 'obs', 'events', 'sync', '--env', 'sandbox', '--json', ...flags],
      { cwd: resolve(project), env },
    )
    const { ok, data } = JSON.parse(stdout)
    assert(ok)
    return data
  }
  const dry = await run('--dry-run')
  const first = await run('--all')
  const resume = await run()
  const replay = await run('--all')
  assert(dry.total_local > 0)
  assert(first.registered)
  assert.equal(first.accepted, dry.total_local)
  assert.equal(resume.unsynced_count, 0)
  assert.equal(replay.duplicates, first.accepted)
  assert.equal(replay.human_events, 0)
  console.log(JSON.stringify({ dry, first, resume, replay }, null, 2))
} finally {
  server.close()
}
