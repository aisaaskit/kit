/**
 * v0.2.16 "thin template, thick SDK": managed-module detector.
 *
 * Classifies each kit-backed template module of an app as
 *   - `managed`: the app imports the kit module (SDK fixes flow in via `project upgrade`),
 *   - `ejected`: the app carries its own copied implementation (SDK fixes never reach it),
 *   - `absent`:  neither.
 *
 * Detection is purely static (file/import patterns), so it works whether or not the kit
 * module has shipped in the installed @aisaaskit/kit version.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import { resolveTemplatesDir } from '../../core/constants.js'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import { parseYaml } from '../../core/yaml.js'

export type ManagedModuleId =
  | 'commerce'
  | 'tracking-server'
  | 'tracking-browser'
  | 'billing-ui'
  | 'ai-meter'
  | 'shield'
  | 'email'
  | 'flags'
  | 'ssrf'
  | 'telemetry-lite'
export type ManagedModuleStatus = 'managed' | 'ejected' | 'absent'

interface ModuleDef {
  id: ManagedModuleId
  /** Candidate `@aisaaskit/kit/<subpath>` exports (first is canonical). */
  kitSubpaths: string[]
  /** Extra "managed" signals besides importing a kit subpath (e.g. calling a kit mount helper). */
  extraManagedSignals: RegExp[]
  summary: string
  scanRoots: string[]
  managedExts: string[]
  implExts: string[]
  /** Own-implementation signals; a file needs >= minSignals hits (and no kit import) to count as ejected. */
  implSignals: Array<{ id: string; re: RegExp }>
  minSignals: number
  /** Paths (relative to templates/tool-first and the app root) of template copies replaceable by `project adopt <module>`. */
  templateFiles: string[]
  hookPoints: string[]
}

const SRC_EXTS = ['.ts', '.mts', '.js', '.mjs']

export const MANAGED_MODULE_DEFS: readonly ModuleDef[] = [
  {
    id: 'commerce',
    kitSubpaths: ['commerce'],
    extraManagedSignals: [/import\s*\{[^}]*\bregisterCommerce\b[^}]*\}\s*from\s*['"]@aisaaskit\/kit['"]/],
    summary: 'Server commerce (Paddle checkout, webhooks, subscriptions, entitlements)',
    scanRoots: ['server', 'src', 'worker', 'functions'],
    managedExts: SRC_EXTS,
    implExts: SRC_EXTS,
    implSignals: [
      { id: 'paddle_api', re: /(?:sandbox-)?api\.paddle\.com/ },
      { id: 'webhook_signature', re: /paddle-signature|verifyPaddle\w*|\bh1=/i },
      { id: 'billing_routes', re: /['"`]\/api\/(?:billing|commerce|checkout|paddle)\b/ },
      { id: 'subscription_sql', re: /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE)\s+(?:paddle_)?subscriptions\b/i },
    ],
    minSignals: 2,
    templateFiles: ['server/commerce.ts'],
    hookPoints: [
      'registerCommerce(app, options) options from @aisaaskit/kit/commerce (plan catalog / price IDs, URLs)',
      'commerce lifecycle hooks exposed by @aisaaskit/kit/commerce (subscription/entitlement/webhook callbacks)',
      'keep app-specific billing routes in a separate file that calls the kit (not inside server/commerce.ts)',
    ],
  },
  {
    id: 'tracking-server',
    kitSubpaths: ['tracking'],
    extraManagedSignals: [],
    summary: 'Same-origin POST /e first-party event collector (validation, QA isolation, env stamping)',
    scanRoots: ['server', 'src', 'worker', 'functions'],
    managedExts: SRC_EXTS,
    implExts: SRC_EXTS,
    implSignals: [
      { id: 'collect_schema', re: /CollectEvent(?:Payload|Batch)Schema|parseCollectEventPayloads/ },
      { id: 'collect_handler', re: /handleCollectEvents|\.post\(\s*['"]\/e['"]/ },
      { id: 'events_insert', re: /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+first_party_events/i },
      { id: 'classify_traffic', re: /\bclassifyTraffic\s*\(/ },
    ],
    minSignals: 2,
    templateFiles: ['server/routes/tracking.ts'],
    hookPoints: [
      'collect handler options from @aisaaskit/kit/tracking (allowed events from shared/tracking.ts, project id)',
      'server-side enrichment hooks of the kit collect handler instead of editing validation/env stamping',
    ],
  },
  {
    id: 'tracking-browser',
    kitSubpaths: ['browser'],
    extraManagedSignals: [/\bcreateBrowserTracker\s*\(/],
    summary: 'Browser tracker (visitor id, QA flags, batching to /e)',
    scanRoots: ['web/src', 'src', 'public', 'app'],
    managedExts: [...SRC_EXTS, '.tsx', '.jsx', '.astro', '.html'],
    implExts: [...SRC_EXTS, '.tsx', '.jsx'],
    implSignals: [
      { id: 'beacon', re: /navigator\.sendBeacon\s*\(/ },
      { id: 'collect_fetch', re: /fetch\(\s*['"`]\/e['"`]/ },
      { id: 'visitor_storage', re: /aisaas_?[vV]isitor/ },
    ],
    minSignals: 2,
    templateFiles: ['web/src/lib/tracker.ts'],
    hookPoints: ['createBrowserTracker(options) from @aisaaskit/kit/browser (endpoint, projectId, env, props enrichers)'],
  },
  {
    id: 'billing-ui',
    kitSubpaths: ['billing-ui', 'billing/ui'],
    extraManagedSignals: [
      /['"](?:\.\.?\/|\/js\/)aisaas-billing-ui\.m?js['"]/,
      /\b(?:mount(?:Billing|Pricing|Account|Login|Checkout)Page|mountNavAuth|mountPaddlePay)\s*\(/,
    ],
    summary: 'Billing / pricing / Paddle.js checkout browser UI',
    scanRoots: ['public/js', 'web/src', 'src', 'public'],
    managedExts: [...SRC_EXTS, '.tsx', '.jsx', '.astro', '.html'],
    implExts: [...SRC_EXTS, '.tsx', '.jsx'],
    implSignals: [
      { id: 'paddle_checkout', re: /Paddle\.(?:Checkout\.open|Initialize|Environment\.set)\b/ },
      { id: 'plan_card_render', re: /renderBillingState|renderPricingState|dataset\.planCard/ },
    ],
    minSignals: 1,
    templateFiles: ['public/js/paddle-pay.js'],
    hookPoints: [
      'mountPaddlePay / @aisaaskit/kit/billing-ui emitted at /js/aisaas-billing-ui.js via vite.config.ts',
      'keep React billing/pricing UI in web/src/pages/*.tsx using useAuth() and /api/billing/*',
    ],
  },
  {
    id: 'ai-meter',
    kitSubpaths: ['ai-meter'],
    extraManagedSignals: [/\b(?:createAiMeter|meterAiCall|estimateTokenCost)\s*\(/],
    summary: 'AI token/cost metering, budget enforcement, and credit reservation wrappers',
    scanRoots: ['server', 'src', 'worker', 'functions'],
    managedExts: SRC_EXTS,
    implExts: SRC_EXTS,
    implSignals: [
      { id: 'token_usage_calc', re: /\b(?:prompt_tokens|completion_tokens|input_tokens|output_tokens)\b/ },
      { id: 'model_pricing_table', re: /\b(?:costPer1k|cost_per_1k|pricePerMillion|tokenCostUsd)\b/i },
      { id: 'ai_usage_sql', re: /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+ai_(?:usage|meter|logs)\b/i },
    ],
    minSignals: 2,
    templateFiles: ['server/ai-meter.ts'],
    hookPoints: ['createAiMeter(options) from @aisaaskit/kit/ai-meter (custom model rates, D1 logger, credit ledger hooks)'],
  },
  {
    id: 'shield',
    kitSubpaths: ['shield'],
    extraManagedSignals: [/\b(?:createShield|createRateLimiter|verifyTurnstile)\s*\(/],
    summary: 'Anti-abuse shield (rate limiting, IP extraction, bot/turnstile guards)',
    scanRoots: ['server', 'src', 'worker', 'functions'],
    managedExts: SRC_EXTS,
    implExts: SRC_EXTS,
    implSignals: [
      { id: 'rate_limit_bucket', re: /\b(?:rateLimit|rate_limit|slidingWindow|tokenBucket)\b/i },
      { id: 'turnstile_verify', re: /challenges\.cloudflare\.com\/turnstile\/v0\/siteverify/i },
      { id: 'ip_header_check', re: /cf-connecting-ip|x-forwarded-for/i },
    ],
    minSignals: 2,
    templateFiles: ['server/shield.ts'],
    hookPoints: ['createShield(options) from @aisaaskit/kit/shield (per-route limits, Turnstile, CF IP trust)'],
  },
  {
    id: 'email',
    kitSubpaths: ['email'],
    extraManagedSignals: [/\b(?:createEmailClient|sendLifecycleEmail|createResendDriver)\s*\(/],
    summary: 'Transactional & lifecycle email delivery (Resend/Postmark/console drivers + suppression)',
    scanRoots: ['server', 'src', 'worker', 'functions'],
    managedExts: SRC_EXTS,
    implExts: SRC_EXTS,
    implSignals: [
      { id: 'resend_api', re: /api\.resend\.com\/emails/i },
      { id: 'postmark_api', re: /api\.postmarkapp\.com\/email/i },
      { id: 'email_send_helper', re: /\b(?:sendEmail|sendTransactionalEmail|sendWelcomeEmail)\s*\(/ },
    ],
    minSignals: 2,
    templateFiles: ['server/email.ts'],
    hookPoints: ['createEmailClient(options) from @aisaaskit/kit/email (templates, suppression checks, provider driver)'],
  },
  {
    id: 'flags',
    kitSubpaths: ['flags'],
    extraManagedSignals: [/\b(?:createFlagEvaluator|evaluateFeatureFlag|assignExperimentVariant)\s*\(/],
    summary: 'Zero-CLS feature flags & deterministic experiment bucketing',
    scanRoots: ['server', 'shared', 'src', 'worker'],
    managedExts: [...SRC_EXTS, '.tsx', '.jsx'],
    implExts: [...SRC_EXTS, '.tsx', '.jsx'],
    implSignals: [
      { id: 'flag_eval', re: /\b(?:isFeatureEnabled|getFeatureFlag|evaluateFlag)\s*\(/ },
      { id: 'bucket_hash', re: /\b(?:hashBucket|assignVariant|experimentBucket)\b/i },
      { id: 'flags_table', re: /feature_flags|experiment_variants/i },
    ],
    minSignals: 2,
    templateFiles: ['shared/flags.ts'],
    hookPoints: ['createFlagEvaluator(options) from @aisaaskit/kit/flags (SSR-injected flag map, sticky visitor hash)'],
  },
  {
    id: 'ssrf',
    kitSubpaths: ['ssrf'],
    extraManagedSignals: [/\b(?:safeFetch|assertSafeUrl|isPrivateIpAddress)\s*\(/],
    summary: 'Outbound HTTP SSRF protection (private IP / loopback / redirect guards)',
    scanRoots: ['server', 'src', 'worker', 'functions'],
    managedExts: SRC_EXTS,
    implExts: SRC_EXTS,
    implSignals: [
      { id: 'private_ip_cidr', re: /169\.254\.169\.254|127\.0\.0\.1|10\.0\.0\.0|fc00:|fe80:/i },
      { id: 'redirect_manual', re: /\bredirect\s*:\s*['"]manual['"]/ },
      { id: 'url_guard_fn', re: /\b(?:validateOutboundUrl|blockPrivateIp|isInternalHost)\b/i },
    ],
    minSignals: 2,
    templateFiles: ['server/ssrf.ts'],
    hookPoints: ['safeFetch(url, options) from @aisaaskit/kit/ssrf (DNS/IP validation, redirect hop limit, timeout)'],
  },
  {
    id: 'telemetry-lite',
    kitSubpaths: ['telemetry-lite'],
    extraManagedSignals: [/\b(?:createTelemetryLite|createStaticSiteTelemetry|forwardToConsole)\s*\(/],
    summary: 'Lightweight 1P telemetry collector & Console forwarder for static/Astro/edge sites',
    scanRoots: ['server', 'src', 'worker', 'functions', 'public/js'],
    managedExts: [...SRC_EXTS, '.astro', '.html'],
    implExts: SRC_EXTS,
    implSignals: [
      { id: 'console_ingest', re: /\/v1\/ingest\/events|AISAAS_INGEST_KEY/ },
      { id: 'qa_utm_filter', re: /utm_source\s*===?\s*['"]qa['"]|X-AISaaS-QA/i },
      { id: 'telemetry_post', re: /['"`]\/e['"`]|sendBeacon/ },
    ],
    minSignals: 2,
    templateFiles: ['server/telemetry.ts'],
    hookPoints: ['createTelemetryLite(options) from @aisaaskit/kit/telemetry-lite (QA filtering, Console ingest forwarding)'],
  },
]

/**
 * Known platform fixes shipped in the template/kit. For an ejected module, a fix is reported as
 * "likely missing" when `missingIfPresent` matches (bug pattern still there) or `missingIfAbsent`
 * does not match (fix marker missing), evaluated per implementation file (comments stripped).
 * Keep this table the single place to add new heuristics.
 */
export interface KnownPlatformFix {
  ticket: string
  module: ManagedModuleId
  severity: 'P1' | 'P2'
  /** P1 security/isolation gap: fails `project verify --strict`. */
  security: boolean
  /** `low` = pattern can be safe in context (e.g. later `row?.x` handling); review before acting. */
  confidence: 'high' | 'low'
  title: string
  appliesIf?: RegExp
  missingIfPresent?: RegExp
  missingIfAbsent?: RegExp
  /** Optional context filter for `missingIfPresent` matches; return `false` when the hit is safely guarded. */
  filterHit?: (strippedContent: string, match: RegExpExecArray) => boolean
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sliceEnclosingBlockAfter(source: string, startIdx: number): string {
  let depth = 0
  let i = startIdx
  const maxEnd = Math.min(source.length, startIdx + 4000)
  while (i < maxEnd) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      if (depth === 0) return source.slice(startIdx, i)
      depth -= 1
    }
    i += 1
  }
  return source.slice(startIdx, maxEnd)
}

/**
 * Context-aware filter for `TK-342daec3dc25`: returns `true` when a `.first()` call is
 * genuinely unguarded, or `false` when the result is consumed purely via optional chaining
 * (`row?.`) or truthiness checks (`if (!row)` / `if (row)` / `!row` / `Boolean(row)`).
 */
function isUnsafeD1FirstHit(stripped: string, match: RegExpExecArray): boolean {
  const hitIndex = match.index ?? 0
  const hitEnd = hitIndex + match[0].length
  const afterImmediate = stripped.slice(hitEnd, hitEnd + 24)
  // Direct optional chaining on the call expression: `(await stmt.first())?.prop` or `await stmt.first()?.prop`
  if (/^\s*\)?\s*\?\./.test(afterImmediate)) return false

  // Inspect the statement prefix leading up to `.first(...)`
  const lookbackStart = Math.max(0, hitIndex - 600)
  const prefixWindow = stripped.slice(lookbackStart, hitIndex)
  const currentLinePrefix = prefixWindow.split(/[;\n]/).pop() ?? ''

  // Inline truthiness check without variable binding: `if (await ... .first())`, `Boolean(await ... .first())`, `!(await ... .first())`
  if (/(?:\bif\s*\(|\bBoolean\s*\(|!\s*\(?)\s*(?:await\s+)?[\w$.()'"`\s,?:-]*$/.test(currentLinePrefix)) {
    return false
  }

  const stmtTail = prefixWindow.split('\n').slice(-12).join('\n')
  // Pick the LAST `const/let/var x =` before `.first(...)` so semicolon-less prior statements never hijack `varName`
  const assignMatches = Array.from(
    stmtTail.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n;]+)?=(?!=)/g),
  )
  const lastAssign = assignMatches.at(-1)
  if (!lastAssign || lastAssign.index === undefined) return true

  const afterEq = stmtTail.slice(lastAssign.index + lastAssign[0].length)
  if (
    afterEq.includes(';') ||
    /\n[ \t]*(?:return|if|for|while|switch|try|throw|export|function)\b/.test(afterEq)
  ) {
    return true
  }

  const varName = lastAssign[1]!
  const lineEndIdx = stripped.indexOf('\n', hitEnd)
  const followStart = lineEndIdx === -1 ? hitEnd : lineEndIdx + 1
  let scopeAfter = sliceEnclosingBlockAfter(stripped, followStart)

  // Stop at variable shadowing or reassignment
  const escapedVar = escapeRegExp(varName)
  const reassignRe = new RegExp(`(?:\\b(?:const|let|var)\\s+${escapedVar}\\b|\\b${escapedVar}\\s*=(?!=))`)
  const reassignHit = reassignRe.exec(scopeAfter)
  if (reassignHit && reassignHit.index !== undefined) {
    scopeAfter = scopeAfter.slice(0, reassignHit.index)
  }

  // Early-exit truthiness guard (`if (!row) return ...` / `throw` / `continue` / `break`) makes subsequent accesses safe
  const earlyExitGuardRe = new RegExp(
    `\\bif\\s*\\(\\s*!\\s*${escapedVar}\\s*\\)\\s*(?:\\{\\s*)?(?:return|throw|continue|break)\\b`,
  )
  if (earlyExitGuardRe.test(scopeAfter)) {
    // Verify no unsafe access occurs BEFORE the early-exit guard
    const guardIdx = earlyExitGuardRe.exec(scopeAfter)!.index
    const beforeGuard = scopeAfter.slice(0, guardIdx)
    const varBeforeRe = new RegExp(`(?<!\\.)\\b${escapedVar}\\b`, 'g')
    if (!varBeforeRe.test(beforeGuard)) return false
  }

  // If `if (row) { ... }` wraps all property accesses and nothing outside uses `row` unsafely:
  let remainingScope = scopeAfter
  const truthyIfBlockRe = new RegExp(`\\bif\\s*\\(\\s*(?:Boolean\\(\\s*)?${escapedVar}\\s*\\)?\\s*\\)\\s*\\{`, 'g')
  for (const m of scopeAfter.matchAll(truthyIfBlockRe)) {
    const braceOpen = (m.index ?? 0) + m[0].length - 1
    const body = sliceEnclosingBlockAfter(scopeAfter, braceOpen + 1)
    const fullIfSpan = scopeAfter.slice(m.index ?? 0, braceOpen + 1 + body.length + 1)
    remainingScope = remainingScope.replace(fullIfSpan, '')
  }

  const varRe = new RegExp(`(?<!\\.)\\b${escapedVar}\\b`, 'g')
  const refs = Array.from(remainingScope.matchAll(varRe))
  const totalRefs = Array.from(scopeAfter.matchAll(new RegExp(`(?<!\\.)\\b${escapedVar}\\b`, 'g')))
  if (totalRefs.length === 0) return true
  if (refs.length === 0) return false

  for (const ref of refs) {
    const idx = ref.index ?? 0
    const before = remainingScope.slice(Math.max(0, idx - 24), idx)
    const after = remainingScope.slice(idx + varName.length, idx + varName.length + 24)

    // 1. Optional chaining (`row?.`) or nullish coalescing (`row ??`)
    if (/^\s*(?:\?\.|\?\?)/.test(after)) continue
    // 2. Unary negation (`!row`, `!!row`) or `Boolean(row)`
    if (/!\s*$/.test(before)) continue
    if (/\bBoolean\(\s*$/.test(before) && /^\s*\)/.test(after)) continue
    // 3. `if (row)` / `if (row && ...)` / ternary condition `row ? ... : ...`
    if (/\bif\s*\(\s*$/.test(before) && /^\s*(?:\)|&&)/.test(after)) continue
    if (/^\s*\?(?![.?])/.test(after)) continue

    return true
  }

  return false
}

export const KNOWN_PLATFORM_FIXES: readonly KnownPlatformFix[] = [
  {
    ticket: 'TK-11a65dc0cd67',
    module: 'commerce',
    severity: 'P2',
    security: false,
    confidence: 'high',
    title: 'Paddle checkout does not handle transaction_checkout_url_domain_is_not_approved (unapproved checkout domain)',
    appliesIf: /(?:sandbox-)?api\.paddle\.com|\/transactions\b/,
    missingIfAbsent: /transaction_checkout_url_domain_is_not_approved/,
  },
  {
    ticket: 'TK-342daec3dc25',
    module: 'commerce',
    severity: 'P2',
    security: false,
    confidence: 'low',
    title: 'D1 .first() result not null-coalesced (`?? null`) in webhook/commerce lookups',
    missingIfPresent: /\.first(?:<[^()]*?>)?\(\)(?!\s*\)?\s*\?\?)/,
    filterHit: isUnsafeD1FirstHit,
  },
  {
    ticket: 'TK-6539961cc955',
    module: 'tracking-server',
    severity: 'P1',
    security: true,
    confidence: 'high',
    title: 'Collect handler trusts client-supplied event `env` instead of the Worker ENVIRONMENT (sandbox/production isolation)',
    missingIfPresent: /\b(?:item|event|evt|ev|payload|body|raw|input|data)\.env\b(?!\s*\??\.)/,
  },
  {
    ticket: 'TK-cc6a18497396',
    module: 'billing-ui',
    severity: 'P2',
    security: false,
    confidence: 'high',
    title: 'Billing page hides plan cards after first paint (`card.hidden = true` → CLS)',
    missingIfPresent: /\bcard\.hidden\s*=\s*(?!\s*false\b)\S/,
  },
]

/**
 * Normalized sha256 (first 16 hex) of historical templates/tool-first copies, keyed by template path.
 * The current CLI template on disk is always added at runtime. `{{TOKENS}}` are normalized to __TOKEN__.
 */
export const KNOWN_TEMPLATE_HASHES: Record<string, Array<[string, string]>> = {
  'server/commerce.ts': [
    ['8b6f40e2ab0a13a2', 'v0.2.14@9f84572'],
    ['c05195ea324fe814', 'v0.2.13@521ff9b'],
    ['2b037fb992eb5e97', 'v0.2.11@1ec7c49'],
    ['a1c01e7949447b11', 'v0.2.10@e39b7b2'],
    ['be5d06552faa57ec', 'v0.2.9@ad00b06'],
    ['adb9bfb01adef301', 'v0.2.7@13a6ac2'],
    ['61648677560a711c', 'v0.2.6@666205c'],
    ['b50e37d192c40eff', 'v0.2.5@022e57d'],
    ['4a52161c59ab56f6', 'pre-v0.2.5@77996ea'],
    ['a421b225613ef0cb', 'pre-v0.2.5@a010c27'],
    ['783c120b70541834', 'pre-v0.2.5@26c4c45'],
  ],
  'server/routes/tracking.ts': [
    ['a9c437131a63c533', 'v0.2.14@9f84572'],
    ['44b8cbb341c1e1a9', 'pre-v0.2.5@dcc06d6'],
    ['b32e2b0df7cb7a83', 'pre-v0.2.5@a010c27'],
    ['f566bb02dba4d973', 'pre-v0.2.5@5a6873d'],
  ],
  'web/src/lib/tracker.ts': [
    ['e8256fe59754afe3', 'v0.2.14@9f84572'],
    ['753d95db970617dd', 'v0.2.6@666205c'],
    ['59e64772591dbb95', 'pre-v0.2.5@0e53bd7'],
  ],
  'public/js/billing-page.js': [
    ['8ae9d6cceef60659', 'v0.2.14@9f84572'],
    ['c4a0f2e562559d4a', 'v0.2.13@521ff9b'],
    ['e0e4c8cebd04c848', 'v0.2.9@ad00b06'],
    ['7546522d897b237f', 'v0.2.5@022e57d'],
  ],
  'public/js/paddle-pay.js': [
    ['d560c6ef036f39b8', 'v0.2.14@9f84572'],
    ['13e7d722b205bfd0', 'v0.2.5@022e57d'],
  ],
  'public/js/pricing-page.js': [
    ['17216355a8c90339', 'v0.2.14@9f84572'],
    ['8ad376b2b9e6bf5a', 'v0.2.9@ad00b06'],
  ],
}

const TEMPLATE_NAME = 'tool-first'
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.astro',
  '.wrangler',
  '.git',
  '.aisaas',
  'tests',
  'test',
  '__tests__',
  'coverage',
  '.output',
  '.next',
])

export interface ManagedModuleImplFile {
  file: string
  loc: number
  signals: string[]
  template_match: string | null
}

export interface ManagedModuleMissingFix {
  ticket: string
  severity: 'P1' | 'P2'
  security: boolean
  confidence: 'high' | 'low'
  title: string
  file: string
  /** 1-based line of the first bug-pattern hit (null for "fix marker absent" heuristics). */
  line: number | null
  occurrences: number
}

export interface ManagedModuleReport {
  module: ManagedModuleId
  summary: string
  kit_subpath: string
  status: ManagedModuleStatus
  /** Kit is imported but own implementation files remain. */
  partial: boolean
  receives_sdk_fixes: boolean
  loc: number
  evidence: {
    managed_imports: Array<{ file: string; signal: string }>
    implementation_files: ManagedModuleImplFile[]
  }
  /** Ejected only: true when any template-path copy no longer matches a known template version. */
  customized: boolean | null
  missing_fixes: ManagedModuleMissingFix[]
  adopt_hint: string | null
}

export interface ManagedModulesReport {
  dir: string
  slug_candidates: string[]
  modules: ManagedModuleReport[]
  summary: Record<ManagedModuleStatus, ManagedModuleId[]>
  p1_security_gaps: Array<ManagedModuleMissingFix & { module: ManagedModuleId }>
}

/** Strips JS/TS and HTML/Astro comments using string-aware lexing while preserving line numbers. */
export function stripCodeComments(content: string): string {
  return stripJsCommentsPreservingLines(content, { stripHtmlComments: true })
}

function countLoc(content: string): number {
  return content.split(/\r?\n/).filter((l) => l.trim().length > 0).length
}

function normalizeForHash(content: string, slugs: readonly string[]): string {
  let text = content
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .trim()
    .replace(/\{\{[A-Z_]+\}\}/g, '__TOKEN__')
  for (const slug of slugs) {
    if (slug.length >= 3) text = text.split(slug).join('__TOKEN__')
  }
  return text
}

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** Hash key used in KNOWN_TEMPLATE_HASHES for a file's content (template `{{TOKENS}}` / app slugs normalized). */
export function templateCopyHash(content: string, slugs: readonly string[] = []): string {
  return shortHash(normalizeForHash(content, slugs))
}

export function resolveAppSlugCandidates(dir: string): string[] {
  const out = new Set<string>()
  const cfg = resolve(dir, 'aisaas.config.ts')
  if (existsSync(cfg)) {
    const m = readFileSync(cfg, 'utf8').match(/projectId\s*:\s*['"]([^'"]+)['"]/)
    if (m && !m[1].includes('{{')) out.add(m[1])
  }
  const pkg = resolve(dir, 'package.json')
  if (existsSync(pkg)) {
    try {
      const name = (JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }).name
      if (name && !name.includes('{{')) out.add(name.replace(/^@[^/]+\//, ''))
    } catch {
      // ignore
    }
  }
  return Array.from(out)
}

function currentTemplatePath(relPath: string): string {
  return resolve(resolveTemplatesDir(), TEMPLATE_NAME, relPath)
}

/** Returns the template version label the app copy matches, or null if customized/unknown. */
export function matchTemplateCopy(relPath: string, content: string, slugs: readonly string[]): string | null {
  const appHash = shortHash(normalizeForHash(content, slugs))
  const current = currentTemplatePath(relPath)
  if (existsSync(current)) {
    if (shortHash(normalizeForHash(readFileSync(current, 'utf8'), [])) === appHash) return 'current-cli-template'
  }
  const hit = (KNOWN_TEMPLATE_HASHES[relPath] ?? []).find(([h]) => h === appHash)
  return hit ? hit[1] : null
}

function walk(dir: string, root: string, out: string[]): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries.sort()) {
    if (SKIP_DIRS.has(entry)) continue
    const abs = join(dir, entry)
    let st
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(abs, root, out)
    else if (st.isFile() && st.size < 2_000_000 && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry)) out.push(abs)
  }
}

function kitImportRegex(def: ModuleDef): RegExp {
  const alts = def.kitSubpaths.map((s) => s.replace(/[/.-]/g, (c) => `\\${c}`)).join('|')
  return new RegExp(`['"]@aisaaskit\\/kit\\/(?:${alts})['"]`)
}

function adoptHint(id: ManagedModuleId, dir: string): string {
  return `aisaaskit project adopt ${id} --dry-run --dir ${dir}`
}

export function detectManagedModules(dirInput: string): ManagedModulesReport {
  const dir = resolve(dirInput)
  const slugs = resolveAppSlugCandidates(dir)
  const fileCache = new Map<string, { raw: string; stripped: string }>()
  const read = (abs: string) => {
    let c = fileCache.get(abs)
    if (!c) {
      const raw = readFileSync(abs, 'utf8')
      c = { raw, stripped: stripCodeComments(raw) }
      fileCache.set(abs, c)
    }
    return c
  }

  const modules: ManagedModuleReport[] = []
  for (const def of MANAGED_MODULE_DEFS) {
    const files = new Set<string>()
    for (const root of def.scanRoots) {
      const absRoot = resolve(dir, root)
      if (!existsSync(absRoot)) continue
      const list: string[] = []
      walk(absRoot, dir, list)
      for (const f of list) files.add(f)
    }
    const kitRe = kitImportRegex(def)
    const managedImports: Array<{ file: string; signal: string }> = []
    const implFiles: Array<ManagedModuleImplFile & { abs: string }> = []
    for (const abs of Array.from(files).sort()) {
      const ext = extname(abs)
      if (!def.managedExts.includes(ext) && !def.implExts.includes(ext)) continue
      const { raw, stripped } = read(abs)
      const rel = relative(dir, abs).split('\\').join('/')
      const kitHit = kitRe.exec(stripped)?.[0] ?? def.extraManagedSignals.map((re) => re.exec(stripped)?.[0]).find(Boolean)
      if (kitHit && def.managedExts.includes(ext)) {
        managedImports.push({ file: rel, signal: kitHit.trim() })
        continue
      }
      if (!def.implExts.includes(ext)) continue
      const signals = def.implSignals.filter((s) => s.re.test(stripped)).map((s) => s.id)
      if (signals.length < def.minSignals) continue
      implFiles.push({
        abs,
        file: rel,
        loc: countLoc(raw),
        signals,
        template_match: def.templateFiles.includes(rel) ? matchTemplateCopy(rel, raw, slugs) : null,
      })
    }

    const status: ManagedModuleStatus =
      implFiles.length > 0 ? 'ejected' : managedImports.length > 0 ? 'managed' : 'absent'
    const missing: ManagedModuleMissingFix[] = []
    if (status === 'ejected') {
      for (const fix of KNOWN_PLATFORM_FIXES.filter((f) => f.module === def.id)) {
        for (const f of implFiles) {
          const { stripped } = read(f.abs)
          if (fix.appliesIf && !fix.appliesIf.test(stripped)) continue
          const rawHits = fix.missingIfPresent
            ? Array.from(stripped.matchAll(new RegExp(fix.missingIfPresent.source, fix.missingIfPresent.flags.replace('g', '') + 'g')))
            : []
          const hits = fix.filterHit ? rawHits.filter((m) => fix.filterHit!(stripped, m)) : rawHits
          const markerAbsent = fix.missingIfAbsent ? !fix.missingIfAbsent.test(stripped) : false
          if (hits.length > 0 || markerAbsent) {
            missing.push({
              ticket: fix.ticket,
              severity: fix.severity,
              security: fix.security,
              confidence: fix.confidence,
              title: fix.title,
              file: f.file,
              line: hits.length > 0 ? stripped.slice(0, hits[0].index ?? 0).split('\n').length : null,
              occurrences: hits.length,
            })
          }
        }
      }
    }
    const templateCopies = implFiles.filter((f) => def.templateFiles.includes(f.file))
    modules.push({
      module: def.id,
      summary: def.summary,
      kit_subpath: `@aisaaskit/kit/${def.kitSubpaths[0]}`,
      status,
      partial: status === 'ejected' && managedImports.length > 0,
      receives_sdk_fixes: status === 'managed',
      loc: implFiles.reduce((n, f) => n + f.loc, 0),
      evidence: {
        managed_imports: managedImports,
        implementation_files: implFiles.map(({ abs: _abs, ...rest }) => rest),
      },
      customized:
        status === 'ejected' ? templateCopies.length === 0 || templateCopies.some((f) => f.template_match === null) : null,
      missing_fixes: missing,
      adopt_hint: status === 'ejected' ? adoptHint(def.id, dir) : null,
    })
  }

  const summary: Record<ManagedModuleStatus, ManagedModuleId[]> = { managed: [], ejected: [], absent: [] }
  for (const m of modules) summary[m.status].push(m.module)
  return {
    dir,
    slug_candidates: slugs,
    modules,
    summary,
    p1_security_gaps: modules.flatMap((m) =>
      m.missing_fixes.filter((f) => f.severity === 'P1' && f.security).map((f) => ({ ...f, module: m.module })),
    ),
  }
}

/** One-line human warning per ejected module (used by project verify / project upgrade notices). */
export function describeEjectedModule(m: ManagedModuleReport): string {
  const files = m.evidence.implementation_files.map((f) => f.file).join(', ')
  const fixes = m.missing_fixes.length
    ? `; likely missing fix(es): ${Array.from(new Set(m.missing_fixes.map((f) => `${f.ticket}${f.security ? ' [P1 security]' : ''}`))).join(', ')}`
    : ''
  return `Ejected module "${m.module}" (${files}, ${m.loc} LOC) will NOT receive SDK fixes automatically${fixes}. Run \`${m.adopt_hint}\`.`
}

// ---------------------------------------------------------------------------
// project adopt <module>
// ---------------------------------------------------------------------------

export interface CustomizedFileDiffSummary {
  baseline: string | null
  app_loc: number
  baseline_loc: number | null
  added_lines: number
  removed_lines: number
  unchanged_lines: number
}

export interface CustomizedFileAnalysis {
  file: string
  custom_symbols: string[]
  exported_symbols: string[]
  diff_summary: CustomizedFileDiffSummary
}

export interface AdoptStep {
  action: 'replace_with_kit_wiring' | 'manual'
  file: string
  detail: string
  from_template_version?: string | null
  custom_symbols?: string[]
  diff_summary?: CustomizedFileDiffSummary
}

export interface AdoptBlocker {
  code: string
  message: string
  file?: string
  custom_symbols?: string[]
  diff_summary?: CustomizedFileDiffSummary
}

export interface FileUnifiedDiff {
  file: string
  baseline: string | null
  hunk_count: number
  hunks: string[]
  unified_diff: string
}

export interface AdoptPlan {
  module: ManagedModuleId
  dir: string
  status: ManagedModuleStatus
  kit_subpath: string
  can_apply: boolean
  blockers: AdoptBlocker[]
  steps: AdoptStep[]
  customized_files?: CustomizedFileAnalysis[]
  diff_hunks?: FileUnifiedDiff[]
  hook_points: string[]
  applied: boolean
  modified_files: string[]
  detection: ManagedModuleReport
}

function exportedNames(content: string): Set<string> {
  const out = new Set<string>()
  const stripped = stripCodeComments(content)
  for (const m of stripped.matchAll(
    /export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    out.add(m[1])
  }
  for (const m of stripped.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim()
      if (name) out.add(name.replace(/^type\s+/, ''))
    }
  }
  return out
}

function declaredSymbols(content: string): string[] {
  const out = new Set<string>(exportedNames(content))
  const stripped = stripCodeComments(content)
  for (const m of stripped.matchAll(/(?:export\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/g)) {
    out.add(m[1]!)
  }
  for (const m of stripped.matchAll(/^[ \t]*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/gm)) {
    out.add(m[1]!)
  }
  for (const m of stripped.matchAll(
    /^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm,
  )) {
    out.add(m[1]!)
  }
  return Array.from(out)
}

function normalizeDiffLines(content: string, slug: string): string[] {
  const withSlug = content.split('{{APP_SLUG}}').join(slug)
  return withSlug
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

function analyzeCustomizedFile(
  dir: string,
  relFile: string,
  slug: string,
  hasTemplateBaseline: boolean,
): CustomizedFileAnalysis {
  const appPath = resolve(dir, relFile)
  const appContent = existsSync(appPath) ? readFileSync(appPath, 'utf8') : ''
  const appLines = normalizeDiffLines(appContent, slug)
  const exported = Array.from(exportedNames(appContent))
  const allAppSymbols = declaredSymbols(appContent)

  const tplPath = hasTemplateBaseline ? currentTemplatePath(relFile) : ''
  const baselineContent = hasTemplateBaseline && existsSync(tplPath) ? readFileSync(tplPath, 'utf8') : null

  if (baselineContent === null) {
    return {
      file: relFile,
      custom_symbols: allAppSymbols,
      exported_symbols: exported,
      diff_summary: {
        baseline: null,
        app_loc: appLines.length,
        baseline_loc: null,
        added_lines: appLines.length,
        removed_lines: 0,
        unchanged_lines: 0,
      },
    }
  }

  const baseLines = normalizeDiffLines(baselineContent, slug)
  const baseCounts = new Map<string, number>()
  for (const line of baseLines) {
    baseCounts.set(line, (baseCounts.get(line) ?? 0) + 1)
  }
  let unchanged = 0
  let added = 0
  for (const line of appLines) {
    const count = baseCounts.get(line) ?? 0
    if (count > 0) {
      baseCounts.set(line, count - 1)
      unchanged += 1
    } else {
      added += 1
    }
  }
  const removed = Math.max(0, baseLines.length - unchanged)
  const baselineSyms = new Set(declaredSymbols(baselineContent))
  const customSyms = allAppSymbols.filter((s) => !baselineSyms.has(s))

  return {
    file: relFile,
    custom_symbols: customSyms,
    exported_symbols: exported,
    diff_summary: {
      baseline: 'current-cli-template',
      app_loc: appLines.length,
      baseline_loc: baseLines.length,
      added_lines: added,
      removed_lines: removed,
      unchanged_lines: unchanged,
    },
  }
}

function formatCustomizationSummary(analysis: CustomizedFileAnalysis): string {
  const { diff_summary: d, custom_symbols: syms } = analysis
  const linePart = d.baseline
    ? `${d.app_loc} LOC (+${d.added_lines}/-${d.removed_lines} vs ${d.baseline})`
    : `${d.app_loc} LOC`
  const symPart = syms.length > 0 ? `; custom symbols: ${syms.slice(0, 8).join(', ')}` : ''
  return `${linePart}${symPart}`
}

function installedKitExports(dir: string): string[] | null {
  const pkgPath = resolve(dir, 'node_modules', '@aisaaskit', 'kit', 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { exports?: Record<string, unknown> }
    return Object.keys(pkg.exports ?? {})
  } catch {
    return null
  }
}

function resolveAppTemplateTokens(
  dir: string,
  slug: string,
): { appSlug: string; appName: string; domain: string; sandboxDomain: string } {
  let appName = ''
  let domain = ''
  let sandboxDomain = ''

  const cfgPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    try {
      const cfg = readFileSync(cfgPath, 'utf8')
      const nameMatch = cfg.match(/\bname\s*:\s*['"]([^'"]+)['"]/)
      if (nameMatch?.[1] && !nameMatch[1].includes('{{')) appName = nameMatch[1].trim()
      const prodMatch = cfg.match(/\bproduction\s*:\s*['"](?:https?:\/\/)?([^'"/]+)['"]/)
      if (prodMatch?.[1] && !prodMatch[1].includes('{{')) domain = prodMatch[1].trim()
      const sbMatch = cfg.match(/\bsandbox\s*:\s*['"](?:https?:\/\/)?([^'"/]+)['"]/)
      if (sbMatch?.[1] && !sbMatch[1].includes('{{')) sandboxDomain = sbMatch[1].trim()
    } catch {
      // ignore
    }
  }

  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      if (!appName && typeof profile.name === 'string' && profile.name.trim() && !profile.name.includes('{{')) {
        appName = profile.name.trim()
      }
      if (!domain && typeof profile.domain === 'string' && profile.domain.trim() && !profile.domain.includes('{{')) {
        domain = profile.domain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
      }
    } catch {
      // ignore
    }
  }

  const resolvedDomain = domain || `${slug}.example.com`
  const resolvedSandbox = sandboxDomain || `sandbox.${resolvedDomain}`
  const resolvedName = appName || slug

  return {
    appSlug: slug,
    appName: resolvedName,
    domain: resolvedDomain,
    sandboxDomain: resolvedSandbox,
  }
}

function substituteModuleTemplateTokens(
  templateContent: string,
  tokens: { appSlug: string; appName: string; domain: string; sandboxDomain: string },
  relPath: string,
): string {
  const isJsLike = /\.(?:[cm]?[jt]sx?)$/.test(relPath)
  let out = templateContent
    .split('https://sandbox.{{DOMAIN}}')
    .join(`https://${tokens.sandboxDomain}`)
    .split('{{SANDBOX_DOMAIN}}')
    .join(tokens.sandboxDomain)
    .split('{{DOMAIN}}')
    .join(tokens.domain)
    .split('{{APP_SLUG}}')
    .join(tokens.appSlug)

  if (isJsLike) {
    const escapedForSingleQuote = JSON.stringify(tokens.appName)
      .slice(1, -1)
      .replace(/'/g, "\\'")
    out = out
      .split("'{{APP_NAME}}'")
      .join(JSON.stringify(tokens.appName))
      .split('"{{APP_NAME}}"')
      .join(JSON.stringify(tokens.appName))
      .split('{{APP_NAME}}')
      .join(escapedForSingleQuote)
  } else {
    out = out.split('{{APP_NAME}}').join(tokens.appName)
  }
  return out
}

export function computeCompactUnifiedDiff(
  baselineContent: string | null,
  appContent: string,
  relFile: string,
  opts: { contextLines?: number; maxHunks?: number } = {},
): FileUnifiedDiff {
  const contextLines = opts.contextLines ?? 2
  const maxHunks = opts.maxHunks ?? 15
  const aLines = baselineContent !== null ? baselineContent.split(/\r?\n/) : []
  const bLines = appContent.split(/\r?\n/)

  if (baselineContent === null) {
    const preview = bLines.slice(0, 40).map((l) => `+${l}`)
    if (bLines.length > 40) preview.push(`+... (${bLines.length - 40} more lines)`)
    const hunk = [`@@ -0,0 +1,${bLines.length} @@`, ...preview].join('\n')
    const header = `--- /dev/null\n+++ b/${relFile}\n${hunk}`
    return {
      file: relFile,
      baseline: null,
      hunk_count: 1,
      hunks: [hunk],
      unified_diff: header,
    }
  }

  // LCS line alignment (bounded to prevent O(N*M) blowups on very large files)
  const MAX_MATRIX_CELLS = 250_000
  type Op = { kind: ' ' | '-' | '+'; line: string; aNo: number; bNo: number }
  const ops: Op[] = []

  if (aLines.length * bLines.length <= MAX_MATRIX_CELLS) {
    const m = aLines.length
    const n = bLines.length
    const dp = new Int32Array((m + 1) * (n + 1))
    const stride = n + 1
    for (let i = m - 1; i >= 0; i -= 1) {
      const aLine = aLines[i]!
      const rowOff = i * stride
      const nextRowOff = (i + 1) * stride
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aLine === bLines[j]) {
          dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1
        } else {
          const down = dp[nextRowOff + j]!
          const right = dp[rowOff + j + 1]!
          dp[rowOff + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (aLines[i] === bLines[j]) {
        ops.push({ kind: ' ', line: aLines[i]!, aNo: i + 1, bNo: j + 1 })
        i += 1
        j += 1
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ kind: '-', line: aLines[i]!, aNo: i + 1, bNo: j + 1 })
        i += 1
      } else {
        ops.push({ kind: '+', line: bLines[j]!, aNo: i + 1, bNo: j + 1 })
        j += 1
      }
    }
    while (i < m) {
      ops.push({ kind: '-', line: aLines[i]!, aNo: i + 1, bNo: j + 1 })
      i += 1
    }
    while (j < n) {
      ops.push({ kind: '+', line: bLines[j]!, aNo: i + 1, bNo: j + 1 })
      j += 1
    }
  } else {
    // Fallback linear diff for oversized files
    const maxLen = Math.max(aLines.length, bLines.length)
    for (let k = 0; k < maxLen; k += 1) {
      const aL = aLines[k]
      const bL = bLines[k]
      if (aL === bL && aL !== undefined) {
        ops.push({ kind: ' ', line: aL, aNo: k + 1, bNo: k + 1 })
      } else {
        if (aL !== undefined) ops.push({ kind: '-', line: aL, aNo: k + 1, bNo: k + 1 })
        if (bL !== undefined) ops.push({ kind: '+', line: bL, aNo: k + 1, bNo: k + 1 })
      }
    }
  }

  // Group changed ops into compact unified hunks with `contextLines` surrounding lines
  const changedIndices: number[] = []
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.kind !== ' ') changedIndices.push(idx)
  }

  if (changedIndices.length === 0) {
    return {
      file: relFile,
      baseline: 'current-cli-template',
      hunk_count: 0,
      hunks: [],
      unified_diff: '',
    }
  }

  const ranges: Array<{ start: number; end: number }> = []
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(ops.length - 1, idx + contextLines)
    const prev = ranges[ranges.length - 1]
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  const hunks: string[] = []
  for (const r of ranges.slice(0, maxHunks)) {
    const slice = ops.slice(r.start, r.end + 1)
    const aStart = slice[0]!.aNo
    const bStart = slice[0]!.bNo
    const aCount = slice.filter((o) => o.kind !== '+').length
    const bCount = slice.filter((o) => o.kind !== '-').length
    const lines = [
      `@@ -${aStart},${aCount} +${bStart},${bCount} @@`,
      ...slice.map((o) => `${o.kind}${o.line}`),
    ]
    hunks.push(lines.join('\n'))
  }

  const unified = `--- a/${relFile} (cli-template)\n+++ b/${relFile} (local)\n${hunks.join('\n')}`
  return {
    file: relFile,
    baseline: 'current-cli-template',
    hunk_count: hunks.length,
    hunks,
    unified_diff: unified,
  }
}

export function planModuleAdoption(
  dirInput: string,
  moduleId: ManagedModuleId,
  opts: { apply: boolean; includeDiff?: boolean },
): AdoptPlan {
  const dir = resolve(dirInput)
  const def = MANAGED_MODULE_DEFS.find((d) => d.id === moduleId)!
  const report = detectManagedModules(dir)
  const detection = report.modules.find((m) => m.module === moduleId)!
  const kitSubpath = `@aisaaskit/kit/${def.kitSubpaths[0]}`
  const blockers: AdoptPlan['blockers'] = []
  const steps: AdoptStep[] = []
  const replacements: Array<{ rel: string; content: string }> = []

  if (detection.status === 'managed') {
    return {
      module: moduleId,
      dir,
      status: detection.status,
      kit_subpath: kitSubpath,
      can_apply: false,
      blockers: [],
      steps: [],
      hook_points: def.hookPoints,
      applied: false,
      modified_files: [],
      detection,
    }
  }
  if (detection.status === 'absent') {
    blockers.push({
      code: 'MODULE_ABSENT',
      message: `No "${moduleId}" implementation found in ${dir}; nothing to adopt (wire ${kitSubpath} directly if needed).`,
    })
  }

  const kitExports = installedKitExports(dir)
  const hasKitSubpath = kitExports?.some((e) => def.kitSubpaths.some((s) => e === `./${s}`)) ?? false
  if (detection.status === 'ejected' && !hasKitSubpath) {
    blockers.push({
      code: 'KIT_MODULE_NOT_INSTALLED',
      message: `Installed @aisaaskit/kit does not export ${def.kitSubpaths.map((s) => `./${s}`).join(' or ')}${kitExports === null ? ' (node_modules/@aisaaskit/kit not found)' : ''}. Run \`aisaaskit project upgrade --dir ${dir} --apply --install\` first.`,
    })
  }

  const slug = report.slug_candidates[0] ?? basename(dir)
  const customizedFiles: CustomizedFileAnalysis[] = []
  const diffHunks: FileUnifiedDiff[] = []
  const appTokensForDiff = resolveAppTemplateTokens(dir, slug)

  for (const f of detection.evidence.implementation_files) {
    if (opts.includeDiff) {
      const appPath = resolve(dir, f.file)
      const appContent = existsSync(appPath) ? readFileSync(appPath, 'utf8') : ''
      const tplPath = def.templateFiles.includes(f.file) ? currentTemplatePath(f.file) : ''
      const rawTpl = tplPath && existsSync(tplPath) ? readFileSync(tplPath, 'utf8') : null
      const renderedTpl =
        rawTpl !== null ? substituteModuleTemplateTokens(rawTpl, appTokensForDiff, f.file) : null
      diffHunks.push(computeCompactUnifiedDiff(renderedTpl, appContent, f.file))
    }
    if (!def.templateFiles.includes(f.file)) {
      const analysis = analyzeCustomizedFile(dir, f.file, slug, false)
      customizedFiles.push(analysis)
      steps.push({
        action: 'manual',
        file: f.file,
        detail: `Own ${moduleId} logic outside the template copy (${formatCustomizationSummary(analysis)}; signals: ${f.signals.join(', ')}); move it onto ${kitSubpath} hook points by hand.`,
        custom_symbols: analysis.custom_symbols,
        diff_summary: analysis.diff_summary,
      })
      continue
    }
    if (f.template_match === null) {
      const analysis = analyzeCustomizedFile(dir, f.file, slug, true)
      customizedFiles.push(analysis)
      const summaryText = formatCustomizationSummary(analysis)
      blockers.push({
        code: 'MODULE_CUSTOMIZED',
        file: f.file,
        custom_symbols: analysis.custom_symbols,
        diff_summary: analysis.diff_summary,
        message: `${f.file} has been customized (${summaryText}; matches no known template version); refusing to overwrite. Move customizations onto the kit hook points: ${def.hookPoints.join('; ')}.`,
      })
      steps.push({
        action: 'manual',
        file: f.file,
        detail: `Customized copy (${summaryText}): port changes to kit hook points, then delete the copy.`,
        from_template_version: null,
        custom_symbols: analysis.custom_symbols,
        diff_summary: analysis.diff_summary,
      })
      continue
    }
    const templatePath = currentTemplatePath(f.file)
    const templateContent = existsSync(templatePath) ? readFileSync(templatePath, 'utf8') : null
    const strippedTemplate = templateContent !== null ? stripCodeComments(templateContent) : ''
    if (
      templateContent === null ||
      (!kitImportRegex(def).test(strippedTemplate) &&
        !def.extraManagedSignals.some((re) => re.test(strippedTemplate)))
    ) {
      blockers.push({
        code: 'KIT_WIRING_UNAVAILABLE',
        message: `This CLI's ${TEMPLATE_NAME} template still ships an inline ${f.file} (no ${kitSubpath} wiring); upgrade the CLI (\`aisaaskit update\`) to a version whose template delegates to the kit.`,
      })
      continue
    }
    const appContent = readFileSync(resolve(dir, f.file), 'utf8')
    const missingExports = Array.from(exportedNames(appContent)).filter((n) => !exportedNames(templateContent).has(n))
    if (missingExports.length > 0) {
      blockers.push({
        code: 'KIT_WIRING_EXPORT_MISMATCH',
        message: `Kit wiring for ${f.file} no longer exports: ${missingExports.join(', ')}; update importers by hand before adopting.`,
      })
      continue
    }
    const appTokens = resolveAppTemplateTokens(dir, slug)
    replacements.push({
      rel: f.file,
      content: substituteModuleTemplateTokens(templateContent, appTokens, f.file),
    })
    steps.push({
      action: 'replace_with_kit_wiring',
      file: f.file,
      detail: `Replace unmodified template copy (${f.template_match}) with the thin ${kitSubpath} wiring from the current CLI template.`,
      from_template_version: f.template_match,
    })
  }

  if (detection.status === 'ejected' && replacements.length === 0 && blockers.length === 0) {
    const files = detection.evidence.implementation_files.map((f) => f.file).join(', ')
    const mergedSymbols = Array.from(new Set(customizedFiles.flatMap((c) => c.custom_symbols)))
    const primaryAnalysis = customizedFiles[0]
    const symHint = mergedSymbols.length > 0 ? ` (custom symbols: ${mergedSymbols.slice(0, 8).join(', ')})` : ''
    blockers.push({
      code: 'MODULE_CUSTOMIZED',
      ...(primaryAnalysis ? { file: primaryAnalysis.file, diff_summary: primaryAnalysis.diff_summary } : {}),
      custom_symbols: mergedSymbols,
      message: `${moduleId} implementation (${files})${symHint} lives outside the standard template copy; refusing to auto-replace. Move logic onto the kit hook points: ${def.hookPoints.join('; ')}.`,
    })
  }

  const canApply = detection.status === 'ejected' && blockers.length === 0 && replacements.length > 0
  const modified: string[] = []
  if (opts.apply && canApply) {
    for (const r of replacements) {
      writeFileSync(resolve(dir, r.rel), r.content, 'utf8')
      modified.push(r.rel)
    }
  }
  return {
    module: moduleId,
    dir,
    status: detection.status,
    kit_subpath: kitSubpath,
    can_apply: canApply,
    blockers,
    steps,
    ...(customizedFiles.length > 0 ? { customized_files: customizedFiles } : {}),
    ...(opts.includeDiff ? { diff_hunks: diffHunks } : {}),
    hook_points: def.hookPoints,
    applied: modified.length > 0,
    modified_files: modified,
    detection,
  }
}

export const MANAGED_MODULE_IDS: readonly ManagedModuleId[] = MANAGED_MODULE_DEFS.map((d) => d.id)
