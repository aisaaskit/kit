import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
  type TargetEnv,
} from '@aisaaskit/core/contracts'
import { getLinkedApp } from '../core/app-links.js'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import { CLI_VERSION } from '../core/constants.js'
import {
  resolveConsoleConnection,
  type ConsoleTargetEnv,
  type ResolveConsoleConnectionOptions,
} from '../core/console-client.js'
import { resolveVaultCredentials } from '../core/credential-vault.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../core/registry.js'
import { normalizeDomainHost } from './seo-growth-ops.js'

const DEFAULT_OPENSEO_MCP_URL = 'https://mcp.example.com/mcp'
const OPENSEO_MCP_TIMEOUT_MS = 30_000
const DEFAULT_MAX_COST_USD = 1.0
const USER_AGENT = `aisaas-cli/${CLI_VERSION} (growth-openseo-run)`

export type OpenSeoRunMode = 'ai-visibility' | 'rank' | 'all'

export interface OpenSeoRunConfig {
  apiKey: string
  mcpUrl: string
  source: string
}

export interface OpenSeoAiVisibilityCostPreview {
  prompt_count: number
  engine_count: number
  observations: number
  scheduled_cost_usd: number
  run_now_cost_usd: number
  run_now_cost_credits: number | null
  currency: string
  warnings: string[]
}

export interface OpenSeoRankTrackerCostPreview {
  tracker_id: string
  domain: string | null
  keyword_count: number
  devices_count: number
  total_checks: number
  cost_usd: number
  cost_credits: number
}

export interface OpenSeoAiVisibilityRunResult {
  run_id: string | null
  status: string
  trigger: string | null
  expected: number | null
  completed: number | null
  failed: number | null
  pending: number | null
  poll_after_seconds: number | null
  credits_charged: number | null
  credits_remaining: number | null
}

export interface OpenSeoRankRunResult {
  tracker_id: string
  started: boolean
  run_id: string | null
  blocking_run_id: string | null
  credits_charged: number | null
}

export interface OpenSeoRunResult {
  project_id: string | null
  domain: string
  openseo_project_id: string
  env: TargetEnv
  mode: OpenSeoRunMode
  dry_run: boolean
  triggered: boolean
  status: 'dry_run_preview' | 'triggered' | 'no_trackers'
  credential_source: string
  cost_preview: {
    estimated_total_usd: number
    max_cost_usd: number
    currency: string
    ai_visibility: OpenSeoAiVisibilityCostPreview | null
    rank_trackers: OpenSeoRankTrackerCostPreview[]
  }
  ai_visibility_run: OpenSeoAiVisibilityRunResult | null
  rank_runs: OpenSeoRankRunResult[]
  next_command: string | null
}

export interface OpenSeoRunDeps {
  fetchImpl?: typeof fetch
  resolveVaultImpl?: typeof resolveVaultCredentials
  resolveConsoleImpl?: typeof resolveConsoleConnection
  envMap?: Record<string, string | undefined>
}

export interface OpenSeoRunInput {
  projectId?: string
  domain?: string
  env?: ConsoleTargetEnv
  mode?: OpenSeoRunMode
  maxCostUsd?: number
  promptIds?: string[]
  dryRun?: boolean
  consoleOpts?: ResolveConsoleConnectionOptions
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function toFiniteNum(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    if (Number.isFinite(n)) return n
  }
  return null
}

function parseNonNegativeFloatFlag(raw: FlagValue | undefined, fallback: number): number {
  if (raw === undefined || typeof raw === 'boolean') return fallback
  const str = Array.isArray(raw) ? raw[raw.length - 1] : raw
  const n = Number.parseFloat(String(str ?? '').trim())
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseCsvFlag(raw: FlagValue | undefined): string[] {
  if (raw === undefined || typeof raw === 'boolean') return []
  const values = Array.isArray(raw) ? raw : [raw]
  return values
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
}

async function resolveOpenSeoRunConfig(opts: {
  env: ConsoleTargetEnv
  consoleOpts?: ResolveConsoleConnectionOptions
  deps: OpenSeoRunDeps
}): Promise<OpenSeoRunConfig | null> {
  const resolveVaultImpl = opts.deps.resolveVaultImpl ?? resolveVaultCredentials
  const envMap = opts.deps.envMap ?? process.env
  const fetchImpl = opts.deps.fetchImpl ?? fetch

  const vaultRes = await resolveVaultImpl({
    keys: ['openseo_api_key'],
    env: opts.env,
    consoleOpts: opts.consoleOpts,
    fetchImpl,
  }).catch(() => null)

  const cred = vaultRes?.credentials?.openseo_api_key
  const vaultKey = (cred?.payload?.value || vaultRes?.env_vars?.OPENSEO_API_KEY || '').trim()
  if (vaultKey) {
    const rawUrl = (
      vaultRes?.env_vars?.OPENSEO_MCP_URL ||
      cred?.payload?.base_url ||
      vaultRes?.env_vars?.OPENSEO_API_URL ||
      DEFAULT_OPENSEO_MCP_URL
    ).trim()
    const mcpUrl = rawUrl.endsWith('/mcp') ? rawUrl : `${rawUrl.replace(/\/+$/, '')}/mcp`
    return {
      apiKey: vaultKey,
      mcpUrl,
      source: cred?.source ?? 'database',
    }
  }

  const envKey = envMap.OPENSEO_API_KEY?.trim()
  if (envKey) {
    const rawUrl = (
      envMap.OPENSEO_MCP_URL ||
      envMap.OPENSEO_API_URL ||
      envMap.OPENSEO_BASE_URL ||
      DEFAULT_OPENSEO_MCP_URL
    ).trim()
    const mcpUrl = rawUrl.endsWith('/mcp') ? rawUrl : `${rawUrl.replace(/\/+$/, '')}/mcp`
    return {
      apiKey: envKey,
      mcpUrl,
      source: 'env_fallback',
    }
  }

  return null
}

function parseOpenSeoMcpPayload(rawText: string): Record<string, unknown> {
  let jsonText = rawText.trim()
  if (!jsonText.startsWith('{') && jsonText.includes('data:')) {
    const dataLines = jsonText
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.startsWith('{'))
    if (dataLines.length > 0) {
      jsonText = dataLines[dataLines.length - 1]
    }
  }

  const parsed = JSON.parse(jsonText) as {
    error?: { message?: string; code?: number }
    result?: {
      isError?: boolean
      structuredContent?: Record<string, unknown>
      content?: Array<{ type?: string; text?: string }>
    }
  }

  if (parsed.error) {
    throw new Error(parsed.error.message || `OpenSEO MCP error ${String(parsed.error.code ?? '')}`)
  }
  if (parsed.result?.isError) {
    const errText =
      parsed.result.content?.map((c) => c.text).filter(Boolean).join(' ') || 'OpenSEO tool error'
    throw new Error(errText)
  }
  if (parsed.result?.structuredContent && typeof parsed.result.structuredContent === 'object') {
    return parsed.result.structuredContent
  }
  const firstText = parsed.result?.content?.[0]?.text
  if (typeof firstText === 'string' && firstText.trim().startsWith('{')) {
    return JSON.parse(firstText) as Record<string, unknown>
  }
  return {}
}

async function callOpenSeoTool(
  cfg: OpenSeoRunConfig,
  toolName: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(cfg.mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${cfg.apiKey}`,
      'x-api-key': cfg.apiKey,
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
    signal: AbortSignal.timeout(OPENSEO_MCP_TIMEOUT_MS),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`OpenSEO MCP HTTP ${res.status}: ${text.slice(0, 180)}`)
  }
  return parseOpenSeoMcpPayload(text)
}

async function resolveProjectDomain(opts: {
  projectId?: string
  domain?: string
  env: ConsoleTargetEnv
  consoleOpts?: ResolveConsoleConnectionOptions
  deps: OpenSeoRunDeps
}): Promise<string | null> {
  if (opts.domain?.trim()) {
    return normalizeDomainHost(opts.domain).replace(/^www\./, '')
  }
  if (opts.projectId) {
    const linked = getLinkedApp(opts.projectId)
    if (linked?.domain?.trim()) {
      return normalizeDomainHost(linked.domain).replace(/^www\./, '')
    }
    const resolveConsoleImpl = opts.deps.resolveConsoleImpl ?? resolveConsoleConnection
    const fetchImpl = opts.deps.fetchImpl ?? fetch
    let conn: ReturnType<typeof resolveConsoleConnection> | null = null
    try {
      conn = resolveConsoleImpl({
        targetEnv: opts.env,
        allowMissing: true,
        ...opts.consoleOpts,
      })
    } catch {
      conn = null
    }
    if (conn && conn.baseUrl && conn.token) {
      try {
        const res = await fetchImpl(`${conn.baseUrl}${controlApiPath('/projects')}`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${conn.token}`,
            'User-Agent': USER_AGENT,
          },
          signal: AbortSignal.timeout(10_000),
        })
        if (res.ok) {
          const json = (await res.json()) as {
            projects?: Array<Record<string, unknown>>
            items?: Array<Record<string, unknown>>
          }
          const rows = json.projects ?? json.items ?? []
          const targetLower = opts.projectId.toLowerCase()
          const matched = rows.find((r) => {
            const ids = [r.project_id, r.app_id, r.id, r.slug]
              .filter((v): v is string => typeof v === 'string')
              .map((s) => s.toLowerCase())
            return ids.includes(targetLower)
          })
          const rawDomain =
            typeof matched?.domain === 'string'
              ? matched.domain
              : typeof matched?.production_domain === 'string'
                ? matched.production_domain
                : typeof matched?.url === 'string'
                  ? matched.url
                  : null
          if (rawDomain?.trim()) {
            return normalizeDomainHost(rawDomain).replace(/^www\./, '')
          }
        }
      } catch {
        // Fall through to null
      }
    }
  }
  return null
}

async function resolveOpenSeoProjectId(
  cfg: OpenSeoRunConfig,
  domain: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const payload = await callOpenSeoTool(cfg, 'list_projects', { domain }, fetchImpl)
  const projects = Array.isArray(payload.projects) ? payload.projects : []
  const normalizedTarget = normalizeDomainHost(domain).replace(/^www\./, '')
  for (const item of projects) {
    const rec = asObj(item)
    if (!rec || typeof rec.id !== 'string') continue
    const projDomain =
      typeof rec.domain === 'string'
        ? normalizeDomainHost(rec.domain).replace(/^www\./, '')
        : ''
    if (!projDomain || projDomain === normalizedTarget || projects.length === 1) {
      return rec.id
    }
  }
  return null
}

export async function executeOpenSeoRun(
  input: OpenSeoRunInput,
  deps: OpenSeoRunDeps = {},
): Promise<OpenSeoRunResult> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const env: ConsoleTargetEnv = input.env === 'sandbox' ? 'sandbox' : 'production'
  const mode: OpenSeoRunMode = input.mode ?? 'ai-visibility'
  const dryRun = Boolean(input.dryRun)
  const maxCostUsd =
    typeof input.maxCostUsd === 'number' && Number.isFinite(input.maxCostUsd) && input.maxCostUsd > 0
      ? input.maxCostUsd
      : DEFAULT_MAX_COST_USD

  const cfg = await resolveOpenSeoRunConfig({
    env,
    consoleOpts: input.consoleOpts,
    deps,
  })
  if (!cfg) {
    throw new CliExecutionError({
      code: 'MISSING_OPENSEO_CREDENTIALS',
      category: 'auth',
      reason:
        'openseo_api_key is unavailable in Console Vault and OPENSEO_API_KEY is not set in the environment.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      hint: 'Store your key via `aisaaskit growth cred set --key openseo_api_key --value <key> --base-url https://mcp.example.com --env production --json`.',
    })
  }

  const domain = await resolveProjectDomain({
    projectId: input.projectId,
    domain: input.domain,
    env,
    consoleOpts: input.consoleOpts,
    deps,
  })
  if (!domain) {
    throw new CliExecutionError({
      code: 'MISSING_DOMAIN',
      category: 'args',
      reason: 'Could not resolve a target domain from --domain, linked app registry, or Console project metadata.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass `--domain <host>` or link the project via `aisaaskit project link`.',
    })
  }

  const openseoProjectId = await resolveOpenSeoProjectId(cfg, domain, fetchImpl)
  if (!openseoProjectId) {
    throw new CliExecutionError({
      code: 'OPENSEO_PROJECT_NOT_FOUND',
      category: 'network',
      reason: `No OpenSEO project found for domain "${domain}".`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: `Verify "${domain}" exists in OpenSEO (${cfg.mcpUrl}) before triggering an on-demand run.`,
    })
  }

  let aiPreview: OpenSeoAiVisibilityCostPreview | null = null
  if (mode === 'ai-visibility' || mode === 'all') {
    const estArgs: Record<string, unknown> = { projectId: openseoProjectId }
    if (input.promptIds && input.promptIds.length > 0) {
      estArgs.promptIds = input.promptIds
    }
    const rawEst = await callOpenSeoTool(cfg, 'estimate_ai_visibility_cost', estArgs, fetchImpl)
    if (rawEst.status === 'error') {
      throw new CliExecutionError({
        code: 'OPENSEO_ESTIMATE_FAILED',
        category: 'network',
        reason: String(rawEst.message ?? 'OpenSEO estimate_ai_visibility_cost failed.'),
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
    const estData = asObj(rawEst.data) ?? rawEst
    const runNowCostUsd = toFiniteNum(estData.runNowCostUsd) ?? toFiniteNum(estData.costUsd) ?? 0
    aiPreview = {
      prompt_count: toFiniteNum(estData.promptCount) ?? 0,
      engine_count: toFiniteNum(estData.engineCount) ?? 0,
      observations: toFiniteNum(estData.observations) ?? 0,
      scheduled_cost_usd: toFiniteNum(estData.costUsd) ?? 0,
      run_now_cost_usd: Number(runNowCostUsd.toFixed(6)),
      run_now_cost_credits: toFiniteNum(estData.runNowCostCredits),
      currency: typeof estData.currency === 'string' ? estData.currency : 'USD',
      warnings: Array.isArray(estData.warnings) ? estData.warnings.map(String) : [],
    }
  }

  const rankPreviews: OpenSeoRankTrackerCostPreview[] = []
  if (mode === 'rank' || mode === 'all') {
    const trackersRes = await callOpenSeoTool(
      cfg,
      'get_rank_tracker',
      { projectId: openseoProjectId },
      fetchImpl,
    )
    const trackers = Array.isArray(trackersRes.trackers)
      ? trackersRes.trackers
      : Array.isArray(asObj(trackersRes.data)?.trackers)
        ? ((asObj(trackersRes.data)?.trackers) as unknown[])
        : []
    for (const item of trackers) {
      const t = asObj(item)
      const trackerId = typeof t?.id === 'string' ? t.id : typeof t?.trackerId === 'string' ? t.trackerId : null
      if (!trackerId) continue
      const estRes = await callOpenSeoTool(
        cfg,
        'estimate_rank_tracker_cost',
        { projectId: openseoProjectId, trackerId },
        fetchImpl,
      )
      const estData = asObj(estRes.data) ?? estRes
      rankPreviews.push({
        tracker_id: trackerId,
        domain: typeof t?.domain === 'string' ? t.domain : domain,
        keyword_count: toFiniteNum(estData.keywordCount) ?? 0,
        devices_count: toFiniteNum(estData.devicesCount) ?? 0,
        total_checks: toFiniteNum(estData.totalChecks) ?? 0,
        cost_usd: Number((toFiniteNum(estData.costUsd) ?? 0).toFixed(6)),
        cost_credits: toFiniteNum(estData.costCredits) ?? 0,
      })
    }
  }

  const estimatedTotalUsd = Number(
    (
      (aiPreview?.run_now_cost_usd ?? 0) +
      rankPreviews.reduce((acc, r) => acc + r.cost_usd, 0)
    ).toFixed(6),
  )

  const targetFlag = input.projectId ? `--project ${input.projectId}` : `--domain ${domain}`
  const modeFlag = mode === 'ai-visibility' ? '' : ` --mode ${mode}`
  const nextCommand = `aisaaskit growth openseo run ${targetFlag} --env ${env}${modeFlag} --max-cost-usd ${Math.max(maxCostUsd, Number((estimatedTotalUsd * 1.1).toFixed(4)))} --json`

  if (dryRun) {
    return {
      project_id: input.projectId ?? null,
      domain,
      openseo_project_id: openseoProjectId,
      env,
      mode,
      dry_run: true,
      triggered: false,
      status: 'dry_run_preview',
      credential_source: cfg.source,
      cost_preview: {
        estimated_total_usd: estimatedTotalUsd,
        max_cost_usd: maxCostUsd,
        currency: aiPreview?.currency ?? 'USD',
        ai_visibility: aiPreview,
        rank_trackers: rankPreviews,
      },
      ai_visibility_run: null,
      rank_runs: [],
      next_command: nextCommand,
    }
  }

  if (estimatedTotalUsd > maxCostUsd) {
    throw new CliExecutionError({
      code: 'COST_CAP_EXCEEDED',
      category: 'validation',
      reason: `Estimated OpenSEO run cost ($${estimatedTotalUsd.toFixed(4)}) exceeds --max-cost-usd ($${maxCostUsd.toFixed(4)}).`,
      exitCode: EXIT_CODES.BUDGET_EXCEEDED,
      hint: `Re-run with --max-cost-usd ${Number((estimatedTotalUsd * 1.1).toFixed(4))} (or inspect with --dry-run first).`,
    })
  }

  let aiVisibilityRun: OpenSeoAiVisibilityRunResult | null = null
  if (aiPreview) {
    const runArgs: Record<string, unknown> = {
      projectId: openseoProjectId,
      maxCostUsd: Math.max(aiPreview.run_now_cost_usd, 0.0001),
    }
    if (input.promptIds && input.promptIds.length > 0) {
      runArgs.promptIds = input.promptIds
    }
    const rawRun = await callOpenSeoTool(cfg, 'run_ai_visibility_check', runArgs, fetchImpl)
    if (rawRun.status === 'error') {
      throw new CliExecutionError({
        code: 'OPENSEO_RUN_FAILED',
        category: 'network',
        reason: String(rawRun.message ?? 'OpenSEO run_ai_visibility_check failed.'),
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
    const runData = asObj(rawRun.data) ?? rawRun
    const meta = asObj(rawRun.meta)
    aiVisibilityRun = {
      run_id:
        typeof runData.id === 'string'
          ? runData.id
          : typeof rawRun.runId === 'string'
            ? rawRun.runId
            : typeof meta?.runId === 'string'
              ? meta.runId
              : null,
      status: typeof runData.status === 'string' ? runData.status : 'queued',
      trigger: typeof runData.trigger === 'string' ? runData.trigger : 'manual',
      expected: toFiniteNum(runData.expected),
      completed: toFiniteNum(runData.completed),
      failed: toFiniteNum(runData.failed),
      pending: toFiniteNum(runData.pending),
      poll_after_seconds: toFiniteNum(runData.pollAfterSeconds),
      credits_charged: toFiniteNum(meta?.creditsCharged),
      credits_remaining: toFiniteNum(meta?.creditsRemaining),
    }
  }

  const rankRuns: OpenSeoRankRunResult[] = []
  for (const tracker of rankPreviews) {
    if (tracker.cost_credits <= 0) continue
    const rawRankRun = await callOpenSeoTool(
      cfg,
      'run_rank_tracker',
      {
        projectId: openseoProjectId,
        trackerId: tracker.tracker_id,
        maxCostCredits: Math.ceil(tracker.cost_credits),
      },
      fetchImpl,
    )
    const meta = asObj(rawRankRun.meta)
    rankRuns.push({
      tracker_id: tracker.tracker_id,
      started: Boolean(rawRankRun.started),
      run_id: typeof rawRankRun.runId === 'string' ? rawRankRun.runId : null,
      blocking_run_id: typeof rawRankRun.blockingRunId === 'string' ? rawRankRun.blockingRunId : null,
      credits_charged: toFiniteNum(meta?.creditsCharged),
    })
  }

  const triggered = Boolean(aiVisibilityRun || rankRuns.some((r) => r.started))
  return {
    project_id: input.projectId ?? null,
    domain,
    openseo_project_id: openseoProjectId,
    env,
    mode,
    dry_run: false,
    triggered,
    status: triggered ? 'triggered' : 'no_trackers',
    credential_source: cfg.source,
    cost_preview: {
      estimated_total_usd: estimatedTotalUsd,
      max_cost_usd: maxCostUsd,
      currency: aiPreview?.currency ?? 'USD',
      ai_visibility: aiPreview,
      rank_trackers: rankPreviews,
    },
    ai_visibility_run: aiVisibilityRun,
    rank_runs: rankRuns,
    next_command: null,
  }
}

export const GROWTH_OPENSEO_RUN_SPEC: CommandSpec = {
  id: 'growth.openseo.run',
  path: ['growth', 'openseo', 'run'],
  summary:
    'Preview cost and trigger an on-demand OpenSEO AI Visibility (or Rank Tracker) check for a project without raw D1 SQL',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (e.g. rankcraft, shopguard)' },
      domain: { type: 'string', description: 'Optional explicit domain override (e.g. rankcraft.com)' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment (default: production)',
      },
      mode: {
        type: 'string',
        enum: ['ai-visibility', 'rank', 'all'],
        description: 'What to trigger: ai-visibility (default), rank, or all',
      },
      'max-cost-usd': {
        type: 'number',
        description: 'Spending ceiling in USD (default: 1.0); run is aborted if fresh estimate exceeds this cap',
      },
      'prompt-ids': {
        type: 'string',
        description: 'Optional comma-separated OpenSEO AI Visibility prompt UUIDs to scope the run',
      },
      'dry-run': {
        type: 'boolean',
        description: 'Preview exact OpenSEO cost without triggering a paid check',
      },
      url: { type: 'string', description: 'Override AISaaS Console URL' },
      token: { type: 'string', description: 'Override AISaaS Console token' },
      'allow-insecure-http': { type: 'boolean', description: 'Allow http:// Console URL for local testing' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: ['string', 'null'] },
      domain: { type: 'string' },
      openseo_project_id: { type: 'string' },
      mode: { type: 'string' },
      dry_run: { type: 'boolean' },
      triggered: { type: 'boolean' },
      cost_preview: { type: 'object' },
      ai_visibility_run: { type: ['object', 'null'] },
      rank_runs: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read', 'network.read', 'network.write'],
  confirmation: 'none',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Refreshing AI Visibility baselines on-demand after a site rebrand, launch, or GEO overhaul without running raw D1 SQL against open-seo-db-selfhost',
    'Previewing exact OpenSEO one-off check costs (e.g. ~$0.036) via --dry-run before triggering',
  ],
  avoidWhen: [
    'Reading historical SEO/GEO snapshots already synced to Console (use `aisaaskit growth seo` instead)',
  ],
  examples: [
    'aisaaskit growth openseo run --project rankcraft --env production --dry-run --json',
    'aisaaskit growth openseo run --project rankcraft --env production --json',
    'aisaaskit growth openseo run --project rankcraft --env production --mode all --max-cost-usd 0.25 --json',
  ],
}

export function registerOpenSeoRunCommands(registry: CommandRegistry): void {
  registry.register(
    GROWTH_OPENSEO_RUN_SPEC,
    async (ctx: CommandContext) => {
      const env: ConsoleTargetEnv =
        (getStringFlag(ctx.flags, 'env') ?? ctx.env) === 'sandbox' ? 'sandbox' : 'production'
      const projectId = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim() || undefined
      const domain = getStringFlag(ctx.flags, 'domain')?.trim() || undefined

      if (!projectId && !domain) {
        throw new CliExecutionError({
          code: 'MISSING_TARGET',
          category: 'args',
          reason: 'Required `--project <id>` or `--domain <domain>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit growth openseo run --project rankcraft --env production --dry-run --json',
        })
      }

      const rawMode = (getStringFlag(ctx.flags, 'mode') ?? 'ai-visibility').trim().toLowerCase()
      const mode: OpenSeoRunMode =
        rawMode === 'rank' || rawMode === 'all' ? rawMode : 'ai-visibility'
      const maxCostUsd = parseNonNegativeFloatFlag(ctx.flags['max-cost-usd'], DEFAULT_MAX_COST_USD)
      const promptIds = parseCsvFlag(ctx.flags['prompt-ids'])
      const dryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))

      const result = await executeOpenSeoRun({
        projectId,
        domain,
        env,
        mode,
        maxCostUsd,
        promptIds: promptIds.length > 0 ? promptIds : undefined,
        dryRun,
        consoleOpts: {
          url: getStringFlag(ctx.flags, 'url'),
          token: getStringFlag(ctx.flags, 'token'),
          allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
        },
      })

      return okResult(GROWTH_OPENSEO_RUN_SPEC.id, result, {
        verdict: 'passed',
        notices: result.dry_run
          ? [
              `Dry-run cost preview: $${result.cost_preview.estimated_total_usd.toFixed(4)} ${result.cost_preview.currency}. Remove --dry-run to trigger.`,
            ]
          : undefined,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )
}
