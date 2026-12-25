import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { posix, relative, resolve } from 'node:path'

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

export function resolveWranglerConfigPath(projectDir: string): ResolvedProjectPath | null {
  const root = resolve(projectDir)
  const configured = readAisaasConfigStringField(root, 'workerConfig')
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

  return null
}

const SECONDARY_WRANGLER_RE = /^wrangler\.(?!legacy\.|pages\.|backup\.|old\.|example\.|sample\.|template\.)[a-zA-Z0-9_-]+\.(?:toml|jsonc|json)$/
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

  for (const scanDir of [root, resolve(root, 'worker')]) {
    if (!existsSync(scanDir)) continue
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
