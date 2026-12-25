import { execute as executeAgent } from '../agent/entry.mjs'
import { execute as executeEval } from '../eval/entry.mjs'
import { execute as executeEvolution } from '../evolution/entry.mjs'
import { execute as executePipeline } from '../pipeline/entry.mjs'

const PIPELINE_COMMANDS = new Set([
  'patrol.daemon',
  'patrol.plan',
  'patrol.run',
  'patrol.status',
  'patrol.cancel',
  'patrol.resume',
  'patrol.retry',
  'patrol.loops',
])

function normalizeContext(ctx = {}) {
  const flags = ctx.flags ?? {}
  const url = flags.url || flags['dashboard-url'] || flags.dashboard_url || ctx.url
  const token = flags.token || ctx.token
  const dryRun = Boolean(ctx.dryRun || flags['dry-run'] || flags.dryRun || flags.dry_run)
  return {
    ...ctx,
    ...(url !== undefined ? { url } : {}),
    ...(token !== undefined ? { token } : {}),
    dryRun,
    flags,
  }
}

export async function execute(commandId, ctx = {}) {
  const normalizedCtx = normalizeContext(ctx)
  if (PIPELINE_COMMANDS.has(commandId)) return executePipeline(commandId, normalizedCtx)
  if (commandId.startsWith('patrol.agent.')) return executeAgent(commandId, normalizedCtx)
  if (commandId.startsWith('patrol.eval.')) return executeEval(commandId, normalizedCtx)
  if (commandId.startsWith('patrol.evolve.')) return executeEvolution(commandId, normalizedCtx)
  throw new Error(`Unknown patrol command: ${commandId}`)
}
