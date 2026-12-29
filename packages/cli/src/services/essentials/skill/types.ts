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


export type SkillLayer = 'L0' | 'L1' | 'L2'

export const VALID_SKILL_LAYERS: readonly SkillLayer[] = ['L0', 'L1', 'L2']

export type SkillRoleGroup = 'entry' | 'project_pipeline' | 'specialist' | 'platform_ops'

export const VALID_SKILL_ROLE_GROUPS: readonly SkillRoleGroup[] = [
  'entry',
  'project_pipeline',
  'specialist',
  'platform_ops',
]

export const VALID_SKILL_MANIFEST_KEYS = [
  'id',
  'version',
  'layer',
  'role_group',
  'stage',
  'loop_id',
  'work_order_type',
  'default_autonomy',
  'kind',
  'summary',
  'triggers',
  'requires',
  'outputs',
] as const

export type SkillManifestTopKey = (typeof VALID_SKILL_MANIFEST_KEYS)[number]

export const VALID_SKILL_LOOP_IDS = [
  'L1_saas_qa_repair',
  'L2_sdk_cli_qa_repair',
  'L3_saas_growth_conversion',
  'L4_meta_evolve',
] as const

export type CanonicalSkillLoopId = (typeof VALID_SKILL_LOOP_IDS)[number]

export const LEGACY_LOOP_ID_ALIASES: Readonly<Record<string, CanonicalSkillLoopId>> = {
  L1_qa: 'L1_saas_qa_repair',
  L2_sdk: 'L2_sdk_cli_qa_repair',
  L3_growth: 'L3_saas_growth_conversion',
  L4_evolve: 'L4_meta_evolve',
}

export const VALID_SKILL_AUTONOMY_LEVELS = ['A1', 'A2', 'A3', 'A4'] as const

export type SkillAutonomyLevel = (typeof VALID_SKILL_AUTONOMY_LEVELS)[number]

export function normalizeSkillLoopIdAlias(loopId: string): string {
  const trimmed = loopId.trim()
  return LEGACY_LOOP_ID_ALIASES[trimmed] ?? trimmed
}

export const DEFAULT_SKILL_ROLE_GROUP_BY_ID: Record<string, SkillRoleGroup> = {
  'aisaaskit-project-lifecycle': 'entry',
  'aisaaskit-platform-evolve': 'entry',
  'aisaaskit-site-discovery': 'project_pipeline',
  'aisaaskit-dev': 'project_pipeline',
  'aisaaskit-project-walkthrough': 'project_pipeline',
  'aisaaskit-loop-growth': 'project_pipeline',
  'aisaaskit-intake-triage': 'platform_ops',
  'aisaaskit-loop-qa': 'platform_ops',
  'aisaaskit-loop-sdk': 'platform_ops',
  'aisaaskit-ui-craft': 'specialist',
  'aisaaskit-seo-geo': 'specialist',
  'aisaaskit-research': 'specialist',
  'aisaaskit-game-release': 'specialist',
  'aisaaskit-ml-loop': 'specialist',
}

export interface SkillManifest {
  id: string
  version: string
  layer: SkillLayer
  role_group: SkillRoleGroup
  stage?: string
  loop_id?: string
  work_order_type?: string
  default_autonomy?: string
  kind: string
  summary?: string
  triggers: {
    categories: string[]
    symptoms: string[]
  }
  requires: {
    commands: string[]
    /** Base permissions the skill needs for its normal (non-escalated) steps. */
    permissions: string[]
    /** Optional explicit sibling skill IDs required alongside this skill. */
    skills: string[]
    /** Subset of `commands` that belong to optional branches; missing ones never block the skill. */
    optional: string[]
    /** Command permission name -> base permission that already covers it. */
    permission_map: Record<string, string>
    /** Command ID -> permissions granted only for that step through the runtime approval flow. */
    step_permissions: Record<string, string[]>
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
  antigravity: '.gemini/config/skills',
  cursor: '.cursor/skills',
  agents: '.agents/skills',
  windsurf: '.windsurf/skills',
}

export const LEGACY_GLOBAL_ANTIGRAVITY_SKILL_DIR = '.gemini/antigravity/skills'

export const SUPPORTED_SKILL_AGENTS = Object.keys(AGENT_SKILL_DIRS)

/**
 * Replaced or merged skill directories cleaned up automatically by `skill install`
 * and reported by `doctor --scope skills` so agent runtimes keep only the 14 canonical
 * `aisaaskit-*` skills without stale context pollution.
 */
export const REPLACED_SKILL_DIRS: Record<string, string> = {
  'seo-geo-component-guard': 'aisaaskit-seo-geo',
  'wf-saas-qa-repair': 'aisaaskit-loop-qa',
  'wf-sdk-cli-qa-repair': 'aisaaskit-loop-sdk',
  'wf-saas-growth-conversion': 'aisaaskit-loop-growth',
  'wf-meta-skill-workflow-evolve': 'aisaaskit-platform-evolve',
  'aisaaskit-topic-research': 'aisaaskit-research',
  'aisaaskit-competitor-research': 'aisaaskit-research',
  'aisaaskit-loop-evolve': 'aisaaskit-platform-evolve',
  'aisaaskit-app-walkthrough': 'aisaaskit-project-walkthrough',
}

export interface LegacyRenamedSkillDir {
  legacy_skill_id: string
  replaced_by: string
  path: string
}

/**
 * Scan a skill target directory for replaced/merged skill directories.
 * Only matches directories containing `SKILL.md` or `manifest.yaml` so unrelated user folders are never touched.
 */
export function findLegacyRenamedSkillDirs(
  targetDir: string,
  _discoveredSkillIds?: Iterable<string>,
): LegacyRenamedSkillDir[] {
  if (!existsSync(targetDir)) return []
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
    const replacedBy = REPLACED_SKILL_DIRS[name]
    if (!replacedBy) continue
    const fullPath = join(targetDir, name)
    const looksLikeSkillDir =
      existsSync(join(fullPath, 'SKILL.md')) || existsSync(join(fullPath, 'manifest.yaml'))
    if (!looksLikeSkillDir) continue

    found.push({
      legacy_skill_id: name,
      replaced_by: replacedBy,
      path: fullPath,
    })
  }
  return found.sort((a, b) => a.legacy_skill_id.localeCompare(b.legacy_skill_id))
}

export const KNOWN_PLUGIN_SERVICES = new Set<string>(['ops.patrol', 'patrol'])

export const PLUGIN_COMMAND_ID_SERVICE_MAP: Record<string, string> = {
  agent: 'ops.patrol',
  patrol: 'ops.patrol',
  pipeline: 'ops.patrol',
  eval: 'ops.patrol',
  evolution: 'ops.patrol',
}

export function normalizePluginDomain(service: string): string {
  return service === 'ops.patrol' ? 'patrol' : service
}

export function resolveInvocationPluginService(
  tokens: readonly string[],
  registry: CommandRegistry,
): {
  service: string
  pluginDirName: string
  owner: string | undefined
  isKnownPlugin: boolean
} {
  const first = tokens[0] ?? ''
  const second = tokens[1] ?? ''
  if (first === 'ops' && second === 'patrol') {
    const owner =
      registry.getServiceOwner('ops.patrol') ?? registry.getServiceOwner('patrol')
    return {
      service: 'ops.patrol',
      pluginDirName: 'patrol',
      owner,
      isKnownPlugin: true,
    }
  }
  if (KNOWN_PLUGIN_SERVICES.has(first)) {
    const canonical = first === 'patrol' ? 'ops.patrol' : first
    const owner =
      registry.getServiceOwner(canonical) ??
      (canonical === 'ops.patrol' ? registry.getServiceOwner('patrol') : undefined)
    return {
      service: canonical,
      pluginDirName: normalizePluginDomain(canonical),
      owner,
      isKnownPlugin: true,
    }
  }
  return {
    service: first,
    pluginDirName: first,
    owner: registry.getServiceOwner(first),
    isKnownPlugin: false,
  }
}

export function resolveSkillHomeDir(flags?: Record<string, FlagValue>): string {
  const flagHome = flags ? getStringFlag(flags, 'home') : undefined
  if (flagHome) return resolve(flagHome)
  if (process.env.AISAAS_HOME_DIR) return resolve(process.env.AISAAS_HOME_DIR)
  return homedir()
}

export const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/
export const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_@%+=:,./-]+$/
export const MAX_SKILL_REFERENCE_DEPTH = 8
export const MAX_SKILL_REFERENCE_FILES = 200
export const MAX_SYMLINK_HOPS = 16

export function assertValidSkillId(rawId: string, context?: string): string {
  const id = rawId.trim()
  if (
    !id ||
    rawId !== id ||
    !SKILL_ID_RE.test(id) ||
    id.includes('..') ||
    id.includes('/') ||
    id.includes('\\')
  ) {
    throw new CliExecutionError({
      code: 'INVALID_SKILL_ID',
      category: 'args',
      reason: `Invalid skill ID "${rawId}"${context ? ` (${context})` : ''}. Skill IDs must match ^[a-z0-9][a-z0-9._-]*$ and must not contain "/", "\\", or "..".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return id
}

export function shellQuote(value: string): string {
  if (value.length > 0 && SAFE_SHELL_TOKEN_RE.test(value)) {
    return value
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

