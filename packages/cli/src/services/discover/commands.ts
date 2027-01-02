import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { type CommandSpec, type ExitCode, EXIT_CODES } from '@aisaaskit/contracts'
import { getStringFlag, getBooleanFlag, getArrayFlag } from '../../core/argv.js'
import type { ResolveConsoleConnectionOptions } from '../../core/console-client.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry } from '../../core/registry.js'
import {
  DEFAULT_SPY_BATCH_CONCURRENCY,
  MAX_SPY_BATCH_CONCURRENCY,
  type KeywordMetrics,
  type PortfolioRemoteSnapshot,
  type PortfolioSoftConflict,
} from './types.js'
import { slugifySeed, hyphenSlug, runWithConcurrency } from './shared.js'
import {
  runGoogleSuggest,
  generateCandidateDomainsFromSeed,
  checkDomainAvailability,
} from './domain.js'
import { runPainMining } from './pain.js'
import {
  collectExistingPortfolioSlugs,
  checkTrademarks,
  evaluateNiches,
  fetchPortfolioRemoteSnapshot,
  checkPortfolioCollisions,
  detectSerpCompetitorSoftConflicts,
} from './portfolio.js'
import {
  parseDiscoverKeywordsInput,
  lookupKeywordsWithCache,
  probeSerpWithCache,
  detectFreeIncumbentKillers,
} from './serp.js'
import { parseSpyUrlsFlag, runCompetitorSpy, runCompetitorSpyBatch } from './spy.js'
import { fetchDataForSeoTrends } from './trends.js'
import {
  computeOpportunityScoreBreakdown,
  evaluateCommercialKillGates,
  evaluateProductDemandDecision,
  COMMERCIAL_VERDICT_SORT_RANK,
  OPPORTUNITY_VERDICT_SORT_RANK,
  isStrongSoftConflict,
} from './scoring.js'
import {
  buildUpworkAndActionDorkQueries,
  buildUs4KeywordKdSummary,
  classifyDeliveryFit,
  registerDiscoverDualFlywheelCommands,
} from './dual-flywheel.js'
import {
  DISCOVER_SMOKE_TEST_VERIFY_SPEC,
  handleDiscoverSmokeTestVerify,
} from './preheat-verify.js'

const MAX_BATCH_BRIEF_SEEDS = 10

const BRIEF_BATCH_CONCURRENCY = 5

const DISCOVER_SUGGEST_SPEC: CommandSpec = {
  id: 'discover.suggest',
  path: ['discover', 'suggest'],
  summary: 'Expand real-time long-tail keyword ideas via Google Autocomplete (zero-cost)',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Seed keyword to expand' },
      expand: { type: 'boolean', description: 'Expand with modifier prefixes/suffixes (free, best, online, generator, checker, how to)' },
      lang: { type: 'string', description: 'Language code (default: en)' },
      country: { type: 'string', description: 'Country code (default: us)' },
    },
    required: ['query'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      count: { type: 'number' },
      suggestions: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Capturing real-time long-tail search intent and emerging terms before full keyword research'],
  avoidWhen: [],
  examples: ['aisaaskit discover suggest --query "faq schema generator" --expand'],
}

const DISCOVER_PAIN_SPEC: CommandSpec = {
  id: 'discover.pain',
  path: ['discover', 'pain'],
  summary: 'Mine real user pain points and OSS demand from Hacker News, GitHub, and Reddit (zero-cost)',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Topic or problem space to search' },
      limit: { type: 'number', description: 'Max items per source (1..20, default: 8)' },
      'timeout-ms': { type: 'number', description: 'Per-source HTTP timeout in milliseconds (default: 4000)' },
      'upwork-dorks': {
        type: 'boolean',
        description:
          'Include Upwork dork queries and recurring-pain action-keyword templates (manual reconciliation, every Monday, change fields myself, handover) plus delivery_fit classification',
      },
    },
    required: ['query'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      total: { type: 'number' },
      filtered_irrelevant_count: { type: 'number' },
      filtered_noise_count: { type: 'number' },
      signals: { type: 'array' },
      upwork_dorks: { type: 'array' },
      action_keyword_templates: { type: 'array' },
      delivery_fit: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Validating real developer/user pain points and open-source demand for a new tool or AI SaaS idea'],
  avoidWhen: [],
  examples: ['aisaaskit discover pain --query "llms.txt generator" --limit 6'],
}

const DISCOVER_DOMAIN_SPEC: CommandSpec = {
  id: 'discover.domain',
  path: ['discover', 'domain'],
  summary: 'Check domain availability via RDAP + DNS fallback (zero-cost)',
  inputSchema: {
    type: 'object',
    properties: {
      names: { type: 'string', description: 'Comma-separated domain names (e.g. a.com,b.app)' },
      seed: { type: 'string', description: 'Auto-generate candidate domains from a keyword seed' },
      'available-only': { type: 'boolean', description: 'Return only domains verified as available' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total_checked: { type: 'number' },
      checked_count: { type: 'number' },
      available_count: { type: 'number' },
      available_only: { type: 'boolean' },
      domains: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking exact-match or brandable domain availability before scaffolding a new site'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover domain --seed "faq schema"',
    'aisaaskit discover domain --names "a.com,b.app" --available-only --json',
  ],
}

const DISCOVER_SPY_SPEC: CommandSpec = {
  id: 'discover.spy',
  path: ['discover', 'spy'],
  summary: 'Inspect one or multiple competitor sites (--urls batch mode) for monetization (AdSense/Paddle/Stripe), ads.txt, tech stack, and GEO/SEO posture',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Competitor URL (https://...); repeatable for batch mode' },
      urls: {
        type: 'string',
        description:
          'Comma-, whitespace-, or newline-separated list of competitor URLs to spy concurrently (max 10 unique URLs)',
      },
      concurrency: {
        type: 'number',
        description: 'Concurrent fetches in batch mode (default: 3, max: 5)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      http_status: { type: 'number' },
      blocked_by_waf: { type: 'boolean' },
      waf_provider: { type: ['string', 'null'] },
      waf_reason: { type: ['string', 'null'] },
      unverified: { type: 'boolean' },
      monetization: { type: 'array' },
      monetization_tier: { type: 'string' },
      free_utility_threat: { type: 'boolean' },
      pricing_signals: { type: ['object', 'null'] },
      tech_stack: { type: 'array' },
      seo_geo: { type: ['object', 'null'] },
      batch: { type: 'boolean' },
      total: { type: 'number' },
      succeeded: { type: 'number' },
      failed: { type: 'number' },
      results: { type: 'array' },
      comparison: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying how top-ranking competitors monetize and finding SEO/GEO weaknesses to beat them'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover spy --url https://my-app.com',
    'aisaaskit discover spy --urls https://a.com,https://b.com,https://c.com --concurrency 3 --json',
  ],
}

const DISCOVER_KEYWORDS_SPEC: CommandSpec = {
  id: 'discover.keywords',
  path: ['discover', 'keywords'],
  summary:
    'Batch-fetch keyword Volume, KD, CPC, competition, and intent via BYOK OpenSEO MCP (0 cr) or Platform-Managed Console proxy (--managed: 1 cr / batch <= 25 keywords). Alias: `discover keyword-metrics`',
  inputSchema: {
    type: 'object',
    properties: {
      queries: {
        type: 'string',
        description: 'Comma- or newline-separated keywords to query (BYOK OpenSEO up to 700/call at 0 cr; --managed Console proxy at 1 cr / batch <= 25 keywords)',
      },
      file: {
        type: 'string',
        description: 'Path to a newline- or comma-separated keyword file (blank lines and # comments ignored)',
      },
      location: { type: 'number', description: 'OpenSEO location code (default: 2840 for US)' },
      lang: { type: 'string', description: 'OpenSEO language code (default: en)' },
      managed: {
        type: 'boolean',
        description: 'Use Console Platform-Managed keyword-metrics proxy (1 cr / batch <= 25 keywords) instead of BYOK OpenSEO MCP (0 cr)',
      },
      'cache-dir': {
        type: 'string',
        description: 'Optional directory override for keyword metrics disk cache (defaults to ~/.config/aisaas/cache/keywords)',
      },
      'cache-ttl-hours': { type: 'number', description: 'Cache TTL in hours (default: 24)' },
      'timeout-ms': { type: 'number', description: 'HTTP timeout in ms (default: 15000)' },
      offline: { type: 'boolean', description: 'Read cache only without live network fetch' },
      'no-cache': { type: 'boolean', description: 'Bypass disk cache read and force fresh OpenSEO fetch' },
      'dry-run': { type: 'boolean', description: 'Zero-credit cost preview showing BYOK (0 cr) vs Platform-Managed (1 cr / batch <= 25 keywords) estimate & wallet balance' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      billing_mode: { type: 'string' },
      location_code: { type: 'number' },
      language_code: { type: 'string' },
      total: { type: 'number' },
      fetched_count: { type: 'number' },
      cache_hit_count: { type: 'number' },
      missing_count: { type: 'number' },
      mcp_calls: { type: 'number' },
      elapsed_ms: { type: 'number' },
      degraded: { type: 'boolean' },
      degrade_reason: { type: 'string' },
      cost_estimate: { type: 'object' },
      keywords: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Batch-checking Volume, KD, CPC, competition, and intent via BYOK OpenSEO (0 cr) or Platform-Managed Console proxy (--managed, 1 cr / batch <= 25 keywords)',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit discover keywords --queries "csv validator,json formatter,email cleaner" --json',
    'aisaaskit discover keywords --queries "csv validator,json formatter" --managed --dry-run --json',
    'aisaaskit discover keywords --file ./keywords.txt --location 2840 --lang en --json',
  ],
}

const DISCOVER_SERP_SPEC: CommandSpec = {
  id: 'discover.serp',
  path: ['discover', 'serp'],
  summary: 'Probe page-1 SERP competitor composition with disk caching and offline/timeout degradation',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query to probe' },
      'cache-dir': {
        type: 'string',
        description: 'Optional directory override for SERP disk cache (defaults to ~/.config/aisaas/cache/serp)',
      },
      'cache-ttl-hours': { type: 'number', description: 'Cache TTL in hours (default: 24)' },
      'timeout-ms': { type: 'number', description: 'HTTP timeout in ms (default: 6000)' },
      offline: { type: 'boolean', description: 'Read cache only without live network fetch' },
      'no-cache': { type: 'boolean', description: 'Bypass disk cache read and force fresh SERP probe' },
    },
    required: ['query'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      cache_hit: { type: 'boolean' },
      degraded: { type: 'boolean' },
      serp_degraded: { type: 'boolean' },
      serp_degradation_reason: { type: 'string' },
      results: { type: 'array' },
      serp_weakness_score: { type: 'number' },
      free_incumbent_killers: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Probing whether page-1 SERPs are held by weak UGC/blogs or strong EMDs (zero-cost)'],
  avoidWhen: [],
  examples: ['aisaaskit discover serp --query "hitori solver"'],
}

const DISCOVER_BRIEF_SPEC: CommandSpec = {
  id: 'discover.brief',
  path: ['discover', 'brief'],
  summary: 'Run end-to-end zero-cost new-site discovery (trademark gate + suggestions + pain + domains + portfolio collision check; supports batch --seeds ranking)',
  inputSchema: {
    type: 'object',
    properties: {
      seed: { type: 'string', description: 'Target niche or core keyword seed' },
      seeds: {
        type: 'string',
        description:
          'Comma-separated list of candidate niche seeds to evaluate concurrently and rank side-by-side (e.g. "dmarc analyzer,pdf accessibility checker,llms txt generator")',
      },
      'site-type': { type: 'string', enum: ['tool', 'ai_tool', 'game_portal'], description: 'Planned site archetype (default: tool)' },
      competitor: { type: 'string', description: 'Optional top competitor URL to spy on' },
      'exclude-dir': { type: 'string', description: 'Optional local site repo to scan for overlapping tools/games' },
      'cache-dir': {
        type: 'string',
        description: 'Optional directory override for SERP disk cache (defaults to ~/.config/aisaas/cache/serp)',
      },
      'cache-ttl-hours': { type: 'number', description: 'SERP cache TTL in hours (default: 24)' },
      offline: { type: 'boolean', description: 'Read SERP cache only without live SERP network fetch' },
      'no-cache': { type: 'boolean', description: 'Bypass SERP disk cache read and force fresh SERP probe' },
      trends: {
        type: 'boolean',
        description: 'Fetch 5-year Google Trends evergreen/pulse curve via DataForSEO when configured',
      },
      'upwork-dorks': {
        type: 'boolean',
        description:
          'Include Upwork dorks and recurring-pain action-keyword templates (manual reconciliation, every Monday, change fields myself, handover)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string' },
      site_type: { type: 'string' },
      count: { type: 'number' },
      seed: { type: 'string' },
      opportunity_score: { type: 'number' },
      score_breakdown: { type: 'object' },
      delivery_fit: { type: 'object' },
      us_4_keyword_kd_summary: { type: 'object' },
      upwork_dorks: { type: 'array' },
      action_keyword_templates: { type: 'array' },
      filtered_irrelevant_count: { type: 'number' },
      filtered_noise_count: { type: 'number' },
      serp_weakness_score: { type: 'number' },
      serp_degraded: { type: 'boolean' },
      serp_degradation_reason: { type: 'string' },
      trends_evergreen: { type: 'object' },
      recommendation: { type: 'string' },
      research_status: { type: 'string', enum: ['completed', 'incomplete'] },
      opportunity_verdict: {
        type: 'string',
        enum: ['proceed', 'validate_first', 'watch', 'merge_into_existing', 'stop'],
      },
      evidence_strength: {
        type: 'string',
        enum: ['strong', 'moderate', 'weak', 'insufficient'],
      },
      missing_evidence: { type: 'array' },
      decision_reasons: { type: 'array' },
      next_action: { type: 'object' },
      validation_profile: { type: 'object' },
      commercial_viability: { type: 'object' },
      trademark_clean: { type: 'boolean' },
      trademark_hits: { type: 'array' },
      recommended_slug: { type: 'string' },
      suggested_domain: { type: ['string', 'null'] },
      longtail_count: { type: 'number' },
      pain_signal_count: { type: 'number' },
      keyword_metrics: { type: 'object' },
      portfolio_checked: { type: 'boolean' },
      portfolio_unverified: { type: 'boolean' },
      portfolio_conflicts: { type: 'array' },
      soft_conflicts: { type: 'array' },
      warnings: { type: 'array' },
      available_domains: { type: 'array' },
      niche_evaluation: { type: 'object' },
      next_openseo_prompt: { type: 'string' },
      next_init_command: { type: 'string' },
      top_suggestions: { type: 'array' },
      top_pain_signals: { type: 'array' },
      top_serp_results: { type: 'array' },
      domain_checks: { type: 'array' },
      competitor_spy: { type: 'object' },
      ranked: { type: 'array' },
      results: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Evaluating one or multiple brand-new site ideas before running `aisaaskit project init`'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover brief --seed "llms txt generator" --site-type tool',
    'aisaaskit discover brief --seeds "dmarc analyzer,pdf accessibility checker,llms txt generator" --site-type tool --json',
  ],
}

function parsePositiveNumberFlag(
  raw: string | undefined,
  flagName: string,
  opts?: { integer?: boolean },
): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid --${flagName} "${raw}". Expected a positive ${opts?.integer ? 'integer' : 'number'}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n <= 0 || (opts?.integer && !Number.isInteger(n))) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid --${flagName} "${raw}". Expected a positive ${opts?.integer ? 'integer' : 'number'}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return n
}

function dedupeDomainsCaseInsensitive(domains: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const d of domains) {
    const clean = d.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function resolveBatchSpyFailureExitCode(
  results: ReadonlyArray<{ error: string | null; data: { blocked_by_waf?: boolean } | null }>,
): { exitCode: ExitCode; code: string; hint?: string; verdict?: 'inconclusive' } {
  const allBlockedByWaf =
    results.length > 0 && results.every((r) => r.data?.blocked_by_waf === true)
  if (allBlockedByWaf) {
    return {
      exitCode: EXIT_CODES.FORBIDDEN,
      code: 'DISCOVER_SPY_WAF_BLOCKED',
      hint: 'Inspect WAF-blocked targets in a real browser instead of trusting challenge HTML.',
      verdict: 'inconclusive',
    }
  }
  const errors = results.map((r) => (r.error ?? '').toLowerCase())
  const allUnsafeOrInvalidUrl =
    errors.length > 0 &&
    errors.every((e) => e.includes('invalid public url') || e.includes('private, loopback') || e.includes('unsupported url protocol'))
  if (allUnsafeOrInvalidUrl) {
    return { exitCode: EXIT_CODES.INVALID_ARGS, code: 'DISCOVER_SPY_BATCH_ALL_FAILED' }
  }
  const allForbidden =
    errors.length > 0 &&
    errors.every((e) => /\b(?:401|403|forbidden|unauthorized)\b/.test(e))
  if (allForbidden) {
    return { exitCode: EXIT_CODES.FORBIDDEN, code: 'DISCOVER_SPY_BATCH_ALL_FAILED' }
  }
  const hasTimeout = errors.some((e) => /timeout|timed?\s*out|etimedout|aborted|abort/i.test(e))
  if (hasTimeout) {
    return { exitCode: EXIT_CODES.TIMEOUT, code: 'DISCOVER_SPY_BATCH_ALL_FAILED' }
  }
  return { exitCode: EXIT_CODES.EXECUTION_FAILED, code: 'DISCOVER_SPY_BATCH_ALL_FAILED' }
}

function resolveMultiWordQuery(
  primaryFlag: string | undefined,
  positionals: readonly string[],
): string {
  const parts: string[] = []
  if (primaryFlag && primaryFlag.trim().length > 0) parts.push(primaryFlag.trim())
  for (const p of positionals) {
    if (p.trim().length > 0) parts.push(p.trim())
  }
  return parts.join(' ').trim()
}

export function registerDiscoverService(registry: CommandRegistry): void {
  registry.registerService('discover', 'builtin')

  registry.register(
    DISCOVER_SUGGEST_SPEC,
    async (ctx) => {
      const query = resolveMultiWordQuery(getStringFlag(ctx.flags, 'query'), ctx.positionals)
      if (!query) {
        throw new CliExecutionError({
          code: 'MISSING_QUERY',
          category: 'args',
          reason: 'Required --query <seed> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const expand = getBooleanFlag(ctx.flags, 'expand')
      const lang = getStringFlag(ctx.flags, 'lang') ?? 'en'
      const country = getStringFlag(ctx.flags, 'country') ?? 'us'
      const data = await runGoogleSuggest(query, { expand, lang, country })
      return okResult(DISCOVER_SUGGEST_SPEC.id, data, {
        notices: data.errors.length > 0 ? [`Some suggestion queries failed: ${data.errors.join('; ')}`] : [],
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_PAIN_SPEC,
    async (ctx) => {
      const query = resolveMultiWordQuery(getStringFlag(ctx.flags, 'query'), ctx.positionals)
      if (!query) {
        throw new CliExecutionError({
          code: 'MISSING_QUERY',
          category: 'args',
          reason: 'Required --query <topic> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const limitRaw = getStringFlag(ctx.flags, 'limit')
      const limit = parsePositiveNumberFlag(limitRaw, 'limit', { integer: true }) ?? 8
      const timeoutRaw = getStringFlag(ctx.flags, 'timeout-ms') ?? getStringFlag(ctx.flags, 'timeoutMs')
      const parsedTimeout = parsePositiveNumberFlag(timeoutRaw, 'timeout-ms')
      const includeUpworkDorks = getBooleanFlag(ctx.flags, 'upwork-dorks')
      const data = await runPainMining(query, {
        limit,
        ...(parsedTimeout !== undefined ? { timeoutMs: parsedTimeout } : {}),
        consoleOpts: { flags: ctx.flags },
      })
      if (!includeUpworkDorks) {
        return okResult(DISCOVER_PAIN_SPEC.id, data)
      }
      const dorks = buildUpworkAndActionDorkQueries(query)
      const deliveryFit = classifyDeliveryFit({
        seed: query,
        painTitles: data.signals.map((s) => s.title),
      })
      return okResult(DISCOVER_PAIN_SPEC.id, {
        ...data,
        upwork_dorks: dorks.upwork_dorks,
        action_keyword_templates: dorks.action_keyword_templates,
        delivery_fit: deliveryFit,
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_DOMAIN_SPEC,
    async (ctx) => {
      const namesRaw = getStringFlag(ctx.flags, 'names')
      const seedFlag = getStringFlag(ctx.flags, 'seed')
      const positionalTokens = ctx.positionals
        .flatMap((p) => p.split(','))
        .map((s) => s.trim())
        .filter(Boolean)
      const positionalsLookLikeDomains =
        !seedFlag &&
        positionalTokens.length > 0 &&
        positionalTokens.every((t) => /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(t))
      const seedRaw = seedFlag ?? ctx.positionals.join(' ').trim()
      let candidateDomains: string[] = []
      if (namesRaw) {
        candidateDomains = dedupeDomainsCaseInsensitive(namesRaw.split(','))
      } else if (positionalsLookLikeDomains) {
        candidateDomains = dedupeDomainsCaseInsensitive(positionalTokens)
      } else if (seedRaw) {
        candidateDomains = dedupeDomainsCaseInsensitive(generateCandidateDomainsFromSeed(seedRaw))
      }
      if (candidateDomains.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_DOMAIN_INPUT',
          category: 'args',
          reason: 'Provide --names <a.com,b.app> or --seed "<keyword>".',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const availableOnly =
        getBooleanFlag(ctx.flags, 'available-only') || getBooleanFlag(ctx.flags, 'availableOnly')
      const allDomains = await checkDomainAvailability(candidateDomains)
      const availableEntries = allDomains.filter((d) => d.status === 'available')
      const available = availableEntries.map((d) => d.domain)
      const domains = availableOnly ? availableEntries : allDomains
      return okResult(DISCOVER_DOMAIN_SPEC.id, {
        total_checked: allDomains.length,
        checked_count: allDomains.length,
        available_count: available.length,
        available_only: availableOnly,
        available_domains: available,
        domains,
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_SPY_SPEC,
    async (ctx) => {
      const rawUrlsFlags = getArrayFlag(ctx.flags, 'urls')
      const rawUrlFlags = getArrayFlag(ctx.flags, 'url')
      const hasUrlsFlag = rawUrlsFlags.length > 0

      const collectedUrls: string[] = [
        ...parseSpyUrlsFlag(rawUrlsFlags),
        ...rawUrlFlags.map((u) => u.trim()).filter(Boolean),
      ]
      if (collectedUrls.length === 0) {
        for (const pos of ctx.positionals) {
          const trimmed = pos.trim()
          if (trimmed) collectedUrls.push(trimmed)
        }
      }

      if (collectedUrls.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_URL',
          category: 'args',
          reason: 'Required --url <https://...> or --urls <u1,u2,...> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const isBatchMode =
        hasUrlsFlag ||
        rawUrlFlags.length > 1 ||
        (rawUrlFlags.length === 0 && ctx.positionals.length > 1)

      if (!isBatchMode) {
        const report = await runCompetitorSpy(collectedUrls[0])
        if (report.blocked_by_waf) {
          throw new CliExecutionError({
            code: 'DISCOVER_SPY_WAF_BLOCKED',
            category: 'network',
            reason: `Target ${report.url} was blocked by WAF (${report.waf_provider ?? 'unknown'}, HTTP ${report.http_status}) — SEO/GEO signals are unverified.`,
            exitCode: EXIT_CODES.FORBIDDEN,
            retryable: true,
            hint: 'Inspect the target in a real browser or via a non-blocked endpoint instead of trusting WAF challenge HTML.',
            data: report,
            verdict: 'inconclusive',
          })
        }
        return okResult(DISCOVER_SPY_SPEC.id, report)
      }

      const concurrencyRaw = getStringFlag(ctx.flags, 'concurrency')
      let concurrency = DEFAULT_SPY_BATCH_CONCURRENCY
      if (concurrencyRaw !== undefined) {
        const parsedConc = Number(concurrencyRaw)
        if (!Number.isFinite(parsedConc) || parsedConc < 1) {
          throw new CliExecutionError({
            code: 'INVALID_CONCURRENCY',
            category: 'args',
            reason: `Invalid --concurrency "${concurrencyRaw}". Expected a positive integer (max ${MAX_SPY_BATCH_CONCURRENCY}).`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        concurrency = Math.min(Math.floor(parsedConc), MAX_SPY_BATCH_CONCURRENCY)
      }

      const batchReport = await runCompetitorSpyBatch(collectedUrls, { concurrency })
      if (batchReport.succeeded === 0) {
        const failureMeta = resolveBatchSpyFailureExitCode(batchReport.results)
        throw new CliExecutionError({
          code: failureMeta.code,
          category: failureMeta.exitCode === EXIT_CODES.INVALID_ARGS ? 'args' : 'network',
          reason: `All ${batchReport.total} competitor URL(s) failed: ${batchReport.results
            .map((r) => `${r.url} (${r.error ?? 'unknown error'})`)
            .join('; ')}`,
          exitCode: failureMeta.exitCode,
          retryable: failureMeta.exitCode !== EXIT_CODES.INVALID_ARGS,
          ...(failureMeta.hint ? { hint: failureMeta.hint } : {}),
          ...(failureMeta.verdict ? { verdict: failureMeta.verdict } : {}),
          data: batchReport,
        })
      }

      const notices = batchReport.results
        .filter((r) => !r.ok)
        .map((r) => `Batch spy failed for ${r.url}: ${r.error ?? 'unknown error'}`)

      return okResult(DISCOVER_SPY_SPEC.id, batchReport, { notices })
    },
    { service: 'discover', owner: 'builtin' },
  )

  const handleDiscoverKeywords = async (
    ctx: Parameters<Parameters<CommandRegistry['register']>[1]>[0],
    commandId: string,
    aliasUsed: boolean,
  ) => {
    const queriesRaw = getStringFlag(ctx.flags, 'queries')
    const fileFlag = getStringFlag(ctx.flags, 'file')
    let resolvedFile: string | undefined
    if (fileFlag) {
      resolvedFile = resolve(ctx.cwd, fileFlag)
      if (!existsSync(resolvedFile)) {
        throw new CliExecutionError({
          code: 'FILE_NOT_FOUND',
          category: 'args',
          reason: `Keyword file not found: ${resolvedFile}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (statSync(resolvedFile).isDirectory()) {
        throw new CliExecutionError({
          code: 'INVALID_FLAG_VALUE',
          category: 'args',
          reason: `Keyword --file path is a directory, not a file: ${resolvedFile}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
    }
    const keywords = parseDiscoverKeywordsInput({
      queriesRaw,
      filePath: resolvedFile,
      positionals: ctx.positionals,
    })
    if (keywords.length === 0) {
      throw new CliExecutionError({
        code: 'MISSING_QUERIES',
        category: 'args',
        reason: 'Provide --queries "k1,k2,..." or --file <path> with at least one keyword.',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const locationRaw = getStringFlag(ctx.flags, 'location')
    const locationCode = parsePositiveNumberFlag(locationRaw, 'location', { integer: true })
    const langRaw = getStringFlag(ctx.flags, 'lang')
    const cacheDirFlag = getStringFlag(ctx.flags, 'cache-dir')
    const ttlRaw = getStringFlag(ctx.flags, 'cache-ttl-hours') ?? getStringFlag(ctx.flags, 'cacheTtlHours')
    const cacheTtlHours = parsePositiveNumberFlag(ttlRaw, 'cache-ttl-hours') ?? 24
    const timeoutRaw = getStringFlag(ctx.flags, 'timeout-ms') ?? getStringFlag(ctx.flags, 'timeoutMs')
    const timeoutMs = parsePositiveNumberFlag(timeoutRaw, 'timeout-ms') ?? 15_000
    const offline = getBooleanFlag(ctx.flags, 'offline')
    const noCache = getBooleanFlag(ctx.flags, 'no-cache') || getBooleanFlag(ctx.flags, 'noCache')
    const managed = getBooleanFlag(ctx.flags, 'managed')
    const dryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))

    const report = await lookupKeywordsWithCache({
      keywords,
      ...(locationCode !== undefined ? { locationCode } : {}),
      ...(langRaw ? { languageCode: langRaw } : {}),
      ...(cacheDirFlag ? { cacheDir: resolve(ctx.cwd, cacheDirFlag) } : {}),
      cacheTtlHours,
      timeoutMs,
      offline,
      noCache,
      dryRun,
      managed,
      consoleOpts: { flags: ctx.flags },
    })

    const notices: string[] = []
    if (aliasUsed) {
      notices.push('Alias `discover keyword-metrics` routed to `discover keywords`.')
    }
    if (report.cost_estimate && (managed || dryRun)) {
      notices.push(report.cost_estimate.summary)
    }
    let guidance:
      | {
          missing_byok_openseo: boolean
          options: string[]
        }
      | undefined
    if (report.degraded) {
      if (report.degrade_reason === 'missing_openseo_credentials') {
        guidance = {
          missing_byok_openseo: true,
          options: [
            'Option A (BYOK 0 cr): export OPENSEO_API_KEY=... and OPENSEO_BASE_URL=https://your-openseo-host, or store `openseo_api_key` in Console Vault via `aisaaskit console cred set --key openseo_api_key --value <key> --base-url https://your-openseo-host`.',
            'Option B (Platform-Managed, 1 cr / batch <= 25 keywords): re-run with `--managed` (preview cost first with `--managed --dry-run`).',
          ],
        }
        notices.push(
          'BYOK OpenSEO credentials (`OPENSEO_API_KEY` / `OPENSEO_BASE_URL` or Console Vault `openseo_api_key`) are not configured. Set BYOK env/Vault credentials for 0 cr lookups, or pass `--managed` for Console Platform-Managed keyword metrics (1 cr / batch <= 25 keywords; preview via `--managed --dry-run`).',
        )
      } else if (report.degrade_reason === 'missing_console_credentials') {
        notices.push(
          'Console credentials unavailable for Platform-Managed keyword lookup (`--managed`, 1 cr / batch <= 25 keywords). Run `aisaaskit console login` or configure BYOK OpenSEO credentials (`0 cr`).',
        )
      } else {
        notices.push(`Batch keyword lookup degraded (${report.degrade_reason ?? 'unknown'}).`)
      }
    }

    return okResult(
      commandId,
      {
        ...report,
        ...(aliasUsed ? { canonical_command: 'discover keywords' } : {}),
        ...(guidance ? { byok_setup_guidance: guidance } : {}),
      },
      { notices },
    )
  }

  registry.register(
    DISCOVER_KEYWORDS_SPEC,
    (ctx) => handleDiscoverKeywords(ctx, DISCOVER_KEYWORDS_SPEC.id, false),
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_SERP_SPEC,
    async (ctx) => {
      const query = resolveMultiWordQuery(getStringFlag(ctx.flags, 'query'), ctx.positionals)
      if (!query) {
        throw new CliExecutionError({
          code: 'MISSING_QUERY',
          category: 'args',
          reason: 'Required --query "<keyword>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const cacheDirFlag = getStringFlag(ctx.flags, 'cache-dir')
      const legacyDirFlag = getStringFlag(ctx.flags, 'dir')
      const ttlRaw = getStringFlag(ctx.flags, 'cache-ttl-hours') ?? getStringFlag(ctx.flags, 'cacheTtlHours')
      const cacheTtlHours = parsePositiveNumberFlag(ttlRaw, 'cache-ttl-hours') ?? 24
      const timeoutRaw = getStringFlag(ctx.flags, 'timeout-ms') ?? getStringFlag(ctx.flags, 'timeoutMs')
      const timeoutMs = parsePositiveNumberFlag(timeoutRaw, 'timeout-ms') ?? 6000
      const offline = getBooleanFlag(ctx.flags, 'offline')
      const noCache = getBooleanFlag(ctx.flags, 'no-cache') || getBooleanFlag(ctx.flags, 'noCache')
      const report = await probeSerpWithCache({
        query,
        ...(cacheDirFlag
          ? { cacheDir: resolve(ctx.cwd, cacheDirFlag) }
          : legacyDirFlag
            ? { dir: resolve(ctx.cwd, legacyDirFlag) }
            : {}),
        cacheTtlHours,
        timeoutMs,
        offline,
        noCache,
        dryRun: ctx.dryRun,
        consoleOpts: { flags: ctx.flags },
      })
      return okResult(DISCOVER_SERP_SPEC.id, report, {
        notices: report.degraded
          ? [report.warning ?? `SERP probe degraded (${report.degrade_reason ?? 'unknown'}); verify with OpenSEO MCP.`]
          : [],
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registry.register(
    DISCOVER_BRIEF_SPEC,
    async (ctx) => {
      const seedsRaw = getStringFlag(ctx.flags, 'seeds')
      const parsedSeeds: string[] = []
      let rawSeedCount = 0
      if (seedsRaw) {
        const seenSeeds = new Set<string>()
        for (const part of seedsRaw.split(',')) {
          const trimmed = part.trim()
          if (!trimmed) continue
          const key = trimmed.toLowerCase()
          if (seenSeeds.has(key)) continue
          seenSeeds.add(key)
          rawSeedCount++
          if (parsedSeeds.length < MAX_BATCH_BRIEF_SEEDS) {
            parsedSeeds.push(trimmed)
          }
        }
      }

      const singleSeed =
        parsedSeeds.length > 0
          ? ''
          : resolveMultiWordQuery(
              getStringFlag(ctx.flags, 'seed') ?? getStringFlag(ctx.flags, 'topic'),
              ctx.positionals,
            )

      if (parsedSeeds.length === 0 && !singleSeed) {
        throw new CliExecutionError({
          code: 'MISSING_SEED',
          category: 'args',
          reason: 'Required --seed "<keyword>" or --seeds "<seed1>,<seed2>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const siteType = getStringFlag(ctx.flags, 'site-type') ?? 'tool'
      const competitorUrl = getStringFlag(ctx.flags, 'competitor')
      const excludeDirRaw = getStringFlag(ctx.flags, 'exclude-dir') ?? getStringFlag(ctx.flags, 'excludeDir')
      let excludeDir: string | undefined
      if (excludeDirRaw !== undefined) {
        const resolvedExclude = resolve(ctx.cwd, excludeDirRaw)
        if (!excludeDirRaw.trim() || !existsSync(resolvedExclude)) {
          throw new CliExecutionError({
            code: 'EXCLUDE_DIR_NOT_FOUND',
            category: 'args',
            reason: `Excluded portfolio directory not found: ${resolvedExclude}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        if (!statSync(resolvedExclude).isDirectory()) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Excluded portfolio path is not a directory: ${resolvedExclude}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        excludeDir = resolvedExclude
      }

      const templateName: 'game-portal' | 'tool-first' = siteType === 'game_portal' ? 'game-portal' : 'tool-first'
      const localSlugs = collectExistingPortfolioSlugs(excludeDir)
      const cacheDirFlag = getStringFlag(ctx.flags, 'cache-dir')
      const cacheTtlRaw = getStringFlag(ctx.flags, 'cache-ttl-hours') ?? getStringFlag(ctx.flags, 'cacheTtlHours')
      const cacheTtlHours = parsePositiveNumberFlag(cacheTtlRaw, 'cache-ttl-hours')
      const offline = getBooleanFlag(ctx.flags, 'offline')
      const noCache = getBooleanFlag(ctx.flags, 'no-cache') || getBooleanFlag(ctx.flags, 'noCache')
      const trendsFlag = getBooleanFlag(ctx.flags, 'trends')
      const includeUpworkDorks = getBooleanFlag(ctx.flags, 'upwork-dorks')
      const serpDryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))
      const consoleOpts: ResolveConsoleConnectionOptions = { flags: ctx.flags }

      const evaluateSeedBrief = async (
        seed: string,
        opts?: {
          getRemoteSnapshot?: () => Promise<PortfolioRemoteSnapshot>
          applyCompetitorUrl?: boolean
        },
      ) => {
        const compact = slugifySeed(seed) || 'newtool'
        const recommendedSlug = hyphenSlug(seed) || 'new-tool'
        const recommendedBaseSlug = recommendedSlug.replace(/-solver$/, '')
        const trademarkHits = checkTrademarks(seed)
        const localOverlap =
          localSlugs.has(recommendedSlug) ||
          localSlugs.has(`${recommendedSlug}-solver`) ||
          (Boolean(recommendedBaseSlug) && localSlugs.has(recommendedBaseSlug))
        const nicheEvaluation = evaluateNiches({
          topic: seed,
          template: templateName,
          excludeDir,
          existingSlugs: localSlugs,
        })

        // Short-circuit immediately on trademark hits — skip expensive Suggest/Pain/Domain/Portfolio/SERP/Spy calls
        if (trademarkHits.length > 0) {
          const allConflicts = localOverlap ? [`local:${recommendedSlug}`] : []
          const scoreBreakdown = computeOpportunityScoreBreakdown({
            trademarkClean: false,
            portfolioConflictsCount: allConflicts.length,
            serpWeaknessScore: 0,
            serpDegraded: false,
            painSignals: [],
            suggestionsCount: 0,
            availableDomainsCount: 0,
            checkedDomainsCount: 0,
          })
          const commercialViability = evaluateCommercialKillGates({
            seed,
            siteType,
            serpResults: [],
            serpDegraded: false,
            serpWeaknessScore: 0,
            painSignals: [],
            suggestionsCount: 0,
            availableDomainsCount: 0,
            trademarkClean: false,
            portfolioConflicts: allConflicts,
            softConflicts: [],
            opportunityScore: 0,
          })
          const demandDecision = evaluateProductDemandDecision({
            seed,
            siteType,
            recommendedSlug,
            templateName,
            bestDomain: null,
            opportunityScore: 0,
            recommendation: 'blocked_trademark',
            commercialViability,
            trademarkClean: false,
            portfolioConflicts: allConflicts,
            serpDegraded: false,
            serpWeaknessScore: 0,
            suggestionsCount: 0,
            painSignals: [],
            availableDomainsCount: 0,
          })
          const warnings = [
            `Trademark redline hit (${trademarkHits.map((h) => h.term).join(', ')}); skipped network discovery probes.`,
          ]
          const nextInitCommand = `# STOP / NO-GO (TRADEMARK_CONFLICT) — resolve trademark conflict (${trademarkHits.map((h) => h.term).join(', ')}) instead of initializing a new site`
          const payload = {
            seed,
            site_type: siteType,
            opportunity_score: 0,
            score_breakdown: scoreBreakdown,
            delivery_fit: classifyDeliveryFit({ seed, siteType }),
            us_4_keyword_kd_summary: buildUs4KeywordKdSummary({ seed }),
            ...(includeUpworkDorks
              ? (() => {
                  const dorks = buildUpworkAndActionDorkQueries(seed)
                  return {
                    upwork_dorks: dorks.upwork_dorks,
                    action_keyword_templates: dorks.action_keyword_templates,
                  }
                })()
              : {}),
            recommendation: 'blocked_trademark' as const,
            research_status: demandDecision.research_status,
            opportunity_verdict: demandDecision.opportunity_verdict,
            evidence_strength: demandDecision.evidence_strength,
            missing_evidence: demandDecision.missing_evidence,
            decision_reasons: demandDecision.reasons,
            next_action: demandDecision.next_action,
            validation_profile: demandDecision.validation_profile,
            commercial_viability: commercialViability,
            trademark_clean: false,
            trademark_hits: trademarkHits,
            recommended_slug: recommendedSlug,
            suggested_domain: null,
            longtail_count: 0,
            pain_signal_count: 0,
            filtered_irrelevant_count: 0,
            filtered_noise_count: 0,
            serp_weakness_score: 0,
            serp_degraded: false,
            serp_degradation_reason: undefined as string | undefined,
            keyword_metrics: undefined as KeywordMetrics | undefined,
            warnings,
            available_domains: [] as string[],
            portfolio_checked: Boolean(excludeDir),
            portfolio_conflicts: allConflicts,
            soft_conflicts: [] as PortfolioSoftConflict[],
            niche_evaluation: nicheEvaluation,
            next_openseo_prompt: `Do not query or register trademarked brand "${seed}"; reframe around a generic problem keyword first.`,
            next_init_command: nextInitCommand,
            top_suggestions: [] as Array<{ keyword: string; source_query: string }>,
            top_pain_signals: [],
            top_serp_results: [],
            domain_checks: [],
          }
          return {
            payload,
            notices: [...warnings],
            warnings,
            verdict: demandDecision.envelope_verdict,
          }
        }

        const generatedDomains = generateCandidateDomainsFromSeed(seed)
        const candidateDomains =
          generatedDomains.length > 0
            ? generatedDomains
            : [`${compact.slice(0, 14)}.com`, `${compact.slice(0, 14)}kit.com`]

        const effectiveCompetitorUrl = opts?.applyCompetitorUrl !== false ? competitorUrl : undefined
        let competitorError: string | null = null

        const [suggest, pain, domains, portfolio, serp, competitor, trendsEvergreen] = await Promise.all([
          runGoogleSuggest(seed, { expand: true }),
          runPainMining(seed, { limit: 5, consoleOpts }),
          checkDomainAvailability(candidateDomains),
          (async () => {
            const remoteSnapshot = opts?.getRemoteSnapshot ? await opts.getRemoteSnapshot() : undefined
            return checkPortfolioCollisions(seed, fetch, {
              flags: ctx.flags,
              ...(remoteSnapshot ? { remoteSnapshot } : {}),
            })
          })(),
          probeSerpWithCache({
            query: seed,
            ...(cacheDirFlag ? { cacheDir: resolve(ctx.cwd, cacheDirFlag) } : {}),
            ...(cacheTtlHours !== undefined ? { cacheTtlHours } : {}),
            offline,
            noCache,
            dryRun: serpDryRun,
            consoleOpts,
          }),
          effectiveCompetitorUrl
            ? runCompetitorSpy(effectiveCompetitorUrl).catch((err) => {
                competitorError = err instanceof Error ? err.message : String(err)
                return null
              })
            : Promise.resolve(null),
          trendsFlag || (!offline && !serpDryRun)
            ? fetchDataForSeoTrends({
                query: seed,
                ...(cacheTtlHours !== undefined ? { cacheTtlHours } : {}),
                offline,
                noCache,
                dryRun: serpDryRun,
                consoleOpts,
              }).catch(() => null)
            : Promise.resolve(null),
        ])

        const availableDomains = domains.filter((d) => d.status === 'available').map((d) => d.domain)
        const bestDomain: string | null = availableDomains[0] ?? null
        const verifiedSearchVolume = serp.keyword_metrics?.search_volume
        const hasVerifiedVolume =
          typeof verifiedSearchVolume === 'number' && Number.isFinite(verifiedSearchVolume)
        const hasDemand =
          suggest.count >= 5 ||
          pain.total >= 3 ||
          (hasVerifiedVolume && verifiedSearchVolume! >= 300)
        const hasStrongSerpWeakness = !serp.degraded && serp.serp_weakness_score >= 65
        const serpHeavilySaturated = !serp.degraded && serp.results.length >= 5 && serp.serp_weakness_score <= 30
        const highKdSaturated =
          typeof serp.keyword_metrics?.keyword_difficulty === 'number' &&
          serp.keyword_metrics.keyword_difficulty >= 55
        const tinySearchVolume =
          typeof serp.keyword_metrics?.search_volume === 'number' &&
          serp.keyword_metrics.search_volume < 100
        const allConflicts = [
          ...portfolio.conflicts,
          ...(localOverlap ? [`local:${recommendedSlug}`] : []),
        ]
        const hasConflict = allConflicts.length > 0
        const serpCompetitorSoftConflicts = detectSerpCompetitorSoftConflicts(
          serp.results,
          portfolio.tracked_competitors ?? [],
        )
        const softConflicts: PortfolioSoftConflict[] = [...portfolio.soft_conflicts]
        for (const sc of serpCompetitorSoftConflicts) {
          const alreadyHas = softConflicts.some(
            (existing) =>
              existing.site === sc.site &&
              existing.source === sc.source &&
              existing.matched_terms.join(',') === sc.matched_terms.join(','),
          )
          if (!alreadyHas) softConflicts.push(sc)
        }
        softConflicts.sort(
          (a, b) => b.overlap_score - a.overlap_score || a.site.localeCompare(b.site) || a.source.localeCompare(b.source),
        )

        const hasStrongSoftConflict = softConflicts.some((sc) => isStrongSoftConflict(sc))

        const freeIncumbentKillers = serp.degraded
          ? detectFreeIncumbentKillers([])
          : (serp.free_incumbent_killers ?? detectFreeIncumbentKillers(serp.results))

        const scoreBreakdown = computeOpportunityScoreBreakdown({
          trademarkClean: trademarkHits.length === 0,
          portfolioConflictsCount: allConflicts.length,
          hasStrongSoftConflict,
          serpWeaknessScore: serp.serp_weakness_score,
          serpDegraded: serp.degraded,
          painSignals: pain.signals,
          filteredIrrelevantPainCount: pain.filtered_irrelevant_count,
          suggestionsCount: suggest.count,
          availableDomainsCount: availableDomains.length,
          checkedDomainsCount: domains.length,
          keywordMetrics: serp.keyword_metrics,
          freeKillerCount: serp.degraded ? 0 : freeIncumbentKillers.top5_free_killer_count,
        })
        const opportunityScore = scoreBreakdown.total

        const commercialViability = evaluateCommercialKillGates({
          seed,
          siteType,
          serpResults: serp.results,
          serpDegraded: serp.degraded,
          serpWeaknessScore: serp.serp_weakness_score,
          keywordMetrics: serp.keyword_metrics,
          painSignals: pain.signals,
          suggestionsCount: suggest.count,
          availableDomainsCount: availableDomains.length,
          trademarkClean: trademarkHits.length === 0,
          portfolioConflicts: allConflicts,
          softConflicts,
          portfolioUnverified: portfolio.portfolio_unverified,
          zeroRevenueProdSitesCount: portfolio.zero_revenue_prod_sites_count,
          competitorSpy: competitor,
          opportunityScore,
          trendsEvergreen,
        })

        let recommendation: 'go_verify_openseo' | 'watch' | 'caution_conflict' | 'blocked_trademark' = 'watch'
        if (trademarkHits.length > 0) {
          recommendation = 'blocked_trademark'
        } else if (hasConflict || commercialViability.commercial_verdict === 'merge_into_existing') {
          recommendation = 'caution_conflict'
        } else if (
          !portfolio.portfolio_unverified &&
          commercialViability.commercial_verdict === 'go' &&
          (hasDemand || hasStrongSerpWeakness) &&
          !serpHeavilySaturated &&
          !highKdSaturated &&
          !tinySearchVolume &&
          !freeIncumbentKillers.high_free_substitution_risk &&
          (opportunityScore >= 50 || hasStrongSerpWeakness) &&
          availableDomains.length > 0
        ) {
          recommendation = 'go_verify_openseo'
        }

        const painStatusEntries = Object.entries(pain.source_status ?? {})
        const failedPainSources = painStatusEntries.filter(
          ([, status]) => !/^ok\b/i.test(String(status ?? '').trim()),
        )
        const painDegraded =
          painStatusEntries.length >= 3 && failedPainSources.length === painStatusEntries.length
        const painDegradedSources = failedPainSources.map(([src, status]) => `${src}: ${status}`)

        const nextOpenseoPrompt = hasVerifiedVolume
          ? `OpenSEO keyword metrics already attached for "${seed}" (volume=${verifiedSearchVolume}/mo, KD=${serp.keyword_metrics?.keyword_difficulty ?? 'n/a'}, CPC=$${serp.keyword_metrics?.cpc_usd ?? 'n/a'}); validate top long-tails [${suggest.suggestions
              .slice(0, 5)
              .map((s) => `"${s.keyword}"`)
              .join(', ')}] and buyer willingness-to-pay before committing.`
          : `Call openseo research_keywords / get_keyword_metrics (US, en) for "${seed}" and top long-tails [${suggest.suggestions
              .slice(0, 5)
              .map((s) => `"${s.keyword}"`)
              .join(', ')}], plus get_serp_results for "${seed}" to verify KD <= 25 and weak top-10 pages.`

        const effectiveCompetitorForDecision =
          competitor ??
          (competitorError && effectiveCompetitorUrl
            ? { url: effectiveCompetitorUrl, unverified: true }
            : null)

        const demandDecision = evaluateProductDemandDecision({
          seed,
          siteType,
          recommendedSlug,
          templateName,
          bestDomain,
          opportunityScore,
          recommendation,
          commercialViability,
          trademarkClean: trademarkHits.length === 0,
          portfolioConflicts: allConflicts,
          portfolioUnverified: portfolio.portfolio_unverified,
          serpDegraded: serp.degraded,
          serpWeaknessScore: serp.serp_weakness_score,
          suggestionsCount: suggest.count,
          suggestErrors: suggest.errors,
          painSignals: pain.signals,
          painDegraded,
          painDegradedSources,
          keywordMetrics: serp.keyword_metrics,
          availableDomainsCount: availableDomains.length,
          competitorSpy: effectiveCompetitorForDecision,
        })

        // Keep niche_evaluation consistent with remote collisions and commercial/demand verdict
        const syncedNicheCandidates = nicheEvaluation.candidates.map((cand) => {
          const overlapsRemoteOrLocal = cand.overlaps_portfolio || hasConflict || hasStrongSoftConflict
          const reasons = [...cand.reasons]
          let verdict = cand.verdict
          let score = cand.score
          if (hasConflict || hasStrongSoftConflict) {
            if (!reasons.some((r) => /remote portfolio|fleet overlap/i.test(r))) {
              reasons.push(
                hasConflict
                  ? `Remote portfolio collision detected (${allConflicts.slice(0, 2).join(', ')})`
                  : `Strong fleet overlap with existing site (${commercialViability.merge_recommended_project ?? softConflicts[0]?.site ?? 'existing'})`,
              )
            }
          }
          if (demandDecision.opportunity_verdict === 'stop') {
            verdict = 'blocked'
            score = Math.min(score, opportunityScore)
            if (!reasons.some((r) => /commercial kill-gate|stop/i.test(r))) {
              reasons.push(
                `Blocked by commercial/demand decision (${commercialViability.kill_gate_failures
                  .filter((f) => f.severity === 'blocker')
                  .map((f) => f.code)
                  .join(', ') || 'stop'})`,
              )
            }
          } else if (
            demandDecision.opportunity_verdict === 'merge_into_existing' ||
            overlapsRemoteOrLocal
          ) {
            if (verdict === 'recommended') verdict = 'caution'
            score = Math.min(score, opportunityScore)
          }
          return {
            ...cand,
            score,
            overlaps_portfolio: overlapsRemoteOrLocal,
            verdict,
            reasons,
          }
        })
        const syncedNicheEvaluation = {
          ...nicheEvaluation,
          candidates: syncedNicheCandidates,
          recommended: syncedNicheCandidates.filter((c) => c.verdict === 'recommended'),
          overlaps: [
            ...new Set([
              ...nicheEvaluation.overlaps,
              ...(hasConflict ? [recommendedSlug] : []),
            ]),
          ].sort(),
        }

        const nextInitCommand =
          demandDecision.opportunity_verdict === 'proceed'
            ? bestDomain
              ? `aisaaskit project init ${recommendedSlug} --template ${templateName} --domain ${bestDomain}`
              : `aisaaskit project init ${recommendedSlug} --template ${templateName}`
            : demandDecision.opportunity_verdict === 'merge_into_existing'
              ? `# ${commercialViability.merge_recommendation ?? `MERGE_INTO:${demandDecision.next_action.merge_target ?? 'existing-site'}`} — incubate as /tools/${recommendedSlug} inside existing site "${demandDecision.next_action.merge_target ?? 'existing-site'}" (run \`aisaaskit project list --env production --json\`) instead of minting a standalone domain`
              : demandDecision.opportunity_verdict === 'stop'
                ? `# STOP / NO-GO (${
                    commercialViability.kill_gate_failures
                      .filter((f) => f.severity === 'blocker')
                      .map((f) => f.code)
                      .join(', ') || (trademarkHits.length > 0 ? 'TRADEMARK_CONFLICT' : 'blocked')
                  }) — resolve commercial kill-gate blockers instead of initializing a new site`
                : demandDecision.opportunity_verdict === 'validate_first'
                  ? `# VALIDATE_FIRST (${demandDecision.missing_evidence.join(', ') || 'buyer_wtp'}) — ${demandDecision.next_action.summary}`
                  : `# WATCH (${demandDecision.missing_evidence.join(', ') || commercialViability.kill_gate_failures.map((f) => f.code).join(', ') || 'insufficient_conviction'}) — ${demandDecision.next_action.summary}`

        const warnings: string[] = []
        if (serp.degraded) {
          warnings.push(
            serp.warning ??
              `SERP results degraded (${serp.degrade_reason ?? 'unverified'}); weakness score neutralized (${serp.serp_weakness_score}). Verify via OpenSEO MCP.`,
          )
        }
        if (highKdSaturated) {
          warnings.push(
            `OpenSEO reports high keyword difficulty (KD=${serp.keyword_metrics?.keyword_difficulty}) for "${seed}" — target lower-KD long-tail modifiers before committing.`,
          )
        }
        if (tinySearchVolume) {
          warnings.push(
            `OpenSEO reports very low monthly search volume (${serp.keyword_metrics?.search_volume}/mo) for "${seed}".`,
          )
        }
        if (pain.filtered_irrelevant_count > 0) {
          warnings.push(
            `Filtered ${pain.filtered_irrelevant_count} irrelevant HN/GitHub pain signal(s) that did not match core domain tokens for "${seed}".`,
          )
        }
        if (pain.filtered_noise_count > 0) {
          warnings.push(
            `Filtered ${pain.filtered_noise_count} noisy/oversized pain signal(s) (README dumps, URL walls, or off-topic titles) for "${seed}".`,
          )
        }
        if (failedPainSources.length > 0) {
          warnings.push(
            painDegraded
              ? `All pain mining sources failed/degraded (${painDegradedSources.join('; ')}); pain signals are unverified.`
              : `Some pain mining source(s) degraded (${painDegradedSources.join('; ')}).`,
          )
        }
        if (softConflicts.length > 0) {
          const summaryList = softConflicts
            .slice(0, 3)
            .map((sc) => `${sc.site} (${sc.source}: ${sc.matched_terms.slice(0, 2).join(', ')})`)
            .join('; ')
          warnings.push(
            `Cross-site semantic/competitor cannibalization risk (${softConflicts.length}): ${summaryList}. Review overlap before launching a separate site.`,
          )
        }

        if (competitorError && effectiveCompetitorUrl) {
          warnings.push(
            `Competitor spy for ${effectiveCompetitorUrl} failed (${competitorError}); competitor pricing signals are unverified.`,
          )
        } else if (competitor?.blocked_by_waf) {
          warnings.push(
            `Competitor spy for ${competitor.url} was blocked by WAF (${competitor.waf_provider ?? 'unknown'}, HTTP ${competitor.http_status}); SEO/GEO signals are unverified.`,
          )
        }
        if (portfolio.portfolio_unverified) {
          warnings.push(
            portfolio.error === 'not_authenticated'
              ? 'Portfolio collision check was skipped because Control Plane credentials are not configured (not_authenticated); portfolio_unverified=true. Run `aisaaskit whoami --env production --remote --json` or log in before proceeding.'
              : `Portfolio collision check against AISaaS Console failed (${portfolio.error ?? 'network error'}); portfolio_unverified=true.`,
          )
        }
        for (const failure of commercialViability.kill_gate_failures) {
          warnings.push(`[${failure.code}] ${failure.reason}`)
        }

        const notices: string[] = [
          hasVerifiedVolume
            ? `OpenSEO metrics verified for "${seed}" (volume=${verifiedSearchVolume}/mo, KD=${serp.keyword_metrics?.keyword_difficulty ?? 'n/a'}); validate buyer frequency and willingness-to-pay before committing to domain purchase.`
            : 'Combine this zero-cost brief with OpenSEO MCP (KD / Volume / CPC / SERP) before committing to domain purchase.',
          ...warnings,
        ]
        if (availableDomains.length === 0) {
          notices.push(
            'No available .com candidate domain found for this seed — brainstorm an alternate brandable name and run `aisaaskit discover domain --names ...` before passing --domain.',
          )
        }

        const deliveryFit = classifyDeliveryFit({
          seed,
          siteType,
          painTitles: pain.signals.map((s) => s.title),
        })
        const us4KeywordKdSummary = buildUs4KeywordKdSummary({
          seed,
          keywordMetrics: serp.keyword_metrics,
          suggestions: suggest.suggestions,
        })
        const dorkExtras = includeUpworkDorks
          ? (() => {
              const dorks = buildUpworkAndActionDorkQueries(seed)
              return {
                upwork_dorks: dorks.upwork_dorks,
                action_keyword_templates: dorks.action_keyword_templates,
              }
            })()
          : {}

        const payload = {
          seed,
          site_type: siteType,
          opportunity_score: opportunityScore,
          score_breakdown: scoreBreakdown,
          delivery_fit: deliveryFit,
          us_4_keyword_kd_summary: us4KeywordKdSummary,
          ...dorkExtras,
          recommendation,
          research_status: demandDecision.research_status,
          opportunity_verdict: demandDecision.opportunity_verdict,
          evidence_strength: demandDecision.evidence_strength,
          missing_evidence: demandDecision.missing_evidence,
          decision_reasons: demandDecision.reasons,
          next_action: demandDecision.next_action,
          validation_profile: demandDecision.validation_profile,
          commercial_viability: commercialViability,
          trademark_clean: trademarkHits.length === 0,
          trademark_hits: trademarkHits,
          recommended_slug: recommendedSlug,
          suggested_domain: bestDomain,
          longtail_count: suggest.count,
          pain_signal_count: pain.total,
          filtered_irrelevant_count: pain.filtered_irrelevant_count,
          filtered_noise_count: pain.filtered_noise_count,
          serp_weakness_score: serp.serp_weakness_score,
          serp_degraded: serp.degraded,
          ...(serp.degraded && serp.degrade_reason
            ? { serp_degradation_reason: serp.degrade_reason }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(serp.keyword_metrics ? { keyword_metrics: serp.keyword_metrics } : {}),
          ...(trendsEvergreen ? { trends_evergreen: trendsEvergreen } : {}),
          available_domains: availableDomains,
          portfolio_checked: portfolio.checked || Boolean(excludeDir),
          ...(portfolio.portfolio_unverified ? { portfolio_unverified: true } : {}),
          portfolio_conflicts: allConflicts,
          soft_conflicts: softConflicts,
          niche_evaluation: syncedNicheEvaluation,
          next_openseo_prompt: nextOpenseoPrompt,
          next_init_command: nextInitCommand,
          top_suggestions: suggest.suggestions.slice(0, 10),
          top_pain_signals: pain.signals.slice(0, 8),
          top_serp_results: serp.results.slice(0, 10),
          domain_checks: domains,
          ...(competitor ? { competitor_spy: competitor } : {}),
        }

        const verdict: 'passed' | 'inconclusive' | 'failed' = demandDecision.envelope_verdict

        return { payload, notices, warnings, verdict }
      }

      if (parsedSeeds.length > 0) {
        let sharedPortfolioSnapshotPromise: Promise<PortfolioRemoteSnapshot> | undefined
        const getSharedRemoteSnapshot = () => {
          if (!sharedPortfolioSnapshotPromise) {
            sharedPortfolioSnapshotPromise = fetchPortfolioRemoteSnapshot(fetch, { flags: ctx.flags })
            sharedPortfolioSnapshotPromise.catch(() => {})
          }
          return sharedPortfolioSnapshotPromise
        }
        const batchEntries = await runWithConcurrency(
          parsedSeeds,
          BRIEF_BATCH_CONCURRENCY,
          (seedItem) =>
            evaluateSeedBrief(seedItem, {
              getRemoteSnapshot: getSharedRemoteSnapshot,
              applyCompetitorUrl: false,
            }),
        )

        batchEntries.sort(
          (a, b) =>
            OPPORTUNITY_VERDICT_SORT_RANK[a.payload.opportunity_verdict] -
              OPPORTUNITY_VERDICT_SORT_RANK[b.payload.opportunity_verdict] ||
            COMMERCIAL_VERDICT_SORT_RANK[a.payload.commercial_viability.commercial_verdict] -
              COMMERCIAL_VERDICT_SORT_RANK[b.payload.commercial_viability.commercial_verdict] ||
            b.payload.opportunity_score - a.payload.opportunity_score ||
            b.payload.serp_weakness_score - a.payload.serp_weakness_score ||
            a.payload.seed.localeCompare(b.payload.seed),
        )

        const ranked = batchEntries.map((entry, idx) => ({
          rank: idx + 1,
          seed: entry.payload.seed,
          opportunity_score: entry.payload.opportunity_score,
          score_breakdown: entry.payload.score_breakdown,
          delivery_fit: entry.payload.delivery_fit.delivery_fit,
          us_4_keyword_kd_summary: entry.payload.us_4_keyword_kd_summary,
          recommendation: entry.payload.recommendation,
          research_status: entry.payload.research_status,
          opportunity_verdict: entry.payload.opportunity_verdict,
          evidence_strength: entry.payload.evidence_strength,
          next_action: entry.payload.next_action,
          commercial_verdict: entry.payload.commercial_viability.commercial_verdict,
          merge_recommended_project: entry.payload.commercial_viability.merge_recommended_project,
          kill_gate_failures: entry.payload.commercial_viability.kill_gate_failures,
          free_incumbent_killers: entry.payload.commercial_viability.free_incumbent_killers,
          trademark_clean: entry.payload.trademark_clean,
          portfolio_conflicts: entry.payload.portfolio_conflicts,
          soft_conflicts: entry.payload.soft_conflicts,
          serp_weakness_score: entry.payload.serp_weakness_score,
          serp_degraded: entry.payload.serp_degraded,
          ...(entry.payload.serp_degradation_reason
            ? { serp_degradation_reason: entry.payload.serp_degradation_reason }
            : {}),
          ...(entry.payload.keyword_metrics ? { keyword_metrics: entry.payload.keyword_metrics } : {}),
          pain_count: entry.payload.pain_signal_count,
          filtered_irrelevant_count: entry.payload.filtered_irrelevant_count,
          filtered_noise_count: entry.payload.filtered_noise_count,
          suggestions_count: entry.payload.longtail_count,
          available_domains_count: entry.payload.available_domains.length,
          top_available_domains: entry.payload.available_domains.slice(0, 3),
        }))

        const allHaveVerifiedMetrics =
          batchEntries.length > 0 &&
          batchEntries.every(
            (e) =>
              typeof e.payload.keyword_metrics?.search_volume === 'number' &&
              Number.isFinite(e.payload.keyword_metrics.search_volume),
          )
        const notices: string[] = [
          allHaveVerifiedMetrics
            ? 'OpenSEO metrics attached for all evaluated seeds; validate top-ranked buyer willingness-to-pay before committing to domain purchase.'
            : 'Combine top-ranked seeds with OpenSEO MCP (KD / Volume / CPC / SERP) before committing to domain purchase.',
        ]
        if (competitorUrl) {
          notices.push(
            `Skipped --competitor "${competitorUrl}" in batch --seeds mode (single competitor URL applies only to single --seed runs).`,
          )
        }
        for (const entry of batchEntries) {
          for (const w of entry.warnings) {
            notices.push(`[${entry.payload.seed}] ${w}`)
          }
        }
        if (rawSeedCount > MAX_BATCH_BRIEF_SEEDS) {
          notices.push(
            `Evaluated first ${MAX_BATCH_BRIEF_SEEDS} deduplicated seeds (received ${rawSeedCount}; capped at ${MAX_BATCH_BRIEF_SEEDS}).`,
          )
        }

        const hasProceedCandidate = batchEntries.some(
          (entry) => entry.payload.opportunity_verdict === 'proceed',
        )
        const hasPendingCandidate = batchEntries.some(
          (entry) =>
            entry.payload.opportunity_verdict === 'validate_first' ||
            entry.payload.opportunity_verdict === 'watch',
        )
        const batchVerdict: 'passed' | 'inconclusive' | 'failed' = hasProceedCandidate
          ? 'passed'
          : hasPendingCandidate
            ? 'inconclusive'
            : 'failed'
        return okResult(
          DISCOVER_BRIEF_SPEC.id,
          {
            mode: 'batch',
            site_type: siteType,
            count: batchEntries.length,
            ranked,
            results: batchEntries.map((entry) => entry.payload),
          },
          {
            verdict: batchVerdict,
            notices,
          },
        )
      }

      const single = await evaluateSeedBrief(singleSeed, { applyCompetitorUrl: true })
      return okResult(DISCOVER_BRIEF_SPEC.id, single.payload, {
        verdict: single.verdict,
        notices: single.notices,
      })
    },
    { service: 'discover', owner: 'builtin' },
  )

  registerDiscoverDualFlywheelCommands(registry)
  registry.register(
    DISCOVER_SMOKE_TEST_VERIFY_SPEC,
    (ctx) => handleDiscoverSmokeTestVerify(ctx),
    { service: 'discover', owner: 'builtin' },
  )
}
