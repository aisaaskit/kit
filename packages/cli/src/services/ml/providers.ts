import { AisaasError, type TargetEnv } from '@aisaaskit/core'
import type { CapturedDpoPair, MlRouteRequest, TierModelInvoker, TierModelOutput } from './route.js'
import type { CuratedDataset, DpoPreferencePair, ExportedDatasetRecord } from './dataset.js'
import { generateRuleBundles, type DomainRuleSpec } from './sync-spec.js'
import type { QuantFormat } from './train.js'

interface NodeFsMod {
  existsSync(path: string): boolean
  readFileSync(path: string, encoding: 'utf8'): string
}

interface NodePathMod {
  basename(p: string): string
  join(...paths: string[]): string
  resolve(...paths: string[]): string
}

interface NodeOsMod {
  homedir(): string
}

async function loadProviderNodeMods(): Promise<{
  fs: NodeFsMod
  path: NodePathMod
  os: NodeOsMod
}> {
  const fsMod = 'node:fs'
  const pathMod = 'node:path'
  const osMod = 'node:os'
  const [fs, path, os] = await Promise.all([
    import(fsMod) as Promise<NodeFsMod>,
    import(pathMod) as Promise<NodePathMod>,
    import(osMod) as Promise<NodeOsMod>,
  ])
  return { fs, path, os }
}

function getProcessEnv(): Record<string, string | undefined> {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  return proc?.env ?? {}
}

function cleanStr(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function sanitizePublicUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ''
    parsed.password = ''
    return stripTrailingSlash(parsed.toString())
  } catch {
    return stripTrailingSlash(rawUrl)
  }
}

function readJsonFileIfPresent(fs: NodeFsMod, filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore malformed optional config files and rely on env / missing diagnostics
  }
  return {}
}

function readEnvFileIfPresent(fs: NodeFsMod, filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {}
  try {
    const content = fs.readFileSync(filePath, 'utf8')
    const out: Record<string, string> = {}
    for (const rawLine of content.split(/\r?\n/)) {
      const trimmedLine = rawLine.trim()
      if (!trimmedLine || trimmedLine.startsWith('#')) continue
      const line = trimmedLine.startsWith('export ')
        ? trimmedLine.slice('export '.length).trim()
        : trimmedLine
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const k = line.slice(0, eq).trim()
      let v = line.slice(eq + 1).trim()
      if (
        (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
        (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
      ) {
        v = v.slice(1, -1)
      }
      out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function asObj(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {}
}

export const DEFAULT_TOGETHER_BASE_URL = 'https://api.together.xyz/v1'
export const DEFAULT_CF_API_BASE_URL = 'https://api.cloudflare.com/client/v4'

export interface ResolvedTogetherConfig {
  readonly configured: boolean
  readonly apiKey?: string
  readonly baseUrl: string
  toJSON(): { configured: boolean; baseUrl: string }
}

export interface ResolvedModalConfig {
  readonly configured: boolean
  readonly tokenId?: string
  readonly tokenSecret?: string
  readonly trainUrl?: string
  readonly quantizeUrl?: string
  readonly deployUrl?: string
  readonly inferenceUrl?: string
  toJSON(): {
    configured: boolean
    endpoints: {
      train: boolean
      quantize: boolean
      deploy: boolean
      inference: boolean
    }
  }
}

export interface ResolvedCfWorkersAiConfig {
  readonly configured: boolean
  readonly accountId?: string
  readonly apiToken?: string
  readonly baseUrl: string
  toJSON(): { configured: boolean; baseUrl: string }
}

export interface ResolvedDashboardLocksConfig {
  readonly configured: boolean
  readonly controlUrl?: string
  readonly apiToken?: string
  toJSON(): { configured: boolean; controlUrl: string | null }
}

export interface ResolvedMlProvidersConfig {
  readonly homeDir: string
  readonly configDir: string
  readonly together: ResolvedTogetherConfig
  readonly modal: ResolvedModalConfig
  readonly cfWorkersAi: ResolvedCfWorkersAiConfig
  readonly dashboardLocks: ResolvedDashboardLocksConfig
}

export interface ResolveMlProvidersConfigOptions {
  env?: Record<string, string | undefined>
  homeDir?: string
  targetEnv?: TargetEnv
  controlUrlOverride?: string
  apiTokenOverride?: string
}

/**
 * Unified ML GPU & Dashboard Lock credential/config resolver.
 * Precedence: explicit overrides -> environment variables -> `~/.config/aisaas/ml-providers.json` -> `~/.config/aisaas/auth.json` (and CLI env profile fallback).
 * `toJSON()` on every section strips raw secret keys/tokens so serialized configs never leak secrets.
 */
export async function resolveMlProvidersConfig(
  options: ResolveMlProvidersConfigOptions = {},
): Promise<ResolvedMlProvidersConfig> {
  const { fs, path, os } = await loadProviderNodeMods()
  const env = options.env ?? getProcessEnv()

  const homeDir =
    cleanStr(options.homeDir) ??
    cleanStr(env.AISAAS_HOME_DIR) ??
    cleanStr(env.HOME) ??
    os.homedir()
  const configDir = path.join(homeDir, '.config', 'aisaas')

  const mlJson = readJsonFileIfPresent(fs, path.join(configDir, 'ml-providers.json'))
  const authJson = readJsonFileIfPresent(fs, path.join(configDir, 'auth.json'))

  const extractEnvFileDashboardPair = (vars: Record<string, string>): {
    url?: string
    token?: string
  } => ({
    url:
      cleanStr(vars.AISAAS_CONSOLE_URL) ??
      cleanStr(vars.AISAAS_CONTROL_URL) ??
      cleanStr(vars.AISAAS_DASHBOARD_URL),
    token:
      cleanStr(vars.AISAAS_CONSOLE_TOKEN) ??
      cleanStr(vars.AISAAS_API_TOKEN) ??
      cleanStr(vars.AISAAS_CONTROL_TOKEN) ??
      cleanStr(vars.AISAAS_TOKEN) ??
      cleanStr(vars.DASHBOARD_API_TOKEN),
  })

  const rawEnvTarget = cleanStr(env.AISAAS_ENV)?.toLowerCase()
  const inferredTargetEnv: TargetEnv | undefined =
    options.targetEnv ??
    (rawEnvTarget === 'local' || rawEnvTarget === 'sandbox' || rawEnvTarget === 'production'
      ? (rawEnvTarget as TargetEnv)
      : undefined)

  let envProfilePair: { url?: string; token?: string } = {}
  let hasTargetEnvFile = false
  if (inferredTargetEnv === 'sandbox') {
    const sandboxPath = path.join(configDir, 'sandbox.env')
    hasTargetEnvFile = fs.existsSync(sandboxPath)
    envProfilePair = extractEnvFileDashboardPair(readEnvFileIfPresent(fs, sandboxPath))
  } else if (inferredTargetEnv === 'production') {
    const prodPath = path.join(configDir, 'prod.env')
    hasTargetEnvFile = fs.existsSync(prodPath)
    envProfilePair = extractEnvFileDashboardPair(readEnvFileIfPresent(fs, prodPath))
  } else if (inferredTargetEnv === 'local') {
    envProfilePair = {}
  } else {
    // When targetEnv is unspecified, never mix URL from prod.env with token from sandbox.env
    const prodPair = extractEnvFileDashboardPair(
      readEnvFileIfPresent(fs, path.join(configDir, 'prod.env')),
    )
    const sandboxPair = extractEnvFileDashboardPair(
      readEnvFileIfPresent(fs, path.join(configDir, 'sandbox.env')),
    )
    if (prodPair.url && prodPair.token) {
      envProfilePair = prodPair
    } else if (sandboxPair.url && sandboxPair.token) {
      envProfilePair = sandboxPair
    } else if (prodPair.url || prodPair.token) {
      envProfilePair = prodPair
      hasTargetEnvFile = true
    } else if (sandboxPair.url || sandboxPair.token) {
      envProfilePair = sandboxPair
      hasTargetEnvFile = true
    }
  }

  const togetherJson = asObj(mlJson.together)
  const modalJson = asObj(mlJson.modal)
  const cfJson = {
    ...asObj(mlJson.cloudflare),
    ...asObj(mlJson.cfWorkersAi),
    ...asObj(mlJson['cf-workers-ai']),
  }
  const dashJson = {
    ...asObj(mlJson.dashboard),
    ...asObj(mlJson.dashboardLocks),
    ...asObj(mlJson['dashboard-locks']),
  }

  // 1. Together AI
  const togetherApiKey =
    cleanStr(env.TOGETHER_API_KEY) ??
    cleanStr(togetherJson.apiKey) ??
    cleanStr(togetherJson.api_key) ??
    cleanStr(mlJson.TOGETHER_API_KEY)
  const togetherBaseUrl = stripTrailingSlash(
    cleanStr(env.TOGETHER_BASE_URL) ??
      cleanStr(togetherJson.baseUrl) ??
      cleanStr(togetherJson.base_url) ??
      cleanStr(mlJson.TOGETHER_BASE_URL) ??
      DEFAULT_TOGETHER_BASE_URL,
  )

  // 2. Modal
  const modalTokenId =
    cleanStr(env.MODAL_TOKEN_ID) ??
    cleanStr(modalJson.tokenId) ??
    cleanStr(modalJson.token_id) ??
    cleanStr(mlJson.MODAL_TOKEN_ID)
  const modalTokenSecret =
    cleanStr(env.MODAL_TOKEN_SECRET) ??
    cleanStr(modalJson.tokenSecret) ??
    cleanStr(modalJson.token_secret) ??
    cleanStr(mlJson.MODAL_TOKEN_SECRET)
  const modalTrainUrl =
    cleanStr(env.MODAL_TRAIN_URL) ??
    cleanStr(modalJson.trainUrl) ??
    cleanStr(modalJson.train_url) ??
    cleanStr(mlJson.MODAL_TRAIN_URL)
  const modalQuantizeUrl =
    cleanStr(env.MODAL_QUANTIZE_URL) ??
    cleanStr(modalJson.quantizeUrl) ??
    cleanStr(modalJson.quantize_url) ??
    cleanStr(mlJson.MODAL_QUANTIZE_URL)
  const modalDeployUrl =
    cleanStr(env.MODAL_DEPLOY_URL) ??
    cleanStr(modalJson.deployUrl) ??
    cleanStr(modalJson.deploy_url) ??
    cleanStr(mlJson.MODAL_DEPLOY_URL)
  const modalInferenceUrl =
    cleanStr(env.MODAL_INFERENCE_URL) ??
    cleanStr(env.AISAAS_ML_GATEWAY_URL)?.replace(/\/v1\/?$/i, '') ??
    cleanStr(modalJson.inferenceUrl) ??
    cleanStr(modalJson.inference_url) ??
    cleanStr(mlJson.MODAL_INFERENCE_URL) ??
    cleanStr(mlJson.AISAAS_ML_GATEWAY_URL)?.replace(/\/v1\/?$/i, '')

  // 3. Cloudflare Workers AI
  const cfAccountId =
    cleanStr(env.CLOUDFLARE_ACCOUNT_ID) ??
    cleanStr(env.CF_ACCOUNT_ID) ??
    cleanStr(cfJson.accountId) ??
    cleanStr(cfJson.account_id) ??
    cleanStr(mlJson.CLOUDFLARE_ACCOUNT_ID) ??
    cleanStr(mlJson.CF_ACCOUNT_ID)
  const cfApiToken =
    cleanStr(env.CLOUDFLARE_AI_API_TOKEN) ??
    cleanStr(env.CLOUDFLARE_API_TOKEN) ??
    cleanStr(cfJson.apiToken) ??
    cleanStr(cfJson.api_token) ??
    cleanStr(mlJson.CLOUDFLARE_AI_API_TOKEN) ??
    cleanStr(mlJson.CLOUDFLARE_API_TOKEN)
  const cfBaseUrl = stripTrailingSlash(
    cleanStr(env.CLOUDFLARE_BASE_URL) ??
      cleanStr(cfJson.baseUrl) ??
      cleanStr(cfJson.base_url) ??
      DEFAULT_CF_API_BASE_URL,
  )

  // 4. Dashboard Cloud Locks (strictly isolated per targetEnv; never mix prod.env URL with sandbox.env token)
  const explicitOrEnvUrl =
    cleanStr(options.controlUrlOverride) ??
    cleanStr(env.AISAAS_CONSOLE_URL) ??
    cleanStr(env.AISAAS_CONTROL_URL) ??
    cleanStr(env.AISAAS_DASHBOARD_URL) ??
    cleanStr(dashJson.controlUrl) ??
    cleanStr(dashJson.control_url) ??
    cleanStr(dashJson.consoleUrl) ??
    cleanStr(dashJson.console_url) ??
    cleanStr(mlJson.AISAAS_CONSOLE_URL) ??
    cleanStr(mlJson.AISAAS_CONTROL_URL)

  const explicitOrEnvToken =
    cleanStr(options.apiTokenOverride) ??
    cleanStr(env.AISAAS_CONSOLE_TOKEN) ??
    cleanStr(env.AISAAS_API_TOKEN) ??
    cleanStr(env.AISAAS_CONTROL_TOKEN) ??
    cleanStr(env.AISAAS_TOKEN) ??
    cleanStr(env.DASHBOARD_API_TOKEN) ??
    cleanStr(dashJson.apiToken) ??
    cleanStr(dashJson.api_token) ??
    cleanStr(dashJson.accessToken) ??
    cleanStr(dashJson.access_token) ??
    cleanStr(mlJson.AISAAS_CONSOLE_TOKEN) ??
    cleanStr(mlJson.AISAAS_API_TOKEN)

  const authJsonUrl =
    cleanStr(authJson.console_url) ??
    cleanStr(authJson.consoleUrl) ??
    cleanStr(authJson.control_url) ??
    cleanStr(authJson.controlUrl) ??
    cleanStr(authJson.dashboard_url) ??
    cleanStr(authJson.dashboardUrl) ??
    cleanStr(authJson.url)

  const authJsonToken =
    cleanStr(authJson.access_token) ??
    cleanStr(authJson.accessToken) ??
    cleanStr(authJson.api_token) ??
    cleanStr(authJson.apiToken) ??
    cleanStr(authJson.token)

  // If a target-specific .env file is present (e.g. sandbox.env), do not stitch partial .env fields with auth.json
  const allowAuthJsonFallback = !hasTargetEnvFile && inferredTargetEnv !== 'local'
  const controlUrlRaw =
    explicitOrEnvUrl ?? envProfilePair.url ?? (allowAuthJsonFallback ? authJsonUrl : undefined)
  const controlUrl = controlUrlRaw ? stripTrailingSlash(controlUrlRaw) : undefined

  const dashboardApiToken =
    explicitOrEnvToken ?? envProfilePair.token ?? (allowAuthJsonFallback ? authJsonToken : undefined)

  const together: ResolvedTogetherConfig = {
    configured: Boolean(togetherApiKey),
    apiKey: togetherApiKey,
    baseUrl: togetherBaseUrl,
    toJSON() {
      return {
        configured: Boolean(togetherApiKey),
        baseUrl: sanitizePublicUrl(togetherBaseUrl) ?? DEFAULT_TOGETHER_BASE_URL,
      }
    },
  }

  const modal: ResolvedModalConfig = {
    configured: Boolean(modalTokenId && modalTokenSecret),
    tokenId: modalTokenId,
    tokenSecret: modalTokenSecret,
    trainUrl: modalTrainUrl ? stripTrailingSlash(modalTrainUrl) : undefined,
    quantizeUrl: modalQuantizeUrl ? stripTrailingSlash(modalQuantizeUrl) : undefined,
    deployUrl: modalDeployUrl ? stripTrailingSlash(modalDeployUrl) : undefined,
    inferenceUrl: modalInferenceUrl ? stripTrailingSlash(modalInferenceUrl) : undefined,
    toJSON() {
      return {
        configured: Boolean(modalTokenId && modalTokenSecret),
        endpoints: {
          train: Boolean(modalTrainUrl),
          quantize: Boolean(modalQuantizeUrl),
          deploy: Boolean(modalDeployUrl),
          inference: Boolean(modalInferenceUrl),
        },
      }
    },
  }

  const cfWorkersAi: ResolvedCfWorkersAiConfig = {
    configured: Boolean(cfAccountId && cfApiToken),
    accountId: cfAccountId,
    apiToken: cfApiToken,
    baseUrl: cfBaseUrl,
    toJSON() {
      return {
        configured: Boolean(cfAccountId && cfApiToken),
        baseUrl: sanitizePublicUrl(cfBaseUrl) ?? DEFAULT_CF_API_BASE_URL,
      }
    },
  }

  const dashboardLocks: ResolvedDashboardLocksConfig = {
    configured: Boolean(controlUrl && dashboardApiToken),
    controlUrl,
    apiToken: dashboardApiToken,
    toJSON() {
      return {
        configured: Boolean(controlUrl && dashboardApiToken),
        controlUrl: sanitizePublicUrl(controlUrl),
      }
    },
  }

  return {
    homeDir,
    configDir,
    together,
    modal,
    cfWorkersAi,
    dashboardLocks,
  }
}

export class ModalStubGatewayError extends Error {
  readonly stub_gateway = true
  readonly live_weights_mounted = false
  constructor(message: string) {
    super(message)
    this.name = 'ModalStubGatewayError'
  }
}

export interface ProviderProbeResult {
  attempted: boolean
  reachable: boolean
  status: number | null
  latencyMs: number | null
  reason?: string
  stub_gateway?: boolean
  live_weights_mounted?: boolean
  gpu_tier?: string
  inference_ready?: boolean
}

export interface SingleProviderStatus {
  configured: boolean
  capabilities: string[]
  missing: string[]
  endpoints?: Record<string, boolean>
  probe?: ProviderProbeResult
}

export interface MlProvidersStatusReport {
  providers: {
    together: SingleProviderStatus
    modal: SingleProviderStatus
    'cf-workers-ai': SingleProviderStatus
    'dashboard-locks': SingleProviderStatus
  }
  recommended: {
    text_train_and_l1: 'together'
    grpo_and_vlm_l1_5: 'modal'
    edge_l1: 'cf-workers-ai'
  }
  probed: boolean
  degraded?: boolean
  unreachableProviders?: string[]
  stubProviders?: string[]
}

export function buildMlProvidersStatusReport(
  config: ResolvedMlProvidersConfig,
): MlProvidersStatusReport {
  const togetherMissing: string[] = []
  if (!config.together.apiKey) togetherMissing.push('TOGETHER_API_KEY')

  const modalMissing: string[] = []
  if (!config.modal.tokenId) modalMissing.push('MODAL_TOKEN_ID')
  if (!config.modal.tokenSecret) modalMissing.push('MODAL_TOKEN_SECRET')

  const cfMissing: string[] = []
  if (!config.cfWorkersAi.accountId) cfMissing.push('CLOUDFLARE_ACCOUNT_ID')
  if (!config.cfWorkersAi.apiToken) cfMissing.push('CLOUDFLARE_AI_API_TOKEN')

  const dashMissing: string[] = []
  if (!config.dashboardLocks.controlUrl) dashMissing.push('AISAAS_CONTROL_URL')
  if (!config.dashboardLocks.apiToken) dashMissing.push('AISAAS_API_TOKEN')

  return {
    providers: {
      together: {
        configured: config.together.configured,
        capabilities: ['sft', 'dpo', 'l1_text_inference'],
        missing: togetherMissing,
      },
      modal: {
        configured: config.modal.configured,
        capabilities: ['sft', 'dpo', 'grpo', 'quantize', 'multi_lora_deploy', 'l1_text_inference', 'l1_5_vlm_inference'],
        missing: modalMissing,
        endpoints: {
          train: Boolean(config.modal.trainUrl),
          quantize: Boolean(config.modal.quantizeUrl),
          deploy: Boolean(config.modal.deployUrl),
          inference: Boolean(config.modal.inferenceUrl),
        },
      },
      'cf-workers-ai': {
        configured: config.cfWorkersAi.configured,
        capabilities: ['lora_deploy', 'edge_l1_inference', 'finetunes_list'],
        missing: cfMissing,
      },
      'dashboard-locks': {
        configured: config.dashboardLocks.configured,
        capabilities: ['canary_mutex_acquire', 'canary_mutex_release', 'canary_mutex_inspect'],
        missing: dashMissing,
      },
    },
    recommended: {
      text_train_and_l1: 'together',
      grpo_and_vlm_l1_5: 'modal',
      edge_l1: 'cf-workers-ai',
    },
    probed: false,
  }
}

async function runSingleHttpProbe(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  now: () => number,
): Promise<ProviderProbeResult> {
  const started = now()
  const baseHeaders: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...headers,
  }
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: baseHeaders,
    })
    if (res.ok) {
      const latencyMs = Math.max(1, Math.round(now() - started))
      let stubInfo: {
        stub_gateway?: boolean
        live_weights_mounted?: boolean
        gpu_tier?: string
        inference_ready?: boolean
        reason?: string
      } = {}
      try {
        const text = await res.text()
        if (text.trim().startsWith('{')) {
          const parsed = JSON.parse(text) as Record<string, unknown>
          const gpuTier = cleanStr(parsed.gpu_tier)
          const endpointsObj = asObj(parsed.endpoints)
          const inferenceEndpoint =
            typeof endpointsObj.inference === 'boolean' ? endpointsObj.inference : undefined
          if (
            typeof parsed.stub_gateway === 'boolean' ||
            typeof parsed.live_weights_mounted === 'boolean'
          ) {
            const isStub =
              parsed.stub_gateway === true || parsed.live_weights_mounted === false
            const liveWeights =
              typeof parsed.live_weights_mounted === 'boolean'
                ? parsed.live_weights_mounted
                : !isStub
            stubInfo = {
              stub_gateway: isStub,
              live_weights_mounted: liveWeights,
              ...(gpuTier ? { gpu_tier: gpuTier } : {}),
              inference_ready: inferenceEndpoint ?? !isStub,
              ...(isStub ? { reason: 'stub_gateway_no_live_weights' } : {}),
            }
          } else if (gpuTier || inferenceEndpoint !== undefined) {
            stubInfo = {
              ...(gpuTier ? { gpu_tier: gpuTier } : {}),
              ...(inferenceEndpoint !== undefined ? { inference_ready: inferenceEndpoint } : {}),
            }
          }
        }
      } catch {
        // Ignore non-JSON probe payloads
      }
      return {
        attempted: true,
        reachable: true,
        status: res.status,
        latencyMs,
        ...stubInfo,
      }
    }
    // Some endpoints (e.g. Modal webhooks/RPC gateways) reject GET with 405/415; try OPTIONS health probe
    if (res.status === 405 || res.status === 415) {
      try {
        const optRes = await fetchFn(url, {
          method: 'OPTIONS',
          headers: baseHeaders,
        })
        if (optRes.ok) {
          const latencyMs = Math.max(1, Math.round(now() - started))
          return {
            attempted: true,
            reachable: true,
            status: optRes.status,
            latencyMs,
          }
        }
      } catch {
        // Fall through and report original GET non-2xx status
      }
    }
    const latencyMs = Math.max(1, Math.round(now() - started))
    return {
      attempted: true,
      reachable: false,
      status: res.status,
      latencyMs,
      reason: `HTTP ${res.status}`,
    }
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(now() - started))
    return {
      attempted: true,
      reachable: false,
      status: null,
      latencyMs,
      reason: (err as Error)?.message ?? 'network_error',
    }
  }
}

function buildModalAuthHeaders(tokenId: string, tokenSecret: string): Record<string, string> {
  return {
    'Modal-Key': tokenId,
    'Modal-Secret': tokenSecret,
    Authorization: `Bearer ${tokenId}:${tokenSecret}`,
  }
}

function resolveModalProbeUrl(modal: ResolvedModalConfig): string | null {
  if (modal.inferenceUrl) {
    const base = stripTrailingSlash(modal.inferenceUrl)
    return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
  }
  const anyWebEndpoint = modal.deployUrl ?? modal.trainUrl ?? modal.quantizeUrl
  if (anyWebEndpoint) {
    try {
      const parsed = new URL(anyWebEndpoint)
      return `${parsed.origin}/health`
    } catch {
      return `${stripTrailingSlash(anyWebEndpoint)}/health`
    }
  }
  // api.modal.com is gRPC-only and always rejects REST JSON GET/OPTIONS with HTTP 415.
  // Do not issue a blind HTTP probe when no Modal Web Endpoints have been deployed yet.
  return null
}

export async function probeMlProviders(
  config: ResolvedMlProvidersConfig,
  options: { fetchFn?: typeof fetch; now?: () => number } = {},
): Promise<MlProvidersStatusReport> {
  const fetchFn = options.fetchFn ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())
  const report = buildMlProvidersStatusReport(config)

  const unconfiguredProbe: ProviderProbeResult = {
    attempted: false,
    reachable: false,
    status: null,
    latencyMs: null,
    reason: 'not_configured',
  }

  const modalProbeUrl =
    config.modal.configured && config.modal.tokenId && config.modal.tokenSecret
      ? resolveModalProbeUrl(config.modal)
      : null

  const [togetherProbe, modalProbe, cfProbe, dashProbe] = await Promise.all([
    config.together.configured && config.together.apiKey
      ? runSingleHttpProbe(
          `${config.together.baseUrl}/models`,
          { Authorization: `Bearer ${config.together.apiKey}` },
          fetchFn,
          now,
        )
      : Promise.resolve(unconfiguredProbe),
    config.modal.configured && config.modal.tokenId && config.modal.tokenSecret
      ? modalProbeUrl
        ? runSingleHttpProbe(
            modalProbeUrl,
            buildModalAuthHeaders(config.modal.tokenId, config.modal.tokenSecret),
            fetchFn,
            now,
          )
        : Promise.resolve({
            attempted: false,
            reachable: false,
            status: null,
            latencyMs: null,
            reason: 'endpoints_not_deployed',
          } satisfies ProviderProbeResult)
      : Promise.resolve(unconfiguredProbe),
    config.cfWorkersAi.configured && config.cfWorkersAi.accountId && config.cfWorkersAi.apiToken
      ? runSingleHttpProbe(
          `${config.cfWorkersAi.baseUrl}/accounts/${config.cfWorkersAi.accountId}/ai/finetunes`,
          { Authorization: `Bearer ${config.cfWorkersAi.apiToken}` },
          fetchFn,
          now,
        )
      : Promise.resolve(unconfiguredProbe),
    config.dashboardLocks.configured &&
    config.dashboardLocks.controlUrl &&
    config.dashboardLocks.apiToken
      ? runSingleHttpProbe(
          `${config.dashboardLocks.controlUrl}/health`,
          { Authorization: `Bearer ${config.dashboardLocks.apiToken}` },
          fetchFn,
          now,
        )
      : Promise.resolve(unconfiguredProbe),
  ])

  report.providers.together.probe = togetherProbe
  report.providers.modal.probe = modalProbe
  report.providers['cf-workers-ai'].probe = cfProbe
  report.providers['dashboard-locks'].probe = dashProbe
  report.probed = true
  const unreachableProviders = (
    Object.entries(report.providers) as Array<[string, SingleProviderStatus]>
  )
    .filter(
      ([, status]) =>
        status.configured &&
        !status.probe?.reachable &&
        (status.probe?.attempted || status.probe?.reason === 'endpoints_not_deployed'),
    )
    .map(([name]) => name)
  const stubProviders = (
    Object.entries(report.providers) as Array<[string, SingleProviderStatus]>
  )
    .filter(([, status]) => status.configured && status.probe?.stub_gateway === true)
    .map(([name]) => name)
  report.unreachableProviders = unreachableProviders
  if (stubProviders.length > 0) {
    report.stubProviders = stubProviders
  }
  report.degraded = unreachableProviders.length > 0 || stubProviders.length > 0
  return report
}

// ---------------------------------------------------------------------------
// Shared Inference Parsing & Cost Helpers
// ---------------------------------------------------------------------------

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000
}

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/i
const FENCED_JSON_RE = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/

function parseModelCompletionPayload(
  rawText: string,
  options: { defaultConfidence: number; expectJson?: boolean },
): {
  outputText: string
  structuredOutput?: unknown
  confidence: number
  schemaOk: boolean
} {
  const stripped = rawText.replace(THINK_BLOCK_RE, '').trim()
  const fenced = FENCED_JSON_RE.exec(stripped)
  const candidateJson = fenced ? fenced[1].trim() : stripped

  const looksLikeJson = candidateJson.startsWith('{') || candidateJson.startsWith('[')
  if (looksLikeJson) {
    try {
      const parsed = JSON.parse(candidateJson) as unknown
      let confidence = options.defaultConfidence
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if (typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)) {
          confidence = Math.max(0, Math.min(1, rec.confidence))
        }
      }
      return {
        outputText: rawText,
        structuredOutput: parsed,
        confidence,
        schemaOk: true,
      }
    } catch {
      return {
        outputText: rawText,
        structuredOutput: undefined,
        confidence: 0,
        schemaOk: false,
      }
    }
  }

  if (options.expectJson) {
    return {
      outputText: rawText,
      structuredOutput: undefined,
      confidence: 0,
      schemaOk: false,
    }
  }

  return {
    outputText: rawText,
    structuredOutput: undefined,
    confidence: options.defaultConfidence,
    schemaOk: true,
  }
}

function buildSystemMessage(request: MlRouteRequest, feedback?: string[]): string {
  const base = `You are a domain compliance and structured audit model evaluating surface "${request.surface}" for feature "${request.feature}".`
  if (feedback && feedback.length > 0) {
    return `${base}\nIMPORTANT: Your previous response failed guardrails (${feedback.join(', ')}). Eliminate every violation in your revised response.`
  }
  return base
}

function buildUserPromptText(request: MlRouteRequest): string {
  const parts = [request.prompt, `Surface: ${request.surface}`, `Text:\n${request.text}`]
  if (request.tags) parts.push(`Tags: ${request.tags}`)
  if (request.urlSlug) parts.push(`URL Slug: ${request.urlSlug}`)
  return parts.join('\n\n')
}

async function parseJsonResponse(
  res: Response,
  providerLabel: string,
): Promise<Record<string, unknown>> {
  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  if (text.trim().length > 0) {
    try {
      const json = JSON.parse(text) as unknown
      parsed = json && typeof json === 'object' && !Array.isArray(json)
        ? (json as Record<string, unknown>)
        : { data: json }
    } catch {
      if (!res.ok) {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `${providerLabel} API failed with HTTP ${res.status}: ${text.slice(0, 200)}`,
        )
      }
      throw new AisaasError(
        'INTERNAL_ERROR',
        `${providerLabel} API returned non-JSON payload (HTTP ${res.status})`,
      )
    }
  }

  if (!res.ok) {
    const errObj = asObj(parsed.error)
    const msg =
      cleanStr(errObj.message) ??
      cleanStr(parsed.error) ??
      cleanStr(parsed.message) ??
      cleanStr(parsed.reason) ??
      `HTTP ${res.status}`
    throw new AisaasError(
      res.status === 401 || res.status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR',
      `${providerLabel} API error (${res.status}): ${msg}`,
    )
  }

  return parsed
}

// ---------------------------------------------------------------------------
// 1. Together AI Adapter (SFT / DPO Fine-Tuning + L1 Chat Completions)
// ---------------------------------------------------------------------------

export type TogetherSerializableInput =
  | CuratedDataset
  | { records: readonly ExportedDatasetRecord[]; dpoPairs?: readonly DpoPreferencePair[] }
  | { samples: readonly ExportedDatasetRecord[] }
  | { dpoPairs: readonly (DpoPreferencePair | CapturedDpoPair)[] }
  | { dpoPairItems: readonly (DpoPreferencePair | CapturedDpoPair)[] }
  | readonly ExportedDatasetRecord[]
  | readonly (DpoPreferencePair | CapturedDpoPair)[]
  | readonly Record<string, unknown>[]

/**
 * Serializes `CuratedDataset` (`train` split), `ExportedDatasetRecord[]`, or `DpoPreferencePair[]`
 * into Together AI fine-tuning JSONL (conversational SFT `messages` or DPO `preferred_output` / `non_preferred_output`).
 */
export function toTogetherJsonl(
  input: TogetherSerializableInput,
  stage: 'sft' | 'dpo' | 'grpo',
): string {
  if (stage === 'grpo') {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'Together Fine-Tuning API supports SFT and DPO only (got stage "grpo"). Use --provider modal for custom Python rules.py GRPO reward training.',
    )
  }

  if (stage === 'dpo') {
    let rawPairs: unknown[]
    if (Array.isArray(input)) {
      rawPairs = [...input]
    } else if (input && typeof input === 'object') {
      const obj = input as Record<string, unknown>
      if (Array.isArray(obj.dpoPairs)) rawPairs = obj.dpoPairs
      else if (Array.isArray(obj.dpoPairItems)) rawPairs = obj.dpoPairItems
      else rawPairs = []
    } else {
      rawPairs = []
    }

    const lines: string[] = []
    for (const item of rawPairs) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (rec.input && rec.preferred_output && rec.non_preferred_output) {
        lines.push(JSON.stringify(rec))
        continue
      }
      const prompt = cleanStr(rec.prompt)
      const chosen = cleanStr(rec.chosen) ?? cleanStr(rec.chosenOutput)
      const rejected = cleanStr(rec.rejected) ?? cleanStr(rec.rejectedOutput)
      if (!prompt || !chosen || !rejected) continue
      lines.push(
        JSON.stringify({
          input: {
            messages: [{ role: 'user', content: prompt }],
          },
          preferred_output: [{ role: 'assistant', content: chosen }],
          non_preferred_output: [{ role: 'assistant', content: rejected }],
        }),
      )
    }

    if (lines.length === 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'No valid DPO preference pairs (requiring prompt, chosen, and rejected strings) found for Together DPO JSONL serialization.',
      )
    }
    return lines.join('\n')
  }

  // stage === 'sft'
  let rawRecords: unknown[]
  if (Array.isArray(input)) {
    rawRecords = [...input]
  } else if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>
    const nestedCurated = asObj(obj.curated)
    if (Array.isArray(obj.train)) rawRecords = obj.train
    else if (Array.isArray(nestedCurated.train)) rawRecords = nestedCurated.train as unknown[]
    else if (Array.isArray(obj.records)) rawRecords = obj.records
    else if (Array.isArray(obj.samples)) rawRecords = obj.samples
    else rawRecords = []
  } else {
    rawRecords = []
  }

  const lines: string[] = []
  for (const item of rawRecords) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (Array.isArray(rec.messages)) {
      lines.push(JSON.stringify({ messages: rec.messages }))
      continue
    }
    const prompt = cleanStr(rec.prompt) ?? 'Audit domain sample'
    const inputText = cleanStr(rec.inputText) ?? cleanStr(rec.text) ?? ''
    const outputText = cleanStr(rec.outputText) ?? cleanStr(rec.output)
    const surface = cleanStr(rec.surface) ?? 'body_copy'
    if (!outputText) continue
    const userContent = inputText
      ? `${prompt}\n\nSurface: ${surface}\nInput:\n${inputText}`
      : prompt
    lines.push(
      JSON.stringify({
        messages: [
          {
            role: 'system',
            content: 'You are a domain compliance and structured audit assistant.',
          },
          { role: 'user', content: userContent },
          { role: 'assistant', content: outputText },
        ],
      }),
    )
  }

  if (lines.length === 0) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'No valid SFT records found for Together SFT JSONL serialization.',
    )
  }
  return lines.join('\n')
}

export interface TogetherAdapterOptions {
  apiKey: string
  baseUrl?: string
  fetchFn?: typeof fetch
  now?: () => number
}

export interface TogetherUploadFileInput {
  filePath?: string
  jsonlContent?: string
  filename?: string
}

export interface TogetherUploadFileResult {
  fileId: string
  filename: string
  bytes: number
  raw: Record<string, unknown>
}

export interface TogetherSubmitFineTuneInput {
  stage: 'sft' | 'dpo' | 'grpo'
  baseModel: string
  trainingFileId: string
  validationFileId?: string
  lora?: boolean
  nEpochs?: number
  learningRate?: number
  suffix?: string
}

export interface TogetherFineTuneJobResult {
  remoteJobId: string
  provider: 'together'
  status: string
  fineTunedModel?: string
  raw: Record<string, unknown>
}

export interface TierInvokerPricingOptions {
  inputCostPer1kTokensUsd?: number
  outputCostPer1kTokensUsd?: number
  defaultConfidence?: number
  expectJson?: boolean
  temperature?: number
  maxTokens?: number
  lora?: string
  candidateId?: string
  now?: () => number
}

export class TogetherAdapter {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number

  constructor(options: TogetherAdapterOptions) {
    const key = cleanStr(options.apiKey)
    if (!key) {
      throw new AisaasError('FORBIDDEN', 'TogetherAdapter requires a non-empty apiKey (TOGETHER_API_KEY).')
    }
    this.apiKey = key
    this.baseUrl = stripTrailingSlash(cleanStr(options.baseUrl) ?? DEFAULT_TOGETHER_BASE_URL)
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    this.now = options.now ?? (() => Date.now())
  }

  async uploadTrainingFile(input: TogetherUploadFileInput): Promise<TogetherUploadFileResult> {
    let content = input.jsonlContent
    let filename = cleanStr(input.filename) ?? 'training.jsonl'

    if (content === undefined) {
      if (!input.filePath) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          'uploadTrainingFile requires either filePath or jsonlContent.',
        )
      }
      const { fs, path } = await loadProviderNodeMods()
      if (!fs.existsSync(input.filePath)) {
        throw new AisaasError('NOT_FOUND', `Training file not found: ${input.filePath}`)
      }
      content = fs.readFileSync(input.filePath, 'utf8')
      if (!input.filename) {
        filename = path.basename(input.filePath)
      }
    }

    const byteLength = new TextEncoder().encode(content).byteLength
    const form = new FormData()
    form.append('purpose', 'fine-tune')
    form.append('file_name', filename)
    form.append('file', new Blob([content], { type: 'application/jsonl' }), filename)

    const res = await this.fetchFn(`${this.baseUrl}/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
      },
      body: form,
    })

    const raw = await parseJsonResponse(res, 'Together')
    const fileId = cleanStr(raw.id) ?? cleanStr(raw.file_id)
    if (!fileId) {
      throw new AisaasError('INTERNAL_ERROR', 'Together /files upload did not return a file id.')
    }

    return {
      fileId,
      filename: cleanStr(raw.filename) ?? filename,
      bytes: typeof raw.bytes === 'number' ? raw.bytes : byteLength,
      raw,
    }
  }

  async submitFineTuneJob(input: TogetherSubmitFineTuneInput): Promise<TogetherFineTuneJobResult> {
    if (input.stage === 'grpo') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'Together Fine-Tuning API supports SFT and DPO only (requested stage: "grpo"). Use --provider modal to run custom Python rules.py GRPO reward training.',
      )
    }

    const payload: Record<string, unknown> = {
      model: input.baseModel,
      training_file: input.trainingFileId,
      lora: input.lora ?? true,
      training_method:
        input.stage === 'dpo'
          ? { method: 'dpo', dpo_beta: 0.1 }
          : { method: 'sft' },
    }
    if (input.validationFileId) payload.validation_file = input.validationFileId
    if (input.nEpochs !== undefined) payload.n_epochs = input.nEpochs
    if (input.learningRate !== undefined) payload.learning_rate = input.learningRate
    if (input.suffix) payload.suffix = input.suffix

    const res = await this.fetchFn(`${this.baseUrl}/fine-tuning`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    })

    const raw = await parseJsonResponse(res, 'Together')
    const remoteJobId = cleanStr(raw.id) ?? cleanStr(raw.job_id)
    if (!remoteJobId) {
      throw new AisaasError('INTERNAL_ERROR', 'Together /fine-tuning response missing job id.')
    }

    return {
      remoteJobId,
      provider: 'together',
      status: cleanStr(raw.status) ?? 'queued',
      ...(cleanStr(raw.output_name) ? { fineTunedModel: cleanStr(raw.output_name) } : {}),
      raw,
    }
  }

  async getFineTuneStatus(jobId: string): Promise<TogetherFineTuneJobResult> {
    const res = await this.fetchFn(
      `${this.baseUrl}/fine-tuning/${encodeURIComponent(jobId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
        },
      },
    )
    const raw = await parseJsonResponse(res, 'Together')
    const fineTunedModel =
      cleanStr(raw.output_name) ?? cleanStr(raw.fine_tuned_model) ?? cleanStr(raw.model_output_name)

    return {
      remoteJobId: cleanStr(raw.id) ?? jobId,
      provider: 'together',
      status: cleanStr(raw.status) ?? 'unknown',
      ...(fineTunedModel ? { fineTunedModel } : {}),
      raw,
    }
  }

  async cancelFineTuneJob(jobId: string): Promise<TogetherFineTuneJobResult> {
    const res = await this.fetchFn(
      `${this.baseUrl}/fine-tuning/${encodeURIComponent(jobId)}/cancel`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
      },
    )
    const raw = await parseJsonResponse(res, 'Together')
    const fineTunedModel =
      cleanStr(raw.output_name) ?? cleanStr(raw.fine_tuned_model) ?? cleanStr(raw.model_output_name)

    return {
      remoteJobId: cleanStr(raw.id) ?? jobId,
      provider: 'together',
      status: cleanStr(raw.status) ?? 'cancelled',
      ...(fineTunedModel ? { fineTunedModel } : {}),
      raw,
    }
  }

  async listFineTunes(): Promise<
    Array<{
      id: string
      model: string | null
      status: string
      createdAt: string | null
    }>
  > {
    const res = await this.fetchFn(`${this.baseUrl}/fine-tuning`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
      },
    })
    const raw = await parseJsonResponse(res, 'Together')
    const list = Array.isArray(raw.data) ? raw.data : Array.isArray(raw.jobs) ? raw.jobs : []
    return list
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((item) => ({
        id: cleanStr(item.id) ?? 'unknown',
        model: cleanStr(item.output_name) ?? cleanStr(item.fine_tuned_model) ?? null,
        status: cleanStr(item.status) ?? 'unknown',
        createdAt: cleanStr(item.created_at) ?? null,
      }))
  }

  async chatCompletion(input: {
    model: string
    messages: Array<{ role: string; content: string }>
    maxTokens?: number
    temperature?: number
  }): Promise<{
    model: string
    content: string
    latencyMs: number
    usage: { promptTokens: number; completionTokens: number; totalTokens: number }
    raw: Record<string, unknown>
  }> {
    const started = this.now()
    const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        max_tokens: input.maxTokens ?? 256,
        temperature: input.temperature ?? 0,
      }),
    })
    const latencyMs = Math.max(1, Math.round(this.now() - started))
    const raw = await parseJsonResponse(res, 'Together')
    const choices = Array.isArray(raw.choices) ? raw.choices : []
    const first = asObj(choices[0])
    const msg = asObj(first.message)
    const usageObj = asObj(raw.usage)
    const promptTokens = Number(usageObj.prompt_tokens ?? 0)
    const completionTokens = Number(usageObj.completion_tokens ?? 0)
    return {
      model: cleanStr(raw.model) ?? input.model,
      content: typeof msg.content === 'string' ? msg.content : '',
      latencyMs,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: Number(usageObj.total_tokens ?? promptTokens + completionTokens),
      },
      raw,
    }
  }

  async deployCanary(input: {
    projectId: string
    env: TargetEnv
    candidateId?: string
    canaryPct: number
    action: 'canary' | 'promote' | 'rollback'
  }): Promise<{
    provider: 'together'
    deploymentId: string
    status: string
    action: 'canary' | 'promote' | 'rollback'
    canaryPct: number
    raw: Record<string, unknown>
  }> {
    const effectivePct =
      input.action === 'promote' ? 100 : input.action === 'rollback' ? 0 : input.canaryPct
    const res = await this.fetchFn(`${this.baseUrl}/endpoints`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model: input.candidateId ?? null,
        display_name: `${input.projectId}-${input.env}`,
        autoscaling: {
          min_replicas: input.action === 'rollback' ? 0 : 1,
          max_replicas: 1,
        },
      }),
    })
    const raw = await parseJsonResponse(res, 'Together')
    return {
      provider: 'together',
      deploymentId: cleanStr(raw.id) ?? cleanStr(raw.endpoint_id) ?? `together-${input.action}`,
      status: cleanStr(raw.status) ?? 'active',
      action: input.action,
      canaryPct: effectivePct,
      raw,
    }
  }

  createTierInvoker(options: TierInvokerPricingOptions = {}): TierModelInvoker {
    const inRate = options.inputCostPer1kTokensUsd ?? 0.0002
    const outRate = options.outputCostPer1kTokensUsd ?? 0.0002
    const defaultConfidence = options.defaultConfidence ?? 0.92
    const now = options.now ?? this.now

    return async ({ request, target, feedback }): Promise<TierModelOutput> => {
      const messages = [
        { role: 'system', content: buildSystemMessage(request, feedback) },
        { role: 'user', content: buildUserPromptText(request) },
      ]

      const started = now()
      const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: target.model,
          messages,
          temperature: options.temperature ?? 0,
          ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        }),
      })
      const latencyMs = Math.max(1, Math.round(now() - started))
      const raw = await parseJsonResponse(res, 'Together')

      const choices = Array.isArray(raw.choices) ? raw.choices : []
      const firstChoice = asObj(choices[0])
      const message = asObj(firstChoice.message)
      const content = typeof message.content === 'string' ? message.content : ''

      const usage = asObj(raw.usage)
      const tokensIn = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
      const tokensOut = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
      const costUsd = round6((tokensIn / 1000) * inRate + (tokensOut / 1000) * outRate)

      const parsed = parseModelCompletionPayload(content, {
        defaultConfidence,
        expectJson: options.expectJson,
      })

      return {
        outputText: parsed.outputText,
        structuredOutput: parsed.structuredOutput,
        confidence: parsed.confidence,
        tokensIn,
        tokensOut,
        costUsd,
        latencyMs,
        schemaOk: parsed.schemaOk,
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Modal Serverless GPU Adapter (SFT/DPO/GRPO + Quantize + Multi-LoRA + VLM)
// ---------------------------------------------------------------------------

export interface ModalAdapterOptions {
  tokenId: string
  tokenSecret: string
  trainUrl?: string
  quantizeUrl?: string
  deployUrl?: string
  inferenceUrl?: string
  fetchFn?: typeof fetch
  now?: () => number
}

export interface ModalSubmitTrainingInput {
  stage: 'sft' | 'dpo' | 'grpo'
  baseModel: string
  datasetDigest: string
  datasetRecords?: readonly ExportedDatasetRecord[]
  dpoPairs?: readonly DpoPreferencePair[]
  verifierPyCode?: string
  specDigest?: string
  spec?: DomainRuleSpec
  config: Record<string, unknown>
}

export interface ModalTrainingJobResult {
  remoteJobId: string
  provider: 'modal'
  status: string
  checkpointUri?: string
  bundledVerifier: boolean
  specDigest: string | null
  raw: Record<string, unknown>
}

export interface ModalSubmitQuantizeInput {
  candidateId: string
  format: QuantFormat
  targetRuntime?: 'modal-vllm' | 'sglang' | 'ollama'
  baseParamBillions?: number
}

export interface ModalQuantizeJobResult {
  remoteJobId: string
  provider: 'modal'
  artifactTag: string
  artifactUri: string
  estimatedVramGb: number
  compressionRatio: number
  raw: Record<string, unknown>
}

export interface ModalDeployCanaryInput {
  projectId: string
  env: TargetEnv
  candidateId?: string
  canaryPct: number
  action: 'canary' | 'promote' | 'rollback'
}

export interface ModalDeployCanaryResult {
  provider: 'modal'
  deploymentId: string
  status: string
  action: 'canary' | 'promote' | 'rollback'
  canaryPct: number
  raw: Record<string, unknown>
}

const MODAL_QUANT_BYTES: Record<QuantFormat, number> = {
  fp8: 1.0,
  int8: 1.0,
  awq: 0.55,
  'gguf-q4': 0.55,
}

export interface ModalJobStatusResult {
  remoteJobId: string
  provider: 'modal'
  kind?: string
  stage?: string
  status: string
  checkpointUri?: string
  artifactTag?: string
  artifactUri?: string
  stubRunner?: boolean
  metrics?: Record<string, unknown>
  error?: string
  createdAt?: string
  startedAt?: string
  completedAt?: string
  cancelledAt?: string
  raw: Record<string, unknown>
}

export class ModalAdapter {
  private readonly tokenId: string
  private readonly tokenSecret: string
  private readonly trainUrl?: string
  private readonly quantizeUrl?: string
  private readonly deployUrl?: string
  private readonly inferenceUrl?: string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number

  constructor(options: ModalAdapterOptions) {
    const id = cleanStr(options.tokenId)
    const secret = cleanStr(options.tokenSecret)
    if (!id || !secret) {
      throw new AisaasError(
        'FORBIDDEN',
        'ModalAdapter requires MODAL_TOKEN_ID and MODAL_TOKEN_SECRET.',
      )
    }
    this.tokenId = id
    this.tokenSecret = secret
    this.trainUrl = cleanStr(options.trainUrl) ? stripTrailingSlash(options.trainUrl!) : undefined
    this.quantizeUrl = cleanStr(options.quantizeUrl)
      ? stripTrailingSlash(options.quantizeUrl!)
      : undefined
    this.deployUrl = cleanStr(options.deployUrl) ? stripTrailingSlash(options.deployUrl!) : undefined
    this.inferenceUrl = cleanStr(options.inferenceUrl)
      ? stripTrailingSlash(options.inferenceUrl!)
      : undefined
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    this.now = options.now ?? (() => Date.now())
  }

  private headers(): Record<string, string> {
    return {
      ...buildModalAuthHeaders(this.tokenId, this.tokenSecret),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
  }

  private resolveGatewayBaseUrl(): string {
    const candidate = this.trainUrl ?? this.quantizeUrl ?? this.deployUrl ?? this.inferenceUrl
    if (!candidate) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'ModalAdapter requires at least one Modal endpoint URL (MODAL_TRAIN_URL, MODAL_QUANTIZE_URL, MODAL_DEPLOY_URL, or MODAL_INFERENCE_URL) to query jobs.',
      )
    }
    return stripTrailingSlash(
      candidate.replace(/\/(?:train|quantize|deploy|v1\/chat\/completions|v1\/models)$/i, ''),
    )
  }

  async getJobStatus(jobId: string): Promise<ModalJobStatusResult> {
    const cleanJobId = cleanStr(jobId)
    if (!cleanJobId) {
      throw new AisaasError('VALIDATION_ERROR', 'jobId is required for ModalAdapter.getJobStatus.')
    }
    const baseUrl = this.resolveGatewayBaseUrl()
    const res = await this.fetchFn(`${baseUrl}/jobs/${encodeURIComponent(cleanJobId)}`, {
      method: 'GET',
      headers: {
        ...buildModalAuthHeaders(this.tokenId, this.tokenSecret),
        Accept: 'application/json',
      },
    })
    const raw = await parseJsonResponse(res, 'Modal')
    const checkpointUri = cleanStr(raw.checkpoint_uri) ?? cleanStr(raw.checkpointUri)
    const artifactTag = cleanStr(raw.artifact_tag) ?? cleanStr(raw.artifactTag)
    const artifactUri = cleanStr(raw.artifact_uri) ?? cleanStr(raw.artifactUri)
    const metrics =
      raw.metrics && typeof raw.metrics === 'object' && !Array.isArray(raw.metrics)
        ? (raw.metrics as Record<string, unknown>)
        : undefined
    const errText = cleanStr(raw.error)
    return {
      remoteJobId: cleanStr(raw.job_id) ?? cleanStr(raw.id) ?? cleanJobId,
      provider: 'modal',
      ...(cleanStr(raw.kind) ? { kind: cleanStr(raw.kind) } : {}),
      ...(cleanStr(raw.stage) ? { stage: cleanStr(raw.stage) } : {}),
      status: cleanStr(raw.status) ?? 'unknown',
      ...(checkpointUri ? { checkpointUri } : {}),
      ...(artifactTag ? { artifactTag } : {}),
      ...(artifactUri ? { artifactUri } : {}),
      ...(typeof raw.stub_runner === 'boolean' ? { stubRunner: raw.stub_runner } : {}),
      ...(metrics ? { metrics } : {}),
      ...(errText ? { error: errText } : {}),
      ...(cleanStr(raw.created_at) ? { createdAt: cleanStr(raw.created_at) } : {}),
      ...(cleanStr(raw.started_at) ? { startedAt: cleanStr(raw.started_at) } : {}),
      ...(cleanStr(raw.completed_at) ? { completedAt: cleanStr(raw.completed_at) } : {}),
      ...(cleanStr(raw.cancelled_at) ? { cancelledAt: cleanStr(raw.cancelled_at) } : {}),
      raw,
    }
  }

  async listModels(): Promise<{
    stubGateway: boolean
    liveWeightsMounted: boolean
    models: Array<{ id: string; ownedBy: string; modality?: string; canaryPct?: number }>
    raw: Record<string, unknown>
  }> {
    const baseUrl = this.resolveGatewayBaseUrl()
    const res = await this.fetchFn(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: {
        ...buildModalAuthHeaders(this.tokenId, this.tokenSecret),
        Accept: 'application/json',
      },
    })
    const raw = await parseJsonResponse(res, 'Modal')
    const dataList = Array.isArray(raw.data) ? raw.data : []
    return {
      stubGateway: raw.stub_gateway === true,
      liveWeightsMounted: raw.live_weights_mounted === true,
      models: dataList
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        .map((m) => ({
          id: cleanStr(m.id) ?? 'unknown',
          ownedBy: cleanStr(m.owned_by) ?? 'aisaas-modal',
          ...(cleanStr(m.modality) ? { modality: cleanStr(m.modality) } : {}),
          ...(typeof m.canary_pct === 'number' ? { canaryPct: m.canary_pct } : {}),
        })),
      raw,
    }
  }

  async chatCompletion(input: {
    model: string
    messages: Array<{ role: string; content: string }>
    maxTokens?: number
    temperature?: number
  }): Promise<{
    model: string
    content: string
    latencyMs: number
    usage: { promptTokens: number; completionTokens: number; totalTokens: number }
    raw: Record<string, unknown>
  }> {
    const baseUrl = this.resolveGatewayBaseUrl()
    const started = this.now()
    const res = await this.fetchFn(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        max_tokens: input.maxTokens ?? 256,
        temperature: input.temperature ?? 0,
      }),
    })
    const latencyMs = Math.max(1, Math.round(this.now() - started))
    if (res.status === 503) {
      const text = await res.text()
      let detail = text || 'HTTP 503'
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>
        detail = cleanStr(parsed.detail) ?? detail
        if (parsed.stub_gateway === true) {
          throw new ModalStubGatewayError(detail)
        }
      } catch (e) {
        if (e instanceof ModalStubGatewayError) throw e
      }
      throw new AisaasError('INTERNAL_ERROR', `Modal inference error (503): ${detail}`)
    }
    const raw = await parseJsonResponse(res, 'Modal')
    const choices = Array.isArray(raw.choices) ? raw.choices : []
    const first = asObj(choices[0])
    const msg = asObj(first.message)
    const usageObj = asObj(raw.usage)
    const promptTokens = Number(usageObj.prompt_tokens ?? 0)
    const completionTokens = Number(usageObj.completion_tokens ?? 0)
    return {
      model: cleanStr(raw.model) ?? input.model,
      content: typeof msg.content === 'string' ? msg.content : '',
      latencyMs,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: Number(usageObj.total_tokens ?? promptTokens + completionTokens),
      },
      raw,
    }
  }

  async cancelJob(jobId: string): Promise<ModalJobStatusResult> {
    const cleanJobId = cleanStr(jobId)
    if (!cleanJobId) {
      throw new AisaasError('VALIDATION_ERROR', 'jobId is required for ModalAdapter.cancelJob.')
    }
    const baseUrl = this.resolveGatewayBaseUrl()
    const res = await this.fetchFn(`${baseUrl}/jobs/${encodeURIComponent(cleanJobId)}/cancel`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ job_id: cleanJobId }),
    })
    const raw = await parseJsonResponse(res, 'Modal')
    const checkpointUri = cleanStr(raw.checkpoint_uri) ?? cleanStr(raw.checkpointUri)
    const artifactTag = cleanStr(raw.artifact_tag) ?? cleanStr(raw.artifactTag)
    const artifactUri = cleanStr(raw.artifact_uri) ?? cleanStr(raw.artifactUri)
    return {
      remoteJobId: cleanStr(raw.job_id) ?? cleanStr(raw.id) ?? cleanJobId,
      provider: 'modal',
      ...(cleanStr(raw.kind) ? { kind: cleanStr(raw.kind) } : {}),
      ...(cleanStr(raw.stage) ? { stage: cleanStr(raw.stage) } : {}),
      status: cleanStr(raw.status) ?? 'cancelled',
      ...(checkpointUri ? { checkpointUri } : {}),
      ...(artifactTag ? { artifactTag } : {}),
      ...(artifactUri ? { artifactUri } : {}),
      ...(typeof raw.stub_runner === 'boolean' ? { stubRunner: raw.stub_runner } : {}),
      ...(cleanStr(raw.created_at) ? { createdAt: cleanStr(raw.created_at) } : {}),
      ...(cleanStr(raw.started_at) ? { startedAt: cleanStr(raw.started_at) } : {}),
      ...(cleanStr(raw.completed_at) ? { completedAt: cleanStr(raw.completed_at) } : {}),
      ...(cleanStr(raw.cancelled_at) ? { cancelledAt: cleanStr(raw.cancelled_at) } : {}),
      raw,
    }
  }

  async submitTrainingJob(input: ModalSubmitTrainingInput): Promise<ModalTrainingJobResult> {
    if (!this.trainUrl) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'ModalAdapter.submitTrainingJob requires MODAL_TRAIN_URL.',
      )
    }

    let verifierPyCode = input.verifierPyCode
    let specDigest = input.specDigest
    if (input.spec && (!verifierPyCode || !specDigest)) {
      const bundles = generateRuleBundles(input.spec)
      if (!specDigest) specDigest = bundles.specDigest
      if (!verifierPyCode && input.stage === 'grpo') {
        verifierPyCode = bundles.pyCode
      }
    }

    const res = await this.fetchFn(this.trainUrl, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        stage: input.stage,
        base_model: input.baseModel,
        dataset_digest: input.datasetDigest,
        dataset_records: input.datasetRecords ?? [],
        dpo_pairs: input.dpoPairs ?? [],
        verifier_py_code: verifierPyCode ?? null,
        spec_digest: specDigest ?? null,
        config: input.config,
      }),
    })

    const raw = await parseJsonResponse(res, 'Modal')
    const remoteJobId = cleanStr(raw.job_id) ?? cleanStr(raw.id) ?? cleanStr(raw.call_id)
    if (!remoteJobId) {
      throw new AisaasError('INTERNAL_ERROR', 'Modal training endpoint did not return a job_id.')
    }
    const checkpointUri = cleanStr(raw.checkpoint_uri) ?? cleanStr(raw.checkpointUri)

    return {
      remoteJobId,
      provider: 'modal',
      status: cleanStr(raw.status) ?? 'submitted',
      ...(checkpointUri ? { checkpointUri } : {}),
      bundledVerifier: Boolean(verifierPyCode),
      specDigest: specDigest ?? null,
      raw,
    }
  }

  async submitQuantizeJob(input: ModalSubmitQuantizeInput): Promise<ModalQuantizeJobResult> {
    if (!this.quantizeUrl) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'ModalAdapter.submitQuantizeJob requires MODAL_QUANTIZE_URL.',
      )
    }

    const targetRuntime = input.targetRuntime ?? 'modal-vllm'
    const baseParams = input.baseParamBillions ?? 4
    const defaultTag = `${input.candidateId}-${input.format}`
    const defaultVram =
      Math.round((baseParams * MODAL_QUANT_BYTES[input.format] + 1.2) * 100) / 100
    const defaultRatio =
      Math.round(((baseParams * 2) / Math.max(0.1, baseParams * MODAL_QUANT_BYTES[input.format])) * 100) /
      100

    const res = await this.fetchFn(this.quantizeUrl, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        candidate_id: input.candidateId,
        format: input.format,
        target_runtime: targetRuntime,
        base_param_billions: baseParams,
      }),
    })

    const raw = await parseJsonResponse(res, 'Modal')
    const remoteJobId = cleanStr(raw.job_id) ?? cleanStr(raw.id) ?? `modal-quant-${defaultTag}`
    const artifactTag = cleanStr(raw.artifact_tag) ?? cleanStr(raw.artifactTag) ?? defaultTag
    const artifactUri =
      cleanStr(raw.artifact_uri) ??
      cleanStr(raw.artifactUri) ??
      `modal://volumes/models/${artifactTag}`

    return {
      remoteJobId,
      provider: 'modal',
      artifactTag,
      artifactUri,
      estimatedVramGb:
        typeof raw.estimated_vram_gb === 'number'
          ? raw.estimated_vram_gb
          : typeof raw.estimatedVramGb === 'number'
            ? raw.estimatedVramGb
            : defaultVram,
      compressionRatio:
        typeof raw.compression_ratio === 'number'
          ? raw.compression_ratio
          : typeof raw.compressionRatio === 'number'
            ? raw.compressionRatio
            : defaultRatio,
      raw,
    }
  }

  async deployCanary(input: ModalDeployCanaryInput): Promise<ModalDeployCanaryResult> {
    if (!this.deployUrl) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'ModalAdapter.deployCanary requires MODAL_DEPLOY_URL.',
      )
    }

    const effectivePct =
      input.action === 'promote' ? 100 : input.action === 'rollback' ? 0 : input.canaryPct

    const res = await this.fetchFn(this.deployUrl, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        project_id: input.projectId,
        env: input.env,
        candidate_id: input.candidateId ?? null,
        canary_pct: effectivePct,
        action: input.action,
      }),
    })

    if (res.status === 503) {
      const bodyText = await res.text()
      let detail = `HTTP 503`
      let isStub = bodyText.includes('stub_gateway') || bodyText.includes('No live vLLM weights')
      try {
        const parsed503 = JSON.parse(bodyText) as Record<string, unknown>
        if (parsed503.stub_gateway === true || parsed503.live_weights_mounted === false) {
          isStub = true
        }
        detail = cleanStr(parsed503.detail) ?? cleanStr(parsed503.error) ?? detail
      } catch {
        // non-JSON 503
      }
      if (isStub) {
        throw new ModalStubGatewayError(
          `Refusing to shift live traffic to Modal 503 stub gateway (stub_gateway=true, live_weights_mounted=false): ${detail}`,
        )
      }
      throw new AisaasError('INTERNAL_ERROR', `Modal API error (503): ${detail}`)
    }

    const raw = await parseJsonResponse(res, 'Modal')
    const isStubGateway = raw.stub_gateway === true || raw.live_weights_mounted === false
    if (isStubGateway && input.action !== 'rollback' && input.env === 'production') {
      throw new ModalStubGatewayError(
        `Refusing to shift live production traffic to Modal 503 stub gateway (stub_gateway=true, live_weights_mounted=false) for "${input.candidateId ?? 'candidate'}". Mount quantized vLLM weights first.`,
      )
    }

    return {
      provider: 'modal',
      deploymentId:
        cleanStr(raw.deployment_id) ??
        cleanStr(raw.id) ??
        `modal-${input.projectId}-${input.env}-${input.action}`,
      status: cleanStr(raw.status) ?? 'updated',
      action: input.action,
      canaryPct: effectivePct,
      raw,
    }
  }

  createTierInvoker(options: TierInvokerPricingOptions = {}): TierModelInvoker {
    if (!this.inferenceUrl) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'ModalAdapter.createTierInvoker requires MODAL_INFERENCE_URL.',
      )
    }
    const endpoint = this.inferenceUrl.endsWith('/v1')
      ? `${this.inferenceUrl}/chat/completions`
      : `${this.inferenceUrl}/v1/chat/completions`

    const inRate = options.inputCostPer1kTokensUsd ?? 0.00025
    const outRate = options.outputCostPer1kTokensUsd ?? 0.00025
    const defaultConfidence = options.defaultConfidence ?? 0.91
    const now = options.now ?? this.now

    return async ({ request, target, feedback }): Promise<TierModelOutput> => {
      const promptText = buildUserPromptText(request)
      const imageRef = cleanStr(request.imageUrl)
        ? request.imageUrl!.trim()
        : cleanStr(request.imageBase64)
          ? request.imageBase64!.trim().startsWith('data:')
            ? request.imageBase64!.trim()
            : `data:${request.imageMimeType ?? 'image/png'};base64,${request.imageBase64!.trim()}`
          : undefined

      const userContent: unknown = imageRef
        ? [
            { type: 'text', text: promptText },
            { type: 'image_url', image_url: { url: imageRef } },
          ]
        : promptText

      const messages = [
        { role: 'system', content: buildSystemMessage(request, feedback) },
        { role: 'user', content: userContent },
      ]

      const started = now()
      const res = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          model: target.model,
          messages,
          temperature: options.temperature ?? 0,
          ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        }),
      })
      const latencyMs = Math.max(1, Math.round(now() - started))
      if (res.status === 503) {
        const bodyText = await res.text()
        if (
          bodyText.includes('stub_gateway') ||
          bodyText.includes('live_weights_mounted') ||
          bodyText.includes('No live vLLM weights')
        ) {
          throw new ModalStubGatewayError(
            `Modal vLLM inference endpoint is a 503 stub without live mounted weights (stub_gateway=true, live_weights_mounted=false).`,
          )
        }
        throw new AisaasError('INTERNAL_ERROR', `Modal vLLM API error (503): ${bodyText.slice(0, 200)}`)
      }
      const raw = await parseJsonResponse(res, 'Modal vLLM')

      const choices = Array.isArray(raw.choices) ? raw.choices : []
      const firstChoice = asObj(choices[0])
      const message = asObj(firstChoice.message)
      const content = typeof message.content === 'string' ? message.content : ''

      const usage = asObj(raw.usage)
      const tokensIn = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
      const tokensOut = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
      const costUsd = round6((tokensIn / 1000) * inRate + (tokensOut / 1000) * outRate)

      const parsed = parseModelCompletionPayload(content, {
        defaultConfidence,
        expectJson: options.expectJson,
      })

      return {
        outputText: parsed.outputText,
        structuredOutput: parsed.structuredOutput,
        confidence: parsed.confidence,
        tokensIn,
        tokensOut,
        costUsd,
        latencyMs,
        schemaOk: parsed.schemaOk,
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Cloudflare Workers AI Adapter (Edge LoRA Serving & Finetunes)
// ---------------------------------------------------------------------------

export interface CfWorkersAiAdapterOptions {
  accountId: string
  apiToken: string
  baseUrl?: string
  fetchFn?: typeof fetch
  now?: () => number
}

export interface CfDeployLoraInput {
  model: string
  candidateId: string
  canaryPct: number
  description?: string
}

export interface CfDeployLoraResult {
  provider: 'cf-workers-ai'
  finetuneId: string
  model: string
  candidateId: string
  canaryPct: number
  status: string
  raw: Record<string, unknown>
}

export class CfWorkersAiAdapter {
  private readonly accountId: string
  private readonly apiToken: string
  private readonly baseUrl: string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number

  constructor(options: CfWorkersAiAdapterOptions) {
    const acc = cleanStr(options.accountId)
    const tok = cleanStr(options.apiToken)
    if (!acc || !tok) {
      throw new AisaasError(
        'FORBIDDEN',
        'CfWorkersAiAdapter requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN.',
      )
    }
    this.accountId = acc
    this.apiToken = tok
    this.baseUrl = stripTrailingSlash(cleanStr(options.baseUrl) ?? DEFAULT_CF_API_BASE_URL)
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    this.now = options.now ?? (() => Date.now())
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
  }

  async listFinetunes(): Promise<{
    provider: 'cf-workers-ai'
    finetunes: Array<Record<string, unknown>>
    raw: Record<string, unknown>
  }> {
    const res = await this.fetchFn(
      `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}/ai/finetunes`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          Accept: 'application/json',
        },
      },
    )
    const raw = await parseJsonResponse(res, 'Cloudflare Workers AI')
    const list = Array.isArray(raw.result)
      ? (raw.result as Array<Record<string, unknown>>)
      : []
    return {
      provider: 'cf-workers-ai',
      finetunes: list,
      raw,
    }
  }

  async deployLora(input: CfDeployLoraInput): Promise<CfDeployLoraResult> {
    const res = await this.fetchFn(
      `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}/ai/finetunes`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          model: input.model,
          name: input.candidateId,
          public: false,
          ...(input.description ? { description: input.description } : {}),
        }),
      },
    )
    const raw = await parseJsonResponse(res, 'Cloudflare Workers AI')
    const resultObj = asObj(raw.result)
    const finetuneId = cleanStr(resultObj.id) ?? input.candidateId

    return {
      provider: 'cf-workers-ai',
      finetuneId,
      model: input.model,
      candidateId: input.candidateId,
      canaryPct: input.canaryPct,
      status: cleanStr(resultObj.status) ?? 'deployed',
      raw,
    }
  }

  createTierInvoker(options: TierInvokerPricingOptions = {}): TierModelInvoker {
    const inRate = options.inputCostPer1kTokensUsd ?? 0.0001
    const outRate = options.outputCostPer1kTokensUsd ?? 0.0001
    const defaultConfidence = options.defaultConfidence ?? 0.9
    const configuredLora = cleanStr(options.lora) ?? cleanStr(options.candidateId)
    const now = options.now ?? this.now

    return async ({ request, target, feedback }): Promise<TierModelOutput> => {
      const cleanModelPath = target.model.replace(/^\/+/, '')
      const url = `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}/ai/run/${cleanModelPath}`
      const messages = [
        { role: 'system', content: buildSystemMessage(request, feedback) },
        { role: 'user', content: buildUserPromptText(request) },
      ]

      const started = now()
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          messages,
          ...(configuredLora ? { lora: configuredLora } : {}),
          temperature: options.temperature ?? 0,
          ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        }),
      })
      const latencyMs = Math.max(1, Math.round(now() - started))
      const raw = await parseJsonResponse(res, 'Cloudflare Workers AI')

      const resultObj = asObj(raw.result)
      let content = ''
      if (typeof resultObj.response === 'string') {
        content = resultObj.response
      } else if (Array.isArray(resultObj.choices)) {
        const ch0 = asObj(resultObj.choices[0])
        const msg = asObj(ch0.message)
        content = typeof msg.content === 'string' ? msg.content : ''
      } else if (typeof raw.response === 'string') {
        content = raw.response
      }

      const usage = asObj(resultObj.usage ?? raw.usage)
      const tokensIn =
        typeof usage.prompt_tokens === 'number'
          ? usage.prompt_tokens
          : Math.ceil(buildUserPromptText(request).length / 4)
      const tokensOut =
        typeof usage.completion_tokens === 'number'
          ? usage.completion_tokens
          : Math.ceil(content.length / 4)
      const costUsd = round6((tokensIn / 1000) * inRate + (tokensOut / 1000) * outRate)

      const parsed = parseModelCompletionPayload(content, {
        defaultConfidence,
        expectJson: options.expectJson,
      })

      return {
        outputText: parsed.outputText,
        structuredOutput: parsed.structuredOutput,
        confidence: parsed.confidence,
        tokensIn,
        tokensOut,
        costUsd,
        latencyMs,
        schemaOk: parsed.schemaOk,
      }
    }
  }

  async chatCompletion(input: {
    model: string
    messages: Array<{ role: string; content: string }>
    maxTokens?: number
    temperature?: number
    lora?: string
  }): Promise<{
    model: string
    content: string
    latencyMs: number
    usage: { promptTokens: number; completionTokens: number; totalTokens: number }
    raw: Record<string, unknown>
  }> {
    const cleanModelPath = input.model.replace(/^\/+/, '')
    const url = `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}/ai/run/${cleanModelPath}`
    const started = this.now()
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        messages: input.messages,
        ...(input.lora ? { lora: input.lora } : {}),
        max_tokens: input.maxTokens ?? 256,
        temperature: input.temperature ?? 0,
      }),
    })
    const latencyMs = Math.max(1, Math.round(this.now() - started))
    const raw = await parseJsonResponse(res, 'Cloudflare Workers AI')
    const resultObj = asObj(raw.result)
    let content = ''
    if (typeof resultObj.response === 'string') {
      content = resultObj.response
    } else if (Array.isArray(resultObj.choices)) {
      const ch0 = asObj(resultObj.choices[0])
      const msg = asObj(ch0.message)
      content = typeof msg.content === 'string' ? msg.content : ''
    } else if (typeof raw.response === 'string') {
      content = raw.response
    }
    const usageObj = asObj(resultObj.usage ?? raw.usage)
    const promptTokens = Number(usageObj.prompt_tokens ?? 0)
    const completionTokens = Number(usageObj.completion_tokens ?? 0)
    return {
      model: input.model,
      content,
      latencyMs,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: Number(usageObj.total_tokens ?? promptTokens + completionTokens),
      },
      raw,
    }
  }
}

/**
 * Best-effort Console Vault lookup for `modal_ml_api_key` when local `~/.config/aisaas/ml-providers.json`
 * is missing Modal credentials. Never throws on network/404 errors so offline execution stays safe.
 */
export async function resolveModalConfigFromConsoleVault(params: {
  controlUrl?: string
  apiToken?: string
  fetchFn?: typeof fetch
}): Promise<{ tokenId: string; tokenSecret: string; baseUrl?: string } | null> {
  const controlUrl = cleanStr(params.controlUrl)
  const apiToken = cleanStr(params.apiToken)
  if (!controlUrl || !apiToken) return null
  const fetchImpl = params.fetchFn ?? globalThis.fetch
  try {
    const res = await fetchImpl(
      `${stripTrailingSlash(controlUrl)}/v1/control/credentials/modal_ml_api_key?include_secret=true`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiToken}`,
        },
        signal: AbortSignal.timeout(5_000),
      },
    )
    if (!res.ok) return null
    const body = (await res.json()) as Record<string, unknown>
    const rec = asObj(body.credential ?? body.data ?? body)
    const rawVal = cleanStr(rec.value) ?? cleanStr(rec.secret) ?? cleanStr(rec.api_key)
    if (!rawVal || !rawVal.includes(':')) return null
    const [tokenId, tokenSecret] = rawVal.split(':', 2).map((s) => s.trim())
    if (!tokenId || !tokenSecret) return null
    const rawBase = cleanStr(rec.base_url) ?? cleanStr(asObj(rec.metadata).base_url)
    const normalizedBase = rawBase ? stripTrailingSlash(rawBase.replace(/\/v1\/?$/i, '')) : undefined
    return { tokenId, tokenSecret, ...(normalizedBase ? { baseUrl: normalizedBase } : {}) }
  } catch {
    return null
  }
}
