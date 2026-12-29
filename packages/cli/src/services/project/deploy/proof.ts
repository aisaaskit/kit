import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import { CLI_VERSION } from '../../../core/constants.js'
import { CliExecutionError } from '../../../core/envelope.js'
import { resolveWranglerConfigPath } from '../../../core/project-paths.js'
import { resolveWranglerBin } from '../../../core/wrangler.js'
import { parseJsonc } from '../../../core/yaml.js'
import { compileAppGraph } from '../graph.js'
import type {
  BuildProof,
  GraphRefreshResult,
  StaleStaticAssetEntry,
  StaticAssetsSyncReport,
} from './types.js'
import { readJsonFileSafe } from './shared.js'
import { resolveWranglerDeploymentTarget } from './wrangler.js'

export function collectFilesForProof(rootDir: string, baseDir: string, out: string[] = []): string[] {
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

export function generateBuildProof(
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
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        WRANGLER_HIDE_BANNER: 'true',
        WRANGLER_SEND_METRICS: 'false',
      }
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

const BUILD_PROOF_STATIC_DIRS = ['dist', 'server', 'shared', 'database/migrations'] as const
const BUILD_PROOF_STATIC_ROOT_FILES = [
  'wrangler.jsonc',
  'wrangler.json',
  'aisaas.config.ts',
  'aisaas.lock',
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'node_modules/wrangler/package.json',
] as const

export function hasBuildProofFilesDrifted(projectDir: string, files: BuildProof['files']): boolean {
  const recordedStaticPaths = new Set<string>()
  for (const entry of files) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string') continue
    if (entry.path.startsWith('worker/')) continue
    recordedStaticPaths.add(entry.path)
    const abs = resolve(projectDir, entry.path)
    if (!existsSync(abs)) return true
    try {
      const digest = createHash('sha256').update(readFileSync(abs)).digest('hex')
      if (digest !== entry.sha256) return true
    } catch {
      return true
    }
  }
  // Detect newly added static artifact/input files in build-proof directories or root inputs
  for (const relDir of BUILD_PROOF_STATIC_DIRS) {
    const absDir = resolve(projectDir, relDir)
    if (!existsSync(absDir)) continue
    let st
    try {
      st = statSync(absDir)
    } catch {
      continue
    }
    if (!st.isDirectory()) continue
    for (const abs of collectFilesForProof(absDir, absDir)) {
      const rel = relative(projectDir, abs).split('\\').join(posix.sep)
      if (!recordedStaticPaths.has(rel)) return true
    }
  }
  for (const relFile of BUILD_PROOF_STATIC_ROOT_FILES) {
    const abs = resolve(projectDir, relFile)
    if (!existsSync(abs)) continue
    try {
      if (statSync(abs).isFile() && !recordedStaticPaths.has(relFile)) return true
    } catch {
      // ignore stat errors
    }
  }
  return false
}

export function readBuildProofForEnv(
  projectDir: string,
  env: TargetEnv,
): { proof: BuildProof | null; filePath: string | null } {
  const envPath = resolve(projectDir, '.aisaas', 'state', `build-proof-${env}.json`)
  const envProof = readJsonFileSafe<BuildProof>(envPath)
  if (envProof && envProof.env === env && typeof envProof.build_proof_digest === 'string') {
    return { proof: envProof, filePath: envPath }
  }
  const legacyPath = resolve(projectDir, '.aisaas', 'state', 'build-proof.json')
  const legacyProof = readJsonFileSafe<BuildProof>(legacyPath)
  if (legacyProof && legacyProof.env === env && typeof legacyProof.build_proof_digest === 'string') {
    return { proof: legacyProof, filePath: legacyPath }
  }
  return { proof: null, filePath: null }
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

export function resolveWorkerAssetsDir(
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

export function formatStaleStaticAssetsMessage(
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
