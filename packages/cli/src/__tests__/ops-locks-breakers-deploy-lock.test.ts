import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import {
  acquireProductionDeployCloudLock,
  releaseProductionDeployCloudLock,
} from '../services/project/deploy/index.js'

interface RecordedReq {
  method: string
  path: string
  query: string
  body: Record<string, unknown> | null
}

async function startMockConsole(opts?: {
  heldDeployKey?: string
  breakers?: Array<Record<string, unknown>>
  locks?: Array<Record<string, unknown>>
}) {
  const requests: RecordedReq[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null
      requests.push({
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.search,
        body,
      })

      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }

      if (req.method === 'GET' && url.pathname === '/v1/control/cluster/breakers') {
        return send(200, {
          ok: true,
          breakers: opts?.breakers ?? [
            {
              project_id: 'dtcshield',
              consecutive_failures: 3,
              threshold: 3,
              tripped: true,
              last_reason: 'host_verify_failed',
            },
          ],
        })
      }

      const resetMatch = url.pathname.match(/^\/v1\/control\/cluster\/breakers\/([^/]+)\/reset$/)
      if (req.method === 'POST' && resetMatch) {
        const projectId = decodeURIComponent(resetMatch[1]!)
        return send(200, {
          ok: true,
          breaker: {
            project_id: projectId,
            consecutive_failures: 0,
            tripped: false,
            reset_reason: body?.reason ?? null,
          },
        })
      }

      if (req.method === 'GET' && url.pathname === '/v1/control/locks') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const allLocks = opts?.locks ?? [
          {
            lock_key: 'repo:dtcshield',
            resource_key: 'repo:dtcshield',
            kind: 'write_scope',
            project_id: 'dtcshield',
            holder_id: 'coder-neon-01',
            fencing_token: 4,
            is_active: true,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          },
          {
            lock_key: 'deploy:anglecue:production',
            resource_key: 'deploy:anglecue:production',
            kind: 'deploy',
            project_id: 'anglecue',
            holder_id: 'cli:netcup:1234',
            fencing_token: 7,
            is_active: true,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          },
        ]
        const filtered = prefix
          ? allLocks.filter((l) => String(l.lock_key).startsWith(prefix))
          : allLocks
        return send(200, { locks: filtered })
      }

      if (req.method === 'POST' && url.pathname === '/v1/control/locks/acquire') {
        const key = String(body?.resource_key ?? body?.lock_key ?? '')
        if (opts?.heldDeployKey && key === opts.heldDeployKey) {
          return send(409, {
            error: 'lock_held',
            holder_id: 'patrol-daemon:netcup-01',
            expires_at: '2026-12-26T08:00:00.000Z',
            metadata: { ticket_id: 'TK-999' },
          })
        }
        return send(200, {
          lock_key: key,
          resource_key: key,
          lease_id: 'gl-12345678',
          fencing_token: 42,
          holder_id: body?.holder_id ?? 'cli:test',
          expires_at: new Date(Date.now() + 900_000).toISOString(),
        })
      }

      if (req.method === 'POST' && url.pathname === '/v1/control/locks/release') {
        return send(200, {
          ok: true,
          lock_key: body?.lock_key ?? body?.resource_key,
          fencing_token: body?.fencing_token ?? 42,
          released_at: new Date().toISOString(),
        })
      }

      return send(404, { error: 'not_found' })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

afterEach(() => {
  delete process.env.AISAAS_DEPLOY_LOCK_KEY
  delete process.env.AISAAS_DEPLOY_LOCK_FENCING_TOKEN
})

describe('CLI ops cluster breaker, ops lock list & production deploy cloud lock', () => {
  it('registers ops.cluster.breaker.list, ops.cluster.breaker.reset, and ops.lock.list in schema --json', async () => {
    const clusterOut = await runCli(['schema', 'ops cluster', '--json'], { disableTelemetry: true })
    expect(clusterOut.exitCode).toBe(0)
    const clusterParsed = JSON.parse(clusterOut.stdout) as {
      data?: { commands?: Array<{ id: string; path: string }> }
    }
    const clusterIds = new Set((clusterParsed.data?.commands ?? []).map((c) => c.id))
    expect(clusterIds.has('ops.cluster.breaker.list')).toBe(true)
    expect(clusterIds.has('ops.cluster.breaker.reset')).toBe(true)

    const lockOut = await runCli(['schema', 'ops lock', '--json'], { disableTelemetry: true })
    expect(lockOut.exitCode).toBe(0)
    const lockParsed = JSON.parse(lockOut.stdout) as {
      data?: { commands?: Array<{ id: string; path: string }> }
    }
    const lockIds = new Set((lockParsed.data?.commands ?? []).map((c) => c.id))
    expect(lockIds.has('ops.lock.list')).toBe(true)
  })

  it('supports ops cluster breaker list/reset and aliases breakers / breaker-reset', async () => {
    const consoleMock = await startMockConsole()
    try {
      // Standard command from Feishu card
      const listOut = await runCli(
        [
          'ops',
          'cluster',
          'breaker',
          'list',
          '--tripped-only',
          '--url',
          consoleMock.baseUrl,
          '--token',
          'tok-123',
          '--allow-insecure-http',
          '--json',
        ],
        { disableTelemetry: true },
      )
      expect(listOut.exitCode).toBe(0)
      const listJson = JSON.parse(listOut.stdout)
      expect(listJson.ok).toBe(true)
      expect(listJson.data.total_breakers).toBe(1)
      expect(listJson.data.tripped_breakers).toBe(1)
      expect(consoleMock.requests[0]?.path).toBe('/v1/control/cluster/breakers')
      expect(consoleMock.requests[0]?.query).toContain('tripped_only=1')

      // Alias: ops cluster breakers
      const aliasListOut = await runCli(
        [
          'ops',
          'cluster',
          'breakers',
          '--url',
          consoleMock.baseUrl,
          '--token',
          'tok-123',
          '--allow-insecure-http',
          '--json',
        ],
        { disableTelemetry: true },
      )
      expect(aliasListOut.exitCode).toBe(0)

      // Standard command: ops cluster breaker reset <projectId>
      const resetOut = await runCli(
        [
          'ops',
          'cluster',
          'breaker',
          'reset',
          'dtcshield',
          '--reason',
          'Fixed root cause',
          '--url',
          consoleMock.baseUrl,
          '--token',
          'tok-123',
          '--allow-insecure-http',
          '--json',
        ],
        { disableTelemetry: true },
      )
      expect(resetOut.exitCode).toBe(0)
      const resetJson = JSON.parse(resetOut.stdout)
      expect(resetJson.ok).toBe(true)
      expect(resetJson.data.breaker.tripped).toBe(false)
      const resetReq = consoleMock.requests.find((r) => r.path.endsWith('/dtcshield/reset'))
      expect(resetReq?.method).toBe('POST')
      expect(resetReq?.body?.reason).toBe('Fixed root cause')

      // Alias: ops cluster breaker-reset <projectId> --dry-run
      const aliasResetDry = await runCli(
        ['ops', 'cluster', 'breaker-reset', 'dtcshield', '--dry-run', '--json'],
        { disableTelemetry: true },
      )
      expect(aliasResetDry.exitCode).toBe(0)
      const dryJson = JSON.parse(aliasResetDry.stdout)
      expect(dryJson.data.dry_run).toBe(true)
      expect(dryJson.data.path).toBe('/v1/control/cluster/breakers/dtcshield/reset')
    } finally {
      await consoleMock.close()
    }
  })

  it('supports ops lock list --prefix and alias ops lock ls', async () => {
    const consoleMock = await startMockConsole()
    try {
      const out = await runCli(
        [
          'ops',
          'lock',
          'list',
          '--prefix',
          'repo:',
          '--url',
          consoleMock.baseUrl,
          '--token',
          'tok-123',
          '--allow-insecure-http',
          '--json',
        ],
        { disableTelemetry: true },
      )
      expect(out.exitCode).toBe(0)
      const parsed = JSON.parse(out.stdout)
      expect(parsed.ok).toBe(true)
      expect(parsed.data.total_locks).toBe(1)
      expect(parsed.data.locks[0].lock_key).toBe('repo:dtcshield')

      const aliasOut = await runCli(
        [
          'ops',
          'lock',
          'ls',
          '--url',
          consoleMock.baseUrl,
          '--token',
          'tok-123',
          '--allow-insecure-http',
          '--json',
        ],
        { disableTelemetry: true },
      )
      expect(aliasOut.exitCode).toBe(0)
      const aliasParsed = JSON.parse(aliasOut.stdout)
      expect(aliasParsed.data.total_locks).toBe(2)
    } finally {
      await consoleMock.close()
    }
  })

  it('acquires & releases production deploy lock, blocks on 409 lock_held, and honors host-managed lock env', async () => {
    const consoleMock = await startMockConsole({
      heldDeployKey: 'deploy:blocked-site:production',
    })
    try {
      // 1. Normal acquire & release
      const acq = await acquireProductionDeployCloudLock({
        projectId: 'dtcshield',
        env: 'production',
        planId: 'plan-production-0123456789',
        commitSha: 'abcdef1',
        dir: process.cwd(),
        flags: {
          url: consoleMock.baseUrl,
          token: 'tok-123',
          'allow-insecure-http': true,
        },
      })
      expect(acq.lock).not.toBeNull()
      expect(acq.lock?.lockKey).toBe('deploy:dtcshield:production')
      expect(acq.lock?.fencingToken).toBe(42)

      const released = await releaseProductionDeployCloudLock(acq.lock)
      expect(released).toBe(true)
      const acqReq = consoleMock.requests.find((r) => r.path === '/v1/control/locks/acquire')
      const relReq = consoleMock.requests.find((r) => r.path === '/v1/control/locks/release')
      expect(acqReq?.body?.resource_key).toBe('deploy:dtcshield:production')
      expect(acqReq?.body?.ttl_seconds).toBe(900)
      expect(relReq?.body?.resource_key).toBe('deploy:dtcshield:production')
      expect(relReq?.body?.fencing_token).toBe(42)

      // 2. 409 lock_held throws DEPLOY_LOCK_HELD with holder info
      await expect(
        acquireProductionDeployCloudLock({
          projectId: 'blocked-site',
          env: 'production',
          planId: 'plan-production-0123456789',
          commitSha: 'abcdef1',
          dir: process.cwd(),
          flags: {
            url: consoleMock.baseUrl,
            token: 'tok-123',
            'allow-insecure-http': true,
          },
        }),
      ).rejects.toMatchObject({
        code: 'DEPLOY_LOCK_HELD',
        reason: expect.stringContaining('patrol-daemon:netcup-01'),
      })

      // 3. Host-managed lock env skips duplicate acquire (prevents self-deadlock)
      process.env.AISAAS_DEPLOY_LOCK_KEY = 'deploy:blocked-site:production'
      process.env.AISAAS_DEPLOY_LOCK_FENCING_TOKEN = '99'
      const inherited = await acquireProductionDeployCloudLock({
        projectId: 'blocked-site',
        env: 'production',
        planId: 'plan-production-0123456789',
        commitSha: 'abcdef1',
        dir: process.cwd(),
        flags: {
          url: consoleMock.baseUrl,
          token: 'tok-123',
          'allow-insecure-http': true,
        },
      })
      expect(inherited.lock).toBeNull()
      expect(inherited.notice).toContain('host-managed cloud deploy lock')
    } finally {
      await consoleMock.close()
    }
  })
})
