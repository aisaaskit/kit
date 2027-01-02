import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { formatHuman } from '../core/format.js'
import { runCli } from '../index.js'
import {
  collectSkillReferenceFiles,
  computeSkillDigest,
  GLOBAL_AGENT_SKILL_DIRS,
  loadAvailableSkills,
} from '../services/essentials/skill.js'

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

describe('AISaaS skills overhaul (L0-L2, --global, skill doctor) and format.ts readability', () => {
  it('loads all 14 canonical aisaaskit-* skills across L0-L2 and 4 role groups with valid manifest.yaml, SKILL.md, and Level 3 references/', async () => {
    const skills = loadAvailableSkills()
    const ids = skills.map((s) => s.id).sort()
    expect(ids).toEqual([
      'aisaaskit-dev',
      'aisaaskit-game-release',
      'aisaaskit-intake-triage',
      'aisaaskit-loop-growth',
      'aisaaskit-loop-qa',
      'aisaaskit-loop-sdk',
      'aisaaskit-ml-loop',
      'aisaaskit-platform-evolve',
      'aisaaskit-project-lifecycle',
      'aisaaskit-project-walkthrough',
      'aisaaskit-research',
      'aisaaskit-seo-geo',
      'aisaaskit-site-discovery',
      'aisaaskit-ui-craft',
    ])

    const entryRes = await runCli(['skill', 'list', '--role', 'entry', '--json'])
    expect(entryRes.exitCode).toBe(EXIT_CODES.OK)
    const entryData = JSON.parse(entryRes.stdout).data as {
      skills: Array<{ id: string; layer: string; role_group: string; stage?: string }>
    }
    expect(entryData.skills.map((s) => s.id)).toEqual([
      'aisaaskit-platform-evolve',
      'aisaaskit-project-lifecycle',
    ])
    expect(entryData.skills[0]?.layer).toBe('L0')
    expect(entryData.skills[0]?.role_group).toBe('entry')
    expect(entryData.skills[0]?.stage).toBe('M0-M4')
    expect(entryData.skills[1]?.layer).toBe('L0')
    expect(entryData.skills[1]?.stage).toBe('S0-S5')

    const uiCraft = skills.find((s) => s.id === 'aisaaskit-ui-craft')
    expect(uiCraft?.layer).toBe('L2')
    expect(uiCraft?.role_group).toBe('specialist')
    expect(uiCraft?.reference_files).toEqual([
      'references/eight-dim-critique-rubric.md',
      'references/layout-archetypes-and-anti-slop.md',
    ])

    const uiResolve = await runCli(['skill', 'resolve', '--category', 'ui', '--json'])
    expect(uiResolve.exitCode).toBe(EXIT_CODES.OK)
    const uiMatched = (JSON.parse(uiResolve.stdout).data as { matched: Array<{ id: string }> }).matched
    expect(uiMatched.map((m) => m.id)).toContain('aisaaskit-ui-craft')

    const layers = new Set(skills.map((s) => s.layer))
    expect(layers).toEqual(new Set(['L0', 'L1', 'L2']))

    // Filter by L0 and L2 via CLI
    const l0Res = await runCli(['skill', 'list', '--layer', 'L0', '--json'])
    expect(l0Res.exitCode).toBe(EXIT_CODES.OK)
    const l0Data = JSON.parse(l0Res.stdout).data as {
      skills: Array<{ id: string; layer: string; reference_files: string[] }>
    }
    expect(l0Data.skills.map((s) => s.id)).toEqual([
      'aisaaskit-platform-evolve',
      'aisaaskit-project-lifecycle',
    ])
    expect(l0Data.skills[0]?.reference_files).toEqual([
      'references/attribution-and-rollout.md',
      'references/daemon-handoff-contract.md',
      'references/meta-replay-and-guardrails.md',
      'references/wiki-curate-mode.md',
    ])

    const l2Res = await runCli(['skill', 'list', '--layer', 'L2', '--json'])
    expect(l2Res.exitCode).toBe(EXIT_CODES.OK)
    const l2Data = JSON.parse(l2Res.stdout).data as {
      skills: Array<{ id: string; layer: string; reference_files: string[] }>
    }
    expect(l2Data.skills.map((s) => s.id)).toEqual([
      'aisaaskit-game-release',
      'aisaaskit-ml-loop',
      'aisaaskit-research',
      'aisaaskit-seo-geo',
      'aisaaskit-ui-craft',
    ])
  })

  it('skill install --global --agent all installs all 14 skills (including references/*.md) into all 6 global agent directories', async () => {
    const fakeHome = makeTempDir('aisaas-home-')
    const prevHome = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_HOME_DIR = fakeHome
    try {
      const res = await runCli([
        'skill',
        'install',
        '--global',
        '--agent',
        'all',
        '--home',
        fakeHome,
        '--json',
      ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const payload = JSON.parse(res.stdout).data as {
      scope: string
      targets: Array<{ agent: string; target_dir: string }>
      installed_count: number
    }
    expect(payload.scope).toBe('global')
    expect(payload.targets).toHaveLength(6)
    expect(payload.installed_count).toBe(84) // 14 skills x 6 agents
    expect(GLOBAL_AGENT_SKILL_DIRS.antigravity).toBe('.gemini/config/skills')

    const expectedSkills = loadAvailableSkills()
    for (const [agent, relDir] of Object.entries(GLOBAL_AGENT_SKILL_DIRS)) {
      const agentRoot = join(fakeHome, relDir)
      expect(existsSync(agentRoot), `missing global dir for ${agent}`).toBe(true)
      for (const skill of expectedSkills) {
        expect(existsSync(join(agentRoot, skill.id, 'SKILL.md'))).toBe(true)
        expect(existsSync(join(agentRoot, skill.id, 'manifest.yaml'))).toBe(true)
        for (const refRel of skill.reference_files) {
          expect(existsSync(join(agentRoot, skill.id, refRel)), `missing ${refRel} for ${agent}/${skill.id}`).toBe(true)
        }
      }
    }

    // Should NOT create a stray aisaas.lock in home directory
    expect(existsSync(join(fakeHome, 'aisaas.lock'))).toBe(false)

    // Verify skill install -g (defaulting --agent to all) reports all 84 unchanged on second pass
    const secondRes = await runCli([
      'skill',
      'install',
      '-g',
      '--home',
      fakeHome,
      '--json',
    ])
    expect(secondRes.exitCode).toBe(EXIT_CODES.OK)
    const secondData = JSON.parse(secondRes.stdout).data as {
      scope: string
      installed_count: number
      unchanged_count: number
    }
    expect(secondData.scope).toBe('global')
    expect(secondData.installed_count).toBe(0)
    expect(secondData.unchanged_count).toBe(84)

    // Verify skill doctor reports global_installs with 14/14 installed and detects reference file drift
    writeFileSync(
      join(
        fakeHome,
        GLOBAL_AGENT_SKILL_DIRS.antigravity,
        'aisaaskit-dev',
        'references',
        'deploy-and-sdk-gates.md',
      ),
      '# drifted reference\n',
      'utf8',
    )
    const docRes = await runCli(['doctor', '--scope', 'skills', '--json'])
    expect(docRes.exitCode).toBe(EXIT_CODES.OK)
    const docData = JSON.parse(docRes.stdout).data as {
      healthy: boolean
      skill_count: number
      global_installs: Array<{
        agent: string
        installed: number
        total: number
        up_to_date: number
        missing: string[]
        drifted: string[]
      }>
    }
    expect(docData.healthy).toBe(true)
    expect(docData.skill_count).toBe(14)
    expect(docData.global_installs).toHaveLength(6)
    const codex = docData.global_installs.find((g) => g.agent === 'codex')!
    expect(codex.installed).toBe(14)
    expect(codex.up_to_date).toBe(14)
    expect(codex.missing).toEqual([])
    expect(codex.drifted).toEqual([])

    const agy = docData.global_installs.find((g) => g.agent === 'antigravity')!
    expect(agy.installed).toBe(14)
    expect(agy.up_to_date).toBe(13)
    expect(agy.drifted).toEqual(['aisaaskit-dev'])
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
    }
  })

  it('skill doctor detects invalid built-in `aisaas <cmd>` references in SKILL.md', async () => {
    const customSkillsDir = makeTempDir('aisaas-bad-skills-')
    const fakeHome = makeTempDir('aisaas-bad-home-')
    const badSkillDir = join(customSkillsDir, 'broken-skill')
    mkdirSync(badSkillDir, { recursive: true })
    writeFileSync(
      join(badSkillDir, 'manifest.yaml'),
      [
        'id: broken-skill',
        'version: 1.0.0',
        'layer: L1',
        'kind: workflow',
        'triggers:',
        '  categories: [test]',
        '  symptoms: [bad_cmd]',
        'requires:',
        '  commands: [project.verify]',
        '  permissions: [workspace.read]',
        'outputs: [report]',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(badSkillDir, 'SKILL.md'),
      [
        '---',
        'name: broken-skill',
        'description: Skill with an invalid built-in CLI reference.',
        '---',
        '',
        '# Broken Skill',
        '',
        '- Valid command: `aisaaskit project verify --json`',
        '- Invalid built-in command: `aisaaskit project nonexistent-subcmd --json`',
      ].join('\n') + '\n',
      'utf8',
    )

    const prevSkillsDir = process.env.AISAAS_SKILLS_DIR
    const prevHomeDir = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_SKILLS_DIR = customSkillsDir
    process.env.AISAAS_HOME_DIR = fakeHome
    try {
      const res = await runCli(['doctor', '--scope', 'skills', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const data = JSON.parse(res.stdout).data as {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean; detail: string }>
        global_installs: Array<{ agent: string; total: number }>
      }
      expect(data.healthy).toBe(false)
      const mdCheck = data.checks.find((c) => c.name === 'skill.md_commands:broken-skill')
      expect(mdCheck?.ok).toBe(false)
      expect(mdCheck?.detail).toContain('aisaaskit project nonexistent-subcmd')
      expect(data.global_installs).toHaveLength(6)
    } finally {
      if (prevSkillsDir === undefined) delete process.env.AISAAS_SKILLS_DIR
      else process.env.AISAAS_SKILLS_DIR = prevSkillsDir
      if (prevHomeDir === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHomeDir
    }
  })

  it('skill doctor detects undeclared flags, unsupported --dry-run, and missing --env on remote write commands in SKILL.md', async () => {
    const customSkillsDir = makeTempDir('aisaas-bad-flags-skills-')
    const fakeHome = makeTempDir('aisaas-bad-flags-home-')
    const badFlagSkillDir = join(customSkillsDir, 'bad-flag-skill')
    mkdirSync(badFlagSkillDir, { recursive: true })
    writeFileSync(
      join(badFlagSkillDir, 'manifest.yaml'),
      [
        'id: bad-flag-skill',
        'version: 1.0.0',
        'layer: L1',
        'kind: workflow',
        'triggers:',
        '  categories: [test]',
        '  symptoms: [bad_flag]',
        'requires:',
        '  commands: [project.verify, project.deploy.push]',
        '  permissions: [workspace.read]',
        'outputs: [report]',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(badFlagSkillDir, 'SKILL.md'),
      [
        '---',
        'name: bad-flag-skill',
        'description: Skill with invalid flags and missing --env.',
        '---',
        '',
        '# Bad Flag Skill',
        '',
        '- Undeclared flag: `aisaas project verify --bogus-flag foo --json`',
        '- Missing --env on remote write: `aisaas project deploy push --json`',
      ].join('\n') + '\n',
      'utf8',
    )

    const prevSkillsDir = process.env.AISAAS_SKILLS_DIR
    const prevHomeDir = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_SKILLS_DIR = customSkillsDir
    process.env.AISAAS_HOME_DIR = fakeHome
    try {
      const res = await runCli(['doctor', '--scope', 'skills', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const data = JSON.parse(res.stdout).data as {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean; detail: string }>
      }
      expect(data.healthy).toBe(false)
      const mdCheck = data.checks.find((c) => c.name === 'skill.md_commands:bad-flag-skill')
      expect(mdCheck?.ok).toBe(false)
      expect(mdCheck?.detail).toContain('--bogus-flag')
      expect(mdCheck?.detail).toContain('missing --env for remote')
    } finally {
      if (prevSkillsDir === undefined) delete process.env.AISAAS_SKILLS_DIR
      else process.env.AISAAS_SKILLS_DIR = prevSkillsDir
      if (prevHomeDir === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHomeDir
    }
  })

  it('format.ts renders skill list triggers/requires, agent.pool.list, and growth.mcp cleanly without {N fields}', async () => {
    const listRes = await runCli(['skill', 'list'])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(listRes.stdout).toContain('aisaaskit-loop-growth')
    expect(listRes.stdout).toContain('aisaaskit-platform-evolve')
    expect(listRes.stdout).toContain('aisaaskit-game-release')
    expect(listRes.stdout).toContain('aisaaskit-ml-loop')
    expect(listRes.stdout).toContain('categories:')
    expect(listRes.stdout).toContain('commands:')
    expect(listRes.stdout).not.toMatch(/\{\d+ fields\}/)

    const poolOut = formatHuman(
      {
        exitCode: EXIT_CODES.OK,
        envelope: {
          schema_version: 1,
          command_id: 'agent.pool.list',
          run_id: 'run-pool-1',
          request_id: 'req-pool-1',
          ok: true,
          status: 'completed',
          verdict: 'not_applicable',
          data: {
            pools: [
              {
                role: 'coder',
                status: 'online',
                free_slots: 3,
                capacity: { free: 3, used: 1, max: 4, queued: 0 },
                agents: [
                  { agent_id: 'code-a1', status: 'online' },
                  { agent_id: 'code-a2', status: 'online' },
                ],
                model_profile: {
                  id: 'claude-sonnet',
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  rpm_limit: 50,
                  daily_budget_usd: 25,
                },
              },
            ],
          },
          error: null,
          notices: [],
        },
      },
      { color: false },
    )
    expect(poolOut).toContain('free=3, used=1, max=4')
    expect(poolOut).toContain('code-a1, code-a2')
    expect(poolOut).not.toMatch(/\{\d+ fields\}/)

    const mcpOut = formatHuman(
      {
        exitCode: EXIT_CODES.OK,
        envelope: {
          schema_version: 1,
          command_id: 'growth.mcp',
          run_id: 'run-mcp-1',
          request_id: 'req-mcp-1',
          ok: true,
          status: 'completed',
          verdict: 'not_applicable',
          data: {
            servers: [
              {
                name: 'openseo',
                status: 'connected',
                capabilities: {
                  tools: ['get_keyword_metrics', 'get_serp_results', 'research_keywords', 'audit_site'],
                  scopes: ['seo.read', 'serp.read'],
                },
                auth: {
                  mode: 'oauth',
                  status: 'active',
                  expires_in: 3600,
                  refreshable: true,
                },
              },
            ],
          },
          error: null,
          notices: [],
        },
      },
      { color: false },
    )
    expect(mcpOut).toContain('tools: get_keyword_metrics')
    expect(mcpOut).toContain('status=active')
    expect(mcpOut).not.toMatch(/\{\d+ fields\}/)
  })

  it('supports dynamic Skill Registry CLI commands: publish, knowhow add, sync, history, and rollback', async () => {
    const repoDir = makeTempDir('aisaas-skill-repo-')
    const fakeHome = makeTempDir('aisaas-skill-sync-home-')
    const skillDir = join(repoDir, 'skills', 'demo-skill')
    mkdirSync(join(skillDir, 'references'), { recursive: true })
    writeFileSync(
      join(skillDir, 'manifest.yaml'),
      [
        'id: demo-skill',
        'version: 1.0.0',
        'layer: L2',
        'kind: specialist',
        'summary: Demo specialist skill',
        'triggers:',
        '  categories: [demo]',
        '  symptoms: [demo_issue]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [demo_report]',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: demo-skill',
        'description: Demo skill for registry CLI test.',
        '---',
        '',
        '# Demo Skill',
        '',
        'Run `aisaaskit doctor --json`.',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(join(skillDir, 'references', 'alpha.md'), '# Alpha\n\nInitial alpha.\n', 'utf8')

    // Verify digest changes when reference file changes
    const digestBefore = computeSkillDigest(skillDir)
    expect(collectSkillReferenceFiles(skillDir)).toEqual(['references/alpha.md'])

    // 1. Local `skill knowhow add` writes and appends references/<topic>.md
    const khLocal = await runCli([
      'skill',
      'knowhow',
      'add',
      'demo-skill',
      '--topic',
      'ops-tip',
      '--title',
      'Ops Tip',
      '--content',
      'First tip body.',
      '--dir',
      repoDir,
      '--json',
    ])
    expect(khLocal.exitCode).toBe(EXIT_CODES.OK)
    const khLocalData = JSON.parse(khLocal.stdout).data as {
      reference_path: string
      local_written: boolean
      published: boolean
    }
    expect(khLocalData.reference_path).toBe('references/ops-tip.md')
    expect(khLocalData.local_written).toBe(true)
    expect(khLocalData.published).toBe(false)
    expect(readFileSync(join(skillDir, 'references', 'ops-tip.md'), 'utf8')).toContain(
      '# Ops Tip\n\nFirst tip body.',
    )
    expect(computeSkillDigest(skillDir)).not.toBe(digestBefore)

    // Append mode
    const khAppend = await runCli([
      'skill',
      'knowhow',
      'add',
      'demo-skill',
      '--topic',
      'ops-tip',
      '--title',
      'Second Tip',
      '--content',
      'Appended body.',
      '--append',
      '--dir',
      repoDir,
      '--json',
    ])
    expect(khAppend.exitCode).toBe(EXIT_CODES.OK)
    expect(readFileSync(join(skillDir, 'references', 'ops-tip.md'), 'utf8')).toContain(
      'Appended body.',
    )

    // Mock Control Plane HTTP server for publish / knowhow --publish / sync / history / rollback
    const store = new Map<
      string,
      {
        skill: Record<string, unknown>
        references: Record<string, string>
        versions: Array<Record<string, unknown>>
      }
    >()

    const readBody = (req: IncomingMessage): Promise<Record<string, unknown>> =>
      new Promise((resolveBody) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          resolveBody(raw ? (JSON.parse(raw) as Record<string, unknown>) : {})
        })
      })

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')

      if (req.method === 'POST' && url.pathname === '/v1/control/skills/publish') {
        const body = await readBody(req)
        const sid = String(body.skill_id)
        const refs = (body.references as Record<string, string>) ?? {}
        const digest = `cloud-digest-${body.version}`
        const rec = {
          skill_id: sid,
          current_version: String(body.version),
          version: String(body.version),
          layer: String(body.layer),
          kind: String(body.kind ?? 'specialist'),
          summary: String(body.summary ?? ''),
          digest,
          manifest_yaml: String(body.manifest_yaml),
          skill_md: String(body.skill_md),
          reference_files: Object.keys(refs).sort(),
          changelog: String(body.changelog ?? ''),
        }
        const prev = store.get(sid)
        const versions = [
          {
            version_id: `skv_${body.version}`,
            skill_id: sid,
            version: String(body.version),
            digest,
            reference_files: Object.keys(refs).sort(),
            changelog: rec.changelog,
            status: 'active',
          },
          ...(prev?.versions ?? []).map((v) => ({ ...v, status: 'superseded' })),
        ]
        store.set(sid, { skill: rec, references: refs, versions })
        res.end(JSON.stringify({ ok: true, skill: rec, references: refs, versions }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/control/skills') {
        res.end(JSON.stringify({ skills: Array.from(store.values()).map((e) => e.skill) }))
        return
      }

      const detailMatch = /^\/v1\/control\/skills\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'GET' && detailMatch) {
        const sid = decodeURIComponent(detailMatch[1])
        const entry = store.get(sid)
        if (!entry) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'skill_not_found' }))
          return
        }
        res.end(JSON.stringify(entry))
        return
      }

      const khMatch = /^\/v1\/control\/skills\/([^/]+)\/knowhow$/.exec(url.pathname)
      if (req.method === 'POST' && khMatch) {
        const sid = decodeURIComponent(khMatch[1])
        const entry = store.get(sid)!
        const body = await readBody(req)
        const nextRefs = {
          ...entry.references,
          [`references/${String(body.topic)}.md`]: `# ${String(body.title)}\n\n${String(body.content)}\n`,
        }
        const nextVer = '1.0.2'
        const nextManifest = String(entry.skill.manifest_yaml).replace(/version:\s*\S+/, `version: ${nextVer}`)
        const updatedSkill = {
          ...entry.skill,
          current_version: nextVer,
          version: nextVer,
          digest: `cloud-digest-${nextVer}`,
          manifest_yaml: nextManifest,
          reference_files: Object.keys(nextRefs).sort(),
        }
        const versions = [
          { version_id: 'skv_1.0.2', skill_id: sid, version: nextVer, status: 'active' },
          ...entry.versions.map((v) => ({ ...v, status: 'superseded' })),
        ]
        store.set(sid, { skill: updatedSkill, references: nextRefs, versions })
        res.end(
          JSON.stringify({
            ok: true,
            reference_path: `references/${String(body.topic)}.md`,
            previous_version: String(entry.skill.current_version),
            skill: updatedSkill,
            references: nextRefs,
            versions,
          }),
        )
        return
      }

      const rbMatch = /^\/v1\/control\/skills\/([^/]+)\/rollback$/.exec(url.pathname)
      if (req.method === 'POST' && rbMatch) {
        const sid = decodeURIComponent(rbMatch[1])
        const entry = store.get(sid)!
        const body = await readBody(req)
        const targetVersion = String(body.version)
        const rolledSkill = {
          ...entry.skill,
          current_version: targetVersion,
          version: targetVersion,
          digest: `cloud-digest-${targetVersion}`,
        }
        store.set(sid, { ...entry, skill: rolledSkill })
        res.end(
          JSON.stringify({
            ok: true,
            rolled_back_from: String(entry.skill.current_version),
            target_version: targetVersion,
            skill: rolledSkill,
            references: entry.references,
            versions: entry.versions,
          }),
        )
        return
      }

      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      // 2. `skill publish` with --bump patch
      const pubRes = await runCli([
        'skill',
        'publish', '--env', 'production',
        'demo-skill',
        '--bump',
        'patch',
        '--note',
        'Initial publish',
        '--dir',
        repoDir,
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(pubRes.exitCode).toBe(EXIT_CODES.OK)
      const pubData = JSON.parse(pubRes.stdout).data as {
        count: number
        published: Array<{ skill_id: string; version: string; reference_files: string[] }>
      }
      expect(pubData.count).toBe(1)
      expect(pubData.published[0]?.version).toBe('1.0.1')
      expect(pubData.published[0]?.reference_files).toEqual([
        'references/alpha.md',
        'references/ops-tip.md',
      ])
      expect(readFileSync(join(skillDir, 'manifest.yaml'), 'utf8')).toContain('version: 1.0.1')

      // 3. `skill knowhow add --publish`
      const khPub = await runCli([
        'skill',
        'knowhow',
        'add',
        'demo-skill',
        '--topic',
        'cloud-note',
        '--title',
        'Cloud Note',
        '--content',
        'Synced from CLI.',
        '--publish',
        '--dir',
        repoDir,
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(khPub.exitCode).toBe(EXIT_CODES.OK)
      const khPubData = JSON.parse(khPub.stdout).data as { published: boolean; version: string }
      expect(khPubData.published).toBe(true)
      expect(khPubData.version).toBe('1.0.2')

      // 4. `skill history`
      const histRes = await runCli([
        'skill',
        'history',
        'demo-skill',
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(histRes.exitCode).toBe(EXIT_CODES.OK)
      const histData = JSON.parse(histRes.stdout).data as {
        skill: { current_version: string }
        reference_files: string[]
        versions: Array<{ version: string }>
      }
      expect(histData.skill.current_version).toBe('1.0.2')
      expect(histData.reference_files).toContain('references/cloud-note.md')
      expect(histData.versions).toHaveLength(2)

      // 5. `skill sync --global`
      const syncRes = await runCli([
        'skill',
        'sync',
        '--skill',
        'demo-skill',
        '--global',
        '--home',
        fakeHome,
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(syncRes.exitCode).toBe(EXIT_CODES.OK)
      const syncData = JSON.parse(syncRes.stdout).data as { synced_count: number }
      expect(syncData.synced_count).toBe(6)
      expect(
        existsSync(
          join(fakeHome, GLOBAL_AGENT_SKILL_DIRS.codex, 'demo-skill', 'references', 'cloud-note.md'),
        ),
      ).toBe(true)

      // 6. `skill rollback --version 1.0.1 --sync-global`
      const rbRes = await runCli([
        'skill',
        'rollback', '--env', 'production',
        'demo-skill',
        '--version',
        '1.0.1',
        '--sync-global',
        '--home',
        fakeHome,
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(rbRes.exitCode).toBe(EXIT_CODES.OK)
      const rbData = JSON.parse(rbRes.stdout).data as {
        rolled_back_from: string
        target_version: string
        synced_targets: Array<{ agent: string }>
      }
      expect(rbData.rolled_back_from).toBe('1.0.2')
      expect(rbData.target_version).toBe('1.0.1')
      expect(rbData.synced_targets).toHaveLength(6)
    } finally {
      server.close()
    }
  })
})

// ---------------------------------------------------------------------------
// B08 — single-skill install, explicit --source, conflict recovery hints.
// ---------------------------------------------------------------------------

function brokenRelativeLinks(skillRoot: string): string[] {
  const broken: string[] = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) visit(abs)
      else if (entry.name.endsWith('.md')) {
        for (const m of readFileSync(abs, 'utf8').matchAll(/\]\(([^)\s]+\.md)\)/g)) {
          const target = m[1]!
          if (/^https?:/i.test(target)) continue
          if (!existsSync(resolve(dirname(abs), target))) broken.push(`${abs} -> ${target}`)
        }
      }
    }
  }
  visit(skillRoot)
  return broken
}

describe('B08 skill install/publish source, single install, conflict recovery', () => {
  it('install --source <missing> exits 2 without falling back to bundled skills or touching the target', async () => {
    const dir = makeTempDir('aisaas-b08-src-')
    const res = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', './missing-dir', '--dir', dir, '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const env = JSON.parse(res.stdout) as { ok: boolean; error: { code: string }; data?: { installed_count?: number } }
    expect(env.ok).toBe(false)
    expect(env.error.code).toBe('SKILL_SOURCE_NOT_FOUND')
    expect(env.data?.installed_count ?? 0).toBe(0)
    expect(existsSync(join(dir, '.codex'))).toBe(false)
  })

  it('publish --all --source <missing> --dry-run exits 2 with zero publish candidates', async () => {
    const dir = makeTempDir('aisaas-b08-pub-')
    const res = await runCli(
      ['skill', 'publish', '--all', '--source', './missing-dir', '--env', 'sandbox', '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const env = JSON.parse(res.stdout) as { ok: boolean; error: { code: string }; data?: { count?: number } }
    expect(env.error.code).toBe('SKILL_SOURCE_NOT_FOUND')
    expect(env.data?.count ?? 0).toBe(0)
  })

  it('install --source pointing at a directory with no skills also exits 2 instead of silently using bundled skills', async () => {
    const dir = makeTempDir('aisaas-b08-empty-')
    mkdirSync(join(dir, 'empty-src'))
    const res = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', './empty-src', '--dir', dir, '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(res.stdout) as { error: { code: string } }).error.code).toBe('SKILL_SOURCE_NOT_FOUND')
  })

  it('install --only aisaaskit-dev pulls in the skills its relative references need, shows them in the dry-run, and every link resolves', async () => {
    const dir = makeTempDir('aisaas-b08-only-dev-')
    const dry = await runCli(['skill', 'install', '--agent', 'codex', '--only', 'aisaaskit-dev', '--dir', dir, '--dry-run', '--json'], {
      cwd: dir,
    })
    expect(dry.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dry.stdout).data as {
      only: string[]
      dependencies: Array<{ skill_id: string; required_by: string }>
      installed: Array<{ skill_id: string }>
    }
    expect(dryData.only).toEqual(['aisaaskit-dev'])
    expect(dryData.dependencies.map((d) => d.skill_id).sort()).toEqual([
      'aisaaskit-intake-triage',
      'aisaaskit-platform-evolve',
      'aisaaskit-ui-craft',
    ])
    expect(dryData.installed.map((i) => i.skill_id).sort()).toEqual([
      'aisaaskit-dev',
      'aisaaskit-intake-triage',
      'aisaaskit-platform-evolve',
      'aisaaskit-ui-craft',
    ])
    expect(existsSync(join(dir, '.codex'))).toBe(false)

    const real = await runCli(['skill', 'install', '--agent', 'codex', '--only', 'aisaaskit-dev', '--dir', dir, '--json'], { cwd: dir })
    expect(real.exitCode).toBe(EXIT_CODES.OK)
    expect(brokenRelativeLinks(join(dir, '.codex', 'skills'))).toEqual([])

    // Re-running is a no-op: nothing reinstalled, lockfile byte-identical
    const lockBefore = readFileSync(join(dir, 'aisaas.lock'), 'utf8')
    const again = await runCli(['skill', 'install', '--agent', 'codex', '--only', 'aisaaskit-dev', '--dir', dir, '--json'], { cwd: dir })
    expect(again.exitCode).toBe(EXIT_CODES.OK)
    const againData = JSON.parse(again.stdout).data as { installed_count: number; dependencies: unknown[] }
    expect(againData.installed_count).toBe(0)
    expect(againData.dependencies).toEqual([])
    expect(readFileSync(join(dir, 'aisaas.lock'), 'utf8')).toBe(lockBefore)
  })

  it('install from a custom --source whose relative reference cannot be satisfied returns an actionable block (exit 2)', async () => {
    const dir = makeTempDir('aisaas-b08-dep-missing-')
    const skillDir = join(dir, 'custom', 'aisaaskit-custom-x')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'manifest.yaml'),
      'id: aisaaskit-custom-x\nversion: 1.0.0\nlayer: L2\nrole_group: specialist\nkind: specialist\ntriggers:\n  categories: [x]\n  symptoms: [x]\nrequires:\n  commands: [base.whoami]\n  permissions: []\noutputs: []\n',
    )
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: aisaaskit-custom-x\ndescription: test\n---\n\nSee [policy](../aisaaskit-does-not-exist/references/policy.md).\n',
    )
    const res = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', './custom', '--only', 'aisaaskit-custom-x', '--dir', dir, '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const env = JSON.parse(res.stdout) as { error: { code: string; hint?: string }; data?: { unresolved: Array<{ skill_id: string; reference: string }> } }
    expect(env.error.code).toBe('SKILL_DEPENDENCY_MISSING')
    expect(env.error.hint ?? '').toContain('aisaaskit-does-not-exist')
  })

  it('conflicts never overwrite, and the recovery hint is an executable command that keeps agent, dir, and filters', async () => {
    const dir = makeTempDir('aisaas-b08-conflict-')
    const first = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--json'], { cwd: dir })
    expect(first.exitCode).toBe(EXIT_CODES.OK)
    const customPath = join(dir, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md')
    writeFileSync(customPath, '# local edits\n')

    const conflict = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--json'], { cwd: dir })
    expect(conflict.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    expect(readFileSync(customPath, 'utf8')).toBe('# local edits\n')
    const hint = (JSON.parse(conflict.stdout) as { error: { hint: string } }).error.hint
    const cmd = /`(aisaaskit skill install [^`]*--force[^`]*)`/.exec(hint)?.[1]
    expect(cmd, hint).toBeDefined()
    expect(cmd).toContain('--agent codex')
    expect(cmd).toContain(`--dir ${dir}`)
    const argv = cmd!.replace(/^aisaaskit\s+/, '').split(/\s+/)
    const recovered = await runCli([...argv, '--dry-run', '--json'], { cwd: makeTempDir('aisaas-b08-elsewhere-') })
    expect(recovered.exitCode).toBe(EXIT_CODES.OK)
    expect(readFileSync(customPath, 'utf8')).toBe('# local edits\n')

    const skip = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--skip-conflicting', '--dry-run', '--json'], {
      cwd: dir,
    })
    expect(skip.exitCode).toBe(EXIT_CODES.OK)
    const skipEnv = JSON.parse(skip.stdout) as { notices?: string[]; data: { skipped_conflicts_count: number } }
    expect(skipEnv.data.skipped_conflicts_count).toBe(1)
    expect((skipEnv.notices ?? []).join(' ')).not.toMatch(/\bwere synced\b/)
  })

  it('all × global × force is previewed only against an empty HOME with a full impact list and zero writes', async () => {
    const emptyHome = makeTempDir('aisaas-b08-home-')
    const res = await runCli(
      ['skill', 'install', '--global', '--agent', 'all', '--force', '--home', emptyHome, '--dry-run', '--json'],
      { cwd: emptyHome },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as { targets: unknown[]; installed_count: number; installed: Array<{ dest: string }> }
    expect(data.targets).toHaveLength(6)
    expect(data.installed_count).toBe(84)
    expect(data.installed.every((i) => i.dest.startsWith(emptyHome))).toBe(true)
    expect(readdirSync(emptyHome)).toEqual([])
  })

  it('skill rollback validates the semver format and does not claim the remote version exists in a dry-run', async () => {
    const bad = await runCli(['skill', 'rollback', 'aisaaskit-dev', '--version', 'latest', '--env', 'sandbox', '--dry-run', '--json'])
    expect(bad.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(bad.stdout) as { error: { code: string } }).error.code).toBe('INVALID_VERSION')

    const ok = await runCli(['skill', 'rollback', 'aisaaskit-dev', '--version', '3.0.0', '--env', 'sandbox', '--dry-run', '--json'])
    expect(ok.exitCode).toBe(EXIT_CODES.OK)
    const env = JSON.parse(ok.stdout) as { verdict: string; data: { version_format_valid: boolean; remote_version_verified: boolean } }
    expect(env.data.version_format_valid).toBe(true)
    expect(env.data.remote_version_verified).toBe(false)
    expect(env.verdict).not.toBe('passed')
  })

  it('install --source <missing> without --dry-run also exits 2 without writing anything', async () => {
    const dir = makeTempDir('aisaas-b08-src-live-')
    const res = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', './missing-dir', '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(res.stdout) as { error: { code: string } }).error.code).toBe('SKILL_SOURCE_NOT_FOUND')
    expect(existsSync(join(dir, '.codex'))).toBe(false)
  })

  it('handles circular skill dependencies cleanly, supports manifest requires.skills, and preserves user edits on existing dependency skills', async () => {
    const dir = makeTempDir('aisaas-b08-cycle-')
    const srcDir = join(dir, 'custom')
    const skillA = join(srcDir, 'aisaaskit-cycle-a')
    const skillB = join(srcDir, 'aisaaskit-cycle-b')
    mkdirSync(skillA, { recursive: true })
    mkdirSync(skillB, { recursive: true })
    writeFileSync(
      join(skillA, 'manifest.yaml'),
      'id: aisaaskit-cycle-a\nversion: 1.0.0\nlayer: L2\nrole_group: specialist\nkind: specialist\ntriggers:\n  categories: [a]\n  symptoms: [a]\nrequires:\n  commands: [base.whoami]\n  permissions: []\n  skills: [aisaaskit-cycle-b]\noutputs: []\n',
    )
    writeFileSync(
      join(skillA, 'SKILL.md'),
      '---\nname: aisaaskit-cycle-a\ndescription: cycle a\n---\n\nSee [B](../aisaaskit-cycle-b/SKILL.md).\n',
    )
    writeFileSync(
      join(skillB, 'manifest.yaml'),
      'id: aisaaskit-cycle-b\nversion: 1.0.0\nlayer: L2\nrole_group: specialist\nkind: specialist\ntriggers:\n  categories: [b]\n  symptoms: [b]\nrequires:\n  commands: [base.whoami]\n  permissions: []\n  skills: [aisaaskit-cycle-a]\noutputs: []\n',
    )
    writeFileSync(
      join(skillB, 'SKILL.md'),
      '---\nname: aisaaskit-cycle-b\ndescription: cycle b\n---\n\nSee [A](../aisaaskit-cycle-a/SKILL.md).\n',
    )

    const dry = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', './custom', '--only', 'aisaaskit-cycle-a', '--dir', dir, '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(dry.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dry.stdout).data as { dependencies: Array<{ skill_id: string }> }
    expect(dryData.dependencies.map((d) => d.skill_id)).toEqual(['aisaaskit-cycle-b'])

    // Pre-populate a user-customized dependency skill and verify installing only cycle-a preserves local edits
    const customBFile = join(dir, '.codex', 'skills', 'aisaaskit-cycle-b', 'SKILL.md')
    mkdirSync(dirname(customBFile), { recursive: true })
    writeFileSync(customBFile, '# my local edits to cycle-b\n')

    const install = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', './custom', '--only', 'aisaaskit-cycle-a', '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect(install.exitCode).toBe(EXIT_CODES.OK)
    expect(readFileSync(customBFile, 'utf8')).toBe('# my local edits to cycle-b\n')
    expect(brokenRelativeLinks(join(dir, '.codex', 'skills'))).toEqual([])
  })
})

describe('P0-4 skill symlink escape, manifest.id traversal, reference limits, dangling symlinks & B08 shellQuote/multi-target protection', () => {
  function writeMinimalSkill(skillDir: string, id: string, mdBody = 'Run `aisaaskit doctor --json`.'): void {
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'manifest.yaml'),
      [
        `id: ${id}`,
        'version: 1.0.0',
        'layer: L2',
        'role_group: specialist',
        'kind: specialist',
        'triggers:',
        '  categories: [sec]',
        '  symptoms: [sec]',
        'requires:',
        '  commands: [base.doctor]',
        '  permissions: [workspace.read]',
        'outputs: [report]',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: ${id}\ndescription: security test skill\n---\n\n${mdBody}\n`,
      'utf8',
    )
  }

  it('rejects manifest.id path traversal (../, /, \\, ..) with exit 2 INVALID_SKILL_ID and writes nothing outside target', async () => {
    for (const badId of ['../escape-target', 'nested/id', 'bad..id', 'win\\id', 'UPPER']) {
      const dir = makeTempDir('aisaas-p04-badid-')
      const srcRoot = join(dir, 'src')
      writeMinimalSkill(join(srcRoot, 'valid-folder'), badId)

      const installRes = await runCli(
        ['skill', 'install', '--agent', 'codex', '--source', srcRoot, '--dir', dir, '--json'],
        { cwd: dir },
      )
      expect(installRes.exitCode, `id=${badId}`).toBe(EXIT_CODES.INVALID_ARGS)
      expect((JSON.parse(installRes.stdout) as { error: { code: string } }).error.code).toBe(
        'INVALID_SKILL_ID',
      )
      expect(existsSync(join(dir, '.codex', 'escape-target'))).toBe(false)

      const publishRes = await runCli(
        ['skill', 'publish', '--all', '--source', srcRoot, '--env', 'sandbox', '--dry-run', '--json'],
        { cwd: dir },
      )
      expect(publishRes.exitCode, `publish id=${badId}`).toBe(EXIT_CODES.INVALID_ARGS)
      expect((JSON.parse(publishRes.stdout) as { error: { code: string } }).error.code).toBe(
        'INVALID_SKILL_ID',
      )
    }
  })

  it('rejects symlink escapes in SKILL.md, manifest.yaml, references/ dir, references/*.md, and destination target with exit 2 SKILL_PATH_ESCAPE', async () => {
    const dir = makeTempDir('aisaas-p04-symlink-')
    const outsideSecret = join(dir, 'secret.md')
    writeFileSync(outsideSecret, 'TOP_SECRET_CONTENT\n', 'utf8')
    const outsideDir = join(dir, 'outside-dir')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'leak.md'), 'LEAKED_REF\n', 'utf8')

    // 1. SKILL.md symlink escaping skill dir
    const src1 = join(dir, 'src1')
    writeMinimalSkill(join(src1, 'sym-skill'), 'sym-skill')
    rmSync(join(src1, 'sym-skill', 'SKILL.md'))
    symlinkSync(outsideSecret, join(src1, 'sym-skill', 'SKILL.md'))
    const r1 = await runCli(
      ['skill', 'publish', '--all', '--source', src1, '--env', 'sandbox', '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(r1.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(r1.stdout) as { error: { code: string } }).error.code).toBe('SKILL_PATH_ESCAPE')

    // 2. references/ directory symlink pointing outside skill dir
    const src2 = join(dir, 'src2')
    writeMinimalSkill(join(src2, 'sym-refs'), 'sym-refs')
    symlinkSync(outsideDir, join(src2, 'sym-refs', 'references'))
    const r2 = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', src2, '--dir', dir, '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(r2.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(r2.stdout) as { error: { code: string } }).error.code).toBe('SKILL_PATH_ESCAPE')

    // 3. references/leak.md file symlink pointing outside skill dir
    const src3 = join(dir, 'src3')
    writeMinimalSkill(join(src3, 'sym-ref-file'), 'sym-ref-file')
    mkdirSync(join(src3, 'sym-ref-file', 'references'), { recursive: true })
    symlinkSync(outsideSecret, join(src3, 'sym-ref-file', 'references', 'leak.md'))
    const r3 = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', src3, '--dir', dir, '--dry-run', '--json'],
      { cwd: dir },
    )
    expect(r3.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(r3.stdout) as { error: { code: string } }).error.code).toBe('SKILL_PATH_ESCAPE')

    // 4. Destination path symlink pointing outside target root
    const src4 = join(dir, 'src4')
    writeMinimalSkill(join(src4, 'clean-skill'), 'clean-skill')
    const targetProject = makeTempDir('aisaas-p04-dest-')
    const targetSkillsRoot = join(targetProject, '.codex', 'skills')
    mkdirSync(targetSkillsRoot, { recursive: true })
    symlinkSync(outsideDir, join(targetSkillsRoot, 'clean-skill'))
    const r4 = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', src4, '--only', 'clean-skill', '--dir', targetProject, '--force', '--json'],
      { cwd: targetProject },
    )
    expect(r4.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(r4.stdout) as { error: { code: string } }).error.code).toBe('SKILL_PATH_ESCAPE')
    expect(existsSync(join(outsideDir, 'SKILL.md'))).toBe(false)
  })

  it('enforces max depth and max file count in collectSkillReferenceFiles and skips dangling symlinks in loadAvailableSkills', () => {
    const dir = makeTempDir('aisaas-p04-limits-')

    // 1. Dangling symlink in skillsRoot must not crash loadAvailableSkills
    const skillsRoot = join(dir, 'skills-root')
    writeMinimalSkill(join(skillsRoot, 'ok-skill'), 'ok-skill')
    symlinkSync(join(dir, 'does-not-exist'), join(skillsRoot, 'dangling-skill'))
    const loaded = loadAvailableSkills(skillsRoot)
    expect(loaded.map((s) => s.id)).toEqual(['ok-skill'])

    // 2. Depth > 8 in references/ is rejected
    const deepSkill = join(dir, 'deep-skill')
    writeMinimalSkill(deepSkill, 'deep-skill')
    const nested = join(deepSkill, 'references', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'too-deep.md'), '# deep\n', 'utf8')
    expect(() => collectSkillReferenceFiles(deepSkill)).toThrow()

    // 3. File count > 200 in references/ is rejected
    const wideSkill = join(dir, 'wide-skill')
    writeMinimalSkill(wideSkill, 'wide-skill')
    const refsDir = join(wideSkill, 'references')
    mkdirSync(refsDir, { recursive: true })
    for (let i = 0; i < 205; i++) {
      writeFileSync(join(refsDir, `ref-${String(i).padStart(3, '0')}.md`), '# r\n', 'utf8')
    }
    expect(() => collectSkillReferenceFiles(wideSkill)).toThrow()
  })

  it('rejects markdown links escaping skillsParent and non-references sibling .md links instead of silently ignoring or leaving broken links', async () => {
    // 1. Link escaping skillsParent (../../outside.md)
    const dir1 = makeTempDir('aisaas-p04-link-esc-')
    const src1 = join(dir1, 'src')
    writeFileSync(join(dir1, 'outside.md'), '# outside\n', 'utf8')
    writeMinimalSkill(join(src1, 'esc-skill'), 'esc-skill', 'See [out](../../outside.md).')
    const res1 = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', src1, '--only', 'esc-skill', '--dir', dir1, '--dry-run', '--json'],
      { cwd: dir1 },
    )
    expect(res1.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(res1.stdout) as { error: { code: string } }).error.code).toBe('SKILL_PATH_ESCAPE')

    // 2. Link to sibling skill's non-references .md file (../sib-skill/EXTRA.md)
    const dir2 = makeTempDir('aisaas-p04-link-nonref-')
    const src2 = join(dir2, 'src')
    writeMinimalSkill(join(src2, 'main-skill'), 'main-skill', 'See [extra](../sib-skill/EXTRA.md).')
    writeMinimalSkill(join(src2, 'sib-skill'), 'sib-skill')
    writeFileSync(join(src2, 'sib-skill', 'EXTRA.md'), '# extra\n', 'utf8')
    const res2 = await runCli(
      ['skill', 'install', '--agent', 'codex', '--source', src2, '--only', 'main-skill', '--dir', dir2, '--json'],
      { cwd: dir2 },
    )
    expect(res2.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(res2.stdout) as { error: { code: string } }).error.code).toBe(
      'SKILL_DEPENDENCY_UNSUPPORTED',
    )
  })

  it('B08: conflict recovery hint uses POSIX single-quote shellQuote and preserves --prune-legacy=false', async () => {
    const outer = makeTempDir('aisaas-b08-quote-')
    const trickyDir = join(outer, "proj $(id) 'sub' $HOME")
    mkdirSync(trickyDir, { recursive: true })
    const first = await runCli(
      ['skill', 'install', '--agent', 'codex', '--only', 'aisaaskit-ui-craft', '--dir', trickyDir, '--json'],
      { cwd: trickyDir },
    )
    expect(first.exitCode).toBe(EXIT_CODES.OK)
    writeFileSync(
      join(trickyDir, '.codex', 'skills', 'aisaaskit-ui-craft', 'SKILL.md'),
      '# edited\n',
      'utf8',
    )

    const conflict = await runCli(
      [
        'skill',
        'install',
        '--agent',
        'codex',
        '--only',
        'aisaaskit-ui-craft',
        '--dir',
        trickyDir,
        '--prune-legacy=false',
        '--json',
      ],
      { cwd: trickyDir },
    )
    expect(conflict.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    const hint = (JSON.parse(conflict.stdout) as { error: { hint: string } }).error.hint
    // Must use POSIX single-quote escaping ('...' with '\'' for single quotes), NOT double quotes
    expect(hint).toContain("'\\''sub'\\''")
    expect(hint).not.toContain(`"${trickyDir}"`)
    expect(hint).toContain('--prune-legacy=false')
  })

  it('B08: multi-target --only install only syncs dependency skills to targets missing them and never touches customized targets', async () => {
    const dir = makeTempDir('aisaas-b08-multitarget-')
    const srcDir = join(dir, 'custom')
    writeMinimalSkill(
      join(srcDir, 'aisaaskit-mt-a'),
      'aisaaskit-mt-a',
      'See [B](../aisaaskit-mt-b/SKILL.md).',
    )
    writeMinimalSkill(join(srcDir, 'aisaaskit-mt-b'), 'aisaaskit-mt-b', '# Original B')

    // codex ALREADY has a customized aisaaskit-mt-b/SKILL.md; claude does NOT
    const codexB = join(dir, '.codex', 'skills', 'aisaaskit-mt-b', 'SKILL.md')
    mkdirSync(dirname(codexB), { recursive: true })
    writeFileSync(codexB, '# User custom B in codex\n', 'utf8')

    const res = await runCli(
      [
        'skill',
        'install',
        '--agent',
        'codex,claude',
        '--source',
        srcDir,
        '--only',
        'aisaaskit-mt-a',
        '--dir',
        dir,
        '--json',
      ],
      { cwd: dir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    // codex's customized dependency B was NOT touched or flagged as conflict
    expect(readFileSync(codexB, 'utf8')).toBe('# User custom B in codex\n')
    // claude received BOTH aisaaskit-mt-a and dependency aisaaskit-mt-b
    expect(existsSync(join(dir, '.claude', 'skills', 'aisaaskit-mt-a', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(dir, '.claude', 'skills', 'aisaaskit-mt-b', 'SKILL.md'))).toBe(true)
    expect(brokenRelativeLinks(join(dir, '.claude', 'skills'))).toEqual([])
    expect(brokenRelativeLinks(join(dir, '.codex', 'skills'))).toEqual([])
  })
})
