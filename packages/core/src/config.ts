import { z } from 'zod'
import { TargetEnvSchema } from './env.js'
import { AisaasError } from './errors.js'

export const SiteLayoutSchema = z.enum([
  'tool-first',
  'workspace-first',
  'content-first',
  'game-portal',
])
export type SiteLayout = z.infer<typeof SiteLayoutSchema>

export const EnvBindingConfigSchema = z.object({
  domain: z.string().min(1),
  workerName: z.string().min(1).optional(),
  d1DatabaseId: z.string().min(1).optional(),
  r2Bucket: z.string().min(1).optional(),
  ga4MeasurementId: z.string().min(1).optional(),
  robotsNoIndex: z.boolean().optional(),
})
export type EnvBindingConfig = z.infer<typeof EnvBindingConfigSchema>

export const SiteDomainsSchema = z.object({
  local: z.string().min(1).optional(),
  sandbox: z.string().min(1).optional(),
  production: z.string().min(1).optional(),
})
export type SiteDomains = z.infer<typeof SiteDomainsSchema>

export const SiteEnvsSchema = z.object({
  local: EnvBindingConfigSchema.optional(),
  sandbox: EnvBindingConfigSchema.optional(),
  production: EnvBindingConfigSchema.optional(),
})
export type SiteEnvs = z.infer<typeof SiteEnvsSchema>

export const PluginEntrySchema = z.union([
  z.string().min(1),
  z.object({
    id: z.string().min(1),
    enabled: z.boolean().default(true),
    options: z.record(z.unknown()).default({}),
  }),
])
export type PluginEntry = z.infer<typeof PluginEntrySchema>

export const BillingProviderSchema = z.enum(['paddle', 'stripe', 'polar', 'creem', 'none'])
export type BillingProvider = z.infer<typeof BillingProviderSchema>

const ProjectSlugSchema = z
  .string()
  .regex(
    /^(?:[a-z0-9][a-z0-9-]*|\{\{APP_SLUG\}\})$/,
    'project_id must be lowercase alphanumeric with hyphens',
  )

const CapabilitiesInputSchema = z.union([
  z.array(z.string().min(1)),
  z.record(z.boolean()),
])

const SENSITIVE_KEY_PATTERN =
  /(secret|api_?key|api_?token|bearer_?token|github_?token|cf_?token|cloudflare_?token|refresh_?token|access_?token|auth_?token|password|passwd|private_?key|webhook_?key|client_?secret|signing_?key|hmac_?key|encryption_?key)/i

const BENIGN_META_KEY_SUFFIX_PATTERN = /(?:header|env_?key|name)$/i

const SAFE_SECRET_REF_PATTERN = /^(env:[A-Z0-9_]+|secret:\/\/[a-zA-Z0-9._/-]+|\$\{[A-Z0-9_]+\})$/

const PLAINTEXT_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{12,}/,
  /(?:^|[^A-Za-z0-9_])sk_(?:live|test)_[A-Za-z0-9]{12,}/,
  /(?:^|[^A-Za-z0-9_-])pdl_[A-Za-z0-9_-]{12,}/,
  /(?:^|[^A-Za-z0-9_-])GOCSPX-[A-Za-z0-9_-]{12,}/,
  /(?:^|[^A-Za-z0-9_-])re_[A-Za-z0-9_-]{12,}/,
  /(?:^|[^A-Za-z0-9_-])e2b_[A-Za-z0-9_-]{12,}/,
  /(?:^|[^A-Za-z0-9_])whsec_[A-Za-z0-9_-]{12,}/,
  /(?:^|[^A-Za-z0-9_])ghp_[A-Za-z0-9]{20,}/,
  /(?:^|[^A-Za-z0-9_])gho_[A-Za-z0-9]{20,}/,
  /(?:^|[^A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/,
  /(?:^|[^A-Za-z0-9_])AKIA[0-9A-Z]{16}(?:[^0-9A-Z]|$)/,
  /(?:^|[^A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}/,
  /(?:^|[^A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/,
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

function scanForPlaintextSecrets(
  value: unknown,
  path: string,
  inSensitiveKey: boolean,
  seen: WeakSet<object>,
): void {
  if (value === null || value === undefined) return

  if (typeof value === 'string') {
    if (
      inSensitiveKey &&
      value.trim().length > 0 &&
      !SAFE_SECRET_REF_PATTERN.test(value.trim())
    ) {
      throw new AisaasError(
        'SECRET_IN_CONFIG',
        `Sensitive field "${path}" must store a secret reference (env:VAR or secret://...), not a plaintext value.`,
        { details: { path } },
      )
    }
    for (const pattern of PLAINTEXT_SECRET_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        throw new AisaasError(
          'SECRET_IN_CONFIG',
          `Plaintext secret detected at "${path}". Use a secret reference (e.g. "env:MY_SECRET" or "secret://...") instead.`,
          { details: { path } },
        )
      }
    }
    return
  }

  if (typeof value !== 'object') return

  if (seen.has(value)) return
  seen.add(value)

  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      scanForPlaintextSecrets(item, `${path}[${index}]`, inSensitiveKey, seen),
    )
    return
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const childPath = `${path}.${key}`
    const isBenignMetaKey = BENIGN_META_KEY_SUFFIX_PATTERN.test(key)
    const childSensitive =
      !isBenignMetaKey && (inSensitiveKey || SENSITIVE_KEY_PATTERN.test(key))
    scanForPlaintextSecrets(entry, childPath, childSensitive, seen)
  }
}

export function assertNoPlaintextSecrets(value: unknown, path = 'config'): void {
  scanForPlaintextSecrets(value, path, false, new WeakSet<object>())
}

export const scanPlaintextSecrets = assertNoPlaintextSecrets

function normalizeComparableDomain(rawDomain: string): string {
  return rawDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
}

function normalizeCapabilities(
  raw: z.infer<typeof CapabilitiesInputSchema> | undefined,
): string[] {
  if (!raw) return []
  if (Array.isArray(raw)) return [...raw]
  return Object.entries(raw)
    .filter(([, enabled]) => Boolean(enabled))
    .map(([name]) => name)
}

const ENV_KEYS = ['local', 'sandbox', 'production'] as const

const RawSiteConfigSchema = z.object({
  project_id: ProjectSlugSchema.optional(),
  projectId: ProjectSlugSchema.optional(),
  name: z.string().min(1).optional(),
  layout: SiteLayoutSchema.optional(),
  template: SiteLayoutSchema.optional(),
  envs: SiteEnvsSchema.optional(),
  domains: SiteDomainsSchema.optional(),
  channels: z.array(z.string().min(1)).optional(),
  capabilities: CapabilitiesInputSchema.optional(),
  plugins: z.array(PluginEntrySchema).default([]),
  billing: z
    .object({
      provider: BillingProviderSchema.default('none'),
      secretRef: z.string().min(1).optional(),
      webhookSecretRef: z.string().min(1).optional(),
    })
    .optional(),
  ai: z
    .object({
      globalDailyCostCapUsd: z.number().finite().positive().optional(),
      defaultModel: z.string().min(1).optional(),
    })
    .optional(),
  agent: z
    .object({
      mode: z.enum(['edge', 'sandbox']).optional(),
      sandbox: z.boolean().optional(),
      withSandbox: z.boolean().optional(),
      sandboxProvider: z.enum(['auto', 'cloudflare', 'e2b', 'http']).optional(),
    })
    .optional(),
  seo: z
    .object({
      brandSuffix: z.string().optional(),
      defaultLocale: z.string().default('en'),
      locales: z.array(z.string()).default(['en']),
    })
    .optional(),
  meta: z.record(z.unknown()).optional(),
  minimal: z.boolean().optional(),
  adoptionTier: z.enum(['tier1', 'tier2', 'full']).optional(),
  framework: z.string().min(1).optional(),
  wranglerConfig: z.string().min(1).optional(),
  workerConfig: z.string().min(1).optional(),
  trackingFile: z.string().min(1).optional(),
  tagline: z.string().optional(),
  description: z.string().optional(),
})

export const SiteConfigSchema = RawSiteConfigSchema.superRefine((raw, ctx) => {
  try {
    assertNoPlaintextSecrets(raw, 'aisaas.config')
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : 'Plaintext secret detected in site config',
    })
  }

  if (!raw.project_id && !raw.projectId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['project_id'],
      message: 'project_id (or projectId) is required',
    })
  } else if (raw.project_id && raw.projectId && raw.project_id !== raw.projectId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['projectId'],
      message: `project_id ("${raw.project_id}") and projectId ("${raw.projectId}") must match when both are provided`,
    })
  }

  if (!raw.layout && !raw.template) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['layout'],
      message: 'layout (or template) is required',
    })
  } else if (raw.layout && raw.template && raw.layout !== raw.template) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['template'],
      message: `layout ("${raw.layout}") and template ("${raw.template}") must match when both are provided`,
    })
  }

  const hasAnyEnv = ENV_KEYS.some((k) => Boolean(raw.envs?.[k] || raw.domains?.[k]))
  if (!hasAnyEnv) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['envs'],
      message: 'At least one environment must be configured via envs or domains',
    })
  }

  for (const envKey of ENV_KEYS) {
    const envDomain = raw.envs?.[envKey]?.domain
    const modernDomain = raw.domains?.[envKey]
    if (
      envDomain &&
      modernDomain &&
      normalizeComparableDomain(envDomain) !== normalizeComparableDomain(modernDomain)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['domains', envKey],
        message: `envs.${envKey}.domain ("${envDomain}") and domains.${envKey} ("${modernDomain}") must match when both are provided`,
      })
    }
  }
}).transform((raw) => {
  const projectId = (raw.project_id ?? raw.projectId)!
  const layout = (raw.layout ?? raw.template)!

  const envs: SiteEnvs = {}
  const domains: SiteDomains = {}

  for (const envKey of ENV_KEYS) {
    const envCfg = raw.envs?.[envKey]
    const modernDomain = raw.domains?.[envKey]
    if (envCfg) {
      envs[envKey] = { ...envCfg }
      domains[envKey] = modernDomain ?? envCfg.domain
    } else if (modernDomain) {
      envs[envKey] = { domain: modernDomain }
      domains[envKey] = modernDomain
    }
  }

  const channels = raw.channels ? [...raw.channels] : []
  const capabilities = normalizeCapabilities(raw.capabilities)

  return {
    project_id: projectId,
    projectId,
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    layout,
    template: layout,
    envs,
    domains,
    channels,
    capabilities,
    plugins: [...raw.plugins],
    ...(raw.billing !== undefined ? { billing: raw.billing } : {}),
    ...(raw.ai !== undefined ? { ai: raw.ai } : {}),
    ...(raw.agent !== undefined ? { agent: raw.agent } : {}),
    ...(raw.seo !== undefined ? { seo: raw.seo } : {}),
    ...(raw.meta !== undefined ? { meta: raw.meta } : {}),
    ...(raw.minimal !== undefined ? { minimal: raw.minimal } : {}),
    ...(raw.adoptionTier !== undefined ? { adoptionTier: raw.adoptionTier } : {}),
    ...(raw.framework !== undefined ? { framework: raw.framework } : {}),
    ...(raw.wranglerConfig !== undefined ? { wranglerConfig: raw.wranglerConfig } : {}),
    ...(raw.workerConfig !== undefined ? { workerConfig: raw.workerConfig } : {}),
    ...(raw.trackingFile !== undefined ? { trackingFile: raw.trackingFile } : {}),
    ...(raw.tagline !== undefined ? { tagline: raw.tagline } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
  }
})

export type SiteConfigInput = z.input<typeof SiteConfigSchema>
export type SiteConfig = z.output<typeof SiteConfigSchema>

export function defineConfig(cfg: SiteConfigInput): Readonly<SiteConfig> {
  assertNoPlaintextSecrets(cfg, 'aisaas.config')
  const parsed = SiteConfigSchema.safeParse(cfg)
  if (!parsed.success) {
    throw new AisaasError('VALIDATION_ERROR', `Invalid site config: ${parsed.error.message}`, {
      details: { issues: parsed.error.issues },
    })
  }

  // Enforce pairwise environment isolation across all defined environments (local, sandbox, production)
  const definedEnvs = ENV_KEYS.map((envName) => [envName, parsed.data.envs[envName]] as const).filter(
    (entry): entry is readonly [(typeof entry)[0], EnvBindingConfig] => entry[1] !== undefined,
  )

  for (let i = 0; i < definedEnvs.length; i++) {
    for (let j = i + 1; j < definedEnvs.length; j++) {
      const [envA, cfgA] = definedEnvs[i]
      const [envB, cfgB] = definedEnvs[j]

      if (normalizeComparableDomain(cfgA.domain) === normalizeComparableDomain(cfgB.domain)) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `${envA} and ${envB} environments must not share the same domain`,
        )
      }
      if (cfgA.workerName && cfgB.workerName && cfgA.workerName === cfgB.workerName) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `${envA} and ${envB} environments must not share the same workerName`,
        )
      }
      if (cfgA.d1DatabaseId && cfgB.d1DatabaseId && cfgA.d1DatabaseId === cfgB.d1DatabaseId) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `${envA} and ${envB} environments must not share the same D1 database ID`,
        )
      }
      if (cfgA.r2Bucket && cfgB.r2Bucket && cfgA.r2Bucket === cfgB.r2Bucket) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `${envA} and ${envB} environments must not share the same R2 bucket`,
        )
      }
      if (
        cfgA.ga4MeasurementId &&
        cfgB.ga4MeasurementId &&
        cfgA.ga4MeasurementId.trim().toLowerCase() === cfgB.ga4MeasurementId.trim().toLowerCase()
      ) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `${envA} and ${envB} environments must not share the same GA4 measurement ID`,
        )
      }
    }
  }

  Object.freeze(parsed.data.envs)
  Object.freeze(parsed.data.domains)
  Object.freeze(parsed.data.channels)
  Object.freeze(parsed.data.capabilities)
  Object.freeze(parsed.data.plugins)
  return Object.freeze(parsed.data)
}

export function getEnvConfig(
  config: SiteConfig,
  env: z.infer<typeof TargetEnvSchema>,
): EnvBindingConfig | undefined {
  return config.envs[env]
}
