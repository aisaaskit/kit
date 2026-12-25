import { z } from 'zod'
import { AisaasError } from './errors.js'

export const ActionEffectSchema = z.enum(['read', 'write'])
export type ActionEffect = z.infer<typeof ActionEffectSchema>

export const ActionAuthSchema = z.enum(['public', 'optional', 'required', 'admin'])
export type ActionAuth = z.infer<typeof ActionAuthSchema>

export const ActionIdempotencySchema = z.enum(['none', 'optional', 'required'])
export type ActionIdempotency = z.infer<typeof ActionIdempotencySchema>

export const ActionEntitlementBucketSchema = z.enum(['delivery', 'attempt_and_delivery'])
export type ActionEntitlementBucket = z.infer<typeof ActionEntitlementBucketSchema>

export interface ActionEntitlementSpec<TInput = unknown> {
  feature: string
  reserve: number
  bucket: ActionEntitlementBucket
  globalDailyCostCapUsd?: number
  resourceKey?: (input: TInput) => string
}

export interface ActionExposeSpec {
  http?: string
  mcp?: boolean
}

export interface ActionTerminalResult<TOutput> {
  readonly __aisaas_terminal: true
  readonly terminal: 'done' | 'undone'
  readonly data: TOutput
  readonly reason?: string
}

export interface ActionLogger {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

export interface ActionActorRef {
  kind: 'anonymous' | 'user'
  key: string
  userId?: string
  visitorId?: string
  ipPrefix?: string
  plan?: string
  role?: 'user' | 'admin'
}

export interface ActionContextBase {
  requestId: string
  operationId: string
  actor?: ActionActorRef
  user?: { id: string; email?: string; role?: 'user' | 'admin'; plan?: string } | null
  db?: unknown
  edge?: unknown
  storage?: unknown
  ai?: unknown
  entitlements?: unknown
  billing?: unknown
  analytics?: unknown
  jobs?: unknown
  log?: ActionLogger
}

export interface ActionContext<TOutput = unknown> extends ActionContextBase {
  done(data: TOutput): ActionTerminalResult<TOutput>
  undone(data: TOutput, reason?: string): ActionTerminalResult<TOutput>
}

export interface ActionSpec<
  TInputSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny = z.ZodTypeAny,
> {
  name: string
  summary: string
  input: TInputSchema
  output: TOutputSchema
  effect: ActionEffect
  auth: ActionAuth
  entitlement?: ActionEntitlementSpec<z.infer<TInputSchema>>
  maskForPlan?: string
  idempotency?: ActionIdempotency
  expose?: ActionExposeSpec
  handler: (
    ctx: ActionContext<z.infer<TOutputSchema>>,
    input: z.infer<TInputSchema>,
  ) => Promise<ActionTerminalResult<z.infer<TOutputSchema>> | z.infer<TOutputSchema>>
}

export interface ParsedHttpRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
}

export interface ActionExecutionResult<TOutput> {
  ok: true
  terminal: 'done' | 'undone'
  data: TOutput
  reason?: string
}

export interface ActionDefinition<
  TInputSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny = z.ZodTypeAny,
> {
  readonly name: string
  readonly summary: string
  readonly input: TInputSchema
  readonly output: TOutputSchema
  readonly effect: ActionEffect
  readonly auth: ActionAuth
  readonly entitlement?: ActionEntitlementSpec<z.infer<TInputSchema>>
  readonly maskForPlan?: string
  readonly idempotency: ActionIdempotency
  readonly expose: {
    readonly http?: string
    readonly mcp: boolean
  }
  readonly httpRoute: ParsedHttpRoute | null
  readonly handler: ActionSpec<TInputSchema, TOutputSchema>['handler']
  parseInput(raw: unknown): z.infer<TInputSchema>
  parseOutput(raw: unknown): z.infer<TOutputSchema>
  execute(
    ctx: ActionContextBase,
    rawInput: unknown,
  ): Promise<ActionExecutionResult<z.infer<TOutputSchema>>>
}

const HTTP_ROUTE_PATTERN = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s]*)$/

export function isActionTerminalResult<T>(value: unknown): value is ActionTerminalResult<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).__aisaas_terminal === true &&
    ((value as Record<string, unknown>).terminal === 'done' ||
      (value as Record<string, unknown>).terminal === 'undone')
  )
}

export function createTerminalHelpers<TOutput>(): Pick<ActionContext<TOutput>, 'done' | 'undone'> {
  return {
    done(data: TOutput): ActionTerminalResult<TOutput> {
      return { __aisaas_terminal: true, terminal: 'done', data }
    },
    undone(data: TOutput, reason?: string): ActionTerminalResult<TOutput> {
      return {
        __aisaas_terminal: true,
        terminal: 'undone',
        data,
        ...(reason !== undefined ? { reason } : {}),
      }
    },
  }
}

export function defineAction<
  TInputSchema extends z.ZodTypeAny,
  TOutputSchema extends z.ZodTypeAny,
>(spec: ActionSpec<TInputSchema, TOutputSchema>): ActionDefinition<TInputSchema, TOutputSchema> {
  if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(spec.name)) {
    throw new AisaasError('VALIDATION_ERROR', `Invalid action name "${spec.name}"`)
  }
  if (!spec.summary || spec.summary.trim().length === 0) {
    throw new AisaasError('VALIDATION_ERROR', `Action "${spec.name}" requires a non-empty summary`)
  }

  ActionEffectSchema.parse(spec.effect)
  ActionAuthSchema.parse(spec.auth)
  const idempotency = ActionIdempotencySchema.parse(spec.idempotency ?? 'none')

  if (spec.entitlement) {
    if (!spec.entitlement.feature || spec.entitlement.feature.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', `Action "${spec.name}" entitlement.feature is required`)
    }
    if (!Number.isInteger(spec.entitlement.reserve) || spec.entitlement.reserve < 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Action "${spec.name}" entitlement.reserve must be a non-negative integer`,
      )
    }
    ActionEntitlementBucketSchema.parse(spec.entitlement.bucket)
    if (
      spec.entitlement.globalDailyCostCapUsd !== undefined &&
      (!Number.isFinite(spec.entitlement.globalDailyCostCapUsd) ||
        spec.entitlement.globalDailyCostCapUsd <= 0)
    ) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Action "${spec.name}" globalDailyCostCapUsd must be a positive finite number`,
      )
    }
  }

  let httpRoute: ParsedHttpRoute | null = null
  if (spec.expose?.http !== undefined) {
    const match = HTTP_ROUTE_PATTERN.exec(spec.expose.http.trim())
    if (!match) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Action "${spec.name}" expose.http must match "METHOD /path" (got "${spec.expose.http}")`,
      )
    }
    httpRoute = {
      method: match[1] as ParsedHttpRoute['method'],
      path: match[2],
    }
  }

  const parseInput = (raw: unknown): z.infer<TInputSchema> => {
    const res = spec.input.safeParse(raw)
    if (!res.success) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid input for action "${spec.name}": ${res.error.message}`,
        { details: { action: spec.name, issues: res.error.issues } },
      )
    }
    return res.data
  }

  const parseOutput = (raw: unknown): z.infer<TOutputSchema> => {
    const res = spec.output.safeParse(raw)
    if (!res.success) {
      throw new AisaasError(
        'INTERNAL_ERROR',
        `Invalid output for action "${spec.name}": ${res.error.message}`,
        { details: { action: spec.name, issues: res.error.issues } },
      )
    }
    return res.data
  }

  return Object.freeze({
    name: spec.name,
    summary: spec.summary,
    input: spec.input,
    output: spec.output,
    effect: spec.effect,
    auth: spec.auth,
    entitlement: spec.entitlement,
    maskForPlan: spec.maskForPlan,
    idempotency,
    expose: Object.freeze({
      http: spec.expose?.http,
      mcp: spec.expose?.mcp ?? false,
    }),
    httpRoute,
    handler: spec.handler,
    parseInput,
    parseOutput,
    async execute(
      baseCtx: ActionContextBase,
      rawInput: unknown,
    ): Promise<ActionExecutionResult<z.infer<TOutputSchema>>> {
      // Enforce auth guard
      if (
        (spec.auth === 'required' || spec.auth === 'admin') &&
        (!baseCtx.user || baseCtx.actor?.kind === 'anonymous')
      ) {
        throw new AisaasError('UNAUTHORIZED', `Action "${spec.name}" requires authentication`)
      }
      if (spec.auth === 'admin' && baseCtx.user?.role !== 'admin') {
        throw new AisaasError('FORBIDDEN', `Action "${spec.name}" requires admin privileges`)
      }

      const parsedInput = parseInput(rawInput)
      const helpers = createTerminalHelpers<z.infer<TOutputSchema>>()
      const fullCtx: ActionContext<z.infer<TOutputSchema>> = {
        ...baseCtx,
        ...helpers,
      }

      const rawResult = await spec.handler(fullCtx, parsedInput)
      if (isActionTerminalResult<z.infer<TOutputSchema>>(rawResult)) {
        const validated = parseOutput(rawResult.data)
        return {
          ok: true,
          terminal: rawResult.terminal,
          data: validated,
          ...(rawResult.reason !== undefined ? { reason: rawResult.reason } : {}),
        }
      }

      const validated = parseOutput(rawResult)
      return {
        ok: true,
        terminal: 'done',
        data: validated,
      }
    },
  })
}
