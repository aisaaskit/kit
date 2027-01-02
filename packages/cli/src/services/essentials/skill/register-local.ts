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
  assertValidSkillId,
  findLegacyRenamedSkillDirs,
  GLOBAL_AGENT_SKILL_DIRS,
  LEGACY_GLOBAL_ANTIGRAVITY_SKILL_DIR,
  REPLACED_SKILL_DIRS,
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
import {
  assertPathWithinRoot,
  buildSkillConflictDiff,
  collectSkillFiles,
  collectSkillReferenceFiles,
  computeSkillDigest,
  computeSkillFileDigests,
  findLegacyAntigravityGlobalSkillDirs,
  resolveRealPathStrict,
  sha256File,
  type SkillConflictDiff,
} from './files.js'
import {
  assessSkillExecutability,
  assertExplicitSkillSource,
  collectSkillLinkDependencies,
  loadAvailableSkills,
  type SkillLinkDependency,
} from './parser.js'
import { SKILL_INSTALL_SPEC, SKILL_LIST_SPEC, SKILL_RESOLVE_SPEC } from './specs.js'

export function registerSkillLocalCommands(registry: CommandRegistry): void {
  registry.register(
    SKILL_LIST_SPEC,
    (ctx) => {
      const layerFilter = getStringFlag(ctx.flags, 'layer')
      const roleFilter = getStringFlag(ctx.flags, 'role')
      const all = loadAvailableSkills()
      const filtered = all.filter((s) => {
        if (layerFilter && s.layer !== layerFilter) return false
        if (roleFilter && s.role_group !== roleFilter) return false
        return true
      })
      const roleGroups: Record<SkillRoleGroup, string[]> = {
        entry: [],
        project_pipeline: [],
        specialist: [],
        platform_ops: [],
      }
      for (const s of filtered) {
        roleGroups[s.role_group].push(s.id)
      }
      const capability = ctx.registry.getCapabilitySummary(ctx.entryFilePath)
      const skillsRoot = resolveSkillsDir()
      return okResult(SKILL_LIST_SPEC.id, {
        cli_version: capability.cli_version,
        cli_entry_path: capability.cli_entry_path,
        capability_digest: capability.capability_digest,
        builtin_command_count: capability.builtin_command_count,
        total_command_count: capability.total_command_count,
        skill_source: skillsRoot,
        skills_root: skillsRoot,
        count: filtered.length,
        role_groups: roleGroups,
        skills: filtered.map((s) => ({
          id: s.id,
          version: s.version,
          layer: s.layer,
          role_group: s.role_group,
          ...(s.stage ? { stage: s.stage } : {}),
          ...(s.loop_id ? { loop_id: s.loop_id } : {}),
          ...(s.work_order_type ? { work_order_type: s.work_order_type } : {}),
          ...(s.default_autonomy ? { default_autonomy: s.default_autonomy } : {}),
          kind: s.kind,
          ...(s.summary ? { summary: s.summary } : {}),
          digest: s.digest,
          source_dir: s.dir,
          file_digests: computeSkillFileDigests(s.dir),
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
      const isWorkspace = getBooleanFlag(ctx.flags, 'workspace')
      const isGlobal = !isWorkspace && (getBooleanFlag(ctx.flags, 'global') || getBooleanFlag(ctx.flags, 'g'))
      const dirMap = isGlobal ? GLOBAL_AGENT_SKILL_DIRS : AGENT_SKILL_DIRS
      const supported = Object.keys(dirMap)
      const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const baseDir = isGlobal ? resolveSkillHomeDir(ctx.flags) : projectDir
      const force = getBooleanFlag(ctx.flags, 'force')

      const rawSelector = targetFlag ?? agentFlag ?? (isWorkspace ? 'antigravity' : isGlobal ? 'all' : undefined)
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
      const sourceAbs = assertExplicitSkillSource(ctx, sourceArg)
      const skillMap = new Map<string, SkillManifest>()
      const sourceRoots: string[] = [resolveSkillsDir()]
      const extraCandidates = [
        ...(isGlobal && getStringFlag(ctx.flags, 'dir') === undefined
          ? []
          : [resolve(projectDir, 'skills'), resolve(projectDir, '.aisaas', 'skills')]),
        ...(sourceAbs ? [sourceAbs] : []),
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
      let skills = allDiscoveredSkills
      let selectedOnly: string[] | undefined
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
          if (!skillMap.has(reqId)) {
            unknownSkills.push(reqId)
          } else {
            resolvedOnlySet.add(reqId)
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

      // Skills whose relative markdown links point into other skills need those files next to them.
      // Resolve dependencies per target so multi-target --only installs only sync a dependency to
      // targets missing it, never touching targets that already have user-customized copies.
      const targetSelectedIds = new Map<string, Set<string>>()
      const depMap = new Map<string, { skill_id: string; required_by: string }>()
      const unresolvedRefs: Array<{ skill_id: string; reference: string }> = []
      const unresolvedSeen = new Set<string>()
      const recordUnresolved = (skill_id: string, reference: string) => {
        const key = `${skill_id}|${reference}`
        if (!unresolvedSeen.has(key)) {
          unresolvedSeen.add(key)
          unresolvedRefs.push({ skill_id, reference })
        }
      }

      for (const t of targets) {
        const idsForTarget = new Set(skills.map((s) => s.id))
        const depQueue = [...skills]
        while (depQueue.length > 0) {
          const current = depQueue.shift()!
          for (const dep of collectSkillLinkDependencies(current)) {
            if (idsForTarget.has(dep.skill_id)) {
              const selectedSkill = skillMap.get(dep.skill_id)
              if (selectedSkill && existsSync(join(selectedSkill.dir, dep.file))) continue
              recordUnresolved(current.id, `../${dep.skill_id}/${dep.file}`)
              continue
            }
            const existingTargetDepFile = join(t.target_dir, dep.skill_id, dep.file)
            if (existsSync(existingTargetDepFile)) {
              assertPathWithinRoot(t.target_dir, existingTargetDepFile, 'dependency target file')
              continue
            }
            const depSkill = skillMap.get(dep.skill_id)
            if (!depSkill || !existsSync(join(depSkill.dir, dep.file))) {
              recordUnresolved(current.id, `../${dep.skill_id}/${dep.file}`)
              continue
            }
            idsForTarget.add(depSkill.id)
            depQueue.push(depSkill)
            if (!depMap.has(depSkill.id)) {
              depMap.set(depSkill.id, { skill_id: depSkill.id, required_by: current.id })
            }
          }
        }
        targetSelectedIds.set(t.target_dir, idsForTarget)
      }

      const dependencies = Array.from(depMap.values())
      if (unresolvedRefs.length > 0) {
        const missingIds = Array.from(new Set(unresolvedRefs.map((u) => u.reference.split('/')[1]))).sort()
        throw new CliExecutionError({
          code: 'SKILL_DEPENDENCY_MISSING',
          category: 'args',
          reason: `Skill reference(s) point to skill(s) that no source provides: ${unresolvedRefs
            .map((u) => `${u.skill_id} -> ${u.reference}`)
            .join(', ')}. Nothing was installed.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Provide ${missingIds.join(', ')} via --source <dir> (or install it into the target first), or remove the relative link(s) from the skill.`,
          data: { unresolved: unresolvedRefs, missing_skills: missingIds },
        })
      }
      const allTargetSelectedIds = new Set<string>(skills.map((s) => s.id))
      for (const ids of targetSelectedIds.values()) {
        for (const id of ids) allTargetSelectedIds.add(id)
      }
      if (dependencies.length > 0) {
        skills = allDiscoveredSkills.filter((s) => allTargetSelectedIds.has(s.id))
      }

      const capability = ctx.registry.getCapabilitySummary(ctx.entryFilePath)
      const skillSource = sourceAbs ?? resolveSkillsDir()
      const skipConflicting = getBooleanFlag(ctx.flags, 'skip-conflicting')
      const conflicts: Array<{
        agent: string
        skill_id: string
        file: string
        relative_file: string
        kind: 'modified' | 'extra_local_file'
        source_sha256: string | null
        target_sha256: string
        diff_summary: string
        reason: string
      }> = []
      const conflictDiffs: SkillConflictDiff[] = []
      const skippedConflicts: Array<{
        agent: string
        skill_id: string
        dest: string
        files: string[]
        diff_summary: string
        file_diffs: SkillConflictDiff[]
        reason: string
      }> = []
      const skippedSkillIds = new Set<string>()
      const installed: Array<{
        agent: string
        skill_id: string
        version: string
        dest: string
        source_dir: string
        digest: string
        file_digests: Record<string, string>
      }> = []
      const unchanged: Array<{
        agent: string
        skill_id: string
        version: string
        dest: string
        source_dir: string
        digest: string
        file_digests: Record<string, string>
      }> = []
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

      if (
        isGlobal &&
        shouldPruneLegacy &&
        targets.some((t) => t.agent === 'antigravity' && !t.is_custom)
      ) {
        const legacyAgyDirs = findLegacyAntigravityGlobalSkillDirs(baseDir)
        for (const legacy of legacyAgyDirs) {
          if (
            selectedOnly &&
            !selectedOnly.includes(legacy.replaced_by) &&
            !selectedOnly.includes(legacy.legacy_skill_id)
          ) {
            continue
          }
          if (!prunedLegacy.some((p) => p.path === legacy.path)) {
            prunedLegacy.push({
              agent: 'antigravity',
              legacy_skill_id: legacy.legacy_skill_id,
              replaced_by: legacy.replaced_by,
              path: legacy.path,
            })
          }
        }
      }

      for (const t of targets) {
        const idsForTarget = targetSelectedIds.get(t.target_dir) ?? new Set<string>()
        const targetSkills = skills.filter((s) => idsForTarget.has(s.id))
        for (const skill of targetSkills) {
          assertValidSkillId(skill.id, 'skill install')
          const destDir = join(t.target_dir, skill.id)
          assertPathWithinRoot(t.target_dir, destDir, 'install target directory')
          const filesToSync = collectSkillFiles(skill.dir)
          const expectedRefSet = new Set(skill.reference_files)
          const destRefFiles = existsSync(destDir) ? collectSkillReferenceFiles(destDir) : []
          const staleFiles = destRefFiles.filter((relPath) => !expectedRefSet.has(relPath))

          let hasConflict = false
          const skillConflictFiles: string[] = []
          const skillConflictDiffs: SkillConflictDiff[] = []
          for (const fname of filesToSync) {
            const srcFile = join(skill.dir, fname)
            const destFile = join(destDir, fname)
            assertPathWithinRoot(skill.dir, srcFile, 'skill source file')
            assertPathWithinRoot(destDir, destFile, 'install target file')
            if (existsSync(destFile) && !force) {
              if (sha256File(srcFile) !== sha256File(destFile)) {
                hasConflict = true
                skillConflictFiles.push(destFile)
                const relFile = relative(baseDir, destFile).split('\\').join('/') || destFile
                const diff = buildSkillConflictDiff({
                  agent: t.agent,
                  skillId: skill.id,
                  srcFile,
                  destFile,
                  relativeFile: relFile,
                  kind: 'modified',
                })
                conflictDiffs.push(diff)
                skillConflictDiffs.push(diff)
                conflicts.push({
                  agent: t.agent,
                  skill_id: skill.id,
                  file: destFile,
                  relative_file: relFile,
                  kind: diff.kind,
                  source_sha256: diff.source_sha256,
                  target_sha256: diff.target_sha256,
                  diff_summary: diff.summary,
                  reason: 'Local file differs from SDK/workspace skill source; refusing to overwrite without --force.',
                })
              }
            }
          }
          if (!force && staleFiles.length > 0) {
            for (const staleRel of staleFiles) {
              hasConflict = true
              const staleAbs = join(destDir, staleRel)
              assertPathWithinRoot(destDir, staleAbs, 'stale target file')
              skillConflictFiles.push(staleAbs)
              const relFile = relative(baseDir, staleAbs).split('\\').join('/') || staleAbs
              const diff = buildSkillConflictDiff({
                agent: t.agent,
                skillId: skill.id,
                srcFile: null,
                destFile: staleAbs,
                relativeFile: relFile,
                kind: 'extra_local_file',
              })
              conflictDiffs.push(diff)
              skillConflictDiffs.push(diff)
              conflicts.push({
                agent: t.agent,
                skill_id: skill.id,
                file: staleAbs,
                relative_file: relFile,
                kind: diff.kind,
                source_sha256: diff.source_sha256,
                target_sha256: diff.target_sha256,
                diff_summary: diff.summary,
                reason: 'Extra local reference file not present in SDK/workspace skill source; refusing to delete without --force.',
              })
            }
          }
          if (hasConflict) {
            const combinedSummary = skillConflictDiffs
              .map((d) => `${d.relative_file}: ${d.summary}`)
              .join('; ')
            if (skipConflicting || ctx.dryRun) {
              skippedSkillIds.add(skill.id)
              skippedConflicts.push({
                agent: t.agent,
                skill_id: skill.id,
                dest: destDir,
                files: skillConflictFiles,
                diff_summary: combinedSummary,
                file_diffs: skillConflictDiffs,
                reason: skipConflicting
                  ? 'Skipped due to local customization conflict (--skip-conflicting).'
                  : 'Local customization conflict detected (dry-run preview; pass --skip-conflicting to keep local edits or --force to overwrite).',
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

          const fileDigests = computeSkillFileDigests(skill.dir)
          if (allExistAndMatch) {
            unchanged.push({
              agent: t.agent,
              skill_id: skill.id,
              version: skill.version,
              dest: destDir,
              source_dir: skill.dir,
              digest: skill.digest,
              file_digests: fileDigests,
            })
          } else {
            installed.push({
              agent: t.agent,
              skill_id: skill.id,
              version: skill.version,
              dest: destDir,
              source_dir: skill.dir,
              digest: skill.digest,
              file_digests: fileDigests,
            })
            copyPlan.push({ destDir, srcDir: skill.dir, files: filesToSync, staleFiles })
          }
        }
      }

      if (conflicts.length > 0 && !skipConflicting && !ctx.dryRun) {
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
        const exampleSkill = conflictingSkills[0] ?? '<skill>'
        const homeFlag = getStringFlag(ctx.flags, 'home')
        const recoverBase = [
          'aisaaskit skill install',
          ...(isGlobal ? ['--global'] : []),
          targetFlag !== undefined ? `--target ${shellQuote(targetFlag)}` : `--agent ${shellQuote(rawSelector)}`,
          ...(isGlobal
            ? (homeFlag ? [`--home ${shellQuote(resolve(ctx.cwd, homeFlag))}`] : [])
            : [`--dir ${shellQuote(projectDir)}`]),
          ...(sourceAbs ? [`--source ${shellQuote(sourceAbs)}`] : []),
          ...(pruneLegacyFlag !== undefined && !shouldPruneLegacy ? ['--prune-legacy=false'] : []),
        ].join(' ')
        const onlyFilter = selectedOnly ? ` --only ${shellQuote(selectedOnly.join(','))}` : ''
        const forcePruneGuard =
          pruneLegacyFlag === undefined && !shouldPruneLegacy ? ' --prune-legacy=false' : ''
        const hint =
          `Conflicting skills: ${skillsSummary}. ` +
          `Upgrade selectively with \`${recoverBase} --only ${shellQuote(exampleSkill)} --force${forcePruneGuard}\`, ` +
          `skip conflicting local skills with \`${recoverBase}${onlyFilter} --skip-conflicting\`, ` +
          `inspect with \`--dry-run\`, or re-run with \`--force\` to replace all local edits.`

        const previewSkippedByTarget = new Map<
          string,
          {
            agent: string
            skill_id: string
            dest: string
            files: string[]
            diff_summary: string
            file_diffs: SkillConflictDiff[]
            reason: string
          }
        >()
        for (const diff of conflictDiffs) {
          const destDir = join(
            targets.find((t) => t.agent === diff.agent)?.target_dir ?? targets[0].target_dir,
            diff.skill_id,
          )
          const key = `${diff.agent}::${diff.skill_id}`
          const existing = previewSkippedByTarget.get(key)
          if (existing) {
            existing.files.push(diff.file)
            existing.file_diffs.push(diff)
            existing.diff_summary = existing.file_diffs
              .map((d) => `${d.relative_file}: ${d.summary}`)
              .join('; ')
          } else {
            previewSkippedByTarget.set(key, {
              agent: diff.agent,
              skill_id: diff.skill_id,
              dest: destDir,
              files: [diff.file],
              diff_summary: `${diff.relative_file}: ${diff.summary}`,
              file_diffs: [diff],
              reason: 'Local customization protected; no files were overwritten without --force.',
            })
          }
        }
        const conflictSkippedPreview = Array.from(previewSkippedByTarget.values())

        throw new CliExecutionError({
          code: 'SKILL_SETUP_CONFLICT',
          category: 'contract',
          reason: `Detected ${conflicts.length} local skill customization conflict(s) across ${conflictingSkills.length} skill(s). No files were overwritten.`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          hint,
          verdict: 'failed',
          data: {
            cli_version: capability.cli_version,
            cli_entry_path: capability.cli_entry_path,
            capability_digest: capability.capability_digest,
            builtin_command_count: capability.builtin_command_count,
            total_command_count: capability.total_command_count,
            skill_source: skillSource,
            source_roots: sourceRoots,
            agent: rawSelector,
            scope: isGlobal ? 'global' : 'project',
            target_dir: targets[0].target_dir,
            targets: targets.map((t) => ({ agent: t.agent, target_dir: t.target_dir })),
            conflicting_skills: conflictingSkills,
            conflicts_by_skill: conflictsBySkill,
            skipped_conflicts_count: conflictSkippedPreview.length,
            skipped_conflicts: conflictSkippedPreview,
            conflict_diffs: conflictDiffs,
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
            const srcFile = join(item.srcDir, fname)
            const destFile = join(item.destDir, fname)
            assertPathWithinRoot(item.srcDir, srcFile, 'skill source file')
            assertPathWithinRoot(item.destDir, destFile, 'install target file')
            mkdirSync(dirname(destFile), { recursive: true })
            copyFileSync(srcFile, destFile)
          }
          for (const staleRel of item.staleFiles) {
            const staleAbs = join(item.destDir, staleRel)
            assertPathWithinRoot(item.destDir, staleAbs, 'stale target file')
            rmSync(staleAbs, { force: true })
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
              const skillLockTargets = lockTargets.filter((t) =>
                targetSelectedIds.get(t.target_dir)?.has(s.id),
              )
              if (skillLockTargets.length === 0) continue
              const entry: Record<string, unknown> = {
                version: s.version,
                digest: s.digest,
                agent_path: `${skillLockTargets[0].rel_dir}/${s.id}`,
              }
              if (skillLockTargets.length > 1) {
                entry.agent_paths = skillLockTargets.map((t) => `${t.rel_dir}/${s.id}`)
              }
              skillsLock[s.id] = entry
            }
            lockData.skills = skillsLock
            const nextLockContent = stringifyYaml(lockData) + '\n'
            const prevLockContent = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : null
            if (prevLockContent !== nextLockContent) {
              writeFileSync(lockPath, nextLockContent, 'utf8')
            }
          }
        }
      }

      const installNotices: string[] = []
      const isDryRunConflictPreview = ctx.dryRun && !skipConflicting && conflicts.length > 0
      if (skippedConflicts.length > 0) {
        const skippedNames = Array.from(new Set(skippedConflicts.map((s) => s.skill_id))).sort().join(', ')
        installNotices.push(
          ctx.dryRun
            ? skipConflicting
              ? `Would skip ${skippedConflicts.length} conflicting skill target(s) (${skippedNames}) via --skip-conflicting; nothing was written (dry-run).`
              : `Preview detected ${conflicts.length} local customization conflict(s) across ${skippedConflicts.length} skill target(s) (${skippedNames}); nothing was written (dry-run). Pass --skip-conflicting to preserve local edits or --force to overwrite.`
            : `Skipped ${skippedConflicts.length} conflicting skill target(s) (${skippedNames}) via --skip-conflicting; non-conflicting skills were synced.`,
        )
      }
      if (dependencies.length > 0) {
        installNotices.push(
          `${ctx.dryRun ? 'Would add' : 'Added'} ${dependencies.length} dependency skill(s) required by relative references: ${dependencies
            .map((d) => `${d.skill_id} (for ${d.required_by})`)
            .join(', ')}.`,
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

      const conflictingSkillIds = Array.from(new Set(conflicts.map((c) => c.skill_id))).sort()

      return okResult(
        SKILL_INSTALL_SPEC.id,
        {
          cli_version: capability.cli_version,
          cli_entry_path: capability.cli_entry_path,
          capability_digest: capability.capability_digest,
          builtin_command_count: capability.builtin_command_count,
          total_command_count: capability.total_command_count,
          skill_source: skillSource,
          agent: rawSelector,
          scope: isGlobal ? 'global' : 'project',
          dry_run: ctx.dryRun,
          preview_only: ctx.dryRun,
          has_conflicts: conflicts.length > 0,
          source_roots: sourceRoots,
          discovered_count: skills.length,
          ...(selectedOnly ? { only: selectedOnly } : {}),
          dependencies,
          target_dir: targets.length === 1 ? targets[0].target_dir : baseDir,
          targets: targets.map((t) => ({ agent: t.agent, target_dir: t.target_dir })),
          installed_count: installed.length,
          unchanged_count: unchanged.length,
          skipped_conflicts_count: skippedConflicts.length,
          pruned_legacy_count: prunedLegacy.length,
          installed,
          unchanged,
          skipped_conflicts: skippedConflicts,
          conflicting_skills: conflictingSkillIds,
          conflict_diffs: conflictDiffs,
          pruned_legacy: prunedLegacy,
          legacy_detected: legacyDetected,
          conflicts: skipConflicting || ctx.dryRun ? conflicts : [],
        },
        {
          verdict: isDryRunConflictPreview ? 'inconclusive' : 'passed',
          ...(installNotices.length > 0 ? { notices: installNotices } : {}),
        },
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
          role_group: x.skill.role_group,
          ...(x.skill.stage ? { stage: x.skill.stage } : {}),
          ...(x.skill.loop_id ? { loop_id: x.skill.loop_id } : {}),
          ...(x.skill.work_order_type ? { work_order_type: x.skill.work_order_type } : {}),
          ...(x.skill.default_autonomy ? { default_autonomy: x.skill.default_autonomy } : {}),
          kind: x.skill.kind,
          score: x.score,
          required_commands: x.skill.requires.commands,
          outputs: x.skill.outputs,
          ...assessSkillExecutability(x.skill, ctx.registry, ctx.pluginStatuses),
        }))

      return okResult(SKILL_RESOLVE_SPEC.id, {
        query: { category: category ?? null, symptom: symptom ?? null, layer: layer ?? null },
        count: matched.length,
        matched,
        note: 'A match only selects the workflow. Installing a skill grants no permissions; step permissions are checked by the CLI at run time.',
      })
    },
    { service: 'skill', owner: 'builtin' },
  )
}
