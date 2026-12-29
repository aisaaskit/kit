import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { authRequiredError } from '../../../core/auth-required.js'
import {
  createConsoleAuthHttpError,
  formatConsoleHttpErrorReason,
  formatPlanOrCreditGateError,
  redactConsoleErrorBody,
  resolveConsoleConnection,
  resolveConsoleErrorRetryable,
} from '../../../core/console-client.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../../core/registry.js'
import { parseYaml } from '../../../core/yaml.js'

// ---------------------------------------------------------------------------
// Types & Helpers
// ---------------------------------------------------------------------------

type ControlEnv = 'sandbox' | 'production'

interface ControlPlaneConnection {
  baseUrl: string
  token: string
  env: ControlEnv
  workspaceId?: string
  contextName?: string
  allowInsecureHttp?: boolean
}

class AgentRoutingHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly path: string,
    public readonly controlEnv: ControlEnv,
    public readonly baseUrl?: string,
  ) {
    super(formatConsoleHttpErrorReason(path, status, body))
    this.name = 'AgentRoutingHttpError'
  }
}

function resolveControlEnv(ctx: CommandContext, opts: { required: boolean }): ControlEnv {
  const raw = (ctx.env ?? getStringFlag(ctx.flags, 'env') ?? '').trim().toLowerCase()
  if (!raw) {
    if (opts.required) {
      throw new CliExecutionError({
        code: 'MISSING_REQUIRED_ENV',
        category: 'args',
        reason: 'This command requires explicit --env <sandbox|production>.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Re-run with --env sandbox or --env production.',
      })
    }
    return 'production'
  }
  if (raw === 'sandbox' || raw === 'production') {
    return raw
  }
  throw new CliExecutionError({
    code: 'INVALID_ENV',
    category: 'args',
    reason: `Invalid --env "${raw}". Expected one of: sandbox, production.`,
    exitCode: EXIT_CODES.INVALID_ARGS,
  })
}

function inferProjectIdFromProjectDir(dir: string): string | undefined {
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
    try {
      const cfg = readFileSync(configPath, 'utf8')
      const hit = /\bprojectId\s*:\s*['"]([^'"]+)['"]/.exec(cfg)
      if (hit?.[1]?.trim()) return hit[1].trim()
    } catch {
      // ignore unreadable config
    }
  }
  return undefined
}

function resolveRequiredAppId(ctx: CommandContext): string {
  const fromFlag = getStringFlag(ctx.flags, 'project')?.trim()
  if (fromFlag) return fromFlag
  if (ctx.project && ctx.project.trim().length > 0) return ctx.project.trim()

  const dirFlag = getStringFlag(ctx.flags, 'dir')
  const candidateDir = dirFlag
    ? resolve(ctx.cwd, dirFlag)
    : ctx.projectDir
      ? resolve(ctx.projectDir)
      : resolve(ctx.cwd)
  const inferred = inferProjectIdFromProjectDir(candidateDir)
  if (inferred) return inferred

  throw new CliExecutionError({
    code: 'MISSING_PROJECT_ID',
    category: 'args',
    reason: 'Missing required --project <id> (and no project_id found in current directory).',
    exitCode: EXIT_CODES.INVALID_ARGS,
    hint: 'Pass `--project <project-id>` or run inside a linked AISaaS project directory.',
  })
}

function resolveControlConnection(ctx: CommandContext, env: ControlEnv): ControlPlaneConnection {
  const consoleEnvRaw =
    getStringFlag(ctx.flags, 'console-env')?.trim() ??
    getStringFlag(ctx.flags, 'console_env')?.trim()
  const consoleEnv: ControlEnv | undefined =
    consoleEnvRaw === 'production' || consoleEnvRaw === 'sandbox' ? consoleEnvRaw : undefined
  const conn = resolveConsoleConnection({
    flags: ctx.flags,
    targetEnv: env,
    ...(consoleEnv ? { consoleEnv } : {}),
    cwd: ctx.cwd,
    requireUrl: true,
    requireToken: true,
  })
  return {
    baseUrl: conn.baseUrl,
    token: conn.token!,
    env: consoleEnv ?? env,
    workspaceId: conn.workspaceId,
    contextName: conn.contextName,
    allowInsecureHttp: conn.allowInsecureHttp,
  }
}

async function requestControlApi<T = Record<string, unknown>>(
  conn: ControlPlaneConnection,
  method: 'GET' | 'PUT',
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
    conn.workspaceId ?? resolveActiveWorkspaceId(undefined, { contextName: conn.contextName })
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${conn.token}`,
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
    ...(activeWorkspace ? { 'X-Workspace-Id': activeWorkspace } : {}),
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }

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
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new CliExecutionError({
      code: isTimeout ? 'DASHBOARD_TIMEOUT' : 'DASHBOARD_NETWORK_ERROR',
      category: 'remote',
      reason: err instanceof Error ? err.message : String(err),
      exitCode: isTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
  }

  if (!res.ok) {
    throw new AgentRoutingHttpError(res.status, parsed, path, conn.env, safeBaseUrl)
  }

  return parsed as T
}

function wrapControlApiError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  if (err instanceof AgentRoutingHttpError) {
    const gateError = formatPlanOrCreditGateError({
      status: err.status,
      body: err.body,
      consoleUrl: err.baseUrl,
      endpoint: err.path,
      env: err.controlEnv,
    })
    if (gateError) {
      throw gateError
    }
    if (err.status === 401 || err.status === 403) {
      throw createConsoleAuthHttpError({
        status: err.status,
        env: err.controlEnv,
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
    code: 'AGENT_ROUTING_REMOTE_ERROR',
    category: 'remote',
    reason: err instanceof Error ? err.message : String(err),
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

function readJsonFileFlag(ctx: CommandContext, usageHint: string): { path: string; parsed: unknown } {
  const fileFlag = getStringFlag(ctx.flags, 'file')?.trim()
  if (!fileFlag) {
    throw new CliExecutionError({
      code: 'MISSING_FILE',
      category: 'args',
      reason: 'Missing required --file <path> JSON input.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: usageHint,
    })
  }

  const fromCwd = resolve(ctx.cwd, fileFlag)
  const fromProject = ctx.projectDir ? resolve(ctx.projectDir, fileFlag) : null
  const filePath =
    existsSync(fromCwd) && statSync(fromCwd).isFile()
      ? fromCwd
      : fromProject && existsSync(fromProject) && statSync(fromProject).isFile()
        ? fromProject
        : null

  if (!filePath) {
    throw new CliExecutionError({
      code: 'FILE_NOT_FOUND',
      category: 'args',
      reason: `Input JSON file not found: "${fileFlag}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: usageHint,
    })
  }

  const raw = readFileSync(filePath, 'utf8')
  try {
    return { path: filePath, parsed: JSON.parse(raw) }
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_JSON_FILE',
      category: 'args',
      reason: `Failed to parse JSON file "${fileFlag}": ${err instanceof Error ? err.message : String(err)}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
}

function parseOptionalPriceFlag(
  flags: Record<string, unknown>,
  flagName: string,
): number | undefined {
  const raw = flags[flagName]
  if (raw === undefined) return undefined
  const val = Array.isArray(raw) ? raw[raw.length - 1] : raw
  const num = typeof val === 'number' ? val : Number(String(val).trim())
  if (!Number.isFinite(num) || num < 0) {
    throw new CliExecutionError({
      code: 'INVALID_PRICE',
      category: 'args',
      reason: `Flag --${flagName} must be a non-negative finite number (USD per 1M tokens).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return num
}

interface ConsoleAiModelEntry {
  id: string
  input_per_1m_usd: number
  output_per_1m_usd: number
  [key: string]: unknown
}

interface ConsoleAiGatewayRecord {
  id: string
  name?: string
  provider?: string
  base_url?: string
  api_key_secret_name?: string
  enabled?: boolean
  models?: ConsoleAiModelEntry[]
  [key: string]: unknown
}

function extractGatewayRecords(response: Record<string, unknown> | null | undefined): ConsoleAiGatewayRecord[] {
  const raw = Array.isArray(response?.gateways) ? response.gateways : []
  return raw.filter((g): g is ConsoleAiGatewayRecord => Boolean(g && typeof g === 'object' && !Array.isArray(g)))
}

function normalizeGatewaysPayload(raw: unknown): { gateways: unknown[] } {
  if (Array.isArray(raw)) {
    return { gateways: raw }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>
    if (Array.isArray(rec.gateways)) {
      return { gateways: rec.gateways }
    }
  }
  throw new CliExecutionError({
    code: 'INVALID_GATEWAYS_PAYLOAD',
    category: 'args',
    reason: 'Gateways JSON file must be an object with a "gateways" array (or a JSON array of gateway entries).',
    exitCode: EXIT_CODES.INVALID_ARGS,
    hint: 'Expected shape: `{ "gateways": [{ "id": "...", "provider": "...", "base_url": "...", "api_key_secret_name": "...", "models": [...] }] }`.',
  })
}

function normalizeRoutingPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliExecutionError({
      code: 'INVALID_ROUTING_PAYLOAD',
      category: 'args',
      reason: 'Routing JSON file must be a JSON object.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Expected shape: `{ "enabled": true, "primary": { "gateway_id": "...", "model": "..." }, "fallbacks": [] }`.',
    })
  }

  const rec = raw as Record<string, unknown>
  if (typeof rec.enabled !== 'boolean') {
    throw new CliExecutionError({
      code: 'INVALID_ROUTING_PAYLOAD',
      category: 'args',
      reason: 'Routing JSON file must include boolean "enabled".',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (rec.fallbacks !== undefined && !Array.isArray(rec.fallbacks)) {
    throw new CliExecutionError({
      code: 'INVALID_ROUTING_PAYLOAD',
      category: 'args',
      reason: 'Routing JSON field "fallbacks" must be an array when provided.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  return rec
}

// ---------------------------------------------------------------------------
// Command Specifications
// ---------------------------------------------------------------------------

const AGENT_GATEWAYS_LIST_SPEC: CommandSpec = {
  id: 'console.ai.gateways.list',
  path: ['console', 'ai', 'gateways', 'list'],
  summary: 'List shared AI gateway catalog entries registered in AISaaS Console',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Control Plane environment (default: production)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional AISaaS Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      gateway_count: { type: 'number' },
      gateways: { type: 'array', items: { type: 'object' } },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['agent.gateways.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Inspecting registered AI gateways, base URLs, secret names, and model pricing in AISaaS Console',
    'Verifying available gateway IDs and models before updating per-site AI routing',
  ],
  avoidWhen: [
    'Updating the shared AI gateway catalog (use `aisaaskit console ai gateways set`)',
  ],
  examples: [
    'aisaaskit console ai gateways list --env production --json',
    'aisaaskit console ai gateways list --env sandbox --json',
  ],
}

const AGENT_GATEWAYS_SET_SPEC: CommandSpec = {
  id: 'console.ai.gateways.set',
  path: ['console', 'ai', 'gateways', 'set'],
  summary:
    'Upsert a single AI gateway by flags (--id --provider --base-url --secret-name) or replace the full shared AI gateway catalog from a JSON --file',
  inputSchema: {
    type: 'object',
    required: ['env'],
    properties: {
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Control Plane environment to update (required)',
      },
      file: {
        type: 'string',
        description: 'Path to JSON file containing `{ "gateways": [...] }` (for full catalog replacement)',
      },
      id: {
        type: 'string',
        description: 'Single gateway ID to create or update without replacing other gateways (e.g. modal-ml)',
      },
      name: {
        type: 'string',
        description: 'Display name for the single gateway upsert',
      },
      provider: {
        type: 'string',
        description: 'Gateway provider type (e.g. openai-compatible, openrouter, deepseek, zhipu)',
      },
      'base-url': {
        type: 'string',
        description: 'Gateway OpenAI-compatible base URL (required when creating a new gateway via --id)',
      },
      'secret-name': {
        type: 'string',
        description: 'Vault / Worker secret name holding the gateway API key (e.g. MODAL_ML_API_KEY)',
      },
      enabled: {
        type: 'boolean',
        description: 'Enable or disable the gateway (default true on create)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional AISaaS Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      file: { type: ['string', 'null'] },
      action: { type: 'string' },
      gateway_id: { type: ['string', 'null'] },
      gateway_count: { type: 'number' },
      gateways: { type: 'array', items: { type: 'object' } },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['agent.gateways.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Upserting a single shared AI gateway with CLI flags (`--id`, `--base-url`, `--secret-name`) without editing a JSON file',
    'Replacing the entire shared AI gateway catalog from a JSON file (`--file ./gateways.json`)',
  ],
  avoidWhen: [
    'Adding or updating a single model inside an existing gateway (use `aisaaskit console ai models set`)',
  ],
  examples: [
    'aisaaskit console ai gateways set --id modal-ml --name "Modal ML" --provider openai-compatible --base-url https://your-workspace--aisaas-ml-gateway-api.modal.run/v1 --secret-name MODAL_ML_API_KEY --env production --json',
    'aisaaskit console ai gateways set --env sandbox --file ./gateways.json --json',
  ],
}

const AGENT_GATEWAYS_DELETE_SPEC: CommandSpec = {
  id: 'console.ai.gateways.delete',
  path: ['console', 'ai', 'gateways', 'delete'],
  summary: 'Remove a single AI gateway entry from the shared AISaaS Console catalog',
  inputSchema: {
    type: 'object',
    required: ['id', 'env'],
    properties: {
      id: {
        type: 'string',
        description: 'Gateway ID to remove (e.g. modal-ml)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Control Plane environment to update (required)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional AISaaS Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      action: { type: 'string', enum: ['deleted'] },
      gateway_id: { type: 'string' },
      removed: { type: 'object' },
      gateway_count: { type: 'number' },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'high',
  permissions: ['agent.gateways.write'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Removing an obsolete shared AI gateway from AISaaS Console without editing a full JSON catalog',
  ],
  avoidWhen: [
    'Removing only one model inside a gateway (use `aisaaskit console ai models delete`)',
  ],
  examples: [
    'aisaaskit console ai gateways delete --id modal-ml --env production --dry-run --json',
    'aisaaskit console ai gateways delete --id modal-ml --env production --yes --json',
  ],
}

const AGENT_MODELS_LIST_SPEC: CommandSpec = {
  id: 'console.ai.models.list',
  path: ['console', 'ai', 'models', 'list'],
  summary: 'List registered AI models and token pricing across Console AI gateways',
  inputSchema: {
    type: 'object',
    properties: {
      gateway: {
        type: 'string',
        description: 'Optional gateway ID filter (e.g. openrouter, deepseek, glm-coding)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Control Plane environment (default: production)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional AISaaS Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      gateway_filter: { type: ['string', 'null'] },
      gateway_count: { type: 'number' },
      model_count: { type: 'number' },
      models: { type: 'array', items: { type: 'object' } },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['agent.gateways.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Listing all AI models and per-1M-token pricing registered across Console gateways',
    'Checking exact model IDs under a specific gateway before updating routing or pricing',
  ],
  avoidWhen: [
    'Modifying gateway endpoints or secret names (use `aisaaskit console ai gateways set`)',
  ],
  examples: [
    'aisaaskit console ai models list --env production --json',
    'aisaaskit console ai models list --gateway openrouter --env production --json',
  ],
}

const AGENT_MODELS_SET_SPEC: CommandSpec = {
  id: 'console.ai.models.set',
  path: ['console', 'ai', 'models', 'set'],
  summary: 'Add or update a single AI model entry and pricing inside a Console AI gateway',
  inputSchema: {
    type: 'object',
    required: ['gateway', 'model', 'env'],
    properties: {
      gateway: {
        type: 'string',
        description: 'Target Console gateway ID (e.g. openrouter, deepseek, glm-coding)',
      },
      model: {
        type: 'string',
        description: 'Model ID to create or update (e.g. deepseek/deepseek-v3.2)',
      },
      'input-per-1m': {
        type: 'number',
        description: 'Input token price in USD per 1M tokens (required when adding a new model)',
      },
      'output-per-1m': {
        type: 'number',
        description: 'Output token price in USD per 1M tokens (required when adding a new model)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Control Plane environment to update (required)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional AISaaS Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      action: { type: 'string', enum: ['created', 'updated'] },
      gateway_id: { type: 'string' },
      model_id: { type: 'string' },
      before: { type: ['object', 'null'] },
      after: { type: 'object' },
      model_count: { type: 'number' },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['agent.gateways.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Adding a new model or updating per-1M-token pricing on an existing Console gateway without replacing the whole catalog JSON',
  ],
  avoidWhen: [
    'Deleting a model from a gateway (use `aisaaskit console ai models delete`)',
  ],
  examples: [
    'aisaaskit console ai models set --gateway openrouter --model google/gemini-2.5-flash --input-per-1m 0.15 --output-per-1m 0.6 --env production --json',
    'aisaaskit console ai models set --gateway openrouter --model deepseek/deepseek-v3.2 --output-per-1m 0.42 --env production --dry-run --json',
  ],
}

const AGENT_MODELS_DELETE_SPEC: CommandSpec = {
  id: 'console.ai.models.delete',
  path: ['console', 'ai', 'models', 'delete'],
  summary: 'Remove a single AI model entry from a Console AI gateway',
  inputSchema: {
    type: 'object',
    required: ['gateway', 'model', 'env'],
    properties: {
      gateway: {
        type: 'string',
        description: 'Target Console gateway ID (e.g. openrouter, deepseek)',
      },
      model: {
        type: 'string',
        description: 'Model ID to remove from the gateway catalog',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Control Plane environment to update (required)',
      },
      url: { type: 'string', description: 'Optional AISaaS Console base URL override' },
      token: { type: 'string', description: 'Optional AISaaS Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      action: { type: 'string', enum: ['deleted'] },
      gateway_id: { type: 'string' },
      model_id: { type: 'string' },
      removed: { type: 'object' },
      remaining_in_gateway: { type: 'number' },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'high',
  permissions: ['agent.gateways.write'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Removing a deprecated or retired model entry from a Console AI gateway catalog',
  ],
  avoidWhen: [
    'Temporarily switching a project away from a model (use `aisaaskit console ai routing set`)',
  ],
  examples: [
    'aisaaskit console ai models delete --gateway openrouter --model deepseek/deepseek-chat-v3-0324 --env production --dry-run --json',
    'aisaaskit console ai models delete --gateway openrouter --model deepseek/deepseek-chat-v3-0324 --env production --yes --json',
  ],
}

const AGENT_ROUTING_SHOW_SPEC: CommandSpec = {
  id: 'console.ai.routing.show',
  path: ['console', 'ai', 'routing', 'show'],
  summary: 'Show dynamic AI model routing configuration and resolved targets for a project environment',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (inferred from current directory when omitted)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment (default: production)',
      },
      dir: { type: 'string', description: 'Optional project directory used to infer --project' },
      url: { type: 'string', description: 'Optional Console base URL override' },
      token: { type: 'string', description: 'Optional Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      configured: { type: 'boolean' },
      config: { type: ['object', 'null'] },
      resolved: { type: ['object', 'null'] },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['agent.routing.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Inspecting active primary, fallback, canary, and emergency fallback AI routes for an app',
    'Verifying AISaaS Console dynamic AI routing resolution and guardrails before or after rollout',
  ],
  avoidWhen: [
    'Modifying per-project AI routing (use `aisaaskit console ai routing set`)',
  ],
  examples: [
    'aisaaskit console ai routing show --project my-site --env production --json',
    'aisaaskit console ai routing show --project my-site --env sandbox --json',
  ],
}

const AGENT_ROUTING_SET_SPEC: CommandSpec = {
  id: 'console.ai.routing.set',
  path: ['console', 'ai', 'routing', 'set'],
  summary: 'Update dynamic AI model routing for a project environment from a JSON file',
  inputSchema: {
    type: 'object',
    required: ['env', 'file'],
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (inferred from current directory when omitted)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment to update (required)',
      },
      file: {
        type: 'string',
        description: 'Path to JSON file with `{ enabled, primary, fallbacks, canary?, emergency_fallback?, max_steps?, max_cost_usd? }`',
      },
      dir: { type: 'string', description: 'Optional project directory used to infer --project' },
      url: { type: 'string', description: 'Optional Console base URL override' },
      token: { type: 'string', description: 'Optional Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      file: { type: 'string' },
      configured: { type: 'boolean' },
      config: { type: ['object', 'null'] },
      resolved: { type: ['object', 'null'] },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['agent.routing.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Hot-switching an app primary/fallback AI model, canary rollout, or emergency fallback without redeploying',
  ],
  avoidWhen: [
    'Editing shared gateway URLs or model catalog pricing (use `aisaaskit console ai gateways set`)',
  ],
  examples: [
    'aisaaskit console ai routing set --project my-site --env sandbox --file ./routing.json --json',
    'aisaaskit console ai routing set --project my-site --env production --file ./routing.json --dry-run --json',
  ],
}

// ---------------------------------------------------------------------------
// Service Registration & Handlers
// ---------------------------------------------------------------------------

const AGENT_CAPABILITIES_SHOW_SPEC: CommandSpec = {
  id: 'console.ai.capabilities.show',
  path: ['console', 'ai', 'capabilities', 'show'],
  summary:
    'Show Console-registered runtime Skills, external MCP servers, and Sandbox billing policy for a project environment',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (inferred from current directory when omitted)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment (default: production)',
      },
      dir: { type: 'string', description: 'Optional project directory used to infer --project' },
      url: { type: 'string', description: 'Optional Console base URL override' },
      token: { type: 'string', description: 'Optional Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      configured: { type: 'boolean' },
      config: { type: 'object' },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['agent.routing.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Auditing which runtime SKILL.md endpoints, external MCP servers, and Sandbox pricing/budget rules are registered in Console',
  ],
  avoidWhen: [
    'Updating registered skills, MCP servers, or Sandbox policy (use `aisaaskit console ai capabilities set`)',
  ],
  examples: [
    'aisaaskit console ai capabilities show --project my-site --env production --json',
    'aisaaskit console ai capabilities show --project my-site --env sandbox --json',
  ],
}

const AGENT_CAPABILITIES_SET_SPEC: CommandSpec = {
  id: 'console.ai.capabilities.set',
  path: ['console', 'ai', 'capabilities', 'set'],
  summary:
    'Register or update runtime Skills, external MCP servers (by secret env name), and Sandbox billing policy in Console',
  inputSchema: {
    type: 'object',
    required: ['env', 'file'],
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (inferred from current directory when omitted)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment to update (required)',
      },
      file: {
        type: 'string',
        description:
          'Path to JSON file with `{ enabled, skills: [...], mcp_servers: [...], sandbox?: { provider, pricing_usd_per_sec, daily_budget_usd, destroy_after_batch } }`',
      },
      dir: { type: 'string', description: 'Optional project directory used to infer --project' },
      url: { type: 'string', description: 'Optional Console base URL override' },
      token: { type: 'string', description: 'Optional Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      file: { type: 'string' },
      configured: { type: 'boolean' },
      config: { type: 'object' },
      updated_by: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['agent.routing.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Registering runtime public SKILL.md endpoints, external MCP servers, and Sandbox compute pricing/budget rules in Console',
  ],
  avoidWhen: [
    'Configuring LLM model routing (use `aisaaskit console ai routing set`)',
  ],
  examples: [
    'aisaaskit console ai capabilities set --project my-site --env production --file ./agent-capabilities.json --json',
    'aisaaskit console ai capabilities set --project my-site --env sandbox --file ./agent-capabilities.json --dry-run --json',
  ],
}

const AI_SANDBOX_COSTS_SPEC: CommandSpec = {
  id: 'console.ai.sandbox.costs',
  path: ['console', 'ai', 'sandbox', 'costs'],
  summary:
    'Inspect Sandbox compute usage, execution counts, duration, and estimated USD cost split from LLM token spend',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (inferred from current directory when omitted)',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment (default: production)',
      },
      dir: { type: 'string', description: 'Optional project directory used to infer --project' },
      url: { type: 'string', description: 'Optional Console base URL override' },
      token: { type: 'string', description: 'Optional Console bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      llm_usage_cost_usd: { type: 'number' },
      sandbox_usage_cost_usd: { type: 'number' },
      total_ai_and_sandbox_cost_usd: { type: 'number' },
      sandbox_cost_share_pct: { type: 'number' },
      exec_count: { type: 'number' },
      total_duration_ms: { type: 'number' },
      by_provider: { type: 'array', items: { type: 'object' } },
      negative_margin_subscribers: { type: 'array', items: { type: 'object' } },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['growth.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Auditing E2B / Cloudflare Containers compute spend, execution duration, and impact on unit margins',
  ],
  avoidWhen: [
    'Probing sandbox runtime health or security (use `aisaaskit console ai sandbox verify`)',
  ],
  examples: [
    'aisaaskit console ai sandbox costs --project my-site --env production --json',
    'aisaaskit console ai sandbox costs --project my-site --env sandbox --json',
  ],
}

export function registerAgentRoutingService(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')

  // 1. aisaaskit console ai gateways list
  registry.register(AGENT_GATEWAYS_LIST_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: false })
    const conn = resolveControlConnection(ctx, env)
    const apiPath = controlApiPath('/ai/gateways')

    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      const gateways = Array.isArray(response?.gateways) ? response.gateways : []
      return okResult(AGENT_GATEWAYS_LIST_SPEC.id, {
        env,
        gateway_count: gateways.length,
        ...response,
        gateways,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 2. aisaaskit console ai gateways set (full --file replace OR single --id upsert)
  registry.register(AGENT_GATEWAYS_SET_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const fileFlag = getStringFlag(ctx.flags, 'file')?.trim()
    const idFlag = getStringFlag(ctx.flags, 'id')?.trim()
    const apiPath = controlApiPath('/ai/gateways')

    if (!fileFlag && !idFlag) {
      throw new CliExecutionError({
        code: 'MISSING_FILE',
        category: 'args',
        reason: 'Provide either --file <gateways.json> (full replace) or --id <gateway-id> (single gateway upsert).',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Examples: `aisaaskit console ai gateways set --env production --file ./gateways.json` or `--id modal-ml --provider openai-compatible --base-url <url> --secret-name MODAL_ML_API_KEY --env production`.',
      })
    }

    if (fileFlag) {
      const { path: filePath, parsed } = readJsonFileFlag(
        ctx,
        'Usage: `aisaaskit console ai gateways set --env <sandbox|production> --file <gateways.json> --json`.',
      )
      const payload = normalizeGatewaysPayload(parsed)

      if (ctx.dryRun) {
        return okResult(
          AGENT_GATEWAYS_SET_SPEC.id,
          {
            env,
            dry_run: true,
            file: filePath,
            action: 'replaced',
            gateway_id: null,
            endpoint: `PUT ${apiPath}`,
            gateway_count: payload.gateways.length,
            payload,
          },
          {
            notices: ['Dry-run preview: gateways catalog not sent to AISaaS Console.'],
          },
        )
      }

      const conn = resolveControlConnection(ctx, env)
      try {
        const response = await requestControlApi<Record<string, unknown>>(conn, 'PUT', apiPath, payload)
        const gateways = Array.isArray(response?.gateways) ? response.gateways : payload.gateways
        return okResult(AGENT_GATEWAYS_SET_SPEC.id, {
          env,
          dry_run: false,
          file: filePath,
          action: 'replaced',
          gateway_id: null,
          gateway_count: gateways.length,
          ...response,
          gateways,
        })
      } catch (err) {
        wrapControlApiError(err)
      }
    }

    // Single-gateway upsert via --id
    const gatewayId = idFlag!
    const nameFlag = getStringFlag(ctx.flags, 'name')?.trim()
    const providerFlag = getStringFlag(ctx.flags, 'provider')?.trim()
    const baseUrlFlag = getStringFlag(ctx.flags, 'base-url')?.trim()
    const secretNameFlag = getStringFlag(ctx.flags, 'secret-name')?.trim()
    const enabledRaw = ctx.flags.enabled
    const enabledFlag =
      enabledRaw === undefined
        ? undefined
        : typeof enabledRaw === 'boolean'
          ? enabledRaw
          : String(enabledRaw).trim().toLowerCase() !== 'false'

    const conn = resolveControlConnection(ctx, env)
    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      const gateways = extractGatewayRecords(response)
      const existingIdx = gateways.findIndex((g) => g.id === gatewayId)
      const before = existingIdx >= 0 ? { ...gateways[existingIdx]! } : null

      let after: ConsoleAiGatewayRecord
      let action: 'created' | 'updated'
      if (before) {
        action = 'updated'
        after = {
          ...before,
          id: gatewayId,
          ...(nameFlag !== undefined ? { name: nameFlag } : {}),
          ...(providerFlag !== undefined ? { provider: providerFlag } : {}),
          ...(baseUrlFlag !== undefined ? { base_url: baseUrlFlag } : {}),
          ...(secretNameFlag !== undefined ? { api_key_secret_name: secretNameFlag } : {}),
          ...(enabledFlag !== undefined ? { enabled: enabledFlag } : {}),
        }
      } else {
        const envMlGatewayUrl =
          gatewayId === 'modal-ml' ? process.env.AISAAS_ML_GATEWAY_URL?.trim() : undefined
        const resolvedCreateBaseUrl = baseUrlFlag || envMlGatewayUrl
        if (!providerFlag || !resolvedCreateBaseUrl || !secretNameFlag) {
          throw new CliExecutionError({
            code: 'MISSING_GATEWAY_FIELDS',
            category: 'args',
            reason: `Creating new gateway "${gatewayId}" requires --provider, --base-url${gatewayId === 'modal-ml' ? ' (or AISAAS_ML_GATEWAY_URL)' : ''}, and --secret-name.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        action = 'created'
        after = {
          id: gatewayId,
          name: nameFlag ?? gatewayId,
          provider: providerFlag,
          base_url: resolvedCreateBaseUrl,
          api_key_secret_name: secretNameFlag,
          enabled: enabledFlag ?? true,
          models: [],
        }
      }

      const nextGateways =
        existingIdx >= 0
          ? gateways.map((g, i) => (i === existingIdx ? after : g))
          : [...gateways, after]

      if (ctx.dryRun) {
        return okResult(
          AGENT_GATEWAYS_SET_SPEC.id,
          {
            env,
            dry_run: true,
            file: null,
            action,
            gateway_id: gatewayId,
            before,
            after,
            gateway_count: nextGateways.length,
            endpoint: `PUT ${apiPath}`,
          },
          {
            notices: ['Dry-run preview: gateway upsert not sent to AISaaS Console.'],
          },
        )
      }

      const putRes = await requestControlApi<Record<string, unknown>>(conn, 'PUT', apiPath, {
        gateways: nextGateways,
      })
      return okResult(AGENT_GATEWAYS_SET_SPEC.id, {
        env,
        dry_run: false,
        file: null,
        action,
        gateway_id: gatewayId,
        before,
        after,
        gateway_count: nextGateways.length,
        gateways: Array.isArray(putRes?.gateways) ? putRes.gateways : nextGateways,
        updated_by: (putRes?.updated_by as string | null | undefined) ?? null,
        updated_at: (putRes?.updated_at as string | null | undefined) ?? null,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 2a. aisaaskit console ai gateways delete
  registry.register(AGENT_GATEWAYS_DELETE_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const gatewayId = getStringFlag(ctx.flags, 'id')?.trim()
    if (!gatewayId) {
      throw new CliExecutionError({
        code: 'MISSING_GATEWAY',
        category: 'args',
        reason: 'Missing required --id <gateway-id>.',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (!ctx.dryRun && env === 'production' && !ctx.yes) {
      throw new CliExecutionError({
        code: 'CONFIRMATION_REQUIRED',
        category: 'authorization',
        reason: `Deleting gateway "${gatewayId}" from production Console requires explicit --yes confirmation.`,
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Pass --dry-run to preview or --yes to confirm deletion.',
      })
    }

    const conn = resolveControlConnection(ctx, env)
    const apiPath = controlApiPath('/ai/gateways')
    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      const gateways = extractGatewayRecords(response)
      const idx = gateways.findIndex((g) => g.id === gatewayId)
      if (idx < 0) {
        const available = gateways.map((g) => g.id).filter(Boolean).join(', ') || '(none)'
        throw new CliExecutionError({
          code: 'GATEWAY_NOT_FOUND',
          category: 'args',
          reason: `Gateway "${gatewayId}" not found in Console (${env}).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Available gateways: ${available}.`,
        })
      }
      const removed = gateways[idx]!
      const nextGateways = gateways.filter((_, i) => i !== idx)

      if (ctx.dryRun) {
        return okResult(
          AGENT_GATEWAYS_DELETE_SPEC.id,
          {
            env,
            dry_run: true,
            action: 'deleted',
            gateway_id: gatewayId,
            removed,
            gateway_count: nextGateways.length,
            endpoint: `PUT ${apiPath}`,
          },
          {
            notices: ['Dry-run preview: gateway deletion not sent to AISaaS Console.'],
          },
        )
      }

      const putRes = await requestControlApi<Record<string, unknown>>(conn, 'PUT', apiPath, {
        gateways: nextGateways,
      })
      return okResult(AGENT_GATEWAYS_DELETE_SPEC.id, {
        env,
        dry_run: false,
        action: 'deleted',
        gateway_id: gatewayId,
        removed,
        gateway_count: nextGateways.length,
        updated_by: (putRes?.updated_by as string | null | undefined) ?? null,
        updated_at: (putRes?.updated_at as string | null | undefined) ?? null,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 2b. aisaaskit console ai models list
  registry.register(AGENT_MODELS_LIST_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: false })
    const gatewayFilter = getStringFlag(ctx.flags, 'gateway')?.trim() || null
    const conn = resolveControlConnection(ctx, env)
    const apiPath = controlApiPath('/ai/gateways')

    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      const gateways = extractGatewayRecords(response)
      if (gatewayFilter && !gateways.some((g) => g.id === gatewayFilter)) {
        const available = gateways.map((g) => g.id).filter(Boolean).join(', ') || '(none)'
        throw new CliExecutionError({
          code: 'GATEWAY_NOT_FOUND',
          category: 'args',
          reason: `Gateway "${gatewayFilter}" not found in Console (${env}).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Available gateways: ${available}.`,
        })
      }
      const filteredGateways = gatewayFilter
        ? gateways.filter((g) => g.id === gatewayFilter)
        : gateways
      const models = filteredGateways.flatMap((g) => {
        const list = Array.isArray(g.models) ? g.models : []
        return list
          .filter((m): m is ConsoleAiModelEntry => Boolean(m && typeof m === 'object' && typeof m.id === 'string'))
          .map((m) => ({
            gateway_id: g.id,
            gateway_name: g.name ?? g.id,
            provider: g.provider ?? '-',
            gateway_enabled: g.enabled !== false,
            model_id: m.id,
            input_per_1m_usd: typeof m.input_per_1m_usd === 'number' ? m.input_per_1m_usd : null,
            output_per_1m_usd: typeof m.output_per_1m_usd === 'number' ? m.output_per_1m_usd : null,
          }))
      })
      return okResult(AGENT_MODELS_LIST_SPEC.id, {
        env,
        gateway_filter: gatewayFilter,
        gateway_count: filteredGateways.length,
        model_count: models.length,
        models,
        updated_by: (response?.updated_by as string | null | undefined) ?? null,
        updated_at: (response?.updated_at as string | null | undefined) ?? null,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 2c. aisaaskit console ai models set
  registry.register(AGENT_MODELS_SET_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const gatewayId = getStringFlag(ctx.flags, 'gateway')?.trim()
    const modelId = getStringFlag(ctx.flags, 'model')?.trim()
    if (!gatewayId) {
      throw new CliExecutionError({
        code: 'MISSING_GATEWAY',
        category: 'args',
        reason: 'Missing required --gateway <gateway-id>.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Run `aisaaskit console ai gateways list --json` to view available gateway IDs.',
      })
    }
    if (!modelId) {
      throw new CliExecutionError({
        code: 'MISSING_MODEL',
        category: 'args',
        reason: 'Missing required --model <model-id>.',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const inputPer1m = parseOptionalPriceFlag(ctx.flags, 'input-per-1m')
    const outputPer1m = parseOptionalPriceFlag(ctx.flags, 'output-per-1m')

    const conn = resolveControlConnection(ctx, env)
    const apiPath = controlApiPath('/ai/gateways')

    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      const gateways = extractGatewayRecords(response)
      const gwIdx = gateways.findIndex((g) => g.id === gatewayId)
      if (gwIdx < 0) {
        const available = gateways.map((g) => g.id).filter(Boolean).join(', ') || '(none)'
        throw new CliExecutionError({
          code: 'GATEWAY_NOT_FOUND',
          category: 'args',
          reason: `Gateway "${gatewayId}" not found in Console (${env}).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Available gateways: ${available}.`,
        })
      }

      const targetGw = gateways[gwIdx]!
      const existingModels = Array.isArray(targetGw.models) ? [...targetGw.models] : []
      const modelIdx = existingModels.findIndex((m) => m && m.id === modelId)
      const before = modelIdx >= 0 ? { ...existingModels[modelIdx]! } : null

      let after: ConsoleAiModelEntry
      let action: 'created' | 'updated'
      if (before) {
        if (inputPer1m === undefined && outputPer1m === undefined) {
          throw new CliExecutionError({
            code: 'NO_FIELDS_TO_UPDATE',
            category: 'args',
            reason: `Specify at least one field to update on "${modelId}": --input-per-1m and/or --output-per-1m.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        action = 'updated'
        after = {
          ...before,
          id: modelId,
          input_per_1m_usd: inputPer1m ?? before.input_per_1m_usd,
          output_per_1m_usd: outputPer1m ?? before.output_per_1m_usd,
        }
        existingModels[modelIdx] = after
      } else {
        if (inputPer1m === undefined || outputPer1m === undefined) {
          throw new CliExecutionError({
            code: 'MISSING_MODEL_PRICING',
            category: 'args',
            reason: `Adding new model "${modelId}" requires both --input-per-1m <usd> and --output-per-1m <usd>.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        action = 'created'
        after = {
          id: modelId,
          input_per_1m_usd: inputPer1m,
          output_per_1m_usd: outputPer1m,
        }
        existingModels.push(after)
      }

      const updatedGateways = gateways.map((g, idx) =>
        idx === gwIdx ? { ...g, models: existingModels } : g,
      )

      if (ctx.dryRun) {
        return okResult(
          AGENT_MODELS_SET_SPEC.id,
          {
            env,
            dry_run: true,
            action,
            gateway_id: gatewayId,
            model_id: modelId,
            before,
            after,
            model_count: existingModels.length,
            endpoint: `PUT ${apiPath}`,
          },
          {
            notices: ['Dry-run preview: model change not sent to AISaaS Console.'],
          },
        )
      }

      const putRes = await requestControlApi<Record<string, unknown>>(conn, 'PUT', apiPath, {
        gateways: updatedGateways,
      })
      return okResult(AGENT_MODELS_SET_SPEC.id, {
        env,
        dry_run: false,
        action,
        gateway_id: gatewayId,
        model_id: modelId,
        before,
        after,
        model_count: existingModels.length,
        updated_by: (putRes?.updated_by as string | null | undefined) ?? null,
        updated_at: (putRes?.updated_at as string | null | undefined) ?? null,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 2d. aisaaskit console ai models delete
  registry.register(AGENT_MODELS_DELETE_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const gatewayId = getStringFlag(ctx.flags, 'gateway')?.trim()
    const modelId = getStringFlag(ctx.flags, 'model')?.trim()
    if (!gatewayId) {
      throw new CliExecutionError({
        code: 'MISSING_GATEWAY',
        category: 'args',
        reason: 'Missing required --gateway <gateway-id>.',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (!modelId) {
      throw new CliExecutionError({
        code: 'MISSING_MODEL',
        category: 'args',
        reason: 'Missing required --model <model-id>.',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (!ctx.dryRun && env === 'production' && !ctx.yes) {
      throw new CliExecutionError({
        code: 'CONFIRMATION_REQUIRED',
        category: 'authorization',
        reason: `Deleting model "${modelId}" from production gateway "${gatewayId}" requires explicit --yes confirmation.`,
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Pass --dry-run to preview or --yes to confirm deletion.',
      })
    }

    const conn = resolveControlConnection(ctx, env)
    const apiPath = controlApiPath('/ai/gateways')

    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      const gateways = extractGatewayRecords(response)
      const gwIdx = gateways.findIndex((g) => g.id === gatewayId)
      if (gwIdx < 0) {
        const available = gateways.map((g) => g.id).filter(Boolean).join(', ') || '(none)'
        throw new CliExecutionError({
          code: 'GATEWAY_NOT_FOUND',
          category: 'args',
          reason: `Gateway "${gatewayId}" not found in Console (${env}).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Available gateways: ${available}.`,
        })
      }

      const targetGw = gateways[gwIdx]!
      const existingModels = Array.isArray(targetGw.models) ? [...targetGw.models] : []
      const modelIdx = existingModels.findIndex((m) => m && m.id === modelId)
      if (modelIdx < 0) {
        const availableModels = existingModels.map((m) => m.id).filter(Boolean).join(', ') || '(none)'
        throw new CliExecutionError({
          code: 'MODEL_NOT_FOUND',
          category: 'args',
          reason: `Model "${modelId}" not found in gateway "${gatewayId}" (${env}).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: `Models in "${gatewayId}": ${availableModels}.`,
        })
      }

      const [removed] = existingModels.splice(modelIdx, 1)
      const updatedGateways = gateways.map((g, idx) =>
        idx === gwIdx ? { ...g, models: existingModels } : g,
      )

      if (ctx.dryRun) {
        return okResult(
          AGENT_MODELS_DELETE_SPEC.id,
          {
            env,
            dry_run: true,
            action: 'deleted',
            gateway_id: gatewayId,
            model_id: modelId,
            removed,
            remaining_in_gateway: existingModels.length,
            endpoint: `PUT ${apiPath}`,
          },
          {
            notices: ['Dry-run preview: model deletion not sent to AISaaS Console.'],
          },
        )
      }

      const putRes = await requestControlApi<Record<string, unknown>>(conn, 'PUT', apiPath, {
        gateways: updatedGateways,
      })
      return okResult(AGENT_MODELS_DELETE_SPEC.id, {
        env,
        dry_run: false,
        action: 'deleted',
        gateway_id: gatewayId,
        model_id: modelId,
        removed,
        remaining_in_gateway: existingModels.length,
        updated_by: (putRes?.updated_by as string | null | undefined) ?? null,
        updated_at: (putRes?.updated_at as string | null | undefined) ?? null,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 3. aisaaskit console ai routing show
  registry.register(AGENT_ROUTING_SHOW_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: false })
    const projectId = resolveRequiredAppId(ctx)
    const conn = resolveControlConnection(ctx, env)
    const apiPath = projectApiPath(projectId, env, '/ai/routing')

    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      return okResult(AGENT_ROUTING_SHOW_SPEC.id, {
        project_id: projectId,
        env,
        ...response,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 4. aisaaskit console ai routing set
  registry.register(AGENT_ROUTING_SET_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const projectId = resolveRequiredAppId(ctx)
    const { path: filePath, parsed } = readJsonFileFlag(
      ctx,
      'Usage: `aisaaskit console ai routing set --project <id> --env <sandbox|production> --file <routing.json> --json`.',
    )
    const payload = normalizeRoutingPayload(parsed)
    const apiPath = projectApiPath(projectId, env, '/ai/routing')

    if (ctx.dryRun) {
      return okResult(
        AGENT_ROUTING_SET_SPEC.id,
        {
          project_id: projectId,
          env,
          dry_run: true,
          file: filePath,
          endpoint: `PUT ${apiPath}`,
          payload,
        },
        {
          notices: ['Dry-run preview: site AI routing not sent to AISaaS Console.'],
        },
      )
    }

    const conn = resolveControlConnection(ctx, env)
    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'PUT', apiPath, payload)
      return okResult(AGENT_ROUTING_SET_SPEC.id, {
        project_id: projectId,
        env,
        dry_run: false,
        file: filePath,
        ...response,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 5. aisaaskit console ai capabilities show
  registry.register(AGENT_CAPABILITIES_SHOW_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: false })
    const projectId = resolveRequiredAppId(ctx)
    const conn = resolveControlConnection(ctx, env)
    const apiPath = projectApiPath(projectId, env, '/ai/capabilities')

    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'GET', apiPath)
      return okResult(AGENT_CAPABILITIES_SHOW_SPEC.id, {
        project_id: projectId,
        env,
        ...response,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 6. aisaaskit console ai capabilities set
  registry.register(AGENT_CAPABILITIES_SET_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const projectId = resolveRequiredAppId(ctx)
    const { path: filePath, parsed } = readJsonFileFlag(
      ctx,
      'Usage: `aisaaskit console ai capabilities set --project <id> --env <sandbox|production> --file <capabilities.json> --json`.',
    )
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliExecutionError({
        code: 'INVALID_CAPABILITIES_PAYLOAD',
        category: 'args',
        reason: 'Agent capabilities file must be a JSON object with skills, mcp_servers, and optional sandbox policy.',
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const apiPath = projectApiPath(projectId, env, '/ai/capabilities')
    if (ctx.dryRun) {
      return okResult(
        AGENT_CAPABILITIES_SET_SPEC.id,
        {
          project_id: projectId,
          env,
          dry_run: true,
          file: filePath,
          endpoint: `PUT ${apiPath}`,
          payload: parsed,
        },
        {
          notices: ['Dry-run preview: agent capabilities registry not sent to AISaaS Console.'],
        },
      )
    }

    const conn = resolveControlConnection(ctx, env)
    try {
      const response = await requestControlApi<Record<string, unknown>>(conn, 'PUT', apiPath, parsed)
      return okResult(AGENT_CAPABILITIES_SET_SPEC.id, {
        project_id: projectId,
        env,
        dry_run: false,
        file: filePath,
        ...response,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  // 7. aisaaskit console ai sandbox costs
  registry.register(AI_SANDBOX_COSTS_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: false })
    const projectId = resolveRequiredAppId(ctx)
    const conn = resolveControlConnection(ctx, env)
    const apiPath = projectApiPath(projectId, env, '/unit-economics')

    try {
      const econ = await requestControlApi<{
        layers?: {
          ai_usage_cost_usd?: number
          llm_usage_cost_usd?: number
          sandbox_usage_cost_usd?: number
        }
        usage_summary?: {
          sandbox?: {
            exec_count?: number
            total_duration_ms?: number
            cost_usd?: number
            by_provider?: Array<{
              provider: string
              model: string
              exec_count: number
              total_duration_ms: number
              cost_usd: number
            }>
          }
        }
        negative_margin_subscribers?: unknown[]
      }>(conn, 'GET', apiPath)

      const totalAi = econ.layers?.ai_usage_cost_usd ?? 0
      const sandboxCost =
        econ.layers?.sandbox_usage_cost_usd ?? econ.usage_summary?.sandbox?.cost_usd ?? 0
      const llmCost = econ.layers?.llm_usage_cost_usd ?? Math.max(0, totalAi - sandboxCost)
      const sharePct = totalAi > 0 ? Math.round((sandboxCost / totalAi) * 10000) / 100 : 0

      return okResult(AI_SANDBOX_COSTS_SPEC.id, {
        project_id: projectId,
        env,
        llm_usage_cost_usd: llmCost,
        sandbox_usage_cost_usd: sandboxCost,
        total_ai_and_sandbox_cost_usd: totalAi,
        sandbox_cost_share_pct: sharePct,
        exec_count: econ.usage_summary?.sandbox?.exec_count ?? 0,
        total_duration_ms: econ.usage_summary?.sandbox?.total_duration_ms ?? 0,
        by_provider: econ.usage_summary?.sandbox?.by_provider ?? [],
        negative_margin_subscribers: econ.negative_margin_subscribers ?? [],
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  }, { service: 'console', owner: 'builtin' })
}
