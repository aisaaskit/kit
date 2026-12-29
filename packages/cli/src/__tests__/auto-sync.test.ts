import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EVOLUTION_LOOP_LOGS_CURSOR,
  EVOLUTION_LOOP_LOGS_FILE,
  flushLoopLogsOnce,
  HELD_LOOP_LOGS_FILE,
} from '../core/telemetry.js'
import { tryRecordReleaseToDashboard } from '../services/project/deploy/index.js'
import { buildSkillsHeartbeatPayload, loadAvailableSkills, postSkillsHeartbeat } from '../services/essentials/skill.js'
import { detectProjectCapabilities, detectProjectPlugins } from '../services/project/version-policy.js'

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'aisaas-sync-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('loop-log auto-sync cursor', () => {
  function seed(n: number, env: 'production' | 'sandbox' = 'production'): string {
    const dir = tmp()
    writeFileSync(
      join(dir, 'loop-logs.jsonl'),
      Array.from({ length: n }, (_, i) => JSON.stringify({ log_id: `l${i}`, env, project_id: 'demo' })).join('\n') + '\n',
    )
    return dir
  }

  it('sends max 50, advances cursor on 200 only', async () => {
    const dir = seed(70)
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const r1 = await flushLoopLogsOnce({ stateDir: dir, baseUrl: 'https://d.test/', token: 't', fetchImpl: fetchImpl as never })
    expect(r1).toMatchObject({ sent: 50, advanced: true })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://d.test/v1/control/loop-logs/batch')
    expect(JSON.parse(String(init.body)).logs).toHaveLength(50)
    expect(readFileSync(join(dir, 'loop-logs.cursor'), 'utf8')).toBe('50')
    const r2 = await flushLoopLogsOnce({ stateDir: dir, baseUrl: 'https://d.test', token: 't', fetchImpl: fetchImpl as never })
    expect(r2.sent).toBe(20)
    expect(readFileSync(join(dir, 'loop-logs.cursor'), 'utf8')).toBe('70')
    const r3 = await flushLoopLogsOnce({ stateDir: dir, baseUrl: 'https://d.test', token: 't', fetchImpl: fetchImpl as never })
    expect(r3.sent).toBe(0)
  })

  it('does not advance on non-200', async () => {
    const dir = seed(3)
    const fetchImpl = vi.fn(async () => new Response('x', { status: 500 }))
    const r = await flushLoopLogsOnce({ stateDir: dir, baseUrl: 'https://d.test', token: 't', fetchImpl: fetchImpl as never })
    expect(r.advanced).toBe(false)
    expect(existsSync(join(dir, 'loop-logs.cursor'))).toBe(false)
  })

  it('supports custom fileName and cursorFileName for evolution-loop-logs without touching default cursor', async () => {
    const dir = seed(2)
    writeFileSync(
      join(dir, EVOLUTION_LOOP_LOGS_FILE),
      [
        JSON.stringify({ log_id: 'evo-1', loop_id: 'L2_sdk_cli_qa_repair', env: 'sandbox' }),
        JSON.stringify({ log_id: 'evo-2', loop_id: 'L1_saas_qa_repair', env: 'sandbox', outcome: 'failed' }),
        JSON.stringify({ log_id: 'evo-3', loop_id: 'L4_meta_evolve', env: 'sandbox' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const r1 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://prod.test/',
      token: 'prod-tok',
      fetchImpl: fetchImpl as never,
      fileName: EVOLUTION_LOOP_LOGS_FILE,
      cursorFileName: EVOLUTION_LOOP_LOGS_CURSOR,
    })
    expect(r1).toMatchObject({ sent: 3, advanced: true, status: 200 })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://prod.test/v1/control/loop-logs/batch')
    const sentLogs = JSON.parse(String(init.body)).logs as Array<{ log_id: string }>
    expect(sentLogs.map((l) => l.log_id)).toEqual(['evo-1', 'evo-2', 'evo-3'])
    expect(readFileSync(join(dir, EVOLUTION_LOOP_LOGS_CURSOR), 'utf8')).toBe('3')
    expect(existsSync(join(dir, 'loop-logs.cursor'))).toBe(false)

    const r2 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://prod.test',
      token: 'prod-tok',
      fetchImpl: fetchImpl as never,
      fileName: EVOLUTION_LOOP_LOGS_FILE,
      cursorFileName: EVOLUTION_LOOP_LOGS_CURSOR,
    })
    expect(r2).toMatchObject({ sent: 0, advanced: false })
  })

  it('P0-02: isolates mixed legacy queue per destination, holds unattributable entries, survives 503/disconnect/restart without skipping or double-ACKing', async () => {
    const dir = tmp()
    writeFileSync(
      join(dir, 'loop-logs.jsonl'),
      [
        JSON.stringify({ log_id: 'l-local-1', env: 'local', project_id: 'p1' }),
        JSON.stringify({ log_id: 'l-sbx-1', env: 'sandbox', project_id: 'p1' }),
        JSON.stringify({ log_id: 'l-prod-1', env: 'production', project_id: 'p1' }),
        JSON.stringify({ log_id: 'l-orphan-1', project_id: 'p1' }),
        JSON.stringify({ log_id: 'l-sbx-2', env: 'sandbox', project_id: 'p1' }),
        JSON.stringify({ log_id: 'l-prod-2', env: 'production', project_id: 'p1' }),
      ].join('\n') + '\n',
      'utf8',
    )

    // 1. Legacy caller without `env` on mixed queue fails closed with 0 network calls
    const neverFetch = vi.fn(async () => new Response('{}', { status: 200 }))
    const ambiguous = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://sbx-console.test',
      token: 'sbx-tok',
      fetchImpl: neverFetch as never,
    })
    expect(ambiguous.ambiguous_env).toBe(true)
    expect(ambiguous.sent).toBe(0)
    expect(ambiguous.advanced).toBe(false)
    expect(neverFetch).not.toHaveBeenCalled()

    // 2. Alternating flushes to sandbox and production with 503 + disconnect + retry
    const sbxReceived: string[] = []
    const prodReceived: string[] = []
    let sbxAttempt = 0
    let prodAttempt = 0

    const sbxFetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      sbxAttempt += 1
      if (sbxAttempt === 1) return new Response('unavailable', { status: 503 })
      const logs = JSON.parse(String(init?.body)).logs as Array<{ log_id: string; env: string }>
      sbxReceived.push(...logs.map((l) => `${l.log_id}:${l.env}`))
      return new Response('{}', { status: 200 })
    })
    const prodFetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      prodAttempt += 1
      if (prodAttempt === 1) throw new Error('ECONNRESET disconnected')
      const logs = JSON.parse(String(init?.body)).logs as Array<{ log_id: string; env: string }>
      prodReceived.push(...logs.map((l) => `${l.log_id}:${l.env}`))
      return new Response('{}', { status: 200 })
    })

    // Sandbox flush #1 -> 503 (must NOT advance cursor!)
    const s1 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://sbx-console.test',
      token: 'sbx-tok',
      env: 'sandbox',
      fetchImpl: sbxFetch as never,
    })
    expect(s1.advanced).toBe(false)
    expect(s1.status).toBe(503)
    expect(sbxReceived).toEqual([])

    // Production flush #1 -> disconnect error (must NOT advance cursor!)
    const p1 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://prod-console.test',
      token: 'prod-tok',
      env: 'production',
      fetchImpl: prodFetch as never,
    })
    expect(p1.advanced).toBe(false)
    expect(p1.network_error).toContain('ECONNRESET')
    expect(prodReceived).toEqual([])

    // Sandbox retry (after restart) -> 200, receives ONLY sandbox records!
    const s2 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://sbx-console.test',
      token: 'sbx-tok',
      env: 'sandbox',
      fetchImpl: sbxFetch as never,
    })
    expect(s2.advanced).toBe(true)
    expect(s2.sent).toBe(2)
    expect(s2.skipped_local).toBe(1)
    expect(s2.skipped_other_env).toBe(2)
    expect(s2.held).toBe(1)
    expect(sbxReceived).toEqual(['l-sbx-1:sandbox', 'l-sbx-2:sandbox'])

    // Production retry -> 200, receives ONLY production records!
    const p2 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://prod-console.test',
      token: 'prod-tok',
      env: 'production',
      fetchImpl: prodFetch as never,
    })
    expect(p2.advanced).toBe(true)
    expect(p2.sent).toBe(2)
    expect(prodReceived).toEqual(['l-prod-1:production', 'l-prod-2:production'])

    // Subsequent flushes after restart -> 0 duplicate sends / 0 double ACKs!
    const s3 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://sbx-console.test',
      token: 'sbx-tok',
      env: 'sandbox',
      fetchImpl: sbxFetch as never,
    })
    const p3 = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://prod-console.test',
      token: 'prod-tok',
      env: 'production',
      fetchImpl: prodFetch as never,
    })
    expect(s3.sent).toBe(0)
    expect(p3.sent).toBe(0)

    // Unattributable legacy entry was preserved in held file (deduplicated)
    const heldPath = join(dir, HELD_LOOP_LOGS_FILE)
    expect(existsSync(heldPath)).toBe(true)
    const heldRecords = readFileSync(heldPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { log_id: string })
    expect(heldRecords.map((h) => h.log_id)).toEqual(['l-orphan-1'])
  })

  it('P0-02: evolution mirror flush blocks routine passed L1/L3 sandbox events and local events from leaking into production', async () => {
    const dir = tmp()
    writeFileSync(
      join(dir, EVOLUTION_LOOP_LOGS_FILE),
      [
        JSON.stringify({ log_id: 'evo-l1-ok', loop_id: 'L1_saas_qa_repair', outcome: 'completed', env: 'sandbox' }),
        JSON.stringify({ log_id: 'evo-l3-ok', loop_id: 'L3_saas_growth_conversion', outcome: 'completed', env: 'sandbox' }),
        JSON.stringify({ log_id: 'evo-local-fail', loop_id: 'L1_saas_qa_repair', outcome: 'failed', env: 'local' }),
        JSON.stringify({ log_id: 'evo-l2-ok', loop_id: 'L2_sdk_cli_qa_repair', outcome: 'completed', env: 'sandbox' }),
        JSON.stringify({ log_id: 'evo-l1-fail', loop_id: 'L1_saas_qa_repair', outcome: 'failed', env: 'sandbox' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const prodReceived: string[] = []
    const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const logs = JSON.parse(String(init?.body)).logs as Array<{ log_id: string }>
      prodReceived.push(...logs.map((l) => l.log_id))
      return new Response('{}', { status: 200 })
    })

    const res = await flushLoopLogsOnce({
      stateDir: dir,
      baseUrl: 'https://prod-console.test',
      token: 'prod-tok',
      env: 'production',
      fileName: EVOLUTION_LOOP_LOGS_FILE,
      cursorFileName: EVOLUTION_LOOP_LOGS_CURSOR,
      allowEvolutionMirror: true,
      fetchImpl: fetchImpl as never,
    })

    expect(res.advanced).toBe(true)
    expect(res.sent).toBe(2)
    expect(res.skipped_evolution_policy).toBe(2)
    expect(res.skipped_local).toBe(1)
    expect(prodReceived).toEqual(['evo-l2-ok', 'evo-l1-fail'])
  })
})

describe('release record + heartbeat extras', () => {
  it('posts release with required fields', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 201 }))
    const r = await tryRecordReleaseToDashboard({
      dir: tmp(),
      env: 'production',
      baseUrl: 'https://d.test',
      token: 'tok',
      fetchImpl: fetchImpl as never,
      release: {
        release_id: 'rel-1',
        project_id: 'proj',
        env: 'production',
        commit_sha: 'abcdef1234',
        artifact_digest: 'sha256:x',
        provider_version_id: 'v1',
        deployed_at: '2026-01-01T00:00:00.000Z',
      },
    })
    expect(r.sent).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://d.test/v1/projects/proj/environments/production/releases')
    expect(JSON.parse(String(init.body))).toMatchObject({ release_id: 'rel-1', commit_sha: 'abcdef1234', artifact_digest: 'sha256:x', provider_version_id: 'v1' })
  })

  it('detects plugins and capabilities', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { '@aisaaskit/plugin-ml': '^1.2.0', react: '1' } }))
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'a.ts'), "import { x } from '@aisaaskit/kit/auth'\nimport y from '@aisaaskit/kit/seo'\n")
    expect(detectProjectPlugins(dir)).toEqual({ '@aisaaskit/plugin-ml': '1.2.0' })
    expect(detectProjectCapabilities(dir)).toEqual(['auth', 'seo'])
  })
})

describe('skill doctor --report payload', () => {
  it('builds numeric agents_synced and posts to skills-heartbeat', async () => {
    const available = loadAvailableSkills()
    const payload = buildSkillsHeartbeatPayload({ available, agentDirs: [tmp()], projectDir: tmp() })
    const skills = payload.skills as Array<Record<string, unknown>>
    expect(skills).toHaveLength(available.length)
    expect(skills[0]).toMatchObject({ agents_synced: 0, drift: false })
    expect(String(skills[0].digest)).toMatch(/^[0-9a-f]{16}$/)
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const r = await postSkillsHeartbeat({ payload, url: 'https://d.test', token: 't', fetchImpl: fetchImpl as never })
    expect(r.sent).toBe(true)
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe('https://d.test/v1/control/runners/skills-heartbeat')
  })
})
