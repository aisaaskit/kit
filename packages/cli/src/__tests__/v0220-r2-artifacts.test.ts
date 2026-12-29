import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES, type LoopLogEntry } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  inferArtifactContentType,
  uploadArtifactToDashboard,
  uploadLocalFileArtifact,
} from '../services/ops/artifacts.js'
import {
  selectPriorityWalkthroughScreenshots,
  type PlaywrightWalkthroughResult,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR
const originalControlUrl = process.env.AISAAS_CONTROL_URL
const originalApiToken = process.env.AISAAS_API_TOKEN
const originalNoTelemetry = process.env.AISAAS_NO_TELEMETRY

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-v0220-home-')
  delete process.env.AISAAS_CONTROL_URL
  delete process.env.AISAAS_API_TOKEN
  delete process.env.AISAAS_NO_TELEMETRY
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  if (originalControlUrl === undefined) delete process.env.AISAAS_CONTROL_URL
  else process.env.AISAAS_CONTROL_URL = originalControlUrl
  if (originalApiToken === undefined) delete process.env.AISAAS_API_TOKEN
  else process.env.AISAAS_API_TOKEN = originalApiToken
  if (originalNoTelemetry === undefined) delete process.env.AISAAS_NO_TELEMETRY
  else process.env.AISAAS_NO_TELEMETRY = originalNoTelemetry
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

// Minimal valid 1x1 PNG header bytes
const SAMPLE_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

describe('v0.2.20 Dashboard R2 artifact upload service', () => {
  it('uploads utf8 text and base64 binary PNG payloads to /v1/control/artifacts/upload and returns r2:// refs', async () => {
    const requests: Array<{
      url: string
      method: string
      auth: string | null
      body: Record<string, unknown>
    }> = []

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const headers = new Headers(init?.headers)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      requests.push({
        url: String(input),
        method: init?.method ?? 'GET',
        auth: headers.get('authorization'),
        body,
      })
      const key = `${body.project_id}/${body.env}/${body.kind}/${body.filename}`
      return new Response(
        JSON.stringify({
          ok: true,
          ref: `r2://${key}`,
          key,
          url: `/v1/control/artifacts/${key}`,
          size: 128,
          content_type: body.content_type,
          sha256: 'deadbeef1234',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    })

    // 1. UTF-8 text JSON upload
    const textRes = await uploadArtifactToDashboard({
      dashboardUrl: 'https://console.aisaaskit.app/',
      token: 'tok-r2-test',
      projectId: 'demo-app',
      env: 'sandbox',
      kind: 'eval_trace',
      filename: 'eval-agent-12345678.json',
      contentType: 'application/json',
      content: JSON.stringify({ verdict: 'passed', total: 3 }),
      logId: 'log-abc123',
      fetchImpl: mockFetch,
    })

    expect(textRes.ok).toBe(true)
    if (textRes.ok) {
      expect(textRes.ref).toBe('r2://demo-app/sandbox/eval_trace/eval-agent-12345678.json')
      expect(textRes.key).toBe('demo-app/sandbox/eval_trace/eval-agent-12345678.json')
      expect(textRes.url).toBe('/v1/control/artifacts/demo-app/sandbox/eval_trace/eval-agent-12345678.json')
      expect(textRes.sha256).toBe('deadbeef1234')
    }
    expect(requests[0]!.url).toBe('https://console.aisaaskit.app/v1/control/artifacts/upload')
    expect(requests[0]!.method).toBe('POST')
    expect(requests[0]!.auth).toBe('Bearer tok-r2-test')
    expect(requests[0]!.body).toMatchObject({
      project_id: 'demo-app',
      env: 'sandbox',
      kind: 'eval_trace',
      filename: 'eval-agent-12345678.json',
      content_type: 'application/json',
      encoding: 'utf8',
      log_id: 'log-abc123',
    })

    // 2. Binary PNG upload (Buffer -> base64)
    const pngRes = await uploadArtifactToDashboard({
      dashboardUrl: 'https://console.aisaaskit.app',
      token: 'tok-r2-test',
      projectId: 'demo-app',
      env: 'sandbox',
      kind: 'walkthrough_screenshot',
      filename: 'desktop-root.png',
      contentType: 'image/png',
      content: SAMPLE_PNG_BYTES,
      fetchImpl: mockFetch,
    })

    expect(pngRes.ok).toBe(true)
    if (pngRes.ok) {
      expect(pngRes.ref).toBe('r2://demo-app/sandbox/walkthrough_screenshot/desktop-root.png')
    }
    expect(requests[1]!.body).toMatchObject({
      project_id: 'demo-app',
      env: 'sandbox',
      kind: 'walkthrough_screenshot',
      filename: 'desktop-root.png',
      content_type: 'image/png',
      encoding: 'base64',
      content: SAMPLE_PNG_BYTES.toString('base64'),
    })
  })

  it('uploadLocalFileArtifact infers content types, encodes binary/text properly, and caps file size', async () => {
    const dir = makeTempDir('aisaas-local-artifacts-')
    const pngPath = join(dir, 'home.png')
    const logPath = join(dir, 'trace.log')
    const bigPath = join(dir, 'big.bin')
    writeFileSync(pngPath, SAMPLE_PNG_BYTES)
    writeFileSync(logPath, 'line 1\nline 2\n', 'utf8')
    writeFileSync(bigPath, Buffer.alloc(1024))

    expect(inferArtifactContentType('shot.png')).toBe('image/png')
    expect(inferArtifactContentType('report.json')).toBe('application/json')
    expect(inferArtifactContentType('output.log')).toBe('text/plain')
    expect(inferArtifactContentType('notes.txt')).toBe('text/plain')
    expect(inferArtifactContentType('unknown.xyz')).toBe('application/octet-stream')

    const seen: Array<Record<string, unknown>> = []
    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      seen.push(body)
      return new Response(
        JSON.stringify({
          ok: true,
          ref: `r2://demo/local/${body.filename}`,
          key: `demo/local/${body.filename}`,
          url: `/v1/control/artifacts/demo/local/${body.filename}`,
          size: 16,
          content_type: body.content_type,
          sha256: 'abc',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    })

    const r1 = await uploadLocalFileArtifact({
      filePath: pngPath,
      dashboardUrl: 'https://cp.example.test',
      token: 'tok-1',
      projectId: 'demo',
      env: 'local',
      kind: 'walkthrough_screenshot',
      fetchImpl: mockFetch,
    })
    expect(r1.ok).toBe(true)
    expect(seen[0]).toMatchObject({
      filename: 'home.png',
      content_type: 'image/png',
      encoding: 'base64',
      content: SAMPLE_PNG_BYTES.toString('base64'),
    })

    const r2 = await uploadLocalFileArtifact({
      filePath: logPath,
      dashboardUrl: 'https://cp.example.test',
      token: 'tok-1',
      projectId: 'demo',
      env: 'local',
      kind: 'raw_log',
      fetchImpl: mockFetch,
    })
    expect(r2.ok).toBe(true)
    expect(seen[1]).toMatchObject({
      filename: 'trace.log',
      content_type: 'text/plain',
      encoding: 'utf8',
      content: 'line 1\nline 2\n',
    })

    // Exceeds maxBytes cap -> skipped cleanly with zero network call
    const r3 = await uploadLocalFileArtifact({
      filePath: bigPath,
      dashboardUrl: 'https://cp.example.test',
      token: 'tok-1',
      projectId: 'demo',
      env: 'local',
      kind: 'other',
      maxBytes: 128,
      fetchImpl: mockFetch,
    })
    expect(r3.ok).toBe(false)
    if (!r3.ok) {
      expect(r3.skipped).toBe(true)
      expect(r3.reason).toContain('file_too_large')
    }
    expect(seen).toHaveLength(2)
  })

  it('gracefully skips without throwing on missing credentials, HTTP 501, and network timeout', async () => {
    const neverFetch = vi.fn(async () => {
      throw new Error('should not be called')
    })

    // 1. Missing credentials
    const missingCreds = await uploadArtifactToDashboard({
      dashboardUrl: '',
      token: undefined,
      projectId: 'demo',
      env: 'sandbox',
      kind: 'raw_log',
      filename: 'a.log',
      contentType: 'text/plain',
      content: 'hello',
      fetchImpl: neverFetch,
    })
    expect(missingCreds).toEqual({
      ok: false,
      skipped: true,
      reason: 'missing_credentials',
    })
    expect(neverFetch).not.toHaveBeenCalled()

    // 2. HTTP 501 (R2 bucket not configured)
    const r501 = await uploadArtifactToDashboard({
      dashboardUrl: 'https://cp.example.test',
      token: 'tok-1',
      projectId: 'demo',
      env: 'sandbox',
      kind: 'raw_log',
      filename: 'a.log',
      contentType: 'text/plain',
      content: 'hello',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ error: 'R2 not bound' }), { status: 501 })),
    })
    expect(r501).toEqual({
      ok: false,
      skipped: true,
      reason: 'r2_not_configured',
    })

    // 3. Network timeout (AbortSignal triggers TimeoutError)
    const slowFetch: typeof fetch = vi.fn(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (signal) {
            if (signal.aborted) {
              reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'TimeoutError' }))
              return
            }
            signal.addEventListener('abort', () => {
              reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'TimeoutError' }))
            })
          }
        }),
    )
    const rTimeout = await uploadArtifactToDashboard({
      dashboardUrl: 'https://cp.example.test',
      token: 'tok-1',
      projectId: 'demo',
      env: 'sandbox',
      kind: 'raw_log',
      filename: 'a.log',
      contentType: 'text/plain',
      content: 'hello',
      timeoutMs: 25,
      fetchImpl: slowFetch,
    })
    expect(rTimeout).toEqual({
      ok: false,
      skipped: true,
      reason: 'timeout',
    })
  })

  it('selectPriorityWalkthroughScreenshots prioritizes failed pages, then homepage/copilot, capped at 4', () => {
    const mockEvidence: PlaywrightWalkthroughResult = {
      available: true,
      url: 'https://demo.test',
      viewport: { width: 1280, height: 800 },
      verdict: 'failed',
      console_errors: [],
      page_errors: [],
      failed_requests: [],
      csp_violations: [],
      hidden_override_count: 0,
      hidden_override_selectors: [],
      cls_score: 0,
      horizontal_overflow_desktop: false,
      horizontal_overflow_mobile: false,
      desktop_overflow: false,
      mobile_overflow: false,
      screenshot_path: '/tmp/desktop-root.png',
      screenshots: [
        '/tmp/desktop-root.png',
        '/tmp/desktop-about.png',
        '/tmp/desktop-pricing.png',
        '/tmp/desktop-copilot.png',
        '/tmp/desktop-broken.png',
        '/tmp/desktop-faq.png',
      ],
      failures: ['HTTP 500 on /broken'],
      pages: [
        {
          path: '/about',
          role: 'public',
          url: 'https://demo.test/about',
          status: 200,
          cls_score: 0,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          hidden_override_count: 0,
          hidden_override_selectors: [],
          horizontal_overflow_desktop: false,
          horizontal_overflow_mobile: false,
          desktop_overflow: false,
          mobile_overflow: false,
          screenshot_path: '/tmp/desktop-about.png',
          verdict: 'passed',
          failures: [],
        },
        {
          path: '/',
          role: 'public',
          url: 'https://demo.test/',
          status: 200,
          cls_score: 0,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          hidden_override_count: 0,
          hidden_override_selectors: [],
          horizontal_overflow_desktop: false,
          horizontal_overflow_mobile: false,
          desktop_overflow: false,
          mobile_overflow: false,
          screenshot_path: '/tmp/desktop-root.png',
          verdict: 'passed',
          failures: [],
        },
        {
          path: '/copilot',
          role: 'public',
          url: 'https://demo.test/copilot',
          status: 200,
          cls_score: 0,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          hidden_override_count: 0,
          hidden_override_selectors: [],
          horizontal_overflow_desktop: false,
          horizontal_overflow_mobile: false,
          desktop_overflow: false,
          mobile_overflow: false,
          screenshot_path: '/tmp/desktop-copilot.png',
          verdict: 'passed',
          failures: [],
        },
        {
          path: '/broken',
          role: 'public',
          url: 'https://demo.test/broken',
          status: 500,
          cls_score: 0,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          hidden_override_count: 0,
          hidden_override_selectors: [],
          horizontal_overflow_desktop: false,
          horizontal_overflow_mobile: false,
          desktop_overflow: false,
          mobile_overflow: false,
          screenshot_path: '/tmp/desktop-broken.png',
          verdict: 'failed',
          failures: ['HTTP 500'],
        },
        {
          path: '/faq',
          role: 'public',
          url: 'https://demo.test/faq',
          status: 200,
          cls_score: 0,
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          csp_violations: [],
          hidden_override_count: 0,
          hidden_override_selectors: [],
          horizontal_overflow_desktop: false,
          horizontal_overflow_mobile: false,
          desktop_overflow: false,
          mobile_overflow: false,
          screenshot_path: '/tmp/desktop-faq.png',
          verdict: 'passed',
          failures: [],
        },
      ],
    }

    const picked = selectPriorityWalkthroughScreenshots(mockEvidence, 4, () => true)
    expect(picked).toEqual([
      '/tmp/desktop-broken.png',
      '/tmp/desktop-root.png',
      '/tmp/desktop-copilot.png',
      '/tmp/desktop-about.png',
    ])
  })

  it('agent eval run --push uploads eval_trace JSON to /v1/control/artifacts/upload, returns artifact_ref in data, and records it in LoopLog artifact_refs', async () => {
    const dir = makeTempDir('aisaas-r2-eval-push-')
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'profile.yaml'),
      'project_id: r2-eval-demo\ntemplate: tool-first\n',
      'utf8',
    )

    const reportFixture = {
      schema_version: 1,
      suite: 'r2-demo-suite',
      verdict: 'passed',
      status: 'completed',
      totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
      canary: { total: 1, killed: 1, survived: 0, kill_rate: 1, valid: true, cases: [{ id: 'c1', killed: true }] },
      cost_and_latency: {
        total_cost_usd: 0.001,
        avg_cost_usd: 0.001,
        p50_latency_ms: 150,
        p95_latency_ms: 150,
        total_tokens_in: 100,
        total_tokens_out: 40,
      },
      cases: [{ id: 'case-1', name: 'Basic tool call', passed: true }],
      created_at: '2026-12-22T10:00:00.000Z',
    }
    writeFileSync(
      join(dir, 'tests', 'agent.eval.mjs'),
      `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.AISAAS_AGENT_EVAL_OUT, ${JSON.stringify(JSON.stringify(reportFixture))}, 'utf8')
`,
      'utf8',
    )

    const captured: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        captured.push({ url, auth: headers.get('authorization'), body })

        if (url.endsWith('/v1/control/artifacts/upload')) {
          const key = `r2-eval-demo/sandbox/eval_trace/${body.filename}`
          return new Response(
            JSON.stringify({
              ok: true,
              ref: `r2://${key}`,
              key,
              url: `/v1/control/artifacts/${key}`,
              size: String(body.content ?? '').length,
              content_type: 'application/json',
              sha256: 'abc123',
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ ok: true, id: 'eval-saved-r2' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const res = await runCli(
      [
        'console', 'ai',
        'eval',
        'run',
        '--project',
        'r2-eval-demo',
        '--env',
        'sandbox',
        '--dir',
        dir,
        '--push',
        '--url',
        'https://cp.example.test',
        '--token',
        'tok-r2-eval',
        '--json',
      ],
      { cwd: dir },
    )
    expect(res.exitCode, `stderr: ${res.stderr}`).toBe(EXIT_CODES.OK)

    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = env.data as {
      eval_id: string
      pushed: boolean
      artifact_ref?: string
    }
    expect(data.pushed).toBe(true)
    const expectedRef = `r2://r2-eval-demo/sandbox/eval_trace/${data.eval_id}.json`
    expect(data.artifact_ref).toBe(expectedRef)

    const artifactUploadCall = captured.find((c) => c.url === 'https://cp.example.test/v1/control/artifacts/upload')
    expect(artifactUploadCall).toBeDefined()
    expect(artifactUploadCall!.auth).toBe('Bearer tok-r2-eval')
    expect(artifactUploadCall!.body).toMatchObject({
      project_id: 'r2-eval-demo',
      env: 'sandbox',
      kind: 'eval_trace',
      filename: `${data.eval_id}.json`,
      content_type: 'application/json',
      encoding: 'utf8',
    })
    const uploadedReport = JSON.parse(String(artifactUploadCall!.body.content)) as Record<string, unknown>
    expect(uploadedReport.eval_id).toBe(data.eval_id)
    expect(uploadedReport.suite).toBe('r2-demo-suite')

    const evalPushCall = captured.find((c) => c.url === 'https://cp.example.test/v1/control/evaluations')
    expect(evalPushCall).toBeDefined()
    expect(evalPushCall!.body.evidence_refs).toContain(expectedRef)

    // Verify LoopLog entry includes artifact_refs with the R2 ref
    const loopLogPath = join(dir, '.aisaas', 'state', 'loop-logs.jsonl')
    expect(existsSync(loopLogPath)).toBe(true)
    const lines = readFileSync(loopLogPath, 'utf8').trim().split('\n')
    const lastEntry = JSON.parse(lines[lines.length - 1]!) as LoopLogEntry
    expect(lastEntry.command).toBe('console.ai.eval.run')
    expect(lastEntry.artifact_refs).toContain(expectedRef)
  })

  it('agent eval run --push succeeds gracefully when R2 artifact endpoint returns HTTP 501', async () => {
    const dir = makeTempDir('aisaas-r2-eval-501-')
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'profile.yaml'),
      'project_id: r2-501-demo\ntemplate: tool-first\n',
      'utf8',
    )
    const reportFixture = {
      schema_version: 1,
      suite: 'r2-501-suite',
      verdict: 'passed',
      status: 'completed',
      totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
      canary: { total: 1, killed: 1, survived: 0, kill_rate: 1, valid: true, cases: [{ id: 'c1', killed: true }] },
      cost_and_latency: {
        total_cost_usd: 0.001,
        avg_cost_usd: 0.001,
        p50_latency_ms: 100,
        p95_latency_ms: 100,
        total_tokens_in: 50,
        total_tokens_out: 20,
      },
      cases: [{ id: 'case-1', name: 'Ok', passed: true }],
      created_at: '2026-12-22T10:00:00.000Z',
    }
    writeFileSync(
      join(dir, 'tests', 'agent.eval.mjs'),
      `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.AISAAS_AGENT_EVAL_OUT, ${JSON.stringify(JSON.stringify(reportFixture))}, 'utf8')
`,
      'utf8',
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/v1/control/artifacts/upload')) {
          return new Response(JSON.stringify({ error: 'R2 not configured' }), { status: 501 })
        }
        return new Response(JSON.stringify({ ok: true, id: 'eval-saved-no-r2' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    const res = await runCli(
      [
        'console', 'ai',
        'eval',
        'run',
        '--project',
        'r2-501-demo',
        '--env',
        'sandbox',
        '--dir',
        dir,
        '--push',
        '--url',
        'https://cp.example.test',
        '--token',
        'tok-r2-501',
        '--json',
      ],
      { cwd: dir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = env.data as { pushed: boolean; artifact_ref?: string }
    expect(data.pushed).toBe(true)
    expect(data.artifact_ref).toBeUndefined()
  })

  it('qa walkthrough uploads summary JSON to R2 only when explicitly opted in (--upload-artifacts) on matched env and records accurate remote_applied + r2_artifact_refs + LoopLog artifact_refs', async () => {
    const dir = makeTempDir('aisaas-r2-walkthrough-')
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'profile.yaml'),
      'project_id: r2-wt-demo\ntemplate: tool-first\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      "export default { projectId: 'r2-wt-demo' }\n",
      'utf8',
    )

    process.env.AISAAS_CONTROL_URL = 'https://cp.example.test'
    process.env.AISAAS_API_TOKEN = 'tok-wt-r2'

    const uploadCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        uploadCalls.push({ url, body })
        const key = `r2-wt-demo/sandbox/raw_log/${body.filename}`
        return new Response(
          JSON.stringify({
            ok: true,
            ref: `r2://${key}`,
            key,
            url: `/v1/control/artifacts/${key}`,
            size: 256,
            content_type: 'application/json',
            sha256: 'ff00aa',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        )
      }),
    )

    const res = await runCli(
      [
        'project', 'qa',
        'walkthrough',
        '--project',
        'r2-wt-demo',
        '--env',
        'sandbox',
        '--upload-artifacts',
        '--dir',
        dir,
        '--json',
      ],
      { cwd: dir },
    )
    // Even if static SEO guard fails on minimal fixture, R2 upload & LoopLog artifact_refs must still succeed
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = env.data as {
      r2_artifact_refs?: string[]
      evidence_refs: string[]
      remote_applied?: boolean
      artifact_upload?: {
        enabled: boolean
        authorized: boolean
        destination_env: string | null
        attempted: number
        succeeded: number
        failed: number
      }
    }
    expect(uploadCalls.length).toBeGreaterThanOrEqual(1)
    expect(uploadCalls[0]!.url).toBe('https://cp.example.test/v1/control/artifacts/upload')
    expect(uploadCalls[0]!.body).toMatchObject({
      project_id: 'r2-wt-demo',
      env: 'sandbox',
      kind: 'raw_log',
      content_type: 'application/json',
      encoding: 'utf8',
    })
    expect(env.execution?.remote_applied).toBe(true)
    expect(data.remote_applied).toBe(true)
    expect(data.artifact_upload).toMatchObject({
      enabled: true,
      authorized: true,
      destination_env: 'sandbox',
      attempted: 1,
      succeeded: 1,
      failed: 0,
    })
    expect(Array.isArray(data.r2_artifact_refs)).toBe(true)
    expect(data.r2_artifact_refs!.length).toBe(1)
    expect(data.r2_artifact_refs![0]).toMatch(/^r2:\/\/r2-wt-demo\/sandbox\/raw_log\/walkthrough-summary-/)
    expect(data.evidence_refs).toContain(data.r2_artifact_refs![0])

    // Verify LoopLog entry attaches the uploaded r2:// ref
    const loopLogPath = join(dir, '.aisaas', 'state', 'loop-logs.jsonl')
    expect(existsSync(loopLogPath)).toBe(true)
    const lines = readFileSync(loopLogPath, 'utf8').trim().split('\n')
    const lastEntry = JSON.parse(lines[lines.length - 1]!) as LoopLogEntry
    expect(lastEntry.command).toBe('project.qa.walkthrough')
    expect(lastEntry.artifact_refs).toContain(data.r2_artifact_refs![0])
  })
})
