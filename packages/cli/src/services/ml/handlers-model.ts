import * as fs from 'node:fs'
import * as path from 'node:path'
import { sha256Hex, type TargetEnv } from '@aisaaskit/core'
import { EXIT_CODES, type AutonomyLevel, type CliEnvelope } from '@aisaaskit/contracts'
import { CLI_VERSION } from '../../core/constants.js'
import { DashboardCanaryMutexClient } from './cloud-lock.js'
import type { DpoPreferencePair, ExportedDatasetRecord } from './dataset.js'
import {
  DEFAULT_ML_CF_BASE_MODEL,
  DEFAULT_ML_L2_TEACHER_MODEL,
  DEFAULT_ML_TEXT_LORA_MODEL,
  DEFAULT_ML_VLM_LORA_MODEL,
} from './defaults.js'
import {
  ClaimAuditOutputSchema,
  evaluatePredictions,
  type EvalCaseInput,
  type EvalGateThresholds,
  type EvalMetricsSummary,
  type EvalReport,
} from './eval.js'
import {
  InvalidArgsError,
  errEnvelope,
  formatZodError,
  getBooleanFlag,
  getNumberFlag,
  getRawFlag,
  getStringFlag,
  loadDomainSpecInput,
  loadJsonValue,
  okEnvelope,
  parseOptionalTargetEnvFlag,
  parseSimpleConfigYaml,
  resolveEvalVerdict,
  type MlExecuteContext,
} from './helpers.js'
import {
  CfWorkersAiAdapter,
  ModalAdapter,
  TogetherAdapter,
  resolveMlProvidersConfig,
  toTogetherJsonl,
  type ResolvedMlProvidersConfig,
  type TogetherUploadFileResult,
} from './providers.js'
import { FourTierMlRouter, type MlRouteRequest, type TierModelInvoker } from './route.js'
import {
  generateRuleBundles,
  syncSpecFiles,
  verifyRuleParity,
  type DomainRuleSpec,
  type ParityTestCase,
} from './sync-spec.js'
import {
  InMemoryCanaryMutex,
  planCanaryDeploy,
  planQuantization,
  planRoutePromote,
  planTrainingJob,
  type CanaryMutexClient,
  type DeployTargetRuntime,
  type HumanApproval,
  type MlLoopContext,
  type QuantFormat,
} from './train.js'

export async function handleModelSyncSpec(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
): Promise<CliEnvelope<unknown>> {
  const spec = await loadDomainSpecInput(getRawFlag(flags, 'spec'), cwd)
  const outDirFlag = getStringFlag(flags, 'outDir', 'out-dir') ?? 'generated'
  const verifyParity = getBooleanFlag(flags, 'verifyParity', 'verify-parity') ?? true

    const resolvedOutDir = path.resolve(cwd, outDirFlag)

  let specDigest: string
  let tsPath: string
  let pyPath: string
  if (dryRun) {
    const bundles = generateRuleBundles(spec)
    specDigest = bundles.specDigest
    tsPath = path.join(resolvedOutDir, 'rules.ts')
    pyPath = path.join(resolvedOutDir, 'rules.py')
  } else {
    const synced = await syncSpecFiles({ spec, outDir: resolvedOutDir })
    specDigest = synced.specDigest
    tsPath = synced.tsPath
    pyPath = synced.pyPath
  }

  let parityPassed = true
  let parityReport: Awaited<ReturnType<typeof verifyRuleParity>> | null = null
  if (verifyParity) {
    const rawCases = getRawFlag(flags, 'parityCases', 'parity-cases')
    let cases: ParityTestCase[]
    if (rawCases !== undefined) {
      const loaded = await loadJsonValue(rawCases, cwd, 'parity-cases')
      if (!Array.isArray(loaded)) {
        throw new InvalidArgsError('--parity-cases must be a JSON array of ParityTestCase.')
      }
      cases = loaded as ParityTestCase[]
    } else {
      const primarySurface = spec.surfaces[0]
      cases = [
        {
          id: 'default-benign',
          input: { text: 'Standard informational description.', surface: primarySurface },
        },
      ]
      if (spec.forbidden_terms.length > 0) {
        cases.push({
          id: 'default-forbidden-term',
          input: {
            text: `Sample containing ${spec.forbidden_terms[0]} claim.`,
            surface: primarySurface,
          },
        })
      }
    }
    parityReport = await verifyRuleParity(spec, cases)
    parityPassed = parityReport.passed
    if (!parityPassed) {
      return errEnvelope(commandId, {
        code: 'SPEC_PARITY_FAILED',
        category: 'gate',
        reason: `TS <-> Python rule parity failed on ${parityReport.mismatchedCases.length}/${parityReport.totalCases} case(s).`,
        exitCode: EXIT_CODES.GATE_FAILED,
        verdict: 'failed',
        data: { specDigest, tsPath, pyPath, parityPassed, parityReport },
      })
    }
  }

  return okEnvelope(commandId, {
    specDigest,
    tsPath,
    pyPath,
    parityPassed,
    parityReport,
  })
}

function extractDatasetRecordsAndPairs(loaded: unknown): {
  records: ExportedDatasetRecord[]
  dpoPairs: DpoPreferencePair[]
  datasetDigest?: string
} {
  if (Array.isArray(loaded)) {
    return { records: loaded as ExportedDatasetRecord[], dpoPairs: [] }
  }
  if (loaded && typeof loaded === 'object') {
    const obj = loaded as Record<string, unknown>
    const curatedObj =
      obj.curated && typeof obj.curated === 'object'
        ? (obj.curated as Record<string, unknown>)
        : obj
    const records: ExportedDatasetRecord[] = Array.isArray(curatedObj.train)
      ? (curatedObj.train as ExportedDatasetRecord[])
      : Array.isArray(obj.records)
        ? (obj.records as ExportedDatasetRecord[])
        : Array.isArray(obj.samples)
          ? (obj.samples as ExportedDatasetRecord[])
          : []
    const dpoPairs: DpoPreferencePair[] = Array.isArray(obj.dpoPairs)
      ? (obj.dpoPairs as DpoPreferencePair[])
      : Array.isArray(obj.dpoPairItems)
        ? (obj.dpoPairItems as DpoPreferencePair[])
        : []
    const digest =
      typeof curatedObj.datasetDigest === 'string' && curatedObj.datasetDigest.length > 0
        ? curatedObj.datasetDigest
        : typeof obj.datasetDigest === 'string' && obj.datasetDigest.length > 0
          ? obj.datasetDigest
          : undefined
    return { records, dpoPairs, datasetDigest: digest }
  }
  return { records: [], dpoPairs: [] }
}

export async function handleModelTrain(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const stage = getStringFlag(flags, 'stage')
  if (stage !== 'sft' && stage !== 'dpo' && stage !== 'grpo') {
    throw new InvalidArgsError(
      'Missing or invalid flag --stage. Expected one of: sft, dpo, grpo.',
    )
  }
  const baseModel = getStringFlag(flags, 'base', 'baseModel', 'base-model')
  if (!baseModel) {
    throw new InvalidArgsError('Missing required flag --base <base-model-id>.')
  }
  const rawConfig = getRawFlag(flags, 'config')
  if (rawConfig === undefined) {
    throw new InvalidArgsError('Missing required flag --config <path-to-train-config.json>.')
  }

  let configPath = 'inline-config.json'
  let cfg: Record<string, unknown> = {}
  if (typeof rawConfig === 'string') {
    configPath = rawConfig
        const resolved = path.resolve(cwd, rawConfig)
    if (fs.existsSync(resolved)) {
      const text = fs.readFileSync(resolved, 'utf8')
      try {
        const parsed = JSON.parse(text) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cfg = parsed as Record<string, unknown>
        }
      } catch (err) {
        if (resolved.endsWith('.json')) {
          throw new InvalidArgsError(`Invalid JSON in --config "${resolved}": ${(err as Error).message}`)
        }
        if (/\.ya?ml$/i.test(resolved)) {
          cfg = parseSimpleConfigYaml(text)
        }
      }
    }
  } else if (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
    cfg = rawConfig as Record<string, unknown>
  }

  const providerFlag =
    getStringFlag(flags, 'provider') ??
    (typeof cfg.provider === 'string' ? cfg.provider.trim() : undefined)
  if (
    providerFlag !== undefined &&
    providerFlag !== 'local' &&
    providerFlag !== 'together' &&
    providerFlag !== 'modal'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, together, modal.`,
    )
  }
  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const effectiveProvider: 'local' | 'together' | 'modal' =
    (providerFlag as 'local' | 'together' | 'modal' | undefined) ??
    (submitFlag ? (stage === 'grpo' ? 'modal' : 'together') : 'local')

  let estimatedGpuHours =
    getNumberFlag(flags, 'estimatedGpuHours', 'estimated-gpu-hours') ??
    (typeof cfg.estimatedGpuHours === 'number'
      ? cfg.estimatedGpuHours
      : typeof cfg.estimated_gpu_hours === 'number'
        ? cfg.estimated_gpu_hours
        : undefined)
  let gpuHourlyRateUsd =
    getNumberFlag(flags, 'gpuHourlyRateUsd', 'gpu-hourly-rate-usd') ??
    (typeof cfg.gpuHourlyRateUsd === 'number'
      ? cfg.gpuHourlyRateUsd
      : typeof cfg.gpu_hourly_rate_usd === 'number'
        ? cfg.gpu_hourly_rate_usd
        : undefined)
  let budgetCapUsd =
    getNumberFlag(flags, 'budgetCapUsd', 'budget-cap-usd') ??
    (typeof cfg.budgetCapUsd === 'number'
      ? cfg.budgetCapUsd
      : typeof cfg.budget_cap_usd === 'number'
        ? cfg.budget_cap_usd
        : undefined)

  if (effectiveProvider !== 'local') {
    if (estimatedGpuHours === undefined) estimatedGpuHours = 1
    if (gpuHourlyRateUsd === undefined) gpuHourlyRateUsd = 1.5
    if (budgetCapUsd === undefined) budgetCapUsd = 25
  }

  if (
    estimatedGpuHours === undefined ||
    gpuHourlyRateUsd === undefined ||
    budgetCapUsd === undefined
  ) {
    throw new InvalidArgsError(
      'Training budget parameters missing: provide estimatedGpuHours, gpuHourlyRateUsd, and budgetCapUsd via --config JSON or explicit flags (--estimated-gpu-hours, --gpu-hourly-rate-usd, --budget-cap-usd).',
    )
  }

  const rawDataset = getRawFlag(flags, 'dataset') ?? cfg.dataset
  let loadedDataset: unknown = undefined
  let parsedDatasetInfo: ReturnType<typeof extractDatasetRecordsAndPairs> | null = null
  if (rawDataset !== undefined) {
    loadedDataset = await loadJsonValue(rawDataset, cwd, 'dataset')
    parsedDatasetInfo = extractDatasetRecordsAndPairs(loadedDataset)
  }

  const projectId =
    getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ??
    ctx.app ??
    (typeof cfg.app === 'string'
      ? cfg.app
      : typeof cfg.projectId === 'string'
        ? cfg.projectId
        : 'default')
  const envRaw =
    getStringFlag(flags, 'env') ?? (typeof cfg.env === 'string' ? cfg.env : 'sandbox')
  if (envRaw !== 'local' && envRaw !== 'sandbox' && envRaw !== 'production') {
    throw new InvalidArgsError(`Invalid --env "${envRaw}". Expected local, sandbox, or production.`)
  }
  const datasetDigest =
    getStringFlag(flags, 'datasetDigest', 'dataset-digest') ??
    (typeof cfg.datasetDigest === 'string' ? cfg.datasetDigest : undefined) ??
    parsedDatasetInfo?.datasetDigest ??
    sha256Hex(configPath)
  const autonomyLevel = (getStringFlag(flags, 'autonomyLevel', 'autonomy-level') ??
    (typeof cfg.autonomyLevel === 'string' ? cfg.autonomyLevel : undefined)) as
    | AutonomyLevel
    | undefined

  const ticketId =
    getStringFlag(flags, 'ticketId', 'ticket-id') ??
    (typeof cfg.ticketId === 'string' ? cfg.ticketId : undefined)
  const rawApproval = getRawFlag(flags, 'humanApproval', 'human-approval') ?? cfg.humanApproval
  const humanApproval =
    rawApproval !== undefined
      ? ((await loadJsonValue(rawApproval, cwd, 'human-approval')) as HumanApproval)
      : undefined
  const rawLoopContext = cfg.loopContext as MlLoopContext | undefined
  const loopContext =
    rawLoopContext && ticketId ? { ...rawLoopContext, ticketId } : rawLoopContext

  const result = planTrainingJob({
    projectId,
    env: envRaw as TargetEnv,
    stage,
    baseModel,
    configPath,
    datasetDigest,
    estimatedGpuHours,
    gpuHourlyRateUsd,
    budgetCapUsd,
    autonomyLevel,
    humanApproval,
    ticketId,
    loopContext,
  })

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: result.a4Action ?? 'TRAINING_BLOCKED',
      category: 'auth',
      reason: result.reason,
      exitCode: result.exitCode,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  if (dryRun) {
    return okEnvelope(
      commandId,
      {
        ...result,
        status: 'dry_run_planned',
        plan_id: `plan-train-${sha256Hex(`${projectId}:${envRaw}:${stage}:${baseModel}:${datasetDigest}`).slice(0, 12)}`,
        provider: effectiveProvider,
        dry_run: true,
        dryRun: true,
        submitted: false,
        persisted: false,
      },
      'not_applicable',
    )
  }

  if (effectiveProvider === 'local') {
    return okEnvelope(commandId, result, 'passed')
  }

  if (effectiveProvider === 'together' && stage === 'grpo') {
    return errEnvelope(commandId, {
      code: 'PROVIDER_STAGE_UNSUPPORTED',
      category: 'capability',
      reason:
        'Together Fine-Tuning API supports SFT and DPO stages only (requested stage: "grpo").',
      hint: 'Use --provider modal to execute custom Python rules.py GRPO reward training.',
      exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
      verdict: 'failed',
      data: result,
    })
  }

  if (dryRun || !submitFlag) {
    return okEnvelope(
      commandId,
      {
        ...result,
        provider: effectiveProvider,
        submitted: false,
        dryRun: true,
        ...(!dryRun
          ? {
              hint: `Plan-only preview for remote provider "${effectiveProvider}". Re-run with --submit to dispatch real GPU training.`,
            }
          : {}),
      },
      'passed',
    )
  }

  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const providersCfg = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv: envRaw,
  })

  if (effectiveProvider === 'together') {
    if (!providersCfg.together.apiKey) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Together AI credentials are not configured (missing TOGETHER_API_KEY).',
        hint: 'Set TOGETHER_API_KEY in environment or configure {"together":{"apiKey":"..."}} in ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: result,
      })
    }

    const adapter = new TogetherAdapter({
      apiKey: providersCfg.together.apiKey,
      baseUrl: providersCfg.together.baseUrl,
      fetchFn: ctx.fetchFn,
    })

    let trainingFileId =
      getStringFlag(flags, 'trainingFile', 'training-file', 'trainingFileId', 'training-file-id') ??
      (typeof cfg.trainingFileId === 'string' ? cfg.trainingFileId : undefined)
    let uploadedFile: TogetherUploadFileResult | null = null

    if (!trainingFileId) {
      if (loadedDataset === undefined) {
        throw new InvalidArgsError(
          'Together fine-tuning requires --training-file <together-file-id> or --dataset <curated-or-exported.json>.',
        )
      }
      const jsonlContent = toTogetherJsonl(loadedDataset as never, stage)
      uploadedFile = await adapter.uploadTrainingFile({
        jsonlContent,
        filename: `${projectId}-${stage}.jsonl`,
      })
      trainingFileId = uploadedFile.fileId
    }

    const remoteJob = await adapter.submitFineTuneJob({
      stage,
      baseModel,
      trainingFileId,
      validationFileId:
        getStringFlag(flags, 'validationFile', 'validation-file') ??
        (typeof cfg.validationFileId === 'string' ? cfg.validationFileId : undefined),
      lora:
        getBooleanFlag(flags, 'lora') ??
        (typeof cfg.lora === 'boolean' ? cfg.lora : true),
      nEpochs:
        getNumberFlag(flags, 'nEpochs', 'n-epochs') ??
        (typeof cfg.nEpochs === 'number' ? cfg.nEpochs : undefined),
      learningRate:
        getNumberFlag(flags, 'learningRate', 'learning-rate') ??
        (typeof cfg.learningRate === 'number' ? cfg.learningRate : undefined),
      suffix:
        getStringFlag(flags, 'suffix') ??
        (typeof cfg.suffix === 'string' ? cfg.suffix : undefined),
    })

    return okEnvelope(
      commandId,
      {
        ...result,
        provider: 'together',
        submitted: true,
        trainingFileId,
        uploadedFile: uploadedFile
          ? {
              fileId: uploadedFile.fileId,
              filename: uploadedFile.filename,
              bytes: uploadedFile.bytes,
            }
          : null,
        remoteJob,
      },
      'passed',
    )
  }

  // effectiveProvider === 'modal'
  const missingModal: string[] = []
  if (!providersCfg.modal.tokenId) missingModal.push('MODAL_TOKEN_ID')
  if (!providersCfg.modal.tokenSecret) missingModal.push('MODAL_TOKEN_SECRET')
  if (!providersCfg.modal.trainUrl) missingModal.push('MODAL_TRAIN_URL')

  if (missingModal.length > 0) {
    return errEnvelope(commandId, {
      code: 'PROVIDER_AUTH_MISSING',
      category: 'auth',
      reason: `Modal training credentials/endpoint missing: ${missingModal.join(', ')}.`,
      hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_TRAIN_URL in environment or configure {"modal":{"tokenId":"...","tokenSecret":"...","trainUrl":"..."}} in ~/.config/aisaas/ml-providers.json.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  const rawSpec = getRawFlag(flags, 'spec') ?? cfg.spec
  let spec: DomainRuleSpec | undefined
  let verifierPyCode: string | undefined
  let specDigest: string | undefined
  if (rawSpec !== undefined) {
    spec = await loadDomainSpecInput(rawSpec, cwd)
    const bundles = generateRuleBundles(spec)
    specDigest = bundles.specDigest
    if (stage === 'grpo') {
      verifierPyCode = bundles.pyCode
    }
  }

  const modalAdapter = new ModalAdapter({
    tokenId: providersCfg.modal.tokenId!,
    tokenSecret: providersCfg.modal.tokenSecret!,
    trainUrl: providersCfg.modal.trainUrl,
    fetchFn: ctx.fetchFn,
  })

  const remoteJob = await modalAdapter.submitTrainingJob({
    stage,
    baseModel,
    datasetDigest,
    datasetRecords: parsedDatasetInfo?.records,
    dpoPairs: parsedDatasetInfo?.dpoPairs,
    verifierPyCode,
    specDigest,
    spec,
    config: ticketId ? { ...cfg, ticketId } : cfg,
  })

  return okEnvelope(
    commandId,
    {
      ...result,
      provider: 'modal',
      submitted: true,
      specDigest: remoteJob.specDigest,
      bundledVerifier: remoteJob.bundledVerifier,
      remoteJob,
    },
    'passed',
  )
}

async function reportEvalToDashboard(params: {
  flags: Record<string, unknown>
  ctx: MlExecuteContext
  candidateId: string
  suite: string
  report: ReturnType<typeof evaluatePredictions>
}): Promise<{ reported: boolean; reason?: string; evaluationStatus?: number; snapshotStatus?: number }> {
  const { flags, ctx, candidateId, suite, report } = params
  const projectId = getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ?? ctx.app
  if (!projectId) return { reported: false, reason: 'missing --project' }
  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const env = parseOptionalTargetEnvFlag(flags) ?? 'production'
  const providersCfg = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv: env,
    controlUrlOverride: getStringFlag(flags, 'url', 'controlUrl', 'control-url'),
    apiTokenOverride: getStringFlag(flags, 'token', 'apiToken', 'api-token'),
  })
  const baseUrl = providersCfg.dashboardLocks.controlUrl?.replace(/\/+$/, '')
  const token = providersCfg.dashboardLocks.apiToken
  if (!baseUrl || !token) return { reported: false, reason: 'dashboard url/token not configured' }
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'user-agent': `aisaaskit-cli/${CLI_VERSION}` }
  const fetchImpl = ctx.fetchFn ?? fetch
  const evalVerdict =
    report.verdict === 'passed' ? 'passed' : report.verdict === 'failed' ? 'failed' : 'inconclusive'
  const baselineScore = report.baselineComparison
    ? report.metrics.meanScore - report.baselineComparison.scoreDelta
    : undefined
  try {
    const evalRes = await fetchImpl(`${baseUrl}/v1/control/evaluations`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        evaluation_id: `ml-eval-${candidateId}-${suite}`.slice(0, 120),
        project_id: projectId,
        env,
        run_id: getStringFlag(flags, 'runId', 'run-id') ?? `ml-${candidateId}`,
        suite: `ml_${suite}`,
        baseline_ref: getStringFlag(flags, 'baselineRef', 'baseline-ref') ?? 'baseline',
        candidate_ref: candidateId,
        status: 'completed',
        verdict: evalVerdict,
        revision: Math.floor(Date.now() / 1000),
        metrics: report.metrics,
        evidence_refs: report.regressionReasons,
      }),
    })
    const snapRes = await fetchImpl(`${baseUrl}/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(env)}/ml-snapshot`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        fine_tuned_model: candidateId,
        eval_score: report.metrics.meanScore,
        ...(typeof baselineScore === 'number' ? { baseline_score: baselineScore } : {}),
        eval_verdict: evalVerdict,
        rule_parity_passed: true,
        extra: { suite, sampleCount: report.metrics.sampleCount },
      }),
    })
    return { reported: evalRes.ok && snapRes.ok, evaluationStatus: evalRes.status, snapshotStatus: snapRes.status }
  } catch (err) {
    return { reported: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

export async function handleModelEval(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const candidateId = getStringFlag(flags, 'candidate')
  if (!candidateId) {
    throw new InvalidArgsError('Missing required flag --candidate <checkpoint-id>.')
  }
  const suite = getStringFlag(flags, 'suite')
  if (!suite) {
    throw new InvalidArgsError('Missing required flag --suite <suite-name>.')
  }
  const spec = await loadDomainSpecInput(getRawFlag(flags, 'spec'), cwd)
  const rawPredictions = getRawFlag(flags, 'predictions', 'input')
  if (rawPredictions === undefined) {
    throw new InvalidArgsError(
      'Missing required evaluation predictions: pass --predictions <path-to-predictions.json>.',
    )
  }

  const loadedPreds = await loadJsonValue(rawPredictions, cwd, 'predictions')
  let predictions: EvalCaseInput[]
  let embeddedBaseline: EvalMetricsSummary | EvalReport | undefined
  let embeddedThresholds: EvalGateThresholds | undefined

  if (Array.isArray(loadedPreds)) {
    predictions = loadedPreds as EvalCaseInput[]
  } else if (
    loadedPreds &&
    typeof loadedPreds === 'object' &&
    Array.isArray((loadedPreds as Record<string, unknown>).predictions)
  ) {
    const obj = loadedPreds as {
      predictions: EvalCaseInput[]
      baseline?: EvalMetricsSummary | EvalReport
      thresholds?: EvalGateThresholds
    }
    predictions = obj.predictions
    embeddedBaseline = obj.baseline
    embeddedThresholds = obj.thresholds
  } else {
    throw new InvalidArgsError(
      'Predictions JSON must be an array of EvalCaseInput or an object with a "predictions" array.',
    )
  }

  const rawBaseline = getRawFlag(flags, 'baseline')
  const baseline =
    rawBaseline !== undefined
      ? ((await loadJsonValue(rawBaseline, cwd, 'baseline')) as EvalMetricsSummary | EvalReport)
      : embeddedBaseline

  const rawThresholds = getRawFlag(flags, 'thresholds')
  const thresholds =
    rawThresholds !== undefined
      ? ((await loadJsonValue(rawThresholds, cwd, 'thresholds')) as EvalGateThresholds)
      : embeddedThresholds

  const rawScoringVersion = getRawFlag(flags, 'scoringVersion', 'scoring-version')
  const scoringVersion =
    rawScoringVersion === undefined
      ? undefined
      : typeof rawScoringVersion === 'string'
        ? rawScoringVersion
        : null
  const testedVariable = getStringFlag(flags, 'testedVariable', 'tested-variable')
  const rawRunConfig = getRawFlag(flags, 'runConfig', 'run-config')
  const runConfig =
    rawRunConfig !== undefined
      ? ((await loadJsonValue(rawRunConfig, cwd, 'run-config')) as Record<string, unknown>)
      : undefined
  const rawCanaryIds = getRawFlag(flags, 'canaryIds', 'canary-ids')
  const canaryIds =
    rawCanaryIds !== undefined
      ? Array.isArray(rawCanaryIds)
        ? rawCanaryIds.map((x) => String(x))
        : typeof rawCanaryIds === 'string'
          ? rawCanaryIds.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined
      : undefined

  for (let i = 0; i < predictions.length; i++) {
    const rawItem = predictions[i] as unknown
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new InvalidArgsError(
        `Invalid prediction entry at predictions[${i}]: expected an object.`,
        'Each prediction entry requires { caseId, completion, groundTruth: { is_compliant, violations }, latencyMs, costUsd }.',
      )
    }
    const item = rawItem as Record<string, unknown>
    if (typeof item.caseId !== 'string' || item.caseId.trim().length === 0) {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].caseId: expected a non-empty string.`,
      )
    }
    if (typeof item.completion !== 'string') {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].completion: expected a string.`,
      )
    }
    if (typeof item.latencyMs !== 'number' || !Number.isFinite(item.latencyMs)) {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].latencyMs: expected a finite number.`,
      )
    }
    if (typeof item.costUsd !== 'number' || !Number.isFinite(item.costUsd)) {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].costUsd: expected a finite number.`,
      )
    }
    const parsedGt = ClaimAuditOutputSchema.safeParse(item.groundTruth)
    if (!parsedGt.success) {
      throw new InvalidArgsError(
        formatZodError(parsedGt.error, `Invalid predictions[${i}].groundTruth`),
        'groundTruth must be { is_compliant: boolean, violations: Array<{ category, citation_code, bbox_norm? }> }.',
      )
    }
  }

  const report = evaluatePredictions({
    candidateId,
    suite,
    predictions,
    spec,
    baseline,
    thresholds,
    ...(scoringVersion !== undefined ? { scoringVersion } : {}),
    ...(testedVariable !== undefined ? { testedVariable } : {}),
    ...(runConfig !== undefined ? { runConfig } : {}),
    ...(canaryIds !== undefined ? { canaryIds } : {}),
  })

  const data = {
    candidateId: report.candidateId,
    suite: report.suite,
    scoringVersion: report.scoringVersion,
    specDigest: report.specDigest,
    caseIds: report.caseIds,
    verdict: report.verdict,
    comparable: report.comparable,
    promotable: report.promotable,
    comparisonVerdict: report.comparisonVerdict,
    incomparabilityReasons: report.incomparabilityReasons,
    limitations: report.limitations,
    ...(report.configDiffs ? { configDiffs: report.configDiffs } : {}),
    ...(report.disclosedVariable !== undefined ? { disclosedVariable: report.disclosedVariable } : {}),
    meanScore: report.metrics.meanScore,
    formatValidityRate: report.metrics.formatValidityRate,
    meanClaimF1: report.metrics.meanClaimF1,
    meanBboxIoU: report.metrics.meanBboxIoU,
    meanCitationAccuracy: report.metrics.meanCitationAccuracy,
    regressionReasons: report.regressionReasons,
    metrics: report.metrics,
    baselineComparison: report.baselineComparison,
    perCase: report.perCase,
    ...(getBooleanFlag(flags, 'report') && !dryRun
      ? { dashboardReport: await reportEvalToDashboard({ flags, ctx, candidateId, suite, report }) }
      : {}),
  }

  if (report.verdict === 'failed') {
    return errEnvelope(commandId, {
      code: 'EVAL_GATE_FAILED',
      category: 'gate',
      reason: `Golden evaluation failed for "${candidateId}": ${report.regressionReasons.join(', ')}`,
      exitCode: EXIT_CODES.GATE_FAILED,
      verdict: 'failed',
      data,
    })
  }

  return okEnvelope(commandId, data, report.verdict)
}

export async function handleModelQuantize(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const candidateId = getStringFlag(flags, 'candidate')
  if (!candidateId) {
    throw new InvalidArgsError('Missing required flag --candidate <checkpoint-id>.')
  }
  const format = getStringFlag(flags, 'format')
  if (format !== 'fp8' && format !== 'awq' && format !== 'gguf-q4' && format !== 'int8') {
    throw new InvalidArgsError(
      'Missing or invalid flag --format. Expected one of: fp8, awq, gguf-q4, int8.',
    )
  }
  const targetRuntime = getStringFlag(flags, 'targetRuntime', 'target-runtime') as
    | 'modal-vllm'
    | 'sglang'
    | 'ollama'
    | undefined
  if (
    targetRuntime !== undefined &&
    targetRuntime !== 'modal-vllm' &&
    targetRuntime !== 'sglang' &&
    targetRuntime !== 'ollama'
  ) {
    throw new InvalidArgsError(
      `Invalid --target-runtime "${targetRuntime}". Expected modal-vllm, sglang, or ollama.`,
    )
  }

  const providerFlag = getStringFlag(flags, 'provider')
  if (providerFlag !== undefined && providerFlag !== 'local' && providerFlag !== 'modal') {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, modal.`,
    )
  }
  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const effectiveProvider: 'local' | 'modal' =
    (providerFlag as 'local' | 'modal' | undefined) ?? (submitFlag ? 'modal' : 'local')

  const baseParamBillions = getNumberFlag(flags, 'baseParamBillions', 'base-param-billions') ?? 4
  const evalVerdict =
    (await resolveEvalVerdict(flags, cwd, dryRun ? 'passed' : 'inconclusive')) ?? 'inconclusive'

  const result = planQuantization({
    candidateId,
    baseParamBillions,
    format: format as QuantFormat,
    targetRuntime,
    evalVerdict,
  })

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: 'QUANTIZE_GATE_FAILED',
      category: 'gate',
      reason: result.reason,
      exitCode: result.exitCode,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  if (effectiveProvider === 'local' || dryRun || !submitFlag) {
    return okEnvelope(
      commandId,
      effectiveProvider === 'local'
        ? result
        : {
            ...result,
            provider: effectiveProvider,
            submitted: false,
            dryRun: true,
            ...(!dryRun
              ? {
                  hint: `Plan-only preview for remote provider "${effectiveProvider}". Re-run with --submit to dispatch quantization.`,
                }
              : {}),
          },
      'passed',
    )
  }

  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const targetEnv = parseOptionalTargetEnvFlag(flags)
  const providersCfg = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv,
  })
  const missingModal: string[] = []
  if (!providersCfg.modal.tokenId) missingModal.push('MODAL_TOKEN_ID')
  if (!providersCfg.modal.tokenSecret) missingModal.push('MODAL_TOKEN_SECRET')
  if (!providersCfg.modal.quantizeUrl) missingModal.push('MODAL_QUANTIZE_URL')

  if (missingModal.length > 0) {
    return errEnvelope(commandId, {
      code: 'PROVIDER_AUTH_MISSING',
      category: 'auth',
      reason: `Modal quantization credentials/endpoint missing: ${missingModal.join(', ')}.`,
      hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_QUANTIZE_URL in environment or configure {"modal":{"tokenId":"...","tokenSecret":"...","quantizeUrl":"..."}} in ~/.config/aisaas/ml-providers.json.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  const modalAdapter = new ModalAdapter({
    tokenId: providersCfg.modal.tokenId!,
    tokenSecret: providersCfg.modal.tokenSecret!,
    quantizeUrl: providersCfg.modal.quantizeUrl,
    fetchFn: ctx.fetchFn,
  })

  const remoteJob = await modalAdapter.submitQuantizeJob({
    candidateId,
    format: format as QuantFormat,
    targetRuntime: result.targetRuntime,
    baseParamBillions,
  })

  return okEnvelope(
    commandId,
    {
      ...result,
      artifactTag: remoteJob.artifactTag,
      estimatedVramGb: remoteJob.estimatedVramGb,
      compressionRatio: remoteJob.compressionRatio,
      provider: 'modal',
      submitted: true,
      remoteJob,
    },
    'passed',
  )
}

async function resolveMutexAndProviders(params: {
  commandId: string
  flags: Record<string, unknown>
  env: TargetEnv
  dryRun: boolean
  ctx: MlExecuteContext
  defaultToInMemory: boolean
}): Promise<{
  providersCfg: ResolvedMlProvidersConfig
  mutex: CanaryMutexClient | undefined
  authError?: CliEnvelope<unknown>
}> {
  const controlUrlFlag = getStringFlag(params.flags, 'url', 'controlUrl', 'control-url')
  const apiTokenFlag = getStringFlag(params.flags, 'token', 'apiToken', 'api-token')
  const useCloudLockFlag = getBooleanFlag(params.flags, 'useCloudLock', 'use-cloud-lock')
  const homeDir = getStringFlag(params.flags, 'homeDir', 'home-dir') ?? params.ctx.homeDir

  const providersCfg = await resolveMlProvidersConfig({
    env: params.ctx.envVars,
    homeDir,
    targetEnv: params.env,
    controlUrlOverride: controlUrlFlag,
    apiTokenOverride: apiTokenFlag,
  })

  const injected = params.ctx.mutex ?? (params.flags.mutex as CanaryMutexClient | undefined)
  if (injected) {
    return { providersCfg, mutex: injected }
  }

  const shouldUseCloudLock =
    !params.dryRun &&
    (Boolean(controlUrlFlag) ||
      useCloudLockFlag === true ||
      (params.env !== 'local' &&
        useCloudLockFlag !== false &&
        providersCfg.dashboardLocks.configured))

  if (shouldUseCloudLock) {
    if (!providersCfg.dashboardLocks.controlUrl) {
      return {
        providersCfg,
        mutex: undefined,
        authError: errEnvelope(params.commandId, {
          code: 'PROVIDER_AUTH_MISSING',
          category: 'auth',
          reason:
            'Cloud canary mutex requested (--use-cloud-lock) without Dashboard Control Plane URL.',
          hint: 'Pass --url <url> or set AISAAS_CONTROL_URL and AISAAS_API_TOKEN (or run `aisaaskit login`).',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          status: 'blocked',
          verdict: 'failed',
        }),
      }
    }
    return {
      providersCfg,
      mutex: new DashboardCanaryMutexClient({
        controlUrl: providersCfg.dashboardLocks.controlUrl,
        apiToken: providersCfg.dashboardLocks.apiToken,
        fetchFn: params.ctx.fetchFn,
      }),
    }
  }

  return {
    providersCfg,
    mutex: params.defaultToInMemory ? new InMemoryCanaryMutex() : undefined,
  }
}

function checkRemoteDeployAuth(
  commandId: string,
  remoteKind: 'modal' | 'together' | 'cf-workers-ai',
  providersCfg: ResolvedMlProvidersConfig,
  data?: unknown,
): CliEnvelope<unknown> | null {
  if (remoteKind === 'modal') {
    const missing: string[] = []
    if (!providersCfg.modal.tokenId) missing.push('MODAL_TOKEN_ID')
    if (!providersCfg.modal.tokenSecret) missing.push('MODAL_TOKEN_SECRET')
    if (!providersCfg.modal.deployUrl) missing.push('MODAL_DEPLOY_URL')
    if (missing.length > 0) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: `Modal deployment credentials/endpoint missing: ${missing.join(', ')}.`,
        hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_DEPLOY_URL in environment or ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: data ?? null,
      })
    }
  } else if (remoteKind === 'together') {
    if (!providersCfg.together.apiKey) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Together deployment credentials missing: TOGETHER_API_KEY.',
        hint: 'Set TOGETHER_API_KEY in environment or ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: data ?? null,
      })
    }
  } else if (remoteKind === 'cf-workers-ai') {
    const missing: string[] = []
    if (!providersCfg.cfWorkersAi.accountId) missing.push('CLOUDFLARE_ACCOUNT_ID')
    if (!providersCfg.cfWorkersAi.apiToken) missing.push('CLOUDFLARE_AI_API_TOKEN')
    if (missing.length > 0) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: `Cloudflare Workers AI credentials missing: ${missing.join(', ')}.`,
        hint: 'Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN in environment or ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: data ?? null,
      })
    }
  }
  return null
}

async function dispatchRemoteRouteUpdate(params: {
  remoteKind: 'modal' | 'together' | 'cf-workers-ai'
  providersCfg: ResolvedMlProvidersConfig
  projectId: string
  env: TargetEnv
  candidateId?: string
  baseModel?: string
  canaryPct: number
  action: 'canary' | 'promote' | 'rollback'
  fetchFn?: typeof fetch
}): Promise<unknown> {
  if (params.remoteKind === 'modal') {
    const modal = new ModalAdapter({
      tokenId: params.providersCfg.modal.tokenId!,
      tokenSecret: params.providersCfg.modal.tokenSecret!,
      deployUrl: params.providersCfg.modal.deployUrl,
      inferenceUrl: params.providersCfg.modal.inferenceUrl,
      fetchFn: params.fetchFn,
    })
    return await modal.deployCanary({
      projectId: params.projectId,
      env: params.env,
      candidateId: params.candidateId,
      canaryPct: params.canaryPct,
      action: params.action,
    })
  }
  if (params.remoteKind === 'together') {
    const together = new TogetherAdapter({
      apiKey: params.providersCfg.together.apiKey!,
      baseUrl: params.providersCfg.together.baseUrl,
      fetchFn: params.fetchFn,
    })
    return await together.deployCanary({
      projectId: params.projectId,
      env: params.env,
      candidateId: params.candidateId,
      canaryPct: params.canaryPct,
      action: params.action,
    })
  }
  const cf = new CfWorkersAiAdapter({
    accountId: params.providersCfg.cfWorkersAi.accountId!,
    apiToken: params.providersCfg.cfWorkersAi.apiToken!,
    baseUrl: params.providersCfg.cfWorkersAi.baseUrl,
    fetchFn: params.fetchFn,
  })
  return await cf.deployLora({
    model: params.baseModel ?? DEFAULT_ML_CF_BASE_MODEL,
    candidateId: params.candidateId ?? 'baseline',
    canaryPct:
      params.action === 'promote' ? 100 : params.action === 'rollback' ? 0 : params.canaryPct,
  })
}

export async function handleModelDeploy(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const candidateId = getStringFlag(flags, 'candidate')
  if (!candidateId) {
    throw new InvalidArgsError('Missing required flag --candidate <checkpoint-id>.')
  }
  const target = getStringFlag(flags, 'target')
  if (
    target !== 'modal-vllm' &&
    target !== 'together' &&
    target !== 'sglang' &&
    target !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      'Missing or invalid flag --target. Expected one of: modal-vllm, together, sglang, cf-workers-ai.',
    )
  }
  const canaryPct = getNumberFlag(flags, 'canary')
  if (canaryPct === undefined) {
    throw new InvalidArgsError('Missing required flag --canary <1..50>.')
  }

  const envRaw = getStringFlag(flags, 'env') ?? 'sandbox'
  if (envRaw !== 'sandbox' && envRaw !== 'production' && envRaw !== 'local') {
    throw new InvalidArgsError(`Invalid --env "${envRaw}". Expected sandbox or production.`)
  }

  const providerFlag = getStringFlag(flags, 'provider')
  if (
    providerFlag !== undefined &&
    providerFlag !== 'local' &&
    providerFlag !== 'modal' &&
    providerFlag !== 'together' &&
    providerFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, modal, together, cf-workers-ai.`,
    )
  }
  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const shouldSubmit = !dryRun && submitFlag
  const remoteKind: 'modal' | 'together' | 'cf-workers-ai' | null =
    providerFlag && providerFlag !== 'local'
      ? (providerFlag as 'modal' | 'together' | 'cf-workers-ai')
      : target === 'modal-vllm'
        ? 'modal'
        : target === 'together'
          ? 'together'
          : target === 'cf-workers-ai'
            ? 'cf-workers-ai'
            : null

  const projectId = getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ?? ctx.app ?? 'default'
  const evalVerdict =
    (await resolveEvalVerdict(flags, cwd, dryRun ? 'passed' : 'inconclusive')) ?? 'inconclusive'
  const holderRunnerId = getStringFlag(flags, 'holderRunnerId', 'holder-runner-id') ?? 'cli-runner'
  const holderAgentId = getStringFlag(flags, 'holderAgentId', 'holder-agent-id') ?? 'ml-deploy'
  const ticketId = getStringFlag(flags, 'ticketId', 'ticket-id')
  const ttlSeconds = getNumberFlag(flags, 'ttlSeconds', 'ttl-seconds')

  const { providersCfg, mutex, authError } = await resolveMutexAndProviders({
    commandId,
    flags,
    env: envRaw as TargetEnv,
    dryRun,
    ctx,
    defaultToInMemory: true,
  })
  if (authError) return authError

  // Pre-validate remote credentials before acquiring cloud canary mutex
  if (shouldSubmit && remoteKind && evalVerdict === 'passed' && canaryPct >= 1 && canaryPct <= 50) {
    const missingAuth = checkRemoteDeployAuth(commandId, remoteKind, providersCfg)
    if (missingAuth) return missingAuth
  }

  const effectiveMutex = mutex ?? new InMemoryCanaryMutex()

  const result = await planCanaryDeploy(
    {
      projectId,
      env: envRaw as TargetEnv,
      candidateId,
      target: target as DeployTargetRuntime,
      canaryPct,
      evalVerdict,
      holderRunnerId,
      holderAgentId,
      ticketId,
      ttlSeconds,
    },
    effectiveMutex,
  )

  const baseData = {
    ...result,
    lockLeaseId: result.lockLease?.lease_id ?? null,
    fencingToken: result.lockLease?.fencing_token ?? null,
  }

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: result.blocker ? result.blocker.toUpperCase() : 'CANARY_DEPLOY_BLOCKED',
      category: result.exitCode === EXIT_CODES.INVALID_ARGS ? 'args' : 'gate',
      reason: result.reason,
      exitCode: result.exitCode,
      status: result.exitCode === EXIT_CODES.INVALID_ARGS ? 'failed' : 'blocked',
      verdict: 'failed',
      data: baseData,
    })
  }

  if (dryRun) {
    // Release any in-memory test lease acquired during validation and never return a usable lease on dry-run.
    if (result.lockLease) {
      try {
        await effectiveMutex.release(result.lockLease.lock_key, result.lockLease.lease_id)
      } catch {
        // best-effort cleanup
      }
    }
    return okEnvelope(
      commandId,
      {
        ...baseData,
        status: 'dry_run_planned',
        plan_id: `plan-deploy-${sha256Hex(`${projectId}:${envRaw}:${candidateId}:${target}:${canaryPct}`).slice(0, 12)}`,
        dry_run: true,
        dryRun: true,
        submitted: false,
        persisted: false,
        lockLease: null,
        lockLeaseId: null,
        fencingToken: null,
      },
      'not_applicable',
    )
  }

  if (shouldSubmit && remoteKind) {
    try {
      const remoteDeploy = await dispatchRemoteRouteUpdate({
        remoteKind,
        providersCfg,
        projectId,
        env: envRaw as TargetEnv,
        candidateId,
        baseModel: getStringFlag(flags, 'baseModel', 'base-model', 'base'),
        canaryPct,
        action: 'canary',
        fetchFn: ctx.fetchFn,
      })
      return okEnvelope(
        commandId,
        {
          ...baseData,
          submitted: true,
          remoteDeploy,
          ...(getBooleanFlag(flags, 'registerConsole', 'register-console')
            ? {
                consoleRegistration: await registerModelInConsoleGateway({
                  providersCfg,
                  candidateId,
                  gatewayUrl: getStringFlag(flags, 'gatewayUrl', 'gateway-url', 'baseUrl', 'base-url'),
                  envVars: ctx.envVars,
                  fetchFn: ctx.fetchFn,
                }),
              }
            : {}),
        },
        'passed',
      )
    } catch (err) {
      if (result.lockLease) {
        try {
          await effectiveMutex.release(result.lockLease.lock_key, result.lockLease.lease_id)
        } catch {
          // Best-effort lock release on downstream deploy failure
        }
      }
      throw err
    }
  }

  return okEnvelope(commandId, baseData, 'passed')
}

export async function handleModelRoute(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const action = getStringFlag(flags, 'action')
  if (action !== 'status' && action !== 'promote' && action !== 'rollback') {
    throw new InvalidArgsError(
      'Missing or invalid flag --action. Expected one of: status, promote, rollback.',
    )
  }
  const envRaw = getStringFlag(flags, 'env')
  if (envRaw !== 'local' && envRaw !== 'sandbox' && envRaw !== 'production') {
    throw new InvalidArgsError(
      'Missing or invalid flag --env. Expected one of: local, sandbox, production.',
    )
  }

  const candidateId = getStringFlag(flags, 'candidate')
  if (action === 'promote' && !candidateId) {
    throw new InvalidArgsError('Flag --candidate is required when --action promote is specified.')
  }

  const providerFlag = getStringFlag(flags, 'provider')
  if (
    providerFlag !== undefined &&
    providerFlag !== 'local' &&
    providerFlag !== 'modal' &&
    providerFlag !== 'together' &&
    providerFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, modal, together, cf-workers-ai.`,
    )
  }
  const targetFlag = getStringFlag(flags, 'target')
  if (
    targetFlag !== undefined &&
    targetFlag !== 'modal-vllm' &&
    targetFlag !== 'together' &&
    targetFlag !== 'sglang' &&
    targetFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --target "${targetFlag}". Expected one of: modal-vllm, together, sglang, cf-workers-ai.`,
    )
  }

  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const liveFlag = getBooleanFlag(flags, 'live') ?? false
  const shouldSubmit = !dryRun && submitFlag
  const remoteKind: 'modal' | 'together' | 'cf-workers-ai' | null =
    providerFlag && providerFlag !== 'local'
      ? (providerFlag as 'modal' | 'together' | 'cf-workers-ai')
      : targetFlag === 'together'
        ? 'together'
        : targetFlag === 'cf-workers-ai'
          ? 'cf-workers-ai'
          : targetFlag === 'modal-vllm' || submitFlag
            ? 'modal'
            : null

  const projectId = getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ?? ctx.app ?? 'default'
  const baselineModelId = getStringFlag(flags, 'baselineModelId', 'baseline-model-id')
  const evalVerdict = await resolveEvalVerdict(flags, cwd)
  const autonomyLevel = getStringFlag(flags, 'autonomyLevel', 'autonomy-level') as
    | AutonomyLevel
    | undefined
  const activeCanaryLeaseId = getStringFlag(
    flags,
    'activeCanaryLeaseId',
    'active-canary-lease-id',
  )
  const rawApproval = getRawFlag(flags, 'humanApproval', 'human-approval')
  const humanApproval =
    rawApproval !== undefined
      ? ((await loadJsonValue(rawApproval, cwd, 'human-approval')) as HumanApproval)
      : undefined

  const { providersCfg, mutex: effectiveMutex, authError } = await resolveMutexAndProviders({
    commandId,
    flags,
    env: envRaw as TargetEnv,
    dryRun,
    ctx,
    defaultToInMemory: false,
  })
  if (authError) return authError

  if ((action === 'promote' || action === 'rollback') && shouldSubmit && remoteKind) {
    // Only pre-check remote auth when gates would otherwise pass so A4 / eval gate errors take priority
    const gatesCouldPass =
      action === 'rollback' || (evalVerdict === 'passed' && humanApproval !== undefined)
    if (gatesCouldPass) {
      const missingAuth = checkRemoteDeployAuth(commandId, remoteKind, providersCfg)
      if (missingAuth) return missingAuth
    }
  }

  const result = await planRoutePromote(
    {
      projectId,
      env: envRaw as TargetEnv,
      action,
      candidateId,
      baselineModelId,
      evalVerdict,
      autonomyLevel,
      humanApproval,
      activeCanaryLeaseId,
    },
    effectiveMutex,
  )

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: result.a4Action ?? 'ROUTE_BLOCKED',
      category: result.exitCode === EXIT_CODES.AWAITING_AUTH ? 'auth' : 'gate',
      reason: result.reason,
      exitCode: result.exitCode,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  let remoteRoute: unknown = undefined
  if ((action === 'promote' || action === 'rollback') && shouldSubmit && remoteKind) {
    remoteRoute = await dispatchRemoteRouteUpdate({
      remoteKind,
      providersCfg,
      projectId,
      env: envRaw as TargetEnv,
      candidateId: action === 'promote' ? candidateId : baselineModelId,
      baseModel: getStringFlag(flags, 'baseModel', 'base-model', 'base'),
      canaryPct: action === 'promote' ? 100 : 0,
      action,
      fetchFn: ctx.fetchFn,
    })
  }

  let simulation: {
    stats: ReturnType<FourTierMlRouter['getStats']>
    results: Awaited<ReturnType<FourTierMlRouter['route']>>[]
  } | null = null

  const rawSpec = getRawFlag(flags, 'spec')
  const rawRequests = getRawFlag(flags, 'requests')
  if (action === 'status' && rawSpec !== undefined && rawRequests !== undefined) {
    const spec = await loadDomainSpecInput(rawSpec, cwd)
    const loadedReqs = await loadJsonValue(rawRequests, cwd, 'requests')
    if (!Array.isArray(loadedReqs)) {
      throw new InvalidArgsError('--requests must be a JSON array of MlRouteRequest.')
    }

    let invokeL1: TierModelInvoker | undefined = undefined
    let invokeL1_5: TierModelInvoker | undefined = undefined
    let invokeL2: TierModelInvoker = async ({ request }) => ({
      outputText: JSON.stringify({ evaluated: request.operationId, surface: request.surface }),
      confidence: 0.99,
      tokensIn: 100,
      tokensOut: 50,
      costUsd: 0.015,
      latencyMs: 250,
      schemaOk: true,
    })
    let l1ProviderName = 'modal-vllm'
    let l15ProviderName = 'modal-vllm'
    let l2ProviderName = 'openrouter'

    if (liveFlag) {
      const selectedL1 =
        providerFlag && providerFlag !== 'local'
          ? (providerFlag as 'together' | 'modal' | 'cf-workers-ai')
          : providersCfg.together.configured
            ? 'together'
            : providersCfg.modal.configured && providersCfg.modal.inferenceUrl
              ? 'modal'
              : providersCfg.cfWorkersAi.configured
                ? 'cf-workers-ai'
                : null

      if (!selectedL1) {
        return errEnvelope(commandId, {
          code: 'PROVIDER_AUTH_MISSING',
          category: 'auth',
          reason:
            'Live 4-tier routing (--live) requires configured Together, Modal (with MODAL_INFERENCE_URL), or Cloudflare Workers AI credentials.',
          hint: 'Set TOGETHER_API_KEY, MODAL_TOKEN_ID+MODAL_TOKEN_SECRET+MODAL_INFERENCE_URL, or CLOUDFLARE_ACCOUNT_ID+CLOUDFLARE_AI_API_TOKEN.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          status: 'blocked',
          verdict: 'failed',
          data: result,
        })
      }

      if (selectedL1 === 'together') {
        if (!providersCfg.together.apiKey) {
          return errEnvelope(commandId, {
            code: 'PROVIDER_AUTH_MISSING',
            category: 'auth',
            reason: 'Missing TOGETHER_API_KEY for live Together L1 routing.',
            hint: 'Set TOGETHER_API_KEY in environment or ~/.config/aisaas/ml-providers.json.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            status: 'blocked',
            verdict: 'failed',
            data: result,
          })
        }
        const together = new TogetherAdapter({
          apiKey: providersCfg.together.apiKey,
          baseUrl: providersCfg.together.baseUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1 = together.createTierInvoker()
        invokeL2 = together.createTierInvoker({
          inputCostPer1kTokensUsd: 0.0008,
          outputCostPer1kTokensUsd: 0.0008,
        })
        l1ProviderName = 'together'
        l2ProviderName = 'together'
      } else if (selectedL1 === 'modal') {
        if (
          !providersCfg.modal.tokenId ||
          !providersCfg.modal.tokenSecret ||
          !providersCfg.modal.inferenceUrl
        ) {
          return errEnvelope(commandId, {
            code: 'PROVIDER_AUTH_MISSING',
            category: 'auth',
            reason:
              'Missing MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, or MODAL_INFERENCE_URL for live Modal routing.',
            hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_INFERENCE_URL in environment or ~/.config/aisaas/ml-providers.json.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            status: 'blocked',
            verdict: 'failed',
            data: result,
          })
        }
        const modal = new ModalAdapter({
          tokenId: providersCfg.modal.tokenId,
          tokenSecret: providersCfg.modal.tokenSecret,
          inferenceUrl: providersCfg.modal.inferenceUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1 = modal.createTierInvoker()
        invokeL1_5 = modal.createTierInvoker()
        invokeL2 = modal.createTierInvoker({
          inputCostPer1kTokensUsd: 0.0009,
          outputCostPer1kTokensUsd: 0.0009,
        })
        l1ProviderName = 'modal-vllm'
        l15ProviderName = 'modal-vllm'
        l2ProviderName = 'modal-vllm'
      } else {
        if (!providersCfg.cfWorkersAi.accountId || !providersCfg.cfWorkersAi.apiToken) {
          return errEnvelope(commandId, {
            code: 'PROVIDER_AUTH_MISSING',
            category: 'auth',
            reason:
              'Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_AI_API_TOKEN for live Cloudflare Workers AI routing.',
            hint: 'Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN in environment or ~/.config/aisaas/ml-providers.json.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            status: 'blocked',
            verdict: 'failed',
            data: result,
          })
        }
        const cf = new CfWorkersAiAdapter({
          accountId: providersCfg.cfWorkersAi.accountId,
          apiToken: providersCfg.cfWorkersAi.apiToken,
          baseUrl: providersCfg.cfWorkersAi.baseUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1 = cf.createTierInvoker({ candidateId })
        l1ProviderName = 'cf-workers-ai'
      }

      if (
        !invokeL1_5 &&
        providersCfg.modal.configured &&
        providersCfg.modal.tokenId &&
        providersCfg.modal.tokenSecret &&
        providersCfg.modal.inferenceUrl
      ) {
        const modalVlm = new ModalAdapter({
          tokenId: providersCfg.modal.tokenId,
          tokenSecret: providersCfg.modal.tokenSecret,
          inferenceUrl: providersCfg.modal.inferenceUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1_5 = modalVlm.createTierInvoker()
        l15ProviderName = 'modal-vllm'
      }
    }

    const router = new FourTierMlRouter({
      projectId,
      env: envRaw as TargetEnv,
      spec,
      models: {
        l1: {
          provider: l1ProviderName,
          model: candidateId ?? DEFAULT_ML_TEXT_LORA_MODEL,
          tier: 'L1',
        },
        l1_5: {
          provider: l15ProviderName,
          model: getStringFlag(flags, 'vlmModel', 'vlm-model') ?? DEFAULT_ML_VLM_LORA_MODEL,
          tier: 'L1.5',
        },
        l2: {
          provider: l2ProviderName,
          model: baselineModelId ?? DEFAULT_ML_L2_TEACHER_MODEL,
          tier: 'L2',
        },
      },
      invokeL1,
      invokeL1_5,
      invokeL2,
    })
    const results = []
    for (const req of loadedReqs as MlRouteRequest[]) {
      results.push(await router.route(req))
    }
    simulation = {
      stats: router.getStats(),
      results,
    }
  }

  const consoleRegistration =
    action === 'promote' &&
    shouldSubmit &&
    candidateId &&
    getBooleanFlag(flags, 'registerConsole', 'register-console')
      ? await registerModelInConsoleGateway({
          providersCfg,
          candidateId,
          gatewayUrl: getStringFlag(flags, 'gatewayUrl', 'gateway-url', 'baseUrl', 'base-url'),
          envVars: ctx.envVars,
          fetchFn: ctx.fetchFn,
        })
      : undefined

  const data = {
    ...result,
    ...(remoteRoute !== undefined ? { submitted: true, remoteRoute } : {}),
    ...(consoleRegistration !== undefined ? { consoleRegistration } : {}),
    ...(liveFlag ? { live: true } : {}),
    ...(simulation ? { simulation } : {}),
  }

  return okEnvelope(commandId, data, 'passed')
}

function normalizeMlGatewayBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
}

async function registerModelInConsoleGateway(params: {
  providersCfg: ResolvedMlProvidersConfig
  candidateId: string
  gatewayUrl?: string
  envVars?: Record<string, string | undefined>
  fetchFn?: typeof fetch
}): Promise<{ registered: boolean; gateway_id: string; model_id: string; reason?: string }> {
  const controlUrl = params.providersCfg.dashboardLocks.controlUrl?.replace(/\/+$/, '')
  const apiToken = params.providersCfg.dashboardLocks.apiToken
  if (!controlUrl || !apiToken) {
    return {
      registered: false,
      gateway_id: 'modal-ml',
      model_id: params.candidateId,
      reason: 'Console URL or bearer token not configured',
    }
  }
  const fetchImpl = params.fetchFn ?? fetch
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiToken}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
  }
  try {
    const getRes = await fetchImpl(`${controlUrl}/v1/control/ai/gateways`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    if (!getRes.ok) {
      return {
        registered: false,
        gateway_id: 'modal-ml',
        model_id: params.candidateId,
        reason: `GET /v1/control/ai/gateways returned HTTP ${getRes.status}`,
      }
    }
    const body = (await getRes.json()) as { gateways?: Array<Record<string, unknown>> }
    const gateways = Array.isArray(body.gateways) ? [...body.gateways] : []
    const gwIdx = gateways.findIndex((g) => g.id === 'modal-ml')
    const explicitGatewayUrl = params.gatewayUrl?.trim()
    const envGatewayUrl = (
      params.envVars?.AISAAS_ML_GATEWAY_URL ??
      process.env.AISAAS_ML_GATEWAY_URL ??
      ''
    ).trim()
    const modalBase = explicitGatewayUrl
      ? normalizeMlGatewayBaseUrl(explicitGatewayUrl)
      : params.providersCfg.modal.inferenceUrl
        ? normalizeMlGatewayBaseUrl(params.providersCfg.modal.inferenceUrl)
        : params.providersCfg.modal.deployUrl
          ? normalizeMlGatewayBaseUrl(
              params.providersCfg.modal.deployUrl.replace(/\/deploy\/?$/i, ''),
            )
          : envGatewayUrl
            ? normalizeMlGatewayBaseUrl(envGatewayUrl)
            : ''
    const entry = {
      id: params.candidateId,
      input_per_1m_usd: 0.05,
      output_per_1m_usd: 0.15,
    }
    if (gwIdx >= 0) {
      const gw = gateways[gwIdx]!
      const prevModels = Array.isArray(gw.models)
        ? (gw.models as Array<Record<string, unknown>>)
        : []
      const nextModels = prevModels.some((m) => m.id === params.candidateId)
        ? prevModels
        : [...prevModels, entry]
      gateways[gwIdx] = {
        ...gw,
        ...(explicitGatewayUrl ? { base_url: modalBase } : {}),
        models: nextModels,
      }
    } else {
      if (!modalBase) {
        return {
          registered: false,
          gateway_id: 'modal-ml',
          model_id: params.candidateId,
          reason:
            'Missing ML gateway URL: pass --gateway-url <https://.../v1>, set AISAAS_ML_GATEWAY_URL, or configure MODAL_INFERENCE_URL / MODAL_DEPLOY_URL.',
        }
      }
      gateways.push({
        id: 'modal-ml',
        name: 'Modal Serverless ML (LoRA GPU)',
        provider: 'openai-compatible',
        base_url: modalBase,
        api_key_secret_name: 'MODAL_ML_API_KEY',
        enabled: true,
        models: [entry],
      })
    }
    const putRes = await fetchImpl(`${controlUrl}/v1/control/ai/gateways`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ gateways }),
      signal: AbortSignal.timeout(15_000),
    })
    return {
      registered: putRes.ok,
      gateway_id: 'modal-ml',
      model_id: params.candidateId,
      ...(putRes.ok ? {} : { reason: `PUT /v1/control/ai/gateways returned HTTP ${putRes.status}` }),
    }
  } catch (err) {
    return {
      registered: false,
      gateway_id: 'modal-ml',
      model_id: params.candidateId,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

const TERMINAL_JOB_STATUS_RE = /^(?:completed|succeeded|failed|error|cancelled|canceled)$/i

export async function handleModelStatus(
  commandId: string,
  flags: Record<string, unknown>,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const jobId = getStringFlag(flags, 'job', 'jobId', 'job-id')
  if (!jobId) {
    throw new InvalidArgsError('Missing required flag --job <remote-job-id>.')
  }

  const providerFlag = getStringFlag(flags, 'provider')
  if (providerFlag !== undefined && providerFlag !== 'together' && providerFlag !== 'modal') {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: together, modal.`,
    )
  }

  const cancel = getBooleanFlag(flags, 'cancel') ?? false
  const waitFlag = getBooleanFlag(flags, 'wait') ?? false
  const pollIntervalMs = Math.max(
    100,
    getNumberFlag(flags, 'pollIntervalMs', 'poll-interval-ms') ?? 5000,
  )
  const timeoutSeconds = Math.max(
    5,
    getNumberFlag(flags, 'timeoutSeconds', 'timeout-seconds') ?? 900,
  )
  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const targetEnv = parseOptionalTargetEnvFlag(flags)
  const providersCfg = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv,
  })

  const inferredProvider: 'together' | 'modal' | null =
    (providerFlag as 'together' | 'modal' | undefined) ??
    (/^modal[-_]/i.test(jobId)
      ? 'modal'
      : /^ft[-_]/i.test(jobId)
        ? 'together'
        : providersCfg.together.configured && !providersCfg.modal.configured
          ? 'together'
          : providersCfg.modal.configured && !providersCfg.together.configured
            ? 'modal'
            : null)

  if (!inferredProvider) {
    throw new InvalidArgsError(
      'Unable to infer --provider from job ID; pass --provider together or --provider modal.',
    )
  }

  if (dryRun) {
    return okEnvelope(
      commandId,
      {
        jobId,
        provider: inferredProvider,
        status: cancel ? 'dry_run_cancel' : waitFlag ? 'dry_run_wait' : 'dry_run_status',
        cancelled: false,
        dryRun: true,
        dry_run: true,
        checkpointUri: null,
        fineTunedModel: null,
        artifactTag: null,
        artifactUri: null,
        stubRunner: null,
        metrics: null,
        error: null,
      },
      'not_applicable',
    )
  }

  const sleepImpl =
    ctx.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

  if (inferredProvider === 'together') {
    if (!providersCfg.together.apiKey) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Together AI credentials are not configured (missing TOGETHER_API_KEY).',
        hint: 'Set TOGETHER_API_KEY in environment or ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
    const adapter = new TogetherAdapter({
      apiKey: providersCfg.together.apiKey,
      baseUrl: providersCfg.together.baseUrl,
      fetchFn: ctx.fetchFn,
    })
    const deadlineMs = Date.now() + timeoutSeconds * 1000
    let polls = 0
    let res = cancel
      ? await adapter.cancelFineTuneJob(jobId)
      : await adapter.getFineTuneStatus(jobId)
    polls++
    while (waitFlag && !cancel && !TERMINAL_JOB_STATUS_RE.test(res.status)) {
      if (Date.now() >= deadlineMs) {
        return errEnvelope(commandId, {
          code: 'JOB_WAIT_TIMEOUT',
          category: 'timeout',
          reason: `Timed out after ${timeoutSeconds}s waiting for Together job "${jobId}" (last status: ${res.status}).`,
          exitCode: EXIT_CODES.TIMEOUT,
          verdict: 'inconclusive',
          data: { jobId: res.remoteJobId, provider: 'together', status: res.status, polls },
        })
      }
      await sleepImpl(pollIntervalMs)
      res = await adapter.getFineTuneStatus(jobId)
      polls++
    }
    const isFailed = /^(?:failed|error)$/i.test(res.status)
    return okEnvelope(
      commandId,
      {
        jobId: res.remoteJobId,
        provider: 'together',
        status: res.status,
        cancelled: cancel || /^cancel/i.test(res.status),
        checkpointUri: null,
        fineTunedModel: res.fineTunedModel ?? null,
        artifactTag: null,
        artifactUri: null,
        stubRunner: false,
        metrics: null,
        error: typeof res.raw.error === 'string' ? res.raw.error : null,
        ...(waitFlag ? { polls } : {}),
        raw: res.raw,
      },
      isFailed ? 'failed' : 'passed',
    )
  }

  const missingModal: string[] = []
  if (!providersCfg.modal.tokenId) missingModal.push('MODAL_TOKEN_ID')
  if (!providersCfg.modal.tokenSecret) missingModal.push('MODAL_TOKEN_SECRET')
  if (
    !providersCfg.modal.trainUrl &&
    !providersCfg.modal.quantizeUrl &&
    !providersCfg.modal.deployUrl &&
    !providersCfg.modal.inferenceUrl
  ) {
    missingModal.push('MODAL_TRAIN_URL')
  }
  if (missingModal.length > 0) {
    return errEnvelope(commandId, {
      code: 'PROVIDER_AUTH_MISSING',
      category: 'auth',
      reason: `Modal job status credentials/endpoint missing: ${missingModal.join(', ')}.`,
      hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_TRAIN_URL (or another Modal gateway URL) in environment or ~/.config/aisaas/ml-providers.json.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      status: 'blocked',
      verdict: 'failed',
    })
  }

  const adapter = new ModalAdapter({
    tokenId: providersCfg.modal.tokenId!,
    tokenSecret: providersCfg.modal.tokenSecret!,
    trainUrl: providersCfg.modal.trainUrl,
    quantizeUrl: providersCfg.modal.quantizeUrl,
    deployUrl: providersCfg.modal.deployUrl,
    inferenceUrl: providersCfg.modal.inferenceUrl,
    fetchFn: ctx.fetchFn,
  })
  const deadlineMs = Date.now() + timeoutSeconds * 1000
  let polls = 0
  let res = cancel ? await adapter.cancelJob(jobId) : await adapter.getJobStatus(jobId)
  polls++
  while (waitFlag && !cancel && !TERMINAL_JOB_STATUS_RE.test(res.status)) {
    if (Date.now() >= deadlineMs) {
      return errEnvelope(commandId, {
        code: 'JOB_WAIT_TIMEOUT',
        category: 'timeout',
        reason: `Timed out after ${timeoutSeconds}s waiting for Modal job "${jobId}" (last status: ${res.status}).`,
        exitCode: EXIT_CODES.TIMEOUT,
        verdict: 'inconclusive',
        data: { jobId: res.remoteJobId, provider: 'modal', status: res.status, polls },
      })
    }
    await sleepImpl(pollIntervalMs)
    res = await adapter.getJobStatus(jobId)
    polls++
  }

  const notices: string[] = []
  if (res.stubRunner === true) {
    notices.push(
      'Modal job completed in stub_runner mode (no real LoRA/quantized weights produced).',
    )
  }
  const isFailed = /^(?:failed|error)$/i.test(res.status)
  return okEnvelope(
    commandId,
    {
      jobId: res.remoteJobId,
      provider: 'modal',
      kind: res.kind ?? null,
      stage: res.stage ?? null,
      status: res.status,
      cancelled: cancel || /^cancel/i.test(res.status),
      checkpointUri: res.checkpointUri ?? null,
      fineTunedModel: null,
      artifactTag: res.artifactTag ?? null,
      artifactUri: res.artifactUri ?? null,
      stubRunner: res.stubRunner ?? null,
      metrics: res.metrics ?? null,
      error: res.error ?? null,
      createdAt: res.createdAt ?? null,
      startedAt: res.startedAt ?? null,
      completedAt: res.completedAt ?? null,
      cancelledAt: res.cancelledAt ?? null,
      ...(waitFlag ? { polls } : {}),
      raw: res.raw,
    },
    isFailed ? 'failed' : res.stubRunner === true ? 'inconclusive' : 'passed',
    notices,
  )
}

export async function handleModelList(
  commandId: string,
  flags: Record<string, unknown>,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const providerFlag = getStringFlag(flags, 'provider')
  if (
    providerFlag !== undefined &&
    providerFlag !== 'modal' &&
    providerFlag !== 'together' &&
    providerFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: modal, together, cf-workers-ai.`,
    )
  }
  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const targetEnv = parseOptionalTargetEnvFlag(flags)
  const providersCfg = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv,
  })

  const models: Array<{
    provider: string
    id: string
    owner: string
    status: string
    modality?: string
  }> = []
  const errors: Array<{ provider: string; reason: string }> = []

  const wantModal = !providerFlag || providerFlag === 'modal'
  const wantTogether = !providerFlag || providerFlag === 'together'
  const wantCf = !providerFlag || providerFlag === 'cf-workers-ai'

  if (wantModal) {
    if (
      providersCfg.modal.tokenId &&
      providersCfg.modal.tokenSecret &&
      (providersCfg.modal.inferenceUrl ||
        providersCfg.modal.trainUrl ||
        providersCfg.modal.deployUrl ||
        providersCfg.modal.quantizeUrl)
    ) {
      try {
        const adapter = new ModalAdapter({
          tokenId: providersCfg.modal.tokenId,
          tokenSecret: providersCfg.modal.tokenSecret,
          trainUrl: providersCfg.modal.trainUrl,
          quantizeUrl: providersCfg.modal.quantizeUrl,
          deployUrl: providersCfg.modal.deployUrl,
          inferenceUrl: providersCfg.modal.inferenceUrl,
          fetchFn: ctx.fetchFn,
        })
        const res = await adapter.listModels()
        for (const m of res.models) {
          models.push({
            provider: 'modal',
            id: m.id,
            owner: m.ownedBy,
            status: res.liveWeightsMounted ? 'ready' : 'base',
            ...(m.modality ? { modality: m.modality } : {}),
          })
        }
      } catch (err) {
        errors.push({ provider: 'modal', reason: (err as Error).message })
      }
    } else if (providerFlag === 'modal') {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Modal credentials/endpoints are not configured.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
  }

  if (wantTogether) {
    if (providersCfg.together.apiKey) {
      try {
        const adapter = new TogetherAdapter({
          apiKey: providersCfg.together.apiKey,
          baseUrl: providersCfg.together.baseUrl,
          fetchFn: ctx.fetchFn,
        })
        const jobs = await adapter.listFineTunes()
        for (const j of jobs) {
          models.push({
            provider: 'together',
            id: j.model ?? j.id,
            owner: 'together-finetune',
            status: j.status,
          })
        }
      } catch (err) {
        errors.push({ provider: 'together', reason: (err as Error).message })
      }
    } else if (providerFlag === 'together') {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Together AI credentials are not configured (missing TOGETHER_API_KEY).',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
  }

  if (wantCf) {
    if (providersCfg.cfWorkersAi.accountId && providersCfg.cfWorkersAi.apiToken) {
      try {
        const adapter = new CfWorkersAiAdapter({
          accountId: providersCfg.cfWorkersAi.accountId,
          apiToken: providersCfg.cfWorkersAi.apiToken,
          baseUrl: providersCfg.cfWorkersAi.baseUrl,
          fetchFn: ctx.fetchFn,
        })
        const res = await adapter.listFinetunes()
        for (const ft of res.finetunes) {
          const ftId =
            typeof ft.name === 'string' && ft.name.trim()
              ? ft.name.trim()
              : typeof ft.id === 'string' && ft.id.trim()
                ? ft.id.trim()
                : 'unknown'
          const ftOwner =
            typeof ft.model === 'string' && ft.model.trim() ? ft.model.trim() : 'cf-lora'
          models.push({
            provider: 'cf-workers-ai',
            id: ftId,
            owner: ftOwner,
            status: 'ready',
          })
        }
      } catch (err) {
        errors.push({ provider: 'cf-workers-ai', reason: (err as Error).message })
      }
    } else if (providerFlag === 'cf-workers-ai') {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Cloudflare Workers AI credentials are not configured.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
  }

  return okEnvelope(
    commandId,
    {
      total: models.length,
      providerFilter: providerFlag ?? null,
      models,
      errors,
    },
    errors.length > 0 && models.length === 0 ? 'inconclusive' : 'passed',
  )
}

export async function handleModelTest(
  commandId: string,
  flags: Record<string, unknown>,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const model = getStringFlag(flags, 'model', 'candidate')
  if (!model) {
    throw new InvalidArgsError('Missing required flag --model <checkpoint-or-model-id>.')
  }
  const prompt = getStringFlag(flags, 'prompt')
  if (!prompt) {
    throw new InvalidArgsError('Missing required flag --prompt <text>.')
  }
  const systemPrompt = getStringFlag(flags, 'system')
  const maxTokens = getNumberFlag(flags, 'maxTokens', 'max-tokens') ?? 256
  const temperature = getNumberFlag(flags, 'temperature') ?? 0
  const expectJson = getBooleanFlag(flags, 'expectJson', 'expect-json') ?? false

  const providerFlag = getStringFlag(flags, 'provider')
  if (
    providerFlag !== undefined &&
    providerFlag !== 'modal' &&
    providerFlag !== 'together' &&
    providerFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: modal, together, cf-workers-ai.`,
    )
  }

  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const targetEnv = parseOptionalTargetEnvFlag(flags)
  const providersCfg = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv,
  })

  const inferredProvider: 'modal' | 'together' | 'cf-workers-ai' | null =
    (providerFlag as 'modal' | 'together' | 'cf-workers-ai' | undefined) ??
    (/^modal[-_]/i.test(model)
      ? 'modal'
      : /^@cf\//i.test(model)
        ? 'cf-workers-ai'
        : providersCfg.modal.configured
          ? 'modal'
          : providersCfg.together.configured
            ? 'together'
            : providersCfg.cfWorkersAi.configured
              ? 'cf-workers-ai'
              : null)

  if (!inferredProvider) {
    return errEnvelope(commandId, {
      code: 'PROVIDER_AUTH_MISSING',
      category: 'auth',
      reason: 'No configured ML inference provider found (modal, together, or cf-workers-ai).',
      hint: 'Configure Modal, Together AI, or Cloudflare Workers AI credentials and retry.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      status: 'blocked',
      verdict: 'failed',
    })
  }

  const messages: Array<{ role: string; content: string }> = [
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    { role: 'user', content: prompt },
  ]

  if (dryRun) {
    return okEnvelope(
      commandId,
      {
        provider: inferredProvider,
        model,
        latencyMs: 0,
        content: '',
        jsonValid: null,
        dryRun: true,
        dry_run: true,
        messages,
      },
      'not_applicable',
    )
  }

  let res: {
    model: string
    content: string
    latencyMs: number
    usage: { promptTokens: number; completionTokens: number; totalTokens: number }
    raw: Record<string, unknown>
  }

  if (inferredProvider === 'modal') {
    if (
      !providersCfg.modal.tokenId ||
      !providersCfg.modal.tokenSecret ||
      (!providersCfg.modal.inferenceUrl && !providersCfg.modal.trainUrl && !providersCfg.modal.deployUrl)
    ) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Modal credentials/endpoint missing for live inference.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
    const adapter = new ModalAdapter({
      tokenId: providersCfg.modal.tokenId,
      tokenSecret: providersCfg.modal.tokenSecret,
      trainUrl: providersCfg.modal.trainUrl,
      quantizeUrl: providersCfg.modal.quantizeUrl,
      deployUrl: providersCfg.modal.deployUrl,
      inferenceUrl: providersCfg.modal.inferenceUrl,
      fetchFn: ctx.fetchFn,
    })
    res = await adapter.chatCompletion({ model, messages, maxTokens, temperature })
  } else if (inferredProvider === 'together') {
    if (!providersCfg.together.apiKey) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Together AI credentials missing (TOGETHER_API_KEY).',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
    const adapter = new TogetherAdapter({
      apiKey: providersCfg.together.apiKey,
      baseUrl: providersCfg.together.baseUrl,
      fetchFn: ctx.fetchFn,
    })
    res = await adapter.chatCompletion({ model, messages, maxTokens, temperature })
  } else {
    if (!providersCfg.cfWorkersAi.accountId || !providersCfg.cfWorkersAi.apiToken) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Cloudflare Workers AI credentials missing.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
    const adapter = new CfWorkersAiAdapter({
      accountId: providersCfg.cfWorkersAi.accountId,
      apiToken: providersCfg.cfWorkersAi.apiToken,
      baseUrl: providersCfg.cfWorkersAi.baseUrl,
      fetchFn: ctx.fetchFn,
    })
    res = await adapter.chatCompletion({ model, messages, maxTokens, temperature })
  }

  let parsedJson: unknown = undefined
  let jsonValid: boolean | null = null
  if (expectJson) {
    try {
      parsedJson = JSON.parse(res.content.trim())
      jsonValid = true
    } catch {
      jsonValid = false
    }
  }

  const payload = {
    provider: inferredProvider,
    model: res.model,
    latencyMs: res.latencyMs,
    content: res.content,
    jsonValid,
    ...(parsedJson !== undefined ? { parsedJson } : {}),
    usage: res.usage,
  }

  if (expectJson && jsonValid === false) {
    return errEnvelope(commandId, {
      code: 'MODEL_TEST_INVALID_JSON',
      category: 'gate',
      reason: `Model "${model}" output failed --expect-json strict JSON validation.`,
      exitCode: EXIT_CODES.GATE_FAILED,
      verdict: 'failed',
      data: payload,
    })
  }

  return okEnvelope(commandId, payload, 'passed')
}

