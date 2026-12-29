import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, posix, relative, resolve } from 'node:path'

export interface ResolvedProjectPath {
  relative: string
  absolute: string
}

const DEFAULT_WRANGLER_CANDIDATES = [
  'wrangler.jsonc',
  'wrangler.json',
  'wrangler.toml',
  'worker/wrangler.jsonc',
  'worker/wrangler.json',
  'worker/wrangler.toml',
] as const

const DEFAULT_TRACKING_CANDIDATES = [
  'shared/tracking.ts',
  'worker/src/analytics.ts',
  'src/analytics.ts',
  'src/tracking.ts',
] as const

function toPosixRelative(projectDir: string, absolutePath: string): string {
  return relative(projectDir, absolutePath).split('\\').join(posix.sep)
}

function readAisaasConfigStringField(projectDir: string, fieldName: string): string | null {
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (!existsSync(cfgPath)) return null
  try {
    const content = readFileSync(cfgPath, 'utf8')
    const match = new RegExp(`\\b${fieldName}\\s*:\\s*['"]([^'"]+)['"]`).exec(content)
    const raw = match?.[1]?.trim()
    return raw && raw.length > 0 ? raw : null
  } catch {
    return null
  }
}

const MONOREPO_WRANGLER_PARENTS = ['apps', 'infra'] as const
const WRANGLER_FILENAMES = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'] as const
const MONOREPO_SUBDIR_PRIORITY = ['api', 'worker', 'server', 'web'] as const

function discoverMonorepoWranglerDirs(root: string): string[] {
  const dirs: string[] = []
  for (const parent of MONOREPO_WRANGLER_PARENTS) {
    const parentAbs = resolve(root, parent)
    if (!existsSync(parentAbs)) continue
    let entries: string[]
    try {
      entries = readdirSync(parentAbs).sort((a, b) => {
        const ai = MONOREPO_SUBDIR_PRIORITY.indexOf(a as (typeof MONOREPO_SUBDIR_PRIORITY)[number])
        const bi = MONOREPO_SUBDIR_PRIORITY.indexOf(b as (typeof MONOREPO_SUBDIR_PRIORITY)[number])
        if (ai !== -1 && bi !== -1) return ai - bi
        if (ai !== -1) return -1
        if (bi !== -1) return 1
        return a.localeCompare(b)
      })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.startsWith('.') || entry === 'node_modules') continue
      const subAbs = resolve(parentAbs, entry)
      try {
        if (!statSync(subAbs).isDirectory()) continue
      } catch {
        continue
      }
      dirs.push(subAbs)
    }
  }
  return dirs
}

export function resolveWranglerConfigPath(projectDir: string): ResolvedProjectPath | null {
  const root = resolve(projectDir)
  const configured =
    readAisaasConfigStringField(root, 'workerConfig') ??
    readAisaasConfigStringField(root, 'wranglerConfig')
  if (configured) {
    const abs = resolve(root, configured)
    if (existsSync(abs)) {
      return {
        relative: toPosixRelative(root, abs),
        absolute: abs,
      }
    }
  }

  for (const rel of DEFAULT_WRANGLER_CANDIDATES) {
    const abs = resolve(root, rel)
    if (existsSync(abs)) {
      return {
        relative: toPosixRelative(root, abs),
        absolute: abs,
      }
    }
  }

  for (const subAbs of discoverMonorepoWranglerDirs(root)) {
    for (const filename of WRANGLER_FILENAMES) {
      const abs = resolve(subAbs, filename)
      if (existsSync(abs)) {
        return {
          relative: toPosixRelative(root, abs),
          absolute: abs,
        }
      }
    }
  }

  return null
}

/**
 * Resolve `[assets].directory` (TOML) or `assets.directory` (JSON/JSONC) from a Wrangler config.
 */
export function resolveWranglerAssetsDirectory(
  projectDir: string,
  wranglerConfig?: ResolvedProjectPath | null,
): ResolvedProjectPath | null {
  const root = resolve(projectDir)
  const resolved = wranglerConfig === undefined ? resolveWranglerConfigPath(root) : wranglerConfig
  if (!resolved || !existsSync(resolved.absolute)) return null

  let rawDir: string | null = null
  try {
    const raw = readFileSync(resolved.absolute, 'utf8')
    if (resolved.absolute.endsWith('.toml')) {
      let inAssets = false
      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim()
        if (!line) continue
        const sec = /^\[([^\]]+)\]$/.exec(line)
        if (sec) {
          inAssets = sec[1]!.trim() === 'assets'
          continue
        }
        if (inAssets) {
          const kv = /^directory\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line)
          if (kv) {
            rawDir = (kv[1] ?? kv[2] ?? '').trim()
            break
          }
        }
      }
    } else {
      const match = /"assets"\s*:\s*\{[^}]*?"directory"\s*:\s*"([^"]+)"/s.exec(raw)
      if (match?.[1]) {
        rawDir = match[1].trim()
      }
    }
  } catch {
    return null
  }

  if (!rawDir) return null
  const abs = resolve(dirname(resolved.absolute), rawDir)
  return {
    relative: toPosixRelative(root, abs),
    absolute: abs,
  }
}

const SECONDARY_WRANGLER_RE = /^wrangler\.(?!legacy\.|pages\.|backup\.|old\.|example\.|sample\.|template\.)[a-zA-Z0-9_.-]+\.(?:toml|jsonc|json)$/
const EXCLUDED_SECONDARY_WRANGLER_RE = /^wrangler\.(?:legacy|pages|example|sample|template|backup|bak|old)\./i

/**
 * Discover the primary Wrangler config plus any secondary multi-worker configs
 * (e.g., `wrangler.web.toml` alongside `wrangler.toml` in dual-Worker repos).
 */
export function resolveAllWranglerConfigPaths(projectDir: string): ResolvedProjectPath[] {
  const root = resolve(projectDir)
  const primary = resolveWranglerConfigPath(root)
  const seen = new Set<string>()
  const result: ResolvedProjectPath[] = []

  const pushIfNew = (abs: string) => {
    const normalized = resolve(abs)
    if (seen.has(normalized) || !existsSync(normalized)) return
    seen.add(normalized)
    result.push({ relative: toPosixRelative(root, normalized), absolute: normalized })
  }

  if (primary) pushIfNew(primary.absolute)

  const scanDirs = [root, resolve(root, 'worker'), ...discoverMonorepoWranglerDirs(root)]
  for (const scanDir of scanDirs) {
    if (!existsSync(scanDir)) continue
    for (const filename of WRANGLER_FILENAMES) {
      pushIfNew(resolve(scanDir, filename))
    }
    try {
      for (const entry of readdirSync(scanDir).sort()) {
        if (SECONDARY_WRANGLER_RE.test(entry) && !EXCLUDED_SECONDARY_WRANGLER_RE.test(entry)) {
          pushIfNew(resolve(scanDir, entry))
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  return result
}

/**
 * Scan ancestor directories strictly above `projectDir` for stray Wrangler config
 * files (`wrangler.jsonc`, `wrangler.json`, `wrangler.toml`) that could trigger
 * Wrangler 4.x autoconfig or accidental cross-directory scanning.
 */
export function findAncestorWranglerConfigs(projectDir: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  let current = dirname(resolve(projectDir))
  const start = resolve(projectDir)
  if (current === start) return found

  while (true) {
    for (const filename of WRANGLER_FILENAMES) {
      const candidate = resolve(current, filename)
      if (!seen.has(candidate) && existsSync(candidate)) {
        seen.add(candidate)
        found.push(candidate)
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  return found
}

export function resolveTrackingFilePath(projectDir: string): ResolvedProjectPath | null {
  const root = resolve(projectDir)
  const configured = readAisaasConfigStringField(root, 'trackingFile')
  if (configured) {
    const abs = resolve(root, configured)
    if (existsSync(abs)) {
      return {
        relative: toPosixRelative(root, abs),
        absolute: abs,
      }
    }
  }

  for (const rel of DEFAULT_TRACKING_CANDIDATES) {
    const abs = resolve(root, rel)
    if (existsSync(abs)) {
      return {
        relative: toPosixRelative(root, abs),
        absolute: abs,
      }
    }
  }

  return null
}
