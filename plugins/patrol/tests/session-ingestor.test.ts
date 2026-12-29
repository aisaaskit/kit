import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { LoopLogEntry, LoopLogEntrySchema } from '@aisaaskit/contracts'
import {
  classifyCommandFriction,
  formatLoopLogSummaryHuman,
  FRICTION_CODES,
  ingestAndSyncSessionFriction,
  isFrictionLoopLogEntry,
  mergeAndDedupeLoopLogs,
  sanitizeCommandSignal,
  scanAgentSessionsForFriction,
  summarizeLoopLogs,
} from '../src/session-ingestor.js'
import { DashboardHttpClient } from '../src/dashboard-http-client.js'
import { runDaemonTick } from '../src/cli-daemon.js'
import { execute as executePatrol } from '../entry.mjs'

const tempDirs: string[] = []

function makeTempDir(prefix = 'aisaas-session-ingestor-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/**
 * Encodes a string as a protobuf wire-type 2 (length-delimited) field.
 */
function encodePbStringField(fieldNum: number, value: string): Buffer {
  const strBuf = Buffer.from(value, 'utf8')
  const tag = (fieldNum << 3) | 2
  const lenBytes: number[] = []
  let len = strBuf.length
  while (len >= 0x80) {
    lenBytes.push((len & 0x7f) | 0x80)
    len >>>= 7
  }
  lenBytes.push(len)
  return Buffer.concat([Buffer.from([tag, ...lenBytes]), strBuf])
}

/**
 * Builds a synthetic AGY CLI protobuf-like step_payload containing JSON tool args + output.
 */
function buildAgyStepPayload(commandLine: string, exitCode = 0, extra = ''): Buffer {
  const jsonArgs = JSON.stringify({ CommandLine: commandLine, WaitMsBeforeAsync: 5000 })
  const output = `Command exited with code ${exitCode}.\n${extra}`
  return Buffer.concat([
    encodePbStringField(1, 'run_command'),
    encodePbStringField(2, jsonArgs),
    encodePbStringField(3, output),
  ])
}

async function startMockLoopLogsServer(expectedToken: string): Promise<{
  baseUrl: string
  receivedBatches: Array<{ auth: string | undefined; logs: LoopLogEntry[] }>
  close: () => Promise<void>
}> {
  const receivedBatches: Array<{ auth: string | undefined; logs: LoopLogEntry[] }> = []

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/v1/control/loop-logs/batch') {
      const auth = req.headers.authorization
      if (auth !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { logs: LoopLogEntry[] }
        receivedBatches.push({ auth, logs: body.logs ?? [] })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            accepted: (body.logs ?? []).map((l) => l.log_id),
            duplicates: [],
          }),
        )
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    receivedBatches,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('session-ingestor: Agent Session-to-L4 Friction & Workaround Ingestor', () => {
  it('strictly redacts Bearer tokens, API keys, passwords, cookies, emails, and home paths', () => {
    const raw =
      'env -u CLOUDFLARE_API_TOKEN API_KEY=super_secret_val curl -H "Authorization: Bearer secret_tok_12345" ' +
      '-H "Cookie: sid=abc999" https://alice:hunter2@api.example.com/v1?token=tok_xyz987 ' +
      '--token sk-ant-test1234567890abcd /Users/alice/repos/demo mailto:alice@example.com'

    const sanitized = sanitizeCommandSignal(raw, 400)
    expect(sanitized).not.toContain('secret_tok_12345')
    expect(sanitized).not.toContain('super_secret_val')
    expect(sanitized).not.toContain('abc999')
    expect(sanitized).not.toContain('hunter2')
    expect(sanitized).not.toContain('tok_xyz987')
    expect(sanitized).not.toContain('sk-ant-test1234567890abcd')
    expect(sanitized).not.toContain('alice@example.com')
    expect(sanitized).not.toContain('/Users/alice')
    expect(sanitized).toContain('[REDACTED]')
    expect(sanitized).toContain('~/repos/demo')

    // Enforces 160-char max length by default
    const capped = sanitizeCommandSignal(raw)
    expect(capped.length).toBeLessThanOrEqual(160)
  })

  it('extracts structured L2 LoopLogEntry items from AGY SQLite + AGY JSONL + Claude JSONL with zero leaked secrets and zero duplicates on re-run', () => {
    const root = makeTempDir()
    const stateDir = join(root, 'state')
    const agyConvDir = join(root, 'agy-conversations')
    const agyBrainDir = join(root, 'agy-brain')
    const claudeProjDir = join(root, 'claude-projects')

    mkdirSync(stateDir, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })
    mkdirSync(join(agyBrainDir, 'conv-desktop-1', '.system_generated', 'logs'), { recursive: true })
    mkdirSync(join(claudeProjDir, '-Users-alice-repos-draftlens'), { recursive: true })

    // 1. Create synthetic AGY SQLite DB with wrangler + playwright workarounds + fake Bearer secret
    const dbPath = join(agyConvDir, 'agy-sess-001.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 3,
        step_payload BLOB,
        error_details BLOB
      );
    `)
    const insertStmt = db.prepare(
      `INSERT INTO steps (idx, step_type, status, step_payload, error_details) VALUES (?, ?, ?, ?, ?)`,
    )
    // idx 0: USER_INPUT prompt mentioning wrangler & chromium.launch — must be skipped!
    insertStmt.run(
      0,
      14,
      3,
      buildAgyStepPayload('Do not run wrangler d1 create or chromium.launch manually'),
      null,
    )
    // idx 1: wrangler workaround with Bearer secret_tok_12345
    insertStmt.run(
      1,
      132,
      3,
      buildAgyStepPayload(
        'env -u CLOUDFLARE_API_TOKEN npx wrangler d1 create foo -H "Authorization: Bearer secret_tok_12345"',
        0,
      ),
      null,
    )
    // idx 2: ad-hoc playwright chromium.launch() workaround
    insertStmt.run(
      2,
      132,
      3,
      buildAgyStepPayload(
        'node -e "const { chromium } = require(\'playwright\'); chromium.launch({ headless: true })" --token sk-secret1234567890abcdef',
        0,
      ),
      null,
    )
    db.close()

    // 2. Create synthetic AGY Desktop JSONL transcript (batch wrapper + command failure)
    const agyJsonlPath = join(agyBrainDir, 'conv-desktop-1', '.system_generated', 'logs', 'transcript.jsonl')
    writeFileSync(
      agyJsonlPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-21T10:00:00Z',
          tool_calls: [
            {
              name: 'run_command',
              args: {
                CommandLine:
                  'python3 -c "import subprocess\nfor s in sites: subprocess.run([\'aisaas\', \'discover\', s])"',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-12-21T10:00:05Z',
          content: 'Command exited with code 0.\nDone',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-21T10:01:00Z',
          tool_calls: [
            {
              name: 'run_command',
              args: {
                CommandLine: 'aisaas qa walkthrough --app my-site --token secret_tok_99999',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 4,
          type: 'GENERIC',
          created_at: '2026-12-21T10:01:10Z',
          content: 'Command exited with code 2.\nError: page timeout',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // 3. Create synthetic Claude Code JSONL transcript (wrangler workaround + failing aisaas command)
    const claudeJsonlPath = join(claudeProjDir, '-Users-alice-repos-draftlens', 'claude-sess-01.jsonl')
    writeFileSync(
      claudeJsonlPath,
      [
        JSON.stringify({
          sessionId: 'claude-sess-01',
          cwd: '/Users/alice/repos/draftlens',
          timestamp: '2026-12-21T11:00:00Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'Bash',
                input: {
                  command: 'wrangler d1 migrations apply prod_db --remote # Bearer secret_tok_12345',
                },
              },
              {
                type: 'tool_use',
                id: 'toolu_2',
                name: 'Bash',
                input: {
                  command: 'aisaas deploy --env sandbox --token tok_leak_test_888',
                },
              },
            ],
          },
        }),
        JSON.stringify({
          sessionId: 'claude-sess-01',
          cwd: '/Users/alice/repos/draftlens',
          timestamp: '2026-12-21T11:00:12Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_2',
                is_error: true,
                content: 'Command exited with code 3.\nDeploy failed',
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // First scan
    const first = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: agyConvDir,
      agyBrainDir,
      claudeProjectsDir: claudeProjDir,
      clock: () => new Date('2026-12-21T12:00:00Z'),
    })

    expect(first.sessionsScanned).toBe(3)
    expect(first.entries).toHaveLength(6)

    // Every entry must strictly satisfy LoopLogEntrySchema and L2/production conventions
    for (const entry of first.entries) {
      expect(() => LoopLogEntrySchema.parse(entry)).not.toThrow()
      expect(entry.loop_id).toBe('L2_sdk_cli_qa_repair')
      expect(entry.workflow_id).toBe('session:friction_ingestor')
      expect(entry.phase).toBe('detect')
      expect(entry.outcome).toBe('failed')
      expect(entry.verdict).toBe('failed')
      expect(entry.failure_category).toBe('tool_or_cli_error')
      expect(entry.env).toBe('production')
      expect((entry.command ?? '').length).toBeLessThanOrEqual(160)
    }

    // Verify exact failure_codes extracted
    const codes = first.entries.map((e) => e.failure_code)
    expect(codes.filter((c) => c === FRICTION_CODES.CLI_WORKAROUND_WRANGLER)).toHaveLength(2)
    expect(codes.filter((c) => c === FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT)).toHaveLength(1)
    expect(codes.filter((c) => c === FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT)).toHaveLength(1)
    expect(codes.filter((c) => c === FRICTION_CODES.COMMAND_FAILURE_PATTERN)).toHaveLength(2)

    // Verify project_id inference
    const claudeEntries = first.entries.filter((e) => e.model_profile_id === 'claude_jsonl')
    expect(claudeEntries.every((e) => e.project_id === 'draftlens')).toBe(true)
    const agyFailEntry = first.entries.find(
      (e) => e.model_profile_id === 'agy_jsonl' && e.failure_code === FRICTION_CODES.COMMAND_FAILURE_PATTERN,
    )
    expect(agyFailEntry?.project_id).toBe('my-site')

    // ZERO leaked secrets anywhere in serialized output
    const serializedAll = JSON.stringify(first.entries)
    expect(serializedAll).not.toContain('secret_tok_12345')
    expect(serializedAll).not.toContain('sk-secret1234567890abcdef')
    expect(serializedAll).not.toContain('secret_tok_99999')
    expect(serializedAll).not.toContain('tok_leak_test_888')
    expect(serializedAll).not.toContain('/Users/alice')

    // Second scan on unchanged files must emit 0 duplicates
    const second = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: agyConvDir,
      agyBrainDir,
      claudeProjectsDir: claudeProjDir,
      clock: () => new Date('2026-12-21T12:05:00Z'),
    })
    expect(second.entries).toHaveLength(0)
    expect(second.sessionsScanned).toBe(0)

    // Append a new step (idx = 3) to SQLite DB -> ONLY the new step is ingested!
    const dbAppend = new DatabaseSync(dbPath)
    dbAppend
      .prepare(
        `INSERT INTO steps (idx, step_type, status, step_payload, error_details) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        3,
        132,
        3,
        buildAgyStepPayload('CHROME=$(find ~/.cache/ms-playwright -name chrome) "$CHROME" --headless', 0),
        null,
      )
    dbAppend.close()
    // Ensure mtime advances even on coarse filesystems
    const future = new Date(Date.now() + 5000)
    utimesSync(dbPath, future, future)

    const third = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: agyConvDir,
      agyBrainDir,
      claudeProjectsDir: claudeProjDir,
      clock: () => new Date('2026-12-21T12:10:00Z'),
    })
    expect(third.entries).toHaveLength(1)
    expect(third.entries[0]?.failure_code).toBe(FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT)
    expect(third.entries[0]?.step_id).toContain('idx3')
  })

  it('gracefully skips missing directories, corrupt SQLite DBs, and malformed JSONL without throwing', () => {
    const root = makeTempDir()
    const stateDir = join(root, 'state')
    const agyConvDir = join(root, 'agy-corrupt')
    const claudeDir = join(root, 'claude-malformed')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })
    mkdirSync(join(claudeDir, 'proj-a'), { recursive: true })

    writeFileSync(join(agyConvDir, 'broken.db'), 'not-a-valid-sqlite-database', 'utf8')
    writeFileSync(join(claudeDir, 'proj-a', 'bad.jsonl'), '{not valid json\n\n{"ok":true}\n', 'utf8')

    const res = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: agyConvDir,
      agyBrainDir: join(root, 'does-not-exist'),
      claudeProjectsDir: claudeDir,
    })

    expect(res.entries).toEqual([])
  })

  it('ingestAndSyncSessionFriction appends to loop-logs.jsonl and POSTs batch to /v1/control/loop-logs/batch', async () => {
    const root = makeTempDir()
    const stateDir = join(root, 'state')
    const agyConvDir = join(root, 'agy-conversations')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })

    const dbPath = join(agyConvDir, 'sync-test.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 132,
        step_payload BLOB
      );
    `)
    db.prepare(`INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)`).run(
      1,
      132,
      buildAgyStepPayload('env -u CLOUDFLARE_API_TOKEN npx wrangler secret put CF_KEY', 0),
    )
    db.close()

    const mock = await startMockLoopLogsServer('test-sync-token')
    try {
      const res = await ingestAndSyncSessionFriction({
        stateDir,
        dashboardBaseUrl: mock.baseUrl,
        token: 'test-sync-token',
        agyConversationsDir: agyConvDir,
        agyBrainDir: join(root, 'empty-brain'),
        claudeProjectsDir: join(root, 'empty-claude'),
      })

      expect(res.ingested_count).toBe(1)
      expect(res.sessions_scanned).toBe(1)
      expect(res.synced).toBe(1)
      expect(res.sync_error).toBeUndefined()
      expect(res.logs).toHaveLength(1)
      expect(res.logs[0]?.failure_code).toBe(FRICTION_CODES.CLI_WORKAROUND_WRANGLER)

      // Verified JSONL file persisted locally
      const jsonlRaw = readFileSync(join(stateDir, 'loop-logs.jsonl'), 'utf8').trim().split('\n')
      expect(jsonlRaw).toHaveLength(1)
      expect(JSON.parse(jsonlRaw[0]!).failure_code).toBe(FRICTION_CODES.CLI_WORKAROUND_WRANGLER)

      // Verified HTTP POST reached mock /v1/control/loop-logs/batch
      expect(mock.receivedBatches).toHaveLength(1)
      expect(mock.receivedBatches[0]?.auth).toBe('Bearer test-sync-token')
      expect(mock.receivedBatches[0]?.logs).toHaveLength(1)
      expect(mock.receivedBatches[0]?.logs[0]?.loop_id).toBe('L2_sdk_cli_qa_repair')

      // Re-running ingestAndSyncSessionFriction produces 0 new entries & 0 extra POSTs
      const res2 = await ingestAndSyncSessionFriction({
        stateDir,
        dashboardBaseUrl: mock.baseUrl,
        token: 'test-sync-token',
        agyConversationsDir: agyConvDir,
        agyBrainDir: join(root, 'empty-brain'),
        claudeProjectsDir: join(root, 'empty-claude'),
      })
      expect(res2.ingested_count).toBe(0)
      expect(res2.synced).toBe(0)
      expect(mock.receivedBatches).toHaveLength(1)
    } finally {
      await mock.close()
    }
  })

  it('wires patrol.loops --ingest-sessions (with optional --sync) via patrol plugin entry', async () => {
    const root = makeTempDir()
    const stateDir = join(root, 'state')
    const agyConvDir = join(root, 'agy-conversations')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })

    const dbPath = join(agyConvDir, 'plugin-sess.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);`)
    db.prepare(`INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)`).run(
      1,
      132,
      buildAgyStepPayload('npx wrangler d1 create test_app_db', 0),
    )
    db.close()

    const mock = await startMockLoopLogsServer('plugin-tok')
    try {
      const result = await executePatrol('ops.patrol.loops', {
        flags: {
          'ingest-sessions': true,
          sync: true,
          env: 'production',
          'state-dir': stateDir,
          url: mock.baseUrl,
          token: 'plugin-tok',
        },
        agyConversationsDir: agyConvDir,
        agyBrainDir: join(root, 'none-brain'),
        claudeProjectsDir: join(root, 'none-claude'),
      })

      expect(result.ingested_count).toBe(1)
      expect(result.sessions_scanned).toBe(1)
      expect(result.synced).toBe(1)
      expect(Array.isArray(result.logs)).toBe(true)
      expect(result.logs).toHaveLength(1)
      expect(result.logs[0].failure_code).toBe(FRICTION_CODES.CLI_WORKAROUND_WRANGLER)
      expect(mock.receivedBatches).toHaveLength(1)
    } finally {
      await mock.close()
    }
  })

  it('runs session friction ingest during daemon maintenance cycle and skips when AISAAS_DISABLE_SESSION_INGEST=1', async () => {
    const root = makeTempDir()
    const stateDir1 = join(root, 'state-enabled')
    const stateDir2 = join(root, 'state-disabled')
    const agyConvDir = join(root, 'agy-conversations')
    mkdirSync(stateDir1, { recursive: true })
    mkdirSync(stateDir2, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })

    const dbPath = join(agyConvDir, 'daemon-sess.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);`)
    db.prepare(`INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)`).run(
      1,
      132,
      buildAgyStepPayload('env -u CLOUDFLARE_API_TOKEN npx wrangler d1 create daemon_db', 0),
    )
    db.close()

    const uploadedLogs: LoopLogEntry[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.method === 'POST' && url.pathname === '/v1/control/agents/snapshot') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, updated_instances: 2, updated_quota_groups: 1 }))
          return
        }
        if (req.method === 'POST' && url.pathname === '/v1/control/runners/skills-heartbeat') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (req.method === 'POST' && url.pathname === '/v1/control/loop-logs/batch') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { logs: LoopLogEntry[] }
          uploadedLogs.push(...(body.logs ?? []))
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              accepted: (body.logs ?? []).map((l) => l.log_id),
              duplicates: [],
            }),
          )
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/control/action-center') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ items: [] }))
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not_found' }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    const prevDisable = process.env.AISAAS_DISABLE_SESSION_INGEST
    try {
      const client = new DashboardHttpClient({ baseUrl, token: 'daemon-tok' })

      // 1. Disabled via env var -> skips ingest
      process.env.AISAAS_DISABLE_SESSION_INGEST = '1'
      const idleDisabled = await runDaemonTick({
        client,
        runnerId: 'runner-test',
        smokeUrl: 'https://example.com',
        autonomy: 'A2',
        env: 'sandbox',
        projectId: 'demo',
        stateDir: stateDir2,
        sessionIngest: {
          agyConversationsDir: agyConvDir,
          agyBrainDir: join(root, 'none-brain'),
          claudeProjectsDir: join(root, 'none-claude'),
        },
      })
      expect(idleDisabled.ok).toBe(true)
      expect(idleDisabled.status).toBe('idle')
      expect(uploadedLogs).toHaveLength(0)

      // 2. Enabled -> ingests and syncs even on idle tick
      delete process.env.AISAAS_DISABLE_SESSION_INGEST
      const idleEnabled = await runDaemonTick({
        client,
        runnerId: 'runner-test',
        smokeUrl: 'https://example.com',
        autonomy: 'A2',
        env: 'sandbox',
        projectId: 'demo',
        stateDir: stateDir1,
        sessionIngest: {
          agyConversationsDir: agyConvDir,
          agyBrainDir: join(root, 'none-brain'),
          claudeProjectsDir: join(root, 'none-claude'),
        },
      })
      expect(idleEnabled.ok).toBe(true)
      expect(idleEnabled.status).toBe('idle')
      expect(uploadedLogs).toHaveLength(1)
      expect(uploadedLogs[0]?.failure_code).toBe(FRICTION_CODES.CLI_WORKAROUND_WRANGLER)
      expect(uploadedLogs[0]?.loop_id).toBe('L2_sdk_cli_qa_repair')
    } finally {
      if (prevDisable === undefined) {
        delete process.env.AISAAS_DISABLE_SESSION_INGEST
      } else {
        process.env.AISAAS_DISABLE_SESSION_INGEST = prevDisable
      }
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    }
  })

  it('does not false-positive on benign .wrangler paths, echo/grep/find/ls/comments/heredocs while still detecting real CLI workarounds (TK-30360ccfca46)', () => {
    // Benign commands that must produce 0 friction entries (exit_code=0 and even non-zero inspection exits)
    const benignZeroExit = [
      "find .wrangler -name '*.sqlite'",
      "find .wrangler -name '*.sqlite' -delete",
      'ls -la .wrangler/state/v3/d1',
      "echo '=== CHECK WRANGLER STATE ==='",
      'echo "wrangler d1 create foo; npx wrangler deploy"',
      'grep -rn "wrangler deploy" src/',
      'rg "wrangler d1" orchestrator/',
      'cat wrangler.toml',
      '# npx wrangler d1 create foo',
      "cat <<'EOF' > notes.md\nnpx wrangler deploy\nEOF",
      'grep -rn "chromium.launch" src/',
      'rg "from \'playwright\'" src/',
      'echo "import { chromium } from \'playwright\'"',
      "grep 'CHROME=$(find' src/session-ingestor.ts",
      'pnpm add -D playwright',
      'echo "for s in a b; do aisaas discover $s; done"',
      'grep "xargs" README.md | grep "aisaas discover"',
      'for f in *.txt; do echo "$f"; done && aisaas growth status',
      'cd /Users/alice/repos/demo && env -u CLOUDFLARE_API_TOKEN npx wrangler whoami',
    ]

    for (const cmd of benignZeroExit) {
      expect(classifyCommandFriction(cmd, 0), `expected 0 friction (exit=0) for: ${cmd}`).toEqual([])
    }

    // Benign inspection/search commands returning exit=1 (e.g. grep no-match, missing .wrangler dir) must NOT trigger COMMAND_FAILURE_PATTERN
    const benignNonZeroExit = [
      "find .wrangler -name '*.sqlite'",
      'ls .wrangler',
      'grep -rn "aisaas" src/',
      'rg "vitest" tests/',
      "echo '=== CHECK WRANGLER STATE ==='",
    ]
    for (const cmd of benignNonZeroExit) {
      expect(classifyCommandFriction(cmd, 1), `expected 0 friction (exit=1) for: ${cmd}`).toEqual([])
    }

    // Real wrangler CLI workaround invocations must still trigger CLI_WORKAROUND_WRANGLER
    const realWranglerWorkarounds = [
      'npx wrangler d1 create foo',
      'npx --no-install wrangler d1 execute prod_db --remote --command "DELETE FROM events"',
      'wrangler deploy',
      'pnpm exec wrangler secret put CF_KEY',
      './node_modules/.bin/wrangler pages deploy dist',
      'wrangler d1 migrations apply prod_db --remote # comment',
    ]
    for (const cmd of realWranglerWorkarounds) {
      expect(classifyCommandFriction(cmd, 0), `expected CLI_WORKAROUND_WRANGLER for: ${cmd}`).toEqual([
        FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
      ])
    }

    // Real playwright, batch, and failing CLI commands must still trigger their respective codes
    expect(classifyCommandFriction('npx playwright test', 0)).toEqual([
      FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT,
    ])
    expect(
      classifyCommandFriction('for s in a b; do aisaas discover "$s"; done', 0),
    ).toEqual([FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT])
    expect(
      classifyCommandFriction('cat sites.txt | xargs -I{} aisaaskit project qa walkthrough --app {}', 0),
    ).toEqual([FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT])
    expect(classifyCommandFriction('cd /repo && pnpm test', 1)).toEqual([
      FRICTION_CODES.COMMAND_FAILURE_PATTERN,
    ])

    // End-to-end scan verification: benign SQLite steps produce 0 entries while real wrangler deploy produces 1
    const root = makeTempDir()
    const stateDir = join(root, 'state')
    const agyConvDir = join(root, 'agy-conversations')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })

    const dbPath = join(agyConvDir, 'fp-check.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);`)
    const ins = db.prepare(`INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)`)
    ins.run(1, 132, buildAgyStepPayload("find .wrangler -name '*.sqlite'", 0))
    ins.run(2, 132, buildAgyStepPayload("echo '=== CHECK WRANGLER STATE ==='", 0))
    ins.run(3, 132, buildAgyStepPayload('wrangler deploy', 0))
    db.close()

    const scanned = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: agyConvDir,
      agyBrainDir: join(root, 'none-brain'),
      claudeProjectsDir: join(root, 'none-claude'),
    })
    expect(scanned.entries).toHaveLength(1)
    expect(scanned.entries[0]?.failure_code).toBe(FRICTION_CODES.CLI_WORKAROUND_WRANGLER)
    expect(scanned.entries[0]?.command).toBe('wrangler deploy')
  })

  it('parses Codex CLI rollout JSONL (custom_tool_call:exec, function_call:shell_command, incremental cursor, secret redaction, zero false positives on .wrangler reads)', () => {
    const root = makeTempDir()
    const stateDir = join(root, 'state')
    const codexDir = join(root, 'codex-sessions')
    const nestedDayDir = join(codexDir, '2026', '12', '21')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(nestedDayDir, { recursive: true })

    const rolloutPath = join(
      nestedDayDir,
      'rollout-2026-12-21T23-39-16-01a29941-cce9-7830-a752-7940b7167357.jsonl',
    )

    const initialLines = [
      // session_meta establishes session_id + cwd -> project_id = feedfinch
      JSON.stringify({
        timestamp: '2026-12-21T15:39:16.273Z',
        type: 'session_meta',
        payload: {
          session_id: 'codex-sess-01',
          id: 'codex-sess-01',
          cwd: '/Users/alice/repos/feedfinch',
        },
      }),
      // custom_tool_call:exec with JS wrapper defining store() helper + benign .wrangler path reads (MUST produce 0 friction!)
      JSON.stringify({
        timestamp: '2026-12-21T15:39:30.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_benign_1',
          name: 'exec',
          input:
            'store("run",`async(cmd)=>{const r=await tools.exec_command({cmd});text([r.exit_code,r.output])}`);' +
            'await eval(load("run"))(`find .wrangler -name "*.sqlite" && ls -la .wrangler/state/v3/d1 && echo "wrangler deploy"`)',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T15:39:31.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_benign_1',
          output: [
            { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
            { type: 'input_text', text: '[0,"ok \\"exit_code\\":2 inside stdout"]' },
          ],
        },
      }),
      // custom_tool_call:exec JS wrapper with tools.exec_command({cmd: ...}) containing wrangler workaround + Bearer secret
      JSON.stringify({
        timestamp: '2026-12-21T15:40:00.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_wrangler_1',
          name: 'exec',
          input:
            'text(await tools.exec_command({cmd:`env -u CLOUDFLARE_API_TOKEN npx wrangler d1 create feedfinch_db -H "Authorization: Bearer codex_secret_tok_987"`,workdir:`/Users/alice/repos/feedfinch`}))',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T15:40:02.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_wrangler_1',
          output: [
            { type: 'input_text', text: 'Script completed\nWall time 0.2 seconds\nOutput:\n' },
            { type: 'input_text', text: '{"exit_code":0,"output":"Created"}' },
          ],
        },
      }),
      // custom_tool_call:exec JS wrapper with eval(load(...))([...]) batch loop over aisaas discover
      JSON.stringify({
        timestamp: '2026-12-21T15:41:00.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_batch_1',
          name: 'exec',
          input:
            'await eval(load("run"))([`for seed in a b; do aisaas discover brief --seed "$seed"; done`, `ls -la .wrangler`])',
        },
      }),
      // function_call:shell_command with JSON arguments that fails with non-zero exit_code + sk- secret
      JSON.stringify({
        timestamp: '2026-12-21T15:42:00.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_shell_fail_1',
          name: 'shell_command',
          arguments: JSON.stringify({
            command: 'aisaas deploy --env sandbox --token sk-codexleak1234567890',
            workdir: '/Users/alice/repos/feedfinch',
          }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T15:42:05.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_shell_fail_1',
          output: JSON.stringify({ output: 'Deploy timed out', metadata: { exit_code: 2 } }),
        },
      }),
      // function_call:shell with ["bash", "-lc", ...] succeeding (exit_code: 0 even though output mentions exit_code: 1) -> 0 friction
      JSON.stringify({
        timestamp: '2026-12-21T15:42:30.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_shell_ok_1',
          name: 'shell',
          arguments: JSON.stringify({
            command: ['bash', '-lc', 'aisaas app verify --env local'],
          }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T15:42:32.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_shell_ok_1',
          output: JSON.stringify({
            output: '{"nested":{"exit_code":1}}',
            metadata: { exit_code: 0 },
          }),
        },
      }),
      // Pending function_call:exec_command whose output will arrive in a later incremental append
      JSON.stringify({
        timestamp: '2026-12-21T15:43:00.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_split_later',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: 'pnpm test',
          }),
        },
      }),
    ]
    writeFileSync(rolloutPath, initialLines.join('\n') + '\n', 'utf8')

    // First scan
    const first = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: join(root, 'none-agy'),
      agyBrainDir: join(root, 'none-brain'),
      claudeProjectsDir: join(root, 'none-claude'),
      codexSessionsDir: codexDir,
      clock: () => new Date('2026-12-21T16:00:00Z'),
    })

    expect(first.sessionsScanned).toBe(1)
    expect(first.entries).toHaveLength(3)

    for (const entry of first.entries) {
      expect(() => LoopLogEntrySchema.parse(entry)).not.toThrow()
      expect(entry.model_profile_id).toBe('codex_jsonl')
      expect(entry.ticket_id).toBe('session:codex_jsonl:codex-sess-01')
      expect(entry.project_id).toBe('feedfinch')
      expect(entry.artifact_refs).toContain('source:codex_jsonl')
    }

    const codes = first.entries.map((e) => e.failure_code)
    expect(codes).toEqual([
      FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
      FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT,
      FRICTION_CODES.COMMAND_FAILURE_PATTERN,
    ])

    // Zero leaked secrets or home dirs
    const serialized = JSON.stringify(first.entries)
    expect(serialized).not.toContain('codex_secret_tok_987')
    expect(serialized).not.toContain('sk-codexleak1234567890')
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).toContain('[REDACTED]')

    // Second scan on unchanged rollout file -> 0 duplicates
    const second = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: join(root, 'none-agy'),
      agyBrainDir: join(root, 'none-brain'),
      claudeProjectsDir: join(root, 'none-claude'),
      codexSessionsDir: codexDir,
      clock: () => new Date('2026-12-21T16:05:00Z'),
    })
    expect(second.entries).toHaveLength(0)
    expect(second.sessionsScanned).toBe(0)

    // Append output for call_split_later + a new plain-string custom_tool_call:exec playwright workaround
    const appendedLines = [
      JSON.stringify({
        timestamp: '2026-12-21T15:43:15.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_split_later',
          output: 'Process exited with code 1\n1 test failed',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T15:44:00.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_pw_1',
          name: 'exec',
          input: 'npx playwright test --grep smoke',
        },
      }),
    ]
    writeFileSync(rolloutPath, [...initialLines, ...appendedLines].join('\n') + '\n', 'utf8')
    const future = new Date(Date.now() + 5000)
    utimesSync(rolloutPath, future, future)

    const third = scanAgentSessionsForFriction({
      stateDir,
      agyConversationsDir: join(root, 'none-agy'),
      agyBrainDir: join(root, 'none-brain'),
      claudeProjectsDir: join(root, 'none-claude'),
      codexSessionsDir: codexDir,
      clock: () => new Date('2026-12-21T16:10:00Z'),
    })

    expect(third.entries).toHaveLength(2)
    expect(third.entries.map((e) => e.failure_code)).toEqual([
      FRICTION_CODES.COMMAND_FAILURE_PATTERN,
      FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT,
    ])
    // Preserved session_meta sessionId & cwd across incremental cursor resume
    expect(third.entries.every((e) => e.ticket_id === 'session:codex_jsonl:codex-sess-01')).toBe(true)
    expect(third.entries.every((e) => e.project_id === 'feedfinch')).toBe(true)
  })

  it('produces compact L4 friction cluster digest via patrol.loops --summary (local read, --ingest-sessions, --sync, and --verbose)', async () => {
    const root = makeTempDir()
    const stateDir = join(root, 'state')
    const codexDir = join(root, 'codex-sessions', '2026', '12', '21')
    const agyConvDir = join(root, 'agy-conversations')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })

    // Seed AGY SQLite with 2 wrangler d1 create workarounds
    const dbPath = join(agyConvDir, 'digest-agy.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);`)
    const ins = db.prepare(`INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)`)
    ins.run(1, 132, buildAgyStepPayload('env -u CLOUDFLARE_API_TOKEN npx wrangler d1 create alpha_db', 0))
    ins.run(2, 132, buildAgyStepPayload('npx wrangler d1 create beta_db', 0))
    db.close()

    // Seed Codex rollout with 1 wrangler d1 create + 1 playwright test + 1 failing aisaas deploy
    const rolloutPath = join(codexDir, 'rollout-2026-12-21T12-00-00-digest01.jsonl')
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: '2026-12-21T12:00:00Z',
          type: 'session_meta',
          payload: { session_id: 'digest01', cwd: '/Users/alice/repos/site-a' },
        }),
        JSON.stringify({
          timestamp: '2026-12-21T12:01:00Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'c1',
            name: 'exec',
            input: 'wrangler d1 create gamma_db --token secret_tok_digest_999',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-21T12:02:00Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'c2',
            name: 'exec',
            input: 'npx playwright test',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-21T12:03:00Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'c3',
            name: 'shell_command',
            arguments: JSON.stringify({ command: 'aisaas deploy --env sandbox' }),
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-21T12:03:05Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'c3',
            output: '{"exit_code":1,"output":"boom"}',
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // 1. patrol.loops --ingest-sessions --summary (omits raw logs by default!)
    const ingestDigest = await executePatrol('ops.patrol.loops', {
      flags: {
        'ingest-sessions': true,
        summary: true,
        env: 'production',
        'state-dir': stateDir,
      },
      agyConversationsDir: agyConvDir,
      agyBrainDir: join(root, 'none-brain'),
      claudeProjectsDir: join(root, 'none-claude'),
      codexSessionsDir: join(root, 'codex-sessions'),
    })

    expect(ingestDigest.ingested_count).toBe(5)
    expect(ingestDigest.logs).toBeUndefined()
    expect(ingestDigest.summary).toBeDefined()
    expect(ingestDigest.summary.total_logs).toBe(5)
    expect(ingestDigest.summary.by_code).toEqual({
      [FRICTION_CODES.CLI_WORKAROUND_WRANGLER]: 3,
      [FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT]: 1,
      [FRICTION_CODES.COMMAND_FAILURE_PATTERN]: 1,
    })
    expect(ingestDigest.summary.by_source).toEqual({
      codex_jsonl: 3,
      agy_sqlite: 2,
    })
    expect(ingestDigest.summary.by_loop).toEqual({
      L2_sdk_cli_qa_repair: 5,
    })
    // Top pattern must be sorted descending by count (3x wrangler d1 create first)
    expect(ingestDigest.summary.top_patterns[0]?.count).toBe(3)
    expect(ingestDigest.summary.top_patterns[0]?.failure_code).toBe(
      FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
    )
    expect(ingestDigest.summary.top_patterns[0]?.pattern).toBe('wrangler d1 create')
    expect(JSON.stringify(ingestDigest.summary)).not.toContain('secret_tok_digest_999')

    // 2. Standalone local read with --summary (omits raw logs)
    const localDigest = await executePatrol('ops.patrol.loops', {
      flags: {
        file: join(stateDir, 'loop-logs.jsonl'),
        summary: true,
      },
    })
    expect(localDigest.count).toBe(5)
    expect(localDigest.logs).toBeUndefined()
    expect(localDigest.summary.total_logs).toBe(5)
    expect(localDigest.summary.top_patterns[0]?.count).toBe(3)

    // 3. Standalone local read with --summary --verbose (includes BOTH summary and logs)
    const localVerbose = await executePatrol('ops.patrol.loops', {
      flags: {
        file: join(stateDir, 'loop-logs.jsonl'),
        summary: true,
        verbose: true,
      },
    })
    expect(localVerbose.summary.total_logs).toBe(5)
    expect(Array.isArray(localVerbose.logs)).toBe(true)
    expect(localVerbose.logs).toHaveLength(5)

    // 4. --sync --summary returns summary alongside sync counts
    const mock = await startMockLoopLogsServer('digest-sync-tok')
    try {
      const syncDigest = await executePatrol('ops.patrol.loops', {
        flags: {
          file: join(stateDir, 'loop-logs.jsonl'),
          sync: true,
          summary: true,
          env: 'production',
          url: mock.baseUrl,
          token: 'digest-sync-tok',
        },
      })
      expect(syncDigest.synced).toBe(5)
      expect(syncDigest.summary.total_logs).toBe(5)
      expect(syncDigest.summary.by_source).toEqual({ codex_jsonl: 3, agy_sqlite: 2 })
    } finally {
      await mock.close()
    }

    // Direct summarizeLoopLogs helper sanity check on unsanitized input
    const directSummary = summarizeLoopLogs([
      {
        loop_id: 'L1_saas_qa_repair',
        failure_code: 'CLI_WORKAROUND_WRANGLER',
        model_profile_id: 'codex_jsonl',
        project_id: 'demo',
        command: 'wrangler deploy --token sk-rawsecret1234567890 /Users/bob/repos/demo',
      },
    ])
    expect(directSummary.total_logs).toBe(1)
    expect(directSummary.top_patterns[0]?.example_command).not.toContain('sk-rawsecret1234567890')
    expect(directSummary.top_patterns[0]?.example_command).not.toContain('/Users/bob')
  })

  it('separates NONE successes from real failures in summarizeLoopLogs so top_patterns only contains failures (TK-1247e245b7ec)', () => {
    const logs: Array<Partial<LoopLogEntry> & Record<string, unknown>> = []

    // 47 successful NONE records (like feedfinch sandbox app.register / growth.funnel / qa.walkthrough)
    for (let i = 0; i < 30; i++) {
      logs.push({
        loop_id: 'L1_saas_qa_repair',
        project_id: 'feedfinch',
        model_profile_id: 'codex_jsonl',
        command: 'app.register',
        outcome: 'succeeded',
        failure_code: null,
      })
    }
    for (let i = 0; i < 17; i++) {
      logs.push({
        loop_id: 'L1_saas_qa_repair',
        project_id: 'feedfinch',
        model_profile_id: 'agy_sqlite',
        command: 'growth.funnel',
        outcome: 'passed',
        failure_code: 'NONE',
      })
    }

    // 3 real failure records
    logs.push(
      {
        loop_id: 'L2_sdk_cli_qa_repair',
        project_id: 'feedfinch',
        model_profile_id: 'codex_jsonl',
        command: 'npx wrangler d1 execute feedfinch_db --remote',
        outcome: 'failed',
        failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
      },
      {
        loop_id: 'L2_sdk_cli_qa_repair',
        project_id: 'feedfinch',
        model_profile_id: 'codex_jsonl',
        command: 'npx wrangler d1 execute feedfinch_db --remote',
        outcome: 'failed',
        failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
      },
      {
        loop_id: 'L2_sdk_cli_qa_repair',
        project_id: 'feedfinch',
        model_profile_id: 'agy_jsonl',
        command: 'aisaas deploy --app feedfinch --env sandbox',
        outcome: 'failed',
        failure_code: FRICTION_CODES.COMMAND_FAILURE_PATTERN,
      },
    )

    const summary = summarizeLoopLogs(logs)

    expect(summary.total_logs).toBe(50)
    expect(summary.failed_logs).toBe(3)
    expect(summary.succeeded_logs).toBe(47)
    expect(summary.failure_rate).toBe(0.06)

    // Backward-compatible totals still include NONE in by_code
    expect(summary.by_code).toEqual({
      NONE: 47,
      [FRICTION_CODES.CLI_WORKAROUND_WRANGLER]: 2,
      [FRICTION_CODES.COMMAND_FAILURE_PATTERN]: 1,
    })

    // by_failure_code ONLY contains real failure codes (no NONE)
    expect(summary.by_failure_code).toEqual({
      [FRICTION_CODES.CLI_WORKAROUND_WRANGLER]: 2,
      [FRICTION_CODES.COMMAND_FAILURE_PATTERN]: 1,
    })

    // top_patterns MUST ONLY include the 3 failures, NEVER NONE::...
    expect(summary.top_patterns).toHaveLength(2)
    expect(summary.top_patterns.reduce((sum, p) => sum + p.count, 0)).toBe(3)
    expect(summary.top_patterns.every((p) => !p.pattern_key.startsWith('NONE::'))).toBe(true)
    expect(summary.top_patterns[0]).toMatchObject({
      pattern_key: `${FRICTION_CODES.CLI_WORKAROUND_WRANGLER}::wrangler d1 execute`,
      failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
      count: 2,
    })
    expect(summary.top_patterns[1]).toMatchObject({
      pattern_key: `${FRICTION_CODES.COMMAND_FAILURE_PATTERN}::aisaas deploy`,
      failure_code: FRICTION_CODES.COMMAND_FAILURE_PATTERN,
      count: 1,
    })

    // NONE::... successes are reported separately in success_patterns
    expect(summary.success_patterns).toHaveLength(2)
    expect(summary.success_patterns[0]).toMatchObject({
      pattern_key: 'NONE::app.register',
      failure_code: 'NONE',
      count: 30,
    })
    expect(summary.success_patterns[1]).toMatchObject({
      pattern_key: 'NONE::growth.funnel',
      failure_code: 'NONE',
      count: 17,
    })
  })

  it('merges dual sources (CLI + 4-Harness friction), deduplicates by log_id, and supports --source all|cli|friction', async () => {
    const root = makeTempDir('aisaas-dual-source-')
    const cliFile = join(root, 'cli-loop-logs.jsonl')
    const frictionFile = join(root, 'friction-loop-logs.jsonl')

    const sharedFrictionLog = {
      log_id: 'llog-sf-shared-001',
      loop_id: 'L2_sdk_cli_qa_repair',
      workflow_id: 'session:friction_ingestor',
      project_id: 'feedfinch',
      env: 'production',
      ticket_id: 'session:codex_jsonl:sess-1',
      run_id: 'sess-1',
      attempt_id: 'att-1',
      step_id: 'codex_jsonl:L10:cli_workaround_wrangler',
      phase: 'detect',
      graph_node_ids: [],
      agent_id: 'session-friction-ingestor',
      model_profile_id: 'codex_jsonl',
      command: 'npx wrangler d1 create feedfinch_db --token sk-secret1234567890abcd',
      duration_ms: 0,
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      outcome: 'failed',
      verdict: 'failed',
      failure_category: 'tool_or_cli_error',
      failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
      retry_of: null,
      caused_by_log_id: null,
      artifact_refs: ['source:codex_jsonl', 'pattern:CLI_WORKAROUND_WRANGLER'],
      created_at: '2026-12-21T10:00:00.000Z',
    }

    // CLI file: 2 CLI successes + 1 CLI failure + 1 duplicate of sharedFrictionLog + 1 embedded friction entry (recognized by agent_id)
    writeFileSync(
      cliFile,
      [
        JSON.stringify({
          log_id: 'log-cli-ok-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'cli:qa',
          project_id: 'feedfinch',
          env: 'local',
          agent_id: 'cli-local',
          model_profile_id: 'deterministic-cli',
          command: 'project.qa.smoke',
          outcome: 'completed',
          verdict: 'passed',
          failure_code: null,
          created_at: '2026-12-21T09:00:00.000Z',
        }),
        JSON.stringify({
          log_id: 'log-cli-ok-2',
          loop_id: 'L3_saas_growth_conversion',
          workflow_id: 'cli:growth',
          project_id: 'draftlens',
          env: 'local',
          agent_id: 'cli-local',
          model_profile_id: 'deterministic-cli',
          command: 'growth.funnel',
          outcome: 'completed',
          verdict: 'passed',
          failure_code: null,
          created_at: '2026-12-21T09:05:00.000Z',
        }),
        JSON.stringify({
          log_id: 'log-cli-fail-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'cli:qa',
          project_id: 'feedfinch',
          env: 'local',
          agent_id: 'cli-local',
          model_profile_id: 'deterministic-cli',
          command: 'project.qa.walkthrough',
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'tool_or_cli_error',
          failure_code: 'WALKTHROUGH_FAILED',
          created_at: '2026-12-21T09:10:00.000Z',
        }),
        JSON.stringify(sharedFrictionLog),
        JSON.stringify({
          log_id: 'log-embedded-friction-1',
          loop_id: 'L2_sdk_cli_qa_repair',
          workflow_id: 'custom:wrapper',
          project_id: '_platform',
          env: 'production',
          agent_id: 'session-friction-ingestor',
          model_profile_id: 'claude_jsonl',
          command: '[exit=1] aisaas --version',
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'tool_or_cli_error',
          failure_code: FRICTION_CODES.COMMAND_FAILURE_PATTERN,
          artifact_refs: ['source:claude_jsonl', 'pattern:COMMAND_FAILURE_PATTERN', 'exit_code:1'],
          created_at: '2026-12-21T09:20:00.000Z',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // Friction file: duplicate of sharedFrictionLog + 2 more wrangler + 1 playwright + 1 batch + 1 daemon non-friction entry
    writeFileSync(
      frictionFile,
      [
        JSON.stringify(sharedFrictionLog),
        JSON.stringify({
          log_id: 'llog-sf-wrangler-002',
          loop_id: 'L2_sdk_cli_qa_repair',
          workflow_id: 'session:friction_ingestor',
          project_id: 'feedfinch',
          env: 'production',
          agent_id: 'session-friction-ingestor',
          model_profile_id: 'claude_jsonl',
          command: 'wrangler deploy --env sandbox',
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'tool_or_cli_error',
          failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
          artifact_refs: ['source:claude_jsonl', 'pattern:CLI_WORKAROUND_WRANGLER'],
          created_at: '2026-12-21T10:05:00.000Z',
        }),
        JSON.stringify({
          log_id: 'llog-sf-wrangler-003',
          loop_id: 'L2_sdk_cli_qa_repair',
          workflow_id: 'session:friction_ingestor',
          project_id: 'draftlens',
          env: 'production',
          agent_id: 'session-friction-ingestor',
          model_profile_id: 'codex_jsonl',
          command: 'npx wrangler d1 execute draftlens_db --remote',
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'tool_or_cli_error',
          failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
          artifact_refs: ['source:codex_jsonl', 'pattern:CLI_WORKAROUND_WRANGLER'],
          created_at: '2026-12-21T10:10:00.000Z',
        }),
        JSON.stringify({
          log_id: 'llog-sf-pw-001',
          loop_id: 'L2_sdk_cli_qa_repair',
          workflow_id: 'session:friction_ingestor',
          project_id: '_platform',
          env: 'production',
          agent_id: 'session-friction-ingestor',
          model_profile_id: 'agy_sqlite',
          command: 'npx playwright test --grep smoke',
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'tool_or_cli_error',
          failure_code: FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT,
          artifact_refs: ['source:agy_sqlite', 'pattern:CLI_WORKAROUND_PLAYWRIGHT'],
          created_at: '2026-12-21T10:15:00.000Z',
        }),
        JSON.stringify({
          log_id: 'llog-sf-batch-001',
          loop_id: 'L2_sdk_cli_qa_repair',
          workflow_id: 'session:friction_ingestor',
          project_id: 'feedfinch',
          env: 'production',
          agent_id: 'session-friction-ingestor',
          model_profile_id: 'agy_jsonl',
          command: 'for s in a b; do aisaas discover brief --seed "$s"; done',
          outcome: 'failed',
          verdict: 'failed',
          failure_category: 'tool_or_cli_error',
          failure_code: FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT,
          artifact_refs: ['source:agy_jsonl', 'pattern:CLI_WORKAROUND_BATCH_SCRIPT'],
          created_at: '2026-12-21T10:20:00.000Z',
        }),
        // Non-friction patrol-daemon workflow log sharing the same file must be classified as cli (not friction)
        JSON.stringify({
          log_id: 'llog-daemon-walk-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'wf-app-walkthrough-triage',
          project_id: 'feedfinch',
          env: 'sandbox',
          agent_id: 'agent-inspector-patrol-daemon',
          model_profile_id: 'deterministic-qa-v1',
          command: 'aisaas qa smoke --url https://feedfinch.example.test',
          outcome: 'completed',
          verdict: 'passed',
          failure_code: null,
          created_at: '2026-12-21T10:25:00.000Z',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // 1. Default (--source all): 4 CLI (3 passed, 1 failed) + 6 unique friction (deduped sharedFrictionLog) = 10 total
    const allRes = await executePatrol('ops.patrol.loops', {
      flags: {
        file: cliFile,
        'friction-file': frictionFile,
        summary: true,
      },
    })
    expect(allRes.source).toBe('local_jsonl')
    expect(allRes.source_filter).toBe('all')
    expect(allRes.count).toBe(10)
    expect(allRes.logs).toBeUndefined()
    expect(allRes.summary.total_logs).toBe(10)
    expect(allRes.summary.failed_logs).toBe(7) // 1 CLI failure + 6 friction
    expect(allRes.summary.succeeded_logs).toBe(3)
    expect(allRes.summary.sources).toEqual({
      cli_total: 4,
      cli_failed: 1,
      friction_total: 6,
      combined_total: 10,
      friction_file_found: true,
    })

    // Friction summary ranking, share_pct, harnesses, projects, and sanitized sample_commands
    expect(allRes.summary.friction_summary.total).toBe(6)
    expect(allRes.summary.friction_summary.by_kind).toHaveLength(4)
    expect(allRes.summary.friction_summary.by_kind[0]).toMatchObject({
      kind: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
      count: 3,
      share_pct: 50,
      harnesses: { codex_jsonl: 2, claude_jsonl: 1 },
    })
    expect(allRes.summary.friction_summary.by_kind[0].sample_commands).toHaveLength(3)
    expect(JSON.stringify(allRes.summary.friction_summary)).not.toContain('sk-secret1234567890abcd')
    expect(allRes.summary.friction_summary.by_harness).toEqual({
      claude_jsonl: 2,
      codex_jsonl: 2,
      agy_jsonl: 1,
      agy_sqlite: 1,
    })
    expect(allRes.summary.friction_summary.by_project).toEqual({
      feedfinch: 3,
      _platform: 2,
      draftlens: 1,
    })

    // Friction records appear in overall failure visibility (by_failure_code & top_patterns)
    expect(allRes.summary.by_failure_code).toMatchObject({
      [FRICTION_CODES.CLI_WORKAROUND_WRANGLER]: 3,
      [FRICTION_CODES.CLI_WORKAROUND_BATCH_SCRIPT]: 1,
      [FRICTION_CODES.CLI_WORKAROUND_PLAYWRIGHT]: 1,
      [FRICTION_CODES.COMMAND_FAILURE_PATTERN]: 1,
      WALKTHROUGH_FAILED: 1,
    })
    expect(allRes.summary.top_patterns.every((p: { pattern_key: string }) => !p.pattern_key.startsWith('NONE::'))).toBe(true)

    // 2. --source cli: excludes all friction records (even those inside cliFile!)
    const cliOnly = await executePatrol('ops.patrol.loops', {
      flags: {
        file: cliFile,
        'friction-file': frictionFile,
        source: 'cli',
        summary: true,
      },
    })
    expect(cliOnly.source_filter).toBe('cli')
    expect(cliOnly.count).toBe(4)
    expect(cliOnly.summary.sources).toEqual({
      cli_total: 4,
      cli_failed: 1,
      friction_total: 0,
      combined_total: 4,
      friction_file_found: true,
    })
    expect(cliOnly.summary.friction_summary).toEqual({
      total: 0,
      by_kind: [],
      by_harness: {},
      by_project: {},
    })

    // 3. --source friction: returns ONLY the 6 deduplicated friction entries
    const frictionOnly = await executePatrol('ops.patrol.loops', {
      flags: {
        file: cliFile,
        'friction-file': frictionFile,
        source: 'friction',
        summary: true,
        verbose: true,
      },
    })
    expect(frictionOnly.source_filter).toBe('friction')
    expect(frictionOnly.count).toBe(6)
    expect(frictionOnly.logs).toHaveLength(6)
    expect(new Set(frictionOnly.logs.map((l: { log_id: string }) => l.log_id)).size).toBe(6)
    expect(frictionOnly.summary.sources).toEqual({
      cli_total: 0,
      cli_failed: 0,
      friction_total: 6,
      combined_total: 6,
      friction_file_found: true,
    })
    expect(frictionOnly.summary.friction_summary.total).toBe(6)

    // 4. Filter by --project and --loop works across merged dual sources
    const filteredProject = await executePatrol('ops.patrol.loops', {
      flags: {
        file: cliFile,
        'friction-file': frictionFile,
        project: 'feedfinch',
        loop: 'L2_sdk_cli_qa_repair',
        summary: true,
      },
    })
    expect(filteredProject.count).toBe(3)
    expect(filteredProject.summary.sources.friction_total).toBe(3)
    expect(filteredProject.summary.sources.cli_total).toBe(0)

    // 5. Invalid --source throws descriptive error
    await expect(
      executePatrol('ops.patrol.loops', {
        flags: { file: cliFile, source: 'invalid_src' },
      }),
    ).rejects.toThrow(/Invalid --source/)

    // 6. Human-readable formatter renders Friction / Workaround summary cleanly when friction > 0, and omits it when 0
    const humanWithFriction = formatLoopLogSummaryHuman(allRes.summary)
    expect(humanWithFriction).toContain('Sources: cli=4 (failed=1) friction=6 combined=10 friction_file=found')
    expect(humanWithFriction).toContain('Friction / Workaround Summary (6 total):')
    expect(humanWithFriction).toContain('CLI_WORKAROUND_WRANGLER: 3 (50%) [codex_jsonl=2, claude_jsonl=1]')
    expect(humanWithFriction).toContain('By Harness:')
    expect(humanWithFriction).toContain('By Project:')
    expect(humanWithFriction).not.toContain('sk-secret1234567890abcd')

    const humanCliOnly = formatLoopLogSummaryHuman(cliOnly.summary)
    expect(humanCliOnly).toContain('Sources: cli=4 (failed=1) friction=0 combined=4 friction_file=found')
    expect(humanCliOnly).not.toContain('Friction / Workaround Summary')
  })

  it('degrades cleanly when friction file is missing and respects AISAAS_FRICTION_LOG_PATH env var', async () => {
    const root = makeTempDir('aisaas-missing-friction-')
    const cliFile = join(root, 'cli.jsonl')
    const missingFriction = join(root, 'does-not-exist.jsonl')
    const envFriction = join(root, 'env-friction.jsonl')

    writeFileSync(
      cliFile,
      [
        JSON.stringify({
          log_id: 'cli-1',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'cli:qa',
          project_id: 'demo',
          env: 'local',
          agent_id: 'cli-local',
          model_profile_id: 'deterministic-cli',
          command: 'project.qa.smoke',
          outcome: 'completed',
          verdict: 'passed',
          failure_code: null,
        }),
        JSON.stringify({
          log_id: 'cli-2',
          loop_id: 'L1_saas_qa_repair',
          workflow_id: 'cli:qa',
          project_id: 'demo',
          env: 'local',
          agent_id: 'cli-local',
          model_profile_id: 'deterministic-cli',
          command: 'project.qa.walkthrough',
          outcome: 'failed',
          verdict: 'failed',
          failure_code: 'WALKTHROUGH_FAILED',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // 1. Missing friction file -> degrades cleanly with friction_total: 0, friction_file_found: false
    const degraded = await executePatrol('ops.patrol.loops', {
      flags: {
        file: cliFile,
        'friction-file': missingFriction,
        summary: true,
      },
    })
    expect(degraded.count).toBe(2)
    expect(degraded.summary.sources).toEqual({
      cli_total: 2,
      cli_failed: 1,
      friction_total: 0,
      combined_total: 2,
      friction_file_found: false,
    })
    expect(degraded.summary.friction_summary).toEqual({
      total: 0,
      by_kind: [],
      by_harness: {},
      by_project: {},
    })

    // 2. AISAAS_FRICTION_LOG_PATH env var is picked up automatically when --friction-file is omitted
    writeFileSync(
      envFriction,
      JSON.stringify({
        log_id: 'llog-sf-env-1',
        loop_id: 'L2_sdk_cli_qa_repair',
        workflow_id: 'session:friction_ingestor',
        project_id: 'demo',
        env: 'production',
        agent_id: 'session-friction-ingestor',
        model_profile_id: 'codex_jsonl',
        command: 'npx wrangler deploy',
        outcome: 'failed',
        verdict: 'failed',
        failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
        artifact_refs: ['source:codex_jsonl', 'pattern:CLI_WORKAROUND_WRANGLER'],
      }) + '\n',
      'utf8',
    )

    const prevEnvPath = process.env.AISAAS_FRICTION_LOG_PATH
    try {
      process.env.AISAAS_FRICTION_LOG_PATH = envFriction
      const viaEnv = await executePatrol('ops.patrol.loops', {
        flags: {
          file: cliFile,
          summary: true,
        },
      })
      expect(viaEnv.count).toBe(3)
      expect(viaEnv.summary.sources).toEqual({
        cli_total: 2,
        cli_failed: 1,
        friction_total: 1,
        combined_total: 3,
        friction_file_found: true,
      })
      expect(viaEnv.summary.friction_summary.total).toBe(1)
      expect(viaEnv.summary.friction_summary.by_kind[0]).toMatchObject({
        kind: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
        count: 1,
        share_pct: 100,
      })
    } finally {
      if (prevEnvPath === undefined) delete process.env.AISAAS_FRICTION_LOG_PATH
      else process.env.AISAAS_FRICTION_LOG_PATH = prevEnvPath
    }

    // Direct helper sanity checks
    expect(isFrictionLoopLogEntry({ workflow_id: 'session:friction_ingestor' })).toBe(true)
    expect(isFrictionLoopLogEntry({ agent_id: 'session-friction-ingestor' })).toBe(true)
    expect(isFrictionLoopLogEntry({ workflow_id: 'cli:qa', agent_id: 'cli-local' })).toBe(false)
    const deduped = mergeAndDedupeLoopLogs({
      cliEntries: [{ log_id: 'dup-1', command: 'wrangler deploy', outcome: 'failed' }],
      frictionEntries: [
        {
          log_id: 'dup-1',
          workflow_id: 'session:friction_ingestor',
          failure_code: FRICTION_CODES.CLI_WORKAROUND_WRANGLER,
          command: 'wrangler deploy',
          outcome: 'failed',
        },
      ],
    })
    expect(deduped.entries).toHaveLength(1)
    expect(deduped.originMap.get(deduped.entries[0]!)).toBe('friction')
  })

  it('[P0-8] does not scan host ~/.claude or ~/.gemini directories unless explicitly opted in via ingestHostSessions=true or AISAAS_PATROL_INGEST_SESSIONS=1, and supports AISAAS_PATROL_EXCLUDED_REPOS', async () => {
    const root = makeTempDir('aisaas-host-optin-')
    const fakeHome = join(root, 'fake-home')
    const stateDirDefault = join(root, 'state-default')
    const stateDirOptIn = join(root, 'state-optin')
    const stateDirEnv = join(root, 'state-env')
    const claudeProj = join(fakeHome, '.claude', 'projects', '-Users-alice-repos-custom-platform-repo')
    mkdirSync(claudeProj, { recursive: true })
    mkdirSync(stateDirDefault, { recursive: true })
    mkdirSync(stateDirOptIn, { recursive: true })
    mkdirSync(stateDirEnv, { recursive: true })

    writeFileSync(
      join(claudeProj, 'sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-27T10:00:00.000Z',
          cwd: '/Users/alice/repos/custom-platform-repo',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'tu-1',
                name: 'Bash',
                input: { command: 'npx wrangler d1 create optin_test_db' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-27T10:00:02.000Z',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-1',
                content: 'Command exited with code 0',
                is_error: false,
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const prevHome = process.env.AISAAS_HOME_DIR
    const prevIngest = process.env.AISAAS_PATROL_INGEST_SESSIONS
    const prevExcluded = process.env.AISAAS_PATROL_EXCLUDED_REPOS
    try {
      process.env.AISAAS_HOME_DIR = fakeHome
      delete process.env.AISAAS_PATROL_INGEST_SESSIONS
      delete process.env.AISAAS_PATROL_EXCLUDED_REPOS

      // 1. Default call with NO explicit dirs and NO opt-in flag -> MUST NOT scan host ~/.claude
      const defaultRes = await ingestAndSyncSessionFriction({
        stateDir: stateDirDefault,
        sync: false,
      })
      expect(defaultRes.sessions_scanned).toBe(0)
      expect(defaultRes.ingested_count).toBe(0)

      // 2. Opt-in via ingestHostSessions: true -> scans <home>/.claude
      const optInRes = await ingestAndSyncSessionFriction({
        stateDir: stateDirOptIn,
        ingestHostSessions: true,
        sync: false,
      })
      expect(optInRes.sessions_scanned).toBe(1)
      expect(optInRes.ingested_count).toBe(1)
      expect(optInRes.logs[0]?.project_id).toBe('custom-platform-repo')

      // 3. Opt-in via AISAAS_PATROL_INGEST_SESSIONS=1 + configurable AISAAS_PATROL_EXCLUDED_REPOS -> maps excluded repo to _platform
      process.env.AISAAS_PATROL_INGEST_SESSIONS = '1'
      process.env.AISAAS_PATROL_EXCLUDED_REPOS = 'custom-platform-repo'
      const envRes = await ingestAndSyncSessionFriction({
        stateDir: stateDirEnv,
        sync: false,
      })
      expect(envRes.sessions_scanned).toBe(1)
      expect(envRes.ingested_count).toBe(1)
      expect(envRes.logs[0]?.project_id).toBe('_platform')
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
      if (prevIngest === undefined) delete process.env.AISAAS_PATROL_INGEST_SESSIONS
      else process.env.AISAAS_PATROL_INGEST_SESSIONS = prevIngest
      if (prevExcluded === undefined) delete process.env.AISAAS_PATROL_EXCLUDED_REPOS
      else process.env.AISAAS_PATROL_EXCLUDED_REPOS = prevExcluded
    }
  })
})
