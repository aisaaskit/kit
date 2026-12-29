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
  GLOBAL_AGENT_SKILL_DIRS,
  resolveSkillHomeDir,
  SKILL_ID_RE,
  SUPPORTED_SKILL_AGENTS,
  type SkillManifest,
} from './types.js'
import {
  assertPathWithinRoot,
  bumpSemver,
  collectSkillReferenceFiles,
  computeCloudSkillDigest,
  computeCloudSkillDigestFromDir,
  computeSkillDigest,
  readSkillReferencesMap,
  resolveSkillControlConnection,
  sanitizeRelativeRefPath,
  SEMVER_RE,
  slugifyKnowhowTopic,
  updateManifestVersionYaml,
  writeSkillFilesToDir,
} from './files.js'
import {
  assertCanonicalSkillManifest,
  assertExplicitSkillSource,
  loadAvailableSkills,
  parseFrontmatter,
  validateSkillDirectoryForAudit,
} from './parser.js'
import {
  SKILL_HISTORY_SPEC,
  SKILL_KNOWHOW_ADD_SPEC,
  SKILL_PUBLISH_SPEC,
  SKILL_ROLLBACK_SPEC,
  SKILL_SYNC_SPEC,
} from './specs.js'

export function registerSkillRemoteCommands(registry: CommandRegistry): void {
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

      const sourceAbs = assertExplicitSkillSource(ctx, sourceArg)
      const skillMap = new Map<string, SkillManifest>()
      const sourceRoots: string[] = sourceAbs ? [sourceAbs] : [resolveSkillsDir()]
      if (!sourceAbs) {
        for (const candidate of [
          resolve(projectDir, 'skills'),
          resolve(projectDir, '.aisaas', 'skills'),
        ]) {
          if (existsSync(candidate) && !sourceRoots.includes(candidate)) {
            sourceRoots.push(candidate)
          }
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
        const manifestFile = join(skill.dir, 'manifest.yaml')
        const skillMdFile = join(skill.dir, 'SKILL.md')
        assertPathWithinRoot(skill.dir, manifestFile, 'manifest.yaml')
        assertPathWithinRoot(skill.dir, skillMdFile, 'SKILL.md')
        const rawManifestYaml = readFileSync(manifestFile, 'utf8')
        const skillMd = readFileSync(skillMdFile, 'utf8')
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
      assertValidSkillId(skillId, 'skill_id')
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
      const skillsBaseDir = resolve(projectDir, 'skills')
      const repoSkillDir = resolve(skillsBaseDir, skillId)
      assertPathWithinRoot(skillsBaseDir, repoSkillDir, 'local skill directory')
      const localSkillDir = existsSync(join(repoSkillDir, 'manifest.yaml')) ? repoSkillDir : null
      const refPath = `references/${slug}.md`
      const localTargetFile = localSkillDir ? join(localSkillDir, refPath) : null
      if (localSkillDir && localTargetFile) {
        assertPathWithinRoot(localSkillDir, localTargetFile, 'know-how reference file')
      }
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
      const force = getBooleanFlag(ctx.flags, 'force')
      const skipConflicting = getBooleanFlag(ctx.flags, 'skip-conflicting')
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

      type RemoteSkillSummary = {
        skill_id: string
        current_version: string
        digest: string
        reference_files?: string[]
      }
      type RemoteSkillDetail = {
        skill: {
          skill_id: string
          current_version: string
          digest: string
          manifest_yaml: string
          skill_md: string
          reference_files?: string[]
        }
        references?: Record<string, string>
      }

      const listRes = await consoleFetchJson<{
        skills?: RemoteSkillSummary[]
      }>(conn, controlApiPath('/skills'), { method: 'GET' })

      const listed = Array.isArray(listRes.skills) ? listRes.skills : []
      const listedById = new Map<string, RemoteSkillSummary>(
        listed.map((s) => [s.skill_id, s]),
      )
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

      const detailCache = new Map<string, RemoteSkillDetail>()
      const fetchRemoteDetail = async (skillId: string): Promise<RemoteSkillDetail> => {
        const cached = detailCache.get(skillId)
        if (cached) return cached
        const fetched = await consoleFetchJson<RemoteSkillDetail>(
          conn,
          controlApiPath(`/skills/${encodeURIComponent(skillId)}`),
          { method: 'GET' },
        )
        detailCache.set(skillId, fetched)
        return fetched
      }

      const readLocalManifestVersion = (skillDir: string): string | null => {
        const manifestPath = join(skillDir, 'manifest.yaml')
        if (!existsSync(manifestPath)) return null
        try {
          const parsed = parseYaml(readFileSync(manifestPath, 'utf8'))
          const ver = parsed.version !== undefined ? String(parsed.version).trim() : ''
          return ver || null
        } catch {
          return null
        }
      }

      const extractCloudSiblingSkillIds = (
        ownSkillId: string,
        payload: {
          manifest_yaml: string
          skill_md: string
          references: Record<string, string>
        },
      ): string[] => {
        const found = new Set<string>()
        try {
          const parsedManifest = parseYaml(payload.manifest_yaml)
          const reqObj = (parsedManifest.requires as Record<string, unknown> | undefined) ?? {}
          if (Array.isArray(reqObj.skills)) {
            for (const item of reqObj.skills) {
              const sid = String(item ?? '').trim()
              if (sid && sid !== ownSkillId && SKILL_ID_RE.test(sid)) {
                found.add(sid)
              }
            }
          }
        } catch {
          // ignore malformed manifest_yaml during dependency scan
        }
        const docs = [payload.skill_md, ...Object.values(payload.references ?? {})]
        const siblingLinkRe = /(?:\.\.\/)+(aisaaskit-[a-z0-9._-]+)\//g
        for (const doc of docs) {
          for (const m of doc.matchAll(siblingLinkRe)) {
            const sid = m[1]?.trim()
            if (sid && sid !== ownSkillId && SKILL_ID_RE.test(sid)) {
              found.add(sid)
            }
          }
        }
        return Array.from(found).sort((a, b) => a.localeCompare(b))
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
      const conflicts: Array<{
        target: string
        skill_id: string
        version: string
        local_version: string | null
        dest: string
        extra_local_files: string[]
        reason: string
      }> = []
      const skippedConflicts: Array<{
        target: string
        skill_id: string
        version: string
        local_version: string | null
        dest: string
        extra_local_files: string[]
        reason: string
      }> = []
      const writePlan: Array<{
        target: string
        skill_id: string
        version: string
        destDir: string
        digest: string
        refNames: string[]
        payload: {
          manifest_yaml: string
          skill_md: string
          references: Record<string, string>
        }
      }> = []
      const dependencies: Array<{ skill_id: string; required_by: string }> = []
      const depCheckQueue: Array<{
        skillId: string
        payload: {
          manifest_yaml: string
          skill_md: string
          references: Record<string, string>
        }
      }> = []
      const checkedForDeps = new Set<string>()

      for (const summary of selectedSummaries) {
        assertValidSkillId(summary.skill_id, 'remote skill_id')
        const targetsToInspect: Array<{ target: string; dir: string }> = []
        for (const t of targetDirs) {
          const destDir = join(t.dir, summary.skill_id)
          assertPathWithinRoot(t.dir, destDir, 'sync target directory')
          const localDigest = computeCloudSkillDigestFromDir(destDir)
          const localRefs = existsSync(destDir) ? collectSkillReferenceFiles(destDir) : []
          const summaryRefSet = Array.isArray(summary.reference_files)
            ? new Set(summary.reference_files)
            : null
          const hasNoExtraSummaryRefs =
            !summaryRefSet || localRefs.every((ref) => summaryRefSet.has(ref))
          if (localDigest && localDigest === summary.digest && hasNoExtraSummaryRefs) {
            unchanged.push({
              target: t.target,
              skill_id: summary.skill_id,
              version: summary.current_version,
              dest: destDir,
              digest: summary.digest,
            })
          } else {
            targetsToInspect.push(t)
          }
        }

        if (targetsToInspect.length === 0) {
          if (skillFilter && !checkedForDeps.has(summary.skill_id) && targetDirs[0]) {
            const existingDir = join(targetDirs[0].dir, summary.skill_id)
            if (
              existsSync(join(existingDir, 'manifest.yaml')) &&
              existsSync(join(existingDir, 'SKILL.md'))
            ) {
              checkedForDeps.add(summary.skill_id)
              depCheckQueue.push({
                skillId: summary.skill_id,
                payload: {
                  manifest_yaml: readFileSync(join(existingDir, 'manifest.yaml'), 'utf8'),
                  skill_md: readFileSync(join(existingDir, 'SKILL.md'), 'utf8'),
                  references: readSkillReferencesMap(existingDir),
                },
              })
            }
          }
          continue
        }

        const detail = await fetchRemoteDetail(summary.skill_id)
        const refs = detail.references ?? {}
        const safeRefNames = Object.keys(refs)
          .map((k) => sanitizeRelativeRefPath(k))
          .filter((k): k is string => Boolean(k && k.startsWith('references/')))
          .sort()
        const expectedRefSet = new Set<string>(safeRefNames)
        const remoteVersion = String(
          detail.skill.current_version ?? summary.current_version,
        ).trim()
        const remoteContentDigest = computeCloudSkillDigest(
          detail.skill.manifest_yaml,
          detail.skill.skill_md,
          refs,
        )

        if (skillFilter && !checkedForDeps.has(summary.skill_id)) {
          checkedForDeps.add(summary.skill_id)
          depCheckQueue.push({
            skillId: summary.skill_id,
            payload: {
              manifest_yaml: detail.skill.manifest_yaml,
              skill_md: detail.skill.skill_md,
              references: refs,
            },
          })
        }

        for (const t of targetsToInspect) {
          const destDir = join(t.dir, summary.skill_id)
          const destExists = existsSync(destDir)
          const localDigest = destExists ? computeCloudSkillDigestFromDir(destDir) : null
          const localVersion = destExists ? readLocalManifestVersion(destDir) : null
          const localRefs = destExists ? collectSkillReferenceFiles(destDir) : []
          const extraLocalRefs = localRefs.filter((r) => !expectedRefSet.has(r))

          if (
            localDigest !== null &&
            extraLocalRefs.length === 0 &&
            (localDigest === summary.digest ||
              localDigest === detail.skill.digest ||
              localDigest === remoteContentDigest)
          ) {
            unchanged.push({
              target: t.target,
              skill_id: summary.skill_id,
              version: remoteVersion,
              dest: destDir,
              digest: detail.skill.digest,
            })
            continue
          }

          if (!force && destExists) {
            const hasExtraLocalRefs = extraLocalRefs.length > 0
            const hasSameVersionDigestDrift =
              localVersion !== null &&
              localVersion === remoteVersion &&
              localDigest !== null &&
              localDigest !== summary.digest &&
              localDigest !== detail.skill.digest &&
              localDigest !== remoteContentDigest

            if (hasExtraLocalRefs || hasSameVersionDigestDrift) {
              const reason = hasExtraLocalRefs
                ? `Local skill "${summary.skill_id}" contains extra local reference file(s) not in cloud registry (${extraLocalRefs.join(', ')}); refusing to delete without --force.`
                : `Local skill "${summary.skill_id}" has unpublished local edits at version ${localVersion} (local digest != cloud digest); refusing to overwrite without --force.`
              const entry = {
                target: t.target,
                skill_id: summary.skill_id,
                version: remoteVersion,
                local_version: localVersion,
                dest: destDir,
                extra_local_files: extraLocalRefs,
                reason,
              }
              conflicts.push(entry)
              if (skipConflicting || ctx.dryRun) {
                skippedConflicts.push(entry)
              }
              continue
            }
          }

          writePlan.push({
            target: t.target,
            skill_id: summary.skill_id,
            version: remoteVersion,
            destDir,
            digest: detail.skill.digest,
            refNames: safeRefNames,
            payload: {
              manifest_yaml: detail.skill.manifest_yaml,
              skill_md: detail.skill.skill_md,
              references: refs,
            },
          })
        }
      }

      // Single-skill sync: transitively pull missing sibling skills referenced via requires.skills or ../aisaaskit-*/
      if (skillFilter) {
        while (depCheckQueue.length > 0) {
          const current = depCheckQueue.shift()!
          const siblingIds = extractCloudSiblingSkillIds(current.skillId, current.payload)
          for (const depId of siblingIds) {
            if (!listedById.has(depId)) continue
            assertValidSkillId(depId, 'remote dependency skill_id')
            const missingTargets = targetDirs.filter((t) => {
              const depDest = join(t.dir, depId)
              assertPathWithinRoot(t.dir, depDest, 'sync dependency target directory')
              if (writePlan.some((w) => w.destDir === depDest)) return false
              return !(
                existsSync(join(depDest, 'SKILL.md')) &&
                existsSync(join(depDest, 'manifest.yaml'))
              )
            })

            if (missingTargets.length > 0) {
              const depDetail = await fetchRemoteDetail(depId)
              const depRefs = depDetail.references ?? {}
              const depRefNames = Object.keys(depRefs)
                .map((k) => sanitizeRelativeRefPath(k))
                .filter((k): k is string => Boolean(k && k.startsWith('references/')))
                .sort()
              if (!dependencies.some((d) => d.skill_id === depId)) {
                dependencies.push({ skill_id: depId, required_by: current.skillId })
              }
              for (const mt of missingTargets) {
                writePlan.push({
                  target: mt.target,
                  skill_id: depDetail.skill.skill_id,
                  version: depDetail.skill.current_version,
                  destDir: join(mt.dir, depId),
                  digest: depDetail.skill.digest,
                  refNames: depRefNames,
                  payload: {
                    manifest_yaml: depDetail.skill.manifest_yaml,
                    skill_md: depDetail.skill.skill_md,
                    references: depRefs,
                  },
                })
              }
              if (!checkedForDeps.has(depId)) {
                checkedForDeps.add(depId)
                depCheckQueue.push({
                  skillId: depId,
                  payload: {
                    manifest_yaml: depDetail.skill.manifest_yaml,
                    skill_md: depDetail.skill.skill_md,
                    references: depRefs,
                  },
                })
              }
            } else if (!checkedForDeps.has(depId) && targetDirs[0]) {
              checkedForDeps.add(depId)
              const existingDepDir = join(targetDirs[0].dir, depId)
              if (
                existsSync(join(existingDepDir, 'manifest.yaml')) &&
                existsSync(join(existingDepDir, 'SKILL.md'))
              ) {
                depCheckQueue.push({
                  skillId: depId,
                  payload: {
                    manifest_yaml: readFileSync(join(existingDepDir, 'manifest.yaml'), 'utf8'),
                    skill_md: readFileSync(join(existingDepDir, 'SKILL.md'), 'utf8'),
                    references: readSkillReferencesMap(existingDepDir),
                  },
                })
              }
            }
          }
        }
      }

      if (conflicts.length > 0 && !skipConflicting && !ctx.dryRun) {
        const conflictingSkills = Array.from(new Set(conflicts.map((c) => c.skill_id))).sort()
        throw new CliExecutionError({
          code: 'SKILL_SETUP_CONFLICT',
          category: 'contract',
          reason: `Detected ${conflicts.length} local skill customization conflict(s) across ${conflictingSkills.length} skill(s) during skill sync. No files were overwritten.`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          hint: 'Re-run with --skip-conflicting to preserve local edits and sync remaining skills, --dry-run to preview conflicts, or --force to overwrite local edits.',
          verdict: 'failed',
          data: {
            env: conn.env,
            scope: isGlobal ? 'global' : 'local',
            targets: targetDirs,
            conflicting_skills: conflictingSkills,
            skipped_conflicts_count: conflicts.length,
            skipped_conflicts: conflicts,
            conflicts,
          },
        })
      }

      for (const item of writePlan) {
        if (!ctx.dryRun) {
          writeSkillFilesToDir(item.destDir, item.payload)
        }
        synced.push({
          target: item.target,
          skill_id: item.skill_id,
          version: item.version,
          dest: item.destDir,
          digest: item.digest,
          reference_files: item.refNames,
        })
      }

      const isDryRunConflictPreview = ctx.dryRun && !skipConflicting && conflicts.length > 0

      return okResult(
        SKILL_SYNC_SPEC.id,
        {
          dry_run: ctx.dryRun,
          env: conn.env,
          scope: isGlobal ? 'global' : 'local',
          targets: targetDirs,
          ...(dependencies.length > 0 ? { dependencies } : {}),
          synced_count: synced.length,
          unchanged_count: unchanged.length,
          skipped_conflicts_count: skippedConflicts.length,
          synced,
          unchanged,
          ...(skippedConflicts.length > 0 ? { skipped_conflicts: skippedConflicts } : {}),
          ...(conflicts.length > 0 && (skipConflicting || ctx.dryRun)
            ? { has_conflicts: true, conflicts }
            : {}),
        },
        { verdict: isDryRunConflictPreview ? 'inconclusive' : 'passed' },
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
      assertValidSkillId(skillId, 'skill_id')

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
      assertValidSkillId(skillId, 'skill_id')
      if (!version) {
        throw new CliExecutionError({
          code: 'MISSING_VERSION',
          category: 'args',
          reason: 'Required --version <semver> was not provided.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!SEMVER_RE.test(version)) {
        throw new CliExecutionError({
          code: 'INVALID_VERSION',
          category: 'args',
          reason: `Invalid --version "${version}". Expected a semantic version (e.g. 3.0.0).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Inspect available versions first with \`aisaaskit skill history ${skillId} --env ${targetEnv} --json\`.`,
          data: {
            skill_id: skillId,
            target_version: version,
            version_format_valid: false,
            remote_version_verified: false,
          },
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
            version_format_valid: true,
            remote_version_verified: false,
            sync_global: syncGlobal,
          },
          {
            verdict: 'inconclusive',
            notices: [
              `Semver format "${version}" is valid, but remote existence in ${targetEnv} was not verified in --dry-run. Run \`aisaaskit skill history ${skillId} --version ${version} --env ${targetEnv} --json\` to verify.`,
            ],
          },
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
          const agentRoot = resolve(homeDir, relDir)
          const destDir = resolve(agentRoot, skillId)
          assertPathWithinRoot(agentRoot, destDir, 'rollback sync target directory')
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
          version_format_valid: true,
          remote_version_verified: true,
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
