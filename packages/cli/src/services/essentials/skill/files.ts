import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../../core/argv.js'
import { authRequiredError } from '../../../core/auth-required.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveOptionalConsoleCredentials,
  type ConsoleConnection,
} from '../../../core/console-client.js'
import { CLI_API_VERSION, CLI_VERSION, resolveSkillsDir } from '../../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import { CommandRegistry, type CommandContext, type PluginStatusEntry } from '../../../core/registry.js'
import { parseYaml, stringifyYaml } from '../../../core/yaml.js'
import { resolveControlPlaneCredentials } from '../../../core/console-client.js'
import { detectProjectPlugins } from '../../project/version-policy.js'

import * as skillTypes from './types.js'
import {
  AGENT_SKILL_DIRS,
  assertValidSkillId,
  findLegacyRenamedSkillDirs,
  GLOBAL_AGENT_SKILL_DIRS,
  KNOWN_PLUGIN_SERVICES,
  LEGACY_GLOBAL_ANTIGRAVITY_SKILL_DIR,
  MAX_SKILL_REFERENCE_DEPTH,
  MAX_SKILL_REFERENCE_FILES,
  MAX_SYMLINK_HOPS,
  normalizePluginDomain,
  REPLACED_SKILL_DIRS,
  resolveInvocationPluginService,
  resolveSkillHomeDir,
  shellQuote,
  SUPPORTED_SKILL_AGENTS,
  VALID_SKILL_LAYERS,
  VALID_SKILL_ROLE_GROUPS,
  type LegacyRenamedSkillDir,
  type SkillLayer,
  type SkillManifest,
  type SkillRoleGroup,
} from './types.js'

export function resolveRealPathStrict(targetPath: string, depth = 0): string {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new CliExecutionError({
      code: 'SKILL_PATH_ESCAPE',
      category: 'args',
      reason: `Excessive symlink indirection or loop detected while resolving "${targetPath}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const abs = resolve(targetPath)
  try {
    return realpathSync(abs)
  } catch {
    // Path does not exist yet or traverses a dangling symlink; resolve deepest existing ancestor.
  }
  const tail: string[] = []
  let cur = abs
  while (true) {
    let lstat: ReturnType<typeof lstatSync> | null = null
    try {
      lstat = lstatSync(cur)
    } catch {
      lstat = null
    }
    if (lstat) {
      if (lstat.isSymbolicLink()) {
        const linkTarget = readlinkSync(cur)
        const resolvedLink = isAbsolute(linkTarget)
          ? resolve(linkTarget)
          : resolve(dirname(cur), linkTarget)
        const realLink = resolveRealPathStrict(resolvedLink, depth + 1)
        return join(realLink, ...tail)
      }
      return join(realpathSync(cur), ...tail)
    }
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(relative(parent, cur))
    cur = parent
  }
}

export function assertPathWithinRoot(
  rootDir: string,
  targetPath: string,
  label: string,
  opts?: { allowSelf?: boolean },
): string {
  const realRoot = resolveRealPathStrict(rootDir)
  const realTarget = resolveRealPathStrict(targetPath)
  const rel = relative(realRoot, realTarget)
  const relPosix = rel.split('\\').join('/')
  const escapes =
    isAbsolute(rel) ||
    relPosix === '..' ||
    relPosix.startsWith('../') ||
    (!opts?.allowSelf && relPosix === '')
  if (escapes) {
    throw new CliExecutionError({
      code: 'SKILL_PATH_ESCAPE',
      category: 'args',
      reason: `Path escape detected for ${label}: "${targetPath}" resolves outside "${rootDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return realTarget
}

export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function collectSkillReferenceFiles(skillDir: string): string[] {
  const realSkillDir = resolveRealPathStrict(skillDir)
  const refsRoot = join(skillDir, 'references')
  let refsLstat: ReturnType<typeof lstatSync>
  try {
    refsLstat = lstatSync(refsRoot)
  } catch {
    return []
  }
  const realRefsRoot = assertPathWithinRoot(realSkillDir, refsRoot, 'references directory')
  if (refsLstat.isSymbolicLink()) {
    try {
      if (!statSync(refsRoot).isDirectory()) return []
    } catch {
      return []
    }
  } else if (!refsLstat.isDirectory()) {
    return []
  }

  const collected: string[] = []
  const visitedDirs = new Set<string>([realRefsRoot])
  const walk = (absDir: string, depth: number): void => {
    if (depth > MAX_SKILL_REFERENCE_DEPTH) {
      throw new CliExecutionError({
        code: 'SKILL_REFERENCE_LIMIT_EXCEEDED',
        category: 'args',
        reason: `Skill references directory exceeds maximum nesting depth (${MAX_SKILL_REFERENCE_DEPTH}) at "${absDir}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const entry of entries) {
      const fullPath = join(absDir, entry.name)
      if (entry.isSymbolicLink()) {
        const realEntry = assertPathWithinRoot(realSkillDir, fullPath, 'reference symlink')
        let st: ReturnType<typeof statSync>
        try {
          st = statSync(fullPath)
        } catch {
          // Dangling symlink pointing inside skillDir: skip safely
          continue
        }
        if (st.isDirectory()) {
          if (visitedDirs.has(realEntry)) {
            throw new CliExecutionError({
              code: 'SKILL_PATH_ESCAPE',
              category: 'args',
              reason: `Symlink directory cycle detected in skill references at "${fullPath}".`,
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
          visitedDirs.add(realEntry)
          walk(fullPath, depth + 1)
        } else if (st.isFile() && entry.name.endsWith('.md')) {
          if (collected.length >= MAX_SKILL_REFERENCE_FILES) {
            throw new CliExecutionError({
              code: 'SKILL_REFERENCE_LIMIT_EXCEEDED',
              category: 'args',
              reason: `Skill references directory exceeds maximum file limit (${MAX_SKILL_REFERENCE_FILES}).`,
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
          const relPosix = relative(skillDir, fullPath).split('\\').join('/')
          collected.push(relPosix)
        }
      } else if (entry.isDirectory()) {
        const realEntry = assertPathWithinRoot(realSkillDir, fullPath, 'reference directory')
        if (visitedDirs.has(realEntry)) {
          throw new CliExecutionError({
            code: 'SKILL_PATH_ESCAPE',
            category: 'args',
            reason: `Directory cycle detected in skill references at "${fullPath}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        visitedDirs.add(realEntry)
        walk(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        assertPathWithinRoot(realSkillDir, fullPath, 'reference file')
        if (collected.length >= MAX_SKILL_REFERENCE_FILES) {
          throw new CliExecutionError({
            code: 'SKILL_REFERENCE_LIMIT_EXCEEDED',
            category: 'args',
            reason: `Skill references directory exceeds maximum file limit (${MAX_SKILL_REFERENCE_FILES}).`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const relPosix = relative(skillDir, fullPath).split('\\').join('/')
        collected.push(relPosix)
      }
    }
  }
  walk(refsRoot, 0)
  return collected.sort((a, b) => a.localeCompare(b))
}

export function collectSkillFiles(skillDir: string): string[] {
  const baseFiles = ['manifest.yaml', 'SKILL.md'].filter((f) => existsSync(join(skillDir, f)))
  const refFiles = collectSkillReferenceFiles(skillDir)
  return [...baseFiles, ...refFiles]
}

export function computeSkillDigest(skillDir: string): string {
  const hash = createHash('sha256')
  const files = collectSkillFiles(skillDir)
  for (const f of files) {
    const absFile = join(skillDir, f)
    assertPathWithinRoot(skillDir, absFile, f)
    hash.update(f + '\0')
    hash.update(readFileSync(absFile))
  }
  return hash.digest('hex')
}

export function computeSkillFileDigests(skillDir: string): Record<string, string> {
  const digests: Record<string, string> = {}
  for (const f of collectSkillFiles(skillDir)) {
    const absFile = join(skillDir, f)
    assertPathWithinRoot(skillDir, absFile, f)
    digests[f] = sha256File(absFile)
  }
  return digests
}

export interface SkillConflictDiff {
  agent: string
  skill_id: string
  file: string
  relative_file: string
  kind: 'modified' | 'extra_local_file'
  source_sha256: string | null
  target_sha256: string
  source_bytes: number | null
  target_bytes: number
  source_lines: number | null
  target_lines: number
  added_lines_estimate: number
  removed_lines_estimate: number
  summary: string
}

export function buildSkillConflictDiff(opts: {
  agent: string
  skillId: string
  srcFile: string | null
  destFile: string
  relativeFile: string
  kind: 'modified' | 'extra_local_file'
}): SkillConflictDiff {
  const targetBuf = readFileSync(opts.destFile)
  const targetSha = createHash('sha256').update(targetBuf).digest('hex')
  const targetText = targetBuf.toString('utf8')
  const targetLines = targetText.length === 0 ? [] : targetText.split(/\r?\n/)

  if (opts.kind === 'extra_local_file' || !opts.srcFile) {
    return {
      agent: opts.agent,
      skill_id: opts.skillId,
      file: opts.destFile,
      relative_file: opts.relativeFile,
      kind: 'extra_local_file',
      source_sha256: null,
      target_sha256: targetSha,
      source_bytes: null,
      target_bytes: targetBuf.length,
      source_lines: null,
      target_lines: targetLines.length,
      added_lines_estimate: targetLines.length,
      removed_lines_estimate: 0,
      summary: `extra local file not in source (${targetLines.length} lines, sha256:${targetSha.slice(0, 12)})`,
    }
  }

  const srcBuf = readFileSync(opts.srcFile)
  const srcSha = createHash('sha256').update(srcBuf).digest('hex')
  const srcText = srcBuf.toString('utf8')
  const srcLines = srcText.length === 0 ? [] : srcText.split(/\r?\n/)

  const srcCounts = new Map<string, number>()
  for (const line of srcLines) {
    srcCounts.set(line, (srcCounts.get(line) ?? 0) + 1)
  }
  let added = 0
  for (const line of targetLines) {
    const rem = srcCounts.get(line) ?? 0
    if (rem > 0) srcCounts.set(line, rem - 1)
    else added++
  }
  let removed = 0
  for (const rem of srcCounts.values()) {
    removed += rem
  }

  return {
    agent: opts.agent,
    skill_id: opts.skillId,
    file: opts.destFile,
    relative_file: opts.relativeFile,
    kind: 'modified',
    source_sha256: srcSha,
    target_sha256: targetSha,
    source_bytes: srcBuf.length,
    target_bytes: targetBuf.length,
    source_lines: srcLines.length,
    target_lines: targetLines.length,
    added_lines_estimate: added,
    removed_lines_estimate: removed,
    summary: `modified (~+${added}/-${removed} lines, local sha256:${targetSha.slice(0, 12)} != source sha256:${srcSha.slice(0, 12)})`,
  }
}

export function readSkillReferencesMap(skillDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const relPath of collectSkillReferenceFiles(skillDir)) {
    const absFile = join(skillDir, relPath)
    assertPathWithinRoot(skillDir, absFile, relPath)
    out[relPath] = readFileSync(absFile, 'utf8')
  }
  return out
}

export function computeCloudSkillDigest(
  manifestYaml: string,
  skillMd: string,
  references: Record<string, string>,
): string {
  const sortedRefs = Object.keys(references)
    .sort()
    .map((k) => [k, references[k]] as const)
  const canonicalPayload = JSON.stringify({
    manifest_yaml: manifestYaml,
    skill_md: skillMd,
    references: sortedRefs,
  })
  return createHash('sha256').update(canonicalPayload).digest('hex')
}

export function computeCloudSkillDigestFromDir(skillDir: string): string | null {
  const manifestPath = join(skillDir, 'manifest.yaml')
  const skillMdPath = join(skillDir, 'SKILL.md')
  if (!existsSync(manifestPath) || !existsSync(skillMdPath)) return null
  assertPathWithinRoot(skillDir, manifestPath, 'manifest.yaml')
  assertPathWithinRoot(skillDir, skillMdPath, 'SKILL.md')
  const manifestYaml = readFileSync(manifestPath, 'utf8')
  const skillMd = readFileSync(skillMdPath, 'utf8')
  const references = readSkillReferencesMap(skillDir)
  return computeCloudSkillDigest(manifestYaml, skillMd, references)
}

export const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/

export function bumpSemver(version: string, bump: 'patch' | 'minor' | 'major'): string {
  const match = SEMVER_RE.exec(version.trim())
  if (!match) {
    return bump === 'major' ? '2.0.0' : bump === 'minor' ? '1.1.0' : '1.0.1'
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (bump === 'major') return `${major + 1}.0.0`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

export function updateManifestVersionYaml(manifestYaml: string, nextVersion: string): string {
  const versionLineRe = /^(\s*version\s*:\s*)(["']?)[^\r\n"'#]+\2(\s*(?:#.*)?)$/m
  if (versionLineRe.test(manifestYaml)) {
    return manifestYaml.replace(versionLineRe, `$1$2${nextVersion}$2$3`)
  }
  const suffix = manifestYaml.endsWith('\n') ? '' : '\n'
  return `version: ${nextVersion}\n${manifestYaml}${suffix}`
}

export function slugifyKnowhowTopic(rawTopic: string): string | null {
  let clean = rawTopic
    .trim()
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
  if (clean.startsWith('references/')) {
    clean = clean.slice('references/'.length)
  }
  if (clean.endsWith('.md')) {
    clean = clean.slice(0, -'.md'.length)
  }
  if (clean.includes('..') || clean.includes('/')) {
    return null
  }
  const slug = clean
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  if (!slug || !/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
    return null
  }
  return slug
}

export function sanitizeRelativeRefPath(rawPath: string): string | null {
  const cleaned = rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
  if (!cleaned) return null
  const segments = cleaned.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  return cleaned
}

export function writeSkillFilesToDir(
  destDir: string,
  payload: {
    manifest_yaml: string
    skill_md: string
    references: Record<string, string>
  },
): string[] {
  mkdirSync(destDir, { recursive: true })
  const manifestDest = join(destDir, 'manifest.yaml')
  const skillMdDest = join(destDir, 'SKILL.md')
  assertPathWithinRoot(destDir, manifestDest, 'manifest.yaml')
  assertPathWithinRoot(destDir, skillMdDest, 'SKILL.md')
  writeFileSync(manifestDest, payload.manifest_yaml, 'utf8')
  writeFileSync(skillMdDest, payload.skill_md, 'utf8')

  const writtenRefs: string[] = []
  const expectedRefs = new Set<string>()
  for (const [rawKey, content] of Object.entries(payload.references ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const safeRel = sanitizeRelativeRefPath(rawKey)
    if (!safeRel || !safeRel.startsWith('references/')) continue
    expectedRefs.add(safeRel)
    const absDest = join(destDir, safeRel)
    assertPathWithinRoot(destDir, absDest, safeRel)
    mkdirSync(dirname(absDest), { recursive: true })
    writeFileSync(absDest, content, 'utf8')
    writtenRefs.push(safeRel)
  }

  // Clean stale local reference files not in cloud payload
  for (const existingRef of collectSkillReferenceFiles(destDir)) {
    if (!expectedRefs.has(existingRef)) {
      const staleAbs = join(destDir, existingRef)
      assertPathWithinRoot(destDir, staleAbs, existingRef)
      rmSync(staleAbs, { force: true })
    }
  }
  return writtenRefs
}

export function resolveSkillControlConnection(ctx: CommandContext): ConsoleConnection {
  const rawEnv = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  const env: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'
  const rawConsoleEnv =
    getStringFlag(ctx.flags, 'console-env')?.trim().toLowerCase() ??
    getStringFlag(ctx.flags, 'console_env')?.trim().toLowerCase()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    rawConsoleEnv === 'sandbox' || rawConsoleEnv === 'production' ? rawConsoleEnv : undefined
  const creds = resolveControlPlaneCredentials(env, consoleEnv ? { consoleEnv } : undefined)
  const flagUrl = getStringFlag(ctx.flags, 'url')?.trim()
  const flagToken = getStringFlag(ctx.flags, 'token')?.trim()
  const baseUrl = (flagUrl || creds.dashboardUrl || '').trim()
  const token = (flagToken || creds.token || '').trim()
  const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')
  const effectiveEnv = consoleEnv ?? env

  if (!baseUrl) {
    throw authRequiredError({
      env: effectiveEnv,
      legacyCode: 'MISSING_CONTROL_URL',
      missing: token ? ['url'] : ['url', 'token'],
    })
  }
  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, { allowInsecureHttp })
  if (!token) {
    throw authRequiredError({
      env: effectiveEnv,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }

  return {
    baseUrl: safeBaseUrl,
    token,
    env: effectiveEnv,
    workspaceId: resolveActiveWorkspaceId(getStringFlag(ctx.flags, 'workspace'), {
      contextName: getStringFlag(ctx.flags, 'context'),
    }),
    allowInsecureHttp,
  }
}

export const SKILL_DOC_GLOBAL_FLAGS = new Set([
  'json',
  'format',
  'compact',
  'all',
  'dir',
  'env',
  'console-env',
  'dry-run',
  'yes',
  'non-interactive',
  'help',
  'url',
  'token',
  'app',
  'project',
  'context',
  'workspace',
  'report',
  'allow-insecure-http',
  'plugins-dir',
])

export const STRICT_REQUIRED_CLI_FLAGS = ['plan', 'version', 'topic', 'title'] as const

export function tokenizeCliInvocationPreserveQuotes(
  raw: string,
): Array<{ raw: string; quoted: boolean }> {
  const tokens: Array<{ raw: string; quoted: boolean }> = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let sawQuote = false

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        cur += raw[i + 1]!
        i++
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      sawQuote = true
      continue
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0 || sawQuote) {
        tokens.push({ raw: cur, quoted: sawQuote })
        cur = ''
        sawQuote = false
      }
      continue
    }
    cur += ch
  }
  if (cur.length > 0 || sawQuote) {
    tokens.push({ raw: cur, quoted: sawQuote })
  }
  return tokens
}

/**
 * Scan `<homeDir>/.gemini/antigravity/skills/aisaaskit-*` for old Antigravity global installs
 * (migrated to `<homeDir>/.gemini/config/skills`). Only matches non-symlink `aisaaskit-*` directories
 * containing BOTH `SKILL.md` AND `manifest.yaml`, never touching user-owned folders.
 */
export function findLegacyAntigravityGlobalSkillDirs(homeDir: string): LegacyRenamedSkillDir[] {
  const legacyRoot = resolve(homeDir, LEGACY_GLOBAL_ANTIGRAVITY_SKILL_DIR)
  if (!existsSync(legacyRoot)) return []
  let entries: Array<{ isDirectory(): boolean; isSymbolicLink(): boolean; name: string | Buffer }>
  try {
    entries = readdirSync(legacyRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const found: LegacyRenamedSkillDir[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    const name = String(entry.name)
    if (!name.startsWith('aisaaskit-')) continue
    const fullPath = join(legacyRoot, name)
    try {
      assertPathWithinRoot(legacyRoot, fullPath, 'legacy antigravity skill directory')
    } catch {
      continue
    }
    if (!existsSync(join(fullPath, 'SKILL.md')) || !existsSync(join(fullPath, 'manifest.yaml'))) {
      continue
    }
    found.push({
      legacy_skill_id: name,
      replaced_by: REPLACED_SKILL_DIRS[name] ?? name,
      path: fullPath,
    })
  }
  return found.sort((a, b) => a.legacy_skill_id.localeCompare(b.legacy_skill_id))
}

/**
 * Strictly asserts that a skill's `manifest.yaml` conforms to the canonical v0.6.2 schema:
 * - only whitelisted top-level keys (`VALID_SKILL_MANIFEST_KEYS`)
 * - valid semver `version`, `layer`, and `role_group`
 * - `loop_id` (when present) strictly in `VALID_SKILL_LOOP_IDS` (rejecting legacy aliases like `L1_qa`)
 * - `default_autonomy` (when present) strictly in `VALID_SKILL_AUTONOMY_LEVELS` (`A1..A4`)
 */
