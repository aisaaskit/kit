import { resolveFetchImpl } from './_fetch.js'
import type { ServiceBindingFetcher } from './analytics.js'

export type JobStatus = 'pending' | 'running' | 'completed' | 'failed'
export type JobStepStatus = 'pending' | 'running' | 'completed' | 'failed'

export interface JobStepCheckpoint {
  name: string
  status: JobStepStatus
  output?: unknown
  error?: string
  attempts: number
  updatedAt: string
}

export interface ResumableJobState<TPreview = Record<string, unknown>> {
  jobId: string
  status: JobStatus
  completedSteps: number
  totalSteps: number
  progressRatio: number
  preview: TPreview
  steps: Record<string, JobStepCheckpoint>
  createdAt: string
  updatedAt: string
}

export interface ResumableJobStore {
  get(jobId: string): Promise<ResumableJobState | null>
  save(state: ResumableJobState): Promise<void>
}

export class InMemoryResumableJobStore implements ResumableJobStore {
  private readonly jobs = new Map<string, ResumableJobState>()

  async get(jobId: string): Promise<ResumableJobState | null> {
    const state = this.jobs.get(jobId)
    return state ? structuredClone(state) : null
  }

  async save(state: ResumableJobState): Promise<void> {
    this.jobs.set(state.jobId, structuredClone(state))
  }
}

export interface ResumableJobStep<TContext = Record<string, unknown>> {
  name: string
  run: (ctx: {
    jobId: string
    previousOutputs: Record<string, unknown>
    setPreview: (patch: Record<string, unknown>) => void | Promise<void>
    context: TContext
  }) => Promise<unknown>
}

/**
 * Multi-step resumable job runner with durable checkpoints & progress preview.
 * Already-completed steps are skipped on resume; failed steps can be retried cleanly.
 */
export class ResumableJobRunner {
  constructor(private readonly store: ResumableJobStore = new InMemoryResumableJobStore()) {}

  async getState(jobId: string): Promise<ResumableJobState | null> {
    return this.store.get(jobId)
  }

  async run<TContext = Record<string, unknown>>(
    jobId: string,
    steps: readonly ResumableJobStep<TContext>[],
    context: TContext = {} as TContext,
  ): Promise<ResumableJobState> {
    const nowIso = () => new Date().toISOString()
    let state = await this.store.get(jobId)
    if (!state) {
      const created = nowIso()
      const stepMap: Record<string, JobStepCheckpoint> = {}
      for (const s of steps) {
        stepMap[s.name] = {
          name: s.name,
          status: 'pending',
          attempts: 0,
          updatedAt: created,
        }
      }
      state = {
        jobId,
        status: 'running',
        completedSteps: 0,
        totalSteps: steps.length,
        progressRatio: 0,
        preview: {},
        steps: stepMap,
        createdAt: created,
        updatedAt: created,
      }
      await this.store.save(state)
    } else {
      state.status = 'running'
      state.totalSteps = steps.length
      state.updatedAt = nowIso()
      await this.store.save(state)
    }

    const previousOutputs: Record<string, unknown> = {}
    for (const s of steps) {
      const cp = state.steps[s.name]
      if (cp?.status === 'completed') {
        previousOutputs[s.name] = cp.output
      }
    }

    for (const step of steps) {
      const cp = state.steps[step.name] ?? {
        name: step.name,
        status: 'pending' as JobStepStatus,
        attempts: 0,
        updatedAt: nowIso(),
      }
      state.steps[step.name] = cp

      if (cp.status === 'completed') {
        continue
      }

      cp.status = 'running'
      cp.attempts += 1
      cp.error = undefined
      cp.updatedAt = nowIso()
      state.updatedAt = cp.updatedAt
      await this.store.save(state)

      let previewSaveChain: Promise<void> = Promise.resolve()
      try {
        const output = await step.run({
          jobId,
          previousOutputs: { ...previousOutputs },
          setPreview: (patch) => {
            state!.preview = { ...state!.preview, ...patch }
            state!.updatedAt = nowIso()
            const snapshot = structuredClone(state!)
            previewSaveChain = previewSaveChain.then(() => this.store.save(snapshot))
            return previewSaveChain
          },
          context,
        })
        await previewSaveChain
        cp.status = 'completed'
        cp.output = output
        cp.updatedAt = nowIso()
        previousOutputs[step.name] = output

        const completedCount = Object.values(state.steps).filter((c) => c.status === 'completed').length
        state.completedSteps = completedCount
        state.progressRatio = steps.length > 0 ? completedCount / steps.length : 1
        state.updatedAt = cp.updatedAt
        await this.store.save(state)
      } catch (err) {
        await previewSaveChain.catch(() => undefined)
        cp.status = 'failed'
        cp.error = err instanceof Error ? err.message : String(err)
        cp.updatedAt = nowIso()
        state.status = 'failed'
        state.updatedAt = cp.updatedAt
        await this.store.save(state)
        return state
      }
    }

    state.status = 'completed'
    state.completedSteps = steps.length
    state.progressRatio = 1
    state.updatedAt = nowIso()
    await this.store.save(state)
    return state
  }
}

/**
 * Idempotent Cron / Queue consumer wrapper keyed by message/run ID.
 */
export function createIdempotentJobConsumer<TMessage, TResult>(
  handler: (message: TMessage) => Promise<TResult>,
  processedKeys: Set<string> = new Set<string>(),
) {
  return async (
    idempotencyKey: string,
    message: TMessage,
  ): Promise<{ executed: boolean; result?: TResult }> => {
    if (processedKeys.has(idempotencyKey)) {
      return { executed: false }
    }
    const result = await handler(message)
    processedKeys.add(idempotencyKey)
    return { executed: true, result }
  }
}

const MAX_CRON_TEXT_LEN = 400
const DEFAULT_CRON_REPORT_TIMEOUT_MS = 5_000

export interface ManagedCronOptions {
  jobName: string
  projectId?: string
  source?: string
  scheduleLabel?: string
  consoleUrl?: string
  controlToken?: string
  reportSuccess?: boolean
  timeoutMs?: number
  serviceBinding?: ServiceBindingFetcher
  fetchImpl?: typeof fetch
  onReportError?: (err: unknown) => void
}

export interface ManagedCronReportPayload {
  job_name: string
  source: string
  status: 'ok' | 'failed'
  duration_ms: number
  summary: string | null
  error_message: string | null
  schedule_label: string | null
  started_at: string
  finished_at: string
}

export interface ManagedCronReportResult {
  reported: boolean
  skipped: boolean
  status?: number
}

function clampCronText(raw: string | null | undefined, maxLen = MAX_CRON_TEXT_LEN): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length <= maxLen) return trimmed
  return trimmed.slice(0, maxLen)
}

function extractManagedCronSummary(result: unknown): string | null {
  if (typeof result === 'string') {
    return clampCronText(result)
  }
  if (result && typeof result === 'object' && 'summary' in result) {
    const val = (result as { summary?: unknown }).summary
    if (typeof val === 'string') {
      return clampCronText(val)
    }
  }
  return null
}

function sanitizeReportError(err: unknown, controlToken?: string): Error {
  const rawMessage = err instanceof Error ? err.message : String(err)
  const safeMessage =
    controlToken && controlToken.trim().length > 0
      ? rawMessage.split(controlToken.trim()).join('[REDACTED]')
      : rawMessage
  return new Error(safeMessage)
}

/**
 * Best-effort report of a scheduled cron run to AISaaS Console (`POST /v1/control/cron/report`).
 * Silently skips with zero network calls when (`consoleUrl` and `serviceBinding` are both omitted) or `controlToken` is omitted.
 * Never throws, never follows redirects, and never leaks bearer tokens.
 */
export async function reportCronRun(
  payload: ManagedCronReportPayload,
  options: Pick<
    ManagedCronOptions,
    'consoleUrl' | 'controlToken' | 'timeoutMs' | 'serviceBinding' | 'fetchImpl' | 'onReportError'
  >,
): Promise<ManagedCronReportResult> {
  const baseUrl =
    options.consoleUrl?.trim().replace(/\/+$/, '') ||
    (options.serviceBinding ? 'https://dashboard.internal' : '')
  const token = options.controlToken?.trim() ?? ''
  if (!baseUrl || !token) {
    return { reported: false, skipped: true }
  }

  const fetchFn: typeof fetch | undefined = options.serviceBinding
    ? (input, init) => options.serviceBinding!.fetch(input, init)
    : typeof (options.fetchImpl ?? globalThis.fetch) === 'function'
      ? resolveFetchImpl(options.fetchImpl)
      : undefined
  if (!fetchFn) {
    return { reported: false, skipped: true }
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_CRON_REPORT_TIMEOUT_MS
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined

  try {
    const res = await fetchFn(`${baseUrl}/v1/control/cron/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    })
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {})
      const reportErr = new Error(
        `Cron report for "${payload.job_name}" rejected redirect HTTP ${res.status}`,
      )
      if (options.onReportError) {
        options.onReportError(reportErr)
      } else {
        console.warn('[managed-cron-report]', reportErr.message)
      }
      return { reported: false, skipped: false, status: res.status }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      const reportErr = new Error(
        `Cron report for "${payload.job_name}" failed with HTTP ${res.status}`,
      )
      if (options.onReportError) {
        options.onReportError(reportErr)
      } else {
        console.warn('[managed-cron-report]', reportErr.message)
      }
      return { reported: false, skipped: false, status: res.status }
    }
    await res.body?.cancel().catch(() => {})
    return { reported: true, skipped: false, status: res.status }
  } catch (err) {
    const safeErr = sanitizeReportError(err, token)
    if (options.onReportError) {
      options.onReportError(safeErr)
    } else {
      console.warn('[managed-cron-report]', safeErr.message)
    }
    return { reported: false, skipped: false }
  }
}

/**
 * Execute a site scheduled/cron handler with timing, summary/error extraction, and best-effort
 * reporting to AISaaS Console (`POST /v1/control/cron/report`).
 * Business errors thrown by `fn` are recorded as `status: 'failed'` and always re-thrown verbatim.
 */
export async function runManagedCron<T>(
  options: ManagedCronOptions,
  fn: () => Promise<T> | T,
): Promise<T> {
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const projectId = options.projectId?.trim()
  const source = options.source?.trim() || (projectId ? `site:${projectId}` : 'site:unknown')
  const scheduleLabel = options.scheduleLabel?.trim() || null

  try {
    const result = await fn()
    if (options.reportSuccess !== false) {
      const finishedAtMs = Date.now()
      const payload: ManagedCronReportPayload = {
        job_name: options.jobName,
        source,
        status: 'ok',
        duration_ms: Math.max(0, finishedAtMs - startedAtMs),
        summary: extractManagedCronSummary(result),
        error_message: null,
        schedule_label: scheduleLabel,
        started_at: startedAt,
        finished_at: new Date(finishedAtMs).toISOString(),
      }
      await reportCronRun(payload, options)
    }
    return result
  } catch (err) {
    const finishedAtMs = Date.now()
    const rawError = err instanceof Error ? err.message : String(err)
    const payload: ManagedCronReportPayload = {
      job_name: options.jobName,
      source,
      status: 'failed',
      duration_ms: Math.max(0, finishedAtMs - startedAtMs),
      summary: null,
      error_message: clampCronText(rawError),
      schedule_label: scheduleLabel,
      started_at: startedAt,
      finished_at: new Date(finishedAtMs).toISOString(),
    }
    await reportCronRun(payload, options)
    throw err
  }
}
