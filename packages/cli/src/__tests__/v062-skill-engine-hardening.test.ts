import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { createCliRuntime, runCli } from '../index.js'
import {
  assertCanonicalSkillManifest,
  findSkillCliParameterViolations,
  GLOBAL_AGENT_SKILL_DIRS,
  LEGACY_GLOBAL_ANTIGRAVITY_SKILL_DIR,
  LEGACY_LOOP_ID_ALIASES,
  loadAvailableSkills,
  VALID_SKILL_AUTONOMY_LEVELS,
  VALID_SKILL_LOOP_IDS,
  validateSkillDirectoryForAudit,
} from '../services/essentials/skill.js'
import {
  auditPlatformSkillsHygiene,
  MAX_SKILL_DESCRIPTION_LEN,
} from '../services/ops/meta.js'
import { LOOP_ID_ALIASES, normalizeLoopIdFilter } from '../services/ops/ticket.js'
import {
  auditHtmlDocument,
  auditProjectSeoGeo,
  extractVisibleFaqQuestionsFromHtml,
} from '../services/project/seo-audit.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function writeSkillFixture(
  skillsDir: string,
  id: string,
  opts: {
    manifestLines: string[]
    description?: string
    body?: string
    references?: Record<string, string>
  },
): string {
  const dir = join(skillsDir, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.yaml'), opts.manifestLines.join('\n') + '\n', 'utf8')
  const desc = opts.description ?? `Test skill ${id}`
  const body = opts.body ?? 'Run `aisaaskit doctor --json`.'
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${id}\ndescription: ${desc}\n---\n\n# ${id}\n\n${body}\n`,
    'utf8',
  )
  if (opts.references) {
    for (const [rel, content] of Object.entries(opts.references)) {
      const abs = join(dir, rel)
      mkdirSync(join(abs, '..'), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
  }
  return dir
}

function seedMinimalPlatformSkillsRepo(repoDir: string): string {
  const skillsDir = join(repoDir, 'skills')
  mkdirSync(join(repoDir, 'packages', 'cli'), { recursive: true })
  for (const entryId of ['aisaaskit-platform-evolve', 'aisaaskit-project-lifecycle'] as const) {
    writeSkillFixture(skillsDir, entryId, {
      manifestLines: [
        `id: ${entryId}`,
        'version: 3.0.0',
        'layer: L0',
        'role_group: entry',
        'kind: entry',
        'triggers:',
        '  categories: [entry]',
        '  symptoms: [start]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [plan]',
      ],
    })
  }
  return skillsDir
}

function computeExpectedCloudDigest(
  manifestYaml: string,
  skillMd: string,
  references: Record<string, string>,
): string {
  const sortedRefs = Object.keys(references)
    .sort()
    .map((k) => [k, references[k]] as const)
  return createHash('sha256')
    .update(
      JSON.stringify({
        manifest_yaml: manifestYaml,
        skill_md: skillMd,
        references: sortedRefs,
      }),
    )
    .digest('hex')
}

describe('v0.6.2 Skill Engine, Meta Hygiene, Ticket Loops & SEO Copilot Hardening', () => {
  it('meta.ts enforces retired skill leaks (aisaaskit-app-walkthrough & aisaas-growth-ops) and 320-char MAX_SKILL_DESCRIPTION_LEN', () => {
    expect(MAX_SKILL_DESCRIPTION_LEN).toBe(320)
    const repoDir = makeTempDir('aisaas-v062-meta-')
    const skillsDir = seedMinimalPlatformSkillsRepo(repoDir)
    const { registry } = createCliRuntime({ cwd: repoDir })

    // 1. Positive: 290-char description (<= 320) passes cleanly
    const desc290 =
      'Natural-language trigger phrases for growth diagnostics, funnel forensics, GSC CTR recovery, and 14-day experiments. ' +
      'x'.repeat(173)
    expect(desc290.length).toBe(290)
    writeSkillFixture(skillsDir, 'aisaaskit-valid-long-desc', {
      description: desc290,
      manifestLines: [
        'id: aisaaskit-valid-long-desc',
        'version: 3.0.0',
        'layer: L1',
        'role_group: project_pipeline',
        'kind: workflow',
        'triggers:',
        '  categories: [growth]',
        '  symptoms: [ctr_drop]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [report]',
      ],
    })
    const okRes = auditPlatformSkillsHygiene(repoDir, registry)
    expect(okRes.ok, okRes.violations.join('\n')).toBe(true)

    // 2. Negative: > 320-char description and retired skill leaks fail
    writeSkillFixture(skillsDir, 'aisaaskit-leak-and-overlong', {
      description: 'y'.repeat(325),
      body: 'Do not invoke retired aisaaskit-app-walkthrough here.',
      references: {
        'references/legacy.md': 'Old workflow used aisaas-growth-ops directly.\n',
      },
      manifestLines: [
        'id: aisaaskit-leak-and-overlong',
        'version: 3.0.0',
        'layer: L2',
        'role_group: specialist',
        'kind: specialist',
        'triggers:',
        '  categories: [qa]',
        '  symptoms: [leak]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [report]',
      ],
    })
    const badRes = auditPlatformSkillsHygiene(repoDir, registry)
    expect(badRes.ok).toBe(false)
    expect(badRes.violations.some((v) => v.includes('exceeds 320 chars'))).toBe(true)
    expect(badRes.violations.some((v) => v.includes('aisaaskit-app-walkthrough'))).toBe(true)
    expect(badRes.violations.some((v) => v.includes('aisaas-growth-ops'))).toBe(true)
  })

  it('installs global Antigravity skills to .gemini/config/skills and safely prunes only legacy .gemini/antigravity/skills/aisaaskit-* skill dirs', async () => {
    expect(GLOBAL_AGENT_SKILL_DIRS.antigravity).toBe('.gemini/config/skills')
    expect(LEGACY_GLOBAL_ANTIGRAVITY_SKILL_DIR).toBe('.gemini/antigravity/skills')

    const fakeHome = makeTempDir('aisaas-v062-agy-home-')
    const legacyRoot = join(fakeHome, '.gemini', 'antigravity', 'skills')

    // 1. Auto-installed legacy aisaaskit-* directory (has BOTH SKILL.md AND manifest.yaml) -> must be pruned
    const legacyAutoDir = join(legacyRoot, 'aisaaskit-dev')
    mkdirSync(legacyAutoDir, { recursive: true })
    writeFileSync(join(legacyAutoDir, 'SKILL.md'), '---\nname: aisaaskit-dev\ndescription: old\n---\n', 'utf8')
    writeFileSync(join(legacyAutoDir, 'manifest.yaml'), 'id: aisaaskit-dev\nversion: 2.0.0\n', 'utf8')

    // 2. Incomplete aisaaskit-* directory (missing manifest.yaml) -> must NOT be deleted
    const partialAisaasDir = join(legacyRoot, 'aisaaskit-partial-notes')
    mkdirSync(partialAisaasDir, { recursive: true })
    writeFileSync(join(partialAisaasDir, 'SKILL.md'), '# user partial note\n', 'utf8')

    // 3. Non-aisaaskit user skill directory (even with SKILL.md + manifest.yaml) -> must NEVER be deleted
    const userCustomDir = join(legacyRoot, 'my-personal-skill')
    mkdirSync(userCustomDir, { recursive: true })
    writeFileSync(join(userCustomDir, 'SKILL.md'), '# my personal skill\n', 'utf8')
    writeFileSync(join(userCustomDir, 'manifest.yaml'), 'id: my-personal-skill\nversion: 1.0.0\n', 'utf8')

    const res = await runCli([
      'skill',
      'install',
      '--global',
      '--agent',
      'antigravity',
      '--only',
      'aisaaskit-dev',
      '--home',
      fakeHome,
      '--json',
    ])
    expect(res.exitCode, res.stdout).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      pruned_legacy_count: number
      pruned_legacy: Array<{ agent: string; legacy_skill_id: string; path: string }>
    }

    // Installed to new canonical .gemini/config/skills
    expect(existsSync(join(fakeHome, '.gemini', 'config', 'skills', 'aisaaskit-dev', 'SKILL.md'))).toBe(true)
    // Old auto-installed aisaaskit-dev pruned & counted
    expect(existsSync(legacyAutoDir)).toBe(false)
    expect(data.pruned_legacy_count).toBe(1)
    expect(data.pruned_legacy).toEqual([
      expect.objectContaining({
        agent: 'antigravity',
        legacy_skill_id: 'aisaaskit-dev',
        path: legacyAutoDir,
      }),
    ])
    // User folders preserved untouched
    expect(existsSync(partialAisaasDir)).toBe(true)
    expect(existsSync(userCustomDir)).toBe(true)
  })

  it('validates manifest.yaml top-level whitelist, loop_id, default_autonomy, assertCanonicalSkillManifest, and exposes metadata in skill list & resolve', async () => {
    expect(VALID_SKILL_LOOP_IDS).toEqual([
      'L1_saas_qa_repair',
      'L2_sdk_cli_qa_repair',
      'L3_saas_growth_conversion',
      'L4_meta_evolve',
    ])
    expect(VALID_SKILL_AUTONOMY_LEVELS).toEqual(['A1', 'A2', 'A3', 'A4'])
    expect(LEGACY_LOOP_ID_ALIASES.L1_qa).toBe('L1_saas_qa_repair')

    const skillsDir = makeTempDir('aisaas-v062-manifest-')
    const { registry } = createCliRuntime()

    // 1. Canonical manifest passes both validateSkillDirectoryForAudit and assertCanonicalSkillManifest
    writeSkillFixture(skillsDir, 'aisaaskit-canonical-loop', {
      manifestLines: [
        'id: aisaaskit-canonical-loop',
        'version: 3.0.0',
        'layer: L1',
        'role_group: platform_ops',
        'stage: Ops',
        'loop_id: L1_saas_qa_repair',
        'work_order_type: bug',
        'default_autonomy: A2',
        'kind: workflow',
        'summary: Canonical loop skill',
        'triggers:',
        '  categories: [qa]',
        '  symptoms: [regression]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [verdict]',
      ],
    })

    // 2. Legacy loop_id alias produces warning in validateSkillDirectoryForAudit, but throws in assertCanonicalSkillManifest
    writeSkillFixture(skillsDir, 'aisaaskit-legacy-loop', {
      manifestLines: [
        'id: aisaaskit-legacy-loop',
        'version: 3.0.0',
        'layer: L1',
        'role_group: platform_ops',
        'loop_id: L1_qa',
        'work_order_type: bug',
        'default_autonomy: A3',
        'kind: workflow',
        'triggers:',
        '  categories: [qa]',
        '  symptoms: [legacy_loop]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [verdict]',
      ],
    })

    // 3. Unknown top-level key, bogus loop_id, and bogus default_autonomy are immediately blocked
    writeSkillFixture(skillsDir, 'aisaaskit-bad-manifest', {
      manifestLines: [
        'id: aisaaskit-bad-manifest',
        'version: 3.0.0',
        'layer: L2',
        'role_group: specialist',
        'loop_id: L9_unknown',
        'default_autonomy: A9',
        'typo_top_key: oops',
        'kind: specialist',
        'triggers:',
        '  categories: [qa]',
        '  symptoms: [bad]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [verdict]',
      ],
    })

    const loaded = loadAvailableSkills(skillsDir)
    const canonicalSkill = loaded.find((s) => s.id === 'aisaaskit-canonical-loop')!
    const legacySkill = loaded.find((s) => s.id === 'aisaaskit-legacy-loop')!
    const badSkill = loaded.find((s) => s.id === 'aisaaskit-bad-manifest')!

    const canonicalAudit = validateSkillDirectoryForAudit(canonicalSkill, registry)
    expect(canonicalAudit.manifestProblems).toEqual([])
    expect(canonicalAudit.manifestWarnings).toEqual([])
    expect(() => assertCanonicalSkillManifest(canonicalSkill)).not.toThrow()

    const legacyAudit = validateSkillDirectoryForAudit(legacySkill, registry)
    expect(legacyAudit.manifestProblems).toEqual([])
    expect(legacyAudit.manifestWarnings.some((w) => w.includes('L1_qa'))).toBe(true)
    expect(() => assertCanonicalSkillManifest(legacySkill)).toThrow(/L1_qa/)

    const badAudit = validateSkillDirectoryForAudit(badSkill, registry)
    expect(badAudit.manifestProblems.some((p) => p.includes('typo_top_key'))).toBe(true)
    expect(badAudit.manifestProblems.some((p) => p.includes('L9_unknown'))).toBe(true)
    expect(badAudit.manifestProblems.some((p) => p.includes('A9'))).toBe(true)
    expect(() => assertCanonicalSkillManifest(badSkill)).toThrow(/typo_top_key/)

    // 4. Verify `skill list --json` and `skill resolve --json` expose work_order_type, default_autonomy, loop_id
    const listRes = await runCli(['skill', 'list', '--json'])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    const listSkills = (
      JSON.parse(listRes.stdout).data as {
        skills: Array<{
          id: string
          loop_id?: string
          work_order_type?: string
          default_autonomy?: string
        }>
      }
    ).skills
    const growthListEntry = listSkills.find((s) => s.id === 'aisaaskit-loop-growth')!
    expect(growthListEntry.loop_id).toBeTruthy()
    expect(growthListEntry.work_order_type).toBe('growth')
    expect(growthListEntry.default_autonomy).toBe('A2')

    const resolveRes = await runCli(['skill', 'resolve', '--category', 'growth', '--json'])
    expect(resolveRes.exitCode).toBe(EXIT_CODES.OK)
    const resolveMatched = (
      JSON.parse(resolveRes.stdout).data as {
        matched: Array<{
          id: string
          loop_id?: string
          work_order_type?: string
          default_autonomy?: string
        }>
      }
    ).matched
    const growthResolveEntry = resolveMatched.find((s) => s.id === 'aisaaskit-loop-growth')!
    expect(growthResolveEntry.loop_id).toBeTruthy()
    expect(growthResolveEntry.work_order_type).toBe('growth')
    expect(growthResolveEntry.default_autonomy).toBe('A2')
  })

  it('findSkillCliParameterViolations validates bare string flags, missing required plan|version|topic|title on concrete examples, and missing requires.commands (positive & negative)', () => {
    const skillsDir = makeTempDir('aisaas-v062-cliparams-')
    const { registry } = createCliRuntime()

    // 1. Positive fixture: proper string flag values, required flags present, all commands declared
    writeSkillFixture(skillsDir, 'aisaaskit-clean-params', {
      manifestLines: [
        'id: aisaaskit-clean-params',
        'version: 3.0.0',
        'layer: L1',
        'role_group: platform_ops',
        'kind: workflow',
        'triggers:',
        '  categories: [ops]',
        '  symptoms: [clean]',
        'requires:',
        '  commands:',
        '    - console.ai.eval.run',
        '    - project.deploy.push',
        '    - skill.rollback',
        '    - skill.knowhow.add',
        '    - ops.ticket.create',
        '  permissions: [workspace.read]',
        'outputs: [ok]',
      ],
      body: [
        '- Schema discovery allowed: `aisaaskit schema "project deploy" --json`',
        '- Help discovery allowed: `aisaaskit skill rollback --help`',
        '- Valid string flag: `aisaaskit console ai eval run --project demo --suite core --baseline run-001 --env sandbox --json`',
        '- Valid equals string flag: `aisaaskit console ai eval run --project=demo --suite=core --baseline=run-001 --env=sandbox --json`',
        '- Valid required --plan: `aisaaskit project deploy push --plan plan-123 --env sandbox --json`',
        '- Valid required --version: `aisaaskit skill rollback aisaaskit-dev --version 3.0.0 --env production --dry-run --json`',
        '- Valid required --topic & --title: `aisaaskit skill knowhow add aisaaskit-dev --topic gsc-lag --title "GSC --lag note" --content "Wait 48h" --env production --dry-run --json`',
        '- Valid required --title on ticket: `aisaaskit ops ticket create --project demo --title "Fix header" --env sandbox --json`',
      ].join('\n'),
    })

    // 2. Negative fixture: triggers all 3 violation categories
    writeSkillFixture(skillsDir, 'aisaaskit-bad-params', {
      manifestLines: [
        'id: aisaaskit-bad-params',
        'version: 3.0.0',
        'layer: L1',
        'role_group: platform_ops',
        'kind: workflow',
        'triggers:',
        '  categories: [ops]',
        '  symptoms: [bad]',
        'requires:',
        '  commands:',
        '    - console.ai.eval.run',
        '    - project.deploy.push',
        '    - skill.rollback',
        '    - skill.knowhow.add',
        '  permissions: [workspace.read]',
        'outputs: [report]',
      ],
      body: [
        // (1) Bare string flag --baseline followed by --env
        '- Bare string flag: `aisaaskit console ai eval run --project <id> --suite <suite> --baseline --env sandbox --json`',
        // (2a) Concrete example missing required --plan
        '- Missing --plan: `aisaaskit project deploy push --env sandbox --json`',
        // (2b) Concrete example missing required --version
        '- Missing --version: `aisaaskit skill rollback aisaaskit-dev --env production --dry-run --json`',
        // (2c) Concrete example missing required --topic and --title
        '- Missing --topic & --title: `aisaaskit skill knowhow add aisaaskit-dev --content "Body" --env production --dry-run --json`',
        // (3) Invoked ops.loops not declared in manifest.yaml requires.commands
        '- Undeclared command: `aisaaskit ops loops --env production --json`',
      ].join('\n'),
    })

    const loaded = loadAvailableSkills(skillsDir)
    const cleanSkill = loaded.find((s) => s.id === 'aisaaskit-clean-params')!
    const badSkill = loaded.find((s) => s.id === 'aisaaskit-bad-params')!

    expect(findSkillCliParameterViolations(cleanSkill, registry)).toEqual([])

    const violations = findSkillCliParameterViolations(badSkill, registry)
    expect(violations.some((v) => v.includes('string flag "--baseline"') && v.includes('console.ai.eval.run'))).toBe(
      true,
    )
    expect(violations.some((v) => v.includes('"--plan"') && v.includes('project.deploy.push'))).toBe(true)
    expect(violations.some((v) => v.includes('"--version"') && v.includes('skill.rollback'))).toBe(true)
    expect(violations.some((v) => v.includes('"--topic"') && v.includes('skill.knowhow.add'))).toBe(true)
    expect(violations.some((v) => v.includes('"--title"') && v.includes('skill.knowhow.add'))).toBe(true)
    expect(violations.some((v) => v.includes('"ops.loops"') && v.includes('requires.commands'))).toBe(true)
  })

  it('skill sync pulls transitive sibling dependencies for --skill <id> and protects local same-version edits & extra references/*.md while allowing version upgrades', async () => {
    const projectDir = makeTempDir('aisaas-v062-sync-proj-')

    const makeRemoteRecord = (opts: {
      id: string
      version: string
      requiresSkills?: string[]
      skillMdBody: string
      references?: Record<string, string>
    }) => {
      const refs = opts.references ?? {}
      const manifestYaml =
        [
          `id: ${opts.id}`,
          `version: ${opts.version}`,
          'layer: L1',
          'role_group: project_pipeline',
          'kind: workflow',
          'triggers:',
          '  categories: [dev]',
          '  symptoms: [sync_test]',
          'requires:',
          '  commands: [base.doctor]',
          '  permissions: [workspace.read]',
          ...(opts.requiresSkills && opts.requiresSkills.length > 0
            ? [`  skills: [${opts.requiresSkills.join(', ')}]`]
            : []),
          'outputs: [report]',
        ].join('\n') + '\n'
      const skillMd = `---\nname: ${opts.id}\ndescription: Sync test ${opts.id}\n---\n\n${opts.skillMdBody}\n`
      const digest = computeExpectedCloudDigest(manifestYaml, skillMd, refs)
      return {
        skill: {
          skill_id: opts.id,
          current_version: opts.version,
          digest,
          manifest_yaml: manifestYaml,
          skill_md: skillMd,
          reference_files: Object.keys(refs).sort(),
        },
        references: refs,
      }
    }

    const remoteStore = new Map<string, ReturnType<typeof makeRemoteRecord>>()
    remoteStore.set(
      'aisaaskit-alpha',
      makeRemoteRecord({
        id: 'aisaaskit-alpha',
        version: '1.0.0',
        requiresSkills: ['aisaaskit-beta'],
        skillMdBody: 'Primary skill alpha.',
        references: {
          'references/flow.md': 'Follow [gamma](../../aisaaskit-gamma/references/shared.md).\n',
        },
      }),
    )
    remoteStore.set(
      'aisaaskit-beta',
      makeRemoteRecord({
        id: 'aisaaskit-beta',
        version: '1.0.0',
        skillMdBody: 'Sibling beta via requires.skills.',
      }),
    )
    remoteStore.set(
      'aisaaskit-gamma',
      makeRemoteRecord({
        id: 'aisaaskit-gamma',
        version: '1.0.0',
        skillMdBody: 'Sibling gamma via relative reference link.',
        references: {
          'references/shared.md': '# Shared gamma reference\n',
        },
      }),
    )

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && url.pathname === '/v1/control/skills') {
        res.end(
          JSON.stringify({
            skills: Array.from(remoteStore.values()).map((r) => r.skill),
          }),
        )
        return
      }
      const match = /^\/v1\/control\/skills\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'GET' && match) {
        const entry = remoteStore.get(decodeURIComponent(match[1]!))
        if (!entry) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'not_found' }))
          return
        }
        res.end(JSON.stringify(entry))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    try {
      // 1. Single-skill sync pulls alpha + sibling dependencies beta & gamma
      const initialSync = await runCli([
        'skill',
        'sync',
        '--skill',
        'aisaaskit-alpha',
        '--agent',
        'codex,claude',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(initialSync.exitCode, initialSync.stdout).toBe(EXIT_CODES.OK)
      const initialData = JSON.parse(initialSync.stdout).data as {
        synced_count: number
        dependencies: Array<{ skill_id: string; required_by: string }>
      }
      expect(initialData.dependencies.map((d) => d.skill_id).sort()).toEqual([
        'aisaaskit-beta',
        'aisaaskit-gamma',
      ])
      expect(initialData.synced_count).toBe(6) // 3 skills x 2 agents
      expect(
        existsSync(join(projectDir, '.codex', 'skills', 'aisaaskit-gamma', 'references', 'shared.md')),
      ).toBe(true)

      // 2. Local edit at same version (1.0.0) in codex -> blocked with SKILL_SETUP_CONFLICT (exit 9)
      const codexAlphaMd = join(projectDir, '.codex', 'skills', 'aisaaskit-alpha', 'SKILL.md')
      writeFileSync(codexAlphaMd, '---\nname: aisaaskit-alpha\ndescription: edited\n---\n# My unpublished edit\n', 'utf8')

      const conflictRes = await runCli([
        'skill',
        'sync',
        '--skill',
        'aisaaskit-alpha',
        '--agent',
        'codex,claude',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(conflictRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect((JSON.parse(conflictRes.stdout) as { error: { code: string } }).error.code).toBe(
        'SKILL_SETUP_CONFLICT',
      )
      expect(readFileSync(codexAlphaMd, 'utf8')).toContain('# My unpublished edit')

      // 3. --skip-conflicting skips codex conflict and records skipped_conflicts cleanly
      const skipRes = await runCli([
        'skill',
        'sync',
        '--skill',
        'aisaaskit-alpha',
        '--agent',
        'codex,claude',
        '--skip-conflicting',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(skipRes.exitCode).toBe(EXIT_CODES.OK)
      const skipData = JSON.parse(skipRes.stdout).data as {
        skipped_conflicts_count: number
        skipped_conflicts: Array<{ target: string; skill_id: string }>
      }
      expect(skipData.skipped_conflicts_count).toBe(1)
      expect(skipData.skipped_conflicts[0]).toMatchObject({
        target: 'codex',
        skill_id: 'aisaaskit-alpha',
      })
      expect(readFileSync(codexAlphaMd, 'utf8')).toContain('# My unpublished edit')

      // 4. Cloud version upgrade (1.0.0 -> 1.1.0) without extra local reference files upgrades cleanly!
      remoteStore.set(
        'aisaaskit-alpha',
        makeRemoteRecord({
          id: 'aisaaskit-alpha',
          version: '1.1.0',
          requiresSkills: ['aisaaskit-beta'],
          skillMdBody: 'Upgraded alpha v1.1.0 from cloud.',
          references: {
            'references/flow.md': 'Follow [gamma](../../aisaaskit-gamma/references/shared.md).\n',
          },
        }),
      )
      const upgradeRes = await runCli([
        'skill',
        'sync',
        '--skill',
        'aisaaskit-alpha',
        '--agent',
        'codex',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(upgradeRes.exitCode, upgradeRes.stdout).toBe(EXIT_CODES.OK)
      expect(readFileSync(codexAlphaMd, 'utf8')).toContain('Upgraded alpha v1.1.0 from cloud.')

      // 5. Extra local reference file (even across versions) is protected until --force is passed
      const extraLocalRef = join(
        projectDir,
        '.codex',
        'skills',
        'aisaaskit-alpha',
        'references',
        'private-knowhow.md',
      )
      writeFileSync(extraLocalRef, '# Local scratch know-how\n', 'utf8')
      remoteStore.set(
        'aisaaskit-alpha',
        makeRemoteRecord({
          id: 'aisaaskit-alpha',
          version: '1.2.0',
          requiresSkills: ['aisaaskit-beta'],
          skillMdBody: 'Upgraded alpha v1.2.0.',
          references: {
            'references/flow.md': 'Follow [gamma](../../aisaaskit-gamma/references/shared.md).\n',
          },
        }),
      )

      const extraRefConflict = await runCli([
        'skill',
        'sync',
        '--skill',
        'aisaaskit-alpha',
        '--agent',
        'codex',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(extraRefConflict.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect(existsSync(extraLocalRef)).toBe(true)

      const forceRes = await runCli([
        'skill',
        'sync',
        '--skill',
        'aisaaskit-alpha',
        '--agent',
        'codex',
        '--force',
        '--dir',
        projectDir,
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(forceRes.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(extraLocalRef)).toBe(false)
      expect(readFileSync(codexAlphaMd, 'utf8')).toContain('Upgraded alpha v1.2.0.')
    } finally {
      server.close()
    }
  })

  it('ops loops normalizes shorthand --loop-id aliases (L1_qa, L2_sdk, L3_growth, L4_evolve) before querying and filtering', async () => {
    expect(LOOP_ID_ALIASES).toEqual({
      L1_qa: 'L1_saas_qa_repair',
      L2_sdk: 'L2_sdk_cli_qa_repair',
      L3_growth: 'L3_saas_growth_conversion',
      L4_evolve: 'L4_meta_evolve',
    })
    expect(normalizeLoopIdFilter('L1_qa')).toBe('L1_saas_qa_repair')
    expect(normalizeLoopIdFilter('L2_sdk')).toBe('L2_sdk_cli_qa_repair')
    expect(normalizeLoopIdFilter('L3_growth')).toBe('L3_saas_growth_conversion')
    expect(normalizeLoopIdFilter('L4_evolve')).toBe('L4_meta_evolve')
    expect(normalizeLoopIdFilter('L1_saas_qa_repair')).toBe('L1_saas_qa_repair')

    const observedQueryLoopIds: string[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && url.pathname === '/v1/control/loop-logs') {
        const qLoop = url.searchParams.get('loop_id') ?? ''
        observedQueryLoopIds.push(qLoop)
        res.end(
          JSON.stringify({
            entries: [
              { log_id: 'l1', loop_id: 'L1_saas_qa_repair', outcome: 'completed' },
              { log_id: 'l2', loop_id: 'L2_sdk_cli_qa_repair', outcome: 'completed' },
              { log_id: 'l3', loop_id: 'L3_saas_growth_conversion', outcome: 'completed' },
              { log_id: 'l4', loop_id: 'L4_meta_evolve', outcome: 'completed' },
            ],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    try {
      for (const [alias, canonical] of Object.entries(LOOP_ID_ALIASES)) {
        const res = await runCli([
          'ops',
          'loops',
          '--loop-id',
          alias,
          '--env',
          'production',
          '--url',
          baseUrl,
          '--token',
          'tok-loops',
          '--allow-insecure-http',
          '--json',
        ])
        expect(res.exitCode, res.stdout).toBe(EXIT_CODES.OK)
        const data = JSON.parse(res.stdout).data as {
          loop_id: string
          count: number
          entries: Array<{ loop_id: string }>
        }
        expect(data.loop_id).toBe(canonical)
        expect(data.count).toBe(1)
        expect(data.entries[0]?.loop_id).toBe(canonical)
      }
      expect(observedQueryLoopIds).toEqual([
        'L1_saas_qa_repair',
        'L2_sdk_cli_qa_repair',
        'L3_saas_growth_conversion',
        'L4_meta_evolve',
      ])
    } finally {
      server.close()
    }
  })

  it('seo-audit exempts Agent Copilot ToolCallCard <details> (agent-tool, data-tool-call-id, data-agent-chat) in smoke & static FAQ parity while still catching real FAQ drift', () => {
    const filler = Array.from({ length: 75 }, (_, i) => `token${i}`).join(' ')
    const copilotMarkup = `
      <details class="card agent-tool agent-tool--done">
        <summary><span class="agent-tool__summary">search_web (query="best pricing")</span></summary>
        <pre>{"hits": 5}</pre>
      </details>
      <details data-tool-call-id="call_abc123">
        <summary>lookup_hscode</summary>
        <pre>8471.30</pre>
      </details>
      <div data-agent-chat="true" class="copilot-drawer">
        <div class="messages">
          <details class="rounded-lg border">
            <summary>query_db · 14ms</summary>
            <pre>2 rows</pre>
          </details>
        </div>
      </div>
    `

    // 1. Positive: Page with 1 real FAQ + 3 Agent Copilot <details> passes smoke.faq_jsonld_parity
    const htmlWithFaqAndCopilot = `<!doctype html>
<html>
<head>
  <title>AI Copilot Tool — Instant Analysis</title>
  <link rel="canonical" href="https://example.com/" />
</head>
<body>
  <h1>AI Copilot Tool</h1>
  <p>${filler}</p>
  ${copilotMarkup}
  <details><summary>How fast is the analysis?</summary><p>Results stream in under two seconds.</p></details>
  <script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: 'How fast is the analysis?',
        acceptedAnswer: { '@type': 'Answer', text: 'Results stream in under two seconds.' },
      },
    ],
  })}</script>
</body>
</html>`

    expect(extractVisibleFaqQuestionsFromHtml(htmlWithFaqAndCopilot)).toEqual([
      'How fast is the analysis?',
    ])
    const okSmoke = auditHtmlDocument(htmlWithFaqAndCopilot, {
      url: 'https://example.com/',
      statusCode: 200,
    })
    const okParity = okSmoke.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')!
    expect(okParity.passed, okParity.message).toBe(true)
    expect(okParity.details?.visible_faq_count).toBe(1)
    expect(okParity.details?.faq_count).toBe(1)

    // 2. Positive: Copilot-only page with 0 FAQs and 0 FAQPage JSON-LD also passes cleanly
    const htmlCopilotOnly = `<!doctype html>
<html>
<head>
  <title>Workspace Copilot</title>
  <link rel="canonical" href="https://example.com/copilot" />
</head>
<body>
  <h1>Workspace Copilot</h1>
  <p>${filler}</p>
  ${copilotMarkup}
</body>
</html>`
    expect(extractVisibleFaqQuestionsFromHtml(htmlCopilotOnly)).toEqual([])
    const copilotOnlySmoke = auditHtmlDocument(htmlCopilotOnly, {
      url: 'https://example.com/copilot',
      statusCode: 200,
    })
    expect(copilotOnlySmoke.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')?.passed).toBe(true)

    // 3. Negative: Unlisted genuine FAQ <details> alongside Copilot <details> MUST still fail P1 parity!
    const htmlWithRealFaqDrift = htmlWithFaqAndCopilot.replace(
      '</body>',
      '<details><summary>Do you offer enterprise SSO?</summary><p>Yes, SAML 2.0 is supported.</p></details></body>',
    )
    const driftSmoke = auditHtmlDocument(htmlWithRealFaqDrift, {
      url: 'https://example.com/',
      statusCode: 200,
    })
    const driftParity = driftSmoke.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')!
    expect(driftParity.passed).toBe(false)
    expect(driftParity.message).toContain('Do you offer enterprise SSO?')

    // 4. Static geo.faq_jsonld_parity: FaqAccordion containing ONLY an agent-tool <details> cannot spoof native FAQ <details>
    const projDir = makeTempDir('aisaas-v062-static-seo-')
    mkdirSync(join(projDir, 'src', 'pages'), { recursive: true })
    mkdirSync(join(projDir, 'src', 'components'), { recursive: true })
    writeFileSync(
      join(projDir, 'src', 'pages', 'HomePage.tsx'),
      `import { FaqAccordion } from '../components/FaqAccordion'
const FAQS = [
  { question: 'Q1?', answer: 'A1.' },
  { question: 'Q2?', answer: 'A2.' },
]
export function HomePage() {
  return <main><h1>Demo</h1><FaqAccordion items={FAQS} /></main>
}\n`,
      'utf8',
    )
    writeFileSync(
      join(projDir, 'src', 'components', 'FaqAccordion.tsx'),
      `import { buildFaqPageJsonLd } from '@aisaaskit/kit/seo'
export function FaqAccordion({ items }: { items: Array<{ question: string; answer: string }> }) {
  return (
    <div>
      {items.map((item) => (
        <details key={item.question} className="agent-tool"><summary>{item.question}</summary><p>{item.answer}</p></details>
      ))}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(buildFaqPageJsonLd(items)) }} />
    </div>
  )
}\n`,
      'utf8',
    )
    const badStaticReport = auditProjectSeoGeo(projDir)
    const badStaticFaq = badStaticReport.checks.find((c) => c.id === 'geo.faq_jsonld_parity')!
    expect(badStaticFaq.passed).toBe(false)
    expect(badStaticFaq.details?.has_details).toBe(false)

    // Replace agent-tool class with genuine FAQ disclosure -> geo.faq_jsonld_parity passes!
    writeFileSync(
      join(projDir, 'src', 'components', 'FaqAccordion.tsx'),
      `import { buildFaqPageJsonLd } from '@aisaaskit/kit/seo'
export function FaqAccordion({ items }: { items: Array<{ question: string; answer: string }> }) {
  return (
    <div>
      <div data-agent-chat="true"><details><summary>copilot tool</summary></details></div>
      {items.map((item) => (
        <details key={item.question} className="faq-item"><summary>{item.question}</summary><p>{item.answer}</p></details>
      ))}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(buildFaqPageJsonLd(items)) }} />
    </div>
  )
}\n`,
      'utf8',
    )
    const goodStaticReport = auditProjectSeoGeo(projDir)
    const goodStaticFaq = goodStaticReport.checks.find((c) => c.id === 'geo.faq_jsonld_parity')!
    expect(goodStaticFaq.passed).toBe(true)
    expect(goodStaticFaq.details?.has_details).toBe(true)
  })
})
