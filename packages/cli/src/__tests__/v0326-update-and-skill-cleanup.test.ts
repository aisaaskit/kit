import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { inspectGlobalDualPackageDrift } from '../core/update-notifier.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function seedLegacySkill(parentDir: string, skillId: string): string {
  const dir = join(parentDir, skillId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${skillId}\n---\n# Legacy ${skillId}\n`, 'utf8')
  writeFileSync(join(dir, 'manifest.yaml'), `id: ${skillId}\nversion: 0.3.17\n`, 'utf8')
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

describe('TK-f2fe7221d7a3: CLI update global skills sync, replaced skill dir cleanup & dual-package drift', () => {
  it('skill install --global prunes all 8 replaced/merged skill dirs while preserving non-skill & third-party dirs', async () => {
    const fakeHome = makeTempDir('aisaas-skill-global-prune-')
    const agentsSkillsDir = join(fakeHome, '.agents', 'skills')
    const codexSkillsDir = join(fakeHome, '.codex', 'skills')

    const oldSeo = seedLegacySkill(agentsSkillsDir, 'seo-geo-component-guard')
    const oldLoopQa = seedLegacySkill(agentsSkillsDir, 'wf-saas-qa-repair')
    const oldTopic = seedLegacySkill(agentsSkillsDir, 'aisaaskit-topic-research')
    const oldLoopGrowth = seedLegacySkill(codexSkillsDir, 'wf-saas-growth-conversion')
    const oldLoopEvolve = seedLegacySkill(codexSkillsDir, 'aisaaskit-loop-evolve')

    // Unrelated third-party skill and non-skill directory must NEVER be removed
    const thirdPartySkill = seedLegacySkill(agentsSkillsDir, 'lark-doc')
    const userCustomDir = join(agentsSkillsDir, 'seo-geo-my-notes')
    mkdirSync(userCustomDir, { recursive: true })
    writeFileSync(join(userCustomDir, 'README.md'), 'personal notes\n', 'utf8')

    // 1. Dry-run reports pruned_legacy without deleting anything
    const dryRes = await runCli([
      'skill',
      'install',
      '--global',
      '--agent',
      'agents,codex',
      '--home',
      fakeHome,
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dryRes.stdout).data as {
      pruned_legacy_count: number
      pruned_legacy: Array<{ agent: string; legacy_skill_id: string; replaced_by: string; path: string }>
    }
    expect(dryData.pruned_legacy_count).toBe(5)
    expect(dryData.pruned_legacy.map((p) => p.legacy_skill_id).sort()).toEqual([
      'aisaaskit-loop-evolve',
      'aisaaskit-topic-research',
      'seo-geo-component-guard',
      'wf-saas-growth-conversion',
      'wf-saas-qa-repair',
    ])
    expect(existsSync(oldSeo)).toBe(true)
    expect(existsSync(oldLoopQa)).toBe(true)
    expect(existsSync(oldTopic)).toBe(true)
    expect(existsSync(oldLoopGrowth)).toBe(true)
    expect(existsSync(oldLoopEvolve)).toBe(true)

    // 2. Real global install removes replaced dirs and installs all 14 canonical aisaaskit-* dirs
    const applyRes = await runCli([
      'skill',
      'install',
      '--global',
      '--agent',
      'agents,codex',
      '--home',
      fakeHome,
      '--json',
    ])
    expect(applyRes.exitCode).toBe(EXIT_CODES.OK)
    const applyData = JSON.parse(applyRes.stdout).data as {
      pruned_legacy_count: number
      installed_count: number
      pruned_legacy: Array<{ agent: string; legacy_skill_id: string; replaced_by: string; path: string }>
    }
    expect(applyData.pruned_legacy_count).toBe(5)
    expect(applyData.installed_count).toBe(28)
    expect(existsSync(oldSeo)).toBe(false)
    expect(existsSync(oldLoopQa)).toBe(false)
    expect(existsSync(oldTopic)).toBe(false)
    expect(existsSync(oldLoopGrowth)).toBe(false)
    expect(existsSync(oldLoopEvolve)).toBe(false)
    expect(existsSync(join(agentsSkillsDir, 'aisaaskit-seo-geo', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(agentsSkillsDir, 'aisaaskit-research', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(codexSkillsDir, 'aisaaskit-platform-evolve', 'SKILL.md'))).toBe(true)
    // Preserved dirs
    expect(existsSync(thirdPartySkill)).toBe(true)
    expect(existsSync(userCustomDir)).toBe(true)
  })

  it('project-scoped skill install warns on replaced skill dirs by default and prunes with --force', async () => {
    const projectDir = makeTempDir('aisaas-skill-proj-prune-')
    const codexDir = join(projectDir, '.codex', 'skills')
    const legacyDir = seedLegacySkill(codexDir, 'seo-geo-component-guard')

    const conservativeRes = await runCli([
      'skill',
      'install',
      '--agent',
      'codex',
      '--dir',
      projectDir,
      '--json',
    ])
    expect(conservativeRes.exitCode).toBe(EXIT_CODES.OK)
    const conservativeJson = JSON.parse(conservativeRes.stdout)
    expect(conservativeJson.data.pruned_legacy_count).toBe(0)
    expect(conservativeJson.data.legacy_detected).toHaveLength(1)
    expect(conservativeJson.data.legacy_detected[0].legacy_skill_id).toBe('seo-geo-component-guard')
    expect(existsSync(legacyDir)).toBe(true)

    const forceRes = await runCli([
      'skill',
      'install',
      '--agent',
      'codex',
      '--dir',
      projectDir,
      '--force',
      '--json',
    ])
    expect(forceRes.exitCode).toBe(EXIT_CODES.OK)
    const forceJson = JSON.parse(forceRes.stdout)
    expect(forceJson.data.pruned_legacy_count).toBe(1)
    expect(existsSync(legacyDir)).toBe(false)
  })

  it('doctor --scope skills surfaces replaced skill directories in global_installs and warnings', async () => {
    const fakeHome = makeTempDir('aisaas-doctor-legacy-')
    const agentsSkillsDir = join(fakeHome, '.agents', 'skills')
    seedLegacySkill(agentsSkillsDir, 'wf-meta-skill-workflow-evolve')

    const prevHome = process.env.AISAAS_HOME_DIR
    process.env.AISAAS_HOME_DIR = fakeHome
    try {
      const docRes = await runCli(['doctor', '--scope', 'skills', '--json'])
      expect(docRes.exitCode).toBe(EXIT_CODES.OK)
      const details = JSON.parse(docRes.stdout).data as {
        warnings: Array<{ name: string; detail: string }>
        global_installs: Array<{ agent: string; legacy_dirs: string[] }>
      }
      const agentsEntry = details.global_installs.find((g) => g.agent === 'agents')
      expect(agentsEntry?.legacy_dirs).toContain('wf-meta-skill-workflow-evolve')
      expect(details.warnings.some((w) => w.detail.includes('wf-meta-skill-workflow-evolve'))).toBe(true)
    } finally {
      if (prevHome === undefined) delete process.env.AISAAS_HOME_DIR
      else process.env.AISAAS_HOME_DIR = prevHome
    }
  })

  it('update --apply automatically syncs global skills and prunes replaced dirs unless --no-sync-skills is set', async () => {
    const root = makeTempDir('aisaas-update-git-sync-')
    const bareRemote = join(root, 'remote.git')
    const localRepo = join(root, 'checkout')
    const fakeHome = join(root, 'home')

    execSync(`git init --bare -q "${bareRemote}"`)
    execSync(`git clone -q "${bareRemote}" "${localRepo}"`)
    execSync('git config user.email "test@example.com" && git config user.name "Test"', {
      cwd: localRepo,
    })
    writeFileSync(join(localRepo, 'README.md'), 'v1\n', 'utf8')
    execSync('git add README.md && git commit -q -m init && git push -q -u origin HEAD', {
      cwd: localRepo,
    })

    // Seed a replaced skill dir under fakeHome
    const legacyDir = seedLegacySkill(join(fakeHome, '.agents', 'skills'), 'aisaaskit-competitor-research')

    const prevNoCheck = process.env.AISAAS_NO_UPDATE_CHECK
    process.env.AISAAS_NO_UPDATE_CHECK = '1'
    try {
      // 1. Plan includes global skill sync command
      const planRes = await runCli(['update', '--dir', localRepo, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planData = JSON.parse(planRes.stdout).data as { plan: string[] }
      expect(planData.plan.some((step) => step.includes('skill install --global'))).toBe(true)

      // 2. --apply with --no-sync-skills skips skill sync
      const noSyncRes = await runCli([
        'update',
        '--apply',
        '--no-sync-skills',
        '--dir',
        localRepo,
        '--home',
        fakeHome,
        '--json',
      ])
      expect(noSyncRes.exitCode).toBe(EXIT_CODES.OK)
      const noSyncData = JSON.parse(noSyncRes.stdout).data as {
        skills_sync: { attempted: boolean; skipped: boolean }
      }
      expect(noSyncData.skills_sync.attempted).toBe(false)
      expect(noSyncData.skills_sync.skipped).toBe(true)
      expect(existsSync(legacyDir)).toBe(true)

      // 3. --apply (default) syncs global skills into all 6 agent dirs and prunes legacy aisaas-*
      const applyRes = await runCli([
        'update',
        '--apply',
        '--dir',
        localRepo,
        '--home',
        fakeHome,
        '--json',
      ])
      expect(applyRes.exitCode).toBe(EXIT_CODES.OK)
      const applyData = JSON.parse(applyRes.stdout).data as {
        applied: boolean
        skills_sync: {
          attempted: boolean
          ok: boolean
          installed_count: number
          pruned_legacy_count: number
        }
      }
      expect(applyData.applied).toBe(true)
      expect(applyData.skills_sync.attempted).toBe(true)
      expect(applyData.skills_sync.ok).toBe(true)
      expect(applyData.skills_sync.installed_count).toBeGreaterThanOrEqual(60)
      expect(applyData.skills_sync.pruned_legacy_count).toBe(1)
      expect(existsSync(legacyDir)).toBe(false)
      expect(existsSync(join(fakeHome, '.agents', 'skills', 'aisaaskit-site-discovery', 'SKILL.md'))).toBe(true)
      expect(existsSync(join(fakeHome, '.gemini', 'config', 'skills', 'aisaaskit-dev', 'SKILL.md'))).toBe(true)
    } finally {
      if (prevNoCheck === undefined) delete process.env.AISAAS_NO_UPDATE_CHECK
      else process.env.AISAAS_NO_UPDATE_CHECK = prevNoCheck
    }
  })

  it('inspectGlobalDualPackageDrift detects version drift between aisaaskit and @aisaaskit/cli', () => {
    const drifted = inspectGlobalDualPackageDrift({
      npmListJson: JSON.stringify({
        dependencies: {
          aisaaskit: { version: '0.3.25' },
          '@aisaaskit/cli': { version: '0.3.17' },
        },
      }),
    })
    expect(drifted.detected).toBe(true)
    expect(drifted.wrapper_version).toBe('0.3.25')
    expect(drifted.cli_package_version).toBe('0.3.17')
    expect(drifted.cli_package_linked).toBe(false)
    expect(drifted.can_auto_clean).toBe(true)
    expect(drifted.remediation).toContain('npm uninstall -g @aisaaskit/cli')

    const linked = inspectGlobalDualPackageDrift({
      npmListJson: JSON.stringify({
        dependencies: {
          aisaaskit: { version: '0.3.7' },
          '@aisaaskit/cli': { version: '0.3.26', resolved: 'file:../../root/repos/aisaas/packages/cli' },
        },
      }),
    })
    expect(linked.detected).toBe(true)
    expect(linked.cli_package_linked).toBe(true)
    expect(linked.can_auto_clean).toBe(false)

    const aligned = inspectGlobalDualPackageDrift({
      npmListJson: JSON.stringify({
        dependencies: {
          aisaaskit: { version: '0.3.26' },
          '@aisaaskit/cli': { version: '0.3.26' },
        },
      }),
    })
    expect(aligned.detected).toBe(false)

    const single = inspectGlobalDualPackageDrift({
      npmListJson: JSON.stringify({
        dependencies: {
          aisaaskit: { version: '0.3.26' },
        },
      }),
    })
    expect(single.detected).toBe(false)
  })
})
