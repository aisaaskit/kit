import type { ExtractorEventHandler, ExtractorTelemetryEvent, UsageCostEvent, UsageEventHandler } from './types.js'

export function safeEmitUsage(handler: UsageEventHandler | undefined, event: UsageCostEvent): void {
  if (!handler) return
  try {
    const res = handler(event)
    if (res && typeof (res as Promise<unknown>).catch === 'function') {
      ;(res as Promise<unknown>).catch(() => {})
    }
  } catch {
    // Telemetry must never break extraction pipelines.
  }
}

export function safeEmitEvent(
  handler: ExtractorEventHandler | undefined,
  event: ExtractorTelemetryEvent,
): void {
  if (!handler) return
  try {
    const res = handler(event)
    if (res && typeof (res as Promise<unknown>).catch === 'function') {
      ;(res as Promise<unknown>).catch(() => {})
    }
  } catch {
    // Telemetry must never break extraction pipelines.
  }
}

export function scrubSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]')
    }
  }
  return out
    .replace(/Bearer\s+[A-Za-z0-9._+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/x-api-key["':=\s]+[A-Za-z0-9._+/=-]{6,}/gi, 'x-api-key: [redacted]')
}

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 1_000_000) / 1_000_000
}

export function toNonNegativeInt(value: unknown): number | undefined {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.floor(n)
}

export function createTimedAbort(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; isTimedOut: () => boolean } {
  const controller = new AbortController()
  let timedOut = false

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new DOMException('Aborted', 'AbortError'))
  }

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort()
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort(new DOMException('Request timed out', 'TimeoutError'))
        }, timeoutMs)
      : null

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
    },
  }
}

export async function cancelResponseQuietly(response: Response | null | undefined): Promise<void> {
  try {
    await response?.body?.cancel()
  } catch {
    // Ignore cancellation errors.
  }
}

export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; truncated: boolean }> {
  if (signal?.aborted) {
    await cancelResponseQuietly(response)
    throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  }

  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelResponseQuietly(response)
      throw new Error(`Response body exceeds maxBytes limit (${declared} > ${maxBytes})`)
    }
  }

  if (!response.body) {
    let onAbort: (() => void) | null = null
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          }
          signal.addEventListener('abort', onAbort, { once: true })
        })
      : null
    abortPromise?.catch(() => {})
    try {
      const ab = abortPromise
        ? await Promise.race([response.arrayBuffer(), abortPromise])
        : await response.arrayBuffer()
      if (ab.byteLength > maxBytes) {
        throw new Error(`Response body exceeds maxBytes limit (${ab.byteLength} > ${maxBytes})`)
      }
      return { bytes: new Uint8Array(ab), truncated: false }
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  const reader = response.body.getReader()
  let onAbort: (() => void) | null = null
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          void reader.cancel().catch(() => {})
        }
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    : null
  abortPromise?.catch(() => {})

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {})
        throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      }
      const readPromise = reader.read()
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise
      if (signal?.aborted) {
        await reader.cancel().catch(() => {})
        throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      }
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`Response body exceeds maxBytes limit (> ${maxBytes} bytes)`)
      }
      chunks.push(value)
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }

  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes: out, truncated: false }
}

export async function readTruncatedText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    await cancelResponseQuietly(response)
    throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  }

  if (maxBytes <= 0) {
    await cancelResponseQuietly(response)
    return ''
  }

  if (!response.body) {
    const contentLengthHeader = response.headers.get('content-length')
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        await cancelResponseQuietly(response)
        throw new Error(`Response body exceeds maxBytes limit (${declared} > ${maxBytes})`)
      }
    }

    let onAbort: (() => void) | null = null
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          }
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        })
      : null
    abortPromise?.catch(() => {})
    try {
      const buf = abortPromise
        ? await Promise.race([response.arrayBuffer(), abortPromise])
        : await response.arrayBuffer()
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      }
      const sliced = buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf
      return new TextDecoder('utf-8', { fatal: false }).decode(sliced)
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  const reader = response.body.getReader()
  let onAbort: (() => void) | null = null
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          void reader.cancel().catch(() => {})
        }
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    : null
  abortPromise?.catch(() => {})

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {})
        throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      }
      const readPromise = reader.read()
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise
      if (signal?.aborted) {
        await reader.cancel().catch(() => {})
        throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      }
      if (done) break
      if (!value) continue
      const remaining = maxBytes - total
      if (remaining <= 0) {
        await reader.cancel().catch(() => {})
        break
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {
      // Ignore release errors after cancellation.
    }
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(out)
}

export const DEFAULT_MAX_JSON_BYTES = 4 * 1024 * 1024

export async function readJsonWithAbort<T = unknown>(
  response: Response,
  signal?: AbortSignal,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Promise<T | null> {
  if (signal?.aborted) {
    await cancelResponseQuietly(response)
    throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  }
  if (
    !response.body &&
    typeof response.arrayBuffer !== 'function' &&
    typeof response.json === 'function'
  ) {
    return (await response.json().catch(() => null)) as T | null
  }
  const { bytes } = await readBoundedBytes(response, maxBytes, signal)
  const rawText = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/^\uFEFF/, '')
  if (!rawText.trim()) return null
  try {
    return JSON.parse(rawText) as T
  } catch {
    return null
  }
}

export class ProviderError extends Error {
  readonly code: string
  readonly httpStatus?: number
  readonly retryable: boolean

  constructor(
    code: string,
    message: string,
    options: { httpStatus?: number; retryable?: boolean } = {},
  ) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.httpStatus = options.httpStatus
    this.retryable = options.retryable ?? false
  }
}

export function extractHashtags(text: string | undefined): string[] {
  if (!text) return []
  const seen = new Set<string>()
  const tags: string[] = []
  for (const m of text.matchAll(/#([\p{L}\p{N}_]{1,64})/gu)) {
    const tag = m[1]
    const key = tag.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      tags.push(tag)
    }
  }
  return tags
}
