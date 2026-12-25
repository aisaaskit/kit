import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  projectApiPath,
  type CommandSpec,
} from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag } from '../core/argv.js'
import { authRequiredError } from '../core/auth-required.js'
import { CLI_VERSION } from '../core/constants.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../core/registry.js'
import { parseYaml } from '../core/yaml.js'
import { resolveControlPlaneCredentials } from './discover.js'
import { createConsoleAuthHttpError } from './version-policy.js'

// ---------------------------------------------------------------------------
// Types & Helpers
// ---------------------------------------------------------------------------

type ControlEnv = 'sandbox' | 'production'

interface ControlPlaneConnection {
  baseUrl: string
  token: string
  env: ControlEnv
  allowInsecureHttp?: boolean
}

class AgentRoutingHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    public readonly path: string,
    public readonly controlEnv: ControlEnv,
  ) {
    const detail =
      typeof body === 'object' && body !== null
        ? String(
            (body as Record<string, unknown>).message ??
              (body as Record<string, unknown>).detail ??
              (body as Record<string, unknown>).error ??
              '',
          )
        : ''
    super(
      detail
        ? `AISaaS Console ${path} returned HTTP ${status}: ${detail}`
        : `AISaaS Console ${path} returned HTTP ${status}`,
    )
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
  const creds = resolveControlPlaneCredentials(env, consoleEnv ? { consoleEnv } : undefined)
  const flagUrl = getStringFlag(ctx.flags, 'url')?.trim()
  const flagToken = getStringFlag(ctx.flags, 'token')?.trim()
  const rawBaseUrl = (flagUrl || creds.dashboardUrl || '').trim()
  const token = (flagToken || creds.token || '').trim()
  const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')

  if (!rawBaseUrl) {
    throw authRequiredError({
      env: consoleEnv ?? env,
      legacyCode: 'MISSING_CONTROL_URL',
      missing: token ? ['url'] : ['url', 'token'],
    })
  }

  const baseUrl = assertSecureConsoleUrl(rawBaseUrl, { allowInsecureHttp })

  if (!token) {
    throw authRequiredError({
      env: consoleEnv ?? env,
      legacyCode: 'MISSING_CONTROL_TOKEN',
      missing: ['token'],
    })
  }

  return { baseUrl, token, env: consoleEnv ?? env, allowInsecureHttp }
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
  const activeWorkspace = resolveActiveWorkspaceId()
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${conn.token}`,
    'User-Agent': `aisaas-cli/${CLI_VERSION}`,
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
    throw new AgentRoutingHttpError(res.status, parsed, path, conn.env)
  }

  return parsed as T
}

function wrapControlApiError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  if (err instanceof AgentRoutingHttpError) {
    if (err.status === 401 || err.status === 403) {
      throw createConsoleAuthHttpError({
        status: err.status,
        env: err.controlEnv,
        endpoint: err.path,
        body: err.body,
      })
    }
    const exitCode =
      err.status === 409 ? EXIT_CODES.CONTRACT_CONFLICT : EXIT_CODES.EXECUTION_FAILED
    throw new CliExecutionError({
      code: `HTTP_${err.status}`,
      category: 'dashboard_api',
      reason: err.message,
      exitCode,
      retryable: err.status >= 500 || err.status === 429,
      data: err.body,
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
  id: 'ai.gateways.list',
  path: ['ai', 'gateways', 'list'],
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
    'Updating the shared AI gateway catalog (use `aisaaskit ai gateways set`)',
  ],
  examples: [
    'aisaaskit ai gateways list --env production --json',
    'aisaaskit ai gateways list --env sandbox --json',
  ],
}

const AGENT_GATEWAYS_SET_SPEC: CommandSpec = {
  id: 'ai.gateways.set',
  path: ['ai', 'gateways', 'set'],
  summary: 'Replace the shared AI gateway catalog in AISaaS Console from a JSON file',
  inputSchema: {
    type: 'object',
    required: ['env', 'file'],
    properties: {
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Control Plane environment to update (required)',
      },
      file: {
        type: 'string',
        description: 'Path to JSON file containing `{ "gateways": [...] }`',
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
      file: { type: 'string' },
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
    'Registering or updating shared AI gateways and model pricing in the AISaaS Console catalog',
  ],
  avoidWhen: [
    'Configuring a single project primary/fallback/canary route (use `aisaaskit ai routing set`)',
  ],
  examples: [
    'aisaaskit ai gateways set --env sandbox --file ./gateways.json --json',
    'aisaaskit ai gateways set --env production --file ./gateways.json --dry-run --json',
  ],
}

const AGENT_ROUTING_SHOW_SPEC: CommandSpec = {
  id: 'ai.routing.show',
  path: ['ai', 'routing', 'show'],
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
    'Modifying per-project AI routing (use `aisaaskit ai routing set`)',
  ],
  examples: [
    'aisaaskit ai routing show --project my-site --env production --json',
    'aisaaskit ai routing show --project my-site --env sandbox --json',
  ],
}

const AGENT_ROUTING_SET_SPEC: CommandSpec = {
  id: 'ai.routing.set',
  path: ['ai', 'routing', 'set'],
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
    'Editing shared gateway URLs or model catalog pricing (use `aisaaskit ai gateways set`)',
  ],
  examples: [
    'aisaaskit ai routing set --project my-site --env sandbox --file ./routing.json --json',
    'aisaaskit ai routing set --project my-site --env production --file ./routing.json --dry-run --json',
  ],
}

// ---------------------------------------------------------------------------
// Service Registration & Handlers
// ---------------------------------------------------------------------------

const AGENT_CAPABILITIES_SHOW_SPEC: CommandSpec = {
  id: 'ai.capabilities.show',
  path: ['ai', 'capabilities', 'show'],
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
    'Updating registered skills, MCP servers, or Sandbox policy (use `aisaaskit ai capabilities set`)',
  ],
  examples: [
    'aisaaskit ai capabilities show --project my-site --env production --json',
    'aisaaskit ai capabilities show --project my-site --env sandbox --json',
  ],
}

const AGENT_CAPABILITIES_SET_SPEC: CommandSpec = {
  id: 'ai.capabilities.set',
  path: ['ai', 'capabilities', 'set'],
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
    'Configuring LLM model routing (use `aisaaskit ai routing set`)',
  ],
  examples: [
    'aisaaskit ai capabilities set --project my-site --env production --file ./agent-capabilities.json --json',
    'aisaaskit ai capabilities set --project my-site --env sandbox --file ./agent-capabilities.json --dry-run --json',
  ],
}

const AI_SANDBOX_COSTS_SPEC: CommandSpec = {
  id: 'ai.sandbox.costs',
  path: ['ai', 'sandbox', 'costs'],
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
    'Probing sandbox runtime health or security (use `aisaaskit ai sandbox verify`)',
  ],
  examples: [
    'aisaaskit ai sandbox costs --project my-site --env production --json',
    'aisaaskit ai sandbox costs --project my-site --env sandbox --json',
  ],
}

export function registerAgentRoutingService(registry: CommandRegistry): void {
  registry.registerService(
    'ai',
    'builtin',
    'AI gateways, per-project dynamic model routing, and agent eval harness (run, compare, harvest)',
  )

  // 1. aisaas ai gateways list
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
  })

  // 2. aisaas ai gateways set
  registry.register(AGENT_GATEWAYS_SET_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const { path: filePath, parsed } = readJsonFileFlag(
      ctx,
      'Usage: `aisaaskit ai gateways set --env <sandbox|production> --file <gateways.json> --json`.',
    )
    const payload = normalizeGatewaysPayload(parsed)
    const apiPath = controlApiPath('/ai/gateways')

    if (ctx.dryRun) {
      return okResult(
        AGENT_GATEWAYS_SET_SPEC.id,
        {
          env,
          dry_run: true,
          file: filePath,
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
        gateway_count: gateways.length,
        ...response,
        gateways,
      })
    } catch (err) {
      wrapControlApiError(err)
    }
  })

  // 3. aisaas ai routing show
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
  })

  // 4. aisaas ai routing set
  registry.register(AGENT_ROUTING_SET_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const projectId = resolveRequiredAppId(ctx)
    const { path: filePath, parsed } = readJsonFileFlag(
      ctx,
      'Usage: `aisaaskit ai routing set --project <id> --env <sandbox|production> --file <routing.json> --json`.',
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
  })

  // 5. aisaas ai capabilities show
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
  })

  // 6. aisaas ai capabilities set
  registry.register(AGENT_CAPABILITIES_SET_SPEC, async (ctx) => {
    const env = resolveControlEnv(ctx, { required: true })
    const projectId = resolveRequiredAppId(ctx)
    const { path: filePath, parsed } = readJsonFileFlag(
      ctx,
      'Usage: `aisaaskit ai capabilities set --project <id> --env <sandbox|production> --file <capabilities.json> --json`.',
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
  })

  // 7. aisaas ai sandbox costs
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
  })
}
