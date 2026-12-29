import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getStringFlag } from '../../core/argv.js'
import { CLI_API_VERSION, CLI_VERSION } from '../../core/constants.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import {
  OFFICIAL_CLI_PLUGINS,
  loadPluginsIntoRegistry,
  resolveOfficialPlugin,
  type OfficialCliPluginMeta,
} from '../../core/plugins.js'
import type { CommandRegistry } from '../../core/registry.js'
import type { SelfUpdateSpawnFn } from '../../core/self-update.js'
import { cloneBuiltinSurface } from './base.js'

const PLUGIN_LIST_SPEC: CommandSpec = {
  id: 'plugin.list',
  path: ['plugin', 'list'],
  summary:
    'List discovered CLI plugins and official optional ops plugins (patrol) with install status, version, and install commands',
  inputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      'plugins-dir': { type: 'string', description: 'Optional directory containing plugin manifest(s)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      cli_api: { type: 'string' },
      plugins: { type: 'array' },
      platform_plugins: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting installed optional CLI plugins (ops patrol & custom .aisaas/plugins/*) and diagnosing rejected plugins'],
  avoidWhen: [],
  examples: ['aisaaskit plugin list --json'],
}

const PLUGIN_INSTALL_SPEC: CommandSpec = {
  id: 'plugin.install',
  path: ['plugin', 'install'],
  summary:
    'Install an official optional AISaaS CLI plugin (patrol) globally via npm aligned with the current CLI version',
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description:
          'Official optional plugin domain or package name (patrol, ops.patrol, or @aisaaskit/plugin-patrol)',
      },
      registry: {
        type: 'string',
        description: 'Optional npm registry URL override (passed to npm via --registry)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      target: { type: 'string' },
      domain: { type: 'string' },
      service: { type: 'string' },
      kind: { type: 'string' },
      plugin_id: { type: 'string' },
      package_name: { type: 'string' },
      package_spec: { type: 'string' },
      version: { type: 'string' },
      registry: { type: ['string', 'null'] },
      dry_run: { type: 'boolean' },
      installed: { type: 'boolean' },
      command: { type: 'string' },
      npm_args: { type: 'array', items: { type: 'string' } },
      verify_command: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Installing official optional CLI plugins (ops patrol)'],
  avoidWhen: ['Installing arbitrary third-party npm packages'],
  examples: [
    'aisaaskit plugin install patrol --dry-run --json',
    'aisaaskit plugin install patrol --json',
    'aisaaskit plugin install @aisaaskit/plugin-patrol --registry https://registry.npmjs.org --dry-run --json',
  ],
}

export type PluginInstallSpawnFn = SelfUpdateSpawnFn

export interface PluginInstallResult {
  target: string
  domain: string
  service: string
  kind: OfficialCliPluginMeta['kind']
  plugin_id: string
  package_name: string
  package_spec: string
  version: string
  skill_id: string
  sdk_packages: string[]
  registry: string | null
  dry_run: boolean
  installed: boolean
  already_installed: boolean
  installed_version: string | null
  command: string
  npm_args: string[]
  npm_exit_code: number | null
  stdout?: string
  verify_command: string
}

export function installOfficialPlugin(opts: {
  target: string
  registry?: string
  dryRun?: boolean
  cwd?: string
  cliVersion?: string
  alreadyInstalled?: boolean
  installedVersion?: string | null
  spawnFn?: PluginInstallSpawnFn
  npmBin?: string
}): PluginInstallResult {
  const rawTarget = opts.target.trim()
  const supportedList = OFFICIAL_CLI_PLUGINS.map((p) => {
    const shortName = p.service.includes('.') ? p.service.split('.').at(-1)! : p.domain
    return `${shortName} (${p.package_name})`
  }).join(', ')
  const supportedTargets = OFFICIAL_CLI_PLUGINS.map((p) => ({
    domain: p.domain,
    service: p.service,
    kind: p.kind,
    package_name: p.package_name,
    plugin_id: p.plugin_id,
    install_command: p.install_command,
  }))

  if (!rawTarget) {
    throw new CliExecutionError({
      code: 'INVALID_ARGUMENT',
      category: 'args',
      reason: 'Missing plugin target. Specify an official optional plugin to install.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Supported official plugins: ${supportedList}. Example: \`aisaaskit plugin install patrol\`.`,
      data: {
        target: null,
        supported_targets: supportedTargets,
      },
    })
  }

  const loweredTarget = rawTarget.toLowerCase()
  if (
    loweredTarget === 'game' ||
    loweredTarget === 'ml' ||
    loweredTarget === '@aisaaskit/plugin-game' ||
    loweredTarget === '@aisaaskit/plugin-ml' ||
    loweredTarget === 'aisaaskit-plugin-game' ||
    loweredTarget === 'aisaas-plugin-game' ||
    loweredTarget === 'aisaaskit-plugin-ml' ||
    loweredTarget === 'aisaas-plugin-ml'
  ) {
    throw new CliExecutionError({
      code: 'INVALID_ARGUMENT',
      category: 'args',
      reason: `"${rawTarget}" is now a built-in first-class AISaaS CLI domain and no longer requires a plugin.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Run \`aisaaskit ${loweredTarget.includes('ml') ? 'ml' : 'game'} --help\` directly. Supported optional plugins: ${supportedList}.`,
      data: {
        target: rawTarget,
        supported_targets: supportedTargets,
      },
    })
  }

  const plugin = resolveOfficialPlugin(rawTarget)
  if (!plugin) {
    throw new CliExecutionError({
      code: 'INVALID_ARGUMENT',
      category: 'args',
      reason: `Unknown official plugin "${rawTarget}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Supported official plugins: ${supportedList}. Example: \`aisaaskit plugin install patrol\`.`,
      data: {
        target: rawTarget,
        supported_targets: supportedTargets,
      },
    })
  }

  let normalizedRegistry: string | null = null
  if (opts.registry !== undefined) {
    const trimmed = opts.registry.trim()
    if (!trimmed || /[\r\n\0\s]/.test(trimmed)) {
      throw new CliExecutionError({
        code: 'INVALID_ARGUMENT',
        category: 'args',
        reason: `Invalid --registry "${opts.registry}". Expected a valid http(s) npm registry URL.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass an npm registry URL such as `--registry https://registry.npmjs.org`.',
      })
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(trimmed)
    } catch {
      throw new CliExecutionError({
        code: 'INVALID_ARGUMENT',
        category: 'args',
        reason: `Invalid --registry "${opts.registry}". Expected a valid http(s) npm registry URL.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Pass an npm registry URL such as `--registry https://registry.npmjs.org`.',
      })
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new CliExecutionError({
        code: 'INVALID_ARGUMENT',
        category: 'args',
        reason: `Invalid --registry protocol "${parsedUrl.protocol}". Expected https: or http:.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    normalizedRegistry = parsedUrl.href.replace(/\/+$/, '')
  }

  const version = opts.cliVersion ?? CLI_VERSION
  const packageSpec = `${plugin.package_name}@${version}`
  const npmArgs = [
    'install',
    '-g',
    packageSpec,
    ...(normalizedRegistry ? ['--registry', normalizedRegistry] : []),
  ]
  const plannedCommand = `npm ${npmArgs.join(' ')}`
  const baseResult: PluginInstallResult = {
    target: rawTarget,
    domain: plugin.domain,
    service: plugin.service,
    kind: plugin.kind,
    plugin_id: plugin.plugin_id,
    package_name: plugin.package_name,
    package_spec: packageSpec,
    version,
    skill_id: plugin.skill_id,
    sdk_packages: [...plugin.sdk_packages],
    registry: normalizedRegistry,
    dry_run: Boolean(opts.dryRun),
    installed: false,
    already_installed: Boolean(opts.alreadyInstalled),
    installed_version: opts.installedVersion ?? null,
    command: plannedCommand,
    npm_args: npmArgs,
    npm_exit_code: null,
    verify_command: `aisaaskit ${plugin.domain} --help`,
  }

  if (opts.dryRun) {
    return baseResult
  }

  const spawnFn: PluginInstallSpawnFn = opts.spawnFn ?? spawnSync
  const npmBin = opts.npmBin ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm')
  const res = spawnFn(npmBin, npmArgs, {
    cwd: opts.cwd ?? process.cwd(),
    env: { ...process.env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180_000,
  })
  const exitCode = res.status ?? (res.error ? 1 : 0)
  if (res.error || exitCode !== 0) {
    const errText =
      res.error?.message ||
      String(res.stderr ?? res.stdout ?? '').trim() ||
      `npm exited with code ${exitCode}`
    throw new CliExecutionError({
      code: 'PLUGIN_INSTALL_FAILED',
      category: 'execution',
      reason: `Failed to install ${packageSpec} via npm: ${errText.slice(0, 240)}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
      hint: `Retry manually with \`${plannedCommand}\`.`,
      data: {
        ...baseResult,
        npm_exit_code: exitCode,
        stderr: String(res.stderr ?? '').trim(),
        stdout: String(res.stdout ?? '').trim(),
      },
    })
  }

  return {
    ...baseResult,
    installed: true,
    npm_exit_code: 0,
    stdout: String(res.stdout ?? '').trim(),
  }
}

export function registerPluginService(
  registry: CommandRegistry,
  opts?: { pluginInstallSpawnFn?: PluginInstallSpawnFn },
): void {
  registry.registerService('plugin', 'builtin')

  registry.register(
    PLUGIN_LIST_SPEC,
    (ctx) => {
      const explicitDir = getStringFlag(ctx.flags, 'plugins-dir')
      const dirFlag = getStringFlag(ctx.flags, 'dir')
      let statuses = ctx.pluginStatuses
      if (explicitDir || dirFlag) {
        const scanCwd = dirFlag ? resolve(ctx.cwd, dirFlag) : ctx.cwd
        const tempReg = cloneBuiltinSurface(ctx.registry)
        statuses = loadPluginsIntoRegistry(tempReg, scanCwd, explicitDir ? [explicitDir] : [])
      }
      const platformPlugins = OFFICIAL_CLI_PLUGINS.filter((p) => p.kind === 'platform_ops').map(
        (p) => {
          const loaded = statuses.find(
            (s) =>
              s.status === 'loaded' &&
              (s.service === p.service || s.plugin_id === p.plugin_id),
          )
          return {
            domain: p.domain,
            service: p.service,
            package_name: p.package_name,
            plugin_id: p.plugin_id,
            skill_id: p.skill_id,
            summary: p.summary,
            installed: Boolean(loaded),
            version: loaded ? loaded.version : null,
            command_count: loaded ? loaded.command_count : 0,
            install_command: p.install_command,
            npm_install_command: `npm install -g ${p.package_name}@${CLI_VERSION}`,
          }
        },
      )
      return okResult(PLUGIN_LIST_SPEC.id, {
        cli_api: CLI_API_VERSION,
        total: statuses.length,
        loaded_count: statuses.filter((s) => s.status === 'loaded').length,
        rejected_count: statuses.filter((s) => s.status === 'rejected').length,
        plugins: statuses,
        platform_plugins: platformPlugins,
      })
    },
    { service: 'plugin', owner: 'builtin' },
  )

  registry.register(
    PLUGIN_INSTALL_SPEC,
    (ctx) => {
      const target = getStringFlag(ctx.flags, 'target') ?? ctx.positionals[0] ?? ''
      const registryUrl = getStringFlag(ctx.flags, 'registry')
      const resolved = resolveOfficialPlugin(target)
      const loadedEntry = resolved
        ? ctx.pluginStatuses.find(
            (s) =>
              s.status === 'loaded' &&
              (s.service === resolved.service ||
                s.service === resolved.domain ||
                s.plugin_id === resolved.plugin_id),
          )
        : undefined
      const data = installOfficialPlugin({
        target,
        registry: registryUrl,
        dryRun: ctx.dryRun,
        cwd: ctx.cwd,
        alreadyInstalled: Boolean(loadedEntry),
        installedVersion: loadedEntry ? loadedEntry.version : null,
        spawnFn: opts?.pluginInstallSpawnFn ?? ctx.selfUpdateSpawnFn,
      })
      return okResult(PLUGIN_INSTALL_SPEC.id, data, { verdict: 'passed' })
    },
    { service: 'plugin', owner: 'builtin' },
  )
}
