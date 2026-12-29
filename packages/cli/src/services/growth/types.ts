export const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])

export interface ControlPlaneConnection {
  baseUrl: string
  token: string
  env?: string
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}

export const DISTRIBUTION_CHANNEL_ALIASES: Readonly<Record<string, string>> = {
  'chrome-web-store': 'chrome_web_store',
  chromewebstore: 'chrome_web_store',
  cws: 'chrome_web_store',
  github: 'github_pr',
  'github-pr': 'github_pr',
  pr: 'github_pr',
  'product-hunt': 'producthunt',
  ph: 'producthunt',
  'hacker-news': 'hackernews',
  'show-hn': 'hackernews',
  hn: 'hackernews',
  'indie-hackers': 'indiehackers',
  ih: 'indiehackers',
  twitter: 'x',
}

export interface CwsBotInstallInflationAlert {
  code: 'cws_bot_install_inflation'
  severity: 'P2'
  source: 'cws'
  project_id?: string
  title: string
  message: string
  metrics: {
    installs: number
    pageViews: number
    install_to_pageview_ratio: number
    latestUsers7d: number
    extension_usage?: number
  }
  true_activation_metrics: readonly ['latestUsers7d', 'extension_usage']
  recommendation: string
}

export interface CwsDiagnostics {
  bot_install_inflation_suspected: boolean
  code?: 'cws_bot_install_inflation'
  severity?: 'P2'
  installs: number
  page_views: number
  install_to_pageview_ratio: number
  latest_users_7d: number
  extension_usage?: number
  true_activation_metrics: readonly ['latestUsers7d', 'extension_usage']
  message: string
}

export interface McpFunnelSummary {
  handshakes: number
  tool_calls: number
  tool_successes: number
  tool_errors: number
  handshake_to_call_pct: number | null
  tool_success_rate_pct: number | null
}

export const HANDSHAKE_METHOD_NAMES = new Set([
  'initialize',
  'tools/list',
  'ping',
  'discover',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
])

export interface RevenueWindowNormalizationOptions {
  startAt?: string
  endAt?: string
  timezone?: string
}

export interface NormalizedRevenueWindowResult {
  revenue: unknown
  windowSynthesized: boolean
}

export interface EconomicsWindowQuery {
  days: number
  start_at?: string
  end_at?: string
  timezone?: string
}

export type EconomicsCompletenessStatus =
  | 'complete'
  | 'truncated'
  | 'missing_snapshot'
  | 'delayed'
  | 'no_samples'
  | 'incomplete'

export interface SuppressedEconomicsRecommendation {
  source: 'unit_economics' | 'revenue'
  recommendation: unknown
  suppressed_reason: string
  completeness_status: EconomicsCompletenessStatus
}

export interface EconomicsDataCompleteness {
  complete: boolean
  status: EconomicsCompletenessStatus
  truncated: boolean
  window_aligned: boolean
  window_synthesized: boolean
  missing_sources: string[]
  missing_snapshots: string[]
  delayed: boolean
  no_samples: boolean
  verified_zero: boolean
  automated_decisions_allowed: boolean
  reasons: string[]
}

export interface ExtractedWindowMeta {
  days?: number
  window_from?: string
  window_to?: string
  timezone?: string
}

export const STOP_EXPERIMENT_VERDICTS = [
  'win',
  'loss',
  'inconclusive',
  'rollback',
  'keep',
  'improved',
  'regressed',
  'unchanged',
] as const

export interface LocalReleaseEntry {
  release_id: string
  env?: string
  commit_sha?: string
  deployed_at?: string
  created_at?: string
}

export const BLOCKED_CRED_EXEC_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
])

export const CONSOLE_BEARER_ENV_KEYS = [
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_BOOTSTRAPPED_TOKEN',
] as const

export type PromoteSiteType = 'tool' | 'ai_tool' | 'game_portal'

export interface PromoteAppContext {
  app_id: string
  name: string
  domain: string | null
  base_url: string
  site_type: PromoteSiteType
  tagline: string
  summary: string
  key_routes: string[]
  og_image_url: string | null
  pricing_url: string | null
  has_free_tier: boolean
  has_mcp?: boolean
  has_extension?: boolean
}
