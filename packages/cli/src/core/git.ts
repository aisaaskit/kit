import { spawnSync } from 'node:child_process'

const DEFAULT_GIT_TIMEOUT_MS = 10_000
const GIT_SHA_RE = /^[0-9a-f]{7,64}$/i
const AISAAS_METADATA_PATH_RE =
  /^\.aisaas\/(graph\.json|state\/|releases\/|plans\/|build-proof)/i

/**
 * Execute a git subcommand directly via `spawnSync('git', args)` without invoking a shell.
 * Returns trimmed stdout on exit code 0, or `null` if git fails or is unavailable.
 */
export function runGit(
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
    return (res.stdout ?? '').trim()
  } catch {
    return null
  }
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
 * Check whether the git working tree in `dir` is clean.
 * Optionally ignores generated `.aisaas/` runtime metadata files.
 */
export function isGitClean(
  dir: string,
  opts?: { ignoreAisaasMetadata?: boolean },
): boolean {
  const porcelain = runGit(dir, ['status', '--porcelain', '-uall'])
  if (porcelain === null) return false
  const dirtyLines = porcelain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => {
      if (!opts?.ignoreAisaasMetadata) return true
      const pathPart = line.replace(/^[A-Z? ]+\s+/, '').trim()
      return !AISAAS_METADATA_PATH_RE.test(pathPart)
    })
  return dirtyLines.length === 0
}

/**
 * Return the number of commits HEAD is behind its upstream tracking branch, or `null` if unknown.
 */
export function getGitBehindOriginCount(dir: string): number | null {
  const behindRaw = runGit(dir, ['rev-list', '--count', 'HEAD..@{u}'])
  return behindRaw !== null && /^\d+$/.test(behindRaw) ? Number(behindRaw) : null
}
