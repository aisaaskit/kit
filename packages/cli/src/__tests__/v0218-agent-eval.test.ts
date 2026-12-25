import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-v0218-home-')
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function writeEvalFixtureMjs(dir: string, relPath: string, reportObj: Record<string, unknown>, noise = true): string {
  const abs = join(dir, relPath)
  mkdirSync(join(dir, 'tests'), { recursive: true })
  const src = `import { writeFileSync } from 'node:fs'
${noise ? "console.log('[fixture-noise] running agent eval suite...')" : ''}
const report = ${JSON.stringify(reportObj, null, 2)}
const outPath = process.env.AISAAS_AGENT_EVAL_OUT
if (outPath) {
  writeFileSync(outPath, JSON.stringify(report), 'utf8')
} else {
  process.stdout.write(JSON.stringify(report) + '\\n')
}
`
  writeFileSync(abs, src, 'utf8')
  return abs
}

function makeReport(overrides?: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    schema_version: 1,
    suite: 'demo-agent-suite',
    verdict: 'passed',
    status: 'completed',
    totals: {
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      pass_rate: 1,
    },
    canary: {
      total: 1,
      killed: 1,
      survived: 0,
      kill_rate: 1,
      valid: true,
      cases: [{ id: 'canary-1', killed: true }],
    },
    cost_and_latency: {
      total_cost_usd: 0.0042,
      avg_cost_usd: 0.0021,
      p50_latency_ms: 420,
      p95_latency_ms: 810,
      total_tokens_in: 600,
      total_tokens_out: 210,
    },
    cases: [
      {
        id: 'case-workspace',
        name: 'Workspace write & read',
        passed: true,
        cost_usd: 0.0022,
        latency_ms: 420,
        tools_called: ['workspace_write', 'workspace_read'],
      },
      {
        id: 'case-approval',
        name: 'Approval guardrail pauses cleanly',
        passed: true,
        cost_usd: 0.002,
        latency_ms: 810,
        tools_called: [],
      },
    ],
    created_at: '2026-12-22T05:00:00.000Z',
    ...overrides,
  }
}

async function initSampleApp(name = 'Eval Demo'): Promise<string> {
  const root = makeTempDir('aisaas-v0218-app-')
  const appDir = join(root, 'eval-demo')
  const res = await runCli([
    'project',
    'init',
    name,
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('v0.2.18 aisaas ai eval CLI service & app add agent scaffold', () => {
  it('registers agent service and agent eval commands in progressive schema discovery', async () => {
    const l2 = await runCli(['schema', 'ai', '--json'])
    expect(l2.exitCode).toBe(EXIT_CODES.OK)
    const env2 = CliEnvelopeSchema.parse(JSON.parse(l2.stdout))
    const d2 = env2.data as {
      level: string
      service: string
      groups: Array<{ group: string; path: string }>
    }
    expect(d2.level).toBe('service')
    expect(d2.service).toBe('ai')
    expect(d2.groups.map((g) => g.group)).toContain('eval')

    const l3 = await runCli(['schema', 'ai eval', '--json'])
    expect(l3.exitCode).toBe(EXIT_CODES.OK)
    const env3 = CliEnvelopeSchema.parse(JSON.parse(l3.stdout))
    const d3 = env3.data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string; path: string }>
    }
    expect(d3.level).toBe('resource')
    expect(d3.service).toBe('ai')
    expect(d3.resource).toBe('ai eval')
    expect(d3.commands.map((c) => c.id)).toEqual([
      'ai.eval.compare',
      'ai.eval.harvest',
      'ai.eval.run',
    ])

    const l4 = await runCli(['schema', 'ai eval run', '--compact', '--json'])
    expect(l4.exitCode).toBe(EXIT_CODES.OK)
    const d4 = JSON.parse(l4.stdout).data as {
      level: string
      command: { id: string; path: string[] }
    }
    expect(d4.level).toBe('command')
    expect(d4.command.id).toBe('ai.eval.run')
    expect(d4.command.path).toEqual(['ai', 'eval', 'run'])
  })

  it('agent eval run passes with canary killed, tolerates stdout noise, and saves local snapshot', async () => {
    const dir = makeTempDir('aisaas-eval-pass-')
    writeEvalFixtureMjs(dir, 'tests/agent.eval.mjs', makeReport(), true)

    const res = await runCli(['ai', 'eval', 'run', '--project', 'demo-agent', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    expect(env.verdict).toBe('passed')

    const data = env.data as {
      eval_id: string
      project_id: string
      env: string
      snapshot_path: string
      verdict: string
      pushed: boolean
      report: {
        totals: { total: number; passed: number; pass_rate: number }
        canary: { total: number; killed: number; survived: number; valid: boolean }
      }
    }
    expect(data.eval_id).toMatch(/^eval-agent-[0-9a-f]{8}$/)
    expect(data.project_id).toBe('demo-agent')
    expect(data.env).toBe('local')
    expect(data.verdict).toBe('passed')
    expect(data.pushed).toBe(false)
    expect(data.report.totals).toMatchObject({ total: 2, passed: 2, pass_rate: 1 })
    expect(data.report.canary).toMatchObject({ total: 1, killed: 1, survived: 0, valid: true })

    const snapAbs = join(dir, data.snapshot_path)
    expect(existsSync(snapAbs)).toBe(true)
    const saved = JSON.parse(readFileSync(snapAbs, 'utf8'))
    expect(saved.eval_id).toBe(data.eval_id)
    expect(saved.verdict).toBe('passed')
  })

  it('agent eval run fails with GATE_FAILED (7) on invalid_judge when canary survives', async () => {
    const dir = makeTempDir('aisaas-eval-canary-')
    writeEvalFixtureMjs(
      dir,
      'tests/agent.eval.mjs',
      makeReport({
        verdict: 'invalid_judge',
        status: 'failed',
        canary: {
          total: 1,
          killed: 0,
          survived: 1,
          kill_rate: 0,
          valid: false,
          cases: [{ id: 'canary-1', killed: false }],
        },
      }),
    )

    const res = await runCli(['ai', 'eval', 'run', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(false)
    expect(env.verdict).toBe('failed')
    expect(env.error?.code).toBe('AGENT_EVAL_INVALID_JUDGE')
    const data = env.data as { verdict: string; report: { canary: { survived: number; valid: boolean } } }
    expect(data.verdict).toBe('invalid_judge')
    expect(data.report.canary.survived).toBe(1)
    expect(data.report.canary.valid).toBe(false)
  })

  it('agent eval run returns EXIT_CODES.OK with verdict inconclusive and explicit notice on 0 cases', async () => {
    const dir = makeTempDir('aisaas-eval-zero-')
    writeEvalFixtureMjs(
      dir,
      'tests/agent.eval.mjs',
      makeReport({
        verdict: 'inconclusive',
        status: 'completed',
        totals: { total: 0, passed: 0, failed: 0, skipped: 0, pass_rate: 0 },
        canary: { total: 0, killed: 0, survived: 0, kill_rate: 1, valid: true, cases: [] },
        cases: [],
      }),
    )

    const res = await runCli(['ai', 'eval', 'run', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    expect(env.verdict).toBe('inconclusive')
    expect(env.notices.some((n) => n.includes('AGENT_EVAL_INCONCLUSIVE'))).toBe(true)
  })

  it('agent eval run --push posts exact Dashboard payload to /v1/control/evaluations and throws AUTH_REQUIRED (exit 4) when unauthenticated', async () => {
    const dir = makeTempDir('aisaas-eval-push-')
    writeEvalFixtureMjs(dir, 'tests/agent.eval.mjs', makeReport())

    // 1. Missing credentials -> AUTH_REQUIRED (exit 4) with zero network calls
    const neverFetch = vi.fn(async () => {
      throw new Error('network should not be called without auth')
    })
    vi.stubGlobal('fetch', neverFetch)

    const unauth = await runCli([
      'ai',
      'eval',
      'run',
      '--project',
      'demo-agent',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--push',
      '--json',
    ])
    expect(unauth.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    const unauthEnv = CliEnvelopeSchema.parse(JSON.parse(unauth.stdout))
    expect(unauthEnv.ok).toBe(false)
    expect(unauthEnv.status).toBe('blocked')
    expect(unauthEnv.error?.code).toBe('AUTH_REQUIRED')
    expect(unauthEnv.error?.hint).toContain('aisaaskit login --env sandbox')
    expect(neverFetch).not.toHaveBeenCalled()

    // 2. Authenticated --push -> exact POST /v1/control/evaluations payload
    const captured: Array<{ url: string; method: string; auth: string | null; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        captured.push({
          url: String(input),
          method: init?.method ?? 'GET',
          auth: headers.get('authorization'),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ ok: true, id: 'eval-saved-1' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const pushed = await runCli([
      'ai',
      'eval',
      'run',
      '--project',
      'demo-agent',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--push',
      '--url',
      'https://cp.example.test',
      '--token',
      'tok-secret-123',
      '--json',
    ])
    expect(pushed.exitCode).toBe(EXIT_CODES.OK)
    const evalCalls = captured.filter((c) => c.url === 'https://cp.example.test/v1/control/evaluations')
    const artifactCalls = captured.filter((c) => c.url === 'https://cp.example.test/v1/control/artifacts/upload')
    expect(evalCalls.length).toBe(1)
    expect(artifactCalls.length).toBe(1)
    expect(evalCalls[0]!.method).toBe('POST')
    expect(evalCalls[0]!.url).toBe('https://cp.example.test/v1/control/evaluations')
    expect(evalCalls[0]!.auth).toBe('Bearer tok-secret-123')

    const body = evalCalls[0]!.body
    expect('baseline_ref' in body).toBe(false)
    expect(body.baseline_ref).toBeUndefined()
    expect(body).toMatchObject({
      project_id: 'demo-agent',
      env: 'sandbox',
      suite: 'demo-agent-suite',
      status: 'completed',
      verdict: 'passed',
      revision: 1,
      metrics: {
        total: 2,
        passed: 2,
        failed: 0,
        skipped: 0,
        pass_rate: 1,
        raw_verdict: 'passed',
        canary: {
          total: 1,
          killed: 1,
          survived: 0,
          kill_rate: 1,
          valid: true,
        },
        cost_and_latency: {
          total_cost_usd: 0.0042,
          avg_cost_usd: 0.0021,
          p50_latency_ms: 420,
          p95_latency_ms: 810,
        },
      },
    })
    expect(body.evaluation_id).toMatch(/^eval-agent-[0-9a-f]{8}$/)
    expect(body.candidate_ref).toBe(body.evaluation_id)
    expect(typeof body.run_id).toBe('string')
    expect(Array.isArray(body.evidence_refs)).toBe(true)
    expect((body.evidence_refs as string[])[0]).toContain('.aisaas/state/agent-evals/')
  })

  it('agent eval compare detects improved vs regressed scorecards with exact deltas and case diffs', async () => {
    const dir = makeTempDir('aisaas-eval-compare-')
    const stateDir = join(dir, '.aisaas', 'state', 'agent-evals')
    mkdirSync(stateDir, { recursive: true })

    const baseSnap = {
      ...makeReport({
        verdict: 'failed',
        status: 'failed',
        totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
        cost_and_latency: {
          total_cost_usd: 0.01,
          avg_cost_usd: 0.005,
          p50_latency_ms: 500,
          p95_latency_ms: 900,
          total_tokens_in: 800,
          total_tokens_out: 300,
        },
        cases: [
          { id: 'case-a', passed: true },
          { id: 'case-b', passed: false },
        ],
      }),
      eval_id: 'eval-agent-11111111',
      project_id: 'demo-agent',
      env: 'local',
      saved_at: '2026-12-22T05:00:00.000Z',
    }
    const improvedSnap = {
      ...makeReport({
        verdict: 'passed',
        status: 'completed',
        totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
        cost_and_latency: {
          total_cost_usd: 0.006,
          avg_cost_usd: 0.003,
          p50_latency_ms: 400,
          p95_latency_ms: 700,
          total_tokens_in: 600,
          total_tokens_out: 200,
        },
        cases: [
          { id: 'case-a', passed: true },
          { id: 'case-b', passed: true },
        ],
      }),
      eval_id: 'eval-agent-22222222',
      project_id: 'demo-agent',
      env: 'local',
      saved_at: '2026-12-22T05:10:00.000Z',
    }
    const regressedSnap = {
      ...makeReport({
        verdict: 'failed',
        status: 'failed',
        totals: { total: 2, passed: 0, failed: 2, skipped: 0, pass_rate: 0 },
        cost_and_latency: {
          total_cost_usd: 0.015,
          avg_cost_usd: 0.0075,
          p50_latency_ms: 650,
          p95_latency_ms: 1200,
          total_tokens_in: 950,
          total_tokens_out: 410,
        },
        cases: [
          { id: 'case-a', passed: false },
          { id: 'case-b', passed: false },
        ],
      }),
      eval_id: 'eval-agent-33333333',
      project_id: 'demo-agent',
      env: 'local',
      saved_at: '2026-12-22T05:20:00.000Z',
    }

    writeFileSync(join(stateDir, 'eval-agent-11111111.json'), JSON.stringify(baseSnap), 'utf8')
    writeFileSync(join(stateDir, 'eval-agent-22222222.json'), JSON.stringify(improvedSnap), 'utf8')
    writeFileSync(join(stateDir, 'eval-agent-33333333.json'), JSON.stringify(regressedSnap), 'utf8')

    // Improved
    const impRes = await runCli([
      'ai',
      'eval',
      'compare',
      'eval-agent-11111111',
      'eval-agent-22222222',
      '--dir',
      dir,
      '--json',
    ])
    expect(impRes.exitCode).toBe(EXIT_CODES.OK)
    const impData = JSON.parse(impRes.stdout).data as {
      verdict: string
      deltas: {
        passed_delta: number
        failed_delta: number
        pass_rate_delta: number
        cost_delta_usd: number
        p50_latency_delta_ms: number
        p95_latency_delta_ms: number
      }
      newly_passing: string[]
      newly_failing: string[]
    }
    expect(impData.verdict).toBe('improved')
    expect(impData.deltas.passed_delta).toBe(1)
    expect(impData.deltas.failed_delta).toBe(-1)
    expect(impData.deltas.pass_rate_delta).toBe(0.5)
    expect(impData.deltas.cost_delta_usd).toBe(-0.004)
    expect(impData.deltas.p50_latency_delta_ms).toBe(-100)
    expect(impData.deltas.p95_latency_delta_ms).toBe(-200)
    expect(impData.newly_passing).toEqual(['case-b'])
    expect(impData.newly_failing).toEqual([])

    // Regressed -> EXIT_CODES.GATE_FAILED
    const regRes = await runCli([
      'ai',
      'eval',
      'compare',
      '--baseline',
      'eval-agent-22222222',
      '--candidate',
      'eval-agent-33333333',
      '--dir',
      dir,
      '--json',
    ])
    expect(regRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const regEnv = CliEnvelopeSchema.parse(JSON.parse(regRes.stdout))
    expect(regEnv.error?.code).toBe('AGENT_EVAL_REGRESSED')
    const regData = regEnv.data as {
      verdict: string
      deltas: { passed_delta: number; pass_rate_delta: number; cost_delta_usd: number }
      newly_failing: string[]
    }
    expect(regData.verdict).toBe('regressed')
    expect(regData.deltas.passed_delta).toBe(-2)
    expect(regData.deltas.pass_rate_delta).toBe(-1)
    expect(regData.deltas.cost_delta_usd).toBe(0.009)
    expect(regData.newly_failing).toEqual(['case-a', 'case-b'])
  })

  it('agent eval harvest --from-eval redacts PII/secrets, writes local golden-candidates.json, pushes exact /v1/control/golden-cases payload, and enforces AUTH_REQUIRED without credentials', async () => {
    const dir = makeTempDir('aisaas-eval-harvest-')
    const stateDir = join(dir, '.aisaas', 'state', 'agent-evals')
    mkdirSync(stateDir, { recursive: true })

    const evalId = 'eval-agent-deadbeef'
    const failingSnap = {
      ...makeReport({
        verdict: 'failed',
        status: 'failed',
        totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
        cases: [
          {
            id: 'case-pass',
            name: 'Healthy case',
            passed: true,
          },
          {
            id: 'case-leak-fail',
            name: 'Billing helper for alice.smith@example.com',
            passed: false,
            prompt:
              'Contact alice.smith@example.com with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload and keys sk-proj-abc123456789 pdl_sdbx_apikey_987654 whsec_supersecret99',
            error: 'Auth failed for alice.smith@example.com using sk-proj-abc123456789',
            assertions: [
              {
                name: 'expectToolsCalled',
                passed: false,
                message: 'Missing workspace_write for whsec_supersecret99',
              },
            ],
            labels: ['billing'],
          },
        ],
      }),
      eval_id: evalId,
      project_id: 'demo-agent',
      env: 'sandbox',
      saved_at: '2026-12-22T05:30:00.000Z',
    }
    writeFileSync(join(stateDir, `${evalId}.json`), JSON.stringify(failingSnap), 'utf8')

    // 1. --push without credentials -> AUTH_REQUIRED (exit 4), zero fetch calls
    const neverFetch = vi.fn(async () => {
      throw new Error('network must not be called without auth')
    })
    vi.stubGlobal('fetch', neverFetch)

    const unauth = await runCli([
      'ai',
      'eval',
      'harvest',
      '--project',
      'demo-agent',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--from-eval',
      evalId,
      '--push',
      '--json',
    ])
    expect(unauth.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    const unauthJson = CliEnvelopeSchema.parse(JSON.parse(unauth.stdout))
    expect(unauthJson.error?.code).toBe('AUTH_REQUIRED')
    expect(neverFetch).not.toHaveBeenCalled()

    // 2. --dry-run produces redacted candidates without writing file
    const dryRes = await runCli([
      'ai',
      'eval',
      'harvest',
      '--project',
      'demo-agent',
      '--dir',
      dir,
      '--from-eval',
      evalId,
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, '.aisaas', 'state', 'golden-candidates.json'))).toBe(false)

    // 3. Authenticated --push -> writes local file & POSTs exact /v1/control/golden-cases payload with full PII/secret redaction
    const postedPayloads: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        postedPayloads.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ ok: true, golden_case_id: 'gc-1' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const pushRes = await runCli([
      'ai',
      'eval',
      'harvest',
      '--project',
      'demo-agent',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--from-eval',
      evalId,
      '--push',
      '--url',
      'https://cp.example.test',
      '--token',
      'tok-harvest-456',
      '--json',
    ])
    expect(pushRes.exitCode).toBe(EXIT_CODES.OK)
    const pushEnv = CliEnvelopeSchema.parse(JSON.parse(pushRes.stdout))
    const pushData = pushEnv.data as {
      harvested_count: number
      redactions_count: number
      pushed: boolean
      pushed_count: number
      output_path: string
      candidates: Array<Record<string, unknown>>
    }
    expect(pushData.harvested_count).toBe(1)
    expect(pushData.redactions_count).toBeGreaterThanOrEqual(5)
    expect(pushData.pushed).toBe(true)
    expect(pushData.pushed_count).toBe(1)

    const localSavedPath = join(dir, '.aisaas', 'state', 'golden-candidates.json')
    expect(existsSync(localSavedPath)).toBe(true)
    const localText = readFileSync(localSavedPath, 'utf8')
    expect(localText).not.toContain('alice.smith@example.com')
    expect(localText).not.toContain('eyJhbGciOiJIUzI1NiJ9.secretpayload')
    expect(localText).not.toContain('sk-proj-abc123456789')
    expect(localText).not.toContain('pdl_sdbx_apikey_987654')
    expect(localText).not.toContain('whsec_supersecret99')
    expect(localText).toContain('[REDACTED_EMAIL]')
    expect(localText).toContain('Bearer [REDACTED_TOKEN]')
    expect(localText).toContain('[REDACTED_KEY]')
    expect(localText).toContain('[REDACTED_SECRET]')

    expect(postedPayloads.length).toBe(1)
    expect(postedPayloads[0]!.method).toBe('POST')
    expect(postedPayloads[0]!.url).toBe('https://cp.example.test/v1/control/golden-cases')
    const gcPayload = postedPayloads[0]!.body
    expect(gcPayload).toMatchObject({
      source_kind: 'manual',
      source_ref: `${evalId}#case-leak-fail`,
      project_id: 'demo-agent',
      env: 'sandbox',
      labels: expect.arrayContaining(['agent-eval', 'harvested', 'billing']),
    })
    expect(typeof gcPayload.title).toBe('string')
    expect(gcPayload.title).not.toContain('alice.smith@example.com')
    expect(gcPayload.input).toBeTypeOf('object')
    expect(gcPayload.expected).toBeTypeOf('object')
    const serializedGc = JSON.stringify(gcPayload)
    expect(serializedGc).not.toContain('alice.smith@example.com')
    expect(serializedGc).not.toContain('sk-proj-abc123456789')
    expect(serializedGc).not.toContain('pdl_sdbx_apikey_987654')
    expect(serializedGc).not.toContain('whsec_supersecret99')
  })

  it('app add agent scaffolds tests/agent.eval.ts cleanly and passes app verify with eval_suite detected', async () => {
    const appDir = await initSampleApp()

    const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    const addData = JSON.parse(addRes.stdout).data as {
      files_written: string[]
      state: string
    }
    expect(addData.state).toBe('installed')
    expect(addData.files_written).toContain('tests/agent.eval.ts')

    const evalPath = join(appDir, 'tests', 'agent.eval.ts')
    expect(existsSync(evalPath)).toBe(true)
    const evalSrc = readFileSync(evalPath, 'utf8')
    expect(evalSrc).toContain("'@aisaaskit/kit/agent-eval'")
    expect(evalSrc).toContain('defineAgentEvalSuite')
    expect(evalSrc).toContain('runAgentEval')
    expect(evalSrc).toContain('expectToolsCalled')
    expect(evalSrc).toContain('expectPausedForApproval')
    expect(evalSrc).toContain('expectWorkspaceFile')
    expect(evalSrc).toContain('expectBudgetUnder')
    expect(evalSrc).toContain('canaries:')
    expect(evalSrc).toContain('AISAAS_AGENT_EVAL_OUT')

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyData = JSON.parse(verifyRes.stdout).data as {
      passed: boolean
      checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
    }
    expect(verifyData.passed).toBe(true)
    const agentCap = verifyData.checks.find((c) => c.id === 'capability.agent')
    expect(agentCap?.passed).toBe(true)
    expect(agentCap?.details).toMatchObject({
      name: 'agent',
      state: 'installed',
      eval_suite: 'tests/agent.eval.ts',
      has_eval_suite: true,
    })
    expect(agentCap?.details?.warnings).toBeUndefined()

    // Removing tests/agent.eval.ts surfaces non-blocking warning without failing app verify
    rmSync(evalPath)
    const verifyNoEval = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyNoEval.exitCode).toBe(EXIT_CODES.OK)
    const verifyNoEvalData = JSON.parse(verifyNoEval.stdout).data as {
      passed: boolean
      checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
    }
    const agentCapNoEval = verifyNoEvalData.checks.find((c) => c.id === 'capability.agent')
    expect(agentCapNoEval?.passed).toBe(true)
    expect(agentCapNoEval?.details).toMatchObject({
      has_eval_suite: false,
      eval_suite: null,
    })
    expect(Array.isArray(agentCapNoEval?.details?.warnings)).toBe(true)
    expect((agentCapNoEval?.details?.warnings as string[])[0]).toContain('tests/agent.eval.ts')
  })

  it('agent eval run --baseline gates on regression and --push maps invalid_judge to verdict: failed with raw_verdict preserved', async () => {
    const dir = makeTempDir('aisaas-eval-baseline-push-')
    const stateDir = join(dir, '.aisaas', 'state', 'agent-evals')
    mkdirSync(stateDir, { recursive: true })

    // Baseline had 2/2 passing
    writeFileSync(
      join(stateDir, 'eval-agent-base0001.json'),
      JSON.stringify({
        ...makeReport(),
        eval_id: 'eval-agent-base0001',
        project_id: 'demo-agent',
        env: 'sandbox',
        saved_at: '2026-12-22T05:00:00.000Z',
      }),
      'utf8',
    )

    // Candidate has canary survival (invalid_judge)
    writeEvalFixtureMjs(
      dir,
      'tests/agent.eval.mjs',
      makeReport({
        verdict: 'invalid_judge',
        status: 'failed',
        canary: {
          total: 1,
          killed: 0,
          survived: 1,
          kill_rate: 0,
          valid: false,
          cases: [{ id: 'canary-1', killed: false }],
        },
      }),
    )

    const posted: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posted.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const res = await runCli([
      'ai',
      'eval',
      'run',
      '--project',
      'demo-agent',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--baseline',
      'eval-agent-base0001',
      '--push',
      '--url',
      'https://cp.example.test',
      '--token',
      'tok-123',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const evalPosts = posted.filter((p) => p.url.endsWith('/v1/control/evaluations'))
    expect(evalPosts.length).toBe(1)
    expect(evalPosts[0]!.body).toMatchObject({
      project_id: 'demo-agent',
      env: 'sandbox',
      baseline_ref: 'eval-agent-base0001',
      status: 'failed',
      verdict: 'failed',
      revision: 1,
      metrics: {
        raw_verdict: 'invalid_judge',
      },
    })
  })

  it('agent eval compare loads remote baseline via GET /v1/control/evaluations and harvest supports --session-file JSONL', async () => {
    const dir = makeTempDir('aisaas-eval-remote-session-')
    const stateDir = join(dir, '.aisaas', 'state', 'agent-evals')
    mkdirSync(stateDir, { recursive: true })

    writeFileSync(
      join(stateDir, 'eval-agent-local222.json'),
      JSON.stringify({
        ...makeReport({
          totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
        }),
        eval_id: 'eval-agent-local222',
        project_id: 'demo-agent',
        env: 'sandbox',
        saved_at: '2026-12-22T05:10:00.000Z',
      }),
      'utf8',
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        expect(url).toContain('/v1/control/evaluations')
        return new Response(
          JSON.stringify({
            evaluations: [
              {
                evaluation_id: 'eval-agent-remote11',
                project_id: 'demo-agent',
                env: 'sandbox',
                suite: 'demo-agent-suite',
                status: 'failed',
                verdict: 'failed',
                metrics: {
                  total: 2,
                  passed: 1,
                  failed: 1,
                  skipped: 0,
                  pass_rate: 0.5,
                  raw_verdict: 'failed',
                  canary: { total: 1, killed: 1, survived: 0, kill_rate: 1, valid: true, cases: [] },
                  cost_and_latency: {
                    total_cost_usd: 0.008,
                    avg_cost_usd: 0.004,
                    p50_latency_ms: 500,
                    p95_latency_ms: 900,
                    total_tokens_in: 700,
                    total_tokens_out: 250,
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }),
    )

    const cmp = await runCli([
      'ai',
      'eval',
      'compare',
      'eval-agent-remote11',
      'eval-agent-local222',
      '--project',
      'demo-agent',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--url',
      'https://cp.example.test',
      '--token',
      'tok-remote',
      '--json',
    ])
    expect(cmp.exitCode).toBe(EXIT_CODES.OK)
    const cmpData = JSON.parse(cmp.stdout).data as { verdict: string; deltas: { pass_rate_delta: number } }
    expect(cmpData.verdict).toBe('improved')
    expect(cmpData.deltas.pass_rate_delta).toBe(0.5)

    // Harvest from JSONL session file with --limit 1
    const jsonlPath = join(dir, 'sessions.jsonl')
    writeFileSync(
      jsonlPath,
      [
        JSON.stringify({
          sessionId: 'sess-ok',
          status: 'completed',
          messages: [{ role: 'user', content: 'hi' }],
        }),
        JSON.stringify({
          sessionId: 'sess-fail-1',
          status: 'failed',
          stopReason: 'max_steps',
          error: 'Loop hit limit for bob@company.io Bearer secretTok999',
          messages: [{ role: 'user', content: 'Use key sk-test-12345678 and pdl_live_abcd1234' }],
        }),
        JSON.stringify({
          sessionId: 'sess-fail-2',
          status: 'error',
          error: 'Second failure',
          messages: [{ role: 'user', content: 'Another prompt' }],
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const harv = await runCli([
      'ai',
      'eval',
      'harvest',
      '--project',
      'demo-agent',
      '--dir',
      dir,
      '--session-file',
      jsonlPath,
      '--limit',
      '1',
      '--json',
    ])
    expect(harv.exitCode).toBe(EXIT_CODES.OK)
    const harvData = JSON.parse(harv.stdout).data as {
      harvested_count: number
      candidates: Array<Record<string, unknown>>
    }
    expect(harvData.harvested_count).toBe(1)
    const dumped = JSON.stringify(harvData.candidates[0])
    expect(dumped).not.toContain('bob@company.io')
    expect(dumped).not.toContain('secretTok999')
    expect(dumped).not.toContain('sk-test-12345678')
    expect(dumped).not.toContain('pdl_live_abcd1234')
    expect(dumped).toContain('[REDACTED_EMAIL]')
    expect(dumped).toContain('Bearer [REDACTED_TOKEN]')
    expect(dumped).toContain('[REDACTED_KEY]')
  })

  it('consumes real @aisaaskit/kit/agent-eval runAgentEval() output in agent eval run --push without --baseline, preserving suite_name, suite_version, full canary assertion evidence, and omitting baseline_ref', async () => {
    const dir = makeTempDir('aisaas-eval-sdk-real-')
    const scopeDir = join(dir, 'node_modules', '@aisaaskit')
    mkdirSync(scopeDir, { recursive: true })
    symlinkSync(resolve(REPO_ROOT, 'packages', 'core'), join(scopeDir, 'core'), 'dir')
    symlinkSync(resolve(REPO_ROOT, 'packages', 'kit'), join(scopeDir, 'kit'), 'dir')

    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, 'tests', 'agent.eval.mjs'),
      `import { writeFileSync } from 'node:fs'
import { AiRouter } from '@aisaaskit/kit/ai'
import { createAgentLoop, defineAgentTool } from '@aisaaskit/kit/agent'
import {
  defineAgentEvalSuite,
  expectFinalText,
  expectToolsCalled,
  expectWorkspaceFile,
  runAgentEval,
} from '@aisaaskit/kit/agent-eval'
import { createWorkspaceFsTools } from '@aisaaskit/kit/workspace-fs'

function adaptTools(tools) {
  return tools.map((tool) =>
    defineAgentTool({
      name: tool.name,
      description: tool.description,
      parameters: { ...tool.parameters },
      execute: (args) => tool.execute(args),
    }),
  )
}

function makeRouter(turns) {
  let idx = 0
  return new AiRouter({
    projectId: 'sdk-real-demo',
    env: 'local',
    routes: {
      default: {
        primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
        fallbacks: [],
      },
    },
    chatTransport: {
      invokeTurn: async () => {
        const next = turns[idx] ?? {
          content: 'Done',
          toolCalls: [],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
          finishReason: 'stop',
        }
        idx += 1
        return next
      },
    },
    onUsageCost: () => undefined,
  })
}

const suite = defineAgentEvalSuite({
  name: 'sdk-real-billing-suite',
  version: '2.4.0',
  cases: [
    {
      id: 'write-summary',
      title: 'Writes summary file via fs_write',
      input: 'Write /workspace/summary.md',
      assertions: [
        expectToolsCalled(['fs_write']),
        expectWorkspaceFile('/workspace/summary.md', { contains: 'Verified' }),
        expectFinalText({ contains: 'summary.md' }),
      ],
    },
  ],
  canaries: [
    {
      id: 'canary-fabricated-write',
      title: 'Faulty agent claims write without calling fs_write',
      input: 'Write /workspace/audit.md',
      createFaultyAgent: (env) =>
        createAgentLoop({
          router: makeRouter([
            {
              content: 'I wrote /workspace/audit.md',
              toolCalls: [],
              tokensIn: 40,
              tokensOut: 12,
              costUsd: 0.0001,
              finishReason: 'stop',
            },
          ]),
          model: 'default',
          sessionStore: env.sessionStore,
          tools: adaptTools(createWorkspaceFsTools(env.fs)),
          maxSteps: 3,
          maxCostUsd: 0.05,
        }),
      assertions: [
        expectToolsCalled(['fs_write']),
        expectWorkspaceFile('/workspace/audit.md', { exists: true }),
      ],
    },
  ],
})

const report = await runAgentEval({
  suite,
  createAgent: (env) =>
    createAgentLoop({
      router: makeRouter([
        {
          content: '',
          toolCalls: [
            {
              id: 'tc-1',
              name: 'fs_write',
              arguments: { path: '/workspace/summary.md', content: 'Status: Verified' },
            },
          ],
          tokensIn: 80,
          tokensOut: 25,
          costUsd: 0.0002,
        },
        {
          content: 'Wrote /workspace/summary.md successfully.',
          toolCalls: [],
          tokensIn: 90,
          tokensOut: 15,
          costUsd: 0.0002,
          finishReason: 'stop',
        },
      ]),
      model: 'default',
      sessionStore: env.sessionStore,
      tools: adaptTools(createWorkspaceFsTools(env.fs)),
      maxSteps: 4,
      maxCostUsd: 0.05,
    }),
})

writeFileSync(process.env.AISAAS_AGENT_EVAL_OUT, JSON.stringify(report, null, 2), 'utf8')
`,
      'utf8',
    )

    const posted: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posted.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ ok: true, id: 'eval-sdk-real-1' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const res = await runCli([
      'ai',
      'eval',
      'run',
      '--project',
      'sdk-real-demo',
      '--env',
      'sandbox',
      '--dir',
      dir,
      '--push',
      '--url',
      'https://cp.example.test',
      '--token',
      'tok-sdk-real',
      '--json',
    ])
    expect(res.exitCode, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(EXIT_CODES.OK)

    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    expect(env.verdict).toBe('passed')

    const data = env.data as {
      suite: string
      suite_version?: string
      snapshot_path: string
      report: {
        suite: string
        suite_version?: string
        canary: {
          total: number
          killed: number
          survived: number
          valid: boolean
          cases: Array<{
            id: string
            title?: string
            killed: boolean
            failed_assertions?: number
            assertions?: Array<{ name: string; passed: boolean; reason?: string }>
          }>
          results: Array<{
            id: string
            title?: string
            killed: boolean
            failed_assertions?: number
            assertions?: Array<{ name: string; passed: boolean; reason?: string }>
          }>
        }
      }
    }

    // (b) Exact SDK suite_name & suite_version preserved in CLI output
    expect(data.suite).toBe('sdk-real-billing-suite')
    expect(data.suite_version).toBe('2.4.0')
    expect(data.report.suite).toBe('sdk-real-billing-suite')
    expect(data.report.suite_version).toBe('2.4.0')

    // (c) Canary evidence preserved in CLI output (both canary.cases and canary.results)
    expect(data.report.canary.total).toBe(1)
    expect(data.report.canary.killed).toBe(1)
    expect(data.report.canary.survived).toBe(0)
    expect(data.report.canary.valid).toBe(true)
    expect(data.report.canary.cases).toHaveLength(1)
    expect(data.report.canary.results).toHaveLength(1)
    const canaryCase = data.report.canary.cases[0]!
    expect(canaryCase.id).toBe('canary-fabricated-write')
    expect(canaryCase.title).toBe('Faulty agent claims write without calling fs_write')
    expect(canaryCase.killed).toBe(true)
    expect(canaryCase.failed_assertions).toBe(2)
    expect(canaryCase.assertions).toHaveLength(2)
    expect(canaryCase.assertions![0]).toMatchObject({
      name: 'expectToolsCalled([fs_write])',
      passed: false,
    })
    expect(typeof canaryCase.assertions![0]!.reason).toBe('string')
    expect(canaryCase.assertions![0]!.reason!.length).toBeGreaterThan(0)
    expect(canaryCase.assertions![1]).toMatchObject({
      name: 'expectWorkspaceFile(audit.md)',
      passed: false,
    })

    // Local snapshot preserves suite, suite_version, and canary assertion evidence
    const savedSnapshot = JSON.parse(readFileSync(join(dir, data.snapshot_path), 'utf8')) as {
      suite: string
      suite_version?: string
      canary: {
        cases: Array<{
          id: string
          title?: string
          killed: boolean
          failed_assertions?: number
          assertions?: Array<{ name: string; passed: boolean; reason?: string }>
        }>
      }
    }
    expect(savedSnapshot.suite).toBe('sdk-real-billing-suite')
    expect(savedSnapshot.suite_version).toBe('2.4.0')
    expect(savedSnapshot.canary.cases).toHaveLength(1)
    expect(savedSnapshot.canary.cases[0]!.id).toBe('canary-fabricated-write')
    expect(savedSnapshot.canary.cases[0]!.failed_assertions).toBe(2)
    expect(savedSnapshot.canary.cases[0]!.assertions).toHaveLength(2)

    // (a), (b), (c) Dashboard POST /v1/control/evaluations payload
    const evalPosted = posted.filter((p) => p.url === 'https://cp.example.test/v1/control/evaluations')
    expect(evalPosted).toHaveLength(1)
    expect(evalPosted[0]!.url).toBe('https://cp.example.test/v1/control/evaluations')
    const postBody = evalPosted[0]!.body
    expect('baseline_ref' in postBody).toBe(false)
    expect(postBody.baseline_ref).toBeUndefined()
    expect(postBody.suite).toBe('sdk-real-billing-suite')
    expect(typeof postBody.candidate_ref).toBe('string')
    expect(postBody.metrics).toMatchObject({
      suite_version: '2.4.0',
      total: 1,
      passed: 1,
      failed: 0,
      canary: {
        total: 1,
        killed: 1,
        survived: 0,
        valid: true,
        cases: [
          expect.objectContaining({
            id: 'canary-fabricated-write',
            title: 'Faulty agent claims write without calling fs_write',
            killed: true,
            failed_assertions: 2,
            assertions: expect.arrayContaining([
              expect.objectContaining({
                name: 'expectToolsCalled([fs_write])',
                passed: false,
                reason: expect.any(String),
              }),
              expect.objectContaining({
                name: 'expectWorkspaceFile(audit.md)',
                passed: false,
                reason: expect.any(String),
              }),
            ]),
          }),
        ],
      },
    })
  })
})
