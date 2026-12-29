import * as cp from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256Hex } from '@aisaaskit/core'
import { EXIT_CODES, type CliEnvelope } from '@aisaaskit/contracts'
import { CLI_VERSION } from '../../core/constants.js'
import {
  buildMlProvidersStatusReport,
  probeMlProviders,
  resolveMlProvidersConfig,
  resolveModalConfigFromConsoleVault,
  type ResolvedMlProvidersConfig,
} from './providers.js'
import {
  InvalidArgsError,
  errEnvelope,
  getBooleanFlag,
  getStringFlag,
  okEnvelope,
  parseOptionalTargetEnvFlag,
  type MlExecuteContext,
} from './helpers.js'

async function hydrateModalFromVaultIfNeeded(
  config: ResolvedMlProvidersConfig,
  ctx: MlExecuteContext,
  allowVaultFallback: boolean,
): Promise<ResolvedMlProvidersConfig> {
  if (!allowVaultFallback || config.modal.configured || !config.dashboardLocks.configured) {
    return config
  }
  const vaultModal = await resolveModalConfigFromConsoleVault({
    controlUrl: config.dashboardLocks.controlUrl,
    apiToken: config.dashboardLocks.apiToken,
    fetchFn: ctx.fetchFn,
  })
  if (!vaultModal) return config
  const base = vaultModal.baseUrl
  const trainUrl = config.modal.trainUrl ?? (base ? `${base}/train` : undefined)
  const quantizeUrl = config.modal.quantizeUrl ?? (base ? `${base}/quantize` : undefined)
  const deployUrl = config.modal.deployUrl ?? (base ? `${base}/deploy` : undefined)
  const inferenceUrl = config.modal.inferenceUrl ?? base
  return {
    ...config,
    modal: {
      configured: true,
      tokenId: vaultModal.tokenId,
      tokenSecret: vaultModal.tokenSecret,
      trainUrl,
      quantizeUrl,
      deployUrl,
      inferenceUrl,
      toJSON: () => ({
        configured: true,
        endpoints: {
          train: Boolean(trainUrl),
          quantize: Boolean(quantizeUrl),
          deploy: Boolean(deployUrl),
          inference: Boolean(inferenceUrl),
        },
      }),
    },
  }
}

export async function handleProviderStatus(
  commandId: string,
  flags: Record<string, unknown>,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const probe = getBooleanFlag(flags, 'probe') ?? false
  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const targetEnv = parseOptionalTargetEnvFlag(flags)
  const rawConfig = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv,
  })
  const config = await hydrateModalFromVaultIfNeeded(
    rawConfig,
    ctx,
    probe && targetEnv !== 'local',
  )
  const report = probe
    ? await probeMlProviders(config, { fetchFn: ctx.fetchFn })
    : buildMlProvidersStatusReport(config)
  if (probe && report.degraded) {
    const notices: string[] = []
    for (const name of report.unreachableProviders ?? []) {
      const entry = report.providers[name as keyof typeof report.providers]
      const detail =
        entry?.probe?.reason ??
        (entry?.probe?.status ? `HTTP ${entry.probe.status}` : 'unreachable')
      if (name === 'modal' && detail === 'endpoints_not_deployed') {
        notices.push(
          'Provider "modal" tokens are configured, but no Web Endpoints are deployed yet (endpoints_not_deployed). Run `aisaaskit ml provider deploy --provider modal` and save the endpoint URLs in ~/.config/aisaas/ml-providers.json.',
        )
      } else {
        notices.push(`Provider "${name}" probe degraded/unreachable (${detail}).`)
      }
    }
    for (const name of report.stubProviders ?? []) {
      notices.push(
        `Provider "${name}" gateway is reachable, but live weights are NOT mounted (stub_gateway=true, live_weights_mounted=false); train a checkpoint with \`aisaaskit ml model train --provider modal --submit\` first.`,
      )
    }
    return okEnvelope(commandId, report, 'inconclusive', notices)
  }
  return okEnvelope(commandId, report, 'passed')
}

function resolveBundledModalWorkerPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.join(here, 'modal_worker.py'),
    path.resolve(here, '../../../src/services/ml/modal_worker.py'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  throw new InvalidArgsError(
    `Bundled modal_worker.py not found in ${here}. Reinstall @aisaaskit/cli or build the monorepo first.`,
  )
}

function detectModalCliRunner(
  spawnFn: NonNullable<MlExecuteContext['spawnSyncFn']>,
  env: Record<string, string | undefined>,
): { bin: string; prefixArgs: string[] } | null {
  const direct = spawnFn('modal', ['--version'], { env, encoding: 'utf8', timeout: 10_000 })
  if (!direct.error && direct.status === 0) {
    return { bin: 'modal', prefixArgs: [] }
  }
  const uvx = spawnFn('uvx', ['--version'], { env, encoding: 'utf8', timeout: 10_000 })
  if (!uvx.error && uvx.status === 0) {
    return { bin: 'uvx', prefixArgs: ['--python', '3.12', 'modal'] }
  }
  return null
}

function extractModalEndpointUrl(output: string): string | null {
  const m = /https:\/\/[a-z0-9-]+--aisaas-ml-gateway-api[^\s)]+\.modal\.run/i.exec(output)
  return m ? m[0].replace(/\/+$/, '') : null
}

export async function handleProviderDeploy(
  commandId: string,
  flags: Record<string, unknown>,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const provider = (getStringFlag(flags, 'provider') ?? 'modal').toLowerCase()
  if (provider !== 'modal') {
    throw new InvalidArgsError(
      `Unsupported --provider "${provider}" for deploy. Currently only "modal" is supported.`,
    )
  }
  const gpuSpec = getStringFlag(flags, 'gpu') ?? 'L4,A10G,L40S,T4'
  const syncConsole = getBooleanFlag(flags, 'syncConsole', 'sync-console') ?? false
  const targetEnv = parseOptionalTargetEnvFlag(flags) ?? 'production'
  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const workerPath = resolveBundledModalWorkerPath()

  const rawConfig = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    targetEnv,
    controlUrlOverride: getStringFlag(flags, 'url', 'controlUrl', 'control-url'),
    apiTokenOverride: getStringFlag(flags, 'token', 'apiToken', 'api-token'),
  })
  const config = await hydrateModalFromVaultIfNeeded(rawConfig, ctx, targetEnv !== 'local')

  if (dryRun) {
    return okEnvelope(
      commandId,
      {
        provider: 'modal',
        workerPath,
        gpuSpec,
        deployed: false,
        dryRun: true,
        dry_run: true,
        endpointUrl: config.modal.inferenceUrl ?? null,
        consoleSynced: false,
        plannedSteps: [
          'modal secret create --force aisaas-ml-gateway-auth AISAAS_MODAL_AUTH_SHA256=<sha256> AISAAS_MODAL_LIVE_INFERENCE_ENABLED=1',
          `AISAAS_MODAL_GPU=${gpuSpec} modal deploy ${workerPath}`,
          ...(syncConsole
            ? [
                'PUT /v1/control/credentials/modal_ml_api_key',
                'PUT /v1/control/ai/gateways (upsert modal-ml)',
              ]
            : []),
        ],
      },
      'not_applicable',
    )
  }

  if (!config.modal.tokenId || !config.modal.tokenSecret) {
    return errEnvelope(commandId, {
      code: 'PROVIDER_AUTH_MISSING',
      category: 'auth',
      reason: 'Modal credentials are not configured (missing MODAL_TOKEN_ID / MODAL_TOKEN_SECRET).',
      hint: 'Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET in environment or ~/.config/aisaas/ml-providers.json.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      status: 'blocked',
      verdict: 'failed',
    })
  }

  const spawnFn: NonNullable<MlExecuteContext['spawnSyncFn']> =
    ctx.spawnSyncFn ??
    ((cmd, args, opts) => {
      const res = cp.spawnSync(cmd, args, opts)
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        error: res.error,
      }
    })

  const childEnv: Record<string, string | undefined> = {
    ...(ctx.envVars ?? process.env),
    MODAL_TOKEN_ID: config.modal.tokenId,
    MODAL_TOKEN_SECRET: config.modal.tokenSecret,
    AISAAS_MODAL_GPU: gpuSpec,
  }

  const runner = detectModalCliRunner(spawnFn, childEnv)
  if (!runner) {
    return errEnvelope(commandId, {
      code: 'MODAL_CLI_MISSING',
      category: 'capability',
      reason: 'Neither `modal` CLI nor `uvx` was found on PATH.',
      hint: 'Install uv (`curl -LsSf https://astral.sh/uv/install.sh | sh`) or `pip install modal`, then retry.',
      exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
      verdict: 'failed',
    })
  }

  const authSha = sha256Hex(`${config.modal.tokenId}:${config.modal.tokenSecret}`)
  const secretRes = spawnFn(
    runner.bin,
    [
      ...runner.prefixArgs,
      'secret',
      'create',
      '--force',
      'aisaas-ml-gateway-auth',
      `AISAAS_MODAL_AUTH_SHA256=${authSha}`,
      'AISAAS_MODAL_LIVE_INFERENCE_ENABLED=1',
    ],
    { env: childEnv, encoding: 'utf8', timeout: 60_000 },
  )
  if (secretRes.error || secretRes.status !== 0) {
    return errEnvelope(commandId, {
      code: 'MODAL_SECRET_UPDATE_FAILED',
      category: 'execution',
      reason: (secretRes.stderr || secretRes.stdout || secretRes.error?.message || 'Failed to update Modal secret').trim(),
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      verdict: 'failed',
    })
  }

  const deployRes = spawnFn(
    runner.bin,
    [...runner.prefixArgs, 'deploy', workerPath],
    { env: childEnv, encoding: 'utf8', timeout: 300_000 },
  )
  const combinedOut = `${deployRes.stdout}\n${deployRes.stderr}`
  if (deployRes.error || deployRes.status !== 0) {
    if (/add a payment method/i.test(combinedOut)) {
      return errEnvelope(commandId, {
        code: 'MODAL_PAYMENT_METHOD_REQUIRED',
        category: 'auth',
        reason: 'Modal requires a payment method on your workspace before deploying GPU functions.',
        hint: 'Open https://modal.com/settings -> Usage & billing, add a payment method (Starter includes $30/mo free credits), then re-run `aisaaskit ml provider deploy --provider modal`.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
      })
    }
    return errEnvelope(commandId, {
      code: 'MODAL_DEPLOY_FAILED',
      category: 'execution',
      reason: (deployRes.stderr || deployRes.stdout || deployRes.error?.message || 'Modal deploy failed').trim().slice(-800),
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      verdict: 'failed',
    })
  }

  const endpointUrl =
    extractModalEndpointUrl(combinedOut) ?? config.modal.inferenceUrl ?? null

  let consoleSynced = false
  const notices: string[] = []
  if (syncConsole) {
    const controlUrl = config.dashboardLocks.controlUrl?.replace(/\/+$/, '')
    const apiToken = config.dashboardLocks.apiToken
    if (!controlUrl || !apiToken || !endpointUrl) {
      notices.push('Skipped --sync-console because Console URL/token or deployed Modal endpoint URL was unavailable.')
    } else {
      const fetchImpl = ctx.fetchFn ?? fetch
      const headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiToken}`,
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
      }
      const v1Url = `${endpointUrl}/v1`
      const credRes = await fetchImpl(`${controlUrl}/v1/control/credentials/modal_ml_api_key`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          value: `${config.modal.tokenId}:${config.modal.tokenSecret}`,
          base_url: v1Url,
        }),
      })
      const listRes = await fetchImpl(`${controlUrl}/v1/control/ai/gateways`, {
        method: 'GET',
        headers,
      })
      if (credRes.ok && listRes.ok) {
        const listJson = (await listRes.json()) as { gateways?: Array<Record<string, unknown>> }
        const existingGws = Array.isArray(listJson.gateways) ? listJson.gateways : []
        const prevModal = existingGws.find((g) => g.id === 'modal-ml')
        const prevModels = Array.isArray(prevModal?.models)
          ? prevModal!.models
          : [{ id: 'qwen2.5-3b-instruct', input_per_1m_usd: 0.05, output_per_1m_usd: 0.15 }]
        const nextModal = {
          id: 'modal-ml',
          name: 'Modal Serverless ML (LoRA GPU)',
          provider: 'openai-compatible',
          base_url: v1Url,
          api_key_secret_name: 'MODAL_ML_API_KEY',
          enabled: true,
          models: prevModels,
        }
        const nextGws = [...existingGws.filter((g) => g.id !== 'modal-ml'), nextModal]
        const putRes = await fetchImpl(`${controlUrl}/v1/control/ai/gateways`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ gateways: nextGws }),
        })
        consoleSynced = putRes.ok
      }
      if (!consoleSynced) {
        notices.push('Modal deployed successfully, but --sync-console failed to update Console Vault or AI gateways.')
      }
    }
  }

  return okEnvelope(
    commandId,
    {
      provider: 'modal',
      workerPath,
      gpuSpec,
      deployed: true,
      endpointUrl,
      consoleSynced,
    },
    'passed',
    notices,
  )
}
