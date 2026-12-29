import { spawnSync } from 'node:child_process'
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import type { FlagValue } from './argv.js'
import { getStringFlag } from './argv.js'
import { writeFileAtomicSecure } from './atomic-fs.js'
import { CliExecutionError } from './envelope.js'
import { resolveConfigDir, resolveHomeDir } from './paths.js'
import { parseYaml } from './yaml.js'

export interface LinkedAppEntry {
  app_id: string
  local_dir?: string | null
  domain?: string | null
  name?: string | null
  site_type?: string | null
  tags?: string[]
  updated_at?: string
}

export interface AppLinksState {
  schema_version: 1
  scan_roots?: string[]
  apps: Record<string, LinkedAppEntry>
}

export interface LocalRepoCandidate {
  inferred_id: string
  local_dir: string
  domain: string | null
  worker_name: string | null
  package_name: string | null
  has_aisaas_config: boolean
  has_profile: boolean
  sdk_core: string | null
  sdk_kit: string | null
}

export interface RemoteProjectRecord {
  project_id: string
  name?: string | null
  domain?: string | null
  site_type?: string | null
  autonomy_level?: string | null
  is_frozen?: boolean
  freeze_until?: string | null
  updated_at?: string | null
}

export function resolveAisaasHomeDir(): string {
  return resolveHomeDir()
}

export function resolveAisaasConfigDir(): string {
  return resolveConfigDir()
}

export function resolveAppsFilePath(): string {
  return join(resolveAisaasConfigDir(), 'apps.json')
}

function loadLegacyWorkspacesFallback(): AppLinksState | null {
  const legacyPath = join(resolveAisaasConfigDir(), 'workspaces.json')
  if (!existsSync(legacyPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(legacyPath, 'utf8')) as {
      workspaces?: Record<
        string,
        {
          scan_roots?: string[]
          apps?: Record<string, LinkedAppEntry>
        }
      >
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.workspaces) return null
    const mergedApps: Record<string, LinkedAppEntry> = {}
    const roots = new Set<string>()
    const profiles = Object.values(parsed.workspaces)
    for (const prof of profiles) {
      if (!prof || typeof prof !== 'object') continue
      for (const r of prof.scan_roots ?? []) {
        if (typeof r === 'string' && r.trim()) roots.add(r.trim())
      }
      for (const [key, entry] of Object.entries(prof.apps ?? {})) {
        const id = entry?.app_id || key
        if (!id) continue
        const prev = mergedApps[id]
        const prevHasDir = Boolean(prev?.local_dir && existsSync(prev.local_dir))
        const nextHasDir = Boolean(entry?.local_dir && existsSync(entry.local_dir))
        if (!prev || (!prevHasDir && nextHasDir)) {
          mergedApps[id] = { ...entry, app_id: id }
        }
      }
    }
    return {
      schema_version: 1,
      scan_roots: Array.from(roots),
      apps: mergedApps,
    }
  } catch {
    return null
  }
}

export function loadAppLinksState(): AppLinksState {
  const filePath = resolveAppsFilePath()
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AppLinksState>
      if (parsed && typeof parsed === 'object' && parsed.apps && typeof parsed.apps === 'object') {
        return {
          schema_version: 1,
          scan_roots: Array.isArray(parsed.scan_roots) ? parsed.scan_roots.map(String) : [],
          apps: parsed.apps as Record<string, LinkedAppEntry>,
        }
      }
    } catch {
      // fall back to empty state on corrupt JSON
    }
  }

  const migrated = loadLegacyWorkspacesFallback()
  if (migrated) return migrated

  return {
    schema_version: 1,
    scan_roots: [],
    apps: {},
  }
}

export function saveAppLinksState(state: AppLinksState): string {
  const filePath = resolveAppsFilePath()
  writeFileAtomicSecure(filePath, JSON.stringify(state, null, 2) + '\n', 0o600)
  return filePath
}

export function getLinkedApp(appId: string): LinkedAppEntry | undefined {
  if (!appId) return undefined
  const state = loadAppLinksState()
  return state.apps[appId]
}

export function inspectGitQuickStatus(dir: string | null | undefined): string {
  if (!dir || !existsSync(dir)) return 'unlinked'
  const out = spawnSync('git', ['-C', dir, 'status', '--porcelain'], {
    encoding: 'utf8',
    timeout: 2500,
  })
  if (out.status !== 0) return 'not_git'
  const dirtyCount = (out.stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length
  return dirtyCount === 0 ? 'clean' : `dirty(${dirtyCount})`
}

/**
 * Inspects a single directory to determine if it is an app repo and extracts identifying signals.
 */
export function inspectLocalAppDir(dir: string): LocalRepoCandidate | null {
  const abs = resolve(dir)
  if (!existsSync(abs)) return null
  try {
    if (!statSync(abs).isDirectory()) return null
  } catch {
    return null
  }

  const base = basename(abs)
  if (
    base === 'aisaas' ||
    base === 'console' ||
    base === 'aisaas-dashboard' ||
    base === 'site-growth-patrol' ||
    base === 'open-seo' ||
    base.startsWith('_') ||
    base.startsWith('wt-') ||
    base.endsWith('-deploy') ||
    base === 'task-worktrees' ||
    base.endsWith('-service')
  ) {
    return null
  }

  const hasAisaasConfig = existsSync(join(abs, 'aisaas.config.ts'))
  const hasProfile = existsSync(join(abs, '.aisaas', 'profile.yaml'))
  const pkgPath = join(abs, 'package.json')
  const hasPkg = existsSync(pkgPath)

  const wranglerCandidates = [
    join(abs, 'wrangler.toml'),
    join(abs, 'wrangler.jsonc'),
    join(abs, 'wrangler.json'),
    join(abs, 'worker', 'wrangler.toml'),
    join(abs, 'worker', 'wrangler.jsonc'),
    join(abs, 'infra', 'wrangler.toml'),
  ]
  const wranglerPath = wranglerCandidates.find((p) => existsSync(p)) ?? null
  const astroPath = [join(abs, 'astro.config.mjs'), join(abs, 'astro.config.ts')].find((p) =>
    existsSync(p),
  )

  if (!hasAisaasConfig && !hasProfile && !wranglerPath && !astroPath) {
    return null
  }

  let inferredId = base
  let domain: string | null = null
  let workerName: string | null = null
  let packageName: string | null = null
  let sdkCore: string | null = null
  let sdkKit: string | null = null

  if (hasProfile) {
    try {
      const parsed = parseYaml(readFileSync(join(abs, '.aisaas', 'profile.yaml'), 'utf8')) as Record<
        string,
        unknown
      >
      if (typeof parsed?.project_id === 'string' && parsed.project_id.trim()) {
        inferredId = parsed.project_id.trim()
      }
      if (typeof parsed?.domain === 'string' && parsed.domain.trim()) {
        domain = cleanHostname(parsed.domain.trim())
      }
    } catch {
      // ignore
    }
  }

  if (hasAisaasConfig) {
    try {
      const rawCfg = readFileSync(join(abs, 'aisaas.config.ts'), 'utf8')
      const idMatch = rawCfg.match(/(?:project_id|projectId|id)\s*:\s*['"]([^'"]+)['"]/)
      if (idMatch?.[1]) inferredId = idMatch[1].trim()
      if (!domain) {
        const domMatch =
          rawCfg.match(/domain\s*:\s*['"]([^'"]+)['"]/) ??
          rawCfg.match(/production\s*:\s*['"]https?:\/\/([^/'"]+)/)
        if (domMatch?.[1]) domain = cleanHostname(domMatch[1])
      }
    } catch {
      // ignore
    }
  }

  if (wranglerPath) {
    try {
      const rawW = readFileSync(wranglerPath, 'utf8')
      const nameMatch =
        rawW.match(/^\s*name\s*=\s*["']([^"']+)["']/m) ??
        rawW.match(/"name"\s*:\s*"([^"]+)"/)
      if (nameMatch?.[1]) workerName = nameMatch[1].trim()
      if (!domain) {
        const patternMatch =
          rawW.match(/pattern\s*=\s*["']([a-z0-9.-]+\.[a-z]{2,})["']/i) ??
          rawW.match(/"pattern"\s*:\s*"([a-z0-9.-]+\.[a-z]{2,})"/i) ??
          rawW.match(/PUBLIC_ORIGIN\s*=\s*["']https?:\/\/([^/"']+)/i)
        if (patternMatch?.[1]) domain = cleanHostname(patternMatch[1])
      }
    } catch {
      // ignore
    }
  }

  if (astroPath && !domain) {
    try {
      const rawA = readFileSync(astroPath, 'utf8')
      const siteMatch = rawA.match(/site\s*:\s*['"]https?:\/\/([^/'"]+)/i)
      if (siteMatch?.[1]) domain = cleanHostname(siteMatch[1])
    } catch {
      // ignore
    }
  }

  if (hasPkg) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      if (typeof pkg.name === 'string' && pkg.name.trim()) {
        packageName = pkg.name.trim()
      }
      const deps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) }
      sdkCore = deps['@aisaaskit/core'] ?? null
      sdkKit = deps['@aisaaskit/kit'] ?? null
    } catch {
      // ignore
    }
  }

  return {
    inferred_id: inferredId,
    local_dir: abs,
    domain,
    worker_name: workerName,
    package_name: packageName,
    has_aisaas_config: hasAisaasConfig,
    has_profile: hasProfile,
    sdk_core: sdkCore,
    sdk_kit: sdkKit,
  }
}

function cleanHostname(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/[/?#].*$/, '')
    .toLowerCase()
  return cleaned.length > 0 ? cleaned : null
}

function domainStem(host: string | null | undefined): string | null {
  if (!host) return null
  const h = cleanHostname(host)
  if (!h) return null
  const first = h.split('.')[0]
  return first || null
}

/**
 * Scans a root directory (1-2 levels deep) for candidate local app repositories.
 */
export function scanLocalRepoRoot(rootDir: string): LocalRepoCandidate[] {
  const absRoot = resolve(rootDir)
  if (!existsSync(absRoot)) return []
  const candidates: LocalRepoCandidate[] = []
  const seen = new Set<string>()

  const pushIfApp = (dir: string): boolean => {
    const abs = resolve(dir)
    if (seen.has(abs)) return false
    const inspected = inspectLocalAppDir(abs)
    if (inspected) {
      seen.add(abs)
      candidates.push(inspected)
      return true
    }
    return false
  }

  if (pushIfApp(absRoot)) {
    return candidates
  }

  try {
    for (const entry of readdirSync(absRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue
      }
      if (
        entry.name.startsWith('_') ||
        entry.name.startsWith('wt-') ||
        entry.name.endsWith('-deploy') ||
        entry.name === 'task-worktrees'
      ) {
        continue
      }
      const childDir = join(absRoot, entry.name)
      if (!pushIfApp(childDir)) {
        try {
          for (const sub of readdirSync(childDir, { withFileTypes: true })) {
            if (!sub.isDirectory() || sub.name.startsWith('.') || sub.name === 'node_modules') {
              continue
            }
            const nested = inspectLocalAppDir(join(childDir, sub.name))
            if (nested) {
              if (!nested.package_name) nested.package_name = entry.name
              seen.add(nested.local_dir)
              candidates.push(nested)
            }
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  return candidates.sort((a, b) => a.inferred_id.localeCompare(b.inferred_id))
}

/**
 * Reconciles local repo candidates with remote Dashboard projects so short IDs (e.g. `chaos`, `cc`, `nts`, `wac`)
 * link cleanly to their local repositories (`marble-alchemy`, `challengecontract`, etc.).
 */
export function reconcileAppsWithRemote(
  localCandidates: LocalRepoCandidate[],
  remoteProjects: RemoteProjectRecord[],
): Record<string, LinkedAppEntry> {
  const merged: Record<string, LinkedAppEntry> = {}
  const matchedLocalDirs = new Set<string>()
  const now = new Date().toISOString()

  for (const remote of remoteProjects) {
    const pid = remote.project_id
    if (!pid) continue
    const rDomain = cleanHostname(remote.domain ?? '')
    const rStem = domainStem(rDomain)
    const rNameSlug = (remote.name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')

    let bestLocal: LocalRepoCandidate | undefined
    for (const loc of localCandidates) {
      if (matchedLocalDirs.has(loc.local_dir)) continue
      const lDomain = cleanHostname(loc.domain ?? '')
      const lStem = domainStem(lDomain)
      const tokens = [
        loc.inferred_id.toLowerCase(),
        basename(loc.local_dir).toLowerCase(),
        basename(dirname(loc.local_dir)).toLowerCase(),
        (loc.worker_name ?? '').toLowerCase().replace(/-api$|-site$|-worker$/, ''),
        (loc.package_name ?? '').toLowerCase().replace(/-site$|-web$|-app$/, ''),
        lStem ?? '',
      ].filter(Boolean)

      const domainMatch = Boolean(rDomain && lDomain && rDomain === lDomain)
      const idExact = tokens.includes(pid.toLowerCase())
      const stemMatch = Boolean(
        rStem &&
          (tokens.includes(rStem) ||
            tokens.some((t) => t.replace(/[^a-z0-9]/g, '') === rStem.replace(/[^a-z0-9]/g, ''))),
      )
      const nameMatch = Boolean(
        rNameSlug && tokens.some((t) => t.replace(/[^a-z0-9]/g, '') === rNameSlug),
      )

      if (domainMatch || idExact || stemMatch || nameMatch) {
        bestLocal = loc
        break
      }
    }

    if (bestLocal) {
      matchedLocalDirs.add(bestLocal.local_dir)
    }

    merged[pid] = {
      app_id: pid,
      local_dir: bestLocal?.local_dir ?? null,
      domain: rDomain ?? bestLocal?.domain ?? null,
      name: remote.name ?? null,
      site_type: remote.site_type ?? null,
      updated_at: now,
    }
  }

  for (const loc of localCandidates) {
    if (matchedLocalDirs.has(loc.local_dir)) continue
    if (!loc.has_aisaas_config && !loc.has_profile) continue
    const id = loc.inferred_id
    if (!merged[id]) {
      merged[id] = {
        app_id: id,
        local_dir: loc.local_dir,
        domain: loc.domain,
        name: id,
        updated_at: now,
      }
    }
  }

  return merged
}

export interface ResolvedTargetContext {
  appId?: string
  projectDir: string
  appExplicitOrMatched: boolean
}

function canonicalPath(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function findLinkedAppForDir(dir: string, state: AppLinksState): string | undefined {
  const absDir = canonicalPath(dir)
  let best: { appId: string; len: number } | undefined
  for (const entry of Object.values(state.apps ?? {})) {
    if (!entry.local_dir) continue
    const linkedAbs = canonicalPath(entry.local_dir)
    if (absDir === linkedAbs || absDir.startsWith(linkedAbs + '/')) {
      if (!best || linkedAbs.length > best.len) best = { appId: entry.app_id, len: linkedAbs.length }
    }
  }
  return best?.appId
}

/**
 * Return the explicitly declared project ID from aisaas.config.ts or .aisaas/profile.yaml
 * in `dir` (walking up to 3 parent dirs). Unlike inspectLocalAppDir, never falls back to basename.
 */
function findDeclaredAppForDir(dir: string): { appId: string; source: string } | undefined {
  let cur = canonicalPath(dir)
  for (let i = 0; i < 4; i++) {
    const cfgPath = join(cur, 'aisaas.config.ts')
    if (existsSync(cfgPath)) {
      try {
        const rawCfg = readFileSync(cfgPath, 'utf8')
        const idMatch = rawCfg.match(/(?:project_id|projectId|id)\s*:\s*['"]([^'"]+)['"]/)
        const id = idMatch?.[1]?.trim()
        if (id && !id.includes('{{')) {
          return { appId: id, source: 'aisaas.config.ts' }
        }
      } catch {
        // ignore
      }
    }
    const profPath = join(cur, '.aisaas', 'profile.yaml')
    if (existsSync(profPath)) {
      try {
        const parsed = parseYaml(readFileSync(profPath, 'utf8')) as Record<string, unknown>
        const id = typeof parsed?.project_id === 'string' ? parsed.project_id.trim() : ''
        if (id && !id.includes('{{')) {
          return { appId: id, source: '.aisaas/profile.yaml' }
        }
      } catch {
        // ignore
      }
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return undefined
}

function findContainingAppFromCwd(
  cwd: string,
  state: AppLinksState,
): { appId?: string; projectDir?: string } {
  const absCwd = resolve(cwd)
  const canonCwd = canonicalPath(cwd)

  // 1. Match against statically linked app local_dirs (comparing canonical paths for symlinks,
  // while preserving the caller's path spelling when non-symlinked e.g. macOS /var vs /private/var)
  for (const entry of Object.values(state.apps ?? {})) {
    if (!entry.local_dir) continue
    const linkedAbs = resolve(entry.local_dir)
    const canonLinked = canonicalPath(entry.local_dir)
    if (canonCwd === canonLinked || canonCwd.startsWith(canonLinked + '/')) {
      return {
        appId: entry.app_id,
        projectDir: absCwd === linkedAbs || absCwd.startsWith(linkedAbs + '/') ? linkedAbs : canonLinked,
      }
    }
  }

  // 2. Walk up 3 parent directories looking for aisaas.config.ts or .aisaas/profile.yaml
  let cur = absCwd
  for (let i = 0; i < 4; i++) {
    const hasCfg = existsSync(join(cur, 'aisaas.config.ts'))
    const hasProf = existsSync(join(cur, '.aisaas', 'profile.yaml'))
    if (hasCfg || hasProf) {
      const inspected = inspectLocalAppDir(cur)
      return {
        appId: inspected?.inferred_id ?? basename(cur),
        projectDir: cur,
      }
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  return {}
}

/**
 * Concurrency-Safe Target Resolution Order across ALL commands (zero mutable global focus):
 * 1. Explicit `--project <id>` / `--dir <path>` (resolved bidirectionally against static `~/.config/aisaas/apps.json`)
 * 2. Current working directory (`cwd`) inside a linked or configured project repository
 */
export function resolveTargetContext(opts: {
  cwd: string
  flags: Record<string, FlagValue>
  allowUnlinkedCwdMismatch?: boolean
}): ResolvedTargetContext {
  const state = loadAppLinksState()

  const rawProject = getStringFlag(opts.flags, 'project')?.trim() || undefined
  const rawApp = getStringFlag(opts.flags, 'app')?.trim() || undefined
  if (rawProject && rawApp && rawProject !== rawApp) {
    throw new CliExecutionError({
      code: 'INVALID_ARGS',
      category: 'args',
      reason: `Conflicting project target flags: --project "${rawProject}" vs --app "${rawApp}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass either --project <id> or --app <id> (or pass the same ID to both).',
    })
  }

  const explicitApp = rawProject ?? rawApp
  const explicitDir = getStringFlag(opts.flags, 'dir')?.trim() || undefined

  // Priority 1: Explicit --project / --app and/or --dir
  if (explicitApp || explicitDir) {
    let appId = explicitApp
    let projectDir = explicitDir ? resolve(opts.cwd, explicitDir) : undefined

    if (appId && !projectDir) {
      const linked = state.apps?.[appId]
      if (linked?.local_dir && existsSync(linked.local_dir)) {
        projectDir = resolve(linked.local_dir)
      } else {
        const cwdMatch = findContainingAppFromCwd(opts.cwd, state)
        if (cwdMatch.appId && cwdMatch.appId.toLowerCase() === appId.toLowerCase()) {
          projectDir = cwdMatch.projectDir
        } else if (
          !opts.allowUnlinkedCwdMismatch &&
          cwdMatch.appId &&
          cwdMatch.appId.toLowerCase() !== appId.toLowerCase()
        ) {
          throw new CliExecutionError({
            code: 'INVALID_ARGS',
            category: 'args',
            reason: `Target project "${appId}" is not linked locally in ~/.config/aisaas/apps.json, while current working directory belongs to a different project "${cwdMatch.appId}" (${cwdMatch.projectDir ?? resolve(opts.cwd)}). Refusing to fall back to cwd.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            hint: `Pass --dir <path-to-${appId}> or link it first via \`aisaaskit project link --project ${appId} --dir <path>\`.`,
          })
        }
      }
    }
    if (projectDir && !appId) {
      const fromDir = findContainingAppFromCwd(projectDir, state)
      appId = fromDir.appId
    } else if (projectDir && appId && explicitDir && !opts.allowUnlinkedCwdMismatch) {
      // Explicit --project + --dir must agree. Check both linked apps (with symlink resolution)
      // and explicit projectId declarations in aisaas.config.ts / .aisaas/profile.yaml.
      // Same-project unlinked worktrees keep matching projectId and stay allowed.
      const dirLinkedApp = findLinkedAppForDir(projectDir, state)
      if (dirLinkedApp && dirLinkedApp.toLowerCase() !== appId.toLowerCase()) {
        throw new CliExecutionError({
          code: 'TARGET_CONFLICT',
          category: 'args',
          reason: `Conflicting target: --project "${appId}" but --dir "${projectDir}" is linked to project "${dirLinkedApp}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Pass a matching pair, e.g. --project ${dirLinkedApp} --dir ${projectDir}, or drop one of the flags.`,
          details: { flag_project: appId, dir_linked_project: dirLinkedApp, dir: projectDir },
        })
      }
      const dirDeclared = findDeclaredAppForDir(projectDir)
      if (dirDeclared && dirDeclared.appId.toLowerCase() !== appId.toLowerCase()) {
        throw new CliExecutionError({
          code: 'TARGET_CONFLICT',
          category: 'args',
          reason: `Conflicting target: --project "${appId}" but --dir "${projectDir}" declares project "${dirDeclared.appId}" in ${dirDeclared.source}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Pass --project ${dirDeclared.appId} --dir ${projectDir}, or point --dir to the "${appId}" repository.`,
          details: {
            flag_project: appId,
            dir_declared_project: dirDeclared.appId,
            declared_source: dirDeclared.source,
            dir: projectDir,
          },
        })
      }
    }

    return {
      appId,
      projectDir: projectDir ?? resolve(opts.cwd),
      appExplicitOrMatched: true,
    }
  }

  // Priority 2: Current working directory matches an app repo
  const cwdMatch = findContainingAppFromCwd(opts.cwd, state)
  if (cwdMatch.appId || cwdMatch.projectDir) {
    return {
      appId: cwdMatch.appId,
      projectDir: cwdMatch.projectDir ?? resolve(opts.cwd),
      appExplicitOrMatched: true,
    }
  }

  return {
    appId: undefined,
    projectDir: resolve(opts.cwd),
    appExplicitOrMatched: false,
  }
}
