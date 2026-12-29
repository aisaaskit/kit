import type { TargetEnv } from '@aisaaskit/contracts'
export const WRANGLER_ENV_TIMEOUT_MS = 60_000
export const D1_ALREADY_EXISTS_RE = /\[code:\s*7502\]|\bcode\s*:\s*7502\b|already\s+exists/i
export interface WranglerServiceBinding {
  binding?: string
  service?: string
  environment?: string
}

export interface WranglerBindingConfig {
  name?: string
  d1_databases?: Array<{ binding: string; database_name?: string; database_id?: string }>
  r2_buckets?: Array<{ binding: string; bucket_name?: string }>
  kv_namespaces?: Array<{ binding: string; id?: string; preview_id?: string }>
  services?: WranglerServiceBinding[]
  queues?: {
    producers?: Array<{ binding: string; queue?: string }>
    consumers?: Array<{
      queue?: string
      max_batch_size?: number
      max_batch_timeout?: number
      max_retries?: number
      dead_letter_queue?: string
    }>
  }
  triggers?: {
    crons?: string[]
  }
  vars?: Record<string, string>
  routes?: Array<string | { pattern?: string }>
}

export interface WranglerConfig extends WranglerBindingConfig {
  env?: Record<string, WranglerBindingConfig>
}
export interface QueueProducerBinding {
  binding: string
  queue: string
}

export interface QueueConsumerBinding {
  queue: string
  max_batch_size?: number
  max_batch_timeout?: number
  max_retries?: number
  dead_letter_queue?: string
}

export interface EnvQueueBindings {
  producers: QueueProducerBinding[]
  consumers: QueueConsumerBinding[]
}

export interface EnvResourceSummary {
  env: TargetEnv
  worker_name: string
  d1_ids: string[]
  r2_buckets: string[]
  kv_ids: string[]
  queues: string[]
  queue_bindings: EnvQueueBindings
  crons: string[]
  vars_keys: string[]
  vars: Record<string, string>
}

export interface EnvCheckFinding {
  code: string
  severity: 'error' | 'warning'
  message: string
  file?: string
  line?: number
}

export interface CredentialPrefixIssue {
  key: string
  source: string
  detected_prefix: string
  severity: 'error' | 'warning'
  message: string
}

export type PaddleKeyPrefixStatus =
  | 'verified'
  | 'mismatch'
  | 'unknown_remote_name_only'
  | 'not_configured'

export type PaddleKeyInspectionMode = 'value_inspected_local' | 'remote_name_only'

export interface PaddleKeyInspection {
  key: string
  inspection: PaddleKeyInspectionMode
  value_inspected: boolean
  sources: string[]
  prefix_checked: boolean
  prefix_ok: boolean | null
}

export interface DeprecatedDashboardServiceBinding {
  file: string
  scope: string
  env: string | null
  binding: string
  from: string
  to: string
}

export interface PaddleCatalogPriceCheck {
  key: string
  price_id: string
  product_id: string | null
  product_name: string | null
  amount: string | null
  currency: string | null
  billing_cycle: { interval: string; frequency: number } | string | null
  status: string | null
  app_name_match: boolean | null
  amount_match?: boolean | null
  currency_match?: boolean | null
  billing_cycle_match?: boolean | null
  http_status?: number
}

export interface PaddleCatalogCheckResult {
  checked: boolean
  env: TargetEnv
  api_base_url?: string
  reason?: string
  local_app_name?: string | null
  prices: PaddleCatalogPriceCheck[]
  warnings: string[]
  errors: string[]
}

export interface TelemetryReadiness {
  env: Exclude<TargetEnv, 'local'>
  required: boolean
  ready: boolean
  dashboard_service_binding: boolean
  dashboard_url_configured: boolean
  dashboard_url_keys_found: string[]
  dashboard_token_configured: boolean
  dashboard_token_keys_found: string[]
  remote_secrets_checked: boolean
  missing: Array<'AISAAS_DASHBOARD_URL' | 'AISAAS_DASHBOARD_TOKEN'>
  remediation: string[]
}

export interface TelemetryProbeResult {
  probed: boolean
  ok: boolean
  env: Exclude<TargetEnv, 'local'>
  project_id: string
  probe_id: string
  site_url: string | null
  collect_endpoint: string | null
  collect_status: number | null
  console_verified: boolean
  console_qa_events_before: number | null
  console_qa_events_after: number | null
  console_qa_events_delta: number | null
  error?: string
}

export interface CredentialsReadiness {
  env: Exclude<TargetEnv, 'local'>
  base_url: string | null
  google_oauth_callback_url: string | null
  paddle_webhook_url: string | null
  paddle_key_prefix_ok: boolean | null
  paddle_key_prefix_status: PaddleKeyPrefixStatus
  paddle_key_inspections: PaddleKeyInspection[]
  paddle_key_prefix_notice?: string
  paddle_keys_found: string[]
  google_oauth_keys_found: string[]
  dashboard_url_configured?: boolean
  dashboard_url_keys_found?: string[]
  dashboard_token_required?: boolean
  dashboard_token_configured?: boolean
  dashboard_token_keys_found?: string[]
  remote_secrets_checked: boolean
  remote_secret_names?: string[]
  auth_fallback_used?: boolean
  note?: string
  checked_sources: string[]
  issues: CredentialPrefixIssue[]
}

export interface EnvCheckResult {
  preview_only: boolean
  resources_verified: false
  env: TargetEnv
  passed: boolean
  dashboard_binding_drift: boolean
  environments: EnvResourceSummary[]
  findings: EnvCheckFinding[]
  credentials_readiness?: CredentialsReadiness
  telemetry_readiness?: TelemetryReadiness
  telemetry_probe?: TelemetryProbeResult
  paddle_catalog_check?: PaddleCatalogCheckResult
}
export const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'PRIVATE_KEY_BLOCK', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'OPENAI_SECRET_KEY', regex: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'STRIPE_OR_PADDLE_LIVE_KEY', regex: /\b(?:sk_live_|pdl_live_apikey_)[A-Za-z0-9_-]{12,}\b/ },
  { name: 'ANTHROPIC_API_KEY', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  {
    name: 'HARDCODED_SERVER_SECRET_VAR',
    regex: /\b(?:CLOUDFLARE_API_TOKEN|PADDLE_WEBHOOK_SECRET|PADDLE_API_KEY|AUTH_SECRET|DATABASE_SECRET)\s*[:=]\s*['"][^'"]{8,}['"]/,
  },
]
export type WranglerTomlSection =
  | 'root'
  | 'vars'
  | 'd1_databases'
  | 'r2_buckets'
  | 'kv_namespaces'
  | 'services'
  | 'queues_producers'
  | 'queues_consumers'
  | 'triggers'
  | 'other'
export const PADDLE_CREDENTIAL_KEY_RE = /PADDLE.*(?:KEY|TOKEN|SECRET)/i
export const PADDLE_PRICE_ID_KEY_RE = /^PADDLE_(?:[A-Z0-9_]+_)?PRICE_ID$/i
export const PRIMARY_PADDLE_PRICE_ALIAS_GROUP = ['PADDLE_MONTHLY_PRICE_ID', 'PADDLE_PRICE_ID'] as const
export const SECONDARY_PADDLE_PRICE_KEY_RE =
  /^PADDLE_(?:LIFETIME|ONE_OFF|ONE_TIME|ANNUAL|YEARLY|PACK(?:_[A-Z0-9_]+|[A-Z0-9_]+))_PRICE_ID$/i
export const OPTIONAL_AGENT_ENV_KEYS = new Set<string>([
  'MCP_SERVER_URL',
  'MCP_SERVERS_JSON',
  'AGENT_SKILLS_JSON',
  'SANDBOX_URL',
  'SANDBOX_API_KEY',
  'AI_MODEL',
  'CF_AI_GATEWAY_ACCOUNT_ID',
  'CF_AI_GATEWAY_ID',
])
export const GOOGLE_OAUTH_KEY_RE = /^GOOGLE_CLIENT_(ID|SECRET)$/i
export const PADDLE_LIVE_PREFIX_RE = /^(pdl_live_|live_)/i
export const PADDLE_SANDBOX_PREFIX_RE = /^(pdl_sdbx_|test_)/i

export const DEPRECATED_DASHBOARD_SERVICE_NAME = 'aisaas-dashboard-sandbox'
export const CANONICAL_DASHBOARD_SERVICE_NAME = 'aisaas-dashboard'
export type EnvStdinOverride = (() => Promise<string> | string) | NodeJS.ReadableStream | null
export interface CommercePaddlePlan {
  id: string
  label: string
  mode: 'subscription' | 'one_time'
  interval: 'month' | 'year' | 'one_time'
  amount_cents: number
  currency: string
  price_env_keys: string[]
}

export interface PaddleCatalogProvisionedPrice {
  plan_id: string
  label: string
  price_id: string
  env_keys: string[]
  amount_cents: number
  currency: string
  interval: 'month' | 'year' | 'one_time'
  action: 'reused' | 'created'
}

export interface PaddleCatalogProvisionResult {
  api_base_url: string
  product_id: string
  product_name: string
  product_action: 'reused' | 'created'
  prices: PaddleCatalogProvisionedPrice[]
  price_secrets: Record<string, string>
}

export interface PaddleSecretsSyncResult {
  provider: 'paddle'
  env: 'sandbox' | 'production'
  vault_env: 'sandbox' | 'production'
  dry_run: boolean
  values_masked: true
  zero_temp_files: true
  vault_keys: string[]
  synced_keys: string[]
  secret_count: number
  skipped_optional_keys: string[]
  provision_catalog: boolean
  planned_catalog_plans?: CommercePaddlePlan[]
  catalog?: Omit<PaddleCatalogProvisionResult, 'price_secrets'>
  auth_fallback_used: boolean
  cloudflare_plan: {
    worker_name: string | null
    command: string[]
    stdin_format: 'json'
  }
  notices: string[]
}
export interface ResolvedWranglerEnvArgs {
  configPath: string | null
  workerName: string | null
  hasExplicitEnvBlock: boolean
  envArgs: string[]
}
export const WRANGLER_ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g
export const WRANGLER_NOISE_LINE_RE =
  /If you think this is a bug|Please create an issue|workers-sdk\/issues|Note that there is a newer version|To install the latest version|Logs were written to|^\s*⛅️?\s*wrangler\b|^\s*[─━=-]{4,}\s*$/i
export const WRANGLER_ERROR_PRIORITY_RE =
  /✘\s*\[ERROR\]|\bERROR\b|Authentication error|\bcode:\s*\d+/i
export interface RemoteWorkerSecretListResult {
  names: string[]
  authFallbackUsed: boolean
  command: string[]
  workerName: string | null
}
export interface LocalPriceExpectation {
  amount_cents?: number
  currency?: string
  interval?: 'month' | 'year' | 'one_time'
}

export interface LocalPaddleCatalogMetadata {
  appNames: string[]
  primaryAppName: string | null
  expectedCurrency: string | null
  planExpectations: Record<string, LocalPriceExpectation>
}

export const GENERIC_BILLING_TOKENS = new Set([
  'pro',
  'monthly',
  'month',
  'yearly',
  'annual',
  'lifetime',
  'pass',
  'plan',
  'subscription',
  'pack',
  'starter',
  'plus',
  'team',
  'enterprise',
  'basic',
  'standard',
  'premium',
  'tier',
  'billing',
  'app',
  'saas',
  'tool',
  'tools',
  'the',
  'for',
  'and',
  'with',
  'one',
  'time',
  'sandbox',
  'production',
  'prod',
  'live',
])
export const SECRET_KEY_NAME_RE = /^[A-Z][A-Z0-9_]*$/
export const SECRET_CLASSIFY_RE = /(?:SECRET|TOKEN|KEY|PASSWORD|PRIVATE|WEBHOOK|CREDENTIALS)/i
export const ENV_PLAIN_SAFE_RE = /^[^\s#'"`\\$]+$/
export const ENV_DISALLOWED_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f]/
