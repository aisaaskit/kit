import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { resolveVaultCredentials } from '../../core/credential-vault.js'
import { CliExecutionError, gateFailedResult, okResult } from '../../core/envelope.js'
import { getGitHeadSha } from '../../core/git.js'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import { resolveAllWranglerConfigPaths, resolveWranglerConfigPath } from '../../core/project-paths.js'
import { CommandRegistry } from '../../core/registry.js'
import {
  assertWranglerInstalled,
  resolveWranglerBin,
  runWranglerWithAuthFallback,
} from '../../core/wrangler.js'
import { parseYaml } from '../../core/yaml.js'
import { collectServerSourceText, inspectCreditsWiring } from './capabilities/index.js'
import { inspectWranglerD1Target, resolveProjectMigrationsDir } from './db.js'
import {
  auditPricingLadderMonotonicity,
  classifyExhaustedCreditsResponse,
  detectExhaustedCreditsContract,
  detectWelcomeCreditsFromSource,
  type ExhaustedCreditsContractDiagnostic,
  type PricingLadderAuditResult,
} from './credits-governance.js'
import { auditByoVsManagedParity, type ByoManagedParityResult } from './distill-gates.js'
import { persistProjectEvidenceReceipt } from './evidence-receipt.js'

export { classifyExhaustedCreditsResponse }

const SANDBOX_WEBHOOK_SECRET = 'pdl_ntfset_aisaaskit_sandbox_e2e_0123456789'
const SANDBOX_API_KEY = 'pdl_sdbx_apikey_aisaaskit_e2e_verify_route_only'
const SANDBOX_CLIENT_TOKEN = 'test_sandbox_client_token_aisaaskit_012345'
const SANDBOX_QUOTA_SALT = 'aisaaskit-sandbox-e2e-quota-salt-0123456789'
const PADDLE_SANDBOX_API_BASE = 'https://sandbox-api.paddle.com'

export interface CreditsCapabilityStatus {
  declared: boolean
  enabled_in_config: boolean
  enabled_in_profile: boolean
  has_manifest: boolean
  installed: boolean
  route_wired: boolean
  runtime_verified: boolean
  state: 'not_declared' | 'declared' | 'installed' | 'runtime_verified'
  missing: string[]
  divergence: string[]
}

export interface BillingAutoDetectResult {
  app_slug: string
  commerce_mode: 'kit_commerce' | 'legacy'
  credits_enabled: boolean
  billing_suite: 'credits_ledger' | 'entitlement'
  /** Non-empty when the credits suite is selected but its runtime route is not wired. */
  credits_wiring_missing: string[]
  /** Structured capability status reconciling manifest, static wiring, route, and runtime verification. */
  credits_capability: CreditsCapabilityStatus
  has_lifetime_plan: boolean
  session_hash_mode: 'raw_sha256' | 'prefixed_session_sha256'
  wrangler_config: string | null
  secondary_web_config: string | null
  d1_database_name: string | null
  migrations_dir: string | null
  cookie_name: string
  account_status_path: string
  credits_path: string
  checkout_path: string
  webhook_path: string
  pro_status_path: string | null
  health_candidates: string[]
  partial_refund_minor_cents: number
  expected_welcome_credits: number
  pricing_ladder: PricingLadderAuditResult
  byo_vs_managed_parity?: ByoManagedParityResult
  exhausted_credits_contract: ExhaustedCreditsContractDiagnostic
}

export interface QuotaUpliftSnapshot {
  status: number
  pro: boolean
  active_plan?: string | null
  credits?: number | null
  daily_limit?: number | null
  unlimited?: boolean | null
  quota_probe_status?: number | null
  quota_probe_error?: string | null
}

function readFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  return null
}

export function extractQuotaSignalsFromBody(body: Record<string, unknown>): {
  daily_limit: number | null
  unlimited: boolean | null
} {
  const quotaObj =
    body.quota && typeof body.quota === 'object'
      ? (body.quota as Record<string, unknown>)
      : null
  const usageObj =
    body.usage && typeof body.usage === 'object'
      ? (body.usage as Record<string, unknown>)
      : null
  const limitsObj =
    body.limits && typeof body.limits === 'object'
      ? (body.limits as Record<string, unknown>)
      : null
  const entObj =
    body.entitlements && typeof body.entitlements === 'object'
      ? (body.entitlements as Record<string, unknown>)
      : null
  const acctObj =
    body.account && typeof body.account === 'object'
      ? (body.account as Record<string, unknown>)
      : null

  const unlimitedCandidates = [
    body.unlimited,
    body.is_unlimited,
    quotaObj?.unlimited,
    quotaObj?.is_unlimited,
    entObj?.unlimited,
    acctObj?.unlimited,
  ]
  const unlimited = unlimitedCandidates.find((v): v is boolean => typeof v === 'boolean') ?? null

  const limitCandidates = [
    body.daily_limit,
    body.dailyLimit,
    body.daily_quota,
    body.dailyQuota,
    body.quota_limit,
    body.quotaLimit,
    quotaObj?.daily_limit,
    quotaObj?.limit,
    usageObj?.daily_limit,
    usageObj?.limit,
    limitsObj?.daily,
    limitsObj?.daily_limit,
    entObj?.daily_limit,
    acctObj?.daily_limit,
  ]
  const daily_limit =
    limitCandidates.map(readFiniteNumber).find((v): v is number => v !== null) ?? null

  return { daily_limit, unlimited }
}

/**
 * Assert `post_upgrade_quota_uplift` (mem-5b5d67d074a1):
 * Paid plan upgrades MUST immediately lift free-tier daily usage quotas across endpoints
 * and never leave a newly upgraded Pro account capped at the free-tier daily limit or HTTP 429.
 */
export function evaluatePostUpgradeQuotaUplift(params: {
  baseline: QuotaUpliftSnapshot
  afterUpgrade: QuotaUpliftSnapshot
  billingSuite: 'credits_ledger' | 'entitlement'
}): BillingStepResult {
  const { baseline, afterUpgrade, billingSuite } = params

  if (afterUpgrade.quota_probe_status === 429) {
    return {
      id: 'post_upgrade_quota_uplift',
      name: 'Paid upgrade immediately lifts free-tier daily usage quota (mem-5b5d67d074a1)',
      passed: false,
      status_code: 429,
      detail: `Post-upgrade quota probe still returned HTTP 429${afterUpgrade.quota_probe_error ? ` (${afterUpgrade.quota_probe_error})` : ''} after subscribing`,
    }
  }

  if (
    afterUpgrade.unlimited !== true &&
    baseline.daily_limit !== null &&
    baseline.daily_limit !== undefined &&
    afterUpgrade.daily_limit !== null &&
    afterUpgrade.daily_limit !== undefined &&
    afterUpgrade.daily_limit <= baseline.daily_limit
  ) {
    return {
      id: 'post_upgrade_quota_uplift',
      name: 'Paid upgrade immediately lifts free-tier daily usage quota (mem-5b5d67d074a1)',
      passed: false,
      status_code: afterUpgrade.status,
      detail: `Free-tier daily limit did not lift after upgrade (baseline=${baseline.daily_limit}, after=${afterUpgrade.daily_limit}, unlimited=false)`,
    }
  }

  const creditsLifted =
    typeof baseline.credits === 'number' &&
    baseline.credits >= 0 &&
    typeof afterUpgrade.credits === 'number' &&
    afterUpgrade.credits > baseline.credits
  const entitlementLifted =
    billingSuite === 'credits_ledger'
      ? creditsLifted || afterUpgrade.pro === true || afterUpgrade.unlimited === true
      : afterUpgrade.pro === true || afterUpgrade.unlimited === true

  const limitDetail =
    afterUpgrade.unlimited === true
      ? 'unlimited=true'
      : baseline.daily_limit !== null &&
          baseline.daily_limit !== undefined &&
          afterUpgrade.daily_limit !== null &&
          afterUpgrade.daily_limit !== undefined
        ? `daily_limit ${baseline.daily_limit} -> ${afterUpgrade.daily_limit}`
        : creditsLifted
          ? `credits ${baseline.credits} -> ${afterUpgrade.credits}`
          : `pro=${String(afterUpgrade.pro)}`

  return {
    id: 'post_upgrade_quota_uplift',
    name: 'Paid upgrade immediately lifts free-tier daily usage quota (mem-5b5d67d074a1)',
    passed: afterUpgrade.status === 200 && entitlementLifted,
    status_code: afterUpgrade.quota_probe_status ?? afterUpgrade.status,
    detail: entitlementLifted
      ? `Quota uplifted immediately after upgrade (${limitDetail}${afterUpgrade.quota_probe_status ? `, probe HTTP ${afterUpgrade.quota_probe_status}` : ''})`
      : `Post-upgrade account did not gain paid quota/entitlement (${limitDetail})`,
  }
}

export interface BillingStepResult {
  id: string
  name: string
  passed: boolean
  status_code?: number
  detail: string
}

function walkSourceTexts(projectDir: string): string {
  const chunks: string[] = [collectServerSourceText(projectDir)]
  const sharedRoot = resolve(projectDir, 'shared')
  const exts = new Set(['.ts', '.js', '.mjs'])
  const visit = (dir: string, depth: number) => {
    if (depth > 4 || !existsSync(dir)) return
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.astro' || entry === 'migrations') continue
      const full = join(dir, entry)
      try {
        const st = statSync(full)
        if (st.isDirectory()) {
          visit(full, depth + 1)
        } else if (exts.has(entry.slice(entry.lastIndexOf('.')))) {
          chunks.push(stripJsCommentsPreservingLines(readFileSync(full, 'utf8')))
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  visit(sharedRoot, 0)
  return chunks.filter(Boolean).join('\n')
}

interface BillingManifestCapabilities {
  all: Set<string>
  config: Set<string>
  profile: Set<string>
  hasConfig: boolean
  hasProfile: boolean
}

function detectBillingCapabilities(root: string): BillingManifestCapabilities {
  const all = new Set<string>()
  const config = new Set<string>()
  const profile = new Set<string>()
  const addCap = (target: Set<string>, raw: string) => {
    const norm = raw.trim().toLowerCase()
    if (norm) {
      target.add(norm)
      all.add(norm)
    }
  }

  const configPath = resolve(root, 'aisaas.config.ts')
  const hasConfig = existsSync(configPath)
  if (hasConfig) {
    try {
      const cfg = readFileSync(configPath, 'utf8')
      const match = /\bcapabilities\s*:\s*\[([^\]]*)\]/.exec(cfg)
      if (match?.[1]) {
        for (const item of match[1].matchAll(/['"]([^'"]+)['"]/g)) {
          if (item[1]) addCap(config, item[1])
        }
      }
    } catch {
      // ignore unreadable aisaas.config.ts
    }
  }

  const profilePath = resolve(root, '.aisaas', 'profile.yaml')
  const hasProfile = existsSync(profilePath)
  if (hasProfile) {
    try {
      const parsed = parseYaml(readFileSync(profilePath, 'utf8'))
      if (Array.isArray(parsed.capabilities)) {
        for (const c of parsed.capabilities) addCap(profile, String(c))
      }
    } catch {
      // ignore malformed profile.yaml
    }
  }

  return { all, config, profile, hasConfig, hasProfile }
}

export function autoDetectBillingConfig(
  projectDir: string,
  overrides?: {
    appSlug?: string
    cookieName?: string
    creditsPath?: string
    checkoutPath?: string
    webhookPath?: string
  },
): BillingAutoDetectResult {
  const root = resolve(projectDir)
  const primary = resolveWranglerConfigPath(root)
  const allConfigs = resolveAllWranglerConfigPaths(root)
  const secondaryWeb =
    allConfigs.find((c) => /wrangler\.web\./i.test(c.relative))?.relative ?? null

  const d1 = inspectWranglerD1Target(root, 'local')
  const migDir = resolveProjectMigrationsDir(root, 'local')
  const srcText = walkSourceTexts(root)

  // Infer app slug from aisaas.config.ts, wrangler name, or directory basename
  let appSlug = overrides?.appSlug?.trim() || ''
  if (!appSlug) {
    const cfgPath = resolve(root, 'aisaas.config.ts')
    if (existsSync(cfgPath)) {
      appSlug = readFileSync(cfgPath, 'utf8').match(/projectId\s*:\s*['"]([^'"]+)['"]/)?.[1] ?? ''
    }
  }
  if (!appSlug && primary) {
    const raw = readFileSync(primary.absolute, 'utf8')
    const rawName = raw.match(/^\s*["']?name["']?\s*[:=]\s*["']([^"']+)["']/m)?.[1] ?? ''
    appSlug = rawName.replace(/-(?:api|web|worker)$/i, '')
  }
  if (!appSlug) {
    appSlug = root.split('/').filter(Boolean).pop() ?? 'app'
  }

  const isKitCommerce =
    srcText.includes('@aisaaskit/kit/commerce') || /\bcreateCommerce\s*\(/.test(srcText)

  // Detect session cookie name
  const cookieMatch =
    srcText.match(/(?:SESSION_COOKIE_NAME|SESSION_COOKIE)\s*=\s*['"]([a-zA-Z0-9_-]+)['"]/) ??
    srcText.match(/cookie(?:Name)?\s*[:=]\s*['"]([a-zA-Z0-9_-]*session[a-zA-Z0-9_-]*)['"]/i)
  const cookieName =
    overrides?.cookieName?.trim() || cookieMatch?.[1] || (isKitCommerce ? 'mp' : 'aisaas_session')
  const commerceMode: 'kit_commerce' | 'legacy' = isKitCommerce ? 'kit_commerce' : 'legacy'
  const sessionHashMode: 'raw_sha256' | 'prefixed_session_sha256' =
    isKitCommerce && !cookieMatch ? 'raw_sha256' : 'prefixed_session_sha256'

  // Detect routes (all based on per-file comment-stripped backend source)
  const creditsWiring = inspectCreditsWiring(root, {
    creditsPathOverride: overrides?.creditsPath,
  })
  const creditsPath = creditsWiring.credits_path

  const checkoutPath =
    overrides?.checkoutPath?.trim() ||
    (creditsWiring.server_source.includes('/api/pro/credits-checkout')
      ? '/api/pro/credits-checkout'
      : creditsWiring.server_source.includes('/api/credits/checkout')
        ? '/api/credits/checkout'
        : '/api/billing/checkout')

  const webhookPath =
    overrides?.webhookPath?.trim() ||
    (creditsWiring.server_source.includes('/api/paddle/pro-webhook')
      ? '/api/paddle/pro-webhook'
      : creditsWiring.server_source.includes('/api/webhooks/paddle')
        ? '/api/webhooks/paddle'
        : '/api/billing/webhook')

  const proStatusPath = creditsWiring.server_source.includes('/api/pro') ? '/api/pro' : null
  const manifestCaps = detectBillingCapabilities(root)
  const hasManifest = manifestCaps.hasConfig || manifestCaps.hasProfile
  const declaredCredits = manifestCaps.all.has('credits')
  const explicitCreditsWiring = creditsWiring.has_explicit_wiring
  const creditsEnabled =
    Boolean(overrides?.creditsPath?.trim()) ||
    declaredCredits ||
    explicitCreditsWiring
  const billingSuite: 'credits_ledger' | 'entitlement' = creditsEnabled
    ? 'credits_ledger'
    : 'entitlement'
  const routeWired = creditsWiring.route_wired
  const creditsCapabilityMissing = declaredCredits
    ? [...creditsWiring.missing]
    : billingSuite === 'credits_ledger' && !routeWired
      ? [
          `server/* GET ${creditsPath} route (credits balance route is not wired; register it with getAccountCreditSummary from server/credits.ts or pass --credits-path)`,
        ]
      : []
  const creditsWiringMissing = [...creditsCapabilityMissing]
  const creditsInstalled = Boolean(
    creditsEnabled &&
      (declaredCredits
        ? creditsWiring.state === 'installed'
        : creditsWiring.state === 'installed' || (!hasManifest && explicitCreditsWiring && routeWired)),
  )
  const creditsDivergence: string[] = []
  if (
    manifestCaps.hasConfig &&
    manifestCaps.hasProfile &&
    manifestCaps.config.has('credits') !== manifestCaps.profile.has('credits')
  ) {
    creditsDivergence.push(
      `Manifest mismatch: credits is ${manifestCaps.config.has('credits') ? 'in aisaas.config.ts only' : 'in .aisaas/profile.yaml only'}; run \`aisaaskit project add credits\` to sync.`,
    )
  }
  if (declaredCredits && !routeWired) {
    creditsDivergence.push(
      `Credits capability is declared in manifest but GET ${creditsPath} route is not wired in server/*.`,
    )
  }
  if (hasManifest && !declaredCredits && routeWired && explicitCreditsWiring) {
    creditsDivergence.push(
      `Credits route ${creditsPath} is wired in server/* but 'credits' is not declared in aisaas.config.ts / .aisaas/profile.yaml (enabled('credits') will be false).`,
    )
  }
  const creditsCapability: CreditsCapabilityStatus = {
    declared: declaredCredits,
    enabled_in_config: manifestCaps.config.has('credits'),
    enabled_in_profile: manifestCaps.profile.has('credits'),
    has_manifest: hasManifest,
    installed: creditsInstalled,
    route_wired: routeWired,
    runtime_verified: false,
    state: !creditsEnabled
      ? 'not_declared'
      : creditsInstalled
        ? 'installed'
        : 'declared',
    missing: creditsCapabilityMissing,
    divergence: creditsDivergence,
  }
  const hasLifetimePlan =
    /PADDLE_LIFETIME_PRICE_ID|\bid\s*:\s*['"]lifetime['"]/.test(srcText)
  const accountStatusPath = isKitCommerce ? '/api/account/me' : (proStatusPath ?? '/api/account/me')

  // Pick a 50% partial refund amount based on detected pack price (default $15 => 750c, $29 => 1450c)
  const packCentsMatch =
    srcText.match(/CREDITS_PACK_PRICE_CENTS\s*=\s*(\d+)/) ??
    srcText.match(/id\s*:\s*['"]credits_pack['"][\s\S]{0,400}?amountCents\s*:\s*(\d+)/)
  const packCents = packCentsMatch ? Number(packCentsMatch[1]) : 1500
  const partialRefundMinorCents = Math.max(100, Math.round(packCents / 2))
  const expectedWelcomeCredits = detectWelcomeCreditsFromSource(srcText)
  const pricingLadder = auditPricingLadderMonotonicity(root)
  const byoVsManagedParity = auditByoVsManagedParity(root)
  const exhaustedCreditsContract = detectExhaustedCreditsContract(srcText)

  return {
    app_slug: appSlug,
    commerce_mode: commerceMode,
    credits_enabled: creditsEnabled,
    billing_suite: billingSuite,
    credits_wiring_missing: creditsWiringMissing,
    credits_capability: creditsCapability,
    has_lifetime_plan: hasLifetimePlan,
    session_hash_mode: sessionHashMode,
    wrangler_config: primary?.relative ?? null,
    secondary_web_config: secondaryWeb,
    d1_database_name: d1.databaseName ?? d1.binding ?? null,
    migrations_dir: migDir ? relative(root, migDir) : null,
    cookie_name: cookieName,
    account_status_path: accountStatusPath,
    credits_path: creditsPath,
    checkout_path: checkoutPath,
    webhook_path: webhookPath,
    pro_status_path: proStatusPath,
    health_candidates: ['/healthz', '/health', '/api/health'],
    partial_refund_minor_cents: partialRefundMinorCents,
    expected_welcome_credits: expectedWelcomeCredits,
    pricing_ladder: pricingLadder,
    byo_vs_managed_parity: byoVsManagedParity,
    exhausted_credits_contract: exhaustedCreditsContract,
  }
}

function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => res(port))
    })
    srv.on('error', rej)
  })
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function signPaddleWebhook(rawBody: string, secret: string, tsSec = Math.floor(Date.now() / 1000)): string {
  const h1 = createHmac('sha256', secret).update(`${tsSec}:${rawBody}`).digest('hex')
  return `ts=${tsSec};h1=${h1}`
}

async function waitForReady(baseUrl: string, candidates: string[], timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const path of candidates) {
      try {
        const r = await fetch(`${baseUrl}${path}`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(1500),
        })
        if (r.status === 200) return path
      } catch {
        // still booting
      }
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`Local Worker did not respond 200 on ${candidates.join(', ')} within ${timeoutMs}ms`)
}

function bootstrapLocalD1(
  projectDir: string,
  wranglerRel: string,
  dbName: string,
  persistDir: string,
): void {
  const configAbs = resolve(projectDir, wranglerRel)
  const configCwd = dirname(configAbs)
  const configArg = relative(configCwd, configAbs)

  // If repo has a baseline worker/schema.sql (like launch-lens), apply it first + billing/credits migrations
  const schemaSql = resolve(projectDir, 'worker', 'schema.sql')
  const migDir = resolveProjectMigrationsDir(projectDir, 'local')
  if (existsSync(schemaSql)) {
    const baseRes = runWranglerWithAuthFallback(
      ['d1', 'execute', dbName, '--local', '--persist-to', persistDir, '--config', configArg, '--file', schemaSql],
      { cwd: configCwd, forceUnsetApiToken: true, timeoutMs: 30_000 },
    )
    if (baseRes.status !== 0) {
      throw new Error(`Failed to apply baseline schema.sql: ${baseRes.stderr || baseRes.stdout}`)
    }
    if (migDir && existsSync(migDir)) {
      const sqlFiles = readdirSync(migDir)
        .filter((f) => f.endsWith('.sql') && /(?:pro|paddle|creem|billing|credit|account|subscription)/i.test(f))
        .sort()
      for (const file of sqlFiles) {
        runWranglerWithAuthFallback(
          [
            'd1', 'execute', dbName, '--local', '--persist-to', persistDir,
            '--config', configArg, '--file', join(migDir, file),
          ],
          { cwd: configCwd, forceUnsetApiToken: true, timeoutMs: 30_000 },
        )
      }
    }
    return
  }

  // Standard Wrangler migrations apply
  const migRes = runWranglerWithAuthFallback(
    ['d1', 'migrations', 'apply', dbName, '--local', '--persist-to', persistDir, '--config', configArg],
    { cwd: configCwd, forceUnsetApiToken: true, timeoutMs: 30_000 },
  )
  if (migRes.status !== 0) {
    throw new Error(`wrangler d1 migrations apply failed: ${migRes.stderr || migRes.stdout}`)
  }
}

export interface DetectedD1AuthSchema {
  tables: Set<string>
  sessionColumns: Set<string>
}

export function buildSyntheticSessionSql(
  schema: DetectedD1AuthSchema,
  userId: string,
  sessionToken: string,
  nowMs = Date.now(),
): string {
  const nowIso = new Date(nowMs).toISOString()
  const expMs = nowMs + 86_400_000
  const expIso = new Date(expMs).toISOString()

  if (
    schema.tables.has('accounts') &&
    schema.sessionColumns.has('account') &&
    schema.sessionColumns.has('expires')
  ) {
    // Standard @aisaaskit/kit/commerce schema: accounts(id, pro) + sessions(id, account, expires)
    // Cookie `mp` is hashed as raw SHA-256 without a "session:" prefix.
    const rawTokenHash = sha256Hex(sessionToken)
    return `INSERT INTO accounts(id, pro) VALUES('${userId}', 0); INSERT INTO sessions(id, account, expires) VALUES('${rawTokenHash}', '${userId}', ${expMs});`
  }

  const prefixedTokenHash = sha256Hex(`session:${sessionToken}`)
  if (schema.tables.has('users')) {
    return `INSERT INTO users(id, provider, provider_subject, email, name, created_at, updated_at) VALUES('${userId}', 'google', '${userId}', 'sbx@aisaaskit.test', 'Sandbox E2E User', '${nowIso}', '${nowIso}'); INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES('${prefixedTokenHash}', '${userId}', '${nowIso}', '${expIso}');`
  }

  if (schema.tables.has('accounts')) {
    return `INSERT INTO accounts(id, email, name, created_at, updated_at) VALUES('${userId}', 'sbx@aisaaskit.test', 'Sandbox E2E User', '${nowIso}', '${nowIso}'); INSERT INTO sessions(id, account_id, token_hash, created_at, expires_at) VALUES('sess_sbx_1', '${userId}', '${prefixedTokenHash}', '${nowIso}', '${expIso}');`
  }

  throw new Error('Could not find users or accounts table in local D1 after applying migrations.')
}

function seedSyntheticSession(
  projectDir: string,
  wranglerRel: string,
  dbName: string,
  persistDir: string,
  userId: string,
  sessionToken: string,
): void {
  const configAbs = resolve(projectDir, wranglerRel)
  const configCwd = dirname(configAbs)
  const configArg = relative(configCwd, configAbs)

  const inspectRes = runWranglerWithAuthFallback(
    [
      'd1', 'execute', dbName, '--local', '--persist-to', persistDir,
      '--config', configArg, '--json', '--command',
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('users','accounts','sessions'); PRAGMA table_info(sessions);",
    ],
    { cwd: configCwd, forceUnsetApiToken: true, timeoutMs: 15_000 },
  )
  const tableNames = new Set<string>()
  const sessionColumns = new Set<string>()
  try {
    const idx = inspectRes.stdout.indexOf('[')
    if (idx >= 0) {
      const parsed = JSON.parse(inspectRes.stdout.slice(idx)) as Array<{
        results?: Array<{ name?: string }>
      }>
      for (const row of parsed[0]?.results ?? []) {
        if (row.name) tableNames.add(row.name)
      }
      for (const row of parsed[1]?.results ?? []) {
        if (row.name) sessionColumns.add(row.name)
      }
    }
  } catch {
    // fallback to users
  }

  const sql = buildSyntheticSessionSql({ tables: tableNames, sessionColumns }, userId, sessionToken)

  const seedRes = runWranglerWithAuthFallback(
    ['d1', 'execute', dbName, '--local', '--persist-to', persistDir, '--config', configArg, '--command', sql],
    { cwd: configCwd, forceUnsetApiToken: true, timeoutMs: 15_000 },
  )
  if (seedRes.status !== 0) {
    throw new Error(`Failed to seed sandbox user/session: ${seedRes.stderr || seedRes.stdout}`)
  }
}

function queryLocalLeakedReservations(
  projectDir: string,
  wranglerRel: string,
  dbName: string,
  persistDir: string,
): number {
  const configAbs = resolve(projectDir, wranglerRel)
  const configCwd = dirname(configAbs)
  const configArg = relative(configCwd, configAbs)
  const res = runWranglerWithAuthFallback(
    [
      'd1', 'execute', dbName, '--local', '--persist-to', persistDir,
      '--config', configArg, '--json', '--command',
      "SELECT COUNT(*) AS cnt FROM aisaas_credit_reservations WHERE status = 'reserved';",
    ],
    { cwd: configCwd, forceUnsetApiToken: true, timeoutMs: 15_000 },
  )
  if (res.status !== 0) return -1
  try {
    const idx = res.stdout.indexOf('[')
    if (idx < 0) return -1
    const parsed = JSON.parse(res.stdout.slice(idx)) as Array<{ results?: Array<{ cnt?: number }> }>
    return Number(parsed[0]?.results?.[0]?.cnt ?? 0)
  } catch {
    return -1
  }
}

export type VerificationScope =
  | 'preview'
  | 'static'
  | 'local_browser'
  | 'local_miniflare'
  | 'sandbox_deployed'
  | 'payment_sandbox'
  | 'production_readback'

export interface BillingVerificationEvidence {
  project_id: string
  env: 'local' | 'sandbox' | 'production'
  release_id: string | null
  commit_sha: string | null
  build_digest: string | null
  executed_at: string
  verification_scope: VerificationScope
  runtime_verified: boolean
  can_satisfy_decisions: string[]
}

export interface BillingDecisionScope {
  verification_scope: VerificationScope
  runtime_verified: boolean
  graduation_eligible: boolean
  can_satisfy_decisions: string[]
  requires_runtime_verification: boolean
  next_command: string | null
}

function readLocalBuildDigest(dir: string, env: 'local' | 'sandbox' | 'production'): string | null {
  const candidates = [
    resolve(dir, '.aisaas', 'state', `build-proof-${env}.json`),
    resolve(dir, '.aisaas', 'state', 'build-proof.json'),
  ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      if (filePath.endsWith('build-proof.json') && typeof parsed.env === 'string' && parsed.env !== env) {
        continue
      }
      const digest =
        typeof parsed.build_proof_digest === 'string'
          ? parsed.build_proof_digest.trim()
          : typeof parsed.artifact_digest === 'string'
            ? parsed.artifact_digest.trim()
            : ''
      if (digest) return digest
    } catch {
      // ignore malformed build-proof
    }
  }
  return null
}

function resolveMatchingReleaseIdForBilling(
  dir: string,
  projectId: string,
  env: 'sandbox' | 'production',
  targetUrl?: string,
): string | null {
  const targetOrigin = (() => {
    if (!targetUrl) return null
    try {
      return new URL(targetUrl).origin.toLowerCase()
    } catch {
      return null
    }
  })()
  const candidates = [
    resolve(dir, '.aisaas', 'state', 'releases.json'),
    resolve(dir, '.aisaas', 'releases.json'),
  ]
  const matched: Array<{ release_id: string; ts: number; originMatch: boolean }> = []
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown[] }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const recEnv = String(rec.env ?? rec.environment ?? '').trim().toLowerCase()
        const normEnv = recEnv === 'prod' ? 'production' : recEnv
        if (normEnv !== env) continue
        if (rec.ok === false || rec.deployed === false || rec.simulated === true || rec.dry_run === true) continue
        const status = String(rec.status ?? '').trim().toLowerCase()
        if (['failed', 'fail', 'error', 'aborted', 'canceled', 'cancelled', 'rolled_back'].includes(status)) continue
        const recProjectId = typeof rec.project_id === 'string' ? rec.project_id.trim() : ''
        if (recProjectId && projectId && recProjectId !== projectId) continue
        const releaseId = typeof rec.release_id === 'string' ? rec.release_id.trim() : ''
        if (!releaseId) continue
        const rawUrl =
          typeof rec.deployed_url === 'string'
            ? rec.deployed_url
            : typeof rec.url === 'string'
              ? rec.url
              : typeof rec.site_url === 'string'
                ? rec.site_url
                : ''
        let originMatch = false
        if (targetOrigin && rawUrl) {
          try {
            originMatch = new URL(rawUrl).origin.toLowerCase() === targetOrigin
          } catch {
            originMatch = false
          }
        }
        const tsRaw =
          typeof rec.deployed_at === 'string'
            ? rec.deployed_at
            : typeof rec.created_at === 'string'
              ? rec.created_at
              : ''
        const ts = tsRaw && Number.isFinite(Date.parse(tsRaw)) ? Date.parse(tsRaw) : 0
        matched.push({ release_id: releaseId, ts, originMatch })
      }
    } catch {
      // ignore malformed releases.json
    }
  }
  if (matched.length === 0) return null
  matched.sort((a, b) => Number(b.originMatch) - Number(a.originMatch) || b.ts - a.ts)
  return matched[0]!.release_id
}

function buildBillingEvidence(opts: {
  dir: string
  projectId: string
  env: 'local' | 'sandbox' | 'production'
  verificationScope: VerificationScope
  runtimeVerified: boolean
  targetUrl?: string
}): { evidence: BillingVerificationEvidence; decision_scope: BillingDecisionScope } {
  const commitSha = getGitHeadSha(opts.dir)
  const buildDigest = readLocalBuildDigest(opts.dir, opts.env === 'local' ? 'sandbox' : opts.env)
  const releaseId =
    opts.env === 'sandbox' || opts.env === 'production'
      ? resolveMatchingReleaseIdForBilling(opts.dir, opts.projectId, opts.env, opts.targetUrl)
      : null
  const canSatisfyDecisions = !opts.runtimeVerified
    ? []
    : opts.verificationScope === 'payment_sandbox'
      ? ['commercial_capability_sandbox', 'payment_sandbox_e2e']
      : opts.verificationScope === 'local_miniflare'
        ? ['commercial_capability_local', 'billing_runtime_local']
        : []
  const nextCommand =
    opts.verificationScope === 'preview'
      ? opts.env === 'sandbox'
        ? `aisaaskit project qa billing --paddle-sandbox --url ${opts.targetUrl || 'https://<sandbox-url>'} --dir . --json`
        : 'aisaaskit project qa billing --mode sandbox --dir . --json'
      : null
  return {
    evidence: {
      project_id: opts.projectId,
      env: opts.env,
      release_id: releaseId,
      commit_sha: commitSha,
      build_digest: buildDigest,
      executed_at: new Date().toISOString(),
      verification_scope: opts.verificationScope,
      runtime_verified: opts.runtimeVerified,
      can_satisfy_decisions: canSatisfyDecisions,
    },
    decision_scope: {
      verification_scope: opts.verificationScope,
      runtime_verified: opts.runtimeVerified,
      graduation_eligible: opts.runtimeVerified && opts.verificationScope !== 'preview' && opts.verificationScope !== 'static',
      can_satisfy_decisions: canSatisfyDecisions,
      requires_runtime_verification: !opts.runtimeVerified,
      next_command: nextCommand,
    },
  }
}

const QA_BILLING_SPEC: CommandSpec = {
  id: 'project.qa.billing',
  path: ['project', 'qa', 'billing'],
  summary:
    'Run an isolated local Miniflare D1 Paddle Sandbox E2E suite (default), or opt-in --paddle-sandbox live checkout/webhook/pages/refund verification against a deployed sandbox --url',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      mode: {
        type: 'string',
        enum: ['sandbox', 'paddle-sandbox'],
        default: 'sandbox',
        description: 'Verification mode: sandbox (isolated local Miniflare D1) or paddle-sandbox (live deployed sandbox E2E)',
      },
      'paddle-sandbox': {
        type: 'boolean',
        description:
          'Opt-in live Paddle Sandbox E2E verification against a deployed sandbox --url (validates checkout session creation, HMAC webhook entitlement grant, /billing & /account post-grant state, and refund clawback)',
      },
      url: {
        type: 'string',
        description: 'Deployed sandbox base URL for --paddle-sandbox verification (e.g. https://app-sandbox.example.workers.dev)',
      },
      'auth-cookie': {
        type: 'string',
        description: 'Authenticated session Cookie header for --paddle-sandbox (e.g. "mp=<token>")',
      },
      plan: {
        type: 'string',
        description: 'Plan ID to verify in --paddle-sandbox checkout (default: pro_monthly)',
      },
      'user-id': {
        type: 'string',
        description: 'Override target account/user ID for --paddle-sandbox webhooks (auto-detected from account endpoint when omitted)',
      },
      'webhook-secret': {
        type: 'string',
        description:
          'Paddle Sandbox webhook secret (pdl_ntfset_*) for --paddle-sandbox (falls back to PADDLE_WEBHOOK_SECRET / PADDLE_PRO_WEBHOOK_SECRET env)',
      },
      'paddle-api-key': {
        type: 'string',
        description:
          'Optional Paddle Sandbox API key (pdl_sdbx_apikey_*) for live sandbox-api.paddle.com transaction/adjustment checks (falls back to PADDLE_SANDBOX_API_KEY env or Console Vault paddle_sandbox_api_key)',
      },
      'billing-path': {
        type: 'string',
        description: 'Override /billing page path for --paddle-sandbox post-grant UI check (default: /billing)',
      },
      'account-path': {
        type: 'string',
        description: 'Override /account page path for --paddle-sandbox post-grant UI check (default: /account)',
      },
      'skip-refund': {
        type: 'boolean',
        description: 'Skip the refund clawback step in --paddle-sandbox mode (default: false)',
      },
      'cookie-name': { type: 'string', description: 'Override auto-detected session cookie name' },
      'credits-path': { type: 'string', description: 'Override auto-detected credits endpoint (default auto-detected)' },
      'checkout-path': { type: 'string', description: 'Override auto-detected credits checkout endpoint' },
      'webhook-path': { type: 'string', description: 'Override auto-detected Paddle webhook endpoint' },
      'quota-path': {
        type: 'string',
        description:
          'Optional quota/usage/tool probe endpoint checked before and after Pro upgrade for post_upgrade_quota_uplift (mem-5b5d67d074a1)',
      },
      'pro-price': { type: 'string', description: 'Synthetic sandbox Pro price ID (default pri_01sbxpro0001)' },
      'pack-price': { type: 'string', description: 'Synthetic sandbox Credits Pack price ID (default pri_01sbxpack0001)' },
      'lifetime-price': {
        type: 'string',
        description: 'Synthetic sandbox Lifetime one-time price ID (default pri_01sbxlifetime0001)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string' },
      billing_suite: { type: 'string' },
      preview_only: { type: 'boolean' },
      verification_scope: { type: 'string' },
      runtime_verified: { type: 'boolean' },
      credits_wiring_missing: { type: 'array', items: { type: 'string' } },
      credits_capability: { type: 'object' },
      evidence: { type: 'object' },
      decision_scope: { type: 'object' },
      app_slug: { type: 'string' },
      passed: { type: 'boolean' },
      steps_passed: { type: 'number' },
      steps_total: { type: 'number' },
      balance_progression: { type: 'array', items: { type: 'number' } },
      leaked_reservations: { type: 'number' },
      diagnostics: { type: 'object' },
      steps: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Verifying Paddle Sandbox webhooks, @aisaaskit/kit/credits FIFO ledger, signed partial/full refunds, and 405/auth guards before production deploy',
    'Running opt-in --paddle-sandbox live checkout session, webhook entitlement grant, /billing & /account post-grant state, and refund clawback E2E against a deployed sandbox Worker',
  ],
  avoidWhen: ['Running against production live Paddle credentials or mutating production D1'],
  examples: [
    'aisaaskit project qa billing --dir ./my-app --json',
    'aisaaskit project qa billing --dir ./my-app --dry-run --json',
    'aisaaskit project qa billing --dir . --paddle-sandbox --url https://app-sandbox.example.workers.dev --auth-cookie "mp=<token>" --json',
  ],
}

export async function runEntitlementBillingSuite(params: {
  baseUrl: string
  detected: BillingAutoDetectResult
  authHeaders: Record<string, string>
  userId: string
  proPrice: string
  lifetimePrice: string
  webhookSecret?: string
  quotaPath?: string
  fetchImpl?: typeof fetch
}): Promise<BillingStepResult[]> {
  const {
    baseUrl,
    detected,
    authHeaders,
    userId,
    proPrice,
    lifetimePrice,
    webhookSecret = SANDBOX_WEBHOOK_SECRET,
    quotaPath,
    fetchImpl = fetch,
  } = params
  const steps: BillingStepResult[] = []
  if (detected.byo_vs_managed_parity?.applicable) {
    steps.push({
      id: 'billing.byo_vs_managed_parity',
      name: 'BYO (0 cr) vs Platform-Managed & MIT/Roadmap billing copy parity',
      passed: detected.byo_vs_managed_parity.passed,
      detail: detected.byo_vs_managed_parity.message,
    })
  }

  const readAccount = async (): Promise<{
    status: number
    pro: boolean
    active_plan: string | null
    subscription_status: string | null
    daily_limit: number | null
    unlimited: boolean | null
    quota_probe_status: number | null
    quota_probe_error: string | null
  }> => {
    const r = await fetchImpl(`${baseUrl}${detected.account_status_path}`, { headers: authHeaders })
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>
    const sub =
      body.subscription && typeof body.subscription === 'object'
        ? (body.subscription as Record<string, unknown>)
        : null
    const acct =
      body.account && typeof body.account === 'object'
        ? (body.account as Record<string, unknown>)
        : null
    const proVal = typeof body.pro === 'boolean' ? body.pro : Boolean(acct?.pro)
    const activePlanVal =
      typeof body.active_plan === 'string'
        ? body.active_plan
        : typeof acct?.active_plan === 'string'
          ? acct.active_plan
          : null
    let quotaSignals = extractQuotaSignalsFromBody(body)
    let quotaProbeStatus: number | null = null
    let quotaProbeError: string | null = null
    if (quotaPath) {
      const qr = await fetchImpl(`${baseUrl}${normalizePagePath(quotaPath, quotaPath)}`, {
        headers: authHeaders,
      })
      quotaProbeStatus = qr.status
      const qBody = (await qr.json().catch(() => ({}))) as Record<string, unknown>
      const probeSignals = extractQuotaSignalsFromBody(qBody)
      quotaSignals = {
        daily_limit: probeSignals.daily_limit ?? quotaSignals.daily_limit,
        unlimited: probeSignals.unlimited ?? quotaSignals.unlimited,
      }
      if (typeof qBody.error === 'string') quotaProbeError = qBody.error
      else if (typeof qBody.error_code === 'string') quotaProbeError = qBody.error_code
    }
    return {
      status: r.status,
      pro: proVal,
      active_plan: activePlanVal,
      subscription_status: typeof sub?.status === 'string' ? sub.status : null,
      daily_limit: quotaSignals.daily_limit,
      unlimited: quotaSignals.unlimited,
      quota_probe_status: quotaProbeStatus,
      quota_probe_error: quotaProbeError,
    }
  }

  // Step 1: Unauthenticated account endpoint -> 401
  const unauthRes = await fetchImpl(`${baseUrl}${detected.account_status_path}`)
  steps.push({
    id: 'unauth_account_401',
    name: `Unauthenticated GET ${detected.account_status_path} returns 401`,
    passed: unauthRes.status === 401,
    status_code: unauthRes.status,
    detail: `HTTP ${unauthRes.status}`,
  })

  // Step 2: Non-POST GET on checkout -> 405 with Allow: POST
  const getCheckoutRes = await fetchImpl(`${baseUrl}${detected.checkout_path}`, { headers: authHeaders })
  const allowHeader = (getCheckoutRes.headers.get('allow') ?? '').trim()
  const allowOk =
    detected.commerce_mode !== 'kit_commerce' ||
    allowHeader
      .split(',')
      .map((m) => m.trim().toUpperCase())
      .includes('POST')
  steps.push({
    id: 'checkout_get_405',
    name: `GET ${detected.checkout_path} returns 405 with Allow: POST`,
    passed: getCheckoutRes.status === 405 && allowOk,
    status_code: getCheckoutRes.status,
    detail: `HTTP ${getCheckoutRes.status}, Allow=${allowHeader || '<missing>'}`,
  })

  // Step 3: Signed-in free user baseline -> pro=false
  const baseline = await readAccount()
  steps.push({
    id: 'free_user_baseline_not_pro',
    name: 'Signed-in free user starts with pro=false entitlement',
    passed: baseline.status === 200 && baseline.pro === false,
    status_code: baseline.status,
    detail: `HTTP ${baseline.status}, pro=${String(baseline.pro)}, active_plan=${String(baseline.active_plan)}`,
  })

  // Step 4: Invalid webhook signature -> 401
  const badSigPayload = JSON.stringify({
    event_id: `evt_01sbxbadsig_${Date.now().toString(36)}`,
    event_type: 'transaction.completed',
    occurred_at: new Date().toISOString(),
    data: { id: 'txn_badsig', status: 'completed', items: [{ price: { id: proPrice }, quantity: 1 }] },
  })
  const badSigRes = await fetchImpl(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(badSigPayload, 'wrong_secret'),
    },
    body: badSigPayload,
  })
  steps.push({
    id: 'invalid_webhook_sig_401',
    name: `Invalid signature POST ${detected.webhook_path} returns 401`,
    passed: badSigRes.status === 401,
    status_code: badSigRes.status,
    detail: `HTTP ${badSigRes.status}`,
  })

  // Step 5: Signed subscription.created + transaction.completed -> grants Pro entitlement
  const startIso = new Date(Date.now() - 1000).toISOString()
  const endIso = new Date(Date.now() + 31 * 86_400_000).toISOString()
  const stamp = Date.now().toString(36).replace(/[^a-z0-9]/g, '')
  const subId = `sub_01sbx${stamp}`
  const subTxnId = `txn_01sbxsub${stamp}`
  const customerId = `ctm_01sbx${stamp}`

  const subPayload = JSON.stringify({
    event_id: `evt_01sbxsub${stamp}`,
    event_type: 'subscription.created',
    occurred_at: startIso,
    data: {
      id: subId,
      status: 'active',
      customer_id: customerId,
      custom_data: { app: detected.app_slug, user_id: userId, account_id: userId },
      current_billing_period: { starts_at: startIso, ends_at: endIso },
      first_billed_at: startIso,
      scheduled_change: null,
      items: [{ price: { id: proPrice }, quantity: 1 }],
    },
  })
  const subHook = await fetchImpl(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(subPayload, webhookSecret),
    },
    body: subPayload,
  })
  const subTxnPayload = JSON.stringify({
    event_id: `evt_01sbxsubtxn${stamp}`,
    event_type: 'transaction.completed',
    occurred_at: new Date().toISOString(),
    data: {
      id: subTxnId,
      status: 'completed',
      subscription_id: subId,
      customer_id: customerId,
      custom_data: {
        app: detected.app_slug,
        user_id: userId,
        account_id: userId,
        plan: 'pro_monthly',
      },
      items: [{ price: { id: proPrice }, quantity: 1 }],
    },
  })
  const subTxnHook = await fetchImpl(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(subTxnPayload, webhookSecret),
    },
    body: subTxnPayload,
  })
  const afterSub = await readAccount()
  steps.push({
    id: 'subscription_entitlement_grant',
    name: 'HMAC-signed subscription.created + transaction.completed grants Pro entitlement',
    passed: subHook.status === 200 && subTxnHook.status === 200 && afterSub.status === 200 && afterSub.pro === true,
    status_code: subTxnHook.status,
    detail: `webhook HTTP ${subHook.status}+${subTxnHook.status}, pro=${String(afterSub.pro)}, active_plan=${String(afterSub.active_plan)}, sub_status=${String(afterSub.subscription_status)}`,
  })

  // Step 5b: Post-upgrade quota uplift assertion (mem-5b5d67d074a1)
  steps.push(
    evaluatePostUpgradeQuotaUplift({
      baseline,
      afterUpgrade: afterSub,
      billingSuite: 'entitlement',
    }),
  )

  // Step 6: Signed full subscription refund -> revokes Pro entitlement
  const subRefundPayload = JSON.stringify({
    event_id: `evt_01sbxsubref${stamp}`,
    event_type: 'adjustment.updated',
    occurred_at: new Date().toISOString(),
    data: {
      id: `adj_01sbxsubref${stamp}`,
      action: 'refund',
      type: 'full',
      status: 'approved',
      transaction_id: subTxnId,
      subscription_id: subId,
      customer_id: customerId,
    },
  })
  const subRefundHook = await fetchImpl(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(subRefundPayload, webhookSecret),
    },
    body: subRefundPayload,
  })
  const afterSubRefund = await readAccount()
  steps.push({
    id: 'subscription_refund_revocation',
    name: 'HMAC-signed full subscription refund revokes Pro entitlement',
    passed: subRefundHook.status === 200 && afterSubRefund.status === 200 && afterSubRefund.pro === false,
    status_code: subRefundHook.status,
    detail: `webhook HTTP ${subRefundHook.status}, pro=${String(afterSubRefund.pro)}, sub_status=${String(afterSubRefund.subscription_status)}`,
  })

  // Optional Steps 7-8: Lifetime one-time entitlement grant & refund revocation
  if (detected.has_lifetime_plan) {
    const lifeTxnId = `txn_01sbxlife${stamp}`
    const lifePayload = JSON.stringify({
      event_id: `evt_01sbxlife${stamp}`,
      event_type: 'transaction.completed',
      occurred_at: new Date().toISOString(),
      data: {
        id: lifeTxnId,
        status: 'completed',
        customer_id: customerId,
        custom_data: {
          app: detected.app_slug,
          user_id: userId,
          account_id: userId,
          plan: 'lifetime',
        },
        items: [{ price: { id: lifetimePrice }, quantity: 1 }],
      },
    })
    const lifeHook = await fetchImpl(`${baseUrl}${detected.webhook_path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'paddle-signature': signPaddleWebhook(lifePayload, webhookSecret),
      },
      body: lifePayload,
    })
    const afterLife = await readAccount()
    steps.push({
      id: 'lifetime_entitlement_grant',
      name: 'HMAC-signed lifetime transaction.completed grants Lifetime Pro entitlement',
      passed:
        lifeHook.status === 200 &&
        afterLife.status === 200 &&
        afterLife.pro === true &&
        afterLife.active_plan === 'lifetime',
      status_code: lifeHook.status,
      detail: `webhook HTTP ${lifeHook.status}, pro=${String(afterLife.pro)}, active_plan=${String(afterLife.active_plan)}`,
    })

    const lifeRefundPayload = JSON.stringify({
      event_id: `evt_01sbxliferef${stamp}`,
      event_type: 'adjustment.updated',
      occurred_at: new Date().toISOString(),
      data: {
        id: `adj_01sbxliferef${stamp}`,
        action: 'refund',
        type: 'full',
        status: 'approved',
        transaction_id: lifeTxnId,
        customer_id: customerId,
      },
    })
    const lifeRefundHook = await fetchImpl(`${baseUrl}${detected.webhook_path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'paddle-signature': signPaddleWebhook(lifeRefundPayload, webhookSecret),
      },
      body: lifeRefundPayload,
    })
    const afterLifeRefund = await readAccount()
    steps.push({
      id: 'lifetime_refund_revocation',
      name: 'HMAC-signed full lifetime refund revokes Lifetime Pro entitlement',
      passed: lifeRefundHook.status === 200 && afterLifeRefund.status === 200 && afterLifeRefund.pro === false,
      status_code: lifeRefundHook.status,
      detail: `webhook HTTP ${lifeRefundHook.status}, pro=${String(afterLifeRefund.pro)}, active_plan=${String(afterLifeRefund.active_plan)}`,
    })
  }

  return steps
}

export async function runCreditsLedgerBillingSuite(params: {
  baseUrl: string
  detected: BillingAutoDetectResult
  authHeaders: Record<string, string>
  userId: string
  proPrice: string
  packPrice: string
  quotaPath?: string
  webhookSecret?: string
  queryLeakedReservations: () => number | Promise<number>
}): Promise<{
  steps: BillingStepResult[]
  balanceProgression: number[]
  leakedReservations: number
}> {
  const {
    baseUrl,
    detected,
    authHeaders,
    userId,
    proPrice,
    packPrice,
    quotaPath,
    webhookSecret = SANDBOX_WEBHOOK_SECRET,
    queryLeakedReservations,
  } = params
  const steps: BillingStepResult[] = []
  const balanceProgression: number[] = []
  if (detected.byo_vs_managed_parity?.applicable) {
    steps.push({
      id: 'billing.byo_vs_managed_parity',
      name: 'BYO (0 cr) vs Platform-Managed & MIT/Roadmap billing copy parity',
      passed: detected.byo_vs_managed_parity.passed,
      detail: detected.byo_vs_managed_parity.message,
    })
  }
  if (detected.pricing_ladder.applicable) {
    steps.push({
      id: 'pricing_ladder_monotonic',
      name: 'Top-up pack price per credit >= recurring subscription price per credit',
      passed: detected.pricing_ladder.passed,
      detail: detected.pricing_ladder.message,
    })
  }
  const readCredits = async (): Promise<{
    status: number
    available: number
    topup_configured?: boolean
    active_grants?: Array<{ source?: string; remaining?: number }>
    daily_limit: number | null
    unlimited: boolean | null
    quota_probe_status: number | null
    quota_probe_error: string | null
  }> => {
    const r = await fetch(`${baseUrl}${detected.credits_path}`, { headers: authHeaders })
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>
    let quotaSignals = extractQuotaSignalsFromBody(body)
    let quotaProbeStatus: number | null = null
    let quotaProbeError: string | null = null
    if (quotaPath) {
      const qr = await fetch(`${baseUrl}${normalizePagePath(quotaPath, quotaPath)}`, {
        headers: authHeaders,
      })
      quotaProbeStatus = qr.status
      const qBody = (await qr.json().catch(() => ({}))) as Record<string, unknown>
      const probeSignals = extractQuotaSignalsFromBody(qBody)
      quotaSignals = {
        daily_limit: probeSignals.daily_limit ?? quotaSignals.daily_limit,
        unlimited: probeSignals.unlimited ?? quotaSignals.unlimited,
      }
      if (typeof qBody.error === 'string') quotaProbeError = qBody.error
      else if (typeof qBody.error_code === 'string') quotaProbeError = qBody.error_code
    }
    return {
      status: r.status,
      available: Number(body.available ?? body.balance ?? -1),
      topup_configured: Boolean(body.topup_configured),
      active_grants: Array.isArray(body.active_grants)
        ? (body.active_grants as Array<{ source?: string; remaining?: number }>)
        : undefined,
      daily_limit: quotaSignals.daily_limit,
      unlimited: quotaSignals.unlimited,
      quota_probe_status: quotaProbeStatus,
      quota_probe_error: quotaProbeError,
    }
  }

  // Step 1: Unauthenticated credits -> 401
  const unauthRes = await fetch(`${baseUrl}${detected.credits_path}`)
  steps.push({
    id: 'unauth_credits_401',
    name: `Unauthenticated GET ${detected.credits_path} returns 401`,
    passed: unauthRes.status === 401,
    status_code: unauthRes.status,
    detail:
      unauthRes.status === 404
        ? `HTTP 404 (credits route ${detected.credits_path} is not mounted or disabled at runtime; verify capability flag and router wiring)`
        : `HTTP ${unauthRes.status}`,
  })

  // Step 2: Non-POST GET on checkout -> 405 (guards against 500 TypeError)
  const getCheckoutRes = await fetch(`${baseUrl}${detected.checkout_path}`, { headers: authHeaders })
  steps.push({
    id: 'checkout_get_405',
    name: `GET ${detected.checkout_path} returns 405 (not 500)`,
    passed: getCheckoutRes.status === 405,
    status_code: getCheckoutRes.status,
    detail: `HTTP ${getCheckoutRes.status}`,
  })

  // Step 3: Signed-in free user baseline (= detected welcomeCredits, default 0)
  const expectedWelcomeCredits = detected.expected_welcome_credits
  const before = await readCredits()
  balanceProgression.push(before.available)
  steps.push({
    id: 'free_user_baseline_0',
    name:
      expectedWelcomeCredits > 0
        ? `Signed-in free user starts at ${expectedWelcomeCredits} welcome credits with sandbox topup enabled`
        : 'Signed-in free user starts at 0 credits with sandbox topup enabled',
    passed:
      before.status === 200 &&
      before.available === expectedWelcomeCredits &&
      before.topup_configured === true,
    status_code: before.status,
    detail: `available=${before.available} (expected ${expectedWelcomeCredits}), topup_configured=${String(before.topup_configured)}`,
  })

  // Step 4: Signed Paddle Sandbox subscription.created (+ initial cycle transaction.completed for kit/commerce) -> grants > 0 credits
  const startIso = new Date(Date.now() - 1000).toISOString()
  const endIso = new Date(Date.now() + 31 * 86_400_000).toISOString()
  const stamp = Date.now().toString(36).replace(/[^a-z0-9]/g, '')
  const subId = `sub_01sbx${stamp}`
  const customerId = `ctm_01sbx${stamp}`
  let subTxnId: string | null = null
  const subPayload = JSON.stringify({
    event_id: `evt_01sbxsub${stamp}`,
    event_type: 'subscription.created',
    occurred_at: startIso,
    data: {
      id: subId,
      status: 'active',
      customer_id: customerId,
      custom_data: { app: detected.app_slug, user_id: userId, account_id: userId },
      current_billing_period: { starts_at: startIso, ends_at: endIso },
      first_billed_at: startIso,
      scheduled_change: null,
      items: [{ price: { id: proPrice }, quantity: 1 }],
    },
  })
  const subHook = await fetch(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(subPayload, webhookSecret),
    },
    body: subPayload,
  })
  let afterSub = await readCredits()
  let subStepStatus = subHook.status
  if (
    subHook.status === 200 &&
    afterSub.available === before.available &&
    detected.commerce_mode === 'kit_commerce'
  ) {
    // @aisaaskit/kit/commerce + createCommerceCreditsHooks grants subscription cycle credits
    // on the paired initial `transaction.completed` webhook (real Paddle Billing v2 flow).
    subTxnId = `txn_01sbxsub${stamp}`
    const subTxnPayload = JSON.stringify({
      event_id: `evt_01sbxsubtxn${stamp}`,
      event_type: 'transaction.completed',
      occurred_at: new Date().toISOString(),
      data: {
        id: subTxnId,
        status: 'completed',
        subscription_id: subId,
        customer_id: customerId,
        custom_data: {
          app: detected.app_slug,
          user_id: userId,
          account_id: userId,
          plan: 'pro_monthly',
        },
        items: [{ price: { id: proPrice }, quantity: 1 }],
      },
    })
    const subTxnHook = await fetch(`${baseUrl}${detected.webhook_path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'paddle-signature': signPaddleWebhook(subTxnPayload, webhookSecret),
      },
      body: subTxnPayload,
    })
    subStepStatus = subTxnHook.status
    afterSub = await readCredits()
  }
  balanceProgression.push(afterSub.available)
  const subCredits = afterSub.available - before.available
  steps.push({
    id: 'subscription_created_grant',
    name: 'HMAC-signed subscription.created webhook grants Pro credits',
    passed: subHook.status === 200 && subStepStatus === 200 && subCredits > 0,
    status_code: subStepStatus,
    detail: `webhook HTTP ${subHook.status}${subTxnId ? `+${subStepStatus}` : ''}, balance ${before.available} -> ${afterSub.available} (+${subCredits})`,
  })

  // Step 4b: Post-upgrade quota uplift assertion (mem-5b5d67d074a1)
  steps.push(
    evaluatePostUpgradeQuotaUplift({
      baseline: {
        status: before.status,
        pro: false,
        credits: before.available,
        daily_limit: before.daily_limit,
        unlimited: before.unlimited,
        quota_probe_status: before.quota_probe_status,
        quota_probe_error: before.quota_probe_error,
      },
      afterUpgrade: {
        status: afterSub.status,
        pro: subCredits > 0,
        credits: afterSub.available,
        daily_limit: afterSub.daily_limit,
        unlimited: afterSub.unlimited,
        quota_probe_status: afterSub.quota_probe_status,
        quota_probe_error: afterSub.quota_probe_error,
      },
      billingSuite: 'credits_ledger',
    }),
  )

  // Step 5: Active Pro user can initiate credits_pack checkout (not 409 already_pro)
  const topupRes = await fetch(`${baseUrl}${detected.checkout_path}`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ plan: 'credits_pack' }),
  })
  const topupJson = (await topupRes.json().catch(() => ({}))) as Record<string, unknown>
  steps.push({
    id: 'active_pro_topup_checkout_allowed',
    name: 'Active Pro user POST checkout is not blocked by 401/409 already_pro',
    passed: topupRes.status !== 401 && topupRes.status !== 409 && topupJson.error !== 'already_pro',
    status_code: topupRes.status,
    detail: `HTTP ${topupRes.status}, error=${String(topupJson.error ?? 'none')}`,
  })

  // Step 6: Signed credits_pack transaction.completed -> FIFO permanent bucket added
  const txnId = `txn_01sbxpack${stamp}`
  const packPayload = JSON.stringify({
    event_id: `evt_01sbxpack${stamp}`,
    event_type: 'transaction.completed',
    occurred_at: new Date().toISOString(),
    data: {
      id: txnId,
      status: 'completed',
      customer_id: customerId,
      custom_data: { app: detected.app_slug, user_id: userId, account_id: userId, plan: 'credits_pack' },
      items: [{ price: { id: packPrice }, quantity: 1 }],
    },
  })
  const packHook = await fetch(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(packPayload, webhookSecret),
    },
    body: packPayload,
  })
  const afterPack = await readCredits()
  balanceProgression.push(afterPack.available)
  const packCredits = afterPack.available - afterSub.available
  const subGrantIdx = Array.isArray(afterPack.active_grants)
    ? afterPack.active_grants.findIndex((g) => g?.source === 'subscription')
    : -1
  const topupGrantIdx = Array.isArray(afterPack.active_grants)
    ? afterPack.active_grants.findIndex((g) => g?.source === 'topup')
    : -1
  const fifoOk = subGrantIdx !== -1 && topupGrantIdx !== -1 && subGrantIdx < topupGrantIdx
  steps.push({
    id: 'credits_pack_fifo_grant',
    name: 'HMAC-signed credits_pack webhook appends permanent top-up bucket behind subscription (FIFO)',
    passed: packHook.status === 200 && packCredits > 0 && fifoOk,
    status_code: packHook.status,
    detail: `webhook HTTP ${packHook.status}, +${packCredits} credits (total ${afterPack.available}), fifo=${String(fifoOk)}`,
  })

  // Step 7: Replaying the exact same signed credits_pack webhook is idempotent (no double grant)
  const replayHook = await fetch(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(packPayload, webhookSecret),
    },
    body: packPayload,
  })
  const afterReplay = await readCredits()
  steps.push({
    id: 'credits_pack_webhook_replay_idempotent',
    name: 'Replaying identical signed credits_pack webhook does not double-grant credits',
    passed:
      replayHook.status === 200 &&
      afterReplay.status === 200 &&
      afterPack.available >= 0 &&
      afterReplay.available === afterPack.available,
    status_code: replayHook.status,
    detail: `replay HTTP ${replayHook.status}, balance ${afterPack.available} -> ${afterReplay.available}`,
  })

  // Step 8: Negative-signed 50% partial refund (tests Paddle's signed `-1450`/`-750` format!)
  const negAmount = `-${detected.partial_refund_minor_cents}`
  const partialPayload = JSON.stringify({
    event_id: `evt_01sbxpartial${stamp}`,
    event_type: 'adjustment.updated',
    occurred_at: new Date().toISOString(),
    data: {
      id: `adj_01sbxpartial${stamp}`,
      action: 'refund',
      type: 'partial',
      status: 'approved',
      transaction_id: txnId,
      customer_id: customerId,
      totals: { total: negAmount, currency_code: 'USD' },
      custom_data: { app: detected.app_slug, user_id: userId, account_id: userId, plan: 'credits_pack' },
    },
  })
  const partialHook = await fetch(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(partialPayload, webhookSecret),
    },
    body: partialPayload,
  })
  const afterPartial = await readCredits()
  balanceProgression.push(afterPartial.available)
  const clawedPartial = afterPack.available - afterPartial.available
  steps.push({
    id: 'negative_signed_partial_refund_clawback',
    name: `Negative-signed partial refund (totals.total="${negAmount}") proportionally claws back pack credits`,
    passed: partialHook.status === 200 && clawedPartial > 0 && clawedPartial < packCredits,
    status_code: partialHook.status,
    detail: `webhook HTTP ${partialHook.status}, clawed_back=${clawedPartial} of ${packCredits} (balance ${afterPartial.available})`,
  })

  // Step 9: Full subscription refund revokes sub bucket, preserves remaining pack, 0 leaked reservations
  const fullPayload = JSON.stringify({
    event_id: `evt_01sbxfull${stamp}`,
    event_type: 'adjustment.updated',
    occurred_at: new Date().toISOString(),
    data: {
      id: `adj_01sbxfull${stamp}`,
      action: 'refund',
      type: 'full',
      status: 'approved',
      ...(subTxnId ? { transaction_id: subTxnId } : {}),
      subscription_id: subId,
      customer_id: customerId,
    },
  })
  const fullHook = await fetch(`${baseUrl}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(fullPayload, webhookSecret),
    },
    body: fullPayload,
  })
  const afterFull = await readCredits()
  balanceProgression.push(afterFull.available)
  const expectedRemainingPack = before.available + (packCredits - clawedPartial)
  const leakedReservations = await queryLeakedReservations()
  steps.push({
    id: 'full_subscription_refund_preserves_pack_and_zero_leaked_reservations',
    name: 'Full subscription refund revokes sub credits, keeps unrefunded pack, and leaves 0 leaked reservations',
    passed:
      fullHook.status === 200 &&
      afterFull.available === expectedRemainingPack &&
      leakedReservations === 0,
    status_code: fullHook.status,
    detail: `webhook HTTP ${fullHook.status}, remaining=${afterFull.available} (expected ${expectedRemainingPack}), leaked_reservations=${leakedReservations}`,
  })

  return { steps, balanceProgression, leakedReservations }
}

export interface PaddleSandboxBillingSuiteOptions {
  baseUrl: string
  detected: BillingAutoDetectResult
  authCookie?: string
  plan?: string
  userId?: string
  webhookSecret?: string
  paddleApiKey?: string
  proPrice: string
  packPrice: string
  lifetimePrice: string
  billingPath?: string
  accountPath?: string
  quotaPath?: string
  skipRefund?: boolean
  fetchImpl?: typeof fetch
}

export interface PaddleSandboxBillingSuiteResult {
  steps: BillingStepResult[]
  transaction_id: string | null
  checkout_url: string | null
  user_id: string | null
  paddle_api_verified: boolean
  paddle_refund_mode: 'paddle_api_and_webhook' | 'signed_webhook' | 'skipped'
  balance_progression: number[]
}

function normalizePagePath(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return fallback
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function appendQaQuery(origin: string, path: string): string {
  const url = new URL(path, origin)
  if (!url.searchParams.has('utm_source')) {
    url.searchParams.set('utm_source', 'qa')
  }
  return url.toString()
}

function isHealthyRenderedHtml(status: number, contentType: string | null, html: string): boolean {
  if (status !== 200) return false
  if (contentType && !/text\/html/i.test(contentType) && !/application\/xhtml\+xml/i.test(contentType)) {
    return false
  }
  const trimmed = html.trim()
  if (trimmed.length === 0) return false
  if (/Internal Server Error|Unhandled Runtime Error/i.test(trimmed)) return false
  return true
}

export async function runPaddleSandboxBillingSuite(
  opts: PaddleSandboxBillingSuiteOptions,
): Promise<PaddleSandboxBillingSuiteResult> {
  const fetchFn = opts.fetchImpl ?? fetch
  const targetOrigin = new URL(opts.baseUrl).origin
  const { detected } = opts
  const plan = opts.plan?.trim() || 'pro_monthly'
  const billingPath = normalizePagePath(opts.billingPath, '/billing')
  const accountPath = normalizePagePath(opts.accountPath, '/account')
  const skipRefund = Boolean(opts.skipRefund)

  // Strictly scope X-AISaaS-QA: 1 to the app's own origin; never attach it to Paddle API calls.
  const sameOriginQaHeaders: Record<string, string> = {
    'X-AISaaS-QA': '1',
    origin: targetOrigin,
  }
  const authHeaders: Record<string, string> = {
    ...sameOriginQaHeaders,
    ...(opts.authCookie ? { cookie: opts.authCookie } : {}),
  }

  const steps: BillingStepResult[] = []
  const balanceProgression: number[] = []
  let transactionId: string | null = null
  let checkoutUrl: string | null = null
  let resolvedPriceId: string | null = null
  let paddleApiVerified = false
  let paddleTxnStatus: string | null = null
  let paddleRefundMode: 'paddle_api_and_webhook' | 'signed_webhook' | 'skipped' = skipRefund
    ? 'skipped'
    : 'signed_webhook'

  const readAccountState = async (): Promise<{
    status: number
    pro: boolean
    active_plan: string | null
    subscription_status: string | null
    user_id: string | null
    credits: number
    credits_status: number | null
    daily_limit: number | null
    unlimited: boolean | null
    quota_probe_status: number | null
    quota_probe_error: string | null
  }> => {
    const r = await fetchFn(`${targetOrigin}${detected.account_status_path}`, { headers: authHeaders })
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>
    const sub =
      body.subscription && typeof body.subscription === 'object'
        ? (body.subscription as Record<string, unknown>)
        : null
    const acct =
      body.account && typeof body.account === 'object'
        ? (body.account as Record<string, unknown>)
        : null
    const usr =
      body.user && typeof body.user === 'object'
        ? (body.user as Record<string, unknown>)
        : null
    const proVal = typeof body.pro === 'boolean' ? body.pro : Boolean(acct?.pro ?? usr?.pro)
    const activePlanVal =
      typeof body.active_plan === 'string'
        ? body.active_plan
        : typeof acct?.active_plan === 'string'
          ? acct.active_plan
          : null
    const detectedUserId =
      (typeof acct?.id === 'string' && acct.id) ||
      (typeof usr?.id === 'string' && usr.id) ||
      (typeof body.account_id === 'string' && body.account_id) ||
      (typeof body.user_id === 'string' && body.user_id) ||
      (typeof body.id === 'string' && body.id) ||
      null

    let quotaSignals = extractQuotaSignalsFromBody(body)
    let credits = -1
    let creditsStatus: number | null = null
    if (detected.credits_enabled) {
      const cr = await fetchFn(`${targetOrigin}${detected.credits_path}`, { headers: authHeaders })
      creditsStatus = cr.status
      const cBody = (await cr.json().catch(() => ({}))) as Record<string, unknown>
      if (cr.status === 200) {
        credits = Number(cBody.available ?? cBody.balance ?? -1)
        const cQuota = extractQuotaSignalsFromBody(cBody)
        quotaSignals = {
          daily_limit: cQuota.daily_limit ?? quotaSignals.daily_limit,
          unlimited: cQuota.unlimited ?? quotaSignals.unlimited,
        }
      }
    }

    let quotaProbeStatus: number | null = null
    let quotaProbeError: string | null = null
    if (opts.quotaPath) {
      const qr = await fetchFn(
        `${targetOrigin}${normalizePagePath(opts.quotaPath, opts.quotaPath)}`,
        { headers: authHeaders },
      )
      quotaProbeStatus = qr.status
      const qBody = (await qr.json().catch(() => ({}))) as Record<string, unknown>
      const probeSignals = extractQuotaSignalsFromBody(qBody)
      quotaSignals = {
        daily_limit: probeSignals.daily_limit ?? quotaSignals.daily_limit,
        unlimited: probeSignals.unlimited ?? quotaSignals.unlimited,
      }
      if (typeof qBody.error === 'string') quotaProbeError = qBody.error
      else if (typeof qBody.error_code === 'string') quotaProbeError = qBody.error_code
    }

    return {
      status: r.status,
      pro: proVal,
      active_plan: activePlanVal,
      subscription_status: typeof sub?.status === 'string' ? sub.status : null,
      user_id: detectedUserId,
      credits,
      credits_status: creditsStatus,
      daily_limit: quotaSignals.daily_limit,
      unlimited: quotaSignals.unlimited,
      quota_probe_status: quotaProbeStatus,
      quota_probe_error: quotaProbeError,
    }
  }

  // Step 0: BYO vs Managed & MIT/Roadmap static parity check when applicable
  if (detected.byo_vs_managed_parity?.applicable) {
    steps.push({
      id: 'billing.byo_vs_managed_parity',
      name: 'BYO (0 cr) vs Platform-Managed & MIT/Roadmap billing copy parity',
      passed: detected.byo_vs_managed_parity.passed,
      detail: detected.byo_vs_managed_parity.message,
    })
  }

  // Step 1: Unauthenticated guard -> 401
  const guardPath = detected.credits_enabled ? detected.credits_path : detected.account_status_path
  const unauthRes = await fetchFn(`${targetOrigin}${guardPath}`, {
    headers: { 'X-AISaaS-QA': '1' },
  })
  steps.push({
    id: 'sandbox_unauth_guard',
    name: `Unauthenticated GET ${guardPath} returns 401`,
    passed: unauthRes.status === 401,
    status_code: unauthRes.status,
    detail: `HTTP ${unauthRes.status}`,
  })

  // Step 2: Authenticated baseline + account/user ID resolution
  const baseline = await readAccountState()
  const resolvedUserId = opts.userId?.trim() || baseline.user_id || null
  if (detected.credits_enabled && baseline.credits >= 0) {
    balanceProgression.push(baseline.credits)
  }
  const baselinePassed =
    baseline.status === 200 &&
    Boolean(resolvedUserId) &&
    (!detected.credits_enabled || baseline.credits_status === 200)
  steps.push({
    id: 'sandbox_auth_baseline',
    name: `Authenticated GET ${detected.account_status_path} resolves baseline account state`,
    passed: baselinePassed,
    status_code: baseline.status,
    detail: `HTTP ${baseline.status}, user_id=${resolvedUserId ?? '<missing>'}, pro=${String(baseline.pro)}, active_plan=${String(baseline.active_plan)}${detected.credits_enabled ? `, credits=${baseline.credits}` : ''}`,
  })

  // Step 3: Live checkout session creation (+ optional Paddle Sandbox API transaction verification)
  const checkoutRes = await fetchFn(`${targetOrigin}${detected.checkout_path}`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ plan }),
  })
  const checkoutJson = (await checkoutRes.json().catch(() => ({}))) as Record<string, unknown>
  const nestedData =
    checkoutJson.data && typeof checkoutJson.data === 'object'
      ? (checkoutJson.data as Record<string, unknown>)
      : null
  const rawTxnId =
    checkoutJson.transaction_id ?? checkoutJson.transactionId ?? nestedData?.id ?? null
  transactionId = typeof rawTxnId === 'string' && rawTxnId.trim().length > 0 ? rawTxnId.trim() : null
  const rawCheckoutUrl =
    checkoutJson.checkout_url ?? checkoutJson.url ?? checkoutJson.checkoutUrl ?? null
  checkoutUrl =
    typeof rawCheckoutUrl === 'string' && rawCheckoutUrl.trim().length > 0
      ? rawCheckoutUrl.trim()
      : null
  const isLivePaddleUrl = Boolean(
    checkoutUrl && /^https:\/\/buy\.paddle\.com(?:\/|$)/i.test(checkoutUrl),
  )
  const hasValidTxnOrUrl = Boolean(
    (transactionId && /^txn_[a-zA-Z0-9]+$/.test(transactionId)) || checkoutUrl,
  )

  let paddleApiNote = ''
  if (checkoutRes.status === 200 && transactionId && opts.paddleApiKey) {
    const apiRes = await fetchFn(`${PADDLE_SANDBOX_API_BASE}/transactions/${transactionId}`, {
      headers: {
        Authorization: `Bearer ${opts.paddleApiKey}`,
        Accept: 'application/json',
      },
    })
    const apiJson = (await apiRes.json().catch(() => ({}))) as {
      data?: {
        id?: string
        status?: string
        items?: Array<{ price?: { id?: string } }>
      }
    }
    paddleApiVerified = apiRes.status === 200 && apiJson.data?.id === transactionId
    paddleTxnStatus = typeof apiJson.data?.status === 'string' ? apiJson.data.status : null
    const firstPrice = apiJson.data?.items?.[0]?.price?.id
    if (typeof firstPrice === 'string' && firstPrice.trim().length > 0) {
      resolvedPriceId = firstPrice.trim()
    }
    paddleApiNote = `, paddle_sandbox_api=${apiRes.status} (status=${paddleTxnStatus ?? 'unknown'})`
  }

  const checkoutPassed =
    checkoutRes.status === 200 &&
    !isLivePaddleUrl &&
    hasValidTxnOrUrl &&
    (!opts.paddleApiKey || !transactionId || paddleApiVerified)
  steps.push({
    id: 'sandbox_checkout_session_create',
    name: `POST ${detected.checkout_path} creates a Paddle Sandbox checkout session`,
    passed: checkoutPassed,
    status_code: checkoutRes.status,
    detail: `HTTP ${checkoutRes.status}, plan=${plan}, transaction_id=${transactionId ?? '<none>'}, checkout_url=${checkoutUrl ?? '<none>'}${isLivePaddleUrl ? ' [BLOCKED: live buy.paddle.com URL]' : ''}${paddleApiNote}`,
  })

  // Step 4: Invalid webhook signature -> 401
  const stamp = Date.now().toString(36).replace(/[^a-z0-9]/g, '')
  const badSigPayload = JSON.stringify({
    event_id: `evt_01sbxbadsig${stamp}`,
    event_type: 'transaction.completed',
    occurred_at: new Date().toISOString(),
    data: {
      id: transactionId ?? `txn_01sbxbadsig${stamp}`,
      status: 'completed',
      items: [{ price: { id: opts.proPrice }, quantity: 1 }],
    },
  })
  const badSigRes = await fetchFn(`${targetOrigin}${detected.webhook_path}`, {
    method: 'POST',
    headers: {
      ...sameOriginQaHeaders,
      'content-type': 'application/json',
      'paddle-signature': signPaddleWebhook(badSigPayload, 'wrong_secret'),
    },
    body: badSigPayload,
  })
  steps.push({
    id: 'sandbox_invalid_webhook_sig_401',
    name: `Invalid signature POST ${detected.webhook_path} returns 401`,
    passed: badSigRes.status === 401,
    status_code: badSigRes.status,
    detail: `HTTP ${badSigRes.status}`,
  })

  // Step 5: Signed Paddle Sandbox webhook delivery -> entitlement / credits grant
  const isOneTimePlan = plan === 'lifetime' || plan === 'credits_pack'
  const effectivePriceId =
    resolvedPriceId ||
    (plan === 'lifetime'
      ? opts.lifetimePrice
      : plan === 'credits_pack'
        ? opts.packPrice
        : opts.proPrice)
  const effectiveTxnId = transactionId ?? `txn_01sbx${stamp}`
  const subId = `sub_01sbx${stamp}`
  const customerId = `ctm_01sbx${stamp}`

  if (!opts.webhookSecret) {
    steps.push({
      id: 'sandbox_webhook_entitlement_grant',
      name: 'HMAC-signed Paddle Sandbox webhook grants entitlement/credits',
      passed: false,
      detail:
        'Missing webhook secret (--webhook-secret or PADDLE_WEBHOOK_SECRET / PADDLE_PRO_WEBHOOK_SECRET env) — cannot sign Paddle Sandbox entitlement webhook.',
    })
  } else if (!resolvedUserId) {
    steps.push({
      id: 'sandbox_webhook_entitlement_grant',
      name: 'HMAC-signed Paddle Sandbox webhook grants entitlement/credits',
      passed: false,
      detail: 'Missing target user/account ID from authenticated baseline (pass --user-id or verify --auth-cookie).',
    })
  } else {
    const startIso = new Date(Date.now() - 1000).toISOString()
    const endIso = new Date(Date.now() + 31 * 86_400_000).toISOString()
    let subHookStatus = 200
    if (!isOneTimePlan) {
      const subPayload = JSON.stringify({
        event_id: `evt_01sbxsub${stamp}`,
        event_type: 'subscription.created',
        occurred_at: startIso,
        data: {
          id: subId,
          status: 'active',
          customer_id: customerId,
          custom_data: { app: detected.app_slug, user_id: resolvedUserId, account_id: resolvedUserId, plan },
          current_billing_period: { starts_at: startIso, ends_at: endIso },
          first_billed_at: startIso,
          scheduled_change: null,
          items: [{ price: { id: effectivePriceId }, quantity: 1 }],
        },
      })
      const subRes = await fetchFn(`${targetOrigin}${detected.webhook_path}`, {
        method: 'POST',
        headers: {
          ...sameOriginQaHeaders,
          'content-type': 'application/json',
          'paddle-signature': signPaddleWebhook(subPayload, opts.webhookSecret),
        },
        body: subPayload,
      })
      subHookStatus = subRes.status
    }

    const txnPayload = JSON.stringify({
      event_id: `evt_01sbxtxn${stamp}`,
      event_type: 'transaction.completed',
      occurred_at: new Date().toISOString(),
      data: {
        id: effectiveTxnId,
        status: 'completed',
        ...(isOneTimePlan ? {} : { subscription_id: subId }),
        customer_id: customerId,
        custom_data: { app: detected.app_slug, user_id: resolvedUserId, account_id: resolvedUserId, plan },
        items: [{ price: { id: effectivePriceId }, quantity: 1 }],
      },
    })
    const txnHookRes = await fetchFn(`${targetOrigin}${detected.webhook_path}`, {
      method: 'POST',
      headers: {
        ...sameOriginQaHeaders,
        'content-type': 'application/json',
        'paddle-signature': signPaddleWebhook(txnPayload, opts.webhookSecret),
      },
      body: txnPayload,
    })

    const afterGrant = await readAccountState()
    if (detected.credits_enabled && afterGrant.credits >= 0) {
      balanceProgression.push(afterGrant.credits)
    }

    const creditsGranted =
      detected.credits_enabled && baseline.credits >= 0 && afterGrant.credits > baseline.credits
    const entitlementGranted =
      plan === 'credits_pack'
        ? creditsGranted
        : detected.credits_enabled
          ? creditsGranted || afterGrant.pro === true
          : afterGrant.pro === true
    steps.push({
      id: 'sandbox_webhook_entitlement_grant',
      name: `HMAC-signed Paddle Sandbox webhook grants ${plan} entitlement/credits`,
      passed:
        subHookStatus === 200 &&
        txnHookRes.status === 200 &&
        afterGrant.status === 200 &&
        entitlementGranted,
      status_code: txnHookRes.status,
      detail: `webhook HTTP ${isOneTimePlan ? String(txnHookRes.status) : `${subHookStatus}+${txnHookRes.status}`}, txn=${effectiveTxnId}, pro=${String(afterGrant.pro)}, active_plan=${String(afterGrant.active_plan)}${detected.credits_enabled ? `, credits ${baseline.credits} -> ${afterGrant.credits}` : ''}`,
    })

    // Step 5b: Post-upgrade quota uplift assertion (mem-5b5d67d074a1)
    steps.push(
      evaluatePostUpgradeQuotaUplift({
        baseline,
        afterUpgrade: afterGrant,
        billingSuite: detected.billing_suite,
      }),
    )
  }

  // Step 6: /billing & /account post-grant page verification
  const billingRes = await fetchFn(appendQaQuery(targetOrigin, billingPath), {
    headers: authHeaders,
    redirect: 'manual',
  })
  const billingHtml = await billingRes.text().catch(() => '')
  const accountRes = await fetchFn(appendQaQuery(targetOrigin, accountPath), {
    headers: authHeaders,
    redirect: 'manual',
  })
  const accountHtml = await accountRes.text().catch(() => '')
  const billingOk = isHealthyRenderedHtml(
    billingRes.status,
    billingRes.headers.get('content-type'),
    billingHtml,
  )
  const accountOk = isHealthyRenderedHtml(
    accountRes.status,
    accountRes.headers.get('content-type'),
    accountHtml,
  )
  steps.push({
    id: 'sandbox_post_grant_pages',
    name: `Authenticated ${billingPath} and ${accountPath} render cleanly post-grant`,
    passed: billingOk && accountOk,
    status_code: billingOk ? accountRes.status : billingRes.status,
    detail: `${billingPath}=HTTP ${billingRes.status} (${billingHtml.length}B), ${accountPath}=HTTP ${accountRes.status} (${accountHtml.length}B)`,
  })

  // Step 7: Refund clawback end-to-end (optional Paddle Sandbox Adjustments API + signed refund webhook)
  if (!skipRefund) {
    if (!opts.webhookSecret || !resolvedUserId) {
      steps.push({
        id: 'sandbox_refund_clawback',
        name: 'Full Paddle Sandbox refund revokes entitlement / claws back credits',
        passed: false,
        detail:
          'Skipped refund execution because webhook secret or user_id is missing (pass --webhook-secret and --auth-cookie).',
      })
    } else {
      let paddleAdjNote = ''
      let paddleAdjOk = true
      if (opts.paddleApiKey && transactionId && paddleTxnStatus === 'completed') {
        const adjRes = await fetchFn(`${PADDLE_SANDBOX_API_BASE}/adjustments`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${opts.paddleApiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            action: 'refund',
            type: 'full',
            transaction_id: transactionId,
            reason: 'qa_billing_paddle_sandbox_e2e_verification',
          }),
        })
        paddleRefundMode = 'paddle_api_and_webhook'
        paddleAdjOk = adjRes.status >= 200 && adjRes.status < 300
        paddleAdjNote = `, paddle_adjustments_api=${adjRes.status}`
      }

      const refundPayload = JSON.stringify({
        event_id: `evt_01sbxref${stamp}`,
        event_type: 'adjustment.updated',
        occurred_at: new Date().toISOString(),
        data: {
          id: `adj_01sbxref${stamp}`,
          action: 'refund',
          type: 'full',
          status: 'approved',
          transaction_id: effectiveTxnId,
          ...(isOneTimePlan ? {} : { subscription_id: subId }),
          customer_id: customerId,
          custom_data: { app: detected.app_slug, user_id: resolvedUserId, account_id: resolvedUserId, plan },
        },
      })
      const refundHookRes = await fetchFn(`${targetOrigin}${detected.webhook_path}`, {
        method: 'POST',
        headers: {
          ...sameOriginQaHeaders,
          'content-type': 'application/json',
          'paddle-signature': signPaddleWebhook(refundPayload, opts.webhookSecret),
        },
        body: refundPayload,
      })

      const afterRefund = await readAccountState()
      if (detected.credits_enabled && afterRefund.credits >= 0) {
        balanceProgression.push(afterRefund.credits)
      }

      const postRefundBilling = await fetchFn(appendQaQuery(targetOrigin, billingPath), {
        headers: authHeaders,
        redirect: 'manual',
      })
      const postRefundAccount = await fetchFn(appendQaQuery(targetOrigin, accountPath), {
        headers: authHeaders,
        redirect: 'manual',
      })
      const postRefundPagesOk =
        postRefundBilling.status === 200 && postRefundAccount.status === 200

      const clawedBack =
        plan === 'credits_pack'
          ? detected.credits_enabled && afterRefund.credits <= baseline.credits
          : detected.credits_enabled
            ? afterRefund.credits <= baseline.credits && (baseline.pro || afterRefund.pro === false)
            : afterRefund.pro === false

      steps.push({
        id: 'sandbox_refund_clawback',
        name: 'Full Paddle Sandbox refund revokes entitlement / claws back credits',
        passed:
          paddleAdjOk &&
          refundHookRes.status === 200 &&
          afterRefund.status === 200 &&
          clawedBack &&
          postRefundPagesOk,
        status_code: refundHookRes.status,
        detail: `webhook HTTP ${refundHookRes.status}${paddleAdjNote}, pro=${String(afterRefund.pro)}, active_plan=${String(afterRefund.active_plan)}${detected.credits_enabled ? `, credits=${afterRefund.credits} (baseline ${baseline.credits})` : ''}, pages=${postRefundBilling.status}/${postRefundAccount.status}`,
      })
    }
  }

  return {
    steps,
    transaction_id: transactionId,
    checkout_url: checkoutUrl,
    user_id: resolvedUserId,
    paddle_api_verified: paddleApiVerified,
    paddle_refund_mode: paddleRefundMode,
    balance_progression: balanceProgression,
  }
}

export function registerQaBillingCommands(registry: CommandRegistry): void {
  registry.registerService('project', 'builtin')
  registry.register(
    QA_BILLING_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const paddleSandboxFlag = getBooleanFlag(ctx.flags, 'paddle-sandbox')
      const rawMode = getStringFlag(ctx.flags, 'mode') ?? (paddleSandboxFlag ? 'paddle-sandbox' : 'sandbox')
      const isPaddleSandboxMode = paddleSandboxFlag || rawMode === 'paddle-sandbox'
      const mode = isPaddleSandboxMode ? 'paddle-sandbox' : rawMode
      const proPrice = getStringFlag(ctx.flags, 'pro-price')?.trim() || 'pri_01sbxpro0001'
      const packPrice = getStringFlag(ctx.flags, 'pack-price')?.trim() || 'pri_01sbxpack0001'
      const lifetimePrice = getStringFlag(ctx.flags, 'lifetime-price')?.trim() || 'pri_01sbxlifetime0001'
      const quotaPath = getStringFlag(ctx.flags, 'quota-path')?.trim() || undefined

      const detected = autoDetectBillingConfig(dir, {
        appSlug: getStringFlag(ctx.flags, 'project'),
        cookieName: getStringFlag(ctx.flags, 'cookie-name'),
        creditsPath: getStringFlag(ctx.flags, 'credits-path'),
        checkoutPath: getStringFlag(ctx.flags, 'checkout-path'),
        webhookPath: getStringFlag(ctx.flags, 'webhook-path'),
      })

      const throwCreditsNotWired = (): never => {
        throw new CliExecutionError({
          code: 'QA_BILLING_CREDITS_NOT_WIRED',
          category: 'capability',
          reason: `Credits capability is declared but not wired: ${detected.credits_wiring_missing.join('; ')}`,
          hint: 'Wire the credits route, migration tables, and @aisaaskit/kit/credits integration (see `aisaaskit project add credits` next_steps), or remove `credits` from aisaas.config.ts capabilities to run the entitlement suite.',
          exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
          retryable: false,
          data: {
            mode,
            billing_suite: detected.billing_suite,
            runtime_verified: false,
            credits_wiring_missing: detected.credits_wiring_missing,
            credits_capability: detected.credits_capability,
            detected,
          },
        })
      }

      if (isPaddleSandboxMode) {
        const targetUrl = getStringFlag(ctx.flags, 'url')?.trim() || ''
        const authCookie = getStringFlag(ctx.flags, 'auth-cookie')?.trim() || undefined
        const plan = getStringFlag(ctx.flags, 'plan')?.trim() || 'pro_monthly'
        const userIdOverride = getStringFlag(ctx.flags, 'user-id')?.trim() || undefined
        const billingPath = normalizePagePath(getStringFlag(ctx.flags, 'billing-path'), '/billing')
        const accountPath = normalizePagePath(getStringFlag(ctx.flags, 'account-path'), '/account')
        const skipRefund = getBooleanFlag(ctx.flags, 'skip-refund')
        const webhookSecret =
          getStringFlag(ctx.flags, 'webhook-secret')?.trim() ||
          process.env.PADDLE_WEBHOOK_SECRET?.trim() ||
          process.env.PADDLE_PRO_WEBHOOK_SECRET?.trim() ||
          undefined

        let paddleApiKey =
          getStringFlag(ctx.flags, 'paddle-api-key')?.trim() ||
          process.env.PADDLE_SANDBOX_API_KEY?.trim() ||
          (process.env.PADDLE_API_KEY?.trim().startsWith('pdl_sdbx_')
            ? process.env.PADDLE_API_KEY.trim()
            : undefined)

        if (paddleApiKey && /^pdl_live_/i.test(paddleApiKey)) {
          throw new CliExecutionError({
            code: 'QA_BILLING_LIVE_KEY_FORBIDDEN',
            category: 'validation',
            reason:
              'Refusing to run project qa billing --paddle-sandbox with a live Paddle API key (pdl_live_*). Use a Paddle Sandbox API key (pdl_sdbx_apikey_*).',
            exitCode: EXIT_CODES.INVALID_ARGS,
            retryable: false,
          })
        }

        const plannedSteps = [
          'sandbox_unauth_guard',
          'sandbox_auth_baseline',
          'sandbox_checkout_session_create',
          'sandbox_invalid_webhook_sig_401',
          'sandbox_webhook_entitlement_grant',
          'post_upgrade_quota_uplift',
          'sandbox_post_grant_pages',
          ...(skipRefund ? [] : ['sandbox_refund_clawback']),
        ]

        if (ctx.dryRun) {
          const { evidence, decision_scope } = buildBillingEvidence({
            dir,
            projectId: detected.app_slug,
            env: 'sandbox',
            verificationScope: 'preview',
            runtimeVerified: false,
            targetUrl: targetUrl || undefined,
          })
          return okResult(
            QA_BILLING_SPEC.id,
            {
              dry_run: true,
              preview_only: true,
              passed: false,
              mode,
              billing_suite: detected.billing_suite,
              verification_scope: 'preview' as VerificationScope,
              runtime_verified: false,
              credits_wiring_missing: detected.credits_wiring_missing,
              credits_capability: detected.credits_capability,
              evidence,
              decision_scope,
              url: targetUrl || null,
              plan,
              billing_path: billingPath,
              account_path: accountPath,
              skip_refund: skipRefund,
              has_auth_cookie: Boolean(authCookie),
              has_webhook_secret: Boolean(webhookSecret),
              has_paddle_api_key: Boolean(paddleApiKey),
              detected,
              diagnostics: {
                expected_welcome_credits: detected.expected_welcome_credits,
                pricing_ladder: detected.pricing_ladder,
                byo_vs_managed_parity: detected.byo_vs_managed_parity,
                exhausted_credits_contract: detected.exhausted_credits_contract,
              },
              planned_steps: plannedSteps,
            },
            {
              verdict: 'inconclusive',
              notices: [
                'Dry-run preview only (runtime_verified=false, verification_scope=preview): planned steps were not executed and do not satisfy billing graduation gates.',
                'Same-origin X-AISaaS-QA: 1 header injection is scoped strictly to --url origin (never leaked to sandbox-api.paddle.com or third-party checkout frames).',
                ...detected.credits_wiring_missing.map((m) => `Credits wiring gap: ${m}`),
                ...detected.credits_capability.divergence,
              ],
            },
          )
        }

        if (detected.credits_wiring_missing.length > 0) {
          throwCreditsNotWired()
        }

        if (!targetUrl) {
          throw new CliExecutionError({
            code: 'QA_BILLING_SANDBOX_URL_REQUIRED',
            category: 'validation',
            reason: 'project qa billing --paddle-sandbox requires --url <sandbox-origin> (e.g. https://app-sandbox.example.workers.dev).',
            hint: 'Pass --url https://<sandbox-host> --auth-cookie "<cookie>" --webhook-secret "<pdl_ntfset_*>" (or --dry-run to preview steps).',
            exitCode: EXIT_CODES.INVALID_ARGS,
            retryable: false,
          })
        }

        let parsedTarget: URL
        try {
          parsedTarget = new URL(targetUrl)
        } catch {
          throw new CliExecutionError({
            code: 'QA_BILLING_INVALID_URL',
            category: 'validation',
            reason: `Invalid --url "${targetUrl}". Expected http(s):// origin.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            retryable: false,
          })
        }
        if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
          throw new CliExecutionError({
            code: 'QA_BILLING_INVALID_URL',
            category: 'validation',
            reason: `Unsupported protocol in --url "${targetUrl}". Expected http: or https:.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            retryable: false,
          })
        }

        // Best-effort Console Vault lookup for paddle_sandbox_api_key when not explicitly supplied.
        if (!paddleApiKey) {
          try {
            const vault = await resolveVaultCredentials({
              keys: ['paddle_sandbox_api_key'],
              env: 'production',
            })
            const candidate =
              vault?.credentials?.paddle_sandbox_api_key?.payload?.value ??
              vault?.env_vars?.PADDLE_SANDBOX_API_KEY
            if (typeof candidate === 'string' && candidate.trim().startsWith('pdl_sdbx_')) {
              paddleApiKey = candidate.trim()
            }
          } catch {
            // Optional: continue with signed-webhook verification if vault is offline
          }
        }

        const suiteResult = await runPaddleSandboxBillingSuite({
          baseUrl: parsedTarget.origin,
          detected,
          authCookie,
          plan,
          userId: userIdOverride,
          webhookSecret,
          paddleApiKey,
          proPrice,
          packPrice,
          lifetimePrice,
          billingPath,
          accountPath,
          quotaPath,
          skipRefund,
        })
        const passedCount = suiteResult.steps.filter((s) => s.passed).length
        const allPassed = passedCount === suiteResult.steps.length
        const runtimeCreditsCapability: CreditsCapabilityStatus =
          detected.billing_suite === 'credits_ledger'
            ? {
                ...detected.credits_capability,
                runtime_verified: allPassed,
                state: allPassed ? 'runtime_verified' : detected.credits_capability.state,
              }
            : detected.credits_capability
        const { evidence, decision_scope } = buildBillingEvidence({
          dir,
          projectId: detected.app_slug,
          env: 'sandbox',
          verificationScope: 'payment_sandbox',
          runtimeVerified: allPassed,
          targetUrl: parsedTarget.origin,
        })
        const payload = {
          mode,
          billing_suite: detected.billing_suite,
          preview_only: false,
          verification_scope: 'payment_sandbox' as VerificationScope,
          runtime_verified: allPassed,
          credits_wiring_missing: detected.credits_wiring_missing,
          credits_capability: runtimeCreditsCapability,
          evidence,
          decision_scope,
          app_slug: detected.app_slug,
          url: parsedTarget.origin,
          plan,
          user_id: suiteResult.user_id,
          transaction_id: suiteResult.transaction_id,
          checkout_url: suiteResult.checkout_url,
          paddle_api_verified: suiteResult.paddle_api_verified,
          paddle_refund_mode: suiteResult.paddle_refund_mode,
          detected,
          diagnostics: {
            expected_welcome_credits: detected.expected_welcome_credits,
            pricing_ladder: detected.pricing_ladder,
            exhausted_credits_contract: detected.exhausted_credits_contract,
          },
          passed: allPassed,
          steps_passed: passedCount,
          steps_total: suiteResult.steps.length,
          balance_progression: suiteResult.balance_progression,
          leaked_reservations: 0,
          steps: suiteResult.steps,
        }
        const res = allPassed
          ? okResult(QA_BILLING_SPEC.id, payload, { verdict: 'passed' })
          : gateFailedResult(
              QA_BILLING_SPEC.id,
              payload,
              `Paddle Sandbox live billing E2E failed (${passedCount}/${suiteResult.steps.length} steps passed).`,
              'QA_BILLING_PADDLE_SANDBOX_FAILED',
            )
        persistProjectEvidenceReceipt({
          dir,
          fileName: 'qa-billing-sandbox.json',
          dryRun: ctx.dryRun,
          receipt: {
            ...res.envelope,
            can_proceed: allPassed,
            ...evidence,
          },
        })
        return res
      }

      if (ctx.dryRun) {
        const plannedSteps =
          detected.billing_suite === 'entitlement'
            ? [
                'unauth_account_401',
                'checkout_get_405',
                'free_user_baseline_not_pro',
                'invalid_webhook_sig_401',
                'subscription_entitlement_grant',
                'post_upgrade_quota_uplift',
                'subscription_refund_revocation',
                ...(detected.has_lifetime_plan
                  ? ['lifetime_entitlement_grant', 'lifetime_refund_revocation']
                  : []),
              ]
            : [
                ...(detected.pricing_ladder.applicable ? ['pricing_ladder_monotonic'] : []),
                'unauth_credits_401',
                'checkout_get_405',
                'free_user_baseline_0',
                'subscription_created_grant',
                'post_upgrade_quota_uplift',
                'active_pro_topup_checkout_allowed',
                'credits_pack_fifo_grant',
                'credits_pack_webhook_replay_idempotent',
                'negative_signed_partial_refund_clawback',
                'full_subscription_refund_preserves_pack_and_zero_leaked_reservations',
              ]
        const { evidence, decision_scope } = buildBillingEvidence({
          dir,
          projectId: detected.app_slug,
          env: 'local',
          verificationScope: 'preview',
          runtimeVerified: false,
        })
        return okResult(
          QA_BILLING_SPEC.id,
          {
            dry_run: true,
            preview_only: true,
            passed: false,
            mode,
            billing_suite: detected.billing_suite,
            verification_scope: 'preview' as VerificationScope,
            runtime_verified: false,
            credits_wiring_missing: detected.credits_wiring_missing,
            credits_capability: detected.credits_capability,
            evidence,
            decision_scope,
            detected,
            diagnostics: {
              expected_welcome_credits: detected.expected_welcome_credits,
              pricing_ladder: detected.pricing_ladder,
              exhausted_credits_contract: detected.exhausted_credits_contract,
            },
            planned_steps: plannedSteps,
          },
          {
            verdict: 'inconclusive',
            notices: [
              'Dry-run preview only (runtime_verified=false, verification_scope=preview): planned steps were not executed and do not satisfy billing graduation gates.',
              ...(detected.billing_suite === 'entitlement'
                ? [...detected.credits_capability.divergence]
                : [
                    ...detected.credits_wiring_missing.map((m) => `Credits wiring gap: ${m}`),
                    ...detected.credits_capability.divergence,
                    detected.exhausted_credits_contract.note,
                    ...(detected.pricing_ladder.applicable && !detected.pricing_ladder.passed
                      ? [detected.pricing_ladder.message]
                      : []),
                  ]),
            ],
          },
        )
      }

      if (detected.credits_wiring_missing.length > 0) {
        throwCreditsNotWired()
      }

      if (!detected.wrangler_config || !detected.d1_database_name) {
        throw new CliExecutionError({
          code: 'BILLING_QA_CONFIG_MISSING',
          category: 'capability',
          reason: `Could not locate Wrangler config or D1 binding in "${dir}".`,
          exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
          retryable: false,
        })
      }

      assertWranglerInstalled(dir)
      const persistDir = mkdtempSync(join(tmpdir(), `aisaaskit-billing-sbx-`))
      const port = await getFreePort()
      const baseUrl = `http://127.0.0.1:${port}`
      const userId = 'a'.repeat(32)
      const sessionToken = 'b'.repeat(64)
      let child: ChildProcess | null = null
      const stderrChunks: string[] = []

      try {
        bootstrapLocalD1(dir, detected.wrangler_config, detected.d1_database_name, persistDir)
        seedSyntheticSession(
          dir,
          detected.wrangler_config,
          detected.d1_database_name,
          persistDir,
          userId,
          sessionToken,
        )

        const configAbs = resolve(dir, detected.wrangler_config)
        const configCwd = dirname(configAbs)
        const { cmd, prefixArgs } = resolveWranglerBin(dir)
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          CI: 'true',
          WRANGLER_HIDE_BANNER: 'true',
          WRANGLER_SEND_METRICS: 'false',
        }
        delete env.CLOUDFLARE_API_TOKEN

        let spawnCwd = configCwd
        let spawnArgs: string[]

        if (detected.secondary_web_config && detected.wrangler_config.endsWith('.toml')) {
          // Multi-worker TOML repo (e.g. wrangler.web.toml + wrangler.toml)
          const rawToml = readFileSync(configAbs, 'utf8')
          const patchedToml = rawToml
            .replace(/^(\s*main\s*=\s*)(['"])([^'"]+)\2/m, (_, p, _q, rel) => `${p}${JSON.stringify(resolve(configCwd, rel))}`)
            .replace(/^(\s*migrations_dir\s*=\s*)(['"])([^'"]+)\2/m, (_, p, _q, rel) => `${p}${JSON.stringify(resolve(configCwd, rel))}`)
            .replace(/^(\s*PUBLIC_ORIGIN\s*=\s*)(['"])[^'"]*\2/m, `$1${JSON.stringify(baseUrl)}`)
            .replace(/^(\s*PADDLE_PRO_ENV\s*=\s*)(['"])[^'"]*\2/m, '$1"sandbox"')
            .replace(/^(\s*PADDLE_PRO_PRICE_ID\s*=\s*)(['"])[^'"]*\2/m, `$1${JSON.stringify(proPrice)}`)
            .replace(/^(\s*PADDLE_PRO_CLIENT_TOKEN\s*=\s*)(['"])[^'"]*\2/m, `$1${JSON.stringify(SANDBOX_CLIENT_TOKEN)}`)
            .replace(
              /^\[vars\]\s*$/m,
              `[vars]\nPADDLE_CREDITS_PACK_PRICE_ID = ${JSON.stringify(packPrice)}\nPADDLE_PRO_API_KEY = ${JSON.stringify(SANDBOX_API_KEY)}\nPADDLE_PRO_WEBHOOK_SECRET = ${JSON.stringify(SANDBOX_WEBHOOK_SECRET)}\nQUOTA_HASH_SALT = ${JSON.stringify(SANDBOX_QUOTA_SALT)}\nGOOGLE_CLIENT_ID = "sbx-google-client-id"\nGOOGLE_CLIENT_SECRET = "sbx-google-client-secret"\nAUTH_SECRET = "sbx-auth-secret-0123456789abcdef"`,
            )
          const tmpToml = join(persistDir, 'wrangler.api.sandbox.toml')
          writeFileSync(tmpToml, patchedToml, 'utf8')
          spawnCwd = dir
          spawnArgs = [
            ...prefixArgs,
            'dev', '--local', '--persist-to', persistDir,
            '--port', String(port), '--ip', '127.0.0.1', '--host', `127.0.0.1:${port}`, '--inspector-port', '0',
            '-c', detected.secondary_web_config, '-c', tmpToml,
          ]
        } else {
          spawnArgs = [
            ...prefixArgs,
            'dev', '--local', '--persist-to', persistDir,
            '--port', String(port), '--ip', '127.0.0.1', '--host', `127.0.0.1:${port}`, '--inspector-port', '0',
            '--config', relative(configCwd, configAbs),
            '--var', `PUBLIC_ORIGIN:${baseUrl}`,
            '--var', `QUOTA_HASH_SALT:${SANDBOX_QUOTA_SALT}`,
            '--var', 'PRO_PROVIDER:paddle',
            '--var', 'PRO_CHECKOUT:live',
            '--var', 'PADDLE_PRO_ENV:sandbox',
            '--var', `PADDLE_PRO_PRICE_ID:${proPrice}`,
            '--var', `PADDLE_CREDITS_PACK_PRICE_ID:${packPrice}`,
            '--var', `PADDLE_PRO_CLIENT_TOKEN:${SANDBOX_CLIENT_TOKEN}`,
            '--var', `PADDLE_PRO_API_KEY:${SANDBOX_API_KEY}`,
            '--var', `PADDLE_PRO_WEBHOOK_SECRET:${SANDBOX_WEBHOOK_SECRET}`,
            // Standard @aisaaskit/kit/commerce bindings
            '--var', 'PADDLE_ENV:sandbox',
            '--var', `PADDLE_MONTHLY_PRICE_ID:${proPrice}`,
            '--var', `PADDLE_LIFETIME_PRICE_ID:${lifetimePrice}`,
            '--var', `PADDLE_CLIENT_TOKEN:${SANDBOX_CLIENT_TOKEN}`,
            '--var', `PADDLE_API_KEY:${SANDBOX_API_KEY}`,
            '--var', `PADDLE_WEBHOOK_SECRET:${SANDBOX_WEBHOOK_SECRET}`,
            ...(detected.commerce_mode === 'kit_commerce' ? ['--var', 'ENVIRONMENT:local'] : []),
          ]
        }

        child = spawn(cmd, spawnArgs, { cwd: spawnCwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
        child.stderr?.on('data', (buf: Buffer) => {
          if (stderrChunks.length < 40) stderrChunks.push(buf.toString('utf8'))
        })

        const healthPath = await waitForReady(baseUrl, detected.health_candidates, 35_000)
        const authHeaders: Record<string, string> = {
          cookie: `${detected.cookie_name}=${sessionToken}`,
          origin: baseUrl,
        }

        if (detected.billing_suite === 'entitlement') {
          const entitlementSteps = await runEntitlementBillingSuite({
            baseUrl,
            detected,
            authHeaders,
            userId,
            proPrice,
            lifetimePrice,
            quotaPath,
          })
          const passedCount = entitlementSteps.filter((s) => s.passed).length
          const allPassed = passedCount === entitlementSteps.length
          const { evidence, decision_scope } = buildBillingEvidence({
            dir,
            projectId: detected.app_slug,
            env: 'local',
            verificationScope: 'local_miniflare',
            runtimeVerified: allPassed,
          })
          const payload = {
            mode,
            billing_suite: detected.billing_suite,
            preview_only: false,
            verification_scope: 'local_miniflare' as VerificationScope,
            runtime_verified: allPassed,
            credits_wiring_missing: detected.credits_wiring_missing,
            credits_capability: detected.credits_capability,
            evidence,
            decision_scope,
            app_slug: detected.app_slug,
            health_path: healthPath,
            detected,
            diagnostics: {
              expected_welcome_credits: detected.expected_welcome_credits,
              pricing_ladder: detected.pricing_ladder,
              exhausted_credits_contract: detected.exhausted_credits_contract,
            },
            passed: allPassed,
            steps_passed: passedCount,
            steps_total: entitlementSteps.length,
            balance_progression: [] as number[],
            leaked_reservations: 0,
            steps: entitlementSteps,
          }
          const billingReceiptEnv = ctx.env ?? 'sandbox'
          const res = allPassed
            ? okResult(QA_BILLING_SPEC.id, payload, { verdict: 'passed' })
            : gateFailedResult(
                QA_BILLING_SPEC.id,
                payload,
                `Billing sandbox E2E failed (${passedCount}/${entitlementSteps.length} steps passed).`,
                'QA_BILLING_SANDBOX_FAILED',
              )
          persistProjectEvidenceReceipt({
            dir,
            fileName: `qa-billing-${billingReceiptEnv}.json`,
            dryRun: ctx.dryRun,
            receipt: {
              ...res.envelope,
              can_proceed: allPassed,
              ...evidence,
            },
          })
          return res
        }

        const creditsResult = await runCreditsLedgerBillingSuite({
          baseUrl,
          detected,
          authHeaders,
          userId,
          proPrice,
          packPrice,
          quotaPath,
          webhookSecret: SANDBOX_WEBHOOK_SECRET,
          queryLeakedReservations: () =>
            queryLocalLeakedReservations(
              dir,
              detected.wrangler_config!,
              detected.d1_database_name!,
              persistDir,
            ),
        })
        const { steps, balanceProgression, leakedReservations } = creditsResult
        const passedCount = steps.filter((s) => s.passed).length
        const allPassed = passedCount === steps.length
        const runtimeCreditsCapability: CreditsCapabilityStatus = {
          ...detected.credits_capability,
          runtime_verified: allPassed,
          state: allPassed ? 'runtime_verified' : detected.credits_capability.state,
        }
        const { evidence, decision_scope } = buildBillingEvidence({
          dir,
          projectId: detected.app_slug,
          env: 'local',
          verificationScope: 'local_miniflare',
          runtimeVerified: allPassed,
        })
        const payload = {
          mode,
          billing_suite: detected.billing_suite,
          preview_only: false,
          verification_scope: 'local_miniflare' as VerificationScope,
          runtime_verified: allPassed,
          credits_wiring_missing: detected.credits_wiring_missing,
          credits_capability: runtimeCreditsCapability,
          evidence,
          decision_scope,
          app_slug: detected.app_slug,
          health_path: healthPath,
          detected,
          diagnostics: {
            expected_welcome_credits: detected.expected_welcome_credits,
            pricing_ladder: detected.pricing_ladder,
            exhausted_credits_contract: detected.exhausted_credits_contract,
          },
          passed: allPassed,
          steps_passed: passedCount,
          steps_total: steps.length,
          balance_progression: balanceProgression,
          leaked_reservations: leakedReservations,
          steps,
        }

        const billingReceiptEnv = ctx.env ?? 'sandbox'
        const res = allPassed
          ? okResult(QA_BILLING_SPEC.id, payload, {
              verdict: 'passed',
              notices: [
                ...detected.credits_capability.divergence,
                detected.exhausted_credits_contract.note,
              ],
            })
          : gateFailedResult(
              QA_BILLING_SPEC.id,
              payload,
              `Billing sandbox E2E failed (${passedCount}/${steps.length} steps passed).`,
              'QA_BILLING_SANDBOX_FAILED',
            )
        persistProjectEvidenceReceipt({
          dir,
          fileName: `qa-billing-${billingReceiptEnv}.json`,
          dryRun: ctx.dryRun,
          receipt: {
            ...res.envelope,
            can_proceed: allPassed,
            ...evidence,
          },
        })
        return res
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const stderrTail = stderrChunks.join('').trim().slice(-600)
        throw new CliExecutionError({
          code: 'QA_BILLING_SANDBOX_ERROR',
          category: 'execution',
          reason: stderrTail ? `${msg} — Worker stderr: ${stderrTail}` : msg,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: false,
        })
      } finally {
        if (child && !child.killed) {
          child.kill('SIGTERM')
        }
        rmSync(persistDir, { recursive: true, force: true })
      }
    },
    { service: 'project', owner: 'builtin' },
  )
}
