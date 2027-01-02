import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  EventBatchAckSchema,
  FirstPartyEventSchema,
} from '@aisaaskit/contracts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { authLoginHint } from '../../core/auth-required.js'
import { formatPlanOrCreditGateError } from '../../core/console-client.js'
import { createConsoleAuthHttpError } from '../../core/console-client.js'
import {
  assertSecureConsoleUrl,
  resolveActiveWorkspaceId,
  resolveBootstrapContext,
} from '../../core/context-store.js'
import { CliExecutionError } from '../../core/envelope.js'
import { importNodeSqlite } from '../../core/sqlite.js'
import { resolveWranglerBin } from '../../core/wrangler.js'
import { parseJsonc, parseYaml } from '../../core/yaml.js'
import { resolveTargetContext } from '../../core/app-links.js'
import { resolveControlPlaneCredentials } from '../../core/console-client.js'

type D1Scope = {
  name?: string
  vars?: { ENVIRONMENT?: string }
  d1_databases?: { binding: string; database_name?: string; database_id?: string }[]
}

const remoteRow = z.object({
  seq: z.number().int().positive().safe(),
  event_id: z.string(),
  event_name: z.string(),
  visitor_id: z.string(),
  path: z.string(),
  occurred_at: z.string(),
  is_internal: z.literal(1),
})

function parseWranglerTomlScope(raw: string): D1Scope & { env?: Record<string, D1Scope> } {
  const root: D1Scope & { env?: Record<string, D1Scope> } = {}
  const ensureEnv = (name: string): D1Scope => {
    root.env ??= {}
    root.env[name] ??= {}
    return root.env[name]!
  }

  let currentSection:
    | { kind: 'root' }
    | { kind: 'root_vars' }
    | { kind: 'root_d1'; entry: { binding: string; database_name?: string; database_id?: string } }
    | { kind: 'env'; scope: D1Scope }
    | { kind: 'env_vars'; scope: D1Scope }
    | { kind: 'env_d1'; entry: { binding: string; database_name?: string; database_id?: string } }
    | { kind: 'other' } = { kind: 'root' }

  const unquoteTomlString = (val: string): string => {
    const trimmed = val.trim()
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1)
    }
    return trimmed
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    // Strip trailing comments outside quotes
    let line = ''
    let quote: '"' | "'" | null = null
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i]!
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < rawLine.length) {
          line += ch + rawLine[++i]!
          continue
        }
        if (ch === quote) quote = null
        line += ch
      } else if (ch === '"' || ch === "'") {
        quote = ch
        line += ch
      } else if (ch === '#') {
        break
      } else {
        line += ch
      }
    }
    const trimmed = line.trim()
    if (!trimmed) continue

    const arrHeader = /^\[\[([^\]]+)\]\]$/.exec(trimmed)
    if (arrHeader) {
      const sec = arrHeader[1]!.trim()
      if (sec === 'd1_databases') {
        const entry: { binding: string; database_name?: string; database_id?: string } = {
          binding: '',
        }
        root.d1_databases ??= []
        root.d1_databases.push(entry)
        currentSection = { kind: 'root_d1', entry }
      } else {
        const envD1 = /^env\.([A-Za-z0-9_-]+)\.d1_databases$/.exec(sec)
        if (envD1) {
          const scope = ensureEnv(envD1[1]!)
          const entry: { binding: string; database_name?: string; database_id?: string } = {
            binding: '',
          }
          scope.d1_databases ??= []
          scope.d1_databases.push(entry)
          currentSection = { kind: 'env_d1', entry }
        } else {
          currentSection = { kind: 'other' }
        }
      }
      continue
    }

    const tblHeader = /^\[([^\]]+)\]$/.exec(trimmed)
    if (tblHeader) {
      const sec = tblHeader[1]!.trim()
      if (sec === 'vars') {
        currentSection = { kind: 'root_vars' }
      } else {
        const envVars = /^env\.([A-Za-z0-9_-]+)\.vars$/.exec(sec)
        const envOnly = /^env\.([A-Za-z0-9_-]+)$/.exec(sec)
        if (envVars) {
          currentSection = { kind: 'env_vars', scope: ensureEnv(envVars[1]!) }
        } else if (envOnly) {
          currentSection = { kind: 'env', scope: ensureEnv(envOnly[1]!) }
        } else {
          currentSection = { kind: 'other' }
        }
      }
      continue
    }

    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed)
    if (!kv) continue
    const key = kv[1]!
    const val = unquoteTomlString(kv[2]!)

    if (currentSection.kind === 'root' && key === 'name') {
      root.name = val
    } else if (currentSection.kind === 'root_vars' && key === 'ENVIRONMENT') {
      root.vars ??= {}
      root.vars.ENVIRONMENT = val
    } else if (currentSection.kind === 'env' && key === 'name') {
      currentSection.scope.name = val
    } else if (currentSection.kind === 'env_vars' && key === 'ENVIRONMENT') {
      currentSection.scope.vars ??= {}
      currentSection.scope.vars.ENVIRONMENT = val
    } else if (currentSection.kind === 'root_d1' || currentSection.kind === 'env_d1') {
      if (key === 'binding') currentSection.entry.binding = val
      else if (key === 'database_name') currentSection.entry.database_name = val
      else if (key === 'database_id') currentSection.entry.database_id = val
    }
  }

  return root
}

async function readRemoteRows(dir: string, project: string) {
  const file = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'].find((name) =>
    existsSync(join(dir, name)),
  )
  if (!file) throw Error('Expected a Wrangler configuration (wrangler.jsonc, wrangler.json, or wrangler.toml).')
  const rawConfig = readFileSync(join(dir, file), 'utf8')
  const config = file.endsWith('.toml')
    ? parseWranglerTomlScope(rawConfig)
    : parseJsonc<D1Scope & { env?: Record<string, D1Scope> }>(rawConfig)
  const sandbox = config.env?.sandbox
  const databases = sandbox?.d1_databases?.filter((entry) => entry.binding === 'DB') ?? []
  const db = databases[0]
  const others = [
    config,
    ...Object.entries(config.env ?? {})
      .filter(([name]) => name !== 'sandbox')
      .map(([, cfg]) => cfg),
  ]
  if (
    sandbox?.name !== project + '-sandbox' ||
    sandbox.vars?.ENVIRONMENT !== 'sandbox' ||
    databases.length !== 1 ||
    db?.database_name !== project + '-sandbox-db' ||
    !z.string().uuid().safeParse(db.database_id).success ||
    others.some((cfg) =>
      cfg.d1_databases?.some(
        (b) =>
          b.database_id?.toLowerCase() === db.database_id?.toLowerCase() ||
          b.database_name === db.database_name,
      ),
    )
  )
    throw Error('Expected an isolated sandbox DB binding matching the project.')

  const { cmd: wranglerCmd, prefixArgs: wranglerPrefixArgs } = resolveWranglerBin(dir)
  const rows: z.infer<typeof remoteRow>[] = []
  let cursor = 0
  for (;;) {
    const sql =
      'SELECT rowid AS seq,event_id,event_name,visitor_id,path,occurred_at,is_internal ' +
      'FROM first_party_events WHERE is_internal=1 AND rowid > ' +
      cursor +
      ' ORDER BY rowid LIMIT 500'
    const args = [
      ...wranglerPrefixArgs,
      'd1',
      'execute',
      'DB',
      '--config',
      file,
      '--remote',
      '--env',
      'sandbox',
      '--json',
      '--command',
      sql,
    ]
    const { stdout } = await promisify(execFile)(wranglerCmd, args, {
      cwd: dir,
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    }).catch(() => {
      throw Error(
        'Wrangler sandbox query failed. Check local Wrangler installation and Cloudflare authorization.',
      )
    })
    const [page] = z
      .tuple([z.object({ success: z.literal(true), results: remoteRow.array().max(500) })])
      .parse(JSON.parse(stdout))
    for (const row of page.results) {
      if (row.seq <= cursor) throw Error('Out-of-order D1 response.')
      cursor = row.seq
      rows.push(row)
    }
    if (page.results.length < 500) return rows
  }
}

function findLocalWranglerD1SqliteFiles(dir: string): string[] {
  const d1Root = join(dir, '.wrangler', 'state', 'v3', 'd1')
  if (!existsSync(d1Root)) return []
  const found: string[] = []
  for (const sub of readdirSync(d1Root, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue
    const subAbs = join(d1Root, sub.name)
    for (const entry of readdirSync(subAbs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.sqlite') && entry.name !== 'metadata.sqlite') {
        found.push(join('.wrangler', 'state', 'v3', 'd1', sub.name, entry.name))
      }
    }
  }
  return found.sort()
}

async function readLocalRows(dir: string) {
  const { DatabaseSync } = await importNodeSqlite()
  const databases = findLocalWranglerD1SqliteFiles(dir)
  const matches = []
  for (const path of databases) {
    const db = new DatabaseSync(join(dir, path), { readOnly: true })
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='first_party_events'").get())
        continue
      // Never export event properties, URL parameters or non-QA visitors.
      matches.push(
        db
          .prepare(
            `SELECT event_id,event_name,visitor_id,path,occurred_at
        FROM first_party_events WHERE is_internal=1 ORDER BY rowid`,
          )
          .all(),
      )
    } finally {
      db.close()
    }
  }
  if (matches.length !== 1)
    throw Error('Expected exactly one local Wrangler D1 database with first_party_events.')
  return matches[0]
}

async function readQAEvents(
  dir: string,
  project_id: string,
  remote: boolean,
  d1ProjectId = project_id,
) {
  const rows = remote ? await readRemoteRows(dir, d1ProjectId) : await readLocalRows(dir)
  return rows.map((row) =>
    FirstPartyEventSchema.parse({
      event_id: row.event_id,
      event_name: row.event_name,
      visitor_id: row.visitor_id,
      occurred_at: row.occurred_at,
      project_id,
      env: 'sandbox',
      actor_key: row.visitor_id,
      operation_id: row.visitor_id,
      path: String(row.path).split(/[?#]/)[0],
      is_internal: true,
      traffic: 'internal',
    }),
  )
}

const profileSchema = z.object({
  project_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().optional(),
  funnels: z.array(z.object({ events: z.array(z.string().min(1)).nonempty() })).nonempty(),
})

export async function syncQAEvents(opts: {
  dir?: string
  app?: string
  env?: string
  dashboardUrl?: string
  token?: string
  workspaceId?: string
  contextName?: string
  remote?: boolean
  dryRun: boolean
  all: boolean
}) {
  if (opts.env !== 'sandbox') {
    throw new CliExecutionError({
      code: 'INVALID_ENV',
      category: 'args',
      reason: 'Only --env sandbox accepts QA events.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const resolvedDir =
    opts.dir && opts.dir.trim().length > 0
      ? opts.dir
      : resolveTargetContext({
          cwd: process.cwd(),
          flags: opts.app ? { project: opts.app } : {},
        }).projectDir
  const profilePath = join(resolvedDir, '.aisaas/profile.yaml')
  const appOverride = opts.app?.trim() || undefined
  if (appOverride) {
    z.string().regex(/^[A-Za-z0-9_-]+$/).parse(appOverride)
  }
  let parsedProfile: z.infer<typeof profileSchema>
  if (existsSync(profilePath) || !appOverride) {
    if (!existsSync(profilePath)) {
      throw new CliExecutionError({
        code: 'MISSING_PROFILE',
        category: 'config',
        reason: `Missing ${profilePath}. Pass --app <project_id> or create .aisaas/profile.yaml with project_id and funnels.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const rawProfile = parseYaml(readFileSync(profilePath, 'utf8'))
    const parsed = profileSchema.safeParse(rawProfile)
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join('.') || 'profile'}: ${i.message}`)
        .join('; ')
      throw new CliExecutionError({
        code: 'INVALID_PROFILE',
        category: 'config',
        reason: `Invalid .aisaas/profile.yaml (${issues}). Ensure \`project_id\` and non-empty \`funnels[].events\` are configured.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Add a `funnels:` section to `.aisaas/profile.yaml` (e.g. `funnels: [{ id: core, events: [page_view, tool_generated] }]`).',
      })
    }
    parsedProfile = parsed.data
  } else {
    parsedProfile = {
      project_id: appOverride,
      name: appOverride,
      funnels: [{ events: ['page_view', 'tool_generated'] as [string, ...string[]] }] as [
        { events: [string, ...string[]] },
      ],
    }
  }
  const project_id = appOverride ?? parsedProfile.project_id
  const d1ProjectId = parsedProfile.project_id
  const name = parsedProfile.name
  const funnels = parsedProfile.funnels
  // A simulated local upgrade is never a provider payment.
  const journey = funnels[0].events.map((eventName) =>
    opts.remote && eventName === 'demo_paid' ? 'payment_confirmed' : eventName,
  )
  const events = await readQAEvents(resolvedDir, project_id, !!opts.remote, d1ProjectId)
  let { dashboardUrl, token } = opts
  // Treat saved URL and token as a pair. Never combine file credentials with an override.
  if (!dashboardUrl && !token && !opts.dryRun) {
    const creds = resolveControlPlaneCredentials('sandbox')
    dashboardUrl = creds.dashboardUrl
    token = creds.token
    if (!dashboardUrl || !token) {
      const boot = resolveBootstrapContext()
      if (boot.profile && boot.profile.default_env === 'sandbox') {
        if (!dashboardUrl && boot.profile.dashboard_url) {
          dashboardUrl = boot.profile.dashboard_url
        }
        if (!token && boot.profile.token) {
          token = boot.profile.token
        }
      }
    }
  }
  const normalizedUrl = dashboardUrl ? assertSecureConsoleUrl(dashboardUrl) : undefined
  const url = normalizedUrl ? new URL(normalizedUrl) : undefined
  if (
    url &&
    (url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash)
  ) {
    throw Error('Use an AISaaS Console HTTPS origin or local HTTP loopback origin.')
  }
  const state = join(resolvedDir, '.aisaas/state')
  const key = createHash('sha256')
    .update(JSON.stringify([url?.origin, project_id, 'sandbox', ...(opts.remote ? ['remote'] : [])]))
    .digest('hex')
  const file = join(state, 'events-sync-' + key + '.json')
  const synced = new Set<string>(
    !opts.all && existsSync(file) ? z.array(z.string()).parse(JSON.parse(readFileSync(file, 'utf8'))) : [],
  )
  const pending = events.filter((e) => !synced.has(e.event_id))
  const result = {
    project_id,
    env: 'sandbox',
    dry_run: opts.dryRun,
    source: opts.remote ? 'remote' : 'local',
    ...(opts.remote ? { total_remote: events.length } : { total_local: events.length }),
    unsynced_count: pending.length,
    registered: false,
    accepted: 0,
    duplicates: 0,
    human_events: null as number | null,
    excluded_qa_events: null as number | null,
  }
  if (opts.dryRun) return result
  if (!url || !token || !token.trim()) {
    throw new CliExecutionError({
      code: 'AUTH_REQUIRED',
      category: 'auth',
      reason: 'Configure AISAAS_CONSOLE_URL and AISAAS_CONSOLE_TOKEN before syncing.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      hint: authLoginHint('sandbox'),
    })
  }
  const activeWorkspace = resolveActiveWorkspaceId(opts.workspaceId, {
    contextName: opts.contextName,
  })
  async function send(path: string, body?: unknown) {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: 'Bearer ' + token,
      ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
    }
    const init: RequestInit = {
      method: body !== undefined ? 'POST' : 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetch(new URL(path, url), init)
    const text = await res.text()
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (!res.ok) {
      const consoleOrigin = url ? url.origin : undefined
      const gateError = formatPlanOrCreditGateError({
        status: res.status,
        body: parsed ?? text,
        consoleUrl: consoleOrigin,
        endpoint: path,
        env: 'sandbox',
      })
      if (gateError) {
        throw gateError
      }
      if (res.status === 401 || res.status === 403) {
        throw createConsoleAuthHttpError({
          status: res.status,
          env: 'sandbox',
          endpoint: path,
          body: parsed ?? text,
          consoleUrl: consoleOrigin,
        })
      }
      throw new CliExecutionError({
        code: `HTTP_${res.status}`,
        category: 'remote',
        reason: `AISaaS Console ${path} returned HTTP ${res.status}`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
        retryable: res.status >= 500 || res.status === 429,
        data: parsed ?? text,
      })
    }
    if (text && parsed === null) {
      throw new CliExecutionError({
        code: 'INVALID_JSON_RESPONSE',
        category: 'remote',
        reason: `Console ${path} returned non-JSON response.`,
        exitCode: EXIT_CODES.EXECUTION_FAILED,
      })
    }
    return parsed
  }
  const projects = controlApiPath('/projects')
  const list = z
    .object({ projects: z.array(z.object({ project_id: z.string() })) })
    .parse(await send(projects))
  // Dashboard project metadata is shared by all environments. Never upsert over an existing manifest.
  if (!list.projects.some((p) => p.project_id === project_id)) {
    await send(projects, {
      project_id,
      name,
      env: 'sandbox',
      journey,
      first_value: journey.includes('tool_generated') ? 'tool_generated' : journey[0],
      paid_outcome: journey.find((event) =>
        ['demo_paid', 'payment_confirmed', 'pro_activated'].includes(event),
      ),
      sources: { first_party: { enabled: true } },
    })
    result.registered = true
  }
  const endpoint = (path: string) => projectApiPath(project_id, 'sandbox', path)
  for (let i = 0; i < pending.length; i += 500) {
    const batch = pending.slice(i, i + 500)
    const ack = EventBatchAckSchema.parse(await send(endpoint('/events/batch'), { events: batch }))
    const ids = new Set([...ack.accepted, ...ack.duplicates])
    if (ack.rejected.length || ids.size !== batch.length || batch.some((e) => !ids.has(e.event_id))) {
      throw Error('Incomplete event acknowledgement. Retry to replay the unconfirmed batch.')
    }
    result.accepted += ack.accepted.length
    result.duplicates += ack.duplicates.length
    for (const id of ids) synced.add(id)
    mkdirSync(state, { recursive: true })
    const tmp = file + '.' + randomUUID()
    writeFileSync(tmp, JSON.stringify([...synced]), { mode: 0o600 })
    renameSync(tmp, file)
  }
  const funnel = z.object({
    total_human_events: z.number(),
    excluded_qa_or_internal_events: z.number().optional(),
  }).parse(await send(endpoint('/funnel')))
  result.excluded_qa_events = funnel.excluded_qa_or_internal_events ?? null
  result.human_events = funnel.total_human_events
  return result
}
