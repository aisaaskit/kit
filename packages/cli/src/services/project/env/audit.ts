import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { EXIT_CODES, projectApiPath, TargetEnvSchema, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../../core/argv.js'
import { consoleFetchJson, resolveConsoleConnection } from '../../../core/console-client.js'
import { CliExecutionError, okResult, type CommandResult } from '../../../core/envelope.js'
import { resolveTrackingFilePath } from '../../../core/project-paths.js'
import type { CommandContext } from '../../../core/registry.js'
import {
  CANONICAL_DASHBOARD_SERVICE_NAME,
  DEPRECATED_DASHBOARD_SERVICE_NAME,
  GOOGLE_OAUTH_KEY_RE,
  OPTIONAL_AGENT_ENV_KEYS,
  PADDLE_CREDENTIAL_KEY_RE,
  PADDLE_LIVE_PREFIX_RE,
  PADDLE_SANDBOX_PREFIX_RE,
  PRIMARY_PADDLE_PRICE_ALIAS_GROUP,
  SECONDARY_PADDLE_PRICE_KEY_RE,
  SECRET_CLASSIFY_RE,
  SECRET_PATTERNS,
  type CredentialPrefixIssue,
  type CredentialsReadiness,
  type EnvCheckFinding,
  type EnvCheckResult,
  type PaddleCatalogCheckResult,
  type PaddleKeyInspection,
  type PaddleKeyInspectionMode,
  type PaddleKeyPrefixStatus,
  type TelemetryProbeResult,
  type TelemetryReadiness,
  type WranglerBindingConfig,
} from './types.js'
import {
  inspectDeprecatedDashboardServiceBindings,
  inspectWranglerEnvironments,
  isPlaceholderKvId,
  loadWranglerConfig,
  resolveEnvBaseUrl,
  resolveExplicitOrDefaultWranglerConfig,
} from './wrangler-jsonc.js'
import {
  extractRequiredEnvKeysFromConfig,
  fetchRemoteWorkerSecretNames,
  isTrackedPaddleKey,
  parseEnvFileEntries,
  parseEnvFileKeys,
} from './secrets.js'
import { verifyPaddleCatalogAlignment } from './paddle.js'
export function scanClientDirsForSecrets(projectDir: string): EnvCheckFinding[] {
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
  const DASHBOARD_TOKEN_KEY_RE = /^(?:AISAAS_DASHBOARD_TOKEN|AISAAS_API_TOKEN|DASHBOARD_API_TOKEN|AISAAS_INGEST_TOKEN)$/i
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

  const resolvedWranglerForEnv = resolveExplicitOrDefaultWranglerConfig(projectDir, opts?.configPath)
  const envSearchDirs = Array.from(
    new Set([
      resolve(projectDir),
      ...(resolvedWranglerForEnv ? [dirname(resolvedWranglerForEnv.absolute)] : []),
    ]),
  )

  for (const searchDir of envSearchDirs) {
    for (const candidate of fileCandidates) {
      const abs = resolve(searchDir, candidate.rel)
      if (!existsSync(abs)) continue
      const sourceLabel = relative(resolve(projectDir), abs).split('\\').join('/')
      if (candidate.countsForRemoteReadiness) {
        checkedSources.push(sourceLabel)
      }
      for (const entry of parseEnvFileEntries(abs)) {
        if (candidate.countsForRemoteReadiness) {
          recordKeyPresence(entry.key, entry.value)
        } else if (
          !opts?.remoteSecrets &&
          (DASHBOARD_URL_KEY_RE.test(entry.key) || DASHBOARD_TOKEN_KEY_RE.test(entry.key))
        ) {
          recordKeyPresence(entry.key, entry.value)
        }
        checkPair(entry.key, entry.value, sourceLabel, candidate.severity, candidate.countsForRemoteReadiness)
      }
    }
    if (!opts?.remoteSecrets) {
      for (const localTelemetryFile of ['.env', '.env.local']) {
        const abs = resolve(searchDir, localTelemetryFile)
        if (!existsSync(abs)) continue
        for (const entry of parseEnvFileEntries(abs)) {
          if (DASHBOARD_URL_KEY_RE.test(entry.key) || DASHBOARD_TOKEN_KEY_RE.test(entry.key)) {
            recordKeyPresence(entry.key, entry.value)
          }
        }
      }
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
    'src/index.js',
    'worker/src/index.ts',
    'worker/src/index.js',
    'worker/index.ts',
    'worker/index.js',
    'worker/src/analytics.ts',
    'api/src/index.ts',
  ]
  const resolvedTrackingFile = resolveTrackingFilePath(projectDir)
  if (resolvedTrackingFile) {
    candidateTrackingFiles.push(resolvedTrackingFile.relative)
  }
  const hasServerTrackingCode = envSearchDirs.some((searchDir) =>
    candidateTrackingFiles.some((rel) => {
      const abs = resolve(searchDir, rel)
      if (!existsSync(abs)) return false
      try {
        const txt = readFileSync(abs, 'utf8')
        return (
          txt.includes('createTrackingRoutes') ||
          txt.includes('createCollectHandler') ||
          txt.includes('createAnalyticsIngestHandler') ||
          txt.includes('AISAAS_DASHBOARD_TOKEN') ||
          txt.includes('AISAAS_API_TOKEN') ||
          txt.includes('AISAAS_DASHBOARD_URL') ||
          txt.includes('recordServerEvent') ||
          txt.includes('forwardToDashboard') ||
          /['"]\/e['"]/.test(txt)
        )
      } catch {
        return false
      }
    }),
  )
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
        ? `DASHBOARD binding or /e tracking is configured, but neither AISAAS_DASHBOARD_TOKEN nor AISAAS_API_TOKEN / DASHBOARD_API_TOKEN exists in remote Worker secrets or vars for "${env}". Telemetry will stay local-only until set via \`wrangler secret put AISAAS_DASHBOARD_TOKEN --env ${env}\`.`
        : `DASHBOARD binding or /e tracking is configured, but neither AISAAS_DASHBOARD_TOKEN nor AISAAS_API_TOKEN is found in local "${env}" env files/vars. Verify remote Worker secrets with \`--remote-secrets\` or set via \`wrangler secret put AISAAS_DASHBOARD_TOKEN --env ${env}\`.`,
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
        : `No Paddle keys found in local files/vars; remote Cloudflare Worker secrets were not queried (pass '--remote-secrets' or run 'aisaaskit project env secrets --env ${env} --remote').`,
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
        ? `Missing AISAAS_DASHBOARD_TOKEN (or AISAAS_API_TOKEN) in remote Cloudflare Worker secrets for "${env}" (required by DASHBOARD binding / /e tracking).`
        : `AISAAS_DASHBOARD_TOKEN (or AISAAS_API_TOKEN) not found in local "${env}" env files/vars (verify remote Worker secrets with '--remote-secrets').`,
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
      `Set AISAAS_DASHBOARD_TOKEN (or AISAAS_API_TOKEN) via \`aisaaskit project env set AISAAS_DASHBOARD_TOKEN --env ${env} --remote --value-stdin\` or \`wrangler secret put AISAAS_DASHBOARD_TOKEN --env ${env}\`.`,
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
    configPath: opts?.configPath ?? resolved.relative,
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
export function executeEnvDiff(ctx: CommandContext, commandId: string): CommandResult {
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
    commandId,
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
}
