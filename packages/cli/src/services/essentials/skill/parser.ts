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

import {
  assertValidSkillId,
  DEFAULT_SKILL_ROLE_GROUP_BY_ID,
  KNOWN_PLUGIN_SERVICES,
  LEGACY_LOOP_ID_ALIASES,
  normalizePluginDomain,
  normalizeSkillLoopIdAlias,
  PLUGIN_COMMAND_ID_SERVICE_MAP,
  resolveInvocationPluginService,
  VALID_SKILL_AUTONOMY_LEVELS,
  VALID_SKILL_LAYERS,
  VALID_SKILL_LOOP_IDS,
  VALID_SKILL_MANIFEST_KEYS,
  VALID_SKILL_ROLE_GROUPS,
  type CanonicalSkillLoopId,
  type SkillAutonomyLevel,
  type SkillLayer,
  type SkillManifest,
  type SkillManifestTopKey,
  type SkillRoleGroup,
} from './types.js'
import {
  assertPathWithinRoot,
  collectSkillReferenceFiles,
  computeSkillDigest,
  resolveRealPathStrict,
  SEMVER_RE,
  SKILL_DOC_GLOBAL_FLAGS,
  STRICT_REQUIRED_CLI_FLAGS,
  tokenizeCliInvocationPreserveQuotes,
} from './files.js'

export function parseSkillFrontmatter(markdown: string): {
  hasFrontmatter: boolean
  keys: string[]
  name?: string
  description?: string
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (!match) return { hasFrontmatter: false, keys: [] }
  const block = match[1]
  const keys = block
    .split(/\r?\n/)
    .filter((l) => /^[a-zA-Z0-9_-]+\s*:/.test(l))
    .map((l) => l.split(':')[0]!.trim())
    .sort()
  const nameMatch = /^name:\s*(.+)$/m.exec(block)
  const descMatch = /^description:\s*(.+)$/m.exec(block)
  const stripQuotes = (s?: string) => {
    if (!s) return undefined
    const t = s.trim()
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1)
    }
    return t
  }
  return {
    hasFrontmatter: true,
    keys,
    name: stripQuotes(nameMatch?.[1]),
    description: stripQuotes(descMatch?.[1]),
  }
}

export function parseFrontmatter(markdown: string): { hasFrontmatter: boolean; name?: string; description?: string } {
  const parsed = parseSkillFrontmatter(markdown)
  return {
    hasFrontmatter: parsed.hasFrontmatter,
    name: parsed.name,
    description: parsed.description,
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
        if (tokens.length >= 5) break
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

export function resolveCommandIdOwnerService(commandId: string, registry: CommandRegistry): {
  service: string
  owner: string | undefined
  isKnownPlugin: boolean
} {
  const parts = commandId.split('.')
  const prefix = parts[0] ?? commandId
  if (parts[0] === 'ops' && parts[1] === 'patrol') {
    const owner =
      registry.getServiceOwner('ops.patrol') ?? registry.getServiceOwner('patrol')
    return { service: 'ops.patrol', owner, isKnownPlugin: true }
  }
  const directOwner = registry.getServiceOwner(prefix)
  if (directOwner) {
    return { service: prefix, owner: directOwner, isKnownPlugin: KNOWN_PLUGIN_SERVICES.has(prefix) }
  }
  const mappedPluginService = PLUGIN_COMMAND_ID_SERVICE_MAP[prefix]
  if (mappedPluginService) {
    const owner =
      registry.getServiceOwner(mappedPluginService) ??
      (mappedPluginService === 'ops.patrol' ? registry.getServiceOwner('patrol') : undefined)
    return {
      service: mappedPluginService,
      owner,
      isKnownPlugin: true,
    }
  }
  return { service: prefix, owner: undefined, isKnownPlugin: false }
}

export function readStringRecord<T>(raw: unknown, map: (v: unknown) => T): Record<string, T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, T> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = map(v)
  return out
}

/** npm packages that provide the known external plugin services. */
export const PLUGIN_PACKAGES: Record<string, string> = {
  patrol: '@aisaaskit/plugin-patrol',
  'ops.patrol': '@aisaaskit/plugin-patrol',
}

export function pluginInstallSteps(service: string): string[] {
  const pkg = PLUGIN_PACKAGES[service]
  if (!pkg) return []
  const domain = normalizePluginDomain(service)
  return [
    `aisaaskit plugin install ${domain}`,
    `npm install --save-dev ${pkg}`,
    `export AISAAS_PLUGINS_DIR="$PWD/node_modules/${pkg}"`,
    'aisaaskit plugin list --json',
  ]
}

export interface SkillMissingCommand {
  command: string
  optional: boolean
  service?: string
  plugin?: string
}

export interface SkillBlocker {
  type: 'plugin_missing' | 'plugin_incompatible' | 'plugin_outdated' | 'command_missing'
  service: string
  package?: string
  required_cli_api?: string
  detected_version?: string
  detected_cli_api?: string
  commands: string[]
  reason: string
  install: string[]
}

export interface SkillLocalAlternative {
  command_id: string
  command: string
  reason: string
}

export interface SkillCloudStepInfo {
  command: string
  auth: string
  remote_effect: string
  optional: boolean
  step_permissions: string[]
}

export interface SkillExecutability {
  executable: boolean
  available: string[]
  missing: SkillMissingCommand[]
  blocked_by: SkillBlocker[]
  local_alternatives: SkillLocalAlternative[]
  modes: {
    local_commands: string[]
    cloud_commands: SkillCloudStepInfo[]
    requires_login_for_local: boolean
  }
  permissions: {
    base: string[]
    mapped: Record<string, string>
    step: Record<string, string[]>
    unexplained: Array<{ command: string; permission: string }>
  }
}

export const SERVICE_LOCAL_ALTERNATIVES: Record<
  string,
  Array<{ command_id: string; command: string; reason: string }>
> = {
  game: [
    {
      command_id: 'project.verify',
      command: 'aisaaskit project verify --dir <dir> --json',
      reason: 'Run built-in static project & AppGraph checks locally without the game plugin.',
    },
    {
      command_id: 'project.qa.smoke',
      command: 'aisaaskit project qa smoke --dir <dir> --serve --all-pages --json',
      reason: 'Validate rendered HTML5 portal pages locally using the built-in smoke runner.',
    },
    {
      command_id: 'project.qa.walkthrough',
      command: 'aisaaskit project qa walkthrough --dir <dir> --serve --browser --all-pages --json',
      reason: 'Run local browser walkthrough & screenshot checks without channel packaging.',
    },
  ],
  ml: [
    {
      command_id: 'console.ai.eval.run',
      command: 'aisaaskit console ai eval run --dir <dir> --json',
      reason: 'Run local deterministic agent eval suites without external GPU training plugins.',
    },
    {
      command_id: 'console.ai.eval.compare',
      command: 'aisaaskit console ai eval compare --baseline <before.json> --candidate <after.json> --json',
      reason: 'Compare local evaluation snapshots offline before training or routing changes.',
    },
    {
      command_id: 'project.verify',
      command: 'aisaaskit project verify --dir <dir> --json',
      reason: 'Verify local project contracts and guardrails without ML plugin commands.',
    },
  ],
  patrol: [
    {
      command_id: 'base.doctor',
      command: 'aisaaskit doctor --dir <dir> --json',
      reason: 'Inspect local SDK, contract, and skill health without the patrol plugin.',
    },
    {
      command_id: 'ops.meta.next',
      command: 'aisaaskit ops meta next --offline --dir <dir> --json',
      reason: 'Collect local platform friction signals offline without patrol orchestration.',
    },
  ],
}

/**
 * Matching a skill does not make it runnable: report which required commands are
 * registered in the live registry, which plugin blocks the rest, feasible local
 * alternatives, and how each command permission is covered (base / mapped /
 * per-step / optional). Installing a skill never grants permissions; this is
 * informational for the runtime check.
 */
export function assessSkillExecutability(
  skill: SkillManifest,
  registry: CommandRegistry,
  pluginStatuses: readonly PluginStatusEntry[] = [],
): SkillExecutability {
  const req = skill.requires
  const available: string[] = []
  const missing: SkillMissingCommand[] = []
  const blockers = new Map<string, SkillBlocker>()
  const unexplained: Array<{ command: string; permission: string }> = []
  const localCommands: string[] = []
  const cloudCommands: SkillCloudStepInfo[] = []
  let hasNonOptionalCloudAuth = false

  for (const cmdId of req.commands) {
    const optional = req.optional.includes(cmdId)
    const cmd = registry.listAll().find((c) => c.spec.id === cmdId)
    if (cmd) {
      available.push(cmdId)
      const remoteEffect = cmd.spec.effects.remote
      const authMode = cmd.spec.auth ?? 'none'
      if (remoteEffect === 'none' && authMode !== 'required') {
        localCommands.push(cmdId)
      } else {
        cloudCommands.push({
          command: cmdId,
          auth: authMode,
          remote_effect: remoteEffect,
          optional,
          step_permissions: req.step_permissions[cmdId] ?? [],
        })
        if (!optional && authMode === 'required') {
          hasNonOptionalCloudAuth = true
        }
      }
      if (optional) continue
      for (const p of cmd.spec.permissions ?? []) {
        const mapped = req.permission_map[p]
        const covered =
          req.permissions.includes(p) ||
          (mapped !== undefined && req.permissions.includes(mapped)) ||
          (req.step_permissions[cmdId] ?? []).includes(p)
        if (!covered) unexplained.push({ command: cmdId, permission: p })
      }
      continue
    }
    const info = resolveCommandIdOwnerService(cmdId, registry)
    const pkg = info.isKnownPlugin ? PLUGIN_PACKAGES[info.service] : undefined
    missing.push({
      command: cmdId,
      optional,
      ...(info.isKnownPlugin ? { service: info.service } : {}),
      ...(pkg ? { plugin: pkg } : {}),
    })
    if (optional) continue

    const isBuiltinService = registry.getServiceOwner(info.service) === 'builtin'
    const normalizedService = normalizePluginDomain(info.service)
    const loadedPlugin = !isBuiltinService
      ? pluginStatuses.find(
          (p) =>
            (p.service === info.service || normalizePluginDomain(p.service) === normalizedService) &&
            p.status === 'loaded',
        )
      : undefined
    const rejectedPlugin = !isBuiltinService
      ? (pluginStatuses.find(
          (p) =>
            (p.service === info.service || normalizePluginDomain(p.service) === normalizedService) &&
            p.status === 'rejected',
        ) ?? pluginStatuses.find((p) => p.status === 'rejected' && p.service === 'unknown'))
      : undefined
    const isPluginRelated = info.isKnownPlugin || Boolean(loadedPlugin) || Boolean(rejectedPlugin)

    const key = isPluginRelated ? `plugin:${info.service}` : `cmd:${info.service}`
    const existing = blockers.get(key)
    if (existing) {
      existing.commands.push(cmdId)
      continue
    }
    if (loadedPlugin) {
      blockers.set(key, {
        type: 'plugin_outdated',
        service: info.service,
        ...(pkg ? { package: pkg } : {}),
        required_cli_api: CLI_API_VERSION,
        detected_version: loadedPlugin.version,
        detected_cli_api: loadedPlugin.cli_api,
        commands: [cmdId],
        reason: `Loaded plugin ${loadedPlugin.plugin_id}@${loadedPlugin.version} does not provide required command(s) (update plugin).`,
        install: pluginInstallSteps(info.service),
      })
    } else if (rejectedPlugin) {
      blockers.set(key, {
        type: 'plugin_incompatible',
        service: info.service,
        ...(pkg ? { package: pkg } : {}),
        required_cli_api: CLI_API_VERSION,
        detected_version: rejectedPlugin.version,
        detected_cli_api: rejectedPlugin.cli_api,
        commands: [cmdId],
        reason: `Plugin ${rejectedPlugin.plugin_id}@${rejectedPlugin.version} was rejected: ${rejectedPlugin.rejection_reason ?? 'incompatible'}`,
        install: pluginInstallSteps(info.service),
      })
    } else if (info.isKnownPlugin) {
      blockers.set(key, {
        type: 'plugin_missing',
        service: info.service,
        ...(pkg ? { package: pkg } : {}),
        required_cli_api: CLI_API_VERSION,
        commands: [cmdId],
        reason: `Plugin service "${info.service}" is not loaded.`,
        install: pluginInstallSteps(info.service),
      })
    } else {
      blockers.set(key, {
        type: 'command_missing',
        service: info.service,
        commands: [cmdId],
        reason: `Command(s) not registered in this CLI version.`,
        install: ['npm install -g aisaaskit@latest'],
      })
    }
  }

  const blocked_by = Array.from(blockers.values())
  const local_alternatives: SkillLocalAlternative[] = []
  const seenAlts = new Set<string>()
  if (blocked_by.length > 0) {
    for (const blocker of blocked_by) {
      for (const alt of SERVICE_LOCAL_ALTERNATIVES[normalizePluginDomain(blocker.service)] ?? []) {
        if (seenAlts.has(alt.command_id)) continue
        if (!registry.hasCommandId(alt.command_id)) continue
        seenAlts.add(alt.command_id)
        local_alternatives.push(alt)
      }
    }
    for (const cmdId of localCommands) {
      if (seenAlts.has(cmdId)) continue
      const cmd = registry.listAll().find((c) => c.spec.id === cmdId)
      if (!cmd) continue
      seenAlts.add(cmdId)
      local_alternatives.push({
        command_id: cmdId,
        command: `aisaaskit ${cmd.spec.path.join(' ')} --json`,
        reason: 'Available local command from this skill that runs without missing plugins.',
      })
    }
  }

  return {
    executable: blocked_by.length === 0,
    available,
    missing,
    blocked_by,
    local_alternatives,
    modes: {
      local_commands: localCommands,
      cloud_commands: cloudCommands,
      requires_login_for_local: localCommands.length === 0 && hasNonOptionalCloudAuth,
    },
    permissions: {
      base: req.permissions,
      mapped: req.permission_map,
      step: req.step_permissions,
      unexplained,
    },
  }
}

export interface SkillLinkDependency {
  skill_id: string
  file: string
  via: 'link' | 'manifest'
}

export function assertExplicitSkillSource(
  ctx: CommandContext,
  sourceArg: string | undefined,
): string | undefined {
  if (sourceArg === undefined) return undefined
  const trimmed = sourceArg.trim()
  if (!trimmed) {
    throw new CliExecutionError({
      code: 'SKILL_SOURCE_NOT_FOUND',
      category: 'args',
      reason: 'Explicit --source path cannot be empty. Refusing to fall back to bundled skills.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass an existing skills directory via --source <dir> or omit --source.',
      data: { source: '', installed_count: 0, count: 0, published: [] },
    })
  }
  const abs = resolve(ctx.cwd, trimmed)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new CliExecutionError({
      code: 'SKILL_SOURCE_NOT_FOUND',
      category: 'args',
      reason: `Explicit --source directory "${abs}" does not exist or is not a directory. Refusing to fall back to bundled skills.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Verify the --source directory path or omit --source to use bundled/workspace skills.',
      data: { source: abs, installed_count: 0, count: 0, published: [] },
    })
  }
  if (loadAvailableSkills(abs).length === 0) {
    throw new CliExecutionError({
      code: 'SKILL_SOURCE_NOT_FOUND',
      category: 'args',
      reason: `Explicit --source directory "${abs}" contains no valid skills (expected <skill_id>/manifest.yaml and SKILL.md). Refusing to fall back to bundled skills.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Ensure each skill subdirectory under --source contains both manifest.yaml and SKILL.md.',
      data: { source: abs, installed_count: 0, count: 0, published: [] },
    })
  }
  return abs
}

export function collectSkillLinkDependencies(skill: SkillManifest): SkillLinkDependency[] {
  const deps: SkillLinkDependency[] = []
  const seen = new Set<string>()
  const skillsParent = dirname(skill.dir)

  for (const reqSkill of skill.requires.skills) {
    const trimmed = reqSkill.trim()
    if (!trimmed) continue
    assertValidSkillId(trimmed, `${skill.id} requires.skills`)
    if (trimmed === skill.id) continue
    const key = `${trimmed}|SKILL.md`
    if (!seen.has(key)) {
      seen.add(key)
      deps.push({ skill_id: trimmed, file: 'SKILL.md', via: 'manifest' })
    }
  }

  for (const relDoc of ['SKILL.md', ...skill.reference_files]) {
    const absDoc = join(skill.dir, relDoc)
    if (!existsSync(absDoc)) continue
    assertPathWithinRoot(skill.dir, absDoc, `${skill.id}/${relDoc}`)
    const content = readFileSync(absDoc, 'utf8')
    for (const m of content.matchAll(/\]\(([^)\s]+)\)/g)) {
      const rawTarget = m[1]?.trim()
      if (!rawTarget || /^https?:|^mailto:|^#/i.test(rawTarget)) continue
      const cleanTarget = rawTarget.split('#')[0]!.split('?')[0]!
      if (!cleanTarget.endsWith('.md')) continue
      if (isAbsolute(cleanTarget)) {
        throw new CliExecutionError({
          code: 'SKILL_PATH_ESCAPE',
          category: 'args',
          reason: `Skill "${skill.id}" (${relDoc}) contains absolute markdown link "${rawTarget}" outside the skills directory.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Use relative markdown links within the skill or to sibling skills (SKILL.md or references/*.md).',
        })
      }
      const resolvedTarget = resolve(dirname(absDoc), cleanTarget)
      const relToOwn = relative(skill.dir, resolvedTarget)
      const relToOwnPosix = relToOwn.split('\\').join('/')
      if (!isAbsolute(relToOwn) && relToOwnPosix !== '..' && !relToOwnPosix.startsWith('../')) {
        continue
      }
      const relToParent = relative(skillsParent, resolvedTarget)
      const relToParentPosix = relToParent.split('\\').join('/')
      if (
        !relToParentPosix ||
        isAbsolute(relToParent) ||
        relToParentPosix === '..' ||
        relToParentPosix.startsWith('../')
      ) {
        throw new CliExecutionError({
          code: 'SKILL_PATH_ESCAPE',
          category: 'args',
          reason: `Skill "${skill.id}" (${relDoc}) contains relative markdown link "${rawTarget}" that escapes the skills directory.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Relative markdown links must stay inside this skill or point to a sibling skill\'s SKILL.md / references/*.md.',
        })
      }
      const segments = relToParentPosix.split('/')
      if (segments.length < 2) {
        throw new CliExecutionError({
          code: 'SKILL_PATH_ESCAPE',
          category: 'args',
          reason: `Skill "${skill.id}" (${relDoc}) links to "${rawTarget}", which points outside any skill directory.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Relative markdown links must target files inside this skill or a sibling skill directory.',
        })
      }
      const siblingSkillId = assertValidSkillId(
        segments[0]!,
        `${skill.id}/${relDoc} link "${rawTarget}"`,
      )
      const siblingFile = segments.slice(1).join('/')
      if (!siblingSkillId || siblingSkillId === skill.id || !siblingFile) continue
      if (siblingFile !== 'SKILL.md' && !siblingFile.startsWith('references/')) {
        throw new CliExecutionError({
          code: 'SKILL_DEPENDENCY_UNSUPPORTED',
          category: 'args',
          reason: `Skill "${skill.id}" (${relDoc}) links to "../${siblingSkillId}/${siblingFile}", which is outside synced sibling skill files (SKILL.md and references/*.md).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Move "${siblingFile}" under "${siblingSkillId}/references/" or remove the relative link from "${skill.id}/${relDoc}".`,
        })
      }
      const key = `${siblingSkillId}|${siblingFile}`
      if (!seen.has(key)) {
        seen.add(key)
        deps.push({ skill_id: siblingSkillId, file: siblingFile, via: 'link' })
      }
    }
  }

  return deps
}

export function loadAvailableSkills(skillsRoot = resolveSkillsDir()): SkillManifest[] {
  if (!existsSync(skillsRoot)) return []
  const realRoot = resolveRealPathStrict(skillsRoot)
  const hasEntry = (p: string): boolean => {
    try {
      lstatSync(p)
      return true
    } catch {
      return false
    }
  }
  const skills: SkillManifest[] = []
  for (const entry of readdirSync(skillsRoot).sort()) {
    const dir = join(skillsRoot, entry)
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(dir)
    } catch {
      // Skip dangling symlinks or unreadable entries without throwing uncaught exceptions
      continue
    }
    if (!st.isDirectory()) continue
    const manifestPath = join(dir, 'manifest.yaml')
    const skillMdPath = join(dir, 'SKILL.md')
    if (!hasEntry(manifestPath) || !hasEntry(skillMdPath)) continue
    const realSkillDir = assertPathWithinRoot(realRoot, dir, 'skill directory')
    assertPathWithinRoot(realSkillDir, manifestPath, 'manifest.yaml')
    assertPathWithinRoot(realSkillDir, skillMdPath, 'SKILL.md')
    if (!existsSync(manifestPath) || !existsSync(skillMdPath)) continue
    const raw = parseYaml(readFileSync(manifestPath, 'utf8'))
    const triggersRaw = (raw.triggers as Record<string, unknown> | undefined) ?? {}
    const requiresRaw = (raw.requires as Record<string, unknown> | undefined) ?? {}
    const rawLayer = String(raw.layer ?? 'L2')
    const layer: SkillLayer = VALID_SKILL_LAYERS.includes(rawLayer as SkillLayer)
      ? (rawLayer as SkillLayer)
      : 'L2'
    const id = assertValidSkillId(String(raw.id ?? entry), manifestPath)
    const rawRoleGroup = String(raw.role_group ?? '')
    const role_group: SkillRoleGroup = VALID_SKILL_ROLE_GROUPS.includes(
      rawRoleGroup as SkillRoleGroup,
    )
      ? (rawRoleGroup as SkillRoleGroup)
      : (DEFAULT_SKILL_ROLE_GROUP_BY_ID[id] ?? 'specialist')
    const stage = raw.stage ? String(raw.stage) : undefined
    const loop_id = raw.loop_id ? String(raw.loop_id) : undefined
    const work_order_type = raw.work_order_type ? String(raw.work_order_type) : undefined
    const default_autonomy = raw.default_autonomy ? String(raw.default_autonomy) : undefined
    skills.push({
      id,
      version: String(raw.version ?? '1.0.0'),
      layer,
      role_group,
      ...(stage ? { stage } : {}),
      ...(loop_id ? { loop_id } : {}),
      ...(work_order_type ? { work_order_type } : {}),
      ...(default_autonomy ? { default_autonomy } : {}),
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
        skills: Array.isArray(requiresRaw.skills) ? requiresRaw.skills.map(String) : [],
        optional: Array.isArray(requiresRaw.optional) ? requiresRaw.optional.map(String) : [],
        permission_map: readStringRecord(requiresRaw.permission_map, (v) => String(v)),
        step_permissions: readStringRecord(requiresRaw.step_permissions, (v) =>
          Array.isArray(v) ? v.map(String) : [String(v)],
        ),
      },
      outputs: Array.isArray(raw.outputs) ? raw.outputs.map(String) : [],
      dir,
      digest: computeSkillDigest(dir),
      reference_files: collectSkillReferenceFiles(dir),
    })
  }
  return skills
}


export function assertCanonicalSkillManifest(skill: SkillManifest): void {
  const manifestPath = skill.dir ? join(skill.dir, 'manifest.yaml') : ''
  const hasDiskManifest = Boolean(manifestPath && existsSync(manifestPath))
  const rawManifest: Record<string, unknown> = hasDiskManifest
    ? parseYaml(readFileSync(manifestPath, 'utf8'))
    : {
        id: skill.id,
        version: skill.version,
        layer: skill.layer,
        role_group: skill.role_group,
        ...(skill.stage !== undefined ? { stage: skill.stage } : {}),
        ...(skill.loop_id !== undefined ? { loop_id: skill.loop_id } : {}),
        ...(skill.work_order_type !== undefined ? { work_order_type: skill.work_order_type } : {}),
        ...(skill.default_autonomy !== undefined
          ? { default_autonomy: skill.default_autonomy }
          : {}),
        kind: skill.kind,
        ...(skill.summary !== undefined ? { summary: skill.summary } : {}),
        triggers: skill.triggers,
        requires: skill.requires,
        outputs: skill.outputs,
      }

  const problems: string[] = []
  const allowedKeys = new Set<string>(VALID_SKILL_MANIFEST_KEYS)
  for (const key of Object.keys(rawManifest)) {
    if (!allowedKeys.has(key)) {
      problems.push(
        `unknown top-level key "${key}" (allowed: ${VALID_SKILL_MANIFEST_KEYS.join(', ')})`,
      )
    }
  }

  const rawId = String(rawManifest.id ?? skill.id ?? '').trim()
  assertValidSkillId(rawId, `${skill.id}/manifest.yaml`)

  const rawVersion = String(rawManifest.version ?? skill.version ?? '').trim()
  if (!rawVersion || !SEMVER_RE.test(rawVersion)) {
    problems.push(`invalid semver version "${rawVersion}"`)
  }

  const rawLayer = String(rawManifest.layer ?? skill.layer ?? '').trim()
  if (!VALID_SKILL_LAYERS.includes(rawLayer as SkillLayer)) {
    problems.push(`invalid layer "${rawLayer}" (expected ${VALID_SKILL_LAYERS.join('|')})`)
  }

  const rawRoleGroup = String(rawManifest.role_group ?? skill.role_group ?? '').trim()
  if (!VALID_SKILL_ROLE_GROUPS.includes(rawRoleGroup as SkillRoleGroup)) {
    problems.push(
      `invalid role_group "${rawRoleGroup}" (expected ${VALID_SKILL_ROLE_GROUPS.join('|')})`,
    )
  }

  const hasLoopId =
    ('loop_id' in rawManifest && rawManifest.loop_id !== undefined && rawManifest.loop_id !== null) ||
    skill.loop_id !== undefined
  if (hasLoopId) {
    const rawLoopId = String(rawManifest.loop_id ?? skill.loop_id ?? '').trim()
    if (!(VALID_SKILL_LOOP_IDS as readonly string[]).includes(rawLoopId)) {
      problems.push(
        `non-canonical or invalid loop_id "${rawLoopId}" (expected ${VALID_SKILL_LOOP_IDS.join('|')})`,
      )
    }
  }

  const hasDefaultAutonomy =
    ('default_autonomy' in rawManifest &&
      rawManifest.default_autonomy !== undefined &&
      rawManifest.default_autonomy !== null) ||
    skill.default_autonomy !== undefined
  if (hasDefaultAutonomy) {
    const rawAutonomy = String(rawManifest.default_autonomy ?? skill.default_autonomy ?? '').trim()
    if (!(VALID_SKILL_AUTONOMY_LEVELS as readonly string[]).includes(rawAutonomy)) {
      problems.push(
        `invalid default_autonomy "${rawAutonomy}" (expected ${VALID_SKILL_AUTONOMY_LEVELS.join('|')})`,
      )
    }
  }

  if (problems.length > 0) {
    throw new CliExecutionError({
      code: 'INVALID_SKILL_MANIFEST',
      category: 'contract',
      reason: `Canonical manifest validation failed for "${skill.id}": ${problems.join('; ')}`,
      exitCode: EXIT_CODES.GATE_FAILED,
      data: { skill_id: skill.id, problems },
    })
  }
}

/**
 * Deep CLI invocation parameter audit across `SKILL.md` and `references/*.md`:
 * 1) String-typed flags (`spec.inputSchema.properties[prop].type === 'string'`) passed bare without a value
 * 2) Concrete examples (`isConcreteExample && !v.isHelp`) missing required flags in `{'plan', 'version', 'topic', 'title'}`
 * 3) Invoked registered `spec.id` missing from `skill.requires.commands`
 */
export function findSkillCliParameterViolations(
  skill: SkillManifest,
  registry: CommandRegistry,
): string[] {
  const violations: string[] = []
  const requiredCmdSet = new Set<string>(skill.requires.commands)
  const docFiles = ['SKILL.md', ...skill.reference_files]

  for (const relDoc of docFiles) {
    const absDoc = join(skill.dir, relDoc)
    if (!existsSync(absDoc)) continue
    const markdown = readFileSync(absDoc, 'utf8')
    const invocations = extractCliInvocationsFromMarkdown(markdown)
    const missingCmdReported = new Set<string>()

    for (const inv of invocations) {
      if (inv.tokens[0] === 'schema') continue
      const matched = registry.matchCommand(inv.tokens)
      if (!matched.command) continue
      const spec = matched.command.spec
      const variants = inv.variants ?? [
        {
          raw: inv.raw,
          longFlags: inv.longFlags ?? [],
          rawWordCount: inv.rawWordCount ?? inv.tokens.length,
          isHelp: inv.isHelp,
          isStandalone: true,
        },
      ]
      const nonHelpVariants = variants.filter((v) => !v.isHelp)
      if (nonHelpVariants.length === 0) continue

      // (3) Documented CLI command must be declared in skill.requires.commands
      if (!requiredCmdSet.has(spec.id) && !missingCmdReported.has(spec.id)) {
        missingCmdReported.add(spec.id)
        violations.push(
          `${skill.id}/${relDoc}: invoked command "${spec.id}" is missing from manifest.yaml requires.commands`,
        )
      }

      const inputSchema = spec.inputSchema as
        | { properties?: Record<string, unknown>; required?: unknown }
        | undefined
      const props = inputSchema?.properties ?? {}
      const propByFlag = new Map<string, Record<string, unknown>>()
      for (const [k, rawProp] of Object.entries(props)) {
        if (!rawProp || typeof rawProp !== 'object' || Array.isArray(rawProp)) continue
        const propObj = rawProp as Record<string, unknown>
        propByFlag.set(k, propObj)
        propByFlag.set(k.replace(/_/g, '-'), propObj)
        propByFlag.set(k.replace(/-/g, '_'), propObj)
      }
      const requiredFlags = new Set<string>(
        Array.isArray(inputSchema?.required) ? inputSchema.required.map(String) : [],
      )

      for (const v of nonHelpVariants) {
        // (1) String-typed flag passed bare without an assigned value
        const quotedTokens = tokenizeCliInvocationPreserveQuotes(v.raw)
        for (let i = 0; i < quotedTokens.length; i++) {
          const tok = quotedTokens[i]!
          if (tok.quoted || !tok.raw.startsWith('--') || tok.raw.includes('=')) continue
          const flagName = tok.raw.slice(2)
          if (!flagName) continue
          const propSchema = propByFlag.get(flagName)
          if (propSchema && propSchema.type === 'string') {
            const nextTok = quotedTokens[i + 1]
            if (!nextTok || (!nextTok.quoted && nextTok.raw.startsWith('--'))) {
              violations.push(
                `${skill.id}/${relDoc}: string flag "--${flagName}" on ${spec.id} passed bare without value in "${v.raw}"`,
              )
            }
          }
        }

        // (2) Concrete non-help example missing required 'plan' | 'version' | 'topic' | 'title'
        const isConcreteExample =
          (v.isStandalone && (v.rawWordCount > spec.path.length || v.longFlags.length > 0)) ||
          v.longFlags.includes('json') ||
          v.longFlags.includes('format')
        if (isConcreteExample) {
          const normalizedPassedFlags = new Set<string>()
          for (const fl of v.longFlags) {
            normalizedPassedFlags.add(fl)
            normalizedPassedFlags.add(fl.replace(/_/g, '-'))
            normalizedPassedFlags.add(fl.replace(/-/g, '_'))
          }
          for (const reqFlag of STRICT_REQUIRED_CLI_FLAGS) {
            if (requiredFlags.has(reqFlag) && !normalizedPassedFlags.has(reqFlag)) {
              violations.push(
                `${skill.id}/${relDoc}: concrete example missing required flag "--${reqFlag}" on ${spec.id} in "${v.raw}"`,
              )
            }
          }
        }
      }
    }
  }

  return violations
}

export function validateSkillDirectoryForAudit(
  skill: SkillManifest,
  registry: CommandRegistry,
  opts?: { strictLoopId?: boolean; strictCliParams?: boolean },
): {
  manifestProblems: string[]
  manifestWarnings: string[]
  cliParamViolations: string[]
  hardMissingIds: string[]
  unloadedPluginIds: string[]
  invocations: ExtractedCliInvocation[]
  invalidInvocations: string[]
  unloadedPluginInvocations: string[]
} {
  const rawManifest = parseYaml(readFileSync(join(skill.dir, 'manifest.yaml'), 'utf8'))
  const rawLayer = String(rawManifest.layer ?? '')
  const rawRoleGroup = rawManifest.role_group !== undefined ? String(rawManifest.role_group) : ''
  const rawVersion = String(rawManifest.version ?? '').trim()
  const skillMd = readFileSync(join(skill.dir, 'SKILL.md'), 'utf8')
  const fm = parseFrontmatter(skillMd)

  const manifestProblems: string[] = []
  const manifestWarnings: string[] = []
  const allowedTopKeys = new Set<string>(VALID_SKILL_MANIFEST_KEYS)
  for (const key of Object.keys(rawManifest)) {
    if (!allowedTopKeys.has(key)) {
      manifestProblems.push(
        `unknown manifest top-level key "${key}" (allowed: ${VALID_SKILL_MANIFEST_KEYS.join(', ')})`,
      )
    }
  }
  if (!VALID_SKILL_LAYERS.includes(rawLayer as SkillLayer)) {
    manifestProblems.push(`invalid layer "${rawLayer}" (expected L0|L1|L2)`)
  }
  if (rawRoleGroup && !VALID_SKILL_ROLE_GROUPS.includes(rawRoleGroup as SkillRoleGroup)) {
    manifestProblems.push(
      `invalid role_group "${rawRoleGroup}" (expected ${VALID_SKILL_ROLE_GROUPS.join('|')})`,
    )
  }
  if ('loop_id' in rawManifest && rawManifest.loop_id !== undefined && rawManifest.loop_id !== null) {
    const rawLoopId = String(rawManifest.loop_id).trim()
    const isCanonicalLoop = (VALID_SKILL_LOOP_IDS as readonly string[]).includes(rawLoopId)
    const legacyTarget = LEGACY_LOOP_ID_ALIASES[rawLoopId]
    if (!isCanonicalLoop) {
      if (legacyTarget && !opts?.strictLoopId) {
        manifestWarnings.push(
          `legacy loop_id "${rawLoopId}" in manifest.yaml (use canonical "${legacyTarget}")`,
        )
      } else {
        manifestProblems.push(
          `invalid loop_id "${rawLoopId}" (expected ${VALID_SKILL_LOOP_IDS.join('|')})`,
        )
      }
    }
  }
  if (
    'default_autonomy' in rawManifest &&
    rawManifest.default_autonomy !== undefined &&
    rawManifest.default_autonomy !== null
  ) {
    const rawAutonomy = String(rawManifest.default_autonomy).trim()
    if (!(VALID_SKILL_AUTONOMY_LEVELS as readonly string[]).includes(rawAutonomy)) {
      manifestProblems.push(
        `invalid default_autonomy "${rawAutonomy}" (expected ${VALID_SKILL_AUTONOMY_LEVELS.join('|')})`,
      )
    }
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

    const invInfo = resolveInvocationPluginService(inv.tokens, registry)
    if (
      inv.isHelp &&
      ((inv.tokens.length === 1 && (invInfo.owner || invInfo.isKnownPlugin)) ||
        (inv.tokens.length === 2 && inv.tokens[0] === 'ops' && inv.tokens[1] === 'patrol') ||
        registry
          .listAll()
          .some(
            (c) =>
              c.spec.path.length >= inv.tokens.length &&
              inv.tokens.every((tok, idx) => c.spec.path[idx] === tok),
          ))
    ) {
      continue
    }

    if (invInfo.isKnownPlugin && !invInfo.owner) {
      unloadedPluginInvocations.push(`aisaaskit ${inv.tokens.join(' ')}`)
    } else {
      invalidInvocations.push(`aisaaskit ${inv.tokens.join(' ')}`)
    }
  }

  const cliParamViolations = findSkillCliParameterViolations(skill, registry)
  if (opts?.strictCliParams) {
    invalidInvocations.push(...cliParamViolations)
  }

  return {
    manifestProblems,
    manifestWarnings,
    cliParamViolations,
    hardMissingIds,
    unloadedPluginIds,
    invocations,
    invalidInvocations,
    unloadedPluginInvocations,
  }
}

