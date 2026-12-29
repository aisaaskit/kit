import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const DEFAULT_GIT_TIMEOUT_MS = 10_000
const GIT_SHA_RE = /^[0-9a-f]{7,64}$/i
const AISAAS_METADATA_PATH_RE =
  /^\.aisaas\/(graph\.json|state\/|releases\/|plans\/|build-proof|walkthrough\/|screenshots\/|adoption-report\.json)/i

export const AISAAS_RUNTIME_GITIGNORE_ENTRIES = [
  '.aisaas/state/',
  '.aisaas/walkthrough/',
  '.aisaas/screenshots/',
  '.aisaas/adoption-report.json',
] as const

export interface EnsureAisaasGitignoreResult {
  path: string
  existed: boolean
  changed: boolean
  added: string[]
}

/**
 * Ensure `.gitignore` ignores AISaaS runtime artifacts (`.aisaas/state/`,
 * `.aisaas/walkthrough/`, `.aisaas/screenshots/`, `.aisaas/adoption-report.json`)
 * while keeping `.aisaas/profile.yaml` tracked in git.
 */
export function ensureAisaasRuntimeGitignore(
  targetDir: string,
  opts?: { dryRun?: boolean },
): EnsureAisaasGitignoreResult {
  const gitignoreAbs = resolve(targetDir, '.gitignore')
  const existed = existsSync(gitignoreAbs)
  const original = existed ? readFileSync(gitignoreAbs, 'utf8') : ''
  const existingLines = new Set(
    original
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#')),
  )

  const added: string[] = []
  for (const entry of AISAAS_RUNTIME_GITIGNORE_ENTRIES) {
    if (!existingLines.has(entry) && !existingLines.has(`/${entry}`)) {
      added.push(entry)
    }
  }

  const hasWildcardAisaasIgnore =
    existingLines.has('.aisaas/*') || existingLines.has('/.aisaas/*')
  const hasProfileUnignore =
    existingLines.has('!.aisaas/profile.yaml') || existingLines.has('!/.aisaas/profile.yaml')
  if (hasWildcardAisaasIgnore && !hasProfileUnignore) {
    added.push('!.aisaas/profile.yaml')
  }

  if (added.length === 0) {
    return { path: gitignoreAbs, existed, changed: false, added: [] }
  }

  if (!opts?.dryRun) {
    const header = '# AISaaS runtime artifacts (keep .aisaas/profile.yaml tracked)'
    const prefix =
      original.length === 0
        ? ''
        : original.endsWith('\n')
          ? `${original}\n`
          : `${original}\n\n`
    const hasHeader = original.includes(header)
    const block = hasHeader ? `${added.join('\n')}\n` : `${header}\n${added.join('\n')}\n`
    writeFileSync(gitignoreAbs, `${prefix}${block}`, 'utf8')
  }

  return { path: gitignoreAbs, existed, changed: true, added }
}

/**
 * Execute a git subcommand directly via `spawnSync('git', args)` without invoking a shell.
 * Returns raw stdout (untrimmed) on exit code 0, or `null` if git fails or is unavailable.
 */
function runGitRaw(
  dir: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): string | null {
  try {
    const res = spawnSync('git', [...args], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: timeoutMs,
    })
    if (res.error || res.status !== 0) return null
    return res.stdout ?? ''
  } catch {
    return null
  }
}

/**
 * Execute a git subcommand directly via `spawnSync('git', args)` without invoking a shell.
 * Returns trimmed stdout on exit code 0, or `null` if git fails or is unavailable.
 */
export function runGit(
  dir: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): string | null {
  const raw = runGitRaw(dir, args, timeoutMs)
  return raw === null ? null : raw.trim()
}

/**
 * Parse `git -c core.quotepath=false status --porcelain -uall -z` output into dirty file paths.
 * Properly handles NUL-delimited records, non-ASCII paths, paths with spaces/backslashes, and
 * `R`/`C` two-path rename/copy records (checking BOTH destination and source paths against
 * `AISAAS_METADATA_PATH_RE` when `ignoreAisaasMetadata` is enabled).
 */
export function parseGitPorcelainZ(
  raw: string,
  opts?: { ignoreAisaasMetadata?: boolean; limit?: number },
): string[] {
  const tokens = raw.split('\0')
  const files: string[] = []
  const ignoreMeta = Boolean(opts?.ignoreAisaasMetadata)
  const limit =
    typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
      ? opts.limit
      : Number.POSITIVE_INFINITY

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!
    if (entry.length < 4) continue
    const x = entry[0]!
    const y = entry[1]!
    const path1 = entry.slice(3)
    let path2: string | null = null
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      if (i + 1 < tokens.length) {
        path2 = tokens[i + 1]!
        i += 1
      }
    }
    if (!path1) continue
    if (ignoreMeta) {
      const p1IsMeta = AISAAS_METADATA_PATH_RE.test(path1)
      const p2IsMeta = path2 !== null ? AISAAS_METADATA_PATH_RE.test(path2) : true
      if (p1IsMeta && p2IsMeta) continue
      files.push(!p1IsMeta ? path1 : path2!)
    } else {
      files.push(path1)
    }
    if (files.length >= limit) break
  }

  return files
}

/**
 * Return the full HEAD commit SHA for `dir`, or `null` when not in a git repo / no commits exist.
 */
export function getGitHeadSha(dir: string): string | null {
  const sha = runGit(dir, ['rev-parse', 'HEAD'])
  if (!sha || !GIT_SHA_RE.test(sha)) return null
  return sha
}

/**
 * Return the current git branch name (or `HEAD` when detached), or `null` if unavailable.
 */
export function getGitBranch(dir: string): string | null {
  const branch = runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  return branch && branch.length > 0 ? branch : null
}

/**
 * List dirty file paths in the git working tree of `dir` using `-z` NUL-delimited porcelain output.
 * Single source of truth shared with `isGitClean` so `DIRTY_GIT_HEAD` and `dirty_files` never disagree.
 */
export function listDirtyGitFiles(
  dir: string,
  opts?: { ignoreAisaasMetadata?: boolean; limit?: number },
): string[] {
  const raw = runGitRaw(dir, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall', '-z'])
  if (raw === null) return []
  return parseGitPorcelainZ(raw, opts)
}

/**
 * Check whether the git working tree in `dir` is clean.
 * Optionally ignores generated `.aisaas/` runtime metadata files.
 */
export function isGitClean(
  dir: string,
  opts?: { ignoreAisaasMetadata?: boolean },
): boolean {
  const raw = runGitRaw(dir, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall', '-z'])
  if (raw === null) return false
  return (
    parseGitPorcelainZ(raw, {
      ignoreAisaasMetadata: opts?.ignoreAisaasMetadata,
      limit: 1,
    }).length === 0
  )
}

/**
 * Return the number of commits HEAD is behind its upstream tracking branch, or `null` if unknown.
 */
export function getGitBehindOriginCount(dir: string): number | null {
  const behindRaw = runGit(dir, ['rev-list', '--count', 'HEAD..@{u}'])
  return behindRaw !== null && /^\d+$/.test(behindRaw) ? Number(behindRaw) : null
}

export interface GitBehindOriginCheckResult {
  checked: boolean
  fetched: boolean
  targetRef: string | null
  behindCount: number | null
}

/**
 * Lightweight production deploy freshness check: optionally runs `git fetch --no-tags --quiet origin`
 * (non-interactive) and compares local `HEAD` against `origin/main` (falling back to `origin/master`
 * or `@{u}`). Returns `{ checked: false }` safely for non-git directories or repos without an `origin` remote.
 */
export function checkGitBehindOriginDefaultBranch(
  dir: string,
  opts?: { fetch?: boolean; fetchTimeoutMs?: number },
): GitBehindOriginCheckResult {
  if (!getGitHeadSha(dir)) {
    return { checked: false, fetched: false, targetRef: null, behindCount: null }
  }
  const originUrl = runGit(dir, ['remote', 'get-url', 'origin'])
  if (!originUrl) {
    return { checked: false, fetched: false, targetRef: null, behindCount: null }
  }

  let fetched = false
  if (opts?.fetch !== false) {
    try {
      const fetchRes = spawnSync('git', ['fetch', '--no-tags', '--quiet', 'origin'], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: opts?.fetchTimeoutMs ?? 12_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
      fetched = !fetchRes.error && fetchRes.status === 0
    } catch {
      fetched = false
    }
  }

  const candidateRefs = ['origin/main', 'origin/master', '@{u}']
  let targetRef: string | null = null
  for (const ref of candidateRefs) {
    if (runGit(dir, ['rev-parse', '--verify', '--quiet', ref]) !== null) {
      targetRef = ref
      break
    }
  }
  if (!targetRef) {
    return { checked: false, fetched, targetRef: null, behindCount: null }
  }

  const behindRaw = runGit(dir, ['rev-list', '--count', `HEAD..${targetRef}`])
  if (behindRaw === null || !/^\d+$/.test(behindRaw)) {
    return { checked: false, fetched, targetRef, behindCount: null }
  }
  return {
    checked: true,
    fetched,
    targetRef,
    behindCount: Number(behindRaw),
  }
}
