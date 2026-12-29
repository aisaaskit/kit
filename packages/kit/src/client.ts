import { ActionDefinition, AisaasError, ParsedHttpRoute } from '@aisaaskit/core'
import { z } from 'zod'
import { resolveFetchImpl } from './_fetch.js'

export interface ActionRetryOptions {
  maxRetries?: number
  baseDelayMs?: number
}

export interface ActionClientOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
  defaultHeaders?: Record<string, string>
  retry?: ActionRetryOptions
}

export interface ActionCallOptions {
  idempotencyKey?: string
  headers?: Record<string, string>
  signal?: AbortSignal
  retry?: ActionRetryOptions
}

export interface ActionClientResponse<TOutput> {
  ok: true
  terminal: 'done' | 'undone'
  data: TOutput
  reason?: string
}

export interface SseStreamFrame<TChunk = unknown> {
  event: string
  data: TChunk
  raw: string
  id?: string
}

export type StreamTarget<
  TInputSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny = z.ZodTypeAny,
> = ActionDefinition<TInputSchema, TOutputSchema> | ParsedHttpRoute | string

const TRANSIENT_RETRY_STATUSES = new Set([502, 503, 504])
const ROUTE_STRING_PATTERN = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s]*)$/

function extractTopLevelOutputKeys(
  schema: unknown,
  seen = new WeakSet<object>(),
): Set<string> | null {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return null
  seen.add(schema)
  const def = (schema as { _def?: Record<string, unknown> })._def
  if (!def) return null
  const typeName = def.typeName
  if (typeName === 'ZodObject') {
    const rawShape =
      typeof def.shape === 'function'
        ? (def.shape as () => Record<string, unknown>)()
        : def.shape
    return rawShape && typeof rawShape === 'object' ? new Set(Object.keys(rawShape)) : new Set()
  }
  if (typeName === 'ZodEffects' && def.schema && typeof def.schema === 'object') {
    return extractTopLevelOutputKeys(def.schema, seen)
  }
  if (
    (typeName === 'ZodOptional' ||
      typeName === 'ZodNullable' ||
      typeName === 'ZodDefault' ||
      typeName === 'ZodReadonly' ||
      typeName === 'ZodCatch' ||
      typeName === 'ZodBranded') &&
    (def.innerType || def.type)
  ) {
    return extractTopLevelOutputKeys(def.innerType ?? def.type, seen)
  }
  if (typeName === 'ZodPipeline' && def.in) {
    return extractTopLevelOutputKeys(def.in, seen)
  }
  return null
}

function parseActionOutputPreservingPaywallFields<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  rawData: unknown,
): z.output<TOutputSchema> {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return action.parseOutput(rawData)
  }
  const rawObj = rawData as Record<string, unknown>
  const stashedPrimary: Record<string, unknown> = {}
  const stashedCompanion: Record<string, unknown> = {}

  if (typeof rawObj.masked === 'boolean') {
    stashedPrimary.masked = rawObj.masked
  }
  if (typeof rawObj.lockedCount === 'number' && Number.isFinite(rawObj.lockedCount)) {
    stashedPrimary.lockedCount = rawObj.lockedCount
  }
  if (Array.isArray(rawObj.locked_preview)) {
    stashedPrimary.locked_preview = rawObj.locked_preview
  }
  const hasPaywallMarker = Object.keys(stashedPrimary).length > 0
  if (!hasPaywallMarker) {
    return action.parseOutput(rawData)
  }

  if (typeof rawObj.masked === 'boolean') {
    if (typeof rawObj.totalCount === 'number' && Number.isFinite(rawObj.totalCount)) {
      stashedCompanion.totalCount = rawObj.totalCount
    }
    if (typeof rawObj.visibleCount === 'number' && Number.isFinite(rawObj.visibleCount)) {
      stashedCompanion.visibleCount = rawObj.visibleCount
    }
    if (typeof rawObj.plan === 'string') {
      stashedCompanion.plan = rawObj.plan
    }
  }

  const declaredKeys = extractTopLevelOutputKeys(action.output)
  const allPaywallKeys = new Set([
    ...Object.keys(stashedPrimary),
    ...Object.keys(stashedCompanion),
  ])

  let dataForParse: Record<string, unknown> = rawObj
  if (declaredKeys !== null) {
    const cleaned: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rawObj)) {
      if (allPaywallKeys.has(k) && !declaredKeys.has(k)) continue
      cleaned[k] = v
    }
    dataForParse = cleaned
  }

  let parsedOutput: z.output<TOutputSchema>
  try {
    parsedOutput = action.parseOutput(dataForParse)
  } catch (err) {
    if (declaredKeys === null) {
      const cleaned: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(rawObj)) {
        if (allPaywallKeys.has(k)) continue
        cleaned[k] = v
      }
      parsedOutput = action.parseOutput(cleaned)
    } else {
      throw err
    }
  }

  if (parsedOutput && typeof parsedOutput === 'object' && !Array.isArray(parsedOutput)) {
    const merged: Record<string, unknown> = {
      ...(parsedOutput as Record<string, unknown>),
    }
    for (const [k, v] of Object.entries(stashedCompanion)) {
      if (!Object.hasOwn(merged, k)) merged[k] = v
    }
    for (const [k, v] of Object.entries(stashedPrimary)) {
      if (!Object.hasOwn(merged, k)) merged[k] = v
    }
    return merged as z.output<TOutputSchema>
  }

  return parsedOutput
}

function isActionDefinition(
  value: unknown,
): value is ActionDefinition<z.ZodTypeAny, z.ZodTypeAny> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'httpRoute' in value &&
    typeof (value as ActionDefinition).parseInput === 'function'
  )
}

function resolveRoute(target: StreamTarget, hasInput: boolean): ParsedHttpRoute {
  if (isActionDefinition(target)) {
    if (!target.httpRoute) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Action "${target.name}" does not expose an HTTP route`,
      )
    }
    return target.httpRoute
  }
  if (typeof target === 'string') {
    const trimmed = target.trim()
    const match = ROUTE_STRING_PATTERN.exec(trimmed)
    if (match) {
      return { method: match[1] as ParsedHttpRoute['method'], path: match[2] }
    }
    return { method: hasInput ? 'POST' : 'GET', path: trimmed }
  }
  return target
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function parseSseFrame<TChunk>(rawBlock: string): SseStreamFrame<TChunk> | 'DONE' | null {
  let event = 'message'
  let id: string | undefined
  const dataLines: string[] = []

  for (const line of rawBlock.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colonIdx = line.indexOf(':')
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'event') {
      event = value || 'message'
    } else if (field === 'id') {
      id = value
    } else if (field === 'data') {
      dataLines.push(value)
    }
  }

  if (dataLines.length === 0) return null
  const raw = dataLines.join('\n')
  if (raw === '[DONE]') return 'DONE'

  let parsed: TChunk
  try {
    parsed = JSON.parse(raw) as TChunk
  } catch {
    parsed = raw as unknown as TChunk
  }

  return {
    event,
    data: parsed,
    raw,
    ...(id !== undefined ? { id } : {}),
  }
}

/**
 * Type-safe frontend/SDK client for `defineAction` HTTP endpoints and SSE AI streams.
 * Validates request inputs and response outputs against the action's Zod schemas.
 */
export function createActionClient(options: ActionClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '')
  const fetchFn = resolveFetchImpl(options.fetchImpl)

  function buildRequestParts(
    route: ParsedHttpRoute,
    payload: unknown,
    acceptHeader: string,
    callOptions: ActionCallOptions,
  ): { url: string; init: RequestInit } {
    const headers: Record<string, string> = {
      accept: acceptHeader,
      ...options.defaultHeaders,
      ...callOptions.headers,
    }
    if (callOptions.idempotencyKey) {
      headers['idempotency-key'] = callOptions.idempotencyKey
    }

    let url = `${baseUrl}${route.path}`
    let body: string | undefined

    if (route.method === 'GET' || route.method === 'DELETE') {
      if (payload && typeof payload === 'object') {
        const qs = new URLSearchParams()
        for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
          if (v !== undefined && v !== null) qs.set(k, String(v))
        }
        const queryStr = qs.toString()
        if (queryStr) url += (url.includes('?') ? '&' : '?') + queryStr
      }
    } else if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(payload)
    }

    return {
      url,
      init: {
        method: route.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(callOptions.signal ? { signal: callOptions.signal } : {}),
      },
    }
  }

  return {
    async call<TInputSchema extends z.ZodTypeAny, TOutputSchema extends z.ZodTypeAny>(
      action: ActionDefinition<TInputSchema, TOutputSchema>,
      input: z.input<TInputSchema>,
      callOptions: ActionCallOptions = {},
    ): Promise<ActionClientResponse<z.output<TOutputSchema>>> {
      if (!action.httpRoute) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Action "${action.name}" does not expose an HTTP route`,
        )
      }

      if (action.idempotency === 'required' && !callOptions.idempotencyKey) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Action "${action.name}" requires an idempotencyKey`,
        )
      }

      // Validate locally for early errors, but send the RAW input: the server is the single
      // parse point, so Zod transforms must not be applied here as well.
      action.parseInput(input)
      const route = action.httpRoute
      const { url, init } = buildRequestParts(route, input, 'application/json', callOptions)

      const retryCfg = callOptions.retry ?? options.retry
      const canRetry = route.method === 'GET' || Boolean(callOptions.idempotencyKey)
      const maxRetries = canRetry && retryCfg ? Math.max(0, retryCfg.maxRetries ?? 2) : 0
      const baseDelayMs = retryCfg?.baseDelayMs ?? 100

      let response!: Response
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        response = await fetchFn(url, init)
        if (!TRANSIENT_RETRY_STATUSES.has(response.status) || attempt === maxRetries) {
          break
        }
        await response.body?.cancel().catch(() => undefined)
        await sleepWithAbort(baseDelayMs * Math.pow(2, attempt), callOptions.signal)
      }

      let json: unknown
      try {
        json = await response.json()
      } catch {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `Action "${action.name}" returned non-JSON response (HTTP ${response.status})`,
          { status: response.status },
        )
      }

      if (!response.ok) {
        const errObj = json as Record<string, unknown>
        throw new AisaasError(
          (errObj.code as AisaasError['code']) ?? 'INTERNAL_ERROR',
          typeof errObj.message === 'string'
            ? errObj.message
            : `Action "${action.name}" failed with HTTP ${response.status}`,
          { status: response.status },
        )
      }

      const envelope = json as Record<string, unknown>
      const rawData =
        envelope && typeof envelope === 'object' && 'data' in envelope && 'terminal' in envelope
          ? envelope.data
          : json
      const terminal =
        envelope?.terminal === 'undone' ? ('undone' as const) : ('done' as const)
      const parsedOutput = parseActionOutputPreservingPaywallFields(action, rawData)

      return {
        ok: true,
        terminal,
        data: parsedOutput,
        ...(typeof envelope?.reason === 'string' ? { reason: envelope.reason } : {}),
      }
    },

    async *stream<TChunk = unknown>(
      actionOrRoute: StreamTarget,
      input?: unknown,
      callOptions: ActionCallOptions = {},
    ): AsyncGenerator<SseStreamFrame<TChunk>, void, void> {
      const payload = input
      if (isActionDefinition(actionOrRoute)) {
        if (actionOrRoute.idempotency === 'required' && !callOptions.idempotencyKey) {
          throw new AisaasError(
            'VALIDATION_ERROR',
            `Action "${actionOrRoute.name}" requires an idempotencyKey`,
          )
        }
        // Validate only; send raw input so the server remains the single parse point.
        actionOrRoute.parseInput(input)
      }

      const route = resolveRoute(actionOrRoute, payload !== undefined)
      const { url, init } = buildRequestParts(route, payload, 'text/event-stream', callOptions)

      const response = await fetchFn(url, init)
      if (!response.ok) {
        let message = `Stream request failed with HTTP ${response.status}`
        let code: AisaasError['code'] = 'INTERNAL_ERROR'
        try {
          const errJson = (await response.json()) as Record<string, unknown>
          if (typeof errJson.message === 'string') message = errJson.message
          if (typeof errJson.code === 'string') code = errJson.code as AisaasError['code']
        } catch {
          // ignore non-json error body
        }
        throw new AisaasError(code, message, { status: response.status })
      }

      if (!response.body) {
        return
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let pendingCr = false

      try {
        while (true) {
          if (callOptions.signal?.aborted) {
            await reader.cancel().catch(() => undefined)
            return
          }
          const { value, done } = await reader.read()
          if (value) {
            const rawChunk: string = decoder.decode(value, { stream: true })
            const combined: string = pendingCr ? `\r${rawChunk}` : rawChunk
            pendingCr = combined.endsWith('\r')
            const safeChunk = (pendingCr ? combined.slice(0, -1) : combined)
              .replace(/\r\n/g, '\n')
              .replace(/\r/g, '\n')
            buffer += safeChunk
            const blocks = buffer.split('\n\n')
            buffer = blocks.pop() ?? ''
            for (const block of blocks) {
              const parsed = parseSseFrame<TChunk>(block)
              if (parsed === 'DONE') {
                await reader.cancel().catch(() => undefined)
                return
              }
              if (parsed) {
                yield parsed
              }
            }
          }
          if (done) {
            const tailRaw = (pendingCr ? '\r' : '') + decoder.decode()
            const tail = (buffer + tailRaw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')).trim()
            if (tail) {
              const parsed = parseSseFrame<TChunk>(tail)
              if (parsed && parsed !== 'DONE') {
                yield parsed
              }
            }
            return
          }
        }
      } finally {
        reader.releaseLock()
      }
    },
  }
}
