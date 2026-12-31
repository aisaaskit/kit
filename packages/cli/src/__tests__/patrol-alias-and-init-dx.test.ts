import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveMonorepoRoot } from '../core/constants.js'
import { runCli } from '../index.js'

let tmpRoot: string
const savedEnv: Record<string, string | undefined> = {}

function setEnv(key: string, val: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  process.env[key] = val
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'aisaas-patrol-alias-dx-'))
  const fakeHome = join(tmpRoot, 'home')
  mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
  setEnv('HOME', fakeHome)
  setEnv('AISAAS_HOME_DIR', fakeHome)
  setEnv('AISAAS_CONFIG_DIR', join(fakeHome, '.config', 'aisaas'))
  setEnv('AISAAS_NO_UPDATE_CHECK', '1')
  setEnv('AISAAS_NO_TELEMETRY', '1')
})

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  rmSync(tmpRoot, { recursive: true, force: true })
})

describe('patrol top-level shorthand alias & patrol init CLI integration', () => {
  it('routes `aisaaskit patrol init --yes --dry-run --skip-ping --json` via shorthand alias when patrol plugin is loaded', async () => {
    const repoRoot = resolveMonorepoRoot()
    const patrolPluginDir = resolve(repoRoot, 'plugins', 'patrol')

    const res = await runCli(
      ['patrol', 'init', '--yes', '--dry-run', '--skip-ping', '--harness', 'claude', '--json'],
      {
        cwd: tmpRoot,
        pluginDirs: [patrolPluginDir],
        disableTelemetry: true,
      },
    )

    expect(res.exitCode).toBe(0)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      command_id: string
      data: {
        harness: string
        autonomy: string
        dry_run: boolean
        written: boolean
        config_path: string
        yaml_preview: string
        next_commands: string[]
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.command_id).toBe('ops.patrol.init')
    expect(parsed.data.harness).toBe('claude')
    expect(parsed.data.autonomy).toBe('A2')
    expect(parsed.data.dry_run).toBe(true)
    expect(parsed.data.written).toBe(false)
    expect(parsed.data.config_path).toContain(join('home', '.config', 'aisaas', 'agents.yaml'))
    expect(parsed.data.config_path).not.toContain('/root')
    expect(parsed.data.yaml_preview).toContain('default_autonomy: A2')

    // Human output formatting renders cleanly
    const humanRes = await runCli(
      ['patrol', 'init', '--yes', '--dry-run', '--skip-ping', '--harness', 'claude'],
      {
        cwd: tmpRoot,
        pluginDirs: [patrolPluginDir],
        disableTelemetry: true,
      },
    )
    expect(humanRes.exitCode).toBe(0)
    expect(humanRes.stdout).toContain('AISaaS Patrol Init')
    expect(humanRes.stdout).toContain('Next Steps:')
  })

  it('returns OPS_PLUGIN_NOT_INSTALLED with install hint when running `aisaaskit patrol init` without patrol plugin installed', async () => {
    const res = await runCli(['patrol', 'init', '--json'], {
      cwd: tmpRoot,
      disableTelemetry: true,
    })

    expect(res.exitCode).not.toBe(0)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      error: { code: string; hint?: string }
    }
    expect(parsed.ok).toBe(false)
    expect(parsed.error.code).toBe('OPS_PLUGIN_NOT_INSTALLED')
    expect(parsed.error.hint).toContain('aisaaskit plugin install patrol')
  })
})
