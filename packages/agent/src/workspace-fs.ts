import { AisaasError } from '@aisaaskit/core'
import type { SqlDatabaseAdapter, SqlDialect } from '@aisaaskit/kit/adapters'
import type { JsonSchemaObject } from '@aisaaskit/kit/ai'
import {
  assertOwnerStorageKey,
  buildOwnerStorageKey,
  type ObjectStorageAdapter,
} from '@aisaaskit/kit/storage'

export type { JsonSchemaObject }

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const SQL_BINARY_PREFIX = '__aisaas_b64__:'
const SQL_ESCAPED_TEXT_PREFIX = '__aisaas_txt__:'
const BASE64_ENCODE_CHUNK_BYTES = 24_576 // multiple of 3 so non-final chunks have no '=' padding
const BASE64_DECODE_CHUNK_CHARS = 32_768 // multiple of 4

function encodeBase64EdgeSafe(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ''
  const parts: string[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_ENCODE_CHUNK_BYTES) {
    const end = Math.min(offset + BASE64_ENCODE_CHUNK_BYTES, bytes.byteLength)
    let binary = ''
    for (let i = offset; i < end; i++) {
      binary += String.fromCharCode(bytes[i])
    }
    parts.push(btoa(binary))
  }
  return parts.join('')
}

function decodeBase64EdgeSafe(b64: string): Uint8Array {
  if (b64.length === 0) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let totalLen = 0
  for (let offset = 0; offset < b64.length; offset += BASE64_DECODE_CHUNK_CHARS) {
    const slice = b64.slice(offset, offset + BASE64_DECODE_CHUNK_CHARS)
    const binary = atob(slice)
    const chunk = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      chunk[i] = binary.charCodeAt(i)
    }
    chunks.push(chunk)
    totalLen += chunk.byteLength
  }
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(totalLen)
  let pos = 0
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.byteLength
  }
  return out
}

function tryDecodeCleanUtf8WithoutNull(bytes: Uint8Array): string | null {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return null
  }
  try {
    return fatalUtf8Decoder.decode(bytes)
  } catch {
    return null
  }
}

function isBinaryContentType(contentType?: string): boolean {
  if (!contentType) return false
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!mime || mime === 'image/svg+xml') return false
  if (
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/') ||
    mime.startsWith('font/')
  ) {
    return true
  }
  return (
    mime === 'application/pdf' ||
    mime === 'application/octet-stream' ||
    mime === 'application/zip' ||
    mime === 'application/gzip' ||
    mime === 'application/x-tar' ||
    mime === 'application/wasm' ||
    mime.startsWith('application/vnd.')
  )
}

function encodeSqlStoredContent(
  content: string | Uint8Array,
  bytes: Uint8Array,
  contentType?: string,
): string {
  if (typeof content === 'string') {
    if (content.includes('\0')) {
      return `${SQL_BINARY_PREFIX}${encodeBase64EdgeSafe(bytes)}`
    }
    if (content.startsWith(SQL_BINARY_PREFIX) || content.startsWith(SQL_ESCAPED_TEXT_PREFIX)) {
      return `${SQL_ESCAPED_TEXT_PREFIX}${content}`
    }
    return content
  }

  if (isBinaryContentType(contentType)) {
    return `${SQL_BINARY_PREFIX}${encodeBase64EdgeSafe(bytes)}`
  }
  const cleanUtf8 = tryDecodeCleanUtf8WithoutNull(bytes)
  if (cleanUtf8 === null) {
    return `${SQL_BINARY_PREFIX}${encodeBase64EdgeSafe(bytes)}`
  }
  if (cleanUtf8.startsWith(SQL_BINARY_PREFIX) || cleanUtf8.startsWith(SQL_ESCAPED_TEXT_PREFIX)) {
    return `${SQL_ESCAPED_TEXT_PREFIX}${cleanUtf8}`
  }
  return cleanUtf8
}

function decodeSqlStoredContentToText(stored: string): string {
  if (stored.startsWith(SQL_BINARY_PREFIX)) {
    return decoder.decode(decodeBase64EdgeSafe(stored.slice(SQL_BINARY_PREFIX.length)))
  }
  if (stored.startsWith(SQL_ESCAPED_TEXT_PREFIX)) {
    return stored.slice(SQL_ESCAPED_TEXT_PREFIX.length)
  }
  return stored
}

function decodeSqlStoredContentToBytes(stored: string): Uint8Array {
  if (stored.startsWith(SQL_BINARY_PREFIX)) {
    return decodeBase64EdgeSafe(stored.slice(SQL_BINARY_PREFIX.length))
  }
  if (stored.startsWith(SQL_ESCAPED_TEXT_PREFIX)) {
    return encoder.encode(stored.slice(SQL_ESCAPED_TEXT_PREFIX.length))
  }
  return encoder.encode(stored)
}

const DEFAULT_WORKSPACE_ROOT = '/workspace'
const DEFAULT_R2_CATEGORY = 'workspace-fs'
const DEFAULT_SQL_TABLE = 'agent_workspace_files'
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024 // 10 MiB
const DEFAULT_SQLITE_SAFE_FILE_BYTES = 900 * 1024 // 900 KiB safe margin under Cloudflare D1 1 MB row/param limit
const DEFAULT_D1_SAFE_ROW_PAYLOAD_BYTES = 950_000 // 950 KB ceiling for stored SQL TEXT (incl. base64 expansion)
const DEFAULT_TOOL_READ_MAX_BYTES = 65_536 // 64 KiB
const SAFE_STORAGE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const SAFE_SQL_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/

// ============================================================================
// Shared LLM Tool Definition Contract
// ============================================================================

/** Event a tool may emit while running (forwarded by the agent loop as SSE `tool_output_delta`). */
export interface ToolExecuteEmitEvent {
  type: 'tool_output_delta'
  stream: 'stdout' | 'stderr'
  chunk: string
}

/**
 * Minimal execution context passed as the 2nd `execute` argument by the agent loop
 * (`AgentToolContext` is a superset). Optional so single-argument tools keep working.
 */
export interface ToolExecuteContext {
  toolCallId?: string
  signal?: AbortSignal
  emit?: (event: ToolExecuteEmitEvent) => void
}

export interface AgentToolDefinition<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> {
  name: string
  description: string
  parameters: JsonSchemaObject
  requireApproval?: boolean | ((args: TArgs, ctx?: ToolExecuteContext) => boolean)
  execute: (args: TArgs, ctx?: ToolExecuteContext) => Promise<TResult>
}

export type WorkspaceFsTool<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> = AgentToolDefinition<TArgs, TResult>

// ============================================================================
// Unified AgentWorkspaceFS Types
// ============================================================================

export interface WorkspaceReadOptions {
  /** 1-based inclusive start line */
  startLine?: number
  /** 1-based inclusive end line */
  endLine?: number
  /** Maximum UTF-8 bytes to return before truncating */
  maxBytes?: number
}

export interface WorkspaceReadResult {
  path: string
  content: string
  size: number
  totalLines: number
  startLine: number
  endLine: number
  truncated: boolean
  updatedAt?: string
}

export interface WorkspaceWriteOptions {
  contentType?: string
}

export interface WorkspaceFileEdit {
  target: string
  replacement: string
}

export interface WorkspaceEditResult {
  path: string
  appliedEdits: number
  replacements: number
  size: number
  totalLines: number
  updatedAt: string
}

export interface WorkspaceFileStat {
  path: string
  size: number
  contentType?: string
  updatedAt?: string
}

export interface WorkspaceListOptions {
  recursive?: boolean
}

export interface AgentWorkspaceFS {
  read(path: string, opts?: WorkspaceReadOptions): Promise<WorkspaceReadResult>
  write(
    path: string,
    content: string | Uint8Array,
    opts?: WorkspaceWriteOptions,
  ): Promise<WorkspaceFileStat>
  edit(
    path: string,
    edits: ReadonlyArray<WorkspaceFileEdit>,
  ): Promise<WorkspaceEditResult>
  list(dirPath?: string, opts?: WorkspaceListOptions): Promise<WorkspaceFileStat[]>
  stat(path: string): Promise<WorkspaceFileStat | null>
  delete(path: string): Promise<boolean>
  /** Optional raw-bytes read (used by `GET /files/download` for binary files). */
  readBytes?(path: string): Promise<Uint8Array | null>
}

// ============================================================================
// Strict Workspace Path Normalization
// ============================================================================

export interface NormalizeWorkspacePathOptions {
  /** Allow resolving to `""` (workspace root), used for `list(dirPath?)` */
  allowEmpty?: boolean
  /** Virtual workspace POSIX root allowed as a leading prefix (default: `"/workspace"`) */
  workspaceRoot?: string
}

function normalizePosixRoot(rawRoot?: string): string {
  const cleaned = (rawRoot ?? DEFAULT_WORKSPACE_ROOT).trim().replaceAll('\\', '/').replace(/\/+$/, '')
  if (!cleaned.startsWith('/') || cleaned.length <= 1) {
    return DEFAULT_WORKSPACE_ROOT
  }
  return cleaned
}

/**
 * Strictly normalizes a workspace file/directory path into a clean relative POSIX path
 * (e.g. `"src/utils/helper.ts"`), rejecting:
 * - Null bytes (`\0`)
 * - Parent directory traversal (`..`) anywhere in the path
 * - Leading host paths outside the workspace root (e.g. `/etc/passwd`, `/Users/...`, `C:\...`, `~/...`, `file://...`)
 */
export function normalizeWorkspacePath(
  rawPath: string,
  opts?: NormalizeWorkspacePathOptions,
): string {
  if (typeof rawPath !== 'string') {
    throw new AisaasError('VALIDATION_ERROR', 'Workspace path must be a string')
  }
  if (rawPath.includes('\0')) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'Invalid workspace path: null bytes are forbidden',
    )
  }

  const trimmed = rawPath.trim()
  const unified = trimmed.replaceAll('\\', '/')

  if (
    /^[a-zA-Z]:/.test(unified) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(unified) ||
    unified === '~' ||
    unified.startsWith('~/') ||
    trimmed.startsWith('\\\\') ||
    unified.startsWith('//')
  ) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid workspace path "${rawPath}": host paths and URI schemes outside workspace root are forbidden`,
    )
  }

  // Reject any ".." segment BEFORE collapsing or stripping root prefixes
  const rawSegments = unified.split('/')
  for (const seg of rawSegments) {
    if (seg === '..') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid workspace path "${rawPath}": path traversal ("..") is forbidden`,
      )
    }
  }

  const root = normalizePosixRoot(opts?.workspaceRoot)
  let relative = unified
  if (unified.startsWith('/')) {
    if (unified === root) {
      relative = ''
    } else if (unified.startsWith(`${root}/`)) {
      relative = unified.slice(root.length + 1)
    } else {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid workspace path "${rawPath}": leading host path is outside workspace root "${root}"`,
      )
    }
  }

  const segments = relative
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')

  for (const seg of segments) {
    if (seg === '..') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid workspace path "${rawPath}": path traversal ("..") is forbidden`,
      )
    }
  }

  const normalized = segments.join('/')
  if (!normalized && !opts?.allowEmpty) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid workspace path "${rawPath}": must resolve to a file within the workspace`,
    )
  }

  return normalized
}

// ============================================================================
// Shared Content Pagination & Atomic Multi-Edit Helpers
// ============================================================================

function truncateUtf8Cleanly(input: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = encoder.encode(input)
  if (bytes.byteLength <= maxBytes) {
    return { text: input, truncated: false }
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: bytes.byteLength > 0 }
  }

  // Walk backward from maxBytes cut boundary to avoid splitting a multi-byte UTF-8 sequence
  let cut = maxBytes
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) {
    cut -= 1
  }
  if (cut < maxBytes) {
    const lead = bytes[cut]
    const seqLen =
      (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : 4
    if (cut + seqLen <= maxBytes) {
      cut += seqLen
    }
  }

  return {
    text: decoder.decode(bytes.subarray(0, cut)),
    truncated: true,
  }
}

export function countWorkspaceLines(content: string): number {
  return content.length === 0 ? 0 : content.split('\n').length
}

export function paginateWorkspaceContent(
  normalizedPath: string,
  fullContent: string,
  totalByteSize: number,
  opts?: WorkspaceReadOptions,
  updatedAt?: string,
): WorkspaceReadResult {
  if (opts?.startLine !== undefined) {
    if (!Number.isInteger(opts.startLine) || opts.startLine < 1) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `startLine must be an integer >= 1 (received ${String(opts.startLine)})`,
      )
    }
  }
  if (opts?.endLine !== undefined) {
    const minEnd = opts.startLine ?? 1
    if (!Number.isInteger(opts.endLine) || opts.endLine < minEnd) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `endLine must be an integer >= startLine (${minEnd}) (received ${String(opts.endLine)})`,
      )
    }
  }
  if (opts?.maxBytes !== undefined) {
    if (!Number.isInteger(opts.maxBytes) || opts.maxBytes < 1) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `maxBytes must be an integer >= 1 (received ${String(opts.maxBytes)})`,
      )
    }
  }

  const lines = fullContent.length === 0 ? [] : fullContent.split('\n')
  const totalLines = lines.length

  if (totalLines === 0) {
    return {
      path: normalizedPath,
      content: '',
      size: totalByteSize,
      totalLines: 0,
      startLine: opts?.startLine ?? 1,
      endLine: 0,
      truncated: false,
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  const startLine = opts?.startLine ?? 1
  if (startLine > totalLines) {
    return {
      path: normalizedPath,
      content: '',
      size: totalByteSize,
      totalLines,
      startLine,
      endLine: totalLines,
      truncated: false,
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  const endLine =
    opts?.endLine !== undefined ? Math.min(totalLines, opts.endLine) : totalLines
  const lineSliced = lines.slice(startLine - 1, endLine).join('\n')
  const hasMoreLinesAfter = endLine < totalLines

  if (opts?.maxBytes !== undefined) {
    const { text, truncated: byteTruncated } = truncateUtf8Cleanly(lineSliced, opts.maxBytes)
    return {
      path: normalizedPath,
      content: text,
      size: totalByteSize,
      totalLines,
      startLine,
      endLine,
      truncated: hasMoreLinesAfter || byteTruncated,
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  return {
    path: normalizedPath,
    content: lineSliced,
    size: totalByteSize,
    totalLines,
    startLine,
    endLine,
    truncated: hasMoreLinesAfter,
    ...(updatedAt ? { updatedAt } : {}),
  }
}

/**
 * Validates and applies multiple `{ target, replacement }` edits atomically against the
 * pre-call file snapshot. If ANY target is missing or edits overlap, throws `VALIDATION_ERROR`
 * before any write occurs.
 */
export function applyAtomicFileEdits(
  normalizedPath: string,
  originalContent: string,
  edits: ReadonlyArray<WorkspaceFileEdit>,
): { content: string; replacements: number } {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `edit("${normalizedPath}") requires at least one { target, replacement } entry`,
    )
  }

  interface MatchedSpan {
    start: number
    end: number
    replacement: string
    editIndex: number
  }

  const spans: MatchedSpan[] = []

  for (let i = 0; i < edits.length; i++) {
    const item = edits[i]
    if (!item || typeof item.target !== 'string' || typeof item.replacement !== 'string') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid edit at index ${i} for "${normalizedPath}": target and replacement must be strings`,
      )
    }
    if (item.target.length === 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid edit at index ${i} for "${normalizedPath}": target must be non-empty`,
      )
    }

    let searchFrom = 0
    let foundForThisEdit = 0
    while (searchFrom <= originalContent.length) {
      const idx = originalContent.indexOf(item.target, searchFrom)
      if (idx === -1) break
      spans.push({
        start: idx,
        end: idx + item.target.length,
        replacement: item.replacement,
        editIndex: i,
      })
      foundForThisEdit += 1
      searchFrom = idx + item.target.length
    }

    if (foundForThisEdit === 0) {
      const preview =
        item.target.length > 80 ? `${item.target.slice(0, 80)}...` : item.target
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Atomic edit failed for "${normalizedPath}": target at index ${i} not found ("${preview}")`,
      )
    }
  }

  spans.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end))

  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1]
    const curr = spans[i]
    if (curr.start < prev.end) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Atomic edit failed for "${normalizedPath}": edits ${prev.editIndex} and ${curr.editIndex} overlap`,
      )
    }
  }

  let out = ''
  let cursor = 0
  for (const span of spans) {
    out += originalContent.slice(cursor, span.start)
    out += span.replacement
    cursor = span.end
  }
  out += originalContent.slice(cursor)

  return { content: out, replacements: spans.length }
}

function toBytes(content: string | Uint8Array): Uint8Array {
  if (typeof content === 'string') return encoder.encode(content)
  if (content instanceof Uint8Array) return content
  throw new AisaasError('VALIDATION_ERROR', 'Workspace file content must be a string or Uint8Array')
}

function assertMaxFileBytes(normalizedPath: string, byteLength: number, maxFileBytes: number): void {
  if (byteLength > maxFileBytes) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `File "${normalizedPath}" size (${byteLength} bytes) exceeds maxFileBytes (${maxFileBytes})`,
    )
  }
}

function filterByDirectory(
  allFiles: WorkspaceFileStat[],
  dirPath: string,
  opts?: WorkspaceListOptions,
): WorkspaceFileStat[] {
  const recursive = opts?.recursive ?? true
  const inDir =
    dirPath === ''
      ? allFiles
      : allFiles.filter((f) => f.path.startsWith(`${dirPath}/`))

  const filtered = recursive
    ? inDir
    : inDir.filter((f) => {
        const rel = dirPath === '' ? f.path : f.path.slice(dirPath.length + 1)
        return !rel.includes('/')
      })

  return filtered.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

// ============================================================================
// 1a. Cloudflare R2 Tenant-Isolated Workspace FS (Zero Container Overhead)
// ============================================================================

export interface R2WorkspaceFsOptions {
  storage: ObjectStorageAdapter
  ownerId: string
  prefix?: string
  maxFileBytes?: number
}

/**
 * Bijective, directory-prefix-preserving encoder that maps any normalized POSIX workspace path
 * (including nested slashes, leading dots, spaces, `@`, and UTF-8) into a single `SAFE_SEGMENT`
 * key accepted by `storage.putOwned` / `buildOwnerStorageKey`:
 * - Prefix: `f_` (always starts with alphanumeric)
 * - `/` directory separator -> `--`
 * - `[a-zA-Z0-9]` -> literal
 * - Any other UTF-8 byte (including `_`, `-`, `.`) -> `_<2-digit-hex>`
 */
function encodeSegmentBytes(segment: string): string {
  const bytes = encoder.encode(segment)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (
      (b >= 0x30 && b <= 0x39) ||
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a)
    ) {
      out += String.fromCharCode(b)
    } else {
      out += `_${b.toString(16).padStart(2, '0')}`
    }
  }
  return out
}

function decodeSegmentBytes(encoded: string): string {
  const bytes: number[] = []
  let i = 0
  while (i < encoded.length) {
    if (encoded[i] === '_' && i + 2 < encoded.length) {
      const hex = encoded.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16))
        i += 3
        continue
      }
    }
    bytes.push(encoded.charCodeAt(i))
    i += 1
  }
  return decoder.decode(new Uint8Array(bytes))
}

function encodeWorkspacePathToOwnedFilename(normalizedPath: string): string {
  const encodedSegments = normalizedPath.split('/').map((seg) => encodeSegmentBytes(seg))
  return `f_${encodedSegments.join('--')}`
}

function encodeDirectoryToOwnedFilenamePrefix(normalizedDir: string): string {
  if (!normalizedDir) return 'f_'
  const encodedSegments = normalizedDir.split('/').map((seg) => encodeSegmentBytes(seg))
  return `f_${encodedSegments.join('--')}--`
}

function decodeOwnedFilenameToWorkspacePath(ownedFilename: string): string | null {
  if (!ownedFilename.startsWith('f_')) return null
  const body = ownedFilename.slice(2)
  if (!body) return null
  const parts = body.split('--')
  if (parts.some((p) => p.length === 0)) return null
  return parts.map((p) => decodeSegmentBytes(p)).join('/')
}

function resolveOwnedCategory(rawPrefix?: string): string {
  const trimmed = rawPrefix?.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed) return DEFAULT_R2_CATEGORY
  if (SAFE_STORAGE_SEGMENT.test(trimmed) && !trimmed.includes('..')) {
    return trimmed
  }
  return `p_${trimmed.split('/').filter(Boolean).map(encodeSegmentBytes).join('--')}`
}

/**
 * Wraps `ObjectStorageAdapter` (`createCloudflareR2Storage`) with tenant-isolated keys
 * (`putOwned` / `getOwned` / `list` / `deleteOwned`) to expose a zero-container persistent
 * virtual filesystem for Edge Workers.
 */
export function createR2WorkspaceFS(options: R2WorkspaceFsOptions): AgentWorkspaceFS {
  const ownerId = options.ownerId?.trim()
  if (!ownerId) {
    throw new AisaasError('FORBIDDEN', 'ownerId is required for R2WorkspaceFS tenant isolation')
  }
  const storage = options.storage
  const category = resolveOwnedCategory(options.prefix)
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES

  // `owners/<encodedOwner>/<category>/`
  const categoryMarkerKey = buildOwnerStorageKey(ownerId, category, 'f_root')
  const categoryKeyPrefix = categoryMarkerKey.slice(0, -'f_root'.length)

  const toStorageKey = (normalizedPath: string): { filename: string; storageKey: string } => {
    const filename = encodeWorkspacePathToOwnedFilename(normalizedPath)
    const storageKey = buildOwnerStorageKey(ownerId, category, filename)
    return { filename, storageKey }
  }

  const fs: AgentWorkspaceFS = {
    async read(path: string, opts?: WorkspaceReadOptions): Promise<WorkspaceReadResult> {
      const normalized = normalizeWorkspacePath(path)
      const { storageKey } = toStorageKey(normalized)
      const obj = await storage.getOwned(ownerId, storageKey)
      if (!obj) {
        throw new AisaasError('NOT_FOUND', `Workspace file not found: "${normalized}"`)
      }
      const updatedAt =
        obj.customMetadata?.updated_at ?? obj.lastModified?.toISOString()
      return paginateWorkspaceContent(normalized, obj.text(), obj.size, opts, updatedAt)
    },

    async readBytes(path: string): Promise<Uint8Array | null> {
      const normalized = normalizeWorkspacePath(path)
      const { storageKey } = toStorageKey(normalized)
      const obj = await storage.getOwned(ownerId, storageKey)
      return obj ? obj.body : null
    },

    async write(
      path: string,
      content: string | Uint8Array,
      opts?: WorkspaceWriteOptions,
    ): Promise<WorkspaceFileStat> {
      const normalized = normalizeWorkspacePath(path)
      const bytes = toBytes(content)
      assertMaxFileBytes(normalized, bytes.byteLength, maxFileBytes)
      const { filename } = toStorageKey(normalized)
      const updatedAt = new Date().toISOString()

      const res = await storage.putOwned(ownerId, category, filename, bytes, {
        contentType: opts?.contentType ?? 'text/plain; charset=utf-8',
        customMetadata: {
          workspace_path: normalized,
          updated_at: updatedAt,
        },
      })

      return {
        path: normalized,
        size: res.size,
        contentType: res.contentType ?? opts?.contentType ?? 'text/plain; charset=utf-8',
        updatedAt,
      }
    },

    async edit(
      path: string,
      edits: ReadonlyArray<WorkspaceFileEdit>,
    ): Promise<WorkspaceEditResult> {
      const normalized = normalizeWorkspacePath(path)
      const { storageKey } = toStorageKey(normalized)
      const existing = await storage.getOwned(ownerId, storageKey)
      if (!existing) {
        throw new AisaasError('NOT_FOUND', `Workspace file not found: "${normalized}"`)
      }
      const cleanOriginal =
        existing.body instanceof Uint8Array
          ? tryDecodeCleanUtf8WithoutNull(existing.body)
          : (() => {
              const txt = existing.text()
              return txt.includes('\0') || txt.includes('\uFFFD') ? null : txt
            })()
      if (cleanOriginal === null) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Cannot apply text edits to binary workspace file "${normalized}"`,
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
      const normalizedDir = normalizeWorkspacePath(dirPath ?? '', { allowEmpty: true })
      const listPrefix = `${categoryKeyPrefix}${encodeDirectoryToOwnedFilenamePrefix(normalizedDir)}`

      const entries: WorkspaceFileStat[] = []
      let cursor: string | undefined
      do {
        const page = await storage.list({ prefix: listPrefix, cursor })
        for (const obj of page.objects) {
          assertOwnerStorageKey(obj.key, ownerId)
          if (!obj.key.startsWith(categoryKeyPrefix)) continue
          const ownedFilename = obj.key.slice(categoryKeyPrefix.length)
          const decodedPath =
            obj.customMetadata?.workspace_path ??
            decodeOwnedFilenameToWorkspacePath(ownedFilename)
          if (!decodedPath) continue
          entries.push({
            path: decodedPath,
            size: obj.size,
            ...(obj.contentType ? { contentType: obj.contentType } : {}),
            ...(obj.customMetadata?.updated_at
              ? { updatedAt: obj.customMetadata.updated_at }
              : obj.lastModified
                ? { updatedAt: obj.lastModified.toISOString() }
                : {}),
          })
        }
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)

      return filterByDirectory(entries, normalizedDir, opts)
    },

    async stat(path: string): Promise<WorkspaceFileStat | null> {
      const normalized = normalizeWorkspacePath(path)
      const { storageKey } = toStorageKey(normalized)
      assertOwnerStorageKey(storageKey, ownerId)
      const head = await storage.head(storageKey)
      if (!head) return null
      return {
        path: normalized,
        size: head.size,
        ...(head.contentType ? { contentType: head.contentType } : {}),
        ...(head.customMetadata?.updated_at
          ? { updatedAt: head.customMetadata.updated_at }
          : head.lastModified
            ? { updatedAt: head.lastModified.toISOString() }
            : {}),
      }
    },

    async delete(path: string): Promise<boolean> {
      const normalized = normalizeWorkspacePath(path)
      const { storageKey } = toStorageKey(normalized)
      assertOwnerStorageKey(storageKey, ownerId)
      const existing = await storage.head(storageKey)
      if (!existing) return false
      await storage.deleteOwned(ownerId, storageKey)
      return true
    },
  }

  return fs
}

// ============================================================================
// 1b. SQL Workspace FS (Cloudflare D1 / Durable Object SQLite / Postgres / MySQL)
// ============================================================================

export interface SqlWorkspaceFsOptions {
  db: SqlDatabaseAdapter
  ownerId: string
  tableName?: string
  maxFileBytes?: number
}

export interface SqlWorkspaceFS extends AgentWorkspaceFS {
  ensureSchema(): Promise<void>
  readBytes(path: string): Promise<Uint8Array | null>
}

export function buildWorkspaceFsSchemaStatement(
  tableName = DEFAULT_SQL_TABLE,
  _dialect: SqlDialect = 'sqlite',
): string {
  if (!SAFE_SQL_IDENTIFIER.test(tableName)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL tableName "${tableName}": must match ${SAFE_SQL_IDENTIFIER.source}`,
    )
  }
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
  owner_id VARCHAR(255) NOT NULL,
  path VARCHAR(512) NOT NULL,
  content TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  content_type TEXT,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (owner_id, path)
)`
}

/**
 * Stores workspace files in Cloudflare D1, Durable Object SQLite, Node SQLite, PostgreSQL, or MySQL
 * (`agent_workspace_files` table, auto-migrated lazily and via `ensureSchema()`).
 */
export function createSqlWorkspaceFS(options: SqlWorkspaceFsOptions): SqlWorkspaceFS {
  const ownerId = options.ownerId?.trim()
  if (!ownerId) {
    throw new AisaasError('FORBIDDEN', 'ownerId is required for SqlWorkspaceFS tenant isolation')
  }
  const db = options.db
  const dialect: SqlDialect = db.dialect ?? 'sqlite'
  const table = options.tableName ?? DEFAULT_SQL_TABLE
  const ddl = buildWorkspaceFsSchemaStatement(table, dialect)
  const explicitMaxFileBytes = options.maxFileBytes
  const maxFileBytes =
    explicitMaxFileBytes ??
    (dialect === 'sqlite' ? DEFAULT_SQLITE_SAFE_FILE_BYTES : DEFAULT_MAX_FILE_BYTES)

  let schemaPromise: Promise<void> | null = null

  const ensureSchema = (): Promise<void> => {
    if (!schemaPromise) {
      schemaPromise = db
        .run(ddl)
        .then(() => undefined)
        .catch((err) => {
          schemaPromise = null
          throw err
        })
    }
    return schemaPromise
  }

  const fs: SqlWorkspaceFS = {
    ensureSchema,

    async read(path: string, opts?: WorkspaceReadOptions): Promise<WorkspaceReadResult> {
      const normalized = normalizeWorkspacePath(path)
      await ensureSchema()
      const row = await db.first<{
        content: string
        size_bytes: number | string
        updated_at_ms: number | string
      }>(
        `SELECT content, size_bytes, updated_at_ms FROM ${table} WHERE owner_id = ? AND path = ?`,
        [ownerId, normalized],
      )
      if (!row) {
        throw new AisaasError('NOT_FOUND', `Workspace file not found: "${normalized}"`)
      }
      const updatedAt = new Date(Number(row.updated_at_ms)).toISOString()
      const decodedText = decodeSqlStoredContentToText(row.content)
      return paginateWorkspaceContent(
        normalized,
        decodedText,
        Number(row.size_bytes),
        opts,
        updatedAt,
      )
    },

    async readBytes(path: string): Promise<Uint8Array | null> {
      const normalized = normalizeWorkspacePath(path)
      await ensureSchema()
      const row = await db.first<{ content: string }>(
        `SELECT content FROM ${table} WHERE owner_id = ? AND path = ?`,
        [ownerId, normalized],
      )
      if (!row) return null
      return decodeSqlStoredContentToBytes(row.content)
    },

    async write(
      path: string,
      content: string | Uint8Array,
      opts?: WorkspaceWriteOptions,
    ): Promise<WorkspaceFileStat> {
      const normalized = normalizeWorkspacePath(path)
      const bytes = toBytes(content)
      if (bytes.byteLength > maxFileBytes) {
        const d1Hint =
          explicitMaxFileBytes === undefined && dialect === 'sqlite'
            ? ' Cloudflare D1 / SQLite enforces a ~1 MB per-row parameter limit; use createR2WorkspaceFS for larger files or pass an explicit maxFileBytes override on non-D1 SQLite/Postgres.'
            : ''
        throw new AisaasError(
          'VALIDATION_ERROR',
          `File "${normalized}" size (${bytes.byteLength} bytes) exceeds maxFileBytes (${maxFileBytes}).${d1Hint}`,
        )
      }
      const storedContent = encodeSqlStoredContent(content, bytes, opts?.contentType)
      const storedPayloadBytes = encoder.encode(storedContent).byteLength
      if (
        explicitMaxFileBytes === undefined &&
        dialect === 'sqlite' &&
        storedPayloadBytes > DEFAULT_D1_SAFE_ROW_PAYLOAD_BYTES
      ) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `File "${normalized}" (${bytes.byteLength} bytes, SQL encoded payload ${storedPayloadBytes} bytes) exceeds Cloudflare D1 / SQLite safe row limit (${DEFAULT_D1_SAFE_ROW_PAYLOAD_BYTES} bytes after base64 encoding). Use createR2WorkspaceFS for large binary artifacts or configure an explicit maxFileBytes override.`,
        )
      }
      const nowMs = Date.now()
      const contentType = opts?.contentType ?? 'text/plain; charset=utf-8'

      await ensureSchema()

      const upsertSql =
        dialect === 'mysql'
          ? `INSERT INTO ${table} (owner_id, path, content, size_bytes, content_type, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?) AS new_row
             ON DUPLICATE KEY UPDATE
               content = new_row.content,
               size_bytes = new_row.size_bytes,
               content_type = new_row.content_type,
               updated_at_ms = new_row.updated_at_ms`
          : `INSERT INTO ${table} (owner_id, path, content, size_bytes, content_type, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (owner_id, path) DO UPDATE SET
               content = excluded.content,
               size_bytes = excluded.size_bytes,
               content_type = excluded.content_type,
               updated_at_ms = excluded.updated_at_ms`

      try {
        await db.run(upsertSql, [
          ownerId,
          normalized,
          storedContent,
          bytes.byteLength,
          contentType,
          nowMs,
        ])
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err)
        if (/SQLITE_TOOBIG|too big|too large|row size|maximum.*size|D1_ERROR.*(?:size|length|limit|big)/i.test(rawMsg)) {
          throw new AisaasError(
            'VALIDATION_ERROR',
            `File "${normalized}" (${bytes.byteLength} bytes, SQL payload ${storedPayloadBytes} bytes) exceeds Cloudflare D1 / SQLite row binding limit (${rawMsg}). Use createR2WorkspaceFS for larger files.`,
          )
        }
        throw err
      }

      return {
        path: normalized,
        size: bytes.byteLength,
        contentType,
        updatedAt: new Date(nowMs).toISOString(),
      }
    },

    async edit(
      path: string,
      edits: ReadonlyArray<WorkspaceFileEdit>,
    ): Promise<WorkspaceEditResult> {
      const normalized = normalizeWorkspacePath(path)
      await ensureSchema()
      const row = await db.first<{
        content: string
        content_type: string | null
      }>(
        `SELECT content, content_type FROM ${table} WHERE owner_id = ? AND path = ?`,
        [ownerId, normalized],
      )
      if (!row) {
        throw new AisaasError('NOT_FOUND', `Workspace file not found: "${normalized}"`)
      }
      if (row.content.startsWith(SQL_BINARY_PREFIX)) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Cannot apply text edits to binary workspace file "${normalized}"`,
        )
      }
      const originalText = row.content.startsWith(SQL_ESCAPED_TEXT_PREFIX)
        ? row.content.slice(SQL_ESCAPED_TEXT_PREFIX.length)
        : row.content
      const { content: updated, replacements } = applyAtomicFileEdits(
        normalized,
        originalText,
        edits,
      )
      const stat = await fs.write(normalized, updated, {
        contentType: row.content_type ?? undefined,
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
      const normalizedDir = normalizeWorkspacePath(dirPath ?? '', { allowEmpty: true })
      await ensureSchema()

      const rows =
        normalizedDir === ''
          ? await db.query<{
              path: string
              size_bytes: number | string
              content_type: string | null
              updated_at_ms: number | string
            }>(
              `SELECT path, size_bytes, content_type, updated_at_ms FROM ${table} WHERE owner_id = ? ORDER BY path ASC`,
              [ownerId],
            )
          : await db.query<{
              path: string
              size_bytes: number | string
              content_type: string | null
              updated_at_ms: number | string
            }>(
              // ASCII '/' is 0x2F and '0' is 0x30, so [dir + '/', dir + '0') bounds exact descendants without LIKE wildcard issues
              `SELECT path, size_bytes, content_type, updated_at_ms FROM ${table} WHERE owner_id = ? AND path >= ? AND path < ? ORDER BY path ASC`,
              [ownerId, `${normalizedDir}/`, `${normalizedDir}0`],
            )

      const entries: WorkspaceFileStat[] = rows.map((r) => ({
        path: r.path,
        size: Number(r.size_bytes),
        ...(r.content_type ? { contentType: r.content_type } : {}),
        updatedAt: new Date(Number(r.updated_at_ms)).toISOString(),
      }))

      return filterByDirectory(entries, normalizedDir, opts)
    },

    async stat(path: string): Promise<WorkspaceFileStat | null> {
      const normalized = normalizeWorkspacePath(path)
      await ensureSchema()
      const row = await db.first<{
        path: string
        size_bytes: number | string
        content_type: string | null
        updated_at_ms: number | string
      }>(
        `SELECT path, size_bytes, content_type, updated_at_ms FROM ${table} WHERE owner_id = ? AND path = ?`,
        [ownerId, normalized],
      )
      if (!row) return null
      return {
        path: row.path,
        size: Number(row.size_bytes),
        ...(row.content_type ? { contentType: row.content_type } : {}),
        updatedAt: new Date(Number(row.updated_at_ms)).toISOString(),
      }
    },

    async delete(path: string): Promise<boolean> {
      const normalized = normalizeWorkspacePath(path)
      await ensureSchema()
      const res = await db.run(
        `DELETE FROM ${table} WHERE owner_id = ? AND path = ?`,
        [ownerId, normalized],
      )
      return res.changes > 0
    },
  }

  return fs
}

// ============================================================================
// 1c. Ephemeral In-Memory Workspace FS (Tests & Scratch Turns)
// ============================================================================

export interface MemoryWorkspaceFsOptions {
  initialFiles?: Record<string, string | Uint8Array>
  maxFileBytes?: number
}

export function createMemoryWorkspaceFS(options?: MemoryWorkspaceFsOptions): AgentWorkspaceFS {
  interface MemoryEntry {
    bytes: Uint8Array
    contentType: string
    updatedAtMs: number
  }

  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const files = new Map<string, MemoryEntry>()

  if (options?.initialFiles) {
    const nowMs = Date.now()
    for (const [rawPath, rawContent] of Object.entries(options.initialFiles)) {
      const normalized = normalizeWorkspacePath(rawPath)
      const bytes = new Uint8Array(toBytes(rawContent))
      assertMaxFileBytes(normalized, bytes.byteLength, maxFileBytes)
      files.set(normalized, {
        bytes,
        contentType: 'text/plain; charset=utf-8',
        updatedAtMs: nowMs,
      })
    }
  }

  const fs: AgentWorkspaceFS = {
    async read(path: string, opts?: WorkspaceReadOptions): Promise<WorkspaceReadResult> {
      const normalized = normalizeWorkspacePath(path)
      const entry = files.get(normalized)
      if (!entry) {
        throw new AisaasError('NOT_FOUND', `Workspace file not found: "${normalized}"`)
      }
      return paginateWorkspaceContent(
        normalized,
        decoder.decode(entry.bytes),
        entry.bytes.byteLength,
        opts,
        new Date(entry.updatedAtMs).toISOString(),
      )
    },

    async write(
      path: string,
      content: string | Uint8Array,
      opts?: WorkspaceWriteOptions,
    ): Promise<WorkspaceFileStat> {
      const normalized = normalizeWorkspacePath(path)
      const bytes = new Uint8Array(toBytes(content))
      assertMaxFileBytes(normalized, bytes.byteLength, maxFileBytes)
      const updatedAtMs = Date.now()
      const contentType = opts?.contentType ?? 'text/plain; charset=utf-8'

      files.set(normalized, { bytes, contentType, updatedAtMs })
      return {
        path: normalized,
        size: bytes.byteLength,
        contentType,
        updatedAt: new Date(updatedAtMs).toISOString(),
      }
    },

    async edit(
      path: string,
      edits: ReadonlyArray<WorkspaceFileEdit>,
    ): Promise<WorkspaceEditResult> {
      const normalized = normalizeWorkspacePath(path)
      const existing = files.get(normalized)
      if (!existing) {
        throw new AisaasError('NOT_FOUND', `Workspace file not found: "${normalized}"`)
      }
      const cleanOriginal = tryDecodeCleanUtf8WithoutNull(existing.bytes)
      if (cleanOriginal === null) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Cannot apply text edits to binary workspace file "${normalized}"`,
        )
      }
      const { content: updated, replacements } = applyAtomicFileEdits(
        normalized,
        cleanOriginal,
        edits,
      )
      const stat = await fs.write(normalized, updated, { contentType: existing.contentType })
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
      const normalizedDir = normalizeWorkspacePath(dirPath ?? '', { allowEmpty: true })
      const all: WorkspaceFileStat[] = []
      for (const [filePath, entry] of files.entries()) {
        all.push({
          path: filePath,
          size: entry.bytes.byteLength,
          contentType: entry.contentType,
          updatedAt: new Date(entry.updatedAtMs).toISOString(),
        })
      }
      return filterByDirectory(all, normalizedDir, opts)
    },

    async stat(path: string): Promise<WorkspaceFileStat | null> {
      const normalized = normalizeWorkspacePath(path)
      const entry = files.get(normalized)
      if (!entry) return null
      return {
        path: normalized,
        size: entry.bytes.byteLength,
        contentType: entry.contentType,
        updatedAt: new Date(entry.updatedAtMs).toISOString(),
      }
    },

    async delete(path: string): Promise<boolean> {
      const normalized = normalizeWorkspacePath(path)
      return files.delete(normalized)
    },

    async readBytes(path: string): Promise<Uint8Array | null> {
      const entry = files.get(normalizeWorkspacePath(path))
      return entry ? new Uint8Array(entry.bytes) : null
    },
  }

  return fs
}

// ============================================================================
// Ready-to-Use JSON-Schema Workspace FS Tools for LLM Tool-Calling Loops
// ============================================================================

export interface CreateWorkspaceFsToolsOptions {
  readOnly?: boolean
  requireWriteApproval?: boolean
  defaultReadMaxBytes?: number
}

export function createWorkspaceFsTools(
  fs: AgentWorkspaceFS,
  opts?: CreateWorkspaceFsToolsOptions,
): WorkspaceFsTool[] {
  const readOnly = Boolean(opts?.readOnly)
  const requireWriteApproval = Boolean(opts?.requireWriteApproval)
  const defaultReadMaxBytes = opts?.defaultReadMaxBytes ?? DEFAULT_TOOL_READ_MAX_BYTES

  const tools: WorkspaceFsTool[] = [
    {
      name: 'fs_read',
      description:
        'Read a UTF-8 file from the workspace with optional 1-based start_line / end_line pagination.',
      requireApproval: false,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative file path within the workspace (e.g. "src/index.ts")',
          },
          start_line: {
            type: 'integer',
            minimum: 1,
            description: 'Optional 1-based start line (inclusive)',
          },
          end_line: {
            type: 'integer',
            minimum: 1,
            description: 'Optional 1-based end line (inclusive)',
          },
          max_bytes: {
            type: 'integer',
            minimum: 1,
            description: 'Optional maximum UTF-8 byte budget for this read call',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(args: Record<string, unknown>) {
        const path = String(args.path ?? '')
        const startLineRaw = args.start_line ?? args.startLine
        const endLineRaw = args.end_line ?? args.endLine
        const maxBytesRaw = args.max_bytes ?? args.maxBytes

        const res = await fs.read(path, {
          ...(startLineRaw !== undefined ? { startLine: Number(startLineRaw) } : {}),
          ...(endLineRaw !== undefined ? { endLine: Number(endLineRaw) } : {}),
          maxBytes: maxBytesRaw !== undefined ? Number(maxBytesRaw) : defaultReadMaxBytes,
        })

        return {
          path: res.path,
          content: res.content,
          size: res.size,
          start_line: res.startLine,
          end_line: res.endLine,
          total_lines: res.totalLines,
          truncated: res.truncated,
          ...(res.updatedAt ? { updated_at: res.updatedAt } : {}),
        }
      },
    },
    {
      name: 'fs_list',
      description: 'List files inside the workspace or a relative workspace subdirectory.',
      requireApproval: false,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Optional relative directory path (defaults to workspace root)',
          },
          recursive: {
            type: 'boolean',
            description: 'Whether to list subdirectories recursively (default: true)',
          },
        },
        additionalProperties: false,
      },
      async execute(args: Record<string, unknown>) {
        const rawDir = args.path ?? args.dir_path ?? args.dirPath
        const dirPath = typeof rawDir === 'string' ? rawDir : ''
        const recursive = typeof args.recursive === 'boolean' ? args.recursive : true
        const files = await fs.list(dirPath, { recursive })
        return {
          path: normalizeWorkspacePath(dirPath, { allowEmpty: true }) || '.',
          count: files.length,
          files,
        }
      },
    },
    {
      name: 'fs_stat',
      description: 'Inspect metadata (existence, byte size, updatedAt) of a workspace file.',
      requireApproval: false,
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative file path within the workspace',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(args: Record<string, unknown>) {
        const path = String(args.path ?? '')
        const stat = await fs.stat(path)
        return {
          path: normalizeWorkspacePath(path),
          exists: stat !== null,
          stat,
        }
      },
    },
  ]

  if (!readOnly) {
    tools.push(
      {
        name: 'fs_write',
        description: 'Create or overwrite a UTF-8 file in the workspace.',
        requireApproval: requireWriteApproval,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative file path within the workspace',
            },
            content: {
              type: 'string',
              description: 'Full UTF-8 file content to write',
            },
            content_type: {
              type: 'string',
              description: 'Optional MIME content type',
            },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
        async execute(args: Record<string, unknown>) {
          const path = String(args.path ?? '')
          if (typeof args.content !== 'string') {
            throw new AisaasError('VALIDATION_ERROR', 'fs_write requires a string "content" field')
          }
          const contentType =
            typeof args.content_type === 'string'
              ? args.content_type
              : typeof args.contentType === 'string'
                ? args.contentType
                : undefined
          const stat = await fs.write(path, args.content, { contentType })
          return {
            ok: true,
            path: stat.path,
            size: stat.size,
            ...(stat.updatedAt ? { updated_at: stat.updatedAt } : {}),
          }
        },
      },
      {
        name: 'fs_edit',
        description:
          'Atomically apply one or more exact { target, replacement } text edits to an existing workspace file.',
        requireApproval: requireWriteApproval,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative file path within the workspace',
            },
            edits: {
              type: 'array',
              minItems: 1,
              description: 'Non-overlapping exact string replacements applied atomically',
              items: {
                type: 'object',
                properties: {
                  target: {
                    type: 'string',
                    description: 'Exact existing text to locate in the file',
                  },
                  replacement: {
                    type: 'string',
                    description: 'Replacement text',
                  },
                },
                required: ['target', 'replacement'],
                additionalProperties: false,
              },
            },
          },
          required: ['path', 'edits'],
          additionalProperties: false,
        },
        async execute(args: Record<string, unknown>) {
          const path = String(args.path ?? '')
          const edits = args.edits as ReadonlyArray<WorkspaceFileEdit>
          const res = await fs.edit(path, edits)
          return {
            ok: true,
            path: res.path,
            applied_edits: res.appliedEdits,
            replacements: res.replacements,
            size: res.size,
            total_lines: res.totalLines,
            updated_at: res.updatedAt,
          }
        },
      },
      {
        name: 'fs_delete',
        description: 'Delete a file from the workspace.',
        requireApproval: requireWriteApproval,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative file path within the workspace',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
        async execute(args: Record<string, unknown>) {
          const path = String(args.path ?? '')
          const normalized = normalizeWorkspacePath(path)
          const deleted = await fs.delete(normalized)
          return {
            ok: true,
            path: normalized,
            deleted,
          }
        },
      },
    )
  }

  return tools
}
