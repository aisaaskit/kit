import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  applyContextProfileToEnv,
  resolveActiveWorkspaceId,
  runCli,
  setActiveContextWorkspace,
} from '../index.js'
import { isTransientWranglerDeployError } from '../services/project/deploy/index.js'

const tempDirs: string[] = []
const ENV_KEYS = [
  'XDG_CONFIG_HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_CONTEXT',
  'AISAAS_WORKSPACE',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
] as const

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const SAMPLE_WORKSPACES = [
  {
    workspace_id: 'ws_acme',
    slug: 'acme',
    name: 'Acme Corp',
    role: 'owner',
    plan: 'pro',
    member_count: 4,
    project_count: 6,
  },
  {
    workspace_id: 'ws_beta',
    slug: 'beta-labs',
    name: 'Beta Labs',
    role: 'developer',
    plan: 'starter',
    member_count: 2,
    project_count: 1,
  },
]

const SECRET_BEARER = 'tok_live_ws_super_secret_987654321'

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.XDG_CONFIG_HOME = makeTempDir('aisaas-xdg-ws-')
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const key of ENV_KEYS) {
    const val = savedEnv[key]
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function seedContext(opts?: { workspace?: string; url?: string; token?: string }): Promise<void> {
  const args = [
    'console',
    'profile',
    'add',
    'prod',
    '--url',
    opts?.url ?? 'https://cp.example.test',
    '--token',
    opts?.token ?? SECRET_BEARER,
    '--use',
    '--json',
  ]
  if (opts?.workspace) {
    args.push('--workspace', opts.workspace)
  }
  const res = await runCli(args)
  expect(res.exitCode).toBe(EXIT_CODES.OK)
}

describe('v0.2.24 Workspace CLI, Context workspace binding & Wrangler auth-server retry', () => {
  describe('1. Context workspace persistence & helpers', () => {
    it('persists --workspace ws_acme in XDG_CONFIG_HOME/aisaas/config.json and exposes it in context show/list', async () => {
      const addRes = await runCli([
        'console',
        'profile',
        'add',
        'acme-prod',
        '--url',
        'https://cp.example.test',
        '--workspace',
        'ws_acme',
        '--token',
        SECRET_BEARER,
        '--use',
        '--json',
      ])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)
      expect(addRes.stdout).not.toContain(SECRET_BEARER)

      const addData = JSON.parse(addRes.stdout).data as {
        config_path: string
        context: { name: string; workspace?: string; has_token: boolean; token?: string }
      }
      expect(addData.config_path).toBe(join(process.env.XDG_CONFIG_HOME!, 'aisaas', 'config.json'))
      expect(existsSync(addData.config_path)).toBe(true)
      expect(addData.context.workspace).toBe('ws_acme')
      expect(addData.context.token).toBeUndefined()

      // context show exposes workspace
      const showRes = await runCli(['console', 'profile', 'show', '--json'])
      expect(showRes.exitCode).toBe(EXIT_CODES.OK)
      expect(showRes.stdout).not.toContain(SECRET_BEARER)
      const showData = JSON.parse(showRes.stdout).data as {
        context: { name: string; workspace?: string }
      }
      expect(showData.context.name).toBe('acme-prod')
      expect(showData.context.workspace).toBe('ws_acme')

      // context list exposes workspace
      const listRes = await runCli(['console', 'profile', 'list', '--json'])
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      const listData = JSON.parse(listRes.stdout).data as {
        contexts: Array<{ name: string; workspace?: string; active: boolean }>
      }
      expect(listData.contexts[0]).toMatchObject({
        name: 'acme-prod',
        workspace: 'ws_acme',
        active: true,
      })

      // resolveActiveWorkspaceId honors explicitFlag > activeContext.workspace > undefined
      expect(resolveActiveWorkspaceId()).toBe('ws_acme')
      expect(resolveActiveWorkspaceId('ws_override')).toBe('ws_override')

      // setActiveContextWorkspace updates persisted config.json
      const updated = setActiveContextWorkspace('ws_beta')
      expect(updated.context_name).toBe('acme-prod')
      expect(updated.created_default).toBe(false)
      expect(updated.profile.workspace).toBe('ws_beta')
      expect(resolveActiveWorkspaceId()).toBe('ws_beta')

      const persisted = JSON.parse(readFileSync(addData.config_path, 'utf8')) as {
        contexts: Record<string, { workspace?: string }>
      }
      expect(persisted.contexts['acme-prod']?.workspace).toBe('ws_beta')
    })

    it('creates a default context safely when setActiveContextWorkspace runs under env fallback', () => {
      expect(resolveActiveWorkspaceId()).toBeUndefined()

      process.env.AISAAS_CONTROL_URL = 'https://env-cp.example.test'
      process.env.AISAAS_CONTROL_TOKEN = SECRET_BEARER

      const res = setActiveContextWorkspace('ws_env_team')
      expect(res.created_default).toBe(true)
      expect(res.context_name).toBe('default')
      expect(res.profile.dashboard_url).toBe('https://env-cp.example.test')
      expect(res.profile.workspace).toBe('ws_env_team')
      expect(resolveActiveWorkspaceId()).toBe('ws_env_team')
    })
  })

  describe('2. workspace list & workspace use', () => {
    it('lists accessible workspaces, marks active workspace, and never leaks auth token', async () => {
      await seedContext({ workspace: 'ws_acme' })

      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input)
        expect(url).toBe('https://cp.example.test/v1/workspaces')
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${SECRET_BEARER}`)
        return jsonResponse({ workspaces: SAMPLE_WORKSPACES })
      })

      const res = await runCli(['console', 'workspace', 'list', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(res.stdout).not.toContain(SECRET_BEARER)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      const body = JSON.parse(res.stdout) as {
        ok: boolean
        data: {
          active_workspace: string | null
          count: number
          workspaces: Array<{
            workspace_id: string
            slug: string
            name: string
            role: string
            active: boolean
          }>
        }
      }
      expect(body.ok).toBe(true)
      expect(body.data.active_workspace).toBe('ws_acme')
      expect(body.data.count).toBe(2)
      expect(body.data.workspaces[0]).toMatchObject({
        workspace_id: 'ws_acme',
        slug: 'acme',
        name: 'Acme Corp',
        role: 'owner',
        active: true,
      })
      expect(body.data.workspaces[1]).toMatchObject({
        workspace_id: 'ws_beta',
        slug: 'beta-labs',
        name: 'Beta Labs',
        role: 'developer',
        active: false,
      })

      // Human-readable output renders workspace table cleanly
      const human = await runCli(['console', 'workspace', 'list'])
      expect(human.exitCode).toBe(EXIT_CODES.OK)
      expect(human.stdout).toContain('AISaaS Workspaces')
      expect(human.stdout).toContain('ws_acme')
      expect(human.stdout).toContain('beta-labs')
      expect(human.stdout).not.toContain(SECRET_BEARER)
    })

    it('switches active workspace by slug and by workspace_id, and rejects unknown workspaces', async () => {
      await seedContext()

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        expect(String(input)).toBe('https://cp.example.test/v1/workspaces')
        return jsonResponse({ workspaces: SAMPLE_WORKSPACES })
      })

      // Switch by slug ("beta-labs") -> saves workspace_id ("ws_beta")
      const bySlug = await runCli(['console', 'workspace', 'use', 'beta-labs', '--json'])
      expect(bySlug.exitCode).toBe(EXIT_CODES.OK)
      expect(bySlug.stdout).not.toContain(SECRET_BEARER)
      const bySlugData = JSON.parse(bySlug.stdout).data as {
        active_workspace: string
        active_context: string
        workspace: { workspace_id: string; slug: string }
        context: { workspace: string; token?: string }
      }
      expect(bySlugData.active_workspace).toBe('ws_beta')
      expect(bySlugData.active_context).toBe('prod')
      expect(bySlugData.workspace.workspace_id).toBe('ws_beta')
      expect(bySlugData.context.workspace).toBe('ws_beta')
      expect(bySlugData.context.token).toBeUndefined()
      expect(resolveActiveWorkspaceId()).toBe('ws_beta')

      // Switch by workspace_id ("ws_acme")
      const byId = await runCli(['console', 'workspace', 'use', 'ws_acme', '--json'])
      expect(byId.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(byId.stdout).data.active_workspace).toBe('ws_acme')
      expect(resolveActiveWorkspaceId()).toBe('ws_acme')

      // Reject unknown workspace with WORKSPACE_NOT_FOUND
      const missing = await runCli(['console', 'workspace', 'use', 'does-not-exist', '--json'])
      expect(missing.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const errBody = JSON.parse(missing.stdout) as { ok: boolean; error: { code: string } }
      expect(errBody.ok).toBe(false)
      expect(errBody.error.code).toBe('WORKSPACE_NOT_FOUND')
      // Active workspace unchanged on failure
      expect(resolveActiveWorkspaceId()).toBe('ws_acme')
    })
  })

  describe('3. workspace create', () => {
    it('creates a workspace via POST /v1/workspaces and activates it only when --use is passed', async () => {
      await seedContext({ workspace: 'ws_acme' })

      const calls: Array<{ url: string; method: string; body: unknown }> = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ url: String(input), method: init?.method ?? 'GET', body: parsedBody })
        const slug = (parsedBody as { slug?: string })?.slug ?? 'generated'
        return jsonResponse(
          {
            workspace: {
              workspace_id: `ws_${slug}`,
              slug,
              name: (parsedBody as { name: string }).name,
              role: 'owner',
              plan: 'free',
            },
          },
          201,
        )
      })

      // Without --use -> active workspace stays ws_acme
      const c1 = await runCli(['console', 'workspace', 'create', 'Staging Org', '--slug', 'staging-org', '--json'])
      expect(c1.exitCode).toBe(EXIT_CODES.OK)
      const d1 = JSON.parse(c1.stdout).data as {
        workspace: { workspace_id: string; slug: string; name: string }
        activated: boolean
      }
      expect(d1.workspace).toMatchObject({
        workspace_id: 'ws_staging-org',
        slug: 'staging-org',
        name: 'Staging Org',
      })
      expect(d1.activated).toBe(false)
      expect(resolveActiveWorkspaceId()).toBe('ws_acme')

      // With --use -> updates active context workspace
      const c2 = await runCli(['console', 'workspace', 'create', 'Gamma Labs', '--slug', 'gamma', '--use', '--json'])
      expect(c2.exitCode).toBe(EXIT_CODES.OK)
      expect(c2.stdout).not.toContain(SECRET_BEARER)
      const d2 = JSON.parse(c2.stdout).data as {
        workspace: { workspace_id: string }
        activated: boolean
        active_context: string
        context: { workspace: string; token?: string }
      }
      expect(d2.activated).toBe(true)
      expect(d2.active_context).toBe('prod')
      expect(d2.context.workspace).toBe('ws_gamma')
      expect(d2.context.token).toBeUndefined()
      expect(resolveActiveWorkspaceId()).toBe('ws_gamma')

      expect(calls).toEqual([
        {
          url: 'https://cp.example.test/v1/workspaces',
          method: 'POST',
          body: { name: 'Staging Org', slug: 'staging-org' },
        },
        {
          url: 'https://cp.example.test/v1/workspaces',
          method: 'POST',
          body: { name: 'Gamma Labs', slug: 'gamma' },
        },
      ])
    })
  })

  describe('4. workspace members', () => {
    it('resolves workspace precedence (explicit flag > active context > first workspace > ws_default)', async () => {
      await seedContext({ workspace: 'ws_acme' })

      const requestedUrls: string[] = []
      let workspacesToReturn = SAMPLE_WORKSPACES

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input)
        requestedUrls.push(url)
        if (url.endsWith('/v1/workspaces')) {
          return jsonResponse({ workspaces: workspacesToReturn })
        }
        return jsonResponse({
          members: [
            {
              user_id: 'usr_1',
              email: 'alice@acme.test',
              name: 'Alice',
              role: 'owner',
              projects: ['*'],
              envs: ['*'],
            },
          ],
        })
      })

      // 1. Uses active context workspace (ws_acme)
      const fromCtx = await runCli(['console', 'workspace', 'members', '--json'])
      expect(fromCtx.exitCode).toBe(EXIT_CODES.OK)
      const dCtx = JSON.parse(fromCtx.stdout).data as {
        workspace_id: string
        count: number
        members: Array<{ user_id: string; email: string; role: string }>
      }
      expect(dCtx.workspace_id).toBe('ws_acme')
      expect(dCtx.count).toBe(1)
      expect(dCtx.members[0]).toMatchObject({
        user_id: 'usr_1',
        email: 'alice@acme.test',
        role: 'owner',
      })

      // 2. Explicit --workspace overrides active context
      const fromFlag = await runCli(['console', 'workspace', 'members', '--workspace', 'ws_beta', '--json'])
      expect(fromFlag.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(fromFlag.stdout).data.workspace_id).toBe('ws_beta')

      // 3. No active workspace -> picks first workspace from GET /v1/workspaces
      await runCli([
        'console',
        'profile',
        'add',
        'unbound',
        '--url',
        'https://cp.example.test',
        '--token',
        SECRET_BEARER,
        '--use',
        '--json',
      ])
      const fromFirst = await runCli(['console', 'workspace', 'members', '--json'])
      expect(fromFirst.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(fromFirst.stdout).data.workspace_id).toBe('ws_acme')

      // 4. Empty workspace list -> falls back to ws_default
      workspacesToReturn = []
      const fromDefault = await runCli(['console', 'workspace', 'members', '--json'])
      expect(fromDefault.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(fromDefault.stdout).data.workspace_id).toBe('ws_default')

      expect(requestedUrls).toEqual([
        'https://cp.example.test/v1/workspaces/ws_acme/members',
        'https://cp.example.test/v1/workspaces/ws_beta/members',
        'https://cp.example.test/v1/workspaces',
        'https://cp.example.test/v1/workspaces/ws_acme/members',
        'https://cp.example.test/v1/workspaces',
        'https://cp.example.test/v1/workspaces/ws_default/members',
      ])
    })
  })

  describe('5. workspace invite', () => {
    it('sends scoped invitations with default & explicit role/projects/envs, validates inputs, and never leaks auth token', async () => {
      await seedContext({ workspace: 'ws_acme' })

      const requests: Array<{ url: string; method: string; body: unknown }> = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        requests.push({ url: String(input), method: init?.method ?? 'GET', body })
        const b = body as { email: string; role: string }
        return jsonResponse(
          {
            invitation: {
              invite_id: 'inv_123456',
              email: b.email,
              role: b.role,
              expires_at: '2026-12-29T16:00:00Z',
            },
            invite_token: 'raw_invite_tok_xyz',
            invite_url: 'https://cp.example.test/invite/inv_123456',
          },
          201,
        )
      })

      // Without --yes -> blocked with CONFIRMATION_REQUIRED (P1-3 high-risk gate)
      const blockedInvite = await runCli(['console', 'workspace', 'invite', '--env', 'production', 'dev@acme.test', '--json'])
      expect(blockedInvite.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(blockedInvite.stdout).error?.code).toBe('CONFIRMATION_REQUIRED')

      // Default role = developer
      const defInvite = await runCli(['console', 'workspace', 'invite', '--env', 'production', '--yes', 'dev@acme.test', '--json'])
      expect(defInvite.exitCode).toBe(EXIT_CODES.OK)
      expect(defInvite.stdout).not.toContain(SECRET_BEARER)
      const defData = JSON.parse(defInvite.stdout).data as {
        workspace_id: string
        invite_id: string
        email: string
        role: string
        expires_at: string
        invite_url: string
      }
      expect(defData).toMatchObject({
        workspace_id: 'ws_acme',
        invite_id: 'inv_123456',
        email: 'dev@acme.test',
        role: 'developer',
        expires_at: '2026-12-29T16:00:00Z',
        invite_url: 'https://cp.example.test/invite/inv_123456',
      })

      // Explicit --role, --projects, --envs, --workspace
      const scopedInvite = await runCli([
        'console', 'workspace',
        'invite', '--env', 'production', '--yes',
        'ops@acme.test',
        '--role',
        'growth_operator',
        '--projects',
        'app-a,app-b',
        '--envs',
        'sandbox,production',
        '--workspace',
        'ws_beta',
        '--json',
      ])
      expect(scopedInvite.exitCode).toBe(EXIT_CODES.OK)
      expect(scopedInvite.stdout).not.toContain(SECRET_BEARER)

      // Wildcard --projects * --envs *
      const wildcardInvite = await runCli([
        'console', 'workspace',
        'invite', '--env', 'production', '--yes',
        'lead@acme.test',
        '--role',
        'maintainer',
        '--projects',
        '*',
        '--envs',
        '*',
        '--json',
      ])
      expect(wildcardInvite.exitCode).toBe(EXIT_CODES.OK)

      expect(requests).toEqual([
        {
          url: 'https://cp.example.test/v1/workspaces/ws_acme/invitations',
          method: 'POST',
          body: { email: 'dev@acme.test', role: 'developer' },
        },
        {
          url: 'https://cp.example.test/v1/workspaces/ws_beta/invitations',
          method: 'POST',
          body: {
            email: 'ops@acme.test',
            role: 'growth_operator',
            projects: ['app-a', 'app-b'],
            envs: ['sandbox', 'production'],
          },
        },
        {
          url: 'https://cp.example.test/v1/workspaces/ws_acme/invitations',
          method: 'POST',
          body: {
            email: 'lead@acme.test',
            role: 'maintainer',
            projects: ['*'],
            envs: ['*'],
          },
        },
      ])

      // Invalid role rejected without network call
      const badRole = await runCli([
        'console', 'workspace',
        'invite', '--env', 'production',
        'bad@acme.test',
        '--role',
        'superadmin',
        '--json',
      ])
      expect(badRole.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badRole.stdout).ok).toBe(false)

      // Invalid email rejected without network call
      const badEmail = await runCli([
        'console', 'workspace',
        'invite', '--env', 'production', '--yes',
        'not-an-email',
        '--role',
        'viewer',
        '--json',
      ])
      expect(badEmail.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badEmail.stdout).error.code).toBe('INVALID_EMAIL')
      expect(requests).toHaveLength(3)
    })
  })

  describe('6. Progressive discovery & help wiring', () => {
    it('exposes console workspace resource and all 6 subcommands via schema & --help', async () => {
      const catalog = await runCli(['schema', '--json'])
      expect(catalog.exitCode).toBe(EXIT_CODES.OK)
      const catalogServices = (
        JSON.parse(catalog.stdout).data as {
          services: Array<{ service: string; groups: string[] }>
        }
      ).services
      const services = catalogServices.map((s) => s.service)
      expect(services).toContain('console')
      expect(services).not.toContain('platform')
      expect(services).not.toContain('workspace')
      const consoleSvc = catalogServices.find((s) => s.service === 'console')
      expect(consoleSvc?.groups).toContain('workspace')

      const wsSchema = await runCli(['schema', 'console workspace', '--json'])
      expect(wsSchema.exitCode).toBe(EXIT_CODES.OK)
      const wsData = JSON.parse(wsSchema.stdout).data as {
        level: string
        service: string
        resource: string
        commands: Array<{ id: string; path: string }>
      }
      expect(wsData.level).toBe('resource')
      expect(wsData.service).toBe('console')
      expect(wsData.resource).toBe('console workspace')
      expect(wsData.commands.map((c) => c.id)).toEqual([
        'console.workspace.billing',
        'console.workspace.create',
        'console.workspace.invite',
        'console.workspace.list',
        'console.workspace.members',
        'console.workspace.use',
      ])

      const helpOut = await runCli(['console', 'workspace', '--help'])
      expect(helpOut.exitCode).toBe(EXIT_CODES.OK)
      expect(helpOut.stdout).toContain('console workspace list')
      expect(helpOut.stdout).toContain('console workspace invite')
      expect(helpOut.stdout).toContain('console workspace billing')
    })
  })

  describe('7. Wrangler transient auth-server error retry detection', () => {
    it('treats "Cloudflare auth server could not be reached" (case-insensitive) as transient retryable', () => {
      expect(
        isTransientWranglerDeployError(
          '✘ [ERROR] Cloudflare auth server could not be reached. Please check your internet connection.',
        ),
      ).toBe(true)
      expect(
        isTransientWranglerDeployError('the cloudflare auth server could not be reached'),
      ).toBe(true)
      expect(
        isTransientWranglerDeployError('CLOUDFLARE AUTH SERVER COULD NOT BE REACHED'),
      ).toBe(true)

      // Permanent auth failures remain non-transient
      expect(isTransientWranglerDeployError('Authentication error [code: 10000]')).toBe(false)
      expect(isTransientWranglerDeployError('Invalid API token')).toBe(false)
    })
  })

  describe('8. control deploy/status --adapter override & AISAAS_CONSOLE_* env aliases', () => {
    it('honors --adapter vercel on a cloudflare-initialized control dir for control deploy --dry-run and control status', async () => {
      const ctrlDir = makeTempDir('aisaas-ctrl-adapter-override-')
      writeFileSync(
        join(ctrlDir, 'control.config.json'),
        JSON.stringify(
          {
            schema_version: 1,
            name: 'cf-ctrl',
            adapter: 'cloudflare',
            domain: 'console.acme.test',
            sandbox_domain: 'console-sandbox.acme.test',
            workspace_mode: 'self-hosted',
            created_at: '2026-12-22T00:00:00.000Z',
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(ctrlDir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'cf-ctrl-sandbox',
            d1_databases: [
              {
                binding: 'DB',
                database_name: 'cf-ctrl-sandbox',
                database_id: '11111111-2222-3333-4444-555555555555',
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      )

      // control status --adapter vercel uses the vercel adapter (NOT cloudflare)
      const statusRes = await runCli([
        'console',
        'status',
        '--dir',
        ctrlDir,
        '--adapter',
        'vercel',
        '--json',
      ])
      expect(statusRes.exitCode).toBe(EXIT_CODES.OK)
      const statusData = JSON.parse(statusRes.stdout).data as {
        adapter: string
        wrangler_path: string | null
        ready: boolean
        blockers: string[]
      }
      expect(statusData.adapter).toBe('vercel')
      expect(statusData.wrangler_path).toBeNull()
      expect(statusData.ready).toBe(false)
      expect(statusData.blockers.join(' ')).toContain('vercel')

      // control deploy --adapter vercel --dry-run rejects via vercel adapter instead of outputting a Cloudflare wrangler deploy plan
      const deployRes = await runCli([
        'console',
        'deploy',
        '--dir',
        ctrlDir,
        '--adapter',
        'vercel',
        '--dry-run',
        '--json',
      ])
      expect(deployRes.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      const deployBody = JSON.parse(deployRes.stdout) as {
        ok: boolean
        error: { code: string; reason: string }
        data?: { migrations_command?: string[]; deploy_command?: string[] }
      }
      expect(deployBody.ok).toBe(false)
      expect(deployBody.error.code).toBe('ADAPTER_NOT_YET_SUPPORTED')
      expect(deployBody.error.reason).toContain('vercel')
      expect(deployRes.stdout).not.toContain('wrangler deploy')
      expect(deployBody.data?.deploy_command).toBeUndefined()
    })

    it('honors AISAAS_CONSOLE_URL and AISAAS_CONSOLE_TOKEN aliases seamlessly in workspace list, whoami, and applyContextProfileToEnv', async () => {
      process.env.AISAAS_CONSOLE_URL = 'https://console.aisaaskit.app'
      process.env.AISAAS_CONSOLE_TOKEN = SECRET_BEARER
      // Legacy fallback values should have lower precedence than AISAAS_CONSOLE_*
      process.env.AISAAS_DASHBOARD_URL = 'https://legacy-dashboard.example.test'
      process.env.AISAAS_CONTROL_TOKEN = 'tok_legacy_lower_priority'

      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        expect(String(input)).toBe('https://console.aisaaskit.app/v1/workspaces')
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${SECRET_BEARER}`)
        return jsonResponse({ workspaces: SAMPLE_WORKSPACES })
      })

      const wsRes = await runCli(['console', 'workspace', 'list', '--json'])
      expect(wsRes.exitCode).toBe(EXIT_CODES.OK)
      expect(wsRes.stdout).not.toContain(SECRET_BEARER)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const wsData = JSON.parse(wsRes.stdout).data as {
        count: number
        workspaces: Array<{ workspace_id: string }>
      }
      expect(wsData.count).toBe(2)
      expect(wsData.workspaces[0]?.workspace_id).toBe('ws_acme')

      // whoami prioritizes AISAAS_CONSOLE_URL and recognizes AISAAS_CONSOLE_TOKEN
      const whoRes = await runCli(['whoami', '--json'])
      expect(whoRes.exitCode).toBe(EXIT_CODES.OK)
      const whoData = JSON.parse(whoRes.stdout).data as {
        authenticated: boolean
        dashboard_url: string | null
      }
      expect(whoData.authenticated).toBe(true)
      expect(whoData.dashboard_url).toBe('https://console.aisaaskit.app')

      // applyContextProfileToEnv preserves explicit AISAAS_CONSOLE_* caller overrides
      const overrideEnv: NodeJS.ProcessEnv = {
        AISAAS_CONSOLE_URL: 'https://console-override.example.test',
        AISAAS_CONSOLE_TOKEN: 'tok_console_override_1234',
      }
      applyContextProfileToEnv(
        {
          name: 'prod',
          dashboard_url: 'https://profile.example.test',
          token: 'tok_profile_should_not_win',
          updated_at: '2026-12-22T00:00:00.000Z',
        },
        overrideEnv,
      )
      expect(overrideEnv.AISAAS_CONSOLE_URL).toBe('https://console-override.example.test')
      expect(overrideEnv.AISAAS_DASHBOARD_URL).toBe('https://console-override.example.test')
      expect(overrideEnv.AISAAS_CONTROL_URL).toBe('https://console-override.example.test')
      expect(overrideEnv.AISAAS_CONSOLE_TOKEN).toBe('tok_console_override_1234')
      expect(overrideEnv.AISAAS_CONTROL_TOKEN).toBe('tok_console_override_1234')
      expect(overrideEnv.AISAAS_BOOTSTRAPPED_URL).toBeUndefined()
      expect(overrideEnv.AISAAS_BOOTSTRAPPED_TOKEN).toBeUndefined()
    })
  })
})
