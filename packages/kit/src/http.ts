import {
  ActionContext,
  ActionDefinition,
  ActionExecutionResult,
  ActionTerminalResult,
  AisaasError,
  createTerminalHelpers,
  executeActionWithParsedInput,
  isActionTerminalResult,
} from '@aisaaskit/core'
import { z } from 'zod'
import type { EdgeExecutionContextLike } from './analytics.js'
import { extractClientIp, normalizeIpPrefix, type Actor, type SessionAuthError } from './auth.js'
import { maskForPlan as applyPaywallMask, type PaywallMaskOptions } from './billing.js'
import type { IdempotencyStore } from './db.js'
import type { EntitlementEngine, EntitlementLease } from './entitlements.js'

export interface ResolvedActorResult {
  actor?: Actor | null
  setCookieHeader?: string
  authError?: SessionAuthError
}

export interface FetchActionHandlerContext<TOutput = unknown, TRuntime = unknown>
  extends ActionContext<TOutput> {
  request: Request
  runtime: TRuntime
  executionCtx?: EdgeExecutionContextLike
  idempotencyKey?: string
  entitlementLease?: EntitlementLease
  effectivePlan?: string
}

export interface ActionPlanMaskContext {
  plan: string
  maskKey: string
  actor?: Actor
}

export type ActionPlanMasker<TData = any, TMasked = any> = (
  data: TData,
  ctx: ActionPlanMaskContext,
) => TMasked | Promise<TMasked>

export type FetchActionCustomHandler<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TRuntime = unknown,
> = (
  ctx: FetchActionHandlerContext<z.output<TOutputSchema>, TRuntime>,
  input: z.output<TInputSchema>,
) =>
  | Promise<ActionTerminalResult<z.output<TOutputSchema>> | z.output<TOutputSchema>>
  | ActionTerminalResult<z.output<TOutputSchema>>
  | z.output<TOutputSchema>

export interface FetchActionHandlerOptions<TRuntime = unknown> {
  resolveActor?: (
    request: Request,
    runtime: TRuntime,
  ) => Promise<ResolvedActorResult | Actor | null | undefined> | ResolvedActorResult | Actor | null | undefined
  /** EntitlementEngine (or per-request resolver) used to enforce `action.entitlement` automatically. */
  entitlementEngine?:
    | EntitlementEngine
    | ((runtime: TRuntime, request: Request) => EntitlementEngine | null | undefined)
  /** Alias for `entitlementEngine`. */
  entitlements?:
    | EntitlementEngine
    | ((runtime: TRuntime, request: Request) => EntitlementEngine | null | undefined)
  /** Named paywall maskers keyed by `action.maskForPlan` (e.g. `{ scanReportFreeMask: (data, { plan }) => ... }`). */
  planMaskers?: Readonly<Record<string, ActionPlanMasker>>
  /** Single output masker invoked whenever `action.maskForPlan` is configured on the action. */
  maskOutput?: ActionPlanMasker
  /** Built-in list paywall mask options applied to array outputs or `{ items: [...] }` outputs when `action.maskForPlan` is set. */
  paywallMask?: PaywallMaskOptions<any>
  /** Explicit actor plan override when `resolveActor` is not used. */
  actorPlan?: string | ((request: Request, runtime: TRuntime, actor?: Actor) => string | undefined)
  idempotencyStore?: IdempotencyStore
  idempotencyScope?: string
  exposeInternalErrors?: boolean
}

export type FetchActionRouteHandler<TRuntime = unknown> = (
  request: Request,
  runtimeCtx?: TRuntime,
  executionCtx?: EdgeExecutionContextLike,
) => Promise<Response>

export interface HonoContextLike<TEnv = unknown> {
  req: { raw: Request }
  env?: TEnv
  executionCtx?: EdgeExecutionContextLike
}

export type HonoActionRouteHandler<TEnv = unknown> = (
  c: HonoContextLike<TEnv>,
) => Promise<Response>

export type NextRouteHandler<TContext = unknown> = (
  request: Request,
  context?: TContext,
) => Promise<Response>

function isResolvedActorResult(value: unknown): value is ResolvedActorResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('actor' in value || 'authError' in value || 'setCookieHeader' in value) &&
    !('kind' in value && 'key' in value)
  )
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  })
}

async function parseRequestInput(request: Request, method: string): Promise<unknown> {
  if (method === 'GET' || method === 'DELETE' || method === 'HEAD') {
    const url = new URL(request.url, 'https://example.invalid')
    const obj: Record<string, string> = {}
    url.searchParams.forEach((value, key) => {
      obj[key] = value
    })
    return obj
  }

  const rawText = await request.text()
  if (rawText.trim().length === 0) {
    return {}
  }
  try {
    return JSON.parse(rawText)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid JSON request body')
  }
}

function toErrorResponse(err: unknown, exposeInternalErrors: boolean): Response {
  if (err instanceof AisaasError) {
    return jsonResponse(
      {
        ok: false,
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      err.status,
    )
  }
  if (err instanceof z.ZodError) {
    return jsonResponse(
      {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: err.message,
        details: { issues: err.issues },
      },
      400,
    )
  }
  return jsonResponse(
    {
      ok: false,
      code: 'INTERNAL_ERROR',
      message:
        exposeInternalErrors && err instanceof Error ? err.message : 'Internal server error',
    },
    500,
  )
}

export function createFetchActionHandler<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TRuntime = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  handler: FetchActionCustomHandler<TInputSchema, TOutputSchema, TRuntime>,
  options?: FetchActionHandlerOptions<TRuntime>,
): FetchActionRouteHandler<TRuntime>
export function createFetchActionHandler<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TRuntime = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  options?: FetchActionHandlerOptions<TRuntime>,
): FetchActionRouteHandler<TRuntime>
export function createFetchActionHandler<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TRuntime = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  handlerOrOptions?:
    | FetchActionCustomHandler<TInputSchema, TOutputSchema, TRuntime>
    | FetchActionHandlerOptions<TRuntime>,
  maybeOptions?: FetchActionHandlerOptions<TRuntime>,
): FetchActionRouteHandler<TRuntime> {
  const customHandler = typeof handlerOrOptions === 'function' ? handlerOrOptions : undefined
  const options: FetchActionHandlerOptions<TRuntime> =
    (typeof handlerOrOptions === 'function' ? maybeOptions : handlerOrOptions) ?? {}

  return async (
    request: Request,
    runtimeCtx?: TRuntime,
    executionCtx?: EdgeExecutionContextLike,
  ): Promise<Response> => {
    const responseHeaders: Record<string, string> = {}
    try {
      const expectedMethod = action.httpRoute?.method?.toUpperCase()
      const actualMethod = request.method.toUpperCase()
      if (expectedMethod && actualMethod !== expectedMethod) {
        return jsonResponse(
          {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            message: `Method ${actualMethod} not allowed for action "${action.name}"; expected ${expectedMethod}`,
          },
          405,
          { allow: expectedMethod },
        )
      }

      let actor: Actor | undefined
      let authError: SessionAuthError | undefined
      if (options.resolveActor) {
        const resolved = await options.resolveActor(request, runtimeCtx as TRuntime)
        if (resolved) {
          if (isResolvedActorResult(resolved)) {
            actor = resolved.actor ?? undefined
            authError = resolved.authError
            if (resolved.setCookieHeader) {
              responseHeaders['set-cookie'] = resolved.setCookieHeader
            }
          } else {
            actor = resolved
          }
        }
      }

      if (authError === 'invalid_bearer_token') {
        throw new AisaasError('UNAUTHORIZED', 'Invalid or expired Bearer token')
      }

      const user =
        actor?.kind === 'user'
          ? {
              id: actor.userId,
              email: actor.email,
              role: actor.role,
              plan: actor.plan,
            }
          : null

      // Enforce action auth contract
      if (action.auth === 'required' && !user) {
        throw new AisaasError('UNAUTHORIZED', `Action "${action.name}" requires authentication`)
      }
      if (action.auth === 'admin') {
        if (!user) {
          throw new AisaasError('UNAUTHORIZED', `Action "${action.name}" requires authentication`)
        }
        if (user.role !== 'admin') {
          throw new AisaasError('FORBIDDEN', `Action "${action.name}" requires admin privileges`)
        }
      }

      const rawInput = await parseRequestInput(
        request,
        action.httpRoute?.method ?? request.method.toUpperCase(),
      )
      const parsedInput = action.parseInput(rawInput)

      const idempotencyKey = request.headers.get('idempotency-key')?.trim() || undefined
      if (action.idempotency === 'required' && !idempotencyKey) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Action "${action.name}" requires an Idempotency-Key header`,
        )
      }

      const requestId =
        request.headers.get('x-request-id')?.trim() || `req_${crypto.randomUUID().replace(/-/g, '')}`
      const operationId = `op_${crypto.randomUUID().replace(/-/g, '')}`

      const rawEngineOption = options.entitlementEngine ?? options.entitlements
      const resolvedEngine =
        typeof rawEngineOption === 'function'
          ? rawEngineOption(runtimeCtx as TRuntime, request)
          : rawEngineOption

      const resolvePlanForMasking = (lease?: EntitlementLease | null): string | undefined => {
        if (typeof options.actorPlan === 'function') {
          const explicit = options.actorPlan(request, runtimeCtx as TRuntime, actor)
          if (explicit) return explicit
        } else if (typeof options.actorPlan === 'string' && options.actorPlan.trim().length > 0) {
          return options.actorPlan.trim()
        }
        if (lease?.effectivePlan) return lease.effectivePlan
        if (actor?.plan) return actor.plan
        if (
          Boolean(action.maskForPlan) ||
          resolvedEngine ||
          options.planMaskers ||
          options.maskOutput ||
          options.paywallMask
        ) {
          return 'free'
        }
        return undefined
      }

      const applyActionPlanMask = async (
        validatedData: z.output<TOutputSchema>,
        effectivePlan: string | undefined,
      ): Promise<unknown> => {
        const maskKey = action.maskForPlan
        if (!maskKey || !effectivePlan) return validatedData

        const maskCtx: ActionPlanMaskContext = {
          plan: effectivePlan,
          maskKey,
          ...(actor ? { actor } : {}),
        }

        const namedMasker = options.planMaskers?.[maskKey]
        if (namedMasker) {
          const masked = await namedMasker(validatedData, maskCtx)
          const reparsed = action.output.safeParse(masked)
          return reparsed.success ? reparsed.data : masked
        }

        if (options.maskOutput) {
          const masked = await options.maskOutput(validatedData, maskCtx)
          const reparsed = action.output.safeParse(masked)
          return reparsed.success ? reparsed.data : masked
        }

        if (options.paywallMask) {
          if (Array.isArray(validatedData)) {
            return applyPaywallMask(validatedData, effectivePlan, options.paywallMask)
          }
          if (
            validatedData &&
            typeof validatedData === 'object' &&
            Array.isArray((validatedData as Record<string, unknown>).items)
          ) {
            const obj = validatedData as Record<string, unknown>
            const maskedPayload = applyPaywallMask(
              obj.items as readonly unknown[],
              effectivePlan,
              options.paywallMask,
            )
            return {
              ...obj,
              items: maskedPayload.items,
              masked: maskedPayload.masked,
              totalCount: maskedPayload.totalCount,
              visibleCount: maskedPayload.visibleCount,
              lockedCount: maskedPayload.lockedCount,
              locked_preview: maskedPayload.locked_preview,
            }
          }
        }

        // Built-in default paywall mask when actor's plan matches `action.maskForPlan` (e.g. `maskForPlan: 'free'`)
        // or actor is on 'free' and output carries an `items` array without a custom masker
        const normalizedPlan = effectivePlan.trim().toLowerCase()
        const normalizedMaskKey = maskKey.trim().toLowerCase()
        const shouldAutoMask =
          normalizedPlan === normalizedMaskKey ||
          (normalizedPlan === 'free' && !['pro', 'team', 'business', 'enterprise'].includes(normalizedPlan))
        if (shouldAutoMask) {
          if (Array.isArray(validatedData)) {
            return applyPaywallMask(validatedData, effectivePlan, { freeLimit: 3 })
          }
          if (
            validatedData &&
            typeof validatedData === 'object' &&
            Array.isArray((validatedData as Record<string, unknown>).items)
          ) {
            const obj = validatedData as Record<string, unknown>
            const maskedPayload = applyPaywallMask(obj.items as readonly unknown[], effectivePlan, {
              freeLimit: 3,
            })
            return {
              ...obj,
              items: maskedPayload.items,
              masked: maskedPayload.masked,
              totalCount: maskedPayload.totalCount,
              visibleCount: maskedPayload.visibleCount,
              lockedCount: maskedPayload.lockedCount,
              locked_preview: maskedPayload.locked_preview,
            }
          }
        }

        return validatedData
      }

      const runAction = async (): Promise<ActionExecutionResult<any>> => {
        let lease: EntitlementLease | null = null
        if (action.entitlement && resolvedEngine) {
          const entitlementActor: Actor =
            actor ?? {
              kind: 'anonymous',
              key: 'anon:public',
              visitorId: 'public',
              ipPrefix: normalizeIpPrefix(extractClientIp(request)),
              plan:
                typeof options.actorPlan === 'string' && options.actorPlan.trim().length > 0
                  ? (options.actorPlan.trim() as 'free')
                  : 'free',
              cookieVerified: false,
            }
          const resourceKey = action.entitlement.resourceKey
            ? action.entitlement.resourceKey(parsedInput)
            : undefined
          lease = await resolvedEngine.require({
            actor: entitlementActor,
            feature: action.entitlement.feature,
            operationId,
            reserve: action.entitlement.reserve,
            bucket: action.entitlement.bucket,
            ...(resourceKey ? { resourceKey } : {}),
            ...(action.entitlement.globalDailyCostCapUsd !== undefined
              ? { globalDailyCostCapUsd: action.entitlement.globalDailyCostCapUsd }
              : {}),
          })
        }

        const effectivePlan = resolvePlanForMasking(lease)
        const effectiveUser =
          user && effectivePlan && user.plan !== effectivePlan
            ? { ...user, plan: effectivePlan }
            : user

        try {
          let outcome: ActionExecutionResult<any>
          if (!customHandler) {
            // Input was parsed once above; never re-parse (transforms must run exactly once).
            const directRes = await executeActionWithParsedInput(
              action,
              {
                requestId,
                operationId,
                actor,
                user: effectiveUser,
                ...(resolvedEngine ? { entitlements: resolvedEngine } : {}),
              },
              parsedInput,
            )
            const maskedData = await applyActionPlanMask(directRes.data, effectivePlan)
            outcome = {
              ...directRes,
              data: maskedData,
            }
          } else {
            const helpers = createTerminalHelpers<z.output<TOutputSchema>>()
            const ctx: FetchActionHandlerContext<z.output<TOutputSchema>, TRuntime> = {
              request,
              runtime: runtimeCtx as TRuntime,
              ...(executionCtx ? { executionCtx } : {}),
              requestId,
              operationId,
              actor,
              user: effectiveUser,
              ...(resolvedEngine ? { entitlements: resolvedEngine } : {}),
              ...(lease ? { entitlementLease: lease } : {}),
              ...(effectivePlan ? { effectivePlan } : {}),
              ...(idempotencyKey ? { idempotencyKey } : {}),
              ...helpers,
            }

            const rawResult = await customHandler(ctx, parsedInput)
            if (isActionTerminalResult<z.output<TOutputSchema>>(rawResult)) {
              const validated = action.parseOutput(rawResult.data)
              const maskedData = await applyActionPlanMask(validated, effectivePlan)
              outcome = {
                ok: true,
                terminal: rawResult.terminal,
                data: maskedData,
                ...(rawResult.reason !== undefined ? { reason: rawResult.reason } : {}),
              }
            } else {
              const validated = action.parseOutput(rawResult)
              const maskedData = await applyActionPlanMask(validated, effectivePlan)
              outcome = {
                ok: true,
                terminal: 'done',
                data: maskedData,
              }
            }
          }

          if (lease) {
            if (outcome.terminal === 'done') {
              await lease.settle()
            } else {
              await lease.release(outcome.reason ?? 'action_undone')
            }
          }

          return outcome
        } catch (err) {
          if (lease) {
            await lease.release('action_error').catch(() => undefined)
          }
          throw err
        }
      }

      if (options.idempotencyStore && idempotencyKey) {
        const scope = options.idempotencyScope ?? `${action.name}:${actor?.key ?? 'public'}`
        const { result, replayed } = await options.idempotencyStore.execute(
          scope,
          idempotencyKey,
          parsedInput,
          runAction,
        )
        if (replayed) {
          responseHeaders['x-idempotency-replayed'] = 'true'
        }
        return jsonResponse(result, 200, responseHeaders)
      }

      const result = await runAction()
      return jsonResponse(result, 200, responseHeaders)
    } catch (err) {
      const errRes = toErrorResponse(err, options.exposeInternalErrors ?? false)
      if (responseHeaders['set-cookie']) {
        errRes.headers.set('set-cookie', responseHeaders['set-cookie'])
      }
      return errRes
    }
  }
}

/**
 * Hono-compatible route handler adapter wrapping `createFetchActionHandler`.
 */
export function createHonoActionRoute<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TEnv = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  handler: FetchActionCustomHandler<TInputSchema, TOutputSchema, TEnv>,
  options?: FetchActionHandlerOptions<TEnv>,
): HonoActionRouteHandler<TEnv>
export function createHonoActionRoute<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TEnv = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  options?: FetchActionHandlerOptions<TEnv>,
): HonoActionRouteHandler<TEnv>
export function createHonoActionRoute<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TEnv = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  handlerOrOptions?:
    | FetchActionCustomHandler<TInputSchema, TOutputSchema, TEnv>
    | FetchActionHandlerOptions<TEnv>,
  maybeOptions?: FetchActionHandlerOptions<TEnv>,
): HonoActionRouteHandler<TEnv> {
  const fetchHandler =
    typeof handlerOrOptions === 'function'
      ? createFetchActionHandler(action, handlerOrOptions, maybeOptions)
      : createFetchActionHandler(action, handlerOrOptions)
  return (c: HonoContextLike<TEnv>) => {
    let executionCtx: EdgeExecutionContextLike | undefined
    try {
      executionCtx = c.executionCtx
    } catch {
      executionCtx = undefined
    }
    return fetchHandler(c.req.raw, c.env, executionCtx)
  }
}

/**
 * Next.js App Router (`route.ts`) handler adapter wrapping `createFetchActionHandler`.
 */
export function createNextRouteHandler<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TContext = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  handler: FetchActionCustomHandler<TInputSchema, TOutputSchema, TContext>,
  options?: FetchActionHandlerOptions<TContext>,
): NextRouteHandler<TContext>
export function createNextRouteHandler<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TContext = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  options?: FetchActionHandlerOptions<TContext>,
): NextRouteHandler<TContext>
export function createNextRouteHandler<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
  TContext = unknown,
>(
  action: ActionDefinition<TInputSchema, TOutputSchema>,
  handlerOrOptions?:
    | FetchActionCustomHandler<TInputSchema, TOutputSchema, TContext>
    | FetchActionHandlerOptions<TContext>,
  maybeOptions?: FetchActionHandlerOptions<TContext>,
): NextRouteHandler<TContext> {
  const fetchHandler =
    typeof handlerOrOptions === 'function'
      ? createFetchActionHandler(action, handlerOrOptions, maybeOptions)
      : createFetchActionHandler(action, handlerOrOptions)
  return (request: Request, context?: TContext) => fetchHandler(request, context)
}

export interface SseWriter {
  send(data: unknown, event?: string, id?: string): void
  comment(text: string): void
  done(): void
  close(): void
}

export interface SseResponseOptions {
  headers?: Record<string, string>
  status?: number
  autoDone?: boolean
  exposeInternalErrors?: boolean
}

/**
 * Creates a standard Fetch API `text/event-stream` Response with `Cache-Control: no-cache, no-transform`,
 * JSON/text `send(data, event?, id?)` framing, and `[DONE]` terminator compatible with `createActionClient().stream()`.
 */
export function createSseResponse(
  producer: (writer: SseWriter) => Promise<void> | void,
  options: SseResponseOptions = {},
): Response {
  const encoder = new TextEncoder()
  const autoDone = options.autoDone ?? true
  const exposeInternalErrors = options.exposeInternalErrors ?? false
  let closed = false

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let doneSent = false

      const enqueue = (text: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          closed = true
        }
      }

      const close = () => {
        if (closed) return
        closed = true
        try {
          controller.close()
        } catch {
          // Stream already closed or cancelled
        }
      }

      const done = () => {
        if (closed || doneSent) return
        doneSent = true
        enqueue('data: [DONE]\n\n')
      }

      const writer: SseWriter = {
        send(data: unknown, event?: string, id?: string) {
          if (closed) return
          const lines: string[] = []
          if (id !== undefined) lines.push(`id: ${id.replace(/[\r\n]+/g, '')}`)
          if (event !== undefined) lines.push(`event: ${event.replace(/[\r\n]+/g, '')}`)
          const serialized = typeof data === 'string' ? data : JSON.stringify(data)
          for (const dataLine of serialized.split(/\r?\n/)) {
            lines.push(`data: ${dataLine}`)
          }
          enqueue(`${lines.join('\n')}\n\n`)
        },
        comment(text: string) {
          if (closed) return
          enqueue(`: ${text.replace(/\r?\n/g, ' ')}\n\n`)
        },
        done,
        close,
      }

      Promise.resolve()
        .then(() => producer(writer))
        .then(() => {
          if (autoDone && !doneSent) {
            done()
          }
          close()
        })
        .catch((err) => {
          const code = err instanceof AisaasError ? err.code : 'INTERNAL_ERROR'
          const message =
            err instanceof AisaasError
              ? err.message
              : exposeInternalErrors && err instanceof Error
                ? err.message
                : 'Internal server error'
          writer.send({ code, message }, 'error')
          close()
        })
    },
    cancel() {
      closed = true
    },
  })

  return new Response(stream, {
    status: options.status ?? 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      ...options.headers,
    },
  })
}

// ============================================================================
// Strict Chrome Extension Origin Guard (CORS / Request Origin Validation)
// ============================================================================

export const CHROME_EXTENSION_ID_RE = /^[a-z]{32}$/
export const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-z]{32})$/

export interface ExtensionOriginGuardOptions {
  /** Production Chrome Web Store extension IDs (32-char lowercase ID or `chrome-extension://<32-char-id>`). Wildcards are always rejected. */
  allowedExtensionIds?: readonly string[]
  /** Unpacked local/sandbox dev extension IDs. Ignored in production. Wildcards are always rejected. */
  devExtensionIds?: readonly string[]
  /** Runtime environment (`local`, `development`, `sandbox`, `production`). Defaults to `'production'` (fail-closed). */
  env?: string
}

export interface ExtensionOriginCheckResult {
  allowed: boolean
  origin: string | null
  extensionId: string | null
  reason?: string
}

export interface ExtensionOriginCorsOptions {
  allowMethods?: string
  allowHeaders?: string
  allowCredentials?: boolean
}

export interface ExtensionOriginGuard {
  readonly env: string
  readonly isProduction: boolean
  readonly allowedExtensionIds: readonly string[]
  readonly devExtensionIds: readonly string[]
  readonly activeExtensionIds: readonly string[]
  readonly rejectedEntries: readonly string[]
  isAllowedOrigin(origin: string | null | undefined): boolean
  checkOrigin(origin: string | null | undefined): ExtensionOriginCheckResult
  checkRequest(request: Request): ExtensionOriginCheckResult
  corsHeaders(
    origin: string | null | undefined,
    options?: ExtensionOriginCorsOptions,
  ): Record<string, string>
}

/**
 * Parse and validate an explicit Chrome Extension ID (`<32-char-id>` or `chrome-extension://<32-char-id>`).
 * Rejects wildcards (`*`, `chrome-extension://*`), paths, ports, and non-32-char IDs.
 */
export function parseChromeExtensionId(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed || trimmed.includes('*')) return null
  const originMatch = CHROME_EXTENSION_ORIGIN_RE.exec(trimmed)
  if (originMatch?.[1]) return originMatch[1]
  if (CHROME_EXTENSION_ID_RE.test(trimmed)) return trimmed
  return null
}

function isNonProductionEnv(env?: string): boolean {
  const normalized = (env ?? 'production').trim().toLowerCase()
  return normalized === 'local' || normalized === 'development' || normalized === 'dev' || normalized === 'sandbox'
}

/**
 * Create a strict Chrome Extension origin guard that enforces explicit 32-char Chrome Web Store
 * extension IDs (`chrome-extension://<32-char-id>`) and unconditionally rejects wildcards in production.
 */
export function createExtensionOriginGuard(
  options: ExtensionOriginGuardOptions = {},
): ExtensionOriginGuard {
  const env = (options.env ?? 'production').trim().toLowerCase() || 'production'
  const isProduction = !isNonProductionEnv(env)

  const rejectedEntries: string[] = []
  const parseList = (raw?: readonly string[]): string[] => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of raw ?? []) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed) continue
      const id = parseChromeExtensionId(trimmed)
      if (!id) {
        rejectedEntries.push(trimmed)
        continue
      }
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
    return out
  }

  const allowedExtensionIds = parseList(options.allowedExtensionIds)
  const devExtensionIds = parseList(options.devExtensionIds)
  const activeSet = new Set<string>(
    isProduction ? allowedExtensionIds : [...allowedExtensionIds, ...devExtensionIds],
  )
  const activeExtensionIds = Array.from(activeSet)

  const checkOrigin = (origin: string | null | undefined): ExtensionOriginCheckResult => {
    if (typeof origin !== 'string' || !origin.trim()) {
      return { allowed: false, origin: null, extensionId: null, reason: 'missing_origin' }
    }
    const trimmed = origin.trim()
    if (trimmed.includes('*')) {
      return {
        allowed: false,
        origin: trimmed,
        extensionId: null,
        reason: 'wildcard_not_allowed',
      }
    }
    const match = CHROME_EXTENSION_ORIGIN_RE.exec(trimmed)
    if (!match?.[1]) {
      return {
        allowed: false,
        origin: trimmed,
        extensionId: null,
        reason: 'invalid_extension_origin',
      }
    }
    const extId = match[1]
    if (!activeSet.has(extId)) {
      return {
        allowed: false,
        origin: trimmed,
        extensionId: extId,
        reason:
          isProduction && devExtensionIds.includes(extId)
            ? 'dev_extension_id_blocked_in_production'
            : 'extension_id_not_allowed',
      }
    }
    return {
      allowed: true,
      origin: trimmed,
      extensionId: extId,
    }
  }

  const isAllowedOrigin = (origin: string | null | undefined): boolean =>
    checkOrigin(origin).allowed

  const checkRequest = (request: Request): ExtensionOriginCheckResult =>
    checkOrigin(request.headers.get('origin'))

  const corsHeaders = (
    origin: string | null | undefined,
    corsOpts: ExtensionOriginCorsOptions = {},
  ): Record<string, string> => {
    const verdict = checkOrigin(origin)
    if (!verdict.allowed || !verdict.origin) {
      return { Vary: 'Origin' }
    }
    return {
      'Access-Control-Allow-Origin': verdict.origin,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': corsOpts.allowMethods ?? 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers':
        corsOpts.allowHeaders ?? 'Content-Type, Authorization, X-API-Key, X-AISaaS-Client',
      ...(corsOpts.allowCredentials ? { 'Access-Control-Allow-Credentials': 'true' } : {}),
    }
  }

  return Object.freeze({
    env,
    isProduction,
    allowedExtensionIds: Object.freeze(allowedExtensionIds),
    devExtensionIds: Object.freeze(devExtensionIds),
    activeExtensionIds: Object.freeze(activeExtensionIds),
    rejectedEntries: Object.freeze(rejectedEntries),
    isAllowedOrigin,
    checkOrigin,
    checkRequest,
    corsHeaders,
  })
}

/**
 * Pure helper checking whether an `Origin` header is an explicitly allowed
 * `chrome-extension://<32-char-id>` origin under the given allowlist & environment.
 */
export function isAllowedExtensionOrigin(
  origin: string | null | undefined,
  options: ExtensionOriginGuardOptions = {},
): boolean {
  return createExtensionOriginGuard(options).isAllowedOrigin(origin)
}
