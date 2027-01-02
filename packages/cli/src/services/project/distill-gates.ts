import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, posix, relative, resolve } from 'node:path'
import {
  compareSemver,
  parseSemver,
  SDK_GOVERNED_PACKAGES,
  type GovernedSdkPackageName,
} from '@aisaaskit/contracts'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import { resolveAllWranglerConfigPaths } from '../../core/project-paths.js'
import { parseJsonc, parseYaml } from '../../core/yaml.js'
import { inspectProjectSdkVersions, LEGACY_SDK_PACKAGE_ALIASES } from './version-policy.js'

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
const DOC_AND_UI_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.md', '.mdx', '.astro', '.html', '.txt'])
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.astro',
  '.wrangler',
  '__tests__',
  'coverage',
])

interface ScannedFile {
  relPath: string
  absPath: string
  raw: string
  stripped: string
}

function collectFilesFromRoots(
  projectDir: string,
  roots: readonly string[],
  exts: ReadonlySet<string>,
  maxDepth = 6,
): ScannedFile[] {
  const dir = resolve(projectDir)
  const out: ScannedFile[] = []
  const seen = new Set<string>()

  const visit = (cur: string, depth: number) => {
    if (depth > maxDepth || !existsSync(cur)) return
    let entries: string[]
    try {
      entries = readdirSync(cur).sort()
    } catch {
      return
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue
      const abs = join(cur, entry)
      let st
      try {
        st = statSync(abs)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        visit(abs, depth + 1)
      } else if (st.isFile()) {
        const ext = extname(entry).toLowerCase()
        if (!exts.has(ext)) continue
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry)) continue
        if (seen.has(abs)) continue
        seen.add(abs)
        try {
          const raw = readFileSync(abs, 'utf8')
          const relPath = relative(dir, abs).split('\\').join(posix.sep)
          const stripped = CODE_EXTS.has(ext) ? stripJsCommentsPreservingLines(raw) : raw
          out.push({ relPath, absPath: abs, raw, stripped })
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  for (const r of roots) {
    const absRoot = resolve(dir, r)
    if (!existsSync(absRoot)) continue
    try {
      const st = statSync(absRoot)
      if (st.isFile()) {
        if (!seen.has(absRoot)) {
          seen.add(absRoot)
          const raw = readFileSync(absRoot, 'utf8')
          const relPath = relative(dir, absRoot).split('\\').join(posix.sep)
          const ext = extname(absRoot).toLowerCase()
          const stripped = CODE_EXTS.has(ext) ? stripJsCommentsPreservingLines(raw) : raw
          out.push({ relPath, absPath: absRoot, raw, stripped })
        }
      } else if (st.isDirectory()) {
        visit(absRoot, 0)
      }
    } catch {
      // ignore
    }
  }

  return out
}

// ---------------------------------------------------------------------------
// Gate 2: seo.indexnow_key_pinned
// ---------------------------------------------------------------------------

export interface IndexNowKeyPinAuditResult {
  id: 'seo.indexnow_key_pinned'
  passed: boolean
  pinned: boolean
  overridden: boolean
  expected_hash: string | null
  pin_source: string | null
  discovered_files: Array<{ file: string; key_hash: string; raw_hash: string }>
  duplicate_files?: string[]
  code?: 'INDEXNOW_KEY_DRIFT' | 'INDEXNOW_KEY_MISSING' | 'INDEXNOW_DUPLICATE_KEY_FILES'
  message: string
  hint?: string
}

const INDEXNOW_KEY_FILE_RE = /^[a-f0-9]{32}\.txt$/i

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function readPinnedIndexNowHash(projectDir: string): {
  hash: string | null
  source: string | null
} {
  const candidates = [
    { rel: 'aisaas.lock', abs: resolve(projectDir, 'aisaas.lock') },
    { rel: '.aisaas/profile.yaml', abs: resolve(projectDir, '.aisaas', 'profile.yaml') },
  ]
  for (const c of candidates) {
    if (!existsSync(c.abs)) continue
    try {
      const parsed = parseYaml(readFileSync(c.abs, 'utf8'))
      const seoBlock =
        parsed.seo && typeof parsed.seo === 'object' && !Array.isArray(parsed.seo)
          ? (parsed.seo as Record<string, unknown>)
          : null
      const rawHash =
        typeof parsed.indexnow_key_hash === 'string'
          ? parsed.indexnow_key_hash.trim()
          : typeof seoBlock?.indexnow_key_hash === 'string'
            ? seoBlock.indexnow_key_hash.trim()
            : ''
      if (rawHash) {
        return { hash: rawHash.toLowerCase(), source: c.rel }
      }
    } catch {
      // ignore malformed yaml
    }
  }
  return { hash: null, source: null }
}

/**
 * Enforces immutability of IndexNow verification key files (`public/<32hex>.txt`) when
 * `indexnow_key_hash` is pinned in `aisaas.lock` or `.aisaas/profile.yaml`.
 * Hard-blocks deletion or modification unless `--allow-indexnow-key-rotation` is passed.
 */
export function auditIndexNowKeyPinned(
  projectDir: string,
  opts: { allowRotation?: boolean } = {},
): IndexNowKeyPinAuditResult {
  const dir = resolve(projectDir)
  const { hash: expectedHash, source: pinSource } = readPinnedIndexNowHash(dir)

  const publicDirs = [
    resolve(dir, 'public'),
    resolve(dir, 'web', 'public'),
    resolve(dir, 'worker', 'public'),
    resolve(dir, 'site', 'public'),
  ]
  const discovered: Array<{ file: string; key_hash: string; raw_hash: string }> = []
  const seenRealPaths = new Set<string>()
  for (const pDir of publicDirs) {
    if (!existsSync(pDir)) continue
    let entries: string[]
    try {
      entries = readdirSync(pDir).sort()
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!INDEXNOW_KEY_FILE_RE.test(entry)) continue
      const abs = join(pDir, entry)
      try {
        if (!statSync(abs).isFile()) continue
        let canonicalAbs = abs
        try {
          canonicalAbs = realpathSync(abs)
        } catch {
          canonicalAbs = abs
        }
        if (seenRealPaths.has(canonicalAbs)) continue
        seenRealPaths.add(canonicalAbs)
        const raw = readFileSync(abs, 'utf8')
        const trimmed = raw.trim()
        discovered.push({
          file: relative(dir, abs).split('\\').join(posix.sep),
          key_hash: sha256Hex(trimmed),
          raw_hash: sha256Hex(raw),
        })
      } catch {
        // ignore unreadable
      }
    }
  }

  // Hard fail when >1 32-hex IndexNow .txt key files exist in public/ directories
  if (discovered.length > 1) {
    const conflictFiles = discovered.map((d) => d.file)
    return {
      id: 'seo.indexnow_key_pinned',
      passed: false,
      pinned: Boolean(expectedHash),
      overridden: false,
      expected_hash: expectedHash,
      pin_source: pinSource,
      discovered_files: discovered,
      duplicate_files: conflictFiles,
      code: 'INDEXNOW_DUPLICATE_KEY_FILES',
      message: `Duplicate IndexNow key files detected (${discovered.length} files): ${conflictFiles.join(', ')}. Keep exactly one 32-hex IndexNow key file.`,
      hint: `Remove stale duplicate IndexNow .txt file(s) so only the single active key file remains${pinSource ? ` matching indexnow_key_hash in ${pinSource}` : ''}.`,
    }
  }

  if (!expectedHash) {
    return {
      id: 'seo.indexnow_key_pinned',
      passed: true,
      pinned: false,
      overridden: false,
      expected_hash: null,
      pin_source: null,
      discovered_files: discovered,
      message:
        discovered.length > 0
          ? `Detected IndexNow key file(s) (${discovered.map((d) => d.file).join(', ')}); tip: pin indexnow_key_hash="${discovered[0]!.key_hash}" in aisaas.lock or .aisaas/profile.yaml to guard against accidental key rotation.`
          : 'No indexnow_key_hash pinned in aisaas.lock or .aisaas/profile.yaml (skipped).',
    }
  }

  const matched = discovered.find(
    (d) => d.key_hash === expectedHash || d.raw_hash === expectedHash,
  )
  if (matched) {
    return {
      id: 'seo.indexnow_key_pinned',
      passed: true,
      pinned: true,
      overridden: false,
      expected_hash: expectedHash,
      pin_source: pinSource,
      discovered_files: discovered,
      message: `IndexNow key ${matched.file} matches pinned indexnow_key_hash in ${pinSource}.`,
    }
  }

  const code = discovered.length === 0 ? 'INDEXNOW_KEY_MISSING' : 'INDEXNOW_KEY_DRIFT'
  const detailReason =
    discovered.length === 0
      ? `Pinned IndexNow key file (public/<32hex>.txt matching ${expectedHash.slice(0, 12)}... in ${pinSource}) was deleted or is missing.`
      : `IndexNow key file drift detected: found ${discovered.map((d) => `${d.file} (${d.key_hash.slice(0, 12)}...)`).join(', ')}, expected ${expectedHash.slice(0, 12)}... from ${pinSource}.`

  if (opts.allowRotation) {
    return {
      id: 'seo.indexnow_key_pinned',
      passed: true,
      pinned: true,
      overridden: true,
      expected_hash: expectedHash,
      pin_source: pinSource,
      discovered_files: discovered,
      code,
      message: `Warning (--allow-indexnow-key-rotation): ${detailReason} Remember to update indexnow_key_hash in ${pinSource}.`,
    }
  }

  return {
    id: 'seo.indexnow_key_pinned',
    passed: false,
    pinned: true,
    overridden: false,
    expected_hash: expectedHash,
    pin_source: pinSource,
    discovered_files: discovered,
    code,
    message: `${detailReason} Refusing to proceed without --allow-indexnow-key-rotation.`,
    hint: `Restore the original IndexNow key file matching ${pinSource}, or pass --allow-indexnow-key-rotation if rotating intentionally (and update indexnow_key_hash).`,
  }
}

// ---------------------------------------------------------------------------
// Gate 4a: security.no_cf_redirect_error
// ---------------------------------------------------------------------------

export interface StaticSecurityViolation {
  file: string
  line: number
  snippet: string
}

export interface StaticSecurityAuditResult {
  id:
    | 'security.no_cf_redirect_error'
    | 'security.no_untrusted_xff'
    | 'db.no_unguarded_d1_like'
    | 'ssr.no_bare_new_date'
  passed: boolean
  scanned_files: number
  violations: StaticSecurityViolation[]
  message: string
  hint?: string
}

const CF_REDIRECT_ERROR_RE = /\bredirect\s*:\s*['"`]error['"`]/

/**
 * Scans Worker/server source files for `redirect: 'error'` which throws TypeError
 * on Cloudflare Workers runtime fetch().
 */
export function auditNoCfRedirectError(projectDir: string): StaticSecurityAuditResult {
  const files = collectFilesFromRoots(
    projectDir,
    ['server', 'worker', 'functions', 'src'],
    CODE_EXTS,
  )
  const violations: StaticSecurityViolation[] = []

  for (const file of files) {
    const lines = file.stripped.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (CF_REDIRECT_ERROR_RE.test(line)) {
        violations.push({
          file: file.relPath,
          line: i + 1,
          snippet: line.trim().slice(0, 120),
        })
      }
    }
  }

  const passed = violations.length === 0
  return {
    id: 'security.no_cf_redirect_error',
    passed,
    scanned_files: files.length,
    violations,
    message: passed
      ? `Zero unsupported Cloudflare Workers fetch({ redirect: 'error' }) calls across ${files.length} source file(s).`
      : `Found ${violations.length} unsupported Cloudflare Workers fetch option \`redirect: 'error'\`: ${violations.slice(0, 3).map((v) => `${v.file}:${v.line}`).join(', ')}.`,
    ...(passed
      ? {}
      : {
          hint: "Replace `redirect: 'error'` with `redirect: 'manual'` and validate response status/Location (or use `safeFetch` from `@aisaaskit/kit/ssrf`).",
        }),
  }
}

// ---------------------------------------------------------------------------
// Gate 4b: security.no_untrusted_xff
// ---------------------------------------------------------------------------

const UNTRUSTED_XFF_READ_RE =
  /(?:\.get\s*\(\s*['"`]x-forwarded-for['"`]\s*\)|\.header\s*\(\s*['"`]x-forwarded-for['"`]\s*\)|headers\s*\[\s*['"`]x-forwarded-for['"`]\s*\])/i

/**
 * Scans server/worker source files for raw `x-forwarded-for` header reads that bypass
 * `@aisaaskit/kit` `extractClientIp` (spoofable IP rate-limit bypass).
 */
export function auditNoUntrustedXff(projectDir: string): StaticSecurityAuditResult {
  const files = collectFilesFromRoots(
    projectDir,
    ['server', 'worker', 'functions', 'src/server', 'src/worker', 'src/api', 'src/index.ts', 'src/index.js'],
    CODE_EXTS,
  )
  const violations: StaticSecurityViolation[] = []

  for (const file of files) {
    const lines = file.stripped.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (UNTRUSTED_XFF_READ_RE.test(line)) {
        violations.push({
          file: file.relPath,
          line: i + 1,
          snippet: line.trim().slice(0, 120),
        })
      }
    }
  }

  const passed = violations.length === 0
  return {
    id: 'security.no_untrusted_xff',
    passed,
    scanned_files: files.length,
    violations,
    message: passed
      ? `Zero raw spoofable x-forwarded-for header reads across ${files.length} server/worker file(s).`
      : `Found ${violations.length} raw x-forwarded-for read(s) bypassing extractClientIp: ${violations.slice(0, 3).map((v) => `${v.file}:${v.line}`).join(', ')}.`,
    ...(passed
      ? {}
      : {
          hint: 'Replace raw `x-forwarded-for` reads with `extractClientIp(request)` from `@aisaaskit/kit/auth` (prefers `cf-connecting-ip`).',
        }),
  }
}

// ---------------------------------------------------------------------------
// Gate 4c: wrangler.prod_hygiene
// ---------------------------------------------------------------------------

export interface WranglerProdHygieneFinding {
  file: string
  scope: string
  custom_domains: string[]
  workers_dev: boolean | null
  message: string
}

export interface WranglerProdHygieneResult {
  id: 'wrangler.prod_hygiene'
  passed: boolean
  checked_configs: number
  findings: WranglerProdHygieneFinding[]
  message: string
  hint?: string
}

function extractCustomDomainsFromRoutes(routes: unknown): string[] {
  if (!Array.isArray(routes)) return []
  const domains: string[] = []
  for (const r of routes) {
    if (typeof r === 'string') {
      const cleaned = r.trim()
      if (cleaned && !/\.workers\.dev\b/i.test(cleaned)) {
        domains.push(cleaned)
      }
    } else if (r && typeof r === 'object') {
      const rec = r as Record<string, unknown>
      const pattern = typeof rec.pattern === 'string' ? rec.pattern.trim() : ''
      const zoneName = typeof rec.zone_name === 'string' ? rec.zone_name.trim() : ''
      const isCustom = rec.custom_domain === true || Boolean(pattern && !/\.workers\.dev\b/i.test(pattern))
      if (isCustom && (pattern || zoneName)) {
        domains.push(pattern || zoneName)
      }
    }
  }
  return domains
}

function inspectTomlWranglerProdHygiene(
  relPath: string,
  raw: string,
): WranglerProdHygieneFinding[] {
  const findings: WranglerProdHygieneFinding[] = []
  // Split into top-level and [env.<name>] sections
  const sections = new Map<string, string>()
  let currentScope = 'top-level'
  sections.set(currentScope, '')
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '')
    const secMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (secMatch) {
      const header = secMatch[1]!.trim()
      const envMatch = /^env\.([A-Za-z0-9_-]+)/.exec(header)
      if (envMatch) {
        currentScope = `env.${envMatch[1]!}`
      } else if (/^\[?routes\]?/.test(header)) {
        // [[routes]] attaches to top-level unless preceded by env.<x>.routes
        currentScope = 'top-level'
      }
      if (!sections.has(currentScope)) sections.set(currentScope, '')
      sections.set(currentScope, `${sections.get(currentScope)!}\n${line}`)
      continue
    }
    sections.set(currentScope, `${sections.get(currentScope)!}\n${line}`)
  }

  for (const [scope, body] of sections.entries()) {
    if (scope !== 'top-level' && scope !== 'env.production') continue
    const hasCustomDomain =
      /\bcustom_domain\s*=\s*true\b/i.test(body) ||
      /\bpattern\s*=\s*["'](?![^"']*\.workers\.dev)[^"']+\.[a-z]{2,}[^"']*["']/i.test(body) ||
      /\broute\s*=\s*["'](?![^"']*\.workers\.dev)[^"']+\.[a-z]{2,}[^"']*["']/i.test(body)
    if (!hasCustomDomain) continue

    const wdevMatch = /^\s*workers_dev\s*=\s*(true|false)\b/im.exec(body)
    const workersDev = wdevMatch ? wdevMatch[1]!.toLowerCase() === 'true' : null
    if (workersDev !== false) {
      const patterns = Array.from(
        body.matchAll(/\b(?:pattern|route)\s*=\s*["']([^"']+)["']/gi),
        (m) => m[1]!,
      )
      findings.push({
        file: relPath,
        scope,
        custom_domains: patterns.length > 0 ? patterns : ['custom_domain'],
        workers_dev: workersDev,
        message: `${relPath} (${scope}) binds custom domain route(s) without \`workers_dev = false\` (observed: ${workersDev === null ? 'unset/default true' : 'true'}).`,
      })
    }
  }
  return findings
}

/**
 * Checks production Cloudflare Workers configs that bind custom domains to ensure
 * `workers_dev: false` is explicitly set (prevents duplicate-content indexing and
 * unauthenticated bypass via `*.workers.dev` shadow hostnames).
 */
export function auditWranglerProdHygiene(projectDir: string): WranglerProdHygieneResult {
  const configs = resolveAllWranglerConfigPaths(projectDir)
  if (configs.length === 0) {
    return {
      id: 'wrangler.prod_hygiene',
      passed: true,
      checked_configs: 0,
      findings: [],
      message: 'No Wrangler config files detected (skipped).',
    }
  }

  const findings: WranglerProdHygieneFinding[] = []
  for (const cfg of configs) {
    let raw: string
    try {
      raw = readFileSync(cfg.absolute, 'utf8')
    } catch {
      continue
    }
    if (cfg.relative.endsWith('.toml')) {
      findings.push(...inspectTomlWranglerProdHygiene(cfg.relative, raw))
      continue
    }
    try {
      const parsed = parseJsonc(raw) as Record<string, unknown>
      const scopes: Array<{ scope: string; obj: Record<string, unknown> }> = [
        { scope: 'top-level', obj: parsed },
      ]
      const envMap =
        parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)
          ? (parsed.env as Record<string, unknown>)
          : null
      if (envMap?.production && typeof envMap.production === 'object') {
        scopes.push({
          scope: 'env.production',
          obj: envMap.production as Record<string, unknown>,
        })
      }

      for (const { scope, obj } of scopes) {
        const customDomains = [
          ...extractCustomDomainsFromRoutes(obj.routes),
          ...(typeof obj.route === 'string' && !/\.workers\.dev\b/i.test(obj.route)
            ? [obj.route]
            : []),
        ]
        if (customDomains.length === 0) continue
        const workersDev =
          typeof obj.workers_dev === 'boolean' ? obj.workers_dev : null
        if (workersDev !== false) {
          findings.push({
            file: cfg.relative,
            scope,
            custom_domains: customDomains,
            workers_dev: workersDev,
            message: `${cfg.relative} (${scope}) binds custom domain(s) [${customDomains.join(', ')}] without \`"workers_dev": false\` (observed: ${workersDev === null ? 'unset/default true' : 'true'}).`,
          })
        }
      }
    } catch {
      // ignore unparseable wrangler jsonc (handled by env check)
    }
  }

  const passed = findings.length === 0
  return {
    id: 'wrangler.prod_hygiene',
    passed,
    checked_configs: configs.length,
    findings,
    message: passed
      ? `Wrangler production hygiene passed across ${configs.length} config(s) (custom-domain workers enforce workers_dev: false).`
      : `Wrangler production hygiene failed: ${findings.map((f) => f.message).join(' | ')}`,
    ...(passed
      ? {}
      : {
          hint: 'Set `"workers_dev": false` (JSON/JSONC) or `workers_dev = false` (TOML) on production Workers bound to custom domains.',
        }),
  }
}

// ---------------------------------------------------------------------------
// Gate 5: sdk.local_version_drift (with --security patch check)
// ---------------------------------------------------------------------------

export interface LocalSdkDriftFinding {
  package: string
  declared: string | null
  installed: string | null
  recommended: string
  min_required: string
  kind: 'declared_installed_drift' | 'lock_drift' | 'missing_security_patch' | 'blocked_version'
  severity: 'error' | 'warning'
  message: string
}

export interface LocalSdkVersionDriftResult {
  id: 'sdk.local_version_drift'
  passed: boolean
  security_mode: boolean
  missing_security_patches: LocalSdkDriftFinding[]
  drift_findings: LocalSdkDriftFinding[]
  lock_sdk_version: string | null
  recommended_upgrade_command: string | null
  message: string
}

function stripRangePrefix(spec: string | null): string | null {
  if (!spec) return null
  const trimmed = spec.trim()
  if (/^(?:workspace|file|link):/i.test(trimmed)) return null
  const cleaned = trimmed.replace(/^[~^>=<\sv]+/, '')
  return parseSemver(cleaned) ? cleaned : null
}

/**
 * Detects local SDK version drift between `package.json`, installed `node_modules/@aisaaskit/*`,
 * `aisaas.lock`, and policy security baselines (`min_required` / `blocked_versions`).
 * Under `--security`, elevates missing security patches and emits a one-command upgrade remediation.
 */
export function auditLocalSdkVersionDrift(
  projectDir: string,
  opts: { security?: boolean; policyPath?: string } = {},
): LocalSdkVersionDriftResult {
  const dir = resolve(projectDir)
  const securityMode = Boolean(opts.security)
  const inspection = inspectProjectSdkVersions(dir, { policyPath: opts.policyPath })
  const findings: LocalSdkDriftFinding[] = []
  const missingSecurityPatches: LocalSdkDriftFinding[] = []

  const pkgJsonPath = resolve(dir, 'package.json')
  let allDeps: Record<string, string> = {}
  if (existsSync(pkgJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      allDeps = { ...(parsed.devDependencies ?? {}), ...(parsed.dependencies ?? {}) }
    } catch {
      allDeps = {}
    }
  }

  for (const pkgCheck of inspection.report.packages) {
    const pkgName = pkgCheck.package as GovernedSdkPackageName
    if (!SDK_GOVERNED_PACKAGES.includes(pkgName)) continue
    const legacyName = LEGACY_SDK_PACKAGE_ALIASES[pkgName]
    const declaredRaw = pkgCheck.declared ?? allDeps[pkgName] ?? allDeps[legacyName] ?? null
    const declaredNorm = stripRangePrefix(declaredRaw)
    const installed = pkgCheck.installed
    const effectiveVersion = installed ?? declaredNorm

    // 1. Declared vs installed local node_modules drift
    if (declaredNorm && installed && compareSemver(installed, declaredNorm) < 0) {
      findings.push({
        package: pkgName,
        declared: declaredRaw,
        installed,
        recommended: pkgCheck.recommended,
        min_required: pkgCheck.min_required,
        kind: 'declared_installed_drift',
        severity: 'error',
        message: `${pkgName} declares ${declaredRaw} in package.json but node_modules has older ${installed} (stale install).`,
      })
    }

    // 2. Blocked version / below min_required security patch
    const isBlocked = pkgCheck.status === 'blocked_min_required'
    const belowMin =
      Boolean(effectiveVersion && parseSemver(effectiveVersion)) &&
      compareSemver(effectiveVersion!, pkgCheck.min_required) < 0
    if (isBlocked || belowMin) {
      const f: LocalSdkDriftFinding = {
        package: pkgName,
        declared: declaredRaw,
        installed,
        recommended: pkgCheck.recommended,
        min_required: pkgCheck.min_required,
        kind: isBlocked && !belowMin ? 'blocked_version' : 'missing_security_patch',
        severity: 'error',
        message: `${pkgName}@${effectiveVersion ?? 'unknown'} is missing required security patches (min_required: ${pkgCheck.min_required}, recommended: ${pkgCheck.recommended}).`,
      }
      findings.push(f)
      missingSecurityPatches.push(f)
    } else if (
      securityMode &&
      effectiveVersion &&
      parseSemver(effectiveVersion) &&
      compareSemver(effectiveVersion, pkgCheck.recommended) < 0
    ) {
      const f: LocalSdkDriftFinding = {
        package: pkgName,
        declared: declaredRaw,
        installed,
        recommended: pkgCheck.recommended,
        min_required: pkgCheck.min_required,
        kind: 'missing_security_patch',
        severity: 'error',
        message: `${pkgName}@${effectiveVersion} lags behind security-patched recommended release ${pkgCheck.recommended}.`,
      }
      findings.push(f)
      missingSecurityPatches.push(f)
    }
  }

  // 3. aisaas.lock sdk_version drift vs installed/declared @aisaaskit/core or @aisaaskit/kit
  const lockSdk = inspection.lock_sdk_version
  const kitCheck = inspection.report.packages.find((p) => p.package === '@aisaaskit/kit')
  const coreCheck = inspection.report.packages.find((p) => p.package === '@aisaaskit/core')
  const activeSdkVersion =
    kitCheck?.installed ??
    coreCheck?.installed ??
    stripRangePrefix(kitCheck?.declared ?? coreCheck?.declared ?? null)
  if (
    lockSdk &&
    parseSemver(lockSdk) &&
    activeSdkVersion &&
    parseSemver(activeSdkVersion) &&
    compareSemver(lockSdk, activeSdkVersion) < 0
  ) {
    findings.push({
      package: 'aisaas.lock',
      declared: lockSdk,
      installed: activeSdkVersion,
      recommended: kitCheck?.recommended ?? activeSdkVersion,
      min_required: kitCheck?.min_required ?? activeSdkVersion,
      kind: 'lock_drift',
      severity: securityMode ? 'error' : 'warning',
      message: `aisaas.lock sdk_version (${lockSdk}) is stale behind local SDK (${activeSdkVersion}); refresh lockfile via upgrade.`,
    })
  }

  const blockingFindings = findings.filter((f) => f.severity === 'error')
  const passed = blockingFindings.length === 0
  const recommendedCmd =
    findings.length > 0
      ? securityMode || missingSecurityPatches.length > 0
        ? 'aisaaskit project upgrade --security --apply --install'
        : 'aisaaskit project upgrade --apply --install'
      : null

  return {
    id: 'sdk.local_version_drift',
    passed,
    security_mode: securityMode,
    missing_security_patches: missingSecurityPatches,
    drift_findings: findings,
    lock_sdk_version: lockSdk,
    recommended_upgrade_command: recommendedCmd,
    message: passed
      ? findings.length > 0
        ? `Local SDK drift warning (${findings.length}): ${findings.map((f) => f.message).join(' ')} Run \`${recommendedCmd}\`.`
        : `No local SDK version drift detected${securityMode ? ' (security patch baseline satisfied)' : ''}.`
      : `Local SDK version drift / missing security patch detected (${blockingFindings.length}): ${blockingFindings.map((f) => f.message).join(' ')} Remediation: \`${recommendedCmd}\`.`,
  }
}

// ---------------------------------------------------------------------------
// Gate 6: billing.byo_vs_managed_parity
// ---------------------------------------------------------------------------

export interface ByoManagedParityViolation {
  code: 'BYO_ZERO_CREDIT_CODE_MISMATCH' | 'MIT_OR_ROADMAP_MISLABELED_PAID'
  file: string
  line?: number
  message: string
}

export interface ByoManagedParityResult {
  id: 'billing.byo_vs_managed_parity'
  applicable: boolean
  passed: boolean
  checked_files: number
  violations: ByoManagedParityViolation[]
  message: string
}

const BYO_ZERO_CR_DOC_RE =
  /\b(?:byo|byok|bring\s+your\s+own)\b[^\n]{0,80}\b(?:0\s*cr(?:edits?)?|free|no\s+credits?)\b|\b(?:0\s*cr(?:edits?)?)\b[^\n]{0,50}\b(?:byo|byok)\b/i

const BYO_BRANCH_IN_CODE_RE =
  /\b(?:byo|byok|isByok|useByok|userApiKey|customApiKey|byoMode)\b/i

const BYO_EXEMPTS_CREDITS_RE =
  /(?:if\s*\([^)]*(?:byo|byok|userApiKey|customApiKey)[^)]*\)[\s\S]{0,220}?(?:return|0|skip|free|credits\s*[:=]\s*0|cost\s*[:=]\s*0|BYOK_NOT_SUPPORTED))|(?:(?:byo|byok|userApiKey|customApiKey)[\s\S]{0,120}?\?\s*0\s*:)/i

const MIT_OR_ROADMAP_LINE_RE = /\b(?:mit\s+(?:open\s+core|licensed?|module)|roadmap|coming\s+soon|planned\s+feature)\b/i
const PAID_CHARGE_CLAIM_RE =
  /(?:\$\d+(?:\.\d+)?\s*(?:\/\s*(?:mo|month|yr|year|pack))|\b(?:pro\s+only|paid\s+only|requires\s+pro|buy\s+now)\b|\b[1-9]\d*\s*cr(?:edits?)?\b)/i
const EXPLICIT_FREE_OVERRIDE_RE =
  /(?:\$0\b|0\s*cr(?:edits?)?|forever\s+free|free\s+forever|\bvs\.?\s+optional|\bmit\s+open\s+core\s*\(\s*`?\$0)/i

/**
 * Validates parity between site pricing/docs copy and server billing code:
 * 1. If pricing/docs claim BYO/BYOK is `0 cr` / free while server code handles BYO without
 *    a `0 cr` exemption or explicit fail-closed guard, flags `BYO_ZERO_CREDIT_CODE_MISMATCH`.
 * 2. Prevents MIT open-source modules or Roadmap/Coming-Soon items from being mislabeled
 *    as paid / credit-charged / Pro-only deliverables (`MIT_OR_ROADMAP_MISLABELED_PAID`).
 */
export function auditByoVsManagedParity(projectDir: string): ByoManagedParityResult {
  const docAndUiFiles = collectFilesFromRoots(
    projectDir,
    ['README.md', 'docs', 'public/llms.txt', 'web/src', 'src/pages', 'src/components'],
    DOC_AND_UI_EXTS,
    5,
  )
  const serverFiles = collectFilesFromRoots(
    projectDir,
    ['server', 'worker', 'shared', 'src/server', 'src/api'],
    CODE_EXTS,
    5,
  )

  const violations: ByoManagedParityViolation[] = []
  let docsClaimByoZeroCr = false
  let byoClaimFile = ''

  for (const file of docAndUiFiles) {
    const lines = file.raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (BYO_ZERO_CR_DOC_RE.test(line)) {
        docsClaimByoZeroCr = true
        if (!byoClaimFile) byoClaimFile = file.relPath
      }
      // Check for MIT module or Roadmap / Coming Soon mislabeled as paid on the same pricing/table row
      if (
        MIT_OR_ROADMAP_LINE_RE.test(line) &&
        PAID_CHARGE_CLAIM_RE.test(line) &&
        !EXPLICIT_FREE_OVERRIDE_RE.test(line)
      ) {
        violations.push({
          code: 'MIT_OR_ROADMAP_MISLABELED_PAID',
          file: file.relPath,
          line: i + 1,
          message: `${file.relPath}:${i + 1} mixes MIT/Roadmap/Coming-Soon marker with a paid/credit charge claim: "${line.trim().slice(0, 110)}"`,
        })
      }
    }
  }

  if (docsClaimByoZeroCr && serverFiles.length > 0) {
    const combinedServer = serverFiles.map((f) => f.stripped).join('\n')
    const hasCreditsDeduction = /\b(?:reserve|commit|deductCredits|chargeCredits|consumeCredits|resolvePlanAQuotaOrCredits|withCreditReservation)\b/.test(
      combinedServer,
    )
    const hasByoHandling = BYO_BRANCH_IN_CODE_RE.test(combinedServer)
    const hasByoExemption = BYO_EXEMPTS_CREDITS_RE.test(combinedServer)

    if (hasCreditsDeduction && hasByoHandling && !hasByoExemption) {
      const offender = serverFiles.find((f) => BYO_BRANCH_IN_CODE_RE.test(f.stripped))
      violations.push({
        code: 'BYO_ZERO_CREDIT_CODE_MISMATCH',
        file: offender?.relPath ?? byoClaimFile,
        message: `Docs/pricing (${byoClaimFile}) claim BYO/BYOK is 0 cr / free, but backend billing code (${offender?.relPath ?? 'server/'}) references BYO without a 0-credit exemption or fail-closed guard.`,
      })
    }
  }

  const passed = violations.length === 0
  const applicable = docsClaimByoZeroCr || violations.length > 0
  return {
    id: 'billing.byo_vs_managed_parity',
    applicable,
    passed,
    checked_files: docAndUiFiles.length + serverFiles.length,
    violations,
    message: passed
      ? `BYO vs Platform-Managed pricing & MIT/Roadmap billing parity verified across ${docAndUiFiles.length + serverFiles.length} file(s).`
      : `Billing parity violation(s) detected (${violations.length}): ${violations.map((v) => v.message).join(' | ')}`,
  }
}

// ---------------------------------------------------------------------------
// Gate 7: db.no_unguarded_d1_like
// ---------------------------------------------------------------------------

const DYNAMIC_D1_LIKE_RE = /\b(?:NOT\s+)?I?LIKE\s+(?:\?\d*|\$\{[^}]+\}|['"`]%['"`]\s*\|\|\s*\?\d*)/i
const D1_LIKE_SQL_CONTEXT_RE =
  /\bSELECT\b[\s\S]{1,300}\bFROM\b|\bDELETE\s+FROM\b|\bUPDATE\s+[A-Za-z_"`[\]]+\s+SET\b|\bINSERT\s+INTO\b|\bHAVING\b|\b(?:INNER|LEFT|RIGHT|CROSS)\s+JOIN\b|\b(?:GROUP|ORDER)\s+BY\b|\.(?:prepare|batch|exec)\s*\(|(?:^|[\s(])(?:WHERE|AND|OR)\s+[A-Za-z_][A-Za-z0-9_."`[\]()]*\s+(?:NOT\s+)?I?LIKE\b/i
const D1_LIKE_GUARD_RE =
  /\b(?:escapeLike|sanitizeLike|buildSafeLike|escapeSqlLike|truncateLikePattern)\b/i

/**
 * Lightweight static security guardrail detecting unguarded dynamic SQL `LIKE ?`
 * patterns in `server/` and `worker/` (prone to D1/SQLite wildcard injection or
 * `LIKE or GLOB pattern too complex` runtime crashes on untrusted input).
 */
export function auditNoUnguardedD1Like(projectDir: string): StaticSecurityAuditResult {
  const files = collectFilesFromRoots(
    projectDir,
    ['server', 'worker', 'functions', 'src/server', 'src/worker', 'src/api'],
    CODE_EXTS,
  )
  const violations: StaticSecurityViolation[] = []

  for (const file of files) {
    const rawLines = file.raw.split(/\r?\n/)
    const strippedLines = file.stripped.split(/\r?\n/)
    for (let i = 0; i < strippedLines.length; i += 1) {
      const line = strippedLines[i] ?? ''
      if (!DYNAMIC_D1_LIKE_RE.test(line)) continue
      const sqlContextWindow = strippedLines
        .slice(Math.max(0, i - 6), Math.min(strippedLines.length, i + 4))
        .join('\n')
      if (!D1_LIKE_SQL_CONTEXT_RE.test(sqlContextWindow)) {
        continue
      }
      const rawLine = rawLines[i] ?? ''
      const prevRaw = i > 0 ? (rawLines[i - 1] ?? '') : ''
      if (/aisaas-(?:ignore|allow)\s+db\.no_unguarded_d1_like/i.test(`${prevRaw}\n${rawLine}`)) {
        continue
      }
      const guardWindow = strippedLines
        .slice(Math.max(0, i - 3), Math.min(strippedLines.length, i + 4))
        .join('\n')
      if (D1_LIKE_GUARD_RE.test(guardWindow)) {
        continue
      }
      violations.push({
        file: file.relPath,
        line: i + 1,
        snippet: line.trim().slice(0, 120),
      })
    }
  }

  const passed = violations.length === 0
  return {
    id: 'db.no_unguarded_d1_like',
    passed,
    scanned_files: files.length,
    violations,
    message: passed
      ? `Zero unguarded dynamic D1 LIKE ? queries across ${files.length} server/worker file(s).`
      : `Found ${violations.length} unguarded dynamic D1 LIKE ? query(s): ${violations.slice(0, 3).map((v) => `${v.file}:${v.line}`).join(', ')}.`,
    ...(passed
      ? {}
      : {
          hint: "Prefer exact equality (`= ?`), bounded prefix filters (`>= ? AND < ?`), or escape/bound wildcards with `ESCAPE '\\'` + `escapeLike(...)` to prevent D1 LIKE pattern complexity errors.",
        }),
  }
}

// ---------------------------------------------------------------------------
// Gate 8: ssr.no_bare_new_date
// ---------------------------------------------------------------------------

const SSR_COMPONENT_EXTS = new Set(['.tsx', '.jsx', '.astro'])
const BARE_NEW_DATE_RE = /\bnew\s+Date\s*\(\s*\)/g
const SAFE_CALLBACK_WRAPPER_RE =
  /\b(?:useEffect|useLayoutEffect|useCallback|addEventListener|setTimeout|setInterval)\s*\(|\b(?:on[A-Z][A-Za-z0-9]*)\s*=\s*\{|\b(?:async\s+)?function\s+handle[A-Z][A-Za-z0-9]*\b|\b(?:const|let|var)\s+handle[A-Z][A-Za-z0-9]*\s*=/

function isInsideDeferredOrHandlerBlock(
  lines: readonly string[],
  lineIdx: number,
  matchIndex: number,
): boolean {
  // Walk backwards through enclosing `{ ... }` blocks while maintaining `minBalance`
  // so closed sibling blocks (e.g. an earlier `useEffect(() => { ... }, [])`) never
  // falsely exempt a render-body `new Date()`.
  let balance = 0
  let minBalance = 0
  const maxLookback = Math.max(0, lineIdx - 40)

  const currentLine = lines[lineIdx] ?? ''
  const beforeNewDate = currentLine.slice(0, matchIndex)
  let parenBalance = 0
  let minParenBalance = 0
  for (let c = beforeNewDate.length - 1; c >= 0; c -= 1) {
    const ch = beforeNewDate[c]
    if (ch === '}') {
      balance += 1
    } else if (ch === '{') {
      balance -= 1
      if (balance < minBalance) {
        minBalance = balance
        if (SAFE_CALLBACK_WRAPPER_RE.test(beforeNewDate.slice(0, c + 1))) {
          return true
        }
      }
    } else if (ch === ')') {
      parenBalance += 1
    } else if (ch === '(') {
      parenBalance -= 1
      if (parenBalance < minParenBalance) {
        minParenBalance = parenBalance
        if (SAFE_CALLBACK_WRAPPER_RE.test(beforeNewDate.slice(0, c + 1))) {
          return true
        }
      }
    }
  }

  for (let i = lineIdx - 1; i >= maxLookback; i -= 1) {
    const line = lines[i] ?? ''
    let exitedEnclosing = false
    for (let c = line.length - 1; c >= 0; c -= 1) {
      if (line[c] === '}') {
        balance += 1
      } else if (line[c] === '{') {
        balance -= 1
        if (balance < minBalance) {
          minBalance = balance
          exitedEnclosing = true
        }
      }
    }
    if (exitedEnclosing) {
      const headerWindow = `${i > 0 ? lines[i - 1] ?? '' : ''}\n${line}`
      if (SAFE_CALLBACK_WRAPPER_RE.test(headerWindow)) {
        return true
      }
    }
  }
  return false
}

/**
 * Lightweight static SSR hydration guardrail detecting bare `new Date()` in prerendered
 * component render bodies (excluding `useEffect` / event handler callbacks and deterministic
 * `new Date().getUTCFullYear()` copyright years).
 */
export function auditNoBareNewDate(projectDir: string): StaticSecurityAuditResult {
  const files = collectFilesFromRoots(
    projectDir,
    ['web/src', 'src/pages', 'src/components', 'app', 'site/src'],
    SSR_COMPONENT_EXTS,
  )
  const violations: StaticSecurityViolation[] = []

  for (const file of files) {
    const rawLines = file.raw.split(/\r?\n/)
    const strippedLines = file.stripped.split(/\r?\n/)
    for (let i = 0; i < strippedLines.length; i += 1) {
      const line = strippedLines[i] ?? ''
      const rawLine = rawLines[i] ?? ''
      const prevRaw = i > 0 ? (rawLines[i - 1] ?? '') : ''
      if (/aisaas-(?:ignore|allow)\s+ssr\.no_bare_new_date/i.test(`${prevRaw}\n${rawLine}`)) {
        continue
      }
      BARE_NEW_DATE_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = BARE_NEW_DATE_RE.exec(line)) !== null) {
        // Allow deterministic UTC copyright year `new Date().getUTCFullYear()`
        const afterMatch = line.slice(match.index + match[0].length)
        if (/^\s*\.\s*getUTCFullYear\s*\(\s*\)/.test(afterMatch)) continue
        if (isInsideDeferredOrHandlerBlock(strippedLines, i, match.index)) {
          continue
        }
        violations.push({
          file: file.relPath,
          line: i + 1,
          snippet: line.trim().slice(0, 120),
        })
        break
      }
    }
  }

  const passed = violations.length === 0
  return {
    id: 'ssr.no_bare_new_date',
    passed,
    scanned_files: files.length,
    violations,
    message: passed
      ? `Zero bare new Date() calls in SSR component render bodies across ${files.length} component file(s).`
      : `Found ${violations.length} bare new Date() call(s) in SSR render body: ${violations.slice(0, 3).map((v) => `${v.file}:${v.line}`).join(', ')}.`,
    ...(passed
      ? {}
      : {
          hint: 'Move bare `new Date()` into `useEffect` / event handlers, pass a serialized server timestamp prop, or use a fixed UTC build constant to prevent SSR hydration mismatches.',
        }),
  }
}
