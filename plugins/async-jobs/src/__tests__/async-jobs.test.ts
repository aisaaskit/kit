import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createNodeSqliteAdapter } from '@aisaaskit/kit/adapters'
import { createCreditsLedger } from '@aisaaskit/kit/credits'
import {
  buildAsyncJobsSchemaStatements,
  createJobRunnerWithCredits,
  createJobSseStreamResponse,
  isJobLeaseLostError,
  JobLeaseLostError,
  SqlResumableJobStore,
  type AsyncJobStore,
} from '../index.js'

function createSqliteJobStore() {
  const db = new DatabaseSync(':memory:')
  const adapter = createNodeSqliteAdapter(db)
  return new SqlResumableJobStore(adapter)
}

async function readFullStreamText(res: Response): Promise<string> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let out = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  out += decoder.decode()
  return out
}

describe('@aisaaskit/plugin-async-jobs', () => {
  it('persists full job state transitions, idempotencyKey dedup/conflict, retry counts, and timeout reclamation in SQLite', async () => {
    const store = createSqliteJobStore()
    await store.init()

    const t0 = 1_700_000_000_000
    const first = await store.enqueueJob({
      jobType: 'video_render',
      accountId: 'acct_1',
      idempotencyKey: 'render-100',
      input: { resolution: '1080p' },
      maxAttempts: 2,
      timeoutMs: 5_000,
      nowMs: t0,
    })
    expect(first.alreadyExists).toBe(false)
    expect(first.job.status).toBe('queued')

    // Same idempotency key + same input returns existing job
    const dup = await store.enqueueJob({
      jobType: 'video_render',
      accountId: 'acct_1',
      idempotencyKey: 'render-100',
      input: { resolution: '1080p' },
      nowMs: t0 + 10,
    })
    expect(dup.alreadyExists).toBe(true)
    expect(dup.job.jobId).toBe(first.job.jobId)

    // Same idempotency key + different payload throws IDEMPOTENCY_CONFLICT
    await expect(
      store.enqueueJob({
        jobType: 'video_render',
        accountId: 'acct_1',
        idempotencyKey: 'render-100',
        input: { resolution: '4k' },
        nowMs: t0 + 20,
      }),
    ).rejects.toThrow(/different payload/i)

    // Attempt 1 starts and times out -> requeued since attempts (1) < maxAttempts (2)
    const started1 = await store.startJob(first.job.jobId, { timeoutMs: 5_000, nowMs: t0 + 100 })
    expect(started1.status).toBe('running')
    expect(started1.attempts).toBe(1)

    await store.reportProgress(first.job.jobId, 45, {
      message: 'Encoding frames',
      previewPatch: { frame: 45 },
      nowMs: t0 + 500,
    })

    const reclaimed1 = await store.reclaimTimedOutJobs(t0 + 6_000)
    expect(reclaimed1.requeued).toHaveLength(1)
    expect(reclaimed1.requeued[0]?.status).toBe('queued')
    expect(reclaimed1.failed).toHaveLength(0)

    // Attempt 2 starts and times out -> permanently failed since attempts (2) >= maxAttempts (2)
    const started2 = await store.startJob(first.job.jobId, { timeoutMs: 5_000, nowMs: t0 + 7_000 })
    expect(started2.attempts).toBe(2)

    const reclaimed2 = await store.reclaimTimedOutJobs(t0 + 13_000)
    expect(reclaimed2.requeued).toHaveLength(0)
    expect(reclaimed2.failed).toHaveLength(1)
    expect(reclaimed2.failed[0]?.status).toBe('failed')
  })

  it('atomically reserves credits, commits actual credits on success, fires completion email hook, and replays idempotently without double-charging', async () => {
    const store = createSqliteJobStore()
    await store.init()
    const ledger = createCreditsLedger()
    await ledger.init()
    await ledger.grant({ accountId: 'acct_pro', amount: 100, source: 'topup' })

    const emailHook = vi.fn()
    const runner = createJobRunnerWithCredits({
      store,
      credits: ledger,
      onCompleteEmail: emailHook,
    })

    const run1 = await runner.runJob({
      jobType: 'deep_audit',
      accountId: 'acct_pro',
      idempotencyKey: 'audit-42',
      creditsCost: 30,
      resolveActualCredits: (res: { pages: number }) => res.pages * 10,
      run: async (ctx) => {
        await ctx.updateProgress(50, 'Scanning pages', { scanned: 1 })
        return { pages: 2 }
      },
    })

    expect(run1.replayed).toBe(false)
    expect(run1.creditsCommitted).toBe(true)
    expect(run1.creditsRefunded).toBe(false)
    expect(run1.emailNotified).toBe(true)
    expect(run1.job.status).toBe('completed')
    expect(run1.job.creditsSettled).toBe(20)
    expect(run1.job.result).toEqual({ pages: 2 })
    // 100 - 20 settled (10 unused reserved credits automatically returned!)
    expect((await ledger.getBalance('acct_pro')).available).toBe(80)
    expect((await ledger.getBalance('acct_pro')).reserved).toBe(0)
    expect(emailHook).toHaveBeenCalledTimes(1)

    // Replaying same idempotencyKey returns completed job without re-charging credits
    const runReplay = await runner.runJob({
      jobType: 'deep_audit',
      accountId: 'acct_pro',
      idempotencyKey: 'audit-42',
      creditsCost: 30,
      run: async () => {
        throw new Error('Should never execute on completed replay')
      },
    })
    expect(runReplay.replayed).toBe(true)
    expect((await ledger.getBalance('acct_pro')).available).toBe(80)
  })

  it('refunds 100% of reserved credits automatically on handler error, timeout, or insufficient balance', async () => {
    const store = createSqliteJobStore()
    await store.init()
    const ledger = createCreditsLedger()
    await ledger.init()
    await ledger.grant({ accountId: 'acct_user', amount: 50, source: 'topup' })

    const runner = createJobRunnerWithCredits({
      store,
      credits: ledger,
    })

    // 1. Handler throws -> 100% credits refunded
    const failedRun = await runner.runJob({
      jobType: 'image_gen',
      accountId: 'acct_user',
      creditsCost: 25,
      run: async () => {
        throw new Error('Upstream GPU 503')
      },
    })
    expect(failedRun.job.status).toBe('failed')
    expect(failedRun.creditsRefunded).toBe(true)
    expect((await ledger.getBalance('acct_user')).available).toBe(50)
    expect((await ledger.getBalance('acct_user')).reserved).toBe(0)

    // 2. Handler times out -> 100% credits refunded
    const timedOutRun = await runner.runJob({
      jobType: 'slow_task',
      accountId: 'acct_user',
      creditsCost: 40,
      timeoutMs: 120,
      run: async (ctx) => {
        await new Promise((resolve) => {
          const id = setTimeout(resolve, 1_000)
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(id)
            resolve(undefined)
          })
        })
        return { done: true }
      },
    })
    expect(timedOutRun.job.status).toBe('failed')
    expect(timedOutRun.creditsRefunded).toBe(true)
    expect(timedOutRun.error).toMatch(/timed out/i)
    expect((await ledger.getBalance('acct_user')).available).toBe(50)

    // 3. Insufficient credits -> throws BEFORE handler runs
    const handlerSpy = vi.fn()
    await expect(
      runner.runJob({
        jobType: 'expensive_task',
        accountId: 'acct_user',
        creditsCost: 999,
        run: handlerSpy,
      }),
    ).rejects.toThrow()
    expect(handlerSpy).not.toHaveBeenCalled()
    expect((await ledger.getBalance('acct_user')).available).toBe(50)

    // 4. Reclaiming a crashed/orphaned timed-out job also refunds its reserved credits
    const orphan = await store.enqueueJob({
      jobType: 'crashed_worker',
      accountId: 'acct_user',
      maxAttempts: 1,
      timeoutMs: 1_000,
      nowMs: 1_000,
    })
    const opId = `asyncjob:${orphan.job.jobId}:attempt:1`
    await ledger.reserve({
      operationId: opId,
      accountId: 'acct_user',
      feature: 'crashed_worker',
      amount: 20,
    })
    await store.startJob(orphan.job.jobId, {
      timeoutMs: 1_000,
      creditOperationId: opId,
      creditsReserved: 20,
      nowMs: 1_000,
    })
    expect((await ledger.getBalance('acct_user')).available).toBe(30)

    const reclaimed = await runner.reclaimTimedOutAndRefund(5_000)
    expect(reclaimed.failed).toHaveLength(1)
    expect(reclaimed.refundedJobIds).toContain(orphan.job.jobId)
    expect((await ledger.getBalance('acct_user')).available).toBe(50)
  })

  it('streams SSE status, progress, and terminal completed events via standard Web ReadableStream', async () => {
    const store = createSqliteJobStore()
    await store.init()

    const { job } = await store.enqueueJob({ jobType: 'report_export', accountId: 'acct_sse' })
    await store.startJob(job.jobId)

    const res = createJobSseStreamResponse(store, job.jobId, {
      pollIntervalMs: 25,
      heartbeatIntervalMs: 5_000,
      maxDurationMs: 5_000,
    })
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(res.headers.get('cache-control')).toContain('no-cache')

    // Drive progress updates asynchronously while reading the SSE stream
    setTimeout(async () => {
      await store.reportProgress(job.jobId, 60, { message: 'Rendering PDF' })
      setTimeout(async () => {
        await store.completeJob(job.jobId, { result: { url: 'https://cdn.example.com/r.pdf' } })
      }, 45)
    }, 35)

    const text = await readFullStreamText(res)
    expect(text).toContain('event: status')
    expect(text).toContain('event: progress')
    expect(text).toContain('Rendering PDF')
    expect(text).toContain('event: completed')
    expect(text).toContain('https://cdn.example.com/r.pdf')

    // Non-existent job emits error event and closes cleanly
    const missingRes = createJobSseStreamResponse(store, 'job_missing', { pollIntervalMs: 20 })
    const missingText = await readFullStreamText(missingRes)
    expect(missingText).toContain('event: error')
    expect(missingText).toContain('job_not_found')
  })

  it('v0.8.1 regressions: resets credits_refunded on Attempt 2+ retry for full refund on cancel/timeout and fences out zombie Attempt 1', async () => {
    const store = createSqliteJobStore()
    await store.init()
    const ledger = createCreditsLedger()
    await ledger.init()
    await ledger.grant({ accountId: 'acct_retry', amount: 100, source: 'topup' })

    let clock = 1_700_000_000_000
    const runner = createJobRunnerWithCredits({
      store,
      credits: ledger,
      now: () => clock,
    })

    // 1. Attempt 1 fails & refunds -> job is requeued with creditsRefunded=true
    const attempt1Fail = await runner.runJob({
      jobType: 'retryable_render',
      accountId: 'acct_retry',
      idempotencyKey: 'retry-refund-1',
      creditsCost: 25,
      maxAttempts: 3,
      timeoutMs: 5_000,
      run: async () => {
        throw new Error('transient_network_error')
      },
    })
    expect(attempt1Fail.job.status).toBe('queued')
    expect(attempt1Fail.job.attempts).toBe(1)
    expect(attempt1Fail.job.creditsRefunded).toBe(true)
    expect((await ledger.getBalance('acct_retry')).available).toBe(100)

    // 2. Attempt 2 starts (must reset creditsRefunded=false, creditsSettled=null), then times out & is reclaimed -> full refund!
    const op2 = `asyncjob:${attempt1Fail.job.jobId}:attempt:2`
    await ledger.reserve({
      operationId: op2,
      accountId: 'acct_retry',
      feature: 'retryable_render',
      amount: 25,
    })
    const started2 = await store.startJob(attempt1Fail.job.jobId, {
      timeoutMs: 5_000,
      creditOperationId: op2,
      creditsReserved: 25,
      nowMs: clock,
    })
    expect(started2.attempts).toBe(2)
    expect(started2.creditsRefunded).toBe(false)
    expect(started2.creditsSettled).toBeNull()
    expect((await ledger.getBalance('acct_retry')).available).toBe(75)

    // Reclaim Attempt 2 after timeout -> MUST refund Attempt 2's 25 credits!
    clock += 10_000
    const reclaimed2 = await runner.reclaimTimedOutAndRefund(clock)
    expect(reclaimed2.requeued).toHaveLength(1)
    expect(reclaimed2.refundedJobIds).toContain(attempt1Fail.job.jobId)
    expect((await ledger.getBalance('acct_retry')).available).toBe(100)

    // Attempt 3 starts and is canceled via cancelAndRefund -> MUST also refund Attempt 3's 25 credits!
    const op3 = `asyncjob:${attempt1Fail.job.jobId}:attempt:3`
    await ledger.reserve({
      operationId: op3,
      accountId: 'acct_retry',
      feature: 'retryable_render',
      amount: 25,
    })
    const started3 = await store.startJob(attempt1Fail.job.jobId, {
      timeoutMs: 5_000,
      creditOperationId: op3,
      creditsReserved: 25,
      nowMs: clock,
    })
    expect(started3.creditsRefunded).toBe(false)
    expect((await ledger.getBalance('acct_retry')).available).toBe(75)

    const canceled3 = await runner.cancelAndRefund(attempt1Fail.job.jobId, 'user_aborted')
    expect(canceled3.status).toBe('canceled')
    expect(canceled3.creditsRefunded).toBe(true)
    expect((await ledger.getBalance('acct_retry')).available).toBe(100)

    // 3. Zombie Attempt 1 fencing: Attempt 1 stalls, lease is reclaimed, Attempt 2 starts;
    //    Zombie Attempt 1 wakes up (progress + completion OR error) and MUST NOT clobber Attempt 2!
    let releaseZombieAttempt1!: (value: { zombie: true }) => void
    const zombiePromise = new Promise<{ zombie: true }>((resolve) => {
      releaseZombieAttempt1 = resolve
    })
    let zombieAttempt1UpdateProgress!: (p: number, m?: string) => Promise<void>
    let attempt1StartedResolve!: () => void
    const attempt1Started = new Promise<void>((r) => {
      attempt1StartedResolve = r
    })

    const emailSpy = vi.fn()
    const fencedRunner = createJobRunnerWithCredits({
      store,
      credits: ledger,
      onCompleteEmail: emailSpy,
      now: () => clock,
    })

    const attempt1RunPromise = fencedRunner.runJob({
      jobType: 'zombie_test',
      accountId: 'acct_retry',
      idempotencyKey: 'zombie-fence-1',
      creditsCost: 20,
      maxAttempts: 2,
      timeoutMs: 60_000,
      run: async (ctx) => {
        zombieAttempt1UpdateProgress = ctx.updateProgress
        attempt1StartedResolve()
        return zombiePromise
      },
    })

    await attempt1Started
    const jobAfterStart1 = (await store.getJobByIdempotencyKey('zombie-fence-1'))!
    expect(jobAfterStart1.attempts).toBe(1)
    expect((await ledger.getBalance('acct_retry')).available).toBe(80)

    // Reclaim Attempt 1's expired lease and start Attempt 2 concurrently
    clock += 120_000
    const reclaimedZombie = await fencedRunner.reclaimTimedOutAndRefund(clock)
    expect(reclaimedZombie.requeued).toHaveLength(1)
    expect((await ledger.getBalance('acct_retry')).available).toBe(100)

    let releaseAttempt2!: (value: { winner: 2 }) => void
    const attempt2Promise = new Promise<{ winner: 2 }>((resolve) => {
      releaseAttempt2 = resolve
    })
    let attempt2StartedResolve!: () => void
    const attempt2Started = new Promise<void>((r) => {
      attempt2StartedResolve = r
    })

    const attempt2RunPromise = fencedRunner.runJob({
      jobType: 'zombie_test',
      accountId: 'acct_retry',
      idempotencyKey: 'zombie-fence-1',
      creditsCost: 20,
      maxAttempts: 2,
      timeoutMs: 60_000,
      run: async (ctx) => {
        await ctx.updateProgress(55, 'Attempt 2 active')
        attempt2StartedResolve()
        return attempt2Promise
      },
    })

    await attempt2Started

    // Zombie Attempt 1 tries to report progress and complete — MUST be fenced out!
    await zombieAttempt1UpdateProgress(99, 'Zombie progress overwrite')
    const stateAfterZombieProgress = (await store.getJob(jobAfterStart1.jobId))!
    expect(stateAfterZombieProgress.attempts).toBe(2)
    expect(stateAfterZombieProgress.progress).toBe(55)
    expect(stateAfterZombieProgress.progressMessage).toBe('Attempt 2 active')

    // Direct store-level fence check: zombie Attempt 1 calling failJob/completeJob is a no-op
    await store.failJob(jobAfterStart1.jobId, {
      error: 'zombie_attempt_1_error',
      creditsRefunded: true,
      expectedAttempts: 1,
    })
    const stateAfterZombieFail = (await store.getJob(jobAfterStart1.jobId))!
    expect(stateAfterZombieFail.status).toBe('running')
    expect(stateAfterZombieFail.attempts).toBe(2)
    expect(stateAfterZombieFail.creditsRefunded).toBe(false)

    // Zombie Attempt 1 resolves its handler -> runner sees stale attempt, does NOT commit or overwrite Attempt 2!
    releaseZombieAttempt1({ zombie: true })
    const zombieResult = await attempt1RunPromise
    expect(zombieResult.creditsCommitted).toBe(false)
    expect(zombieResult.emailNotified).toBe(false)
    expect(emailSpy).not.toHaveBeenCalled()

    const stateStillAttempt2 = (await store.getJob(jobAfterStart1.jobId))!
    expect(stateStillAttempt2.status).toBe('running')
    expect(stateStillAttempt2.attempts).toBe(2)

    // Attempt 2 completes cleanly and settles 20 credits once
    releaseAttempt2({ winner: 2 })
    const attempt2Result = await attempt2RunPromise
    expect(attempt2Result.creditsCommitted).toBe(true)
    expect(attempt2Result.job.status).toBe('completed')
    expect(attempt2Result.job.result).toEqual({ winner: 2 })
    expect(emailSpy).toHaveBeenCalledTimes(1)
    expect((await ledger.getBalance('acct_retry')).available).toBe(80)
  })

  it('v0.8.2 regression: CAS-completes job before committing credits so lease reclaim before completeJob never double-charges or emails', async () => {
    const baseStore = createSqliteJobStore()
    await baseStore.init()
    const ledger = createCreditsLedger()
    await ledger.init()
    await ledger.grant({ accountId: 'acct_cas', amount: 100, source: 'topup' })

    let clock = 1_700_000_000_000
    let injectedReclaim = false

    // Intercept completeJob to simulate reclaimTimedOutJobs racing right AFTER Attempt 1's
    // handler finishes and BEFORE completeJob's SQL CAS executes.
    const racingStore: AsyncJobStore = {
      init: () => baseStore.init(),
      enqueueJob: (input) => baseStore.enqueueJob(input),
      getJob: (jobId) => baseStore.getJob(jobId),
      getJobByIdempotencyKey: (key) => baseStore.getJobByIdempotencyKey(key),
      startJob: (jobId, opts) => baseStore.startJob(jobId, opts),
      reportProgress: (jobId, progress, opts) => baseStore.reportProgress(jobId, progress, opts),
      async completeJob(jobId, opts) {
        if (!injectedReclaim) {
          injectedReclaim = true
          // Advance clock past lease expiry and reclaim job back to 'queued' right before CAS!
          clock += 120_000
          const reclaimed = await baseStore.reclaimTimedOutJobs(clock)
          expect(reclaimed.requeued).toHaveLength(1)
          expect(reclaimed.requeued[0]?.status).toBe('queued')
        }
        return baseStore.completeJob(jobId, opts)
      },
      failJob: (jobId, opts) => baseStore.failJob(jobId, opts),
      cancelJob: (jobId, opts) => baseStore.cancelJob(jobId, opts),
      markCreditsRefunded: (jobId, nowMs, fence) =>
        baseStore.markCreditsRefunded(jobId, nowMs, fence),
      reclaimTimedOutJobs: (nowMs) => baseStore.reclaimTimedOutJobs(nowMs),
      listJobs: (opts) => baseStore.listJobs(opts),
    }

    // Also verify direct store.completeJob throws structured JOB_LEASE_LOST when changes === 0
    const directJob = await baseStore.enqueueJob({
      jobType: 'direct_cas_check',
      accountId: 'acct_cas',
      maxAttempts: 2,
      timeoutMs: 5_000,
      nowMs: clock,
    })
    await baseStore.startJob(directJob.job.jobId, { timeoutMs: 5_000, nowMs: clock })
    await baseStore.reclaimTimedOutJobs(clock + 10_000)
    await expect(
      baseStore.completeJob(directJob.job.jobId, {
        result: { stale: true },
        expectedAttempts: 1,
        nowMs: clock + 10_001,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(JobLeaseLostError)
      expect(isJobLeaseLostError(err)).toBe(true)
      expect((err as JobLeaseLostError).code).toBe('JOB_LEASE_LOST')
      expect((err as JobLeaseLostError).currentStatus).toBe('queued')
      return true
    })

    const commitSpy = vi.spyOn(ledger, 'commit')
    const emailSpy = vi.fn()
    const runner = createJobRunnerWithCredits({
      store: racingStore,
      credits: ledger,
      onCompleteEmail: emailSpy,
      now: () => clock,
    })

    // 1. Attempt 1 runs handler to completion, then loses lease to reclaimTimedOutJobs right before completeJob
    const attempt1Result = await runner.runJob({
      jobType: 'race_render',
      accountId: 'acct_cas',
      idempotencyKey: 'race-cas-1',
      creditsCost: 20,
      maxAttempts: 2,
      timeoutMs: 30_000,
      run: async () => ({ attempt: 1 }),
    })

    expect(attempt1Result.creditsCommitted).toBe(false)
    expect(attempt1Result.leaseLost).toBe(true)
    expect(attempt1Result.creditsRefunded).toBe(true)
    expect(attempt1Result.emailNotified).toBe(false)
    expect(attempt1Result.job.status).toBe('queued')
    expect(commitSpy).not.toHaveBeenCalled()
    expect(emailSpy).not.toHaveBeenCalled()
    expect((await ledger.getBalance('acct_cas')).available).toBe(100)
    expect((await ledger.getBalance('acct_cas')).reserved).toBe(0)

    // 2. Attempt 2 picks up the requeued job, completes cleanly, commits credits ONCE, and emails ONCE
    const attempt2Result = await runner.runJob({
      jobType: 'race_render',
      accountId: 'acct_cas',
      idempotencyKey: 'race-cas-1',
      creditsCost: 20,
      maxAttempts: 2,
      timeoutMs: 30_000,
      run: async () => ({ attempt: 2 }),
    })

    expect(attempt2Result.creditsCommitted).toBe(true)
    expect(attempt2Result.leaseLost).toBeUndefined()
    expect(attempt2Result.emailNotified).toBe(true)
    expect(attempt2Result.job.status).toBe('completed')
    expect(attempt2Result.job.attempts).toBe(2)
    expect(attempt2Result.job.result).toEqual({ attempt: 2 })
    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(emailSpy).toHaveBeenCalledTimes(1)
    // Total deduction is strictly 20 credits (100 -> 80), NOT 40!
    expect((await ledger.getBalance('acct_cas')).available).toBe(80)
    expect((await ledger.getBalance('acct_cas')).reserved).toBe(0)
  })

  it('v0.8.3 regression: preserves completion & reservation lock when credits.commit() fails after winning CAS (retries once, never releases or fails job)', async () => {
    const store = createSqliteJobStore()
    await store.init()
    const ledger = createCreditsLedger()
    await ledger.init()
    await ledger.grant({ accountId: 'acct_commit_guard', amount: 100, source: 'topup' })

    const failJobSpy = vi.spyOn(store, 'failJob')
    const releaseSpy = vi.spyOn(ledger, 'release')
    const realCommit = ledger.commit.bind(ledger)

    // Case 1: credits.commit throws once (transient), succeeds on in-place idempotent retry -> settles cleanly
    let transientCalls = 0
    const commitSpy = vi.spyOn(ledger, 'commit').mockImplementation(async (opId, opts) => {
      transientCalls += 1
      if (transientCalls === 1) {
        throw new Error('transient D1 commit timeout')
      }
      return realCommit(opId, opts)
    })

    const emailSpy = vi.fn()
    const runner = createJobRunnerWithCredits({
      store,
      credits: ledger,
      onCompleteEmail: emailSpy,
    })

    const recovered = await runner.runJob({
      jobType: 'report_gen',
      accountId: 'acct_commit_guard',
      idempotencyKey: 'commit-retry-ok',
      creditsCost: 25,
      run: async () => ({ reportId: 'rep_1' }),
    })

    expect(recovered.creditsCommitted).toBe(true)
    expect(recovered.creditsRefunded).toBe(false)
    expect(recovered.commitError).toBeUndefined()
    expect(recovered.error).toBeUndefined()
    expect(recovered.emailNotified).toBe(true)
    expect(recovered.job.status).toBe('completed')
    expect(recovered.job.result).toEqual({ reportId: 'rep_1' })
    expect(recovered.job.creditsSettled).toBe(25)
    expect(commitSpy).toHaveBeenCalledTimes(2)
    expect(releaseSpy).toHaveBeenCalledTimes(0)
    expect(failJobSpy).toHaveBeenCalledTimes(0)
    expect(emailSpy).toHaveBeenCalledTimes(1)
    expect((await ledger.getBalance('acct_commit_guard')).available).toBe(75)
    expect((await ledger.getBalance('acct_commit_guard')).reserved).toBe(0)

    // Case 2: credits.commit fails on both initial call & retry -> NEVER calls release() or failJob(),
    // preserves status='completed' and reservation lock for reconciliation, skips completion email
    commitSpy.mockReset()
    commitSpy.mockRejectedValue(new Error('persistent ledger 503'))
    emailSpy.mockClear()

    const uncommited = await runner.runJob({
      jobType: 'report_gen',
      accountId: 'acct_commit_guard',
      idempotencyKey: 'commit-retry-fail',
      creditsCost: 30,
      run: async () => ({ reportId: 'rep_2' }),
    })

    expect(uncommited.creditsCommitted).toBe(false)
    expect(uncommited.creditsRefunded).toBe(false)
    expect(uncommited.emailNotified).toBe(false)
    expect(uncommited.commitError).toContain('persistent ledger 503')
    expect(uncommited.error).toContain('persistent ledger 503')
    expect(uncommited.job.status).toBe('completed')
    expect(uncommited.job.result).toEqual({ reportId: 'rep_2' })
    expect(uncommited.job.creditsSettled).toBe(30)
    expect(commitSpy).toHaveBeenCalledTimes(2)
    expect(releaseSpy).toHaveBeenCalledTimes(0)
    expect(failJobSpy).toHaveBeenCalledTimes(0)
    expect(emailSpy).not.toHaveBeenCalled()

    // Persisted DB state remains 'completed' with creditsRefunded=false
    const persisted = (await store.getJob(uncommited.job.jobId))!
    expect(persisted.status).toBe('completed')
    expect(persisted.creditsRefunded).toBe(false)
    expect(persisted.creditsSettled).toBe(30)

    // Reservation lock stays intact (available 75 - 30 = 45, reserved = 30) so reconciliation can settle later!
    const balLocked = await ledger.getBalance('acct_commit_guard')
    expect(balLocked.available).toBe(45)
    expect(balLocked.reserved).toBe(30)

    // Reconciler later retries commit(creditOperationId) and settles cleanly
    await realCommit(persisted.creditOperationId!, { actualAmount: 30 })
    const balReconciled = await ledger.getBalance('acct_commit_guard')
    expect(balReconciled.available).toBe(45)
    expect(balReconciled.reserved).toBe(0)

    // Case 3: rethrowOnFailure=true rethrows commit error while STILL never calling release() or failJob()
    commitSpy.mockClear()
    await expect(
      runner.runJob({
        jobType: 'report_gen',
        accountId: 'acct_commit_guard',
        idempotencyKey: 'commit-retry-rethrow',
        creditsCost: 15,
        rethrowOnFailure: true,
        run: async () => ({ reportId: 'rep_3' }),
      }),
    ).rejects.toThrow('persistent ledger 503')

    expect(commitSpy).toHaveBeenCalledTimes(2)
    expect(releaseSpy).toHaveBeenCalledTimes(0)
    expect(failJobSpy).toHaveBeenCalledTimes(0)
    const persisted3 = (await store.getJobByIdempotencyKey('commit-retry-rethrow'))!
    expect(persisted3.status).toBe('completed')
    expect((await ledger.getBalance('acct_commit_guard')).reserved).toBe(15)
  })

  it('generates MySQL-safe DDL without TEXT DEFAULT literals and with inline VARCHAR(191) secondary indexes', () => {
    const mysqlStmts = buildAsyncJobsSchemaStatements('app_', 'mysql')
    expect(mysqlStmts).toHaveLength(1)
    expect(mysqlStmts[0]).not.toMatch(/\bTEXT\s+NOT\s+NULL\s+DEFAULT\b/i)
    expect(mysqlStmts[0]).toContain('VARCHAR(191)')
    expect(mysqlStmts[0]).toContain('INDEX idx_app_async_jobs_status_lease (status, lease_expires_at_ms)')
    expect(mysqlStmts[0]).toContain('INDEX idx_app_async_jobs_account (account_id, created_at_ms)')

    const pgStmts = buildAsyncJobsSchemaStatements('app_', 'postgres')
    expect(pgStmts).toHaveLength(3)
    expect(pgStmts[0]).not.toMatch(/\bTEXT\s+NOT\s+NULL\s+DEFAULT\b/i)
  })
})
