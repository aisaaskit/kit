import { EXIT_CODES, type CommandSpec } from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag } from '../core/argv.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleConnection,
} from '../core/console-client.js'
import {
  maskContextProfile,
  resolveActiveWorkspaceId,
  setActiveContextWorkspace,
} from '../core/context-store.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../core/registry.js'

export const WORKSPACE_INVITE_ROLES = [
  'maintainer',
  'developer',
  'growth_operator',
  'viewer',
] as const

export type WorkspaceInviteRole = (typeof WORKSPACE_INVITE_ROLES)[number]

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const WORKSPACE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const DEFAULT_FALLBACK_WORKSPACE_ID = 'ws_default'

export interface ControlPlaneWorkspace {
  workspace_id: string
  slug: string
  name: string
  role?: string
  plan?: string
  member_count?: number
  project_count?: number
  [key: string]: unknown
}

export interface ControlPlaneWorkspaceMember {
  user_id: string
  email?: string
  name?: string
  role: string
  projects?: string[] | string
  envs?: string[] | string
  [key: string]: unknown
}

function resolveWorkspaceConnection(ctx: CommandContext): ConsoleConnection {
  return resolveConsoleConnection({
    flags: ctx.flags,
    requireUrl: true,
    requireToken: true,
  })
}

async function requestWorkspaceApi<T = Record<string, unknown>>(
  conn: ConsoleConnection,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  return await consoleFetchJson<T>(conn, path, {
    method,
    body,
    requireToken: true,
  })
}

function wrapWorkspaceError(err: unknown): never {
  if (err instanceof CliExecutionError) throw err
  throw new CliExecutionError({
    code: 'WORKSPACE_API_ERROR',
    category: 'remote',
    reason: err instanceof Error ? err.message : String(err),
    exitCode: EXIT_CODES.EXECUTION_FAILED,
  })
}

async function fetchAccessibleWorkspaces(conn: ConsoleConnection): Promise<ControlPlaneWorkspace[]> {
  const payload = await requestWorkspaceApi<{ workspaces?: ControlPlaneWorkspace[] } | ControlPlaneWorkspace[]>(
    conn,
    'GET',
    '/v1/workspaces',
  )
  if (Array.isArray(payload)) return payload
  return Array.isArray(payload?.workspaces) ? payload.workspaces : []
}

function findMatchingWorkspace(
  workspaces: readonly ControlPlaneWorkspace[],
  slugOrId: string,
): ControlPlaneWorkspace | undefined {
  const needle = slugOrId.trim()
  if (!needle) return undefined
  const exact = workspaces.find((w) => w.workspace_id === needle || w.slug === needle)
  if (exact) return exact
  const lowered = needle.toLowerCase()
  return workspaces.find((w) => typeof w.slug === 'string' && w.slug.toLowerCase() === lowered)
}

async function resolveTargetWorkspaceId(
  conn: ConsoleConnection,
  explicitFlag?: string,
): Promise<{ workspaceId: string; fromFallbackList: boolean }> {
  const bound = resolveActiveWorkspaceId(explicitFlag, {
    contextName: conn.contextName,
  })
  if (bound) {
    return { workspaceId: bound, fromFallbackList: false }
  }

  const workspaces = await fetchAccessibleWorkspaces(conn)
  if (workspaces.length > 0 && workspaces[0]?.workspace_id) {
    return { workspaceId: workspaces[0].workspace_id, fromFallbackList: true }
  }

  return { workspaceId: DEFAULT_FALLBACK_WORKSPACE_ID, fromFallbackList: true }
}

async function callWorkspaceScopedEndpoint<T>(
  conn: ConsoleConnection,
  explicitWorkspaceFlag: string | undefined,
  buildPath: (workspaceId: string) => string,
  method: string,
  body?: unknown,
): Promise<{ workspaceId: string; response: T }> {
  const { workspaceId, fromFallbackList } = await resolveTargetWorkspaceId(conn, explicitWorkspaceFlag)
  try {
    const response = await requestWorkspaceApi<T>(conn, method, buildPath(workspaceId), body)
    return { workspaceId, response }
  } catch (err) {
    // If caller passed or bound a workspace slug and the server requires workspace_id, resolve via /v1/workspaces on 404.
    if (err instanceof ConsoleHttpError && err.status === 404 && !fromFallbackList) {
      try {
        const workspaces = await fetchAccessibleWorkspaces(conn)
        const matched = findMatchingWorkspace(workspaces, workspaceId)
        if (matched && matched.workspace_id && matched.workspace_id !== workspaceId) {
          const response = await requestWorkspaceApi<T>(
            conn,
            method,
            buildPath(matched.workspace_id),
            body,
          )
          return { workspaceId: matched.workspace_id, response }
        }
      } catch {
        // Fall through and surface original 404 error
      }
    }
    throw err
  }
}

function parseCsvScopeFlag(raw: string | undefined, flagName: string): string[] | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Flag --${flagName} cannot be empty.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Pass a comma-separated list (e.g. --${flagName} a,b) or --${flagName} *.`,
    })
  }
  if (trimmed === '*') return ['*']
  const items = Array.from(
    new Set(
      trimmed
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  )
  if (items.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_FLAG_VALUE',
      category: 'args',
      reason: `Flag --${flagName} must contain at least one value or "*".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return items
}

const WORKSPACE_LIST_SPEC: CommandSpec = {
  id: 'workspace.list',
  path: ['workspace', 'list'],
  summary: 'List accessible AISaaS Console workspaces and mark the active context workspace',
  inputSchema: {
    type: 'object',
    properties: {
      context: { type: 'string', description: 'Optional named context override' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'local'],
        description: 'Target Control Plane environment',
      },
      url: { type: 'string', description: 'Optional Control Plane base URL override' },
      token: { type: 'string', description: 'Optional Control Plane bearer token override' },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Control Plane URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      active_workspace: { type: ['string', 'null'] },
      count: { type: 'number' },
      workspaces: { type: 'array', items: { type: 'object' } },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Listing AISaaS Console workspaces available to the current authenticated user'],
  avoidWhen: [],
  examples: ['aisaaskit workspace list --json'],
}

const WORKSPACE_USE_SPEC: CommandSpec = {
  id: 'workspace.use',
  path: ['workspace', 'use'],
  summary: 'Verify an accessible workspace by slug or ID and bind its workspace_id to the active context',
  inputSchema: {
    type: 'object',
    properties: {
      workspace: {
        type: 'string',
        description: 'Workspace slug or workspace_id (positional <slug-or-id> also supported)',
      },
      context: { type: 'string', description: 'Optional named context override' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'local'],
        description: 'Target Control Plane environment',
      },
      url: { type: 'string', description: 'Optional Control Plane base URL override' },
      token: { type: 'string', description: 'Optional Control Plane bearer token override' },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Control Plane URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      active_workspace: { type: 'string' },
      active_context: { type: 'string' },
      created_default_context: { type: 'boolean' },
      config_path: { type: 'string' },
      workspace: { type: 'object' },
      context: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Switching the default workspace bound to your active CLI profile'],
  avoidWhen: [],
  examples: [
    'aisaaskit workspace use acme --json',
    'aisaaskit workspace use ws_acme --json',
  ],
}

const WORKSPACE_CREATE_SPEC: CommandSpec = {
  id: 'workspace.create',
  path: ['workspace', 'create'],
  summary: 'Create a new AISaaS Console workspace and optionally activate it in the current context',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Workspace display name (positional <name> also supported)',
      },
      slug: {
        type: 'string',
        description: 'Optional workspace URL slug (alphanumeric, hyphens, underscores)',
      },
      use: {
        type: 'boolean',
        description: 'Immediately set the newly created workspace as active in the current context',
      },
      context: { type: 'string', description: 'Optional named context override' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'local'],
        default: 'production',
        description: 'Target Control Plane environment (defaults to active context or production)',
      },
      url: { type: 'string', description: 'Optional Control Plane base URL override' },
      token: { type: 'string', description: 'Optional Control Plane bearer token override' },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Control Plane URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      workspace: { type: 'object' },
      activated: { type: 'boolean' },
      active_context: { type: 'string' },
      config_path: { type: 'string' },
      context: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Creating a new multi-tenant workspace in AISaaS Console'],
  avoidWhen: [],
  examples: [
    'aisaaskit workspace create "Acme Corp" --slug acme --use --json',
  ],
}

const WORKSPACE_MEMBERS_SPEC: CommandSpec = {
  id: 'workspace.members',
  path: ['workspace', 'members'],
  summary: 'List members and scoped roles/projects/envs for a workspace',
  inputSchema: {
    type: 'object',
    properties: {
      workspace: {
        type: 'string',
        description: 'Optional workspace ID or slug (defaults to active context workspace, first workspace, or ws_default)',
      },
      context: { type: 'string', description: 'Optional named context override' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'local'],
        description: 'Target Control Plane environment',
      },
      url: { type: 'string', description: 'Optional Control Plane base URL override' },
      token: { type: 'string', description: 'Optional Control Plane bearer token override' },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Control Plane URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      workspace_id: { type: 'string' },
      count: { type: 'number' },
      members: { type: 'array', items: { type: 'object' } },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting members and RBAC scopes in a workspace'],
  avoidWhen: [],
  examples: [
    'aisaaskit workspace members --json',
    'aisaaskit workspace members --workspace ws_acme --json',
  ],
}

const WORKSPACE_INVITE_SPEC: CommandSpec = {
  id: 'workspace.invite',
  path: ['workspace', 'invite'],
  summary: 'Invite a collaborator to a workspace with a scoped role, optional projects, and optional environments',
  inputSchema: {
    type: 'object',
    properties: {
      email: {
        type: 'string',
        description: 'Invitee email address (positional <email> also supported)',
      },
      role: {
        type: 'string',
        enum: [...WORKSPACE_INVITE_ROLES],
        default: 'developer',
        description: 'Workspace RBAC role (maintainer, developer, growth_operator, viewer; default: developer)',
      },
      projects: {
        type: 'string',
        description: 'Optional comma-separated project IDs or "*" for all projects',
      },
      envs: {
        type: 'string',
        description: 'Optional comma-separated target environments (e.g. sandbox,production) or "*"',
      },
      workspace: {
        type: 'string',
        description: 'Optional workspace ID or slug (defaults to active context workspace, first workspace, or ws_default)',
      },
      context: { type: 'string', description: 'Optional named context override' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'local'],
        default: 'production',
        description: 'Target Control Plane environment (defaults to active context or production)',
      },
      url: { type: 'string', description: 'Optional Control Plane base URL override' },
      token: { type: 'string', description: 'Optional Control Plane bearer token override' },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Control Plane URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      workspace_id: { type: 'string' },
      invite_id: { type: 'string' },
      email: { type: 'string' },
      role: { type: 'string' },
      expires_at: { type: ['string', 'null'] },
      invite_url: { type: ['string', 'null'] },
      projects: { type: 'array', items: { type: 'string' } },
      envs: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['workspace.invite'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inviting a teammate to an AISaaS Console workspace with least-privilege RBAC'],
  avoidWhen: [],
  examples: [
    'aisaaskit workspace invite dev@acme.com --role developer --projects app-a,app-b --envs sandbox,production --json',
    'aisaaskit workspace invite ops@acme.com --role growth_operator --projects * --envs * --workspace ws_acme --json',
  ],
}

export function registerWorkspaceService(registry: CommandRegistry): void {
  registry.registerService('workspace', 'builtin')

  registry.register(WORKSPACE_LIST_SPEC, async (ctx) => {
    const conn = resolveWorkspaceConnection(ctx)
    try {
      const workspaces = await fetchAccessibleWorkspaces(conn)
      const activeWorkspace = resolveActiveWorkspaceId(undefined, {
        contextName: conn.contextName,
      })

      const rows = workspaces.map((ws) => ({
        workspace_id: ws.workspace_id,
        slug: ws.slug,
        name: ws.name,
        role: ws.role ?? null,
        ...(ws.plan !== undefined ? { plan: ws.plan } : {}),
        ...(ws.member_count !== undefined ? { member_count: ws.member_count } : {}),
        ...(ws.project_count !== undefined ? { project_count: ws.project_count } : {}),
        active: Boolean(
          activeWorkspace &&
            (ws.workspace_id === activeWorkspace ||
              (typeof ws.slug === 'string' &&
                ws.slug.toLowerCase() === activeWorkspace.toLowerCase())),
        ),
      }))

      return okResult('workspace.list', {
        active_workspace: activeWorkspace ?? null,
        count: rows.length,
        workspaces: rows,
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  })

  registry.register(WORKSPACE_USE_SPEC, async (ctx) => {
    const target = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'workspace') ?? '').trim()
    if (!target) {
      throw new CliExecutionError({
        code: 'MISSING_WORKSPACE',
        category: 'args',
        reason: 'Missing required workspace slug or ID.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Usage: aisaaskit workspace use <slug-or-id>',
      })
    }

    const conn = resolveWorkspaceConnection(ctx)
    try {
      const workspaces = await fetchAccessibleWorkspaces(conn)
      const matched = findMatchingWorkspace(workspaces, target)
      if (!matched) {
        throw new CliExecutionError({
          code: 'WORKSPACE_NOT_FOUND',
          category: 'args',
          reason: `Workspace "${target}" was not found among accessible workspaces.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run `aisaaskit workspace list --json` to inspect accessible workspaces.',
        })
      }

      const saved = setActiveContextWorkspace(matched.workspace_id, {
        contextName: conn.contextName,
        dashboardUrl: conn.baseUrl,
        token: conn.token,
        allowInsecureHttp: conn.allowInsecureHttp,
      })

      return okResult('workspace.use', {
        active_workspace: matched.workspace_id,
        active_context: saved.context_name,
        created_default_context: saved.created_default,
        config_path: saved.config_path,
        workspace: {
          workspace_id: matched.workspace_id,
          slug: matched.slug,
          name: matched.name,
          role: matched.role ?? null,
          ...(matched.plan !== undefined ? { plan: matched.plan } : {}),
        },
        context: maskContextProfile(saved.profile),
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  })

  registry.register(WORKSPACE_CREATE_SPEC, async (ctx) => {
    const name = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'name') ?? '').trim()
    if (!name) {
      throw new CliExecutionError({
        code: 'MISSING_WORKSPACE_NAME',
        category: 'args',
        reason: 'Missing required workspace name.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Usage: aisaaskit workspace create <name> [--slug <slug>] [--use]',
      })
    }

    const rawSlug = getStringFlag(ctx.flags, 'slug')
    let slug: string | undefined
    if (rawSlug !== undefined) {
      const trimmedSlug = rawSlug.trim()
      if (!trimmedSlug || !WORKSPACE_SLUG_RE.test(trimmedSlug)) {
        throw new CliExecutionError({
          code: 'INVALID_WORKSPACE_SLUG',
          category: 'args',
          reason: `Invalid --slug "${rawSlug}". Must match /^[a-z0-9][a-z0-9_-]{0,63}$/i.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      slug = trimmedSlug
    }

    const useAfterCreate = getBooleanFlag(ctx.flags, 'use')
    const conn = resolveWorkspaceConnection(ctx)
    try {
      const body: Record<string, unknown> = { name }
      if (slug) body.slug = slug

      const res = await requestWorkspaceApi<{ workspace?: ControlPlaneWorkspace } & Partial<ControlPlaneWorkspace>>(
        conn,
        'POST',
        '/v1/workspaces',
        body,
      )
      const created = (res.workspace ?? res) as ControlPlaneWorkspace

      if (useAfterCreate && created.workspace_id) {
        const saved = setActiveContextWorkspace(created.workspace_id, {
          contextName: conn.contextName,
          dashboardUrl: conn.baseUrl,
          token: conn.token,
          allowInsecureHttp: conn.allowInsecureHttp,
        })
        return okResult('workspace.create', {
          workspace: created,
          activated: true,
          active_context: saved.context_name,
          config_path: saved.config_path,
          context: maskContextProfile(saved.profile),
        })
      }

      return okResult('workspace.create', {
        workspace: created,
        activated: false,
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  })

  registry.register(WORKSPACE_MEMBERS_SPEC, async (ctx) => {
    const explicitWorkspace = getStringFlag(ctx.flags, 'workspace')
    const conn = resolveWorkspaceConnection(ctx)
    try {
      const { workspaceId, response } = await callWorkspaceScopedEndpoint<
        { members?: ControlPlaneWorkspaceMember[] } | ControlPlaneWorkspaceMember[]
      >(
        conn,
        explicitWorkspace,
        (id) => `/v1/workspaces/${encodeURIComponent(id)}/members`,
        'GET',
      )
      const members = Array.isArray(response)
        ? response
        : Array.isArray(response?.members)
          ? response.members
          : []

      return okResult('workspace.members', {
        workspace_id: workspaceId,
        count: members.length,
        members,
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  })

  registry.register(WORKSPACE_INVITE_SPEC, async (ctx) => {
    const email = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'email') ?? '').trim()
    if (!email) {
      throw new CliExecutionError({
        code: 'MISSING_EMAIL',
        category: 'args',
        reason: 'Missing required invitee email address.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Usage: aisaaskit workspace invite <email> [--role <maintainer|developer|growth_operator|viewer>] [--projects <csv|*>] [--envs <csv|*>] [--workspace <id-or-slug>]',
      })
    }
    if (!EMAIL_RE.test(email)) {
      throw new CliExecutionError({
        code: 'INVALID_EMAIL',
        category: 'args',
        reason: `Invalid email address "${email}".`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const roleRaw = (getStringFlag(ctx.flags, 'role') ?? 'developer').trim()
    if (!(WORKSPACE_INVITE_ROLES as readonly string[]).includes(roleRaw)) {
      throw new CliExecutionError({
        code: 'INVALID_ROLE',
        category: 'args',
        reason: `Invalid --role "${roleRaw}". Expected one of: ${WORKSPACE_INVITE_ROLES.join(', ')}.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    const role = roleRaw as WorkspaceInviteRole

    const projects = parseCsvScopeFlag(getStringFlag(ctx.flags, 'projects'), 'projects')
    const envs = parseCsvScopeFlag(getStringFlag(ctx.flags, 'envs'), 'envs')
    const explicitWorkspace = getStringFlag(ctx.flags, 'workspace')

    const conn = resolveWorkspaceConnection(ctx)
    try {
      const payload: Record<string, unknown> = { email, role }
      if (projects) payload.projects = projects
      if (envs) payload.envs = envs

      const { workspaceId, response } = await callWorkspaceScopedEndpoint<{
        invitation?: {
          invite_id?: string
          email?: string
          role?: string
          expires_at?: string | null
          projects?: string[]
          envs?: string[]
        }
        invite_id?: string
        email?: string
        role?: string
        expires_at?: string | null
        invite_url?: string | null
      }>(
        conn,
        explicitWorkspace,
        (id) => `/v1/workspaces/${encodeURIComponent(id)}/invitations`,
        'POST',
        payload,
      )

      const inv = response.invitation ?? response
      return okResult('workspace.invite', {
        workspace_id: workspaceId,
        invite_id: inv.invite_id ?? '',
        email: inv.email ?? email,
        role: inv.role ?? role,
        expires_at: inv.expires_at ?? null,
        invite_url: response.invite_url ?? null,
        ...(projects ? { projects } : {}),
        ...(envs ? { envs } : {}),
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  })
}
