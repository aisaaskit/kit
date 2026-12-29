import { AisaasError } from '@aisaaskit/core'
import {
  GlobalLockAcquire,
  GlobalLockAcquireSchema,
  GlobalLockLease,
  GlobalLockLeaseSchema,
} from '@aisaaskit/contracts'
import type { CanaryMutexClient } from './train.js'

export interface DashboardCanaryMutexOptions {
  controlUrl: string
  apiToken?: string
  fetchFn?: typeof fetch
}

function normalizeControlUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new AisaasError('VALIDATION_ERROR', 'Dashboard controlUrl must be a non-empty URL')
  }
  return trimmed
}

function unwrapLeaseObject(
  raw: unknown,
  fallbackLockKey?: string,
): GlobalLockLease | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const candidate =
    obj.lease && typeof obj.lease === 'object' && !Array.isArray(obj.lease)
      ? (obj.lease as Record<string, unknown>)
      : obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : obj

  return GlobalLockLeaseSchema.parse({
    ...(fallbackLockKey ? { lock_key: fallbackLockKey } : {}),
    kind: 'canary_mutex',
    ...candidate,
  })
}

/**
 * Cloud-distributed single-canary-per-site mutex client backed by Dashboard Control Plane HTTP endpoints:
 * - `POST ${controlUrl}/v1/control/locks/acquire`
 * - `POST ${controlUrl}/v1/control/locks/release`
 * - `GET  ${controlUrl}/v1/control/locks?active=true`
 */
export class DashboardCanaryMutexClient implements CanaryMutexClient {
  private readonly controlUrl: string
  private readonly apiToken?: string
  private readonly fetchFn: typeof fetch

  constructor(options: DashboardCanaryMutexOptions) {
    this.controlUrl = normalizeControlUrl(options.controlUrl)
    this.apiToken = options.apiToken?.trim() || undefined
    this.fetchFn = options.fetchFn ?? globalThis.fetch
  }

  private buildHeaders(includeJsonContentType = true): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    }
    if (includeJsonContentType) {
      headers['Content-Type'] = 'application/json'
    }
    if (this.apiToken) {
      headers.Authorization = `Bearer ${this.apiToken}`
    }
    return headers
  }

  async acquire(rawReq: GlobalLockAcquire): Promise<
    | { acquired: true; lease: GlobalLockLease }
    | { acquired: false; existingLease: GlobalLockLease; reason: string }
  > {
    const req = GlobalLockAcquireSchema.parse(rawReq)
    if (req.kind !== 'canary_mutex') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `DashboardCanaryMutexClient only manages kind "canary_mutex", got "${req.kind}"`,
      )
    }

    const res = await this.fetchFn(`${this.controlUrl}/v1/control/locks/acquire`, {
      method: 'POST',
      headers: this.buildHeaders(true),
      body: JSON.stringify(req),
    })

    const text = await res.text()
    let body: Record<string, unknown> = {}
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `Dashboard lock acquire returned non-JSON response (HTTP ${res.status})`,
        )
      }
    }

    if (res.status === 409) {
      const holderRaw =
        body.current_holder ?? body.existing_lease ?? body.existingLease ?? body.holder
      const existingLease = unwrapLeaseObject(holderRaw, req.lock_key)
      if (!existingLease) {
        throw new AisaasError(
          'INTERNAL_ERROR',
          'Dashboard lock acquire returned HTTP 409 without valid current_holder lease details',
        )
      }
      const reason =
        typeof body.reason === 'string' && body.reason.trim().length > 0
          ? body.reason
          : typeof body.error === 'string' && body.error.trim().length > 0
            ? body.error
            : `Single-canary mutex "${req.lock_key}" is already held by ${existingLease.holder_agent_id} (lease=${existingLease.lease_id}, fencing_token=${existingLease.fencing_token})`
      return {
        acquired: false,
        existingLease,
        reason,
      }
    }

    if (!res.ok) {
      const errMsg =
        typeof body.error === 'string'
          ? body.error
          : typeof body.reason === 'string'
            ? body.reason
            : `HTTP ${res.status}`
      throw new AisaasError(
        res.status === 401 || res.status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR',
        `Dashboard lock acquire failed (${res.status}): ${errMsg}`,
      )
    }

    const lease = unwrapLeaseObject(body, req.lock_key)
    if (!lease) {
      throw new AisaasError(
        'INTERNAL_ERROR',
        'Dashboard lock acquire succeeded without returning a valid lease payload',
      )
    }
    return { acquired: true, lease }
  }

  async release(lockKey: string, leaseId: string): Promise<boolean> {
    const res = await this.fetchFn(`${this.controlUrl}/v1/control/locks/release`, {
      method: 'POST',
      headers: this.buildHeaders(true),
      body: JSON.stringify({
        lock_key: lockKey,
        lease_id: leaseId,
      }),
    })

    if (res.status === 404 || res.status === 409) {
      return false
    }

    const text = await res.text()
    let body: Record<string, unknown> = {}
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        body = {}
      }
    }

    if (!res.ok) {
      const errMsg = typeof body.error === 'string' ? body.error : `HTTP ${res.status}`
      throw new AisaasError(
        res.status === 401 || res.status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR',
        `Dashboard lock release failed (${res.status}): ${errMsg}`,
      )
    }

    if (typeof body.released === 'boolean') {
      return body.released
    }
    return true
  }

  async getActiveLease(lockKey: string): Promise<GlobalLockLease | null> {
    const res = await this.fetchFn(`${this.controlUrl}/v1/control/locks?active=true`, {
      method: 'GET',
      headers: this.buildHeaders(false),
    })

    const text = await res.text()
    let body: unknown = null
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text) as unknown
      } catch {
        throw new AisaasError(
          'INTERNAL_ERROR',
          `Dashboard active locks query returned non-JSON response (HTTP ${res.status})`,
        )
      }
    }

    if (!res.ok) {
      const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      const errMsg = typeof rec.error === 'string' ? rec.error : `HTTP ${res.status}`
      throw new AisaasError(
        res.status === 401 || res.status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR',
        `Dashboard active locks query failed (${res.status}): ${errMsg}`,
      )
    }

    const list: unknown[] = Array.isArray(body)
      ? body
      : body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).locks)
        ? ((body as Record<string, unknown>).locks as unknown[])
        : body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).data)
          ? ((body as Record<string, unknown>).data as unknown[])
          : []

    for (const item of list) {
      if (item && typeof item === 'object' && (item as Record<string, unknown>).lock_key === lockKey) {
        return GlobalLockLeaseSchema.parse({
          kind: 'canary_mutex',
          ...(item as Record<string, unknown>),
        })
      }
    }
    return null
  }
}
