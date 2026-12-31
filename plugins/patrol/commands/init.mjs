import { runPatrolInit } from '../dist/patrol-init.js'

function getFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined && flags[key] !== null && flags[key] !== '') {
      return flags[key]
    }
  }
  return undefined
}

function resolveAllowInsecureHttp(flags = {}, ctx = {}) {
  const raw =
    flags['allow-insecure-http'] ??
    flags.allow_insecure_http ??
    ctx.allowInsecureHttp ??
    ctx.allow_insecure_http
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'boolean') return raw
  return String(raw).trim().toLowerCase() === 'true' || String(raw).trim() === '1'
}

export async function execute(commandId, ctx = {}) {
  if (commandId !== 'ops.patrol.init' && commandId !== 'patrol.init') {
    throw new Error(`Unknown patrol init command: ${commandId}`)
  }

  const flags = ctx.flags ?? {}
  const dryRun = Boolean(ctx.dryRun || flags['dry-run'] || flags.dryRun || flags.dry_run)
  const yes = Boolean(ctx.yes || ctx.nonInteractive || flags.yes || flags['non-interactive'])
  const force = Boolean(flags.force)
  const skipPing = Boolean(flags['skip-ping'] || flags.skip_ping || ctx.skipPing)
  const isJsonOutput =
    Boolean(flags.json) ||
    flags.format === 'json' ||
    flags.format === 'jsonl' ||
    ctx.format === 'json' ||
    ctx.format === 'jsonl'

  return runPatrolInit({
    cwd: ctx.cwd ?? process.cwd(),
    ...(ctx.envVars ? { envVars: ctx.envVars } : {}),
    harness: getFlag(flags, 'harness', 'executor'),
    autonomy: getFlag(flags, 'autonomy'),
    configPath: getFlag(flags, 'config', 'agents-config', 'agents_config', 'file'),
    runnerId: getFlag(flags, 'runner-id', 'runner_id'),
    targetEnv: getFlag(flags, 'env', 'console-env', 'console_env') ?? ctx.consoleEnv ?? ctx.env,
    yes,
    force,
    dryRun,
    skipPing,
    interactive: isJsonOutput ? false : ctx.interactive,
    baseUrl: getFlag(flags, 'url', 'dashboard-url', 'dashboard_url') ?? ctx.url,
    token: getFlag(flags, 'token') ?? ctx.token,
    workspaceId: getFlag(flags, 'workspace') ?? ctx.workspace ?? ctx.workspaceId,
    contextName: getFlag(flags, 'context') ?? ctx.context ?? ctx.contextName,
    envFilePath: getFlag(flags, 'env-file', 'env_file'),
    allowInsecureHttp: resolveAllowInsecureHttp(flags, ctx),
    ...(typeof ctx.binaryExistsFn === 'function' ? { binaryExistsFn: ctx.binaryExistsFn } : {}),
    ...(typeof ctx.hostnameFn === 'function' ? { hostnameFn: ctx.hostnameFn } : {}),
    ...(typeof ctx.nodeVersion === 'string' ? { nodeVersion: ctx.nodeVersion } : {}),
    ...(typeof ctx.promptFn === 'function' ? { promptFn: ctx.promptFn } : {}),
    ...(typeof ctx.pingFn === 'function' ? { pingFn: ctx.pingFn } : {}),
  })
}
