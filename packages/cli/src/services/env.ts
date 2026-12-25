import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import {
  EXIT_CODES,
  projectApiPath,
  TargetEnvSchema,
  type CommandSpec,
  type TargetEnv,
} from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../core/argv.js'
import { consoleFetchJson, resolveConsoleConnection } from '../core/console-client.js'
import { assertSecureConsoleUrl } from '../core/context-store.js'
import { CliExecutionError, gateFailedResult, okResult } from '../core/envelope.js'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../core/project-paths.js'
import { CommandRegistry } from '../core/registry.js'
import {
  assertWranglerInstalled,
  createWranglerNotInstalledError,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
} from '../core/wrangler.js'

interface WranglerServiceBinding {
  binding?: string
  service?: string
  environment?: string
}

interface WranglerBindingConfig {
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

interface WranglerConfig extends WranglerBindingConfig {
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

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'PRIVATE_KEY_BLOCK', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'OPENAI_SECRET_KEY', regex: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'STRIPE_OR_PADDLE_LIVE_KEY', regex: /\b(?:sk_live_|pdl_live_apikey_)[A-Za-z0-9_-]{12,}\b/ },
  { name: 'ANTHROPIC_API_KEY', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  {
    name: 'HARDCODED_SERVER_SECRET_VAR',
    regex: /\b(?:CLOUDFLARE_API_TOKEN|PADDLE_WEBHOOK_SECRET|PADDLE_API_KEY|AUTH_SECRET|DATABASE_SECRET)\s*[:=]\s*['"][^'"]{8,}['"]/,
  },
]

function extractEnvSummary(env: TargetEnv, cfg: WranglerBindingConfig, baseName: string): EnvResourceSummary {
  const d1Ids = (cfg.d1_databases ?? [])
    .map((d) => d.database_id ?? '')
    .filter((x) => x.length > 0)
  const r2Buckets = (cfg.r2_buckets ?? [])
    .map((r) => r.bucket_name ?? '')
    .filter((x) => x.length > 0)
  const kvIds = (cfg.kv_namespaces ?? []).map((k) => k.id ?? '').filter((x) => x.length > 0)

  const queueProducers: QueueProducerBinding[] = (cfg.queues?.producers ?? [])
    .map((q) => ({
      binding: (q.binding ?? '').trim(),
      queue: (q.queue ?? '').trim(),
    }))
    .filter((q) => q.queue.length > 0)

  const queueConsumers: QueueConsumerBinding[] = (cfg.queues?.consumers ?? [])
    .map((q) => ({
      queue: (q.queue ?? '').trim(),
      ...(q.max_batch_size !== undefined ? { max_batch_size: q.max_batch_size } : {}),
      ...(q.max_batch_timeout !== undefined ? { max_batch_timeout: q.max_batch_timeout } : {}),
      ...(q.max_retries !== undefined ? { max_retries: q.max_retries } : {}),
      ...(q.dead_letter_queue ? { dead_letter_queue: q.dead_letter_queue } : {}),
    }))
    .filter((q) => q.queue.length > 0)

  const queues = Array.from(
    new Set([
      ...queueProducers.map((q) => q.queue),
      ...queueConsumers.map((q) => q.queue),
    ]),
  )

  const crons = (cfg.triggers?.crons ?? [])
    .map((c) => (typeof c === 'string' ? c.trim() : ''))
    .filter((c) => c.length > 0)

  const vars = cfg.vars ?? {}
  return {
    env,
    worker_name: cfg.name ?? `${baseName}-${env}`,
    d1_ids: d1Ids,
    r2_buckets: r2Buckets,
    kv_ids: kvIds,
    queues,
    queue_bindings: {
      producers: queueProducers,
      consumers: queueConsumers,
    },
    crons,
    vars_keys: Object.keys(vars).sort(),
    vars,
  }
}

type WranglerTomlSection =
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

function stripTomlLineComment(rawLine: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]
    if (quote === '"') {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') {
      return rawLine.slice(0, i)
    }
  }
  return rawLine
}

function parseWranglerToml(content: string): WranglerConfig {
  const root: WranglerConfig = {}
  let currentEnv: string | null = null
  let currentSection: WranglerTomlSection = 'root'
  let currentItem: Record<string, unknown> | null = null
  let inCronsArray = false

  const getTarget = (): WranglerBindingConfig => {
    if (!currentEnv) return root
    root.env = root.env ?? {}
    root.env[currentEnv] = root.env[currentEnv] ?? {}
    return root.env[currentEnv]
  }

  const pushCronStrings = (fragment: string): void => {
    const target = getTarget()
    target.triggers = target.triggers ?? {}
    target.triggers.crons = target.triggers.crons ?? []
    for (const m of fragment.matchAll(/['"]([^'"]+)['"]/g)) {
      const val = m[1]?.trim()
      if (val) target.triggers.crons.push(val)
    }
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlLineComment(rawLine).trim()
    if (!line) continue

    if (inCronsArray) {
      const closeIdx = line.indexOf(']')
      if (closeIdx >= 0) {
        pushCronStrings(line.slice(0, closeIdx))
        inCronsArray = false
      } else {
        pushCronStrings(line)
      }
      continue
    }

    const arrHeader = /^\[\[([^\]]+)\]\]$/.exec(line)
    if (arrHeader) {
      const path = arrHeader[1].trim()
      const envMatch =
        /^env\.([a-zA-Z0-9_-]+)\.(d1_databases|r2_buckets|kv_namespaces|services|queues\.producers|queues\.consumers)$/.exec(
          path,
        )
      if (envMatch) {
        currentEnv = envMatch[1]
        currentSection = envMatch[2].replace('.', '_') as WranglerTomlSection
      } else if (
        path === 'd1_databases' ||
        path === 'r2_buckets' ||
        path === 'kv_namespaces' ||
        path === 'services' ||
        path === 'queues.producers' ||
        path === 'queues.consumers'
      ) {
        currentEnv = null
        currentSection = path.replace('.', '_') as WranglerTomlSection
      } else {
        currentItem = null
        currentSection = 'other'
        continue
      }
      const target = getTarget()
      const item: Record<string, unknown> = {}
      if (currentSection === 'd1_databases') {
        target.d1_databases = target.d1_databases ?? []
        target.d1_databases.push(item as { binding: string; database_name?: string; database_id?: string })
      } else if (currentSection === 'r2_buckets') {
        target.r2_buckets = target.r2_buckets ?? []
        target.r2_buckets.push(item as { binding: string; bucket_name?: string })
      } else if (currentSection === 'kv_namespaces') {
        target.kv_namespaces = target.kv_namespaces ?? []
        target.kv_namespaces.push(item as { binding: string; id?: string; preview_id?: string })
      } else if (currentSection === 'services') {
        target.services = target.services ?? []
        target.services.push(item as WranglerServiceBinding)
      } else if (currentSection === 'queues_producers') {
        target.queues = target.queues ?? {}
        target.queues.producers = target.queues.producers ?? []
        target.queues.producers.push(item as { binding: string; queue?: string })
      } else if (currentSection === 'queues_consumers') {
        target.queues = target.queues ?? {}
        target.queues.consumers = target.queues.consumers ?? []
        target.queues.consumers.push(item as { queue?: string })
      }
      currentItem = item
      continue
    }

    const tblHeader = /^\[([^\]]+)\]$/.exec(line)
    if (tblHeader) {
      currentItem = null
      const path = tblHeader[1].trim()
      const envVars = /^env\.([a-zA-Z0-9_-]+)\.vars$/.exec(path)
      const envTriggers = /^env\.([a-zA-Z0-9_-]+)\.triggers$/.exec(path)
      const envOnly = /^env\.([a-zA-Z0-9_-]+)$/.exec(path)
      if (envVars) {
        currentEnv = envVars[1]
        currentSection = 'vars'
        getTarget()
      } else if (envTriggers) {
        currentEnv = envTriggers[1]
        currentSection = 'triggers'
        getTarget()
      } else if (envOnly) {
        currentEnv = envOnly[1]
        currentSection = 'root'
        getTarget()
      } else if (path === 'vars') {
        currentEnv = null
        currentSection = 'vars'
      } else if (path === 'triggers') {
        currentEnv = null
        currentSection = 'triggers'
      } else {
        currentSection = 'other'
      }
      continue
    }

    if (currentSection === 'triggers') {
      const cronsMatch = /^crons\s*=\s*\[(.*)$/.exec(line)
      if (cronsMatch) {
        const rest = cronsMatch[1]
        const target = getTarget()
        target.triggers = target.triggers ?? {}
        target.triggers.crons = []
        const closeIdx = rest.indexOf(']')
        if (closeIdx >= 0) {
          pushCronStrings(rest.slice(0, closeIdx))
        } else {
          pushCronStrings(rest)
          inCronsArray = true
        }
        continue
      }
    }

    const kv = /^([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line)
    if (kv) {
      const key = kv[1]!
      const val = kv[2] ?? kv[3] ?? ''
      if (currentItem) {
        currentItem[key] = val
      } else if (currentSection === 'vars') {
        const target = getTarget()
        target.vars = target.vars ?? {}
        target.vars[key] = val
      } else if (currentSection === 'root' && key === 'name') {
        getTarget().name = val
      }
      continue
    }

    if (currentItem && currentSection === 'queues_consumers') {
      const numKv = /^([a-zA-Z0-9_-]+)\s*=\s*(\d+(?:\.\d+)?)$/.exec(line)
      if (numKv) {
        currentItem[numKv[1]] = Number(numKv[2])
      }
    }
  }

  return root
}

export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw

  // Pass 1: Strip // line comments and /* ... */ block comments outside string literals
  let withoutComments = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const next = text[i + 1]
    if (inString) {
      withoutComments += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      withoutComments += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        i++
      }
      if (i < text.length) {
        withoutComments += text[i]!
      }
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      let sawNewline = false
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') {
          withoutComments += '\n'
          sawNewline = true
        }
        i++
      }
      if (!sawNewline) {
        withoutComments += ' '
      }
      i += 1
      continue
    }
    withoutComments += ch
  }

  // Pass 2: Strip trailing commas before } or ] outside string literals
  let cleaned = ''
  inString = false
  escaped = false
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!
    if (inString) {
      cleaned += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (
        j < withoutComments.length &&
        (withoutComments[j] === ' ' ||
          withoutComments[j] === '\t' ||
          withoutComments[j] === '\r' ||
          withoutComments[j] === '\n')
      ) {
        j++
      }
      if (withoutComments[j] === '}' || withoutComments[j] === ']') {
        continue
      }
    }
    cleaned += ch
  }

  return cleaned
}

export function parseWranglerJsonc<T = WranglerConfig>(raw: string): T {
  return JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as T
}

function loadWranglerConfig(configPath: string): WranglerConfig {
  const raw = readFileSync(configPath, 'utf8')
  if (configPath.endsWith('.toml')) {
    return parseWranglerToml(raw)
  }
  try {
    return parseWranglerJsonc<WranglerConfig>(raw)
  } catch (err) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_PARSE_FAILED',
      category: 'args',
      reason: `Failed to parse Wrangler config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Verify valid JSON/JSONC syntax in your wrangler config file.',
    })
  }
}

function resolveExplicitOrDefaultWranglerConfig(
  projectDir: string,
  configPathOverride?: string,
): { absolute: string; relative: string; explicit: boolean } | null {
  const trimmed = configPathOverride?.trim()
  if (trimmed) {
    const abs = resolve(projectDir, trimmed)
    if (!existsSync(abs)) {
      throw new CliExecutionError({
        code: 'WRANGLER_CONFIG_NOT_FOUND',
        category: 'args',
        reason: `Explicit --config "${trimmed}" does not exist under "${projectDir}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    return {
      absolute: abs,
      relative: relative(projectDir, abs).split('\\').join('/'),
      explicit: true,
    }
  }
  const auto = resolveWranglerConfigPath(projectDir)
  return auto ? { ...auto, explicit: false } : null
}

export function inspectWranglerEnvironments(
  projectDir: string,
  configPathOverride?: string,
): {
  configPath: string | null
  environments: EnvResourceSummary[]
} {
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, configPathOverride)
  if (!resolved) {
    return { configPath: null, environments: [] }
  }
  const configPath = resolved.absolute

  const parsed = loadWranglerConfig(configPath)
  const baseName = parsed.name ?? 'aisaas-app'
  const environments: EnvResourceSummary[] = []

  // Local defaults to top-level bindings or env.local
  const localCfg = parsed.env?.local ?? parsed
  environments.push(extractEnvSummary('local', localCfg, baseName))

  if (parsed.env?.sandbox) {
    environments.push(extractEnvSummary('sandbox', parsed.env.sandbox, baseName))
  }
  if (parsed.env?.production) {
    environments.push(extractEnvSummary('production', parsed.env.production, baseName))
  }

  return { configPath, environments }
}

function scanClientDirsForSecrets(projectDir: string): EnvCheckFinding[] {
  const findings: EnvCheckFinding[] = []
  const clientDirs = [
    resolve(projectDir, 'web'),
    resolve(projectDir, 'public'),
    resolve(projectDir, 'worker', 'public'),
    resolve(projectDir, 'dist', 'client'),
  ]
  const exts = new Set(['.ts', '.tsx', '.js', '.mjs', '.jsx', '.astro', '.html', '.json'])

  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir).sort()) {
      if (entry === 'node_modules' || entry === '.astro') continue
      const full = join(dir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full)
      } else if (exts.has(extname(entry))) {
        const content = readFileSync(full, 'utf8')
        const lines = content.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          for (const pat of SECRET_PATTERNS) {
            if (pat.regex.test(lines[i])) {
              findings.push({
                code: 'CLIENT_SECRET_LEAK',
                severity: 'error',
                message: `Potential secret (${pat.name}) detected in client bundle source. Value redacted.`,
                file: relative(projectDir, full),
                line: i + 1,
              })
            }
          }
        }
      }
    }
  }

  for (const d of clientDirs) walk(d)
  return findings
}

function parseEnvFileEntries(filePath: string): Array<{ key: string; value: string }> {
  if (!existsSync(filePath)) return []
  const content = readFileSync(filePath, 'utf8')
  const parsed = parseEnv(content)
  const entries: Array<{ key: string; value: string }> = []
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      entries.push({ key, value })
    }
  }
  return entries
}

function resolveEnvBaseUrl(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  effectiveCfg?: WranglerBindingConfig,
): string | null {
  const normalizeUrl = (raw?: string | null): string | null => {
    if (!raw) return null
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed) return null
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed)) return `https://${trimmed}`
    return null
  }

  const fromReleases = (): string | null => {
    for (const relFile of [
      resolve(projectDir, '.aisaas', 'state', 'releases.json'),
      resolve(projectDir, '.aisaas', 'releases.json'),
    ]) {
      if (!existsSync(relFile)) continue
      try {
        const parsed = JSON.parse(readFileSync(relFile, 'utf8')) as unknown
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown }).releases)
            ? (parsed as { releases: unknown[] }).releases
            : []
        const envMatches = (
          list as Array<{
            env?: string
            deployed_url?: string
            worker_url?: string
            preview_url?: string
            url?: string
            deployed_at?: string
            created_at?: string
          }>
        )
          .filter((r) => {
            if (r.env !== env) return false
            const candidate = r.deployed_url ?? r.worker_url ?? r.preview_url ?? r.url
            return typeof candidate === 'string' && candidate.trim().length > 0
          })
          .sort((a, b) => {
            const ta = Date.parse(a.deployed_at ?? a.created_at ?? '')
            const tb = Date.parse(b.deployed_at ?? b.created_at ?? '')
            if (Number.isNaN(ta) || Number.isNaN(tb)) return 0
            return ta - tb
          })
        const latest = envMatches[envMatches.length - 1]
        const url = normalizeUrl(
          latest?.deployed_url ?? latest?.worker_url ?? latest?.preview_url ?? latest?.url,
        )
        if (url) return url
      } catch {
        // ignore malformed releases file
      }
    }
    return null
  }

  const fromConfig = (): string | null => {
    const cfgPath = resolve(projectDir, 'aisaas.config.ts')
    if (!existsSync(cfgPath)) return null
    const content = readFileSync(cfgPath, 'utf8')
    const domainMatch = content.match(new RegExp(`${env}\\s*:\\s*['"](https?://[^'"]+)['"]`))
    return normalizeUrl(domainMatch?.[1])
  }

  const fromWranglerRoutes = (): string | null => {
    for (const route of effectiveCfg?.routes ?? []) {
      const pattern = typeof route === 'string' ? route : route?.pattern
      if (!pattern) continue
      const cleanHost = pattern.replace(/\/\*$/, '').replace(/^https?:\/\//i, '').split('/')[0]
      const url = normalizeUrl(cleanHost)
      if (url) return url
    }
    return null
  }

  const fromWranglerVars = (): string | null => {
    for (const k of ['APP_URL', 'SITE_URL', 'PUBLIC_SITE_URL']) {
      const url = normalizeUrl(effectiveCfg?.vars?.[k])
      if (url) return url
    }
    return null
  }

  if (env === 'sandbox') {
    // New sandbox apps live on *.workers.dev before custom DNS exists:
    // prioritize latest sandbox deployed_url -> wrangler sandbox route -> aisaas.config.ts -> wrangler vars.
    return fromReleases() ?? fromWranglerRoutes() ?? fromConfig() ?? fromWranglerVars()
  }

  // Production: prioritize configured custom domain -> wrangler route -> latest recorded release -> wrangler vars.
  return fromConfig() ?? fromWranglerRoutes() ?? fromReleases() ?? fromWranglerVars()
}

const PADDLE_CREDENTIAL_KEY_RE = /PADDLE.*(?:KEY|TOKEN|SECRET)/i
const PADDLE_PRICE_ID_KEY_RE = /^PADDLE_(?:[A-Z0-9_]+_)?PRICE_ID$/i
const PRIMARY_PADDLE_PRICE_ALIAS_GROUP = ['PADDLE_MONTHLY_PRICE_ID', 'PADDLE_PRICE_ID'] as const
const SECONDARY_PADDLE_PRICE_KEY_RE =
  /^PADDLE_(?:LIFETIME|ONE_OFF|ONE_TIME|ANNUAL|YEARLY|PACK(?:_[A-Z0-9_]+|[A-Z0-9_]+))_PRICE_ID$/i
const OPTIONAL_AGENT_ENV_KEYS = new Set<string>([
  'MCP_SERVER_URL',
  'MCP_SERVERS_JSON',
  'AGENT_SKILLS_JSON',
  'SANDBOX_URL',
  'SANDBOX_API_KEY',
  'AI_MODEL',
  'CF_AI_GATEWAY_ACCOUNT_ID',
  'CF_AI_GATEWAY_ID',
])
const GOOGLE_OAUTH_KEY_RE = /^GOOGLE_CLIENT_(ID|SECRET)$/i
const PADDLE_LIVE_PREFIX_RE = /^(pdl_live_|live_)/i
const PADDLE_SANDBOX_PREFIX_RE = /^(pdl_sdbx_|test_)/i

export const DEPRECATED_DASHBOARD_SERVICE_NAME = 'aisaas-dashboard-sandbox'
export const CANONICAL_DASHBOARD_SERVICE_NAME = 'aisaas-dashboard'

function isTrackedPaddleKey(key: string): boolean {
  return PADDLE_CREDENTIAL_KEY_RE.test(key) || PADDLE_PRICE_ID_KEY_RE.test(key)
}

export function inspectDeprecatedDashboardServiceBindings(
  projectDir: string,
  configPathOverride?: string,
): {
  configPath: string | null
  relativeConfigPath: string | null
  bindings: DeprecatedDashboardServiceBinding[]
} {
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, configPathOverride)
  if (!resolved) {
    return { configPath: null, relativeConfigPath: null, bindings: [] }
  }
  const parsed = loadWranglerConfig(resolved.absolute)
  const relPath = relative(projectDir, resolved.absolute)
  const bindings: DeprecatedDashboardServiceBinding[] = []

  const collect = (
    services: WranglerServiceBinding[] | undefined,
    scope: string,
    envName: string | null,
  ): void => {
    for (const svc of services ?? []) {
      const serviceName = svc.service?.trim()
      if (serviceName === DEPRECATED_DASHBOARD_SERVICE_NAME) {
        bindings.push({
          file: relPath,
          scope,
          env: envName,
          binding: svc.binding?.trim() || 'DASHBOARD',
          from: DEPRECATED_DASHBOARD_SERVICE_NAME,
          to: CANONICAL_DASHBOARD_SERVICE_NAME,
        })
      }
    }
  }

  collect(parsed.services, 'root', null)
  for (const [envName, envCfg] of Object.entries(parsed.env ?? {})) {
    collect(envCfg?.services, `env.${envName}`, envName)
  }

  return { configPath: resolved.absolute, relativeConfigPath: relPath, bindings }
}

function findDirectJsoncPropertyBlock(
  text: string,
  objectStart: number,
  objectEnd: number,
  targetKey: string,
  openChar: '{' | '[',
): { start: number; end: number } | null {
  const closeChar = openChar === '{' ? '}' : ']'
  let i = objectStart + 1
  const limit = objectEnd - 1
  let depth = 0
  while (i < limit) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '{' || ch === '[') {
      depth++
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      i++
      continue
    }
    if (ch === '"') {
      const strStart = i
      i++
      let escaped = false
      while (i < limit) {
        const c = text[i]
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') break
        i++
      }
      const strEnd = i
      i++
      if (depth === 0) {
        const keyVal = text.slice(strStart + 1, strEnd)
        let j = i
        while (j < limit && /\s/.test(text[j]!)) j++
        if (text[j] === ':' && keyVal === targetKey) {
          j++
          while (j < limit) {
            if (/\s/.test(text[j]!)) {
              j++
            } else if (text[j] === '/' && text[j + 1] === '/') {
              j += 2
              while (j < limit && text[j] !== '\n') j++
            } else if (text[j] === '/' && text[j + 1] === '*') {
              j += 2
              while (j < limit && !(text[j] === '*' && text[j + 1] === '/')) j++
              j += 2
            } else {
              break
            }
          }
          if (text[j] === openChar) {
            const matchEnd = findMatchingDelimiter(text, j, openChar, closeChar)
            if (matchEnd > j && matchEnd < objectEnd) {
              return { start: j, end: matchEnd + 1 }
            }
          }
        }
      }
      continue
    }
    i++
  }
  return null
}

function listDirectJsoncObjectProperties(
  text: string,
  objectStart: number,
  objectEnd: number,
): Array<{ key: string; start: number; end: number }> {
  const props: Array<{ key: string; start: number; end: number }> = []
  let i = objectStart + 1
  const limit = objectEnd - 1
  let depth = 0
  while (i < limit) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '{' || ch === '[') {
      depth++
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      i++
      continue
    }
    if (ch === '"') {
      const strStart = i
      i++
      let escaped = false
      while (i < limit) {
        const c = text[i]
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') break
        i++
      }
      const strEnd = i
      i++
      if (depth === 0) {
        const keyVal = text.slice(strStart + 1, strEnd)
        let j = i
        while (j < limit && /\s/.test(text[j]!)) j++
        if (text[j] === ':') {
          j++
          while (j < limit && /\s/.test(text[j]!)) j++
          if (text[j] === '{') {
            const matchEnd = findMatchingDelimiter(text, j, '{', '}')
            if (matchEnd > j && matchEnd < objectEnd) {
              props.push({ key: keyVal, start: j, end: matchEnd + 1 })
              i = matchEnd + 1
              continue
            }
          }
        }
      }
      continue
    }
    i++
  }
  return props
}

function replaceDeprecatedServiceInJsoncObject(objSlice: string): { text: string; replacements: number } {
  let out = ''
  let cursor = 0
  let i = 1
  const limit = objSlice.length - 1
  let depth = 0
  let replacements = 0

  while (i < limit) {
    const ch = objSlice[i]
    const next = objSlice[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < limit && objSlice[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < limit && !(objSlice[i] === '*' && objSlice[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '{' || ch === '[') {
      depth++
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      i++
      continue
    }
    if (ch === '"') {
      const keyStart = i
      i++
      let escaped = false
      while (i < limit) {
        const c = objSlice[i]
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') break
        i++
      }
      const keyEnd = i
      i++
      if (depth === 0 && objSlice.slice(keyStart + 1, keyEnd) === 'service') {
        let j = i
        while (j < limit && /\s/.test(objSlice[j]!)) j++
        if (objSlice[j] === ':') {
          j++
          while (j < limit && /\s/.test(objSlice[j]!)) j++
          if (objSlice[j] === '"') {
            const valStart = j
            j++
            let valEscaped = false
            while (j < limit) {
              const c = objSlice[j]
              if (valEscaped) valEscaped = false
              else if (c === '\\') valEscaped = true
              else if (c === '"') break
              j++
            }
            const valEnd = j
            if (objSlice.slice(valStart + 1, valEnd) === DEPRECATED_DASHBOARD_SERVICE_NAME) {
              out += objSlice.slice(cursor, valStart + 1) + CANONICAL_DASHBOARD_SERVICE_NAME
              cursor = valEnd
              replacements++
            }
            i = j + 1
            continue
          }
        }
      }
      continue
    }
    i++
  }

  if (replacements === 0) return { text: objSlice, replacements: 0 }
  out += objSlice.slice(cursor)
  return { text: out, replacements }
}

export function patchDeprecatedDashboardServiceBinding(
  raw: string,
  configPath: string,
): { content: string; patched: boolean; replacements: number } {
  if (configPath.endsWith('.toml')) {
    const sectionRe = /(\[\[(?:env\.[a-zA-Z0-9_-]+\.)?services\]\][\s\S]*?)(?=\r?\n\s*\[|(?![\s\S]))/g
    let replacements = 0
    const updated = raw.replace(sectionRe, (section) =>
      section.replace(
        /^(\s*service\s*=\s*)(['"])aisaas-dashboard-sandbox\2/gm,
        (_match, prefix: string, quote: string) => {
          replacements++
          return `${prefix}${quote}${CANONICAL_DASHBOARD_SERVICE_NAME}${quote}`
        },
      ),
    )
    return { content: updated, patched: replacements > 0, replacements }
  }

  let rootStart = -1
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const next = raw[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < raw.length && raw[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '{') {
      rootStart = i
      break
    }
  }
  if (rootStart < 0) return { content: raw, patched: false, replacements: 0 }
  const rootEnd = findMatchingDelimiter(raw, rootStart, '{', '}')
  if (rootEnd <= rootStart) return { content: raw, patched: false, replacements: 0 }

  const serviceArrays: Array<{ start: number; end: number }> = []
  const rootServices = findDirectJsoncPropertyBlock(raw, rootStart, rootEnd + 1, 'services', '[')
  if (rootServices) serviceArrays.push(rootServices)

  const envBlock = findDirectJsoncPropertyBlock(raw, rootStart, rootEnd + 1, 'env', '{')
  if (envBlock) {
    for (const envProp of listDirectJsoncObjectProperties(raw, envBlock.start, envBlock.end)) {
      const envServices = findDirectJsoncPropertyBlock(raw, envProp.start, envProp.end, 'services', '[')
      if (envServices) serviceArrays.push(envServices)
    }
  }

  const edits: Array<{ start: number; end: number; text: string }> = []
  let totalReplacements = 0
  for (const arr of serviceArrays) {
    for (const obj of extractTopLevelObjectsInArray(raw, arr.start, arr.end)) {
      const slice = raw.slice(obj.start, obj.end)
      const replaced = replaceDeprecatedServiceInJsoncObject(slice)
      if (replaced.replacements > 0) {
        edits.push({ start: obj.start, end: obj.end, text: replaced.text })
        totalReplacements += replaced.replacements
      }
    }
  }

  if (edits.length === 0) return { content: raw, patched: false, replacements: 0 }
  edits.sort((a, b) => a.start - b.start)
  let nextContent = ''
  let cursor = 0
  for (const edit of edits) {
    nextContent += raw.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  nextContent += raw.slice(cursor)
  return { content: nextContent, patched: nextContent !== raw, replacements: totalReplacements }
}

type EnvStdinOverride = (() => Promise<string> | string) | NodeJS.ReadableStream | null
let envStdinOverride: EnvStdinOverride = null

/**
 * Test hook to inject a stdin stream or provider for `env set --value-stdin`
 * without mutating fd 0. Pass `null` to restore default `process.stdin`.
 */
export function setEnvStdinForTesting(source: EnvStdinOverride): void {
  envStdinOverride = source
}

async function readReadableStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readSecretFromStdin(): Promise<string> {
  if (typeof envStdinOverride === 'function') {
    return await envStdinOverride()
  }
  if (envStdinOverride !== null) {
    return await readReadableStreamUtf8(envStdinOverride)
  }
  if (process.stdin.isTTY) {
    throw new CliExecutionError({
      code: 'STDIN_IS_TTY',
      category: 'args',
      reason:
        '--value-stdin / --stdin requires piped stdin input (stdin is a TTY). Pipe the secret value via stdin instead of passing it on the command line.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: "Example: printf '%s' \"$SECRET\" | aisaaskit env set --env sandbox --key MY_SECRET --value-stdin --remote --json",
    })
  }
  return await readReadableStreamUtf8(process.stdin)
}

function redactSecretFromText(text: string, secret: string): string {
  if (!text || !secret) return text
  return text.split(secret).join('***REDACTED***')
}

export interface ResolvedWranglerEnvArgs {
  configPath: string | null
  workerName: string | null
  hasExplicitEnvBlock: boolean
  envArgs: string[]
}

function resolveWranglerEnvArgs(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  opts?: { strictMissingEnv?: boolean; configPath?: string },
): ResolvedWranglerEnvArgs {
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, opts?.configPath)
  if (!resolved) {
    return {
      configPath: null,
      workerName: null,
      hasExplicitEnvBlock: false,
      envArgs: ['--env', env],
    }
  }

  const parsed = loadWranglerConfig(resolved.absolute)
  const baseName = parsed.name ?? 'aisaas-app'
  const hasExplicitEnvBlock = Boolean(parsed.env?.[env])
  const hasExplicitMultiEnv = Boolean(parsed.env?.sandbox || parsed.env?.production)

  if (!hasExplicitEnvBlock && hasExplicitMultiEnv && opts?.strictMissingEnv) {
    throw new CliExecutionError({
      code: 'TARGET_ENV_NOT_CONFIGURED',
      category: 'args',
      reason: `Environment "${env}" is not defined in ${resolved.relative}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const envArgs: string[] = []
  if (resolved.explicit || resolved.relative.includes('/')) {
    envArgs.push('--config', resolved.relative)
  }
  if (hasExplicitEnvBlock) {
    envArgs.push('--env', env)
  }

  const workerName = hasExplicitEnvBlock
    ? (parsed.env?.[env]?.name ?? `${baseName}-${env}`)
    : !hasExplicitMultiEnv
      ? baseName
      : null

  return {
    configPath: resolved.absolute,
    workerName,
    hasExplicitEnvBlock,
    envArgs,
  }
}

export function parseWranglerSecretListOutput(output: string): string[] {
  const trimmed = output.trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('[')
    const end = trimmed.lastIndexOf(']')
    if (start < 0 || end < start) {
      throw new Error('Expected JSON array from wrangler secret list --format json')
    }
    parsed = JSON.parse(trimmed.slice(start, end + 1))
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Expected JSON array from wrangler secret list --format json')
  }
  const names = new Set<string>()
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim().length > 0) {
      names.add(item.trim())
    } else if (
      item &&
      typeof item === 'object' &&
      typeof (item as { name?: unknown }).name === 'string'
    ) {
      const name = (item as { name: string }).name.trim()
      if (name.length > 0) names.add(name)
    }
  }
  return Array.from(names).sort()
}

const WRANGLER_ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g
const WRANGLER_NOISE_LINE_RE =
  /If you think this is a bug|Please create an issue|workers-sdk\/issues|Note that there is a newer version|To install the latest version|Logs were written to|^\s*⛅️?\s*wrangler\b|^\s*[─━=-]{4,}\s*$/i
const WRANGLER_ERROR_PRIORITY_RE =
  /✘\s*\[ERROR\]|\bERROR\b|Authentication error|\bcode:\s*\d+/i

export function formatWranglerErrorTail(
  stdout: string,
  stderr: string,
  maxChars = 1200,
): string {
  const combined = [stdout, stderr].filter((s) => typeof s === 'string' && s.length > 0).join('\n')
  const stripped = combined.replace(WRANGLER_ANSI_RE, '')
  const rawLines = stripped
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))

  const filteredLines = rawLines.filter((line) => {
    const trimmed = line.trim()
    if (!trimmed) return false
    return !WRANGLER_NOISE_LINE_RE.test(trimmed)
  })

  if (filteredLines.length === 0) {
    return stripped.trim().slice(-maxChars)
  }

  const priorityIndices: number[] = []
  for (let i = 0; i < filteredLines.length; i++) {
    if (WRANGLER_ERROR_PRIORITY_RE.test(filteredLines[i]!)) {
      priorityIndices.push(i)
    }
  }

  if (priorityIndices.length > 0) {
    const selectedIndices = new Set<number>()
    for (const idx of priorityIndices) {
      const start = Math.max(0, idx - 1)
      const end = Math.min(filteredLines.length - 1, idx + 4)
      for (let j = start; j <= end; j++) {
        selectedIndices.add(j)
      }
    }
    const ordered = Array.from(selectedIndices)
      .sort((a, b) => a - b)
      .map((i) => filteredLines[i]!)
      .join('\n')
      .trim()
    return ordered.length > maxChars ? ordered.slice(0, maxChars).trimEnd() : ordered
  }

  const joined = filteredLines.join('\n').trim()
  return joined.length > maxChars ? joined.slice(-maxChars).trimStart() : joined
}

interface RemoteWorkerSecretListResult {
  names: string[]
  authFallbackUsed: boolean
  command: string[]
  workerName: string | null
}

function fetchRemoteWorkerSecretNames(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  configPathOverride?: string,
): RemoteWorkerSecretListResult {
  const target = resolveWranglerEnvArgs(projectDir, env, {
    strictMissingEnv: true,
    configPath: configPathOverride,
  })
  assertWranglerInstalled(projectDir)
  const args = ['secret', 'list', '--format', 'json', ...target.envArgs]
  const res = runWranglerWithAuthFallback(args, { cwd: projectDir })
  if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
    const tail = formatWranglerErrorTail(res.stdout, res.stderr)
    throw createWranglerNotInstalledError(projectDir, res.error?.message ?? tail)
  }
  if (res.error || res.status !== 0) {
    const tail = formatWranglerErrorTail(res.stdout, res.stderr)
    throw new CliExecutionError({
      code: 'WRANGLER_SECRET_LIST_FAILED',
      category: 'remote',
      reason: `Failed to list Cloudflare Worker secrets for "${env}" (exit ${res.status ?? 'error'}): ${res.error?.message ?? tail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }
  let names: string[]
  try {
    names = parseWranglerSecretListOutput(res.stdout)
  } catch (err) {
    throw new CliExecutionError({
      code: 'WRANGLER_SECRET_LIST_PARSE_FAILED',
      category: 'remote',
      reason: `Failed to parse JSON output from \`wrangler secret list --format json\` for "${env}": ${(err as Error).message}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: false,
    })
  }
  return {
    names,
    authFallbackUsed: res.retriedWithoutApiToken,
    command: ['wrangler', ...args],
    workerName: target.workerName,
  }
}

function evaluateCredentialsReadiness(
  projectDir: string,
  env: Exclude<TargetEnv, 'local'>,
  effectiveCfg: WranglerBindingConfig | undefined,
  findings: EnvCheckFinding[],
  opts?: { remoteSecrets?: boolean; configPath?: string },
): CredentialsReadiness {
  const baseUrl = resolveEnvBaseUrl(projectDir, env, effectiveCfg)
  const googleOAuthCallbackUrl = baseUrl ? `${baseUrl}/api/auth/google/callback` : null
  const paddleWebhookUrl = baseUrl ? `${baseUrl}/api/billing/webhook` : null

  const checkedSources: string[] = []
  const issues: CredentialPrefixIssue[] = []

  interface TrackedPaddleKeyState {
    localSources: Set<string>
    envSpecificLocalSources: Set<string>
    remoteSources: Set<string>
    prefixChecked: boolean
    hasMismatch: boolean
  }
  const paddleKeyStates = new Map<string, TrackedPaddleKeyState>()
  const ensurePaddleState = (key: string): TrackedPaddleKeyState => {
    let state = paddleKeyStates.get(key)
    if (!state) {
      state = {
        localSources: new Set<string>(),
        envSpecificLocalSources: new Set<string>(),
        remoteSources: new Set<string>(),
        prefixChecked: false,
        hasMismatch: false,
      }
      paddleKeyStates.set(key, state)
    }
    return state
  }

  const checkPair = (
    key: string,
    value: string,
    source: string,
    severityOnMismatch: 'error' | 'warning',
    countsForRemoteReadiness: boolean,
  ) => {
    const trimmed = value.trim()
    if (!trimmed) return
    if (isTrackedPaddleKey(key)) {
      const state = ensurePaddleState(key)
      state.localSources.add(source)
      if (countsForRemoteReadiness) {
        state.envSpecificLocalSources.add(source)
      }
      if (PADDLE_CREDENTIAL_KEY_RE.test(key)) {
        state.prefixChecked = true
      }
    }
    if (!PADDLE_CREDENTIAL_KEY_RE.test(key)) return
    if (env === 'sandbox') {
      const liveMatch = PADDLE_LIVE_PREFIX_RE.exec(trimmed)
      if (liveMatch) {
        ensurePaddleState(key).hasMismatch = true
        const detectedPrefix = liveMatch[1].toLowerCase()
        const message = `Live Paddle credential prefix "${detectedPrefix}*" detected for ${key} in ${source} while targeting sandbox. Value redacted.`
        issues.push({
          key,
          source,
          detected_prefix: detectedPrefix,
          severity: severityOnMismatch,
          message,
        })
        findings.push({
          code: 'PADDLE_LIVE_KEY_IN_SANDBOX',
          severity: severityOnMismatch,
          message,
          file: source.startsWith('process.env') || source.startsWith('wrangler:') ? undefined : source,
        })
      }
    } else if (env === 'production') {
      const sdbxMatch = PADDLE_SANDBOX_PREFIX_RE.exec(trimmed)
      if (sdbxMatch) {
        ensurePaddleState(key).hasMismatch = true
        const detectedPrefix = sdbxMatch[1].toLowerCase()
        const message = `Sandbox/test Paddle credential prefix "${detectedPrefix}*" detected for ${key} in ${source} while targeting production. Value redacted.`
        issues.push({
          key,
          source,
          detected_prefix: detectedPrefix,
          severity: severityOnMismatch,
          message,
        })
        findings.push({
          code: 'PADDLE_SANDBOX_KEY_IN_PRODUCTION',
          severity: severityOnMismatch,
          message,
          file: source.startsWith('process.env') || source.startsWith('wrangler:') ? undefined : source,
        })
      }
    }
  }

  const fileCandidates: Array<{
    rel: string
    severity: 'error' | 'warning'
    countsForRemoteReadiness: boolean
  }> =
    env === 'sandbox'
      ? [
          { rel: '.dev.vars', severity: 'error', countsForRemoteReadiness: false },
          { rel: '.dev.vars.sandbox', severity: 'error', countsForRemoteReadiness: true },
          { rel: '.env.sandbox', severity: 'error', countsForRemoteReadiness: true },
        ]
      : [
          { rel: '.dev.vars.production', severity: 'error', countsForRemoteReadiness: true },
          { rel: '.env.production', severity: 'error', countsForRemoteReadiness: true },
          { rel: '.dev.vars', severity: 'warning', countsForRemoteReadiness: false },
        ]

  const DASHBOARD_URL_KEY_RE = /^(?:AISAAS_DASHBOARD_URL|AISAAS_CONSOLE_URL|DASHBOARD_URL)$/i
  const DASHBOARD_TOKEN_KEY_RE = /^(?:AISAAS_DASHBOARD_TOKEN|DASHBOARD_API_TOKEN|AISAAS_INGEST_TOKEN)$/i
  const paddleKeysFound = new Set<string>()
  const googleOAuthKeysFound = new Set<string>()
  const dashboardUrlKeysFound = new Set<string>()
  const dashboardTokenKeysFound = new Set<string>()
  const remoteDashboardUrlKeysFound = new Set<string>()
  const remoteDashboardTokenKeysFound = new Set<string>()

  const recordKeyPresence = (key: string, value: string, optsRec?: { fromProcessEnv?: boolean }): void => {
    const trimmed = value.trim()
    if (!trimmed) return
    if (isTrackedPaddleKey(key)) paddleKeysFound.add(key)
    if (GOOGLE_OAUTH_KEY_RE.test(key)) googleOAuthKeysFound.add(key)
    if (!optsRec?.fromProcessEnv && DASHBOARD_URL_KEY_RE.test(key)) {
      dashboardUrlKeysFound.add(key)
    }
    if (!optsRec?.fromProcessEnv && DASHBOARD_TOKEN_KEY_RE.test(key)) {
      dashboardTokenKeysFound.add(key)
    }
  }

  for (const candidate of fileCandidates) {
    const abs = resolve(projectDir, candidate.rel)
    if (!existsSync(abs)) continue
    if (candidate.countsForRemoteReadiness) {
      checkedSources.push(candidate.rel)
    }
    for (const entry of parseEnvFileEntries(abs)) {
      if (candidate.countsForRemoteReadiness) {
        recordKeyPresence(entry.key, entry.value)
      }
      checkPair(entry.key, entry.value, candidate.rel, candidate.severity, candidate.countsForRemoteReadiness)
    }
  }

  if (effectiveCfg?.vars) {
    checkedSources.push(`wrangler:env.${env}.vars`)
    for (const [k, v] of Object.entries(effectiveCfg.vars)) {
      if (typeof v === 'string') {
        recordKeyPresence(k, v)
        checkPair(k, v, `wrangler:env.${env}.vars`, 'error', true)
      }
    }
  }

  const envPaddleKeys = Object.keys(process.env).filter((k) => isTrackedPaddleKey(k))
  const envGoogleKeys = Object.keys(process.env).filter((k) => GOOGLE_OAUTH_KEY_RE.test(k))
  if (envPaddleKeys.length > 0 || envGoogleKeys.length > 0) {
    checkedSources.push('process.env')
    for (const k of envPaddleKeys) {
      const v = process.env[k]
      if (typeof v === 'string') {
        recordKeyPresence(k, v, { fromProcessEnv: true })
        checkPair(k, v, 'process.env', 'error', true)
      }
    }
    for (const k of envGoogleKeys) {
      const v = process.env[k]
      if (typeof v === 'string') recordKeyPresence(k, v, { fromProcessEnv: true })
    }
  }

  let remoteSecretsChecked = false
  let remoteSecretNames: string[] | undefined
  let authFallbackUsed = false

  if (opts?.remoteSecrets) {
    const remoteRes = fetchRemoteWorkerSecretNames(projectDir, env, opts.configPath)
    remoteSecretsChecked = true
    remoteSecretNames = remoteRes.names
    authFallbackUsed = remoteRes.authFallbackUsed
    const remoteSource = `wrangler:remote-secrets:${env}`
    checkedSources.push(remoteSource)
    for (const name of remoteRes.names) {
      if (isTrackedPaddleKey(name)) {
        paddleKeysFound.add(name)
        ensurePaddleState(name).remoteSources.add(remoteSource)
      }
      if (GOOGLE_OAUTH_KEY_RE.test(name)) googleOAuthKeysFound.add(name)
      if (DASHBOARD_URL_KEY_RE.test(name)) {
        dashboardUrlKeysFound.add(name)
        remoteDashboardUrlKeysFound.add(name)
      }
      if (DASHBOARD_TOKEN_KEY_RE.test(name)) {
        dashboardTokenKeysFound.add(name)
        remoteDashboardTokenKeysFound.add(name)
      }
    }
  }

  const hasDashboardServiceBinding = (effectiveCfg?.services ?? []).some(
    (s) => (s.binding ?? '').trim().toUpperCase() === 'DASHBOARD',
  )
  const candidateTrackingFiles = [
    'server/index.ts',
    'server/tracking.ts',
    'server/routes/analytics.ts',
    'src/index.ts',
    'worker/src/index.ts',
    'worker/index.ts',
    'worker/index.js',
    'worker/src/analytics.ts',
    'api/src/index.ts',
  ]
  const resolvedTrackingFile = resolveTrackingFilePath(projectDir)
  if (resolvedTrackingFile) {
    candidateTrackingFiles.push(resolvedTrackingFile.relative)
  }
  const hasServerTrackingCode = candidateTrackingFiles.some((rel) => {
    const abs = resolve(projectDir, rel)
    if (!existsSync(abs)) return false
    try {
      const txt = readFileSync(abs, 'utf8')
      return (
        txt.includes('createTrackingRoutes') ||
        txt.includes('createCollectHandler') ||
        txt.includes('createAnalyticsIngestHandler') ||
        txt.includes('AISAAS_DASHBOARD_TOKEN') ||
        txt.includes('AISAAS_DASHBOARD_URL') ||
        txt.includes('recordServerEvent') ||
        txt.includes('forwardToDashboard') ||
        /['"]\/e['"]/.test(txt)
      )
    } catch {
      return false
    }
  })
  const dashboardTokenRequired = hasDashboardServiceBinding || hasServerTrackingCode
  const effectiveDashboardUrlKeys = remoteSecretsChecked
    ? [
        ...new Set([
          ...remoteDashboardUrlKeysFound,
          ...Object.keys(effectiveCfg?.vars ?? {}).filter((k) => DASHBOARD_URL_KEY_RE.test(k)),
        ]),
      ].sort()
    : [...dashboardUrlKeysFound].sort()
  const dashboardUrlConfigured = hasDashboardServiceBinding || effectiveDashboardUrlKeys.length > 0
  const effectiveDashboardTokenKeys = remoteSecretsChecked
    ? [...new Set([
        ...remoteDashboardTokenKeysFound,
        ...Object.keys(effectiveCfg?.vars ?? {}).filter((k) => DASHBOARD_TOKEN_KEY_RE.test(k)),
      ])].sort()
    : [...dashboardTokenKeysFound].sort()
  const dashboardTokenConfigured = effectiveDashboardTokenKeys.length > 0

  if (dashboardTokenRequired && !dashboardUrlConfigured) {
    findings.push({
      code: 'MISSING_DASHBOARD_URL',
      severity: 'warning',
      message: `1P telemetry forwarding is expected for "${env}", but neither a DASHBOARD service binding nor AISAAS_DASHBOARD_URL is configured in Worker vars/env. Production events will not reach AISaaS Console (tracking=null). Set AISAAS_DASHBOARD_URL="https://console.aisaaskit.app" in wrangler env.${env}.vars or bind the DASHBOARD service.`,
    })
  }

  if (dashboardTokenRequired && !dashboardTokenConfigured) {
    findings.push({
      code: 'MISSING_DASHBOARD_TOKEN',
      severity: 'warning',
      message: remoteSecretsChecked
        ? `DASHBOARD binding or /e tracking is configured, but neither AISAAS_DASHBOARD_TOKEN nor DASHBOARD_API_TOKEN exists in remote Worker secrets or vars for "${env}". Telemetry will stay local-only until set via \`wrangler secret put AISAAS_DASHBOARD_TOKEN --env ${env}\`.`
        : `DASHBOARD binding or /e tracking is configured, but AISAAS_DASHBOARD_TOKEN is not found in local "${env}" env files/vars. Verify remote Worker secrets with \`--remote-secrets\` or set via \`wrangler secret put AISAAS_DASHBOARD_TOKEN --env ${env}\`.`,
    })
  }

  const paddleKeysList = [...paddleKeysFound].sort()
  const googleKeysList = [...googleOAuthKeysFound].sort()

  const inspectedKeys = Array.from(new Set([...paddleKeysList, ...paddleKeyStates.keys()])).sort()
  const paddleKeyInspections: PaddleKeyInspection[] = inspectedKeys.map((key) => {
    const state = paddleKeyStates.get(key)!
    const hasEnvSpecificLocal = state.envSpecificLocalSources.size > 0
    const hasAnyLocal = state.localSources.size > 0
    const hasRemote = state.remoteSources.size > 0
    // When remote secrets were queried and a secret only exists remotely (or only in generic .dev.vars),
    // the remote Cloudflare Worker secret value itself was NOT inspected.
    const valueInspected = hasRemote ? hasEnvSpecificLocal : hasAnyLocal
    const inspection: PaddleKeyInspectionMode = valueInspected
      ? 'value_inspected_local'
      : 'remote_name_only'
    const sources = Array.from(new Set([...state.localSources, ...state.remoteSources])).sort()
    const prefixChecked = valueInspected && state.prefixChecked
    const prefixOk = state.hasMismatch ? false : prefixChecked ? true : null
    return {
      key,
      inspection,
      value_inspected: valueInspected,
      sources,
      prefix_checked: prefixChecked,
      prefix_ok: prefixOk,
    }
  })

  const remoteNameOnlyKeys = paddleKeyInspections
    .filter((item) => item.inspection === 'remote_name_only')
    .map((item) => item.key)
  const remoteNameOnlyCredentialKeys = remoteNameOnlyKeys.filter((k) => PADDLE_CREDENTIAL_KEY_RE.test(k))
  const locallyVerifiedCredentialKeys = paddleKeyInspections.filter(
    (item) => item.value_inspected && item.prefix_checked && item.prefix_ok === true,
  )

  let paddleKeyPrefixStatus: PaddleKeyPrefixStatus
  let paddleKeyPrefixOk: boolean | null
  let paddleKeyPrefixNotice: string | undefined

  if (issues.length > 0) {
    paddleKeyPrefixStatus = 'mismatch'
    paddleKeyPrefixOk = false
  } else if (
    remoteNameOnlyCredentialKeys.length > 0 ||
    (remoteNameOnlyKeys.length > 0 && locallyVerifiedCredentialKeys.length === 0)
  ) {
    paddleKeyPrefixStatus = 'unknown_remote_name_only'
    paddleKeyPrefixOk = null
    paddleKeyPrefixNotice = `Remote Paddle secret(s) exist on Cloudflare Worker "${env}" (${remoteNameOnlyKeys.join(', ')}), but \`wrangler secret list\` only returns secret names (not values). Secret existence is confirmed remotely, while key prefix format (sandbox vs live) could NOT be verified.`
  } else if (locallyVerifiedCredentialKeys.length > 0) {
    paddleKeyPrefixStatus = 'verified'
    paddleKeyPrefixOk = true
  } else {
    paddleKeyPrefixStatus = 'not_configured'
    paddleKeyPrefixOk = null
  }

  const missingLocalNotes: string[] = []
  if (paddleKeysList.length === 0) {
    missingLocalNotes.push(
      remoteSecretsChecked
        ? `No Paddle keys found in local files/vars or remote Cloudflare Worker secrets for "${env}".`
        : `No Paddle keys found in local files/vars; remote Cloudflare Worker secrets were not queried (pass '--remote-secrets' or run 'aisaaskit env secrets --env ${env} --remote').`,
    )
  }
  if (googleKeysList.length === 0) {
    missingLocalNotes.push(
      remoteSecretsChecked
        ? `No GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET found in local files/vars or remote Cloudflare Worker secrets for "${env}".`
        : `No GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET found in local files/vars; verify remote Cloudflare Worker secrets with '--remote-secrets' if Google OAuth is enabled.`,
    )
  }
  if (dashboardTokenRequired && !dashboardTokenConfigured) {
    missingLocalNotes.push(
      remoteSecretsChecked
        ? `Missing AISAAS_DASHBOARD_TOKEN in remote Cloudflare Worker secrets for "${env}" (required by DASHBOARD binding / /e tracking).`
        : `AISAAS_DASHBOARD_TOKEN not found in local "${env}" env files/vars (verify remote Worker secrets with '--remote-secrets').`,
    )
  }

  return {
    env,
    base_url: baseUrl,
    google_oauth_callback_url: googleOAuthCallbackUrl,
    paddle_webhook_url: paddleWebhookUrl,
    paddle_key_prefix_ok: paddleKeyPrefixOk,
    paddle_key_prefix_status: paddleKeyPrefixStatus,
    paddle_key_inspections: paddleKeyInspections,
    ...(paddleKeyPrefixNotice ? { paddle_key_prefix_notice: paddleKeyPrefixNotice } : {}),
    paddle_keys_found: paddleKeysList,
    google_oauth_keys_found: googleKeysList,
    ...(dashboardTokenRequired
      ? {
          dashboard_url_configured: dashboardUrlConfigured,
          dashboard_url_keys_found: effectiveDashboardUrlKeys,
          dashboard_token_required: true,
          dashboard_token_configured: dashboardTokenConfigured,
          dashboard_token_keys_found: effectiveDashboardTokenKeys,
        }
      : {}),
    remote_secrets_checked: remoteSecretsChecked,
    ...(remoteSecretNames !== undefined ? { remote_secret_names: remoteSecretNames } : {}),
    ...(authFallbackUsed ? { auth_fallback_used: true } : {}),
    ...(missingLocalNotes.length > 0 ? { note: missingLocalNotes.join(' ') } : {}),
    checked_sources: checkedSources,
    issues,
  }
}

interface LocalPriceExpectation {
  amount_cents?: number
  currency?: string
  interval?: 'month' | 'year' | 'one_time'
}

interface LocalPaddleCatalogMetadata {
  appNames: string[]
  primaryAppName: string | null
  expectedCurrency: string | null
  planExpectations: Record<string, LocalPriceExpectation>
}

const GENERIC_BILLING_TOKENS = new Set([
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

function compactBrandName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function tokenizeBrandName(raw: string): string[] {
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 3 && !GENERIC_BILLING_TOKENS.has(tok))
}

function doesProductNameMatchLocalApp(productName: string | null, appNames: string[]): boolean | null {
  if (!productName || !productName.trim() || appNames.length === 0) return null
  const prodCompact = compactBrandName(productName)
  if (!prodCompact) return null
  const prodTokens = new Set(tokenizeBrandName(productName))

  for (const candidate of appNames) {
    const candCompact = compactBrandName(candidate)
    if (candCompact.length >= 3) {
      if (prodCompact.includes(candCompact)) return true
      if (prodCompact.length >= 4 && candCompact.includes(prodCompact)) return true
    }
    const candTokens = tokenizeBrandName(candidate)
    if (candTokens.length > 0 && candTokens.every((t) => prodTokens.has(t))) {
      return true
    }
  }
  return false
}

function loadLocalPaddleCatalogMetadata(
  projectDir: string,
  parsedConfig: WranglerConfig | null,
): LocalPaddleCatalogMetadata {
  const appNamesSet = new Set<string>()
  let primaryAppName: string | null = null
  let expectedCurrency: string | null = null
  const planExpectations: Record<string, LocalPriceExpectation> = {}

  const addAppName = (raw?: string | null): void => {
    if (!raw) return
    const trimmed = raw.trim()
    if (!trimmed) return
    if (!primaryAppName) primaryAppName = trimmed
    appNamesSet.add(trimmed)
  }

  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    const content = readFileSync(cfgPath, 'utf8')
    const nameMatch = /\bname\s*:\s*['"]([^'"]+)['"]/.exec(content)
    const projectIdMatch = /\bprojectId\s*:\s*['"]([^'"]+)['"]/.exec(content)
    if (nameMatch?.[1]) addAppName(nameMatch[1])
    if (projectIdMatch?.[1]) addAppName(projectIdMatch[1])

    const currencyMatch = /\bcurrency\s*:\s*['"]([A-Za-z]{3})['"]/.exec(content)
    if (currencyMatch?.[1]) expectedCurrency = currencyMatch[1].toUpperCase()

    const planPatterns: Array<{ slot: string; keyPattern: string }> = [
      { slot: 'pro_monthly', keyPattern: '(?:pro_monthly|monthly)' },
      { slot: 'lifetime', keyPattern: '(?:lifetime|one_time|pass)' },
      { slot: 'yearly', keyPattern: '(?:yearly|annual|pro_yearly)' },
    ]
    for (const { slot, keyPattern } of planPatterns) {
      const blockRe = new RegExp(`['"]?${keyPattern}['"]?\\s*:\\s*\\{([^}]*)\\}`, 'i')
      const blockMatch = blockRe.exec(content)
      if (!blockMatch) continue
      const body = blockMatch[1]
      const exp: LocalPriceExpectation = {}
      const centsMatch = /\b(?:amount_cents|amountCents|price_cents|priceCents)\s*:\s*(\d+)/.exec(body)
      const strAmountMatch = /\bamount\s*:\s*['"]?(\d+)['"]?/.exec(body)
      if (centsMatch?.[1]) exp.amount_cents = Number(centsMatch[1])
      else if (strAmountMatch?.[1]) exp.amount_cents = Number(strAmountMatch[1])
      const curMatch = /\bcurrency\s*:\s*['"]([A-Za-z]{3})['"]/.exec(body)
      if (curMatch?.[1]) exp.currency = curMatch[1].toUpperCase()
      const intMatch = /\binterval\s*:\s*['"](month|year|one_time)['"]/.exec(body)
      if (intMatch?.[1]) exp.interval = intMatch[1] as 'month' | 'year' | 'one_time'
      if (Object.keys(exp).length > 0) {
        planExpectations[slot] = exp
      }
    }
  }

  // Detect default plan definitions from server/commerce.ts
  // Supports both declarative @aisaaskit/kit/commerce PlanDefinition objects and legacy buildPlan(...) calls.
  const commercePath = resolve(projectDir, 'server', 'commerce.ts')
  if (existsSync(commercePath)) {
    const commerceSrc = readFileSync(commercePath, 'utf8')
    const planObjRe =
      /\{[^{}]*\bid\s*:\s*['"](pro_monthly|lifetime|yearly)['"][^{}]*\}/gs
    for (const m of commerceSrc.matchAll(planObjRe)) {
      const block = m[0]
      const slot = m[1]!
      const amountMatch = /\bamountCents\s*:\s*(\d+)/.exec(block)
      if (!amountMatch?.[1]) continue
      const modeMatch = /\bmode\s*:\s*['"](subscription|one_time)['"]/.exec(block)
      const intervalMatch = /\binterval\s*:\s*['"](month|year|one_time)['"]/.exec(block)
      const interval: 'month' | 'year' | 'one_time' =
        modeMatch?.[1] === 'one_time'
          ? 'one_time'
          : ((intervalMatch?.[1] as 'month' | 'year' | 'one_time' | undefined) ?? 'month')
      if (!planExpectations[slot]) {
        planExpectations[slot] = {
          amount_cents: Number(amountMatch[1]),
          interval,
          currency: expectedCurrency ?? 'USD',
        }
      }
    }
    const buildPlanRe =
      /buildPlan\s*\(\s*['"](pro_monthly|lifetime|yearly)['"]\s*,\s*[^,]+,\s*['"](month|year|one_time)['"]\s*,\s*(\d+)/g
    for (const m of commerceSrc.matchAll(buildPlanRe)) {
      const slot = m[1]!
      const interval = m[2] as 'month' | 'year' | 'one_time'
      const amountCents = Number(m[3])
      if (!planExpectations[slot]) {
        planExpectations[slot] = {
          amount_cents: amountCents,
          interval,
          currency: expectedCurrency ?? 'USD',
        }
      }
    }
  }

  if (parsedConfig?.name) {
    const stripped = parsedConfig.name.replace(/-(?:sandbox|production|prod|local)$/i, '')
    addAppName(stripped)
  }

  const pkgPath = resolve(projectDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string }
      if (typeof pkg.name === 'string' && pkg.name.trim()) {
        addAppName(pkg.name.replace(/^@[^/]+\//, ''))
      }
    } catch {
      // ignore malformed package.json
    }
  }

  return {
    appNames: Array.from(appNamesSet),
    primaryAppName,
    expectedCurrency,
    planExpectations,
  }
}

function collectLocalPaddleInputs(
  projectDir: string,
  targetEnv: TargetEnv,
  effectiveCfg: WranglerBindingConfig | undefined,
): {
  apiKey: string | null
  apiKeySource: string | null
  priceIds: Array<{ key: string; value: string; source: string }>
} {
  const valueMap = new Map<string, { value: string; source: string }>()
  const setIfMissing = (key: string, value: string | undefined, source: string): void => {
    if (!value) return
    const trimmed = value.trim()
    if (!trimmed) return
    if (!valueMap.has(key)) {
      valueMap.set(key, { value: trimmed, source })
    }
  }

  // 1. Highest priority: process.env
  setIfMissing('PADDLE_API_KEY', process.env.PADDLE_API_KEY, 'process.env')
  for (const [k, v] of Object.entries(process.env)) {
    if (PADDLE_PRICE_ID_KEY_RE.test(k)) {
      setIfMissing(k, v, 'process.env')
    }
  }

  // 2. Env-specific local files (and .dev.vars for local/sandbox)
  const localFiles =
    targetEnv === 'production'
      ? ['.env.production', '.dev.vars.production']
      : targetEnv === 'sandbox'
        ? ['.env.sandbox', '.dev.vars.sandbox', '.dev.vars']
        : ['.env.local', '.dev.vars', '.env']

  for (const rel of localFiles) {
    const abs = resolve(projectDir, rel)
    if (!existsSync(abs)) continue
    for (const entry of parseEnvFileEntries(abs)) {
      if (entry.key === 'PADDLE_API_KEY' || PADDLE_PRICE_ID_KEY_RE.test(entry.key)) {
        setIfMissing(entry.key, entry.value, rel)
      }
    }
  }

  // 3. Wrangler effective vars
  if (effectiveCfg?.vars) {
    const src = targetEnv === 'local' ? 'wrangler:vars' : `wrangler:env.${targetEnv}.vars`
    for (const [k, v] of Object.entries(effectiveCfg.vars)) {
      if (typeof v === 'string' && (k === 'PADDLE_API_KEY' || PADDLE_PRICE_ID_KEY_RE.test(k))) {
        setIfMissing(k, v, src)
      }
    }
  }

  const apiKeyEntry = valueMap.get('PADDLE_API_KEY')
  const priceIds = Array.from(valueMap.entries())
    .filter(([k]) => PADDLE_PRICE_ID_KEY_RE.test(k))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, info]) => ({ key, value: info.value, source: info.source }))

  return {
    apiKey: apiKeyEntry?.value ?? null,
    apiKeySource: apiKeyEntry?.source ?? null,
    priceIds,
  }
}

function inferPlanSlotFromPriceKey(key: string): string | null {
  const upper = key.toUpperCase()
  if (upper.includes('LIFETIME') || upper.includes('ONE_TIME') || upper.includes('PASS')) {
    return 'lifetime'
  }
  if (upper.includes('YEARLY') || upper.includes('ANNUAL')) {
    return 'yearly'
  }
  if (upper === 'PADDLE_PRICE_ID' || upper.includes('MONTHLY')) {
    return 'pro_monthly'
  }
  return null
}

function normalizeRemoteBillingInterval(
  billingCycle: { interval?: string; frequency?: number } | string | null | undefined,
): 'month' | 'year' | 'one_time' | null {
  if (billingCycle === null || billingCycle === undefined) return 'one_time'
  if (typeof billingCycle === 'string') {
    const lower = billingCycle.toLowerCase()
    if (lower.includes('one_time') || lower.includes('one-time')) return 'one_time'
    if (lower.includes('month')) return 'month'
    if (lower.includes('year')) return 'year'
    return null
  }
  const interval = typeof billingCycle.interval === 'string' ? billingCycle.interval.toLowerCase() : ''
  if (interval === 'month') return 'month'
  if (interval === 'year') return 'year'
  return null
}

export async function verifyPaddleCatalogAlignment(
  projectDir: string,
  targetEnv: TargetEnv,
  effectiveCfg: WranglerBindingConfig | undefined,
  parsedConfig: WranglerConfig | null,
  findings: EnvCheckFinding[],
): Promise<PaddleCatalogCheckResult> {
  const apiBaseUrl =
    targetEnv === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com'
  const localInputs = collectLocalPaddleInputs(projectDir, targetEnv, effectiveCfg)
  const localMeta = loadLocalPaddleCatalogMetadata(projectDir, parsedConfig)

  if (!localInputs.apiKey) {
    const notice = `Paddle catalog check (--verify-paddle) could not run for "${targetEnv}": PADDLE_API_KEY value is not readable locally (remote Cloudflare Worker secrets only expose names). Provide PADDLE_API_KEY via environment or .env.${targetEnv} to verify catalog alignment.`
    findings.push({
      code: 'PADDLE_CATALOG_CHECK_UNAVAILABLE',
      severity: 'warning',
      message: notice,
    })
    return {
      checked: false,
      env: targetEnv,
      api_base_url: apiBaseUrl,
      reason: 'PADDLE_API_KEY_VALUE_UNAVAILABLE_REMOTELY',
      local_app_name: localMeta.primaryAppName,
      prices: [],
      warnings: [notice],
      errors: [],
    }
  }

  if (localInputs.priceIds.length === 0) {
    const notice = `Paddle catalog check (--verify-paddle) could not run for "${targetEnv}": no readable PADDLE_*PRICE_ID value found in local env files, wrangler vars, or process.env.`
    findings.push({
      code: 'PADDLE_CATALOG_PRICE_IDS_MISSING',
      severity: 'warning',
      message: notice,
    })
    return {
      checked: false,
      env: targetEnv,
      api_base_url: apiBaseUrl,
      reason: 'PADDLE_PRICE_ID_NOT_FOUND',
      local_app_name: localMeta.primaryAppName,
      prices: [],
      warnings: [notice],
      errors: [],
    }
  }

  const prices: PaddleCatalogPriceCheck[] = []
  const warnings: string[] = []
  const errors: string[] = []
  const mismatchSeverity: 'error' | 'warning' = targetEnv === 'production' ? 'error' : 'warning'

  const recordMismatch = (code: string, message: string): void => {
    if (mismatchSeverity === 'error') {
      errors.push(message)
    } else {
      warnings.push(message)
    }
    findings.push({
      code,
      severity: mismatchSeverity,
      message,
    })
  }

  const safeApiBaseUrl = assertSecureConsoleUrl(apiBaseUrl)

  for (const item of localInputs.priceIds) {
    const url = `${safeApiBaseUrl}/prices/${encodeURIComponent(item.value)}?include=product`
    try {
      const response = await globalThis.fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${localInputs.apiKey}`,
          Accept: 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })

      if (!response.ok) {
        let detail = `HTTP ${response.status}`
        try {
          const errJson = (await response.json()) as {
            error?: { detail?: string; code?: string }
          }
          if (errJson?.error?.detail) {
            detail = `HTTP ${response.status} (${errJson.error.code ?? 'error'}): ${errJson.error.detail}`
          }
        } catch {
          // ignore non-json error body
        }
        const safeMsg = redactSecretFromText(
          `Paddle catalog check failed for ${item.key} (${item.value}) against ${apiBaseUrl}: ${detail}`,
          localInputs.apiKey,
        )
        errors.push(safeMsg)
        findings.push({
          code: 'PADDLE_CATALOG_FETCH_FAILED',
          severity: 'error',
          message: safeMsg,
        })
        prices.push({
          key: item.key,
          price_id: item.value,
          product_id: null,
          product_name: null,
          amount: null,
          currency: null,
          billing_cycle: null,
          status: null,
          app_name_match: null,
          http_status: response.status,
        })
        continue
      }

      const payload = (await response.json()) as {
        data?: {
          id?: string
          product_id?: string
          name?: string | null
          description?: string | null
          status?: string | null
          billing_cycle?: { interval: string; frequency: number } | string | null
          unit_price?: { amount?: string | number; currency_code?: string }
          product?: { id?: string; name?: string | null; status?: string | null }
        }
      }
      const data = payload?.data
      const productId = data?.product_id ?? data?.product?.id ?? null
      const productName = data?.product?.name ?? data?.name ?? data?.description ?? null
      const amount =
        data?.unit_price?.amount !== undefined && data?.unit_price?.amount !== null
          ? String(data.unit_price.amount)
          : null
      const currency = data?.unit_price?.currency_code ? String(data.unit_price.currency_code).toUpperCase() : null
      const billingCycle = data?.billing_cycle ?? null
      const status = data?.status ?? null

      const appNameMatch = doesProductNameMatchLocalApp(productName, localMeta.appNames)

      const slot = inferPlanSlotFromPriceKey(item.key)
      const expectation = slot ? localMeta.planExpectations[slot] : undefined
      let amountMatch: boolean | null = null
      let currencyMatch: boolean | null = null
      let billingCycleMatch: boolean | null = null

      if (expectation?.amount_cents !== undefined && amount !== null) {
        const remoteAmountNum = Number(amount)
        if (Number.isFinite(remoteAmountNum)) {
          amountMatch = remoteAmountNum === expectation.amount_cents
          if (!amountMatch) {
            recordMismatch(
              'PADDLE_CATALOG_PRICE_MISMATCH',
              `Paddle price ${item.key} (${item.value}) remote amount ${amount} ${currency ?? ''} does not match local configured amount ${expectation.amount_cents} ${expectation.currency ?? 'USD'} for "${localMeta.primaryAppName ?? 'app'}" in ${targetEnv}.`,
            )
          }
        }
      }

      const expectedCur = expectation?.currency ?? localMeta.expectedCurrency
      if (expectedCur && currency) {
        currencyMatch = currency === expectedCur
        if (!currencyMatch) {
          recordMismatch(
            'PADDLE_CATALOG_PRICE_MISMATCH',
            `Paddle price ${item.key} (${item.value}) remote currency "${currency}" does not match local configured currency "${expectedCur}" in ${targetEnv}.`,
          )
        }
      }

      if (expectation?.interval) {
        const remoteInterval = normalizeRemoteBillingInterval(billingCycle)
        if (remoteInterval) {
          billingCycleMatch = remoteInterval === expectation.interval
          if (!billingCycleMatch) {
            recordMismatch(
              'PADDLE_CATALOG_PRICE_MISMATCH',
              `Paddle price ${item.key} (${item.value}) remote billing cycle "${remoteInterval}" does not match local configured interval "${expectation.interval}" in ${targetEnv}.`,
            )
          }
        }
      }

      if (appNameMatch === false) {
        recordMismatch(
          'PADDLE_CATALOG_APP_MISMATCH',
          `Paddle catalog product mismatch for ${item.key} (${item.value}) in ${targetEnv}: remote product "${productName}" does not match local app "${localMeta.primaryAppName ?? 'unknown'}" (possible shared sandbox fixture from another app).`,
        )
      }

      if (status && status.toLowerCase() !== 'active') {
        recordMismatch(
          'PADDLE_CATALOG_INACTIVE_PRICE',
          `Paddle price ${item.key} (${item.value}) has non-active status "${status}" in ${targetEnv}.`,
        )
      }

      prices.push({
        key: item.key,
        price_id: item.value,
        product_id: productId,
        product_name: productName,
        amount,
        currency,
        billing_cycle: billingCycle,
        status,
        app_name_match: appNameMatch,
        ...(amountMatch !== null ? { amount_match: amountMatch } : {}),
        ...(currencyMatch !== null ? { currency_match: currencyMatch } : {}),
        ...(billingCycleMatch !== null ? { billing_cycle_match: billingCycleMatch } : {}),
        http_status: response.status,
      })
    } catch (err) {
      const safeErr = redactSecretFromText(
        err instanceof Error ? err.message : String(err),
        localInputs.apiKey,
      )
      const message = `Paddle catalog check request failed for ${item.key} (${item.value}) against ${apiBaseUrl}: ${safeErr}`
      errors.push(message)
      findings.push({
        code: 'PADDLE_CATALOG_FETCH_FAILED',
        severity: 'error',
        message,
      })
      prices.push({
        key: item.key,
        price_id: item.value,
        product_id: null,
        product_name: null,
        amount: null,
        currency: null,
        billing_cycle: null,
        status: null,
        app_name_match: null,
      })
    }
  }

  return {
    checked: true,
    env: targetEnv,
    api_base_url: apiBaseUrl,
    local_app_name: localMeta.primaryAppName,
    prices,
    warnings,
    errors,
  }
}

export function runEnvCheck(
  projectDir: string,
  targetEnv: TargetEnv,
  opts?: { remoteSecrets?: boolean; configPath?: string },
): EnvCheckResult {
  const findings: EnvCheckFinding[] = []
  const { configPath, environments } = inspectWranglerEnvironments(projectDir, opts?.configPath)

  if (!configPath) {
    findings.push({
      code: 'WRANGLER_CONFIG_MISSING',
      severity: 'error',
      message: 'Wrangler config (wrangler.jsonc / wrangler.json / wrangler.toml / worker/wrangler.*) not found.',
    })
    return {
      preview_only: true,
      resources_verified: false,
      env: targetEnv,
      passed: false,
      dashboard_binding_drift: false,
      environments: [],
      findings,
    }
  }

  const parsedConfig = loadWranglerConfig(configPath)
  const relConfigPath = relative(projectDir, configPath)
  const hasExplicitMultiEnv = Boolean(parsedConfig.env?.sandbox || parsedConfig.env?.production)
  const targetSummary = environments.find((e) => e.env === targetEnv)
  if (!targetSummary) {
    if (!hasExplicitMultiEnv) {
      findings.push({
        code: 'TARGET_ENV_IMPLICIT_DEFAULT',
        severity: 'warning',
        message: `Wrangler config (${relConfigPath}) has no explicit env.${targetEnv} block; using top-level worker bindings.`,
      })
    } else {
      findings.push({
        code: 'TARGET_ENV_NOT_CONFIGURED',
        severity: 'error',
        message: `Environment "${targetEnv}" is not defined in ${relConfigPath}.`,
      })
    }
  }

  // TK-b1cfe9a8b163: Detect deprecated Unified Control Plane binding ("aisaas-dashboard-sandbox")
  const deprecatedDashboardBindings = inspectDeprecatedDashboardServiceBindings(
    projectDir,
    opts?.configPath,
  ).bindings
  const dashboardBindingDrift = deprecatedDashboardBindings.length > 0
  for (const drift of deprecatedDashboardBindings) {
    findings.push({
      code: 'DEPRECATED_DASHBOARD_SERVICE_BINDING',
      severity: 'warning',
      file: drift.file,
      message: `Deprecated service binding "${drift.binding}" -> "${DEPRECATED_DASHBOARD_SERVICE_NAME}" detected in ${drift.file} (${drift.scope}). Unified Control Plane converged Sandbox onto "${CANONICAL_DASHBOARD_SERVICE_NAME}" (https://console.aisaaskit.app). Update service to "${CANONICAL_DASHBOARD_SERVICE_NAME}" or run \`aisaaskit project upgrade --apply\`.`,
    })
  }

  const effectiveCfg =
    targetEnv !== 'local'
      ? parsedConfig.env?.[targetEnv] ?? (!hasExplicitMultiEnv ? parsedConfig : undefined)
      : undefined
  if (targetEnv !== 'local' && effectiveCfg) {
    const cfg = effectiveCfg
    const invalidD1 = cfg?.d1_databases?.some(
      (d) =>
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(d.database_id ?? '') ||
        /^0+$/.test(d.database_id!.replaceAll('-', '')),
    )
    const invalidKv = cfg?.kv_namespaces?.some((k) => isPlaceholderKvId(k.id))
    const invalidR2 = cfg?.r2_buckets?.some(
      (r) => !r.bucket_name || /placeholder|replace[-_]?me|^example$/i.test(r.bucket_name),
    )
    if (invalidD1 || invalidKv || invalidR2)
      findings.push({
        code: 'UNRESOLVED_BINDINGS',
        severity: 'warning',
        message:
          'Placeholder or missing resource IDs. Isolation can be checked, but this environment is preview only.',
      })
  }

  // Cross-environment resource mixing check (D1, R2, KV, Queues, GA4)
  const checkPairs: Array<[TargetEnv, TargetEnv]> = [
    ['sandbox', 'production'],
    ['local', 'production'],
    ['local', 'sandbox'],
  ]

  for (const [envA, envB] of checkPairs) {
    const a = environments.find((e) => e.env === envA)
    const b = environments.find((e) => e.env === envB)
    if (!a || !b) continue

    for (const id of a.d1_ids) {
      if (b.d1_ids.includes(id)) {
        findings.push({
          code: 'CROSS_ENV_D1_MIXING',
          severity: 'error',
          message: `Cross-environment D1 database_id collision between "${envA}" and "${envB}" (id="${id}").`,
        })
      }
    }
    for (const bucket of a.r2_buckets) {
      if (b.r2_buckets.includes(bucket)) {
        findings.push({
          code: 'CROSS_ENV_R2_MIXING',
          severity: 'error',
          message: `Cross-environment R2 bucket_name collision between "${envA}" and "${envB}" (bucket="${bucket}").`,
        })
      }
    }
    for (const kvId of a.kv_ids) {
      if (b.kv_ids.includes(kvId)) {
        findings.push({
          code: 'CROSS_ENV_KV_MIXING',
          severity: 'error',
          message: `Cross-environment KV namespace id collision between "${envA}" and "${envB}" (id="${kvId}").`,
        })
      }
    }
    for (const q of a.queues) {
      if (b.queues.includes(q)) {
        findings.push({
          code: 'CROSS_ENV_QUEUE_MIXING',
          severity: 'error',
          message: `Cross-environment Queue collision between "${envA}" and "${envB}" (queue="${q}").`,
        })
      }
    }
    if (
      envA === 'sandbox' &&
      envB === 'production' &&
      a.vars.GA4_MEASUREMENT_ID &&
      b.vars.GA4_MEASUREMENT_ID &&
      a.vars.GA4_MEASUREMENT_ID === b.vars.GA4_MEASUREMENT_ID
    ) {
      findings.push({
        code: 'CROSS_ENV_GA4_MIXING',
        severity: 'error',
        message: 'Sandbox and production share the same GA4_MEASUREMENT_ID.',
      })
    }
  }

  // Sandbox must never point at live Paddle or production worker
  const sandboxEnv = environments.find((e) => e.env === 'sandbox')
  if (sandboxEnv) {
    if (sandboxEnv.vars.PADDLE_ENV === 'live' || sandboxEnv.vars.PADDLE_ENV === 'production') {
      findings.push({
        code: 'SANDBOX_LIVE_BILLING',
        severity: 'error',
        message: 'Sandbox environment must not configure PADDLE_ENV=live/production.',
      })
    }
    if (sandboxEnv.vars.ROBOTS_NOINDEX === 'false') {
      findings.push({
        code: 'SANDBOX_INDEXABLE',
        severity: 'error',
        message: 'Sandbox environment must enforce noindex (ROBOTS_NOINDEX cannot be false).',
      })
    }
  }

  // Secret leakage in client bundles
  findings.push(...scanClientDirsForSecrets(projectDir))

  // Credentials readiness (expected OAuth/webhook callback URLs + Paddle live/sandbox prefix guard)
  const credentialsReadiness =
    targetEnv === 'sandbox' || targetEnv === 'production'
      ? evaluateCredentialsReadiness(projectDir, targetEnv, effectiveCfg, findings, {
          remoteSecrets: opts?.remoteSecrets,
          configPath: opts?.configPath,
        })
      : undefined
  const telemetryReadiness =
    (targetEnv === 'sandbox' || targetEnv === 'production') && credentialsReadiness
      ? buildTelemetryReadinessFromCredentials(targetEnv, effectiveCfg, credentialsReadiness)
      : undefined

  const passed = !findings.some((f) => f.severity === 'error')
  return {
    env: targetEnv,
    preview_only: !passed || findings.some((f) => f.code === 'UNRESOLVED_BINDINGS'),
    resources_verified: false,
    passed,
    dashboard_binding_drift: dashboardBindingDrift,
    environments: environments.map((e) => ({
      ...e,
      // Never leak raw var values that might look sensitive; expose safe non-secret vars keys
      vars: Object.fromEntries(
        Object.entries(e.vars).map(([k, v]) => [
          k,
          /SECRET|TOKEN|KEY|PASSWORD/i.test(k) ? '***REDACTED***' : v,
        ]),
      ),
    })),
    findings,
    ...(credentialsReadiness ? { credentials_readiness: credentialsReadiness } : {}),
    ...(telemetryReadiness ? { telemetry_readiness: telemetryReadiness } : {}),
  }
}

function buildTelemetryReadinessFromCredentials(
  env: Exclude<TargetEnv, 'local'>,
  effectiveCfg: WranglerBindingConfig | undefined,
  credentialsReadiness: CredentialsReadiness,
): TelemetryReadiness {
  const required = Boolean(credentialsReadiness.dashboard_token_required)
  const hasServiceBinding = (effectiveCfg?.services ?? []).some(
    (s) => (s.binding ?? '').trim().toUpperCase() === 'DASHBOARD',
  )
  const urlConfigured = Boolean(credentialsReadiness.dashboard_url_configured) || hasServiceBinding
  const tokenConfigured = Boolean(credentialsReadiness.dashboard_token_configured)
  const missing: Array<'AISAAS_DASHBOARD_URL' | 'AISAAS_DASHBOARD_TOKEN'> = []
  const remediation: string[] = []
  if (required && !urlConfigured) {
    missing.push('AISAAS_DASHBOARD_URL')
    remediation.push(
      `Add AISAAS_DASHBOARD_URL="https://console.aisaaskit.app" to wrangler env.${env}.vars (or bind the DASHBOARD service).`,
    )
  }
  if (required && !tokenConfigured) {
    missing.push('AISAAS_DASHBOARD_TOKEN')
    remediation.push(
      `Set AISAAS_DASHBOARD_TOKEN via \`aisaaskit env set AISAAS_DASHBOARD_TOKEN --env ${env} --remote --value-stdin\` or \`wrangler secret put AISAAS_DASHBOARD_TOKEN --env ${env}\`.`,
    )
  }
  return {
    env,
    required,
    ready: !required || missing.length === 0,
    dashboard_service_binding: hasServiceBinding,
    dashboard_url_configured: urlConfigured,
    dashboard_url_keys_found: credentialsReadiness.dashboard_url_keys_found ?? [],
    dashboard_token_configured: tokenConfigured,
    dashboard_token_keys_found: credentialsReadiness.dashboard_token_keys_found ?? [],
    remote_secrets_checked: credentialsReadiness.remote_secrets_checked,
    missing,
    remediation,
  }
}

export function inspectProjectTelemetryReadiness(
  projectDir: string,
  targetEnv: Exclude<TargetEnv, 'local'>,
  opts?: { remoteSecrets?: boolean; configPath?: string },
): {
  wrangler_found: boolean
  readiness: TelemetryReadiness
  findings: EnvCheckFinding[]
  site_url: string | null
} {
  const findings: EnvCheckFinding[] = []
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, opts?.configPath)
  if (!resolved) {
    return {
      wrangler_found: false,
      readiness: {
        env: targetEnv,
        required: false,
        ready: true,
        dashboard_service_binding: false,
        dashboard_url_configured: false,
        dashboard_url_keys_found: [],
        dashboard_token_configured: false,
        dashboard_token_keys_found: [],
        remote_secrets_checked: Boolean(opts?.remoteSecrets),
        missing: [],
        remediation: [],
      },
      findings,
      site_url: null,
    }
  }
  const parsedConfig = loadWranglerConfig(resolved.absolute)
  const hasExplicitMultiEnv = Boolean(parsedConfig.env?.sandbox || parsedConfig.env?.production)
  const effectiveCfg =
    parsedConfig.env?.[targetEnv] ?? (!hasExplicitMultiEnv ? parsedConfig : undefined)
  const credentials = evaluateCredentialsReadiness(projectDir, targetEnv, effectiveCfg, findings, {
    remoteSecrets: opts?.remoteSecrets,
  })
  const readiness = buildTelemetryReadinessFromCredentials(targetEnv, effectiveCfg, credentials)
  return {
    wrangler_found: true,
    readiness,
    findings: findings.filter(
      (f) => f.code === 'MISSING_DASHBOARD_URL' || f.code === 'MISSING_DASHBOARD_TOKEN',
    ),
    site_url: credentials.base_url,
  }
}

function readProjectIdForProbe(projectDir: string, explicitProjectId?: string): string {
  if (explicitProjectId && explicitProjectId.trim()) return explicitProjectId.trim()
  const configPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    try {
      const content = readFileSync(configPath, 'utf8')
      const match = /\b(?:projectId|project_id|appId)\s*:\s*['"]([a-zA-Z0-9._-]+)['"]/.exec(content)
      if (match?.[1]) return match[1]
    } catch {
      // ignore
    }
  }
  return basename(projectDir)
}

function extractConsoleQaEventCount(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') return null
  const obj = payload as Record<string, unknown>
  for (const key of [
    'excluded_qa_or_internal_events',
    'qa_events',
    'internal_events',
    'excluded_qa_events',
  ]) {
    if (typeof obj[key] === 'number' && Number.isFinite(obj[key])) {
      return obj[key] as number
    }
  }
  if (obj.data && typeof obj.data === 'object') {
    return extractConsoleQaEventCount(obj.data)
  }
  return null
}

export async function probeProjectTelemetry(
  projectDir: string,
  targetEnv: Exclude<TargetEnv, 'local'>,
  opts?: {
    projectId?: string
    siteUrl?: string
    configPath?: string
    flags?: Record<string, FlagValue>
  },
): Promise<TelemetryProbeResult> {
  const probeId = `probe_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const projectId = readProjectIdForProbe(projectDir, opts?.projectId)
  const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, opts?.configPath)
  const parsedConfig = resolved ? loadWranglerConfig(resolved.absolute) : null
  const hasExplicitMultiEnv = Boolean(parsedConfig?.env?.sandbox || parsedConfig?.env?.production)
  const effectiveCfg =
    parsedConfig?.env?.[targetEnv] ?? (!hasExplicitMultiEnv ? parsedConfig ?? undefined : undefined)
  const resolvedSiteUrl =
    opts?.siteUrl?.trim() ||
    resolveEnvBaseUrl(projectDir, targetEnv, effectiveCfg) ||
    effectiveCfg?.vars?.PUBLIC_BASE_URL?.trim() ||
    effectiveCfg?.vars?.SITE_URL?.trim() ||
    effectiveCfg?.vars?.APP_URL?.trim() ||
    null

  if (!resolvedSiteUrl) {
    return {
      probed: false,
      ok: false,
      env: targetEnv,
      project_id: projectId,
      probe_id: probeId,
      site_url: null,
      collect_endpoint: null,
      collect_status: null,
      console_verified: false,
      console_qa_events_before: null,
      console_qa_events_after: null,
      console_qa_events_delta: null,
      error:
        'Unable to resolve target site URL for telemetry probe. Pass --site-url <https://...> or configure routes/PUBLIC_BASE_URL in wrangler.',
    }
  }

  const conn = resolveConsoleConnection({
    flags: opts?.flags ?? {},
    targetEnv,
    requireUrl: false,
    requireToken: false,
  })
  if (!conn.baseUrl || !conn.token) {
    return {
      probed: false,
      ok: false,
      env: targetEnv,
      project_id: projectId,
      probe_id: probeId,
      site_url: resolvedSiteUrl,
      collect_endpoint: `${resolvedSiteUrl.replace(/\/+$/, '')}/e?utm_source=qa`,
      collect_status: null,
      console_verified: false,
      console_qa_events_before: null,
      console_qa_events_after: null,
      console_qa_events_delta: null,
      error: `AISaaS Console credentials are not configured for "${targetEnv}". Run \`aisaaskit login --env ${targetEnv}\` before running --probe-telemetry.`,
    }
  }

  const funnelPath = projectApiPath(projectId, targetEnv, '/funnel')
  let beforeCount: number | null = null
  try {
    const beforeData = await consoleFetchJson<Record<string, unknown>>(conn, funnelPath, {
      method: 'GET',
      maxRetries: 0,
      timeoutMs: 8000,
    })
    beforeCount = extractConsoleQaEventCount(beforeData)
  } catch (err) {
    return {
      probed: false,
      ok: false,
      env: targetEnv,
      project_id: projectId,
      probe_id: probeId,
      site_url: resolvedSiteUrl,
      collect_endpoint: `${resolvedSiteUrl.replace(/\/+$/, '')}/e?utm_source=qa`,
      collect_status: null,
      console_verified: false,
      console_qa_events_before: null,
      console_qa_events_after: null,
      console_qa_events_delta: null,
      error: `Failed to query baseline Console funnel (${funnelPath}): ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  const collectEndpoint = `${resolvedSiteUrl.replace(/\/+$/, '')}/e?utm_source=qa`
  const probeEvent = {
    event_id: probeId,
    event_name: 'page_view',
    visitor_id: `qa-${probeId}`,
    session_id: `qa-sess-${probeId}`,
    path: `/?utm_source=qa&aisaas_probe=${probeId}`,
    utm_source: 'qa',
    is_internal: true,
    env: targetEnv,
    occurred_at: new Date().toISOString(),
    properties: { probe: true, probe_id: probeId },
  }

  let collectStatus: number | null = null
  try {
    const res = await fetch(collectEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AISaaS-QA': '1',
      },
      body: JSON.stringify(probeEvent),
      signal: AbortSignal.timeout(10_000),
    })
    collectStatus = res.status
    if (!res.ok) {
      return {
        probed: true,
        ok: false,
        env: targetEnv,
        project_id: projectId,
        probe_id: probeId,
        site_url: resolvedSiteUrl,
        collect_endpoint: collectEndpoint,
        collect_status: collectStatus,
        console_verified: false,
        console_qa_events_before: beforeCount,
        console_qa_events_after: null,
        console_qa_events_delta: null,
        error: `Site 1P collector ${collectEndpoint} returned HTTP ${collectStatus}.`,
      }
    }
  } catch (err) {
    return {
      probed: true,
      ok: false,
      env: targetEnv,
      project_id: projectId,
      probe_id: probeId,
      site_url: resolvedSiteUrl,
      collect_endpoint: collectEndpoint,
      collect_status: null,
      console_verified: false,
      console_qa_events_before: beforeCount,
      console_qa_events_after: null,
      console_qa_events_delta: null,
      error: `Failed to POST QA probe event to ${collectEndpoint}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  const rawDelay = process.env.AISAAS_TELEMETRY_PROBE_DELAY_MS
  const delayMs = rawDelay !== undefined && Number.isFinite(Number(rawDelay)) ? Math.max(0, Number(rawDelay)) : 800
  let afterCount: number | null = null
  let consoleVerified = false

  for (let attempt = 0; attempt < 3; attempt++) {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs))
    }
    try {
      const afterData = await consoleFetchJson<Record<string, unknown>>(conn, funnelPath, {
        method: 'GET',
        maxRetries: 0,
        timeoutMs: 8000,
      })
      afterCount = extractConsoleQaEventCount(afterData)
      if (beforeCount !== null && afterCount !== null && afterCount > beforeCount) {
        consoleVerified = true
        break
      }
      if (beforeCount === null && afterCount !== null && afterCount > 0) {
        consoleVerified = true
        break
      }
    } catch {
      // retry on transient read error
    }
  }

  const delta =
    beforeCount !== null && afterCount !== null ? afterCount - beforeCount : null

  return {
    probed: true,
    ok: consoleVerified,
    env: targetEnv,
    project_id: projectId,
    probe_id: probeId,
    site_url: resolvedSiteUrl,
    collect_endpoint: collectEndpoint,
    collect_status: collectStatus,
    console_verified: consoleVerified,
    console_qa_events_before: beforeCount,
    console_qa_events_after: afterCount,
    console_qa_events_delta: delta,
    ...(!consoleVerified
      ? {
          error: `Site ${collectEndpoint} accepted the QA probe (HTTP ${collectStatus}), but AISaaS Console (${funnelPath}) did not record an incremented QA/internal event count (before=${String(beforeCount)}, after=${String(afterCount)}). Verify Worker AISAAS_DASHBOARD_URL / AISAAS_DASHBOARD_TOKEN secrets.`,
        }
      : {}),
  }
}

export async function runEnvCheckAsync(
  projectDir: string,
  targetEnv: TargetEnv,
  opts?: {
    remoteSecrets?: boolean
    verifyPaddle?: boolean
    probeTelemetry?: boolean
    projectId?: string
    siteUrl?: string
    flags?: Record<string, FlagValue>
    configPath?: string
  },
): Promise<EnvCheckResult> {
  const result = runEnvCheck(projectDir, targetEnv, {
    remoteSecrets: opts?.remoteSecrets,
    configPath: opts?.configPath,
  })
  const extraFindings: EnvCheckFinding[] = []
  let paddleCatalogCheck: PaddleCatalogCheckResult | undefined
  let telemetryProbe: TelemetryProbeResult | undefined

  if (opts?.verifyPaddle) {
    const resolved = resolveExplicitOrDefaultWranglerConfig(projectDir, opts?.configPath)
    const parsedConfig = resolved ? loadWranglerConfig(resolved.absolute) : null
    const hasExplicitMultiEnv = Boolean(parsedConfig?.env?.sandbox || parsedConfig?.env?.production)
    const effectiveCfg =
      targetEnv === 'local'
        ? parsedConfig?.env?.local ?? parsedConfig ?? undefined
        : parsedConfig?.env?.[targetEnv] ?? (!hasExplicitMultiEnv ? parsedConfig ?? undefined : undefined)

    paddleCatalogCheck = await verifyPaddleCatalogAlignment(
      projectDir,
      targetEnv,
      effectiveCfg,
      parsedConfig,
      extraFindings,
    )
  }

  if (opts?.probeTelemetry && targetEnv !== 'local') {
    telemetryProbe = await probeProjectTelemetry(projectDir, targetEnv, {
      projectId: opts.projectId,
      siteUrl: opts.siteUrl,
      configPath: opts.configPath,
      flags: opts.flags,
    })
    if (!telemetryProbe.ok) {
      extraFindings.push({
        code: 'TELEMETRY_PROBE_FAILED',
        severity: 'error',
        message:
          telemetryProbe.error ??
          `1P telemetry probe failed for "${targetEnv}" (${telemetryProbe.collect_endpoint ?? 'unknown endpoint'}).`,
      })
    }
  }

  if (extraFindings.length === 0 && !paddleCatalogCheck && !telemetryProbe) {
    return result
  }

  const mergedFindings = [...result.findings, ...extraFindings]
  const passed = !mergedFindings.some((f) => f.severity === 'error')
  return {
    ...result,
    passed,
    preview_only: !passed || mergedFindings.some((f) => f.code === 'UNRESOLVED_BINDINGS'),
    findings: mergedFindings,
    ...(paddleCatalogCheck ? { paddle_catalog_check: paddleCatalogCheck } : {}),
    ...(telemetryProbe ? { telemetry_probe: telemetryProbe } : {}),
  }
}

const ENV_LIST_SPEC: CommandSpec = {
  id: 'env.list',
  path: ['env', 'list'],
  summary:
    'List configured Cloudflare environments, resource bindings (D1/R2/KV/Queues), and Cron triggers from wrangler.jsonc / wrangler.toml',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      config_path: { type: 'string' },
      environments: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting local, sandbox, and production resource bindings'],
  avoidWhen: [],
  examples: ['aisaaskit env list --json', 'aisaaskit env list --project my-app --json'],
}

const SECRET_KEY_NAME_RE = /^[A-Z][A-Z0-9_]*$/
const SECRET_CLASSIFY_RE = /(?:SECRET|TOKEN|KEY|PASSWORD|PRIVATE|WEBHOOK|CREDENTIALS)/i

function parseEnvFileKeys(filePath: string): string[] {
  if (!existsSync(filePath)) return []
  const keys = new Set<string>()
  const content = readFileSync(filePath, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line
    const eqIdx = normalized.indexOf('=')
    if (eqIdx <= 0) continue
    const key = normalized.slice(0, eqIdx).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      keys.add(key)
    }
  }
  return Array.from(keys).sort()
}

const ENV_PLAIN_SAFE_RE = /^[^\s#'"`\\$]+$/
const ENV_DISALLOWED_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f]/

export function formatEnvValue(key: string, value: string): string {
  if (ENV_DISALLOWED_CONTROL_RE.test(value)) {
    throw new CliExecutionError({
      code: 'ENV_VALUE_UNREPRESENTABLE',
      category: 'args',
      reason: `Value for "${key}" contains newline or control characters that cannot round-trip losslessly through Node --env-file / util.parseEnv.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Remove newline/control characters for local .env files, or use --remote to push directly to Cloudflare Worker.',
    })
  }

  const candidates: string[] = []
  if (ENV_PLAIN_SAFE_RE.test(value)) {
    candidates.push(value)
  }
  if (!value.includes("'")) {
    candidates.push(`'${value}'`)
  }
  if (!value.includes('"') && !value.includes('\\') && !value.includes('$')) {
    candidates.push(`"${value}"`)
  }
  if (!value.includes('`')) {
    candidates.push(`\`${value}\``)
  }
  if (!value.includes('"') && (value.includes('\\') || value.includes('$'))) {
    candidates.push(`"${value}"`)
  }

  for (const candidate of candidates) {
    const formattedLine = `${key}=${candidate}`
    const parsed = parseEnv(formattedLine)
    if (Object.prototype.hasOwnProperty.call(parsed, key) && parsed[key] === value) {
      return candidate
    }
  }

  throw new CliExecutionError({
    code: 'ENV_VALUE_UNREPRESENTABLE',
    category: 'args',
    reason: `Value for "${key}" cannot round-trip losslessly through Node --env-file / util.parseEnv.`,
    exitCode: EXIT_CODES.INVALID_ARGS,
    hint: 'Avoid combining single quotes, double quotes, and backticks (or incompatible escapes) in a local .env file value, or use --remote to push directly to Cloudflare Worker.',
  })
}

function upsertEnvFileKey(filePath: string, key: string, formattedLine: string): void {
  const existingLines = existsSync(filePath)
    ? readFileSync(filePath, 'utf8').split(/\r?\n/)
    : []
  let replaced = false
  const nextLines = existingLines.map((line) => {
    const trimmed = line.trim()
    const normalized = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIdx = normalized.indexOf('=')
    if (eqIdx > 0 && normalized.slice(0, eqIdx).trim() === key) {
      replaced = true
      return formattedLine
    }
    return line
  })
  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
    nextLines.pop()
  }
  if (!replaced) {
    nextLines.push(formattedLine)
  }
  writeFileSync(filePath, nextLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
  chmodSync(filePath, 0o600)
}

function extractRequiredEnvKeysFromConfig(projectDir: string): string[] {
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (!existsSync(cfgPath)) return []
  const content = readFileSync(cfgPath, 'utf8')
  const keys = new Set<string>()

  for (const arrMatch of content.matchAll(/(?:requiredEnv|envVars|required_env)\s*:\s*\[([^\]]*)\]/g)) {
    for (const item of arrMatch[1].matchAll(/['"]([A-Z][A-Z0-9_]*)['"]/g)) {
      keys.add(item[1])
    }
  }
  for (const procMatch of content.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
    keys.add(procMatch[1])
  }
  return Array.from(keys).sort()
}

const ENV_CHECK_SPEC: CommandSpec = {
  id: 'env.check',
  path: ['env', 'check'],
  summary: 'Validate environment isolation (blocks cross-env D1/R2/KV mixing and client bundle secret leaks)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      from: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Source environment for pairwise env-to-env comparison' },
      to: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment for pairwise env-to-env comparison' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      'remote-secrets': {
        type: 'boolean',
        description:
          'Query remote Cloudflare Worker secret names via wrangler secret list --format json (sandbox/production only; default false)',
      },
      'verify-paddle': {
        type: 'boolean',
        description:
          'Perform read-only Paddle catalog alignment verification (GET /prices/{priceId}?include=product) when PADDLE_API_KEY and PADDLE_*PRICE_ID are readable locally',
      },
      'probe-telemetry': {
        type: 'boolean',
        description:
          'Send 1 QA-tagged (utm_source=qa) probe event to the site /e endpoint and verify AISaaS Console receives it (sandbox/production only)',
      },
      'site-url': {
        type: 'string',
        description: 'Optional target site base URL override for --probe-telemetry (defaults to wrangler routes/PUBLIC_BASE_URL)',
      },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      passed: { type: 'boolean' },
      dashboard_binding_drift: { type: 'boolean' },
      findings: { type: 'array' },
      credentials_readiness: { type: 'object' },
      telemetry_readiness: { type: 'object' },
      telemetry_probe: { type: 'object' },
      paddle_catalog_check: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running pre-deploy isolation and secret leakage checks before any push'],
  avoidWhen: [],
  examples: [
    'aisaaskit env check --env sandbox --json',
    'aisaaskit env check --env sandbox --remote-secrets --json',
    'aisaaskit env check --env sandbox --verify-paddle --json',
    'aisaaskit env check --project my-app --env production --json',
  ],
}

const ENV_SET_SPEC: CommandSpec = {
  id: 'env.set',
  path: ['env', 'set'],
  summary: 'Validate secret key & target --env, write local .env.<env> (0600) or push Cloudflare Worker secret via stdin (--remote) without echoing value',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      key: { type: 'string', description: 'UPPER_SNAKE_CASE secret key name (or positional 1)' },
      value: { type: 'string', description: 'Secret value (never echoed in output; or positional 2, or use --value-stdin / --stdin)' },
      'value-stdin': {
        type: 'boolean',
        description: 'Read secret value from stdin so it never appears in shell history or process argv',
      },
      stdin: {
        type: 'boolean',
        description: 'Alias for --value-stdin; read secret value from stdin so it never appears in shell history or process argv',
      },
      remote: {
        type: 'boolean',
        description: 'Push secret directly to Cloudflare Worker via wrangler secret put (stdin piped; requires --env sandbox|production and --yes for production)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
    required: ['env', 'key'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      key: { type: 'string' },
      masked: { type: 'string' },
      value_masked: { type: 'string' },
      value_length: { type: 'number' },
      dry_run: { type: 'boolean' },
      remote: { type: 'boolean' },
      remote_pushed: { type: 'boolean' },
      auth_fallback_used: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['env.secret.write'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Setting an environment secret in local .env.<env> (mode 0600) or pushing a Cloudflare Worker secret with --remote'],
  avoidWhen: ['Committing secrets into git-tracked files or client bundles'],
  examples: [
    'aisaaskit env set --env local --key OPENAI_API_KEY --value <secret> --json',
    'aisaaskit env set --project my-app --env sandbox --key PADDLE_API_KEY --value <secret> --remote --json',
    'printf "%s" "$SECRET" | aisaaskit env set --project my-app --env production --key PADDLE_API_KEY --value-stdin --remote --yes --json',
  ],
}

const ENV_SECRETS_SPEC: CommandSpec = {
  id: 'env.secrets',
  path: ['env', 'secrets'],
  summary: 'List configured secret KEY NAMES only (values strictly omitted/masked) from project .env* files, wrangler.jsonc, and optionally remote Cloudflare Worker secrets (--remote)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      remote: {
        type: 'boolean',
        description: 'Query remote Cloudflare Worker secret names via wrangler secret list --format json (requires --env sandbox|production)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      count: { type: 'number' },
      keys: { type: 'array', items: { type: 'string' } },
      sources: { type: 'array' },
      remote_secrets_checked: { type: 'boolean' },
      remote_secret_names: { type: 'array', items: { type: 'string' } },
      auth_fallback_used: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['env.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing which secret key names are configured locally or remotely without ever exposing secret values'],
  avoidWhen: [],
  examples: [
    'aisaaskit env secrets --json',
    'aisaaskit env secrets --project my-app --env sandbox --json',
    'aisaaskit env secrets --project my-app --env sandbox --remote --json',
  ],
}

const ENV_DIFF_SPEC: CommandSpec = {
  id: 'env.diff',
  path: ['env', 'diff'],
  summary:
    'Diff required env keys in .env.example (or .dev.vars.example) / aisaas.config.ts against target --env file and report missing/extra keys (read-only)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      from: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Source environment for pairwise env-to-env comparison' },
      to: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment for pairwise env-to-env comparison' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      example: {
        type: 'string',
        description: 'Path to example env file (defaults to .env.example, falling back to .dev.vars.example)',
      },
      'remote-secrets': {
        type: 'boolean',
        description:
          'Query remote Cloudflare Worker secret names via wrangler secret list --format json (sandbox/production only; default false) so deployed Worker secrets count as configured',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      in_sync: { type: 'boolean' },
      missing_keys: { type: 'array', items: { type: 'string' } },
      optional_keys: { type: 'array', items: { type: 'string' } },
      optional_missing_keys: { type: 'array', items: { type: 'string' } },
      required_any: { type: 'array' },
      extra_keys: { type: 'array', items: { type: 'string' } },
      wrangler_var_keys: { type: 'array', items: { type: 'string' } },
      environments_diff: { type: 'object' },
      remote_secrets_checked: { type: 'boolean' },
      remote_secret_names: { type: 'array', items: { type: 'string' } },
      auth_fallback_used: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['env.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking for missing or undocumented environment keys before deploying or running locally'],
  avoidWhen: [],
  examples: [
    'aisaaskit env diff --env local --json',
    'aisaaskit env diff --project my-app --env sandbox --json',
    'aisaaskit env diff --project my-app --env sandbox --remote-secrets --json',
  ],
}

export function isPlaceholderD1Id(id?: string): boolean {
  const trimmed = (id ?? '').trim()
  if (!trimmed) return true
  if (/^(?:REPLACE_WITH_|local-|sandbox-|prod-|placeholder|00000000-)/i.test(trimmed)) return true
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(trimmed)) return true
  if (/^0+$/.test(trimmed.replaceAll('-', ''))) return true
  return false
}

export function isPlaceholderKvId(id?: string): boolean {
  const trimmed = (id ?? '').trim()
  if (!trimmed) return true
  if (/^(?:REPLACE_WITH_|REPLACE_ME|TODO|local-|sandbox-|prod-|placeholder|00000000)/i.test(trimmed)) {
    return true
  }
  if (!/^[a-f0-9]{32}$/i.test(trimmed)) return true
  if (/^0+$/.test(trimmed)) return true
  return false
}

export function parseWranglerKvListOutput(output: string): Map<string, string> {
  const map = new Map<string, string>()
  const jsonStart = output.indexOf('[')
  const jsonEnd = output.lastIndexOf(']')
  if (jsonStart < 0 || jsonEnd < jsonStart) return map
  try {
    const parsed = JSON.parse(output.slice(jsonStart, jsonEnd + 1)) as Array<{
      id?: string
      title?: string
    }>
    if (Array.isArray(parsed)) {
      for (const row of parsed) {
        const title = typeof row?.title === 'string' ? row.title.trim() : ''
        const id = typeof row?.id === 'string' ? row.id.trim() : ''
        if (title && id && !isPlaceholderKvId(id)) {
          map.set(title, id)
        }
      }
    }
  } catch {
    // ignore malformed output
  }
  return map
}

export function parseWranglerKvCreateId(output: string): string | null {
  const explicitJson = /"id"\s*:\s*"([a-f0-9]{32})"/i.exec(output)
  if (explicitJson?.[1] && !isPlaceholderKvId(explicitJson[1])) return explicitJson[1]
  const explicitToml = /\bid\s*=\s*['"]([a-f0-9]{32})['"]/i.exec(output)
  if (explicitToml?.[1] && !isPlaceholderKvId(explicitToml[1])) return explicitToml[1]
  for (const m of output.matchAll(/\b([a-f0-9]{32})\b/gi)) {
    if (m[1] && !isPlaceholderKvId(m[1])) return m[1]
  }
  return null
}

export function parseWranglerQueuesListOutput(output: string): Set<string> {
  const queues = new Set<string>()
  const trimmed = output.trim()

  const tryAddFromArray = (arr: unknown[]): void => {
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        queues.add(item.trim())
      } else if (item && typeof item === 'object') {
        const rec = item as { queue_name?: unknown; name?: unknown }
        const name =
          typeof rec.queue_name === 'string'
            ? rec.queue_name.trim()
            : typeof rec.name === 'string'
              ? rec.name.trim()
              : ''
        if (name) queues.add(name)
      }
    }
  }

  // 1. JSON array or object output
  const jsonArrStart = trimmed.indexOf('[')
  const jsonArrEnd = trimmed.lastIndexOf(']')
  if (jsonArrStart >= 0 && jsonArrEnd > jsonArrStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonArrStart, jsonArrEnd + 1)) as unknown
      if (Array.isArray(parsed)) {
        tryAddFromArray(parsed)
        if (queues.size > 0 || trimmed.startsWith('[')) {
          return queues
        }
      }
    } catch {
      // fall through
    }
  }

  const jsonObjStart = trimmed.indexOf('{')
  const jsonObjEnd = trimmed.lastIndexOf('}')
  if (jsonObjStart >= 0 && jsonObjEnd > jsonObjStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonObjStart, jsonObjEnd + 1)) as {
        queues?: unknown
        result?: unknown
      }
      if (Array.isArray(parsed?.queues)) {
        tryAddFromArray(parsed.queues)
        if (queues.size > 0 || trimmed.startsWith('{')) {
          return queues
        }
      }
      if (Array.isArray(parsed?.result)) {
        tryAddFromArray(parsed.result)
        if (queues.size > 0 || trimmed.startsWith('{')) {
          return queues
        }
      }
    } catch {
      // fall through
    }
  }

  // 2. Unicode/ASCII table output (e.g. `│ id │ name │ created_on │ ... │`)
  let nameColIdx = -1
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || (!line.includes('│') && !line.includes('|'))) continue
    if (/^[┌├└─┬┼┴+\-=\s]+$/.test(line)) continue
    const rawCells = line.split(/[│|]/)
    const cells = rawCells
      .slice(1, rawCells.length > 1 ? rawCells.length - 1 : rawCells.length)
      .map((c) => c.trim())
    if (cells.length === 0) continue

    if (nameColIdx < 0) {
      const idx = cells.findIndex((c) => /^(?:name|queue[_ ]?name)$/i.test(c))
      if (idx >= 0) {
        nameColIdx = idx
        continue
      }
    } else if (cells[nameColIdx]) {
      const candidate = cells[nameColIdx]
      if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(candidate)) {
        queues.add(candidate)
      }
    }
  }

  // 3. Key-value fallback (`name: <queue>` / `queue_name: <queue>`)
  for (const match of output.matchAll(/^\s*(?:queue_name|name)\s*:\s*([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})\s*$/gim)) {
    if (match[1]) queues.add(match[1].trim())
  }

  return queues
}

export function parseWranglerD1ListOutput(output: string): Map<string, string> {
  const map = new Map<string, string>()
  const jsonStart = output.indexOf('[')
  if (jsonStart < 0) return map
  try {
    const parsed = JSON.parse(output.slice(jsonStart)) as Array<{
      uuid?: string
      id?: string
      name?: string
    }>
    if (Array.isArray(parsed)) {
      for (const row of parsed) {
        const name = typeof row.name === 'string' ? row.name.trim() : ''
        const uuid = typeof row.uuid === 'string' ? row.uuid.trim() : typeof row.id === 'string' ? row.id.trim() : ''
        if (name && uuid && !isPlaceholderD1Id(uuid)) {
          map.set(name, uuid)
        }
      }
    }
  } catch {
    // ignore malformed output
  }
  return map
}

export function parseWranglerD1CreateId(output: string): string | null {
  const explicitJson = /"database_id"\s*:\s*"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})"/i.exec(output)
  if (explicitJson?.[1] && !isPlaceholderD1Id(explicitJson[1])) return explicitJson[1]
  const explicitToml = /database_id\s*=\s*['"]([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})['"]/i.exec(output)
  if (explicitToml?.[1] && !isPlaceholderD1Id(explicitToml[1])) return explicitToml[1]
  for (const m of output.matchAll(/\b([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/gi)) {
    if (m[1] && !isPlaceholderD1Id(m[1])) return m[1]
  }
  return null
}

export function parseWranglerR2ListOutput(output: string): Set<string> {
  const buckets = new Set<string>()
  const jsonStart = output.indexOf('[')
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(output.slice(jsonStart)) as Array<{ name?: string }>
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item?.name === 'string' && item.name.trim()) {
            buckets.add(item.name.trim())
          }
        }
      }
    } catch {
      // fall through to line parser
    }
  }
  for (const match of output.matchAll(/^\s*name\s*:\s*([a-z0-9][a-z0-9-]{1,62})\s*$/gim)) {
    if (match[1]) buckets.add(match[1].trim())
  }
  return buckets
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findMatchingDelimiter(
  text: string,
  openIndex: number,
  openChar: '{' | '[',
  closeChar: '}' | ']',
): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findJsoncRootObjectRange(text: string): { start: number; end: number } | null {
  let rootStart = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '{') {
      rootStart = i
      break
    }
  }
  if (rootStart < 0) return null
  const rootEnd = findMatchingDelimiter(text, rootStart, '{', '}')
  if (rootEnd <= rootStart) return null
  return { start: rootStart, end: rootEnd + 1 }
}

function extractTopLevelObjectsInArray(
  text: string,
  arrStart: number,
  arrEnd: number,
): Array<{ start: number; end: number }> {
  const objects: Array<{ start: number; end: number }> = []
  let i = arrStart + 1
  let inString = false
  let escaped = false
  while (i < arrEnd - 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < arrEnd && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < arrEnd && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '"') {
      inString = true
      i++
      continue
    }
    if (ch === '{') {
      const end = findMatchingDelimiter(text, i, '{', '}')
      if (end > i && end < arrEnd) {
        objects.push({ start: i, end: end + 1 })
        i = end + 1
        continue
      }
    }
    i++
  }
  return objects
}

export function patchWranglerD1DatabaseId(
  raw: string,
  configPath: string,
  opts: {
    env: string
    binding: string
    databaseName: string
    hasExplicitEnvBlock: boolean
    newId: string
  },
): { content: string; patched: boolean } {
  if (configPath.endsWith('.toml')) {
    const headerPattern = opts.hasExplicitEnvBlock
      ? `\\[\\[env\\.${escapeRegex(opts.env)}\\.d1_databases\\]\\]`
      : `\\[\\[d1_databases\\]\\]`
    const sectionRe = new RegExp(
      `(${headerPattern}[\\s\\S]*?)(?=\\r?\\n\\s*\\[|(?![\\s\\S]))`,
      'g',
    )
    let patched = false
    const updated = raw.replace(sectionRe, (section) => {
      if (patched) return section
      const nameMatches = new RegExp(
        `^\\s*database_name\\s*=\\s*['"]${escapeRegex(opts.databaseName)}['"]`,
        'm',
      ).test(section)
      const bindingMatches = new RegExp(
        `^\\s*binding\\s*=\\s*['"]${escapeRegex(opts.binding)}['"]`,
        'm',
      ).test(section)
      if (!nameMatches && !bindingMatches) return section
      patched = true
      if (/^\s*database_id\s*=\s*['"][^'"]*['"]/m.test(section)) {
        return section.replace(
          /^(\s*database_id\s*=\s*)['"][^'"]*['"]/m,
          `$1"${opts.newId}"`,
        )
      }
      const trimmedEnd = section.replace(/\s*$/, '')
      return `${trimmedEnd}\ndatabase_id = "${opts.newId}"\n`
    })
    return { content: updated, patched }
  }

  const rootRange = findJsoncRootObjectRange(raw)
  if (!rootRange) return { content: raw, patched: false }

  let scopeStart = rootRange.start
  let scopeEnd = rootRange.end
  if (opts.hasExplicitEnvBlock) {
    const envBlock = findDirectJsoncPropertyBlock(raw, rootRange.start, rootRange.end, 'env', '{')
    if (!envBlock) return { content: raw, patched: false }
    const targetEnvBlock = findDirectJsoncPropertyBlock(raw, envBlock.start, envBlock.end, opts.env, '{')
    if (!targetEnvBlock) return { content: raw, patched: false }
    scopeStart = targetEnvBlock.start
    scopeEnd = targetEnvBlock.end
  }

  const d1Array = findDirectJsoncPropertyBlock(raw, scopeStart, scopeEnd, 'd1_databases', '[')
  if (!d1Array) return { content: raw, patched: false }

  const objects = extractTopLevelObjectsInArray(raw, d1Array.start, d1Array.end)
  const nameRe = new RegExp(`"database_name"\\s*:\\s*"${escapeRegex(opts.databaseName)}"`)
  const bindingRe = new RegExp(`"binding"\\s*:\\s*"${escapeRegex(opts.binding)}"`)

  const targetObj =
    objects.find((o) => nameRe.test(raw.slice(o.start, o.end))) ??
    objects.find((o) => bindingRe.test(raw.slice(o.start, o.end)))
  if (!targetObj) return { content: raw, patched: false }

  const objSlice = raw.slice(targetObj.start, targetObj.end)
  let nextSlice: string
  if (/"database_id"\s*:\s*"[^"]*"/.test(objSlice)) {
    nextSlice = objSlice.replace(/"database_id"\s*:\s*"[^"]*"/, `"database_id": "${opts.newId}"`)
  } else {
    const indentMatch = /\n([ \t]+)"[^"]+"\s*:/.exec(objSlice)
    const indent = indentMatch?.[1] ?? '      '
    const closeIdx = objSlice.lastIndexOf('}')
    const beforeClose = objSlice.slice(0, closeIdx).replace(/\s*$/, '')
    const needsComma = !beforeClose.endsWith('{') && !beforeClose.endsWith(',')
    nextSlice = `${beforeClose}${needsComma ? ',' : ''}\n${indent}"database_id": "${opts.newId}"\n${indent.slice(0, Math.max(0, indent.length - 2))}}`
  }

  const nextContent = raw.slice(0, targetObj.start) + nextSlice + raw.slice(targetObj.end)
  return { content: nextContent, patched: nextContent !== raw }
}

export function patchWranglerKvNamespaceId(
  raw: string,
  configPath: string,
  opts: {
    env: string
    binding: string
    hasExplicitEnvBlock: boolean
    newId: string
  },
): { content: string; patched: boolean } {
  if (configPath.endsWith('.toml')) {
    const headerPattern = opts.hasExplicitEnvBlock
      ? `\\[\\[env\\.${escapeRegex(opts.env)}\\.kv_namespaces\\]\\]`
      : `\\[\\[kv_namespaces\\]\\]`
    const sectionRe = new RegExp(
      `(${headerPattern}[\\s\\S]*?)(?=\\r?\\n\\s*\\[|(?![\\s\\S]))`,
      'g',
    )
    let patched = false
    const updated = raw.replace(sectionRe, (section) => {
      if (patched) return section
      const bindingMatches = new RegExp(
        `^\\s*binding\\s*=\\s*['"]${escapeRegex(opts.binding)}['"]`,
        'm',
      ).test(section)
      if (!bindingMatches) return section
      patched = true
      if (/^\s*id\s*=\s*['"][^'"]*['"]/m.test(section)) {
        return section.replace(/^(\s*id\s*=\s*)['"][^'"]*['"]/m, `$1"${opts.newId}"`)
      }
      const trimmedEnd = section.replace(/\s*$/, '')
      return `${trimmedEnd}\nid = "${opts.newId}"\n`
    })
    return { content: updated, patched }
  }

  const rootRange = findJsoncRootObjectRange(raw)
  if (!rootRange) return { content: raw, patched: false }

  let scopeStart = rootRange.start
  let scopeEnd = rootRange.end
  if (opts.hasExplicitEnvBlock) {
    const envBlock = findDirectJsoncPropertyBlock(raw, rootRange.start, rootRange.end, 'env', '{')
    if (!envBlock) return { content: raw, patched: false }
    const targetEnvBlock = findDirectJsoncPropertyBlock(raw, envBlock.start, envBlock.end, opts.env, '{')
    if (!targetEnvBlock) return { content: raw, patched: false }
    scopeStart = targetEnvBlock.start
    scopeEnd = targetEnvBlock.end
  }

  const kvArray = findDirectJsoncPropertyBlock(raw, scopeStart, scopeEnd, 'kv_namespaces', '[')
  if (!kvArray) return { content: raw, patched: false }

  const objects = extractTopLevelObjectsInArray(raw, kvArray.start, kvArray.end)
  const bindingRe = new RegExp(`"binding"\\s*:\\s*"${escapeRegex(opts.binding)}"`)

  const targetObj = objects.find((o) => bindingRe.test(raw.slice(o.start, o.end)))
  if (!targetObj) return { content: raw, patched: false }

  const objSlice = raw.slice(targetObj.start, targetObj.end)
  let nextSlice: string
  if (/"id"\s*:\s*"[^"]*"/.test(objSlice)) {
    nextSlice = objSlice.replace(/"id"\s*:\s*"[^"]*"/, `"id": "${opts.newId}"`)
  } else {
    const indentMatch = /\n([ \t]+)"[^"]+"\s*:/.exec(objSlice)
    const indent = indentMatch?.[1] ?? '      '
    const closeIdx = objSlice.lastIndexOf('}')
    const beforeClose = objSlice.slice(0, closeIdx).replace(/\s*$/, '')
    const needsComma = !beforeClose.endsWith('{') && !beforeClose.endsWith(',')
    nextSlice = `${beforeClose}${needsComma ? ',' : ''}\n${indent}"id": "${opts.newId}"\n${indent.slice(0, Math.max(0, indent.length - 2))}}`
  }

  const nextContent = raw.slice(0, targetObj.start) + nextSlice + raw.slice(targetObj.end)
  return { content: nextContent, patched: nextContent !== raw }
}

const ENV_PROVISION_SPEC: CommandSpec = {
  id: 'env.provision',
  path: ['env', 'provision'],
  summary:
    'Ensure Cloudflare D1 databases, R2 buckets, KV namespaces, and Queues exist for sandbox/production and patch placeholder IDs in wrangler config',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target remote Cloudflare environment' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      wrangler_config_path: { type: 'string' },
      d1_to_create: { type: 'array' },
      r2_to_create: { type: 'array' },
      kv_to_create: { type: 'array' },
      kv_provisioned: { type: 'array' },
      kv_existing: { type: 'array' },
      queues_to_create: { type: 'array' },
      queues_provisioned: { type: 'array' },
      queues_existing: { type: 'array' },
      patched_config: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['env.provision'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Provisioning missing D1 databases, R2 buckets, KV namespaces, and Queues and patching wrangler.jsonc before first remote migration or deploy',
  ],
  avoidWhen: ['Local development (use local D1 via `aisaaskit db migrate --env local`)'],
  examples: [
    'aisaaskit env provision --env sandbox --dry-run --json',
    'aisaaskit env provision --project my-app --env sandbox --json',
    'aisaaskit env provision --project my-app --env production --dry-run --json',
  ],
}

export function registerEnvService(registry: CommandRegistry): void {
  registry.registerService('env', 'builtin')

  registry.register(
    ENV_LIST_SPEC,
    (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const { configPath, environments } = inspectWranglerEnvironments(dir, configOverride)
      return okResult(ENV_LIST_SPEC.id, {
        config_path: configPath,
        environments: environments.map((e) => ({
          env: e.env,
          worker_name: e.worker_name,
          d1_ids: e.d1_ids,
          r2_buckets: e.r2_buckets,
          kv_ids: e.kv_ids,
          queues: e.queues,
          queue_bindings: e.queue_bindings,
          crons: e.crons,
          vars_keys: e.vars_keys,
        })),
      })
    },
    { service: 'env', owner: 'builtin' },
  )

  registry.register(
    ENV_CHECK_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env')
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'MISSING_OR_INVALID_ENV',
          category: 'args',
          reason: 'env check requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const remoteSecrets = getBooleanFlag(ctx.flags, 'remote-secrets')
      const verifyPaddle = getBooleanFlag(ctx.flags, 'verify-paddle')
      const probeTelemetry = getBooleanFlag(ctx.flags, 'probe-telemetry')
      if (remoteSecrets && parsedEnv.data === 'local') {
        throw new CliExecutionError({
          code: 'REMOTE_NOT_SUPPORTED_FOR_LOCAL',
          category: 'args',
          reason: 'env check --remote-secrets is only supported with --env sandbox or --env production.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (probeTelemetry && parsedEnv.data === 'local') {
        throw new CliExecutionError({
          code: 'PROBE_TELEMETRY_NOT_SUPPORTED_FOR_LOCAL',
          category: 'args',
          reason: 'env check --probe-telemetry is only supported with --env sandbox or --env production.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const result =
        verifyPaddle || probeTelemetry
          ? await runEnvCheckAsync(dir, parsedEnv.data, {
              remoteSecrets,
              verifyPaddle,
              probeTelemetry,
              projectId: getStringFlag(ctx.flags, 'project') ?? ctx.project,
              siteUrl: getStringFlag(ctx.flags, 'site-url'),
              flags: ctx.flags,
              configPath: configOverride,
            })
          : runEnvCheck(dir, parsedEnv.data, { remoteSecrets, configPath: configOverride })
      if (!result.passed) {
        return gateFailedResult(
          ENV_CHECK_SPEC.id,
          result,
          `Environment isolation check failed with ${result.findings.length} finding(s).`,
          'ENV_ISOLATION_FAILED',
          'Ensure D1/R2/KV/Queue IDs are distinct across local/sandbox/production and no secrets exist in client bundles.',
        )
      }
      const notices = result.findings.map((f) => f.message)
      if (result.credentials_readiness?.paddle_key_prefix_notice) {
        notices.push(result.credentials_readiness.paddle_key_prefix_notice)
      }
      if (result.credentials_readiness?.auth_fallback_used) {
        notices.push(
          'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
        )
      }
      const inconclusive =
        result.preview_only ||
        Boolean(result.paddle_catalog_check && !result.paddle_catalog_check.checked)
      return okResult(ENV_CHECK_SPEC.id, result, {
        verdict: inconclusive ? 'inconclusive' : 'passed',
        notices,
      })
    },
    { service: 'env', owner: 'builtin' },
  )

  registry.register(
    ENV_SET_SPEC,
    async (ctx) => {
      const env = ctx.env
      if (!env) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_ENV',
          category: 'args',
          reason: 'env set requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const remote = getBooleanFlag(ctx.flags, 'remote')
      const valueStdin = getBooleanFlag(ctx.flags, 'value-stdin') || getBooleanFlag(ctx.flags, 'stdin')

      if (remote && env === 'local') {
        throw new CliExecutionError({
          code: 'REMOTE_NOT_SUPPORTED_FOR_LOCAL',
          category: 'args',
          reason: 'env set --remote is only supported with --env sandbox or --env production.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      let key = getStringFlag(ctx.flags, 'key')
      let value = getStringFlag(ctx.flags, 'value')

      if (!key && ctx.positionals[0]) {
        const eqIdx = ctx.positionals[0].indexOf('=')
        if (eqIdx > 0 && value === undefined) {
          key = ctx.positionals[0].slice(0, eqIdx)
          value = ctx.positionals[0].slice(eqIdx + 1)
        } else {
          key = ctx.positionals[0]
          if (value === undefined && ctx.positionals[1] !== undefined) {
            value = ctx.positionals[1]
          }
        }
      }

      if (!key || !SECRET_KEY_NAME_RE.test(key)) {
        throw new CliExecutionError({
          code: 'INVALID_SECRET_KEY',
          category: 'args',
          reason: `Invalid secret key "${key ?? ''}". Must match /^[A-Z][A-Z0-9_]*$/.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (valueStdin && value !== undefined) {
        throw new CliExecutionError({
          code: 'CONFLICTING_SECRET_INPUT',
          category: 'args',
          reason: 'Pass either --value or --value-stdin / --stdin, not both.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (valueStdin) {
        const rawStdin = await readSecretFromStdin()
        value = rawStdin.replace(/\r?\n$/, '')
      }

      if (value === undefined || value.length === 0) {
        throw new CliExecutionError({
          code: 'INVALID_SECRET_VALUE',
          category: 'args',
          reason: 'Secret --value (or --value-stdin / --stdin) must be a non-empty string.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (remote && /[\r\n]/.test(value)) {
        throw new CliExecutionError({
          code: 'INVALID_SECRET_VALUE',
          category: 'args',
          reason: 'Secret --value (or --value-stdin / --stdin) must be a non-empty single-line string.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const envFile = resolve(dir, `.env.${env}`)

      const resolvedRemoteTarget =
        env !== 'local'
          ? resolveWranglerEnvArgs(dir, env, {
              strictMissingEnv: remote && !ctx.dryRun,
              configPath: configOverride,
            })
          : null

      const cloudflarePlan =
        env !== 'local' && resolvedRemoteTarget
          ? {
              worker_name: resolvedRemoteTarget.workerName,
              command: ['wrangler', 'secret', 'put', key, ...resolvedRemoteTarget.envArgs],
            }
          : null

      if (remote && env !== 'local') {
        if (ctx.dryRun) {
          return okResult(
            ENV_SET_SPEC.id,
            {
              env,
              key,
              masked: '***',
              value_masked: '***REDACTED***',
              value_length: value.length,
              dry_run: true,
              updated: false,
              remote: true,
              remote_pushed: false,
              auth_fallback_used: false,
              cloudflare_plan: cloudflarePlan,
            },
            { verdict: 'passed' },
          )
        }

        if (env === 'production' && !ctx.yes) {
          throw new CliExecutionError({
            code: 'CONFIRMATION_REQUIRED',
            category: 'authorization',
            reason:
              'Pushing a remote Cloudflare Worker secret to production requires explicit --yes confirmation.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            hint: 'Pass --dry-run to preview or --yes to confirm pushing the secret to production.',
          })
        }

        assertWranglerInstalled(dir)
        const envArgs = resolvedRemoteTarget?.envArgs ?? ['--env', env]
        const putRes = runWranglerWithAuthFallback(['secret', 'put', key, ...envArgs], {
          cwd: dir,
          input: `${value}\n`,
        })

        if ((putRes.error || putRes.status !== 0) && isWranglerMissingResult(putRes)) {
          const safeDetail = redactSecretFromText(
            putRes.error?.message ?? formatWranglerErrorTail(putRes.stdout, putRes.stderr),
            value,
          )
          throw createWranglerNotInstalledError(dir, safeDetail)
        }

        if (putRes.error || putRes.status !== 0) {
          const safeTail = redactSecretFromText(
            putRes.error?.message ?? formatWranglerErrorTail(putRes.stdout, putRes.stderr),
            value,
          )
          throw new CliExecutionError({
            code: 'WRANGLER_SECRET_PUT_FAILED',
            category: 'remote',
            reason: `Failed to push Cloudflare Worker secret "${key}" to "${env}" (exit ${putRes.status ?? 'error'}): ${safeTail}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
          })
        }

        const notices: string[] = []
        if (putRes.retriedWithoutApiToken) {
          notices.push(
            'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
          )
        }

        return okResult(
          ENV_SET_SPEC.id,
          {
            env,
            key,
            masked: '***',
            value_masked: '***REDACTED***',
            value_length: value.length,
            dry_run: false,
            updated: true,
            remote: true,
            remote_pushed: true,
            auth_fallback_used: putRes.retriedWithoutApiToken,
            cloudflare_plan: cloudflarePlan,
          },
          { verdict: 'passed', notices },
        )
      }

      const formattedValue = formatEnvValue(key, value)
      const formattedLine = `${key}=${formattedValue}`

      if (!ctx.dryRun) {
        upsertEnvFileKey(envFile, key, formattedLine)
      }

      return okResult(
        ENV_SET_SPEC.id,
        {
          env,
          key,
          masked: '***',
          value_masked: '***REDACTED***',
          value_length: value.length,
          env_file: envFile,
          file_mode: '0600',
          dry_run: ctx.dryRun,
          updated: !ctx.dryRun,
          remote: false,
          remote_pushed: false,
          auth_fallback_used: false,
          cloudflare_plan: cloudflarePlan,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'env', owner: 'builtin' },
  )

  registry.register(
    ENV_SECRETS_SPEC,
    (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env')
      let envFilter: TargetEnv | undefined
      if (envRaw !== undefined) {
        const parsed = TargetEnvSchema.safeParse(envRaw)
        if (!parsed.success) {
          throw new CliExecutionError({
            code: 'INVALID_ENV',
            category: 'args',
            reason: `Invalid --env "${envRaw}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        envFilter = parsed.data
      }

      const remote = getBooleanFlag(ctx.flags, 'remote')
      if (remote && (!envFilter || envFilter === 'local')) {
        throw new CliExecutionError({
          code: 'REMOTE_REQUIRES_TARGET_ENV',
          category: 'args',
          reason: 'env secrets --remote requires explicit --env sandbox or --env production.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit env secrets --env sandbox --remote --json',
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const envFileCandidates: Array<{ file: string; env: string }> = [
        { file: '.env', env: 'local' },
        { file: '.env.local', env: 'local' },
        { file: '.env.dev', env: 'local' },
        { file: '.env.sandbox', env: 'sandbox' },
        { file: '.env.production', env: 'production' },
      ]

      const sources: Array<{ source: string; env: string; keys: string[] }> = []
      const allKeys = new Set<string>()

      for (const candidate of envFileCandidates) {
        if (envFilter && candidate.env !== envFilter) continue
        const fullPath = resolve(dir, candidate.file)
        if (!existsSync(fullPath)) continue
        const keys = parseEnvFileKeys(fullPath)
        sources.push({ source: candidate.file, env: candidate.env, keys })
        for (const k of keys) allKeys.add(k)
      }

      const { configPath, environments } = inspectWranglerEnvironments(dir, configOverride)
      if (configPath) {
        for (const envSummary of environments) {
          if (envFilter && envSummary.env !== envFilter) continue
          const secretLikeKeys = envSummary.vars_keys.filter((k) => SECRET_CLASSIFY_RE.test(k))
          if (secretLikeKeys.length > 0) {
            sources.push({
              source: `${relative(dir, configPath)}#env.${envSummary.env}`,
              env: envSummary.env,
              keys: secretLikeKeys,
            })
            for (const k of secretLikeKeys) allKeys.add(k)
          }
        }
      }

      const notices: string[] = []
      let remoteSecretNames: string[] | undefined
      let remoteSecretsChecked = false
      let authFallbackUsed = false

      if (remote && (envFilter === 'sandbox' || envFilter === 'production')) {
        const remoteRes = fetchRemoteWorkerSecretNames(dir, envFilter, configOverride)
        remoteSecretNames = remoteRes.names
        remoteSecretsChecked = true
        authFallbackUsed = remoteRes.authFallbackUsed
        sources.push({
          source: `cloudflare:worker:${envFilter}:secrets`,
          env: envFilter,
          keys: remoteSecretNames,
        })
        for (const k of remoteSecretNames) allKeys.add(k)
        if (authFallbackUsed) {
          notices.push(
            'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
          )
        }
      } else if (!remote && (envFilter === 'sandbox' || envFilter === 'production')) {
        notices.push(
          `Remote Cloudflare Worker secrets were not queried for env "${envFilter}"; pass --remote to list remote secret key names.`,
        )
      }

      const sortedKeys = Array.from(allKeys).sort()
      return okResult(
        ENV_SECRETS_SPEC.id,
        {
          dir,
          env: envFilter ?? 'all',
          values_masked: true,
          count: sortedKeys.length,
          keys: sortedKeys,
          sources,
          remote_secrets_checked: remoteSecretsChecked,
          ...(remoteSecretNames !== undefined ? { remote_secret_names: remoteSecretNames } : {}),
          ...(remoteSecretsChecked ? { auth_fallback_used: authFallbackUsed } : {}),
        },
        { notices },
      )
    },
    { service: 'env', owner: 'builtin' },
  )

  registry.register(
    ENV_DIFF_SPEC,
    (ctx) => {
      const fromRaw = getStringFlag(ctx.flags, 'from')
      const toRaw = getStringFlag(ctx.flags, 'to')
      const envRaw = getStringFlag(ctx.flags, 'env') ?? toRaw ?? 'local'
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      let fromEnv: TargetEnv | undefined
      let toEnv: TargetEnv | undefined
      if (fromRaw !== undefined || toRaw !== undefined) {
        const parsedFrom = TargetEnvSchema.safeParse(fromRaw ?? 'local')
        const parsedTo = TargetEnvSchema.safeParse(toRaw ?? parsedEnv.data)
        if (!parsedFrom.success) {
          throw new CliExecutionError({
            code: 'INVALID_ENV',
            category: 'args',
            reason: `Invalid --from "${fromRaw}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        if (!parsedTo.success) {
          throw new CliExecutionError({
            code: 'INVALID_ENV',
            category: 'args',
            reason: `Invalid --to "${toRaw}".`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        fromEnv = parsedFrom.data
        toEnv = parsedTo.data
      }
      const env = parsedEnv.data
      const remoteSecrets = getBooleanFlag(ctx.flags, 'remote-secrets')
      if (remoteSecrets && env === 'local') {
        throw new CliExecutionError({
          code: 'REMOTE_NOT_SUPPORTED_FOR_LOCAL',
          category: 'args',
          reason: 'env diff --remote-secrets is only supported with --env sandbox or --env production.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const explicitExample = getStringFlag(ctx.flags, 'example')
      let examplePath: string
      let hasExampleFile: boolean
      if (explicitExample !== undefined) {
        examplePath = resolve(dir, explicitExample)
        hasExampleFile = existsSync(examplePath)
      } else {
        const dotEnvExample = resolve(dir, '.env.example')
        const devVarsExample = resolve(dir, '.dev.vars.example')
        if (existsSync(dotEnvExample)) {
          examplePath = dotEnvExample
          hasExampleFile = true
        } else if (existsSync(devVarsExample)) {
          examplePath = devVarsExample
          hasExampleFile = true
        } else {
          examplePath = dotEnvExample
          hasExampleFile = false
        }
      }

      const requiredSet = new Set<string>()
      for (const k of parseEnvFileKeys(examplePath)) requiredSet.add(k)
      for (const k of extractRequiredEnvKeysFromConfig(dir)) requiredSet.add(k)

      const targetEnvFile = resolve(dir, `.env.${env}`)
      const configuredSet = new Set<string>()
      for (const k of parseEnvFileKeys(targetEnvFile)) configuredSet.add(k)
      if (env === 'local') {
        for (const k of parseEnvFileKeys(resolve(dir, '.env'))) configuredSet.add(k)
        for (const k of parseEnvFileKeys(resolve(dir, '.dev.vars'))) configuredSet.add(k)
      }

      const { configPath, environments } = inspectWranglerEnvironments(dir, configOverride)
      const wranglerEnv = environments.find((e) => e.env === env)
      const wranglerVarKeys = wranglerEnv ? [...wranglerEnv.vars_keys] : []
      if (wranglerEnv) {
        for (const k of wranglerEnv.vars_keys) configuredSet.add(k)
      }

      let remoteSecretsChecked = false
      let remoteSecretNames: string[] | undefined
      let authFallbackUsed = false
      const notices: string[] = []

      if (remoteSecrets && (env === 'sandbox' || env === 'production')) {
        const remoteRes = fetchRemoteWorkerSecretNames(dir, env, configOverride)
        remoteSecretsChecked = true
        remoteSecretNames = remoteRes.names
        authFallbackUsed = remoteRes.authFallbackUsed
        for (const k of remoteRes.names) configuredSet.add(k)
        if (authFallbackUsed) {
          notices.push(
            'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
          )
        }
      }

      const parsedWrangler = configPath ? loadWranglerConfig(configPath) : null
      const envCfgByName: Record<TargetEnv, WranglerBindingConfig | undefined> = {
        local: parsedWrangler ? (parsedWrangler.env?.local ?? parsedWrangler) : undefined,
        sandbox: parsedWrangler?.env?.sandbox,
        production: parsedWrangler?.env?.production,
      }
      const varSets: Record<TargetEnv, Set<string>> = {
        local: new Set(Object.keys(envCfgByName.local?.vars ?? {})),
        sandbox: new Set(Object.keys(envCfgByName.sandbox?.vars ?? {})),
        production: new Set(Object.keys(envCfgByName.production?.vars ?? {})),
      }
      const presentEnvNames = (['local', 'sandbox', 'production'] as const).filter(
        (name) => envCfgByName[name] !== undefined,
      )
      const allVarKeys = Array.from(
        new Set([...varSets.local, ...varSets.sandbox, ...varSets.production]),
      ).sort()
      const sharedVarKeys =
        presentEnvNames.length > 0
          ? Array.from(varSets[presentEnvNames[0]!])
              .filter((k) => presentEnvNames.every((name) => varSets[name].has(k)))
              .sort()
          : []
      const missingByEnv: Record<TargetEnv, string[]> = {
        local: envCfgByName.local ? allVarKeys.filter((k) => !varSets.local.has(k)) : [],
        sandbox: envCfgByName.sandbox ? allVarKeys.filter((k) => !varSets.sandbox.has(k)) : [],
        production: envCfgByName.production
          ? allVarKeys.filter((k) => !varSets.production.has(k))
          : [],
      }
      const partialVarKeys: Record<string, TargetEnv[]> = {}
      if (presentEnvNames.length > 1) {
        for (const k of allVarKeys) {
          const envsWithKey = presentEnvNames.filter((name) => varSets[name].has(k))
          if (envsWithKey.length > 0 && envsWithKey.length < presentEnvNames.length) {
            partialVarKeys[k] = envsWithKey
          }
        }
      }
      const environmentsDiff = {
        only_in_local: Array.from(varSets.local)
          .filter((k) => !varSets.sandbox.has(k) && !varSets.production.has(k))
          .sort(),
        only_in_sandbox: Array.from(varSets.sandbox)
          .filter((k) => !varSets.local.has(k) && !varSets.production.has(k))
          .sort(),
        only_in_production: Array.from(varSets.production)
          .filter((k) => !varSets.local.has(k) && !varSets.sandbox.has(k))
          .sort(),
        shared_var_keys: sharedVarKeys,
        missing_by_env: missingByEnv,
        partial_var_keys: partialVarKeys,
        d1_bindings_by_env: {
          local: (envCfgByName.local?.d1_databases ?? []).map((d) => ({
            binding: d.binding,
            database_name: d.database_name ?? null,
            database_id: d.database_id ?? null,
          })),
          sandbox: (envCfgByName.sandbox?.d1_databases ?? []).map((d) => ({
            binding: d.binding,
            database_name: d.database_name ?? null,
            database_id: d.database_id ?? null,
          })),
          production: (envCfgByName.production?.d1_databases ?? []).map((d) => ({
            binding: d.binding,
            database_name: d.database_name ?? null,
            database_id: d.database_id ?? null,
          })),
        },
        r2_bindings_by_env: {
          local: (envCfgByName.local?.r2_buckets ?? []).map((r) => ({
            binding: r.binding,
            bucket_name: r.bucket_name ?? null,
          })),
          sandbox: (envCfgByName.sandbox?.r2_buckets ?? []).map((r) => ({
            binding: r.binding,
            bucket_name: r.bucket_name ?? null,
          })),
          production: (envCfgByName.production?.r2_buckets ?? []).map((r) => ({
            binding: r.binding,
            bucket_name: r.bucket_name ?? null,
          })),
        },
      }

      const declaredPrimaryPriceKeys = PRIMARY_PADDLE_PRICE_ALIAS_GROUP.filter((k) =>
        requiredSet.has(k),
      )
      const configuredPrimaryPriceKeys = PRIMARY_PADDLE_PRICE_ALIAS_GROUP.filter((k) =>
        configuredSet.has(k),
      )
      const hasPrimaryPriceGroup = declaredPrimaryPriceKeys.length > 0
      const hasPrimaryPriceConfigured = configuredPrimaryPriceKeys.length > 0

      // Secondary plan price IDs (lifetime, credit packs, one-off) are optional whenever primary billing price keys
      // are declared or configured; optional agent service keys (MCP_SERVER_URL, SANDBOX_URL, SANDBOX_API_KEY,
      // AI_MODEL, CF_AI_GATEWAY_ACCOUNT_ID, CF_AI_GATEWAY_ID) are always optional and never fail in_sync.
      const treatSecondaryAsOptional = hasPrimaryPriceGroup || hasPrimaryPriceConfigured
      const optionalKeyCandidates = new Set<string>()
      for (const k of requiredSet) {
        if (OPTIONAL_AGENT_ENV_KEYS.has(k)) {
          optionalKeyCandidates.add(k)
        } else if (treatSecondaryAsOptional && SECONDARY_PADDLE_PRICE_KEY_RE.test(k)) {
          optionalKeyCandidates.add(k)
        }
      }
      const optionalKeys = Array.from(optionalKeyCandidates).sort()
      const optionalKeySet = new Set(optionalKeys)
      const optionalMissingKeys = optionalKeys.filter((k) => !configuredSet.has(k))

      const requiredAny: Array<{
        keys: string[]
        declared_keys: string[]
        satisfied: boolean
        satisfied_by: string[]
      }> = hasPrimaryPriceGroup
        ? [
            {
              keys: [...PRIMARY_PADDLE_PRICE_ALIAS_GROUP],
              declared_keys: [...declaredPrimaryPriceKeys],
              satisfied: hasPrimaryPriceConfigured,
              satisfied_by: [...configuredPrimaryPriceKeys],
            },
          ]
        : []

      const primaryAliasSet = new Set<string>(PRIMARY_PADDLE_PRICE_ALIAS_GROUP)
      const strictNonAliasRequired = Array.from(requiredSet).filter(
        (k) => !optionalKeySet.has(k) && !(hasPrimaryPriceGroup && primaryAliasSet.has(k)),
      )
      const effectivePrimaryRequired = hasPrimaryPriceGroup
        ? hasPrimaryPriceConfigured
          ? [...configuredPrimaryPriceKeys]
          : [...declaredPrimaryPriceKeys]
        : []

      const requiredKeys = Array.from(
        new Set([...strictNonAliasRequired, ...effectivePrimaryRequired]),
      ).sort()
      const configuredKeys = Array.from(configuredSet).sort()
      const presentKeys = Array.from(
        new Set([
          ...requiredKeys.filter((k) => configuredSet.has(k)),
          ...optionalKeys.filter((k) => configuredSet.has(k)),
        ]),
      ).sort()
      const missingKeys = requiredKeys.filter((k) => !configuredSet.has(k))
      const recognizedDeclaredSet = new Set<string>([
        ...requiredSet,
        ...(hasPrimaryPriceGroup ? PRIMARY_PADDLE_PRICE_ALIAS_GROUP : []),
      ])
      const extraKeys = hasExampleFile
        ? configuredKeys.filter(
            (k) =>
              !recognizedDeclaredSet.has(k) &&
              !OPTIONAL_AGENT_ENV_KEYS.has(k) &&
              !(treatSecondaryAsOptional && SECONDARY_PADDLE_PRICE_KEY_RE.test(k)),
          )
        : []
      const inSync = missingKeys.length === 0

      if (!remoteSecretsChecked && (env === 'sandbox' || env === 'production')) {
        const missingSecretKeys = missingKeys.filter(
          (k) => SECRET_CLASSIFY_RE.test(k) || isTrackedPaddleKey(k) || GOOGLE_OAUTH_KEY_RE.test(k),
        )
        if (missingSecretKeys.length > 0) {
          notices.push(
            `Remote Cloudflare Worker secrets were not queried for env "${env}"; ${missingSecretKeys.length} missing secret key(s) (${missingSecretKeys.join(', ')}) may already be configured remotely. Re-run with --remote-secrets to include remote Worker secrets.`,
          )
        }
      }

      const pairDiff =
        fromEnv && toEnv
          ? (() => {
              const collectEnvKeys = (target: TargetEnv): Set<string> => {
                const s = new Set<string>(varSets[target])
                for (const k of parseEnvFileKeys(resolve(dir, `.env.${target}`))) s.add(k)
                if (target === 'local') {
                  for (const k of parseEnvFileKeys(resolve(dir, '.env'))) s.add(k)
                  for (const k of parseEnvFileKeys(resolve(dir, '.dev.vars'))) s.add(k)
                }
                return s
              }
              const fromKeys = collectEnvKeys(fromEnv)
              const toKeys = collectEnvKeys(toEnv)
              const onlyInFrom = Array.from(fromKeys).filter((k) => !toKeys.has(k)).sort()
              const onlyInTo = Array.from(toKeys).filter((k) => !fromKeys.has(k)).sort()
              const shared = Array.from(fromKeys).filter((k) => toKeys.has(k)).sort()
              return {
                from: fromEnv,
                to: toEnv,
                only_in_from: onlyInFrom,
                only_in_to: onlyInTo,
                shared_keys: shared,
                in_sync: onlyInFrom.length === 0 && onlyInTo.length === 0,
              }
            })()
          : undefined

      return okResult(
        ENV_DIFF_SPEC.id,
        {
          dir,
          env,
          ...(pairDiff ? { pair_diff: pairDiff } : {}),
          in_sync: inSync,
          values_masked: true,
          required_count: requiredKeys.length,
          configured_count: configuredKeys.length,
          missing_count: missingKeys.length,
          extra_count: extraKeys.length,
          required_keys: requiredKeys,
          configured_keys: configuredKeys,
          wrangler_var_keys: wranglerVarKeys,
          present_keys: presentKeys,
          missing_keys: missingKeys,
          optional_keys: optionalKeys,
          optional_missing_keys: optionalMissingKeys,
          required_any: requiredAny,
          extra_keys: extraKeys,
          remote_secrets_checked: remoteSecretsChecked,
          ...(remoteSecretNames !== undefined ? { remote_secret_names: remoteSecretNames } : {}),
          ...(remoteSecretsChecked ? { auth_fallback_used: authFallbackUsed } : {}),
          environments_diff: environmentsDiff,
          sources: {
            example_file: hasExampleFile ? relative(dir, examplePath) : null,
            target_env_file: existsSync(targetEnvFile) ? relative(dir, targetEnvFile) : null,
            wrangler_config: configPath ? relative(dir, configPath) : null,
            ...(remoteSecretsChecked ? { remote_secrets: `cloudflare:worker:${env}:secrets` } : {}),
          },
        },
        { verdict: inSync ? 'passed' : 'failed', notices },
      )
    },
    { service: 'env', owner: 'builtin' },
  )

  registry.register(
    ENV_PROVISION_SPEC,
    (ctx) => {
      const envRaw = ctx.env ?? getStringFlag(ctx.flags, 'env')
      if (envRaw !== 'sandbox' && envRaw !== 'production') {
        throw new CliExecutionError({
          code: 'MISSING_OR_INVALID_ENV',
          category: 'args',
          reason: 'env provision requires explicit --env <sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit env provision --env sandbox --dry-run --json',
        })
      }
      const env: 'sandbox' | 'production' = envRaw
      if (env === 'production' && !ctx.yes && !ctx.dryRun) {
        throw new CliExecutionError({
          code: 'CONFIRMATION_REQUIRED',
          category: 'authorization',
          reason: 'Provisioning production Cloudflare resources requires explicit --yes confirmation.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          hint: 'Preview changes first with `aisaaskit env provision --env production --dry-run --json`, or re-run with `--yes` to apply.',
        })
      }
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const resolvedConfig = resolveExplicitOrDefaultWranglerConfig(dir, configOverride)
      if (!resolvedConfig) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_MISSING',
          category: 'args',
          reason: 'Wrangler config (wrangler.jsonc / wrangler.json / wrangler.toml) not found.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const configPath = resolvedConfig.absolute
      const relConfigPath = relative(dir, configPath)
      const parsedConfig = loadWranglerConfig(configPath)
      const hasExplicitMultiEnv = Boolean(parsedConfig.env?.sandbox || parsedConfig.env?.production)
      const hasExplicitEnvBlock = Boolean(parsedConfig.env?.[env])
      const targetCfg = parsedConfig.env?.[env] ?? (!hasExplicitMultiEnv ? parsedConfig : undefined)

      if (!targetCfg) {
        throw new CliExecutionError({
          code: 'TARGET_ENV_NOT_CONFIGURED',
          category: 'args',
          reason: `Environment "${env}" is not defined in ${relConfigPath}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const baseAppName = (parsedConfig.name ?? 'aisaas-app').trim() || 'aisaas-app'
      const workerName = targetCfg.name ?? `${baseAppName}-${env}`
      const kvTitlePrefix = baseAppName.endsWith(`-${env}`) ? baseAppName : `${baseAppName}-${env}`
      const resolvedEnvTarget = resolveWranglerEnvArgs(dir, env, { configPath: configOverride })

      const d1Entries = (targetCfg.d1_databases ?? []).map((entry) => {
        const binding = entry.binding?.trim() || 'DB'
        const databaseName = entry.database_name?.trim() || `${workerName}-${binding.toLowerCase()}`
        const databaseId = entry.database_id?.trim() || ''
        return {
          binding,
          database_name: databaseName,
          database_id: databaseId,
          needs_provision: isPlaceholderD1Id(databaseId),
        }
      })

      const d1ToCreate = d1Entries
        .filter((d) => d.needs_provision)
        .map((d) => ({
          binding: d.binding,
          database_name: d.database_name,
          current_database_id: d.database_id || null,
        }))
      const d1AlreadyConfigured = d1Entries
        .filter((d) => !d.needs_provision)
        .map((d) => ({
          binding: d.binding,
          database_name: d.database_name,
          database_id: d.database_id,
        }))

      const r2ToCreate = (targetCfg.r2_buckets ?? [])
        .map((r) => ({
          binding: r.binding?.trim() || 'STORAGE',
          bucket_name: r.bucket_name?.trim() || '',
        }))
        .filter((r) => r.bucket_name.length > 0)

      const kvEntries = (targetCfg.kv_namespaces ?? []).map((entry) => {
        const binding = entry.binding?.trim() || 'KV'
        const id = entry.id?.trim() || ''
        const title = `${kvTitlePrefix}-${binding.toLowerCase()}`
        return {
          binding,
          title,
          id,
          needs_provision: isPlaceholderKvId(id),
        }
      })

      const kvToCreate = kvEntries
        .filter((k) => k.needs_provision)
        .map((k) => ({
          binding: k.binding,
          title: k.title,
          current_id: k.id || null,
        }))

      const kvAlreadyConfigured = kvEntries
        .filter((k) => !k.needs_provision)
        .map((k) => ({
          binding: k.binding,
          title: k.title,
          id: k.id,
        }))

      const queueMap = new Map<
        string,
        { queue: string; bindings: Set<string>; roles: Set<'producer' | 'consumer'> }
      >()
      for (const producer of targetCfg.queues?.producers ?? []) {
        const queue = producer.queue?.trim() || ''
        if (!queue) continue
        const entry = queueMap.get(queue) ?? {
          queue,
          bindings: new Set<string>(),
          roles: new Set<'producer' | 'consumer'>(),
        }
        if (producer.binding?.trim()) entry.bindings.add(producer.binding.trim())
        entry.roles.add('producer')
        queueMap.set(queue, entry)
      }
      for (const consumer of targetCfg.queues?.consumers ?? []) {
        const queue = consumer.queue?.trim() || ''
        if (!queue) continue
        const entry = queueMap.get(queue) ?? {
          queue,
          bindings: new Set<string>(),
          roles: new Set<'producer' | 'consumer'>(),
        }
        entry.roles.add('consumer')
        queueMap.set(queue, entry)
      }

      const queuesToCreate = Array.from(queueMap.values()).map((q) => {
        const bindings = Array.from(q.bindings)
        return {
          queue: q.queue,
          binding: bindings[0] ?? null,
          bindings,
          roles: Array.from(q.roles),
        }
      })

      if (ctx.dryRun) {
        const plannedActions = [
          ...d1ToCreate.map(
            (d) =>
              `Ensure/create D1 database "${d.database_name}" (binding ${d.binding}) and patch database_id in ${relConfigPath}`,
          ),
          ...r2ToCreate.map((r) => `Ensure/create R2 bucket "${r.bucket_name}" (binding ${r.binding})`),
          ...kvToCreate.map(
            (k) =>
              `Ensure/create KV namespace "${k.title}" (binding ${k.binding}) and patch id in ${relConfigPath}`,
          ),
          ...queuesToCreate.map(
            (q) =>
              `Ensure/create Cloudflare Queue "${q.queue}"${q.bindings.length > 0 ? ` (bindings: ${q.bindings.join(', ')})` : ` (${q.roles.join('/')})`}`,
          ),
        ]
        return okResult(
          ENV_PROVISION_SPEC.id,
          {
            env,
            dry_run: true,
            wrangler_config_path: configPath,
            relative_config_path: relConfigPath,
            d1_to_create: d1ToCreate,
            d1_already_configured: d1AlreadyConfigured,
            r2_to_create: r2ToCreate,
            kv_to_create: kvToCreate,
            kv_already_configured: kvAlreadyConfigured,
            queues_to_create: queuesToCreate,
            patched_config: false,
            planned_actions: plannedActions,
          },
          { verdict: 'passed' },
        )
      }

      const notices: string[] = []
      let retriedAuth = false
      const runWrangler = (args: string[]) => {
        assertWranglerInstalled(dir)
        const res = runWranglerWithAuthFallback(args, { cwd: dir })
        if (res.retriedWithoutApiToken) retriedAuth = true
        if ((res.error || res.status !== 0) && isWranglerMissingResult(res)) {
          const tail = formatWranglerErrorTail(res.stdout, res.stderr)
          throw createWranglerNotInstalledError(dir, res.error?.message ?? tail)
        }
        return res
      }

      const d1Created: Array<{ binding: string; database_name: string; database_id: string }> = []
      const d1Reused: Array<{ binding: string; database_name: string; database_id: string }> = []
      const r2Created: Array<{ binding: string; bucket_name: string }> = []
      const r2Reused: Array<{ binding: string; bucket_name: string }> = []
      const kvProvisioned: Array<{ binding: string; title: string; id: string }> = []
      const kvExisting: Array<{ binding: string; title: string; id: string }> = [
        ...kvAlreadyConfigured,
      ]
      const queuesProvisioned: Array<{
        queue: string
        binding: string | null
        bindings: string[]
        roles: Array<'producer' | 'consumer'>
      }> = []
      const queuesExisting: Array<{
        queue: string
        binding: string | null
        bindings: string[]
        roles: Array<'producer' | 'consumer'>
      }> = []

      let rawConfig = readFileSync(configPath, 'utf8')
      let patchedAny = false

      if (d1ToCreate.length > 0) {
        const listRes = runWrangler(['d1', 'list', '--json'])
        if (listRes.error || listRes.status !== 0) {
          const tail = formatWranglerErrorTail(listRes.stdout, listRes.stderr)
          throw new CliExecutionError({
            code: 'WRANGLER_D1_LIST_FAILED',
            category: 'remote',
            reason: `Failed to list Cloudflare D1 databases (exit ${listRes.status ?? 'error'}): ${listRes.error?.message ?? tail}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
          })
        }
        const existingD1 = parseWranglerD1ListOutput(listRes.stdout)
        let patchedD1 = false

        for (const item of d1ToCreate) {
          let resolvedUuid = existingD1.get(item.database_name) ?? null
          if (resolvedUuid) {
            d1Reused.push({
              binding: item.binding,
              database_name: item.database_name,
              database_id: resolvedUuid,
            })
          } else {
            const createRes = runWrangler(['d1', 'create', item.database_name])
            const combined = `${createRes.stdout}\n${createRes.stderr}`
            if (createRes.error || createRes.status !== 0) {
              throw new CliExecutionError({
                code: 'WRANGLER_D1_CREATE_FAILED',
                category: 'remote',
                reason: `Failed to create D1 database "${item.database_name}" (exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
                retryable: true,
              })
            }
            resolvedUuid = parseWranglerD1CreateId(combined)
            if (!resolvedUuid) {
              const refreshRes = runWrangler(['d1', 'list', '--json'])
              if (refreshRes.status === 0) {
                resolvedUuid = parseWranglerD1ListOutput(refreshRes.stdout).get(item.database_name) ?? null
              }
            }
            if (!resolvedUuid) {
              throw new CliExecutionError({
                code: 'WRANGLER_D1_ID_PARSE_FAILED',
                category: 'remote',
                reason: `Created D1 database "${item.database_name}" but could not parse its UUID from Wrangler output.`,
                exitCode: EXIT_CODES.EXECUTION_FAILED,
              })
            }
            d1Created.push({
              binding: item.binding,
              database_name: item.database_name,
              database_id: resolvedUuid,
            })
          }

          const patch = patchWranglerD1DatabaseId(rawConfig, configPath, {
            env,
            binding: item.binding,
            databaseName: item.database_name,
            hasExplicitEnvBlock,
            newId: resolvedUuid,
          })
          if (patch.patched) {
            rawConfig = patch.content
            patchedD1 = true
            patchedAny = true
          }
        }

        if (patchedD1) {
          writeFileSync(configPath, rawConfig, 'utf8')
        }
      }

      if (r2ToCreate.length > 0) {
        const r2ListRes = runWrangler(['r2', 'bucket', 'list'])
        if (r2ListRes.error || r2ListRes.status !== 0) {
          const tail = formatWranglerErrorTail(r2ListRes.stdout, r2ListRes.stderr)
          throw new CliExecutionError({
            code: 'WRANGLER_R2_LIST_FAILED',
            category: 'remote',
            reason: `Failed to list Cloudflare R2 buckets (exit ${r2ListRes.status ?? 'error'}): ${r2ListRes.error?.message ?? tail}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
          })
        }
        const existingR2 = parseWranglerR2ListOutput(`${r2ListRes.stdout}\n${r2ListRes.stderr}`)

        for (const item of r2ToCreate) {
          if (existingR2.has(item.bucket_name)) {
            r2Reused.push(item)
            continue
          }
          const createRes = runWrangler(['r2', 'bucket', 'create', item.bucket_name])
          const combined = `${createRes.stdout}\n${createRes.stderr}`
          if (createRes.status === 0) {
            r2Created.push(item)
          } else if (/already\s+exists/i.test(combined)) {
            r2Reused.push(item)
          } else {
            throw new CliExecutionError({
              code: 'WRANGLER_R2_CREATE_FAILED',
              category: 'remote',
              reason: `Failed to create R2 bucket "${item.bucket_name}" (exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
              retryable: true,
            })
          }
        }
      }

      if (kvToCreate.length > 0) {
        const kvListRes = runWrangler(['kv', 'namespace', 'list'])
        if (kvListRes.error || kvListRes.status !== 0) {
          const tail = formatWranglerErrorTail(kvListRes.stdout, kvListRes.stderr)
          throw new CliExecutionError({
            code: 'WRANGLER_KV_LIST_FAILED',
            category: 'remote',
            reason: `Failed to list Cloudflare KV namespaces (exit ${kvListRes.status ?? 'error'}): ${kvListRes.error?.message ?? tail}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
          })
        }
        const existingKv = parseWranglerKvListOutput(kvListRes.stdout)
        const findExistingKvId = (
          kvMap: Map<string, string>,
          item: { binding: string; title: string },
        ): string | null => {
          const candidates = [
            item.title,
            `${workerName}-${item.binding}`,
            `${workerName}-${item.binding.toLowerCase()}`,
            `${baseAppName}_${env}-${item.binding}`,
          ]
          for (const candidate of candidates) {
            const exact = kvMap.get(candidate)
            if (exact) return exact
          }
          const lowerCandidates = new Set(candidates.map((c) => c.toLowerCase()))
          for (const [title, id] of kvMap.entries()) {
            if (lowerCandidates.has(title.toLowerCase())) {
              return id
            }
          }
          return null
        }

        let patchedKv = false
        for (const item of kvToCreate) {
          let resolvedId = findExistingKvId(existingKv, item)
          if (resolvedId) {
            kvExisting.push({
              binding: item.binding,
              title: item.title,
              id: resolvedId,
            })
          } else {
            const createRes = runWrangler([
              'kv',
              'namespace',
              'create',
              item.binding,
              ...resolvedEnvTarget.envArgs,
            ])
            const combined = `${createRes.stdout}\n${createRes.stderr}`
            if (createRes.error || createRes.status !== 0) {
              if (/already\s+exists/i.test(combined)) {
                const refreshRes = runWrangler(['kv', 'namespace', 'list'])
                if (refreshRes.status === 0) {
                  resolvedId = findExistingKvId(parseWranglerKvListOutput(refreshRes.stdout), item)
                }
              }
              if (resolvedId) {
                kvExisting.push({
                  binding: item.binding,
                  title: item.title,
                  id: resolvedId,
                })
              } else {
                throw new CliExecutionError({
                  code: 'WRANGLER_KV_CREATE_FAILED',
                  category: 'remote',
                  reason: `Failed to create KV namespace "${item.title}" (binding ${item.binding}, exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
                  exitCode: EXIT_CODES.EXECUTION_FAILED,
                  retryable: true,
                })
              }
            } else {
              resolvedId = parseWranglerKvCreateId(combined)
              if (!resolvedId) {
                const refreshRes = runWrangler(['kv', 'namespace', 'list'])
                if (refreshRes.status === 0) {
                  resolvedId = findExistingKvId(parseWranglerKvListOutput(refreshRes.stdout), item)
                }
              }
              if (!resolvedId) {
                throw new CliExecutionError({
                  code: 'WRANGLER_KV_ID_PARSE_FAILED',
                  category: 'remote',
                  reason: `Created KV namespace "${item.title}" (binding ${item.binding}) but could not parse its 32-hex ID from Wrangler output.`,
                  exitCode: EXIT_CODES.EXECUTION_FAILED,
                })
              }
              kvProvisioned.push({
                binding: item.binding,
                title: item.title,
                id: resolvedId,
              })
            }
          }

          const patch = patchWranglerKvNamespaceId(rawConfig, configPath, {
            env,
            binding: item.binding,
            hasExplicitEnvBlock,
            newId: resolvedId,
          })
          if (patch.patched) {
            rawConfig = patch.content
            patchedKv = true
            patchedAny = true
          }
        }

        if (patchedKv) {
          writeFileSync(configPath, rawConfig, 'utf8')
        }
      }

      if (queuesToCreate.length > 0) {
        const queuesListRes = runWrangler(['queues', 'list'])
        if (queuesListRes.error || queuesListRes.status !== 0) {
          const tail = formatWranglerErrorTail(queuesListRes.stdout, queuesListRes.stderr)
          throw new CliExecutionError({
            code: 'WRANGLER_QUEUES_LIST_FAILED',
            category: 'remote',
            reason: `Failed to list Cloudflare Queues (exit ${queuesListRes.status ?? 'error'}): ${queuesListRes.error?.message ?? tail}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
          })
        }
        const existingQueues = parseWranglerQueuesListOutput(
          `${queuesListRes.stdout}\n${queuesListRes.stderr}`,
        )

        for (const item of queuesToCreate) {
          if (existingQueues.has(item.queue)) {
            queuesExisting.push(item)
            continue
          }
          const createRes = runWrangler(['queues', 'create', item.queue])
          const combined = `${createRes.stdout}\n${createRes.stderr}`
          if (createRes.status === 0) {
            queuesProvisioned.push(item)
          } else if (/already\s+exists|queue\s+name\s+is\s+already\s+taken|code:\s*11009/i.test(combined)) {
            queuesExisting.push(item)
          } else {
            throw new CliExecutionError({
              code: 'WRANGLER_QUEUE_CREATE_FAILED',
              category: 'remote',
              reason: `Failed to create Cloudflare Queue "${item.queue}" (exit ${createRes.status ?? 'error'}): ${createRes.error?.message ?? formatWranglerErrorTail(createRes.stdout, createRes.stderr)}`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
              retryable: true,
            })
          }
        }
      }

      if (retriedAuth) {
        notices.push(
          'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
        )
      }

      return okResult(
        ENV_PROVISION_SPEC.id,
        {
          env,
          dry_run: false,
          wrangler_config_path: configPath,
          relative_config_path: relConfigPath,
          d1_to_create: d1ToCreate,
          d1_created: d1Created,
          d1_reused: d1Reused,
          d1_already_configured: d1AlreadyConfigured,
          r2_to_create: r2ToCreate,
          r2_created: r2Created,
          r2_reused: r2Reused,
          kv_to_create: kvToCreate,
          kv_provisioned: kvProvisioned,
          kv_existing: kvExisting,
          kv_already_configured: kvAlreadyConfigured,
          queues_to_create: queuesToCreate,
          queues_provisioned: queuesProvisioned,
          queues_existing: queuesExisting,
          patched_config: patchedAny,
          retried_without_api_token: retriedAuth,
        },
        { verdict: 'passed', notices },
      )
    },
    { service: 'env', owner: 'builtin' },
  )
}
