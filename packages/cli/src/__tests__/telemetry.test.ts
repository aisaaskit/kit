import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT_CODES, type LoopLogEntry } from '@aisaaskit/contracts'
import {
  buildScopedQueueFiles,
  EVOLUTION_LOOP_LOGS_FILE,
  getGlobalStateDir,
  shouldMirrorToEvolutionPlane,
} from '../core/telemetry.js'
import { runCli } from '../index.js'

const tempDirs: string[] = []
const originalHomeDir = process.env.AISAAS_HOME_DIR
const originalNoTelemetry = process.env.AISAAS_NO_TELEMETRY

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  delete process.env.AISAAS_NO_TELEMETRY
})

afterEach(() => {
  if (originalHomeDir === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHomeDir
  if (originalNoTelemetry === undefined) delete process.env.AISAAS_NO_TELEMETRY
  else process.env.AISAAS_NO_TELEMETRY = originalNoTelemetry
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('CLI telemetry & LoopLogs dual-write', () => {
  it('dual-writes project-scoped CLI invocations to both <project>/.aisaas/state/ and <AISAAS_HOME_DIR>/.config/aisaas/state/ with project_id preserved', async () => {
    const fakeHome = makeTempDir('aisaas-telemetry-home-')
    const projectDir = makeTempDir('aisaas-telemetry-proj-')
    mkdirSync(join(projectDir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(projectDir, '.aisaas', 'profile.yaml'),
      'project_id: dual-write-demo\ntemplate: tool-first\n',
      'utf8',
    )
    writeFileSync(
      join(projectDir, 'aisaas.config.ts'),
      "export default { projectId: 'dual-write-demo' }\n",
      'utf8',
    )

    process.env.AISAAS_HOME_DIR = fakeHome
    expect(getGlobalStateDir()).toBe(join(fakeHome, '.config', 'aisaas', 'state'))

    const res = await runCli(['project', 'inspect', '--dir', projectDir, '--json'], {
      cwd: projectDir,
    })
    expect(res.exitCode).toBe(EXIT_CODES.OK)

    const localStateDir = join(projectDir, '.aisaas', 'state')
    const globalStateDir = join(fakeHome, '.config', 'aisaas', 'state')

    for (const fileName of ['logs.jsonl', 'loop-logs.jsonl'] as const) {
      const localPath = join(localStateDir, fileName)
      const globalPath = join(globalStateDir, fileName)
      expect(existsSync(localPath), `local ${fileName} exists`).toBe(true)
      expect(existsSync(globalPath), `global ${fileName} exists`).toBe(true)

      const localLines = readFileSync(localPath, 'utf8').trim().split('\n')
      const globalLines = readFileSync(globalPath, 'utf8').trim().split('\n')
      expect(localLines).toHaveLength(1)
      expect(globalLines).toHaveLength(1)
      expect(globalLines[0]).toBe(localLines[0])

      const parsed = JSON.parse(globalLines[0]) as {
        project_id: string
        command_id?: string
        command?: string
      }
      expect(parsed.project_id).toBe('dual-write-demo')
      expect(parsed.command_id ?? parsed.command).toBe('project.inspect')
    }
  })

  it('writes once (no duplicate) when running outside a project directory', async () => {
    const fakeHome = makeTempDir('aisaas-telemetry-global-only-')
    const scratchDir = makeTempDir('aisaas-telemetry-scratch-')
    process.env.AISAAS_HOME_DIR = fakeHome

    const res = await runCli(['doctor', '--scope', 'toolchain', '--json'], { cwd: scratchDir })
    expect(res.exitCode).toBe(EXIT_CODES.OK)

    const globalStateDir = join(fakeHome, '.config', 'aisaas', 'state')
    const logLines = readFileSync(join(globalStateDir, 'logs.jsonl'), 'utf8').trim().split('\n')
    const loopLines = readFileSync(join(globalStateDir, 'loop-logs.jsonl'), 'utf8')
      .trim()
      .split('\n')
    expect(logLines).toHaveLength(1)
    expect(loopLines).toHaveLength(1)
    expect(JSON.parse(loopLines[0]).project_id).toBe('_platform')
  })

  it('shouldMirrorToEvolutionPlane selects L2/L4 and failed entries, not routine passed L1/L3', () => {
    const base: LoopLogEntry = {
      log_id: 'log-1',
      loop_id: 'L1_saas_qa_repair',
      workflow_id: 'cli:app',
      ticket_id: 'cli-interactive',
      run_id: 'run-1',
      step_id: 'project.inspect',
      attempt_id: 'attempt-1',
      project_id: 'demo',
      env: 'sandbox',
      phase: 'detect',
      agent_id: 'cli-local',
      model_profile_id: 'deterministic-cli',
      command: 'project.inspect',
      duration_ms: 10,
      outcome: 'completed',
      verdict: 'not_applicable',
      failure_code: null,
      failure_category: null,
      retry_of: null,
      caused_by_log_id: null,
      graph_node_ids: [],
      artifact_refs: [],
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      created_at: '2026-12-21T00:00:00.000Z',
    }

    expect(shouldMirrorToEvolutionPlane(base)).toBe(false)
    expect(shouldMirrorToEvolutionPlane({ ...base, loop_id: 'L3_saas_growth_conversion' })).toBe(false)
    expect(shouldMirrorToEvolutionPlane({ ...base, outcome: 'failed' })).toBe(true)
    expect(shouldMirrorToEvolutionPlane({ ...base, loop_id: 'L2_sdk_cli_qa_repair' })).toBe(true)
    expect(shouldMirrorToEvolutionPlane({ ...base, loop_id: 'L4_meta_evolve' })).toBe(true)
  })

  it('mirrors failed sandbox commands and L2_sdk_cli_qa_repair entries into global evolution-loop-logs.jsonl without mirroring routine passed sandbox commands', async () => {
    const fakeHome = makeTempDir('aisaas-evo-home-')
    const projectDir = makeTempDir('aisaas-evo-proj-')
    mkdirSync(join(projectDir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(projectDir, '.aisaas', 'profile.yaml'),
      'project_id: evo-mirror-demo\ntemplate: tool-first\n',
      'utf8',
    )
    process.env.AISAAS_HOME_DIR = fakeHome

    const globalStateDir = join(fakeHome, '.config', 'aisaas', 'state')
    const evoLogPath = join(globalStateDir, EVOLUTION_LOOP_LOGS_FILE)

    // 1. Routine passed L1 command in sandbox -> must NOT mirror
    const okL1 = await runCli(['project', 'inspect', '--dir', projectDir, '--env', 'sandbox', '--json'], {
      cwd: projectDir,
    })
    expect(okL1.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(evoLogPath)).toBe(false)

    // 2. Failed sandbox CLI command -> MUST mirror to evolution-loop-logs.jsonl
    const failedSandbox = await runCli(
      ['project', 'verify', '--dir', projectDir, '--env', 'sandbox', '--json'],
      { cwd: projectDir },
    )
    expect(failedSandbox.exitCode).not.toBe(EXIT_CODES.OK)
    expect(existsSync(evoLogPath)).toBe(true)

    // 3. Passed L2_sdk_cli_qa_repair command in sandbox -> MUST mirror to evolution-loop-logs.jsonl
    const l2Sandbox = await runCli(['skill', 'list', '--env', 'sandbox', '--json'], {
      cwd: projectDir,
    })
    expect(l2Sandbox.exitCode).toBe(EXIT_CODES.OK)

    const evoEntries = readFileSync(evoLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as LoopLogEntry)
    expect(evoEntries).toHaveLength(2)
    expect(evoEntries[0]).toMatchObject({
      command: 'project.verify',
      env: 'sandbox',
      outcome: 'failed',
      project_id: 'evo-mirror-demo',
    })
    expect(evoEntries[1]).toMatchObject({
      command: 'skill.list',
      env: 'sandbox',
      loop_id: 'L2_sdk_cli_qa_repair',
      outcome: 'completed',
    })
  })

  it('P0-02: isolates remote telemetry sync queues strictly by (workspace, project, destination, env) and keeps local on local machine only', async () => {
    const fakeHome = makeTempDir('aisaas-scoped-q-home-')
    const projectDir = makeTempDir('aisaas-scoped-q-proj-')
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    mkdirSync(join(projectDir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'auth.json'),
      JSON.stringify({
        profiles: {
          sandbox: { url: 'https://sbx-console.test', token: 'sbx-tok', workspace_id: 'ws-sbx' },
          production: { url: 'https://prod-console.test', token: 'prod-tok', workspace_id: 'ws-prod' },
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(projectDir, '.aisaas', 'profile.yaml'),
      'project_id: iso-demo\ntemplate: tool-first\n',
      'utf8',
    )
    process.env.AISAAS_HOME_DIR = fakeHome

    const stateDir = join(projectDir, '.aisaas', 'state')
    await runCli(['project', 'inspect', '--dir', projectDir, '--env', 'local', '--json'], { cwd: projectDir })
    await runCli(['project', 'inspect', '--dir', projectDir, '--env', 'sandbox', '--json'], { cwd: projectDir })
    await runCli(['project', 'inspect', '--dir', projectDir, '--env', 'production', '--json'], { cwd: projectDir })

    const sbxScoped = buildScopedQueueFiles({
      env: 'sandbox',
      destination: 'https://sbx-console.test',
      workspaceId: 'ws-sbx',
      projectId: 'iso-demo',
    })
    const prodScoped = buildScopedQueueFiles({
      env: 'production',
      destination: 'https://prod-console.test',
      workspaceId: 'ws-prod',
      projectId: 'iso-demo',
    })
    const localScoped = buildScopedQueueFiles({
      env: 'local',
      destination: 'local',
      workspaceId: null,
      projectId: 'iso-demo',
    })

    expect(sbxScoped.fileName).not.toBe(prodScoped.fileName)
    expect(sbxScoped.cursorFileName).not.toBe(prodScoped.cursorFileName)
    expect(existsSync(join(stateDir, localScoped.fileName))).toBe(false)
    expect(existsSync(join(stateDir, sbxScoped.fileName))).toBe(true)
    expect(existsSync(join(stateDir, prodScoped.fileName))).toBe(true)

    const sbxEntries = readFileSync(join(stateDir, sbxScoped.fileName), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as LoopLogEntry)
    const prodEntries = readFileSync(join(stateDir, prodScoped.fileName), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as LoopLogEntry)

    expect(sbxEntries.every((e) => e.env === 'sandbox' && e.project_id === 'iso-demo')).toBe(true)
    expect(prodEntries.every((e) => e.env === 'production' && e.project_id === 'iso-demo')).toBe(true)
  })
})
