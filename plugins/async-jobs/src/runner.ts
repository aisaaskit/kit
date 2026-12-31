import { AisaasError } from '@aisaaskit/core'
import { isJobLeaseLostError } from './store.js'
import type {
  AsyncJobRecord,
  JobRunnerWithCreditsOptions,
  ReclaimTimedOutResult,
  RunJobWithCreditsInput,
  RunJobWithCreditsResult,
} from './types.js'

const DEFAULT_TIMEOUT_MS = 60_000

export interface JobRunnerWithCredits {
  runJob<TResult = unknown>(
    input: RunJobWithCreditsInput<TResult>,
  ): Promise<RunJobWithCreditsResult<TResult>>
  cancelAndRefund(jobId: string, reason?: string): Promise<AsyncJobRecord>
  reclaimTimedOutAndRefund(nowMs?: number): Promise<
    ReclaimTimedOutResult & { refundedJobIds: string[] }
  >
}

function isAbortOrTimeoutError(err: unknown, timedOut: boolean): boolean {
  if (timedOut) return true
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return true
  }
  return false
}

/**
 * Credits-governed async job runner:
 * 1. Idempotently creates or resolves the job in `SqlResumableJobStore`
 * 2. Atomically pre-authorizes (`reserve`) credits BEFORE starting execution
 * 3. Commits exact or actual credits on success and fires optional best-effort completion email hook
 * 4. Automatically refunds (`release`) 100% of reserved credits on handler error, timeout, or cancellation
 */
export function createJobRunnerWithCredits(
  options: JobRunnerWithCreditsOptions,
): JobRunnerWithCredits {
  const defaultTimeoutMs = Math.max(
    100,
    Math.floor(options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
  )
  const defaultMaxAttempts = Math.max(1, Math.floor(options.defaultMaxAttempts ?? 1))
  const now = options.now ?? (() => Date.now())

  const releaseReservedCreditsSafe = async (
    operationId: string | null,
    reason: string,
  ): Promise<boolean> => {
    if (!operationId) return false
    try {
      await options.credits.release(operationId, reason)
      return true
    } catch {
      return false
    }
  }

  return {
    async runJob<TResult = unknown>(
      input: RunJobWithCreditsInput<TResult>,
    ): Promise<RunJobWithCreditsResult<TResult>> {
      const accountId = input.accountId.trim()
      if (!accountId) {
        throw new AisaasError('VALIDATION_ERROR', 'accountId must be non-empty')
      }
      if (!Number.isInteger(input.creditsCost) || input.creditsCost <= 0) {
        throw new AisaasError('VALIDATION_ERROR', 'creditsCost must be a positive integer')
      }

      const timeoutMs = Math.max(100, Math.floor(input.timeoutMs ?? defaultTimeoutMs))
      const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? defaultMaxAttempts))
      const feature = input.feature?.trim() || input.jobType.trim()

      const enqueued = await options.store.enqueueJob<TResult>({
        jobId: input.jobId,
        jobType: input.jobType,
        accountId,
        idempotencyKey: input.idempotencyKey,
        input: input.input,
        maxAttempts,
        timeoutMs,
        metadata: input.metadata,
        nowMs: now(),
      })

      const job = enqueued.job
      if (enqueued.alreadyExists && job.status === 'completed') {
        return {
          job,
          replayed: true,
          creditsCommitted: false,
          creditsRefunded: false,
          emailNotified: false,
        }
      }
      if (enqueued.alreadyExists && job.status === 'running') {
        return {
          job,
          replayed: true,
          creditsCommitted: false,
          creditsRefunded: false,
          emailNotified: false,
        }
      }

      const nextAttemptNo = job.attempts + 1
      const creditOperationId = `asyncjob:${job.jobId}:attempt:${nextAttemptNo}`
      const reservationTtlMs = Math.max(
        timeoutMs + 30_000,
        Math.floor(input.reservationTtlMs ?? timeoutMs * 2),
      )

      // 1. Atomic credit pre-authorization BEFORE starting the job
      try {
        await options.credits.reserve({
          operationId: creditOperationId,
          accountId,
          feature,
          amount: input.creditsCost,
          ttlMs: reservationTtlMs,
        })
      } catch (reserveErr) {
        const message =
          reserveErr instanceof Error ? reserveErr.message : String(reserveErr)
        await options.store.failJob(job.jobId, {
          error: `Credit reservation failed: ${message}`,
          creditsRefunded: false,
          requeueIfRetriesLeft: false,
          nowMs: now(),
        })
        throw reserveErr
      }

      // 2. Transition job to running with lease
      let runningJob: AsyncJobRecord
      try {
        runningJob = await options.store.startJob(job.jobId, {
          timeoutMs,
          creditOperationId,
          creditsReserved: input.creditsCost,
          nowMs: now(),
        })
      } catch (startErr) {
        await releaseReservedCreditsSafe(creditOperationId, 'job_start_failed')
        throw startErr
      }

      // 3. Execute handler with timeout AbortController
      const controller = new AbortController()
      let timedOut = false
      let timerId: ReturnType<typeof setTimeout> | undefined

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timerId = setTimeout(() => {
          timedOut = true
          const err = new AisaasError(
            'INTERNAL_ERROR',
            `Async job "${runningJob.jobId}" timed out after ${timeoutMs}ms`,
            { status: 504, retryable: true, details: { reason: 'timeout', timeoutMs } },
          )
          controller.abort(err)
          reject(err)
        }, timeoutMs)
      })

      const attemptFence = {
        expectedAttempts: runningJob.attempts,
        expectedCreditOperationId: creditOperationId,
      }
      const isCurrentAttemptRecord = (record: AsyncJobRecord | null): boolean =>
        record !== null &&
        record.attempts === runningJob.attempts &&
        record.creditOperationId === creditOperationId

      let completionWon = false
      let completedJob!: AsyncJobRecord<TResult>
      let completedResult!: TResult
      let settledAmount = input.creditsCost

      try {
        const result = await Promise.race([
          input.run({
            jobId: runningJob.jobId,
            signal: controller.signal,
            updateProgress: async (progress, message, previewPatch) => {
              await options.store.reportProgress(runningJob.jobId, progress, {
                message,
                previewPatch,
                extendLeaseMs: timeoutMs,
                nowMs: now(),
                ...attemptFence,
              })
            },
            isCanceled: async () => {
              const latest = await options.store.getJob(runningJob.jobId)
              return latest?.status === 'canceled'
            },
          }),
          timeoutPromise,
        ])

        if (timerId !== undefined) clearTimeout(timerId)

        // 4. Atomically win the fenced completion CAS BEFORE committing credits or sending completion emails.
        //    Prevents double-charging & spurious completion emails when lease reclamation / cancellation races.
        const resolvedActual = input.resolveActualCredits?.(result)
        settledAmount =
          typeof resolvedActual === 'number' &&
          Number.isInteger(resolvedActual) &&
          resolvedActual >= 0 &&
          resolvedActual <= input.creditsCost
            ? resolvedActual
            : input.creditsCost

        const handleLeaseLost = async (
          latest: AsyncJobRecord<TResult> | null,
          errorMessage: string,
        ): Promise<RunJobWithCreditsResult<TResult>> => {
          const refundReason =
            latest?.status === 'canceled'
              ? 'job_canceled_during_execution'
              : !isCurrentAttemptRecord(latest)
                ? 'stale_attempt_superseded'
                : `job_lease_lost:${latest?.status ?? 'missing'}`
          const refunded = await releaseReservedCreditsSafe(creditOperationId, refundReason)
          if (refunded && isCurrentAttemptRecord(latest)) {
            await options.store.markCreditsRefunded(runningJob.jobId, now(), attemptFence)
          }
          const finalRecord =
            (await options.store.getJob<TResult>(runningJob.jobId)) ??
            latest ??
            (runningJob as AsyncJobRecord<TResult>)
          return {
            job: finalRecord,
            replayed: false,
            creditsCommitted: false,
            creditsRefunded: refunded,
            emailNotified: false,
            leaseLost: true,
            ...(latest?.status === 'canceled' ? {} : { error: errorMessage }),
          }
        }

        let casJob: AsyncJobRecord<TResult>
        try {
          casJob = await options.store.completeJob<TResult>(runningJob.jobId, {
            result,
            creditsSettled: settledAmount,
            nowMs: now(),
            ...attemptFence,
          })
        } catch (completeErr) {
          if (isJobLeaseLostError(completeErr)) {
            const latest = await options.store.getJob<TResult>(runningJob.jobId)
            return handleLeaseLost(latest, completeErr.message)
          }
          throw completeErr
        }

        // Defensive guard for custom AsyncJobStore implementations that don't throw JobLeaseLostError
        if (casJob.status !== 'completed' || !isCurrentAttemptRecord(casJob)) {
          return handleLeaseLost(
            casJob,
            `Job attempt ${runningJob.attempts} lost lease before completion (status: ${casJob.status})`,
          )
        }

        // Completion CAS is durably committed in SQL: never release credits or failJob from here on.
        completionWon = true
        completedJob = casJob
        completedResult = result
      } catch (err) {
        if (timerId !== undefined) clearTimeout(timerId)

        if (completionWon) {
          throw err
        }

        const isTimeout = isAbortOrTimeoutError(err, timedOut)
        const errorMessage = err instanceof Error ? err.message : String(err)
        const refundReason = isTimeout
          ? `job_timeout:${runningJob.jobId}`
          : `job_failed:${runningJob.jobId}`

        // Automatic 100% credit refund on ANY failure or timeout BEFORE completion CAS wins
        const refunded = await releaseReservedCreditsSafe(creditOperationId, refundReason)

        const latestState = await options.store.getJob(runningJob.jobId)
        let finalJob: AsyncJobRecord<TResult>
        if (!isCurrentAttemptRecord(latestState)) {
          // Zombie attempt was already superseded by a newer attempt — never clobber or mark its credits refunded!
          finalJob = (latestState ?? runningJob) as AsyncJobRecord<TResult>
        } else if (latestState?.status === 'canceled') {
          if (refunded) {
            await options.store.markCreditsRefunded(runningJob.jobId, now(), attemptFence)
          }
          finalJob =
            (await options.store.getJob<TResult>(runningJob.jobId)) ??
            (latestState as AsyncJobRecord<TResult>)
        } else {
          finalJob = (await options.store.failJob(runningJob.jobId, {
            error: errorMessage,
            creditsRefunded: refunded,
            requeueIfRetriesLeft: runningJob.attempts < runningJob.maxAttempts,
            nowMs: now(),
            ...attemptFence,
          })) as AsyncJobRecord<TResult>
        }

        if (input.rethrowOnFailure) {
          throw err
        }

        return {
          job: finalJob,
          replayed: false,
          creditsCommitted: false,
          creditsRefunded: refunded,
          emailNotified: false,
          error: errorMessage,
        }
      }

      // 5. Commit credits ONLY after winning the atomic completion CAS (strictly outside failure-refund catch).
      //    Retry once in place on transient errors; if commit still fails, NEVER release credits or failJob —
      //    preserve the reservation lock so reconciliation can settle the completed job later.
      const commitPayload = {
        actualAmount: settledAmount,
        modelId: input.modelId ?? null,
        costUsd: input.costUsd ?? null,
        metadata: {
          jobId: runningJob.jobId,
          jobType: runningJob.jobType,
          attempt: runningJob.attempts,
        },
      }
      let creditsCommitted = false
      let commitErr: unknown
      for (let commitAttempt = 0; commitAttempt < 2; commitAttempt += 1) {
        try {
          await options.credits.commit(creditOperationId, commitPayload)
          creditsCommitted = true
          commitErr = undefined
          break
        } catch (err) {
          commitErr = err
        }
      }

      if (!creditsCommitted) {
        const commitErrorMessage =
          commitErr instanceof Error ? commitErr.message : String(commitErr)
        if (input.rethrowOnFailure) {
          throw commitErr
        }
        return {
          job: completedJob,
          replayed: false,
          creditsCommitted: false,
          creditsRefunded: false,
          emailNotified: false,
          commitError: commitErrorMessage,
          error: commitErrorMessage,
        }
      }

      // 6. Best-effort completion email hook (only after completion CAS + credit commit)
      let emailNotified = false
      if (options.onCompleteEmail) {
        try {
          await options.onCompleteEmail({
            job: completedJob,
            accountId,
            result: completedResult,
          })
          emailNotified = true
        } catch (emailErr) {
          options.onEmailError?.(emailErr, completedJob)
        }
      }

      return {
        job: completedJob,
        replayed: false,
        creditsCommitted: true,
        creditsRefunded: false,
        emailNotified,
      }
    },

    async cancelAndRefund(jobId: string, reason = 'Canceled by user'): Promise<AsyncJobRecord> {
      const existing = await options.store.getJob(jobId)
      if (!existing) {
        throw new AisaasError('NOT_FOUND', `Async job "${jobId}" not found`)
      }
      if (existing.status === 'completed') {
        return existing
      }
      let refunded = existing.creditsRefunded
      if (existing.creditOperationId && !existing.creditsRefunded && existing.creditsSettled === null) {
        refunded = await releaseReservedCreditsSafe(existing.creditOperationId, reason)
      }
      return options.store.cancelJob(jobId, {
        reason,
        creditsRefunded: refunded,
        nowMs: now(),
      })
    },

    async reclaimTimedOutAndRefund(
      nowMs = now(),
    ): Promise<ReclaimTimedOutResult & { refundedJobIds: string[] }> {
      const reclaimed = await options.store.reclaimTimedOutJobs(nowMs)
      const refundedJobIds: string[] = []
      const candidates = [...reclaimed.requeued, ...reclaimed.failed]

      for (const job of candidates) {
        if (job.creditOperationId && !job.creditsRefunded && job.creditsSettled === null) {
          const ok = await releaseReservedCreditsSafe(
            job.creditOperationId,
            `job_lease_reclaimed:${job.jobId}`,
          )
          if (ok) {
            await options.store.markCreditsRefunded(job.jobId, nowMs, {
              expectedAttempts: job.attempts,
              expectedCreditOperationId: job.creditOperationId,
            })
            refundedJobIds.push(job.jobId)
          }
        }
      }

      return {
        ...reclaimed,
        refundedJobIds,
      }
    },
  }
}
