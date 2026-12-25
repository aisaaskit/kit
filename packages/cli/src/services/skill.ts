import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import { authRequiredError } from '../core/auth-required.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveOptionalConsoleCredentials,
  type ConsoleConnection,
} from '../core/console-client.js'
import { CLI_API_VERSION, CLI_VERSION, resolveSkillsDir } from '../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../core/registry.js'
import { parseYaml, stringifyYaml } from '../core/yaml.js'
import { resolveControlPlaneCredentials } from './discover.js'
import { detectProjectPlugins } from './version-policy.js'

export type SkillLayer = 'L1' | 'L2' | 'L3' | 'L4'

export const VALID_SKILL_LAYERS: readonly SkillLayer[] = ['L1', 'L2', 'L3', 'L4']

export interface SkillManifest {
  id: string
  version: string
  layer: SkillLayer
  kind: string
  summary?: string
  triggers: {
    categories: string[]
    symptoms: string[]
  }
  requires: {
    commands: string[]
    permissions: string[]
  }
  outputs: string[]
  dir: string
  digest: string
  reference_files: string[]
}

export const AGENT_SKILL_DIRS: Record<string, string> = {
  codex: '.codex/skills',
  claude: '.claude/skills',
  antigravity: '.agent/skills',
  cursor: '.cursor/skills',
  agents: '.agents/skills',
  windsurf: '.windsurf/skills',
}

export const GLOBAL_AGENT_SKILL_DIRS: Record<string, string> = {
  codex: '.codex/skills',
  claude: '.claude/skills',
  antigravity: '.gemini/antigravity/skills',
  cursor: '.cursor/skills',
  agents: '.agents/skills',
  windsurf: '.windsurf/skills',
}

export const SUPPORTED_SKILL_AGENTS = Object.keys(AGENT_SKILL_DIRS)

/**
 * Deprecated legacy `aisaas-*` skill directory names renamed to `aisaaskit-*` or `wf-*`.
 * Used by `skill install` and `doctor --scope skills` to detect and clean up stale directories.
 */
export const DEPRECATED_LEGACY_SKILL_RENAMES: Record<string, string> = {
  'aisaas-app-walkthrough': 'aisaaskit-app-walkthrough',
  'aisaas-competitor-research': 'aisaaskit-competitor-research',
  'aisaas-dev': 'aisaaskit-dev',
  'aisaas-game-release': 'aisaaskit-game-release',
  'aisaas-growth-ops': 'wf-saas-growth-conversion',
  'aisaas-intake-triage': 'aisaaskit-intake-triage',
  'aisaas-meta-evolution': 'wf-meta-skill-workflow-evolve',
  'aisaas-ml-loop': 'aisaaskit-ml-loop',
  'aisaas-sdk-audit': 'wf-sdk-cli-qa-repair',
  'aisaas-site-discovery': 'aisaaskit-site-discovery',
  'aisaas-topic-research': 'aisaaskit-topic-research',
  'aisaas-ui-craft': 'aisaaskit-ui-craft',
}

export function resolveLegacySkillAlias(
  requestedId: string,
  availableIds: ReadonlySet<string>,
): { resolvedId: string; aliasedFrom?: string } {
  const trimmed = requestedId.trim()
  if (availableIds.has(trimmed)) {
    return { resolvedId: trimmed }
  }
  const explicit = DEPRECATED_LEGACY_SKILL_RENAMES[trimmed]
  if (explicit && availableIds.has(explicit)) {
    return { resolvedId: explicit, aliasedFrom: trimmed }
  }
  if (trimmed.startsWith('aisaas-')) {
    const dynamic = `aisaaskit-${trimmed.slice('aisaas-'.length)}`
    if (availableIds.has(dynamic)) {
      return { resolvedId: dynamic, aliasedFrom: trimmed }
    }
  }
  return { resolvedId: trimmed }
}

export interface LegacyRenamedSkillDir {
  legacy_skill_id: string
  replaced_by: string
  path: string
}

/**
 * Scan a skill target directory for deprecated renamed `aisaas-*` skill directories.
 * Only matches directories containing `SKILL.md` or `manifest.yaml` so unrelated user folders are never touched.
 */
export function findLegacyRenamedSkillDirs(
  targetDir: string,
  discoveredSkillIds: Iterable<string>,
): LegacyRenamedSkillDir[] {
  if (!existsSync(targetDir)) return []
  const discoveredSet = new Set(discoveredSkillIds)
  const found: LegacyRenamedSkillDir[] = []
  let entries: Array<{ isDirectory(): boolean; name: string | Buffer }>
  try {
    entries = readdirSync(targetDir, { withFileTypes: true })
  } catch {
    return []
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = String(entry.name)
    if (!name.startsWith('aisaas-')) continue
    const fullPath = join(targetDir, name)
    const looksLikeSkillDir =
      existsSync(join(fullPath, 'SKILL.md')) || existsSync(join(fullPath, 'manifest.yaml'))
    if (!looksLikeSkillDir) continue

    const mappedReplacement = DEPRECATED_LEGACY_SKILL_RENAMES[name]
    const dynamicReplacement = `aisaaskit-${name.slice('aisaas-'.length)}`
    const replacedBy =
      mappedReplacement ?? (discoveredSet.has(dynamicReplacement) ? dynamicReplacement : null)
    if (!replacedBy) continue

    found.push({
      legacy_skill_id: name,
      replaced_by: replacedBy,
      path: fullPath,
    })
  }
  return found.sort((a, b) => a.legacy_skill_id.localeCompare(b.legacy_skill_id))
}

const KNOWN_PLUGIN_SERVICES = new Set<string>(['patrol', 'game', 'ml'])

const PLUGIN_COMMAND_ID_SERVICE_MAP: Record<string, string> = {
  agent: 'patrol',
  patrol: 'patrol',
  pipeline: 'patrol',
  eval: 'patrol',
  evolution: 'patrol',
  game: 'game',
  ml: 'ml',
  dataset: 'ml',
  model: 'ml',
  provider: 'ml',
}

export function resolveSkillHomeDir(flags?: Record<string, FlagValue>): string {
  const flagHome = flags ? getStringFlag(flags, 'home') : undefined
  if (flagHome) return resolve(flagHome)
  if (process.env.AISAAS_HOME_DIR) return resolve(process.env.AISAAS_HOME_DIR)
  return homedir()
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function collectSkillReferenceFiles(skillDir: string): string[] {
  const refsRoot = join(skillDir, 'references')
  if (!existsSync(refsRoot) || !statSync(refsRoot).isDirectory()) return []
  const collected: string[] = []
  const walk = (absDir: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const fullPath = join(absDir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const relPosix = relative(skillDir, fullPath).split('\\').join('/')
        collected.push(relPosix)
      }
    }
  }
  walk(refsRoot)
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
    hash.update(f + '\0')
    hash.update(readFileSync(join(skillDir, f)))
  }
  return hash.digest('hex')
}

export function readSkillReferencesMap(skillDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const relPath of collectSkillReferenceFiles(skillDir)) {
    out[relPath] = readFileSync(join(skillDir, relPath), 'utf8')
  }
  return out
}

function computeCloudSkillDigest(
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

function computeCloudSkillDigestFromDir(skillDir: string): string | null {
  const manifestPath = join(skillDir, 'manifest.yaml')
  const skillMdPath = join(skillDir, 'SKILL.md')
  if (!existsSync(manifestPath) || !existsSync(skillMdPath)) return null
  const manifestYaml = readFileSync(manifestPath, 'utf8')
  const skillMd = readFileSync(skillMdPath, 'utf8')
  const references = readSkillReferencesMap(skillDir)
  return computeCloudSkillDigest(manifestYaml, skillMd, references)
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/

function bumpSemver(version: string, bump: 'patch' | 'minor' | 'major'): string {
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

function updateManifestVersionYaml(manifestYaml: string, nextVersion: string): string {
  const versionLineRe = /^(\s*version\s*:\s*)(["']?)[^\r\n"'#]+\2(\s*(?:#.*)?)$/m
  if (versionLineRe.test(manifestYaml)) {
    return manifestYaml.replace(versionLineRe, `$1$2${nextVersion}$2$3`)
  }
  const suffix = manifestYaml.endsWith('\n') ? '' : '\n'
  return `version: ${nextVersion}\n${manifestYaml}${suffix}`
}

function slugifyKnowhowTopic(rawTopic: string): string | null {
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

function sanitizeRelativeRefPath(rawPath: string): string | null {
  const cleaned = rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
  if (!cleaned) return null
  const segments = cleaned.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  return cleaned
}

function writeSkillFilesToDir(
  destDir: string,
  payload: {
    manifest_yaml: string
    skill_md: string
    references: Record<string, string>
  },
): string[] {
  mkdirSync(destDir, { recursive: true })
  writeFileSync(join(destDir, 'manifest.yaml'), payload.manifest_yaml, 'utf8')
  writeFileSync(join(destDir, 'SKILL.md'), payload.skill_md, 'utf8')

  const writtenRefs: string[] = []
  const expectedRefs = new Set<string>()
  for (const [rawKey, content] of Object.entries(payload.references ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const safeRel = sanitizeRelativeRefPath(rawKey)
    if (!safeRel || !safeRel.startsWith('references/')) continue
    expectedRefs.add(safeRel)
    const absDest = join(destDir, safeRel)
    mkdirSync(dirname(absDest), { recursive: true })
    writeFileSync(absDest, content, 'utf8')
    writtenRefs.push(safeRel)
  }

  // Clean stale local reference files not in cloud payload
  for (const existingRef of collectSkillReferenceFiles(destDir)) {
    if (!expectedRefs.has(existingRef)) {
      rmSync(join(destDir, existingRef), { force: true })
    }
  }
  return writtenRefs
}

function resolveSkillControlConnection(ctx: CommandContext): ConsoleConnection {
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

const SKILL_DOC_GLOBAL_FLAGS = new Set([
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

function validateSkillDirectoryForAudit(
  skill: SkillManifest,
  registry: CommandRegistry,
): {
  manifestProblems: string[]
  hardMissingIds: string[]
  unloadedPluginIds: string[]
  invocations: ExtractedCliInvocation[]
  invalidInvocations: string[]
  unloadedPluginInvocations: string[]
} {
  const rawManifest = parseYaml(readFileSync(join(skill.dir, 'manifest.yaml'), 'utf8'))
  const rawLayer = String(rawManifest.layer ?? '')
  const rawVersion = String(rawManifest.version ?? '').trim()
  const skillMd = readFileSync(join(skill.dir, 'SKILL.md'), 'utf8')
  const fm = parseFrontmatter(skillMd)

  const manifestProblems: string[] = []
  if (!VALID_SKILL_LAYERS.includes(rawLayer as SkillLayer)) {
    manifestProblems.push(`invalid layer "${rawLayer}" (expected L1|L2|L3|L4)`)
  }
  if (!rawVersion || !SEMVER_RE.test(rawVersion)) {
    manifestProblems.push(`invalid semver version "${rawVersion}"`)
  }
  if (!fm.hasFrontmatter || !fm.name || !fm.description) {
    manifestProblems.push('SKILL.md missing YAML frontmatter name/description')
  }

  const hardMissingIds: string[] = []
  const unloadedPluginIds: string[] = []
  for (const cmdId of skill.requires.commands) {
    if (registry.hasCommandId(cmdId)) continue
    const info = resolveCommandIdOwnerService(cmdId, registry)
    if (info.isKnownPlugin && !info.owner) {
      unloadedPluginIds.push(cmdId)
    } else {
      hardMissingIds.push(cmdId)
    }
  }

  const refDocs = skill.reference_files
    .map((rel) => join(skill.dir, rel))
    .filter((abs) => existsSync(abs))
    .map((abs) => readFileSync(abs, 'utf8'))
  const combinedSkillDocs = [skillMd, ...refDocs].join('\n\n')
  const invocations = extractCliInvocationsFromMarkdown(combinedSkillDocs)
  const invalidInvocations: string[] = []
  const unloadedPluginInvocations: string[] = []

  for (const inv of invocations) {
    const matched = registry.matchCommand(inv.tokens)
    if (matched.command) {
      const spec = matched.command.spec
      const props =
        ((spec.inputSchema as { properties?: Record<string, unknown> } | undefined)
          ?.properties as Record<string, unknown> | undefined) ?? {}
      const declaredFlags = new Set<string>()
      for (const k of Object.keys(props)) {
        declaredFlags.add(k)
        declaredFlags.add(k.replace(/_/g, '-'))
        declaredFlags.add(k.replace(/-/g, '_'))
      }
      const variants = inv.variants ?? [
        {
          raw: inv.raw,
          longFlags: inv.longFlags ?? [],
          rawWordCount: inv.rawWordCount ?? inv.tokens.length,
          isHelp: inv.isHelp,
          isStandalone: true,
        },
      ]
      for (const v of variants) {
        if (v.isHelp) continue
        for (const fl of v.longFlags) {
          if (!declaredFlags.has(fl) && !SKILL_DOC_GLOBAL_FLAGS.has(fl)) {
            invalidInvocations.push(`${v.raw} (unknown flag --${fl})`)
          }
        }
        if (v.longFlags.includes('dry-run') && !spec.supports.dryRun) {
          invalidInvocations.push(`${v.raw} (--dry-run unsupported)`)
        }
        const isConcreteExample =
          (v.isStandalone && (v.rawWordCount > spec.path.length || v.longFlags.length > 0)) ||
          v.longFlags.includes('json') ||
          v.longFlags.includes('format')
        if (
          isConcreteExample &&
          (spec.effects.remote === 'write' || spec.effects.remote === 'destructive') &&
          !v.longFlags.includes('env')
        ) {
          invalidInvocations.push(`${v.raw} (missing --env for remote ${spec.effects.remote})`)
        }
      }
      continue
    }

    const topService = inv.tokens[0]
    const serviceOwner = registry.getServiceOwner(topService)
    if (
      inv.isHelp &&
      inv.tokens.length === 1 &&
      (serviceOwner || KNOWN_PLUGIN_SERVICES.has(topService))
    ) {
      continue
    }

    if (serviceOwner) {
      invalidInvocations.push(`aisaaskit ${inv.tokens.join(' ')}`)
    } else if (KNOWN_PLUGIN_SERVICES.has(topService)) {
      unloadedPluginInvocations.push(`aisaaskit ${inv.tokens.join(' ')}`)
    } else {
      invalidInvocations.push(`aisaaskit ${inv.tokens.join(' ')}`)
    }
  }

  return {
    manifestProblems,
    hardMissingIds,
    unloadedPluginIds,
    invocations,
    invalidInvocations,
    unloadedPluginInvocations,
  }
}

function parseFrontmatter(markdown: string): { hasFrontmatter: boolean; name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (!match) return { hasFrontmatter: false }
  const block = match[1]
  const nameMatch = /^name:\s*(.+)$/m.exec(block)
  const descMatch = /^description:\s*(.+)$/m.exec(block)
  return {
    hasFrontmatter: true,
    name: nameMatch?.[1]?.trim(),
    description: descMatch?.[1]?.trim(),
  }
}

export interface ExtractedCliInvocation {
  raw: string
  tokens: string[]
  isHelp: boolean
  longFlags?: string[]
  rawWordCount?: number
  variants?: Array<{
    raw: string
    longFlags: string[]
    rawWordCount: number
    isHelp: boolean
    isStandalone: boolean
  }>
}

export function extractCliInvocationsFromMarkdown(markdown: string): ExtractedCliInvocation[] {
  const candidates: Array<{ snippet: string; isStandalone: boolean }> = []

  // 1. Extract commands from fenced code blocks first (always standalone runnable examples)
  const startsWithCliPrefix = (s: string) => s.startsWith('aisaas ') || s.startsWith('aisaaskit ')
  const stripCliPrefix = (s: string) =>
    s.startsWith('aisaaskit ') ? s.slice('aisaaskit '.length) : s.slice('aisaas '.length)

  const stripped = markdown.replace(/```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)```/g, (_full, body: string) => {
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim().replace(/^\$\s+/, '')
      if (startsWithCliPrefix(trimmed)) {
        candidates.push({ snippet: trimmed, isStandalone: true })
      }
    }
    return '\n'
  })

  // 2. Extract inline backtick code spans (standalone if the whole line/bullet is the command)
  for (const line of stripped.split(/\r?\n/)) {
    const standaloneLine = /^\s*(?:[-*]\s+|\d+\.\s+)?`([^`\r\n]+)`\s*$/.exec(line)
    if (standaloneLine?.[1]) {
      const snippet = standaloneLine[1].trim().replace(/^\$\s+/, '')
      if (startsWithCliPrefix(snippet)) {
        candidates.push({ snippet, isStandalone: true })
      }
      continue
    }
    const inlineRe = /`([^`\r\n]+)`/g
    let match: RegExpExecArray | null
    while ((match = inlineRe.exec(line)) !== null) {
      const snippet = match[1].trim().replace(/^\$\s+/, '')
      if (startsWithCliPrefix(snippet)) {
        candidates.push({ snippet, isStandalone: false })
      }
    }
  }

  const results: ExtractedCliInvocation[] = []
  const seen = new Set<string>()

  for (const { snippet: rawSnippet, isStandalone } of candidates) {
    // Split chained examples such as "aisaaskit schema --json && aisaaskit ..."
    const segments = rawSnippet.split(/\s*(?:&&|\|\||;|\||->)\s*/)
    for (const seg of segments) {
      const trimmed = seg.trim().replace(/^\$\s+/, '')
      if (!startsWithCliPrefix(trimmed)) continue
      const rest = stripCliPrefix(trimmed).trim()
      if (!rest) continue

      const rawWords = rest.split(/\s+/)
      const tokens: string[] = []
      let isHelp = false

      for (const word of rawWords) {
        if (word === '--help' || word === '-h') {
          isHelp = true
          break
        }
        if (
          word.startsWith('-') ||
          word.startsWith('<') ||
          word.startsWith('"') ||
          word.startsWith("'") ||
          word.startsWith('*') ||
          word.startsWith('[') ||
          word.startsWith('{') ||
          word.startsWith('$') ||
          word.startsWith('/') ||
          word.startsWith('.') ||
          word.includes('://') ||
          word.includes('=') ||
          word.includes('*') ||
          /\.(json|ya?ml|mjs|cjs|ts|js|py|html|txt)$/i.test(word)
        ) {
          break
        }
        if (!/^[a-z0-9][a-z0-9_-]*$/i.test(word)) {
          break
        }
        tokens.push(word)
        if (tokens.length >= 4) break
      }

      if (tokens.length === 0) continue
      const longFlags: string[] = []
      for (const m of trimmed.matchAll(/(?:^|\s)--([a-zA-Z0-9][a-zA-Z0-9_-]*)(?==|\s|$)/g)) {
        if (m[1]) longFlags.push(m[1])
      }
      if (rawWords.includes('--help') || rawWords.includes('-h')) {
        isHelp = true
      }
      const key = `${tokens.join(' ')}|${isHelp ? 'h' : 'c'}`
      const existing = results.find((r) => `${r.tokens.join(' ')}|${r.isHelp ? 'h' : 'c'}` === key)
      if (existing) {
        existing.variants = existing.variants ?? []
        existing.variants.push({
          raw: trimmed,
          longFlags,
          rawWordCount: rawWords.length,
          isHelp,
          isStandalone,
        })
        continue
      }
      seen.add(key)
      results.push({
        raw: trimmed,
        tokens,
        isHelp,
        longFlags,
        rawWordCount: rawWords.length,
        variants: [{ raw: trimmed, longFlags, rawWordCount: rawWords.length, isHelp, isStandalone }],
      })
    }
  }

  return results
}

function resolveCommandIdOwnerService(commandId: string, registry: CommandRegistry): {
  service: string
  owner: string | undefined
  isKnownPlugin: boolean
} {
  const prefix = commandId.split('.')[0] ?? commandId
  const directOwner = registry.getServiceOwner(prefix)
  if (directOwner) {
    return { service: prefix, owner: directOwner, isKnownPlugin: KNOWN_PLUGIN_SERVICES.has(prefix) }
  }
  const mappedPluginService = PLUGIN_COMMAND_ID_SERVICE_MAP[prefix]
  if (mappedPluginService) {
    return {
      service: mappedPluginService,
      owner: registry.getServiceOwner(mappedPluginService),
      isKnownPlugin: true,
    }
  }
  return { service: prefix, owner: undefined, isKnownPlugin: false }
}

export function loadAvailableSkills(skillsRoot = resolveSkillsDir()): SkillManifest[] {
  if (!existsSync(skillsRoot)) return []
  const skills: SkillManifest[] = []
  for (const entry of readdirSync(skillsRoot).sort()) {
    const dir = join(skillsRoot, entry)
    if (!statSync(dir).isDirectory()) continue
    const manifestPath = join(dir, 'manifest.yaml')
    const skillMdPath = join(dir, 'SKILL.md')
    if (!existsSync(manifestPath) || !existsSync(skillMdPath)) continue
    const raw = parseYaml(readFileSync(manifestPath, 'utf8'))
    const triggersRaw = (raw.triggers as Record<string, unknown> | undefined) ?? {}
    const requiresRaw = (raw.requires as Record<string, unknown> | undefined) ?? {}
    const rawLayer = String(raw.layer ?? 'L2')
    const layer: SkillLayer = VALID_SKILL_LAYERS.includes(rawLayer as SkillLayer)
      ? (rawLayer as SkillLayer)
      : 'L2'
    skills.push({
      id: String(raw.id ?? entry),
      version: String(raw.version ?? '1.0.0'),
      layer,
      kind: String(raw.kind ?? 'specialist'),
      summary: raw.summary ? String(raw.summary) : undefined,
      triggers: {
        categories: Array.isArray(triggersRaw.categories)
          ? triggersRaw.categories.map(String)
          : [],
        symptoms: Array.isArray(triggersRaw.symptoms) ? triggersRaw.symptoms.map(String) : [],
      },
      requires: {
        commands: Array.isArray(requiresRaw.commands) ? requiresRaw.commands.map(String) : [],
        permissions: Array.isArray(requiresRaw.permissions)
          ? requiresRaw.permissions.map(String)
          : [],
      },
      outputs: Array.isArray(raw.outputs) ? raw.outputs.map(String) : [],
      dir,
      digest: computeSkillDigest(dir),
      reference_files: collectSkillReferenceFiles(dir),
    })
  }
  return skills
}

const SKILL_LIST_SPEC: CommandSpec = {
  id: 'skill.list',
  path: ['skill', 'list'],
  summary: 'List bundled AISaaS skills with layer (L1-L4), version, digest, and required command IDs',
  inputSchema: {
    type: 'object',
    properties: {
      layer: { type: 'string', enum: ['L1', 'L2', 'L3', 'L4'] },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      skills: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Discovering available L1-L4 skills distributed with the SDK'],
  avoidWhen: [],
  examples: ['aisaaskit skill list --json', 'aisaaskit skill list --layer L3'],
}

const SKILL_INSTALL_SPEC: CommandSpec = {
  id: 'skill.install',
  path: ['skill', 'install'],
  summary: 'Install and sync bundled/workspace AISaaS skills into project-scoped or user-global (--global) Coding Agent directories with conflict protection',
  inputSchema: {
    type: 'object',
    properties: {
      agent: {
        type: 'string',
        description: 'Target agent (codex|claude|antigravity|cursor|agents|windsurf|all) or comma-separated agents (defaults to all when --global is set)',
      },
      target: {
        type: 'string',
        description: 'Alias for --agent or custom output directory path',
      },
      source: {
        type: 'string',
        description: 'Optional extra skills source directory to discover alongside bundled/workspace skills',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd; ignored when --global is set unless discovering workspace skills)' },
      global: { type: 'boolean', description: 'Install into user-global agent skill directories under home (~)' },
      home: { type: 'string', description: 'Override home directory for --global (or set AISAAS_HOME_DIR)' },
      only: {
        type: 'string',
        description: 'Comma-separated skill IDs to install or upgrade selectively without touching other skills (e.g. aisaaskit-dev,wf-saas-growth-conversion)',
      },
      'prune-legacy': {
        type: 'boolean',
        description: 'Remove deprecated renamed legacy aisaas-* skill directories from target folders (defaults to true for --global or --force)',
      },
      'skip-conflicting': {
        type: 'boolean',
        description:
          'Skip skills with local customization conflicts instead of failing with SKILL_SETUP_CONFLICT (exit 9), while still installing/updating non-conflicting skills',
      },
      force: { type: 'boolean', description: 'Overwrite conflicting customized local skill files' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      agent: { type: 'string' },
      scope: { type: 'string', enum: ['project', 'global'] },
      dry_run: { type: 'boolean' },
      source_roots: { type: 'array' },
      discovered_count: { type: 'number' },
      target_dir: { type: 'string' },
      targets: { type: 'array' },
      installed_count: { type: 'number' },
      unchanged_count: { type: 'number' },
      skipped_conflicts_count: { type: 'number' },
      pruned_legacy_count: { type: 'number' },
      installed: { type: 'array' },
      unchanged: { type: 'array' },
      skipped_conflicts: { type: 'array' },
      pruned_legacy: { type: 'array' },
      legacy_detected: { type: 'array' },
      conflicts: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Installing or syncing AISaaS and workspace skills across Codex, Claude Code, Antigravity, Cursor, Windsurf, .agents, or custom skill folders'],
  avoidWhen: ['Overwriting customized skills without reviewing conflicts'],
  examples: [
    'aisaaskit skill install --agent codex --json',
    'aisaaskit skill install --global --agent all --json',
    'aisaaskit skill install --agent codex --only aisaaskit-dev,wf-saas-growth-conversion --json',
    'aisaaskit skill install --agent codex,claude --source ./custom-skills --dry-run --json',
  ],
}

const SKILL_RESOLVE_SPEC: CommandSpec = {
  id: 'skill.resolve',
  path: ['skill', 'resolve'],
  summary: 'Resolve matching L1-L4 skills by category, symptom, or layer',
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string' },
      symptom: { type: 'string' },
      layer: { type: 'string', enum: ['L1', 'L2', 'L3', 'L4'] },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      matched: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Dynamically selecting the right specialist skill for a finding category or symptom'],
  avoidWhen: [],
  examples: ['aisaaskit skill resolve --category seo --json', 'aisaaskit skill resolve --symptom faq_mismatch --json'],
}

const SKILL_PUBLISH_SPEC: CommandSpec = {
  id: 'skill.publish',
  path: ['skill', 'publish'],
  summary: 'Validate and publish one or all local skills (manifest.yaml, SKILL.md, references/*.md) to the Control Plane Skill Registry',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Skill ID to publish (positional [<skill_id>] also supported)' },
      all: { type: 'boolean', description: 'Publish all discovered skills' },
      bump: { type: 'string', enum: ['patch', 'minor', 'major'], description: 'Optional semver bump applied to manifest.yaml before publishing' },
      note: { type: 'string', description: 'Changelog note recorded on the published skill version' },
      source: { type: 'string', description: 'Optional extra skills source directory' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      env: { type: 'string' },
      count: { type: 'number' },
      published: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['workspace.write', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Publishing validated skills and their Level 3 references/*.md to the cloud Skill Registry'],
  avoidWhen: ['Publishing unvalidated or broken skill manifests'],
  examples: [
    'aisaaskit skill publish wf-saas-growth-conversion --bump patch --note "Updated funnel forensics" --env production --dry-run --json',
    'aisaaskit skill publish --all --env production --json',
  ],
}

const SKILL_KNOWHOW_ADD_SPEC: CommandSpec = {
  id: 'skill.knowhow.add',
  path: ['skill', 'knowhow', 'add'],
  summary: 'Write or append a Level 3 references/<topic>.md know-how doc locally and optionally publish it to the Control Plane Skill Registry',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Target skill ID (positional <skill_id> also supported)' },
      topic: { type: 'string', description: 'Topic slug for references/<topic>.md (required)' },
      title: { type: 'string', description: 'Section/document title (required)' },
      content: { type: 'string', description: 'Markdown body content (required unless --file is set)' },
      file: { type: 'string', description: 'Path to a markdown file whose contents will be used as know-how content' },
      append: { type: 'boolean', description: 'Append as a dated section instead of overwriting an existing topic file' },
      bump: { type: 'string', enum: ['patch', 'minor', 'major'], default: 'patch', description: 'Semver bump (patch|minor|major)' },
      note: { type: 'string', description: 'Optional changelog note' },
      publish: { type: 'boolean', description: 'Also publish know-how via POST /v1/control/skills/:skillId/knowhow' },
      dir: { type: 'string', description: 'Repository directory containing skills/ (defaults to cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
    required: ['topic', 'title'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      skill_id: { type: 'string' },
      topic: { type: 'string' },
      reference_path: { type: 'string' },
      appended: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      local_written: { type: 'boolean' },
      published: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Capturing durable operational know-how into a skill references/<topic>.md file and optionally publishing to the cloud registry'],
  avoidWhen: ['Storing plaintext secrets or one-off scratch notes in skill references'],
  examples: [
    'aisaaskit skill knowhow add wf-saas-growth-conversion --topic gsc-lag --title "GSC 48h Lag" --content "Always wait 48h before evaluating clicks." --env production --dry-run --json',
    'aisaaskit skill knowhow add wf-saas-growth-conversion --topic gsc-lag --title "GSC 48h Lag" --file ./note.md --append --publish --env production --json',
  ],
}

const SKILL_SYNC_SPEC: CommandSpec = {
  id: 'skill.sync',
  path: ['skill', 'sync'],
  summary: 'Sync published skills (manifest.yaml, SKILL.md, references/*.md) from the Control Plane Skill Registry to local or global agent directories',
  inputSchema: {
    type: 'object',
    properties: {
      skill: { type: 'string', description: 'Optional single skill ID to sync (positional [<skill_id>] or --id also supported)' },
      id: { type: 'string', description: 'Alias for --skill' },
      global: { type: 'boolean', description: 'Sync into all 6 user-global coding agent skill directories' },
      agent: { type: 'string', description: 'Optional agent filter (codex|claude|antigravity|cursor|agents|windsurf|all)' },
      dir: { type: 'string', description: 'Project directory for non-global sync (defaults to cwd)' },
      home: { type: 'string', description: 'Override home directory for --global' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      env: { type: 'string' },
      scope: { type: 'string', enum: ['local', 'global'] },
      synced_count: { type: 'number' },
      unchanged_count: { type: 'number' },
      synced: { type: 'array' },
      unchanged: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.write', 'dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Pulling the latest published skill versions and references from the Control Plane onto local or global agent folders'],
  avoidWhen: [],
  examples: [
    'aisaaskit skill sync --global --env production --dry-run --json',
    'aisaaskit skill sync --skill wf-saas-growth-conversion --global --env production --json',
  ],
}

const SKILL_HISTORY_SPEC: CommandSpec = {
  id: 'skill.history',
  path: ['skill', 'history'],
  summary: 'Inspect a skill record, Level 3 reference file list, and immutable version history from the Control Plane Skill Registry',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Skill ID (positional <skill_id> also supported)' },
      version: { type: 'string', description: 'Optional specific semver version to inspect' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      skill: { type: 'object' },
      reference_files: { type: 'array' },
      versions: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing skill version history, changelogs, authors, and reference files before rolling back or publishing'],
  avoidWhen: [],
  examples: ['aisaaskit skill history wf-saas-growth-conversion --env production --json'],
}

const SKILL_ROLLBACK_SPEC: CommandSpec = {
  id: 'skill.rollback',
  path: ['skill', 'rollback'],
  summary: 'Roll back a published skill in the Control Plane Skill Registry to a previous semver version and optionally re-sync global agent dirs',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Skill ID (positional <skill_id> also supported)' },
      version: { type: 'string', description: 'Target semver version to roll back to (required)' },
      'sync-global': { type: 'boolean', description: 'Immediately sync the rolled-back skill into all 6 global agent directories' },
      home: { type: 'string', description: 'Override home directory for --sync-global' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target Control Plane environment (defaults to production)' },
      'console-env': { type: 'string', enum: ['sandbox', 'production'], description: 'Override Console credential profile environment' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane bearer token' },
    },
    required: ['version'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      env: { type: 'string' },
      skill_id: { type: 'string' },
      rolled_back_from: { type: 'string' },
      target_version: { type: 'string' },
      skill: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reverting a published skill regression to a known-good prior semver version'],
  avoidWhen: [],
  examples: [
    'aisaaskit skill rollback wf-saas-growth-conversion --version 2.0.0 --env production --dry-run --json',
    'aisaaskit skill rollback wf-saas-growth-conversion --version 2.0.0 --sync-global --env production --json',
  ],
}

export function registerSkillService(registry: CommandRegistry): void {
  registry.registerService('skill', 'builtin')

  registry.register(
    SKILL_LIST_SPEC,
    (ctx) => {
      const layerFilter = getStringFlag(ctx.flags, 'layer')
      const all = loadAvailableSkills()
      const filtered = layerFilter ? all.filter((s) => s.layer === layerFilter) : all
      return okResult(SKILL_LIST_SPEC.id, {
        skills_root: resolveSkillsDir(),
        count: filtered.length,
        skills: filtered.map((s) => ({
          id: s.id,
          version: s.version,
          layer: s.layer,
          kind: s.kind,
          digest: s.digest,
          reference_files: s.reference_files,
          triggers: s.triggers,
          requires: s.requires,
          outputs: s.outputs,
        })),
      })
    },
    { service: 'skill', owner: 'builtin' },
  )

  registry.register(
    SKILL_INSTALL_SPEC,
    (ctx) => {
      const targetFlag = getStringFlag(ctx.flags, 'target')
      const agentFlag = getStringFlag(ctx.flags, 'agent')
      const sourceArg = getStringFlag(ctx.flags, 'source')
      const onlyArg = getStringFlag(ctx.flags, 'only')
      const isGlobal = getBooleanFlag(ctx.flags, 'global') || getBooleanFlag(ctx.flags, 'g')
      const dirMap = isGlobal ? GLOBAL_AGENT_SKILL_DIRS : AGENT_SKILL_DIRS
      const supported = Object.keys(dirMap)
      const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const baseDir = isGlobal ? resolveSkillHomeDir(ctx.flags) : projectDir
      const force = getBooleanFlag(ctx.flags, 'force')

      const rawSelector = targetFlag ?? agentFlag ?? (isGlobal ? 'all' : undefined)
      if (!rawSelector || rawSelector.trim().length === 0) {
        throw new CliExecutionError({
          code: 'INVALID_AGENT',
          category: 'args',
          reason: `Required --agent (or --target) must be one of: ${supported.join(', ')}, all, comma-separated agents, or a custom target directory.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const targets: Array<{ agent: string; rel_dir: string; target_dir: string; is_custom: boolean }> = []
      const rawParts = rawSelector
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
      const allowCustomDir = targetFlag !== undefined

      for (const part of rawParts) {
        if (part === 'all') {
          for (const a of supported) {
            if (!targets.some((t) => t.agent === a)) {
              targets.push({
                agent: a,
                rel_dir: dirMap[a],
                target_dir: resolve(baseDir, dirMap[a]),
                is_custom: false,
              })
            }
          }
        } else if (dirMap[part]) {
          if (!targets.some((t) => t.agent === part)) {
            targets.push({
              agent: part,
              rel_dir: dirMap[part],
              target_dir: resolve(baseDir, dirMap[part]),
              is_custom: false,
            })
          }
        } else if (allowCustomDir || part.includes('/') || part.includes('\\') || part.startsWith('.')) {
          const absCustom = resolve(baseDir, part)
          const relCustom = relative(baseDir, absCustom).split('\\').join('/')
          if (!targets.some((t) => t.target_dir === absCustom)) {
            targets.push({
              agent: part,
              rel_dir: relCustom,
              target_dir: absCustom,
              is_custom: true,
            })
          }
        } else {
          throw new CliExecutionError({
            code: 'INVALID_AGENT',
            category: 'args',
            reason: `Invalid --agent "${part}". Expected one of: ${supported.join(', ')}, all (or pass --target <dir> for a custom path).`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }

      // Discover skills from bundled skills dir + workspace skills dirs + optional --source (later overrides earlier on same id)
      const skillMap = new Map<string, SkillManifest>()
      const sourceRoots: string[] = [resolveSkillsDir()]
      const extraCandidates = [
        ...(isGlobal && getStringFlag(ctx.flags, 'dir') === undefined
          ? []
          : [resolve(projectDir, 'skills'), resolve(projectDir, '.aisaas', 'skills')]),
        ...(sourceArg ? [resolve(ctx.cwd, sourceArg)] : []),
      ]
      for (const candidate of extraCandidates) {
        if (existsSync(candidate) && !sourceRoots.includes(candidate)) {
          sourceRoots.push(candidate)
        }
      }
      for (const root of sourceRoots) {
        for (const s of loadAvailableSkills(root)) {
          skillMap.set(s.id, s)
        }
      }
      const allDiscoveredSkills = Array.from(skillMap.values()).sort((a, b) => a.id.localeCompare(b.id))
      const availableIdSet = new Set(allDiscoveredSkills.map((s) => s.id))
      let skills = allDiscoveredSkills
      let selectedOnly: string[] | undefined
      const legacyAliasNotices: string[] = []
      if (onlyArg !== undefined) {
        const rawRequestedOnly = Array.from(
          new Set(
            onlyArg
              .split(',')
              .map((part) => part.trim())
              .filter(Boolean),
          ),
        )
        const availableIds = allDiscoveredSkills.map((s) => s.id)
        if (rawRequestedOnly.length === 0) {
          throw new CliExecutionError({
            code: 'INVALID_SKILL_SELECTION',
            category: 'args',
            reason: 'Flag --only requires at least one comma-separated skill ID.',
            exitCode: EXIT_CODES.INVALID_ARGS,
            hint: `Available skills (${availableIds.length}): ${availableIds.join(', ')}.`,
            data: {
              requested: [],
              available_skills: availableIds,
            },
          })
        }
        const resolvedOnlySet = new Set<string>()
        const unknownSkills: string[] = []
        for (const reqId of rawRequestedOnly) {
          const { resolvedId, aliasedFrom } = resolveLegacySkillAlias(reqId, availableIdSet)
          if (!skillMap.has(resolvedId)) {
            unknownSkills.push(reqId)
          } else {
            resolvedOnlySet.add(resolvedId)
            if (aliasedFrom) {
              legacyAliasNotices.push(
                `Mapped legacy skill alias "${aliasedFrom}" -> "${resolvedId}".`,
              )
            }
          }
        }
        if (unknownSkills.length > 0) {
          throw new CliExecutionError({
            code: 'UNKNOWN_SKILL',
            category: 'args',
            reason: `Unknown skill(s) in --only: ${unknownSkills.join(', ')}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            hint: `Available skills (${availableIds.length}): ${availableIds.join(', ')}.`,
            data: {
              unknown_skills: unknownSkills,
              available_skills: availableIds,
            },
          })
        }
        selectedOnly = Array.from(resolvedOnlySet)
        skills = allDiscoveredSkills.filter((s) => resolvedOnlySet.has(s.id))
      }

      const skipConflicting = getBooleanFlag(ctx.flags, 'skip-conflicting')
      const conflicts: Array<{ agent: string; skill_id: string; file: string; reason: string }> = []
      const skippedConflicts: Array<{
        agent: string
        skill_id: string
        dest: string
        files: string[]
        reason: string
      }> = []
      const skippedSkillIds = new Set<string>()
      const installed: Array<{ agent: string; skill_id: string; version: string; dest: string; digest: string }> = []
      const unchanged: Array<{ agent: string; skill_id: string; version: string; dest: string; digest: string }> = []
      const copyPlan: Array<{ destDir: string; srcDir: string; files: string[]; staleFiles: string[] }> = []

      const pruneLegacyFlag = ctx.flags['prune-legacy']
      const shouldPruneLegacy =
        pruneLegacyFlag !== undefined
          ? getBooleanFlag(ctx.flags, 'prune-legacy')
          : isGlobal || force
      const allDiscoveredIds = allDiscoveredSkills.map((s) => s.id)
      const prunedLegacy: Array<{
        agent: string
        legacy_skill_id: string
        replaced_by: string
        path: string
      }> = []
      const legacyDetected: Array<{
        agent: string
        legacy_skill_id: string
        replaced_by: string
        path: string
      }> = []

      for (const t of targets) {
        const legacyDirs = findLegacyRenamedSkillDirs(t.target_dir, allDiscoveredIds)
        for (const legacy of legacyDirs) {
          if (selectedOnly && !selectedOnly.includes(legacy.replaced_by)) continue
          const entry = {
            agent: t.agent,
            legacy_skill_id: legacy.legacy_skill_id,
            replaced_by: legacy.replaced_by,
            path: legacy.path,
          }
          if (shouldPruneLegacy) {
            prunedLegacy.push(entry)
          } else {
            legacyDetected.push(entry)
          }
        }
      }

      for (const t of targets) {
        for (const skill of skills) {
          const destDir = join(t.target_dir, skill.id)
          const filesToSync = collectSkillFiles(skill.dir)
          const expectedRefSet = new Set(skill.reference_files)
          const destRefFiles = existsSync(destDir) ? collectSkillReferenceFiles(destDir) : []
          const staleFiles = destRefFiles.filter((relPath) => !expectedRefSet.has(relPath))

          let hasConflict = false
          const skillConflictFiles: string[] = []
          for (const fname of filesToSync) {
            const srcFile = join(skill.dir, fname)
            const destFile = join(destDir, fname)
            if (existsSync(destFile) && !force) {
              if (sha256File(srcFile) !== sha256File(destFile)) {
                hasConflict = true
                skillConflictFiles.push(destFile)
                conflicts.push({
                  agent: t.agent,
                  skill_id: skill.id,
                  file: destFile,
                  reason: 'Local file differs from SDK/workspace skill source; refusing to overwrite without --force.',
                })
              }
            }
          }
          if (!force && staleFiles.length > 0) {
            for (const staleRel of staleFiles) {
              hasConflict = true
              const staleAbs = join(destDir, staleRel)
              skillConflictFiles.push(staleAbs)
              conflicts.push({
                agent: t.agent,
                skill_id: skill.id,
                file: staleAbs,
                reason: 'Extra local reference file not present in SDK/workspace skill source; refusing to delete without --force.',
              })
            }
          }
          if (hasConflict) {
            if (skipConflicting) {
              skippedSkillIds.add(skill.id)
              skippedConflicts.push({
                agent: t.agent,
                skill_id: skill.id,
                dest: destDir,
                files: skillConflictFiles,
                reason: 'Skipped due to local customization conflict (--skip-conflicting).',
              })
            }
            continue
          }

          const allExistAndMatch =
            filesToSync.length > 0 &&
            staleFiles.length === 0 &&
            filesToSync.every((fname) => {
              const destFile = join(destDir, fname)
              return existsSync(destFile) && sha256File(join(skill.dir, fname)) === sha256File(destFile)
            })

          if (allExistAndMatch) {
            unchanged.push({
              agent: t.agent,
              skill_id: skill.id,
              version: skill.version,
              dest: destDir,
              digest: skill.digest,
            })
          } else {
            installed.push({
              agent: t.agent,
              skill_id: skill.id,
              version: skill.version,
              dest: destDir,
              digest: skill.digest,
            })
            copyPlan.push({ destDir, srcDir: skill.dir, files: filesToSync, staleFiles })
          }
        }
      }

      if (conflicts.length > 0 && !skipConflicting) {
        const MAX_PATHS_PER_SKILL = 20
        const conflictsBySkillMap = new Map<string, string[]>()
        for (const c of conflicts) {
          const relPath = relative(baseDir, c.file).split('\\').join('/') || c.file
          const list = conflictsBySkillMap.get(c.skill_id) ?? []
          if (!list.includes(relPath)) {
            list.push(relPath)
          }
          conflictsBySkillMap.set(c.skill_id, list)
        }
        const conflictingSkills = Array.from(conflictsBySkillMap.keys()).sort()
        const conflictsBySkill: Record<string, string[]> = {}
        for (const skillId of conflictingSkills) {
          const paths = conflictsBySkillMap.get(skillId) ?? []
          conflictsBySkill[skillId] =
            paths.length > MAX_PATHS_PER_SKILL
              ? [
                  ...paths.slice(0, MAX_PATHS_PER_SKILL),
                  `... (+${paths.length - MAX_PATHS_PER_SKILL} more)`,
                ]
              : paths
        }

        const shownSkills = conflictingSkills.slice(0, 6)
        const extraSkills = conflictingSkills.length - shownSkills.length
        const skillsSummary =
          extraSkills > 0
            ? `${shownSkills.join(', ')} (+${extraSkills} more; ${conflictingSkills.length} total)`
            : `${shownSkills.join(', ')} (${conflictingSkills.length} total)`
        const scopeFlag = isGlobal ? ' --global' : ''
        const exampleSkill = conflictingSkills[0] ?? '<skill>'
        const hint =
          `Conflicting skills: ${skillsSummary}. ` +
          `Upgrade selectively with \`aisaaskit skill install${scopeFlag} --only ${exampleSkill} --force\`, ` +
          `skip conflicting local skills with \`--skip-conflicting\`, ` +
          `inspect with \`--dry-run\`, or re-run with \`--force\` to replace all local edits.`

        throw new CliExecutionError({
          code: 'SKILL_SETUP_CONFLICT',
          category: 'contract',
          reason: `Detected ${conflicts.length} local skill customization conflict(s) across ${conflictingSkills.length} skill(s). No files were overwritten.`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          hint,
          verdict: 'failed',
          data: {
            agent: rawSelector,
            scope: isGlobal ? 'global' : 'project',
            target_dir: targets[0].target_dir,
            targets: targets.map((t) => ({ agent: t.agent, target_dir: t.target_dir })),
            conflicting_skills: conflictingSkills,
            conflicts_by_skill: conflictsBySkill,
            conflicts,
          },
        })
      }

      if (!ctx.dryRun) {
        for (const t of targets) {
          mkdirSync(t.target_dir, { recursive: true })
        }
        for (const item of copyPlan) {
          mkdirSync(item.destDir, { recursive: true })
          for (const fname of item.files) {
            const destFile = join(item.destDir, fname)
            mkdirSync(dirname(destFile), { recursive: true })
            copyFileSync(join(item.srcDir, fname), destFile)
          }
          for (const staleRel of item.staleFiles) {
            rmSync(join(item.destDir, staleRel), { force: true })
          }
        }
        for (const legacy of prunedLegacy) {
          rmSync(legacy.path, { recursive: true, force: true })
        }

        // Update or write project-local aisaas.lock with skill digests (skip for --global)
        if (!isGlobal) {
          const lockTargets = targets.filter((t) => Boolean(t.rel_dir) && !t.rel_dir.startsWith('..'))
          if (lockTargets.length > 0) {
            const lockPath = resolve(baseDir, 'aisaas.lock')
            let lockData: Record<string, unknown> = {
              lock_version: 1,
              cli_version: CLI_VERSION,
              cli_api: CLI_API_VERSION,
              skills: {},
            }
            if (existsSync(lockPath)) {
              try {
                lockData = parseYaml(readFileSync(lockPath, 'utf8'))
              } catch {
                // Keep default structure if unparseable
              }
            }
            const skillsLock: Record<string, unknown> =
              (lockData.skills as Record<string, unknown> | undefined) ?? {}
            for (const s of skills) {
              if (skippedSkillIds.has(s.id)) continue
              const entry: Record<string, unknown> = {
                version: s.version,
                digest: s.digest,
                agent_path: `${lockTargets[0].rel_dir}/${s.id}`,
              }
              if (lockTargets.length > 1) {
                entry.agent_paths = lockTargets.map((t) => `${t.rel_dir}/${s.id}`)
              }
              skillsLock[s.id] = entry
            }
            lockData.skills = skillsLock
            writeFileSync(lockPath, stringifyYaml(lockData) + '\n', 'utf8')
          }
        }
      }

      const installNotices: string[] = [...legacyAliasNotices]
      if (skippedConflicts.length > 0) {
        const skippedNames = Array.from(new Set(skippedConflicts.map((s) => s.skill_id))).sort().join(', ')
        installNotices.push(
          `Skipped ${skippedConflicts.length} conflicting skill target(s) (${skippedNames}) via --skip-conflicting; non-conflicting skills were synced.`,
        )
      }
      if (prunedLegacy.length > 0) {
        const legacyNames = Array.from(new Set(prunedLegacy.map((p) => p.legacy_skill_id))).join(', ')
        installNotices.push(
          ctx.dryRun
            ? `Would prune ${prunedLegacy.length} deprecated legacy skill dir(s): ${legacyNames}.`
            : `Pruned ${prunedLegacy.length} deprecated legacy skill dir(s): ${legacyNames}.`,
        )
      } else if (legacyDetected.length > 0) {
        const legacyNames = Array.from(new Set(legacyDetected.map((p) => p.legacy_skill_id))).join(', ')
        const scopeFlag = isGlobal ? ' --global' : ''
        installNotices.push(
          `Detected ${legacyDetected.length} deprecated legacy skill dir(s) (${legacyNames}). Re-run with \`aisaaskit skill install${scopeFlag} --prune-legacy\` or \`--force\` to clean them up.`,
        )
      }

      return okResult(
        SKILL_INSTALL_SPEC.id,
        {
          agent: rawSelector,
          scope: isGlobal ? 'global' : 'project',
          dry_run: ctx.dryRun,
          source_roots: sourceRoots,
          discovered_count: skills.length,
          ...(selectedOnly ? { only: selectedOnly } : {}),
          target_dir: targets.length === 1 ? targets[0].target_dir : baseDir,
          targets: targets.map((t) => ({ agent: t.agent, target_dir: t.target_dir })),
          installed_count: installed.length,
          unchanged_count: unchanged.length,
          skipped_conflicts_count: skippedConflicts.length,
          pruned_legacy_count: prunedLegacy.length,
          installed,
          unchanged,
          skipped_conflicts: skippedConflicts,
          pruned_legacy: prunedLegacy,
          legacy_detected: legacyDetected,
          conflicts: skipConflicting ? conflicts : [],
        },
        { verdict: 'passed', ...(installNotices.length > 0 ? { notices: installNotices } : {}) },
      )
    },
    { service: 'skill', owner: 'builtin' },
  )

  registry.register(
    SKILL_RESOLVE_SPEC,
    (ctx) => {
      const category = getStringFlag(ctx.flags, 'category')?.toLowerCase()
      const symptom = getStringFlag(ctx.flags, 'symptom')?.toLowerCase()
      const layer = getStringFlag(ctx.flags, 'layer')

      const skills = loadAvailableSkills()
      const matched = skills
        .map((s) => {
          let score = 0
          if (layer && s.layer !== layer) return { skill: s, score: -1 }
          if (category && s.triggers.categories.some((c) => c.toLowerCase() === category)) {
            score += 10
          }
          if (symptom && s.triggers.symptoms.some((sy) => sy.toLowerCase() === symptom)) {
            score += 20
          }
          if (!category && !symptom) score += 1
          return { skill: s, score }
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id))
        .map((x) => ({
          id: x.skill.id,
          version: x.skill.version,
          layer: x.skill.layer,
          kind: x.skill.kind,
          score: x.score,
          required_commands: x.skill.requires.commands,
          outputs: x.skill.outputs,
        }))

      return okResult(SKILL_RESOLVE_SPEC.id, {
        query: { category: category ?? null, symptom: symptom ?? null, layer: layer ?? null },
        count: matched.length,
        matched,
      })
    },
    { service: 'skill', owner: 'builtin' },
  )

  registry.register(
    SKILL_PUBLISH_SPEC,
    async (ctx) => {
      const idArg = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'id'))?.trim()
      const publishAll = getBooleanFlag(ctx.flags, 'all')
      const bumpRaw = getStringFlag(ctx.flags, 'bump')?.trim().toLowerCase()
      const note = getStringFlag(ctx.flags, 'note')?.trim() ?? ''
      const sourceArg = getStringFlag(ctx.flags, 'source')
      const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const rawEnv = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production').trim().toLowerCase()
      const targetEnv: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'

      if (bumpRaw && bumpRaw !== 'patch' && bumpRaw !== 'minor' && bumpRaw !== 'major') {
        throw new CliExecutionError({
          code: 'INVALID_BUMP',
          category: 'args',
          reason: `Invalid --bump "${bumpRaw}". Expected one of: patch, minor, major.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const bump = bumpRaw as 'patch' | 'minor' | 'major' | undefined

      if (!publishAll && !idArg) {
        throw new CliExecutionError({
          code: 'MISSING_SKILL_ID',
          category: 'args',
          reason: 'Provide a <skill_id> (or --id <id>) or pass --all to publish skills.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const skillMap = new Map<string, SkillManifest>()
      const sourceRoots: string[] = [resolveSkillsDir()]
      for (const candidate of [
        resolve(projectDir, 'skills'),
        resolve(projectDir, '.aisaas', 'skills'),
        ...(sourceArg ? [resolve(ctx.cwd, sourceArg)] : []),
      ]) {
        if (existsSync(candidate) && !sourceRoots.includes(candidate)) {
          sourceRoots.push(candidate)
        }
      }
      for (const root of sourceRoots) {
        for (const s of loadAvailableSkills(root)) {
          skillMap.set(s.id, s)
        }
      }

      const targets: SkillManifest[] = publishAll
        ? Array.from(skillMap.values()).sort((a, b) => a.id.localeCompare(b.id))
        : idArg && skillMap.has(idArg)
          ? [skillMap.get(idArg)!]
          : []

      if (targets.length === 0) {
        const availableIds = Array.from(skillMap.keys()).sort()
        throw new CliExecutionError({
          code: 'UNKNOWN_SKILL',
          category: 'args',
          reason: idArg
            ? `Skill "${idArg}" not found in local/bundled skill directories.`
            : 'No local or bundled skills discovered to publish.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Available skills (${availableIds.length}): ${availableIds.join(', ')}.`,
        })
      }

      // Validate every target skill before mutating or publishing
      const validationFailures: Array<{ skill_id: string; errors: string[] }> = []
      for (const skill of targets) {
        const audit = validateSkillDirectoryForAudit(skill, ctx.registry)
        const errs = [
          ...audit.manifestProblems,
          ...(audit.hardMissingIds.length > 0
            ? [`missing required command IDs: ${audit.hardMissingIds.join(', ')}`]
            : []),
          ...(audit.invalidInvocations.length > 0
            ? [`invalid CLI refs in SKILL.md: ${audit.invalidInvocations.join(', ')}`]
            : []),
        ]
        if (errs.length > 0) {
          validationFailures.push({ skill_id: skill.id, errors: errs })
        }
      }
      if (validationFailures.length > 0) {
        throw new CliExecutionError({
          code: 'SKILL_VALIDATION_FAILED',
          category: 'gate',
          reason: `Skill validation failed for ${validationFailures.length} skill(s): ${validationFailures
            .map((f) => `${f.skill_id} (${f.errors.join('; ')})`)
            .join(' | ')}`,
          exitCode: EXIT_CODES.GATE_FAILED,
          data: { failures: validationFailures },
        })
      }

      const prepared = targets.map((skill) => {
        const rawManifestYaml = readFileSync(join(skill.dir, 'manifest.yaml'), 'utf8')
        const skillMd = readFileSync(join(skill.dir, 'SKILL.md'), 'utf8')
        const references = readSkillReferencesMap(skill.dir)
        const nextVersion = bump ? bumpSemver(skill.version, bump) : skill.version
        const manifestYaml = bump
          ? updateManifestVersionYaml(rawManifestYaml, nextVersion)
          : rawManifestYaml
        const payload = {
          skill_id: skill.id,
          version: nextVersion,
          layer: skill.layer,
          kind: skill.kind,
          summary: skill.summary ?? '',
          manifest_yaml: manifestYaml,
          skill_md: skillMd,
          references,
          changelog: note || (bump ? `Bumped ${skill.version} -> ${nextVersion}` : ''),
        }
        return { skill, nextVersion, manifestYaml, payload }
      })

      if (ctx.dryRun) {
        return okResult(
          SKILL_PUBLISH_SPEC.id,
          {
            dry_run: true,
            env: targetEnv,
            count: prepared.length,
            published: prepared.map((p) => ({
              skill_id: p.skill.id,
              previous_version: p.skill.version,
              version: p.nextVersion,
              layer: p.skill.layer,
              reference_files: Object.keys(p.payload.references).sort(),
              digest: computeCloudSkillDigest(
                p.payload.manifest_yaml,
                p.payload.skill_md,
                p.payload.references,
              ),
              changelog: p.payload.changelog,
            })),
          },
          { verdict: 'passed' },
        )
      }

      const conn = resolveSkillControlConnection(ctx)
      const publishedResults: Array<Record<string, unknown>> = []
      for (const item of prepared) {
        if (bump) {
          writeFileSync(join(item.skill.dir, 'manifest.yaml'), item.manifestYaml, 'utf8')
        }
        const res = await consoleFetchJson<Record<string, unknown>>(
          conn,
          controlApiPath('/skills/publish'),
          {
            method: 'POST',
            body: item.payload,
          },
        )
        const remoteSkill = (res.skill ?? {}) as Record<string, unknown>
        publishedResults.push({
          skill_id: item.skill.id,
          previous_version: item.skill.version,
          version: String(remoteSkill.current_version ?? item.nextVersion),
          layer: String(remoteSkill.layer ?? item.skill.layer),
          digest: String(remoteSkill.digest ?? ''),
          reference_files: Array.isArray(remoteSkill.reference_files)
            ? remoteSkill.reference_files
            : Object.keys(item.payload.references).sort(),
        })
      }

      return okResult(
        SKILL_PUBLISH_SPEC.id,
        {
          dry_run: false,
          env: conn.env,
          count: publishedResults.length,
          published: publishedResults,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'skill', owner: 'builtin' },
  )

  registry.register(
    SKILL_KNOWHOW_ADD_SPEC,
    async (ctx) => {
      const skillId = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'id'))?.trim()
      const rawTopic = getStringFlag(ctx.flags, 'topic')?.trim()
      const title = getStringFlag(ctx.flags, 'title')?.trim()
      const contentFlag = getStringFlag(ctx.flags, 'content')
      const fileFlag = getStringFlag(ctx.flags, 'file')?.trim()
      const append = getBooleanFlag(ctx.flags, 'append')
      const shouldPublish = getBooleanFlag(ctx.flags, 'publish')
      const bumpRaw = getStringFlag(ctx.flags, 'bump')?.trim().toLowerCase()
      const note = getStringFlag(ctx.flags, 'note')?.trim()
      const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')

      if (!skillId) {
        throw new CliExecutionError({
          code: 'MISSING_SKILL_ID',
          category: 'args',
          reason: 'Required <skill_id> (or --id <id>) was not provided.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!rawTopic) {
        throw new CliExecutionError({
          code: 'MISSING_TOPIC',
          category: 'args',
          reason: 'Required --topic <slug> was not provided.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const slug = slugifyKnowhowTopic(rawTopic)
      if (!slug) {
        throw new CliExecutionError({
          code: 'INVALID_TOPIC',
          category: 'args',
          reason: `Invalid --topic "${rawTopic}". Must produce a clean slug without path traversal.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!title) {
        throw new CliExecutionError({
          code: 'MISSING_TITLE',
          category: 'args',
          reason: 'Required --title <title> was not provided.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      let content = contentFlag?.trim() ?? ''
      if (!content && fileFlag) {
        const absFile = resolve(ctx.cwd, fileFlag)
        if (!existsSync(absFile)) {
          throw new CliExecutionError({
            code: 'FILE_NOT_FOUND',
            category: 'args',
            reason: `Know-how content file not found: ${absFile}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        content = readFileSync(absFile, 'utf8').trim()
      }
      if (!content) {
        throw new CliExecutionError({
          code: 'MISSING_CONTENT',
          category: 'args',
          reason: 'Provide know-how markdown via --content <markdown> or --file <path>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (bumpRaw && bumpRaw !== 'patch' && bumpRaw !== 'minor' && bumpRaw !== 'major') {
        throw new CliExecutionError({
          code: 'INVALID_BUMP',
          category: 'args',
          reason: `Invalid --bump "${bumpRaw}". Expected one of: patch, minor, major.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const bump: 'patch' | 'minor' | 'major' =
        (bumpRaw as 'patch' | 'minor' | 'major' | undefined) ?? 'patch'

      // Locate editable local skill directory if inside a repo containing skills/<skillId>
      const repoSkillDir = resolve(projectDir, 'skills', skillId)
      const localSkillDir = existsSync(join(repoSkillDir, 'manifest.yaml')) ? repoSkillDir : null
      const refPath = `references/${slug}.md`
      const localTargetFile = localSkillDir ? join(localSkillDir, refPath) : null
      const existingLocal =
        localTargetFile && existsSync(localTargetFile)
          ? readFileSync(localTargetFile, 'utf8')
          : ''
      const dateTag = new Date().toISOString().slice(0, 10)
      const renderedMarkdown =
        append && existingLocal.trim().length > 0
          ? `${existingLocal.trimEnd()}\n\n---\n\n## ${title} (${dateTag})\n\n${content}\n`
          : `# ${title}\n\n${content}\n`

      if (!localSkillDir && !shouldPublish) {
        throw new CliExecutionError({
          code: 'LOCAL_SKILL_NOT_FOUND',
          category: 'args',
          reason: `Local skill directory "${repoSkillDir}" not found and --publish was not set.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run inside a repository with skills/<skill_id>/, pass --dir <repo>, or add --publish to update the cloud Skill Registry directly.',
        })
      }

      let localWritten = false
      let localBumpedVersion: string | undefined
      if (localSkillDir && localTargetFile && !ctx.dryRun) {
        mkdirSync(dirname(localTargetFile), { recursive: true })
        writeFileSync(localTargetFile, renderedMarkdown, 'utf8')
        localWritten = true

        if (bumpRaw && !shouldPublish) {
          const manifestPath = join(localSkillDir, 'manifest.yaml')
          const rawYaml = readFileSync(manifestPath, 'utf8')
          const parsedYaml = parseYaml(rawYaml)
          const curVersion = String(parsedYaml.version ?? '1.0.0')
          localBumpedVersion = bumpSemver(curVersion, bump)
          writeFileSync(manifestPath, updateManifestVersionYaml(rawYaml, localBumpedVersion), 'utf8')
        }
      }

      let remoteRes: Record<string, unknown> | undefined
      if (shouldPublish && !ctx.dryRun) {
        const conn = resolveSkillControlConnection(ctx)
        remoteRes = await consoleFetchJson<Record<string, unknown>>(
          conn,
          controlApiPath(`/skills/${encodeURIComponent(skillId)}/knowhow`),
          {
            method: 'POST',
            body: {
              topic: slug,
              title,
              content,
              bump,
              append,
              ...(note ? { changelog: note } : {}),
            },
          },
        )
        const remoteSkill = (remoteRes.skill ?? {}) as Record<string, unknown>
        if (localSkillDir && typeof remoteSkill.manifest_yaml === 'string') {
          writeFileSync(join(localSkillDir, 'manifest.yaml'), remoteSkill.manifest_yaml, 'utf8')
        }
        if (typeof remoteSkill.current_version === 'string') {
          localBumpedVersion = remoteSkill.current_version
        }
      }

      return okResult(
        SKILL_KNOWHOW_ADD_SPEC.id,
        {
          skill_id: skillId,
          topic: slug,
          title,
          reference_path: refPath,
          appended: Boolean(append && existingLocal.trim().length > 0),
          dry_run: ctx.dryRun,
          local_written: localWritten,
          local_path: localTargetFile,
          ...(localBumpedVersion ? { version: localBumpedVersion } : {}),
          published: Boolean(shouldPublish && !ctx.dryRun),
          ...(remoteRes ? { remote: remoteRes } : {}),
        },
        { verdict: 'passed' },
      )
    },
    { service: 'skill', owner: 'builtin' },
  )

  registry.register(
    SKILL_SYNC_SPEC,
    async (ctx) => {
      const skillFilter = (
        getStringFlag(ctx.flags, 'skill') ??
        getStringFlag(ctx.flags, 'id') ??
        ctx.positionals[0]
      )?.trim()
      const isGlobal = getBooleanFlag(ctx.flags, 'global') || getBooleanFlag(ctx.flags, 'g')
      const agentFlag = getStringFlag(ctx.flags, 'agent')
      const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const homeDir = resolveSkillHomeDir(ctx.flags)
      const conn = resolveSkillControlConnection(ctx)

      // Determine sync target directories
      const targetDirs: Array<{ target: string; dir: string }> = []
      if (isGlobal) {
        const selector = agentFlag?.trim() || 'all'
        const parts = selector.split(',').map((p) => p.trim()).filter(Boolean)
        for (const part of parts) {
          if (part === 'all') {
            for (const [agentName, relDir] of Object.entries(GLOBAL_AGENT_SKILL_DIRS)) {
              if (!targetDirs.some((t) => t.target === agentName)) {
                targetDirs.push({ target: agentName, dir: resolve(homeDir, relDir) })
              }
            }
          } else if (GLOBAL_AGENT_SKILL_DIRS[part]) {
            if (!targetDirs.some((t) => t.target === part)) {
              targetDirs.push({ target: part, dir: resolve(homeDir, GLOBAL_AGENT_SKILL_DIRS[part]) })
            }
          } else {
            throw new CliExecutionError({
              code: 'INVALID_AGENT',
              category: 'args',
              reason: `Invalid --agent "${part}". Expected one of: ${Object.keys(GLOBAL_AGENT_SKILL_DIRS).join(', ')}, all.`,
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
        }
      } else if (agentFlag) {
        const parts = agentFlag.split(',').map((p) => p.trim()).filter(Boolean)
        for (const part of parts) {
          if (part === 'all') {
            for (const [agentName, relDir] of Object.entries(AGENT_SKILL_DIRS)) {
              if (!targetDirs.some((t) => t.target === agentName)) {
                targetDirs.push({ target: agentName, dir: resolve(projectDir, relDir) })
              }
            }
          } else if (AGENT_SKILL_DIRS[part]) {
            if (!targetDirs.some((t) => t.target === part)) {
              targetDirs.push({ target: part, dir: resolve(projectDir, AGENT_SKILL_DIRS[part]) })
            }
          } else {
            throw new CliExecutionError({
              code: 'INVALID_AGENT',
              category: 'args',
              reason: `Invalid --agent "${part}". Expected one of: ${Object.keys(AGENT_SKILL_DIRS).join(', ')}, all.`,
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
        }
      } else {
        targetDirs.push({ target: 'local', dir: resolve(projectDir, 'skills') })
      }

      const listRes = await consoleFetchJson<{
        skills?: Array<{
          skill_id: string
          current_version: string
          digest: string
          reference_files?: string[]
        }>
      }>(conn, controlApiPath('/skills'), { method: 'GET' })

      const listed = Array.isArray(listRes.skills) ? listRes.skills : []
      const selectedSummaries = skillFilter
        ? listed.filter((s) => s.skill_id === skillFilter)
        : listed

      if (skillFilter && selectedSummaries.length === 0) {
        throw new CliExecutionError({
          code: 'SKILL_NOT_FOUND',
          category: 'args',
          reason: `Skill "${skillFilter}" not found in Control Plane Skill Registry.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const synced: Array<{
        target: string
        skill_id: string
        version: string
        dest: string
        digest: string
        reference_files: string[]
      }> = []
      const unchanged: Array<{
        target: string
        skill_id: string
        version: string
        dest: string
        digest: string
      }> = []

      for (const summary of selectedSummaries) {
        // Check which target dirs need updating
        const targetsNeedingSync = targetDirs.filter((t) => {
          const destDir = join(t.dir, summary.skill_id)
          const localDigest = computeCloudSkillDigestFromDir(destDir)
          return !localDigest || localDigest !== summary.digest
        })

        for (const t of targetDirs) {
          if (!targetsNeedingSync.includes(t)) {
            unchanged.push({
              target: t.target,
              skill_id: summary.skill_id,
              version: summary.current_version,
              dest: join(t.dir, summary.skill_id),
              digest: summary.digest,
            })
          }
        }

        if (targetsNeedingSync.length === 0) continue

        const detail = await consoleFetchJson<{
          skill: {
            skill_id: string
            current_version: string
            digest: string
            manifest_yaml: string
            skill_md: string
            reference_files?: string[]
          }
          references?: Record<string, string>
        }>(conn, controlApiPath(`/skills/${encodeURIComponent(summary.skill_id)}`), {
          method: 'GET',
        })

        const refs = detail.references ?? {}
        const refNames = Object.keys(refs).sort()
        for (const t of targetsNeedingSync) {
          const destDir = join(t.dir, summary.skill_id)
          if (!ctx.dryRun) {
            writeSkillFilesToDir(destDir, {
              manifest_yaml: detail.skill.manifest_yaml,
              skill_md: detail.skill.skill_md,
              references: refs,
            })
          }
          synced.push({
            target: t.target,
            skill_id: summary.skill_id,
            version: detail.skill.current_version,
            dest: destDir,
            digest: detail.skill.digest,
            reference_files: refNames,
          })
        }
      }

      return okResult(
        SKILL_SYNC_SPEC.id,
        {
          dry_run: ctx.dryRun,
          env: conn.env,
          scope: isGlobal ? 'global' : 'local',
          targets: targetDirs,
          synced_count: synced.length,
          unchanged_count: unchanged.length,
          synced,
          unchanged,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'skill', owner: 'builtin' },
  )

  registry.register(
    SKILL_HISTORY_SPEC,
    async (ctx) => {
      const skillId = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'id'))?.trim()
      const version = getStringFlag(ctx.flags, 'version')?.trim()
      if (!skillId) {
        throw new CliExecutionError({
          code: 'MISSING_SKILL_ID',
          category: 'args',
          reason: 'Required <skill_id> (or --id <id>) was not provided.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const conn = resolveSkillControlConnection(ctx)
      const query = version ? `?version=${encodeURIComponent(version)}` : ''
      const detail = await consoleFetchJson<{
        skill: Record<string, unknown>
        references?: Record<string, string>
        versions?: Array<Record<string, unknown>>
      }>(conn, controlApiPath(`/skills/${encodeURIComponent(skillId)}${query}`), {
        method: 'GET',
      })

      const refFiles = Array.isArray(detail.skill?.reference_files)
        ? (detail.skill.reference_files as string[])
        : Object.keys(detail.references ?? {}).sort()

      return okResult(SKILL_HISTORY_SPEC.id, {
        skill: detail.skill,
        reference_files: refFiles,
        versions: Array.isArray(detail.versions) ? detail.versions : [],
      })
    },
    { service: 'skill', owner: 'builtin' },
  )

  registry.register(
    SKILL_ROLLBACK_SPEC,
    async (ctx) => {
      const skillId = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'id'))?.trim()
      const version = getStringFlag(ctx.flags, 'version')?.trim()
      const syncGlobal = getBooleanFlag(ctx.flags, 'sync-global')
      const rawEnv = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production').trim().toLowerCase()
      const targetEnv: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'

      if (!skillId) {
        throw new CliExecutionError({
          code: 'MISSING_SKILL_ID',
          category: 'args',
          reason: 'Required <skill_id> (or --id <id>) was not provided.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!version) {
        throw new CliExecutionError({
          code: 'MISSING_VERSION',
          category: 'args',
          reason: 'Required --version <semver> was not provided.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (ctx.dryRun) {
        return okResult(
          SKILL_ROLLBACK_SPEC.id,
          {
            dry_run: true,
            env: targetEnv,
            skill_id: skillId,
            target_version: version,
            sync_global: syncGlobal,
          },
          { verdict: 'passed' },
        )
      }

      const conn = resolveSkillControlConnection(ctx)
      const res = await consoleFetchJson<{
        ok?: boolean
        rolled_back_from?: string
        target_version?: string
        skill: {
          skill_id: string
          current_version: string
          digest: string
          manifest_yaml: string
          skill_md: string
          reference_files?: string[]
        }
        references?: Record<string, string>
        versions?: Array<Record<string, unknown>>
      }>(conn, controlApiPath(`/skills/${encodeURIComponent(skillId)}/rollback`), {
        method: 'POST',
        body: { version },
      })

      const syncedTargets: Array<{ agent: string; dest: string }> = []
      if (syncGlobal && res.skill) {
        const homeDir = resolveSkillHomeDir(ctx.flags)
        for (const [agentName, relDir] of Object.entries(GLOBAL_AGENT_SKILL_DIRS)) {
          const destDir = resolve(homeDir, relDir, skillId)
          writeSkillFilesToDir(destDir, {
            manifest_yaml: res.skill.manifest_yaml,
            skill_md: res.skill.skill_md,
            references: res.references ?? {},
          })
          syncedTargets.push({ agent: agentName, dest: destDir })
        }
      }

      return okResult(
        SKILL_ROLLBACK_SPEC.id,
        {
          dry_run: false,
          env: conn.env,
          skill_id: skillId,
          rolled_back_from: res.rolled_back_from ?? null,
          target_version: res.target_version ?? version,
          skill: res.skill,
          reference_files:
            res.skill?.reference_files ?? Object.keys(res.references ?? {}).sort(),
          versions: res.versions ?? [],
          ...(syncGlobal ? { synced_targets: syncedTargets } : {}),
        },
        { verdict: 'passed' },
      )
    },
    { service: 'skill', owner: 'builtin' },
  )
}

function skillMdDigest16(skillDir: string): string | null {
  const f = join(skillDir, 'SKILL.md')
  if (!existsSync(f)) return null
  return computeSkillDigest(skillDir).slice(0, 16)
}

export function buildSkillsHeartbeatPayload(opts: {
  available: Array<{ id: string; version: string; dir: string }>
  agentDirs: string[]
  projectDir: string
}): Record<string, unknown> {
  const skills = opts.available.map((skill) => {
    const expected = skillMdDigest16(skill.dir)
    let agentsSynced = 0
    let drift = false
    let digest = expected
    for (const agentDir of opts.agentDirs) {
      const installed = skillMdDigest16(join(agentDir, skill.id))
      if (!installed) continue
      agentsSynced++
      if (installed !== expected) {
        drift = true
        digest = installed
      }
    }
    return {
      skill_id: skill.id,
      version: skill.version,
      digest,
      expected_digest: expected,
      agents_synced: agentsSynced,
      drift,
    }
  })
  return {
    runner_id: process.env.AISAAS_RUNNER_ID?.trim() || hostname(),
    host: hostname(),
    cli_version: CLI_VERSION,
    daemon_env: process.env.AISAAS_ENV?.trim() || null,
    skills,
    plugins: detectProjectPlugins(opts.projectDir),
  }
}

export async function postSkillsHeartbeat(opts: {
  payload: Record<string, unknown>
  url?: string
  token?: string
  fetchImpl?: typeof fetch
}): Promise<{ sent: boolean; status?: number }> {
  try {
    const creds = resolveOptionalConsoleCredentials('production')
    const baseUrl = (opts.url ?? creds.dashboardUrl)?.replace(/\/+$/, '')
    const token = opts.token ?? creds.token
    if (!baseUrl || !token) return { sent: false }
    await consoleFetchJson(
      {
        baseUrl,
        token,
        env: 'production',
        workspaceId: creds.workspaceId,
      },
      '/v1/control/runners/skills-heartbeat',
      {
        method: 'POST',
        body: opts.payload,
        timeoutMs: 3000,
        maxRetries: 0,
        fetchImpl: opts.fetchImpl,
      },
    )
    return { sent: true, status: 200 }
  } catch (err) {
    if (err instanceof ConsoleHttpError) {
      return { sent: false, status: err.status }
    }
    if (err instanceof CliExecutionError && typeof err.details?.status === 'number') {
      return { sent: false, status: err.details.status }
    }
    return { sent: false }
  }
}

export async function runSkillDoctorAudit(ctx: CommandContext): Promise<{
  healthy: boolean
  summary: string
  details: Record<string, unknown>
}> {
  const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
  const agentFilter = getStringFlag(ctx.flags, 'agent')
  const homeDir = resolveSkillHomeDir(ctx.flags)
  const available = loadAvailableSkills()
  const checks: Array<{ name: string; ok: boolean; detail: string }> = []
  const warnings: Array<{ name: string; detail: string }> = []

  // 1. Validate manifests, frontmatter, required command IDs, references, and SKILL.md CLI references
  for (const skill of available) {
    const audit = validateSkillDirectoryForAudit(skill, ctx.registry)
    const refNote =
      skill.reference_files.length > 0 ? `, ${skill.reference_files.length} ref(s)` : ''

    checks.push({
      name: `skill.manifest:${skill.id}`,
      ok: audit.manifestProblems.length === 0,
      detail:
        audit.manifestProblems.length === 0
          ? `Valid ${skill.layer} manifest and SKILL.md frontmatter (v${skill.version}${refNote})`
          : audit.manifestProblems.join('; '),
    })

    if (audit.unloadedPluginIds.length > 0) {
      warnings.push({
        name: `skill.commands:${skill.id}`,
        detail: `Plugin command(s) require unloaded external plugin(s): ${audit.unloadedPluginIds.join(', ')}`,
      })
    }
    checks.push({
      name: `skill.commands:${skill.id}`,
      ok: audit.hardMissingIds.length === 0,
      detail:
        audit.hardMissingIds.length === 0
          ? audit.unloadedPluginIds.length === 0
            ? `All ${skill.requires.commands.length} required command(s) registered`
            : `${skill.requires.commands.length - audit.unloadedPluginIds.length}/${skill.requires.commands.length} registered (${audit.unloadedPluginIds.length} external plugin command(s) unloaded)`
          : `Missing command IDs in CLI registry: ${audit.hardMissingIds.join(', ')}`,
    })

    if (audit.unloadedPluginInvocations.length > 0) {
      warnings.push({
        name: `skill.md_commands:${skill.id}`,
        detail: `Unverified plugin command reference(s) (plugin not loaded): ${audit.unloadedPluginInvocations.join(', ')}`,
      })
    }
    checks.push({
      name: `skill.md_commands:${skill.id}`,
      ok: audit.invalidInvocations.length === 0,
      detail:
        audit.invalidInvocations.length === 0
          ? `Verified ${audit.invocations.length - audit.unloadedPluginInvocations.length} CLI reference(s) in SKILL.md${audit.unloadedPluginInvocations.length > 0 ? ` (${audit.unloadedPluginInvocations.length} unloaded plugin ref(s))` : ''}`
          : `Invalid CLI command reference(s) in SKILL.md: ${audit.invalidInvocations.join(', ')}`,
    })
  }

  // 2. Check aisaas.lock digests & installed agent paths if lockfile exists
  const lockPath = resolve(projectDir, 'aisaas.lock')
  if (existsSync(lockPath)) {
    const lock = parseYaml(readFileSync(lockPath, 'utf8'))
    const lockedSkills = (lock.skills as Record<string, Record<string, unknown>> | undefined) ?? {}
    for (const [skillId, entry] of Object.entries(lockedSkills)) {
      const paths: string[] = []
      if (Array.isArray(entry?.agent_paths)) {
        for (const p of entry.agent_paths) {
          if (typeof p === 'string') paths.push(p)
        }
      } else if (typeof entry?.agent_path === 'string') {
        paths.push(entry.agent_path)
      }

      for (const agentPath of paths) {
        if (
          agentFilter &&
          agentFilter !== 'all' &&
          AGENT_SKILL_DIRS[agentFilter] &&
          !agentPath.startsWith(AGENT_SKILL_DIRS[agentFilter])
        ) {
          continue
        }
        const absInstalled = resolve(projectDir, agentPath)
        const exists =
          existsSync(join(absInstalled, 'SKILL.md')) &&
          existsSync(join(absInstalled, 'manifest.yaml'))
        if (!exists) {
          checks.push({
            name: `skill.installed:${skillId}`,
            ok: false,
            detail: `Locked skill "${skillId}" missing at ${agentPath}`,
          })
        } else {
          const actualDigest = computeSkillDigest(absInstalled)
          const digestOk = !entry.digest || actualDigest === String(entry.digest)
          checks.push({
            name: `skill.digest:${skillId}`,
            ok: digestOk,
            detail: digestOk
              ? `Installed digest matches aisaas.lock (${actualDigest.slice(0, 12)})`
              : `Digest drift detected for "${skillId}" at ${agentPath}`,
          })
        }
      }
    }
  }

  // 3. Inspect user-global agent skill directories (informational summary)
  const globalAgents =
    agentFilter && agentFilter !== 'all' && GLOBAL_AGENT_SKILL_DIRS[agentFilter]
      ? [[agentFilter, GLOBAL_AGENT_SKILL_DIRS[agentFilter]] as const]
      : Object.entries(GLOBAL_AGENT_SKILL_DIRS)

  const globalInstalls = globalAgents.map(([agentName, relDir]) => {
    const absDir = resolve(homeDir, relDir)
    const dirExists = existsSync(absDir)
    const installedIds: string[] = []
    const upToDateIds: string[] = []
    const missingIds: string[] = []
    const driftedIds: string[] = []

    for (const skill of available) {
      const destDir = join(absDir, skill.id)
      const hasFiles =
        existsSync(join(destDir, 'SKILL.md')) && existsSync(join(destDir, 'manifest.yaml'))
      if (!hasFiles) {
        missingIds.push(skill.id)
      } else {
        installedIds.push(skill.id)
        if (computeSkillDigest(destDir) === skill.digest) {
          upToDateIds.push(skill.id)
        } else {
          driftedIds.push(skill.id)
        }
      }
    }

    const legacyDirs = findLegacyRenamedSkillDirs(
      absDir,
      available.map((s) => s.id),
    ).map((d) => d.legacy_skill_id)
    if (legacyDirs.length > 0) {
      warnings.push({
        name: `skill.legacy:${agentName}`,
        detail: `Agent "${agentName}" (${absDir}) contains ${legacyDirs.length} deprecated legacy skill dir(s): ${legacyDirs.join(', ')}. Run \`aisaaskit skill install --global --force\` to clean them up.`,
      })
    }

    return {
      agent: agentName,
      dir: absDir,
      exists: dirExists,
      installed: installedIds.length,
      total: available.length,
      up_to_date: upToDateIds.length,
      missing: missingIds,
      drifted: driftedIds,
      legacy_dirs: legacyDirs,
    }
  })

  const healthy = checks.every((c) => c.ok)
  let report: { sent: boolean; status?: number } | undefined
  if (getBooleanFlag(ctx.flags, 'report')) {
    const payload = buildSkillsHeartbeatPayload({
      available,
      agentDirs: globalAgents.map(([, relDir]) => resolve(homeDir, relDir)),
      projectDir,
    })
    report = await postSkillsHeartbeat({
      payload,
      url: getStringFlag(ctx.flags, 'url'),
      token: getStringFlag(ctx.flags, 'token'),
    })
  }

  const failedChecks = checks.filter((c) => !c.ok)
  const summary = healthy
    ? `${available.length} bundled skill(s) verified (${checks.length} check(s) passed${warnings.length > 0 ? `, ${warnings.length} plugin warning(s)` : ''})`
    : `${failedChecks.length}/${checks.length} skill check(s) failed: ${failedChecks
        .slice(0, 3)
        .map((c) => `${c.name} (${c.detail})`)
        .join('; ')}`

  return {
    healthy,
    summary,
    details: {
      healthy,
      skill_count: available.length,
      checks,
      warnings,
      global_installs: globalInstalls,
      ...(report ? { report } : {}),
    },
  }
}
