import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { AutonomyLevel, TargetEnv, Verdict } from '@aisaaskit/contracts'
import { checkReadOnlyProtectionZone, matchesAllowlist } from './arbitration.js'
import {
  DAEMON_USER_AGENT,
  type ControlProjectSummary,
  type DashboardHttpClient,
  type GitHubTokenPermissions,
} from './dashboard-http-client.js'

const SCHEMA_MIGRATION_PATH_RE =
  /(?:^|\/)(?:migrations?|prisma\/migrations|drizzle|db\/migrations)(?:\/|$)|\.sql$/i

const execFileAsync = promisify(execFile)

export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com'
export const DEFAULT_GITHUB_PATROL_PERMISSIONS: GitHubTokenPermissions = {
  contents: 'write',
  pull_requests: 'write',
  metadata: 'read',
}

const GITHUB_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{12,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{12,}/g,
  /(https?:\/\/)(?:x-access-token|[^:@/\s]+):[^@/\s]+@/gi,
  /(Authorization:\s*(?:Bearer|token)\s+)\S+/gi,
]

export interface NormalizedGitHubRepo {
  owner: string
  name: string
  fullName: string
  httpsUrl: string
}

/**
 * Normalizes `owner/repo`, `https://github.com/owner/repo(.git)`, or `git@github.com:owner/repo(.git)`
 * into a credential-free `owner/repo` slug and HTTPS clone URL.
 */
export function normalizeGitHubRepoSlug(raw: string): NormalizedGitHubRepo | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  let candidate = trimmed
  const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(candidate)
  if (sshMatch) {
    candidate = `${sshMatch[1]}/${sshMatch[2]}`
  } else if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate)
      if (parsed.hostname.toLowerCase() !== 'github.com') {
        return null
      }
      const segments = parsed.pathname
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(Boolean)
      if (segments.length < 2) return null
      candidate = `${segments[0]}/${segments[1]!.replace(/\.git$/i, '')}`
    } catch {
      return null
    }
  } else {
    candidate = candidate.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  }

  const parts = candidate.split('/')
  if (parts.length !== 2) return null
  const [owner, name] = parts
  if (!owner || !name) return null
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return null
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) return null

  const fullName = `${owner}/${name}`
  return {
    owner,
    name,
    fullName,
    httpsUrl: `https://github.com/${fullName}.git`,
  }
}

function normalizedRepoKeyForComparison(raw: string): string {
  const slug = normalizeGitHubRepoSlug(raw)
  return slug ? slug.fullName.toLowerCase() : raw.trim().toLowerCase()
}

export function resolveTenantRepoUrl(opts: {
  payload?: Record<string, unknown> | null
  projectSummary?: ControlProjectSummary | null
  /**
   * When true (multi-tenant mode), ONLY Console's authoritative `projectSummary.repo_url` /
   * `projectSummary.github_repo` is trusted; untrusted `payload.repo_url` without a matching
   * authoritative project repo is rejected.
   */
  requireAuthoritative?: boolean
}): string | null {
  const authoritativeCandidates = [
    opts.projectSummary?.repo_url,
    opts.projectSummary?.github_repo,
  ]
  let authoritative: string | null = null
  for (const val of authoritativeCandidates) {
    if (typeof val === 'string' && val.trim()) {
      authoritative = val.trim()
      break
    }
  }

  const payloadCandidates = [
    opts.payload?.repo_url,
    opts.payload?.github_repo,
  ]
  let payloadRepo: string | null = null
  for (const val of payloadCandidates) {
    if (typeof val === 'string' && val.trim()) {
      payloadRepo = val.trim()
      break
    }
  }

  if (authoritative && payloadRepo) {
    if (normalizedRepoKeyForComparison(authoritative) !== normalizedRepoKeyForComparison(payloadRepo)) {
      throw new Error(
        `TENANT_REPO_URL_MISMATCH: payload repo_url (${redactGitHubTokens(payloadRepo)}) does not match authoritative Console project repo_url (${redactGitHubTokens(authoritative)})`,
      )
    }
  }

  if (authoritative) {
    return authoritative
  }

  if (opts.requireAuthoritative) {
    if (payloadRepo) {
      throw new Error(
        `TENANT_REPO_URL_UNVERIFIED: multi-tenant mode requires authoritative Console project repo_url; rejecting unverified payload repo_url (${redactGitHubTokens(payloadRepo)})`,
      )
    }
    return null
  }

  return payloadRepo
}

export function buildTenantFixBranchName(ticketId: string): string {
  const safeTicketId = ticketId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'ticket'
  return `aisaas/tk-${safeTicketId}`
}

/**
 * Scrubs GitHub App installation tokens, PATs, Basic auth URL credentials, and
 * explicit secret tokens from logs, errors, and PR descriptions.
 */
export function redactGitHubTokens(
  text: string,
  extraTokens?: readonly (string | undefined | null)[],
): string {
  if (!text) return text
  let out = text
  if (extraTokens) {
    for (const rawTok of extraTokens) {
      const tok = rawTok?.trim()
      if (!tok || tok.length < 6) continue
      out = out.split(tok).join('[REDACTED_GITHUB_TOKEN]')
      try {
        const encoded = encodeURIComponent(tok)
        if (encoded !== tok) {
          out = out.split(encoded).join('[REDACTED_GITHUB_TOKEN]')
        }
      } catch {
        // ignore encoding errors
      }
    }
  }
  for (const pattern of GITHUB_TOKEN_PATTERNS) {
    out = out.replace(pattern, (match, g1) => {
      if (typeof g1 === 'string' && /^https?:\/\/$/i.test(g1)) {
        return `${g1}x-access-token:[REDACTED_GITHUB_TOKEN]@`
      }
      if (typeof g1 === 'string' && /^Authorization:/i.test(g1)) {
        return `${g1}[REDACTED_GITHUB_TOKEN]`
      }
      return '[REDACTED_GITHUB_TOKEN]'
    })
  }
  return out
}

export interface RunGitWithAskPassOptions {
  token: string
  cwd?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

export interface GitCommandOutput {
  ok: boolean
  stdout: string
  stderr: string
}

/**
 * Executes a `git` command with in-memory token injection via `GIT_ASKPASS`.
 *
 * Security invariants:
 * - The temporary `GIT_ASKPASS` helper script contains NO secret literal; it only reads
 *   `$AISAAS_GIT_ASKPASS_TOKEN` from the child process environment.
 * - `-c credential.helper=` disables OS keychain / `.git-credentials` persistence.
 * - `GIT_TERMINAL_PROMPT=0` prevents interactive hangs.
 * - The helper script dir (`0o700`) is unconditionally deleted in `finally`.
 * - Both `stdout` and `stderr` are scrubbed via `redactGitHubTokens`.
 */
export async function runGitWithAskPass(
  args: string[],
  opts: RunGitWithAskPassOptions,
): Promise<GitCommandOutput> {
  const token = opts.token.trim()
  if (!token) {
    return { ok: false, stdout: '', stderr: 'Missing GitHub installation token for GIT_ASKPASS' }
  }

  const askPassDir = mkdtempSync(join(tmpdir(), 'aisaas-git-askpass-'))
  try {
    chmodSync(askPassDir, 0o700)
    const askPassScript = join(askPassDir, 'askpass.sh')
    const scriptBody = [
      '#!/bin/sh',
      'case "$1" in',
      '  *[Uu]sername*) printf \'%s\\n\' \'x-access-token\' ;;',
      '  *[Pp]assword*) printf \'%s\\n\' "$AISAAS_GIT_ASKPASS_TOKEN" ;;',
      '  *) printf \'\\n\' ;;',
      'esac',
      '',
    ].join('\n')
    writeFileSync(askPassScript, scriptBody, { mode: 0o700 })
    chmodSync(askPassScript, 0o700)

    const hardenedArgs = [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'credential.helper=',
      '-c',
      'credential.https://github.com.helper=',
      '-c',
      'http.proxy=',
      '-c',
      'core.gitProxy=',
      '-c',
      'http.sslVerify=true',
      ...args,
    ]
    const childEnv: NodeJS.ProcessEnv = {
      ...(opts.env ?? process.env),
      GIT_ASKPASS: askPassScript,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      AISAAS_GIT_ASKPASS_TOKEN: token,
    }

    try {
      const res = await execFileAsync('git', hardenedArgs, {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env: childEnv,
      })
      return {
        ok: true,
        stdout: redactGitHubTokens(res.stdout.trim(), [token]),
        stderr: redactGitHubTokens(res.stderr.trim(), [token]),
      }
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string }
      return {
        ok: false,
        stdout: redactGitHubTokens((e.stdout ?? '').trim(), [token]),
        stderr: redactGitHubTokens((e.stderr ?? e.message ?? String(err)).trim(), [token]),
      }
    }
  } finally {
    try {
      rmSync(askPassDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
}

export interface EphemeralTenantCloneHandle {
  mainRepoPath: string
  worktreePath: string
  effectiveWorkdir: string
  worktreeBranch: string
  baseRef: string
  defaultBranch: string
  baseCommit: string
  createdSymlinks: string[]
  ephemeralClone: true
  githubRepo: string
  installationId: number
  deliveryMode: 'pull_request'
  ephemeralRemoteUrl: string
}

const FORBIDDEN_GIT_CONFIG_SECTIONS: Readonly<Record<string, string>> = {
  include: 'include',
  includeif: 'includeIf',
  credential: 'credential',
  filter: 'filter',
}

const FORBIDDEN_GIT_CONFIG_KEYS: Readonly<Record<string, string>> = {
  insteadof: 'insteadOf',
  pushinsteadof: 'pushInsteadOf',
  helper: 'credential.helper',
  proxy: 'proxy',
  gitproxy: 'core.gitProxy',
  sslverify: 'http.sslVerify',
  uploadpack: 'uploadpack',
  receivepack: 'receivepack',
  extraheader: 'http.extraHeader',
  sshcommand: 'core.sshCommand',
  askpass: 'core.askPass',
  hookspath: 'core.hooksPath',
  fsmonitor: 'core.fsmonitor',
  pager: 'core.pager',
  editor: 'core.editor',
  external: 'diff.external',
  driver: 'merge.driver',
}

const ALLOWED_CORE_KEYS = new Set<string>([
  'repositoryformatversion',
  'filemode',
  'bare',
  'logallrefupdates',
  'ignorecase',
  'precomposeunicode',
  'symlinks',
  'autocrlf',
  'safecrlf',
  'eol',
  'quotepath',
  'hidedotfiles',
  'longpaths',
  'fscache',
  'protecthfs',
  'protectntfs',
])

const ALLOWED_ORIGIN_REMOTE_KEYS = new Set<string>(['url', 'pushurl', 'fetch', 'tagopt'])
const ALLOWED_BRANCH_KEYS = new Set<string>(['remote', 'merge', 'rebase', 'description'])
const ALLOWED_USER_KEYS = new Set<string>(['name', 'email'])

function parseGitConfigValue(rawValue: string): { ok: true; value: string } | { ok: false } {
  const trimmed = rawValue.trim()
  let out = ''
  let inQuotes = false
  let escaped = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (escaped) {
      if (ch === '"' || ch === '\\') {
        out += ch
      } else if (ch === 'n') {
        out += '\n'
      } else if (ch === 't') {
        out += '\t'
      } else if (ch === 'b') {
        out += '\b'
      } else {
        return { ok: false }
      }
      escaped = false
      continue
    }
    if (ch === '\\') {
      if (inQuotes) {
        escaped = true
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && (ch === '#' || ch === ';')) {
      break
    }
    out += ch
  }
  if (inQuotes || escaped) {
    return { ok: false }
  }
  return { ok: true, value: out.trim() }
}

function findGitConfigSectionHeaderEnd(line: string): number {
  let inQuotes = false
  let escaped = false
  for (let i = 1; i < line.length; i += 1) {
    const ch = line[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (inQuotes) {
      if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuotes = false
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
      continue
    }
    if (ch === ']') {
      return i
    }
  }
  return -1
}

/**
 * Verifies `.git/config` inside an ephemeral clone was not tampered with by the LLM agent
 * before Host invokes `runGitWithAskPass` with a minted GitHub App token.
 * Enforces both explicit forbidden-directive rejection and a strict section/key allowlist.
 */
export function assertSafeEphemeralGitConfig(
  worktreePath: string,
  expectedRemoteUrl: string,
): { ok: true } | { ok: false; reason: string } {
  const gitDirPath = join(worktreePath, '.git')
  const gitConfigPath = join(gitDirPath, 'config')
  if (!existsSync(gitConfigPath)) {
    return { ok: false, reason: 'SECURITY_VIOLATION: missing .git/config in ephemeral clone' }
  }
  try {
    if (lstatSync(gitDirPath).isSymbolicLink() || lstatSync(gitConfigPath).isSymbolicLink()) {
      return {
        ok: false,
        reason: 'SECURITY_VIOLATION: .git/config must not be a symlink in ephemeral clone',
      }
    }
  } catch {
    return { ok: false, reason: 'SECURITY_VIOLATION: unable to stat .git/config in ephemeral clone' }
  }
  if (existsSync(join(worktreePath, '.git', 'config.worktree'))) {
    return {
      ok: false,
      reason: 'SECURITY_VIOLATION: unexpected .git/config.worktree in ephemeral clone',
    }
  }

  const content = readFileSync(gitConfigPath, 'utf8')
  if (content.includes('\0')) {
    return { ok: false, reason: 'SECURITY_VIOLATION: NUL byte detected in ephemeral .git/config' }
  }
  if (/(?:^|[^\\])(?:\\\\)*\\\r?$/m.test(content)) {
    return {
      ok: false,
      reason: 'SECURITY_VIOLATION: line continuation detected in ephemeral .git/config',
    }
  }

  interface ParsedSection {
    section: string
    subsection?: string
    rawHeader: string
    hasDeprecatedDotSyntax: boolean
    hasEscapedSubsection: boolean
  }
  interface ParsedEntry {
    section: ParsedSection
    key: string
    value: string
  }

  const sections: ParsedSection[] = []
  const entries: ParsedEntry[] = []
  let currentSection: ParsedSection | null = null

  const parseKeyValueIntoCurrent = (kvText: string): { ok: true } | { ok: false; reason: string } => {
    if (!currentSection) {
      return {
        ok: false,
        reason: 'SECURITY_VIOLATION: git config entry outside section header in ephemeral .git/config',
      }
    }
    const eqIdx = kvText.indexOf('=')
    let key: string
    let value: string
    if (eqIdx === -1) {
      const stripped = kvText.replace(/[#;].*$/, '').trim()
      key = stripped.toLowerCase()
      value = 'true'
    } else {
      key = kvText.slice(0, eqIdx).trim().toLowerCase()
      const parsedVal = parseGitConfigValue(kvText.slice(eqIdx + 1))
      if (!parsedVal.ok) {
        return {
          ok: false,
          reason: `SECURITY_VIOLATION: malformed git config value for '${currentSection.section}.${key}' in ephemeral .git/config`,
        }
      }
      value = parsedVal.value
    }
    if (!/^[a-z][a-z0-9-]*$/.test(key)) {
      return {
        ok: false,
        reason: `SECURITY_VIOLATION: malformed git config key '${key}' in ephemeral .git/config`,
      }
    }
    entries.push({ section: currentSection, key, value })
    return { ok: true }
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      const closeIdx = findGitConfigSectionHeaderEnd(line)
      if (closeIdx === -1) {
        return {
          ok: false,
          reason: 'SECURITY_VIOLATION: malformed git config section header in ephemeral .git/config',
        }
      }
      const inside = line.slice(1, closeIdx)
      const trailing = line.slice(closeIdx + 1).trim()
      const stdMatch = /^\s*([a-zA-Z][a-zA-Z0-9-]*)(?:\s+"((?:[^"\\]|\\.)*)")?\s*$/.exec(inside)
      const dotMatch = !stdMatch
        ? /^\s*([a-zA-Z][a-zA-Z0-9-]*)\.([^\s]+)\s*$/.exec(inside)
        : null
      if (!stdMatch && !dotMatch) {
        return {
          ok: false,
          reason: `SECURITY_VIOLATION: malformed git config section header '[${inside.trim()}]' in ephemeral .git/config`,
        }
      }
      const sectionName = (stdMatch?.[1] ?? dotMatch![1]!).toLowerCase()
      const subsection = stdMatch ? stdMatch[2] : dotMatch![2]
      const parsedSection: ParsedSection = {
        section: sectionName,
        ...(subsection !== undefined ? { subsection } : {}),
        rawHeader: `[${inside.trim()}]`,
        hasDeprecatedDotSyntax: Boolean(dotMatch),
        hasEscapedSubsection: Boolean(subsection && subsection.includes('\\')),
      }
      sections.push(parsedSection)
      currentSection = parsedSection

      if (trailing && !trailing.startsWith('#') && !trailing.startsWith(';')) {
        const kvRes = parseKeyValueIntoCurrent(trailing)
        if (!kvRes.ok) return kvRes
      }
      continue
    }

    const kvRes = parseKeyValueIntoCurrent(line)
    if (!kvRes.ok) return kvRes
  }

  // Pass 1: Reject explicit forbidden sections and keys with descriptive directive names
  for (const sec of sections) {
    const forbiddenSection = FORBIDDEN_GIT_CONFIG_SECTIONS[sec.section]
    if (forbiddenSection) {
      return {
        ok: false,
        reason: `SECURITY_VIOLATION: forbidden git config directive '${forbiddenSection}' detected in ephemeral .git/config`,
      }
    }
  }
  for (const entry of entries) {
    const forbiddenKey = FORBIDDEN_GIT_CONFIG_KEYS[entry.key]
    if (forbiddenKey) {
      return {
        ok: false,
        reason: `SECURITY_VIOLATION: forbidden git config directive '${forbiddenKey}' detected in ephemeral .git/config`,
      }
    }
  }

  // Pass 2: Enforce strict allowlist of sections & keys (no bypass via novel/obfuscated directives)
  for (const sec of sections) {
    if (sec.hasDeprecatedDotSyntax || sec.hasEscapedSubsection) {
      return {
        ok: false,
        reason: `SECURITY_VIOLATION: disallowed git config section syntax '${sec.rawHeader}' in ephemeral .git/config`,
      }
    }
    const isAllowedSection =
      (sec.section === 'core' && sec.subsection === undefined) ||
      (sec.section === 'remote' && sec.subsection === 'origin') ||
      (sec.section === 'branch' && typeof sec.subsection === 'string' && sec.subsection.length > 0) ||
      (sec.section === 'user' && sec.subsection === undefined)
    if (!isAllowedSection) {
      return {
        ok: false,
        reason: `SECURITY_VIOLATION: disallowed git config section '${sec.rawHeader}' in ephemeral .git/config`,
      }
    }
  }

  const originUrls: string[] = []
  for (const entry of entries) {
    const { section, subsection } = entry.section
    if (section === 'core') {
      if (!ALLOWED_CORE_KEYS.has(entry.key)) {
        return {
          ok: false,
          reason: `SECURITY_VIOLATION: disallowed git config key 'core.${entry.key}' in ephemeral .git/config`,
        }
      }
    } else if (section === 'remote' && subsection === 'origin') {
      if (!ALLOWED_ORIGIN_REMOTE_KEYS.has(entry.key)) {
        return {
          ok: false,
          reason: `SECURITY_VIOLATION: disallowed git config key 'remote.origin.${entry.key}' in ephemeral .git/config`,
        }
      }
      if (entry.key === 'url' || entry.key === 'pushurl') {
        originUrls.push(entry.value)
      }
    } else if (section === 'branch') {
      if (!ALLOWED_BRANCH_KEYS.has(entry.key)) {
        return {
          ok: false,
          reason: `SECURITY_VIOLATION: disallowed git config key 'branch.${entry.key}' in ephemeral .git/config`,
        }
      }
      if (entry.key === 'remote' && entry.value !== 'origin') {
        return {
          ok: false,
          reason: `SECURITY_VIOLATION: disallowed branch remote '${redactGitHubTokens(entry.value)}' in ephemeral .git/config`,
        }
      }
    } else if (section === 'user') {
      if (!ALLOWED_USER_KEYS.has(entry.key)) {
        return {
          ok: false,
          reason: `SECURITY_VIOLATION: disallowed git config key 'user.${entry.key}' in ephemeral .git/config`,
        }
      }
    }
  }

  // Pass 3: Verify remote.origin.url / pushurl strictly matches expectedRemoteUrl
  if (originUrls.length === 0) {
    return { ok: false, reason: 'SECURITY_VIOLATION: remote.origin.url missing in ephemeral .git/config' }
  }
  for (const u of originUrls) {
    if (u !== expectedRemoteUrl) {
      return {
        ok: false,
        reason: `SECURITY_VIOLATION: remote.origin.url tampered (expected '${redactGitHubTokens(expectedRemoteUrl)}', found '${redactGitHubTokens(u)}')`,
      }
    }
  }
  return { ok: true }
}

export interface ResolveGitHubDeliveryTokenInput {
  client: Pick<DashboardHttpClient, 'mintGitHubInstallationToken' | 'workspaceId'>
  repo: string
  workspaceId?: string
  ticketId: string
  permissions?: GitHubTokenPermissions
  env?: NodeJS.ProcessEnv
  ghAuthTokenFn?: () => Promise<string | null>
}

export type ResolveGitHubDeliveryTokenResult =
  | {
      ok: true
      token: string
      source: 'github_app' | 'env_token' | 'gh_cli'
      installationId: number
      expiresAt: string
      permissions: Record<string, string>
    }
  | {
      ok: false
      errorCode: string
      error: string
    }

const GITHUB_FALLBACK_ELIGIBLE_ERRORS = new Set([
  'github_app_not_configured',
])

function isFallbackEligibleMintError(
  minted: { status?: number; error: string },
  envVars: NodeJS.ProcessEnv,
): boolean {
  // Security invariant (P0-2): 403 / authorization denials MUST ALWAYS fail-closed.
  // Local host token fallback is permitted ONLY when explicitly opted-in via
  // AISAAS_PATROL_ALLOW_HOST_GH_FALLBACK=1 AND Console reports 503 github_app_not_configured.
  if (envVars.AISAAS_PATROL_ALLOW_HOST_GH_FALLBACK !== '1') {
    return false
  }
  if (minted.status === 403) {
    return false
  }
  const errCode = minted.error.trim().toLowerCase()
  if (errCode === 'forbidden' || errCode === 'github_repo_not_authorized') {
    return false
  }
  if (GITHUB_FALLBACK_ELIGIBLE_ERRORS.has(errCode)) return true
  if (minted.status === 503 && errCode === 'http_503') return true
  return false
}

async function readLocalGhAuthToken(env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const res = await execFileAsync('gh', ['auth', 'token'], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      env,
    })
    const tok = res.stdout.trim()
    return tok.length > 0 ? tok : null
  } catch {
    return null
  }
}

/**
 * Resolves a GitHub credential for Scoped Repair PR delivery:
 * 1. Primary: Console-minted 1-hour GitHub App installation token (`POST /v1/control/github/token`).
 * 2. Fail-closed on any 403 / `github_repo_not_authorized` / `forbidden` denial.
 * 3. Opt-in Fallback ONLY when `AISAAS_PATROL_ALLOW_HOST_GH_FALLBACK=1` AND Console returns
 *    503 `github_app_not_configured`: `GITHUB_TOKEN` / `GH_TOKEN`, then local `gh auth token`.
 */
export async function resolveGitHubDeliveryToken(
  input: ResolveGitHubDeliveryTokenInput,
): Promise<ResolveGitHubDeliveryTokenResult> {
  const minted = await input.client.mintGitHubInstallationToken({
    repo: input.repo,
    workspace_id: input.workspaceId ?? input.client.workspaceId,
    ticket_id: input.ticketId,
    permissions: input.permissions ?? DEFAULT_GITHUB_PATROL_PERMISSIONS,
  })
  if (minted.ok) {
    return {
      ok: true,
      token: minted.token,
      source: 'github_app',
      installationId: minted.installation_id,
      expiresAt: minted.expires_at,
      permissions: minted.permissions,
    }
  }

  const envVars = input.env ?? process.env
  if (isFallbackEligibleMintError(minted, envVars)) {
    const envToken = envVars.GITHUB_TOKEN?.trim() || envVars.GH_TOKEN?.trim() || ''
    if (envToken) {
      return {
        ok: true,
        token: envToken,
        source: 'env_token',
        installationId: 0,
        expiresAt: '',
        permissions: {},
      }
    }

    const ghToken = input.ghAuthTokenFn
      ? await input.ghAuthTokenFn().catch(() => null)
      : await readLocalGhAuthToken(envVars)
    if (ghToken && ghToken.trim()) {
      return {
        ok: true,
        token: ghToken.trim(),
        source: 'gh_cli',
        installationId: 0,
        expiresAt: '',
        permissions: {},
      }
    }
  }

  return {
    ok: false,
    errorCode: minted.error,
    error: redactGitHubTokens(minted.message),
  }
}

export interface PrepareEphemeralTenantCloneInput {
  client: Pick<DashboardHttpClient, 'mintGitHubInstallationToken' | 'workspaceId'>
  repoUrl: string
  ticketId: string
  workspaceId?: string
  baseDir?: string
  permissions?: GitHubTokenPermissions
  /** Optional clone source override for local git integration tests (never embeds credentials). */
  cloneUrlOverride?: string
  /** Optional git clone timeout in ms (defaults to 90_000). */
  cloneTimeoutMs?: number
  processEnv?: NodeJS.ProcessEnv
  ghAuthTokenFn?: () => Promise<string | null>
  onTrackActivePath?: (resolvedPath: string) => void
  onUntrackActivePath?: (resolvedPath: string) => void
}

export type PrepareEphemeralTenantCloneResult =
  | {
      ok: true
      handle: EphemeralTenantCloneHandle
      expiresAt: string
      permissions: Record<string, string>
    }
  | {
      ok: false
      errorCode: string
      error: string
    }

/**
 * Mints a 1-hour scoped GitHub App installation token from Console (`POST /v1/control/github/token`)
 * and clones the tenant repository into an ephemeral directory using in-memory `GIT_ASKPASS`.
 * Never writes any token to `.git/config` or disk.
 */
export async function prepareEphemeralTenantClone(
  input: PrepareEphemeralTenantCloneInput,
): Promise<PrepareEphemeralTenantCloneResult> {
  const normalized = normalizeGitHubRepoSlug(input.repoUrl)
  if (!normalized) {
    return {
      ok: false,
      errorCode: 'invalid_repo',
      error: `Invalid GitHub repository reference: ${redactGitHubTokens(input.repoUrl)}`,
    }
  }

  const resolvedAuth = await resolveGitHubDeliveryToken({
    client: input.client,
    repo: normalized.fullName,
    workspaceId: input.workspaceId ?? input.client.workspaceId,
    ticketId: input.ticketId,
    permissions: input.permissions ?? DEFAULT_GITHUB_PATROL_PERMISSIONS,
    env: input.processEnv,
    ghAuthTokenFn: input.ghAuthTokenFn,
  })
  if (!resolvedAuth.ok) {
    return {
      ok: false,
      errorCode: resolvedAuth.errorCode,
      error: redactGitHubTokens(resolvedAuth.error),
    }
  }

function resolveDefaultEphemeralBaseDir(): string {
  try {
    accessSync('/var/tmp', constants.W_OK | constants.X_OK)
    return '/var/tmp'
  } catch {
    return tmpdir()
  }
}

  const baseDir = input.baseDir?.trim() || resolveDefaultEphemeralBaseDir()
  mkdirSync(baseDir, { recursive: true })
  const safeTicketId = input.ticketId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'ticket'
  const shortTs = `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
  const cloneDir = join(baseDir, `ephemeral-tk-${safeTicketId}-${shortTs}`)
  const resolvedCloneDir = resolve(cloneDir)
  const fixBranch = buildTenantFixBranchName(input.ticketId)
  const cloneSourceUrl = input.cloneUrlOverride?.trim() || normalized.httpsUrl

  input.onTrackActivePath?.(resolvedCloneDir)

  try {
    const cloneRes = await runGitWithAskPass(
      ['clone', '--single-branch', cloneSourceUrl, cloneDir],
      {
        token: resolvedAuth.token,
        timeoutMs: input.cloneTimeoutMs ?? 90_000,
      },
    )
    if (!cloneRes.ok) {
      throw new Error(
        `git clone failed for ${normalized.fullName}: ${cloneRes.stderr || cloneRes.stdout || 'unknown error'}`,
      )
    }

    // Security invariant: confirm .git/config does not contain the GitHub token
    const gitConfigPath = join(cloneDir, '.git', 'config')
    if (existsSync(gitConfigPath)) {
      const cfgContent = readFileSync(gitConfigPath, 'utf8')
      if (cfgContent.includes(resolvedAuth.token)) {
        throw new Error('SECURITY_VIOLATION: GitHub token persisted to .git/config')
      }
    }

    const branchRes = await runGitWithAskPass(
      ['-C', cloneDir, 'symbolic-ref', '--short', 'HEAD'],
      { token: resolvedAuth.token, timeoutMs: 15_000 },
    )
    const defaultBranch =
      branchRes.ok && branchRes.stdout && branchRes.stdout !== 'HEAD' ? branchRes.stdout : 'main'

    const shaRes = await runGitWithAskPass(
      ['-C', cloneDir, 'rev-parse', '--short', 'HEAD'],
      { token: resolvedAuth.token, timeoutMs: 15_000 },
    )
    const baseCommit = shaRes.ok && shaRes.stdout ? shaRes.stdout : 'unknown'

    const checkoutRes = await runGitWithAskPass(
      ['-C', cloneDir, 'checkout', '-B', fixBranch],
      { token: resolvedAuth.token, timeoutMs: 15_000 },
    )
    if (!checkoutRes.ok) {
      throw new Error(
        `Failed to create fix branch ${fixBranch}: ${checkoutRes.stderr || checkoutRes.stdout}`,
      )
    }

    return {
      ok: true,
      handle: {
        mainRepoPath: cloneDir,
        worktreePath: cloneDir,
        effectiveWorkdir: cloneDir,
        worktreeBranch: fixBranch,
        baseRef: `origin/${defaultBranch}`,
        defaultBranch,
        baseCommit,
        createdSymlinks: [],
        ephemeralClone: true,
        githubRepo: normalized.fullName,
        installationId: resolvedAuth.installationId,
        deliveryMode: 'pull_request',
        ephemeralRemoteUrl: cloneSourceUrl,
      },
      expiresAt: resolvedAuth.expiresAt,
      permissions: resolvedAuth.permissions,
    }
  } catch (err) {
    input.onUntrackActivePath?.(resolvedCloneDir)
    try {
      if (existsSync(cloneDir)) {
        rmSync(cloneDir, { recursive: true, force: true })
      }
    } catch {
      // ignore cleanup errors
    }
    return {
      ok: false,
      errorCode: 'ephemeral_clone_failed',
      error: redactGitHubTokens(err instanceof Error ? err.message : String(err), [
        resolvedAuth.token,
      ]),
    }
  }
}

export interface FormatPullRequestBodyInput {
  ticketId: string
  projectId: string
  env: TargetEnv
  autonomy: AutonomyLevel
  verdict: Verdict
  resolution?: string
  allGatesGreen: boolean
  sandboxPreviewUrl?: string | null
  summary?: string
  evidenceRefs?: readonly string[]
  headCommit?: string
  secretsToRedact?: readonly string[]
}

export function formatPullRequestBody(input: FormatPullRequestBodyInput): string {
  const resolutionEligible = input.resolution === undefined || input.resolution === 'fixed'
  const verdictAndGatesGreen =
    input.allGatesGreen && input.verdict === 'passed' && resolutionEligible
  const lines: string[] = [
    `Automated fix delivered by AISaaS Kit Patrol for ticket \`${input.ticketId}\`.`,
    '',
    '## Delivery Summary',
    `- **Ticket**: \`${input.ticketId}\``,
    `- **Project**: \`${input.projectId}\` (\`${input.env}\`)`,
    `- **Autonomy Level**: \`${input.autonomy}\``,
    `- **Verification Verdict**: \`${input.verdict}\` (${verdictAndGatesGreen ? 'all gates green' : 'gate review required'})`,
  ]
  if (input.headCommit) {
    lines.push(`- **Head Commit**: \`${input.headCommit}\``)
  }
  if (input.sandboxPreviewUrl?.trim()) {
    lines.push(`- **Sandbox Preview**: ${input.sandboxPreviewUrl.trim()}`)
  }

  if (input.summary?.trim()) {
    lines.push('', '## Changes', input.summary.trim())
  }

  const evidence = (input.evidenceRefs ?? [])
    .map((e) => e.trim())
    .filter(Boolean)
    .slice(0, 20)
  if (evidence.length > 0) {
    lines.push('', '## Walkthrough & Verification Evidence')
    for (const ref of evidence) {
      lines.push(`- \`${ref}\``)
    }
  }

  lines.push(
    '',
    '---',
    input.autonomy === 'A3'
      ? verdictAndGatesGreen
        ? '_Auto-merge policy: eligible (A3 with passed verdict and all gates green)._'
        : '_Auto-merge policy: skipped because verdict or verification gates did not pass._'
      : `_Auto-merge policy: disabled under ${input.autonomy}; human review required before merge._`,
  )

  return redactGitHubTokens(lines.join('\n'), input.secretsToRedact)
}

export interface DeliverTenantPullRequestInput {
  handle: Pick<
    EphemeralTenantCloneHandle,
    'worktreePath' | 'worktreeBranch' | 'defaultBranch' | 'baseCommit' | 'githubRepo'
  > & { ephemeralRemoteUrl?: string }
  client: Pick<DashboardHttpClient, 'mintGitHubInstallationToken' | 'workspaceId'>
  ticketId: string
  ticketTitle: string
  projectId: string
  env: TargetEnv
  autonomy: AutonomyLevel
  verdict: Verdict
  resolution?: string
  allGatesGreen: boolean
  sandboxPreviewUrl?: string | null
  summary?: string
  evidenceRefs?: readonly string[]
  workspaceId?: string
  onRebasedVerify?: (newHeadCommit: string) => Promise<{
    ok: boolean
    exit_code: number
    command: string
    stdout: string
    stderr: string
  }>
  githubApiBaseUrl?: string
  fetchFn?: typeof fetch
  permissions?: GitHubTokenPermissions
  processEnv?: NodeJS.ProcessEnv
  ghAuthTokenFn?: () => Promise<string | null>
  modifiedPaths?: readonly string[]
  autoReleaseAllowlist?: { enabled?: boolean; paths?: readonly string[] } | readonly string[]
  signal?: AbortSignal
}

export interface DeliverTenantPullRequestResult {
  ok: boolean
  pushed: boolean
  branch: string
  headCommit: string
  gitRef: string
  rebasedOntoNewOrigin: boolean
  prNumber?: number
  prUrl?: string
  prCreated?: boolean
  prUpdated?: boolean
  autoMerged: boolean
  autoMergeReason?: string
  error?: string
}

/**
 * Re-mints a fresh short-lived GitHub App token, rebases onto `origin/<defaultBranch>`,
 * pushes `aisaas/tk-<ticket_id>` via in-memory `GIT_ASKPASS`, opens (or updates) a GitHub PR
 * with Sandbox preview URL & walkthrough evidence, and auto-merges ONLY on A3 (NEVER A4/A2/A1)
 * with passed verdict, fixed resolution, and all gates green.
 */
export async function deliverTenantBranchAsPullRequest(
  input: DeliverTenantPullRequestInput,
): Promise<DeliverTenantPullRequestResult> {
  const normalized = normalizeGitHubRepoSlug(input.handle.githubRepo)
  const branchName = input.handle.worktreeBranch || buildTenantFixBranchName(input.ticketId)
  if (!normalized) {
    return {
      ok: false,
      pushed: false,
      branch: branchName,
      headCommit: input.handle.baseCommit,
      gitRef: `${branchName}@${input.handle.baseCommit}`,
      rebasedOntoNewOrigin: false,
      autoMerged: false,
      error: `INVALID_GITHUB_REPO: ${redactGitHubTokens(input.handle.githubRepo)}`,
    }
  }

  // Security gate: verify LLM agent did not tamper with .git/config remote URL or directives
  // BEFORE minting a token or invoking GIT_ASKPASS.
  const expectedRemoteUrl = input.handle.ephemeralRemoteUrl?.trim() || normalized.httpsUrl
  const cfgCheck = assertSafeEphemeralGitConfig(input.handle.worktreePath, expectedRemoteUrl)
  if (!cfgCheck.ok) {
    return {
      ok: false,
      pushed: false,
      branch: branchName,
      headCommit: input.handle.baseCommit,
      gitRef: `${branchName}@${input.handle.baseCommit}`,
      rebasedOntoNewOrigin: false,
      autoMerged: false,
      error: cfgCheck.reason,
    }
  }

  const resolvedAuth = await resolveGitHubDeliveryToken({
    client: input.client,
    repo: normalized.fullName,
    workspaceId: input.workspaceId ?? input.client.workspaceId,
    ticketId: input.ticketId,
    permissions: input.permissions ?? DEFAULT_GITHUB_PATROL_PERMISSIONS,
    env: input.processEnv,
    ghAuthTokenFn: input.ghAuthTokenFn,
  })
  if (!resolvedAuth.ok) {
    return {
      ok: false,
      pushed: false,
      branch: branchName,
      headCommit: input.handle.baseCommit,
      gitRef: `${branchName}@${input.handle.baseCommit}`,
      rebasedOntoNewOrigin: false,
      autoMerged: false,
      error: `GITHUB_TOKEN_MINT_FAILED (${resolvedAuth.errorCode}): ${redactGitHubTokens(resolvedAuth.error)}`,
    }
  }

  const token = resolvedAuth.token
  const readHeadShort = async (): Promise<string> => {
    const r = await runGitWithAskPass(['-C', input.handle.worktreePath, 'rev-parse', '--short', 'HEAD'], {
      token,
      timeoutMs: 15_000,
    })
    return r.ok && r.stdout ? r.stdout : input.handle.baseCommit
  }

  // 1. Fetch & rebase onto latest origin/<defaultBranch>
  await runGitWithAskPass(
    ['-C', input.handle.worktreePath, 'fetch', 'origin', input.handle.defaultBranch],
    { token, timeoutMs: 45_000 },
  )
  const remoteRef = `origin/${input.handle.defaultBranch}`
  const remoteShaRes = await runGitWithAskPass(
    ['-C', input.handle.worktreePath, 'rev-parse', '--short', remoteRef],
    { token, timeoutMs: 15_000 },
  )

  let rebasedOntoNewOrigin = false
  let gatesGreen = input.allGatesGreen
  if (remoteShaRes.ok && remoteShaRes.stdout) {
    rebasedOntoNewOrigin = remoteShaRes.stdout !== input.handle.baseCommit
    if (rebasedOntoNewOrigin) {
      const rebaseRes = await runGitWithAskPass(
        [
          '-c',
          'user.name=Patrol Delivery',
          '-c',
          'user.email=patrol-delivery@aisaaskit.app',
          '-C',
          input.handle.worktreePath,
          'rebase',
          remoteRef,
        ],
        { token, timeoutMs: 45_000 },
      )
      if (!rebaseRes.ok) {
        await runGitWithAskPass(['-C', input.handle.worktreePath, 'rebase', '--abort'], {
          token,
          timeoutMs: 15_000,
        })
        const headCommit = await readHeadShort()
        return {
          ok: false,
          pushed: false,
          branch: branchName,
          headCommit,
          gitRef: `${branchName}@${headCommit}`,
          rebasedOntoNewOrigin: true,
          autoMerged: false,
          error: `PR_DELIVERY_REBASE_CONFLICT: ${redactGitHubTokens(rebaseRes.stderr || rebaseRes.stdout, [token])}`,
        }
      }

      if (input.onRebasedVerify) {
        const rebasedHead = await readHeadShort()
        const reverify = await input.onRebasedVerify(rebasedHead)
        if (!reverify.ok) {
          gatesGreen = false
          return {
            ok: false,
            pushed: false,
            branch: branchName,
            headCommit: rebasedHead,
            gitRef: `${branchName}@${rebasedHead}`,
            rebasedOntoNewOrigin: true,
            autoMerged: false,
            error: `PR_DELIVERY_POST_REBASE_VERIFY_FAILED (${reverify.command} exit=${reverify.exit_code}): ${redactGitHubTokens(reverify.stderr || reverify.stdout, [token])}`,
          }
        }
      }
    }
  }

  // 2. Push fix branch ONLY (never push directly to defaultBranch)
  if (input.signal?.aborted) {
    const reason = input.signal.reason
    throw reason instanceof Error
      ? reason
      : new Error(String(reason ?? 'Aborted before git push: global lock lease lost'))
  }
  const pushRes = await runGitWithAskPass(
    ['-C', input.handle.worktreePath, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branchName}`],
    { token, timeoutMs: 60_000 },
  )
  const headCommit = await readHeadShort()
  if (!pushRes.ok) {
    return {
      ok: false,
      pushed: false,
      branch: branchName,
      headCommit,
      gitRef: `${branchName}@${headCommit}`,
      rebasedOntoNewOrigin,
      autoMerged: false,
      error: `PR_DELIVERY_PUSH_FAILED: ${redactGitHubTokens(pushRes.stderr || pushRes.stdout, [token])}`,
    }
  }

  // 3. Create or update GitHub Pull Request
  const apiBase = (input.githubApiBaseUrl?.trim() || DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, '')
  const fetchImpl = input.fetchFn ?? fetch
  const ghHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': DAEMON_USER_AGENT,
  }

  const prTitle = `[${input.ticketId}] ${input.ticketTitle.trim() || 'Automated fix'}`.slice(0, 120)
  const prBody = formatPullRequestBody({
    ticketId: input.ticketId,
    projectId: input.projectId,
    env: input.env,
    autonomy: input.autonomy,
    verdict: input.verdict,
    resolution: input.resolution,
    allGatesGreen: gatesGreen,
    sandboxPreviewUrl: input.sandboxPreviewUrl,
    summary: input.summary,
    evidenceRefs: input.evidenceRefs,
    headCommit,
    secretsToRedact: [token],
  })

  const pullsUrl = `${apiBase}/repos/${encodeURIComponent(normalized.owner)}/${encodeURIComponent(normalized.name)}/pulls`
  let prNumber: number | undefined
  let prUrl: string | undefined
  let prCreated = false
  let prUpdated = false

  try {
    const createRes = await fetchImpl(pullsUrl, {
      method: 'POST',
      headers: ghHeaders,
      body: JSON.stringify({
        title: prTitle,
        head: branchName,
        base: input.handle.defaultBranch,
        body: prBody,
      }),
      signal: AbortSignal.timeout(30_000),
    })

    if (createRes.ok) {
      const created = (await createRes.json()) as { number?: number; html_url?: string }
      prNumber = typeof created.number === 'number' ? created.number : undefined
      prUrl = typeof created.html_url === 'string' ? created.html_url : undefined
      prCreated = true
    } else if (createRes.status === 422) {
      // Idempotent retry: check if an open PR already exists for head branch
      const existingUrl = `${pullsUrl}?state=open&head=${encodeURIComponent(`${normalized.owner}:${branchName}`)}`
      const listRes = await fetchImpl(existingUrl, {
        method: 'GET',
        headers: ghHeaders,
        signal: AbortSignal.timeout(20_000),
      })
      const existingList = listRes.ok
        ? ((await listRes.json()) as Array<{ number?: number; html_url?: string }>)
        : []
      const existing = Array.isArray(existingList) ? existingList[0] : undefined
      if (existing && typeof existing.number === 'number') {
        prNumber = existing.number
        prUrl = typeof existing.html_url === 'string' ? existing.html_url : undefined
        const patchRes = await fetchImpl(`${pullsUrl}/${existing.number}`, {
          method: 'PATCH',
          headers: ghHeaders,
          body: JSON.stringify({ title: prTitle, body: prBody }),
          signal: AbortSignal.timeout(20_000),
        })
        if (patchRes.ok) {
          prUpdated = true
        }
      } else {
        const errText = await createRes.text().catch(() => '')
        return {
          ok: false,
          pushed: true,
          branch: branchName,
          headCommit,
          gitRef: `${branchName}@${headCommit}`,
          rebasedOntoNewOrigin,
          autoMerged: false,
          error: `PR_CREATE_FAILED (422): ${redactGitHubTokens(errText.slice(0, 400), [token])}`,
        }
      }
    } else {
      const errText = await createRes.text().catch(() => '')
      return {
        ok: false,
        pushed: true,
        branch: branchName,
        headCommit,
        gitRef: `${branchName}@${headCommit}`,
        rebasedOntoNewOrigin,
        autoMerged: false,
        error: `PR_CREATE_FAILED (${createRes.status}): ${redactGitHubTokens(errText.slice(0, 400), [token])}`,
      }
    }
  } catch (err) {
    return {
      ok: false,
      pushed: true,
      branch: branchName,
      headCommit,
      gitRef: `${branchName}@${headCommit}`,
      rebasedOntoNewOrigin,
      autoMerged: false,
      error: `PR_CREATE_ERROR: ${redactGitHubTokens(err instanceof Error ? err.message : String(err), [token])}`,
    }
  }

  // 4. Auto-merge strictly gated to A3 (NEVER A4/A2/A1) with passed verdict, fixed resolution,
  // all gates green, zero read-only protection zone / migration violations, and allowlist match.
  let autoMerged = false
  let autoMergeReason: string | undefined
  const verdictPassed = input.verdict === 'passed'
  const resolutionFixed = input.resolution === undefined || input.resolution === 'fixed'
  const baseEligibleForAutoMerge =
    input.autonomy === 'A3' &&
    gatesGreen &&
    verdictPassed &&
    resolutionFixed &&
    typeof prNumber === 'number'

  let a3PathGateBlockReason: string | undefined
  if (baseEligibleForAutoMerge) {
    let pathsToCheck: string[] = []
    if (input.modifiedPaths !== undefined) {
      pathsToCheck = [...input.modifiedPaths].map((p) => p.trim()).filter(Boolean)
    } else if (input.handle.baseCommit && input.handle.baseCommit !== 'unknown') {
      const diffNamesRes = await runGitWithAskPass(
        ['-C', input.handle.worktreePath, 'diff', '--name-only', `${input.handle.baseCommit}..HEAD`],
        { token, timeoutMs: 15_000 },
      )
      if (diffNamesRes.ok && diffNamesRes.stdout) {
        pathsToCheck = diffNamesRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      }
    }

    const zoneCheck = checkReadOnlyProtectionZone(pathsToCheck)
    if (!zoneCheck.allowed) {
      a3PathGateBlockReason = `a3_blocked_readonly_protection_zone:${zoneCheck.violations.join(',')}`
    } else {
      const migrationPaths = pathsToCheck.filter((p) => SCHEMA_MIGRATION_PATH_RE.test(p))
      if (migrationPaths.length > 0) {
        a3PathGateBlockReason = `a3_blocked_schema_migration:${migrationPaths.join(',')}`
      } else if (input.autoReleaseAllowlist !== undefined) {
        const allowlistEnabled = Array.isArray(input.autoReleaseAllowlist)
          ? true
          : (input.autoReleaseAllowlist as { enabled?: boolean }).enabled !== false
        const allowlistGlobs = Array.isArray(input.autoReleaseAllowlist)
          ? [...input.autoReleaseAllowlist]
          : [...((input.autoReleaseAllowlist as { paths?: readonly string[] }).paths ?? [])]
        if (!allowlistEnabled) {
          a3PathGateBlockReason = 'a3_auto_release_allowlist_disabled'
        } else if (pathsToCheck.length === 0 || !matchesAllowlist(pathsToCheck, allowlistGlobs)) {
          a3PathGateBlockReason = 'a3_outside_auto_release_allowlist'
        }
      } else if (input.env === 'production') {
        a3PathGateBlockReason = 'a3_missing_auto_release_allowlist_for_production'
      }
    }
  }

  const eligibleForAutoMerge = baseEligibleForAutoMerge && !a3PathGateBlockReason

  if (eligibleForAutoMerge) {
    if (input.signal?.aborted) {
      const reason = input.signal.reason
      throw reason instanceof Error
        ? reason
        : new Error(String(reason ?? 'Aborted before PR auto-merge: global lock lease lost'))
    }
    try {
      const mergeRes = await fetchImpl(`${pullsUrl}/${prNumber}/merge`, {
        method: 'PUT',
        headers: ghHeaders,
        body: JSON.stringify({
          merge_method: 'squash',
          commit_title: prTitle,
        }),
        signal: AbortSignal.timeout(30_000),
      })
      if (mergeRes.ok) {
        const mergeBody = (await mergeRes.json().catch(() => ({}))) as { merged?: boolean }
        autoMerged = mergeBody.merged !== false
        autoMergeReason = autoMerged ? 'auto_merged_a3_gates_green' : 'merge_not_confirmed'
      } else {
        const mergeErr = await mergeRes.text().catch(() => '')
        autoMerged = false
        autoMergeReason = `auto_merge_deferred (${mergeRes.status}): ${redactGitHubTokens(mergeErr.slice(0, 200), [token])}`
      }
    } catch (err) {
      autoMerged = false
      autoMergeReason = `auto_merge_deferred: ${redactGitHubTokens(err instanceof Error ? err.message : String(err), [token])}`
    }
  } else {
    autoMergeReason =
      a3PathGateBlockReason ??
      (input.autonomy !== 'A3'
        ? `autonomy_${input.autonomy}_requires_human_merge`
        : !gatesGreen
          ? 'gates_not_all_green'
          : !verdictPassed
            ? `verdict_${input.verdict}_requires_human_merge`
            : !resolutionFixed
              ? `resolution_${input.resolution}_requires_human_merge`
              : 'pr_number_unavailable')
  }

  return {
    ok: true,
    pushed: true,
    branch: branchName,
    headCommit,
    gitRef: autoMerged
      ? `${input.handle.defaultBranch}@${headCommit}`
      : `${branchName}@${headCommit}`,
    rebasedOntoNewOrigin,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl ? { prUrl } : {}),
    prCreated,
    prUpdated,
    autoMerged,
    ...(autoMergeReason ? { autoMergeReason } : {}),
  }
}
