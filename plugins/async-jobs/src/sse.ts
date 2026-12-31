import type { AsyncJobRecord, AsyncJobStore, JobSseStreamOptions } from './types.js'

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled'])
const encoder = new TextEncoder()

function formatSseFrame(eventName: string, data: unknown, id?: string): Uint8Array {
  const lines: string[] = []
  if (id) {
    lines.push(`id: ${id.replace(/[\r\n]/g, '')}`)
  }
  lines.push(`event: ${eventName.replace(/[\r\n]/g, '')}`)
  const payload = JSON.stringify(data)
  for (const line of payload.split('\n')) {
    lines.push(`data: ${line}`)
  }
  lines.push('', '')
  return encoder.encode(lines.join('\n'))
}

function serializeJobSnapshot(job: AsyncJobRecord): Record<string, unknown> {
  return {
    jobId: job.jobId,
    jobType: job.jobType,
    status: job.status,
    progress: job.progress,
    progressMessage: job.progressMessage,
    preview: job.preview,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    result: job.status === 'completed' ? job.result : null,
    error: job.error,
    creditsRefunded: job.creditsRefunded,
    updatedAtMs: job.updatedAtMs,
  }
}

function snapshotFingerprint(job: AsyncJobRecord): string {
  return `${job.status}|${job.progress}|${job.progressMessage ?? ''}|${job.updatedAtMs}|${JSON.stringify(job.preview)}`
}

/**
 * Creates a standard Web `Response` streaming real-time Server-Sent Events (SSE)
 * for an async job stored in `SqlResumableJobStore` (compatible with Cloudflare Workers,
 * Next.js Edge/Node, Deno, and Bun).
 */
export function createJobSseStreamResponse(
  store: Pick<AsyncJobStore, 'getJob'>,
  jobId: string,
  options: JobSseStreamOptions = {},
): Response {
  const pollIntervalMs = Math.max(20, Math.floor(options.pollIntervalMs ?? 500))
  const heartbeatIntervalMs = Math.max(1_000, Math.floor(options.heartbeatIntervalMs ?? 15_000))
  const maxDurationMs = Math.max(500, Math.floor(options.maxDurationMs ?? 300_000))

  let closed = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let maxDurationTimer: ReturnType<typeof setTimeout> | undefined
  let lastFingerprint: string | null = null
  let eventSeq = 0

  const cleanup = () => {
    closed = true
    if (pollTimer !== undefined) clearTimeout(pollTimer)
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
    if (maxDurationTimer !== undefined) clearTimeout(maxDurationTimer)
    pollTimer = undefined
    heartbeatTimer = undefined
    maxDurationTimer = undefined
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const safeEnqueue = (chunk: Uint8Array) => {
        if (closed) return
        try {
          controller.enqueue(chunk)
        } catch {
          cleanup()
        }
      }

      const safeClose = () => {
        if (closed) return
        cleanup()
        try {
          controller.close()
        } catch {
          // already closed
        }
      }

      if (options.signal) {
        if (options.signal.aborted) {
          safeClose()
          return
        }
        options.signal.addEventListener('abort', () => safeClose(), { once: true })
      }

      maxDurationTimer = setTimeout(() => {
        eventSeq += 1
        safeEnqueue(
          formatSseFrame(
            'timeout',
            { jobId, message: 'SSE stream reached maxDurationMs; reconnect to resume' },
            `${jobId}:${eventSeq}`,
          ),
        )
        safeClose()
      }, maxDurationMs)

      heartbeatTimer = setInterval(() => {
        safeEnqueue(encoder.encode(': heartbeat\n\n'))
      }, heartbeatIntervalMs)

      const pollOnce = async () => {
        if (closed) return
        try {
          const job = await store.getJob(jobId)
          if (closed) return
          if (!job) {
            eventSeq += 1
            safeEnqueue(
              formatSseFrame(
                'error',
                { jobId, error: 'job_not_found', message: `Job "${jobId}" not found` },
                `${jobId}:${eventSeq}`,
              ),
            )
            safeClose()
            return
          }

          const fp = snapshotFingerprint(job)
          if (fp !== lastFingerprint) {
            const isFirst = lastFingerprint === null
            lastFingerprint = fp
            eventSeq += 1
            const eventName = TERMINAL_STATUSES.has(job.status)
              ? job.status
              : isFirst
                ? 'status'
                : 'progress'
            safeEnqueue(
              formatSseFrame(eventName, serializeJobSnapshot(job), `${jobId}:${eventSeq}`),
            )
          }

          if (TERMINAL_STATUSES.has(job.status)) {
            safeClose()
            return
          }

          if (!closed) {
            pollTimer = setTimeout(() => {
              void pollOnce()
            }, pollIntervalMs)
          }
        } catch (err) {
          eventSeq += 1
          safeEnqueue(
            formatSseFrame(
              'error',
              {
                jobId,
                error: 'poll_failed',
                message: err instanceof Error ? err.message : String(err),
              },
              `${jobId}:${eventSeq}`,
            ),
          )
          safeClose()
        }
      }

      void pollOnce()
    },
    cancel() {
      cleanup()
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...(options.headers ?? {}),
    },
  })
}
