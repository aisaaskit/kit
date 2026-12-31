import { z } from 'zod'
import type { CompiledServerWhitelist, FirstPartyEvent, TargetEnv } from '@aisaaskit/core'
import {
  recordServerEvent,
  type EdgeExecutionContextLike,
  type TrafficClassifierConfig,
} from '@aisaaskit/kit/analytics'
import type { HonoContextLike } from '@aisaaskit/kit/http'

// ============================================================================
// Constants & Protocol Negotiation
// ============================================================================

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'] as const
export type SupportedMcpProtocolVersion = (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number]

export const DEFAULT_MCP_MAX_BODY_BYTES = 128 * 1024

export const MCP_CORS_ALLOW_METHODS = 'GET, POST, DELETE, OPTIONS'
export const MCP_CORS_ALLOW_HEADERS =
  'Content-Type, Accept, Authorization, X-API-Key, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID'
export const MCP_CORS_EXPOSE_HEADERS =
  'MCP-Protocol-Version, Mcp-Session-Id, X-Payment-Required, X-Credits-Charged, X-Credits-Balance'

const textEncoder = new TextEncoder()

const MCP_PRO_PLAN_SLUGS = new Set(['pro', 'pro_monthly', 'pro_annual', 'lifetime'])

function isMcpProPlan(plan: string | undefined | null): boolean {
  if (!plan) return false
  return MCP_PRO_PLAN_SLUGS.has(plan.trim().toLowerCase())
}

// ============================================================================
// B2A Paid MCP Server Billing & x402 Metadata Types
// ============================================================================

export interface McpCreditsLedgerLike {
  reserve(input: {
    operationId: string
    accountId: string
    feature: string
    amount: number
    ttlMs?: number
  }): Promise<{ operationId: string; amount?: number }>
  commit(
    operationId: string,
    options?: {
      actualAmount?: number
      metadata?: Record<string, unknown>
    },
  ): Promise<{ settledAmount: number; balanceAfter: number }>
  release(operationId: string, reason?: string): Promise<unknown>
  getBalance?(accountId: string): Promise<{ available: number }>
}

export interface McpResolvedBillingAccount {
  accountId: string
  plan?: string
}

export interface McpX402MetadataConfig {
  network?: string
  payTo?: string
  asset?: string
  pricePerCreditUsd?: number
}

export interface McpBillingConfig<TRuntime = unknown> {
  resolveAccount?: (
    request: Request,
    runtime: TRuntime,
  ) =>
    | Promise<McpResolvedBillingAccount | null | undefined>
    | McpResolvedBillingAccount
    | null
    | undefined
  ledger:
    | McpCreditsLedgerLike
    | ((runtime: TRuntime, request: Request) => Promise<McpCreditsLedgerLike> | McpCreditsLedgerLike)
  topUpUrl?: string
  x402?: McpX402MetadataConfig
  /**
   * HTTP response mode when `PAYMENT_REQUIRED` triggers:
   * - `'http_402'` (default): returns HTTP 402 with JSON-RPC error `{ code: -32002, data: { code: 'PAYMENT_REQUIRED', ... } }` + `X-Payment-Required` header
   * - `'tool_result'`: returns HTTP 200 MCP `isError: true` result with `structuredContent.code = 'PAYMENT_REQUIRED'` + `X-Payment-Required` header
   */
  errorTransport?: 'http_402' | 'tool_result'
  /** Optional reservation TTL in ms forwarded to `ledger.reserve` (default: ledger default). */
  reservationTtlMs?: number
}

export interface McpToolBillingCharge {
  accountId: string
  operationId: string
  reservedCredits: number
  /** Override actual credits charged at `commit()` (`0 <= actualCredits <= reservedCredits`). */
  setActualCredits(actualCredits: number): void
}

// ============================================================================
// Types
// ============================================================================

export type McpToolAccess = 'public' | 'trial' | 'authenticated' | 'pro'
export type McpAuthMode = 'anonymous' | 'trial' | 'api_key' | 'pro'

export interface McpContentBlock {
  type: 'text' | 'image' | 'audio' | 'resource' | string
  text?: string
  mimeType?: string
  data?: string
  resource?: Record<string, unknown>
  [key: string]: unknown
}

export interface McpToolResult {
  content: McpContentBlock[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
  [key: string]: unknown
}

export interface McpAuthAuthenticated {
  status: 'authenticated'
  userId?: string
  actorKey?: string
  plan?: string
  isPro?: boolean
  keyPrefix?: string
  scopes?: readonly string[]
  meta?: Record<string, unknown>
}

export interface McpAuthAnonymous {
  status: 'anonymous'
}

export interface McpAuthInvalid {
  status: 'invalid'
  reason?: string
  errorCode?: string
}

export type McpAuthResult = McpAuthAuthenticated | McpAuthAnonymous | McpAuthInvalid

export interface McpQuotaCheckContext<TRuntime = unknown> {
  request: Request
  runtime: TRuntime
  tool: string
  access: McpToolAccess
  authMode: McpAuthMode
  auth: McpAuthAuthenticated | McpAuthAnonymous
  args: Record<string, unknown>
  requestId: string
}

export interface McpQuotaDecision {
  allowed: boolean
  errorCode?: string
  message?: string
  limitScope?: string
  limit?: number
  remaining?: number
  resetsAt?: string
  upgradeUrl?: string
  freeApiKeyUrl?: string
}

export interface McpToolContext<TRuntime = unknown> {
  request: Request
  runtime: TRuntime
  executionCtx?: EdgeExecutionContextLike
  auth: McpAuthAuthenticated | McpAuthAnonymous
  authMode: McpAuthMode
  quota?: McpQuotaDecision
  billing?: McpToolBillingCharge
  requestId: string
}

export interface McpToolDefinition<TArgs = Record<string, unknown>, TRuntime = unknown> {
  name: string
  title?: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: McpToolAnnotations
  /**
   * Access tier enforced before invoking `execute`:
   * - `'public'`: callable anonymously or with credentials
   * - `'trial'`: callable anonymously under trial quota, or authenticated
   * - `'authenticated'`: requires valid API key / bearer authentication
   * - `'pro'`: requires authenticated Pro plan (`auth.isPro || auth.plan === 'pro'`)
   * Defaults to `'public'`.
   */
  access?: McpToolAccess
  /**
   * Optional B2A per-call credit cost (`number` or `(args, ctx) => number`).
   * When `> 0` and `config.billing` is configured, `tools/call` authenticates the caller,
   * atomically `reserve -> execute -> commit` (or `release` on tool exception), and returns
   * structured `PAYMENT_REQUIRED` + `topUpUrl` + `X-Payment-Required` metadata when unauthenticated or depleted.
   */
  creditsCost?: number | ((args: TArgs, ctx: Omit<McpToolContext<TRuntime>, 'billing'>) => number)
  /** Optional Zod schema used to validate `params.arguments` before `execute`. */
  schema?: z.ZodType<TArgs>
  execute(
    args: TArgs,
    ctx: McpToolContext<TRuntime>,
  ):
    | Promise<McpToolResult | Record<string, unknown> | object | string>
    | McpToolResult
    | Record<string, unknown>
    | object
    | string
}

export interface McpResourceDescriptor {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export interface McpResourceTemplateDescriptor {
  uriTemplate: string
  name: string
  description?: string
  mimeType?: string
}

export interface McpPromptDescriptor {
  name: string
  description?: string
  arguments?: Array<{
    name: string
    description?: string
    required?: boolean
  }>
}

export interface McpHandshakeTelemetryEvent {
  kind: 'handshake'
  method:
    | 'initialize'
    | 'tools/list'
    | 'ping'
    | 'discover'
    | 'resources/list'
    | 'resources/templates/list'
    | 'prompts/list'
  clientName?: string
  clientVersion?: string
  protocolVersion?: string
  status: number
  ok: boolean
  latencyMs: number
  requestId: string
}

export interface McpToolCallTelemetryEvent {
  kind: 'tool_call'
  method: 'tools/call'
  tool: string
  authMode: McpAuthMode
  ok: boolean
  isError: boolean
  status: number
  latencyMs: number
  keyPrefix?: string
  errorCode?: string
  userId?: string
  actorKey?: string
  requestId: string
}

export type McpTelemetryEvent = McpHandshakeTelemetryEvent | McpToolCallTelemetryEvent

export interface McpTelemetryContext<TRuntime = unknown> {
  request: Request
  runtime: TRuntime
  executionCtx?: EdgeExecutionContextLike
}

export interface McpServerConfig<TRuntime = unknown> {
  name: string
  version: string
  title?: string
  description?: string
  instructions?: string
  websiteUrl?: string
  docsUrl?: string
  endpoint?: string
  freeApiKeyUrl?: string
  upgradeUrl?: string
  tools: readonly McpToolDefinition<any, TRuntime>[]
  resources?: readonly McpResourceDescriptor[]
  resourceTemplates?: readonly McpResourceTemplateDescriptor[]
  prompts?: readonly McpPromptDescriptor[]
  supportedProtocolVersions?: readonly string[]
  /** Maximum POST request body size in bytes (default: 128 KiB -> HTTP 413). */
  maxBodyBytes?: number
  /** HTTP status returned for stateless DELETE requests (default: 405). */
  deleteStatus?: 405 | 204
  /** CORS `Access-Control-Allow-Origin` value or resolver (default: `'*'`). */
  corsOrigin?: string | ((origin: string | null, request: Request) => string | null)
  /** Expose raw Error messages from tool execution instead of generic failure text (default: false). */
  exposeInternalErrors?: boolean
  /**
   * Optional credential verifier. When the request explicitly supplies `Authorization: Bearer ...`
   * or `X-API-Key` and this hook returns `null`, `undefined`, `{ status: 'invalid' }`, or
   * `{ status: 'anonymous' }`, the server responds HTTP 401 (`error_code: 'invalid_api_key'`)
   * and NEVER silently downgrades to anonymous.
   */
  authenticate?: (
    request: Request,
    runtime: TRuntime,
  ) => Promise<McpAuthResult | null | undefined> | McpAuthResult | null | undefined
  /** Optional quota check invoked before executing a tool. */
  checkQuota?: (
    ctx: McpQuotaCheckContext<TRuntime>,
  ) => Promise<McpQuotaDecision> | McpQuotaDecision
  /**
   * Transport mode when `checkQuota` rejects a call:
   * - `'tool_result'` (default): returns HTTP 200 MCP `isError: true` result (zero breaking change)
   * - `'http_429'`: returns HTTP 429 JSON-RPC error `{ code: -32029, data: { error_code, ... } }`
   */
  quotaErrorTransport?: 'tool_result' | 'http_429'
  /** Optional B2A Paid MCP credits billing middleware (`reserve -> execute -> commit/release` + HTTP 402 / `PAYMENT_REQUIRED` + x402 metadata). */
  billing?: McpBillingConfig<TRuntime>
  /**
   * Unified MCP telemetry hook, scheduled cleanly via `executionCtx?.waitUntil(...)` when available.
   * Separates `kind: 'handshake'` from `kind: 'tool_call'` so handshakes never pollute tool usage metrics.
   */
  onTelemetry?: (
    event: McpTelemetryEvent,
    ctx: McpTelemetryContext<TRuntime>,
  ) => Promise<void> | void
}

export type McpServerFetchHandler<TRuntime = unknown> = (
  request: Request,
  runtimeCtx?: TRuntime,
  executionCtx?: EdgeExecutionContextLike,
) => Promise<Response>

export interface McpQuotaErrorOptions {
  errorCode?: string
  message?: string
  limitScope?: string
  upgradeUrl?: string
  freeApiKeyUrl?: string
  resetsAt?: string
  limit?: number
  remaining?: number
  tool?: string
}

// ============================================================================
// Structured Error & Discovery Helpers
// ============================================================================

/**
 * Build a spec-compliant MCP tool error result (`isError: true`) carrying both
 * JSON text `content` and `structuredContent` with actionable upgrade/API-key URLs.
 */
export function buildMcpQuotaError(options: McpQuotaErrorOptions = {}): McpToolResult {
  const errorCode = options.errorCode?.trim() || 'quota_exceeded'
  const limitScope = options.limitScope?.trim() || 'anonymous_trial'
  const message =
    options.message?.trim() ||
    (errorCode === 'auth_required'
      ? 'Authentication required. Provide an API key via Authorization: Bearer <key> or X-API-Key.'
      : errorCode === 'pro_required'
        ? 'This tool requires a Pro plan.'
        : 'Rate limit or trial quota exceeded.')

  const payload: Record<string, unknown> = {
    error_code: errorCode,
    message,
    limit_scope: limitScope,
    ...(options.tool ? { tool: options.tool } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.remaining !== undefined ? { remaining: options.remaining } : {}),
    ...(options.resetsAt !== undefined ? { resets_at: options.resetsAt } : {}),
    ...(options.freeApiKeyUrl ? { free_api_key_url: options.freeApiKeyUrl } : {}),
    ...(options.upgradeUrl ? { upgrade_url: options.upgradeUrl } : {}),
  }

  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

/**
 * Render `/.well-known/mcp-registry-auth` payload for Official MCP Registry Ed25519 domain verification.
 */
export function renderMcpRegistryAuth(ed25519PublicKeyBase64: string): string {
  const trimmed = ed25519PublicKeyBase64.trim()
  if (!trimmed) {
    throw new Error('renderMcpRegistryAuth requires a non-empty Ed25519 base64 public key')
  }
  if (/^v=MCPv1;\s*k=ed25519;\s*p=/.test(trimmed)) {
    const keyPart = trimmed.replace(/^v=MCPv1;\s*k=ed25519;\s*p=/, '').trim()
    if (!/^[A-Za-z0-9+/=]+$/.test(keyPart)) {
      throw new Error('Invalid base64 characters in MCP registry Ed25519 public key')
    }
    return `v=MCPv1; k=ed25519; p=${keyPart}`
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
    throw new Error('Invalid base64 characters in Ed25519 public key')
  }
  return `v=MCPv1; k=ed25519; p=${trimmed}`
}

export interface GlamaManifestOptions {
  /**
   * Official Glama ownership claim token (from Glama "Claim Ownership" flow).
   * When provided, `renderGlamaManifest` emits the exact Glama connector claim schema:
   * `{ claim: "<token>", $schema: "https://glama.ai/mcp/schemas/connector.json" }`.
   */
  claimToken?: string
  /** @deprecated Legacy maintainers list rejected by Glama Claim Ownership; retained for backwards compatibility when `claimToken` is omitted. */
  maintainers?: readonly string[]
  name?: string
  url?: string
  mcpUrl?: string
  repository?: string
  license?: string
}

/**
 * Render standard `/.well-known/glama.json` connector ownership manifest.
 * When `claimToken` is set, emits the exact `{ claim, $schema }` JSON required by Glama ownership verification.
 */
export function renderGlamaManifest(options: GlamaManifestOptions): Record<string, unknown> {
  const claim = options.claimToken?.trim()
  if (claim) {
    return {
      claim,
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
    }
  }
  const maintainers = (options.maintainers ?? []).map((m) => m.trim()).filter(Boolean)
  return {
    $schema: 'https://glama.ai/mcp/schemas/connector.json',
    maintainers,
    ...(options.name ? { name: options.name } : {}),
    ...(options.url ? { url: options.url } : {}),
    ...(options.mcpUrl ? { mcpUrl: options.mcpUrl } : {}),
    ...(options.repository ? { repository: options.repository } : {}),
    ...(options.license ? { license: options.license } : {}),
  }
}

/**
 * Render `/.well-known/mcptry-verify.txt` single-line verification payload (`mcptry-verify=<token>`).
 */
export function renderMcptryVerify(token: string): string {
  const trimmed = token.trim()
  if (!trimmed) {
    throw new Error('renderMcptryVerify requires a non-empty verification token')
  }
  const rawToken = /^mcptry-verify=/i.test(trimmed)
    ? trimmed.replace(/^mcptry-verify=/i, '').trim()
    : trimmed
  if (!rawToken || /\s/.test(rawToken)) {
    throw new Error('Invalid mcptry verification token')
  }
  return `mcptry-verify=${rawToken}`
}

export interface McpVerificationEnv {
  GLAMA_CLAIM_TOKEN?: string
  GLAMA_MAINTAINERS?: string
  MCPTRY_VERIFY_TOKEN?: string
  MCP_REGISTRY_PUBLIC_KEY?: string
}

/**
 * Build a `/.well-known/glama.json` response reading `GLAMA_CLAIM_TOKEN` (preferred)
 * with legacy `GLAMA_MAINTAINERS` / fallback metadata support.
 */
export function createGlamaManifestResponse(
  env: McpVerificationEnv | undefined,
  fallback?: Omit<GlamaManifestOptions, 'claimToken'>,
): Response {
  const claimToken = env?.GLAMA_CLAIM_TOKEN?.trim()
  if (claimToken) {
    return new Response(JSON.stringify(renderGlamaManifest({ claimToken }), null, 2), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=60',
      },
    })
  }
  const envMaintainers = (env?.GLAMA_MAINTAINERS ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
  const maintainers =
    envMaintainers.length > 0 ? envMaintainers : (fallback?.maintainers ?? [])
  if (maintainers.length > 0 || fallback?.name || fallback?.mcpUrl) {
    return new Response(
      JSON.stringify(
        renderGlamaManifest({
          ...fallback,
          maintainers,
        }),
        null,
        2,
      ),
      {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=60',
        },
      },
    )
  }
  return new Response('GLAMA_CLAIM_TOKEN is not configured', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

/**
 * Build a `/.well-known/mcptry-verify.txt` response reading `MCPTRY_VERIFY_TOKEN` from env.
 */
export function createMcptryVerifyResponse(env: McpVerificationEnv | undefined): Response {
  const token = env?.MCPTRY_VERIFY_TOKEN?.trim()
  if (!token) {
    return new Response('MCPTRY_VERIFY_TOKEN is not configured', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }
  try {
    return new Response(renderMcptryVerify(token), {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=60',
      },
    })
  } catch {
    return new Response('Invalid MCPTRY_VERIFY_TOKEN configuration', {
      status: 500,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }
}

export interface CreateMcpRegistryAuthResponseOptions {
  /** Env binding key holding the Ed25519 public key (default: `'MCP_REGISTRY_PUBLIC_KEY'`). */
  envKey?: string
  /** Optional static Ed25519 public key override (takes precedence over `env[envKey]`). */
  publicKey?: string
  /** Cache-Control header value (default: `'public, max-age=300'`). */
  cacheControl?: string
}

/**
 * Build a `/.well-known/mcp-registry-auth` response reading `MCP_REGISTRY_PUBLIC_KEY`
 * (or custom `envKey`) from env. Returns HTTP 200 with `v=MCPv1; k=ed25519; p=<base64>`
 * when configured, HTTP 404 when absent, and HTTP 500 if the configured key is invalid.
 */
export function createMcpRegistryAuthResponse(
  env: Record<string, unknown> | McpVerificationEnv | undefined,
  options: CreateMcpRegistryAuthResponseOptions = {},
): Response {
  const envKey = options.envKey?.trim() || 'MCP_REGISTRY_PUBLIC_KEY'
  const rawFromEnv =
    env && typeof env === 'object' ? (env as Record<string, unknown>)[envKey] : undefined
  const pubKey = (
    options.publicKey ??
    (typeof rawFromEnv === 'string' ? rawFromEnv : '')
  ).trim()

  if (!pubKey) {
    return new Response(`${envKey} is not configured`, {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }

  try {
    return new Response(renderMcpRegistryAuth(pubKey), {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': options.cacheControl ?? 'public, max-age=300',
        'access-control-allow-origin': '*',
      },
    })
  } catch {
    return new Response(`Invalid ${envKey} configuration`, {
      status: 500,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }
}

export interface MountMcpVerificationRoutesOptions {
  /** Base MCP endpoint path (default: `/api/mcp`). Also mounts `<mcpPath>/.well-known/glama.json`. */
  mcpPath?: string
  /** Optional legacy fallback metadata if `GLAMA_CLAIM_TOKEN` is unset. */
  glamaFallback?: Omit<GlamaManifestOptions, 'claimToken'>
}

function normalizeMcpPath(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  if (/^\/+$/.test(trimmed)) return '/'
  const withoutTrailing = trimmed.replace(/\/+$/, '')
  return withoutTrailing.startsWith('/') ? withoutTrailing : `/${withoutTrailing}`
}

/**
 * Mount `/.well-known/glama.json`, `<mcpPath>/.well-known/glama.json`, and `/.well-known/mcptry-verify.txt`
 * on a Hono-compatible app, reading `GLAMA_CLAIM_TOKEN` and `MCPTRY_VERIFY_TOKEN` from `c.env`.
 */
export function mountMcpVerificationRoutes<TEnv extends McpVerificationEnv = McpVerificationEnv>(
  app: {
    get(path: string, handler: (c: HonoContextLike<TEnv>) => Response | Promise<Response>): unknown
  },
  options: MountMcpVerificationRoutesOptions = {},
): void {
  const normalizedMcpPath = normalizeMcpPath(options.mcpPath, '/api/mcp')
  const glamaHandler = (c: HonoContextLike<TEnv>) =>
    createGlamaManifestResponse(c.env, options.glamaFallback)

  app.get('/.well-known/glama.json', glamaHandler)
  if (normalizedMcpPath && normalizedMcpPath !== '/') {
    app.get(`${normalizedMcpPath}/.well-known/glama.json`, glamaHandler)
  }
  app.get('/.well-known/mcptry-verify.txt', (c) => createMcptryVerifyResponse(c.env))
}

export interface McpServerCardToolSummary {
  name: string
  title?: string
  description: string
  inputSchema?: Record<string, unknown>
  access?: McpToolAccess
  creditsCost?: number
  annotations?: McpToolAnnotations
}

export interface McpServerCardOptions {
  name: string
  version: string
  title?: string
  description?: string
  endpoint: string
  websiteUrl?: string
  docsUrl?: string
  repository?: string
  protocolVersions?: readonly string[]
  capabilities?: {
    tools?: Record<string, unknown>
    resources?: Record<string, unknown>
    prompts?: Record<string, unknown>
  }
  authentication?: {
    type?: 'none' | 'api_key' | 'bearer' | 'oauth'
    optional?: boolean
    headers?: readonly string[]
    freeApiKeyUrl?: string
    upgradeUrl?: string
  }
  tools?: readonly McpServerCardToolSummary[]
}

/**
 * Render discovery metadata compatible with `/.well-known/mcp/server-card.json` and MCP Registry `server.json`.
 */
export function renderMcpServerCard(options: McpServerCardOptions): Record<string, unknown> {
  const protocolVersions =
    options.protocolVersions && options.protocolVersions.length > 0
      ? [...options.protocolVersions]
      : [...SUPPORTED_MCP_PROTOCOL_VERSIONS]
  const capabilities: Record<string, unknown> = {
    tools: options.capabilities?.tools ?? { listChanged: false },
    ...(options.capabilities?.resources ? { resources: options.capabilities.resources } : {}),
    ...(options.capabilities?.prompts ? { prompts: options.capabilities.prompts } : {}),
  }

  return {
    name: options.name,
    version: options.version,
    ...(options.title ? { title: options.title } : {}),
    ...(options.description ? { description: options.description } : {}),
    ...(options.websiteUrl ? { websiteUrl: options.websiteUrl } : {}),
    ...(options.docsUrl ? { docsUrl: options.docsUrl } : {}),
    ...(options.repository ? { repository: { url: options.repository } } : {}),
    serverInfo: {
      name: options.name,
      version: options.version,
      ...(options.title ? { title: options.title } : {}),
    },
    protocolVersions,
    transport: {
      type: 'streamable-http',
      endpoint: options.endpoint,
    },
    remotes: [
      {
        type: 'streamable-http',
        url: options.endpoint,
      },
    ],
    capabilities,
    ...(options.authentication ? { authentication: options.authentication } : {}),
    tools: (options.tools ?? []).map((t) => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description,
      ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
      ...(t.access ? { access: t.access } : {}),
      ...(typeof t.creditsCost === 'number' && t.creditsCost > 0
        ? { creditsCost: t.creditsCost }
        : {}),
      ...(t.annotations ? { annotations: t.annotations } : {}),
    })),
  }
}

// ============================================================================
// Credential & Header Helpers
// ============================================================================

export interface ExtractedMcpCredential {
  scheme: 'bearer' | 'x-api-key'
  token: string
  keyPrefix: string
}

/**
 * Extract an explicit API key from `Authorization: Bearer <token>` or `X-API-Key`.
 */
export function extractMcpApiKey(request: Request): ExtractedMcpCredential | null {
  const authHeader = request.headers.get('authorization')?.trim()
  if (authHeader && authHeader.length > 0) {
    if (/^bearer\s+/i.test(authHeader)) {
      const token = authHeader.replace(/^bearer\s+/i, '').trim()
      if (token.length > 0) {
        return {
          scheme: 'bearer',
          token,
          keyPrefix: token.slice(0, 8),
        }
      }
    }
    // Authorization header is present (non-Bearer or empty Bearer): do not fall through to X-API-Key
    return null
  }
  const apiKeyHeader = request.headers.get('x-api-key')?.trim()
  if (apiKeyHeader !== undefined && apiKeyHeader.length > 0) {
    return {
      scheme: 'x-api-key',
      token: apiKeyHeader,
      keyPrefix: apiKeyHeader.slice(0, 8),
    }
  }
  return null
}

function hasExplicitCredentialHeader(request: Request): boolean {
  const authHeader = request.headers.get('authorization')
  if (authHeader !== null && authHeader.trim().length > 0) {
    return true
  }
  const apiKeyHeader = request.headers.get('x-api-key')
  if (apiKeyHeader !== null && apiKeyHeader.trim().length > 0) {
    return true
  }
  return false
}

function resolveCorsOrigin(
  request: Request,
  corsOrigin: McpServerConfig['corsOrigin'],
): string | null {
  const reqOrigin = request.headers.get('origin')
  if (typeof corsOrigin === 'function') {
    const resolved = corsOrigin(reqOrigin, request)
    return resolved && resolved.trim().length > 0 ? resolved.trim() : null
  }
  if (typeof corsOrigin === 'string') {
    const trimmed = corsOrigin.trim()
    if (!trimmed) return null
    if (trimmed === '*') return '*'
    if (reqOrigin !== null && reqOrigin.trim().length > 0 && reqOrigin.trim() !== trimmed) {
      return null
    }
    return trimmed
  }
  return '*'
}

function buildCorsHeaders(
  request: Request,
  corsOrigin: McpServerConfig['corsOrigin'],
  extra: Record<string, string> = {},
): Record<string, string> {
  const resolvedOrigin = resolveCorsOrigin(request, corsOrigin)
  const shouldVaryOrigin =
    typeof corsOrigin === 'function' ||
    (typeof corsOrigin === 'string' && corsOrigin.trim() !== '*')

  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': MCP_CORS_ALLOW_METHODS,
    'Access-Control-Allow-Headers': MCP_CORS_ALLOW_HEADERS,
    'Access-Control-Expose-Headers': MCP_CORS_EXPOSE_HEADERS,
    'Cache-Control': 'no-store',
    ...extra,
  }
  if (resolvedOrigin) {
    headers['Access-Control-Allow-Origin'] = resolvedOrigin
  }
  if (shouldVaryOrigin || (resolvedOrigin && resolvedOrigin !== '*')) {
    headers['Vary'] = 'Origin'
  }
  return headers
}

async function readBoundedBodyText(
  request: Request,
  maxBodyBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too_large' | 'read_error' }> {
  if (!request.body) {
    try {
      const text = await request.text()
      if (textEncoder.encode(text).byteLength > maxBodyBytes) {
        return { ok: false, reason: 'too_large' }
      }
      return { ok: true, text }
    } catch {
      return { ok: false, reason: 'read_error' }
    }
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBodyBytes) {
        try {
          await reader.cancel('Payload too large')
        } catch {
          // ignore stream cancel failure
        }
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(value)
    }
  } catch {
    try {
      await reader.cancel()
    } catch {
      // ignore stream cancel failure
    }
    return { ok: false, reason: 'read_error' }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // ignore release failure
    }
  }

  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(combined) }
}

function jsonRpcSuccess(
  id: string | number | null,
  result: unknown,
  headers: Record<string, string>,
  status = 200,
): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...headers,
    },
  })
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  headers: Record<string, string>,
  status: number,
  data?: Record<string, unknown>,
  topLevelExtra?: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data ? { data } : {}),
      },
      ...topLevelExtra,
    }),
    {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...headers,
      },
    },
  )
}

function isMcpToolResult(value: unknown): value is McpToolResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as McpToolResult).content)
  )
}

function normalizeToolOutput(raw: unknown): McpToolResult {
  if (isMcpToolResult(raw)) {
    return raw
  }
  if (typeof raw === 'string') {
    return {
      content: [{ type: 'text', text: raw }],
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    return {
      content: [{ type: 'text', text: JSON.stringify(obj) }],
      structuredContent: obj,
    }
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(raw ?? null) }],
  }
}

function scheduleTelemetry<TRuntime>(
  config: McpServerConfig<TRuntime>,
  event: McpTelemetryEvent,
  ctx: McpTelemetryContext<TRuntime>,
): void {
  if (!config.onTelemetry) return
  const task = Promise.resolve()
    .then(() => config.onTelemetry!(event, ctx))
    .catch(() => {
      // Telemetry failures must never disrupt MCP responses
    })
  if (ctx.executionCtx?.waitUntil) {
    try {
      ctx.executionCtx.waitUntil(task)
    } catch {
      // Ignore waitUntil failures outside Workers
    }
  }
}

function negotiateProtocolVersion(
  requested: unknown,
  supported: readonly string[],
): string {
  if (typeof requested === 'string' && supported.includes(requested.trim())) {
    return requested.trim()
  }
  return supported[0] ?? SUPPORTED_MCP_PROTOCOL_VERSIONS[0]
}

// ============================================================================
// Main Edge-Native Stateless Streamable HTTP MCP Server Handler
// ============================================================================

/**
 * Create an edge-native, stateless Streamable HTTP MCP Server handler supporting
 * MCP `2025-03-26` & `2025-06-18`, explicit 3-tier access/quota enforcement,
 * no-silent-downgrade 401 auth errors, and `waitUntil`-bound handshake vs tool_call telemetry.
 */
export function createMcpServerHandler<TRuntime = unknown>(
  config: McpServerConfig<TRuntime>,
): McpServerFetchHandler<TRuntime> {
  const supportedVersions =
    config.supportedProtocolVersions && config.supportedProtocolVersions.length > 0
      ? [...config.supportedProtocolVersions]
      : [...SUPPORTED_MCP_PROTOCOL_VERSIONS]
  const maxBodyBytes = Math.max(
    1,
    Math.floor(config.maxBodyBytes ?? DEFAULT_MCP_MAX_BODY_BYTES),
  )
  const deleteStatus = config.deleteStatus ?? 405
  const toolMap = new Map<string, McpToolDefinition<any, TRuntime>>()
  for (const tool of config.tools) {
    toolMap.set(tool.name, tool)
  }

  return async (
    request: Request,
    runtimeCtx?: TRuntime,
    executionCtx?: EdgeExecutionContextLike,
  ): Promise<Response> => {
    const startedAt = Date.now()
    const requestId =
      request.headers.get('x-request-id')?.trim() ||
      `mcp_${crypto.randomUUID().replace(/-/g, '')}`
    const method = request.method.toUpperCase()
    const telemetryCtx: McpTelemetryContext<TRuntime> = {
      request,
      runtime: runtimeCtx as TRuntime,
      ...(executionCtx ? { executionCtx } : {}),
    }

    // 1. CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(request, config.corsOrigin),
      })
    }

    // 2. Stateless DELETE
    if (method === 'DELETE') {
      if (deleteStatus === 204) {
        return new Response(null, {
          status: 204,
          headers: buildCorsHeaders(request, config.corsOrigin),
        })
      }
      return new Response(
        JSON.stringify({
          error: 'Method Not Allowed',
          message: 'Stateless MCP server does not maintain sessions.',
        }),
        {
          status: 405,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            Allow: 'POST, OPTIONS',
            ...buildCorsHeaders(request, config.corsOrigin),
          },
        },
      )
    }

    // 3. GET: 405 for SSE stream requests, JSON discovery doc otherwise
    if (method === 'GET') {
      const accept = (request.headers.get('accept') ?? '').toLowerCase()
      if (accept.includes('text/event-stream')) {
        return new Response(
          JSON.stringify({
            error: 'Method Not Allowed',
            message: 'Stateless MCP server does not support GET SSE streams. Use POST.',
          }),
          {
            status: 405,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              Allow: 'POST, OPTIONS',
              ...buildCorsHeaders(request, config.corsOrigin),
            },
          },
        )
      }

      let endpoint = config.endpoint
      if (!endpoint) {
        try {
          const u = new URL(request.url)
          endpoint = `${u.origin}${u.pathname}`
        } catch {
          endpoint = new URL(request.url, 'https://example.invalid').pathname
        }
      }
      const hasResources =
        (config.resources && config.resources.length > 0) ||
        (config.resourceTemplates && config.resourceTemplates.length > 0)
      const hasPrompts = Boolean(config.prompts && config.prompts.length > 0)
      const discoveryDoc = renderMcpServerCard({
        name: config.name,
        version: config.version,
        title: config.title,
        description: config.description,
        endpoint,
        websiteUrl: config.websiteUrl,
        docsUrl: config.docsUrl,
        protocolVersions: supportedVersions,
        capabilities: {
          tools: { listChanged: false },
          ...(hasResources ? { resources: { listChanged: false } } : {}),
          ...(hasPrompts ? { prompts: { listChanged: false } } : {}),
        },
        authentication:
          config.authenticate || config.billing?.resolveAccount
            ? {
                type: 'api_key',
                optional: config.tools.some(
                  (t) =>
                    ((t.access ?? 'public') === 'public' || t.access === 'trial') &&
                    !(typeof t.creditsCost === 'number' && t.creditsCost > 0),
                ),
                headers: ['Authorization', 'X-API-Key'],
                freeApiKeyUrl: config.freeApiKeyUrl,
                upgradeUrl: config.billing?.topUpUrl ?? config.upgradeUrl,
              }
            : { type: 'none' },
        tools: config.tools.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          access: t.access ?? 'public',
          ...(typeof t.creditsCost === 'number' && t.creditsCost > 0
            ? { creditsCost: t.creditsCost }
            : {}),
          annotations: t.annotations,
        })),
      })

      scheduleTelemetry(
        config,
        {
          kind: 'handshake',
          method: 'discover',
          protocolVersion: supportedVersions[0],
          status: 200,
          ok: true,
          latencyMs: Date.now() - startedAt,
          requestId,
        },
        telemetryCtx,
      )

      return new Response(JSON.stringify(discoveryDoc), {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          ...buildCorsHeaders(request, config.corsOrigin),
        },
      })
    }

    // 4. Reject non-POST methods
    if (method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          Allow: 'GET, POST, OPTIONS',
          ...buildCorsHeaders(request, config.corsOrigin),
        },
      })
    }

    const reqProtocolHeader = request.headers.get('mcp-protocol-version')?.trim()
    const baseCors = buildCorsHeaders(
      request,
      config.corsOrigin,
      reqProtocolHeader && supportedVersions.includes(reqProtocolHeader)
        ? { 'MCP-Protocol-Version': reqProtocolHeader }
        : {},
    )

    // 4a. CSRF Origin enforcement on POST when Origin header is present and rejected by corsOrigin
    const reqOrigin = request.headers.get('origin')
    const resolvedCorsOrigin = resolveCorsOrigin(request, config.corsOrigin)
    if (reqOrigin !== null && reqOrigin.trim().length > 0 && resolvedCorsOrigin === null) {
      return jsonRpcError(
        null,
        -32600,
        'Origin not allowed',
        { ...baseCors, Vary: 'Origin' },
        403,
        { error_code: 'origin_not_allowed' },
      )
    }

    // 4b. Content-Type gate (must be application/json)
    const contentType = (request.headers.get('content-type') ?? '').trim().toLowerCase()
    const mediaType = contentType.split(';', 1)[0]!.trim()
    if (mediaType !== 'application/json') {
      return jsonRpcError(
        null,
        -32600,
        'Unsupported Media Type: Content-Type must be application/json',
        baseCors,
        415,
        { error_code: 'unsupported_media_type' },
      )
    }

    // 5. Enforce bounded body size limit via streaming read (default 128 KiB -> HTTP 413)
    const contentLengthHeader = request.headers.get('content-length')
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10)
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBodyBytes) {
        return jsonRpcError(
          null,
          -32600,
          `Payload too large (limit: ${maxBodyBytes} bytes)`,
          baseCors,
          413,
          { error_code: 'payload_too_large', max_body_bytes: maxBodyBytes },
        )
      }
    }

    const bodyRead = await readBoundedBodyText(request, maxBodyBytes)
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return jsonRpcError(
          null,
          -32600,
          `Payload too large (limit: ${maxBodyBytes} bytes)`,
          baseCors,
          413,
          { error_code: 'payload_too_large', max_body_bytes: maxBodyBytes },
        )
      }
      return jsonRpcError(null, -32700, 'Failed to read request body', baseCors, 400)
    }
    const rawText = bodyRead.text

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      return jsonRpcError(null, -32700, 'Parse error: invalid JSON', baseCors, 400)
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonRpcError(null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object', baseCors, 400)
    }

    const rpc = parsed as {
      jsonrpc?: unknown
      id?: unknown
      method?: unknown
      params?: unknown
      result?: unknown
      error?: unknown
    }

    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined
    if (
      hasId &&
      !(
        typeof rpc.id === 'string' ||
        (typeof rpc.id === 'number' && Number.isFinite(rpc.id)) ||
        rpc.id === null
      )
    ) {
      return jsonRpcError(
        null,
        -32600,
        'Invalid Request: id must be a string, number, or null',
        baseCors,
        400,
      )
    }
    const rpcId: string | number | null = hasId ? (rpc.id as string | number | null) : null

    if (rpc.jsonrpc !== '2.0') {
      return jsonRpcError(
        rpcId,
        -32600,
        'Invalid Request: jsonrpc "2.0" is required',
        baseCors,
        400,
      )
    }

    // 5b. Client JSON-RPC responses (e.g. sampling/elicitation replies) -> 202 Accepted
    const hasMethod = Object.prototype.hasOwnProperty.call(rpc, 'method')
    const hasResultOrError =
      Object.prototype.hasOwnProperty.call(rpc, 'result') ||
      Object.prototype.hasOwnProperty.call(rpc, 'error')
    if (!hasMethod && hasResultOrError) {
      if (reqProtocolHeader && !supportedVersions.includes(reqProtocolHeader)) {
        return jsonRpcError(
          rpcId,
          -32600,
          `Unsupported MCP-Protocol-Version: ${reqProtocolHeader}`,
          baseCors,
          400,
          { error_code: 'unsupported_protocol_version', supported_versions: supportedVersions },
        )
      }
      return new Response(null, { status: 202, headers: baseCors })
    }

    if (typeof rpc.method !== 'string' || !rpc.method.trim()) {
      return jsonRpcError(
        rpcId,
        -32600,
        'Invalid Request: jsonrpc "2.0" and string method are required',
        baseCors,
        400,
      )
    }

    const rpcMethod = rpc.method.trim()

    // 5c. Reject unsupported MCP-Protocol-Version header on non-initialize requests
    if (
      rpcMethod !== 'initialize' &&
      reqProtocolHeader &&
      !supportedVersions.includes(reqProtocolHeader)
    ) {
      return jsonRpcError(
        rpcId,
        -32600,
        `Unsupported MCP-Protocol-Version: ${reqProtocolHeader}`,
        baseCors,
        400,
        { error_code: 'unsupported_protocol_version', supported_versions: supportedVersions },
      )
    }

    // 5d. Validate params is a plain object when present
    const hasParams = Object.prototype.hasOwnProperty.call(rpc, 'params') && rpc.params !== undefined
    if (
      hasParams &&
      (typeof rpc.params !== 'object' || rpc.params === null || Array.isArray(rpc.params))
    ) {
      return jsonRpcError(rpcId, -32602, 'Invalid params: params must be an object', baseCors, 400)
    }
    const params: Record<string, unknown> = hasParams
      ? (rpc.params as Record<string, unknown>)
      : {}

    // 6. Notifications (any JSON-RPC notification without id -> 202 Accepted;
    //    notifications/* with id from non-strict discovery clients -> 200 {})
    if (!hasId) {
      return new Response(null, { status: 202, headers: baseCors })
    }
    if (rpcMethod.startsWith('notifications/')) {
      return jsonRpcSuccess(rpcId, {}, baseCors, 200)
    }

    // 7. initialize
    if (rpcMethod === 'initialize') {
      const negotiatedVersion = negotiateProtocolVersion(
        params.protocolVersion,
        supportedVersions,
      )
      const clientInfo =
        params.clientInfo &&
        typeof params.clientInfo === 'object' &&
        !Array.isArray(params.clientInfo)
          ? (params.clientInfo as Record<string, unknown>)
          : undefined
      const clientName = typeof clientInfo?.name === 'string' ? clientInfo.name : undefined
      const clientVersion =
        typeof clientInfo?.version === 'string' ? clientInfo.version : undefined

      const capabilities: Record<string, unknown> = {
        tools: { listChanged: false },
      }
      if (
        (config.resources && config.resources.length > 0) ||
        (config.resourceTemplates && config.resourceTemplates.length > 0)
      ) {
        capabilities.resources = { listChanged: false }
      }
      if (config.prompts && config.prompts.length > 0) {
        capabilities.prompts = { listChanged: false }
      }

      const initResult: Record<string, unknown> = {
        protocolVersion: negotiatedVersion,
        capabilities,
        serverInfo: {
          name: config.name,
          version: config.version,
          ...(config.title ? { title: config.title } : {}),
        },
        ...(config.instructions ? { instructions: config.instructions } : {}),
      }

      scheduleTelemetry(
        config,
        {
          kind: 'handshake',
          method: 'initialize',
          ...(clientName ? { clientName } : {}),
          ...(clientVersion ? { clientVersion } : {}),
          protocolVersion: negotiatedVersion,
          status: 200,
          ok: true,
          latencyMs: Date.now() - startedAt,
          requestId,
        },
        telemetryCtx,
      )

      return jsonRpcSuccess(rpcId, initResult, {
        ...baseCors,
        'MCP-Protocol-Version': negotiatedVersion,
      })
    }

    // 8. ping
    if (rpcMethod === 'ping') {
      scheduleTelemetry(
        config,
        {
          kind: 'handshake',
          method: 'ping',
          ...(reqProtocolHeader ? { protocolVersion: reqProtocolHeader } : {}),
          status: 200,
          ok: true,
          latencyMs: Date.now() - startedAt,
          requestId,
        },
        telemetryCtx,
      )
      return jsonRpcSuccess(rpcId, {}, baseCors)
    }

    // 9. tools/list
    if (rpcMethod === 'tools/list') {
      const tools = config.tools.map((t) => {
        const staticCredits =
          typeof t.creditsCost === 'number' && Number.isFinite(t.creditsCost) && t.creditsCost > 0
            ? Math.ceil(t.creditsCost)
            : undefined
        const mergedAnnotations =
          staticCredits !== undefined
            ? { ...(t.annotations ?? {}), creditsCost: staticCredits }
            : t.annotations
        return {
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
          ...(mergedAnnotations ? { annotations: mergedAnnotations } : {}),
        }
      })

      scheduleTelemetry(
        config,
        {
          kind: 'handshake',
          method: 'tools/list',
          ...(reqProtocolHeader ? { protocolVersion: reqProtocolHeader } : {}),
          status: 200,
          ok: true,
          latencyMs: Date.now() - startedAt,
          requestId,
        },
        telemetryCtx,
      )
      return jsonRpcSuccess(rpcId, { tools }, baseCors)
    }

    // 10. resources/list, resources/templates/list, prompts/list
    if (rpcMethod === 'resources/list') {
      scheduleTelemetry(
        config,
        {
          kind: 'handshake',
          method: 'resources/list',
          status: 200,
          ok: true,
          latencyMs: Date.now() - startedAt,
          requestId,
        },
        telemetryCtx,
      )
      return jsonRpcSuccess(rpcId, { resources: config.resources ?? [] }, baseCors)
    }

    if (rpcMethod === 'resources/templates/list') {
      scheduleTelemetry(
        config,
        {
          kind: 'handshake',
          method: 'resources/templates/list',
          status: 200,
          ok: true,
          latencyMs: Date.now() - startedAt,
          requestId,
        },
        telemetryCtx,
      )
      return jsonRpcSuccess(
        rpcId,
        { resourceTemplates: config.resourceTemplates ?? [] },
        baseCors,
      )
    }

    if (rpcMethod === 'prompts/list') {
      scheduleTelemetry(
        config,
        {
          kind: 'handshake',
          method: 'prompts/list',
          status: 200,
          ok: true,
          latencyMs: Date.now() - startedAt,
          requestId,
        },
        telemetryCtx,
      )
      return jsonRpcSuccess(rpcId, { prompts: config.prompts ?? [] }, baseCors)
    }

    // 11. tools/call
    if (rpcMethod === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : ''
      if (!toolName) {
        return jsonRpcError(rpcId, -32602, 'Invalid params: missing tool name', baseCors, 400)
      }

      const hasArguments =
        Object.prototype.hasOwnProperty.call(params, 'arguments') &&
        params.arguments !== undefined
      if (
        hasArguments &&
        (typeof params.arguments !== 'object' ||
          params.arguments === null ||
          Array.isArray(params.arguments))
      ) {
        return jsonRpcError(
          rpcId,
          -32602,
          'Invalid params: arguments must be an object',
          baseCors,
          400,
        )
      }

      const tool = toolMap.get(toolName)
      if (!tool) {
        scheduleTelemetry(
          config,
          {
            kind: 'tool_call',
            method: 'tools/call',
            tool: toolName,
            authMode: 'anonymous',
            ok: false,
            isError: true,
            status: 404,
            latencyMs: Date.now() - startedAt,
            errorCode: 'unknown_tool',
            requestId,
          },
          telemetryCtx,
        )
        return jsonRpcError(rpcId, -32602, `Unknown tool: ${toolName}`, baseCors, 200, {
          error_code: 'unknown_tool',
          tool: toolName,
        })
      }

      const access: McpToolAccess = tool.access ?? 'public'
      const extractedCred = extractMcpApiKey(request)
      const explicitCredentials = hasExplicitCredentialHeader(request)

      let auth: McpAuthAuthenticated | McpAuthAnonymous = { status: 'anonymous' }
      if (config.authenticate) {
        let authRes: McpAuthResult | null | undefined
        try {
          authRes = await config.authenticate(request, runtimeCtx as TRuntime)
        } catch (err) {
          const message =
            config.exposeInternalErrors && err instanceof Error
              ? err.message
              : 'Internal authentication error.'
          scheduleTelemetry(
            config,
            {
              kind: 'tool_call',
              method: 'tools/call',
              tool: tool.name,
              authMode: explicitCredentials ? 'api_key' : 'anonymous',
              ok: false,
              isError: true,
              status: 500,
              latencyMs: Date.now() - startedAt,
              ...(extractedCred?.keyPrefix ? { keyPrefix: extractedCred.keyPrefix } : {}),
              errorCode: 'authentication_error',
              requestId,
            },
            telemetryCtx,
          )
          return jsonRpcError(rpcId, -32603, message, baseCors, 500, {
            error_code: 'authentication_error',
          })
        }
        if (explicitCredentials) {
          if (!authRes || authRes.status !== 'authenticated') {
            const invalidReason =
              authRes && authRes.status === 'invalid' && authRes.reason
                ? authRes.reason
                : 'Invalid or expired API key.'
            const errorCode =
              authRes && authRes.status === 'invalid' && authRes.errorCode
                ? authRes.errorCode
                : 'invalid_api_key'

            scheduleTelemetry(
              config,
              {
                kind: 'tool_call',
                method: 'tools/call',
                tool: tool.name,
                authMode: 'api_key',
                ok: false,
                isError: true,
                status: 401,
                latencyMs: Date.now() - startedAt,
                ...(extractedCred?.keyPrefix ? { keyPrefix: extractedCred.keyPrefix } : {}),
                errorCode,
                requestId,
              },
              telemetryCtx,
            )

            return jsonRpcError(
              rpcId,
              -32001,
              invalidReason,
              {
                ...baseCors,
                'WWW-Authenticate': 'Bearer error="invalid_token"',
              },
              401,
              {
                error_code: errorCode,
                ...(config.freeApiKeyUrl ? { free_api_key_url: config.freeApiKeyUrl } : {}),
                ...(config.upgradeUrl ? { upgrade_url: config.upgradeUrl } : {}),
              },
              { error_code: errorCode },
            )
          }
          auth = authRes
        } else if (authRes) {
          if (authRes.status === 'invalid') {
            const errorCode = authRes.errorCode || 'invalid_api_key'
            scheduleTelemetry(
              config,
              {
                kind: 'tool_call',
                method: 'tools/call',
                tool: tool.name,
                authMode: 'api_key',
                ok: false,
                isError: true,
                status: 401,
                latencyMs: Date.now() - startedAt,
                errorCode,
                requestId,
              },
              telemetryCtx,
            )
            return jsonRpcError(
              rpcId,
              -32001,
              authRes.reason || 'Invalid or expired API key.',
              {
                ...baseCors,
                'WWW-Authenticate': 'Bearer error="invalid_token"',
              },
              401,
              { error_code: errorCode },
              { error_code: errorCode },
            )
          }
          if (authRes.status === 'authenticated') {
            auth = authRes
          }
        }
      }

      const authUser = auth.status === 'authenticated' ? auth : null
      const isAuthenticated = authUser !== null
      const isPro =
        authUser !== null &&
        (authUser.isPro ?? isMcpProPlan(authUser.plan))
      const keyPrefix = authUser?.keyPrefix ?? extractedCred?.keyPrefix
      const authIdentity = {
        ...(keyPrefix ? { keyPrefix } : {}),
        ...(authUser?.userId ? { userId: authUser.userId } : {}),
        ...(authUser?.actorKey ? { actorKey: authUser.actorKey } : {}),
      }
      const authMode: McpAuthMode = isAuthenticated
        ? isPro
          ? 'pro'
          : 'api_key'
        : access === 'trial'
          ? 'trial'
          : 'anonymous'

      // Enforce access tier
      if (access === 'authenticated' && !isAuthenticated) {
        const errResult = buildMcpQuotaError({
          errorCode: 'auth_required',
          message: `Tool "${tool.name}" requires an API key via Authorization: Bearer <key> or X-API-Key.`,
          limitScope: 'authenticated_required',
          freeApiKeyUrl: config.freeApiKeyUrl,
          upgradeUrl: config.upgradeUrl,
          tool: tool.name,
        })
        scheduleTelemetry(
          config,
          {
            kind: 'tool_call',
            method: 'tools/call',
            tool: tool.name,
            authMode,
            ok: false,
            isError: true,
            status: 401,
            latencyMs: Date.now() - startedAt,
            errorCode: 'auth_required',
            requestId,
          },
          telemetryCtx,
        )
        return jsonRpcSuccess(rpcId, errResult, baseCors, 200)
      }

      if (access === 'pro' && !isPro) {
        const errorCode = isAuthenticated ? 'pro_required' : 'auth_required'
        const errResult = buildMcpQuotaError({
          errorCode,
          message: isAuthenticated
            ? `Tool "${tool.name}" requires a Pro plan.`
            : `Tool "${tool.name}" requires an authenticated Pro API key.`,
          limitScope: 'pro_plan',
          freeApiKeyUrl: config.freeApiKeyUrl,
          upgradeUrl: config.upgradeUrl,
          tool: tool.name,
        })
        scheduleTelemetry(
          config,
          {
            kind: 'tool_call',
            method: 'tools/call',
            tool: tool.name,
            authMode,
            ok: false,
            isError: true,
            status: isAuthenticated ? 403 : 401,
            latencyMs: Date.now() - startedAt,
            ...authIdentity,
            errorCode,
            requestId,
          },
          telemetryCtx,
        )
        return jsonRpcSuccess(rpcId, errResult, baseCors, 200)
      }

      const rawArgs: Record<string, unknown> = hasArguments
        ? (params.arguments as Record<string, unknown>)
        : {}

      // Validate input schema if provided
      let validatedArgs: unknown = rawArgs
      if (tool.schema) {
        const parsedArgs = tool.schema.safeParse(rawArgs)
        if (!parsedArgs.success) {
          const payload = {
            error_code: 'invalid_arguments',
            message: `Invalid arguments for tool "${tool.name}"`,
            issues: parsedArgs.error.issues,
          }
          const errResult: McpToolResult = {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          }
          scheduleTelemetry(
            config,
            {
              kind: 'tool_call',
              method: 'tools/call',
              tool: tool.name,
              authMode,
              ok: false,
              isError: true,
              status: 400,
              latencyMs: Date.now() - startedAt,
              ...authIdentity,
              errorCode: 'invalid_arguments',
              requestId,
            },
            telemetryCtx,
          )
          return jsonRpcSuccess(rpcId, errResult, baseCors, 200)
        }
        validatedArgs = parsedArgs.data
      }

      // Check quota if hook provided (receives Zod-validated args)
      let quotaDecision: McpQuotaDecision | undefined
      if (config.checkQuota) {
        const quotaArgs =
          validatedArgs && typeof validatedArgs === 'object' && !Array.isArray(validatedArgs)
            ? (validatedArgs as Record<string, unknown>)
            : rawArgs
        try {
          quotaDecision = await config.checkQuota({
            request,
            runtime: runtimeCtx as TRuntime,
            tool: tool.name,
            access,
            authMode,
            auth,
            args: quotaArgs,
            requestId,
          })
        } catch (err) {
          const message =
            config.exposeInternalErrors && err instanceof Error
              ? err.message
              : 'Internal quota check error.'
          scheduleTelemetry(
            config,
            {
              kind: 'tool_call',
              method: 'tools/call',
              tool: tool.name,
              authMode,
              ok: false,
              isError: true,
              status: 500,
              latencyMs: Date.now() - startedAt,
              ...authIdentity,
              errorCode: 'quota_check_error',
              requestId,
            },
            telemetryCtx,
          )
          return jsonRpcError(rpcId, -32603, message, baseCors, 500, {
            error_code: 'quota_check_error',
          })
        }
        if (!quotaDecision.allowed) {
          const errorCode = quotaDecision.errorCode || 'quota_exceeded'
          const quotaErr = buildMcpQuotaError({
            errorCode,
            message: quotaDecision.message,
            limitScope:
              quotaDecision.limitScope ??
              (authMode === 'trial' || authMode === 'anonymous' ? 'anonymous_trial' : authMode),
            limit: quotaDecision.limit,
            remaining: quotaDecision.remaining ?? 0,
            resetsAt: quotaDecision.resetsAt,
            upgradeUrl: quotaDecision.upgradeUrl ?? config.upgradeUrl,
            freeApiKeyUrl: quotaDecision.freeApiKeyUrl ?? config.freeApiKeyUrl,
            tool: tool.name,
          })
          scheduleTelemetry(
            config,
            {
              kind: 'tool_call',
              method: 'tools/call',
              tool: tool.name,
              authMode,
              ok: false,
              isError: true,
              status: 429,
              latencyMs: Date.now() - startedAt,
              ...authIdentity,
              errorCode,
              requestId,
            },
            telemetryCtx,
          )
          if (config.quotaErrorTransport === 'http_429') {
            return jsonRpcError(
              rpcId,
              -32029,
              quotaDecision.message?.trim() || 'Rate limit or trial quota exceeded.',
              baseCors,
              429,
              quotaErr.structuredContent,
              { error_code: errorCode },
            )
          }
          return jsonRpcSuccess(rpcId, quotaErr, baseCors, 200)
        }
      }

      // B2A Paid MCP Server Credits Middleware (`reserve -> execute -> commit/release`)
      const baseToolCtx: Omit<McpToolContext<TRuntime>, 'billing'> = {
        request,
        runtime: runtimeCtx as TRuntime,
        ...(executionCtx ? { executionCtx } : {}),
        auth,
        authMode,
        ...(quotaDecision ? { quota: quotaDecision } : {}),
        requestId,
      }

      let requiredCredits = 0
      if (tool.creditsCost !== undefined) {
        const rawCost =
          typeof tool.creditsCost === 'function'
            ? tool.creditsCost(validatedArgs, baseToolCtx)
            : tool.creditsCost
        if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost > 0) {
          requiredCredits = Math.ceil(rawCost)
        }
      }
      if (requiredCredits > 0 && !config.billing) {
        scheduleTelemetry(
          config,
          {
            kind: 'tool_call',
            method: 'tools/call',
            tool: tool.name,
            authMode,
            ok: false,
            isError: true,
            status: 503,
            latencyMs: Date.now() - startedAt,
            ...authIdentity,
            errorCode: 'billing_not_configured',
            requestId,
          },
          telemetryCtx,
        )
        return jsonRpcError(
          rpcId,
          -32603,
          `Paid tool "${tool.name}" requires ${requiredCredits} credits, but MCP server billing is not configured.`,
          baseCors,
          503,
          {
            code: 'BILLING_NOT_CONFIGURED',
            error_code: 'billing_not_configured',
            tool: tool.name,
            required_credits: requiredCredits,
          },
          { error_code: 'billing_not_configured' },
        )
      }

      let activeBillingLedger: McpCreditsLedgerLike | null = null
      let billingOperationId: string | null = null
      let billingAccountId: string | null = null
      let actualCreditsOverride: number | undefined

      const buildPaymentRequiredResponse = (params: {
        reason: 'auth_required' | 'insufficient_credits'
        message: string
        availableCredits?: number
      }): Response => {
        const topUpUrl = config.billing?.topUpUrl ?? config.upgradeUrl
        const x402Cfg = config.billing?.x402
        const amountUsd =
          x402Cfg?.pricePerCreditUsd !== undefined &&
          Number.isFinite(x402Cfg.pricePerCreditUsd) &&
          x402Cfg.pricePerCreditUsd > 0
            ? Number((requiredCredits * x402Cfg.pricePerCreditUsd).toFixed(6))
            : undefined
        const x402Meta = x402Cfg
          ? {
              ...(x402Cfg.network ? { network: x402Cfg.network } : {}),
              ...(x402Cfg.payTo ? { payTo: x402Cfg.payTo } : {}),
              ...(x402Cfg.asset ? { asset: x402Cfg.asset } : {}),
              ...(x402Cfg.pricePerCreditUsd !== undefined
                ? { pricePerCreditUsd: x402Cfg.pricePerCreditUsd }
                : {}),
              ...(amountUsd !== undefined ? { amountUsd } : {}),
            }
          : undefined

        const paymentData: Record<string, unknown> = {
          code: 'PAYMENT_REQUIRED',
          error_code: 'PAYMENT_REQUIRED',
          reason: params.reason,
          message: params.message,
          tool: tool.name,
          required_credits: requiredCredits,
          ...(params.availableCredits !== undefined
            ? { available_credits: params.availableCredits }
            : {}),
          ...(topUpUrl ? { topUpUrl, top_up_url: topUpUrl, upgrade_url: topUpUrl } : {}),
          ...(config.freeApiKeyUrl ? { free_api_key_url: config.freeApiKeyUrl } : {}),
          ...(x402Meta ? { x402: x402Meta } : {}),
        }

        const headerMeta = JSON.stringify({
          code: 'PAYMENT_REQUIRED',
          reason: params.reason,
          tool: tool.name,
          requiredCredits,
          ...(params.availableCredits !== undefined
            ? { availableCredits: params.availableCredits }
            : {}),
          ...(topUpUrl ? { topUpUrl } : {}),
          ...(x402Meta ? { x402: x402Meta } : {}),
        })

        const paymentHeaders: Record<string, string> = {
          ...baseCors,
          'X-Payment-Required': headerMeta,
        }

        scheduleTelemetry(
          config,
          {
            kind: 'tool_call',
            method: 'tools/call',
            tool: tool.name,
            authMode,
            ok: false,
            isError: true,
            status: 402,
            latencyMs: Date.now() - startedAt,
            ...authIdentity,
            ...(billingAccountId ? { userId: billingAccountId } : {}),
            errorCode: 'PAYMENT_REQUIRED',
            requestId,
          },
          telemetryCtx,
        )

        if (config.billing?.errorTransport === 'tool_result') {
          const toolErr: McpToolResult = {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(paymentData) }],
            structuredContent: paymentData,
          }
          return jsonRpcSuccess(rpcId, toolErr, paymentHeaders, 200)
        }

        return jsonRpcError(
          rpcId,
          -32002,
          params.message,
          paymentHeaders,
          402,
          paymentData,
          {
            error_code: 'PAYMENT_REQUIRED',
            ...(topUpUrl ? { topUpUrl } : {}),
          },
        )
      }

      if (requiredCredits > 0 && config.billing) {
        let resolvedAcct: McpResolvedBillingAccount | null | undefined
        if (config.billing.resolveAccount) {
          resolvedAcct = await config.billing.resolveAccount(request, runtimeCtx as TRuntime)
        } else if (authUser?.userId) {
          resolvedAcct = { accountId: authUser.userId, plan: authUser.plan }
        } else if (authUser?.actorKey) {
          resolvedAcct = {
            accountId: authUser.actorKey.replace(/^user:/, ''),
            plan: authUser.plan,
          }
        }

        if (!resolvedAcct || !resolvedAcct.accountId || !resolvedAcct.accountId.trim()) {
          const topUpHint = config.billing.topUpUrl
            ? ` Top up or obtain a paid API key at ${config.billing.topUpUrl}.`
            : ''
          return buildPaymentRequiredResponse({
            reason: 'auth_required',
            message: `Payment required: tool "${tool.name}" costs ${requiredCredits} credits. Provide a valid paid Bearer API key.${topUpHint}`,
          })
        }

        billingAccountId = resolvedAcct.accountId.trim()
        activeBillingLedger =
          typeof config.billing.ledger === 'function'
            ? await config.billing.ledger(runtimeCtx as TRuntime, request)
            : config.billing.ledger
        billingOperationId = `mcp:${billingAccountId}:${tool.name}:${crypto.randomUUID()}`

        try {
          await activeBillingLedger.reserve({
            operationId: billingOperationId,
            accountId: billingAccountId,
            feature: `mcp:${tool.name}`,
            amount: requiredCredits,
            ...(config.billing.reservationTtlMs !== undefined
              ? { ttlMs: config.billing.reservationTtlMs }
              : {}),
          })
        } catch (reserveErr) {
          const details =
            reserveErr && typeof reserveErr === 'object' && 'details' in reserveErr
              ? ((reserveErr as { details?: Record<string, unknown> }).details ?? {})
              : {}
          const errCode =
            reserveErr && typeof reserveErr === 'object' && 'code' in reserveErr
              ? String((reserveErr as { code?: unknown }).code ?? '')
              : ''
          const isInsufficient =
            errCode === 'QUOTA_EXCEEDED' ||
            details.code === 'INSUFFICIENT_CREDITS' ||
            (reserveErr instanceof Error &&
              /insufficient\s+credits|INSUFFICIENT_CREDITS|QUOTA_EXCEEDED/i.test(reserveErr.message))

          if (isInsufficient) {
            let availableCredits: number | undefined =
              typeof details.available === 'number' ? details.available : undefined
            if (
              availableCredits === undefined &&
              typeof activeBillingLedger.getBalance === 'function'
            ) {
              try {
                const snap = await activeBillingLedger.getBalance(billingAccountId)
                availableCredits = snap.available
              } catch {
                // ignore balance probe error
              }
            }
            const topUpHint = config.billing.topUpUrl
              ? ` Top up credits at ${config.billing.topUpUrl}.`
              : ''
            return buildPaymentRequiredResponse({
              reason: 'insufficient_credits',
              availableCredits,
              message: `Insufficient credits for tool "${tool.name}" (required: ${requiredCredits}${
                availableCredits !== undefined ? `, available: ${availableCredits}` : ''
              }).${topUpHint}`,
            })
          }

          const message =
            config.exposeInternalErrors && reserveErr instanceof Error
              ? reserveErr.message
              : 'Internal billing reservation error.'
          return jsonRpcError(rpcId, -32603, message, baseCors, 500, {
            error_code: 'billing_reservation_error',
          })
        }
      }

      const billingChargeCtx: McpToolBillingCharge | undefined =
        activeBillingLedger && billingOperationId && billingAccountId
          ? {
              accountId: billingAccountId,
              operationId: billingOperationId,
              reservedCredits: requiredCredits,
              setActualCredits(actual: number) {
                if (Number.isFinite(actual) && actual >= 0 && actual <= requiredCredits) {
                  actualCreditsOverride = Math.floor(actual)
                }
              },
            }
          : undefined

      // Execute tool
      try {
        const rawOutput = await tool.execute(validatedArgs, {
          ...baseToolCtx,
          ...(billingChargeCtx ? { billing: billingChargeCtx } : {}),
        })
        const normalized = normalizeToolOutput(rawOutput)
        const isError = normalized.isError === true

        let responseHeaders = baseCors
        if (activeBillingLedger && billingOperationId) {
          const commitRes = await activeBillingLedger.commit(billingOperationId, {
            ...(actualCreditsOverride !== undefined ? { actualAmount: actualCreditsOverride } : {}),
            metadata: {
              tool: tool.name,
              requestId,
              isError,
            },
          })
          responseHeaders = {
            ...baseCors,
            'X-Credits-Charged': String(commitRes.settledAmount),
            'X-Credits-Balance': String(commitRes.balanceAfter),
          }
        }

        const toolErrorCode =
          isError &&
          typeof normalized.structuredContent?.error_code === 'string' &&
          normalized.structuredContent.error_code.trim().length > 0
            ? normalized.structuredContent.error_code.trim()
            : undefined

        scheduleTelemetry(
          config,
          {
            kind: 'tool_call',
            method: 'tools/call',
            tool: tool.name,
            authMode,
            ok: !isError,
            isError,
            status: isError ? 400 : 200,
            latencyMs: Date.now() - startedAt,
            ...authIdentity,
            ...(billingAccountId ? { userId: billingAccountId } : {}),
            ...(toolErrorCode ? { errorCode: toolErrorCode } : {}),
            requestId,
          },
          telemetryCtx,
        )

        return jsonRpcSuccess(rpcId, normalized, responseHeaders, 200)
      } catch (err) {
        if (activeBillingLedger && billingOperationId) {
          await activeBillingLedger
            .release(billingOperationId, 'mcp_tool_execution_error')
            .catch(() => undefined)
        }
        const message =
          config.exposeInternalErrors && err instanceof Error
            ? err.message
            : 'Tool execution failed.'
        const payload = {
          error_code: 'tool_execution_error',
          message,
          tool: tool.name,
        }
        const errResult: McpToolResult = {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
        scheduleTelemetry(
          config,
          {
            kind: 'tool_call',
            method: 'tools/call',
            tool: tool.name,
            authMode,
            ok: false,
            isError: true,
            status: 500,
            latencyMs: Date.now() - startedAt,
            ...authIdentity,
            errorCode: 'tool_execution_error',
            requestId,
          },
          telemetryCtx,
        )
        return jsonRpcSuccess(rpcId, errResult, baseCors, 200)
      }
    }

    // 12. Method not found
    return jsonRpcError(rpcId, -32601, `Method not found: ${rpcMethod}`, baseCors, 200)
  }
}

/**
 * Options for `createMcpAnalyticsTelemetryHook`, which bridges MCP server telemetry into
 * first-party `recordServerEvent()` with dual `status`/`http_status`, `error_code` fidelity,
 * request-aware QA/Bot classification, `surface: 'mcp_server'` failure tagging, and
 * automatic `mcp_quota_hit` emission on 429 / `quota_exceeded`.
 */
export interface McpAnalyticsTelemetryHookOptions<TRuntime = unknown> {
  /** Optional server event whitelist. When omitted, standard MCP telemetry events pass through. */
  whitelist?: CompiledServerWhitelist
  projectId: string | ((ctx: McpTelemetryContext<TRuntime>) => string)
  env: TargetEnv | ((ctx: McpTelemetryContext<TRuntime>) => TargetEnv)
  sink: (event: FirstPartyEvent, ctx: McpTelemetryContext<TRuntime>) => Promise<void> | void
  /** Endpoint path override (defaults to `new URL(ctx.request.url).pathname` or `'/api/mcp'`). */
  path?: string
  /** Default `utm_source` for non-QA MCP events (default: `'mcp_server'`). Never overrides QA hits. */
  utmSource?: string
  /** Event name for handshake events (default: `'mcp_handshake'`). */
  handshakeEventName?: string
  /** Event name for tool call events (default: `'mcp_tool_call'`). */
  toolCallEventName?: string
  /** Event name emitted alongside `mcp_tool_call` on 429 / `quota_exceeded` (default: `'mcp_quota_hit'`). */
  quotaHitEventName?: string
  /** Surface label stamped on failed MCP events (default: `'mcp_server'`). */
  failureSurface?: string
  /** Emit secondary `mcp_quota_hit` event on `status === 429 || errorCode === 'quota_exceeded'` (default: `true`). */
  emitQuotaHitEvent?: boolean
  /** Custom actor key resolver. */
  resolveActorKey?: (event: McpTelemetryEvent, ctx: McpTelemetryContext<TRuntime>) => string
  /** Custom visitor ID resolver. */
  resolveVisitorId?: (
    event: McpTelemetryEvent,
    ctx: McpTelemetryContext<TRuntime>,
  ) => string | undefined
  /** Optional TrafficClassifierConfig forwarded to `recordServerEvent()`. */
  classifierConfig?: TrafficClassifierConfig
}

function createDefaultMcpTelemetryWhitelist(eventNames: readonly string[]): CompiledServerWhitelist {
  const allowedSet = new Set(eventNames)
  return {
    allowedEvents: [...allowedSet],
    clientAllowedEvents: [],
    serverAllowedEvents: [...allowedSet],
    entityIds: [],
    hasEvent(eventName: string) {
      return allowedSet.has(eventName)
    },
    hasEntity() {
      return false
    },
    validate(eventName, props) {
      if (!allowedSet.has(eventName)) {
        return { ok: false, error: `Unknown MCP telemetry event: ${eventName}` }
      }
      return {
        ok: true,
        data:
          props && typeof props === 'object' && !Array.isArray(props)
            ? { ...(props as Record<string, unknown>) }
            : {},
      }
    },
  }
}

/**
 * Create a drop-in `McpServerConfig.onTelemetry` hook that records MCP handshakes, tool calls,
 * and quota hits via `recordServerEvent()`:
 * - Dual-writes `status` + `http_status` for Console error-class separation (4xx / 429 / 5xx)
 * - Preserves `error_code` verbatim
 * - Passes `ctx.request` for 5-layer QA/Bot classification (QA traffic forced `internal`, never masked by `utm_source: 'mcp_server'`)
 * - Tags failed `/api/mcp` events with `surface: 'mcp_server'`
 * - Emits a paired `mcp_quota_hit` funnel event whenever `status === 429` or `errorCode === 'quota_exceeded'`
 */
export function createMcpAnalyticsTelemetryHook<TRuntime = unknown>(
  opts: McpAnalyticsTelemetryHookOptions<TRuntime>,
): NonNullable<McpServerConfig<TRuntime>['onTelemetry']> {
  const utmSource = opts.utmSource ?? 'mcp_server'
  const handshakeEventName = opts.handshakeEventName ?? 'mcp_handshake'
  const toolCallEventName = opts.toolCallEventName ?? 'mcp_tool_call'
  const quotaHitEventName = opts.quotaHitEventName ?? 'mcp_quota_hit'
  const whitelist =
    opts.whitelist ??
    createDefaultMcpTelemetryWhitelist([
      handshakeEventName,
      toolCallEventName,
      quotaHitEventName,
    ])
  const failureSurface = opts.failureSurface ?? 'mcp_server'
  const emitQuotaHitEvent = opts.emitQuotaHitEvent !== false

  return async (event, ctx) => {
    const projectId =
      typeof opts.projectId === 'function' ? opts.projectId(ctx) : opts.projectId
    const env = typeof opts.env === 'function' ? opts.env(ctx) : opts.env

    let path = opts.path
    if (!path) {
      try {
        path = new URL(ctx.request.url).pathname || '/api/mcp'
      } catch {
        path = '/api/mcp'
      }
    }

    const extractedCred = extractMcpApiKey(ctx.request)
    const defaultActorKey =
      event.kind === 'tool_call'
        ? event.actorKey ||
          (event.userId
            ? `user:${event.userId}`
            : event.keyPrefix
              ? `mcp_key:${event.keyPrefix}`
              : extractedCred
                ? `mcp_key:${extractedCred.keyPrefix}`
                : 'mcp:anonymous')
        : extractedCred
          ? `mcp_key:${extractedCred.keyPrefix}`
          : 'mcp:anonymous'

    const actorKey = opts.resolveActorKey ? opts.resolveActorKey(event, ctx) : defaultActorKey
    const visitorId = opts.resolveVisitorId ? opts.resolveVisitorId(event, ctx) : undefined
    const isFailure = !event.ok || (event.kind === 'tool_call' && event.isError)
    const sink = (ev: FirstPartyEvent) => opts.sink(ev, ctx)

    if (event.kind === 'handshake') {
      const props: Record<string, unknown> = {
        method: event.method,
        auth_mode: extractedCred ? 'api_key' : 'anonymous',
        status: event.status,
        http_status: event.status,
        ok: event.ok,
        latency_ms: event.latencyMs,
        request_id: event.requestId,
        ...(event.clientName ? { client_name: event.clientName } : {}),
        ...(event.clientVersion ? { client_version: event.clientVersion } : {}),
        ...(event.protocolVersion ? { protocol_version: event.protocolVersion } : {}),
        ...(isFailure ? { surface: failureSurface } : {}),
      }

      await recordServerEvent({
        whitelist,
        projectId,
        env,
        eventName: handshakeEventName,
        actorKey,
        ...(visitorId ? { visitorId } : {}),
        path,
        utmSource,
        channel: 'mcp',
        request: ctx.request,
        classifierConfig: opts.classifierConfig,
        props,
        sink,
      })
      return
    }

    const toolProps: Record<string, unknown> = {
      method: event.method,
      tool: event.tool,
      auth_mode: event.authMode,
      ok: event.ok,
      is_error: event.isError,
      status: event.status,
      http_status: event.status,
      latency_ms: event.latencyMs,
      request_id: event.requestId,
      ...(event.errorCode ? { error_code: event.errorCode } : {}),
      ...(event.keyPrefix ? { key_prefix: event.keyPrefix } : {}),
      ...(isFailure ? { surface: failureSurface } : {}),
    }

    await recordServerEvent({
      whitelist,
      projectId,
      env,
      eventName: toolCallEventName,
      actorKey,
      ...(visitorId ? { visitorId } : {}),
      path,
      utmSource,
      channel: 'mcp',
      request: ctx.request,
      classifierConfig: opts.classifierConfig,
      props: toolProps,
      sink,
    })

    const isQuotaHit = event.status === 429 || event.errorCode === 'quota_exceeded'
    if (emitQuotaHitEvent && isQuotaHit) {
      const quotaProps: Record<string, unknown> = {
        method: event.method,
        tool: event.tool,
        auth_mode: event.authMode,
        status: event.status,
        http_status: event.status,
        error_code: event.errorCode || 'quota_exceeded',
        surface: failureSurface,
        latency_ms: event.latencyMs,
        request_id: event.requestId,
        ...(event.keyPrefix ? { key_prefix: event.keyPrefix } : {}),
      }
      await recordServerEvent({
        whitelist,
        projectId,
        env,
        eventName: quotaHitEventName,
        actorKey,
        ...(visitorId ? { visitorId } : {}),
        path,
        utmSource,
        channel: 'mcp',
        request: ctx.request,
        classifierConfig: opts.classifierConfig,
        props: quotaProps,
        sink,
      })
    }
  }
}

/**
 * Alias for `createMcpServerHandler` for concise B2A / Streamable HTTP server creation.
 */
export const createMcpServer = createMcpServerHandler

/**
 * Hono-compatible route adapter wrapping `createMcpServerHandler`.
 * Safely tolerates missing `c.executionCtx` outside Cloudflare Workers.
 */
export function createHonoMcpRoute<TEnv = unknown>(
  config: McpServerConfig<TEnv>,
): (c: HonoContextLike<TEnv>) => Promise<Response> {
  const handler = createMcpServerHandler(config)
  return (c: HonoContextLike<TEnv>) => {
    let executionCtx: EdgeExecutionContextLike | undefined
    try {
      executionCtx = c.executionCtx
    } catch {
      executionCtx = undefined
    }
    return handler(c.req.raw, c.env, executionCtx)
  }
}

export interface HonoMcpAppLike<TEnv = unknown> {
  all(path: string, handler: (c: HonoContextLike<TEnv>) => Response | Promise<Response>): unknown
  get(path: string, handler: (c: HonoContextLike<TEnv>) => Response | Promise<Response>): unknown
}

export interface MountHonoMcpEndpointsOptions<TEnv = unknown> {
  /** Base MCP Streamable HTTP endpoint path (default: `'/mcp'`). */
  mcpPath?: string
  /** Also mount `<mcpPath>/` trailing-slash alias (default: `true`). */
  mountTrailingSlash?: boolean
  /** Path for the MCP Server Card JSON endpoint (default: `'/.well-known/mcp/server-card.json'`). Set `false` to disable. */
  serverCardPath?: string | false
  /** Optional overrides or custom builder for `/.well-known/mcp/server-card.json`. */
  serverCard?:
    | Partial<McpServerCardOptions>
    | ((c: HonoContextLike<TEnv>) => Record<string, unknown>)
  /** Path for Official MCP Registry Ed25519 domain verification (default: `'/.well-known/mcp-registry-auth'`). Set `false` to disable. */
  registryAuthPath?: string | false
  /** Env binding key holding the Ed25519 public key (default: `'MCP_REGISTRY_PUBLIC_KEY'`). */
  registryAuthEnvKey?: string
  /** Optional static Ed25519 public key override (takes precedence over `c.env[registryAuthEnvKey]`). */
  registryPublicKey?: string
  /** Cache-Control header for server-card and registry-auth endpoints (default: `'public, max-age=300'`). */
  cacheControl?: string
  /** Also mount Glama & mcptry verification routes via `mountMcpVerificationRoutes` (default: `false`). */
  mountVerificationRoutes?: boolean | Omit<MountMcpVerificationRoutesOptions, 'mcpPath'>
}

export interface MountedHonoMcpEndpoints<TEnv = unknown> {
  mcpPath: string
  serverCardPath: string | null
  registryAuthPath: string | null
  handler: (c: HonoContextLike<TEnv>) => Promise<Response>
}

/**
 * Mount the complete Streamable HTTP MCP endpoint suite on a Hono-compatible app:
 * - `ALL <mcpPath>` (and `<mcpPath>/` by default, default `'/mcp'`)
 * - `GET /.well-known/mcp/server-card.json`
 * - `GET /.well-known/mcp-registry-auth` (automatically serves `v=MCPv1; k=ed25519; p=<key>` when `MCP_REGISTRY_PUBLIC_KEY` is configured, 404 when absent)
 * - Optionally Glama & mcptry verification routes when `mountVerificationRoutes` is enabled.
 */
export function mountHonoMcpEndpoints<TEnv = McpVerificationEnv & Record<string, unknown>>(
  app: HonoMcpAppLike<TEnv>,
  config: McpServerConfig<TEnv>,
  options: MountHonoMcpEndpointsOptions<TEnv> = {},
): MountedHonoMcpEndpoints<TEnv> {
  const mcpPath = normalizeMcpPath(options.mcpPath, '/mcp')
  const cacheControl = options.cacheControl ?? 'public, max-age=300'
  const routeHandler = createHonoMcpRoute(config)

  app.all(mcpPath, routeHandler)
  if (options.mountTrailingSlash !== false && mcpPath !== '/') {
    app.all(`${mcpPath}/`, routeHandler)
  }

  let serverCardPath: string | null = null
  if (options.serverCardPath !== false) {
    const rawCardPath = (options.serverCardPath ?? '/.well-known/mcp/server-card.json').trim()
    serverCardPath = rawCardPath.startsWith('/') ? rawCardPath : `/${rawCardPath}`
    const hasResources =
      (config.resources && config.resources.length > 0) ||
      (config.resourceTemplates && config.resourceTemplates.length > 0)
    const hasPrompts = Boolean(config.prompts && config.prompts.length > 0)
    const defaultCapabilities: McpServerCardOptions['capabilities'] = {
      tools: { listChanged: false },
      ...(hasResources ? { resources: { listChanged: false } } : {}),
      ...(hasPrompts ? { prompts: { listChanged: false } } : {}),
    }

    app.get(serverCardPath, (c) => {
      let card: Record<string, unknown>
      if (typeof options.serverCard === 'function') {
        card = options.serverCard(c)
      } else {
        const overrides = options.serverCard ?? {}
        let derivedEndpoint = overrides.endpoint ?? config.endpoint
        if (!derivedEndpoint) {
          try {
            const origin = new URL(c.req.raw.url).origin
            derivedEndpoint = `${origin}${mcpPath}`
          } catch {
            derivedEndpoint = mcpPath
          }
        }
        card = renderMcpServerCard({
          name: config.name,
          version: config.version,
          title: config.title,
          description: config.description,
          websiteUrl: config.websiteUrl,
          docsUrl: config.docsUrl,
          protocolVersions: config.supportedProtocolVersions,
          capabilities: defaultCapabilities,
          tools: config.tools.map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
            ...(t.access ? { access: t.access } : {}),
            ...(typeof t.creditsCost === 'number' && t.creditsCost > 0
              ? { creditsCost: t.creditsCost }
              : {}),
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
          ...overrides,
          endpoint: derivedEndpoint,
        })
      }

      return new Response(JSON.stringify(card, null, 2), {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': cacheControl,
          'access-control-allow-origin': '*',
        },
      })
    })
  }

  let registryAuthPath: string | null = null
  if (options.registryAuthPath !== false) {
    const rawAuthPath = (options.registryAuthPath ?? '/.well-known/mcp-registry-auth').trim()
    registryAuthPath = rawAuthPath.startsWith('/') ? rawAuthPath : `/${rawAuthPath}`

    app.get(registryAuthPath, (c) =>
      createMcpRegistryAuthResponse(
        c.env as Record<string, unknown> | McpVerificationEnv | undefined,
        {
          envKey: options.registryAuthEnvKey,
          publicKey: options.registryPublicKey,
          cacheControl,
        },
      ),
    )
  }

  if (options.mountVerificationRoutes) {
    mountMcpVerificationRoutes(
      app as {
        get(
          path: string,
          handler: (c: HonoContextLike<McpVerificationEnv>) => Response | Promise<Response>,
        ): unknown
      },
      {
        mcpPath,
        ...(typeof options.mountVerificationRoutes === 'object'
          ? options.mountVerificationRoutes
          : {}),
      },
    )
  }

  return {
    mcpPath,
    serverCardPath,
    registryAuthPath,
    handler: routeHandler,
  }
}

// ============================================================================
// Hosted MCP Discovery Bundle & Tool-Level Auth/Credits Guard
// ============================================================================

export type McpToolGuardFn<TArgs = Record<string, unknown>, TRuntime = unknown> = (
  tool: McpToolDefinition<TArgs, TRuntime>,
  args: TArgs,
  ctx: McpToolContext<TRuntime>,
  next: () => Promise<McpToolResult | Record<string, unknown> | object | string>,
) => Promise<McpToolResult | Record<string, unknown> | object | string>

export interface McpToolGuardChargeDecision {
  allowed: boolean
  errorCode?: string
  message?: string
  limitScope?: string
  limit?: number
  remaining?: number
  resetsAt?: string
  upgradeUrl?: string
  freeApiKeyUrl?: string
}

export interface McpToolGuardOptions<TRuntime = unknown> {
  /** Require an authenticated caller (`ctx.auth.status === 'authenticated'`). */
  requireAuth?: boolean
  /** Require a Pro caller (`ctx.auth.isPro || ctx.auth.plan === 'pro'`). */
  requirePro?: boolean
  /** Require every listed scope in `ctx.auth.scopes`. */
  requiredScopes?: readonly string[]
  /**
   * Optional per-call auth/credits/quota guard hook invoked right before tool execution.
   * Return `{ allowed: false, ... }` to block execution with a structured MCP tool error.
   */
  chargeCredits?: (params: {
    tool: McpToolDefinition<any, TRuntime>
    args: Record<string, unknown>
    ctx: McpToolContext<TRuntime>
  }) =>
    | Promise<McpToolGuardChargeDecision | void>
    | McpToolGuardChargeDecision
    | void
  freeApiKeyUrl?: string
  upgradeUrl?: string
}

export type McpToolGuard<TRuntime = unknown> =
  | McpToolGuardFn<any, TRuntime>
  | McpToolGuardOptions<TRuntime>

/**
 * Extracts a Bearer token from `Authorization: Bearer <token>` (optionally falling
 * back to `X-API-Key` when `allowXApiKey` is `true`, which is the default).
 */
export function extractBearerApiKey(
  request: Request,
  options: { allowXApiKey?: boolean } = {},
): ExtractedMcpCredential | null {
  if (options.allowXApiKey !== false) {
    return extractMcpApiKey(request)
  }
  const authHeader = request.headers.get('authorization')?.trim()
  if (!authHeader || !/^bearer\s+/i.test(authHeader)) {
    return null
  }
  const token = authHeader.replace(/^bearer\s+/i, '').trim()
  if (!token) return null
  return {
    scheme: 'bearer',
    token,
    keyPrefix: token.slice(0, 8),
  }
}

function resolveGuardedToolAccess<TRuntime>(
  existingAccess: McpToolAccess | undefined,
  guard: McpToolGuard<TRuntime>,
): McpToolAccess | undefined {
  if (typeof guard === 'function') {
    return existingAccess
  }
  if (guard.requirePro) {
    return 'pro'
  }
  if (guard.requireAuth || (guard.requiredScopes?.length ?? 0) > 0) {
    return existingAccess === 'pro' ? 'pro' : 'authenticated'
  }
  return existingAccess
}

/**
 * Wraps an `McpToolDefinition` with a reusable tool-level auth/scope/credits guard
 * without mutating the original tool definition.
 *
 * Promotes `access` when object-style `guard` specifies `requireAuth`, `requirePro`,
 * or `requiredScopes` so core access enforcement runs before schema/quota/billing,
 * and zeroes reserved credits (`ctx.billing?.setActualCredits?.(0)`) on any guard rejection.
 */
export function wrapMcpToolWithGuard<TArgs = Record<string, unknown>, TRuntime = unknown>(
  tool: McpToolDefinition<TArgs, TRuntime>,
  guard: McpToolGuard<TRuntime>,
): McpToolDefinition<TArgs, TRuntime> {
  const promotedAccess = resolveGuardedToolAccess(tool.access, guard)
  return {
    ...tool,
    ...(promotedAccess !== undefined ? { access: promotedAccess } : {}),
    async execute(args, ctx) {
      if (typeof guard === 'function') {
        let nextCalled = false
        const res = await guard(tool, args, ctx, () => {
          nextCalled = true
          return Promise.resolve(tool.execute(args, ctx))
        })
        if (!nextCalled && isMcpToolResult(res) && res.isError === true) {
          ctx.billing?.setActualCredits?.(0)
        }
        return res
      }

      if (
        (guard.requireAuth || guard.requirePro || (guard.requiredScopes?.length ?? 0) > 0) &&
        ctx.auth.status !== 'authenticated'
      ) {
        ctx.billing?.setActualCredits?.(0)
        return buildMcpQuotaError({
          errorCode: 'auth_required',
          limitScope: 'authenticated',
          tool: tool.name,
          freeApiKeyUrl: guard.freeApiKeyUrl,
          upgradeUrl: guard.upgradeUrl,
        })
      }

      if (guard.requirePro) {
        const isPro =
          ctx.auth.status === 'authenticated' &&
          (ctx.auth.isPro ?? isMcpProPlan(ctx.auth.plan))
        if (!isPro) {
          ctx.billing?.setActualCredits?.(0)
          return buildMcpQuotaError({
            errorCode: 'pro_required',
            limitScope: 'pro',
            tool: tool.name,
            freeApiKeyUrl: guard.freeApiKeyUrl,
            upgradeUrl: guard.upgradeUrl,
          })
        }
      }

      if (
        guard.requiredScopes &&
        guard.requiredScopes.length > 0 &&
        ctx.auth.status === 'authenticated'
      ) {
        const granted = new Set(ctx.auth.scopes ?? [])
        const missing = guard.requiredScopes.filter((s) => !granted.has(s))
        if (missing.length > 0) {
          ctx.billing?.setActualCredits?.(0)
          return buildMcpQuotaError({
            errorCode: 'insufficient_scope',
            message: `Missing required scope(s): ${missing.join(', ')}.`,
            limitScope: 'scope',
            tool: tool.name,
            freeApiKeyUrl: guard.freeApiKeyUrl,
            upgradeUrl: guard.upgradeUrl,
          })
        }
      }

      if (guard.chargeCredits) {
        const decision = await guard.chargeCredits({
          tool,
          args: (args ?? {}) as Record<string, unknown>,
          ctx,
        })
        if (decision && decision.allowed === false) {
          ctx.billing?.setActualCredits?.(0)
          return buildMcpQuotaError({
            errorCode: decision.errorCode ?? 'PAYMENT_REQUIRED',
            message: decision.message ?? `Credits or quota required to run "${tool.name}".`,
            limitScope: decision.limitScope ?? 'credits',
            limit: decision.limit,
            remaining: decision.remaining,
            resetsAt: decision.resetsAt,
            freeApiKeyUrl: decision.freeApiKeyUrl ?? guard.freeApiKeyUrl,
            upgradeUrl: decision.upgradeUrl ?? guard.upgradeUrl,
            tool: tool.name,
          })
        }
      }

      return tool.execute(args, ctx)
    },
  }
}

export interface HostedMcpApiKeyAuthConfig<TRuntime = unknown> {
  /** Verifies an extracted Bearer or `X-API-Key` credential. */
  verifyKey: (
    credential: ExtractedMcpCredential,
    ctx: { request: Request; runtime: TRuntime },
  ) => Promise<McpAuthResult | null | undefined> | McpAuthResult | null | undefined
  /** Optional custom credential extractor (defaults to `extractBearerApiKey`). */
  extractKey?: (request: Request) => ExtractedMcpCredential | null
  /** Allow `X-API-Key` alongside `Authorization: Bearer` when using default extractor (default `true`). */
  allowXApiKey?: boolean
}

export interface HostedMcpBundleConfig<TRuntime = McpVerificationEnv & Record<string, unknown>>
  extends McpServerConfig<TRuntime> {
  /** Base Streamable HTTP endpoint path (default `'/api/mcp'`). */
  mcpPath?: string
  /** Mount `<mcpPath>/` trailing-slash alias (default `true`). */
  mountTrailingSlash?: boolean
  /** Cache-Control header for discovery endpoints (default `'public, max-age=300'`). */
  cacheControl?: string
  /** Repository URL advertised in `/.well-known/mcp/server-card.json` and `/.well-known/glama.json`. */
  repository?: string
  /** Explicit authentication metadata advertised in `/.well-known/mcp/server-card.json`. */
  authentication?: McpServerCardOptions['authentication']
  /** Optional overrides merged into `renderMcpServerCard(...)`. */
  serverCard?: Partial<McpServerCardOptions>
  /** Glama connector manifest configuration (`claimToken` and/or `maintainers`). */
  glama?: GlamaManifestOptions
  /** Official MCP Registry Ed25519 domain verification configuration. */
  registryAuth?: CreateMcpRegistryAuthResponseOptions
  /** Optional static `/.well-known/mcptry-verify.txt` token override. */
  mcptryVerifyToken?: string
  /** Optional declarative Bearer / `X-API-Key` authenticator (used when `authenticate` is not provided). */
  apiKeyAuth?: HostedMcpApiKeyAuthConfig<TRuntime>
  /** Optional tool-level auth/scope/credits guard wrapped around every tool in `tools`. */
  toolGuard?: McpToolGuard<TRuntime>
}

export interface HostedMcpBundlePaths {
  mcp: string
  serverCard: string
  glama: string
  mcpGlama: string
  registryAuth: string
  mcptryVerify: string
}

export interface HostedMcpBundle<TRuntime = McpVerificationEnv & Record<string, unknown>> {
  mcpPath: string
  paths: HostedMcpBundlePaths
  /** Builds the `/.well-known/mcp/server-card.json` payload. */
  serverCard(requestOrOrigin?: Request | string): Record<string, unknown>
  /** Builds the `/.well-known/glama.json` payload, or `null` when unconfigured. */
  glamaManifest(env?: McpVerificationEnv | Record<string, unknown>): Record<string, unknown> | null
  /** Builds the `/.well-known/mcp-registry-auth` text payload, or `null` when unconfigured. */
  registryAuthText(env?: McpVerificationEnv | Record<string, unknown>): string | null
  /** Extracts a Bearer (or `X-API-Key`) credential from an incoming `Request`. */
  extractApiKey(request: Request): ExtractedMcpCredential | null
  /** Individual Web-Standard route handlers for each hosted MCP endpoint. */
  handlers: {
    mcp: McpServerFetchHandler<TRuntime>
    serverCard: (request: Request, runtime?: TRuntime) => Response
    glama: (request: Request, runtime?: TRuntime) => Response
    registryAuth: (request: Request, runtime?: TRuntime) => Response
    mcptryVerify: (request: Request, runtime?: TRuntime) => Response
  }
  /**
   * Framework-agnostic Fetch dispatcher handling the MCP endpoint plus all discovery
   * `/.well-known/*` routes. Returns `null` when the request path does not match.
   */
  handleRequest(
    request: Request,
    runtime?: TRuntime,
    executionCtx?: EdgeExecutionContextLike,
  ): Promise<Response | null>
  /** Mounts all MCP and `/.well-known/*` routes onto a Hono-compatible app. */
  mount(app: HonoMcpAppLike<TRuntime>): MountedHonoMcpEndpoints<TRuntime>
}

function mergeVerificationEnv(
  runtime: unknown,
  staticGlama: GlamaManifestOptions | undefined,
  staticMcptryToken: string | undefined,
): McpVerificationEnv | undefined {
  const envObj =
    runtime && typeof runtime === 'object' ? (runtime as McpVerificationEnv) : undefined
  const claimToken = envObj?.GLAMA_CLAIM_TOKEN?.trim() || staticGlama?.claimToken?.trim()
  const mcptryToken = envObj?.MCPTRY_VERIFY_TOKEN?.trim() || staticMcptryToken?.trim()
  if (!envObj && !claimToken && !mcptryToken) return undefined
  return {
    ...envObj,
    ...(claimToken ? { GLAMA_CLAIM_TOKEN: claimToken } : {}),
    ...(mcptryToken ? { MCPTRY_VERIFY_TOKEN: mcptryToken } : {}),
  }
}

/**
 * Creates a complete, backward-compatible Hosted MCP Streamable HTTP bundle
 * producing standard discovery payloads and route handlers for:
 * - `ALL <mcpPath>` (default `/api/mcp`)
 * - `GET /.well-known/mcp/server-card.json`
 * - `GET /.well-known/glama.json` & `<mcpPath>/.well-known/glama.json`
 * - `GET /.well-known/mcp-registry-auth` (200 `v=MCPv1; k=ed25519; p=<key>` when configured, 404 otherwise)
 * - `GET /.well-known/mcptry-verify.txt`
 * - Optional Bearer / `X-API-Key` authentication & tool-level auth/credits guard wrapper.
 */
export function createHostedMcpBundle<
  TRuntime = McpVerificationEnv & Record<string, unknown>,
>(config: HostedMcpBundleConfig<TRuntime>): HostedMcpBundle<TRuntime> {
  const mcpPath = normalizeMcpPath(config.mcpPath, '/api/mcp')
  const mountTrailingSlash = config.mountTrailingSlash !== false
  const cacheControl = config.cacheControl ?? 'public, max-age=300'

  const paths: HostedMcpBundlePaths = {
    mcp: mcpPath,
    serverCard: '/.well-known/mcp/server-card.json',
    glama: '/.well-known/glama.json',
    mcpGlama: `${mcpPath === '/' ? '' : mcpPath}/.well-known/glama.json`,
    registryAuth: '/.well-known/mcp-registry-auth',
    mcptryVerify: '/.well-known/mcptry-verify.txt',
  }

  const extractApiKeyFn = (request: Request): ExtractedMcpCredential | null => {
    if (config.apiKeyAuth?.extractKey) {
      return config.apiKeyAuth.extractKey(request)
    }
    return extractBearerApiKey(request, { allowXApiKey: config.apiKeyAuth?.allowXApiKey })
  }

  const guardedTools = config.toolGuard
    ? config.tools.map((tool) => wrapMcpToolWithGuard(tool, config.toolGuard!))
    : [...config.tools]

  const resolvedAuthenticate: McpServerConfig<TRuntime>['authenticate'] =
    config.authenticate ??
    (config.apiKeyAuth
      ? async (request, runtime) => {
          const cred = extractApiKeyFn(request)
          if (!cred) {
            return { status: 'anonymous' }
          }
          const result = await config.apiKeyAuth!.verifyKey(cred, { request, runtime })
          if (!result || result.status === 'anonymous') {
            return {
              status: 'invalid',
              errorCode: 'invalid_api_key',
              reason: 'Invalid API key.',
            }
          }
          return result.status === 'authenticated' && !result.keyPrefix
            ? { ...result, keyPrefix: cred.keyPrefix }
            : result
        }
      : undefined)

  const serverConfig: McpServerConfig<TRuntime> = {
    ...config,
    tools: guardedTools,
    ...(resolvedAuthenticate ? { authenticate: resolvedAuthenticate } : {}),
  }

  const mcpHandler = createMcpServerHandler<TRuntime>(serverConfig)

  const guardRequiresAuth = Boolean(
    config.toolGuard &&
      typeof config.toolGuard !== 'function' &&
      (config.toolGuard.requireAuth ||
        config.toolGuard.requirePro ||
        (config.toolGuard.requiredScopes?.length ?? 0) > 0),
  )

  const hasAuthConfigured = Boolean(
    resolvedAuthenticate ||
      config.billing ||
      guardRequiresAuth ||
      guardedTools.some((t) => t.access === 'authenticated' || t.access === 'pro'),
  )
  const allToolsRequireAuth =
    guardedTools.length > 0 &&
    (guardRequiresAuth ||
      guardedTools.every((t) => t.access === 'authenticated' || t.access === 'pro'))

  const defaultAuthMetadata: McpServerCardOptions['authentication'] | undefined =
    config.authentication ??
    (hasAuthConfigured
      ? {
          type: 'bearer',
          optional: !allToolsRequireAuth,
          headers:
            config.apiKeyAuth?.allowXApiKey === false
              ? ['Authorization']
              : ['Authorization', 'X-API-Key'],
          ...(config.freeApiKeyUrl ? { freeApiKeyUrl: config.freeApiKeyUrl } : {}),
          ...(config.upgradeUrl ? { upgradeUrl: config.upgradeUrl } : {}),
        }
      : { type: 'none' })

  const hasResources =
    (config.resources && config.resources.length > 0) ||
    (config.resourceTemplates && config.resourceTemplates.length > 0)
  const hasPrompts = Boolean(config.prompts && config.prompts.length > 0)
  const defaultCapabilities: McpServerCardOptions['capabilities'] = {
    tools: { listChanged: false },
    ...(hasResources ? { resources: { listChanged: false } } : {}),
    ...(hasPrompts ? { prompts: { listChanged: false } } : {}),
  }

  const glamaFallback: Omit<GlamaManifestOptions, 'claimToken'> | undefined = config.glama
    ? {
        maintainers: config.glama.maintainers,
        name: config.glama.name,
        url: config.glama.url,
        mcpUrl: config.glama.mcpUrl,
        repository: config.glama.repository ?? config.repository,
        license: config.glama.license,
      }
    : config.repository
      ? { repository: config.repository }
      : undefined

  function resolveEndpoint(requestOrOrigin?: Request | string): string {
    const explicit = config.serverCard?.endpoint ?? config.endpoint
    if (explicit) return explicit
    if (requestOrOrigin) {
      const raw = typeof requestOrOrigin === 'string' ? requestOrOrigin : requestOrOrigin.url
      try {
        return `${new URL(raw).origin}${mcpPath}`
      } catch {
        // Fallback to relative mcpPath
      }
    }
    return mcpPath
  }

  function serverCard(requestOrOrigin?: Request | string): Record<string, unknown> {
    return renderMcpServerCard({
      name: config.name,
      version: config.version,
      title: config.title,
      description: config.description,
      websiteUrl: config.websiteUrl,
      docsUrl: config.docsUrl,
      repository: config.repository,
      protocolVersions: config.supportedProtocolVersions,
      capabilities: defaultCapabilities,
      authentication: defaultAuthMetadata,
      tools: guardedTools.map((t) => ({
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        description: t.description,
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
        ...(t.access ? { access: t.access } : {}),
        ...(typeof t.creditsCost === 'number' && t.creditsCost > 0
          ? { creditsCost: t.creditsCost }
          : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
      })),
      ...config.serverCard,
      endpoint: resolveEndpoint(requestOrOrigin),
    })
  }

  function glamaManifest(
    env?: McpVerificationEnv | Record<string, unknown>,
  ): Record<string, unknown> | null {
    const mergedEnv = mergeVerificationEnv(env, config.glama, config.mcptryVerifyToken)
    const claimToken = mergedEnv?.GLAMA_CLAIM_TOKEN?.trim()
    if (claimToken) {
      return renderGlamaManifest({ claimToken })
    }
    const envMaintainers = (mergedEnv?.GLAMA_MAINTAINERS ?? '')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean)
    const maintainers =
      envMaintainers.length > 0 ? envMaintainers : (glamaFallback?.maintainers ?? [])
    if (maintainers.length > 0 || glamaFallback?.name || glamaFallback?.mcpUrl) {
      return renderGlamaManifest({
        ...glamaFallback,
        maintainers,
      })
    }
    return null
  }

  function registryAuthText(env?: McpVerificationEnv | Record<string, unknown>): string | null {
    const envKey = config.registryAuth?.envKey?.trim() || 'MCP_REGISTRY_PUBLIC_KEY'
    const rawFromEnv =
      env && typeof env === 'object' ? (env as Record<string, unknown>)[envKey] : undefined
    const pubKey = (
      config.registryAuth?.publicKey ??
      (typeof rawFromEnv === 'string' ? rawFromEnv : '')
    ).trim()
    if (!pubKey) return null
    return renderMcpRegistryAuth(pubKey)
  }

  const serverCardHandler = (request: Request): Response =>
    new Response(JSON.stringify(serverCard(request), null, 2), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': cacheControl,
        'access-control-allow-origin': '*',
      },
    })

  const glamaHandler = (_request: Request, runtime?: TRuntime): Response =>
    createGlamaManifestResponse(
      mergeVerificationEnv(runtime, config.glama, config.mcptryVerifyToken),
      glamaFallback,
    )

  const registryAuthHandler = (_request: Request, runtime?: TRuntime): Response =>
    createMcpRegistryAuthResponse(
      runtime as Record<string, unknown> | McpVerificationEnv | undefined,
      {
        cacheControl,
        ...config.registryAuth,
      },
    )

  const mcptryVerifyHandler = (_request: Request, runtime?: TRuntime): Response =>
    createMcptryVerifyResponse(
      mergeVerificationEnv(runtime, config.glama, config.mcptryVerifyToken),
    )

  async function handleRequest(
    request: Request,
    runtime?: TRuntime,
    executionCtx?: EdgeExecutionContextLike,
  ): Promise<Response | null> {
    let pathname: string
    try {
      pathname = new URL(request.url).pathname
    } catch {
      return null
    }
    const method = request.method.toUpperCase()

    if (
      pathname === mcpPath ||
      (mountTrailingSlash && mcpPath !== '/' && pathname === `${mcpPath}/`)
    ) {
      return mcpHandler(request, runtime, executionCtx)
    }

    if (method === 'GET' || method === 'HEAD') {
      let res: Response | null = null
      if (pathname === paths.serverCard) {
        res = serverCardHandler(request)
      } else if (pathname === paths.glama || pathname === paths.mcpGlama) {
        res = glamaHandler(request, runtime)
      } else if (pathname === paths.registryAuth) {
        res = registryAuthHandler(request, runtime)
      } else if (pathname === paths.mcptryVerify) {
        res = mcptryVerifyHandler(request, runtime)
      }
      if (res) {
        return method === 'HEAD'
          ? new Response(null, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
            })
          : res
      }
    }

    return null
  }

  function mount(app: HonoMcpAppLike<TRuntime>): MountedHonoMcpEndpoints<TRuntime> {
    const routeHandler = (c: HonoContextLike<TRuntime>): Promise<Response> => {
      let executionCtx: EdgeExecutionContextLike | undefined
      try {
        executionCtx = c.executionCtx
      } catch {
        executionCtx = undefined
      }
      return mcpHandler(c.req.raw, c.env, executionCtx)
    }
    app.all(mcpPath, routeHandler)
    if (mountTrailingSlash && mcpPath !== '/') {
      app.all(`${mcpPath}/`, routeHandler)
    }

    app.get(paths.serverCard, (c) => serverCardHandler(c.req.raw))
    app.get(paths.glama, (c) => glamaHandler(c.req.raw, c.env))
    if (paths.mcpGlama !== paths.glama) {
      app.get(paths.mcpGlama, (c) => glamaHandler(c.req.raw, c.env))
    }
    app.get(paths.registryAuth, (c) => registryAuthHandler(c.req.raw, c.env))
    app.get(paths.mcptryVerify, (c) => mcptryVerifyHandler(c.req.raw, c.env))

    return {
      mcpPath,
      serverCardPath: paths.serverCard,
      registryAuthPath: paths.registryAuth,
      handler: routeHandler,
    }
  }

  return {
    mcpPath,
    paths,
    serverCard,
    glamaManifest,
    registryAuthText,
    extractApiKey: extractApiKeyFn,
    handlers: {
      mcp: mcpHandler,
      serverCard: serverCardHandler,
      glama: glamaHandler,
      registryAuth: registryAuthHandler,
      mcptryVerify: mcptryVerifyHandler,
    },
    handleRequest,
    mount,
  }
}
