import { hostname } from 'node:os'
import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag, type FlagValue } from '../../core/argv.js'
import { authRequiredError } from '../../core/auth-required.js'
import {
  attachIdempotentRequestHeaders,
  formatConsoleHttpErrorReason,
  formatPlanOrCreditGateError,
  isRetryableHttp5xxResponse,
  redactConsoleErrorBody,
  resolveConsoleConnection,
  resolveConsoleErrorRetryable,
  resolveWriteRetryDelaysMs,
} from '../../core/console-client.js'
import { CLI_VERSION } from '../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../core/context-store.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../core/registry.js'
import { createConsoleAuthHttpError } from '../../core/console-client.js'

const AGENT_STATUSES = ['online', 'draining', 'paused', 'offline'] as const
const CATEGORY_MODES = ['research_analysis', 'scoped_repair', 'read_only_diagnose', 'remote_api_ops'] as const
const DISPATCH_COMPLETE_STATUSES = ['running', 'completed', 'failed', 'blocked', 'canceled'] as const
const INTAKE_SOURCES = ['feishu', 'console', 'cli', 'api'] as const

type ControlEnv = 'sandbox' | 'production'

interface ControlPlaneConnection {
  baseUrl: string
  token: string
  env: ControlEnv
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}

class ClusterHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly path: string,
    public readonly env: ControlEnv,
    public readonly baseUrl?: string,
  ) {
    super(formatConsoleHttpErrorReason(path, status, body))
    this.name = 'ClusterHttpError'
  }
}

function resolveRemoteEnv(
  ctx: CommandContext,
  fallback: ControlEnv = 'production',
): ControlEnv {
  const raw = (getStringFlag(ctx.flags, 'env') ?? ctx.env ?? '').trim().toLowerCase()
  if (raw === 'sandbox') return 'sandbox'
  if (raw === 'production') return 'production'
  return fallback
}

function resolveClusterConnection(
  ctx: CommandContext,
  env: ControlEnv,
): ControlPlaneConnection {
  const consoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ??
    getStringFlag(ctx.flags, 'console_env')?.trim()
  const consoleEnv: ControlEnv | undefined =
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
  const effectiveEnv: ControlEnv = consoleEnv ?? (conn.env === 'sandbox' ? 'sandbox' : env)

  if (!baseUrl) {
    throw authRequiredError({
      env: effectiveEnv,
      legacyCode: 'MISSING_CONTROL_URL',
      missing: token ? ['url'] : ['url', 'token'],
    })
  }

  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, { allowInsecureHttp })

  if (!token) {
    throw authRequiredError({
      env: effectiveEnv,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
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

async function requestClusterApi<T = Record<string, unknown>>(
  conn: ControlPlaneConnection,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const safeBaseUrl = assertSecureConsoleUrl(conn.baseUrl, {
    allowInsecureHttp: conn.allowInsecureHttp,
  })
  if (!conn.token || !conn.token.trim()) {
    throw authRequiredError({
      env: conn.env,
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
  const isRead = method === 'GET'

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
      throw new ClusterHttpError(res.status, data, path, conn.env, safeBaseUrl)
    }
    return data as T
  }
}

function wrapClusterError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  if (err instanceof ClusterHttpError) {
    const gateError = formatPlanOrCreditGateError({
      status: err.status,
      body: err.body,
      consoleUrl: err.baseUrl,
      endpoint: err.path,
      env: err.env,
    })
    if (gateError) {
      throw gateError
    }
    if (err.status === 401 || err.status === 403) {
      throw createConsoleAuthHttpError({
        status: err.status,
        env: err.env,
        endpoint: err.path,
        body: err.body,
        consoleUrl: err.baseUrl,
      })
    }
    const exitCode =
      err.status === 409 ? EXIT_CODES.CONTRACT_CONFLICT : EXIT_CODES.EXECUTION_FAILED
    throw new CliExecutionError({
      code: `HTTP_${err.status}`,
      category: 'dashboard_api',
      reason: err.message,
      exitCode,
      retryable: resolveConsoleErrorRetryable(err.status, err.body),
      data: redactConsoleErrorBody(err.body),
    })
  }
  throw new CliExecutionError({
    code: 'CLUSTER_EXECUTION_FAILED',
    category: 'execution',
    reason: err instanceof Error ? err.message : String(err),
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

function parseStringList(val: FlagValue | undefined): string[] {
  if (val === undefined || val === '' || typeof val === 'boolean') return []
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
      // fall through to comma split
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseOptionalInt(val: FlagValue | undefined): number | undefined {
  if (val === undefined || val === '' || typeof val === 'boolean') return undefined
  const raw = Array.isArray(val) ? val[val.length - 1] : val
  const n = Number.parseInt(String(raw).trim(), 10)
  return Number.isFinite(n) ? n : undefined
}

function parseOptionalBoolean(val: FlagValue | undefined): boolean | undefined {
  if (val === undefined) return undefined
  if (typeof val === 'boolean') return val
  const raw = Array.isArray(val) ? val[val.length - 1] : val
  if (typeof raw === 'string') {
    const lowered = raw.trim().toLowerCase()
    if (lowered === 'true' || lowered === '1') return true
    if (lowered === 'false' || lowered === '0') return false
  }
  return undefined
}

function requireAgentId(ctx: CommandContext): string {
  const id = (
    getStringFlag(ctx.flags, 'id') ??
    getStringFlag(ctx.flags, 'agent-id') ??
    ctx.positionals[0] ??
    ''
  ).trim()
  if (!id) {
    throw new CliExecutionError({
      code: 'MISSING_AGENT_ID',
      category: 'args',
      reason: 'Required agent ID (<agent_id> or --id <agent_id>) is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return id
}

// ============================================================================
// 12 Agent Cluster CommandSpecs under `ops cluster`
// ============================================================================

const CLUSTER_STATUS_SPEC: CommandSpec = {
  id: 'ops.cluster.status',
  path: ['ops', 'cluster', 'status'],
  summary:
    'Inspect Agent Cluster overview including KPIs, registered agents, task categories, recent dispatches, and lifecycle stages',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'all-envs': {
        type: 'boolean',
        default: false,
        description: 'Inspect cluster overview across all environments without env filter',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      kpis: { type: 'object' },
      agents: { type: 'array' },
      categories: { type: 'array' },
      recent_dispatches: { type: 'array' },
      lifecycle_stages: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking Agent Cluster health, registered workers, category routing rules, and dispatch activity'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster status --json',
    'aisaaskit ops cluster status --env sandbox --json',
  ],
}

const CLUSTER_REGISTER_SPEC: CommandSpec = {
  id: 'ops.cluster.register',
  path: ['ops', 'cluster', 'register'],
  summary: 'Register or update an agent worker in the Control Plane Agent Cluster',
  inputSchema: {
    type: 'object',
    properties: {
      'agent-id': { type: 'string', description: 'Unique agent identifier (required)' },
      runner: { type: 'string', description: 'Host or runner identifier (default: OS hostname)' },
      role: {
        type: 'string',
        description: 'Agent role (e.g. researcher, coder, debugger, triage, growth, architect, ops)',
      },
      model: { type: 'string', description: 'Model profile identifier (e.g. gemini-carbon-high)' },
      'display-name': { type: 'string', description: 'Human-readable display name for the agent' },
      categories: {
        type: 'string',
        description: 'Comma-separated task categories supported by this agent (e.g. idea,research,competitor_research)',
      },
      skills: {
        type: 'string',
        description: 'Comma-separated skill IDs available to this agent',
      },
      'max-concurrency': {
        type: 'integer',
        minimum: 1,
        default: 1,
        description: 'Maximum concurrent tasks (default: 1)',
      },
      priority: {
        type: 'integer',
        default: 100,
        description: 'Scheduling priority weight (default: 100)',
      },
      status: {
        type: 'string',
        enum: [...AGENT_STATUSES],
        default: 'online',
        description: 'Initial agent status (online|draining|paused|offline)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
    required: ['agent-id', 'role', 'model'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      agent: { type: 'object' },
      agent_id: { type: 'string' },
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
  useWhen: ['Registering a new worker agent or updating its role, model profile, categories, or concurrency'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster register --agent-id coder-01 --role coder --model gemini-carbon-high --categories bug,feature --max-concurrency 2 --env production --json',
    'aisaaskit ops cluster register --agent-id researcher-01 --role researcher --model gemini-neon-high --categories idea,research --dry-run --json',
  ],
}

const CLUSTER_PAUSE_SPEC: CommandSpec = {
  id: 'ops.cluster.pause',
  path: ['ops', 'cluster', 'pause'],
  summary: 'Pause a registered cluster agent so it stops receiving new dispatches',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Agent ID (can also be passed as positional <agent_id>)' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      agent_id: { type: 'string' },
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
  useWhen: ['Temporarily pausing an agent worker during maintenance, quota exhaustion, or debugging'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster pause coder-01 --env production --json',
    'aisaaskit ops cluster pause --id coder-01 --dry-run --json',
  ],
}

const CLUSTER_RESUME_SPEC: CommandSpec = {
  id: 'ops.cluster.resume',
  path: ['ops', 'cluster', 'resume'],
  summary: 'Resume a paused or draining cluster agent back to online status',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Agent ID (can also be passed as positional <agent_id>)' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      agent_id: { type: 'string' },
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
  useWhen: ['Bringing a paused cluster agent back online to accept ticket dispatches'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster resume coder-01 --env production --json',
    'aisaaskit ops cluster resume --id coder-01 --dry-run --json',
  ],
}

const CLUSTER_REMOVE_SPEC: CommandSpec = {
  id: 'ops.cluster.remove',
  path: ['ops', 'cluster', 'remove'],
  summary: 'Remove a registered agent from the Control Plane Agent Cluster',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Agent ID (can also be passed as positional <agent_id>)' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      deleted: { type: 'boolean' },
      agent_id: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'destructive' },
  auth: 'required',
  risk: 'high',
  permissions: ['dashboard.write'],
  confirmation: 'required',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Decommissioning a retired or stale worker agent from the cluster registry'],
  avoidWhen: ['Temporarily pausing an agent (use `ops cluster pause` instead)'],
  examples: [
    'aisaaskit ops cluster remove coder-01 --env production --json',
    'aisaaskit ops cluster remove --id coder-01 --dry-run --json',
  ],
}

const CLUSTER_CATEGORY_LIST_SPEC: CommandSpec = {
  id: 'ops.cluster.category.list',
  path: ['ops', 'cluster', 'category', 'list'],
  summary: 'List configured Task Category to Skill routing mappings in the Agent Cluster',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      categories: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting how ticket categories map to skills, execution modes, preferred roles, and model profiles'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster category list --json',
    'aisaaskit ops cluster category list --env sandbox --json',
  ],
}

const CLUSTER_CATEGORY_SET_SPEC: CommandSpec = {
  id: 'ops.cluster.category.set',
  path: ['ops', 'cluster', 'category', 'set'],
  summary: 'Create or update a Task Category to Skill routing rule in the Agent Cluster',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Category key (can also be passed as positional <key>)' },
      skill: { type: 'string', description: 'Target skill_id to execute for this category (required)' },
      label: { type: 'string', description: 'Display label for the category' },
      emoji: { type: 'string', description: 'Optional emoji icon for UI display' },
      description: { type: 'string', description: 'Category description and routing guidance' },
      mode: {
        type: 'string',
        enum: [...CATEGORY_MODES],
        description: 'Execution mode (research_analysis|scoped_repair|read_only_diagnose|remote_api_ops)',
      },
      roles: {
        type: 'string',
        description: 'Comma-separated preferred agent roles (e.g. researcher,growth)',
      },
      model: {
        type: 'string',
        description: 'Preferred model profile ID (preferred_model_profile)',
      },
      'auto-close': {
        type: 'boolean',
        description: 'Whether completed tasks in this category auto-close (true|false)',
      },
      'require-review': {
        type: 'boolean',
        description: 'Whether completed tasks require human review before closing (true|false)',
      },
      prompt: {
        type: 'string',
        description: 'Custom skill_prompt instructions appended when dispatching this category',
      },
      enabled: {
        type: 'boolean',
        description: 'Enable or disable automatic dispatch for this category (true|false)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
    required: ['skill'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      category: { type: 'object' },
      category_key: { type: 'string' },
      skill_id: { type: 'string' },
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
  useWhen: ['Binding a ticket category to a specific skill, execution mode, role list, and model profile'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster category set competitor_research --skill aisaaskit-research --mode research_analysis --roles researcher,growth --model gemini-neon-high --auto-close false --require-review true --enabled true --json',
    'aisaaskit ops cluster category set --key bug --skill aisaaskit-loop-qa --mode scoped_repair --roles coder,debugger --dry-run --json',
  ],
}

const CLUSTER_DISPATCH_SPEC: CommandSpec = {
  id: 'ops.cluster.dispatch',
  path: ['ops', 'cluster', 'dispatch'],
  summary: 'Dispatch a specific ticket or trigger Agent Cluster ticket dispatch across ready work orders',
  inputSchema: {
    type: 'object',
    properties: {
      ticket: { type: 'string', description: 'Optional ticket ID (can also be passed as positional <ticket_id>)' },
      project: { type: 'string', description: 'Optional project ID scope for auto-dispatch' },
      runner: { type: 'string', description: 'Optional runner ID to target agents on a specific host' },
      'mark-running': {
        type: 'boolean',
        description: 'Immediately mark the created dispatch as running (mark_running: true)',
      },
      force: {
        type: 'boolean',
        description: 'Force dispatch even when circuit breaker or cooldown checks would hold it',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      dispatched: { type: 'array' },
      dispatch: { type: ['object', 'null'] },
      ticket_id: { type: ['string', 'null'] },
      agent_id: { type: ['string', 'null'] },
      dispatch_blocked_reason: { type: ['string', 'null'] },
      breaker: { type: ['object', 'null'] },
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
  useWhen: ['Dispatching a ready ticket to a matching online cluster agent or triggering a cluster dispatch cycle'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster dispatch TK-101 --env production --json',
    'aisaaskit ops cluster dispatch --project my-app --runner runner-01 --mark-running --dry-run --json',
  ],
}

const CLUSTER_DISPATCH_COMPLETE_SPEC: CommandSpec = {
  id: 'ops.cluster.dispatch.complete',
  path: ['ops', 'cluster', 'dispatch', 'complete'],
  summary: 'Update the lifecycle status of a cluster dispatch (running, completed, failed, or blocked)',
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'Dispatch ID (can also be passed as positional <dispatch_id> or --dispatch-id)',
      },
      'dispatch-id': {
        type: 'string',
        description: 'Alias for --id <dispatch_id>',
      },
      status: {
        type: 'string',
        enum: [...DISPATCH_COMPLETE_STATUSES],
        description: 'Dispatch lifecycle status (running|completed|failed|blocked|canceled)',
      },
      note: {
        type: 'string',
        description: 'Optional completion, progress, or failure note appended to the dispatch record',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
    required: ['status'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      dispatch: { type: 'object' },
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
  useWhen: ['Reporting running, completed, failed, or blocked status back to the Control Plane for a cluster dispatch'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster dispatch complete dsp_01 --status completed --note "Fix verified" --env production --json',
    'aisaaskit ops cluster dispatch complete --dispatch-id dsp_01 --status failed --note "Tests failed" --dry-run --json',
  ],
}

const CLUSTER_INTAKE_SPEC: CommandSpec = {
  id: 'ops.cluster.intake',
  path: ['ops', 'cluster', 'intake'],
  summary:
    'Route a natural-language request through the Front-Desk Analysis Agent (answer data, clarify, or dispatch to cluster)',
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'Natural-language request text (can also be passed as positional <text>)',
      },
      source: {
        type: 'string',
        enum: [...INTAKE_SOURCES],
        default: 'cli',
        description: 'Request origin channel (feishu|console|cli|api; default: cli)',
      },
      'project-hint': {
        type: 'string',
        description: 'Optional project ID hint to bias Front-Desk routing',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      runner: {
        type: 'string',
        description: 'Optional runner ID to scope agent dispatch',
      },
      'no-dispatch': {
        type: 'boolean',
        description: 'Analyze and create ticket without auto-dispatching (sets auto_dispatch: false)',
      },
      'force-dispatch': {
        type: 'boolean',
        description: 'Skip clarification and force dispatch (sets force_dispatch: true)',
      },
      'skip-if-chat': {
        type: 'boolean',
        description: 'Skip ticket creation and dispatch when input is classified as casual chat',
      },
      clarification: {
        type: 'string',
        description: 'Follow-up answer to a prior Front-Desk clarification question',
      },
      preview: {
        type: 'boolean',
        description: 'Invoke live Front-Desk analysis with dry_run: true without creating a ticket',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
    required: ['text'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      ticket_id: { type: ['string', 'null'] },
      ticket: { type: ['object', 'null'] },
      dispatch: { type: ['object', 'null'] },
      dispatch_blocked_reason: { type: ['string', 'null'] },
      breaker: { type: ['object', 'null'] },
      answer: { type: ['string', 'null'] },
      clarification: { type: ['object', 'null'] },
      intent: { type: ['string', 'null'] },
      suggested_project: { type: ['string', 'null'] },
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
  useWhen: ['Submitting a natural-language task, question, or issue to the Front-Desk Analysis Agent'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster intake "Check my-app 7d traffic drop" --json',
    'aisaaskit ops cluster intake --text "Fix mobile checkout overflow" --project-hint my-app --runner runner-01 --json',
    'aisaaskit ops cluster intake "Analyze competitor keywords" --preview --json',
  ],
}

const CLUSTER_BREAKER_LIST_SPEC: CommandSpec = {
  id: 'ops.cluster.breaker.list',
  path: ['ops', 'cluster', 'breaker', 'list'],
  summary: 'List per-repo circuit breakers and their tripped/failure states in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Optional project ID filter',
      },
      'tripped-only': {
        type: 'boolean',
        default: false,
        description: 'Only list currently tripped circuit breakers',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      env: { type: 'string' },
      total_breakers: { type: 'integer' },
      tripped_breakers: { type: 'integer' },
      breakers: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read', 'workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Inspecting per-repo consecutive verification/deploy failure counters and tripped circuit breakers',
    'Checking why a repository stopped receiving autonomous dispatches',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster breaker list --env production --json',
    'aisaaskit ops cluster breaker list --tripped-only --json',
  ],
}

const CLUSTER_BREAKER_RESET_SPEC: CommandSpec = {
  id: 'ops.cluster.breaker.reset',
  path: ['ops', 'cluster', 'breaker', 'reset'],
  summary: 'Reset a tripped per-repo circuit breaker so autonomous dispatches can resume',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (can also be passed as positional <projectId>)',
      },
      reason: {
        type: 'string',
        description: 'Optional audit reason for resetting the circuit breaker',
      },
      actor: {
        type: 'string',
        description: 'Optional actor identifier recorded on reset',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        default: 'production',
        description: 'Target Control Plane environment (default: production)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Override which Console instance credentials to use',
      },
      url: { type: 'string', description: 'Override Console base URL' },
      token: { type: 'string', description: 'Override Console bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      project_id: { type: 'string' },
      breaker: { type: 'object' },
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
  useWhen: ['Resetting a tripped repository circuit breaker after fixing the root cause'],
  avoidWhen: [],
  examples: [
    'aisaaskit ops cluster breaker reset my-app --reason "Fixed build regression" --json',
    'aisaaskit ops cluster breaker reset my-app --env production --dry-run --json',
  ],
}

// ============================================================================
// Registration under `ops` service
// ============================================================================

export function registerClusterCommands(registry: CommandRegistry): void {
  registry.registerService('ops', 'builtin')
  // 1. ops.cluster.status
  registry.register(
    CLUSTER_STATUS_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const allEnvs = getBooleanFlag(ctx.flags, 'all-envs')
      const conn = resolveClusterConnection(ctx, env)
      const path = allEnvs
        ? controlApiPath('/cluster/overview')
        : `${controlApiPath('/cluster/overview')}?env=${encodeURIComponent(env)}`
      try {
        const data = await requestClusterApi(conn, 'GET', path)
        return okResult(CLUSTER_STATUS_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 2. ops.cluster.register
  registry.register(
    CLUSTER_REGISTER_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const agentId = (getStringFlag(ctx.flags, 'agent-id') ?? '').trim()
      if (!agentId) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_FLAG',
          category: 'args',
          reason: 'Command "ops cluster register" requires --agent-id <id>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const role = (getStringFlag(ctx.flags, 'role') ?? '').trim()
      if (!role) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_FLAG',
          category: 'args',
          reason: 'Command "ops cluster register" requires --role <role>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const model = (getStringFlag(ctx.flags, 'model') ?? '').trim()
      if (!model) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_FLAG',
          category: 'args',
          reason: 'Command "ops cluster register" requires --model <model_profile>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const runner = (getStringFlag(ctx.flags, 'runner') ?? '').trim() || hostname()
      const displayName = getStringFlag(ctx.flags, 'display-name')?.trim() || undefined
      const categories = parseStringList(ctx.flags.categories)
      const skills = parseStringList(ctx.flags.skills)
      const maxConcurrency = parseOptionalInt(ctx.flags['max-concurrency'])
      const priority = parseOptionalInt(ctx.flags.priority)
      const statusRaw = getStringFlag(ctx.flags, 'status')?.trim()
      const status = statusRaw ? (statusRaw as (typeof AGENT_STATUSES)[number]) : undefined

      // Only send explicitly provided optional fields so re-registering an existing agent
      // never overwrites existing categories/skills/meta/concurrency/priority/status with defaults.
      const payload: Record<string, unknown> = {
        agent_id: agentId,
        runner_id: runner,
        role,
        model_profile_id: model,
        model_profile: model,
        ...(displayName ? { display_name: displayName } : {}),
        ...(categories.length > 0 ? { categories, supported_categories: categories } : {}),
        ...(skills.length > 0 ? { skills } : {}),
        ...(maxConcurrency !== undefined ? { max_concurrency: maxConcurrency } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(status !== undefined ? { status } : {}),
      }

      const path = controlApiPath('/cluster/agents/register')
      if (ctx.dryRun) {
        return okResult(CLUSTER_REGISTER_SPEC.id, {
          dry_run: true,
          env,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'POST', path, payload)
        return okResult(CLUSTER_REGISTER_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 3. ops.cluster.pause
  registry.register(
    CLUSTER_PAUSE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const agentId = requireAgentId(ctx)
      const path = controlApiPath(`/cluster/agents/${encodeURIComponent(agentId)}`)
      const payload = { status: 'paused' }

      if (ctx.dryRun) {
        return okResult(CLUSTER_PAUSE_SPEC.id, {
          dry_run: true,
          env,
          agent_id: agentId,
          method: 'PATCH',
          path,
          payload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'PATCH', path, payload)
        return okResult(CLUSTER_PAUSE_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 4. ops.cluster.resume
  registry.register(
    CLUSTER_RESUME_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const agentId = requireAgentId(ctx)
      const path = controlApiPath(`/cluster/agents/${encodeURIComponent(agentId)}`)
      const payload = { status: 'online' }

      if (ctx.dryRun) {
        return okResult(CLUSTER_RESUME_SPEC.id, {
          dry_run: true,
          env,
          agent_id: agentId,
          method: 'PATCH',
          path,
          payload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'PATCH', path, payload)
        return okResult(CLUSTER_RESUME_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 5. ops.cluster.remove
  registry.register(
    CLUSTER_REMOVE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const agentId = requireAgentId(ctx)
      const path = controlApiPath(`/cluster/agents/${encodeURIComponent(agentId)}`)

      if (ctx.dryRun) {
        return okResult(CLUSTER_REMOVE_SPEC.id, {
          dry_run: true,
          env,
          agent_id: agentId,
          method: 'DELETE',
          path,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'DELETE', path)
        return okResult(CLUSTER_REMOVE_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 6. ops.cluster.category.list
  registry.register(
    CLUSTER_CATEGORY_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'GET', controlApiPath('/cluster/categories'))
        return okResult(CLUSTER_CATEGORY_LIST_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 7. ops.cluster.category.set
  registry.register(
    CLUSTER_CATEGORY_SET_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const key = (getStringFlag(ctx.flags, 'key') ?? ctx.positionals[0] ?? '').trim()
      if (!key) {
        throw new CliExecutionError({
          code: 'MISSING_CATEGORY_KEY',
          category: 'args',
          reason: 'Required category key (<key> or --key <key>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const skillId = (getStringFlag(ctx.flags, 'skill') ?? '').trim()
      if (!skillId) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_FLAG',
          category: 'args',
          reason: 'Command "ops cluster category set" requires --skill <skill_id>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const label = getStringFlag(ctx.flags, 'label')?.trim() || undefined
      const emoji = getStringFlag(ctx.flags, 'emoji')?.trim() || undefined
      const description = getStringFlag(ctx.flags, 'description')?.trim() || undefined
      const mode = getStringFlag(ctx.flags, 'mode')?.trim() || undefined
      const roles = parseStringList(ctx.flags.roles)
      const model = getStringFlag(ctx.flags, 'model')?.trim() || undefined
      const autoClose = parseOptionalBoolean(ctx.flags['auto-close'])
      const requireReview = parseOptionalBoolean(ctx.flags['require-review'])
      const prompt = getStringFlag(ctx.flags, 'prompt')?.trim() || undefined
      const enabled = parseOptionalBoolean(ctx.flags.enabled)

      const patchPayload: Record<string, unknown> = {
        skill_id: skillId,
        ...(label !== undefined ? { label } : {}),
        ...(emoji !== undefined ? { emoji } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(mode !== undefined ? { execution_mode: mode, mode } : {}),
        ...(roles.length > 0 ? { preferred_roles: roles, roles } : {}),
        ...(model !== undefined ? { preferred_model_profile: model } : {}),
        ...(autoClose !== undefined ? { auto_close_on_pass: autoClose, auto_close: autoClose } : {}),
        ...(requireReview !== undefined ? { require_human_review: requireReview, require_review: requireReview } : {}),
        ...(prompt !== undefined ? { skill_prompt: prompt } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      }
      const createPayload: Record<string, unknown> = {
        category_key: key,
        key,
        label: label ?? key,
        ...patchPayload,
      }

      const patchPath = controlApiPath(`/cluster/categories/${encodeURIComponent(key)}`)
      const createPath = controlApiPath('/cluster/categories')
      if (ctx.dryRun) {
        return okResult(CLUSTER_CATEGORY_SET_SPEC.id, {
          dry_run: true,
          env,
          method: 'PATCH',
          path: patchPath,
          fallback_method: 'POST',
          fallback_path: createPath,
          payload: createPayload,
          patch_payload: patchPayload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        try {
          const data = await requestClusterApi(conn, 'PATCH', patchPath, patchPayload)
          return okResult(CLUSTER_CATEGORY_SET_SPEC.id, data)
        } catch (patchErr) {
          if (patchErr instanceof ClusterHttpError && patchErr.status === 404) {
            const data = await requestClusterApi(conn, 'POST', createPath, createPayload)
            return okResult(CLUSTER_CATEGORY_SET_SPEC.id, data)
          }
          throw patchErr
        }
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 8. ops.cluster.dispatch
  registry.register(
    CLUSTER_DISPATCH_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const ticketId = (getStringFlag(ctx.flags, 'ticket') ?? ctx.positionals[0] ?? '').trim() || undefined
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const runnerId = getStringFlag(ctx.flags, 'runner')?.trim() || undefined
      const markRunning = getBooleanFlag(ctx.flags, 'mark-running')
      const force = getBooleanFlag(ctx.flags, 'force')

      const payload: Record<string, unknown> = {
        env,
        ...(ticketId ? { ticket_id: ticketId } : {}),
        ...(projectId ? { project_id: projectId } : {}),
        ...(runnerId ? { runner_id: runnerId } : {}),
        ...(markRunning ? { mark_running: true } : {}),
        ...(force ? { force: true } : {}),
      }

      const path = controlApiPath('/cluster/dispatch')
      if (ctx.dryRun) {
        return okResult(CLUSTER_DISPATCH_SPEC.id, {
          dry_run: true,
          env,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'POST', path, payload)
        return okResult(CLUSTER_DISPATCH_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 9. ops.cluster.dispatch.complete
  registry.register(
    CLUSTER_DISPATCH_COMPLETE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const dispatchId = (
        getStringFlag(ctx.flags, 'id') ??
        getStringFlag(ctx.flags, 'dispatch-id') ??
        ctx.positionals[0] ??
        ''
      ).trim()
      if (!dispatchId) {
        throw new CliExecutionError({
          code: 'MISSING_DISPATCH_ID',
          category: 'args',
          reason: 'Required dispatch ID (<dispatch_id>, --id <dispatch_id>, or --dispatch-id <dispatch_id>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const status = (getStringFlag(ctx.flags, 'status') ?? '').trim()
      if (!status) {
        throw new CliExecutionError({
          code: 'MISSING_REQUIRED_FLAG',
          category: 'args',
          reason: `Command "ops cluster dispatch complete" requires --status <${DISPATCH_COMPLETE_STATUSES.join('|')}>.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!(DISPATCH_COMPLETE_STATUSES as readonly string[]).includes(status)) {
        throw new CliExecutionError({
          code: 'INVALID_FLAG_VALUE',
          category: 'args',
          reason: `Invalid --status "${status}". Expected one of: ${DISPATCH_COMPLETE_STATUSES.join(', ')}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const note = getStringFlag(ctx.flags, 'note')?.trim() || undefined

      const payload: Record<string, unknown> = {
        status,
        ...(note ? { note } : {}),
      }
      const path = controlApiPath(`/cluster/dispatches/${encodeURIComponent(dispatchId)}`)

      if (ctx.dryRun) {
        return okResult(CLUSTER_DISPATCH_COMPLETE_SPEC.id, {
          dry_run: true,
          env,
          dispatch_id: dispatchId,
          method: 'PATCH',
          path,
          payload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'PATCH', path, payload)
        return okResult(CLUSTER_DISPATCH_COMPLETE_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 10. ops.cluster.intake
  registry.register(
    CLUSTER_INTAKE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const text = (getStringFlag(ctx.flags, 'text') ?? ctx.positionals.join(' ')).trim()
      if (!text) {
        throw new CliExecutionError({
          code: 'MISSING_INTAKE_TEXT',
          category: 'args',
          reason: 'Required intake text (<text> or --text "<natural_language>") is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const source = (getStringFlag(ctx.flags, 'source')?.trim() || 'cli') as (typeof INTAKE_SOURCES)[number]
      const projectHint = getStringFlag(ctx.flags, 'project-hint')?.trim() || undefined
      const runner = getStringFlag(ctx.flags, 'runner')?.trim() || undefined
      const noDispatch = getBooleanFlag(ctx.flags, 'no-dispatch')
      const forceDispatch = getBooleanFlag(ctx.flags, 'force-dispatch')
      const skipIfChat = getBooleanFlag(ctx.flags, 'skip-if-chat')
      const clarification = getStringFlag(ctx.flags, 'clarification')?.trim() || undefined
      const preview = getBooleanFlag(ctx.flags, 'preview')

      const payload: Record<string, unknown> = {
        text,
        source,
        env,
        auto_dispatch: !noDispatch,
        ...(projectHint ? { project_hint: projectHint } : {}),
        ...(runner ? { runner_id: runner } : {}),
        ...(forceDispatch ? { force_dispatch: true } : {}),
        ...(skipIfChat ? { skip_if_chat: true } : {}),
        ...(clarification ? { clarification } : {}),
        ...(ctx.dryRun || preview ? { dry_run: true } : {}),
      }

      const path = controlApiPath('/cluster/intake')
      if (ctx.dryRun) {
        return okResult(CLUSTER_INTAKE_SPEC.id, {
          dry_run: true,
          env,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi(conn, 'POST', path, payload)
        return okResult(CLUSTER_INTAKE_SPEC.id, data)
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 11. ops.cluster.breaker.list
  registry.register(
    CLUSTER_BREAKER_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const projectId = (getStringFlag(ctx.flags, 'project') ?? ctx.project)?.trim() || undefined
      const trippedOnly = getBooleanFlag(ctx.flags, 'tripped-only')

      const params = new URLSearchParams()
      if (projectId) params.set('project_id', projectId)
      if (trippedOnly) params.set('tripped_only', '1')
      const qs = params.toString()
      const path = `${controlApiPath('/cluster/breakers')}${qs ? `?${qs}` : ''}`

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi<{
          ok?: boolean
          breakers?: Array<Record<string, unknown>>
        }>(conn, 'GET', path)
        const breakers = Array.isArray(data?.breakers) ? data.breakers : []
        const trippedCount = breakers.filter(
          (b) => b.tripped === true || b.state === 'open' || b.status === 'tripped',
        ).length
        return okResult(CLUSTER_BREAKER_LIST_SPEC.id, {
          ok: true,
          env,
          ...(projectId ? { project_id: projectId } : {}),
          tripped_only: trippedOnly,
          total_breakers: breakers.length,
          tripped_breakers: trippedCount,
          breakers,
        })
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )

  // 12. ops.cluster.breaker.reset
  registry.register(
    CLUSTER_BREAKER_RESET_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const projectId = (
        getStringFlag(ctx.flags, 'project') ??
        ctx.positionals[0] ??
        ctx.project ??
        ''
      ).trim()
      if (!projectId) {
        throw new CliExecutionError({
          code: 'MISSING_PROJECT_ID',
          category: 'args',
          reason: 'Required project ID (<projectId> or --project <projectId>) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run `aisaaskit ops cluster breaker list` to see tripped project IDs.',
        })
      }
      const reason = getStringFlag(ctx.flags, 'reason')?.trim() || undefined
      const actor = getStringFlag(ctx.flags, 'actor')?.trim() || undefined

      const payload: Record<string, unknown> = {
        ...(actor ? { actor } : {}),
        ...(reason ? { reason } : {}),
      }
      const path = controlApiPath(`/cluster/breakers/${encodeURIComponent(projectId)}/reset`)

      if (ctx.dryRun) {
        return okResult(CLUSTER_BREAKER_RESET_SPEC.id, {
          dry_run: true,
          env,
          project_id: projectId,
          method: 'POST',
          path,
          payload,
        })
      }

      const conn = resolveClusterConnection(ctx, env)
      try {
        const data = await requestClusterApi<Record<string, unknown>>(conn, 'POST', path, payload)
        return okResult(CLUSTER_BREAKER_RESET_SPEC.id, {
          ok: true,
          env,
          project_id: projectId,
          ...data,
        })
      } catch (err) {
        wrapClusterError(err)
      }
    },
    { service: 'ops', owner: 'builtin' },
  )
}
