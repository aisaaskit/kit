import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isSemverRangeStrictlyBelow } from '@aisaaskit/contracts'
import { parseYaml } from '../../../core/yaml.js'
import {
  verifyExtensionCapability,
  verifyMcpServerCapability,
} from '../mcp-extension-capabilities.js'
import type {
  AgentWildcardRoutingCheck,
  CreditsWiringInspection,
  ExtensionArchiveVerificationResult,
} from './types.js'
import {
  collectMigrationSqlText,
  collectServerSourceText,
  stripSourceComments,
} from './shared.js'
import {
  hasPositiveNumericGuardrail,
  hasUnsafeInlineScript,
} from './guardrails.js'

const required: Record<string, Record<string, string[]>> = {
  analytics: {
    'server/index.ts': ['/e', 'tool_generated'],
    'database/migrations/0001_init.sql': ['first_party_events'],
  },
}

interface SemanticJourneyCheck {
  label: string
  pattern: RegExp
}

const businessJourneyChecks: Record<string, SemanticJourneyCheck[]> = {
  auth: [
    {
      label: 'register/signup/oauth',
      pattern:
        /(?:register|sign[-_ ]?up|signup|create[-_ ]?account|google[-_ ]?oauth|\/api\/auth\/google)/i,
    },
    {
      label: 'logout/signout/revoke/session-clear/auth-me/google-oauth',
      pattern:
        /(?:log[-_ ]?out|logout|sign[-_ ]?out|signout|revoke|session[-_ ]?clear|clear[-_ ]?session|auth[-_ ]?me|google[-_ ]?oauth|\/api\/auth\/(?:logout|me|status|google))/i,
    },
    {
      label: 'login/signin/oauth',
      pattern:
        /(?:log[-_ ]?in|login|sign[-_ ]?in|signin|google[-_ ]?oauth|\/api\/auth\/(?:google|callback))/i,
    },
  ],
  billing: [
    {
      label: 'upgrade/checkout/entitlement',
      pattern:
        /(?:upgrade|checkout|entitlement|subscribe|subscription|paddle|\/api\/billing\/(?:checkout|pay))/i,
    },
    {
      label: 'export/entitlement/billing',
      pattern:
        /(?:export|entitlement|checkout|download|subscription|webhook|\/api\/billing\/(?:checkout|pay|webhook))/i,
    },
    {
      label: 'negative/400/401/403/invalid/reject/error/unauth/denied/bad-signature/webhook',
      pattern:
        /(?:negative|\b(?:400|401|403|error)\b|invalid|reject|unauth|denied|forbidden|bad[-_ ]?sig|invalid[-_ ]?sig|webhook)/i,
    },
  ],
}

function hasRuntimeNamedSpecifiers(braceBody: string): boolean {
  const specifiers = braceBody
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (specifiers.length === 0) return false
  return specifiers.some((spec) => !/^type\s+(?!as\b)/.test(spec))
}

/**
 * Returns true if comment-stripped backend source contains a static runtime import or re-export
 * of `@aisaaskit/kit/credits` (or `@aisaas/kit/credits`). Rejects `import type`, `export type`,
 * inline all-type-only named imports/re-exports (`import { type Foo } from ...`), and dynamic `import(...)`.
 */
export function hasRuntimeCreditsModuleBinding(strippedSource: string): boolean {
  if (/(?:^|[;\r\n])[ \t]*import[ \t]+['"]@aisaas(?:kit)?\/kit\/credits['"]/.test(strippedSource)) {
    return true
  }
  const clauseRe =
    /(?:^|[;\r\n])[ \t]*(?:import|export)\s+(?!type\b)(?:(?<star>\*(?:\s+as\s+[\w$]+)?)|(?<def>[\w$]+(?:\s*,\s*(?:\{[^{}]*\}|\*\s+as\s+[\w$]+))?)|\{(?<named>[^{}]*)\})\s+from\s+['"]@aisaas(?:kit)?\/kit\/credits['"]/g
  let match: RegExpExecArray | null
  while ((match = clauseRe.exec(strippedSource)) !== null) {
    if (match.groups?.star || match.groups?.def) return true
    if (match.groups?.named !== undefined && hasRuntimeNamedSpecifiers(match.groups.named)) {
      return true
    }
  }
  return false
}

/**
 * Shared credits static wiring audit used by both `capabilityReport(dir, 'credits')`
 * (`project verify` / `project add credits`) and `autoDetectBillingConfig` (`project qa billing`).
 */
export function inspectCreditsWiring(
  dir: string,
  options?: { creditsPathOverride?: string },
): CreditsWiringInspection {
  const serverText = collectServerSourceText(dir)
  const migText = collectMigrationSqlText(dir)
  const missingMigrationTables: string[] = []
  for (const table of [
    'aisaas_credit_grants',
    'aisaas_credit_reservations',
    'aisaas_credit_ledger',
  ]) {
    if (!migText.includes(table)) {
      missingMigrationTables.push(`database/migrations/*.sql ${table}`)
    }
  }

  const hasRuntimeIntegration =
    hasRuntimeCreditsModuleBinding(serverText) || /\bcreateCommerceCreditsHooks\s*\(/.test(serverText)

  const creditsRouteServerText = serverText.replace(
    /\.startsWith\(\s*['"`]\/api\/(?:account\/)?credits\/?['"`]\s*\)/g,
    '.startsWith(__CREDITS_MIDDLEWARE_PREFIX__)',
  )
  const hasCreditsRoute = /(?:^|[^/\w-])\/api\/credits\/?(?=['"`$\s?,)])/.test(
    creditsRouteServerText,
  )
  const hasAccountCreditsRoute = /(?:^|[^/\w-])\/api\/account\/credits\/?(?=['"`$\s?,)])/.test(
    creditsRouteServerText,
  )
  const overridePath = options?.creditsPathOverride?.trim()
  const creditsPath =
    overridePath ||
    (hasAccountCreditsRoute && !hasCreditsRoute ? '/api/account/credits' : '/api/credits')
  const routeWired =
    Boolean(overridePath) ||
    (creditsPath === '/api/account/credits' ? hasAccountCreditsRoute : hasCreditsRoute)

  const hasExplicitWiring =
    hasRuntimeIntegration ||
    hasCreditsRoute ||
    hasAccountCreditsRoute ||
    serverText.includes('/api/credits/checkout') ||
    serverText.includes('/api/pro/credits-checkout') ||
    /\bCREDITS_PACK_PRICE_CENTS\b/.test(serverText) ||
    /['"]credits_pack['"]/.test(serverText)

  const missing: string[] = [...missingMigrationTables]
  if (!hasRuntimeIntegration) {
    missing.push(
      'server/credits.ts (@aisaaskit/kit/credits runtime import/re-export or createCommerceCreditsHooks)',
    )
  }
  if (!routeWired) {
    missing.push(
      `server/* GET ${creditsPath} route (credits balance route is not wired; register it with getAccountCreditSummary from server/credits.ts or pass --credits-path)`,
    )
  }

  return {
    server_source: serverText,
    credits_path: creditsPath,
    has_migration_tables: missingMigrationTables.length === 0,
    missing_migration_tables: missingMigrationTables,
    has_runtime_integration: hasRuntimeIntegration,
    route_wired: routeWired,
    has_explicit_wiring: hasExplicitWiring,
    missing,
    state: missing.length === 0 ? 'installed' : 'declared',
  }
}

function checkBusinessJourney(dir: string, name: string, missing: string[]): void {
  const journeyChecks = businessJourneyChecks[name]
  if (!journeyChecks) return
  const file = resolve(dir, 'tests/business.mjs')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  for (const check of journeyChecks) {
    if (!check.pattern.test(text)) {
      missing.push(`tests/business.mjs (${check.label})`)
    }
  }
}

export function capabilityReport(dir: string, name: string) {
  if (name === 'auth') {
    const missing: string[] = []
    const serverText = collectServerSourceText(dir)
    const commercePath = resolve(dir, 'server', 'commerce.ts')
    if (existsSync(commercePath)) {
      const indexFile = resolve(dir, 'server', 'index.ts')
      const indexText = existsSync(indexFile) ? readFileSync(indexFile, 'utf8') : ''
      if (!/\bregisterCommerce\s*\(\s*app\b/.test(indexText)) {
        missing.push('server/index.ts registerCommerce(app)')
      }
    }

    const hasKitCommerce =
      serverText.includes('@aisaaskit/kit/commerce') ||
      serverText.includes('@aisaas/kit/commerce')
    const hasGoogleOAuthStart =
      serverText.includes('/api/auth/google') ||
      serverText.includes('google/callback') ||
      hasKitCommerce
    const hasAuthSessionControl =
      serverText.includes('/api/auth/logout') ||
      serverText.includes('/api/auth/me') ||
      serverText.includes('/api/account/me') ||
      /\bsession\b/i.test(serverText) ||
      hasKitCommerce
    const hasGoogleAuth = hasGoogleOAuthStart && hasAuthSessionControl
    const hasLegacyAuth =
      serverText.includes('/api/auth/register') &&
      serverText.includes('/api/auth/login') &&
      serverText.includes('/api/auth/logout')

    if (!hasGoogleAuth && !hasLegacyAuth) {
      missing.push(
        'server/* auth routes (Google OAuth /api/auth/google + logout/me/session, or legacy /api/auth/register + /api/auth/login + /api/auth/logout)',
      )
    }

    const accountsMigPath = resolve(dir, 'database', 'migrations', '0002_accounts.sql')
    const accountsMigText = existsSync(accountsMigPath)
      ? readFileSync(accountsMigPath, 'utf8')
      : collectMigrationSqlText(dir)
    const accountsMigLabel = existsSync(accountsMigPath)
      ? 'database/migrations/0002_accounts.sql'
      : 'database/migrations/*.sql'
    for (const marker of ['accounts', 'sessions']) {
      if (!accountsMigText.includes(marker)) {
        missing.push(`${accountsMigLabel} ${marker}`)
      }
    }

    const indexPageCandidates = [
      resolve(dir, 'web/src/pages/HomePage.tsx'),
      resolve(dir, 'web/src/pages/index.tsx'),
      resolve(dir, 'web/src/pages/index.astro'),
    ]
    const indexPageFile = indexPageCandidates.find((p) => existsSync(p))
    const indexPageText = indexPageFile ? readFileSync(indexPageFile, 'utf8') : ''
    const hasDedicatedAuthUi =
      existsSync(resolve(dir, 'web', 'src', 'pages', 'LoginPage.tsx')) ||
      existsSync(resolve(dir, 'web', 'src', 'pages', 'login.tsx')) ||
      existsSync(resolve(dir, 'src', 'pages', 'LoginPage.tsx')) ||
      existsSync(resolve(dir, 'src', 'pages', 'login.tsx')) ||
      existsSync(resolve(dir, 'web', 'src', 'pages', 'login.astro')) ||
      existsSync(resolve(dir, 'web', 'src', 'pages', 'workspace.astro')) ||
      existsSync(resolve(dir, 'src', 'pages', 'login.astro')) ||
      existsSync(resolve(dir, 'src', 'pages', 'workspace.astro'))
    const hasKitAuthRoutes =
      serverText.includes('@aisaaskit/kit/auth') || hasKitCommerce
    if (!indexPageText.includes('<Workspace') && !hasDedicatedAuthUi && !hasKitAuthRoutes) {
      missing.push(
        'web/src/pages/HomePage.tsx <Workspace (or dedicated LoginPage.tsx or @aisaaskit/kit/auth routes)',
      )
    }

    checkBusinessJourney(dir, 'auth', missing)
    return {
      name,
      state: missing.length === 0 ? 'installed' : 'declared',
      missing,
    }
  }
  if (name === 'billing') {
    const missing: string[] = []
    const serverText = collectServerSourceText(dir)
    const commercePath = resolve(dir, 'server', 'commerce.ts')
    let checkedCommerceCheckout = false
    if (existsSync(commercePath)) {
      const indexFile = resolve(dir, 'server', 'index.ts')
      const indexText = existsSync(indexFile) ? readFileSync(indexFile, 'utf8') : ''
      if (!/\bregisterCommerce\s*\(\s*app\b/.test(indexText)) {
        missing.push('server/index.ts registerCommerce(app)')
      }
      const commerceText = readFileSync(commercePath, 'utf8')
      const usesKitCommerce =
        (commerceText.includes('@aisaaskit/kit/commerce') ||
          commerceText.includes('@aisaas/kit/commerce')) &&
        /\b(?:createCommerce|registerCommerce)\s*\(/.test(commerceText)
      const usesPaddleScaffold =
        commerceText.includes('/api/billing/webhook') ||
        commerceText.includes('/api/billing/pay') ||
        commerceText.includes('verifyPaddleWebhookSignature')
      if (usesKitCommerce) {
        checkedCommerceCheckout = true
      } else if (usesPaddleScaffold) {
        checkedCommerceCheckout = true
        const hasCheckoutRoute =
          serverText.includes('/api/billing/checkout') || serverText.includes('/api/billing/paddle')
        if (!hasCheckoutRoute) {
          missing.push('server/* checkout route (/api/billing/checkout or /api/billing/paddle)')
        }
        const hasWebhookRoute =
          serverText.includes('/api/billing/webhook') || serverText.includes('/api/webhooks/paddle')
        if (!hasWebhookRoute) {
          missing.push('server/* webhook route (/api/billing/webhook or /api/webhooks/paddle)')
        }
      } else if (commerceText.includes('registerCommerce')) {
        checkedCommerceCheckout = true
        missing.push(
          'server/commerce.ts billing routes (delegate to @aisaaskit/kit/commerce or define /api/billing/checkout + /api/billing/webhook)',
        )
      }
    }

    if (!checkedCommerceCheckout) {
      const hasBillingRoute =
        serverText.includes('/api/billing/checkout') ||
        serverText.includes('/api/billing/paddle') ||
        serverText.includes('/api/billing/demo') ||
        serverText.includes('/api/billing/sandbox') ||
        serverText.includes('/api/billing/webhook') ||
        serverText.includes('/api/webhooks/paddle') ||
        serverText.includes('/api/paddle/pro-webhook') ||
        serverText.includes('/api/credits/checkout') ||
        serverText.includes('/api/pro/credits-checkout')
      if (!hasBillingRoute) {
        missing.push(
          'server/* billing route (/api/billing/checkout, /api/credits/checkout, /api/paddle/pro-webhook, or /api/webhooks/paddle)',
        )
      }
    }

    const billingRouteServerText = serverText.replace(
      /\.startsWith\(\s*['"`]\/api\/(?:account\/)?credits\/?['"`]\s*\)/g,
      '.startsWith(__CREDITS_MIDDLEWARE_PREFIX__)',
    )
    const hasEntitlementOrExport =
      serverText.includes('/api/billing/export') ||
      serverText.includes('/api/export') ||
      serverText.includes('/api/archive') ||
      serverText.includes('/api/billing/demo') ||
      serverText.includes('/api/billing/sandbox') ||
      billingRouteServerText.includes('/api/credits') ||
      /\bentitlement/i.test(serverText) ||
      /\b(?:isPro|requirePro|hasPro|account\.pro|\.pro\b|plan_tier|subscription_status|getCreditBalance|reserveCredits)\b/i.test(
        serverText,
      )
    if (!hasEntitlementOrExport) {
      missing.push(
        'server/* entitlement/credits/export capability (/api/credits, /api/export, /api/billing/export, or entitlement check)',
      )
    }

    const commerceMigPath = resolve(dir, 'database', 'migrations', '0003_commerce.sql')
    const commerceMigText = existsSync(commerceMigPath)
      ? readFileSync(commerceMigPath, 'utf8')
      : collectMigrationSqlText(dir)
    const commerceMigLabel = existsSync(commerceMigPath)
      ? 'database/migrations/0003_commerce.sql'
      : 'migrations/*.sql'
    const hasCreditsLedgerTables =
      commerceMigText.includes('aisaas_credit_grants') &&
      commerceMigText.includes('aisaas_credit_reservations') &&
      commerceMigText.includes('aisaas_credit_ledger')
    if (!hasCreditsLedgerTables) {
      for (const marker of ['paddle_orders', 'paddle_events']) {
        if (!commerceMigText.includes(marker)) {
          missing.push(`${commerceMigLabel} ${marker}`)
        }
      }
    }

    checkBusinessJourney(dir, 'billing', missing)
    return {
      name,
      state: missing.length === 0 ? 'installed' : 'declared',
      missing,
    }
  }
  if (name === 'ai') {
    const serverText = collectServerSourceText(dir)
    const missing: string[] = []
    const hasAiIntegration =
      /\b(?:AiRouter|createAiRouter|runFourTierRoute|createAiGateway|registerAiRoutes)\b/.test(
        serverText,
      ) || /['"]@aisaas(?:kit)?\/kit\/ai['"]/.test(serverText)
    if (!hasAiIntegration) {
      missing.push('server/* AiRouter or runFourTierRoute (@aisaaskit/kit/ai integration)')
    }
    return {
      name,
      state: missing.length === 0 ? 'installed' : 'declared',
      missing,
    }
  }
  if (name === 'game') {
    const missing: string[] = []
    if (!existsSync(resolve(dir, 'game.manifest.json')) && !existsSync(resolve(dir, 'public', 'games'))) {
      missing.push('game.manifest.json or public/games')
    }
    return { name, state: missing.length === 0 ? 'installed' : 'declared', missing }
  }
  if (name === 'ml') {
    const missing: string[] = []
    if (!existsSync(resolve(dir, 'ml')) && !existsSync(resolve(dir, 'datasets'))) {
      missing.push('ml/ or datasets/ workspace directory')
    }
    return { name, state: missing.length === 0 ? 'installed' : 'declared', missing }
  }
  if (name === 'extractors') {
    const missing: string[] = []
    const pkgPath = resolve(dir, 'package.json')
    let hasDep = false
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          dependencies?: Record<string, string>
          devDependencies?: Record<string, string>
        }
        hasDep = Boolean(
          pkg.dependencies?.['@aisaaskit/extractors'] ||
            pkg.devDependencies?.['@aisaaskit/extractors'],
        )
      } catch {
        // ignore invalid package.json
      }
    }
    if (!hasDep) {
      missing.push('package.json @aisaaskit/extractors dependency')
    }
    if (
      !existsSync(resolve(dir, 'server', 'routes', 'extractors.ts')) &&
      !existsSync(resolve(dir, 'src', 'routes', 'extractors.ts'))
    ) {
      missing.push('server/routes/extractors.ts or src/routes/extractors.ts')
    }
    return { name, state: missing.length === 0 ? 'installed' : 'declared', missing }
  }
  if (name === 'seo') {
    const missing: string[] = []
    const entryCandidates = [
      'web/src/pages/HomePage.tsx',
      'web/src/pages/index.tsx',
      'web/src/pages/index.astro',
      'src/pages/HomePage.tsx',
      'src/pages/index.tsx',
      'src/pages/index.astro',
    ]
    const entryRel = entryCandidates.find((rel) => existsSync(resolve(dir, rel)))
    const entryText = entryRel ? readFileSync(resolve(dir, entryRel), 'utf8') : ''
    if (!entryRel || !entryText.includes('FaqAccordion')) {
      missing.push(`${entryRel ?? 'web/src/pages/HomePage.tsx'} FaqAccordion`)
    }
    const extraHeadFiles = [
      'index.html',
      'dist/index.html',
      'server/index.ts',
      'web/src/entry-server.tsx',
      'web/src/lib/seo.ts',
      'src/entry-server.tsx',
      'src/lib/seo.ts',
    ]
    const headSources = [
      entryText,
      ...extraHeadFiles.map((rel) => {
        const abs = resolve(dir, rel)
        return existsSync(abs) ? readFileSync(abs, 'utf8') : ''
      }),
    ].join('\n')
    if (!/canonical(?:Url|Path)?|rel=["']canonical["']/.test(headSources)) {
      missing.push('index.html rel="canonical" (or canonicalUrl in entry/entry-server/seo/server)')
    }
    return {
      name,
      state: missing.length === 0 ? 'installed' : 'declared',
      missing,
    }
  }
  if (name === 'analytics') {
    const missing: string[] = []
    const serverText = collectServerSourceText(dir)
    const hasCollectorRoute =
      serverText.includes("'/e'") ||
      serverText.includes('"/e"') ||
      serverText.includes("'/api/events'") ||
      serverText.includes('"/api/events"') ||
      serverText.includes('createCollectHandler') ||
      serverText.includes('registerAnalyticsRoutes')
    if (!hasCollectorRoute) {
      missing.push(
        'server/index.ts analytics collector (/e, /api/events, createCollectHandler, or registerAnalyticsRoutes)',
      )
    }

    const initMigPath = resolve(dir, 'database', 'migrations', '0001_init.sql')
    const migText = existsSync(initMigPath)
      ? readFileSync(initMigPath, 'utf8')
      : collectMigrationSqlText(dir)
    const migLabel = existsSync(initMigPath)
      ? 'database/migrations/0001_init.sql'
      : 'database/migrations/*.sql'
    if (!migText.includes('first_party_events')) {
      missing.push(`${migLabel} first_party_events`)
    }
    return {
      name,
      state: missing.length === 0 ? 'installed' : 'declared',
      missing,
    }
  }
  if (name === 'agent') {
    return verifyAgentCapability(dir)
  }
  if (name === 'credits') {
    const wiring = inspectCreditsWiring(dir)
    return {
      name,
      state: wiring.state,
      missing: wiring.missing,
    }
  }
  if (name === 'email') {
    const missing: string[] = []
    const migText = collectMigrationSqlText(dir)
    if (
      !migText.includes('email_subscribers') &&
      !migText.includes('aisaas_email_subscribers')
    ) {
      missing.push('database/migrations/*.sql email_subscribers')
    }
    const serverText = collectServerSourceText(dir)
    if (
      !serverText.includes('@aisaaskit/kit/email') &&
      !serverText.includes('@aisaas/kit/email') &&
      !existsSync(resolve(dir, 'server', 'email.ts'))
    ) {
      missing.push('server/email.ts (@aisaaskit/kit/email integration)')
    }
    return {
      name,
      state: missing.length === 0 ? 'installed' : 'declared',
      missing,
    }
  }
  if (name === 'mcp-server' || name === 'mcp_server') {
    return verifyMcpServerCapability(dir)
  }
  if (name === 'extension' || name === 'chrome-extension' || name === 'chrome_extension') {
    return verifyExtensionCapability(dir)
  }
  const contract = required[name]
  const missing: string[] = []
  for (const [path, markers] of Object.entries(contract ?? {})) {
    const file = resolve(dir, path)
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    for (const marker of markers)
      if (!text.includes(marker)) missing.push(path + ' ' + marker)
  }
  checkBusinessJourney(dir, name, missing)
  return {
    name,
    state: contract && !missing.length ? 'installed' : 'declared',
    missing,
  }
}

// A read-only runtime probe establishes configuration, not provider authorization.
export async function probeCapabilities(
  url: string,
  project: string,
  env: string,
  names: string[],
): Promise<{
  mode: string
  configured: boolean
  auth?: boolean
  billing?: boolean
  credits?: boolean
}> {
  const base = new URL(url)
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password
  )
    throw Error('Invalid site origin')
  async function get(path: string) {
    const response = await fetch(new URL(path, base), {
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: { 'X-AISaaS-QA': '1' },
    })
    if (!response.ok) throw Error(path + ' HTTP ' + response.status)
    return (await response.json()) as Record<string, unknown>
  }
  const health = await get('/api/health')
  if (health.service !== project || health.env !== env || health.ok !== true)
    throw Error('Project or environment mismatch')

  const wantsAuth = names.includes('auth')
  const wantsBilling = names.includes('billing')
  const wantsCredits = names.includes('credits')

  async function probeCreditsEndpoint(): Promise<boolean> {
    for (const creditsPath of ['/api/credits', '/api/account/credits']) {
      try {
        const creditsRes = await fetch(new URL(creditsPath, base), {
          redirect: 'error',
          signal: AbortSignal.timeout(6000),
          headers: { 'X-AISaaS-QA': '1' },
        })
        const contentType = (creditsRes.headers.get('content-type') ?? '').toLowerCase()
        if (
          contentType.includes('application/json') &&
          (creditsRes.status === 401 || creditsRes.status === 403 || creditsRes.status === 200)
        ) {
          return true
        }
      } catch {
        // Redirect or transport failure on this candidate path; try the next candidate.
      }
    }
    return false
  }

  let credits: boolean | undefined
  if (wantsCredits) {
    credits = await probeCreditsEndpoint()
  }

  if (!wantsAuth && !wantsBilling) {
    return {
      mode: 'public',
      configured: credits ?? true,
      ...(credits !== undefined ? { credits } : {}),
    }
  }

  const state = await get('/api/auth/status')
  const local = env === 'local' && state.local === true
  const auth = !wantsAuth || local || state.google === true
  const billing =
    !wantsBilling ||
    (state.billing === true && (local || state.paddle === true))
  return {
    mode: local ? 'local_demo' : 'provider',
    configured: auth && billing && (credits ?? true),
    ...(wantsAuth ? { auth } : {}),
    ...(wantsAuth || wantsBilling ? { billing } : {}),
    ...(credits !== undefined ? { credits } : {}),
  }
}

export function inspectAgentWildcardRouting(agentSource: string): AgentWildcardRoutingCheck {
  const stripped = stripSourceComments(agentSource)
  const hasWildcardDelegation =
    /['"`]\/api\/agent\/\*['"`]/.test(stripped) ||
    /['"`]\/api\/agent\/:[A-Za-z0-9_]+\*['"`]/.test(stripped) ||
    /\.route\s*\(\s*['"`]\/api\/agent['"`]/.test(stripped) ||
    (/startsWith\s*\(\s*['"`]\/api\/agent\/?['"`]\s*\)/.test(stripped) &&
      /\bhandleRequest\s*\(/.test(stripped))

  const hasRunsEndpoints =
    /['"`]\/api\/agent\/runs\//.test(stripped) ||
    /\/runs\/[^'"`\s]*\/(?:events|cancel)\b/.test(stripped)

  const warning =
    !hasWildcardDelegation && !hasRunsEndpoints
      ? "agent_wildcard_routing: server/agent.ts manually enumerates /api/agent/* routes without wildcard delegation (app.all('/api/agent/*', (c) => handlers.handleRequest(c.req.raw))) and without /api/agent/runs/ endpoints. Add app.all('/api/agent/*', ...) so Protocol v2 P1 /runs/:runId/events, /runs/:runId/cancel, and future SDK endpoints work automatically."
      : null

  return {
    has_wildcard_delegation: hasWildcardDelegation,
    has_runs_endpoints: hasRunsEndpoints,
    warning,
  }
}

function inspectLegacyPreV040KitDeps(dir: string): {
  hasAgentDep: boolean
  isLegacyPreV040Kit: boolean
  kitDeclared: string | null
} {
  const pkgPath = resolve(dir, 'package.json')
  let hasAgentDep = false
  let kitSpecs: string[] = []
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      hasAgentDep = Boolean(
        pkg.dependencies?.['@aisaaskit/agent'] || pkg.devDependencies?.['@aisaaskit/agent'],
      )
      kitSpecs = [
        pkg.dependencies?.['@aisaaskit/kit'],
        pkg.devDependencies?.['@aisaaskit/kit'],
        pkg.dependencies?.['@aisaas/kit'],
        pkg.devDependencies?.['@aisaas/kit'],
      ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    } catch {
      // ignore invalid package.json
    }
  }
  const kitDeclared = kitSpecs[0] ?? null
  const isLegacyPreV040Kit =
    !hasAgentDep &&
    kitSpecs.length > 0 &&
    kitSpecs.every((spec) => isSemverRangeStrictlyBelow(spec, '0.4.0-0'))
  return { hasAgentDep, isLegacyPreV040Kit, kitDeclared }
}

export function verifyAgentCapability(dir: string) {
  const missing: string[] = []
  const warnings: string[] = []
  const sandboxEnabled = isAgentSandboxEnabled(dir)
  const agentServerPath = resolve(dir, 'server', 'agent.ts')
  let routingCheck: AgentWildcardRoutingCheck = {
    has_wildcard_delegation: false,
    has_runs_endpoints: false,
    warning: null,
  }

  const { hasAgentDep, isLegacyPreV040Kit, kitDeclared } = inspectLegacyPreV040KitDeps(dir)

  if (!existsSync(agentServerPath)) {
    if (!hasAgentDep && !isLegacyPreV040Kit) {
      missing.push('package.json @aisaaskit/agent dependency')
    }
    missing.push('server/agent.ts')
  } else {
    const rawAgentSrc = readFileSync(agentServerPath, 'utf8')
    const strippedAgentSrc = stripSourceComments(rawAgentSrc)
    const hasAgentImport =
      /\bfrom\s+['"]@aisaaskit\/agent['"]/.test(strippedAgentSrc) ||
      /\bimport\s*\(\s*['"]@aisaaskit\/agent['"]\s*\)/.test(strippedAgentSrc)
    const hasLegacyAgentImport =
      /\bfrom\s+['"]@aisaas(?:kit)?\/kit\/agent['"]/.test(strippedAgentSrc) ||
      /\bimport\s*\(\s*['"]@aisaas(?:kit)?\/kit\/agent['"]\s*\)/.test(strippedAgentSrc)
    const hasSandboxImport =
      /\bfrom\s+['"]@aisaaskit\/agent\/sandbox['"]/.test(strippedAgentSrc) ||
      /\bimport\s*\(\s*['"]@aisaaskit\/agent\/sandbox['"]\s*\)/.test(strippedAgentSrc)
    const hasLegacySandboxImport =
      /\bfrom\s+['"]@aisaas(?:kit)?\/kit\/sandbox['"]/.test(strippedAgentSrc) ||
      /\bimport\s*\(\s*['"]@aisaas(?:kit)?\/kit\/sandbox['"]\s*\)/.test(strippedAgentSrc)

    const validLegacyPreV040 =
      isLegacyPreV040Kit &&
      hasLegacyAgentImport &&
      !hasAgentImport &&
      (!sandboxEnabled || (hasLegacySandboxImport && !hasSandboxImport))

    if (validLegacyPreV040) {
      warnings.push(
        `Legacy @aisaaskit/kit (${kitDeclared}) agent imports detected in server/agent.ts (@aisaaskit/kit/agent${sandboxEnabled ? ' + @aisaaskit/kit/sandbox' : ''}). These subpaths moved to @aisaaskit/agent in v0.4.0; run \`aisaaskit project upgrade --apply --migrate\` when ready to upgrade.`,
      )
    } else if (isLegacyPreV040Kit && !hasAgentImport && !hasSandboxImport) {
      // Legacy 0.3 app missing one or more legacy 0.3 subpaths: report only what is actually
      // missing on 0.3 (and note v0.4+ migration) instead of falsely claiming @aisaaskit/agent is missing.
      if (!hasLegacyAgentImport) {
        missing.push(
          'server/agent.ts @aisaaskit/kit/agent import (legacy v0.3; or upgrade to @aisaaskit/agent on v0.4+)',
        )
      }
      if (sandboxEnabled && !hasLegacySandboxImport) {
        missing.push(
          'server/agent.ts @aisaaskit/kit/sandbox import (required when agent.sandbox is enabled on legacy v0.3; or upgrade to @aisaaskit/agent/sandbox on v0.4+)',
        )
      }
    } else {
      if (!hasAgentDep) {
        missing.push('package.json @aisaaskit/agent dependency')
      }
      if (!hasAgentImport) {
        missing.push(
          isLegacyPreV040Kit
            ? 'server/agent.ts @aisaaskit/agent import (v0.4+; legacy v0.3 uses @aisaaskit/kit/agent)'
            : 'server/agent.ts @aisaaskit/agent import',
        )
      }
      if (sandboxEnabled && !hasSandboxImport) {
        missing.push(
          isLegacyPreV040Kit
            ? 'server/agent.ts @aisaaskit/agent/sandbox import (required when agent.sandbox is enabled on v0.4+; legacy v0.3 uses @aisaaskit/kit/sandbox)'
            : 'server/agent.ts @aisaaskit/agent/sandbox import (required when agent.sandbox is enabled)',
        )
      }
    }

    if (!hasPositiveNumericGuardrail(strippedAgentSrc, 'maxSteps')) {
      missing.push('server/agent.ts maxSteps guardrail')
    }
    if (!hasPositiveNumericGuardrail(strippedAgentSrc, 'maxCostUsd')) {
      missing.push('server/agent.ts maxCostUsd guardrail')
    }
    routingCheck = inspectAgentWildcardRouting(rawAgentSrc)
  }

  const reactCandidates = [
    { rel: 'web/src/components/AgentChat.tsx', abs: resolve(dir, 'web', 'src', 'components', 'AgentChat.tsx') },
    { rel: 'src/components/AgentChat.tsx', abs: resolve(dir, 'src', 'components', 'AgentChat.tsx') },
    { rel: 'web/src/components/blocks/AgentChat.tsx', abs: resolve(dir, 'web', 'src', 'components', 'blocks', 'AgentChat.tsx') },
    { rel: 'src/components/blocks/AgentChat.tsx', abs: resolve(dir, 'src', 'components', 'blocks', 'AgentChat.tsx') },
  ]
  const foundReact = reactCandidates.find((c) => existsSync(c.abs))
  if (!foundReact) {
    missing.push('web/src/components/AgentChat.tsx')
  } else {
    const raw = readFileSync(foundReact.abs, 'utf8')
    if (hasUnsafeInlineScript(raw)) {
      missing.push(`${foundReact.rel} (inline <script> prohibited by CSP)`)
    }
  }

  const evalSuiteCandidates = ['tests/agent.eval.ts', 'tests/agent.eval.mjs'] as const
  const foundEvalSuite = evalSuiteCandidates.find((rel) => existsSync(resolve(dir, rel))) ?? null
  if (!foundEvalSuite) {
    warnings.push(
      'Missing tests/agent.eval.ts (or tests/agent.eval.mjs). Run `aisaaskit project add agent` to scaffold the agent eval suite and run `aisaaskit console ai eval run --json`.',
    )
  }
  if (routingCheck.warning) {
    warnings.push(routingCheck.warning)
  }

  return {
    name: 'agent' as const,
    mode: sandboxEnabled ? 'sandbox' : 'edge',
    sandbox: sandboxEnabled,
    eval_suite: foundEvalSuite,
    has_eval_suite: Boolean(foundEvalSuite),
    wildcard_routing: routingCheck.has_wildcard_delegation,
    has_runs_routes: routingCheck.has_runs_endpoints,
    ...(routingCheck.warning ? { agent_wildcard_routing: routingCheck.warning } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    state: missing.length === 0 ? 'installed' : 'declared',
    missing,
  }
}

export function isAgentSandboxEnabled(dir: string): boolean {
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      const agentCfg = profile.agent
      if (agentCfg && typeof agentCfg === 'object' && !Array.isArray(agentCfg)) {
        const rec = agentCfg as Record<string, unknown>
        if (rec.sandbox === true || rec.with_sandbox === true || rec.mode === 'sandbox') {
          return true
        }
      }
      if (Array.isArray(profile.capabilities)) {
        const caps = profile.capabilities.map(String)
        if (caps.includes('agent:sandbox')) return true
      }
    } catch {
      // ignore malformed profile.yaml
    }
  }

  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    const strippedCfg = stripSourceComments(readFileSync(configPath, 'utf8'))
    if (
      /\bagent\s*:\s*\{[^}]*\b(?:sandbox\s*:\s*true|withSandbox\s*:\s*true|mode\s*:\s*['"]sandbox['"])/.test(
        strippedCfg,
      )
    ) {
      return true
    }
  }
  return false
}

/**
 * Verifies that a Chrome Extension bundle (either an archive entry path list or an unpacked
 * extension directory) places `manifest.json` directly at the archive root (Chrome Web Store
 * requirement — nested folders like `extension/manifest.json` fail CWS upload).
 */
export function verifyExtensionArchiveRoot(
  entriesOrDir: readonly string[] | string,
): ExtensionArchiveVerificationResult {
  const issues: string[] = []

  if (typeof entriesOrDir === 'string') {
    const absDir = resolve(entriesOrDir)
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
      return {
        ok: false,
        manifest_at_root: false,
        manifest_path: null,
        nested_manifest_paths: [],
        issues: [`Extension directory does not exist: ${absDir}`],
      }
    }
    const relEntries: string[] = []
    const walk = (currentDir: string, prefix: string) => {
      for (const entry of readdirSync(currentDir).sort()) {
        if (entry === '.git' || entry === 'node_modules') continue
        const full = join(currentDir, entry)
        const rel = prefix ? `${prefix}/${entry}` : entry
        if (statSync(full).isDirectory()) {
          walk(full, rel)
        } else {
          relEntries.push(rel)
        }
      }
    }
    walk(absDir, '')
    const baseResult = verifyExtensionArchiveRoot(relEntries)
    if (baseResult.manifest_at_root) {
      try {
        const parsed = JSON.parse(readFileSync(join(absDir, 'manifest.json'), 'utf8')) as {
          manifest_version?: unknown
          name?: unknown
          version?: unknown
        }
        const mv = typeof parsed.manifest_version === 'number' ? parsed.manifest_version : undefined
        const extraIssues = [...baseResult.issues]
        if (mv !== 3) {
          extraIssues.push(`Expected manifest_version: 3, got ${String(parsed.manifest_version)}`)
        }
        if (typeof parsed.name !== 'string' || !parsed.name.trim()) {
          extraIssues.push('manifest.json missing non-empty "name"')
        }
        if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
          extraIssues.push('manifest.json missing non-empty "version"')
        }
        return {
          ...baseResult,
          manifest_version: mv,
          ok: extraIssues.length === 0,
          issues: extraIssues,
        }
      } catch (err) {
        return {
          ...baseResult,
          ok: false,
          issues: [
            ...baseResult.issues,
            `Invalid JSON in manifest.json: ${err instanceof Error ? err.message : String(err)}`,
          ],
        }
      }
    }
    return baseResult
  }

  const normalized = entriesOrDir
    .map((e) => e.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''))
    .filter(Boolean)
  const manifestAtRoot = normalized.includes('manifest.json')
  const nestedManifests = normalized.filter(
    (entry) => entry !== 'manifest.json' && /(?:^|\/)manifest\.json$/.test(entry),
  )

  if (!manifestAtRoot) {
    if (nestedManifests.length > 0) {
      issues.push(
        `manifest.json must sit at the archive root, not nested under "${nestedManifests[0]}" (zip from inside extension/ so manifest.json is at root).`,
      )
    } else {
      issues.push('manifest.json is missing from extension archive.')
    }
  }

  return {
    ok: issues.length === 0,
    manifest_at_root: manifestAtRoot,
    manifest_path: manifestAtRoot ? 'manifest.json' : (nestedManifests[0] ?? null),
    nested_manifest_paths: nestedManifests,
    issues,
  }
}
