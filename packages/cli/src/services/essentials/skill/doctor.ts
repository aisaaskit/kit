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
  AGENT_SKILL_DIRS,
  findLegacyRenamedSkillDirs,
  GLOBAL_AGENT_SKILL_DIRS,
  KNOWN_PLUGIN_SERVICES,
  LEGACY_GLOBAL_ANTIGRAVITY_SKILL_DIR,
  normalizePluginDomain,
  REPLACED_SKILL_DIRS,
  resolveInvocationPluginService,
  resolveSkillHomeDir,
  SUPPORTED_SKILL_AGENTS,
  type SkillManifest,
} from './types.js'
import {
  collectSkillFiles,
  collectSkillReferenceFiles,
  computeSkillDigest,
  computeSkillFileDigests,
  findLegacyAntigravityGlobalSkillDirs,
} from './files.js'
import {
  assessSkillExecutability,
  extractCliInvocationsFromMarkdown,
  loadAvailableSkills,
  parseSkillFrontmatter,
  resolveCommandIdOwnerService,
  validateSkillDirectoryForAudit,
} from './parser.js'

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

export interface SkillDoctorWarning {
  name: string
  skill?: string
  skills?: string[]
  plugin?: string
  plugins?: string[]
  commands?: string[]
  agent?: string
  remediation?: string
  reason: string
  detail: string
}

export async function runSkillDoctorAudit(ctx: CommandContext): Promise<{
  healthy: boolean
  summary: string
  details: Record<string, unknown>
}> {
  const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
  const workspaceMode = getBooleanFlag(ctx.flags, 'workspace')
  const agentFilter = getStringFlag(ctx.flags, 'agent')
  const homeDir = resolveSkillHomeDir(ctx.flags)
  const available = loadAvailableSkills()
  const checks: Array<{ name: string; ok: boolean; detail: string }> = []
  const warnings: SkillDoctorWarning[] = []

  // 1. Validate manifests, frontmatter, required command IDs, references, and SKILL.md CLI references
  for (const skill of available) {
    const audit = validateSkillDirectoryForAudit(skill, ctx.registry, { strictCliParams: true })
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
    for (const warnMsg of audit.manifestWarnings) {
      warnings.push({
        name: `skill.manifest:${skill.id}`,
        skill: skill.id,
        reason: warnMsg,
        detail: warnMsg,
      })
    }

    if (audit.unloadedPluginIds.length > 0) {
      const plugins = Array.from(
        new Set(
          audit.unloadedPluginIds
            .map((cmdId) => normalizePluginDomain(resolveCommandIdOwnerService(cmdId, ctx.registry).service))
            .filter((p): p is string => Boolean(p)),
        ),
      )
      const reason = `Plugin command(s) require unloaded external plugin(s): ${audit.unloadedPluginIds.join(', ')}`
      warnings.push({
        name: `skill.commands:${skill.id}`,
        skill: skill.id,
        ...(plugins.length > 0 ? { plugin: plugins.join(','), plugins } : {}),
        commands: audit.unloadedPluginIds,
        reason,
        detail: reason,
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
      const plugins = Array.from(
        new Set(
          audit.unloadedPluginInvocations
            .map((inv) =>
              resolveInvocationPluginService(
                inv.replace(/^aisaaskit\s+/, '').split(/\s+/),
                ctx.registry,
              ).pluginDirName,
            )
            .filter((p): p is string => Boolean(p)),
        ),
      )
      const reason = `Unverified plugin command reference(s) (plugin not loaded): ${audit.unloadedPluginInvocations.join(', ')}`
      warnings.push({
        name: `skill.md_commands:${skill.id}`,
        skill: skill.id,
        ...(plugins.length > 0 ? { plugin: plugins.join(','), plugins } : {}),
        commands: audit.unloadedPluginInvocations,
        reason,
        detail: reason,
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
    const bundledById = new Map(available.map((s) => [s.id, s]))
    for (const [skillId, entry] of Object.entries(lockedSkills)) {
      const bundledSkill = bundledById.get(skillId)
      if (bundledSkill && entry?.digest && String(entry.digest) !== bundledSkill.digest) {
        const remediation = `aisaaskit skill install --dir . --force`
        const reason = `Project aisaas.lock digest for "${skillId}" (${String(entry.digest).slice(0, 12)}) differs from bundled CLI skill digest (${bundledSkill.digest.slice(0, 12)}). Run \`${remediation}\` to sync.`
        warnings.push({
          name: `skill.lock_drift:${skillId}`,
          skill: skillId,
          remediation,
          reason,
          detail: reason,
        })
      }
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

  // 2b. Auto-inspect current workspace ./.agent/skills for drift (and enforce when --workspace is set)
  const workspaceSkillsDir = resolve(projectDir, '.agent', 'skills')
  const workspaceDirExists = existsSync(workspaceSkillsDir)
  let workspaceInstall: {
    dir: string
    exists: boolean
    installed: number
    total: number
    up_to_date: number
    missing: string[]
    drifted: string[]
    legacy_dirs: string[]
  } | null = null

  if (workspaceDirExists || workspaceMode) {
    const installedIds: string[] = []
    const upToDateIds: string[] = []
    const missingIds: string[] = []
    const driftedIds: string[] = []

    for (const skill of available) {
      const destDir = join(workspaceSkillsDir, skill.id)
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
      workspaceSkillsDir,
      available.map((s) => s.id),
    ).map((d) => d.legacy_skill_id)

    workspaceInstall = {
      dir: workspaceSkillsDir,
      exists: workspaceDirExists,
      installed: installedIds.length,
      total: available.length,
      up_to_date: upToDateIds.length,
      missing: missingIds,
      drifted: driftedIds,
      legacy_dirs: legacyDirs,
    }

    if (driftedIds.length > 0) {
      const remediation = `aisaaskit skill install --workspace --force`
      const reason = `Workspace ./.agent/skills (${workspaceSkillsDir}) has ${driftedIds.length} drifted skill(s): ${driftedIds.join(', ')}. Run \`${remediation}\` to sync.`
      warnings.push({
        name: 'skill.workspace_drift:antigravity',
        agent: 'antigravity',
        skills: driftedIds,
        remediation,
        reason,
        detail: reason,
      })
    }

    if (workspaceMode && missingIds.length > 0) {
      const remediation = `aisaaskit skill install --workspace`
      const reason = workspaceDirExists
        ? `Workspace ./.agent/skills (${workspaceSkillsDir}) is missing ${missingIds.length}/${available.length} skill(s): ${missingIds.join(', ')}. Run \`${remediation}\` to install.`
        : `Workspace ./.agent/skills (${workspaceSkillsDir}) has not been initialized (${missingIds.length}/${available.length} skill(s) missing). Run \`${remediation}\` to install.`
      warnings.push({
        name: 'skill.workspace_missing:antigravity',
        agent: 'antigravity',
        skills: missingIds,
        remediation,
        reason,
        detail: reason,
      })
    }

    if (legacyDirs.length > 0) {
      const remediation = `aisaaskit skill install --workspace --prune-legacy`
      const reason = `Workspace ./.agent/skills (${workspaceSkillsDir}) contains ${legacyDirs.length} deprecated legacy skill dir(s): ${legacyDirs.join(', ')}. Run \`${remediation}\` to clean them up.`
      warnings.push({
        name: 'skill.workspace_legacy:antigravity',
        agent: 'antigravity',
        remediation,
        reason,
        detail: reason,
      })
    }

    if (workspaceMode) {
      const workspaceHealthy = workspaceDirExists && driftedIds.length === 0 && missingIds.length === 0
      checks.push({
        name: 'skill.workspace_sync',
        ok: workspaceHealthy,
        detail: workspaceHealthy
          ? `Workspace ./.agent/skills is in sync (${upToDateIds.length}/${available.length} up to date).`
          : `Workspace ./.agent/skills drift/missing detected (drifted: ${driftedIds.length}, missing: ${missingIds.length}). Run \`aisaaskit skill install --workspace --force\`.`,
      })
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

    if (driftedIds.length > 0) {
      const remediation = `aisaaskit skill install --global --agent ${agentName} --force`
      const reason = `Global host "${agentName}" (${absDir}) has ${driftedIds.length} drifted skill(s): ${driftedIds.join(', ')}. Run \`${remediation}\` to sync.`
      warnings.push({
        name: `skill.global_drift:${agentName}`,
        agent: agentName,
        skills: driftedIds,
        remediation,
        reason,
        detail: reason,
      })
    }

    if (missingIds.length > 0) {
      const remediation = `aisaaskit skill install --global --agent ${agentName}`
      const reason = dirExists
        ? `Global host "${agentName}" (${absDir}) is missing ${missingIds.length}/${available.length} skill(s): ${missingIds.join(', ')}. Run \`${remediation}\` to install.`
        : `Global host "${agentName}" (${absDir}) has not been initialized (${missingIds.length}/${available.length} skill(s) missing). Run \`${remediation}\` to install.`
      warnings.push({
        name: `skill.global_missing:${agentName}`,
        agent: agentName,
        skills: missingIds,
        remediation,
        reason,
        detail: reason,
      })
    }

    const legacyDirs = findLegacyRenamedSkillDirs(
      absDir,
      available.map((s) => s.id),
    ).map((d) => d.legacy_skill_id)
    if (legacyDirs.length > 0) {
      const reason = `Agent "${agentName}" (${absDir}) contains ${legacyDirs.length} deprecated legacy skill dir(s): ${legacyDirs.join(', ')}. Run \`aisaaskit skill install --global --force\` to clean them up.`
      warnings.push({
        name: `skill.legacy:${agentName}`,
        agent: agentName,
        reason,
        detail: reason,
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
    ? `${available.length} bundled skill(s) verified (${checks.length} check(s) passed${warnings.length > 0 ? `, ${warnings.length} warning(s)` : ''})`
    : `${failedChecks.length}/${checks.length} skill check(s) failed: ${failedChecks
        .slice(0, 3)
        .map((c) => `${c.name} (${c.detail})`)
        .join('; ')}`

  const capability = ctx.registry.getCapabilitySummary(ctx.entryFilePath)
  const skillSource = resolveSkillsDir()
  const skillDigests = available.map((s) => ({
    id: s.id,
    version: s.version,
    digest: s.digest,
    source_dir: s.dir,
    file_digests: computeSkillFileDigests(s.dir),
  }))

  return {
    healthy,
    summary,
    details: {
      healthy,
      cli_version: capability.cli_version,
      cli_entry_path: capability.cli_entry_path,
      capability_digest: capability.capability_digest,
      builtin_command_count: capability.builtin_command_count,
      total_command_count: capability.total_command_count,
      skill_source: skillSource,
      skill_count: available.length,
      skill_digests: skillDigests,
      checks,
      warnings,
      ...(workspaceInstall ? { workspace_install: workspaceInstall } : {}),
      global_installs: globalInstalls,
      ...(report ? { report } : {}),
    },
  }
}

