import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { formatHuman } from '../core/format.js'
import { runCli } from '../index.js'
import {
  collectSkillReferenceFiles,
  computeSkillDigest,
  GLOBAL_AGENT_SKILL_DIRS,
  loadAvailableSkills,
} from '../services/skill.js'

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

describe('AISaaS skills overhaul (L1-L4, --global, skill doctor) and format.ts readability', () => {
  it('loads all 14 unified layered skills across L1-L4 with valid manifest.yaml, SKILL.md, and Level 3 references/', async () => {
    const skills = loadAvailableSkills()
    const ids = skills.map((s) => s.id).sort()
    expect(ids).toEqual([
      'aisaaskit-app-walkthrough',
      'aisaaskit-competitor-research',
      'aisaaskit-dev',
      'aisaaskit-game-release',
      'aisaaskit-intake-triage',
      'aisaaskit-ml-loop',
      'aisaaskit-site-discovery',
      'aisaaskit-topic-research',
      'aisaaskit-ui-craft',
      'seo-geo-component-guard',
      'wf-meta-skill-workflow-evolve',
      'wf-saas-growth-conversion',
      'wf-saas-qa-repair',
      'wf-sdk-cli-qa-repair',
    ])

    const uiCraft = skills.find((s) => s.id === 'aisaaskit-ui-craft')
    expect(uiCraft?.layer).toBe('L2')
    expect(uiCraft?.reference_files).toEqual([
      'references/layout-archetypes-and-anti-slop.md',
    ])

    const uiResolve = await runCli(['skill', 'resolve', '--category', 'ui', '--json'])
    expect(uiResolve.exitCode).toBe(EXIT_CODES.OK)
    const uiMatched = (JSON.parse(uiResolve.stdout).data as { matched: Array<{ id: string }> }).matched
    expect(uiMatched.map((m) => m.id)).toContain('aisaaskit-ui-craft')

    const layers = new Set(skills.map((s) => s.layer))
    expect(layers).toEqual(new Set(['L1', 'L2', 'L3', 'L4']))

    // Filter by L3 and L4 via CLI
    const l3Res = await runCli(['skill', 'list', '--layer', 'L3', '--json'])
    expect(l3Res.exitCode).toBe(EXIT_CODES.OK)
    const l3Data = JSON.parse(l3Res.stdout).data as {
      skills: Array<{ id: string; layer: string; reference_files: string[] }>
    }
    expect(l3Data.skills.map((s) => s.id)).toEqual(['wf-saas-growth-conversion'])
    expect(l3Data.skills[0]?.reference_files).toEqual([
      'references/growth-ops-and-funnel.md',
      'references/site-profiles-index.md',
    ])

    const l4Res = await runCli(['skill', 'list', '--layer', 'L4', '--json'])
    expect(l4Res.exitCode).toBe(EXIT_CODES.OK)
    const l4Data = JSON.parse(l4Res.stdout).data as {
      skills: Array<{ id: string; layer: string; reference_files: string[] }>
    }
    expect(l4Data.skills.map((s) => s.id)).toEqual(['wf-meta-skill-workflow-evolve'])
    expect(l4Data.skills[0]?.reference_files).toEqual(['references/replay-and-promotion.md'])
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
        'layer: L4',
        'kind: workflow',
        'triggers:',
        '  categories: [test]',
        '  symptoms: [bad_cmd]',
        'requires:',
        '  commands: [app.verify]',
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
        'layer: L4',
        'kind: workflow',
        'triggers:',
        '  categories: [test]',
        '  symptoms: [bad_flag]',
        'requires:',
        '  commands: [app.verify, deploy.push]',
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
        '- Missing --env on remote write: `aisaas deploy push --json`',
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
    expect(listRes.stdout).toContain('wf-saas-growth-conversion')
    expect(listRes.stdout).toContain('wf-meta-skill-workflow-evolve')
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
        'publish',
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
        'rollback',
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
