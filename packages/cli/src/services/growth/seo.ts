import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { loadAppLinksState } from '../../core/app-links.js'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../core/argv.js'
import {
  buildGeoEvolveCreditPreflight,
  buildGeoSweepCreditPreflight,
  parseGeoSweepEngines,
  probeConsoleWalletBalance,
  unavailableWallet,
} from '../../core/credit-preflight.js'
import { CliExecutionError, okResult, type CommandResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
import {
  buildSeoMatrixSiteRow,
  executeIndexNowPush,
  normalizeDomainHost,
  probeLiveSiteSeoSignals,
  runWithConcurrency,
  summarizeSeoMatrix,
  type SeoMatrixProjectMeta,
} from './seo-growth-ops.js'
import {
  isUnmatchedRoute404,
  loadJsonFileInput,
  parsePositiveInt,
  parseStringList,
  requestDashboard,
  requireAppId,
  resolveDashboardConnection,
  resolveRemoteEnv,
  wrapDashboardError,
} from './client.js'

export const GROWTH_SEO_SPEC: CommandSpec = {
  id: 'growth.seo',
  path: ['growth', 'seo'],
  summary: 'Inspect Google Search Console clicks/impressions/CTR, Google & Bing index coverage, OpenSEO AI visibility & rankings, and unindexed URL samples',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'Lookback window in days (default: 7)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      gsc: { type: 'object' },
      gsc_clicks: { type: 'number' },
      gsc_impressions: { type: 'number' },
      indexing: { type: 'object' },
      indexing_summary: { type: 'object' },
      top_queries: { type: 'array' },
      openseo: { type: 'object' },
      geo_sweep: { type: 'object' },
      unindexed_urls: { type: 'array' },
      unindexed_sample: { type: 'array' },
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
  useWhen: ['Reviewing search indexing health, OpenSEO AI visibility/rankings, high-rank zero-click queries, and unindexed pages'],
  avoidWhen: [],
  examples: ['aisaaskit growth seo --project chaos --days 7 --env production --json'],
}

const GROWTH_INDEXNOW_INPUT_PROPERTIES = {
  project: { type: 'string', description: 'Optional linked project ID to resolve default domain & public directory' },
  domain: { type: 'string', description: 'Target site domain (e.g. aisaaskit.app)' },
  env: {
    type: 'string',
    enum: ['sandbox', 'production'],
    default: 'production',
    description: 'Target environment for Console DB Vault credential resolution (default: production)',
  },
  urls: { type: 'string', description: 'Comma-separated URLs or JSON array of URLs to submit' },
  sitemap: { type: 'string', description: 'Sitemap XML URL to crawl and push (supports sitemapindex; pass bare --sitemap with --domain to use https://<domain>/sitemap.xml)' },
  key: { type: 'string', description: '32-char hex IndexNow verification key (auto-detected from --public-dir or INDEXNOW_KEY env when omitted)' },
  'public-dir': {
    type: 'string',
    description: 'Directory containing <32-hex-key>.txt verification file (defaults to ./public, ./worker/public, ./web/public)',
  },
  'key-location': { type: 'string', description: 'Explicit IndexNow key file URL (default: https://<domain>/<key>.txt)' },
  'with-bing': {
    type: 'boolean',
    description: 'Also submit via Bing Webmaster SubmitUrlBatch using bing_api_key from Console DB Vault (falls back to SubmitFeed on quota limit)',
  },
  file: { type: 'string', description: 'Optional JSON payload file containing urls/key/domain/sitemap' },
  'allow-insecure-http': { type: 'boolean', description: 'Allow http:// Console URL for local testing' },
} as const

const GROWTH_INDEXNOW_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    dry_run: { type: 'boolean' },
    submitted: { type: 'boolean' },
    domain: { type: 'string' },
    host: { type: 'string' },
    app_id: { type: ['string', 'null'] },
    env: { type: 'string' },
    key_source: { type: 'string' },
    key_location: { type: 'string' },
    sitemap_url: { type: ['string', 'null'] },
    url_count: { type: 'number' },
    urls: { type: 'array' },
    indexnow: { type: 'object' },
    bing: { type: 'object' },
  },
}

export const GROWTH_INDEXNOW_SPEC: CommandSpec = {
  id: 'growth.indexnow',
  path: ['growth', 'indexnow'],
  summary:
    'Push sitemap or explicit URLs to IndexNow (auto-detecting 32-char hex key under --public-dir) and optionally Bing Webmaster API via Console DB Vault with SubmitFeed quota fallback',
  inputSchema: {
    type: 'object',
    properties: GROWTH_INDEXNOW_INPUT_PROPERTIES,
  },
  outputSchema: GROWTH_INDEXNOW_OUTPUT_SCHEMA,
  effects: { local: 'read', remote: 'write' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read', 'network.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Pushing newly published or updated canonical URLs or full sitemaps to IndexNow and Bing Webmaster Tools right after deployment'],
  avoidWhen: ['Submitting non-canonical, staging, or noindex URLs'],
  examples: [
    'aisaaskit growth indexnow --domain aisaaskit.app --urls https://aisaaskit.app/ --with-bing --dry-run --json',
    'aisaaskit growth indexnow --domain aisaaskit.app --env production --sitemap https://aisaaskit.app/sitemap.xml --public-dir ./public --with-bing --json',
    'aisaaskit growth indexnow --project my-app --env production --urls https://my-app.com/,https://my-app.com/tools --key my-key --dry-run --json',
  ],
}

export const GROWTH_SEO_VERIFY_SPEC: CommandSpec = {
  id: 'growth.seo.verify',
  path: ['growth', 'seo-verify'],
  summary:
    'Issue verification tokens or execute automated Google Search Console + Bing Webmaster site verification, sitemap submission, and collector onboarding (0 cr · BYO GSC/Bing, included in Pro)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      engines: { type: 'string', description: 'Comma-separated engines: gsc,bing (default: gsc,bing)' },
      action: { type: 'string', enum: ['token', 'verify', 'submit_sitemap'], default: 'verify', description: 'Action: token (fetch verification files), verify (verify + register + submit sitemap + enable collectors), or submit_sitemap' },
      domain: { type: 'string', description: 'Optional domain override' },
      'gsc-property': { type: 'string', description: 'Optional GSC property URL override' },
      sitemap: { type: 'string', description: 'Optional sitemap URL override' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, engines: { type: 'object' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Onboarding a newly deployed production domain into Google Search Console and Bing Webmaster Tools via API (0 cr · BYO GSC/Bing, included in Pro)'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth seo-verify --project aisaaskit --action token --json',
    'aisaaskit growth seo-verify --project aisaaskit --action verify --engines gsc,bing --json',
  ],
}

export const GROWTH_EVAL_SPEC: CommandSpec = {
  id: 'growth.eval',
  path: ['growth', 'eval'],
  summary: 'Trigger on-demand SEO/GEO rubric v5 evaluation for a project in Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, eval: { type: 'object' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running an immediate SEO/GEO rubric v5 health & score check after a deployment'],
  avoidWhen: [],
  examples: ['aisaaskit growth eval --project chaos --env production --json'],
}

export const GROWTH_UPTIME_SPEC: CommandSpec = {
  id: 'growth.uptime',
  path: ['growth', 'uptime'],
  summary: 'Trigger on-demand live HTTP uptime probe for one project or the entire fleet in Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID (omit for all projects)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying live availability and latency of production sites from Control Plane'],
  avoidWhen: [],
  examples: ['aisaaskit growth uptime --project my-app --env production --json'],
}

export const GROWTH_GEO_SWEEP_SPEC: CommandSpec = {
  id: 'growth.geo.sweep',
  path: ['growth', 'geo', 'sweep'],
  summary:
    'Dispatch a multi-engine GEO visibility prompt sweep in Control Plane (Platform-Managed only: Perplexity 1 cr, ChatGPT/Gemini/Claude 2 cr each; 7 cr full 4-engine/prompt; use --dry-run for 0 cr estimate)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      engines: {
        type: 'string',
        description:
          'Comma-separated AI engines: perplexity (1 cr), chatgpt (2 cr), gemini/google_aio (2 cr), claude (2 cr). Defaults to all 4 engines (7 cr / prompt).',
      },
      'prompt-ids': {
        type: 'string',
        description: 'Optional comma-separated GEO prompt IDs to sweep',
      },
      prompts: {
        type: 'number',
        description: 'Estimated number of prompts for pre-flight credit calculation (defaults to prompt-ids count or 1)',
      },
      'max-prompts': { type: 'number', description: 'Optional max prompts cap per run' },
      'max-credits': { type: 'number', description: 'Optional max credits cap per run' },
      inline: { type: 'boolean', description: 'Execute sweep inline instead of queuing asynchronously' },
      byok: {
        type: 'boolean',
        description:
          'Unsupported for Console-hosted GEO sweeps (fails closed with GEO_SWEEP_BYOK_NOT_SUPPORTED instead of silently charging platform credits; use BYOK with `discover keywords`)',
      },
      'dry-run': {
        type: 'boolean',
        description: 'Zero-credit preview returning per-engine credit breakdown and current Console wallet balance',
      },
    },
    required: ['project'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      engines: { type: 'array' },
      cost_estimate: { type: 'object' },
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
  useWhen: [
    'Running or previewing multi-engine AI citation sweeps (Perplexity 1 cr, ChatGPT/Gemini/Claude 2 cr each; use --dry-run first for 0 cr estimate)',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit growth geo sweep --project my-app --engines perplexity,chatgpt,gemini,claude --dry-run --json',
    'aisaaskit growth geo sweep --project my-app --engines perplexity,claude --prompts 5 --dry-run --json',
    'aisaaskit growth geo sweep --project my-app --env production --json',
  ],
}

export const GROWTH_GEO_EVOLVE_SPEC: CommandSpec = {
  id: 'growth.geo.evolve',
  path: ['growth', 'geo-evolve'],
  summary:
    'Run autonomous GEO evaluation + deduplicated SEO/GEO evolution ticket loop in Control Plane (Platform-Managed: 1 cr / run; --dry-run is 0 cr)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID (omit for all active sites)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
      'dry-run': { type: 'boolean', description: 'Zero-credit preview returning estimated credits (1 cr) and current wallet balance without charging or creating tickets' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      cost_estimate: { type: 'object' },
      evaluated: { type: 'number' },
      tickets_created: { type: 'number' },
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
  useWhen: ['Evaluating live GEO scores across prod sites and emitting deduplicated optimization tickets (1 cr / run; 0 cr with --dry-run)'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth geo-evolve --env production --dry-run --json',
    'aisaaskit growth geo-evolve --env production --json',
  ],
}

export const GROWTH_SEO_MATRIX_SPEC: CommandSpec = {
  id: 'growth.seo.matrix',
  path: ['growth', 'seo-matrix'],
  summary:
    'Generate a joint SEO/GEO matrix combining Console GSC/indexing/OpenSEO telemetry with live HTTP probes (max-image-preview:large, image sitemap, hreflang, og:image, AI crawlers, llms.txt)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional single or comma-separated project IDs (omit to scan all active production projects in Console)' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
      days: { type: 'number', description: 'GSC/telemetry lookback window in days (default: 28)' },
      'live-probe': { type: 'boolean', default: true, description: 'Enable concurrent live HTTP probes on homepage, sitemap.xml, robots.txt, and llms.txt (default: true; pass --live-probe=false or --no-live-probe to disable)' },
      'no-live-probe': { type: 'boolean', description: 'Disable live HTTP probes and use Console telemetry only' },
      concurrency: { type: 'number', description: 'Max concurrent sites to query/probe (default: 4)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      days: { type: 'number' },
      live_probe: { type: 'boolean' },
      totals: { type: 'object' },
      sites: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'network.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running cross-site or single-site 2025-2026 SEO + GEO war-room audits merging GSC, indexing, OpenSEO AI visibility, and live HTML/sitemap/robots/llms probes'],
  avoidWhen: [],
  examples: [
    'aisaaskit growth seo-matrix --project my-app --env production --json',
    'aisaaskit growth seo-matrix --env production --days 28 --live-probe',
  ],
}

// Handler for `growth indexnow`
const executeGrowthIndexNowCommand = async (
  ctx: CommandContext,
  commandId: string,
) => {
  const env = resolveRemoteEnv(ctx, 'production')
  const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
  const appId = (
    getStringFlag(ctx.flags, 'project') ??
    ctx.project ??
    (typeof fileData.app === 'string' ? fileData.app : undefined) ??
    (typeof fileData.project === 'string' ? fileData.project : undefined) ??
    ''
  ).trim()
  const linked = appId ? loadAppLinksState().apps?.[appId] : undefined
  const domain =
    (
      getStringFlag(ctx.flags, 'domain') ??
      (typeof fileData.domain === 'string' ? fileData.domain : undefined) ??
      linked?.domain ??
      ''
    ).trim() || undefined
  const key =
    (
      getStringFlag(ctx.flags, 'key') ??
      (typeof fileData.key === 'string' ? fileData.key : undefined) ??
      ''
    ).trim() || undefined
  const keyLocation =
    (
      getStringFlag(ctx.flags, 'key-location') ??
      (typeof fileData.key_location === 'string' ? fileData.key_location : undefined) ??
      (typeof fileData['key-location'] === 'string' ? String(fileData['key-location']) : undefined) ??
      ''
    ).trim() || undefined

  const rawSitemapFlag = ctx.flags.sitemap
  let sitemapUrl =
    getStringFlag(ctx.flags, 'sitemap')?.trim() ||
    (typeof fileData.sitemap === 'string' ? fileData.sitemap.trim() : undefined) ||
    undefined
  if (!sitemapUrl && rawSitemapFlag === true && domain) {
    sitemapUrl = `https://${normalizeDomainHost(domain)}/sitemap.xml`
  }

  const rawUrls = ctx.flags.urls ?? fileData.urls ?? fileData.url_list ?? fileData.urlList
  const urls = parseStringList(rawUrls)
  const withBing = getBooleanFlag(ctx.flags, 'with-bing')
  const explicitPublicDir = getStringFlag(ctx.flags, 'public-dir')?.trim()

  const baseDir =
    linked?.local_dir && existsSync(linked.local_dir)
      ? resolve(linked.local_dir)
      : resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
  const publicDirs = explicitPublicDir
    ? [resolve(ctx.cwd, explicitPublicDir)]
    : [
        resolve(baseDir, 'public'),
        resolve(baseDir, 'site', 'public'),
        resolve(baseDir, 'worker', 'public'),
        resolve(baseDir, 'web', 'public'),
        resolve(baseDir, 'apps', 'web', 'public'),
        resolve(baseDir, 'dist'),
        resolve(baseDir, 'dist', 'client'),
        resolve(baseDir, 'site', 'dist'),
        baseDir,
      ]

  const flagUrl = getStringFlag(ctx.flags, 'url')?.trim()
  const flagToken = getStringFlag(ctx.flags, 'token')?.trim()
  const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')

  try {
    const result = await executeIndexNowPush({
      domain,
      key,
      keyLocation,
      publicDirs,
      sitemapUrl,
      urls,
      withBing,
      dryRun: ctx.dryRun,
      env,
      consoleOpts: {
        ...(flagUrl ? { url: flagUrl } : {}),
        ...(flagToken ? { token: flagToken } : {}),
        ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      },
    })

    const output = {
      ...result,
      submitted: result.indexnow.submitted,
      app_id: appId || null,
      env,
      ...(result.indexnow.http_status !== undefined ? { http_status: result.indexnow.http_status } : {}),
    }

    const notices: string[] = []
    if (result.dry_run) {
      notices.push('Dry-run preview: no IndexNow or Bing Webmaster submission sent.')
    }
    if (result.bing.enabled && result.bing.fallback_used) {
      notices.push(
        `Bing SubmitUrlBatch quota reached; automatically fell back to SubmitFeed (${result.bing.feed_url ?? ''}).`,
      )
    }
    if (!result.dry_run && (!result.indexnow.submitted || (result.bing.enabled && !result.bing.submitted))) {
      const reasons = [
        !result.indexnow.submitted ? `indexnow: ${result.indexnow.error ?? 'failed'}` : null,
        result.bing.enabled && !result.bing.submitted ? `bing: ${result.bing.error ?? 'failed'}` : null,
      ].filter(Boolean)
      throw new CliExecutionError({
        code: 'INDEXNOW_PUSH_FAILED',
        category: 'remote',
        reason: reasons.join('; '),
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        data: output,
      })
    }

    return okResult(commandId, output, {
      verdict: 'passed',
      ...(notices.length > 0 ? { notices } : {}),
    })
  } catch (err) {
    if (err instanceof CliExecutionError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    let code: string | null = null
    if (/No URLs to submit/i.test(msg)) code = 'MISSING_URLS'
    else if (/Invalid URL|Unsupported URL/i.test(msg)) code = 'INVALID_URL'
    else if (/URL host mismatch/i.test(msg)) code = 'INDEXNOW_HOST_MISMATCH'
    else if (/IndexNow key not found/i.test(msg)) code = 'MISSING_INDEXNOW_KEY'
    else if (/Unable to determine target/i.test(msg)) code = 'INVALID_INDEXNOW_PUSH_ARGS'

    throw new CliExecutionError({
      code: code ?? 'INDEXNOW_PUSH_FAILED',
      category: code ? 'args' : 'remote',
      reason: msg,
      exitCode: code ? EXIT_CODES.INVALID_ARGS : EXIT_CODES.EXECUTION_FAILED,
    })
  }
}

function parseSeoDaysFlag(raw: FlagValue | undefined, fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw === 'boolean') {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${String(raw)}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const str = String(Array.isArray(raw) ? raw[raw.length - 1] : raw).trim()
  if (!/^-?\d+$/.test(str)) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${str}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const parsed = Number.parseInt(str, 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Invalid value "${str}" for --days. Expected an integer between 1 and 365.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return parsed
}

export async function handleGrowthSeo(ctx: CommandContext): Promise<CommandResult> {
  const appId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const days = parseSeoDaysFlag(ctx.flags.days, 7)
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    const qs = new URLSearchParams({ days: String(days) })
    let data: unknown
    try {
      data = await requestDashboard(
        conn,
        'GET',
        projectApiPath(appId, env, `/seo?${qs.toString()}`),
      )
    } catch (err) {
      if (isUnmatchedRoute404(err)) {
        data = await requestDashboard(
          conn,
          'GET',
          projectApiPath(appId, env, `/seo/performance?${qs.toString()}`),
        )
      } else {
        throw err
      }
    }
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const rec = data as Record<string, unknown>
      const gsc = rec.gsc && typeof rec.gsc === 'object' ? (rec.gsc as Record<string, unknown>) : null
      const normalized: Record<string, unknown> = {
        ...rec,
        ...(rec.gsc_clicks === undefined && typeof gsc?.clicks === 'number'
          ? { gsc_clicks: gsc.clicks }
          : {}),
        ...(rec.gsc_impressions === undefined && typeof gsc?.impressions === 'number'
          ? { gsc_impressions: gsc.impressions }
          : {}),
        ...(rec.unindexed_sample === undefined && Array.isArray(rec.unindexed_urls)
          ? { unindexed_sample: rec.unindexed_urls }
          : {}),
      }
      return okResult(GROWTH_SEO_SPEC.id, normalized)
    }
    return okResult(GROWTH_SEO_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthIndexNow(ctx: CommandContext): Promise<CommandResult> {
  return executeGrowthIndexNowCommand(ctx, GROWTH_INDEXNOW_SPEC.id)
}

export async function handleGrowthSeoVerify(ctx: CommandContext): Promise<CommandResult> {
  const projectId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const engines = parseStringList(getStringFlag(ctx.flags, 'engines') ?? 'gsc,bing')
  const action = getStringFlag(ctx.flags, 'action')?.trim() || 'verify'
  const domain = getStringFlag(ctx.flags, 'domain')?.trim()
  const gscProperty = getStringFlag(ctx.flags, 'gsc-property')?.trim()
  const sitemapUrl = getStringFlag(ctx.flags, 'sitemap')?.trim()
  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(conn, 'POST', controlApiPath('/seo/verify'), {
      project_id: projectId,
      env,
      engines,
      action,
      ...(domain ? { domain } : {}),
      ...(gscProperty ? { gsc_property: gscProperty } : {}),
      ...(sitemapUrl ? { sitemap_url: sitemapUrl } : {}),
    })
    return okResult(GROWTH_SEO_VERIFY_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthEval(ctx: CommandContext): Promise<CommandResult> {
  const projectId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(conn, 'POST', controlApiPath('/eval/run'), {
      project_id: projectId,
      env,
    })
    return okResult(GROWTH_EVAL_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthUptime(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveRemoteEnv(ctx, 'production')
  const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
  const conn = resolveDashboardConnection(ctx, env)!
  try {
    const data = await requestDashboard(conn, 'POST', controlApiPath('/uptime/check'), {
      env,
      ...(projectId ? { project_id: projectId } : {}),
    })
    return okResult(GROWTH_UPTIME_SPEC.id, data)
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthGeoSweep(ctx: CommandContext): Promise<CommandResult> {
  const projectId = requireAppId(ctx, { allowPositional: true })
  const env = resolveRemoteEnv(ctx, 'production')
  const dryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))
  const isByok = getBooleanFlag(ctx.flags, 'byok')
  if (isByok) {
    throw new CliExecutionError({
      code: 'GEO_SWEEP_BYOK_NOT_SUPPORTED',
      category: 'validation',
      reason:
        'Console-hosted multi-engine GEO Sweep does not support --byok yet and runs strictly in Platform-Managed credits mode (Perplexity 1 cr, ChatGPT/Gemini/Claude 2 cr each; 7 cr full 4-engine/prompt). Refusing to dispatch so platform credits are never silently deducted.',
      hint: 'Remove --byok and pass --dry-run to preview Platform-Managed credit cost, or use local BYOK (`0 cr`) with `aisaaskit discover keywords`.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const rawEngines = getStringFlag(ctx.flags, 'engines')
  const engines = parseGeoSweepEngines(rawEngines)
  if (rawEngines && engines.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_GEO_ENGINES',
      category: 'args',
      reason: `Invalid --engines "${rawEngines}". Allowed engines: perplexity, chatgpt, gemini (google_aio), claude.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const promptIds = parseStringList(getStringFlag(ctx.flags, 'prompt-ids') ?? '')
  const explicitPromptCount = ctx.flags.prompts !== undefined ? parsePositiveInt(ctx.flags.prompts, 1) : undefined
  const maxPrompts =
    ctx.flags['max-prompts'] !== undefined ? parsePositiveInt(ctx.flags['max-prompts'], 0) : undefined
  const maxCredits =
    ctx.flags['max-credits'] !== undefined ? parsePositiveInt(ctx.flags['max-credits'], 0) : undefined
  const executeInline = getBooleanFlag(ctx.flags, 'inline')

  const estimatedPromptCount =
    explicitPromptCount ?? (promptIds.length > 0 ? promptIds.length : maxPrompts && maxPrompts > 0 ? maxPrompts : 1)

  let conn = null
  try {
    conn = resolveDashboardConnection(ctx, env)
  } catch (err) {
    if (!dryRun) throw err
  }

  const wallet =
    !isByok && conn
      ? await probeConsoleWalletBalance(conn)
      : unavailableWallet(isByok ? 'byok_mode' : 'not_configured')

  const costEstimate = buildGeoSweepCreditPreflight({
    engines,
    promptCount: estimatedPromptCount,
    billingMode: isByok ? 'byok' : 'platform_managed',
    wallet,
    dryRun,
  })

  if (dryRun) {
    return okResult(
      GROWTH_GEO_SWEEP_SPEC.id,
      {
        ok: true,
        dry_run: true,
        project_id: projectId,
        env,
        engines,
        prompt_count: estimatedPromptCount,
        ...(promptIds.length > 0 ? { prompt_ids: promptIds } : {}),
        billing_mode: costEstimate.billing_mode,
        cost_estimate: costEstimate,
      },
      { notices: [costEstimate.summary] },
    )
  }

  try {
    const data = await requestDashboard(conn!, 'POST', controlApiPath('/geo/sweeps/dispatch'), {
      project_id: projectId,
      env,
      engines,
      ...(promptIds.length > 0 ? { prompt_ids: promptIds } : {}),
      ...(maxPrompts && maxPrompts > 0 ? { max_prompts_per_run: maxPrompts } : {}),
      ...(maxCredits && maxCredits > 0 ? { max_credits_per_run: maxCredits } : {}),
      ...(executeInline ? { execute_inline: true } : {}),
      dry_run: false,
    })
    return okResult(
      GROWTH_GEO_SWEEP_SPEC.id,
      data && typeof data === 'object' && !Array.isArray(data)
        ? { ...(data as Record<string, unknown>), cost_estimate: costEstimate }
        : data,
      { notices: [costEstimate.summary] },
    )
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthGeoEvolve(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveRemoteEnv(ctx, 'production')
  const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
  const dryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))

  let conn = null
  try {
    conn = resolveDashboardConnection(ctx, env)
  } catch (err) {
    if (!dryRun) throw err
  }

  const wallet = conn ? await probeConsoleWalletBalance(conn) : unavailableWallet('not_configured')
  const costEstimate = buildGeoEvolveCreditPreflight({ wallet, dryRun })

  if (dryRun) {
    return okResult(
      GROWTH_GEO_EVOLVE_SPEC.id,
      {
        ok: true,
        dry_run: true,
        env,
        ...(projectId ? { project_id: projectId } : {}),
        evaluated: 0,
        tickets_created: 0,
        cost_estimate: costEstimate,
      },
      { notices: [costEstimate.summary] },
    )
  }

  try {
    const data = await requestDashboard(conn!, 'POST', controlApiPath('/geo/evolve'), {
      env,
      ...(projectId ? { project_id: projectId } : {}),
    })
    return okResult(
      GROWTH_GEO_EVOLVE_SPEC.id,
      data && typeof data === 'object' && !Array.isArray(data)
        ? { ...(data as Record<string, unknown>), cost_estimate: costEstimate }
        : data,
      { notices: [costEstimate.summary] },
    )
  } catch (err) {
    wrapDashboardError(err)
  }
}

export async function handleGrowthSeoMatrix(ctx: CommandContext): Promise<CommandResult> {
  const env = resolveRemoteEnv(ctx, 'production')
  const days = parseSeoDaysFlag(ctx.flags.days, 28)
  const rawConcurrency = parsePositiveInt(ctx.flags.concurrency, 4)
  const concurrency = Math.max(1, Math.min(10, rawConcurrency))
  const liveProbeEnabled = getBooleanFlag(ctx.flags, 'no-live-probe')
    ? false
    : ctx.flags['live-probe'] === undefined
      ? true
      : getBooleanFlag(ctx.flags, 'live-probe')
  const explicitProjects = parseStringList(getStringFlag(ctx.flags, 'project') ?? '')
  const conn = resolveDashboardConnection(ctx, env)!

  try {
    let projectMetas: SeoMatrixProjectMeta[] = []
    const listRes = await requestDashboard<{ projects?: Array<Record<string, unknown>> }>(
      conn,
      'GET',
      controlApiPath('/projects'),
    )

    const catalogById = new Map<string, SeoMatrixProjectMeta>()
    for (const p of listRes.projects ?? []) {
      const pid = String(p.project_id ?? p.app_id ?? '').trim()
      if (!pid) continue
      catalogById.set(pid, {
        project_id: pid,
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : pid,
        domain: typeof p.domain === 'string' && p.domain.trim() ? normalizeDomainHost(p.domain) : null,
        site_type: typeof p.site_type === 'string' ? p.site_type : null,
        is_frozen: Boolean(p.is_frozen),
        status: typeof p.status === 'string' ? p.status : null,
      })
    }

    if (explicitProjects.length > 0) {
      const linkedApps = loadAppLinksState().apps ?? {}
      projectMetas = explicitProjects.map((pid) => {
        const fromConsole = catalogById.get(pid)
        if (fromConsole) return fromConsole
        const linked = linkedApps[pid]
        return {
          project_id: pid,
          name: pid,
          domain: linked?.domain ? normalizeDomainHost(linked.domain) : null,
        }
      })
    } else {
      projectMetas = [...catalogById.values()].filter((p) => {
        const st = (p.status ?? '').toLowerCase()
        if (st === 'archived' || st === 'deleted' || st === 'inactive') return false
        return Boolean(p.domain)
      })
    }

    const qs = new URLSearchParams({ days: String(days) })
    const rows = await runWithConcurrency(projectMetas, concurrency, async (proj) => {
      const seoPromise = (async (): Promise<{ data: Record<string, unknown> | null; error?: string }> => {
        try {
          const data = await requestDashboard<Record<string, unknown>>(
            conn,
            'GET',
            projectApiPath(proj.project_id, env, `/seo?${qs.toString()}`),
          )
          return { data }
        } catch (err) {
          if (isUnmatchedRoute404(err)) {
            try {
              const data = await requestDashboard<Record<string, unknown>>(
                conn,
                'GET',
                projectApiPath(proj.project_id, env, `/seo/performance?${qs.toString()}`),
              )
              return { data }
            } catch (err2) {
              return { data: null, error: err2 instanceof Error ? err2.message : String(err2) }
            }
          }
          return { data: null, error: err instanceof Error ? err.message : String(err) }
        }
      })()

      const probePromise =
        liveProbeEnabled && proj.domain
          ? probeLiveSiteSeoSignals(proj.domain)
          : Promise.resolve(null)

      const [seoRes, probeRes] = await Promise.all([seoPromise, probePromise])
      return buildSeoMatrixSiteRow(proj, seoRes.data, probeRes, seoRes.error)
    })

    const totals = summarizeSeoMatrix(rows)
    return okResult(
      GROWTH_SEO_MATRIX_SPEC.id,
      {
        env,
        days,
        live_probe: liveProbeEnabled,
        generated_at: new Date().toISOString(),
        project_count: rows.length,
        totals,
        sites: rows,
      },
      { verdict: 'passed' },
    )
  } catch (err) {
    wrapDashboardError(err)
  }
}
