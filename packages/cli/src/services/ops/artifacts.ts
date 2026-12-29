import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { controlApiPath } from '@aisaaskit/contracts'
import { CLI_VERSION } from '../../core/constants.js'
import { assertSecureConsoleUrl } from '../../core/context-store.js'
import { CliExecutionError } from '../../core/envelope.js'

export type ArtifactKind =
  | 'walkthrough_screenshot'
  | 'eval_trace'
  | 'error_log'
  | 'raw_log'
  | 'other'

export const MAX_ARTIFACT_BYTES = 9 * 1024 * 1024 // 9 MiB
export const DEFAULT_ARTIFACT_UPLOAD_TIMEOUT_MS = 15_000

export interface UploadArtifactOptions {
  dashboardUrl?: string | null
  token?: string | null
  projectId: string
  env: string
  kind: ArtifactKind
  filename: string
  contentType: string
  content: Buffer | Uint8Array | string
  logId?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
}

export interface UploadLocalFileArtifactOptions {
  filePath: string
  dashboardUrl?: string | null
  token?: string | null
  projectId: string
  env: string
  kind: ArtifactKind
  filename?: string
  contentType?: string
  logId?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
}

export type ArtifactUploadResult =
  | {
      ok: true
      ref: string
      key: string
      url: string
      size: number
      content_type: string
      sha256: string
    }
  | {
      ok: false
      skipped: true
      reason: string
    }

const EXT_CONTENT_TYPE_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.log': 'text/plain',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
}

export function inferArtifactContentType(filePathOrName: string): string {
  const ext = extname(filePathOrName).toLowerCase()
  return EXT_CONTENT_TYPE_MAP[ext] ?? 'application/octet-stream'
}

function isTextContentType(contentType: string): boolean {
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  return (
    normalized.startsWith('text/') ||
    normalized === 'application/json' ||
    normalized === 'application/x-ndjson' ||
    normalized === 'application/yaml' ||
    normalized === 'image/svg+xml'
  )
}

/**
 * Best-effort upload of an artifact to the AISaaS Control Plane Dashboard R2 endpoint
 * (`POST /v1/control/artifacts/upload`).
 *
 * NEVER throws on missing credentials, HTTP 501 (R2 disabled), HTTP errors, or
 * network/timeout failures so local CLI workflows never fail when offline.
 */
export async function uploadArtifactToDashboard(
  opts: UploadArtifactOptions,
): Promise<ArtifactUploadResult> {
  try {
    const rawBaseUrl = opts.dashboardUrl?.trim().replace(/\/+$/, '') ?? ''
    const token = opts.token?.trim() ?? ''
    if (!rawBaseUrl || !token) {
      return {
        ok: false,
        skipped: true,
        reason: 'missing_credentials',
      }
    }

    const baseUrl = assertSecureConsoleUrl(rawBaseUrl)

    const maxBytes = opts.maxBytes ?? MAX_ARTIFACT_BYTES
    const byteLength =
      typeof opts.content === 'string'
        ? Buffer.byteLength(opts.content, 'utf8')
        : opts.content.byteLength

    if (byteLength > maxBytes) {
      return {
        ok: false,
        skipped: true,
        reason: `artifact_too_large (${byteLength} > ${maxBytes} bytes)`,
      }
    }

    const encoding: 'utf8' | 'base64' = typeof opts.content === 'string' ? 'utf8' : 'base64'
    const serializedContent =
      typeof opts.content === 'string'
        ? opts.content
        : Buffer.from(opts.content).toString('base64')

    const payload: Record<string, unknown> = {
      project_id: opts.projectId,
      env: opts.env,
      kind: opts.kind,
      filename: opts.filename,
      content_type: opts.contentType,
      content: serializedContent,
      encoding,
      ...(opts.logId ? { log_id: opts.logId } : {}),
    }

    const fetchFn = opts.fetchImpl ?? globalThis.fetch
    if (typeof fetchFn !== 'function') {
      return {
        ok: false,
        skipped: true,
        reason: 'fetch_unavailable',
      }
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_ARTIFACT_UPLOAD_TIMEOUT_MS
    const endpoint = `${baseUrl}${controlApiPath('/artifacts/upload')}`

    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (res.status === 501) {
      return {
        ok: false,
        skipped: true,
        reason: 'r2_not_configured',
      }
    }

    if (!res.ok) {
      return {
        ok: false,
        skipped: true,
        reason: `http_${res.status}`,
      }
    }

    let parsed: unknown = null
    try {
      const text = await res.text()
      parsed = text ? JSON.parse(text) : null
    } catch {
      return {
        ok: false,
        skipped: true,
        reason: 'invalid_json_response',
      }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        skipped: true,
        reason: 'invalid_response',
      }
    }

    const rec = parsed as Record<string, unknown>
    const ref = typeof rec.ref === 'string' ? rec.ref.trim() : ''
    if (!ref) {
      return {
        ok: false,
        skipped: true,
        reason: 'missing_ref_in_response',
      }
    }

    return {
      ok: true,
      ref,
      key: typeof rec.key === 'string' ? rec.key : '',
      url: typeof rec.url === 'string' ? rec.url : '',
      size: typeof rec.size === 'number' && Number.isFinite(rec.size) ? rec.size : byteLength,
      content_type:
        typeof rec.content_type === 'string' && rec.content_type.trim()
          ? rec.content_type
          : opts.contentType,
      sha256: typeof rec.sha256 === 'string' ? rec.sha256 : '',
    }
  } catch (err) {
    if (err instanceof CliExecutionError) {
      return {
        ok: false,
        skipped: true,
        reason: err.code.toLowerCase(),
      }
    }
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    return {
      ok: false,
      skipped: true,
      reason: isTimeout
        ? 'timeout'
        : `network_error: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/**
 * Reads a local file (capped at 9 MiB by default), infers its MIME type from its
 * extension, and uploads it via `uploadArtifactToDashboard`. Never throws.
 */
export async function uploadLocalFileArtifact(
  opts: UploadLocalFileArtifactOptions,
): Promise<ArtifactUploadResult> {
  try {
    const baseUrl = opts.dashboardUrl?.trim() ?? ''
    const token = opts.token?.trim() ?? ''
    if (!baseUrl || !token) {
      return {
        ok: false,
        skipped: true,
        reason: 'missing_credentials',
      }
    }

    if (!opts.filePath || !existsSync(opts.filePath)) {
      return {
        ok: false,
        skipped: true,
        reason: 'file_not_found',
      }
    }

    const st = statSync(opts.filePath)
    if (!st.isFile()) {
      return {
        ok: false,
        skipped: true,
        reason: 'not_a_file',
      }
    }

    const maxBytes = opts.maxBytes ?? MAX_ARTIFACT_BYTES
    if (st.size > maxBytes) {
      return {
        ok: false,
        skipped: true,
        reason: `file_too_large (${st.size} > ${maxBytes} bytes)`,
      }
    }

    const filename = opts.filename?.trim() || basename(opts.filePath)
    const contentType = opts.contentType?.trim() || inferArtifactContentType(filename)
    const content: Buffer | string = isTextContentType(contentType)
      ? readFileSync(opts.filePath, 'utf8')
      : readFileSync(opts.filePath)

    return await uploadArtifactToDashboard({
      dashboardUrl: opts.dashboardUrl,
      token: opts.token,
      projectId: opts.projectId,
      env: opts.env,
      kind: opts.kind,
      filename,
      contentType,
      content,
      logId: opts.logId,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      maxBytes,
    })
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      reason: `read_error: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
