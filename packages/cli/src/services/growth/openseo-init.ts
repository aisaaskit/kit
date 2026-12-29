import {
  EXIT_CODES,
  type CommandSpec,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../core/argv.js'
import { type ConsoleTargetEnv, type ResolveConsoleConnectionOptions } from '../../core/console-client.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../../core/registry.js'
import { normalizeDomainHost } from './seo-growth-ops.js'
import {
  filterActiveDomainRankTrackers,
  resolveOpenSeoProjectByDomain,
} from './openseo-mcp.js'
import {
  asObj,
  callOpenSeoTool,
  parseCsvFlag,
  resolveOpenSeoRunConfig,
  resolveProjectDomain,
  toFiniteNum,
  type OpenSeoRunConfig,
  type OpenSeoRunDeps,
} from './openseo-run.js'

export const DEFAULT_OPENSEO_LOCATION_CODE = 2840
export const DEFAULT_OPENSEO_LANGUAGE_CODE = 'en'

/**
 * Cost-safe default 3 search-cited engines (~$0.09/mo weekly vs ~$5.37/mo 5-engine Claude/Perplexity default).
 */
export const DEFAULT_AI_VISIBILITY_ENGINES = [
  'chatgpt',
  'gemini',
  'google_ai_overview',
] as const

export const VALID_AI_VISIBILITY_ENGINES = [
  'chatgpt',
  'gemini',
  'google_ai_overview',
  'google_ai_mode',
  'claude',
  'perplexity',
] as const

export type OpenSeoAiEngine = (typeof VALID_AI_VISIBILITY_ENGINES)[number]

export interface OpenSeoPromptInput {
  text: string
  topic?: string
  paused?: boolean
}

export interface OpenSeoInitInput {
  projectId?: string
  domain?: string
  name?: string
  locationCode?: number
  languageCode?: string
  keywords?: string[]
  prompts?: Array<string | OpenSeoPromptInput>
  engines?: string[]
  linkGsc?: boolean
  enableSchedule?: boolean
  dryRun?: boolean
  env?: ConsoleTargetEnv
  consoleOpts?: ResolveConsoleConnectionOptions
}

export interface OpenSeoInitRankCostEstimate {
  keyword_count: number
  devices_count: number
  total_checks: number
  cost_usd: number
  cost_credits: number
}

export interface OpenSeoInitAiCostEstimate {
  prompt_count: number
  engine_count: number
  observations: number
  scheduled_cost_usd: number
  monthly_cost_usd: number | null
  run_now_cost_usd: number
  run_now_cost_credits: number | null
  currency: string
  warnings: string[]
}

export interface OpenSeoInitResult {
  project_id: string | null
  domain: string
  brand_name: string
  openseo_project_id: string | null
  env: TargetEnv
  location_code: number
  language_code: string
  dry_run: boolean
  status: 'dry_run_preview' | 'initialized'
  credential_source: string
  project: {
    status: 'existing' | 'created' | 'would_create'
    openseo_project_id: string | null
    name: string
    domain: string
  }
  gsc: {
    enabled: boolean
    status:
      | 'skipped'
      | 'already_linked'
      | 'linked'
      | 'would_link'
      | 'planned_after_project_create'
      | 'not_found'
      | 'missing_account_id'
      | 'error'
    site_url: string | null
    account_id: string | null
  }
  rank_tracker: {
    status: 'existing' | 'created' | 'would_create'
    tracker_id: string | null
    schedule_interval: string
    devices: string
    serp_depth: number
    keywords_requested: number
    keywords_added: number
    cost_estimate: OpenSeoInitRankCostEstimate | null
  }
  ai_visibility: {
    status: 'skipped_no_prompts' | 'configured' | 'would_configure'
    engines: OpenSeoAiEngine[]
    prompt_count: number
    created_prompts: number
    updated_prompts: number
    skipped_prompts: number
    schedule_enabled: boolean
    schedule_interval: 'weekly'
    baseline_run_id: string | null
    cost_estimate: OpenSeoInitAiCostEstimate | null
  }
  planned_actions: string[]
  executed_actions: string[]
  warnings: string[]
  next_command: string | null
}

interface MatchedGscProperty {
  siteUrl: string
  accountId: string
  email: string | null
  permissionLevel: string | null
  isSelected: boolean
}

function parsePositiveIntFlag(raw: FlagValue | undefined, fallback: number): number {
  if (raw === undefined || typeof raw === 'boolean') return fallback
  const str = Array.isArray(raw) ? raw[raw.length - 1] : raw
  const n = Number.parseInt(String(str ?? '').trim(), 10)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export function parseOpenSeoEngines(raw: string[] | string | undefined): OpenSeoAiEngine[] {
  const tokens =
    raw === undefined
      ? []
      : Array.isArray(raw)
        ? raw.flatMap((v) => v.split(','))
        : raw.split(',')

  const cleaned = tokens.map((s) => s.trim().toLowerCase()).filter(Boolean)
  if (cleaned.length === 0) {
    return [...DEFAULT_AI_VISIBILITY_ENGINES]
  }

  const validSet = new Set<string>(VALID_AI_VISIBILITY_ENGINES)
  const deduped: OpenSeoAiEngine[] = []
  const seen = new Set<string>()
  const invalid: string[] = []

  for (const engine of cleaned) {
    if (!validSet.has(engine)) {
      invalid.push(engine)
      continue
    }
    if (!seen.has(engine)) {
      seen.add(engine)
      deduped.push(engine as OpenSeoAiEngine)
    }
  }

  if (invalid.length > 0) {
    throw new CliExecutionError({
      code: 'INVALID_AI_ENGINES',
      category: 'args',
      reason: `Unsupported OpenSEO AI Visibility engine(s): ${invalid.join(', ')}. Expected a subset of: ${VALID_AI_VISIBILITY_ENGINES.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Use the cost-safe default: --engines ${DEFAULT_AI_VISIBILITY_ENGINES.join(',')}`,
    })
  }

  return deduped
}

export function parseOpenSeoKeywords(raw: string[] | string | undefined): string[] {
  const tokens =
    raw === undefined
      ? []
      : Array.isArray(raw)
        ? raw.flatMap((v) => v.split(','))
        : raw.split(',')

  const seen = new Set<string>()
  const result: string[] = []
  for (const token of tokens) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      result.push(trimmed)
    }
  }
  return result
}

function normalizePromptItems(items: ReadonlyArray<string | OpenSeoPromptInput>): OpenSeoPromptInput[] {
  const seen = new Set<string>()
  const result: OpenSeoPromptInput[] = []
  for (const item of items) {
    const text = (typeof item === 'string' ? item : item?.text ?? '').trim()
    if (!text) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (typeof item === 'string') {
      result.push({ text })
    } else {
      const topic = typeof item.topic === 'string' && item.topic.trim() ? item.topic.trim() : undefined
      result.push({
        text,
        ...(topic ? { topic } : {}),
        ...(typeof item.paused === 'boolean' ? { paused: item.paused } : {}),
      })
    }
  }
  return result
}

export function parseOpenSeoPromptsFlag(raw: FlagValue | undefined): OpenSeoPromptInput[] {
  if (raw === undefined || typeof raw === 'boolean') return []
  const values = Array.isArray(raw) ? raw : [raw]
  const collected: Array<string | OpenSeoPromptInput> = []

  for (const entry of values) {
    const trimmed = String(entry).trim()
    if (!trimmed) continue
    if (trimmed.startsWith('[')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (err) {
        throw new CliExecutionError({
          code: 'INVALID_PROMPTS',
          category: 'args',
          reason: `Invalid JSON in --prompts: ${err instanceof Error ? err.message : String(err)}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Pass --prompts as a JSON array (e.g. \'["prompt one","prompt two"]\' or \'[{"text":"...","topic":"Core"}]\') or comma-separated text.',
        })
      }
      if (!Array.isArray(parsed)) {
        throw new CliExecutionError({
          code: 'INVALID_PROMPTS',
          category: 'args',
          reason: 'JSON --prompts value must be an array of strings or { text, topic? } objects.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      for (const el of parsed) {
        if (typeof el === 'string') {
          collected.push(el)
        } else {
          const rec = asObj(el)
          if (rec && typeof rec.text === 'string' && rec.text.trim()) {
            collected.push({
              text: rec.text.trim(),
              ...(typeof rec.topic === 'string' && rec.topic.trim()
                ? { topic: rec.topic.trim() }
                : {}),
              ...(typeof rec.paused === 'boolean' ? { paused: rec.paused } : {}),
            })
          } else {
            throw new CliExecutionError({
              code: 'INVALID_PROMPTS',
              category: 'args',
              reason: 'Every object in JSON --prompts must include a non-empty string "text" field.',
              exitCode: EXIT_CODES.INVALID_ARGS,
            })
          }
        }
      }
    } else {
      for (const part of trimmed.split(/[,\r\n]+/)) {
        const clean = part.trim()
        if (clean) collected.push(clean)
      }
    }
  }

  return normalizePromptItems(collected)
}

function rankGscCandidate(siteUrl: string, apexDomain: string): number | null {
  const lower = siteUrl.trim().toLowerCase()
  const target = apexDomain.toLowerCase()
  if (lower === `sc-domain:${target}`) return 1
  if (lower === `https://${target}/` || lower === `https://${target}`) return 2
  if (lower === `https://www.${target}/` || lower === `https://www.${target}`) return 3
  if (lower === `http://${target}/` || lower === `http://${target}`) return 4
  if (lower === `http://www.${target}/` || lower === `http://www.${target}`) return 5
  return null
}

export function matchVerifiedGscSite(
  payload: Record<string, unknown>,
  domain: string,
): MatchedGscProperty | null {
  const apexDomain = normalizeDomainHost(domain).replace(/^www\./, '')
  const candidates: Array<MatchedGscProperty & { rank: number }> = []

  const accountsRaw = Array.isArray(payload.accounts)
    ? payload.accounts
    : Array.isArray(asObj(payload.data)?.accounts)
      ? (asObj(payload.data)?.accounts as unknown[])
      : []

  for (const accItem of accountsRaw) {
    const acc = asObj(accItem)
    if (!acc) continue
    // Exclude unhealthy accounts completely rather than deprioritizing them
    if (
      acc.requiresReconnect === true ||
      acc.propertiesUnavailable === true ||
      acc.apiDisabled === true
    ) {
      continue
    }
    const accountId =
      typeof acc.accountId === 'string'
        ? acc.accountId
        : typeof acc.gscAccountId === 'string'
          ? acc.gscAccountId
          : ''
    const email = typeof acc.email === 'string' ? acc.email : null
    const sitesRaw = Array.isArray(acc.sites) ? acc.sites : []
    for (const siteItem of sitesRaw) {
      const site = asObj(siteItem)
      if (!site || typeof site.siteUrl !== 'string') continue
      const perm = typeof site.permissionLevel === 'string' ? site.permissionLevel : null
      if (perm && perm.toLowerCase() === 'siteunverifieduser') continue
      const rank = rankGscCandidate(site.siteUrl, apexDomain)
      if (rank === null) continue
      candidates.push({
        siteUrl: site.siteUrl,
        accountId:
          accountId ||
          (typeof site.gscAccountId === 'string'
            ? site.gscAccountId
            : typeof site.accountId === 'string'
              ? site.accountId
              : ''),
        email,
        permissionLevel: perm,
        isSelected: site.isSelected === true,
        rank,
      })
    }
  }

  // Fallback for flat `sites` payload shape
  if (candidates.length === 0) {
    const flatSites = Array.isArray(payload.sites)
      ? payload.sites
      : Array.isArray(asObj(payload.data)?.sites)
        ? (asObj(payload.data)?.sites as unknown[])
        : []
    for (const siteItem of flatSites) {
      const site = asObj(siteItem)
      if (!site || typeof site.siteUrl !== 'string') continue
      if (
        site.requiresReconnect === true ||
        site.propertiesUnavailable === true ||
        site.apiDisabled === true
      ) {
        continue
      }
      const perm = typeof site.permissionLevel === 'string' ? site.permissionLevel : null
      if (perm && perm.toLowerCase() === 'siteunverifieduser') continue
      const rank = rankGscCandidate(site.siteUrl, apexDomain)
      if (rank === null) continue
      candidates.push({
        siteUrl: site.siteUrl,
        accountId:
          typeof site.gscAccountId === 'string'
            ? site.gscAccountId
            : typeof site.accountId === 'string'
              ? site.accountId
              : '',
        email: null,
        permissionLevel: perm,
        isSelected: site.isSelected === true,
        rank,
      })
    }
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1
    return a.rank - b.rank
  })

  const best = candidates[0]!
  return {
    siteUrl: best.siteUrl,
    accountId: best.accountId,
    email: best.email,
    permissionLevel: best.permissionLevel,
    isSelected: best.isSelected,
  }
}

async function findOpenSeoProjectByDomain(
  cfg: OpenSeoRunConfig,
  domain: string,
  fetchImpl: typeof fetch,
): Promise<{ id: string; name: string | null; domain: string | null } | null> {
  const proj = await resolveOpenSeoProjectByDomain(cfg, domain, fetchImpl)
  return proj ? { id: proj.id, name: proj.name, domain: proj.domain } : null
}

function parseRankCostEstimate(raw: Record<string, unknown>): OpenSeoInitRankCostEstimate {
  const data = asObj(raw.data) ?? raw
  return {
    keyword_count: toFiniteNum(data.keywordCount) ?? 0,
    devices_count: toFiniteNum(data.devicesCount) ?? 1,
    total_checks: toFiniteNum(data.totalChecks) ?? 0,
    cost_usd: Number((toFiniteNum(data.costUsd) ?? 0).toFixed(6)),
    cost_credits: toFiniteNum(data.costCredits) ?? 0,
  }
}

function parseAiCostEstimate(raw: Record<string, unknown>): OpenSeoInitAiCostEstimate {
  const data = asObj(raw.data) ?? raw
  const runNow = toFiniteNum(data.runNowCostUsd) ?? toFiniteNum(data.costUsd) ?? 0
  const monthly = toFiniteNum(data.monthlyCostUsd)
  return {
    prompt_count: toFiniteNum(data.promptCount) ?? 0,
    engine_count: toFiniteNum(data.engineCount) ?? 0,
    observations: toFiniteNum(data.observations) ?? 0,
    scheduled_cost_usd: Number((toFiniteNum(data.costUsd) ?? 0).toFixed(6)),
    monthly_cost_usd: monthly !== null ? Number(monthly.toFixed(6)) : null,
    run_now_cost_usd: Number(runNow.toFixed(6)),
    run_now_cost_credits: toFiniteNum(data.runNowCostCredits),
    currency: typeof data.currency === 'string' ? data.currency : 'USD',
    warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : [],
  }
}

export async function executeOpenSeoInit(
  input: OpenSeoInitInput,
  deps: OpenSeoRunDeps = {},
): Promise<OpenSeoInitResult> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const env: ConsoleTargetEnv = input.env === 'sandbox' ? 'sandbox' : 'production'
  const dryRun = Boolean(input.dryRun)
  const locationCode =
    typeof input.locationCode === 'number' &&
    Number.isInteger(input.locationCode) &&
    input.locationCode > 0
      ? input.locationCode
      : DEFAULT_OPENSEO_LOCATION_CODE
  const languageCode = (input.languageCode?.trim() || DEFAULT_OPENSEO_LANGUAGE_CODE).toLowerCase()
  const engines = parseOpenSeoEngines(input.engines)
  const keywords = parseOpenSeoKeywords(input.keywords)
  const prompts = normalizePromptItems(input.prompts ?? [])
  const linkGsc = input.linkGsc !== undefined ? Boolean(input.linkGsc) : true
  const enableSchedule = Boolean(input.enableSchedule)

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
      hint: 'Store your key via `aisaaskit console cred set --key openseo_api_key --value <key> --base-url https://your-openseo-host.example --env production --json` (or set OPENSEO_API_KEY + OPENSEO_BASE_URL).',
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
      reason:
        'Could not resolve a target domain from --domain, linked app registry, or Console project metadata.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass `--domain <host>` or link the project via `aisaaskit project link`.',
    })
  }

  const brandName = (input.name?.trim() || input.projectId?.trim() || domain).slice(0, 120)
  const plannedActions: string[] = []
  const executedActions: string[] = []
  const warnings: string[] = []

  // Step 1: Project lookup -> create_project if missing
  const existingProject = await findOpenSeoProjectByDomain(cfg, domain, fetchImpl)
  let openseoProjectId: string | null = existingProject?.id ?? null
  let projectStatus: OpenSeoInitResult['project']['status'] = existingProject ? 'existing' : 'would_create'

  if (!existingProject) {
    if (dryRun) {
      plannedActions.push(
        `create_project(name="${brandName}", domain="${domain}", locationCode=${locationCode}, languageCode="${languageCode}")`,
      )
    } else {
      const createdRes = await callOpenSeoTool(
        cfg,
        'create_project',
        {
          name: brandName,
          domain,
          locationCode,
          languageCode,
        },
        fetchImpl,
      )
      const projObj = asObj(createdRes.project) ?? asObj(createdRes.data) ?? createdRes
      const createdId = typeof projObj?.id === 'string' ? projObj.id : null
      if (!createdId) {
        throw new CliExecutionError({
          code: 'OPENSEO_CREATE_PROJECT_FAILED',
          category: 'network',
          reason: `OpenSEO create_project did not return a project id for "${domain}".`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }
      openseoProjectId = createdId
      projectStatus = 'created'
      executedActions.push(`create_project(${createdId})`)
    }
  }

  // Step 2: Optional verified GSC property link (--link-gsc, default true)
  let gscResult: OpenSeoInitResult['gsc'] = {
    enabled: linkGsc,
    status: 'skipped',
    site_url: null,
    account_id: null,
  }

  if (linkGsc) {
    if (!openseoProjectId) {
      plannedActions.push(`list_search_console_sites -> set_search_console_site(domain="${domain}")`)
      gscResult = {
        enabled: true,
        status: 'planned_after_project_create',
        site_url: null,
        account_id: null,
      }
    } else {
      try {
        const sitesRes = await callOpenSeoTool(
          cfg,
          'list_search_console_sites',
          { projectId: openseoProjectId },
          fetchImpl,
        )
        if (sitesRes.status === 'error') {
          throw new Error(String(sitesRes.message ?? 'OpenSEO list_search_console_sites failed.'))
        }
        const matched = matchVerifiedGscSite(sitesRes, domain)
        if (!matched) {
          warnings.push(
            `No verified Search Console property matching "${domain}" (sc-domain:${domain} or https://${domain}/) was found in connected healthy OpenSEO Google accounts.`,
          )
          gscResult = {
            enabled: true,
            status: 'not_found',
            site_url: null,
            account_id: null,
          }
        } else if (matched.isSelected) {
          gscResult = {
            enabled: true,
            status: 'already_linked',
            site_url: matched.siteUrl,
            account_id: matched.accountId || null,
          }
        } else if (!matched.accountId.trim()) {
          warnings.push(
            `Matched verified Search Console property "${matched.siteUrl}" for "${domain}", but OpenSEO returned no gscAccountId; skipping set_search_console_site.`,
          )
          gscResult = {
            enabled: true,
            status: 'missing_account_id',
            site_url: matched.siteUrl,
            account_id: null,
          }
        } else if (dryRun) {
          plannedActions.push(
            `set_search_console_site(siteUrl="${matched.siteUrl}", gscAccountId="${matched.accountId}")`,
          )
          gscResult = {
            enabled: true,
            status: 'would_link',
            site_url: matched.siteUrl,
            account_id: matched.accountId,
          }
        } else {
          const setRes = await callOpenSeoTool(
            cfg,
            'set_search_console_site',
            {
              projectId: openseoProjectId,
              siteUrl: matched.siteUrl,
              gscAccountId: matched.accountId,
            },
            fetchImpl,
          )
          if (setRes.status === 'error') {
            throw new Error(String(setRes.message ?? 'OpenSEO set_search_console_site failed.'))
          }
          executedActions.push(`set_search_console_site(${matched.siteUrl})`)
          gscResult = {
            enabled: true,
            status: 'linked',
            site_url: matched.siteUrl,
            account_id: matched.accountId,
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        warnings.push(
          `Search Console auto-link skipped due to GSC/OAuth error (${errMsg}); continuing with Rank Tracker and AI Visibility setup.`,
        )
        gscResult = {
          enabled: true,
          status: 'error',
          site_url: null,
          account_id: null,
        }
      }
    }
  }

  // Step 3: Manual Rank Tracker (get_rank_tracker -> create_rank_tracker -> optional keywords + cost estimate)
  let rankResult: OpenSeoInitResult['rank_tracker'] = {
    status: 'would_create',
    tracker_id: null,
    schedule_interval: 'manual',
    devices: 'desktop',
    serp_depth: 40,
    keywords_requested: keywords.length,
    keywords_added: 0,
    cost_estimate: null,
  }

  if (!openseoProjectId) {
    plannedActions.push(
      `create_rank_tracker(domain="${domain}", locationCode=${locationCode}, languageCode="${languageCode}", devices="desktop", serpDepth=40, scheduleInterval="manual")`,
    )
    if (keywords.length > 0) {
      plannedActions.push(`add_rank_tracking_keywords(${keywords.length} keywords)`)
      plannedActions.push('estimate_rank_tracker_cost')
    }
  } else {
    const trackerListRes = await callOpenSeoTool(
      cfg,
      'get_rank_tracker',
      { projectId: openseoProjectId },
      fetchImpl,
    )

    // Strictly filter to active trackers matching target domain (never fall back to unrelated domains)
    const activeSameDomainTrackers = filterActiveDomainRankTrackers(trackerListRes, domain)

    const normTrackerDomain = (rec: Record<string, unknown>): string =>
      typeof rec.domain === 'string' && rec.domain.trim()
        ? normalizeDomainHost(rec.domain).replace(/^www\./, '')
        : ''
    const normTrackerLang = (rec: Record<string, unknown>): string =>
      typeof rec.languageCode === 'string' ? rec.languageCode.trim().toLowerCase() : ''

    const matchingTracker =
      activeSameDomainTrackers.find((rec) => {
        const tDomain = normTrackerDomain(rec)
        const tLoc = toFiniteNum(rec.locationCode)
        const tLang = normTrackerLang(rec)
        return tDomain === domain && tLoc === locationCode && tLang === languageCode
      }) ??
      activeSameDomainTrackers.find((rec) => {
        const tDomain = normTrackerDomain(rec)
        const tLoc = toFiniteNum(rec.locationCode)
        const tLang = normTrackerLang(rec)
        return (
          tDomain === domain &&
          (tLoc === null || tLoc === locationCode) &&
          (!tLang || tLang === languageCode)
        )
      }) ??
      activeSameDomainTrackers.find((rec) => {
        const tDomain = normTrackerDomain(rec)
        const tLoc = toFiniteNum(rec.locationCode)
        const tLang = normTrackerLang(rec)
        return (
          tDomain === '' &&
          (tLoc === null || tLoc === locationCode) &&
          (!tLang || tLang === languageCode)
        )
      }) ??
      null

    const existingRec = matchingTracker
    let trackerId =
      typeof existingRec?.id === 'string'
        ? existingRec.id
        : typeof existingRec?.trackerId === 'string'
          ? existingRec.trackerId
          : null
    let trackerSchedule =
      typeof existingRec?.scheduleInterval === 'string' ? existingRec.scheduleInterval : 'manual'
    let trackerDevices = typeof existingRec?.devices === 'string' ? existingRec.devices : 'desktop'
    let trackerDepth = toFiniteNum(existingRec?.serpDepth) ?? 40

    if (trackerId) {
      rankResult.status = 'existing'
      rankResult.tracker_id = trackerId
      rankResult.schedule_interval = trackerSchedule
      rankResult.devices = trackerDevices
      rankResult.serp_depth = trackerDepth
    } else if (dryRun) {
      rankResult.status = 'would_create'
      plannedActions.push(
        `create_rank_tracker(domain="${domain}", locationCode=${locationCode}, languageCode="${languageCode}", devices="desktop", serpDepth=40, scheduleInterval="manual")`,
      )
    } else {
      const createdTrackerRes = await callOpenSeoTool(
        cfg,
        'create_rank_tracker',
        {
          projectId: openseoProjectId,
          domain,
          locationCode,
          languageCode,
          devices: 'desktop',
          serpDepth: 40,
          scheduleInterval: 'manual',
        },
        fetchImpl,
      )
      const cfgObj = asObj(createdTrackerRes.config) ?? asObj(createdTrackerRes.data)
      trackerId =
        typeof createdTrackerRes.trackerId === 'string'
          ? createdTrackerRes.trackerId
          : typeof cfgObj?.id === 'string'
            ? cfgObj.id
            : typeof createdTrackerRes.id === 'string'
              ? createdTrackerRes.id
              : null
      if (!trackerId) {
        throw new CliExecutionError({
          code: 'OPENSEO_CREATE_RANK_TRACKER_FAILED',
          category: 'network',
          reason: `OpenSEO create_rank_tracker did not return a trackerId for "${domain}".`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }
      trackerSchedule =
        typeof cfgObj?.scheduleInterval === 'string' ? cfgObj.scheduleInterval : 'manual'
      trackerDevices = typeof cfgObj?.devices === 'string' ? cfgObj.devices : 'desktop'
      trackerDepth = toFiniteNum(cfgObj?.serpDepth) ?? 40
      rankResult.status = 'created'
      rankResult.tracker_id = trackerId
      rankResult.schedule_interval = trackerSchedule
      rankResult.devices = trackerDevices
      rankResult.serp_depth = trackerDepth
      executedActions.push(`create_rank_tracker(${trackerId})`)
    }

    let scheduledTrackerEstCredits: number | null = null
    let scheduledTrackerEstUsd: number | null = null

    if (keywords.length > 0) {
      if (dryRun) {
        plannedActions.push(`add_rank_tracking_keywords(${keywords.length} keywords)`)
        if (trackerId) {
          const estRes = await callOpenSeoTool(
            cfg,
            'estimate_rank_tracker_cost',
            { projectId: openseoProjectId, trackerId, additionalKeywords: keywords },
            fetchImpl,
          ).catch(() => null)
          if (estRes) {
            rankResult.cost_estimate = parseRankCostEstimate(estRes)
            const schedObj = asObj(estRes.scheduledEstimate)
            scheduledTrackerEstCredits =
              toFiniteNum(schedObj?.costCredits) ?? rankResult.cost_estimate.cost_credits
            scheduledTrackerEstUsd =
              toFiniteNum(schedObj?.costUsd) ?? rankResult.cost_estimate.cost_usd
          }
        } else {
          plannedActions.push('estimate_rank_tracker_cost')
        }
      } else if (trackerId) {
        let maxSchedCredits: number | undefined
        if (trackerSchedule.toLowerCase() !== 'manual') {
          const preEst = await callOpenSeoTool(
            cfg,
            'estimate_rank_tracker_cost',
            { projectId: openseoProjectId, trackerId, additionalKeywords: keywords },
            fetchImpl,
          ).catch(() => null)
          const schedObj = asObj(preEst?.scheduledEstimate)
          const schedData = asObj(preEst?.data)
          const schedCredits = toFiniteNum(
            schedObj?.costCredits ?? schedData?.costCredits ?? preEst?.costCredits,
          )
          const schedUsd = toFiniteNum(
            schedObj?.costUsd ?? schedData?.costUsd ?? preEst?.costUsd,
          )
          if (schedCredits !== null && schedCredits > 0) {
            maxSchedCredits = Math.ceil(schedCredits)
            scheduledTrackerEstCredits = schedCredits
          }
          if (schedUsd !== null) {
            scheduledTrackerEstUsd = schedUsd
          }
        }
        const addRes = await callOpenSeoTool(
          cfg,
          'add_rank_tracking_keywords',
          {
            projectId: openseoProjectId,
            trackerId,
            keywords,
            ...(maxSchedCredits ? { maxEstimatedScheduledCheckCredits: maxSchedCredits } : {}),
          },
          fetchImpl,
        )
        if (addRes.status === 'error') {
          throw new CliExecutionError({
            code: 'OPENSEO_ADD_KEYWORDS_FAILED',
            category: 'network',
            reason: String(addRes.message ?? 'OpenSEO add_rank_tracking_keywords failed.'),
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
        const addedCount = toFiniteNum(addRes.added) ?? keywords.length
        rankResult.keywords_added = addedCount
        executedActions.push(`add_rank_tracking_keywords(added=${addedCount})`)

        const estRes = await callOpenSeoTool(
          cfg,
          'estimate_rank_tracker_cost',
          { projectId: openseoProjectId, trackerId },
          fetchImpl,
        )
        rankResult.cost_estimate = parseRankCostEstimate(estRes)
        if (scheduledTrackerEstCredits === null) {
          scheduledTrackerEstCredits = rankResult.cost_estimate.cost_credits
        }
        if (scheduledTrackerEstUsd === null) {
          scheduledTrackerEstUsd = rankResult.cost_estimate.cost_usd
        }
      }
    } else if (rankResult.status === 'existing' && trackerId && trackerSchedule.toLowerCase() !== 'manual') {
      const estRes = await callOpenSeoTool(
        cfg,
        'estimate_rank_tracker_cost',
        { projectId: openseoProjectId, trackerId },
        fetchImpl,
      ).catch(() => null)
      if (estRes) {
        const parsedEst = parseRankCostEstimate(estRes)
        const schedObj = asObj(estRes.scheduledEstimate)
        scheduledTrackerEstCredits = toFiniteNum(schedObj?.costCredits) ?? parsedEst.cost_credits
        scheduledTrackerEstUsd = toFiniteNum(schedObj?.costUsd) ?? parsedEst.cost_usd
      }
    }

    if (rankResult.status === 'existing' && trackerId && trackerSchedule.toLowerCase() !== 'manual') {
      const creditDetail =
        scheduledTrackerEstCredits !== null
          ? ` (estimated recurring cost: ~${scheduledTrackerEstCredits} credits${scheduledTrackerEstUsd !== null ? ` / $${scheduledTrackerEstUsd.toFixed(4)}` : ''} per ${trackerSchedule} run)`
          : ''
      warnings.push(
        `Reusing existing scheduled Rank Tracker "${trackerId}" (scheduleInterval="${trackerSchedule}")${creditDetail}. Switch to scheduleInterval="manual" in OpenSEO if recurring paid rank checks are unintended.`,
      )
    }
  }

  // Step 4: Cost-safe AI Visibility Tracker (ONLY if --prompts provided)
  const aiResult: OpenSeoInitResult['ai_visibility'] = {
    status: 'skipped_no_prompts',
    engines,
    prompt_count: prompts.length,
    created_prompts: 0,
    updated_prompts: 0,
    skipped_prompts: 0,
    schedule_enabled: enableSchedule,
    schedule_interval: 'weekly',
    baseline_run_id: null,
    cost_estimate: null,
  }

  if (prompts.length > 0) {
    const expensiveEngines = engines.filter((e) => e === 'claude' || e === 'perplexity')
    if (expensiveEngines.length > 0) {
      if (enableSchedule) {
        warnings.push(
          `HIGH COST ALERT: --enable-schedule is active with high-cost AI Visibility engine(s) (${expensiveEngines.join(', ')}). Recurring weekly billing can reach ~$5.37/mo (60x higher than the cost-safe 3-engine default ${DEFAULT_AI_VISIBILITY_ENGINES.join(',')} at ~$0.09/mo).`,
        )
      } else {
        warnings.push(
          `Requested AI Visibility engines include high-cost model(s) (${expensiveEngines.join(', ')}). Default cost-safe 3 engines (${DEFAULT_AI_VISIBILITY_ENGINES.join(',')}) cost ~$0.09/mo vs ~$5.37/mo for 5-engine Claude/Perplexity.`,
        )
      }
    }

    if (dryRun) {
      aiResult.status = 'would_configure'
      plannedActions.push(
        `save_ai_visibility_tracker(prompts=${prompts.length}, engines=[${engines.join(',')}], locationCode=${locationCode}, languageCode="${languageCode}")`,
      )
      plannedActions.push(
        `set_ai_visibility_schedule(enabled=${String(enableSchedule)}, scheduleInterval="weekly")`,
      )
      plannedActions.push('estimate_ai_visibility_cost(scheduleInterval="weekly")')

      if (openseoProjectId) {
        const estRes = await callOpenSeoTool(
          cfg,
          'estimate_ai_visibility_cost',
          {
            projectId: openseoProjectId,
            scheduleInterval: 'weekly',
            patch: {
              engines,
              locationCode,
              languageCode,
              prompts,
            },
          },
          fetchImpl,
        ).catch(() => null)
        if (estRes && estRes.status !== 'error') {
          aiResult.cost_estimate = parseAiCostEstimate(estRes)
        }
      }
    } else if (openseoProjectId) {
      const saveRes = await callOpenSeoTool(
        cfg,
        'save_ai_visibility_tracker',
        {
          projectId: openseoProjectId,
          engines,
          locationCode,
          languageCode,
          prompts: prompts.map((p) => ({
            text: p.text,
            ...(p.topic ? { topic: p.topic } : {}),
            ...(typeof p.paused === 'boolean' ? { paused: p.paused } : {}),
          })),
        },
        fetchImpl,
      )
      if (saveRes.status === 'error') {
        throw new CliExecutionError({
          code: 'OPENSEO_AI_VISIBILITY_SAVE_FAILED',
          category: 'network',
          reason: String(saveRes.message ?? 'OpenSEO save_ai_visibility_tracker failed.'),
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }
      const saveData = asObj(saveRes.data) ?? saveRes
      aiResult.created_prompts = toFiniteNum(saveData.created) ?? prompts.length
      aiResult.updated_prompts = toFiniteNum(saveData.updated) ?? 0
      aiResult.skipped_prompts = toFiniteNum(saveData.skipped) ?? 0
      executedActions.push(
        `save_ai_visibility_tracker(engines=[${engines.join(',')}], created=${aiResult.created_prompts})`,
      )

      // CRITICAL COST GUARD: save_ai_visibility_tracker auto-enables weekly paid checks on new trackers.
      // Always invoke set_ai_visibility_schedule immediately so schedule stays paused unless --enable-schedule=true.
      const buildScheduleError = (errMsg: string): CliExecutionError => {
        if (!enableSchedule) {
          return new CliExecutionError({
            code: 'OPENSEO_AI_VISIBILITY_SCHEDULE_FAILED',
            category: 'network',
            reason: `Saved AI Visibility tracker for OpenSEO project "${openseoProjectId}", but failed to pause its weekly schedule: ${errMsg}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            hint: `URGENT: Weekly paid AI Visibility billing may remain active on OpenSEO project "${openseoProjectId}" until paused! Immediately call set_ai_visibility_schedule(projectId="${openseoProjectId}", enabled=false) or pause the tracker in OpenSEO.`,
            data: {
              openseo_project_id: openseoProjectId,
              schedule_enabled_intended: false,
              schedule_pause_failed: true,
            },
          })
        }
        return new CliExecutionError({
          code: 'OPENSEO_AI_VISIBILITY_SCHEDULE_FAILED',
          category: 'network',
          reason: `OpenSEO set_ai_visibility_schedule failed for project "${openseoProjectId}": ${errMsg}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          hint: `Inspect AI Visibility schedule state on OpenSEO project "${openseoProjectId}" before retrying.`,
          data: {
            openseo_project_id: openseoProjectId,
            schedule_enabled_intended: true,
          },
        })
      }

      let schedRes: Record<string, unknown>
      try {
        schedRes = await callOpenSeoTool(
          cfg,
          'set_ai_visibility_schedule',
          {
            projectId: openseoProjectId,
            enabled: enableSchedule,
            scheduleInterval: 'weekly',
          },
          fetchImpl,
        )
      } catch (err) {
        throw buildScheduleError(err instanceof Error ? err.message : String(err))
      }
      if (schedRes.status === 'error') {
        throw buildScheduleError(
          String(schedRes.message ?? 'OpenSEO set_ai_visibility_schedule failed.'),
        )
      }
      executedActions.push(
        `set_ai_visibility_schedule(enabled=${String(enableSchedule)}, scheduleInterval="weekly")`,
      )

      if (enableSchedule) {
        const schedData = asObj(schedRes.data)
        const runRaw = schedData?.run ?? schedRes.run
        const runObj = asObj(runRaw)
        const baselineRunId =
          typeof runObj?.id === 'string'
            ? runObj.id
            : typeof runObj?.runId === 'string'
              ? runObj.runId
              : typeof runRaw === 'string' && runRaw.trim()
                ? runRaw.trim()
                : typeof schedData?.runId === 'string'
                  ? schedData.runId
                  : typeof schedRes.runId === 'string'
                    ? schedRes.runId
                    : null
        aiResult.baseline_run_id = baselineRunId
        if (baselineRunId) {
          warnings.push(
            `Enabling the weekly AI Visibility schedule immediately triggered paid baseline run "${baselineRunId}". Avoid calling \`aisaaskit growth openseo run\` right away to prevent duplicate paid runs.`,
          )
        }
      }

      const estRes = await callOpenSeoTool(
        cfg,
        'estimate_ai_visibility_cost',
        { projectId: openseoProjectId, scheduleInterval: 'weekly' },
        fetchImpl,
      )
      if (estRes.status === 'error') {
        warnings.push(
          `estimate_ai_visibility_cost returned error: ${String(estRes.message ?? 'unknown')}`,
        )
      } else {
        aiResult.cost_estimate = parseAiCostEstimate(estRes)
      }
      aiResult.status = 'configured'
    }
  }

  const shellQuoteArg = (val: string): string =>
    /^[A-Za-z0-9_./:@,=-]+$/.test(val) ? val : `'${val.replace(/'/g, `'\\''`)}'`

  const buildDryRunNextCommand = (): string => {
    const parts: string[] = ['aisaaskit growth openseo init']
    if (input.projectId) {
      parts.push(`--project ${shellQuoteArg(input.projectId)}`)
    }
    parts.push(`--domain ${shellQuoteArg(domain)}`)
    if (input.name?.trim()) {
      parts.push(`--name ${shellQuoteArg(input.name.trim())}`)
    }
    if (input.locationCode !== undefined) {
      parts.push(`--location ${locationCode}`)
    }
    if (input.languageCode?.trim()) {
      parts.push(`--lang ${shellQuoteArg(languageCode)}`)
    }
    if (keywords.length > 0) {
      parts.push(`--keywords ${shellQuoteArg(keywords.join(','))}`)
    }
    if (prompts.length > 0) {
      const serializedPrompts = JSON.stringify(
        prompts.map((p) => (p.topic || typeof p.paused === 'boolean' ? p : p.text)),
      )
      parts.push(`--prompts ${shellQuoteArg(serializedPrompts)}`)
    }
    if (input.engines && input.engines.length > 0) {
      parts.push(`--engines ${shellQuoteArg(engines.join(','))}`)
    }
    if (input.linkGsc === false) {
      parts.push('--link-gsc=false')
    } else if (input.linkGsc === true) {
      parts.push('--link-gsc')
    }
    if (enableSchedule) {
      parts.push('--enable-schedule')
    }
    parts.push(`--env ${env} --json`)
    return parts.join(' ')
  }

  const targetFlag = input.projectId ? `--project ${shellQuoteArg(input.projectId)}` : `--domain ${shellQuoteArg(domain)}`
  const nextCommand = dryRun
    ? buildDryRunNextCommand()
    : prompts.length > 0 && !enableSchedule
      ? `aisaaskit growth openseo run ${targetFlag} --env ${env} --dry-run --json`
      : null

  return {
    project_id: input.projectId ?? null,
    domain,
    brand_name: brandName,
    openseo_project_id: openseoProjectId,
    env,
    location_code: locationCode,
    language_code: languageCode,
    dry_run: dryRun,
    status: dryRun ? 'dry_run_preview' : 'initialized',
    credential_source: cfg.source,
    project: {
      status: projectStatus,
      openseo_project_id: openseoProjectId,
      name: brandName,
      domain,
    },
    gsc: gscResult,
    rank_tracker: rankResult,
    ai_visibility: aiResult,
    planned_actions: plannedActions,
    executed_actions: executedActions,
    warnings,
    next_command: nextCommand,
  }
}

export const GROWTH_OPENSEO_INIT_SPEC: CommandSpec = {
  id: 'growth.openseo.init',
  path: ['growth', 'openseo', 'init'],
  summary:
    'Idempotently initialize an OpenSEO project, GSC property link, manual Rank Tracker, and cost-safe 3-engine AI Visibility tracker (schedule paused by default)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (e.g. my-app)' },
      domain: {
        type: 'string',
        description: 'Target root domain (e.g. my-app.com); auto-resolved from linked app if omitted',
      },
      name: {
        type: 'string',
        description: 'Brand / OpenSEO project name (defaults to --project or domain)',
      },
      location: {
        type: 'integer',
        minimum: 1,
        default: DEFAULT_OPENSEO_LOCATION_CODE,
        description: 'DataForSEO location code (default: 2840 = United States)',
      },
      lang: {
        type: 'string',
        default: DEFAULT_OPENSEO_LANGUAGE_CODE,
        description: 'Language code (default: en)',
      },
      keywords: {
        type: 'string',
        description: 'Optional comma-separated keywords to add to the manual Rank Tracker',
      },
      prompts: {
        type: 'string',
        description:
          'Optional AI Visibility prompts as JSON array (strings or {text,topic} objects) or comma-separated list; skipped when omitted',
      },
      engines: {
        type: 'string',
        default: DEFAULT_AI_VISIBILITY_ENGINES.join(','),
        description:
          'Comma-separated AI Visibility engines (default: chatgpt,gemini,google_ai_overview — cost-safe 3 engines ~$0.09/mo; never defaults to expensive 5-engine Claude/Perplexity)',
      },
      'link-gsc': {
        type: 'boolean',
        default: true,
        description:
          'Link matching verified Google Search Console property (sc-domain:<domain> or https://<domain>/) in OpenSEO (default: true; pass --link-gsc=false to skip)',
      },
      'enable-schedule': {
        type: 'boolean',
        default: false,
        description:
          'Keep AI Visibility weekly paid schedule enabled after save_ai_visibility_tracker (default: false — explicitly pauses schedule so paid checks never start silently)',
      },
      'dry-run': {
        type: 'boolean',
        description:
          'Read-only inspection of existing OpenSEO project and trackers; returns planned actions with zero OpenSEO write calls',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description:
          'Required target environment (`--env production|sandbox`) for Console Vault credential lookup',
      },
      url: { type: 'string', description: 'Override AISaaS Console URL' },
      token: { type: 'string', description: 'Override AISaaS Console token' },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow http:// Console URL for local testing',
      },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: ['string', 'null'] },
      domain: { type: 'string' },
      brand_name: { type: 'string' },
      openseo_project_id: { type: ['string', 'null'] },
      env: { type: 'string', enum: ['sandbox', 'production'] },
      location_code: { type: 'integer' },
      language_code: { type: 'string' },
      dry_run: { type: 'boolean' },
      status: { type: 'string' },
      credential_source: { type: 'string' },
      project: { type: 'object' },
      gsc: { type: 'object' },
      rank_tracker: { type: 'object' },
      ai_visibility: { type: 'object' },
      planned_actions: { type: 'array' },
      executed_actions: { type: 'array' },
      warnings: { type: 'array' },
      next_command: { type: ['string', 'null'] },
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
    'Bootstrapping a newly launched site into OpenSEO with idempotent project creation, GSC property binding, manual Rank Tracker, and cost-safe 3-engine AI Visibility setup',
    'Preventing OpenSEO save_ai_visibility_tracker from silently enabling expensive 5-engine weekly paid checks',
  ],
  avoidWhen: [
    'Triggering an on-demand paid AI Visibility or Rank check on an already initialized project (use `aisaaskit growth openseo run` instead)',
  ],
  examples: [
    'aisaaskit growth openseo init --project my-app --domain my-app.com --env production --dry-run --json',
    'aisaaskit growth openseo init --project my-app --domain my-app.com --name "My App" --keywords "kw one,kw two" --prompts "best tool for X,X alternative" --env production --json',
    'aisaaskit growth openseo init --project my-app --domain my-app.com --prompts "best tool for X" --engines chatgpt,gemini,google_ai_overview --enable-schedule --env production --json',
  ],
}

export function registerOpenSeoInitCommands(registry: CommandRegistry): void {
  registry.register(
    GROWTH_OPENSEO_INIT_SPEC,
    async (ctx: CommandContext) => {
      const rawEnv = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
      if (rawEnv !== 'sandbox' && rawEnv !== 'production') {
        throw new CliExecutionError({
          code: 'INVALID_FLAG_VALUE',
          category: 'args',
          reason: `Invalid --env "${rawEnv}". Expected "sandbox" or "production".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env: ConsoleTargetEnv = rawEnv
      const projectId = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim() || undefined
      const domain = getStringFlag(ctx.flags, 'domain')?.trim() || undefined

      if (!projectId && !domain) {
        throw new CliExecutionError({
          code: 'MISSING_TARGET',
          category: 'args',
          reason: 'Required `--project <id>` or `--domain <domain>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit growth openseo init --project my-app --domain my-app.com --env production --dry-run --json',
        })
      }

      const name = getStringFlag(ctx.flags, 'name')?.trim() || undefined
      const locationCode =
        ctx.flags.location !== undefined
          ? parsePositiveIntFlag(ctx.flags.location, DEFAULT_OPENSEO_LOCATION_CODE)
          : undefined
      const languageCode = getStringFlag(ctx.flags, 'lang')?.trim() || undefined
      const keywords = parseCsvFlag(ctx.flags.keywords)
      const prompts = parseOpenSeoPromptsFlag(ctx.flags.prompts)
      const enginesRaw = parseCsvFlag(ctx.flags.engines)
      const linkGsc =
        ctx.flags['link-gsc'] === undefined ? undefined : getBooleanFlag(ctx.flags, 'link-gsc')
      const enableSchedule =
        ctx.flags['enable-schedule'] === undefined
          ? undefined
          : getBooleanFlag(ctx.flags, 'enable-schedule')
      const dryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))

      const result = await executeOpenSeoInit({
        projectId,
        domain,
        name,
        locationCode,
        languageCode,
        keywords: keywords.length > 0 ? keywords : undefined,
        prompts: prompts.length > 0 ? prompts : undefined,
        engines: enginesRaw.length > 0 ? enginesRaw : undefined,
        linkGsc,
        enableSchedule,
        dryRun,
        env,
        consoleOpts: {
          url: getStringFlag(ctx.flags, 'url'),
          token: getStringFlag(ctx.flags, 'token'),
          allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
        },
      })

      const notices: string[] = [...result.warnings]
      if (result.dry_run) {
        notices.unshift(
          `Dry-run preview: ${result.planned_actions.length} planned OpenSEO action(s), 0 remote write calls made.`,
        )
      }

      return okResult(GROWTH_OPENSEO_INIT_SPEC.id, result, {
        verdict: 'passed',
        notices: notices.length > 0 ? notices : undefined,
      })
    },
    { service: 'growth', owner: 'builtin' },
  )
}
