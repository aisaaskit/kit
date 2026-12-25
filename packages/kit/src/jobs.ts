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
