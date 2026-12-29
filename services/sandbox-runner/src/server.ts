import { execFileSync, spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, realpathSync, type Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export const SANDBOX_RUNNER_VERSION = '0.7.11'

export type SandboxIsolationMode = 'auto' | 'bwrap' | 'process'
export type ResolvedIsolationMode = 'bwrap' | 'process'

export interface SandboxRunnerOptions {
  dataDir?: string
  apiKey?: string
  host?: string
  port?: number
  workspaceRoot?: string
  isolation?: SandboxIsolationMode
  disableNetwork?: boolean
  /** Reject `network: 'off'` / `disableNetwork` execs with HTTP 503 when running in `process` fallback mode (or set `SANDBOX_STRICT_NETWORK=true`). */
  strictNetworkIsolation?: boolean
  maxTimeoutMs?: number
  maxOutputBytes?: number
  maxBodyBytes?: number
  maxFileBytes?: number
  /** Per-sandbox workspace disk quota in bytes (default: 100 MiB). */
  maxWorkspaceBytes?: number
  /** Maximum simultaneous `/exec` and `/exec/stream` processes across the runner (default: 8). */
  maxConcurrentExecs?: number
  /** Idle TTL in ms before inactive sandbox workspace directories are purged (default: 3600000; 0 disables). */
  idleTtlMs?: number
  /** Optional per-exec CPU seconds limit applied via POSIX `ulimit -t`. */
  maxCpuSeconds?: number
  /** Optional per-exec user process limit applied via `ulimit -u` (Linux/POSIX). */
  maxProcesses?: number
  /** Optional per-exec memory cap in MiB (enforced via `systemd-run --user --scope` on Linux when available). */
  maxMemoryMb?: number
  /** Optional bwrap detection hooks (primarily for testing). */
  detectBwrapOptions?: DetectBwrapOptions
  /**
   * When true (enabled by default in standalone CLI startup), refuses to silently downgrade
   * `isolation: 'auto'` to unsandboxed host `/bin/bash` execution when Linux `bwrap` is unavailable.
   */
  enforceSandboxIsolation?: boolean
  /**
   * Explicit opt-in allowing `isolation: 'auto'` to fall back to unsandboxed host `process`
   * execution when `enforceSandboxIsolation` is enabled.
   */
  allowUnsandboxedHost?: boolean
}

export interface SandboxRunnerStartInfo {
  host: string
  port: number
  url: string
  isolation: ResolvedIsolationMode
}

export interface SandboxRunnerServer {
  readonly server: http.Server
  readonly isolation: ResolvedIsolationMode
  readonly workspaceRoot: string
  readonly dataDir: string
  readonly host: string
  readonly port: number
  start(): Promise<SandboxRunnerStartInfo>
  cleanupExpiredSandboxes(nowMs?: number): Promise<{ removed: string[] }>
  close(): Promise<void>
}

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 8788
const DEFAULT_WORKSPACE_ROOT = '/workspace'
const DEFAULT_MAX_TIMEOUT_MS = 60_000
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024 // 512 KiB
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024 // 16 MiB
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024 // 10 MiB
const DEFAULT_MAX_WORKSPACE_BYTES = 100 * 1024 * 1024 // 100 MiB
const DEFAULT_MAX_CONCURRENT_EXECS = 8
const DEFAULT_IDLE_TTL_MS = 60 * 60 * 1000 // 1 hour

const SANDBOX_ID_PATTERN = /^[a-zA-Z0-9._-]{1,80}$/
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const SAFE_DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const MAX_SYMLINK_DEPTH = 40

const DANGEROUS_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_DEBUG_OUTPUT',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'GCONV_PATH',
  'IFS',
])

const STREAM_PING_INTERVAL_MS = 15_000

const SUPPORTED_OPS = new Set([
  '/exec',
  '/exec/stream',
  '/files/read',
  '/files/write',
  '/files/list',
  '/files/stat',
  '/files/delete',
  '/destroy',
])

class HttpError extends Error {
  readonly status: number
  readonly payload?: Record<string, unknown>

  constructor(status: number, message: string, payload?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.payload = payload
  }
}

function isNodeError(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === code)
}

export function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
    return true
  }
  const ipv4Match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4Match) {
    return (
      Number(ipv4Match[1]) <= 255 &&
      Number(ipv4Match[2]) <= 255 &&
      Number(ipv4Match[3]) <= 255
    )
  }
  return false
}

/**
 * Parses `SANDBOX_DISABLE_NETWORK` for CLI startup.
 * Defaults to `true` (network disabled) when unset or empty, unless explicitly set to `'false'` / `'0'` / `'no'` / `'off'`.
 */
export function parseDisableNetworkEnv(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return true
  const normalized = raw.trim().toLowerCase()
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false
  }
  return true
}

/**
 * Parses `SANDBOX_STRICT_NETWORK` (`'1'` / `'true'` / `'yes'` -> `true`, default `false`).
 */
export function parseStrictNetworkEnv(raw: string | undefined): boolean {
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

/**
 * Parses `SANDBOX_ALLOW_HOST_PROCESS` (`'1'` / `'true'` / `'yes'` -> `true`, default `false`).
 */
export function parseAllowHostProcessEnv(raw: string | undefined): boolean {
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export interface ParsedSandboxCliArgs {
  allowUnsandboxedHost: boolean
  isolation?: SandboxIsolationMode
  host?: string
  port?: number
  dataDir?: string
  workspaceRoot?: string
}

export function parseSandboxCliArgs(argv: readonly string[]): ParsedSandboxCliArgs {
  const parsed: ParsedSandboxCliArgs = {
    allowUnsandboxedHost: false,
  }

  const parseIsolationValue = (val: string): SandboxIsolationMode => {
    const normalized = val.trim().toLowerCase()
    if (normalized === 'auto' || normalized === 'bwrap' || normalized === 'process') {
      return normalized
    }
    throw new Error(`Invalid --isolation "${val}": must be "auto", "bwrap", or "process"`)
  }

  const parsePortValue = (val: string): number => {
    if (!/^\d+$/.test(val.trim())) {
      throw new Error(`Invalid --port "${val}": must be an integer between 0 and 65535`)
    }
    const num = Number.parseInt(val.trim(), 10)
    if (!Number.isFinite(num) || num < 0 || num > 65535) {
      throw new Error(`Invalid --port "${val}": must be an integer between 0 and 65535`)
    }
    return num
  }

  const requireNextValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1]
    if (!next || next.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return next
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--allow-unsandboxed-host') {
      parsed.allowUnsandboxedHost = true
    } else if (arg === '--isolation') {
      parsed.isolation = parseIsolationValue(requireNextValue('--isolation', i))
      i += 1
    } else if (arg.startsWith('--isolation=')) {
      parsed.isolation = parseIsolationValue(arg.slice('--isolation='.length))
    } else if (arg === '--host') {
      parsed.host = requireNextValue('--host', i).trim()
      i += 1
    } else if (arg.startsWith('--host=')) {
      parsed.host = arg.slice('--host='.length).trim()
    } else if (arg === '--port') {
      parsed.port = parsePortValue(requireNextValue('--port', i))
      i += 1
    } else if (arg.startsWith('--port=')) {
      parsed.port = parsePortValue(arg.slice('--port='.length))
    } else if (arg === '--data-dir') {
      parsed.dataDir = requireNextValue('--data-dir', i).trim()
      i += 1
    } else if (arg.startsWith('--data-dir=')) {
      parsed.dataDir = arg.slice('--data-dir='.length).trim()
    } else if (arg === '--workspace-root') {
      parsed.workspaceRoot = requireNextValue('--workspace-root', i).trim()
      i += 1
    } else if (arg.startsWith('--workspace-root=')) {
      parsed.workspaceRoot = arg.slice('--workspace-root='.length).trim()
    } else {
      throw new Error(
        `Unknown CLI argument "${arg}". Supported flags: --allow-unsandboxed-host, --isolation <auto|bwrap|process>, --host <host>, --port <port>, --data-dir <dir>, --workspace-root <path>`,
      )
    }
  }

  return parsed
}

const STANDARD_BWRAP_PATHS = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'] as const

export interface BwrapProbeFailure {
  bwrapPath: string | null
  code: string | null
  message: string
  stderr: string | null
}

export interface DetectBwrapOptions {
  platform?: NodeJS.Platform
  execFileSyncImpl?: typeof execFileSync
  existsSyncImpl?: (p: string) => boolean
  accessSyncImpl?: (p: string, mode?: number) => void
  onProbeFailed?: (failure: BwrapProbeFailure) => void
}

function extractBwrapProbeFailure(bwrapPath: string | null, err: unknown): BwrapProbeFailure {
  const errObj = err && typeof err === 'object' ? (err as Record<string, unknown>) : null
  const rawCode = errObj?.code
  const rawStatus = errObj?.status
  const code =
    typeof rawCode === 'string' && rawCode.length > 0
      ? rawCode
      : typeof rawStatus === 'number'
        ? `EXIT_${rawStatus}`
        : null
  const message = err instanceof Error ? err.message : String(err)
  const rawStderr = errObj?.stderr
  let stderr: string | null = null
  if (Buffer.isBuffer(rawStderr)) {
    const trimmed = rawStderr.toString('utf8').trim()
    stderr = trimmed.length > 0 ? trimmed : null
  } else if (typeof rawStderr === 'string') {
    const trimmed = rawStderr.trim()
    stderr = trimmed.length > 0 ? trimmed : null
  }
  return { bwrapPath, code, message, stderr }
}

export function detectBwrapPath(opts?: DetectBwrapOptions): string | null {
  const platform = opts?.platform ?? process.platform
  if (platform !== 'linux') return null
  const execFn = opts?.execFileSyncImpl ?? execFileSync
  const existsFn = opts?.existsSyncImpl ?? existsSync
  const accessFn = opts?.accessSyncImpl ?? accessSync
  const onProbeFailed = opts?.onProbeFailed

  let bwrapPath: string | null = null
  for (const candidate of STANDARD_BWRAP_PATHS) {
    try {
      accessFn(candidate, fsConstants.X_OK)
      bwrapPath = candidate
      break
    } catch {
      // Try next standard path before falling back to PATH lookup via `which`
    }
  }

  if (!bwrapPath) {
    try {
      const out = String(
        execFn('which', ['bwrap'], {
          encoding: 'utf8',
          stdio: 'pipe',
          timeout: 3_000,
        }),
      ).trim()
      if (out) {
        bwrapPath = out
      }
    } catch (err) {
      onProbeFailed?.(extractBwrapProbeFailure(null, err))
      return null
    }
  }

  if (!bwrapPath) {
    onProbeFailed?.({
      bwrapPath: null,
      code: 'ENOENT',
      message: 'bwrap binary not found in standard paths or PATH',
      stderr: null,
    })
    return null
  }

  const trueBin =
    existsFn('/bin/true')
      ? '/bin/true'
      : existsFn('/usr/bin/true')
        ? '/usr/bin/true'
        : '/bin/true'
  // Run an actual namespace probe so Docker containers without CAP_SYS_ADMIN fall back cleanly to 'process'
  try {
    execFn(bwrapPath, ['--ro-bind', '/', '/', '--unshare-pid', trueBin], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 3_000,
    })
    return bwrapPath
  } catch (err) {
    onProbeFailed?.(extractBwrapProbeFailure(bwrapPath, err))
    return null
  }
}

export function detectPreferredShellPath(existsFn: (p: string) => boolean = existsSync): string {
  if (existsFn('/bin/bash')) return '/bin/bash'
  if (existsFn('/usr/bin/bash')) return '/usr/bin/bash'
  return '/bin/sh'
}

const ALREADY_MOUNTED_BWRAP_ROOTS = new Set(['usr', 'bin', 'lib', 'lib64', 'etc', 'proc', 'dev', 'tmp'])
const FORBIDDEN_BWRAP_EXACT_DIRS = new Set(['/', '/home', '/root', '/var', '/opt', '/srv', '/mnt', '/media'])

/**
 * Returns additional read-only runtime bin directories needed inside bwrap when Node
 * lives outside standard `/usr` or `/bin` trees (e.g. GitHub Actions `/opt/hostedtoolcache/node/.../bin`,
 * nvm/fnm/volta installations). Only binds the exact `bin` directory holding `execPath`
 * (never broad `/opt`, `/home`, or user home directories).
 */
export function collectExtraReadOnlyRuntimeBinds(execPath: string = process.execPath): string[] {
  const candidates = new Set<string>()
  const addFromExec = (raw: string) => {
    if (!raw || !raw.startsWith('/')) return
    const binDir = path.posix.dirname(raw.replaceAll('\\', '/'))
    const segments = binDir.split('/').filter(Boolean)
    if (segments.length < 2) return
    if (ALREADY_MOUNTED_BWRAP_ROOTS.has(segments[0]!)) return
    if (FORBIDDEN_BWRAP_EXACT_DIRS.has(binDir)) return
    if ((segments[0] === 'home' || segments[0] === 'root') && segments.length < 3) return
    candidates.add(binDir)
  }
  addFromExec(execPath)
  try {
    const resolved = realpathSync(execPath)
    addFromExec(resolved)
  } catch {
    // ignore synthetic/unresolvable paths in unit tests
  }
  return [...candidates]
}

function detectSystemdRunPath(): string | null {
  if (process.platform !== 'linux') return null
  try {
    const out = execFileSync('which', ['systemd-run'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 3_000,
    }).trim()
    if (!out) return null
    execFileSync(out, ['--user', '--scope', '--quiet', '--', '/bin/true'], {
      stdio: 'pipe',
      timeout: 3_000,
    })
    return out
  } catch {
    return null
  }
}

async function computeDirectoryBytes(dirPath: string): Promise<number> {
  let total = 0
  const walk = async (current: string): Promise<void> => {
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) return
      throw err
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        try {
          const st = await fs.lstat(full)
          total += st.size
        } catch (err) {
          if (!isNodeError(err, 'ENOENT')) throw err
        }
      }
    }
  }
  await walk(dirPath)
  return total
}

function buildShellLimitPrefix(opts: {
  maxWorkspaceBytes: number
  maxCpuSeconds?: number
  maxProcesses?: number
}): string {
  const parts: string[] = []
  // Cap single-file writes via POSIX ulimit -f (512-byte blocks) to blunt disk-fill commands.
  const maxBlocks = Math.max(2, Math.ceil(opts.maxWorkspaceBytes / 512))
  parts.push(`ulimit -f ${maxBlocks} 2>/dev/null || true`)
  if (opts.maxCpuSeconds !== undefined) {
    parts.push(`ulimit -t ${opts.maxCpuSeconds} 2>/dev/null || true`)
  }
  if (opts.maxProcesses !== undefined) {
    parts.push(`ulimit -u ${opts.maxProcesses} 2>/dev/null || true`)
  }
  return parts.join('; ')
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

function validateSandboxId(rawId: unknown): string {
  if (typeof rawId !== 'string') {
    throw new HttpError(400, 'Missing or invalid sandboxId')
  }
  const id = rawId.trim()
  if (
    !id ||
    id === '.' ||
    id === '..' ||
    id.includes('..') ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('\0') ||
    !SANDBOX_ID_PATTERN.test(id)
  ) {
    throw new HttpError(400, `Invalid sandboxId "${id}"`)
  }
  return id
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function verifyBearerToken(authHeader: string | undefined, expectedKey: string): boolean {
  if (!authHeader) return false
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
  if (!match) return false
  const provided = match[1]
  const expectedHash = sha256Buffer(expectedKey)
  const providedHash = sha256Buffer(provided)
  return timingSafeEqual(expectedHash, providedHash) && Buffer.byteLength(provided) === Buffer.byteLength(expectedKey)
}

function isWithinDir(parentDir: string, candidatePath: string): boolean {
  if (candidatePath === parentDir) return true
  const prefix = parentDir.endsWith(path.sep) ? parentDir : `${parentDir}${path.sep}`
  return candidatePath.startsWith(prefix)
}

function parseRelativeWorkspacePath(
  rawPath: unknown,
  workspaceRoot: string,
  allowRoot: boolean,
): string {
  if (typeof rawPath !== 'string') {
    throw new HttpError(400, 'Workspace path must be a string')
  }
  if (rawPath.includes('\0')) {
    throw new HttpError(400, 'Invalid workspace path: null bytes are forbidden')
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
    throw new HttpError(400, `Invalid workspace path "${rawPath}": outside workspace root`)
  }

  for (const seg of unified.split('/')) {
    if (seg === '..') {
      throw new HttpError(400, `Invalid workspace path "${rawPath}": path traversal ("..") is forbidden`)
    }
  }

  let relative = unified
  if (unified.startsWith('/')) {
    if (unified === workspaceRoot || unified === `${workspaceRoot}/`) {
      relative = ''
    } else if (unified.startsWith(`${workspaceRoot}/`)) {
      relative = unified.slice(workspaceRoot.length + 1)
    } else {
      throw new HttpError(403, `Path "${rawPath}" is outside workspace root "${workspaceRoot}"`)
    }
  }

  const cleanSegments = relative
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')

  const normalized = cleanSegments.join('/')
  if (!normalized && !allowRoot) {
    throw new HttpError(400, 'Workspace file path must not be empty')
  }
  return normalized
}

async function verifyPathWithinJail(
  realWorkspaceDir: string,
  candidatePath: string,
  depth = 0,
): Promise<string> {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new HttpError(403, 'Too many symlink levels while resolving workspace path')
  }

  const normalized = path.resolve(candidatePath)
  if (!isWithinDir(realWorkspaceDir, normalized)) {
    throw new HttpError(403, 'Resolved path escapes sandbox workspace')
  }

  const relFromWs = path.relative(realWorkspaceDir, normalized)
  const segments = relFromWs ? relFromWs.split(path.sep).filter(Boolean) : []

  let cursor = realWorkspaceDir
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    cursor = path.join(cursor, seg)
    let lst: Stats
    try {
      lst = await fs.lstat(cursor)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) {
        // Every parent up to path.dirname(cursor) is real and jailed; remaining components do not exist yet.
        const remaining = segments.slice(i + 1)
        const finalCandidate = remaining.length > 0 ? path.resolve(cursor, ...remaining) : cursor
        if (!isWithinDir(realWorkspaceDir, finalCandidate)) {
          throw new HttpError(403, 'Resolved path escapes sandbox workspace')
        }
        return finalCandidate
      }
      throw err
    }

    if (lst.isSymbolicLink()) {
      const remaining = segments.slice(i + 1)
      try {
        const realTarget = await fs.realpath(cursor)
        if (!isWithinDir(realWorkspaceDir, realTarget)) {
          throw new HttpError(403, 'Path escapes sandbox workspace via symlink')
        }
        if (remaining.length === 0) {
          return realTarget
        }
        return await verifyPathWithinJail(
          realWorkspaceDir,
          path.resolve(realTarget, ...remaining),
          depth + 1,
        )
      } catch (err) {
        if (err instanceof HttpError) throw err
        if (isNodeError(err, 'ENOENT')) {
          const linkTarget = await fs.readlink(cursor)
          const resolvedLink = path.resolve(path.dirname(cursor), linkTarget)
          if (!isWithinDir(realWorkspaceDir, resolvedLink)) {
            throw new HttpError(403, 'Dangling symlink escapes sandbox workspace')
          }
          // Recursively verify the dangling symlink target and all of its parent directories
          const verifiedLink = await verifyPathWithinJail(
            realWorkspaceDir,
            resolvedLink,
            depth + 1,
          )
          // Also verify the deepest existing ancestor via realpath
          let ancestor = path.dirname(verifiedLink)
          while (ancestor && ancestor !== realWorkspaceDir && isWithinDir(realWorkspaceDir, ancestor)) {
            try {
              const realAncestor = await fs.realpath(ancestor)
              if (!isWithinDir(realWorkspaceDir, realAncestor)) {
                throw new HttpError(403, 'Dangling symlink parent escapes sandbox workspace')
              }
              break
            } catch (ancErr) {
              if (ancErr instanceof HttpError) throw ancErr
              if (!isNodeError(ancErr, 'ENOENT')) {
                throw new HttpError(403, 'Symlink parent resolution failed outside sandbox workspace')
              }
              const nextParent = path.dirname(ancestor)
              if (nextParent === ancestor) break
              ancestor = nextParent
            }
          }
          if (remaining.length === 0) {
            return verifiedLink
          }
          return await verifyPathWithinJail(
            realWorkspaceDir,
            path.resolve(verifiedLink, ...remaining),
            depth + 1,
          )
        }
        throw new HttpError(403, 'Symlink resolution failed outside sandbox workspace')
      }
    }
  }

  return cursor
}

async function resolveJailedHostPath(
  realWorkspaceDir: string,
  relativePosixPath: string,
): Promise<string> {
  const segments = relativePosixPath ? relativePosixPath.split('/') : []
  const resolvedTarget = segments.length > 0
    ? path.resolve(realWorkspaceDir, ...segments)
    : realWorkspaceDir

  if (!isWithinDir(realWorkspaceDir, resolvedTarget)) {
    throw new HttpError(403, 'Resolved path escapes sandbox workspace')
  }

  await verifyPathWithinJail(realWorkspaceDir, resolvedTarget, 0)
  return resolvedTarget
}

function inferContentType(relPath: string): string {
  const ext = path.posix.extname(relPath).toLowerCase()
  switch (ext) {
    case '.json':
      return 'application/json; charset=utf-8'
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'text/javascript; charset=utf-8'
    case '.ts':
    case '.mts':
    case '.cts':
      return 'text/typescript; charset=utf-8'
    case '.md':
      return 'text/markdown; charset=utf-8'
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    case '.css':
      return 'text/css; charset=utf-8'
    case '.py':
      return 'text/x-python; charset=utf-8'
    case '.sh':
      return 'text/x-shellscript; charset=utf-8'
    case '.xml':
      return 'application/xml; charset=utf-8'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.webp':
      return 'image/webp'
    case '.pdf':
      return 'application/pdf'
    case '.zip':
      return 'application/zip'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.xls':
      return 'application/vnd.ms-excel'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    default:
      return 'text/plain; charset=utf-8'
  }
}

function parseFileEncoding(raw: unknown): 'utf8' | 'base64' {
  if (raw === undefined || raw === null || raw === 'utf8' || raw === 'utf-8') return 'utf8'
  if (raw === 'base64') return 'base64'
  throw new HttpError(400, 'encoding must be "utf8" or "base64"')
}

function sanitizeUserEnv(rawEnv: unknown): Record<string, string> {
  if (rawEnv === undefined) return {}
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
    throw new HttpError(400, 'exec env must be a string map')
  }
  const clean: Record<string, string> = {}
  for (const [key, val] of Object.entries(rawEnv as Record<string, unknown>)) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new HttpError(400, `Invalid environment variable name "${key}"`)
    }
    const upperKey = key.toUpperCase()
    if (DANGEROUS_ENV_KEYS.has(upperKey) || upperKey.startsWith('DYLD_')) {
      throw new HttpError(400, `Forbidden environment variable "${key}"`)
    }
    if (typeof val !== 'string' || val.includes('\0')) {
      throw new HttpError(400, `Invalid value for environment variable "${key}"`)
    }
    clean[key] = val
  }
  return clean
}

function sendSignalToProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
    } catch {
      // ignore ESRCH / EPERM
    }
  }
  try {
    process.kill(pid, signal)
  } catch {
    // ignore ESRCH
  }
}

function killProcessGroup(pid: number | undefined, immediate = false): NodeJS.Timeout | undefined {
  if (!pid || pid <= 0) return undefined
  if (immediate) {
    sendSignalToProcessGroup(pid, 'SIGKILL')
    return undefined
  }
  sendSignalToProcessGroup(pid, 'SIGTERM')
  const followUp = setTimeout(() => {
    sendSignalToProcessGroup(pid, 'SIGKILL')
  }, 150)
  followUp.unref()
  return followUp
}

function normalizeHeaderValue(raw: string | string[] | undefined): string {
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw)) return raw.join(',').trim()
  return ''
}

function isJsonContentTypeHeader(rawContentType: string): boolean {
  return /^application\/json(?:\s*;|[+\s]|$)/i.test(rawContentType.trim())
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBodyBytes: number,
): Promise<Record<string, unknown>> {
  const rawContentType = normalizeHeaderValue(req.headers['content-type'])
  if (rawContentType.length > 0 && !isJsonContentTypeHeader(rawContentType)) {
    throw new HttpError(
      415,
      'Unsupported Media Type: Content-Type must start with application/json',
    )
  }

  const chunks: Buffer[] = []
  let totalBytes = 0

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    totalBytes += buf.byteLength
    if (totalBytes > maxBodyBytes) {
      throw new HttpError(413, `Request body exceeds limit of ${maxBodyBytes} bytes`)
    }
    chunks.push(buf)
  }

  if (totalBytes === 0) return {}
  const rawText = Buffer.concat(chunks).toString('utf8').trim()
  if (!rawText) return {}

  if (!isJsonContentTypeHeader(rawContentType)) {
    throw new HttpError(
      415,
      'Unsupported Media Type: non-empty POST body requires Content-Type: application/json',
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new HttpError(400, 'Invalid JSON request body')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object')
  }

  return parsed as Record<string, unknown>
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

interface ExecStreamHooks {
  /** Called after validation, right before spawning the process. */
  onStart(): void
  onStdout(text: string): void
  onStderr(text: string): void
}

interface ParsedRoute {
  op: string
  routeSandboxId?: string
}

function parseRoute(pathname: string): ParsedRoute | null {
  const prefixed = /^\/sandboxes\/([^/]+)(\/.+)$/.exec(pathname)
  if (prefixed) {
    let decodedId: string
    try {
      decodedId = decodeURIComponent(prefixed[1])
    } catch {
      throw new HttpError(400, 'Malformed URL-encoded sandboxId')
    }
    const op = prefixed[2]
    if (!SUPPORTED_OPS.has(op)) return null
    return { op, routeSandboxId: decodedId }
  }

  if (SUPPORTED_OPS.has(pathname)) {
    return { op: pathname }
  }

  return null
}

export function createSandboxRunnerServer(
  options: SandboxRunnerOptions = {},
): SandboxRunnerServer {
  const host = options.host?.trim() || DEFAULT_HOST
  const port = options.port !== undefined ? options.port : DEFAULT_PORT
  const apiKey = options.apiKey?.trim() || undefined
  const workspaceRoot = normalizePosixWorkspaceRoot(options.workspaceRoot)
  const dataDir = path.resolve(
    options.dataDir ?? path.join(os.tmpdir(), 'aisaas-sandbox-runner'),
  )
  const disableNetwork = Boolean(options.disableNetwork)
  const maxTimeoutMs = Math.max(1, Math.floor(options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS))
  const maxOutputBytes = Math.max(1024, Math.floor(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES))
  const maxBodyBytes = Math.max(1024, Math.floor(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES))
  const maxFileBytes = Math.max(1024, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES))
  const maxWorkspaceBytes = Math.max(
    1024,
    Math.floor(options.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES),
  )
  const maxConcurrentExecs = Math.max(
    1,
    Math.floor(options.maxConcurrentExecs ?? DEFAULT_MAX_CONCURRENT_EXECS),
  )
  const idleTtlMs =
    options.idleTtlMs === 0
      ? 0
      : Math.max(1, Math.floor(options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS))
  const maxCpuSeconds =
    options.maxCpuSeconds !== undefined && options.maxCpuSeconds > 0
      ? Math.floor(options.maxCpuSeconds)
      : undefined
  const maxProcesses =
    options.maxProcesses !== undefined && options.maxProcesses > 0
      ? Math.floor(options.maxProcesses)
      : undefined
  const maxMemoryMb =
    options.maxMemoryMb !== undefined && options.maxMemoryMb > 0
      ? Math.floor(options.maxMemoryMb)
      : undefined
  const systemdRunPath =
    maxMemoryMb !== undefined || maxProcesses !== undefined ? detectSystemdRunPath() : null

  if (!isLoopbackHost(host) && !apiKey) {
    throw new Error(
      `Refusing to bind sandbox-runner on non-loopback host "${host}" without apiKey configured`,
    )
  }

  const requestedIsolation: SandboxIsolationMode = options.isolation ?? 'auto'
  const enforceIsolation =
    Boolean(options.enforceSandboxIsolation) && !Boolean(options.allowUnsandboxedHost)
  let lastProbeFailure: BwrapProbeFailure | null = null
  const baseDetectOpts = options.detectBwrapOptions
  const bwrapPath =
    requestedIsolation === 'process'
      ? null
      : detectBwrapPath(
          requestedIsolation === 'auto'
            ? {
                ...baseDetectOpts,
                onProbeFailed: (failure) => {
                  lastProbeFailure = failure
                  console.warn(
                    JSON.stringify({
                      event: 'sandbox_runner_bwrap_probe_failed',
                      bwrapPath: failure.bwrapPath,
                      code: failure.code,
                      message: failure.message,
                      stderr: failure.stderr,
                    }),
                  )
                  baseDetectOpts?.onProbeFailed?.(failure)
                },
              }
            : baseDetectOpts,
        )
  const shellPath = detectPreferredShellPath()
  let resolvedIsolation: ResolvedIsolationMode
  if (requestedIsolation === 'process') {
    resolvedIsolation = 'process'
  } else if (requestedIsolation === 'bwrap') {
    if (!bwrapPath) {
      throw new Error('Sandbox isolation "bwrap" requested, but bwrap is not available on this host')
    }
    resolvedIsolation = 'bwrap'
  } else {
    if (!bwrapPath && enforceIsolation) {
      const effectivePlatform = baseDetectOpts?.platform ?? process.platform
      const probeFailure = lastProbeFailure as BwrapProbeFailure | null
      const reasonDetail =
        effectivePlatform !== 'linux'
          ? `host platform "${effectivePlatform}" does not support Linux bubblewrap (bwrap)`
          : probeFailure
            ? `Linux bwrap probe failed (${probeFailure.code ?? 'error'}: ${probeFailure.stderr ?? probeFailure.message})`
            : 'Linux bubblewrap (bwrap) is not available on this host'
      throw new Error(
        `Sandbox isolation fail-closed: refusing to silently downgrade to unsandboxed host /bin/bash execution because ${reasonDetail}. ` +
          `Run on a Linux host with working bwrap, or explicitly pass --allow-unsandboxed-host, SANDBOX_ALLOW_HOST_PROCESS=1, or --isolation process.`,
      )
    }
    resolvedIsolation = bwrapPath ? 'bwrap' : 'process'
  }

  // Lightweight per-sandbox contentType registry so fs.write -> fs.read / syncToR2 preserves custom MIME types
  const contentTypeRegistry = new Map<string, string>()
  const sandboxLastAccess = new Map<string, number>()
  const activeExecCountBySandbox = new Map<string, number>()
  let activeExecTotal = 0
  let gcTimer: NodeJS.Timeout | undefined

  const touchSandbox = (sandboxId: string): void => {
    sandboxLastAccess.set(sandboxId, Date.now())
  }

  // Active child PGIDs per sandboxId for cleanup on destroy() and close()
  const activeExecPids = new Map<string, Set<number>>()

  const registerExecPid = (sandboxId: string, pid: number): void => {
    let set = activeExecPids.get(sandboxId)
    if (!set) {
      set = new Set<number>()
      activeExecPids.set(sandboxId, set)
    }
    set.add(pid)
  }

  const unregisterExecPid = (sandboxId: string, pid: number | undefined): void => {
    if (!pid) return
    const set = activeExecPids.get(sandboxId)
    if (!set) return
    set.delete(pid)
    if (set.size === 0) activeExecPids.delete(sandboxId)
  }

  const killSandboxExecs = (sandboxId: string): void => {
    const set = activeExecPids.get(sandboxId)
    if (!set) return
    for (const pid of [...set]) {
      killProcessGroup(pid, true)
    }
    activeExecPids.delete(sandboxId)
  }

  const killAllExecs = (): void => {
    for (const set of activeExecPids.values()) {
      for (const pid of [...set]) {
        killProcessGroup(pid, true)
      }
    }
    activeExecPids.clear()
  }

  const getContentTypeKey = (sandboxId: string, relPath: string): string =>
    `${sandboxId}\0${relPath}`

  const lookupContentType = (sandboxId: string, relPath: string): string =>
    contentTypeRegistry.get(getContentTypeKey(sandboxId, relPath)) ?? inferContentType(relPath)

  const clearSandboxContentTypes = (sandboxId: string): void => {
    const prefix = `${sandboxId}\0`
    for (const key of contentTypeRegistry.keys()) {
      if (key.startsWith(prefix)) {
        contentTypeRegistry.delete(key)
      }
    }
  }

  const ensureSandboxDirs = async (
    sandboxId: string,
  ): Promise<{ realBaseDir: string; realWorkspaceDir: string; realTmpDir: string }> => {
    await fs.mkdir(dataDir, { recursive: true })
    const realDataDir = await fs.realpath(dataDir)
    const baseDir = path.resolve(realDataDir, sandboxId)
    if (!isWithinDir(realDataDir, baseDir) || baseDir === realDataDir) {
      throw new HttpError(400, `Invalid sandboxId "${sandboxId}"`)
    }
    const workspaceDir = path.join(baseDir, 'workspace')
    const tmpDir = path.join(baseDir, 'tmp')
    await fs.mkdir(workspaceDir, { recursive: true })
    await fs.mkdir(tmpDir, { recursive: true })
    const [realBaseDir, realWorkspaceDir, realTmpDir] = await Promise.all([
      fs.realpath(baseDir),
      fs.realpath(workspaceDir),
      fs.realpath(tmpDir),
    ])
    return { realBaseDir, realWorkspaceDir, realTmpDir }
  }

  const getExistingWorkspaceDir = async (sandboxId: string): Promise<string | null> => {
    let realDataDir: string
    try {
      realDataDir = await fs.realpath(dataDir)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) return null
      throw err
    }
    const baseDir = path.resolve(realDataDir, sandboxId)
    if (!isWithinDir(realDataDir, baseDir) || baseDir === realDataDir) {
      throw new HttpError(400, `Invalid sandboxId "${sandboxId}"`)
    }
    const workspaceDir = path.join(baseDir, 'workspace')
    try {
      return await fs.realpath(workspaceDir)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) return null
      throw err
    }
  }

  const runExec = async (
    sandboxId: string,
    body: Record<string, unknown>,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    stream?: ExecStreamHooks,
  ): Promise<Record<string, unknown>> => {
    const command = body.command
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new HttpError(400, 'exec requires a non-empty string "command"')
    }
    if (command.includes('\0')) {
      throw new HttpError(400, 'Null bytes are forbidden in exec command')
    }

    const userEnv = sanitizeUserEnv(body.env)

    let requestedTimeout = DEFAULT_EXEC_TIMEOUT_MS
    if (body.timeoutMs !== undefined) {
      if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) {
        throw new HttpError(400, 'timeoutMs must be a positive number')
      }
      requestedTimeout = Math.floor(body.timeoutMs)
    }
    const effectiveTimeoutMs = Math.max(1, Math.min(requestedTimeout, maxTimeoutMs))
    // Keep a tiny headroom below client timeoutMs so HTTP response beats client AbortController
    const killTimeoutMs =
      effectiveTimeoutMs >= 100
        ? Math.max(1, effectiveTimeoutMs - Math.min(50, Math.floor(effectiveTimeoutMs * 0.15)))
        : effectiveTimeoutMs

    const stdinInput = body.stdin
    if (stdinInput !== undefined && typeof stdinInput !== 'string') {
      throw new HttpError(400, 'exec stdin must be a string')
    }

    if (body.network !== undefined && body.network !== 'off' && body.network !== 'on') {
      throw new HttpError(400, 'exec network must be "off" or "on"')
    }
    // Server-level disableNetwork always wins; a request can only further restrict.
    const networkOff = disableNetwork || body.network === 'off'
    const isBwrapIsolated = resolvedIsolation === 'bwrap' && Boolean(bwrapPath)
    const networkIsolated = isBwrapIsolated && networkOff
    const effectiveStrictNetwork =
      options.strictNetworkIsolation ?? parseStrictNetworkEnv(process.env.SANDBOX_STRICT_NETWORK)

    if (!isBwrapIsolated && networkOff) {
      if (effectiveStrictNetwork) {
        throw new HttpError(
          503,
          'Network isolation cannot be enforced in process mode without bwrap (strictNetworkIsolation=true)',
          { networkIsolated: false },
        )
      }
      console.warn(
        JSON.stringify({
          event: 'sandbox_exec_network_unisolated',
          sandboxId,
          isolation: resolvedIsolation,
          networkIsolated: false,
        }),
      )
    }

    const { realWorkspaceDir, realTmpDir } = await ensureSandboxDirs(sandboxId)
    const workspaceBytes = await computeDirectoryBytes(realWorkspaceDir)
    if (workspaceBytes > maxWorkspaceBytes) {
      throw new HttpError(
        413,
        `Sandbox workspace size (${workspaceBytes} bytes) exceeds maxWorkspaceBytes (${maxWorkspaceBytes})`,
      )
    }
    if (activeExecTotal >= maxConcurrentExecs) {
      throw new HttpError(
        429,
        `Too many concurrent sandbox executions (limit: ${maxConcurrentExecs})`,
      )
    }

    activeExecTotal += 1
    activeExecCountBySandbox.set(sandboxId, (activeExecCountBySandbox.get(sandboxId) ?? 0) + 1)
    let slotReleased = false
    const releaseSlot = () => {
      if (slotReleased) return
      slotReleased = true
      activeExecTotal = Math.max(0, activeExecTotal - 1)
      const prev = activeExecCountBySandbox.get(sandboxId) ?? 0
      if (prev <= 1) activeExecCountBySandbox.delete(sandboxId)
      else activeExecCountBySandbox.set(sandboxId, prev - 1)
      touchSandbox(sandboxId)
    }

    try {
      const relativeCwd =
        body.cwd !== undefined
          ? parseRelativeWorkspacePath(body.cwd, workspaceRoot, true)
          : ''
      const hostCwd = await resolveJailedHostPath(realWorkspaceDir, relativeCwd)

      try {
        const cwdStat = await fs.stat(hostCwd)
        if (!cwdStat.isDirectory()) {
          throw new HttpError(400, 'exec cwd must be a directory')
        }
      } catch (err) {
        if (err instanceof HttpError) throw err
        throw new HttpError(400, `exec cwd does not exist inside workspace`)
      }

      const containerCwd = relativeCwd ? `${workspaceRoot}/${relativeCwd}` : workspaceRoot
      const baseEnv: Record<string, string> = {
        PATH: process.env.PATH || SAFE_DEFAULT_PATH,
        LANG: process.env.LANG || 'C.UTF-8',
        HOME: resolvedIsolation === 'bwrap' ? workspaceRoot : realWorkspaceDir,
        TMPDIR: resolvedIsolation === 'bwrap' ? '/tmp' : realTmpDir,
      }
      const scrubbedEnv: Record<string, string> = {
        ...baseEnv,
        ...userEnv,
      }

      const limitPrefix = buildShellLimitPrefix({
        maxWorkspaceBytes,
        maxCpuSeconds,
        maxProcesses,
      })
      const guardedCommand = `${limitPrefix}\n${command}`

      const startedAt = Date.now()

      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        let spawnCmd: string
        let spawnArgs: string[]
        let spawnCwd: string
        let spawnEnv: Record<string, string>

        if (resolvedIsolation === 'bwrap' && bwrapPath) {
          spawnCmd = bwrapPath
          spawnArgs = [
            '--unshare-pid',
            '--unshare-ipc',
            '--unshare-uts',
            '--die-with-parent',
            '--new-session',
            '--clearenv',
            '--ro-bind', '/usr', '/usr',
            '--ro-bind-try', '/bin', '/bin',
            '--ro-bind-try', '/lib', '/lib',
            '--ro-bind-try', '/lib64', '/lib64',
            '--ro-bind-try', '/etc', '/etc',
            ...collectExtraReadOnlyRuntimeBinds().flatMap((dir) => ['--ro-bind-try', dir, dir]),
            '--proc', '/proc',
            '--dev', '/dev',
            '--tmpfs', '/tmp',
            '--bind', realWorkspaceDir, workspaceRoot,
            '--chdir', containerCwd,
          ]
          if (networkOff) {
            spawnArgs.push('--unshare-net')
          }
          for (const [k, v] of Object.entries(scrubbedEnv)) {
            spawnArgs.push('--setenv', k, v)
          }
          spawnArgs.push('--', shellPath, '-c', guardedCommand)
          spawnCwd = realWorkspaceDir
          // Pass only minimal clean host env to bwrap itself so user env vars never affect host bwrap
          spawnEnv = {
            PATH: SAFE_DEFAULT_PATH,
            LANG: 'C.UTF-8',
          }
        } else {
          spawnCmd = shellPath
          spawnArgs = ['-c', guardedCommand]
          spawnCwd = hostCwd
          spawnEnv = scrubbedEnv
        }

        if (systemdRunPath && (maxMemoryMb !== undefined || maxProcesses !== undefined)) {
          const scopeArgs = ['--user', '--scope', '--quiet']
          if (maxMemoryMb !== undefined) {
            scopeArgs.push('-p', `MemoryMax=${maxMemoryMb}M`)
          }
          if (maxProcesses !== undefined) {
            scopeArgs.push('-p', `TasksMax=${maxProcesses}`)
          }
          spawnArgs = [...scopeArgs, '--', spawnCmd, ...spawnArgs]
          spawnCmd = systemdRunPath
        }

        stream?.onStart()

        const child = spawn(spawnCmd, spawnArgs, {
          cwd: spawnCwd,
          env: spawnEnv,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        })

        if (child.pid) {
          registerExecPid(sandboxId, child.pid)
        }

        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let timedOut = false
        let cancelled = false
        let stdoutTruncated = false
        let stderrTruncated = false
        let settled = false
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        const socket = req.socket

        const cleanup = () => {
          clearTimeout(timer)
          // Intentionally DO NOT clear the 150ms unref'd SIGKILL follow-up timer from
          // killProcessGroup(): if the parent shell exits quickly on SIGTERM, background
          // grandchildren still sharing `-pid` PGID must still receive the follow-up SIGKILL.
          res.off('close', onClientAbort)
          socket?.off('close', onClientAbort)
          unregisterExecPid(sandboxId, child.pid)
        }

        const onClientAbort = () => {
          if (cancelled || res.writableEnded || settled) return
          cancelled = true
          killProcessGroup(child.pid)
          console.warn(
            JSON.stringify({ event: 'sandbox_exec_client_aborted', sandboxId, pid: child.pid }),
          )
        }
        res.on('close', onClientAbort)
        socket?.on('close', onClientAbort)
        // Client may have disconnected while we were validating/spawning.
        if (res.destroyed || socket?.destroyed) onClientAbort()

        const timer = setTimeout(() => {
          timedOut = true
          killProcessGroup(child.pid, true)
        }, killTimeoutMs)

        child.stdout.on('data', (chunk: Buffer) => {
          if (stdoutBytes >= maxOutputBytes) {
            stdoutTruncated = true
            return
          }
          const remaining = maxOutputBytes - stdoutBytes
          if (chunk.byteLength > remaining) stdoutTruncated = true
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
          stdoutBytes += slice.byteLength
          if (stream) {
            const text = stdoutDecoder.write(slice)
            if (text) stream.onStdout(text)
          } else {
            stdoutChunks.push(slice)
          }
        })

        child.stderr.on('data', (chunk: Buffer) => {
          if (stderrBytes >= maxOutputBytes) {
            stderrTruncated = true
            return
          }
          const remaining = maxOutputBytes - stderrBytes
          if (chunk.byteLength > remaining) stderrTruncated = true
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
          stderrBytes += slice.byteLength
          if (stream) {
            const text = stderrDecoder.write(slice)
            if (text) stream.onStderr(text)
          } else {
            stderrChunks.push(slice)
          }
        })

        child.stdin.on('error', () => {
          // Ignore EPIPE when child exits before consuming stdin
        })
        if (stdinInput !== undefined) {
          child.stdin.write(stdinInput)
        }
        child.stdin.end()

        child.on('error', (err) => {
          if (settled) return
          settled = true
          cleanup()
          reject(new HttpError(500, `Failed to spawn sandbox process: ${err.message}`))
        })

        child.on('close', (code, signal) => {
          if (settled) return
          settled = true
          cleanup()
          const durationMs = Math.max(0, Date.now() - startedAt)
          const truncated = stdoutTruncated || stderrTruncated
          let exitCode: number | null
          let status: 'completed' | 'failed' | 'timed_out' | 'canceled'
          if (timedOut) {
            exitCode = 124
            status = 'timed_out'
          } else if (cancelled) {
            exitCode = typeof code === 'number' ? code : null
            status = 'canceled'
          } else if (typeof code === 'number') {
            exitCode = code
            status = code === 0 ? 'completed' : 'failed'
          } else {
            exitCode = null
            status = 'failed'
          }
          const ok = status === 'completed' && exitCode === 0 && !timedOut && !cancelled
          const terminalState: Record<string, unknown> = {
            ok,
            status,
            exitCode,
            durationMs,
            timedOut,
            cancelled,
            canceled: cancelled,
            truncated,
            stdoutTruncated,
            stderrTruncated,
            networkIsolated,
            ...(signal ? { signal } : {}),
          }
          if (stream) {
            const outTail = stdoutDecoder.end()
            if (outTail) stream.onStdout(outTail)
            const errTail = stderrDecoder.end()
            if (errTail) stream.onStderr(errTail)
            resolve(terminalState)
            return
          }
          resolve({
            ...terminalState,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
          })
        })
      })
    } finally {
      releaseSlot()
    }
  }

  const runExecStream = async (
    sandboxId: string,
    body: Record<string, unknown>,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    let pingTimer: NodeJS.Timeout | undefined
    let terminalSent = false
    const writeEvent = (event: string, data: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    try {
      const exit = await runExec(sandboxId, body, req, res, {
        onStart: () => {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          res.flushHeaders()
          pingTimer = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n')
          }, STREAM_PING_INTERVAL_MS)
        },
        onStdout: (chunk) => writeEvent('stdout', { chunk }),
        onStderr: (chunk) => writeEvent('stderr', { chunk }),
      })
      if (!terminalSent) {
        terminalSent = true
        writeEvent('exit', exit)
      }
      if (!res.writableEnded) res.end()
    } catch (err) {
      // Before headers are sent, let the regular JSON error path respond.
      if (!res.headersSent) throw err
      const message = err instanceof Error ? err.message : 'Internal server error'
      if (!terminalSent) {
        terminalSent = true
        writeEvent('error', {
          ok: false,
          status: 'failed',
          exitCode: null,
          timedOut: false,
          cancelled: false,
          canceled: false,
          truncated: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          error: message,
        })
      }
      if (!res.writableEnded) res.end()
    } finally {
      if (pingTimer) clearInterval(pingTimer)
    }
  }

  const handleFilesRead = async (
    sandboxId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const relPath = parseRelativeWorkspacePath(body.path, workspaceRoot, false)
    const realWorkspaceDir = await getExistingWorkspaceDir(sandboxId)
    if (!realWorkspaceDir) {
      throw new HttpError(404, 'File not found', { exists: false })
    }
    const hostPath = await resolveJailedHostPath(realWorkspaceDir, relPath)

    let st: Stats
    try {
      st = await fs.stat(hostPath)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) {
        throw new HttpError(404, 'File not found', { exists: false })
      }
      throw err
    }

    if (!st.isFile()) {
      throw new HttpError(400, 'Target path is not a regular file')
    }
    if (st.size > maxFileBytes) {
      throw new HttpError(413, `File size (${st.size}) exceeds maxFileBytes (${maxFileBytes})`)
    }

    const encoding = parseFileEncoding(body.encoding)
    if (encoding === 'base64') {
      const bytes = await fs.readFile(hostPath)
      return {
        exists: true,
        content: bytes.toString('base64'),
        encoding: 'base64',
        size: st.size,
        contentType: lookupContentType(sandboxId, relPath),
        updatedAt: st.mtime.toISOString(),
      }
    }

    const content = await fs.readFile(hostPath, 'utf8')
    return {
      exists: true,
      content,
      size: st.size,
      contentType: lookupContentType(sandboxId, relPath),
      updatedAt: st.mtime.toISOString(),
    }
  }

  const handleFilesWrite = async (
    sandboxId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const relPath = parseRelativeWorkspacePath(body.path, workspaceRoot, false)
    if (typeof body.content !== 'string') {
      throw new HttpError(400, 'files/write requires string "content"')
    }
    const encoding = parseFileEncoding(body.encoding)
    let data: string | Buffer = body.content
    if (encoding === 'base64') {
      const compact = body.content.replace(/\s+/g, '')
      if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
        throw new HttpError(400, 'files/write "content" is not valid base64')
      }
      data = Buffer.from(compact, 'base64')
    }
    const byteLength = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength
    if (byteLength > maxFileBytes) {
      throw new HttpError(413, `File content (${byteLength} bytes) exceeds maxFileBytes (${maxFileBytes})`)
    }

    const { realWorkspaceDir } = await ensureSandboxDirs(sandboxId)
    const hostPath = await resolveJailedHostPath(realWorkspaceDir, relPath)

    const parentDir = path.dirname(hostPath)
    await fs.mkdir(parentDir, { recursive: true })

    // Re-verify real parent directory and leaf after mkdir
    const realParent = await fs.realpath(parentDir)
    if (!isWithinDir(realWorkspaceDir, realParent)) {
      throw new HttpError(403, 'Parent directory escapes sandbox workspace')
    }
    const safeTarget = path.join(realParent, path.basename(hostPath))
    if (!isWithinDir(realWorkspaceDir, safeTarget)) {
      throw new HttpError(403, 'Resolved write target escapes sandbox workspace')
    }
    let previousFileSize = 0
    try {
      const existing = await fs.lstat(safeTarget)
      if (existing.isDirectory()) {
        throw new HttpError(400, 'Cannot overwrite a directory with a file')
      }
      if (existing.isSymbolicLink()) {
        throw new HttpError(403, 'Refusing to write through a symlink')
      } else if (existing.isFile()) {
        previousFileSize = existing.size
      }
    } catch (err) {
      if (err instanceof HttpError) throw err
      if (!isNodeError(err, 'ENOENT')) throw err
    }

    const currentWorkspaceBytes = await computeDirectoryBytes(realWorkspaceDir)
    const projectedBytes = Math.max(0, currentWorkspaceBytes - previousFileSize) + byteLength
    if (projectedBytes > maxWorkspaceBytes) {
      throw new HttpError(
        413,
        `Sandbox workspace quota exceeded (${projectedBytes} > ${maxWorkspaceBytes} bytes)`,
      )
    }

    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_TRUNC |
      (fsConstants.O_NOFOLLOW ?? 0)
    let fh: fs.FileHandle | undefined
    let st: Stats
    try {
      fh = await fs.open(safeTarget, openFlags, 0o644)
      if (typeof data === 'string') {
        await fh.writeFile(data, 'utf8')
      } else {
        await fh.writeFile(data)
      }
      st = await fh.stat()
    } catch (err) {
      if (isNodeError(err, 'ELOOP')) {
        throw new HttpError(403, 'Refusing to write through a symlink')
      }
      throw err
    } finally {
      await fh?.close()
    }

    const contentType =
      typeof body.contentType === 'string' && body.contentType.trim().length > 0
        ? body.contentType.trim()
        : inferContentType(relPath)
    contentTypeRegistry.set(getContentTypeKey(sandboxId, relPath), contentType)

    return {
      size: st.size,
      contentType,
      updatedAt: st.mtime.toISOString(),
    }
  }

  const handleFilesList = async (
    sandboxId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const relDir =
      body.path !== undefined
        ? parseRelativeWorkspacePath(body.path, workspaceRoot, true)
        : ''
    const recursive = body.recursive !== undefined ? Boolean(body.recursive) : true

    const realWorkspaceDir = await getExistingWorkspaceDir(sandboxId)
    if (!realWorkspaceDir) {
      return { files: [] }
    }

    const startDir = await resolveJailedHostPath(realWorkspaceDir, relDir)
    let startStat: Stats
    try {
      startStat = await fs.stat(startDir)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) {
        if (!relDir) return { files: [] }
        throw new HttpError(404, 'Directory not found', { files: [] })
      }
      throw err
    }

    if (!startStat.isDirectory()) {
      throw new HttpError(400, 'Target path is not a directory')
    }

    interface ListedFile {
      path: string
      size: number
      contentType: string
      updatedAt: string
      type: 'file'
    }

    const files: ListedFile[] = []
    const visitedRealDirs = new Set<string>()

    const walk = async (hostDir: string, relPrefix: string): Promise<void> => {
      const realDir = await fs.realpath(hostDir)
      if (!isWithinDir(realWorkspaceDir, realDir) || visitedRealDirs.has(realDir)) {
        return
      }
      visitedRealDirs.add(realDir)

      const entries = await fs.readdir(hostDir, { withFileTypes: true })
      for (const entry of entries) {
        const entryHostPath = path.join(hostDir, entry.name)
        const entryRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name

        if (entry.isSymbolicLink()) {
          let realEntry: string
          try {
            realEntry = await fs.realpath(entryHostPath)
          } catch {
            continue
          }
          if (!isWithinDir(realWorkspaceDir, realEntry)) {
            continue
          }
          let targetStat: Stats
          try {
            targetStat = await fs.stat(realEntry)
          } catch {
            continue
          }
          if (targetStat.isDirectory()) {
            if (recursive) {
              await walk(entryHostPath, entryRel)
            }
          } else if (targetStat.isFile()) {
            files.push({
              path: `${workspaceRoot}/${entryRel}`,
              size: targetStat.size,
              contentType: lookupContentType(sandboxId, entryRel),
              updatedAt: targetStat.mtime.toISOString(),
              type: 'file',
            })
          }
          continue
        }

        if (entry.isDirectory()) {
          if (recursive) {
            await walk(entryHostPath, entryRel)
          }
        } else if (entry.isFile()) {
          const st = await fs.stat(entryHostPath)
          files.push({
            path: `${workspaceRoot}/${entryRel}`,
            size: st.size,
            contentType: lookupContentType(sandboxId, entryRel),
            updatedAt: st.mtime.toISOString(),
            type: 'file',
          })
        }
      }
    }

    await walk(startDir, relDir)
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    return { files }
  }

  const handleFilesStat = async (
    sandboxId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const relPath = parseRelativeWorkspacePath(body.path, workspaceRoot, false)
    const realWorkspaceDir = await getExistingWorkspaceDir(sandboxId)
    if (!realWorkspaceDir) {
      throw new HttpError(404, 'File not found', { exists: false })
    }
    const hostPath = await resolveJailedHostPath(realWorkspaceDir, relPath)

    let st: Stats
    try {
      st = await fs.stat(hostPath)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) {
        throw new HttpError(404, 'File not found', { exists: false })
      }
      throw err
    }

    return {
      exists: true,
      size: st.size,
      contentType: lookupContentType(sandboxId, relPath),
      updatedAt: st.mtime.toISOString(),
      type: st.isDirectory() ? 'directory' : 'file',
    }
  }

  const handleFilesDelete = async (
    sandboxId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const relPath = parseRelativeWorkspacePath(body.path, workspaceRoot, false)
    const realWorkspaceDir = await getExistingWorkspaceDir(sandboxId)
    if (!realWorkspaceDir) {
      throw new HttpError(404, 'File not found', { deleted: false })
    }
    const hostPath = await resolveJailedHostPath(realWorkspaceDir, relPath)

    let st: Stats
    try {
      st = await fs.lstat(hostPath)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) {
        throw new HttpError(404, 'File not found', { deleted: false })
      }
      throw err
    }

    if (st.isDirectory()) {
      throw new HttpError(400, 'Cannot delete directory via /files/delete')
    }

    await fs.unlink(hostPath)
    contentTypeRegistry.delete(getContentTypeKey(sandboxId, relPath))
    return { deleted: true }
  }

  const handleDestroy = async (sandboxId: string): Promise<Record<string, unknown>> => {
    killSandboxExecs(sandboxId)
    clearSandboxContentTypes(sandboxId)
    sandboxLastAccess.delete(sandboxId)
    let realDataDir: string
    try {
      realDataDir = await fs.realpath(dataDir)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) {
        return { ok: true }
      }
      throw err
    }
    const baseDir = path.resolve(realDataDir, sandboxId)
    if (!isWithinDir(realDataDir, baseDir) || baseDir === realDataDir) {
      throw new HttpError(400, `Invalid sandboxId "${sandboxId}"`)
    }
    await fs.rm(baseDir, { recursive: true, force: true })
    return { ok: true }
  }

  const cleanupExpiredSandboxes = async (
    nowMs = Date.now(),
  ): Promise<{ removed: string[] }> => {
    if (idleTtlMs <= 0) return { removed: [] }
    let realDataDir: string
    try {
      realDataDir = await fs.realpath(dataDir)
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) return { removed: [] }
      throw err
    }

    const removed: string[] = []
    let entries
    try {
      entries = await fs.readdir(realDataDir, { withFileTypes: true })
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) return { removed: [] }
      throw err
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidateId = entry.name
      if (!SANDBOX_ID_PATTERN.test(candidateId)) continue
      if ((activeExecCountBySandbox.get(candidateId) ?? 0) > 0) continue

      const baseDir = path.resolve(realDataDir, candidateId)
      if (!isWithinDir(realDataDir, baseDir) || baseDir === realDataDir) continue

      let lastActivity = sandboxLastAccess.get(candidateId)
      if (lastActivity === undefined) {
        try {
          const st = await fs.stat(baseDir)
          lastActivity = st.mtimeMs
        } catch (err) {
          if (isNodeError(err, 'ENOENT')) continue
          throw err
        }
      }

      if (nowMs - lastActivity >= idleTtlMs) {
        await fs.rm(baseDir, { recursive: true, force: true })
        clearSandboxContentTypes(candidateId)
        sandboxLastAccess.delete(candidateId)
        removed.push(candidateId)
      }
    }

    return { removed: removed.sort() }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase()
      let parsedUrl: URL
      try {
        parsedUrl = new URL(req.url ?? '/', 'http://sandbox-runner.local')
      } catch {
        sendJson(res, 400, { error: 'Malformed request URL' })
        return
      }
      const pathname = parsedUrl.pathname

      if (method === 'GET' && pathname === '/healthz') {
        const networkIsolationEnforced =
          resolvedIsolation === 'bwrap' && Boolean(bwrapPath) && disableNetwork
        sendJson(res, 200, {
          ok: true,
          isolation: resolvedIsolation,
          networkIsolationEnforced,
          version: SANDBOX_RUNNER_VERSION,
          streaming: true,
          multiTenantSafe: false,
          limits: {
            maxWorkspaceBytes,
            maxConcurrentExecs,
            idleTtlMs,
            disableNetwork,
            ...(maxCpuSeconds !== undefined ? { maxCpuSeconds } : {}),
            ...(maxProcesses !== undefined ? { maxProcesses } : {}),
            ...(maxMemoryMb !== undefined ? { maxMemoryMb } : {}),
            cgroupScopeAvailable: Boolean(systemdRunPath),
          },
        })
        return
      }

      const isBearerAuthenticated = Boolean(
        apiKey && verifyBearerToken(req.headers.authorization, apiKey),
      )

      if (method === 'POST') {
        const secFetchSite = normalizeHeaderValue(req.headers['sec-fetch-site']).toLowerCase()
        if (secFetchSite === 'cross-site') {
          sendJson(res, 403, { error: 'Forbidden: cross-site POST requests are blocked' })
          return
        }
        const originHeader = normalizeHeaderValue(req.headers.origin)
        if (originHeader.length > 0 && !isBearerAuthenticated) {
          sendJson(res, 403, {
            error: 'Forbidden: browser Origin POST requests require Bearer apiKey authentication',
          })
          return
        }
        const rawContentType = normalizeHeaderValue(req.headers['content-type'])
        if (rawContentType.length > 0 && !isJsonContentTypeHeader(rawContentType)) {
          sendJson(res, 415, {
            error: 'Unsupported Media Type: Content-Type must start with application/json',
          })
          return
        }
      }

      if (apiKey && !isBearerAuthenticated) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }

      if (method !== 'POST') {
        sendJson(res, 405, { error: `Method ${method} not allowed` })
        return
      }

      const route = parseRoute(pathname)
      if (!route) {
        sendJson(res, 404, { error: `Unknown endpoint "${pathname}"` })
        return
      }

      const body = await readJsonBody(req, maxBodyBytes)
      const headerSandboxId =
        typeof req.headers['x-sandbox-id'] === 'string'
          ? req.headers['x-sandbox-id'].trim()
          : undefined
      const bodySandboxId =
        typeof body.sandboxId === 'string' ? body.sandboxId.trim() : undefined

      const rawSandboxId =
        route.routeSandboxId ?? (headerSandboxId || undefined) ?? (bodySandboxId || undefined)
      const sandboxId = validateSandboxId(rawSandboxId)
      if (route.op !== '/destroy') {
        touchSandbox(sandboxId)
      }

      if (route.op === '/exec/stream') {
        await runExecStream(sandboxId, body, req, res)
        return
      }

      let result: Record<string, unknown>
      switch (route.op) {
        case '/exec':
          result = await runExec(sandboxId, body, req, res)
          break
        case '/files/read':
          result = await handleFilesRead(sandboxId, body)
          break
        case '/files/write':
          result = await handleFilesWrite(sandboxId, body)
          break
        case '/files/list':
          result = await handleFilesList(sandboxId, body)
          break
        case '/files/stat':
          result = await handleFilesStat(sandboxId, body)
          break
        case '/files/delete':
          result = await handleFilesDelete(sandboxId, body)
          break
        case '/destroy':
          result = await handleDestroy(sandboxId)
          break
        default:
          throw new HttpError(404, `Unknown endpoint "${route.op}"`)
      }

      sendJson(res, 200, result)
    })().catch((err: unknown) => {
      if (err instanceof HttpError) {
        sendJson(res, err.status, {
          ...(err.payload ?? {}),
          error: err.message,
        })
        return
      }
      const message = err instanceof Error ? err.message : 'Internal server error'
      sendJson(res, 500, { error: message })
    })
  })

  let boundPort = port

  return {
    server,
    isolation: resolvedIsolation,
    workspaceRoot,
    dataDir,
    host,
    get port() {
      return boundPort
    },
    async start(): Promise<SandboxRunnerStartInfo> {
      if (!isLoopbackHost(host) && !apiKey) {
        throw new Error(
          `Refusing to bind sandbox-runner on non-loopback host "${host}" without apiKey configured`,
        )
      }
      await fs.mkdir(dataDir, { recursive: true })
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          server.off('error', onError)
          const addr = server.address() as AddressInfo | null
          if (addr && typeof addr.port === 'number') {
            boundPort = addr.port
          }
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, host)
      })
      if (idleTtlMs > 0 && !gcTimer) {
        const intervalMs = Math.min(60_000, Math.max(1_000, Math.floor(idleTtlMs / 2)))
        gcTimer = setInterval(() => {
          void cleanupExpiredSandboxes().catch(() => undefined)
        }, intervalMs)
        gcTimer.unref?.()
      }
      const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
      return {
        host,
        port: boundPort,
        url: `http://${displayHost}:${boundPort}`,
        isolation: resolvedIsolation,
      }
    },
    cleanupExpiredSandboxes,
    async close(): Promise<void> {
      if (gcTimer) {
        clearInterval(gcTimer)
        gcTimer = undefined
      }
      killAllExecs()
      await new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
        server.closeIdleConnections?.()
      })
    },
  }
}

export const createSandboxServer = createSandboxRunnerServer
