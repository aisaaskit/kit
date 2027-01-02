import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { describe, expect, it } from 'vitest'
import { createCliRuntime, runCli } from '../index.js'
import { loadPluginsIntoRegistry } from '../core/plugins.js'
import { auditPlatformSkillsHygiene, MAX_SKILL_DESCRIPTION_LEN } from '../services/ops/meta.js'
import {
  assessSkillExecutability,
  assertCanonicalSkillManifest,
  extractCliInvocationsFromMarkdown,
  findSkillCliParameterViolations,
  loadAvailableSkills,
  parseSkillFrontmatter,
  VALID_SKILL_LAYERS,
} from '../services/essentials/skill.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const SKILLS_DIR = resolve(REPO_ROOT, 'skills')
const PLUGIN_DIRS = [resolve(REPO_ROOT, 'plugins', 'patrol')]
const PATROL_PLUGIN_MANIFEST_DIR = resolve(REPO_ROOT, 'plugins', 'patrol')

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

const FORBIDDEN_SKILL_LEAK_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'hardcoded host repos path', pattern: new RegExp(`\\/${'root'}\\/${'repos'}\\b`, 'i') },
  { label: 'hardcoded host gemini path', pattern: new RegExp(`\\/${'root'}\\/\\.${'gemini'}\\b`, 'i') },
  { label: 'private patrol script/repo', pattern: new RegExp(`\\b${'site-growth'}-${'patrol'}\\b`, 'i') },
  { label: 'private patrol Python scripts', pattern: /\b(?:fetch-competitor|budget-guard|walkthrough-smoke|collect-context|commit-snapshot)\.py\b/i },
  {
    label: 'deprecated legacy tenant domain/email/worker',
    pattern: new RegExp(`\\b${'con'}${'vee'}(?:\\.cn\\b|-cn\\.workers\\.dev\\b|-cn--)`, 'i'),
  },
  {
    label: 'deprecated legacy console URL',
    pattern: new RegExp(`\\baisaas\\.${'con'}${'vee'}\\.cn\\b`, 'i'),
  },
  {
    label: 'private legacy site names/domains',
    pattern: new RegExp(
      `\\b(?:anglecue|dtcshield|chaoschemy|listvaro|winterarccontract|challengecontract|nametracingsheets|launch-lens|${'marble'}-${'alchemy'})\\b`,
      'i',
    ),
  },
  { label: 'ghost binary aisaaskit-gmail', pattern: /\baisaaskit-gmail\b/i },
  {
    label: 'non-existent ghost skill names',
    pattern:
      /\b(?:aisaaskit-app-repair|billing-entitlement-repair|oauth-diagnose|webhook-idempotency|mobile-layout-review|job-reliability|game-walkthrough)\b/,
  },
  {
    label: 'retired skill name',
    pattern:
      /\b(?:aisaas-growth-ops|aisaaskit-app-walkthrough|seo-geo-component-guard|wf-saas-qa-repair|wf-sdk-cli-qa-repair|wf-saas-growth-conversion|wf-meta-skill-workflow-evolve|aisaaskit-topic-research|aisaaskit-competitor-research|aisaaskit-loop-evolve)\b/,
  },
  {
    label: 'deprecated fake .ssr-shell shadow HTML pattern',
    pattern: /\.ssr-shell\b/,
  },
  {
    label: 'external platform or internal host reference',
    pattern: new RegExp(
      `\\b(?:${'goal'}${'fy'}(?:oa|ops|app|max|hub|ai)?|${'hull'}${'work'}|${'ux'}_${'bench'}|dev0[1-9]|dev1[0-9]|${'dw'}${'s'}-(?:style|inspired))\\b`,
      'i',
    ),
  },
  {
    label: 'external platform absorption phrasing',
    pattern: /\b(?:absorbed|ported|borrowed|migrated)\s+from\s+(?:dev\d+|legacy\s+)/i,
  },
]

function collectAllSkillFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectAllSkillFiles(abs))
    } else if (entry.isFile() && /\.(md|ya?ml|json)$/i.test(entry.name)) {
      results.push(abs)
    }
  }
  return results
}

describe('Bundled 14 canonical aisaaskit-* skills/** hygiene, 3-layer taxonomy & CLI contract parity', () => {
  const runtime = createCliRuntime({
    cwd: REPO_ROOT,
    pluginDirs: PLUGIN_DIRS,
  })
  const skills = loadAvailableSkills(SKILLS_DIR)
  const skillIdSet = new Set(skills.map((s) => s.id))

  it('discovers all 14 canonical aisaaskit-* skills across L0/L1/L2 and 4 role groups with minimal frontmatter, lean size, valid references, and zero leaks', () => {
    expect(existsSync(SKILLS_DIR)).toBe(true)
    expect(skills.length).toBe(14)

    for (const s of skills) {
      expect(s.id.startsWith('aisaaskit-'), `Skill "${s.id}" must start with aisaaskit-`).toBe(true)
      expect(VALID_SKILL_LAYERS.includes(s.layer), `Skill "${s.id}" has invalid layer "${s.layer}"`).toBe(true)
    }

    const byLayer = {
      L0: skills.filter((s) => s.layer === 'L0').map((s) => s.id).sort(),
      L1: skills.filter((s) => s.layer === 'L1').map((s) => s.id).sort(),
      L2: skills.filter((s) => s.layer === 'L2').map((s) => s.id).sort(),
    }
    expect(byLayer).toEqual({
      L0: ['aisaaskit-platform-evolve', 'aisaaskit-project-lifecycle'],
      L1: [
        'aisaaskit-dev',
        'aisaaskit-intake-triage',
        'aisaaskit-loop-growth',
        'aisaaskit-loop-qa',
        'aisaaskit-loop-sdk',
        'aisaaskit-project-walkthrough',
        'aisaaskit-site-discovery',
      ],
      L2: [
        'aisaaskit-game-release',
        'aisaaskit-ml-loop',
        'aisaaskit-research',
        'aisaaskit-seo-geo',
        'aisaaskit-ui-craft',
      ],
    })

    const byRole = {
      entry: skills.filter((s) => s.role_group === 'entry').map((s) => s.id).sort(),
      project_pipeline: skills
        .filter((s) => s.role_group === 'project_pipeline')
        .map((s) => s.id)
        .sort(),
      platform_ops: skills.filter((s) => s.role_group === 'platform_ops').map((s) => s.id).sort(),
      specialist: skills.filter((s) => s.role_group === 'specialist').map((s) => s.id).sort(),
    }
    expect(byRole).toEqual({
      entry: ['aisaaskit-platform-evolve', 'aisaaskit-project-lifecycle'],
      project_pipeline: [
        'aisaaskit-dev',
        'aisaaskit-loop-growth',
        'aisaaskit-project-walkthrough',
        'aisaaskit-site-discovery',
      ],
      platform_ops: [
        'aisaaskit-intake-triage',
        'aisaaskit-loop-qa',
        'aisaaskit-loop-sdk',
      ],
      specialist: [
        'aisaaskit-game-release',
        'aisaaskit-ml-loop',
        'aisaaskit-research',
        'aisaaskit-seo-geo',
        'aisaaskit-ui-craft',
      ],
    })

    let totalSkillMdBytes = 0
    const brokenLinks: string[] = []
    for (const s of skills) {
      const skillMdAbs = join(s.dir, 'SKILL.md')
      const content = readFileSync(skillMdAbs, 'utf8')
      const bytes = Buffer.byteLength(content, 'utf8')
      totalSkillMdBytes += bytes
      expect(bytes, `${s.id}/SKILL.md exceeds 6500B cap (${bytes}B)`).toBeLessThanOrEqual(6500)

      const fm = parseSkillFrontmatter(content)
      expect(fm.hasFrontmatter, `${s.id}/SKILL.md missing frontmatter`).toBe(true)
      expect(fm.keys, `${s.id}/SKILL.md frontmatter must have only name & description`).toEqual([
        'description',
        'name',
      ])
      expect(fm.name).toBe(s.id)
      expect(fm.description).toBeTruthy()
      expect(
        fm.description!.length,
        `${s.id}/SKILL.md description (${fm.description!.length} chars) exceeds ${MAX_SKILL_DESCRIPTION_LEN}`,
      ).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION_LEN)
      assertCanonicalSkillManifest(s)

      const linkedSiblings = new Set<string>()
      for (const relDoc of ['SKILL.md', ...s.reference_files]) {
        const absDoc = join(s.dir, relDoc)
        const docContent = readFileSync(absDoc, 'utf8')
        for (const m of docContent.matchAll(/\]\(([^)\s]+\.md)\)/g)) {
          const target = m[1]
          if (!target || /^https?:\/\//i.test(target)) continue
          const resolved = resolve(absDoc, '..', target)
          if (!existsSync(resolved)) {
            brokenLinks.push(`${s.id}/${relDoc} -> ${target}`)
            continue
          }
          const relToSkills = relative(SKILLS_DIR, resolved).split('\\').join('/')
          const siblingId = relToSkills.split('/')[0]
          if (siblingId && siblingId !== s.id && skillIdSet.has(siblingId)) {
            linkedSiblings.add(siblingId)
          }
        }
      }
      for (const sib of linkedSiblings) {
        expect(
          s.requires.skills,
          `${s.id}/manifest.yaml requires.skills must declare cross-linked sibling "${sib}"`,
        ).toContain(sib)
      }
    }
    expect(totalSkillMdBytes).toBeLessThanOrEqual(72000)
    expect(brokenLinks).toEqual([])

    const files = collectAllSkillFiles(SKILLS_DIR)
    expect(files.length).toBeGreaterThanOrEqual(45)

    const leaks: string[] = []
    for (const absFile of files) {
      expect(statSync(absFile).isFile()).toBe(true)
      const rel = relative(REPO_ROOT, absFile)
      const text = readFileSync(absFile, 'utf8')
      for (const { label, pattern } of FORBIDDEN_SKILL_LEAK_PATTERNS) {
        const match = pattern.exec(text)
        if (match) {
          leaks.push(`${rel}: matched ${label} ("${match[0]}")`)
        }
      }
    }
    expect(leaks).toEqual([])
  })

  it('ensures every skill name referenced in aisaaskit-loop-qa/SKILL.md resolves to a real bundled skill', () => {
    const loopQaMd = readFileSync(join(SKILLS_DIR, 'aisaaskit-loop-qa', 'SKILL.md'), 'utf8')
    const compositionBlock =
      loopQaMd.split('### L1 / L2 Skill Composition')[1]?.split('### Ordered Steps')[0] ?? ''
    expect(compositionBlock.length).toBeGreaterThan(20)

    const referencedSkillIds = Array.from(
      compositionBlock.matchAll(/`(aisaaskit-[a-z0-9-]+)`/g),
      (m) => m[1],
    )
    expect(referencedSkillIds.length).toBeGreaterThanOrEqual(5)
    for (const refId of referencedSkillIds) {
      expect(skillIdSet.has(refId), `Unknown skill "${refId}" in aisaaskit-loop-qa/SKILL.md`).toBe(
        true,
      )
    }
  })

  it('verifies every manifest.yaml requires.commands ID and every aisaaskit CLI subcommand + flag in SKILL.md and references/*.md resolves to a registered command', () => {
    const loadedPlugins = runtime.pluginStatuses.filter((p) => p.status === 'loaded')
    expect(loadedPlugins.map((p) => p.service).sort()).toEqual(['ops.patrol'])

    const violations: string[] = []
    let verifiedInvocations = 0

    for (const skill of skills) {
      violations.push(...findSkillCliParameterViolations(skill, runtime.registry))
      for (const cmdId of skill.requires.commands) {
        if (!runtime.registry.hasCommandId(cmdId)) {
          violations.push(`${skill.id}/manifest.yaml -> unknown command ID "${cmdId}"`)
        }
      }

      const docFiles = ['SKILL.md', ...skill.reference_files]
      for (const relDoc of docFiles) {
        const absDoc = join(skill.dir, relDoc)
        const markdown = readFileSync(absDoc, 'utf8')
        const invocations = extractCliInvocationsFromMarkdown(markdown)

        for (const inv of invocations) {
          verifiedInvocations++
          if (inv.tokens[0] === 'schema') {
            continue
          }
          const matched = runtime.registry.matchCommand(inv.tokens)
          if (!matched.command) {
            violations.push(
              `${skill.id}/${relDoc} -> unresolved CLI subcommand "${inv.raw}" (tokens: ${inv.tokens.join(' ')})`,
            )
            continue
          }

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

          for (const variant of inv.variants ?? []) {
            if (variant.isHelp) continue
            for (const flag of variant.longFlags) {
              if (!declaredFlags.has(flag) && !SKILL_DOC_GLOBAL_FLAGS.has(flag)) {
                violations.push(
                  `${skill.id}/${relDoc} -> unknown flag "--${flag}" on ${spec.id} in "${variant.raw}"`,
                )
              }
            }
            if (variant.longFlags.includes('dry-run') && !spec.supports.dryRun) {
              violations.push(
                `${skill.id}/${relDoc} -> unsupported --dry-run on ${spec.id} in "${variant.raw}"`,
              )
            }
          }
        }
      }
    }

    expect(verifiedInvocations).toBeGreaterThanOrEqual(150)
    expect(violations).toEqual([])
  })

  it('passes `aisaaskit doctor --scope skills --json` with bundled patrol plugin loaded', async () => {
    const res = await runCli(
      [
        'doctor',
        '--scope',
        'skills',
        '--plugins-dir',
        PLUGIN_DIRS[0],
        '--json',
      ],
      { cwd: REPO_ROOT },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data: {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean; detail: string }>
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.healthy).toBe(true)
    const failedChecks = parsed.data.checks.filter((c) => !c.ok)
    expect(failedChecks).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// B07 — Skill match ≠ executable. `skill resolve` must report available /
// missing / blocked_by, and every permission-name difference between a skill
// manifest and the commands it requires must be explained per step instead of
// being erased by a blanket permission grant.
// ---------------------------------------------------------------------------

interface BaselineSkill {
  id: string
  requires: number
  missing_in_default: string[]
  permission_name_differences: Record<string, string[]>
  baseline_permissions: string[]
}
interface Baseline {
  total_refs: number
  skills: BaselineSkill[]
  command_id_migrations: Record<string, string>
}

const BASELINE = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures', 'skills-permission-baseline-v0340.json'), 'utf8'),
) as Baseline

// High-impact scopes that must only ever be granted per step, never as a skill base permission.
const STEP_ONLY_PERMISSIONS = new Set([
  'deploy.push',
  'db.migrate',
  'env.provision',
  'env.secret.write',
  'mail.send',
  'costs.write',
  'locks.acquire',
  'locks.release',
  'network.write',
  'agent.eval.run',
  'agent.eval.harvest',
])

type Verdict = 'missing' | 'mapped' | 'step' | 'optional'

function explainPermission(
  skill: ReturnType<typeof loadAvailableSkills>[number],
  commandId: string,
  permission: string,
): Verdict | null {
  const req = skill.requires as typeof skill.requires & {
    optional?: string[]
    permission_map?: Record<string, string>
    step_permissions?: Record<string, string[]>
  }
  if (req.optional?.includes(commandId)) return 'optional'
  if (req.step_permissions?.[commandId]?.includes(permission)) return 'step'
  const mappedTo = req.permission_map?.[permission]
  if (mappedTo && req.permissions.includes(mappedTo)) return 'mapped'
  if (req.permissions.includes(permission)) return 'missing'
  return null
}

function registryWithBundledPlugins() {
  const { registry } = createCliRuntime({ cwd: REPO_ROOT })
  loadPluginsIntoRegistry(registry, REPO_ROOT, PLUGIN_DIRS)
  return registry
}

const SYNTHETIC_PATROL_REQUIRED_CMDS = ['ops.patrol.status', 'ops.patrol.loops'] as const

function getRequiredPatrolCommands(): string[] {
  return [...SYNTHETIC_PATROL_REQUIRED_CMDS]
}

function createSkillsDirWithPatrolRequirement(targetRoot: string): string {
  const destSkills = join(targetRoot, 'skills')
  cpSync(SKILLS_DIR, destSkills, { recursive: true })
  const manifestPath = join(destSkills, 'aisaaskit-platform-evolve', 'manifest.yaml')
  const raw = readFileSync(manifestPath, 'utf8').replace(
    '  commands:\n',
    `  commands:\n    - ops.patrol.status\n    - ops.patrol.loops\n`,
  )
  writeFileSync(manifestPath, raw, 'utf8')
  const mdPath = join(destSkills, 'aisaaskit-platform-evolve', 'SKILL.md')
  writeFileSync(
    mdPath,
    `${readFileSync(mdPath, 'utf8').trimEnd()}\n- Patrol status: \`aisaaskit ops patrol status --json\`\n`,
    'utf8',
  )
  return destSkills
}

async function withPatrolSkillsEnv<T>(fn: () => Promise<T>): Promise<T> {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aisaas-b07-patrol-skills-'))
  const prevSkillsDir = process.env.AISAAS_SKILLS_DIR
  process.env.AISAAS_SKILLS_DIR = createSkillsDirWithPatrolRequirement(tmpRoot)
  try {
    return await fn()
  } finally {
    if (prevSkillsDir === undefined) delete process.env.AISAAS_SKILLS_DIR
    else process.env.AISAAS_SKILLS_DIR = prevSkillsDir
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

describe('B07 skill executability & per-step permission contract', () => {
  it('resolves game_release (aisaaskit-game-release) and model_retrain (aisaaskit-ml-loop) as natively executable out of the box with zero plugins', async () => {
    const gameRes = await runCli(['skill', 'resolve', '--symptom', 'game_release', '--json'], {
      cwd: REPO_ROOT,
    })
    expect(gameRes.exitCode).toBe(EXIT_CODES.OK)
    const gameHit = (
      JSON.parse(gameRes.stdout).data.matched as Array<{
        id: string
        executable: boolean
        available: string[]
        missing: unknown[]
        blocked_by: unknown[]
      }>
    ).find((m) => m.id === 'aisaaskit-game-release')!
    expect(gameHit).toBeDefined()
    expect(gameHit.executable).toBe(true)
    expect(gameHit.missing).toEqual([])
    expect(gameHit.blocked_by).toEqual([])
    expect(gameHit.available).toEqual(
      expect.arrayContaining([
        'game.add',
        'game.build',
        'game.pack',
        'game.walkthrough',
        'game.playtest',
        'game.ads.audit',
        'game.policy.sync',
        'game.policy.check',
        'game.publish',
        'growth.breakdown',
      ]),
    )

    const mlRes = await runCli(['skill', 'resolve', '--symptom', 'model_retrain', '--json'], {
      cwd: REPO_ROOT,
    })
    expect(mlRes.exitCode).toBe(EXIT_CODES.OK)
    const mlHit = (
      JSON.parse(mlRes.stdout).data.matched as Array<{
        id: string
        executable: boolean
        available: string[]
        missing: unknown[]
        blocked_by: unknown[]
      }>
    ).find((m) => m.id === 'aisaaskit-ml-loop')!
    expect(mlHit).toBeDefined()
    expect(mlHit.executable).toBe(true)
    expect(mlHit.missing).toEqual([])
    expect(mlHit.blocked_by).toEqual([])
    expect(mlHit.available).toEqual(
      expect.arrayContaining([
        'ml.provider.status',
        'ml.dataset.export',
        'ml.dataset.synth',
        'ml.dataset.curate',
        'ml.dataset.audit',
        'ml.model.sync-spec',
        'ml.model.train',
        'ml.model.status',
        'ml.model.eval',
        'ml.model.quantize',
        'ml.model.deploy',
        'ml.model.route',
      ]),
    )
  })

  it('resolve --layer L0 with a patrol-dependent skill reports the missing patrol plugin, commands, install steps, and registered local alternatives', async () => {
    const requiredPatrolCmds = getRequiredPatrolCommands()
    expect(requiredPatrolCmds.length).toBeGreaterThan(0)

    const res = await withPatrolSkillsEnv(() =>
      runCli(['skill', 'resolve', '--layer', 'L0', '--json'], { cwd: REPO_ROOT }),
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      matched: Array<{
        id: string
        executable: boolean
        available: string[]
        missing: Array<{ command: string; optional: boolean; service?: string; plugin?: string }>
        blocked_by: Array<{
          type: string
          service: string
          package: string
          required_cli_api?: string
          commands: string[]
          install: string[]
        }>
        local_alternatives: Array<{ command_id: string; command: string; reason: string }>
      }>
    }
    const { registry: defaultRegistry } = createCliRuntime({ cwd: REPO_ROOT })
    const hit = data.matched.find((m) => m.id === 'aisaaskit-platform-evolve')!
    expect(hit).toBeDefined()
    expect(hit.executable).toBe(false)
    const nonOptionalMissing = hit.missing.filter((m) => !m.optional)
    expect(nonOptionalMissing.map((m) => m.command).sort()).toEqual(
      [...requiredPatrolCmds].sort(),
    )
    expect(
      nonOptionalMissing.every(
        (m) => m.plugin === '@aisaaskit/plugin-patrol' && m.service === 'ops.patrol',
      ),
    ).toBe(true)
    expect(hit.available).toContain('ops.meta.next')
    expect(hit.blocked_by).toHaveLength(1)
    expect(hit.blocked_by[0]).toMatchObject({
      type: 'plugin_missing',
      service: 'ops.patrol',
      package: '@aisaaskit/plugin-patrol',
    })
    expect(hit.blocked_by[0].required_cli_api).toBeTruthy()
    expect(hit.blocked_by[0].commands.sort()).toEqual([...requiredPatrolCmds].sort())
    expect(hit.blocked_by[0].install.join('\n')).toContain('aisaaskit plugin install patrol')
    expect(hit.blocked_by[0].install.join('\n')).toContain(
      'npm install --save-dev @aisaaskit/plugin-patrol',
    )
    expect(hit.blocked_by[0].install.join('\n')).toContain('AISAAS_PLUGINS_DIR')
    expect(hit.local_alternatives.length).toBeGreaterThan(0)
    for (const alt of hit.local_alternatives) {
      expect(
        defaultRegistry.hasCommandId(alt.command_id),
        `local alternative ${alt.command_id} must be registered`,
      ).toBe(true)
    }
  })

  it('normal project development (aisaaskit-dev) does not require login locally and accurately declares cloud step dependencies', async () => {
    const res = await runCli(['skill', 'resolve', '--layer', 'L1', '--json'], { cwd: REPO_ROOT })
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const dev = (
      JSON.parse(res.stdout).data.matched as Array<{
        id: string
        executable: boolean
        modes: {
          local_commands: string[]
          cloud_commands: Array<{ command: string; auth: string; remote_effect: string; step_permissions: string[] }>
          requires_login_for_local: boolean
        }
      }>
    ).find((m) => m.id === 'aisaaskit-dev')!
    expect(dev).toBeDefined()
    expect(dev.executable).toBe(true)
    expect(dev.modes.requires_login_for_local).toBe(false)
    expect(dev.modes.local_commands).toEqual(expect.arrayContaining(['project.init', 'project.inspect', 'project.deploy.plan']))
    expect(dev.modes.cloud_commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: 'project.deploy.push', step_permissions: ['deploy.push'] }),
        expect.objectContaining({ command: 'project.db.migrate', step_permissions: ['db.migrate'] }),
      ]),
    )
  })

  it('restores executability once a compatible patrol plugin is loaded, and keeps an incompatible plugin blocked', async () => {
    await withPatrolSkillsEnv(async () => {
      const ok = await runCli(
        ['skill', 'resolve', '--layer', 'L0', '--plugins-dir', PLUGIN_DIRS[0], '--json'],
        { cwd: REPO_ROOT },
      )
      const okHit = (
        JSON.parse(ok.stdout).data.matched as Array<{
          id: string
          executable: boolean
          missing: unknown[]
          blocked_by: unknown[]
        }>
      ).find((m) => m.id === 'aisaaskit-platform-evolve')!
      expect(okHit.executable).toBe(true)
      expect(okHit.missing).toEqual([])
      expect(okHit.blocked_by).toEqual([])

      const badDir = mkdtempSync(join(tmpdir(), 'aisaas-b07-bad-plugin-'))
      try {
        cpSync(join(PATROL_PLUGIN_MANIFEST_DIR, 'commands.json'), join(badDir, 'commands.json'))
        const manifest = JSON.parse(
          readFileSync(join(PATROL_PLUGIN_MANIFEST_DIR, 'plugin.json'), 'utf8'),
        ) as Record<string, unknown>
        writeFileSync(
          join(badDir, 'plugin.json'),
          JSON.stringify({ ...manifest, cli_api: '^99.0.0' }),
        )
        const bad = await runCli(
          ['skill', 'resolve', '--layer', 'L0', '--plugins-dir', badDir, '--json'],
          { cwd: REPO_ROOT },
        )
        const badHit = (
          JSON.parse(bad.stdout).data.matched as Array<{
            id: string
            executable: boolean
            blocked_by: Array<{ type: string; reason: string }>
          }>
        ).find((m) => m.id === 'aisaaskit-platform-evolve')!
        expect(badHit.executable).toBe(false)
        expect(badHit.blocked_by[0]?.type).toBe('plugin_incompatible')
        expect(badHit.blocked_by[0]?.reason).toContain('cli_api')
      } finally {
        rmSync(badDir, { recursive: true, force: true })
      }
    })
  })

  it('keeps site-discovery natively executable with built-in game.policy.check, and keeps a skill with only an optional plugin branch executable in the default install', async () => {
    const res = await runCli(['skill', 'resolve', '--category', 'discovery', '--json'], {
      cwd: REPO_ROOT,
    })
    const hit = (
      JSON.parse(res.stdout).data.matched as Array<{
        id: string
        executable: boolean
        available: string[]
        missing: Array<{ command: string; optional: boolean }>
      }>
    ).find((m) => m.id === 'aisaaskit-site-discovery')!
    expect(hit.executable).toBe(true)
    expect(hit.available).toContain('game.policy.check')
    expect(hit.missing).toEqual([])

    // Verify optional unloaded plugin branch (ops.patrol.status) never blocks executability
    const { registry: defaultRegistry } = createCliRuntime({ cwd: REPO_ROOT })
    const templateSkill = loadAvailableSkills(SKILLS_DIR)[0]!
    const optionalPatrolExec = assessSkillExecutability(
      {
        ...templateSkill,
        id: 'aisaaskit-optional-patrol-probe',
        requires: {
          commands: ['project.verify', 'ops.patrol.status'],
          permissions: ['workspace.read'],
          skills: [],
          optional: ['ops.patrol.status'],
          permission_map: {},
          step_permissions: {},
        },
      },
      defaultRegistry,
      [],
    )
    expect(optionalPatrolExec.executable).toBe(true)
    expect(optionalPatrolExec.blocked_by).toEqual([])
    expect(optionalPatrolExec.missing).toEqual([
      expect.objectContaining({
        command: 'ops.patrol.status',
        optional: true,
        service: 'ops.patrol',
        plugin: '@aisaaskit/plugin-patrol',
      }),
    ])
  })

  it('explains every permission difference across all skill→command references (>= v0.3.40 baseline of 233) with zero unexplained entries', () => {
    const registry = registryWithBundledPlugins()
    const skills = loadAvailableSkills(SKILLS_DIR)
    let refs = 0
    const unexplained: string[] = []
    const dead: string[] = []
    for (const s of skills) {
      const req = s.requires as typeof s.requires & {
        optional?: string[]
        step_permissions?: Record<string, string[]>
      }
      for (const id of [...(req.optional ?? []), ...Object.keys(req.step_permissions ?? {})]) {
        if (!s.requires.commands.includes(id)) dead.push(`${s.id}: ${id} not in requires.commands`)
      }
      for (const id of s.requires.commands) {
        refs++
        const cmd = registry.listAll().find((c) => c.spec.id === id)
        expect(cmd, `${s.id} → ${id}`).toBeDefined()
        for (const p of cmd!.spec.permissions ?? []) {
          if (!explainPermission(s, id, p)) unexplained.push(`${s.id} → ${id}: ${p}`)
        }
      }
    }
    expect(refs).toBeGreaterThanOrEqual(BASELINE.total_refs)
    expect(dead).toEqual([])
    expect(unexplained).toEqual([])
  })

  it('re-judges all 104 historical v0.3.40 permission-name differences as missing / mapped / step / optional (no unexplained)', () => {
    // v0.6.0 Option A command ID migrations layered on top of the frozen v0.3.40 baseline fixture
    // (console.*, ops.*, and skill.* returned to top-level domains in v0.6.0, matching v0.3.40 IDs)
    const v060CommandIdMigrations: Record<string, string> = {
      'ai.eval.compare': 'console.ai.eval.compare',
      'ai.eval.harvest': 'console.ai.eval.harvest',
      'ai.eval.run': 'console.ai.eval.run',
      'deploy.push': 'project.deploy.push',
      'deploy.verify': 'project.deploy.verify',
      'qa.walkthrough': 'project.qa.walkthrough',
      'wiki.compile': 'discover.wiki.compile',
      'wiki.graduate': 'discover.wiki.graduate',
      'wiki.index': 'discover.wiki.index',
      'wiki.lint': 'discover.wiki.lint',
      'wiki.query': 'discover.wiki.query',
      'wiki.read': 'discover.wiki.read',
      'wiki.sync': 'discover.wiki.sync',
      'wiki.topic.list': 'discover.wiki.topic.list',
      'wiki.topic.promote': 'discover.wiki.topic.promote',
      'wiki.write': 'discover.wiki.write',
    }
    // Skill ID renames layered on top of the frozen v0.3.40 baseline fixture
    const v060SkillIdMigrations: Record<string, string> = {
      'aisaaskit-app-walkthrough': 'aisaaskit-project-walkthrough',
    }
    // Wiki curation commands moved from S0 site-discovery into platform-evolve
    const wikiCurateMovedToPlatformEvolve = new Set<string>([
      'discover.wiki.compile',
      'discover.wiki.graduate',
      'discover.wiki.sync',
      'discover.wiki.source.add',
      'discover.wiki.source.list',
      'discover.wiki.export',
      'discover.wiki.topic.promote',
    ])
    const skills = new Map(loadAvailableSkills(SKILLS_DIR).map((s) => [s.id, s]))
    const counts: Record<Verdict, number> = { missing: 0, mapped: 0, step: 0, optional: 0 }
    let total = 0
    let v04MigratedIds = 0
    let totalMigratedIds = 0
    const unexplained: string[] = []
    for (const b of BASELINE.skills) {
      const curSkillId = v060SkillIdMigrations[b.id] ?? b.id
      const baseSkill = skills.get(curSkillId)!
      expect(baseSkill, `${b.id} -> ${curSkillId}`).toBeDefined()
      for (const [histId, perms] of Object.entries(b.permission_name_differences)) {
        total++
        const v04Id = BASELINE.command_id_migrations[histId] ?? histId
        if (v04Id !== histId) v04MigratedIds++
        const curId = v060CommandIdMigrations[v04Id] ?? v04Id
        if (curId !== histId) totalMigratedIds++
        const s =
          curSkillId === 'aisaaskit-site-discovery' && wikiCurateMovedToPlatformEvolve.has(curId)
            ? skills.get('aisaaskit-platform-evolve')!
            : baseSkill
        expect(s.requires.commands, `${b.id}: ${histId} → ${curId}`).toContain(curId)
        const verdicts = perms.map((p) => explainPermission(s, curId, p))
        verdicts.forEach((v, i) => {
          if (!v) unexplained.push(`${b.id} → ${histId}: ${perms[i]}`)
        })
        // One verdict per reference: the strictest wins (step > optional > mapped > missing)
        const order: Verdict[] = ['step', 'optional', 'mapped', 'missing']
        const v = order.find((o) => verdicts.includes(o))
        if (v) counts[v]++
      }
    }
    expect(total).toBe(104)
    expect(unexplained).toEqual([])
    expect(counts.missing + counts.mapped + counts.step + counts.optional).toBe(104)
    expect(v04MigratedIds).toBe(4)
    expect(totalMigratedIds).toBe(25)
    for (const v of Object.keys(counts) as Verdict[]) expect(counts[v]).toBeGreaterThan(0)
  })

  it('does not erase differences with a blanket grant: base permissions only gain read-level scopes and never step-only scopes', () => {
    const v060SkillIdMigrations: Record<string, string> = {
      'aisaaskit-app-walkthrough': 'aisaaskit-project-walkthrough',
    }
    const skills = new Map(loadAvailableSkills(SKILLS_DIR).map((s) => [s.id, s]))
    const allowedAdditions = /\.read$|^qa\.run$/
    for (const b of BASELINE.skills) {
      const curSkillId = v060SkillIdMigrations[b.id] ?? b.id
      const s = skills.get(curSkillId)!
      const added = s.requires.permissions.filter((p) => !b.baseline_permissions.includes(p))
      for (const p of added) {
        expect(allowedAdditions.test(p), `${b.id} gained base permission ${p}`).toBe(true)
      }
      for (const p of s.requires.permissions) {
        expect(STEP_ONLY_PERMISSIONS.has(p), `${b.id} holds step-only ${p} as base`).toBe(false)
      }
    }
  })

  it('assessSkillExecutability reports plugin_outdated with detected_version when a loaded plugin lacks a newer command, and surfaces corrupt plugin.json (service=unknown) as plugin_incompatible', async () => {
    const requiredPatrolCmds = getRequiredPatrolCommands()
    expect(requiredPatrolCmds.length).toBeGreaterThan(0)
    const missingPatrolCmd = requiredPatrolCmds[0]!

    // 1. Loaded outdated patrol plugin (missing one required ops.patrol.* command)
    const outdatedDir = mkdtempSync(join(tmpdir(), 'aisaas-b07-outdated-plugin-'))
    const corruptDir = mkdtempSync(join(tmpdir(), 'aisaas-b07-corrupt-plugin-'))
    try {
      const origManifest = JSON.parse(
        readFileSync(join(PATROL_PLUGIN_MANIFEST_DIR, 'plugin.json'), 'utf8'),
      ) as Record<string, unknown>
      const origCmds = JSON.parse(
        readFileSync(join(PATROL_PLUGIN_MANIFEST_DIR, 'commands.json'), 'utf8'),
      ) as { commands?: Array<{ id: string }> } | Array<{ id: string }>
      const filteredCmds = Array.isArray(origCmds)
        ? origCmds.filter((c) => c.id !== missingPatrolCmd)
        : {
            ...origCmds,
            commands: (origCmds.commands ?? []).filter((c) => c.id !== missingPatrolCmd),
          }
      writeFileSync(
        join(outdatedDir, 'plugin.json'),
        JSON.stringify({ ...origManifest, version: '0.1.0' }),
      )
      writeFileSync(join(outdatedDir, 'commands.json'), JSON.stringify(filteredCmds))

      const outdatedRes = await withPatrolSkillsEnv(() =>
        runCli(
          ['skill', 'resolve', '--layer', 'L0', '--plugins-dir', outdatedDir, '--json'],
          { cwd: REPO_ROOT },
        ),
      )
      expect(outdatedRes.exitCode).toBe(EXIT_CODES.OK)
      const outdatedHit = (
        JSON.parse(outdatedRes.stdout).data.matched as Array<{
          id: string
          executable: boolean
          blocked_by: Array<{ type: string; detected_version?: string; commands: string[] }>
        }>
      ).find((m) => m.id === 'aisaaskit-platform-evolve')!
      expect(outdatedHit.executable).toBe(false)
      expect(outdatedHit.blocked_by).toHaveLength(1)
      expect(outdatedHit.blocked_by[0]?.type).toBe('plugin_outdated')
      expect(outdatedHit.blocked_by[0]?.detected_version).toBe('0.1.0')
      expect(outdatedHit.blocked_by[0]?.commands).toEqual([missingPatrolCmd])

      // 2. Corrupt plugin.json (invalid JSON -> service === 'unknown', status === 'rejected')
      writeFileSync(join(corruptDir, 'plugin.json'), '{not valid json')
      const corruptRes = await withPatrolSkillsEnv(() =>
        runCli(
          ['skill', 'resolve', '--layer', 'L0', '--plugins-dir', corruptDir, '--json'],
          { cwd: REPO_ROOT },
        ),
      )
      expect(corruptRes.exitCode).toBe(EXIT_CODES.OK)
      const corruptHit = (
        JSON.parse(corruptRes.stdout).data.matched as Array<{
          id: string
          executable: boolean
          blocked_by: Array<{ type: string; reason: string }>
        }>
      ).find((m) => m.id === 'aisaaskit-platform-evolve')!
      expect(corruptHit.executable).toBe(false)
      expect(corruptHit.blocked_by[0]?.type).toBe('plugin_incompatible')
      expect(corruptHit.blocked_by[0]?.reason).toMatch(/parse|manifest|rejected/i)
    } finally {
      rmSync(outdatedDir, { recursive: true, force: true })
      rmSync(corruptDir, { recursive: true, force: true })
    }
  })

  it('meta skills hygiene: the default install treats plugin-only references as unverified (not broken docs), a full release with a broken plugin still fails', () => {
    const requiredPatrolCmds = getRequiredPatrolCommands()
    expect(requiredPatrolCmds.length).toBeGreaterThan(0)
    const missingPatrolCmd = requiredPatrolCmds[0]!

    const { registry } = createCliRuntime({ cwd: REPO_ROOT })
    const defaultRoot = mkdtempSync(join(tmpdir(), 'aisaas-b07-default-'))
    const releaseRoot = mkdtempSync(join(tmpdir(), 'aisaas-b07-release-'))
    try {
      createSkillsDirWithPatrolRequirement(defaultRoot)
      const def = auditPlatformSkillsHygiene(defaultRoot, registry)
      expect(def.violations).toEqual([])
      expect(def.ok).toBe(true)
      expect(def.plugin_dependent.filter((v) => /\b(?:game|ml)\./.test(v))).toEqual([])
      expect(def.plugin_dependent.some((v) => v.includes(missingPatrolCmd))).toBe(true)

      // Full release audit requiring plugins must still fail when required patrol plugin is missing
      const fullMissing = auditPlatformSkillsHygiene(defaultRoot, registry, {
        requirePlugins: true,
      })
      expect(fullMissing.ok).toBe(false)
      expect(fullMissing.violations.some((v) => v.includes(`"${missingPatrolCmd}"`))).toBe(true)

      createSkillsDirWithPatrolRequirement(releaseRoot)
      mkdirSync(join(releaseRoot, 'plugins', 'patrol'), { recursive: true })
      writeFileSync(join(releaseRoot, 'plugins', 'patrol', 'plugin.json'), '{"broken": true}')
      const rel = auditPlatformSkillsHygiene(releaseRoot, registry)
      expect(rel.ok).toBe(false)
      expect(rel.violations.some((v) => v.includes(`"${missingPatrolCmd}"`))).toBe(true)
    } finally {
      rmSync(defaultRoot, { recursive: true, force: true })
      rmSync(releaseRoot, { recursive: true, force: true })
    }
  })

  it('meta gate never reports a skipped check as passed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aisaas-b07-gate-'))
    try {
      mkdirSync(join(root, 'packages', 'cli'), { recursive: true })
      cpSync(SKILLS_DIR, join(root, 'skills'), { recursive: true })
      const res = await runCli(['ops', 'meta', 'gate', '--dir', root, '--json'], { cwd: root })
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const env = JSON.parse(res.stdout) as {
        verdict: string
        data: { skipped_checks: string[]; checks: Array<{ name: string; status: string }> }
      }
      expect(env.verdict).not.toBe('passed')
      expect(env.data.skipped_checks).toEqual(
        expect.arrayContaining(['cf_workers_edge_compat', 'dual_line_version_consistency']),
      )
      expect(env.data.checks.find((c) => c.name === 'cf_workers_edge_compat')?.status).toBe('skipped')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('P1-02: exposes CLI entry path, capability digest, skill source, per-file digests, and non-destructive conflict preview in an isolated temp HOME', async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), 'aisaas-p102-hygiene-home-'))
    try {
      // 1. skill list exposes capability + per-file digest metadata
      const listRes = await runCli(['skill', 'list', '--json'], { cwd: REPO_ROOT })
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      const listData = JSON.parse(listRes.stdout).data as {
        cli_entry_path: string
        capability_digest: string
        builtin_command_count: number
        total_command_count: number
        skill_source: string
        skills: Array<{ id: string; file_digests: Record<string, string> }>
      }
      expect(listData.cli_entry_path).toBeTruthy()
      expect(listData.capability_digest).toMatch(/^[0-9a-f]{64}$/)
      expect(listData.builtin_command_count).toBeGreaterThanOrEqual(231)
      expect(listData.skill_source).toBe(SKILLS_DIR)
      expect(listData.skills[0]?.file_digests['SKILL.md']).toMatch(/^[0-9a-f]{64}$/)
      expect(listData.skills[0]?.file_digests['manifest.yaml']).toMatch(/^[0-9a-f]{64}$/)

      // 2. Install into isolated temp HOME and customize a local skill
      const initRes = await runCli(
        ['skill', 'install', '--global', '--agent', 'codex', '--home', isolatedHome, '--only', 'aisaaskit-dev', '--json'],
        { cwd: REPO_ROOT },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const skillMdPath = join(isolatedHome, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md')
      const customText = `${readFileSync(skillMdPath, 'utf8')}\n<!-- local edit preserved -->\n`
      writeFileSync(skillMdPath, customText, 'utf8')

      // 3. Dry-run previews conflicts with diff summary and zero writes
      const previewRes = await runCli(
        ['skill', 'install', '--global', '--agent', 'codex', '--home', isolatedHome, '--only', 'aisaaskit-dev', '--dry-run', '--json'],
        { cwd: REPO_ROOT },
      )
      expect(previewRes.exitCode).toBe(EXIT_CODES.OK)
      const previewEnv = JSON.parse(previewRes.stdout) as {
        verdict: string
        can_proceed: boolean
        data: {
          preview_only: boolean
          has_conflicts: boolean
          skipped_conflicts_count: number
          skipped_conflicts: Array<{ skill_id: string; diff_summary: string }>
          conflict_diffs: Array<{ relative_file: string; summary: string }>
          capability_digest: string
        }
      }
      expect(previewEnv.verdict).toBe('inconclusive')
      expect(previewEnv.can_proceed).toBe(false)
      expect(previewEnv.data.preview_only).toBe(true)
      expect(previewEnv.data.has_conflicts).toBe(true)
      expect(previewEnv.data.skipped_conflicts_count).toBe(1)
      expect(previewEnv.data.skipped_conflicts[0]?.diff_summary).toContain('modified')
      expect(previewEnv.data.conflict_diffs[0]?.summary).toContain('modified')
      expect(previewEnv.data.capability_digest).toMatch(/^[0-9a-f]{64}$/)
      expect(readFileSync(skillMdPath, 'utf8')).toBe(customText)
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true })
    }
  })

  it('auditPlatformSkillsHygiene intercepts legacy tenant Modal URL leaks in addition to legacy domain/worker leaks', () => {
    const legacyPrefix = `${'con'}${'vee'}-cn--`
    const tempRepo = mkdtempSync(join(tmpdir(), 'aisaas-skill-leak-audit-'))
    try {
      cpSync(SKILLS_DIR, join(tempRepo, 'skills'), { recursive: true })
      const pollutedSkillMd = join(tempRepo, 'skills', 'aisaaskit-ml-loop', 'SKILL.md')
      const original = readFileSync(pollutedSkillMd, 'utf8')
      writeFileSync(
        pollutedSkillMd,
        `${original}\nLeaked gateway: https://${legacyPrefix}aisaas-ml-gateway-api.us-east.modal.run/v1\n`,
        'utf8',
      )
      const rt = createCliRuntime({ cwd: REPO_ROOT, pluginDirs: PLUGIN_DIRS })
      const audit = auditPlatformSkillsHygiene(tempRepo, rt.registry)
      expect(audit.ok).toBe(false)
      expect(
        audit.violations.some(
          (v) => v.includes('deprecated legacy tenant domain') && v.includes(legacyPrefix),
        ),
      ).toBe(true)
    } finally {
      rmSync(tempRepo, { recursive: true, force: true })
    }
  })
})
