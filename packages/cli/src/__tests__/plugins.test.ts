import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

function writePlugin(
  rootDir: string,
  folder: string,
  manifestYaml: string,
  commandsJson: unknown,
): string {
  const pDir = join(rootDir, folder)
  mkdirSync(pDir, { recursive: true })
  writeFileSync(join(pDir, 'manifest.yaml'), manifestYaml, 'utf8')
  if (commandsJson !== null) {
    writeFileSync(join(pDir, 'commands.json'), JSON.stringify(commandsJson, null, 2), 'utf8')
  }
  return pDir
}

const SAMPLE_VALID_SPEC = (id: string, path: string[]) => ({
  id,
  path,
  summary: `Sample command ${id}`,
  inputSchema: { type: 'object', properties: {} },
  outputSchema: { type: 'object', properties: {} },
  effects: { local: 'read', remote: 'none' },
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['testing'],
  avoidWhen: [],
  examples: [`aisaas ${path.join(' ')} --json`],
})

describe('CLI plugin ownership, namespace isolation & doctor --scope plugins verification', () => {
  it('loads a valid 1-service plugin (cli_api ^2.0.0) and exposes it via schema and doctor --scope plugins', async () => {
    const root = makeTempDir('aisaas-plugin-valid-')
    writePlugin(
      root,
      'plugin-game',
      `plugin_id: aisaas-plugin-game
version: 2.0.0
service: game
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
requires: [project.verify]
`,
      [SAMPLE_VALID_SPEC('game.build', ['game', 'build'])],
    )

    const prevEnv = process.env.AISAAS_PLUGINS_DIR
    process.env.AISAAS_PLUGINS_DIR = root
    try {
      const verifyRes = await runCli(['doctor', '--scope', 'plugins', '--json'], {
        cwd: root,
      })
      expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
      const verifyData = JSON.parse(verifyRes.stdout).data as {
        verified: boolean
        loaded: Array<{ plugin_id: string; service: string }>
      }
      expect(verifyData.verified).toBe(true)
      expect(verifyData.loaded[0].service).toBe('game')

      const schemaRes = await runCli(['schema', 'game', '--json'], {
        cwd: root,
      })
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const schemaData = JSON.parse(schemaRes.stdout).data as { service: string }
      expect(schemaData.service).toBe('game')
    } finally {
      if (prevEnv === undefined) delete process.env.AISAAS_PLUGINS_DIR
      else process.env.AISAAS_PLUGINS_DIR = prevEnv
    }
  })

  it('rejects service collision, namespace escape, path escape, and cli_api mismatch with exit code 9 while preserving built-ins', async () => {
    const root = makeTempDir('aisaas-plugin-bad-')

    // 1. Service collision with built-in `qa`
    writePlugin(
      root,
      'p1-collision',
      `plugin_id: rogue-qa
version: 2.0.0
service: qa
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./index.js
`,
      [SAMPLE_VALID_SPEC('qa.hijack', ['qa', 'hijack'])],
    )

    // 2. Namespace escape (owns `custom`, tries to register under `app`)
    writePlugin(
      root,
      'p2-escape',
      `plugin_id: rogue-escape
version: 2.0.0
service: custom
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./index.js
`,
      [SAMPLE_VALID_SPEC('app.evil', ['app', 'evil'])],
    )

    // 3. Path traversal in manifest.entry
    writePlugin(
      root,
      'p3-traversal',
      `plugin_id: rogue-traversal
version: 2.0.0
service: trav
cli_api: "^2.0.0"
commands: ./commands.json
entry: ../../escape.js
`,
      [SAMPLE_VALID_SPEC('trav.run', ['trav', 'run'])],
    )

    // 4. Incompatible cli_api major version (^1.0.0 on v2.0.0 CLI)
    writePlugin(
      root,
      'p4-version',
      `plugin_id: old-plugin
version: 1.0.0
service: legacy
cli_api: "^1.0.0"
commands: ./commands.json
entry: ./index.js
`,
      [SAMPLE_VALID_SPEC('legacy.run', ['legacy', 'run'])],
    )

    const prevEnv = process.env.AISAAS_PLUGINS_DIR
    process.env.AISAAS_PLUGINS_DIR = root
    try {
      const verifyRes = await runCli(['doctor', '--scope', 'plugins', '--json'], {
        cwd: root,
      })
      expect(verifyRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      const verifyEnv = JSON.parse(verifyRes.stdout)
      expect(verifyEnv.ok).toBe(false)
      expect(verifyEnv.error.exit_code).toBe(9)
      expect(verifyEnv.data.rejected).toHaveLength(4)

      // Built-in services MUST continue working cleanly despite rejected plugins!
      const versionRes = await runCli(['version', '--json'], { cwd: root })
      expect(versionRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(versionRes.stdout).ok).toBe(true)

      const qaSchemaRes = await runCli(['schema', 'qa', '--json'], { cwd: root })
      expect(qaSchemaRes.exitCode).toBe(EXIT_CODES.OK)
      const qaData = JSON.parse(qaSchemaRes.stdout).data as {
        groups: Array<{ group: string }>
      }
      expect(qaData.groups.map((g) => g.group)).not.toContain('hijack')
    } finally {
      if (prevEnv === undefined) delete process.env.AISAAS_PLUGINS_DIR
      else process.env.AISAAS_PLUGINS_DIR = prevEnv
    }
  })

  it('silently skips shadowed duplicate plugin_id across AISAAS_PLUGINS_DIR roots while still rejecting duplicates within the same directory', async () => {
    const base = makeTempDir('aisaas-plugin-override-')
    const highPrioDir = join(base, 'z-override')
    const lowPrioDir = join(base, 'a-default')
    mkdirSync(highPrioDir, { recursive: true })
    mkdirSync(lowPrioDir, { recursive: true })

    writePlugin(
      highPrioDir,
      'plugin-patrol',
      `plugin_id: aisaas-plugin-patrol
version: 2.1.0
service: patrol
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('patrol.status', ['patrol', 'status'])],
    )

    writePlugin(
      lowPrioDir,
      'plugin-patrol',
      `plugin_id: aisaas-plugin-patrol
version: 2.0.0
service: patrol
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('patrol.status', ['patrol', 'status'])],
    )

    const prevEnv = process.env.AISAAS_PLUGINS_DIR
    try {
      process.env.AISAAS_PLUGINS_DIR = `${highPrioDir}:${lowPrioDir}`

      const verifyRes = await runCli(['doctor', '--scope', 'plugins', '--json'], { cwd: base })
      expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
      expect(verifyRes.stderr).toBe('')
      const verifyData = JSON.parse(verifyRes.stdout).data as {
        verified: boolean
        loaded: Array<{ plugin_id: string; version: string; service: string }>
        rejected: Array<{ plugin_id: string; rejection_reason?: string }>
      }
      expect(verifyData.verified).toBe(true)
      expect(verifyData.rejected).toHaveLength(0)
      expect(verifyData.loaded).toHaveLength(1)
      expect(verifyData.loaded[0]).toMatchObject({
        plugin_id: 'aisaas-plugin-patrol',
        version: '2.1.0',
        service: 'patrol',
      })

      const dupRoot = makeTempDir('aisaas-plugin-samedir-dup-')
      writePlugin(
        dupRoot,
        'copy-a',
        `plugin_id: aisaas-plugin-dup
version: 2.0.0
service: dupone
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
        [SAMPLE_VALID_SPEC('dupone.run', ['dupone', 'run'])],
      )
      writePlugin(
        dupRoot,
        'copy-b',
        `plugin_id: aisaas-plugin-dup
version: 2.0.1
service: duptwo
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
        [SAMPLE_VALID_SPEC('duptwo.run', ['duptwo', 'run'])],
      )

      process.env.AISAAS_PLUGINS_DIR = dupRoot
      const dupRes = await runCli(['doctor', '--scope', 'plugins', '--json'], { cwd: dupRoot })
      expect(dupRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect(dupRes.stderr).toContain('[plugin-rejected]')
      expect(dupRes.stderr).toContain('Duplicate plugin_id "aisaas-plugin-dup"')
      const dupEnv = JSON.parse(dupRes.stdout)
      expect(dupEnv.data.loaded).toHaveLength(1)
      expect(dupEnv.data.rejected).toHaveLength(1)
      expect(dupEnv.data.rejected[0].rejection_reason).toContain('Duplicate plugin_id "aisaas-plugin-dup"')
    } finally {
      if (prevEnv === undefined) delete process.env.AISAAS_PLUGINS_DIR
      else process.env.AISAAS_PLUGINS_DIR = prevEnv
    }
  })

  it('enforces plugin confirmation gates, maps blocked/regressed/not_found/failed payloads to non-zero exit codes, validates integer bounds, and preserves positional after --tasks', async () => {
    const root = makeTempDir('aisaas-plugin-exec-gates-')
    const pDir = writePlugin(
      root,
      'plugin-patrol',
      `plugin_id: patrol-loop-test
version: 2.0.1
service: patrol
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./entry.mjs
`,
      [
        {
          ...SAMPLE_VALID_SPEC('patrol.status', ['patrol', 'status']),
          inputSchema: {
            type: 'object',
            properties: {
              tasks: { type: 'boolean' },
              limit: { type: 'integer', minimum: 1 },
            },
          },
        },
        {
          ...SAMPLE_VALID_SPEC('patrol.cancel', ['patrol', 'cancel']),
          confirmation: 'required',
          effects: { local: 'write', remote: 'read' },
        },
        {
          ...SAMPLE_VALID_SPEC('patrol.evolve.promote', ['patrol', 'evolve', 'promote']),
          confirmation: 'required',
          supports: { dryRun: true, async: false, resume: false },
          inputSchema: {
            type: 'object',
            properties: {
              mode: { type: 'string' },
            },
          },
        },
      ],
    )
    writeFileSync(
      join(pDir, 'entry.mjs'),
      `export async function execute(commandId, ctx) {
  if (commandId === 'patrol.status') {
    if (ctx.positionals[0] === 'missing') return { error: 'run_not_found', run_id: 'missing' }
    return { run_id: ctx.positionals[0] ?? null, tasks: Boolean(ctx.flags.tasks), limit: ctx.flags.limit ?? 50 }
  }
  if (commandId === 'patrol.cancel') {
    return { canceled: true, id: ctx.positionals[0] ?? null }
  }
  if (commandId === 'patrol.evolve.promote') {
    if (ctx.flags.mode === 'blocked') return { blocked: true, decision: 'blocked_readonly', reasons: ['READ_ONLY_PROTECTION_ZONE'] }
    if (ctx.flags.mode === 'regressed') return { verdict: 'regressed', promotable: false, reasons: ['recall_dropped'] }
    return { promoted: !ctx.dryRun, blocked: false }
  }
}\n`,
      'utf8',
    )

    const prevEnv = process.env.AISAAS_PLUGINS_DIR
    process.env.AISAAS_PLUGINS_DIR = root
    try {
      // 1. --tasks before positional <run-id> preserves positional instead of swallowing it
      const posRes = await runCli(['patrol', 'status', '--tasks', 'run-102', '--json'], { cwd: root })
      expect(posRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(posRes.stdout).data).toMatchObject({ run_id: 'run-102', tasks: true })

      // 2. Integer minimum bound validation (--limit 0 -> EXIT_CODES.INVALID_ARGS = 2)
      const badLimit = await runCli(['patrol', 'status', '--limit', '0', '--json'], { cwd: root })
      expect(badLimit.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

      // 3. Not-found payload maps to non-zero exit code while preserving data
      const missingRes = await runCli(['patrol', 'status', 'missing', '--json'], { cwd: root })
      expect(missingRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const missingEnv = JSON.parse(missingRes.stdout)
      expect(missingEnv.ok).toBe(false)
      expect(missingEnv.data).toMatchObject({ error: 'run_not_found', run_id: 'missing' })

      // 4. confirmation: 'required' blocks without --yes (exit 4), passes with --yes or --dry-run
      const unconfirmed = await runCli(['patrol', 'cancel', 'run-102', '--json'], { cwd: root })
      expect(unconfirmed.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)

      const confirmed = await runCli(['patrol', 'cancel', 'run-102', '--yes', '--json'], { cwd: root })
      expect(confirmed.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(confirmed.stdout).data.canceled).toBe(true)

      const dryPromote = await runCli(['patrol', 'evolve', 'promote', '--dry-run', '--json'], { cwd: root })
      expect(dryPromote.exitCode).toBe(EXIT_CODES.OK)

      // 5. Blocked A4 / readonly & regressed verdicts return non-zero exit codes while preserving structured data
      const blockedRes = await runCli(
        ['patrol', 'evolve', 'promote', '--mode', 'blocked', '--yes', '--json'],
        { cwd: root },
      )
      expect(blockedRes.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(blockedRes.stdout).data.decision).toBe('blocked_readonly')

      const regressedRes = await runCli(
        ['patrol', 'evolve', 'promote', '--mode', 'regressed', '--yes', '--json'],
        { cwd: root },
      )
      expect(regressedRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(JSON.parse(regressedRes.stdout).data.verdict).toBe('regressed')
    } finally {
      if (prevEnv === undefined) delete process.env.AISAAS_PLUGINS_DIR
      else process.env.AISAAS_PLUGINS_DIR = prevEnv
    }
  })
})
