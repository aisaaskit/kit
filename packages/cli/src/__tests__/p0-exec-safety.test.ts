// P0 execution-safety regressions (A01 strict flags, A02 target binding, A03 no implicit production).
// Repro inputs come from the 0.3.41 recheck: repeated/typo'd --dry-run wrote 43 files,
// `--project alpha --dir beta` mixed two projects, and remote writes silently defaulted to production.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizeFlags, parseArgv } from '../core/argv.js'
import { runCli } from '../index.js'

let root: string
const savedEnv: Record<string, string | undefined> = {}

function setEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  process.env[key] = value
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aisaas-p0-'))
  const home = join(root, 'home')
  mkdirSync(join(home, '.config', 'aisaas'), { recursive: true })
  setEnv('AISAAS_HOME_DIR', home)
  setEnv('AISAAS_CONFIG_DIR', join(home, '.config', 'aisaas'))
  setEnv('AISAAS_NO_UPDATE_CHECK', '1')
  setEnv('AISAAS_NO_TELEMETRY', '1')
})

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  rmSync(root, { recursive: true, force: true })
})

function envelope(stdout: string): Record<string, any> {
  return JSON.parse(stdout)
}

describe('A01 flag normalization (unit)', () => {
  const norm = (argv: string[]) => normalizeFlags(parseArgv(argv).flags)

  it('collapses agreeing repeats of boolean switches', () => {
    expect(norm(['--dry-run', '--dry-run'])['dry-run']).toBe(true)
    expect(norm(['--dry-run=true', '--dry-run=true'])['dry-run']).toBe(true)
    expect(norm(['--dry-run', '--dry-run=true'])['dry-run']).toBe(true)
    expect(norm(['--dry-run=TRUE'])['dry-run']).toBe(true)
    expect(norm(['--dry_run'])['dry-run']).toBe(true)
  })

  it('rejects conflicting or unknown boolean literals', () => {
    for (const argv of [
      ['--dry-run=false', '--dry-run=true'],
      ['--dry-run=true', '--dry-run=false'],
      ['--dry-run', '--dry-run=false'],
      ['--dry-run=false', '--dry-run'],
      ['--dry-run=abc'],
    ]) {
      expect(() => norm(argv), argv.join(' ')).toThrow(/--dry-run/)
    }
  })

  it('rejects different values for single-value target flags, keeps identical ones', () => {
    expect(() => norm(['--project', 'a', '--project', 'b'])).toThrow(/--project/)
    expect(() => norm(['--env', 'sandbox', '--env', 'production'])).toThrow(/--env/)
    expect(norm(['--project', 'a', '--project', 'a']).project).toBe('a')
  })

  it('keeps repeatable list flags and positionals after --', () => {
    const parsed = parseArgv(['--tag', 'x', '--tag', 'y', '--', '--dry-run'])
    normalizeFlags(parsed.flags)
    expect(parsed.flags.tag).toEqual(['x', 'y'])
    expect(parsed.positionals).toEqual(['--dry-run'])
  })
})

describe('A01 dry-run never writes (runCli)', () => {
  const previewVariants: string[][] = [
    ['--dry-run'],
    ['--dry-run', '--dry-run'],
    ['--dry-run=true', '--dry-run=true'],
    ['--dry-run', '--dry-run=true'],
    ['--dry_run'],
    ['--dry-run=TRUE'],
  ]
  for (const variant of previewVariants) {
    it(`previews with ${variant.join(' ')}`, async () => {
      const res = await runCli(['project', 'init', 'demo', '--minimal', ...variant, '--json'], {
        cwd: root,
        disableTelemetry: true,
      })
      expect(res.exitCode).toBe(0)
      expect(existsSync(join(root, 'demo'))).toBe(false)
    })
  }

  const rejectVariants: string[][] = [
    ['--dry-run=false', '--dry-run=true'],
    ['--dry-run=true', '--dry-run=false'],
    ['--dry-run=abc'],
    ['--dry-rnu'],
  ]
  for (const variant of rejectVariants) {
    it(`rejects ${variant.join(' ')} with exit 2 and no files`, async () => {
      const res = await runCli(['project', 'init', 'demo', '--minimal', ...variant, '--json'], {
        cwd: root,
        disableTelemetry: true,
      })
      expect(res.exitCode).toBe(2)
      expect(envelope(res.stdout).ok).toBe(false)
      expect(existsSync(join(root, 'demo'))).toBe(false)
    })
  }

  it('rejects two different --project values before dispatch', async () => {
    const res = await runCli(['project', 'verify', '--project', 'a', '--project', 'b', '--json'], {
      cwd: root,
      disableTelemetry: true,
    })
    expect(res.exitCode).toBe(2)
    expect(envelope(res.stdout).error?.code).toBe('DUPLICATE_FLAG_CONFLICT')
  })
})

describe('A02 project/dir binding', () => {
  function makeLinkedPair(): { alpha: string; beta: string } {
    const alpha = join(root, 'alpha')
    const beta = join(root, 'beta dir 中文')
    for (const [dir, id] of [
      [alpha, 'alpha'],
      [beta, 'beta'],
    ] as const) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id }), 'utf8')
      writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: '${id}' }\n`, 'utf8')
    }
    writeFileSync(
      join(process.env.AISAAS_CONFIG_DIR!, 'apps.json'),
      JSON.stringify({
        schema_version: 1,
        apps: {
          alpha: { app_id: 'alpha', local_dir: alpha, updated_at: '2026-12-26T00:00:00Z' },
          beta: { app_id: 'beta', local_dir: beta, updated_at: '2026-12-26T00:00:00Z' },
        },
      }),
      'utf8',
    )
    return { alpha, beta }
  }

  for (const argv of [
    ['project', 'inspect'],
    ['project', 'verify'],
    ['project', 'graph', 'push', '--env', 'sandbox', '--dry-run'],
  ]) {
    it(`${argv.join(' ')} refuses --project alpha --dir <beta>`, async () => {
      const { beta } = makeLinkedPair()
      const res = await runCli([...argv, '--project', 'alpha', '--dir', beta, '--json'], {
        cwd: root,
        disableTelemetry: true,
      })
      expect(res.exitCode).toBe(2)
      const env = envelope(res.stdout)
      expect(env.error?.code).toBe('TARGET_CONFLICT')
      expect(JSON.stringify(env)).not.toMatch(/token/i)
    })
  }

  it('accepts a matching pair and an unlinked worktree of the same project', async () => {
    const { alpha } = makeLinkedPair()
    const ok = await runCli(['project', 'inspect', '--project', 'alpha', '--dir', alpha, '--json'], {
      cwd: root,
      disableTelemetry: true,
    })
    expect(ok.exitCode).not.toBe(2)

    const worktree = join(root, 'alpha-wt')
    mkdirSync(worktree)
    writeFileSync(join(worktree, 'aisaas.config.ts'), `export default { projectId: 'alpha' }\n`, 'utf8')
    const wt = await runCli(['project', 'inspect', '--project', 'alpha', '--dir', worktree, '--json'], {
      cwd: root,
      disableTelemetry: true,
    })
    expect(envelope(wt.stdout).error?.code).not.toBe('TARGET_CONFLICT')
  })
})

describe('A03 remote writes never default to production', () => {
  it('ops cluster remove --dry-run without --env exits 2', async () => {
    const res = await runCli(['ops', 'cluster', 'remove', '--id', 'probe', '--dry-run', '--json'], {
      cwd: root,
      disableTelemetry: true,
    })
    expect(res.exitCode).toBe(2)
    expect(envelope(res.stdout).error?.code).toBe('MISSING_REQUIRED_ENV')
  })

  it('leaves no files in the working dir for rejected commands', () => {
    expect(readdirSync(root).filter((n) => n !== 'home')).toEqual([])
  })
})

describe('A04 dry-run never spends OpenSEO credits', () => {
  it('reports a cache miss instead of calling the provider', async () => {
    const { lookupKeywordsWithCache } = await import('../services/discover/index.js')
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return new Response('{}', { status: 200 })
    }) as unknown as Parameters<typeof lookupKeywordsWithCache>[0]['fetchImpl']
    setEnv('AISAAS_CONSOLE_URL', 'https://console.p0.test')
    setEnv('AISAAS_CONSOLE_TOKEN', 'p0-token')
    const res = await lookupKeywordsWithCache({
      keywords: ['alpha tool', 'beta tool'],
      cacheDir: join(root, 'kw-cache'),
      dryRun: true,
      fetchImpl,
    })
    expect(calls).toBe(0)
    expect(res.degraded).toBe(true)
    expect(res.degrade_reason).toMatch(/^dry_run_cache_miss/)
    expect(existsSync(join(root, 'kw-cache'))).toBe(false)
  })
})

describe('B01 machine decision fields', () => {
  it('marks dry-run of a remote delete as preview with no remote effect', async () => {
    const res = await runCli(['ops', 'cluster', 'remove', '--id', 'probe', '--env', 'sandbox', '--dry-run', '--json'], {
      cwd: root,
      disableTelemetry: true,
    })
    const env = envelope(res.stdout)
    expect(env.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(env.target.env).toBe('sandbox')
  })

  it('errors never allow proceeding', async () => {
    const res = await runCli(['project', 'init', 'demo', '--dry-rnu', '--json'], { cwd: root, disableTelemetry: true })
    expect(envelope(res.stdout).can_proceed).toBe(false)
  })

  it('preview-only plans and failed verdicts block can_proceed', async () => {
    const { CommandRegistry } = await import('../core/registry.js')
    const { okResult } = await import('../core/envelope.js')
    const registry = new CommandRegistry()
    const base = {
      summary: 'probe',
      outputSchema: {},
      effects: { local: 'none', remote: 'none' },
      risk: 'low',
      permissions: [],
      confirmation: 'none',
      mayIncurCost: false,
      supports: { dryRun: false, async: false, resume: false },
      outputMode: 'json',
      useWhen: [],
      avoidWhen: [],
      examples: [],
      inputSchema: { type: 'object', properties: {} },
    } as const
    const cases: Array<[unknown, string | undefined, boolean]> = [
      [{ preview_only: true, preview_blockers: ['UNRESOLVED_BINDINGS'] }, undefined, false],
      [{ authenticated: false }, undefined, false],
      [{ ok: 1 }, 'inconclusive', false],
      [{ ok: 1 }, 'passed', true],
    ]
    for (const [i, [data, verdict, expected]] of cases.entries()) {
      const spec = { ...base, id: `probe.c${i}`, path: ['probe', `c${i}`] }
      const command = {
        spec,
        service: 'probe',
        owner: 'builtin',
        handler: async () => okResult(spec.id, data, verdict ? { verdict: verdict as any } : undefined),
      }
      const result = await registry.execute(command as any, {
        cwd: root,
        positionals: [],
        flags: {},
        format: 'json',
        dryRun: false,
        yes: false,
        nonInteractive: true,
        registry,
        pluginStatuses: [],
        stderr: () => {},
      } as any)
      expect(result.envelope.can_proceed, JSON.stringify(data)).toBe(expected)
    }
  })
})

describe('C02 folded db/env commands', () => {
  const cases: Array<[string[], string]> = [
    [['db', 'status'], 'project db status'],
    [['db', 'migrate', '--env', 'local', '--dry-run'], 'project db migrate'],
    [['env', 'check'], 'project env check'],
    [['env', 'secrets', 'sync'], 'project env secrets-sync'],
  ]
  for (const [argv, suggestedPath] of cases) {
    it(`${argv.join(' ')} → suggests "${suggestedPath}" without executing`, async () => {
      const res = await runCli([...argv, '--json'], { cwd: root, disableTelemetry: true })
      expect(res.exitCode).toBe(2)
      const env = envelope(res.stdout)
      expect(env.ok).toBe(false)
      expect(env.can_proceed).toBe(false)
      expect(env.error.code).toBe('UNKNOWN_COMMAND')
      expect(env.data.suggestions[0]).toBe(suggestedPath)
      expect(env.error.hint).toContain(`aisaaskit ${suggestedPath}`)
    })
  }
})

describe('C01 --brief output', () => {
  it('keeps failures and decisions, shrinks the rest, and parks the full envelope', async () => {
    const { briefEnvelope } = await import('../core/brief.js')
    const checks = Array.from({ length: 200 }, (_, i) => ({ id: `c${i}`, ok: i !== 137, dom: 'x'.repeat(5000) }))
    const full = {
      schema_version: 1 as const,
      command_id: 'project.qa.walkthrough',
      run_id: `run-brief-${Date.now()}`,
      ok: true,
      status: 'completed' as const,
      verdict: 'failed' as const,
      data: { checks, blockers: ['B1'], next_actions: [{ argv: ['qa', 'smoke'] }] },
      error: null,
      notices: [],
    }
    const brief = briefEnvelope(full as any) as any
    const size = Buffer.byteLength(JSON.stringify(brief))
    expect(size).toBeLessThan(16 * 1024)
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(size * 10)
    expect(brief.data.checks._total).toBe(200)
    expect(brief.data.checks.items.map((c: any) => c.id)).toEqual(['c137'])
    expect(brief.data.blockers).toEqual(['B1'])
    expect(brief.verdict).toBe('failed')
    expect(JSON.parse(require('node:fs').readFileSync(brief.full_output_path, 'utf8')).data.checks).toHaveLength(200)
  })

  it('sanitizes run_id so brief output path cannot escape tmpdir', async () => {
    const { briefEnvelope } = await import('../core/brief.js')
    const brief = briefEnvelope({
      schema_version: 1,
      command_id: 'probe.safe',
      run_id: '../../../etc/evil',
      ok: true,
      status: 'completed',
      verdict: 'not_applicable',
      data: { ok: 1 },
      error: null,
      notices: [],
    } as any) as any
    expect(brief.full_output_path).toContain('aisaas-runs')
    expect(brief.full_output_path).not.toContain('..')
  })
})

describe('R2 Review Fixes: A02 unlinked/symlink conflict, A03 local dispatchable, A01 bin/schema bools, B01 inferred fields', () => {
  it('P0-1 A02: refuses --project alpha --dir <unlinked beta with declared projectId> and symlink to linked beta', async () => {
    const { symlinkSync } = await import('node:fs')
    const unlinkedBeta = join(root, 'unlinked-beta')
    mkdirSync(unlinkedBeta, { recursive: true })
    writeFileSync(join(unlinkedBeta, 'aisaas.config.ts'), `export default { projectId: 'beta' }\n`, 'utf8')

    const resUnlinked = await runCli(
      ['project', 'inspect', '--project', 'alpha', '--dir', unlinkedBeta, '--json'],
      { cwd: root, disableTelemetry: true },
    )
    expect(resUnlinked.exitCode).toBe(2)
    expect(envelope(resUnlinked.stdout).error?.code).toBe('TARGET_CONFLICT')

    // Linked beta accessed through a symlink must still trigger TARGET_CONFLICT
    const linkedBeta = join(root, 'linked-beta')
    mkdirSync(linkedBeta, { recursive: true })
    writeFileSync(
      join(process.env.AISAAS_CONFIG_DIR!, 'apps.json'),
      JSON.stringify({
        schema_version: 1,
        apps: {
          beta: { app_id: 'beta', local_dir: linkedBeta, updated_at: '2026-12-26T00:00:00Z' },
        },
      }),
      'utf8',
    )
    const betaLink = join(root, 'beta-symlink')
    symlinkSync(linkedBeta, betaLink)
    const resSymlink = await runCli(
      ['project', 'verify', '--project', 'alpha', '--dir', betaLink, '--json'],
      { cwd: root, disableTelemetry: true },
    )
    expect(resSymlink.exitCode).toBe(2)
    expect(envelope(resSymlink.stdout).error?.code).toBe('TARGET_CONFLICT')
  })

  it('P0-2 A03: ops ticket list --env local --dispatchable stays strictly local and makes 0 remote calls', async () => {
    const proj = join(root, 'local-tickets-proj')
    mkdirSync(proj, { recursive: true })
    const origFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls++
      throw new Error('Must not contact production Console for --env local --dispatchable')
    }) as unknown as typeof fetch
    try {
      setEnv('AISAAS_CONSOLE_URL', 'https://prod-console.example.invalid')
      setEnv('AISAAS_CONSOLE_TOKEN', 'tok_should_not_be_used')
      await runCli(
        ['ops', 'ticket', 'create', '--env', 'local', '--dir', proj, '--title', 'Local bug', '--json'],
        { cwd: proj, disableTelemetry: true },
      )
      const listRes = await runCli(
        ['ops', 'ticket', 'list', '--env', 'local', '--dispatchable', '--dir', proj, '--json'],
        { cwd: proj, disableTelemetry: true },
      )
      expect(listRes.exitCode).toBe(0)
      expect(fetchCalls).toBe(0)
      const env = envelope(listRes.stdout)
      expect(env.data.source).toBe('local_state')
      expect(env.data.env).toBe('local')
      expect(env.data.dispatchable).toBe(true)
      expect(env.data.count).toBe(1)
      expect(env.execution.remote_applied).toBe(false)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('P1 A01: bin.js normalizes repeated --dry-run on mcp serve and rejects conflicting --env in bootstrap', async () => {
    const { spawnSync } = await import('node:child_process')
    const { resolve } = await import('node:path')
    const binPath = resolve(import.meta.dirname, '..', '..', 'dist', 'bin.js')
    const env = {
      ...process.env,
      HOME: join(root, 'home'),
      AISAAS_HOME_DIR: join(root, 'home'),
      AISAAS_CONFIG_DIR: join(root, 'home', '.config', 'aisaas'),
      AISAAS_NO_UPDATE_CHECK: '1',
      AISAAS_NO_TELEMETRY: '1',
      CI: '1',
    }
    // Repeated --dry-run=true must preview mcp serve and exit 0 immediately (never hang on stdio)
    const mcpPreview = spawnSync(
      process.execPath,
      [binPath, 'mcp', 'serve', '--dry-run=true', '--dry-run=true', '--json'],
      { cwd: root, env, encoding: 'utf8', timeout: 8000 },
    )
    expect(mcpPreview.status).toBe(0)
    const mcpEnv = JSON.parse(mcpPreview.stdout)
    expect(mcpEnv.ok).toBe(true)
    expect(mcpEnv.data.read_only_enforced).toBe(true)

    // Conflicting --env values fail fast in bootstrapGlobalCliEnv with exit 2
    const envConflict = spawnSync(
      process.execPath,
      [binPath, 'project', 'verify', '--env', 'sandbox', '--env', 'production', '--json'],
      { cwd: root, env, encoding: 'utf8', timeout: 8000 },
    )
    expect(envConflict.status).toBe(2)
    expect(JSON.parse(envConflict.stdout).error?.code).toBe('DUPLICATE_FLAG_CONFLICT')
  })

  it('P1 A01 & B01: non-global boolean flags reject conflicts, collapse agreeing repeats, and promotable:false blocks can_proceed', async () => {
    const { CommandRegistry } = await import('../core/registry.js')
    const { okResult } = await import('../core/envelope.js')
    const registry = new CommandRegistry()
    const spec = {
      id: 'probe.bools',
      path: ['probe', 'bools'],
      summary: 'Probe custom boolean flag',
      inputSchema: {
        type: 'object',
        properties: { 'custom-flag': { type: 'boolean' } },
      },
      outputSchema: {},
      effects: { local: 'none', remote: 'write' },
      risk: 'low',
      permissions: [],
      confirmation: 'none',
      mayIncurCost: false,
      supports: { dryRun: true, async: false, resume: false },
      outputMode: 'json',
      useWhen: [],
      avoidWhen: [],
      examples: [],
    } as const
    const makeCommand = (data: Record<string, unknown>) => ({
      spec,
      service: 'probe',
      owner: 'builtin',
      handler: async (c: any) => okResult(spec.id, { ...data, flag: c.flags['custom-flag'] }),
    })
    const baseCtx = (flags: Record<string, any>) => ({
      cwd: root,
      positionals: [],
      flags,
      format: 'json',
      dryRun: false,
      yes: false,
      nonInteractive: true,
      registry,
      pluginStatuses: [],
      stderr: () => {},
    })

    // Agreeing repeats collapse to true instead of silently becoming false
    const okRepeat = await registry.execute(
      makeCommand({ deployed: true }) as any,
      baseCtx({ env: 'sandbox', 'custom-flag': ['true', 'true'] }) as any,
    )
    expect((okRepeat.envelope.data as any).flag).toBe(true)
    expect(okRepeat.envelope.execution).toEqual({ mode: 'apply', remote_applied: true })

    // Conflicting repeats throw DUPLICATE_FLAG_CONFLICT (exit 2)
    await expect(
      registry.execute(
        makeCommand({}) as any,
        baseCtx({ env: 'sandbox', 'custom-flag': ['true', 'false'] }) as any,
      ),
    ).rejects.toMatchObject({ code: 'DUPLICATE_FLAG_CONFLICT', exitCode: 2 })

    // simulated: true -> preview + remote_applied: false; promotable: false -> can_proceed: false
    const sim = await registry.execute(
      makeCommand({ simulated: true, promotable: false }) as any,
      baseCtx({ env: 'sandbox' }) as any,
    )
    expect(sim.envelope.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(sim.envelope.can_proceed).toBe(false)
  })
})
