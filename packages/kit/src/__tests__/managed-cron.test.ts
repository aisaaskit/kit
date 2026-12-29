import { describe, expect, it, vi } from 'vitest'
import { reportCronRun, runManagedCron, type ManagedCronReportPayload } from '../jobs.js'

describe('@aisaaskit/kit/jobs runManagedCron & reportCronRun', () => {
  it('reports successful execution with timing, extracted summary (<=400 chars), and Console contract fields', async () => {
    const calls: Array<{ url: string; init?: RequestInit; body: ManagedCronReportPayload }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        init,
        body: JSON.parse(String(init?.body)) as ManagedCronReportPayload,
      })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const longSummary = 'S'.repeat(520)
    const out = await runManagedCron(
      {
        jobName: 'dtcshield:credits-maintenance',
        projectId: 'dtcshield',
        scheduleLabel: '0 * * * *',
        consoleUrl: 'https://console.aisaaskit.app///',
        controlToken: 'secret-token-123',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
      async () => ({ count: 3, summary: longSummary }),
    )

    expect(out).toEqual({ count: 3, summary: longSummary })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(calls[0]!.url).toBe('https://console.aisaaskit.app/v1/control/cron/report')
    expect(calls[0]!.init?.method).toBe('POST')
    expect(calls[0]!.init?.redirect).toBe('manual')
    expect(calls[0]!.init?.redirect).not.toBe('error')
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token-123',
    )
    expect(calls[0]!.body).toMatchObject({
      job_name: 'dtcshield:credits-maintenance',
      source: 'site:dtcshield',
      status: 'ok',
      error_message: null,
      schedule_label: '0 * * * *',
    })
    expect(calls[0]!.body.summary).toBe('S'.repeat(400))
    expect(calls[0]!.body.duration_ms).toBeGreaterThanOrEqual(0)
    expect(Date.parse(calls[0]!.body.started_at)).not.toBeNaN()
    expect(Date.parse(calls[0]!.body.finished_at)).not.toBeNaN()

    // Also supports plain string return value & explicit source override
    const strOut = await runManagedCron(
      {
        jobName: 'custom-job',
        source: 'host:netcup-01',
        consoleUrl: 'https://console.aisaaskit.app',
        controlToken: 'secret-token-123',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
      async () => 'cleaned 4 stale rows',
    )
    expect(strOut).toBe('cleaned 4 stale rows')
    expect(calls[1]!.body.source).toBe('host:netcup-01')
    expect(calls[1]!.body.summary).toBe('cleaned 4 stale rows')
  })

  it('reports failed status with truncated error_message (<=400 chars) and re-throws the original error verbatim', async () => {
    const reportedBodies: ManagedCronReportPayload[] = []
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      reportedBodies.push(JSON.parse(String(init?.body)) as ManagedCronReportPayload)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const boom = new Error(`DB failure: ${'E'.repeat(500)}`)
    await expect(
      runManagedCron(
        {
          jobName: 'anglecue:credits-maintenance',
          consoleUrl: 'https://console.aisaaskit.app',
          controlToken: 'secret-token-456',
          fetchImpl: fetchMock as unknown as typeof fetch,
        },
        async () => {
          throw boom
        },
      ),
    ).rejects.toBe(boom)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(reportedBodies[0]).toMatchObject({
      job_name: 'anglecue:credits-maintenance',
      source: 'site:unknown',
      status: 'failed',
      summary: null,
      schedule_label: null,
    })
    expect(reportedBodies[0]!.error_message).toHaveLength(400)
    expect(reportedBodies[0]!.error_message?.startsWith('DB failure: ')).toBe(true)
  })

  it('degrades gracefully on report network or HTTP errors without crashing the main job or leaking tokens', async () => {
    const token = 'super-secret-bearer-xyz'
    const onReportError = vi.fn()
    const failingFetch = vi.fn(async () => {
      throw new Error(`network failure while sending ${token}`)
    })

    const result = await runManagedCron(
      {
        jobName: 'listvaro:credits-maintenance',
        projectId: 'listvaro',
        consoleUrl: 'https://console.aisaaskit.app',
        controlToken: token,
        fetchImpl: failingFetch as unknown as typeof fetch,
        onReportError,
      },
      async () => ({ summary: 'maintained ok' }),
    )

    expect(result).toEqual({ summary: 'maintained ok' })
    expect(onReportError).toHaveBeenCalledTimes(1)
    const errArg = onReportError.mock.calls[0]![0] as Error
    expect(errArg.message).not.toContain(token)
    expect(errArg.message).toContain('[REDACTED]')

    // Non-2xx HTTP status also invokes onReportError and does not throw
    const onHttpError = vi.fn()
    const http500Fetch = vi.fn(async () => new Response('Server Error', { status: 500 }))
    const reportRes = await reportCronRun(
      {
        job_name: 'listvaro:credits-maintenance',
        source: 'site:listvaro',
        status: 'ok',
        duration_ms: 12,
        summary: 'ok',
        error_message: null,
        schedule_label: '0 * * * *',
        started_at: '2026-12-26T00:00:00.000Z',
        finished_at: '2026-12-26T00:00:00.012Z',
      },
      {
        consoleUrl: 'https://console.aisaaskit.app',
        controlToken: token,
        fetchImpl: http500Fetch as unknown as typeof fetch,
        onReportError: onHttpError,
      },
    )
    expect(reportRes).toEqual({ reported: false, skipped: false, status: 500 })
    expect(onHttpError).toHaveBeenCalledTimes(1)
    expect((onHttpError.mock.calls[0]![0] as Error).message).not.toContain(token)
  })

  it('silently skips reporting with zero network overhead when consoleUrl or controlToken is missing', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch must not be called when Console credentials are omitted')
    })

    const res1 = await runManagedCron(
      {
        jobName: 'local-maintenance',
        projectId: 'demo',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
      async () => 'done-without-console',
    )
    expect(res1).toBe('done-without-console')

    const res2 = await runManagedCron(
      {
        jobName: 'local-maintenance',
        projectId: 'demo',
        consoleUrl: 'https://console.aisaaskit.app',
        controlToken: '   ',
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
      async () => ({ summary: 'done-without-token' }),
    )
    expect(res2).toEqual({ summary: 'done-without-token' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('skips reporting on success when reportSuccess is false, but still forces failed reporting on error', async () => {
    const reportedBodies: ManagedCronReportPayload[] = []
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      reportedBodies.push(JSON.parse(String(init?.body)) as ManagedCronReportPayload)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    // Success with reportSuccess: false -> zero HTTP calls
    const okRes = await runManagedCron(
      {
        jobName: 'dtcshield:scan-poller',
        projectId: 'dtcshield',
        scheduleLabel: '*/2 * * * *',
        consoleUrl: 'https://console.aisaaskit.app',
        controlToken: 'secret-token-789',
        reportSuccess: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
      async () => ({ summary: 'tick ok' }),
    )
    expect(okRes).toEqual({ summary: 'tick ok' })
    expect(fetchMock).not.toHaveBeenCalled()

    // Error with reportSuccess: false -> MUST still report status=failed and rethrow
    const err = new Error('poller failed on tick')
    await expect(
      runManagedCron(
        {
          jobName: 'dtcshield:scan-poller',
          projectId: 'dtcshield',
          scheduleLabel: '*/2 * * * *',
          consoleUrl: 'https://console.aisaaskit.app',
          controlToken: 'secret-token-789',
          reportSuccess: false,
          fetchImpl: fetchMock as unknown as typeof fetch,
        },
        async () => {
          throw err
        },
      ),
    ).rejects.toBe(err)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(reportedBodies[0]).toMatchObject({
      job_name: 'dtcshield:scan-poller',
      source: 'site:dtcshield',
      status: 'failed',
      summary: null,
      error_message: 'poller failed on tick',
      schedule_label: '*/2 * * * *',
    })
  })

  it('fails closed on 302 redirect responses (redirect: manual, cancels body, never follows, calls onReportError)', async () => {
    const token = 'secret-redirect-token-999'
    const cancelSpy = vi.fn(async () => undefined)
    const onReportError = vi.fn()
    const redirectFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual')
      return {
        status: 302,
        ok: false,
        headers: new Headers({ location: 'https://evil.example/steal-token' }),
        body: { cancel: cancelSpy },
      } as unknown as Response
    })

    const res = await reportCronRun(
      {
        job_name: 'anglecue:credits-maintenance',
        source: 'site:anglecue',
        status: 'ok',
        duration_ms: 15,
        summary: 'ok',
        error_message: null,
        schedule_label: '0 * * * *',
        started_at: '2026-12-26T00:00:00.000Z',
        finished_at: '2026-12-26T00:00:00.015Z',
      },
      {
        consoleUrl: 'https://console.aisaaskit.app',
        controlToken: token,
        fetchImpl: redirectFetch as unknown as typeof fetch,
        onReportError,
      },
    )

    expect(redirectFetch).toHaveBeenCalledTimes(1)
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ reported: false, skipped: false, status: 302 })
    expect(onReportError).toHaveBeenCalledTimes(1)
    const err = onReportError.mock.calls[0]![0] as Error
    expect(err.message).toContain('302')
    expect(err.message).not.toContain(token)
  })

  it('prefers serviceBinding.fetch over fetchImpl and supports omitted consoleUrl via dashboard.internal', async () => {
    const bindingCalls: Array<{ url: string; init?: RequestInit; body: ManagedCronReportPayload }> =
      []
    const bindingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      bindingCalls.push({
        url: String(input),
        init,
        body: JSON.parse(String(init?.body)) as ManagedCronReportPayload,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const fallbackFetch = vi.fn(async () => {
      throw new Error('fetchImpl should not be called when serviceBinding is provided')
    })

    // 1. With serviceBinding and explicit consoleUrl
    const out1 = await runManagedCron(
      {
        jobName: 'dtcshield:credits-maintenance',
        projectId: 'dtcshield',
        consoleUrl: 'https://console.aisaaskit.app',
        controlToken: 'binding-token-1',
        serviceBinding: { fetch: bindingFetch },
        fetchImpl: fallbackFetch as unknown as typeof fetch,
      },
      async () => ({ summary: 'via binding with url' }),
    )
    expect(out1).toEqual({ summary: 'via binding with url' })
    expect(fallbackFetch).not.toHaveBeenCalled()
    expect(bindingFetch).toHaveBeenCalledTimes(1)
    expect(bindingCalls[0]!.url).toBe('https://console.aisaaskit.app/v1/control/cron/report')
    expect(bindingCalls[0]!.init?.redirect).toBe('manual')
    expect((bindingCalls[0]!.init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer binding-token-1',
    )

    // 2. With serviceBinding and omitted consoleUrl -> defaults to https://dashboard.internal
    const out2 = await runManagedCron(
      {
        jobName: 'listvaro:credits-maintenance',
        projectId: 'listvaro',
        controlToken: 'binding-token-2',
        serviceBinding: { fetch: bindingFetch },
      },
      async () => 'via binding default host',
    )
    expect(out2).toBe('via binding default host')
    expect(bindingFetch).toHaveBeenCalledTimes(2)
    expect(bindingCalls[1]!.url).toBe('https://dashboard.internal/v1/control/cron/report')
    expect(bindingCalls[1]!.init?.redirect).toBe('manual')
    expect(bindingCalls[1]!.body.summary).toBe('via binding default host')
  })
})
