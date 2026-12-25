import type { ActorTenant, UserActor } from './auth.js'

function build(
  id: string,
  extra: { email?: string | null; role?: string | null; plan?: string | null; tenant?: ActorTenant },
): UserActor {
  return {
    kind: 'user',
    key: `user:${id}`,
    userId: id,
    ...(extra.email ? { email: extra.email } : {}),
    role: extra.role === 'admin' ? 'admin' : 'user',
    plan: extra.plan || 'free',
    ...(extra.tenant ? { tenant: extra.tenant } : {}),
  }
}

function orgTenant(id?: string | null, role?: string | null): ActorTenant | undefined {
  return id ? { id, kind: 'org', role: role || 'member' } : undefined
}

export interface BetterAuthSessionLike {
  user: { id: string; email?: string | null; role?: string | null; plan?: string | null }
  session?: { activeOrganizationId?: string | null; activeOrganizationRole?: string | null } | null
  member?: { role?: string | null } | null
}

export function actorFromBetterAuth(s: BetterAuthSessionLike): UserActor {
  const orgId = s.session?.activeOrganizationId
  return build(s.user.id, {
    email: s.user.email,
    role: s.user.role,
    plan: s.user.plan,
    tenant: orgTenant(orgId, s.member?.role ?? s.session?.activeOrganizationRole),
  })
}

export interface ClerkAuthLike {
  userId: string
  orgId?: string | null
  orgRole?: string | null
  sessionClaims?: { email?: string | null; metadata?: { role?: string; plan?: string } } | null
}

export function actorFromClerk(a: ClerkAuthLike): UserActor {
  const meta = a.sessionClaims?.metadata
  return build(a.userId, {
    email: a.sessionClaims?.email,
    role: meta?.role,
    plan: meta?.plan,
    tenant: orgTenant(a.orgId, a.orgRole?.replace(/^org:/, '')),
  })
}

export interface SupabaseUserLike {
  id: string
  email?: string | null
  app_metadata?: Record<string, unknown> | null
  user_metadata?: Record<string, unknown> | null
}

export function actorFromSupabase(u: SupabaseUserLike): UserActor {
  const app = u.app_metadata ?? {}
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
  return build(u.id, {
    email: u.email,
    role: str(app.role),
    plan: str(app.plan),
    tenant: orgTenant(str(app.org_id), str(app.org_role)),
  })
}

export interface JwtClaimMapping {
  userId?: string
  email?: string
  role?: string
  plan?: string
  orgId?: string
  orgRole?: string
}

export function actorFromGenericJwtClaims(
  claims: Record<string, unknown>,
  mapping: JwtClaimMapping = {},
): UserActor {
  const m = { userId: 'sub', email: 'email', role: 'role', plan: 'plan', orgId: 'org_id', orgRole: 'org_role', ...mapping }
  const str = (k: string) => (typeof claims[k] === 'string' ? (claims[k] as string) : undefined)
  const id = str(m.userId)
  if (!id) throw new Error(`JWT claim "${m.userId}" missing`)
  return build(id, {
    email: str(m.email),
    role: str(m.role),
    plan: str(m.plan),
    tenant: orgTenant(str(m.orgId), str(m.orgRole)),
  })
}
