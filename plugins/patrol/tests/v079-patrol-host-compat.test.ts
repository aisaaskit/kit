import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { execute as executePatrol } from '../commands/pipeline.mjs'
import {
  buildAgyDaemonInvocation,
  isExecutableBinaryAvailable,
  parseDaemonCliArgs,
  probeAvailableCodingCli,
  resolveEffectiveDaemonExecutor,
  resolveWritableWorktreeBaseDir,
  runLiveAgyExecutor,
} from '../src/cli-daemon.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'patrol-v079-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.7.9 Patrol external host compatibility & pipeline hint clarity', () => {
  it('ops.patrol.run emits transparent local-store status / --inline / Console daemon hint when no in-process taskExecutor is supplied', async () => {
    const dir = makeTempDir('patrol-run-hint-')
    const stateDir = join(dir, 'state')
    const out = await executePatrol('ops.patrol.run', {
      cwd: dir,
      flags: {
        project: 'demo-site',
        env: 'local',
        loop: 'L1_qa',
        'state-dir': stateDir,
      },
    })
    expect(out.status).toBe('queued')
    expect(out.execution_mode).toBe('queued_for_daemon')
    const hint = String(out.hint ?? '')
    expect(hint).toContain('ops patrol status')
    expect(hint).toContain('--inline')
    expect(hint).toContain('ops patrol daemon')
  })

  it('resolveWritableWorktreeBaseDir prefers /var/tmp when writable and falls back to os.tmpdir() when unavailable', () => {
    const writableDir = makeTempDir('patrol-writable-tmp-')
    expect(
      resolveWritableWorktreeBaseDir({
        preferredDir: writableDir,
        fallbackDir: '/fallback/tmp',
      }),
    ).toBe(writableDir)

    expect(
      resolveWritableWorktreeBaseDir({
        preferredDir: join(writableDir, 'does-not-exist-subdir'),
        fallbackDir: writableDir,
      }),
    ).toBe(writableDir)

    expect(
      resolveWritableWorktreeBaseDir({
        preferredDir: '/var/tmp',
        fallbackDir: '/custom/os-tmpdir',
        checkAccess: () => {
          throw new Error('EACCES: permission denied')
        },
      }),
    ).toBe('/custom/os-tmpdir')
  })

  it('probes available local Agent CLIs (agy / claude / codex), supports --executor auto, and prevents ENOENT crashes when internal agy is absent', async () => {
    const binDir = makeTempDir('patrol-fake-bins-')
    const emptyDir = makeTempDir('patrol-empty-bins-')

    // Create an executable fake `claude` binary that emits valid JSON
    const fakeClaude = join(binDir, 'claude')
    writeFileSync(
      fakeClaude,
      '#!/bin/sh\nprintf \'{"verdict":"passed","resolution":"fixed","summary":"Fallback claude executed cleanly","verified_facts":["probed claude on PATH"]}\\n\'\n',
      'utf8',
    )
    chmodSync(fakeClaude, 0o755)

    const envWithClaudeOnly: NodeJS.ProcessEnv = {
      PATH: binDir,
      HOME: binDir,
    }
    const envWithNoAgents: NodeJS.ProcessEnv = {
      PATH: emptyDir,
      HOME: emptyDir,
    }

    expect(isExecutableBinaryAvailable('agy', envWithClaudeOnly)).toBe(false)
    expect(isExecutableBinaryAvailable('claude', envWithClaudeOnly)).toBe(true)

    const probeClaude = probeAvailableCodingCli({
      preferred: 'agy',
      envVars: envWithClaudeOnly,
    })
    expect(probeClaude).toEqual({
      available: true,
      harness: 'claude',
      command: 'claude',
      fallbackUsed: true,
      tried: ['agy', 'claude'],
    })

    const probeNone = probeAvailableCodingCli({
      preferred: 'agy',
      envVars: envWithNoAgents,
    })
    expect(probeNone).toEqual({
      available: false,
      tried: ['agy', 'claude', 'codex'],
    })

    // --executor auto selects claude when available, and degrades to smoke when none installed
    expect(parseDaemonCliArgs(['--once', '--executor', 'auto'], envWithClaudeOnly).executor).toBe(
      'claude',
    )
    expect(parseDaemonCliArgs(['--once', '--executor', 'auto'], envWithNoAgents).executor).toBe(
      'smoke',
    )
    expect(
      resolveEffectiveDaemonExecutor({
        requestedExecutor: 'agy',
        envVars: envWithClaudeOnly,
      }),
    ).toEqual({
      executor: 'claude',
      probedCommand: 'claude',
      fallbackFrom: 'agy',
    })

    // Live execution with default `agy` invocation automatically falls back to `claude` when `agy` is missing!
    const sampleItem = {
      item_id: 'act-host-compat-1',
      project_id: 'demo-app',
      env: 'sandbox' as const,
      kind: 'finding' as const,
      severity: 'P2' as const,
      title: 'Verify fallback harness',
      autonomy_level: 'A1' as const,
      dispatchable: true,
      status: 'open' as const,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    const agyInv = buildAgyDaemonInvocation({
      item: sampleItem,
      autonomy: 'A1',
      baseEnv: envWithClaudeOnly,
    })
    expect(agyInv.allowed).toBe(true)
    if (!agyInv.allowed) return
    expect(agyInv.command).toBe('agy')

    const fallbackExecRes = await runLiveAgyExecutor(agyInv, { timeoutMs: 10_000 })
    expect(fallbackExecRes.ok).toBe(true)
    expect(fallbackExecRes.verdict).toBe('passed')
    expect(fallbackExecRes.command).toContain('claude -p <prompt>')
    expect(fallbackExecRes.summary).toContain('Fallback claude executed cleanly')

    // Live execution when NO coding agent CLI exists returns clean structured exit_code=127 blocked result without crashing
    const noBinInv = buildAgyDaemonInvocation({
      item: sampleItem,
      autonomy: 'A1',
      baseEnv: envWithNoAgents,
    })
    expect(noBinInv.allowed).toBe(true)
    if (!noBinInv.allowed) return
    const noBinRes = await runLiveAgyExecutor(noBinInv, { timeoutMs: 10_000 })
    expect(noBinRes.ok).toBe(false)
    expect(noBinRes.exit_code).toBe(127)
    expect(noBinRes.resolution).toBe('blocked')
    expect(noBinRes.error).toContain('No supported coding agent CLI found on PATH')
  })
})
