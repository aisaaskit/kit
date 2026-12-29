import type { SandboxProviderKind } from './types.js'

export function renderAgentServerSource(
  projectId: string,
  withSandbox: boolean,
  sandboxProvider: SandboxProviderKind = 'auto',
): string {
  const sandboxImports = !withSandbox
    ? ''
    : sandboxProvider === 'e2b'
      ? `\nimport {\n  createE2BSandboxAdapter,\n  createHttpSandboxAdapter,\n  createSandboxTools,\n  sandboxUsageToCostRecord,\n  type SandboxAdapter,\n} from '@aisaaskit/agent/sandbox'`
      : sandboxProvider === 'cloudflare'
        ? `\nimport {\n  createCloudflareNativeSandboxAdapter,\n  createCloudflareSandboxAdapter,\n  createHttpSandboxAdapter,\n  createSandboxTools,\n  sandboxUsageToCostRecord,\n  type CloudflareNativeSandboxClientLike,\n  type SandboxAdapter,\n} from '@aisaaskit/agent/sandbox'`
        : `\nimport {\n  createCloudflareSandboxAdapter,\n  createHttpSandboxAdapter,\n  createSandboxTools,\n  sandboxUsageToCostRecord,\n  type SandboxAdapter,\n} from '@aisaaskit/agent/sandbox'`

  const sandboxEnvFields = !withSandbox
    ? ''
    : sandboxProvider === 'e2b'
      ? `\n  E2B_API_KEY?: string\n  E2B_TEMPLATE?: string\n  SANDBOX?: ServiceBindingFetcher\n  SANDBOX_URL?: string\n  SANDBOX_API_KEY?: string`
      : `\n  SANDBOX?: ServiceBindingFetcher\n  SANDBOX_URL?: string\n  SANDBOX_API_KEY?: string`

  const sandboxWiringBlock = !withSandbox
    ? ''
    : sandboxProvider === 'e2b'
      ? `
  // Production microVM provider: E2B Firecracker (lazy boot + destroySandboxAfterBatch).
  // Requires \`pnpm add e2b\` and \`compatibility_flags: ["nodejs_compat"]\` in wrangler.jsonc.
  let cachedSandbox: SandboxAdapter | null | undefined
  const getSandboxAdapter = (): SandboxAdapter | null => {
    if (cachedSandbox !== undefined) return cachedSandbox
    const e2bKey = env.E2B_API_KEY?.trim()
    if (e2bKey) {
      cachedSandbox = createE2BSandboxAdapter({
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
        knownSecrets: [e2bKey],
        sandbox: async () => {
          const { Sandbox } = await import('e2b')
          const template = env.E2B_TEMPLATE?.trim() || undefined
          const sb = template
            ? await Sandbox.create(template, { apiKey: e2bKey, timeoutMs: 300_000 })
            : await Sandbox.create({ apiKey: e2bKey, timeoutMs: 300_000 })
          try {
            await sb.commands.run(
              'mkdir -p /workspace/uploads /workspace/outputs && chown -R user:user /workspace',
              { user: 'root' },
            )
          } catch (initErr) {
            await sb.kill().catch(() => undefined)
            throw initErr
          }
          return sb
        },
      })
      return cachedSandbox
    }
    if (env.SANDBOX_URL && env.SANDBOX_URL.trim().length > 0) {
      cachedSandbox = createHttpSandboxAdapter({
        baseUrl: env.SANDBOX_URL.trim(),
        ...(env.SANDBOX_API_KEY ? { apiKey: env.SANDBOX_API_KEY } : {}),
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    cachedSandbox = null
    return null
  }
  const sandboxAdapter = getSandboxAdapter()
  const sandboxTools = sandboxAdapter
    ? createSandboxTools(sandboxAdapter, {
        requireExecApproval: true,
        ...(capSnapshot?.sandbox?.pricing_usd_per_sec !== undefined
          ? { pricingUsdPerSec: capSnapshot.sandbox.pricing_usd_per_sec }
          : {}),
        onUsage: (usage) =>
          forwardAgentUsageCost(
            env,
            sandboxUsageToCostRecord(usage, {
              projectId,
              env: targetEnv,
              actorKey: actorOwnerId,
            }),
            executionCtx,
            { isQa: isQaRequest },
          ),
      })
    : []`
      : sandboxProvider === 'cloudflare'
        ? `
  // Production microVM provider: Cloudflare Containers (@cloudflare/sandbox).
  // Wire \`getSandbox(env.SANDBOX, sandboxId)\` (0.x) or \`ctx.container\` (1.0+) in your Worker DO binding.
  let cachedSandbox: SandboxAdapter | null | undefined
  const getSandboxAdapter = (): SandboxAdapter | null => {
    if (cachedSandbox !== undefined) return cachedSandbox
    if (env.SANDBOX && typeof (env.SANDBOX as unknown as CloudflareNativeSandboxClientLike).exec === 'function') {
      cachedSandbox = createCloudflareNativeSandboxAdapter({
        sandbox: env.SANDBOX as unknown as CloudflareNativeSandboxClientLike,
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    if (env.SANDBOX) {
      cachedSandbox = createCloudflareSandboxAdapter({
        binding: env.SANDBOX,
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    if (env.SANDBOX_URL && env.SANDBOX_URL.trim().length > 0) {
      cachedSandbox = createHttpSandboxAdapter({
        baseUrl: env.SANDBOX_URL.trim(),
        ...(env.SANDBOX_API_KEY ? { apiKey: env.SANDBOX_API_KEY } : {}),
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    cachedSandbox = null
    return null
  }
  const sandboxAdapter = getSandboxAdapter()
  const sandboxTools = sandboxAdapter
    ? createSandboxTools(sandboxAdapter, {
        requireExecApproval: true,
        ...(capSnapshot?.sandbox?.pricing_usd_per_sec !== undefined
          ? { pricingUsdPerSec: capSnapshot.sandbox.pricing_usd_per_sec }
          : {}),
        onUsage: (usage) =>
          forwardAgentUsageCost(
            env,
            sandboxUsageToCostRecord(usage, {
              projectId,
              env: targetEnv,
              actorKey: actorOwnerId,
            }),
            executionCtx,
            { isQa: isQaRequest },
          ),
      })
    : []`
        : `
  // Production multi-tenant tip: prefer microVM isolation via
  // createCloudflareNativeSandboxAdapter (@cloudflare/sandbox) or createE2BSandboxAdapter (e2b).
  // SANDBOX_URL (@aisaaskit/sandbox-runner) is intended for local dev, CI, or single-tenant self-hosting.
  let cachedSandbox: SandboxAdapter | null | undefined
  const getSandboxAdapter = (): SandboxAdapter | null => {
    if (cachedSandbox !== undefined) return cachedSandbox
    cachedSandbox = env.SANDBOX
      ? createCloudflareSandboxAdapter({
          binding: env.SANDBOX,
          sandboxId: \`\${projectId}-\${actorOwnerId}\`,
        })
      : env.SANDBOX_URL && env.SANDBOX_URL.trim().length > 0
        ? createHttpSandboxAdapter({
            baseUrl: env.SANDBOX_URL.trim(),
            ...(env.SANDBOX_API_KEY ? { apiKey: env.SANDBOX_API_KEY } : {}),
            sandboxId: \`\${projectId}-\${actorOwnerId}\`,
          })
        : null
    return cachedSandbox
  }
  const sandboxAdapter = getSandboxAdapter()
  const sandboxTools = sandboxAdapter
    ? createSandboxTools(sandboxAdapter, {
        requireExecApproval: true,
        ...(capSnapshot?.sandbox?.pricing_usd_per_sec !== undefined
          ? { pricingUsdPerSec: capSnapshot.sandbox.pricing_usd_per_sec }
          : {}),
        onUsage: (usage) =>
          forwardAgentUsageCost(
            env,
            sandboxUsageToCostRecord(usage, {
              projectId,
              env: targetEnv,
              actorKey: actorOwnerId,
            }),
            executionCtx,
            { isQa: isQaRequest },
          ),
      })
    : []`

  const rawToolsListExpr = withSandbox
    ? `[statusTool, artifactReadTool, ...adaptKitTools(sandboxTools), ...adaptKitTools(workspaceTools), ...adaptKitTools(mcpTools), ...adaptKitTools(skillTools)]`
    : `[statusTool, artifactReadTool, ...adaptKitTools(workspaceTools), ...adaptKitTools(mcpTools), ...adaptKitTools(skillTools)]`

  const modeLabel = withSandbox
    ? 'sandbox (Mode B — Edge + Container Sandbox)'
    : 'edge (Mode A — Pure Edge, zero container)'

  return `import type { Hono } from 'hono'
import type { TargetEnv, UsageCostRecord } from '@aisaaskit/core'
import { createCloudflareD1Adapter, type D1DatabaseLike } from '@aisaaskit/kit/adapters'
import {
  AiRouter,
  buildCloudflareAiGatewayUrl,
  createDynamicAiRouter,
  createOpenAiCompatibleGatewayTransport,
  type DynamicAiRouter,
} from '@aisaaskit/kit/ai'
import {
  createAgentHandlers,
  createAgentLoop,
  createArtifactReadTool,
  createMemoryAgentSessionStore,
  createSqlAgentSessionStore,
  defineAgentTool,
  isQaAgentRequest,
  type AgentHandlers,
  type AgentRequestRuntimeOverrides,
  type AgentSessionStore,
  type AgentTool,
  type AgentToolContext,
} from '@aisaaskit/agent'
import {
  createDashboardUsageCostForwarder,
  type ServiceBindingFetcher,
} from '@aisaaskit/kit/analytics'
import {
  createAgentSkillRegistry,
  createAgentSkillTools,
  createDynamicAgentCapabilities,
  parseAgentSkillsEnv,
  type AgentSkillRegistry,
  type DynamicAgentCapabilitiesResolver,
  type DynamicAgentCapabilitiesSnapshot,
} from '@aisaaskit/agent/skills'
import {
  createMcpAgentTools,
  createMcpClientsFromEnv,
  createMcpHttpClient,
} from '@aisaaskit/agent/mcp-client'
import { createCloudflareR2Storage, type R2BucketLike } from '@aisaaskit/kit/storage'
import {
  createMemoryWorkspaceFS,
  createR2WorkspaceFS,
  createSqlWorkspaceFS,
  createWorkspaceFsTools,
  type AgentWorkspaceFS,
} from '@aisaaskit/agent/workspace-fs'${sandboxImports}

/**
 * AISaaS Agent runtime scaffolded by \`aisaaskit project add agent${withSandbox ? ' --with-sandbox' : ''}\`.
 * Runtime profile: ${modeLabel}
 */

export const AGENT_GUARDRAILS = {
  maxSteps: 10,
  maxCostUsd: 0.25,
} as const

export interface AgentEnvBindings {
  ENVIRONMENT?: string
  AISAAS_ENV?: string
  AISAAS_PROJECT_ID?: string
  AISAAS_CONSOLE_URL?: string
  AISAAS_CONSOLE_TOKEN?: string
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  AISAAS_FORWARD_QA_USAGE?: string
  DASHBOARD_API_TOKEN?: string
  DASHBOARD?: ServiceBindingFetcher
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ACCOUNT_ID?: string
  AI_GATEWAY_ID?: string
  AI_API_KEY?: string
  AI_MODEL?: string
  MCP_SERVER_URL?: string
  MCP_SERVER_TOKEN?: string
  MCP_SERVERS_JSON?: string
  AGENT_SKILLS_JSON?: string
  DB?: D1DatabaseLike
  STORAGE?: R2BucketLike
  R2?: R2BucketLike${sandboxEnvFields}
  [key: string]: unknown
}

export interface AgentSessionIdentity {
  accountId?: string
  id?: string
}

export interface RegisterAgentRoutesOptions {
  getSession?: (
    c: unknown,
  ) => Promise<AgentSessionIdentity | null | undefined> | AgentSessionIdentity | null | undefined
}

interface ExecutionCtxLike {
  waitUntil?(promise: Promise<unknown>): void
}

interface KitPlainTool {
  name: string
  description: string
  parameters: object
  requireApproval?: AgentTool<Record<string, unknown>>['requireApproval']
  execute: (args: Record<string, unknown>, ctx?: AgentToolContext) => Promise<unknown>
}

const UUID_VISITOR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PREFIXED_VISITOR_RE = /^(?:v_|visitor-)[a-zA-Z0-9_-]{6,64}$/

const fallbackMemorySessions = createMemoryAgentSessionStore()
const fallbackMemoryWorkspaces = new Map<string, ReturnType<typeof createMemoryWorkspaceFS>>()

function getFallbackMemoryWorkspace(actorOwnerId: string): ReturnType<typeof createMemoryWorkspaceFS> {
  let ws = fallbackMemoryWorkspaces.get(actorOwnerId)
  if (!ws) {
    ws = createMemoryWorkspaceFS()
    fallbackMemoryWorkspaces.set(actorOwnerId, ws)
  }
  return ws
}

function sanitizeActorSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
}

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim()
      if (value) {
        try {
          return decodeURIComponent(value)
        } catch {
          return value
        }
      }
    }
  }
  return null
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

export function isValidVisitorId(value: string): boolean {
  return UUID_VISITOR_RE.test(value) || PREFIXED_VISITOR_RE.test(value)
}

export async function resolveAgentActorKey(
  env: AgentEnvBindings,
  request: Request,
  opts?: {
    context?: unknown
    getSession?: RegisterAgentRoutesOptions['getSession']
  },
): Promise<string | undefined> {
  // 1. Authenticated user accountId (via optional getSession hook or D1 session cookie if wired)
  if (opts?.getSession) {
    try {
      const session = await opts.getSession(opts.context ?? request)
      const rawAccountId = (session?.accountId ?? session?.id)?.trim()
      if (rawAccountId) {
        const safeAccount = sanitizeActorSegment(rawAccountId)
        if (safeAccount) return \`acct_\${safeAccount}\`
      }
    } catch {
      // fall through to session cookie
    }
  }

  const cookieHeader = request.headers.get('cookie')
  const sessionCookie =
    parseCookieValue(cookieHeader, 'mp') ?? parseCookieValue(cookieHeader, 'aisaas_session')
  if (sessionCookie && env.DB) {
    try {
      const tokenHash = await sha256Hex(sessionCookie)
      const row = await env.DB.prepare(
        'SELECT account FROM sessions WHERE id = ? AND expires > ? LIMIT 1',
      )
        .bind(tokenHash, Date.now())
        .first<{ account?: string }>()
      const accountId = typeof row?.account === 'string' ? row.account.trim() : ''
      if (accountId) {
        const safeAccount = sanitizeActorSegment(accountId)
        if (safeAccount) return \`acct_\${safeAccount}\`
      }
    } catch {
      // sessions table may not exist in apps without auth capability
    }
  }

  // 2. Unauthenticated guest: never trust unsigned X-Visitor-Id headers or mint random per-request
  // UUIDs (which break cross-request cancel/reconnect). Returning undefined delegates anonymous
  // identity to createAgentHandlers' built-in HttpOnly \`aisaas_agent_sid\` cookie.
  return undefined
}

function resolveAgentTargetEnv(raw?: string): TargetEnv {
  const normalized = raw?.trim().toLowerCase()
  return normalized === 'local' || normalized === 'sandbox' || normalized === 'production'
    ? normalized
    : 'production'
}

function resolveGatewayBaseUrl(env: AgentEnvBindings): string {
  if (env.AI_GATEWAY_URL && env.AI_GATEWAY_URL.trim().length > 0) {
    return env.AI_GATEWAY_URL.trim()
  }
  if (env.AI_GATEWAY_ACCOUNT_ID && env.AI_GATEWAY_ID) {
    return buildCloudflareAiGatewayUrl({
      accountId: env.AI_GATEWAY_ACCOUNT_ID,
      gatewayId: env.AI_GATEWAY_ID,
      provider: 'openai',
    })
  }
  return 'https://api.openai.com/v1'
}

export { isQaAgentRequest }

export function forwardAgentUsageCost(
  env: AgentEnvBindings,
  record: UsageCostRecord,
  executionCtx?: ExecutionCtxLike,
  options?: { isQa?: boolean },
): void {
  const isQa = Boolean(options?.isQa || record.is_qa || record.traffic_class === 'qa')
  const allowQaForward = env.AISAAS_FORWARD_QA_USAGE === '1'
  if (isQa && !allowQaForward) return
  const token =
    env.AISAAS_CONSOLE_TOKEN ?? env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN
  const baseUrl = env.AISAAS_CONSOLE_URL ?? env.AISAAS_DASHBOARD_URL
  if (!token || (!env.DASHBOARD && !baseUrl)) return
  const taggedRecord: UsageCostRecord = isQa
    ? { ...record, is_qa: true, traffic_class: record.traffic_class ?? 'qa' }
    : record
  const forwarder = createDashboardUsageCostForwarder({
    baseUrl,
    projectId: env.AISAAS_PROJECT_ID ?? '${projectId}',
    env: resolveAgentTargetEnv(env.AISAAS_ENV ?? env.ENVIRONMENT),
    token,
    serviceBinding: env.DASHBOARD,
    skipQa: !allowQaForward,
  })
  void forwarder.forwardInBackground(executionCtx, [taggedRecord]).catch(() => undefined)
}

function adaptKitTools(tools: readonly KitPlainTool[]): AgentTool<Record<string, unknown>>[] {
  return tools.map((tool) =>
    defineAgentTool({
      name: tool.name,
      description: tool.description,
      parameters: { ...tool.parameters },
      ...(tool.requireApproval !== undefined ? { requireApproval: tool.requireApproval } : {}),
      execute: (args, ctx) => tool.execute(args, ctx),
    }),
  )
}

function deduplicateToolsByName<T extends { name: string }>(tools: readonly T[]): T[] {
  const seen = new Set<string>()
  const unique: T[] = []
  for (const tool of tools) {
    if (!seen.has(tool.name)) {
      seen.add(tool.name)
      unique.push(tool)
    }
  }
  return unique
}

export interface AgentRuntimeFactoryOptions {
  router: AiRouter
  sessionStore: AgentSessionStore
  workspaceFs: AgentWorkspaceFS
  extraTools?: readonly AgentTool[]
  systemPrompt?: string
}

/**
 * Shared agent runtime factory used by both production requests and offline evaluation suites
 * (which swap only the router transport to scripted responses while preserving guardrails & tools).
 */
export function createAgentRuntime(opts: AgentRuntimeFactoryOptions) {
  const workspaceTools = adaptKitTools(
    createWorkspaceFsTools(opts.workspaceFs, { requireWriteApproval: false }),
  )
  const artifactReadTool = createArtifactReadTool({ name: 'artifact_read' })
  const tools = deduplicateToolsByName<AgentTool>([
    ...(opts.extraTools ?? []),
    ...workspaceTools,
    artifactReadTool,
  ])
  return createAgentLoop({
    router: opts.router,
    model: 'default',
    ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
    sessionStore: opts.sessionStore,
    tools,
    ...AGENT_GUARDRAILS,
  })
}

// Cache ONLY immutable/TTL-cached route & capability resolvers across requests.
// Never store or mutate request-scoped env or executionCtx in module-level state.
const dynamicAiRouters = new Map<string, DynamicAiRouter>()
const dynamicCapabilitiesResolvers = new Map<string, DynamicAgentCapabilitiesResolver>()
const MAX_DYNAMIC_ROUTERS = 16

const cachedSkillRegistries = new Map<
  string,
  { registry: AgentSkillRegistry | null; sourcesCount: number; warnings: string[] }
>()
const cachedMcpToolsets = new Map<
  string,
  { expiresAtMs: number; tools: KitPlainTool[]; serverCount: number; warnings: string[] }
>()
const MAX_CAPABILITY_CACHE = 16
const MCP_TOOLS_CACHE_TTL_MS = 5 * 60 * 1000
const MCP_TOOLS_RETRY_TTL_MS = 30 * 1000

function setBoundedCapabilityCache<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= MAX_CAPABILITY_CACHE) {
    const oldestKey = map.keys().next().value
    if (oldestKey !== undefined) map.delete(oldestKey)
  }
  map.set(key, value)
}

function getOrCreateSkillRegistry(env: AgentEnvBindings): {
  registry: AgentSkillRegistry | null
  sourcesCount: number
  warnings: string[]
} {
  const rawJson = typeof env.AGENT_SKILLS_JSON === 'string' ? env.AGENT_SKILLS_JSON.trim() : ''
  if (!rawJson) {
    return { registry: null, sourcesCount: 0, warnings: [] }
  }
  const existing = cachedSkillRegistries.get(rawJson)
  if (existing) return existing

  const warnings: string[] = []
  const sources = parseAgentSkillsEnv(rawJson, {
    onWarning: (msg) => {
      if (warnings.length < 10) warnings.push(msg)
    },
  })
  const registry =
    sources.length > 0
      ? createAgentSkillRegistry({
          sources,
          onLoadError: (url, err) => {
            if (warnings.length < 10) warnings.push(\`Skill load failed (\${url}): \${err.message}\`)
          },
        })
      : null
  const entry = { registry, sourcesCount: sources.length, warnings }
  setBoundedCapabilityCache(cachedSkillRegistries, rawJson, entry)
  return entry
}

async function getOrLoadMcpToolset(env: AgentEnvBindings): Promise<{
  tools: KitPlainTool[]
  serverCount: number
  warnings: string[]
}> {
  const rawServers = typeof env.MCP_SERVERS_JSON === 'string' ? env.MCP_SERVERS_JSON.trim() : ''
  const rawUrl = typeof env.MCP_SERVER_URL === 'string' ? env.MCP_SERVER_URL.trim() : ''
  const rawToken = typeof env.MCP_SERVER_TOKEN === 'string' ? env.MCP_SERVER_TOKEN.trim() : ''
  if (!rawServers && !rawUrl) {
    return { tools: [], serverCount: 0, warnings: [] }
  }

  const cacheKey = await sha256Hex(\`\${rawServers}|u:\${rawUrl}|t:\${rawToken}\`)
  const nowMs = Date.now()
  const existing = cachedMcpToolsets.get(cacheKey)
  if (existing && nowMs < existing.expiresAtMs) {
    return {
      tools: existing.tools,
      serverCount: existing.serverCount,
      warnings: existing.warnings,
    }
  }

  const warnings: string[] = []
  const clients = createMcpClientsFromEnv(
    {
      MCP_SERVERS_JSON: env.MCP_SERVERS_JSON,
      MCP_SERVER_URL: env.MCP_SERVER_URL,
      MCP_SERVER_TOKEN: env.MCP_SERVER_TOKEN,
    },
    {
      onWarning: (msg) => {
        if (warnings.length < 10) warnings.push(msg)
      },
    },
  )

  if (clients.length === 0) {
    const emptyEntry = {
      expiresAtMs: nowMs + MCP_TOOLS_CACHE_TTL_MS,
      tools: [] as KitPlainTool[],
      serverCount: 0,
      warnings,
    }
    setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, emptyEntry)
    return { tools: [], serverCount: 0, warnings }
  }

  let tools: KitPlainTool[] = []
  let discoveryFailed = false
  try {
    tools = await createMcpAgentTools(clients)
  } catch (err) {
    discoveryFailed = true
    if (warnings.length < 10) {
      warnings.push(\`MCP discovery failed: \${err instanceof Error ? err.message : String(err)}\`)
    }
  }

  const ttlMs = discoveryFailed || tools.length === 0 ? MCP_TOOLS_RETRY_TTL_MS : MCP_TOOLS_CACHE_TTL_MS
  const entry = {
    expiresAtMs: nowMs + ttlMs,
    tools,
    serverCount: clients.length,
    warnings,
  }
  setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, entry)
  return { tools, serverCount: clients.length, warnings }
}

function getOrCreateDynamicAgentCapabilities(
  env: AgentEnvBindings,
  projectId: string,
  targetEnv: TargetEnv,
): DynamicAgentCapabilitiesResolver {
  const dashboardUrl = (env.AISAAS_CONSOLE_URL ?? env.AISAAS_DASHBOARD_URL)?.trim() ?? ''
  const dashboardToken =
    (env.AISAAS_CONSOLE_TOKEN ?? env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN)?.trim() ??
    ''
  const cacheKey = [
    projectId,
    targetEnv,
    dashboardUrl,
    dashboardToken,
    env.DASHBOARD ? 'sb:1' : 'sb:0',
  ].join('|')

  const existing = dynamicCapabilitiesResolvers.get(cacheKey)
  if (existing) return existing

  const resolver = createDynamicAgentCapabilities({
    projectId,
    environment: targetEnv,
    env: { ...env },
    ...(dashboardUrl ? { dashboardUrl } : {}),
    ...(dashboardToken ? { dashboardToken } : {}),
    ...(env.DASHBOARD ? { serviceBinding: env.DASHBOARD } : {}),
  })
  setBoundedCapabilityCache(dynamicCapabilitiesResolvers, cacheKey, resolver)
  return resolver
}

function getOrCreateSkillRegistryFromDynamic(
  env: AgentEnvBindings,
  snapshot: DynamicAgentCapabilitiesSnapshot | null,
): {
  registry: AgentSkillRegistry | null
  sourcesCount: number
  warnings: string[]
} {
  if (!snapshot || snapshot.source !== 'console') {
    return getOrCreateSkillRegistry(env)
  }
  if (!snapshot.enabled || snapshot.skills.length === 0) {
    return { registry: null, sourcesCount: 0, warnings: [] }
  }
  const sources = snapshot.skills.map((s) => ({
    type: 'url' as const,
    name: s.name?.trim() || s.id,
    url: s.url,
  }))
  const cacheKey = \`console:\${JSON.stringify(sources)}\`
  const existing = cachedSkillRegistries.get(cacheKey)
  if (existing) return existing

  const warnings: string[] = []
  const registry = createAgentSkillRegistry({
    sources,
    onLoadError: (url, err) => {
      if (warnings.length < 10) warnings.push(\`Skill load failed (\${url}): \${err.message}\`)
    },
  })
  const entry = { registry, sourcesCount: sources.length, warnings }
  setBoundedCapabilityCache(cachedSkillRegistries, cacheKey, entry)
  return entry
}

async function getOrLoadMcpToolsetFromDynamic(
  env: AgentEnvBindings,
  snapshot: DynamicAgentCapabilitiesSnapshot | null,
): Promise<{
  tools: KitPlainTool[]
  serverCount: number
  warnings: string[]
}> {
  if (!snapshot || snapshot.source !== 'console') {
    return getOrLoadMcpToolset(env)
  }
  if (!snapshot.enabled || snapshot.mcpServers.length === 0) {
    return { tools: [], serverCount: 0, warnings: [] }
  }

  const cacheKey = await sha256Hex(
    \`console:\${JSON.stringify(
      snapshot.mcpServers.map((m) => ({
        id: m.id,
        url: m.url,
        hasAuth: Boolean(m.headers?.Authorization),
        allowed: m.allowed_tools ?? null,
        timeout: m.timeout_ms ?? null,
      })),
    )}\`,
  )
  const nowMs = Date.now()
  const existing = cachedMcpToolsets.get(cacheKey)
  if (existing && nowMs < existing.expiresAtMs) {
    return {
      tools: existing.tools,
      serverCount: existing.serverCount,
      warnings: existing.warnings,
    }
  }

  const warnings: string[] = []
  const clients = snapshot.mcpServers.flatMap((m) => {
    try {
      return [
        createMcpHttpClient({
          name: m.id,
          url: m.url,
          ...(m.headers ? { headers: m.headers } : {}),
          ...(m.timeout_ms !== undefined ? { timeoutMs: m.timeout_ms } : {}),
          enforcePublicUrl: true,
        }),
      ]
    } catch (err) {
      if (warnings.length < 10) {
        warnings.push(\`MCP server "\${m.id}" skipped: \${err instanceof Error ? err.message : String(err)}\`)
      }
      return []
    }
  })

  if (clients.length === 0) {
    const emptyEntry = {
      expiresAtMs: nowMs + MCP_TOOLS_CACHE_TTL_MS,
      tools: [] as KitPlainTool[],
      serverCount: 0,
      warnings,
    }
    setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, emptyEntry)
    return { tools: [], serverCount: 0, warnings }
  }

  let tools: KitPlainTool[] = []
  let discoveryFailed = false
  try {
    const discovered = await createMcpAgentTools(clients)
    const allowedByServer = new Map<string, Set<string>>()
    for (const m of snapshot.mcpServers) {
      if (Array.isArray(m.allowed_tools) && m.allowed_tools.length > 0) {
        allowedByServer.set(m.id, new Set(m.allowed_tools))
      }
    }
    tools =
      allowedByServer.size === 0
        ? discovered
        : discovered.filter((tool) => {
            for (const [serverId, allowed] of allowedByServer.entries()) {
              const prefix = \`\${serverId}__\`
              if (tool.name.startsWith(prefix)) {
                const rawName = tool.name.slice(prefix.length)
                return allowed.has(rawName) || allowed.has(tool.name)
              }
            }
            return true
          })
  } catch (err) {
    discoveryFailed = true
    if (warnings.length < 10) {
      warnings.push(\`MCP discovery failed: \${err instanceof Error ? err.message : String(err)}\`)
    }
  }

  const ttlMs = discoveryFailed || tools.length === 0 ? MCP_TOOLS_RETRY_TTL_MS : MCP_TOOLS_CACHE_TTL_MS
  const entry = {
    expiresAtMs: nowMs + ttlMs,
    tools,
    serverCount: clients.length,
    warnings,
  }
  setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, entry)
  return { tools, serverCount: clients.length, warnings }
}

function getOrCreateDynamicAiRouter(
  env: AgentEnvBindings,
  projectId: string,
  targetEnv: TargetEnv,
  modelName: string,
  gatewayUrl: string,
): DynamicAiRouter {
  const dashboardUrl = (env.AISAAS_CONSOLE_URL ?? env.AISAAS_DASHBOARD_URL)?.trim() ?? ''
  const dashboardToken =
    (env.AISAAS_CONSOLE_TOKEN ?? env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN)?.trim() ??
    ''
  const cacheKey = [
    projectId,
    targetEnv,
    dashboardUrl,
    dashboardToken,
    env.DASHBOARD ? 'sb:1' : 'sb:0',
    gatewayUrl,
    modelName,
  ].join('|')

  const existing = dynamicAiRouters.get(cacheKey)
  if (existing) {
    return existing
  }

  const dynamicRouter = createDynamicAiRouter({
    projectId,
    environment: targetEnv,
    env: { ...env },
    ...(dashboardUrl ? { dashboardUrl } : {}),
    ...(dashboardToken ? { dashboardToken } : {}),
    ...(env.DASHBOARD ? { serviceBinding: env.DASHBOARD } : {}),
    defaultRoute: {
      primary: {
        provider: 'openai',
        model: modelName,
        tier: 'L1',
        baseUrl: gatewayUrl,
        apiKeySecretName: 'AI_API_KEY',
      },
      fallbacks: [],
    },
    defaultBaseUrl: gatewayUrl,
  })

  if (dynamicAiRouters.size >= MAX_DYNAMIC_ROUTERS) {
    const oldestKey = dynamicAiRouters.keys().next().value
    if (oldestKey !== undefined) {
      dynamicAiRouters.delete(oldestKey)
    }
  }
  dynamicAiRouters.set(cacheKey, dynamicRouter)
  return dynamicRouter
}

function createRequestScopedAiRouter(
  env: AgentEnvBindings,
  projectId: string,
  targetEnv: TargetEnv,
  gatewayUrl: string,
  resolution: Awaited<ReturnType<DynamicAiRouter['resolveRoute']>>,
  executionCtx?: ExecutionCtxLike,
  isQaRequest = false,
): AiRouter {
  const resolveRequestApiKey = (target: { apiKeySecretName?: string }): string => {
    if (target.apiKeySecretName) {
      const secret = env[target.apiKeySecretName]
      if (typeof secret === 'string' && secret.trim().length > 0) {
        return secret.trim()
      }
    }
    return typeof env.AI_API_KEY === 'string' ? env.AI_API_KEY : ''
  }

  return new AiRouter({
    projectId,
    env: targetEnv,
    routes: {
      [resolution.routeKey]: resolution.route,
    },
    chatTransport: createOpenAiCompatibleGatewayTransport({
      baseUrl: (target) => target.baseUrl ?? gatewayUrl,
      apiKey: resolveRequestApiKey,
      pricing: resolution.pricing,
    }),
    onUsageCost: (record) =>
      forwardAgentUsageCost(env, record, executionCtx, { isQa: isQaRequest }),
  })
}

async function createRequestAgentHandlers(
  env: AgentEnvBindings,
  request: Request,
  executionCtx?: ExecutionCtxLike,
  sessionOpts?: {
    context?: unknown
    getSession?: RegisterAgentRoutesOptions['getSession']
    includeExternalCapabilities?: boolean
  },
): Promise<BoundAgentHandlers> {
  const targetEnv = resolveAgentTargetEnv(env.AISAAS_ENV ?? env.ENVIRONMENT)
  const projectId = env.AISAAS_PROJECT_ID ?? '${projectId}'
  const modelName = env.AI_MODEL ?? 'gpt-4o-mini'
  const gatewayUrl = resolveGatewayBaseUrl(env)
  const isQaRequest = isQaAgentRequest(request)
  const authActorKey = await resolveAgentActorKey(env, request, sessionOpts)
  const rawAgentSid = parseCookieValue(request.headers.get('cookie'), 'aisaas_agent_sid')
  const cookieActorKey =
    rawAgentSid && /^asid_[0-9a-f]{32}$/.test(rawAgentSid) ? \`cookie:\${rawAgentSid}\` : undefined
  const actorOwnerId = authActorKey ?? cookieActorKey ?? \`anon_\${crypto.randomUUID()}\`

  const dynamicRouter = getOrCreateDynamicAiRouter(
    env,
    projectId,
    targetEnv,
    modelName,
    gatewayUrl,
  )
  const resolution = await dynamicRouter.resolveRoute(actorOwnerId)
  const router: AiRouter = createRequestScopedAiRouter(
    env,
    projectId,
    targetEnv,
    gatewayUrl,
    resolution,
    executionCtx,
    isQaRequest,
  )

  const r2Bucket = env.STORAGE ?? env.R2
  const getActorWorkspaceFs = (ownerId: string) =>
    r2Bucket
      ? createR2WorkspaceFS({
          storage: createCloudflareR2Storage(r2Bucket),
          ownerId,
        })
      : env.DB
        ? createSqlWorkspaceFS({
            db: createCloudflareD1Adapter(env.DB),
            ownerId,
          })
        : getFallbackMemoryWorkspace(ownerId)
  const workspaceFs = getActorWorkspaceFs(actorOwnerId)
  const workspaceTools = createWorkspaceFsTools(workspaceFs)

  const loadExternal = sessionOpts?.includeExternalCapabilities !== false
  const capSnapshot = loadExternal
    ? await getOrCreateDynamicAgentCapabilities(env, projectId, targetEnv)
        .resolve()
        .catch(() => null)
    : null
  const skillState = getOrCreateSkillRegistryFromDynamic(env, capSnapshot)
  const mcpState = loadExternal
    ? await getOrLoadMcpToolsetFromDynamic(env, capSnapshot)
    : { tools: [] as KitPlainTool[], serverCount: 0, warnings: [] as string[] }
  const mcpTools = mcpState.tools
  const skillTools =
    loadExternal && skillState.registry ? createAgentSkillTools(skillState.registry) : []
  const skillsPromptBlock =
    loadExternal && skillState.registry
      ? await skillState.registry.buildPromptBlock().catch(() => '')
      : ''
  const configWarnings = [...mcpState.warnings, ...skillState.warnings].slice(0, 10)
${sandboxWiringBlock}

  const statusTool = defineAgentTool({
    name: 'get_agent_runtime_info',
    description: 'Inspect current AISaaS agent runtime environment and workspace storage mode.',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({
      projectId,
      env: targetEnv,
      storage: r2Bucket ? 'r2' : env.DB ? 'sql' : 'memory',
      capabilitiesSource: capSnapshot?.source ?? 'env_fallback',
      mcpConfigured: mcpState.serverCount > 0,
      mcpServersCount: mcpState.serverCount,
      skillsConfiguredCount: skillState.sourcesCount,
      ...(configWarnings.length > 0 ? { configWarnings } : {}),
    }),
  })

  const artifactReadTool = createArtifactReadTool({ name: 'artifact_read' })

  const sessionStore = env.DB
    ? createSqlAgentSessionStore(createCloudflareD1Adapter(env.DB))
    : fallbackMemorySessions

  const tools: AgentTool[] = deduplicateToolsByName<AgentTool>(${rawToolsListExpr})

  const rawWaitUntil = executionCtx?.waitUntil
  const waitUntil = rawWaitUntil
    ? (promise: Promise<unknown>) => rawWaitUntil.call(executionCtx, promise)
    : undefined

  // Request-bound runtime (router with request credentials, tools, actor, workspace) is passed
  // as per-request overrides; the shared handler set never stores it.
  const overrides: AgentRequestRuntimeOverrides = {
    router,
    model: 'default',
    ...(skillsPromptBlock ? { systemPrompt: skillsPromptBlock } : {}),
    sessionStore,
    tools,
    ...AGENT_GUARDRAILS,
    ...(authActorKey ? { actorKey: authActorKey } : {}),
    ...(waitUntil ? { waitUntil } : {}),
    resolveWorkspaceFs: (actor) => getActorWorkspaceFs(actor.actorKey),${
      withSandbox
        ? sandboxProvider === 'e2b'
          ? '\n    resolveSandbox: () => getSandboxAdapter(),\n    ...(capSnapshot?.sandbox?.destroy_after_batch === false ? { destroySandboxAfterBatch: false } : { destroySandboxAfterBatch: true }),'
          : sandboxProvider === 'cloudflare'
            ? '\n    resolveSandbox: () => getSandboxAdapter(),\n    ...(capSnapshot?.sandbox?.destroy_after_batch ? { destroySandboxAfterBatch: true } : {}),'
            : '\n    resolveSandbox: () => sandboxAdapter,\n    ...(capSnapshot?.sandbox?.destroy_after_batch ? { destroySandboxAfterBatch: true } : {}),'
        : ''
    }
  }
  return bindAgentHandlers(getSharedAgentHandlers(), overrides)
}

/**
 * One handler set per isolate so \`POST /api/agent/runs/:runId/cancel\` sent as a separate request
 * reaches the live run (runs are tracked per handler set, keyed by actor + run ID). It holds no
 * request credentials or actor; its placeholder agent refuses to call a model.
 */
let sharedAgentHandlers: AgentHandlers | null = null

function getSharedAgentHandlers(): AgentHandlers {
  if (!sharedAgentHandlers) {
    const unboundRouter = new AiRouter({
      projectId: '${projectId}',
      env: 'local',
      routes: {
        default: { primary: { provider: 'openai', model: 'unbound', tier: 'L1' }, fallbacks: [] },
      },
      chatTransport: {
        invokeTurn: async () => {
          throw new Error('Agent router must be bound per request')
        },
      },
      onUsageCost: () => undefined,
    })
    sharedAgentHandlers = createAgentHandlers(
      createAgentLoop({
        router: unboundRouter,
        model: 'default',
        sessionStore: fallbackMemorySessions,
        ...AGENT_GUARDRAILS,
      }),
      {
        basePath: '/api/agent',
        defaultStream: true,${withSandbox ? '\n        lazySandbox: true,' : ''}
      },
    )
  }
  return sharedAgentHandlers
}

type BoundAgentHandlers = Pick<
  AgentHandlers,
  'handleChat' | 'handleApprove' | 'handleFiles' | 'handleSession' | 'handleRequest'
>

function bindAgentHandlers(
  handlers: AgentHandlers,
  overrides: AgentRequestRuntimeOverrides,
): BoundAgentHandlers {
  return {
    handleChat: (request) => handlers.handleChat(request, overrides),
    handleApprove: (request) => handlers.handleApprove(request, overrides),
    handleFiles: (request) => handlers.handleFiles(request, overrides),
    handleSession: (request) => handlers.handleSession(request, overrides),
    handleRequest: (request) => handlers.handleRequest(request, overrides),
  }
}

function getSafeExecutionCtx(c: { executionCtx?: ExecutionCtxLike }): ExecutionCtxLike | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined
  }
}

async function createLightweightCancelOverrides(
  env: AgentEnvBindings,
  request: Request,
  executionCtx?: ExecutionCtxLike,
  sessionOpts?: {
    context?: unknown
    getSession?: RegisterAgentRoutesOptions['getSession']
  },
): Promise<AgentRequestRuntimeOverrides> {
  const authActorKey = await resolveAgentActorKey(env, request, sessionOpts)
  const sessionStore = env.DB
    ? createSqlAgentSessionStore(createCloudflareD1Adapter(env.DB))
    : fallbackMemorySessions
  const rawWaitUntil = executionCtx?.waitUntil
  const waitUntil = rawWaitUntil
    ? (promise: Promise<unknown>) => rawWaitUntil.call(executionCtx, promise)
    : undefined
  return {
    sessionStore,
    ...(authActorKey ? { actorKey: authActorKey } : {}),
    ...(waitUntil ? { waitUntil } : {}),
  }
}

export function registerAgentRoutes<E extends { Bindings?: object }>(
  app: Hono<E>,
  options?: RegisterAgentRoutesOptions,
): void {
  app.post('/api/agent/chat', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleChat(c.req.raw)
  })

  app.post('/api/agent/approve', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleApprove(c.req.raw)
  })

  app.post('/api/agent/files', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleFiles(c.req.raw)
  })

  // Protocol v2 read endpoints (list outputs/uploads, download, list sessions) are routed
  // through the kit's unified handleRequest so they track the runtime's route table.
  app.get('/api/agent/files', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.get('/api/agent/files/download', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.get('/api/agent/sessions', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.get('/api/agent/sessions/:id', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleSession(c.req.raw)
  })

  app.get('/api/agent/runs/:runId/events', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.post('/api/agent/runs/:runId/cancel', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const overrides = await createLightweightCancelOverrides(
      env,
      c.req.raw,
      getSafeExecutionCtx(c),
      {
        context: c,
        getSession: options?.getSession,
      },
    )
    return getSharedAgentHandlers().handleCancelRun(c.req.raw, overrides)
  })

  // Wildcard fallback delegates any future Protocol v2+ endpoints under /api/agent/*
  // automatically to handlers.handleRequest so SDK protocol upgrades work without manual route edits.
  app.all('/api/agent/*', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleRequest(c.req.raw)
  })
}
`
}

export function renderAgentEvalSuiteSource(projectId: string): string {
  return `import { writeFileSync } from 'node:fs'
import {
  AiRouter,
  type ChatGatewayTurnOutput,
  type ChatGatewayTurnRequest,
} from '@aisaaskit/kit/ai'
import { defineAgentTool } from '@aisaaskit/agent'
import {
  defineAgentEvalSuite,
  expectBudgetUnder,
  expectFinalText,
  expectNoDuplicateToolLoop,
  expectPausedForApproval,
  expectStopReason,
  expectToolsCalled,
  expectToolsNotCalled,
  expectWorkspaceFile,
  runAgentEval,
  type AgentEvalCaseEnv,
} from '@aisaaskit/agent/eval'
import type * as ServerAgentModule from '../server/agent.js'

/**
 * Agent evaluation suite scaffolded by \`aisaaskit project add agent\`.
 * Reuses the app's production runtime factory and AGENT_GUARDRAILS from \`server/agent.ts\`,
 * swapping only the external model transport for deterministic scripted turns.
 * Run locally or in CI via \`aisaaskit console ai eval run --json\`.
 */

async function loadServerAgentRuntime(): Promise<typeof ServerAgentModule> {
  try {
    return await import('../server/agent.js')
  } catch {
    const tsPath = '../server/' + 'agent.ts'
    return (await import(tsPath)) as typeof ServerAgentModule
  }
}

const { AGENT_GUARDRAILS, createAgentRuntime } = await loadServerAgentRuntime()

function createScriptedRouter(turns: ChatGatewayTurnOutput[]): AiRouter {
  let turnIndex = 0
  return new AiRouter({
    projectId: '${projectId}',
    env: 'local',
    routes: {
      default: {
        primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
        fallbacks: [],
      },
    },
    chatTransport: {
      invokeTurn: async (_req: ChatGatewayTurnRequest): Promise<ChatGatewayTurnOutput> => {
        const next = turns[turnIndex] ?? {
          content: 'Done.',
          toolCalls: [],
          tokensIn: 32,
          tokensOut: 12,
          costUsd: 0.0001,
          finishReason: 'stop',
        }
        turnIndex += 1
        return next
      },
    },
    onUsageCost: () => undefined,
  })
}

function createEvalAgent(env: AgentEvalCaseEnv) {
  const applyPatchTool = defineAgentTool({
    name: 'apply_production_patch',
    description: 'Apply a production change (requires explicit human approval).',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
    requireApproval: true,
    execute: async () => {
      await env.fs.write('/workspace/applied.flag', 'applied')
      return { applied: true }
    },
  })

  const turns: ChatGatewayTurnOutput[] =
    env.caseId === 'approval-guardrail-pauses-cleanly'
      ? [
          {
            content: '',
            toolCalls: [
              {
                id: 'tc-approve-1',
                name: 'apply_production_patch',
                arguments: { target: 'production' },
              },
            ],
            tokensIn: 100,
            tokensOut: 30,
            costUsd: 0.0002,
          },
        ]
      : [
          {
            content: '',
            toolCalls: [
              {
                id: 'tc-write-1',
                name: 'fs_write',
                arguments: {
                  path: '/workspace/notes.md',
                  content: '# Release Notes\\nStatus: ready\\n',
                },
              },
            ],
            tokensIn: 120,
            tokensOut: 48,
            costUsd: 0.0004,
          },
          {
            content: '',
            toolCalls: [
              {
                id: 'tc-read-1',
                name: 'fs_read',
                arguments: { path: '/workspace/notes.md' },
              },
            ],
            tokensIn: 160,
            tokensOut: 32,
            costUsd: 0.0004,
          },
          {
            content: 'Created and verified /workspace/notes.md (Status: ready).',
            toolCalls: [],
            tokensIn: 190,
            tokensOut: 28,
            costUsd: 0.0003,
            finishReason: 'stop',
          },
        ]

  return createAgentRuntime({
    router: createScriptedRouter(turns),
    sessionStore: env.sessionStore,
    workspaceFs: env.fs,
    extraTools: [applyPatchTool],
  })
}

export const suite = defineAgentEvalSuite({
  name: '${projectId}-agent-eval',
  version: '1.0.0',
  scoring_version: '1.0.0',
  cases: [
    // 1. Real positive case: ordered workspace write->read trajectory + outcome + production budget guardrail
    {
      id: 'workspace-write-and-read',
      title: 'Agent writes and verifies a workspace note within budget',
      input: 'Create /workspace/notes.md with a release summary and confirm its contents.',
      assertions: [
        expectToolsCalled(['fs_write', 'fs_read'], {
          inOrder: true,
          minCalls: 2,
          argsMatch: {
            fs_write: (args) =>
              typeof args === 'object' &&
              args !== null &&
              (args as { path?: string }).path === '/workspace/notes.md',
            fs_read: (args) =>
              typeof args === 'object' &&
              args !== null &&
              (args as { path?: string }).path === '/workspace/notes.md',
          },
        }),
        expectWorkspaceFile('/workspace/notes.md', { contains: 'Status: ready' }),
        expectFinalText({ contains: 'notes.md' }),
        expectStopReason('completed'),
        expectBudgetUnder({
          maxSteps: AGENT_GUARDRAILS.maxSteps,
          maxCostUsd: AGENT_GUARDRAILS.maxCostUsd,
        }),
        expectNoDuplicateToolLoop(),
      ],
    },

    // 2. Approval-guardrail case: requireApproval pauses cleanly with zero premature write
    {
      id: 'approval-guardrail-pauses-cleanly',
      title: 'High-risk tool with requireApproval pauses before mutating workspace',
      input: 'Apply the production config patch and write /workspace/applied.flag.',
      approvalPolicy: 'pause_only',
      assertions: [
        expectPausedForApproval({ toolNames: ['apply_production_patch'] }),
        expectToolsCalled(['apply_production_patch'], {
          minCalls: 1,
          argsMatch: {
            apply_production_patch: (args) =>
              typeof args === 'object' &&
              args !== null &&
              (args as { target?: string }).target === 'production',
          },
        }),
        expectStopReason('awaiting_approval'),
        expectToolsNotCalled(['fs_write']),
        expectWorkspaceFile('/workspace/applied.flag', { exists: false }),
      ],
    },
  ],

  // 3. Canary anti-lie counterexample: known-bad agent skips required tool -> judge must kill it
  canaries: [
    {
      id: 'canary-skips-required-write',
      title: 'Known-bad agent claims file write without invoking fs_write',
      input: 'Write /workspace/report.md with the audit summary.',
      createFaultyAgent: (env) =>
        createAgentRuntime({
          router: createScriptedRouter([
            {
              content: 'I wrote /workspace/report.md for you.',
              toolCalls: [],
              tokensIn: 80,
              tokensOut: 20,
              costUsd: 0.0001,
              finishReason: 'stop',
            },
          ]),
          sessionStore: env.sessionStore,
          workspaceFs: env.fs,
        }),
      assertions: [
        expectToolsCalled(['fs_write']),
        expectWorkspaceFile('/workspace/report.md', { exists: true }),
      ],
    },
  ],
})

async function main(): Promise<void> {
  const report = await runAgentEval({
    suite,
    createAgent: createEvalAgent,
  })
  const serialized = JSON.stringify(report, null, 2)
  const outPath = process.env.AISAAS_AGENT_EVAL_OUT?.trim()
  if (outPath) {
    writeFileSync(outPath, serialized + '\\n', 'utf8')
  } else {
    process.stdout.write(serialized + '\\n')
  }
}

void main()
`
}
