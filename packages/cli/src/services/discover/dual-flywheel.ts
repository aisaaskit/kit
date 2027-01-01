import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleConnection,
} from '../../core/console-client.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../../core/registry.js'
import type { KeywordMetrics } from './types.js'

type ControlEnv = 'sandbox' | 'production'

export const ACTION_PAIN_KEYWORDS = [
  'manual reconciliation',
  'every Monday',
  'change fields myself',
  'handover',
] as const

export const SMOKE_TEST_STATUSES = [
  'draft',
  'active',
  'running',
  'passed',
  'failed',
  'archived',
] as const

export type SmokeTestStatus = (typeof SMOKE_TEST_STATUSES)[number]

export type DeliveryFitClass = 'zero_oauth' | 'light_api' | 'heavy_oauth' | 'heavy_scrape'

export interface DeliveryFitAssessment {
  delivery_fit: DeliveryFitClass
  score_tier: 'ideal' | 'acceptable' | 'caution' | 'avoid'
  reasons: string[]
  matched_signals: string[]
}

export interface UpworkActionDorkQuery {
  channel: 'upwork' | 'reddit' | 'hackernews' | 'google'
  action_keyword: string
  query: string
}

export interface Us4KeywordKdEntry {
  keyword: string
  search_volume: number | null
  keyword_difficulty: number | null
  cpc_usd: number | null
  measured: boolean
}

export interface Us4KeywordKdSummary {
  market: 'US'
  location_code: 2840
  language_code: 'en'
  target_keyword_count: 4
  measured_count: number
  avg_kd: number | null
  max_kd: number | null
  min_kd: number | null
  total_search_volume: number | null
  kd_gate_passed: boolean | null
  keywords: Us4KeywordKdEntry[]
}

export function buildUpworkAndActionDorkQueries(seed: string): {
  seed: string
  action_keywords: readonly string[]
  upwork_dorks: UpworkActionDorkQuery[]
  action_keyword_templates: string[]
} {
  const cleanSeed = seed.replace(/"/g, '').replace(/\s+/g, ' ').trim() || 'workflow'
  const upworkDorks: UpworkActionDorkQuery[] = [
    {
      channel: 'upwork',
      action_keyword: 'manual reconciliation',
      query: `site:upwork.com/freelance-jobs "${cleanSeed}" "manual reconciliation"`,
    },
    {
      channel: 'upwork',
      action_keyword: 'every Monday',
      query: `site:upwork.com/freelance-jobs "${cleanSeed}" "every Monday"`,
    },
    {
      channel: 'upwork',
      action_keyword: 'change fields myself',
      query: `site:upwork.com/freelance-jobs "${cleanSeed}" ("change fields myself" OR "edit fields myself")`,
    },
    {
      channel: 'upwork',
      action_keyword: 'handover',
      query: `site:upwork.com/freelance-jobs "${cleanSeed}" ("handover" OR "client handover")`,
    },
    {
      channel: 'reddit',
      action_keyword: 'manual reconciliation',
      query: `site:reddit.com "${cleanSeed}" ("manual reconciliation" OR "every Monday" OR "handover")`,
    },
    {
      channel: 'hackernews',
      action_keyword: 'change fields myself',
      query: `site:news.ycombinator.com "${cleanSeed}" ("manual reconciliation" OR "change fields myself" OR "every Monday")`,
    },
  ]

  const actionKeywordTemplates = ACTION_PAIN_KEYWORDS.map(
    (kw) => `"${cleanSeed}" "${kw}"`,
  )

  return {
    seed: cleanSeed,
    action_keywords: ACTION_PAIN_KEYWORDS,
    upwork_dorks: upworkDorks,
    action_keyword_templates: actionKeywordTemplates,
  }
}

const HEAVY_SCRAPE_RE =
  /\b(?:linkedin\s+scrap|instagram\s+scrap|tiktok\s+scrap|facebook\s+scrap|amazon\s+scrap|scrape\s+linkedin|web\s+scrap(?:er|ing)|headless\s+scrap|captcha\s+bypass|cloudflare\s+bypass|proxy\s+rotation|anti[- ]bot\s+bypass)\b/i

const HEAVY_OAUTH_RE =
  /\b(?:salesforce\s+(?:sync|integration|oauth|crm)|hubspot\s+(?:sync|integration|oauth)|quickbooks\s+(?:sync|integration|oauth)|xero\s+(?:sync|integration|oauth)|netsuite|sap\s+(?:erp|sync)|workday|jira\s+(?:two[- ]way|sync)|slack\s+bot|gmail\s+oauth|google\s+workspace\s+sync|shopify\s+admin\s+oauth|meta\s+ads\s+api|google\s+ads\s+api|two[- ]way\s+sync|bi[- ]?directional\s+sync|enterprise\s+sso)\b/i

const LIGHT_API_RE =
  /\b(?:dmarc|spf|dkim|dns\s+(?:check|lookup|record)|whois|ssl\s+(?:cert|check)|tls|http\s+header|robots\.txt|llms\.txt|sitemap|rss\s+feed|webhook|uptime|status\s+page|github\s+(?:repo|action|pr|issue)|public\s+api|feed\s+url)\b/i

const ZERO_OAUTH_RE =
  /\b(?:csv|json|xml|yaml|pdf|xlsx|excel|spreadsheet|reconciliation|validator|checker|generator|formatter|converter|calculator|parser|diff|audit|checklist|template|schema|invoice|receipt|compliance|manifest|handover|report|linter|cleaner|sanitizer)\b/i

export function classifyDeliveryFit(input: {
  seed: string
  siteType?: string
  painTitles?: readonly string[]
}): DeliveryFitAssessment {
  const combined = [input.seed, ...(input.painTitles ?? []).slice(0, 6)].join(' ')
  const matched: string[] = []

  const scrapeMatch = HEAVY_SCRAPE_RE.exec(combined)
  if (scrapeMatch) {
    matched.push(scrapeMatch[0].toLowerCase())
    return {
      delivery_fit: 'heavy_scrape',
      score_tier: 'avoid',
      reasons: [
        'Requires fragile anti-bot/headless scraping against protected platforms (high maintenance & ToS breakage risk).',
      ],
      matched_signals: matched,
    }
  }

  const heavyOauthMatch = HEAVY_OAUTH_RE.exec(combined)
  if (heavyOauthMatch) {
    matched.push(heavyOauthMatch[0].toLowerCase())
    return {
      delivery_fit: 'heavy_oauth',
      score_tier: 'caution',
      reasons: [
        'Requires multi-tenant OAuth app review, token refresh maintenance, or two-way SaaS write sync.',
      ],
      matched_signals: matched,
    }
  }

  const lightApiMatch = LIGHT_API_RE.exec(combined)
  if (lightApiMatch) {
    matched.push(lightApiMatch[0].toLowerCase())
    return {
      delivery_fit: 'light_api',
      score_tier: 'acceptable',
      reasons: [
        'Deliverable via stateless public HTTP/DNS/feed checks or single read-only API call with zero user OAuth friction.',
      ],
      matched_signals: matched,
    }
  }

  const zeroMatch = ZERO_OAUTH_RE.exec(combined)
  if (zeroMatch) {
    matched.push(zeroMatch[0].toLowerCase())
  }
  return {
    delivery_fit: 'zero_oauth',
    score_tier: 'ideal',
    reasons: [
      'Deliverable directly in browser/edge via file upload, paste, or structured form with zero third-party OAuth setup.',
    ],
    matched_signals: matched.length > 0 ? matched : ['stateless_web_tool'],
  }
}

export function buildUs4KeywordKdSummary(input: {
  seed: string
  keywordMetrics?: KeywordMetrics
  suggestions?: ReadonlyArray<{ keyword: string }>
}): Us4KeywordKdSummary {
  const cleanSeed = input.seed.replace(/\s+/g, ' ').trim()
  const candidates: string[] = []
  const seen = new Set<string>()
  const addCandidate = (kw: string) => {
    const trimmed = kw.replace(/\s+/g, ' ').trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(trimmed)
  }

  addCandidate(cleanSeed)
  for (const s of input.suggestions ?? []) {
    if (candidates.length >= 4) break
    addCandidate(s.keyword)
  }
  for (const suffix of ['tool', 'checker', 'template', 'free']) {
    if (candidates.length >= 4) break
    addCandidate(`${cleanSeed} ${suffix}`)
  }

  const selected = candidates.slice(0, 4)
  const km = input.keywordMetrics
  const seedKey = cleanSeed.toLowerCase()
  const hasSeedMetrics =
    Boolean(km) &&
    (typeof km?.keyword_difficulty === 'number' || typeof km?.search_volume === 'number')

  const entries: Us4KeywordKdEntry[] = selected.map((kw, idx) => {
    const isSeed = idx === 0 || kw.toLowerCase() === seedKey
    if (isSeed && hasSeedMetrics && km) {
      return {
        keyword: kw,
        search_volume:
          typeof km.search_volume === 'number' && Number.isFinite(km.search_volume)
            ? Math.trunc(km.search_volume)
            : null,
        keyword_difficulty:
          typeof km.keyword_difficulty === 'number' && Number.isFinite(km.keyword_difficulty)
            ? Number(km.keyword_difficulty.toFixed(1))
            : null,
        cpc_usd:
          typeof km.cpc_usd === 'number' && Number.isFinite(km.cpc_usd)
            ? Number(km.cpc_usd.toFixed(2))
            : null,
        measured: true,
      }
    }
    return {
      keyword: kw,
      search_volume: null,
      keyword_difficulty: null,
      cpc_usd: null,
      measured: false,
    }
  })

  const kdValues = entries
    .map((e) => e.keyword_difficulty)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  const volValues = entries
    .map((e) => e.search_volume)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))

  const avgKd =
    kdValues.length > 0
      ? Number((kdValues.reduce((a, b) => a + b, 0) / kdValues.length).toFixed(1))
      : null
  const maxKd = kdValues.length > 0 ? Math.max(...kdValues) : null
  const minKd = kdValues.length > 0 ? Math.min(...kdValues) : null
  const totalVol =
    volValues.length > 0 ? volValues.reduce((a, b) => a + b, 0) : null

  return {
    market: 'US',
    location_code: 2840,
    language_code: 'en',
    target_keyword_count: 4,
    measured_count: entries.filter((e) => e.measured).length,
    avg_kd: avgKd,
    max_kd: maxKd,
    min_kd: minKd,
    total_search_volume: totalVol,
    kd_gate_passed: avgKd !== null ? avgKd <= 25 : null,
    keywords: entries,
  }
}

const COMMON_CONTROL_FLAGS = {
  env: {
    type: 'string',
    enum: ['sandbox', 'production'],
    default: 'production',
    description: 'Target Control Plane environment (default: production)',
  },
  'console-env': {
    type: 'string',
    enum: ['sandbox', 'production'],
    description: 'Override which Console instance credentials to use',
  },
  url: { type: 'string', description: 'Override Console base URL' },
  token: { type: 'string', description: 'Override Console bearer token' },
} as const

function resolveControlEnv(ctx: CommandContext, fallback: ControlEnv = 'production'): ControlEnv {
  const raw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function resolveControlConn(
  ctx: CommandContext,
  env: ControlEnv,
  overrideFlags?: Record<string, unknown>,
): ConsoleConnection {
  const flags = (overrideFlags ?? ctx.flags) as CommandContext['flags']
  const consoleEnvRaw =
    getStringFlag(flags, 'console-env')?.trim() ??
    getStringFlag(flags, 'console_env')?.trim()
  const consoleEnv: ControlEnv | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  return resolveConsoleConnection({
    targetEnv: env,
    ...(consoleEnv ? { consoleEnv } : {}),
    flags,
    cwd: ctx.cwd,
    allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
    requireUrl: true,
    requireToken: true,
  })
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) ? n : undefined
}

function parseOptionalFloat(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const n = Number(raw.trim())
  return Number.isFinite(n) ? n : undefined
}

// --- 1. discover lead list|add|update ---

const DISCOVER_LEAD_LIST_SPEC: CommandSpec = {
  id: 'discover.lead.list',
  path: ['discover', 'lead', 'list'],
  summary: 'List dual-flywheel demand/outreach leads tracked in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID filter' },
      status: { type: 'string', description: 'Optional lead status filter (e.g. new, contacted, replied, converted, dismissed)' },
      'source-platform': { type: 'string', description: 'Optional source platform filter (e.g. reddit, hackernews, github, upwork, x)' },
      'post-type': { type: 'string', description: 'Optional post_type filter (e.g. question, switching_intent, pain_report)' },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 50, description: 'Max leads to return (default: 50)' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'integer' },
      leads: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting captured high-intent leads across discovery and community radar'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover lead list --status new --limit 25 --json',
    'aisaaskit discover lead list --project my-app --source-platform reddit --json',
  ],
}

const DISCOVER_LEAD_ADD_SPEC: CommandSpec = {
  id: 'discover.lead.add',
  path: ['discover', 'lead', 'add'],
  summary: 'Create a new high-intent demand or outreach lead in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional target project ID' },
      'source-platform': { type: 'string', description: 'Source platform (e.g. reddit, hackernews, github, upwork, x)' },
      'post-type': { type: 'string', description: 'Post classification (e.g. question, switching_intent, pain_report, discussion)' },
      'lead-url': { type: 'string', description: 'Thread, job post, or profile URL of the lead' },
      'console-url': { type: 'string', description: 'Optional Console base URL override when using --url for lead URL' },
      title: { type: 'string', description: 'Lead thread title or concise summary' },
      excerpt: { type: 'string', description: 'Pain quote or relevant excerpt' },
      'reply-draft': { type: 'string', description: 'Optional value-first reply draft (A4-gated)' },
      status: { type: 'string', description: 'Initial lead status (default: new)' },
      'intent-score': { type: 'integer', minimum: 0, maximum: 100, description: 'Optional 0-100 intent score' },
      notes: { type: 'string', description: 'Optional qualification notes' },
      ...COMMON_CONTROL_FLAGS,
    },
    required: ['source-platform', 'title'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      lead_id: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Logging a real buyer pain thread, Upwork request, or switching-intent lead into Console'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover lead add --source-platform reddit --post-type switching_intent --title "Manual Monday CSV reconciliation" --lead-url https://reddit.com/r/saas/comments/abc --json',
  ],
}

const DISCOVER_LEAD_UPDATE_SPEC: CommandSpec = {
  id: 'discover.lead.update',
  path: ['discover', 'lead', 'update'],
  summary: 'Update status, reply draft, or follow-up notes on an existing lead in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      'lead-id': { type: 'string', description: 'Lead ID to update (or pass as positional argument)' },
      status: { type: 'string', description: 'Updated lead status (e.g. new, contacted, replied, converted, wake_ready, dismissed)' },
      'reply-draft': { type: 'string', description: 'Updated reply draft' },
      'post-type': { type: 'string', description: 'Updated post_type classification' },
      'replied-url': { type: 'string', description: 'Published reply URL once posted' },
      notes: { type: 'string', description: 'Updated notes' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      lead_id: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Advancing a lead status after human outreach, reply, or conversion'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover lead update lead-123 --status replied --replied-url https://reddit.com/r/saas/comments/abc/1 --json',
  ],
}

const DISCOVER_LEAD_PRUNE_NOISE_SPEC: CommandSpec = {
  id: 'discover.lead.prune_noise',
  path: ['discover', 'lead', 'prune-noise'],
  summary: 'Prune low-signal or noisy opportunity seed leads in AISaaS Console (supports --dry-run preview and --min-score)',
  inputSchema: {
    type: 'object',
    properties: {
      'min-score': {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: 'Minimum intent/relevance score threshold below which leads are pruned',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      pruned_count: { type: 'integer' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Cleaning noisy, off-topic, or low-intent seed leads from Console before outreach or smoke tests'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover lead prune-noise --dry-run --min-score 40 --env production --json',
    'aisaaskit discover lead prune-noise --min-score 35 --env production --json',
  ],
}

const DISCOVER_LEAD_HARVEST_SPEC: CommandSpec = {
  id: 'discover.lead.harvest',
  path: ['discover', 'lead', 'harvest'],
  summary: 'Harvest fresh high-intent seed leads for active smoke tests from live community sources via AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID to restrict lead harvesting to a single project' },
      'limit-per-project': {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Maximum number of leads to harvest per active project/smoke test',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      harvested_count: { type: 'integer' },
      projects: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Populating fresh non-spam buyer pain leads for active S0.5 smoke tests'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover lead harvest --env production --json',
    'aisaaskit discover lead harvest --project my-app --limit-per-project 10 --env production --json',
  ],
}

// --- 2. discover smoke-test list|create|touch|status|evaluate|lifecycle-tick ---

const DISCOVER_SMOKE_TEST_LIST_SPEC: CommandSpec = {
  id: 'discover.smoke_test.list',
  path: ['discover', 'smoke-test', 'list'],
  summary: 'List pre-build demand smoke tests tracked in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID filter' },
      status: {
        type: 'string',
        enum: [...SMOKE_TEST_STATUSES],
        description: 'Optional smoke test status filter (draft|active|running|passed|failed|archived)',
      },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Max smoke tests to return' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'integer' },
      smoke_tests: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking active S0 pre-build demand validation smoke tests and reply/payment tallies'],
  avoidWhen: [],
  examples: ['aisaaskit discover smoke-test list --status active --json'],
}

const DISCOVER_SMOKE_TEST_CREATE_SPEC: CommandSpec = {
  id: 'discover.smoke_test.create',
  path: ['discover', 'smoke-test', 'create'],
  summary: 'Create a pre-build demand smoke test in AISaaS Console before writing full product code',
  inputSchema: {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'URL slug for aisaaskit.app/early-access/<slug> (auto-derived from title if omitted)' },
      title: { type: 'string', description: 'Smoke test title / offer summary' },
      tagline: { type: 'string', description: 'Short one-line value proposition shown on the preheat page' },
      hypothesis: { type: 'string', description: 'Testable buyer pain & willingness-to-pay hypothesis (maps to problem_statement)' },
      'cta-mode': { type: 'string', enum: ['sample_upload', 'waitlist', 'demo_request', 'custom'], description: 'Early-access CTA mode' },
      'before-after': { type: 'string', description: 'JSON array/object of before/after workflow comparison rows' },
      niche: { type: 'string', description: 'Target niche or buyer persona' },
      keyword: { type: 'string', description: 'Primary US search keyword being validated' },
      'landing-url': { type: 'string', description: 'Optional smoke-test landing or booking URL' },
      'target-outreach': { type: 'integer', minimum: 1, description: 'Outreach touches required before starting the 7d window (default 10)' },
      'pass-threshold': { type: 'integer', minimum: 1, description: 'Qualified submissions required to pass (default 3)' },
      'target-contacts': { type: 'integer', minimum: 1, description: 'Alias for --target-outreach (e.g. 10 or 20)' },
      'target-replies': { type: 'integer', minimum: 1, description: 'Alias for --pass-threshold (e.g. 3)' },
      'target-payments': { type: 'integer', minimum: 0, description: 'Target pre-payments or deposits' },
      project: { type: 'string', description: 'Optional associated project ID' },
      notes: { type: 'string', description: 'Optional validation notes' },
      ...COMMON_CONTROL_FLAGS,
    },
    required: ['title'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      smoke_id: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Opening a lightweight pre-build smoke test to validate buyer willingness-to-pay before spinning up a full site'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover smoke-test create --title "CSV Payout Reconciler" --keyword "shopify payout reconciliation" --target-contacts 20 --target-replies 3 --json',
  ],
}

const DISCOVER_SMOKE_TEST_TOUCH_SPEC: CommandSpec = {
  id: 'discover.smoke_test.touch',
  path: ['discover', 'smoke-test', 'touch'],
  summary: 'Record an outreach touch, reply, or deposit against a pre-build smoke test',
  inputSchema: {
    type: 'object',
    properties: {
      'smoke-id': { type: 'string', description: 'Smoke test ID (or pass as positional argument)' },
      channel: { type: 'string', description: 'Outreach channel (e.g. reddit, email, x, upwork, dm)' },
      contact: { type: 'string', description: 'Contact handle, email, or thread identifier' },
      'lead-id': { type: 'string', description: 'Optional linked Console lead_id' },
      outcome: { type: 'string', description: 'Touch outcome (e.g. sent, replied, interested, paid, declined)' },
      replied: { type: 'boolean', description: 'Mark this touch as having received a human reply' },
      paid: { type: 'boolean', description: 'Mark this touch as having paid or committed budget' },
      'amount-usd': { type: 'number', description: 'Optional payment/commitment amount in USD' },
      notes: { type: 'string', description: 'Optional touch notes or verbatim buyer quote' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      smoke_id: { type: 'string' },
      recorded: { type: 'boolean' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Logging each direct buyer touch, reply, or deposit during S0 smoke-test validation'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover smoke-test touch smoke-1 --channel reddit --contact u/opslead --outcome replied --replied --json',
  ],
}

const DISCOVER_SMOKE_TEST_STATUS_SPEC: CommandSpec = {
  id: 'discover.smoke_test.status',
  path: ['discover', 'smoke-test', 'status'],
  summary: 'Inspect a smoke test status or update its lifecycle status/verdict/notes in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      'smoke-id': { type: 'string', description: 'Smoke test ID (or pass as positional argument)' },
      status: {
        type: 'string',
        enum: [...SMOKE_TEST_STATUSES],
        description: 'Optional new status to apply via PATCH (draft|active|running|passed|failed|archived)',
      },
      verdict: {
        type: 'string',
        description: 'Optional validation verdict to apply via PATCH (e.g. go, pivot, kill, pending)',
      },
      notes: { type: 'string', description: 'Optional status/decision notes persisted via PATCH' },
      project: { type: 'string', description: 'Optional project ID filter when listing status' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      smoke_id: { type: ['string', 'null'] },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking current smoke test metrics or recording a go/pivot/kill decision'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover smoke-test status smoke-1 --json',
    'aisaaskit discover smoke-test status smoke-1 --status passed --verdict go --notes "4/20 replied, 2 paid" --json',
  ],
}

const DISCOVER_SMOKE_TEST_EVALUATE_SPEC: CommandSpec = {
  id: 'discover.smoke_test.evaluate',
  path: ['discover', 'smoke-test', 'evaluate'],
  summary: 'Evaluate a pre-build smoke test against its 7-day outreach window and pass threshold in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      'smoke-id': { type: 'string', description: 'Smoke test ID to evaluate (or pass as positional argument)' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      decision: {
        type: 'string',
        enum: ['passed', 'failed', 'in_progress', 'awaiting_outreach'],
      },
      window_elapsed: { type: 'boolean' },
      smoke_test: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Triggering deterministic evaluation of a single S0.5 smoke test to compute passed/failed/in_progress/awaiting_outreach verdict'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover smoke-test evaluate smoke-1 --env production --json',
    'aisaaskit discover smoke-test evaluate --smoke-id smoke-1 --dry-run --env production --json',
  ],
}

const DISCOVER_SMOKE_TEST_LIFECYCLE_TICK_SPEC: CommandSpec = {
  id: 'discover.smoke_test.lifecycle_tick',
  path: ['discover', 'smoke-test', 'lifecycle-tick'],
  summary:
    'Run S0.5 smoke-test lifecycle evaluation, auto-extension, auto-creation, and optional Feishu alert tick in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      'max-auto-create': {
        type: 'integer',
        minimum: 0,
        maximum: 20,
        description: 'Maximum number of new smoke tests to auto-create from qualifying high-score topics',
      },
      'notify-feishu': {
        type: 'boolean',
        description: 'Deliver lifecycle transition alerts to configured Feishu webhook (defaults to !dry_run on Console)',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dry_run: { type: 'boolean' },
      evaluated: { type: 'integer' },
      auto_created: { type: 'integer' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Evaluating active S0.5 smoke tests (7-day window transitions, cold-page auto-extensions, and auto-creation)'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover smoke-test lifecycle-tick --dry-run --env production --json',
    'aisaaskit discover smoke-test lifecycle-tick --max-auto-create 2 --notify-feishu --env production --json',
  ],
}

// --- 3. discover keyword-lock list|check|acquire|release ---

const DISCOVER_KEYWORD_LOCK_LIST_SPEC: CommandSpec = {
  id: 'discover.keyword_lock.list',
  path: ['discover', 'keyword-lock', 'list'],
  summary: 'List active cross-site keyword locks preventing fleet SEO cannibalization',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID filter' },
      keyword: { type: 'string', description: 'Optional keyword substring filter' },
      status: { type: 'string', description: 'Optional lock status filter' },
      'include-released': { type: 'boolean', default: false, description: 'Include released/expired keyword locks' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'integer' },
      locks: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing which projects own core SEO keywords across the fleet'],
  avoidWhen: [],
  examples: ['aisaaskit discover keyword-lock list --json'],
}

const DISCOVER_KEYWORD_LOCK_CHECK_SPEC: CommandSpec = {
  id: 'discover.keyword_lock.check',
  path: ['discover', 'keyword-lock', 'check'],
  summary: 'Check whether one or more candidate keywords collide with an existing fleet keyword lock',
  inputSchema: {
    type: 'object',
    properties: {
      keyword: { type: 'string', description: 'Candidate keyword to check (or pass as positional argument)' },
      keywords: { type: 'string', description: 'Optional comma-separated list of candidate keywords to check' },
      scope: { type: 'string', enum: ['app_tool', 'site_comparison'], description: 'Dual-track lock scope (default app_tool)' },
      project: { type: 'string', description: 'Optional requesting project ID (locks owned by same project are non-conflicting)' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      available: { type: 'boolean' },
      conflicts: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying a candidate niche keyword is unowned before acquiring a lock or launching a new page/site'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover keyword-lock check "shopify payout reconciliation" --project new-app --json',
  ],
}

const DISCOVER_KEYWORD_LOCK_ACQUIRE_SPEC: CommandSpec = {
  id: 'discover.keyword_lock.acquire',
  path: ['discover', 'keyword-lock', 'acquire'],
  summary: 'Acquire a fleet keyword lock in AISaaS Console to reserve a core keyword for a project',
  inputSchema: {
    type: 'object',
    properties: {
      keyword: { type: 'string', description: 'Keyword to lock (or pass as positional argument)' },
      'cluster-slug': { type: 'string', description: 'Optional explicit cluster slug (auto-derived from keyword if omitted)' },
      scope: { type: 'string', enum: ['app_tool', 'site_comparison'], description: 'Dual-track lock scope (default app_tool)' },
      project: { type: 'string', description: 'Owning project ID' },
      owner: { type: 'string', description: 'Optional agent or operator owner identifier' },
      reason: { type: 'string', description: 'Optional rationale for reserving this keyword' },
      'ttl-days': { type: 'integer', minimum: 1, maximum: 365, description: 'Optional lock TTL in days' },
      notes: { type: 'string', description: 'Optional lock notes' },
      ...COMMON_CONTROL_FLAGS,
    },
    required: ['project'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      lock_id: { type: 'string' },
      keyword: { type: 'string' },
      project_id: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Claiming exclusive ownership of a validated primary keyword for a site or smoke test'],
  avoidWhen: [],
  examples: [
    'aisaaskit discover keyword-lock acquire "shopify payout reconciliation" --project payoutcheck --ttl-days 90 --json',
  ],
}

const DISCOVER_KEYWORD_LOCK_RELEASE_SPEC: CommandSpec = {
  id: 'discover.keyword_lock.release',
  path: ['discover', 'keyword-lock', 'release'],
  summary: 'Release a fleet keyword lock by lock_id in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      'lock-id': { type: 'string', description: 'Keyword lock ID to release (or pass as positional argument)' },
      reason: { type: 'string', description: 'Optional reason for releasing the lock' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      released: { type: 'boolean' },
      lock_id: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Freeing a keyword lock after abandoning a smoke test or freezing a project'],
  avoidWhen: [],
  examples: ['aisaaskit discover keyword-lock release kwlock-123 --reason "Smoke test killed" --json'],
}

export function registerDiscoverDualFlywheelCommands(registry: CommandRegistry): void {
  registry.registerService('discover', 'builtin')

  // discover lead list
  registry.register(
    DISCOVER_LEAD_LIST_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const conn = resolveControlConn(ctx, env)
      const qs = new URLSearchParams()
      const projectId = getStringFlag(ctx.flags, 'project')?.trim()
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const sourcePlatform = getStringFlag(ctx.flags, 'source-platform')?.trim()
      const postType = getStringFlag(ctx.flags, 'post-type')?.trim()
      const limit = parseOptionalInt(getStringFlag(ctx.flags, 'limit'))
      if (projectId) qs.set('project_id', projectId)
      if (status) qs.set('status', status)
      if (sourcePlatform) qs.set('source_platform', sourcePlatform)
      if (postType) qs.set('post_type', postType)
      if (limit !== undefined) qs.set('limit', String(limit))
      const path = `${controlApiPath('/leads')}${qs.toString() ? `?${qs.toString()}` : ''}`
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, { method: 'GET' })
      return okResult(DISCOVER_LEAD_LIST_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover lead add
  registry.register(
    DISCOVER_LEAD_ADD_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const sourcePlatform = getStringFlag(ctx.flags, 'source-platform')?.trim() || ''
      const title = getStringFlag(ctx.flags, 'title')?.trim() || ''
      if (!sourcePlatform || !title) {
        throw new CliExecutionError({
          code: 'MISSING_LEAD_FIELDS',
          category: 'args',
          reason: 'Required --source-platform and --title are missing for `discover lead add`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const explicitLeadUrl = getStringFlag(ctx.flags, 'lead-url')?.trim() || undefined
      const explicitConsoleUrl = getStringFlag(ctx.flags, 'console-url')?.trim() || undefined
      const rawUrlFlag = getStringFlag(ctx.flags, 'url')?.trim() || undefined
      const hasTokenFlag = Boolean(getStringFlag(ctx.flags, 'token')?.trim())

      let leadUrl = explicitLeadUrl
      let connFlags: Record<string, unknown> | undefined
      if (!leadUrl && explicitConsoleUrl && rawUrlFlag) {
        leadUrl = rawUrlFlag
        connFlags = { ...ctx.flags, url: explicitConsoleUrl }
      } else if (!leadUrl && rawUrlFlag && !hasTokenFlag) {
        const flagsWithoutUrl = { ...ctx.flags }
        delete flagsWithoutUrl.url
        const configuredConn = resolveConsoleConnection({
          flags: flagsWithoutUrl,
          cwd: ctx.cwd,
          targetEnv: env,
          allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
          allowMissing: true,
        })
        if (configuredConn.baseUrl && configuredConn.baseUrl !== rawUrlFlag) {
          leadUrl = rawUrlFlag
          connFlags = flagsWithoutUrl
        }
      } else if (explicitConsoleUrl) {
        connFlags = { ...ctx.flags, url: explicitConsoleUrl }
      }

      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const rawPostType = getStringFlag(ctx.flags, 'post-type')?.trim() || undefined
      const postTypeAliasMap: Record<string, string> = {
        user_help: 'pain_request',
        complaint: 'pain_request',
        paid_job: 'tool_request',
        reply_question: 'comment_intent',
      }
      const postType = rawPostType ? (postTypeAliasMap[rawPostType.toLowerCase()] ?? rawPostType) : 'pain_request'
      const excerpt = getStringFlag(ctx.flags, 'excerpt')?.trim() || undefined
      const replyDraft = getStringFlag(ctx.flags, 'reply-draft')?.trim() || undefined
      const status = getStringFlag(ctx.flags, 'status')?.trim() || undefined
      const intentScore = parseOptionalInt(getStringFlag(ctx.flags, 'intent-score'))
      const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined
      const derivedExternalId =
        (leadUrl || `${sourcePlatform}:${title}`)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 120) || `lead-${Date.now()}`

      const payload: Record<string, unknown> = {
        source_platform: sourcePlatform,
        external_id: derivedExternalId,
        title,
        post_type: postType,
        ...(projectId ? { project_id: projectId } : {}),
        ...(leadUrl ? { url: leadUrl } : {}),
        ...(excerpt ? { excerpt } : {}),
        ...(replyDraft ? { reply_draft: replyDraft } : {}),
        ...(status ? { status } : {}),
        ...(intentScore !== undefined ? { intent_score: intentScore } : {}),
        ...(notes ? { notes } : {}),
      }

      if (ctx.dryRun) {
        return okResult(DISCOVER_LEAD_ADD_SPEC.id, {
          dry_run: true,
          env,
          path: controlApiPath('/leads'),
          payload,
        })
      }

      const conn = resolveControlConn(ctx, env, connFlags)
      const data = await consoleFetchJson<Record<string, unknown>>(
        conn,
        controlApiPath('/leads'),
        { method: 'POST', body: payload, maxRetries: 0 },
      )
      return okResult(DISCOVER_LEAD_ADD_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover lead update
  registry.register(
    DISCOVER_LEAD_UPDATE_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const leadId = (getStringFlag(ctx.flags, 'lead-id') ?? ctx.positionals[0] ?? '').trim()
      if (!leadId) {
        throw new CliExecutionError({
          code: 'MISSING_LEAD_ID',
          category: 'args',
          reason: 'Required <lead_id> (or --lead-id <id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const status = getStringFlag(ctx.flags, 'status')?.trim() || undefined
      const replyDraft = getStringFlag(ctx.flags, 'reply-draft')?.trim() || undefined
      const postType = getStringFlag(ctx.flags, 'post-type')?.trim() || undefined
      const repliedUrl = getStringFlag(ctx.flags, 'replied-url')?.trim() || undefined
      const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined

      const payload: Record<string, unknown> = {
        ...(status ? { status } : {}),
        ...(replyDraft ? { reply_draft: replyDraft } : {}),
        ...(postType ? { post_type: postType } : {}),
        ...(repliedUrl ? { replied_url: repliedUrl } : {}),
        ...(notes ? { notes } : {}),
      }

      const path = controlApiPath(`/leads/${encodeURIComponent(leadId)}`)
      if (ctx.dryRun) {
        return okResult(DISCOVER_LEAD_UPDATE_SPEC.id, {
          dry_run: true,
          env,
          lead_id: leadId,
          path,
          payload,
        })
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'PATCH',
        body: payload,
        maxRetries: 0,
      })
      return okResult(DISCOVER_LEAD_UPDATE_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover lead prune-noise
  registry.register(
    DISCOVER_LEAD_PRUNE_NOISE_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const minScoreRaw = getStringFlag(ctx.flags, 'min-score')
      let minScore: number | undefined
      if (minScoreRaw !== undefined && minScoreRaw.trim() !== '') {
        const parsed = parseOptionalFloat(minScoreRaw)
        if (parsed === undefined || parsed < 0 || parsed > 100) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid --min-score "${minScoreRaw}". Expected a number between 0 and 100.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        minScore = parsed
      }

      const payload: Record<string, unknown> = {
        dry_run: ctx.dryRun,
        ...(minScore !== undefined ? { min_score: minScore } : {}),
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(
        conn,
        controlApiPath('/leads/prune-noise'),
        { method: 'POST', body: payload, maxRetries: 0 },
      )
      const res = okResult(DISCOVER_LEAD_PRUNE_NOISE_SPEC.id, data)
      res.envelope.execution = {
        mode: ctx.dryRun ? 'preview' : 'apply',
        remote_applied: !ctx.dryRun,
      }
      return res
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover lead harvest
  registry.register(
    DISCOVER_LEAD_HARVEST_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const limitRaw = getStringFlag(ctx.flags, 'limit-per-project')
      let limitPerProject: number | undefined
      if (limitRaw !== undefined && limitRaw.trim() !== '') {
        const parsed = parseOptionalInt(limitRaw)
        if (parsed === undefined || parsed < 1 || parsed > 100) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid --limit-per-project "${limitRaw}". Expected an integer between 1 and 100.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        limitPerProject = parsed
      }

      const payload: Record<string, unknown> = {
        ...(projectId ? { project_id: projectId } : {}),
        ...(limitPerProject !== undefined ? { limit_per_project: limitPerProject } : {}),
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(
        conn,
        controlApiPath('/leads/harvest'),
        { method: 'POST', body: payload, maxRetries: 0 },
      )
      return okResult(DISCOVER_LEAD_HARVEST_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover smoke-test list
  registry.register(
    DISCOVER_SMOKE_TEST_LIST_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const conn = resolveControlConn(ctx, env)
      const qs = new URLSearchParams()
      const projectId = getStringFlag(ctx.flags, 'project')?.trim()
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const limit = parseOptionalInt(getStringFlag(ctx.flags, 'limit'))
      if (projectId) qs.set('project_id', projectId)
      if (status) qs.set('status', status)
      if (limit !== undefined) qs.set('limit', String(limit))
      const path = `${controlApiPath('/smoke-tests')}${qs.toString() ? `?${qs.toString()}` : ''}`
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, { method: 'GET' })
      return okResult(DISCOVER_SMOKE_TEST_LIST_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover smoke-test create
  registry.register(
    DISCOVER_SMOKE_TEST_CREATE_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const title = getStringFlag(ctx.flags, 'title')?.trim() || ''
      if (!title) {
        throw new CliExecutionError({
          code: 'MISSING_SMOKE_TEST_TITLE',
          category: 'args',
          reason: 'Required --title "<title>" is missing for `discover smoke-test create`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const rawSlug = getStringFlag(ctx.flags, 'slug')?.trim() || ''
      const derivedSlug = (rawSlug || title)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 63) || 'smoke-test'
      const tagline = getStringFlag(ctx.flags, 'tagline')?.trim() || undefined
      const ctaMode = getStringFlag(ctx.flags, 'cta-mode')?.trim() || undefined
      const beforeAfterRaw = getStringFlag(ctx.flags, 'before-after')?.trim() || undefined
      let beforeAfter: unknown = undefined
      if (beforeAfterRaw) {
        try {
          beforeAfter = JSON.parse(beforeAfterRaw)
        } catch {
          beforeAfter = beforeAfterRaw
        }
      }
      const hypothesis = getStringFlag(ctx.flags, 'hypothesis')?.trim() || undefined
      const niche = getStringFlag(ctx.flags, 'niche')?.trim() || undefined
      const keyword = getStringFlag(ctx.flags, 'keyword')?.trim() || undefined
      const landingUrl = getStringFlag(ctx.flags, 'landing-url')?.trim() || undefined
      const targetOutreach = parseOptionalInt(getStringFlag(ctx.flags, 'target-outreach'))
      const passThreshold = parseOptionalInt(getStringFlag(ctx.flags, 'pass-threshold'))
      const targetContacts = parseOptionalInt(getStringFlag(ctx.flags, 'target-contacts'))
      const targetReplies = parseOptionalInt(getStringFlag(ctx.flags, 'target-replies'))
      const targetPayments = parseOptionalInt(getStringFlag(ctx.flags, 'target-payments'))
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined
      const resolvedTargetOutreach = targetOutreach ?? targetContacts
      const resolvedPassThreshold = passThreshold ?? targetReplies

      const payload: Record<string, unknown> = {
        slug: derivedSlug,
        title,
        ...(tagline ? { tagline } : {}),
        ...(hypothesis ? { hypothesis, problem_statement: hypothesis } : {}),
        ...(ctaMode ? { cta_mode: ctaMode } : {}),
        ...(beforeAfter !== undefined ? { before_after: beforeAfter } : {}),
        ...(niche ? { niche } : {}),
        ...(keyword ? { keyword } : {}),
        ...(landingUrl ? { landing_url: landingUrl } : {}),
        ...(targetContacts !== undefined ? { target_contacts: targetContacts } : {}),
        ...(resolvedTargetOutreach !== undefined ? { target_outreach_count: resolvedTargetOutreach } : {}),
        ...(targetReplies !== undefined ? { target_replies: targetReplies } : {}),
        ...(resolvedPassThreshold !== undefined ? { pass_threshold: resolvedPassThreshold } : {}),
        ...(targetPayments !== undefined ? { target_payments: targetPayments } : {}),
        ...(projectId ? { project_id: projectId } : {}),
        ...(notes ? { notes } : {}),
      }

      const path = controlApiPath('/smoke-tests')
      if (ctx.dryRun) {
        return okResult(DISCOVER_SMOKE_TEST_CREATE_SPEC.id, {
          dry_run: true,
          env,
          path,
          payload,
        })
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'POST',
        body: payload,
        maxRetries: 0,
      })
      return okResult(DISCOVER_SMOKE_TEST_CREATE_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover smoke-test touch
  registry.register(
    DISCOVER_SMOKE_TEST_TOUCH_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const smokeId = (getStringFlag(ctx.flags, 'smoke-id') ?? ctx.positionals[0] ?? '').trim()
      if (!smokeId) {
        throw new CliExecutionError({
          code: 'MISSING_SMOKE_ID',
          category: 'args',
          reason: 'Required <smoke_id> (or --smoke-id <id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const channel = getStringFlag(ctx.flags, 'channel')?.trim() || undefined
      const contact = getStringFlag(ctx.flags, 'contact')?.trim() || undefined
      const leadId = getStringFlag(ctx.flags, 'lead-id')?.trim() || undefined
      const outcome = getStringFlag(ctx.flags, 'outcome')?.trim() || undefined
      const replied = ctx.flags.replied !== undefined ? getBooleanFlag(ctx.flags, 'replied') : undefined
      const paid = ctx.flags.paid !== undefined ? getBooleanFlag(ctx.flags, 'paid') : undefined
      const amountUsd = parseOptionalFloat(getStringFlag(ctx.flags, 'amount-usd'))
      const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined

      const payload: Record<string, unknown> = {
        ...(channel ? { channel } : {}),
        ...(contact ? { contact } : {}),
        ...(leadId ? { lead_id: leadId } : {}),
        ...(outcome ? { outcome } : {}),
        ...(replied !== undefined ? { replied } : {}),
        ...(paid !== undefined ? { paid } : {}),
        ...(amountUsd !== undefined ? { amount_usd: amountUsd } : {}),
        ...(notes ? { notes } : {}),
      }

      const path = controlApiPath(`/smoke-tests/${encodeURIComponent(smokeId)}/outreach`)
      if (ctx.dryRun) {
        return okResult(DISCOVER_SMOKE_TEST_TOUCH_SPEC.id, {
          dry_run: true,
          env,
          smoke_id: smokeId,
          path,
          payload,
        })
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'POST',
        body: payload,
        maxRetries: 0,
      })
      return okResult(DISCOVER_SMOKE_TEST_TOUCH_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover smoke-test status
  registry.register(
    DISCOVER_SMOKE_TEST_STATUS_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const smokeId = (getStringFlag(ctx.flags, 'smoke-id') ?? ctx.positionals[0] ?? '').trim()
      const rawStatus = getStringFlag(ctx.flags, 'status')?.trim()
      let status: SmokeTestStatus | undefined
      if (rawStatus) {
        const normalized = rawStatus.toLowerCase()
        if (!(SMOKE_TEST_STATUSES as readonly string[]).includes(normalized)) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid --status "${rawStatus}". Allowed values: ${SMOKE_TEST_STATUSES.join(', ')}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        status = normalized as SmokeTestStatus
      }
      const verdict = getStringFlag(ctx.flags, 'verdict')?.trim() || undefined
      const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined
      const isMutation = Boolean(status || verdict || notes)

      if (isMutation) {
        if (!smokeId) {
          throw new CliExecutionError({
            code: 'MISSING_SMOKE_ID',
            category: 'args',
            reason: 'Updating smoke test status/verdict requires <smoke_id> or --smoke-id <id>.',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const payload: Record<string, unknown> = {
          ...(status ? { status } : {}),
          ...(verdict ? { verdict } : {}),
          ...(notes ? { notes } : {}),
        }
        const path = controlApiPath(`/smoke-tests/${encodeURIComponent(smokeId)}`)
        if (ctx.dryRun) {
          const res = okResult(DISCOVER_SMOKE_TEST_STATUS_SPEC.id, {
            dry_run: true,
            env,
            smoke_id: smokeId,
            path,
            payload,
          })
          res.envelope.execution = { mode: 'preview', remote_applied: false }
          return res
        }
        const conn = resolveControlConn(ctx, env)
        const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
          method: 'PATCH',
          body: payload,
          maxRetries: 0,
        })
        return okResult(DISCOVER_SMOKE_TEST_STATUS_SPEC.id, data)
      }

      const conn = resolveControlConn(ctx, env)
      const qs = new URLSearchParams()
      const projectId = getStringFlag(ctx.flags, 'project')?.trim()
      if (projectId) qs.set('project_id', projectId)
      const path = `${controlApiPath('/smoke-tests')}${qs.toString() ? `?${qs.toString()}` : ''}`
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, { method: 'GET' })
      const rawList = Array.isArray(data.smoke_tests)
        ? data.smoke_tests
        : Array.isArray(data.items)
          ? data.items
          : []
      let resultPayload: Record<string, unknown> = data
      if (smokeId) {
        const matched = rawList.find((item) => {
          if (!item || typeof item !== 'object') return false
          const rec = item as Record<string, unknown>
          return String(rec.smoke_id ?? rec.id ?? '') === smokeId
        })
        resultPayload = matched
          ? { smoke_id: smokeId, smoke_test: matched, ...(matched as Record<string, unknown>) }
          : { smoke_id: smokeId, found: false, smoke_test: null }
      }
      const res = okResult(DISCOVER_SMOKE_TEST_STATUS_SPEC.id, resultPayload)
      res.envelope.execution = { mode: 'read', remote_applied: false }
      return res
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover smoke-test evaluate
  registry.register(
    DISCOVER_SMOKE_TEST_EVALUATE_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const smokeId = (getStringFlag(ctx.flags, 'smoke-id') ?? ctx.positionals[0] ?? '').trim()
      if (!smokeId) {
        throw new CliExecutionError({
          code: 'MISSING_SMOKE_ID',
          category: 'args',
          reason: 'Required <smoke_id> (or --smoke-id <id>) is missing for `discover smoke-test evaluate`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const path = controlApiPath(`/smoke-tests/${encodeURIComponent(smokeId)}/evaluate`)
      if (ctx.dryRun) {
        const res = okResult(DISCOVER_SMOKE_TEST_EVALUATE_SPEC.id, {
          dry_run: true,
          env,
          smoke_id: smokeId,
          method: 'POST',
          path,
        })
        res.envelope.execution = { mode: 'preview', remote_applied: false }
        return res
      }
      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'POST',
        body: {},
        maxRetries: 0,
      })
      return okResult(DISCOVER_SMOKE_TEST_EVALUATE_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover smoke-test lifecycle-tick
  registry.register(
    DISCOVER_SMOKE_TEST_LIFECYCLE_TICK_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const maxAutoCreateRaw = getStringFlag(ctx.flags, 'max-auto-create')
      let maxAutoCreate: number | undefined
      if (maxAutoCreateRaw !== undefined && maxAutoCreateRaw.trim() !== '') {
        const parsed = parseOptionalInt(maxAutoCreateRaw)
        if (parsed === undefined || parsed < 0 || parsed > 20) {
          throw new CliExecutionError({
            code: 'INVALID_FLAG_VALUE',
            category: 'args',
            reason: `Invalid --max-auto-create "${maxAutoCreateRaw}". Expected an integer between 0 and 20.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        maxAutoCreate = parsed
      }
      const notifyFeishu =
        ctx.flags['notify-feishu'] !== undefined
          ? getBooleanFlag(ctx.flags, 'notify-feishu')
          : undefined

      const payload: Record<string, unknown> = {
        dry_run: ctx.dryRun,
        ...(maxAutoCreate !== undefined ? { max_auto_create: maxAutoCreate } : {}),
        ...(notifyFeishu !== undefined ? { notify_feishu: notifyFeishu } : {}),
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(
        conn,
        controlApiPath('/smoke-tests/lifecycle-tick'),
        { method: 'POST', body: payload, maxRetries: 0 },
      )
      const res = okResult(DISCOVER_SMOKE_TEST_LIFECYCLE_TICK_SPEC.id, data)
      res.envelope.execution = {
        mode: ctx.dryRun ? 'preview' : 'apply',
        remote_applied: !ctx.dryRun,
      }
      return res
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover keyword-lock list
  registry.register(
    DISCOVER_KEYWORD_LOCK_LIST_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const conn = resolveControlConn(ctx, env)
      const qs = new URLSearchParams()
      const projectId = getStringFlag(ctx.flags, 'project')?.trim()
      const keyword = getStringFlag(ctx.flags, 'keyword')?.trim()
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const includeReleased = getBooleanFlag(ctx.flags, 'include-released')
      if (projectId) qs.set('project_id', projectId)
      if (keyword) qs.set('keyword', keyword)
      if (status) qs.set('status', status)
      if (includeReleased) qs.set('include_released', 'true')
      const path = `${controlApiPath('/keyword-locks')}${qs.toString() ? `?${qs.toString()}` : ''}`
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, { method: 'GET' })
      return okResult(DISCOVER_KEYWORD_LOCK_LIST_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover keyword-lock check
  registry.register(
    DISCOVER_KEYWORD_LOCK_CHECK_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const singleKw = (getStringFlag(ctx.flags, 'keyword') ?? ctx.positionals.join(' ')).trim()
      const multiRaw = getStringFlag(ctx.flags, 'keywords')?.trim() || ''
      const keywordsList = [
        ...(singleKw ? [singleKw] : []),
        ...multiRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ]
      if (keywordsList.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_KEYWORD',
          category: 'args',
          reason: 'Provide <keyword>, --keyword "<kw>", or --keywords "k1,k2".',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const scope = getStringFlag(ctx.flags, 'scope')?.trim() || 'app_tool'
      const clusterSlug =
        keywordsList[0]
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 64) || 'cluster'
      const conn = resolveControlConn(ctx, env)
      const payload: Record<string, unknown> = {
        keyword: keywordsList[0],
        primary_keyword: keywordsList[0],
        cluster_slug: clusterSlug,
        scope,
        ...(keywordsList.length > 1 ? { keywords: keywordsList } : {}),
        ...(projectId ? { project_id: projectId } : {}),
      }
      const data = await consoleFetchJson<Record<string, unknown>>(
        conn,
        controlApiPath('/keyword-locks/check'),
        { method: 'POST', body: payload },
      )
      return okResult(DISCOVER_KEYWORD_LOCK_CHECK_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover keyword-lock acquire
  registry.register(
    DISCOVER_KEYWORD_LOCK_ACQUIRE_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const keyword = (getStringFlag(ctx.flags, 'keyword') ?? ctx.positionals.join(' ')).trim()
      if (!keyword) {
        throw new CliExecutionError({
          code: 'MISSING_KEYWORD',
          category: 'args',
          reason: 'Required <keyword> or --keyword "<kw>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const projectId = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim()
      if (!projectId) {
        throw new CliExecutionError({
          code: 'MISSING_PROJECT_ID',
          category: 'args',
          reason: 'Required --project <id> is missing for `discover keyword-lock acquire`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const owner = getStringFlag(ctx.flags, 'owner')?.trim() || undefined
      const reason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined
      const ttlDays = parseOptionalInt(getStringFlag(ctx.flags, 'ttl-days'))
      const notes = getStringFlag(ctx.flags, 'notes')?.trim() || undefined
      const scope = getStringFlag(ctx.flags, 'scope')?.trim() || 'app_tool'
      const clusterSlug =
        (getStringFlag(ctx.flags, 'cluster-slug')?.trim() || keyword)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 64) || 'cluster'

      const payload: Record<string, unknown> = {
        keyword,
        primary_keyword: keyword,
        cluster_slug: clusterSlug,
        scope,
        project_id: projectId,
        ...(owner ? { owner } : {}),
        ...(reason ? { reason } : {}),
        ...(ttlDays !== undefined ? { ttl_days: ttlDays } : {}),
        ...(notes ? { notes } : {}),
      }

      const path = controlApiPath('/keyword-locks')
      if (ctx.dryRun) {
        return okResult(DISCOVER_KEYWORD_LOCK_ACQUIRE_SPEC.id, {
          dry_run: true,
          env,
          path,
          payload,
        })
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'POST',
        body: payload,
        maxRetries: 0,
      })
      return okResult(DISCOVER_KEYWORD_LOCK_ACQUIRE_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )

  // discover keyword-lock release
  registry.register(
    DISCOVER_KEYWORD_LOCK_RELEASE_SPEC,
    async (ctx) => {
      const env = resolveControlEnv(ctx)
      const lockId = (getStringFlag(ctx.flags, 'lock-id') ?? ctx.positionals[0] ?? '').trim()
      if (!lockId) {
        throw new CliExecutionError({
          code: 'MISSING_LOCK_ID',
          category: 'args',
          reason: 'Required <lock_id> (or --lock-id <id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const reason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined
      const qs = new URLSearchParams()
      if (reason) qs.set('reason', reason)
      const path = `${controlApiPath(`/keyword-locks/${encodeURIComponent(lockId)}`)}${qs.toString() ? `?${qs.toString()}` : ''}`

      if (ctx.dryRun) {
        return okResult(DISCOVER_KEYWORD_LOCK_RELEASE_SPEC.id, {
          dry_run: true,
          env,
          lock_id: lockId,
          path,
        })
      }

      const conn = resolveControlConn(ctx, env)
      const data = await consoleFetchJson<Record<string, unknown>>(conn, path, {
        method: 'DELETE',
        maxRetries: 0,
      })
      return okResult(DISCOVER_KEYWORD_LOCK_RELEASE_SPEC.id, data)
    },
    { service: 'discover', owner: 'builtin' },
  )
}
