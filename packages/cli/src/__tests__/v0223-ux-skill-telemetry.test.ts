import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  createCliRuntime,
  runCli,
  SAFE_COMMAND_ALIASES,
  suggestClosestCommands,
} from '../index.js'
import { resolveMonorepoRoot } from '../core/constants.js'
import { shouldSkipGlobalLogAppend } from '../core/telemetry.js'
import { loadAvailableSkills } from '../services/essentials/skill.js'

const tempDirs: string[] = []
const originalEnv = {
  AISAAS_HOME_DIR: process.env.AISAAS_HOME_DIR,
  AISAAS_DISABLE_GLOBAL_LOGS: process.env.AISAAS_DISABLE_GLOBAL_LOGS,
  AISAAS_FORCE_GLOBAL_LOGS: process.env.AISAAS_FORCE_GLOBAL_LOGS,
  VITEST: process.env.VITEST,
  NODE_ENV: process.env.NODE_ENV,
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function restoreEnvKey(key: keyof typeof originalEnv): void {
  const val = originalEnv[key]
  if (val === undefined) delete process.env[key]
  else process.env[key] = val
}

afterEach(() => {
  restoreEnvKey('AISAAS_HOME_DIR')
  restoreEnvKey('AISAAS_DISABLE_GLOBAL_LOGS')
  restoreEnvKey('AISAAS_FORCE_GLOBAL_LOGS')
  restoreEnvKey('VITEST')
  restoreEnvKey('NODE_ENV')
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.23 P1 UX, Skill Install, and Telemetry Guard fixes', () => {
  describe('1. Command Discovery ("Did you mean?") & Safe Aliases', () => {
    it('every SAFE_COMMAND_ALIASES target resolves to a real registered command or resource prefix', () => {
      const { registry } = createCliRuntime({
        cwd: process.cwd(),
        pluginDirs: [resolve(resolveMonorepoRoot(), 'plugins', 'patrol')],
      })
      const allCommands = registry.listAll()
      for (const alias of SAFE_COMMAND_ALIASES) {
        const direct = registry.getByPath(alias.to)
        const prefixMatch = allCommands.some(
          (c) =>
            c.spec.path.length >= alias.to.length &&
            alias.to.every((seg, idx) => c.spec.path[idx] === seg),
        )
        expect(
          Boolean(direct) || prefixMatch,
          `Safe alias "${alias.from.join(' ')}" -> "${alias.to.join(' ')}" must point to an existing command or sub-resource prefix`,
        ).toBe(true)
      }
    })

    it('returns suggestions and "Did you mean:" on UNKNOWN_COMMAND for retired "growth seo performance" and typos like "app shw"', async () => {
      // Retired command `growth seo performance`: preserves v2 migration hint + adds suggestions
      const seoPerf = await runCli([
        'growth',
        'seo',
        'performance',
        '--project',
        'demo',
        '--json',
      ])
      expect(seoPerf.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const seoPerfEnv = JSON.parse(seoPerf.stdout) as {
        error: { code: string; hint: string }
        data: { attempted: string; suggestions: string[] }
      }
      expect(seoPerfEnv.error.code).toBe('UNKNOWN_COMMAND')
      expect(seoPerfEnv.error.hint).toContain('aisaaskit growth seo --project <id>')
      expect(seoPerfEnv.error.hint).toContain('Did you mean:')
      expect(seoPerfEnv.data.suggestions.length).toBeGreaterThan(0)
      expect(seoPerfEnv.data.suggestions.length).toBeLessThanOrEqual(3)
      expect(seoPerfEnv.data.suggestions[0]).toBe('growth seo')

      // Typo `project lst`: returns top-3 suggestions and Did you mean hint
      const appShw = await runCli(['project', 'lst', '--json'])
      expect(appShw.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const appShwEnv = JSON.parse(appShw.stdout) as {
        error: { code: string; hint: string }
        data: { attempted: string; suggestions: string[] }
      }
      expect(appShwEnv.error.code).toBe('UNKNOWN_COMMAND')
      expect(appShwEnv.data.attempted).toBe('project lst')
      expect(appShwEnv.data.suggestions.length).toBeGreaterThan(0)
      expect(appShwEnv.data.suggestions.length).toBeLessThanOrEqual(3)
      expect(appShwEnv.data.suggestions).toContain('project list')
      expect(appShwEnv.error.hint).toContain('Did you mean:')
      expect(appShwEnv.error.hint).toContain('`aisaaskit project list`')

      // Typo `skill instal` / `platform skill instal` suggests `skill install` first
      const { registry } = createCliRuntime()
      expect(suggestClosestCommands(registry, ['skill', 'instal'])[0]).toBe('skill install')
      expect(suggestClosestCommands(registry, ['platform', 'skill', 'instal'])[0]).toBe(
        'skill install',
      )

      // Completely unrelated gibberish returns empty suggestions and fallback help hint
      const gibberish = await runCli(['zzzzzzzzz', '--json'])
      expect(gibberish.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const gibberishEnv = JSON.parse(gibberish.stdout) as {
        error: { code: string; hint: string }
        data: { suggestions: string[] }
      }
      expect(gibberishEnv.error.code).toBe('UNKNOWN_COMMAND')
      expect(gibberishEnv.data.suggestions).toEqual([])
      expect(gibberishEnv.error.hint).toContain('aisaaskit --help')
    })

    it('resolves safe natural aliases like "project.show" -> "project.inspect" and "skill ls" -> "skill list"', async () => {
      const projectDir = makeTempDir('aisaas-alias-app-')
      mkdirSync(join(projectDir, '.aisaas'), { recursive: true })
      writeFileSync(
        join(projectDir, '.aisaas', 'profile.yaml'),
        'project_id: alias-demo\ntemplate: tool-first\n',
        'utf8',
      )
      writeFileSync(
        join(projectDir, 'aisaas.config.ts'),
        "export default { projectId: 'alias-demo' }\n",
        'utf8',
      )

      const showRes = await runCli(['project', 'show', '--dir', projectDir, '--json'], {
        cwd: projectDir,
      })
      expect(showRes.exitCode).toBe(EXIT_CODES.OK)
      const showEnv = JSON.parse(showRes.stdout) as {
        command_id: string
        data: { project_id: string }
      }
      expect(showEnv.command_id).toBe('project.inspect')
      expect(showEnv.data.project_id).toBe('alias-demo')

      // Positional app id on `app show <id>` binds to --project and resolves linked local_dir
      const fakeHome = makeTempDir('aisaas-alias-home-')
      mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
      writeFileSync(
        join(fakeHome, '.config', 'aisaas', 'apps.json'),
        JSON.stringify({
          schema_version: 1,
          apps: {
            'alias-demo': { app_id: 'alias-demo', local_dir: projectDir },
          },
        }),
        'utf8',
      )
      process.env.AISAAS_HOME_DIR = fakeHome
      const outsideDir = makeTempDir('aisaas-alias-outside-')
      const posShowRes = await runCli(['project', 'show', 'alias-demo', '--json'], {
        cwd: outsideDir,
      })
      expect(posShowRes.exitCode).toBe(EXIT_CODES.OK)
      const posShowEnv = JSON.parse(posShowRes.stdout) as {
        command_id: string
        data: { project_id: string; app_id: string }
      }
      expect(posShowEnv.command_id).toBe('project.inspect')
      expect(posShowEnv.data.project_id).toBe('alias-demo')

      // `skill ls` -> `skill.list`
      const skillLs = await runCli(['skill', 'ls', '--json'])
      expect(skillLs.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(skillLs.stdout).command_id).toBe('skill.list')
    })
  })

  describe('2. skill.install conflict breakdown & --only <skills>', () => {
    it('reports conflicts_by_skill, conflicting_skills, and actionable hint (capped at 6 skills) on SKILL_SETUP_CONFLICT', async () => {
      const dir = makeTempDir('aisaas-skill-conflict-')
      const initial = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--json'])
      expect(initial.exitCode).toBe(EXIT_CODES.OK)

      const allSkills = loadAvailableSkills().map((s) => s.id).sort()
      expect(allSkills.length).toBeGreaterThanOrEqual(7)

      // Customize 7 skills so we exercise both conflicts_by_skill and the 6-skill hint cap
      const customized = allSkills.slice(0, 7)
      for (const skillId of customized) {
        writeFileSync(
          join(dir, '.codex', 'skills', skillId, 'SKILL.md'),
          `# Local edit for ${skillId}\n`,
          'utf8',
        )
      }

      const conflictRes = await runCli([
        'skill',
        'install',
        '--agent',
        'codex',
        '--dir',
        dir,
        '--json',
      ])
      expect(conflictRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      const env = JSON.parse(conflictRes.stdout) as {
        error: { code: string; hint: string }
        data: {
          conflicting_skills: string[]
          conflicts_by_skill: Record<string, string[]>
          conflicts: Array<{ skill_id: string; file: string }>
        }
      }
      expect(env.error.code).toBe('SKILL_SETUP_CONFLICT')
      expect(env.data.conflicting_skills).toEqual(customized)
      expect(Object.keys(env.data.conflicts_by_skill).sort()).toEqual(customized)
      expect(env.data.conflicts_by_skill[customized[0]]).toEqual([
        `.codex/skills/${customized[0]}/SKILL.md`,
      ])
      expect(env.error.hint).toContain(customized[0])
      expect(env.error.hint).toContain('(+1 more; 7 total)')
      expect(env.error.hint).toContain('--only')
      expect(env.error.hint).toContain('--force')
      expect(env.error.hint).toContain('--dry-run')
    })

    it('supports --only <csv> to install/upgrade targeted skills without tripping over unrelated conflicts and validates unknown skill IDs', async () => {
      const dir = makeTempDir('aisaas-skill-only-')

      // First install all skills
      const initRes = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--json'])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Customize aisaaskit-dev locally, and delete aisaaskit-loop-growth so it needs re-install
      const customDevPath = join(dir, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md')
      const customContent = '# My custom aisaaskit-dev edits\n'
      writeFileSync(customDevPath, customContent, 'utf8')
      rmSync(join(dir, '.codex', 'skills', 'aisaaskit-loop-growth'), { recursive: true, force: true })

      // Full install fails because of aisaaskit-dev conflict
      const fullFail = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--json'])
      expect(fullFail.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)

      // Selective --only aisaaskit-loop-growth succeeds without touching or failing on aisaaskit-dev
      const onlyRes = await runCli([
        'skill',
        'install',
        '--agent',
        'codex',
        '--only',
        'aisaaskit-loop-growth',
        '--dir',
        dir,
        '--json',
      ])
      expect(onlyRes.exitCode).toBe(EXIT_CODES.OK)
      const onlyData = JSON.parse(onlyRes.stdout).data as {
        installed_count: number
        only: string[]
        installed: Array<{ skill_id: string }>
      }
      expect(onlyData.only).toEqual(['aisaaskit-loop-growth'])
      expect(onlyData.installed_count).toBe(1)
      expect(onlyData.installed[0]?.skill_id).toBe('aisaaskit-loop-growth')
      expect(existsSync(join(dir, '.codex', 'skills', 'aisaaskit-loop-growth', 'SKILL.md'))).toBe(true)
      // Customized aisaaskit-dev remains completely untouched
      expect(readFileSync(customDevPath, 'utf8')).toBe(customContent)

      // Unknown skill ID in --only fails cleanly with list of available skills
      const badOnly = await runCli([
        'skill',
        'install',
        '--agent',
        'codex',
        '--only',
        'aisaaskit-loop-growth,nonexistent-skill-xyz',
        '--dir',
        dir,
        '--json',
      ])
      expect(badOnly.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const badEnv = JSON.parse(badOnly.stdout) as {
        error: { code: string; hint: string }
        data: { unknown_skills: string[]; available_skills: string[] }
      }
      expect(badEnv.error.code).toBe('UNKNOWN_SKILL')
      expect(badEnv.data.unknown_skills).toEqual(['nonexistent-skill-xyz'])
      expect(badEnv.data.available_skills).toContain('aisaaskit-dev')
      expect(badEnv.error.hint).toContain('Available skills')
      expect(badEnv.error.hint).toContain('aisaaskit-dev')
    })
  })

  describe('3. Telemetry global log pollution guard (shouldSkipGlobalLogAppend)', () => {
    it('evaluates env flags, template placeholders, temp directories, and custom globalStateDir accurately', () => {
      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/Users/dev/repos/real-app',
          projectDir: '/Users/dev/repos/real-app',
          projectId: 'real-app',
          env: {},
        }),
      ).toBe(false)

      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/Users/dev/repos/real-app',
          projectId: 'real-app',
          env: { VITEST: 'true' },
        }),
      ).toBe(true)

      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/Users/dev/repos/real-app',
          projectId: 'real-app',
          env: { NODE_ENV: 'test' },
        }),
      ).toBe(true)

      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/Users/dev/repos/real-app',
          projectId: 'real-app',
          env: { AISAAS_DISABLE_GLOBAL_LOGS: '1' },
        }),
      ).toBe(true)

      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/Users/dev/repos/real-app',
          projectId: '{{APP_SLUG}}',
          env: { AISAAS_FORCE_GLOBAL_LOGS: '1' },
        }),
      ).toBe(true)

      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/tmp/smoke-site',
          projectDir: '/tmp/smoke-site',
          projectId: 'smoke-site',
          env: {},
        }),
      ).toBe(true)

      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/var/folders/ab/cd/T/fixture',
          projectId: 'fixture',
          env: {},
        }),
      ).toBe(true)

      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/tmp/smoke-site',
          projectDir: '/tmp/smoke-site',
          projectId: 'smoke-site',
          env: { AISAAS_FORCE_GLOBAL_LOGS: '1' },
        }),
      ).toBe(false)

      // Explicit isolated AISAAS_HOME_DIR override still allows normal test logs
      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/tmp/smoke-site',
          projectId: 'dual-write-demo',
          env: { VITEST: 'true', AISAAS_HOME_DIR: '/tmp/custom-isolated-home' },
        }),
      ).toBe(false)

      // Even with explicit AISAAS_HOME_DIR, placeholder project IDs are still blocked
      expect(
        shouldSkipGlobalLogAppend({
          cwd: '/tmp/smoke-site',
          projectId: '{{APP_SLUG}}',
          env: { AISAAS_HOME_DIR: '/tmp/custom-isolated-home' },
        }),
      ).toBe(true)
    })

    it('skips default home global logs when VITEST=true or under tmpdir, while still writing project-local .aisaas/state/logs.jsonl', async () => {
      delete process.env.AISAAS_HOME_DIR
      const defaultGlobalStateDir = join(homedir(), '.config', 'aisaas', 'state')
      rmSync(defaultGlobalStateDir, { recursive: true, force: true })

      // Case A: VITEST=true on a temp project with .aisaas/
      const projA = makeTempDir('aisaas-guard-vitest-')
      mkdirSync(join(projA, '.aisaas'), { recursive: true })
      writeFileSync(
        join(projA, '.aisaas', 'profile.yaml'),
        'project_id: guard-vitest-proj\ntemplate: tool-first\n',
        'utf8',
      )
      writeFileSync(
        join(projA, 'aisaas.config.ts'),
        "export default { projectId: 'guard-vitest-proj' }\n",
        'utf8',
      )

      const resA = await runCli(['project', 'inspect', '--dir', projA, '--json'], { cwd: projA })
      expect(resA.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(join(projA, '.aisaas', 'state', 'logs.jsonl'))).toBe(true)
      expect(existsSync(join(projA, '.aisaas', 'state', 'loop-logs.jsonl'))).toBe(true)
      expect(existsSync(join(defaultGlobalStateDir, 'logs.jsonl'))).toBe(false)
      expect(existsSync(join(defaultGlobalStateDir, 'loop-logs.jsonl'))).toBe(false)

      // Case B: VITEST & NODE_ENV cleared, project still inside OS tmpdir
      delete process.env.VITEST
      delete process.env.NODE_ENV
      const projB = makeTempDir('aisaas-guard-tmp-')
      mkdirSync(join(projB, '.aisaas'), { recursive: true })
      writeFileSync(
        join(projB, '.aisaas', 'profile.yaml'),
        'project_id: guard-tmp-proj\ntemplate: tool-first\n',
        'utf8',
      )
      writeFileSync(
        join(projB, 'aisaas.config.ts'),
        "export default { projectId: 'guard-tmp-proj' }\n",
        'utf8',
      )

      const resB = await runCli(['project', 'inspect', '--dir', projB, '--json'], { cwd: projB })
      expect(resB.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(join(projB, '.aisaas', 'state', 'logs.jsonl'))).toBe(true)
      expect(existsSync(join(defaultGlobalStateDir, 'logs.jsonl'))).toBe(false)

      // Case C: projectId === '{{APP_SLUG}}' skips global even with explicit AISAAS_HOME_DIR
      const fakeHome = makeTempDir('aisaas-guard-placeholder-home-')
      process.env.AISAAS_HOME_DIR = fakeHome
      const projC = makeTempDir('aisaas-guard-placeholder-proj-')
      mkdirSync(join(projC, '.aisaas'), { recursive: true })
      writeFileSync(
        join(projC, '.aisaas', 'profile.yaml'),
        'project_id: "{{APP_SLUG}}"\ntemplate: tool-first\n',
        'utf8',
      )
      writeFileSync(
        join(projC, 'aisaas.config.ts'),
        "export default { projectId: '{{APP_SLUG}}' }\n",
        'utf8',
      )

      const resC = await runCli(['project', 'inspect', '--dir', projC, '--json'], { cwd: projC })
      expect(resC.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(join(projC, '.aisaas', 'state', 'logs.jsonl'))).toBe(true)
      expect(existsSync(join(fakeHome, '.config', 'aisaas', 'state', 'logs.jsonl'))).toBe(false)
      expect(existsSync(join(fakeHome, '.config', 'aisaas', 'state', 'loop-logs.jsonl'))).toBe(false)
    })
  })
})
