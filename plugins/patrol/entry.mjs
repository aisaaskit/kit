import { execute as executeAgent } from './commands/agent.mjs'
import { execute as executeEval } from './commands/eval.mjs'
import { execute as executeEvolution } from './commands/evolution.mjs'
import { execute as executeInit } from './commands/init.mjs'
import { execute as executePipeline } from './commands/pipeline.mjs'

const PIPELINE_COMMANDS = new Set([
  'ops.patrol.daemon',
  'ops.patrol.plan',
  'ops.patrol.run',
  'ops.patrol.status',
  'ops.patrol.cancel',
  'ops.patrol.resume',
  'ops.patrol.retry',
  'ops.patrol.loops',
])

function normalizeContext(ctx = {}) {
  const flags = ctx.flags ?? {}
  const url = flags.url || flags['dashboard-url'] || flags.dashboard_url || ctx.url
  const token = flags.token || ctx.token
  const dryRun = Boolean(ctx.dryRun || flags['dry-run'] || flags.dryRun || flags.dry_run)
  const workspace = flags.workspace || ctx.workspace
  const context = flags.context || ctx.context
  const consoleEnv = flags['console-env'] || flags.console_env || ctx.consoleEnv || ctx.console_env
  const allowInsecureHttp =
    flags['allow-insecure-http'] ??
    flags.allow_insecure_http ??
    ctx.allowInsecureHttp ??
    ctx.allow_insecure_http
  return {
    ...ctx,
    ...(url !== undefined ? { url } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(consoleEnv !== undefined ? { consoleEnv } : {}),
    ...(allowInsecureHttp !== undefined ? { allowInsecureHttp } : {}),
    dryRun,
    flags,
  }
}

export async function execute(commandId, ctx = {}) {
  const normalizedCtx = normalizeContext(ctx)
  if (commandId === 'ops.patrol.init' || commandId === 'patrol.init') {
    return executeInit(commandId, normalizedCtx)
  }
  if (PIPELINE_COMMANDS.has(commandId)) return executePipeline(commandId, normalizedCtx)
  if (commandId.startsWith('ops.patrol.agent.')) return executeAgent(commandId, normalizedCtx)
  if (commandId.startsWith('ops.patrol.eval.')) return executeEval(commandId, normalizedCtx)
  if (commandId.startsWith('ops.patrol.evolve.')) return executeEvolution(commandId, normalizedCtx)
  throw new Error(`Unknown patrol command: ${commandId}`)
}
