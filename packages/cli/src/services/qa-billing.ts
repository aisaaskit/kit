import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag } from '../core/argv.js'
import { CliExecutionError, gateFailedResult, okResult } from '../core/envelope.js'
import { resolveAllWranglerConfigPaths, resolveWranglerConfigPath } from '../core/project-paths.js'
import { CommandRegistry } from '../core/registry.js'
import {
  assertWranglerInstalled,
  resolveWranglerBin,
  runWranglerWithAuthFallback,
} from '../core/wrangler.js'
import { inspectWranglerD1Target, resolveProjectMigrationsDir } from './db.js'
import {
  auditPricingLadderMonotonicity,
  classifyExhaustedCreditsResponse,
  detectExhaustedCreditsContract,
  detectWelcomeCreditsFromSource,
  type ExhaustedCreditsContractDiagnostic,
  type PricingLadderAuditResult,
} from './credits-governance.js'

export { classifyExhaustedCreditsResponse }

const SANDBOX_WEBHOOK_SECRET = 'pdl_ntfset_aisaaskit_sandbox_e2e_0123456789'
const SANDBOX_API_KEY = 'pdl_sdbx_apikey_aisaaskit_e2e_verify_route_only'
const SANDBOX_CLIENT_TOKEN = 'test_sandbox_client_token_aisaaskit_012345'
const SANDBOX_QUOTA_SALT = 'aisaaskit-sandbox-e2e-quota-salt-0123456789'

export interface BillingAutoDetectResult {
  app_slug: string
  commerce_mode: 'kit_commerce' | 'legacy'
  session_hash_mode: 'raw_sha256' | 'prefixed_session_sha256'
  wrangler_config: string | null
  secondary_web_config: string | null
  d1_database_name: string | null
  migrations_dir: string | null
  cookie_name: string
  credits_path: string
  checkout_path: string
  webhook_path: string
  pro_status_path: string | null
  health_candidates: string[]
  partial_refund_minor_cents: number
  expected_welcome_credits: number
  pricing_ladder: PricingLadderAuditResult
  exhausted_credits_contract: ExhaustedCreditsContractDiagnostic
}

export interface BillingStepResult {
  id: string
  name: string
  passed: boolean
  status_code?: number
  detail: string
}

function walkSourceTexts(projectDir: string): string {
  const roots = ['worker', 'server', 'src', 'shared'].map((r) => resolve(projectDir, r))
  const chunks: string[] = []
  const exts = new Set(['.ts', '.tsx', '.js', '.mjs'])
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
          chunks.push(readFileSync(full, 'utf8'))
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  for (const r of roots) visit(r, 0)
  return chunks.join('\n')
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

  // Detect routes
  const creditsPath =
    overrides?.creditsPath?.trim() ||
    (srcText.includes('/api/account/credits') && !srcText.includes("'/api/credits'")
      ? '/api/account/credits'
      : '/api/credits')

  const checkoutPath =
    overrides?.checkoutPath?.trim() ||
    (srcText.includes('/api/pro/credits-checkout')
      ? '/api/pro/credits-checkout'
      : srcText.includes('/api/credits/checkout')
        ? '/api/credits/checkout'
        : '/api/billing/checkout')

  const webhookPath =
    overrides?.webhookPath?.trim() ||
    (srcText.includes('/api/paddle/pro-webhook')
      ? '/api/paddle/pro-webhook'
      : srcText.includes('/api/webhooks/paddle')
        ? '/api/webhooks/paddle'
        : '/api/billing/webhook')

  const proStatusPath = srcText.includes('/api/pro') ? '/api/pro' : null

  // Pick a 50% partial refund amount based on detected pack price (default $15 => 750c, $29 => 1450c)
  const packCentsMatch =
    srcText.match(/CREDITS_PACK_PRICE_CENTS\s*=\s*(\d+)/) ??
    srcText.match(/id\s*:\s*['"]credits_pack['"][\s\S]{0,400}?amountCents\s*:\s*(\d+)/)
  const packCents = packCentsMatch ? Number(packCentsMatch[1]) : 1500
  const partialRefundMinorCents = Math.max(100, Math.round(packCents / 2))
  const expectedWelcomeCredits = detectWelcomeCreditsFromSource(srcText)
  const pricingLadder = auditPricingLadderMonotonicity(root)
  const exhaustedCreditsContract = detectExhaustedCreditsContract(srcText)

  return {
    app_slug: appSlug,
    commerce_mode: commerceMode,
    session_hash_mode: sessionHashMode,
    wrangler_config: primary?.relative ?? null,
    secondary_web_config: secondaryWeb,
    d1_database_name: d1.databaseName ?? d1.binding ?? null,
    migrations_dir: migDir ? relative(root, migDir) : null,
    cookie_name: cookieName,
    credits_path: creditsPath,
    checkout_path: checkoutPath,
    webhook_path: webhookPath,
    pro_status_path: proStatusPath,
    health_candidates: ['/healthz', '/health', '/api/health'],
    partial_refund_minor_cents: partialRefundMinorCents,
    expected_welcome_credits: expectedWelcomeCredits,
    pricing_ladder: pricingLadder,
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

  // If repo has a baseline worker/schema.sql (like adpulse-web), apply it first + billing/credits migrations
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

const QA_BILLING_SPEC: CommandSpec = {
  id: 'qa.billing',
  path: ['qa', 'billing'],
  summary:
    'Run an isolated local Miniflare D1 Paddle Sandbox & Credits Ledger E2E suite (auth guard, 405 guard, subscription grant, top-up checkout, FIFO bucket grant, signed negative partial refund clawback, full refund revocation, and reservation leak check)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      mode: {
        type: 'string',
        enum: ['sandbox'],
        default: 'sandbox',
        description: 'Verification mode (currently sandbox Miniflare D1 E2E)',
      },
      'cookie-name': { type: 'string', description: 'Override auto-detected session cookie name' },
      'credits-path': { type: 'string', description: 'Override auto-detected credits endpoint (default auto-detected)' },
      'checkout-path': { type: 'string', description: 'Override auto-detected credits checkout endpoint' },
      'webhook-path': { type: 'string', description: 'Override auto-detected Paddle webhook endpoint' },
      'pro-price': { type: 'string', description: 'Synthetic sandbox Pro price ID (default pri_01sbxpro0001)' },
      'pack-price': { type: 'string', description: 'Synthetic sandbox Credits Pack price ID (default pri_01sbxpack0001)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string' },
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
  ],
  avoidWhen: ['Running against production live Paddle credentials or mutating remote D1'],
  examples: [
    'aisaaskit qa billing --dir /workspace/projects/shopguard --json',
    'aisaaskit qa billing --dir /workspace/projects/adpulse-web --dry-run --json',
  ],
}

export function registerQaBillingCommands(registry: CommandRegistry): void {
  registry.register(
    QA_BILLING_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const mode = getStringFlag(ctx.flags, 'mode') ?? 'sandbox'
      const proPrice = getStringFlag(ctx.flags, 'pro-price')?.trim() || 'pri_01sbxpro0001'
      const packPrice = getStringFlag(ctx.flags, 'pack-price')?.trim() || 'pri_01sbxpack0001'

      const detected = autoDetectBillingConfig(dir, {
        appSlug: getStringFlag(ctx.flags, 'project'),
        cookieName: getStringFlag(ctx.flags, 'cookie-name'),
        creditsPath: getStringFlag(ctx.flags, 'credits-path'),
        checkoutPath: getStringFlag(ctx.flags, 'checkout-path'),
        webhookPath: getStringFlag(ctx.flags, 'webhook-path'),
      })

      if (ctx.dryRun) {
        return okResult(
          QA_BILLING_SPEC.id,
          {
            dry_run: true,
            mode,
            detected,
            diagnostics: {
              expected_welcome_credits: detected.expected_welcome_credits,
              pricing_ladder: detected.pricing_ladder,
              exhausted_credits_contract: detected.exhausted_credits_contract,
            },
            planned_steps: [
              ...(detected.pricing_ladder.applicable ? ['pricing_ladder_monotonic'] : []),
              'unauth_credits_401',
              'checkout_get_405',
              'free_user_baseline_0',
              'subscription_created_grant',
              'active_pro_topup_checkout_allowed',
              'credits_pack_fifo_grant',
              'negative_signed_partial_refund_clawback',
              'full_subscription_refund_preserves_pack_and_zero_leaked_reservations',
            ],
          },
          {
            verdict: 'passed',
            notices: [
              detected.exhausted_credits_contract.note,
              ...(detected.pricing_ladder.applicable && !detected.pricing_ladder.passed
                ? [detected.pricing_ladder.message]
                : []),
            ],
          },
        )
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

        const steps: BillingStepResult[] = []
        const balanceProgression: number[] = []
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
        }> => {
          const r = await fetch(`${baseUrl}${detected.credits_path}`, { headers: authHeaders })
          const body = (await r.json().catch(() => ({}))) as Record<string, unknown>
          return {
            status: r.status,
            available: Number(body.available ?? body.balance ?? -1),
            topup_configured: Boolean(body.topup_configured),
            active_grants: Array.isArray(body.active_grants)
              ? (body.active_grants as Array<{ source?: string; remaining?: number }>)
              : undefined,
          }
        }

        // Step 1: Unauthenticated credits -> 401
        const unauthRes = await fetch(`${baseUrl}${detected.credits_path}`)
        steps.push({
          id: 'unauth_credits_401',
          name: `Unauthenticated GET ${detected.credits_path} returns 401`,
          passed: unauthRes.status === 401,
          status_code: unauthRes.status,
          detail: `HTTP ${unauthRes.status}`,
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
            'paddle-signature': signPaddleWebhook(subPayload, SANDBOX_WEBHOOK_SECRET),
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
              'paddle-signature': signPaddleWebhook(subTxnPayload, SANDBOX_WEBHOOK_SECRET),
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
            'paddle-signature': signPaddleWebhook(packPayload, SANDBOX_WEBHOOK_SECRET),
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

        // Step 7: Negative-signed 50% partial refund (tests Paddle's signed `-1450`/`-750` format!)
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
            'paddle-signature': signPaddleWebhook(partialPayload, SANDBOX_WEBHOOK_SECRET),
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

        // Step 8: Full subscription refund revokes sub bucket, preserves remaining pack, 0 leaked reservations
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
            'paddle-signature': signPaddleWebhook(fullPayload, SANDBOX_WEBHOOK_SECRET),
          },
          body: fullPayload,
        })
        const afterFull = await readCredits()
        balanceProgression.push(afterFull.available)
        const expectedRemainingPack = before.available + (packCredits - clawedPartial)
        const leakedReservations = queryLocalLeakedReservations(
          dir,
          detected.wrangler_config,
          detected.d1_database_name,
          persistDir,
        )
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

        const passedCount = steps.filter((s) => s.passed).length
        const allPassed = passedCount === steps.length
        const payload = {
          mode,
          app_slug: detected.app_slug,
          health_path: healthPath,
          detected,
          diagnostics: {
            expected_welcome_credits: expectedWelcomeCredits,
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

        if (!allPassed) {
          return gateFailedResult(
            QA_BILLING_SPEC.id,
            payload,
            `Billing sandbox E2E failed (${passedCount}/${steps.length} steps passed).`,
            'QA_BILLING_SANDBOX_FAILED',
          )
        }
        return okResult(QA_BILLING_SPEC.id, payload, {
          verdict: 'passed',
          notices: [detected.exhausted_credits_contract.note],
        })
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
    { service: 'qa', owner: 'builtin' },
  )
}
