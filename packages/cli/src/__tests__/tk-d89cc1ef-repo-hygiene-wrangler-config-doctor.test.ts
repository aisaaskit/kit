import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { AISAAS_RUNTIME_GITIGNORE_ENTRIES, ensureAisaasRuntimeGitignore } from '../core/git.js'
import { findAncestorWranglerConfigs } from '../core/project-paths.js'
import { runCli } from '../index.js'

const tempDirs: string[] = []
const originalWranglerBin = process.env.AISAAS_WRANGLER_BIN

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createLoggingMockWrangler(logFile: string): string {
  const binDir = makeTempDir('aisaas-mock-wrangler-')
  const scriptPath = join(binDir, 'mock-wrangler.mjs')
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  WRANGLER_HIDE_BANNER: process.env.WRANGLER_HIDE_BANNER ?? null,
}) + '\\n', 'utf8')
if (args[0] === 'secret' && args[1] === 'list') {
  console.log(JSON.stringify([{ name: 'DASHBOARD_INGEST_TOKEN', type: 'secret_text' }]))
  process.exit(0)
}
if (args[0] === 'deployments' && args[1] === 'list') {
  console.log(JSON.stringify([{ id: '11111111-1111-1111-1111-111111111111', created_on: '2026-12-26T00:00:00Z' }]))
  process.exit(0)
}
if (args[0] === 'd1' && args[1] === 'migrations' && args[2] === 'apply') {
  console.log('Applied 1 migration successfully.')
  process.exit(0)
}
console.log('Current Version ID: 22222222-2222-2222-2222-222222222222')
console.log('https://demo-sandbox.workers.dev')
process.exit(0)
`
  writeFileSync(scriptPath, script, 'utf8')
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

afterEach(() => {
  if (originalWranglerBin === undefined) {
    delete process.env.AISAAS_WRANGLER_BIN
  } else {
    process.env.AISAAS_WRANGLER_BIN = originalWranglerBin
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TK-d89cc1efd7d3: repo hygiene (.gitignore), Wrangler explicit --config & ancestor check, doctor skills warnings[]', () => {
  describe('1. Wrangler explicit --config & WRANGLER_HIDE_BANNER=true + ancestor stray config detection', () => {
    it('always passes --config and WRANGLER_HIDE_BANNER=true for root wrangler.toml/jsonc in env, db, deploy, and project dev', async () => {
      const dir = makeTempDir('aisaas-tk-d89cc1-wrangler-')
      const logFile = join(dir, 'wrangler-calls.jsonl')
      process.env.AISAAS_WRANGLER_BIN = createLoggingMockWrangler(logFile)

      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(dir, 'database', 'migrations', '0001_init.sql'),
        'CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY);\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'root-wrangler-app', private: true }, null, 2) + '\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "root-wrangler-app"',
          'main = "src/index.ts"',
          '',
          '[[d1_databases]]',
          'binding = "DB"',
          'database_name = "root-wrangler-db"',
          'database_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"',
          'migrations_dir = "database/migrations"',
          '',
          '[env.sandbox]',
          'name = "root-wrangler-app-sandbox"',
          '[[env.sandbox.d1_databases]]',
          'binding = "DB"',
          'database_name = "root-wrangler-db-sandbox"',
          'database_id = "11111111-2222-3333-4444-555555555555"',
          'migrations_dir = "database/migrations"',
          '',
        ].join('\n'),
        'utf8',
      )

      // 1a. env check --remote-secrets
      const envRes = await runCli(
        ['project', 'env', 'check', '--dir', dir, '--env', 'sandbox', '--remote-secrets', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(envRes.exitCode, envRes.stdout).toBe(EXIT_CODES.OK)

      // 1b. db migrate --env sandbox
      const dbRes = await runCli(
        ['project', 'db', 'migrate', '--dir', dir, '--env', 'sandbox', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(dbRes.exitCode, dbRes.stdout).toBe(EXIT_CODES.OK)

      // 1c. deploy releases --remote
      const relRes = await runCli(
        ['project', 'deploy', 'releases', '--dir', dir, '--env', 'sandbox', '--remote', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(relRes.exitCode, relRes.stdout).toBe(EXIT_CODES.OK)

      // 1d. project dev --wrangler --dry-run
      const devRes = await runCli(
        ['project', 'dev', '--dir', dir, '--wrangler', '--dry-run', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(devRes.exitCode, devRes.stdout).toBe(EXIT_CODES.OK)
      const devData = devRes.result.envelope.data as { command: string[] }
      expect(devData.command).toContain('--config')
      expect(devData.command).toContain(join(dir, 'wrangler.toml'))

      // Verify every single logged wrangler invocation passed --config and WRANGLER_HIDE_BANNER=true
      const calls = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; WRANGLER_HIDE_BANNER: string | null })
      expect(calls.length).toBeGreaterThanOrEqual(3)
      for (const call of calls) {
        expect(call.WRANGLER_HIDE_BANNER).toBe('true')
        const cfgIdx = call.args.indexOf('--config')
        expect(cfgIdx, `Missing --config in args: ${JSON.stringify(call.args)}`).toBeGreaterThan(-1)
        expect(call.args[cfgIdx + 1]).toContain('wrangler.toml')
      }
    })

    it('detects stray wrangler.toml / wrangler.jsonc in ancestor directories via doctor --scope toolchain --json', async () => {
      const ancestor = makeTempDir('aisaas-tk-d89cc1-ancestor-')
      const nestedRepo = join(ancestor, 'repos', 'my-app')
      mkdirSync(nestedRepo, { recursive: true })
      writeFileSync(join(nestedRepo, 'wrangler.toml'), 'name = "my-app"\n', 'utf8')

      // Clean ancestor -> passes
      expect(findAncestorWranglerConfigs(nestedRepo)).toEqual([])
      const cleanRes = await runCli(
        ['doctor', '--dir', nestedRepo, '--scope', 'toolchain', '--json'],
        { cwd: nestedRepo, disableTelemetry: true },
      )
      const cleanData = cleanRes.result.envelope.data as {
        checks: Array<{ name: string; ok: boolean; detail: string }>
        details: { toolchain: { ancestor_wrangler_configs: string[] } }
      }
      const cleanCheck = cleanData.checks.find((c) => c.name === 'wrangler_ancestor_config')
      expect(cleanCheck?.ok).toBe(true)
      expect(cleanData.details.toolchain.ancestor_wrangler_configs).toEqual([])

      // Drop a stray wrangler.jsonc in ancestor directory -> flagged
      const strayPath = join(ancestor, 'wrangler.jsonc')
      writeFileSync(strayPath, '{ "name": "stray-root" }\n', 'utf8')

      expect(findAncestorWranglerConfigs(nestedRepo)).toEqual([strayPath])
      const dirtyRes = await runCli(
        ['doctor', '--dir', nestedRepo, '--scope', 'toolchain', '--json'],
        { cwd: nestedRepo, disableTelemetry: true },
      )
      const dirtyData = dirtyRes.result.envelope.data as {
        checks: Array<{ name: string; ok: boolean; detail: string }>
        details: { toolchain: { ancestor_wrangler_configs: string[] } }
      }
      const dirtyCheck = dirtyData.checks.find((c) => c.name === 'wrangler_ancestor_config')
      expect(dirtyCheck?.ok).toBe(false)
      expect(dirtyCheck?.detail).toContain(strayPath)
      expect(dirtyData.details.toolchain.ancestor_wrangler_configs).toContain(strayPath)
    })
  })

  describe('2. Auto .gitignore for .aisaas runtime artifacts in project init & project adopt', () => {
    it('ensures project init creates .gitignore ignoring runtime paths while keeping .aisaas/profile.yaml tracked', async () => {
      const parent = makeTempDir('aisaas-tk-d89cc1-init-')
      const targetDir = join(parent, 'clean-site')

      const res = await runCli(
        ['project', 'init', 'clean-site', '--template', 'tool-first', '--dir', targetDir, '--json'],
        { cwd: parent, disableTelemetry: true },
      )
      expect(res.exitCode, res.stdout).toBe(EXIT_CODES.OK)

      const gitignorePath = join(targetDir, '.gitignore')
      expect(existsSync(gitignorePath)).toBe(true)
      const gitignore = readFileSync(gitignorePath, 'utf8')
      for (const entry of AISAAS_RUNTIME_GITIGNORE_ENTRIES) {
        expect(gitignore).toContain(entry)
      }

      // Verify with real git check-ignore that runtime files are ignored and .aisaas/profile.yaml is tracked
      spawnSync('git', ['init', '-q'], { cwd: targetDir })
      const checkIgnored = (relPath: string) =>
        spawnSync('git', ['check-ignore', '-q', relPath], { cwd: targetDir }).status === 0

      expect(checkIgnored('.aisaas/state/graph-state.json')).toBe(true)
      expect(checkIgnored('.aisaas/walkthrough/report.json')).toBe(true)
      expect(checkIgnored('.aisaas/screenshots/home.png')).toBe(true)
      expect(checkIgnored('.aisaas/adoption-report.json')).toBe(true)
      expect(checkIgnored('.aisaas/profile.yaml')).toBe(false)
    })

    it('ensures project adopt (--tier1 and standard) updates .gitignore idempotently without mutating on --dry-run', async () => {
      const dir = makeTempDir('aisaas-tk-d89cc1-adopt-')
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'legacy-site' }) + '\n', 'utf8')
      writeFileSync(join(dir, '.gitignore'), 'node_modules/\ndist/\n', 'utf8')

      // Dry-run should not touch .gitignore
      const dryRes = await runCli(
        ['project', 'adopt', '--dir', dir, '--tier1', '--dry-run', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(dryRes.exitCode, dryRes.stdout).toBe(EXIT_CODES.OK)
      expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('node_modules/\ndist/\n')

      // Real apply should append all 4 runtime entries and preserve existing entries
      const applyRes = await runCli(
        ['project', 'adopt', '--dir', dir, '--tier1', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(applyRes.exitCode, applyRes.stdout).toBe(EXIT_CODES.OK)
      const applyData = applyRes.result.envelope.data as { modified_files: string[] }
      expect(applyData.modified_files).toContain('.gitignore')

      const updated = readFileSync(join(dir, '.gitignore'), 'utf8')
      expect(updated).toContain('node_modules/')
      for (const entry of AISAAS_RUNTIME_GITIGNORE_ENTRIES) {
        expect(updated).toContain(entry)
      }

      // Second run is idempotent
      const secondCheck = ensureAisaasRuntimeGitignore(dir)
      expect(secondCheck.changed).toBe(false)
      expect(secondCheck.added).toEqual([])
    })
  })

  describe('3. doctor --json structured warnings[] on skills check node', () => {
    it('exposes structured warnings[] with skill, plugin, and reason on the skills check node', async () => {
      const dir = makeTempDir('aisaas-tk-d89cc1-doctor-')
      const skillsDir = join(dir, 'skills-with-patrol')
      const probeSkillDir = join(skillsDir, 'aisaaskit-patrol-probe')
      mkdirSync(probeSkillDir, { recursive: true })
      writeFileSync(
        join(probeSkillDir, 'manifest.yaml'),
        [
          'id: aisaaskit-patrol-probe',
          'version: 1.0.0',
          'layer: L1',
          'role_group: platform_ops',
          'requires:',
          '  commands:',
          '    - ops.patrol.status',
          '  permissions: [dashboard.read]',
        ].join('\n') + '\n',
        'utf8',
      )
      writeFileSync(
        join(probeSkillDir, 'SKILL.md'),
        [
          '---',
          'name: aisaaskit-patrol-probe',
          'description: Probe skill referencing unloaded patrol plugin',
          '---',
          '',
          'Run `aisaaskit ops patrol status --json`.',
        ].join('\n') + '\n',
        'utf8',
      )
      const prevSkillsDir = process.env.AISAAS_SKILLS_DIR
      process.env.AISAAS_SKILLS_DIR = skillsDir
      let res
      try {
        res = await runCli(['doctor', '--dir', dir, '--json'], {
          cwd: dir,
          disableTelemetry: true,
        })
      } finally {
        if (prevSkillsDir === undefined) delete process.env.AISAAS_SKILLS_DIR
        else process.env.AISAAS_SKILLS_DIR = prevSkillsDir
      }
      expect(res.exitCode, res.stdout).toBe(EXIT_CODES.OK)
      const data = res.result.envelope.data as {
        checks: Array<{
          name: string
          ok: boolean
          detail: string
          warnings?: Array<{
            name: string
            skill?: string
            plugin?: string
            plugins?: string[]
            commands?: string[]
            reason: string
            detail: string
          }>
        }>
        details: {
          skills: {
            warnings: Array<{
              name: string
              skill?: string
              plugin?: string
              reason: string
              detail: string
            }>
          }
        }
      }

      const skillsCheck = data.checks.find((c) => c.name === 'skills')
      expect(skillsCheck).toBeDefined()
      expect(Array.isArray(skillsCheck?.warnings)).toBe(true)
      expect(skillsCheck?.warnings).toEqual(data.details.skills.warnings)

      // Bundled skills reference external plugins (e.g. game, ml) when unloaded, so plugin warnings are present
      const pluginWarnings = (skillsCheck?.warnings ?? []).filter((w) => Boolean(w.plugin))
      expect(pluginWarnings.length).toBeGreaterThan(0)
      for (const w of pluginWarnings) {
        expect(typeof w.skill).toBe('string')
        expect(w.skill!.length).toBeGreaterThan(0)
        expect(typeof w.plugin).toBe('string')
        expect(w.plugin!.length).toBeGreaterThan(0)
        expect(typeof w.reason).toBe('string')
        expect(w.reason.length).toBeGreaterThan(0)
      }
    })
  })
})
