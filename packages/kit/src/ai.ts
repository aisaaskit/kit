import {
  AisaasError,
  TargetEnv,
  UsageCostRecord,
  UsageCostRecordSchema,
  type UsageTrafficClass,
} from '@aisaaskit/core'
import { z } from 'zod'
import type { ServiceBindingFetcher } from './analytics.js'
import { resolveFetchImpl } from './_fetch.js'

export interface ModelTarget {
  provider: string
  model: string
  tier?: 'L1' | 'L1.5' | 'L2'
  gatewayId?: string
  baseUrl?: string
  apiKeySecretName?: string
  pricing?: ModelTokenPricing
}

export interface LogicalModelRoute {
  primary: ModelTarget
  fallbacks: ModelTarget[]
}

export interface ProviderInvokeResult {
  rawOutput: unknown
  tokensIn: number
  tokensOut: number
  costUsd: number
  latencyMs?: number
}

export type ProviderInvokeFn = (params: {
  target: ModelTarget
  prompt: unknown
  attemptId: string
  feedback?: string[]
}) => Promise<ProviderInvokeResult>

export type CircuitState = 'closed' | 'degraded' | 'open'

export interface HealthKeySnapshot {
  healthKey: string
  state: CircuitState
  consecutiveInfraFailures: number
  openedAtMs: number | null
}

export type AgentMessageRole = 'system' | 'user' | 'assistant' | 'tool'

export interface AgentToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  rawArguments?: string
  parseError?: string
}

export interface AgentMessage {
  id: string
  role: AgentMessageRole
  content: string
  toolCalls?: AgentToolCall[]
  toolCallId?: string
  name?: string
  tokensEstimate?: number
  createdAt: string
  meta?: Record<string, unknown>
}

export type JsonSchemaObject = Record<string, unknown>

export interface AgentToolDefinition {
  name: string
  description: string
  parameters: JsonSchemaObject
}

export type AgentToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; name: string }

export type PricingSource = 'gateway' | 'configured' | 'builtin' | 'fallback' | 'unpriced'

export interface ModelTurnUsage {
  tokensIn: number
  tokensOut: number
  totalTokens: number
  costUsd: number
  latencyMs: number
  costEstimated?: boolean
  pricingSource?: PricingSource
}

export type ModelStreamChunk =
  | {
      type: 'text_delta'
      text: string
    }
  | {
      type: 'tool_call_delta'
      index: number
      toolCallId?: string
      name?: string
      argumentsDelta: string
    }
  | {
      type: 'turn_complete'
      message: AgentMessage
      toolCalls: AgentToolCall[]
      usage: ModelTurnUsage
      target: ModelTarget
      usedFallback: boolean
    }

export interface ChatTurnParams {
  model: string
  healthKey: string
  operationId: string
  actorKey: string
  feature: string
  messages: AgentMessage[]
  tools?: AgentToolDefinition[]
  toolChoice?: AgentToolChoice
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
  isQa?: boolean
  trafficClass?: UsageTrafficClass
  /** Optional per-request runtime env bindings (allows module-level singleton AiRouter to resolve secrets per request). */
  env?: Record<string, unknown>
  /** Optional per-request API key override. */
  apiKey?: string | ((target: ModelTarget) => string)
  /** Optional per-request base URL override. */
  baseUrl?: string | ((target: ModelTarget) => string)
  /** Optional per-request usage cost sink invoked in addition to (or when overriding) `AiRouterOptions.onUsageCost`. */
  onUsageCost?: (record: UsageCostRecord) => Promise<void> | void
}

export interface ChatTurnOutcome {
  message: AgentMessage
  toolCalls: AgentToolCall[]
  usage: ModelTurnUsage
  target: ModelTarget
  usedFallback: boolean
  finishReason?: string | null
  costEstimated?: boolean
  pricingSource?: PricingSource
}

export interface ChatGatewayTurnRequest {
  target: ModelTarget
  attemptId: string
  messages: AgentMessage[]
  tools?: AgentToolDefinition[]
  toolChoice?: AgentToolChoice
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
  env?: Record<string, unknown>
  apiKey?: string | ((target: ModelTarget) => string)
  baseUrl?: string | ((target: ModelTarget) => string)
}

export interface ChatGatewayTurnOutput {
  content: string
  toolCalls: AgentToolCall[]
  tokensIn: number
  tokensOut: number
  costUsd: number
  latencyMs?: number
  finishReason?: string | null
  messageId?: string
  costEstimated?: boolean
  pricingSource?: PricingSource
}

export type ChatGatewayStreamEvent =
  | {
      type: 'text_delta'
      text: string
    }
  | {
      type: 'tool_call_delta'
      index: number
      toolCallId?: string
      name?: string
      argumentsDelta: string
    }
  | {
      type: 'complete'
      output: ChatGatewayTurnOutput
    }

export interface ChatGatewayTransport {
  invokeTurn?: (req: ChatGatewayTurnRequest) => Promise<ChatGatewayTurnOutput>
  streamTurn?: (req: ChatGatewayTurnRequest) => AsyncIterable<ChatGatewayStreamEvent>
}

export interface AiRouterOptions {
  projectId: string
  env: TargetEnv
  routes: Record<string, LogicalModelRoute>
  invoke?: ProviderInvokeFn
  chatTransport?: ChatGatewayTransport
  onUsageCost: (record: UsageCostRecord) => Promise<void> | void
  fallbackThreshold?: number // default 2
  openThreshold?: number // default 4
  cooldownMs?: number // default 60_000
  now?: () => number
}

export interface GenerateObjectParams<TSchema extends z.ZodTypeAny> {
  model: string
  healthKey: string
  operationId: string
  actorKey: string
  feature: string
  schema: TSchema
  input: unknown
  isQa?: boolean
  trafficClass?: UsageTrafficClass
  guardrail?: (output: z.infer<TSchema>) => { passed: boolean; violations?: string[] }
  onDpoNegativePair?: (pair: {
    healthKey: string
    operationId: string
    rejectedOutput: z.infer<TSchema>
    violations: string[]
    chosenOutput?: z.infer<TSchema>
  }) => Promise<void> | void
  enableReflexionRetry?: boolean
}

export interface GenerateObjectOutcome<T> {
  output: T
  target: ModelTarget
  attempts: number
  usedFallback: boolean
  guardrailPassed: boolean
  reflexionRetried: boolean
}

interface HealthKeyInternalState {
  consecutiveInfraFailures: number
  openedAtMs: number | null
}

function isRetryableModelInfraError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) {
    return false
  }
  if (err instanceof GatewayHttpError) {
    return (
      err.status === 408 ||
      err.status === 429 ||
      err.status === 529 ||
      (err.status >= 500 && err.status < 600)
    )
  }
  if (err instanceof AisaasError) {
    if (err.code === 'VALIDATION_ERROR' || err.code === 'UNAUTHORIZED' || err.code === 'FORBIDDEN') {
      return false
    }
    return (
      err.retryable === true ||
      err.code === 'RATE_LIMITED' ||
      err.status === 408 ||
      err.status === 429 ||
      err.status === 529 ||
      (err.status >= 500 && err.status < 600)
    )
  }
  if (err && typeof err === 'object') {
    const rawStatus = (err as { status?: unknown; statusCode?: unknown }).status ??
      (err as { statusCode?: unknown }).statusCode
    if (typeof rawStatus === 'number' && Number.isFinite(rawStatus)) {
      return (
        rawStatus === 408 ||
        rawStatus === 429 ||
        rawStatus === 529 ||
        (rawStatus >= 500 && rawStatus < 600)
      )
    }
  }
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return true
    }
    // Non-retryable explicit 4xx client/auth status in error message without a 5xx/429/timeout marker
    if (
      /\b(?:HTTP\s+)?(?:400|401|403|404|422)\b/i.test(err.message) &&
      !/\b(?:408|429|500|502|503|504|529|timeout|timed\s*out|network|overloaded|unavailable)\b/i.test(
        err.message,
      )
    ) {
      return false
    }
    return true
  }
  return true
}

/**
 * Logical model router with per-feature `healthKey` circuit breaker, same-request multi-fallback
 * (`primary -> fallbacks[0] -> ... -> fallbacks[n]`), & mandatory UsageCostRecord capture:
 * - 2 consecutive infra failures -> switches to fallback target (`degraded`)
 * - 4 consecutive infra failures -> opens circuit (`open`) and rejects fast until cooldown
 * - Schema & guardrail failures NEVER trip the infra circuit breaker
 * - Every attempt emits a validated `UsageCostRecord`
 */
export class AiRouter {
  private readonly health = new Map<string, HealthKeyInternalState>()
  private readonly fallbackThreshold: number
  private readonly openThreshold: number
  private readonly cooldownMs: number
  private readonly now: () => number

  constructor(private readonly options: AiRouterOptions) {
    this.fallbackThreshold = options.fallbackThreshold ?? 2
    this.openThreshold = options.openThreshold ?? 4
    this.cooldownMs = options.cooldownMs ?? 60_000
    this.now = options.now ?? (() => Date.now())
  }

  getRoute(model: string): LogicalModelRoute | undefined {
    return this.options.routes[model]
  }

  getHealthSnapshot(healthKey: string): HealthKeySnapshot {
    const st = this.health.get(healthKey)
    if (!st) {
      return {
        healthKey,
        state: 'closed',
        consecutiveInfraFailures: 0,
        openedAtMs: null,
      }
    }
    const nowMs = this.now()
    if (st.openedAtMs !== null && nowMs - st.openedAtMs >= this.cooldownMs) {
      return {
        healthKey,
        state: 'degraded',
        consecutiveInfraFailures: st.consecutiveInfraFailures,
        openedAtMs: st.openedAtMs,
      }
    }
    const state: CircuitState =
      st.consecutiveInfraFailures >= this.openThreshold
        ? 'open'
        : st.consecutiveInfraFailures >= this.fallbackThreshold
          ? 'degraded'
          : 'closed'

    return {
      healthKey,
      state,
      consecutiveInfraFailures: st.consecutiveInfraFailures,
      openedAtMs: st.openedAtMs,
    }
  }

  private recordInfraFailure(healthKey: string): HealthKeyInternalState {
    const st = this.health.get(healthKey) ?? { consecutiveInfraFailures: 0, openedAtMs: null }
    st.consecutiveInfraFailures += 1
    if (st.consecutiveInfraFailures >= this.openThreshold) {
      st.openedAtMs = this.now()
    }
    this.health.set(healthKey, st)
    return st
  }

  private recordInfraSuccess(healthKey: string): void {
    this.health.set(healthKey, { consecutiveInfraFailures: 0, openedAtMs: null })
  }

  private recordPrimaryDegradationOnFallbackSuccess(healthKey: string): void {
    const prev = this.health.get(healthKey)?.consecutiveInfraFailures ?? 0
    this.health.set(healthKey, {
      consecutiveInfraFailures: Math.min(this.fallbackThreshold, prev + 1),
      openedAtMs: null,
    })
  }

  private resolveCandidateChain(route: LogicalModelRoute, healthKey: string): {
    candidates: ModelTarget[]
    startedDegraded: boolean
  } {
    const snap = this.getHealthSnapshot(healthKey)
    if (snap.state === 'open') {
      throw new AisaasError(
        'CIRCUIT_OPEN',
        `Circuit breaker is OPEN for healthKey "${healthKey}"`,
        { retryable: true, details: { healthKey } },
      )
    }
    const startedDegraded = snap.state === 'degraded' && route.fallbacks.length > 0
    const rawCandidates = startedDegraded
      ? [...route.fallbacks]
      : [route.primary, ...route.fallbacks]
    const seen = new Set<string>()
    const candidates: ModelTarget[] = []
    for (const candidate of rawCandidates) {
      const key = `${candidate.provider}::${candidate.model}`
      if (!seen.has(key)) {
        seen.add(key)
        candidates.push(candidate)
      }
    }
    return { candidates, startedDegraded }
  }

  async generateObject<TSchema extends z.ZodTypeAny>(
    params: GenerateObjectParams<TSchema>,
  ): Promise<GenerateObjectOutcome<z.infer<TSchema>>> {
    if (!this.options.invoke) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'AiRouter.generateObject requires an "invoke" provider function in AiRouterOptions',
      )
    }
    const invokeProvider = this.options.invoke
    const route = this.options.routes[params.model]
    if (!route) {
      throw new AisaasError('NOT_FOUND', `Logical model route "${params.model}" is not registered`)
    }

    const { candidates, startedDegraded } = this.resolveCandidateChain(route, params.healthKey)
    const qaFields = {
      ...(params.isQa !== undefined ? { is_qa: params.isQa } : {}),
      ...(params.trafficClass !== undefined ? { traffic_class: params.trafficClass } : {}),
    }

    let attemptIndex = 0
    const invokeWithFallbackChain = async (feedback?: string[]): Promise<{
      parsed: z.infer<TSchema>
      guardrailPassed: boolean
      violations: string[]
      target: ModelTarget
      usedFallback: boolean
    }> => {
      let lastInfraErr: unknown
      for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        const target = candidates[cIdx]!
        const usedFallback = startedDegraded || cIdx > 0
        attemptIndex += 1
        const attemptId = `${params.operationId}:att-${attemptIndex}`
        const startedAt = this.now()

        let result: ProviderInvokeResult
        try {
          result = await invokeProvider({
            target,
            prompt: params.input,
            attemptId,
            feedback,
          })
        } catch (err) {
          lastInfraErr = err
          const latencyMs = Math.max(0, Math.round(this.now() - startedAt))
          const record = UsageCostRecordSchema.parse({
            project_id: this.options.projectId,
            env: this.options.env,
            operation_id: params.operationId,
            attempt_id: attemptId,
            actor_key: params.actorKey,
            feature: params.feature,
            provider: target.provider,
            model: target.model,
            tokens_in: 0,
            tokens_out: 0,
            cost_usd: 0,
            latency_ms: latencyMs,
            schema_ok: false,
            guardrail_passed: false,
            occurred_at: new Date(this.now()).toISOString(),
            ...qaFields,
          })
          await this.options.onUsageCost(record)

          if (cIdx + 1 < candidates.length && isRetryableModelInfraError(err)) {
            continue
          }
          this.recordInfraFailure(params.healthKey)
          throw err
        }

        // Provider call succeeded -> infra is healthy! Do NOT trip circuit breaker on schema/guardrail issues
        if (target === route.primary || startedDegraded) {
          this.recordInfraSuccess(params.healthKey)
        } else {
          this.recordPrimaryDegradationOnFallbackSuccess(params.healthKey)
        }

        const latencyMs = result.latencyMs ?? Math.max(0, Math.round(this.now() - startedAt))
        const parsed = params.schema.safeParse(result.rawOutput)
        if (!parsed.success) {
          const record = UsageCostRecordSchema.parse({
            project_id: this.options.projectId,
            env: this.options.env,
            operation_id: params.operationId,
            attempt_id: attemptId,
            actor_key: params.actorKey,
            feature: params.feature,
            provider: target.provider,
            model: target.model,
            tokens_in: result.tokensIn,
            tokens_out: result.tokensOut,
            cost_usd: result.costUsd,
            latency_ms: latencyMs,
            schema_ok: false,
            guardrail_passed: false,
            occurred_at: new Date(this.now()).toISOString(),
            ...qaFields,
          })
          await this.options.onUsageCost(record)
          throw new AisaasError(
            'VALIDATION_ERROR',
            `Model output schema validation failed: ${parsed.error.message}`,
            { details: { issues: parsed.error.issues, healthKey: params.healthKey } },
          )
        }

        const guardrailRes = params.guardrail
          ? params.guardrail(parsed.data)
          : { passed: true, violations: [] }

        const record = UsageCostRecordSchema.parse({
          project_id: this.options.projectId,
          env: this.options.env,
          operation_id: params.operationId,
          attempt_id: attemptId,
          actor_key: params.actorKey,
          feature: params.feature,
          provider: target.provider,
          model: target.model,
          tokens_in: result.tokensIn,
          tokens_out: result.tokensOut,
          cost_usd: result.costUsd,
          latency_ms: latencyMs,
          schema_ok: true,
          guardrail_passed: guardrailRes.passed,
          occurred_at: new Date(this.now()).toISOString(),
          ...qaFields,
        })
        await this.options.onUsageCost(record)

        return {
          parsed: parsed.data,
          guardrailPassed: guardrailRes.passed,
          violations: guardrailRes.violations ?? [],
          target,
          usedFallback,
        }
      }

      this.recordInfraFailure(params.healthKey)
      throw lastInfraErr ?? new AisaasError('INTERNAL_ERROR', 'No candidate model target succeeded')
    }

    const first = await invokeWithFallbackChain()
    if (first.guardrailPassed || !params.enableReflexionRetry) {
      return {
        output: first.parsed,
        target: first.target,
        attempts: attemptIndex,
        usedFallback: first.usedFallback,
        guardrailPassed: first.guardrailPassed,
        reflexionRetried: false,
      }
    }

    // 1-shot guardrail reflexion retry: feed violations back once and log DPO negative pair
    const second = await invokeWithFallbackChain(first.violations)
    if (params.onDpoNegativePair) {
      await params.onDpoNegativePair({
        healthKey: params.healthKey,
        operationId: params.operationId,
        rejectedOutput: first.parsed,
        violations: first.violations,
        ...(second.guardrailPassed ? { chosenOutput: second.parsed } : {}),
      })
    }

    return {
      output: second.parsed,
      target: second.target,
      attempts: attemptIndex,
      usedFallback: first.usedFallback || second.usedFallback,
      guardrailPassed: second.guardrailPassed,
      reflexionRetried: true,
    }
  }

  private resolveChatCandidates(params: { model: string; healthKey: string }): {
    route: LogicalModelRoute
    candidates: ModelTarget[]
    startedDegraded: boolean
    transport: ChatGatewayTransport
  } {
    const transport = this.options.chatTransport
    if (!transport || (!transport.invokeTurn && !transport.streamTurn)) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'AiRouter chat turns require a "chatTransport" with invokeTurn or streamTurn in AiRouterOptions',
      )
    }

    const route = this.options.routes[params.model]
    if (!route) {
      throw new AisaasError('NOT_FOUND', `Logical model route "${params.model}" is not registered`)
    }

    const { candidates, startedDegraded } = this.resolveCandidateChain(route, params.healthKey)
    return { route, candidates, startedDegraded, transport }
  }

  private async emitChatUsageCost(params: {
    operationId: string
    attemptId: string
    actorKey: string
    feature: string
    target: ModelTarget
    tokensIn: number
    tokensOut: number
    costUsd: number
    latencyMs: number
    ok: boolean
    isQa?: boolean
    trafficClass?: UsageTrafficClass
    perRequestOnUsageCost?: (record: UsageCostRecord) => Promise<void> | void
  }): Promise<void> {
    const record = UsageCostRecordSchema.parse({
      project_id: this.options.projectId,
      env: this.options.env,
      operation_id: params.operationId,
      attempt_id: params.attemptId,
      actor_key: params.actorKey,
      feature: params.feature,
      provider: params.target.provider,
      model: params.target.model,
      tokens_in: Math.max(0, Math.round(params.tokensIn)),
      tokens_out: Math.max(0, Math.round(params.tokensOut)),
      cost_usd: Math.max(0, params.costUsd),
      latency_ms: Math.max(0, Math.round(params.latencyMs)),
      schema_ok: params.ok,
      guardrail_passed: params.ok,
      occurred_at: new Date(this.now()).toISOString(),
      ...(params.isQa !== undefined ? { is_qa: params.isQa } : {}),
      ...(params.trafficClass !== undefined ? { traffic_class: params.trafficClass } : {}),
    })
    await this.options.onUsageCost(record)
    if (params.perRequestOnUsageCost) {
      await params.perRequestOnUsageCost(record)
    }
  }

  async runChatTurn(params: ChatTurnParams): Promise<ChatTurnOutcome> {
    const { route, candidates, startedDegraded, transport } = this.resolveChatCandidates(params)
    let lastErr: unknown

    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const target = candidates[cIdx]!
      const usedFallback = startedDegraded || cIdx > 0
      const attemptId = `${params.operationId}:att-${cIdx + 1}`
      const startedAt = this.now()

      const req: ChatGatewayTurnRequest = {
        target,
        attemptId,
        messages: params.messages,
        ...(params.tools !== undefined ? { tools: params.tools } : {}),
        ...(params.toolChoice !== undefined ? { toolChoice: params.toolChoice } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(params.env !== undefined ? { env: params.env } : {}),
        ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}),
        ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
      }

      let output: ChatGatewayTurnOutput
      try {
        if (transport.invokeTurn) {
          output = await transport.invokeTurn(req)
        } else {
          let completed: ChatGatewayTurnOutput | undefined
          let accText = ''
          for await (const ev of transport.streamTurn!(req)) {
            if (ev.type === 'text_delta') {
              accText += ev.text
            } else if (ev.type === 'complete') {
              completed = ev.output
            }
          }
          output = completed ?? {
            content: accText,
            toolCalls: [],
            tokensIn: 0,
            tokensOut: 0,
            costUsd: 0,
          }
        }
      } catch (err) {
        lastErr = err
        const latencyMs = Math.max(0, Math.round(this.now() - startedAt))
        await this.emitChatUsageCost({
          operationId: params.operationId,
          attemptId,
          actorKey: params.actorKey,
          feature: params.feature,
          target,
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0,
          latencyMs,
          ok: false,
          isQa: params.isQa,
          trafficClass: params.trafficClass,
          perRequestOnUsageCost: params.onUsageCost,
        })

        if (cIdx + 1 < candidates.length && isRetryableModelInfraError(err, params.signal)) {
          continue
        }
        this.recordInfraFailure(params.healthKey)
        throw err
      }

      if (target === route.primary || startedDegraded) {
        this.recordInfraSuccess(params.healthKey)
      } else {
        this.recordPrimaryDegradationOnFallbackSuccess(params.healthKey)
      }

      const latencyMs = output.latencyMs ?? Math.max(0, Math.round(this.now() - startedAt))
      const tokensIn = Math.max(0, Math.round(output.tokensIn))
      const tokensOut = Math.max(0, Math.round(output.tokensOut))
      const costUsd = Math.max(0, output.costUsd)

      await this.emitChatUsageCost({
        operationId: params.operationId,
        attemptId,
        actorKey: params.actorKey,
        feature: params.feature,
        target,
        tokensIn,
        tokensOut,
        costUsd,
        latencyMs,
        ok: true,
        isQa: params.isQa,
        trafficClass: params.trafficClass,
        perRequestOnUsageCost: params.onUsageCost,
      })

      const toolCalls = output.toolCalls ?? []
      const message: AgentMessage = {
        id: output.messageId || `msg_${crypto.randomUUID().replace(/-/g, '')}`,
        role: 'assistant',
        content: output.content ?? '',
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        tokensEstimate: tokensOut > 0 ? tokensOut : undefined,
        createdAt: new Date(this.now()).toISOString(),
      }

      const usage: ModelTurnUsage = {
        tokensIn,
        tokensOut,
        totalTokens: tokensIn + tokensOut,
        costUsd,
        latencyMs,
        ...(output.costEstimated !== undefined ? { costEstimated: output.costEstimated } : {}),
        ...(output.pricingSource !== undefined ? { pricingSource: output.pricingSource } : {}),
      }

      return {
        message,
        toolCalls,
        usage,
        target,
        usedFallback,
        ...(output.finishReason !== undefined ? { finishReason: output.finishReason } : {}),
        ...(output.costEstimated !== undefined ? { costEstimated: output.costEstimated } : {}),
        ...(output.pricingSource !== undefined ? { pricingSource: output.pricingSource } : {}),
      }
    }

    this.recordInfraFailure(params.healthKey)
    throw lastErr ?? new AisaasError('INTERNAL_ERROR', 'All chat model targets failed')
  }

  async *streamChatTurn(
    params: ChatTurnParams,
  ): AsyncGenerator<ModelStreamChunk, ChatTurnOutcome, void> {
    const { route, candidates, startedDegraded, transport } = this.resolveChatCandidates(params)
    let lastErr: unknown

    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const target = candidates[cIdx]!
      const usedFallback = startedDegraded || cIdx > 0
      const attemptId = `${params.operationId}:att-${cIdx + 1}`
      const startedAt = this.now()

      const req: ChatGatewayTurnRequest = {
        target,
        attemptId,
        messages: params.messages,
        ...(params.tools !== undefined ? { tools: params.tools } : {}),
        ...(params.toolChoice !== undefined ? { toolChoice: params.toolChoice } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(params.env !== undefined ? { env: params.env } : {}),
        ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}),
        ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
      }

      let output: ChatGatewayTurnOutput | undefined
      let accText = ''
      let streamedVisibleDelta = false

      try {
        if (transport.streamTurn) {
          for await (const ev of transport.streamTurn(req)) {
            if (ev.type === 'text_delta') {
              if (ev.text.length > 0) {
                streamedVisibleDelta = true
              }
              accText += ev.text
              yield { type: 'text_delta', text: ev.text }
            } else if (ev.type === 'tool_call_delta') {
              streamedVisibleDelta = true
              yield {
                type: 'tool_call_delta',
                index: ev.index,
                ...(ev.toolCallId !== undefined ? { toolCallId: ev.toolCallId } : {}),
                ...(ev.name !== undefined ? { name: ev.name } : {}),
                argumentsDelta: ev.argumentsDelta,
              }
            } else if (ev.type === 'complete') {
              output = ev.output
            }
          }
        } else {
          const direct = await transport.invokeTurn!(req)
          output = direct
          if (direct.content) {
            streamedVisibleDelta = true
            yield { type: 'text_delta', text: direct.content }
          }
          for (let idx = 0; idx < direct.toolCalls.length; idx++) {
            streamedVisibleDelta = true
            const tc = direct.toolCalls[idx]
            yield {
              type: 'tool_call_delta',
              index: idx,
              toolCallId: tc.id,
              name: tc.name,
              argumentsDelta: tc.rawArguments ?? JSON.stringify(tc.arguments),
            }
          }
        }
      } catch (err) {
        lastErr = err
        const latencyMs = Math.max(0, Math.round(this.now() - startedAt))
        await this.emitChatUsageCost({
          operationId: params.operationId,
          attemptId,
          actorKey: params.actorKey,
          feature: params.feature,
          target,
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0,
          latencyMs,
          ok: false,
          isQa: params.isQa,
          trafficClass: params.trafficClass,
          perRequestOnUsageCost: params.onUsageCost,
        })

        // Same-request multi-fallback ONLY before streaming any visible content/tool delta!
        if (
          !streamedVisibleDelta &&
          cIdx + 1 < candidates.length &&
          isRetryableModelInfraError(err, params.signal)
        ) {
          continue
        }
        this.recordInfraFailure(params.healthKey)
        throw err
      }

      const finalOutput: ChatGatewayTurnOutput = output ?? {
        content: accText,
        toolCalls: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
      }

      if (target === route.primary || startedDegraded) {
        this.recordInfraSuccess(params.healthKey)
      } else {
        this.recordPrimaryDegradationOnFallbackSuccess(params.healthKey)
      }

      const latencyMs = finalOutput.latencyMs ?? Math.max(0, Math.round(this.now() - startedAt))
      const tokensIn = Math.max(0, Math.round(finalOutput.tokensIn))
      const tokensOut = Math.max(0, Math.round(finalOutput.tokensOut))
      const costUsd = Math.max(0, finalOutput.costUsd)

      await this.emitChatUsageCost({
        operationId: params.operationId,
        attemptId,
        actorKey: params.actorKey,
        feature: params.feature,
        target,
        tokensIn,
        tokensOut,
        costUsd,
        latencyMs,
        ok: true,
        isQa: params.isQa,
        trafficClass: params.trafficClass,
        perRequestOnUsageCost: params.onUsageCost,
      })

      const toolCalls = finalOutput.toolCalls ?? []
      const message: AgentMessage = {
        id: finalOutput.messageId || `msg_${crypto.randomUUID().replace(/-/g, '')}`,
        role: 'assistant',
        content: finalOutput.content ?? '',
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        tokensEstimate: tokensOut > 0 ? tokensOut : undefined,
        createdAt: new Date(this.now()).toISOString(),
      }

      const usage: ModelTurnUsage = {
        tokensIn,
        tokensOut,
        totalTokens: tokensIn + tokensOut,
        costUsd,
        latencyMs,
        ...(finalOutput.costEstimated !== undefined ? { costEstimated: finalOutput.costEstimated } : {}),
        ...(finalOutput.pricingSource !== undefined ? { pricingSource: finalOutput.pricingSource } : {}),
      }

      yield {
        type: 'turn_complete',
        message,
        toolCalls,
        usage,
        target,
        usedFallback,
      }

      return {
        message,
        toolCalls,
        usage,
        target,
        usedFallback,
        ...(finalOutput.finishReason !== undefined ? { finishReason: finalOutput.finishReason } : {}),
        ...(finalOutput.costEstimated !== undefined ? { costEstimated: finalOutput.costEstimated } : {}),
        ...(finalOutput.pricingSource !== undefined ? { pricingSource: finalOutput.pricingSource } : {}),
      }
    }

    this.recordInfraFailure(params.healthKey)
    throw lastErr ?? new AisaasError('INTERNAL_ERROR', 'All streaming chat model targets failed')
  }
}

export type CloudflareAiGatewayProvider =
  | 'openai'
  | 'anthropic'
  | 'google-ai-studio'
  | 'workers-ai'
  | 'openrouter'
  | 'compat'
  | (string & {})

export interface CloudflareAiGatewayUrlOptions {
  accountId: string
  gatewayId: string
  provider: CloudflareAiGatewayProvider
  endpointPath?: string
}

/**
 * Builds a Cloudflare AI Gateway v1 endpoint URL:
 * `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/${provider}${path}`
 */
export function buildCloudflareAiGatewayUrl(opts: CloudflareAiGatewayUrlOptions): string {
  const accountId = opts.accountId.trim().replace(/^\/+|\/+$/g, '')
  const gatewayId = opts.gatewayId.trim().replace(/^\/+|\/+$/g, '')
  const provider = opts.provider.trim().replace(/^\/+|\/+$/g, '')

  if (!accountId) {
    throw new AisaasError('VALIDATION_ERROR', 'Cloudflare AI Gateway accountId is required')
  }
  if (!gatewayId) {
    throw new AisaasError('VALIDATION_ERROR', 'Cloudflare AI Gateway gatewayId is required')
  }
  if (!provider) {
    throw new AisaasError('VALIDATION_ERROR', 'Cloudflare AI Gateway provider is required')
  }

  const base = `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayId)}/${provider}`
  if (!opts.endpointPath || opts.endpointPath.trim().length === 0) {
    return base
  }
  const cleanPath = opts.endpointPath.trim().replace(/^\/+/, '')
  return cleanPath.length > 0 ? `${base}/${cleanPath}` : base
}

export interface ModelTokenPricing {
  inputPer1M: number
  outputPer1M: number
}

export const DEFAULT_FALLBACK_MODEL_PRICING: Readonly<ModelTokenPricing> = {
  inputPer1M: 0.5,
  outputPer1M: 2.0,
}

const GATEWAY_MODEL_PREFIXES = [
  'openrouter/',
  'google-ai-studio/',
  'openai/',
  'anthropic/',
  'google/',
  'deepseek/',
  'minimax/',
  'z-ai/',
  'zai/',
] as const

export const BUILTIN_MODEL_PRICING: Readonly<Record<string, ModelTokenPricing>> = {
  'glm-5-turbo': { inputPer1M: 0.5, outputPer1M: 2.0 },
  'glm-4.7': { inputPer1M: 0.6, outputPer1M: 2.2 },
  'glm-5.3-flash': { inputPer1M: 0.1, outputPer1M: 0.4 },
  'minimax-m1': { inputPer1M: 0.4, outputPer1M: 2.2 },
  'gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6 },
  'gpt-4o': { inputPer1M: 2.5, outputPer1M: 10.0 },
  'gpt-4.1-mini': { inputPer1M: 0.4, outputPer1M: 1.6 },
  'claude-3-5-haiku': { inputPer1M: 0.8, outputPer1M: 4.0 },
  'claude-3.5-haiku': { inputPer1M: 0.8, outputPer1M: 4.0 },
  'claude-3-7-sonnet': { inputPer1M: 3.0, outputPer1M: 15.0 },
  'claude-3.7-sonnet': { inputPer1M: 3.0, outputPer1M: 15.0 },
  'gemini-2.5-flash': { inputPer1M: 0.3, outputPer1M: 2.5 },
  'gemini-2.5-pro': { inputPer1M: 1.25, outputPer1M: 10.0 },
  'deepseek-chat': { inputPer1M: 0.27, outputPer1M: 1.1 },
  'deepseek-reasoner': { inputPer1M: 0.55, outputPer1M: 2.19 },
}

const BUILTIN_PRICING_KEYS_BY_LENGTH = Object.keys(BUILTIN_MODEL_PRICING).sort(
  (a, b) => b.length - a.length,
)

export function stripGatewayModelPrefix(model: string): string {
  let normalized = model.trim().toLowerCase()
  let changed = true
  while (changed) {
    changed = false
    for (const prefix of GATEWAY_MODEL_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        normalized = normalized.slice(prefix.length)
        changed = true
        break
      }
    }
  }
  return normalized
}

export const DEFAULT_GATEWAY_TURN_TIMEOUT_MS = 45_000

export interface OpenAiCompatibleGatewayTransportOptions {
  baseUrl: string | ((target: ModelTarget) => string)
  apiKey?: string | ((target: ModelTarget) => string)
  headers?: Record<string, string>
  fetchImpl?: typeof fetch
  pricing?: Record<string, ModelTokenPricing>
  fallbackPricing?: ModelTokenPricing | null
  resolveModel?: (target: ModelTarget) => string
  /** Safe per-step HTTP/stream timeout in ms (default: 45000; set <= 0 to disable). */
  defaultTimeoutMs?: number
}

export interface GatewayCostCalculation {
  costUsd: number
  costEstimated: boolean
  pricingSource: PricingSource
}

export class GatewayHttpError extends Error {
  readonly status: number
  readonly responseBody: string

  constructor(status: number, message: string, responseBody = '') {
    super(message)
    this.name = 'GatewayHttpError'
    this.status = status
    this.responseBody = responseBody
  }
}

function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new AisaasError('VALIDATION_ERROR', 'Gateway transport baseUrl is required')
  }
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed
  }
  return `${trimmed}/chat/completions`
}

function calculateTokenCostUsd(
  entry: ModelTokenPricing,
  tokensIn: number,
  tokensOut: number,
): number {
  const raw = (tokensIn * entry.inputPer1M + tokensOut * entry.outputPer1M) / 1_000_000
  return Math.max(0, Number(raw.toFixed(8)))
}

function lookupConfiguredPricing(
  pricing: Record<string, ModelTokenPricing> | undefined,
  target: ModelTarget,
  resolvedModel: string,
): ModelTokenPricing | undefined {
  if (!pricing) return undefined
  const strippedResolved = stripGatewayModelPrefix(resolvedModel)
  const strippedTarget = stripGatewayModelPrefix(target.model)
  return (
    pricing[resolvedModel] ??
    pricing[target.model] ??
    pricing[`${target.provider}/${target.model}`] ??
    pricing[strippedResolved] ??
    pricing[strippedTarget] ??
    pricing['*']
  )
}

function lookupBuiltinPricing(model: string): ModelTokenPricing | undefined {
  const stripped = stripGatewayModelPrefix(model)
  if (!stripped) return undefined
  if (BUILTIN_MODEL_PRICING[stripped]) {
    return BUILTIN_MODEL_PRICING[stripped]
  }
  const withoutTag = stripped.split(':')[0] ?? stripped
  if (withoutTag && BUILTIN_MODEL_PRICING[withoutTag]) {
    return BUILTIN_MODEL_PRICING[withoutTag]
  }
  for (const key of BUILTIN_PRICING_KEYS_BY_LENGTH) {
    if (withoutTag.startsWith(`${key}-`) || withoutTag.startsWith(`${key}@`)) {
      return BUILTIN_MODEL_PRICING[key]
    }
  }
  return undefined
}

function isValidModelTokenPricing(value: unknown): value is ModelTokenPricing {
  if (!value || typeof value !== 'object') return false
  const p = value as { inputPer1M?: unknown; outputPer1M?: unknown }
  return (
    typeof p.inputPer1M === 'number' &&
    Number.isFinite(p.inputPer1M) &&
    p.inputPer1M >= 0 &&
    typeof p.outputPer1M === 'number' &&
    Number.isFinite(p.outputPer1M) &&
    p.outputPer1M >= 0
  )
}

export function computeGatewayCostUsd(
  pricing: Record<string, ModelTokenPricing> | undefined,
  target: ModelTarget,
  resolvedModel: string,
  tokensIn: number,
  tokensOut: number,
  upstreamCost?: unknown,
  fallbackPricing?: ModelTokenPricing | null,
): GatewayCostCalculation {
  const totalTokens = tokensIn + tokensOut

  const targetPricing = isValidModelTokenPricing(target.pricing) ? target.pricing : undefined
  const configured = targetPricing ?? lookupConfiguredPricing(pricing, target, resolvedModel)
  if (configured) {
    return {
      costUsd: calculateTokenCostUsd(configured, tokensIn, tokensOut),
      costEstimated: false,
      pricingSource: 'configured',
    }
  }

  if (
    typeof upstreamCost === 'number' &&
    Number.isFinite(upstreamCost) &&
    (upstreamCost > 0 || (upstreamCost === 0 && totalTokens === 0))
  ) {
    return {
      costUsd: Math.max(0, Number(upstreamCost.toFixed(8))),
      costEstimated: false,
      pricingSource: 'gateway',
    }
  }

  const builtin = lookupBuiltinPricing(resolvedModel) ?? lookupBuiltinPricing(target.model)
  if (builtin) {
    return {
      costUsd: calculateTokenCostUsd(builtin, tokensIn, tokensOut),
      costEstimated: false,
      pricingSource: 'builtin',
    }
  }

  const effectiveFallback =
    fallbackPricing === undefined ? DEFAULT_FALLBACK_MODEL_PRICING : fallbackPricing
  if (totalTokens > 0 && effectiveFallback !== null) {
    return {
      costUsd: calculateTokenCostUsd(effectiveFallback, tokensIn, tokensOut),
      costEstimated: true,
      pricingSource: 'fallback',
    }
  }

  return {
    costUsd: 0,
    costEstimated: false,
    pricingSource: 'unpriced',
  }
}

function parseToolCallArguments(rawArguments: string): {
  arguments: Record<string, unknown>
  parseError?: string
} {
  const trimmed = rawArguments.trim()
  if (trimmed.length === 0) {
    return { arguments: {} }
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { arguments: parsed as Record<string, unknown> }
    }
    return { arguments: { value: parsed } }
  } catch (err) {
    return {
      arguments: {},
      parseError: err instanceof Error ? err.message : 'Malformed tool call JSON arguments',
    }
  }
}

function serializeOpenAiMessages(messages: AgentMessage[]): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: msg.content.length > 0 ? msg.content : null,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments:
                tc.rawArguments !== undefined ? tc.rawArguments : JSON.stringify(tc.arguments ?? {}),
            },
          })),
        }
      }
      return {
        role: 'assistant',
        content: msg.content,
      }
    }

    if (msg.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: msg.toolCallId ?? '',
        content: msg.content,
        ...(msg.name ? { name: msg.name } : {}),
      }
    }

    return {
      role: msg.role,
      content: msg.content,
      ...(msg.name ? { name: msg.name } : {}),
    }
  })
}

function serializeOpenAiToolChoice(toolChoice: AgentToolChoice | undefined): unknown {
  if (toolChoice === undefined) return undefined
  if (typeof toolChoice === 'string') return toolChoice
  return {
    type: 'function',
    function: { name: toolChoice.name },
  }
}

interface OpenAiNonStreamingResponse {
  id?: string
  error?: { message?: string; code?: string | number; type?: string }
  choices?: Array<{
    finish_reason?: string | null
    message?: {
      role?: string
      content?: string | null
      tool_calls?: Array<{
        id?: string
        type?: string
        function?: {
          name?: string
          arguments?: string
        }
      }>
    }
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    cost?: number
  }
}

interface OpenAiSseChunkPayload {
  id?: string
  error?: { message?: string; code?: string | number; type?: string }
  choices?: Array<{
    index?: number
    finish_reason?: string | null
    delta?: {
      role?: string
      content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        type?: string
        function?: {
          name?: string
          arguments?: string
        }
      }>
    }
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    cost?: number
  }
}

function parseNonStreamingCompletionPayload(
  payload: OpenAiNonStreamingResponse,
  opts: {
    pricing?: Record<string, ModelTokenPricing>
    fallbackPricing?: ModelTokenPricing | null
    target: ModelTarget
    resolvedModel: string
  },
): ChatGatewayTurnOutput {
  if (payload.error) {
    throw new Error(payload.error.message || 'Upstream model gateway returned an error payload')
  }
  const choice = payload.choices?.[0]
  const content = typeof choice?.message?.content === 'string' ? choice.message.content : ''
  const rawToolCalls = choice?.message?.tool_calls ?? []

  const toolCalls: AgentToolCall[] = rawToolCalls.map((tc, idx) => {
    const rawArguments = tc.function?.arguments ?? ''
    const parsed = parseToolCallArguments(rawArguments)
    return {
      id: tc.id || `call_${idx}_${crypto.randomUUID().slice(0, 8)}`,
      name: tc.function?.name ?? '',
      arguments: parsed.arguments,
      rawArguments,
      ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
    }
  })

  const tokensIn = Math.max(0, Math.round(payload.usage?.prompt_tokens ?? 0))
  const tokensOut = Math.max(0, Math.round(payload.usage?.completion_tokens ?? 0))
  const cost = computeGatewayCostUsd(
    opts.pricing,
    opts.target,
    opts.resolvedModel,
    tokensIn,
    tokensOut,
    payload.usage?.cost,
    opts.fallbackPricing,
  )

  return {
    content,
    toolCalls,
    tokensIn,
    tokensOut,
    costUsd: cost.costUsd,
    costEstimated: cost.costEstimated,
    pricingSource: cost.pricingSource,
    finishReason: choice?.finish_reason ?? null,
    ...(payload.id ? { messageId: payload.id } : {}),
  }
}

/**
 * Parses an OpenAI-compatible `text/event-stream` ReadableStream into typed `ChatGatewayStreamEvent`s,
 * handling arbitrary byte-chunk splits, keep-alive comments, `tool_calls` delta accumulation across
 * parallel tool calls, and `stream_options.include_usage` final usage chunks.
 */
export async function* parseOpenAiCompatibleSseStream(
  stream: ReadableStream<Uint8Array>,
  opts: {
    pricing?: Record<string, ModelTokenPricing>
    fallbackPricing?: ModelTokenPricing | null
    target: ModelTarget
    resolvedModel: string
  },
): AsyncGenerator<ChatGatewayStreamEvent, void, void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8')

  let buffer = ''
  let dataLines: string[] = []
  let doneReached = false

  let messageId: string | undefined
  let fullContent = ''
  let finishReason: string | null = null
  let tokensIn = 0
  let tokensOut = 0
  let upstreamCost: number | undefined

  const toolCallAcc = new Map<
    number,
    {
      index: number
      id: string
      name: string
      rawArguments: string
    }
  >()

  function* processPayload(rawData: string): Generator<ChatGatewayStreamEvent, boolean, void> {
    const trimmed = rawData.trim()
    if (!trimmed) return false
    if (trimmed === '[DONE]') return true

    let chunk: OpenAiSseChunkPayload
    try {
      chunk = JSON.parse(trimmed) as OpenAiSseChunkPayload
    } catch (err) {
      throw new Error(
        `Failed to parse gateway SSE JSON chunk: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (chunk.error) {
      throw new Error(chunk.error.message || 'Gateway SSE stream returned an error object')
    }

    if (chunk.id && !messageId) {
      messageId = chunk.id
    }

    if (chunk.usage) {
      if (typeof chunk.usage.prompt_tokens === 'number') {
        tokensIn = chunk.usage.prompt_tokens
      }
      if (typeof chunk.usage.completion_tokens === 'number') {
        tokensOut = chunk.usage.completion_tokens
      }
      if (typeof chunk.usage.cost === 'number') {
        upstreamCost = chunk.usage.cost
      }
    }

    const choice = chunk.choices?.[0]
    if (choice) {
      if (choice.finish_reason) {
        finishReason = choice.finish_reason
      }
      const delta = choice.delta
      if (delta) {
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          fullContent += delta.content
          yield { type: 'text_delta', text: delta.content }
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            const index = tcDelta.index ?? 0
            let acc = toolCallAcc.get(index)
            if (!acc) {
              acc = { index, id: '', name: '', rawArguments: '' }
              toolCallAcc.set(index, acc)
            }
            if (tcDelta.id) {
              acc.id = tcDelta.id
            }
            if (tcDelta.function?.name) {
              acc.name += tcDelta.function.name
            }
            const argsDelta = tcDelta.function?.arguments ?? ''
            if (argsDelta.length > 0) {
              acc.rawArguments += argsDelta
            }
            yield {
              type: 'tool_call_delta',
              index,
              ...(acc.id ? { toolCallId: acc.id } : {}),
              ...(acc.name ? { name: acc.name } : {}),
              argumentsDelta: argsDelta,
            }
          }
        }
      }
    }

    return false
  }

  try {
    while (!doneReached) {
      const { value, done } = await reader.read()
      if (done) {
        buffer += decoder.decode()
        break
      }
      buffer += decoder.decode(value, { stream: true })

      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine

        if (line === '') {
          if (dataLines.length > 0) {
            const payload = dataLines.join('\n')
            dataLines = []
            const gen = processPayload(payload)
            while (true) {
              const step = gen.next()
              if (step.done) {
                if (step.value) {
                  doneReached = true
                }
                break
              }
              yield step.value
            }
            if (doneReached) break
          }
        } else if (line.startsWith('data:')) {
          const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          dataLines.push(content)
        }
        // Ignore comment lines (`:...`) and `event:` / `id:` / `retry:` headers

        newlineIdx = buffer.indexOf('\n')
      }
    }

    if (!doneReached) {
      if (buffer.length > 0) {
        const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer
        if (line.startsWith('data:')) {
          const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          dataLines.push(content)
        }
      }
      if (dataLines.length > 0) {
        const payload = dataLines.join('\n')
        dataLines = []
        const gen = processPayload(payload)
        while (true) {
          const step = gen.next()
          if (step.done) break
          yield step.value
        }
      }
    }
  } finally {
    reader.releaseLock()
  }

  const sortedEntries = [...toolCallAcc.values()].sort((a, b) => a.index - b.index)
  const toolCalls: AgentToolCall[] = sortedEntries.map((entry) => {
    const parsed = parseToolCallArguments(entry.rawArguments)
    return {
      id: entry.id || `call_${entry.index}_${crypto.randomUUID().slice(0, 8)}`,
      name: entry.name,
      arguments: parsed.arguments,
      rawArguments: entry.rawArguments,
      ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
    }
  })

  const cost = computeGatewayCostUsd(
    opts.pricing,
    opts.target,
    opts.resolvedModel,
    tokensIn,
    tokensOut,
    upstreamCost,
    opts.fallbackPricing,
  )

  yield {
    type: 'complete',
    output: {
      content: fullContent,
      toolCalls,
      tokensIn,
      tokensOut,
      costUsd: cost.costUsd,
      costEstimated: cost.costEstimated,
      pricingSource: cost.pricingSource,
      finishReason,
      ...(messageId ? { messageId } : {}),
    },
  }
}

/**
 * Out-of-the-box OpenAI Chat Completions transport (non-streaming + SSE `stream: true`)
 * compatible with Cloudflare AI Gateway (`/compat` or `/openai`), OpenRouter, LiteLLM, NewAPI, and OpenAI.
 */
export function createOpenAiCompatibleGatewayTransport(
  opts: OpenAiCompatibleGatewayTransportOptions,
): Required<ChatGatewayTransport> {
  const staticEndpointUrl =
    typeof opts.baseUrl === 'string' && opts.baseUrl.trim().length > 0
      ? resolveChatCompletionsUrl(opts.baseUrl)
      : null
  const fetchFn = resolveFetchImpl(opts.fetchImpl)
  const configuredDefaultTimeoutMs =
    opts.defaultTimeoutMs === undefined
      ? DEFAULT_GATEWAY_TURN_TIMEOUT_MS
      : opts.defaultTimeoutMs

  const createTurnTimeoutSignal = (
    req: ChatGatewayTurnRequest,
  ): { signal: AbortSignal | undefined; cleanup: () => void } => {
    const rawTimeout = req.timeoutMs ?? configuredDefaultTimeoutMs
    if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
      return { signal: req.signal, cleanup: () => undefined }
    }
    const timeoutMs = Math.max(1, Math.floor(rawTimeout))
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`Gateway turn timed out after ${timeoutMs}ms`, 'TimeoutError'))
    }, timeoutMs)
    const onExternalAbort = () => {
      controller.abort(req.signal?.reason)
    }
    if (req.signal) {
      if (req.signal.aborted) {
        clearTimeout(timer)
        controller.abort(req.signal.reason)
        return { signal: controller.signal, cleanup: () => undefined }
      }
      req.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer)
        req.signal?.removeEventListener('abort', onExternalAbort)
      },
    }
  }

  const resolveEndpointUrl = (req: ChatGatewayTurnRequest): string => {
    const target = req.target
    if (target.baseUrl && target.baseUrl.trim().length > 0) {
      return resolveChatCompletionsUrl(target.baseUrl)
    }
    if (req.baseUrl) {
      const perReqUrl = typeof req.baseUrl === 'function' ? req.baseUrl(target) : req.baseUrl
      if (perReqUrl && perReqUrl.trim().length > 0) {
        return resolveChatCompletionsUrl(perReqUrl)
      }
    }
    const envBaseUrl =
      readEnvString(req.env, 'AI_GATEWAY_URL') ?? readEnvString(req.env, 'AI_BASE_URL')
    if (!staticEndpointUrl && typeof opts.baseUrl !== 'function' && envBaseUrl) {
      return resolveChatCompletionsUrl(envBaseUrl)
    }
    if (typeof opts.baseUrl === 'function') {
      return resolveChatCompletionsUrl(opts.baseUrl(target))
    }
    if (staticEndpointUrl) {
      return staticEndpointUrl
    }
    if (envBaseUrl) {
      return resolveChatCompletionsUrl(envBaseUrl)
    }
    throw new AisaasError('VALIDATION_ERROR', 'Gateway transport baseUrl is required')
  }

  const buildRequestInit = (
    req: ChatGatewayTurnRequest,
    stream: boolean,
    signal: AbortSignal | undefined,
  ): { endpointUrl: string; resolvedModel: string; init: RequestInit } => {
    const endpointUrl = resolveEndpointUrl(req)
    const resolvedModel = opts.resolveModel ? opts.resolveModel(req.target) : req.target.model
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(opts.headers ?? {}),
    }

    const perReqKey =
      typeof req.apiKey === 'function'
        ? req.apiKey(req.target)
        : req.apiKey ??
          (req.env ? resolveSecretFromEnv(req.env, req.target.apiKeySecretName) : undefined)
    const resolvedKey =
      perReqKey ?? (typeof opts.apiKey === 'function' ? opts.apiKey(req.target) : opts.apiKey)
    const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
    if (resolvedKey && !hasAuthHeader) {
      headers.authorization = `Bearer ${resolvedKey}`
    }

    const body: Record<string, unknown> = {
      model: resolvedModel,
      messages: serializeOpenAiMessages(req.messages),
      stream,
    }

    if (stream) {
      body.stream_options = { include_usage: true }
    }

    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    }

    const serializedChoice = serializeOpenAiToolChoice(req.toolChoice)
    if (serializedChoice !== undefined) {
      body.tool_choice = serializedChoice
    }

    if (req.temperature !== undefined) {
      body.temperature = req.temperature
    }
    if (req.maxTokens !== undefined) {
      body.max_tokens = req.maxTokens
    }

    return {
      endpointUrl,
      resolvedModel,
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
    }
  }

  return {
    async invokeTurn(req: ChatGatewayTurnRequest): Promise<ChatGatewayTurnOutput> {
      const timed = createTurnTimeoutSignal(req)
      try {
        const { endpointUrl, resolvedModel, init } = buildRequestInit(req, false, timed.signal)
        const startedAt = Date.now()
        const res = await fetchFn(endpointUrl, init)
        if (!res.ok) {
          const errBody = await res.text().catch(() => '')
          throw new GatewayHttpError(
            res.status,
            `Gateway HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 300)}` : ''}`,
            errBody,
          )
        }

        const contentType = res.headers.get('content-type') ?? ''
        if (contentType.includes('text/event-stream') && res.body) {
          let finalOut: ChatGatewayTurnOutput | undefined
          for await (const ev of parseOpenAiCompatibleSseStream(res.body, {
            pricing: opts.pricing,
            fallbackPricing: opts.fallbackPricing,
            target: req.target,
            resolvedModel,
          })) {
            if (ev.type === 'complete') {
              finalOut = ev.output
            }
          }
          if (!finalOut) {
            throw new Error('Gateway SSE stream ended without output')
          }
          return {
            ...finalOut,
            latencyMs: Math.max(0, Date.now() - startedAt),
          }
        }

        const payload = (await res.json()) as OpenAiNonStreamingResponse
        const parsed = parseNonStreamingCompletionPayload(payload, {
          pricing: opts.pricing,
          fallbackPricing: opts.fallbackPricing,
          target: req.target,
          resolvedModel,
        })
        return {
          ...parsed,
          latencyMs: Math.max(0, Date.now() - startedAt),
        }
      } finally {
        timed.cleanup()
      }
    },

    async *streamTurn(req: ChatGatewayTurnRequest): AsyncGenerator<ChatGatewayStreamEvent> {
      const timed = createTurnTimeoutSignal(req)
      try {
        const { endpointUrl, resolvedModel, init } = buildRequestInit(req, true, timed.signal)
        const startedAt = Date.now()
        const res = await fetchFn(endpointUrl, init)
        if (!res.ok) {
          const errBody = await res.text().catch(() => '')
          throw new GatewayHttpError(
            res.status,
            `Gateway HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 300)}` : ''}`,
            errBody,
          )
        }

        const contentType = res.headers.get('content-type') ?? ''
        if (!contentType.includes('text/event-stream') || !res.body) {
          const payload = (await res.json()) as OpenAiNonStreamingResponse
          const parsed = parseNonStreamingCompletionPayload(payload, {
            pricing: opts.pricing,
            fallbackPricing: opts.fallbackPricing,
            target: req.target,
            resolvedModel,
          })
          if (parsed.content.length > 0) {
            yield { type: 'text_delta', text: parsed.content }
          }
          for (let idx = 0; idx < parsed.toolCalls.length; idx++) {
            const tc = parsed.toolCalls[idx]
            yield {
              type: 'tool_call_delta',
              index: idx,
              toolCallId: tc.id,
              name: tc.name,
              argumentsDelta: tc.rawArguments ?? JSON.stringify(tc.arguments),
            }
          }
          yield {
            type: 'complete',
            output: {
              ...parsed,
              latencyMs: Math.max(0, Date.now() - startedAt),
            },
          }
          return
        }

        for await (const ev of parseOpenAiCompatibleSseStream(res.body, {
          pricing: opts.pricing,
          fallbackPricing: opts.fallbackPricing,
          target: req.target,
          resolvedModel,
        })) {
          if (ev.type === 'complete') {
            yield {
              type: 'complete',
              output: {
                ...ev.output,
                latencyMs: Math.max(0, Date.now() - startedAt),
              },
            }
          } else {
            yield ev
          }
        }
      } finally {
        timed.cleanup()
      }
    },
  }
}

export type InferenceTier = 'L0' | 'L1' | 'L1.5' | 'L2'

export interface TierAttemptResult<T> {
  resolved: boolean
  output?: T
  confidence?: number
  guardrailPassed?: boolean
  violations?: string[]
  /** Number of deterministic L0 rule hits (0 triggers clean short-circuit when `shortCircuitOnL0Clean` is enabled). */
  findingsCount?: number
  /** Deterministic L0 rule findings array (used for zero-finding short-circuit & rule-vs-model conflict detection). */
  ruleFindings?: readonly unknown[]
  /** Explicit flag indicating L0 deterministic rules found zero issues. */
  clean?: boolean
  /** Explicit flag indicating the model output contradicted L0 deterministic rule findings. */
  ruleConflict?: boolean
  ruleConflictReason?: string
}

export interface FourTierRouteInput<TInput, TOutput> {
  input: TInput
  hasVisualInput?: boolean
  confidenceThreshold?: number
  /** Optional Dashboard/RemoteSiteAiRouting config providing `confidence_threshold` / `confidenceThreshold`. */
  routing?: {
    confidence_threshold?: number | null
    confidenceThreshold?: number | null
  }
  /** When true, zero L0 rule findings (`findingsCount === 0`, `ruleFindings.length === 0`, or `clean === true`) short-circuits immediately at L0 without calling L1/L1.5/L2. */
  shortCircuitOnL0Clean?: boolean
  /** Factory producing the typed clean output when `shortCircuitOnL0Clean` triggers and `l0.output` was omitted. */
  buildCleanOutput?: (input: TInput) => TOutput
  /** Escalate L1 / L1.5 to L2 frontier model when L0 had deterministic findings that conflict with the small model's output. */
  escalateOnRuleConflict?: boolean
  /** Custom conflict detector between L0 deterministic findings and L1/L1.5 model output. */
  detectRuleModelConflict?: (params: {
    l0: TierAttemptResult<TOutput>
    modelOutput: TOutput
    tier: 'L1' | 'L1.5'
  }) => boolean | { conflict: boolean; reason?: string }
  runL0?: (input: TInput) => Promise<TierAttemptResult<TOutput>> | TierAttemptResult<TOutput>
  runL1?: (
    input: TInput,
    feedback?: string[],
  ) => Promise<TierAttemptResult<TOutput>>
  runL1_5?: (input: TInput) => Promise<TierAttemptResult<TOutput>>
  runL2: (input: TInput) => Promise<TierAttemptResult<TOutput>>
  guardrail?: (output: TOutput) => { passed: boolean; violations?: string[] }
  onDpoNegativePair?: (pair: {
    tier: InferenceTier
    rejected: TOutput
    violations: string[]
    chosen?: TOutput
  }) => Promise<void> | void
}

export interface FourTierRouteOutcome<TOutput> {
  tier: InferenceTier
  output: TOutput
  escalations: InferenceTier[]
  reflexionRetried: boolean
  guardrailPassed: boolean
  l0ShortCircuited?: boolean
  conflictEscalated?: boolean
  conflictReason?: string
}

/**
 * 1-shot guardrail reflexion helper: runs generator, verifies with deterministic L0 guardrail,
 * and on violation feeds exact violations back once.
 */
export async function runWithGuardrailReflexion<TOutput>(params: {
  generate: (violations?: string[]) => Promise<TOutput>
  guardrail: (output: TOutput) => { passed: boolean; violations?: string[] }
}): Promise<{
  output: TOutput
  passed: boolean
  retried: boolean
  initialRejected?: TOutput
  initialViolations?: string[]
}> {
  const first = await params.generate()
  const check1 = params.guardrail(first)
  if (check1.passed) {
    return { output: first, passed: true, retried: false }
  }

  const violations = check1.violations ?? ['guardrail_failed']
  const second = await params.generate(violations)
  const check2 = params.guardrail(second)
  return {
    output: second,
    passed: check2.passed,
    retried: true,
    initialRejected: first,
    initialViolations: violations,
  }
}

function inferDefaultRuleVsModelConflict<TOutput>(
  l0: TierAttemptResult<TOutput>,
  modelOutput: TOutput,
): { conflict: boolean; reason?: string } {
  const l0Count =
    typeof l0.findingsCount === 'number'
      ? l0.findingsCount
      : Array.isArray(l0.ruleFindings)
        ? l0.ruleFindings.length
        : 0
  if (l0Count <= 0 || !modelOutput || typeof modelOutput !== 'object') {
    return { conflict: false }
  }
  const rec = modelOutput as Record<string, unknown>
  if (
    rec.safe === true ||
    rec.clean === true ||
    rec.compliant === true ||
    rec.passed === true ||
    rec.hasIssues === false ||
    rec.hasViolations === false
  ) {
    return {
      conflict: true,
      reason: `rule_vs_model_conflict: L0 reported ${l0Count} finding(s) while model claimed clean/safe`,
    }
  }
  for (const listKey of ['findings', 'violations', 'issues', 'matches'] as const) {
    if (Array.isArray(rec[listKey]) && (rec[listKey] as unknown[]).length === 0) {
      return {
        conflict: true,
        reason: `rule_vs_model_conflict: L0 reported ${l0Count} finding(s) while model returned empty ${listKey}`,
      }
    }
  }
  return { conflict: false }
}

/**
 * Declarative 4-tier routing hook (`L0 -> L1 -> L1.5 -> L2`):
 * - L0: deterministic rules (<5ms, $0) + optional zero-finding clean short-circuit
 * - L1: 3-5B domain text LoRA (+ 1-shot guardrail reflexion retry + rule-vs-model conflict escalation)
 * - L1.5: 4B domain VLM LoRA (for visual inputs; escalates on low confidence or rule conflict)
 * - L2: 30B+ general flagship fallback/teacher
 */
export async function runFourTierRoute<TInput, TOutput>(
  params: FourTierRouteInput<TInput, TOutput>,
): Promise<FourTierRouteOutcome<TOutput>> {
  const remoteThreshold =
    params.routing?.confidenceThreshold ?? params.routing?.confidence_threshold ?? undefined
  const rawThreshold = params.confidenceThreshold ?? remoteThreshold ?? 0.8
  const threshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
      ? Math.max(0, Math.min(1, rawThreshold))
      : 0.8
  const escalations: InferenceTier[] = []
  let l0Result: TierAttemptResult<TOutput> | undefined
  let conflictEscalated = false
  let conflictReason: string | undefined

  const evaluateRuleConflict = (
    tierAttempt: TierAttemptResult<TOutput>,
    modelOutput: TOutput,
    tier: 'L1' | 'L1.5',
  ): { conflict: boolean; reason?: string } => {
    if (tierAttempt.ruleConflict === true) {
      return {
        conflict: true,
        reason: tierAttempt.ruleConflictReason ?? `rule_vs_model_conflict on ${tier}`,
      }
    }
    if (!l0Result) return { conflict: false }
    if (params.detectRuleModelConflict) {
      const custom = params.detectRuleModelConflict({ l0: l0Result, modelOutput, tier })
      if (typeof custom === 'boolean') {
        return custom
          ? { conflict: true, reason: `rule_vs_model_conflict on ${tier}` }
          : { conflict: false }
      }
      return custom
    }
    if (params.escalateOnRuleConflict) {
      return inferDefaultRuleVsModelConflict(l0Result, modelOutput)
    }
    return { conflict: false }
  }

  // L0: Deterministic rules
  if (params.runL0) {
    const l0 = await params.runL0(params.input)
    l0Result = l0
    if (l0.resolved && l0.output !== undefined) {
      return {
        tier: 'L0',
        output: l0.output,
        escalations,
        reflexionRetried: false,
        guardrailPassed: true,
      }
    }
    if (params.shortCircuitOnL0Clean) {
      const isZeroFindingClean =
        l0.clean === true ||
        l0.findingsCount === 0 ||
        (Array.isArray(l0.ruleFindings) && l0.ruleFindings.length === 0)
      if (isZeroFindingClean && (l0.output !== undefined || params.buildCleanOutput)) {
        const cleanOutput =
          l0.output !== undefined ? l0.output : params.buildCleanOutput!(params.input)
        return {
          tier: 'L0',
          output: cleanOutput,
          escalations,
          reflexionRetried: false,
          guardrailPassed: true,
          l0ShortCircuited: true,
        }
      }
    }
    escalations.push('L0')
  }

  // L1: 3-5B text LoRA (when non-visual)
  if (!params.hasVisualInput && params.runL1) {
    const l1 = await params.runL1(params.input)
    if (l1.resolved && l1.output !== undefined && (l1.confidence ?? 1) >= threshold) {
      const conflictCheck = evaluateRuleConflict(l1, l1.output, 'L1')
      if (conflictCheck.conflict) {
        conflictEscalated = true
        conflictReason = conflictCheck.reason
      } else if (params.guardrail) {
        const g1 = params.guardrail(l1.output)
        if (g1.passed) {
          return {
            tier: 'L1',
            output: l1.output,
            escalations,
            reflexionRetried: false,
            guardrailPassed: true,
          }
        }
        // 1-shot guardrail reflexion retry on L1
        const violations = g1.violations ?? ['guardrail_violation']
        const retry = await params.runL1(params.input, violations)
        if (retry.resolved && retry.output !== undefined) {
          const retryConflict = evaluateRuleConflict(retry, retry.output, 'L1')
          const g2 = params.guardrail(retry.output)
          if (params.onDpoNegativePair) {
            await params.onDpoNegativePair({
              tier: 'L1',
              rejected: l1.output,
              violations,
              ...(g2.passed && !retryConflict.conflict ? { chosen: retry.output } : {}),
            })
          }
          if (retryConflict.conflict) {
            conflictEscalated = true
            conflictReason = retryConflict.reason
          } else if (g2.passed) {
            return {
              tier: 'L1',
              output: retry.output,
              escalations,
              reflexionRetried: true,
              guardrailPassed: true,
            }
          }
        }
      } else {
        return {
          tier: 'L1',
          output: l1.output,
          escalations,
          reflexionRetried: false,
          guardrailPassed: true,
        }
      }
    }
    escalations.push('L1')
  }

  // L1.5: 4B VLM LoRA (for visual inputs)
  if (params.hasVisualInput && params.runL1_5) {
    const l15 = await params.runL1_5(params.input)
    if (l15.resolved && l15.output !== undefined && (l15.confidence ?? 1) >= threshold) {
      const conflictCheck = evaluateRuleConflict(l15, l15.output, 'L1.5')
      if (conflictCheck.conflict) {
        conflictEscalated = true
        conflictReason = conflictCheck.reason
      } else {
        const g = params.guardrail ? params.guardrail(l15.output) : { passed: true }
        if (g.passed) {
          return {
            tier: 'L1.5',
            output: l15.output,
            escalations,
            reflexionRetried: false,
            guardrailPassed: true,
          }
        }
      }
    }
    escalations.push('L1.5')
  }

  // L2: 30B+ flagship fallback
  const l2 = await params.runL2(params.input)
  if (!l2.resolved || l2.output === undefined) {
    throw new AisaasError('INTERNAL_ERROR', 'All inference tiers failed to produce an output')
  }
  if (conflictEscalated && l0Result && params.onDpoNegativePair) {
    // Best-effort conflict escalation trace
  }
  const gFinal = params.guardrail ? params.guardrail(l2.output) : { passed: true }
  return {
    tier: 'L2',
    output: l2.output,
    escalations,
    reflexionRetried: false,
    guardrailPassed: gFinal.passed,
    ...(conflictEscalated ? { conflictEscalated: true } : {}),
    ...(conflictReason ? { conflictReason } : {}),
  }
}

// ---------------------------------------------------------------------------
// Dynamic Per-Site AI Model Routing (Dashboard-Backed with TTL Cache & Fallback)
// ---------------------------------------------------------------------------

export interface RemoteResolvedModelTarget {
  gateway_id: string
  provider: string
  model: string
  base_url: string
  api_key_secret_name: string
  pricing?: ModelTokenPricing
}

export interface RemoteCanaryModelTarget extends RemoteResolvedModelTarget {
  rollout_percent: number
}

export interface RemoteEmergencyFallbackTarget extends RemoteResolvedModelTarget {
  enabled: boolean
}

export interface RemoteSiteAiRouting {
  enabled: boolean
  primary?: RemoteResolvedModelTarget | null
  fallbacks?: RemoteResolvedModelTarget[] | null
  canary?: RemoteCanaryModelTarget | null
  emergency_fallback?: RemoteEmergencyFallbackTarget | null
  l1_small_model?: RemoteResolvedModelTarget | null
  l1_5_vlm?: RemoteResolvedModelTarget | null
  l2_frontier?: RemoteResolvedModelTarget | null
  confidence_threshold?: number | null
  max_steps?: number | null
  max_cost_usd?: number | null
}

export interface RemoteSiteAiRoutingResponse {
  ok: boolean
  project_id?: string
  env?: string
  config?: {
    enabled: boolean
    max_steps?: number | null
    max_cost_usd?: number | null
    [key: string]: unknown
  } | null
  resolved?: RemoteSiteAiRouting | null
}

export type DynamicAiResolutionSource = 'remote' | 'local_fallback'

export interface DynamicAiRouterOptions {
  projectId: string
  /** Target environment segment sent to Dashboard & UsageCostRecord (defaults to `env.AISAAS_ENV` or `'production'`). */
  environment?: TargetEnv
  /**
   * Runtime environment bindings map (e.g. Cloudflare Worker `env` or `process.env`)
   * used to resolve each target's `api_key_secret_name` (falling back to `env.AI_API_KEY`),
   * and optionally `AISAAS_DASHBOARD_URL` / `AISAAS_DASHBOARD_TOKEN`.
   */
  env?: Record<string, unknown>
  /** Dashboard base URL (defaults to `env.AISAAS_DASHBOARD_URL`). */
  dashboardUrl?: string
  /** Dashboard bearer token (defaults to `env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN`). */
  dashboardToken?: string
  /** Optional Cloudflare Worker Service Binding for Dashboard API requests. */
  serviceBinding?: ServiceBindingFetcher
  /** Logical route key registered on the returned `AiRouter` (default: `'default'`). */
  routeKey?: string
  /** Local fallback route used when Dashboard is unconfigured, unreachable, disabled, or missing secrets. */
  defaultRoute: LogicalModelRoute
  /** Optional base URL for `defaultRoute` targets when falling back locally. */
  defaultBaseUrl?: string
  /** Optional API key or resolver for `defaultRoute` targets when falling back locally. */
  defaultApiKey?: string | ((target: ModelTarget) => string)
  /** Additional static routes to preserve alongside `routeKey` on the returned `AiRouter`. */
  extraRoutes?: Record<string, LogicalModelRoute>
  /** Usage cost telemetry callback forwarded to `AiRouter` (defaults to no-op). */
  onUsageCost?: (record: UsageCostRecord) => Promise<void> | void
  /** Optional static pricing overrides merged with live Dashboard pricing (Dashboard target pricing takes precedence). */
  pricing?: Record<string, ModelTokenPricing>
  /** Fallback pricing for unpriced models forwarded to `createOpenAiCompatibleGatewayTransport`. */
  fallbackPricing?: ModelTokenPricing | null
  /** Extra HTTP headers forwarded to `createOpenAiCompatibleGatewayTransport`. */
  gatewayHeaders?: Record<string, string>
  /** Optional model identifier mapper forwarded to `createOpenAiCompatibleGatewayTransport`. */
  resolveModel?: (target: ModelTarget) => string
  /** Optional custom `ChatGatewayTransport` factory for `getRouter()`. */
  createTransport?: (
    resolution: DynamicAiResolution,
    helpers: { resolveApiKey: (target: ModelTarget) => string },
  ) => ChatGatewayTransport
  /** Optional `invoke` provider function forwarded to `AiRouter` (for `generateObject`). */
  invoke?: ProviderInvokeFn
  fallbackThreshold?: number
  openThreshold?: number
  cooldownMs?: number
  /** In-memory TTL cache duration in ms (default: `60_000`). */
  ttlMs?: number
  /** Dashboard fetch timeout in ms (default: `2_500`). */
  fetchTimeoutMs?: number
  /** Custom `fetch` implementation for Dashboard lookups (and gateway transport if `gatewayFetchImpl` is omitted). */
  fetchImpl?: typeof fetch
  /** Optional separate `fetch` implementation for LLM gateway transport calls. */
  gatewayFetchImpl?: typeof fetch
  /** Clock function for TTL and circuit breaker timing (default: `Date.now`). */
  now?: () => number
}

export interface DynamicAiSkippedTarget {
  role:
    | 'primary'
    | 'fallback'
    | 'canary'
    | 'emergency_fallback'
    | 'l1_small_model'
    | 'l1_5_vlm'
    | 'l2_frontier'
  gatewayId: string
  provider: string
  model: string
  apiKeySecretName: string
  reason: string
}

export interface DynamicAiTierTargets {
  l1SmallModel?: ModelTarget
  l1_5Vlm?: ModelTarget
  l2Frontier?: ModelTarget
}

export interface DynamicAiResolution {
  source: DynamicAiResolutionSource
  routeKey: string
  route: LogicalModelRoute
  /** Resolved 4-tier model slots (`l1_small_model`, `l1_5_vlm`, `l2_frontier`) when configured on Console. */
  tiers?: DynamicAiTierTargets
  /** Resolved confidence threshold (`0..1`) from Console 4-tier routing policy. */
  confidenceThreshold?: number
  /** Merged model pricing map (static `options.pricing` + live Dashboard catalog pricing). */
  pricing: Record<string, ModelTokenPricing>
  /** Whether the Dashboard routing payload was served from the in-memory cache. */
  cached: boolean
  /** Whether a stale cached Dashboard payload was used after a refresh error. */
  stale: boolean
  /** Whether `emergency_fallback.enabled === true` overrode the primary target. */
  emergencyActive: boolean
  /** Whether deterministic canary bucketing promoted the canary target to primary. */
  canaryActive: boolean
  /** Deterministic 0..99 hash bucket for `actorKey` when canary rollout was evaluated, else `null`. */
  canaryBucket: number | null
  /** Positive integer `maxSteps` override from Dashboard (for `createAgentLoop`). */
  maxSteps?: number
  /** Positive finite `maxCostUsd` override from Dashboard (for `createAgentLoop`). */
  maxCostUsd?: number
  /** Dashboard targets skipped during resolution (e.g. missing secret in `options.env`). */
  skippedTargets: DynamicAiSkippedTarget[]
  /** Diagnostic reason when `source === 'local_fallback'`. */
  fallbackReason?: string
}

export interface DynamicAiRouter {
  resolveRoute(actorKey?: string): Promise<DynamicAiResolution>
  getRouter(actorKey?: string): Promise<AiRouter>
  invalidateCache(): void
}

const DEFAULT_DYNAMIC_AI_TTL_MS = 60_000
const DEFAULT_DYNAMIC_AI_FETCH_TIMEOUT_MS = 2_500
const MAX_CACHED_ROUTERS = 32

function readEnvString(
  env: Record<string, unknown> | undefined,
  key: string | undefined,
): string | undefined {
  if (!env || !key) return undefined
  const trimmedKey = key.trim()
  if (!trimmedKey) return undefined
  const value = env[trimmedKey]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeTargetEnvCandidate(raw: string | undefined): TargetEnv | undefined {
  const normalized = raw?.trim().toLowerCase()
  if (normalized === 'local' || normalized === 'sandbox' || normalized === 'production') {
    return normalized
  }
  return undefined
}

function resolveTargetEnvOption(
  explicit: TargetEnv | undefined,
  env: Record<string, unknown> | undefined,
): TargetEnv {
  if (explicit) return explicit
  return (
    normalizeTargetEnvCandidate(readEnvString(env, 'ENVIRONMENT')) ??
    normalizeTargetEnvCandidate(readEnvString(env, 'AISAAS_ENV')) ??
    normalizeTargetEnvCandidate(readEnvString(env, 'TARGET_ENV')) ??
    'production'
  )
}

function resolveSecretFromEnv(
  env: Record<string, unknown> | undefined,
  secretName: string | undefined,
): string | undefined {
  return readEnvString(env, secretName) ?? readEnvString(env, 'AI_API_KEY')
}

function clampPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined
  }
  return Math.max(1, Math.floor(value))
}

function clampPositiveFinite(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined
  }
  return value
}

function computeFnv1aBucket100(actorKey: string): number {
  const bytes = new TextEncoder().encode(actorKey)
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193)
  }
  // Avalanche finalizer for uniform 0..99 distribution across short sequential actor keys
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return (hash >>> 0) % 100
}

function targetIdentityKey(target: ModelTarget): string {
  return `${target.gatewayId ?? ''}|${target.provider}|${target.model}|${target.baseUrl ?? ''}`
}

function buildRouteSignature(resolution: DynamicAiResolution): string {
  const encodeTarget = (t: ModelTarget | undefined) =>
    t
      ? [
          t.gatewayId ?? '',
          t.provider,
          t.model,
          t.tier ?? '',
          t.baseUrl ?? '',
          t.apiKeySecretName ?? '',
          t.pricing ? `${t.pricing.inputPer1M}:${t.pricing.outputPer1M}` : '',
        ].join('\u001f')
      : ''

  return [
    resolution.source,
    resolution.routeKey,
    encodeTarget(resolution.route.primary),
    ...resolution.route.fallbacks.map(encodeTarget),
    encodeTarget(resolution.tiers?.l1SmallModel),
    encodeTarget(resolution.tiers?.l1_5Vlm),
    encodeTarget(resolution.tiers?.l2Frontier),
    resolution.confidenceThreshold !== undefined ? String(resolution.confidenceThreshold) : '',
  ].join('\u001e')
}

function convertRemoteTarget(
  raw: RemoteResolvedModelTarget | null | undefined,
  role: DynamicAiSkippedTarget['role'],
  env: Record<string, unknown> | undefined,
  skipped: DynamicAiSkippedTarget[],
): ModelTarget | null {
  if (!raw || typeof raw !== 'object') return null

  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  const baseUrl = typeof raw.base_url === 'string' ? raw.base_url.trim() : ''
  const gatewayId = typeof raw.gateway_id === 'string' ? raw.gateway_id.trim() : ''
  const apiKeySecretName =
    typeof raw.api_key_secret_name === 'string' ? raw.api_key_secret_name.trim() : ''

  if (!provider || !model || !baseUrl) {
    skipped.push({
      role,
      gatewayId,
      provider,
      model,
      apiKeySecretName,
      reason: 'invalid_target_fields',
    })
    return null
  }

  const secret = resolveSecretFromEnv(env, apiKeySecretName)
  if (!secret) {
    skipped.push({
      role,
      gatewayId,
      provider,
      model,
      apiKeySecretName,
      reason: 'missing_api_key_secret',
    })
    return null
  }

  const pricing = isValidModelTokenPricing(raw.pricing)
    ? { inputPer1M: raw.pricing.inputPer1M, outputPer1M: raw.pricing.outputPer1M }
    : undefined

  return {
    provider,
    model,
    ...(gatewayId ? { gatewayId } : {}),
    baseUrl,
    ...(apiKeySecretName ? { apiKeySecretName } : {}),
    ...(pricing ? { pricing } : {}),
  }
}

function mergeTargetPricing(
  basePricing: Record<string, ModelTokenPricing> | undefined,
  targets: ModelTarget[],
): Record<string, ModelTokenPricing> {
  const merged: Record<string, ModelTokenPricing> = { ...(basePricing ?? {}) }
  for (const target of targets) {
    if (isValidModelTokenPricing(target.pricing)) {
      merged[target.model] = target.pricing
      merged[`${target.provider}/${target.model}`] = target.pricing
    }
  }
  return merged
}

/**
 * Creates a Dashboard-backed Dynamic Per-Site AI Model Router with:
 * - In-memory TTL caching (default 60s) + inflight deduplication + stale-while-error fallback
 * - Per-target secret lookup from `options.env` (`env[api_key_secret_name] || env.AI_API_KEY`)
 * - Emergency fallback override (`emergency_fallback.enabled === true`)
 * - Deterministic FNV-1a canary rollout bucketing (`0..99 < rollout_percent`)
 * - Live catalog pricing propagation into `ModelTarget` & `AiRouter`
 * - Positive finite `maxSteps` / `maxCostUsd` overrides for `createAgentLoop`
 * - Zero-throw silent fallback to `options.defaultRoute` on unconfigured/disabled/error/timeout
 */
export function createDynamicAiRouter(options: DynamicAiRouterOptions): DynamicAiRouter {
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : DEFAULT_DYNAMIC_AI_TTL_MS
  const fetchTimeoutMs =
    typeof options.fetchTimeoutMs === 'number' &&
    Number.isFinite(options.fetchTimeoutMs) &&
    options.fetchTimeoutMs > 0
      ? options.fetchTimeoutMs
      : DEFAULT_DYNAMIC_AI_FETCH_TIMEOUT_MS
  const now = options.now ?? (() => Date.now())
  const routeKey = options.routeKey?.trim() || 'default'
  const targetEnv = resolveTargetEnvOption(options.environment, options.env)
  const onUsageCost = options.onUsageCost ?? (() => undefined)

  const normalizedToken =
    options.dashboardToken?.trim() ||
    readEnvString(options.env, 'AISAAS_DASHBOARD_TOKEN') ||
    readEnvString(options.env, 'DASHBOARD_API_TOKEN') ||
    ''
  const normalizedBaseUrl =
    (options.dashboardUrl ?? readEnvString(options.env, 'AISAAS_DASHBOARD_URL') ?? '')
      .trim()
      .replace(/\/+$/, '') || (options.serviceBinding ? 'https://dashboard.internal' : '')
  const canFetch = normalizedToken.length > 0 && normalizedBaseUrl.length > 0

  const dashboardFetch: typeof fetch = options.serviceBinding
    ? (input, init) => options.serviceBinding!.fetch(input, init)
    : resolveFetchImpl(options.fetchImpl)

  const gatewayFetch: typeof fetch = resolveFetchImpl(
    options.gatewayFetchImpl ?? options.fetchImpl,
  )

  const routingUrl = canFetch
    ? `${normalizedBaseUrl}/v1/projects/${encodeURIComponent(
        options.projectId,
      )}/environments/${encodeURIComponent(targetEnv)}/ai/routing`
    : ''

  interface CachedPayload {
    fetchedAt: number
    payload: RemoteSiteAiRoutingResponse
  }

  interface FetchOutcome {
    payload: RemoteSiteAiRoutingResponse | null
    cached: boolean
    stale: boolean
    errorReason?: string
  }

  let cache: CachedPayload | null = null
  let inflight: Promise<FetchOutcome> | null = null
  let cacheVersion = 0
  const routerCache = new Map<string, AiRouter>()

  const buildLocalFallback = (
    fallbackReason: string,
    opts?: { cached?: boolean; stale?: boolean; skippedTargets?: DynamicAiSkippedTarget[] },
  ): DynamicAiResolution => {
    const defaultTargets = [options.defaultRoute.primary, ...options.defaultRoute.fallbacks]
    return {
      source: 'local_fallback',
      routeKey,
      route: {
        primary: { ...options.defaultRoute.primary },
        fallbacks: options.defaultRoute.fallbacks.map((t) => ({ ...t })),
      },
      pricing: mergeTargetPricing(options.pricing, defaultTargets),
      cached: opts?.cached ?? false,
      stale: opts?.stale ?? false,
      emergencyActive: false,
      canaryActive: false,
      canaryBucket: null,
      skippedTargets: opts?.skippedTargets ?? [],
      fallbackReason,
    }
  }

  async function loadRemotePayload(): Promise<FetchOutcome> {
    if (!canFetch) {
      return { payload: null, cached: false, stale: false, errorReason: 'unconfigured' }
    }

    const hit = cache
    if (hit !== null && now() - hit.fetchedAt < ttlMs) {
      return { payload: hit.payload, cached: true, stale: false }
    }

    if (inflight !== null) {
      return inflight
    }

    const requestVersion = cacheVersion
    let pending!: Promise<FetchOutcome>
    pending = (async (): Promise<FetchOutcome> => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), fetchTimeoutMs)
      try {
        const res = await dashboardFetch(routingUrl, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${normalizedToken}`,
            accept: 'application/json',
          },
          signal: controller.signal,
        })
        if (!res.ok) {
          throw new Error(`dynamic_ai_routing_http_${res.status}`)
        }
        const body = (await res.json()) as RemoteSiteAiRoutingResponse
        if (!body || typeof body !== 'object' || body.ok !== true) {
          throw new Error('dynamic_ai_routing_invalid_payload')
        }
        if (requestVersion === cacheVersion) {
          cache = { fetchedAt: now(), payload: body }
        }
        return { payload: body, cached: false, stale: false }
      } catch {
        if (hit !== null && requestVersion === cacheVersion) {
          return { payload: hit.payload, cached: true, stale: true }
        }
        return { payload: null, cached: false, stale: false, errorReason: 'fetch_error' }
      } finally {
        clearTimeout(timer)
        if (inflight === pending) {
          inflight = null
        }
      }
    })()

    inflight = pending
    return pending
  }

  async function resolveRoute(actorKey?: string): Promise<DynamicAiResolution> {
    const outcome = await loadRemotePayload()
    if (!outcome.payload) {
      return buildLocalFallback(outcome.errorReason ?? 'fetch_error')
    }

    const resolved = outcome.payload.resolved
    if (!resolved || resolved.enabled !== true) {
      return buildLocalFallback('disabled', {
        cached: outcome.cached,
        stale: outcome.stale,
      })
    }

    const skippedTargets: DynamicAiSkippedTarget[] = []
    const primaryTarget = convertRemoteTarget(
      resolved.primary,
      'primary',
      options.env,
      skippedTargets,
    )
    const fallbackTargets: ModelTarget[] = []
    if (Array.isArray(resolved.fallbacks)) {
      for (const fb of resolved.fallbacks) {
        const converted = convertRemoteTarget(fb, 'fallback', options.env, skippedTargets)
        if (converted) {
          fallbackTargets.push(converted)
        }
      }
    }

    let emergencyActive = false
    let canaryActive = false
    let canaryBucket: number | null = null
    const ordered: ModelTarget[] = []

    const pushUnique = (target: ModelTarget | null): void => {
      if (!target) return
      const key = targetIdentityKey(target)
      if (!ordered.some((existing) => targetIdentityKey(existing) === key)) {
        ordered.push(target)
      }
    }

    // 1. Emergency fallback takes immediate top priority when enabled
    if (resolved.emergency_fallback?.enabled === true) {
      const emergencyTarget = convertRemoteTarget(
        resolved.emergency_fallback,
        'emergency_fallback',
        options.env,
        skippedTargets,
      )
      if (emergencyTarget) {
        emergencyActive = true
        pushUnique(emergencyTarget)
      }
    }

    // 2. Deterministic canary rollout (only evaluated when emergency override is not active)
    if (!emergencyActive && resolved.canary) {
      const rawPct = resolved.canary.rollout_percent
      const rolloutPercent =
        typeof rawPct === 'number' && Number.isFinite(rawPct)
          ? Math.max(0, Math.min(100, rawPct))
          : 0

      const normalizedActor = typeof actorKey === 'string' ? actorKey.trim() : ''
      if (normalizedActor.length > 0) {
        canaryBucket = computeFnv1aBucket100(normalizedActor)
      }

      const hitCanary =
        rolloutPercent >= 100 ||
        (rolloutPercent > 0 && canaryBucket !== null && canaryBucket < rolloutPercent)

      if (hitCanary) {
        const canaryTarget = convertRemoteTarget(
          resolved.canary,
          'canary',
          options.env,
          skippedTargets,
        )
        if (canaryTarget) {
          canaryActive = true
          pushUnique(canaryTarget)
        }
      }
    }

    const l1SmallRaw = convertRemoteTarget(
      resolved.l1_small_model,
      'l1_small_model',
      options.env,
      skippedTargets,
    )
    const l1SmallTarget = l1SmallRaw ? { ...l1SmallRaw, tier: 'L1' as const } : undefined

    const l1_5VlmRaw = convertRemoteTarget(
      resolved.l1_5_vlm,
      'l1_5_vlm',
      options.env,
      skippedTargets,
    )
    const l1_5VlmTarget = l1_5VlmRaw ? { ...l1_5VlmRaw, tier: 'L1.5' as const } : undefined

    const l2FrontierRaw = convertRemoteTarget(
      resolved.l2_frontier,
      'l2_frontier',
      options.env,
      skippedTargets,
    )
    const l2FrontierTarget = l2FrontierRaw ? { ...l2FrontierRaw, tier: 'L2' as const } : undefined

    const hasAnyTierTarget = Boolean(l1SmallTarget || l1_5VlmTarget || l2FrontierTarget)
    const tiers: DynamicAiTierTargets | undefined = hasAnyTierTarget
      ? {
          ...(l1SmallTarget ? { l1SmallModel: l1SmallTarget } : {}),
          ...(l1_5VlmTarget ? { l1_5Vlm: l1_5VlmTarget } : {}),
          ...(l2FrontierTarget ? { l2Frontier: l2FrontierTarget } : {}),
        }
      : undefined

    // 3. Original primary followed by configured fallbacks (and multi-tier slots when primary is omitted)
    pushUnique(primaryTarget)
    for (const fb of fallbackTargets) {
      pushUnique(fb)
    }
    if (ordered.length === 0) {
      pushUnique(l1SmallTarget ?? null)
      pushUnique(l2FrontierTarget ?? null)
      pushUnique(l1_5VlmTarget ?? null)
    } else if (l2FrontierTarget) {
      pushUnique(l2FrontierTarget)
    }

    if (ordered.length === 0) {
      return buildLocalFallback('no_resolvable_targets', {
        cached: outcome.cached,
        stale: outcome.stale,
        skippedTargets,
      })
    }

    const [selectedPrimary, ...selectedFallbacks] = ordered
    const maxSteps = clampPositiveInt(resolved.max_steps ?? outcome.payload.config?.max_steps)
    const maxCostUsd = clampPositiveFinite(
      resolved.max_cost_usd ?? outcome.payload.config?.max_cost_usd,
    )
    const rawConf =
      resolved.confidence_threshold ??
      (typeof outcome.payload.config?.confidence_threshold === 'number'
        ? outcome.payload.config.confidence_threshold
        : undefined)
    const confidenceThreshold =
      typeof rawConf === 'number' && Number.isFinite(rawConf)
        ? Math.max(0, Math.min(1, rawConf))
        : undefined

    const allPricedTargets = [
      ...ordered,
      ...(l1SmallTarget ? [l1SmallTarget] : []),
      ...(l1_5VlmTarget ? [l1_5VlmTarget] : []),
      ...(l2FrontierTarget ? [l2FrontierTarget] : []),
    ]

    return {
      source: 'remote',
      routeKey,
      route: {
        primary: selectedPrimary,
        fallbacks: selectedFallbacks,
      },
      ...(tiers ? { tiers } : {}),
      ...(confidenceThreshold !== undefined ? { confidenceThreshold } : {}),
      pricing: mergeTargetPricing(options.pricing, allPricedTargets),
      cached: outcome.cached,
      stale: outcome.stale,
      emergencyActive,
      canaryActive,
      canaryBucket,
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      skippedTargets,
    }
  }

  const resolveApiKeyForTarget = (target: ModelTarget): string => {
    if (target.apiKeySecretName) {
      const fromEnv = resolveSecretFromEnv(options.env, target.apiKeySecretName)
      if (fromEnv) return fromEnv
    }
    if (typeof options.defaultApiKey === 'function') {
      return options.defaultApiKey(target)
    }
    if (typeof options.defaultApiKey === 'string' && options.defaultApiKey.trim().length > 0) {
      return options.defaultApiKey.trim()
    }
    return readEnvString(options.env, 'AI_API_KEY') ?? ''
  }

  const resolveBaseUrlForTarget = (target: ModelTarget): string => {
    if (target.baseUrl && target.baseUrl.trim().length > 0) {
      return target.baseUrl.trim()
    }
    if (options.defaultBaseUrl && options.defaultBaseUrl.trim().length > 0) {
      return options.defaultBaseUrl.trim()
    }
    return (
      readEnvString(options.env, 'AI_GATEWAY_URL') ??
      readEnvString(options.env, 'AI_BASE_URL') ??
      ''
    )
  }

  async function getRouter(actorKey?: string): Promise<AiRouter> {
    const resolution = await resolveRoute(actorKey)
    const signature = buildRouteSignature(resolution)
    const existing = routerCache.get(signature)
    if (existing) {
      return existing
    }

    const chatTransport: ChatGatewayTransport = options.createTransport
      ? options.createTransport(resolution, { resolveApiKey: resolveApiKeyForTarget })
      : createOpenAiCompatibleGatewayTransport({
          baseUrl: resolveBaseUrlForTarget,
          apiKey: resolveApiKeyForTarget,
          headers: options.gatewayHeaders,
          fetchImpl: gatewayFetch,
          pricing: resolution.pricing,
          fallbackPricing: options.fallbackPricing,
          resolveModel: options.resolveModel,
        })

    const tierFallbacks = (primaryForTier: ModelTarget): ModelTarget[] => {
      const fbs: ModelTarget[] = []
      if (
        resolution.tiers?.l2Frontier &&
        targetIdentityKey(resolution.tiers.l2Frontier) !== targetIdentityKey(primaryForTier)
      ) {
        fbs.push(resolution.tiers.l2Frontier)
      }
      for (const candidate of [resolution.route.primary, ...resolution.route.fallbacks]) {
        if (
          targetIdentityKey(candidate) !== targetIdentityKey(primaryForTier) &&
          !fbs.some((existing) => targetIdentityKey(existing) === targetIdentityKey(candidate))
        ) {
          fbs.push(candidate)
        }
      }
      return fbs
    }

    const routes: Record<string, LogicalModelRoute> = {
      ...(options.extraRoutes ?? {}),
      ...(resolution.tiers?.l1SmallModel
        ? {
            l1_small_model: {
              primary: resolution.tiers.l1SmallModel,
              fallbacks: tierFallbacks(resolution.tiers.l1SmallModel),
            },
            L1: {
              primary: resolution.tiers.l1SmallModel,
              fallbacks: tierFallbacks(resolution.tiers.l1SmallModel),
            },
          }
        : {}),
      ...(resolution.tiers?.l1_5Vlm
        ? {
            l1_5_vlm: {
              primary: resolution.tiers.l1_5Vlm,
              fallbacks: tierFallbacks(resolution.tiers.l1_5Vlm),
            },
            'L1.5': {
              primary: resolution.tiers.l1_5Vlm,
              fallbacks: tierFallbacks(resolution.tiers.l1_5Vlm),
            },
          }
        : {}),
      ...(resolution.tiers?.l2Frontier
        ? {
            l2_frontier: {
              primary: resolution.tiers.l2Frontier,
              fallbacks: tierFallbacks(resolution.tiers.l2Frontier),
            },
            L2: {
              primary: resolution.tiers.l2Frontier,
              fallbacks: tierFallbacks(resolution.tiers.l2Frontier),
            },
          }
        : {}),
      [routeKey]: resolution.route,
    }

    const router = new AiRouter({
      projectId: options.projectId,
      env: targetEnv,
      routes,
      ...(options.invoke ? { invoke: options.invoke } : {}),
      chatTransport,
      onUsageCost,
      ...(options.fallbackThreshold !== undefined
        ? { fallbackThreshold: options.fallbackThreshold }
        : {}),
      ...(options.openThreshold !== undefined ? { openThreshold: options.openThreshold } : {}),
      ...(options.cooldownMs !== undefined ? { cooldownMs: options.cooldownMs } : {}),
      now,
    })

    if (routerCache.size >= MAX_CACHED_ROUTERS) {
      const oldestKey = routerCache.keys().next().value
      if (oldestKey !== undefined) {
        routerCache.delete(oldestKey)
      }
    }
    routerCache.set(signature, router)
    return router
  }

  function invalidateCache(): void {
    cacheVersion += 1
    cache = null
    inflight = null
    routerCache.clear()
  }

  return {
    resolveRoute,
    getRouter,
    invalidateCache,
  }
}

export const DEFAULT_VENDOR_LEAK_TOKENS = [
  'openai',
  'chatgpt',
  'gpt',
  'claude',
  'anthropic',
  'gemini',
  'glm',
  'zhipu',
  'deepseek',
  'llama',
  'qwen',
] as const

export interface OutputGuardrailMatch {
  kind: 'banned_pattern' | 'vendor_leak'
  pattern: string
  matchedText: string
  token?: string
}

export interface OutputGuardrailCheckResult {
  passed: boolean
  checkedText: string
  exemptedSegments: string[]
  violations: OutputGuardrailMatch[]
}

export interface OutputGuardrailViolation<T = string> {
  output: T
  checkedText: string
  exemptedSegments: string[]
  violations: OutputGuardrailMatch[]
}

export interface OutputGuardrailOptions<T = string> {
  bannedPatterns?: readonly RegExp[]
  /**
   * Blocks unprompted LLM provider/model self-identification (openai, gpt, chatgpt, claude,
   * anthropic, gemini, glm, zhipu, deepseek, llama, qwen) unless the same token already
   * appeared in `sourceText`.
   */
  blockVendorLeak?: boolean
  vendorTokens?: readonly string[]
  sourceText?: string
  /**
   * Patterns exempted before running guardrail checks (e.g. DSHEA disclaimer footnotes).
   */
  exemptFootnotes?: readonly RegExp[]
  /**
   * Custom text extractor when `T` is a structured object. Defaults to extracting all string
   * values recursively.
   */
  extractText?: (output: T) => string
  /**
   * Deterministic rewrite fallback invoked when one or more guardrail violations are detected.
   */
  fallback?: (violation: OutputGuardrailViolation<T>) => T | Promise<T>
}

export interface OutputGuardrailOutcome<T> {
  output: T
  passed: boolean
  rewritten: boolean
  violations: OutputGuardrailMatch[]
  exemptedSegments: string[]
}

function collectGuardrailStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectGuardrailStrings(item, out)
    }
    return
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectGuardrailStrings(v, out)
    }
  }
}

function defaultExtractGuardrailText<T>(output: T): string {
  if (typeof output === 'string') return output
  const parts: string[] = []
  collectGuardrailStrings(output, parts)
  return parts.join('\n')
}

function escapeRegExpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildVendorTokenRegex(token: string): RegExp {
  const escaped = escapeRegExpLiteral(token.trim())
  // Match standalone token or model-versioned suffix like gpt-4o, glm-4, qwen2.5, llama-3.1
  return new RegExp(`\\b${escaped}(?:[-_.]?\\d+(?:\\.\\d+)*[a-z]*)?\\b`, 'i')
}

/**
 * Deterministic post-generation output guardrail check.
 * Strips `exemptFootnotes` before checking `bannedPatterns` and optional `blockVendorLeak`
 * (which permits tokens already present in `sourceText`).
 */
export function checkOutputGuardrail<T = string>(
  output: T,
  options: OutputGuardrailOptions<T> = {},
): OutputGuardrailCheckResult {
  const rawText = options.extractText ? options.extractText(output) : defaultExtractGuardrailText(output)
  const exemptedSegments: string[] = []
  let checkedText = rawText

  if (options.exemptFootnotes && options.exemptFootnotes.length > 0) {
    for (const exemptRe of options.exemptFootnotes) {
      const flags = exemptRe.flags.includes('g') ? exemptRe.flags : `${exemptRe.flags}g`
      const cloned = new RegExp(exemptRe.source, flags)
      checkedText = checkedText.replace(cloned, (match) => {
        if (match.trim().length > 0) {
          exemptedSegments.push(match)
        }
        return ' '
      })
    }
  }

  const violations: OutputGuardrailMatch[] = []

  if (options.bannedPatterns && options.bannedPatterns.length > 0) {
    for (const bannedRe of options.bannedPatterns) {
      const flags = bannedRe.flags.replace(/g/g, '').replace(/y/g, '')
      const cloned = new RegExp(bannedRe.source, flags)
      const hit = cloned.exec(checkedText)
      if (hit) {
        violations.push({
          kind: 'banned_pattern',
          pattern: bannedRe.toString(),
          matchedText: hit[0],
        })
      }
    }
  }

  if (options.blockVendorLeak) {
    const sourceText = options.sourceText ?? ''
    const tokens =
      options.vendorTokens && options.vendorTokens.length > 0
        ? options.vendorTokens
        : DEFAULT_VENDOR_LEAK_TOKENS
    for (const token of tokens) {
      const trimmed = token.trim()
      if (!trimmed) continue
      const tokenRe = buildVendorTokenRegex(trimmed)
      const hit = tokenRe.exec(checkedText)
      if (!hit) continue
      // Allow vendor mention when the same token already appeared in sourceText
      if (sourceText.length > 0 && tokenRe.test(sourceText)) {
        continue
      }
      violations.push({
        kind: 'vendor_leak',
        pattern: tokenRe.toString(),
        matchedText: hit[0],
        token: trimmed.toLowerCase(),
      })
    }
  }

  return {
    passed: violations.length === 0,
    checkedText,
    exemptedSegments,
    violations,
  }
}

/**
 * Deterministic post-generation output guardrail wrapper.
 * Executes `producer` (or inspects a direct output value) via `checkOutputGuardrail(...)`
 * and applies `options.fallback(violation)` for deterministic rewriting when violated.
 */
export async function withOutputGuardrail<T>(
  producerOrOutput: (() => Promise<T> | T) | T,
  options: OutputGuardrailOptions<T> = {},
): Promise<OutputGuardrailOutcome<T>> {
  const rawOutput =
    typeof producerOrOutput === 'function'
      ? await (producerOrOutput as () => Promise<T> | T)()
      : producerOrOutput

  const check = checkOutputGuardrail(rawOutput, options)
  if (check.passed) {
    return {
      output: rawOutput,
      passed: true,
      rewritten: false,
      violations: [],
      exemptedSegments: check.exemptedSegments,
    }
  }

  if (options.fallback) {
    const rewrittenOutput = await options.fallback({
      output: rawOutput,
      checkedText: check.checkedText,
      exemptedSegments: check.exemptedSegments,
      violations: check.violations,
    })
    return {
      output: rewrittenOutput,
      passed: false,
      rewritten: true,
      violations: check.violations,
      exemptedSegments: check.exemptedSegments,
    }
  }

  return {
    output: rawOutput,
    passed: false,
    rewritten: false,
    violations: check.violations,
    exemptedSegments: check.exemptedSegments,
  }
}
