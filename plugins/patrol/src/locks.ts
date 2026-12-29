import { randomUUID } from 'node:crypto'
import {
  controlApiPath,
  GlobalLockAcquire,
  GlobalLockAcquireSchema,
  GlobalLockKind,
  GlobalLockLease,
  GlobalLockLeaseSchema,
  TargetEnv,
} from '@aisaaskit/contracts'
import { OrchestratorStore } from './store.js'
import { LocalLockKind } from './registry.js'

export interface LocalLockRecord {
  lock_key: string
  lock_kind: LocalLockKind
  owner_task_id: string
  owner_attempt_id: string
  agent_id: string | null
  fencing_token: number
  acquired_at: string
  expires_at: string
}

export class LocalLockManager {
  constructor(private readonly store: OrchestratorStore) {}

  public acquireBatch(
    locks: Array<{
      lock_key: string
      lock_kind: LocalLockKind
      owner_task_id: string
      owner_attempt_id: string
      agent_id?: string
      fencing_token: number
      ttl_ms?: number
    }>,
    now = new Date(),
  ): { ok: true; acquired: LocalLockRecord[] } | { ok: false; conflict_key: string } {
    const nowIso = now.toISOString()

    return this.store.runInImmediateTransaction(() => {
      // Purge expired local locks first
      this.store.db.prepare(`DELETE FROM local_locks WHERE expires_at <= ?`).run(nowIso)

      for (const lock of locks) {
        const existing = this.store.db
          .prepare(`SELECT * FROM local_locks WHERE lock_key = ?`)
          .get(lock.lock_key) as Record<string, unknown> | undefined
        if (existing && String(existing.owner_attempt_id) !== lock.owner_attempt_id) {
          return { ok: false as const, conflict_key: lock.lock_key }
        }
      }

      const acquired: LocalLockRecord[] = []
      for (const lock of locks) {
        const expiresAt = new Date(now.getTime() + (lock.ttl_ms ?? 300_000)).toISOString()
        this.store.db
          .prepare(
            `INSERT INTO local_locks (
              lock_key, lock_kind, owner_task_id, owner_attempt_id, agent_id, fencing_token, acquired_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(lock_key) DO UPDATE SET
              fencing_token = excluded.fencing_token,
              expires_at = excluded.expires_at`,
          )
          .run(
            lock.lock_key,
            lock.lock_kind,
            lock.owner_task_id,
            lock.owner_attempt_id,
            lock.agent_id ?? null,
            lock.fencing_token,
            nowIso,
            expiresAt,
          )
        acquired.push({
          lock_key: lock.lock_key,
          lock_kind: lock.lock_kind,
          owner_task_id: lock.owner_task_id,
          owner_attempt_id: lock.owner_attempt_id,
          agent_id: lock.agent_id ?? null,
          fencing_token: lock.fencing_token,
          acquired_at: nowIso,
          expires_at: expiresAt,
        })
      }

      return { ok: true as const, acquired }
    })
  }

  public releaseByAttempt(attemptId: string): number {
    return this.store.runInImmediateTransaction(() => {
      const info = this.store.db
        .prepare(`DELETE FROM local_locks WHERE owner_attempt_id = ?`)
        .run(attemptId)
      return Number(info.changes)
    })
  }

  public listActive(now = new Date()): LocalLockRecord[] {
    const nowIso = now.toISOString()
    const rows = this.store.db
      .prepare(`SELECT * FROM local_locks WHERE expires_at > ? ORDER BY lock_key ASC`)
      .all(nowIso) as Record<string, unknown>[]
    return rows.map((r) => ({
      lock_key: String(r.lock_key),
      lock_kind: r.lock_kind as LocalLockKind,
      owner_task_id: String(r.owner_task_id),
      owner_attempt_id: String(r.owner_attempt_id),
      agent_id: r.agent_id ? String(r.agent_id) : null,
      fencing_token: Number(r.fencing_token),
      acquired_at: String(r.acquired_at),
      expires_at: String(r.expires_at),
    }))
  }
}

export class CloudLockError extends Error {
  constructor(
    public readonly code:
      | 'CLOUD_UNREACHABLE_PROD_DEPLOY_BLOCKED'
      | 'CLOUD_UNREACHABLE'
      | 'LOCK_CONFLICT'
      | 'INVALID_FENCING_TOKEN'
      | 'LOCK_NOT_FOUND',
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'CloudLockError'
  }
}

export interface CloudLockClientOptions {
  baseUrl: string
  token?: string
  fetchFn?: typeof fetch
}

export type CloudLockAcquireResult =
  | { ok: true; lease: GlobalLockLease }
  | { ok: false; code: 'LOCK_CONFLICT' | 'CLOUD_UNREACHABLE'; holder?: GlobalLockLease; reason: string }

/**
 * Remote Dashboard global logical lock client (/v1/control/locks/acquire|renew|release).
 * When cloud is unreachable, explicitly blocks production deploy!
 */
export class CloudLockClient {
  private readonly baseUrl: string
  private readonly token?: string
  private readonly fetchFn: typeof fetch

  constructor(options: CloudLockClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.fetchFn = options.fetchFn ?? fetch
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' }
    if (this.token) {
      h['authorization'] = `Bearer ${this.token}`
    }
    return h
  }

  public async acquire(input: GlobalLockAcquire): Promise<CloudLockAcquireResult> {
    const payload = GlobalLockAcquireSchema.parse(input)
    const url = `${this.baseUrl}${controlApiPath('/locks/acquire')}`

    let res: Response
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
      })
    } catch (err) {
      return {
        ok: false,
        code: 'CLOUD_UNREACHABLE',
        reason: `Cloud lock service unreachable: ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as {
        current_holder?: unknown
        holder?: unknown
        error?: string
      }
      const holderRaw = body.current_holder ?? body.holder
      const holder = holderRaw ? GlobalLockLeaseSchema.safeParse(holderRaw) : null
      return {
        ok: false,
        code: 'LOCK_CONFLICT',
        holder: holder?.success ? holder.data : undefined,
        reason: body.error ?? `Global lock '${payload.lock_key}' is currently held`,
      }
    }

    if (!res.ok) {
      return {
        ok: false,
        code: 'CLOUD_UNREACHABLE',
        reason: `Cloud lock acquire failed with HTTP ${res.status}`,
      }
    }

    const body = (await res.json()) as { lease?: unknown } | Record<string, unknown>
    const leaseRaw = 'lease' in body && body.lease ? body.lease : body
    return { ok: true, lease: GlobalLockLeaseSchema.parse(leaseRaw) }
  }

  public async renew(input: {
    lock_key: string
    lease_id: string
    fencing_token: number
    ttl_seconds?: number
  }): Promise<{ ok: true; lease: GlobalLockLease } | { ok: false; reason: string }> {
    const url = `${this.baseUrl}${controlApiPath('/locks/renew')}`
    let res: Response
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(input),
      })
    } catch (err) {
      return { ok: false, reason: `Cloud unreachable: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (!res.ok) {
      return { ok: false, reason: `Renew failed with HTTP ${res.status}` }
    }
    const body = (await res.json()) as { lease?: unknown } | Record<string, unknown>
    const leaseRaw = 'lease' in body && body.lease ? body.lease : body
    return { ok: true, lease: GlobalLockLeaseSchema.parse(leaseRaw) }
  }

  public async release(input: {
    lock_key: string
    lease_id: string
    fencing_token: number
  }): Promise<{ ok: boolean; reason?: string }> {
    const url = `${this.baseUrl}${controlApiPath('/locks/release')}`
    let res: Response
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(input),
      })
    } catch (err) {
      return { ok: false, reason: `Cloud unreachable: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (!res.ok) {
      return { ok: false, reason: `Release failed with HTTP ${res.status}` }
    }
    return { ok: true }
  }

  /**
   * Section 7.6 invariant:
   * When cloud is unreachable, explicitly blocks production deploy (fail-closed).
   * Non-production (local / sandbox) can degrade gracefully if needed.
   */
  public async acquireDeployLockOrFail(input: {
    project_id: string
    env: TargetEnv
    runner_id: string
    agent_id: string
    ticket_id?: string
    ttl_seconds?: number
  }): Promise<GlobalLockLease> {
    const lockKey = `deploy:${input.project_id}:${input.env}`
    const result = await this.acquire({
      lock_key: lockKey,
      kind: 'deploy',
      project_id: input.project_id,
      env: input.env,
      holder_runner_id: input.runner_id,
      holder_agent_id: input.agent_id,
      ticket_id: input.ticket_id,
      ttl_seconds: input.ttl_seconds ?? 300,
      force_takeover: false,
    })

    if (result.ok) {
      return result.lease
    }

    if (result.code === 'CLOUD_UNREACHABLE') {
      if (input.env === 'production') {
        throw new CloudLockError(
          'CLOUD_UNREACHABLE_PROD_DEPLOY_BLOCKED',
          `Production deploy for '${input.project_id}' BLOCKED: cloud global lock service is unreachable`,
          { lock_key: lockKey, reason: result.reason },
        )
      }
      throw new CloudLockError('CLOUD_UNREACHABLE', result.reason, { lock_key: lockKey })
    }

    throw new CloudLockError('LOCK_CONFLICT', result.reason, {
      lock_key: lockKey,
      holder: result.holder,
    })
  }
}

/**
 * Deterministic in-memory Dashboard /v1/control/locks/* backend for multi-host orchestration tests.
 */
export class InMemoryCloudLockBackend {
  private readonly leases = new Map<string, GlobalLockLease>()
  private readonly tokens = new Map<string, number>()
  public offline = false
  public nowFn: () => Date = () => new Date()

  public getActiveLease(lockKey: string): GlobalLockLease | null {
    const lease = this.leases.get(lockKey)
    if (!lease) return null
    if (new Date(lease.expires_at).getTime() <= this.nowFn().getTime()) {
      this.leases.delete(lockKey)
      return null
    }
    return lease
  }

  public getCurrentFencingToken(lockKey: string): number {
    return this.tokens.get(lockKey) ?? 0
  }

  public handleFetch: typeof fetch = async (input, init) => {
    if (this.offline) {
      throw new TypeError('fetch failed: cloud control plane unreachable')
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = init?.body ? JSON.parse(String(init.body)) : {}

    if (url.endsWith('/v1/control/locks/acquire')) {
      const req = GlobalLockAcquireSchema.parse(body)
      const active = this.getActiveLease(req.lock_key)

      if (
        active &&
        !req.force_takeover &&
        !(
          active.holder_runner_id === req.holder_runner_id &&
          active.holder_agent_id === req.holder_agent_id
        )
      ) {
        return new Response(
          JSON.stringify({ error: `Lock '${req.lock_key}' already held`, holder: active }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )
      }

      const nextToken = (this.tokens.get(req.lock_key) ?? 0) + 1
      this.tokens.set(req.lock_key, nextToken)
      const expiresAt = new Date(this.nowFn().getTime() + req.ttl_seconds * 1000).toISOString()
      const lease: GlobalLockLease = {
        lock_key: req.lock_key,
        kind: req.kind as GlobalLockKind,
        lease_id: `gl-${randomUUID().slice(0, 8)}`,
        fencing_token: nextToken,
        holder_runner_id: req.holder_runner_id,
        holder_agent_id: req.holder_agent_id,
        expires_at: expiresAt,
      }
      this.leases.set(req.lock_key, lease)
      return new Response(JSON.stringify({ lease }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    if (url.endsWith('/v1/control/locks/renew')) {
      const active = this.getActiveLease(body.lock_key)
      if (!active || active.lease_id !== body.lease_id || active.fencing_token !== body.fencing_token) {
        return new Response(JSON.stringify({ error: 'Invalid or stale lock lease' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      }
      const ttl = Number(body.ttl_seconds ?? 300)
      const renewed: GlobalLockLease = {
        ...active,
        expires_at: new Date(this.nowFn().getTime() + ttl * 1000).toISOString(),
      }
      this.leases.set(body.lock_key, renewed)
      return new Response(JSON.stringify({ lease: renewed }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    if (url.endsWith('/v1/control/locks/release')) {
      const active = this.getActiveLease(body.lock_key)
      if (!active || active.lease_id !== body.lease_id || active.fencing_token !== body.fencing_token) {
        return new Response(JSON.stringify({ error: 'Cannot release stale or missing lease' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      }
      this.leases.delete(body.lock_key)
      return new Response(JSON.stringify({ released: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 })
  }
}
