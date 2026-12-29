import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseYaml, stringifyYaml } from '../../../core/yaml.js'
import { CliExecutionError } from '../../../core/envelope.js'
import type {
  AddEmailCapabilityOptions,
  AddEmailCapabilityResult,
} from './types.js'
import {
  EMAIL_SUBSCRIBERS_SQL_SCHEMA_CANONICAL,
  computeNextMigrationRelPath,
  inferProjectSlug,
  migrationContainsAnyMarker,
  updateConfigCapabilityEntrySafe,
} from './shared.js'
import { capabilityReport } from './inspect.js'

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
