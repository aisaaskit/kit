import {
  AisaasError,
  sha256Hex,
  type TargetEnv,
  type UsageCostRecord,
  type UsageTrafficClass,
} from '@aisaaskit/core'
import { resolveFetchImpl } from './_webcrypto.js'
import type { ServiceBindingFetcher } from '@aisaaskit/kit/analytics'
import {
  McpClientError,
  normalizeMcpCallToolResult,
  wrapMcpCallToolFailure,
  type McpCallToolResult,
  type McpClient,
  type McpInitializeResult,
  type McpResourceContents,
  type McpResourceInfo,
  type McpToolInfo,
} from './mcp-client.js'
import type { ObjectStorageAdapter } from '@aisaaskit/kit/storage'
import type { JsonSchemaObject } from '@aisaaskit/kit/ai'
import {
  applyAtomicFileEdits,
  countWorkspaceLines,
  createR2WorkspaceFS,
  createWorkspaceFsTools,
  normalizeWorkspacePath,
  paginateWorkspaceContent,
  type AgentToolDefinition,
  type AgentWorkspaceFS,
  type ToolExecuteContext,
  type WorkspaceEditResult,
  type WorkspaceFileEdit,
  type WorkspaceFileStat,
  type WorkspaceListOptions,
  type WorkspaceReadOptions,
  type WorkspaceReadResult,
  type WorkspaceWriteOptions,
} from './workspace-fs.js'

export type { JsonSchemaObject }

export type SandboxTool<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> = AgentToolDefinition<TArgs, TResult>

const encoder = new TextEncoder()
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Workers-safe base64 (no Node Buffer). */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(input: string): Uint8Array {
  const binary = atob(input.replace(/\s+/g, ''))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** Returns the text if `bytes` is valid UTF-8 (lossless round-trip), else null. */
function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return strictUtf8Decoder.decode(bytes)
  } catch {
    return null
  }
}

/** Returns clean UTF-8 text without NUL (`\0`) bytes, or `null` if binary/corrupted. */
function tryDecodeCleanUtf8WithoutNull(bytes: Uint8Array): string | null {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return null
  }
  return tryDecodeUtf8(bytes)
}

const DEFAULT_WORKSPACE_ROOT = '/workspace'
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT_CHARS = 16_000
const DEFAULT_MAX_STREAM_BUFFER_BYTES = 1024 * 1024
const DEFAULT_MCP_STDIO_PROTOCOL_VERSION = '2025-03-26'

// ============================================================================
// Tier-2 SandboxAdapter Types
// ============================================================================

export interface SandboxExecOptions {
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  stdin?: string
  /** Network policy hint forwarded to the runner as `network` (runner default: off). */
  network?: 'off' | 'on'
}

export interface SandboxExecStreamOptions extends SandboxExecOptions {
  /** Aborting closes the stream; the runner kills the process group (`cancelled: true`). */
  signal?: AbortSignal
  /** Maximum bytes retained in memory for accumulated `stdout` / `stderr` (default 1 MiB each). */
  maxBufferBytes?: number
  onStdout?(chunk: string): void
  onStderr?(chunk: string): void
}

export type SandboxExecTerminalStatus =
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'canceled'
  | 'incomplete'
  | 'protocol_error'

export interface SandboxExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
  cancelled?: boolean
  canceled?: boolean
  truncated?: boolean
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  status?: SandboxExecTerminalStatus
  ok?: boolean
  error?: string
}

export interface SandboxExposePortOptions {
  hostname?: string
}

export interface SandboxExposedPort {
  url: string
  port: number
}

export interface SandboxSyncToR2Options {
  storage: ObjectStorageAdapter
  ownerId: string
  paths?: string[]
  prefix?: string
}

export interface SandboxStdioMcpServerConfig {
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  timeoutMs?: number
}

export type SandboxProviderKind =
  | 'e2b'
  | 'cloudflare-container'
  | 'cloudflare-do'
  | 'http-runner'
  | string

export const DEFAULT_SANDBOX_PRICING_USD_PER_SEC: Readonly<Record<string, number>> = {
  e2b: 0.000014,
  'cloudflare-container': 0.00001,
  'cloudflare-do': 0.00001,
  'http-runner': 0,
}

export type SandboxTrafficClass = UsageTrafficClass | 'production'

export interface SandboxUsageEvent {
  sandboxId: string
  provider: SandboxProviderKind
  spec: string
  durationMs: number
  billedSeconds: number
  estimatedCostUsd: number
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  occurredAt: string
  isQa?: boolean
  trafficClass?: UsageTrafficClass
}

function normalizeSandboxCostQaFields(input: {
  isQa?: boolean
  trafficClass?: SandboxTrafficClass
  fallbackIsQa?: boolean
  fallbackTrafficClass?: SandboxTrafficClass
}): { isQa?: boolean; trafficClass?: UsageTrafficClass } {
  const rawTraffic = input.trafficClass ?? input.fallbackTrafficClass
  const rawIsQa =
    input.isQa ??
    input.fallbackIsQa ??
    (rawTraffic === 'qa' ? true : rawTraffic === 'production' ? false : undefined)
  const normalizedTraffic: UsageTrafficClass | undefined =
    rawTraffic === 'production'
      ? 'human'
      : rawTraffic !== undefined
        ? rawTraffic
        : rawIsQa === true
          ? 'qa'
          : undefined
  return {
    ...(rawIsQa !== undefined ? { isQa: rawIsQa } : {}),
    ...(normalizedTraffic !== undefined ? { trafficClass: normalizedTraffic } : {}),
  }
}

export function estimateSandboxExecCostUsd(
  provider: SandboxProviderKind,
  durationMs: number,
  customRateUsdPerSec?: number,
): { billedSeconds: number; estimatedCostUsd: number } {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
  const billedSeconds = safeMs > 0 ? Math.max(1, Math.ceil(safeMs / 1000)) : 0
  const rate =
    typeof customRateUsdPerSec === 'number' &&
    Number.isFinite(customRateUsdPerSec) &&
    customRateUsdPerSec >= 0
      ? customRateUsdPerSec
      : (DEFAULT_SANDBOX_PRICING_USD_PER_SEC[provider] ?? 0)
  const estimatedCostUsd = Number((billedSeconds * rate).toFixed(8))
  return { billedSeconds, estimatedCostUsd }
}

export function sandboxUsageToCostRecord(
  event: SandboxUsageEvent,
  meta: {
    projectId: string
    env: TargetEnv
    actorKey: string
    operationId?: string
    attemptId?: string
    feature?: string
    isQa?: boolean
    trafficClass?: SandboxTrafficClass
  },
): UsageCostRecord {
  const opId =
    meta.operationId?.trim() ||
    `sbx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const qaFields = normalizeSandboxCostQaFields({
    isQa: meta.isQa,
    trafficClass: meta.trafficClass,
    fallbackIsQa: event.isQa,
    fallbackTrafficClass: event.trafficClass,
  })
  return {
    project_id: meta.projectId,
    env: meta.env,
    operation_id: opId,
    attempt_id: meta.attemptId?.trim() || '1',
    actor_key: meta.actorKey || 'anon',
    feature: meta.feature?.trim() || 'sandbox_exec',
    provider: event.provider || 'unknown',
    model: event.spec || 'default',
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: Number.isFinite(event.estimatedCostUsd) && event.estimatedCostUsd >= 0 ? event.estimatedCostUsd : 0,
    latency_ms: Math.max(0, Math.round(event.durationMs)),
    schema_ok: event.exitCode === 0,
    guardrail_passed: !event.timedOut && !event.cancelled,
    occurred_at: event.occurredAt,
    ...(qaFields.isQa !== undefined ? { is_qa: qaFields.isQa } : {}),
    ...(qaFields.trafficClass !== undefined ? { traffic_class: qaFields.trafficClass } : {}),
  }
}

export interface SandboxAdapter {
  readonly id: string
  readonly provider?: SandboxProviderKind
  readonly spec?: string
  /** True when the adapter was constructed without an explicit `sandboxId` or `actorKey`. */
  readonly isDefaultSandboxId?: boolean
  /** Returns an actor-isolated view of this sandbox adapter so multi-tenant runs never share `'default'`. */
  forActor?(actorKey: string): SandboxAdapter
  exec(command: string, opts?: SandboxExecOptions): Promise<SandboxExecResult>
  /**
   * Streaming exec (`POST /exec/stream`, SSE `stdout`/`stderr`/`exit` frames). Adapters fall back
   * to `/exec` (emitting whole stdout/stderr once) when the runner answers 404.
   */
  execStream?(command: string, opts?: SandboxExecStreamOptions): Promise<SandboxExecResult>
  readonly fs: AgentWorkspaceFS
  exposePort?(port: number, opts?: SandboxExposePortOptions): Promise<SandboxExposedPort>
  syncToR2?(opts: SandboxSyncToR2Options): Promise<{ syncedFiles: string[] }>
  bridgeStdioMcp?(serverConfig: SandboxStdioMcpServerConfig): McpClient
  destroy(): Promise<void>
}

export interface CloudflareSandboxAdapterOptions {
  binding: ServiceBindingFetcher
  sandboxId?: string
  actorKey?: string
  workspaceRoot?: string
  authToken?: string
}

export interface HttpSandboxAdapterOptions {
  baseUrl: string
  apiKey?: string
  sandboxId?: string
  actorKey?: string
  workspaceRoot?: string
  fetchImpl?: typeof fetch
}

/**
 * Deterministically derives a collision-free, runner-safe `sandboxId` (`/^[a-zA-Z0-9._-]{1,80}$/`)
 * from an arbitrary `actorKey` (e.g. `user:123`, `cookie:asid_...`) so multi-tenant requests never
 * share the `'default'` workspace directory.
 */
export function deriveActorSandboxId(actorKey: string): string {
  const trimmed = actorKey.trim()
  if (!trimmed) return 'default'
  const safePrefix =
    trimmed
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'actor'
  const digest = sha256Hex(trimmed).slice(0, 16)
  return `sbx_${safePrefix}_${digest}`
}

export interface CreateSandboxToolsOptions {
  requireExecApproval?: boolean
  maxOutputChars?: number
  readOnlyFs?: boolean
  requireWriteApproval?: boolean
  /**
   * Network policy forwarded with every `bash_exec` as `network` in the exec body.
   * Omitted by default, which means the runner default (`off`, see `SANDBOX_DISABLE_NETWORK`).
   */
  network?: 'off' | 'on'
  /** Override provider name reported to `onUsage` (defaults to `sandbox.provider ?? 'sandbox'`). */
  provider?: SandboxProviderKind
  /** Override VM template/spec label reported to `onUsage` (defaults to `sandbox.spec ?? 'default'`). */
  spec?: string
  /** Override per-second USD compute rate used to estimate sandbox execution cost. */
  pricingUsdPerSec?: number
  /** Tag emitted sandbox usage events and cost records as QA traffic (`is_qa` / `traffic_class`). */
  isQa?: boolean
  /** Explicit traffic classification (`'production' | 'qa'` or `UsageTrafficClass`). */
  trafficClass?: SandboxTrafficClass
  /** Optional callback invoked after every `bash_exec` with duration and estimated compute cost. */
  onUsage?: (event: SandboxUsageEvent) => void | Promise<void>
}

// ============================================================================
// Cloudflare Native (@cloudflare/sandbox 0.x & 1.0+ Container DO) Types
// ============================================================================

export type CloudflareNativeFileReadOutput =
  | string
  | Uint8Array
  | ReadableStream<Uint8Array>
  | {
      content: string
      encoding?: string
      size?: number
      contentType?: string
      updatedAt?: string
    }

export interface CloudflareNativeListedFile {
  path?: string
  absolutePath?: string
  name?: string
  size?: number
  type?: string
  isDirectory?: boolean
  contentType?: string
  modifiedAt?: string | Date
  updatedAt?: string | Date
}

export interface CloudflareNativeExecHandleLike
  extends Promise<{
    stdout?: string
    stderr?: string
    exitCode?: number
    success?: boolean
    duration?: number
    timedOut?: boolean
  }> {
  pid?: number
  id?: string
  kill?(signal?: string): Promise<unknown> | unknown
  cancel?(): Promise<unknown> | unknown
}

export interface CloudflareNativeSandboxClientLike {
  exec(
    command: string,
    options?: {
      cwd?: string
      env?: Record<string, string>
      timeout?: number
      stdin?: string
      stream?: boolean
      signal?: AbortSignal
      onOutput?: (stream: 'stdout' | 'stderr', data: string) => void
    },
  ): CloudflareNativeExecHandleLike
  kill?(target?: number | string): Promise<unknown> | unknown
  cancel?(target?: number | string): Promise<unknown> | unknown
  killProcess?(pidOrId: number | string): Promise<unknown> | unknown
  execStream?(
    command: string,
    options?: {
      cwd?: string
      env?: Record<string, string>
      timeout?: number
      stdin?: string
    },
  ): Promise<ReadableStream<Uint8Array | string>>
  readFile(
    path: string,
    options?: { encoding?: 'utf-8' | 'utf8' | 'base64' | 'none' },
  ): Promise<CloudflareNativeFileReadOutput>
  writeFile(
    path: string,
    content: string | Uint8Array,
    options?: { encoding?: 'utf-8' | 'utf8' | 'base64' },
  ): Promise<unknown>
  listFiles?(
    path: string,
    options?: { recursive?: boolean; includeHidden?: boolean },
  ): Promise<CloudflareNativeListedFile[] | { files: CloudflareNativeListedFile[] }>
  deleteFile?(path: string): Promise<unknown>
  exists?(path: string): Promise<boolean | { exists: boolean }>
  exposePort?(
    port: number,
    options?: { hostname?: string; name?: string },
  ): Promise<string | { url: string; port?: number }>
  destroy?(): Promise<void>
}

export interface CloudflareContainerExecProcessLike {
  output?(): Promise<{
    stdout?: string | Uint8Array
    stderr?: string | Uint8Array
    exitCode?: number
    code?: number
  }>
  stdout?: ReadableStream<Uint8Array> | string
  stderr?: ReadableStream<Uint8Array> | string
  exitCode?: Promise<number> | number
  kill?(signal?: string): Promise<void> | void
  cancel?(): Promise<void> | void
}

export interface CloudflareContainerLike {
  exec(
    command: string[],
    options?: { cwd?: string; env?: Record<string, string>; stdin?: string },
  ): Promise<CloudflareContainerExecProcessLike>
  destroy?(): Promise<void>
}

export interface CloudflareContainerFilesLike {
  readFile: CloudflareNativeSandboxClientLike['readFile']
  writeFile: CloudflareNativeSandboxClientLike['writeFile']
  listFiles?: CloudflareNativeSandboxClientLike['listFiles']
  deleteFile?: CloudflareNativeSandboxClientLike['deleteFile']
  exists?: CloudflareNativeSandboxClientLike['exists']
}

export type CloudflareNativeSandboxAdapterOptions =
  | {
      sandboxId: string
      /** `@cloudflare/sandbox` client instance (or lazy factory) backed by Cloudflare Containers. */
      sandbox:
        | CloudflareNativeSandboxClientLike
        | (() => Promise<CloudflareNativeSandboxClientLike>)
      workspaceRoot?: string
      knownSecrets?: string[]
    }
  | {
      sandboxId: string
      /** Cloudflare Durable Object native `ctx.container` (Sandbox SDK 1.0+). */
      container: CloudflareContainerLike | (() => Promise<CloudflareContainerLike>)
      /** `@cloudflare/sandbox` `Files` helper instance bound to `ctx.container`. */
      files: CloudflareContainerFilesLike | (() => Promise<CloudflareContainerFilesLike>)
      exposePort?: (port: number, opts?: SandboxExposePortOptions) => Promise<SandboxExposedPort>
      workspaceRoot?: string
      knownSecrets?: string[]
    }

// ============================================================================
// E2B Managed MicroVM Adapter Types (duck-typed for `e2b` / `@e2b/code-interpreter`)
// ============================================================================

export interface E2BCommandResultLike {
  exitCode: number
  stdout: string
  stderr: string
  error?: string
}

export interface E2BSandboxFileEntryLike {
  name: string
  path: string
  type?: string
  size?: number
  modifiedTime?: Date | string
}

export interface E2BCommandHandleLike extends Promise<E2BCommandResultLike> {
  pid?: number
  kill?(): Promise<unknown> | unknown
  cancel?(): Promise<unknown> | unknown
}

export interface E2BSandboxLike {
  readonly sandboxId: string
  commands: {
    run(
      cmd: string,
      opts?: {
        cwd?: string
        envs?: Record<string, string>
        timeoutMs?: number
        stdin?: boolean
        onStdout?: (data: string) => void | Promise<void>
        onStderr?: (data: string) => void | Promise<void>
      },
    ): E2BCommandHandleLike
    kill?(pid: number): Promise<unknown> | unknown
    cancel?(pid: number): Promise<unknown> | unknown
  }
  files: {
    read(
      path: string,
      opts?: { format?: 'text' | 'bytes' | 'blob' | 'stream' },
    ): Promise<string | Uint8Array>
    write(path: string, data: string | ArrayBuffer | Uint8Array): Promise<unknown>
    list(path: string, opts?: { depth?: number }): Promise<E2BSandboxFileEntryLike[]>
    exists(path: string): Promise<boolean>
    getInfo?(path: string): Promise<E2BSandboxFileEntryLike>
    remove(path: string): Promise<void>
  }
  getHost?(port: number): string
  kill(): Promise<unknown>
}

export interface E2BSandboxAdapterOptions {
  /** Pre-created E2B `Sandbox` instance or lazy factory (e.g. `() => Sandbox.create({ apiKey })`). */
  sandbox: E2BSandboxLike | (() => Promise<E2BSandboxLike>)
  /** Logical identifier used before lazy initialization resolves. */
  sandboxId?: string
  /** Workspace root inside the E2B microVM (default: `/workspace`). */
  workspaceRoot?: string
  /** Extra secret strings (e.g. `E2B_API_KEY`) scrubbed from error messages. */
  knownSecrets?: string[]
}

// ============================================================================
// Secret Redaction & Path Helpers
// ============================================================================

/**
 * Redacts literal API keys, auth tokens, env values, Bearer tokens, and secret key-value
 * pairs from upstream error strings so credentials never leak into logs or agent context.
 */
export function redactSandboxSecrets(
  rawText: string,
  secrets: ReadonlyArray<string | undefined> = [],
): string {
  if (!rawText) return rawText
  let sanitized = rawText

  for (const secret of secrets) {
    const trimmed = secret?.trim()
    if (!trimmed || trimmed.length < 4) continue
    sanitized = sanitized.replaceAll(trimmed, '[REDACTED]')
    const urlEncoded = encodeURIComponent(trimmed)
    if (urlEncoded !== trimmed) {
      sanitized = sanitized.replaceAll(urlEncoded, '[REDACTED]')
    }
  }

  sanitized = sanitized
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(api[_-]?key|auth[_-]?token|access[_-]?token|token|secret|password|authorization)\s*([:=])\s*["']?[^\s"',;&]+["']?/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|e2b_[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')

  return sanitized
}

function normalizePosixWorkspaceRoot(rawRoot?: string): string {
  const cleaned = (rawRoot ?? DEFAULT_WORKSPACE_ROOT)
    .trim()
    .replaceAll('\\', '/')
    .replace(/\/+$/, '')
  if (!cleaned.startsWith('/') || cleaned.length <= 1) {
    return DEFAULT_WORKSPACE_ROOT
  }
  return cleaned
}

function resolveContainerPosixPath(
  rawPath: string,
  workspaceRoot: string,
  allowEmpty = false,
): { normalized: string; posixPath: string } {
  const normalized = normalizeWorkspacePath(rawPath, {
    allowEmpty,
    workspaceRoot,
  })
  const posixPath = normalized ? `${workspaceRoot}/${normalized}` : workspaceRoot
  return { normalized, posixPath }
}

function resolveContainerCwd(rawCwd: string | undefined, workspaceRoot: string): string {
  if (!rawCwd || !rawCwd.trim()) return workspaceRoot
  const { posixPath } = resolveContainerPosixPath(rawCwd, workspaceRoot, true)
  return posixPath
}

function stripWorkspaceRootPrefix(rawEntryPath: string, workspaceRoot: string): string | null {
  const unified = rawEntryPath.trim().replaceAll('\\', '/')
  if (!unified) return null
  try {
    return normalizeWorkspacePath(unified, { workspaceRoot })
  } catch {
    return null
  }
}

function linkAbortSignal(source: AbortSignal | undefined, controller: AbortController): () => void {
  if (!source) return () => undefined
  if (source.aborted) {
    controller.abort()
    return () => undefined
  }
  const onAbort = () => controller.abort()
  source.addEventListener('abort', onAbort, { once: true })
  return () => source.removeEventListener('abort', onAbort)
}

function shellSingleQuote(arg: string): string {
  if (arg.includes('\0')) {
    throw new AisaasError('VALIDATION_ERROR', 'Null bytes are forbidden in sandbox shell arguments')
  }
  return `'${arg.replaceAll("'", "'\\''")}'`
}

function buildStdioCommandLine(config: SandboxStdioMcpServerConfig): string {
  const cmd = config.command?.trim()
  if (!cmd) {
    throw new AisaasError('VALIDATION_ERROR', 'bridgeStdioMcp requires a non-empty command')
  }
  if (cmd.includes('\0')) {
    throw new AisaasError('VALIDATION_ERROR', 'Null bytes are forbidden in bridgeStdioMcp command')
  }
  if (config.args === undefined) {
    return cmd
  }
  return [shellSingleQuote(cmd), ...config.args.map((a) => shellSingleQuote(a))].join(' ')
}

function createSharedStdioMcpBridge(
  execFn: (command: string, opts?: SandboxExecOptions) => Promise<SandboxExecResult>,
): (serverConfig: SandboxStdioMcpServerConfig) => McpClient {
  return (serverConfig: SandboxStdioMcpServerConfig): McpClient => {
    const serverName = serverConfig.name?.trim()
    if (!serverName) {
      throw new AisaasError('VALIDATION_ERROR', 'bridgeStdioMcp serverConfig.name is required')
    }
    const commandLine = buildStdioCommandLine(serverConfig)
    let rpcId = 0

    const invokeStdioRpc = async <TResult = unknown>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      rpcId += 1
      const currentId = rpcId
      const stdinPayload = `${JSON.stringify({
        jsonrpc: '2.0',
        id: currentId,
        method,
        ...(params !== undefined ? { params } : {}),
      })}\n`

      const execRes = await execFn(commandLine, {
        cwd: serverConfig.cwd,
        env: serverConfig.env,
        timeoutMs: serverConfig.timeoutMs ?? 15_000,
        stdin: stdinPayload,
      })

      if (execRes.timedOut) {
        throw new McpClientError({
          code: 'MCP_TIMEOUT',
          server: serverName,
          message: `Sandbox stdio MCP "${method}" timed out after ${execRes.durationMs}ms`,
          retryable: true,
        })
      }

      const lines = execRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)

      interface StdioRpcEnvelope {
        id?: unknown
        result?: unknown
        error?: { code?: number; message?: string }
      }

      let matchedEnvelope: StdioRpcEnvelope | null = null
      let fallbackEnvelope: StdioRpcEnvelope | null = null

      for (const line of lines) {
        if (!line.startsWith('{')) continue
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>
          if ('result' in parsed || 'error' in parsed) {
            const candidate = parsed as unknown as StdioRpcEnvelope
            fallbackEnvelope = candidate
            if (parsed.id === currentId || String(parsed.id) === String(currentId)) {
              matchedEnvelope = candidate
              break
            }
          }
        } catch {
          // skip non-JSON stdout lines
        }
      }

      const envelope = matchedEnvelope ?? fallbackEnvelope
      if (!envelope) {
        if (execRes.exitCode !== 0) {
          throw new McpClientError({
            code: 'MCP_RPC_ERROR',
            server: serverName,
            message: `Sandbox stdio MCP process exited with code ${execRes.exitCode}: ${execRes.stderr.slice(0, 200) || 'no JSON-RPC output'}`,
            retryable: false,
          })
        }
        throw new McpClientError({
          code: 'MCP_PARSE_ERROR',
          server: serverName,
          message: `Sandbox stdio MCP "${method}" produced no valid JSON-RPC response on stdout`,
          retryable: false,
        })
      }

      if (envelope.error) {
        throw new McpClientError({
          code: 'MCP_RPC_ERROR',
          server: serverName,
          rpcCode: envelope.error.code,
          message:
            envelope.error.message ||
            `Sandbox stdio MCP JSON-RPC error (${String(envelope.error.code ?? 'unknown')})`,
          retryable: false,
        })
      }

      return envelope.result as TResult
    }

    return {
      name: serverName,
      sessionId: null,

      async initialize(): Promise<McpInitializeResult> {
        const res = await invokeStdioRpc<{
          protocolVersion?: string
          capabilities?: Record<string, unknown>
          serverInfo?: { name: string; version?: string }
          instructions?: string
        }>('initialize', {
          protocolVersion: DEFAULT_MCP_STDIO_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: '@aisaaskit/kit-sandbox', version: '0.3.8' },
        })
        return {
          protocolVersion: res?.protocolVersion ?? DEFAULT_MCP_STDIO_PROTOCOL_VERSION,
          capabilities: res?.capabilities ?? {},
          ...(res?.serverInfo ? { serverInfo: res.serverInfo } : {}),
          ...(res?.instructions ? { instructions: res.instructions } : {}),
        }
      },

      async listTools(): Promise<McpToolInfo[]> {
        const res = await invokeStdioRpc<{ tools?: McpToolInfo[] }>('tools/list', {})
        return Array.isArray(res?.tools) ? res.tools : []
      },

      async callTool(
        name: string,
        args: Record<string, unknown> = {},
      ): Promise<McpCallToolResult> {
        try {
          const raw = await invokeStdioRpc('tools/call', { name, arguments: args })
          return normalizeMcpCallToolResult(serverName, raw)
        } catch (err) {
          return wrapMcpCallToolFailure(serverName, err)
        }
      },

      async listResources(): Promise<McpResourceInfo[]> {
        const res = await invokeStdioRpc<{ resources?: McpResourceInfo[] }>('resources/list', {})
        return Array.isArray(res?.resources) ? res.resources : []
      },

      async readResource(uri: string): Promise<McpResourceContents[]> {
        const res = await invokeStdioRpc<{ contents?: McpResourceContents[] }>('resources/read', {
          uri,
        })
        return Array.isArray(res?.contents) ? res.contents : []
      },

      async close(): Promise<void> {
        // Stateless per-call stdio bridge requires no persistent daemon teardown
      },
    }
  }
}

function createSharedSyncToR2(
  fs: AgentWorkspaceFS,
  workspaceRoot: string,
): (opts: SandboxSyncToR2Options) => Promise<{ syncedFiles: string[] }> {
  return async (opts: SandboxSyncToR2Options): Promise<{ syncedFiles: string[] }> => {
    const r2Fs = createR2WorkspaceFS({
      storage: opts.storage,
      ownerId: opts.ownerId,
      prefix: opts.prefix,
    })

    const targetPaths =
      opts.paths && opts.paths.length > 0
        ? opts.paths.map((p) => normalizeWorkspacePath(p, { workspaceRoot }))
        : (await fs.list()).map((entry) => entry.path)

    const uniqueSorted = [...new Set(targetPaths)].sort()
    const syncedFiles: string[] = []

    for (const relPath of uniqueSorted) {
      const stat = await fs.stat(relPath)
      const bytes = fs.readBytes ? await fs.readBytes(relPath) : null
      if (bytes !== null) {
        await r2Fs.write(relPath, bytes, { contentType: stat?.contentType })
      } else {
        const file = await fs.read(relPath)
        await r2Fs.write(relPath, file.content, { contentType: stat?.contentType })
      }
      syncedFiles.push(relPath)
    }

    return { syncedFiles }
  }
}

function isNotFoundLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; status?: unknown; name?: unknown; message?: unknown }
  if (rec.status === 404 || rec.code === 'ENOENT' || rec.code === 'NOT_FOUND' || rec.name === 'NotFoundError') {
    return true
  }
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : ''
  return (
    msg.includes('enoent') ||
    msg.includes('no such file') ||
    msg.includes('not found') ||
    msg.includes('does not exist')
  )
}

function toIsoTimestamp(value: string | Date | undefined): string | undefined {
  if (!value) return undefined
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

async function readStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function wrapCommandWithStdinBase64(command: string, stdin: string): string {
  const encoded = bytesToBase64(encoder.encode(stdin))
  return `printf '%s' ${shellSingleQuote(encoded)} | base64 -d | /bin/sh -c ${shellSingleQuote(command)}`
}

// ============================================================================
// Shared Sandbox Transport Engine (Cloudflare DO Binding & Generic HTTP Gateway)
// ============================================================================

interface SandboxRpcTransport {
  sandboxId: string
  workspaceRoot: string
  knownSecrets: string[]
  provider: SandboxProviderKind
  spec?: string
  request(
    endpoint: string,
    body?: Record<string, unknown>,
    extraSecrets?: ReadonlyArray<string | undefined>,
    timeoutMs?: number,
    externalSignal?: AbortSignal,
  ): Promise<Response>
}

interface RawExecTerminalPayload {
  ok?: unknown
  status?: unknown
  exitCode?: unknown
  stdout?: unknown
  stderr?: unknown
  durationMs?: unknown
  timedOut?: unknown
  timeout?: unknown
  cancelled?: unknown
  canceled?: unknown
  truncated?: unknown
  stdoutTruncated?: unknown
  stderrTruncated?: unknown
  signal?: unknown
  error?: unknown
}

function normalizeExecTerminalResult(params: {
  raw: RawExecTerminalPayload | null
  stdout: string
  stderr: string
  fallbackDurationMs: number
  clientStdoutTruncated?: boolean
  clientStderrTruncated?: boolean
  abortedByClient?: boolean
  missingTerminalEvent?: boolean
  duplicateTerminalEvents?: boolean
  protocolError?: string
  streamError?: string
}): SandboxExecResult {
  const { raw, stdout, stderr, fallbackDurationMs } = params
  const durationMs =
    raw && typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? raw.durationMs
      : Math.max(0, fallbackDurationMs)

  const stdoutTruncated = Boolean(raw?.stdoutTruncated) || Boolean(params.clientStdoutTruncated)
  const stderrTruncated = Boolean(raw?.stderrTruncated) || Boolean(params.clientStderrTruncated)
  const truncated = Boolean(raw?.truncated) || stdoutTruncated || stderrTruncated

  if (params.abortedByClient) {
    return {
      ok: false,
      status: 'canceled',
      exitCode: null,
      stdout,
      stderr,
      durationMs,
      timedOut: false,
      cancelled: true,
      canceled: true,
      truncated,
      stdoutTruncated,
      stderrTruncated,
    }
  }

  if (params.duplicateTerminalEvents) {
    return {
      ok: false,
      status: 'protocol_error',
      exitCode: null,
      stdout,
      stderr,
      durationMs,
      timedOut: false,
      cancelled: false,
      canceled: false,
      truncated,
      stdoutTruncated,
      stderrTruncated,
      error: params.protocolError ?? 'Sandbox /exec/stream received duplicate terminal frames',
    }
  }

  if (params.protocolError) {
    return {
      ok: false,
      status: 'protocol_error',
      exitCode: null,
      stdout,
      stderr,
      durationMs,
      timedOut: false,
      cancelled: false,
      canceled: false,
      truncated,
      stdoutTruncated,
      stderrTruncated,
      error: params.protocolError,
    }
  }

  if (params.missingTerminalEvent || !raw) {
    return {
      ok: false,
      status: 'incomplete',
      exitCode: null,
      stdout,
      stderr,
      durationMs,
      timedOut: false,
      cancelled: false,
      canceled: false,
      truncated,
      stdoutTruncated,
      stderrTruncated,
      error: params.streamError ?? 'Sandbox exec ended without a terminal exit state',
    }
  }

  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : ''
  const rawTimedOut = Boolean(raw.timedOut ?? raw.timeout) || rawStatus === 'timed_out'
  const rawCancelled =
    Boolean(raw.cancelled ?? raw.canceled) ||
    rawStatus === 'canceled' ||
    rawStatus === 'cancelled'
  const rawExitCode =
    typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode) ? raw.exitCode : null
  const rawError = typeof raw.error === 'string' && raw.error.trim().length > 0 ? raw.error : undefined

  if (rawStatus === 'protocol_error' || rawStatus === 'incomplete') {
    return {
      ok: false,
      status: rawStatus,
      exitCode: null,
      stdout,
      stderr,
      durationMs,
      timedOut: rawTimedOut,
      cancelled: rawCancelled,
      canceled: rawCancelled,
      truncated,
      stdoutTruncated,
      stderrTruncated,
      error: rawError ?? `Sandbox reported ${rawStatus} terminal state`,
    }
  }

  if (rawTimedOut) {
    return {
      ok: false,
      status: 'timed_out',
      exitCode: rawExitCode,
      stdout,
      stderr,
      durationMs,
      timedOut: true,
      cancelled: false,
      canceled: false,
      truncated,
      stdoutTruncated,
      stderrTruncated,
      ...(rawError ? { error: rawError } : {}),
    }
  }

  if (rawCancelled) {
    return {
      ok: false,
      status: 'canceled',
      exitCode: rawExitCode,
      stdout,
      stderr,
      durationMs,
      timedOut: false,
      cancelled: true,
      canceled: true,
      truncated,
      stdoutTruncated,
      stderrTruncated,
      ...(rawError ? { error: rawError } : {}),
    }
  }

  if (rawExitCode === null) {
    if (rawStatus === 'failed') {
      const sig = typeof raw.signal === 'string' && raw.signal.trim().length > 0 ? raw.signal : undefined
      return {
        ok: false,
        status: 'failed',
        exitCode: null,
        stdout,
        stderr,
        durationMs,
        timedOut: false,
        cancelled: false,
        canceled: false,
        truncated,
        stdoutTruncated,
        stderrTruncated,
        error: rawError ?? (sig ? `Sandbox process terminated by signal ${sig}` : 'Sandbox process failed without numeric exitCode'),
      }
    }
    return {
      ok: false,
      status: 'protocol_error',
      exitCode: null,
      stdout,
      stderr,
      durationMs,
      timedOut: false,
      cancelled: false,
      canceled: false,
      truncated,
      stdoutTruncated,
      stderrTruncated,
      error: rawError ?? 'Sandbox exec response missing valid numeric exitCode',
    }
  }

  const explicitFailed = rawStatus === 'failed' || raw.ok === false
  const status: SandboxExecTerminalStatus =
    rawExitCode === 0 && !explicitFailed ? 'completed' : 'failed'
  const ok = status === 'completed' && rawExitCode === 0

  return {
    ok,
    status,
    exitCode: rawExitCode,
    stdout,
    stderr,
    durationMs,
    timedOut: false,
    cancelled: false,
    canceled: false,
    truncated,
    stdoutTruncated,
    stderrTruncated,
    ...(rawError ? { error: rawError } : {}),
  }
}

function createSandboxFromTransport(transport: SandboxRpcTransport): SandboxAdapter {
  const { sandboxId, workspaceRoot } = transport

  const readRawFile = async (
    normalizedPath: string,
    posixPath: string,
    encoding?: 'base64',
  ): Promise<{
    content: string
    size: number
    contentType?: string
    updatedAt?: string
    /** Raw bytes, only set when the runner honoured `encoding: 'base64'`. */
    bytes?: Uint8Array
  }> => {
    const res = await transport.request('/files/read', {
      sandboxId,
      path: posixPath,
      ...(encoding ? { encoding } : {}),
    })

    if (res.status === 404) {
      throw new AisaasError('NOT_FOUND', `Sandbox file not found: "${normalizedPath}"`)
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(
          `Sandbox /files/read failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
          transport.knownSecrets,
        ),
        { status: res.status },
      )
    }

    const headerCt = (res.headers.get('content-type') ?? '').toLowerCase()
    const rawText = await res.text()

    if (headerCt.includes('application/json')) {
      const parsed = JSON.parse(rawText) as {
        exists?: boolean
        content?: string
        size?: number
        contentType?: string
        updatedAt?: string
        encoding?: string
      }
      if (parsed.exists === false || typeof parsed.content !== 'string') {
        throw new AisaasError('NOT_FOUND', `Sandbox file not found: "${normalizedPath}"`)
      }
      if (parsed.encoding === 'base64') {
        const bytes = base64ToBytes(parsed.content)
        return {
          content: parsed.content,
          size: parsed.size ?? bytes.byteLength,
          contentType: parsed.contentType,
          updatedAt: parsed.updatedAt,
          bytes,
        }
      }
      const size = parsed.size ?? encoder.encode(parsed.content).byteLength
      return {
        content: parsed.content,
        size,
        contentType: parsed.contentType,
        updatedAt: parsed.updatedAt,
      }
    }

    return {
      content: rawText,
      size: encoder.encode(rawText).byteLength,
      contentType: headerCt || 'text/plain; charset=utf-8',
    }
  }

  const fs: AgentWorkspaceFS = {
    async read(path: string, opts?: WorkspaceReadOptions): Promise<WorkspaceReadResult> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const file = await readRawFile(normalized, posixPath)
      return paginateWorkspaceContent(
        normalized,
        file.content,
        file.size,
        opts,
        file.updatedAt,
      )
    },

    async write(
      path: string,
      content: string | Uint8Array,
      opts?: WorkspaceWriteOptions,
    ): Promise<WorkspaceFileStat> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      // Valid UTF-8 bytes stay on the utf8 path (works with old runners); anything else
      // (png/pdf/zip/xlsx...) is sent as base64 so the runner writes the raw bytes.
      const textContent = typeof content === 'string' ? content : tryDecodeUtf8(content)
      const byteLength =
        typeof content === 'string'
          ? encoder.encode(content).byteLength
          : content.byteLength
      const contentType = opts?.contentType ?? 'text/plain; charset=utf-8'

      const res = await transport.request('/files/write', {
        sandboxId,
        path: posixPath,
        ...(textContent !== null
          ? { content: textContent }
          : { content: bytesToBase64(content as Uint8Array), encoding: 'base64' }),
        contentType,
      })

      if (!res.ok) {
        const errBody = await res.text().catch(() => '')
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(
            `Sandbox /files/write failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
            transport.knownSecrets,
          ),
          { status: res.status },
        )
      }

      let serverMeta: { size?: number; updatedAt?: string; contentType?: string } = {}
      const rawBody = await res.text().catch(() => '')
      if (rawBody.trim().startsWith('{')) {
        try {
          serverMeta = JSON.parse(rawBody) as typeof serverMeta
        } catch {
          serverMeta = {}
        }
      }

      return {
        path: normalized,
        size: serverMeta.size ?? byteLength,
        contentType: serverMeta.contentType ?? contentType,
        updatedAt: serverMeta.updatedAt ?? new Date().toISOString(),
      }
    },

    async readBytes(path: string): Promise<Uint8Array | null> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      try {
        const file = await readRawFile(normalized, posixPath, 'base64')
        // Old runners ignore `encoding` and return utf8 text.
        return file.bytes ?? encoder.encode(file.content)
      } catch (err) {
        if (err instanceof AisaasError && err.code === 'NOT_FOUND') return null
        throw err
      }
    },

    async edit(
      path: string,
      edits: ReadonlyArray<WorkspaceFileEdit>,
    ): Promise<WorkspaceEditResult> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const existing = await readRawFile(normalized, posixPath, 'base64')
      const cleanOriginal =
        existing.bytes !== undefined
          ? tryDecodeCleanUtf8WithoutNull(existing.bytes)
          : existing.content.includes('\0') || existing.content.includes('\uFFFD')
            ? null
            : existing.content
      if (cleanOriginal === null) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Cannot apply text edits to binary sandbox file "${normalized}"`,
        )
      }
      const { content: updated, replacements } = applyAtomicFileEdits(
        normalized,
        cleanOriginal,
        edits,
      )
      const stat = await fs.write(normalized, updated, {
        contentType: existing.contentType,
      })
      return {
        path: normalized,
        appliedEdits: edits.length,
        replacements,
        size: stat.size,
        totalLines: countWorkspaceLines(updated),
        updatedAt: stat.updatedAt ?? new Date().toISOString(),
      }
    },

    async list(dirPath?: string, opts?: WorkspaceListOptions): Promise<WorkspaceFileStat[]> {
      const { normalized: normalizedDir, posixPath } = resolveContainerPosixPath(
        dirPath ?? '',
        workspaceRoot,
        true,
      )
      const recursive = opts?.recursive ?? true

      const res = await transport.request('/files/list', {
        sandboxId,
        path: posixPath,
        recursive,
      })

      if (res.status === 404) return []
      if (!res.ok) {
        const errBody = await res.text().catch(() => '')
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(
            `Sandbox /files/list failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
            transport.knownSecrets,
          ),
          { status: res.status },
        )
      }

      const payload = (await res.json()) as
        | Array<{
            path: string
            size?: number
            contentType?: string
            updatedAt?: string
            type?: string
          }>
        | {
            files?: Array<{
              path: string
              size?: number
              contentType?: string
              updatedAt?: string
              type?: string
            }>
          }

      const rawEntries = Array.isArray(payload) ? payload : (payload.files ?? [])
      const out: WorkspaceFileStat[] = []

      for (const item of rawEntries) {
        if (!item || typeof item.path !== 'string' || item.type === 'directory') continue
        const rel = stripWorkspaceRootPrefix(item.path, workspaceRoot)
        if (!rel) continue
        if (normalizedDir && !rel.startsWith(`${normalizedDir}/`)) continue
        if (!recursive) {
          const sub = normalizedDir ? rel.slice(normalizedDir.length + 1) : rel
          if (sub.includes('/')) continue
        }
        out.push({
          path: rel,
          size: Number(item.size ?? 0),
          ...(item.contentType ? { contentType: item.contentType } : {}),
          ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
        })
      }

      return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    },

    async stat(path: string): Promise<WorkspaceFileStat | null> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const res = await transport.request('/files/stat', {
        sandboxId,
        path: posixPath,
      })

      if (res.status === 404) return null
      if (!res.ok) {
        const errBody = await res.text().catch(() => '')
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(
            `Sandbox /files/stat failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
            transport.knownSecrets,
          ),
          { status: res.status },
        )
      }

      const parsed = (await res.json()) as {
        exists?: boolean
        size?: number
        contentType?: string
        updatedAt?: string
      }
      if (parsed.exists === false) return null

      return {
        path: normalized,
        size: Number(parsed.size ?? 0),
        ...(parsed.contentType ? { contentType: parsed.contentType } : {}),
        ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
      }
    },

    async delete(path: string): Promise<boolean> {
      const { posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const res = await transport.request('/files/delete', {
        sandboxId,
        path: posixPath,
      })

      if (res.status === 404) return false
      if (!res.ok) {
        const errBody = await res.text().catch(() => '')
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(
            `Sandbox /files/delete failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
            transport.knownSecrets,
          ),
          { status: res.status },
        )
      }

      const text = await res.text().catch(() => '')
      if (text.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(text) as { deleted?: boolean }
          if (typeof parsed.deleted === 'boolean') return parsed.deleted
        } catch {
          // treat 200 OK as deleted
        }
      }
      return true
    },
  }

  const exec = async (
    command: string,
    opts?: SandboxExecOptions,
  ): Promise<SandboxExecResult> => {
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Sandbox exec requires a non-empty command')
    }
    if (command.includes('\0')) {
      throw new AisaasError('VALIDATION_ERROR', 'Null bytes are forbidden in sandbox commands')
    }

    const cwd = resolveContainerCwd(opts?.cwd, workspaceRoot)
    const timeoutMs = Math.max(1, Math.floor(opts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
    const envSecrets = opts?.env ? Object.values(opts.env) : []
    const startedAt = Date.now()

    const res = await transport.request(
      '/exec',
      {
        sandboxId,
        command,
        cwd,
        ...(opts?.env ? { env: opts.env } : {}),
        timeoutMs,
        ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
        ...(opts?.network !== undefined ? { network: opts.network } : {}),
      },
      envSecrets,
      timeoutMs + 5_000,
    )

    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(
          `Sandbox /exec failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
          [...transport.knownSecrets, ...envSecrets],
        ),
        { status: res.status },
      )
    }

    let parsedRaw: unknown
    try {
      parsedRaw = await res.json()
    } catch {
      return normalizeExecTerminalResult({
        raw: null,
        stdout: '',
        stderr: '',
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
        protocolError: 'Sandbox /exec returned malformed JSON response',
      })
    }

    const elapsed = Math.max(0, Date.now() - startedAt)
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return normalizeExecTerminalResult({
        raw: null,
        stdout: '',
        stderr: '',
        fallbackDurationMs: elapsed,
        protocolError: 'Sandbox /exec response must be a JSON object',
      })
    }

    const parsed = parsedRaw as RawExecTerminalPayload
    return normalizeExecTerminalResult({
      raw: parsed,
      stdout: typeof parsed.stdout === 'string' ? parsed.stdout : '',
      stderr: typeof parsed.stderr === 'string' ? parsed.stderr : '',
      fallbackDurationMs: elapsed,
    })
  }

  const execStream = async (
    command: string,
    opts?: SandboxExecStreamOptions,
  ): Promise<SandboxExecResult> => {
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Sandbox exec requires a non-empty command')
    }
    if (command.includes('\0')) {
      throw new AisaasError('VALIDATION_ERROR', 'Null bytes are forbidden in sandbox commands')
    }
    const signal = opts?.signal
    const startedAt = Date.now()
    const cancelledResult = (
      stdout = '',
      stderr = '',
      clientStdoutTruncated = false,
      clientStderrTruncated = false,
    ): SandboxExecResult =>
      normalizeExecTerminalResult({
        raw: null,
        stdout,
        stderr,
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
        clientStdoutTruncated,
        clientStderrTruncated,
        abortedByClient: true,
      })
    if (signal?.aborted) return cancelledResult()

    const cwd = resolveContainerCwd(opts?.cwd, workspaceRoot)
    const timeoutMs = Math.max(1, Math.floor(opts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
    const envSecrets = opts?.env ? Object.values(opts.env) : []

    let res: Response
    try {
      res = await transport.request(
        '/exec/stream',
        {
          sandboxId,
          command,
          cwd,
          ...(opts?.env ? { env: opts.env } : {}),
          timeoutMs,
          ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
          ...(opts?.network !== undefined ? { network: opts.network } : {}),
        },
        envSecrets,
        timeoutMs + 5_000,
        signal,
      )
    } catch (err) {
      if (signal?.aborted) return cancelledResult()
      throw err
    }

    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined)
      const fallback = await exec(command, opts)
      if (fallback.stdout) opts?.onStdout?.(fallback.stdout)
      if (fallback.stderr) opts?.onStderr?.(fallback.stderr)
      return fallback
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(
          `Sandbox /exec/stream failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
          [...transport.knownSecrets, ...envSecrets],
        ),
        { status: res.status },
      )
    }

    const streamCt = (res.headers.get('content-type') ?? '').toLowerCase()
    if (!streamCt.includes('text/event-stream') && streamCt.includes('json')) {
      // Gateway answered with a buffered `/exec`-style JSON result: emit once.
      let parsedRaw: unknown
      try {
        parsedRaw = await res.json()
      } catch {
        return normalizeExecTerminalResult({
          raw: null,
          stdout: '',
          stderr: '',
          fallbackDurationMs: Math.max(0, Date.now() - startedAt),
          protocolError: 'Sandbox /exec/stream returned malformed JSON response',
        })
      }
      if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
        return normalizeExecTerminalResult({
          raw: null,
          stdout: '',
          stderr: '',
          fallbackDurationMs: Math.max(0, Date.now() - startedAt),
          protocolError: 'Sandbox /exec/stream JSON response must be an object',
        })
      }
      const parsed = parsedRaw as RawExecTerminalPayload
      const whole = normalizeExecTerminalResult({
        raw: parsed,
        stdout: typeof parsed.stdout === 'string' ? parsed.stdout : '',
        stderr: typeof parsed.stderr === 'string' ? parsed.stderr : '',
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
      })
      if (whole.stdout) opts?.onStdout?.(whole.stdout)
      if (whole.stderr) opts?.onStderr?.(whole.stderr)
      return whole
    }

    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let clientStdoutTruncated = false
    let clientStderrTruncated = false
    const maxBufferBytes = Math.max(
      1,
      Math.floor(opts?.maxBufferBytes ?? DEFAULT_MAX_STREAM_BUFFER_BYTES),
    )
    let exitPayload: RawExecTerminalPayload | null = null
    let terminalFrameCount = 0
    let duplicateTerminalEvents = false
    let protocolError: string | undefined
    let errorFramePayload: RawExecTerminalPayload | null = null
    let streamReadError: string | undefined

    const appendBounded = (
      current: string,
      currentBytes: number,
      chunk: string,
    ): { text: string; bytes: number; truncated: boolean } => {
      if (currentBytes >= maxBufferBytes) {
        return { text: current, bytes: currentBytes, truncated: true }
      }
      const remaining = maxBufferBytes - currentBytes
      const chunkBytes = encoder.encode(chunk)
      if (chunkBytes.byteLength <= remaining) {
        return {
          text: current + chunk,
          bytes: currentBytes + chunkBytes.byteLength,
          truncated: false,
        }
      }
      const truncatedText = new TextDecoder('utf-8', { fatal: false }).decode(
        chunkBytes.subarray(0, remaining),
      )
      return { text: current + truncatedText, bytes: maxBufferBytes, truncated: true }
    }

    const handleFrame = (eventName: string, data: string): void => {
      let parsed: Record<string, unknown>
      try {
        const raw = JSON.parse(data) as unknown
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          if (eventName === 'exit' || eventName === 'error') {
            terminalFrameCount += 1
            if (terminalFrameCount > 1) duplicateTerminalEvents = true
            protocolError = `Sandbox /exec/stream received non-object "${eventName}" frame`
          }
          return
        }
        parsed = raw as Record<string, unknown>
      } catch {
        if (eventName === 'exit' || eventName === 'error') {
          terminalFrameCount += 1
          if (terminalFrameCount > 1) duplicateTerminalEvents = true
          protocolError = `Sandbox /exec/stream received malformed JSON in "${eventName}" frame`
        }
        return
      }
      if (eventName === 'stdout' || eventName === 'stderr') {
        const chunk = typeof parsed.chunk === 'string' ? parsed.chunk : ''
        if (!chunk) return
        if (eventName === 'stdout') {
          const next = appendBounded(stdout, stdoutBytes, chunk)
          stdout = next.text
          stdoutBytes = next.bytes
          if (next.truncated) clientStdoutTruncated = true
          opts?.onStdout?.(chunk)
        } else {
          const next = appendBounded(stderr, stderrBytes, chunk)
          stderr = next.text
          stderrBytes = next.bytes
          if (next.truncated) clientStderrTruncated = true
          opts?.onStderr?.(chunk)
        }
      } else if (eventName === 'exit') {
        terminalFrameCount += 1
        if (terminalFrameCount > 1) {
          duplicateTerminalEvents = true
          protocolError = 'Sandbox /exec/stream received duplicate terminal exit frames'
          return
        }
        exitPayload = parsed as RawExecTerminalPayload
      } else if (eventName === 'error') {
        terminalFrameCount += 1
        if (terminalFrameCount > 1) {
          duplicateTerminalEvents = true
          protocolError = 'Sandbox /exec/stream received conflicting terminal error frame'
          return
        }
        errorFramePayload = {
          ...(parsed as RawExecTerminalPayload),
          status:
            typeof parsed.status === 'string' && parsed.status.trim().length > 0
              ? parsed.status
              : 'failed',
          ok: false,
          exitCode: null,
        }
      }
    }

    const body = res.body
    if (body) {
      const reader = body.getReader()
      const streamDecoder = new TextDecoder('utf-8')
      const onStreamAbort = () => {
        void reader.cancel().catch(() => undefined)
      }
      if (signal) {
        if (signal.aborted) {
          onStreamAbort()
        } else {
          signal.addEventListener('abort', onStreamAbort, { once: true })
        }
      }
      let buffer = ''
      let eventName = 'message'
      let dataLines: string[] = []
      const processLine = (rawLine: string): void => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (line === '') {
          if (dataLines.length > 0) handleFrame(eventName, dataLines.join('\n'))
          eventName = 'message'
          dataLines = []
        } else if (line.startsWith(':')) {
          // SSE comment / keep-alive ping
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5))
        }
      }
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) {
            buffer += streamDecoder.decode()
            break
          }
          buffer += streamDecoder.decode(value, { stream: true })
          let idx = buffer.indexOf('\n')
          while (idx !== -1) {
            processLine(buffer.slice(0, idx))
            buffer = buffer.slice(idx + 1)
            idx = buffer.indexOf('\n')
          }
        }
        if (buffer.length > 0) processLine(buffer)
        processLine('')
      } catch (err) {
        if (signal?.aborted) {
          return cancelledResult(stdout, stderr, clientStdoutTruncated, clientStderrTruncated)
        }
        streamReadError = redactSandboxSecrets(
          `Sandbox /exec/stream interrupted: ${err instanceof Error ? err.message : String(err)}`,
          [...transport.knownSecrets, ...envSecrets],
        )
      } finally {
        signal?.removeEventListener('abort', onStreamAbort)
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
      }
    }

    if (signal?.aborted) {
      return cancelledResult(stdout, stderr, clientStdoutTruncated, clientStderrTruncated)
    }

    if (duplicateTerminalEvents || protocolError) {
      return normalizeExecTerminalResult({
        raw: exitPayload ?? errorFramePayload,
        stdout,
        stderr,
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
        clientStdoutTruncated,
        clientStderrTruncated,
        duplicateTerminalEvents,
        protocolError,
      })
    }

    const terminalRaw = exitPayload ?? errorFramePayload
    if (!terminalRaw) {
      return normalizeExecTerminalResult({
        raw: null,
        stdout,
        stderr,
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
        clientStdoutTruncated,
        clientStderrTruncated,
        missingTerminalEvent: true,
        streamError: streamReadError ?? 'Sandbox /exec/stream ended without an exit event',
      })
    }

    if (streamReadError) {
      return normalizeExecTerminalResult({
        raw: null,
        stdout,
        stderr,
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
        clientStdoutTruncated,
        clientStderrTruncated,
        missingTerminalEvent: true,
        streamError: streamReadError,
      })
    }

    return normalizeExecTerminalResult({
      raw: terminalRaw,
      stdout,
      stderr,
      fallbackDurationMs: Math.max(0, Date.now() - startedAt),
      clientStdoutTruncated,
      clientStderrTruncated,
    })
  }

  const exposePort = async (
    port: number,
    opts?: SandboxExposePortOptions,
  ): Promise<SandboxExposedPort> => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid sandbox port "${String(port)}": must be an integer between 1 and 65535`,
      )
    }

    const res = await transport.request('/ports/expose', {
      sandboxId,
      port,
      ...(opts?.hostname ? { hostname: opts.hostname } : {}),
    })

    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(
          `Sandbox /ports/expose failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
          transport.knownSecrets,
        ),
        { status: res.status },
      )
    }

    const parsed = (await res.json()) as { url?: string; port?: number }
    if (!parsed.url) {
      throw new AisaasError('INTERNAL_ERROR', 'Sandbox /ports/expose did not return a preview URL')
    }
    return {
      url: parsed.url,
      port: parsed.port ?? port,
    }
  }

  /**
   * Backs up container workspace artifacts to Cloudflare R2 / S3 storage FROM THE HOST
   * without ever injecting R2 credentials or write tokens into the sandbox container.
   */
  const syncToR2 = async (
    opts: SandboxSyncToR2Options,
  ): Promise<{ syncedFiles: string[] }> => {
    const r2Fs = createR2WorkspaceFS({
      storage: opts.storage,
      ownerId: opts.ownerId,
      prefix: opts.prefix,
    })

    const targetPaths =
      opts.paths && opts.paths.length > 0
        ? opts.paths.map((p) => normalizeWorkspacePath(p, { workspaceRoot }))
        : (await fs.list()).map((entry) => entry.path)

    const uniqueSorted = [...new Set(targetPaths)].sort()
    const syncedFiles: string[] = []

    for (const relPath of uniqueSorted) {
      const posixPath = `${workspaceRoot}/${relPath}`
      const raw = await readRawFile(relPath, posixPath, 'base64')
      await r2Fs.write(relPath, raw.bytes ?? raw.content, {
        contentType: raw.contentType,
      })
      syncedFiles.push(relPath)
    }

    return { syncedFiles }
  }

  const bridgeStdioMcp = createSharedStdioMcpBridge(exec)

  const destroy = async (): Promise<void> => {
    const res = await transport.request('/destroy', { sandboxId })
    if (!res.ok && res.status !== 404) {
      const errBody = await res.text().catch(() => '')
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(
          `Sandbox /destroy failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
          transport.knownSecrets,
        ),
        { status: res.status },
      )
    }
  }

  return {
    id: sandboxId,
    provider: transport.provider,
    spec: transport.spec ?? 'default',
    exec,
    execStream,
    fs,
    exposePort,
    syncToR2,
    bridgeStdioMcp,
    destroy,
  }
}

// ============================================================================
// 3a. Cloudflare Sandbox / Container Durable Object Adapter
// ============================================================================

/**
 * Cloudflare-first Tier-2 sandbox adapter talking to a Cloudflare Sandbox / Container
 * Durable Object or Service Binding (`@cloudflare/sandbox`-compatible HTTP RPC endpoints
 * `/exec`, `/files/*`, `/ports/*`, `/destroy`).
 */
export function createCloudflareSandboxAdapter(
  opts: CloudflareSandboxAdapterOptions,
): SandboxAdapter {
  const explicitSandboxId = opts.sandboxId?.trim()
  const sandboxId =
    explicitSandboxId ||
    (opts.actorKey?.trim() ? deriveActorSandboxId(opts.actorKey) : '')
  if (!sandboxId) {
    throw new AisaasError('VALIDATION_ERROR', 'CloudflareSandboxAdapter requires a non-empty sandboxId')
  }
  if (!opts.binding || typeof opts.binding.fetch !== 'function') {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'CloudflareSandboxAdapter requires a ServiceBindingFetcher with fetch()',
    )
  }

  const workspaceRoot = normalizePosixWorkspaceRoot(opts.workspaceRoot)
  const authToken = opts.authToken?.trim()
  const knownSecrets = authToken ? [authToken] : []

  return createSandboxFromTransport({
    sandboxId,
    workspaceRoot,
    knownSecrets,
    provider: 'cloudflare-do',
    spec: 'do-rpc',
    async request(
      endpoint,
      body,
      extraSecrets = [],
      timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
      externalSignal,
    ) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const unlinkAbort = linkAbortSignal(externalSignal, controller)

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-sandbox-id': sandboxId,
      }
      if (authToken) {
        headers.authorization = `Bearer ${authToken}`
      }

      try {
        return await opts.binding.fetch(`https://sandbox.internal${endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body ?? {}),
          signal: controller.signal,
        })
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`Cloudflare Sandbox RPC "${endpoint}" failed: ${rawMsg}`, [
            ...knownSecrets,
            ...extraSecrets,
          ]),
          { retryable: true },
        )
      } finally {
        clearTimeout(timer)
        unlinkAbort()
      }
    },
  })
}

// ============================================================================
// 3b. Generic HTTP / Remote Cluster Sandbox Adapter (hullwork / E2B-style)
// ============================================================================

/**
 * Generic HTTP / Cluster sandbox adapter for remote container gateways (e.g. `hullwork/sandbox`
 * or E2B-style REST gateways) with strict secret redaction on all upstream/network errors.
 */
export function createHttpSandboxAdapter(opts: HttpSandboxAdapterOptions): SandboxAdapter {
  const baseUrlRaw = opts.baseUrl?.trim().replace(/\/+$/, '')
  if (!baseUrlRaw) {
    throw new AisaasError('VALIDATION_ERROR', 'HttpSandboxAdapter requires a non-empty baseUrl')
  }
  let parsedBase: URL
  try {
    parsedBase = new URL(baseUrlRaw)
  } catch {
    throw new AisaasError('VALIDATION_ERROR', `Invalid sandbox baseUrl "${opts.baseUrl}"`)
  }

  const explicitSandboxId = opts.sandboxId?.trim()
  const actorDerivedId =
    !explicitSandboxId && opts.actorKey?.trim()
      ? deriveActorSandboxId(opts.actorKey)
      : undefined
  const sandboxId = explicitSandboxId || actorDerivedId || 'default'
  const isDefaultSandboxId = !explicitSandboxId && !actorDerivedId
  const workspaceRoot = normalizePosixWorkspaceRoot(opts.workspaceRoot)
  const apiKey = opts.apiKey?.trim()
  const urlPassword = parsedBase.password ? decodeURIComponent(parsedBase.password) : undefined
  const knownSecrets = [apiKey, urlPassword].filter((s): s is string => Boolean(s))
  if (typeof (opts.fetchImpl ?? globalThis.fetch) !== 'function') {
    throw new AisaasError('INTERNAL_ERROR', 'No fetch implementation available for HttpSandboxAdapter')
  }
  const fetchFn = resolveFetchImpl(opts.fetchImpl)

  const actorScopedCache = new Map<string, SandboxAdapter>()

  const buildForId = (targetSandboxId: string, markDefault: boolean): SandboxAdapter => {
    const base = createSandboxFromTransport({
      sandboxId: targetSandboxId,
      workspaceRoot,
      knownSecrets,
      provider: 'http-runner',
      spec: 'bwrap',
      async request(
        endpoint,
        body,
        extraSecrets = [],
        timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
        externalSignal,
      ) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        const unlinkAbort = linkAbortSignal(externalSignal, controller)

        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-sandbox-id': targetSandboxId,
        }
        if (apiKey) {
          headers.authorization = `Bearer ${apiKey}`
        }

        const targetUrl = `${baseUrlRaw}/sandboxes/${encodeURIComponent(targetSandboxId)}${endpoint}`

        try {
          return await fetchFn(targetUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(body ?? {}),
            signal: controller.signal,
          })
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err)
          throw new AisaasError(
            'INTERNAL_ERROR',
            redactSandboxSecrets(`HTTP Sandbox RPC "${endpoint}" failed: ${rawMsg}`, [
              ...knownSecrets,
              ...extraSecrets,
            ]),
            { retryable: true },
          )
        } finally {
          clearTimeout(timer)
          unlinkAbort()
        }
      },
    })

    if (!markDefault) return base

    return {
      ...base,
      isDefaultSandboxId: true,
      forActor(actorKey: string): SandboxAdapter {
        const cleanActor = actorKey.trim()
        if (!cleanActor) return base
        const derived = deriveActorSandboxId(cleanActor)
        let scoped = actorScopedCache.get(derived)
        if (!scoped) {
          if (actorScopedCache.size >= 128) {
            const firstKey = actorScopedCache.keys().next().value
            if (firstKey !== undefined) actorScopedCache.delete(firstKey)
          }
          scoped = buildForId(derived, false)
          actorScopedCache.set(derived, scoped)
        }
        return scoped
      },
    }
  }

  return buildForId(sandboxId, isDefaultSandboxId)
}

// ============================================================================
// 3c. Cloudflare Native Sandbox Adapter (`@cloudflare/sandbox` 0.x & 1.0+ Container DO)
// ============================================================================

async function decodeCloudflareReadOutput(
  output: CloudflareNativeFileReadOutput,
  requestedBase64: boolean,
): Promise<{ text: string; bytes: Uint8Array; contentType?: string; updatedAt?: string }> {
  const utf8Decoder = new TextDecoder('utf-8')
  if (typeof output === 'string') {
    if (requestedBase64) {
      const bytes = base64ToBytes(output)
      return { text: utf8Decoder.decode(bytes), bytes }
    }
    return { text: output, bytes: encoder.encode(output) }
  }
  if (output instanceof Uint8Array) {
    return { text: utf8Decoder.decode(output), bytes: output }
  }
  if (typeof ReadableStream !== 'undefined' && output instanceof ReadableStream) {
    const bytes = await readStreamToBytes(output)
    return { text: utf8Decoder.decode(bytes), bytes }
  }
  const obj = output as {
    content?: string
    encoding?: string
    contentType?: string
    updatedAt?: string
  }
  const raw = typeof obj.content === 'string' ? obj.content : ''
  if (obj.encoding === 'base64' || requestedBase64) {
    const bytes = base64ToBytes(raw)
    return {
      text: utf8Decoder.decode(bytes),
      bytes,
      contentType: obj.contentType,
      updatedAt: obj.updatedAt,
    }
  }
  return {
    text: raw,
    bytes: encoder.encode(raw),
    contentType: obj.contentType,
    updatedAt: obj.updatedAt,
  }
}

/**
 * Production-recommended adapter for Cloudflare's official microVM-backed `@cloudflare/sandbox`
 * runtime (supports both 0.x `getSandbox()` client instances and 1.0+ Durable Object
 * `ctx.container` + `Files` bindings without bundling `@cloudflare/sandbox` into `@aisaaskit/kit`).
 */
export function createCloudflareNativeSandboxAdapter(
  opts: CloudflareNativeSandboxAdapterOptions,
): SandboxAdapter {
  const sandboxId = opts.sandboxId?.trim()
  if (!sandboxId) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'CloudflareNativeSandboxAdapter requires a non-empty sandboxId',
    )
  }

  const workspaceRoot = normalizePosixWorkspaceRoot(opts.workspaceRoot)
  const knownSecrets = (opts.knownSecrets ?? []).filter((s) => typeof s === 'string' && s.length > 0)
  const isContainerMode = 'container' in opts

  let cachedClient: CloudflareNativeSandboxClientLike | null = null
  let pendingClientInit: Promise<CloudflareNativeSandboxClientLike> | null = null
  let cachedContainer: CloudflareContainerLike | null = null
  let pendingContainerInit: Promise<CloudflareContainerLike> | null = null
  let cachedFiles: CloudflareContainerFilesLike | null = null
  let pendingFilesInit: Promise<CloudflareContainerFilesLike> | null = null

  const getClient = async (): Promise<CloudflareNativeSandboxClientLike> => {
    if (isContainerMode) {
      throw new AisaasError('INTERNAL_ERROR', 'Adapter configured in container mode')
    }
    if (cachedClient) return cachedClient
    if (!pendingClientInit) {
      pendingClientInit = Promise.resolve(
        typeof opts.sandbox === 'function' ? opts.sandbox() : opts.sandbox,
      ).then(
        (instance) => {
          cachedClient = instance
          return instance
        },
        (err) => {
          pendingClientInit = null
          throw err
        },
      )
    }
    return await pendingClientInit
  }

  const getContainer = async (): Promise<CloudflareContainerLike> => {
    if (!isContainerMode) {
      throw new AisaasError('INTERNAL_ERROR', 'Adapter configured in sandbox client mode')
    }
    if (cachedContainer) return cachedContainer
    if (!pendingContainerInit) {
      pendingContainerInit = Promise.resolve(
        typeof opts.container === 'function' ? opts.container() : opts.container,
      ).then(
        (instance) => {
          cachedContainer = instance
          return instance
        },
        (err) => {
          pendingContainerInit = null
          throw err
        },
      )
    }
    return await pendingContainerInit
  }

  const getFiles = async (): Promise<CloudflareContainerFilesLike> => {
    if (!isContainerMode) {
      return await getClient()
    }
    if (cachedFiles) return cachedFiles
    if (!pendingFilesInit) {
      pendingFilesInit = Promise.resolve(
        typeof opts.files === 'function' ? opts.files() : opts.files,
      ).then(
        (instance) => {
          cachedFiles = instance
          return instance
        },
        (err) => {
          pendingFilesInit = null
          throw err
        },
      )
    }
    return await pendingFilesInit
  }

  const runContainerExec = async (
    command: string,
    execOpts: SandboxExecStreamOptions | undefined,
    streaming: boolean,
  ): Promise<SandboxExecResult> => {
    const startedAt = Date.now()
    const signal = execOpts?.signal
    const cancelledResult = (stdout = '', stderr = ''): SandboxExecResult =>
      normalizeExecTerminalResult({
        raw: null,
        stdout,
        stderr,
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
        abortedByClient: true,
      })
    if (signal?.aborted) return cancelledResult()

    const cwd = resolveContainerCwd(execOpts?.cwd, workspaceRoot)
    const timeoutMs = Math.max(1, Math.floor(execOpts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
    const envSecrets = execOpts?.env ? Object.values(execOpts.env) : []
    const effectiveCommand =
      execOpts?.stdin !== undefined
        ? wrapCommandWithStdinBase64(command, execOpts.stdin)
        : command

    const container = await getContainer()
    let proc: CloudflareContainerExecProcessLike
    try {
      proc = await container.exec(['/bin/sh', '-c', effectiveCommand], {
        cwd,
        ...(execOpts?.env ? { env: execOpts.env } : {}),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(`Cloudflare Container exec failed: ${msg}`, [
          ...knownSecrets,
          ...envSecrets,
        ]),
        { retryable: true },
      )
    }

    let timedOut = false
    let cancelled = false
    const terminateProc = () => {
      if (typeof proc.kill === 'function') {
        void Promise.resolve(proc.kill('SIGKILL')).catch(() => undefined)
      } else if (typeof proc.cancel === 'function') {
        void Promise.resolve(proc.cancel()).catch(() => undefined)
      }
    }
    const onAbort = () => {
      cancelled = true
      terminateProc()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminateProc()
    }, timeoutMs)

    const utf8 = new TextDecoder('utf-8')
    const drainTextStream = async (
      stream: ReadableStream<Uint8Array> | string | undefined,
      cb?: (chunk: string) => void,
    ): Promise<string> => {
      if (!stream) return ''
      if (typeof stream === 'string') {
        if (streaming && stream) cb?.(stream)
        return stream
      }
      const reader = stream.getReader()
      const dec = new TextDecoder('utf-8')
      let acc = ''
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) {
            const tail = dec.decode()
            if (tail) {
              acc += tail
              if (streaming) cb?.(tail)
            }
            break
          }
          if (value) {
            const text = dec.decode(value, { stream: true })
            if (text) {
              acc += text
              if (streaming) cb?.(text)
            }
          }
        }
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
      }
      return acc
    }

    try {
      const hasReadableStreams =
        (typeof ReadableStream !== 'undefined' && proc.stdout instanceof ReadableStream) ||
        (typeof ReadableStream !== 'undefined' && proc.stderr instanceof ReadableStream)

      if (hasReadableStreams) {
        const [stdout, stderr, exitCode] = await Promise.all([
          drainTextStream(proc.stdout, execOpts?.onStdout),
          drainTextStream(proc.stderr, execOpts?.onStderr),
          proc.exitCode !== undefined ? Promise.resolve(proc.exitCode) : Promise.resolve(0),
        ])
        if (cancelled) return cancelledResult(stdout, stderr)
        return {
          exitCode: timedOut ? 124 : exitCode,
          stdout,
          stderr,
          durationMs: Math.max(0, Date.now() - startedAt),
          timedOut,
        }
      }

      if (typeof proc.output === 'function') {
        const out = await proc.output()
        const stdout =
          typeof out.stdout === 'string'
            ? out.stdout
            : out.stdout instanceof Uint8Array
              ? utf8.decode(out.stdout)
              : ''
        const stderr =
          typeof out.stderr === 'string'
            ? out.stderr
            : out.stderr instanceof Uint8Array
              ? utf8.decode(out.stderr)
              : ''
        if (streaming && stdout) execOpts?.onStdout?.(stdout)
        if (streaming && stderr) execOpts?.onStderr?.(stderr)
        if (cancelled) return cancelledResult(stdout, stderr)
        const code = typeof out.exitCode === 'number' ? out.exitCode : (out.code ?? 0)
        return {
          exitCode: timedOut ? 124 : code,
          stdout,
          stderr,
          durationMs: Math.max(0, Date.now() - startedAt),
          timedOut,
        }
      }

      const stdout = typeof proc.stdout === 'string' ? proc.stdout : ''
      const stderr = typeof proc.stderr === 'string' ? proc.stderr : ''
      const code = proc.exitCode !== undefined ? await Promise.resolve(proc.exitCode) : 0
      if (streaming && stdout) execOpts?.onStdout?.(stdout)
      if (streaming && stderr) execOpts?.onStderr?.(stderr)
      if (cancelled) return cancelledResult(stdout, stderr)
      return {
        exitCode: timedOut ? 124 : code,
        stdout,
        stderr,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
      }
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  const exec = async (
    command: string,
    execOpts?: SandboxExecOptions,
  ): Promise<SandboxExecResult> => {
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Sandbox exec requires a non-empty command')
    }
    if (command.includes('\0')) {
      throw new AisaasError('VALIDATION_ERROR', 'Null bytes are forbidden in sandbox commands')
    }

    if (isContainerMode) {
      return await runContainerExec(command, execOpts, false)
    }

    const cwd = resolveContainerCwd(execOpts?.cwd, workspaceRoot)
    const timeoutMs = Math.max(1, Math.floor(execOpts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
    const envSecrets = execOpts?.env ? Object.values(execOpts.env) : []
    const startedAt = Date.now()
    const client = await getClient()

    try {
      const res = await client.exec(command, {
        cwd,
        ...(execOpts?.env ? { env: execOpts.env } : {}),
        timeout: timeoutMs,
        ...(execOpts?.stdin !== undefined ? { stdin: execOpts.stdin } : {}),
      })
      const exitCode =
        typeof res.exitCode === 'number' && Number.isFinite(res.exitCode)
          ? res.exitCode
          : res.success === true
            ? 0
            : res.success === false
              ? 1
              : null
      return normalizeExecTerminalResult({
        raw: {
          exitCode,
          durationMs: res.duration,
          timedOut: res.timedOut,
        },
        stdout: typeof res.stdout === 'string' ? res.stdout : '',
        stderr: typeof res.stderr === 'string' ? res.stderr : '',
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(`Cloudflare Native Sandbox exec failed: ${msg}`, [
          ...knownSecrets,
          ...envSecrets,
        ]),
        { retryable: true },
      )
    }
  }

  const execStream = async (
    command: string,
    execOpts?: SandboxExecStreamOptions,
  ): Promise<SandboxExecResult> => {
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Sandbox exec requires a non-empty command')
    }
    if (command.includes('\0')) {
      throw new AisaasError('VALIDATION_ERROR', 'Null bytes are forbidden in sandbox commands')
    }

    if (isContainerMode) {
      return await runContainerExec(command, execOpts, true)
    }

    const startedAt = Date.now()
    const signal = execOpts?.signal
    if (signal?.aborted) {
      return {
        exitCode: -1,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
        cancelled: true,
      }
    }

    const cwd = resolveContainerCwd(execOpts?.cwd, workspaceRoot)
    const timeoutMs = Math.max(1, Math.floor(execOpts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
    const envSecrets = execOpts?.env ? Object.values(execOpts.env) : []
    const client = await getClient()

    let streamedStdout = ''
    let streamedStderr = ''
    let emittedViaCallback = false
    let onAbort: (() => void) | null = null

    try {
      const execHandle = client.exec(command, {
        cwd,
        ...(execOpts?.env ? { env: execOpts.env } : {}),
        timeout: timeoutMs,
        ...(execOpts?.stdin !== undefined ? { stdin: execOpts.stdin } : {}),
        ...(signal ? { signal } : {}),
        stream: true,
        onOutput: (stream, data) => {
          if (!data) return
          emittedViaCallback = true
          if (stream === 'stdout') {
            streamedStdout += data
            execOpts?.onStdout?.(data)
          } else {
            streamedStderr += data
            execOpts?.onStderr?.(data)
          }
        },
      })

      const terminateRemoteClientExec = () => {
        if (typeof execHandle.kill === 'function') {
          void Promise.resolve(execHandle.kill('SIGKILL')).catch(() => undefined)
        } else if (typeof execHandle.cancel === 'function') {
          void Promise.resolve(execHandle.cancel()).catch(() => undefined)
        }
        const targetId = execHandle.pid ?? execHandle.id
        if (targetId !== undefined && typeof client.killProcess === 'function') {
          void Promise.resolve(client.killProcess(targetId)).catch(() => undefined)
        } else if (typeof client.kill === 'function') {
          void Promise.resolve(client.kill(targetId)).catch(() => undefined)
        } else if (typeof client.cancel === 'function') {
          void Promise.resolve(client.cancel(targetId)).catch(() => undefined)
        }
      }

      let res: Awaited<CloudflareNativeExecHandleLike>
      if (signal) {
        execHandle.catch(() => undefined)
        const abortPromise = new Promise<'aborted'>((resolveAbort) => {
          if (signal.aborted) {
            terminateRemoteClientExec()
            resolveAbort('aborted')
            return
          }
          onAbort = () => {
            terminateRemoteClientExec()
            resolveAbort('aborted')
          }
          signal.addEventListener('abort', onAbort, { once: true })
        })
        const raced = await Promise.race([
          execHandle.then((value) => ({ kind: 'done' as const, value })),
          abortPromise.then(() => ({ kind: 'aborted' as const })),
        ])
        if (raced.kind === 'aborted') {
          return normalizeExecTerminalResult({
            raw: null,
            stdout: streamedStdout,
            stderr: streamedStderr,
            fallbackDurationMs: Math.max(0, Date.now() - startedAt),
            abortedByClient: true,
          })
        }
        res = raced.value
      } else {
        res = await execHandle
      }
      const stdout = emittedViaCallback
        ? streamedStdout
        : typeof res.stdout === 'string'
          ? res.stdout
          : ''
      const stderr = emittedViaCallback
        ? streamedStderr
        : typeof res.stderr === 'string'
          ? res.stderr
          : ''
      if (!emittedViaCallback) {
        if (stdout) execOpts?.onStdout?.(stdout)
        if (stderr) execOpts?.onStderr?.(stderr)
      }
      if (signal?.aborted) {
        return normalizeExecTerminalResult({
          raw: null,
          stdout,
          stderr,
          fallbackDurationMs: Math.max(0, Date.now() - startedAt),
          abortedByClient: true,
        })
      }
      const exitCode =
        typeof res.exitCode === 'number' && Number.isFinite(res.exitCode)
          ? res.exitCode
          : res.success === true
            ? 0
            : res.success === false
              ? 1
              : null
      return normalizeExecTerminalResult({
        raw: {
          exitCode,
          durationMs: res.duration,
          timedOut: res.timedOut,
        },
        stdout,
        stderr,
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
      })
    } catch (err) {
      if (signal?.aborted) {
        return normalizeExecTerminalResult({
          raw: null,
          stdout: streamedStdout,
          stderr: streamedStderr,
          fallbackDurationMs: Math.max(0, Date.now() - startedAt),
          abortedByClient: true,
        })
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(`Cloudflare Native Sandbox execStream failed: ${msg}`, [
          ...knownSecrets,
          ...envSecrets,
        ]),
        { retryable: true },
      )
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort)
      }
    }
  }

  const fs: AgentWorkspaceFS = {
    async read(path: string, readOpts?: WorkspaceReadOptions): Promise<WorkspaceReadResult> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const files = await getFiles()
      try {
        const raw = await files.readFile(posixPath, { encoding: 'utf-8' })
        const decoded = await decodeCloudflareReadOutput(raw, false)
        return paginateWorkspaceContent(
          normalized,
          decoded.text,
          decoded.bytes.byteLength,
          readOpts,
          decoded.updatedAt,
        )
      } catch (err) {
        if (isNotFoundLikeError(err)) {
          throw new AisaasError('NOT_FOUND', `Sandbox file not found: "${normalized}"`)
        }
        const msg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`Cloudflare Sandbox readFile failed: ${msg}`, knownSecrets),
        )
      }
    },

    async write(
      path: string,
      content: string | Uint8Array,
      writeOpts?: WorkspaceWriteOptions,
    ): Promise<WorkspaceFileStat> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const files = await getFiles()
      const textContent = typeof content === 'string' ? content : tryDecodeUtf8(content)
      const byteLength =
        typeof content === 'string' ? encoder.encode(content).byteLength : content.byteLength
      const contentType = writeOpts?.contentType ?? 'text/plain; charset=utf-8'

      try {
        if (textContent !== null) {
          await files.writeFile(posixPath, textContent, { encoding: 'utf-8' })
        } else {
          await files.writeFile(posixPath, bytesToBase64(content as Uint8Array), {
            encoding: 'base64',
          })
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`Cloudflare Sandbox writeFile failed: ${msg}`, knownSecrets),
        )
      }

      return {
        path: normalized,
        size: byteLength,
        contentType,
        updatedAt: new Date().toISOString(),
      }
    },

    async readBytes(path: string): Promise<Uint8Array | null> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const files = await getFiles()
      try {
        const raw = await files.readFile(posixPath, { encoding: 'base64' })
        const decoded = await decodeCloudflareReadOutput(raw, true)
        return decoded.bytes
      } catch (err) {
        if (isNotFoundLikeError(err)) return null
        const msg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`Cloudflare Sandbox readBytes("${normalized}") failed: ${msg}`, knownSecrets),
        )
      }
    },

    async edit(
      path: string,
      edits: ReadonlyArray<WorkspaceFileEdit>,
    ): Promise<WorkspaceEditResult> {
      const { normalized } = resolveContainerPosixPath(path, workspaceRoot)
      const rawBytes = await fs.readBytes!(normalized)
      if (rawBytes === null) {
        throw new AisaasError('NOT_FOUND', `Sandbox file not found: "${normalized}"`)
      }
      const cleanOriginal = tryDecodeCleanUtf8WithoutNull(rawBytes)
      if (cleanOriginal === null) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Cannot apply text edits to binary sandbox file "${normalized}"`,
        )
      }
      const { content: updated, replacements } = applyAtomicFileEdits(
        normalized,
        cleanOriginal,
        edits,
      )
      const stat = await fs.write(normalized, updated)
      return {
        path: normalized,
        appliedEdits: edits.length,
        replacements,
        size: stat.size,
        totalLines: countWorkspaceLines(updated),
        updatedAt: stat.updatedAt ?? new Date().toISOString(),
      }
    },

    async list(dirPath?: string, listOpts?: WorkspaceListOptions): Promise<WorkspaceFileStat[]> {
      const { normalized: normalizedDir, posixPath } = resolveContainerPosixPath(
        dirPath ?? '',
        workspaceRoot,
        true,
      )
      const recursive = listOpts?.recursive ?? true
      const files = await getFiles()

      if (typeof files.listFiles === 'function') {
        let rawList: CloudflareNativeListedFile[]
        try {
          const res = await files.listFiles(posixPath, { recursive })
          rawList = Array.isArray(res) ? res : (res?.files ?? [])
        } catch (err) {
          if (isNotFoundLikeError(err)) return []
          const msg = err instanceof Error ? err.message : String(err)
          throw new AisaasError(
            'INTERNAL_ERROR',
            redactSandboxSecrets(`Cloudflare Sandbox listFiles failed: ${msg}`, knownSecrets),
          )
        }

        const out: WorkspaceFileStat[] = []
        for (const item of rawList) {
          if (!item || item.isDirectory || item.type === 'directory') continue
          const candidate =
            item.absolutePath ??
            item.path ??
            (item.name ? `${posixPath}/${item.name}` : '')
          const rel = stripWorkspaceRootPrefix(candidate, workspaceRoot)
          if (!rel) continue
          if (normalizedDir && !rel.startsWith(`${normalizedDir}/`)) continue
          if (!recursive) {
            const sub = normalizedDir ? rel.slice(normalizedDir.length + 1) : rel
            if (sub.includes('/')) continue
          }
          const updatedAt = toIsoTimestamp(item.updatedAt ?? item.modifiedAt)
          out.push({
            path: rel,
            size: Number(item.size ?? 0),
            ...(item.contentType ? { contentType: item.contentType } : {}),
            ...(updatedAt ? { updatedAt } : {}),
          })
        }
        return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      }

      // Fallback when minimal 1.0 Files helper omits listFiles()
      const depthArg = recursive ? '' : ' -maxdepth 1'
      const findRes = await exec(
        `[ -d ${shellSingleQuote(posixPath)} ] && find ${shellSingleQuote(posixPath)}${depthArg} -type f -print || true`,
      )
      const out: WorkspaceFileStat[] = []
      for (const line of findRes.stdout.split(/\r?\n/)) {
        const rel = stripWorkspaceRootPrefix(line, workspaceRoot)
        if (!rel) continue
        if (normalizedDir && !rel.startsWith(`${normalizedDir}/`)) continue
        out.push({ path: rel, size: 0 })
      }
      return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    },

    async stat(path: string): Promise<WorkspaceFileStat | null> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const files = await getFiles()
      if (typeof files.exists === 'function') {
        const existsRaw = await files.exists(posixPath)
        const exists = typeof existsRaw === 'boolean' ? existsRaw : Boolean(existsRaw?.exists)
        if (!exists) return null
      }
      const bytes = await fs.readBytes!(normalized)
      if (bytes === null) return null
      return { path: normalized, size: bytes.byteLength }
    },

    async delete(path: string): Promise<boolean> {
      const { posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const files = await getFiles()
      if (typeof files.deleteFile === 'function') {
        try {
          await files.deleteFile(posixPath)
          return true
        } catch (err) {
          if (isNotFoundLikeError(err)) return false
          const msg = err instanceof Error ? err.message : String(err)
          throw new AisaasError(
            'INTERNAL_ERROR',
            redactSandboxSecrets(`Cloudflare Sandbox deleteFile failed: ${msg}`, knownSecrets),
          )
        }
      }
      const rmRes = await exec(
        `if [ -f ${shellSingleQuote(posixPath)} ]; then rm -f ${shellSingleQuote(posixPath)} && echo DELETED; fi`,
      )
      return rmRes.stdout.includes('DELETED')
    },
  }

  const exposePort = async (
    port: number,
    exposeOpts?: SandboxExposePortOptions,
  ): Promise<SandboxExposedPort> => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid sandbox port "${String(port)}": must be an integer between 1 and 65535`,
      )
    }
    if (isContainerMode) {
      if (typeof opts.exposePort !== 'function') {
        throw new AisaasError(
          'VALIDATION_ERROR',
          'exposePort callback is not configured on CloudflareNativeSandboxAdapter',
        )
      }
      return await opts.exposePort(port, exposeOpts)
    }
    const client = await getClient()
    if (typeof client.exposePort !== 'function') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'Underlying Cloudflare Sandbox client does not support exposePort()',
      )
    }
    const exposed = await client.exposePort(port, exposeOpts)
    if (typeof exposed === 'string') {
      return { url: exposed, port }
    }
    if (!exposed?.url) {
      throw new AisaasError('INTERNAL_ERROR', 'Cloudflare Sandbox exposePort did not return a URL')
    }
    return { url: exposed.url, port: exposed.port ?? port }
  }

  const syncToR2 = createSharedSyncToR2(fs, workspaceRoot)
  const bridgeStdioMcp = createSharedStdioMcpBridge(exec)

  const destroy = async (): Promise<void> => {
    try {
      if (isContainerMode) {
        const container = cachedContainer ?? (pendingContainerInit ? await pendingContainerInit.catch(() => null) : null)
        if (container) {
          await container.destroy?.()
        }
        return
      }
      const client = cachedClient ?? (pendingClientInit ? await pendingClientInit.catch(() => null) : null)
      if (client) {
        await client.destroy?.()
      }
    } finally {
      cachedClient = null
      pendingClientInit = null
      cachedContainer = null
      pendingContainerInit = null
      cachedFiles = null
      pendingFilesInit = null
    }
  }

  return {
    id: sandboxId,
    provider: 'cloudflare-container',
    spec: isContainerMode ? 'container-1.0' : 'sandbox-0.x',
    exec,
    execStream,
    fs,
    exposePort,
    syncToR2,
    bridgeStdioMcp,
    destroy,
  }
}

// ============================================================================
// 3d. E2B Managed Firecracker MicroVM Adapter (`e2b` / `@e2b/code-interpreter`)
// ============================================================================

function extractE2BExitError(err: unknown): SandboxExecResult | null {
  if (!err || typeof err !== 'object') return null
  const rec = err as {
    exitCode?: unknown
    stdout?: unknown
    stderr?: unknown
    result?: { exitCode?: unknown; stdout?: unknown; stderr?: unknown }
  }
  const source =
    typeof rec.exitCode === 'number'
      ? rec
      : rec.result && typeof rec.result.exitCode === 'number'
        ? rec.result
        : null
  if (source && typeof source.exitCode === 'number') {
    return {
      exitCode: source.exitCode,
      stdout: typeof source.stdout === 'string' ? source.stdout : '',
      stderr: typeof source.stderr === 'string' ? source.stderr : '',
      durationMs: 0,
      timedOut: false,
    }
  }
  return null
}

/**
 * Production adapter for E2B managed Firecracker microVM sandboxes (`e2b` / `@e2b/code-interpreter`).
 * Supports lazy sandbox creation so Workers only spin up microVMs when a tool is actually invoked.
 */
export function createE2BSandboxAdapter(opts: E2BSandboxAdapterOptions): SandboxAdapter {
  if (!opts || !opts.sandbox) {
    throw new AisaasError('VALIDATION_ERROR', 'E2BSandboxAdapter requires a sandbox instance or factory')
  }

  const workspaceRoot = normalizePosixWorkspaceRoot(opts.workspaceRoot)
  const knownSecrets = (opts.knownSecrets ?? []).filter((s) => typeof s === 'string' && s.length > 0)
  let resolvedSandbox: E2BSandboxLike | null =
    typeof opts.sandbox === 'function' ? null : opts.sandbox
  let pendingInit: Promise<E2BSandboxLike> | null = null

  const getSandbox = async (): Promise<E2BSandboxLike> => {
    if (resolvedSandbox) return resolvedSandbox
    if (!pendingInit) {
      pendingInit = Promise.resolve((opts.sandbox as () => Promise<E2BSandboxLike>)()).then(
        (instance) => {
          resolvedSandbox = instance
          return instance
        },
        (err) => {
          pendingInit = null
          throw err
        },
      )
    }
    return await pendingInit
  }

  const runE2B = async (
    command: string,
    execOpts: SandboxExecStreamOptions | undefined,
    streaming: boolean,
  ): Promise<SandboxExecResult> => {
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Sandbox exec requires a non-empty command')
    }
    if (command.includes('\0')) {
      throw new AisaasError('VALIDATION_ERROR', 'Null bytes are forbidden in sandbox commands')
    }

    const startedAt = Date.now()
    const signal = execOpts?.signal
    if (signal?.aborted) {
      return {
        exitCode: -1,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
        cancelled: true,
      }
    }

    const cwd = resolveContainerCwd(execOpts?.cwd, workspaceRoot)
    const timeoutMs = Math.max(1, Math.floor(execOpts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
    const envSecrets = execOpts?.env ? Object.values(execOpts.env) : []
    const effectiveCommand =
      execOpts?.stdin !== undefined
        ? wrapCommandWithStdinBase64(command, execOpts.stdin)
        : command

    const sb = await getSandbox()
    let streamedStdout = ''
    let streamedStderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    const maxBufferBytes = Math.max(
      1,
      Math.floor(execOpts?.maxBufferBytes ?? DEFAULT_MAX_STREAM_BUFFER_BYTES),
    )
    let emitted = false

    const appendBounded = (
      current: string,
      currentBytes: number,
      chunk: string,
    ): { text: string; bytes: number; truncated: boolean } => {
      if (currentBytes >= maxBufferBytes) {
        return { text: current, bytes: currentBytes, truncated: true }
      }
      const remaining = maxBufferBytes - currentBytes
      const chunkBytes = encoder.encode(chunk)
      if (chunkBytes.byteLength <= remaining) {
        return {
          text: current + chunk,
          bytes: currentBytes + chunkBytes.byteLength,
          truncated: false,
        }
      }
      const truncated = new TextDecoder('utf-8', { fatal: false }).decode(
        chunkBytes.subarray(0, remaining),
      )
      return { text: current + truncated, bytes: maxBufferBytes, truncated: true }
    }

    let onAbort: (() => void) | null = null
    try {
      const runPromise = sb.commands.run(effectiveCommand, {
        cwd,
        ...(execOpts?.env ? { envs: execOpts.env } : {}),
        timeoutMs,
        ...(streaming
          ? {
              onStdout: (chunk: string) => {
                if (!chunk) return
                emitted = true
                const next = appendBounded(streamedStdout, stdoutBytes, chunk)
                streamedStdout = next.text
                stdoutBytes = next.bytes
                if (next.truncated) stdoutTruncated = true
                execOpts?.onStdout?.(chunk)
              },
              onStderr: (chunk: string) => {
                if (!chunk) return
                emitted = true
                const next = appendBounded(streamedStderr, stderrBytes, chunk)
                streamedStderr = next.text
                stderrBytes = next.bytes
                if (next.truncated) stderrTruncated = true
                execOpts?.onStderr?.(chunk)
              },
            }
          : {}),
      })

      let res: E2BCommandResultLike
      if (signal) {
        // Prevent unhandled rejection if caller aborts before E2B finishes
        runPromise.catch(() => undefined)
        const terminateRemoteE2BExec = () => {
          if (typeof runPromise.kill === 'function') {
            void Promise.resolve(runPromise.kill()).catch(() => undefined)
          } else if (typeof runPromise.cancel === 'function') {
            void Promise.resolve(runPromise.cancel()).catch(() => undefined)
          }
          if (typeof runPromise.pid === 'number') {
            if (typeof sb.commands.kill === 'function') {
              void Promise.resolve(sb.commands.kill(runPromise.pid)).catch(() => undefined)
            } else if (typeof sb.commands.cancel === 'function') {
              void Promise.resolve(sb.commands.cancel(runPromise.pid)).catch(() => undefined)
            }
          }
        }
        const abortPromise = new Promise<'aborted'>((resolveAbort) => {
          if (signal.aborted) {
            terminateRemoteE2BExec()
            resolveAbort('aborted')
            return
          }
          onAbort = () => {
            terminateRemoteE2BExec()
            resolveAbort('aborted')
          }
          signal.addEventListener('abort', onAbort, { once: true })
        })
        const raced = await Promise.race([
          runPromise.then((value) => ({ kind: 'done' as const, value })),
          abortPromise.then(() => ({ kind: 'aborted' as const })),
        ])
        if (raced.kind === 'aborted') {
          return normalizeExecTerminalResult({
            raw: null,
            stdout: streamedStdout,
            stderr: streamedStderr,
            fallbackDurationMs: Math.max(0, Date.now() - startedAt),
            clientStdoutTruncated: stdoutTruncated,
            clientStderrTruncated: stderrTruncated,
            abortedByClient: true,
          })
        }
        res = raced.value
      } else {
        res = await runPromise
      }

      const rawStdout = emitted ? streamedStdout : (res.stdout ?? '')
      const rawStderr = emitted ? streamedStderr : (res.stderr ?? '')
      let stdout: string
      let stderr: string
      if (emitted) {
        stdout = rawStdout
        stderr = rawStderr
      } else {
        const outBound = appendBounded('', 0, rawStdout)
        const errBound = appendBounded('', 0, rawStderr)
        stdout = outBound.text
        stderr = errBound.text
        if (outBound.truncated) stdoutTruncated = true
        if (errBound.truncated) stderrTruncated = true
      }
      if (streaming && !emitted) {
        if (stdout) execOpts?.onStdout?.(stdout)
        if (stderr) execOpts?.onStderr?.(stderr)
      }
      if (signal?.aborted) {
        return normalizeExecTerminalResult({
          raw: null,
          stdout,
          stderr,
          fallbackDurationMs: Math.max(0, Date.now() - startedAt),
          clientStdoutTruncated: stdoutTruncated,
          clientStderrTruncated: stderrTruncated,
          abortedByClient: true,
        })
      }
      return normalizeExecTerminalResult({
        raw: {
          exitCode: res.exitCode,
          timedOut: false,
        },
        stdout,
        stderr,
        fallbackDurationMs: Math.max(0, Date.now() - startedAt),
        clientStdoutTruncated: stdoutTruncated,
        clientStderrTruncated: stderrTruncated,
      })
    } catch (err) {
      if (signal?.aborted) {
        return {
          exitCode: -1,
          stdout: streamedStdout,
          stderr: streamedStderr,
          durationMs: Math.max(0, Date.now() - startedAt),
          timedOut: false,
          cancelled: true,
        }
      }
      // E2B SDK throws CommandExitError for non-zero exit codes; normalize to SandboxExecResult.
      const exitErr = extractE2BExitError(err)
      if (exitErr) {
        const stdout = emitted ? streamedStdout : appendBounded('', 0, exitErr.stdout).text
        const stderr = emitted ? streamedStderr : appendBounded('', 0, exitErr.stderr).text
        if (streaming && !emitted) {
          if (stdout) execOpts?.onStdout?.(stdout)
          if (stderr) execOpts?.onStderr?.(stderr)
        }
        return {
          ...exitErr,
          stdout,
          stderr,
          durationMs: Math.max(0, Date.now() - startedAt),
        }
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (/timeout|timed\s*out/i.test(msg)) {
        return {
          exitCode: 124,
          stdout: streamedStdout,
          stderr: streamedStderr,
          durationMs: Math.max(0, Date.now() - startedAt),
          timedOut: true,
        }
      }
      throw new AisaasError(
        'INTERNAL_ERROR',
        redactSandboxSecrets(`E2B Sandbox exec failed: ${msg}`, [...knownSecrets, ...envSecrets]),
        { retryable: true },
      )
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort)
      }
    }
  }

  const exec = (command: string, execOpts?: SandboxExecOptions) => runE2B(command, execOpts, false)
  const execStream = (command: string, execOpts?: SandboxExecStreamOptions) =>
    runE2B(command, execOpts, true)

  const fs: AgentWorkspaceFS = {
    async read(path: string, readOpts?: WorkspaceReadOptions): Promise<WorkspaceReadResult> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const sb = await getSandbox()
      try {
        const raw = await sb.files.read(posixPath, { format: 'text' })
        const content = typeof raw === 'string' ? raw : new TextDecoder('utf-8').decode(raw)
        const size = encoder.encode(content).byteLength
        return paginateWorkspaceContent(normalized, content, size, readOpts)
      } catch (err) {
        if (isNotFoundLikeError(err)) {
          throw new AisaasError('NOT_FOUND', `Sandbox file not found: "${normalized}"`)
        }
        const msg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`E2B Sandbox files.read failed: ${msg}`, knownSecrets),
        )
      }
    },

    async write(
      path: string,
      content: string | Uint8Array,
      writeOpts?: WorkspaceWriteOptions,
    ): Promise<WorkspaceFileStat> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const sb = await getSandbox()
      const byteLength =
        typeof content === 'string' ? encoder.encode(content).byteLength : content.byteLength
      const contentType = writeOpts?.contentType ?? 'text/plain; charset=utf-8'
      try {
        await sb.files.write(posixPath, content)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`E2B Sandbox files.write failed: ${msg}`, knownSecrets),
        )
      }
      return {
        path: normalized,
        size: byteLength,
        contentType,
        updatedAt: new Date().toISOString(),
      }
    },

    async readBytes(path: string): Promise<Uint8Array | null> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const sb = await getSandbox()
      try {
        const raw = await sb.files.read(posixPath, { format: 'bytes' })
        return raw instanceof Uint8Array ? raw : encoder.encode(raw)
      } catch (err) {
        if (isNotFoundLikeError(err)) return null
        const msg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`E2B Sandbox readBytes("${normalized}") failed: ${msg}`, knownSecrets),
        )
      }
    },

    async edit(
      path: string,
      edits: ReadonlyArray<WorkspaceFileEdit>,
    ): Promise<WorkspaceEditResult> {
      const { normalized } = resolveContainerPosixPath(path, workspaceRoot)
      const rawBytes = await fs.readBytes!(normalized)
      if (rawBytes === null) {
        throw new AisaasError('NOT_FOUND', `Sandbox file not found: "${normalized}"`)
      }
      const cleanOriginal = tryDecodeCleanUtf8WithoutNull(rawBytes)
      if (cleanOriginal === null) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Cannot apply text edits to binary sandbox file "${normalized}"`,
        )
      }
      const { content: updated, replacements } = applyAtomicFileEdits(
        normalized,
        cleanOriginal,
        edits,
      )
      const stat = await fs.write(normalized, updated)
      return {
        path: normalized,
        appliedEdits: edits.length,
        replacements,
        size: stat.size,
        totalLines: countWorkspaceLines(updated),
        updatedAt: stat.updatedAt ?? new Date().toISOString(),
      }
    },

    async list(dirPath?: string, listOpts?: WorkspaceListOptions): Promise<WorkspaceFileStat[]> {
      const { normalized: normalizedDir, posixPath } = resolveContainerPosixPath(
        dirPath ?? '',
        workspaceRoot,
        true,
      )
      const recursive = listOpts?.recursive ?? true
      const sb = await getSandbox()
      const out: WorkspaceFileStat[] = []
      const visited = new Set<string>()

      const walk = async (targetPosix: string): Promise<void> => {
        if (visited.has(targetPosix)) return
        visited.add(targetPosix)
        let entries: E2BSandboxFileEntryLike[]
        try {
          entries = await sb.files.list(targetPosix, { depth: 1 })
        } catch (err) {
          if (isNotFoundLikeError(err)) return
          const msg = err instanceof Error ? err.message : String(err)
          throw new AisaasError(
            'INTERNAL_ERROR',
            redactSandboxSecrets(`E2B Sandbox files.list failed: ${msg}`, knownSecrets),
          )
        }

        for (const entry of entries) {
          const entryPath = entry.path || `${targetPosix}/${entry.name}`
          const isDir = entry.type === 'dir' || entry.type === 'directory'
          if (isDir) {
            if (recursive) await walk(entryPath)
            continue
          }
          const rel = stripWorkspaceRootPrefix(entryPath, workspaceRoot)
          if (!rel) continue
          if (normalizedDir && !rel.startsWith(`${normalizedDir}/`)) continue
          if (!recursive) {
            const sub = normalizedDir ? rel.slice(normalizedDir.length + 1) : rel
            if (sub.includes('/')) continue
          }
          const updatedAt = toIsoTimestamp(entry.modifiedTime)
          out.push({
            path: rel,
            size: Number(entry.size ?? 0),
            ...(updatedAt ? { updatedAt } : {}),
          })
        }
      }

      await walk(posixPath)
      return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    },

    async stat(path: string): Promise<WorkspaceFileStat | null> {
      const { normalized, posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const sb = await getSandbox()
      const exists = await sb.files.exists(posixPath)
      if (!exists) return null
      if (typeof sb.files.getInfo === 'function') {
        const info = await sb.files.getInfo(posixPath)
        const updatedAt = toIsoTimestamp(info.modifiedTime)
        return {
          path: normalized,
          size: Number(info.size ?? 0),
          ...(updatedAt ? { updatedAt } : {}),
        }
      }
      const bytes = await fs.readBytes!(normalized)
      if (bytes === null) return null
      return { path: normalized, size: bytes.byteLength }
    },

    async delete(path: string): Promise<boolean> {
      const { posixPath } = resolveContainerPosixPath(path, workspaceRoot)
      const sb = await getSandbox()
      const exists = await sb.files.exists(posixPath)
      if (!exists) return false
      try {
        await sb.files.remove(posixPath)
        return true
      } catch (err) {
        if (isNotFoundLikeError(err)) return false
        const msg = err instanceof Error ? err.message : String(err)
        throw new AisaasError(
          'INTERNAL_ERROR',
          redactSandboxSecrets(`E2B Sandbox files.remove failed: ${msg}`, knownSecrets),
        )
      }
    },
  }

  const exposePort = async (port: number): Promise<SandboxExposedPort> => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid sandbox port "${String(port)}": must be an integer between 1 and 65535`,
      )
    }
    const sb = await getSandbox()
    if (typeof sb.getHost !== 'function') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'Underlying E2B Sandbox instance does not support getHost()',
      )
    }
    const host = sb.getHost(port).trim()
    const url = /^https?:\/\//i.test(host) ? host : `https://${host}`
    return { url, port }
  }

  const syncToR2 = createSharedSyncToR2(fs, workspaceRoot)
  const bridgeStdioMcp = createSharedStdioMcpBridge(exec)

  const destroy = async (): Promise<void> => {
    if (!resolvedSandbox && !pendingInit) return
    const target = resolvedSandbox
    const pending = pendingInit
    resolvedSandbox = null
    pendingInit = null
    try {
      const sb = target ?? (await pending!.catch(() => null))
      if (sb) {
        await sb.kill()
      }
    } finally {
      resolvedSandbox = null
      pendingInit = null
    }
  }

  return {
    get id() {
      return resolvedSandbox?.sandboxId ?? opts.sandboxId?.trim() ?? 'e2b-pending'
    },
    provider: 'e2b',
    spec: 'firecracker',
    exec,
    execStream,
    fs,
    exposePort,
    syncToR2,
    bridgeStdioMcp,
    destroy,
  }
}

// ============================================================================
// Ready-to-Use Sandbox LLM Tools (`bash_exec` + `sandbox_expose_port` + `fs_*`)
// ============================================================================

export function createSandboxTools(
  sandbox: SandboxAdapter,
  opts?: CreateSandboxToolsOptions,
): SandboxTool[] {
  const requireExecApproval = Boolean(opts?.requireExecApproval)
  const maxOutputChars = Math.max(1, Math.floor(opts?.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS))
  const resolveEffectiveSandbox = (ctx?: ToolExecuteContext): SandboxAdapter => {
    const actorKey = (ctx as { actorKey?: unknown } | undefined)?.actorKey
    if (
      sandbox.isDefaultSandboxId &&
      typeof sandbox.forActor === 'function' &&
      typeof actorKey === 'string' &&
      actorKey.trim().length > 0
    ) {
      return sandbox.forActor(actorKey)
    }
    return sandbox
  }

  const tools: SandboxTool[] = [
    {
      name: 'bash_exec',
      description:
        'Execute a shell command inside the isolated sandbox container (/workspace). Output exceeding maxOutputChars is safely capped.',
      requireApproval: requireExecApproval,
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command line to execute',
          },
          cwd: {
            type: 'string',
            description: 'Optional working directory inside the workspace',
          },
          timeout_ms: {
            type: 'integer',
            minimum: 1,
            description: 'Optional execution timeout in milliseconds',
          },
          stdin: {
            type: 'string',
            description: 'Optional standard input string piped to the command',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      async execute(args: Record<string, unknown>, ctx?: ToolExecuteContext) {
        const command = String(args.command ?? '')
        const cwd = typeof args.cwd === 'string' ? args.cwd : undefined
        const timeoutRaw = args.timeout_ms ?? args.timeoutMs
        const timeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined
        const stdin = typeof args.stdin === 'string' ? args.stdin : undefined
        const execOpts: SandboxExecOptions = {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(stdin !== undefined ? { stdin } : {}),
          ...(opts?.network !== undefined ? { network: opts.network } : {}),
        }

        const activeSandbox = resolveEffectiveSandbox(ctx)
        const emit = ctx?.emit
        const res =
          typeof activeSandbox.execStream === 'function'
            ? await activeSandbox.execStream(command, {
                ...execOpts,
                ...(ctx?.signal ? { signal: ctx.signal } : {}),
                ...(emit
                  ? {
                      onStdout: (chunk: string) =>
                        emit({ type: 'tool_output_delta', stream: 'stdout', chunk }),
                      onStderr: (chunk: string) =>
                        emit({ type: 'tool_output_delta', stream: 'stderr', chunk }),
                    }
                  : {}),
              })
            : await activeSandbox.exec(command, execOpts)

        const runnerTruncated = Boolean(res.truncated)
        const stdoutTruncated = Boolean(res.stdoutTruncated) || res.stdout.length > maxOutputChars
        const stderrTruncated = Boolean(res.stderrTruncated) || res.stderr.length > maxOutputChars
        const truncated = runnerTruncated || stdoutTruncated || stderrTruncated
        const stdout = res.stdout.length > maxOutputChars ? res.stdout.slice(0, maxOutputChars) : res.stdout
        const stderr = res.stderr.length > maxOutputChars ? res.stderr.slice(0, maxOutputChars) : res.stderr
        const terminalStatus: SandboxExecTerminalStatus =
          res.status ??
          (res.cancelled
            ? 'canceled'
            : res.timedOut
              ? 'timed_out'
              : res.exitCode === 0
                ? 'completed'
                : res.exitCode === null
                  ? 'incomplete'
                  : 'failed')
        const ok =
          res.ok !== undefined
            ? res.ok
            : terminalStatus === 'completed' && res.exitCode === 0 && !res.timedOut && !res.cancelled

        if (opts?.onUsage) {
          const provider = opts.provider ?? activeSandbox.provider ?? 'http-runner'
          const spec = opts.spec ?? activeSandbox.spec ?? 'default'
          const { billedSeconds, estimatedCostUsd } = estimateSandboxExecCostUsd(
            provider,
            res.durationMs,
            opts.pricingUsdPerSec,
          )
          const ctxMeta = (ctx as { meta?: Record<string, unknown> } | undefined)?.meta
          const ctxIsQa =
            ctxMeta?.isQa === true || ctxMeta?.is_qa === true ? true : undefined
          const ctxTrafficClass =
            ctxMeta?.trafficClass === 'qa' || ctxMeta?.traffic_class === 'qa'
              ? ('qa' as const)
              : undefined
          const qaFields = normalizeSandboxCostQaFields({
            isQa: opts.isQa,
            trafficClass: opts.trafficClass,
            fallbackIsQa: ctxIsQa,
            fallbackTrafficClass: ctxTrafficClass,
          })
          const usageEvent: SandboxUsageEvent = {
            sandboxId: activeSandbox.id,
            provider,
            spec,
            durationMs: res.durationMs,
            billedSeconds,
            estimatedCostUsd,
            exitCode: res.exitCode,
            timedOut: Boolean(res.timedOut),
            cancelled: Boolean(res.cancelled),
            occurredAt: new Date().toISOString(),
            ...(qaFields.isQa !== undefined ? { isQa: qaFields.isQa } : {}),
            ...(qaFields.trafficClass !== undefined ? { trafficClass: qaFields.trafficClass } : {}),
          }
          try {
            await opts.onUsage(usageEvent)
          } catch {
            // Best-effort telemetry; never fail tool execution on billing callback error
          }
        }

        return {
          ok,
          status: terminalStatus,
          exit_code: res.exitCode,
          stdout,
          stderr,
          duration_ms: res.durationMs,
          timed_out: res.timedOut,
          truncated,
          stdout_truncated: stdoutTruncated,
          stderr_truncated: stderrTruncated,
          ...(res.cancelled ? { cancelled: true, canceled: true } : {}),
          ...(res.error ? { error: res.error } : {}),
        }
      },
    },
  ]

  if (typeof sandbox.exposePort === 'function') {
    tools.push({
      name: 'sandbox_expose_port',
      description: 'Expose a TCP port running inside the sandbox container as an external preview URL.',
      requireApproval: requireExecApproval,
      parameters: {
        type: 'object',
        properties: {
          port: {
            type: 'integer',
            minimum: 1,
            maximum: 65535,
            description: 'TCP port number inside the container (1-65535)',
          },
          hostname: {
            type: 'string',
            description: 'Optional preview hostname hint',
          },
        },
        required: ['port'],
        additionalProperties: false,
      },
      async execute(args: Record<string, unknown>, ctx?: ToolExecuteContext) {
        const activeSandbox = resolveEffectiveSandbox(ctx)
        const port = Number(args.port)
        const hostname = typeof args.hostname === 'string' ? args.hostname : undefined
        return activeSandbox.exposePort!(port, hostname ? { hostname } : undefined)
      },
    })
  }

  const baseFsTools = createWorkspaceFsTools(sandbox.fs, {
    readOnly: opts?.readOnlyFs,
    requireWriteApproval: opts?.requireWriteApproval,
  })
  if (sandbox.isDefaultSandboxId && typeof sandbox.forActor === 'function') {
    const scopedFsToolsCache = new Map<string, Map<string, SandboxTool>>()
    for (const fsTool of baseFsTools) {
      tools.push({
        ...fsTool,
        async execute(args: Record<string, unknown>, ctx?: ToolExecuteContext) {
          const activeSandbox = resolveEffectiveSandbox(ctx)
          if (activeSandbox === sandbox) {
            return fsTool.execute(args, ctx)
          }
          let byName = scopedFsToolsCache.get(activeSandbox.id)
          if (!byName) {
            if (scopedFsToolsCache.size >= 128) {
              const oldestKey = scopedFsToolsCache.keys().next().value
              if (oldestKey !== undefined) {
                scopedFsToolsCache.delete(oldestKey)
              }
            }
            byName = new Map(
              createWorkspaceFsTools(activeSandbox.fs, {
                readOnly: opts?.readOnlyFs,
                requireWriteApproval: opts?.requireWriteApproval,
              }).map((t) => [t.name, t]),
            )
            scopedFsToolsCache.set(activeSandbox.id, byName)
          }
          const delegated = byName.get(fsTool.name) ?? fsTool
          return delegated.execute(args, ctx)
        },
      })
    }
  } else {
    tools.push(...baseFsTools)
  }

  return tools
}
