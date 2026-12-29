import { AisaasError } from '@aisaaskit/core'
import type { JsonSchemaObject } from '@aisaaskit/kit/ai'
import { safeFetch } from '@aisaaskit/kit/edge'
import { assertSafePublicUrl, isSafePublicUrl } from '@aisaaskit/kit/ssrf'
import type { AgentToolDefinition } from './workspace-fs.js'

export type { JsonSchemaObject }

export type McpAgentTool<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> = AgentToolDefinition<TArgs, TResult>

const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26'
const DEFAULT_MCP_TIMEOUT_MS = 15_000
const DEFAULT_LAZY_THRESHOLD = 20
const MAX_CURSOR_PAGES = 50
const DEFAULT_MCP_MAX_REDIRECTS = 3

// ============================================================================
// MCP Client Types & Error Envelope
// ============================================================================

export type McpErrorCode =
  | 'MCP_TIMEOUT'
  | 'MCP_HTTP_ERROR'
  | 'MCP_RPC_ERROR'
  | 'MCP_NETWORK_ERROR'
  | 'MCP_PARSE_ERROR'
  | 'MCP_TOOL_ERROR'
  | 'MCP_SERVER_NOT_FOUND'

export interface McpStructuredError {
  code: McpErrorCode
  message: string
  server: string
  status?: number
  rpcCode?: number
  retryable: boolean
}

export class McpClientError extends AisaasError {
  readonly mcpError: McpStructuredError

  constructor(mcpError: McpStructuredError, cause?: unknown) {
    super('INTERNAL_ERROR', `[MCP:${mcpError.server}] ${mcpError.message}`, {
      status: mcpError.status ?? 502,
      retryable: mcpError.retryable,
      details: {
        mcpCode: mcpError.code,
        server: mcpError.server,
        ...(mcpError.rpcCode !== undefined ? { rpcCode: mcpError.rpcCode } : {}),
      },
      cause,
    })
    this.name = 'McpClientError'
    this.mcpError = mcpError
  }
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
}

export interface McpContentBlock {
  type: string
  text?: string
  mimeType?: string
  data?: string
  resource?: Record<string, unknown>
  [key: string]: unknown
}

export interface McpCallToolResult {
  ok: boolean
  isError: boolean
  content: McpContentBlock[]
  structuredContent?: unknown
  error?: McpStructuredError
}

export interface McpResourceInfo {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export interface McpResourceContents {
  uri: string
  mimeType?: string
  text?: string
  blob?: string
}

export interface McpInitializeResult {
  protocolVersion: string
  capabilities: Record<string, unknown>
  serverInfo?: { name: string; version?: string }
  instructions?: string
  sessionId?: string
}

export interface McpClient {
  readonly name: string
  readonly sessionId?: string | null
  initialize(): Promise<McpInitializeResult>
  listTools(): Promise<McpToolInfo[]>
  callTool(name: string, args?: Record<string, unknown>): Promise<McpCallToolResult>
  listResources(): Promise<McpResourceInfo[]>
  readResource(uri: string): Promise<McpResourceContents[]>
  close(): Promise<void>
}

export interface McpHttpClientConfig {
  name: string
  url: string
  headers?:
    | Record<string, string>
    | (() => Promise<Record<string, string>> | Record<string, string>)
  timeoutMs?: number
  fetchImpl?: typeof fetch
  clientInfo?: { name: string; version: string }
  protocolVersion?: string
  sendInitializedNotification?: boolean
  /** Enforce HTTPS public-only URL & validate HTTP redirects against SSRF private ranges. */
  enforcePublicUrl?: boolean
  /** Optional host allowlist enforced when `enforcePublicUrl` is enabled. */
  allowedHosts?: ReadonlyArray<string>
}

interface JsonRpcResponseEnvelope {
  jsonrpc?: string
  id?: string | number | null
  result?: unknown
  error?: {
    code?: number
    message?: string
    data?: unknown
  }
}

// ============================================================================
// Streamable HTTP SSE & JSON-RPC Parsing Helpers
// ============================================================================

function findMatchingRpcResponse(
  candidate: unknown,
  requestId: number,
): JsonRpcResponseEnvelope | null {
  if (!candidate || typeof candidate !== 'object') return null

  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      const matched = findMatchingRpcResponse(item, requestId)
      if (matched) return matched
    }
    return null
  }

  const obj = candidate as Record<string, unknown>
  const hasPayload = 'result' in obj || 'error' in obj
  if (!hasPayload) return null

  if (obj.id === requestId || String(obj.id) === String(requestId)) {
    return obj as JsonRpcResponseEnvelope
  }
  if (obj.id === null || obj.id === undefined) {
    return obj as JsonRpcResponseEnvelope
  }
  return null
}

function parseSseEventBlock(block: string, requestId: number): JsonRpcResponseEnvelope | null {
  const lines = block.split(/\r?\n/)
  const dataLines: string[] = []

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('data:')) {
      const afterColon = line.slice(5)
      dataLines.push(afterColon.startsWith(' ') ? afterColon.slice(1) : afterColon)
    }
  }

  if (dataLines.length === 0) return null
  const payload = dataLines.join('\n').trim()
  if (!payload || payload === '[DONE]') return null

  const parsed = JSON.parse(payload) as unknown
  return findMatchingRpcResponse(parsed, requestId)
}

async function readSseRpcResponse(
  res: Response,
  requestId: number,
  serverName: string,
): Promise<JsonRpcResponseEnvelope> {
  let fallbackCandidate: JsonRpcResponseEnvelope | null = null

  const inspectBlock = (block: string): JsonRpcResponseEnvelope | null => {
    try {
      const matched = parseSseEventBlock(block, requestId)
      if (matched) return matched

      // Keep last valid JSON-RPC result/error in case server omitted/altered id
      const lines = block.split(/\r?\n/)
      const dataLines: string[] = []
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const rest = line.slice(5)
          dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
        }
      }
      if (dataLines.length > 0) {
        const raw = dataLines.join('\n').trim()
        if (raw && raw !== '[DONE]') {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
            fallbackCandidate = parsed as JsonRpcResponseEnvelope
          }
        }
      }
    } catch {
      // Ignore malformed non-JSON SSE keepalive/comment frames; fail at EOF if no RPC message arrives
    }
    return null
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (value) {
          buffer += decoder.decode(value, { stream: !done })
        } else if (done) {
          buffer += decoder.decode()
        }

        let boundaryMatch: RegExpExecArray | null
        const boundaryRegex = /\r?\n\r?\n/
        while ((boundaryMatch = boundaryRegex.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundaryMatch.index)
          buffer = buffer.slice(boundaryMatch.index + boundaryMatch[0].length)
          const matched = inspectBlock(block)
          if (matched) {
            await reader.cancel().catch(() => undefined)
            return matched
          }
        }

        if (done) {
          if (buffer.trim().length > 0) {
            const matched = inspectBlock(buffer)
            if (matched) return matched
          }
          break
        }
      }
    } finally {
      reader.releaseLock()
    }
  } else {
    const text = await res.text()
    const blocks = text.split(/\r?\n\r?\n/)
    for (const block of blocks) {
      if (!block.trim()) continue
      const matched = inspectBlock(block)
      if (matched) return matched
    }
  }

  if (fallbackCandidate) return fallbackCandidate

  throw new McpClientError({
    code: 'MCP_PARSE_ERROR',
    server: serverName,
    message: `SSE stream ended without a JSON-RPC response for id=${requestId}`,
    retryable: false,
  })
}

async function runWithAbortTimeout<T>(
  timeoutMs: number,
  serverName: string,
  operation: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(
        new McpClientError({
          code: 'MCP_TIMEOUT',
          server: serverName,
          message: `MCP request "${operation}" timed out after ${timeoutMs}ms`,
          retryable: true,
        }),
      )
    }, timeoutMs)
  })

  try {
    return await Promise.race([work(controller.signal), timeoutPromise])
  } catch (err) {
    if (err instanceof McpClientError) throw err
    if (
      controller.signal.aborted ||
      (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
    ) {
      throw new McpClientError(
        {
          code: 'MCP_TIMEOUT',
          server: serverName,
          message: `MCP request "${operation}" timed out after ${timeoutMs}ms`,
          retryable: true,
        },
        err,
      )
    }
    throw err
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

export function normalizeMcpCallToolResult(
  serverName: string,
  rawResult: unknown,
): McpCallToolResult {
  const obj =
    rawResult && typeof rawResult === 'object'
      ? (rawResult as Record<string, unknown>)
      : {}
  const isError = Boolean(obj.isError)
  const content: McpContentBlock[] = Array.isArray(obj.content)
    ? (obj.content as McpContentBlock[])
    : rawResult !== undefined
      ? [{ type: 'text', text: typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult) }]
      : []

  if (isError) {
    const firstText = content.find((c) => typeof c.text === 'string')?.text
    return {
      ok: false,
      isError: true,
      content,
      ...(obj.structuredContent !== undefined ? { structuredContent: obj.structuredContent } : {}),
      error: {
        code: 'MCP_TOOL_ERROR',
        server: serverName,
        message: firstText || 'MCP tool reported isError=true',
        retryable: false,
      },
    }
  }

  return {
    ok: true,
    isError: false,
    content,
    ...(obj.structuredContent !== undefined ? { structuredContent: obj.structuredContent } : {}),
  }
}

export function wrapMcpCallToolFailure(
  serverName: string,
  err: unknown,
): McpCallToolResult {
  const structured: McpStructuredError =
    err instanceof McpClientError
      ? err.mcpError
      : {
          code: 'MCP_NETWORK_ERROR',
          server: serverName,
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        }

  return {
    ok: false,
    isError: true,
    content: [
      {
        type: 'text',
        text: `[${structured.code}] ${structured.message}`,
      },
    ],
    error: structured,
  }
}

// ============================================================================
// Edge-Native Streamable HTTP MCP Client
// ============================================================================

export function createMcpHttpClient(config: McpHttpClientConfig): McpClient {
  const serverName = config.name?.trim()
  if (!serverName) {
    throw new AisaasError('VALIDATION_ERROR', 'McpHttpClient config.name is required')
  }
  const endpointUrl = config.url?.trim()
  if (!endpointUrl) {
    throw new AisaasError('VALIDATION_ERROR', 'McpHttpClient config.url is required')
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(endpointUrl)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', `Invalid MCP server URL "${config.url}"`)
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid MCP server URL protocol "${parsedUrl.protocol}"; expected http: or https:`,
    )
  }
  if (config.enforcePublicUrl) {
    assertSafePublicUrl(endpointUrl, {
      label: 'MCP server URL',
      allowedHosts: config.allowedHosts,
    })
  }

  const timeoutMs = Math.max(1, Math.floor(config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS))
  const rawFetch = config.fetchImpl
  if (typeof (rawFetch ?? globalThis.fetch) !== 'function') {
    throw new AisaasError('INTERNAL_ERROR', 'No fetch implementation available for McpHttpClient')
  }
  const fetchFn: typeof fetch =
    rawFetch && rawFetch !== globalThis.fetch
      ? rawFetch
      : (input, init) => globalThis.fetch(input, init)
  const clientInfo = config.clientInfo ?? { name: '@aisaaskit/kit', version: '0.2.16' }
  const protocolVersion = config.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION

  let currentSessionId: string | null = null
  let rpcCounter = 0
  let initialized = false
  let pendingInitialize: Promise<McpInitializeResult> | null = null

  const fetchWithGuards = async (
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> => {
    let redirected = false
    try {
      return await safeFetch(
        endpointUrl,
        {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal,
        },
        {
          fetchImpl: fetchFn,
          maxRedirects: DEFAULT_MCP_MAX_REDIRECTS,
          allowedProtocols: config.enforcePublicUrl ? ['https:'] : ['http:', 'https:'],
          allowedHosts: config.enforcePublicUrl ? config.allowedHosts : undefined,
          // When enforcePublicUrl is omitted/false (e.g. local dev http://127.0.0.1:<port>/mcp),
          // allow ONLY the configured initial origin while still validating EVERY redirect hop against SSRF!
          allowInitialPrivateOrigin: !config.enforcePublicUrl,
          onRedirect: () => {
            redirected = true
          },
        },
      )
    } catch (err) {
      if (err instanceof AisaasError && err.code === 'SSRF_BLOCKED') {
        if (/Exceeded maximum redirect hops|Redirect loop/i.test(err.message)) {
          throw new McpClientError(
            {
              code: 'MCP_HTTP_ERROR',
              server: serverName,
              status: 502,
              message: `MCP server "${serverName}" exceeded maximum redirects (${DEFAULT_MCP_MAX_REDIRECTS})`,
              retryable: false,
            },
            err,
          )
        }
        throw new McpClientError(
          {
            code: 'MCP_NETWORK_ERROR',
            server: serverName,
            status: 403,
            message: redirected
              ? `Blocked unsafe MCP redirect: ${err.message}`
              : `Blocked unsafe MCP URL: ${err.message}`,
            retryable: false,
          },
          err,
        )
      }
      throw err
    }
  }

  const resolveHeaders = async (): Promise<Record<string, string>> => {
    const custom =
      typeof config.headers === 'function'
        ? await config.headers()
        : (config.headers ?? {})
    const merged: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...custom,
    }
    if (currentSessionId) {
      merged['Mcp-Session-Id'] = currentSessionId
    }
    return merged
  }

  const captureSessionHeader = (res: Response): void => {
    const sessionHeader = res.headers.get('mcp-session-id')?.trim()
    if (sessionHeader) {
      currentSessionId = sessionHeader
    }
  }

  const isSessionOrInitRequiredError = (err: unknown): boolean => {
    if (!(err instanceof McpClientError)) return false
    const msg = err.mcpError.message
    if (
      /not\s+initialized|uninitialized|initialize\s+first|before\s+initializ|missing\s+session|mcp-session-id|session\s+required|invalid\s+session|session\s+not\s+found|session\s+expired|no\s+active\s+session/i.test(
        msg,
      )
    ) {
      return true
    }
    // Streamable HTTP spec: server returns HTTP 404 when an active Mcp-Session-Id expired
    if (
      err.mcpError.code === 'MCP_HTTP_ERROR' &&
      err.mcpError.status === 404 &&
      currentSessionId !== null
    ) {
      return true
    }
    return false
  }

  const runInitializeHandshake = async (): Promise<McpInitializeResult> => {
    if (pendingInitialize) return pendingInitialize
    pendingInitialize = (async () => {
      try {
        const res = await sendRpcOnce<{
          protocolVersion?: string
          capabilities?: Record<string, unknown>
          serverInfo?: { name: string; version?: string }
          instructions?: string
        }>('initialize', {
          protocolVersion,
          capabilities: {},
          clientInfo,
        })

        initialized = true

        if (config.sendInitializedNotification !== false) {
          await runWithAbortTimeout(
            timeoutMs,
            serverName,
            'notifications/initialized',
            async (signal) => {
              const headers = await resolveHeaders()
              const notifRes = await fetchWithGuards(
                'POST',
                headers,
                JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'notifications/initialized',
                }),
                signal,
              )
              captureSessionHeader(notifRes)
            },
          ).catch(() => undefined)
        }

        return {
          protocolVersion: res?.protocolVersion ?? protocolVersion,
          capabilities: res?.capabilities ?? {},
          ...(res?.serverInfo ? { serverInfo: res.serverInfo } : {}),
          ...(res?.instructions ? { instructions: res.instructions } : {}),
          ...(currentSessionId ? { sessionId: currentSessionId } : {}),
        }
      } finally {
        pendingInitialize = null
      }
    })()
    return pendingInitialize
  }

  const sendRpcOnce = async <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult> => {
    rpcCounter += 1
    const requestId = rpcCounter

    return runWithAbortTimeout(timeoutMs, serverName, method, async (signal) => {
      const headers = await resolveHeaders()
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        method,
        ...(params !== undefined ? { params } : {}),
      })

      let res: Response
      try {
        res = await fetchWithGuards('POST', headers, body, signal)
      } catch (err) {
        if (err instanceof McpClientError) throw err
        if (
          signal.aborted ||
          (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
        ) {
          throw new McpClientError(
            {
              code: 'MCP_TIMEOUT',
              server: serverName,
              message: `MCP request "${method}" timed out after ${timeoutMs}ms`,
              retryable: true,
            },
            err,
          )
        }
        throw new McpClientError(
          {
            code: 'MCP_NETWORK_ERROR',
            server: serverName,
            message: `Network error calling MCP "${method}": ${err instanceof Error ? err.message : String(err)}`,
            retryable: true,
          },
          err,
        )
      }

      captureSessionHeader(res)

      if (!res.ok) {
        const snippet = (await res.text().catch(() => '')).slice(0, 300)
        throw new McpClientError({
          code: 'MCP_HTTP_ERROR',
          server: serverName,
          status: res.status,
          message: `MCP "${method}" failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
          retryable: res.status === 429 || res.status >= 500,
        })
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      let envelope: JsonRpcResponseEnvelope

      if (contentType.includes('text/event-stream')) {
        envelope = await readSseRpcResponse(res, requestId, serverName)
      } else {
        const rawText = await res.text()
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText)
        } catch (err) {
          throw new McpClientError(
            {
              code: 'MCP_PARSE_ERROR',
              server: serverName,
              message: `Invalid JSON response from MCP "${method}"`,
              retryable: false,
            },
            err,
          )
        }
        const matched = findMatchingRpcResponse(parsed, requestId)
        if (!matched) {
          throw new McpClientError({
            code: 'MCP_PARSE_ERROR',
            server: serverName,
            message: `Response from MCP "${method}" is missing JSON-RPC result/error envelope`,
            retryable: false,
          })
        }
        envelope = matched
      }

      if (envelope.error) {
        throw new McpClientError({
          code: 'MCP_RPC_ERROR',
          server: serverName,
          rpcCode: envelope.error.code,
          message:
            envelope.error.message ||
            `MCP JSON-RPC error (${String(envelope.error.code ?? 'unknown')})`,
          retryable: false,
        })
      }

      return envelope.result as TResult
    })
  }

  const sendRpc = async <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult> => {
    try {
      return await sendRpcOnce<TResult>(method, params)
    } catch (err) {
      if (method !== 'initialize' && isSessionOrInitRequiredError(err)) {
        // Clear stale session ID (if expired) and perform lazy MCP initialize handshake once
        if (
          err instanceof McpClientError &&
          err.mcpError.code === 'MCP_HTTP_ERROR' &&
          err.mcpError.status === 404
        ) {
          currentSessionId = null
          initialized = false
        }
        if (!initialized || currentSessionId === null) {
          await runInitializeHandshake()
          return await sendRpcOnce<TResult>(method, params)
        }
      }
      throw err
    }
  }

  return {
    name: serverName,
    get sessionId(): string | null {
      return currentSessionId
    },

    async initialize(): Promise<McpInitializeResult> {
      const res = await sendRpcOnce<{
        protocolVersion?: string
        capabilities?: Record<string, unknown>
        serverInfo?: { name: string; version?: string }
        instructions?: string
      }>('initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo,
      })
      initialized = true

      if (config.sendInitializedNotification) {
        await runWithAbortTimeout(
          timeoutMs,
          serverName,
          'notifications/initialized',
          async (signal) => {
            const headers = await resolveHeaders()
            const notifRes = await fetchWithGuards(
              'POST',
              headers,
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/initialized',
              }),
              signal,
            )
            captureSessionHeader(notifRes)
          },
        ).catch(() => undefined)
      }

      void runInitializeHandshake
      return {
        protocolVersion: res?.protocolVersion ?? protocolVersion,
        capabilities: res?.capabilities ?? {},
        ...(res?.serverInfo ? { serverInfo: res.serverInfo } : {}),
        ...(res?.instructions ? { instructions: res.instructions } : {}),
        ...(currentSessionId ? { sessionId: currentSessionId } : {}),
      }
    },

    async listTools(): Promise<McpToolInfo[]> {
      const tools: McpToolInfo[] = []
      const seenCursors = new Set<string>()
      let cursor: string | undefined

      for (let page = 0; page < MAX_CURSOR_PAGES; page++) {
        const res = await sendRpc<{
          tools?: McpToolInfo[]
          nextCursor?: string
        }>('tools/list', cursor ? { cursor } : {})

        if (Array.isArray(res?.tools)) {
          tools.push(...res.tools)
        }
        const next = res?.nextCursor?.trim()
        if (!next || seenCursors.has(next)) break
        seenCursors.add(next)
        cursor = next
      }

      return tools
    },

    async callTool(
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<McpCallToolResult> {
      try {
        const rawResult = await sendRpc('tools/call', {
          name,
          arguments: args,
        })
        return normalizeMcpCallToolResult(serverName, rawResult)
      } catch (err) {
        return wrapMcpCallToolFailure(serverName, err)
      }
    },

    async listResources(): Promise<McpResourceInfo[]> {
      const resources: McpResourceInfo[] = []
      const seenCursors = new Set<string>()
      let cursor: string | undefined

      for (let page = 0; page < MAX_CURSOR_PAGES; page++) {
        const res = await sendRpc<{
          resources?: McpResourceInfo[]
          nextCursor?: string
        }>('resources/list', cursor ? { cursor } : {})

        if (Array.isArray(res?.resources)) {
          resources.push(...res.resources)
        }
        const next = res?.nextCursor?.trim()
        if (!next || seenCursors.has(next)) break
        seenCursors.add(next)
        cursor = next
      }

      return resources
    },

    async readResource(uri: string): Promise<McpResourceContents[]> {
      if (!uri || !uri.trim()) {
        throw new AisaasError('VALIDATION_ERROR', 'MCP readResource requires a non-empty URI')
      }
      const res = await sendRpc<{ contents?: McpResourceContents[] }>('resources/read', {
        uri,
      })
      return Array.isArray(res?.contents) ? res.contents : []
    },

    async close(): Promise<void> {
      const sessionToClose = currentSessionId
      currentSessionId = null
      if (!sessionToClose) return

      await runWithAbortTimeout(timeoutMs, serverName, 'close', async (signal) => {
        const custom =
          typeof config.headers === 'function'
            ? await config.headers()
            : (config.headers ?? {})
        await fetchWithGuards(
          'DELETE',
          {
            ...custom,
            'Mcp-Session-Id': sessionToClose,
          },
          undefined,
          signal,
        )
      }).catch(() => undefined)
    },
  }
}

// ============================================================================
// Token-Saving MCP Tool Bridge (Direct Mode <= 20 vs Lazy Discovery Mode > 20)
// ============================================================================

export interface CreateMcpAgentToolsOptions {
  /** Switch to `mcp_search_tools` + `mcp_call_tool` when total tools exceed this count (default: 20) */
  lazyThreshold?: number
  /** Prefix direct tool names with `<server>__<tool>` (default: true) */
  namespacePrefix?: boolean
  /** Tool names (`<server>__<tool>`, `<tool>`, `<server>__*`, or `*`) requiring human approval */
  requireApprovalFor?: string[]
  /** Optional hook invoked when an upstream MCP server fails tool discovery instead of crashing the loop */
  onDiscoveryError?: (serverName: string, error: McpStructuredError) => void
}

interface DiscoveredMcpTool {
  client: McpClient
  server: string
  tool: McpToolInfo
  qualifiedName: string
  requireApproval: boolean
}

function normalizeToolParametersSchema(
  schema?: Record<string, unknown>,
): JsonSchemaObject {
  if (!schema || typeof schema !== 'object') {
    return {
      type: 'object',
      properties: {},
    }
  }
  if (!('type' in schema)) {
    return {
      type: 'object',
      properties: {},
      ...schema,
    }
  }
  return schema
}

function matchesApprovalRule(
  patterns: readonly string[] | undefined,
  serverName: string,
  toolName: string,
  qualifiedName: string,
): boolean {
  if (!patterns || patterns.length === 0) return false
  for (const raw of patterns) {
    const rule = raw.trim()
    if (!rule) continue
    if (
      rule === '*' ||
      rule === qualifiedName ||
      rule === toolName ||
      rule === `${serverName}__*` ||
      rule === `${serverName}:*`
    ) {
      return true
    }
  }
  return false
}

function scoreToolKeywordMatch(entry: DiscoveredMcpTool, rawKeyword: string): number {
  const trimmed = rawKeyword.trim().toLowerCase()
  if (!trimmed || trimmed === '*') return 1

  const tokens = trimmed.split(/[\s,]+/).filter(Boolean)
  if (tokens.length === 0) return 1

  const serverLower = entry.server.toLowerCase()
  const nameLower = entry.tool.name.toLowerCase()
  const qualifiedLower = entry.qualifiedName.toLowerCase()
  const descLower = (entry.tool.description ?? '').toLowerCase()
  const propsObj =
    entry.tool.inputSchema &&
    typeof entry.tool.inputSchema.properties === 'object' &&
    entry.tool.inputSchema.properties !== null
      ? (entry.tool.inputSchema.properties as Record<string, unknown>)
      : {}
  const propNamesLower = Object.keys(propsObj).join(' ').toLowerCase()

  let score = 0
  let matchedTokens = 0

  if (qualifiedLower === trimmed || nameLower === trimmed) {
    score += 100
  }

  for (const tok of tokens) {
    let tokenScore = 0
    if (nameLower.includes(tok)) tokenScore += 10
    if (serverLower.includes(tok)) tokenScore += 6
    if (descLower.includes(tok)) tokenScore += 4
    if (propNamesLower.includes(tok)) tokenScore += 2
    if (tokenScore > 0) {
      matchedTokens += 1
      score += tokenScore
    }
  }

  if (matchedTokens === 0) return 0
  if (matchedTokens === tokens.length) {
    score += 20
  }
  return score
}

/**
 * Discovers tools across all configured `McpClient` servers and returns LLM `AgentToolDefinition[]`:
 * - Direct Mode (`totalTools <= lazyThreshold`, default `20`): exposes each tool directly (`<server>__<tool>`).
 * - Lazy Discovery Mode (`totalTools > lazyThreshold`): exposes only 2 compact meta-tools
 *   (`mcp_search_tools` + `mcp_call_tool`), saving tens of thousands of prompt schema tokens.
 */
export async function createMcpAgentTools(
  clients: McpClient | ReadonlyArray<McpClient>,
  opts?: CreateMcpAgentToolsOptions,
): Promise<McpAgentTool[]> {
  const clientList: ReadonlyArray<McpClient> = Array.isArray(clients)
    ? clients
    : [clients as McpClient]
  const lazyThreshold = opts?.lazyThreshold ?? DEFAULT_LAZY_THRESHOLD
  const useNamespacePrefix = opts?.namespacePrefix ?? true

  const clientMap = new Map<string, McpClient>()
  for (const client of clientList) {
    clientMap.set(client.name, client)
  }

  const discoveryResults = await Promise.all(
    clientList.map(async (client) => {
      try {
        const tools = await client.listTools()
        return { client, tools }
      } catch (err) {
        const structured: McpStructuredError =
          err instanceof McpClientError
            ? err.mcpError
            : {
                code: 'MCP_NETWORK_ERROR',
                server: client.name,
                message: err instanceof Error ? err.message : String(err),
                retryable: true,
              }
        opts?.onDiscoveryError?.(client.name, structured)
        return { client, tools: [] as McpToolInfo[] }
      }
    }),
  )

  // Detect name collisions when namespacePrefix=false so tools never overwrite one another silently
  const bareNameCounts = new Map<string, number>()
  for (const { tools } of discoveryResults) {
    for (const tool of tools) {
      bareNameCounts.set(tool.name, (bareNameCounts.get(tool.name) ?? 0) + 1)
    }
  }

  const discovered: DiscoveredMcpTool[] = []
  for (const { client, tools } of discoveryResults) {
    for (const tool of tools) {
      const qualifiedName = `${client.name}__${tool.name}`
      const requireApproval = matchesApprovalRule(
        opts?.requireApprovalFor,
        client.name,
        tool.name,
        qualifiedName,
      )
      discovered.push({
        client,
        server: client.name,
        tool,
        qualifiedName,
        requireApproval,
      })
    }
  }

  // Direct Mode: <= lazyThreshold
  if (discovered.length <= lazyThreshold) {
    return discovered.map((entry) => {
      const exposedName =
        useNamespacePrefix || (bareNameCounts.get(entry.tool.name) ?? 0) > 1
          ? entry.qualifiedName
          : entry.tool.name

      return {
        name: exposedName,
        description: entry.tool.description
          ? `[MCP:${entry.server}] ${entry.tool.description}`
          : `[MCP:${entry.server}] Invoke tool "${entry.tool.name}"`,
        parameters: normalizeToolParametersSchema(entry.tool.inputSchema),
        requireApproval: entry.requireApproval,
        async execute(args: Record<string, unknown>) {
          return entry.client.callTool(
            entry.tool.name,
            args && typeof args === 'object' ? args : {},
          )
        },
      }
    })
  }

  // Lazy Discovery Mode: > lazyThreshold -> expose only 2 compact meta-tools!
  const availableServers = [...clientMap.keys()]
  const anyCallRequiresApproval = Boolean(
    opts?.requireApprovalFor &&
      (opts.requireApprovalFor.includes('*') ||
        opts.requireApprovalFor.includes('mcp_call_tool') ||
        discovered.some((d) => d.requireApproval)),
  )

  const searchTool: McpAgentTool = {
    name: 'mcp_search_tools',
    description: `Search ${discovered.length} available MCP tools across servers (${availableServers.join(', ')}) by keyword and retrieve matching input JSON schemas on demand.`,
    requireApproval: false,
    parameters: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          description:
            'Search keyword(s) matching tool name, server name, or description (use "*" to list top tools)',
        },
        server: {
          type: 'string',
          description: 'Optional MCP server name filter',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum number of matching tool schemas to return (default: 10)',
        },
      },
      required: ['keyword'],
      additionalProperties: false,
    },
    async execute(args: Record<string, unknown>) {
      const keyword = String(args.keyword ?? args.query ?? '')
      const serverFilter =
        typeof args.server === 'string' && args.server.trim().length > 0
          ? args.server.trim()
          : undefined
      const limitRaw = args.limit !== undefined ? Number(args.limit) : 10
      const limit = Number.isFinite(limitRaw)
        ? Math.min(50, Math.max(1, Math.floor(limitRaw)))
        : 10

      const scored: Array<{ entry: DiscoveredMcpTool; score: number }> = []
      for (const entry of discovered) {
        if (serverFilter && entry.server !== serverFilter) continue
        const score = scoreToolKeywordMatch(entry, keyword)
        if (score > 0) {
          scored.push({ entry, score })
        }
      }

      scored.sort((a, b) =>
        b.score !== a.score
          ? b.score - a.score
          : a.entry.qualifiedName.localeCompare(b.entry.qualifiedName),
      )

      const matches = scored.slice(0, limit).map(({ entry }) => ({
        server: entry.server,
        tool: entry.tool.name,
        qualified_name: entry.qualifiedName,
        description: entry.tool.description ?? '',
        input_schema: normalizeToolParametersSchema(entry.tool.inputSchema),
        require_approval: entry.requireApproval,
      }))

      return {
        mode: 'lazy',
        total_available_tools: discovered.length,
        total_matches: scored.length,
        matches,
      }
    },
  }

  const resolveLazyTarget = (
    args: Record<string, unknown>,
  ): { serverName: string; toolName: string } => {
    let serverName = typeof args?.server === 'string' ? args.server.trim() : ''
    let toolName = typeof args?.tool === 'string' ? args.tool.trim() : ''
    if (toolName.includes('__')) {
      const idx = toolName.indexOf('__')
      const prefix = toolName.slice(0, idx)
      const rest = toolName.slice(idx + 2)
      if (!serverName || serverName === prefix) {
        serverName = prefix
        toolName = rest
      }
    }
    return { serverName, toolName }
  }

  const callTool: McpAgentTool = {
    name: 'mcp_call_tool',
    description:
      'Invoke an MCP tool discovered via mcp_search_tools by specifying server, tool, and arguments.',
    requireApproval: (args: Record<string, unknown>) => {
      if (!anyCallRequiresApproval) return false
      if (
        opts?.requireApprovalFor?.includes('*') ||
        opts?.requireApprovalFor?.includes('mcp_call_tool')
      ) {
        return true
      }
      const { serverName, toolName } = resolveLazyTarget(args)
      if (!serverName || !toolName) {
        return true
      }
      return matchesApprovalRule(
        opts?.requireApprovalFor,
        serverName,
        toolName,
        `${serverName}__${toolName}`,
      )
    },
    parameters: {
      type: 'object',
      properties: {
        server: {
          type: 'string',
          description: 'Target MCP server name',
        },
        tool: {
          type: 'string',
          description: 'Target MCP tool name on that server',
        },
        arguments: {
          type: 'object',
          description: 'JSON object arguments matching the tool input_schema',
        },
      },
      required: ['server', 'tool'],
      additionalProperties: false,
    },
    async execute(args: Record<string, unknown>): Promise<McpCallToolResult> {
      const { serverName, toolName } = resolveLazyTarget(args)

      const client = clientMap.get(serverName)
      if (!client) {
        const structured: McpStructuredError = {
          code: 'MCP_SERVER_NOT_FOUND',
          server: serverName || 'unknown',
          message: `Unknown MCP server "${serverName}". Available servers: ${availableServers.join(', ')}`,
          retryable: false,
        }
        return {
          ok: false,
          isError: true,
          content: [{ type: 'text', text: structured.message }],
          error: structured,
        }
      }

      if (!toolName) {
        const structured: McpStructuredError = {
          code: 'MCP_TOOL_ERROR',
          server: serverName,
          message: 'mcp_call_tool requires a non-empty "tool" name',
          retryable: false,
        }
        return {
          ok: false,
          isError: true,
          content: [{ type: 'text', text: structured.message }],
          error: structured,
        }
      }

      const toolArgs =
        args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {}

      return client.callTool(toolName, toolArgs)
    },
  }

  return [searchTool, callTool]
}

// ============================================================================
// Multi-Public-MCP Environment Config Helpers
// ============================================================================

export interface McpServerEnvConfig {
  name: string
  url: string
  token?: string
  headers?: Record<string, string>
  enabled?: boolean
}

export interface McpServersEnvInput {
  MCP_SERVERS_JSON?: string
  MCP_SERVER_URL?: string
  MCP_SERVER_TOKEN?: string
}

export interface ParseMcpServersEnvOptions {
  allowInsecureHttp?: boolean
  allowedHosts?: ReadonlyArray<string>
  /** Optional warning callback for malformed JSON, blocked SSRF URLs, or duplicate servers (never logs tokens). */
  onWarning?: (message: string) => void
}

/**
 * Parses both multi-server `MCP_SERVERS_JSON` and legacy single-server `MCP_SERVER_URL`/`MCP_SERVER_TOKEN`
 * into a deduplicated list of validated MCP server configs.
 */
export function parseMcpServersEnv(
  env: McpServersEnvInput,
  opts?: ParseMcpServersEnvOptions,
): McpServerEnvConfig[] {
  const allowHttp = Boolean(opts?.allowInsecureHttp)
  const out: McpServerEnvConfig[] = []
  const seenNames = new Set<string>()
  const seenUrls = new Set<string>()

  const pushIfValid = (entry: McpServerEnvConfig) => {
    const cleanName = entry.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
    const cleanUrl = entry.url.trim()
    if (!cleanName || !cleanUrl) {
      opts?.onWarning?.(`Skipped MCP server entry with empty name or url.`)
      return
    }
    if (!isSafePublicUrl(cleanUrl, { allowInsecureHttp: allowHttp, allowedHosts: opts?.allowedHosts })) {
      opts?.onWarning?.(
        `Blocked unsafe MCP server "${cleanName}" (must be a public https:// URL${opts?.allowedHosts?.length ? ' matching allowedHosts' : ''}).`,
      )
      return
    }
    if (seenNames.has(cleanName) || seenUrls.has(cleanUrl)) {
      opts?.onWarning?.(`Skipped duplicate MCP server "${cleanName}".`)
      return
    }
    seenNames.add(cleanName)
    seenUrls.add(cleanUrl)
    out.push({
      name: cleanName,
      url: cleanUrl,
      ...(entry.token ? { token: entry.token } : {}),
      ...(entry.headers ? { headers: entry.headers } : {}),
    })
  }

  if (env.MCP_SERVERS_JSON && env.MCP_SERVERS_JSON.trim()) {
    try {
      const parsed = JSON.parse(env.MCP_SERVERS_JSON) as unknown
      if (Array.isArray(parsed)) {
        for (let i = 0; i < parsed.length; i++) {
          const item = parsed[i]
          if (typeof item === 'string' && item.trim()) {
            pushIfValid({ name: `mcp_${i + 1}`, url: item.trim() })
            continue
          }
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            opts?.onWarning?.(`MCP_SERVERS_JSON[${i}] ignored: expected URL string or object.`)
            continue
          }
          const rec = item as Record<string, unknown>
          if (rec.enabled === false) continue
          if (typeof rec.url !== 'string' || !rec.url.trim()) {
            opts?.onWarning?.(`MCP_SERVERS_JSON[${i}] ignored: missing non-empty "url".`)
            continue
          }
          const name =
            typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `mcp_${i + 1}`
          const token =
            typeof rec.token === 'string' && rec.token.trim() ? rec.token.trim() : undefined
          const headers =
            rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)
              ? Object.fromEntries(
                  Object.entries(rec.headers as Record<string, unknown>).filter(
                    (pair): pair is [string, string] => typeof pair[1] === 'string',
                  ),
                )
              : undefined
          pushIfValid({ name, url: rec.url.trim(), token, headers })
        }
      } else {
        opts?.onWarning?.('MCP_SERVERS_JSON must be a JSON array.')
      }
    } catch (err) {
      opts?.onWarning?.(
        `MCP_SERVERS_JSON is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  if (env.MCP_SERVER_URL && env.MCP_SERVER_URL.trim()) {
    pushIfValid({
      name: 'mcp',
      url: env.MCP_SERVER_URL.trim(),
      ...(env.MCP_SERVER_TOKEN && env.MCP_SERVER_TOKEN.trim()
        ? { token: env.MCP_SERVER_TOKEN.trim() }
        : {}),
    })
  }

  return out
}

export function createMcpClientsFromEnv(
  env: McpServersEnvInput,
  opts?: {
    allowInsecureHttp?: boolean
    allowedHosts?: ReadonlyArray<string>
    timeoutMs?: number
    /** Preferred custom fetch implementation passed to `createMcpHttpClient`. */
    fetchImpl?: typeof fetch
    /** Alias for `fetchImpl`. */
    fetch?: typeof fetch
    onWarning?: (message: string) => void
  },
): McpClient[] {
  const configs = parseMcpServersEnv(env, {
    allowInsecureHttp: opts?.allowInsecureHttp,
    allowedHosts: opts?.allowedHosts,
    onWarning: opts?.onWarning,
  })
  const resolvedFetch = opts?.fetchImpl ?? opts?.fetch
  const enforcePublicUrl = !opts?.allowInsecureHttp
  return configs.map((cfg) => {
    const mergedHeaders: Record<string, string> = {
      ...(cfg.headers ?? {}),
      ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
    }
    return createMcpHttpClient({
      name: cfg.name,
      url: cfg.url,
      enforcePublicUrl,
      ...(opts?.allowedHosts ? { allowedHosts: opts.allowedHosts } : {}),
      ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(resolvedFetch ? { fetchImpl: resolvedFetch } : {}),
    })
  })
}
