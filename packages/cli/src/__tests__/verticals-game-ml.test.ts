import type { SpawnSyncReturns } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { CLI_VERSION, resolveMonorepoRoot } from '../core/constants.js'
import { formatHuman } from '../core/format.js'
import {
  OFFICIAL_CLI_PLUGINS,
  resolveOfficialPlugin,
  resolveSubNamespacePlugin,
} from '../core/plugins.js'
import { runCli, type PluginInstallSpawnFn } from '../index.js'

const REPO_ROOT = resolveMonorepoRoot()
const PLUGINS_ROOT = resolve(REPO_ROOT, 'plugins')

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, '')
}

function makeSpawnReturn(partial?: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> {
  return {
    pid: 12345,
    output: ['', partial?.stdout ?? '', partial?.stderr ?? ''],
    stdout: partial?.stdout ?? '',
    stderr: partial?.stderr ?? '',
    status: partial?.status ?? 0,
    signal: null,
    ...(partial?.error ? { error: partial.error } : {}),
  }
}

describe('Built-in game & ml domains, official ops patrol plugin registry, help UX & plugin commands', () => {
  it('1. exports OFFICIAL_CLI_PLUGINS (ops patrol only) & resolvers, depends on @aisaaskit/game-sdk, and stays decoupled from @aisaaskit/plugin-patrol', () => {
    expect(OFFICIAL_CLI_PLUGINS.map((p) => [p.domain, p.service, p.kind])).toEqual([
      ['ops patrol', 'ops.patrol', 'platform_ops'],
    ])
    expect(OFFICIAL_CLI_PLUGINS[0]).toMatchObject({
      domain: 'ops patrol',
      service: 'ops.patrol',
      kind: 'platform_ops',
      plugin_id: 'aisaaskit-plugin-patrol',
      package_name: '@aisaaskit/plugin-patrol',
      install_command: 'aisaaskit plugin install patrol',
      sdk_packages: [],
      skill_id: 'aisaaskit-platform-evolve',
    })

    expect(resolveOfficialPlugin('patrol')?.package_name).toBe('@aisaaskit/plugin-patrol')
    expect(resolveOfficialPlugin('@aisaaskit/plugin-patrol')?.kind).toBe('platform_ops')
    expect(resolveOfficialPlugin('aisaaskit-plugin-patrol')?.domain).toBe('ops patrol')
    expect(resolveOfficialPlugin('patrol-loop')?.domain).toBe('ops patrol')
    expect(resolveOfficialPlugin('ops.patrol')?.service).toBe('ops.patrol')
    expect(resolveOfficialPlugin('ops patrol')?.service).toBe('ops.patrol')

    expect(resolveOfficialPlugin('game')).toBeUndefined()
    expect(resolveOfficialPlugin('@aisaaskit/plugin-game')).toBeUndefined()
    expect(resolveOfficialPlugin('aisaaskit-plugin-game')).toBeUndefined()
    expect(resolveOfficialPlugin('ml')).toBeUndefined()
    expect(resolveOfficialPlugin('@aisaaskit/plugin-ml')).toBeUndefined()
    expect(resolveOfficialPlugin('aisaaskit-plugin-ml')).toBeUndefined()
    expect(resolveOfficialPlugin('unknown-plugin')).toBeUndefined()
    expect(resolveOfficialPlugin('')).toBeUndefined()

    expect(resolveSubNamespacePlugin(['ops', 'patrol'])?.domain).toBe('ops patrol')
    expect(resolveSubNamespacePlugin(['ops', 'patrol', 'status'])?.service).toBe('ops.patrol')
    expect(resolveSubNamespacePlugin(['game', 'build'])).toBeUndefined()
    expect(resolveSubNamespacePlugin(['ml', 'model'])).toBeUndefined()

    // @aisaaskit/cli depends natively on @aisaaskit/game-sdk while staying decoupled from plugin packages
    const cliPkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'packages', 'cli', 'package.json'), 'utf8'),
    ) as Record<string, Record<string, string> | undefined>
    expect(cliPkg.dependencies?.['@aisaaskit/game-sdk']).toBeTruthy()
    for (const bucket of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
      const deps = cliPkg[bucket] ?? {}
      expect(deps['@aisaaskit/plugin-game']).toBeUndefined()
      expect(deps['@aisaaskit/plugin-ml']).toBeUndefined()
      expect(deps['@aisaaskit/plugin-patrol']).toBeUndefined()
    }
  })

  it('2. surfaces game (8) & ml (11) with numeric counts in default `--help` DOMAINS table at COLUMNS=80 (<=24 lines, <=78 cols) & COLUMNS=160 WITHOUT any pluginDirs', async () => {
    const withoutPlugins = await runCli([], { cwd: '/tmp' })
    expect(withoutPlugins.exitCode).toBe(EXIT_CODES.OK)

    const withPlugins = await runCli([], { cwd: '/tmp', pluginDirs: [PLUGINS_ROOT] })
    expect(withPlugins.exitCode).toBe(EXIT_CODES.OK)

    for (const [label, res] of [
      ['without-plugins', withoutPlugins],
      ['with-plugins', withPlugins],
    ] as const) {
      for (const cols of [80, 160] as const) {
        const rendered = formatHuman(res.result, { color: false, maxWidth: cols })
        const lines = rendered.trimEnd().split('\n')

        expect(lines.length, `${label} COLUMNS=${cols} exceeded 24 lines`).toBeLessThanOrEqual(24)
        expect(rendered, `${label} COLUMNS=${cols} unexpectedly truncated`).not.toContain('…')
        expect(rendered).toContain('DOMAINS')
        expect(rendered).toMatch(/^\s{2}game\s+9\s+/m)
        expect(rendered).toMatch(/^\s{2}ml\s+15\s+/m)
        expect(rendered).not.toMatch(/^\s{2}(?:game|ml)\s+plugin\s+/m)

        const maxAllowed = cols === 80 ? 78 : cols
        for (const line of lines) {
          const plain = stripAnsi(line)
          expect(
            plain.length,
            `${label} COLUMNS=${cols} line exceeded ${maxAllowed} (${plain.length}): "${plain}"`,
          ).toBeLessThanOrEqual(maxAllowed)
        }

        const hangingLines = lines.filter((l) => /^\s{12,}\S/.test(stripAnsi(l)))
        expect(hangingLines, `${label} COLUMNS=${cols} wrapped table cells`).toEqual([])
      }
    }
  })

  it('3. expands `--help --all` into 7 aligned section tables including GAME & ML SUB-RESOURCES without pluginDirs, while ops patrol toggles plugin -> 23 when loaded', async () => {
    const withoutPlugins = await runCli(['--help', '--all'], { cwd: '/tmp' })
    expect(withoutPlugins.exitCode).toBe(EXIT_CODES.OK)
    expect(withoutPlugins.stdout).toContain('DOMAINS (7 FIRST-CLASS PILLARS)')
    expect(withoutPlugins.stdout).toContain('PROJECT SUB-RESOURCES')
    expect(withoutPlugins.stdout).toContain('CONSOLE SUB-RESOURCES')
    expect(withoutPlugins.stdout).toContain('OPS SUB-RESOURCES')
    expect(withoutPlugins.stdout).toContain('DISCOVER & GROWTH SUB-RESOURCES')
    expect(withoutPlugins.stdout).toContain('GAME & ML SUB-RESOURCES')
    expect(withoutPlugins.stdout).toContain('CLI TOOLS')
    expect(withoutPlugins.stdout).not.toContain('VERTICALS (OPTIONAL PLUGINS)')
    expect(withoutPlugins.stdout).not.toContain('PLATFORM SUB-RESOURCES')
    expect(withoutPlugins.stdout).not.toContain('PLUGINS & CAPABILITIES')
    expect(withoutPlugins.stdout).not.toContain('@aisaaskit/plugin-game')
    expect(withoutPlugins.stdout).not.toContain('@aisaaskit/plugin-ml')

    expect(withoutPlugins.stdout).toMatch(/^\s{2}game\s+9\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}ml\s+15\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}game policy\s+2\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}game ads\s+1\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}ml provider\s+2\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}ml dataset\s+4\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}ml model\s+9\s+/m)
    expect(withoutPlugins.stdout).toMatch(
      /^\s{2}ops patrol\s+plugin\s+.*\(plugin: @aisaaskit\/plugin-patrol\)/m,
    )
    expect(withoutPlugins.stdout).toMatch(/^\s{2}console ai\s+15\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}discover wiki\s+23\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}growth mail\s+6\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}skill\s+8\s+/m)
    expect(withoutPlugins.stdout).toMatch(/^\s{2}plugin\s+2\s+/m)
    expect(withoutPlugins.stdout).not.toMatch(/^\s{2}mcp\s+/m)

    for (const cols of [80, 160] as const) {
      const renderedAll = formatHuman(withoutPlugins.result, { color: false, maxWidth: cols })
      expect(renderedAll).not.toContain('…')
      expect(renderedAll).toContain('GAME & ML SUB-RESOURCES')
      for (const line of renderedAll.split('\n')) {
        expect(stripAnsi(line).length).toBeLessThanOrEqual(cols)
      }
    }

    const withPlugins = await runCli(['--help', '--all'], {
      cwd: '/tmp',
      pluginDirs: [PLUGINS_ROOT],
    })
    expect(withPlugins.exitCode).toBe(EXIT_CODES.OK)
    expect(withPlugins.stdout).toContain('GAME & ML SUB-RESOURCES')
    expect(withPlugins.stdout).toContain('OPS SUB-RESOURCES')
    expect(withPlugins.stdout).not.toContain('VERTICALS (OPTIONAL PLUGINS)')
    expect(withPlugins.stdout).toMatch(/^\s{2}game\s+9\s+/m)
    expect(withPlugins.stdout).toMatch(/^\s{2}ml\s+15\s+/m)
    expect(withPlugins.stdout).toMatch(/^\s{2}ops patrol\s+24\s+/m)
    expect(withPlugins.stdout).not.toContain('@aisaaskit/plugin-game')
    expect(withPlugins.stdout).not.toContain('@aisaaskit/plugin-ml')
    expect(withPlugins.stdout).not.toContain('@aisaaskit/plugin-patrol')

    const headerLines = withPlugins.stdout
      .split('\n')
      .filter((l) => /^\s+(?:DOMAIN|SUB-RESOURCE|TOOL)\s+CMDS\s+SUMMARY/.test(l))
    expect(headerLines.length).toBe(7)
    expect(new Set(headerLines.map((l) => l.indexOf('CMDS'))).size).toBe(1)
    expect(new Set(headerLines.map((l) => l.indexOf('SUMMARY'))).size).toBe(1)
  })

  it('4. dispatches built-in game & ml natively with zero plugins, while uninstalled ops patrol returns friendly --help and OPS_PLUGIN_NOT_INSTALLED (exit 3)', async () => {
    const gameHelp = await runCli(['game', '--help'], { cwd: '/tmp' })
    expect(gameHelp.exitCode).toBe(EXIT_CODES.OK)
    expect(gameHelp.stdout).toContain('aisaaskit game')
    expect(gameHelp.stdout).toContain('game add')
    expect(gameHelp.stdout).not.toContain('plugin · not installed')

    const mlHelp = await runCli(['ml', '--help'], { cwd: '/tmp' })
    expect(mlHelp.exitCode).toBe(EXIT_CODES.OK)
    expect(mlHelp.stdout).toContain('aisaaskit ml')
    expect(mlHelp.stdout).not.toContain('plugin · not installed')

    const schemaGame = await runCli(['schema', 'game', '--json'], { cwd: '/tmp' })
    expect(schemaGame.exitCode).toBe(EXIT_CODES.OK)
    const schemaGameData = JSON.parse(schemaGame.stdout).data as { service: string; owner: string }
    expect(schemaGameData).toMatchObject({ service: 'game', owner: 'builtin' })

    const schemaMl = await runCli(['schema', 'ml', '--json'], { cwd: '/tmp' })
    expect(schemaMl.exitCode).toBe(EXIT_CODES.OK)
    const schemaMlData = JSON.parse(schemaMl.stdout).data as { service: string; owner: string }
    expect(schemaMlData).toMatchObject({ service: 'ml', owner: 'builtin' })

    // Invalid subcommands under built-in game / ml or unknown top-level domains return UNKNOWN_COMMAND (exit 2)
    for (const badArgv of [
      ['game', 'nonexistent-subcmd', '--json'],
      ['ml', 'nonexistent-subcmd', '--json'],
      ['nonexistent-domain', '--json'],
    ]) {
      const unknownRes = await runCli(badArgv, { cwd: '/tmp' })
      expect(unknownRes.exitCode, badArgv.join(' ')).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(unknownRes.stdout).error.code).toBe('UNKNOWN_COMMAND')
    }

    // Explicit `--help` on uninstalled ops patrol plugin exits 0 with friendly install overview
    const patrolHumanHelp = await runCli(['ops', 'patrol', '--help'], { cwd: '/tmp' })
    expect(patrolHumanHelp.exitCode).toBe(EXIT_CODES.OK)
    expect(patrolHumanHelp.stdout).toContain('aisaaskit ops patrol')
    expect(patrolHumanHelp.stdout).toContain('plugin · not installed')
    expect(patrolHumanHelp.stdout).toContain('aisaaskit plugin install patrol')
    expect(patrolHumanHelp.stdout).toContain('@aisaaskit/plugin-patrol')

    const patrolJsonHelp = await runCli(['ops', 'patrol', '--help', '--json'], { cwd: '/tmp' })
    expect(patrolJsonHelp.exitCode).toBe(EXIT_CODES.OK)
    const helpEnv = CliEnvelopeSchema.parse(JSON.parse(patrolJsonHelp.stdout))
    expect(helpEnv.ok).toBe(true)
    expect(helpEnv.data).toMatchObject({
      level: 'plugin_not_installed',
      domain: 'ops patrol',
      installed: false,
      install_command: 'aisaaskit plugin install patrol',
    })

    // Optional ops sub-plugin (`ops patrol`) returns OPS_PLUGIN_NOT_INSTALLED (exit 3) when uninstalled without --help
    const missingPatrol = await runCli(['ops', 'patrol', '--json'], { cwd: '/tmp' })
    expect(missingPatrol.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
    const missingPatrolEnv = CliEnvelopeSchema.parse(JSON.parse(missingPatrol.stdout))
    expect(missingPatrolEnv.error?.code).toBe('OPS_PLUGIN_NOT_INSTALLED')
    expect(missingPatrolEnv.data).toMatchObject({
      domain: 'ops patrol',
      service: 'ops.patrol',
      package_name: '@aisaaskit/plugin-patrol',
      install_command: 'aisaaskit plugin install patrol',
    })
  })

  it('5. reports only `platform_plugins` (`ops patrol`) in `plugin list` (0/1 -> 1/1 loaded) with zero `verticals`, `game`, or `ml` entries', async () => {
    const emptyRes = await runCli(['plugin', 'list', '--json'], { cwd: '/tmp' })
    expect(emptyRes.exitCode).toBe(EXIT_CODES.OK)
    const emptyEnv = CliEnvelopeSchema.parse(JSON.parse(emptyRes.stdout))
    const emptyData = emptyEnv.data as Record<string, unknown> & {
      plugins: unknown[]
      platform_plugins: Array<{
        domain: string
        service: string
        package_name: string
        plugin_id: string
        installed: boolean
        version: string | null
        command_count: number
        install_command: string
      }>
    }
    expect(emptyData).not.toHaveProperty('verticals')
    expect(emptyData.plugins).toEqual([])
    expect(emptyData.platform_plugins).toHaveLength(1)
    expect(emptyData.platform_plugins[0]).toMatchObject({
      domain: 'ops patrol',
      service: 'ops.patrol',
      package_name: '@aisaaskit/plugin-patrol',
      plugin_id: 'aisaaskit-plugin-patrol',
      installed: false,
      version: null,
      command_count: 0,
      install_command: 'aisaaskit plugin install patrol',
    })

    // Human rendering produces ONE unified table with patrol install tip when uninstalled
    const emptyHuman = await runCli(['plugin', 'list'], { cwd: '/tmp' })
    expect(emptyHuman.exitCode).toBe(EXIT_CODES.OK)
    expect(emptyHuman.stdout).toContain('0/1 loaded')
    expect(emptyHuman.stdout).toContain('DOMAIN')
    expect(emptyHuman.stdout).toContain('KIND')
    expect(emptyHuman.stdout).toContain('@aisaaskit/plugin-patrol')
    expect(emptyHuman.stdout).toContain('not installed')
    expect(emptyHuman.stdout).toContain('Tip: Run aisaaskit plugin install patrol to install.')
    expect(emptyHuman.stdout).not.toContain('@aisaaskit/plugin-game')
    expect(emptyHuman.stdout).not.toContain('@aisaaskit/plugin-ml')
    expect(emptyHuman.stdout).not.toMatch(/\bgame\b/)
    expect(emptyHuman.stdout).not.toMatch(/\bml\b/)

    // With bundled patrol plugin loaded: single unified table, 2/2 loaded (patrol + pseo), 24 patrol commands, no install tip
    const loadedHuman = await runCli(['plugin', 'list'], {
      cwd: '/tmp',
      pluginDirs: [PLUGINS_ROOT],
    })
    expect(loadedHuman.exitCode).toBe(EXIT_CODES.OK)
    expect(loadedHuman.stdout).toContain('2/2 loaded')
    expect(loadedHuman.stdout).toContain('ops patrol')
    expect(loadedHuman.stdout).toContain('@aisaaskit/plugin-patrol')
    expect(loadedHuman.stdout).toContain(CLI_VERSION)
    expect(loadedHuman.stdout).toContain('24')
    expect(loadedHuman.stdout).toContain('loaded')
    expect(loadedHuman.stdout).not.toContain('Tip:')
    expect(loadedHuman.stdout).not.toContain('@aisaaskit/plugin-game')
    expect(loadedHuman.stdout).not.toContain('@aisaaskit/plugin-ml')

    const loadedRes = await runCli(['plugin', 'list', '--json'], {
      cwd: '/tmp',
      pluginDirs: [PLUGINS_ROOT],
    })
    expect(loadedRes.exitCode).toBe(EXIT_CODES.OK)
    const loadedData = JSON.parse(loadedRes.stdout).data as Record<string, unknown> & {
      loaded_count: number
      platform_plugins: Array<{
        domain: string
        installed: boolean
        version: string | null
        command_count: number
      }>
    }
    expect(loadedData).not.toHaveProperty('verticals')
    expect(loadedData.loaded_count).toBe(2)
    expect(loadedData.platform_plugins).toEqual([
      expect.objectContaining({
        domain: 'ops patrol',
        installed: true,
        version: CLI_VERSION,
        command_count: 24,
      }),
    ])
  })

  it('6. supports `plugin install patrol` (--dry-run, --registry, injectable spawn runner) and rejects built-in game/ml & invalid targets with INVALID_ARGUMENT (exit 2)', async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const spySpawn: PluginInstallSpawnFn = (bin, args) => {
      calls.push({ bin, args: [...args] })
      return makeSpawnReturn({ stdout: 'added 1 package\n', status: 0 })
    }

    // Dry-run never spawns npm and aligns package version to CLI_VERSION
    for (const target of ['patrol', '@aisaaskit/plugin-patrol'] as const) {
      const dryRes = await runCli(['plugin', 'install', target, '--dry-run', '--json'], {
        cwd: '/tmp',
        pluginInstallSpawnFn: spySpawn,
      })
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(dryRes.stdout))
      expect(env.ok).toBe(true)
      expect(env.data).toMatchObject({
        domain: 'ops patrol',
        service: 'ops.patrol',
        package_name: '@aisaaskit/plugin-patrol',
        package_spec: `@aisaaskit/plugin-patrol@${CLI_VERSION}`,
        version: CLI_VERSION,
        dry_run: true,
        installed: false,
        command: `npm install -g @aisaaskit/plugin-patrol@${CLI_VERSION}`,
        npm_args: ['install', '-g', `@aisaaskit/plugin-patrol@${CLI_VERSION}`],
      })
    }
    expect(calls).toHaveLength(0)

    // --registry override in --dry-run
    const regDry = await runCli(
      [
        'plugin',
        'install',
        'patrol',
        '--registry',
        'https://registry.npmmirror.com/',
        '--dry-run',
        '--json',
      ],
      { cwd: '/tmp', pluginInstallSpawnFn: spySpawn },
    )
    expect(regDry.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(regDry.stdout).data).toMatchObject({
      registry: 'https://registry.npmmirror.com',
      command: `npm install -g @aisaaskit/plugin-patrol@${CLI_VERSION} --registry https://registry.npmmirror.com`,
      npm_args: [
        'install',
        '-g',
        `@aisaaskit/plugin-patrol@${CLI_VERSION}`,
        '--registry',
        'https://registry.npmmirror.com',
      ],
    })
    expect(calls).toHaveLength(0)

    // Live install via injectable spawn runner
    const liveRes = await runCli(
      ['plugin', 'install', 'patrol', '--registry', 'https://registry.npmjs.org', '--json'],
      { cwd: '/tmp', pluginInstallSpawnFn: spySpawn },
    )
    expect(liveRes.exitCode).toBe(EXIT_CODES.OK)
    const liveEnv = CliEnvelopeSchema.parse(JSON.parse(liveRes.stdout))
    expect(liveEnv.data).toMatchObject({
      domain: 'ops patrol',
      package_spec: `@aisaaskit/plugin-patrol@${CLI_VERSION}`,
      dry_run: false,
      installed: true,
      npm_exit_code: 0,
      stdout: 'added 1 package',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual([
      'install',
      '-g',
      `@aisaaskit/plugin-patrol@${CLI_VERSION}`,
      '--registry',
      'https://registry.npmjs.org',
    ])

    // Failed npm spawn returns structured EXECUTION_FAILED error
    const failSpawn: PluginInstallSpawnFn = () =>
      makeSpawnReturn({ status: 1, stderr: 'E404 Not Found' })
    const failRes = await runCli(['plugin', 'install', 'patrol', '--json'], {
      cwd: '/tmp',
      pluginInstallSpawnFn: failSpawn,
    })
    expect(failRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
    const failEnv = CliEnvelopeSchema.parse(JSON.parse(failRes.stdout))
    expect(failEnv.ok).toBe(false)
    expect(failEnv.error?.code).toBe('PLUGIN_INSTALL_FAILED')
    expect(failEnv.error?.retryable).toBe(true)

    // Built-in game & ml explain they are now built-in CLI domains with INVALID_ARGUMENT (exit 2)
    for (const builtinTarget of ['game', 'ml'] as const) {
      const builtinRes = await runCli(['plugin', 'install', builtinTarget, '--json'], {
        cwd: '/tmp',
        pluginInstallSpawnFn: spySpawn,
      })
      expect(builtinRes.exitCode, builtinTarget).toBe(EXIT_CODES.INVALID_ARGS)
      const builtinEnv = CliEnvelopeSchema.parse(JSON.parse(builtinRes.stdout))
      expect(builtinEnv.ok).toBe(false)
      expect(builtinEnv.error?.code).toBe('INVALID_ARGUMENT')
      expect(`${builtinEnv.error?.reason ?? ''} ${builtinEnv.error?.hint ?? ''}`).toMatch(
        /built-in/i,
      )
    }

    // Unknown target, missing target, and invalid --registry return INVALID_ARGUMENT (exit 2)
    for (const badArgv of [
      ['plugin', 'install', 'unknown-vertical', '--json'],
      ['plugin', 'install', '--json'],
      ['plugin', 'install', 'patrol', '--registry', 'ftp://bad.example', '--json'],
    ]) {
      const badRes = await runCli(badArgv, { cwd: '/tmp', pluginInstallSpawnFn: spySpawn })
      expect(badRes.exitCode, badArgv.join(' ')).toBe(EXIT_CODES.INVALID_ARGS)
      const badEnv = CliEnvelopeSchema.parse(JSON.parse(badRes.stdout))
      expect(badEnv.ok).toBe(false)
      expect(badEnv.error?.code).toBe('INVALID_ARGUMENT')
    }

    // Contract compliance check: `doctor --scope contract --json` passes cleanly with plugin.install
    const contractRes = await runCli(['doctor', '--scope', 'contract', '--json'], {
      cwd: REPO_ROOT,
    })
    expect(contractRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(contractRes.stdout).data.healthy).toBe(true)
  })
})
