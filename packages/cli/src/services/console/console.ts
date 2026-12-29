import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getStringFlag } from '../../core/argv.js'
import {
  maskContextProfile,
  upsertContextProfile,
  validateContextName,
  VALID_CONTROL_ADAPTERS,
  type ControlPlaneAdapter,
  type MaskedContextProfile,
} from '../../core/context-store.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry } from '../../core/registry.js'
import {
  createWranglerNotInstalledError,
  isWranglerMissingResult,
  runWranglerWithAuthFallback,
} from '../../core/wrangler.js'
import { parseJsonc } from '../../core/yaml.js'

export const DEFAULT_CONTROL_SOURCE = 'https://github.com/aisaaskit/console.git'
// Cloudflare Worker service name kept as `aisaas-dashboard` to preserve live Service Bindings.
export const DEFAULT_CONTROL_NAME = 'aisaas-dashboard'
export const SANDBOX_D1_PLACEHOLDER = 'REPLACE_WITH_SANDBOX_D1_ID'
export const PROD_D1_PLACEHOLDER = 'REPLACE_WITH_PROD_D1_ID'

const COPY_EXCLUDED_NAMES = new Set(['.git', 'node_modules', '.wrangler', 'dist'])
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/

export interface ControlPlaneConfig {
  schema_version: 1
  name: string
  adapter: ControlPlaneAdapter
  domain: string | null
  sandbox_domain: string | null
  workspace_mode: 'self-hosted'
  created_at: string
}

export type ControlDeployEnv = 'sandbox' | 'production'

export interface ControlPlaneStatusReport {
  dir: string
  env: ControlDeployEnv
  adapter: ControlPlaneAdapter
  config_path: string
  wrangler_path: string | null
  worker_name: string | null
  database_binding: string | null
  database_name: string | null
  database_id: string | null
  r2_bucket: string | null
  domains: string[]
  target_url: string | null
  has_placeholder_d1: boolean
  assets_directory: string | null
  assets_missing: boolean
  ready: boolean
  blockers: string[]
  warnings: string[]
}

export interface ControlPlaneDeployPlan {
  adapter: ControlPlaneAdapter
  env: ControlDeployEnv
  dir: string
  worker_name: string
  database_binding: string
  database_name: string
  r2_bucket: string
  build_command: string[] | null
  migrations_command: string[]
  deploy_command: string[]
  target_url: string | null
  register_context: string | null
}

export interface ControlPlaneDeployResult extends ControlPlaneDeployPlan {
  dry_run: boolean
  deployed: boolean
  assets_built: boolean
  migrations_applied: boolean
  ready: boolean
  blockers: string[]
  registered_context?: MaskedContextProfile | null
}

export interface ControlPlaneDeployAdapter {
  readonly id: ControlPlaneAdapter
  readonly supported: boolean
  inspectStatus(opts: {
    dir: string
    env: ControlDeployEnv
    config: ControlPlaneConfig
  }): ControlPlaneStatusReport
  buildDeployPlan(opts: {
    dir: string
    env: ControlDeployEnv
    config: ControlPlaneConfig
    registerContext?: string
  }): { plan: ControlPlaneDeployPlan; status: ControlPlaneStatusReport }
  deploy(opts: {
    dir: string
    env: ControlDeployEnv
    config: ControlPlaneConfig
    registerContext?: string
    dryRun: boolean
    yes: boolean
  }): ControlPlaneDeployResult
}

interface WranglerRoute {
  pattern?: string
  custom_domain?: boolean
  [key: string]: unknown
}

interface WranglerD1Database {
  binding?: string
  database_name?: string
  database_id?: string
  migrations_dir?: string
  [key: string]: unknown
}

interface WranglerR2Bucket {
  binding?: string
  bucket_name?: string
  [key: string]: unknown
}

interface WranglerServiceBinding {
  binding?: string
  service?: string
  [key: string]: unknown
}

interface WranglerAssetsConfig {
  directory?: string
  binding?: string
  [key: string]: unknown
}

interface WranglerEnvSection {
  name?: string
  account_id?: string
  workers_dev?: boolean
  routes?: Array<string | WranglerRoute>
  vars?: Record<string, unknown>
  assets?: WranglerAssetsConfig
  d1_databases?: WranglerD1Database[]
  r2_buckets?: WranglerR2Bucket[]
  services?: WranglerServiceBinding[]
  [key: string]: unknown
}

interface WranglerConfigDoc extends WranglerEnvSection {
  env?: Record<string, WranglerEnvSection>
}

function createUnsupportedAdapterError(adapter: ControlPlaneAdapter): CliExecutionError {
  return new CliExecutionError({
    code: 'ADAPTER_NOT_YET_SUPPORTED',
    category: 'capability',
    reason: `Control Plane adapter "${adapter}" is not yet supported for deployment. Cloudflare ("cloudflare") is the built-in adapter today; Vercel and Docker adapters follow the same control.config.json contract.`,
    exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
    hint: 'Use --adapter cloudflare (or update "adapter": "cloudflare" in control.config.json) to deploy with the built-in Cloudflare adapter.',
    data: {
      adapter,
      supported_adapters: ['cloudflare'],
      planned_adapters: ['vercel', 'docker'],
    },
  })
}

function normalizeOptionalDomain(raw?: string): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const stripped = trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .trim()
  if (!stripped || /\s/.test(stripped)) {
    throw new CliExecutionError({
      code: 'INVALID_DOMAIN',
      category: 'args',
      reason: `Invalid domain "${raw}". Expected a hostname like "dashboard.example.com".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return stripped
}

function validateWorkerName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!WORKER_NAME_RE.test(trimmed)) {
    throw new CliExecutionError({
      code: 'INVALID_WORKER_NAME',
      category: 'args',
      reason: `Invalid --name "${rawName}". Expected lowercase letters, digits, and hyphens (1-63 chars).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return trimmed
}

function extractRouteDomains(routes?: Array<string | WranglerRoute>): string[] {
  if (!Array.isArray(routes)) return []
  const domains: string[] = []
  for (const r of routes) {
    const pattern = typeof r === 'string' ? r : (r?.pattern ?? '')
    const cleaned = pattern
      .replace(/^https?:\/\//i, '')
      .replace(/\/\*?$/, '')
      .trim()
    if (cleaned) domains.push(cleaned)
  }
  return domains
}

function isPlaceholderDatabaseId(id?: string | null): boolean {
  if (!id || !id.trim()) return true
  const trimmed = id.trim()
  return trimmed.startsWith('REPLACE_WITH_') || /^<.*>$/.test(trimmed)
}

function sanitizeControlD1Databases(
  dbs: WranglerD1Database[] | undefined,
  databaseName: string,
  placeholderId: string,
): WranglerD1Database[] | undefined {
  if (!Array.isArray(dbs)) return undefined
  if (dbs.length === 0) return []
  const primary = dbs.find((db) => db?.binding === 'DB') ?? dbs[0]
  if (!primary) return []
  return [
    {
      ...primary,
      binding: primary.binding ?? 'DB',
      database_name: databaseName,
      database_id: placeholderId,
    },
  ]
}

function sanitizeControlSectionVars(section: WranglerEnvSection): void {
  if ('account_id' in section) {
    delete section.account_id
  }
  if (section.vars && typeof section.vars === 'object' && !Array.isArray(section.vars)) {
    const cleanedVars: Record<string, unknown> = { ...section.vars }
    delete cleanedVars.CF_ACCOUNT_ID
    delete cleanedVars.CLOUDFLARE_ACCOUNT_ID
    section.vars = cleanedVars
  }
}

export function patchControlWranglerJsonc(
  rawText: string,
  opts: {
    name: string
    domain: string | null
    sandboxDomain: string | null
  },
): string {
  const doc = parseJsonc<WranglerConfigDoc>(rawText)

  // Sandbox (top-level)
  doc.name = `${opts.name}-sandbox`
  sanitizeControlSectionVars(doc)

  if (Array.isArray(doc.d1_databases)) {
    doc.d1_databases = sanitizeControlD1Databases(
      doc.d1_databases,
      `${opts.name}-sandbox`,
      SANDBOX_D1_PLACEHOLDER,
    )
  }

  if (Array.isArray(doc.r2_buckets)) {
    doc.r2_buckets = doc.r2_buckets.map((bucket, idx) => ({
      ...bucket,
      bucket_name:
        idx === 0 ? `${opts.name}-artifacts-sandbox` : `${opts.name}-artifacts-sandbox-${idx + 1}`,
    }))
  }

  if (opts.sandboxDomain) {
    doc.routes = [{ pattern: opts.sandboxDomain, custom_domain: true }]
  } else if (Array.isArray(doc.routes)) {
    delete doc.routes
    doc.workers_dev = true
  }

  if (Array.isArray(doc.services)) {
    delete doc.services
  }

  // Production (env.production)
  if (!doc.env || typeof doc.env !== 'object') {
    doc.env = {}
  }
  const prod: WranglerEnvSection = { ...(doc.env.production ?? {}) }
  prod.name = opts.name
  sanitizeControlSectionVars(prod)

  if (Array.isArray(prod.d1_databases)) {
    prod.d1_databases = sanitizeControlD1Databases(
      prod.d1_databases,
      `${opts.name}-prod`,
      PROD_D1_PLACEHOLDER,
    )
  }

  if (Array.isArray(prod.r2_buckets)) {
    prod.r2_buckets = prod.r2_buckets.map((bucket, idx) => ({
      ...bucket,
      bucket_name:
        idx === 0 ? `${opts.name}-artifacts-prod` : `${opts.name}-artifacts-prod-${idx + 1}`,
    }))
  }

  if (opts.domain) {
    prod.routes = [{ pattern: opts.domain, custom_domain: true }]
  } else if (Array.isArray(prod.routes)) {
    delete prod.routes
    prod.workers_dev = true
  }

  if (Array.isArray(prod.services)) {
    delete prod.services
  }

  doc.env.production = prod
  return JSON.stringify(doc, null, 2) + '\n'
}

export function buildDevVarsExample(): string {
  return [
    '# AISaaS Self-Hosted Control Plane secrets (copy to .dev.vars for local dev,',
    '# or upload to Cloudflare with `wrangler secret put <KEY>`).',
    '',
    '# Required: Bearer token for AISaaS CLI / API authentication',
    'DASHBOARD_API_TOKEN=replace-with-strong-random-token',
    '',
    '# Required: 32-byte (base64 or hex) AES-GCM master key for the Console Credential Vault',
    'VAULT_MASTER_KEY=replace-with-32-byte-random-key',
    '',
    '# Required: HMAC secret for signing browser session cookies',
    'SESSION_SECRET=replace-with-strong-session-secret',
    '',
    '# Required: Admin password for initial dashboard sign-in',
    'DASHBOARD_ADMIN_PASSWORD=replace-with-strong-admin-password',
    '',
    '# Required: Initial workspace owner email for first-time bootstrap login',
    'BOOTSTRAP_OWNER_EMAIL=owner@example.com',
    '',
    '# Required: Public base URL of this Console deployment (no trailing slash)',
    'PUBLIC_BASE_URL=https://console.example.com',
    '',
    '# Required: Workspace signup policy (invite_only | open | closed)',
    'SIGNUP_MODE=invite_only',
    '',
    '# Optional (recommended for invites/alerts): Resend email delivery',
    'RESEND_API_KEY=',
    'INVITE_EMAIL_FROM=noreply@example.com',
    '',
    '# Optional: Google OAuth credentials for browser sign-in',
    'GOOGLE_CLIENT_ID=',
    'GOOGLE_CLIENT_SECRET=',
    '',
  ].join('\n')
}

function detectConsoleAssetsBuildCommand(dir: string): string[] | null {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, unknown>
      packageManager?: string
    }
    const scripts = pkg?.scripts
    if (!scripts || typeof scripts !== 'object') return null
    const scriptName =
      typeof scripts.build === 'string' && scripts.build.trim()
        ? 'build'
        : typeof scripts['build:client'] === 'string' && scripts['build:client'].trim()
          ? 'build:client'
          : null
    if (!scriptName) return null
    if (
      existsSync(join(dir, 'pnpm-lock.yaml')) ||
      (typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm'))
    ) {
      return ['pnpm', 'run', scriptName]
    }
    if (existsSync(join(dir, 'yarn.lock'))) {
      return ['yarn', scriptName]
    }
    return ['npm', 'run', scriptName]
  } catch {
    return null
  }
}

function copyDirectoryFiltered(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (COPY_EXCLUDED_NAMES.has(entry.name)) continue
    const srcPath = join(srcDir, entry.name)
    const destPath = join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyDirectoryFiltered(srcPath, destPath)
    } else if (entry.isFile()) {
      copyFileSync(srcPath, destPath)
    }
  }
}

function isLocalDirectorySource(source: string, cwd: string): string | null {
  if (/^(https?:|git@|ssh:|file:)/i.test(source)) {
    return null
  }
  const abs = resolve(cwd, source)
  if (existsSync(abs) && statSync(abs).isDirectory()) {
    return abs
  }
  return null
}

function loadControlConfig(dir: string): { config: ControlPlaneConfig; configPath: string } {
  const configPath = join(dir, 'control.config.json')
  if (!existsSync(configPath)) {
    throw new CliExecutionError({
      code: 'CONTROL_CONFIG_NOT_FOUND',
      category: 'args',
      reason: `No control.config.json found in "${dir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit console init` to scaffold a self-hosted AISaaS Console or pass `--dir <path>`.',
    })
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<ControlPlaneConfig>
    const adapter = (parsed.adapter ?? 'cloudflare') as ControlPlaneAdapter
    if (!VALID_CONTROL_ADAPTERS.includes(adapter)) {
      throw new Error(`Invalid adapter "${String(parsed.adapter)}"`)
    }
    return {
      configPath,
      config: {
        schema_version: 1,
        name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : DEFAULT_CONTROL_NAME,
        adapter,
        domain: typeof parsed.domain === 'string' && parsed.domain.trim() ? parsed.domain.trim() : null,
        sandbox_domain:
          typeof parsed.sandbox_domain === 'string' && parsed.sandbox_domain.trim()
            ? parsed.sandbox_domain.trim()
            : null,
        workspace_mode: 'self-hosted',
        created_at: typeof parsed.created_at === 'string' ? parsed.created_at : new Date(0).toISOString(),
      },
    }
  } catch (err) {
    if (err instanceof CliExecutionError) throw err
    throw new CliExecutionError({
      code: 'INVALID_CONTROL_CONFIG',
      category: 'args',
      reason: `Failed to parse "${configPath}": ${(err as Error).message}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
}

function extractDeployedUrlFromWranglerOutput(output: string): string | null {
  const match = output.match(/https:\/\/[a-zA-Z0-9._-]+(?:\.[a-zA-Z0-9-]+)+/)
  return match ? match[0].replace(/\/+$/, '') : null
}

function createCloudflareAdapter(): ControlPlaneDeployAdapter {
  const inspectStatus: ControlPlaneDeployAdapter['inspectStatus'] = ({ dir, env, config }) => {
    const configPath = join(dir, 'control.config.json')
    const wranglerPath = join(dir, 'wrangler.jsonc')
    const blockers: string[] = []
    const warnings: string[] = []

    if (!existsSync(wranglerPath)) {
      blockers.push(`Missing wrangler.jsonc in "${dir}".`)
      return {
        dir,
        env,
        adapter: 'cloudflare',
        config_path: configPath,
        wrangler_path: null,
        worker_name: env === 'production' ? config.name : `${config.name}-sandbox`,
        database_binding: 'DB',
        database_name: env === 'production' ? `${config.name}-prod` : `${config.name}-sandbox`,
        database_id: null,
        r2_bucket:
          env === 'production'
            ? `${config.name}-artifacts-prod`
            : `${config.name}-artifacts-sandbox`,
        domains: [],
        target_url: null,
        has_placeholder_d1: true,
        assets_directory: null,
        assets_missing: false,
        ready: false,
        blockers,
        warnings,
      }
    }

    const doc = parseJsonc<WranglerConfigDoc>(readFileSync(wranglerPath, 'utf8'))
    const section: WranglerEnvSection =
      env === 'production' ? (doc.env?.production ?? {}) : doc

    const workerName =
      section.name ?? (env === 'production' ? config.name : `${config.name}-sandbox`)
    const d1List = Array.isArray(section.d1_databases) ? section.d1_databases : []
    const primaryDb = d1List.find((db) => db?.binding === 'DB') ?? d1List[0]
    const primaryR2 = Array.isArray(section.r2_buckets) ? section.r2_buckets[0] : undefined
    const dbBinding = primaryDb?.binding ?? 'DB'
    const dbName =
      primaryDb?.database_name ??
      (env === 'production' ? `${config.name}-prod` : `${config.name}-sandbox`)
    const dbId = primaryDb?.database_id ?? null
    const r2Bucket =
      primaryR2?.bucket_name ??
      (env === 'production' ? `${config.name}-artifacts-prod` : `${config.name}-artifacts-sandbox`)

    const routeDomains = extractRouteDomains(section.routes)
    const configDomain = env === 'production' ? config.domain : config.sandbox_domain
    const domains = routeDomains.length > 0 ? routeDomains : configDomain ? [configDomain] : []
    const targetUrl =
      domains.length > 0
        ? `https://${domains[0]}`
        : workerName
          ? `https://${workerName}.workers.dev`
          : null

    const placeholderD1s = d1List.filter((db) => isPlaceholderDatabaseId(db?.database_id))
    const hasPlaceholderD1 = d1List.length === 0 || placeholderD1s.length > 0
    if (d1List.length === 0) {
      blockers.push(
        `D1 database_id for "${env}" is unprovisioned (missing). Run \`wrangler d1 create ${dbName}\` and update wrangler.jsonc.`,
      )
    } else {
      for (const db of placeholderD1s) {
        const bName = db.binding ?? 'DB'
        const dName = db.database_name ?? dbName
        blockers.push(
          `D1 binding "${bName}" database_id for "${env}" is unprovisioned (${db.database_id ?? 'missing'}). Run \`wrangler d1 create ${dName}\` and update wrangler.jsonc.`,
        )
      }
    }

    const assetsConfig = section.assets ?? doc.assets
    const assetsDirectory =
      typeof assetsConfig?.directory === 'string' && assetsConfig.directory.trim()
        ? assetsConfig.directory.trim()
        : null
    let assetsMissing = false
    if (assetsDirectory) {
      const resolvedAssetsDir = resolve(dir, assetsDirectory)
      if (!existsSync(resolvedAssetsDir) || !statSync(resolvedAssetsDir).isDirectory()) {
        assetsMissing = true
        const buildCmd = detectConsoleAssetsBuildCommand(dir)
        if (buildCmd) {
          warnings.push(
            `Assets directory "${assetsDirectory}" does not exist yet. Run \`${buildCmd.join(' ')}\` or \`aisaaskit console deploy\` (which auto-builds assets before deploy).`,
          )
        } else {
          const msg = `Assets directory "${assetsDirectory}" does not exist and no build/build:client script was found in package.json.`
          warnings.push(msg)
          blockers.push(msg)
        }
      }
    }

    return {
      dir,
      env,
      adapter: 'cloudflare',
      config_path: configPath,
      wrangler_path: wranglerPath,
      worker_name: workerName,
      database_binding: dbBinding,
      database_name: dbName,
      database_id: dbId,
      r2_bucket: r2Bucket,
      domains,
      target_url: targetUrl,
      has_placeholder_d1: hasPlaceholderD1,
      assets_directory: assetsDirectory,
      assets_missing: assetsMissing,
      ready: blockers.length === 0,
      blockers,
      warnings,
    }
  }

  const buildDeployPlan: ControlPlaneDeployAdapter['buildDeployPlan'] = ({
    dir,
    env,
    config,
    registerContext,
  }) => {
    const status = inspectStatus({ dir, env, config })
    const dbBinding = status.database_binding ?? 'DB'
    const dbName =
      status.database_name ??
      (env === 'production' ? `${config.name}-prod` : `${config.name}-sandbox`)
    const r2Bucket =
      status.r2_bucket ??
      (env === 'production' ? `${config.name}-artifacts-prod` : `${config.name}-artifacts-sandbox`)
    const workerName =
      status.worker_name ?? (env === 'production' ? config.name : `${config.name}-sandbox`)

    const build_command = status.assets_directory
      ? detectConsoleAssetsBuildCommand(dir)
      : null

    const configArgs = status.wrangler_path ? ['--config', status.wrangler_path] : []
    const migrations_command = [
      'wrangler',
      'd1',
      'migrations',
      'apply',
      dbBinding,
      '--remote',
      ...configArgs,
      ...(env === 'production' ? ['--env', 'production'] : []),
    ]
    const deploy_command = [
      'wrangler',
      'deploy',
      ...configArgs,
      ...(env === 'production' ? ['--env', 'production'] : []),
    ]

    return {
      status,
      plan: {
        adapter: 'cloudflare',
        env,
        dir,
        worker_name: workerName,
        database_binding: dbBinding,
        database_name: dbName,
        r2_bucket: r2Bucket,
        build_command,
        migrations_command,
        deploy_command,
        target_url: status.target_url,
        register_context: registerContext ?? null,
      },
    }
  }

  const deploy: ControlPlaneDeployAdapter['deploy'] = ({
    dir,
    env,
    config,
    registerContext,
    dryRun,
    yes,
  }) => {
    if (registerContext) {
      validateContextName(registerContext)
    }
    const { plan, status } = buildDeployPlan({ dir, env, config, registerContext })

    if (dryRun) {
      return {
        ...plan,
        dry_run: true,
        deployed: false,
        assets_built: false,
        migrations_applied: false,
        ready: status.ready,
        blockers: status.blockers,
        registered_context: null,
      }
    }

    if (status.has_placeholder_d1) {
      const d1CreateCmd = `wrangler d1 create ${plan.database_name}`
      const r2CreateCmd = `wrangler r2 bucket create ${plan.r2_bucket}`
      throw new CliExecutionError({
        code: 'CONTROL_BINDINGS_UNPROVISIONED',
        category: 'gate',
        reason: `Cannot deploy "${env}" Control Plane: D1 database_id in wrangler.jsonc is still a placeholder (${status.database_id ?? 'missing'}).`,
        exitCode: EXIT_CODES.GATE_FAILED,
        hint: `Provision Cloudflare bindings first: \`${d1CreateCmd}\` (paste the returned database_id into wrangler.jsonc) and \`${r2CreateCmd}\`.`,
        data: {
          dir,
          env,
          database_name: plan.database_name,
          database_id: status.database_id,
          r2_bucket: plan.r2_bucket,
          commands: [d1CreateCmd, r2CreateCmd],
        },
      })
    }

    if (!status.wrangler_path) {
      throw new CliExecutionError({
        code: 'WRANGLER_CONFIG_NOT_FOUND',
        category: 'args',
        reason: `Missing wrangler.jsonc in "${dir}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    if (env === 'production' && !yes) {
      throw new CliExecutionError({
        code: 'CONFIRMATION_REQUIRED',
        category: 'authorization',
        reason: 'Deploying the Control Plane to production requires explicit confirmation (--yes).',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Re-run with --yes to confirm production deployment, or pass --dry-run to inspect the plan.',
      })
    }

    // 0. Build frontend assets automatically when assets.directory is configured and a build script exists
    let assetsBuilt = false
    if (plan.build_command && plan.build_command.length > 0) {
      const buildRes = spawnSync(plan.build_command[0]!, plan.build_command.slice(1), {
        cwd: dir,
        encoding: 'utf8',
      })
      if (buildRes.error || buildRes.status !== 0) {
        const detail = buildRes.error
          ? buildRes.error.message
          : (buildRes.stderr || buildRes.stdout || '').trim().slice(-400) ||
            `exit ${buildRes.status}`
        throw new CliExecutionError({
          code: 'CONTROL_BUILD_FAILED',
          category: 'execution',
          reason: `Failed to build Control Plane frontend assets via \`${plan.build_command.join(' ')}\`: ${detail}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          data: {
            command: plan.build_command,
            stdout: (buildRes.stdout ?? '').slice(-1000),
            stderr: (buildRes.stderr ?? '').slice(-1000),
          },
        })
      }
      assetsBuilt = true
    }

    if (status.assets_directory) {
      const resolvedAssetsDir = resolve(dir, status.assets_directory)
      if (!existsSync(resolvedAssetsDir) || !statSync(resolvedAssetsDir).isDirectory()) {
        throw new CliExecutionError({
          code: 'CONTROL_ASSETS_MISSING',
          category: 'gate',
          reason: `Configured wrangler assets.directory "${status.assets_directory}" does not exist in "${dir}".`,
          exitCode: EXIT_CODES.GATE_FAILED,
          hint: 'Build frontend assets (e.g. `pnpm run build`) before deploying, or verify assets.directory in wrangler.jsonc.',
        })
      }
    }

    // 1. Apply D1 migrations remotely
    const migArgs = plan.migrations_command.slice(1)
    const migRes = runWranglerWithAuthFallback(migArgs, { cwd: dir })
    if (isWranglerMissingResult(migRes)) {
      throw createWranglerNotInstalledError(dir, migRes.stderr || migRes.stdout)
    }
    if (migRes.status !== 0) {
      throw new CliExecutionError({
        code: 'CONTROL_MIGRATION_FAILED',
        category: 'execution',
        reason: `Failed to apply D1 migrations for "${env}": ${(migRes.stderr || migRes.stdout).trim().slice(-400) || `exit ${migRes.status}`}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        data: {
          command: plan.migrations_command,
          stdout: migRes.stdout.slice(-1000),
          stderr: migRes.stderr.slice(-1000),
        },
      })
    }

    // 2. Deploy Worker
    const depArgs = plan.deploy_command.slice(1)
    const depRes = runWranglerWithAuthFallback(depArgs, {
      cwd: dir,
      allowImplicitDefaultEnv: env === 'sandbox' && !depArgs.includes('--env'),
    })
    if (isWranglerMissingResult(depRes)) {
      throw createWranglerNotInstalledError(dir, depRes.stderr || depRes.stdout)
    }
    if (depRes.status !== 0) {
      throw new CliExecutionError({
        code: 'CONTROL_DEPLOY_FAILED',
        category: 'execution',
        reason: `Failed to deploy Control Plane worker for "${env}": ${(depRes.stderr || depRes.stdout).trim().slice(-400) || `exit ${depRes.status}`}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        data: {
          command: plan.deploy_command,
          stdout: depRes.stdout.slice(-1000),
          stderr: depRes.stderr.slice(-1000),
        },
      })
    }

    const deployedUrl =
      status.domains.length > 0
        ? `https://${status.domains[0]}`
        : (extractDeployedUrlFromWranglerOutput(`${depRes.stdout}\n${depRes.stderr}`) ??
          plan.target_url)

    let registeredContext: MaskedContextProfile | null = null
    if (registerContext && deployedUrl) {
      const saved = upsertContextProfile({
        name: registerContext,
        dashboard_url: deployedUrl,
        workspace: 'default',
        default_env: env,
        adapter: 'cloudflare',
        setActive: true,
      })
      registeredContext = maskContextProfile(saved.profile)
    }

    return {
      ...plan,
      target_url: deployedUrl,
      dry_run: false,
      deployed: true,
      assets_built: assetsBuilt,
      migrations_applied: true,
      ready: true,
      blockers: [],
      registered_context: registeredContext,
    }
  }

  return {
    id: 'cloudflare',
    supported: true,
    inspectStatus,
    buildDeployPlan,
    deploy,
  }
}

function createPlannedStubAdapter(id: 'vercel' | 'docker'): ControlPlaneDeployAdapter {
  return {
    id,
    supported: false,
    inspectStatus({ dir, env, config }) {
      const configPath = join(dir, 'control.config.json')
      const domain = env === 'production' ? config.domain : config.sandbox_domain
      return {
        dir,
        env,
        adapter: id,
        config_path: configPath,
        wrangler_path: null,
        worker_name: env === 'production' ? config.name : `${config.name}-sandbox`,
        database_binding: null,
        database_name: null,
        database_id: null,
        r2_bucket: null,
        domains: domain ? [domain] : [],
        target_url: domain ? `https://${domain}` : null,
        has_placeholder_d1: false,
        assets_directory: null,
        assets_missing: false,
        ready: false,
        blockers: [
          `Adapter "${id}" is not yet supported for automated deployment. Built-in adapter today is "cloudflare"; Vercel and Docker adapters follow the same control.config.json contract.`,
        ],
        warnings: [],
      }
    },
    buildDeployPlan() {
      throw createUnsupportedAdapterError(id)
    },
    deploy() {
      throw createUnsupportedAdapterError(id)
    },
  }
}

export const CONTROL_PLANE_ADAPTERS: Record<ControlPlaneAdapter, ControlPlaneDeployAdapter> = {
  cloudflare: createCloudflareAdapter(),
  vercel: createPlannedStubAdapter('vercel'),
  docker: createPlannedStubAdapter('docker'),
}

const CONTROL_INIT_SPEC: CommandSpec = {
  id: 'console.init',
  path: ['console', 'init'],
  summary: 'Scaffold a self-hosted AISaaS Console workspace with sanitized wrangler.jsonc, control.config.json, and .dev.vars.example',
  inputSchema: {
    type: 'object',
    properties: {
      dir: {
        type: 'string',
        description: 'Destination directory (positional [dir] also supported; defaults to ./<name>)',
      },
      name: {
        type: 'string',
        description: `Worker / Control Plane base name (defaults to "${DEFAULT_CONTROL_NAME}")`,
      },
      domain: {
        type: 'string',
        description: 'Optional production custom domain (e.g. console.example.com)',
      },
      'sandbox-domain': {
        type: 'string',
        description: 'Optional sandbox custom domain (e.g. console-sandbox.example.com)',
      },
      adapter: {
        type: 'string',
        enum: ['cloudflare', 'vercel', 'docker'],
        description: 'Deployment adapter stored in control.config.json (defaults to "cloudflare")',
      },
      source: {
        type: 'string',
        description:
          'Authorized Enterprise Git URL or local directory path of the AISaaS Console repository (required for self-hosted initialization)',
      },
      'dry-run': {
        type: 'boolean',
        description: 'Preview initialization plan without writing files',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string' },
      config_path: { type: 'string' },
      adapter: { type: 'string' },
      dry_run: { type: 'boolean' },
      next_steps: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Bootstrapping a new self-hosted AISaaS Console instance cleanly without upstream D1/R2/domain bleed'],
  avoidWhen: [],
  examples: [
    'aisaaskit console init ./my-console --name acme-console --domain console.acme.com --source <enterprise-git-url-or-local-dir> --json',
    'aisaaskit console init --name acme-console --adapter cloudflare --source ./console-src --dry-run --json',
  ],
}

const CONTROL_STATUS_SPEC: CommandSpec = {
  id: 'console.status',
  path: ['console', 'status'],
  summary: 'Inspect a self-hosted AISaaS Console directory for adapter readiness, domains, and unprovisioned D1 placeholders',
  inputSchema: {
    type: 'object',
    properties: {
      dir: {
        type: 'string',
        description: 'Self-hosted Control Plane directory (defaults to cwd)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment to inspect (defaults to "production")',
      },
      adapter: {
        type: 'string',
        enum: ['cloudflare', 'vercel', 'docker'],
        description: 'Optional deploy adapter override (defaults to adapter in control.config.json)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string' },
      env: { type: 'string' },
      adapter: { type: 'string' },
      worker_name: { type: ['string', 'null'] },
      domains: { type: 'array', items: { type: 'string' } },
      has_placeholder_d1: { type: 'boolean' },
      ready: { type: 'boolean' },
      blockers: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking whether a self-hosted AISaaS Console directory has provisioned D1 bindings and is ready to deploy'],
  avoidWhen: [],
  examples: [
    'aisaaskit console status --json',
    'aisaaskit console status --dir ./my-console --env sandbox --json',
  ],
}

const CONTROL_DEPLOY_SPEC: CommandSpec = {
  id: 'console.deploy',
  path: ['console', 'deploy'],
  summary: 'Apply remote D1 migrations and deploy a self-hosted AISaaS Console (optionally registering a CLI profile)',
  inputSchema: {
    type: 'object',
    properties: {
      dir: {
        type: 'string',
        description: 'Self-hosted Control Plane directory (defaults to cwd)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'sandbox',
        description: 'Target deployment environment (defaults to "sandbox")',
      },
      adapter: {
        type: 'string',
        enum: ['cloudflare', 'vercel', 'docker'],
        description: 'Optional deploy adapter override (defaults to adapter in control.config.json)',
      },
      'register-context': {
        type: 'string',
        description: 'Optional CLI context name to save & activate in ~/.config/aisaas/config.json after deploy',
      },
      'dry-run': {
        type: 'boolean',
        description: 'Preview ordered migration & deploy commands without executing remote writes',
      },
      yes: {
        type: 'boolean',
        description: 'Confirm production deployment without interactive prompt',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      adapter: { type: 'string' },
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      deployed: { type: 'boolean' },
      migrations_command: { type: 'array', items: { type: 'string' } },
      deploy_command: { type: 'array', items: { type: 'string' } },
      target_url: { type: ['string', 'null'] },
      register_context: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'high',
  permissions: ['control.deploy'],
  confirmation: 'production',
  mayIncurCost: true,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Deploying a self-hosted AISaaS Console to sandbox or production and registering its CLI profile'],
  avoidWhen: ['Deploying a project managed by AISaaS Console (use `aisaaskit project deploy push` instead)'],
  examples: [
    'aisaaskit console deploy --dir ./my-console --env sandbox --dry-run --json',
    'aisaaskit console deploy --dir ./my-console --env production --register-context prod --yes --json',
  ],
}

export function registerControlService(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')

  registry.register(CONTROL_INIT_SPEC, (ctx) => {
    const explicitPositionalDir = ctx.positionals[0]
    const explicitDirFlag = getStringFlag(ctx.flags, 'dir')
    const explicitNameFlag = getStringFlag(ctx.flags, 'name')
    if (!explicitPositionalDir && !explicitDirFlag && !explicitNameFlag) {
      throw new CliExecutionError({
        code: 'MISSING_CONSOLE_TARGET',
        category: 'args',
        reason: 'console init requires a target directory or --name.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Example: aisaaskit console init ./my-console --name acme-console --domain console.acme.com',
      })
    }

    const name = validateWorkerName(explicitNameFlag ?? DEFAULT_CONTROL_NAME)
    const domain = normalizeOptionalDomain(getStringFlag(ctx.flags, 'domain'))
    const sandboxDomain = normalizeOptionalDomain(getStringFlag(ctx.flags, 'sandbox-domain'))
    const adapter = (getStringFlag(ctx.flags, 'adapter') ?? 'cloudflare') as ControlPlaneAdapter
    if (!VALID_CONTROL_ADAPTERS.includes(adapter)) {
      throw new CliExecutionError({
        code: 'INVALID_ADAPTER',
        category: 'args',
        reason: `Invalid --adapter "${adapter}". Expected one of: ${VALID_CONTROL_ADAPTERS.join(', ')}.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const rawSourceFlag = getStringFlag(ctx.flags, 'source')
    const source = rawSourceFlag?.trim() ?? ''
    if (!source) {
      throw new CliExecutionError({
        code: 'SELF_HOST_SOURCE_REQUIRED',
        category: 'args',
        reason:
          'Self-hosted AISaaS Console initialization requires an explicit authorized Enterprise source (`--source <git-url-or-local-dir>`). To use the managed AISaaS Console, run `aisaaskit login` to connect directly to https://console.aisaaskit.app.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Managed Console: run `aisaaskit login` (connects to https://console.aisaaskit.app). Self-hosted Enterprise: pass `--source <git-url-or-local-dir>` with your authorized AISaaS Console source.',
        data: {
          managed_console_url: 'https://console.aisaaskit.app',
          managed_login_command: 'aisaaskit login',
          requires_source_flag: true,
        },
      })
    }
    const rawDir = ctx.positionals[0] ?? getStringFlag(ctx.flags, 'dir') ?? `./${name}`
    const destDir = resolve(ctx.cwd, rawDir)
    const configPath = join(destDir, 'control.config.json')
    const wranglerPath = join(destDir, 'wrangler.jsonc')
    const devVarsExamplePath = join(destDir, '.dev.vars.example')

    const nextSteps =
      adapter === 'cloudflare'
        ? [
            `cd ${destDir} && pnpm install`,
            `wrangler d1 create ${name}-sandbox && wrangler d1 create ${name}-prod`,
            `wrangler r2 bucket create ${name}-artifacts-sandbox && wrangler r2 bucket create ${name}-artifacts-prod`,
            `Replace ${SANDBOX_D1_PLACEHOLDER} and ${PROD_D1_PLACEHOLDER} in wrangler.jsonc with the created D1 IDs`,
            `Copy .dev.vars.example and upload required secrets via \`wrangler secret put\` (DASHBOARD_API_TOKEN, VAULT_MASTER_KEY, SESSION_SECRET, DASHBOARD_ADMIN_PASSWORD, BOOTSTRAP_OWNER_EMAIL, PUBLIC_BASE_URL, SIGNUP_MODE)`,
            `aisaaskit console status --dir ${destDir} --env sandbox`,
            `aisaaskit console deploy --dir ${destDir} --env sandbox --register-context ${name}-sandbox (auto-builds frontend assets when configured)`,
          ]
        : [
            `Review ${configPath} (adapter "${adapter}" follows the standard control.config.json contract; Cloudflare is the built-in deploy adapter today)`,
            `Configure secrets listed in ${devVarsExamplePath}`,
          ]

    if (ctx.dryRun) {
      return okResult('console.init', {
        dry_run: true,
        dir: destDir,
        name,
        adapter,
        domain,
        sandbox_domain: sandboxDomain,
        source,
        config_path: configPath,
        wrangler_path: wranglerPath,
        dev_vars_example_path: devVarsExamplePath,
        next_steps: nextSteps,
      })
    }

    if (existsSync(destDir)) {
      const st = statSync(destDir)
      if (!st.isDirectory() || readdirSync(destDir).length > 0) {
        throw new CliExecutionError({
          code: 'TARGET_DIR_NOT_EMPTY',
          category: 'conflict',
          reason: `Target directory "${destDir}" already exists and is not empty.`,
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          hint: 'Choose an empty or new directory path with `--dir <dest>` or remove existing files first.',
        })
      }
    }

    if (source.startsWith('-')) {
      throw new CliExecutionError({
        code: 'INVALID_CONTROL_SOURCE',
        category: 'args',
        reason: `Invalid --source "${source}": source path or Git URL must not start with "-".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const localSource = isLocalDirectorySource(source, ctx.cwd)
    if (localSource) {
      const rel = relative(localSource, destDir)
      if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
        throw new CliExecutionError({
          code: 'INVALID_TARGET_DIR',
          category: 'args',
          reason: `Target directory "${destDir}" cannot be inside source directory "${localSource}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      copyDirectoryFiltered(localSource, destDir)
    } else {
      mkdirSync(destDir, { recursive: true })
      const cloneRes = spawnSync('git', ['clone', '--depth', '1', '--', source, destDir], {
        cwd: ctx.cwd,
        encoding: 'utf8',
      })
      if (cloneRes.status !== 0) {
        throw new CliExecutionError({
          code: 'CONTROL_SOURCE_CLONE_FAILED',
          category: 'execution',
          reason: `Failed to clone Control Plane source "${source}": ${(cloneRes.stderr || cloneRes.stdout || '').trim().slice(-300) || `exit ${cloneRes.status}`}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          hint: 'Verify the --source git URL or pass a local checkout directory with `--source /path/to/console`.',
        })
      }
      rmSync(join(destDir, '.git'), { recursive: true, force: true })
    }

    let wranglerPatched = false
    if (existsSync(wranglerPath)) {
      const rawWrangler = readFileSync(wranglerPath, 'utf8')
      const patched = patchControlWranglerJsonc(rawWrangler, {
        name,
        domain,
        sandboxDomain,
      })
      writeFileSync(wranglerPath, patched, 'utf8')
      wranglerPatched = true
    }

    const controlConfig: ControlPlaneConfig = {
      schema_version: 1,
      name,
      adapter,
      domain,
      sandbox_domain: sandboxDomain,
      workspace_mode: 'self-hosted',
      created_at: new Date().toISOString(),
    }
    writeFileSync(configPath, JSON.stringify(controlConfig, null, 2) + '\n', 'utf8')
    writeFileSync(devVarsExamplePath, buildDevVarsExample(), 'utf8')

    return okResult('console.init', {
      dry_run: false,
      dir: destDir,
      name,
      adapter,
      domain,
      sandbox_domain: sandboxDomain,
      source,
      config_path: configPath,
      wrangler_path: wranglerPatched ? wranglerPath : null,
      dev_vars_example_path: devVarsExamplePath,
      next_steps: nextSteps,
    })
  }, { service: 'console', owner: 'builtin' })

  registry.register(CONTROL_STATUS_SPEC, (ctx) => {
    const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
    const envRaw = getStringFlag(ctx.flags, 'env') ?? 'production'
    if (envRaw !== 'sandbox' && envRaw !== 'production') {
      throw new CliExecutionError({
        code: 'INVALID_ENV',
        category: 'args',
        reason: `Invalid --env "${envRaw}". Expected "sandbox" or "production".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const { config } = loadControlConfig(dir)
    const explicitAdapter = getStringFlag(ctx.flags, 'adapter')
    if (explicitAdapter && !VALID_CONTROL_ADAPTERS.includes(explicitAdapter as ControlPlaneAdapter)) {
      throw new CliExecutionError({
        code: 'INVALID_ADAPTER',
        category: 'args',
        reason: `Invalid --adapter "${explicitAdapter}". Expected one of: ${VALID_CONTROL_ADAPTERS.join(', ')}.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const effectiveAdapter = (explicitAdapter as ControlPlaneAdapter | undefined) ?? config.adapter
    const adapterImpl = CONTROL_PLANE_ADAPTERS[effectiveAdapter]
    const report = adapterImpl.inspectStatus({ dir, env: envRaw, config: { ...config, adapter: effectiveAdapter } })
    return okResult(
      'console.status',
      report,
      report.warnings.length > 0 ? { notices: report.warnings } : undefined,
    )
  }, { service: 'console', owner: 'builtin' })

  registry.register(CONTROL_DEPLOY_SPEC, (ctx) => {
    const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
    const envRaw = getStringFlag(ctx.flags, 'env') ?? 'sandbox'
    if (envRaw !== 'sandbox' && envRaw !== 'production') {
      throw new CliExecutionError({
        code: 'INVALID_ENV',
        category: 'args',
        reason: `Invalid --env "${envRaw}". Expected "sandbox" or "production".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const registerContext = getStringFlag(ctx.flags, 'register-context')
    const { config } = loadControlConfig(dir)
    const explicitAdapter = getStringFlag(ctx.flags, 'adapter')
    if (explicitAdapter && !VALID_CONTROL_ADAPTERS.includes(explicitAdapter as ControlPlaneAdapter)) {
      throw new CliExecutionError({
        code: 'INVALID_ADAPTER',
        category: 'args',
        reason: `Invalid --adapter "${explicitAdapter}". Expected one of: ${VALID_CONTROL_ADAPTERS.join(', ')}.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const effectiveAdapter = (explicitAdapter as ControlPlaneAdapter | undefined) ?? config.adapter
    const adapterImpl = CONTROL_PLANE_ADAPTERS[effectiveAdapter]

    const result = adapterImpl.deploy({
      dir,
      env: envRaw,
      config: { ...config, adapter: effectiveAdapter },
      registerContext,
      dryRun: ctx.dryRun,
      yes: ctx.yes,
    })

    const notices: string[] = []
    if (result.registered_context && !result.registered_context.has_token) {
      notices.push(
        `Registered profile "${result.registered_context.name}" without a token. Next: run \`aisaaskit login --url ${result.registered_context.dashboard_url}\` or \`aisaaskit console profile add ${result.registered_context.name} --url ${result.registered_context.dashboard_url} --token <DASHBOARD_API_TOKEN>\`.`,
      )
    }

    return okResult('console.deploy', result, notices.length > 0 ? { notices } : undefined)
  }, { service: 'console', owner: 'builtin' })
}
