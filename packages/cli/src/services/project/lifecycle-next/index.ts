import { resolve } from 'node:path'
import { type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { okResult } from '../../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../../core/registry.js'
import {
  evaluateProjectLifecycle,
  NEXT_INPUT_SCHEMA,
  NEXT_OUTPUT_SCHEMA,
} from './evaluate.js'

export * from './types.js'
export { evaluateProjectLifecycle } from './evaluate.js'

export const NEXT_SPEC: CommandSpec = {
  id: 'base.next',
  path: ['next'],
  summary:
    'Inspect local project state (zero network calls) to detect current lifecycle stage (S0-S5), satisfied/missing gates, and exact next CLI commands & skills',
  inputSchema: NEXT_INPUT_SCHEMA,
  outputSchema: NEXT_OUTPUT_SCHEMA,
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Starting a new session or project and checking which stage (S0-S5) you are in',
    'Choosing the next exact aisaaskit command and skill in Solo Local or Console Connected mode',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit next',
    'aisaaskit next --json',
    'aisaaskit next --dir ./my-app --env sandbox --json',
    'aisaaskit next --offline --json',
  ],
}

export const PROJECT_GUIDE_SPEC: CommandSpec = {
  id: 'project.guide',
  path: ['project', 'guide'],
  summary:
    'Alias for `aisaaskit next`: inspect local project state (S0-S5), gates, and recommended next commands & skills',
  inputSchema: NEXT_INPUT_SCHEMA,
  outputSchema: NEXT_OUTPUT_SCHEMA,
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Checking current project lifecycle stage (S0-S5) and next recommended actions under the `project` domain',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit project guide',
    'aisaaskit project guide --dir . --json',
    'aisaaskit project guide --env production --json',
  ],
}

export function handleLifecycleNext(commandId: string, ctx: CommandContext) {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
  const envRaw = getStringFlag(ctx.flags, 'env')
  const env =
    envRaw === 'local' || envRaw === 'sandbox' || envRaw === 'production'
      ? envRaw
      : undefined
  const offline = getBooleanFlag(ctx.flags, 'offline')
  const report = evaluateProjectLifecycle({ dir, env, offline, cwd: ctx.cwd })
  return okResult(commandId, report)
}

export function registerLifecycleNextCommands(registry: CommandRegistry): void {
  registry.register(
    PROJECT_GUIDE_SPEC,
    (ctx) => handleLifecycleNext(PROJECT_GUIDE_SPEC.id, ctx),
    { service: 'project', owner: 'builtin' },
  )
}

