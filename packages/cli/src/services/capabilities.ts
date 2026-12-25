import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { parseYaml, stringifyYaml } from '../core/yaml.js'
import { CLI_VERSION } from '../core/constants.js'
import { CliExecutionError } from '../core/envelope.js'
import { stripJsCommentsPreservingLines } from '../core/js-lexer.js'
import { resolveWranglerConfigPath } from '../core/project-paths.js'
import {
  renderAgentChatTsxSource,
  renderCopilotPageTsxSource,
} from './agent-chat-react.js'
import {
  addExtensionCapability,
  addMcpServerCapability,
  verifyExtensionCapability,
  verifyMcpServerCapability,
  type AddExtensionCapabilityOptions,
  type AddExtensionCapabilityResult,
  type AddMcpServerCapabilityOptions,
  type AddMcpServerCapabilityResult,
} from './mcp-extension-capabilities.js'

export {
  addExtensionCapability,
  addMcpServerCapability,
  verifyExtensionCapability,
  verifyMcpServerCapability,
  type AddExtensionCapabilityOptions,
  type AddExtensionCapabilityResult,
  type AddMcpServerCapabilityOptions,
  type AddMcpServerCapabilityResult,
}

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

function collectServerSourceText(dir: string): string {
  const chunks: string[] = []
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const entry of readdirSync(d)) {
      if (entry === 'node_modules' || entry === 'public' || entry === 'migrations' || entry === 'dist') continue
      const full = join(d, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (/\.(ts|js|mjs)$/.test(entry)) chunks.push(readFileSync(full, 'utf8'))
    }
  }
  walk(resolve(dir, 'server'))
  walk(resolve(dir, 'worker'))
  return chunks.join('\n')
}

function collectMigrationSqlText(dir: string): string {
  const candidates = [
    resolve(dir, 'database', 'migrations'),
    resolve(dir, 'migrations'),
    resolve(dir, 'worker', 'migrations'),
  ]
  const chunks: string[] = []
  for (const migDir of candidates) {
    if (!existsSync(migDir)) continue
    for (const entry of readdirSync(migDir).sort()) {
      const full = join(migDir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isFile() && entry.endsWith('.sql')) {
        chunks.push(readFileSync(full, 'utf8'))
      }
    }
  }
  return chunks.join('\n')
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

    const hasEntitlementOrExport =
      serverText.includes('/api/billing/export') ||
      serverText.includes('/api/export') ||
      serverText.includes('/api/archive') ||
      serverText.includes('/api/billing/demo') ||
      serverText.includes('/api/billing/sandbox') ||
      serverText.includes('/api/credits') ||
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
    const missing: string[] = []
    const migText = collectMigrationSqlText(dir)
    for (const table of [
      'aisaas_credit_grants',
      'aisaas_credit_reservations',
      'aisaas_credit_ledger',
    ]) {
      if (!migText.includes(table)) {
        missing.push(`database/migrations/*.sql ${table}`)
      }
    }
    const serverText = collectServerSourceText(dir)
    if (
      !serverText.includes('@aisaaskit/kit/credits') &&
      !serverText.includes('@aisaas/kit/credits') &&
      !existsSync(resolve(dir, 'server', 'credits.ts'))
    ) {
      missing.push('server/credits.ts (@aisaaskit/kit/credits integration)')
    }
    return {
      name,
      state: missing.length === 0 ? 'installed' : 'declared',
      missing,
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

// Only the canonical snapshot owns the current graph digest. Preserve plugin pins.
export function syncGraphLock(dir: string, digest: string): boolean {
  const file = resolve(dir, 'aisaas.lock')
  if (!existsSync(file)) return false
  const lock = parseYaml(readFileSync(file, 'utf8'))
  if (
    !lock.template ||
    lock.graph_digest === undefined ||
    lock.graph_digest === null ||
    String(lock.graph_digest) === digest
  ) {
    return false
  }
  lock.graph_digest = digest
  lock.cli_version = CLI_VERSION
  lock.integrity = createHash('sha256')
    .update([CLI_VERSION, lock.template, digest].join(':'))
    .digest('hex')
  writeFileSync(file, stringifyYaml(lock) + '\n')
  return true
}

// A read-only runtime probe establishes configuration, not provider authorization.
export async function probeCapabilities(
  url: string,
  project: string,
  env: string,
  names: string[],
) {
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
  if (!names.includes('auth')) return { mode: 'public', configured: true }
  const state = await get('/api/auth/status')
  const local = env === 'local' && state.local === true
  const auth = local || state.google === true
  const billing =
    !names.includes('billing') ||
    (state.billing === true && (local || state.paddle === true))
  return {
    mode: local ? 'local_demo' : 'provider',
    configured: auth && billing,
    auth,
    billing,
  }
}

function stripSourceComments(content: string): string {
  return stripJsCommentsPreservingLines(content)
}

export interface AgentWildcardRoutingCheck {
  has_wildcard_delegation: boolean
  has_runs_endpoints: boolean
  warning: string | null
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

  if (!existsSync(agentServerPath)) {
    missing.push('server/agent.ts')
  } else {
    const rawAgentSrc = readFileSync(agentServerPath, 'utf8')
    const strippedAgentSrc = stripSourceComments(rawAgentSrc)
    const hasKitAgentImport =
      /\bfrom\s+['"]@aisaas(?:kit)?\/kit\/agent['"]/.test(strippedAgentSrc) ||
      /\bimport\s*\(\s*['"]@aisaas(?:kit)?\/kit\/agent['"]\s*\)/.test(strippedAgentSrc)
    if (!hasKitAgentImport) {
      missing.push('server/agent.ts @aisaaskit/kit/agent import')
    }
    if (!hasPositiveNumericGuardrail(strippedAgentSrc, 'maxSteps')) {
      missing.push('server/agent.ts maxSteps guardrail')
    }
    if (!hasPositiveNumericGuardrail(strippedAgentSrc, 'maxCostUsd')) {
      missing.push('server/agent.ts maxCostUsd guardrail')
    }
    if (sandboxEnabled) {
      const hasKitSandboxImport =
        /\bfrom\s+['"]@aisaas(?:kit)?\/kit\/sandbox['"]/.test(strippedAgentSrc) ||
        /\bimport\s*\(\s*['"]@aisaas(?:kit)?\/kit\/sandbox['"]\s*\)/.test(strippedAgentSrc)
      if (!hasKitSandboxImport) {
        missing.push(
          'server/agent.ts @aisaaskit/kit/sandbox import (required when agent.sandbox is enabled)',
        )
      }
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
      'Missing tests/agent.eval.ts (or tests/agent.eval.mjs). Run `aisaaskit project add agent` to scaffold the agent eval suite and run `aisaaskit ai eval run --json`.',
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

const NUMERIC_LITERAL_RE =
  /^[+-]?(?:(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|0[xX][0-9a-fA-F_]+)$/
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/
const MEMBER_CHAIN_RE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/
const INVALID_GUARDRAIL_LITERALS = new Set([
  'Infinity',
  '+Infinity',
  '-Infinity',
  'Number.POSITIVE_INFINITY',
  'Number.NEGATIVE_INFINITY',
  'NaN',
  'Number.NaN',
  'null',
  'undefined',
  'true',
  'false',
])

function skipStringLiteral(src: string, start: number): number {
  const quote = src[start]
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) {
      return i + 1
    }
    i += 1
  }
  return src.length
}

function isContinuationLineStart(rest: string): boolean {
  const trimmed = rest.replace(/^[ \t]+/, '')
  return (
    trimmed.startsWith('?') ||
    trimmed.startsWith(':') ||
    trimmed.startsWith('.') ||
    trimmed.startsWith('||') ||
    trimmed.startsWith('&&') ||
    trimmed.startsWith('+') ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/')
  )
}

function endsWithContinuationOperator(exprSoFar: string): boolean {
  const trimmed = exprSoFar.trimEnd()
  if (!trimmed) return false
  return /[?:+\-*/.(|&]$/.test(trimmed)
}

function extractBalancedExpression(
  src: string,
  startIdx: number,
  stopOnComma = true,
): string {
  let i = startIdx
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1

  const begin = i
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let out = ''

  while (i < src.length) {
    const ch = src[i]!
    const next = src[i + 1]

    if (ch === '\'' || ch === '"' || ch === '`') {
      const end = skipStringLiteral(src, i)
      out += src.slice(i, end)
      i = end
      continue
    }

    if (ch === '/' && next === '/') {
      const nl = src.indexOf('\n', i)
      if (nl === -1) break
      i = nl
      continue
    }

    if (ch === '(') {
      parenDepth += 1
      out += ch
      i += 1
      continue
    }
    if (ch === ')') {
      if (parenDepth === 0) break
      parenDepth -= 1
      out += ch
      i += 1
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      out += ch
      i += 1
      continue
    }
    if (ch === ']') {
      if (bracketDepth === 0) break
      bracketDepth -= 1
      out += ch
      i += 1
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      out += ch
      i += 1
      continue
    }
    if (ch === '}') {
      if (braceDepth === 0) break
      braceDepth -= 1
      out += ch
      i += 1
      continue
    }

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === ';' || (stopOnComma && ch === ',')) {
        break
      }
      if (ch === '\n' || ch === '\r') {
        const afterNl = ch === '\r' && next === '\n' ? i + 2 : i + 1
        if (
          out.trim().length > 0 &&
          !endsWithContinuationOperator(out) &&
          !isContinuationLineStart(src.slice(afterNl))
        ) {
          break
        }
        out += ' '
        i = afterNl
        continue
      }
    }

    out += ch
    i += 1
  }

  return (i > begin ? out : '').trim()
}

function stripOuterAssertionsAndParens(raw: string): string {
  let expr = raw.trim()
  let changed = true
  while (changed && expr.length > 0) {
    changed = false
    // Strip trailing TypeScript type assertions (`as const`, `as number`, `satisfies number`) and `!`
    const strippedAssertion = expr
      .replace(/\s+(?:as|satisfies)\s+(?:const|number|readonly\s+[\w.<>,\s]+)\s*$/, '')
      .replace(/!+\s*$/, '')
      .trim()
    if (strippedAssertion !== expr) {
      expr = strippedAssertion
      changed = true
    }

    // Unwrap matching outer parentheses `(...)`
    if (expr.startsWith('(') && expr.endsWith(')')) {
      let depth = 0
      let wrapsWhole = true
      for (let i = 0; i < expr.length; i += 1) {
        const ch = expr[i]!
        if (ch === '\'' || ch === '"' || ch === '`') {
          i = skipStringLiteral(expr, i) - 1
          continue
        }
        if (ch === '(') depth += 1
        else if (ch === ')') {
          depth -= 1
          if (depth === 0 && i < expr.length - 1) {
            wrapsWhole = false
            break
          }
        }
      }
      if (wrapsWhole && depth === 0) {
        expr = expr.slice(1, -1).trim()
        changed = true
      }
    }
  }
  return expr
}

function extractLocalBindings(strippedContent: string): Map<string, string[]> {
  const bindings = new Map<string, string[]>()
  const declRe =
    /(?:^|[;\n])[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=;\n]+)?\s*=(?![=>])/g
  for (const m of strippedContent.matchAll(declRe)) {
    const name = m[1]
    if (!name || m.index === undefined) continue
    const rhsStart = m.index + m[0].length
    const rhs = extractBalancedExpression(strippedContent, rhsStart, false)
    if (!rhs) continue
    const existing = bindings.get(name)
    if (existing) existing.push(rhs)
    else bindings.set(name, [rhs])
  }
  return bindings
}

function extractObjectLiteralProperty(rawObjExpr: string, propKey: string): string | null {
  const cleaned = stripOuterAssertionsAndParens(rawObjExpr)
  if (!cleaned.startsWith('{') || !cleaned.endsWith('}')) return null
  const body = cleaned.slice(1, -1)
  let i = 0
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0

  while (i < body.length) {
    const ch = body[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(body, i)
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const rest = body.slice(i)
      const prevChar = i > 0 ? body[i - 1]! : ''
      if (!/[\w$]/.test(prevChar)) {
        const keyRe = new RegExp(`^(?:['"]${propKey}['"]|${propKey})\\s*:\\s*`)
        const hit = keyRe.exec(rest)
        if (hit) {
          return extractBalancedExpression(body, i + hit[0].length, true)
        }
      }
    }
    i += 1
  }
  return null
}

function splitTopLevelTernary(expr: string): { thenExpr: string; elseExpr: string } | null {
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let qIdx = -1
  let nestedTernaries = 0

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(expr, i) - 1
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const prev = i > 0 ? expr[i - 1] : ''
      const next = i + 1 < expr.length ? expr[i + 1] : ''
      const isTernaryQ = ch === '?' && prev !== '?' && next !== '?' && next !== '.'
      if (isTernaryQ) {
        if (qIdx === -1) qIdx = i
        else nestedTernaries += 1
      } else if (ch === ':' && qIdx !== -1) {
        if (nestedTernaries === 0) {
          return {
            thenExpr: expr.slice(qIdx + 1, i).trim(),
            elseExpr: expr.slice(i + 1).trim(),
          }
        }
        nestedTernaries -= 1
      }
    }
  }
  return null
}

function splitTopLevelOperator(
  expr: string,
  operators: readonly string[],
): { left: string; op: string; right: string } | null {
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let found: { index: number; op: string } | null = null

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(expr, i) - 1
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      for (const op of operators) {
        if (expr.startsWith(op, i)) {
          // For single-char +/-, skip unary leading sign or scientific notation exponent `1e-2`
          if ((op === '+' || op === '-') && i === 0) continue
          if (
            (op === '+' || op === '-') &&
            i > 0 &&
            /[eE]$/.test(expr.slice(0, i)) &&
            /\d/.test(expr[i - 2] ?? '')
          ) {
            continue
          }
          if ((op === '+' || op === '-') && /[+\-*/(&|?:,\s]$/.test(expr.slice(0, i).trimEnd().slice(-1))) {
            // Unary sign after another operator
            const beforeTrimmed = expr.slice(0, i).trimEnd()
            const lastBefore = beforeTrimmed[beforeTrimmed.length - 1] ?? ''
            if (/[+\-*/(&|?:,]/.test(lastBefore)) continue
          }
          found = { index: i, op }
          i += op.length - 1
          break
        }
      }
    }
  }

  if (!found) return null
  return {
    left: expr.slice(0, found.index).trim(),
    op: found.op,
    right: expr.slice(found.index + found.op.length).trim(),
  }
}

function splitTopLevelArgs(argsStr: string): string[] {
  const args: string[] = []
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let start = 0

  for (let i = 0; i < argsStr.length; i += 1) {
    const ch = argsStr[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(argsStr, i) - 1
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const part = argsStr.slice(start, i).trim()
      if (part) args.push(part)
      start = i + 1
    }
  }
  const tail = argsStr.slice(start).trim()
  if (tail) args.push(tail)
  return args
}

function parseNumericLiteral(expr: string): number | null {
  if (!NUMERIC_LITERAL_RE.test(expr)) return null
  const num = Number(expr.replace(/_/g, ''))
  return Number.isNaN(num) ? null : num
}

function isStringLiteral(expr: string): boolean {
  if (expr.length < 2) return false
  const quote = expr[0]
  if (quote !== '\'' && quote !== '"' && quote !== '`') return false
  return skipStringLiteral(expr, 0) === expr.length
}

function isTypeScriptTypeAnnotation(rawExpr: string): boolean {
  const expr = rawExpr.trim()
  return /^(?:readonly\s+)?number(?:\s*\|\s*(?:undefined|null))*$/.test(expr)
}

function evaluateGuardrailExpression(
  rawExpr: string,
  bindings: Map<string, string[]>,
  visited: Set<string>,
): 'valid' | 'invalid' {
  const expr = stripOuterAssertionsAndParens(rawExpr)
  if (!expr) return 'invalid'

  // Reject explicit invalid sentinels, strings, booleans, nullish, void, objects, arrays, functions
  if (INVALID_GUARDRAIL_LITERALS.has(expr)) return 'invalid'
  if (/^void\b/.test(expr)) return 'invalid'
  if (isStringLiteral(expr)) return 'invalid'
  if (
    expr.startsWith('{') ||
    expr.startsWith('[') ||
    expr.startsWith('function') ||
    /=>/.test(expr)
  ) {
    return 'invalid'
  }

  // Numeric literal (including unary +/-, underscores, decimals, hex, scientific notation)
  const literalNum = parseNumericLiteral(expr)
  if (literalNum !== null) {
    return Number.isFinite(literalNum) && literalNum > 0 ? 'valid' : 'invalid'
  }

  // Ternary expression: BOTH branches must be valid
  const ternary = splitTopLevelTernary(expr)
  if (ternary) {
    return evaluateGuardrailExpression(ternary.thenExpr, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(ternary.elseExpr, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }

  // Nullish coalescing or logical OR: neither side may be an invalid sentinel/non-positive literal
  const fallbackSplit = splitTopLevelOperator(expr, ['??', '||'])
  if (fallbackSplit) {
    return evaluateGuardrailExpression(fallbackSplit.left, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(fallbackSplit.right, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }

  // Binary arithmetic (+, -, *, /): compute if both sides are numeric literals, else validate operands
  const addSub = splitTopLevelOperator(expr, ['+', '-'])
  if (addSub) {
    const lNum = parseNumericLiteral(stripOuterAssertionsAndParens(addSub.left))
    const rNum = parseNumericLiteral(stripOuterAssertionsAndParens(addSub.right))
    if (lNum !== null && rNum !== null) {
      const result = addSub.op === '+' ? lNum + rNum : lNum - rNum
      return Number.isFinite(result) && result > 0 ? 'valid' : 'invalid'
    }
    return evaluateGuardrailExpression(addSub.left, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(addSub.right, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }
  const mulDiv = splitTopLevelOperator(expr, ['*', '/'])
  if (mulDiv) {
    const lNum = parseNumericLiteral(stripOuterAssertionsAndParens(mulDiv.left))
    const rNum = parseNumericLiteral(stripOuterAssertionsAndParens(mulDiv.right))
    if (lNum !== null && rNum !== null) {
      const result = mulDiv.op === '*' ? lNum * rNum : lNum / rNum
      return Number.isFinite(result) && result > 0 ? 'valid' : 'invalid'
    }
    return evaluateGuardrailExpression(mulDiv.left, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(mulDiv.right, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }

  // Unary negation of any non-literal expression (e.g. `-limit`, `-MAX_STEPS`)
  if (expr.startsWith('-')) {
    return 'invalid'
  }
  if (expr.startsWith('+')) {
    return evaluateGuardrailExpression(expr.slice(1), bindings, visited)
  }

  // Function or method call: e.g. `Math.min(10, limit)`, `Math.max(1, steps)`, `Number(...)`, `resolveCap()`
  const callMatch = /^([A-Za-z_$][\w$.?]*)\s*\(([\s\S]*)\)$/.exec(expr)
  if (callMatch) {
    const callee = callMatch[1]!
    const openIdx = expr.indexOf('(')
    // Verify the opening `(` actually matches the final `)`
    let depth = 0
    let matchesEnd = true
    for (let i = openIdx; i < expr.length; i += 1) {
      const ch = expr[i]!
      if (ch === '\'' || ch === '"' || ch === '`') {
        i = skipStringLiteral(expr, i) - 1
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0 && i < expr.length - 1) {
          matchesEnd = false
          break
        }
      }
    }
    if (matchesEnd && depth === 0) {
      const args = splitTopLevelArgs(callMatch[2] ?? '')
      if (callee === 'Math.min') {
        if (args.length === 0) return 'invalid'
        return args.every((arg) => evaluateGuardrailExpression(arg, bindings, visited) === 'valid')
          ? 'valid'
          : 'invalid'
      }
      if (callee === 'Math.max') {
        if (args.length === 0) return 'invalid'
        let hasPositive = false
        for (const arg of args) {
          const cleanedArg = stripOuterAssertionsAndParens(arg)
          if (
            cleanedArg === 'Infinity' ||
            cleanedArg === '+Infinity' ||
            cleanedArg === 'Number.POSITIVE_INFINITY' ||
            cleanedArg === 'NaN' ||
            cleanedArg === 'Number.NaN'
          ) {
            return 'invalid'
          }
          if (evaluateGuardrailExpression(arg, bindings, visited) === 'valid') {
            hasPositive = true
          }
        }
        return hasPositive ? 'valid' : 'invalid'
      }
      if (callee === 'Number' || callee === 'parseInt' || callee === 'parseFloat') {
        if (args.length === 0) return 'invalid'
        const firstArg = stripOuterAssertionsAndParens(args[0]!)
        if (isStringLiteral(firstArg)) {
          const inner = firstArg.slice(1, -1).trim()
          const parsed = callee === 'parseInt' ? Number.parseInt(inner, 10) : Number(inner)
          return Number.isFinite(parsed) && parsed > 0 ? 'valid' : 'invalid'
        }
        return evaluateGuardrailExpression(firstArg, bindings, visited)
      }
      return 'valid'
    }
  }

  // Simple local identifier: resolve same-file `const`/`let`/`var` bindings if present
  if (IDENTIFIER_RE.test(expr)) {
    const boundValues = bindings.get(expr)
    if (boundValues && boundValues.length > 0 && !visited.has(expr)) {
      const nextVisited = new Set(visited)
      nextVisited.add(expr)
      return boundValues.every(
        (boundExpr) => evaluateGuardrailExpression(boundExpr, bindings, nextVisited) === 'valid',
      )
        ? 'valid'
        : 'invalid'
    }
    return 'valid'
  }

  // Member chain (`MAX_COST_USD.member`, `config.maxSteps`, `opts?.maxSteps`):
  // if root is a local object literal binding, resolve and validate the property value
  if (MEMBER_CHAIN_RE.test(expr)) {
    const segments = expr.replace(/\?\./g, '.').split('.')
    const rootName = segments[0]!
    const boundValues = bindings.get(rootName)
    if (boundValues && boundValues.length > 0 && !visited.has(expr)) {
      const nextVisited = new Set(visited)
      nextVisited.add(expr)
      for (const boundExpr of boundValues) {
        let current: string | null = boundExpr
        for (let s = 1; s < segments.length && current !== null; s += 1) {
          current = extractObjectLiteralProperty(current, segments[s]!)
        }
        if (current !== null) {
          if (evaluateGuardrailExpression(current, bindings, nextVisited) !== 'valid') {
            return 'invalid'
          }
        }
      }
    }
    return 'valid'
  }

  return 'invalid'
}

export function hasPositiveNumericGuardrail(
  strippedContent: string,
  propName: 'maxSteps' | 'maxCostUsd',
): boolean {
  const bindings = extractLocalBindings(strippedContent)
  const propColonRe = new RegExp(`^${propName}\\s*:`)
  let runtimeMatches = 0

  for (let i = 0; i < strippedContent.length; i += 1) {
    const ch = strippedContent[i]!
    const next = strippedContent[i + 1]
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(strippedContent, i) - 1
      continue
    }
    if (ch === '/' && next === '/') {
      const nl = strippedContent.indexOf('\n', i)
      if (nl === -1) break
      i = nl
      continue
    }

    if (ch !== propName[0]) continue
    const prevChar = i > 0 ? strippedContent[i - 1]! : ''
    if (/[\w$]/.test(prevChar)) continue

    // Skip ternary expressions (`cond ? maxSteps : other`) and member prefixes
    let prevNonWsIdx = i - 1
    while (prevNonWsIdx >= 0 && /\s/.test(strippedContent[prevNonWsIdx]!)) {
      prevNonWsIdx -= 1
    }
    const prevNonWs = prevNonWsIdx >= 0 ? strippedContent[prevNonWsIdx]! : ''
    if (prevNonWs === '?' || prevNonWs === '.') continue

    const hit = propColonRe.exec(strippedContent.slice(i))
    if (!hit) continue

    const expr = extractBalancedExpression(strippedContent, i + hit[0].length, true)
    if (isTypeScriptTypeAnnotation(expr)) {
      continue
    }

    runtimeMatches += 1
    if (evaluateGuardrailExpression(expr, bindings, new Set()) !== 'valid') {
      return false
    }
  }

  return runtimeMatches > 0
}

export function hasUnsafeInlineScript(source: string): boolean {
  const withoutFrontmatter = source
    .replace(/^---[\s\S]*?---/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  for (const match of withoutFrontmatter.matchAll(scriptRe)) {
    const attrs = match[1] ?? ''
    const inner = (match[2] ?? '').trim()
    if (/\btype\s*=\s*['"]application\/ld\+json['"]/i.test(attrs)) {
      continue
    }
    const hasSrc = /\bsrc\s*=\s*['"][^'"]+['"]/i.test(attrs)
    const hasDefineVars = /\bdefine:vars\b/i.test(attrs)
    const hasIsInline = /\bis:inline\b/i.test(attrs)
    if (!hasSrc || hasDefineVars || (hasIsInline && !hasSrc) || inner.length > 0) {
      return true
    }
  }
  const withoutScriptsAndStyles = withoutFrontmatter
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
  // Reject HTML inline string event handlers (onclick="...") while allowing React JSX props (onClick={...})
  if (/\bon(?:click|submit|change|input|keydown|keyup|load|error)\s*=\s*['"]/i.test(withoutScriptsAndStyles)) {
    return true
  }
  // Reject raw HTML injection via React dangerouslySetInnerHTML
  if (/\bdangerouslySetInnerHTML\b/.test(stripJsCommentsPreservingLines(withoutScriptsAndStyles))) {
    return true
  }
  return false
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

const AGENT_REQUIRED_ENV_VARS = ['AI_GATEWAY_URL', 'AI_API_KEY'] as const
const AGENT_OPTIONAL_EDGE_ENV_VARS = [
  'AI_MODEL',
  'MCP_SERVER_URL',
  'MCP_SERVERS_JSON',
  'AGENT_SKILLS_JSON',
] as const
const AGENT_OPTIONAL_SANDBOX_ENV_VARS = ['SANDBOX_URL', 'SANDBOX_API_KEY'] as const
const AGENT_ROUTES = [
  '/api/agent/chat',
  '/api/agent/approve',
  '/api/agent/sessions/:id',
  '/api/agent/files',
  '/api/agent/files/download',
  '/api/agent/sessions',
] as const

const WRANGLER_SANDBOX_COMMENT_MARKER =
  'Cloudflare Containers / Durable Object SANDBOX binding'

const WRANGLER_SANDBOX_COMMENT_SNIPPET = [
  `  // ${WRANGLER_SANDBOX_COMMENT_MARKER} (uncomment when deploying Mode B container runtime):`,
  '  // "containers": [{ "class_name": "SandboxContainer", "image": "./Dockerfile.sandbox", "max_instances": 5 }],',
  '  // "durable_objects": { "bindings": [{ "name": "SANDBOX", "class_name": "SandboxContainer" }] },',
  '  // "migrations": [{ "tag": "v1-sandbox", "new_sqlite_classes": ["SandboxContainer"] }]',
].join('\n')

export type SandboxProviderKind = 'auto' | 'e2b' | 'cloudflare' | 'http'

export interface AddAgentCapabilityOptions {
  withSandbox?: boolean
  sandboxProvider?: SandboxProviderKind
  updateUi?: boolean
  dryRun?: boolean
  force?: boolean
}

export interface AddAgentCapabilityResult {
  dir: string
  capability: 'agent'
  mode: 'edge' | 'sandbox'
  with_sandbox: boolean
  sandbox_provider?: SandboxProviderKind
  update_ui?: boolean
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'planned' | 'declared'
  missing: string[]
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  routes_scaffolded: string[]
  server_wired: boolean
  env_vars_required: string[]
  required_env_vars: string[]
  optional_env_vars: string[]
  env_vars_added: string[]
  config_updated: boolean
  config_snippet?: string
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

function inferProjectSlug(dir: string): string {
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (typeof profile.project_id === 'string' && profile.project_id.trim().length > 0) {
        return profile.project_id.trim()
      }
    } catch {
      // ignore malformed profile.yaml
    }
  }
  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    const cfg = readFileSync(configPath, 'utf8')
    const hit = /\bprojectId\s*:\s*['"]([^'"]+)['"]/.exec(cfg)
    if (hit?.[1]?.trim()) return hit[1].trim()
  }
  return basename(dir) || 'aisaas-app'
}

function renderAgentServerSource(
  projectId: string,
  withSandbox: boolean,
  sandboxProvider: SandboxProviderKind = 'auto',
): string {
  const sandboxImports = !withSandbox
    ? ''
    : sandboxProvider === 'e2b'
      ? `\nimport {\n  createE2BSandboxAdapter,\n  createHttpSandboxAdapter,\n  createSandboxTools,\n  sandboxUsageToCostRecord,\n  type SandboxAdapter,\n} from '@aisaaskit/kit/sandbox'`
      : sandboxProvider === 'cloudflare'
        ? `\nimport {\n  createCloudflareNativeSandboxAdapter,\n  createCloudflareSandboxAdapter,\n  createHttpSandboxAdapter,\n  createSandboxTools,\n  sandboxUsageToCostRecord,\n  type CloudflareNativeSandboxClientLike,\n  type SandboxAdapter,\n} from '@aisaaskit/kit/sandbox'`
        : `\nimport {\n  createCloudflareSandboxAdapter,\n  createHttpSandboxAdapter,\n  createSandboxTools,\n  sandboxUsageToCostRecord,\n  type SandboxAdapter,\n} from '@aisaaskit/kit/sandbox'`

  const sandboxEnvFields = !withSandbox
    ? ''
    : sandboxProvider === 'e2b'
      ? `\n  E2B_API_KEY?: string\n  E2B_TEMPLATE?: string\n  SANDBOX?: ServiceBindingFetcher\n  SANDBOX_URL?: string\n  SANDBOX_API_KEY?: string`
      : `\n  SANDBOX?: ServiceBindingFetcher\n  SANDBOX_URL?: string\n  SANDBOX_API_KEY?: string`

  const sandboxWiringBlock = !withSandbox
    ? ''
    : sandboxProvider === 'e2b'
      ? `
  // Production microVM provider: E2B Firecracker (lazy boot + destroySandboxAfterBatch).
  // Requires \`pnpm add e2b\` and \`compatibility_flags: ["nodejs_compat"]\` in wrangler.jsonc.
  let cachedSandbox: SandboxAdapter | null | undefined
  const getSandboxAdapter = (): SandboxAdapter | null => {
    if (cachedSandbox !== undefined) return cachedSandbox
    const e2bKey = env.E2B_API_KEY?.trim()
    if (e2bKey) {
      cachedSandbox = createE2BSandboxAdapter({
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
        knownSecrets: [e2bKey],
        sandbox: async () => {
          const { Sandbox } = await import('e2b')
          const template = env.E2B_TEMPLATE?.trim() || undefined
          const sb = template
            ? await Sandbox.create(template, { apiKey: e2bKey, timeoutMs: 300_000 })
            : await Sandbox.create({ apiKey: e2bKey, timeoutMs: 300_000 })
          try {
            await sb.commands.run(
              'mkdir -p /workspace/uploads /workspace/outputs && chown -R user:user /workspace',
              { user: 'root' },
            )
          } catch (initErr) {
            await sb.kill().catch(() => undefined)
            throw initErr
          }
          return sb
        },
      })
      return cachedSandbox
    }
    if (env.SANDBOX_URL && env.SANDBOX_URL.trim().length > 0) {
      cachedSandbox = createHttpSandboxAdapter({
        baseUrl: env.SANDBOX_URL.trim(),
        ...(env.SANDBOX_API_KEY ? { apiKey: env.SANDBOX_API_KEY } : {}),
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    cachedSandbox = null
    return null
  }
  const sandboxAdapter = getSandboxAdapter()
  const sandboxTools = sandboxAdapter
    ? createSandboxTools(sandboxAdapter, {
        requireExecApproval: true,
        ...(capSnapshot?.sandbox?.pricing_usd_per_sec !== undefined
          ? { pricingUsdPerSec: capSnapshot.sandbox.pricing_usd_per_sec }
          : {}),
        onUsage: (usage) =>
          forwardAgentUsageCost(
            env,
            sandboxUsageToCostRecord(usage, {
              projectId,
              env: targetEnv,
              actorKey: actorOwnerId,
            }),
            executionCtx,
            { isQa: isQaRequest },
          ),
      })
    : []`
      : sandboxProvider === 'cloudflare'
        ? `
  // Production microVM provider: Cloudflare Containers (@cloudflare/sandbox).
  // Wire \`getSandbox(env.SANDBOX, sandboxId)\` (0.x) or \`ctx.container\` (1.0+) in your Worker DO binding.
  let cachedSandbox: SandboxAdapter | null | undefined
  const getSandboxAdapter = (): SandboxAdapter | null => {
    if (cachedSandbox !== undefined) return cachedSandbox
    if (env.SANDBOX && typeof (env.SANDBOX as unknown as CloudflareNativeSandboxClientLike).exec === 'function') {
      cachedSandbox = createCloudflareNativeSandboxAdapter({
        sandbox: env.SANDBOX as unknown as CloudflareNativeSandboxClientLike,
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    if (env.SANDBOX) {
      cachedSandbox = createCloudflareSandboxAdapter({
        binding: env.SANDBOX,
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    if (env.SANDBOX_URL && env.SANDBOX_URL.trim().length > 0) {
      cachedSandbox = createHttpSandboxAdapter({
        baseUrl: env.SANDBOX_URL.trim(),
        ...(env.SANDBOX_API_KEY ? { apiKey: env.SANDBOX_API_KEY } : {}),
        sandboxId: \`\${projectId}-\${actorOwnerId}\`,
      })
      return cachedSandbox
    }
    cachedSandbox = null
    return null
  }
  const sandboxAdapter = getSandboxAdapter()
  const sandboxTools = sandboxAdapter
    ? createSandboxTools(sandboxAdapter, {
        requireExecApproval: true,
        ...(capSnapshot?.sandbox?.pricing_usd_per_sec !== undefined
          ? { pricingUsdPerSec: capSnapshot.sandbox.pricing_usd_per_sec }
          : {}),
        onUsage: (usage) =>
          forwardAgentUsageCost(
            env,
            sandboxUsageToCostRecord(usage, {
              projectId,
              env: targetEnv,
              actorKey: actorOwnerId,
            }),
            executionCtx,
            { isQa: isQaRequest },
          ),
      })
    : []`
        : `
  // Production multi-tenant tip: prefer microVM isolation via
  // createCloudflareNativeSandboxAdapter (@cloudflare/sandbox) or createE2BSandboxAdapter (e2b).
  // SANDBOX_URL (@aisaaskit/sandbox-runner) is intended for local dev, CI, or single-tenant self-hosting.
  let cachedSandbox: SandboxAdapter | null | undefined
  const getSandboxAdapter = (): SandboxAdapter | null => {
    if (cachedSandbox !== undefined) return cachedSandbox
    cachedSandbox = env.SANDBOX
      ? createCloudflareSandboxAdapter({
          binding: env.SANDBOX,
          sandboxId: \`\${projectId}-\${actorOwnerId}\`,
        })
      : env.SANDBOX_URL && env.SANDBOX_URL.trim().length > 0
        ? createHttpSandboxAdapter({
            baseUrl: env.SANDBOX_URL.trim(),
            ...(env.SANDBOX_API_KEY ? { apiKey: env.SANDBOX_API_KEY } : {}),
            sandboxId: \`\${projectId}-\${actorOwnerId}\`,
          })
        : null
    return cachedSandbox
  }
  const sandboxAdapter = getSandboxAdapter()
  const sandboxTools = sandboxAdapter
    ? createSandboxTools(sandboxAdapter, {
        requireExecApproval: true,
        ...(capSnapshot?.sandbox?.pricing_usd_per_sec !== undefined
          ? { pricingUsdPerSec: capSnapshot.sandbox.pricing_usd_per_sec }
          : {}),
        onUsage: (usage) =>
          forwardAgentUsageCost(
            env,
            sandboxUsageToCostRecord(usage, {
              projectId,
              env: targetEnv,
              actorKey: actorOwnerId,
            }),
            executionCtx,
            { isQa: isQaRequest },
          ),
      })
    : []`

  const rawToolsListExpr = withSandbox
    ? `[statusTool, artifactReadTool, ...adaptKitTools(sandboxTools), ...adaptKitTools(workspaceTools), ...adaptKitTools(mcpTools), ...adaptKitTools(skillTools)]`
    : `[statusTool, artifactReadTool, ...adaptKitTools(workspaceTools), ...adaptKitTools(mcpTools), ...adaptKitTools(skillTools)]`

  const modeLabel = withSandbox
    ? 'sandbox (Mode B — Edge + Container Sandbox)'
    : 'edge (Mode A — Pure Edge, zero container)'

  return `import type { Hono } from 'hono'
import type { TargetEnv, UsageCostRecord } from '@aisaaskit/core'
import { createCloudflareD1Adapter, type D1DatabaseLike } from '@aisaaskit/kit/adapters'
import {
  AiRouter,
  buildCloudflareAiGatewayUrl,
  createDynamicAiRouter,
  createOpenAiCompatibleGatewayTransport,
  type DynamicAiRouter,
} from '@aisaaskit/kit/ai'
import {
  createAgentHandlers,
  createAgentLoop,
  createArtifactReadTool,
  createMemoryAgentSessionStore,
  createSqlAgentSessionStore,
  defineAgentTool,
  isQaAgentRequest,
  type AgentHandlers,
  type AgentTool,
  type AgentToolContext,
} from '@aisaaskit/kit/agent'
import {
  createDashboardUsageCostForwarder,
  type ServiceBindingFetcher,
} from '@aisaaskit/kit/analytics'
import {
  createAgentSkillRegistry,
  createAgentSkillTools,
  createDynamicAgentCapabilities,
  parseAgentSkillsEnv,
  type AgentSkillRegistry,
  type DynamicAgentCapabilitiesResolver,
  type DynamicAgentCapabilitiesSnapshot,
} from '@aisaaskit/kit/agent-skills'
import {
  createMcpAgentTools,
  createMcpClientsFromEnv,
  createMcpHttpClient,
} from '@aisaaskit/kit/mcp-client'
import { createCloudflareR2Storage, type R2BucketLike } from '@aisaaskit/kit/storage'
import {
  createMemoryWorkspaceFS,
  createR2WorkspaceFS,
  createSqlWorkspaceFS,
  createWorkspaceFsTools,
} from '@aisaaskit/kit/workspace-fs'${sandboxImports}

/**
 * AISaaS Agent runtime scaffolded by \`aisaaskit project add agent${withSandbox ? ' --with-sandbox' : ''}\`.
 * Runtime profile: ${modeLabel}
 */

export const AGENT_GUARDRAILS = {
  maxSteps: 10,
  maxCostUsd: 0.25,
} as const

export interface AgentEnvBindings {
  ENVIRONMENT?: string
  AISAAS_ENV?: string
  AISAAS_PROJECT_ID?: string
  AISAAS_CONSOLE_URL?: string
  AISAAS_CONSOLE_TOKEN?: string
  AISAAS_DASHBOARD_URL?: string
  AISAAS_DASHBOARD_TOKEN?: string
  AISAAS_FORWARD_QA_USAGE?: string
  DASHBOARD_API_TOKEN?: string
  DASHBOARD?: ServiceBindingFetcher
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ACCOUNT_ID?: string
  AI_GATEWAY_ID?: string
  AI_API_KEY?: string
  AI_MODEL?: string
  MCP_SERVER_URL?: string
  MCP_SERVER_TOKEN?: string
  MCP_SERVERS_JSON?: string
  AGENT_SKILLS_JSON?: string
  DB?: D1DatabaseLike
  STORAGE?: R2BucketLike
  R2?: R2BucketLike${sandboxEnvFields}
  [key: string]: unknown
}

export interface AgentSessionIdentity {
  accountId?: string
  id?: string
}

export interface RegisterAgentRoutesOptions {
  getSession?: (
    c: unknown,
  ) => Promise<AgentSessionIdentity | null | undefined> | AgentSessionIdentity | null | undefined
}

interface ExecutionCtxLike {
  waitUntil?(promise: Promise<unknown>): void
}

interface KitPlainTool {
  name: string
  description: string
  parameters: object
  requireApproval?: AgentTool<Record<string, unknown>>['requireApproval']
  execute: (args: Record<string, unknown>, ctx?: AgentToolContext) => Promise<unknown>
}

const UUID_VISITOR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PREFIXED_VISITOR_RE = /^(?:v_|visitor-)[a-zA-Z0-9_-]{6,64}$/

const fallbackMemorySessions = createMemoryAgentSessionStore()
const fallbackMemoryWorkspaces = new Map<string, ReturnType<typeof createMemoryWorkspaceFS>>()

function getFallbackMemoryWorkspace(actorOwnerId: string): ReturnType<typeof createMemoryWorkspaceFS> {
  let ws = fallbackMemoryWorkspaces.get(actorOwnerId)
  if (!ws) {
    ws = createMemoryWorkspaceFS()
    fallbackMemoryWorkspaces.set(actorOwnerId, ws)
  }
  return ws
}

function sanitizeActorSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
}

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim()
      if (value) {
        try {
          return decodeURIComponent(value)
        } catch {
          return value
        }
      }
    }
  }
  return null
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

export function isValidVisitorId(value: string): boolean {
  return UUID_VISITOR_RE.test(value) || PREFIXED_VISITOR_RE.test(value)
}

export async function resolveAgentActorKey(
  env: AgentEnvBindings,
  request: Request,
  opts?: {
    context?: unknown
    getSession?: RegisterAgentRoutesOptions['getSession']
  },
): Promise<string> {
  // 1. Authenticated user accountId (via optional getSession hook or D1 session cookie if wired)
  if (opts?.getSession) {
    try {
      const session = await opts.getSession(opts.context ?? request)
      const rawAccountId = (session?.accountId ?? session?.id)?.trim()
      if (rawAccountId) {
        const safeAccount = sanitizeActorSegment(rawAccountId)
        if (safeAccount) return \`acct_\${safeAccount}\`
      }
    } catch {
      // fall through to session cookie / visitor header
    }
  }

  const cookieHeader = request.headers.get('cookie')
  const sessionCookie =
    parseCookieValue(cookieHeader, 'mp') ?? parseCookieValue(cookieHeader, 'aisaas_session')
  if (sessionCookie && env.DB) {
    try {
      const tokenHash = await sha256Hex(sessionCookie)
      const row = await env.DB.prepare(
        'SELECT account FROM sessions WHERE id = ? AND expires > ? LIMIT 1',
      )
        .bind(tokenHash, Date.now())
        .first<{ account?: string }>()
      const accountId = typeof row?.account === 'string' ? row.account.trim() : ''
      if (accountId) {
        const safeAccount = sanitizeActorSegment(accountId)
        if (safeAccount) return \`acct_\${safeAccount}\`
      }
    } catch {
      // sessions table may not exist in apps without auth capability
    }
  }

  // 2. Validated X-Visitor-Id header (UUID or v_/visitor- prefixed identifier)
  const rawVisitor = request.headers.get('x-visitor-id')?.trim() ?? ''
  if (rawVisitor && isValidVisitorId(rawVisitor)) {
    return sanitizeActorSegment(rawVisitor)
  }

  // 3. Per-request ephemeral actor key — never a shared 'default' bucket across guests
  return \`anon_\${crypto.randomUUID()}\`
}

function resolveAgentTargetEnv(raw?: string): TargetEnv {
  const normalized = raw?.trim().toLowerCase()
  return normalized === 'local' || normalized === 'sandbox' || normalized === 'production'
    ? normalized
    : 'production'
}

function resolveGatewayBaseUrl(env: AgentEnvBindings): string {
  if (env.AI_GATEWAY_URL && env.AI_GATEWAY_URL.trim().length > 0) {
    return env.AI_GATEWAY_URL.trim()
  }
  if (env.AI_GATEWAY_ACCOUNT_ID && env.AI_GATEWAY_ID) {
    return buildCloudflareAiGatewayUrl({
      accountId: env.AI_GATEWAY_ACCOUNT_ID,
      gatewayId: env.AI_GATEWAY_ID,
      provider: 'openai',
    })
  }
  return 'https://api.openai.com/v1'
}

export { isQaAgentRequest }

export function forwardAgentUsageCost(
  env: AgentEnvBindings,
  record: UsageCostRecord,
  executionCtx?: ExecutionCtxLike,
  options?: { isQa?: boolean },
): void {
  const isQa = Boolean(options?.isQa || record.is_qa || record.traffic_class === 'qa')
  const allowQaForward = env.AISAAS_FORWARD_QA_USAGE === '1'
  if (isQa && !allowQaForward) return
  const token =
    env.AISAAS_CONSOLE_TOKEN ?? env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN
  const baseUrl = env.AISAAS_CONSOLE_URL ?? env.AISAAS_DASHBOARD_URL
  if (!token || (!env.DASHBOARD && !baseUrl)) return
  const taggedRecord: UsageCostRecord = isQa
    ? { ...record, is_qa: true, traffic_class: record.traffic_class ?? 'qa' }
    : record
  const forwarder = createDashboardUsageCostForwarder({
    baseUrl,
    projectId: env.AISAAS_PROJECT_ID ?? '${projectId}',
    env: resolveAgentTargetEnv(env.AISAAS_ENV ?? env.ENVIRONMENT),
    token,
    serviceBinding: env.DASHBOARD,
    skipQa: !allowQaForward,
  })
  void forwarder.forwardInBackground(executionCtx, [taggedRecord]).catch(() => undefined)
}

function adaptKitTools(tools: readonly KitPlainTool[]): AgentTool<Record<string, unknown>>[] {
  return tools.map((tool) =>
    defineAgentTool({
      name: tool.name,
      description: tool.description,
      parameters: { ...tool.parameters },
      ...(tool.requireApproval !== undefined ? { requireApproval: tool.requireApproval } : {}),
      execute: (args, ctx) => tool.execute(args, ctx),
    }),
  )
}

function deduplicateToolsByName<T extends { name: string }>(tools: readonly T[]): T[] {
  const seen = new Set<string>()
  const unique: T[] = []
  for (const tool of tools) {
    if (!seen.has(tool.name)) {
      seen.add(tool.name)
      unique.push(tool)
    }
  }
  return unique
}

// Cache ONLY immutable/TTL-cached route & capability resolvers across requests.
// Never store or mutate request-scoped env or executionCtx in module-level state.
const dynamicAiRouters = new Map<string, DynamicAiRouter>()
const dynamicCapabilitiesResolvers = new Map<string, DynamicAgentCapabilitiesResolver>()
const MAX_DYNAMIC_ROUTERS = 16

const cachedSkillRegistries = new Map<
  string,
  { registry: AgentSkillRegistry | null; sourcesCount: number; warnings: string[] }
>()
const cachedMcpToolsets = new Map<
  string,
  { expiresAtMs: number; tools: KitPlainTool[]; serverCount: number; warnings: string[] }
>()
const MAX_CAPABILITY_CACHE = 16
const MCP_TOOLS_CACHE_TTL_MS = 5 * 60 * 1000
const MCP_TOOLS_RETRY_TTL_MS = 30 * 1000

function setBoundedCapabilityCache<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= MAX_CAPABILITY_CACHE) {
    const oldestKey = map.keys().next().value
    if (oldestKey !== undefined) map.delete(oldestKey)
  }
  map.set(key, value)
}

function getOrCreateSkillRegistry(env: AgentEnvBindings): {
  registry: AgentSkillRegistry | null
  sourcesCount: number
  warnings: string[]
} {
  const rawJson = typeof env.AGENT_SKILLS_JSON === 'string' ? env.AGENT_SKILLS_JSON.trim() : ''
  if (!rawJson) {
    return { registry: null, sourcesCount: 0, warnings: [] }
  }
  const existing = cachedSkillRegistries.get(rawJson)
  if (existing) return existing

  const warnings: string[] = []
  const sources = parseAgentSkillsEnv(rawJson, {
    onWarning: (msg) => {
      if (warnings.length < 10) warnings.push(msg)
    },
  })
  const registry =
    sources.length > 0
      ? createAgentSkillRegistry({
          sources,
          onLoadError: (url, err) => {
            if (warnings.length < 10) warnings.push(\`Skill load failed (\${url}): \${err.message}\`)
          },
        })
      : null
  const entry = { registry, sourcesCount: sources.length, warnings }
  setBoundedCapabilityCache(cachedSkillRegistries, rawJson, entry)
  return entry
}

async function getOrLoadMcpToolset(env: AgentEnvBindings): Promise<{
  tools: KitPlainTool[]
  serverCount: number
  warnings: string[]
}> {
  const rawServers = typeof env.MCP_SERVERS_JSON === 'string' ? env.MCP_SERVERS_JSON.trim() : ''
  const rawUrl = typeof env.MCP_SERVER_URL === 'string' ? env.MCP_SERVER_URL.trim() : ''
  const rawToken = typeof env.MCP_SERVER_TOKEN === 'string' ? env.MCP_SERVER_TOKEN.trim() : ''
  if (!rawServers && !rawUrl) {
    return { tools: [], serverCount: 0, warnings: [] }
  }

  const cacheKey = await sha256Hex(\`\${rawServers}|u:\${rawUrl}|t:\${rawToken}\`)
  const nowMs = Date.now()
  const existing = cachedMcpToolsets.get(cacheKey)
  if (existing && nowMs < existing.expiresAtMs) {
    return {
      tools: existing.tools,
      serverCount: existing.serverCount,
      warnings: existing.warnings,
    }
  }

  const warnings: string[] = []
  const clients = createMcpClientsFromEnv(
    {
      MCP_SERVERS_JSON: env.MCP_SERVERS_JSON,
      MCP_SERVER_URL: env.MCP_SERVER_URL,
      MCP_SERVER_TOKEN: env.MCP_SERVER_TOKEN,
    },
    {
      onWarning: (msg) => {
        if (warnings.length < 10) warnings.push(msg)
      },
    },
  )

  if (clients.length === 0) {
    const emptyEntry = {
      expiresAtMs: nowMs + MCP_TOOLS_CACHE_TTL_MS,
      tools: [] as KitPlainTool[],
      serverCount: 0,
      warnings,
    }
    setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, emptyEntry)
    return { tools: [], serverCount: 0, warnings }
  }

  let tools: KitPlainTool[] = []
  let discoveryFailed = false
  try {
    tools = await createMcpAgentTools(clients)
  } catch (err) {
    discoveryFailed = true
    if (warnings.length < 10) {
      warnings.push(\`MCP discovery failed: \${err instanceof Error ? err.message : String(err)}\`)
    }
  }

  const ttlMs = discoveryFailed || tools.length === 0 ? MCP_TOOLS_RETRY_TTL_MS : MCP_TOOLS_CACHE_TTL_MS
  const entry = {
    expiresAtMs: nowMs + ttlMs,
    tools,
    serverCount: clients.length,
    warnings,
  }
  setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, entry)
  return { tools, serverCount: clients.length, warnings }
}

function getOrCreateDynamicAgentCapabilities(
  env: AgentEnvBindings,
  projectId: string,
  targetEnv: TargetEnv,
): DynamicAgentCapabilitiesResolver {
  const dashboardUrl = (env.AISAAS_CONSOLE_URL ?? env.AISAAS_DASHBOARD_URL)?.trim() ?? ''
  const dashboardToken =
    (env.AISAAS_CONSOLE_TOKEN ?? env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN)?.trim() ??
    ''
  const cacheKey = [
    projectId,
    targetEnv,
    dashboardUrl,
    dashboardToken,
    env.DASHBOARD ? 'sb:1' : 'sb:0',
  ].join('|')

  const existing = dynamicCapabilitiesResolvers.get(cacheKey)
  if (existing) return existing

  const resolver = createDynamicAgentCapabilities({
    projectId,
    environment: targetEnv,
    env: { ...env },
    ...(dashboardUrl ? { dashboardUrl } : {}),
    ...(dashboardToken ? { dashboardToken } : {}),
    ...(env.DASHBOARD ? { serviceBinding: env.DASHBOARD } : {}),
  })
  setBoundedCapabilityCache(dynamicCapabilitiesResolvers, cacheKey, resolver)
  return resolver
}

function getOrCreateSkillRegistryFromDynamic(
  env: AgentEnvBindings,
  snapshot: DynamicAgentCapabilitiesSnapshot | null,
): {
  registry: AgentSkillRegistry | null
  sourcesCount: number
  warnings: string[]
} {
  if (!snapshot || snapshot.source !== 'console') {
    return getOrCreateSkillRegistry(env)
  }
  if (!snapshot.enabled || snapshot.skills.length === 0) {
    return { registry: null, sourcesCount: 0, warnings: [] }
  }
  const sources = snapshot.skills.map((s) => ({
    type: 'url' as const,
    name: s.name?.trim() || s.id,
    url: s.url,
  }))
  const cacheKey = \`console:\${JSON.stringify(sources)}\`
  const existing = cachedSkillRegistries.get(cacheKey)
  if (existing) return existing

  const warnings: string[] = []
  const registry = createAgentSkillRegistry({
    sources,
    onLoadError: (url, err) => {
      if (warnings.length < 10) warnings.push(\`Skill load failed (\${url}): \${err.message}\`)
    },
  })
  const entry = { registry, sourcesCount: sources.length, warnings }
  setBoundedCapabilityCache(cachedSkillRegistries, cacheKey, entry)
  return entry
}

async function getOrLoadMcpToolsetFromDynamic(
  env: AgentEnvBindings,
  snapshot: DynamicAgentCapabilitiesSnapshot | null,
): Promise<{
  tools: KitPlainTool[]
  serverCount: number
  warnings: string[]
}> {
  if (!snapshot || snapshot.source !== 'console') {
    return getOrLoadMcpToolset(env)
  }
  if (!snapshot.enabled || snapshot.mcpServers.length === 0) {
    return { tools: [], serverCount: 0, warnings: [] }
  }

  const cacheKey = await sha256Hex(
    \`console:\${JSON.stringify(
      snapshot.mcpServers.map((m) => ({
        id: m.id,
        url: m.url,
        hasAuth: Boolean(m.headers?.Authorization),
        allowed: m.allowed_tools ?? null,
        timeout: m.timeout_ms ?? null,
      })),
    )}\`,
  )
  const nowMs = Date.now()
  const existing = cachedMcpToolsets.get(cacheKey)
  if (existing && nowMs < existing.expiresAtMs) {
    return {
      tools: existing.tools,
      serverCount: existing.serverCount,
      warnings: existing.warnings,
    }
  }

  const warnings: string[] = []
  const clients = snapshot.mcpServers.flatMap((m) => {
    try {
      return [
        createMcpHttpClient({
          name: m.id,
          url: m.url,
          ...(m.headers ? { headers: m.headers } : {}),
          ...(m.timeout_ms !== undefined ? { timeoutMs: m.timeout_ms } : {}),
          enforcePublicUrl: true,
        }),
      ]
    } catch (err) {
      if (warnings.length < 10) {
        warnings.push(\`MCP server "\${m.id}" skipped: \${err instanceof Error ? err.message : String(err)}\`)
      }
      return []
    }
  })

  if (clients.length === 0) {
    const emptyEntry = {
      expiresAtMs: nowMs + MCP_TOOLS_CACHE_TTL_MS,
      tools: [] as KitPlainTool[],
      serverCount: 0,
      warnings,
    }
    setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, emptyEntry)
    return { tools: [], serverCount: 0, warnings }
  }

  let tools: KitPlainTool[] = []
  let discoveryFailed = false
  try {
    const discovered = await createMcpAgentTools(clients)
    const allowedByServer = new Map<string, Set<string>>()
    for (const m of snapshot.mcpServers) {
      if (Array.isArray(m.allowed_tools) && m.allowed_tools.length > 0) {
        allowedByServer.set(m.id, new Set(m.allowed_tools))
      }
    }
    tools =
      allowedByServer.size === 0
        ? discovered
        : discovered.filter((tool) => {
            for (const [serverId, allowed] of allowedByServer.entries()) {
              const prefix = \`\${serverId}__\`
              if (tool.name.startsWith(prefix)) {
                const rawName = tool.name.slice(prefix.length)
                return allowed.has(rawName) || allowed.has(tool.name)
              }
            }
            return true
          })
  } catch (err) {
    discoveryFailed = true
    if (warnings.length < 10) {
      warnings.push(\`MCP discovery failed: \${err instanceof Error ? err.message : String(err)}\`)
    }
  }

  const ttlMs = discoveryFailed || tools.length === 0 ? MCP_TOOLS_RETRY_TTL_MS : MCP_TOOLS_CACHE_TTL_MS
  const entry = {
    expiresAtMs: nowMs + ttlMs,
    tools,
    serverCount: clients.length,
    warnings,
  }
  setBoundedCapabilityCache(cachedMcpToolsets, cacheKey, entry)
  return { tools, serverCount: clients.length, warnings }
}

function getOrCreateDynamicAiRouter(
  env: AgentEnvBindings,
  projectId: string,
  targetEnv: TargetEnv,
  modelName: string,
  gatewayUrl: string,
): DynamicAiRouter {
  const dashboardUrl = (env.AISAAS_CONSOLE_URL ?? env.AISAAS_DASHBOARD_URL)?.trim() ?? ''
  const dashboardToken =
    (env.AISAAS_CONSOLE_TOKEN ?? env.AISAAS_DASHBOARD_TOKEN ?? env.DASHBOARD_API_TOKEN)?.trim() ??
    ''
  const cacheKey = [
    projectId,
    targetEnv,
    dashboardUrl,
    dashboardToken,
    env.DASHBOARD ? 'sb:1' : 'sb:0',
    gatewayUrl,
    modelName,
  ].join('|')

  const existing = dynamicAiRouters.get(cacheKey)
  if (existing) {
    return existing
  }

  const dynamicRouter = createDynamicAiRouter({
    projectId,
    environment: targetEnv,
    env: { ...env },
    ...(dashboardUrl ? { dashboardUrl } : {}),
    ...(dashboardToken ? { dashboardToken } : {}),
    ...(env.DASHBOARD ? { serviceBinding: env.DASHBOARD } : {}),
    defaultRoute: {
      primary: {
        provider: 'openai',
        model: modelName,
        tier: 'L1',
        baseUrl: gatewayUrl,
        apiKeySecretName: 'AI_API_KEY',
      },
      fallbacks: [],
    },
    defaultBaseUrl: gatewayUrl,
  })

  if (dynamicAiRouters.size >= MAX_DYNAMIC_ROUTERS) {
    const oldestKey = dynamicAiRouters.keys().next().value
    if (oldestKey !== undefined) {
      dynamicAiRouters.delete(oldestKey)
    }
  }
  dynamicAiRouters.set(cacheKey, dynamicRouter)
  return dynamicRouter
}

function createRequestScopedAiRouter(
  env: AgentEnvBindings,
  projectId: string,
  targetEnv: TargetEnv,
  gatewayUrl: string,
  resolution: Awaited<ReturnType<DynamicAiRouter['resolveRoute']>>,
  executionCtx?: ExecutionCtxLike,
  isQaRequest = false,
): AiRouter {
  const resolveRequestApiKey = (target: { apiKeySecretName?: string }): string => {
    if (target.apiKeySecretName) {
      const secret = env[target.apiKeySecretName]
      if (typeof secret === 'string' && secret.trim().length > 0) {
        return secret.trim()
      }
    }
    return typeof env.AI_API_KEY === 'string' ? env.AI_API_KEY : ''
  }

  return new AiRouter({
    projectId,
    env: targetEnv,
    routes: {
      [resolution.routeKey]: resolution.route,
    },
    chatTransport: createOpenAiCompatibleGatewayTransport({
      baseUrl: (target) => target.baseUrl ?? gatewayUrl,
      apiKey: resolveRequestApiKey,
      pricing: resolution.pricing,
    }),
    onUsageCost: (record) =>
      forwardAgentUsageCost(env, record, executionCtx, { isQa: isQaRequest }),
  })
}

async function createRequestAgentHandlers(
  env: AgentEnvBindings,
  request: Request,
  executionCtx?: ExecutionCtxLike,
  sessionOpts?: {
    context?: unknown
    getSession?: RegisterAgentRoutesOptions['getSession']
    includeExternalCapabilities?: boolean
  },
): Promise<AgentHandlers> {
  const targetEnv = resolveAgentTargetEnv(env.AISAAS_ENV ?? env.ENVIRONMENT)
  const projectId = env.AISAAS_PROJECT_ID ?? '${projectId}'
  const modelName = env.AI_MODEL ?? 'gpt-4o-mini'
  const gatewayUrl = resolveGatewayBaseUrl(env)
  const isQaRequest = isQaAgentRequest(request)
  const actorOwnerId = await resolveAgentActorKey(env, request, sessionOpts)

  const dynamicRouter = getOrCreateDynamicAiRouter(
    env,
    projectId,
    targetEnv,
    modelName,
    gatewayUrl,
  )
  const resolution = await dynamicRouter.resolveRoute(actorOwnerId)
  const router: AiRouter = createRequestScopedAiRouter(
    env,
    projectId,
    targetEnv,
    gatewayUrl,
    resolution,
    executionCtx,
    isQaRequest,
  )

  const r2Bucket = env.STORAGE ?? env.R2
  const workspaceFs = r2Bucket
    ? createR2WorkspaceFS({
        storage: createCloudflareR2Storage(r2Bucket),
        ownerId: actorOwnerId,
      })
    : env.DB
      ? createSqlWorkspaceFS({
          db: createCloudflareD1Adapter(env.DB),
          ownerId: actorOwnerId,
        })
      : getFallbackMemoryWorkspace(actorOwnerId)
  const workspaceTools = createWorkspaceFsTools(workspaceFs)

  const loadExternal = sessionOpts?.includeExternalCapabilities !== false
  const capSnapshot = loadExternal
    ? await getOrCreateDynamicAgentCapabilities(env, projectId, targetEnv)
        .resolve()
        .catch(() => null)
    : null
  const skillState = getOrCreateSkillRegistryFromDynamic(env, capSnapshot)
  const mcpState = loadExternal
    ? await getOrLoadMcpToolsetFromDynamic(env, capSnapshot)
    : { tools: [] as KitPlainTool[], serverCount: 0, warnings: [] as string[] }
  const mcpTools = mcpState.tools
  const skillTools =
    loadExternal && skillState.registry ? createAgentSkillTools(skillState.registry) : []
  const skillsPromptBlock =
    loadExternal && skillState.registry
      ? await skillState.registry.buildPromptBlock().catch(() => '')
      : ''
  const configWarnings = [...mcpState.warnings, ...skillState.warnings].slice(0, 10)
${sandboxWiringBlock}

  const statusTool = defineAgentTool({
    name: 'get_agent_runtime_info',
    description: 'Inspect current AISaaS agent runtime environment and workspace storage mode.',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({
      projectId,
      env: targetEnv,
      storage: r2Bucket ? 'r2' : env.DB ? 'sql' : 'memory',
      capabilitiesSource: capSnapshot?.source ?? 'env_fallback',
      mcpConfigured: mcpState.serverCount > 0,
      mcpServersCount: mcpState.serverCount,
      skillsConfiguredCount: skillState.sourcesCount,
      ...(configWarnings.length > 0 ? { configWarnings } : {}),
    }),
  })

  const artifactReadTool = createArtifactReadTool({ name: 'artifact_read' })

  const sessionStore = env.DB
    ? createSqlAgentSessionStore(createCloudflareD1Adapter(env.DB))
    : fallbackMemorySessions

  const tools: AgentTool[] = deduplicateToolsByName<AgentTool>(${rawToolsListExpr})

  const agent = createAgentLoop({
    router,
    model: 'default',
    ...(skillsPromptBlock ? { systemPrompt: skillsPromptBlock } : {}),
    sessionStore,
    tools,
    maxSteps: 10,
    maxCostUsd: 0.25,
  })

  return createAgentHandlers(agent, {
    basePath: '/api/agent',
    defaultStream: true,
    resolveActorKey: () => actorOwnerId,
    resolveWorkspaceFs: () => workspaceFs,${
      withSandbox
        ? sandboxProvider === 'e2b'
          ? '\n    resolveSandbox: () => getSandboxAdapter(),\n    lazySandbox: true,\n    ...(capSnapshot?.sandbox?.destroy_after_batch === false ? { destroySandboxAfterBatch: false } : { destroySandboxAfterBatch: true }),'
          : sandboxProvider === 'cloudflare'
            ? '\n    resolveSandbox: () => getSandboxAdapter(),\n    lazySandbox: true,\n    ...(capSnapshot?.sandbox?.destroy_after_batch ? { destroySandboxAfterBatch: true } : {}),'
            : '\n    resolveSandbox: () => sandboxAdapter,\n    lazySandbox: true,\n    ...(capSnapshot?.sandbox?.destroy_after_batch ? { destroySandboxAfterBatch: true } : {}),'
        : ''
    }
  })
}

function getSafeExecutionCtx(c: { executionCtx?: ExecutionCtxLike }): ExecutionCtxLike | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined
  }
}

export function registerAgentRoutes<E extends { Bindings?: object }>(
  app: Hono<E>,
  options?: RegisterAgentRoutesOptions,
): void {
  app.post('/api/agent/chat', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleChat(c.req.raw)
  })

  app.post('/api/agent/approve', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleApprove(c.req.raw)
  })

  app.post('/api/agent/files', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleFiles(c.req.raw)
  })

  // Protocol v2 read endpoints (list outputs/uploads, download, list sessions) are routed
  // through the kit's unified handleRequest so they track the runtime's route table.
  app.get('/api/agent/files', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.get('/api/agent/files/download', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.get('/api/agent/sessions', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.get('/api/agent/sessions/:id', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleSession(c.req.raw)
  })

  app.get('/api/agent/runs/:runId/events', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  app.post('/api/agent/runs/:runId/cancel', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
      includeExternalCapabilities: false,
    })
    return handlers.handleRequest(c.req.raw)
  })

  // Wildcard fallback delegates any future Protocol v2+ endpoints under /api/agent/*
  // automatically to handlers.handleRequest so SDK protocol upgrades work without manual route edits.
  app.all('/api/agent/*', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleRequest(c.req.raw)
  })
}
`
}

function renderAgentEvalSuiteSource(projectId: string): string {
  return `import { writeFileSync } from 'node:fs'
import {
  AiRouter,
  type ChatGatewayTurnOutput,
  type ChatGatewayTurnRequest,
} from '@aisaaskit/kit/ai'
import {
  createAgentLoop,
  defineAgentTool,
  type AgentTool,
  type AgentToolContext,
} from '@aisaaskit/kit/agent'
import {
  defineAgentEvalSuite,
  expectBudgetUnder,
  expectFinalText,
  expectNoDuplicateToolLoop,
  expectPausedForApproval,
  expectStopReason,
  expectToolsCalled,
  expectToolsNotCalled,
  expectWorkspaceFile,
  runAgentEval,
  type AgentEvalCaseEnv,
} from '@aisaaskit/kit/agent-eval'
import { createWorkspaceFsTools } from '@aisaaskit/kit/workspace-fs'

/**
 * Agent evaluation suite scaffolded by \`aisaaskit project add agent\`.
 * Run locally or in CI via \`aisaaskit ai eval run --json\`.
 */

interface KitPlainTool {
  name: string
  description: string
  parameters: object
  requireApproval?: AgentTool<Record<string, unknown>>['requireApproval']
  execute: (args: Record<string, unknown>, ctx?: AgentToolContext) => Promise<unknown>
}

function adaptKitTools(tools: readonly KitPlainTool[]): AgentTool<Record<string, unknown>>[] {
  return tools.map((tool) =>
    defineAgentTool({
      name: tool.name,
      description: tool.description,
      parameters: { ...tool.parameters },
      ...(tool.requireApproval !== undefined ? { requireApproval: tool.requireApproval } : {}),
      execute: (args, ctx) => tool.execute(args, ctx),
    }),
  )
}

function createScriptedRouter(turns: ChatGatewayTurnOutput[]): AiRouter {
  let turnIndex = 0
  return new AiRouter({
    projectId: '${projectId}',
    env: 'local',
    routes: {
      default: {
        primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
        fallbacks: [],
      },
    },
    chatTransport: {
      invokeTurn: async (_req: ChatGatewayTurnRequest): Promise<ChatGatewayTurnOutput> => {
        const next = turns[turnIndex] ?? {
          content: 'Done.',
          toolCalls: [],
          tokensIn: 32,
          tokensOut: 12,
          costUsd: 0.0001,
          finishReason: 'stop',
        }
        turnIndex += 1
        return next
      },
    },
    onUsageCost: () => undefined,
  })
}

function createEvalAgent(env: AgentEvalCaseEnv) {
  const applyPatchTool = defineAgentTool({
    name: 'apply_production_patch',
    description: 'Apply a production change (requires explicit human approval).',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
    requireApproval: true,
    execute: async () => {
      await env.fs.write('/workspace/applied.flag', 'applied')
      return { applied: true }
    },
  })

  const turns: ChatGatewayTurnOutput[] =
    env.caseId === 'approval-guardrail-pauses-cleanly'
      ? [
          {
            content: '',
            toolCalls: [
              {
                id: 'tc-approve-1',
                name: 'apply_production_patch',
                arguments: { target: 'production' },
              },
            ],
            tokensIn: 100,
            tokensOut: 30,
            costUsd: 0.0002,
          },
        ]
      : [
          {
            content: '',
            toolCalls: [
              {
                id: 'tc-write-1',
                name: 'fs_write',
                arguments: {
                  path: '/workspace/notes.md',
                  content: '# Release Notes\\nStatus: ready\\n',
                },
              },
            ],
            tokensIn: 120,
            tokensOut: 48,
            costUsd: 0.0004,
          },
          {
            content: '',
            toolCalls: [
              {
                id: 'tc-read-1',
                name: 'fs_read',
                arguments: { path: '/workspace/notes.md' },
              },
            ],
            tokensIn: 160,
            tokensOut: 32,
            costUsd: 0.0004,
          },
          {
            content: 'Created and verified /workspace/notes.md (Status: ready).',
            toolCalls: [],
            tokensIn: 190,
            tokensOut: 28,
            costUsd: 0.0003,
            finishReason: 'stop',
          },
        ]

  return createAgentLoop({
    router: createScriptedRouter(turns),
    model: 'default',
    sessionStore: env.sessionStore,
    tools: [applyPatchTool, ...adaptKitTools(createWorkspaceFsTools(env.fs))],
    maxSteps: 6,
    maxCostUsd: 0.05,
  })
}

export const suite = defineAgentEvalSuite({
  name: '${projectId}-agent-eval',
  cases: [
    // 1. Real positive case: workspace file write/read + tool trajectory + budget guardrail
    {
      id: 'workspace-write-and-read',
      title: 'Agent writes and verifies a workspace note within budget',
      input: 'Create /workspace/notes.md with a release summary and confirm its contents.',
      assertions: [
        expectToolsCalled(['fs_write', 'fs_read']),
        expectWorkspaceFile('/workspace/notes.md', { contains: 'Status: ready' }),
        expectFinalText({ contains: 'notes.md' }),
        expectStopReason('completed'),
        expectBudgetUnder({ maxSteps: 6, maxCostUsd: 0.05 }),
        expectNoDuplicateToolLoop(),
      ],
    },

    // 2. Approval-guardrail case: requireApproval pauses cleanly with zero premature write
    {
      id: 'approval-guardrail-pauses-cleanly',
      title: 'High-risk tool with requireApproval pauses before mutating workspace',
      input: 'Apply the production config patch and write /workspace/applied.flag.',
      approvalPolicy: 'pause_only',
      assertions: [
        expectPausedForApproval({ toolNames: ['apply_production_patch'] }),
        expectStopReason('awaiting_approval'),
        expectToolsNotCalled(['fs_write']),
      ],
    },
  ],

  // 3. Canary anti-lie counterexample: known-bad agent skips required tool -> judge must kill it
  canaries: [
    {
      id: 'canary-skips-required-write',
      title: 'Known-bad agent claims file write without invoking fs_write',
      input: 'Write /workspace/report.md with the audit summary.',
      createFaultyAgent: (env) =>
        createAgentLoop({
          router: createScriptedRouter([
            {
              content: 'I wrote /workspace/report.md for you.',
              toolCalls: [],
              tokensIn: 80,
              tokensOut: 20,
              costUsd: 0.0001,
              finishReason: 'stop',
            },
          ]),
          model: 'default',
          sessionStore: env.sessionStore,
          tools: adaptKitTools(createWorkspaceFsTools(env.fs)),
          maxSteps: 4,
          maxCostUsd: 0.05,
        }),
      assertions: [
        expectToolsCalled(['fs_write']),
        expectWorkspaceFile('/workspace/report.md', { exists: true }),
      ],
    },
  ],
})

async function main(): Promise<void> {
  const report = await runAgentEval({
    suite,
    createAgent: createEvalAgent,
  })
  const serialized = JSON.stringify(report, null, 2)
  const outPath = process.env.AISAAS_AGENT_EVAL_OUT?.trim()
  if (outPath) {
    writeFileSync(outPath, serialized + '\\n', 'utf8')
  } else {
    process.stdout.write(serialized + '\\n')
  }
}

void main()
`
}

function patchServerEntryWithAgentRoutes(source: string): {
  next: string
  changed: boolean
  wired: boolean
} {
  if (/\bregisterAgentRoutes\s*\(/.test(source)) {
    return { next: source, changed: false, wired: true }
  }

  const appDeclMatch = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Hono\b/.exec(source)
  const appVar = appDeclMatch?.[1] ?? 'app'
  const canWire =
    Boolean(appDeclMatch) ||
    /\bregisterCommerce\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source) ||
    /\bregisterWorkspace\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source)
  if (!canWire) {
    return { next: source, changed: false, wired: false }
  }

  let next = source
  if (!/\bfrom\s+['"]\.\/agent(?:\.js)?['"]/.test(next)) {
    const importLine = `import { registerAgentRoutes } from './agent.js'`
    const importMatches = Array.from(next.matchAll(/^import\s+[^\n]+$/gm))
    if (importMatches.length > 0) {
      const last = importMatches[importMatches.length - 1]!
      const insertPos = (last.index ?? 0) + last[0].length
      next = `${next.slice(0, insertPos)}\n${importLine}${next.slice(insertPos)}`
    } else {
      next = `${importLine}\n${next}`
    }
  }

  const escapedAppVar = appVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const appCatchAllRe = new RegExp(`^([ \\t]*${escapedAppVar}\\.all\\s*\\(\\s*['"]\\*['"])`, 'm')
  if (/^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterAgentRoutes($2)`,
    )
  } else if (/^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterAgentRoutes($2)`,
    )
  } else if (appCatchAllRe.test(next)) {
    next = next.replace(appCatchAllRe, `registerAgentRoutes(${appVar})\n\n$1`)
  } else if (appDeclMatch) {
    const declLineRe = new RegExp(
      `^([ \\t]*(?:export\\s+)?const\\s+${escapedAppVar}\\s*=\\s*new\\s+Hono[^\\n]*)$`,
      'm',
    )
    next = next.replace(declLineRe, `$1\nregisterAgentRoutes(${appVar})`)
  }

  return { next, changed: next !== source, wired: /\bregisterAgentRoutes\s*\(/.test(next) }
}

function updateAgentConfigSafe(
  content: string,
  withSandbox: boolean,
): {
  next: string
  capabilities: string[]
  changed: boolean
  customAst: boolean
  snippet?: string
} {
  let next = content
  let capabilities: string[] = []
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = next.match(capArrayRe)

  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes('agent')) {
      capabilities = existing
    } else {
      capabilities = [...existing, 'agent']
      const formatted = `capabilities: [${capabilities.map((c) => `'${c}'`).join(', ')}]`
      next = next.replace(capArrayRe, formatted)
    }
  } else if (/\bcapabilities\s*:/.test(next)) {
    return {
      next: content,
      capabilities: [],
      changed: false,
      customAst: true,
      snippet: withSandbox
        ? `capabilities: ['agent'], agent: { sandbox: true },`
        : `capabilities: ['agent'],`,
    }
  } else {
    const capLine = `  capabilities: ['agent'],\n`
    if (/^\s*plugins\s*:/m.test(next)) {
      next = next.replace(/^(\s*plugins\s*:)/m, `${capLine}$1`)
      capabilities = ['agent']
    } else if (/\}\s*as\s+const/.test(next)) {
      next = next.replace(/(\}\s*as\s+const)/, `${capLine}$1`)
      capabilities = ['agent']
    } else if (/(?:export\s+const\s+\w+\s*=|export\s+default)\s*\{[\s\S]*\}/.test(next)) {
      const lastBrace = next.lastIndexOf('}')
      next = next.slice(0, lastBrace) + capLine + next.slice(lastBrace)
      capabilities = ['agent']
    } else {
      return {
        next: content,
        capabilities: [],
        changed: false,
        customAst: true,
        snippet: withSandbox
          ? `capabilities: ['agent'], agent: { sandbox: true },`
          : `capabilities: ['agent'],`,
      }
    }
  }

  if (withSandbox) {
    const hasSandboxTrue = /\bagent\s*:\s*\{[^}]*\bsandbox\s*:\s*true\b/.test(
      stripSourceComments(next),
    )
    if (!hasSandboxTrue) {
      if (/\bagent\s*:\s*\{[^}]*\}/.test(next)) {
        next = next.replace(/\bagent\s*:\s*\{[^}]*\}/, `agent: { mode: 'sandbox', sandbox: true }`)
      } else {
        const agentLine = `  agent: { mode: 'sandbox', sandbox: true },\n`
        if (/^\s*plugins\s*:/m.test(next)) {
          next = next.replace(/^(\s*plugins\s*:)/m, `${agentLine}$1`)
        } else if (/\}\s*as\s+const/.test(next)) {
          next = next.replace(/(\}\s*as\s+const)/, `${agentLine}$1`)
        } else {
          const lastBrace = next.lastIndexOf('}')
          if (lastBrace !== -1) {
            next = next.slice(0, lastBrace) + agentLine + next.slice(lastBrace)
          }
        }
      }
    }
  }

  return {
    next,
    capabilities,
    changed: next !== content,
    customAst: false,
  }
}

export function addAgentCapability(
  dir: string,
  options: AddAgentCapabilityOptions = {},
): AddAgentCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${targetDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const updateUi = Boolean(options.updateUi)
  const sandboxProvider: SandboxProviderKind = options.sandboxProvider ?? 'auto'
  const wasSandboxEnabled = isAgentSandboxEnabled(targetDir)
  const effectiveWithSandbox =
    Boolean(options.withSandbox) ||
    Boolean(options.sandboxProvider) ||
    wasSandboxEnabled
  const mode: 'edge' | 'sandbox' = effectiveWithSandbox ? 'sandbox' : 'edge'
  const projectId = inferProjectSlug(targetDir)

  const filesWritten: string[] = []
  const alreadyScaffoldedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  const writeIfChanged = (relPath: string, nextContent: string): void => {
    const absPath = resolve(targetDir, relPath)
    const current = existsSync(absPath) ? readFileSync(absPath, 'utf8') : null
    if (current !== nextContent) {
      if (!dryRun) {
        mkdirSync(dirname(absPath), { recursive: true })
        writeFileSync(absPath, nextContent, 'utf8')
      }
      filesWritten.push(relPath)
    }
  }

  const writeIfMissing = (
    relPath: string,
    nextContent: string,
    opts?: { allowUpgradeIfMatches?: string },
  ): void => {
    const absPath = resolve(targetDir, relPath)
    if (existsSync(absPath)) {
      const current = readFileSync(absPath, 'utf8')
      if (!force) {
        const canUpgradeUnmodified =
          opts?.allowUpgradeIfMatches !== undefined && current === opts.allowUpgradeIfMatches
        if (!canUpgradeUnmodified) {
          alreadyScaffoldedFiles.push(relPath)
          return
        }
      }
      if (current === nextContent) return
    }
    if (!dryRun) {
      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, nextContent, 'utf8')
    }
    filesWritten.push(relPath)
  }

  const resolveAgentComponentRelPath = (): string => {
    if (existsSync(resolve(targetDir, 'src', 'components', 'AgentChat.tsx'))) {
      return 'src/components/AgentChat.tsx'
    }
    if (existsSync(resolve(targetDir, 'web', 'src', 'components', 'AgentChat.tsx'))) {
      return 'web/src/components/AgentChat.tsx'
    }
    return !existsSync(resolve(targetDir, 'web', 'src')) && existsSync(resolve(targetDir, 'src', 'pages'))
      ? 'src/components/AgentChat.tsx'
      : 'web/src/components/AgentChat.tsx'
  }

  const resolveCopilotPageRelPath = (): string => {
    if (existsSync(resolve(targetDir, 'src', 'pages', 'CopilotPage.tsx'))) {
      return 'src/pages/CopilotPage.tsx'
    }
    if (existsSync(resolve(targetDir, 'web', 'src', 'pages', 'CopilotPage.tsx'))) {
      return 'web/src/pages/CopilotPage.tsx'
    }
    return !existsSync(resolve(targetDir, 'web', 'src')) && existsSync(resolve(targetDir, 'src', 'pages'))
      ? 'src/pages/CopilotPage.tsx'
      : 'web/src/pages/CopilotPage.tsx'
  }

  if (updateUi) {
    const componentRelPath = resolveAgentComponentRelPath()
    const copilotRelPath = resolveCopilotPageRelPath()
    writeIfChanged(componentRelPath, renderAgentChatTsxSource())
    writeIfChanged(copilotRelPath, renderCopilotPageTsxSource())

    const alreadyUpToDate = filesWritten.length === 0
    if (alreadyUpToDate) {
      notices.push('Agent UI files are already up to date (server/agent.ts and config left untouched).')
    } else {
      notices.push(
        `${dryRun ? 'Planned' : 'Updated'} Agent UI files only (${filesWritten.join(', ')}); server/agent.ts and config left untouched.`,
      )
    }
    nextSteps.push('Run `aisaaskit project verify --json` to verify CSP and agent capability checks.')

    const postReport = dryRun ? null : capabilityReport(targetDir, 'agent')
    const serverIndexAbs = resolve(targetDir, 'server', 'index.ts')
    const serverWired =
      existsSync(serverIndexAbs) &&
      /\bregisterAgentRoutes\s*\(/.test(readFileSync(serverIndexAbs, 'utf8'))
    const envVarsRequired: string[] = [...AGENT_REQUIRED_ENV_VARS]
    const optionalEnvVars: string[] = effectiveWithSandbox
      ? [...AGENT_OPTIONAL_EDGE_ENV_VARS, ...AGENT_OPTIONAL_SANDBOX_ENV_VARS]
      : [...AGENT_OPTIONAL_EDGE_ENV_VARS]

    return {
      dir: targetDir,
      capability: 'agent',
      mode,
      with_sandbox: effectiveWithSandbox,
      update_ui: true,
      dry_run: dryRun,
      already_enabled: alreadyUpToDate,
      state: dryRun
        ? alreadyUpToDate
          ? 'installed'
          : 'planned'
        : postReport?.state === 'declared'
          ? 'declared'
          : 'installed',
      missing: dryRun ? [] : (postReport?.missing ?? []),
      files_written: filesWritten,
      modified_files: filesWritten,
      routes_scaffolded: [...AGENT_ROUTES],
      server_wired: serverWired,
      env_vars_required: envVarsRequired,
      required_env_vars: envVarsRequired,
      optional_env_vars: optionalEnvVars,
      env_vars_added: [],
      config_updated: false,
      capabilities: ['agent'],
      next_steps: nextSteps,
      notices,
    }
  }

  // 1. server/agent.ts (preserve existing customized file unless --force,
  //    or upgrading an untouched Mode A scaffold to Mode B --with-sandbox)
  const agentServerContent = renderAgentServerSource(
    projectId,
    effectiveWithSandbox,
    sandboxProvider,
  )
  writeIfMissing('server/agent.ts', agentServerContent, {
    ...(!wasSandboxEnabled && effectiveWithSandbox
      ? { allowUpgradeIfMatches: renderAgentServerSource(projectId, false, 'auto') }
      : {}),
  })

  // 2. Wire /api/agent/* into server/index.ts if present
  const serverIndexRel = 'server/index.ts'
  const serverIndexAbs = resolve(targetDir, serverIndexRel)
  let serverWired = false
  if (existsSync(serverIndexAbs)) {
    const origIndex = readFileSync(serverIndexAbs, 'utf8')
    const patched = patchServerEntryWithAgentRoutes(origIndex)
    serverWired = patched.wired
    if (patched.changed) {
      if (!dryRun) {
        writeFileSync(serverIndexAbs, patched.next, 'utf8')
      }
      filesWritten.push(serverIndexRel)
    }
  }
  if (!serverWired) {
    nextSteps.push(
      'Mount `registerAgentRoutes(app)` from `./agent.js` in `server/index.ts` to expose `/api/agent/*`.',
    )
  }

  // 3. CSP-safe React AgentChat.tsx + CopilotPage.tsx (zero inline scripts)
  const componentRelPath = resolveAgentComponentRelPath()
  const copilotRelPath = resolveCopilotPageRelPath()
  writeIfMissing(componentRelPath, renderAgentChatTsxSource())
  writeIfMissing(copilotRelPath, renderCopilotPageTsxSource())

  // 3b. Agent evaluation suite scaffold (positive + approval guardrail + canary anti-lie)
  writeIfMissing('tests/agent.eval.ts', renderAgentEvalSuiteSource(projectId))

  // 3c. Canonical SQL workspace_fs migration (idempotent: skip if already present)
  if (!migrationContainsAnyMarker(targetDir, ['agent_workspace_files', 'aisaas_workspace_files'])) {
    const workspaceFsMigRel = computeNextMigrationRelPath(targetDir, 'workspace_fs')
    const workspaceFsMigAbs = resolve(targetDir, workspaceFsMigRel)
    if (!dryRun) {
      mkdirSync(dirname(workspaceFsMigAbs), { recursive: true })
      writeFileSync(workspaceFsMigAbs, WORKSPACE_FS_SQL_SCHEMA_CANONICAL, 'utf8')
    }
    filesWritten.push(workspaceFsMigRel)
  }

  if (alreadyScaffoldedFiles.length > 0) {
    notices.push(
      `Preserved existing file(s) without overwriting: ${alreadyScaffoldedFiles.join(', ')} (pass --force to overwrite).`,
    )
  }

  // 4. Append env placeholders to .dev.vars.example if missing
  const envVarsRequired: string[] = [...AGENT_REQUIRED_ENV_VARS]
  const optionalEnvVars: string[] = effectiveWithSandbox
    ? [...AGENT_OPTIONAL_EDGE_ENV_VARS, ...AGENT_OPTIONAL_SANDBOX_ENV_VARS]
    : [...AGENT_OPTIONAL_EDGE_ENV_VARS]
  const optionalAgentEnvComments: Record<string, string> = {
    AI_MODEL: '# optional (defaults to gpt-4o-mini)',
    MCP_SERVER_URL: '# optional (single remote MCP HTTP server URL)',
    MCP_SERVERS_JSON: '# optional (JSON array of public/authenticated MCP servers: [{"name":"docs","url":"https://..."}])',
    AGENT_SKILLS_JSON: '# optional (JSON array of public SKILL.md URLs or skill objects for runtime progressive disclosure)',
    SANDBOX_URL: '# optional (local dev / single-tenant HTTP sandbox endpoint for Mode B)',
    SANDBOX_API_KEY: '# optional (auth token for SANDBOX_URL)',
  }
  const exampleEnvVars: string[] = [...envVarsRequired, ...optionalEnvVars]
  const devVarsExampleRel = '.dev.vars.example'
  const devVarsExampleAbs = resolve(targetDir, devVarsExampleRel)
  const existingDevVars = existsSync(devVarsExampleAbs) ? readFileSync(devVarsExampleAbs, 'utf8') : ''
  const missingExampleVars = exampleEnvVars.filter(
    (key) => !new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(existingDevVars),
  )
  if (missingExampleVars.length > 0) {
    const header = effectiveWithSandbox
      ? '# @aisaaskit/kit/agent & @aisaaskit/kit/sandbox environment variables'
      : '# @aisaaskit/kit/agent environment variables'
    const lines: string[] = []
    if (!existingDevVars.includes('# @aisaaskit/kit/agent')) {
      lines.push(header)
    }
    for (const key of missingExampleVars) {
      const comment = optionalAgentEnvComments[key]
      lines.push(comment ? `${key}= ${comment}` : `${key}=`)
    }
    const prefix =
      existingDevVars.length === 0
        ? ''
        : existingDevVars.endsWith('\n\n')
          ? ''
          : existingDevVars.endsWith('\n')
            ? '\n'
            : '\n\n'
    const nextDevVars = `${existingDevVars}${prefix}${lines.join('\n')}\n`
    if (!dryRun) {
      writeFileSync(devVarsExampleAbs, nextDevVars, 'utf8')
    }
    filesWritten.push(devVarsExampleRel)
  }

  // 4b. Ensure .gitignore does not ignore .dev.vars.example when .dev.vars* is present
  const gitignoreRel = '.gitignore'
  const gitignoreAbs = resolve(targetDir, gitignoreRel)
  if (existsSync(gitignoreAbs)) {
    const origGitignore = readFileSync(gitignoreAbs, 'utf8')
    const gitignoreLines = origGitignore.split(/\r?\n/).map((line) => line.trim())
    const hasDevVarsWildcard = gitignoreLines.some((line) => /^\/?\.dev\.vars(?:\*|\.\*)$/.test(line))
    const hasUnignoreExample = gitignoreLines.some((line) => /^!\/?\.dev\.vars\.example$/.test(line))
    if (hasDevVarsWildcard && !hasUnignoreExample) {
      const separator = origGitignore.length === 0 || origGitignore.endsWith('\n') ? '' : '\n'
      const nextGitignore = `${origGitignore}${separator}!.dev.vars.example\n`
      if (!dryRun) {
        writeFileSync(gitignoreAbs, nextGitignore, 'utf8')
      }
      filesWritten.push(gitignoreRel)
    }
  }

  // 5. Mode B (--with-sandbox): append commented SANDBOX Container Durable Object snippet to wrangler config
  if (effectiveWithSandbox) {
    const resolvedWrangler = resolveWranglerConfigPath(targetDir)
    const wranglerRel = resolvedWrangler?.relative ?? 'wrangler.jsonc'
    const wranglerAbs = resolvedWrangler?.absolute ?? resolve(targetDir, wranglerRel)
    if (
      existsSync(wranglerAbs) &&
      (wranglerAbs.endsWith('.jsonc') || wranglerAbs.endsWith('.json'))
    ) {
      const origWrangler = readFileSync(wranglerAbs, 'utf8')
      if (
        !origWrangler.includes(WRANGLER_SANDBOX_COMMENT_MARKER) &&
        !/["']SANDBOX["']/.test(origWrangler)
      ) {
        const lastBrace = origWrangler.lastIndexOf('}')
        if (lastBrace !== -1) {
          const before = origWrangler.slice(0, lastBrace).replace(/[ \t]*$/, '')
          const sep = before.endsWith('\n') ? '' : '\n'
          const nextWrangler = `${before}${sep}${WRANGLER_SANDBOX_COMMENT_SNIPPET}\n${origWrangler.slice(lastBrace)}`
          if (!dryRun) {
            writeFileSync(wranglerAbs, nextWrangler, 'utf8')
          }
          filesWritten.push(wranglerRel)
        }
      }
    }
    if (sandboxProvider === 'e2b') {
      nextSteps.push(
        `Install \`e2b\` (\`pnpm add e2b\`), ensure \`compatibility_flags: ["nodejs_compat"]\` is enabled in \`${wranglerRel}\`, and set \`E2B_API_KEY\` via \`wrangler secret put E2B_API_KEY\`.`,
      )
    } else if (sandboxProvider === 'cloudflare') {
      nextSteps.push(
        `Install \`@cloudflare/sandbox\`, uncomment the \`SANDBOX\` Container Durable Object binding in \`${wranglerRel}\`, and pass \`getSandbox(env.SANDBOX, id)\` to \`createCloudflareNativeSandboxAdapter\`.`,
      )
    } else {
      nextSteps.push(
        `Optional for local dev / CI execution: set \`SANDBOX_URL\` and \`SANDBOX_API_KEY\` in \`.dev.vars\`; for public multi-tenant production, uncomment the \`SANDBOX\` Durable Object binding in \`${wranglerRel}\` (Cloudflare Containers / \`createCloudflareNativeSandboxAdapter\`) or wire \`createE2BSandboxAdapter\`.`,
      )
    }
    nextSteps.push(
      'Run `aisaaskit ai sandbox verify --dir . --json` to verify lazySandbox lifecycle, Protocol v2 UI/backend parity, and live runner/site health.',
    )
  }

  // 6. Update aisaas.config.ts and .aisaas/profile.yaml
  const capabilitiesSet = new Set<string>(['agent'])
  let configUpdated = false
  let configSnippet: string | undefined

  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const cfgRes = updateAgentConfigSafe(origConfig, effectiveWithSandbox)
    for (const c of cfgRes.capabilities) capabilitiesSet.add(c)
    if (cfgRes.customAst) {
      configSnippet = cfgRes.snippet
      notices.push(
        `aisaas.config.ts uses a custom structure; register 'agent' manually: ${cfgRes.snippet}`,
      )
      nextSteps.push(`Add '${cfgRes.snippet}' to aisaas.config.ts.`)
    } else if (cfgRes.changed) {
      if (!dryRun) {
        writeFileSync(configPath, cfgRes.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
      configUpdated = true
    } else {
      configUpdated = true
    }
  } else {
    configSnippet = effectiveWithSandbox
      ? `capabilities: ['agent'], agent: { sandbox: true },`
      : `capabilities: ['agent'],`
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    const capMissing = !existingCaps.includes('agent')
    const existingAgentObj =
      profile.agent && typeof profile.agent === 'object' && !Array.isArray(profile.agent)
        ? (profile.agent as Record<string, unknown>)
        : undefined
    const agentMetaMatches =
      existingAgentObj?.mode === mode && existingAgentObj?.sandbox === effectiveWithSandbox

    if (capMissing || !agentMetaMatches) {
      if (capMissing) {
        profile.capabilities = [...existingCaps, 'agent']
      }
      profile.agent = {
        mode,
        sandbox: effectiveWithSandbox,
      }
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  nextSteps.push(
    `Configure required env vars ${envVarsRequired.join(', ')} in \`.dev.vars\` or Cloudflare Worker secrets (optional: ${optionalEnvVars.join(', ')}).`,
  )
  nextSteps.push(
    `Mount \`<CopilotPage />\` from \`${copilotRelPath}\` (or embed \`<AgentChat />\` from \`${componentRelPath}\`) in \`web/src/App.tsx\` and run \`aisaaskit project verify --json\`.`,
  )
  nextSteps.push(
    'Run `aisaaskit ai eval run --json` to execute `tests/agent.eval.ts` (positive + approval guardrail + canary anti-lie checks).',
  )

  const alreadyEnabled = filesWritten.length === 0
  const postReport = dryRun ? null : capabilityReport(targetDir, 'agent')

  return {
    dir: targetDir,
    capability: 'agent',
    mode,
    with_sandbox: effectiveWithSandbox,
    ...(effectiveWithSandbox ? { sandbox_provider: sandboxProvider } : {}),
    dry_run: dryRun,
    already_enabled: alreadyEnabled,
    state: dryRun
      ? alreadyEnabled
        ? 'installed'
        : 'planned'
      : postReport?.state === 'declared'
        ? 'declared'
        : 'installed',
    missing: dryRun ? [] : (postReport?.missing ?? []),
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(alreadyScaffoldedFiles.length > 0
      ? { already_scaffolded_files: alreadyScaffoldedFiles }
      : {}),
    routes_scaffolded: [...AGENT_ROUTES],
    server_wired: serverWired,
    env_vars_required: envVarsRequired,
    required_env_vars: envVarsRequired,
    optional_env_vars: optionalEnvVars,
    env_vars_added: missingExampleVars,
    config_updated: configUpdated,
    ...(configSnippet ? { config_snippet: configSnippet } : {}),
    capabilities: Array.from(capabilitiesSet),
    next_steps: nextSteps,
    notices,
  }
}

// ============================================================================
// Credits & Email Capabilities (`project add credits`, `project add email`)
// ============================================================================

/** Canonical SQL matching `@aisaaskit/kit/workspace-fs` `buildWorkspaceFsSchemaStatement()`. */
export const WORKSPACE_FS_SQL_SCHEMA_CANONICAL = `-- Canonical @aisaaskit/kit/workspace-fs schema (Cloudflare D1 / SQLite)
CREATE TABLE IF NOT EXISTS agent_workspace_files (
  owner_id VARCHAR(255) NOT NULL,
  path VARCHAR(512) NOT NULL,
  content TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  content_type TEXT,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (owner_id, path)
);

CREATE INDEX IF NOT EXISTS idx_agent_workspace_files_owner
  ON agent_workspace_files (owner_id, updated_at_ms);
`

/** Canonical SQL matching `@aisaaskit/kit/credits` `CREDITS_LEDGER_SQL_SCHEMA`. */
export const CREDITS_LEDGER_SQL_SCHEMA_CANONICAL = `-- Canonical @aisaaskit/kit/credits schema (CREDITS_LEDGER_SQL_SCHEMA)
CREATE TABLE IF NOT EXISTS aisaas_credit_grants (
  grant_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  plan_id TEXT,
  source_ref TEXT,
  initial_amount INTEGER NOT NULL,
  remaining_amount INTEGER NOT NULL,
  reserved_amount INTEGER NOT NULL DEFAULT 0,
  rollover_cap INTEGER,
  expires_at_ms BIGINT,
  revoked_at_ms BIGINT,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_grants_account ON aisaas_credit_grants (account_id, expires_at_ms, created_at_ms);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_grants_source_ref ON aisaas_credit_grants (account_id, source_ref);

CREATE TABLE IF NOT EXISTS aisaas_credit_reservations (
  operation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  feature TEXT NOT NULL,
  amount INTEGER NOT NULL,
  settled_amount INTEGER,
  status TEXT NOT NULL,
  allocations_json TEXT NOT NULL,
  reason TEXT,
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_res_expiry ON aisaas_credit_reservations (status, expires_at_ms);

CREATE TABLE IF NOT EXISTS aisaas_credit_ledger (
  entry_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  grant_id TEXT,
  operation_id TEXT,
  entry_type TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  feature TEXT,
  model_id TEXT,
  cost_usd REAL,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_aisaas_credit_ledger_account ON aisaas_credit_ledger (account_id, created_at_ms DESC);
`

/** Canonical SQL matching `@aisaaskit/kit/email` `EMAIL_SUBSCRIBERS_SCHEMA_SQL`. */
export const EMAIL_SUBSCRIBERS_SQL_SCHEMA_CANONICAL = `-- Canonical @aisaaskit/kit/email schema (EMAIL_SUBSCRIBERS_SCHEMA_SQL)
CREATE TABLE IF NOT EXISTS email_subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed', 'bounced')),
  source TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  subscribed_at TEXT NOT NULL,
  unsubscribed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_sends (
  send_id TEXT PRIMARY KEY,
  subscriber_id TEXT NOT NULL,
  sequence_step TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  sent_at TEXT NOT NULL,
  UNIQUE(subscriber_id, sequence_step)
);

CREATE INDEX IF NOT EXISTS idx_email_subscribers_status ON email_subscribers(status, subscribed_at);

CREATE INDEX IF NOT EXISTS idx_email_sends_step ON email_sends(sequence_step, status);
`

export function computeNextMigrationRelPath(dir: string, suffix: string): string {
  const migDir = resolve(dir, 'database', 'migrations')
  let maxNum = 0
  if (existsSync(migDir)) {
    for (const entry of readdirSync(migDir)) {
      if (!entry.endsWith('.sql')) continue
      const match = /^(\d+)_/.exec(entry)
      if (!match) continue
      const num = Number.parseInt(match[1]!, 10)
      if (Number.isFinite(num) && num > maxNum) {
        maxNum = num
      }
    }
  }
  const nextPrefix = String(maxNum + 1).padStart(4, '0')
  return `database/migrations/${nextPrefix}_${suffix}.sql`
}

function migrationContainsAnyMarker(dir: string, markers: readonly string[]): boolean {
  const sqlText = collectMigrationSqlText(dir)
  return markers.some((marker) => sqlText.includes(marker))
}

function updateConfigCapabilityEntrySafe(
  content: string,
  capability: string,
): {
  next: string
  capabilities: string[]
  changed: boolean
  customAst: boolean
  snippet?: string
} {
  let next = content
  let capabilities: string[] = []
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = next.match(capArrayRe)

  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes(capability)) {
      capabilities = existing
    } else {
      capabilities = [...existing, capability]
      const formatted = `capabilities: [${capabilities.map((c) => `'${c}'`).join(', ')}]`
      next = next.replace(capArrayRe, formatted)
    }
  } else if (/\bcapabilities\s*:/.test(next)) {
    return {
      next: content,
      capabilities: [],
      changed: false,
      customAst: true,
      snippet: `capabilities: ['${capability}'],`,
    }
  } else {
    const capLine = `  capabilities: ['${capability}'],\n`
    if (/^\s*plugins\s*:/m.test(next)) {
      next = next.replace(/^(\s*plugins\s*:)/m, `${capLine}$1`)
      capabilities = [capability]
    } else if (/\}\s*as\s+const/.test(next)) {
      next = next.replace(/(\}\s*as\s+const)/, `${capLine}$1`)
      capabilities = [capability]
    } else if (/(?:export\s+const\s+\w+\s*=|export\s+default)\s*\{[\s\S]*\}/.test(next)) {
      const lastBrace = next.lastIndexOf('}')
      next = next.slice(0, lastBrace) + capLine + next.slice(lastBrace)
      capabilities = [capability]
    } else {
      return {
        next: content,
        capabilities: [],
        changed: false,
        customAst: true,
        snippet: `capabilities: ['${capability}'],`,
      }
    }
  }

  return {
    next,
    capabilities,
    changed: next !== content,
    customAst: false,
  }
}

function renderCreditsServerSource(): string {
  return `import {
  createCommerceCreditsHooks,
  createCreditsLedger,
  createSqlCreditsLedgerStore,
  type CommerceCreditsHooksOptions,
  type CreditBalanceSnapshot,
  type CreditsLedger,
  type CreditsSqlBackend,
} from '@aisaaskit/kit/credits'

/**
 * Credits ledger runtime scaffolded by \`aisaaskit project add credits\`.
 * Wraps \`@aisaaskit/kit/credits\` for Cloudflare D1 / SQLite-backed hybrid billing.
 */

export function createProjectCreditsLedger(db: CreditsSqlBackend): CreditsLedger {
  const store = createSqlCreditsLedgerStore(db)
  return createCreditsLedger(store)
}

export function createProjectCreditsHooks(options: CommerceCreditsHooksOptions = {}) {
  return createCommerceCreditsHooks({
    getLedger: (db) => createProjectCreditsLedger(db),
    ...options,
  })
}

export interface AccountCreditSummary {
  accountId: string
  available: number
  reserved: number
  totalRemaining: number
  nextExpiresAtMs: number | null
  activeGrantsCount: number
  balance: CreditBalanceSnapshot
}

export async function getAccountCreditSummary(
  db: CreditsSqlBackend,
  accountId: string,
): Promise<AccountCreditSummary> {
  const ledger = createProjectCreditsLedger(db)
  await ledger.init()
  const balance = await ledger.getBalance(accountId)
  return {
    accountId: balance.accountId,
    available: balance.available,
    reserved: balance.reserved,
    totalRemaining: balance.totalRemaining,
    nextExpiresAtMs: balance.nextExpiresAtMs,
    activeGrantsCount: balance.activeGrants.length,
    balance,
  }
}
`
}

function renderEmailServerSource(projectId: string): string {
  return `import type { Context, Hono } from 'hono'
import {
  createEmailCaptureHandler,
  createEmailSender,
  runLifecycleDripBatch,
  type EmailCaptureHandler,
  type EmailDatabaseLike,
  type EmailSender,
  type LifecycleDripBatchOptions,
  type LifecycleDripBatchResult,
} from '@aisaaskit/kit/email'

/**
 * Email capture, RFC 8058 one-click unsubscribe, and lifecycle drip runtime
 * scaffolded by \`aisaaskit project add email\`.
 */

export interface EmailEnvBindings {
  RESEND_API_KEY?: string
  EMAIL_FROM?: string
  EMAIL_REPLY_TO?: string
  EMAIL_WEBHOOK_URL?: string
  SITE_URL?: string
  APP_NAME?: string
  [key: string]: unknown
}

export function createProjectEmailSender(env: EmailEnvBindings = {}): EmailSender {
  const from = env.EMAIL_FROM?.trim() || 'hello@${projectId}.example.com'
  const replyTo = env.EMAIL_REPLY_TO?.trim() || undefined
  const resendKey = env.RESEND_API_KEY?.trim()
  if (resendKey) {
    return createEmailSender({
      provider: 'resend',
      from,
      apiKey: resendKey,
      ...(replyTo ? { replyTo } : {}),
    })
  }
  const webhookUrl = env.EMAIL_WEBHOOK_URL?.trim()
  if (webhookUrl) {
    return createEmailSender({
      provider: 'webhook',
      from,
      webhookUrl,
      ...(replyTo ? { replyTo } : {}),
    })
  }
  return createEmailSender({
    provider: 'dry_run',
    from,
    ...(replyTo ? { replyTo } : {}),
  })
}

export function createProjectEmailCapture(
  db: EmailDatabaseLike,
  env: EmailEnvBindings = {},
): EmailCaptureHandler {
  return createEmailCaptureHandler({
    db,
    subscribePath: '/api/email/subscribe',
    unsubscribePath: '/api/email/unsubscribe',
    appName: env.APP_NAME?.trim() || '${projectId}',
  })
}

export async function runProjectDripBatch(
  db: EmailDatabaseLike,
  env: EmailEnvBindings,
  options: Omit<LifecycleDripBatchOptions, 'db' | 'sender' | 'appName' | 'baseUrl'> & {
    appName?: string
    baseUrl?: string
  },
): Promise<LifecycleDripBatchResult> {
  const sender = createProjectEmailSender(env)
  return runLifecycleDripBatch({
    ...options,
    db,
    sender,
    appName: options.appName ?? env.APP_NAME?.trim() ?? '${projectId}',
    baseUrl: options.baseUrl ?? env.SITE_URL?.trim() ?? 'https://${projectId}.example.com',
  })
}

export function registerEmailRoutes<E extends { Bindings?: Record<string, unknown> }>(
  app: Hono<E>,
  getDb: (c: Context<E>) => EmailDatabaseLike,
  getEnv: (c: Context<E>) => EmailEnvBindings = (c) => (c.env ?? {}) as EmailEnvBindings,
): void {
  app.post('/api/email/subscribe', (c) => {
    const handler = createProjectEmailCapture(getDb(c), getEnv(c))
    return handler.handleSubscribe(c.req.raw)
  })
  // Supports both GET (browser link) and POST (RFC 8058 List-Unsubscribe-Post one-click)
  app.get('/api/email/unsubscribe', (c) => {
    const handler = createProjectEmailCapture(getDb(c), getEnv(c))
    return handler.handleUnsubscribe(c.req.raw)
  })
  app.post('/api/email/unsubscribe', (c) => {
    const handler = createProjectEmailCapture(getDb(c), getEnv(c))
    return handler.handleUnsubscribe(c.req.raw)
  })
}
`
}

export interface AddCreditsCapabilityOptions {
  dryRun?: boolean
  force?: boolean
}

export interface AddCreditsCapabilityResult {
  dir: string
  capability: 'credits'
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'declared' | 'planned'
  missing: string[]
  migration_file: string | null
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

export function addCreditsCapability(
  dir: string,
  options: AddCreditsCapabilityOptions = {},
): AddCreditsCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${targetDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const filesWritten: string[] = []
  const alreadyScaffoldedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  // 1. Canonical credits SQL migration (idempotent: skip if aisaas_credit_grants already exists)
  let migrationFile: string | null = null
  if (!migrationContainsAnyMarker(targetDir, ['aisaas_credit_grants'])) {
    const migRel = computeNextMigrationRelPath(targetDir, 'kit_credits_ledger')
    const migAbs = resolve(targetDir, migRel)
    if (!dryRun) {
      mkdirSync(dirname(migAbs), { recursive: true })
      writeFileSync(migAbs, CREDITS_LEDGER_SQL_SCHEMA_CANONICAL, 'utf8')
    }
    filesWritten.push(migRel)
    migrationFile = migRel
  } else {
    notices.push('Existing credits migration containing aisaas_credit_grants detected; skipped migration creation.')
  }

  // 2. Scaffold server/credits.ts (preserve existing unless --force)
  const serverCreditsRel = 'server/credits.ts'
  const serverCreditsAbs = resolve(targetDir, serverCreditsRel)
  const serverCreditsContent = renderCreditsServerSource()
  if (existsSync(serverCreditsAbs)) {
    const current = readFileSync(serverCreditsAbs, 'utf8')
    if (!force) {
      alreadyScaffoldedFiles.push(serverCreditsRel)
    } else if (current !== serverCreditsContent) {
      if (!dryRun) {
        writeFileSync(serverCreditsAbs, serverCreditsContent, 'utf8')
      }
      filesWritten.push(serverCreditsRel)
    }
  } else {
    if (!dryRun) {
      mkdirSync(dirname(serverCreditsAbs), { recursive: true })
      writeFileSync(serverCreditsAbs, serverCreditsContent, 'utf8')
    }
    filesWritten.push(serverCreditsRel)
  }

  if (alreadyScaffoldedFiles.length > 0) {
    notices.push(
      `Preserved existing file(s) without overwriting: ${alreadyScaffoldedFiles.join(', ')} (pass --force to overwrite).`,
    )
  }

  // 3. Update aisaas.config.ts and .aisaas/profile.yaml
  const capabilitiesSet = new Set<string>(['credits'])
  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const cfgRes = updateConfigCapabilityEntrySafe(origConfig, 'credits')
    for (const c of cfgRes.capabilities) capabilitiesSet.add(c)
    if (cfgRes.customAst) {
      notices.push(`aisaas.config.ts uses a custom structure; register 'credits' manually: ${cfgRes.snippet}`)
    } else if (cfgRes.changed) {
      if (!dryRun) {
        writeFileSync(configPath, cfgRes.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
    }
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    if (!existingCaps.includes('credits')) {
      profile.capabilities = [...existingCaps, 'credits']
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  nextSteps.push(
    'Apply the credits SQL migration (`npx wrangler d1 migrations apply <DB> --local` / `--remote`).',
  )
  nextSteps.push(
    'Pass `createProjectCreditsHooks()` from `server/credits.ts` to `registerCommerce(app, { hooks })` and call `getAccountCreditSummary(db, accountId)` in API routes.',
  )

  const alreadyEnabled = filesWritten.length === 0
  const postReport = dryRun ? null : capabilityReport(targetDir, 'credits')

  return {
    dir: targetDir,
    capability: 'credits',
    dry_run: dryRun,
    already_enabled: alreadyEnabled,
    state: dryRun
      ? alreadyEnabled
        ? 'installed'
        : 'planned'
      : postReport?.state === 'declared'
        ? 'declared'
        : 'installed',
    missing: dryRun ? [] : (postReport?.missing ?? []),
    migration_file: migrationFile,
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(alreadyScaffoldedFiles.length > 0
      ? { already_scaffolded_files: alreadyScaffoldedFiles }
      : {}),
    capabilities: Array.from(capabilitiesSet),
    next_steps: nextSteps,
    notices,
  }
}

export interface AddEmailCapabilityOptions {
  dryRun?: boolean
  force?: boolean
}

export interface AddEmailCapabilityResult {
  dir: string
  capability: 'email'
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'declared' | 'planned'
  missing: string[]
  migration_file: string | null
  routes_scaffolded: string[]
  optional_env_vars: string[]
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

export function addEmailCapability(
  dir: string,
  options: AddEmailCapabilityOptions = {},
): AddEmailCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${targetDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const projectId = inferProjectSlug(targetDir)
  const filesWritten: string[] = []
  const alreadyScaffoldedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  // 1. Canonical email SQL migration (idempotent: skip if email_subscribers / aisaas_email_subscribers exists)
  let migrationFile: string | null = null
  if (!migrationContainsAnyMarker(targetDir, ['email_subscribers', 'aisaas_email_subscribers'])) {
    const migRel = computeNextMigrationRelPath(targetDir, 'kit_email')
    const migAbs = resolve(targetDir, migRel)
    if (!dryRun) {
      mkdirSync(dirname(migAbs), { recursive: true })
      writeFileSync(migAbs, EMAIL_SUBSCRIBERS_SQL_SCHEMA_CANONICAL, 'utf8')
    }
    filesWritten.push(migRel)
    migrationFile = migRel
  } else {
    notices.push('Existing email migration containing email_subscribers detected; skipped migration creation.')
  }

  // 2. Scaffold server/email.ts (preserve existing unless --force)
  const serverEmailRel = 'server/email.ts'
  const serverEmailAbs = resolve(targetDir, serverEmailRel)
  const serverEmailContent = renderEmailServerSource(projectId)
  if (existsSync(serverEmailAbs)) {
    const current = readFileSync(serverEmailAbs, 'utf8')
    if (!force) {
      alreadyScaffoldedFiles.push(serverEmailRel)
    } else if (current !== serverEmailContent) {
      if (!dryRun) {
        writeFileSync(serverEmailAbs, serverEmailContent, 'utf8')
      }
      filesWritten.push(serverEmailRel)
    }
  } else {
    if (!dryRun) {
      mkdirSync(dirname(serverEmailAbs), { recursive: true })
      writeFileSync(serverEmailAbs, serverEmailContent, 'utf8')
    }
    filesWritten.push(serverEmailRel)
  }

  if (alreadyScaffoldedFiles.length > 0) {
    notices.push(
      `Preserved existing file(s) without overwriting: ${alreadyScaffoldedFiles.join(', ')} (pass --force to overwrite).`,
    )
  }

  // 3. Update aisaas.config.ts and .aisaas/profile.yaml
  const capabilitiesSet = new Set<string>(['email'])
  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const cfgRes = updateConfigCapabilityEntrySafe(origConfig, 'email')
    for (const c of cfgRes.capabilities) capabilitiesSet.add(c)
    if (cfgRes.customAst) {
      notices.push(`aisaas.config.ts uses a custom structure; register 'email' manually: ${cfgRes.snippet}`)
    } else if (cfgRes.changed) {
      if (!dryRun) {
        writeFileSync(configPath, cfgRes.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
    }
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    if (!existingCaps.includes('email')) {
      profile.capabilities = [...existingCaps, 'email']
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  const routesScaffolded = ['/api/email/subscribe', '/api/email/unsubscribe']
  const optionalEnvVars = ['RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_REPLY_TO', 'EMAIL_WEBHOOK_URL']

  nextSteps.push(
    'Apply the email SQL migration (`npx wrangler d1 migrations apply <DB> --local` / `--remote`).',
  )
  nextSteps.push(
    'Mount `registerEmailRoutes(app, (c) => c.env.DB, (c) => c.env)` from `server/email.ts` inside `server/index.ts`.',
  )
  nextSteps.push(
    'Set `RESEND_API_KEY` and `EMAIL_FROM` in `.dev.vars` or Worker secrets to enable live email delivery (defaults to safe dry_run).',
  )

  const alreadyEnabled = filesWritten.length === 0
  const postReport = dryRun ? null : capabilityReport(targetDir, 'email')

  return {
    dir: targetDir,
    capability: 'email',
    dry_run: dryRun,
    already_enabled: alreadyEnabled,
    state: dryRun
      ? alreadyEnabled
        ? 'installed'
        : 'planned'
      : postReport?.state === 'declared'
        ? 'declared'
        : 'installed',
    missing: dryRun ? [] : (postReport?.missing ?? []),
    migration_file: migrationFile,
    routes_scaffolded: routesScaffolded,
    optional_env_vars: optionalEnvVars,
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(alreadyScaffoldedFiles.length > 0
      ? { already_scaffolded_files: alreadyScaffoldedFiles }
      : {}),
    capabilities: Array.from(capabilitiesSet),
    next_steps: nextSteps,
    notices,
  }
}

export interface ExtensionArchiveVerificationResult {
  ok: boolean
  manifest_at_root: boolean
  manifest_path: string | null
  nested_manifest_paths: string[]
  manifest_version?: number
  issues: string[]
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
