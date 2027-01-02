import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyExecutorRunner,
  buildSkillInvocationPayload,
  ClusterDispatchResult,
  ControlTicket,
  DashboardHttpClient,
  DashboardHttpError,
  reportPatrolSkillInvocation,
  runDaemonTick,
} from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-skill-telemetry-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeTestAgentsConfig(dir: string): string {
  const file = join(dir, 'agents.yaml')
  writeFileSync(
    file,
    [
      'version: 1',
      'runner_id: runner-telemetry-test',
      'quota_groups:',
      '  - quota_group_id: qg-test',
      '    max_parallel: 2',
      'instances:',
      '  - agent_id: agy-repair-01',
      '    runtime: workspace-cli',
      '    model_profile_id: neon-medium',
      '    model_family: gemini',
      '    roles: [inspector, repairer, analyst, operator]',
      '    quota_group_id: qg-test',
      '    slots: 2',
      '    status: online',
      '',
    ].join('\n'),
    'utf8',
  )
  return file
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : undefined
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

async function startTelemetryMockServer(opts: {
  tickets?: Array<Partial<ControlTicket> & { ticket_id: string; project_id: string; title: string }>
  clusterDispatches?: Record<string, ClusterDispatchResult | Record<string, unknown>>
  skillInvocationStatus?: number
  skillInvocationError?: string
}): Promise<{
  server: Server
  baseUrl: string
  skillInvocations: Array<{ body: Record<string, unknown>; headers: IncomingMessage['headers'] }>
  ticketCloseCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  ticketPatchCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  handoffs: Map<string, Record<string, unknown>[]>
  close: () => Promise<void>
}> {
  const now = new Date().toISOString()
  const skillInvocations: Array<{
    body: Record<string, unknown>
    headers: IncomingMessage['headers']
  }> = []
  const ticketCloseCalls: Array<{ ticket_id: string; body: Record<string, unknown> }> = []
  const ticketPatchCalls: Array<{ ticket_id: string; body: Record<string, unknown> }> = []
  const tickets = new Map<string, Record<string, unknown>>()
  const handoffs = new Map<string, Record<string, unknown>[]>()

  for (const tk of opts.tickets ?? []) {
    tickets.set(tk.ticket_id, {
      type: 'bug',
      env: 'sandbox',
      description: '',
      status: 'ready',
      priority: 'P2',
      symptoms: [],
      thread_seq: 0,
      assignee_agent_id: null,
      action_item_id: null,
      created_at: now,
      updated_at: now,
      ...tk,
    })
    handoffs.set(tk.ticket_id, [])
  }

  let seq = 1
  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const body = method === 'GET' ? undefined : await readJsonBody(req)

    if (method === 'POST' && pathname === '/v1/control/skill-invocations') {
      const payload = (body ?? {}) as Record<string, unknown>
      skillInvocations.push({ body: payload, headers: req.headers })
      const status = opts.skillInvocationStatus ?? 201
      if (status >= 400) {
        return sendJson(res, status, { error: opts.skillInvocationError ?? 'telemetry_down' })
      }
      const invocationId = `skinv_test_${seq++}`
      return sendJson(res, status, {
        ok: true,
        invocation: {
          invocation_id: invocationId,
          ...payload,
        },
      })
    }

    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      const b = (body ?? {}) as { instances?: unknown[]; quota_groups?: unknown[] }
      return sendJson(res, 200, {
        ok: true,
        updated_instances: b.instances?.length ?? 0,
        updated_quota_groups: b.quota_groups?.length ?? 0,
      })
    }

    if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
      return sendJson(res, 200, { ok: true })
    }

    if (method === 'GET' && pathname === '/v1/sdk-policy') {
      return sendJson(res, 404, { error: 'not_found' })
    }

    if (method === 'POST' && pathname === '/v1/control/runs') {
      const b = (body ?? {}) as { run_id?: string; revision?: number }
      return sendJson(res, 200, { ok: true, run_id: b.run_id ?? 'run-1', revision: b.revision ?? 1 })
    }

    if (method === 'GET' && pathname === '/v1/control/projects') {
      return sendJson(res, 200, { projects: [] })
    }

    if (method === 'GET' && pathname === '/v1/control/action-center') {
      return sendJson(res, 200, { items: [] })
    }

    if (method === 'GET' && pathname === '/v1/control/tickets') {
      const envFilter = parsedUrl.searchParams.get('env')
      const list = [...tickets.values()].filter(
        (t) =>
          (t.status === 'ready' || t.status === 'backlog') && (!envFilter || t.env === envFilter),
      )
      return sendJson(res, 200, { tickets: list })
    }

    if (method === 'POST' && pathname === '/v1/control/cluster/dispatch') {
      const b = (body ?? {}) as Record<string, unknown>
      const tkId = String(b.ticket_id ?? '')
      const configured = opts.clusterDispatches?.[tkId]
      if (!configured) {
        return sendJson(res, 404, { error: 'dispatch_not_configured' })
      }
      return sendJson(res, 200, configured)
    }

    if (method === 'PATCH' && pathname.startsWith('/v1/control/cluster/dispatches/')) {
      return sendJson(res, 200, { ok: true })
    }

    const claimMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const ticketId = decodeURIComponent(claimMatch[1]!)
      const tk = tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      tk.status = 'in_progress'
      const lease = {
        lease_id: `lease-${seq}`,
        lock_key: `ticket:${ticketId}`,
        kind: 'ticket_lease',
        project_id: tk.project_id,
        env: tk.env,
        holder_agent_id: String((body as Record<string, unknown>)?.agent_id ?? 'agy-repair-01'),
        holder_runner_id: String((body as Record<string, unknown>)?.runner_id ?? 'runner-1'),
        fencing_token: seq++,
        acquired_at: now,
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      }
      return sendJson(res, 200, { ok: true, lease, ticket: tk })
    }

    const ctxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ctxMatch) {
      const ticketId = decodeURIComponent(ctxMatch[1]!)
      const tk = tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      return sendJson(res, 200, {
        ticket: tk,
        latest_handoff: null,
        threads: [],
        memories: [],
      })
    }

    const handoffMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && handoffMatch) {
      const ticketId = decodeURIComponent(handoffMatch[1]!)
      const tk = tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      tk.thread_seq = Number(b.thread_seq ?? Number(tk.thread_seq ?? 0) + 1)
      const list = handoffs.get(ticketId) ?? []
      list.push(b)
      handoffs.set(ticketId, list)
      return sendJson(res, 201, { ok: true, handoff: b })
    }

    const closeMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
    if (method === 'POST' && closeMatch) {
      const ticketId = decodeURIComponent(closeMatch[1]!)
      const tk = tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      ticketCloseCalls.push({ ticket_id: ticketId, body: b })
      tk.status = 'done'
      return sendJson(res, 200, { ticket: tk, note_persisted: true, lease_released: true })
    }

    const patchMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && patchMatch) {
      const ticketId = decodeURIComponent(patchMatch[1]!)
      const tk = tickets.get(ticketId)
      if (!tk) return sendJson(res, 404, { error: 'ticket_not_found' })
      const b = (body ?? {}) as Record<string, unknown>
      ticketPatchCalls.push({ ticket_id: ticketId, body: b })
      if (typeof b.status === 'string') tk.status = b.status
      return sendJson(res, 200, { ticket: tk })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/renew') {
      const b = (body ?? {}) as Record<string, unknown>
      return sendJson(res, 200, {
        lease: {
          lease_id: String(b.lease_id ?? 'lease-1'),
          lock_key: String(b.lock_key ?? 'ticket:x'),
          kind: 'ticket_lease',
          project_id: 'demo-proj',
          env: 'sandbox',
          holder_agent_id: 'agy-repair-01',
          holder_runner_id: String(b.holder_runner_id ?? 'runner-1'),
          fencing_token: Number(b.fencing_token ?? 1),
          acquired_at: now,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      })
    }

    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      const b = (body ?? {}) as Record<string, unknown>
      return sendJson(res, 200, {
        ok: true,
        lock_key: String(b.lock_key ?? ''),
        fencing_token: Number(b.fencing_token ?? 1),
      })
    }

    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const b = (body ?? {}) as { logs?: Array<{ log_id: string }> }
      return sendJson(res, 200, {
        accepted: (b.logs ?? []).map((l) => l.log_id),
        duplicates: [],
      })
    }

    if (method === 'POST' && pathname === '/v1/control/opportunities/kb/wiki/query') {
      return sendJson(res, 200, { matched_pages: [] })
    }

    return sendJson(res, 404, { error: 'unhandled_route', pathname })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    skillInvocations,
    ticketCloseCalls,
    ticketPatchCalls,
    handoffs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('DashboardHttpClient.recordSkillInvocation', () => {
  it('sends exact payload and auth/workspace headers to POST /v1/control/skill-invocations', async () => {
    const mock = await startTelemetryMockServer({})
    try {
      const client = new DashboardHttpClient({
        baseUrl: mock.baseUrl,
        token: 'tok-patrol-test-1234',
        workspaceId: 'ws_demo',
        allowInsecureHttp: true,
        retryDelaysMs: [],
      })

      const res = await client.recordSkillInvocation({
        skill_name: 'aisaaskit-loop-qa',
        project_id: 'anglecue',
        ticket_id: 'TK-101',
        run_id: 'run-abc123',
        actual_skill_version: '3.0.2',
        channel: 'patrol_daemon',
        adoption_status: 'adopted',
        has_factual_error: false,
        notes: 'status=done verdict=passed: Fixed broken pricing CTA.',
        actor: 'agy-repair-01',
      })

      expect(res.ok).toBe(true)
      expect(res.invocation_id).toMatch(/^skinv_test_/)
      expect(mock.skillInvocations).toHaveLength(1)

      const recorded = mock.skillInvocations[0]!
      expect(recorded.headers.authorization).toBe('Bearer tok-patrol-test-1234')
      expect(recorded.headers['x-workspace-id']).toBe('ws_demo')
      expect(recorded.body).toEqual({
        skill_name: 'aisaaskit-loop-qa',
        project_id: 'anglecue',
        ticket_id: 'TK-101',
        run_id: 'run-abc123',
        actual_skill_version: '3.0.2',
        channel: 'patrol_daemon',
        adoption_status: 'adopted',
        has_factual_error: false,
        notes: 'status=done verdict=passed: Fixed broken pricing CTA.',
        actor: 'agy-repair-01',
      })
    } finally {
      await mock.close()
    }
  })

  it('rejects plaintext secrets before making an HTTP request', async () => {
    const fetchSpy = vi.fn()
    const client = new DashboardHttpClient({
      baseUrl: 'http://127.0.0.1:19999',
      token: 'tok-patrol-secret-9999',
      allowInsecureHttp: true,
      fetchFn: fetchSpy as unknown as typeof fetch,
      retryDelaysMs: [],
    })

    await expect(
      client.recordSkillInvocation({
        skill_name: 'aisaaskit-loop-qa',
        notes: `leaked key ${['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-')}`,
      }),
    ).rejects.toThrow(/SECURITY_VIOLATION/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('throws DashboardHttpError on HTTP 500 without retrying POST', async () => {
    const mock = await startTelemetryMockServer({
      skillInvocationStatus: 500,
      skillInvocationError: 'd1_unavailable',
    })
    try {
      const client = new DashboardHttpClient({
        baseUrl: mock.baseUrl,
        token: 'tok-test',
        allowInsecureHttp: true,
        retryDelaysMs: [10, 20],
      })

      await expect(
        client.recordSkillInvocation({
          skill_name: 'aisaaskit-loop-qa',
          adoption_status: 'adopted',
        }),
      ).rejects.toBeInstanceOf(DashboardHttpError)
      expect(mock.skillInvocations).toHaveLength(1)
    } finally {
      await mock.close()
    }
  })
})

describe('buildSkillInvocationPayload', () => {
  it('returns null when skillId is empty, whitespace, null, or undefined', () => {
    expect(buildSkillInvocationPayload({ skillId: undefined, ticketStatus: 'done' })).toBeNull()
    expect(buildSkillInvocationPayload({ skillId: null, ticketStatus: 'done' })).toBeNull()
    expect(buildSkillInvocationPayload({ skillId: '', ticketStatus: 'done' })).toBeNull()
    expect(buildSkillInvocationPayload({ skillId: '   ', ticketStatus: 'done' })).toBeNull()
  })

  it('maps clean pass / closed done to adopted', () => {
    const payload = buildSkillInvocationPayload({
      skillId: 'aisaaskit-loop-qa',
      projectId: 'dtcshield',
      ticketId: 'TK-201',
      runId: 'run-201',
      actualSkillVersion: '3.0.2',
      ticketStatus: 'done',
      verdict: 'passed',
      ok: true,
      resolution: 'fixed',
      summary: 'Fixed checkout webhook guard and passed unit tests.',
      actor: 'agy-repair-01',
    })

    expect(payload).not.toBeNull()
    expect(payload).toMatchObject({
      skill_name: 'aisaaskit-loop-qa',
      project_id: 'dtcshield',
      ticket_id: 'TK-201',
      run_id: 'run-201',
      actual_skill_version: '3.0.2',
      channel: 'patrol_daemon',
      adoption_status: 'adopted',
      has_factual_error: false,
      actor: 'agy-repair-01',
    })
    expect(payload!.error_category).toBeUndefined()
    expect(payload!.notes).toContain('status=done')
    expect(payload!.notes!.length).toBeLessThanOrEqual(240)
  })

  it('maps completed in_review requiring human follow-up or partial edits to edited', () => {
    const payload = buildSkillInvocationPayload({
      skillId: 'aisaaskit-research',
      projectId: '_platform',
      ticketId: 'TK-202',
      runId: 'run-202',
      ticketStatus: 'in_review',
      verdict: 'passed',
      ok: true,
      resolution: 'needs_review',
      inReviewReason: 'research_report_human_review',
      summary: 'Completed 6D competitor teardown ready for owner decision.',
    })

    expect(payload).not.toBeNull()
    expect(payload!.adoption_status).toBe('edited')
    expect(payload!.has_factual_error).toBe(false)
    expect(payload!.error_category).toBeUndefined()
    expect(payload!.channel).toBe('patrol_daemon')

    const researchUnpersistedWiki = buildSkillInvocationPayload({
      skillId: 'aisaaskit-research',
      projectId: 'proj-gamma',
      ticketId: 'TK-202b',
      ticketStatus: 'in_review',
      verdict: 'passed',
      ok: true,
      resolution: 'needs_review',
      inReviewReason: 'remote_evidence_unverified:research_analysis',
      summary: 'Research report ready for human review without Wiki auto-close.',
    })
    expect(researchUnpersistedWiki?.adoption_status).toBe('edited')
    expect(researchUnpersistedWiki?.has_factual_error).toBe(false)
  })

  it('maps verification failure to rejected with has_factual_error=true and error_category', () => {
    const payload = buildSkillInvocationPayload({
      skillId: 'aisaaskit-loop-qa',
      projectId: 'anglecue',
      ticketId: 'TK-203',
      runId: 'run-203',
      ticketStatus: 'in_review',
      verdict: 'passed',
      ok: true,
      verificationFailed: true,
      verificationErrorCategory: 'host_verify_failed',
      inReviewReason: 'host_verify_failed',
      summary: 'Independent host verifier exited 1 on schema contract check.',
    })

    expect(payload).not.toBeNull()
    expect(payload!.adoption_status).toBe('rejected')
    expect(payload!.has_factual_error).toBe(true)
    expect(payload!.error_category).toBe('host_verify_failed')
  })

  it('maps blocked / rejected non-factual outcomes to rejected with has_factual_error=false', () => {
    const blocked = buildSkillInvocationPayload({
      skillId: 'aisaaskit-loop-growth',
      projectId: 'listvaro',
      ticketId: 'TK-204',
      runId: 'run-204',
      ticketStatus: 'blocked',
      verdict: 'failed',
      ok: false,
      resolution: 'blocked',
      error: 'Missing external OAuth scope for GSC property.',
    })

    expect(blocked).not.toBeNull()
    expect(blocked!.adoption_status).toBe('rejected')
    expect(blocked!.has_factual_error).toBe(false)
    expect(blocked!.error_category).toBeUndefined()
  })

  it('maps aborted, timed out, and lease lost outcomes to abandoned', () => {
    const timedOut = buildSkillInvocationPayload({
      skillId: 'aisaaskit-loop-qa',
      ticketId: 'TK-205',
      ticketStatus: 'blocked',
      verdict: 'failed',
      ok: false,
      timedOut: true,
      error: 'agy execution timed out after 900s',
    })
    expect(timedOut?.adoption_status).toBe('abandoned')
    expect(timedOut?.has_factual_error).toBe(false)

    const leaseLost = buildSkillInvocationPayload({
      skillId: 'aisaaskit-loop-qa',
      ticketId: 'TK-206',
      ok: false,
      leaseLost: true,
      error: 'LeaseLostError: fencing token superseded',
    })
    expect(leaseLost?.adoption_status).toBe('abandoned')
    expect(leaseLost?.has_factual_error).toBe(false)

    const aborted = buildSkillInvocationPayload({
      skillId: 'aisaaskit-loop-qa',
      ticketId: 'TK-207',
      aborted: true,
      error: 'AbortError: daemon shutdown requested',
    })
    expect(aborted?.adoption_status).toBe('abandoned')
    expect(aborted?.has_factual_error).toBe(false)
  })

  it('scrubs secrets and enforces <= 240 char limit in notes', () => {
    const secretBlob = [
      'Failed calling API with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'sk-live-secret1234567890abcdef',
      'ghp_1234567890abcdefghij1234567890abcd',
      'AIzaSyB1234567890abcdefghij12345',
      'cfut_1234567890abcdefghij',
      'api_key=super_secret_value_999',
      'https://alice:topsecretpass@example.com/hook',
      `${['-----BEGIN', 'PRIVATE KEY-----'].join(' ')}MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw${['-----END', 'PRIVATE KEY-----'].join(' ')}`,
      'x'.repeat(300),
    ].join(' ')

    const payload = buildSkillInvocationPayload({
      skillId: 'aisaaskit-dev',
      projectId: 'wcaghq',
      ticketId: 'TK-208',
      runId: 'run-208',
      ticketStatus: 'blocked',
      ok: false,
      verdict: 'failed',
      error: secretBlob,
    })

    expect(payload).not.toBeNull()
    const notes = payload!.notes ?? ''
    expect(notes.length).toBeLessThanOrEqual(240)
    expect(notes).not.toContain('eyJhbGci')
    expect(notes).not.toContain('sk-live-secret')
    expect(notes).not.toContain('ghp_123456')
    expect(notes).not.toContain('AIzaSyB')
    expect(notes).not.toContain('cfut_123456')
    expect(notes).not.toContain('super_secret_value_999')
    expect(notes).not.toContain('topsecretpass')
    expect(notes).not.toContain('BEGIN PRIVATE KEY')
    expect(notes).toContain('[REDACTED]')
  })
})

describe('reportPatrolSkillInvocation', () => {
  it('skips without invoking client when skillId is empty', async () => {
    const spy = vi.fn()
    const res = await reportPatrolSkillInvocation(
      { recordSkillInvocation: spy },
      { skillId: '', ticketId: 'TK-301', ticketStatus: 'done' },
    )
    expect(res).toEqual({ reported: false, skipped: true })
    expect(spy).not.toHaveBeenCalled()
  })

  it('swallows HTTP 500 errors without throwing', async () => {
    const mock = await startTelemetryMockServer({
      skillInvocationStatus: 500,
      skillInvocationError: 'internal_db_error',
    })
    try {
      const client = new DashboardHttpClient({
        baseUrl: mock.baseUrl,
        token: 'tok-test',
        allowInsecureHttp: true,
        retryDelaysMs: [],
      })

      const res = await reportPatrolSkillInvocation(client, {
        skillId: 'aisaaskit-loop-qa',
        projectId: 'anglecue',
        ticketId: 'TK-302',
        runId: 'run-302',
        ticketStatus: 'done',
        ok: true,
        verdict: 'passed',
      })

      expect(res.reported).toBe(false)
      expect(res.error).toContain('500')
      expect(mock.skillInvocations).toHaveLength(1)
    } finally {
      await mock.close()
    }
  })

  it('swallows network/offline errors without throwing', async () => {
    const client = new DashboardHttpClient({
      baseUrl: 'http://127.0.0.1:19998',
      token: 'tok-test',
      allowInsecureHttp: true,
      fetchFn: vi.fn().mockRejectedValue(new TypeError('fetch failed: ECONNREFUSED')),
      retryDelaysMs: [],
    })

    const res = await reportPatrolSkillInvocation(client, {
      skillId: 'aisaaskit-loop-qa',
      projectId: 'anglecue',
      ticketId: 'TK-303',
      runId: 'run-303',
      ticketStatus: 'done',
      ok: true,
      verdict: 'passed',
    })

    expect(res.reported).toBe(false)
    expect(res.error).toMatch(/unreachable|ECONNREFUSED|fetch failed/i)
  })
})

describe('Patrol daemon end-to-end skill invocation telemetry', () => {
  it('reports ONCE per skill-routed ticket with actual_skill_version across adopted, edited, and abandoned outcomes while skipping non-skill tickets', async () => {
    const tmp = makeTempDir()
    const agentsConfigPath = writeTestAgentsConfig(tmp)

    const mock = await startTelemetryMockServer({
      tickets: [
        {
          ticket_id: 'TK-TEL-ADOPTED',
          project_id: 'proj-alpha',
          env: 'sandbox',
          type: 'bug',
          title: 'Fix button alignment',
          status: 'ready',
          payload: { workdir: tmp },
        },
        {
          ticket_id: 'TK-TEL-TIMEOUT',
          project_id: 'proj-beta',
          env: 'sandbox',
          type: 'research',
          title: 'Run wiki governance sync',
          status: 'ready',
          payload: { assigned_skill_id: 'aisaaskit-platform-evolve' },
        },
        {
          ticket_id: 'TK-TEL-REVIEW',
          project_id: 'proj-gamma',
          env: 'sandbox',
          type: 'research',
          title: 'Research market pricing gap',
          status: 'ready',
        },
        {
          ticket_id: 'TK-TEL-NOSKILL',
          project_id: 'proj-delta',
          env: 'sandbox',
          type: 'research',
          title: 'Plain unrouted research ticket',
          status: 'ready',
        },
      ],
      clusterDispatches: {
        'TK-TEL-ADOPTED': {
          dispatch_id: 'dsp-adopted',
          ticket_id: 'TK-TEL-ADOPTED',
          category: {
            category_id: 'cat-qa',
            skill_id: 'aisaaskit-loop-qa',
            skill_prompt: 'Fix scoped bug and verify.',
            execution_mode: 'scoped_repair',
            auto_close_on_pass: true,
            require_human_review: false,
          },
          selected_agent: {
            agent_id: 'agy-repair-01',
            model_profile_id: 'neon-medium',
          },
        },
        'TK-TEL-TIMEOUT': {
          dispatch_id: 'dsp-timeout',
          ticket_id: 'TK-TEL-TIMEOUT',
          category: {
            category_id: 'cat-wiki',
            skill_id: 'aisaaskit-platform-evolve',
            skill_prompt: 'Curate wiki safely.',
            execution_mode: 'research_analysis',
            auto_close_on_pass: false,
            require_human_review: true,
          },
          selected_agent: {
            agent_id: 'agy-repair-01',
            model_profile_id: 'neon-medium',
          },
        },
        'TK-TEL-REVIEW': {
          dispatch_id: 'dsp-review',
          ticket_id: 'TK-TEL-REVIEW',
          category: {
            category_id: 'cat-research',
            skill_id: 'aisaaskit-research',
            skill_prompt: 'Produce 6D competitor report.',
            execution_mode: 'research_analysis',
            auto_close_on_pass: false,
            require_human_review: true,
          },
          selected_agent: {
            agent_id: 'agy-repair-01',
            model_profile_id: 'neon-medium',
          },
        },
      },
    })

    try {
      const client = new DashboardHttpClient({
        baseUrl: mock.baseUrl,
        token: 'tok-e2e',
        allowInsecureHttp: true,
        retryDelaysMs: [],
      })

      const agyRunner: AgyExecutorRunner = async (inv) => {
        if (inv.prompt.includes('TK-TEL-ADOPTED')) {
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 800,
            model: 'neon-medium',
            effort: 'medium',
            mode: inv.mode,
            command: 'agy -p ...',
            exit_code: 0,
            tokens_in: 150,
            tokens_out: 60,
            cost_usd: 0.01,
            summary: 'Fixed button alignment and passed checks.',
            verified_facts: ['Verified alignment in unit tests'],
            completed_steps: ['scoped_repair'],
            dead_ends: [],
            next_actions: [],
            evidence_refs: ['test:alignment'],
          }
        }
        if (inv.prompt.includes('TK-TEL-TIMEOUT')) {
          return {
            ok: false,
            verdict: 'failed',
            resolution: 'blocked',
            timed_out: true,
            duration_ms: 900_000,
            model: 'neon-medium',
            effort: 'medium',
            mode: inv.mode,
            command: 'agy -p ...',
            exit_code: 124,
            tokens_in: 100,
            tokens_out: 10,
            cost_usd: 0.01,
            summary: 'Timed out before finishing wiki sync',
            verified_facts: [],
            completed_steps: [],
            dead_ends: ['timed out'],
            next_actions: [],
            evidence_refs: [],
            error: 'agy execution timed out after 900s',
          }
        }
        return {
          ok: true,
          verdict: 'passed',
          resolution: 'needs_review',
          duration_ms: 1200,
          model: 'neon-medium',
          effort: 'medium',
          mode: inv.mode,
          command: 'agy -p ...',
          exit_code: 0,
          tokens_in: 200,
          tokens_out: 80,
          cost_usd: 0.02,
          summary: 'Completed 6D competitor breakdown.',
          verified_facts: ['Verified pricing tiers'],
          completed_steps: ['research_analysis'],
          dead_ends: [],
          next_actions: ['Review report'],
          evidence_refs: ['report:pricing'],
        }
      }

      const tickRes = await runDaemonTick({
        client,
        runnerId: 'runner-telemetry-test',
        env: 'sandbox',
        autonomy: 'A2',
        executor: 'agy',
        agentsConfigPath,
        defaultResearchCwd: tmp,
        smokeUrl: 'http://127.0.0.1:8787',
        inMemoryStore: true,
        maxItems: 5,
        maxConcurrent: 1,
        agyRunner,
        collectSkills: () => ({
          cli_version: '0.3.25',
          skills: [
            {
              id: 'aisaaskit-loop-qa',
              skill_id: 'aisaaskit-loop-qa',
              version: '3.0.2',
              digest: 'sha256:0000000000000001',
              installed: true,
            },
            {
              id: 'aisaaskit-platform-evolve',
              skill_id: 'aisaaskit-platform-evolve',
              version: '3.0.2',
              digest: 'sha256:1111111111111111',
              installed: true,
            },
            {
              id: 'aisaaskit-research',
              skill_id: 'aisaaskit-research',
              version: '3.0.2',
              digest: 'sha256:2222222222222222',
              installed: true,
            },
          ],
          plugins: {},
        }),
      })

      expect(tickRes.ok).toBe(true)
      expect(tickRes.items_processed).toBe(4)

      // Exactly 3 invocations: TK-TEL-ADOPTED (adopted) + TK-TEL-TIMEOUT (abandoned) + TK-TEL-REVIEW (edited); TK-TEL-NOSKILL skipped!
      expect(mock.skillInvocations).toHaveLength(3)

      const byTicket = new Map(
        mock.skillInvocations.map((x) => [String(x.body.ticket_id), x.body]),
      )

      expect(byTicket.get('TK-TEL-ADOPTED')).toMatchObject({
        skill_name: 'aisaaskit-loop-qa',
        project_id: 'proj-alpha',
        ticket_id: 'TK-TEL-ADOPTED',
        actual_skill_version: '3.0.2',
        channel: 'patrol_daemon',
        adoption_status: 'adopted',
        has_factual_error: false,
      })
      expect(mock.ticketCloseCalls.some((c) => c.ticket_id === 'TK-TEL-ADOPTED')).toBe(true)

      expect(byTicket.get('TK-TEL-TIMEOUT')).toMatchObject({
        skill_name: 'aisaaskit-platform-evolve',
        project_id: 'proj-beta',
        ticket_id: 'TK-TEL-TIMEOUT',
        actual_skill_version: '3.0.2',
        channel: 'patrol_daemon',
        adoption_status: 'abandoned',
        has_factual_error: false,
      })
      expect(typeof byTicket.get('TK-TEL-TIMEOUT')?.run_id).toBe('string')

      expect(byTicket.get('TK-TEL-REVIEW')).toMatchObject({
        skill_name: 'aisaaskit-research',
        project_id: 'proj-gamma',
        ticket_id: 'TK-TEL-REVIEW',
        actual_skill_version: '3.0.2',
        channel: 'patrol_daemon',
        adoption_status: 'edited',
        has_factual_error: false,
      })
      expect(byTicket.has('TK-TEL-NOSKILL')).toBe(false)
    } finally {
      await mock.close()
    }
  })

  it('does not fail or alter ticket handoff/closure when POST /v1/control/skill-invocations returns 500', async () => {
    const tmp = makeTempDir()
    const agentsConfigPath = writeTestAgentsConfig(tmp)

    const mock = await startTelemetryMockServer({
      skillInvocationStatus: 500,
      skillInvocationError: 'telemetry_outage',
      tickets: [
        {
          ticket_id: 'TK-TEL-500',
          project_id: '_platform',
          env: 'sandbox',
          type: 'research',
          title: 'Telemetry outage resilience test',
          status: 'ready',
          payload: { assigned_skill_id: 'aisaaskit-research' },
        },
      ],
    })

    try {
      const client = new DashboardHttpClient({
        baseUrl: mock.baseUrl,
        token: 'tok-e2e-500',
        allowInsecureHttp: true,
        retryDelaysMs: [],
      })

      const agyRunner: AgyExecutorRunner = async (inv) => ({
        ok: true,
        verdict: 'passed',
        resolution: 'needs_review',
        duration_ms: 500,
        model: 'neon-medium',
        effort: 'medium',
        mode: inv.mode,
        command: 'agy -p ...',
        exit_code: 0,
        tokens_in: 100,
        tokens_out: 40,
        cost_usd: 0.01,
        summary: 'Research done cleanly despite telemetry outage.',
        verified_facts: ['Fact 1'],
        completed_steps: ['research_analysis'],
        dead_ends: [],
        next_actions: ['Review'],
        evidence_refs: ['ev:1'],
      })

      const tickRes = await runDaemonTick({
        client,
        runnerId: 'runner-telemetry-test',
        env: 'sandbox',
        autonomy: 'A2',
        executor: 'agy',
        agentsConfigPath,
        defaultResearchCwd: tmp,
        smokeUrl: 'http://127.0.0.1:8787',
        inMemoryStore: true,
        maxItems: 2,
        maxConcurrent: 1,
        agyRunner,
      })

      expect(tickRes.ok).toBe(true)
      expect(tickRes.results).toHaveLength(1)
      expect(tickRes.results[0]?.status).toBe('completed')
      expect(tickRes.results[0]?.ticket_status).toBe('in_review')
      expect(mock.handoffs.get('TK-TEL-500')).toHaveLength(1)
      expect(mock.skillInvocations).toHaveLength(1)
      expect(mock.skillInvocations[0]?.body).toMatchObject({
        skill_name: 'aisaaskit-research',
        ticket_id: 'TK-TEL-500',
        adoption_status: 'edited',
        has_factual_error: false,
      })
    } finally {
      await mock.close()
    }
  })
})
