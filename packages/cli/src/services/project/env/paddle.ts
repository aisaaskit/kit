import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import type { FlagValue } from '../../../core/argv.js'
import { authRequiredError } from '../../../core/auth-required.js'
import { resolveConsoleConnection, type ConsoleTargetEnv } from '../../../core/console-client.js'
import { assertSecureConsoleUrl } from '../../../core/context-store.js'
import { resolveVaultCredentials } from '../../../core/credential-vault.js'
import { CliExecutionError } from '../../../core/envelope.js'
import {
  assertWranglerInstalled,
  createWranglerNotInstalledError,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
} from '../../../core/wrangler.js'
import {
  GENERIC_BILLING_TOKENS,
  PADDLE_PRICE_ID_KEY_RE,
  WRANGLER_ENV_TIMEOUT_MS,
  type CommercePaddlePlan,
  type EnvCheckFinding,
  type LocalPaddleCatalogMetadata,
  type LocalPriceExpectation,
  type PaddleCatalogCheckResult,
  type PaddleCatalogPriceCheck,
  type PaddleCatalogProvisionResult,
  type PaddleCatalogProvisionedPrice,
  type PaddleSecretsSyncResult,
  type WranglerBindingConfig,
  type WranglerConfig,
} from './types.js'
import {
  formatWranglerErrorTail,
  loadWranglerConfig,
  resolveWranglerEnvArgs,
} from './wrangler-jsonc.js'
import {
  extractVaultSecretValue,
  parseEnvFileEntries,
  redactAllSecretsFromText,
  redactSecretFromText,
} from './secrets.js'
function defaultPriceEnvKeysForPlanId(planId: string): string[] {
  const normalized = planId.trim().toLowerCase()
  if (normalized === 'pro_monthly' || normalized === 'monthly' || normalized === 'pro') {
    return ['PADDLE_MONTHLY_PRICE_ID', 'PADDLE_PRICE_ID']
  }
  if (normalized === 'lifetime' || normalized === 'one_time' || normalized === 'pass') {
    return ['PADDLE_LIFETIME_PRICE_ID']
  }
  if (normalized === 'yearly' || normalized === 'pro_yearly' || normalized === 'annual') {
    return ['PADDLE_YEARLY_PRICE_ID']
  }
  if (normalized.includes('pack') || normalized.includes('credit')) {
    return ['PADDLE_CREDITS_PACK_PRICE_ID']
  }
  return [`PADDLE_${normalized.replace(/[^a-z0-9]+/g, '_').toUpperCase()}_PRICE_ID`]
}

export function parseCommercePaddlePlans(projectDir: string): {
  commercePath: string | null
  plans: CommercePaddlePlan[]
} {
  const commercePath = resolve(projectDir, 'server', 'commerce.ts')
  if (!existsSync(commercePath)) {
    return { commercePath: null, plans: [] }
  }

  const commerceSrc = readFileSync(commercePath, 'utf8')
  const pricingPath = resolve(projectDir, 'shared', 'pricing.ts')
  const pricingSrc = existsSync(pricingPath) ? readFileSync(pricingPath, 'utf8') : ''
  const plansById = new Map<string, CommercePaddlePlan>()

  const parsePlanBlocks = (src: string): void => {
    // Match declarative @aisaaskit/kit/commerce PlanDefinition / PRICING_PLANS object literals
    const objBlockRe = /\{[^{}]*\bid\s*:\s*['"]([a-zA-Z0-9_-]+)['"][^{}]*\}/gs
    for (const m of src.matchAll(objBlockRe)) {
      const block = m[0]
      const id = m[1]!.trim()
      const amountMatch = /\bamountCents\s*:\s*(\d+)/.exec(block)
      if (!amountMatch?.[1]) continue
      const amountCents = Number(amountMatch[1])
      if (!Number.isFinite(amountCents) || amountCents <= 0) continue

      const labelMatch = /\blabel\s*:\s*['"]([^'"]+)['"]/.exec(block)
      const modeMatch = /\bmode\s*:\s*['"](subscription|one_time)['"]/.exec(block)
      const intervalMatch = /\binterval\s*:\s*['"](month|year|one_time)['"]/.exec(block)
      const currencyMatch = /\bcurrency\s*:\s*['"]([A-Za-z]{3})['"]/.exec(block)

      const mode: 'subscription' | 'one_time' =
        modeMatch?.[1] === 'one_time'
          ? 'one_time'
          : modeMatch?.[1] === 'subscription'
            ? 'subscription'
            : intervalMatch?.[1] === 'one_time' || /lifetime|pack|one_time/i.test(id)
              ? 'one_time'
              : 'subscription'
      const interval: 'month' | 'year' | 'one_time' =
        mode === 'one_time'
          ? 'one_time'
          : ((intervalMatch?.[1] as 'month' | 'year' | 'one_time' | undefined) ?? 'month')

      const priceKeys = new Set<string>()
      const priceEnvKeysMatch = /\bpriceEnvKeys\s*:\s*\[([^\]]*)\]/s.exec(block)
      if (priceEnvKeysMatch?.[1]) {
        for (const km of priceEnvKeysMatch[1].matchAll(/['"]([A-Z][A-Z0-9_]*)['"]/g)) {
          if (km[1]) priceKeys.add(km[1])
        }
      }
      const priceEnvKeyMatch = /\bpriceEnvKey\s*:\s*['"]([A-Z][A-Z0-9_]*)['"]/.exec(block)
      if (priceEnvKeyMatch?.[1]) {
        priceKeys.add(priceEnvKeyMatch[1])
      }
      if (priceKeys.size === 0) {
        for (const fallbackKey of defaultPriceEnvKeysForPlanId(id)) {
          priceKeys.add(fallbackKey)
        }
      }

      if (!plansById.has(id)) {
        plansById.set(id, {
          id,
          label: labelMatch?.[1]?.trim() || id,
          mode,
          interval,
          amount_cents: amountCents,
          currency: (currencyMatch?.[1] ?? 'USD').toUpperCase(),
          price_env_keys: Array.from(priceKeys),
        })
      }
    }
  }

  parsePlanBlocks(commerceSrc)
  if (pricingSrc) {
    parsePlanBlocks(pricingSrc)
    // Also honor custom priceEnvKeys declared in server/commerce.ts referencing PRICING_PLANS.<id>
    const refBlockRe = /\{[^{}]*\bid\s*:\s*PRICING_PLANS\.([a-zA-Z0-9_-]+)\.id[^{}]*\}/gs
    for (const m of commerceSrc.matchAll(refBlockRe)) {
      const block = m[0]
      const id = m[1]!.trim()
      const existing = plansById.get(id)
      if (!existing) continue
      const priceKeys = new Set<string>()
      const priceEnvKeysMatch = /\bpriceEnvKeys\s*:\s*\[([^\]]*)\]/s.exec(block)
      if (priceEnvKeysMatch?.[1]) {
        for (const km of priceEnvKeysMatch[1].matchAll(/['"]([A-Z][A-Z0-9_]*)['"]/g)) {
          if (km[1]) priceKeys.add(km[1])
        }
      }
      const priceEnvKeyMatch = /\bpriceEnvKey\s*:\s*['"]([A-Z][A-Z0-9_]*)['"]/.exec(block)
      if (priceEnvKeyMatch?.[1]) {
        priceKeys.add(priceEnvKeyMatch[1])
      }
      if (priceKeys.size > 0) {
        existing.price_env_keys = Array.from(priceKeys)
      }
    }
  }

  // Legacy buildPlan(...) fallback
  const buildPlanRe =
    /buildPlan\s*\(\s*['"]([a-zA-Z0-9_-]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"](month|year|one_time)['"]\s*,\s*(\d+)/g
  for (const m of commerceSrc.matchAll(buildPlanRe)) {
    const id = m[1]!.trim()
    if (plansById.has(id)) continue
    const label = m[2]!.trim()
    const interval = m[3] as 'month' | 'year' | 'one_time'
    const amountCents = Number(m[4])
    if (!Number.isFinite(amountCents) || amountCents <= 0) continue
    plansById.set(id, {
      id,
      label,
      mode: interval === 'one_time' ? 'one_time' : 'subscription',
      interval,
      amount_cents: amountCents,
      currency: 'USD',
      price_env_keys: defaultPriceEnvKeysForPlanId(id),
    })
  }

  return {
    commercePath,
    plans: Array.from(plansById.values()),
  }
}
function validatePaddleVaultSecretsForEnv(
  env: 'sandbox' | 'production',
  apiKey: string,
  clientToken: string,
): void {
  if (env === 'sandbox') {
    if (apiKey.startsWith('pdl_live_')) {
      throw new CliExecutionError({
        code: 'PADDLE_ENV_PREFIX_MISMATCH',
        category: 'args',
        reason:
          'Refusing to sync a Paddle LIVE API key (pdl_live_*) into Cloudflare Worker sandbox environment.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Verify Console Vault credential `paddle_sandbox_api_key` holds a sandbox key (`pdl_sdbx_apikey_*`).',
      })
    }
    if (clientToken.startsWith('live_')) {
      throw new CliExecutionError({
        code: 'PADDLE_ENV_PREFIX_MISMATCH',
        category: 'args',
        reason:
          'Refusing to sync a Paddle LIVE client token (live_*) into Cloudflare Worker sandbox environment.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Verify Console Vault credential `paddle_sandbox_client_token` holds a sandbox token (`test_*`).',
      })
    }
  } else {
    if (apiKey.startsWith('pdl_sdbx_')) {
      throw new CliExecutionError({
        code: 'PADDLE_ENV_PREFIX_MISMATCH',
        category: 'args',
        reason:
          'Refusing to sync a Paddle SANDBOX API key (pdl_sdbx_*) into Cloudflare Worker production environment.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Verify Console Vault credential `paddle_live_api_key` holds a live key (`pdl_live_apikey_*`).',
      })
    }
    if (clientToken.startsWith('test_')) {
      throw new CliExecutionError({
        code: 'PADDLE_ENV_PREFIX_MISMATCH',
        category: 'args',
        reason:
          'Refusing to sync a Paddle SANDBOX client token (test_*) into Cloudflare Worker production environment.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Verify Console Vault credential `paddle_live_client_token` holds a live token (`live_*`).',
      })
    }
  }
}

async function provisionPaddleCatalogForPlans(opts: {
  apiBaseUrl: string
  apiKey: string
  appSlug: string
  productName: string
  plans: CommercePaddlePlan[]
  fetchImpl?: typeof fetch
}): Promise<PaddleCatalogProvisionResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const headers = {
    Authorization: `Bearer ${opts.apiKey}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }

  const paddleRequest = async <T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> => {
    const res = await fetchFn(`${opts.apiBaseUrl}${path}`, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const rawText = await res.text()
    if (!res.ok) {
      const safeDetail = redactSecretFromText(rawText.slice(0, 400), opts.apiKey)
      throw new CliExecutionError({
        code: 'PADDLE_CATALOG_PROVISION_FAILED',
        category: 'remote',
        reason: `Paddle API ${method} ${path} failed (HTTP ${res.status}): ${safeDetail}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: res.status >= 500 || res.status === 429,
      })
    }
    try {
      return JSON.parse(rawText) as T
    } catch {
      throw new CliExecutionError({
        code: 'PADDLE_CATALOG_PROVISION_FAILED',
        category: 'remote',
        reason: `Paddle API ${method} ${path} returned non-JSON response.`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
  }

  interface PaddleProductRecord {
    id: string
    name?: string
    status?: string
    custom_data?: Record<string, unknown> | null
  }
  interface PaddlePriceRecord {
    id: string
    product_id?: string
    description?: string
    unit_price?: { amount?: string; currency_code?: string }
    billing_cycle?: { interval?: string; frequency?: number } | null
    custom_data?: Record<string, unknown> | null
  }

  const productsRes = await paddleRequest<{ data?: PaddleProductRecord[] }>(
    'GET',
    '/products?status=active',
  )
  const products = Array.isArray(productsRes.data) ? productsRes.data : []
  const normalizedName = opts.productName.trim().toLowerCase()
  const normalizedSlug = opts.appSlug.trim().toLowerCase()
  let product = products.find((p) => {
    const customApp =
      typeof p.custom_data?.aisaas_app === 'string'
        ? p.custom_data.aisaas_app.trim().toLowerCase()
        : null
    if (customApp && customApp === normalizedSlug) return true
    const pName = typeof p.name === 'string' ? p.name.trim().toLowerCase() : ''
    return pName === normalizedName || pName === normalizedSlug
  })

  let productAction: 'reused' | 'created' = 'reused'
  if (!product) {
    const created = await paddleRequest<{ data?: PaddleProductRecord }>('POST', '/products', {
      name: opts.productName,
      tax_category: 'standard',
      description: `${opts.productName} billing plans`,
      custom_data: {
        aisaas_app: opts.appSlug,
        managed_by: 'aisaaskit',
      },
    })
    if (!created.data?.id) {
      throw new CliExecutionError({
        code: 'PADDLE_CATALOG_PROVISION_FAILED',
        category: 'remote',
        reason: 'Paddle POST /products succeeded without returning a product id.',
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
    product = created.data
    productAction = 'created'
  }

  const pricesRes = await paddleRequest<{ data?: PaddlePriceRecord[] }>(
    'GET',
    `/prices?product_id=${encodeURIComponent(product.id)}&status=active`,
  )
  const existingPrices = Array.isArray(pricesRes.data) ? pricesRes.data : []

  const provisionedPrices: PaddleCatalogProvisionedPrice[] = []
  const priceSecrets: Record<string, string> = {}

  for (const plan of opts.plans) {
    const targetAmount = String(plan.amount_cents)
    const targetCurrency = plan.currency.toUpperCase()
    const matchesCycle = (bc: { interval?: string; frequency?: number } | null | undefined) => {
      if (plan.mode === 'one_time') return bc === null || bc === undefined
      return (
        Boolean(bc) &&
        typeof bc?.interval === 'string' &&
        bc.interval.toLowerCase() === plan.interval &&
        (bc.frequency ?? 1) === 1
      )
    }

    let matched = existingPrices.find((pr) => {
      const sameAmount = String(pr.unit_price?.amount ?? '') === targetAmount
      const sameCurrency = (pr.unit_price?.currency_code ?? '').toUpperCase() === targetCurrency
      if (!sameAmount || !sameCurrency || !matchesCycle(pr.billing_cycle)) return false
      const customPlanId =
        typeof pr.custom_data?.aisaas_plan_id === 'string'
          ? pr.custom_data.aisaas_plan_id.trim()
          : null
      return customPlanId === plan.id
    })

    if (!matched) {
      matched = existingPrices.find((pr) => {
        const sameAmount = String(pr.unit_price?.amount ?? '') === targetAmount
        const sameCurrency = (pr.unit_price?.currency_code ?? '').toUpperCase() === targetCurrency
        return sameAmount && sameCurrency && matchesCycle(pr.billing_cycle)
      })
    }

    let priceAction: 'reused' | 'created' = 'reused'
    if (!matched) {
      const createdPrice = await paddleRequest<{ data?: PaddlePriceRecord }>('POST', '/prices', {
        product_id: product.id,
        description: `${opts.productName} - ${plan.label}`,
        name: plan.label,
        unit_price: {
          amount: targetAmount,
          currency_code: targetCurrency,
        },
        billing_cycle:
          plan.mode === 'one_time' ? null : { interval: plan.interval, frequency: 1 },
        custom_data: {
          aisaas_app: opts.appSlug,
          aisaas_plan_id: plan.id,
          managed_by: 'aisaaskit',
        },
      })
      if (!createdPrice.data?.id) {
        throw new CliExecutionError({
          code: 'PADDLE_CATALOG_PROVISION_FAILED',
          category: 'remote',
          reason: `Paddle POST /prices for plan "${plan.id}" succeeded without returning a price id.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }
      matched = createdPrice.data
      existingPrices.push(matched)
      priceAction = 'created'
    }

    for (const envKey of plan.price_env_keys) {
      priceSecrets[envKey] = matched.id
    }
    provisionedPrices.push({
      plan_id: plan.id,
      label: plan.label,
      price_id: matched.id,
      env_keys: plan.price_env_keys,
      amount_cents: plan.amount_cents,
      currency: targetCurrency,
      interval: plan.interval,
      action: priceAction,
    })
  }

  return {
    api_base_url: opts.apiBaseUrl,
    product_id: product.id,
    product_name: product.name ?? opts.productName,
    product_action: productAction,
    prices: provisionedPrices,
    price_secrets: priceSecrets,
  }
}

export async function syncPaddleSecretsToWrangler(opts: {
  dir: string
  cwd: string
  env: 'sandbox' | 'production'
  vaultEnv: 'sandbox' | 'production'
  configOverride?: string
  provisionCatalog: boolean
  dryRun: boolean
  yes: boolean
  flags: Record<string, FlagValue>
}): Promise<PaddleSecretsSyncResult> {
  const { dir, cwd, env, vaultEnv, configOverride, provisionCatalog, dryRun, yes, flags } = opts

  if (env === 'production' && !yes && !dryRun) {
    throw new CliExecutionError({
      code: 'CONFIRMATION_REQUIRED',
      category: 'authorization',
      reason:
        'Syncing Paddle secrets to Cloudflare Worker production requires explicit --yes confirmation.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      hint: 'Pass --dry-run to preview or --yes to confirm pushing secrets to production.',
    })
  }

  const resolvedTarget = resolveWranglerEnvArgs(dir, env, {
    strictMissingEnv: !dryRun,
    configPath: configOverride,
  })
  const bulkArgs = ['secret', 'bulk', ...resolvedTarget.envArgs]
  const cloudflarePlan = {
    worker_name: resolvedTarget.workerName,
    command: ['wrangler', ...bulkArgs],
    stdin_format: 'json' as const,
  }

  const vaultKeySpecs =
    env === 'sandbox'
      ? [
          {
            credKey: 'paddle_sandbox_api_key',
            envVar: 'PADDLE_SANDBOX_API_KEY',
            workerKey: 'PADDLE_API_KEY',
            required: true,
          },
          {
            credKey: 'paddle_sandbox_client_token',
            envVar: 'PADDLE_SANDBOX_CLIENT_TOKEN',
            workerKey: 'PADDLE_CLIENT_TOKEN',
            required: true,
          },
          {
            credKey: 'paddle_sandbox_webhook_secret',
            envVar: 'PADDLE_SANDBOX_WEBHOOK_SECRET',
            workerKey: 'PADDLE_WEBHOOK_SECRET',
            required: false,
          },
        ]
      : [
          {
            credKey: 'paddle_live_api_key',
            envVar: 'PADDLE_LIVE_API_KEY',
            workerKey: 'PADDLE_API_KEY',
            required: true,
          },
          {
            credKey: 'paddle_live_client_token',
            envVar: 'PADDLE_LIVE_CLIENT_TOKEN',
            workerKey: 'PADDLE_CLIENT_TOKEN',
            required: true,
          },
          {
            credKey: 'paddle_live_webhook_secret',
            envVar: 'PADDLE_LIVE_WEBHOOK_SECRET',
            workerKey: 'PADDLE_WEBHOOK_SECRET',
            required: false,
          },
        ]

  const vaultKeys = vaultKeySpecs.map((k) => k.credKey)
  const parsedPlans = provisionCatalog ? parseCommercePaddlePlans(dir) : { commercePath: null, plans: [] }

  if (dryRun) {
    const plannedKeys = new Set<string>(vaultKeySpecs.map((k) => k.workerKey))
    for (const plan of parsedPlans.plans) {
      for (const key of plan.price_env_keys) plannedKeys.add(key)
    }
    const sortedPlanned = Array.from(plannedKeys).sort()
    const notices: string[] = []
    if (provisionCatalog && parsedPlans.plans.length === 0) {
      notices.push(
        'No Paddle plan definitions found in server/commerce.ts; only Vault credentials will be synced.',
      )
    }
    return {
      provider: 'paddle',
      env,
      vault_env: vaultEnv,
      dry_run: true,
      values_masked: true,
      zero_temp_files: true,
      vault_keys: vaultKeys,
      synced_keys: sortedPlanned,
      secret_count: sortedPlanned.length,
      skipped_optional_keys: [],
      provision_catalog: provisionCatalog,
      ...(provisionCatalog ? { planned_catalog_plans: parsedPlans.plans } : {}),
      auth_fallback_used: false,
      cloudflare_plan: cloudflarePlan,
      notices,
    }
  }

  const conn = resolveConsoleConnection({
    targetEnv: vaultEnv as ConsoleTargetEnv,
    flags,
    cwd,
    processEnv: process.env,
    allowMissing: true,
  })
  const hasConsoleAuth = Boolean(conn.baseUrl && conn.token)
  let vaultRes: Awaited<ReturnType<typeof resolveVaultCredentials>> | null = null
  if (hasConsoleAuth) {
    try {
      vaultRes = await resolveVaultCredentials({
        keys: vaultKeys,
        env: vaultEnv as ConsoleTargetEnv,
        consoleOpts: { flags, cwd, processEnv: process.env },
        bypassCache: true,
      })
    } catch {
      vaultRes = null
    }
  }

  const secretsPayload: Record<string, string> = {}
  const missingRequired: string[] = []
  const skippedOptional: string[] = []
  const notices: string[] = []
  let usedEnvFallback = false

  for (const spec of vaultKeySpecs) {
    const vaultVal = vaultRes?.ok
      ? extractVaultSecretValue(vaultRes, spec.credKey, spec.envVar)
      : undefined
    if (vaultVal) {
      secretsPayload[spec.workerKey] = vaultVal
      continue
    }

    const envSpecificVal = process.env[spec.envVar]?.trim()
    const allowGenericEnvFallback = !(env === 'sandbox' && spec.workerKey === 'PADDLE_WEBHOOK_SECRET')
    const envGenericVal = allowGenericEnvFallback ? process.env[spec.workerKey]?.trim() : undefined
    const localEnvVal = envSpecificVal || envGenericVal
    const localEnvSource = envSpecificVal ? spec.envVar : envGenericVal ? spec.workerKey : null
    if (localEnvVal && localEnvSource) {
      secretsPayload[spec.workerKey] = localEnvVal
      usedEnvFallback = true
      notices.push(
        `Vault credential "${spec.credKey}" unavailable; fell back to local environment variable "${localEnvSource}" for "${spec.workerKey}".`,
      )
      continue
    }

    if (spec.required) {
      missingRequired.push(spec.credKey)
    } else {
      skippedOptional.push(spec.workerKey)
      const fallbackEnvHint = allowGenericEnvFallback
        ? `${spec.envVar} / ${spec.workerKey}`
        : spec.envVar
      notices.push(
        `Optional Vault credential "${spec.credKey}" was not found in Console Vault (${vaultEnv}) or local env (${fallbackEnvHint}); skipped "${spec.workerKey}".`,
      )
    }
  }

  if (missingRequired.length > 0) {
    if (!hasConsoleAuth && !usedEnvFallback) {
      const missing: Array<'url' | 'token'> = []
      if (!conn.baseUrl) missing.push('url')
      if (!conn.token) missing.push('token')
      throw authRequiredError({
        env: conn.env,
        legacyCode: 'MISSING_CONSOLE_CREDENTIALS',
        missing,
        extraHint: `Console Vault credentials are read from --vault-env ${vaultEnv} (default: production). Run \`aisaaskit login --env ${vaultEnv}\` or export local env vars (${vaultKeySpecs
          .filter((s) => s.required)
          .map((s) => `${s.envVar}/${s.workerKey}`)
          .join(', ')}) first.`,
      })
    }
    if (hasConsoleAuth && !vaultRes?.ok) {
      throw new CliExecutionError({
        code: 'VAULT_RESOLVE_FAILED',
        category: 'remote',
        reason: `Failed to resolve Paddle credentials (${vaultKeys.join(', ')}) from Console Vault (${vaultEnv}).`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: true,
        hint: `Verify Console Vault connectivity with \`aisaaskit whoami --env ${vaultEnv} --json\`, or export local env vars (${vaultKeySpecs
          .filter((s) => s.required)
          .map((s) => `${s.envVar}/${s.workerKey}`)
          .join(', ')}).`,
      })
    }
    const missingEnvHints = vaultKeySpecs
      .filter((s) => missingRequired.includes(s.credKey))
      .map((s) => `${s.envVar} / ${s.workerKey}`)
    throw new CliExecutionError({
      code: 'VAULT_CREDENTIAL_MISSING',
      category: 'authorization',
      reason: `Missing required Paddle credential(s) in Console Vault (${vaultEnv}) and local environment: ${missingRequired.join(', ')}.`,
      exitCode: EXIT_CODES.AWAITING_AUTH,
      hint: `Add ${missingRequired.join(', ')} to Console Credential Vault (${vaultEnv}) or export local env vars (${missingEnvHints.join(', ')}) and re-run.`,
    })
  }

  validatePaddleVaultSecretsForEnv(
    env,
    secretsPayload.PADDLE_API_KEY!,
    secretsPayload.PADDLE_CLIENT_TOKEN!,
  )

  let catalogResult: PaddleCatalogProvisionResult | undefined
  if (provisionCatalog) {
    if (parsedPlans.plans.length === 0) {
      notices.push(
        'No Paddle plan definitions found in server/commerce.ts; skipped catalog provisioning.',
      )
    } else {
      const parsedCfg = resolvedTarget.configPath ? loadWranglerConfig(resolvedTarget.configPath) : null
      const meta = loadLocalPaddleCatalogMetadata(dir, parsedCfg)
      const appSlug =
        (parsedCfg?.name ?? basename(dir))
          .trim()
          .replace(/-(?:sandbox|production|prod|local)$/i, '') || 'aisaas-app'
      const productName = meta.primaryAppName ?? appSlug
      const apiBaseUrl =
        env === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com'

      catalogResult = await provisionPaddleCatalogForPlans({
        apiBaseUrl,
        apiKey: secretsPayload.PADDLE_API_KEY!,
        appSlug,
        productName,
        plans: parsedPlans.plans,
      })
      for (const [k, v] of Object.entries(catalogResult.price_secrets)) {
        secretsPayload[k] = v
      }
    }
  }

  assertWranglerInstalled(dir)
  const bulkInput = JSON.stringify(secretsPayload)
  const secretValues = Object.values(secretsPayload)
  const bulkRes = runWranglerWithAuthFallback(bulkArgs, {
    cwd: dir,
    input: bulkInput,
    timeoutMs: WRANGLER_ENV_TIMEOUT_MS,
  })

  if ((bulkRes.error || bulkRes.status !== 0) && isWranglerMissingResult(bulkRes)) {
    const safeDetail = redactAllSecretsFromText(
      bulkRes.error?.message ?? formatWranglerErrorTail(bulkRes.stdout, bulkRes.stderr),
      secretValues,
    )
    throw createWranglerNotInstalledError(dir, safeDetail)
  }

  if (bulkRes.error || bulkRes.status !== 0) {
    const safeTail = redactAllSecretsFromText(
      bulkRes.error?.message ?? formatWranglerErrorTail(bulkRes.stdout, bulkRes.stderr),
      secretValues,
    )
    throw new CliExecutionError({
      code: 'WRANGLER_SECRET_BULK_FAILED',
      category: 'remote',
      reason: `Failed to sync Paddle secrets via \`wrangler secret bulk\` to "${env}" (exit ${bulkRes.status ?? 'error'}): ${safeTail}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  if (bulkRes.retriedWithoutApiToken) {
    notices.push(
      'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
    )
  }

  const syncedKeys = Object.keys(secretsPayload).sort()
  return {
    provider: 'paddle',
    env,
    vault_env: vaultEnv,
    dry_run: false,
    values_masked: true,
    zero_temp_files: true,
    vault_keys: vaultKeys,
    synced_keys: syncedKeys,
    secret_count: syncedKeys.length,
    skipped_optional_keys: skippedOptional,
    provision_catalog: provisionCatalog,
    ...(catalogResult
      ? {
          catalog: {
            api_base_url: catalogResult.api_base_url,
            product_id: catalogResult.product_id,
            product_name: catalogResult.product_name,
            product_action: catalogResult.product_action,
            prices: catalogResult.prices,
          },
        }
      : {}),
    auth_fallback_used: bulkRes.retriedWithoutApiToken,
    cloudflare_plan: cloudflarePlan,
    notices,
  }
}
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

  // Detect default plan definitions from server/commerce.ts and shared/pricing.ts
  // Supports both declarative @aisaaskit/kit/commerce PlanDefinition objects and legacy buildPlan(...) calls.
  for (const planSrcPath of [
    resolve(projectDir, 'server', 'commerce.ts'),
    resolve(projectDir, 'shared', 'pricing.ts'),
  ]) {
    if (!existsSync(planSrcPath)) continue
    const commerceSrc = readFileSync(planSrcPath, 'utf8')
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
