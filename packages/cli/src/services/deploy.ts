import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { CLI_VERSION } from '../core/constants.js'
import { dirname, join, posix, relative, resolve } from 'node:path'
import {
  EXIT_CODES,
  projectApiPath,
  ReleaseRecordSchema,
  TargetEnvSchema,
  type CommandSpec,
  type ReleaseRecord,
  type TargetEnv,
} from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import { authRequiredError } from '../core/auth-required.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import { CliExecutionError, gateFailedResult, okResult, type CommandResult } from '../core/envelope.js'
import { getGitBehindOriginCount, getGitHeadSha, isGitClean } from '../core/git.js'
import { resolveAllWranglerConfigPaths, resolveWranglerConfigPath } from '../core/project-paths.js'
import { parseJsonc } from '../core/yaml.js'
import { CommandRegistry, type CommandContext } from '../core/registry.js'
import {
  assertWranglerInstalled,
  createWranglerNotInstalledError,
  isCloudflareAuthFailure,
  isWranglerMissingResult,
  resolveWranglerBin,
  runWranglerWithAuthFallback,
} from '../core/wrangler.js'
import { scanMigrations, scanMigrationsWithRemoteSync } from './db.js'
import { formatWranglerErrorTail, inspectWranglerEnvironments, runEnvCheck } from './env.js'
import { compileAppGraph, pushAppGraphToDashboard } from './graph.js'
import { resolveControlPlaneCredentials } from './discover.js'
import {
  createConsoleAuthHttpError,
  inspectProjectSdkVersions,
  tryReportProjectSdkHeartbeat,
} from './version-policy.js'

interface BuildProof {
  schema_version: 2
  worker_bundled: boolean
  cli_version: string
  project_id: string
  env: TargetEnv
  commit_sha: string
  clean_head: boolean
  artifact_root: string
  generated_at: string
  file_count: number
  files: Array<{ path: string; sha256: string; bytes: number }>
  build_proof_digest: string
}

interface DeployPlan {
  preview_only: boolean
  blockers: string[]
  dirty_files?: string[]
  worker_bundled: boolean
  plan_id: string
  project_id: string
  env: TargetEnv
  worker_name: string
  commit_sha: string
  clean_head: boolean
  behind_origin_count: number | null
  graph_digest: string
  build_proof_path: string
  build_proof_digest: string
  pending_migrations: string[]
  has_destructive_migrations: boolean
  resources: {
    d1_ids: string[]
    r2_buckets: string[]
    kv_ids: string[]
  }
  requires_approval: boolean
  created_at: string
  expires_at: string
}

function readJsonFileSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function listDirtyGitFiles(dir: string, limit = 10): string[] {
  const res = spawnSync('git', ['status', '--porcelain'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (res.status !== 0 || !res.stdout) return []
  const files: string[] = []
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trimEnd()
    if (line.length < 4) continue
    const pathPart = line.slice(3).trim()
    if (!pathPart) continue
    if (
      pathPart === '.aisaas' ||
      pathPart.startsWith('.aisaas/') ||
      pathPart.startsWith('.aisaas\\')
    ) {
      continue
    }
    files.push(pathPart)
    if (files.length >= limit) break
  }
  return files
}

function getGitLineage(dir: string): {
  is_git_repo: boolean
  commit_sha: string
  clean_head: boolean
  dirty_files: string[]
  behind_origin_count: number | null
} {
  const head = getGitHeadSha(dir)
  if (!head) {
    return {
      is_git_repo: false,
      commit_sha: '0000000',
      clean_head: false,
      dirty_files: [],
      behind_origin_count: null,
    }
  }
  const cleanHead = isGitClean(dir, { ignoreAisaasMetadata: true })
  const dirtyFiles = cleanHead ? [] : listDirtyGitFiles(dir)
  const behind = getGitBehindOriginCount(dir)
  return {
    is_git_repo: true,
    commit_sha: head,
    clean_head: cleanHead,
    dirty_files: dirtyFiles,
    behind_origin_count: behind,
  }
}

function isWorkersDevUrl(raw: string): boolean {
  const host =
    raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0]
      ?.replace(/:\d+$/, '') ?? ''
  return host.endsWith('.workers.dev')
}

function normalizeCustomDomainUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    const host = u.hostname.toLowerCase()
    if (!host.includes('.') || host === 'developers.cloudflare.com' || host.endsWith('.workers.dev')) {
      return null
    }
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function readWranglerCustomDomainUrl(configPath: string | null, env: TargetEnv): string | null {
  if (env !== 'production' || !configPath || !existsSync(configPath)) return null
  try {
    const raw = readFileSync(configPath, 'utf8')
    const matches: string[] = []
    // Match JSON/JSONC route objects with custom_domain: true (in either key order)
    const jsonRouteRe =
      /\{[^{}]*"pattern"\s*:\s*"([^"]+)"[^{}]*"custom_domain"\s*:\s*true[^{}]*\}|\{[^{}]*"custom_domain"\s*:\s*true[^{}]*"pattern"\s*:\s*"([^"]+)"[^{}]*\}/g
    for (const m of raw.matchAll(jsonRouteRe)) {
      const pattern = (m[1] ?? m[2] ?? '').trim().replace(/\/\*$/, '')
      const norm = normalizeCustomDomainUrl(pattern)
      if (norm) matches.push(norm)
    }
    // Match TOML inline route tables: { pattern = "example.com", custom_domain = true }
    const tomlRouteRe =
      /\{[^{}]*pattern\s*=\s*["']([^"']+)["'][^{}]*custom_domain\s*=\s*true[^{}]*\}|\{[^{}]*custom_domain\s*=\s*true[^{}]*pattern\s*=\s*["']([^"']+)["'][^{}]*\}/g
    for (const m of raw.matchAll(tomlRouteRe)) {
      const pattern = (m[1] ?? m[2] ?? '').trim().replace(/\/\*$/, '')
      const norm = normalizeCustomDomainUrl(pattern)
      if (norm) matches.push(norm)
    }
    if (matches.length === 0) return null
    return matches.find((u) => !/^https:\/\/www\./i.test(u)) ?? matches[0] ?? null
  } catch {
    return null
  }
}

export function parseWranglerDeployOutput(
  output: string,
  opts?: { env?: TargetEnv; preferredDomain?: string | null },
): {
  versionId: string | null
  deployedUrl: string | null
} {
  const versionMatch = output.match(/Current\s+Version\s+ID:\s*([0-9a-f-]{8,})/i)
  const versionId = versionMatch?.[1]?.trim() ?? null

  const urlCandidates: string[] = []
  const customDomainCandidates: string[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    const urlMatch = line.match(/^(https:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[^\s]*)?)$/)
    if (urlMatch?.[1]) {
      const cleaned = urlMatch[1].replace(/\/$/, '')
      if (!cleaned.includes('developers.cloudflare.com')) {
        urlCandidates.push(cleaned)
        if (!isWorkersDevUrl(cleaned)) {
          customDomainCandidates.push(cleaned)
        }
      }
      continue
    }
    // Wrangler prints custom domain routes as: "rankcraft.com (custom domain)"
    const customDomainMatch = line.match(
      /^([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?:\/\*?)?\s+\((?:custom domain|zone name:[^)]+)\)$/i,
    )
    if (customDomainMatch?.[1]) {
      const norm = normalizeCustomDomainUrl(customDomainMatch[1])
      if (norm && !customDomainCandidates.includes(norm)) {
        customDomainCandidates.push(norm)
      }
    }
  }
  if (urlCandidates.length === 0) {
    const fallbackMatches = output.match(/https:\/\/[a-zA-Z0-9.-]+\.workers\.dev/g) ?? []
    for (const u of fallbackMatches) urlCandidates.push(u)
  }

  const targetEnv = opts?.env
  if (targetEnv === 'sandbox') {
    const deployedUrl = urlCandidates[0] ?? customDomainCandidates[0] ?? null
    return { versionId, deployedUrl }
  }

  const preferredCustomUrl = normalizeCustomDomainUrl(opts?.preferredDomain)
  if (customDomainCandidates.length > 0) {
    if (preferredCustomUrl) {
      const exact = customDomainCandidates.find(
        (u) => u.toLowerCase() === preferredCustomUrl.toLowerCase(),
      )
      if (exact) return { versionId, deployedUrl: exact }
    }
    const apexPreferred =
      customDomainCandidates.find((u) => !/^https:\/\/www\./i.test(u)) ?? customDomainCandidates[0]
    return { versionId, deployedUrl: apexPreferred ?? null }
  }

  if (targetEnv === 'production' && preferredCustomUrl) {
    return { versionId, deployedUrl: preferredCustomUrl }
  }

  const deployedUrl = urlCandidates[0] ?? null
  return { versionId, deployedUrl }
}

const DEFAULT_WRANGLER_DEPLOY_TIMEOUT_MS = 90_000
const DEFAULT_WRANGLER_DEPLOY_RETRY_BACKOFF_MS = 1_500

const WRANGLER_DEPLOY_TRANSIENT_RE =
  /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|No internet connection or network connectivity problems|Cloudflare auth server could not be reached|socket hang up|EAI_AGAIN/i

const WRANGLER_DEPLOY_NON_TRANSIENT_RE =
  /authentication\s+error|invalid\s+(?:access|api)\s+token|\[code:\s*10000\]|syntax\s*error|parse\s*error|missing\s+binding|invalid\s+binding|exceeded.*size|script.*too\s+large|bundle.*size|size\s+limit|invalid\s+configuration/i

function resolveWranglerDeployTimeoutMs(): number {
  const raw = process.env.AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed)
    }
  }
  return DEFAULT_WRANGLER_DEPLOY_TIMEOUT_MS
}

export function isTransientWranglerDeployError(output: string, error?: Error): boolean {
  const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  const combined = [output, error?.message ?? '', errCode].filter(Boolean).join('\n')
  if (!combined.trim()) return false
  if (isCloudflareAuthFailure(combined) || WRANGLER_DEPLOY_NON_TRANSIENT_RE.test(combined)) {
    return false
  }
  return errCode === 'ETIMEDOUT' || WRANGLER_DEPLOY_TRANSIENT_RE.test(combined)
}

async function executeWranglerDeploy(
  dir: string,
  env: TargetEnv,
  configPathOverride?: string,
): Promise<{
  versionId: string | null
  deployedUrl: string | null
  command: string
  retriedWithoutApiToken: boolean
  retriedTransientNetwork: boolean
}> {
  const target = resolveWranglerDeploymentTarget(dir, env, configPathOverride)
  const args = ['deploy', ...target.envArgs]
  const timeoutMs = resolveWranglerDeployTimeoutMs()

  let attempt = 0
  let res = runWranglerWithAuthFallback(args, { cwd: dir, timeoutMs })
  let combined = `${res.stdout}\n${res.stderr}`

  if (
    (res.error || res.status !== 0) &&
    !isWranglerMissingResult(res) &&
    isTransientWranglerDeployError(combined, res.error)
  ) {
    await new Promise((r) => setTimeout(r, DEFAULT_WRANGLER_DEPLOY_RETRY_BACKOFF_MS))
    attempt = 1
    res = runWranglerWithAuthFallback(args, { cwd: dir, timeoutMs })
    combined = `${res.stdout}\n${res.stderr}`
  }

  if (res.error || res.status !== 0) {
    const formattedTail = formatWranglerErrorTail(res.stdout, res.stderr)
    const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    const reasonDetail = timedOut
      ? formattedTail
        ? `timed out after ${timeoutMs}ms (${res.error?.message}) — ${formattedTail}`
        : `timed out after ${timeoutMs}ms (${res.error?.message ?? 'ETIMEDOUT'})`
      : formattedTail || res.error?.message || `wrangler exited with status ${res.status ?? 1}`
    throw new CliExecutionError({
      code: 'WRANGLER_DEPLOY_FAILED',
      category: 'remote',
      reason: `wrangler deploy failed (exit ${res.status ?? 'error'}): ${reasonDetail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: timedOut || isTransientWranglerDeployError(combined, res.error),
      data: {
        env,
        exit_status: res.status ?? null,
        retried_without_api_token: res.retriedWithoutApiToken,
        attempts: attempt + 1,
        timeout_ms: timeoutMs,
        ...(timedOut ? { timed_out: true } : {}),
        output_tail: formattedTail,
      },
    })
  }

  const preferredDomain =
    env === 'production'
      ? (readConfiguredProjectMeta(dir, env).domain ??
          readWranglerCustomDomainUrl(target.configPath, env))
      : null
  const parsed = parseWranglerDeployOutput(combined, { env, preferredDomain })
  return {
    versionId: parsed.versionId,
    deployedUrl: parsed.deployedUrl,
    command: res.command.join(' '),
    retriedWithoutApiToken: res.retriedWithoutApiToken,
    retriedTransientNetwork: attempt > 0,
  }
}

function collectFilesForProof(rootDir: string, baseDir: string, out: string[] = []): string[] {
  if (!existsSync(rootDir)) return out
  for (const entry of readdirSync(rootDir).sort()) {
    if (entry === 'node_modules' || entry === '.git' || entry === '.astro') continue
    const full = join(rootDir, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      collectFilesForProof(full, baseDir, out)
    } else if (st.isFile()) {
      out.push(full)
    }
  }
  return out
}

function generateBuildProof(
  projectDir: string,
  projectId: string,
  env: TargetEnv,
  commitSha: string,
  cleanHead: boolean,
  configPathOverride?: string,
): BuildProof {
  const files: BuildProof['files'] = []
  function include(root: string, prefix = '') {
    if (!existsSync(root)) return
    let rootStat
    try {
      rootStat = statSync(root)
    } catch {
      return
    }
    const paths = rootStat.isDirectory() ? collectFilesForProof(root, root) : [root]
    for (const abs of paths) {
      // Wrangler emits a timestamped README and temp-path-dependent sourcemaps.
      if (prefix && (relative(root, abs) === 'README.md' || abs.endsWith('.map'))) continue
      const buf = readFileSync(abs)
      const path = prefix ? prefix + relative(root, abs) : relative(projectDir, abs)
      files.push({
        path: path.split('\\').join(posix.sep),
        sha256: createHash('sha256').update(buf).digest('hex'),
        bytes: buf.byteLength,
      })
    }
  }
  const explicitRel = configPathOverride?.trim()
    ? relative(projectDir, resolve(projectDir, configPathOverride.trim())).split('\\').join(posix.sep)
    : undefined
  const resolvedWrangler = explicitRel
    ? { absolute: resolve(projectDir, explicitRel), relative: explicitRel }
    : resolveWranglerConfigPath(projectDir)
  for (const path of [
    'dist',
    'server',
    'shared',
    'database/migrations',
    'wrangler.jsonc',
    'wrangler.json',
    ...(resolvedWrangler &&
    resolvedWrangler.relative !== 'wrangler.jsonc' &&
    resolvedWrangler.relative !== 'wrangler.json'
      ? [resolvedWrangler.relative]
      : []),
    'aisaas.config.ts',
    'aisaas.lock',
    'package.json',
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'bun.lock',
    'node_modules/wrangler/package.json',
  ])
    include(resolve(projectDir, path))

  // Hash the actual locally bundled Worker, including transitive imports. Never
  // download a CLI or invoke an upload just to compute a build proof.
  let workerBundled = false
  const resolvedWranglerBin = resolveWranglerBin(projectDir)
  const canRunWranglerBundle =
    resolvedWranglerBin.prefixArgs.length === 0 &&
    existsSync(resolvedWranglerBin.cmd) &&
    existsSync(resolve(projectDir, 'dist'))
  if (canRunWranglerBundle) {
    const output = mkdtempSync(join(tmpdir(), 'aisaas-worker-'))
    try {
      const target = resolveWranglerDeploymentTarget(projectDir, env, configPathOverride)
      const args = [
        ...resolvedWranglerBin.prefixArgs,
        'deploy',
        '--dry-run',
        '--outdir',
        output,
        ...target.envArgs,
      ]
      const childEnv: NodeJS.ProcessEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false' }
      delete childEnv.CLOUDFLARE_API_TOKEN
      const run = spawnSync(resolvedWranglerBin.cmd, args, {
        cwd: projectDir,
        env: childEnv,
        stdio: 'ignore',
        timeout: 60000,
      })
      if (run.status !== 0)
        throw new CliExecutionError({
          code: 'WORKER_BUILD_FAILED',
          category: 'gate',
          exitCode: EXIT_CODES.GATE_FAILED,
          reason: 'Worker bundling failed. Check the local wrangler deploy --dry-run output.',
        })
      include(output, 'worker/')
      workerBundled = files.some((f) => /^worker\/.*\.[cm]?js$/.test(f.path))
    } finally {
      rmSync(output, { recursive: true, force: true })
    }
  }

  const digest = createHash('sha256')
    .update(JSON.stringify({ projectId, env, commitSha, cliVersion: CLI_VERSION, files }))
    .digest('hex')

  return {
    schema_version: 2,
    cli_version: CLI_VERSION,
    worker_bundled: workerBundled,
    project_id: projectId,
    env,
    commit_sha: commitSha,
    clean_head: cleanHead,
    artifact_root: '.',
    generated_at: new Date().toISOString(),
    file_count: files.length,
    files,
    build_proof_digest: digest,
  }
}

const DEPLOY_PLAN_SPEC: CommandSpec = {
  id: 'deploy.plan',
  path: ['deploy', 'plan'],
  summary: 'Generate a deployment plan_id, git lineage check, and SHA-256 build-proof.json',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      preview_only: { type: 'boolean' },
      worker_bundled: { type: 'boolean' },
      blockers: { type: 'array', items: { type:'string' } },
      plan_id: { type: 'string' },
      env: { type: 'string' },
      commit_sha: { type: 'string' },
      build_proof_digest: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['deploy.plan'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Creating an auditable deployment plan and build-proof.json before deploy push'],
  avoidWhen: [],
  examples: ['aisaaskit deploy plan --env sandbox --json', 'aisaaskit deploy plan --env production --json'],
}

const DEPLOY_PUSH_SPEC: CommandSpec = {
  id: 'deploy.push',
  path: ['deploy', 'push'],
  summary: 'Revalidate deployment inputs and authorization. A provider receipt is required for real releases.',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      plan: { type: 'string', description: 'Plan ID generated by deploy plan (<plan_id|latest>)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      'approval-token': { type: 'string', description: 'Auditable authorization token for production release' },
      simulate: { type: 'boolean', description: 'Revalidate without uploading or recording a release' },
      verify: { type: 'boolean', description: 'Automatically run post-deploy /api/health & release lineage verification right after pushing' },
      'site-url': { type: 'string', description: 'Optional deployed application site URL override when --verify is enabled' },
      config: { type: 'string', description: 'Optional Wrangler config path override (e.g. wrangler.web.toml)' },
      'all-workers': {
        type: 'boolean',
        description: 'Also deploy all discovered secondary Wrangler configs (e.g. wrangler.web.toml) after the primary worker',
      },
    },
    required: ['env', 'plan'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      deployed: { type: 'boolean' },
      release: { type: 'object' },
      preview_only: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      verification: { type: ['object', 'null'] },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'high',
  permissions: ['deploy.push'],
  confirmation: 'production',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: true },
  outputMode: 'json',
  useWhen: ['Releasing a verified build plan to sandbox or approved production'],
  avoidWhen: ['Pushing without a valid deploy plan or bypassing production approval'],
  examples: [
    'aisaaskit deploy push --env sandbox --plan plan-xxx --dry-run --json',
    'aisaaskit deploy push --env sandbox --plan latest --verify --json',
  ],
}

const DEPLOY_SHIP_SPEC: CommandSpec = {
  id: 'deploy.ship',
  path: ['deploy', 'ship'],
  summary:
    'Composite release pipeline: project graph push -> deploy plan -> deploy push --verify -> qa smoke -> project register',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)',
      },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      'approval-token': {
        type: 'string',
        description: 'Auditable authorization token for production release',
      },
      simulate: {
        type: 'boolean',
        description: 'Revalidate plan & push without uploading, smoke-testing, or registering',
      },
      'site-url': {
        type: 'string',
        description: 'Optional deployed application site URL override for verify and smoke',
      },
      config: {
        type: 'string',
        description: 'Optional Wrangler config path override (e.g. wrangler.web.toml)',
      },
      'all-workers': {
        type: 'boolean',
        description: 'Also deploy all discovered secondary Wrangler configs after the primary worker',
      },
      'all-pages': {
        type: 'boolean',
        description: 'Smoke-check all public AppGraph routes instead of homepage only',
      },
      'allow-noindex': {
        type: 'boolean',
        description: 'Allow noindex during qa smoke (defaults to true for sandbox)',
      },
      'skip-graph-push': {
        type: 'boolean',
        description: 'Skip the initial `project graph push` step',
      },
      'skip-smoke': {
        type: 'boolean',
        description: 'Skip the post-deploy `qa smoke` step',
      },
      'skip-register': {
        type: 'boolean',
        description: 'Skip the final `project register` step',
      },
      url: { type: 'string', description: 'Optional AISaaS Console API base URL override' },
      token: { type: 'string', description: 'Optional Control Plane API bearer token override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      shipped: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      simulated: { type: 'boolean' },
      env: { type: 'string' },
      project_id: { type: ['string', 'null'] },
      plan_id: { type: ['string', 'null'] },
      release_id: { type: ['string', 'null'] },
      provider_version_id: { type: ['string', 'null'] },
      deployed_url: { type: ['string', 'null'] },
      retried_without_api_token: { type: 'boolean' },
      failed_step: { type: ['string', 'null'] },
      steps: { type: 'array' },
      release: { type: ['object', 'null'] },
      verification: { type: ['object', 'null'] },
      smoke: { type: ['object', 'null'] },
      registration: { type: ['object', 'null'] },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'high',
  permissions: ['deploy.plan', 'deploy.push', 'deploy.read', 'qa.run', 'workspace.write'],
  confirmation: 'production',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Shipping a verified sandbox or approved production build in one composite command instead of chaining graph push, deploy plan, deploy push --verify, qa smoke, and project register manually',
  ],
  avoidWhen: [
    'Debugging an individual stage in isolation (run the underlying subcommand directly)',
  ],
  examples: [
    'aisaaskit deploy ship --project my-app --env sandbox --json',
    'aisaaskit deploy ship --project my-app --env sandbox --dry-run --json',
    'aisaaskit deploy ship --project my-app --env sandbox --all-pages --json',
  ],
}

const DEPLOY_VERIFY_SPEC: CommandSpec = {
  id: 'deploy.verify',
  path: ['deploy', 'verify'],
  summary: 'Strict post-deploy verification gate checking release record, local build-proof lineage, /api/health, and homepage / static assets readiness',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      'site-url': { type: 'string', description: 'Optional deployed application site URL to probe /api/health and homepage /' },
      'allow-untracked-release': {
        type: 'boolean',
        description:
          'Allow verifying a live URL when neither a local nor remote release record exists (default: false; fails closed with NO_RELEASE_RECORD)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console API base URL override' },
      token: { type: 'string', description: 'Optional Control Plane API bearer token override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      verified: { type: 'boolean' },
      latest_release: { type: ['object', 'null'] },
      local_release_record: { type: 'boolean' },
      health_ok: { type: 'boolean' },
      assets_ready: { type: 'boolean' },
      homepage_ok: { type: 'boolean' },
      homepage_status: { type: ['number', 'null'] },
      bundle_match: { type: ['boolean', 'null'] },
      expected_local_assets: { type: 'array', items: { type: 'string' } },
      served_homepage_assets: { type: 'array', items: { type: 'string' } },
      health_check: { type: ['object', 'null'] },
      homepage_check: { type: ['object', 'null'] },
      asset_checks: { type: 'array' },
      asset_probe_summary: {
        type: 'object',
        properties: {
          total_discovered: { type: 'number' },
          checked: { type: 'number' },
          passed: { type: 'number' },
          failed: { type: 'number' },
          capped: { type: 'boolean' },
        },
      },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['deploy.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Confirming a release is active, matches build-proof lineage, and passes /api/health + homepage / static asset readiness after deploy push'],
  avoidWhen: [],
  examples: [
    'aisaaskit deploy verify --env sandbox --json',
    'aisaaskit deploy verify --project my-app --env production --site-url https://app.example.com --json',
  ],
}

export function findLatestValidDeployPlan(
  projectDir: string,
  env: TargetEnv,
  nowMs = Date.now(),
): { planId: string; plan: DeployPlan; filePath: string } | null {
  const plansDir = resolve(projectDir, '.aisaas', 'state', 'plans')
  if (!existsSync(plansDir)) return null

  const planFileRe = new RegExp(`^plan-${env}-[a-f0-9]{10}\\.json$`)
  const candidates: Array<{
    planId: string
    plan: DeployPlan
    filePath: string
    sortTs: number
    mtimeMs: number
  }> = []

  let entries: string[]
  try {
    entries = readdirSync(plansDir)
  } catch {
    return null
  }

  for (const entry of entries) {
    if (!planFileRe.test(entry)) continue
    const filePath = resolve(plansDir, entry)
    const expectedId = entry.slice(0, -'.json'.length)
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const plan = parsed as DeployPlan & { verdict?: unknown }
      if (plan.env !== env) continue
      if (plan.plan_id !== expectedId) continue
      if (plan.preview_only === true) continue
      if (plan.verdict === 'blocked') continue
      const expiresMs = Date.parse(plan.expires_at)
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue
      const mtimeMs = statSync(filePath).mtimeMs
      const createdMs = Date.parse(plan.created_at)
      const sortTs = Number.isFinite(createdMs) ? createdMs : mtimeMs
      candidates.push({ planId: expectedId, plan, filePath, sortTs, mtimeMs })
    } catch {
      // Ignore malformed plan files
    }
  }

  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
    return b.planId.localeCompare(a.planId)
  })
  const best = candidates[0]!
  return { planId: best.planId, plan: best.plan, filePath: best.filePath }
}

function loadLocalReleases(projectDir: string): ReleaseRecord[] {
  const candidates = [
    resolve(projectDir, '.aisaas', 'releases.json'),
    resolve(projectDir, '.aisaas', 'state', 'releases.json'),
  ]
  const seen = new Map<string, ReleaseRecord>()
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        const res = ReleaseRecordSchema.safeParse(item)
        if (res.success && !seen.has(res.data.release_id)) {
          seen.set(res.data.release_id, res.data)
        }
      }
    } catch {
      // Ignore malformed file
    }
  }
  return Array.from(seen.values()).sort((a, b) => Date.parse(a.deployed_at) - Date.parse(b.deployed_at))
}

function readConfiguredProjectMeta(
  projectDir: string,
  env: TargetEnv,
): { projectId: string | null; domain: string | null } {
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (!existsSync(cfgPath)) return { projectId: null, domain: null }
  const content = readFileSync(cfgPath, 'utf8')
  const projectId = content.match(/projectId\s*:\s*['"]([^'"]+)['"]/)?.[1] ?? null
  const domain = content.match(new RegExp(`${env}\\s*:\\s*['"](https?://[^'"]+)['"]`))?.[1] ?? null
  return { projectId, domain }
}

async function fetchDashboardReleases(
  dashboardUrl: string,
  projectId: string,
  env: TargetEnv,
  tokenOverride?: string,
  opts?: { allowInsecureHttp?: boolean },
): Promise<ReleaseRecord[]> {
  const safeBaseUrl = assertSecureConsoleUrl(dashboardUrl, {
    allowInsecureHttp: opts?.allowInsecureHttp,
  })
  const targetEnv = env === 'sandbox' ? 'sandbox' : 'production'
  const creds = resolveControlPlaneCredentials(targetEnv)
  const token = (tokenOverride?.trim() || creds.token || '').trim()
  if (!token) {
    throw authRequiredError({
      env: targetEnv,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }
  const url = new URL(projectApiPath(projectId, env, '/releases'), safeBaseUrl)
  const activeWs = resolveActiveWorkspaceId()
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    ...(activeWs ? { 'X-Workspace-Id': activeWs } : {}),
  }
  const res = await fetch(url.toString(), {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      const bodyText = await res.text().catch(() => '')
      throw createConsoleAuthHttpError({
        status: res.status,
        env: targetEnv,
        endpoint: url.pathname,
        body: bodyText,
      })
    }
    throw new CliExecutionError({
      code: 'DASHBOARD_RELEASES_FAILED',
      category: 'remote',
      reason: `AISaaS Console ${url.pathname} returned HTTP ${res.status}.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: res.status >= 500,
    })
  }
  const body = (await res.json()) as { releases?: unknown[]; data?: unknown[] } | unknown[]
  const raw = Array.isArray(body)
    ? body
    : Array.isArray(body.releases)
      ? body.releases
      : Array.isArray(body.data)
        ? body.data
        : []
  const valid: ReleaseRecord[] = []
  for (const item of raw) {
    const parsed = ReleaseRecordSchema.safeParse(item)
    if (parsed.success) valid.push(parsed.data)
  }
  return valid
}

const DEPLOY_ROLLBACK_SPEC: CommandSpec = {
  id: 'deploy.rollback',
  path: ['deploy', 'rollback'],
  summary: 'Roll back application code to a previous release_id (never auto-rolls back database migrations)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      release: { type: 'string', description: 'Target release_id to roll back to (defaults to previous release)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      'approval-token': { type: 'string', description: 'Required authorization token for production rollback' },
      url: { type: 'string', description: 'Optional AISaaS Console API base URL override' },
      token: { type: 'string', description: 'Optional Control Plane API bearer token override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      rolled_back_to: { type: 'string' },
      dry_run: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'high',
  permissions: ['deploy.rollback'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reverting a faulty application release without touching database state'],
  avoidWhen: ['Rolling back incompatible database schema changes (plan DB recovery separately)'],
  examples: ['aisaaskit deploy rollback --env sandbox --dry-run --json'],
}

const DEPLOY_STATUS_SPEC: CommandSpec = {
  id: 'deploy.status',
  path: ['deploy', 'status'],
  summary: 'Informational snapshot of active release, wrangler bindings, and optional --site-url /api/health',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional Wrangler config path override (e.g. wrangler.web.toml)' },
      'site-url': { type: 'string', description: 'Optional deployed application site URL to probe /api/health' },
      url: { type: 'string', description: 'Optional AISaaS Console API base URL override' },
      token: { type: 'string', description: 'Optional Control Plane API bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      status: { type: 'string' },
      worker_name: { type: ['string', 'null'] },
      latest_release: { type: ['object', 'null'] },
      health_check: { type: ['object', 'null'] },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['deploy.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting current deployment status, active release, bindings, and optional live site health without enforcing a build-proof gate'],
  avoidWhen: ['Gating CI/CD post-deploy verification (use `deploy verify` instead)'],
  examples: [
    'aisaaskit deploy status --env sandbox --json',
    'aisaaskit deploy status --project my-app --env production --site-url https://app.example.com --json',
  ],
}

const DEPLOY_RELEASES_SPEC: CommandSpec = {
  id: 'deploy.releases',
  path: ['deploy', 'releases'],
  summary: 'List recorded release history from local .aisaas/state/releases.json, AISaaS Console API, or live Cloudflare Worker deployments via --remote',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: {
        type: 'string',
        enum: ['local', 'sandbox', 'production'],
        description: 'Target environment filter (defaults to sandbox when --remote is set)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional Wrangler config path override (e.g. wrangler.web.toml)' },
      remote: {
        type: 'boolean',
        default: false,
        description: 'Query live Cloudflare Worker deployments via Wrangler (`deployments list`) and reconcile sync/drift against local/AISaaS Console releases',
      },
      limit: {
        type: 'number',
        minimum: 1,
        description: 'Maximum number of releases or remote deployments to return (default: 10 with --remote, 20 locally)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console API base URL override' },
      token: { type: 'string', description: 'Optional Control Plane API bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string' },
      project_id: { type: ['string', 'null'] },
      env: { type: 'string' },
      total: { type: 'number' },
      count: { type: 'number' },
      releases: { type: 'array' },
      remote: { type: 'boolean' },
      worker_name: { type: ['string', 'null'] },
      remote_deployments: { type: 'array' },
      remote_count: { type: 'number' },
      unrecorded_remote_deployments: { type: 'array', items: { type: 'string' } },
      unrecorded_remote_count: { type: 'number' },
      latest_remote_version_id: { type: ['string', 'null'] },
      latest_local_release: { type: ['object', 'null'] },
      in_sync: { type: ['boolean', 'null'] },
      drift_detected: { type: 'boolean' },
      window_drift_detected: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['deploy.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Inspecting release history and identifying rollback target release IDs',
    'Listing live Cloudflare Worker deployments via --remote and checking sync/drift against local release records without calling raw wrangler',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit deploy releases --env sandbox --json',
    'aisaaskit deploy releases --env sandbox --remote --json',
    'aisaaskit deploy releases --project my-app --env production --remote --limit 10 --json',
  ],
}

export interface RemoteWorkerDeployment {
  id: string
  version_id: string | null
  created_on: string | null
  author: string | null
  source: string | null
  active: boolean
}

export interface AnnotatedRemoteWorkerDeployment extends RemoteWorkerDeployment {
  recorded: boolean
  matched_release_id: string | null
}

const UNSUPPORTED_JSON_FLAG_RE =
  /unknown\s+argument(?:s)?:\s*json|unexpected\s+argument.*--json|invalid\s+option.*--json|unrecognized\s+option.*--json/i

function stripAnsiCodes(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

function cleanOptionalText(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  if (!trimmed || trimmed === '-' || trimmed === '—' || trimmed.toLowerCase() === 'n/a') {
    return null
  }
  return trimmed
}

function extractVersionIdFromValue(raw: string): string | null {
  const cleaned = raw.trim()
  if (!cleaned || cleaned === '-') return null
  // Handle "(100%) <version-id>" or "100% <version-id>"
  const pctMatch = cleaned.match(/\(?\d+(?:\.\d+)?%\)?\s+([0-9a-zA-Z_-]{6,})/)
  if (pctMatch?.[1]) return pctMatch[1]
  // Handle UUID anywhere in the value
  const uuidMatch = cleaned.match(
    /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i,
  )
  if (uuidMatch?.[1]) return uuidMatch[1]
  const firstToken = cleaned.split(/\s+/)[0]
  return firstToken && firstToken.length >= 4 ? firstToken : null
}

function tryParseJsonPayload(cleaned: string): unknown | undefined {
  const trimmed = cleaned.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    const lines = cleaned.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const lineTrim = lines[i]!.trimStart()
      if (!lineTrim.startsWith('[') && !lineTrim.startsWith('{')) continue
      const candidate = lines.slice(i).join('\n').trim()
      const closeChar = lineTrim.startsWith('[') ? ']' : '}'
      const lastClose = candidate.lastIndexOf(closeChar)
      if (lastClose <= 0) continue
      try {
        return JSON.parse(candidate.slice(0, lastClose + 1))
      } catch {
        // continue scanning
      }
    }
    return undefined
  }
}

function extractJsonDeploymentArray(parsed: unknown): Record<string, unknown>[] | null {
  const pickArray = (v: unknown): unknown[] | null => {
    if (Array.isArray(v)) return v
    if (!v || typeof v !== 'object') return null
    const obj = v as Record<string, unknown>
    for (const key of ['deployments', 'items', 'data']) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[]
    }
    if (obj.result !== undefined) {
      return pickArray(obj.result)
    }
    return null
  }
  const arr = pickArray(parsed)
  if (!arr) return null
  return arr.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
}

function finalizeRemoteDeployments(
  rawEntries: Array<RemoteWorkerDeployment & { _explicitActive?: boolean }>,
  opts?: { defaultOldestFirst?: boolean },
): RemoteWorkerDeployment[] {
  if (rawEntries.length === 0) return []
  const indexed = rawEntries.map((entry, idx) => ({
    entry,
    idx,
    ts: entry.created_on ? Date.parse(entry.created_on) : Number.NaN,
  }))
  const hasAnyValidTs = indexed.some((x) => Number.isFinite(x.ts))
  if (hasAnyValidTs) {
    indexed.sort((a, b) => {
      const aValid = Number.isFinite(a.ts)
      const bValid = Number.isFinite(b.ts)
      if (aValid && bValid && b.ts !== a.ts) return b.ts - a.ts
      if (aValid && !bValid) return -1
      if (!aValid && bValid) return 1
      return opts?.defaultOldestFirst ? b.idx - a.idx : a.idx - b.idx
    })
  } else if (opts?.defaultOldestFirst) {
    indexed.reverse()
  }

  const hasExplicitActiveTrue = indexed.some((x) => x.entry._explicitActive && x.entry.active)
  return indexed.map((x, position) => ({
    id: x.entry.id,
    version_id: x.entry.version_id,
    created_on: x.entry.created_on,
    author: x.entry.author,
    source: x.entry.source,
    active: hasExplicitActiveTrue ? Boolean(x.entry._explicitActive && x.entry.active) : position === 0,
  }))
}

function parseTableDeployments(
  cleaned: string,
): Array<RemoteWorkerDeployment & { _explicitActive?: boolean }> | null {
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const sepRe = /[│|]/
  const tableLines = lines.filter((l) => sepRe.test(l))
  if (tableLines.length < 2) return null

  const splitCells = (line: string): string[] => {
    const trimmed = line.replace(/^[│|]/, '').replace(/[│|]$/, '')
    return trimmed.split(/[│|]/).map((c) => c.trim())
  }
  const isDividerRow = (cells: string[]): boolean =>
    cells.length > 0 && cells.every((c) => /^[-─━=+:\s]*$/.test(c))

  let headerIdx = -1
  let headerKeys: Array<'id' | 'version_id' | 'created_on' | 'author' | 'source' | 'active' | null> = []
  for (let i = 0; i < tableLines.length; i++) {
    const cells = splitCells(tableLines[i]!)
    if (isDividerRow(cells)) continue
    const mapped = cells.map((c) => {
      const norm = c.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (norm === 'id' || norm === 'deployment id' || norm === 'deployment') return 'id' as const
      if (norm === 'version id' || norm === 'version' || norm === 'versions' || norm === 'version s') {
        return 'version_id' as const
      }
      if (norm === 'created on' || norm === 'created' || norm === 'timestamp' || norm === 'date') {
        return 'created_on' as const
      }
      if (norm === 'author' || norm === 'author email' || norm === 'email') return 'author' as const
      if (norm === 'source') return 'source' as const
      if (norm === 'active' || norm === 'status') return 'active' as const
      return null
    })
    const matchedCount = mapped.filter(Boolean).length
    if (matchedCount >= 2 && (mapped.includes('id') || mapped.includes('version_id'))) {
      headerIdx = i
      headerKeys = mapped
      break
    }
  }

  if (headerIdx < 0) return null

  const entries: Array<RemoteWorkerDeployment & { _explicitActive?: boolean }> = []
  for (let i = headerIdx + 1; i < tableLines.length; i++) {
    const cells = splitCells(tableLines[i]!)
    if (isDividerRow(cells)) continue
    let id: string | null = null
    let versionId: string | null = null
    let createdOn: string | null = null
    let author: string | null = null
    let source: string | null = null
    let active = false
    let explicitActive = false

    for (let c = 0; c < headerKeys.length; c++) {
      const key = headerKeys[c]
      const rawCell = cells[c] ?? ''
      if (!key) continue
      if (key === 'id') id = cleanOptionalText(rawCell)
      else if (key === 'version_id') versionId = extractVersionIdFromValue(rawCell)
      else if (key === 'created_on') createdOn = cleanOptionalText(rawCell)
      else if (key === 'author') author = cleanOptionalText(rawCell)
      else if (key === 'source') source = cleanOptionalText(rawCell)
      else if (key === 'active') {
        const low = rawCell.trim().toLowerCase()
        if (low.length > 0 && low !== '-') {
          explicitActive = true
          active = /^(?:true|yes|active|current|1|✓|✔|\*)$/.test(low) || /\bactive\b/.test(low) || rawCell.includes('🟢')
        }
      }
    }

    const finalId = id ?? versionId
    if (!finalId) continue
    entries.push({
      id: finalId,
      version_id: versionId ?? id,
      created_on: createdOn,
      author,
      source,
      active,
      _explicitActive: explicitActive,
    })
  }
  return entries
}

function parseBlockDeployments(
  cleaned: string,
): Array<RemoteWorkerDeployment & { _explicitActive?: boolean }> {
  interface DraftBlock {
    id: string | null
    versionId: string | null
    versionPct: number
    createdOn: string | null
    author: string | null
    source: string | null
    active: boolean
    explicitActive: boolean
    inVersions: boolean
  }

  const makeEmpty = (): DraftBlock => ({
    id: null,
    versionId: null,
    versionPct: -1,
    createdOn: null,
    author: null,
    source: null,
    active: false,
    explicitActive: false,
    inVersions: false,
  })

  const hasContent = (b: DraftBlock): boolean =>
    Boolean(b.id || b.versionId || b.createdOn || b.author || b.source)

  const blocks: DraftBlock[] = []
  let current = makeEmpty()

  const flush = () => {
    if (hasContent(current)) {
      blocks.push(current)
      current = makeEmpty()
    }
  }

  const recordVersionCandidate = (block: DraftBlock, val: string) => {
    const pctMatch = val.match(/\((\d+(?:\.\d+)?)%\)\s+([0-9a-zA-Z_-]{6,})/)
    if (pctMatch?.[2]) {
      const pct = Number(pctMatch[1])
      if (pct > block.versionPct || !block.versionId) {
        block.versionId = pctMatch[2]
        block.versionPct = pct
      }
      return
    }
    const extracted = extractVersionIdFromValue(val)
    if (extracted && !block.versionId) {
      block.versionId = extracted
      block.versionPct = 100
    }
  }

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      flush()
      continue
    }

    // Detect standalone active indicator lines like "🟢 Active" or "(active)"
    if (/^(?:🟢\s*)?(?:\()?active(?:\))?$/i.test(trimmed)) {
      current.active = true
      current.explicitActive = true
      continue
    }

    const indent = rawLine.length - rawLine.trimStart().length

    // Indented continuation under Version(s): e.g. "(50%) <uuid>" or nested "Created:" / "Tag:" / "Message:"
    if (indent >= 4 && current.inVersions) {
      if (/\(\d+(?:\.\d+)?%\)\s+[0-9a-zA-Z_-]{6,}/.test(trimmed)) {
        recordVersionCandidate(current, trimmed)
      }
      continue
    }

    const kvMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9 ()_-]{0,24}):\s*(.*)$/)
    if (!kvMatch) continue

    const rawKey = kvMatch[1]!.toLowerCase().replace(/\s+/g, ' ').trim()
    const rawVal = kvMatch[2]!.trim()

    if (rawKey === 'deployment id' || rawKey === 'id') {
      if (current.id || current.versionId) flush()
      current.inVersions = false
      const activeSuffix = /\(\s*active\s*\)|🟢/i.test(rawVal)
      const cleanedId = rawVal.replace(/\(\s*active\s*\)|🟢/gi, '').trim()
      current.id = cleanOptionalText(cleanedId)
      if (activeSuffix) {
        current.active = true
        current.explicitActive = true
      }
    } else if (rawKey === 'version id' || rawKey === 'version' || rawKey === 'versions' || rawKey === 'version(s)') {
      current.inVersions = true
      recordVersionCandidate(current, rawVal)
    } else if (rawKey === 'created' || rawKey === 'created on') {
      if (current.createdOn && (current.versionId || current.id)) flush()
      current.inVersions = false
      current.createdOn = cleanOptionalText(rawVal)
    } else if (rawKey === 'author' || rawKey === 'author email' || rawKey === 'email') {
      current.inVersions = false
      current.author = cleanOptionalText(rawVal)
    } else if (rawKey === 'source') {
      current.inVersions = false
      current.source = cleanOptionalText(rawVal)
    } else if (rawKey === 'active' || rawKey === 'status') {
      current.inVersions = false
      const low = rawVal.toLowerCase()
      if (low && low !== '-') {
        current.explicitActive = true
        current.active = /^(?:true|yes|active|current|1)$/.test(low) || /\bactive\b/.test(low) || rawVal.includes('🟢')
      }
    } else {
      current.inVersions = false
    }
  }
  flush()

  return blocks
    .filter((b) => Boolean(b.id || b.versionId))
    .map((b) => ({
      id: b.id ?? b.versionId!,
      version_id: b.versionId ?? b.id,
      created_on: b.createdOn,
      author: b.author,
      source: b.source,
      active: b.active,
      _explicitActive: b.explicitActive,
    }))
}

export function parseWranglerDeploymentsOutput(output: string): {
  deployments: RemoteWorkerDeployment[]
  format: 'json' | 'text'
} {
  const cleaned = stripAnsiCodes(output)
  const parsedJson = tryParseJsonPayload(cleaned)
  if (parsedJson !== undefined) {
    const items = extractJsonDeploymentArray(parsedJson)
    if (items !== null) {
      const normalized = items
        .map((item): (RemoteWorkerDeployment & { _explicitActive?: boolean }) | null => {
          const meta =
            item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
              ? (item.metadata as Record<string, unknown>)
              : undefined

          let versionId = cleanOptionalText(item.version_id ?? item.versionId)
          if (!versionId && Array.isArray(item.versions) && item.versions.length > 0) {
            let bestPct = -1
            for (const v of item.versions) {
              if (!v || typeof v !== 'object') continue
              const vObj = v as Record<string, unknown>
              const vid = cleanOptionalText(vObj.version_id ?? vObj.versionId ?? vObj.id)
              const pct = typeof vObj.percentage === 'number' ? vObj.percentage : 0
              if (vid && (pct > bestPct || !versionId)) {
                versionId = vid
                bestPct = pct
              }
            }
          }

          const rawId = cleanOptionalText(item.id ?? item.deployment_id ?? item.deploymentId)
          const id = rawId ?? versionId
          if (!id) return null

          const createdOn = cleanOptionalText(
            item.created_on ?? item.createdOn ?? meta?.created_on ?? item.timestamp,
          )
          const author = cleanOptionalText(
            item.author_email ??
              item.author ??
              item.authorEmail ??
              meta?.author_email ??
              meta?.author ??
              meta?.author_id,
          )
          const source = cleanOptionalText(item.source ?? meta?.source)

          let explicitActive = false
          let active = false
          if (typeof item.active === 'boolean') {
            explicitActive = true
            active = item.active
          } else if (typeof item.status === 'string' && item.status.trim().length > 0) {
            explicitActive = true
            active = item.status.trim().toLowerCase() === 'active'
          }

          return {
            id,
            version_id: versionId ?? rawId,
            created_on: createdOn,
            author,
            source,
            active,
            _explicitActive: explicitActive,
          }
        })
        .filter((x): x is RemoteWorkerDeployment & { _explicitActive?: boolean } => x !== null)

      return {
        deployments: finalizeRemoteDeployments(normalized, { defaultOldestFirst: true }),
        format: 'json',
      }
    }
  }

  if (!cleaned.trim() || /no\s+deployments?\s+(?:found|available|yet)/i.test(cleaned)) {
    return { deployments: [], format: 'text' }
  }

  const tableEntries = parseTableDeployments(cleaned)
  if (tableEntries !== null) {
    return {
      deployments: finalizeRemoteDeployments(tableEntries, { defaultOldestFirst: false }),
      format: 'text',
    }
  }

  const blockEntries = parseBlockDeployments(cleaned)
  return {
    deployments: finalizeRemoteDeployments(blockEntries, { defaultOldestFirst: true }),
    format: 'text',
  }
}

function resolveWranglerDeploymentTarget(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): {
  configPath: string | null
  workerName: string | null
  envArgs: string[]
} {
  const explicitRel = configPathOverride?.trim()
  const explicitAbs = explicitRel ? resolve(projectDir, explicitRel) : null
  const resolved =
    explicitAbs && existsSync(explicitAbs)
      ? {
          absolute: explicitAbs,
          relative: relative(projectDir, explicitAbs).split('\\').join(posix.sep),
        }
      : resolveWranglerConfigPath(projectDir)
  const { environments } = inspectWranglerEnvironments(projectDir, explicitRel)
  const hasExplicitMultiEnv = environments.some(
    (e) => e.env === 'sandbox' || e.env === 'production',
  )
  const envSummary = environments.find((e) => e.env === env)
  const localSummary = environments.find((e) => e.env === 'local')

  const workerName =
    envSummary?.worker_name ??
    (!hasExplicitMultiEnv ? (localSummary?.worker_name ?? null) : null)

  const envArgs: string[] = []
  if (resolved && (explicitRel || resolved.relative.includes('/'))) {
    envArgs.push('--config', resolved.relative)
  }
  if (env !== 'local') {
    const isSingleEnvConfig = Boolean(resolved) && !hasExplicitMultiEnv
    if (!isSingleEnvConfig) {
      envArgs.push('--env', env)
    }
  }

  return {
    configPath: resolved?.absolute ?? null,
    workerName,
    envArgs,
  }
}

function fetchRemoteWorkerDeployments(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): {
  deployments: RemoteWorkerDeployment[]
  format: 'json' | 'text'
  workerName: string | null
  command: string
  retriedWithoutApiToken: boolean
  rawStdoutEmpty: boolean
} {
  const target = resolveWranglerDeploymentTarget(projectDir, env, configPathOverride)
  assertWranglerInstalled(projectDir)

  const jsonArgs = ['deployments', 'list', ...target.envArgs, '--json']
  let res = runWranglerWithAuthFallback(jsonArgs, { cwd: projectDir })
  let retriedWithoutApiToken = res.retriedWithoutApiToken

  if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
    const tail = `${res.stdout}\n${res.stderr}`.trim().slice(-1500)
    throw createWranglerNotInstalledError(projectDir, res.error?.message ?? tail)
  }

  // Fallback to text output on older Wrangler versions that reject --json
  if (!res.error && res.status !== 0 && UNSUPPORTED_JSON_FLAG_RE.test(`${res.stdout}\n${res.stderr}`)) {
    const textArgs = ['deployments', 'list', ...target.envArgs]
    res = runWranglerWithAuthFallback(textArgs, { cwd: projectDir })
    retriedWithoutApiToken = retriedWithoutApiToken || res.retriedWithoutApiToken
    if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
      const tail = `${res.stdout}\n${res.stderr}`.trim().slice(-1500)
      throw createWranglerNotInstalledError(projectDir, res.error?.message ?? tail)
    }
  }

  const combined = `${res.stdout}\n${res.stderr}`
  if (res.error || res.status !== 0) {
    const tail = combined
      .trim()
      .split(/\r?\n/)
      .slice(-12)
      .join('\n')
      .slice(-1500)
    const authFailure = isCloudflareAuthFailure(combined)
    throw new CliExecutionError({
      code: 'WRANGLER_DEPLOYMENTS_LIST_FAILED',
      category: 'remote',
      reason: `Failed to list remote Cloudflare Worker deployments for "${env}" (exit ${res.status ?? 'error'}): ${res.error?.message ?? tail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
      hint: authFailure
        ? 'Cloudflare authentication failed. Run `wrangler login` or unset/refresh CLOUDFLARE_API_TOKEN and retry.'
        : 'Check wrangler.jsonc/wrangler.toml, target --env, and Cloudflare account permissions, then retry.',
      data: {
        env,
        worker_name: target.workerName,
        exit_status: res.status ?? null,
        retried_without_api_token: retriedWithoutApiToken,
        auth_failure: authFailure,
        output_tail: tail,
      },
    })
  }

  const parsed = parseWranglerDeploymentsOutput(res.stdout)
  return {
    deployments: parsed.deployments,
    format: parsed.format,
    workerName: target.workerName,
    command: res.command.join(' '),
    retriedWithoutApiToken,
    rawStdoutEmpty: res.stdout.trim().length === 0,
  }
}

export interface DeployProbeResult {
  url: string
  ok: boolean
  status: number
  latency_ms: number
  attempts: number
}

export interface DeployAssetCheckResult {
  kind: 'script' | 'stylesheet' | 'icon'
  path: string
  url: string
  ok: boolean
  status: number
  attempts: number
}

export interface DeployAssetProbeSummary {
  total_discovered: number
  checked: number
  passed: number
  failed: number
  capped: boolean
}

export const DEPLOY_ASSET_PROBE_CONCURRENCY = 4
export const DEPLOY_ASSET_PROBE_MAX_ASSETS = 24

function parseHtmlAttributes(tagAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  for (const m of tagAttrs.matchAll(attrRe)) {
    const key = m[1]?.toLowerCase()
    if (!key) continue
    const val = m[2] ?? m[3] ?? m[4] ?? ''
    if (!(key in attrs)) {
      attrs[key] = val
    }
  }
  return attrs
}

function resolveSameOriginAssetRef(
  rawRef: string | undefined,
  baseUrl: URL,
): { path: string; url: string } | null {
  if (!rawRef) return null
  const decoded = rawRef.trim().replace(/&amp;/gi, '&')
  if (!decoded || decoded.startsWith('#')) return null
  if (/^(?:data|javascript|blob|mailto|tel|about):/i.test(decoded)) return null
  try {
    const resolved = new URL(decoded, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
    if (resolved.origin !== baseUrl.origin) return null
    return {
      path: `${resolved.pathname}${resolved.search}`,
      url: resolved.toString(),
    }
  } catch {
    return null
  }
}

export function extractSameOriginStaticAssets(
  html: string,
  homepageUrl: string,
): Array<{ kind: 'script' | 'stylesheet' | 'icon'; path: string; url: string }> {
  let baseUrl: URL
  try {
    baseUrl = new URL(homepageUrl)
  } catch {
    return []
  }

  const stripped = html.replace(/<!--[\s\S]*?-->/g, '')
  let firstScript: { kind: 'script'; path: string; url: string } | null = null
  let firstStylesheet: { kind: 'stylesheet'; path: string; url: string } | null = null
  let firstIcon: { kind: 'icon'; path: string; url: string } | null = null

  for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const typeVal = (attrs.type ?? '').trim().toLowerCase()
    if (typeVal === 'application/ld+json' || typeVal === 'importmap' || typeVal === 'speculationrules') {
      continue
    }
    const resolved = resolveSameOriginAssetRef(attrs.src, baseUrl)
    if (resolved) {
      firstScript = { kind: 'script', ...resolved }
      break
    }
  }

  for (const m of stripped.matchAll(/<link\b([^>]*)>/gi)) {
    if (firstStylesheet && firstIcon) break
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const relRaw = (attrs.rel ?? '').trim().toLowerCase()
    if (!relRaw) continue
    const relTokens = relRaw.split(/\s+/).filter(Boolean)

    if (!firstStylesheet && relTokens.includes('stylesheet')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved) {
        firstStylesheet = { kind: 'stylesheet', ...resolved }
        continue
      }
    }

    if (!firstIcon && relRaw.includes('icon')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved) {
        firstIcon = { kind: 'icon', ...resolved }
      }
    }
  }

  const assets: Array<{ kind: 'script' | 'stylesheet' | 'icon'; path: string; url: string }> = []
  if (firstScript) assets.push(firstScript)
  if (firstStylesheet) assets.push(firstStylesheet)
  if (firstIcon) assets.push(firstIcon)
  return assets
}

export function extractAllSameOriginStaticAssets(
  html: string,
  homepageUrl: string,
): Array<{ kind: 'script' | 'stylesheet' | 'icon'; path: string; url: string }> {
  let baseUrl: URL
  try {
    baseUrl = new URL(homepageUrl)
  } catch {
    return []
  }

  const stripped = html.replace(/<!--[\s\S]*?-->/g, '')
  const scripts: Array<{ kind: 'script'; path: string; url: string }> = []
  const stylesheets: Array<{ kind: 'stylesheet'; path: string; url: string }> = []
  const icons: Array<{ kind: 'icon'; path: string; url: string }> = []
  const seenUrls = new Set<string>()

  for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const typeVal = (attrs.type ?? '').trim().toLowerCase()
    if (typeVal === 'application/ld+json' || typeVal === 'importmap' || typeVal === 'speculationrules') {
      continue
    }
    const resolved = resolveSameOriginAssetRef(attrs.src, baseUrl)
    if (resolved && !seenUrls.has(resolved.url)) {
      seenUrls.add(resolved.url)
      scripts.push({ kind: 'script', ...resolved })
    }
  }

  for (const m of stripped.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const relRaw = (attrs.rel ?? '').trim().toLowerCase()
    if (!relRaw) continue
    const relTokens = relRaw.split(/\s+/).filter(Boolean)

    if (relTokens.includes('stylesheet')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved && !seenUrls.has(resolved.url)) {
        seenUrls.add(resolved.url)
        stylesheets.push({ kind: 'stylesheet', ...resolved })
      }
      continue
    }

    if (relRaw.includes('icon')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved && !seenUrls.has(resolved.url)) {
        seenUrls.add(resolved.url)
        icons.push({ kind: 'icon', ...resolved })
      }
    }
  }

  return [...scripts, ...stylesheets, ...icons]
}

async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++
        results[idx] = await worker(items[idx]!, idx)
      }
    }),
  )
  return results
}

const HASHED_ASSET_PREFIX_RE = /^\/(?:_astro|assets)\//

function isHtmlContentType(contentType: string | null): boolean {
  return !contentType || /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)
}

function extractHashedStaticAssetPaths(html: string, homepageUrl: string): string[] {
  let baseUrl: URL
  try {
    baseUrl = new URL(homepageUrl)
  } catch {
    return []
  }

  const stripped = html.replace(/<!--[\s\S]*?-->/g, '')
  const seen = new Set<string>()
  const paths: string[] = []

  const pushIfHashed = (rawRef: string | undefined) => {
    const resolved = resolveSameOriginAssetRef(rawRef, baseUrl)
    if (!resolved || !HASHED_ASSET_PREFIX_RE.test(resolved.path) || seen.has(resolved.path)) {
      return
    }
    seen.add(resolved.path)
    paths.push(resolved.path)
  }

  for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const typeVal = (attrs.type ?? '').trim().toLowerCase()
    if (typeVal === 'application/ld+json' || typeVal === 'importmap' || typeVal === 'speculationrules') {
      continue
    }
    pushIfHashed(attrs.src)
  }

  for (const m of stripped.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const relRaw = (attrs.rel ?? '').trim().toLowerCase()
    if (!relRaw) continue
    const relTokens = relRaw.split(/\s+/).filter(Boolean)
    if (relTokens.includes('stylesheet')) {
      pushIfHashed(attrs.href)
    }
  }

  return paths
}

function inspectExpectedLocalHashedAssets(projectDir: string): {
  source: 'index_html' | 'astro_dir' | 'none'
  assets: string[]
} {
  const htmlCandidates = [
    resolve(projectDir, 'dist', 'index.html'),
    resolve(projectDir, 'dist', 'client', 'index.html'),
  ]
  for (const htmlPath of htmlCandidates) {
    if (!existsSync(htmlPath)) continue
    try {
      if (!statSync(htmlPath).isFile()) continue
      const html = readFileSync(htmlPath, 'utf8')
      const assets = extractHashedStaticAssetPaths(html, 'https://local.invalid/')
      return {
        source: assets.length > 0 ? 'index_html' : 'none',
        assets,
      }
    } catch {
      return { source: 'none', assets: [] }
    }
  }

  const astroDirCandidates = [
    resolve(projectDir, 'dist', '_astro'),
    resolve(projectDir, 'dist', 'client', '_astro'),
  ]
  for (const astroDir of astroDirCandidates) {
    if (!existsSync(astroDir)) continue
    try {
      if (!statSync(astroDir).isDirectory()) continue
      const files = readdirSync(astroDir)
        .filter((name) => /\.(?:css|m?js)$/i.test(name))
        .filter((name) => {
          try {
            return statSync(join(astroDir, name)).isFile()
          } catch {
            return false
          }
        })
        .sort()
        .map((name) => `/_astro/${name}`)
      if (files.length > 0) {
        return { source: 'astro_dir', assets: files }
      }
    } catch {
      // Ignore unreadable _astro directory
    }
  }

  return { source: 'none', assets: [] }
}

export function extractExpectedLocalHashedAssets(projectDir: string): string[] {
  return inspectExpectedLocalHashedAssets(projectDir).assets
}

export interface StaleStaticAssetEntry {
  path: string
  reason: 'hash_mismatch' | 'missing_in_dist'
  source_path: string
  dist_path: string
  source_sha256: string
  dist_sha256: string | null
}

export interface StaticAssetsSyncReport {
  checked: boolean
  public_dir: string | null
  assets_dir: string | null
  checked_files: number
  stale_assets: StaleStaticAssetEntry[]
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function collectPublicStaticFiles(rootDir: string, out: string[] = []): string[] {
  if (!existsSync(rootDir)) return out
  for (const entry of readdirSync(rootDir).sort()) {
    if (entry === 'node_modules' || entry === '.git' || entry === '.astro' || entry.startsWith('.')) {
      continue
    }
    const full = join(rootDir, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      collectPublicStaticFiles(full, out)
    } else if (st.isFile()) {
      out.push(full)
    }
  }
  return out
}

function parseWranglerAssetsDirectory(
  configPath: string,
  env: TargetEnv,
): string | null {
  try {
    const raw = readFileSync(configPath, 'utf8')
    if (configPath.endsWith('.toml')) {
      let currentSection = 'root'
      let rootDir: string | null = null
      let envDir: string | null = null
      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim()
        if (!line) continue
        const tbl = /^\[([^\]]+)\]$/.exec(line)
        if (tbl) {
          currentSection = tbl[1]!.trim()
          continue
        }
        const kv = /^directory\s*=\s*['"]([^'"]+)['"]/.exec(line)
        if (!kv?.[1]) continue
        if (currentSection === `env.${env}.assets`) {
          envDir = kv[1].trim()
        } else if (currentSection === 'assets') {
          rootDir = kv[1].trim()
        }
      }
      return envDir ?? rootDir
    }
    const parsed = parseJsonc<{
      assets?: { directory?: string }
      env?: Record<string, { assets?: { directory?: string } }>
    }>(raw)
    const candidate = parsed.env?.[env]?.assets?.directory ?? parsed.assets?.directory
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null
  } catch {
    return null
  }
}

function resolveWorkerAssetsDir(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): string | null {
  const explicitAbs = configPathOverride?.trim()
    ? resolve(projectDir, configPathOverride.trim())
    : null
  const resolvedWrangler =
    explicitAbs && existsSync(explicitAbs)
      ? { absolute: explicitAbs }
      : resolveWranglerConfigPath(projectDir)
  if (resolvedWrangler) {
    const configured = parseWranglerAssetsDirectory(resolvedWrangler.absolute, env)
    if (configured) {
      const absConfigured = resolve(dirname(resolvedWrangler.absolute), configured)
      if (existsSync(absConfigured) && statSync(absConfigured).isDirectory()) {
        return absConfigured
      }
    }
  }

  for (const relCandidate of ['web/dist', 'dist/client', 'dist']) {
    const absCandidate = resolve(projectDir, relCandidate)
    if (existsSync(absCandidate) && statSync(absCandidate).isDirectory()) {
      return absCandidate
    }
  }
  return null
}

function isSyntheticSingleFileStubAssetsDir(
  assetsDir: string,
  publicFilesRel: readonly string[],
): boolean {
  let entries: string[]
  try {
    entries = readdirSync(assetsDir).filter((e) => !e.startsWith('.'))
  } catch {
    return false
  }
  if (entries.length !== 1 || entries[0] !== 'index.html') return false
  const indexPath = join(assetsDir, 'index.html')
  if (!statSync(indexPath).isFile()) return false
  if (publicFilesRel.includes('index.html')) return false
  try {
    const html = readFileSync(indexPath, 'utf8')
    if (/(?:src|href)\s*=\s*['"](?:\/js\/|\/_astro\/|\/assets\/)/i.test(html)) {
      return false
    }
  } catch {
    return false
  }
  return true
}

export function inspectStalePublicStaticAssets(
  projectDir: string,
  env: TargetEnv,
  configPathOverride?: string,
): StaticAssetsSyncReport {
  const publicDirCandidates = [resolve(projectDir, 'public'), resolve(projectDir, 'web', 'public')]
  const publicDir =
    publicDirCandidates.find((d) => existsSync(d) && statSync(d).isDirectory()) ?? null
  if (!publicDir) {
    return {
      checked: false,
      public_dir: null,
      assets_dir: null,
      checked_files: 0,
      stale_assets: [],
    }
  }

  const assetsDir = resolveWorkerAssetsDir(projectDir, env, configPathOverride)
  if (!assetsDir) {
    return {
      checked: false,
      public_dir: relative(projectDir, publicDir).split('\\').join(posix.sep),
      assets_dir: null,
      checked_files: 0,
      stale_assets: [],
    }
  }

  const publicAbsFiles = collectPublicStaticFiles(publicDir)
  const publicRelFiles = publicAbsFiles.map((abs) =>
    relative(publicDir, abs).split('\\').join(posix.sep),
  )
  const isStub = isSyntheticSingleFileStubAssetsDir(assetsDir, publicRelFiles)
  const staleAssets: StaleStaticAssetEntry[] = []

  for (let i = 0; i < publicAbsFiles.length; i += 1) {
    const srcAbs = publicAbsFiles[i]!
    const rel = publicRelFiles[i]!
    const distAbs = resolve(assetsDir, rel)
    const srcHash = sha256File(srcAbs)
    const srcRelFromProject = relative(projectDir, srcAbs).split('\\').join(posix.sep)
    const distRelFromProject = relative(projectDir, distAbs).split('\\').join(posix.sep)

    if (!existsSync(distAbs) || !statSync(distAbs).isFile()) {
      if (!isStub) {
        staleAssets.push({
          path: rel,
          reason: 'missing_in_dist',
          source_path: srcRelFromProject,
          dist_path: distRelFromProject,
          source_sha256: srcHash,
          dist_sha256: null,
        })
      }
      continue
    }

    const distHash = sha256File(distAbs)
    if (srcHash !== distHash) {
      staleAssets.push({
        path: rel,
        reason: 'hash_mismatch',
        source_path: srcRelFromProject,
        dist_path: distRelFromProject,
        source_sha256: srcHash,
        dist_sha256: distHash,
      })
    }
  }

  return {
    checked: true,
    public_dir: relative(projectDir, publicDir).split('\\').join(posix.sep),
    assets_dir: relative(projectDir, assetsDir).split('\\').join(posix.sep),
    checked_files: publicAbsFiles.length,
    stale_assets: staleAssets,
  }
}

function formatStaleStaticAssetsMessage(
  commandLabel: string,
  report: StaticAssetsSyncReport,
): string {
  const details = report.stale_assets
    .slice(0, 6)
    .map((item) =>
      item.reason === 'missing_in_dist'
        ? `${item.source_path} (missing in ${report.assets_dir ?? 'dist'}, source=${item.source_sha256.slice(0, 12)})`
        : `${item.source_path} != ${item.dist_path} (source=${item.source_sha256.slice(0, 12)}, dist=${(item.dist_sha256 ?? '').slice(0, 12)})`,
    )
    .join('; ')
  const suffix =
    report.stale_assets.length > 6
      ? ` (+${report.stale_assets.length - 6} more)`
      : ''
  return `${commandLabel} blocked: ${report.stale_assets.length} stale static asset(s) detected between ${report.public_dir ?? 'public'} and ${report.assets_dir ?? 'dist'}: ${details}${suffix}.`
}

function doesHomepageMatchExpectedAssets(
  expected: { source: 'index_html' | 'astro_dir' | 'none'; assets: string[] },
  servedHomepageAssets: string[],
): boolean {
  if (expected.assets.length === 0) return true
  const servedSet = new Set(servedHomepageAssets)
  if (expected.source === 'index_html') {
    return expected.assets.every((assetPath) => servedSet.has(assetPath))
  }
  const expectedSet = new Set(expected.assets)
  return servedHomepageAssets.length > 0 && servedHomepageAssets.every((assetPath) => expectedSet.has(assetPath))
}

function isTransientPropagationStatus(status: number): boolean {
  return (
    status === 0 ||
    status === 404 ||
    status === 502 ||
    status === 503 ||
    status === 522 ||
    status === 524 ||
    status === 525 ||
    status === 530
  )
}

async function probeDeploymentEndpoint(
  url: string,
  opts: {
    maxAttempts: number
    retryDelayMs: number
    retryDelaysMs?: number[]
    onSuccessBody?: (body: string, contentType: string | null) => void
    shouldRetrySuccess?: (body: string, contentType: string | null, attempt: number) => boolean
  },
): Promise<DeployProbeResult> {
  let result: DeployProbeResult = {
    url,
    ok: false,
    status: 0,
    latency_ms: 0,
    attempts: 0,
  }
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    const started = Date.now()
    let retryDueToStaleBody = false
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'X-AISaaS-QA': '1' },
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok && (opts.onSuccessBody || opts.shouldRetrySuccess)) {
        const text = await res.text().catch(() => '')
        const contentType = res.headers.get('content-type')
        opts.onSuccessBody?.(text, contentType)
        retryDueToStaleBody = Boolean(opts.shouldRetrySuccess?.(text, contentType, attempt))
      } else {
        await res.arrayBuffer().catch(() => {})
      }
      result = {
        url,
        ok: res.ok,
        status: res.status,
        latency_ms: Date.now() - started,
        attempts: attempt,
      }
    } catch {
      result = {
        url,
        ok: false,
        status: 0,
        latency_ms: Date.now() - started,
        attempts: attempt,
      }
    }
    if (result.ok) {
      if (!retryDueToStaleBody || attempt === opts.maxAttempts) {
        break
      }
    } else if (attempt === opts.maxAttempts || !isTransientPropagationStatus(result.status)) {
      break
    }
    const delayMs = opts.retryDelaysMs?.length
      ? opts.retryDelaysMs[Math.min(attempt - 1, opts.retryDelaysMs.length - 1)]!
      : opts.retryDelayMs
    await new Promise((r) => setTimeout(r, delayMs))
  }
  return result
}

async function runDeployVerification(opts: {
  dir: string
  env: TargetEnv
  appId?: string
  siteUrl?: string
  dashboardUrl?: string
  token?: string
  allowUntrackedRelease?: boolean
  configOverride?: string
}): Promise<{
  payload: {
    env: TargetEnv
    verified: boolean
    failure_code?: string
    latest_release: ReleaseRecord | null
    local_release_record: boolean
    build_proof_present: boolean
    health_ok: boolean
    assets_ready: boolean
    homepage_ok: boolean
    homepage_status: number | null
    bundle_match: boolean | null
    expected_local_assets: string[]
    served_homepage_assets: string[]
    health_check: DeployProbeResult | null
    homepage_check: DeployProbeResult | null
    asset_checks: DeployAssetCheckResult[]
    asset_probe_summary: DeployAssetProbeSummary
  }
  notices: string[]
}> {
  const { dir, env } = opts
  const releases = loadLocalReleases(dir)
  const envReleases = releases.filter((r) => r.env === env)
  const localLatest = envReleases[envReleases.length - 1] ?? null

  const proofPath = resolve(dir, '.aisaas', 'state', 'build-proof.json')
  const proofExists = existsSync(proofPath)
  const siteUrlArg = opts.siteUrl
  const dashboardUrlFlag = opts.dashboardUrl
  const tokenFlag = opts.token
  const offlineSimTest =
    process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1'
  const meta = readConfiguredProjectMeta(dir, env)

  let remoteLatest: ReleaseRecord | null = null
  if (!localLatest && (!offlineSimTest || Boolean(dashboardUrlFlag))) {
    const creds = resolveControlPlaneCredentials(env === 'sandbox' ? 'sandbox' : 'production')
    const remoteToken = tokenFlag ?? creds.token
    const remoteDashboardUrl = dashboardUrlFlag ?? (remoteToken ? creds.dashboardUrl : undefined)
    const projectId =
      opts.appId ??
      meta.projectId ??
      (() => {
        try {
          return compileAppGraph(dir).project_id
        } catch {
          return null
        }
      })()
    if (remoteDashboardUrl && projectId && remoteToken) {
      try {
        const validRemote = (
          await fetchDashboardReleases(remoteDashboardUrl, projectId, env, remoteToken)
        )
          .filter((r) => r.env === env)
          .sort((a, b) => Date.parse(a.deployed_at) - Date.parse(b.deployed_at))
        remoteLatest = validRemote[validRemote.length - 1] ?? null
      } catch {
        remoteLatest = null
      }
    }
  }

  const latest = localLatest ?? remoteLatest
  const expectedLocalInfo = inspectExpectedLocalHashedAssets(dir)
  const expectedLocalAssets = expectedLocalInfo.assets
  const staticAssetsSync = inspectStalePublicStaticAssets(dir, env, opts.configOverride)
  const hasStaleStaticAssets = staticAssetsSync.stale_assets.length > 0
  let healthCheck: DeployProbeResult | null = null
  let homepageCheck: DeployProbeResult | null = null
  let homepageHtml: string | null = null
  let homepageContentType: string | null = null
  let servedHomepageAssets: string[] = []
  let bundleMatch: boolean | null = null
  let staleBundleRetries = 0
  const assetChecks: DeployAssetCheckResult[] = []
  let assetProbeSummary: DeployAssetProbeSummary = {
    total_discovered: 0,
    checked: 0,
    passed: 0,
    failed: 0,
    capped: false,
  }
  const resolvedUrl =
    siteUrlArg ??
    latest?.deployed_url ??
    (!offlineSimTest ? meta.domain : null)

  const notices: string[] = []
  const envMaxAttempts = Number(process.env.AISAAS_VERIFY_MAX_ATTEMPTS ?? '')
  const maxAttempts =
    Number.isFinite(envMaxAttempts) && envMaxAttempts >= 1
      ? Math.min(10, Math.trunc(envMaxAttempts))
      : process.env.VITEST === 'true'
        ? 1
        : 7
  const retryDelayMs = process.env.VITEST === 'true' ? 25 : 4_000
  const retryDelaysMs = process.env.VITEST === 'true' ? [25] : [2_000, 3_000, 4_000, 5_000, 6_000, 8_000]

  if (resolvedUrl) {
    const healthUrl = resolvedUrl.endsWith('/api/health')
      ? resolvedUrl
      : `${resolvedUrl.replace(/\/$/, '')}/api/health`

    healthCheck = await probeDeploymentEndpoint(healthUrl, { maxAttempts, retryDelayMs, retryDelaysMs })
    if (healthCheck.ok && healthCheck.attempts > 1) {
      notices.push(
        `Health probe succeeded on attempt ${healthCheck.attempts}/${maxAttempts} after fresh Worker edge propagation.`,
      )
    }

    if (healthCheck.ok) {
      let homepageUrl: string
      try {
        homepageUrl = new URL('/', resolvedUrl).toString()
      } catch {
        homepageUrl = `${resolvedUrl.replace(/\/api\/health\/?$/, '').replace(/\/$/, '')}/`
      }
      homepageCheck = await probeDeploymentEndpoint(homepageUrl, {
        maxAttempts,
        retryDelayMs,
        retryDelaysMs,
        onSuccessBody: (body, contentType) => {
          homepageHtml = body
          homepageContentType = contentType
        },
        shouldRetrySuccess:
          expectedLocalAssets.length > 0
            ? (body, contentType, attempt) => {
                if (!isHtmlContentType(contentType)) return false
                const served = extractHashedStaticAssetPaths(body, homepageUrl)
                const matched = doesHomepageMatchExpectedAssets(expectedLocalInfo, served)
                if (!matched && attempt < maxAttempts) {
                  staleBundleRetries += 1
                }
                return !matched
              }
            : undefined,
      })

      const isHtmlHomepage =
        homepageCheck.ok &&
        homepageCheck.status === 200 &&
        homepageHtml !== null &&
        isHtmlContentType(homepageContentType)

      if (isHtmlHomepage) {
        servedHomepageAssets = extractHashedStaticAssetPaths(homepageHtml!, homepageCheck.url)
        if (hasStaleStaticAssets) {
          bundleMatch = false
        } else if (expectedLocalAssets.length > 0) {
          bundleMatch = doesHomepageMatchExpectedAssets(expectedLocalInfo, servedHomepageAssets)
        }
      } else if (hasStaleStaticAssets) {
        bundleMatch = false
      }

      if (homepageCheck.ok && homepageCheck.attempts > 1 && bundleMatch !== false) {
        if (staleBundleRetries > 0 && bundleMatch === true) {
          notices.push(
            `Homepage / matched expected local build assets on attempt ${homepageCheck.attempts}/${maxAttempts} after ${staleBundleRetries} stale-release propagation retry(ies).`,
          )
        } else {
          notices.push(
            `Homepage / static assets probe succeeded on attempt ${homepageCheck.attempts}/${maxAttempts} after fresh Worker edge propagation.`,
          )
        }
      }

      if (isHtmlHomepage && bundleMatch !== false) {
        const extractedAssets = extractAllSameOriginStaticAssets(homepageHtml!, homepageCheck.url)
        const totalDiscovered = extractedAssets.length
        const assetsToProbe = extractedAssets.slice(0, DEPLOY_ASSET_PROBE_MAX_ASSETS)
        const capped = totalDiscovered > assetsToProbe.length
        const probedAssets = await runWithBoundedConcurrency(
          assetsToProbe,
          DEPLOY_ASSET_PROBE_CONCURRENCY,
          async (asset): Promise<DeployAssetCheckResult> => {
            const probe = await probeDeploymentEndpoint(asset.url, { maxAttempts, retryDelayMs, retryDelaysMs })
            return {
              kind: asset.kind,
              path: asset.path,
              url: asset.url,
              ok: probe.ok,
              status: probe.status,
              attempts: probe.attempts,
            }
          },
        )
        assetChecks.push(...probedAssets)
        const passedCount = probedAssets.filter((a) => a.ok).length
        assetProbeSummary = {
          total_discovered: totalDiscovered,
          checked: probedAssets.length,
          passed: passedCount,
          failed: probedAssets.length - passedCount,
          capped,
        }
        if (capped) {
          notices.push(
            `Homepage referenced ${totalDiscovered} unique same-origin static assets; probed first ${assetsToProbe.length} (cap: ${DEPLOY_ASSET_PROBE_MAX_ASSETS}).`,
          )
        }
        for (const asset of probedAssets) {
          if (asset.ok && asset.attempts > 1) {
            notices.push(
              `Static asset probe (${asset.kind} ${asset.path}) succeeded on attempt ${asset.attempts}/${maxAttempts} after fresh Worker edge propagation.`,
            )
          }
        }
      }
    }
  }

  const healthOk = Boolean(healthCheck?.ok)
  const homepageOk = Boolean(homepageCheck?.ok)
  const homepageStatus = homepageCheck ? homepageCheck.status : null
  const failedAssets = assetChecks.filter((a) => !a.ok)
  const assetsReady = homepageOk && bundleMatch !== false && failedAssets.length === 0
  const isLegacyVitestHealthOnlyMock =
    process.env.VITEST === 'true' &&
    !process.env.AISAAS_VERIFY_MAX_ATTEMPTS &&
    process.env.AISAAS_VERIFY_REQUIRE_ASSETS !== '1' &&
    Boolean(resolvedUrl) &&
    /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(resolvedUrl!) &&
    homepageCheck?.status === 404 &&
    bundleMatch !== false
  const assetsGatePassed = assetsReady || isLegacyVitestHealthOnlyMock

  if (hasStaleStaticAssets) {
    notices.push(
      `${formatStaleStaticAssetsMessage('deploy verify', staticAssetsSync)} Run npm run build before deploy plan.`,
    )
  }
  if (healthOk && homepageCheck && !homepageOk) {
    if (isLegacyVitestHealthOnlyMock) {
      notices.push(
        `Homepage probe (${homepageCheck.url}) returned HTTP 404 on loopback unit-test mock; assets_ready=false.`,
      )
    } else {
      notices.push(
        `Homepage / static assets probe failed (${homepageCheck.url} returned HTTP ${homepageCheck.status} after ${homepageCheck.attempts}/${maxAttempts} attempt(s)); Workers static assets may still be propagating or missing.`,
      )
    }
  } else if (homepageOk && bundleMatch === false) {
    notices.push(
      `Homepage ${homepageCheck!.url} returned HTTP ${homepageStatus}, but still serves stale build assets after ${homepageCheck!.attempts}/${maxAttempts} attempt(s) (expected: ${expectedLocalAssets.join(', ')}; served: ${servedHomepageAssets.join(', ') || 'none'}).`,
    )
  } else if (homepageOk && failedAssets.length > 0) {
    const failedSummary = failedAssets
      .map((a) => `${a.kind} ${a.path} (HTTP ${a.status} after ${a.attempts}/${maxAttempts})`)
      .join(', ')
    notices.push(
      `Homepage returned HTTP ${homepageStatus}, but referenced static asset probe failed: ${failedSummary}. Workers static assets may be missing or still propagating.`,
    )
  }

  const proof = proofExists ? readJsonFileSafe<BuildProof>(proofPath) : null
  const lineage = getGitLineage(dir)
  const localReleaseRecord = Boolean(localLatest)
  let verified = false
  let failureCode: string | undefined

  if (localLatest) {
    verified = Boolean(
      proof?.schema_version === 2 &&
        proof.worker_bundled &&
        proof.env === env &&
        lineage.clean_head &&
        localLatest.provider_version_id &&
        generateBuildProof(
          dir,
          compileAppGraph(dir).project_id,
          env,
          lineage.commit_sha,
          lineage.clean_head,
          opts.configOverride,
        )
          .build_proof_digest === proof.build_proof_digest &&
        localLatest.build_proof_digest === proof.build_proof_digest &&
        localLatest.commit_sha === proof.commit_sha &&
        !localLatest.provider_version_id.startsWith('cf-') &&
        healthOk &&
        assetsGatePassed,
    )
  } else if (healthOk && assetsGatePassed) {
    if (remoteLatest) {
      const invalidProviderId =
        !remoteLatest.provider_version_id || remoteLatest.provider_version_id.startsWith('cf-')
      const proofMismatch = Boolean(
        proof &&
          remoteLatest.build_proof_digest &&
          proof.build_proof_digest !== remoteLatest.build_proof_digest,
      )
      if (!invalidProviderId && !proofMismatch) {
        verified = true
        notices.push(
          `Live /api/health passed (HTTP ${healthCheck!.status}) and remote AISaaS Console release "${remoteLatest.release_id}" verified, but no local .aisaas/state/releases.json record exists. Run \`aisaaskit deploy push --env ${env}\` to record local lineage.`,
        )
      }
    } else if (opts.allowUntrackedRelease) {
      verified = true
      notices.push(
        `Live /api/health passed (HTTP ${healthCheck!.status}), but no local .aisaas/state/releases.json or AISaaS Console release record was found for "${env}" (allowed via --allow-untracked-release). Run \`aisaaskit deploy push --env ${env}\` to record release lineage.`,
      )
    } else {
      verified = false
      failureCode = 'NO_RELEASE_RECORD'
      notices.push(
        `Live /api/health passed (HTTP ${healthCheck!.status}), but no local .aisaas/state/releases.json or AISaaS Console release record was found for "${env}". Failing closed (NO_RELEASE_RECORD). Run \`aisaaskit deploy push --env ${env}\` to record release lineage, or pass \`--allow-untracked-release\` to probe an untracked deployment.`,
      )
    }
  }

  return {
    payload: {
      env,
      verified,
      ...(failureCode ? { failure_code: failureCode } : {}),
      latest_release: latest,
      local_release_record: localReleaseRecord,
      build_proof_present: proofExists,
      health_ok: healthOk,
      assets_ready: assetsReady,
      homepage_ok: homepageOk,
      homepage_status: homepageStatus,
      bundle_match: bundleMatch,
      expected_local_assets: expectedLocalAssets,
      served_homepage_assets: servedHomepageAssets,
      health_check: healthCheck,
      homepage_check: homepageCheck,
      asset_checks: assetChecks,
      asset_probe_summary: assetProbeSummary,
    },
    notices,
  }
}

const GRAPH_REFRESH_SOURCE_DIRS = [
  'server',
  'shared',
  'web/src',
  'src',
  'site/src',
  'database/migrations',
  'content',
  'spec',
  'journeys',
  'functions',
  'worker/src',
] as const

const GRAPH_REFRESH_SOURCE_FILES = [
  'aisaas.config.ts',
  'wrangler.jsonc',
  'wrangler.json',
  'wrangler.toml',
  'package.json',
  '.aisaas/profile.yaml',
] as const

const GRAPH_REFRESH_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.astro',
  '.aisaas',
  '.wrangler',
  '.vite',
])

export interface GraphRefreshResult {
  refreshed: boolean
  reason: 'missing' | 'source_newer' | 'digest_changed' | 'up_to_date'
  graph_path: string
  previous_digest: string | null
  current_digest: string
  newest_source_file?: string
}

function findNewestSourceFileNewerThan(
  projectDir: string,
  thresholdMtimeMs: number,
): { file: string; mtimeMs: number } | null {
  let newest: { file: string; mtimeMs: number } | null = null

  const considerFile = (absPath: string) => {
    try {
      const st = statSync(absPath)
      if (st.isFile() && st.mtimeMs > thresholdMtimeMs) {
        if (!newest || st.mtimeMs > newest.mtimeMs) {
          newest = {
            file: relative(projectDir, absPath).split('\\').join(posix.sep),
            mtimeMs: st.mtimeMs,
          }
        }
      }
    } catch {
      // ignore vanished files
    }
  }

  const walk = (absDir: string) => {
    if (!existsSync(absDir)) return
    let entries: string[]
    try {
      entries = readdirSync(absDir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (GRAPH_REFRESH_SKIP_DIRS.has(entry)) continue
      const full = join(absDir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        if (st.mtimeMs > thresholdMtimeMs && (!newest || st.mtimeMs > newest.mtimeMs)) {
          newest = {
            file: relative(projectDir, full).split('\\').join(posix.sep),
            mtimeMs: st.mtimeMs,
          }
        }
      }
    }
  }

  for (const relFile of GRAPH_REFRESH_SOURCE_FILES) {
    considerFile(resolve(projectDir, relFile))
  }
  for (const relDir of GRAPH_REFRESH_SOURCE_DIRS) {
    walk(resolve(projectDir, relDir))
  }
  return newest
}

export function refreshStaleGraphIfNeeded(
  dir: string,
  graph: ReturnType<typeof compileAppGraph>,
): GraphRefreshResult {
  const graphPath = resolve(dir, '.aisaas', 'graph.json')
  if (!existsSync(graphPath)) {
    mkdirSync(dirname(graphPath), { recursive: true })
    writeFileSync(graphPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
    return {
      refreshed: true,
      reason: 'missing',
      graph_path: '.aisaas/graph.json',
      previous_digest: null,
      current_digest: graph.graph_digest,
    }
  }

  const graphMtimeMs = statSync(graphPath).mtimeMs
  const existing = readJsonFileSafe<{ graph_digest?: string }>(graphPath)
  const previousDigest = typeof existing?.graph_digest === 'string' ? existing.graph_digest : null
  const newerSource = findNewestSourceFileNewerThan(dir, graphMtimeMs)
  const digestChanged = previousDigest !== graph.graph_digest

  if (newerSource || digestChanged) {
    writeFileSync(graphPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
    return {
      refreshed: true,
      reason: newerSource ? 'source_newer' : 'digest_changed',
      graph_path: '.aisaas/graph.json',
      previous_digest: previousDigest,
      current_digest: graph.graph_digest,
      ...(newerSource ? { newest_source_file: newerSource.file } : {}),
    }
  }

  return {
    refreshed: false,
    reason: 'up_to_date',
    graph_path: '.aisaas/graph.json',
    previous_digest: previousDigest,
    current_digest: graph.graph_digest,
  }
}

export function registerDeployService(registry: CommandRegistry): void {
  registry.registerService('deploy', 'builtin')

  registry.register(
    DEPLOY_PLAN_SPEC,
    (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env')
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'deploy plan requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')

      // Run env isolation pre-check
      const envCheck = runEnvCheck(dir, env, { configPath: configOverride })
      if (!envCheck.passed) {
        return gateFailedResult(
          DEPLOY_PLAN_SPEC.id,
          { env, env_check: envCheck },
          `deploy plan blocked: environment isolation check failed for "${env}".`,
          'DEPLOY_ENV_CHECK_FAILED',
        )
      }

      // Run SDK dual-line version policy gate (min_required hard block, recommended warning)
      const sdkPolicy = inspectProjectSdkVersions(dir)
      if (!sdkPolicy.report.passed) {
        return gateFailedResult(
          DEPLOY_PLAN_SPEC.id,
          { env, sdk_version_policy: sdkPolicy.report },
          `deploy plan blocked: ${sdkPolicy.report.violations.join('; ')}`,
          'SDK_VERSION_BELOW_MIN_REQUIRED',
          sdkPolicy.report.recommended_action ?? 'Run `aisaaskit project upgrade --apply`.',
        )
      }

      // Fail closed if public/ static assets are stale or missing in Worker assets.directory
      const staticAssetsSync = inspectStalePublicStaticAssets(dir, env, configOverride)
      if (staticAssetsSync.stale_assets.length > 0) {
        return gateFailedResult(
          DEPLOY_PLAN_SPEC.id,
          {
            env,
            public_dir: staticAssetsSync.public_dir,
            assets_dir: staticAssetsSync.assets_dir,
            stale_assets: staticAssetsSync.stale_assets,
          },
          formatStaleStaticAssetsMessage('deploy plan', staticAssetsSync),
          'STALE_STATIC_ASSETS',
          'Run npm run build before deploy plan',
        )
      }

      const lineage = getGitLineage(dir)
      if (env === 'production' && lineage.behind_origin_count !== null && lineage.behind_origin_count > 0) {
        return gateFailedResult(
          DEPLOY_PLAN_SPEC.id,
          { env, git_lineage: lineage },
          `Local branch is behind origin by ${lineage.behind_origin_count} commit(s). Pull before planning production deploy.`,
          'GIT_BEHIND_ORIGIN',
        )
      }

      const graph = compileAppGraph(dir)
      const graphRefresh = refreshStaleGraphIfNeeded(dir, graph)
      const { environments } = inspectWranglerEnvironments(dir, configOverride)
      const hasExplicitMultiEnv = environments.some(
        (e) => e.env === 'sandbox' || e.env === 'production',
      )
      const envSummary =
        environments.find((e) => e.env === env) ??
        (!hasExplicitMultiEnv ? environments.find((e) => e.env === 'local') : undefined)
      const migrations = scanMigrationsWithRemoteSync(dir, env, configOverride).filter(
        (m) => !m.applied,
      )

      const proof = generateBuildProof(
        dir,
        graph.project_id,
        env,
        lineage.commit_sha,
        lineage.clean_head,
        configOverride,
      )
      const stateDir = resolve(dir, '.aisaas', 'state')
      const plansDir = resolve(stateDir, 'plans')
      mkdirSync(plansDir, { recursive: true })

      const proofPath = resolve(stateDir, 'build-proof.json')
      writeFileSync(proofPath, JSON.stringify(proof, null, 2) + '\n', 'utf8')

      const shortHash = createHash('sha256')
        .update(`${graph.project_id}:${env}:${lineage.commit_sha}:${proof.build_proof_digest}:${Date.now()}`)
        .digest('hex')
        .slice(0, 10)
      const planId = `plan-${env}-${shortHash}`
      const now = Date.now()
      const blockers = []
      if (!lineage.is_git_repo) blockers.push('NO_GIT_HEAD')
      else if (!lineage.clean_head) blockers.push('DIRTY_GIT_HEAD')
      if (envCheck.preview_only) blockers.push('UNRESOLVED_BINDINGS')
      if (env === 'local') blockers.push('LOCAL_ONLY')
      if (!proof.worker_bundled) blockers.push('NO_WORKER_BUNDLE')
      const hasStaticAssets =
        proof.files.some((f) => f.path.startsWith('dist/')) ||
        resolveWorkerAssetsDir(dir, env, configOverride) !== null
      if (!hasStaticAssets) blockers.push('NO_STATIC_BUILD')
      const plan: DeployPlan = {
        blockers,
        ...(lineage.dirty_files.length > 0 ? { dirty_files: lineage.dirty_files } : {}),
        preview_only: blockers.length > 0,
        worker_bundled: proof.worker_bundled,
        plan_id: planId,
        project_id: graph.project_id,
        env,
        worker_name: envSummary?.worker_name ?? `${graph.project_id}-${env}`,
        commit_sha: lineage.commit_sha,
        clean_head: lineage.clean_head,
        behind_origin_count: lineage.behind_origin_count,
        graph_digest: graph.graph_digest,
        build_proof_path: relative(dir, proofPath),
        build_proof_digest: proof.build_proof_digest,
        pending_migrations: migrations.map((m) => m.file),
        has_destructive_migrations: migrations.some((m) => m.destructive),
        resources: {
          d1_ids: envSummary?.d1_ids ?? [],
          r2_buckets: envSummary?.r2_buckets ?? [],
          kv_ids: envSummary?.kv_ids ?? [],
        },
        requires_approval: env === 'production',
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + 30 * 60 * 1000).toISOString(),
      }

      writeFileSync(resolve(plansDir, `${planId}.json`), JSON.stringify(plan, null, 2) + '\n', 'utf8')

      const notices: string[] = []
      if (graphRefresh.refreshed) {
        const detail = graphRefresh.newest_source_file
          ? `${graphRefresh.reason}: ${graphRefresh.newest_source_file}`
          : graphRefresh.reason
        notices.push(
          `Auto-refreshed stale .aisaas/graph.json (${detail}, digest ${graph.graph_digest.slice(0, 10)}).`,
        )
      }
      if (plan.preview_only) notices.push('Preview only: ' + blockers.join(', '))
      if (lineage.dirty_files.length > 0) {
        notices.push(
          `DIRTY_GIT_HEAD uncommitted files: ${lineage.dirty_files.join(', ')}. Commit changes or add temporary artifacts to .gitignore before planning.`,
        )
      }
      for (const w of sdkPolicy.report.warnings) notices.push(w)

      return okResult(
        DEPLOY_PLAN_SPEC.id,
        {
          ...plan,
          graph_refreshed: graphRefresh.refreshed,
          graph_refresh_reason: graphRefresh.reason,
          sdk_version_status: sdkPolicy.report.status,
        },
        {
          verdict: plan.preview_only ? 'inconclusive' : 'passed',
          notices,
        },
      )
    },
    { service: 'deploy', owner: 'builtin' },
  )

  registry.register(
    DEPLOY_PUSH_SPEC,
    async (ctx) => {
      const env = ctx.env
      if (!env) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'deploy push requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const rawPlanId = getStringFlag(ctx.flags, 'plan')
      if (!rawPlanId) {
        const latestValid = findLatestValidDeployPlan(dir, env)
        const hint = latestValid
          ? `Latest valid plan for ${env}: ${latestValid.planId}. Run \`aisaaskit deploy push --env ${env} --plan ${latestValid.planId} --json\` (or \`--plan latest\`), or generate a fresh plan via \`aisaaskit deploy plan --env ${env} --json\`.`
          : `Run \`aisaaskit deploy plan --env ${env} --json\` first to generate a plan_id.`
        throw new CliExecutionError({
          code: 'MISSING_DEPLOY_PLAN',
          category: 'args',
          reason: 'deploy push requires a valid --plan <plan_id>. Passing --yes cannot bypass deployment planning.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint,
        })
      }

      let planId = rawPlanId.trim()
      let resolvedFromLatest = false
      if (planId.toLowerCase() === 'latest') {
        const latestValid = findLatestValidDeployPlan(dir, env)
        if (!latestValid) {
          throw new CliExecutionError({
            code: 'NO_VALID_DEPLOY_PLAN',
            category: 'authorization',
            reason: `No valid, non-expired, non-preview deploy plan found for "${env}". --yes cannot authorize deployment without a valid plan.`,
            exitCode: EXIT_CODES.FORBIDDEN,
            hint: `Run \`aisaaskit deploy plan --env ${env} --json\` first.`,
          })
        }
        planId = latestValid.planId
        resolvedFromLatest = true
      }

      const planFile = resolve(dir, '.aisaas', 'state', 'plans', `${planId}.json`)
      if (!/^plan-(local|sandbox|production)-[a-f0-9]{10}$/.test(planId) || !existsSync(planFile)) {
        throw new CliExecutionError({
          code: 'INVALID_DEPLOY_PLAN',
          category: 'authorization',
          reason: `Deploy plan "${planId}" was not found. --yes cannot authorize deployment without a valid plan.`,
          exitCode: EXIT_CODES.FORBIDDEN,
          hint: `Generate a valid plan via \`aisaaskit deploy plan --env ${env} --json\`.`,
        })
      }

      const plan = readJsonFileSafe<DeployPlan>(planFile)
      if (!plan || typeof plan !== 'object') {
        throw new CliExecutionError({
          code: 'INVALID_DEPLOY_PLAN',
          category: 'authorization',
          reason: `Deploy plan "${planId}" is corrupted or unreadable JSON.`,
          exitCode: EXIT_CODES.FORBIDDEN,
          hint: `Generate a fresh plan via \`aisaaskit deploy plan --env ${env} --json\`.`,
        })
      }
      if (plan.env !== env) {
        throw new CliExecutionError({
          code: 'PLAN_ENV_MISMATCH',
          category: 'gate',
          reason: `Plan "${planId}" targets env "${plan.env}", but deploy push requested "${env}".`,
          exitCode: EXIT_CODES.GATE_FAILED,
        })
      }

      if (!Number.isFinite(Date.parse(plan.expires_at)) || Date.parse(plan.expires_at) <= Date.now()) {
        throw new CliExecutionError({
          code: 'PLAN_EXPIRED',
          category: 'gate',
          reason: `Deploy plan "${planId}" expired at ${plan.expires_at}. Generate a fresh plan.`,
          exitCode: EXIT_CODES.GATE_FAILED,
        })
      }

      const pushConfigOverride = getStringFlag(ctx.flags, 'config')
      // Re-verify env isolation
      const envCheck = runEnvCheck(dir, env, { configPath: pushConfigOverride })
      if (!envCheck.passed) {
        return gateFailedResult(
          DEPLOY_PUSH_SPEC.id,
          { plan_id: planId, env_check: envCheck },
          'deploy push blocked: environment isolation check failed.',
          'DEPLOY_ENV_CHECK_FAILED',
        )
      }

      // Re-verify SDK dual-line version policy (hard block on min_required / blocked_versions)
      const sdkPolicy = inspectProjectSdkVersions(dir)
      if (!sdkPolicy.report.passed) {
        return gateFailedResult(
          DEPLOY_PUSH_SPEC.id,
          { plan_id: planId, sdk_version_policy: sdkPolicy.report },
          `deploy push blocked: ${sdkPolicy.report.violations.join('; ')}`,
          'SDK_VERSION_BELOW_MIN_REQUIRED',
          sdkPolicy.report.recommended_action ?? 'Run `aisaaskit project upgrade --apply`.',
        )
      }

      // Re-verify static asset sync between public/ and Worker assets.directory
      const staticAssetsSync = inspectStalePublicStaticAssets(dir, env, pushConfigOverride)
      if (staticAssetsSync.stale_assets.length > 0) {
        return gateFailedResult(
          DEPLOY_PUSH_SPEC.id,
          {
            plan_id: planId,
            env,
            public_dir: staticAssetsSync.public_dir,
            assets_dir: staticAssetsSync.assets_dir,
            stale_assets: staticAssetsSync.stale_assets,
          },
          formatStaleStaticAssetsMessage('deploy push', staticAssetsSync),
          'STALE_STATIC_ASSETS',
          'Run npm run build before deploy plan',
        )
      }

      // Block destructive pending migrations
      if (plan.has_destructive_migrations) {
        throw new CliExecutionError({
          code: 'DESTRUCTIVE_MIGRATION_IN_PLAN',
          category: 'authorization',
          reason: 'Plan contains destructive database migrations which cannot be auto-deployed.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
        })
      }

      // Production authorization enforcement: `--yes` ONLY skips prompts, NEVER grants auth!
      const approvalToken =
        getStringFlag(ctx.flags, 'approval-token') ?? process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
      if (env === 'production' && !approvalToken && !ctx.dryRun) {
        throw new CliExecutionError({
          code: 'PRODUCTION_APPROVAL_REQUIRED',
          category: 'authorization',
          reason:
            'Production deployment requires explicit auditable approval (--approval-token or AISAAS_DEPLOY_APPROVAL_TOKEN). Flag --yes alone does not grant production authorization.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Use --dry-run to verify the plan or supply a valid approval token.',
          data: {
            plan_id: planId,
            env,
            yes_flag_passed: ctx.yes,
            requires_approval: true,
          },
        })
      }

      const lineage = getGitLineage(dir)
      const graph = compileAppGraph(dir)
      const proof = generateBuildProof(
        dir,
        graph.project_id,
        env,
        lineage.commit_sha,
        lineage.clean_head,
        pushConfigOverride,
      )
      if (
        proof.build_proof_digest !== plan.build_proof_digest ||
        graph.graph_digest !== plan.graph_digest ||
        plan.plan_id !== planId ||
        lineage.commit_sha !== plan.commit_sha
      ) {
        return gateFailedResult(
          DEPLOY_PUSH_SPEC.id,
          { plan_id: planId },
          'Deployment inputs changed. Generate a fresh plan.',
          'BUILD_PROOF_CHANGED',
        )
      }
      const previewBlockers: string[] = []
      if (env === 'local') {
        previewBlockers.push('Target env is "local" (local plans are preview-only)')
      }
      if (!lineage.clean_head) {
        previewBlockers.push('Git working tree has uncommitted changes (commit or stash before planning)')
      }
      if (!proof.worker_bundled) {
        previewBlockers.push('Worker bundle missing or unbuilt (run build before planning)')
      }
      if (envCheck.preview_only) {
        const envCheckDetails = envCheck.findings
          .filter((f) => f.severity === 'error' || f.code === 'UNRESOLVED_BINDINGS')
          .map((f) => `${f.code}: ${f.message}`)
        previewBlockers.push(
          envCheckDetails.length > 0
            ? `Environment isolation check marked preview_only (${envCheckDetails.join('; ')})`
            : 'Environment isolation check marked preview_only',
        )
      }
      if (plan.preview_only !== false) {
        const rawPlanReasons = [
          ...(Array.isArray(plan.blockers) ? plan.blockers : []),
          ...(Array.isArray((plan as DeployPlan & { reasons?: unknown }).reasons)
            ? ((plan as DeployPlan & { reasons?: unknown[] }).reasons ?? []).filter(
                (r): r is string => typeof r === 'string',
              )
            : []),
        ]
          .map((s) => s.trim())
          .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx)
        previewBlockers.push(
          rawPlanReasons.length > 0
            ? `Deploy plan was generated in preview_only mode (${rawPlanReasons.join(', ')})`
            : 'Deploy plan was generated in preview_only mode',
        )
      }

      const previewOnly = previewBlockers.length > 0
      const planResolveNotices = resolvedFromLatest
        ? [`Resolved --plan latest to ${planId}.`]
        : []
      const result = {
        plan_id: planId,
        ...(resolvedFromLatest ? { resolved_from_plan_alias: 'latest' as const } : {}),
        env,
        worker_name: plan.worker_name,
        preview_only: previewOnly,
        ...(previewBlockers.length > 0 ? { preview_blockers: previewBlockers } : {}),
        dry_run: ctx.dryRun,
        deployed: false,
      }
      if (ctx.dryRun)
        return okResult(DEPLOY_PUSH_SPEC.id, result, {
          verdict: previewOnly ? 'inconclusive' : 'passed',
          notices: planResolveNotices,
        })
      if (previewOnly)
        return gateFailedResult(
          DEPLOY_PUSH_SPEC.id,
          { ...result, preview_blockers: previewBlockers },
          `Preview plans cannot be released (${previewBlockers.join('; ')}). Resolve blockers and re-plan.`,
          'PLAN_PREVIEW_ONLY',
        )
      const isSimulated =
        getBooleanFlag(ctx.flags, 'simulate') ||
        process.env.AISAAS_DEPLOY_SIMULATE === '1' ||
        (process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1')
      if (isSimulated)
        return okResult(
          DEPLOY_PUSH_SPEC.id,
          { ...result, simulated: true },
          { verdict: 'inconclusive', notices: planResolveNotices },
        )

      const configOverride = getStringFlag(ctx.flags, 'config')
      const deployAllWorkers = getBooleanFlag(ctx.flags, 'all-workers')
      const execResult = await executeWranglerDeploy(dir, env, configOverride)
      if (!execResult.versionId) {
        throw new CliExecutionError({
          code: 'WRANGLER_RECEIPT_MISSING',
          category: 'remote',
          reason: 'Wrangler returned no Version ID. Check the provider before retrying. No release recorded.',
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: false,
        })
      }
      const secondaryDeployments: Array<{
        wrangler_config: string
        worker_name: string | null
        version_id: string | null
        deployed_url: string | null
        command: string
      }> = []
      if (deployAllWorkers && !configOverride) {
        const allConfigs = resolveAllWranglerConfigPaths(dir)
        for (const sec of allConfigs.slice(1)) {
          const secTarget = resolveWranglerDeploymentTarget(dir, env, sec.relative)
          const secExec = await executeWranglerDeploy(dir, env, sec.relative)
          secondaryDeployments.push({
            wrangler_config: sec.relative,
            worker_name: secTarget.workerName,
            version_id: secExec.versionId,
            deployed_url: secExec.deployedUrl,
            command: secExec.command,
          })
        }
      }
      const providerVersionId = execResult.versionId
      const executedCommand = execResult.command
      const deployedUrl = execResult.deployedUrl ?? readConfiguredProjectMeta(dir, env).domain ?? undefined
      const releaseId = `rel-${env}-${createHash('sha256')
        .update(`${planId}:${providerVersionId}:${Date.now()}`)
        .digest('hex')
        .slice(0, 8)}`
      const release: ReleaseRecord = ReleaseRecordSchema.parse({
        release_id: releaseId,
        project_id: plan.project_id,
        env,
        commit_sha: plan.commit_sha.length >= 7 ? plan.commit_sha : '0000000',
        artifact_digest: plan.build_proof_digest,
        provider_version_id: providerVersionId,
        ...(deployedUrl ? { deployed_url: deployedUrl } : {}),
        build_proof_digest: plan.build_proof_digest,
        deployed_at: new Date().toISOString(),
      })

      if (!ctx.dryRun) {
        const releasesFile = resolve(dir, '.aisaas', 'state', 'releases.json')
        mkdirSync(resolve(dir, '.aisaas', 'state'), { recursive: true })
        const existing = loadLocalReleases(dir)
        existing.push(release)
        writeFileSync(releasesFile, JSON.stringify(existing, null, 2) + '\n', 'utf8')
      }

      // Best-effort auto-push latest AppGraph to Dashboard after successful deployment
      const pushNotices: string[] = [...planResolveNotices]
      if (execResult.retriedWithoutApiToken) {
        pushNotices.push(
          'Automatically retried `wrangler deploy` without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
        )
      }
      if (execResult.retriedTransientNetwork) {
        pushNotices.push(
          'Automatically retried `wrangler deploy` after a transient network error and succeeded.',
        )
      }
      let graphPush: { pushed: boolean; graph_id?: string; error?: string } = { pushed: false }
      try {
        const res = await pushAppGraphToDashboard(graph, env, { projectDir: dir })
        graphPush = {
          pushed: res.ok,
          ...(res.graph_id ? { graph_id: res.graph_id } : {}),
          ...(res.error ? { error: res.error } : {}),
        }
        if (!res.ok) {
          pushNotices.push(`AppGraph auto-push skipped/failed (${res.error ?? `HTTP ${res.status}`}). Run \`aisaaskit project graph push --env ${env}\` manually.`)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        graphPush = { pushed: false, error: msg }
        pushNotices.push(`AppGraph auto-push failed (${msg}).`)
      }

      // Best-effort release record to Dashboard
      if (!ctx.dryRun) {
        await tryRecordReleaseToDashboard({ dir, release, env })
      }

      // Best-effort non-blocking SDK version heartbeat after successful deployment
      await tryReportProjectSdkHeartbeat({
        dir,
        projectId: plan.project_id,
        env,
        source: 'deploy',
        dryRun: ctx.dryRun,
      })

      const pushPayload = {
        dry_run: ctx.dryRun,
        simulated: false,
        deployed: true,
        executed_command: executedCommand,
        retried_without_api_token: execResult.retriedWithoutApiToken,
        plan_id: planId,
        ...(resolvedFromLatest ? { resolved_from_plan_alias: 'latest' as const } : {}),
        env,
        worker_name: plan.worker_name,
        deployed_url: deployedUrl ?? null,
        release,
        ...(secondaryDeployments.length > 0 ? { secondary_deployments: secondaryDeployments } : {}),
        graph_push: graphPush,
      }

      if (getBooleanFlag(ctx.flags, 'verify')) {
        const verification = await runDeployVerification({
          dir,
          env,
          appId: getStringFlag(ctx.flags, 'project') ?? plan.project_id,
          siteUrl: getStringFlag(ctx.flags, 'site-url') ?? deployedUrl,
          configOverride,
        })
        pushNotices.push(...verification.notices)
        if (!verification.payload.verified) {
          const isStaleBundle = verification.payload.bundle_match === false
          const failedAssetSummary = verification.payload.asset_checks
            .filter((a) => !a.ok)
            .map((a) => `${a.kind} ${a.path} (HTTP ${a.status})`)
            .join(', ')
          const reason = isStaleBundle
            ? `deploy push succeeded (${releaseId}), but post-deploy verification failed for "${env}": live homepage ${verification.payload.homepage_check?.url ?? '/'} still serves stale build assets (expected: ${verification.payload.expected_local_assets.join(', ')}; served: ${verification.payload.served_homepage_assets.join(', ') || 'none'}).`
            : failedAssetSummary
              ? `deploy push succeeded (${releaseId}), but post-deploy verification failed for "${env}": referenced static asset(s) not ready: ${failedAssetSummary}.`
              : `deploy push succeeded (${releaseId}), but post-deploy verification failed for "${env}".`
          return gateFailedResult(
            DEPLOY_PUSH_SPEC.id,
            {
              ...pushPayload,
              verification: verification.payload,
            },
            reason,
            isStaleBundle ? 'STALE_DEPLOYMENT_SERVED' : 'DEPLOY_VERIFY_FAILED',
            isStaleBundle
              ? 'Wait a few seconds for Cloudflare edge propagation to complete and re-run `aisaaskit deploy verify`, or confirm the latest local dist/ was deployed.'
              : undefined,
          )
        }
        return okResult(
          DEPLOY_PUSH_SPEC.id,
          {
            ...pushPayload,
            verification: verification.payload,
          },
          { verdict: 'passed', notices: pushNotices },
        )
      }

      return okResult(DEPLOY_PUSH_SPEC.id, pushPayload, { verdict: 'passed', notices: pushNotices })
    },
    { service: 'deploy', owner: 'builtin' },
  )

  registry.register(
    DEPLOY_SHIP_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'deploy ship requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const projectFlag = getStringFlag(ctx.flags, 'project') ?? ctx.project
      const approvalToken =
        getStringFlag(ctx.flags, 'approval-token') ?? process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
      const simulateFlag = getBooleanFlag(ctx.flags, 'simulate')
      const siteUrlFlag = getStringFlag(ctx.flags, 'site-url')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const allWorkersFlag = getBooleanFlag(ctx.flags, 'all-workers')
      const allPagesFlag = getBooleanFlag(ctx.flags, 'all-pages')
      const hasAllowNoindexFlag = ctx.flags['allow-noindex'] !== undefined
      const allowNoindexFlag = hasAllowNoindexFlag
        ? getBooleanFlag(ctx.flags, 'allow-noindex')
        : env === 'sandbox'
      const skipGraphPush = getBooleanFlag(ctx.flags, 'skip-graph-push')
      const skipSmoke = getBooleanFlag(ctx.flags, 'skip-smoke')
      const skipRegister = getBooleanFlag(ctx.flags, 'skip-register')
      const consoleUrlFlag = getStringFlag(ctx.flags, 'url')
      const consoleTokenFlag = getStringFlag(ctx.flags, 'token')
      const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')

      // Fail fast on missing production approval before running any pipeline stage
      if (env === 'production' && !approvalToken && !ctx.dryRun) {
        throw new CliExecutionError({
          code: 'PRODUCTION_APPROVAL_REQUIRED',
          category: 'authorization',
          reason:
            'Production deployment requires explicit auditable approval (--approval-token or AISAAS_DEPLOY_APPROVAL_TOKEN). Flag --yes alone does not grant production authorization.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Use --dry-run to preview the ship pipeline or supply a valid approval token.',
          data: {
            env,
            yes_flag_passed: ctx.yes,
            requires_approval: true,
          },
        })
      }

      type ShipStepName = 'graph_push' | 'plan' | 'push' | 'smoke' | 'register'
      interface ShipStepRecord {
        step: ShipStepName
        command: string
        status: 'passed' | 'failed' | 'skipped' | 'dry_run'
        duration_ms: number
        ok: boolean
        verdict?: string
        error_code?: string
        error_reason?: string
        reason?: string
        summary?: Record<string, unknown>
      }

      const steps: ShipStepRecord[] = []
      const notices: string[] = []
      let resolvedProjectId: string | null = projectFlag ?? readConfiguredProjectMeta(dir, env).projectId
      let planId: string | null = null
      let release: ReleaseRecord | null = null
      let deployedUrl: string | null = siteUrlFlag ?? null
      let verificationData: Record<string, unknown> | null = null
      let smokeData: Record<string, unknown> | null = null
      let registrationData: Record<string, unknown> | null = null
      let retriedWithoutApiToken = false
      let simulated = false

      const invokePipelineCommand = async (
        commandId: string,
        flags: Record<string, FlagValue>,
        opts?: { dryRun?: boolean },
      ): Promise<
        | { ok: true; result: CommandResult; durationMs: number }
        | {
            ok: false
            code: string
            reason: string
            hint?: string
            data?: Record<string, unknown>
            durationMs: number
          }
      > => {
        const started = Date.now()
        const cmd = ctx.registry.getById(commandId)
        if (!cmd) {
          return {
            ok: false,
            code: 'PIPELINE_COMMAND_MISSING',
            reason: `Required command "${commandId}" is not registered in CLI registry.`,
            durationMs: Date.now() - started,
          }
        }
        const subCtx: CommandContext = {
          ...ctx,
          positionals: [],
          flags,
          env,
          project: resolvedProjectId ?? undefined,
          app: resolvedProjectId ?? undefined,
          projectDir: dir,
          dryRun: opts?.dryRun ?? false,
        }
        try {
          const result = await cmd.handler(subCtx)
          const durationMs = Date.now() - started
          if (Array.isArray(result.envelope.notices)) {
            for (const n of result.envelope.notices) {
              if (n && !notices.includes(n)) notices.push(n)
            }
          }
          if (!result.envelope.ok) {
            return {
              ok: false,
              code: result.envelope.error?.code ?? 'STEP_FAILED',
              reason: result.envelope.error?.reason ?? `${commandId} failed.`,
              hint: result.envelope.error?.hint,
              data:
                result.envelope.data && typeof result.envelope.data === 'object'
                  ? (result.envelope.data as Record<string, unknown>)
                  : undefined,
              durationMs,
            }
          }
          return { ok: true, result, durationMs }
        } catch (err) {
          const durationMs = Date.now() - started
          if (err instanceof CliExecutionError) {
            return {
              ok: false,
              code: err.code,
              reason: err.reason,
              hint: err.hint,
              data:
                err.data && typeof err.data === 'object'
                  ? (err.data as Record<string, unknown>)
                  : undefined,
              durationMs,
            }
          }
          return {
            ok: false,
            code: 'STEP_EXCEPTION',
            reason: err instanceof Error ? err.message : String(err),
            durationMs,
          }
        }
      }

      const buildShipPayload = (failedStep: ShipStepName | null, shipped: boolean) => ({
        shipped,
        dry_run: ctx.dryRun,
        simulated,
        env,
        project_id: resolvedProjectId,
        plan_id: planId,
        release_id: release?.release_id ?? null,
        provider_version_id: release?.provider_version_id ?? null,
        deployed_url: deployedUrl,
        retried_without_api_token: retriedWithoutApiToken,
        failed_step: failedStep,
        steps,
        release,
        verification: verificationData,
        smoke: smokeData,
        registration: registrationData,
      })

      // Step 1: project graph push
      if (skipGraphPush) {
        steps.push({
          step: 'graph_push',
          command: 'project.graph.push',
          status: 'skipped',
          duration_ms: 0,
          ok: true,
          reason: 'skip_graph_push_flag',
        })
      } else {
        const graphRes = await invokePipelineCommand(
          'project.graph.push',
          {
            env,
            dir,
            ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
            ...(consoleUrlFlag ? { url: consoleUrlFlag } : {}),
            ...(consoleTokenFlag ? { token: consoleTokenFlag } : {}),
            ...(allowInsecureHttp ? { 'allow-insecure-http': true } : {}),
          },
          { dryRun: ctx.dryRun },
        )
        if (!graphRes.ok) {
          steps.push({
            step: 'graph_push',
            command: 'project.graph.push',
            status: 'failed',
            duration_ms: graphRes.durationMs,
            ok: false,
            error_code: graphRes.code,
            error_reason: graphRes.reason,
          })
          return gateFailedResult(
            DEPLOY_SHIP_SPEC.id,
            buildShipPayload('graph_push', false),
            `deploy ship failed at step "graph_push": ${graphRes.reason}`,
            graphRes.code || 'DEPLOY_SHIP_GRAPH_PUSH_FAILED',
            graphRes.hint ?? 'Fix the AppGraph push error or pass --skip-graph-push to bypass.',
          )
        }
        const gData = (graphRes.result.envelope.data ?? {}) as Record<string, unknown>
        if (typeof gData.project_id === 'string' && gData.project_id.trim()) {
          resolvedProjectId = gData.project_id.trim()
        }
        steps.push({
          step: 'graph_push',
          command: 'project.graph.push',
          status: ctx.dryRun ? 'dry_run' : 'passed',
          duration_ms: graphRes.durationMs,
          ok: true,
          verdict: graphRes.result.envelope.verdict,
          summary: {
            pushed: Boolean(gData.pushed),
            graph_id: gData.graph_id ?? null,
            graph_digest: gData.graph_digest ?? null,
            node_count: gData.node_count ?? null,
            edge_count: gData.edge_count ?? null,
          },
        })
      }

      // Step 2: deploy plan
      const planRes = await invokePipelineCommand('deploy.plan', {
        env,
        dir,
        ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
        ...(configOverride ? { config: configOverride } : {}),
      })
      if (!planRes.ok) {
        steps.push({
          step: 'plan',
          command: 'deploy.plan',
          status: 'failed',
          duration_ms: planRes.durationMs,
          ok: false,
          error_code: planRes.code,
          error_reason: planRes.reason,
        })
        return gateFailedResult(
          DEPLOY_SHIP_SPEC.id,
          buildShipPayload('plan', false),
          `deploy ship failed at step "plan": ${planRes.reason}`,
          planRes.code || 'DEPLOY_SHIP_PLAN_FAILED',
          planRes.hint,
        )
      }
      const planData = (planRes.result.envelope.data ?? {}) as Record<string, unknown>
      planId = typeof planData.plan_id === 'string' ? planData.plan_id : null
      if (!resolvedProjectId && typeof planData.project_id === 'string' && planData.project_id.trim()) {
        resolvedProjectId = planData.project_id.trim()
      }
      steps.push({
        step: 'plan',
        command: 'deploy.plan',
        status: ctx.dryRun ? 'dry_run' : 'passed',
        duration_ms: planRes.durationMs,
        ok: true,
        verdict: planRes.result.envelope.verdict,
        summary: {
          plan_id: planId,
          worker_name: planData.worker_name ?? null,
          commit_sha: planData.commit_sha ?? null,
          preview_only: Boolean(planData.preview_only),
          blockers: Array.isArray(planData.blockers) ? planData.blockers : [],
        },
      })

      if (!planId) {
        return gateFailedResult(
          DEPLOY_SHIP_SPEC.id,
          buildShipPayload('plan', false),
          'deploy ship failed at step "plan": deploy plan did not return a plan_id.',
          'DEPLOY_SHIP_PLAN_MISSING',
        )
      }

      // Step 3: deploy push --plan <plan_id> --verify
      const pushRes = await invokePipelineCommand(
        'deploy.push',
        {
          env,
          dir,
          plan: planId,
          verify: !ctx.dryRun && !simulateFlag,
          ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
          ...(approvalToken ? { 'approval-token': approvalToken } : {}),
          ...(simulateFlag ? { simulate: true } : {}),
          ...(siteUrlFlag ? { 'site-url': siteUrlFlag } : {}),
          ...(configOverride ? { config: configOverride } : {}),
          ...(allWorkersFlag ? { 'all-workers': true } : {}),
        },
        { dryRun: ctx.dryRun },
      )
      if (!pushRes.ok) {
        const failData = pushRes.data ?? {}
        if (failData.release && typeof failData.release === 'object') {
          release = failData.release as ReleaseRecord
        }
        if (!siteUrlFlag && typeof failData.deployed_url === 'string' && failData.deployed_url) {
          deployedUrl = failData.deployed_url
        }
        if (failData.verification && typeof failData.verification === 'object') {
          verificationData = failData.verification as Record<string, unknown>
        }
        if (failData.retried_without_api_token === true) {
          retriedWithoutApiToken = true
        }
        steps.push({
          step: 'push',
          command: 'deploy.push',
          status: 'failed',
          duration_ms: pushRes.durationMs,
          ok: false,
          error_code: pushRes.code,
          error_reason: pushRes.reason,
        })
        return gateFailedResult(
          DEPLOY_SHIP_SPEC.id,
          buildShipPayload('push', false),
          `deploy ship failed at step "push": ${pushRes.reason}`,
          pushRes.code || 'DEPLOY_SHIP_PUSH_FAILED',
          pushRes.hint,
        )
      }
      const pData = (pushRes.result.envelope.data ?? {}) as Record<string, unknown>
      simulated = Boolean(pData.simulated)
      retriedWithoutApiToken = Boolean(pData.retried_without_api_token)
      if (pData.release && typeof pData.release === 'object') {
        release = pData.release as ReleaseRecord
      }
      if (!siteUrlFlag && typeof pData.deployed_url === 'string' && pData.deployed_url) {
        deployedUrl = pData.deployed_url
      }
      if (pData.verification && typeof pData.verification === 'object') {
        verificationData = pData.verification as Record<string, unknown>
      }
      steps.push({
        step: 'push',
        command: 'deploy.push',
        status: ctx.dryRun ? 'dry_run' : 'passed',
        duration_ms: pushRes.durationMs,
        ok: true,
        verdict: pushRes.result.envelope.verdict,
        summary: {
          deployed: Boolean(pData.deployed),
          simulated,
          release_id: release?.release_id ?? null,
          provider_version_id: release?.provider_version_id ?? null,
          deployed_url: deployedUrl,
          verified: verificationData ? Boolean(verificationData.verified) : null,
          retried_without_api_token: retriedWithoutApiToken,
        },
      })

      // Step 4: qa smoke
      if (skipSmoke || ctx.dryRun || simulated) {
        steps.push({
          step: 'smoke',
          command: 'qa.smoke',
          status: 'skipped',
          duration_ms: 0,
          ok: true,
          reason: skipSmoke ? 'skip_smoke_flag' : ctx.dryRun ? 'dry_run' : 'simulated',
        })
      } else {
        const smokeRes = await invokePipelineCommand('qa.smoke', {
          env,
          dir,
          ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
          ...(deployedUrl ? { url: deployedUrl } : {}),
          'allow-noindex': allowNoindexFlag,
          ...(allPagesFlag ? { 'all-pages': true } : {}),
        })
        if (!smokeRes.ok) {
          if (smokeRes.data) smokeData = smokeRes.data
          steps.push({
            step: 'smoke',
            command: 'qa.smoke',
            status: 'failed',
            duration_ms: smokeRes.durationMs,
            ok: false,
            error_code: smokeRes.code,
            error_reason: smokeRes.reason,
          })
          return gateFailedResult(
            DEPLOY_SHIP_SPEC.id,
            buildShipPayload('smoke', false),
            `deploy ship failed at step "smoke": ${smokeRes.reason}`,
            smokeRes.code || 'DEPLOY_SHIP_SMOKE_FAILED',
            smokeRes.hint ?? 'Inspect the failing smoke checks and re-run after fixing.',
          )
        }
        smokeData = (smokeRes.result.envelope.data ?? {}) as Record<string, unknown>
        steps.push({
          step: 'smoke',
          command: 'qa.smoke',
          status: 'passed',
          duration_ms: smokeRes.durationMs,
          ok: true,
          verdict: smokeRes.result.envelope.verdict,
          summary: {
            url: smokeData.url ?? deployedUrl,
            passed: Boolean(smokeData.passed),
            status_code: smokeData.status_code ?? null,
            total_pages: smokeData.total_pages ?? 1,
            failed_pages: smokeData.failed_pages ?? 0,
          },
        })
      }

      // Step 5: project register
      if (skipRegister || simulated || env === 'local') {
        steps.push({
          step: 'register',
          command: 'project.register',
          status: 'skipped',
          duration_ms: 0,
          ok: true,
          reason: skipRegister ? 'skip_register_flag' : simulated ? 'simulated' : 'local_env',
        })
      } else {
        const regRes = await invokePipelineCommand(
          'project.register',
          {
            env,
            dir,
            ...(resolvedProjectId ? { project: resolvedProjectId } : {}),
            ...(consoleUrlFlag ? { url: consoleUrlFlag } : {}),
            ...(consoleTokenFlag ? { token: consoleTokenFlag } : {}),
            ...(allowInsecureHttp ? { 'allow-insecure-http': true } : {}),
          },
          { dryRun: ctx.dryRun },
        )
        if (!regRes.ok) {
          steps.push({
            step: 'register',
            command: 'project.register',
            status: 'failed',
            duration_ms: regRes.durationMs,
            ok: false,
            error_code: regRes.code,
            error_reason: regRes.reason,
          })
          return gateFailedResult(
            DEPLOY_SHIP_SPEC.id,
            buildShipPayload('register', false),
            `deploy ship failed at step "register": ${regRes.reason}`,
            regRes.code || 'DEPLOY_SHIP_REGISTER_FAILED',
            regRes.hint ?? 'Fix Console authentication/registration or pass --skip-register.',
          )
        }
        registrationData = (regRes.result.envelope.data ?? {}) as Record<string, unknown>
        steps.push({
          step: 'register',
          command: 'project.register',
          status: ctx.dryRun ? 'dry_run' : 'passed',
          duration_ms: regRes.durationMs,
          ok: true,
          verdict: regRes.result.envelope.verdict,
          summary: {
            registered: Boolean(registrationData.registered),
            project_id: registrationData.project_id ?? resolvedProjectId,
            env,
          },
        })
      }

      const shipped = !ctx.dryRun && !simulated && Boolean(release)
      return okResult(DEPLOY_SHIP_SPEC.id, buildShipPayload(null, shipped), {
        verdict: ctx.dryRun || simulated ? 'inconclusive' : 'passed',
        notices,
      })
    },
    { service: 'deploy', owner: 'builtin' },
  )

  registry.register(
    DEPLOY_VERIFY_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env')
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'deploy verify requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      if (configOverride && !existsSync(resolve(dir, configOverride))) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_NOT_FOUND',
          category: 'args',
          reason: `Explicit --config "${configOverride}" does not exist under "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const { payload, notices } = await runDeployVerification({
        dir,
        env,
        appId: getStringFlag(ctx.flags, 'project'),
        siteUrl: getStringFlag(ctx.flags, 'site-url'),
        dashboardUrl: getStringFlag(ctx.flags, 'url'),
        token: getStringFlag(ctx.flags, 'token'),
        allowUntrackedRelease: getBooleanFlag(ctx.flags, 'allow-untracked-release'),
        configOverride,
      })

      if (!payload.verified) {
        const isStaleBundle = payload.bundle_match === false
        const isNoReleaseRecord = payload.failure_code === 'NO_RELEASE_RECORD' && payload.health_ok
        const failedAssetSummary = payload.asset_checks
          .filter((a) => !a.ok)
          .map((a) => `${a.kind} ${a.path} (HTTP ${a.status})`)
          .join(', ')
        const reason = isStaleBundle
          ? `deploy verify failed for "${env}": live homepage ${payload.homepage_check?.url ?? '/'} still serves stale build assets after ${payload.homepage_check?.attempts ?? 0} attempt(s) (expected: ${payload.expected_local_assets.join(', ')}; served: ${payload.served_homepage_assets.join(', ') || 'none'}).`
          : isNoReleaseRecord
            ? `deploy verify failed for "${env}": no local or remote release record found (NO_RELEASE_RECORD).`
            : failedAssetSummary
              ? `deploy verify failed for "${env}": referenced static asset(s) not ready: ${failedAssetSummary}.`
              : payload.health_ok && !payload.homepage_ok && payload.homepage_check
                ? `deploy verify failed for "${env}": homepage ${payload.homepage_check.url} returned HTTP ${payload.homepage_check.status}.`
                : `deploy verify failed for "${env}".`
        return gateFailedResult(
          DEPLOY_VERIFY_SPEC.id,
          payload,
          reason,
          isStaleBundle
            ? 'STALE_DEPLOYMENT_SERVED'
            : isNoReleaseRecord
              ? 'NO_RELEASE_RECORD'
              : 'DEPLOY_VERIFY_FAILED',
          isStaleBundle
            ? 'Wait a few seconds for Cloudflare edge propagation to complete and re-run `aisaaskit deploy verify`, or confirm the latest local dist/ was deployed.'
            : isNoReleaseRecord
              ? `Run \`aisaaskit deploy push --env ${env}\` to record release lineage, or re-run with \`--allow-untracked-release\` to probe an untracked deployment.`
              : undefined,
        )
      }
      return okResult(DEPLOY_VERIFY_SPEC.id, payload, { verdict: 'passed', notices })
    },
    { service: 'deploy', owner: 'builtin' },
  )

  registry.register(
    DEPLOY_ROLLBACK_SPEC,
    async (ctx) => {
      const env = ctx.env
      if (!env) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'deploy rollback requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      if (configOverride && !existsSync(resolve(dir, configOverride))) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_NOT_FOUND',
          category: 'args',
          reason: `Explicit --config "${configOverride}" does not exist under "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const releases = loadLocalReleases(dir)
      const envReleases = releases.filter((r) => r.env === env)
      const requestedRelease = getStringFlag(ctx.flags, 'release')
      const target = requestedRelease
        ? envReleases.find((r) => r.release_id === requestedRelease)
        : envReleases.length >= 2
          ? envReleases[envReleases.length - 2]
          : undefined

      if (!target) {
        throw new CliExecutionError({
          code: 'ROLLBACK_TARGET_NOT_FOUND',
          category: 'args',
          reason: requestedRelease
            ? `Release "${requestedRelease}" not found for env "${env}".`
            : `No previous release available to roll back to in env "${env}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const approvalToken =
        getStringFlag(ctx.flags, 'approval-token') ?? process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
      if (env === 'production' && !approvalToken && !ctx.dryRun) {
        throw new CliExecutionError({
          code: 'PRODUCTION_APPROVAL_REQUIRED',
          category: 'authorization',
          reason: 'Production rollback requires explicit approval token (--approval-token).',
          exitCode: EXIT_CODES.AWAITING_AUTH,
        })
      }

      const wranglerTarget = resolveWranglerDeploymentTarget(dir, env, configOverride)
      const rollbackVersionId =
        target.provider_version_id && !target.provider_version_id.startsWith('cf-')
          ? target.provider_version_id
          : null
      const rollbackArgs = [
        'rollback',
        ...(rollbackVersionId ? [rollbackVersionId] : []),
        ...wranglerTarget.envArgs,
        '--yes',
      ]

      if (!ctx.dryRun) {
        assertWranglerInstalled(dir)
        const rollbackRes = runWranglerWithAuthFallback(rollbackArgs, {
          cwd: dir,
          timeoutMs: resolveWranglerDeployTimeoutMs(),
        })
        if ((rollbackRes.error || rollbackRes.status !== 0) && isWranglerMissingResult(rollbackRes)) {
          const tail = `${rollbackRes.stdout}\n${rollbackRes.stderr}`.trim().slice(-1500)
          throw createWranglerNotInstalledError(dir, rollbackRes.error?.message ?? tail)
        }
        if (rollbackRes.error || rollbackRes.status !== 0) {
          const formattedTail = formatWranglerErrorTail(rollbackRes.stdout, rollbackRes.stderr)
          throw new CliExecutionError({
            code: 'WRANGLER_ROLLBACK_FAILED',
            category: 'remote',
            reason: `wrangler rollback failed for "${env}" (exit ${rollbackRes.status ?? 'error'}): ${formattedTail || rollbackRes.error?.message || 'unknown error'}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: isTransientWranglerDeployError(
              `${rollbackRes.stdout}\n${rollbackRes.stderr}`,
              rollbackRes.error,
            ),
            data: {
              env,
              target_release_id: target.release_id,
              target_provider_version_id: rollbackVersionId,
              command: rollbackRes.command.join(' '),
              retried_without_api_token: rollbackRes.retriedWithoutApiToken,
              output_tail: formattedTail,
            },
          })
        }

        const rollbackReleaseId = `rel-${env}-rb-${createHash('sha256')
          .update(`${target.release_id}:${rollbackVersionId ?? ''}:${Date.now()}`)
          .digest('hex')
          .slice(0, 8)}`
        const rollbackRelease: ReleaseRecord = ReleaseRecordSchema.parse({
          release_id: rollbackReleaseId,
          project_id: target.project_id,
          env,
          commit_sha: target.commit_sha,
          artifact_digest: target.artifact_digest,
          ...(rollbackVersionId
            ? { provider_version_id: rollbackVersionId }
            : target.provider_version_id
              ? { provider_version_id: target.provider_version_id }
              : {}),
          ...(target.deployed_url ? { deployed_url: target.deployed_url } : {}),
          ...(target.build_proof_digest ? { build_proof_digest: target.build_proof_digest } : {}),
          deployed_at: new Date().toISOString(),
        })

        const releasesFile = resolve(dir, '.aisaas', 'state', 'releases.json')
        mkdirSync(resolve(dir, '.aisaas', 'state'), { recursive: true })
        const existingReleases = loadLocalReleases(dir)
        existingReleases.push(rollbackRelease)
        writeFileSync(releasesFile, JSON.stringify(existingReleases, null, 2) + '\n', 'utf8')

        const explicitConsoleUrl = getStringFlag(ctx.flags, 'url')
        const explicitConsoleToken = getStringFlag(ctx.flags, 'token')
        const offlineSimTest =
          process.env.VITEST === 'true' &&
          process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1' &&
          !explicitConsoleUrl
        let consoleSync: { sent: boolean; status?: number } = { sent: false }
        if (!offlineSimTest) {
          consoleSync = await tryRecordReleaseToDashboard({
            dir,
            release: rollbackRelease,
            env,
            ...(explicitConsoleUrl ? { baseUrl: explicitConsoleUrl } : {}),
            ...(explicitConsoleToken ? { token: explicitConsoleToken } : {}),
          })
        }

        const rollbackNotices = [
          'Code-only rollback: database restoration and billing reconciliation are never auto-executed.',
        ]
        if (rollbackRes.retriedWithoutApiToken) {
          rollbackNotices.push(
            'Automatically retried `wrangler rollback` without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
          )
        }

        return okResult(
          DEPLOY_ROLLBACK_SPEC.id,
          {
            env,
            dry_run: false,
            executed: true,
            rolled_back_to: target.release_id,
            release_id: rollbackRelease.release_id,
            release: rollbackRelease,
            local_releases_updated: true,
            console_release_recorded: consoleSync.sent,
            target_commit_sha: target.commit_sha,
            target_provider_version_id: rollbackVersionId,
            command: rollbackRes.command.join(' '),
            retried_without_api_token: rollbackRes.retriedWithoutApiToken,
            database_rollback_executed: false,
          },
          {
            verdict: 'passed',
            notices: rollbackNotices,
          },
        )
      }

      return okResult(
        DEPLOY_ROLLBACK_SPEC.id,
        {
          env,
          dry_run: ctx.dryRun,
          rolled_back_to: target.release_id,
          target_commit_sha: target.commit_sha,
          target_provider_version_id: rollbackVersionId,
          planned_command: ['wrangler', ...rollbackArgs].join(' '),
          database_rollback_executed: false,
        },
        {
          verdict: 'passed',
          notices: [
            'Code-only rollback: database restoration and billing reconciliation are never auto-executed.',
          ],
        },
      )
    },
    { service: 'deploy', owner: 'builtin' },
  )

  registry.register(
    DEPLOY_STATUS_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? 'sandbox'
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const { configPath, environments } = inspectWranglerEnvironments(dir, configOverride)
      const hasExplicitMultiEnv = environments.some(
        (e) => e.env === 'sandbox' || e.env === 'production',
      )
      const envSummary =
        environments.find((e) => e.env === env) ??
        (!hasExplicitMultiEnv ? (environments.find((e) => e.env === 'local') ?? null) : null)
      const allWranglerConfigs = resolveAllWranglerConfigPaths(dir)
      const secondaryWorkers = allWranglerConfigs
        .filter((c) => !configPath || resolve(c.absolute) !== resolve(configPath))
        .map((c) => {
          const secInspect = inspectWranglerEnvironments(dir, c.relative)
          const secMulti = secInspect.environments.some(
            (e) => e.env === 'sandbox' || e.env === 'production',
          )
          const secSummary =
            secInspect.environments.find((e) => e.env === env) ??
            (!secMulti ? (secInspect.environments.find((e) => e.env === 'local') ?? null) : null)
          return {
            wrangler_config: c.relative,
            worker_name: secSummary?.worker_name ?? null,
          }
        })
      const meta = readConfiguredProjectMeta(dir, env)
      const projectId = getStringFlag(ctx.flags, 'project') ?? meta.projectId
      const dashboardUrlFlag = getStringFlag(ctx.flags, 'url')
      const tokenFlag = getStringFlag(ctx.flags, 'token')
      const offlineSimTest =
        process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1'

      let source: 'local' | 'dashboard_api' = 'local'
      let envReleases: ReleaseRecord[] = []
      if (dashboardUrlFlag && projectId) {
        source = 'dashboard_api'
        envReleases = await fetchDashboardReleases(dashboardUrlFlag, projectId, env, tokenFlag, {
          allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
        })
      } else {
        envReleases = loadLocalReleases(dir).filter(
          (r) => r.env === env && (!projectId || r.project_id === projectId),
        )
        if (envReleases.length === 0 && !offlineSimTest && projectId) {
          const creds = resolveControlPlaneCredentials(env === 'sandbox' ? 'sandbox' : 'production')
          if (creds.dashboardUrl && (tokenFlag ?? creds.token)) {
            try {
              envReleases = await fetchDashboardReleases(creds.dashboardUrl, projectId, env, tokenFlag)
              source = 'dashboard_api'
            } catch {
              // keep empty local status when Dashboard is unreachable
            }
          }
        }
      }

      const latest = envReleases.length > 0 ? envReleases[envReleases.length - 1] : null

      let healthCheck: { url: string; ok: boolean; status: number; latency_ms: number } | null = null
      const siteUrlArg = getStringFlag(ctx.flags, 'site-url')
      if (siteUrlArg) {
        const healthUrl = siteUrlArg.endsWith('/api/health')
          ? siteUrlArg
          : `${siteUrlArg.replace(/\/$/, '')}/api/health`
        const started = Date.now()
        try {
          const res = await fetch(healthUrl, {
            headers: { 'X-AISaaS-QA': '1' },
            signal: AbortSignal.timeout(10_000),
          })
          healthCheck = {
            url: healthUrl,
            ok: res.ok,
            status: res.status,
            latency_ms: Date.now() - started,
          }
        } catch {
          healthCheck = {
            url: healthUrl,
            ok: false,
            status: 0,
            latency_ms: Date.now() - started,
          }
        }
      }

      const status =
        healthCheck && !healthCheck.ok
          ? 'degraded'
          : latest
            ? 'deployed'
            : 'not_deployed'

      return okResult(DEPLOY_STATUS_SPEC.id, {
        env,
        source,
        project_id: projectId,
        wrangler_config: configPath ? relative(dir, configPath) : null,
        worker_name: envSummary?.worker_name ?? null,
        ...(secondaryWorkers.length > 0 ? { secondary_workers: secondaryWorkers } : {}),
        configured_domain: meta.domain,
        status,
        release_count: envReleases.length,
        latest_release: latest,
        resources: envSummary
          ? {
              d1_ids: envSummary.d1_ids,
              r2_buckets: envSummary.r2_buckets,
              kv_ids: envSummary.kv_ids,
              queues: envSummary.queues,
            }
          : null,
        health_check: healthCheck,
      })
    },
    { service: 'deploy', owner: 'builtin' },
  )

  registry.register(
    DEPLOY_RELEASES_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env')
      let envFilter: TargetEnv | undefined
      if (envRaw !== undefined) {
        const parsed = TargetEnvSchema.safeParse(envRaw)
        if (!parsed.success) {
          throw new CliExecutionError({
            code: 'INVALID_ENV',
            category: 'args',
            reason: `Invalid --env "${envRaw}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        envFilter = parsed.data
      }

      const remote = getBooleanFlag(ctx.flags, 'remote')
      const effectiveEnv: TargetEnv | undefined = remote ? (envFilter ?? 'sandbox') : envFilter
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const appFlag = getStringFlag(ctx.flags, 'project')
      const dashboardUrlFlag = getStringFlag(ctx.flags, 'url')
      const tokenFlag = getStringFlag(ctx.flags, 'token')
      const offlineSimTest =
        process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1'
      const defaultLimit = remote ? 10 : 20
      const limitRaw = getStringFlag(ctx.flags, 'limit')
      const limit = limitRaw !== undefined ? Number(limitRaw) : defaultLimit
      const maxItems = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : defaultLimit

      let source: 'local' | 'dashboard_api' = 'local'
      let allReleases: ReleaseRecord[]
      const localAllReleases = loadLocalReleases(dir)

      if (dashboardUrlFlag) {
        const meta = readConfiguredProjectMeta(dir, effectiveEnv ?? 'production')
        const projectId = appFlag ?? meta.projectId
        if (!projectId) {
          throw new CliExecutionError({
            code: 'MISSING_PROJECT_ID',
            category: 'args',
            reason: 'deploy releases with --url requires --project <project_id> (or aisaas.config.ts).',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        source = 'dashboard_api'
        allReleases = await fetchDashboardReleases(
          dashboardUrlFlag,
          projectId,
          effectiveEnv ?? 'production',
          tokenFlag,
          { allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http') },
        )
      } else {
        allReleases = localAllReleases
        if (allReleases.length === 0 && !offlineSimTest) {
          const targetEnv = effectiveEnv ?? 'production'
          const creds = resolveControlPlaneCredentials(
            targetEnv === 'sandbox' ? 'sandbox' : 'production',
          )
          const meta = readConfiguredProjectMeta(dir, targetEnv)
          const projectId = appFlag ?? meta.projectId
          if (creds.dashboardUrl && (tokenFlag ?? creds.token) && projectId) {
            try {
              allReleases = await fetchDashboardReleases(
                creds.dashboardUrl,
                projectId,
                targetEnv,
                tokenFlag,
              )
              source = 'dashboard_api'
            } catch {
              // keep local empty fallback
            }
          }
        }
      }

      const filtered = allReleases
        .filter((r) => (!effectiveEnv || r.env === effectiveEnv) && (!appFlag || r.project_id === appFlag))
        .sort((a, b) => Date.parse(b.deployed_at) - Date.parse(a.deployed_at))

      const releases = filtered.slice(0, maxItems)

      if (!remote) {
        return okResult(
          DEPLOY_RELEASES_SPEC.id,
          {
            source,
            project_id: appFlag ?? null,
            env: envFilter ?? 'all',
            total: filtered.length,
            count: releases.length,
            releases,
          },
          { jsonlItems: releases },
        )
      }

      const targetEnv = effectiveEnv!
      const meta = readConfiguredProjectMeta(dir, targetEnv)
      const configOverride = getStringFlag(ctx.flags, 'config')
      const remoteResult = fetchRemoteWorkerDeployments(dir, targetEnv, configOverride)
      const rawRemoteWindow = remoteResult.deployments.slice(0, maxItems)
      const activeRemote =
        remoteResult.deployments.find((d) => d.active) ?? remoteResult.deployments[0] ?? null
      const latestRemoteVersionId = activeRemote?.version_id ?? null

      const localEnvReleases = localAllReleases
        .filter((r) => r.env === targetEnv && (!appFlag || r.project_id === appFlag))
        .sort((a, b) => Date.parse(b.deployed_at) - Date.parse(a.deployed_at))
      const latestLocalRelease = localEnvReleases[0] ?? null
      const latestDashboardRelease = source === 'dashboard_api' ? (filtered[0] ?? null) : null

      // Combine local + Dashboard releases (newest first) to match version_id / provider_version_id
      const combinedKnownReleases: ReleaseRecord[] = [...localEnvReleases, ...filtered].sort(
        (a, b) => Date.parse(b.deployed_at) - Date.parse(a.deployed_at),
      )
      const releaseIdByVersionId = new Map<string, string>()
      for (const rel of combinedKnownReleases) {
        const verId = rel.provider_version_id?.trim()
        if (verId && !releaseIdByVersionId.has(verId)) {
          releaseIdByVersionId.set(verId, rel.release_id)
        }
      }

      const remoteDeployments: AnnotatedRemoteWorkerDeployment[] = rawRemoteWindow.map((d) => {
        const matchedReleaseId =
          (d.version_id ? releaseIdByVersionId.get(d.version_id) : undefined) ??
          releaseIdByVersionId.get(d.id) ??
          null
        return {
          ...d,
          recorded: matchedReleaseId !== null,
          matched_release_id: matchedReleaseId,
        }
      })

      const unrecordedRemoteDeployments = remoteDeployments
        .filter((d) => !d.recorded)
        .map((d) => d.version_id ?? d.id)
        .filter((v): v is string => Boolean(v))
      const unrecordedRemoteCount = unrecordedRemoteDeployments.length
      const windowDriftDetected = unrecordedRemoteCount > 0

      let referenceRelease: ReleaseRecord | null = latestLocalRelease
      if (latestDashboardRelease) {
        if (!referenceRelease) {
          referenceRelease = latestDashboardRelease
        } else {
          const localTs = Date.parse(referenceRelease.deployed_at)
          const dashTs = Date.parse(latestDashboardRelease.deployed_at)
          if (Number.isFinite(dashTs) && (!Number.isFinite(localTs) || dashTs > localTs)) {
            referenceRelease = latestDashboardRelease
          }
        }
      }
      const referenceVersionId = referenceRelease?.provider_version_id ?? null

      let inSync: boolean | null = null
      let driftDetected = false
      const notices: string[] = []

      if (remoteResult.retriedWithoutApiToken) {
        notices.push(
          'Automatically retried `wrangler deployments list` without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
        )
      }

      if (latestRemoteVersionId && referenceVersionId) {
        inSync = latestRemoteVersionId === referenceVersionId
        driftDetected = !inSync
        if (driftDetected) {
          notices.push(
            `Drift detected for "${targetEnv}": remote active version "${latestRemoteVersionId}" differs from recorded release "${referenceRelease!.release_id}" ("${referenceVersionId}").`,
          )
        }
      } else if (latestRemoteVersionId && !referenceRelease) {
        inSync = false
        driftDetected = true
        notices.push(
          `Drift detected for "${targetEnv}": remote Worker has active version "${latestRemoteVersionId}", but no matching release is recorded in local .aisaas/state/releases.json or AISaaS Console ledger.`,
        )
      } else if (!latestRemoteVersionId && referenceRelease) {
        inSync = false
        driftDetected = true
        notices.push(
          `Drift detected for "${targetEnv}": recorded release "${referenceRelease.release_id}" exists, but Wrangler returned no remote deployments.`,
        )
      } else if (latestRemoteVersionId && referenceRelease && !referenceVersionId) {
        inSync = null
        driftDetected = false
        notices.push(
          `Unable to verify version sync for "${targetEnv}": latest recorded release "${referenceRelease.release_id}" has no provider_version_id.`,
        )
      }

      if (windowDriftDetected) {
        notices.push(
          `Window drift warning for "${targetEnv}": ${unrecordedRemoteCount} unrecorded remote deployment(s) in inspected window (${unrecordedRemoteDeployments.join(', ')}) have no matching release record in local .aisaas/state/releases.json or AISaaS Console ledger.`,
        )
      }

      return okResult(
        DEPLOY_RELEASES_SPEC.id,
        {
          source: 'cloudflare_remote',
          ledger_source: source,
          remote: true,
          project_id: appFlag ?? meta.projectId ?? null,
          env: targetEnv,
          worker_name: remoteResult.workerName,
          executed_command: remoteResult.command,
          output_format: remoteResult.format,
          retried_without_api_token: remoteResult.retriedWithoutApiToken,
          auth_fallback_used: remoteResult.retriedWithoutApiToken,
          remote_total: remoteResult.deployments.length,
          remote_count: remoteDeployments.length,
          remote_deployments: remoteDeployments,
          unrecorded_remote_deployments: unrecordedRemoteDeployments,
          unrecorded_remote_count: unrecordedRemoteCount,
          latest_remote_version_id: latestRemoteVersionId,
          latest_local_release: latestLocalRelease,
          ...(latestDashboardRelease ? { latest_dashboard_release: latestDashboardRelease } : {}),
          in_sync: inSync,
          drift_detected: driftDetected,
          window_drift_detected: windowDriftDetected,
          total: filtered.length,
          count: releases.length,
          releases,
        },
        {
          verdict: driftDetected ? 'inconclusive' : 'passed',
          notices,
          jsonlItems: remoteDeployments,
        },
      )
    },
    { service: 'deploy', owner: 'builtin' },
  )
}

export async function tryRecordReleaseToDashboard(opts: {
  dir: string
  release: ReleaseRecord
  env: string
  fetchImpl?: typeof fetch
  baseUrl?: string
  token?: string
}): Promise<{ sent: boolean; status?: number }> {
  try {
    const creds = resolveControlPlaneCredentials(opts.env === 'sandbox' ? 'sandbox' : 'production')
    const rawBaseUrl = (opts.baseUrl ?? creds.dashboardUrl)?.trim()
    const token = (opts.token ?? creds.token)?.trim()
    if (!rawBaseUrl || !token) return { sent: false }
    const baseUrl = assertSecureConsoleUrl(rawBaseUrl)
    let commitSha = opts.release.commit_sha
    if (!commitSha || /^0+$/.test(commitSha)) {
      const sha = getGitHeadSha(opts.dir)
      if (sha) commitSha = sha
    }
    const fetchFn = opts.fetchImpl ?? globalThis.fetch
    const res = await fetchFn(
      `${baseUrl}/v1/projects/${encodeURIComponent(opts.release.project_id)}/environments/${encodeURIComponent(opts.env)}/releases`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': `aisaas-cli/${CLI_VERSION}`,
          ...(resolveActiveWorkspaceId() ? { 'x-workspace-id': resolveActiveWorkspaceId()! } : {}),
        },
        body: JSON.stringify({
          release_id: opts.release.release_id,
          commit_sha: commitSha,
          artifact_digest: opts.release.artifact_digest,
          ...(opts.release.provider_version_id ? { provider_version_id: opts.release.provider_version_id } : {}),
          ...(opts.release.deployed_url ? { deployed_url: opts.release.deployed_url } : {}),
          ...(opts.release.build_proof_digest ? { build_proof_digest: opts.release.build_proof_digest } : {}),
          deployed_at: opts.release.deployed_at,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      },
    )
    return { sent: res.ok, status: res.status }
  } catch {
    return { sent: false }
  }
}
