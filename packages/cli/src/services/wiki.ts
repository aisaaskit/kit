import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
} from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleConnection,
} from '../core/console-client.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import type { CommandContext, CommandRegistry } from '../core/registry.js'

export const WIKI_USER_AGENT = 'AISaaSKit-CLI/1.0'

export const KB_SOURCE_TYPES = [
  'reddit',
  'hackernews',
  'github',
  'producthunt',
  'cws',
  'shopify_app',
  'tiktok_comments',
  'apify',
  'exa',
] as const

export const KB_PROMOTE_TYPES = [
  'idea',
  'feature',
  'seo',
  'outreach',
  'competitor_research',
] as const

export const KB_WIKI_PAGE_TYPES = [
  'topic',
  'competitor',
  'playbook',
  'pitfall',
  'partner',
  'site',
  'synthesis',
  'domain',
] as const

type ControlEnv = 'sandbox' | 'production'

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

function resolveRemoteEnv(
  ctx: CommandContext,
  fallback: ControlEnv = 'production',
): ControlEnv {
  const raw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function resolveKbConnection(ctx: CommandContext, env: ControlEnv): ConsoleConnection {
  const consoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ??
    getStringFlag(ctx.flags, 'console_env')?.trim()
  const consoleEnv: ControlEnv | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  return resolveConsoleConnection({
    flags: ctx.flags,
    cwd: ctx.cwd,
    targetEnv: env,
    ...(consoleEnv ? { consoleEnv } : {}),
  })
}

async function requestKbApi<T = Record<string, unknown>>(
  conn: ConsoleConnection,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  opts?: { body?: unknown; timeoutMs?: number },
): Promise<T> {
  return consoleFetchJson<T>(conn, path, {
    method,
    body: opts?.body,
    timeoutMs: opts?.timeoutMs ?? 20_000,
    headers: {
      'User-Agent': WIKI_USER_AGENT,
    },
  })
}

function parseStringList(val: FlagValue | undefined): string[] {
  if (val === undefined || val === '' || typeof val === 'boolean') return []
  if (Array.isArray(val)) {
    return val
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const trimmed = String(val).trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean)
      }
    } catch {
      // fall through to comma split
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseOptionalInt(val: FlagValue | undefined): number | undefined {
  if (val === undefined || val === '' || typeof val === 'boolean') return undefined
  const raw = Array.isArray(val) ? val[val.length - 1] : val
  const n = Number.parseInt(String(raw).trim(), 10)
  return Number.isFinite(n) ? n : undefined
}

function parseOptionalNumber(val: FlagValue | undefined): number | undefined {
  if (val === undefined || val === '' || typeof val === 'boolean') return undefined
  const raw = Array.isArray(val) ? val[val.length - 1] : val
  const n = Number(String(raw).trim())
  return Number.isFinite(n) ? n : undefined
}

function parseOptionalBoolean(val: FlagValue | undefined): boolean | undefined {
  if (val === undefined) return undefined
  if (typeof val === 'boolean') return val
  const raw = Array.isArray(val) ? val[val.length - 1] : val
  if (typeof raw === 'string') {
    const lowered = raw.trim().toLowerCase()
    if (lowered === 'true' || lowered === '1') return true
    if (lowered === 'false' || lowered === '0') return false
  }
  return undefined
}

function requireTopicId(ctx: CommandContext): string {
  const id = (
    getStringFlag(ctx.flags, 'id') ??
    getStringFlag(ctx.flags, 'topic-id') ??
    ctx.positionals[0] ??
    ''
  ).trim()
  if (!id) {
    throw new CliExecutionError({
      code: 'MISSING_TOPIC_ID',
      category: 'args',
      reason: 'Required topic ID (<topic_id> or --id <topic_id>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return id
}

function requireSourceId(ctx: CommandContext): string {
  const id = (
    getStringFlag(ctx.flags, 'id') ??
    getStringFlag(ctx.flags, 'source-id') ??
    ctx.positionals[0] ??
    ''
  ).trim()
  if (!id) {
    throw new CliExecutionError({
      code: 'MISSING_SOURCE_ID',
      category: 'args',
      reason: 'Required source ID (<source_id> or --id <source_id>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return id
}

function requireWikiSlug(ctx: CommandContext): string {
  const slug = (getStringFlag(ctx.flags, 'slug') ?? ctx.positionals[0] ?? '').trim()
  if (!slug) {
    throw new CliExecutionError({
      code: 'MISSING_WIKI_SLUG',
      category: 'args',
      reason: 'Required wiki page slug (<slug> or --slug <slug>, e.g. index, log, domain/ecommerce_dtc) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return slug
}

function sanitizeExportSlugToRelPath(rawSlug: string): string | null {
  const normalized = rawSlug.trim().replace(/\.md$/i, '')
  if (!normalized || normalized.includes('\0') || normalized.includes('\\')) return null
  if (normalized.startsWith('/') || normalized.endsWith('/')) return null
  const segments = normalized.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  return `${segments.join('/')}.md`
}

function extractWikiMarkdown(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const rec = payload as Record<string, unknown>
  const pageObj =
    rec.page && typeof rec.page === 'object' ? (rec.page as Record<string, unknown>) : rec
  for (const key of ['content_md', 'content', 'markdown', 'body']) {
    const val = pageObj[key]
    if (typeof val === 'string') return val
  }
  return ''
}

function extractWikiPagesList(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>
    for (const key of ['pages', 'items', 'data']) {
      if (Array.isArray(rec[key])) {
        return (rec[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'),
        )
      }
    }
  }
  return []
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
  return results
}

// ============================================================================
// 9 Opportunity Knowledge Base CommandSpecs under `discover kb`
// ============================================================================

const DISCOVER_KB_LIST_SPEC: CommandSpec = {
  id: 'wiki.topic.list',
  path: ['wiki', 'topic', 'list'],
  summary:
    'List topics in the Console Opportunity & Pain-Point Knowledge Base with domain, type, project, score, and search filters',
  inputSchema: {
    type: 'object',
    properties: {
      domain: { type: 'string', description: 'Filter by opportunity domain (e.g. ecommerce_dtc, dev_tools)' },
      type: { type: 'string', description: 'Filter by opportunity_type (e.g. new_site, feature_gap, seo_gap)' },
      project: { type: 'string', description: 'Filter by matched_project_id (e.g. shopguard)' },
      status: { type: 'string', description: 'Filter by topic status (e.g. new, watching, shortlisted, promoted, dismissed)' },
      source: { type: 'string', description: 'Filter by source_type (e.g. reddit, hackernews, github)' },
      'min-score': {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: 'Minimum opportunity score (0-100)',
      },
      query: { type: 'string', description: 'Full-text search query (alias: -q)' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 200,
        description: 'Maximum number of topics to return (1-200)',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      topics: { type: 'array' },
      total: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Browsing ranked market opportunities and community pain points stored in the Opportunity KB'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki topic list --min-score 60 --env production --json',
    'aisaaskit wiki topic list --domain ecommerce_dtc --source reddit -q chargeback --limit 20 --json',
  ],
}

const DISCOVER_KB_SHOW_SPEC: CommandSpec = {
  id: 'wiki.topic.show',
  path: ['wiki', 'topic', 'show'],
  summary: 'Show full details, evidence signals, and metadata for a single Opportunity KB topic',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Topic ID (can also be passed as positional <topic_id>)' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      topic: { type: 'object' },
      signals: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting raw community signals, score breakdown, and notes for a shortlisted KB topic'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki topic show topic_abc123 --env production --json',
    'aisaaskit wiki topic show --id topic_abc123 --env sandbox --json',
  ],
}

const DISCOVER_KB_UPDATE_SPEC: CommandSpec = {
  id: 'wiki.topic.update',
  path: ['wiki', 'topic', 'update'],
  summary: 'Update status, domain, opportunity type, matched project, or notes on an Opportunity KB topic',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Topic ID (can also be passed as positional <topic_id>)' },
      status: { type: 'string', description: 'Updated topic status (e.g. watching, shortlisted, dismissed, archived)' },
      domain: { type: 'string', description: 'Updated domain classification' },
      type: { type: 'string', description: 'Updated opportunity_type classification' },
      project: { type: 'string', description: 'Updated matched_project_id (empty string clears match)' },
      notes: { type: 'string', description: 'Analyst notes or decision context' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      topic: { type: 'object' },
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
  useWhen: ['Triaging, annotating, or linking an Opportunity KB topic to an existing fleet project'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki topic update topic_abc123 --status shortlisted --project shopguard --notes "High-intent Shopify pain" --json',
    'aisaaskit wiki topic update --id topic_abc123 --status dismissed --dry-run --json',
  ],
}

const DISCOVER_KB_SYNC_SPEC: CommandSpec = {
  id: 'wiki.sync',
  path: ['wiki', 'sync'],
  summary: 'Trigger an Opportunity KB multi-source sync run on the Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      sources: {
        type: 'string',
        description: 'Comma-separated source types or source IDs to sync (defaults to all enabled sources)',
      },
      notify: {
        type: 'boolean',
        default: true,
        description: 'Send high-score digest notification after sync (default: true; pass --notify false or --no-notify to disable)',
      },
      'no-notify': {
        type: 'boolean',
        description: 'Disable digest notification for this sync run (equivalent to --notify false)',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      run_id: { type: 'string' },
      status: { type: 'string' },
      dry_run: { type: 'boolean' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running an on-demand or dry-run multi-source ingestion sync into the Opportunity Knowledge Base'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki sync --env production --json',
    'aisaaskit wiki sync --sources reddit,hackernews --dry-run --no-notify --json',
  ],
}

const DISCOVER_KB_RUNS_SPEC: CommandSpec = {
  id: 'wiki.runs',
  path: ['wiki', 'runs'],
  summary: 'List recent Opportunity KB sync runs, counts, durations, and error summaries',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 200,
        description: 'Maximum number of sync runs to return (1-200)',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      runs: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing recent Opportunity KB ingestion health, newly discovered signals, and source errors'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki runs --limit 10 --env production --json',
  ],
}

const DISCOVER_KB_SOURCE_LIST_SPEC: CommandSpec = {
  id: 'wiki.source.list',
  path: ['wiki', 'source', 'list'],
  summary: 'List configured Opportunity KB data sources and polling schedules',
  inputSchema: {
    type: 'object',
    properties: {
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      sources: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting enabled/disabled Opportunity KB ingestion sources (Reddit, HN, GitHub, PH, CWS, Apify, Exa)'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki source list --env production --json',
  ],
}

const DISCOVER_KB_SOURCE_ADD_SPEC: CommandSpec = {
  id: 'wiki.source.add',
  path: ['wiki', 'source', 'add'],
  summary: 'Add or update an Opportunity KB data source configuration',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Optional stable source ID (creates or updates that source)' },
      type: {
        type: 'string',
        enum: [...KB_SOURCE_TYPES],
        description: `Source connector type (${KB_SOURCE_TYPES.join('|')})`,
      },
      name: { type: 'string', description: 'Human-readable source display name (required)' },
      subreddits: { type: 'string', description: 'Comma-separated subreddits for reddit sources (e.g. shopify,ecommerce)' },
      queries: { type: 'string', description: 'Comma-separated search queries for this source' },
      'feed-url': { type: 'string', description: 'Optional RSS/Atom/API feed URL override' },
      'interval-hours': {
        type: 'integer',
        minimum: 1,
        description: 'Polling interval in hours (e.g. 24)',
      },
      enabled: {
        type: 'boolean',
        default: true,
        description: 'Whether this source is enabled for scheduled syncs (default: true)',
      },
      ...COMMON_CONTROL_FLAGS,
    },
    required: ['type', 'name'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      source: { type: 'object' },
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
  useWhen: ['Registering a new Reddit/HN/GitHub/ProductHunt/CWS/Shopify/TikTok/Apify/Exa monitoring source in the Opportunity KB'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki source add --type reddit --name "DTC Pain" --subreddits "shopify,ecommerce" --queries "chargeback,returns" --interval-hours 12 --env production --json',
  ],
}

const DISCOVER_KB_SOURCE_REMOVE_SPEC: CommandSpec = {
  id: 'wiki.source.remove',
  path: ['wiki', 'source', 'remove'],
  summary: 'Remove an Opportunity KB data source by ID',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Source ID (can also be passed as positional <source_id>)' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      deleted: { type: 'boolean' },
      source_id: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'destructive' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Deleting a noisy or retired Opportunity KB ingestion source'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki source remove src_reddit_dtc --env production --json',
    'aisaaskit wiki source remove --id src_reddit_dtc --dry-run --json',
  ],
}

const DISCOVER_KB_PROMOTE_SPEC: CommandSpec = {
  id: 'wiki.topic.promote',
  path: ['wiki', 'topic', 'promote'],
  summary: 'Promote an Opportunity KB topic into an actionable Control Plane ticket and optional cluster dispatch',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Topic ID (can also be passed as positional <topic_id>)' },
      type: {
        type: 'string',
        enum: [...KB_PROMOTE_TYPES],
        description: `Promotion action/category type (${KB_PROMOTE_TYPES.join('|')})`,
      },
      project: { type: 'string', description: 'Optional target project_id for the created work order' },
      priority: { type: 'string', description: 'Optional ticket priority (e.g. P0, P1, P2, P3)' },
      'no-dispatch': {
        type: 'boolean',
        description: 'Create the work order without auto-dispatching to the agent cluster',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      topic_id: { type: 'string' },
      ticket_id: { type: 'string' },
      dispatched: { type: 'boolean' },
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
  useWhen: ['Converting a validated high-score KB topic into a cluster work order for discovery, feature build, SEO, outreach, or competitor research'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki topic promote topic_abc123 --type idea --env production --json',
    'aisaaskit wiki topic promote topic_abc123 --type feature --project shopguard --priority P1 --no-dispatch --json',
  ],
}

// ============================================================================
// 6 Karpathy LLM Wiki CommandSpecs under `discover kb wiki`
// ============================================================================

const DISCOVER_KB_WIKI_INDEX_SPEC: CommandSpec = {
  id: 'wiki.index',
  path: ['wiki', 'index'],
  summary: 'Read the Opportunity KB LLM Wiki master index.md catalog and page counts (primary LLM entry point)',
  inputSchema: {
    type: 'object',
    properties: {
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      slug: { type: 'string' },
      page: { type: 'object' },
      page_count: { type: 'number' },
      pages: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Starting index-first LLM Wiki navigation over compiled market opportunities and domain syntheses'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki index --env production --json',
  ],
}

const DISCOVER_KB_WIKI_READ_SPEC: CommandSpec = {
  id: 'wiki.read',
  path: ['wiki', 'read'],
  summary: 'Read a compiled Opportunity KB Wiki page by slug including Markdown body, [[wikilinks]], backlinks, and linked raw signals',
  inputSchema: {
    type: 'object',
    properties: {
      slug: {
        type: 'string',
        description: 'Wiki page slug (can also be passed as positional <slug>, e.g. index, log, domain/ecommerce_dtc, topic/...)',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      slug: { type: 'string' },
      content_md: { type: 'string' },
      wikilinks: { type: 'array' },
      backlinks: { type: 'array' },
      signals: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reading a specific domain, topic, log, or synthesis Markdown page in the compiled Opportunity Wiki'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki read domain/ecommerce_dtc --env production --json',
    'aisaaskit wiki read --slug log --env production --json',
  ],
}

const DISCOVER_KB_WIKI_QUERY_SPEC: CommandSpec = {
  id: 'wiki.query',
  path: ['wiki', 'query'],
  summary: 'Run index-first + 1-hop [[wikilink]] traversal query across the Opportunity Wiki and optionally file synthesis back into the Wiki',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Query text (can also be passed as positional <query> or -q)' },
      type: {
        type: 'string',
        description:
          'Optional page_type filter (comma-separated, e.g. synthesis,playbook,site,topic,pitfall,competitor,partner,domain)',
      },
      domain: { type: 'string', description: 'Optional domain scope filter (single or comma-separated)' },
      'min-score': {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: 'Minimum opportunity_score threshold for topic pages (0-100)',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Maximum matched pages/context chunks to traverse (1-100)',
      },
      'save-as': {
        type: 'string',
        description: 'Optional target Wiki slug (e.g. synthesis/shopify-chargebacks) to file the synthesis back into the Wiki',
      },
      title: {
        type: 'string',
        description: 'Optional Markdown page title when filing synthesis via --save-as',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      answer_md: { type: 'string' },
      matched_pages: { type: 'array' },
      saved_page: { type: 'object' },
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
  useWhen: ['Retrieving cross-linked opportunity intelligence via index-first Wiki traversal and optionally compounding insights into synthesis/* pages'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki query "shopify chargeback automation" --domain ecommerce_dtc --limit 8 --json',
    'aisaaskit wiki query "new site opportunity" --type synthesis,playbook,site --min-score 50 --json',
    'aisaaskit wiki query -q "chrome extension pain" --save-as synthesis/cws-gaps --title "CWS Opportunity Map" --json',
  ],
}

const DISCOVER_KB_WIKI_COMPILE_SPEC: CommandSpec = {
  id: 'wiki.compile',
  path: ['wiki', 'compile'],
  summary: 'Compile raw Opportunity KB signals and topics into interlinked Markdown Wiki pages and rebuild index.md, log.md, and backlinks',
  inputSchema: {
    type: 'object',
    properties: {
      domain: { type: 'string', description: 'Optional domain scope to recompile' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      compiled_pages: { type: 'number' },
      index_updated: { type: 'boolean' },
      log_updated: { type: 'boolean' },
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
  useWhen: ['Compiling newly synced raw signals/topics into structured interlinked Wiki pages and regenerating index.md + backlinks'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki compile --env production --json',
    'aisaaskit wiki compile --domain ecommerce_dtc --dry-run --json',
  ],
}

const DISCOVER_KB_WIKI_LINT_SPEC: CommandSpec = {
  id: 'wiki.lint',
  path: ['wiki', 'lint'],
  summary: 'Audit Opportunity Wiki health (broken wikilinks, orphans, uncompiled topics, stale pages, duplicate candidates) with optional --fix auto-repair',
  inputSchema: {
    type: 'object',
    properties: {
      fix: {
        type: 'boolean',
        default: false,
        description: 'Automatically repair broken links, uncompiled topics, and index/backlink drift',
      },
      'stale-days': {
        type: 'integer',
        minimum: 1,
        description: 'Threshold in days for flagging stale Wiki pages',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      issues: { type: 'array' },
      repaired: { type: 'array' },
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
  useWhen: ['Auditing or auto-repairing Opportunity Wiki link integrity, orphan pages, stale entries, and duplicate topic candidates'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki lint --env production --json',
    'aisaaskit wiki lint --fix --stale-days 14 --env production --json',
  ],
}

const DISCOVER_KB_WIKI_EXPORT_SPEC: CommandSpec = {
  id: 'wiki.export',
  path: ['wiki', 'export'],
  summary: 'Export compiled Opportunity Wiki pages to local Obsidian/Git-compatible Markdown files (index.md, log.md, domain/*.md, topic/*.md, synthesis/*.md)',
  inputSchema: {
    type: 'object',
    properties: {
      dir: {
        type: 'string',
        default: '.aisaas/opportunity-wiki',
        description: 'Target local output directory (default: .aisaas/opportunity-wiki)',
      },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      export_dir: { type: 'string' },
      page_count: { type: 'number' },
      written_files: { type: 'array', items: { type: 'string' } },
      skipped_invalid_slugs: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Materializing the remote Opportunity Wiki locally so coding agents (agy/Claude/Codex) or Obsidian can directly read and grep Markdown files'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki export --env production --json',
    'aisaaskit wiki export --dir ./opportunity-wiki --env production --json',
  ],
}

const DISCOVER_KB_WIKI_WRITE_SPEC: CommandSpec = {
  id: 'wiki.write',
  path: ['wiki', 'write'],
  summary:
    'Create or update a Markdown page in the Opportunity KB LLM Wiki (supports inline --markdown or local --file)',
  inputSchema: {
    type: 'object',
    properties: {
      slug: {
        type: 'string',
        description: 'Target Wiki page slug (required; e.g. playbook/shopify-seo, competitor/acme)',
      },
      type: {
        type: 'string',
        enum: [...KB_WIKI_PAGE_TYPES],
        description: `Wiki page type (${KB_WIKI_PAGE_TYPES.join('|')})`,
      },
      title: { type: 'string', description: 'Page title (required)' },
      summary: { type: 'string', description: 'Short 1-2 sentence summary for index.md cataloging' },
      markdown: { type: 'string', description: 'Inline Markdown body (provide either --markdown or --file)' },
      file: { type: 'string', description: 'Path to a local Markdown file whose contents will be uploaded' },
      domain: { type: 'string', description: 'Optional domain classification (e.g. ecommerce_dtc)' },
      ...COMMON_CONTROL_FLAGS,
    },
    required: ['title'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      page: { type: 'object' },
      slug: { type: 'string' },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Writing or updating a compiled topic, competitor teardown, playbook, pitfall, partner, site, domain, or synthesis page in the LLM Wiki'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki write --slug playbook/shopify-chargebacks --type playbook --title "Shopify Chargeback Playbook" --markdown "# Playbook\\n..." --env production --json',
    'aisaaskit wiki write --slug competitor/acme --type competitor --title "Acme Teardown" --file ./acme.md --domain ecommerce_dtc --env production --json',
  ],
}

const DISCOVER_KB_WIKI_PROMOTE_TO_SKILL_SPEC: CommandSpec = {
  id: 'wiki.graduate',
  path: ['wiki', 'graduate'],
  summary:
    'Promote a proven Opportunity KB Wiki page into a Dynamic Skill Level 3 references/<topic>.md Know-How entry',
  inputSchema: {
    type: 'object',
    properties: {
      slug: {
        type: 'string',
        description: 'Source Wiki page slug (can also be passed as positional <slug>)',
      },
      skill: {
        type: 'string',
        description: 'Target Dynamic Skill ID to receive the Level 3 reference (required)',
      },
      topic: {
        type: 'string',
        description: 'Optional reference file slug under references/<topic>.md',
      },
      title: {
        type: 'string',
        description: 'Optional heading/title override for the promoted Know-How entry',
      },
      append: {
        type: 'boolean',
        default: false,
        description: 'Append to an existing references/<topic>.md file instead of replacing it',
      },
      ...COMMON_CONTROL_FLAGS,
    },
    required: ['skill'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      slug: { type: 'string' },
      skill_id: { type: 'string' },
      reference_path: { type: 'string' },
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
  useWhen: ['Graduating battle-tested Wiki playbooks or pitfalls into reusable Dynamic Skill Level 3 Know-How references'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki graduate playbook/shopify-chargebacks --skill aisaaskit-site-discovery --topic shopify-chargebacks --env production --json',
    'aisaaskit wiki graduate --slug pitfall/ig-share-urls --skill patrol-adpulse --topic ig-url-pitfalls --append --json',
  ],
}

// ============================================================================
// Registration
// ============================================================================

const DISCOVER_KB_WIKI_EVAL_QUESTIONS_SPEC: CommandSpec = {
  id: 'wiki.eval.questions',
  path: ['wiki', 'eval', 'questions'],
  summary: 'List Opportunity Wiki Eval benchmark questions (Train & Holdout splits)',
  inputSchema: {
    type: 'object',
    properties: {
      split: { type: 'string', enum: ['all', 'train', 'holdout'], description: 'Filter by split' },
      domain: { type: 'string', description: 'Filter by domain' },
      q: { type: 'string', description: 'Search query substring' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, questions: { type: 'array' } } },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting the Opportunity Wiki Train/Holdout evaluation question bank'],
  avoidWhen: [],
  examples: ['aisaaskit wiki eval questions --split train --json'],
}

const DISCOVER_KB_WIKI_EVAL_RUN_SPEC: CommandSpec = {
  id: 'wiki.eval.run',
  path: ['wiki', 'eval', 'run'],
  summary: 'Run Opportunity Wiki Train/Holdout evaluation and optionally dispatch Agent Cluster Judge review',
  inputSchema: {
    type: 'object',
    properties: {
      split: { type: 'string', enum: ['all', 'train', 'holdout'], default: 'all', description: 'Split scope' },
      baseline: { type: 'string', description: 'Optional baseline run_id for delta calculation' },
      trigger: { type: 'string', default: 'cli', description: 'Trigger label (e.g. cli, post_optimize)' },
      'dispatch-judge': { type: 'boolean', default: false, description: 'Dispatch Agent Cluster Judge ticket' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, run: { type: 'object' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running Wiki evaluation after edits or on schedule to measure Train, Holdout delta, and Overfit Gap'],
  avoidWhen: [],
  examples: [
    'aisaaskit wiki eval run --split all --json',
    'aisaaskit wiki eval run --baseline wer-xxx --trigger post_optimize --json',
  ],
}

const DISCOVER_KB_WIKI_EVAL_RUNS_SPEC: CommandSpec = {
  id: 'wiki.eval.runs',
  path: ['wiki', 'eval', 'runs'],
  summary: 'List recent Opportunity Wiki Eval runs and Train/Holdout score trends',
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, runs: { type: 'array' } } },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Viewing Wiki Eval score progression and linked Judge/Optimization tickets'],
  avoidWhen: [],
  examples: ['aisaaskit wiki eval runs --limit 10 --json'],
}

const DISCOVER_KB_WIKI_EVAL_SHOW_SPEC: CommandSpec = {
  id: 'wiki.eval.show',
  path: ['wiki', 'eval', 'show'],
  summary: 'Show full per-question results and baseline deltas for a Wiki Eval run',
  inputSchema: {
    type: 'object',
    properties: {
      run: { type: 'string', description: 'Eval run_id (also accepted as positional arg)' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, run: { type: 'object' }, results: { type: 'array' } } },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting per-question retrieval scores, Judge feedback, and baseline deltas for an eval run'],
  avoidWhen: [],
  examples: ['aisaaskit wiki eval show wer-xxx --json'],
}

const DISCOVER_KB_WIKI_EVAL_REVIEW_SPEC: CommandSpec = {
  id: 'wiki.eval.review',
  path: ['wiki', 'eval', 'review'],
  summary: 'Submit Agent Cluster or human Judge reviews for a Wiki Eval run (from JSON --file or --reviews)',
  inputSchema: {
    type: 'object',
    properties: {
      run: { type: 'string', description: 'Eval run_id (also accepted as positional arg)' },
      file: { type: 'string', description: 'Local JSON file containing reviews array or { reviews, judged_by, auto_optimize }' },
      reviews: { type: 'string', description: 'Inline JSON array of reviews' },
      'judged-by': { type: 'string', description: 'Judge agent or actor identifier' },
      'auto-optimize': { type: 'boolean', default: false, description: 'Automatically dispatch Train-only optimization ticket if gaps remain' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, updated_count: { type: 'number' }, run: { type: 'object' } } },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Submitting read-only Judge scores and optimization actions from the Agent Cluster back to the Control Plane'],
  avoidWhen: [],
  examples: ['aisaaskit wiki eval review wer-xxx --file reviews.json --judged-by cloud-runner-agy-judge-neon-01 --auto-optimize --json'],
}

const DISCOVER_KB_WIKI_EVAL_OPTIMIZE_SPEC: CommandSpec = {
  id: 'wiki.eval.optimize',
  path: ['wiki', 'eval', 'optimize'],
  summary: 'Dispatch a Train-only closed-loop optimization ticket to the Agent Cluster for a Wiki Eval run',
  inputSchema: {
    type: 'object',
    properties: {
      run: { type: 'string', description: 'Eval run_id (also accepted as positional arg)' },
      force: { type: 'boolean', default: false, description: 'Force creating a fresh optimization ticket' },
      ...COMMON_CONTROL_FLAGS,
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, ticket_id: { type: 'string' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Triggering the Train-only closed-loop Wiki optimization ticket from CLI'],
  avoidWhen: [],
  examples: ['aisaaskit wiki eval optimize wer-xxx --json'],
}

export function registerWikiService(registry: CommandRegistry): void {
  // 1. discover kb list
  registry.register(
    DISCOVER_KB_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const conn = resolveKbConnection(ctx, env)
      const params = new URLSearchParams()

      const domain = getStringFlag(ctx.flags, 'domain')?.trim()
      const opportunityType = getStringFlag(ctx.flags, 'type')?.trim()
      const matchedProjectId = getStringFlag(ctx.flags, 'project')?.trim()
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const sourceType = getStringFlag(ctx.flags, 'source')?.trim()
      const minScore = parseOptionalNumber(ctx.flags['min-score'])
      const q = (getStringFlag(ctx.flags, 'query') ?? getStringFlag(ctx.flags, 'q'))?.trim()
      const limit = parseOptionalInt(ctx.flags.limit)

      if (domain) params.set('domain', domain)
      if (opportunityType) params.set('opportunity_type', opportunityType)
      if (matchedProjectId) params.set('matched_project_id', matchedProjectId)
      if (status) params.set('status', status)
      if (sourceType) params.set('source_type', sourceType)
      if (minScore !== undefined) params.set('min_score', String(minScore))
      if (q) params.set('q', q)
      if (limit !== undefined) params.set('limit', String(limit))

      const qs = params.toString()
      const path = controlApiPath(`/opportunities/kb/topics${qs ? `?${qs}` : ''}`)
      const data = await requestKbApi(conn, 'GET', path)
      return okResult(DISCOVER_KB_LIST_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 2. discover kb show
  registry.register(
    DISCOVER_KB_SHOW_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const topicId = requireTopicId(ctx)
      const conn = resolveKbConnection(ctx, env)
      const path = controlApiPath(`/opportunities/kb/topics/${encodeURIComponent(topicId)}`)
      const data = await requestKbApi(conn, 'GET', path)
      return okResult(DISCOVER_KB_SHOW_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 3. discover kb update
  registry.register(
    DISCOVER_KB_UPDATE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const topicId = requireTopicId(ctx)
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const domain = getStringFlag(ctx.flags, 'domain')?.trim()
      const opportunityType = getStringFlag(ctx.flags, 'type')?.trim()
      const hasProject = ctx.flags.project !== undefined
      const projectRaw = hasProject ? getStringFlag(ctx.flags, 'project')?.trim() : undefined
      const hasNotes = ctx.flags.notes !== undefined
      const notesRaw = hasNotes ? getStringFlag(ctx.flags, 'notes') : undefined

      const payload: Record<string, unknown> = {}
      if (status) payload.status = status
      if (domain) payload.domain = domain
      if (opportunityType) payload.opportunity_type = opportunityType
      if (hasProject) payload.matched_project_id = projectRaw || null
      if (hasNotes && notesRaw !== undefined) payload.notes = notesRaw

      if (Object.keys(payload).length === 0) {
        throw new CliExecutionError({
          code: 'EMPTY_UPDATE_PAYLOAD',
          category: 'args',
          reason:
            'Provide at least one field to update: --status, --domain, --type, --project, or --notes.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const path = controlApiPath(`/opportunities/kb/topics/${encodeURIComponent(topicId)}`)
      if (ctx.dryRun) {
        return okResult(DISCOVER_KB_UPDATE_SPEC.id, {
          dry_run: true,
          env,
          topic_id: topicId,
          method: 'PATCH',
          path,
          payload,
        })
      }

      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'PATCH', path, { body: payload })
      return okResult(DISCOVER_KB_UPDATE_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 4. discover kb sync
  registry.register(
    DISCOVER_KB_SYNC_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const sources = parseStringList(ctx.flags.sources)
      const noNotify = getBooleanFlag(ctx.flags, 'no-notify')
      const notifyExplicit = parseOptionalBoolean(ctx.flags.notify)
      const notify = noNotify ? false : (notifyExplicit ?? true)

      const payload: Record<string, unknown> = {
        dry_run: ctx.dryRun,
        notify,
        ...(sources.length > 0 ? { sources } : {}),
      }

      const conn = resolveKbConnection(ctx, env)
      const path = controlApiPath('/opportunities/kb/sync')
      const data = await requestKbApi(conn, 'POST', path, {
        body: payload,
        timeoutMs: 60_000,
      })
      return okResult(DISCOVER_KB_SYNC_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 5. discover kb runs
  registry.register(
    DISCOVER_KB_RUNS_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const conn = resolveKbConnection(ctx, env)
      const limit = parseOptionalInt(ctx.flags.limit)
      const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : ''
      const path = controlApiPath(`/opportunities/kb/runs${qs}`)
      const data = await requestKbApi(conn, 'GET', path)
      return okResult(DISCOVER_KB_RUNS_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 6. discover kb source list
  registry.register(
    DISCOVER_KB_SOURCE_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const conn = resolveKbConnection(ctx, env)
      const path = controlApiPath('/opportunities/kb/sources')
      const data = await requestKbApi(conn, 'GET', path)
      return okResult(DISCOVER_KB_SOURCE_LIST_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 7. discover kb source add
  registry.register(
    DISCOVER_KB_SOURCE_ADD_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const sourceId = getStringFlag(ctx.flags, 'id')?.trim() || undefined
      const sourceType = getStringFlag(ctx.flags, 'type')?.trim() ?? ''
      const name = getStringFlag(ctx.flags, 'name')?.trim() ?? ''
      const subreddits = parseStringList(ctx.flags.subreddits)
      const queries = parseStringList(ctx.flags.queries)
      const feedUrl = getStringFlag(ctx.flags, 'feed-url')?.trim() || undefined
      const intervalHours = parseOptionalInt(ctx.flags['interval-hours'])
      const enabled = parseOptionalBoolean(ctx.flags.enabled) ?? true

      const config: Record<string, unknown> = {}
      if (subreddits.length > 0) config.subreddits = subreddits
      if (queries.length > 0) config.queries = queries
      if (feedUrl) config.feed_url = feedUrl

      const payload: Record<string, unknown> = {
        ...(sourceId ? { source_id: sourceId } : {}),
        source_type: sourceType,
        name,
        config,
        enabled,
        ...(intervalHours !== undefined ? { interval_hours: intervalHours } : {}),
      }

      const path = controlApiPath('/opportunities/kb/sources')
      if (ctx.dryRun) {
        return okResult(DISCOVER_KB_SOURCE_ADD_SPEC.id, {
          dry_run: true,
          env,
          method: 'PUT',
          path,
          payload,
        })
      }

      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'PUT', path, { body: payload })
      return okResult(DISCOVER_KB_SOURCE_ADD_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 8. discover kb source remove
  registry.register(
    DISCOVER_KB_SOURCE_REMOVE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const sourceId = requireSourceId(ctx)
      const path = controlApiPath(`/opportunities/kb/sources/${encodeURIComponent(sourceId)}`)

      if (ctx.dryRun) {
        return okResult(DISCOVER_KB_SOURCE_REMOVE_SPEC.id, {
          dry_run: true,
          env,
          source_id: sourceId,
          method: 'DELETE',
          path,
        })
      }

      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'DELETE', path)
      return okResult(DISCOVER_KB_SOURCE_REMOVE_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 9. discover kb promote
  registry.register(
    DISCOVER_KB_PROMOTE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const topicId = requireTopicId(ctx)
      const promoteType = getStringFlag(ctx.flags, 'type')?.trim() || undefined
      const project = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const priority = getStringFlag(ctx.flags, 'priority')?.trim() || undefined
      const noDispatch = getBooleanFlag(ctx.flags, 'no-dispatch')

      const payload: Record<string, unknown> = {
        ...(promoteType ? { type: promoteType } : {}),
        ...(project ? { project_id: project } : {}),
        ...(priority ? { priority } : {}),
        auto_dispatch: !noDispatch,
      }

      const path = controlApiPath(`/opportunities/kb/topics/${encodeURIComponent(topicId)}/promote`)
      if (ctx.dryRun) {
        return okResult(DISCOVER_KB_PROMOTE_SPEC.id, {
          dry_run: true,
          env,
          topic_id: topicId,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'POST', path, { body: payload })
      return okResult(DISCOVER_KB_PROMOTE_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 10. discover kb wiki index
  registry.register(
    DISCOVER_KB_WIKI_INDEX_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const conn = resolveKbConnection(ctx, env)
      const indexPath = controlApiPath('/opportunities/kb/wiki/page?slug=index')
      const pagesPath = controlApiPath('/opportunities/kb/wiki/pages?limit=1000')

      const [indexRes, pagesRes] = await Promise.allSettled([
        requestKbApi<Record<string, unknown>>(conn, 'GET', indexPath),
        requestKbApi<Record<string, unknown>>(conn, 'GET', pagesPath),
      ])

      if (indexRes.status === 'rejected' && pagesRes.status === 'rejected') {
        throw indexRes.reason
      }

      const indexData = indexRes.status === 'fulfilled' ? indexRes.value : null
      const pagesList =
        pagesRes.status === 'fulfilled' ? extractWikiPagesList(pagesRes.value) : []
      const pagesMeta =
        pagesRes.status === 'fulfilled' && pagesRes.value && typeof pagesRes.value === 'object'
          ? pagesRes.value
          : {}

      const countsByCategory: Record<string, number> = {}
      for (const p of pagesList) {
        const slugStr = typeof p.slug === 'string' ? p.slug : ''
        const pageType =
          typeof p.page_type === 'string' && p.page_type.trim()
            ? p.page_type.trim()
            : slugStr.includes('/')
              ? slugStr.split('/')[0]
              : slugStr || 'other'
        countsByCategory[pageType] = (countsByCategory[pageType] ?? 0) + 1
      }

      const notices: string[] = []
      if (!indexData) {
        notices.push(
          'Wiki index.md not found yet — run `aisaaskit wiki compile --env ' +
            env +
            ' --json` to compile raw signals into the LLM Wiki.',
        )
      }

      const serverCounts =
        (pagesMeta as Record<string, unknown>).counts_by_type &&
        typeof (pagesMeta as Record<string, unknown>).counts_by_type === 'object'
          ? ((pagesMeta as Record<string, unknown>).counts_by_type as Record<string, number>)
          : countsByCategory

      return okResult(
        DISCOVER_KB_WIKI_INDEX_SPEC.id,
        {
          slug: 'index',
          ...(indexData ?? {}),
          page_count:
            typeof (pagesMeta as Record<string, unknown>).total_pages === 'number'
              ? (pagesMeta as Record<string, unknown>).total_pages
              : pagesList.length > 0
                ? pagesList.length
                : typeof (pagesMeta as Record<string, unknown>).total === 'number'
                  ? (pagesMeta as Record<string, unknown>).total
                  : typeof indexData?.page_count === 'number'
                    ? indexData.page_count
                    : indexData
                      ? 1
                      : 0,
          ...(Object.keys(serverCounts).length > 0
            ? { counts_by_type: serverCounts }
            : {}),
          ...(pagesList.length > 0 ? { pages: pagesList } : {}),
        },
        notices.length > 0 ? { notices } : undefined,
      )
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 11. discover kb wiki read
  registry.register(
    DISCOVER_KB_WIKI_READ_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const slug = requireWikiSlug(ctx)
      const conn = resolveKbConnection(ctx, env)
      const path = controlApiPath(`/opportunities/kb/wiki/page?slug=${encodeURIComponent(slug)}`)
      const data = await requestKbApi(conn, 'GET', path)
      return okResult(DISCOVER_KB_WIKI_READ_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 12. discover kb wiki query
  registry.register(
    DISCOVER_KB_WIKI_QUERY_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const query = (
        getStringFlag(ctx.flags, 'query') ??
        getStringFlag(ctx.flags, 'q') ??
        ctx.positionals.join(' ')
      ).trim()
      if (!query) {
        throw new CliExecutionError({
          code: 'MISSING_WIKI_QUERY',
          category: 'args',
          reason: 'Required query (<query>, --query "<text>", or -q "<text>") is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const domain = getStringFlag(ctx.flags, 'domain')?.trim() || undefined
      const pageTypes = parseStringList(
        ctx.flags.type ?? ctx.flags.types ?? ctx.flags['page-type'],
      ).map((t) => t.toLowerCase())
      const minScore = parseOptionalNumber(ctx.flags['min-score'] ?? ctx.flags.min_score)
      const limit = parseOptionalInt(ctx.flags.limit)
      const saveAs = getStringFlag(ctx.flags, 'save-as')?.trim() || undefined
      const title = getStringFlag(ctx.flags, 'title')?.trim() || undefined

      const payload: Record<string, unknown> = {
        query,
        ...(pageTypes.length > 0 ? { page_types: pageTypes, type: pageTypes.join(',') } : {}),
        ...(domain ? { domain } : {}),
        ...(minScore !== undefined ? { min_score: minScore } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(saveAs ? { save_as_slug: saveAs, save_as: saveAs } : {}),
        ...(title ? { save_title: title, title } : {}),
      }

      const path = controlApiPath('/opportunities/kb/wiki/query')
      if (ctx.dryRun) {
        return okResult(DISCOVER_KB_WIKI_QUERY_SPEC.id, {
          dry_run: true,
          env,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'POST', path, {
        body: payload,
        timeoutMs: 60_000,
      })
      return okResult(DISCOVER_KB_WIKI_QUERY_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 13. discover kb wiki compile
  registry.register(
    DISCOVER_KB_WIKI_COMPILE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const domain = getStringFlag(ctx.flags, 'domain')?.trim() || undefined
      const payload: Record<string, unknown> = {
        ...(domain ? { domain } : {}),
        ...(ctx.dryRun ? { dry_run: true } : {}),
      }

      const conn = resolveKbConnection(ctx, env)
      const path = controlApiPath('/opportunities/kb/wiki/compile')
      const data = await requestKbApi(conn, 'POST', path, {
        body: payload,
        timeoutMs: 60_000,
      })
      return okResult(DISCOVER_KB_WIKI_COMPILE_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 14. discover kb wiki lint
  registry.register(
    DISCOVER_KB_WIKI_LINT_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const fix = getBooleanFlag(ctx.flags, 'fix')
      const staleDays = parseOptionalInt(ctx.flags['stale-days'])

      const payload: Record<string, unknown> = {
        fix,
        ...(staleDays !== undefined ? { stale_days: staleDays } : {}),
      }

      const conn = resolveKbConnection(ctx, env)
      const path = controlApiPath('/opportunities/kb/wiki/lint')
      const data = await requestKbApi(conn, 'POST', path, {
        body: payload,
        timeoutMs: 60_000,
      })
      return okResult(DISCOVER_KB_WIKI_LINT_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 15. discover kb wiki export
  registry.register(
    DISCOVER_KB_WIKI_EXPORT_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const dirRaw = getStringFlag(ctx.flags, 'dir')?.trim() || '.aisaas/opportunity-wiki'
      const outDir = resolve(ctx.cwd, dirRaw)
      const conn = resolveKbConnection(ctx, env)

      const pagesRes = await requestKbApi<Record<string, unknown>>(
        conn,
        'GET',
        controlApiPath('/opportunities/kb/wiki/pages?limit=2000&include_markdown=1'),
      )
      const pages = extractWikiPagesList(pagesRes)

      const validEntries: Array<{
        slug: string
        relPath: string
        targetPath: string
        inlineMarkdown?: string
      }> = []
      const skippedInvalidSlugs: string[] = []
      const seenRelPaths = new Set<string>()

      for (const entry of pages) {
        const slug = typeof entry.slug === 'string' ? entry.slug.trim() : ''
        const relPath = sanitizeExportSlugToRelPath(slug)
        if (!relPath) {
          if (slug) skippedInvalidSlugs.push(slug)
          continue
        }
        const targetPath = resolve(outDir, relPath)
        const relCheck = relative(outDir, targetPath)
        if (!relCheck || relCheck.startsWith('..') || relCheck.startsWith(sep)) {
          skippedInvalidSlugs.push(slug)
          continue
        }
        if (seenRelPaths.has(relPath)) continue
        seenRelPaths.add(relPath)
        const inlineMd = typeof entry.markdown === 'string' ? entry.markdown : undefined
        validEntries.push({ slug, relPath, targetPath, inlineMarkdown: inlineMd })
      }

      mkdirSync(outDir, { recursive: true })

      const writtenFiles = await runWithConcurrency(validEntries, 5, async (entry) => {
        let md = entry.inlineMarkdown
        if (md === undefined) {
          const pageData = await requestKbApi<Record<string, unknown>>(
            conn,
            'GET',
            controlApiPath(`/opportunities/kb/wiki/page?slug=${encodeURIComponent(entry.slug)}`),
          )
          md = extractWikiMarkdown(pageData)
        }
        const normalizedMd = md.endsWith('\n') ? md : `${md}\n`
        mkdirSync(dirname(entry.targetPath), { recursive: true })
        writeFileSync(entry.targetPath, normalizedMd, 'utf8')
        return entry.relPath
      })

      writtenFiles.sort((a, b) => a.localeCompare(b))

      return okResult(DISCOVER_KB_WIKI_EXPORT_SPEC.id, {
        env,
        export_dir: outDir,
        page_count: writtenFiles.length,
        written_files: writtenFiles,
        skipped_invalid_slugs: skippedInvalidSlugs,
      })
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 16. discover kb wiki write
  registry.register(
    DISCOVER_KB_WIKI_WRITE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const slug = requireWikiSlug(ctx)
      const title = getStringFlag(ctx.flags, 'title')?.trim() ?? ''
      if (!title) {
        throw new CliExecutionError({
          code: 'MISSING_WIKI_TITLE',
          category: 'args',
          reason: 'Required --title "<page title>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const pageType = getStringFlag(ctx.flags, 'type')?.trim() || undefined
      const summary = getStringFlag(ctx.flags, 'summary')?.trim() || undefined
      const domain = getStringFlag(ctx.flags, 'domain')?.trim() || undefined
      const inlineMarkdown = getStringFlag(ctx.flags, 'markdown')
      const fileFlag = getStringFlag(ctx.flags, 'file')?.trim()

      let contentMd: string | undefined
      if (fileFlag) {
        const absFile = resolve(ctx.cwd, fileFlag)
        if (!existsSync(absFile)) {
          throw new CliExecutionError({
            code: 'WIKI_FILE_NOT_FOUND',
            category: 'args',
            reason: `Markdown file not found: ${absFile}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        contentMd = readFileSync(absFile, 'utf8')
      } else if (inlineMarkdown !== undefined) {
        contentMd = inlineMarkdown
      }

      if (contentMd === undefined || contentMd.trim().length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_WIKI_CONTENT',
          category: 'args',
          reason: 'Provide Markdown content via --markdown "<text>" or --file <path>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const payload: Record<string, unknown> = {
        slug,
        title,
        markdown: contentMd,
        content_md: contentMd,
        ...(pageType ? { page_type: pageType } : {}),
        ...(summary ? { summary } : {}),
        ...(domain ? { domain } : {}),
      }

      const path = controlApiPath('/opportunities/kb/wiki/page')
      if (ctx.dryRun) {
        return okResult(DISCOVER_KB_WIKI_WRITE_SPEC.id, {
          dry_run: true,
          env,
          method: 'PUT',
          path,
          payload,
        })
      }

      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'PUT', path, { body: payload })
      return okResult(DISCOVER_KB_WIKI_WRITE_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 17. discover kb wiki promote-to-skill
  registry.register(
    DISCOVER_KB_WIKI_PROMOTE_TO_SKILL_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const slug = requireWikiSlug(ctx)
      const skillId = getStringFlag(ctx.flags, 'skill')?.trim() ?? ''
      if (!skillId) {
        throw new CliExecutionError({
          code: 'MISSING_SKILL_ID',
          category: 'args',
          reason: 'Required --skill <skill_id> is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const topic = getStringFlag(ctx.flags, 'topic')?.trim() || undefined
      const title = getStringFlag(ctx.flags, 'title')?.trim() || undefined
      const append = getBooleanFlag(ctx.flags, 'append')

      const payload: Record<string, unknown> = {
        slug,
        skill_id: skillId,
        ...(topic ? { topic } : {}),
        ...(title ? { title } : {}),
        append,
      }

      const path = controlApiPath('/opportunities/kb/wiki/promote-to-skill')
      if (ctx.dryRun) {
        return okResult(DISCOVER_KB_WIKI_PROMOTE_TO_SKILL_SPEC.id, {
          dry_run: true,
          env,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'POST', path, { body: payload })
      return okResult(DISCOVER_KB_WIKI_PROMOTE_TO_SKILL_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 18. wiki eval questions
  registry.register(
    DISCOVER_KB_WIKI_EVAL_QUESTIONS_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const qs = new URLSearchParams()
      const split = getStringFlag(ctx.flags, 'split')?.trim()
      const domain = getStringFlag(ctx.flags, 'domain')?.trim()
      const q = getStringFlag(ctx.flags, 'q')?.trim()
      if (split && split !== 'all') qs.set('split', split)
      if (domain) qs.set('domain', domain)
      if (q) qs.set('q', q)
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'GET', `${controlApiPath('/opportunities/kb/wiki/eval/questions')}${suffix}`)
      return okResult(DISCOVER_KB_WIKI_EVAL_QUESTIONS_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 19. wiki eval run
  registry.register(
    DISCOVER_KB_WIKI_EVAL_RUN_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const split = getStringFlag(ctx.flags, 'split')?.trim() || 'all'
      const baseline = getStringFlag(ctx.flags, 'baseline')?.trim() || undefined
      const trigger = getStringFlag(ctx.flags, 'trigger')?.trim() || 'cli'
      const dispatchJudge = getBooleanFlag(ctx.flags, 'dispatch-judge')
      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(conn, 'POST', controlApiPath('/opportunities/kb/wiki/eval/run'), {
        body: {
          split,
          trigger,
          ...(baseline ? { baseline_run_id: baseline } : {}),
          dispatch_judge: dispatchJudge,
        },
        timeoutMs: 60_000,
      })
      return okResult(DISCOVER_KB_WIKI_EVAL_RUN_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 20. wiki eval runs
  registry.register(
    DISCOVER_KB_WIKI_EVAL_RUNS_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const limit = parseOptionalInt(ctx.flags.limit) ?? 20
      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(
        conn,
        'GET',
        `${controlApiPath('/opportunities/kb/wiki/eval/runs')}?limit=${limit}`,
      )
      return okResult(DISCOVER_KB_WIKI_EVAL_RUNS_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 21. wiki eval show
  registry.register(
    DISCOVER_KB_WIKI_EVAL_SHOW_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const runId = getStringFlag(ctx.flags, 'run')?.trim() || ctx.positionals[0]?.trim() || ''
      if (!runId) {
        throw new CliExecutionError({
          code: 'MISSING_EVAL_RUN_ID',
          category: 'args',
          reason: 'Required eval run_id is missing (pass as positional arg or --run <run_id>).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(
        conn,
        'GET',
        controlApiPath(`/opportunities/kb/wiki/eval/runs/${encodeURIComponent(runId)}`),
      )
      return okResult(DISCOVER_KB_WIKI_EVAL_SHOW_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 22. wiki eval review
  registry.register(
    DISCOVER_KB_WIKI_EVAL_REVIEW_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const runId = getStringFlag(ctx.flags, 'run')?.trim() || ctx.positionals[0]?.trim() || ''
      if (!runId) {
        throw new CliExecutionError({
          code: 'MISSING_EVAL_RUN_ID',
          category: 'args',
          reason: 'Required eval run_id is missing (pass as positional arg or --run <run_id>).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const fileFlag = getStringFlag(ctx.flags, 'file')?.trim()
      const inlineReviews = getStringFlag(ctx.flags, 'reviews')?.trim()
      let rawText = inlineReviews
      if (fileFlag) {
        const abs = resolve(ctx.cwd, fileFlag)
        if (!existsSync(abs)) {
          throw new CliExecutionError({
            code: 'REVIEWS_FILE_NOT_FOUND',
            category: 'args',
            reason: `Reviews JSON file not found: ${abs}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        rawText = readFileSync(abs, 'utf8')
      }
      if (!rawText) {
        throw new CliExecutionError({
          code: 'MISSING_REVIEWS_PAYLOAD',
          category: 'args',
          reason: 'Provide reviews JSON via --file <path> or --reviews "<json>".',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        throw new CliExecutionError({
          code: 'INVALID_REVIEWS_JSON',
          category: 'args',
          reason: 'Reviews payload is not valid JSON.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const judgedByFlag = getStringFlag(ctx.flags, 'judged-by')?.trim()
      const autoOptFlag = getBooleanFlag(ctx.flags, 'auto-optimize')
      const body = Array.isArray(parsed)
        ? {
            reviews: parsed,
            ...(judgedByFlag ? { judged_by: judgedByFlag } : {}),
            auto_optimize: autoOptFlag,
          }
        : {
            ...(parsed as Record<string, unknown>),
            ...(judgedByFlag ? { judged_by: judgedByFlag } : {}),
            ...(autoOptFlag ? { auto_optimize: true } : {}),
          }
      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(
        conn,
        'POST',
        controlApiPath(`/opportunities/kb/wiki/eval/runs/${encodeURIComponent(runId)}/reviews`),
        { body, timeoutMs: 30_000 },
      )
      return okResult(DISCOVER_KB_WIKI_EVAL_REVIEW_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )

  // 23. wiki eval optimize
  registry.register(
    DISCOVER_KB_WIKI_EVAL_OPTIMIZE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx)
      const runId = getStringFlag(ctx.flags, 'run')?.trim() || ctx.positionals[0]?.trim() || ''
      if (!runId) {
        throw new CliExecutionError({
          code: 'MISSING_EVAL_RUN_ID',
          category: 'args',
          reason: 'Required eval run_id is missing (pass as positional arg or --run <run_id>).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const force = getBooleanFlag(ctx.flags, 'force')
      const conn = resolveKbConnection(ctx, env)
      const data = await requestKbApi(
        conn,
        'POST',
        controlApiPath(`/opportunities/kb/wiki/eval/runs/${encodeURIComponent(runId)}/optimize`),
        { body: { force }, timeoutMs: 30_000 },
      )
      return okResult(DISCOVER_KB_WIKI_EVAL_OPTIMIZE_SPEC.id, data)
    },
    { service: 'wiki', owner: 'builtin' },
  )
}
