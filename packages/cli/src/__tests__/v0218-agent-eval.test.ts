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
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { resolveEvalRunnerCommand } from '../services/console/ai/eval.js'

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
    const l2Svc = await runCli(['schema', 'console', '--json'])
    expect(l2Svc.exitCode).toBe(EXIT_CODES.OK)
    const env2Svc = CliEnvelopeSchema.parse(JSON.parse(l2Svc.stdout))
    const d2Svc = env2Svc.data as {
      level: string
      service: string
      groups: Array<{ group: string; path: string }>
    }
    expect(d2Svc.level).toBe('service')
    expect(d2Svc.service).toBe('console')
    expect(d2Svc.groups.map((g) => g.group)).toContain('ai')

    const l2 = await runCli(['schema', 'console ai', '--json'])
    expect(l2.exitCode).toBe(EXIT_CODES.OK)
    const env2 = CliEnvelopeSchema.parse(JSON.parse(l2.stdout))
    const d2 = env2.data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string; path: string }>
    }
    expect(d2.level).toBe('resource')
    expect(d2.service).toBe('console')
    expect(d2.resource).toBe('console ai')
    expect(d2.commands.map((c) => c.id)).toContain('console.ai.eval.run')

    const l3 = await runCli(['schema', 'console ai eval', '--json'])
    expect(l3.exitCode).toBe(EXIT_CODES.OK)
    const env3 = CliEnvelopeSchema.parse(JSON.parse(l3.stdout))
    const d3 = env3.data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string; path: string }>
    }
    expect(d3.level).toBe('resource')
    expect(d3.service).toBe('console')
    expect(d3.resource).toBe('console ai eval')
    expect(d3.commands.map((c) => c.id)).toEqual([
      'console.ai.eval.compare',
      'console.ai.eval.harvest',
      'console.ai.eval.run',
    ])

    const l4 = await runCli(['schema', 'console ai eval run', '--compact', '--json'])
    expect(l4.exitCode).toBe(EXIT_CODES.OK)
    const d4 = JSON.parse(l4.stdout).data as {
      level: string
      command: { id: string; path: string[] }
    }
    expect(d4.level).toBe('command')
    expect(d4.command.id).toBe('console.ai.eval.run')
    expect(d4.command.path).toEqual(['console', 'ai', 'eval', 'run'])
  })

  it('agent eval run passes with canary killed, tolerates stdout noise, and saves local snapshot', async () => {
    const dir = makeTempDir('aisaas-eval-pass-')
    writeEvalFixtureMjs(dir, 'tests/agent.eval.mjs', makeReport(), true)

    const res = await runCli(['console', 'ai', 'eval', 'run', '--project', 'demo-agent', '--dir', dir, '--json'])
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

    const res = await runCli(['console', 'ai', 'eval', 'run', '--dir', dir, '--json'])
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

    const res = await runCli(['console', 'ai', 'eval', 'run', '--dir', dir, '--json'])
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
      'console', 'ai',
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
      'console', 'ai',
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
      'console', 'ai',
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
      'console', 'ai',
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
      'console', 'ai',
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
      'console', 'ai',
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
      'console', 'ai',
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
    expect(evalSrc).toContain("'@aisaaskit/agent/eval'")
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
      'console', 'ai',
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
      'console', 'ai',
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
    const cmpEnv = CliEnvelopeSchema.parse(JSON.parse(cmp.stdout))
    expect(cmpEnv.verdict).toBe('inconclusive')
    const cmpData = cmpEnv.data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      incomparability_reasons: string[]
      deltas: { pass_rate_delta: number }
    }
    expect(cmpData.verdict).toBe('inconclusive')
    expect(cmpData.comparable).toBe(false)
    expect(cmpData.promotable).toBe(false)
    expect(cmpData.incomparability_reasons).toContain('MISSING_CASE_RECORDS')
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
      'console', 'ai',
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

  it('consumes real @aisaaskit/agent/eval runAgentEval() output in agent eval run --push without --baseline, preserving suite_name, suite_version, full canary assertion evidence, and omitting baseline_ref', async () => {
    const dir = makeTempDir('aisaas-eval-sdk-real-')
    const scopeDir = join(dir, 'node_modules', '@aisaaskit')
    mkdirSync(scopeDir, { recursive: true })
    symlinkSync(resolve(REPO_ROOT, 'packages', 'core'), join(scopeDir, 'core'), 'dir')
    symlinkSync(resolve(REPO_ROOT, 'packages', 'kit'), join(scopeDir, 'kit'), 'dir')
    symlinkSync(resolve(REPO_ROOT, 'packages', 'agent'), join(scopeDir, 'agent'), 'dir')

    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, 'tests', 'agent.eval.mjs'),
      `import { writeFileSync } from 'node:fs'
import { AiRouter } from '@aisaaskit/kit/ai'
import { createAgentLoop, defineAgentTool } from '@aisaaskit/agent'
import {
  defineAgentEvalSuite,
  expectFinalText,
  expectToolsCalled,
  expectWorkspaceFile,
  runAgentEval,
} from '@aisaaskit/agent/eval'
import { createWorkspaceFsTools } from '@aisaaskit/agent/workspace-fs'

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
      'console', 'ai',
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

describe('B04 reproducible eval comparison, anti-shrinkage, and offline runner enforcement', () => {
  // Exact fixture from evidence.json -> agent_eval.fixture
  const evidenceBefore = {
    suite: 'demo',
    totals: { total: 2, passed: 1, failed: 1 },
    cases: [
      { id: 'pass', passed: true },
      { id: 'fail', passed: false },
    ],
    canary: { total: 1, killed: 1, survived: 0, valid: true },
  }
  const evidenceAfter = {
    suite: 'demo',
    totals: { total: 1, passed: 1, failed: 0 },
    cases: [{ id: 'pass', passed: true }],
    canary: { total: 1, killed: 1, survived: 0, valid: true },
  }
  const evidenceWorse = {
    suite: 'demo',
    totals: { total: 2, passed: 0, failed: 2 },
    cases: [
      { id: 'pass', passed: false },
      { id: 'fail', passed: false },
    ],
    canary: { total: 1, killed: 1, survived: 0, valid: true },
  }
  const evidenceFixed = {
    suite: 'demo',
    totals: { total: 2, passed: 2, failed: 0 },
    cases: [
      { id: 'pass', passed: true },
      { id: 'fail', passed: true },
    ],
    canary: { total: 1, killed: 1, survived: 0, valid: true },
  }

  it('forbids improved/auto-promotion when removing the sole failing case (before->after), exits 7 on real regression (before->worse), and marks improved only on matched-coverage fix', async () => {
    const dir = makeTempDir('aisaas-b04-evidence-fixture-')
    const beforePath = join(dir, 'before.json')
    const afterPath = join(dir, 'after.json')
    const worsePath = join(dir, 'worse.json')
    const fixedPath = join(dir, 'fixed.json')
    writeFileSync(beforePath, JSON.stringify(evidenceBefore), 'utf8')
    writeFileSync(afterPath, JSON.stringify(evidenceAfter), 'utf8')
    writeFileSync(worsePath, JSON.stringify(evidenceWorse), 'utf8')
    writeFileSync(fixedPath, JSON.stringify(evidenceFixed), 'utf8')

    // 1. before -> after: deleting the failing case MUST list removed_cases and NEVER return improved/promotable
    const shrinkRes = await runCli([
      'console', 'ai',
      'eval',
      'compare',
      beforePath,
      afterPath,
      '--dir',
      dir,
      '--json',
    ])
    expect(shrinkRes.exitCode).toBe(EXIT_CODES.OK)
    const shrinkEnv = CliEnvelopeSchema.parse(JSON.parse(shrinkRes.stdout))
    expect(shrinkEnv.verdict).toBe('inconclusive')
    const shrinkData = shrinkEnv.data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      removed_cases: string[]
      added_cases: string[]
      skipped_cases: string[]
      duplicate_cases: string[]
      incomparability_reasons: string[]
      limitations: string[]
      common_cases: { count: number; ids: string[]; pass_rate_delta: number }
      deltas: { pass_rate_delta: number }
    }
    expect(shrinkData.verdict).toBe('inconclusive')
    expect(shrinkData.verdict).not.toBe('improved')
    expect(shrinkData.comparable).toBe(false)
    expect(shrinkData.promotable).toBe(false)
    expect(shrinkData.removed_cases).toEqual(['fail'])
    expect(shrinkData.added_cases).toEqual([])
    expect(shrinkData.skipped_cases).toEqual([])
    expect(shrinkData.duplicate_cases).toEqual([])
    expect(shrinkData.incomparability_reasons).toContain('REMOVED_CASES')
    expect(shrinkData.common_cases.ids).toEqual(['pass'])
    expect(shrinkData.common_cases.count).toBe(1)
    expect(shrinkData.common_cases.pass_rate_delta).toBe(0)
    expect(shrinkData.deltas.pass_rate_delta).toBe(0)
    expect(shrinkData.limitations.length).toBeGreaterThan(0)

    // 2. before -> worse: real new failure still exits 7 (GATE_FAILED / AGENT_EVAL_REGRESSED)
    const worseRes = await runCli([
      'console', 'ai',
      'eval',
      'compare',
      beforePath,
      worsePath,
      '--dir',
      dir,
      '--json',
    ])
    expect(worseRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const worseEnv = CliEnvelopeSchema.parse(JSON.parse(worseRes.stdout))
    expect(worseEnv.ok).toBe(false)
    expect(worseEnv.error?.code).toBe('AGENT_EVAL_REGRESSED')
    const worseData = worseEnv.data as {
      verdict: string
      promotable: boolean
      newly_failing: string[]
      removed_cases: string[]
    }
    expect(worseData.verdict).toBe('regressed')
    expect(worseData.promotable).toBe(false)
    expect(worseData.newly_failing).toEqual(['pass'])
    expect(worseData.removed_cases).toEqual([])

    // 3. before -> fixed: same coverage with failing case fixed IS improved & promotable
    const fixedRes = await runCli([
      'console', 'ai',
      'eval',
      'compare',
      beforePath,
      fixedPath,
      '--dir',
      dir,
      '--json',
    ])
    expect(fixedRes.exitCode).toBe(EXIT_CODES.OK)
    const fixedEnv = CliEnvelopeSchema.parse(JSON.parse(fixedRes.stdout))
    expect(fixedEnv.verdict).toBe('passed')
    const fixedData = fixedEnv.data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      newly_passing: string[]
      removed_cases: string[]
      common_cases: { count: number; pass_rate_delta: number }
    }
    expect(fixedData.verdict).toBe('improved')
    expect(fixedData.comparable).toBe(true)
    expect(fixedData.promotable).toBe(true)
    expect(fixedData.newly_passing).toEqual(['fail'])
    expect(fixedData.removed_cases).toEqual([])
    expect(fixedData.common_cases.count).toBe(2)
    expect(fixedData.common_cases.pass_rate_delta).toBe(0.5)
  })

  it('rejects empty suites, duplicate case IDs, all-skipped suites, canary survival/shrinkage, and cross-scoring-version comparisons from promotion', async () => {
    const dir = makeTempDir('aisaas-b04-edge-cases-')
    const writeSnap = (name: string, obj: Record<string, unknown>) => {
      const p = join(dir, `${name}.json`)
      writeFileSync(p, JSON.stringify(obj), 'utf8')
      return p
    }

    const baseV1 = writeSnap('base-v1', {
      ...evidenceBefore,
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
    })
    const emptyCand = writeSnap('empty', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      totals: { total: 0, passed: 0, failed: 0, skipped: 0 },
      cases: [],
      canary: { total: 1, killed: 1, survived: 0, valid: true },
    })
    const dupCand = writeSnap('dup', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0 },
      cases: [
        { id: 'pass', passed: true },
        { id: 'pass', passed: true },
        { id: 'fail', passed: true },
      ],
      canary: { total: 1, killed: 1, survived: 0, valid: true },
    })
    const allSkippedCand = writeSnap('all-skipped', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      totals: { total: 2, passed: 0, failed: 0, skipped: 2 },
      cases: [
        { id: 'pass', passed: false, skipped: true },
        { id: 'fail', passed: false, skipped: true },
      ],
      canary: { total: 1, killed: 1, survived: 0, valid: true },
    })
    const survivedCanaryCand = writeSnap('canary-survived', {
      ...evidenceFixed,
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      canary: { total: 1, killed: 0, survived: 1, valid: false },
    })
    const baselineBadCanary = writeSnap('base-canary-survived', {
      ...evidenceBefore,
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      canary: { total: 1, killed: 0, survived: 1, valid: false },
    })
    const scoringV2Cand = writeSnap('scoring-v2', {
      ...evidenceFixed,
      suite_version: '1.0.0',
      scoring_version: 'rubric-v2',
    })
    const otherSuiteCand = writeSnap('other-suite', {
      ...evidenceFixed,
      suite: 'different-suite',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
    })

    // 1. Empty suite
    const emptyRes = await runCli(['console', 'ai', 'eval', 'compare', baseV1, emptyCand, '--dir', dir, '--json'])
    expect(emptyRes.exitCode).toBe(EXIT_CODES.OK)
    const emptyData = JSON.parse(emptyRes.stdout).data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      incomparability_reasons: string[]
    }
    expect(emptyData.verdict).toBe('inconclusive')
    expect(emptyData.comparable).toBe(false)
    expect(emptyData.promotable).toBe(false)
    expect(emptyData.incomparability_reasons).toContain('EMPTY_SUITE')

    // 2. Duplicate case IDs
    const dupRes = await runCli(['console', 'ai', 'eval', 'compare', baseV1, dupCand, '--dir', dir, '--json'])
    expect(dupRes.exitCode).toBe(EXIT_CODES.OK)
    const dupData = JSON.parse(dupRes.stdout).data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      duplicate_cases: string[]
      incomparability_reasons: string[]
    }
    expect(dupData.verdict).toBe('inconclusive')
    expect(dupData.comparable).toBe(false)
    expect(dupData.promotable).toBe(false)
    expect(dupData.duplicate_cases).toEqual(['pass'])
    expect(dupData.incomparability_reasons).toContain('DUPLICATE_CASE_IDS')

    // 3. All skipped
    const skipRes = await runCli(['console', 'ai', 'eval', 'compare', baseV1, allSkippedCand, '--dir', dir, '--json'])
    expect(skipRes.exitCode).toBe(EXIT_CODES.OK)
    const skipData = JSON.parse(skipRes.stdout).data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      skipped_cases: string[]
      incomparability_reasons: string[]
    }
    expect(skipData.verdict).toBe('inconclusive')
    expect(skipData.comparable).toBe(false)
    expect(skipData.promotable).toBe(false)
    expect(skipData.skipped_cases).toEqual(['fail', 'pass'])
    expect(skipData.incomparability_reasons).toContain('ALL_CASES_SKIPPED')

    // 4. Candidate canary survived -> regressed (exit 7)
    const canaryRes = await runCli(['console', 'ai', 'eval', 'compare', baseV1, survivedCanaryCand, '--dir', dir, '--json'])
    expect(canaryRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const canaryData = JSON.parse(canaryRes.stdout).data as { verdict: string; promotable: boolean }
    expect(canaryData.verdict).toBe('regressed')
    expect(canaryData.promotable).toBe(false)

    // 5. Baseline canary survived -> inconclusive
    const fixedV1 = writeSnap('fixed-v1', {
      ...evidenceFixed,
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
    })
    const baseCanaryRes = await runCli(['console', 'ai', 'eval', 'compare', baselineBadCanary, fixedV1, '--dir', dir, '--json'])
    expect(baseCanaryRes.exitCode).toBe(EXIT_CODES.OK)
    const baseCanaryData = JSON.parse(baseCanaryRes.stdout).data as {
      verdict: string
      promotable: boolean
      incomparability_reasons: string[]
    }
    expect(baseCanaryData.verdict).toBe('inconclusive')
    expect(baseCanaryData.promotable).toBe(false)
    expect(baseCanaryData.incomparability_reasons).toContain('BASELINE_INVALID_JUDGE')

    // 6. Cross scoring_version -> inconclusive
    const scoreVerRes = await runCli(['console', 'ai', 'eval', 'compare', baseV1, scoringV2Cand, '--dir', dir, '--json'])
    expect(scoreVerRes.exitCode).toBe(EXIT_CODES.OK)
    const scoreVerData = JSON.parse(scoreVerRes.stdout).data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      incomparability_reasons: string[]
    }
    expect(scoreVerData.verdict).toBe('inconclusive')
    expect(scoreVerData.comparable).toBe(false)
    expect(scoreVerData.promotable).toBe(false)
    expect(scoreVerData.incomparability_reasons).toContain('SCORING_VERSION_MISMATCH')

    // 7. Cross suite -> inconclusive
    const suiteRes = await runCli(['console', 'ai', 'eval', 'compare', baseV1, otherSuiteCand, '--dir', dir, '--json'])
    expect(suiteRes.exitCode).toBe(EXIT_CODES.OK)
    const suiteData = JSON.parse(suiteRes.stdout).data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      incomparability_reasons: string[]
    }
    expect(suiteData.verdict).toBe('inconclusive')
    expect(suiteData.comparable).toBe(false)
    expect(suiteData.promotable).toBe(false)
    expect(suiteData.incomparability_reasons).toContain('SUITE_MISMATCH')

    // 8. ai eval run --baseline surfaces inconclusive when candidate drops baseline failing case
    writeEvalFixtureMjs(dir, 'tests/agent.eval.mjs', evidenceAfter, false)
    const runWithBase = await runCli([
      'console', 'ai',
      'eval',
      'run',
      '--dir',
      dir,
      '--baseline',
      writeSnap('before-raw', evidenceBefore),
      '--json',
    ])
    expect(runWithBase.exitCode).toBe(EXIT_CODES.OK)
    const runWithBaseEnv = CliEnvelopeSchema.parse(JSON.parse(runWithBase.stdout))
    expect(runWithBaseEnv.verdict).toBe('inconclusive')
    const runWithBaseData = runWithBaseEnv.data as {
      comparison: { verdict: string; promotable: boolean; removed_cases: string[] }
    }
    expect(runWithBaseData.comparison.verdict).toBe('inconclusive')
    expect(runWithBaseData.comparison.promotable).toBe(false)
    expect(runWithBaseData.comparison.removed_cases).toEqual(['fail'])
  })

  it('resolveEvalRunnerCommand never falls back to implicit network npx and throws actionable EVAL_RUNNER_MISSING when no local runner exists', () => {
    // Prefer local_tsx -> cwd_tsx -> local node strip-types -> explicit error (never npx)
    const localTsx = resolveEvalRunnerCommand({
      suitePath: '/proj/tests/agent.eval.ts',
      projectDir: '/proj',
      cwd: '/work',
      tmpOutPath: '/tmp/out.json',
      existsFn: (p) => p.startsWith('/proj/node_modules/.bin/tsx'),
    })
    expect(localTsx.runner).toBe('local_tsx')
    expect(localTsx.cmd).not.toBe('npx')

    const cwdTsx = resolveEvalRunnerCommand({
      suitePath: '/proj/tests/agent.eval.ts',
      projectDir: '/proj',
      cwd: '/work',
      tmpOutPath: '/tmp/out.json',
      existsFn: (p) => p.startsWith('/work/node_modules/.bin/tsx'),
    })
    expect(cwdTsx.runner).toBe('cwd_tsx')
    expect(cwdTsx.cmd).not.toBe('npx')

    const nodeTs = resolveEvalRunnerCommand({
      suitePath: '/proj/tests/agent.eval.ts',
      projectDir: '/proj',
      cwd: '/work',
      tmpOutPath: '/tmp/out.json',
      existsFn: () => false,
      nodeSupportsTypeStripping: true,
    })
    expect(nodeTs.runner).toBe('node_ts')
    expect(nodeTs.cmd).toBe(process.execPath)
    expect(nodeTs.cmd).not.toBe('npx')

    let thrown: unknown
    try {
      resolveEvalRunnerCommand({
        suitePath: '/proj/tests/agent.eval.ts',
        projectDir: '/proj',
        cwd: '/work',
        tmpOutPath: '/tmp/out.json',
        existsFn: () => false,
        nodeSupportsTypeStripping: false,
      })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as { code?: string }).code).toBe('EVAL_RUNNER_MISSING')
    expect((thrown as { hint?: string }).hint).toContain('tsx')
    expect((thrown as { reason?: string }).reason).toContain('npx')
  })

  it('project add agent pins local tsx devDependency, reuses server/agent.ts runtime factory & guardrails, and passes offline eval with tool trajectory + approval-pause side-effect assertions', async () => {
    const appDir = await initSampleApp('B04 Eval App')
    const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    // Pinned local tsx devDependency (exact version, no range drift)
    const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>
    }
    expect(pkg.devDependencies?.tsx).toMatch(/^\d+\.\d+\.\d+$/)

    // Second run is idempotent for package.json
    const addAgain = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(addAgain.exitCode).toBe(EXIT_CODES.OK)
    const addAgainData = JSON.parse(addAgain.stdout).data as { files_written: string[] }
    expect(addAgainData.files_written).not.toContain('package.json')

    // Scaffolded eval reuses server/agent.ts runtime factory + AGENT_GUARDRAILS and asserts approval pause leaves no premature write
    const evalSrc = readFileSync(join(appDir, 'tests', 'agent.eval.ts'), 'utf8')
    expect(evalSrc).toContain('createAgentRuntime')
    expect(evalSrc).toContain('AGENT_GUARDRAILS')
    expect(evalSrc).toContain("expectWorkspaceFile('/workspace/applied.flag', { exists: false })")
    expect(evalSrc).toContain('inOrder: true')

    // Link workspace @aisaaskit/core, @aisaaskit/kit & @aisaaskit/agent and run offline via `ai eval run`
    const scopeDir = join(appDir, 'node_modules', '@aisaaskit')
    mkdirSync(scopeDir, { recursive: true })
    symlinkSync(resolve(REPO_ROOT, 'packages', 'core'), join(scopeDir, 'core'), 'dir')
    symlinkSync(resolve(REPO_ROOT, 'packages', 'kit'), join(scopeDir, 'kit'), 'dir')
    symlinkSync(resolve(REPO_ROOT, 'packages', 'agent'), join(scopeDir, 'agent'), 'dir')

    const evalRun = await runCli(['console', 'ai', 'eval', 'run', '--dir', appDir, '--json'])
    expect(evalRun.exitCode, `stdout:\n${evalRun.stdout}\nstderr:\n${evalRun.stderr}`).toBe(EXIT_CODES.OK)
    const evalEnv = CliEnvelopeSchema.parse(JSON.parse(evalRun.stdout))
    expect(evalEnv.verdict).toBe('passed')
    const evalData = evalEnv.data as {
      report: {
        totals: { total: number; passed: number; failed: number }
        canary: { total: number; killed: number; survived: number; valid: boolean }
      }
    }
    expect(evalData.report.totals).toMatchObject({ total: 2, passed: 2, failed: 0 })
    expect(evalData.report.canary).toMatchObject({ total: 1, killed: 1, survived: 0, valid: true })
  }, 60_000)

  it('P0-12: blocks summary-only swap/improvement, requires candidate.verdict===passed for promotable & outer verdict, blocks inconclusive operands, recomputes forged totals/canary, catches newly_skipped/canary shrinkage/100-filler dilution, and reports remote_applied on ai eval run', async () => {
    const dir = makeTempDir('aisaas-p012-eval-bypass-')
    const writeSnap = (name: string, obj: Record<string, unknown>) => {
      const p = join(dir, `${name}.json`)
      writeFileSync(p, JSON.stringify(obj), 'utf8')
      return p
    }

    const base0of2 = writeSnap('base-0-of-2', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'failed',
      totals: { total: 2, passed: 0, failed: 2, skipped: 0 },
      cases: [
        { id: 'pass', passed: false },
        { id: 'fail', passed: false },
      ],
      canary: { total: 2, killed: 2, survived: 0, valid: true },
    })
    const cand1of2 = writeSnap('cand-1-of-2', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0 },
      cases: [
        { id: 'pass', passed: true },
        { id: 'fail', passed: false },
      ],
      canary: { total: 2, killed: 2, survived: 0, valid: true },
    })

    // 1. Baseline 0/2 -> Candidate 1/2 (still failing): promotable MUST be false and outer verdict MUST NOT be 'passed'
    const partialRes = await runCli(['console', 'ai', 'eval', 'compare', base0of2, cand1of2, '--dir', dir, '--json'])
    expect(partialRes.exitCode).toBe(EXIT_CODES.OK)
    const partialEnv = CliEnvelopeSchema.parse(JSON.parse(partialRes.stdout))
    expect(partialEnv.verdict).not.toBe('passed')
    const partialData = partialEnv.data as { verdict: string; promotable: boolean; candidate_verdict: string }
    expect(partialData.verdict).toBe('improved')
    expect(partialData.candidate_verdict).toBe('failed')
    expect(partialData.promotable).toBe(false)

    // 2. Summary-only baseline (cases: []) vs swapped passing cases -> MISSING_CASE_RECORDS + inconclusive + promotable:false
    const summaryBase = writeSnap('summary-base', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
      cases: [],
      canary: { total: 1, killed: 1, survived: 0, valid: true },
    })
    const swappedCand = writeSnap('swapped-cand', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [
        { id: 'trivial-1', passed: true },
        { id: 'trivial-2', passed: true },
      ],
      canary: { total: 1, killed: 1, survived: 0, valid: true },
    })
    const summarySwapRes = await runCli(['console', 'ai', 'eval', 'compare', summaryBase, swappedCand, '--dir', dir, '--json'])
    expect(summarySwapRes.exitCode).toBe(EXIT_CODES.OK)
    const summarySwapEnv = CliEnvelopeSchema.parse(JSON.parse(summarySwapRes.stdout))
    expect(summarySwapEnv.verdict).toBe('inconclusive')
    const summarySwapData = summarySwapEnv.data as {
      verdict: string
      comparable: boolean
      promotable: boolean
      incomparability_reasons: string[]
    }
    expect(summarySwapData.verdict).toBe('inconclusive')
    expect(summarySwapData.comparable).toBe(false)
    expect(summarySwapData.promotable).toBe(false)
    expect(summarySwapData.incomparability_reasons).toContain('MISSING_CASE_RECORDS')

    // Summary-only baseline STILL detects explicit regression (2/2 -> 1/2)
    const summaryGoodBase = writeSnap('summary-good-base', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [],
      canary: { total: 2, killed: 2, survived: 0, valid: true },
    })
    const summaryRegRes = await runCli(['console', 'ai', 'eval', 'compare', summaryGoodBase, cand1of2, '--dir', dir, '--json'])
    expect(summaryRegRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const summaryRegData = JSON.parse(summaryRegRes.stdout).data as {
      verdict: string
      promotable: boolean
      incomparability_reasons: string[]
    }
    expect(summaryRegData.verdict).toBe('regressed')
    expect(summaryRegData.promotable).toBe(false)
    expect(summaryRegData.incomparability_reasons).toContain('MISSING_CASE_RECORDS')

    // 3. Baseline or candidate verdict === 'inconclusive' (even with non-zero cases) -> inconclusive
    const inconclusiveBase = writeSnap('inconclusive-base', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'inconclusive',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0 },
      cases: [
        { id: 'pass', passed: true },
        { id: 'fail', passed: true },
      ],
      canary: { total: 2, killed: 2, survived: 0, valid: true },
    })
    const cand2of2 = writeSnap('cand-2-of-2', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0 },
      cases: [
        { id: 'pass', passed: true },
        { id: 'fail', passed: true },
      ],
      canary: { total: 2, killed: 2, survived: 0, valid: true },
    })
    const incCmp = await runCli(['console', 'ai', 'eval', 'compare', inconclusiveBase, cand2of2, '--dir', dir, '--json'])
    expect(incCmp.exitCode).toBe(EXIT_CODES.OK)
    const incEnv = CliEnvelopeSchema.parse(JSON.parse(incCmp.stdout))
    expect(incEnv.verdict).toBe('inconclusive')
    expect((incEnv.data as { verdict: string; promotable: boolean })).toMatchObject({
      verdict: 'inconclusive',
      promotable: false,
    })

    // 4. Forged totals.failed: 0 / verdict: 'passed' with failing case in cases[] -> recomputed to failed
    const forgedTotalsFile = writeEvalFixtureMjs(dir, 'tests/forged-totals.eval.mjs', {
      schema_version: 1,
      suite: 'demo',
      verdict: 'passed',
      status: 'completed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      canary: { total: 1, killed: 1, survived: 0, valid: true, cases: [{ id: 'k1', killed: true }] },
      cases: [
        { id: 'pass', passed: true },
        { id: 'fail', passed: false },
      ],
    }, false)
    const forgedTotalsRun = await runCli(['console', 'ai', 'eval', 'run', '--dir', dir, '--suite', forgedTotalsFile, '--json'])
    expect(forgedTotalsRun.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const forgedTotalsData = JSON.parse(forgedTotalsRun.stdout).data as {
      verdict: string
      remote_applied: boolean
      report: { verdict: string; totals: { passed: number; failed: number; pass_rate: number } }
    }
    expect(forgedTotalsData.verdict).toBe('failed')
    expect(forgedTotalsData.remote_applied).toBe(false)
    expect(forgedTotalsData.report.totals).toMatchObject({ passed: 1, failed: 1, pass_rate: 0.5 })

    // 5. Forged canary.survived: 0 (when killed < total OR canary.cases[].killed === false) -> invalid_judge (exit 7)
    const forgedCanaryMathFile = writeEvalFixtureMjs(dir, 'tests/forged-canary-math.eval.mjs', {
      schema_version: 1,
      suite: 'demo',
      verdict: 'passed',
      totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
      canary: { total: 2, killed: 1, survived: 0, valid: true, cases: [] },
      cases: [{ id: 'pass', passed: true }],
    }, false)
    const forgedCanaryMathRun = await runCli(['console', 'ai', 'eval', 'run', '--dir', dir, '--suite', forgedCanaryMathFile, '--json'])
    expect(forgedCanaryMathRun.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(forgedCanaryMathRun.stdout).error?.code).toBe('AGENT_EVAL_INVALID_JUDGE')
    expect(JSON.parse(forgedCanaryMathRun.stdout).data.report.canary.survived).toBe(1)

    const forgedCanaryCaseFile = writeEvalFixtureMjs(dir, 'tests/forged-canary-case.eval.mjs', {
      schema_version: 1,
      suite: 'demo',
      verdict: 'passed',
      totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
      canary: { total: 1, killed: 1, survived: 0, valid: true, cases: [{ id: 'k1', killed: false }] },
      cases: [{ id: 'pass', passed: true }],
    }, false)
    const forgedCanaryCaseRun = await runCli(['console', 'ai', 'eval', 'run', '--dir', dir, '--suite', forgedCanaryCaseFile, '--json'])
    expect(forgedCanaryCaseRun.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(forgedCanaryCaseRun.stdout).error?.code).toBe('AGENT_EVAL_INVALID_JUDGE')
    expect(JSON.parse(forgedCanaryCaseRun.stdout).data.report.canary.survived).toBe(1)

    // 6. newly_skipped failing case -> inconclusive
    const newlySkippedSnap = writeSnap('newly-skipped', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'passed',
      totals: { total: 1, passed: 1, failed: 0, skipped: 1 },
      cases: [
        { id: 'pass', passed: true },
        { id: 'fail', passed: false, skipped: true },
      ],
      canary: { total: 2, killed: 2, survived: 0, valid: true },
    })
    const newlySkippedRes = await runCli(['console', 'ai', 'eval', 'compare', cand1of2, newlySkippedSnap, '--dir', dir, '--json'])
    expect(newlySkippedRes.exitCode).toBe(EXIT_CODES.OK)
    const newlySkippedData = JSON.parse(newlySkippedRes.stdout).data as {
      verdict: string
      promotable: boolean
      newly_skipped: string[]
      incomparability_reasons: string[]
    }
    expect(newlySkippedData.verdict).toBe('inconclusive')
    expect(newlySkippedData.promotable).toBe(false)
    expect(newlySkippedData.newly_skipped).toEqual(['fail'])
    expect(newlySkippedData.incomparability_reasons).toContain('NEWLY_SKIPPED_CASES')

    // 7. Canary shrinkage (2 -> 1) -> inconclusive + CANARY_COVERAGE_REDUCED
    const shrunkCanarySnap = writeSnap('shrunk-canary', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0 },
      cases: [
        { id: 'pass', passed: true },
        { id: 'fail', passed: true },
      ],
      canary: { total: 1, killed: 1, survived: 0, valid: true },
    })
    const shrunkCanaryRes = await runCli(['console', 'ai', 'eval', 'compare', cand1of2, shrunkCanarySnap, '--dir', dir, '--json'])
    expect(shrunkCanaryRes.exitCode).toBe(EXIT_CODES.OK)
    const shrunkCanaryData = JSON.parse(shrunkCanaryRes.stdout).data as {
      verdict: string
      promotable: boolean
      incomparability_reasons: string[]
    }
    expect(shrunkCanaryData.verdict).toBe('inconclusive')
    expect(shrunkCanaryData.promotable).toBe(false)
    expect(shrunkCanaryData.incomparability_reasons).toContain('CANARY_COVERAGE_REDUCED')

    // 8. 100 trivial filler cases added while failing case still fails -> NOT improved, NOT promotable, outer verdict != passed
    const dilutedSnap = writeSnap('diluted-100', {
      suite: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'rubric-v1',
      verdict: 'failed',
      totals: { total: 102, passed: 101, failed: 1, skipped: 0, pass_rate: 0.9902 },
      cases: [
        { id: 'pass', passed: true },
        { id: 'fail', passed: false },
        ...Array.from({ length: 100 }, (_, i) => ({ id: `water-${i + 1}`, passed: true })),
      ],
      canary: { total: 2, killed: 2, survived: 0, valid: true },
    })
    const dilutedRes = await runCli(['console', 'ai', 'eval', 'compare', cand1of2, dilutedSnap, '--dir', dir, '--json'])
    expect(dilutedRes.exitCode).toBe(EXIT_CODES.OK)
    const dilutedEnv = CliEnvelopeSchema.parse(JSON.parse(dilutedRes.stdout))
    expect(dilutedEnv.verdict).not.toBe('passed')
    const dilutedData = dilutedEnv.data as {
      verdict: string
      promotable: boolean
      added_cases: string[]
      common_cases: { pass_rate_delta: number }
    }
    expect(dilutedData.verdict).toBe('unchanged')
    expect(dilutedData.promotable).toBe(false)
    expect(dilutedData.added_cases).toHaveLength(100)
    expect(dilutedData.common_cases.pass_rate_delta).toBe(0)

    // 9. ai eval run reports remote_applied: false locally and remote_applied: true when --push succeeds
    const passingSuite = writeEvalFixtureMjs(dir, 'tests/passing-remote-applied.eval.mjs', makeReport(), false)
    const localRun = await runCli(['console', 'ai', 'eval', 'run', '--dir', dir, '--suite', passingSuite, '--json'])
    expect(localRun.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(localRun.stdout).data).toMatchObject({ pushed: false, remote_applied: false })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })),
    )
    const pushedRun = await runCli([
      'console', 'ai',
      'eval',
      'run',
      '--dir',
      dir,
      '--suite',
      passingSuite,
      '--push',
      '--url',
      'https://cp.example.test',
      '--token',
      'tok-push',
      '--json',
    ])
    expect(pushedRun.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(pushedRun.stdout).data).toMatchObject({ pushed: true, remote_applied: true })
  })

  it('B04 P1: resolveEvalRunnerCommand prefers tsx JS entrypoint via process.execPath (Windows-safe), walks monorepo ancestors, and ignores unrelated process.cwd()', () => {
    // 1. Local tsx JS entrypoint preferred over .bin/tsx (even on Windows, never spawns tsx.cmd)
    const winLocal = resolveEvalRunnerCommand({
      suitePath: '/repo/apps/web/tests/agent.eval.ts',
      projectDir: '/repo/apps/web',
      tmpOutPath: '/tmp/out.json',
      platform: 'win32',
      existsFn: (p) =>
        p.endsWith('/repo/apps/web/node_modules/tsx/dist/cli.mjs') ||
        p.endsWith('/repo/apps/web/node_modules/.bin/tsx.cmd'),
    })
    expect(winLocal.runner).toBe('local_tsx')
    expect(winLocal.cmd).toBe(process.execPath)
    expect(winLocal.args[0]).toContain('tsx/dist/cli.mjs')
    expect(winLocal.cmd).not.toContain('tsx.cmd')

    // 2. Monorepo hoisted node_modules walked upward from projectDir
    const hoisted = resolveEvalRunnerCommand({
      suitePath: '/repo/apps/web/tests/agent.eval.ts',
      projectDir: '/repo/apps/web',
      tmpOutPath: '/tmp/out.json',
      platform: 'win32',
      existsFn: (p) => p === resolve('/repo', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    })
    expect(hoisted.runner).toBe('hoisted_tsx')
    expect(hoisted.cmd).toBe(process.execPath)
    expect(hoisted.args[0]).toBe(resolve('/repo', 'node_modules', 'tsx', 'dist', 'cli.mjs'))

    // 3. On Windows, if ONLY .bin/tsx.cmd exists without JS entrypoint, NEVER spawn tsx.cmd (falls back to node_ts)
    const winCmdOnly = resolveEvalRunnerCommand({
      suitePath: '/repo/apps/web/tests/agent.eval.ts',
      projectDir: '/repo/apps/web',
      tmpOutPath: '/tmp/out.json',
      platform: 'win32',
      nodeSupportsTypeStripping: true,
      existsFn: (p) => p.endsWith('tsx.cmd'),
    })
    expect(winCmdOnly.runner).toBe('node_ts')
    expect(winCmdOnly.cmd).toBe(process.execPath)

    // 4. Does NOT pick up unrelated process.cwd() node_modules when cwd is not passed
    const cwdTsxJs = resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs')
    const cwdTsxBin = resolve(process.cwd(), 'node_modules', '.bin', 'tsx')
    const isolated = resolveEvalRunnerCommand({
      suitePath: '/isolated-proj/tests/agent.eval.ts',
      projectDir: '/isolated-proj',
      tmpOutPath: '/tmp/out.json',
      nodeSupportsTypeStripping: true,
      existsFn: (p) => p === cwdTsxJs || p === cwdTsxBin,
    })
    expect(isolated.runner).toBe('node_ts')
    expect(isolated.cmd).toBe(process.execPath)
  })
})
