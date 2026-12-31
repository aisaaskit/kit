import {
  AisaasError,
  canonicalJson,
  type UsageCostRecord,
  type UsageTrafficClass,
} from '@aisaaskit/core'
import { z } from 'zod'
import type { SqlBatchStatement, SqlDatabaseAdapter, SqlDialect } from '@aisaaskit/kit/adapters'
import {
  type AgentMessage,
  type AgentMessageRole,
  type AgentToolCall,
  type AgentToolChoice,
  type AgentToolDefinition,
  type AiRouter,
  type ChatTurnOutcome,
  type ChatTurnParams,
  type HealthKeySnapshot,
  type JsonSchemaObject,
  type ModelStreamChunk,
  type ModelTarget,
  type ModelTurnUsage,
  type PricingSource,
} from '@aisaaskit/kit/ai'
import type { SandboxAdapter } from './sandbox.js'
import {
  normalizeWorkspacePath,
  type AgentWorkspaceFS,
  type ToolExecuteEmitEvent,
  type WorkspaceFileStat,
} from './workspace-fs.js'
import { sha256HexAsync, timingSafeEqualString } from './_webcrypto.js'

export type {
  AgentMessage,
  AgentMessageRole,
  AgentToolCall,
  AgentToolChoice,
  AgentToolDefinition,
  ChatTurnOutcome,
  ChatTurnParams,
  JsonSchemaObject,
  ModelStreamChunk,
  ModelTurnUsage,
  PricingSource,
}

export const DEFAULT_AGENT_MAX_STEPS = 12
export const DEFAULT_AGENT_MAX_COST_USD = 0.5
export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 8192
export const DEFAULT_ARTIFACT_READ_TOOL_NAME = 'artifact_read'
export const DEFAULT_ARTIFACT_READ_MAX_CHARS = 4096
export const DEFAULT_MAX_CONTEXT_TOKENS = 32_000
export const DEFAULT_COMPACT_TRIGGER_RATIO = 0.75
export const DEFAULT_PRESERVE_RECENT_MESSAGES = 4
export const DEFAULT_AGENT_MAX_UPLOAD_BYTES = 5 * 1024 * 1024
export const DEFAULT_AGENT_MAX_UPLOADS_PER_REQUEST = 5
export const DEFAULT_AGENT_UPLOAD_DIR = 'uploads'
export const DEFAULT_AGENT_MAX_CHAT_ATTACHMENTS = 10
export const DEFAULT_AGENT_OUTPUTS_DIR = 'outputs'
export const DEFAULT_AGENT_MAX_TOOL_OUTPUT_DELTA_BYTES = 64 * 1024
export const DEFAULT_AGENT_OUTPUTS_PROMPT_HINT =
  'Write any files meant for the user to /workspace/outputs/.'
const TOOL_OUTPUT_DELTA_FLUSH_MS = 100
const TOOL_OUTPUT_DELTA_FLUSH_BYTES = 4096
const DEFAULT_MAX_BUFFERED_RUN_EVENTS = 200
const DEFAULT_MAX_TRACKED_RUNS = 50
const DEFAULT_CANCEL_WAIT_MS = 5_000
const MAX_PERSISTED_RUN_EVENT_FRAMES = 100
const MAX_PERSISTED_RUNS_PER_SESSION = 3
const MAX_TOOL_EXECUTION_RECORDS = 200
const MAX_TOOL_EXECUTION_RECORD_OUTPUT_CHARS = 4096
const TOOL_ABORT_GRACE_MS = 50

// ---------------------------------------------------------------------------
// Token Estimation
// ---------------------------------------------------------------------------

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g

/**
 * Fast, deterministic Edge-safe token estimator (~4 chars/token for Latin/ASCII, ~1.5 chars/token for CJK).
 */
export function estimateTokens(text: string): number {
  if (!text || text.length === 0) return 0
  const cjkMatches = text.match(CJK_REGEX)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const otherCount = text.length - cjkCount
  return Math.max(1, Math.ceil(otherCount / 4 + cjkCount * 0.7))
}

export function estimateMessageTokens(
  msg: AgentMessage,
  estimator: (text: string) => number = estimateTokens,
): number {
  let total = 4 // message framing overhead
  if (msg.content) {
    total += estimator(msg.content)
  }
  if (msg.name) {
    total += estimator(msg.name)
  }
  if (msg.toolCallId) {
    total += estimator(msg.toolCallId)
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    for (const tc of msg.toolCalls) {
      total += 4 + estimator(tc.name)
      const rawArgs = tc.rawArguments ?? JSON.stringify(tc.arguments ?? {})
      total += estimator(rawArgs)
    }
  }
  return total
}

export function estimateToolDefinitionsTokens(
  tools: readonly AgentToolDefinition[] | undefined,
  estimator: (text: string) => number = estimateTokens,
): number {
  if (!tools || tools.length === 0) return 0
  return estimator(JSON.stringify(tools))
}

export function estimatePromptTokens(
  messages: readonly AgentMessage[],
  estimator: (text: string) => number = estimateTokens,
  toolDefinitions?: readonly AgentToolDefinition[],
): number {
  let total = 0
  for (const msg of messages) {
    total += estimateMessageTokens(msg, estimator)
  }
  if (toolDefinitions && toolDefinitions.length > 0) {
    total += estimateToolDefinitionsTokens(toolDefinitions, estimator)
  }
  return total
}

// ---------------------------------------------------------------------------
// Zod -> JSON Schema Auto-Conversion (Zero External Dependencies)
// ---------------------------------------------------------------------------

export function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_def' in value &&
    typeof (value as { safeParse?: unknown }).safeParse === 'function'
  )
}

function convertZodNode(schema: z.ZodTypeAny): { schema: JsonSchemaObject; optional: boolean } {
  const def = (schema as unknown as { _def: Record<string, any> })._def
  const typeName: string | undefined = def?.typeName
  const description: string | undefined = schema.description ?? def?.description

  const attachDescription = (obj: JsonSchemaObject): JsonSchemaObject => {
    if (description && obj.description === undefined) {
      return { ...obj, description }
    }
    return obj
  }

  switch (typeName) {
    case 'ZodOptional': {
      const inner = convertZodNode(def.innerType)
      return { schema: attachDescription(inner.schema), optional: true }
    }
    case 'ZodDefault': {
      const inner = convertZodNode(def.innerType)
      const defaultVal = typeof def.defaultValue === 'function' ? def.defaultValue() : undefined
      return {
        schema: attachDescription({
          ...inner.schema,
          ...(defaultVal !== undefined ? { default: defaultVal } : {}),
        }),
        optional: true,
      }
    }
    case 'ZodNullable': {
      const inner = convertZodNode(def.innerType)
      return {
        schema: attachDescription({
          anyOf: [inner.schema, { type: 'null' }],
        }),
        optional: inner.optional,
      }
    }
    case 'ZodEffects':
      return {
        schema: attachDescription(convertZodNode(def.schema).schema),
        optional: convertZodNode(def.schema).optional,
      }
    case 'ZodBranded':
    case 'ZodReadonly':
    case 'ZodCatch': {
      const innerType = def.type ?? def.innerType
      const inner = convertZodNode(innerType)
      return { schema: attachDescription(inner.schema), optional: inner.optional }
    }
    case 'ZodPipeline': {
      const inner = convertZodNode(def.in)
      return { schema: attachDescription(inner.schema), optional: inner.optional }
    }
    case 'ZodString': {
      const out: JsonSchemaObject = { type: 'string' }
      const checks: Array<Record<string, any>> = Array.isArray(def.checks) ? def.checks : []
      for (const chk of checks) {
        if (chk.kind === 'min') out.minLength = chk.value
        else if (chk.kind === 'max') out.maxLength = chk.value
        else if (chk.kind === 'email') out.format = 'email'
        else if (chk.kind === 'url') out.format = 'uri'
        else if (chk.kind === 'uuid') out.format = 'uuid'
        else if (chk.kind === 'datetime') out.format = 'date-time'
        else if (chk.kind === 'regex' && chk.regex instanceof RegExp) out.pattern = chk.regex.source
      }
      return { schema: attachDescription(out), optional: false }
    }
    case 'ZodNumber': {
      const checks: Array<Record<string, any>> = Array.isArray(def.checks) ? def.checks : []
      const isInt = checks.some((c) => c.kind === 'int')
      const out: JsonSchemaObject = { type: isInt ? 'integer' : 'number' }
      for (const chk of checks) {
        if (chk.kind === 'min') {
          if (chk.inclusive === false) out.exclusiveMinimum = chk.value
          else out.minimum = chk.value
        } else if (chk.kind === 'max') {
          if (chk.inclusive === false) out.exclusiveMaximum = chk.value
          else out.maximum = chk.value
        }
      }
      return { schema: attachDescription(out), optional: false }
    }
    case 'ZodBoolean':
      return { schema: attachDescription({ type: 'boolean' }), optional: false }
    case 'ZodLiteral': {
      const val = def.value
      const valType = typeof val
      if (val === null) {
        return { schema: attachDescription({ type: 'null' }), optional: false }
      }
      if (valType === 'string' || valType === 'number' || valType === 'boolean') {
        return {
          schema: attachDescription({ type: valType, enum: [val] }),
          optional: false,
        }
      }
      return { schema: attachDescription({ const: val }), optional: false }
    }
    case 'ZodEnum':
      return {
        schema: attachDescription({ type: 'string', enum: [...def.values] }),
        optional: false,
      }
    case 'ZodNativeEnum': {
      const rawValues = Object.values(def.values ?? {})
      const hasNumeric = rawValues.some((v) => typeof v === 'number')
      const filtered = hasNumeric
        ? rawValues.filter((v) => typeof v === 'number')
        : rawValues.filter((v) => typeof v === 'string')
      return {
        schema: attachDescription({ enum: filtered }),
        optional: false,
      }
    }
    case 'ZodArray': {
      const itemNode = convertZodNode(def.type)
      const out: JsonSchemaObject = {
        type: 'array',
        items: itemNode.schema,
      }
      if (def.minLength?.value !== undefined) out.minItems = def.minLength.value
      if (def.maxLength?.value !== undefined) out.maxItems = def.maxLength.value
      if (def.exactLength?.value !== undefined) {
        out.minItems = def.exactLength.value
        out.maxItems = def.exactLength.value
      }
      return { schema: attachDescription(out), optional: false }
    }
    case 'ZodTuple': {
      const items = Array.isArray(def.items)
        ? def.items.map((it: z.ZodTypeAny) => convertZodNode(it).schema)
        : []
      return {
        schema: attachDescription({
          type: 'array',
          prefixItems: items,
          minItems: items.length,
          maxItems: items.length,
        }),
        optional: false,
      }
    }
    case 'ZodObject': {
      const shape: Record<string, z.ZodTypeAny> =
        typeof def.shape === 'function' ? def.shape() : def.shape ?? {}
      const properties: Record<string, JsonSchemaObject> = {}
      const required: string[] = []
      for (const [key, fieldSchema] of Object.entries(shape)) {
        const converted = convertZodNode(fieldSchema)
        properties[key] = converted.schema
        if (!converted.optional) {
          required.push(key)
        }
      }
      const out: JsonSchemaObject = {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: def.unknownKeys === 'passthrough' ? true : false,
      }
      return { schema: attachDescription(out), optional: false }
    }
    case 'ZodRecord': {
      const valNode = def.valueType ? convertZodNode(def.valueType) : { schema: {} }
      return {
        schema: attachDescription({
          type: 'object',
          additionalProperties: valNode.schema,
        }),
        optional: false,
      }
    }
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const optionsList: z.ZodTypeAny[] = Array.isArray(def.options)
        ? def.options
        : def.optionsMap instanceof Map
          ? [...def.optionsMap.values()]
          : []
      return {
        schema: attachDescription({
          anyOf: optionsList.map((opt) => convertZodNode(opt).schema),
        }),
        optional: false,
      }
    }
    case 'ZodAny':
    case 'ZodUnknown':
    default:
      return { schema: attachDescription({}), optional: false }
  }
}

export function zodToJsonSchema(schema: z.ZodTypeAny): JsonSchemaObject {
  return convertZodNode(schema).schema
}

export function toToolParametersJsonSchema(
  parameters: JsonSchemaObject | z.ZodTypeAny,
): JsonSchemaObject {
  if (isZodSchema(parameters)) {
    return zodToJsonSchema(parameters)
  }
  if (typeof parameters === 'object' && parameters !== null) {
    return parameters
  }
  return { type: 'object', properties: {} }
}

// ---------------------------------------------------------------------------
// Agent Tools & Session Types
// ---------------------------------------------------------------------------

export interface AgentOffloadedArtifact {
  uri: string
  sessionId: string
  toolCallId: string
  toolName: string
  content: string
  sizeChars: number
  createdAt: string
}

export interface AgentCompactionCheckpoint {
  id: string
  summaryMessage: AgentMessage
  summarizedThroughIndex: number
  summarizedCount: number
  tokensBefore: number
  tokensAfter: number
  createdAt: string
}

export type AgentSessionStatus = 'active' | 'awaiting_approval' | 'completed' | 'failed'

export interface AgentSession {
  id: string
  actorKey: string
  status: AgentSessionStatus
  stopReason?: string
  error?: string
  messages: AgentMessage[]
  pendingApprovals: AgentToolCall[]
  compaction: AgentCompactionCheckpoint | null
  artifacts: Record<string, AgentOffloadedArtifact>
  totalSteps: number
  totalTokensIn: number
  totalTokensOut: number
  totalCostUsd: number
  meta?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface AgentSessionSummary {
  sessionId: string
  actorKey: string
  status: AgentSessionStatus
  title: string
  updatedAt: string
  messageCount: number
}

export interface AgentSessionStore {
  init?(): Promise<void>
  get(sessionId: string): Promise<AgentSession | null>
  save(session: AgentSession): Promise<void>
  delete(sessionId: string): Promise<boolean>
  listByActor?(
    actorKey: string,
    opts?: { limit?: number; includeArtifacts?: boolean },
  ): Promise<AgentSession[]>
  listSummariesByActor?(
    actorKey: string,
    opts?: { limit?: number },
  ): Promise<AgentSessionSummary[]>
  getArtifact?(sessionId: string, uri: string): Promise<AgentOffloadedArtifact | null>
  findSessionByRunId?(actorKey: string, runId: string): Promise<AgentSession | null>
  markRunCancelled?(runId: string, actorKey: string, sessionId?: string): Promise<void>
  isRunCancelled?(runId: string, sessionId?: string, actorKey?: string): Promise<boolean>
  getCancelledRunActor?(runId: string, actorKey?: string): Promise<string | null>
}

export interface AgentToolContext {
  sessionId: string
  operationId: string
  actorKey: string
  toolCallId: string
  step: number
  signal?: AbortSignal
  sessionStore: AgentSessionStore
  getArtifact: (uri: string) => Promise<AgentOffloadedArtifact | null>
  meta?: Record<string, unknown>
  /** Stream incremental output (e.g. `tool_output_delta`) to the agent loop / SSE client. */
  emit?: (event: AgentToolEmitEvent) => void
  /** Per-request runtime env bindings forwarded from `AgentExecutionScope` / `AgentRunRuntimeOverrides`. */
  env?: Record<string, unknown>
  /** Per-request correlation ID forwarded from `AgentExecutionScope` / `AgentRunRuntimeOverrides`. */
  requestId?: string
}

export type AgentToolEmitEvent = ToolExecuteEmitEvent

export type AgentApprovalRisk = 'low' | 'medium' | 'high'

export interface AgentApprovalRequirementDetails {
  required: boolean
  risk?: AgentApprovalRisk
  reason?: string
}

export type AgentApprovalRequirement = boolean | AgentApprovalRequirementDetails

export interface AgentApprovalRule {
  toolName: string
  actorKey: string
  createdAt: string
  mcpServer?: string
  mcpTool?: string
}

export interface AgentApprovalAuditEntry {
  toolCallId: string
  toolName: string
  actorKey: string
  argsHash: string
  decision: 'approved' | 'declined'
  scope: 'once' | 'session'
  auto?: boolean
  editedArgs?: Record<string, unknown>
  reason?: string
  at: string
}

export type AgentToolExecutionStatus = 'done' | 'error' | 'declined' | 'cancelled'

export interface AgentToolExecutionRecord {
  toolCallId: string
  toolName: string
  args: unknown
  status: AgentToolExecutionStatus
  output?: unknown
  error?: string
  exitCode?: number
  timedOut?: boolean
  cancelled?: boolean
  durationMs?: number
  declined?: boolean
  declineReason?: string
  updatedAt: string
}

export interface AgentSseRecordedFrame {
  id: string
  event: string
  data: string
  seq: number
}

export interface AgentPersistedRunEventLog {
  runId: string
  actorKey: string
  finished: boolean
  outcome?: 'completed' | 'cancelled' | 'failed' | 'disconnected' | 'unknown'
  frames: AgentSseRecordedFrame[]
  updatedAt: string
}

export interface AgentTool<TArgs = any> {
  name: string
  description: string
  parameters: JsonSchemaObject | z.ZodTypeAny
  requireApproval?:
    | AgentApprovalRequirement
    | ((args: TArgs, ctx: AgentToolContext) => AgentApprovalRequirement)
  /** Default approval risk (overrides the built-in name-based default). */
  risk?: AgentApprovalRisk
  execute: (args: TArgs, ctx: AgentToolContext) => Promise<unknown>
}

const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/

export function defineAgentTool<TSchema extends z.ZodTypeAny>(tool: {
  name: string
  description: string
  parameters: TSchema
  requireApproval?:
    | AgentApprovalRequirement
    | ((args: z.infer<TSchema>, ctx: AgentToolContext) => AgentApprovalRequirement)
  risk?: AgentApprovalRisk
  execute: (args: z.infer<TSchema>, ctx: AgentToolContext) => Promise<unknown>
}): AgentTool<z.infer<TSchema>>
export function defineAgentTool<TArgs = Record<string, unknown>>(
  tool: AgentTool<TArgs>,
): AgentTool<TArgs>
export function defineAgentTool(tool: AgentTool<any>): AgentTool<any> {
  if (!TOOL_NAME_PATTERN.test(tool.name)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid agent tool name "${tool.name}": must match /^[a-zA-Z0-9_-]{1,64}$/`,
    )
  }
  if (!tool.description || tool.description.trim().length === 0) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Agent tool "${tool.name}" requires a non-empty description`,
    )
  }
  return tool
}

export interface CreateArtifactReadToolOptions {
  name?: string
  maxReadChars?: number
  /** Alias for `maxReadChars` */
  maxChars?: number
  readExternalUri?: (uri: string, ctx: AgentToolContext) => Promise<string | null>
}

/**
 * Built-in companion tool (`artifact_read`) allowing the model to inspect slices of offloaded
 * `<tool_output_offloaded uri="...">` artifacts stored in the session or via custom resolver.
 * Uses a distinct name from WorkspaceFS's `fs_read` to prevent tool name collisions.
 */
export function createArtifactReadTool(
  opts?: CreateArtifactReadToolOptions,
): AgentTool<{ uri: string; offset?: number; limit?: number }> {
  const configuredMax = opts?.maxReadChars ?? opts?.maxChars ?? DEFAULT_ARTIFACT_READ_MAX_CHARS
  const maxSlice = Math.max(1, Math.floor(configuredMax))
  return defineAgentTool({
    name: opts?.name ?? DEFAULT_ARTIFACT_READ_TOOL_NAME,
    description:
      'Read a slice of an offloaded tool output artifact by URI from <tool_output_offloaded uri="...">.',
    parameters: z.object({
      uri: z.string().min(1).describe('Artifact URI from <tool_output_offloaded uri="...">'),
      offset: z.number().int().min(0).optional().describe('Zero-based character offset (default 0)'),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(`Maximum characters to read (default ${maxSlice}, max ${maxSlice})`),
    }),
    async execute(args, ctx) {
      const artifact = await ctx.getArtifact(args.uri)
      let content = artifact?.content ?? null
      if (content === null && opts?.readExternalUri) {
        content = await opts.readExternalUri(args.uri, ctx)
      }
      if (content === null) {
        return { ok: false, error: `Artifact not found: ${args.uri}` }
      }
      const offset = args.offset ?? 0
      const limit = Math.min(maxSlice, args.limit ?? maxSlice)
      const slice = content.slice(offset, offset + limit)
      return {
        ok: true,
        uri: args.uri,
        offset,
        returnedChars: slice.length,
        totalChars: content.length,
        hasMore: offset + slice.length < content.length,
        content: slice,
      }
    },
  })
}

// ---------------------------------------------------------------------------
// Session Persistence: Memory & Universal SQL (D1, DO SQLite, Node SQLite, Postgres, MySQL)
// ---------------------------------------------------------------------------

function cloneSession(session: AgentSession): AgentSession {
  return JSON.parse(JSON.stringify(session)) as AgentSession
}

const CANCELLED_RUN_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const SQL_SUMMARY_BATCH_SIZE = 100 // Safe under Cloudflare D1 100 bound-variable limit

export function createMemoryAgentSessionStore(): AgentSessionStore {
  const sessions = new Map<string, AgentSession>()
  const cancelledRuns = new Map<
    string,
    { actorKey: string; sessionId: string; runId: string; cancelledAtMs: number }
  >()
  const makeCancelledRunKey = (actorKey: string, sessionId: string, runId: string): string =>
    `${actorKey}\0${sessionId}\0${runId}`

  return {
    async init(): Promise<void> {
      // No-op for memory store
    },
    async get(sessionId: string): Promise<AgentSession | null> {
      const found = sessions.get(sessionId)
      return found ? cloneSession(found) : null
    },
    async save(session: AgentSession): Promise<void> {
      sessions.set(session.id, cloneSession(session))
    },
    async delete(sessionId: string): Promise<boolean> {
      for (const [key, entry] of cancelledRuns.entries()) {
        if (entry.sessionId === sessionId) {
          cancelledRuns.delete(key)
        }
      }
      return sessions.delete(sessionId)
    },
    async listByActor(
      actorKey: string,
      opts?: { limit?: number; includeArtifacts?: boolean },
    ): Promise<AgentSession[]> {
      const limit = opts?.limit ?? 50
      const includeArtifacts = opts?.includeArtifacts === true
      const matched: AgentSession[] = []
      for (const s of sessions.values()) {
        if (s.actorKey === actorKey) {
          const cloned = cloneSession(s)
          if (!includeArtifacts) {
            cloned.artifacts = {}
          }
          matched.push(cloned)
        }
      }
      matched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return matched.slice(0, limit)
    },
    async listSummariesByActor(
      actorKey: string,
      opts?: { limit?: number },
    ): Promise<AgentSessionSummary[]> {
      const limit = opts?.limit ?? 50
      const summaries: AgentSessionSummary[] = []
      for (const s of sessions.values()) {
        if (s.actorKey === actorKey) {
          summaries.push({
            sessionId: s.id,
            actorKey: s.actorKey,
            status: s.status,
            title: deriveSessionTitle(s),
            updatedAt: s.updatedAt,
            messageCount: s.messages.length,
          })
        }
      }
      summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return summaries.slice(0, limit)
    },
    async getArtifact(sessionId: string, uri: string): Promise<AgentOffloadedArtifact | null> {
      const found = sessions.get(sessionId)
      const art = found?.artifacts?.[uri]
      return art ? (JSON.parse(JSON.stringify(art)) as AgentOffloadedArtifact) : null
    },
    async findSessionByRunId(actorKey: string, runId: string): Promise<AgentSession | null> {
      for (const s of sessions.values()) {
        if (s.actorKey !== actorKey) continue
        const runEventsMap = s.meta?.runEvents
        if (isPlainObject(runEventsMap) && isPlainObject(runEventsMap[runId])) {
          const cloned = cloneSession(s)
          cloned.artifacts = {}
          return cloned
        }
      }
      return null
    },
    async markRunCancelled(runId: string, actorKey: string, sessionId?: string): Promise<void> {
      const nowMs = Date.now()
      const cutoffMs = nowMs - CANCELLED_RUN_TTL_MS
      for (const [k, entry] of cancelledRuns.entries()) {
        if (entry.cancelledAtMs < cutoffMs && entry.runId !== runId) {
          cancelledRuns.delete(k)
        }
      }
      const normalizedSessionId = sessionId ?? ''
      const key = makeCancelledRunKey(actorKey, normalizedSessionId, runId)
      cancelledRuns.set(key, {
        actorKey,
        sessionId: normalizedSessionId,
        runId,
        cancelledAtMs: nowMs,
      })
    },
    async isRunCancelled(
      runId: string,
      sessionId?: string,
      actorKey?: string,
    ): Promise<boolean> {
      if (actorKey !== undefined && sessionId !== undefined) {
        if (cancelledRuns.has(makeCancelledRunKey(actorKey, sessionId, runId))) {
          return true
        }
      } else {
        for (const entry of cancelledRuns.values()) {
          if (entry.runId !== runId) continue
          if (sessionId !== undefined && entry.sessionId !== sessionId) continue
          if (actorKey !== undefined && entry.actorKey !== actorKey) continue
          return true
        }
      }
      if (sessionId !== undefined) {
        const s = sessions.get(sessionId)
        if (s && (actorKey === undefined || s.actorKey === actorKey)) {
          const map = s.meta?.cancelledRuns
          if (isPlainObject(map) && map[runId] === true) return true
        }
      }
      return false
    },
    async getCancelledRunActor(runId: string, actorKey?: string): Promise<string | null> {
      let otherActor: string | null = null
      for (const entry of cancelledRuns.values()) {
        if (entry.runId !== runId) continue
        if (actorKey !== undefined && entry.actorKey === actorKey) return entry.actorKey
        if (otherActor === null) otherActor = entry.actorKey
      }
      return otherActor
    },
  }
}

function validateSqlTablePrefix(tablePrefix: string): string {
  if (tablePrefix === '') return ''
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tablePrefix)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL tablePrefix "${tablePrefix}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    )
  }
  return tablePrefix
}

export function buildAgentSessionSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validateSqlTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  return [
    `CREATE TABLE IF NOT EXISTS ${prefix}agent_sessions (
  session_id ${pkType} PRIMARY KEY,
  actor_key ${pkType} NOT NULL,
  status TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}agent_messages (
  session_id ${pkType} NOT NULL,
  seq INTEGER NOT NULL,
  message_id ${pkType} NOT NULL,
  role TEXT NOT NULL,
  message_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (session_id, seq)
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}agent_artifacts (
  session_id ${pkType} NOT NULL,
  uri ${pkType} NOT NULL,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  content TEXT NOT NULL,
  size_chars INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, uri)
)`,
    `CREATE TABLE IF NOT EXISTS ${prefix}agent_cancelled_runs (
  actor_key ${pkType} NOT NULL,
  session_id ${pkType} NOT NULL DEFAULT '',
  run_id ${pkType} NOT NULL,
  cancelled_at_ms BIGINT NOT NULL,
  PRIMARY KEY (actor_key, session_id, run_id)
)`,
  ]
}

export interface SqlAgentSessionStoreOptions {
  tablePrefix?: string
  dialect?: SqlDialect
  now?: () => number
  cancelledRunTtlMs?: number
}

interface PersistedSessionEnvelope {
  pendingApprovals: AgentToolCall[]
  compaction: AgentCompactionCheckpoint | null
  stopReason?: string
  error?: string
  totalSteps: number
  totalTokensIn: number
  totalTokensOut: number
  totalCostUsd: number
  meta?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export function createSqlAgentSessionStore(
  db: SqlDatabaseAdapter,
  options: SqlAgentSessionStoreOptions = {},
): AgentSessionStore & { init(): Promise<void> } {
  const prefix = validateSqlTablePrefix(options.tablePrefix ?? 'aisaas_')
  const resolvedDialect: SqlDialect = options.dialect ?? db.dialect ?? 'sqlite'
  const sessionsTable = `${prefix}agent_sessions`
  const messagesTable = `${prefix}agent_messages`
  const artifactsTable = `${prefix}agent_artifacts`
  const cancelledRunsTable = `${prefix}agent_cancelled_runs`
  const clock = options.now ?? (() => Date.now())
  const cancelledTtlMs = Math.max(1_000, Math.floor(options.cancelledRunTtlMs ?? CANCELLED_RUN_TTL_MS))

  let initPromise: Promise<void> | null = null

  const runBatchOrSequential = async (statements: readonly SqlBatchStatement[]) => {
    if (statements.length === 0) return []
    if (typeof db.batch === 'function') {
      return await db.batch(statements)
    }
    const out = []
    for (const stmt of statements) {
      out.push(await db.run(stmt.sql, stmt.params))
    }
    return out
  }

  const ensureInit = (): Promise<void> => {
    if (!initPromise) {
      initPromise = (async () => {
        const stmts = buildAgentSessionSchemaStatements(prefix, resolvedDialect)
        for (const stmt of stmts) {
          await db.run(stmt)
        }
        if (resolvedDialect === 'sqlite') {
          try {
            const cols = await db.query<{ name: string; pk: number | string }>(
              `PRAGMA table_info(${cancelledRunsTable})`,
            )
            const pkCols = cols
              .filter((c) => Number(c.pk) > 0)
              .map((c) => String(c.name).toLowerCase())
            if (pkCols.length === 1 && pkCols[0] === 'run_id') {
              const tempTable = `${cancelledRunsTable}__v2`
              await db.run(
                `CREATE TABLE IF NOT EXISTS ${tempTable} (
  actor_key TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL,
  cancelled_at_ms BIGINT NOT NULL,
  PRIMARY KEY (actor_key, session_id, run_id)
)`,
              )
              await db.run(
                `INSERT OR IGNORE INTO ${tempTable} (actor_key, session_id, run_id, cancelled_at_ms)
                 SELECT actor_key, COALESCE(session_id, ''), run_id, cancelled_at_ms FROM ${cancelledRunsTable}`,
              )
              await db.run(`DROP TABLE ${cancelledRunsTable}`)
              await db.run(`ALTER TABLE ${tempTable} RENAME TO ${cancelledRunsTable}`)
            }
          } catch {
            // Ignore PRAGMA errors on mock/non-standard sqlite adapters
          }
        }
      })().catch((err) => {
        initPromise = null
        throw err
      })
    }
    return initPromise
  }

  const hydrateSession = async (
    row: {
      session_id: string
      actor_key: string
      status: string
      state_json: string
    },
    hydrateOpts?: { includeArtifacts?: boolean },
  ): Promise<AgentSession> => {
    const includeArtifacts = hydrateOpts?.includeArtifacts !== false
    const envelope = JSON.parse(row.state_json) as PersistedSessionEnvelope
    const msgRows = await db.query<{ seq: number | string; message_json: string }>(
      `SELECT seq, message_json FROM ${messagesTable} WHERE session_id = ? ORDER BY seq ASC`,
      [row.session_id],
    )
    const messages = msgRows.map((r) => JSON.parse(r.message_json) as AgentMessage)

    const artifacts: Record<string, AgentOffloadedArtifact> = {}
    if (includeArtifacts) {
      const artRows = await db.query<{
        uri: string
        session_id: string
        tool_call_id: string
        tool_name: string
        content: string
        size_chars: number | string
        created_at: string
      }>(
        `SELECT uri, session_id, tool_call_id, tool_name, content, size_chars, created_at FROM ${artifactsTable} WHERE session_id = ?`,
        [row.session_id],
      )
      for (const a of artRows) {
        artifacts[a.uri] = {
          uri: a.uri,
          sessionId: a.session_id,
          toolCallId: a.tool_call_id,
          toolName: a.tool_name,
          content: a.content,
          sizeChars: Number(a.size_chars),
          createdAt: a.created_at,
        }
      }
    }

    return {
      id: row.session_id,
      actorKey: row.actor_key,
      status: row.status as AgentSessionStatus,
      ...(envelope.stopReason !== undefined ? { stopReason: envelope.stopReason } : {}),
      ...(envelope.error !== undefined ? { error: envelope.error } : {}),
      messages,
      pendingApprovals: envelope.pendingApprovals ?? [],
      compaction: envelope.compaction ?? null,
      artifacts,
      totalSteps: envelope.totalSteps ?? 0,
      totalTokensIn: envelope.totalTokensIn ?? 0,
      totalTokensOut: envelope.totalTokensOut ?? 0,
      totalCostUsd: envelope.totalCostUsd ?? 0,
      ...(envelope.meta !== undefined ? { meta: envelope.meta } : {}),
      createdAt: envelope.createdAt,
      updatedAt: envelope.updatedAt,
    }
  }

  return {
    async init(): Promise<void> {
      await ensureInit()
    },

    async get(sessionId: string): Promise<AgentSession | null> {
      await ensureInit()
      const row = await db.first<{
        session_id: string
        actor_key: string
        status: string
        state_json: string
      }>(
        `SELECT session_id, actor_key, status, state_json FROM ${sessionsTable} WHERE session_id = ?`,
        [sessionId],
      )
      if (!row) return null
      return hydrateSession(row)
    },

    async save(session: AgentSession): Promise<void> {
      await ensureInit()
      const createdAtMs = Number.isFinite(Date.parse(session.createdAt))
        ? Date.parse(session.createdAt)
        : Date.now()
      const updatedAtMs = Number.isFinite(Date.parse(session.updatedAt))
        ? Date.parse(session.updatedAt)
        : Date.now()

      const envelope: PersistedSessionEnvelope = {
        pendingApprovals: session.pendingApprovals,
        compaction: session.compaction,
        ...(session.stopReason !== undefined ? { stopReason: session.stopReason } : {}),
        ...(session.error !== undefined ? { error: session.error } : {}),
        totalSteps: session.totalSteps,
        totalTokensIn: session.totalTokensIn,
        totalTokensOut: session.totalTokensOut,
        totalCostUsd: session.totalCostUsd,
        ...(session.meta !== undefined ? { meta: session.meta } : {}),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      }

      const upsertSessionSql =
        resolvedDialect === 'mysql'
          ? `INSERT INTO ${sessionsTable} (session_id, actor_key, status, state_json, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?) AS new_row
             ON DUPLICATE KEY UPDATE
               actor_key = new_row.actor_key,
               status = new_row.status,
               state_json = new_row.state_json,
               updated_at_ms = new_row.updated_at_ms`
          : `INSERT INTO ${sessionsTable} (session_id, actor_key, status, state_json, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (session_id) DO UPDATE SET
               actor_key = excluded.actor_key,
               status = excluded.status,
               state_json = excluded.state_json,
               updated_at_ms = excluded.updated_at_ms`

      const statements: SqlBatchStatement[] = [
        {
          sql: upsertSessionSql,
          params: [
            session.id,
            session.actorKey,
            session.status,
            JSON.stringify(envelope),
            createdAtMs,
            updatedAtMs,
          ],
        },
      ]

      const upsertMsgSql =
        resolvedDialect === 'mysql'
          ? `INSERT INTO ${messagesTable} (session_id, seq, message_id, role, message_json, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?) AS new_row
             ON DUPLICATE KEY UPDATE
               message_id = new_row.message_id,
               role = new_row.role,
               message_json = new_row.message_json,
               created_at_ms = new_row.created_at_ms`
          : `INSERT INTO ${messagesTable} (session_id, seq, message_id, role, message_json, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (session_id, seq) DO UPDATE SET
               message_id = excluded.message_id,
               role = excluded.role,
               message_json = excluded.message_json,
               created_at_ms = excluded.created_at_ms`

      for (let seq = 0; seq < session.messages.length; seq++) {
        const msg = session.messages[seq]
        const msgMs = Number.isFinite(Date.parse(msg.createdAt))
          ? Date.parse(msg.createdAt)
          : updatedAtMs
        statements.push({
          sql: upsertMsgSql,
          params: [session.id, seq, msg.id, msg.role, JSON.stringify(msg), msgMs],
        })
      }

      statements.push({
        sql: `DELETE FROM ${messagesTable} WHERE session_id = ? AND seq >= ?`,
        params: [session.id, session.messages.length],
      })

      const artifactList = Object.values(session.artifacts ?? {})
      if (artifactList.length > 0) {
        const existingArtifactSizes = new Map<string, number>()
        const existingArtRows = await db
          .query<{ uri: string; size_chars: number | string }>(
            `SELECT uri, size_chars FROM ${artifactsTable} WHERE session_id = ?`,
            [session.id],
          )
          .catch(() => [] as Array<{ uri: string; size_chars: number | string }>)
        for (const r of existingArtRows) {
          if (typeof r.uri === 'string') {
            existingArtifactSizes.set(r.uri, Number(r.size_chars))
          }
        }

        const upsertArtifactSql =
          resolvedDialect === 'mysql'
            ? `INSERT INTO ${artifactsTable} (session_id, uri, tool_call_id, tool_name, content, size_chars, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?) AS new_row
               ON DUPLICATE KEY UPDATE
                 tool_call_id = new_row.tool_call_id,
                 tool_name = new_row.tool_name,
                 content = new_row.content,
                 size_chars = new_row.size_chars,
                 created_at = new_row.created_at`
            : `INSERT INTO ${artifactsTable} (session_id, uri, tool_call_id, tool_name, content, size_chars, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (session_id, uri) DO UPDATE SET
                 tool_call_id = excluded.tool_call_id,
                 tool_name = excluded.tool_name,
                 content = excluded.content,
                 size_chars = excluded.size_chars,
                 created_at = excluded.created_at`

        for (const artifact of artifactList) {
          if (existingArtifactSizes.get(artifact.uri) === artifact.sizeChars) {
            continue
          }
          statements.push({
            sql: upsertArtifactSql,
            params: [
              session.id,
              artifact.uri,
              artifact.toolCallId,
              artifact.toolName,
              artifact.content,
              artifact.sizeChars,
              artifact.createdAt,
            ],
          })
        }
      }

      await runBatchOrSequential(statements)
    },

    async delete(sessionId: string): Promise<boolean> {
      await ensureInit()
      const results = await runBatchOrSequential([
        { sql: `DELETE FROM ${artifactsTable} WHERE session_id = ?`, params: [sessionId] },
        { sql: `DELETE FROM ${messagesTable} WHERE session_id = ?`, params: [sessionId] },
        { sql: `DELETE FROM ${cancelledRunsTable} WHERE session_id = ?`, params: [sessionId] },
        { sql: `DELETE FROM ${sessionsTable} WHERE session_id = ?`, params: [sessionId] },
      ])
      const last = results[results.length - 1]
      return (last?.changes ?? 0) > 0
    },

    async listByActor(
      actorKey: string,
      opts?: { limit?: number; includeArtifacts?: boolean },
    ): Promise<AgentSession[]> {
      await ensureInit()
      const limit = Math.max(1, Math.min(200, opts?.limit ?? 50))
      // Avoid hydrating full multi-MB offloaded artifacts during session listing unless explicitly requested
      const includeArtifacts = opts?.includeArtifacts === true
      const rows = await db.query<{
        session_id: string
        actor_key: string
        status: string
        state_json: string
      }>(
        `SELECT session_id, actor_key, status, state_json FROM ${sessionsTable} WHERE actor_key = ? ORDER BY updated_at_ms DESC LIMIT ?`,
        [actorKey, limit],
      )
      const results: AgentSession[] = []
      for (const row of rows) {
        results.push(await hydrateSession(row, { includeArtifacts }))
      }
      return results
    },

    async listSummariesByActor(
      actorKey: string,
      opts?: { limit?: number },
    ): Promise<AgentSessionSummary[]> {
      await ensureInit()
      const limit = Math.max(1, Math.min(200, opts?.limit ?? 50))
      const rows = await db.query<{
        session_id: string
        actor_key: string
        status: string
        state_json: string
      }>(
        `SELECT session_id, actor_key, status, state_json FROM ${sessionsTable} WHERE actor_key = ? ORDER BY updated_at_ms DESC LIMIT ?`,
        [actorKey, limit],
      )
      if (rows.length === 0) return []

      const statsBySessionId = new Map<
        string,
        { cnt: number; firstUserJson: string | null }
      >()

      for (let offset = 0; offset < rows.length; offset += SQL_SUMMARY_BATCH_SIZE) {
        const batchIds = rows
          .slice(offset, offset + SQL_SUMMARY_BATCH_SIZE)
          .map((r) => r.session_id)
        const placeholders = batchIds.map(() => '?').join(', ')
        const aggRows = await db.query<{
          session_id: string
          cnt: number | string
          first_user_json: string | null
        }>(
          `SELECT
             agg.session_id AS session_id,
             agg.cnt AS cnt,
             u.message_json AS first_user_json
           FROM (
             SELECT
               session_id,
               COUNT(*) AS cnt,
               MIN(CASE WHEN role = 'user' THEN seq ELSE NULL END) AS first_user_seq
             FROM ${messagesTable}
             WHERE session_id IN (${placeholders})
             GROUP BY session_id
           ) agg
           LEFT JOIN ${messagesTable} u
             ON u.session_id = agg.session_id AND u.seq = agg.first_user_seq`,
          batchIds,
        )
        for (const r of aggRows) {
          statsBySessionId.set(r.session_id, {
            cnt: Number(r.cnt ?? 0),
            firstUserJson: r.first_user_json ?? null,
          })
        }
      }

      const summaries: AgentSessionSummary[] = []
      for (const row of rows) {
        const envelope = JSON.parse(row.state_json) as PersistedSessionEnvelope
        const agg = statsBySessionId.get(row.session_id)
        let title = ''
        if (agg?.firstUserJson) {
          try {
            const firstUser = JSON.parse(agg.firstUserJson) as AgentMessage
            const text = (firstUser.content ?? '')
              .replace(ATTACHMENTS_BLOCK_PREFIX, '')
              .replace(/\s+/g, ' ')
              .trim()
            title = text.length > 60 ? text.slice(0, 60) : text
          } catch {
            title = ''
          }
        }
        summaries.push({
          sessionId: row.session_id,
          actorKey: row.actor_key,
          status: row.status as AgentSessionStatus,
          title,
          updatedAt: envelope.updatedAt,
          messageCount: agg?.cnt ?? 0,
        })
      }
      return summaries
    },

    async getArtifact(sessionId: string, uri: string): Promise<AgentOffloadedArtifact | null> {
      await ensureInit()
      const row = await db.first<{
        uri: string
        session_id: string
        tool_call_id: string
        tool_name: string
        content: string
        size_chars: number | string
        created_at: string
      }>(
        `SELECT uri, session_id, tool_call_id, tool_name, content, size_chars, created_at FROM ${artifactsTable} WHERE session_id = ? AND uri = ?`,
        [sessionId, uri],
      )
      if (!row) return null
      return {
        uri: row.uri,
        sessionId: row.session_id,
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        content: row.content,
        sizeChars: Number(row.size_chars),
        createdAt: row.created_at,
      }
    },

    async findSessionByRunId(actorKey: string, runId: string): Promise<AgentSession | null> {
      await ensureInit()
      const escapedRunKey = JSON.stringify(runId)
      const matchClause =
        resolvedDialect === 'postgres'
          ? 'POSITION(? IN state_json) > 0'
          : resolvedDialect === 'mysql'
            ? 'LOCATE(?, state_json) > 0'
            : 'INSTR(state_json, ?) > 0'
      const candidateRows = await db.query<{
        session_id: string
        actor_key: string
        status: string
        state_json: string
      }>(
        `SELECT session_id, actor_key, status, state_json
         FROM ${sessionsTable}
         WHERE actor_key = ? AND ${matchClause}
         ORDER BY updated_at_ms DESC
         LIMIT 20`,
        [actorKey, escapedRunKey],
      )
      for (const row of candidateRows) {
        try {
          const env = JSON.parse(row.state_json) as PersistedSessionEnvelope
          const runEventsMap = env.meta?.runEvents
          if (isPlainObject(runEventsMap) && isPlainObject(runEventsMap[runId])) {
            return await hydrateSession(row, { includeArtifacts: false })
          }
        } catch {
          // skip malformed row
        }
      }
      return null
    },

    async markRunCancelled(runId: string, actorKey: string, sessionId?: string): Promise<void> {
      await ensureInit()
      const nowMs = clock()
      const cutoffMs = nowMs - cancelledTtlMs
      const normalizedSessionId = sessionId ?? ''
      const upsertCancelSql =
        resolvedDialect === 'mysql'
          ? `INSERT INTO ${cancelledRunsTable} (actor_key, session_id, run_id, cancelled_at_ms)
             VALUES (?, ?, ?, ?) AS new_row
             ON DUPLICATE KEY UPDATE
               cancelled_at_ms = IF(${cancelledRunsTable}.actor_key = new_row.actor_key, new_row.cancelled_at_ms, ${cancelledRunsTable}.cancelled_at_ms)`
          : `INSERT INTO ${cancelledRunsTable} (actor_key, session_id, run_id, cancelled_at_ms)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (actor_key, session_id, run_id) DO UPDATE SET
               cancelled_at_ms = excluded.cancelled_at_ms`
      await runBatchOrSequential([
        {
          sql: upsertCancelSql,
          params: [actorKey, normalizedSessionId, runId, nowMs],
        },
        {
          sql: `DELETE FROM ${cancelledRunsTable} WHERE cancelled_at_ms < ? AND run_id <> ?`,
          params: [cutoffMs, runId],
        },
      ])
    },

    async isRunCancelled(
      runId: string,
      sessionId?: string,
      actorKey?: string,
    ): Promise<boolean> {
      await ensureInit()
      const conditions: string[] = ['run_id = ?']
      const params: unknown[] = [runId]
      if (sessionId !== undefined) {
        conditions.push('session_id = ?')
        params.push(sessionId)
      }
      if (actorKey !== undefined) {
        conditions.push('actor_key = ?')
        params.push(actorKey)
      }
      const row = await db.first<{ run_id: string }>(
        `SELECT run_id FROM ${cancelledRunsTable} WHERE ${conditions.join(' AND ')} LIMIT 1`,
        params,
      )
      return row !== null
    },

    async getCancelledRunActor(runId: string, actorKey?: string): Promise<string | null> {
      await ensureInit()
      if (actorKey !== undefined) {
        const own = await db.first<{ actor_key: string }>(
          `SELECT actor_key FROM ${cancelledRunsTable} WHERE run_id = ? AND actor_key = ? LIMIT 1`,
          [runId, actorKey],
        )
        if (own) return own.actor_key
      }
      const row = await db.first<{ actor_key: string }>(
        `SELECT actor_key FROM ${cancelledRunsTable} WHERE run_id = ? LIMIT 1`,
        [runId],
      )
      return row?.actor_key ?? null
    },
  }
}

// ---------------------------------------------------------------------------
// Agent Loop, Context Compaction & Safety Guardrails
// ---------------------------------------------------------------------------

export type AgentStopReason =
  | 'completed'
  | 'max_steps_exceeded'
  | 'max_cost_exceeded'
  | 'awaiting_approval'
  | 'cancelled'
  | 'error'
  | 'tool_loop_detected'

const AGENT_FAILURE_STOP_REASONS = new Set<string>([
  'max_steps_exceeded',
  'max_cost_exceeded',
  'budget_exceeded',
  'error',
  'tool_loop_detected',
])

const QA_UTM_SOURCE_VALUES = new Set(['qa', 'internal', 'playwright', 'patrol', 'synthetic'])

function urlHasQaSignal(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, 'https://example.invalid')
    for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
      const key = rawKey.trim().toLowerCase()
      const val = rawVal.trim().toLowerCase()
      if (key === 'internal' && val === '1') return true
      if (key === 'qa' && (val === '1' || val === 'true')) return true
      if (key === 'utm_source' && QA_UTM_SOURCE_VALUES.has(val)) return true
    }
  } catch {
    // ignore malformed URL
  }
  return false
}

export interface IsQaAgentRequestOptions {
  /**
   * Deployment environment (`'local' | 'sandbox' | 'production'`).
   * In `'production'`, unauthenticated QA headers/query/cookies are ignored so clients cannot
   * spoof QA flags to suppress production COGS accounting; a server-verified `qaAuthSecret`
   * header (`X-AISaaS-QA-Secret` / `X-QA-Auth-Secret`) is required.
   */
  environment?: 'local' | 'sandbox' | 'production' | string
  /** Server-configured shared secret required to authenticate QA traffic in production. */
  qaAuthSecret?: string
  /** Optional runtime env bindings (`ENVIRONMENT`, `AISAAS_QA_AUTH_SECRET`). */
  env?: Record<string, unknown>
}

/**
 * Detects whether an incoming agent HTTP request is QA / synthetic / internal traffic
 * (`X-AISaaS-QA: 1`, `X-Internal-QA: 1`, `X-Visitor-Id: qa-*`, `aisaas_qa=1` cookie,
 * or `?utm_source=qa` / `?internal=1` / `?qa=1` on request URL or Referer).
 *
 * When `options.environment === 'production'` (or `options.env?.ENVIRONMENT === 'production'`),
 * client-controlled QA headers/query/cookies are NOT trusted on their own; the request must
 * present a constant-time matching `X-AISaaS-QA-Secret` (or `X-QA-Auth-Secret`) header against
 * `options.qaAuthSecret` / `options.env?.AISAAS_QA_AUTH_SECRET`.
 */
export function isQaAgentRequest(request: Request, options?: IsQaAgentRequestOptions): boolean {
  const rawEnv =
    options?.environment ??
    (typeof options?.env?.ENVIRONMENT === 'string' ? options.env.ENVIRONMENT : undefined)
  const normalizedEnv = typeof rawEnv === 'string' ? rawEnv.trim().toLowerCase() : ''
  const isProduction = normalizedEnv === 'production' || normalizedEnv === 'prod'

  const expectedSecret = (
    options?.qaAuthSecret ??
    (typeof options?.env?.AISAAS_QA_AUTH_SECRET === 'string'
      ? options.env.AISAAS_QA_AUTH_SECRET
      : '')
  ).trim()
  const providedSecret = (
    request.headers.get('x-aisaas-qa-secret') ??
    request.headers.get('x-qa-auth-secret') ??
    ''
  ).trim()

  if (
    expectedSecret.length > 0 &&
    providedSecret.length > 0 &&
    timingSafeEqualString(providedSecret, expectedSecret)
  ) {
    return true
  }

  if (isProduction) {
    return false
  }

  const qaHeader = (
    request.headers.get('x-aisaas-qa') ??
    request.headers.get('x-internal-qa') ??
    ''
  )
    .trim()
    .toLowerCase()
  if (qaHeader === '1' || qaHeader === 'true') {
    return true
  }

  const visitorId = (request.headers.get('x-visitor-id') ?? '').trim().toLowerCase()
  if (visitorId.startsWith('qa-')) {
    return true
  }

  const cookie = request.headers.get('cookie')
  if (cookie && /(?:^|;\s*)aisaas_qa=1(?:;|$)/.test(cookie)) {
    return true
  }

  if (request.url && urlHasQaSignal(request.url)) {
    return true
  }

  const referer = request.headers.get('referer')
  if (referer && urlHasQaSignal(referer)) {
    return true
  }

  return false
}

export interface AgentRunResult {
  sessionId: string
  operationId: string
  stopReason: AgentStopReason
  cancelled?: boolean
  outputText: string
  lastMessage: AgentMessage | null
  messages: AgentMessage[]
  pendingToolCalls: AgentToolCall[]
  steps: number
  usage: {
    tokensIn: number
    tokensOut: number
    totalTokens: number
    costUsd: number
    costEstimated?: boolean
    pricingSource?: PricingSource
  }
  costEstimated?: boolean
  pricingSource?: PricingSource
  compactions: number
  offloadedArtifacts: string[]
}

export type AgentStreamEvent = (
  | {
      type: 'run_start'
      sessionId: string
      operationId: string
    }
  | {
      type: 'step_start'
      sessionId: string
      step: number
    }
  | {
      type: 'compaction'
      sessionId: string
      summarizedCount: number
      tokensBefore: number
      tokensAfter: number
    }
  | {
      type: 'text_delta'
      sessionId: string
      step: number
      text: string
    }
  | {
      type: 'tool_call_delta'
      sessionId: string
      step: number
      index: number
      toolCallId?: string
      name?: string
      argumentsDelta: string
    }
  | {
      type: 'turn_complete'
      sessionId: string
      step: number
      message: AgentMessage
      toolCalls: AgentToolCall[]
      usage: ModelTurnUsage
      target: ModelTarget
      usedFallback: boolean
    }
  | {
      type: 'tool_execution_start'
      sessionId: string
      step: number
      toolCall: AgentToolCall
    }
  | {
      type: 'tool_output_offloaded'
      sessionId: string
      toolCallId: string
      toolName: string
      uri: string
      totalChars: number
      omittedChars: number
    }
  | {
      type: 'tool_execution_end'
      sessionId: string
      step: number
      toolCallId: string
      toolName: string
      message: AgentMessage
      durationMs: number
      isError: boolean
      rejected?: boolean
      offloadedUri?: string
      exitCode?: number
      timedOut?: boolean
      cancelled?: boolean
      declined?: boolean
      declineReason?: string
    }
  | {
      type: 'tool_input_available'
      sessionId: string
      step: number
      toolCallId: string
      toolName: string
      args: unknown
    }
  | {
      type: 'tool_approval_requested'
      sessionId: string
      step: number
      toolCallId: string
      toolName: string
      args: unknown
      risk: AgentApprovalRisk
      reason?: string
      sessionAllowable: boolean
    }
  | {
      type: 'tool_output_delta'
      sessionId: string
      step: number
      toolCallId: string
      stream: 'stdout' | 'stderr'
      chunk: string
    }
  | {
      type: 'file_created'
      sessionId: string
      path: string
      name: string
      mimeType: string
      size: number
      toolCallId?: string
      downloadUrl: string
    }
  | {
      type: 'usage'
      sessionId: string
      step: number
      tokensIn: number
      tokensOut: number
      costUsd: number
      totalCostUsd: number
    }
  | {
      type: 'approval_required'
      sessionId: string
      pendingToolCalls: AgentToolCall[]
    }
  | {
      type: 'run_complete'
      sessionId: string
      result: AgentRunResult
    }
  | {
      type: 'run_end'
      sessionId: string
      operationId: string
      stopReason: AgentStopReason
      cancelled: boolean
      result?: AgentRunResult
    }
  | {
      type: 'error'
      sessionId: string
      code: string
      message: string
    }
) &
  AgentStreamEventEnvelope

/** SSE framing fields stamped by `createAgentSseResponse` (protocol v2). */
export interface AgentStreamEventEnvelope {
  runId?: string
  seq?: number
  ts?: string
}

export interface AgentFileSource {
  fs: AgentWorkspaceFS
  kind: 'workspace' | 'sandbox'
}

export interface AgentQuotaCheckContext {
  sessionId: string
  operationId: string
  actorKey: string
  feature: string
  session: AgentSession
  meta?: Record<string, unknown>
}

export interface AgentCompactorInput {
  sessionId: string
  messagesToSummarize: AgentMessage[]
  previousSummary?: string
}

export interface AgentOptions {
  router: AiRouter
  model: string
  healthKey?: string
  feature?: string
  systemPrompt?:
    | string
    | ((ctx: {
        sessionId: string
        actorKey: string
        meta?: Record<string, unknown>
      }) => Promise<string> | string)
  tools?: AgentTool<any>[]
  sessionStore?: AgentSessionStore
  maxSteps?: number
  maxCostUsd?: number
  temperature?: number
  maxTokens?: number
  // Context Governance:
  maxToolOutputChars?: number
  offloadArtifact?: (params: {
    sessionId: string
    toolCallId: string
    toolName: string
    content: string
  }) => Promise<{ uri: string }>
  /**
   * Automatically register `createArtifactReadTool()` (default `artifact_read`) when tools or
   * `offloadArtifact` are configured and no tool with that name is already registered.
   * Defaults to `true`.
   */
  autoRegisterArtifactReadTool?: boolean
  /**
   * Tool name referenced in `<tool_output_offloaded>` notices and used for auto-registration.
   * Defaults to `'artifact_read'`.
   */
  artifactReadToolName?: string
  maxContextTokens?: number
  compactTriggerRatio?: number
  compactTriggerTokens?: number
  preserveRecentMessages?: number
  estimateTokens?: (text: string) => number
  compactor?: (params: AgentCompactorInput) => Promise<string> | string
  // Commercial & Safety Guardrails:
  checkQuota?: (ctx: AgentQuotaCheckContext) => Promise<{ allowed: boolean; reason?: string }>
  now?: () => number
  // Protocol v2:
  /** Total `tool_output_delta` bytes streamed per tool call (default 64KB). */
  maxToolOutputDeltaBytes?: number
  /**
   * Path fragments that mark untrusted (user-uploaded) content. When a tool call whose arguments
   * reference one of these runs, session-scoped approval rules are suspended for the rest of the
   * run (prompt-injection guard). Default `['uploads/']`.
   */
  untrustedPathPrefixes?: string[]
  /** Workspace-relative directory diffed for `file_created` events (default `outputs`). */
  outputsDir?: string
  /**
   * Appended to the system prompt when the run has file sources (HTTP handlers with a workspace
   * fs / sandbox). Set `false` to disable. Default {@link DEFAULT_AGENT_OUTPUTS_PROMPT_HINT}.
   */
  outputsPromptHint?: string | false
}

export interface AgentRunRuntimeOverrides {
  router?: AiRouter
  model?: string
  sessionStore?: AgentSessionStore
  tools?: AgentTool<any>[]
  extraTools?: AgentTool<any>[]
  checkQuota?: AgentOptions['checkQuota']
  isQa?: boolean
  trafficClass?: UsageTrafficClass
  env?: Record<string, unknown>
  requestId?: string
  apiKey?: string | ((target: ModelTarget) => string)
  baseUrl?: string | ((target: ModelTarget) => string)
  onUsageCost?: (record: UsageCostRecord) => Promise<void> | void
}

export interface AgentRunInput extends AgentRunRuntimeOverrides {
  sessionId?: string
  actorKey?: string
  operationId?: string
  prompt?: string
  messages?: Array<Pick<AgentMessage, 'role' | 'content'> & Partial<AgentMessage>>
  systemPrompt?: string
  maxSteps?: number
  maxCostUsd?: number
  meta?: Record<string, unknown>
  signal?: AbortSignal
  /** File systems diffed under `outputs/` around tool calls to emit `file_created`. */
  fileSources?: AgentFileSource[]
  /** Lazy alternative to `fileSources` (resolved on first mutating tool batch). */
  resolveFileSources?: (opts?: { includeSandbox?: boolean }) => Promise<AgentFileSource[]> | AgentFileSource[]
  /** Base path for `file_created.downloadUrl` (`<base>/files/download?path=`). */
  filesBasePath?: string
  /** Optional hook called right before executing sandbox tools (e.g. lazy-mirror `uploads/` from R2). */
  beforeSandboxToolBatch?: () => Promise<void>
  /** Optional hook called after sandbox outputs have been persisted (e.g. destroy/pause ephemeral VM). */
  afterSandboxToolBatch?: () => Promise<void>
  /** Optional hook called once at the end of a run if any sandbox tool batch executed during the run. */
  afterSandboxRun?: () => Promise<void>
  /** Persist newly created sandbox `outputs/` files back into `workspace` FS (default `true`). */
  persistSandboxOutputsToWorkspace?: boolean
  /**
   * Truncate the existing session back to before the specified user message (`'last'` or a
   * specific user message `id`) and re-run the turn (reusing the original prompt if `prompt` is omitted).
   */
  regenerateFrom?: string
}

export interface AgentApprovalDecision {
  approved: boolean
  reason?: string
  /** `session` stores an allow rule for this tool in `session.meta.approvalRules`. */
  scope?: 'once' | 'session'
  /** Replacement arguments (re-validated against the tool schema). */
  editedArgs?: Record<string, unknown>
}

export interface AgentResumeApprovalInput extends AgentRunRuntimeOverrides {
  sessionId: string
  /** Legacy decision map. */
  approvals?: Record<string, AgentApprovalDecision>
  /** Protocol v2 decision map (takes precedence over `approvals` for the same id). */
  decisions?: Record<string, AgentApprovalDecision>
  actorKey?: string
  operationId?: string
  maxSteps?: number
  maxCostUsd?: number
  meta?: Record<string, unknown>
  signal?: AbortSignal
  fileSources?: AgentFileSource[]
  resolveFileSources?: (opts?: { includeSandbox?: boolean }) => Promise<AgentFileSource[]> | AgentFileSource[]
  filesBasePath?: string
  beforeSandboxToolBatch?: () => Promise<void>
  afterSandboxToolBatch?: () => Promise<void>
  afterSandboxRun?: () => Promise<void>
  persistSandboxOutputsToWorkspace?: boolean
}

interface NormalizedRegisteredTool {
  spec: AgentTool<any>
  definition: AgentToolDefinition
  zodSchema?: z.ZodTypeAny
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`
}

function stripContextSummaryWrapper(text: string): string {
  const trimmed = text.trim()
  const match = /^<context_summary>([\s\S]*)<\/context_summary>$/.exec(trimmed)
  return match ? match[1].trim() : trimmed
}

function wrapContextSummary(text: string): string {
  const inner = stripContextSummaryWrapper(text)
  return `<context_summary>\n${inner}\n</context_summary>`
}

function buildDeterministicContextSummary(
  params: AgentCompactorInput,
  maxSummaryChars: number,
): string {
  const lines: string[] = []
  if (params.previousSummary) {
    const prev = stripContextSummaryWrapper(params.previousSummary)
    if (prev) {
      lines.push(`Prior checkpoint:\n${prev.slice(0, Math.max(256, Math.floor(maxSummaryChars * 0.4)))}`)
    }
  }

  const perMsgCap = Math.max(
    80,
    Math.min(
      320,
      Math.floor((maxSummaryChars * 0.6) / Math.max(1, params.messagesToSummarize.length)),
    ),
  )

  lines.push(`Compacted turns (${params.messagesToSummarize.length} messages):`)
  for (const msg of params.messagesToSummarize) {
    const artifactUris: string[] = []
    const uriRegex = /<tool_output_offloaded\s+uri="([^"]+)"/g
    let m = uriRegex.exec(msg.content)
    while (m !== null) {
      artifactUris.push(m[1])
      m = uriRegex.exec(msg.content)
    }

    const cleanSnippet = msg.content.replace(/\s+/g, ' ').trim().slice(0, perMsgCap)
    const suffix = msg.content.length > perMsgCap ? '...' : ''

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const callsLabel = msg.toolCalls.map((tc) => `${tc.name}(${tc.id})`).join(', ')
      lines.push(
        `- [assistant -> tools: ${callsLabel}]${cleanSnippet ? ` ${cleanSnippet}${suffix}` : ''}`,
      )
    } else if (msg.role === 'tool') {
      const uriNote = artifactUris.length > 0 ? ` [artifacts: ${artifactUris.join(', ')}]` : ''
      lines.push(`- [tool:${msg.name ?? msg.toolCallId ?? 'unknown'}]${uriNote} ${cleanSnippet}${suffix}`)
    } else {
      lines.push(`- [${msg.role}] ${cleanSnippet}${suffix}`)
    }
  }

  const joined = lines.join('\n')
  return joined.length > maxSummaryChars ? `${joined.slice(0, maxSummaryChars)}...` : joined
}

/**
 * Finds a safe turn boundary index `cutoff` (`1 <= cutoff < messages.length`) so we NEVER leave an
 * orphaned `role: 'tool'` message at the start of the preserved recent messages tail.
 */
function findSafeCompactionCutoff(
  uncompacted: AgentMessage[],
  preserveRecentCount: number,
  targetRemainingTokens: number,
  tokenEstimator: (text: string) => number,
): number {
  if (uncompacted.length <= 1) return 0

  // Collect all valid turn-start indices > 0 (never starting on a `tool` message)
  const validStarts: number[] = []
  for (let i = 1; i < uncompacted.length; i++) {
    if (uncompacted[i].role !== 'tool') {
      validStarts.push(i)
    }
  }
  if (validStarts.length === 0) {
    return 0
  }

  const desiredStart = Math.max(1, uncompacted.length - Math.max(1, preserveRecentCount))
  // Pick largest validStart <= desiredStart; if none, pick the first validStart
  let chosen = validStarts[0]
  for (const idx of validStarts) {
    if (idx <= desiredStart) {
      chosen = idx
    } else {
      break
    }
  }

  // If the preserved tail alone still exceeds targetRemainingTokens and there are newer valid boundaries,
  // advance `chosen` so compaction actually brings context under budget while keeping at least the latest turn.
  const estimateSlice = (startIdx: number): number => {
    let sum = 0
    for (let i = startIdx; i < uncompacted.length; i++) {
      sum += estimateMessageTokens(uncompacted[i], tokenEstimator)
    }
    return sum
  }

  if (estimateSlice(chosen) > targetRemainingTokens) {
    for (const idx of validStarts) {
      if (idx > chosen) {
        chosen = idx
        if (estimateSlice(chosen) <= targetRemainingTokens) {
          break
        }
      }
    }
  }

  return chosen
}

const PRICING_SOURCE_PRECEDENCE: Record<PricingSource, number> = {
  gateway: 1,
  configured: 2,
  builtin: 3,
  fallback: 4,
  unpriced: 5,
}

function assertSessionOwnership(
  session: AgentSession,
  callerActorKey?: string,
  opts?: { allowAdminBypass?: boolean },
): void {
  if (opts?.allowAdminBypass === true) {
    return
  }
  const caller = callerActorKey?.trim()
  const owner = session.actorKey?.trim()
  if (!caller || !owner || owner !== caller) {
    throw new AisaasError('FORBIDDEN', 'Session belongs to another actor', {
      status: 403,
      details: { code: 'SESSION_FORBIDDEN', sessionId: session.id },
    })
  }
}

function assertRunOwnership(
  runActorKey: string,
  callerActorKey?: string,
  runId?: string,
  opts?: { allowAdminBypass?: boolean },
): void {
  if (opts?.allowAdminBypass === true) {
    return
  }
  const caller = callerActorKey?.trim()
  const owner = runActorKey?.trim()
  if (!caller || !owner || owner !== caller) {
    throw new AisaasError('FORBIDDEN', 'Run belongs to another actor', {
      status: 403,
      details: { code: 'RUN_FORBIDDEN', ...(runId ? { runId } : {}) },
    })
  }
}

function createCompositeAbortController(signals: Array<AbortSignal | undefined>): {
  controller: AbortController
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const listeners: Array<{ signal: AbortSignal; fn: () => void }> = []
  for (const sig of signals) {
    if (!sig) continue
    if (sig.aborted) {
      if (!controller.signal.aborted) {
        controller.abort(sig.reason)
      }
      continue
    }
    const fn = () => {
      if (!controller.signal.aborted) {
        controller.abort(sig.reason)
      }
    }
    sig.addEventListener('abort', fn, { once: true })
    listeners.push({ signal: sig, fn })
  }
  const cleanup = () => {
    for (const { signal, fn } of listeners) {
      signal.removeEventListener('abort', fn)
    }
    listeners.length = 0
  }
  return { controller, signal: controller.signal, cleanup }
}

function parseLastEventIdSeq(raw: string | null | undefined): number {
  if (!raw) return 0
  const trimmed = raw.trim()
  if (!trimmed) return 0
  const colonIdx = trimmed.lastIndexOf(':')
  const seqPart = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed
  if (!/^\d+$/.test(seqPart)) return 0
  const parsed = Number.parseInt(seqPart, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function summarizeToolRecordOutput(rawOutput: unknown): unknown {
  if (rawOutput === undefined) return undefined
  if (typeof rawOutput === 'string') {
    return rawOutput.length > MAX_TOOL_EXECUTION_RECORD_OUTPUT_CHARS
      ? `${rawOutput.slice(0, MAX_TOOL_EXECUTION_RECORD_OUTPUT_CHARS)}...[truncated]`
      : rawOutput
  }
  try {
    const serialized = JSON.stringify(rawOutput)
    if (serialized && serialized.length <= MAX_TOOL_EXECUTION_RECORD_OUTPUT_CHARS) {
      return rawOutput
    }
    if (serialized) {
      return `${serialized.slice(0, MAX_TOOL_EXECUTION_RECORD_OUTPUT_CHARS)}...[truncated]`
    }
  } catch {
    return String(rawOutput).slice(0, MAX_TOOL_EXECUTION_RECORD_OUTPUT_CHARS)
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Protocol v2 helpers (approval risk, tool output streaming, outputs diff)
// ---------------------------------------------------------------------------

const READ_ONLY_TOOL_NAMES = new Set(['fs_read', 'fs_list', 'fs_stat'])
const deltaEncoder = new TextEncoder()
const deltaDecoder = new TextDecoder()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeApprovalRequirement(raw: unknown): AgentApprovalRequirementDetails {
  if (isPlainObject(raw)) {
    const risk =
      raw.risk === 'low' || raw.risk === 'medium' || raw.risk === 'high' ? raw.risk : undefined
    return {
      required: Boolean(raw.required),
      ...(risk ? { risk } : {}),
      ...(typeof raw.reason === 'string' && raw.reason ? { reason: raw.reason } : {}),
    }
  }
  return { required: Boolean(raw) }
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeUntrustedPathCandidate(raw: string): string {
  let unified = raw.trim().replaceAll('\\', '/').replace(/\/+/g, '/')
  if (unified === '/workspace') {
    unified = ''
  } else if (unified.startsWith('/workspace/')) {
    unified = unified.slice('/workspace/'.length)
  }
  const cleanSegments = unified
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')
  if (cleanSegments[0] === 'workspace' && raw.trim().replaceAll('\\', '/').startsWith('/')) {
    cleanSegments.shift()
  }
  return cleanSegments.join('/')
}

function argStringTouchesUntrustedDir(rawArg: string, normalizedDir: string): boolean {
  if (!normalizedDir) return false
  const norm = normalizeUntrustedPathCandidate(rawArg)
  if (norm === normalizedDir || norm.startsWith(`${normalizedDir}/`)) {
    return true
  }
  const unified = rawArg.replaceAll('\\', '/').replace(/\/+/g, '/')
  const segmentPattern = new RegExp(
    `(?:^|[\\s'"=\`:;|&()<>])(?:\\/)?(?:\\.\\/)*(?:workspace\\/)?${escapeRegExpLiteral(normalizedDir)}(?=$|[\\/\\s'"\`:;|&()<>])`,
  )
  return segmentPattern.test(unified)
}

function collectArgStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4) return
  if (typeof value === 'string') {
    out.push(value)
  } else if (Array.isArray(value)) {
    for (const v of value) collectArgStrings(v, out, depth + 1)
  } else if (isPlainObject(value)) {
    for (const v of Object.values(value)) collectArgStrings(v, out, depth + 1)
  }
}

function extractToolExecMeta(raw: unknown): {
  exitCode?: number
  timedOut?: boolean
  cancelled?: boolean
  terminalError?: boolean
} {
  if (!isPlainObject(raw)) return {}
  const exitCode =
    typeof raw.exit_code === 'number'
      ? raw.exit_code
      : typeof raw.exitCode === 'number'
        ? raw.exitCode
        : undefined
  const timedOut =
    typeof raw.timed_out === 'boolean'
      ? raw.timed_out
      : typeof raw.timedOut === 'boolean'
        ? raw.timedOut
        : undefined
  const cancelled =
    typeof raw.cancelled === 'boolean'
      ? raw.cancelled
      : typeof raw.canceled === 'boolean'
        ? raw.canceled
        : undefined
  const rawStatus = typeof raw.status === 'string' ? raw.status : undefined
  const terminalError =
    raw.exit_code === null ||
    raw.exitCode === null ||
    rawStatus === 'incomplete' ||
    rawStatus === 'protocol_error'
      ? true
      : undefined
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(timedOut !== undefined ? { timedOut } : {}),
    ...(cancelled !== undefined ? { cancelled } : {}),
    ...(terminalError ? { terminalError: true } : {}),
  }
}

function jsonValueMatchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isPlainObject(value)
    case 'null':
      return value === null
    default:
      return true
  }
}

/** Minimal JSON-schema check (required / additionalProperties / property types) for edited args. */
function validateArgsAgainstJsonSchema(
  schema: JsonSchemaObject,
  args: Record<string, unknown>,
): string[] {
  const issues: string[] = []
  const properties = isPlainObject(schema.properties)
    ? (schema.properties as Record<string, unknown>)
    : {}
  const required = Array.isArray(schema.required) ? (schema.required as unknown[]) : []
  for (const key of required) {
    if (typeof key === 'string' && args[key] === undefined) {
      issues.push(`Missing required property "${key}"`)
    }
  }
  for (const [key, value] of Object.entries(args)) {
    const propSchema = properties[key]
    if (propSchema === undefined) {
      if (schema.additionalProperties === false) {
        issues.push(`Unknown property "${key}"`)
      }
      continue
    }
    if (!isPlainObject(propSchema) || value === undefined) continue
    const rawType = propSchema.type
    const types = Array.isArray(rawType) ? rawType : typeof rawType === 'string' ? [rawType] : []
    if (types.length > 0 && !types.some((t) => typeof t === 'string' && jsonValueMatchesType(value, t))) {
      issues.push(`Property "${key}" must be of type ${types.join(' | ')}`)
    }
  }
  return issues
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

function guessMimeType(path: string, statContentType?: string): string {
  const fromStat = statContentType?.split(';')[0]?.trim().toLowerCase()
  if (fromStat && fromStat !== 'application/octet-stream') return fromStat
  const dotIdx = path.lastIndexOf('.')
  const ext = dotIdx > path.lastIndexOf('/') ? path.slice(dotIdx).toLowerCase() : ''
  return (ext && EXTENSION_MIME_TYPES[ext]) || fromStat || 'application/octet-stream'
}

function buildFileDownloadUrl(basePath: string, path: string): string {
  return `${basePath}/files/download?path=${encodeURIComponent(path)}`
}

class ToolOutputDeltaThrottler {
  private segments: Array<{ stream: 'stdout' | 'stderr'; text: string }> = []
  private bufferedBytes = 0
  private emittedBytes = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private capped = false

  constructor(
    private readonly onFlush: (stream: 'stdout' | 'stderr', chunk: string) => void,
    private readonly maxBytes: number,
  ) {}

  push(stream: 'stdout' | 'stderr', rawChunk: string): void {
    if (this.closed || this.capped || !rawChunk) return
    let chunk = rawChunk
    let bytes = deltaEncoder.encode(chunk).byteLength
    const remaining = this.maxBytes - this.emittedBytes - this.bufferedBytes
    if (bytes > remaining) {
      chunk =
        remaining > 0
          ? deltaDecoder.decode(deltaEncoder.encode(chunk).slice(0, remaining)).replace(/\uFFFD$/, '')
          : ''
      bytes = deltaEncoder.encode(chunk).byteLength
      this.capped = true
    }
    if (chunk) this.append(stream, chunk, bytes)
    if (this.capped) {
      this.append(stream, '\n[output truncated]\n', 0)
      this.flush()
      return
    }
    if (this.bufferedBytes >= TOOL_OUTPUT_DELTA_FLUSH_BYTES) {
      this.flush()
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null
        this.flush()
      }, TOOL_OUTPUT_DELTA_FLUSH_MS)
    }
  }

  private append(stream: 'stdout' | 'stderr', text: string, bytes: number): void {
    const last = this.segments[this.segments.length - 1]
    if (last && last.stream === stream) {
      last.text += text
    } else {
      this.segments.push({ stream, text })
    }
    this.bufferedBytes += bytes
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const segments = this.segments
    this.segments = []
    this.emittedBytes += this.bufferedBytes
    this.bufferedBytes = 0
    for (const seg of segments) {
      if (seg.text) this.onFlush(seg.stream, seg.text)
    }
  }

  close(): void {
    if (this.closed) return
    this.flush()
    this.closed = true
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.segments = []
    this.closed = true
  }
}

interface ToolEventChannel {
  queue: AgentStreamEvent[]
  wake: (() => void) | null
  throttlers: Map<string, ToolOutputDeltaThrottler>
}

function createToolEventChannel(): ToolEventChannel {
  return { queue: [], wake: null, throttlers: new Map() }
}

function pushToolEvent(channel: ToolEventChannel, event: AgentStreamEvent): void {
  channel.queue.push(event)
  const wake = channel.wake
  channel.wake = null
  wake?.()
}

interface AgentFileTracking {
  getSources: (opts?: { includeSandbox?: boolean }) => Promise<AgentFileSource[]>
  basePath: string
  beforeSandboxToolBatch?: () => Promise<void>
  afterSandboxToolBatch?: () => Promise<void>
  afterSandboxRun?: () => Promise<void>
  markSandboxUsed: () => void
  wasSandboxUsed: () => boolean
  persistSandboxOutputsToWorkspace: boolean
}

function isSandboxToolName(name: string): boolean {
  return name === 'bash_exec' || name.startsWith('sandbox_')
}

function createFileTracking(input: {
  fileSources?: AgentFileSource[]
  resolveFileSources?: (opts?: { includeSandbox?: boolean }) => Promise<AgentFileSource[]> | AgentFileSource[]
  filesBasePath?: string
  beforeSandboxToolBatch?: () => Promise<void>
  afterSandboxToolBatch?: () => Promise<void>
  afterSandboxRun?: () => Promise<void>
  persistSandboxOutputsToWorkspace?: boolean
}): AgentFileTracking | undefined {
  if (!input.fileSources && !input.resolveFileSources && !input.afterSandboxRun) return undefined
  let cachedWorkspaceOnly: Promise<AgentFileSource[]> | null = null
  let cachedWithSandbox: Promise<AgentFileSource[]> | null = null
  let sandboxUsedInRun = false
  return {
    basePath: (input.filesBasePath ?? '').trim().replace(/\/+$/, ''),
    beforeSandboxToolBatch: input.beforeSandboxToolBatch,
    markSandboxUsed: () => {
      sandboxUsedInRun = true
    },
    wasSandboxUsed: () => sandboxUsedInRun,
    afterSandboxToolBatch: input.afterSandboxToolBatch
      ? async () => {
          try {
            await input.afterSandboxToolBatch!()
          } finally {
            cachedWithSandbox = null
          }
        }
      : undefined,
    afterSandboxRun: input.afterSandboxRun
      ? async () => {
          try {
            await input.afterSandboxRun!()
          } finally {
            cachedWithSandbox = null
          }
        }
      : undefined,
    persistSandboxOutputsToWorkspace: input.persistSandboxOutputsToWorkspace !== false,
    getSources: (opts?: { includeSandbox?: boolean }) => {
      const includeSandbox = opts?.includeSandbox ?? true
      if (input.fileSources) {
        return Promise.resolve(
          includeSandbox
            ? input.fileSources
            : input.fileSources.filter((s) => s.kind !== 'sandbox'),
        )
      }
      if (includeSandbox) {
        if (!cachedWithSandbox) {
          cachedWithSandbox = Promise.resolve()
            .then(() => input.resolveFileSources?.({ includeSandbox: true }) ?? [])
            .catch(() => [])
        }
        return cachedWithSandbox
      }
      if (!cachedWorkspaceOnly) {
        cachedWorkspaceOnly = Promise.resolve()
          .then(() => input.resolveFileSources?.({ includeSandbox: false }) ?? [])
          .then((list) => list.filter((s) => s.kind !== 'sandbox'))
          .catch(() => [])
      }
      return cachedWorkspaceOnly
    },
  }
}

type ToolBatchEntry =
  | {
      tc: AgentToolCall
      kind: 'execute'
      registered: NormalizedRegisteredTool
      parsedArgs: unknown
      ctx: AgentToolContext
    }
  | { tc: AgentToolCall; kind: 'error'; errorPayload: Record<string, unknown> }
  | { tc: AgentToolCall; kind: 'declined'; reason?: string }

const UNTRUSTED_CONTEXT_META_KEY = 'untrustedContext'
export const RESERVED_AGENT_META_KEYS = [
  'approvalRules',
  'approvalAudit',
  'untrustedContext',
  'runEvents',
  'cancelledRuns',
  'isQa',
  'is_qa',
  'toolExecutionRecords',
] as const

function parseMcpCallToolScope(args: unknown): { server: string; tool: string } | null {
  if (!isPlainObject(args)) return null
  let server = typeof args.server === 'string' ? args.server.trim() : ''
  let tool = typeof args.tool === 'string' ? args.tool.trim() : ''
  if (tool.includes('__')) {
    const idx = tool.indexOf('__')
    const prefix = tool.slice(0, idx)
    const rest = tool.slice(idx + 2)
    if (!server || server === prefix) {
      server = prefix
      tool = rest
    }
  }
  if (!server || !tool) return null
  return { server, tool }
}

function buildStructuredJsonOffloadPreview(
  rawOutput: unknown,
  serialized: string,
  maxPreviewChars: number,
): string | null {
  let parsed: unknown = undefined
  if (isPlainObject(rawOutput) || Array.isArray(rawOutput)) {
    parsed = rawOutput
  } else {
    const firstChar = serialized.trimStart()[0]
    if (firstChar === '{' || firstChar === '[') {
      try {
        parsed = JSON.parse(serialized)
      } catch {
        parsed = undefined
      }
    }
  }
  if (!isPlainObject(parsed) && !Array.isArray(parsed)) {
    return null
  }

  const sampleBudget = Math.max(128, Math.floor(maxPreviewChars * 0.35))
  const headSample = serialized.slice(0, sampleBudget)
  const tailSample = serialized.length > sampleBudget ? serialized.slice(-sampleBudget) : ''

  if (Array.isArray(parsed)) {
    const firstObj = parsed.find((it) => isPlainObject(it)) as Record<string, unknown> | undefined
    const itemKeys = firstObj ? Object.keys(firstObj).slice(0, 20) : []
    const lines = [
      `JSON Summary: type=array, length=${parsed.length}${itemKeys.length > 0 ? `, item_keys=[${itemKeys.join(', ')}]` : ''}`,
      `Head sample:\n${headSample}`,
      ...(tailSample ? [`Tail sample:\n${tailSample}`] : []),
    ]
    return lines.join('\n')
  }

  const allKeys = Object.keys(parsed)
  const shownKeys = allKeys.slice(0, 30)
  const arrayLengths: Record<string, number> = {}
  for (const key of allKeys) {
    const val = parsed[key]
    if (Array.isArray(val)) {
      arrayLengths[key] = val.length
    }
  }
  const arrayPairs = Object.entries(arrayLengths)
    .slice(0, 20)
    .map(([k, len]) => `${k}:${len}`)
  const lines = [
    `JSON Summary: type=object, top_level_keys(${allKeys.length})=[${shownKeys.join(', ')}${allKeys.length > shownKeys.length ? ', ...' : ''}]${arrayPairs.length > 0 ? `, array_lengths={${arrayPairs.join(', ')}}` : ''}`,
    `Head sample:\n${headSample}`,
    ...(tailSample ? [`Tail sample:\n${tailSample}`] : []),
  ]
  return lines.join('\n')
}

export interface AgentInstance {
  readonly sessionStore: AgentSessionStore
  readonly tools: ReadonlyMap<string, AgentTool<any>>
  readonly router?: AiRouter
  readonly healthKey?: string
  run(input: AgentRunInput): Promise<AgentRunResult>
  stream(input: AgentRunInput): AsyncGenerator<AgentStreamEvent, AgentRunResult, void>
  resumeApproval(input: AgentResumeApprovalInput): Promise<AgentRunResult>
  streamResumeApproval(
    input: AgentResumeApprovalInput,
  ): AsyncGenerator<AgentStreamEvent, AgentRunResult, void>
  getSession(sessionId: string, actorKey?: string): Promise<AgentSession | null>
  deleteSession(sessionId: string): Promise<boolean>
}

export class StatefulAgent implements AgentInstance {
  readonly sessionStore: AgentSessionStore
  readonly tools: ReadonlyMap<string, AgentTool<any>>
  readonly router: AiRouter
  readonly healthKey: string

  private readonly normalizedTools = new Map<string, NormalizedRegisteredTool>()
  private readonly feature: string
  private readonly defaultMaxSteps: number
  private readonly defaultMaxCostUsd: number
  private readonly maxToolOutputChars: number
  private readonly artifactReadToolName: string
  private readonly maxContextTokens: number
  private readonly compactTriggerTokens: number
  private readonly preserveRecentMessages: number
  private readonly tokenEstimator: (text: string) => number
  private readonly now: () => number
  private readonly maxToolOutputDeltaBytes: number
  private readonly untrustedPathPrefixes: string[]
  private readonly outputsDir: string

  constructor(private readonly options: AgentOptions) {
    this.sessionStore = options.sessionStore ?? createMemoryAgentSessionStore()
    this.router = options.router
    this.feature = options.feature ?? 'agent'
    this.healthKey = options.healthKey ?? `agent:${this.feature}`
    this.defaultMaxSteps = options.maxSteps ?? DEFAULT_AGENT_MAX_STEPS
    this.defaultMaxCostUsd = options.maxCostUsd ?? DEFAULT_AGENT_MAX_COST_USD
    this.maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS
    this.artifactReadToolName = options.artifactReadToolName ?? DEFAULT_ARTIFACT_READ_TOOL_NAME
    this.maxContextTokens = options.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS
    const ratio = options.compactTriggerRatio ?? DEFAULT_COMPACT_TRIGGER_RATIO
    this.compactTriggerTokens =
      options.compactTriggerTokens ?? Math.max(1, Math.floor(this.maxContextTokens * ratio))
    this.preserveRecentMessages =
      options.preserveRecentMessages ?? DEFAULT_PRESERVE_RECENT_MESSAGES
    this.tokenEstimator = options.estimateTokens ?? estimateTokens
    this.now = options.now ?? (() => Date.now())
    this.maxToolOutputDeltaBytes = Math.max(
      1,
      Math.floor(options.maxToolOutputDeltaBytes ?? DEFAULT_AGENT_MAX_TOOL_OUTPUT_DELTA_BYTES),
    )
    this.untrustedPathPrefixes = (options.untrustedPathPrefixes ?? [`${DEFAULT_AGENT_UPLOAD_DIR}/`])
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
    this.outputsDir = normalizeWorkspacePath(options.outputsDir ?? DEFAULT_AGENT_OUTPUTS_DIR)

    const publicTools = new Map<string, AgentTool<any>>()
    const registerTool = (tool: AgentTool<any>): void => {
      defineAgentTool(tool)
      if (this.normalizedTools.has(tool.name)) {
        throw new AisaasError('VALIDATION_ERROR', `Duplicate agent tool name "${tool.name}"`)
      }
      publicTools.set(tool.name, tool)
      this.normalizedTools.set(tool.name, {
        spec: tool,
        definition: {
          name: tool.name,
          description: tool.description,
          parameters: toToolParametersJsonSchema(tool.parameters),
        },
        ...(isZodSchema(tool.parameters) ? { zodSchema: tool.parameters } : {}),
      })
    }

    for (const tool of options.tools ?? []) {
      registerTool(tool)
    }

    const shouldAutoRegisterArtifactRead =
      options.autoRegisterArtifactReadTool !== false &&
      (publicTools.size > 0 ||
        Boolean(options.offloadArtifact) ||
        options.autoRegisterArtifactReadTool === true)

    if (shouldAutoRegisterArtifactRead && !this.normalizedTools.has(this.artifactReadToolName)) {
      const safeAutoReadMaxChars = Math.min(
        DEFAULT_ARTIFACT_READ_MAX_CHARS,
        Math.max(1, Math.floor(this.maxToolOutputChars * 0.5)),
      )
      registerTool(
        createArtifactReadTool({
          name: this.artifactReadToolName,
          maxReadChars: safeAutoReadMaxChars,
        }),
      )
    }

    this.tools = publicTools
  }

  async getSession(
    sessionId: string,
    actorKey?: string,
    opts?: { allowAdminBypass?: boolean },
  ): Promise<AgentSession | null> {
    const session = await this.sessionStore.get(sessionId)
    if (session && actorKey !== undefined) {
      assertSessionOwnership(session, actorKey, opts)
    }
    return session
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return this.sessionStore.delete(sessionId)
  }

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    let finalResult: AgentRunResult | undefined
    const gen = this.executeRunLoop(input, false)
    while (true) {
      const next = await gen.next()
      if (next.done) {
        finalResult = next.value
        break
      }
    }
    return finalResult!
  }

  async *stream(input: AgentRunInput): AsyncGenerator<AgentStreamEvent, AgentRunResult, void> {
    return yield* this.executeRunLoop(input, true)
  }

  async resumeApproval(input: AgentResumeApprovalInput): Promise<AgentRunResult> {
    let finalResult: AgentRunResult | undefined
    const gen = this.executeResumeApprovalLoop(input, false)
    while (true) {
      const next = await gen.next()
      if (next.done) {
        finalResult = next.value
        break
      }
    }
    return finalResult!
  }

  async *streamResumeApproval(
    input: AgentResumeApprovalInput,
  ): AsyncGenerator<AgentStreamEvent, AgentRunResult, void> {
    return yield* this.executeResumeApprovalLoop(input, true)
  }

  private createMessage(params: {
    role: AgentMessageRole
    content: string
    toolCalls?: AgentToolCall[]
    toolCallId?: string
    name?: string
    meta?: Record<string, unknown>
    id?: string
    createdAt?: string
  }): AgentMessage {
    const msg: AgentMessage = {
      id: params.id || makeId('msg'),
      role: params.role,
      content: params.content,
      ...(params.toolCalls && params.toolCalls.length > 0 ? { toolCalls: params.toolCalls } : {}),
      ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
      ...(params.name !== undefined ? { name: params.name } : {}),
      createdAt: params.createdAt || new Date(this.now()).toISOString(),
      ...(params.meta !== undefined ? { meta: params.meta } : {}),
    }
    msg.tokensEstimate = estimateMessageTokens(msg, this.tokenEstimator)
    return msg
  }

  private async resolveSystemMessage(params: {
    sessionId: string
    actorKey: string
    overrideSystemPrompt?: string
    meta?: Record<string, unknown>
    filesEnabled?: boolean
  }): Promise<AgentMessage | null> {
    let promptText: string | undefined = params.overrideSystemPrompt
    if (promptText === undefined && this.options.systemPrompt !== undefined) {
      promptText =
        typeof this.options.systemPrompt === 'function'
          ? await this.options.systemPrompt({
              sessionId: params.sessionId,
              actorKey: params.actorKey,
              ...(params.meta ? { meta: params.meta } : {}),
            })
          : this.options.systemPrompt
    }
    const hint =
      params.filesEnabled && this.options.outputsPromptHint !== false
        ? (this.options.outputsPromptHint ?? DEFAULT_AGENT_OUTPUTS_PROMPT_HINT).trim()
        : ''
    if (hint && !(promptText ?? '').includes(hint)) {
      promptText = promptText && promptText.trim().length > 0 ? `${promptText}\n\n${hint}` : hint
    }
    if (!promptText || promptText.trim().length === 0) {
      return null
    }
    return this.createMessage({
      id: 'msg_system_prompt',
      role: 'system',
      content: promptText,
    })
  }

  private buildActivePromptMessages(
    session: AgentSession,
    systemMessage: AgentMessage | null,
  ): AgentMessage[] {
    const startIdx = session.compaction ? session.compaction.summarizedThroughIndex : 0
    const uncompacted = session.messages.slice(startIdx)
    const active: AgentMessage[] = []
    if (systemMessage) {
      active.push(systemMessage)
    }
    if (session.compaction) {
      active.push(session.compaction.summaryMessage)
    }
    active.push(...uncompacted)
    return active
  }

  private resolveToolRegistryForRun(
    overrides?: Pick<AgentRunRuntimeOverrides, 'tools' | 'extraTools'>,
  ): Map<string, NormalizedRegisteredTool> {
    if (!overrides?.tools && (!overrides?.extraTools || overrides.extraTools.length === 0)) {
      return this.normalizedTools
    }
    const merged = new Map<string, NormalizedRegisteredTool>()
    const registerOne = (tool: AgentTool<any>) => {
      defineAgentTool(tool)
      merged.set(tool.name, {
        spec: tool,
        definition: {
          name: tool.name,
          description: tool.description,
          parameters: toToolParametersJsonSchema(tool.parameters),
        },
        ...(isZodSchema(tool.parameters) ? { zodSchema: tool.parameters } : {}),
      })
    }
    if (overrides.tools) {
      for (const t of overrides.tools) registerOne(t)
    } else {
      for (const [k, v] of this.normalizedTools.entries()) merged.set(k, v)
    }
    if (overrides.extraTools) {
      for (const t of overrides.extraTools) registerOne(t)
    }
    if (
      this.options.autoRegisterArtifactReadTool !== false &&
      merged.size > 0 &&
      !merged.has(this.artifactReadToolName)
    ) {
      const safeAutoReadMaxChars = Math.min(
        DEFAULT_ARTIFACT_READ_MAX_CHARS,
        Math.max(1, Math.floor(this.maxToolOutputChars * 0.5)),
      )
      registerOne(
        createArtifactReadTool({
          name: this.artifactReadToolName,
          maxReadChars: safeAutoReadMaxChars,
        }),
      )
    }
    return merged
  }

  private estimatePromptTokens(
    messages: AgentMessage[],
    toolDefinitions?: readonly AgentToolDefinition[],
  ): number {
    const effectiveTools =
      toolDefinitions ?? [...this.normalizedTools.values()].map((t) => t.definition)
    return estimatePromptTokens(messages, this.tokenEstimator, effectiveTools)
  }

  private async maybeCompactSession(
    session: AgentSession,
    systemMessage: AgentMessage | null,
    opts?: {
      sessionStore?: AgentSessionStore
      toolDefinitions?: readonly AgentToolDefinition[]
    },
  ): Promise<{
    compacted: boolean
    summarizedCount: number
    tokensBefore: number
    tokensAfter: number
  }> {
    const store = opts?.sessionStore ?? this.sessionStore
    const toolDefs = opts?.toolDefinitions
    const activeBefore = this.buildActivePromptMessages(session, systemMessage)
    const tokensBefore = this.estimatePromptTokens(activeBefore, toolDefs)
    if (tokensBefore <= this.compactTriggerTokens) {
      return { compacted: false, summarizedCount: 0, tokensBefore, tokensAfter: tokensBefore }
    }

    const startIdx = session.compaction ? session.compaction.summarizedThroughIndex : 0
    const uncompacted = session.messages.slice(startIdx)
    const systemTokens = systemMessage
      ? estimateMessageTokens(systemMessage, this.tokenEstimator)
      : 0
    const toolTokens = Math.min(
      Math.floor(this.compactTriggerTokens * 0.5),
      estimateToolDefinitionsTokens(
        toolDefs ?? [...this.normalizedTools.values()].map((t) => t.definition),
        this.tokenEstimator,
      ),
    )
    const maxSummaryTokensBudget = Math.max(32, Math.floor(this.compactTriggerTokens * 0.25))
    const targetRemainingTokens = Math.max(
      16,
      this.compactTriggerTokens - systemTokens - toolTokens - maxSummaryTokensBudget,
    )

    const cutoff = findSafeCompactionCutoff(
      uncompacted,
      this.preserveRecentMessages,
      targetRemainingTokens,
      this.tokenEstimator,
    )
    if (cutoff <= 0) {
      return { compacted: false, summarizedCount: 0, tokensBefore, tokensAfter: tokensBefore }
    }

    const messagesToSummarize = uncompacted.slice(0, cutoff)
    const previousSummary = session.compaction?.summaryMessage.content

    let rawSummary: string
    if (this.options.compactor) {
      rawSummary = await this.options.compactor({
        sessionId: session.id,
        messagesToSummarize,
        ...(previousSummary !== undefined ? { previousSummary } : {}),
      })
    } else {
      const maxSummaryChars = Math.max(256, maxSummaryTokensBudget * 3)
      rawSummary = buildDeterministicContextSummary(
        {
          sessionId: session.id,
          messagesToSummarize,
          ...(previousSummary !== undefined ? { previousSummary } : {}),
        },
        maxSummaryChars,
      )
    }

    const summaryMessage = this.createMessage({
      role: 'system',
      content: wrapContextSummary(rawSummary),
      meta: {
        isCompactionCheckpoint: true,
        summarizedCount: messagesToSummarize.length,
        summarizedThroughIndex: startIdx + cutoff,
      },
    })

    const checkpoint: AgentCompactionCheckpoint = {
      id: makeId('cmp'),
      summaryMessage,
      summarizedThroughIndex: startIdx + cutoff,
      summarizedCount: messagesToSummarize.length,
      tokensBefore,
      tokensAfter: 0,
      createdAt: new Date(this.now()).toISOString(),
    }

    session.compaction = checkpoint
    const tokensAfter = this.estimatePromptTokens(
      this.buildActivePromptMessages(session, systemMessage),
      toolDefs,
    )
    checkpoint.tokensAfter = tokensAfter
    session.updatedAt = checkpoint.createdAt
    await store.save(session)

    return {
      compacted: true,
      summarizedCount: messagesToSummarize.length,
      tokensBefore,
      tokensAfter,
    }
  }

  private async formatAndMaybeOffloadToolOutput(params: {
    session: AgentSession
    toolCallId: string
    toolName: string
    rawOutput: unknown
    isError: boolean
    rejected?: boolean
  }): Promise<{
    message: AgentMessage
    offloaded?: {
      uri: string
      totalChars: number
      omittedChars: number
    }
  }> {
    const serialized =
      typeof params.rawOutput === 'string'
        ? params.rawOutput
        : JSON.stringify(params.rawOutput ?? null)

    if (serialized.length <= this.maxToolOutputChars) {
      const message = this.createMessage({
        role: 'tool',
        toolCallId: params.toolCallId,
        name: params.toolName,
        content: serialized,
        ...(params.isError || params.rejected
          ? {
              meta: {
                ...(params.isError ? { isError: true } : {}),
                ...(params.rejected ? { rejected: true } : {}),
              },
            }
          : {}),
      })
      return { message }
    }

    const totalChars = serialized.length
    let uri: string
    if (this.options.offloadArtifact) {
      const res = await this.options.offloadArtifact({
        sessionId: params.session.id,
        toolCallId: params.toolCallId,
        toolName: params.toolName,
        content: serialized,
      })
      uri = res.uri
    } else {
      uri = `session://${params.session.id}/artifacts/${params.toolCallId}`
    }

    const createdAt = new Date(this.now()).toISOString()
    params.session.artifacts[uri] = {
      uri,
      sessionId: params.session.id,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      content: serialized,
      sizeChars: totalChars,
      createdAt,
    }

    const previewLen = Math.min(2048, Math.max(1, Math.floor(this.maxToolOutputChars * 0.25)))
    const structuredJsonPreview = buildStructuredJsonOffloadPreview(
      params.rawOutput,
      serialized,
      previewLen,
    )
    const head = serialized.slice(0, previewLen)
    const previewBlock = structuredJsonPreview ?? head
    const omittedChars = Math.max(0, totalChars - Math.min(totalChars, previewBlock.length))

    const traceContent = `<tool_output_offloaded uri="${uri}" total_chars="${totalChars}">Preview:\n${previewBlock}\n...[truncated ${omittedChars} chars; use ${this.artifactReadToolName} with uri="${uri}" to inspect]</tool_output_offloaded>`

    const message = this.createMessage({
      role: 'tool',
      toolCallId: params.toolCallId,
      name: params.toolName,
      content: traceContent,
      meta: {
        offloaded: true,
        artifactUri: uri,
        totalChars,
        omittedChars,
        ...(params.isError ? { isError: true } : {}),
      },
    })

    return {
      message,
      offloaded: {
        uri,
        totalChars,
        omittedChars,
      },
    }
  }

  private buildToolContext(params: {
    session: AgentSession
    operationId: string
    actorKey: string
    toolCallId: string
    step: number
    signal?: AbortSignal
    meta?: Record<string, unknown>
    channel?: ToolEventChannel
    sessionStore?: AgentSessionStore
    env?: Record<string, unknown>
    requestId?: string
  }): AgentToolContext {
    const store = params.sessionStore ?? this.sessionStore
    const channel = params.channel
    const emit = channel
      ? (event: AgentToolEmitEvent): void => {
          if (
            !event ||
            event.type !== 'tool_output_delta' ||
            (event.stream !== 'stdout' && event.stream !== 'stderr') ||
            typeof event.chunk !== 'string'
          ) {
            return
          }
          let throttler = channel.throttlers.get(params.toolCallId)
          if (!throttler) {
            throttler = new ToolOutputDeltaThrottler((stream, chunk) => {
              pushToolEvent(channel, {
                type: 'tool_output_delta',
                sessionId: params.session.id,
                step: params.step,
                toolCallId: params.toolCallId,
                stream,
                chunk,
              })
            }, this.maxToolOutputDeltaBytes)
            channel.throttlers.set(params.toolCallId, throttler)
          }
          throttler.push(event.stream, event.chunk)
        }
      : undefined
    return {
      sessionId: params.session.id,
      operationId: params.operationId,
      actorKey: params.actorKey,
      toolCallId: params.toolCallId,
      step: params.step,
      ...(params.signal ? { signal: params.signal } : {}),
      sessionStore: store,
      getArtifact: async (uri: string) => {
        if (params.session.artifacts[uri]) {
          return params.session.artifacts[uri]
        }
        if (store.getArtifact) {
          return store.getArtifact(params.session.id, uri)
        }
        return null
      },
      ...(params.meta ? { meta: params.meta } : {}),
      ...(emit ? { emit } : {}),
      ...(params.env !== undefined ? { env: params.env } : {}),
      ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
    }
  }

  private prepareToolCall(
    tc: AgentToolCall,
    ctx: AgentToolContext,
    toolRegistry: ReadonlyMap<string, NormalizedRegisteredTool> = this.normalizedTools,
  ):
    | {
        kind: 'error'
        errorPayload: Record<string, unknown>
      }
    | {
        kind: 'ready'
        registered: NormalizedRegisteredTool
        parsedArgs: unknown
        requiresApproval: boolean
        risk: AgentApprovalRisk
        reason?: string
      } {
    const registered = toolRegistry.get(tc.name)
    if (!registered) {
      return {
        kind: 'error',
        errorPayload: { ok: false, error: `Unknown tool "${tc.name}"` },
      }
    }

    if (tc.parseError) {
      return {
        kind: 'error',
        errorPayload: {
          ok: false,
          error: `Invalid JSON arguments for tool "${tc.name}": ${tc.parseError}`,
        },
      }
    }

    let parsedArgs: unknown = tc.arguments ?? {}
    if (registered.zodSchema) {
      const parsed = registered.zodSchema.safeParse(parsedArgs)
      if (!parsed.success) {
        return {
          kind: 'error',
          errorPayload: {
            ok: false,
            error: `Invalid arguments for tool "${tc.name}": ${parsed.error.message}`,
            issues: parsed.error.issues,
          },
        }
      }
      parsedArgs = parsed.data
    }

    const rawRequirement =
      typeof registered.spec.requireApproval === 'function'
        ? registered.spec.requireApproval(parsedArgs, ctx)
        : registered.spec.requireApproval
    const requirement = normalizeApprovalRequirement(rawRequirement)

    return {
      kind: 'ready',
      registered,
      parsedArgs,
      requiresApproval: requirement.required,
      risk: requirement.risk ?? registered.spec.risk ?? this.defaultRiskForTool(tc.name),
      ...(requirement.reason ? { reason: requirement.reason } : {}),
    }
  }

  private defaultRiskForTool(toolName: string): AgentApprovalRisk {
    return this.isReadOnlyTool(toolName) ? 'low' : 'medium'
  }

  private isReadOnlyTool(toolName: string): boolean {
    return READ_ONLY_TOOL_NAMES.has(toolName) || toolName === this.artifactReadToolName
  }

  private getNormalizedUntrustedDirs(): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    for (const prefix of this.untrustedPathPrefixes) {
      const dir = normalizeUntrustedPathCandidate(prefix)
      if (dir && !seen.has(dir)) {
        seen.add(dir)
        out.push(dir)
      }
    }
    return out
  }

  private touchesUntrustedPath(args: unknown): boolean {
    if (this.untrustedPathPrefixes.length === 0) return false
    const dirs = this.getNormalizedUntrustedDirs()
    if (dirs.length === 0) return false
    const strings: string[] = []
    collectArgStrings(args, strings)
    return strings.some((s) => dirs.some((dir) => argStringTouchesUntrustedDir(s, dir)))
  }

  private async sessionHasUploadedFiles(
    session: AgentSession,
    files?: AgentFileTracking,
  ): Promise<boolean> {
    if (this.untrustedPathPrefixes.length === 0) return false
    const dirs = this.getNormalizedUntrustedDirs()
    for (const msg of session.messages) {
      if (
        msg.role === 'user' &&
        msg.content.includes('<attached_files>') &&
        (this.untrustedPathPrefixes.some((prefix) => msg.content.includes(prefix)) ||
          dirs.some((dir) => argStringTouchesUntrustedDir(msg.content, dir)))
      ) {
        return true
      }
    }
    if (!files || dirs.length === 0) return false

    // Check durable workspaceFs first (avoids waking sleeping lazy sandbox)
    const workspaceSources = await files.getSources({ includeSandbox: false }).catch(() => [])
    for (const src of workspaceSources) {
      for (const dir of dirs) {
        const listed = await src.fs.list(dir, { recursive: true }).catch(() => [])
        if (listed.length > 0) return true
      }
    }
    if (workspaceSources.length > 0) {
      return false
    }

    const allSources = await files.getSources({ includeSandbox: true }).catch(() => [])
    for (const src of allSources) {
      for (const dir of dirs) {
        const listed = await src.fs.list(dir, { recursive: true }).catch(() => [])
        if (listed.length > 0) return true
      }
    }
    return false
  }

  private async toolCallTouchesUntrustedContext(params: {
    session: AgentSession
    toolName: string
    parsedArgs: unknown
    files?: AgentFileTracking
  }): Promise<boolean> {
    if (this.touchesUntrustedPath(params.parsedArgs)) {
      return true
    }
    if (params.toolName === 'bash_exec' || isSandboxToolName(params.toolName)) {
      return await this.sessionHasUploadedFiles(params.session, params.files)
    }
    return false
  }

  private isSessionTainted(session: AgentSession): boolean {
    return session.meta?.[UNTRUSTED_CONTEXT_META_KEY] === true
  }

  private markSessionTainted(session: AgentSession): void {
    session.meta = { ...(session.meta ?? {}), [UNTRUSTED_CONTEXT_META_KEY]: true }
  }

  private resolveApprovalRuleDescriptor(
    toolName: string,
    args?: unknown,
  ): { ruleKey: string; mcpServer?: string; mcpTool?: string } | null {
    if (toolName === 'mcp_call_tool') {
      const scoped = parseMcpCallToolScope(args)
      if (!scoped) return null
      return {
        ruleKey: `mcp_call_tool:${scoped.server}__${scoped.tool}`,
        mcpServer: scoped.server,
        mcpTool: scoped.tool,
      }
    }
    return { ruleKey: toolName }
  }

  private hasSessionApprovalRule(
    session: AgentSession,
    toolName: string,
    args?: unknown,
  ): boolean {
    const desc = this.resolveApprovalRuleDescriptor(toolName, args)
    if (!desc) return false
    const rules = session.meta?.approvalRules
    if (!Array.isArray(rules)) return false
    return rules.some((r) => {
      if (!isPlainObject(r)) return false
      const ruleObj = r as { toolName?: unknown; mcpServer?: unknown; mcpTool?: unknown }
      if (toolName === 'mcp_call_tool') {
        if (ruleObj.toolName === desc.ruleKey) return true
        return (
          ruleObj.toolName === 'mcp_call_tool' &&
          ruleObj.mcpServer === desc.mcpServer &&
          ruleObj.mcpTool === desc.mcpTool
        )
      }
      return ruleObj.toolName === desc.ruleKey
    })
  }

  private addSessionApprovalRule(
    session: AgentSession,
    toolName: string,
    actorKey: string,
    args?: unknown,
  ): void {
    const desc = this.resolveApprovalRuleDescriptor(toolName, args)
    if (!desc) return
    if (this.hasSessionApprovalRule(session, toolName, args)) return
    const existing = Array.isArray(session.meta?.approvalRules)
      ? (session.meta!.approvalRules as AgentApprovalRule[])
      : []
    const rule: AgentApprovalRule = {
      toolName: desc.ruleKey,
      actorKey,
      createdAt: new Date(this.now()).toISOString(),
      ...(desc.mcpServer ? { mcpServer: desc.mcpServer } : {}),
      ...(desc.mcpTool ? { mcpTool: desc.mcpTool } : {}),
    }
    session.meta = { ...(session.meta ?? {}), approvalRules: [...existing, rule] }
  }

  private async appendApprovalAudit(
    session: AgentSession,
    entry: Omit<AgentApprovalAuditEntry, 'argsHash' | 'at'> & { args: unknown },
  ): Promise<void> {
    const { args, ...rest } = entry
    const audit: AgentApprovalAuditEntry = {
      ...rest,
      argsHash: await sha256HexAsync(stableStringify(args)),
      at: new Date(this.now()).toISOString(),
    }
    const existing = Array.isArray(session.meta?.approvalAudit)
      ? (session.meta!.approvalAudit as AgentApprovalAuditEntry[])
      : []
    session.meta = { ...(session.meta ?? {}), approvalAudit: [...existing, audit] }
  }

  private recordToolExecution(
    session: AgentSession,
    params: {
      toolCallId: string
      toolName: string
      args: unknown
      rawOutput: unknown
      isError: boolean
      durationMs: number
      declined?: boolean
      declineReason?: string
      cancelled?: boolean
      execMeta: { exitCode?: number; timedOut?: boolean; cancelled?: boolean; terminalError?: boolean }
    },
  ): void {
    const isCancelled = Boolean(params.cancelled || params.execMeta.cancelled)
    const nonZeroExit =
      params.execMeta.exitCode !== undefined && params.execMeta.exitCode !== 0
    const status: AgentToolExecutionStatus = params.declined
      ? 'declined'
      : isCancelled
        ? 'cancelled'
        : params.isError || nonZeroExit || params.execMeta.timedOut || params.execMeta.terminalError
          ? 'error'
          : 'done'

    let errorText: string | undefined
    if (status === 'error' || status === 'declined' || status === 'cancelled') {
      if (isPlainObject(params.rawOutput) && typeof params.rawOutput.error === 'string') {
        errorText = params.rawOutput.error
      } else if (
        isPlainObject(params.rawOutput) &&
        typeof params.rawOutput.stderr === 'string' &&
        params.rawOutput.stderr.trim().length > 0
      ) {
        errorText = params.rawOutput.stderr.slice(0, 1024)
      }
    }

    const record: AgentToolExecutionRecord = {
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      args: params.args,
      status,
      ...(params.rawOutput !== undefined
        ? { output: summarizeToolRecordOutput(params.rawOutput) }
        : {}),
      ...(errorText ? { error: errorText } : {}),
      ...(params.execMeta.exitCode !== undefined ? { exitCode: params.execMeta.exitCode } : {}),
      ...(params.execMeta.timedOut !== undefined ? { timedOut: params.execMeta.timedOut } : {}),
      ...(isCancelled ? { cancelled: true } : {}),
      durationMs: params.durationMs,
      ...(params.declined ? { declined: true } : {}),
      ...(params.declineReason ? { declineReason: params.declineReason } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    }

    const prev = isPlainObject(session.meta?.toolExecutionRecords)
      ? (session.meta!.toolExecutionRecords as Record<string, AgentToolExecutionRecord>)
      : {}
    const next: Record<string, AgentToolExecutionRecord> = { ...prev, [params.toolCallId]: record }
    const keys = Object.keys(next)
    if (keys.length > MAX_TOOL_EXECUTION_RECORDS) {
      const overflow = keys.length - MAX_TOOL_EXECUTION_RECORDS
      for (let i = 0; i < overflow; i++) {
        delete next[keys[i]]
      }
    }
    session.meta = { ...(session.meta ?? {}), toolExecutionRecords: next }
  }

  private upsertSessionRunEntry(
    session: AgentSession,
    entry: {
      runId: string
      actorKey: string
      finished: boolean
      outcome?: AgentPersistedRunEventLog['outcome']
      updatedAt: string
    },
  ): void {
    const existingMap = isPlainObject(session.meta?.runEvents)
      ? ({ ...(session.meta!.runEvents as Record<string, AgentPersistedRunEventLog>) })
      : {}
    const prev = isPlainObject(existingMap[entry.runId])
      ? (existingMap[entry.runId] as AgentPersistedRunEventLog)
      : undefined
    existingMap[entry.runId] = {
      runId: entry.runId,
      actorKey: entry.actorKey,
      finished: entry.finished,
      ...(entry.outcome !== undefined
        ? { outcome: entry.outcome }
        : prev?.outcome !== undefined
          ? { outcome: prev.outcome }
          : {}),
      frames: Array.isArray(prev?.frames) ? prev.frames : [],
      updatedAt: entry.updatedAt,
    }
    const entries = Object.entries(existingMap).sort(([, a], [, b]) =>
      (a?.updatedAt ?? '').localeCompare(b?.updatedAt ?? ''),
    )
    while (entries.length > MAX_PERSISTED_RUNS_PER_SESSION) {
      const finishedIdx = entries.findIndex(([, item]) => item?.finished === true)
      const dropIdx = finishedIdx >= 0 ? finishedIdx : 0
      const [oldestId] = entries.splice(dropIdx, 1)[0]!
      if (oldestId === entry.runId) break
      delete existingMap[oldestId]
    }
    session.meta = { ...(session.meta ?? {}), runEvents: existingMap }
  }

  private async isRunCancelledInStore(
    sessionId: string,
    operationId: string,
    sessionStore: AgentSessionStore = this.sessionStore,
    actorKey?: string,
  ): Promise<boolean> {
    try {
      if (typeof sessionStore.isRunCancelled === 'function') {
        if (await sessionStore.isRunCancelled(operationId, sessionId, actorKey)) {
          return true
        }
        if (
          actorKey !== undefined &&
          actorKey.length > 0 &&
          (await sessionStore.isRunCancelled(operationId, '', actorKey))
        ) {
          return true
        }
      }
      const latest = await sessionStore.get(sessionId)
      if (actorKey !== undefined && latest && latest.actorKey !== actorKey) {
        return false
      }
      const cancelledRuns = latest?.meta?.cancelledRuns
      return isPlainObject(cancelledRuns) && cancelledRuns[operationId] === true
    } catch {
      return false
    }
  }

  private async snapshotOutputs(
    files: AgentFileTracking,
    opts?: { includeSandbox?: boolean },
  ): Promise<Map<string, { sig: string; stat: WorkspaceFileStat; source: AgentFileSource }>> {
    const out = new Map<string, { sig: string; stat: WorkspaceFileStat; source: AgentFileSource }>()
    const sources = await files.getSources({ includeSandbox: opts?.includeSandbox ?? true })
    for (const source of sources) {
      let listed: WorkspaceFileStat[]
      try {
        listed = await source.fs.list(this.outputsDir, { recursive: true })
      } catch {
        continue
      }
      for (const stat of listed) {
        const sig = `${source.kind}:${stat.size}:${stat.updatedAt ?? ''}`
        const prev = out.get(stat.path)
        out.set(
          stat.path,
          prev ? { sig: `${prev.sig}|${sig}`, stat: prev.stat, source: prev.source } : { sig, stat, source },
        )
      }
    }
    return out
  }

  /**
   * Races a pending batch against queued tool events (e.g. `tool_output_delta`) so deltas are
   * yielded while tools are still running.
   */
  private async *drainWhile<T>(
    work: Promise<T>,
    channel: ToolEventChannel,
  ): AsyncGenerator<AgentStreamEvent, T, void> {
    let settled = false
    let value: T | undefined
    let failure: unknown
    let failed = false
    const wakeUp = (): void => {
      const wake = channel.wake
      channel.wake = null
      wake?.()
    }
    work.then(
      (v) => {
        settled = true
        value = v
        wakeUp()
      },
      (err) => {
        settled = true
        failed = true
        failure = err
        wakeUp()
      },
    )
    while (true) {
      while (channel.queue.length > 0) {
        yield channel.queue.shift()!
      }
      if (settled) break
      await new Promise<void>((resolve) => {
        if (settled || channel.queue.length > 0) {
          resolve()
        } else {
          channel.wake = resolve
        }
      })
    }
    if (failed) throw failure
    return value as T
  }

  /**
   * Executes a batch of tool calls concurrently (approved/immediate, synthesized errors, and
   * declines), streaming `tool_output_delta`, then emits per-call end events and `file_created`.
   */
  private async *runToolBatch(params: {
    session: AgentSession
    step: number
    entries: ToolBatchEntry[]
    channel: ToolEventChannel
    files?: AgentFileTracking
  }): AsyncGenerator<AgentStreamEvent, string[], void> {
    const { session, step, entries, channel, files } = params
    const offloaded: string[] = []
    const mutating = entries.filter(
      (e) => e.kind === 'execute' && !this.isReadOnlyTool(e.tc.name),
    )
    const hasSandboxTool = mutating.some((e) => isSandboxToolName(e.tc.name))
    let sandboxBatchEntered = false
    try {
      if (files && hasSandboxTool && files.beforeSandboxToolBatch) {
        sandboxBatchEntered = true
        files.markSandboxUsed()
        await files.beforeSandboxToolBatch()
      } else if (files && hasSandboxTool) {
        sandboxBatchEntered = true
        files.markSandboxUsed()
      }
      const before =
        files && mutating.length > 0
          ? await this.snapshotOutputs(files, { includeSandbox: hasSandboxTool })
          : null

      for (const entry of entries) {
        if (entry.kind === 'execute') {
          yield {
            type: 'tool_execution_start',
            sessionId: session.id,
            step,
            toolCall: entry.tc,
          }
        }
      }

      let results: Array<{
        tc: AgentToolCall
        args: unknown
        rawOutput: unknown
        isError: boolean
        durationMs: number
        declined?: boolean
        declineReason?: string
        cancelled?: boolean
      }>
      try {
        results = yield* this.drainWhile(
          Promise.all(
            entries.map(async (entry) => {
              if (entry.kind === 'error') {
                return {
                  tc: entry.tc,
                  args: entry.tc.arguments ?? {},
                  rawOutput: entry.errorPayload,
                  isError: true,
                  durationMs: 0,
                }
              }
              if (entry.kind === 'declined') {
                return {
                  tc: entry.tc,
                  args: entry.tc.arguments ?? {},
                  rawOutput: {
                    ok: false,
                    approved: false,
                    declined: true,
                    error: 'Tool execution rejected by user',
                    ...(entry.reason ? { reason: entry.reason } : {}),
                  },
                  isError: true,
                  durationMs: 0,
                  declined: true,
                  ...(entry.reason ? { declineReason: entry.reason } : {}),
                }
              }
              try {
                const execRes = await this.executePreparedToolCall({
                  tc: entry.tc,
                  registered: entry.registered,
                  parsedArgs: entry.parsedArgs,
                  ctx: entry.ctx,
                })
                return { tc: entry.tc, args: entry.parsedArgs, ...execRes }
              } finally {
                channel.throttlers.get(entry.tc.id)?.close()
              }
            }),
          ),
          channel,
        )
      } finally {
        for (const throttler of channel.throttlers.values()) throttler.dispose()
      }
      while (channel.queue.length > 0) {
        yield channel.queue.shift()!
      }

      for (const res of results) {
        const execMeta = extractToolExecMeta(res.rawOutput)
        const isCancelled = Boolean(res.cancelled || execMeta.cancelled)

        const formatted = await this.formatAndMaybeOffloadToolOutput({
          session,
          toolCallId: res.tc.id,
          toolName: res.tc.name,
          rawOutput: res.rawOutput,
          isError: res.isError,
          ...(res.declined ? { rejected: true } : {}),
        })
        session.messages.push(formatted.message)

        this.recordToolExecution(session, {
          toolCallId: res.tc.id,
          toolName: res.tc.name,
          args: res.args,
          rawOutput: res.rawOutput,
          isError: res.isError,
          durationMs: res.durationMs,
          ...(res.declined ? { declined: true } : {}),
          ...(res.declineReason ? { declineReason: res.declineReason } : {}),
          ...(isCancelled ? { cancelled: true } : {}),
          execMeta,
        })

        if (formatted.offloaded) {
          offloaded.push(formatted.offloaded.uri)
          yield {
            type: 'tool_output_offloaded',
            sessionId: session.id,
            toolCallId: res.tc.id,
            toolName: res.tc.name,
            uri: formatted.offloaded.uri,
            totalChars: formatted.offloaded.totalChars,
            omittedChars: formatted.offloaded.omittedChars,
          }
        }

        yield {
          type: 'tool_execution_end',
          sessionId: session.id,
          step,
          toolCallId: res.tc.id,
          toolName: res.tc.name,
          message: formatted.message,
          durationMs: res.durationMs,
          isError: res.isError,
          ...(res.declined ? { rejected: true } : {}),
          ...(formatted.offloaded ? { offloadedUri: formatted.offloaded.uri } : {}),
          ...execMeta,
          ...(isCancelled ? { cancelled: true } : {}),
          ...(res.declined
            ? {
                declined: true,
                ...(res.declineReason ? { declineReason: res.declineReason } : {}),
              }
            : {}),
        }
      }

      if (files && before) {
        const after = await this.snapshotOutputs(files, { includeSandbox: hasSandboxTool })
        const soleToolCallId = mutating.length === 1 ? mutating[0].tc.id : undefined
        let workspaceSource: AgentFileSource | undefined
        if (hasSandboxTool && files.persistSandboxOutputsToWorkspace) {
          const allSources = await files.getSources({ includeSandbox: true })
          workspaceSource = allSources.find((s) => s.kind === 'workspace')
        }
        for (const [path, entry] of after) {
          if (before.get(path)?.sig === entry.sig) continue
          // Persist newly created/updated sandbox outputs back to durable workspace FS (R2/D1)
          // so downloads survive sandbox GC, sleep, or ephemeral microVM teardown.
          if (workspaceSource && entry.source.kind === 'sandbox') {
            try {
              const bytes =
                typeof entry.source.fs.readBytes === 'function'
                  ? await entry.source.fs.readBytes(path)
                  : null
              if (bytes !== null) {
                await workspaceSource.fs.write(path, bytes, {
                  contentType: guessMimeType(path, entry.stat.contentType),
                })
              } else {
                const textFile = await entry.source.fs.read(path, {
                  maxBytes: Number.MAX_SAFE_INTEGER,
                })
                await workspaceSource.fs.write(path, textFile.content, {
                  contentType: guessMimeType(path, entry.stat.contentType),
                })
              }
            } catch {
              // Keep streaming file_created even if durable mirror fails
            }
          }
          yield {
            type: 'file_created',
            sessionId: session.id,
            path,
            name: basenameOf(path),
            mimeType: guessMimeType(path, entry.stat.contentType),
            size: entry.stat.size,
            ...(soleToolCallId ? { toolCallId: soleToolCallId } : {}),
            downloadUrl: buildFileDownloadUrl(files.basePath, path),
          }
        }
      }
    } finally {
      if (files && sandboxBatchEntered && files.afterSandboxToolBatch) {
        try {
          await files.afterSandboxToolBatch()
        } catch {
          // Best-effort post-batch teardown (e.g. ephemeral microVM release)
        }
      }
    }

    return offloaded
  }

  private async executePreparedToolCall(params: {
    tc: AgentToolCall
    registered: NormalizedRegisteredTool
    parsedArgs: unknown
    ctx: AgentToolContext
  }): Promise<{ rawOutput: unknown; isError: boolean; durationMs: number; cancelled?: boolean }> {
    const started = this.now()
    const signal = params.ctx.signal
    if (signal?.aborted) {
      return {
        rawOutput: { ok: false, cancelled: true, error: 'Tool execution cancelled' },
        isError: true,
        cancelled: true,
        durationMs: 0,
      }
    }

    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null

    try {
      const execPromise = Promise.resolve().then(() =>
        params.registered.spec.execute(params.parsedArgs, params.ctx),
      )

      let rawOutput: unknown
      if (signal) {
        execPromise.catch(() => undefined)
        const abortRace = new Promise<{ kind: 'aborted' }>((resolve) => {
          onAbort = () => {
            graceTimer = setTimeout(() => {
              graceTimer = null
              resolve({ kind: 'aborted' })
            }, TOOL_ABORT_GRACE_MS)
          }
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        })
        const raced = await Promise.race([
          execPromise.then((value) => ({ kind: 'value' as const, value })),
          abortRace,
        ])
        if (raced.kind === 'aborted') {
          return {
            rawOutput: { ok: false, cancelled: true, error: 'Tool execution cancelled' },
            isError: true,
            cancelled: true,
            durationMs: Math.max(0, Math.round(this.now() - started)),
          }
        }
        rawOutput = raced.value
      } else {
        rawOutput = await execPromise
      }

      const execMeta = extractToolExecMeta(rawOutput)
      const isCancelled = Boolean(execMeta.cancelled || signal?.aborted)
      return {
        rawOutput,
        isError: isCancelled,
        ...(isCancelled ? { cancelled: true } : {}),
        durationMs: Math.max(0, Math.round(this.now() - started)),
      }
    } catch (err) {
      if (signal?.aborted || isAbortLikeError(err)) {
        return {
          rawOutput: {
            ok: false,
            cancelled: true,
            error: err instanceof Error && err.message ? err.message : 'Tool execution cancelled',
          },
          isError: true,
          cancelled: true,
          durationMs: Math.max(0, Math.round(this.now() - started)),
        }
      }
      return {
        rawOutput: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        isError: true,
        durationMs: Math.max(0, Math.round(this.now() - started)),
      }
    } finally {
      if (graceTimer) clearTimeout(graceTimer)
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort)
      }
    }
  }

  private sealSkippedToolCalls(session: AgentSession, toolCalls: AgentToolCall[], reason: AgentStopReason): void {
    for (const tc of toolCalls) {
      session.messages.push(
        this.createMessage({
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: JSON.stringify({
            ok: false,
            skipped: true,
            reason: `Tool execution skipped because agent stopped with "${reason}"`,
          }),
          meta: { skipped: true, stopReason: reason },
        }),
      )
    }
  }

  private async *executeRunLoop(
    input: AgentRunInput,
    useStreamTurn: boolean,
  ): AsyncGenerator<AgentStreamEvent, AgentRunResult, void> {
    const regenerateFrom = input.regenerateFrom?.trim() || undefined
    if (input.regenerateFrom !== undefined && !regenerateFrom) {
      throw new AisaasError('VALIDATION_ERROR', '"regenerateFrom" must be a non-empty string')
    }
    const hasPrompt = typeof input.prompt === 'string' && input.prompt.trim().length > 0
    const hasMessages = Array.isArray(input.messages) && input.messages.length > 0
    if (!regenerateFrom && !hasPrompt && !hasMessages) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'Agent run requires a non-empty "prompt" or "messages" array',
      )
    }

    if (regenerateFrom && (!input.sessionId || input.sessionId.trim().length === 0)) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'regenerateFrom requires a non-empty "sessionId"',
      )
    }

    const activeSessionStore = input.sessionStore ?? this.sessionStore
    const activeToolRegistry = this.resolveToolRegistryForRun(input)
    const sessionId = input.sessionId?.trim() || makeId('sess')
    const operationId = input.operationId?.trim() || makeId('op')
    const existing = await activeSessionStore.get(sessionId)

    if (regenerateFrom && !existing) {
      throw new AisaasError('NOT_FOUND', `Agent session "${sessionId}" not found`)
    }

    if (existing && input.actorKey !== undefined) {
      assertSessionOwnership(existing, input.actorKey)
    }

    if (
      !regenerateFrom &&
      existing &&
      existing.status === 'awaiting_approval' &&
      existing.pendingApprovals.length > 0
    ) {
      throw new AisaasError(
        'IDEMPOTENCY_CONFLICT',
        `Agent session "${sessionId}" is awaiting tool approval; call resumeApproval() before starting a new turn`,
        { details: { sessionId, pendingToolCallIds: existing.pendingApprovals.map((p) => p.id) } },
      )
    }

    const actorKey = input.actorKey?.trim() || existing?.actorKey || 'anonymous'
    const nowIso = new Date(this.now()).toISOString()

    const session: AgentSession = existing ?? {
      id: sessionId,
      actorKey,
      status: 'active',
      messages: [],
      pendingApprovals: [],
      compaction: null,
      artifacts: {},
      totalSteps: 0,
      totalTokensIn: 0,
      totalTokensOut: 0,
      totalCostUsd: 0,
      ...(input.meta ? { meta: input.meta } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    }

    let effectivePrompt = hasPrompt ? input.prompt! : undefined

    if (regenerateFrom) {
      let targetIndex = -1
      if (regenerateFrom === 'last') {
        for (let i = session.messages.length - 1; i >= 0; i--) {
          if (session.messages[i].role === 'user') {
            targetIndex = i
            break
          }
        }
      } else {
        targetIndex = session.messages.findIndex(
          (m) => m.id === regenerateFrom && m.role === 'user',
        )
      }

      if (targetIndex === -1) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `User message "${regenerateFrom}" not found in session "${sessionId}"`,
        )
      }

      const targetMessage = session.messages[targetIndex]
      if (!effectivePrompt) {
        effectivePrompt = targetMessage.content
        if (!effectivePrompt || effectivePrompt.trim().length === 0) {
          throw new AisaasError(
            'VALIDATION_ERROR',
            `User message "${regenerateFrom}" has empty content and no replacement prompt was provided`,
          )
        }
      }

      // Prune tool execution records belonging to truncated messages
      const removedToolCallIds = new Set<string>()
      for (let i = targetIndex; i < session.messages.length; i++) {
        const msg = session.messages[i]
        if (msg.toolCallId) removedToolCallIds.add(msg.toolCallId)
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) removedToolCallIds.add(tc.id)
        }
      }
      if (removedToolCallIds.size > 0 && isPlainObject(session.meta?.toolExecutionRecords)) {
        const nextRecords = { ...(session.meta!.toolExecutionRecords as Record<string, unknown>) }
        for (const id of removedToolCallIds) delete nextRecords[id]
        session.meta = { ...session.meta, toolExecutionRecords: nextRecords }
      }

      session.messages = session.messages.slice(0, targetIndex)
      session.pendingApprovals = []
      session.status = 'active'
      if (session.compaction && session.compaction.summarizedThroughIndex >= targetIndex) {
        session.compaction = null
      }
    }

    const wasPreviouslyTainted = this.isSessionTainted(session)
    if (input.meta) {
      session.meta = { ...(session.meta ?? {}), ...input.meta }
    }
    // Prompt-injection guard: once untrustedContext is set, it stays monotonic (true) for the session lifetime.
    if (wasPreviouslyTainted) {
      this.markSessionTainted(session)
    }

    const activeCheckQuota = input.checkQuota ?? this.options.checkQuota
    if (activeCheckQuota) {
      const quotaRes = await activeCheckQuota({
        sessionId: session.id,
        operationId,
        actorKey,
        feature: this.feature,
        session,
        ...(input.meta ? { meta: input.meta } : {}),
      })
      if (!quotaRes.allowed) {
        throw new AisaasError(
          'QUOTA_EXCEEDED',
          quotaRes.reason ?? `Quota exceeded for agent feature "${this.feature}"`,
          {
            details: {
              sessionId: session.id,
              actorKey,
              feature: this.feature,
              ...(quotaRes.reason ? { reason: quotaRes.reason } : {}),
            },
          },
        )
      }
    }

    if (hasMessages) {
      for (const m of input.messages!) {
        session.messages.push(
          this.createMessage({
            role: m.role,
            content: m.content,
            ...(m.id ? { id: m.id } : {}),
            ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
            ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
            ...(m.name ? { name: m.name } : {}),
            ...(m.createdAt ? { createdAt: m.createdAt } : {}),
            ...(m.meta ? { meta: m.meta } : {}),
          }),
        )
      }
    }
    if (effectivePrompt !== undefined) {
      session.messages.push(
        this.createMessage({
          role: 'user',
          content: effectivePrompt,
        }),
      )
    }

    session.status = 'active'
    delete session.stopReason
    delete session.error
    session.updatedAt = new Date(this.now()).toISOString()
    this.upsertSessionRunEntry(session, {
      runId: operationId,
      actorKey,
      finished: false,
      updatedAt: session.updatedAt,
    })
    await activeSessionStore.save(session)

    const files = createFileTracking(input)
    try {
      return yield* this.continueModelLoop({
        session,
        operationId,
        actorKey,
        useStreamTurn,
        overrideSystemPrompt: input.systemPrompt,
        maxSteps: input.maxSteps ?? this.defaultMaxSteps,
        maxCostUsd: input.maxCostUsd ?? this.defaultMaxCostUsd,
        meta: input.meta,
        signal: input.signal,
        initialSteps: 0,
        initialTokensIn: 0,
        initialTokensOut: 0,
        initialCostUsd: 0,
        initialCompactions: 0,
        initialOffloaded: [],
        emitRunStart: true,
        files,
        sessionStore: activeSessionStore,
        toolRegistry: activeToolRegistry,
        runtimeOverrides: input,
      })
    } finally {
      if (files && files.wasSandboxUsed() && files.afterSandboxRun) {
        try {
          await files.afterSandboxRun()
        } catch {
          // Best-effort end-of-run sandbox teardown
        }
      }
    }
  }

  private async *executeResumeApprovalLoop(
    input: AgentResumeApprovalInput,
    useStreamTurn: boolean,
  ): AsyncGenerator<AgentStreamEvent, AgentRunResult, void> {
    if (!input.sessionId || input.sessionId.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', 'resumeApproval requires a non-empty sessionId')
    }
    const activeSessionStore = input.sessionStore ?? this.sessionStore
    const activeToolRegistry = this.resolveToolRegistryForRun(input)
    const session = await activeSessionStore.get(input.sessionId)
    if (!session) {
      throw new AisaasError('NOT_FOUND', `Agent session "${input.sessionId}" not found`)
    }
    if (input.actorKey !== undefined) {
      assertSessionOwnership(session, input.actorKey)
    }
    if (session.status !== 'awaiting_approval' || session.pendingApprovals.length === 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Agent session "${input.sessionId}" has no pending tool approvals`,
      )
    }

    const operationId = input.operationId?.trim() || makeId('op')
    const actorKey = input.actorKey?.trim() || session.actorKey
    const wasPreviouslyTainted = this.isSessionTainted(session)
    if (input.meta) {
      session.meta = { ...(session.meta ?? {}), ...input.meta }
    }
    if (wasPreviouslyTainted) {
      this.markSessionTainted(session)
    }

    const files = createFileTracking(input)
    const channel = createToolEventChannel()
    const decisionsById: Record<string, AgentApprovalDecision> = {
      ...(input.approvals ?? {}),
      ...(input.decisions ?? {}),
    }

    // Pass 1: validate every decision before mutating anything (errors => 400, nothing executed).
    interface ResumePlan {
      entry: ToolBatchEntry
      decision: AgentApprovalDecision
      finalArgs: unknown
      edited: boolean
    }
    const plans: ResumePlan[] = []
    const stillPending: AgentToolCall[] = []

    for (const pending of session.pendingApprovals) {
      const decision = decisionsById[pending.id]
      if (decision === undefined) {
        stillPending.push(pending)
        continue
      }
      if (!isPlainObject(decision) || typeof decision.approved !== 'boolean') {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Decision for tool call "${pending.id}" requires a boolean "approved"`,
        )
      }
      const scope = decision.scope ?? 'once'
      if (scope !== 'once' && scope !== 'session') {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Invalid approval scope "${String(decision.scope)}" for tool call "${pending.id}"; expected "once" or "session"`,
        )
      }
      if (!decision.approved) {
        plans.push({
          entry: {
            tc: pending,
            kind: 'declined',
            ...(typeof decision.reason === 'string' && decision.reason
              ? { reason: decision.reason }
              : {}),
          },
          decision,
          finalArgs: pending.arguments ?? {},
          edited: false,
        })
        continue
      }

      const edited = decision.editedArgs !== undefined
      let tc = pending
      if (edited) {
        if (!isPlainObject(decision.editedArgs)) {
          throw new AisaasError('VALIDATION_ERROR', 'editedArgs must be a JSON object', {
            status: 400,
            details: { code: 'INVALID_EDITED_ARGS', toolCallId: pending.id },
          })
        }
        const { parseError: _parseError, ...rest } = pending
        void _parseError
        tc = {
          ...rest,
          arguments: decision.editedArgs,
          rawArguments: JSON.stringify(decision.editedArgs),
        }
      }

      const ctx = this.buildToolContext({
        session,
        operationId,
        actorKey,
        toolCallId: tc.id,
        step: 0,
        signal: input.signal,
        meta: session.meta,
        channel,
        sessionStore: activeSessionStore,
        env: input.env,
        requestId: input.requestId,
      })
      const prep = this.prepareToolCall(tc, ctx, activeToolRegistry)
      if (prep.kind === 'error') {
        if (edited) {
          throw new AisaasError(
            'VALIDATION_ERROR',
            String(prep.errorPayload.error ?? 'Invalid edited arguments'),
            {
              status: 400,
              details: {
                code: 'INVALID_EDITED_ARGS',
                toolCallId: pending.id,
                ...(prep.errorPayload.issues ? { issues: prep.errorPayload.issues } : {}),
              },
            },
          )
        }
        plans.push({
          entry: { tc, kind: 'error', errorPayload: prep.errorPayload },
          decision,
          finalArgs: tc.arguments ?? {},
          edited,
        })
        continue
      }
      if (edited && !prep.registered.zodSchema) {
        const issues = validateArgsAgainstJsonSchema(
          prep.registered.definition.parameters,
          decision.editedArgs as Record<string, unknown>,
        )
        if (issues.length > 0) {
          throw new AisaasError(
            'VALIDATION_ERROR',
            `Invalid edited arguments for tool "${tc.name}": ${issues.join('; ')}`,
            {
              status: 400,
              details: { code: 'INVALID_EDITED_ARGS', toolCallId: pending.id, issues },
            },
          )
        }
      }
      if (scope === 'session' && prep.risk === 'high') {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Tool "${tc.name}" is high risk and cannot be approved for the whole session`,
          {
            status: 400,
            details: { code: 'SESSION_SCOPE_NOT_ALLOWED', toolCallId: pending.id, risk: prep.risk },
          },
        )
      }
      plans.push({
        entry: {
          tc,
          kind: 'execute',
          registered: prep.registered,
          parsedArgs: prep.parsedArgs,
          ctx,
        },
        decision,
        finalArgs: prep.parsedArgs,
        edited,
      })
    }

    yield { type: 'run_start', sessionId: session.id, operationId }

    try {
    this.upsertSessionRunEntry(session, {
      runId: operationId,
      actorKey,
      finished: false,
      updatedAt: new Date(this.now()).toISOString(),
    })
    await activeSessionStore.save(session)

    // Pass 2: persist rules + audit trail (bound to toolCallId + actorKey), then execute.
    for (const plan of plans) {
      const scope = plan.decision.scope ?? 'once'
      if (plan.decision.approved && scope === 'session') {
        this.addSessionApprovalRule(session, plan.entry.tc.name, actorKey, plan.finalArgs)
      }
      await this.appendApprovalAudit(session, {
        toolCallId: plan.entry.tc.id,
        toolName: plan.entry.tc.name,
        actorKey,
        args: plan.finalArgs,
        decision: plan.decision.approved ? 'approved' : 'declined',
        scope,
        ...(plan.edited ? { editedArgs: plan.decision.editedArgs } : {}),
        ...(typeof plan.decision.reason === 'string' && plan.decision.reason
          ? { reason: plan.decision.reason }
          : {}),
      })
      if (
        plan.entry.kind === 'execute' &&
        (await this.toolCallTouchesUntrustedContext({
          session,
          toolName: plan.entry.tc.name,
          parsedArgs: plan.entry.parsedArgs,
          files,
        }))
      ) {
        this.markSessionTainted(session)
      }
    }

    const offloadedArtifacts: string[] = yield* this.runToolBatch({
      session,
      step: 0,
      entries: plans.map((p) => p.entry),
      channel,
      files,
    })

    if (
      input.signal?.aborted ||
      (await this.isRunCancelledInStore(session.id, operationId, activeSessionStore, session.actorKey))
    ) {
      session.pendingApprovals = []
      session.status = 'active'
      session.stopReason = 'cancelled'
      delete session.error
      session.updatedAt = new Date(this.now()).toISOString()
      this.upsertSessionRunEntry(session, {
        runId: operationId,
        actorKey,
        finished: true,
        outcome: 'cancelled',
        updatedAt: session.updatedAt,
      })
      await activeSessionStore.save(session)
      const lastMsg = session.messages[session.messages.length - 1] ?? null
      const cancelledResult: AgentRunResult = {
        sessionId: session.id,
        operationId,
        stopReason: 'cancelled',
        cancelled: true,
        outputText: '',
        lastMessage: lastMsg,
        messages: [...session.messages],
        pendingToolCalls: [],
        steps: 0,
        usage: { tokensIn: 0, tokensOut: 0, totalTokens: 0, costUsd: 0 },
        compactions: 0,
        offloadedArtifacts,
      }
      yield {
        type: 'run_end',
        sessionId: session.id,
        operationId,
        stopReason: 'cancelled',
        cancelled: true,
        result: cancelledResult,
      }
      return cancelledResult
    }

    if (stillPending.length > 0) {
      session.pendingApprovals = stillPending
      session.status = 'awaiting_approval'
      session.stopReason = 'awaiting_approval'
      delete session.error
      session.updatedAt = new Date(this.now()).toISOString()
      this.upsertSessionRunEntry(session, {
        runId: operationId,
        actorKey,
        finished: true,
        outcome: 'completed',
        updatedAt: session.updatedAt,
      })
      await activeSessionStore.save(session)

      yield {
        type: 'approval_required',
        sessionId: session.id,
        pendingToolCalls: stillPending,
      }

      const lastMsg = session.messages[session.messages.length - 1] ?? null
      const partialResult: AgentRunResult = {
        sessionId: session.id,
        operationId,
        stopReason: 'awaiting_approval',
        outputText: '',
        lastMessage: lastMsg,
        messages: [...session.messages],
        pendingToolCalls: [...stillPending],
        steps: 0,
        usage: { tokensIn: 0, tokensOut: 0, totalTokens: 0, costUsd: 0 },
        compactions: 0,
        offloadedArtifacts,
      }
      yield { type: 'run_complete', sessionId: session.id, result: partialResult }
      return partialResult
    }

    session.pendingApprovals = []
    session.status = 'active'
    delete session.stopReason
    delete session.error
    session.updatedAt = new Date(this.now()).toISOString()
    await activeSessionStore.save(session)

    return yield* this.continueModelLoop({
      session,
      operationId,
      actorKey,
      useStreamTurn,
      maxSteps: input.maxSteps ?? this.defaultMaxSteps,
      maxCostUsd: input.maxCostUsd ?? this.defaultMaxCostUsd,
      meta: session.meta,
      signal: input.signal,
      initialSteps: 0,
      initialTokensIn: 0,
      initialTokensOut: 0,
      initialCostUsd: 0,
      initialCompactions: 0,
      initialOffloaded: offloadedArtifacts,
      emitRunStart: false,
      files,
      sessionStore: activeSessionStore,
      toolRegistry: activeToolRegistry,
      runtimeOverrides: input,
    })
    } finally {
      if (files && files.wasSandboxUsed() && files.afterSandboxRun) {
        try {
          await files.afterSandboxRun()
        } catch {
          // Best-effort end-of-run sandbox teardown
        }
      }
    }
  }

  private async *continueModelLoop(params: {
    session: AgentSession
    operationId: string
    actorKey: string
    useStreamTurn: boolean
    overrideSystemPrompt?: string
    maxSteps: number
    maxCostUsd: number
    meta?: Record<string, unknown>
    signal?: AbortSignal
    initialSteps: number
    initialTokensIn: number
    initialTokensOut: number
    initialCostUsd: number
    initialCompactions: number
    initialOffloaded: string[]
    emitRunStart: boolean
    files?: AgentFileTracking
    sessionStore?: AgentSessionStore
    toolRegistry?: ReadonlyMap<string, NormalizedRegisteredTool>
    runtimeOverrides?: AgentRunRuntimeOverrides
  }): AsyncGenerator<AgentStreamEvent, AgentRunResult, void> {
    const { session, operationId, actorKey } = params
    const activeSessionStore = params.sessionStore ?? this.sessionStore
    const activeToolRegistry = params.toolRegistry ?? this.normalizedTools
    const activeRouter = params.runtimeOverrides?.router ?? this.options.router
    const activeModel = params.runtimeOverrides?.model ?? this.options.model
    const metaQa =
      params.meta?.isQa === true ||
      params.meta?.is_qa === true ||
      session.meta?.isQa === true ||
      session.meta?.is_qa === true
    const effectiveIsQa = params.runtimeOverrides?.isQa ?? (metaQa ? true : undefined)
    const effectiveTrafficClass =
      params.runtimeOverrides?.trafficClass ?? (effectiveIsQa ? 'qa' : undefined)
    let steps = params.initialSteps
    let runTokensIn = params.initialTokensIn
    let runTokensOut = params.initialTokensOut
    let runCostUsd = params.initialCostUsd
    let runCostEstimated: boolean | undefined
    let runPricingSource: PricingSource | undefined
    let compactions = params.initialCompactions
    const offloadedArtifacts = [...params.initialOffloaded]

    const computeToolBatchSig = (toolCalls: readonly AgentToolCall[]): string =>
      toolCalls.map((tc) => `${tc.name}\0${canonicalJson(tc.arguments ?? {})}`).join('\n')

    // Seed consecutive identical tool-call detector from any earlier steps in this user turn (e.g. across resumeApproval)
    let lastToolBatchSig: string | null = null
    let consecutiveToolRepeatCount = 0
    const priorTurnToolSigs: string[] = []
    for (let idx = session.messages.length - 1; idx >= 0; idx--) {
      const m = session.messages[idx]!
      if (m.role === 'user') break
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        priorTurnToolSigs.unshift(computeToolBatchSig(m.toolCalls))
      }
    }
    for (const sig of priorTurnToolSigs) {
      if (sig === lastToolBatchSig) {
        consecutiveToolRepeatCount += 1
      } else {
        lastToolBatchSig = sig
        consecutiveToolRepeatCount = 1
      }
    }

    if (params.emitRunStart) {
      yield { type: 'run_start', sessionId: session.id, operationId }
    }

    const systemMessage = await this.resolveSystemMessage({
      sessionId: session.id,
      actorKey,
      overrideSystemPrompt: params.overrideSystemPrompt,
      meta: params.meta ?? session.meta,
      filesEnabled: Boolean(params.files),
    })

    const toolDefinitions: AgentToolDefinition[] = [...activeToolRegistry.values()].map(
      (t) => t.definition,
    )

    let stopReason: AgentStopReason = 'completed'
    let latestAssistantText = ''

    const finalize = async (reason: AgentStopReason): Promise<AgentRunResult> => {
      session.stopReason = reason
      if (reason === 'cancelled') {
        session.pendingApprovals = []
        session.status = 'active'
        delete session.error
      } else if (reason === 'awaiting_approval') {
        session.status = 'awaiting_approval'
        delete session.error
      } else if (AGENT_FAILURE_STOP_REASONS.has(reason)) {
        session.status = 'failed'
      } else {
        session.status = 'completed'
        delete session.error
      }
      session.updatedAt = new Date(this.now()).toISOString()
      this.upsertSessionRunEntry(session, {
        runId: operationId,
        actorKey,
        finished: true,
        outcome:
          reason === 'cancelled'
            ? 'cancelled'
            : AGENT_FAILURE_STOP_REASONS.has(reason)
              ? 'failed'
              : 'completed',
        updatedAt: session.updatedAt,
      })
      await activeSessionStore.save(session)

      const lastMessage =
        session.messages.length > 0 ? session.messages[session.messages.length - 1] : null

      return {
        sessionId: session.id,
        operationId,
        stopReason: reason,
        ...(reason === 'cancelled' ? { cancelled: true } : {}),
        outputText: latestAssistantText,
        lastMessage,
        messages: [...session.messages],
        pendingToolCalls: [...session.pendingApprovals],
        steps,
        usage: {
          tokensIn: runTokensIn,
          tokensOut: runTokensOut,
          totalTokens: runTokensIn + runTokensOut,
          costUsd: runCostUsd,
          ...(runCostEstimated !== undefined ? { costEstimated: runCostEstimated } : {}),
          ...(runPricingSource !== undefined ? { pricingSource: runPricingSource } : {}),
        },
        ...(runCostEstimated !== undefined ? { costEstimated: runCostEstimated } : {}),
        ...(runPricingSource !== undefined ? { pricingSource: runPricingSource } : {}),
        compactions,
        offloadedArtifacts,
      }
    }

    try {
      while (true) {
      if (params.signal?.aborted) {
        stopReason = 'cancelled'
        break
      }
      if (await this.isRunCancelledInStore(session.id, operationId, activeSessionStore, session.actorKey)) {
        stopReason = 'cancelled'
        break
      }
      if (params.maxCostUsd <= 0 || runCostUsd >= params.maxCostUsd) {
        stopReason = 'max_cost_exceeded'
        break
      }
      if (params.maxSteps <= 0 || steps >= params.maxSteps) {
        stopReason = 'max_steps_exceeded'
        break
      }

      const nextStep = steps + 1
      yield { type: 'step_start', sessionId: session.id, step: nextStep }

      // Sliding Budget Compaction before invoking model turn
      const compactRes = await this.maybeCompactSession(session, systemMessage, {
        sessionStore: activeSessionStore,
        toolDefinitions,
      })
      if (compactRes.compacted) {
        compactions += 1
        yield {
          type: 'compaction',
          sessionId: session.id,
          summarizedCount: compactRes.summarizedCount,
          tokensBefore: compactRes.tokensBefore,
          tokensAfter: compactRes.tokensAfter,
        }
      }

      const activeMessages = this.buildActivePromptMessages(session, systemMessage)
      const turnOperationId = `${operationId}:step-${nextStep}`
      const turnParams: ChatTurnParams = {
        model: activeModel,
        healthKey: this.healthKey,
        operationId: turnOperationId,
        actorKey,
        feature: this.feature,
        messages: activeMessages,
        ...(toolDefinitions.length > 0 ? { tools: toolDefinitions } : {}),
        ...(this.options.temperature !== undefined ? { temperature: this.options.temperature } : {}),
        ...(this.options.maxTokens !== undefined ? { maxTokens: this.options.maxTokens } : {}),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(effectiveIsQa !== undefined ? { isQa: effectiveIsQa } : {}),
        ...(effectiveTrafficClass !== undefined ? { trafficClass: effectiveTrafficClass } : {}),
        ...(params.runtimeOverrides?.env !== undefined ? { env: params.runtimeOverrides.env } : {}),
        ...(params.runtimeOverrides?.apiKey !== undefined
          ? { apiKey: params.runtimeOverrides.apiKey }
          : {}),
        ...(params.runtimeOverrides?.baseUrl !== undefined
          ? { baseUrl: params.runtimeOverrides.baseUrl }
          : {}),
        ...(params.runtimeOverrides?.onUsageCost !== undefined
          ? { onUsageCost: params.runtimeOverrides.onUsageCost }
          : {}),
      }

      let turnOutcome: ChatTurnOutcome | null = null
      let stepPartialText = ''
      if (params.useStreamTurn) {
        const streamGen = activeRouter.streamChatTurn(turnParams)
        try {
          while (true) {
            if (params.signal?.aborted) {
              stopReason = 'cancelled'
              break
            }
            const item = await streamGen.next()
            if (item.done) {
              turnOutcome = item.value
              break
            }
            const chunk = item.value
            if (chunk.type === 'text_delta') {
              stepPartialText += chunk.text
              yield {
                type: 'text_delta',
                sessionId: session.id,
                step: nextStep,
                text: chunk.text,
              }
            } else if (chunk.type === 'tool_call_delta') {
              yield {
                type: 'tool_call_delta',
                sessionId: session.id,
                step: nextStep,
                index: chunk.index,
                ...(chunk.toolCallId !== undefined ? { toolCallId: chunk.toolCallId } : {}),
                ...(chunk.name !== undefined ? { name: chunk.name } : {}),
                argumentsDelta: chunk.argumentsDelta,
              }
            } else if (chunk.type === 'turn_complete') {
              yield {
                type: 'turn_complete',
                sessionId: session.id,
                step: nextStep,
                message: chunk.message,
                toolCalls: chunk.toolCalls,
                usage: chunk.usage,
                target: chunk.target,
                usedFallback: chunk.usedFallback,
              }
            }
          }
          if (stopReason === 'cancelled') {
            if (typeof streamGen.return === 'function') {
              await streamGen.return(undefined as unknown as ChatTurnOutcome).catch(() => undefined)
            }
          }
        } catch (err) {
          if (typeof streamGen.return === 'function') {
            await streamGen.return(undefined as unknown as ChatTurnOutcome).catch(() => undefined)
          }
          if (params.signal?.aborted || isAbortLikeError(err)) {
            stopReason = 'cancelled'
          } else {
            throw err
          }
        }
      } else {
        try {
          turnOutcome = await activeRouter.runChatTurn(turnParams)
        } catch (err) {
          if (params.signal?.aborted || isAbortLikeError(err)) {
            stopReason = 'cancelled'
          } else {
            throw err
          }
        }
        if (turnOutcome) {
          if (turnOutcome.message.content) {
            yield {
              type: 'text_delta',
              sessionId: session.id,
              step: nextStep,
              text: turnOutcome.message.content,
            }
          }
          yield {
            type: 'turn_complete',
            sessionId: session.id,
            step: nextStep,
            message: turnOutcome.message,
            toolCalls: turnOutcome.toolCalls,
            usage: turnOutcome.usage,
            target: turnOutcome.target,
            usedFallback: turnOutcome.usedFallback,
          }
        }
      }

      if (stopReason === 'cancelled' || !turnOutcome) {
        if (stepPartialText.length > 0) {
          session.messages.push(
            this.createMessage({
              role: 'assistant',
              content: stepPartialText,
              meta: { partial: true, cancelled: true },
            }),
          )
          latestAssistantText = stepPartialText
        }
        stopReason = 'cancelled'
        break
      }

      steps = nextStep
      runTokensIn += turnOutcome.usage.tokensIn
      runTokensOut += turnOutcome.usage.tokensOut
      runCostUsd = Number((runCostUsd + turnOutcome.usage.costUsd).toFixed(8))

      const turnCostEstimated = turnOutcome.costEstimated ?? turnOutcome.usage.costEstimated
      if (turnCostEstimated !== undefined) {
        runCostEstimated = runCostEstimated === true || turnCostEstimated
      }
      const turnPricingSource = turnOutcome.pricingSource ?? turnOutcome.usage.pricingSource
      if (
        turnPricingSource !== undefined &&
        (runPricingSource === undefined ||
          PRICING_SOURCE_PRECEDENCE[turnPricingSource] >
            PRICING_SOURCE_PRECEDENCE[runPricingSource])
      ) {
        runPricingSource = turnPricingSource
      }

      session.totalSteps += 1
      session.totalTokensIn += turnOutcome.usage.tokensIn
      session.totalTokensOut += turnOutcome.usage.tokensOut
      session.totalCostUsd = Number((session.totalCostUsd + turnOutcome.usage.costUsd).toFixed(8))

      yield {
        type: 'usage',
        sessionId: session.id,
        step: nextStep,
        tokensIn: turnOutcome.usage.tokensIn,
        tokensOut: turnOutcome.usage.tokensOut,
        costUsd: turnOutcome.usage.costUsd,
        totalCostUsd: session.totalCostUsd,
      }

      const assistantMsg: AgentMessage = {
        ...turnOutcome.message,
        tokensEstimate:
          turnOutcome.message.tokensEstimate ??
          estimateMessageTokens(turnOutcome.message, this.tokenEstimator),
      }
      session.messages.push(assistantMsg)
      latestAssistantText = assistantMsg.content

      // Check cost ceiling immediately after accounting for this turn
      if (
        runCostUsd > params.maxCostUsd ||
        (runCostUsd >= params.maxCostUsd && turnOutcome.toolCalls.length > 0)
      ) {
        if (turnOutcome.toolCalls.length > 0) {
          this.sealSkippedToolCalls(session, turnOutcome.toolCalls, 'max_cost_exceeded')
        }
        stopReason = 'max_cost_exceeded'
        break
      }

      // No tool calls -> natural completion!
      if (turnOutcome.toolCalls.length === 0) {
        stopReason = 'completed'
        break
      }

      // Model requested tool calls, but we have reached `maxSteps` -> stop before executing/looping again!
      if (steps >= params.maxSteps) {
        this.sealSkippedToolCalls(session, turnOutcome.toolCalls, 'max_steps_exceeded')
        stopReason = 'max_steps_exceeded'
        break
      }

      // Tool-loop breaker: 3 consecutive identical `(toolName, canonicalJson(args))` batches -> break fast!
      const currentBatchSig = computeToolBatchSig(turnOutcome.toolCalls)
      if (currentBatchSig === lastToolBatchSig) {
        consecutiveToolRepeatCount += 1
      } else {
        lastToolBatchSig = currentBatchSig
        consecutiveToolRepeatCount = 1
      }
      if (consecutiveToolRepeatCount >= 3) {
        this.sealSkippedToolCalls(session, turnOutcome.toolCalls, 'tool_loop_detected')
        session.error = `Tool loop detected: identical tool call(s) (${turnOutcome.toolCalls.map((t) => t.name).join(', ')}) repeated 3 consecutive times`
        stopReason = 'tool_loop_detected'
        break
      }

      if (await this.isRunCancelledInStore(session.id, operationId, activeSessionStore, session.actorKey)) {
        this.sealSkippedToolCalls(session, turnOutcome.toolCalls, 'cancelled')
        stopReason = 'cancelled'
        break
      }

      // Classify requested tool calls: immediate (no approval / session rule) vs approval-gated
      const channel = createToolEventChannel()
      const batchEntries: ToolBatchEntry[] = []
      const pendingApprovals: AgentToolCall[] = []

      for (const tc of turnOutcome.toolCalls) {
        const ctx = this.buildToolContext({
          session,
          operationId,
          actorKey,
          toolCallId: tc.id,
          step: steps,
          signal: params.signal,
          meta: params.meta ?? session.meta,
          channel,
          sessionStore: activeSessionStore,
          env: params.runtimeOverrides?.env,
          requestId: params.runtimeOverrides?.requestId,
        })
        const prep = this.prepareToolCall(tc, ctx, activeToolRegistry)
        if (prep.kind === 'error') {
          batchEntries.push({ tc, kind: 'error', errorPayload: prep.errorPayload })
          continue
        }

        yield {
          type: 'tool_input_available',
          sessionId: session.id,
          step: steps,
          toolCallId: tc.id,
          toolName: tc.name,
          args: prep.parsedArgs,
        }

        let execute = !prep.requiresApproval
        if (prep.requiresApproval) {
          const autoApproved =
            prep.risk !== 'high' &&
            !this.isSessionTainted(session) &&
            this.hasSessionApprovalRule(session, tc.name, prep.parsedArgs)
          if (autoApproved) {
            execute = true
            await this.appendApprovalAudit(session, {
              toolCallId: tc.id,
              toolName: tc.name,
              actorKey,
              args: prep.parsedArgs,
              decision: 'approved',
              scope: 'session',
              auto: true,
            })
          } else {
            pendingApprovals.push(tc)
            yield {
              type: 'tool_approval_requested',
              sessionId: session.id,
              step: steps,
              toolCallId: tc.id,
              toolName: tc.name,
              args: prep.parsedArgs,
              risk: prep.risk,
              ...(prep.reason ? { reason: prep.reason } : {}),
              sessionAllowable: prep.risk !== 'high',
            }
          }
        }

        if (execute) {
          batchEntries.push({
            tc,
            kind: 'execute',
            registered: prep.registered,
            parsedArgs: prep.parsedArgs,
            ctx,
          })
          // Prompt-injection guard: untrusted (uploaded) content entering the context suspends
          // session-scoped auto-approval for the lifetime of this session.
          if (
            await this.toolCallTouchesUntrustedContext({
              session,
              toolName: tc.name,
              parsedArgs: prep.parsedArgs,
              files: params.files,
            })
          ) {
            this.markSessionTainted(session)
          }
        }
      }

      const batchOffloaded: string[] = yield* this.runToolBatch({
        session,
        step: steps,
        entries: batchEntries,
        channel,
        files: params.files,
      })
      offloadedArtifacts.push(...batchOffloaded)

      if (
        params.signal?.aborted ||
        (await this.isRunCancelledInStore(session.id, operationId, activeSessionStore, session.actorKey))
      ) {
        stopReason = 'cancelled'
        break
      }

      if (pendingApprovals.length > 0) {
        session.pendingApprovals = pendingApprovals
        session.status = 'awaiting_approval'
        session.stopReason = 'awaiting_approval'
        delete session.error
        session.updatedAt = new Date(this.now()).toISOString()
        await activeSessionStore.save(session)

        yield {
          type: 'approval_required',
          sessionId: session.id,
          pendingToolCalls: pendingApprovals,
        }

        stopReason = 'awaiting_approval'
        break
      }

      session.updatedAt = new Date(this.now()).toISOString()
      await activeSessionStore.save(session)
    }
    } catch (err) {
      if (params.signal?.aborted || isAbortLikeError(err)) {
        session.pendingApprovals = []
        session.status = 'active'
        session.stopReason = 'cancelled'
        delete session.error
      } else {
        session.status = 'failed'
        session.stopReason = 'error'
        session.error = err instanceof Error && err.message ? err.message : String(err)
      }
      session.updatedAt = new Date(this.now()).toISOString()
      this.upsertSessionRunEntry(session, {
        runId: operationId,
        actorKey,
        finished: true,
        outcome: session.stopReason === 'cancelled' ? 'cancelled' : 'failed',
        updatedAt: session.updatedAt,
      })
      await activeSessionStore.save(session).catch(() => undefined)
      throw err
    }

    const result = await finalize(stopReason)
    if (stopReason === 'cancelled') {
      yield {
        type: 'run_end',
        sessionId: session.id,
        operationId,
        stopReason: 'cancelled',
        cancelled: true,
        result,
      }
      return result
    }
    yield { type: 'run_complete', sessionId: session.id, result }
    return result
  }
}

export function createAgent(options: AgentOptions): StatefulAgent {
  return new StatefulAgent(options)
}

export type AgentLoopOptions = AgentOptions
export const createAgentLoop = createAgent

// ---------------------------------------------------------------------------
// Edge SSE Streaming & Standard HTTP Handlers (`POST /chat`, `POST /approve`, `POST /files`, `GET /sessions/:id`)
// ---------------------------------------------------------------------------

export interface AgentSseResponseOptions {
  status?: number
  headers?: Record<string, string>
  signal?: AbortSignal
  runId?: string
  exposeInternalErrors?: boolean
  onFrame?: (frame: AgentSseRecordedFrame, event: AgentStreamEvent) => void
  onComplete?: () => Promise<void> | void
}

function sanitizeSseField(value: string): string {
  return value.replace(/[\r\n]+/g, '')
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  return (err as { name?: unknown }).name === 'AbortError'
}

/**
 * Wraps an `AsyncIterable<AgentStreamEvent>` into a standard Web Fetch `Response`
 * (`Content-Type: text/event-stream`, `Cache-Control: no-cache`) ready for Cloudflare Workers & Hono.
 * Honors `options.signal` and stream cancellation cleanly without throwing unhandled rejections.
 */
export function createAgentSseResponse(
  stream: AsyncIterable<AgentStreamEvent>,
  options: AgentSseResponseOptions = {},
): Response {
  const encoder = new TextEncoder()
  const signal = options.signal

  let iterator: AsyncIterator<AgentStreamEvent> | null = null
  let closed = false
  let onAbort: (() => void) | null = null

  const cleanupSignal = () => {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
      onAbort = null
    }
  }

  const returnIteratorSafely = () => {
    const it = iterator
    iterator = null
    if (it && typeof it.return === 'function') {
      void Promise.resolve()
        .then(() => it.return!())
        .catch(() => undefined)
    }
  }

  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      let runId: string | null = options.runId ? sanitizeSseField(options.runId) : null
      let seq = 0
      let completedCalled = false
      const runOnComplete = async () => {
        if (completedCalled) return
        completedCalled = true
        if (options.onComplete) {
          try {
            await options.onComplete()
          } catch {
            // Never break SSE close on persistence/callback failure
          }
        }
      }
      const frameEvent = (event: AgentStreamEvent): string => {
        if (!runId) {
          const rawRunId =
            event.type === 'run_start' && event.operationId ? event.operationId : makeId('run')
          runId = sanitizeSseField(rawRunId)
        }
        seq += 1
        const stamped = { ...event, runId, seq, ts: new Date().toISOString() }
        const data = JSON.stringify(stamped)
        const id = sanitizeSseField(`${runId}:${seq}`)
        const safeEventType = sanitizeSseField(event.type)
        options.onFrame?.({ id, event: safeEventType, data, seq }, stamped)
        return `id: ${id}\nevent: ${safeEventType}\ndata: ${data}\n\n`
      }
      const enqueue = (chunk: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          closed = true
        }
      }
      const close = () => {
        if (closed) return
        closed = true
        cleanupSignal()
        try {
          controller.close()
        } catch {
          // Controller already closed or cancelled
        }
      }

      if (signal?.aborted) {
        await runOnComplete()
        close()
        return
      }

      iterator = stream[Symbol.asyncIterator]()

      let resolveAbort: (() => void) | null = null
      const abortPromise = signal
        ? new Promise<'aborted'>((resolve) => {
            resolveAbort = () => resolve('aborted')
            onAbort = () => {
              resolveAbort?.()
              returnIteratorSafely()
              void runOnComplete()
              close()
            }
            signal.addEventListener('abort', onAbort, { once: true })
          })
        : null

      try {
        while (!closed && !signal?.aborted) {
          const it = iterator
          if (!it) break
          const nextPromise = it.next()
          if (abortPromise) {
            nextPromise.catch(() => undefined)
          }
          const outcome = abortPromise
            ? await Promise.race([
                nextPromise.then((res) => ({ kind: 'next' as const, res })),
                abortPromise.then(() => ({ kind: 'aborted' as const })),
              ])
            : { kind: 'next' as const, res: await nextPromise }

          if (outcome.kind === 'aborted' || closed || signal?.aborted) {
            returnIteratorSafely()
            await runOnComplete()
            close()
            return
          }
          if (outcome.res.done) {
            break
          }
          const event = outcome.res.value
          enqueue(frameEvent(event))
        }
        await runOnComplete()
        if (!closed && !signal?.aborted) {
          enqueue('data: [DONE]\n\n')
        }
        close()
      } catch (err) {
        if (closed || signal?.aborted || isAbortLikeError(err)) {
          returnIteratorSafely()
          await runOnComplete()
          close()
          return
        }
        const code = err instanceof AisaasError ? err.code : 'INTERNAL_ERROR'
        const message =
          err instanceof AisaasError
            ? err.message
            : options.exposeInternalErrors && err instanceof Error
              ? err.message
              : 'Internal server error'
        const errorEvent: AgentStreamEvent = {
          type: 'error',
          sessionId: '',
          code,
          message,
        }
        enqueue(frameEvent(errorEvent))
        await runOnComplete()
        enqueue('data: [DONE]\n\n')
        close()
      } finally {
        cleanupSignal()
        iterator = null
        if (!completedCalled) {
          void runOnComplete()
        }
      }
    },
    cancel() {
      closed = true
      cleanupSignal()
      returnIteratorSafely()
      if (options.onComplete) {
        void Promise.resolve()
          .then(() => options.onComplete?.())
          .catch(() => undefined)
      }
    },
  })

  return new Response(readable, {
    status: options.status ?? 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...(options.headers ?? {}),
    },
  })
}

/**
 * Parses an Edge SSE `Response` (or `ReadableStream<Uint8Array>`) produced by `createAgentSseResponse`
 * back into typed `AgentStreamEvent` objects.
 */
export async function* parseAgentSseStream(
  source: Response | ReadableStream<Uint8Array>,
): AsyncGenerator<AgentStreamEvent, void, void> {
  const stream = source instanceof Response ? source.body : source
  if (!stream) return

  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let dataLines: string[] = []

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        buffer += decoder.decode()
        break
      }
      buffer += decoder.decode(value, { stream: true })

      let idx = buffer.indexOf('\n')
      while (idx !== -1) {
        const raw = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw

        if (line === '') {
          if (dataLines.length > 0) {
            const joined = dataLines.join('\n').trim()
            dataLines = []
            if (joined === '[DONE]') {
              return
            }
            if (joined.length > 0) {
              yield JSON.parse(joined) as AgentStreamEvent
            }
          }
        } else if (line.startsWith('data:')) {
          dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5))
        }

        idx = buffer.indexOf('\n')
      }
    }

    if (dataLines.length > 0) {
      const joined = dataLines.join('\n').trim()
      if (joined.length > 0 && joined !== '[DONE]') {
        yield JSON.parse(joined) as AgentStreamEvent
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export interface AgentActorContext {
  actorKey: string
}

export interface AgentAttachmentRef {
  path: string
  name?: string
  mimeType?: string
  size?: number
}

export interface AgentUploadedFile {
  path: string
  name: string
  mimeType: string
  size: number
  mirroredToSandbox?: boolean
}

export interface AgentRequestRuntimeOverrides extends AgentRunRuntimeOverrides {
  actorKey?: string
  environment?: 'local' | 'sandbox' | 'production' | string
  qaAuthSecret?: string
  systemPrompt?: string
  maxSteps?: number
  maxCostUsd?: number
  meta?: Record<string, unknown>
  corsHeaders?: Record<string, string>
  workspaceFs?: AgentWorkspaceFS | null
  sandbox?: SandboxAdapter | null
  resolveActorKey?: AgentHttpHandlerOptions['resolveActorKey']
  resolveWorkspaceFs?: AgentHttpHandlerOptions['resolveWorkspaceFs']
  resolveSandbox?: AgentHttpHandlerOptions['resolveSandbox']
  destroySandboxAfterBatch?: boolean
  destroySandboxAfterRun?: boolean
  waitUntil?: (promise: Promise<unknown>) => void
}

export interface AgentHttpHandlerOptions {
  basePath?: string
  /** Deployment environment used to gate production QA cost-tagging (`'production'` requires server-verified `qaAuthSecret`). */
  environment?: 'local' | 'sandbox' | 'production' | string
  /** Server-configured shared secret required for `X-AISaaS-QA-Secret` verification in production. */
  qaAuthSecret?: string
  defaultStream?: boolean
  exposeInternalErrors?: boolean
  allowClientOverrides?: boolean
  corsHeaders?: Record<string, string>
  resolveActorKey?: (request: Request) => Promise<string | null | undefined> | string | null | undefined
  resolveWorkspaceFs?: (
    actor: AgentActorContext,
    request: Request,
  ) => Promise<AgentWorkspaceFS | null> | AgentWorkspaceFS | null
  resolveSandbox?: (
    actor: AgentActorContext,
    request: Request,
  ) => Promise<SandboxAdapter | null> | SandboxAdapter | null
  /** Optional per-request runtime overrides resolver (allows module-level singleton handlers to bind Worker `env` dynamically). */
  resolveRuntime?: (
    request: Request,
  ) => Promise<AgentRequestRuntimeOverrides | undefined> | AgentRequestRuntimeOverrides | undefined
  /**
   * Production cost-control lifecycle mode (recommended for pay-per-use microVMs such as
   * Cloudflare Containers or E2B, and for TTL-GC'd runners):
   * - `POST /files` stores uploads only in `workspaceFs` (zero sandbox wake-up on upload).
   * - `GET /files` and `GET /files/download` serve from `workspaceFs` without waking the sandbox.
   * - `uploads/` are lazily mirrored into the sandbox right before an approved `bash_exec` runs.
   * - Generated `outputs/` are mirrored back into `workspaceFs` immediately after execution.
   * Requires `resolveWorkspaceFs` to be configured; ignored when only `resolveSandbox` exists.
   */
  lazySandbox?: boolean
  /**
   * Persist newly created sandbox `outputs/` files back into `workspaceFs` (R2/D1) right after
   * sandbox tool execution (default `true`). Ensures downloads never 404 after sandbox GC/sleep.
   */
  persistSandboxOutputsToWorkspace?: boolean
  /**
   * When `true`, calls `sandbox.destroy()` after each sandbox tool batch finishes and its outputs
   * have been persisted to `workspaceFs` (useful for strictly ephemeral pay-per-second microVMs).
   */
  destroySandboxAfterBatch?: boolean
  /**
   * When `true`, keeps the sandbox alive across multiple steps within a single run (`run` / `approve`)
   * and calls `sandbox.destroy()` once at the end of the run if any sandbox tool executed.
   */
  destroySandboxAfterRun?: boolean
  maxUploadBytes?: number
  maxUploadsPerRequest?: number
  uploadDir?: string
  /** Directory listed by `GET /files?dir=outputs` (default `outputs`; keep in sync with `AgentOptions.outputsDir`). */
  outputsDir?: string
  /** Maximum SSE frames retained per run in memory for `GET /runs/:runId/events` (default 200). */
  maxRunEventBufferSize?: number
  /** Maximum active + recent runs retained in memory on this handler instance (default 50). */
  maxTrackedRuns?: number
  /**
   * How long `POST /runs/:runId/cancel` waits for an in-memory run to stop before answering
   * `202 { status: 'cancelling', confirmed: false }` (default 5000 ms).
   */
  cancelWaitMs?: number
}

export type AgentHandlersOptions = AgentHttpHandlerOptions

export interface AgentHandlers {
  handleChat(request: Request, runtimeOverrides?: AgentRequestRuntimeOverrides): Promise<Response>
  handleApprove(
    request: Request,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
  handleSession(
    request: Request,
    sessionId?: string | AgentRequestRuntimeOverrides,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
  handleFiles(request: Request, runtimeOverrides?: AgentRequestRuntimeOverrides): Promise<Response>
  /** `GET <basePath>/files?dir=uploads|outputs` */
  handleListFiles(
    request: Request,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
  /** `GET <basePath>/files/download?path=` */
  handleDownloadFile(
    request: Request,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
  /** `GET <basePath>/sessions` */
  handleListSessions(
    request: Request,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
  /** `GET <basePath>/runs/:runId/events` (resumable SSE via `Last-Event-ID`) */
  handleRunEvents(
    request: Request,
    runId?: string | AgentRequestRuntimeOverrides,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
  /** `POST <basePath>/runs/:runId/cancel` (explicit server-side cancellation) */
  handleCancelRun(
    request: Request,
    runId?: string | AgentRequestRuntimeOverrides,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
  handleRequest(
    request: Request,
    runtimeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response>
}

const CHAT_CLIENT_OVERRIDE_FIELDS = ['systemPrompt', 'messages', 'maxSteps', 'maxCostUsd'] as const
const APPROVE_CLIENT_OVERRIDE_FIELDS = ['maxSteps', 'maxCostUsd'] as const
const MAX_UPLOAD_FILENAME_LENGTH = 96

const TEXT_UPLOAD_EXTENSIONS = new Set([
  '.txt',
  '.csv',
  '.tsv',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.ndjson',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.liquid',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.sql',
  '.graphql',
  '.gql',
  '.svg',
  '.log',
])

const EXTENSION_MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.liquid': 'text/plain',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'application/toml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.sql': 'application/sql',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

function getFileExtension(filename: string): string {
  const dotIdx = filename.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === filename.length - 1) return ''
  return filename.slice(dotIdx).toLowerCase()
}

function sanitizeUploadFilename(rawName: unknown): string {
  if (typeof rawName !== 'string') return 'upload.txt'
  // Strip null bytes and ASCII control characters
  const withoutControls = rawName.replace(/[\x00-\x1f\x7f]/g, '').trim()
  // Strip any directory prefix (/ or \) by taking the last non-empty segment
  const segments = withoutControls.split(/[/\\]+/).filter((s) => s.length > 0)
  const basename = segments.length > 0 ? segments[segments.length - 1] : ''

  // Keep only [A-Za-z0-9._-], replace other runs with '_', collapse consecutive dots
  let cleaned = basename
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')

  if (!cleaned || /^_+$/.test(cleaned)) {
    return 'upload.txt'
  }

  // If stem before extension is empty or underscores only (e.g. "中文.md" -> "_.md"), normalize stem
  const extIdx = cleaned.lastIndexOf('.')
  if (extIdx > 0) {
    const rawStem = cleaned.slice(0, extIdx).replace(/^_+|_+$/g, '')
    const ext = cleaned.slice(extIdx)
    cleaned = rawStem ? `${rawStem}${ext}` : `upload${ext}`
  } else {
    const trimmedStem = cleaned.replace(/^_+|_+$/g, '')
    cleaned = trimmedStem || 'upload.txt'
  }

  if (cleaned.length > MAX_UPLOAD_FILENAME_LENGTH) {
    const dotIdx = cleaned.lastIndexOf('.')
    if (dotIdx > 0 && cleaned.length - dotIdx <= 16) {
      const ext = cleaned.slice(dotIdx)
      const stemBudget = Math.max(1, MAX_UPLOAD_FILENAME_LENGTH - ext.length)
      cleaned = `${cleaned.slice(0, stemBudget)}${ext}`
    } else {
      cleaned = cleaned.slice(0, MAX_UPLOAD_FILENAME_LENGTH)
    }
  }

  return cleaned || 'upload.txt'
}

function deduplicateUploadFilename(safeName: string, usedNames: Set<string>): string {
  if (!usedNames.has(safeName)) {
    usedNames.add(safeName)
    return safeName
  }
  const dotIdx = safeName.lastIndexOf('.')
  const hasExt = dotIdx > 0 && safeName.length - dotIdx <= 16
  const stem = hasExt ? safeName.slice(0, dotIdx) : safeName
  const ext = hasExt ? safeName.slice(dotIdx) : ''
  let counter = 2
  while (true) {
    const suffix = `-${counter}`
    const stemBudget = Math.max(1, MAX_UPLOAD_FILENAME_LENGTH - ext.length - suffix.length)
    const candidate = `${stem.slice(0, stemBudget)}${suffix}${ext}`
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate)
      return candidate
    }
    counter += 1
  }
}

function resolveUploadMimeType(rawMime: string | undefined, filename: string): string {
  const cleaned = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (cleaned && cleaned !== 'application/octet-stream') {
    return cleaned
  }
  const ext = getFileExtension(filename)
  if (ext && EXTENSION_MIME_TYPES[ext]) {
    return EXTENSION_MIME_TYPES[ext]
  }
  return cleaned || 'application/octet-stream'
}

function isTextUploadFile(mimeType: string, filename: string): boolean {
  const normalizedMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (
    normalizedMime.startsWith('text/') ||
    normalizedMime === 'application/json' ||
    normalizedMime === 'application/xml' ||
    normalizedMime === 'application/javascript' ||
    normalizedMime === 'application/x-javascript' ||
    normalizedMime === 'application/ecmascript' ||
    normalizedMime === 'application/yaml' ||
    normalizedMime === 'application/x-yaml' ||
    normalizedMime === 'application/toml' ||
    normalizedMime === 'application/sql' ||
    normalizedMime === 'application/x-ndjson' ||
    normalizedMime === 'image/svg+xml' ||
    normalizedMime.endsWith('+json') ||
    normalizedMime.endsWith('+xml')
  ) {
    return true
  }
  const ext = getFileExtension(filename)
  return ext.length > 0 && TEXT_UPLOAD_EXTENSIONS.has(ext)
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const cleaned = raw.replace(/\s+/g, '')
  if (cleaned.length === 0) return new Uint8Array(0)
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid base64 file content')
  }
  const padLen = (4 - (cleaned.length % 4)) % 4
  const padded = cleaned + '='.repeat(padLen)
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid base64 file content')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function sanitizeInlineMetaText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim()
  return cleaned.length > 0 ? cleaned.slice(0, 160) : undefined
}

function formatAttachmentsContextBlock(attachments: readonly AgentAttachmentRef[]): string {
  const lines = attachments.map((att) => {
    const metaParts: string[] = []
    if (att.name) metaParts.push(`name: ${att.name}`)
    if (att.mimeType) metaParts.push(`mime: ${att.mimeType}`)
    if (att.size !== undefined) metaParts.push(`size: ${att.size} bytes`)
    if (att.mimeType && !isTextUploadFile(att.mimeType, att.name ?? att.path)) {
      metaParts.push('binary: metadata only, do not read as text')
    }
    const suffix = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : ''
    return `- path: ${att.path}${suffix}`
  })
  return [
    '<attached_files>',
    ...lines,
    '</attached_files>',
    'Use `fs_read` (or sandbox `/workspace/<path>` with `bash_exec` if available) to inspect attached files before answering.',
  ].join('\n')
}

interface PendingUploadItem {
  rawName: string
  mimeType?: string
  bytes: Uint8Array
}

async function* resumeAfterFirst(
  first: IteratorResult<AgentStreamEvent, AgentRunResult>,
  gen: AsyncGenerator<AgentStreamEvent, AgentRunResult, void>,
): AsyncGenerator<AgentStreamEvent, void, void> {
  if (first.done) return
  yield first.value
  yield* gen
}

const ATTACHMENTS_BLOCK_PREFIX = /^<attached_files>[\s\S]*?<\/attached_files>\n[^\n]*\n*/

function deriveSessionTitle(session: AgentSession): string {
  const firstUser = session.messages.find((m) => m.role === 'user')
  if (!firstUser) return ''
  const text = firstUser.content.replace(ATTACHMENTS_BLOCK_PREFIX, '').replace(/\s+/g, ' ').trim()
  return text.length > 60 ? text.slice(0, 60) : text
}

function findForbiddenClientOverrides(
  body: Record<string, unknown>,
  fields: readonly string[],
): string[] {
  return fields.filter(
    (field) => Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined,
  )
}

function findForbiddenClientMetaKeys(body: Record<string, unknown>): string[] {
  const found: string[] = []
  for (const containerKey of ['meta', 'metadata'] as const) {
    const raw = body[containerKey]
    if (!isPlainObject(raw)) continue
    for (const reserved of RESERVED_AGENT_META_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw, reserved)) {
        found.push(`${containerKey}.${reserved}`)
      }
    }
  }
  return found
}

function agentJsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...headers,
    },
  })
}

const PROTOCOL_ERROR_CODES = new Set(['INVALID_EDITED_ARGS', 'SESSION_SCOPE_NOT_ALLOWED'])

function agentErrorResponse(
  err: unknown,
  exposeInternalErrors: boolean,
  headers: Record<string, string>,
): Response {
  if (err instanceof AisaasError) {
    const protocolCode =
      typeof err.details?.code === 'string' && PROTOCOL_ERROR_CODES.has(err.details.code)
        ? err.details.code
        : undefined
    return agentJsonResponse(
      {
        ok: false,
        ...(protocolCode ? { error: protocolCode } : {}),
        code: protocolCode ?? err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      err.status,
      headers,
    )
  }
  return agentJsonResponse(
    {
      ok: false,
      code: 'INTERNAL_ERROR',
      message:
        exposeInternalErrors && err instanceof Error ? err.message : 'Internal server error',
    },
    500,
    headers,
  )
}

async function parseJsonObjectBody(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text()
  if (raw.trim().length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid JSON request body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AisaasError('VALIDATION_ERROR', 'Request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function wantsSseStream(
  request: Request,
  url: URL,
  bodyStreamFlag: unknown,
  defaultStream: boolean,
): boolean {
  if (typeof bodyStreamFlag === 'boolean') return bodyStreamFlag
  const queryFlag = url.searchParams.get('stream')
  if (queryFlag === 'true' || queryFlag === '1') return true
  if (queryFlag === 'false' || queryFlag === '0') return false
  const accept = request.headers.get('accept') ?? ''
  if (accept.includes('text/event-stream')) return true
  return defaultStream
}

export const AGENT_SID_COOKIE_NAME = 'aisaas_agent_sid'
const AGENT_SID_COOKIE_RE = /^asid_[0-9a-f]{32}$/
const AGENT_SID_COOKIE_MAX_AGE_SECONDS = 2_592_000

function parseAgentSidCookie(request: Request): string | null {
  const cookieHeader = request.headers.get('cookie')
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) continue
    const name = part.slice(0, eqIdx).trim()
    if (name !== AGENT_SID_COOKIE_NAME) continue
    const value = part.slice(eqIdx + 1).trim()
    return AGENT_SID_COOKIE_RE.test(value) ? value : null
  }
  return null
}

function generateAgentSid(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0')
  }
  return `asid_${hex}`
}

function buildAgentSidSetCookieHeader(sid: string, url: URL): string {
  const base = `${AGENT_SID_COOKIE_NAME}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AGENT_SID_COOKIE_MAX_AGE_SECONDS}`
  return url.protocol === 'https:' ? `${base}; Secure` : base
}

/**
 * Creates modular, Edge-ready HTTP handlers (`handleChat`, `handleApprove`, `handleSession`,
 * `handleFiles`, and unified `handleRequest`) for an `AgentInstance`.
 */
export function createAgentHandlers(
  agent: AgentInstance,
  options: AgentHandlersOptions = {},
): AgentHandlers {
  const cleanBasePath = (options.basePath ?? '').trim().replace(/\/+$/, '')
  const exposeErrors = options.exposeInternalErrors ?? false
  const allowClientOverrides = options.allowClientOverrides ?? false
  const extraHeaders = options.corsHeaders ?? {}
  const maxUploadBytes =
    typeof options.maxUploadBytes === 'number' && options.maxUploadBytes > 0
      ? Math.floor(options.maxUploadBytes)
      : DEFAULT_AGENT_MAX_UPLOAD_BYTES
  const maxUploadsPerRequest =
    typeof options.maxUploadsPerRequest === 'number' && options.maxUploadsPerRequest > 0
      ? Math.floor(options.maxUploadsPerRequest)
      : DEFAULT_AGENT_MAX_UPLOADS_PER_REQUEST
  const normalizedUploadDir = normalizeWorkspacePath(
    options.uploadDir ?? DEFAULT_AGENT_UPLOAD_DIR,
    { allowEmpty: true },
  )
  const hasActorResolver = typeof options.resolveActorKey === 'function'

  const resolveEffectiveRuntime = async (
    request: Request,
    direct?: AgentRequestRuntimeOverrides,
  ): Promise<AgentRequestRuntimeOverrides | undefined> => {
    const fromCallback = options.resolveRuntime ? await options.resolveRuntime(request) : undefined
    if (!fromCallback) return direct
    if (!direct) return fromCallback
    return { ...fromCallback, ...direct }
  }

  const resolveRequestActor = async (
    request: Request,
    url: URL,
    rt?: AgentRequestRuntimeOverrides,
  ): Promise<{ actorKey: string; setCookie?: string }> => {
    if (typeof rt?.actorKey === 'string' && rt.actorKey.trim().length > 0) {
      return { actorKey: rt.actorKey.trim() }
    }
    const actorResolver = rt?.resolveActorKey ?? (hasActorResolver ? options.resolveActorKey : undefined)
    if (actorResolver) {
      const resolvedActorRaw = await actorResolver(request)
      if (typeof resolvedActorRaw === 'string' && resolvedActorRaw.trim().length > 0) {
        return { actorKey: resolvedActorRaw.trim() }
      }
    }
    const existingSid = parseAgentSidCookie(request)
    if (existingSid) {
      return { actorKey: `cookie:${existingSid}` }
    }
    const freshSid = generateAgentSid()
    return {
      actorKey: `cookie:${freshSid}`,
      setCookie: buildAgentSidSetCookieHeader(freshSid, url),
    }
  }

  const headersWithCookie = (
    setCookie?: string,
    rt?: AgentRequestRuntimeOverrides,
  ): Record<string, string> => {
    const base = rt?.corsHeaders ? { ...extraHeaders, ...rt.corsHeaders } : { ...extraHeaders }
    if (rt?.requestId && !('x-request-id' in base) && !('X-Request-Id' in base)) {
      base['x-request-id'] = rt.requestId
    }
    return setCookie ? { ...base, 'set-cookie': setCookie } : base
  }

  const normalizedOutputsDir = normalizeWorkspacePath(
    options.outputsDir ?? DEFAULT_AGENT_OUTPUTS_DIR,
  )
  const hasStaticFileBackends = Boolean(options.resolveWorkspaceFs || options.resolveSandbox)
  const hasAnyFileBackends = (rt?: AgentRequestRuntimeOverrides): boolean =>
    Boolean(
      hasStaticFileBackends ||
        rt?.workspaceFs !== undefined ||
        rt?.sandbox !== undefined ||
        rt?.resolveWorkspaceFs ||
        rt?.resolveSandbox,
    )
  const resolveSessionStore = (rt?: AgentRequestRuntimeOverrides): AgentSessionStore =>
    rt?.sessionStore ?? agent.sessionStore
  const getOwnedSessionFromStore = async (
    sessionId: string,
    callerActorKey: string,
    rt?: AgentRequestRuntimeOverrides,
  ): Promise<AgentSession | null> => {
    if (!rt?.sessionStore) {
      return await agent.getSession(sessionId, callerActorKey)
    }
    const session = await rt.sessionStore.get(sessionId)
    if (session) {
      assertSessionOwnership(session, callerActorKey)
    }
    return session
  }
  const maxRunEventBufferSize =
    typeof options.maxRunEventBufferSize === 'number' && options.maxRunEventBufferSize > 0
      ? Math.floor(options.maxRunEventBufferSize)
      : DEFAULT_MAX_BUFFERED_RUN_EVENTS
  const maxTrackedRuns =
    typeof options.maxTrackedRuns === 'number' && options.maxTrackedRuns > 0
      ? Math.floor(options.maxTrackedRuns)
      : DEFAULT_MAX_TRACKED_RUNS

  interface RunEventSubscriber {
    onFrame: (frame: AgentSseRecordedFrame) => void
    onComplete: () => void
  }

  interface TrackedRunRecord {
    runId: string
    sessionId?: string
    actorKey: string
    sessionStore: AgentSessionStore
    waitUntil?: (promise: Promise<unknown>) => void
    controller: AbortController
    /** Signal of the HTTP request that started the run (aborts when the client disconnects). */
    clientSignal?: AbortSignal
    finished: boolean
    cancelled: boolean
    /** How the run actually ended, derived from `run_end` / `error` frames or the JSON result. */
    outcome?: 'completed' | 'cancelled' | 'failed'
    /** Resolves once `finishTrackedRun` has run (lets `/cancel` wait for confirmation). */
    done: Promise<void>
    resolveDone: () => void
    frames: AgentSseRecordedFrame[]
    subscribers: Set<RunEventSubscriber>
    updatedAt: number
  }

  const trackedRuns = new Map<string, TrackedRunRecord>()
  const makeTrackedRunKey = (actorKey: string, runId: string): string => `${actorKey}\0${runId}`

  const findTrackedRunForCaller = (
    callerActorKey: string,
    runId: string,
  ): TrackedRunRecord | undefined => {
    const own = trackedRuns.get(makeTrackedRunKey(callerActorKey, runId))
    if (own) {
      assertRunOwnership(own.actorKey, callerActorKey, runId)
      return own
    }
    for (const rec of trackedRuns.values()) {
      if (rec.runId === runId) {
        assertRunOwnership(rec.actorKey, callerActorKey, runId)
      }
    }
    return undefined
  }

  const evictFinishedTrackedRuns = (): void => {
    if (trackedRuns.size <= maxTrackedRuns) return
    const finishedKeys: Array<{ key: string; updatedAt: number }> = []
    for (const [key, rec] of trackedRuns.entries()) {
      if (rec.finished) finishedKeys.push({ key, updatedAt: rec.updatedAt })
    }
    finishedKeys.sort((a, b) => a.updatedAt - b.updatedAt)
    let toDrop = trackedRuns.size - maxTrackedRuns
    for (const item of finishedKeys) {
      if (toDrop <= 0) break
      trackedRuns.delete(item.key)
      toDrop -= 1
    }
  }

  const registerTrackedRun = (params: {
    runId: string
    sessionId?: string
    actorKey: string
    sessionStore: AgentSessionStore
    waitUntil?: (promise: Promise<unknown>) => void
    controller: AbortController
    clientSignal?: AbortSignal
  }): TrackedRunRecord => {
    let resolveDone!: () => void
    const done = new Promise<void>((resolveFn) => {
      resolveDone = resolveFn
    })
    const record: TrackedRunRecord = {
      runId: params.runId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      actorKey: params.actorKey,
      sessionStore: params.sessionStore,
      ...(params.waitUntil ? { waitUntil: params.waitUntil } : {}),
      controller: params.controller,
      ...(params.clientSignal ? { clientSignal: params.clientSignal } : {}),
      finished: false,
      cancelled: false,
      done,
      resolveDone,
      frames: [],
      subscribers: new Set(),
      updatedAt: Date.now(),
    }
    trackedRuns.set(makeTrackedRunKey(params.actorKey, params.runId), record)
    evictFinishedTrackedRuns()
    return record
  }

  const recordRunFrame = (
    record: TrackedRunRecord,
    frame: AgentSseRecordedFrame,
    event: AgentStreamEvent,
  ): void => {
    if (!record.sessionId && typeof event.sessionId === 'string' && event.sessionId.length > 0) {
      record.sessionId = event.sessionId
    }
    if (event.type === 'run_end') {
      record.outcome = event.cancelled || event.stopReason === 'cancelled' ? 'cancelled' : 'completed'
    } else if (event.type === 'run_complete') {
      noteTrackedRunResult(record, event.result)
    } else if (event.type === 'error') {
      record.outcome = 'failed'
    }
    record.frames.push(frame)
    if (record.frames.length > maxRunEventBufferSize) {
      record.frames.splice(0, record.frames.length - maxRunEventBufferSize)
    }
    record.updatedAt = Date.now()
    for (const sub of record.subscribers) {
      try {
        sub.onFrame(frame)
      } catch {
        // Ignore individual subscriber failure
      }
    }
  }

  const persistRunEventsToSession = async (record: TrackedRunRecord): Promise<void> => {
    if (!record.sessionId || record.frames.length === 0) return
    try {
      const store = record.sessionStore
      const session = await store.get(record.sessionId)
      if (!session) return
      const existingMap = isPlainObject(session.meta?.runEvents)
        ? ({ ...(session.meta!.runEvents as Record<string, AgentPersistedRunEventLog>) })
        : {}
      const boundedFrames =
        record.frames.length > MAX_PERSISTED_RUN_EVENT_FRAMES
          ? record.frames.slice(record.frames.length - MAX_PERSISTED_RUN_EVENT_FRAMES)
          : [...record.frames]
      existingMap[record.runId] = {
        runId: record.runId,
        actorKey: record.actorKey,
        finished: true,
        outcome:
          record.outcome === 'completed'
            ? 'completed'
            : record.outcome === 'failed'
              ? 'failed'
              : record.cancelled
                ? 'cancelled'
                : record.clientSignal?.aborted
                  ? 'disconnected'
                  : record.outcome === 'cancelled'
                    ? 'cancelled'
                    : 'unknown',
        frames: boundedFrames,
        updatedAt: new Date().toISOString(),
      }
      const entries = Object.entries(existingMap).sort(([, a], [, b]) =>
        (a?.updatedAt ?? '').localeCompare(b?.updatedAt ?? ''),
      )
      while (entries.length > MAX_PERSISTED_RUNS_PER_SESSION) {
        const [oldestId] = entries.shift()!
        delete existingMap[oldestId]
      }
      session.meta = { ...(session.meta ?? {}), runEvents: existingMap }
      await store.save(session)
    } catch {
      // Never fail a completed run because of best-effort event log persistence
    }
  }

  const noteTrackedRunResult = (record: TrackedRunRecord, result: AgentRunResult): void => {
    record.outcome =
      result.cancelled === true || result.stopReason === 'cancelled' ? 'cancelled' : 'completed'
  }

  /**
   * Terminal status reported by `/runs/:runId/cancel` for a finished run:
   * `cancelled` (stopped by an explicit cancel), `already_finished` (ended on its own),
   * `failed`, `disconnected` (client stream dropped without a cancel request), or `unknown`.
   */
  const describeFinishedRun = (
    record: TrackedRunRecord,
  ): 'cancelled' | 'already_finished' | 'failed' | 'disconnected' | 'unknown' => {
    if (record.outcome === 'completed') return 'already_finished'
    if (record.outcome === 'failed') return 'failed'
    if (record.cancelled) return 'cancelled'
    if (record.clientSignal?.aborted) return 'disconnected'
    if (record.outcome === 'cancelled') return 'cancelled'
    return 'unknown'
  }

  const finishedRunCancelBody = (record: TrackedRunRecord): Record<string, unknown> => {
    const status = describeFinishedRun(record)
    return status === 'cancelled'
      ? { ok: true, runId: record.runId, cancelled: true, status, confirmed: true }
      : { ok: true, runId: record.runId, cancelled: false, status }
  }

  const describePersistedRun = (
    entry: AgentPersistedRunEventLog,
  ): 'cancelled' | 'already_finished' | 'failed' | 'disconnected' | 'unknown' => {
    if (entry.outcome === 'cancelled') return 'cancelled'
    if (entry.outcome === 'completed') return 'already_finished'
    if (entry.outcome === 'failed') return 'failed'
    if (entry.outcome === 'disconnected') return 'disconnected'
    if (entry.outcome === 'unknown') return 'unknown'
    if (Array.isArray(entry.frames)) {
      for (let i = entry.frames.length - 1; i >= 0; i -= 1) {
        const frame = entry.frames[i]
        if (!frame) continue
        if (frame.event === 'run_end') {
          try {
            const parsed = JSON.parse(frame.data) as { cancelled?: unknown; stopReason?: unknown }
            return parsed.cancelled === true || parsed.stopReason === 'cancelled'
              ? 'cancelled'
              : 'already_finished'
          } catch {
            return 'already_finished'
          }
        }
        if (frame.event === 'error') {
          return 'failed'
        }
      }
    }
    return 'already_finished'
  }

  const persistedRunCancelBody = (
    runId: string,
    entry: AgentPersistedRunEventLog,
  ): Record<string, unknown> => {
    const status = describePersistedRun(entry)
    return status === 'cancelled'
      ? { ok: true, runId, cancelled: true, status, confirmed: true }
      : { ok: true, runId, cancelled: false, status }
  }

  const cancelWaitMs =
    typeof options.cancelWaitMs === 'number' && options.cancelWaitMs >= 0
      ? Math.floor(options.cancelWaitMs)
      : DEFAULT_CANCEL_WAIT_MS

  const waitForTrackedRunFinish = async (record: TrackedRunRecord): Promise<boolean> => {
    if (record.finished) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<false>((resolveFn) => {
      timer = setTimeout(() => resolveFn(false), cancelWaitMs)
    })
    try {
      return await Promise.race([record.done.then(() => true as const), timedOut])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const finishTrackedRun = async (record: TrackedRunRecord): Promise<void> => {
    if (record.finished) return
    record.finished = true
    record.updatedAt = Date.now()
    const persistPromise = persistRunEventsToSession(record)
    record.waitUntil?.(persistPromise)
    await persistPromise
    record.resolveDone()
    const subs = [...record.subscribers]
    record.subscribers.clear()
    for (const sub of subs) {
      try {
        sub.onComplete()
      } catch {
        // Ignore subscriber close failure
      }
    }
    evictFinishedTrackedRuns()
  }

  const persistSandboxOutputs = options.persistSandboxOutputsToWorkspace !== false
  const defaultDestroyAfterBatch = Boolean(options.destroySandboxAfterBatch)
  const defaultDestroyAfterRun = Boolean(options.destroySandboxAfterRun)

  const isLazySandboxActive = (rt?: AgentRequestRuntimeOverrides): boolean =>
    Boolean(
      options.lazySandbox &&
        (options.resolveWorkspaceFs || rt?.workspaceFs !== undefined || rt?.resolveWorkspaceFs),
    )

  const resolveWorkspaceBackend = async (
    actor: AgentActorContext,
    request: Request,
    rt?: AgentRequestRuntimeOverrides,
  ): Promise<AgentWorkspaceFS | null> => {
    if (rt?.workspaceFs !== undefined) return rt.workspaceFs
    if (rt?.resolveWorkspaceFs) return await rt.resolveWorkspaceFs(actor, request)
    return options.resolveWorkspaceFs ? await options.resolveWorkspaceFs(actor, request) : null
  }

  const resolveSandboxBackend = async (
    actor: AgentActorContext,
    request: Request,
    rt?: AgentRequestRuntimeOverrides,
  ): Promise<SandboxAdapter | null> => {
    const raw =
      rt?.sandbox !== undefined
        ? rt.sandbox
        : rt?.resolveSandbox
          ? await rt.resolveSandbox(actor, request)
          : options.resolveSandbox
            ? await options.resolveSandbox(actor, request)
            : null
    if (
      raw &&
      raw.isDefaultSandboxId &&
      typeof raw.forActor === 'function' &&
      actor.actorKey.trim().length > 0
    ) {
      return raw.forActor(actor.actorKey)
    }
    return raw
  }

  const syncUploadsToSandbox = async (
    workspaceFs: AgentWorkspaceFS,
    sandbox: SandboxAdapter,
  ): Promise<void> => {
    const uploadFiles = await workspaceFs
      .list(normalizedUploadDir, { recursive: true })
      .catch(() => [] as WorkspaceFileStat[])
    if (uploadFiles.length === 0) return

    const existingInSandbox = new Map<string, WorkspaceFileStat>()
    const sandboxUploads = await sandbox.fs
      .list(normalizedUploadDir, { recursive: true })
      .catch(() => [] as WorkspaceFileStat[])
    for (const st of sandboxUploads) {
      existingInSandbox.set(st.path, st)
    }

    for (const fileStat of uploadFiles) {
      const existing = existingInSandbox.get(fileStat.path)
      const srcUpdatedMs = fileStat.updatedAt ? Date.parse(fileStat.updatedAt) : Number.NaN
      const dstUpdatedMs = existing?.updatedAt ? Date.parse(existing.updatedAt) : Number.NaN
      const isUpToDate =
        Boolean(existing) &&
        existing!.size === fileStat.size &&
        Number.isFinite(srcUpdatedMs) &&
        Number.isFinite(dstUpdatedMs) &&
        dstUpdatedMs >= srcUpdatedMs
      if (isUpToDate) continue
      const mimeType = guessMimeType(fileStat.path, fileStat.contentType)
      const bytes =
        typeof workspaceFs.readBytes === 'function'
          ? await workspaceFs.readBytes(fileStat.path)
          : null
      if (bytes !== null) {
        await sandbox.fs.write(fileStat.path, bytes, { contentType: mimeType })
      } else {
        const text = await workspaceFs.read(fileStat.path, { maxBytes: Number.MAX_SAFE_INTEGER })
        await sandbox.fs.write(fileStat.path, text.content, { contentType: mimeType })
      }
    }
  }

  const buildRunFileWiring = (
    actorKey: string,
    request: Request,
    rt?: AgentRequestRuntimeOverrides,
  ):
    | {
        resolveFileSources: (opts?: { includeSandbox?: boolean }) => Promise<AgentFileSource[]>
        filesBasePath: string
        beforeSandboxToolBatch?: () => Promise<void>
        afterSandboxToolBatch?: () => Promise<void>
        afterSandboxRun?: () => Promise<void>
        persistSandboxOutputsToWorkspace: boolean
      }
    | undefined => {
    if (!hasAnyFileBackends(rt)) return undefined
    const lazySandbox = isLazySandboxActive(rt)
    const destroyAfterBatch = rt?.destroySandboxAfterBatch ?? defaultDestroyAfterBatch
    const destroyAfterRun = rt?.destroySandboxAfterRun ?? defaultDestroyAfterRun
    let cachedWorkspace: Promise<AgentWorkspaceFS | null> | null = null
    let cachedSandbox: Promise<SandboxAdapter | null> | null = null
    const getWorkspace = () => {
      if (!cachedWorkspace) cachedWorkspace = resolveWorkspaceBackend({ actorKey }, request, rt)
      return cachedWorkspace
    }
    const getSandbox = () => {
      if (!cachedSandbox) cachedSandbox = resolveSandboxBackend({ actorKey }, request, rt)
      return cachedSandbox
    }

    return {
      filesBasePath: cleanBasePath,
      persistSandboxOutputsToWorkspace: persistSandboxOutputs,
      resolveFileSources: async (opts) => {
        const includeSandbox = opts?.includeSandbox ?? true
        const sources: AgentFileSource[] = []
        const workspaceFs = await getWorkspace()
        if (workspaceFs) sources.push({ fs: workspaceFs, kind: 'workspace' })
        if (includeSandbox) {
          const sandbox = await getSandbox()
          if (sandbox) sources.push({ fs: sandbox.fs, kind: 'sandbox' })
        }
        return sources
      },
      ...(lazySandbox
        ? {
            beforeSandboxToolBatch: async () => {
              const [workspaceFs, sandbox] = await Promise.all([getWorkspace(), getSandbox()])
              if (workspaceFs && sandbox) {
                await syncUploadsToSandbox(workspaceFs, sandbox)
              }
            },
          }
        : {}),
      ...(destroyAfterBatch
        ? {
            afterSandboxToolBatch: async () => {
              const sandbox = await getSandbox()
              if (sandbox) {
                await sandbox.destroy()
                cachedSandbox = null
              }
            },
          }
        : {}),
      ...(destroyAfterRun && !destroyAfterBatch
        ? {
            afterSandboxRun: async () => {
              const sandbox = cachedSandbox ? await cachedSandbox.catch(() => null) : null
              if (sandbox) {
                await sandbox.destroy()
                cachedSandbox = null
              }
            },
          }
        : {}),
    }
  }

  const extractAgentRuntimeFields = (
    request: Request,
    rt?: AgentRequestRuntimeOverrides,
  ): AgentRunRuntimeOverrides => {
    const resolvedEnvironment =
      rt?.environment ??
      (typeof rt?.env?.ENVIRONMENT === 'string' ? rt.env.ENVIRONMENT : undefined) ??
      options.environment
    const resolvedQaSecret =
      rt?.qaAuthSecret ??
      (typeof rt?.env?.AISAAS_QA_AUTH_SECRET === 'string'
        ? rt.env.AISAAS_QA_AUTH_SECRET
        : undefined) ??
      options.qaAuthSecret
    const qaDetected =
      rt?.isQa ??
      isQaAgentRequest(request, {
        ...(resolvedEnvironment !== undefined ? { environment: resolvedEnvironment } : {}),
        ...(resolvedQaSecret !== undefined ? { qaAuthSecret: resolvedQaSecret } : {}),
        ...(rt?.env ? { env: rt.env } : {}),
      })
    return {
      ...(rt?.router ? { router: rt.router } : {}),
      ...(rt?.model ? { model: rt.model } : {}),
      ...(rt?.sessionStore ? { sessionStore: rt.sessionStore } : {}),
      ...(rt?.tools ? { tools: rt.tools } : {}),
      ...(rt?.extraTools ? { extraTools: rt.extraTools } : {}),
      ...(rt?.checkQuota ? { checkQuota: rt.checkQuota } : {}),
      ...(qaDetected
        ? { isQa: true, trafficClass: rt?.trafficClass ?? 'qa' }
        : rt?.trafficClass
          ? { trafficClass: rt.trafficClass }
          : {}),
      ...(rt?.env ? { env: rt.env } : {}),
      ...(rt?.requestId ? { requestId: rt.requestId } : {}),
      ...(rt?.apiKey !== undefined ? { apiKey: rt.apiKey } : {}),
      ...(rt?.baseUrl !== undefined ? { baseUrl: rt.baseUrl } : {}),
      ...(rt?.onUsageCost ? { onUsageCost: rt.onUsageCost } : {}),
    }
  }

  const methodNotAllowed = (message: string, rt?: AgentRequestRuntimeOverrides): Response =>
    agentJsonResponse({ ok: false, code: 'VALIDATION_ERROR', message }, 405, headersWithCookie(undefined, rt))

  const filesNotConfigured = (setCookie?: string, rt?: AgentRequestRuntimeOverrides): Response =>
    agentJsonResponse(
      {
        ok: false,
        error: 'WORKSPACE_FS_NOT_CONFIGURED',
        code: 'WORKSPACE_FS_NOT_CONFIGURED',
        message: 'Workspace filesystem is not configured for file uploads',
      },
      501,
      headersWithCookie(setCookie, rt),
    )

  const handleChat = async (
    request: Request,
    directOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'POST') {
      return agentJsonResponse(
        { ok: false, code: 'VALIDATION_ERROR', message: 'Method not allowed; use POST /chat' },
        405,
        baseHeaders,
      )
    }

    const url = new URL(request.url, 'https://agent.local')
    let setCookie: string | undefined

    try {
      const resolved = await resolveRequestActor(request, url, rt)
      const actorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const respHeaders = headersWithCookie(setCookie, rt)
      const body = await parseJsonObjectBody(request)
      const forbiddenMetaKeys = findForbiddenClientMetaKeys(body)
      if (forbiddenMetaKeys.length > 0) {
        return agentJsonResponse(
          {
            ok: false,
            error: 'CLIENT_OVERRIDE_FORBIDDEN',
            code: 'CLIENT_OVERRIDE_FORBIDDEN',
            message: `Reserved session meta keys are forbidden: ${forbiddenMetaKeys.join(', ')}`,
            fields: forbiddenMetaKeys,
          },
          400,
          respHeaders,
        )
      }
      if (!allowClientOverrides) {
        const forbiddenFields = findForbiddenClientOverrides(body, CHAT_CLIENT_OVERRIDE_FIELDS)
        if (forbiddenFields.length > 0) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'CLIENT_OVERRIDE_FORBIDDEN',
              code: 'VALIDATION_ERROR',
              message: `Client override fields are forbidden: ${forbiddenFields.join(', ')}`,
              fields: forbiddenFields,
            },
            400,
            respHeaders,
          )
        }
      }

      // Validate optional attachments array
      let validatedAttachments: AgentAttachmentRef[] = []
      if (body.attachments !== undefined) {
        if (!Array.isArray(body.attachments)) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'INVALID_ATTACHMENT_PATH',
              code: 'INVALID_ATTACHMENT_PATH',
              message: '"attachments" must be an array of { path, name?, mimeType?, size? }',
            },
            400,
            respHeaders,
          )
        }
        if (body.attachments.length > DEFAULT_AGENT_MAX_CHAT_ATTACHMENTS) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'TOO_MANY_ATTACHMENTS',
              code: 'TOO_MANY_ATTACHMENTS',
              message: `Maximum ${DEFAULT_AGENT_MAX_CHAT_ATTACHMENTS} attachments allowed per chat request`,
            },
            400,
            respHeaders,
          )
        }
        for (const rawAtt of body.attachments) {
          if (typeof rawAtt !== 'object' || rawAtt === null || Array.isArray(rawAtt)) {
            return agentJsonResponse(
              {
                ok: false,
                error: 'INVALID_ATTACHMENT_PATH',
                code: 'INVALID_ATTACHMENT_PATH',
                message: 'Each attachment must be an object with a valid workspace "path"',
              },
              400,
              respHeaders,
            )
          }
          const rec = rawAtt as Record<string, unknown>
          if (typeof rec.path !== 'string' || rec.path.trim().length === 0) {
            return agentJsonResponse(
              {
                ok: false,
                error: 'INVALID_ATTACHMENT_PATH',
                code: 'INVALID_ATTACHMENT_PATH',
                message: 'Attachment requires a non-empty string "path"',
              },
              400,
              respHeaders,
            )
          }
          let normalizedPath: string
          try {
            normalizedPath = normalizeWorkspacePath(rec.path)
          } catch (pathErr) {
            return agentJsonResponse(
              {
                ok: false,
                error: 'INVALID_ATTACHMENT_PATH',
                code: 'INVALID_ATTACHMENT_PATH',
                message:
                  pathErr instanceof Error
                    ? pathErr.message
                    : `Invalid attachment path: ${rec.path}`,
              },
              400,
              respHeaders,
            )
          }
          const cleanName = sanitizeInlineMetaText(rec.name)
          const cleanMime = sanitizeInlineMetaText(rec.mimeType)
          const cleanSize =
            typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size >= 0
              ? Math.floor(rec.size)
              : undefined
          validatedAttachments.push({
            path: normalizedPath,
            ...(cleanName !== undefined ? { name: cleanName } : {}),
            ...(cleanMime !== undefined ? { mimeType: cleanMime } : {}),
            ...(cleanSize !== undefined ? { size: cleanSize } : {}),
          })
        }
      }

      const regenerateFrom =
        typeof body.regenerateFrom === 'string' && body.regenerateFrom.trim().length > 0
          ? body.regenerateFrom.trim()
          : undefined
      if (body.regenerateFrom !== undefined && !regenerateFrom) {
        throw new AisaasError('VALIDATION_ERROR', '"regenerateFrom" must be a non-empty string')
      }
      if (
        regenerateFrom &&
        (typeof body.sessionId !== 'string' || body.sessionId.trim().length === 0)
      ) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          'POST /chat with "regenerateFrom" requires a non-empty "sessionId"',
        )
      }

      let prompt = typeof body.prompt === 'string' ? body.prompt : undefined
      let messages =
        allowClientOverrides && Array.isArray(body.messages)
          ? (body.messages as AgentRunInput['messages'])
          : undefined
      if (
        !regenerateFrom &&
        (!prompt || prompt.trim().length === 0) &&
        (!messages || messages.length === 0)
      ) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          allowClientOverrides
            ? 'POST /chat requires a non-empty "prompt" or "messages" field'
            : 'POST /chat requires a non-empty "prompt" field',
        )
      }

      if (validatedAttachments.length > 0) {
        const attachmentBlock = formatAttachmentsContextBlock(validatedAttachments)
        if (prompt !== undefined && prompt.trim().length > 0) {
          prompt = `${attachmentBlock}\n\n${prompt}`
        } else if (messages && messages.length > 0) {
          const clonedMessages = [...messages]
          let injected = false
          for (let i = clonedMessages.length - 1; i >= 0; i--) {
            if (clonedMessages[i].role === 'user') {
              clonedMessages[i] = {
                ...clonedMessages[i],
                content: `${attachmentBlock}\n\n${clonedMessages[i].content}`,
              }
              injected = true
              break
            }
          }
          messages = clonedMessages
          if (!injected) {
            prompt = attachmentBlock
          }
        }
      }

      const clientMeta =
        typeof body.meta === 'object' && body.meta !== null && !Array.isArray(body.meta)
          ? (body.meta as Record<string, unknown>)
          : typeof body.metadata === 'object' &&
              body.metadata !== null &&
              !Array.isArray(body.metadata)
            ? (body.metadata as Record<string, unknown>)
            : undefined
      const mergedMeta =
        clientMeta && rt?.meta
          ? { ...clientMeta, ...rt.meta }
          : (rt?.meta ?? clientMeta)

      const operationId =
        typeof body.operationId === 'string' && body.operationId.trim().length > 0
          ? body.operationId.trim()
          : makeId('op')
      const runController = new AbortController()
      const composite = createCompositeAbortController([request.signal, runController.signal])
      const activeStore = resolveSessionStore(rt)
      const runtimeFields = extractAgentRuntimeFields(request, rt)

      const effectiveSystemPrompt =
        rt?.systemPrompt ??
        (allowClientOverrides && typeof body.systemPrompt === 'string'
          ? body.systemPrompt
          : undefined)
      const effectiveMaxSteps =
        rt?.maxSteps ??
        (allowClientOverrides && typeof body.maxSteps === 'number' ? body.maxSteps : undefined)
      const effectiveMaxCostUsd =
        rt?.maxCostUsd ??
        (allowClientOverrides && typeof body.maxCostUsd === 'number'
          ? body.maxCostUsd
          : undefined)

      const runInput: AgentRunInput = {
        ...runtimeFields,
        ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
        actorKey,
        operationId,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(messages !== undefined ? { messages } : {}),
        ...(regenerateFrom !== undefined ? { regenerateFrom } : {}),
        ...(effectiveSystemPrompt !== undefined ? { systemPrompt: effectiveSystemPrompt } : {}),
        ...(effectiveMaxSteps !== undefined ? { maxSteps: effectiveMaxSteps } : {}),
        ...(effectiveMaxCostUsd !== undefined ? { maxCostUsd: effectiveMaxCostUsd } : {}),
        ...(mergedMeta !== undefined ? { meta: mergedMeta } : {}),
        signal: composite.signal,
      }
      const chatFileWiring = buildRunFileWiring(actorKey, request, rt)
      if (chatFileWiring) {
        Object.assign(runInput, chatFileWiring)
      }

      if (wantsSseStream(request, url, body.stream, options.defaultStream ?? false)) {
        if (runInput.sessionId) {
          await getOwnedSessionFromStore(runInput.sessionId, actorKey, rt)
        }
        const record = registerTrackedRun({
          runId: operationId,
          sessionId: runInput.sessionId,
          actorKey,
          sessionStore: activeStore,
          waitUntil: rt?.waitUntil,
          controller: runController,
          clientSignal: request.signal,
        })
        let streamIterable: AsyncIterable<AgentStreamEvent>
        if (regenerateFrom) {
          try {
            const gen = agent.stream(runInput)
            const first = await gen.next()
            streamIterable = resumeAfterFirst(first, gen)
          } catch (err) {
            composite.cleanup()
            trackedRuns.delete(makeTrackedRunKey(actorKey, operationId))
            throw err
          }
        } else {
          streamIterable = agent.stream(runInput)
        }
        return createAgentSseResponse(streamIterable, {
          headers: respHeaders,
          signal: request.signal,
          runId: operationId,
          exposeInternalErrors: exposeErrors,
          onFrame: (frame, ev) => recordRunFrame(record, frame, ev),
          onComplete: async () => {
            composite.cleanup()
            await finishTrackedRun(record)
          },
        })
      }

      const record = registerTrackedRun({
        runId: operationId,
        sessionId: runInput.sessionId,
        actorKey,
        sessionStore: activeStore,
        waitUntil: rt?.waitUntil,
        controller: runController,
        clientSignal: request.signal,
      })
      try {
        const result = await agent.run(runInput)
        record.sessionId = result.sessionId
        noteTrackedRunResult(record, result)
        return agentJsonResponse({ ok: true, ...result }, 200, respHeaders)
      } catch (err) {
        record.outcome = 'failed'
        throw err
      } finally {
        composite.cleanup()
        await finishTrackedRun(record)
      }
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleApprove = async (
    request: Request,
    directOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'POST') {
      return agentJsonResponse(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Method not allowed; use POST /approve',
        },
        405,
        baseHeaders,
      )
    }

    const url = new URL(request.url, 'https://agent.local')
    let setCookie: string | undefined

    try {
      const resolved = await resolveRequestActor(request, url, rt)
      const approveActorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const respHeaders = headersWithCookie(setCookie, rt)
      const body = await parseJsonObjectBody(request)
      const forbiddenMetaKeys = findForbiddenClientMetaKeys(body)
      if (forbiddenMetaKeys.length > 0) {
        return agentJsonResponse(
          {
            ok: false,
            error: 'CLIENT_OVERRIDE_FORBIDDEN',
            code: 'CLIENT_OVERRIDE_FORBIDDEN',
            message: `Reserved session meta keys are forbidden: ${forbiddenMetaKeys.join(', ')}`,
            fields: forbiddenMetaKeys,
          },
          400,
          respHeaders,
        )
      }
      if (!allowClientOverrides) {
        const forbiddenFields = findForbiddenClientOverrides(body, APPROVE_CLIENT_OVERRIDE_FIELDS)
        if (forbiddenFields.length > 0) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'CLIENT_OVERRIDE_FORBIDDEN',
              code: 'VALIDATION_ERROR',
              message: `Client override fields are forbidden: ${forbiddenFields.join(', ')}`,
              fields: forbiddenFields,
            },
            400,
            respHeaders,
          )
        }
      }
      if (typeof body.sessionId !== 'string' || body.sessionId.trim().length === 0) {
        throw new AisaasError('VALIDATION_ERROR', 'POST /approve requires a non-empty "sessionId"')
      }
      const hasDecisions = isPlainObject(body.decisions)
      const hasApprovals = isPlainObject(body.approvals)
      if (!hasDecisions && !hasApprovals) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          'POST /approve requires a "decisions" (or legacy "approvals") map of toolCallId -> { approved, scope?, reason?, editedArgs? }',
        )
      }

      const approveFileWiring = buildRunFileWiring(approveActorKey, request, rt)
      const activeStore = resolveSessionStore(rt)
      const runtimeFields = extractAgentRuntimeFields(request, rt)

      const operationId =
        typeof body.operationId === 'string' && body.operationId.trim().length > 0
          ? body.operationId.trim()
          : makeId('op')
      const runController = new AbortController()
      const composite = createCompositeAbortController([request.signal, runController.signal])
      const effectiveMaxSteps =
        rt?.maxSteps ??
        (allowClientOverrides && typeof body.maxSteps === 'number' ? body.maxSteps : undefined)
      const effectiveMaxCostUsd =
        rt?.maxCostUsd ??
        (allowClientOverrides && typeof body.maxCostUsd === 'number'
          ? body.maxCostUsd
          : undefined)

      const resumeInput: AgentResumeApprovalInput = {
        ...runtimeFields,
        sessionId: body.sessionId,
        ...(hasApprovals
          ? { approvals: body.approvals as Record<string, AgentApprovalDecision> }
          : {}),
        ...(hasDecisions
          ? { decisions: body.decisions as Record<string, AgentApprovalDecision> }
          : {}),
        actorKey: approveActorKey,
        operationId,
        ...(effectiveMaxSteps !== undefined ? { maxSteps: effectiveMaxSteps } : {}),
        ...(effectiveMaxCostUsd !== undefined ? { maxCostUsd: effectiveMaxCostUsd } : {}),
        ...(rt?.meta ? { meta: rt.meta } : {}),
        ...(approveFileWiring ?? {}),
        signal: composite.signal,
      }

      if (wantsSseStream(request, url, body.stream, false)) {
        await getOwnedSessionFromStore(resumeInput.sessionId, approveActorKey, rt)
        const record = registerTrackedRun({
          runId: operationId,
          sessionId: resumeInput.sessionId,
          actorKey: approveActorKey,
          sessionStore: activeStore,
          waitUntil: rt?.waitUntil,
          controller: runController,
          clientSignal: request.signal,
        })
        // Prime the generator so decision validation errors (INVALID_EDITED_ARGS,
        // SESSION_SCOPE_NOT_ALLOWED, ...) surface as HTTP 400 instead of an in-stream error.
        let first: IteratorResult<AgentStreamEvent, AgentRunResult>
        const gen = agent.streamResumeApproval(resumeInput)
        try {
          first = await gen.next()
        } catch (err) {
          composite.cleanup()
          trackedRuns.delete(makeTrackedRunKey(approveActorKey, operationId))
          throw err
        }
        return createAgentSseResponse(resumeAfterFirst(first, gen), {
          headers: respHeaders,
          signal: request.signal,
          runId: operationId,
          exposeInternalErrors: exposeErrors,
          onFrame: (frame, ev) => recordRunFrame(record, frame, ev),
          onComplete: async () => {
            composite.cleanup()
            await finishTrackedRun(record)
          },
        })
      }

      const record = registerTrackedRun({
        runId: operationId,
        sessionId: resumeInput.sessionId,
        actorKey: approveActorKey,
        sessionStore: activeStore,
        waitUntil: rt?.waitUntil,
        controller: runController,
        clientSignal: request.signal,
      })
      try {
        const result = await agent.resumeApproval(resumeInput)
        noteTrackedRunResult(record, result)
        return agentJsonResponse({ ok: true, ...result }, 200, respHeaders)
      } catch (err) {
        record.outcome = 'failed'
        throw err
      } finally {
        composite.cleanup()
        await finishTrackedRun(record)
      }
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleSession = async (
    request: Request,
    sessionIdOrOverrides?: string | AgentRequestRuntimeOverrides,
    maybeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const explicitSessionId =
      typeof sessionIdOrOverrides === 'string' ? sessionIdOrOverrides : undefined
    const directOverrides =
      typeof sessionIdOrOverrides === 'object' && sessionIdOrOverrides !== null
        ? sessionIdOrOverrides
        : maybeOverrides
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'GET') {
      return agentJsonResponse(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Method not allowed; use GET /sessions/:id',
        },
        405,
        baseHeaders,
      )
    }

    const url = new URL(request.url, 'https://agent.local')
    let setCookie: string | undefined

    try {
      const resolved = await resolveRequestActor(request, url, rt)
      const sessionActorKey = resolved.actorKey
      setCookie = resolved.setCookie
      let sessionId = explicitSessionId
      if (!sessionId) {
        const match = /\/sessions\/([^/]+)\/?$/.exec(url.pathname)
        if (!match) {
          throw new AisaasError('VALIDATION_ERROR', 'GET /sessions/:id requires a session id')
        }
        sessionId = decodeURIComponent(match[1])
      }
      const session = await getOwnedSessionFromStore(sessionId, sessionActorKey, rt)
      if (!session) {
        throw new AisaasError('NOT_FOUND', `Agent session "${sessionId}" not found`)
      }
      const toolRecords = isPlainObject(session.meta?.toolExecutionRecords)
        ? (session.meta!.toolExecutionRecords as Record<string, AgentToolExecutionRecord>)
        : {}
      const approvalAudit = Array.isArray(session.meta?.approvalAudit)
        ? (session.meta!.approvalAudit as AgentApprovalAuditEntry[])
        : []
      const enrichedSession: AgentSession = {
        ...session,
        meta: {
          ...(session.meta ?? {}),
          toolExecutionRecords: toolRecords,
          approvalAudit,
        },
      }
      return agentJsonResponse(
        { ok: true, session: enrichedSession, toolRecords },
        200,
        headersWithCookie(setCookie, rt),
      )
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleFiles = async (
    request: Request,
    directOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method === 'GET') {
      return handleListFiles(request, rt)
    }
    if (method !== 'POST') {
      return agentJsonResponse(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Method not allowed; use POST /files or GET /files',
        },
        405,
        baseHeaders,
      )
    }

    const url = new URL(request.url, 'https://agent.local')
    let setCookie: string | undefined

    try {
      if (!hasAnyFileBackends(rt)) {
        return agentJsonResponse(
          {
            ok: false,
            error: 'WORKSPACE_FS_NOT_CONFIGURED',
            code: 'WORKSPACE_FS_NOT_CONFIGURED',
            message: 'Workspace filesystem is not configured for file uploads',
          },
          501,
          baseHeaders,
        )
      }

      const resolved = await resolveRequestActor(request, url, rt)
      const actorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const respHeaders = headersWithCookie(setCookie, rt)
      const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
      const encoder = new TextEncoder()
      const decoder = new TextDecoder('utf-8')

      const maxRequestBodyBytes = contentType.includes('multipart/form-data')
        ? maxUploadsPerRequest * (maxUploadBytes + 512) + 512
        : maxUploadsPerRequest * (Math.ceil(maxUploadBytes * 1.4) + 256) + 256
      const contentLengthHeader = request.headers.get('content-length')
      if (contentLengthHeader) {
        const declaredBytes = Number.parseInt(contentLengthHeader, 10)
        if (Number.isFinite(declaredBytes) && declaredBytes > maxRequestBodyBytes) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'FILE_TOO_LARGE',
              code: 'FILE_TOO_LARGE',
              message: `Upload request body exceeds maximum allowed size for ${maxUploadsPerRequest} file(s) (max ${maxUploadBytes} bytes each)`,
            },
            413,
            respHeaders,
          )
        }
      }

      const pendingItems: PendingUploadItem[] = []

      if (contentType.includes('multipart/form-data')) {
        let formData: FormData
        try {
          formData = await request.formData()
        } catch {
          throw new AisaasError('VALIDATION_ERROR', 'Invalid multipart/form-data request body')
        }

        const rawEntries = [...formData.getAll('file'), ...formData.getAll('files')]
        const fileEntries: Blob[] = []
        for (const entry of rawEntries) {
          if (
            entry !== null &&
            typeof entry === 'object' &&
            typeof (entry as Blob).arrayBuffer === 'function'
          ) {
            fileEntries.push(entry as Blob)
          }
        }

        if (fileEntries.length === 0) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'NO_FILES_PROVIDED',
              code: 'NO_FILES_PROVIDED',
              message: 'No files provided in multipart/form-data fields "file" or "files"',
            },
            400,
            respHeaders,
          )
        }
        if (fileEntries.length > maxUploadsPerRequest) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'TOO_MANY_FILES',
              code: 'TOO_MANY_FILES',
              message: `Maximum ${maxUploadsPerRequest} files allowed per request`,
            },
            400,
            respHeaders,
          )
        }

        for (const fileEntry of fileEntries) {
          if (typeof fileEntry.size === 'number' && fileEntry.size > maxUploadBytes) {
            return agentJsonResponse(
              {
                ok: false,
                error: 'FILE_TOO_LARGE',
                code: 'FILE_TOO_LARGE',
                message: `Uploaded file exceeds maximum allowed size of ${maxUploadBytes} bytes`,
              },
              413,
              respHeaders,
            )
          }
          const bytes = new Uint8Array(await fileEntry.arrayBuffer())
          if (bytes.byteLength > maxUploadBytes) {
            return agentJsonResponse(
              {
                ok: false,
                error: 'FILE_TOO_LARGE',
                code: 'FILE_TOO_LARGE',
                message: `Uploaded file exceeds maximum allowed size of ${maxUploadBytes} bytes`,
              },
              413,
              respHeaders,
            )
          }
          const rawName =
            'name' in fileEntry && typeof (fileEntry as File).name === 'string'
              ? (fileEntry as File).name
              : 'upload.txt'
          pendingItems.push({
            rawName,
            mimeType: typeof fileEntry.type === 'string' ? fileEntry.type : undefined,
            bytes,
          })
        }
      } else if (contentType.includes('application/json') || contentType === '') {
        const body = await parseJsonObjectBody(request)

        let rawItems: unknown[]
        if (Array.isArray(body.files)) {
          rawItems = body.files
        } else if (
          typeof body.content === 'string' ||
          typeof body.filename === 'string' ||
          typeof body.name === 'string'
        ) {
          rawItems = [body]
        } else {
          rawItems = []
        }

        if (rawItems.length === 0) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'NO_FILES_PROVIDED',
              code: 'NO_FILES_PROVIDED',
              message: 'No files provided in JSON upload body',
            },
            400,
            respHeaders,
          )
        }
        if (rawItems.length > maxUploadsPerRequest) {
          return agentJsonResponse(
            {
              ok: false,
              error: 'TOO_MANY_FILES',
              code: 'TOO_MANY_FILES',
              message: `Maximum ${maxUploadsPerRequest} files allowed per request`,
            },
            400,
            respHeaders,
          )
        }

        for (const item of rawItems) {
          if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            throw new AisaasError(
              'VALIDATION_ERROR',
              'Each upload entry must be an object with "filename" and "content"',
            )
          }
          const rec = item as Record<string, unknown>
          if (typeof rec.content !== 'string') {
            throw new AisaasError(
              'VALIDATION_ERROR',
              'Each JSON upload entry requires a string "content" field',
            )
          }
          const encoding = rec.encoding ?? 'utf8'
          if (encoding !== 'utf8' && encoding !== 'base64') {
            throw new AisaasError(
              'VALIDATION_ERROR',
              `Unsupported upload encoding "${String(encoding)}"; expected "utf8" or "base64"`,
            )
          }
          const bytes =
            encoding === 'base64'
              ? decodeBase64ToBytes(rec.content)
              : encoder.encode(rec.content)

          if (bytes.byteLength > maxUploadBytes) {
            return agentJsonResponse(
              {
                ok: false,
                error: 'FILE_TOO_LARGE',
                code: 'FILE_TOO_LARGE',
                message: `Uploaded file exceeds maximum allowed size of ${maxUploadBytes} bytes`,
              },
              413,
              respHeaders,
            )
          }

          const rawName =
            typeof rec.filename === 'string'
              ? rec.filename
              : typeof rec.name === 'string'
                ? rec.name
                : 'upload.txt'
          const rawMime =
            typeof rec.contentType === 'string'
              ? rec.contentType
              : typeof rec.mimeType === 'string'
                ? rec.mimeType
                : undefined

          pendingItems.push({
            rawName,
            mimeType: rawMime,
            bytes,
          })
        }
      } else {
        return agentJsonResponse(
          {
            ok: false,
            error: 'UNSUPPORTED_CONTENT_TYPE',
            code: 'VALIDATION_ERROR',
            message: 'POST /files requires multipart/form-data or application/json',
          },
          400,
          respHeaders,
        )
      }

      const actor: AgentActorContext = { actorKey }

      const workspaceFs = await resolveWorkspaceBackend(actor, request, rt)
      // In lazySandbox mode, uploads stay in durable workspaceFs (R2/D1) and are mirrored into
      // the sandbox only right before an approved bash_exec runs (zero wake-up on upload).
      const sandbox =
        isLazySandboxActive(rt) && workspaceFs ? null : await resolveSandboxBackend(actor, request, rt)

      if (!workspaceFs && !sandbox) {
        return agentJsonResponse(
          {
            ok: false,
            error: 'WORKSPACE_FS_NOT_CONFIGURED',
            code: 'WORKSPACE_FS_NOT_CONFIGURED',
            message: 'Workspace filesystem is not configured for file uploads',
          },
          501,
          respHeaders,
        )
      }

      const usedNames = new Set<string>()
      const uploadedFiles: AgentUploadedFile[] = []

      for (const item of pendingItems) {
        const safeBase = sanitizeUploadFilename(item.rawName)
        const uniqueName = deduplicateUploadFilename(safeBase, usedNames)
        const relativeCandidate = normalizedUploadDir
          ? `${normalizedUploadDir}/${uniqueName}`
          : uniqueName
        const normalizedPath = normalizeWorkspacePath(relativeCandidate)
        const mimeType = resolveUploadMimeType(item.mimeType, uniqueName)
        const payload: string | Uint8Array = isTextUploadFile(mimeType, uniqueName)
          ? decoder.decode(item.bytes)
          : item.bytes

        if (workspaceFs) {
          await workspaceFs.write(normalizedPath, payload, { contentType: mimeType })
        }

        let mirroredToSandbox = false
        if (sandbox) {
          await sandbox.fs.write(normalizedPath, payload, { contentType: mimeType })
          mirroredToSandbox = true
        }

        uploadedFiles.push({
          path: normalizedPath,
          name: uniqueName,
          mimeType,
          size: item.bytes.byteLength,
          ...(mirroredToSandbox ? { mirroredToSandbox: true } : {}),
        })
      }

      return agentJsonResponse({ ok: true, files: uploadedFiles }, 201, respHeaders)
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleListFiles = async (
    request: Request,
    directOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'GET') {
      return methodNotAllowed('Method not allowed; use GET /files?dir=uploads|outputs', rt)
    }
    let setCookie: string | undefined
    try {
      if (!hasAnyFileBackends(rt)) return filesNotConfigured(undefined, rt)
      const url = new URL(request.url, 'https://agent.local')
      const dirParam = url.searchParams.get('dir') ?? 'outputs'
      if (dirParam !== 'uploads' && dirParam !== 'outputs') {
        throw new AisaasError('VALIDATION_ERROR', 'GET /files requires dir=uploads or dir=outputs')
      }
      const dir = dirParam === 'uploads' ? normalizedUploadDir : normalizedOutputsDir
      const resolved = await resolveRequestActor(request, url, rt)
      const actorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const workspaceFs = await resolveWorkspaceBackend({ actorKey }, request, rt)
      // In lazySandbox mode, workspaceFs is the durable source of truth for uploads & outputs;
      // listing/downloading files never wakes or bills a sleeping sandbox microVM.
      const sandbox =
        isLazySandboxActive(rt) && workspaceFs ? null : await resolveSandboxBackend({ actorKey }, request, rt)
      if (!workspaceFs && !sandbox) return filesNotConfigured(setCookie, rt)

      const merged = new Map<string, WorkspaceFileStat>()
      for (const fs of [workspaceFs, sandbox?.fs ?? null]) {
        if (!fs) continue
        const listed = await fs.list(dir, { recursive: true }).catch(() => [] as WorkspaceFileStat[])
        for (const stat of listed) {
          if (!merged.has(stat.path)) merged.set(stat.path, stat)
        }
      }
      const files = [...merged.values()]
        .map((stat) => ({
          path: stat.path,
          name: basenameOf(stat.path),
          size: stat.size,
          mimeType: guessMimeType(stat.path, stat.contentType),
          updatedAt: stat.updatedAt ?? null,
          source: dirParam === 'uploads' ? ('upload' as const) : ('generated' as const),
        }))
        .sort((a, b) =>
          (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.path.localeCompare(b.path),
        )
      return agentJsonResponse({ ok: true, files }, 200, headersWithCookie(setCookie, rt))
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleDownloadFile = async (
    request: Request,
    directOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'GET') {
      return methodNotAllowed('Method not allowed; use GET /files/download?path=', rt)
    }
    let setCookie: string | undefined
    try {
      if (!hasAnyFileBackends(rt)) return filesNotConfigured(undefined, rt)
      const url = new URL(request.url, 'https://agent.local')
      const rawPath = url.searchParams.get('path')
      if (!rawPath || rawPath.trim().length === 0) {
        throw new AisaasError('VALIDATION_ERROR', 'GET /files/download requires a "path" query')
      }
      const path = normalizeWorkspacePath(rawPath)
      const allowedRoots = [normalizedUploadDir, normalizedOutputsDir].filter((d) => d.length > 0)
      if (!allowedRoots.some((root) => path.startsWith(`${root}/`))) {
        throw new AisaasError('NOT_FOUND', `File not found: "${path}"`)
      }
      const resolved = await resolveRequestActor(request, url, rt)
      const actorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const workspaceFs = await resolveWorkspaceBackend({ actorKey }, request, rt)
      // In lazySandbox mode, workspaceFs is the durable source of truth for uploads & outputs;
      // listing/downloading files never wakes or bills a sleeping sandbox microVM.
      const sandbox =
        isLazySandboxActive(rt) && workspaceFs ? null : await resolveSandboxBackend({ actorKey }, request, rt)
      if (!workspaceFs && !sandbox) return filesNotConfigured(setCookie, rt)

      let bytes: Uint8Array | null = null
      let contentType: string | undefined
      for (const fs of [workspaceFs, sandbox?.fs ?? null]) {
        if (!fs || bytes) continue
        try {
          const stat = await fs.stat(path)
          if (!stat) continue
          contentType = stat.contentType
          bytes =
            (typeof fs.readBytes === 'function' ? await fs.readBytes(path) : null) ??
            new TextEncoder().encode((await fs.read(path)).content)
        } catch (readErr) {
          if (readErr instanceof AisaasError && readErr.code === 'NOT_FOUND') continue
          throw readErr
        }
      }
      if (!bytes) {
        throw new AisaasError('NOT_FOUND', `File not found: "${path}"`)
      }

      const name = basenameOf(path)
      const mime = guessMimeType(path, contentType)
      const unsafeInline =
        /html|svg|javascript|ecmascript|xml/.test(mime) ||
        /\.(html?|xhtml|svg|m?js|cjs|xml)$/i.test(name)
      const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
      const body = new Uint8Array(bytes.byteLength)
      body.set(bytes)
      return new Response(body, {
        status: 200,
        headers: {
          ...headersWithCookie(setCookie, rt),
          'content-type': unsafeInline ? 'application/octet-stream' : mime,
          'content-length': String(bytes.byteLength),
          'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
          'content-security-policy': "default-src 'none'; sandbox",
        },
      })
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleListSessions = async (
    request: Request,
    directOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'GET') {
      return methodNotAllowed('Method not allowed; use GET /sessions', rt)
    }
    let setCookie: string | undefined
    try {
      const url = new URL(request.url, 'https://agent.local')
      const resolved = await resolveRequestActor(request, url, rt)
      const actorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const store = resolveSessionStore(rt)
      const limitRaw = Number(url.searchParams.get('limit') ?? '50')
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50
      if (typeof store.listSummariesByActor === 'function') {
        const summaries = await store.listSummariesByActor(actorKey, { limit })
        return agentJsonResponse(
          {
            ok: true,
            sessions: summaries
              .filter((s) => s.actorKey === actorKey)
              .map((s) => ({
                sessionId: s.sessionId,
                title: s.title,
                updatedAt: s.updatedAt,
                messageCount: s.messageCount,
              })),
          },
          200,
          headersWithCookie(setCookie, rt),
        )
      }
      if (typeof store.listByActor !== 'function') {
        return agentJsonResponse({ ok: true, sessions: [] }, 200, headersWithCookie(setCookie, rt))
      }
      const sessions = await store.listByActor(actorKey, { limit, includeArtifacts: false })
      return agentJsonResponse(
        {
          ok: true,
          sessions: sessions
            .filter((s) => s.actorKey === actorKey)
            .map((s) => ({
              sessionId: s.id,
              title: deriveSessionTitle(s),
              updatedAt: s.updatedAt,
              messageCount: s.messages.length,
            })),
        },
        200,
        headersWithCookie(setCookie, rt),
      )
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleRunEvents = async (
    request: Request,
    runIdOrOverrides?: string | AgentRequestRuntimeOverrides,
    maybeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const explicitRunId = typeof runIdOrOverrides === 'string' ? runIdOrOverrides : undefined
    const directOverrides =
      typeof runIdOrOverrides === 'object' && runIdOrOverrides !== null
        ? runIdOrOverrides
        : maybeOverrides
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'GET') {
      return methodNotAllowed('Method not allowed; use GET /runs/:runId/events', rt)
    }

    let setCookie: string | undefined
    try {
      const url = new URL(request.url, 'https://agent.local')
      let runId = explicitRunId
      if (!runId) {
        const match = /\/runs\/([^/]+)\/events\/?$/.exec(url.pathname)
        if (!match) {
          throw new AisaasError('VALIDATION_ERROR', 'GET /runs/:runId/events requires a runId')
        }
        runId = decodeURIComponent(match[1])
      }

      const resolved = await resolveRequestActor(request, url, rt)
      const callerActorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const activeStore = resolveSessionStore(rt)

      const lastEventIdRaw =
        request.headers.get('last-event-id') ??
        url.searchParams.get('lastEventId') ??
        url.searchParams.get('last_event_id')
      const lastSeq = parseLastEventIdSeq(lastEventIdRaw)
      const sessionIdParam = url.searchParams.get('sessionId')?.trim() || undefined

      const encoder = new TextEncoder()
      const sseHeaders: Record<string, string> = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...headersWithCookie(setCookie, rt),
      }

      const buildReplayResponse = (
        initialFrames: AgentSseRecordedFrame[],
        liveRecord?: TrackedRunRecord,
      ): Response => {
        const signal = request.signal
        let closed = false
        let subscriber: RunEventSubscriber | null = null
        let onAbort: (() => void) | null = null

        const cleanup = () => {
          if (liveRecord && subscriber) {
            liveRecord.subscribers.delete(subscriber)
            subscriber = null
          }
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort)
            onAbort = null
          }
        }

        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            const enqueue = (chunk: string) => {
              if (closed) return
              try {
                controller.enqueue(encoder.encode(chunk))
              } catch {
                closed = true
                cleanup()
              }
            }
            const enqueueFrame = (frame: AgentSseRecordedFrame) => {
              enqueue(
                `id: ${sanitizeSseField(frame.id)}\nevent: ${sanitizeSseField(frame.event)}\ndata: ${frame.data}\n\n`,
              )
            }
            const close = () => {
              if (closed) return
              closed = true
              cleanup()
              try {
                controller.close()
              } catch {
                // Already closed
              }
            }

            if (signal?.aborted) {
              close()
              return
            }

            let lastSentSeq = lastSeq
            for (const frame of initialFrames) {
              if (frame.seq > lastSentSeq) {
                enqueueFrame(frame)
                lastSentSeq = frame.seq
              }
            }

            if (!liveRecord || liveRecord.finished) {
              enqueue('data: [DONE]\n\n')
              close()
              return
            }

            onAbort = () => {
              close()
            }
            signal?.addEventListener('abort', onAbort, { once: true })

            subscriber = {
              onFrame(frame) {
                if (closed || frame.seq <= lastSentSeq) return
                lastSentSeq = frame.seq
                enqueueFrame(frame)
              },
              onComplete() {
                if (closed) return
                enqueue('data: [DONE]\n\n')
                close()
              },
            }
            liveRecord.subscribers.add(subscriber)
          },
          cancel() {
            closed = true
            cleanup()
          },
        })

        return new Response(readable, { status: 200, headers: sseHeaders })
      }

      const inMem = findTrackedRunForCaller(callerActorKey, runId)
      if (inMem) {
        return buildReplayResponse([...inMem.frames], inMem)
      }

      // Cold-isolate fallback: check session.meta.runEvents[runId]
      let persistedLog: AgentPersistedRunEventLog | null = null
      if (sessionIdParam) {
        const session = await getOwnedSessionFromStore(sessionIdParam, callerActorKey, rt)
        if (!session) {
          throw new AisaasError('NOT_FOUND', `Run "${runId}" not found`)
        }
        const runEventsMap = session.meta?.runEvents
        if (isPlainObject(runEventsMap) && isPlainObject(runEventsMap[runId])) {
          persistedLog = runEventsMap[runId] as unknown as AgentPersistedRunEventLog
        }
      } else if (typeof activeStore.listByActor === 'function') {
        const recentSessions = await activeStore.listByActor(callerActorKey, {
          limit: 20,
          includeArtifacts: false,
        })
        for (const sess of recentSessions) {
          const runEventsMap = sess.meta?.runEvents
          if (isPlainObject(runEventsMap) && isPlainObject(runEventsMap[runId])) {
            assertSessionOwnership(sess, callerActorKey)
            persistedLog = runEventsMap[runId] as unknown as AgentPersistedRunEventLog
            break
          }
        }
      }

      if (!persistedLog || !Array.isArray(persistedLog.frames)) {
        throw new AisaasError('NOT_FOUND', `Run "${runId}" not found`)
      }

      assertRunOwnership(persistedLog.actorKey, callerActorKey, runId)
      return buildReplayResponse(persistedLog.frames)
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleCancelRun = async (
    request: Request,
    runIdOrOverrides?: string | AgentRequestRuntimeOverrides,
    maybeOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const explicitRunId = typeof runIdOrOverrides === 'string' ? runIdOrOverrides : undefined
    const directOverrides =
      typeof runIdOrOverrides === 'object' && runIdOrOverrides !== null
        ? runIdOrOverrides
        : maybeOverrides
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }
    if (method !== 'POST') {
      return methodNotAllowed('Method not allowed; use POST /runs/:runId/cancel', rt)
    }

    let setCookie: string | undefined
    try {
      const url = new URL(request.url, 'https://agent.local')
      let runId = explicitRunId
      if (!runId) {
        const match = /\/runs\/([^/]+)\/cancel\/?$/.exec(url.pathname)
        if (!match) {
          throw new AisaasError('VALIDATION_ERROR', 'POST /runs/:runId/cancel requires a runId')
        }
        runId = decodeURIComponent(match[1])
      }

      const body = await parseJsonObjectBody(request)
      const resolved = await resolveRequestActor(request, url, rt)
      const callerActorKey = resolved.actorKey
      setCookie = resolved.setCookie
      const respHeaders = headersWithCookie(setCookie, rt)
      const activeStore = resolveSessionStore(rt)

      const sessionId =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        url.searchParams.get('sessionId')?.trim() ||
        undefined
      const ownInMem = trackedRuns.get(makeTrackedRunKey(callerActorKey, runId))
      if (ownInMem) {
        assertRunOwnership(ownInMem.actorKey, callerActorKey, runId)
        if (sessionId && ownInMem.sessionId && ownInMem.sessionId !== sessionId) {
          throw new AisaasError('NOT_FOUND', `Run "${runId}" not found`)
        }
        if (ownInMem.finished) {
          return agentJsonResponse(finishedRunCancelBody(ownInMem), 200, respHeaders)
        }
        ownInMem.cancelled = true
        if (!ownInMem.controller.signal.aborted) {
          ownInMem.controller.abort('cancelled_by_user')
        }
        if (typeof activeStore.markRunCancelled === 'function') {
          await activeStore
            .markRunCancelled(runId, callerActorKey, ownInMem.sessionId ?? sessionId)
            .catch(() => undefined)
        }
        // Wait (bounded) for the run loop to actually stop before reporting `cancelled`.
        if (!(await waitForTrackedRunFinish(ownInMem))) {
          return agentJsonResponse(
            { ok: true, runId, cancelled: false, status: 'cancelling', confirmed: false },
            202,
            respHeaders,
          )
        }
        return agentJsonResponse(finishedRunCancelBody(ownInMem), 200, respHeaders)
      }

      if (sessionId) {
        const rawSession = await activeStore.get(sessionId)
        if (rawSession && rawSession.actorKey !== callerActorKey) {
          assertRunOwnership(rawSession.actorKey, callerActorKey, runId)
        }
        const session = rawSession
        if (!session) {
          // If caller has no owned session with this id, still enforce 403 if probing another actor's active run
          findTrackedRunForCaller(callerActorKey, runId)
          throw new AisaasError('NOT_FOUND', `Run "${runId}" not found`)
        }
        const runEventsMap = session.meta?.runEvents
        if (
          isPlainObject(runEventsMap) &&
          isPlainObject(runEventsMap[runId]) &&
          (runEventsMap[runId] as { finished?: unknown }).finished === true
        ) {
          const persistedEntry = runEventsMap[runId] as unknown as AgentPersistedRunEventLog
          return agentJsonResponse(
            persistedRunCancelBody(runId, persistedEntry),
            200,
            respHeaders,
          )
        }
        if (typeof activeStore.markRunCancelled === 'function') {
          await activeStore.markRunCancelled(runId, callerActorKey, sessionId)
        } else {
          const prevCancelled = isPlainObject(session.meta?.cancelledRuns)
            ? (session.meta!.cancelledRuns as Record<string, boolean>)
            : {}
          session.meta = {
            ...(session.meta ?? {}),
            cancelledRuns: { ...prevCancelled, [runId]: true },
          }
          await activeStore.save(session)
        }
        // The run lives on another isolate/instance: the cancel flag is stored, but this
        // request cannot observe the run stopping, so it is reported as unconfirmed.
        return agentJsonResponse(
          {
            ok: true,
            runId,
            cancelled: false,
            status: 'cancel_requested',
            confirmed: false,
            crossIsolate: true,
          },
          202,
          respHeaders,
        )
      }

      // No sessionId provided: enforce ownership if another actor has an active tracked run with this runId
      findTrackedRunForCaller(callerActorKey, runId)

      let matchedSession: AgentSession | null = null
      if (typeof activeStore.findSessionByRunId === 'function') {
        matchedSession = await activeStore.findSessionByRunId(callerActorKey, runId)
      }
      if (!matchedSession && typeof activeStore.listByActor === 'function') {
        const recentSessions = await activeStore.listByActor(callerActorKey, {
          limit: 50,
          includeArtifacts: false,
        })
        for (const sess of recentSessions) {
          const runEventsMap = sess.meta?.runEvents
          if (isPlainObject(runEventsMap) && isPlainObject(runEventsMap[runId])) {
            matchedSession = sess
            break
          }
        }
      }

      if (matchedSession) {
        assertSessionOwnership(matchedSession, callerActorKey)
        const runEventsMap = matchedSession.meta?.runEvents as Record<string, unknown>
        const persistedEntry = runEventsMap[runId] as AgentPersistedRunEventLog
        if (persistedEntry.finished === true) {
          return agentJsonResponse(
            persistedRunCancelBody(runId, persistedEntry),
            200,
            respHeaders,
          )
        }
        if (typeof activeStore.markRunCancelled === 'function') {
          await activeStore.markRunCancelled(runId, callerActorKey, matchedSession.id)
        } else {
          const prevCancelled = isPlainObject(matchedSession.meta?.cancelledRuns)
            ? (matchedSession.meta!.cancelledRuns as Record<string, boolean>)
            : {}
          matchedSession.meta = {
            ...(matchedSession.meta ?? {}),
            cancelledRuns: { ...prevCancelled, [runId]: true },
          }
          await activeStore.save(matchedSession)
        }
        return agentJsonResponse(
          {
            ok: true,
            runId,
            cancelled: false,
            status: 'cancel_requested',
            confirmed: false,
            crossIsolate: true,
          },
          202,
          respHeaders,
        )
      }

      if (typeof activeStore.getCancelledRunActor === 'function') {
        const existingOwner = await activeStore.getCancelledRunActor(runId, callerActorKey)
        if (existingOwner) {
          assertRunOwnership(existingOwner, callerActorKey, runId)
          return agentJsonResponse(
            {
              ok: true,
              runId,
              cancelled: false,
              status: 'cancel_requested',
              confirmed: false,
              crossIsolate: true,
            },
            202,
            respHeaders,
          )
        }
      }

      throw new AisaasError('NOT_FOUND', `Run "${runId}" not found`)
    } catch (err) {
      return agentErrorResponse(err, exposeErrors, headersWithCookie(setCookie, rt))
    }
  }

  const handleRequest = async (
    request: Request,
    directOverrides?: AgentRequestRuntimeOverrides,
  ): Promise<Response> => {
    const rt = await resolveEffectiveRuntime(request, directOverrides)
    const baseHeaders = headersWithCookie(undefined, rt)
    const method = request.method.toUpperCase()
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders })
    }

    const url = new URL(request.url, 'https://agent.local')
    let routePath = url.pathname
    if (cleanBasePath.length > 0) {
      if (routePath === cleanBasePath) {
        routePath = '/'
      } else if (routePath.startsWith(`${cleanBasePath}/`)) {
        routePath = routePath.slice(cleanBasePath.length)
      } else {
        return agentJsonResponse(
          { ok: false, code: 'NOT_FOUND', message: `Route not found: ${method} ${url.pathname}` },
          404,
          baseHeaders,
        )
      }
    }
    routePath = routePath.replace(/\/+$/, '') || '/'

    if (routePath === '/chat') {
      return handleChat(request, rt)
    }
    if (routePath === '/approve') {
      return handleApprove(request, rt)
    }
    if (routePath === '/files') {
      return handleFiles(request, rt)
    }
    if (routePath === '/files/download') {
      return handleDownloadFile(request, rt)
    }
    if (routePath === '/sessions') {
      return handleListSessions(request, rt)
    }

    const sessionMatch = /^\/sessions\/([^/]+)$/.exec(routePath)
    if (sessionMatch) {
      return handleSession(request, decodeURIComponent(sessionMatch[1]), rt)
    }

    const runEventsMatch = /^\/runs\/([^/]+)\/events$/.exec(routePath)
    if (runEventsMatch) {
      return handleRunEvents(request, decodeURIComponent(runEventsMatch[1]), rt)
    }

    const runCancelMatch = /^\/runs\/([^/]+)\/cancel$/.exec(routePath)
    if (runCancelMatch) {
      return handleCancelRun(request, decodeURIComponent(runCancelMatch[1]), rt)
    }

    return agentJsonResponse(
      { ok: false, code: 'NOT_FOUND', message: `Route not found: ${method} ${url.pathname}` },
      404,
      baseHeaders,
    )
  }

  return {
    handleChat,
    handleApprove,
    handleSession,
    handleFiles,
    handleListFiles,
    handleDownloadFile,
    handleListSessions,
    handleRunEvents,
    handleCancelRun,
    handleRequest,
  }
}

/**
 * Edge-ready HTTP handler exposing:
 * - `POST /chat` (SSE `text/event-stream` or JSON `AgentRunResult`)
 * - `POST /approve` (resume `requireApproval` pause via JSON or SSE)
 * - `POST /files` (tenant-isolated workspace file uploads + optional sandbox mirroring)
 * - `GET /sessions/:id` (inspect persisted session state, messages, pending approvals & artifacts)
 */
export function createAgentHttpHandler(
  agent: AgentInstance,
  options: AgentHttpHandlerOptions = {},
): (request: Request, runtimeOverrides?: AgentRequestRuntimeOverrides) => Promise<Response> {
  return createAgentHandlers(agent, options).handleRequest
}

// ---------------------------------------------------------------------------
// Module-Level Singleton AgentRuntime + Per-Request ExecutionScope (Workers Isolate Reuse)
// ---------------------------------------------------------------------------

/**
 * Per-request execution context supplied to `SingletonAgentRuntime.handleRequest(request, scope)`.
 * Keeps request-bound bindings (`env`, `actorKey`, `sandbox`, `db`, `requestId`, `isQa`) strictly
 * isolated per request while sharing module-level isolate state (`AiRouter` circuit breaker,
 * active `trackedRuns` for cross-request `/cancel` & SSE resume, and dynamic capabilities SWR cache).
 */
export interface AgentExecutionScope {
  /** Per-request Worker/server env bindings (secrets, D1/R2/KV bindings, flags). */
  env?: Record<string, unknown>
  /** Authenticated or resolved tenant actor key for strict per-request isolation. */
  actorKey?: string
  /** Optional per-request sandbox adapter (or `null` to disable). */
  sandbox?: SandboxAdapter | null
  /** Optional per-request workspace filesystem adapter (or `null` to disable). */
  workspaceFs?: AgentWorkspaceFS | null
  /** Optional per-request SQL database adapter (auto-wrapped via `createSqlAgentSessionStore` when `sessionStore` is omitted). */
  db?: SqlDatabaseAdapter
  /** Optional explicit per-request session store (takes precedence over `db`). */
  sessionStore?: AgentSessionStore
  /** Optional per-request correlation ID (propagated to tools and echoed as `X-Request-Id`). */
  requestId?: string
  /** Explicit QA override; when omitted, evaluated via `isQaAgentRequest(request, { environment, qaAuthSecret, env })`. */
  isQa?: boolean
  /** Explicit traffic classification override. */
  trafficClass?: UsageTrafficClass
  /** Per-request environment override (`'local' | 'sandbox' | 'production'`). */
  environment?: 'local' | 'sandbox' | 'production' | string
  /** Per-request QA shared secret override (defaults to `env.AISAAS_QA_AUTH_SECRET`). */
  qaAuthSecret?: string
  /** Optional per-request `AiRouter` override (omit to share the singleton router's circuit breaker). */
  router?: AiRouter
  /** Optional per-request logical model override. */
  model?: string
  /** Optional per-request gateway API key override. */
  apiKey?: string | ((target: ModelTarget) => string)
  /** Optional per-request gateway baseUrl override. */
  baseUrl?: string | ((target: ModelTarget) => string)
  /** Optional per-request usage cost sink. */
  onUsageCost?: (record: UsageCostRecord) => Promise<void> | void
  /** Optional per-request tool list or extra tools. */
  tools?: AgentTool<any>[]
  extraTools?: AgentTool<any>[]
  /** Optional per-request quota check. */
  checkQuota?: AgentOptions['checkQuota']
  /** Optional per-request prompt, step/cost budgets, metadata, and CORS headers. */
  systemPrompt?: string
  maxSteps?: number
  maxCostUsd?: number
  meta?: Record<string, unknown>
  corsHeaders?: Record<string, string>
  /** Optional per-request lazy resolvers & lifecycle hooks. */
  resolveActorKey?: AgentHttpHandlerOptions['resolveActorKey']
  resolveWorkspaceFs?: AgentHttpHandlerOptions['resolveWorkspaceFs']
  resolveSandbox?: AgentHttpHandlerOptions['resolveSandbox']
  destroySandboxAfterBatch?: boolean
  destroySandboxAfterRun?: boolean
  waitUntil?: (promise: Promise<unknown>) => void
}

export interface DynamicCapabilitiesCacheLike<TSnapshot = unknown> {
  resolve(opts?: { forceRefresh?: boolean }): Promise<TSnapshot>
}

export interface SingletonAgentRuntimeOptions<TCapabilities = unknown> {
  /** Pre-constructed singleton `AgentInstance` (mutually exclusive with `agentOptions`). */
  agent?: AgentInstance
  /** Options used to construct the module-level singleton `StatefulAgent` via `createAgent`. */
  agentOptions?: AgentOptions
  /** HTTP handler configuration shared across requests in the isolate. */
  handlers?: AgentHandlersOptions
  /**
   * Optional module-level dynamic capabilities SWR resolver (e.g. `createDynamicAgentCapabilities(...)`)
   * or a lazy factory invoked once per isolate and cached across requests.
   */
  capabilities?:
    | DynamicCapabilitiesCacheLike<TCapabilities>
    | ((scope?: AgentExecutionScope) => DynamicCapabilitiesCacheLike<TCapabilities>)
  /**
   * Optional per-request hook that maps the cached capabilities snapshot + per-request `scope`
   * into additional `AgentRequestRuntimeOverrides` (e.g. dynamic tools or system prompt).
   */
  resolveScopeFromCapabilities?: (
    capabilities: TCapabilities,
    scope: AgentExecutionScope,
    request: Request,
  ) =>
    | Promise<Partial<AgentRequestRuntimeOverrides> | undefined>
    | Partial<AgentRequestRuntimeOverrides>
    | undefined
  /**
   * Optional per-request scope resolver merged with the caller-supplied `scope`
   * (caller-supplied explicit fields take precedence).
   */
  resolveScope?: (
    request: Request,
    scope?: AgentExecutionScope,
  ) => Promise<AgentExecutionScope | undefined> | AgentExecutionScope | undefined
  /** Optional options passed to `createSqlAgentSessionStore(scope.db, ...)` when `scope.db` is supplied. */
  sqlSessionStoreOptions?: SqlAgentSessionStoreOptions
}

export interface SingletonAgentRuntime<TCapabilities = unknown> {
  /** Module-level singleton `AgentInstance`. */
  readonly agent: AgentInstance
  /** Module-level singleton `AiRouter` (shared circuit breaker across requests). */
  readonly router?: AiRouter
  /** Module-level singleton `AgentHandlers` (shared `trackedRuns` across requests). */
  readonly handlers: AgentHandlers
  /** Read the shared `AiRouter` circuit breaker health snapshot for `healthKey` (defaults to the agent's `healthKey`). */
  getRouteHealth(healthKey?: string): HealthKeySnapshot | null
  /** Resolve (and lazily create when given a factory) the module-level dynamic capabilities SWR snapshot. */
  resolveCapabilities(
    scope?: AgentExecutionScope,
    opts?: { forceRefresh?: boolean },
  ): Promise<TCapabilities | null>
  /** Handle an HTTP request against the singleton runtime with strict per-request `ExecutionScope` isolation. */
  handleRequest(request: Request, scope?: AgentExecutionScope): Promise<Response>
  handleChat(request: Request, scope?: AgentExecutionScope): Promise<Response>
  handleApprove(request: Request, scope?: AgentExecutionScope): Promise<Response>
  handleSession(
    request: Request,
    sessionId?: string | AgentExecutionScope,
    scope?: AgentExecutionScope,
  ): Promise<Response>
  handleListSessions(request: Request, scope?: AgentExecutionScope): Promise<Response>
  handleFiles(request: Request, scope?: AgentExecutionScope): Promise<Response>
  handleListFiles(request: Request, scope?: AgentExecutionScope): Promise<Response>
  handleDownloadFile(request: Request, scope?: AgentExecutionScope): Promise<Response>
  handleRunEvents(
    request: Request,
    runId?: string | AgentExecutionScope,
    scope?: AgentExecutionScope,
  ): Promise<Response>
  handleCancelRun(
    request: Request,
    runId?: string | AgentExecutionScope,
    scope?: AgentExecutionScope,
  ): Promise<Response>
}

/**
 * Creates a module-level singleton `AgentRuntime` intended to be instantiated ONCE at Worker
 * module scope (or server startup) and invoked per request via `runtime.handleRequest(request, scope)`.
 *
 * Cross-request isolate-shared state:
 * - `AiRouter` circuit breaker (`getRouteHealth()` / `health`)
 * - Active `trackedRuns` map (enabling real cross-request `POST /runs/:runId/cancel` and SSE resume)
 * - Dynamic capabilities SWR cache (`capabilities`)
 *
 * Strictly per-request isolated state (`AgentExecutionScope`):
 * - `env`, `actorKey`, `sandbox`, `workspaceFs`, `db` / `sessionStore`, `requestId`, `isQa`, `apiKey`, `baseUrl`, `onUsageCost`.
 */
export function createSingletonAgentRuntime<TCapabilities = unknown>(
  options: SingletonAgentRuntimeOptions<TCapabilities>,
): SingletonAgentRuntime<TCapabilities> {
  const agent =
    options.agent ??
    (options.agentOptions ? createAgent(options.agentOptions) : undefined)
  if (!agent) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'createSingletonAgentRuntime requires either "agent" or "agentOptions"',
    )
  }

  const router = agent.router ?? options.agentOptions?.router
  const handlers = createAgentHandlers(agent, options.handlers)
  const sqlStoreByDb = new WeakMap<SqlDatabaseAdapter, AgentSessionStore>()
  let cachedCapabilitiesResolver: DynamicCapabilitiesCacheLike<TCapabilities> | null =
    options.capabilities && typeof options.capabilities !== 'function'
      ? options.capabilities
      : null

  const getOrCreateSqlSessionStore = (db: SqlDatabaseAdapter): AgentSessionStore => {
    let store = sqlStoreByDb.get(db)
    if (!store) {
      store = createSqlAgentSessionStore(db, options.sqlSessionStoreOptions)
      sqlStoreByDb.set(db, store)
    }
    return store
  }

  const resolveCapabilities = async (
    scope?: AgentExecutionScope,
    opts?: { forceRefresh?: boolean },
  ): Promise<TCapabilities | null> => {
    if (!options.capabilities) return null
    if (!cachedCapabilitiesResolver) {
      cachedCapabilitiesResolver =
        typeof options.capabilities === 'function'
          ? options.capabilities(scope)
          : options.capabilities
    }
    return await cachedCapabilitiesResolver.resolve(opts)
  }

  const buildOverrides = async (
    request: Request,
    directScope?: AgentExecutionScope,
  ): Promise<AgentRequestRuntimeOverrides | undefined> => {
    const resolvedFromHook = options.resolveScope
      ? await options.resolveScope(request, directScope)
      : undefined
    const mergedScope: AgentExecutionScope | undefined =
      resolvedFromHook && directScope
        ? { ...resolvedFromHook, ...directScope }
        : (directScope ?? resolvedFromHook)

    let capOverrides: Partial<AgentRequestRuntimeOverrides> | undefined
    if (options.capabilities && options.resolveScopeFromCapabilities) {
      const snapshot = await resolveCapabilities(mergedScope)
      if (snapshot !== null) {
        capOverrides = await options.resolveScopeFromCapabilities(
          snapshot,
          mergedScope ?? {},
          request,
        )
      }
    }

    if (!mergedScope && !capOverrides) {
      return undefined
    }

    const sessionStore =
      mergedScope?.sessionStore ??
      (mergedScope?.db ? getOrCreateSqlSessionStore(mergedScope.db) : undefined) ??
      capOverrides?.sessionStore

    const out: AgentRequestRuntimeOverrides = {
      ...(capOverrides ?? {}),
      ...(mergedScope?.router !== undefined ? { router: mergedScope.router } : {}),
      ...(mergedScope?.model !== undefined ? { model: mergedScope.model } : {}),
      ...(sessionStore !== undefined ? { sessionStore } : {}),
      ...(mergedScope?.tools !== undefined ? { tools: mergedScope.tools } : {}),
      ...(mergedScope?.extraTools !== undefined ? { extraTools: mergedScope.extraTools } : {}),
      ...(mergedScope?.checkQuota !== undefined ? { checkQuota: mergedScope.checkQuota } : {}),
      ...(mergedScope?.isQa !== undefined ? { isQa: mergedScope.isQa } : {}),
      ...(mergedScope?.trafficClass !== undefined
        ? { trafficClass: mergedScope.trafficClass }
        : {}),
      ...(mergedScope?.environment !== undefined ? { environment: mergedScope.environment } : {}),
      ...(mergedScope?.qaAuthSecret !== undefined
        ? { qaAuthSecret: mergedScope.qaAuthSecret }
        : {}),
      ...(mergedScope?.env !== undefined ? { env: mergedScope.env } : {}),
      ...(mergedScope?.requestId !== undefined ? { requestId: mergedScope.requestId } : {}),
      ...(mergedScope?.apiKey !== undefined ? { apiKey: mergedScope.apiKey } : {}),
      ...(mergedScope?.baseUrl !== undefined ? { baseUrl: mergedScope.baseUrl } : {}),
      ...(mergedScope?.onUsageCost !== undefined ? { onUsageCost: mergedScope.onUsageCost } : {}),
      ...(mergedScope?.actorKey !== undefined ? { actorKey: mergedScope.actorKey } : {}),
      ...(mergedScope?.systemPrompt !== undefined
        ? { systemPrompt: mergedScope.systemPrompt }
        : {}),
      ...(mergedScope?.maxSteps !== undefined ? { maxSteps: mergedScope.maxSteps } : {}),
      ...(mergedScope?.maxCostUsd !== undefined ? { maxCostUsd: mergedScope.maxCostUsd } : {}),
      ...(mergedScope?.meta !== undefined ? { meta: mergedScope.meta } : {}),
      ...(mergedScope?.corsHeaders !== undefined ? { corsHeaders: mergedScope.corsHeaders } : {}),
      ...(mergedScope?.workspaceFs !== undefined ? { workspaceFs: mergedScope.workspaceFs } : {}),
      ...(mergedScope?.sandbox !== undefined ? { sandbox: mergedScope.sandbox } : {}),
      ...(mergedScope?.resolveActorKey !== undefined
        ? { resolveActorKey: mergedScope.resolveActorKey }
        : {}),
      ...(mergedScope?.resolveWorkspaceFs !== undefined
        ? { resolveWorkspaceFs: mergedScope.resolveWorkspaceFs }
        : {}),
      ...(mergedScope?.resolveSandbox !== undefined
        ? { resolveSandbox: mergedScope.resolveSandbox }
        : {}),
      ...(mergedScope?.destroySandboxAfterBatch !== undefined
        ? { destroySandboxAfterBatch: mergedScope.destroySandboxAfterBatch }
        : {}),
      ...(mergedScope?.destroySandboxAfterRun !== undefined
        ? { destroySandboxAfterRun: mergedScope.destroySandboxAfterRun }
        : {}),
      ...(mergedScope?.waitUntil !== undefined ? { waitUntil: mergedScope.waitUntil } : {}),
    }

    if (capOverrides?.extraTools && mergedScope?.extraTools) {
      out.extraTools = [...capOverrides.extraTools, ...mergedScope.extraTools]
    }
    if (capOverrides?.meta && mergedScope?.meta) {
      out.meta = { ...capOverrides.meta, ...mergedScope.meta }
    }
    if (capOverrides?.corsHeaders && mergedScope?.corsHeaders) {
      out.corsHeaders = { ...capOverrides.corsHeaders, ...mergedScope.corsHeaders }
    }

    return out
  }

  return {
    agent,
    ...(router ? { router } : {}),
    handlers,
    getRouteHealth(healthKey?: string): HealthKeySnapshot | null {
      if (!router) return null
      const key = healthKey ?? agent.healthKey ?? `agent:${options.agentOptions?.feature ?? 'agent'}`
      return router.getHealthSnapshot(key)
    },
    resolveCapabilities,
    async handleRequest(request: Request, scope?: AgentExecutionScope): Promise<Response> {
      const overrides = await buildOverrides(request, scope)
      return handlers.handleRequest(request, overrides)
    },
    async handleChat(request: Request, scope?: AgentExecutionScope): Promise<Response> {
      const overrides = await buildOverrides(request, scope)
      return handlers.handleChat(request, overrides)
    },
    async handleApprove(request: Request, scope?: AgentExecutionScope): Promise<Response> {
      const overrides = await buildOverrides(request, scope)
      return handlers.handleApprove(request, overrides)
    },
    async handleSession(
      request: Request,
      sessionId?: string | AgentExecutionScope,
      scope?: AgentExecutionScope,
    ): Promise<Response> {
      if (typeof sessionId === 'string') {
        const overrides = await buildOverrides(request, scope)
        return handlers.handleSession(request, sessionId, overrides)
      }
      const overrides = await buildOverrides(request, sessionId)
      return handlers.handleSession(request, overrides)
    },
    async handleListSessions(request: Request, scope?: AgentExecutionScope): Promise<Response> {
      const overrides = await buildOverrides(request, scope)
      return handlers.handleListSessions(request, overrides)
    },
    async handleFiles(request: Request, scope?: AgentExecutionScope): Promise<Response> {
      const overrides = await buildOverrides(request, scope)
      return handlers.handleFiles(request, overrides)
    },
    async handleListFiles(request: Request, scope?: AgentExecutionScope): Promise<Response> {
      const overrides = await buildOverrides(request, scope)
      return handlers.handleListFiles(request, overrides)
    },
    async handleDownloadFile(request: Request, scope?: AgentExecutionScope): Promise<Response> {
      const overrides = await buildOverrides(request, scope)
      return handlers.handleDownloadFile(request, overrides)
    },
    async handleRunEvents(
      request: Request,
      runId?: string | AgentExecutionScope,
      scope?: AgentExecutionScope,
    ): Promise<Response> {
      if (typeof runId === 'string') {
        const overrides = await buildOverrides(request, scope)
        return handlers.handleRunEvents(request, runId, overrides)
      }
      const overrides = await buildOverrides(request, runId)
      return handlers.handleRunEvents(request, overrides)
    },
    async handleCancelRun(
      request: Request,
      runId?: string | AgentExecutionScope,
      scope?: AgentExecutionScope,
    ): Promise<Response> {
      if (typeof runId === 'string') {
        const overrides = await buildOverrides(request, scope)
        return handlers.handleCancelRun(request, runId, overrides)
      }
      const overrides = await buildOverrides(request, runId)
      return handlers.handleCancelRun(request, overrides)
    },
  }
}
