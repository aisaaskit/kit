import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from '../../core/envelope.js'
import { parseYaml, stringifyYaml } from '../../core/yaml.js'
import { capabilityReport } from './capabilities/index.js'
import {
  type AddExtractorCapabilityResult,
  EXTRACTOR_MODULE_ENV_VARS,
  EXTRACTOR_MODULES,
  EXTRACTOR_PACKAGE_NAME,
  EXTRACTOR_PACKAGE_VERSION,
  type ExtractorModule,
} from './types.js'

export function parseExtractorModules(raw?: string): ExtractorModule[] {
  if (raw === undefined) return [...EXTRACTOR_MODULES]
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
  if (tokens.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_EXTRACTOR_MODULES',
      category: 'args',
      reason: `--modules cannot be empty. Allowed modules: ${EXTRACTOR_MODULES.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project add extractor --modules video,comments,web --json',
    })
  }
  const invalid = tokens.filter((t) => !EXTRACTOR_MODULES.includes(t as ExtractorModule))
  if (invalid.length > 0) {
    throw new CliExecutionError({
      code: 'INVALID_EXTRACTOR_MODULE',
      category: 'args',
      reason: `Unknown extractor module(s): ${invalid.join(', ')}. Allowed modules: ${EXTRACTOR_MODULES.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Valid --modules values: ${EXTRACTOR_MODULES.join(',')}`,
    })
  }
  return Array.from(new Set(tokens)) as ExtractorModule[]
}

function detectExtractorRouteRelPath(dir: string): string {
  if (existsSync(resolve(dir, 'server'))) return 'server/routes/extractors.ts'
  if (existsSync(resolve(dir, 'src'))) return 'src/routes/extractors.ts'
  return 'server/routes/extractors.ts'
}

export function collectRequiredExtractorEnvVars(modules: readonly ExtractorModule[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const mod of modules) {
    for (const envVar of EXTRACTOR_MODULE_ENV_VARS[mod]) {
      if (!seen.has(envVar)) {
        seen.add(envVar)
        out.push(envVar)
      }
    }
  }
  return out
}

function renderExtractorRoutesSource(modules: readonly ExtractorModule[]): string {
  const selected = new Set<ExtractorModule>(modules)
  const envVars = collectRequiredExtractorEnvVars(modules)

  const imports: string[] = [
    `import type { Context, Hono } from 'hono'`,
    `import type { ExtractorEventHandler, ExtractorTelemetry, UsageEventHandler } from '@aisaaskit/extractors'`,
    `import { recordServerEvent, type RecordServerEventInput } from '@aisaaskit/kit/analytics'`,
    `import type { QuotaLedger } from '@aisaaskit/kit/usage'`,
  ]
  if (selected.has('video')) {
    imports.push(
      `import { createOEmbedVideoProvider, createScrapeCreatorsVideoProvider, createTikHubVideoProvider, createVideoExtractor, parseVideoUrl } from '@aisaaskit/extractors/video'`,
    )
  }
  if (selected.has('transcript')) {
    imports.push(
      `import { createOpenAICompatibleAsrProvider, createTranscriptExtractor, type TranscriptExtractInput } from '@aisaaskit/extractors/transcript'`,
    )
  }
  if (selected.has('comments')) {
    imports.push(
      `import { createCommentExtractor, createScrapeCreatorsCommentProvider, createTikHubCommentProvider } from '@aisaaskit/extractors/comments'`,
    )
  }
  if (selected.has('web')) {
    imports.push(`import { crawlWebPage, SsrfBlockedError } from '@aisaaskit/extractors/web'`)
  }
  if (selected.has('analyze')) {
    imports.push(`import { z } from 'zod'`)
    imports.push(
      `import { createOpenAICompatibleAnalyzerProvider, createOpenRouterAnalyzerProvider, createStructuredAnalyzer, type LlmAnalyzerProvider, type RuleDefinition } from '@aisaaskit/extractors/analyze'`,
    )
  }

  const envFields = ['  ENVIRONMENT?: string', ...envVars.map((k) => `  ${k}?: string`)]
  const analyzeHookFields = selected.has('analyze')
    ? `\n  analyzeRules?: RuleDefinition[]\n  fallbackToRulesOnLlmFailure?: boolean`
    : ''
  const analyzeSchemaBlock = selected.has('analyze')
    ? `\nconst defaultAnalyzeOutputSchema = z.record(z.string(), z.unknown())\n`
    : ''

  const routes: string[] = []
  if (selected.has('video')) {
    routes.push(`  app.post('/api/extract/video', async (c) => {
    return runTrackedExtraction(c, 'video', async (body, telemetry, env, operationId) => {
      const url = typeof body.url === 'string' ? body.url.trim() : ''
      if (!url) {
        throw createBadRequestError('Missing required field "url".')
      }
      try {
        parseVideoUrl(url)
      } catch (err) {
        throw createBadRequestError(err instanceof Error ? err.message : 'Invalid video URL.')
      }
      const providers = [
        ...(env.SCRAPECREATORS_API_KEY
          ? [createScrapeCreatorsVideoProvider({ apiKey: env.SCRAPECREATORS_API_KEY })]
          : []),
        ...(env.TIKHUB_API_KEY
          ? [createTikHubVideoProvider({ apiKey: env.TIKHUB_API_KEY })]
          : []),
        createOEmbedVideoProvider(),
      ]
      const extractor = createVideoExtractor({
        providers,
        onUsage: telemetry.onUsage,
        onEvent: telemetry.onEvent,
      })
      return extractor.extract(url, { operationId })
    })
  })`)
  }

  if (selected.has('transcript')) {
    const bareUrlResolutionBlock = selected.has('video')
      ? `      if (!video && !captionUrl && !inlineVtt && !inlineSrt && !audioUrl) {
        if (!url) {
          throw createBadRequestError(
            'Missing transcript source: provide at least one of "url", "video", "captionUrl", "inlineVtt", "inlineSrt", or "audioUrl".',
          )
        }
        try {
          parseVideoUrl(url)
        } catch (err) {
          throw createBadRequestError(err instanceof Error ? err.message : 'Invalid video URL.')
        }
        const videoProviders = [
          ...(env.SCRAPECREATORS_API_KEY
            ? [createScrapeCreatorsVideoProvider({ apiKey: env.SCRAPECREATORS_API_KEY })]
            : []),
          ...(env.TIKHUB_API_KEY
            ? [createTikHubVideoProvider({ apiKey: env.TIKHUB_API_KEY })]
            : []),
          createOEmbedVideoProvider(),
        ]
        const videoExtractor = createVideoExtractor({
          providers: videoProviders,
          onUsage: telemetry.onUsage,
          onEvent: telemetry.onEvent,
        })
        const resolvedVideo = await videoExtractor.extract(url, { operationId })
        if (resolvedVideo.ok && resolvedVideo.video) {
          video = resolvedVideo.video
        }
      }`
      : `      if (!video && !captionUrl && !inlineVtt && !inlineSrt && !audioUrl) {
        throw createBadRequestError(
          'Missing transcript source: provide at least one of "video", "captionUrl", "inlineVtt", "inlineSrt", or "audioUrl" (enable the "video" extractor module to auto-resolve bare "url" inputs).',
        )
      }`

    routes.push(`  app.post('/api/extract/transcript', async (c) => {
    return runTrackedExtraction(c, 'transcript', async (body, telemetry, env, operationId) => {
      let video = isJsonObject(body.video)
        ? (body.video as unknown as TranscriptExtractInput['video'])
        : undefined
      const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined
      const captionUrl =
        typeof body.captionUrl === 'string' && body.captionUrl.trim() ? body.captionUrl.trim() : undefined
      const inlineVtt =
        typeof body.inlineVtt === 'string' && body.inlineVtt.trim() ? body.inlineVtt : undefined
      const inlineSrt =
        typeof body.inlineSrt === 'string' && body.inlineSrt.trim() ? body.inlineSrt : undefined
      const audioUrl =
        typeof body.audioUrl === 'string' && body.audioUrl.trim() ? body.audioUrl.trim() : undefined
${bareUrlResolutionBlock}
      const input: TranscriptExtractInput = {
        operationId,
        ...(url ? { url } : {}),
        ...(video ? { video } : {}),
        ...(captionUrl ? { captionUrl } : {}),
        ...(inlineVtt ? { inlineVtt } : {}),
        ...(inlineSrt ? { inlineSrt } : {}),
        ...(audioUrl ? { audioUrl } : {}),
        ...(typeof body.language === 'string' && body.language.trim() ? { language: body.language.trim() } : {}),
        ...(typeof body.durationSeconds === 'number' && Number.isFinite(body.durationSeconds)
          ? { durationSeconds: body.durationSeconds }
          : {}),
        ...(typeof body.bypassCache === 'boolean' ? { bypassCache: body.bypassCache } : {}),
      }
      const asrProviders = [
        ...(env.OPENAI_API_KEY
          ? [
              createOpenAICompatibleAsrProvider({
                name: 'openai_asr',
                apiKey: env.OPENAI_API_KEY,
              }),
            ]
          : []),
        ...(env.GROQ_API_KEY
          ? [
              createOpenAICompatibleAsrProvider({
                name: 'groq_asr',
                apiKey: env.GROQ_API_KEY,
                endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
                model: 'whisper-large-v3-turbo',
              }),
            ]
          : []),
      ]
      const extractor = createTranscriptExtractor({
        asrProviders,
        onUsage: telemetry.onUsage,
        onEvent: telemetry.onEvent,
      })
      return extractor.extract(input)
    })
  })`)
  }

  if (selected.has('comments')) {
    routes.push(`  app.post('/api/extract/comments', async (c) => {
    return runTrackedExtraction(c, 'comments', async (body, telemetry, env, operationId) => {
      const url = typeof body.url === 'string' ? body.url.trim() : ''
      const videoId = typeof body.videoId === 'string' ? body.videoId.trim() : ''
      if (!url && !videoId) {
        throw createBadRequestError('Missing required field "url" or "videoId".')
      }
      const providers = [
        ...(env.SCRAPECREATORS_API_KEY
          ? [createScrapeCreatorsCommentProvider({ apiKey: env.SCRAPECREATORS_API_KEY })]
          : []),
        ...(env.TIKHUB_API_KEY
          ? [createTikHubCommentProvider({ apiKey: env.TIKHUB_API_KEY })]
          : []),
      ]
      const extractor = createCommentExtractor({
        providers,
        onUsage: telemetry.onUsage,
        onEvent: telemetry.onEvent,
      })
      return extractor.extract(url || videoId, {
        operationId,
        ...(videoId ? { videoId } : {}),
        ...(body.platform === 'tiktok' ||
        body.platform === 'instagram' ||
        body.platform === 'youtube' ||
        body.platform === 'x' ||
        body.platform === 'unknown'
          ? { platform: body.platform }
          : {}),
        ...(typeof body.maxPages === 'number' && Number.isFinite(body.maxPages)
          ? { maxPages: body.maxPages }
          : {}),
        ...(typeof body.maxComments === 'number' && Number.isFinite(body.maxComments)
          ? { maxComments: body.maxComments }
          : {}),
      })
    })
  })`)
  }

  if (selected.has('web')) {
    routes.push(`  app.post('/api/extract/web', async (c) => {
    return runTrackedExtraction(c, 'web', async (body, telemetry, _env, operationId) => {
      const url = typeof body.url === 'string' ? body.url.trim() : ''
      if (!url) {
        throw createBadRequestError('Missing required field "url".')
      }
      try {
        return await crawlWebPage(url, {
          operationId,
          onUsage: telemetry.onUsage,
          onEvent: telemetry.onEvent,
        })
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          throw createBadRequestError(err.message)
        }
        throw err
      }
    })
  })`)
  }

  if (selected.has('analyze')) {
    routes.push(`  app.post('/api/extract/analyze', async (c) => {
    return runTrackedExtraction(c, 'analyze', async (body, telemetry, env, operationId) => {
      const text = typeof body.text === 'string' ? body.text : ''
      if (!text.trim()) {
        throw createBadRequestError('Missing required field "text".')
      }
      const providers: LlmAnalyzerProvider[] = [
        ...(env.OPENROUTER_API_KEY
          ? [createOpenRouterAnalyzerProvider({ apiKey: env.OPENROUTER_API_KEY })]
          : []),
        ...(env.OPENAI_API_KEY
          ? [createOpenAICompatibleAnalyzerProvider({ apiKey: env.OPENAI_API_KEY, model: 'gpt-4o-mini' })]
          : []),
      ]
      const analyzer = createStructuredAnalyzer({
        schema: defaultAnalyzeOutputSchema,
        ...(hooks.analyzeRules && hooks.analyzeRules.length > 0
          ? { rules: hooks.analyzeRules }
          : {}),
        ...(hooks.fallbackToRulesOnLlmFailure ? { fallbackToRulesOnLlmFailure: true } : {}),
        ...(providers.length > 0 ? { llmProviders: providers } : {}),
        ...(typeof body.systemPrompt === 'string' && body.systemPrompt.trim()
          ? { systemPrompt: body.systemPrompt.trim() }
          : {}),
        ...(typeof body.model === 'string' && body.model.trim() ? { model: body.model.trim() } : {}),
        ...(typeof body.temperature === 'number' && Number.isFinite(body.temperature)
          ? { temperature: body.temperature }
          : {}),
        ...(typeof body.maxTokens === 'number' && Number.isFinite(body.maxTokens)
          ? { maxTokens: body.maxTokens }
          : {}),
        onUsage: telemetry.onUsage,
        onEvent: telemetry.onEvent,
      })
      return analyzer.analyze({
        text,
        operationId,
        ...(isJsonObject(body.context) ? { context: body.context } : {}),
      })
    })
  })`)
  }

  return `${imports.join('\n')}

/**
 * Edge-native @aisaaskit/extractors routes scaffolded by \`aisaaskit project add extractor\`.
 * Enabled modules: ${modules.join(', ')}
 */

export interface ExtractorEnvBindings {
${envFields.join('\n')}
}

export interface ExtractorRouteHooks {
  quotaLedger?: QuotaLedger
  resolveActorKey?: (request: Request) => string
  onUsage?: UsageEventHandler
  onEvent?: ExtractorEventHandler
  telemetry?: Omit<RecordServerEventInput, 'eventName' | 'actorKey' | 'operationId' | 'path' | 'props'>${analyzeHookFields}
}

interface HttpError extends Error {
  status?: number
  code?: string
}

interface SoftFailureDiagnostic {
  code: string
  reason: string
  status: 200 | 502 | 503 | 504
  missingCapabilities?: string[]
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function createBadRequestError(message: string): HttpError {
  const err = new Error(message) as HttpError
  err.status = 400
  err.code = 'INVALID_REQUEST'
  return err
}

function resolveOperationId(
  headerValue: string | undefined,
  body: Record<string, unknown>,
): string {
  const candidates = [
    headerValue,
    typeof body.operationId === 'string' ? body.operationId : undefined,
    typeof body.operation_id === 'string' ? body.operation_id : undefined,
  ]
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (trimmed.length > 0 && trimmed.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(trimmed)) {
      return trimmed
    }
  }
  return \`ext_\${crypto.randomUUID().replace(/-/g, '')}\`
}

function detectSoftFailure(data: unknown): SoftFailureDiagnostic | null {
  if (!isJsonObject(data)) return null
  if (data.capabilityMissing === true || data.errorCode === 'capability_missing') {
    const missingCapabilities = Array.isArray(data.missingCapabilities)
      ? data.missingCapabilities.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined
    return {
      code: 'CAPABILITY_MISSING',
      reason:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : 'No executable analysis capability configured.',
      status: 503,
      ...(missingCapabilities && missingCapabilities.length > 0 ? { missingCapabilities } : {}),
    }
  }
  if (data.deliverable === false) {
    const rawCode = typeof data.errorCode === 'string' ? data.errorCode.trim() : ''
    const isTimeout = rawCode === 'llm_timeout'
    return {
      code: rawCode ? rawCode.toUpperCase() : 'EXTRACTOR_FAILED',
      reason:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : rawCode || 'extractor_not_deliverable',
      status: isTimeout ? 504 : 502,
    }
  }
  if (data.ok === false) {
    return {
      code: 'EXTRACTOR_FAILED',
      reason:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : 'extractor_returned_not_ok',
      status: 200,
    }
  }
  if (data.status === 'unavailable') {
    return {
      code: 'EXTRACTOR_FAILED',
      reason:
        typeof data.reason === 'string' && data.reason.trim()
          ? data.reason.trim()
          : 'extractor_unavailable',
      status: 200,
    }
  }
  if (data.schemaOk === false || data.guardrailPassed === false) {
    return {
      code: data.schemaOk === false ? 'SCHEMA_VALIDATION_FAILED' : 'GUARDRAIL_FAILED',
      reason:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : data.schemaOk === false
            ? 'schema_validation_failed'
            : 'guardrail_failed',
      status: 502,
    }
  }
  if (typeof data.error === 'string' && data.error.trim().length > 0) {
    return {
      code: 'EXTRACTOR_FAILED',
      reason: data.error.trim(),
      status: 200,
    }
  }
  return null
}
${analyzeSchemaBlock}
export function registerExtractorRoutes<
  E extends { Bindings?: object } = { Bindings: ExtractorEnvBindings },
>(app: Hono<E>, hooks: ExtractorRouteHooks = {}): void {
  const completedDeliveries = new Map<string, { operation_id: string; module: string; data: unknown }>()
  const inFlightOperations = new Map<
    string,
    Promise<{ status: 200 | 400 | 409 | 429 | 500 | 502 | 503 | 504; payload: Record<string, unknown> }>
  >()
  const retrySequenceByOperation = new Map<string, number>()

  function rememberCompletedDelivery(
    key: string,
    entry: { operation_id: string; module: string; data: unknown },
  ): void {
    if (completedDeliveries.size >= 500) {
      const oldestKey = completedDeliveries.keys().next().value
      if (oldestKey !== undefined) completedDeliveries.delete(oldestKey)
    }
    completedDeliveries.set(key, entry)
  }

  async function runTrackedExtraction(
    c: Context<E>,
    moduleName: string,
    executor: (
      body: Record<string, unknown>,
      telemetry: Required<ExtractorTelemetry>,
      env: ExtractorEnvBindings,
      operationId: string,
    ) => Promise<unknown>,
  ) {
    let body: Record<string, unknown>
    try {
      const parsed: unknown = await c.req.json()
      if (!isJsonObject(parsed)) {
        return c.json({ ok: false, code: 'INVALID_JSON', error: 'Request body must be a JSON object.' }, 400)
      }
      body = parsed
    } catch {
      return c.json({ ok: false, code: 'INVALID_JSON', error: 'Invalid JSON request body.' }, 400)
    }

    const operationId = resolveOperationId(
      c.req.header('idempotency-key') ?? c.req.header('x-operation-id'),
      body,
    )
    const actorKey =
      hooks.resolveActorKey?.(c.req.raw) ?? c.req.header('x-visitor-id') ?? 'anon'
    const feature = \`extract.\${moduleName}\`
    const deliveryKey = \`\${actorKey}\\0\${moduleName}\\0\${operationId}\`

    const cachedDelivery = completedDeliveries.get(deliveryKey)
    if (cachedDelivery) {
      return c.json(
        {
          ok: true,
          operation_id: cachedDelivery.operation_id,
          module: cachedDelivery.module,
          duplicate: true,
          data: cachedDelivery.data,
        },
        200,
      )
    }

    const inFlight = inFlightOperations.get(deliveryKey)
    if (inFlight) {
      const shared = await inFlight
      return c.json(
        shared.payload.ok === true ? { ...shared.payload, duplicate: true } : shared.payload,
        shared.status,
      )
    }

    const startedAt = Date.now()
    const env = (c.env ?? {}) as ExtractorEnvBindings

    const runPromise = (async (): Promise<{
      status: 200 | 400 | 409 | 429 | 500 | 502 | 503 | 504
      payload: Record<string, unknown>
    }> => {
      let reserved = false
      let quotaReservationKey = operationId
      const hasReservationBindingConflict = (
        res: { actorKey?: string; feature?: string } | undefined,
      ): boolean =>
        Boolean(
          res &&
            ((typeof res.actorKey === 'string' && res.actorKey !== actorKey) ||
              (typeof res.feature === 'string' && res.feature !== feature)),
        )
      const conflictResponse = (): {
        status: 409
        payload: Record<string, unknown>
      } => ({
        status: 409,
        payload: {
          ok: false,
          code: 'OPERATION_ID_CONFLICT',
          error: 'operation_id is already bound to a different actor or feature.',
          operation_id: operationId,
        },
      })
      if (hooks.quotaLedger) {
        try {
          const initialReservation = (await hooks.quotaLedger.reserve({
            operationId: quotaReservationKey,
            actorKey,
            feature,
            amount: 1,
          })) as { status?: string; actorKey?: string; feature?: string } | undefined

          if (hasReservationBindingConflict(initialReservation)) {
            return conflictResponse()
          }

          if (initialReservation?.status === 'settled') {
            return {
              status: 200,
              payload: {
                ok: true,
                operation_id: operationId,
                module: moduleName,
                duplicate: true,
                already_settled: true,
              },
            }
          }

          if (initialReservation?.status === 'released') {
            let nextRetry = (retrySequenceByOperation.get(deliveryKey) ?? 0) + 1
            let acquiredRetryKey: string | null = null
            for (let probe = 0; probe < 10; probe += 1) {
              const candidateKey = \`\${operationId}:retry:\${nextRetry}\`
              const retryRes = (await hooks.quotaLedger.reserve({
                operationId: candidateKey,
                actorKey,
                feature,
                amount: 1,
              })) as { status?: string; actorKey?: string; feature?: string } | undefined
              if (hasReservationBindingConflict(retryRes)) {
                return conflictResponse()
              }
              retrySequenceByOperation.set(deliveryKey, nextRetry)
              if (retryRes?.status === 'settled') {
                return {
                  status: 200,
                  payload: {
                    ok: true,
                    operation_id: operationId,
                    module: moduleName,
                    duplicate: true,
                    already_settled: true,
                  },
                }
              }
              if (retryRes?.status === 'released') {
                nextRetry += 1
                continue
              }
              acquiredRetryKey = candidateKey
              break
            }
            if (!acquiredRetryKey) {
              const fallbackKey = \`\${operationId}:retry:\${Date.now()}\`
              const fallbackRes = (await hooks.quotaLedger.reserve({
                operationId: fallbackKey,
                actorKey,
                feature,
                amount: 1,
              })) as { status?: string; actorKey?: string; feature?: string } | undefined
              if (hasReservationBindingConflict(fallbackRes)) {
                return conflictResponse()
              }
              acquiredRetryKey = fallbackKey
            }
            quotaReservationKey = acquiredRetryKey
          }
          reserved = true
        } catch (err) {
          const errObj = err as { code?: unknown; status?: unknown } | null
          const errCode = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : ''
          const errStatus = typeof errObj?.status === 'number' ? errObj.status : undefined
          const errMessage = err instanceof Error ? err.message : String(err ?? '')
          const isQuotaLimitError =
            errStatus === 429 ||
            errCode === 'QUOTA_EXCEEDED' ||
            errCode === 'INSUFFICIENT_QUOTA' ||
            errCode === 'INSUFFICIENT_CREDITS' ||
            errCode === 'RATE_LIMITED' ||
            /\\b(?:quota\\s*exceeded|insufficient\\s+(?:quota|credits)|limit\\s*(?:reached|exceeded)|rate\\s*limit)\\b/i.test(
              errMessage,
            )
          if (isQuotaLimitError) {
            return {
              status: 429,
              payload: {
                ok: false,
                code: 'QUOTA_EXCEEDED',
                error: errMessage || 'Quota exceeded',
                operation_id: operationId,
              },
            }
          }
          const isConflictError =
            errStatus === 409 ||
            errCode === 'OPERATION_ID_CONFLICT' ||
            errCode === 'CONFLICT' ||
            errCode === 'IDEMPOTENCY_CONFLICT' ||
            /\\b(?:conflict|already\\s+bound)\\b/i.test(errMessage)
          if (isConflictError) {
            return {
              status: 409,
              payload: {
                ok: false,
                code: errCode || 'OPERATION_ID_CONFLICT',
                error: errMessage || 'operation_id conflict',
                operation_id: operationId,
              },
            }
          }
          return {
            status: 503,
            payload: {
              ok: false,
              code: 'QUOTA_STORE_UNAVAILABLE',
              error: errMessage || 'Quota ledger temporarily unavailable',
              operation_id: operationId,
            },
          }
        }
      }

      try {
        const data = await executor(
          body,
          {
            onUsage: (event) =>
              hooks.onUsage?.({
                ...event,
                operation_id: operationId,
                meta: { ...event.meta, actor_key: actorKey },
              }),
            onEvent: (event) =>
              hooks.onEvent?.({
                ...event,
                operation_id: operationId,
                data: { ...event.data, actor_key: actorKey },
              }),
          },
          env,
          operationId,
        )

        const softFailure = detectSoftFailure(data)
        if (softFailure) {
          if (reserved && hooks.quotaLedger) {
            await hooks.quotaLedger.release(quotaReservationKey, softFailure.reason).catch(() => undefined)
          }
          if (hooks.telemetry) {
            await recordServerEvent({
              ...hooks.telemetry,
              eventName: 'extractor_failed',
              actorKey,
              operationId,
              path: \`/api/extract/\${moduleName}\`,
              props: {
                module: moduleName,
                latency_ms: Date.now() - startedAt,
                code: softFailure.code,
                reason: softFailure.reason,
              },
            }).catch(() => undefined)
          }
          return {
            status: softFailure.status,
            payload: {
              ok: false,
              code: softFailure.code,
              error: softFailure.reason,
              operation_id: operationId,
              module: moduleName,
              ...(softFailure.missingCapabilities
                ? { missing_capabilities: softFailure.missingCapabilities }
                : {}),
              data,
            },
          }
        }

        let settlementWarning: string | undefined
        if (reserved && hooks.quotaLedger) {
          try {
            await hooks.quotaLedger.settle(quotaReservationKey)
          } catch (settleErr) {
            settlementWarning =
              settleErr instanceof Error ? settleErr.message : String(settleErr ?? 'Settlement failed')
          }
        }

        rememberCompletedDelivery(deliveryKey, {
          operation_id: operationId,
          module: moduleName,
          data,
        })

        if (hooks.telemetry) {
          await recordServerEvent({
            ...hooks.telemetry,
            eventName: 'extractor_succeeded',
            actorKey,
            operationId,
            path: \`/api/extract/\${moduleName}\`,
            props: {
              module: moduleName,
              latency_ms: Date.now() - startedAt,
              ...(settlementWarning ? { settlement_warning: settlementWarning } : {}),
            },
          }).catch(() => undefined)
        }

        return {
          status: 200,
          payload: {
            ok: true,
            operation_id: operationId,
            module: moduleName,
            data,
            ...(settlementWarning ? { settlement_warning: settlementWarning } : {}),
          },
        }
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err)
        if (reserved && hooks.quotaLedger) {
          await hooks.quotaLedger.release(quotaReservationKey, 'extractor_failed').catch(() => undefined)
        }
        if (hooks.telemetry) {
          await recordServerEvent({
            ...hooks.telemetry,
            eventName: 'extractor_failed',
            actorKey,
            operationId,
            path: \`/api/extract/\${moduleName}\`,
            props: {
              module: moduleName,
              latency_ms: Date.now() - startedAt,
              reason: errorMessage,
            },
          }).catch(() => undefined)
        }
        const httpErr = err as HttpError
        const status: 400 | 500 =
          typeof httpErr?.status === 'number' && httpErr.status === 400 ? 400 : 500
        return {
          status,
          payload: {
            ok: false,
            code: httpErr?.code ?? (status === 400 ? 'INVALID_REQUEST' : 'EXTRACTOR_FAILED'),
            error: errorMessage,
            operation_id: operationId,
          },
        }
      }
    })()

    inFlightOperations.set(deliveryKey, runPromise)
    try {
      const outcome = await runPromise
      return c.json(outcome.payload, outcome.status)
    } finally {
      inFlightOperations.delete(deliveryKey)
    }
  }

${routes.join('\n\n')}
}
`
}

function patchServerEntryWithExtractorRoutes(source: string): {
  next: string
  changed: boolean
  wired: boolean
} {
  if (/\bregisterExtractorRoutes\s*\(/.test(source)) {
    return { next: source, changed: false, wired: true }
  }

  const appDeclMatch = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Hono\b/.exec(source)
  const appVar = appDeclMatch?.[1] ?? 'app'
  const canWire =
    Boolean(appDeclMatch) ||
    /\bregisterCommerce\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source) ||
    /\bregisterWorkspace\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source)
  if (!canWire) {
    return { next: source, changed: false, wired: false }
  }

  let next = source
  if (!/\bfrom\s+['"]\.\/routes\/extractors(?:\.js)?['"]/.test(next)) {
    const importLine = `import { registerExtractorRoutes } from './routes/extractors.js'`
    const importMatches = Array.from(next.matchAll(/^import\s+[^\n]+$/gm))
    if (importMatches.length > 0) {
      const last = importMatches[importMatches.length - 1]!
      const insertPos = (last.index ?? 0) + last[0].length
      next = `${next.slice(0, insertPos)}\n${importLine}${next.slice(insertPos)}`
    } else {
      next = `${importLine}\n${next}`
    }
  }

  const escapedAppVar = appVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const appCatchAllRe = new RegExp(`^([ \\t]*${escapedAppVar}\\.all\\s*\\(\\s*['"]\\*['"])`, 'm')
  if (/^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterExtractorRoutes($2)`,
    )
  } else if (/^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterExtractorRoutes($2)`,
    )
  } else if (appCatchAllRe.test(next)) {
    next = next.replace(appCatchAllRe, `registerExtractorRoutes(${appVar})\n\n$1`)
  } else if (appDeclMatch) {
    const declLineRe = new RegExp(
      `^([ \\t]*(?:export\\s+)?const\\s+${escapedAppVar}\\s*=\\s*new\\s+Hono[^\\n]*)$`,
      'm',
    )
    next = next.replace(declLineRe, `$1\nregisterExtractorRoutes(${appVar})`)
  }

  return { next, changed: next !== source, wired: /\bregisterExtractorRoutes\s*\(/.test(next) }
}

function updateConfigCapabilitiesSafe(
  content: string,
  capability: string,
): {
  next: string
  capabilities: string[]
  alreadyPresent: boolean
  customAst: boolean
  snippet?: string
} {
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = content.match(capArrayRe)
  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes(capability)) {
      return { next: content, capabilities: existing, alreadyPresent: true, customAst: false }
    }
    const updated = [...existing, capability]
    const formatted = `capabilities: [${updated.map((c) => `'${c}'`).join(', ')}]`
    return {
      next: content.replace(capArrayRe, formatted),
      capabilities: updated,
      alreadyPresent: false,
      customAst: false,
    }
  }

  // Custom dynamic capabilities expression (e.g. `capabilities: buildCaps()`): do not corrupt AST
  if (/\bcapabilities\s*:/.test(content)) {
    return {
      next: content,
      capabilities: [],
      alreadyPresent: false,
      customAst: true,
      snippet: `capabilities: ['${capability}'],`,
    }
  }

  const line = `  capabilities: ['${capability}'],\n`
  if (/^\s*plugins\s*:/m.test(content)) {
    return {
      next: content.replace(/^(\s*plugins\s*:)/m, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
      customAst: false,
    }
  }
  if (/\}\s*as\s+const/.test(content)) {
    return {
      next: content.replace(/(\}\s*as\s+const)/, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
      customAst: false,
    }
  }
  if (/(?:export\s+const\s+\w+\s*=|export\s+default)\s*\{[\s\S]*\}/.test(content)) {
    const lastBrace = content.lastIndexOf('}')
    return {
      next: content.slice(0, lastBrace) + line + content.slice(lastBrace),
      capabilities: [capability],
      alreadyPresent: false,
      customAst: false,
    }
  }

  return {
    next: content,
    capabilities: [],
    alreadyPresent: false,
    customAst: true,
    snippet: `capabilities: ['${capability}'],`,
  }
}

export function addExtractorCapability(
  dir: string,
  options: {
    modules?: readonly ExtractorModule[]
    dryRun?: boolean
    force?: boolean
  } = {},
): AddExtractorCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const modules: ExtractorModule[] = options.modules
    ? Array.from(new Set(options.modules))
    : [...EXTRACTOR_MODULES]
  const routesScaffolded = modules.map((m) => `/api/extract/${m}`)
  const envVarsRequired = collectRequiredExtractorEnvVars(modules)
  const routeRelPath = detectExtractorRouteRelPath(targetDir)
  const routeAbsPath = resolve(targetDir, routeRelPath)

  const filesWritten: string[] = []
  const preservedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  // 1. package.json dependency
  const pkgPath = resolve(targetDir, 'package.json')
  let addedDependency: AddExtractorCapabilityResult['added_dependency']
  if (existsSync(pkgPath)) {
    let pkg: Record<string, unknown> & {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
    } catch (err) {
      throw new CliExecutionError({
        code: 'INVALID_PACKAGE_JSON',
        category: 'args',
        reason: `Failed to parse package.json: ${(err as Error).message}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const existingVer =
      pkg.dependencies?.[EXTRACTOR_PACKAGE_NAME] ?? pkg.devDependencies?.[EXTRACTOR_PACKAGE_NAME]
    const needsZod =
      modules.includes('analyze') && !pkg.dependencies?.zod && !pkg.devDependencies?.zod
    let pkgMutated = false
    const nextDeps: Record<string, string> = { ...(pkg.dependencies ?? {}) }

    if (existingVer) {
      addedDependency = {
        name: EXTRACTOR_PACKAGE_NAME,
        version: existingVer,
        added: false,
        already_present: true,
        package_json_found: true,
        status: 'already_present',
      }
    } else {
      nextDeps[EXTRACTOR_PACKAGE_NAME] = EXTRACTOR_PACKAGE_VERSION
      pkgMutated = true
      addedDependency = {
        name: EXTRACTOR_PACKAGE_NAME,
        version: EXTRACTOR_PACKAGE_VERSION,
        added: true,
        already_present: false,
        package_json_found: true,
        status: dryRun ? 'planned' : 'added',
      }
    }

    if (needsZod) {
      nextDeps.zod = '^3.24.2'
      pkgMutated = true
    }

    if (pkgMutated) {
      const sortedDeps: Record<string, string> = {}
      for (const key of Object.keys(nextDeps).sort()) {
        sortedDeps[key] = nextDeps[key]!
      }
      pkg.dependencies = sortedDeps
      if (!dryRun) {
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      }
      filesWritten.push('package.json')
      nextSteps.push('Install dependencies (`pnpm install` or `npm install`).')
    }
  } else {
    addedDependency = {
      name: EXTRACTOR_PACKAGE_NAME,
      version: EXTRACTOR_PACKAGE_VERSION,
      added: false,
      already_present: false,
      package_json_found: false,
      status: 'missing_package_json',
    }
    notices.push(
      `No package.json found in "${targetDir}"; skipped dependency update for ${EXTRACTOR_PACKAGE_NAME}@${EXTRACTOR_PACKAGE_VERSION}.`,
    )
    nextSteps.push(
      `Create package.json and add "${EXTRACTOR_PACKAGE_NAME}": "${EXTRACTOR_PACKAGE_VERSION}" to dependencies.`,
    )
  }

  // 2. Generate Edge-native extractor route module (preserve existing customized file unless --force)
  const routeContent = renderExtractorRoutesSource(modules)
  const existingRouteContent = existsSync(routeAbsPath) ? readFileSync(routeAbsPath, 'utf8') : null
  if (existingRouteContent !== routeContent) {
    if (existingRouteContent !== null && !force) {
      preservedFiles.push(routeRelPath)
      notices.push(
        `Preserved existing file(s) without overwriting: ${preservedFiles.join(', ')} (pass --force to overwrite).`,
      )
    } else {
      if (!dryRun) {
        mkdirSync(dirname(routeAbsPath), { recursive: true })
        writeFileSync(routeAbsPath, routeContent, 'utf8')
      }
      filesWritten.push(routeRelPath)
    }
  }

  // 3. Update .env.example idempotently
  const envExamplePath = resolve(targetDir, '.env.example')
  const existingEnvExample = existsSync(envExamplePath) ? readFileSync(envExamplePath, 'utf8') : ''
  const missingEnvVars = envVarsRequired.filter(
    (key) => !new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(existingEnvExample),
  )
  if (missingEnvVars.length > 0) {
    const header = '# @aisaaskit/extractors provider keys'
    const lines: string[] = []
    if (!existingEnvExample.includes(header)) {
      lines.push(header)
    }
    for (const key of missingEnvVars) {
      lines.push(`${key}=`)
    }
    const prefix =
      existingEnvExample.length === 0
        ? ''
        : existingEnvExample.endsWith('\n\n')
          ? ''
          : existingEnvExample.endsWith('\n')
            ? '\n'
            : '\n\n'
    const nextEnvExample = `${existingEnvExample}${prefix}${lines.join('\n')}\n`
    if (!dryRun) {
      writeFileSync(envExamplePath, nextEnvExample, 'utf8')
    }
    filesWritten.push('.env.example')
  }

  // 4. Update aisaas.config.ts and .aisaas/profile.yaml if present
  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  const capabilitiesSet = new Set<string>(['extractors'])
  let configUpdated = false
  let configSnippet: string | undefined

  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const res = updateConfigCapabilitiesSafe(origConfig, 'extractors')
    for (const c of res.capabilities) capabilitiesSet.add(c)
    if (res.customAst) {
      configSnippet = res.snippet
      notices.push(
        `aisaas.config.ts uses a custom structure; register 'extractors' manually: ${res.snippet}`,
      )
      nextSteps.push(`Add '${res.snippet}' to aisaas.config.ts.`)
    } else if (!res.alreadyPresent) {
      if (!dryRun) {
        writeFileSync(configPath, res.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
      configUpdated = true
    } else {
      configUpdated = true
    }
  } else {
    configSnippet = `capabilities: ['extractors'],`
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    if (!existingCaps.includes('extractors')) {
      profile.capabilities = [...existingCaps, 'extractors']
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  const entryHint = routeRelPath.startsWith('src/') ? 'src/index.ts' : 'server/index.ts'
  const entryAbsPath = resolve(targetDir, entryHint)
  let serverEntryWired = false
  if (existsSync(entryAbsPath)) {
    const origEntry = readFileSync(entryAbsPath, 'utf8')
    const patched = patchServerEntryWithExtractorRoutes(origEntry)
    serverEntryWired = patched.wired
    if (patched.changed) {
      if (!dryRun) {
        writeFileSync(entryAbsPath, patched.next, 'utf8')
      }
      filesWritten.push(entryHint)
    }
  }

  if (!serverEntryWired) {
    nextSteps.push(
      `Mount \`registerExtractorRoutes(app)\` from \`./routes/extractors\` in \`${entryHint}\`.`,
    )
  }
  if (envVarsRequired.length > 0) {
    nextSteps.push(
      `Set provider keys (${envVarsRequired.join(', ')}) in .dev.vars or Cloudflare Worker secrets.`,
    )
  }
  nextSteps.push('Run `aisaaskit project verify --json` after wiring routes.')

  const alreadyEnabled = filesWritten.length === 0
  const postReport = dryRun ? null : capabilityReport(targetDir, 'extractors')

  return {
    dir: targetDir,
    capability: 'extractors',
    dry_run: dryRun,
    modules,
    added_dependency: addedDependency,
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(preservedFiles.length > 0 ? { preserved_files: preservedFiles } : {}),
    route_file: routeRelPath,
    routes_scaffolded: routesScaffolded,
    env_vars_required: envVarsRequired,
    env_vars_added: missingEnvVars,
    config_updated: configUpdated,
    ...(configSnippet ? { config_snippet: configSnippet } : {}),
    capabilities: Array.from(capabilitiesSet),
    already_enabled: alreadyEnabled,
    state: dryRun
      ? alreadyEnabled
        ? 'installed'
        : 'planned'
      : postReport?.state === 'declared'
        ? 'declared'
        : 'installed',
    missing: dryRun ? [] : (postReport?.missing ?? []),
    next_steps: nextSteps,
    notices,
  }
}
