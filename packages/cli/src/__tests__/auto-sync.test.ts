import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EVOLUTION_LOOP_LOGS_CURSOR,
  EVOLUTION_LOOP_LOGS_FILE,
  flushLoopLogsOnce,
} from '../core/telemetry.js'
import { tryRecordReleaseToDashboard } from '../services/deploy.js'
import { buildSkillsHeartbeatPayload, loadAvailableSkills, postSkillsHeartbeat } from '../services/skill.js'
import { detectProjectCapabilities, detectProjectPlugins } from '../services/version-policy.js'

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
  function seed(n: number): string {
    const dir = tmp()
    writeFileSync(
      join(dir, 'loop-logs.jsonl'),
      Array.from({ length: n }, (_, i) => JSON.stringify({ log_id: `l${i}` })).join('\n') + '\n',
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
