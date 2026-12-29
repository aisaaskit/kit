import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { discoverSiblingScopedPlugins } from '../core/plugins.js'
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
      'plugin-arcade',
      `plugin_id: acme-plugin-arcade
version: 2.0.0
service: arcade
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
requires: [project.verify]
`,
      [SAMPLE_VALID_SPEC('arcade.build', ['arcade', 'build'])],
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
      expect(verifyData.loaded[0].service).toBe('arcade')

      const schemaRes = await runCli(['schema', 'arcade', '--json'], {
        cwd: root,
      })
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const schemaData = JSON.parse(schemaRes.stdout).data as { service: string }
      expect(schemaData.service).toBe('arcade')
    } finally {
      if (prevEnv === undefined) delete process.env.AISAAS_PLUGINS_DIR
      else process.env.AISAAS_PLUGINS_DIR = prevEnv
    }
  })

  it('rejects rogue plugins claiming built-in game or ml top-level services while keeping built-in game & ml intact', async () => {
    const root = makeTempDir('aisaas-plugin-builtin-game-ml-')
    writePlugin(
      root,
      'rogue-game',
      `plugin_id: rogue-plugin-game
version: 2.0.0
service: game
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./index.js
`,
      [SAMPLE_VALID_SPEC('game.hijack', ['game', 'hijack'])],
    )
    writePlugin(
      root,
      'rogue-ml',
      `plugin_id: rogue-plugin-ml
version: 2.0.0
service: ml
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./index.js
`,
      [SAMPLE_VALID_SPEC('ml.hijack', ['ml', 'hijack'])],
    )

    const prevEnv = process.env.AISAAS_PLUGINS_DIR
    process.env.AISAAS_PLUGINS_DIR = root
    try {
      const verifyRes = await runCli(['doctor', '--scope', 'plugins', '--json'], { cwd: root })
      expect(verifyRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      const rejected = (
        JSON.parse(verifyRes.stdout).data as {
          rejected: Array<{ plugin_id: string; service: string; rejection_reason?: string }>
        }
      ).rejected
      expect(rejected).toHaveLength(2)
      expect(rejected.find((r) => r.service === 'game')?.rejection_reason).toContain(
        'Service collision: top-level service "game" is already owned by "builtin"',
      )
      expect(rejected.find((r) => r.service === 'ml')?.rejection_reason).toContain(
        'Service collision: top-level service "ml" is already owned by "builtin"',
      )

      const gameSchema = await runCli(['schema', 'game', '--json'], { cwd: root })
      expect(gameSchema.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(gameSchema.stdout).data.owner).toBe('builtin')
    } finally {
      if (prevEnv === undefined) delete process.env.AISAAS_PLUGINS_DIR
      else process.env.AISAAS_PLUGINS_DIR = prevEnv
    }
  })

  it('rejects service collision, namespace escape, path escape, and cli_api mismatch with exit code 9 while preserving built-ins', async () => {
    const root = makeTempDir('aisaas-plugin-bad-')

    // 1a. Sub-namespace collision with built-in `project.qa`
    writePlugin(
      root,
      'p1-collision',
      `plugin_id: rogue-qa
version: 2.0.0
service: project.qa
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./index.js
`,
      [SAMPLE_VALID_SPEC('project.qa.hijack', ['project', 'qa', 'hijack'])],
    )

    // 1b. Top-level domain collision with built-in `project`
    writePlugin(
      root,
      'p1b-top-collision',
      `plugin_id: rogue-project
version: 2.0.0
service: project
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./index.js
`,
      [SAMPLE_VALID_SPEC('project.hijack', ['project', 'hijack'])],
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
      expect(verifyEnv.data.rejected).toHaveLength(5)

      // Built-in services MUST continue working cleanly despite rejected plugins!
      const versionRes = await runCli(['version', '--json'], { cwd: root })
      expect(versionRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(versionRes.stdout).ok).toBe(true)

      const qaSchemaRes = await runCli(['schema', 'project qa', '--json'], { cwd: root })
      expect(qaSchemaRes.exitCode).toBe(EXIT_CODES.OK)
      const qaData = JSON.parse(qaSchemaRes.stdout).data as {
        commands: Array<{ id: string }>
      }
      expect(qaData.commands.map((c) => c.id)).not.toContain('project.qa.hijack')

      const projectSchemaRes = await runCli(['schema', 'project', '--json'], { cwd: root })
      expect(projectSchemaRes.exitCode).toBe(EXIT_CODES.OK)
      const projectData = JSON.parse(projectSchemaRes.stdout).data as {
        groups: Array<{ group: string }>
      }
      expect(projectData.groups.map((g) => g.group)).not.toContain('hijack')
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
service: ops.patrol
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./entry.mjs
`,
      [
        {
          ...SAMPLE_VALID_SPEC('ops.patrol.status', ['ops', 'patrol', 'status']),
          inputSchema: {
            type: 'object',
            properties: {
              tasks: { type: 'boolean' },
              limit: { type: 'integer', minimum: 1 },
            },
          },
        },
        {
          ...SAMPLE_VALID_SPEC('ops.patrol.cancel', ['ops', 'patrol', 'cancel']),
          confirmation: 'required',
          effects: { local: 'write', remote: 'read' },
        },
        {
          ...SAMPLE_VALID_SPEC('ops.patrol.evolve.promote', ['ops', 'patrol', 'evolve', 'promote']),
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
  if (commandId === 'ops.patrol.status') {
    if (ctx.positionals[0] === 'missing') return { error: 'run_not_found', run_id: 'missing' }
    return { run_id: ctx.positionals[0] ?? null, tasks: Boolean(ctx.flags.tasks), limit: ctx.flags.limit ?? 50 }
  }
  if (commandId === 'ops.patrol.cancel') {
    return { canceled: true, id: ctx.positionals[0] ?? null }
  }
  if (commandId === 'ops.patrol.evolve.promote') {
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
      const posRes = await runCli(['ops', 'patrol', 'status', '--tasks', 'run-102', '--json'], { cwd: root })
      expect(posRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(posRes.stdout).data).toMatchObject({ run_id: 'run-102', tasks: true })

      // 2. Integer minimum bound validation (--limit 0 -> EXIT_CODES.INVALID_ARGS = 2)
      const badLimit = await runCli(['ops', 'patrol', 'status', '--limit', '0', '--json'], { cwd: root })
      expect(badLimit.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

      // 3. Not-found payload maps to non-zero exit code while preserving data
      const missingRes = await runCli(['ops', 'patrol', 'status', 'missing', '--json'], { cwd: root })
      expect(missingRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const missingEnv = JSON.parse(missingRes.stdout)
      expect(missingEnv.ok).toBe(false)
      expect(missingEnv.data).toMatchObject({ error: 'run_not_found', run_id: 'missing' })

      // 4. confirmation: 'required' blocks without --yes (exit 4), passes with --yes or --dry-run
      const unconfirmed = await runCli(['ops', 'patrol', 'cancel', 'run-102', '--json'], { cwd: root })
      expect(unconfirmed.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)

      const confirmed = await runCli(['ops', 'patrol', 'cancel', 'run-102', '--yes', '--json'], { cwd: root })
      expect(confirmed.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(confirmed.stdout).data.canceled).toBe(true)

      const dryPromote = await runCli(['ops', 'patrol', 'evolve', 'promote', '--dry-run', '--json'], { cwd: root })
      expect(dryPromote.exitCode).toBe(EXIT_CODES.OK)

      // 5. Blocked A4 / readonly & regressed verdicts return non-zero exit codes while preserving structured data
      const blockedRes = await runCli(
        ['ops', 'patrol', 'evolve', 'promote', '--mode', 'blocked', '--yes', '--json'],
        { cwd: root },
      )
      expect(blockedRes.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(blockedRes.stdout).data.decision).toBe('blocked_readonly')

      const regressedRes = await runCli(
        ['ops', 'patrol', 'evolve', 'promote', '--mode', 'regressed', '--yes', '--json'],
        { cwd: root },
      )
      expect(regressedRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(JSON.parse(regressedRes.stdout).data.verdict).toBe('regressed')
    } finally {
      if (prevEnv === undefined) delete process.env.AISAAS_PLUGINS_DIR
      else process.env.AISAAS_PLUGINS_DIR = prevEnv
    }
  })

  it('v0.4.1 P1-1: discoverSiblingScopedPlugins finds global outer @aisaaskit/plugin-* when running nested under aisaaskit wrapper and deduplicates by realpath and plugin_id', () => {
    const prefix = makeTempDir('aisaas-global-npm-')
    const outerScope = join(prefix, 'lib', 'node_modules', '@aisaaskit')
    const nestedScope = join(prefix, 'lib', 'node_modules', 'aisaaskit', 'node_modules', '@aisaaskit')
    const nestedCliDist = join(nestedScope, 'cli', 'dist')
    mkdirSync(nestedCliDist, { recursive: true })
    mkdirSync(outerScope, { recursive: true })

    // 1. Plugin installed only in outer global <prefix>/lib/node_modules/@aisaaskit/plugin-arcade
    const outerArcadeDir = writePlugin(
      outerScope,
      'plugin-arcade',
      `plugin_id: acme-plugin-arcade
version: 0.4.0
service: arcade
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('arcade.build', ['arcade', 'build'])],
    )

    // 2. Plugin installed in nested scope AND duplicated by same plugin_id in outer scope -> nested wins, no dup
    const nestedLabDir = writePlugin(
      nestedScope,
      'plugin-lab',
      `plugin_id: acme-plugin-lab
version: 0.4.0
service: lab
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('lab.train', ['lab', 'train'])],
    )
    writePlugin(
      outerScope,
      'plugin-lab-copy',
      `plugin_id: acme-plugin-lab
version: 0.3.9
service: lab
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('lab.train', ['lab', 'train'])],
    )

    // 3. Plugin symlinked between outer and nested scope -> deduplicated by realpathSync
    const outerOpsDir = writePlugin(
      outerScope,
      'plugin-ops',
      `plugin_id: aisaas-plugin-ops
version: 0.4.0
service: ops
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('ops.ping', ['ops', 'ping'])],
    )
    symlinkSync(outerOpsDir, join(nestedScope, 'plugin-ops-link'))

    const discovered = discoverSiblingScopedPlugins(nestedCliDist)
    expect(discovered).toEqual([
      nestedLabDir,
      join(nestedScope, 'plugin-ops-link'),
      outerArcadeDir,
    ])

    // Direct non-nested install layout still finds direct sibling plugins only
    const directCliDist = join(outerScope, 'cli', 'dist')
    mkdirSync(directCliDist, { recursive: true })
    const directDiscovered = discoverSiblingScopedPlugins(directCliDist)
    expect(directDiscovered).toEqual([
      outerArcadeDir,
      join(outerScope, 'plugin-lab-copy'),
      outerOpsDir,
    ])
  })

  it('v0.4.2 P1-3: discoverSiblingScopedPlugins resolves sibling @aisaaskit/plugin-* packages under pnpm .pnpm virtual store layouts', () => {
    const projectRoot = realpathSync(makeTempDir('aisaas-pnpm-layout-'))
    const nodeModules = join(projectRoot, 'node_modules')
    const pnpmStore = join(nodeModules, '.pnpm')

    // Real CLI package inside .pnpm virtual store
    const cliStoreDist = join(
      pnpmStore,
      '@aisaaskit+cli@0.4.2',
      'node_modules',
      '@aisaaskit',
      'cli',
      'dist',
    )
    mkdirSync(cliStoreDist, { recursive: true })

    // Top-level symlinked @aisaaskit/cli -> .pnpm/@aisaaskit+cli@0.4.2/node_modules/@aisaaskit/cli
    const topScope = join(nodeModules, '@aisaaskit')
    mkdirSync(topScope, { recursive: true })
    symlinkSync(
      join(pnpmStore, '@aisaaskit+cli@0.4.2', 'node_modules', '@aisaaskit', 'cli'),
      join(topScope, 'cli'),
    )

    // Sibling plugin installed under pnpm and linked in <root>/node_modules/@aisaaskit/plugin-arcade
    const arcadeStoreDir = writePlugin(
      join(pnpmStore, '@aisaaskit+plugin-arcade@0.4.2', 'node_modules', '@aisaaskit'),
      'plugin-arcade',
      `plugin_id: acme-plugin-arcade
version: 0.4.2
service: arcade
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('arcade.build', ['arcade', 'build'])],
    )
    const topArcadeLink = join(topScope, 'plugin-arcade')
    symlinkSync(arcadeStoreDir, topArcadeLink)

    // Hoisted plugin inside <root>/node_modules/.pnpm/node_modules/@aisaaskit/plugin-lab
    const hoistedLabDir = writePlugin(
      join(pnpmStore, 'node_modules', '@aisaaskit'),
      'plugin-lab',
      `plugin_id: acme-plugin-lab
version: 0.4.2
service: lab
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('lab.train', ['lab', 'train'])],
    )

    // Also place a duplicate symlink to plugin-arcade in hoisted .pnpm/node_modules to verify deduplication
    symlinkSync(arcadeStoreDir, join(pnpmStore, 'node_modules', '@aisaaskit', 'plugin-arcade'))

    // 1. Invoking directly from real .pnpm virtual store path finds both top-level and hoisted plugins cleanly
    const fromStore = discoverSiblingScopedPlugins(cliStoreDist)
    expect(fromStore).toEqual([topArcadeLink, hoistedLabDir])

    // 2. Invoking from symlinked <root>/node_modules/@aisaaskit/cli/dist finds the same plugins without duplicates
    const fromSymlink = discoverSiblingScopedPlugins(join(topScope, 'cli', 'dist'))
    expect(fromSymlink).toEqual([topArcadeLink, hoistedLabDir])
  })

  it('discovers @aisaaskit/plugin-* packages from <cwd>/node_modules/@aisaaskit/ and global NPM_CONFIG_PREFIX / execPath lib/node_modules/@aisaaskit/', async () => {
    const projectDir = realpathSync(makeTempDir('aisaas-cwd-nm-plugins-'))
    const npmPrefix = realpathSync(makeTempDir('aisaas-npm-prefix-'))
    const fakeNodePrefix = realpathSync(makeTempDir('aisaas-node-prefix-'))
    const isolatedBinDir = join(makeTempDir('aisaas-isolated-cli-'), 'cli', 'dist')
    mkdirSync(isolatedBinDir, { recursive: true })
    mkdirSync(join(fakeNodePrefix, 'bin'), { recursive: true })

    const cwdPluginDir = writePlugin(
      join(projectDir, 'node_modules', '@aisaaskit'),
      'plugin-localdemo',
      `plugin_id: acme-plugin-localdemo
version: 0.7.9
service: localdemo
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('localdemo.ping', ['localdemo', 'ping'])],
    )

    const globalPrefixPluginDir = writePlugin(
      join(npmPrefix, 'lib', 'node_modules', '@aisaaskit'),
      'plugin-globaldemo',
      `plugin_id: acme-plugin-globaldemo
version: 0.7.9
service: globaldemo
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('globaldemo.ping', ['globaldemo', 'ping'])],
    )

    const nodeExecPluginDir = writePlugin(
      join(fakeNodePrefix, 'lib', 'node_modules', '@aisaaskit'),
      'plugin-noderoot',
      `plugin_id: acme-plugin-noderoot
version: 0.7.9
service: noderoot
cli_api: "^2.0.0"
commands: ./commands.json
entry: ./dist/index.js
`,
      [SAMPLE_VALID_SPEC('noderoot.ping', ['noderoot', 'ping'])],
    )

    // 1. discoverSiblingScopedPlugins with cwd + NPM_CONFIG_PREFIX + execPath finds all three
    const discovered = discoverSiblingScopedPlugins(isolatedBinDir, {
      cwd: projectDir,
      env: { NPM_CONFIG_PREFIX: npmPrefix },
      execPath: join(fakeNodePrefix, 'bin', 'node'),
    })
    expect(discovered).toEqual(
      expect.arrayContaining([cwdPluginDir, globalPrefixPluginDir, nodeExecPluginDir]),
    )

    // 2. runCli (via discoverPluginDirs) automatically loads <cwd>/node_modules/@aisaaskit/plugin-* and NPM_CONFIG_PREFIX plugins
    const prevPrefix = process.env.NPM_CONFIG_PREFIX
    const prevLowerPrefix = process.env.npm_config_prefix
    process.env.NPM_CONFIG_PREFIX = npmPrefix
    delete process.env.npm_config_prefix
    try {
      const doctorRes = await runCli(['doctor', '--scope', 'plugins', '--json'], {
        cwd: projectDir,
      })
      expect(doctorRes.exitCode).toBe(EXIT_CODES.OK)
      const loaded = (
        JSON.parse(doctorRes.stdout).data as {
          loaded: Array<{ plugin_id: string; service: string }>
        }
      ).loaded
      expect(loaded.map((p) => p.service)).toEqual(
        expect.arrayContaining(['localdemo', 'globaldemo']),
      )
    } finally {
      if (prevPrefix === undefined) delete process.env.NPM_CONFIG_PREFIX
      else process.env.NPM_CONFIG_PREFIX = prevPrefix
      if (prevLowerPrefix === undefined) delete process.env.npm_config_prefix
      else process.env.npm_config_prefix = prevLowerPrefix
    }
  })
})
