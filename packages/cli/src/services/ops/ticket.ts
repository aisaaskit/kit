import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
  type GlobalLockLease,
  type HandoffPacket,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  attachIdempotentRequestHeaders,
  createConsoleAuthHttpError,
  formatConsoleHttpErrorReason,
  formatPlanOrCreditGateError,
  isRetryableHttp5xxResponse,
  redactConsoleErrorBody,
  resolveConsoleConnection,
  resolveConsoleErrorRetryable,
  resolveWriteRetryDelaysMs,
} from '../../core/console-client.js'
import { CLI_VERSION } from '../../core/constants.js'
import { authRequiredError } from '../../core/auth-required.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../core/context-store.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { loadAppLinksState } from '../../core/app-links.js'
import { CommandRegistry, type CommandContext } from '../../core/registry.js'

const TICKET_TYPES = [
  'idea',
  'research',
  'competitor_research',
  'feedback',
  'feature',
  'bug',
  'sdk_bug',
  'incident',
  'ops',
  'seo',
  'growth',
  'outreach',
  'wiki_curate',
  'evolution',
] as const

const CROSS_PROJECT_TICKET_TYPES = new Set<string>([
  'idea',
  'research',
  'competitor_research',
  'sdk_bug',
  'evolution',
  'wiki_curate',
  'outreach',
  'ops',
])

const TICKET_TYPE_PATTERN = '^[a-z][a-z0-9_-]{0,63}$'
const TICKET_TYPE_RE = /^[a-z][a-z0-9_-]{0,63}$/

function validateTicketType(rawType: string): string {
  const trimmed = rawType.trim()
  if (!TICKET_TYPE_RE.test(trimmed)) {
    throw new CliExecutionError({
      code: 'INVALID_TICKET_TYPE',
      category: 'args',
      reason: `Invalid --type "${rawType}". Expected a built-in type (${TICKET_TYPES.join(', ')}) or lowercase workspace category matching ${TICKET_TYPE_PATTERN}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return trimmed
}

function assertRemoteStatusSupported(status: string | undefined, rawEnv: string | undefined): void {
  if (rawEnv !== 'local' && status === 'open') {
    throw new CliExecutionError({
      code: 'INVALID_TICKET_STATUS',
      category: 'args',
      reason:
        'Remote Control Plane does not support ticket status "open". Use "ready", "backlog", "in_progress", "in_review", "reopened", "blocked", "done", or "rejected" (or pass --env local for local QA findings).',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Replace `--status open` with `--status ready` (or omit `--status` to list all statuses).',
    })
  }
}

const PRIORITIES = ['P0', 'P1', 'P2', 'P3', 'P4'] as const
const TICKET_STATUSES = [
  'backlog',
  'ready',
  'open',
  'in_progress',
  'in_review',
  'awaiting_release',
  'observing',
  'done',
  'blocked',
  'rejected',
  'reopened',
] as const
const CLOSE_REASONS = ['fixed', 'dismissed', 'wontfix', 'duplicate'] as const
const MEMORY_SCOPES = ['ticket', 'project', 'platform'] as const
const MEMORY_STATUSES = ['active', 'deprecated', 'superseded'] as const

export const LOOP_ID_ALIASES: Readonly<Record<string, string>> = {
  L1_qa: 'L1_saas_qa_repair',
  L2_sdk: 'L2_sdk_cli_qa_repair',
  L3_growth: 'L3_saas_growth_conversion',
  L4_evolve: 'L4_meta_evolve',
}

export function normalizeLoopIdFilter(rawLoopId: string | undefined): string | undefined {
  const trimmed = rawLoopId?.trim()
  if (!trimmed) return undefined
  return LOOP_ID_ALIASES[trimmed] ?? trimmed
}

export interface LocalTicketComment {
  comment_id: string
  thread_seq: number
  author_id: string
  author: string
  author_role: 'human' | 'agent' | 'system'
  author_kind: 'human' | 'agent' | 'system'
  body: string
  created_at: string
}

export interface LocalTicketRecord {
  ticket_id: string
  type: string
  app_id: string
  project_id: string
  env: 'local'
  title: string
  description: string
  status: string
  priority: 'P0' | 'P1' | 'P2' | 'P3' | 'P4'
  symptoms: string[]
  assignee_agent_id?: string
  close_reason?: string
  close_note?: string
  closed_by?: string
  threads?: LocalTicketComment[]
  thread_seq: number
  created_at: string
  updated_at: string
}

class TicketHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly path: string,
    public readonly env?: string,
    public readonly baseUrl?: string,
  ) {
    super(formatConsoleHttpErrorReason(path, status, body))
    this.name = 'TicketHttpError'
  }
}

function isUnmatchedRoute(err: unknown): boolean {
  if (!(err instanceof TicketHttpError)) return false
  if (err.status === 405) return true
  if (err.status !== 404) return false
  if (typeof err.body === 'string') return true
  if (err.body === null || err.body === undefined) return true
  if (typeof err.body === 'object' && !('error' in (err.body as Record<string, unknown>))) {
    return true
  }
  return false
}

interface ControlPlaneConnection {
  baseUrl: string
  token: string
  env?: string
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}

function resolveTicketConnection(
  ctx: CommandContext,
  env: 'sandbox' | 'production',
  opts?: { optional?: boolean },
): ControlPlaneConnection | null {
  const consoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ??
    getStringFlag(ctx.flags, 'console_env')?.trim()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  const conn = resolveConsoleConnection({
    targetEnv: env,
    ...(consoleEnv ? { consoleEnv } : {}),
    flags: ctx.flags,
    cwd: ctx.cwd,
    allowMissing: true,
  })
  const baseUrl = (conn.baseUrl || '').trim()
  const token = (conn.token || '').trim()
  const allowInsecureHttp = Boolean(conn.allowInsecureHttp)
  const effectiveEnv = consoleEnv ?? (conn.env === 'sandbox' ? 'sandbox' : env)

  if (!baseUrl) {
    if (opts?.optional) return null
    throw authRequiredError({
      env: effectiveEnv,
      legacyCode: 'MISSING_CONTROL_URL',
      missing: token ? ['url'] : ['url', 'token'],
      extraHint:
        'Alternatively set AISAAS_CONTROL_URL / AISAAS_CONTROL_TOKEN, pass `--url <https://...>`, or use `--env local` for offline local tickets.',
    })
  }

  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, { allowInsecureHttp })

  if (!token) {
    if (opts?.optional) return null
    throw authRequiredError({
      env: effectiveEnv,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
      extraHint:
        'Alternatively set AISAAS_CONTROL_TOKEN, pass `--token <token>`, or use `--env local` for offline local tickets.',
    })
  }

  return {
    baseUrl: safeBaseUrl,
    token,
    env: effectiveEnv,
    workspaceId: conn.workspaceId,
    contextName: conn.contextName,
    allowInsecureHttp,
  }
}

async function requestTicketApi<T = Record<string, unknown>>(
  conn: ControlPlaneConnection,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const safeBaseUrl = assertSecureConsoleUrl(conn.baseUrl, {
    allowInsecureHttp: conn.allowInsecureHttp,
  })
  if (!conn.token || !conn.token.trim()) {
    throw authRequiredError({
      env: conn.env ?? 'production',
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }
  const activeWorkspace =
    conn.workspaceId ??
    resolveActiveWorkspaceId(undefined, {
      contextName: conn.contextName,
    })
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${conn.token}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  const requestId = attachIdempotentRequestHeaders(headers, method)
  const retryDelays = resolveWriteRetryDelaysMs()
  const isRead = method.toUpperCase() === 'GET'

  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetch(`${safeBaseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      })
    } catch (err) {
      const errCause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined
      const errText = `${err instanceof Error ? err.message : String(err)} ${errCause instanceof Error ? errCause.message : String(errCause ?? '')}`
      const isRedirectError = /redirect/i.test(errText)
      if (isRead && !isRedirectError && attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt] ?? 3000))
        continue
      }
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new CliExecutionError({
        code: isTimeout ? 'DASHBOARD_TIMEOUT' : 'DASHBOARD_NETWORK_ERROR',
        category: 'remote',
        reason: err instanceof Error ? err.message : String(err),
        exitCode: isTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.EXECUTION_FAILED,
        retryable: !isRedirectError,
        details: { attempts: attempt + 1, request_id: requestId },
      })
    }

    const text = await res.text()
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
    }

    if (!res.ok) {
      if (
        attempt < retryDelays.length &&
        (isRetryableHttp5xxResponse(res.status, data, res.headers, { allowPlain5xx: isRead }) ||
          (isRead && res.status === 429))
      ) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt] ?? 3000))
        continue
      }
      throw new TicketHttpError(res.status, data, path, conn.env, safeBaseUrl)
    }
    return data as T
  }
}

function wrapTicketError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  if (err instanceof TicketHttpError) {
    const gateError = formatPlanOrCreditGateError({
      status: err.status,
      body: err.body,
      consoleUrl: err.baseUrl,
      endpoint: err.path,
      env: err.env ?? 'production',
    })
    if (gateError) {
      throw gateError
    }
    if (err.status === 401 || err.status === 403) {
      throw createConsoleAuthHttpError({
        status: err.status,
        env: err.env ?? 'production',
        endpoint: err.path,
        body: err.body,
        consoleUrl: err.baseUrl,
      })
    }
    const exitCode =
      err.status === 409 ? EXIT_CODES.CONTRACT_CONFLICT : EXIT_CODES.EXECUTION_FAILED
    const bodyObj =
      err.body && typeof err.body === 'object' && !Array.isArray(err.body)
        ? (err.body as Record<string, unknown>)
        : null
    const errCodeLower = String(bodyObj?.error ?? bodyObj?.code ?? '').toLowerCase()
    const isStaleFencing = err.status === 409 && errCodeLower === 'stale_fencing_token'
    const isHumanOwnerProtected = err.status === 409 && errCodeLower === 'human_owner_protected'
    const currentFencing =
      typeof bodyObj?.current_fencing_token === 'number' ? bodyObj.current_fencing_token : undefined
    const hint = isStaleFencing
      ? currentFencing !== undefined
        ? `Ticket has an active lease (fencing_token=${currentFencing}). Pass --fencing-token ${currentFencing} (or let patrol-daemon finalize the ticket after handoff).`
        : 'Ticket has an active lease. Pass --fencing-token <n> matching the active claim lease, or let patrol-daemon finalize the ticket.'
      : isHumanOwnerProtected
        ? 'Ticket is assigned to human-owner. Re-run with --human-takeover (requires owner/admin/maintainer token) or close/update it from Console UI.'
        : undefined
    throw new CliExecutionError({
      code: `HTTP_${err.status}`,
      category: 'dashboard_api',
      reason: err.message,
      exitCode,
      retryable: resolveConsoleErrorRetryable(err.status, err.body),
      ...(hint ? { hint } : {}),
      data: redactConsoleErrorBody(err.body),
    })
  }
  throw new CliExecutionError({
    code: 'TICKET_EXECUTION_FAILED',
    category: 'execution',
    reason: err instanceof Error ? err.message : String(err),
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

function parseStringList(val: unknown): string[] {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return []
  if (Array.isArray(val)) {
    return val
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const trimmed = String(val).trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean)
      }
    } catch {
      // fall through
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseOptionalInt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return undefined
  const n = Number.parseInt(String(val).trim(), 10)
  return Number.isFinite(n) ? n : undefined
}

function resolveTicketFencingToken(rawVal: unknown, targetTicketId?: string): number | undefined {
  const explicit = parseOptionalInt(rawVal)
  if (explicit !== undefined) return explicit
  const envToken = parseOptionalInt(process.env.AISAAS_TICKET_FENCING_TOKEN)
  if (envToken === undefined || envToken <= 0) return undefined
  const envTicketId = process.env.AISAAS_TICKET_ID?.trim()
  if (envTicketId && targetTicketId && envTicketId !== targetTicketId) {
    return undefined
  }
  return envToken
}

const CLOSE_REASON_ALIASES: Record<string, (typeof CLOSE_REASONS)[number]> = {
  resolved: 'fixed',
  completed: 'fixed',
  done: 'fixed',
  success: 'fixed',
  fixed_verified: 'fixed',
  canceled: 'dismissed',
  cancelled: 'dismissed',
  invalid: 'dismissed',
  obsolete: 'dismissed',
  superseded: 'dismissed',
  noop: 'dismissed',
  ignored: 'dismissed',
  dup: 'duplicate',
  duplicated: 'duplicate',
  wont_fix: 'wontfix',
  "won't_fix": 'wontfix',
  "won't fix": 'wontfix',
}

function normalizeCloseReasonAlias(raw: string): string {
  const key = raw.trim().toLowerCase()
  return CLOSE_REASON_ALIASES[key] ?? raw.trim()
}

function parseOptionalFloat(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return undefined
  const n = Number(val)
  return Number.isFinite(n) ? n : undefined
}

function loadJsonFileInput(cwd: string, fileFlag: string | undefined): Record<string, unknown> {
  if (!fileFlag || !fileFlag.trim()) return {}
  const absPath = resolve(cwd, fileFlag.trim())
  if (!existsSync(absPath)) {
    throw new CliExecutionError({
      code: 'FILE_NOT_FOUND',
      category: 'args',
      reason: `JSON payload file not found: ${absPath}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8'))
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Failed to parse JSON file ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Expected JSON object in ${absPath}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return { ...(parsed as Record<string, unknown>) }
}

function resolveTicketsFilePath(projectDir: string): string {
  return resolve(projectDir, '.aisaas', 'state', 'tickets.json')
}

function loadLocalTicketsFromDir(projectDir: string): LocalTicketRecord[] {
  const filePath = resolveTicketsFilePath(projectDir)
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { tickets?: unknown }).tickets)
        ? (parsed as { tickets: unknown[] }).tickets
        : []
    return rawList.filter(
      (item): item is LocalTicketRecord =>
        Boolean(item && typeof item === 'object' && typeof (item as LocalTicketRecord).ticket_id === 'string'),
    )
  } catch {
    return []
  }
}

function assertEnumValue<T extends string>(
  flagName: string,
  value: string,
  allowed: readonly T[],
  code: string,
  hint?: string,
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new CliExecutionError({
      code,
      category: 'args',
      reason: `Invalid --${flagName} "${value}". Expected one of: ${allowed.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      ...(hint ? { hint } : {}),
    })
  }
  return value as T
}

function saveLocalTicketsToDir(projectDir: string, tickets: LocalTicketRecord[]): string {
  const stateDir = resolve(projectDir, '.aisaas', 'state')
  mkdirSync(stateDir, { recursive: true })
  const filePath = resolve(stateDir, 'tickets.json')
  const tmpPath = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmpPath, JSON.stringify({ tickets }, null, 2) + '\n', 'utf8')
  renameSync(tmpPath, filePath)
  return filePath
}

function requireEntityId(
  ctx: CommandContext,
  code: string,
  label: string,
): string {
  const id = (getStringFlag(ctx.flags, 'id') ?? ctx.positionals[0] ?? '').trim()
  if (!id) {
    throw new CliExecutionError({
      code,
      category: 'args',
      reason: `Required ${label} (<id> or --id <id>) is missing.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return id
}

function resolveRemoteEnv(
  ctx: CommandContext,
  fallback: 'sandbox' | 'production' = 'production',
): 'sandbox' | 'production' {
  const raw = getStringFlag(ctx.flags, 'env') ?? ctx.env
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

// ============================================================================
// 11 Clean Ticket CommandSpecs
// ============================================================================

const TICKET_LIST_SPEC: CommandSpec = {
  id: 'ops.ticket.list',
  path: ['ops', 'ticket', 'list'],
  summary: 'List unified work orders, QA findings (--env local), and dispatchable action-center alerts (--dispatchable)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Filter by project ID (omit or pass --all for fleet-wide)' },
      all: { type: 'boolean', description: 'List across all projects in the active workspace' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      status: {
        type: 'string',
        enum: [...TICKET_STATUSES],
        description:
          'Filter by ticket status (remote: backlog, ready, in_progress, in_review, awaiting_release, observing, done, blocked, rejected, reopened; local also allows open)',
      },
      type: {
        type: 'string',
        pattern: TICKET_TYPE_PATTERN,
        description: `Filter by ticket type (${TICKET_TYPES.join(', ')}, or custom workspace category)`,
      },
      priority: { type: 'string', enum: [...PRIORITIES], description: 'Filter by priority (P0..P4)' },
      assignee: { type: 'string', description: 'Filter by assignee agent ID' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        description: 'Maximum number of tickets to return',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'Pagination offset for listing tickets',
      },
      dispatchable: {
        type: 'boolean',
        description: 'Include dispatchable action-center alerts (/v1/control/action-center?dispatchable=true) alongside ready tickets',
      },
      dir: { type: 'string', description: 'Local project directory for --env local' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      tickets: { type: 'array' },
      action_items: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Polling ready work orders, dispatchable growth/QA alerts, or local offline tickets'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket list --dispatchable --env production --json',
    'aisaaskit ops ticket list --project chaos --status ready --env production --json',
    'aisaaskit ops ticket list --env local --json',
  ],
}

const TICKET_CREATE_SPEC: CommandSpec = {
  id: 'ops.ticket.create',
  path: ['ops', 'ticket', 'create'],
  summary: 'Create a work order or QA finding in AISaaS Console (--env sandbox|production) or offline local state (--env local)',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description:
          'Target project ID (may be omitted for cross-project types like idea/research/competitor_research/sdk_bug/evolution/wiki_curate/outreach/ops, defaulting to _platform)',
      },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      type: {
        type: 'string',
        pattern: TICKET_TYPE_PATTERN,
        description: `Ticket category/type (default: bug; built-ins: ${TICKET_TYPES.join(', ')}, or custom workspace category)`,
      },
      title: { type: 'string', description: 'Concise ticket or defect title' },
      description: { type: 'string', description: 'Detailed description, repro steps, or acceptance criteria' },
      priority: { type: 'string', enum: [...PRIORITIES], description: 'Priority level P0..P4 (default: P2)' },
      status: {
        type: 'string',
        description: 'Initial work order status (local default: backlog; remote default: ready)',
      },
      symptoms: { type: 'string', description: 'Comma-separated symptom tags or AppGraph node IDs' },
      summary: { type: 'string', description: 'Alias for --description' },
      severity: { type: 'string', enum: [...PRIORITIES], description: 'Alias for --priority' },
      assignee: { type: 'string', description: 'Optional assignee agent ID' },
      id: { type: 'string', description: 'Optional explicit ticket ID' },
      dir: { type: 'string', description: 'Local project directory for --env local' },
    },
    required: ['env', 'title'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ticket_id: { type: 'string' },
      status: { type: 'string' },
      priority: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Recording a QA defect, incident, SEO/growth action, or cross-agent engineering work order'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket create --project chaos --type bug --title "Checkout button broken on mobile" --priority P1 --env sandbox --json',
    'aisaaskit ops ticket create --type bug --title "CLS shift on result card" --priority P2 --env local --json',
  ],
}

const TICKET_SHOW_SPEC: CommandSpec = {
  id: 'ops.ticket.show',
  path: ['ops', 'ticket', 'show'],
  summary: 'Show full ticket context including latest handoff packet, discussion thread, and linked durable memories',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Ticket ID (can also be passed as positional <id>)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      dir: { type: 'string', description: 'Local project directory for --env local' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ticket: { type: 'object' },
      latest_handoff: { type: ['object', 'null'] },
      threads: { type: 'array' },
      memories: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting full ticket context, prior agent handoffs, and durable memories before starting work'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket show TK-101 --env production --json',
    'aisaaskit ops ticket show TK-001 --env local --json',
  ],
}

const TICKET_CLAIM_SPEC: CommandSpec = {
  id: 'ops.ticket.claim',
  path: ['ops', 'ticket', 'claim'],
  summary: 'Acquire an exclusive time-bounded agent lease (fencing token) and full context on a ticket',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Ticket ID (can also be passed as positional <id>)' },
      agent: { type: 'string', description: 'Claiming agent identifier (default: cli-agent)' },
      'ttl-seconds': { type: 'number', description: 'Lease TTL in seconds (default: 300)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      lease: { type: 'object' },
      context: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write', 'locks.acquire'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Claiming exclusive ownership of a ticket before mutating code or running an automated repair loop'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket claim TK-101 --agent coder-1 --ttl-seconds 300 --env sandbox --json',
  ],
}

const TICKET_HANDOFF_SPEC: CommandSpec = {
  id: 'ops.ticket.handoff',
  path: ['ops', 'ticket', 'handoff'],
  summary: 'Append a structured cross-agent handoff packet (summary, verdict, next actions, artifact refs, fencing token) to a ticket',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Ticket ID (can also be passed as positional <id>)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target environment' },
      'from-role': { type: 'string', description: 'Role handing off work (e.g. qa, coder, reviewer)' },
      'to-role': { type: 'string', description: 'Target role receiving handoff (e.g. coder, verifier, deployer)' },
      agent: { type: 'string', description: 'Agent ID emitting the handoff' },
      'fencing-token': { type: 'number', description: 'Optional lease fencing token' },
      'expected-version': { type: 'number', description: 'Optional optimistic concurrency thread version' },
      summary: { type: 'string', description: 'Summary of completed work and verified findings' },
      verdict: { type: 'string', description: 'Stage verdict (e.g. passed, failed, needs_fix, ready_for_review)' },
      'next-actions': { type: 'string', description: 'Comma-separated next steps for the receiving agent' },
      'artifact-refs': { type: 'string', description: 'Comma-separated evidence paths, URLs, or commit SHAs' },
      file: { type: 'string', description: 'Optional JSON file containing full handoff packet fields' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      handoff_id: { type: 'string' },
      ticket_id: { type: 'string' },
      thread_seq: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Passing verified state, dead-ends, and evidence references between QA, coding, and deployment agents'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket handoff TK-101 --agent qa-1 --from-role qa --to-role coder --summary "Reproduced 500 on /api/export" --next-actions "Guard null payload" --env sandbox --json',
  ],
}

const TICKET_COMMENT_SPEC: CommandSpec = {
  id: 'ops.ticket.comment',
  path: ['ops', 'ticket', 'comment'],
  summary: 'Append a human, agent, or system comment to a ticket work thread (remote or --env local)',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Ticket ID (can also be passed as positional <id>)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      author: { type: 'string', description: 'Author identifier (default: cli-user)' },
      'author-kind': {
        type: 'string',
        enum: ['human', 'agent', 'system'],
        description: 'Author kind (default: human, or agent when --author is set)',
      },
      body: { type: 'string', description: 'Comment text body' },
      message: { type: 'string', description: 'Alias for --body comment text' },
      'fencing-token': {
        type: 'integer',
        minimum: 1,
        description: 'Optional lease fencing token for optimistic concurrency control',
      },
      dir: { type: 'string', description: 'Local project directory for --env local' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Posting diagnostic notes, verification receipts, or status updates to a ticket thread'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket comment TK-101 --author qa-1 --author-kind agent --body "Verified fix in headless browser" --env sandbox --json',
    'aisaaskit ops ticket comment TK-001 --author qa-1 --body "Verified locally" --env local --json',
  ],
}

const TICKET_CLOSE_SPEC: CommandSpec = {
  id: 'ops.ticket.close',
  path: ['ops', 'ticket', 'close'],
  summary: 'Close a resolved ticket (remote or --env local) or dismiss an action-center alert item (act-*)',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Ticket ID or action-center item ID (act-*)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      reason: {
        type: 'string',
        description:
          'Closure reason: fixed | dismissed | wontfix | duplicate (default: fixed; common aliases like resolved/done/canceled are normalized)',
      },
      resolution: {
        type: 'string',
        description: 'Alias for --reason (fixed | dismissed | wontfix | duplicate)',
      },
      note: { type: 'string', description: 'Optional closure or dismissal note' },
      summary: { type: 'string', description: 'Alias for --note' },
      author: { type: 'string', description: 'Optional actor closing the ticket' },
      'human-takeover': {
        type: 'boolean',
        description: 'Explicit human operator takeover to close a human-owner protected ticket (requires owner/admin/maintainer token)',
      },
      'fencing-token': {
        type: 'integer',
        minimum: 1,
        description: 'Optional lease fencing token for optimistic concurrency control',
      },
      dir: { type: 'string', description: 'Local project directory for --env local' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Closing a verified fixed ticket, closing a local QA finding, or dismissing a false-positive action-center alert'],
  avoidWhen: ['Closing a defect before verification passes'],
  examples: [
    'aisaaskit ops ticket close TK-101 --reason fixed --note "Merged PR #42" --env production --json',
    'aisaaskit ops ticket close act-01 --reason dismissed --note "Expected maintenance window" --env production --json',
    'aisaaskit ops ticket close TK-001 --reason fixed --env local --json',
  ],
}

const TICKET_REOPEN_SPEC: CommandSpec = {
  id: 'ops.ticket.reopen',
  path: ['ops', 'ticket', 'reopen'],
  summary: 'Reopen a closed or done ticket (remote or --env local) when a regression or incomplete fix is detected',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Ticket ID (can also be passed as positional <id>)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      author: { type: 'string', description: 'Optional author reopening the ticket' },
      reason: { type: 'string', description: 'Optional reason for reopening' },
      'fencing-token': {
        type: 'integer',
        minimum: 1,
        description: 'Optional lease fencing token for optimistic concurrency control',
      },
      dir: { type: 'string', description: 'Local project directory for --env local' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ticket_id: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Reopening a ticket after post-deploy smoke or walkthrough detects a regression'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket reopen TK-101 --reason "Regression observed on Safari" --env sandbox --json',
  ],
}

const TICKET_UPDATE_SPEC: CommandSpec = {
  id: 'ops.ticket.update',
  path: ['ops', 'ticket', 'update'],
  summary: 'Update a ticket status, priority, assignee, reason, or note (remote or --env local)',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Ticket ID (can also be passed as positional <ticket_id>)' },
      status: {
        type: 'string',
        enum: [...TICKET_STATUSES],
        description:
          'New ticket status (backlog|ready|open|in_progress|in_review|awaiting_release|blocked|observing|done|rejected|reopened)',
      },
      note: { type: 'string', description: 'Optional transition, progress, or review note' },
      reason: { type: 'string', description: 'Optional reason for the update or status transition' },
      assignee: { type: 'string', description: 'Assignee agent ID' },
      priority: {
        type: 'string',
        enum: [...PRIORITIES],
        description: 'Ticket priority (P0|P1|P2|P3|P4)',
      },
      'fencing-token': {
        type: 'integer',
        minimum: 1,
        description: 'Optional lease fencing token for optimistic concurrency control',
      },
      'human-takeover': {
        type: 'boolean',
        description: 'Explicit human operator takeover to update a human-owner protected ticket (requires owner/admin/maintainer token)',
      },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment' },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
      dir: { type: 'string', description: 'Local project directory for --env local' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ticket_id: { type: 'string' },
      status: { type: 'string' },
      priority: { type: 'string' },
      assignee_agent_id: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Transitioning a ticket between workflow states (e.g. ready -> in_progress -> in_review -> done), reassigning ownership, or reprioritizing',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit ops ticket update TK-101 --status in_progress --assignee coder-01 --env production --json',
    'aisaaskit ops ticket update TK-101 --status in_review --note "Verified locally" --priority P1 --env sandbox --json',
    'aisaaskit ops ticket update TK-001 --status in_progress --env local --json',
  ],
}

const TICKET_MEMORY_SEARCH_SPEC: CommandSpec = {
  id: 'ops.memory.search',
  path: ['ops', 'memory', 'search'],
  summary: 'Search durable operational memories across ticket, project, or platform scope',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Symptom or keyword query (can also be passed as positional)' },
      scope: { type: 'string', enum: [...MEMORY_SCOPES], description: 'Memory scope filter' },
      project: { type: 'string', description: 'Target project ID filter' },
      ticket: { type: 'string', description: 'Ticket ID filter' },
      status: { type: 'string', enum: [...MEMORY_STATUSES], description: 'Memory lifecycle status filter' },
      limit: { type: 'number', description: 'Maximum memories to return' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Control Plane environment (default: production)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      memories: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Looking up known root causes, platform pitfalls, and verified fixes before debugging'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops memory search --query "d1 lock" --scope project --project chaos --json',
  ],
}

const TICKET_MEMORY_ADD_SPEC: CommandSpec = {
  id: 'ops.memory.add',
  path: ['ops', 'memory', 'add'],
  summary: 'Record a durable, evidence-backed operational memory lesson linked to a ticket, project, or platform',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Short symptom or topic key (e.g. d1_batch_limit)' },
      content: { type: 'string', description: 'Concise durable lesson and actionable remediation' },
      scope: { type: 'string', enum: [...MEMORY_SCOPES], description: 'Memory scope (default: project when --project is set, else platform)' },
      project: { type: 'string', description: 'Target project ID for project-scoped memory' },
      ticket: { type: 'string', description: 'Originating ticket ID (default: TK-MANUAL)' },
      author: { type: 'string', description: 'Author recording the memory' },
      confidence: { type: 'number', description: 'Optional confidence score (0..1)' },
      'evidence-refs': { type: 'string', description: 'Comma-separated commit SHAs, test files, or URLs' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target Control Plane environment' },
    },
    required: ['env', 'content'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      memory_id: { type: 'string' },
      scope: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Persisting a verified root-cause fix or invariant so future agent runs avoid repeating dead ends'],
  avoidWhen: ['Storing unverified guesses without evidence'],
  examples: [
    'aisaaskit ops memory add --key d1_batch_limit --content "Batch D1 inserts in chunks of 500" --scope project --project chaos --ticket TK-101 --env production --json',
  ],
}

const TICKET_MEMORY_DEPRECATE_SPEC: CommandSpec = {
  id: 'ops.memory.deprecate',
  path: ['ops', 'memory', 'deprecate'],
  summary: 'Deprecate or supersede an outdated durable memory entry',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Memory ID (can also be passed as positional <id>)' },
      'superseded-by': { type: 'string', description: 'Optional replacement memory ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target Control Plane environment' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      memory_id: { type: 'string' },
      status: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Retiring a memory lesson that was invalidated by an SDK or architecture upgrade'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops memory deprecate mem_01 --superseded-by mem_02 --env production --json',
  ],
}

const OPS_LOOPS_SPEC: CommandSpec = {
  id: 'ops.loops',
  path: ['ops', 'loops'],
  summary: '[Cloud Console] Query read-only fleet CLI LoopLogs across projects (local runner LoopLog ingestion lives in `ops patrol loops`)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional project ID filter' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target environment filter (default: production)',
      },
      'loop-id': {
        type: 'string',
        description:
          'Optional loop ID filter (e.g. L1_saas_qa_repair, L2_sdk_cli_qa_repair, L3_saas_growth_conversion, L4_meta_evolve, or shorthand L1_qa|L2_sdk|L3_growth|L4_evolve)',
      },
      failures: {
        type: 'boolean',
        description: 'Only return failed/blocked loop log entries with grouped failure counts',
      },
      limit: {
        type: 'number',
        minimum: 1,
        maximum: 500,
        default: 50,
        description: 'Maximum loop log records to return (default: 50, max: 500)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use (decoupled from --env)',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      project_id: { type: 'string' },
      count: { type: 'number' },
      entries: { type: 'array' },
      failure_summary: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Inspecting recent agent/CLI LoopLogs from AISaaS Console across projects or filtering failures',
  ],
  avoidWhen: ['Streaming live Cloudflare Worker stdout (use `wrangler tail`)'],
  examples: [
    'aisaaskit ops loops --env production --limit 20 --json',
    'aisaaskit ops loops --project aisaaskit --env sandbox --console-env production --failures --json',
  ],
}

// ============================================================================
// Service Registration
// ============================================================================

export function registerTicketService(registry: CommandRegistry): void {
  registry.registerService('ops', 'builtin')

  // 1. ops.ticket.list
  registry.register(
    TICKET_LIST_SPEC,
    async (ctx) => {
      const isAll = getBooleanFlag(ctx.flags, 'all')
      const explicitEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const rawType = getStringFlag(ctx.flags, 'type')?.trim()
      const type = rawType ? validateTicketType(rawType) : undefined
      const rawPriority = getStringFlag(ctx.flags, 'priority')?.trim()
      const priority = rawPriority
        ? assertEnumValue('priority', rawPriority, PRIORITIES, 'INVALID_PRIORITY')
        : undefined
      const assignee = getStringFlag(ctx.flags, 'assignee')?.trim()
      const limit = parseOptionalInt(ctx.flags.limit)
      const offset = parseOptionalInt(ctx.flags.offset)
      const dispatchable = getBooleanFlag(ctx.flags, 'dispatchable')
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
      const appId = isAll ? undefined : (getStringFlag(ctx.flags, 'project') ?? ctx.project)?.trim() || undefined

      const isLocalTarget = explicitEnv === 'local'
      const remoteEnv: 'sandbox' | 'production' = explicitEnv === 'sandbox' ? 'sandbox' : 'production'
      const requireRemote =
        !isLocalTarget && (explicitEnv === 'sandbox' || explicitEnv === 'production' || dispatchable)
      const optionalConn = isLocalTarget
        ? null
        : resolveTicketConnection(ctx, remoteEnv, { optional: !requireRemote })

      if (isLocalTarget || (!optionalConn && !requireRemote)) {
        const candidateDirs = new Set<string>([dir])
        if (isAll) {
          const linksState = loadAppLinksState()
          for (const linked of Object.values(linksState.apps ?? {})) {
            if (linked.local_dir && existsSync(linked.local_dir)) {
              candidateDirs.add(resolve(linked.local_dir))
            }
          }
        }
        const byId = new Map<string, LocalTicketRecord>()
        for (const d of candidateDirs) {
          for (const item of loadLocalTicketsFromDir(d)) {
            if (!byId.has(item.ticket_id)) byId.set(item.ticket_id, item)
          }
        }
        let tickets = Array.from(byId.values())
        if (appId && !isAll) {
          tickets = tickets.filter((t) => t.app_id === appId || t.project_id === appId)
        }
        if (status) tickets = tickets.filter((t) => t.status === status)
        if (type) tickets = tickets.filter((t) => t.type === type)
        if (priority) tickets = tickets.filter((t) => t.priority === priority)
        if (assignee) tickets = tickets.filter((t) => t.assignee_agent_id === assignee)
        if (dispatchable && !status) {
          const actionable = new Set(['backlog', 'ready', 'open', 'reopened'])
          tickets = tickets.filter((t) => actionable.has(t.status))
        }
        if (offset !== undefined && offset > 0) {
          tickets = tickets.slice(offset)
        }
        if (limit !== undefined && limit > 0) {
          tickets = tickets.slice(0, limit)
        }

        return okResult(TICKET_LIST_SPEC.id, {
          source: 'local_state',
          env: 'local',
          count: tickets.length,
          tickets,
          ...(dispatchable ? { dispatchable: true, action_items: [] } : {}),
        })
      }

      assertRemoteStatusSupported(status, explicitEnv)
      const conn = optionalConn!
      try {
        const qs = new URLSearchParams()
        if (appId) qs.set('project_id', appId)
        if (explicitEnv) qs.set('env', explicitEnv)
        if (status) qs.set('status', status)
        if (type) qs.set('type', type)
        if (priority) qs.set('priority', priority)
        if (assignee) qs.set('assignee', assignee)
        if (limit !== undefined && limit > 0) qs.set('limit', String(limit))
        if (offset !== undefined && offset >= 0) qs.set('offset', String(offset))
        if (dispatchable) qs.set('dispatchable', 'true')
        const suffix = qs.toString() ? `?${qs.toString()}` : ''

        const actionQs = new URLSearchParams({ dispatchable: 'true' })
        if (appId) actionQs.set('project_id', appId)
        if (explicitEnv) actionQs.set('env', explicitEnv)

        const [ticketsRes, actionCenterRes] = await Promise.all([
          requestTicketApi<{
            tickets?: Array<Record<string, unknown>>
            total?: number
            has_more?: boolean
          }>(
            conn,
            'GET',
            controlApiPath(`/tickets${suffix}`),
          ),
          dispatchable
            ? requestTicketApi<{ items?: Array<Record<string, unknown>> }>(
                conn,
                'GET',
                controlApiPath(`/action-center?${actionQs.toString()}`),
              )
            : Promise.resolve(null),
        ])

        let tickets = Array.isArray(ticketsRes.tickets) ? ticketsRes.tickets : []
        const hasClientOnlyFilter = Boolean(dispatchable && !status)
        if (priority) {
          tickets = tickets.filter((t) => String(t.priority ?? '') === priority)
        }
        if (assignee) {
          tickets = tickets.filter(
            (t) => String(t.assignee_agent_id ?? t.assignee ?? '') === assignee,
          )
        }
        if (dispatchable && !status) {
          const readyStates = new Set(['backlog', 'ready', 'open', 'reopened'])
          tickets = tickets.filter((t) => readyStates.has(String(t.status ?? 'ready')))
        }
        const paginationMeta =
          !hasClientOnlyFilter && typeof ticketsRes.total === 'number'
            ? {
                total: ticketsRes.total,
                ...(typeof ticketsRes.has_more === 'boolean'
                  ? { has_more: ticketsRes.has_more }
                  : {}),
              }
            : typeof ticketsRes.has_more === 'boolean'
              ? { has_more: ticketsRes.has_more }
              : {}

        if (dispatchable) {
          const actionItems = Array.isArray(actionCenterRes?.items) ? actionCenterRes.items : []
          return okResult(TICKET_LIST_SPEC.id, {
            dispatchable: true,
            count: tickets.length,
            ...paginationMeta,
            tickets,
            action_items: actionItems,
            total_dispatchable: tickets.length + actionItems.length,
          })
        }

        return okResult(TICKET_LIST_SPEC.id, {
          count: tickets.length,
          ...paginationMeta,
          tickets,
        })
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 2. ticket.create
  registry.register(
    TICKET_CREATE_SPEC,
    async (ctx) => {
      const rawEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production'
      const title = (getStringFlag(ctx.flags, 'title') ?? '').trim()
      if (!title) {
        throw new CliExecutionError({
          code: 'MISSING_TITLE',
          category: 'args',
          reason: 'Required --title "<summary>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const requestedType = validateTicketType(getStringFlag(ctx.flags, 'type') ?? 'bug')
      const description =
        getStringFlag(ctx.flags, 'description') ?? getStringFlag(ctx.flags, 'summary') ?? ''
      const priority = assertEnumValue(
        'priority',
        (getStringFlag(ctx.flags, 'priority') ?? getStringFlag(ctx.flags, 'severity') ?? 'P2').trim(),
        PRIORITIES,
        'INVALID_PRIORITY',
      )
      const status = getStringFlag(ctx.flags, 'status')?.trim()
      const symptoms = parseStringList(ctx.flags.symptoms)
      const assignee = getStringFlag(ctx.flags, 'assignee')?.trim()
      const explicitId = getStringFlag(ctx.flags, 'id')?.trim()
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')

      if (rawEnv === 'local') {
        const appId = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? basename(dir) ?? 'local-app').trim()
        const existing = loadLocalTicketsFromDir(dir)
        if (explicitId && existing.some((t) => t.ticket_id === explicitId)) {
          throw new CliExecutionError({
            code: 'TICKET_ALREADY_EXISTS',
            category: 'conflict',
            reason: `Local ticket "${explicitId}" already exists in ${resolveTicketsFilePath(dir)}. Refusing to overwrite silently.`,
            exitCode: EXIT_CODES.CONTRACT_CONFLICT,
            hint: 'Pass a different --id or use `ops ticket update` to modify the existing local ticket.',
          })
        }
        const now = new Date().toISOString()
        const nextNum = existing.length + 1
        const ticketId =
          explicitId ||
          (!existing.some((t) => t.ticket_id === `TK-${String(nextNum).padStart(3, '0')}`)
            ? `TK-${String(nextNum).padStart(3, '0')}`
            : `TK-${randomBytes(3).toString('hex')}`)

        const record: LocalTicketRecord = {
          ticket_id: ticketId,
          type: requestedType,
          app_id: appId,
          project_id: appId,
          env: 'local',
          title,
          description,
          status: status || 'backlog',
          priority,
          symptoms,
          ...(assignee ? { assignee_agent_id: assignee } : {}),
          thread_seq: 0,
          created_at: now,
          updated_at: now,
        }

        const filePath = ctx.dryRun
          ? resolveTicketsFilePath(dir)
          : saveLocalTicketsToDir(dir, [...existing, record])

        return okResult(TICKET_CREATE_SPEC.id, {
          source: 'local_state',
          file: filePath,
          dry_run: ctx.dryRun,
          ...record,
          ticket: record,
        })
      }

      assertRemoteStatusSupported(status, rawEnv)
      const rawAppId = (getStringFlag(ctx.flags, 'project') ?? ctx.project ?? '').trim()
      const appId =
        rawAppId || (CROSS_PROJECT_TICKET_TYPES.has(requestedType) ? '_platform' : '')
      if (!appId) {
        throw new CliExecutionError({
          code: 'MISSING_PROJECT_ID',
          category: 'args',
          reason: 'Required --project <project_id> is missing for remote ticket creation.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Pass `--project <id>`, run inside a linked project repo, or pass `--env local` for offline local tickets.',
        })
      }

      const env: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'
      const payload: Record<string, unknown> = {
        ...(explicitId ? { ticket_id: explicitId } : {}),
        type: requestedType,
        project_id: appId,
        app_id: appId,
        env,
        title,
        ...(description ? { description } : {}),
        ...(status ? { status } : {}),
        priority,
        ...(symptoms.length > 0 ? { symptoms } : {}),
        ...(assignee ? { assignee_agent_id: assignee } : {}),
      }

      if (ctx.dryRun) {
        return okResult(TICKET_CREATE_SPEC.id, { dry_run: true, payload })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        try {
          const created = await requestTicketApi(conn, 'POST', controlApiPath('/tickets'), payload)
          return okResult(TICKET_CREATE_SPEC.id, created)
        } catch (err) {
          // Adapt extended v0.2.0 ticket types (incident/ops/seo) to core WorkOrderTypeSchema if Control Plane rejects enum
          if (
            err instanceof TicketHttpError &&
            err.status === 400 &&
            (requestedType === 'incident' || requestedType === 'ops' || requestedType === 'seo')
          ) {
            const mappedType = requestedType === 'seo' ? 'growth' : 'bug'
            const mergedSymptoms = Array.from(new Set([requestedType, ...symptoms]))
            const fallbackPayload = {
              ...payload,
              type: mappedType,
              symptoms: mergedSymptoms,
            }
            const created = await requestTicketApi(
              conn,
              'POST',
              controlApiPath('/tickets'),
              fallbackPayload,
            )
            return okResult(TICKET_CREATE_SPEC.id, created)
          }
          throw err
        }
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 3. ticket.show
  registry.register(
    TICKET_SHOW_SPEC,
    async (ctx) => {
      const ticketId = requireEntityId(ctx, 'MISSING_TICKET_ID', 'ticket ID')
      const explicitEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')

      const remoteEnv: 'sandbox' | 'production' = explicitEnv === 'sandbox' ? 'sandbox' : 'production'
      const optionalConn =
        explicitEnv === 'local'
          ? null
          : resolveTicketConnection(ctx, remoteEnv, { optional: explicitEnv === undefined })

      if (explicitEnv === 'local' || (!optionalConn && explicitEnv === undefined)) {
        const tickets = loadLocalTicketsFromDir(dir)
        const found = tickets.find((t) => t.ticket_id === ticketId)
        if (!found) {
          throw new CliExecutionError({
            code: 'TICKET_NOT_FOUND',
            category: 'args',
            reason: `Local ticket "${ticketId}" not found in ${resolveTicketsFilePath(dir)}.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
        return okResult(TICKET_SHOW_SPEC.id, {
          source: 'local_state',
          ticket: found,
          latest_handoff: null,
          threads: Array.isArray(found.threads) ? found.threads : [],
          memories: [],
        })
      }

      const conn = optionalConn!
      try {
        let data: unknown
        try {
          data = await requestTicketApi(
            conn,
            'GET',
            controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/context`),
          )
        } catch (err) {
          if (isUnmatchedRoute(err)) {
            data = await requestTicketApi(
              conn,
              'GET',
              controlApiPath(`/tickets/${encodeURIComponent(ticketId)}`),
            )
          } else {
            throw err
          }
        }
        return okResult(TICKET_SHOW_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 4. ticket.claim
  registry.register(
    TICKET_CLAIM_SPEC,
    async (ctx) => {
      const ticketId = requireEntityId(ctx, 'MISSING_TICKET_ID', 'ticket ID')
      const env = resolveRemoteEnv(ctx, 'production')
      const agentId = (getStringFlag(ctx.flags, 'agent') ?? 'cli-agent').trim()
      const ttlSeconds = parseOptionalInt(ctx.flags['ttl-seconds']) ?? 300

      if (ctx.dryRun) {
        return okResult(TICKET_CLAIM_SPEC.id, {
          dry_run: true,
          ticket_id: ticketId,
          agent_id: agentId,
          ttl_seconds: ttlSeconds,
          env,
        })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        try {
          const checkoutRes = await requestTicketApi(
            conn,
            'POST',
            controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/checkout`),
            {
              ticket_id: ticketId,
              agent_id: agentId,
              agent: agentId,
              runner_id: 'cli-local',
              ttl_seconds: ttlSeconds,
              env,
            },
          )
          return okResult(TICKET_CLAIM_SPEC.id, checkoutRes)
        } catch (err) {
          if (!isUnmatchedRoute(err)) throw err
        }

        // Control Plane two-step context + global ticket_lease lock acquisition
        const context = await requestTicketApi<{
          ticket: Record<string, unknown>
          latest_handoff: HandoffPacket | null
          threads: unknown[]
          memories: unknown[]
        }>(conn, 'GET', controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/context`))

        const projectId = String(context.ticket?.project_id ?? ctx.project ?? '_platform')
        const lease = await requestTicketApi<GlobalLockLease>(
          conn,
          'POST',
          controlApiPath('/locks/acquire'),
          {
            lock_key: `ticket:${ticketId}`,
            kind: 'ticket_lease',
            project_id: projectId,
            env,
            holder_runner_id: 'cli-local',
            holder_agent_id: agentId,
            ticket_id: ticketId,
            ttl_seconds: ttlSeconds,
            force_takeover: false,
          },
        )
        return okResult(TICKET_CLAIM_SPEC.id, { lease, context })
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 5. ticket.handoff
  registry.register(
    TICKET_HANDOFF_SPEC,
    async (ctx) => {
      const fileData = loadJsonFileInput(ctx.cwd, getStringFlag(ctx.flags, 'file'))
      const ticketId =
        (
          getStringFlag(ctx.flags, 'id') ??
          ctx.positionals[0] ??
          (typeof fileData.ticket_id === 'string' ? fileData.ticket_id : undefined) ??
          ''
        ).trim() || requireEntityId(ctx, 'MISSING_TICKET_ID', 'ticket ID')
      const env = resolveRemoteEnv(ctx, 'production')

      const fromRole = (
        getStringFlag(ctx.flags, 'from-role') ??
        (typeof fileData.from_role === 'string' ? fileData.from_role : undefined) ??
        ''
      ).trim() || undefined
      const toRole = (
        getStringFlag(ctx.flags, 'to-role') ??
        (typeof fileData.to_role === 'string' ? fileData.to_role : undefined) ??
        ''
      ).trim() || undefined
      const agentId = (
        getStringFlag(ctx.flags, 'agent') ??
        (typeof fileData.agent === 'string' ? fileData.agent : undefined) ??
        fromRole ??
        'cli-agent'
      ).trim()
      const fencingToken = resolveTicketFencingToken(
        ctx.flags['fencing-token'] ?? fileData.fencing_token,
        ticketId,
      )
      const expectedVersion = parseOptionalInt(
        ctx.flags['expected-version'] ?? fileData.expected_version,
      )
      const summary = (
        getStringFlag(ctx.flags, 'summary') ??
        (typeof fileData.summary === 'string' ? fileData.summary : undefined) ??
        ''
      ).trim() || undefined
      const verdict = (
        getStringFlag(ctx.flags, 'verdict') ??
        (typeof fileData.verdict === 'string' ? fileData.verdict : undefined) ??
        ''
      ).trim() || undefined
      const nextActions = parseStringList(
        ctx.flags['next-actions'] ?? fileData.next_actions,
      )
      if (toRole && nextActions.length === 0) {
        nextActions.push(`Continue handoff as ${toRole}`)
      }
      const artifactRefs = parseStringList(
        ctx.flags['artifact-refs'] ?? fileData.artifact_refs ?? fileData.evidence_refs,
      )
      const completedSteps = parseStringList(fileData.completed_steps)
      if (summary && !completedSteps.includes(summary)) {
        completedSteps.push(summary)
      }
      const verifiedFacts = parseStringList(fileData.verified_facts)
      if (verdict && !verifiedFacts.some((f) => f.startsWith('verdict:'))) {
        verifiedFacts.push(`verdict:${verdict}`)
      }

      if (ctx.dryRun) {
        return okResult(TICKET_HANDOFF_SPEC.id, {
          dry_run: true,
          ticket_id: ticketId,
          env,
          agent: agentId,
          from_role: fromRole ?? null,
          to_role: toRole ?? null,
          summary: summary ?? null,
          verdict: verdict ?? null,
          next_actions: nextActions,
          artifact_refs: artifactRefs,
        })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        let threadSeq =
          typeof fileData.thread_seq === 'number' && Number.isFinite(fileData.thread_seq)
            ? Math.trunc(fileData.thread_seq)
            : expectedVersion !== undefined
              ? expectedVersion + 1
              : undefined
        if (threadSeq === undefined || threadSeq <= 0) {
          const shown = await requestTicketApi<{ ticket?: { thread_seq?: number } }>(
            conn,
            'GET',
            controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/context`),
          )
          const cur = Number(shown.ticket?.thread_seq ?? 0)
          threadSeq = (Number.isFinite(cur) ? Math.trunc(cur) : 0) + 1
        }

        const payload: Record<string, unknown> = {
          ...fileData,
          ticket_id: ticketId,
          thread_seq: threadSeq,
          from_agent:
            fileData.from_agent && typeof fileData.from_agent === 'object'
              ? fileData.from_agent
              : {
                  runner_id: 'cli-local',
                  agent_id: agentId,
                  model_profile_id: fromRole ?? 'cli-manual',
                },
          git_ref: typeof fileData.git_ref === 'string' ? fileData.git_ref : 'HEAD',
          base_commit: typeof fileData.base_commit === 'string' ? fileData.base_commit : 'local',
          verified_facts: verifiedFacts,
          completed_steps: completedSteps,
          dead_ends: parseStringList(fileData.dead_ends),
          next_actions: nextActions,
          open_blockers: parseStringList(fileData.open_blockers),
          evidence_refs: artifactRefs,
          artifact_refs: artifactRefs,
          ...(fromRole ? { from_role: fromRole } : {}),
          ...(toRole ? { to_role: toRole } : {}),
          agent: agentId,
          ...(fencingToken !== undefined ? { fencing_token: fencingToken } : {}),
          ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
          ...(summary ? { summary } : {}),
          ...(verdict ? { verdict } : {}),
        }

        const data = await requestTicketApi(
          conn,
          'POST',
          controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/handoffs`),
          payload,
        )
        return okResult(TICKET_HANDOFF_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 6. ticket.comment
  registry.register(
    TICKET_COMMENT_SPEC,
    async (ctx) => {
      const ticketId = requireEntityId(ctx, 'MISSING_TICKET_ID', 'ticket ID')
      const rawEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production'
      const body = (getStringFlag(ctx.flags, 'body') ?? getStringFlag(ctx.flags, 'message') ?? '').trim()
      if (!body) {
        throw new CliExecutionError({
          code: 'MISSING_BODY',
          category: 'args',
          reason: 'Required --body "<comment text>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const explicitAuthor = getStringFlag(ctx.flags, 'author')?.trim()
      const author = explicitAuthor || 'cli-user'
      const rawKind = getStringFlag(ctx.flags, 'author-kind')?.trim()
      const authorRole: 'human' | 'agent' | 'system' =
        rawKind === 'agent' || rawKind === 'system' || rawKind === 'human'
          ? rawKind
          : explicitAuthor
            ? 'agent'
            : 'human'

      const fencingToken = resolveTicketFencingToken(ctx.flags['fencing-token'], ticketId)
      const payload = {
        author_id: author,
        author,
        author_role: authorRole,
        author_kind: authorRole,
        body,
        ...(fencingToken !== undefined ? { fencing_token: fencingToken } : {}),
      }

      if (rawEnv === 'local') {
        const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
        const tickets = loadLocalTicketsFromDir(dir)
        const idx = tickets.findIndex((t) => t.ticket_id === ticketId)
        if (idx < 0) {
          throw new CliExecutionError({
            code: 'TICKET_NOT_FOUND',
            category: 'args',
            reason: `Local ticket "${ticketId}" not found in ${resolveTicketsFilePath(dir)}.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }

        const existingTicket = tickets[idx]!
        const existingThreads = Array.isArray(existingTicket.threads) ? existingTicket.threads : []
        const currentSeq = Number.isFinite(existingTicket.thread_seq)
          ? Math.trunc(existingTicket.thread_seq)
          : 0
        const nextSeq = Math.max(currentSeq, existingThreads.length) + 1
        const now = new Date().toISOString()
        const comment: LocalTicketComment = {
          comment_id: `cmt-${randomBytes(4).toString('hex')}`,
          thread_seq: nextSeq,
          ...payload,
          created_at: now,
        }
        const nextThreads = [...existingThreads, comment]
        const updated: LocalTicketRecord = {
          ...existingTicket,
          threads: nextThreads,
          thread_seq: nextSeq,
          updated_at: now,
        }
        tickets[idx] = updated
        const filePath = ctx.dryRun ? resolveTicketsFilePath(dir) : saveLocalTicketsToDir(dir, tickets)

        return okResult(TICKET_COMMENT_SPEC.id, {
          ok: true,
          source: 'local_state',
          file: filePath,
          dry_run: ctx.dryRun,
          env: 'local',
          ticket_id: ticketId,
          comment_id: comment.comment_id,
          thread_seq: nextSeq,
          ...payload,
          comment,
          threads: nextThreads,
          ticket: updated,
        })
      }

      const env: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'
      if (ctx.dryRun) {
        return okResult(TICKET_COMMENT_SPEC.id, {
          dry_run: true,
          ticket_id: ticketId,
          env,
          ...payload,
        })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        const data = await requestTicketApi(
          conn,
          'POST',
          controlApiPath(`/tickets/${encodeURIComponent(ticketId)}/comments`),
          payload,
        )
        return okResult(TICKET_COMMENT_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 7. ticket.close
  registry.register(
    TICKET_CLOSE_SPEC,
    async (ctx) => {
      const targetId = requireEntityId(ctx, 'MISSING_TICKET_ID', 'ticket or action-center ID')
      const rawEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production'
      const rawReasonInput = (getStringFlag(ctx.flags, 'reason') ?? getStringFlag(ctx.flags, 'resolution') ?? 'fixed').trim()
      const rawReason = normalizeCloseReasonAlias(rawReasonInput)
      const reason = assertEnumValue(
        'reason',
        rawReason,
        CLOSE_REASONS,
        'INVALID_CLOSE_REASON',
        `Use --reason fixed (or one of: ${CLOSE_REASONS.join(', ')}) and pass free-text explanations via --note <text>, e.g.: --reason fixed --note ${JSON.stringify(rawReasonInput || 'details')}`,
      )
      const note = (getStringFlag(ctx.flags, 'note') ?? getStringFlag(ctx.flags, 'summary'))?.trim()
      const author = getStringFlag(ctx.flags, 'author')?.trim()
      const humanTakeover = getBooleanFlag(ctx.flags, 'human-takeover')
      const fencingToken = resolveTicketFencingToken(ctx.flags['fencing-token'], targetId)
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')

      if (rawEnv === 'local') {
        const tickets = loadLocalTicketsFromDir(dir)
        const idx = tickets.findIndex((t) => t.ticket_id === targetId)
        if (idx < 0) {
          throw new CliExecutionError({
            code: 'TICKET_NOT_FOUND',
            category: 'args',
            reason: `Local ticket "${targetId}" not found in ${resolveTicketsFilePath(dir)}.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
        const closedStatus =
          reason === 'dismissed' || reason === 'wontfix' || reason === 'duplicate'
            ? 'rejected'
            : 'done'
        const updated: LocalTicketRecord = {
          ...tickets[idx],
          status: closedStatus,
          close_reason: reason,
          ...(note ? { close_note: note } : {}),
          ...(author ? { closed_by: author } : {}),
          updated_at: new Date().toISOString(),
        }
        tickets[idx] = updated
        const filePath = ctx.dryRun ? resolveTicketsFilePath(dir) : saveLocalTicketsToDir(dir, tickets)
        return okResult(TICKET_CLOSE_SPEC.id, {
          source: 'local_state',
          file: filePath,
          dry_run: ctx.dryRun,
          ...updated,
          ticket: updated,
        })
      }

      const env: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'
      const isActionItem =
        targetId.startsWith('act_') ||
        targetId.startsWith('act-') ||
        (reason === 'dismissed' && (targetId.startsWith('ai_') || targetId.startsWith('action_')))

      if (ctx.dryRun) {
        return okResult(TICKET_CLOSE_SPEC.id, {
          dry_run: true,
          id: targetId,
          target_kind: isActionItem ? 'action_item' : 'ticket',
          env,
          reason,
          ...(note ? { note } : {}),
          ...(author ? { author } : {}),
          ...(fencingToken !== undefined ? { fencing_token: fencingToken } : {}),
        })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        if (isActionItem) {
          const dismissPayload: Record<string, unknown> = {
            item_id: targetId,
            status: reason === 'fixed' ? 'resolved' : 'dismissed',
            reason,
            ...(note ? { note } : {}),
            ...(author ? { author, actor: author } : {}),
          }
          const data = await requestTicketApi(
            conn,
            'POST',
            controlApiPath(`/action-center/${encodeURIComponent(targetId)}/dismiss`),
            dismissPayload,
          )
          return okResult(TICKET_CLOSE_SPEC.id, data)
        }

        const nextStatus =
          reason === 'dismissed' || reason === 'wontfix' || reason === 'duplicate'
            ? 'rejected'
            : 'done'
        const closePayload: Record<string, unknown> = {
          status: nextStatus,
          reason,
          ...(note ? { note } : {}),
          ...(author ? { author } : {}),
          ...(humanTakeover
            ? { human_takeover: true, author_role: 'human', caller_role: 'human' }
            : {}),
          ...(fencingToken !== undefined ? { fencing_token: fencingToken } : {}),
        }

        let data: unknown
        try {
          data = await requestTicketApi(
            conn,
            'PATCH',
            controlApiPath(`/tickets/${encodeURIComponent(targetId)}`),
            closePayload,
          )
        } catch (err) {
          if (isUnmatchedRoute(err)) {
            data = await requestTicketApi(
              conn,
              'POST',
              controlApiPath(`/tickets/${encodeURIComponent(targetId)}/close`),
              closePayload,
            )
          } else {
            throw err
          }
        }

        const dataObj =
          data && typeof data === 'object' && !Array.isArray(data)
            ? (data as Record<string, unknown>)
            : null
        const nestedTicket =
          dataObj?.ticket && typeof dataObj.ticket === 'object' && !Array.isArray(dataObj.ticket)
            ? (dataObj.ticket as Record<string, unknown>)
            : null
        const explicitNoteNotPersisted =
          dataObj?.note_persisted === false ||
          dataObj?.note_recorded === false ||
          dataObj?.comment_recorded === false
        const returnedThreadSeq =
          typeof dataObj?.thread_seq === 'number'
            ? dataObj.thread_seq
            : typeof nestedTicket?.thread_seq === 'number'
              ? nestedTicket.thread_seq
              : undefined
        const alreadyRecordedComment = Boolean(
          note &&
            dataObj &&
            !explicitNoteNotPersisted &&
            (dataObj.note_persisted === true ||
              dataObj.note_recorded === true ||
              dataObj.comment_recorded === true ||
              dataObj.comment_id ||
              dataObj.comment ||
              dataObj.thread_entry ||
              (typeof returnedThreadSeq === 'number' && returnedThreadSeq > 0) ||
              (Array.isArray(dataObj.threads) &&
                dataObj.threads.some(
                  (t) =>
                    t &&
                    typeof t === 'object' &&
                    String((t as Record<string, unknown>).body ?? '').includes(note),
                ))),
        )

        let noteRecorded = alreadyRecordedComment
        let commentResult: unknown = undefined
        if (note && !alreadyRecordedComment) {
          const commentAuthor = author || 'cli-user'
          const commentRole: 'human' | 'agent' = author ? 'agent' : 'human'
          try {
            commentResult = await requestTicketApi(
              conn,
              'POST',
              controlApiPath(`/tickets/${encodeURIComponent(targetId)}/comments`),
              {
                author_id: commentAuthor,
                author: commentAuthor,
                author_role: commentRole,
                author_kind: commentRole,
                body: note,
              },
            )
            noteRecorded = true
          } catch {
            // Best-effort: never fail ticket close if the comment endpoint is unavailable
          }
        }

        const result = dataObj
          ? {
              ...dataObj,
              ...(note
                ? {
                    note: dataObj.note ?? note,
                    note_recorded: noteRecorded,
                  }
                : {}),
              ...(author ? { author: dataObj.author ?? author } : {}),
              ...(commentResult !== undefined ? { comment: commentResult } : {}),
            }
          : data
        return okResult(TICKET_CLOSE_SPEC.id, result)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 8. ticket.reopen
  registry.register(
    TICKET_REOPEN_SPEC,
    async (ctx) => {
      const ticketId = requireEntityId(ctx, 'MISSING_TICKET_ID', 'ticket ID')
      const rawEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production'
      const author = getStringFlag(ctx.flags, 'author')?.trim()
      const reason = getStringFlag(ctx.flags, 'reason')?.trim()
      const fencingToken = resolveTicketFencingToken(ctx.flags['fencing-token'], ticketId)

      if (rawEnv === 'local') {
        const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
        const tickets = loadLocalTicketsFromDir(dir)
        const idx = tickets.findIndex((t) => t.ticket_id === ticketId)
        if (idx < 0) {
          throw new CliExecutionError({
            code: 'TICKET_NOT_FOUND',
            category: 'args',
            reason: `Local ticket "${ticketId}" not found in ${resolveTicketsFilePath(dir)}.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
        const existing = tickets[idx]!
        const existingThreads = Array.isArray(existing.threads) ? existing.threads : []
        const currentSeq = Number.isFinite(existing.thread_seq) ? Math.trunc(existing.thread_seq) : 0
        const nextSeq = Math.max(currentSeq, existingThreads.length) + 1
        const now = new Date().toISOString()
        const commentAuthor = author || 'cli-user'
        const commentRole: 'human' | 'agent' = author ? 'agent' : 'human'
        const threadEntry: LocalTicketComment = {
          comment_id: `cmt-${randomBytes(4).toString('hex')}`,
          thread_seq: nextSeq,
          author_id: commentAuthor,
          author: commentAuthor,
          author_role: commentRole,
          author_kind: commentRole,
          body: reason ? `[reopened] ${reason}` : '[reopened]',
          created_at: now,
        }
        const updated: LocalTicketRecord = {
          ...existing,
          status: 'reopened',
          threads: [...existingThreads, threadEntry],
          thread_seq: nextSeq,
          updated_at: now,
        }
        tickets[idx] = updated
        const filePath = ctx.dryRun ? resolveTicketsFilePath(dir) : saveLocalTicketsToDir(dir, tickets)
        return okResult(TICKET_REOPEN_SPEC.id, {
          source: 'local_state',
          file: filePath,
          dry_run: ctx.dryRun,
          ...updated,
          ...(reason ? { reason } : {}),
          ticket: updated,
        })
      }

      const env: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'
      const payload: Record<string, unknown> = {
        status: 'reopened',
        ...(author ? { author } : {}),
        ...(reason ? { reason } : {}),
        ...(fencingToken !== undefined ? { fencing_token: fencingToken } : {}),
      }

      if (ctx.dryRun) {
        return okResult(TICKET_REOPEN_SPEC.id, {
          dry_run: true,
          ticket_id: ticketId,
          env,
          ...payload,
        })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        const data = await requestTicketApi(
          conn,
          'PATCH',
          controlApiPath(`/tickets/${encodeURIComponent(ticketId)}`),
          payload,
        )
        return okResult(TICKET_REOPEN_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 8b. ticket.update
  registry.register(
    TICKET_UPDATE_SPEC,
    async (ctx) => {
      const ticketId = requireEntityId(ctx, 'MISSING_TICKET_ID', 'ticket ID')
      const rawEnv = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production'
      const rawStatus = getStringFlag(ctx.flags, 'status')?.trim()
      const status = rawStatus
        ? assertEnumValue('status', rawStatus, TICKET_STATUSES, 'INVALID_TICKET_STATUS')
        : undefined
      const note = getStringFlag(ctx.flags, 'note')?.trim() || undefined
      const reason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined
      const assignee = getStringFlag(ctx.flags, 'assignee')?.trim() || undefined
      const rawPriority = getStringFlag(ctx.flags, 'priority')?.trim()
      const priority = rawPriority
        ? assertEnumValue('priority', rawPriority, PRIORITIES, 'INVALID_PRIORITY')
        : undefined
      const humanTakeover = getBooleanFlag(ctx.flags, 'human-takeover')
      const fencingToken = resolveTicketFencingToken(ctx.flags['fencing-token'], ticketId)

      if (!status && !note && !reason && !assignee && !priority) {
        throw new CliExecutionError({
          code: 'MISSING_UPDATE_FIELDS',
          category: 'args',
          reason:
            'At least one mutable field (--status, --note, --reason, --assignee, or --priority) is required.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (rawEnv === 'local') {
        const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? ctx.projectDir ?? '.')
        const tickets = loadLocalTicketsFromDir(dir)
        const idx = tickets.findIndex((t) => t.ticket_id === ticketId)
        if (idx < 0) {
          throw new CliExecutionError({
            code: 'TICKET_NOT_FOUND',
            category: 'args',
            reason: `Local ticket "${ticketId}" not found in ${resolveTicketsFilePath(dir)}.`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          })
        }
        const existing = tickets[idx]!
        const now = new Date().toISOString()
        const existingThreads = Array.isArray(existing.threads) ? existing.threads : []
        const currentSeq = Number.isFinite(existing.thread_seq) ? Math.trunc(existing.thread_seq) : 0
        let nextThreads = existingThreads
        let nextSeq = currentSeq
        if (note || reason) {
          nextSeq = Math.max(currentSeq, existingThreads.length) + 1
          const parts = [
            ...(status ? [`[status:${status}]`] : []),
            ...(reason ? [`reason=${reason}`] : []),
            ...(note ? [note] : []),
          ]
          const threadEntry: LocalTicketComment = {
            comment_id: `cmt-${randomBytes(4).toString('hex')}`,
            thread_seq: nextSeq,
            author_id: 'cli-user',
            author: 'cli-user',
            author_role: 'human',
            author_kind: 'human',
            body: parts.join(' '),
            created_at: now,
          }
          nextThreads = [...existingThreads, threadEntry]
        }
        const updated: LocalTicketRecord = {
          ...existing,
          ...(status ? { status } : {}),
          ...(priority ? { priority } : {}),
          ...(assignee ? { assignee_agent_id: assignee } : {}),
          ...(reason ? { close_reason: reason } : {}),
          ...(note ? { close_note: note } : {}),
          ...(nextThreads !== existingThreads ? { threads: nextThreads, thread_seq: nextSeq } : {}),
          updated_at: now,
        }
        tickets[idx] = updated
        const filePath = ctx.dryRun ? resolveTicketsFilePath(dir) : saveLocalTicketsToDir(dir, tickets)
        return okResult(TICKET_UPDATE_SPEC.id, {
          source: 'local_state',
          file: filePath,
          dry_run: ctx.dryRun,
          ...updated,
          ...(note ? { note } : {}),
          ...(reason ? { reason } : {}),
          ticket: updated,
        })
      }

      assertRemoteStatusSupported(status, rawEnv)
      const env: 'sandbox' | 'production' = rawEnv === 'sandbox' ? 'sandbox' : 'production'
      const path = controlApiPath(`/tickets/${encodeURIComponent(ticketId)}`)
      const payload: Record<string, unknown> = {
        ...(status ? { status } : {}),
        ...(note ? { note } : {}),
        ...(reason ? { reason } : {}),
        ...(assignee ? { assignee_agent_id: assignee } : {}),
        ...(priority ? { priority } : {}),
        ...(humanTakeover
          ? { human_takeover: true, author_role: 'human', caller_role: 'human' }
          : {}),
        ...(fencingToken !== undefined ? { fencing_token: fencingToken } : {}),
      }

      if (ctx.dryRun) {
        return okResult(TICKET_UPDATE_SPEC.id, {
          dry_run: true,
          ticket_id: ticketId,
          env,
          method: 'PATCH',
          path,
          payload,
        })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        const data = await requestTicketApi(conn, 'PATCH', path, payload)
        return okResult(TICKET_UPDATE_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 9. ticket.memory.search
  registry.register(
    TICKET_MEMORY_SEARCH_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const query = (getStringFlag(ctx.flags, 'query') ?? ctx.positionals.join(' ')).trim() || undefined
      const rawScope = getStringFlag(ctx.flags, 'scope')?.trim()
      const scope = rawScope
        ? assertEnumValue('scope', rawScope, MEMORY_SCOPES, 'INVALID_MEMORY_SCOPE')
        : undefined
      const appId = scope === 'platform' ? undefined : (getStringFlag(ctx.flags, 'project') ?? ctx.project)?.trim() || undefined
      const ticketId = getStringFlag(ctx.flags, 'ticket')?.trim()
      const rawStatus = getStringFlag(ctx.flags, 'status')?.trim()
      const status = rawStatus
        ? assertEnumValue('status', rawStatus, MEMORY_STATUSES, 'INVALID_MEMORY_STATUS')
        : undefined
      const limit = parseOptionalInt(ctx.flags.limit)
      const conn = resolveTicketConnection(ctx, env)!

      try {
        const qs = new URLSearchParams()
        if (query) {
          qs.set('query', query)
          qs.set('symptom', query)
        }
        if (scope) qs.set('scope', scope)
        if (appId) qs.set('project_id', appId)
        if (ticketId) qs.set('ticket_id', ticketId)
        if (status) qs.set('status', status)
        if (limit !== undefined && limit > 0) qs.set('limit', String(limit))
        const suffix = qs.toString() ? `?${qs.toString()}` : ''

        const data = await requestTicketApi<{ memories?: unknown[] }>(
          conn,
          'GET',
          controlApiPath(`/memories${suffix}`),
        )
        if (limit !== undefined && limit > 0 && Array.isArray(data.memories)) {
          return okResult(TICKET_MEMORY_SEARCH_SPEC.id, {
            ...data,
            memories: data.memories.slice(0, limit),
          })
        }
        return okResult(TICKET_MEMORY_SEARCH_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 10. ticket.memory.add
  registry.register(
    TICKET_MEMORY_ADD_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const content = (getStringFlag(ctx.flags, 'content') ?? '').trim()
      if (!content) {
        throw new CliExecutionError({
          code: 'MISSING_CONTENT',
          category: 'args',
          reason: 'Required --content "<durable memory lesson>" is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const key = getStringFlag(ctx.flags, 'key')?.trim()
      const appId = (getStringFlag(ctx.flags, 'project') ?? ctx.project)?.trim() || undefined
      const ticketId = (getStringFlag(ctx.flags, 'ticket') ?? 'TK-MANUAL').trim()
      const scope = assertEnumValue(
        'scope',
        getStringFlag(ctx.flags, 'scope')?.trim() || (appId ? 'project' : 'platform'),
        MEMORY_SCOPES,
        'INVALID_MEMORY_SCOPE',
      )
      const author = getStringFlag(ctx.flags, 'author')?.trim()
      const confidence = parseOptionalFloat(ctx.flags.confidence)
      const parsedEvidence = parseStringList(ctx.flags['evidence-refs'])
      const evidenceRefs = parsedEvidence.length > 0 ? parsedEvidence : ['cli:manual']

      const payload: Record<string, unknown> = {
        scope,
        ...(scope !== 'platform' && appId ? { project_id: appId, app_id: appId } : {}),
        ticket_id: ticketId,
        ...(key ? { key } : {}),
        symptoms: key ? [key] : ['general'],
        summary: content,
        content,
        evidence_refs: evidenceRefs,
        effective_version: '1.0.0',
        ...(author ? { author } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
      }

      if (ctx.dryRun) {
        return okResult(TICKET_MEMORY_ADD_SPEC.id, { dry_run: true, env, payload })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        const data = await requestTicketApi(conn, 'POST', controlApiPath('/memories'), payload)
        return okResult(TICKET_MEMORY_ADD_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 11. ticket.memory.deprecate
  registry.register(
    TICKET_MEMORY_DEPRECATE_SPEC,
    async (ctx) => {
      const memoryId = requireEntityId(ctx, 'MISSING_MEMORY_ID', 'memory ID')
      const env = resolveRemoteEnv(ctx, 'production')
      const supersededBy = getStringFlag(ctx.flags, 'superseded-by')?.trim()
      const status = supersededBy ? 'superseded' : 'deprecated'

      const payload: Record<string, unknown> = {
        status,
        ...(supersededBy ? { superseded_by: supersededBy } : {}),
      }

      if (ctx.dryRun) {
        return okResult(TICKET_MEMORY_DEPRECATE_SPEC.id, {
          dry_run: true,
          memory_id: memoryId,
          env,
          ...payload,
        })
      }

      const conn = resolveTicketConnection(ctx, env)!
      try {
        const data = await requestTicketApi(
          conn,
          'PATCH',
          controlApiPath(`/memories/${encodeURIComponent(memoryId)}`),
          payload,
        )
        return okResult(TICKET_MEMORY_DEPRECATE_SPEC.id, data)
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 12. ops.loops (read-only Control Plane LoopLogs query)
  registry.register(
    OPS_LOOPS_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const projectId = (getStringFlag(ctx.flags, 'project') ?? getStringFlag(ctx.flags, 'app'))?.trim() || undefined
      const loopId = normalizeLoopIdFilter(getStringFlag(ctx.flags, 'loop-id'))
      const failuresOnly = getBooleanFlag(ctx.flags, 'failures')
      const limitRaw = Number(getStringFlag(ctx.flags, 'limit') ?? '50')
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 50

      const conn = resolveTicketConnection(ctx, env)!
      const query = new URLSearchParams()
      if (projectId) query.set('project_id', projectId)
      query.set('env', env)
      if (loopId) query.set('loop_id', loopId)
      if (failuresOnly) query.set('outcome', 'failed')
      query.set('limit', String(limit))

      try {
        const raw = await requestTicketApi<Record<string, unknown> | unknown[]>(
          conn,
          'GET',
          `${controlApiPath('/loop-logs')}?${query.toString()}`,
        )
        const rawList = Array.isArray(raw)
          ? raw
          : Array.isArray(raw.logs)
            ? raw.logs
            : Array.isArray(raw.entries)
              ? raw.entries
              : Array.isArray(raw.data)
                ? raw.data
                : []
        let entries = rawList.filter(
          (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
        )
        if (loopId) {
          entries = entries.filter(
            (e) => normalizeLoopIdFilter(String(e.loop_id ?? '')) === loopId,
          )
        }

        if (failuresOnly) {
          entries = entries.filter((e) => {
            const outcome = String(e.outcome ?? '').toLowerCase()
            const code = e.failure_code
            return outcome === 'failed' || outcome === 'blocked' || (typeof code === 'string' && code.length > 0)
          })
        }

        const matchedCount = entries.length
        const sliced = entries.slice(0, limit)

        let failureSummary:
          | {
              total_failures: number
              matched_failures?: number
              returned_count?: number
              by_failure_code: Array<{ code: string; count: number }>
            }
          | undefined
        if (failuresOnly) {
          const counts = new Map<string, number>()
          for (const e of sliced) {
            const code = typeof e.failure_code === 'string' && e.failure_code.trim() ? e.failure_code.trim() : 'UNKNOWN'
            counts.set(code, (counts.get(code) ?? 0) + 1)
          }
          failureSummary = {
            total_failures: sliced.length,
            ...(matchedCount > sliced.length
              ? { matched_failures: matchedCount, returned_count: sliced.length }
              : {}),
            by_failure_code: Array.from(counts.entries())
              .map(([code, count]) => ({ code, count }))
              .sort((a, b) => b.count - a.count),
          }
        }
        return okResult(
          OPS_LOOPS_SPEC.id,
          {
            source: 'control_plane_loop_logs',
            env,
            ...(projectId ? { project_id: projectId } : {}),
            ...(loopId ? { loop_id: loopId } : {}),
            failures_only: failuresOnly,
            count: sliced.length,
            entries: sliced,
            ...(failureSummary ? { failure_summary: failureSummary } : {}),
          },
          { jsonlItems: sliced },
        )
      } catch (err) {
        wrapTicketError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )
}
