#!/usr/bin/env node
import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_FILE = fileURLToPath(import.meta.url)

function collectBinTargets(pkg) {
  if (!pkg || !pkg.bin) return []
  if (typeof pkg.bin === 'string') {
    return [{ name: pkg.name ?? 'bin', relPath: pkg.bin }]
  }
  if (typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
    return Object.entries(pkg.bin)
      .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
      .map(([name, relPath]) => ({ name, relPath }))
  }
  return []
}

function packageExpectsDist(pkg) {
  if (!pkg || typeof pkg !== 'object') return false
  if (Array.isArray(pkg.files)) {
    if (
      pkg.files.some(
        (entry) =>
          typeof entry === 'string' &&
          (entry === 'dist' || entry === './dist' || entry.startsWith('dist/') || entry.startsWith('./dist/')),
      )
    ) {
      return true
    }
  }
  if (typeof pkg.main === 'string' && /^\.?\/?dist\//.test(pkg.main)) return true
  if (typeof pkg.types === 'string' && /^\.?\/?dist\//.test(pkg.types)) return true
  return false
}

function findWorkspaceProtocolEntries(pkg, rawPkgText) {
  const hits = []
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'devDependencies',
  ]) {
    const deps = pkg?.[field]
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && spec.trim().startsWith('workspace:')) {
        hits.push(`${field}.${depName}="${spec}"`)
      }
    }
  }
  if (hits.length === 0 && typeof rawPkgText === 'string' && /"workspace:[^"]*"/.test(rawPkgText)) {
    hits.push('raw package.json contains "workspace:*"')
  }
  return hits
}

/**
 * Validates that a package directory is safe to pack/publish:
 *  1. Rejects bare `npm publish` when `package.json` contains `workspace:` protocol specs
 *     and `npm_config_user_agent` does not indicate `pnpm/` (which rewrites `workspace:*`).
 *  2. Ensures compiled `dist/` exists and is non-empty for buildable packages.
 *  3. Ensures all `package.json#bin` targets exist, are non-empty, and receive `0o755` permissions.
 */
export function assertCleanPublish(options = {}) {
  const pkgDir = resolve(options.pkgDir ?? process.cwd())
  const env = options.env ?? process.env
  const pkgJsonPath = resolve(pkgDir, 'package.json')

  if (!existsSync(pkgJsonPath)) {
    throw new Error(`assert-clean-publish: package.json not found at ${pkgJsonPath}`)
  }

  const rawPkgText = readFileSync(pkgJsonPath, 'utf8')
  let pkg
  try {
    pkg = JSON.parse(rawPkgText)
  } catch (err) {
    throw new Error(
      `assert-clean-publish: invalid JSON in ${pkgJsonPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const pkgLabel = pkg.name ? `${pkg.name} (${pkgDir})` : pkgDir
  const userAgent = String(env.npm_config_user_agent ?? '')
  const workspaceHits = findWorkspaceProtocolEntries(pkg, rawPkgText)

  if (workspaceHits.length > 0 && !userAgent.includes('pnpm/')) {
    throw new Error(
      `assert-clean-publish: REFUSING non-pnpm publish for ${pkgLabel}! ` +
        `Detected unresolved workspace protocol entries (${workspaceHits.join(', ')}) while npm_config_user_agent=${JSON.stringify(userAgent)}. ` +
        `Never run bare \`npm publish\`; use \`node scripts/release-publish.mjs\` or \`pnpm publish\` so workspace:* specs are rewritten to exact semver.`,
    )
  }

  const requiresDist = packageExpectsDist(pkg)
  const distDir = resolve(pkgDir, 'dist')
  if (requiresDist) {
    if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
      throw new Error(
        `assert-clean-publish: missing compiled dist/ directory for ${pkgLabel} (expected ${distDir}). Run build before publishing.`,
      )
    }
    const distEntries = readdirSync(distDir)
    if (distEntries.length === 0) {
      throw new Error(
        `assert-clean-publish: dist/ directory is empty for ${pkgLabel} (${distDir}). Run build before publishing.`,
      )
    }
  }

  const chmodApplied = []
  for (const binEntry of collectBinTargets(pkg)) {
    const binAbs = resolve(pkgDir, binEntry.relPath)
    if (!existsSync(binAbs) || !statSync(binAbs).isFile()) {
      throw new Error(
        `assert-clean-publish: declared bin "${binEntry.name}" -> "${binEntry.relPath}" does not exist for ${pkgLabel} (${binAbs}).`,
      )
    }
    if (statSync(binAbs).size === 0) {
      throw new Error(
        `assert-clean-publish: declared bin "${binEntry.name}" -> "${binEntry.relPath}" is empty for ${pkgLabel} (${binAbs}).`,
      )
    }
    chmodSync(binAbs, 0o755)
    chmodApplied.push({ name: binEntry.name, path: binAbs })
  }

  return {
    ok: true,
    packageName: pkg.name ?? null,
    version: pkg.version ?? null,
    pkgDir,
    requiresDist,
    chmodApplied,
  }
}

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dir' && argv[i + 1]) {
      opts.pkgDir = resolve(argv[i + 1])
      i += 1
    } else if (arg.startsWith('--dir=')) {
      opts.pkgDir = resolve(arg.slice('--dir='.length))
    }
  }
  return opts
}

const isDirectExecution =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === SCRIPT_FILE

if (isDirectExecution) {
  try {
    assertCleanPublish(parseCliArgs(process.argv.slice(2)))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  }
}
