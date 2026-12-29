export * from './defaults.js'
export * from './sync-spec.js'
export * from './dataset.js'
export * from './eval.js'
export * from './train.js'
export * from './route.js'
export * from './cloud-lock.js'
export * from './providers.js'
export { ML_COMMAND_SPECS } from './commands.js'
export type { MlExecuteContext } from './helpers.js'

import * as path from 'node:path'
import { AisaasError } from '@aisaaskit/core'
import { EXIT_CODES, type CliEnvelope, type CommandSpec } from '@aisaaskit/contracts'
import { ZodError } from 'zod'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandRegistry } from '../../core/registry.js'
import { ML_COMMAND_SPECS } from './commands.js'
import {
  handleDatasetAudit,
  handleDatasetCurate,
  handleDatasetExport,
  handleDatasetSynth,
} from './handlers-dataset.js'
import {
  handleModelDeploy,
  handleModelEval,
  handleModelList,
  handleModelQuantize,
  handleModelRoute,
  handleModelStatus,
  handleModelSyncSpec,
  handleModelTest,
  handleModelTrain,
} from './handlers-model.js'
import { handleProviderDeploy, handleProviderStatus } from './handlers-provider.js'
import {
  InvalidArgsError,
  errEnvelope,
  formatZodError,
  getBooleanFlag,
  getDefaultCwd,
  getStringFlag,
  type MlExecuteContext,
} from './helpers.js'
import { ModalStubGatewayError } from './providers.js'

export const commandSpecs: CommandSpec[] = [...ML_COMMAND_SPECS]

const LEGACY_TO_CANONICAL_ML_COMMAND_ID: Record<string, string> = {
  'provider.status': 'ml.provider.status',
  'provider.deploy': 'ml.provider.deploy',
  'dataset.export': 'ml.dataset.export',
  'dataset.synth': 'ml.dataset.synth',
  'dataset.curate': 'ml.dataset.curate',
  'dataset.audit': 'ml.dataset.audit',
  'model.sync-spec': 'ml.model.sync-spec',
  'model.train': 'ml.model.train',
  'model.status': 'ml.model.status',
  'model.list': 'ml.model.list',
  'model.test': 'ml.model.test',
  'model.eval': 'ml.model.eval',
  'model.quantize': 'ml.model.quantize',
  'model.deploy': 'ml.model.deploy',
  'model.route': 'ml.model.route',
}

export async function execute(
  commandId: string,
  ctx: MlExecuteContext = {},
): Promise<CliEnvelope<unknown>> {
  const canonicalId = LEGACY_TO_CANONICAL_ML_COMMAND_ID[commandId] ?? commandId
  const flags = ctx.flags ?? {}
  const baseCwd = ctx.cwd ?? getDefaultCwd()
  const dirFlag = getStringFlag(flags, 'dir')
  let cwd = ctx.projectDir ?? baseCwd
  if (dirFlag) {
    cwd = path.resolve(baseCwd, dirFlag)
  }
  const dryRun = Boolean(ctx.dryRun ?? getBooleanFlag(flags, 'dry-run', 'dryRun') ?? false)

  try {
    switch (canonicalId) {
      case 'ml.provider.status':
        return await handleProviderStatus(canonicalId, flags, ctx)
      case 'ml.provider.deploy':
        return await handleProviderDeploy(canonicalId, flags, dryRun, ctx)
      case 'ml.dataset.export':
        return await handleDatasetExport(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.dataset.synth':
        return await handleDatasetSynth(canonicalId, flags, cwd, dryRun)
      case 'ml.dataset.curate':
        return await handleDatasetCurate(canonicalId, flags, cwd, dryRun)
      case 'ml.dataset.audit':
        return await handleDatasetAudit(canonicalId, flags, cwd)
      case 'ml.model.sync-spec':
        return await handleModelSyncSpec(canonicalId, flags, cwd, dryRun)
      case 'ml.model.train':
        return await handleModelTrain(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.status':
        return await handleModelStatus(canonicalId, flags, dryRun, ctx)
      case 'ml.model.list':
        return await handleModelList(canonicalId, flags, ctx)
      case 'ml.model.test':
        return await handleModelTest(canonicalId, flags, dryRun, ctx)
      case 'ml.model.eval':
        return await handleModelEval(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.quantize':
        return await handleModelQuantize(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.deploy':
        return await handleModelDeploy(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.route':
        return await handleModelRoute(canonicalId, flags, cwd, dryRun, ctx)
      default:
        return errEnvelope(canonicalId, {
          code: 'UNKNOWN_COMMAND',
          category: 'args',
          reason: `Unknown ML command: ${commandId}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          verdict: 'not_applicable',
        })
    }
  } catch (err) {
    if (err instanceof ModalStubGatewayError) {
      return errEnvelope(canonicalId, {
        code: 'MODAL_STUB_GATEWAY',
        category: 'gate',
        reason: err.message,
        hint: 'Train, quantize, and mount live vLLM model weights on Modal volume `aisaas-ml-models` (live_weights_mounted=true) before shifting live traffic.',
        exitCode: EXIT_CODES.GATE_FAILED,
        status: 'blocked',
        verdict: 'failed',
        data: {
          stub_gateway: true,
          live_weights_mounted: false,
        },
      })
    }
    if (err instanceof InvalidArgsError) {
      return errEnvelope(canonicalId, {
        code: 'INVALID_ARGS',
        category: 'args',
        reason: err.message,
        hint: err.hint,
        exitCode: EXIT_CODES.INVALID_ARGS,
        verdict: 'not_applicable',
      })
    }
    if (
      err instanceof ZodError ||
      (err && typeof err === 'object' && (err as { name?: string }).name === 'ZodError' && Array.isArray((err as { issues?: unknown }).issues))
    ) {
      return errEnvelope(canonicalId, {
        code: 'INVALID_ARGS',
        category: 'args',
        reason: formatZodError(err as ZodError, 'Input schema validation failed'),
        hint: 'Inspect required flags and payload schema with `aisaaskit schema <command> --json`.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        verdict: 'not_applicable',
      })
    }
    if (err instanceof AisaasError && err.code === 'VALIDATION_ERROR') {
      return errEnvelope(canonicalId, {
        code: 'INVALID_ARGS',
        category: 'args',
        reason: err.message,
        exitCode: EXIT_CODES.INVALID_ARGS,
        verdict: 'not_applicable',
      })
    }
    return errEnvelope(canonicalId, {
      code: 'ML_EXECUTION_FAILED',
      category: 'execution',
      reason: (err as Error)?.message ?? String(err),
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      verdict: 'failed',
    })
  }
}

export function registerMlService(registry: CommandRegistry): void {
  registry.registerService(
    'ml',
    'builtin',
    'Vertical 3-5B dataset curation, rule parity, training, and routing',
  )
  for (const spec of ML_COMMAND_SPECS) {
    registry.register(
      spec,
      async (ctx) => {
        if (
          !ctx.dryRun &&
          !ctx.yes &&
          (spec.confirmation === 'required' ||
            (spec.confirmation === 'production' && ctx.env === 'production'))
        ) {
          throw new CliExecutionError({
            code: 'CONFIRMATION_REQUIRED',
            category: 'authorization',
            reason: `Command "${spec.path.join(' ')}" requires explicit --yes confirmation${spec.confirmation === 'production' ? ' in production' : ''}.`,
            exitCode: EXIT_CODES.AWAITING_AUTH,
            hint: spec.supports.dryRun
              ? 'Pass --dry-run to preview or --yes to confirm execution.'
              : 'Pass --yes to confirm execution.',
          })
        }
        const env = await execute(spec.id, {
          cwd: ctx.cwd,
          app: ctx.app,
          projectDir: ctx.projectDir,
          flags: ctx.flags,
          dryRun: ctx.dryRun,
        })
        if (!env.ok) {
          throw new CliExecutionError({
            code: env.error?.code ?? 'ML_EXECUTION_FAILED',
            category: env.error?.category ?? 'ml',
            reason: env.error?.reason ?? `Command "${spec.id}" failed`,
            hint: env.error?.hint,
            retryable: env.error?.retryable ?? false,
            exitCode: (env.error?.exit_code ?? EXIT_CODES.EXECUTION_FAILED) as never,
            data: env.data ?? null,
            verdict: env.verdict,
          })
        }
        return okResult(spec.id, env.data ?? null, {
          verdict: env.verdict,
          notices: env.notices,
        })
      },
      { service: 'ml' },
    )
  }
}
