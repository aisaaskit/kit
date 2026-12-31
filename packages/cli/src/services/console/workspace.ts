import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveConsoleBillingUrl,
  resolveConsoleConnection,
  type ConsoleConnection,
  type ConsoleTargetEnv,
} from '../../core/console-client.js'
import {
  maskContextProfile,
  resolveActiveWorkspaceId,
  setActiveContextWorkspace,
} from '../../core/context-store.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry, type CommandContext } from '../../core/registry.js'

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

export interface WorkspaceQuotaUsage {
  used: number | null
  limit: number | null
}

export interface WorkspaceBillingSummary {
  workspace_id: string | null
  env: ConsoleTargetEnv
  plan: {
    id: string
    name: string
    status: string
    interval?: string
    current_period_end?: string
  }
  quotas: {
    apps: WorkspaceQuotaUsage
    seats: WorkspaceQuotaUsage
    monthly_events: WorkspaceQuotaUsage
  }
  patrol_credits: {
    balance: number | null
    monthly_included: number | null
    used_this_period?: number
  }
  billing_url: string
  upgrade_url: string
  plans?: Array<Record<string, unknown>>
}

export function formatCommercialPlanLabel(rawPlan: string | null | undefined): string {
  const cleaned = (rawPlan ?? '').trim()
  if (!cleaned) return 'Hobby'
  const key = cleaned.toLowerCase().replace(/[\s-]+/g, '_')
  if (key === 'hobby' || key === 'free' || key === 'starter') return 'Hobby'
  if (key === 'pro_indie' || key === 'pro') return 'Pro Indie'
  if (key === 'studio_fleet' || key === 'studio' || key === 'team') return 'Studio Fleet'
  if (key === 'enterprise') return 'Enterprise'
  return cleaned
}

function asObj(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function pickStrFrom(
  sources: ReadonlyArray<Record<string, unknown> | null>,
  keys: readonly string[],
): string | null {
  for (const src of sources) {
    if (!src) continue
    for (const k of keys) {
      const val = src[k]
      if (typeof val === 'string' && val.trim().length > 0) return val.trim()
    }
  }
  return null
}

function pickNumFrom(
  sources: ReadonlyArray<Record<string, unknown> | null>,
  keys: readonly string[],
): number | null {
  for (const src of sources) {
    if (!src) continue
    for (const k of keys) {
      const val = src[k]
      if (typeof val === 'number' && Number.isFinite(val)) return val
      if (typeof val === 'string' && val.trim() !== '') {
        const parsed = Number(val)
        if (Number.isFinite(parsed)) return parsed
      }
    }
  }
  return null
}

function extractQuotaUsage(
  nestedContainers: ReadonlyArray<Record<string, unknown> | null>,
  flatUsedSources: ReadonlyArray<Record<string, unknown> | null>,
  flatLimitSources: ReadonlyArray<Record<string, unknown> | null>,
  usedKeys: readonly string[],
  limitKeys: readonly string[],
): WorkspaceQuotaUsage {
  const used =
    pickNumFrom(nestedContainers, [
      'used',
      'total_used',
      'active_members',
      'current',
      'count',
      'active',
      ...usedKeys,
    ]) ?? pickNumFrom(flatUsedSources, usedKeys)
  const limit =
    pickNumFrom(nestedContainers, [
      'limit',
      'seat_limit',
      'max_seats',
      'max',
      'included',
      'quota',
      'cap',
      ...limitKeys,
    ]) ?? pickNumFrom(flatLimitSources, limitKeys)
  return { used, limit }
}

export function normalizeWorkspaceBillingPayload(
  raw: unknown,
  opts: {
    consoleUrl: string
    env: ConsoleTargetEnv
    workspaceId?: string
  },
): WorkspaceBillingSummary {
  const root = asObj(raw) ?? {}
  const billingObj = asObj(root.billing)
  const entitlementObj = asObj(root.entitlements) ?? asObj(billingObj?.entitlements)
  const subObj =
    asObj(root.subscription) ?? asObj(billingObj?.subscription) ?? asObj(entitlementObj?.subscription)
  const workspaceObj = asObj(root.workspace) ?? asObj(billingObj?.workspace)
  const planObj =
    asObj(root.active_plan) ??
    asObj(root.current_plan) ??
    asObj(root.plan) ??
    asObj(billingObj?.plan) ??
    asObj(entitlementObj?.plan) ??
    asObj(subObj?.plan)
  const usageObj = asObj(root.usage) ?? asObj(billingObj?.usage) ?? asObj(entitlementObj?.usage)
  const quotasObj = asObj(root.quotas) ?? asObj(billingObj?.quotas) ?? asObj(entitlementObj?.quotas)
  const planQuotaObj =
    asObj(root.plan_quota) ??
    asObj(billingObj?.plan_quota) ??
    asObj(entitlementObj?.plan_quota) ??
    asObj(planObj?.plan_quota)
  const limitsObj =
    asObj(root.limits) ??
    asObj(billingObj?.limits) ??
    asObj(entitlementObj?.limits) ??
    asObj(planObj?.limits) ??
    planQuotaObj
  const creditsObj =
    asObj(root.patrol_credits) ??
    asObj(root.credits) ??
    asObj(billingObj?.patrol_credits) ??
    asObj(billingObj?.credits) ??
    asObj(entitlementObj?.patrol_credits) ??
    asObj(entitlementObj?.credits)

  const planSources = [planObj, subObj, billingObj, entitlementObj, root, workspaceObj]
  const workspaceId =
    pickStrFrom([root, billingObj, workspaceObj, entitlementObj, subObj], ['workspace_id', 'id']) ??
    opts.workspaceId ??
    null

  const planId =
    pickStrFrom([planObj], ['id', 'tier', 'code', 'slug']) ??
    pickStrFrom([root, billingObj, entitlementObj, subObj, workspaceObj], [
      'plan_id',
      'plan_tier',
      'current_plan',
      'active_plan',
      'plan',
      'tier',
    ]) ??
    'hobby'

  const explicitPlanName =
    pickStrFrom([planObj], ['name', 'label', 'display_name']) ??
    pickStrFrom([root, billingObj, entitlementObj, subObj], ['plan_name', 'plan_label'])
  const planName = explicitPlanName ?? formatCommercialPlanLabel(planId)

  const planStatus =
    pickStrFrom([subObj, planObj, billingObj, entitlementObj, root], [
      'subscription_status',
      'plan_status',
      'status',
    ]) ?? 'active'

  const interval = pickStrFrom(planSources, ['billing_interval', 'interval']) ?? undefined
  const currentPeriodEnd =
    pickStrFrom(planSources, ['current_period_end', 'renews_at', 'period_end']) ?? undefined

  const flatUsedSources = [usageObj, quotasObj, billingObj, entitlementObj, root]
  const flatLimitSources = [
    limitsObj,
    planQuotaObj,
    quotasObj,
    usageObj,
    billingObj,
    entitlementObj,
    root,
  ]
  const apps = extractQuotaUsage(
    [
      asObj(quotasObj?.apps),
      asObj(usageObj?.apps),
      asObj(root.apps),
      asObj(quotasObj?.projects),
      asObj(usageObj?.projects),
    ],
    flatUsedSources,
    flatLimitSources,
    ['apps_used', 'projects_used', 'apps', 'projects'],
    ['apps_limit', 'max_apps', 'projects_limit', 'max_projects', 'apps', 'projects'],
  )
  const seats = extractQuotaUsage(
    [
      asObj(quotasObj?.seats),
      asObj(usageObj?.seats),
      asObj(root.seats),
      asObj(billingObj?.seats),
      asObj(quotasObj?.members),
      asObj(usageObj?.members),
    ],
    flatUsedSources,
    flatLimitSources,
    ['seats_used', 'total_used', 'active_members', 'members_used', 'seats', 'members'],
    ['seats_limit', 'seat_limit', 'max_seats', 'members_limit', 'max_members', 'seats', 'members'],
  )
  const monthlyEvents = extractQuotaUsage(
    [
      asObj(quotasObj?.monthly_events),
      asObj(usageObj?.monthly_events),
      asObj(root.monthly_events),
      asObj(quotasObj?.events),
      asObj(usageObj?.events),
    ],
    flatUsedSources,
    flatLimitSources,
    ['monthly_events_used', 'month_events_used', 'events_used', 'events_this_month', 'monthly_events'],
    [
      'monthly_events_limit',
      'month_events_limit',
      'events_limit',
      'events_per_month',
      'max_monthly_events',
      'max_month_events',
      'monthly_events',
    ],
  )

  const creditSources = [creditsObj, limitsObj, planQuotaObj, billingObj, entitlementObj, root]
  const balance = pickNumFrom(creditSources, [
    'balance',
    'patrol_credits_balance',
    'credits_balance',
    'remaining',
    'available',
  ])
  const monthlyIncluded = pickNumFrom(creditSources, [
    'monthly_included',
    'included_monthly',
    'monthly_allowance',
    'allowance',
    'included',
    'patrol_credits_monthly',
    'patrol_credits_monthly_included',
    'monthly_patrol_credits',
  ])
  const usedThisPeriod = pickNumFrom(creditSources, ['used_this_period', 'used', 'consumed'])

  const explicitUrl = pickStrFrom([root, billingObj, entitlementObj], ['billing_url', 'upgrade_url'])
  const billingUrl = resolveConsoleBillingUrl(opts.consoleUrl, explicitUrl ?? undefined)

  const rawPlans = Array.isArray(root.plans)
    ? root.plans.filter((p): p is Record<string, unknown> => Boolean(asObj(p)))
    : Array.isArray(billingObj?.plans)
      ? billingObj.plans.filter((p): p is Record<string, unknown> => Boolean(asObj(p)))
      : undefined

  return {
    workspace_id: workspaceId,
    env: opts.env,
    plan: {
      id: planId,
      name: planName,
      status: planStatus,
      ...(interval ? { interval } : {}),
      ...(currentPeriodEnd ? { current_period_end: currentPeriodEnd } : {}),
    },
    quotas: {
      apps,
      seats,
      monthly_events: monthlyEvents,
    },
    patrol_credits: {
      balance,
      monthly_included: monthlyIncluded,
      ...(usedThisPeriod !== null ? { used_this_period: usedThisPeriod } : {}),
    },
    billing_url: billingUrl,
    upgrade_url: billingUrl,
    ...(rawPlans && rawPlans.length > 0 ? { plans: rawPlans } : {}),
  }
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
  id: 'console.workspace.list',
  path: ['console', 'workspace', 'list'],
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
  examples: ['aisaaskit console workspace list --json'],
}

const WORKSPACE_USE_SPEC: CommandSpec = {
  id: 'console.workspace.use',
  path: ['console', 'workspace', 'use'],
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
    'aisaaskit console workspace use acme --json',
    'aisaaskit console workspace use ws_acme --json',
  ],
}

const WORKSPACE_CREATE_SPEC: CommandSpec = {
  id: 'console.workspace.create',
  path: ['console', 'workspace', 'create'],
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
    'aisaaskit console workspace create "Acme Corp" --slug acme --use --json',
  ],
}

const WORKSPACE_MEMBERS_SPEC: CommandSpec = {
  id: 'console.workspace.members',
  path: ['console', 'workspace', 'members'],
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
    'aisaaskit console workspace members --json',
    'aisaaskit console workspace members --workspace ws_acme --json',
  ],
}

const WORKSPACE_INVITE_SPEC: CommandSpec = {
  id: 'console.workspace.invite',
  path: ['console', 'workspace', 'invite'],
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
  risk: 'high',
  permissions: ['workspace.invite'],
  confirmation: 'required',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inviting a teammate to an AISaaS Console workspace with least-privilege RBAC'],
  avoidWhen: [],
  examples: [
    'aisaaskit console workspace invite dev@acme.com --role developer --projects app-a,app-b --envs sandbox,production --json',
    'aisaaskit console workspace invite ops@acme.com --role growth_operator --projects * --envs * --workspace ws_acme --json',
  ],
}

const WORKSPACE_BILLING_SPEC: CommandSpec = {
  id: 'console.workspace.billing',
  path: ['console', 'workspace', 'billing'],
  summary:
    'Inspect active AISaaS Console commercial plan, usage quotas (apps, seats, monthly /e events), and Patrol/GEO credit balance',
  inputSchema: {
    type: 'object',
    properties: {
      workspace: {
        type: 'string',
        description: 'Optional workspace ID or slug (passed as ?workspace=<id> when specified)',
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
      workspace_id: { type: ['string', 'null'] },
      env: { type: 'string' },
      plan: { type: 'object' },
      quotas: { type: 'object' },
      patrol_credits: { type: 'object' },
      billing_url: { type: 'string' },
      upgrade_url: { type: 'string' },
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
  useWhen: [
    'Checking active AISaaS Console plan tier, apps/seats/events quotas, Patrol & GEO credit balance, and billing upgrade link',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit console workspace billing --json',
    'aisaaskit console workspace billing --workspace ws_acme --env production --json',
  ],
}

export function registerWorkspaceService(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')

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

      return okResult('console.workspace.list', {
        active_workspace: activeWorkspace ?? null,
        count: rows.length,
        workspaces: rows,
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  registry.register(WORKSPACE_USE_SPEC, async (ctx) => {
    const target = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'workspace') ?? '').trim()
    if (!target) {
      throw new CliExecutionError({
        code: 'MISSING_WORKSPACE',
        category: 'args',
        reason: 'Missing required workspace slug or ID.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Usage: aisaaskit console workspace use <slug-or-id>',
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
          hint: 'Run `aisaaskit console workspace list --json` to inspect accessible workspaces.',
        })
      }

      const saved = setActiveContextWorkspace(matched.workspace_id, {
        contextName: conn.contextName,
        dashboardUrl: conn.baseUrl,
        token: conn.token,
        defaultEnv: conn.env,
        allowInsecureHttp: conn.allowInsecureHttp,
      })

      const notices = !saved.persisted
        ? [
            `Skipped updating active profile "${saved.context_name}" (${saved.profile.dashboard_url}) because --url points to a different origin (${conn.baseUrl}). Add a profile for ${conn.baseUrl} or pass --context to persist this workspace.`,
          ]
        : undefined

      return okResult(
        'console.workspace.use',
        {
          active_workspace: saved.persisted
            ? matched.workspace_id
            : (saved.profile.workspace ?? null),
          selected_workspace: matched.workspace_id,
          active_context: saved.context_name,
          created_default_context: saved.created_default,
          profile_updated: saved.persisted,
          config_path: saved.config_path,
          workspace: {
            workspace_id: matched.workspace_id,
            slug: matched.slug,
            name: matched.name,
            role: matched.role ?? null,
            ...(matched.plan !== undefined ? { plan: matched.plan } : {}),
          },
          context: maskContextProfile(saved.profile),
        },
        notices ? { notices } : undefined,
      )
    } catch (err) {
      wrapWorkspaceError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  registry.register(WORKSPACE_CREATE_SPEC, async (ctx) => {
    const name = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'name') ?? '').trim()
    if (!name) {
      throw new CliExecutionError({
        code: 'MISSING_WORKSPACE_NAME',
        category: 'args',
        reason: 'Missing required workspace name.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Usage: aisaaskit console workspace create <name> [--slug <slug>] [--use]',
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
          defaultEnv: conn.env,
          allowInsecureHttp: conn.allowInsecureHttp,
        })
        const notices = !saved.persisted
          ? [
              `Skipped updating active profile "${saved.context_name}" (${saved.profile.dashboard_url}) because --url points to a different origin (${conn.baseUrl}). Add a profile for ${conn.baseUrl} or pass --context to activate this workspace.`,
            ]
          : undefined
        return okResult(
          'console.workspace.create',
          {
            workspace: created,
            activated: saved.persisted,
            active_context: saved.context_name,
            config_path: saved.config_path,
            context: maskContextProfile(saved.profile),
          },
          notices ? { notices } : undefined,
        )
      }

      return okResult('console.workspace.create', {
        workspace: created,
        activated: false,
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  }, { service: 'console', owner: 'builtin' })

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

      return okResult('console.workspace.members', {
        workspace_id: workspaceId,
        count: members.length,
        members,
      })
    } catch (err) {
      wrapWorkspaceError(err)
    }
  }, { service: 'console', owner: 'builtin' })

  registry.register(WORKSPACE_INVITE_SPEC, async (ctx) => {
    const email = (ctx.positionals[0] ?? getStringFlag(ctx.flags, 'email') ?? '').trim()
    if (!email) {
      throw new CliExecutionError({
        code: 'MISSING_EMAIL',
        category: 'args',
        reason: 'Missing required invitee email address.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: 'Usage: aisaaskit console workspace invite <email> [--role <maintainer|developer|growth_operator|viewer>] [--projects <csv|*>] [--envs <csv|*>] [--workspace <id-or-slug>]',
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
      return okResult('console.workspace.invite', {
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
  }, { service: 'console', owner: 'builtin' })

  registry.register(WORKSPACE_BILLING_SPEC, async (ctx) => {
    const explicitWorkspace = getStringFlag(ctx.flags, 'workspace')?.trim() || undefined
    const conn = resolveWorkspaceConnection(ctx)
    try {
      const path = explicitWorkspace
        ? `/v1/console/billing/plans?workspace=${encodeURIComponent(explicitWorkspace)}`
        : '/v1/console/billing/plans'
      const raw = await requestWorkspaceApi<Record<string, unknown>>(conn, 'GET', path)
      const normalized = normalizeWorkspaceBillingPayload(raw, {
        consoleUrl: conn.baseUrl,
        env: conn.env,
        workspaceId: explicitWorkspace ?? conn.workspaceId,
      })
      return okResult('console.workspace.billing', normalized)
    } catch (err) {
      wrapWorkspaceError(err)
    }
  }, { service: 'console', owner: 'builtin' })
}
