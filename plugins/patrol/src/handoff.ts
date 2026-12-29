import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  controlApiPath,
  DurableMemory,
  DurableMemorySchema,
  FindingSeveritySchema,
  GlobalLockLease,
  HandoffPacket,
  HandoffPacketSchema,
  TargetEnvSchema,
  WorkOrderStatusSchema,
} from '@aisaaskit/contracts'
import { CloudLockClient, InMemoryCloudLockBackend } from './locks.js'
import { CrossLoopArbitrator } from './arbitration.js'
import { CONTROL_TICKET_TYPES, ControlTicketTypeSchema } from './dashboard-http-client.js'

export const ExtendedWorkOrderTypeSchema = ControlTicketTypeSchema
export type ExtendedWorkOrderType = z.infer<typeof ExtendedWorkOrderTypeSchema>

export const ExtendedWorkOrderSchema = z.object({
  ticket_id: z.string().min(1),
  type: ExtendedWorkOrderTypeSchema,
  project_id: z.string().min(1),
  env: TargetEnvSchema.default('sandbox'),
  title: z.string().min(1),
  status: WorkOrderStatusSchema.default('backlog'),
  priority: FindingSeveritySchema.default('P2'),
  lock_snapshot_digest: z.string().optional(),
  thread_seq: z.number().int().nonnegative().default(0),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
})
export type ExtendedWorkOrder = z.infer<typeof ExtendedWorkOrderSchema>
export { CONTROL_TICKET_TYPES }

export interface TicketComment {
  comment_id: string
  ticket_id: string
  thread_seq: number
  author: string
  message: string
  created_at: string
}

export interface TicketContext {
  ticket: ExtendedWorkOrder
  latest_handoff: HandoffPacket | null
  comments: TicketComment[]
  memories: DurableMemory[]
}

export interface CheckoutResult {
  context: TicketContext
  lease: GlobalLockLease
  frozen_lock_digest: string | null
}

const SECRET_PATTERNS = [
  /(?<![a-zA-Z0-9])sk-[a-zA-Z0-9_-]{16,}/,
  /(?<![a-zA-Z0-9])AIza[0-9A-Za-z_-]{20,}/,
  /(?<![a-zA-Z0-9])gh[pousr]_[a-zA-Z0-9_]{20,}/,
  /(?<![a-zA-Z0-9])github_pat_[a-zA-Z0-9_]{20,}/,
  /(?<![a-zA-Z0-9])AKIA[0-9A-Z]{16}/,
  /(?<![a-zA-Z0-9])pdl_(?:live_|sdbx_|sandbox_)?[a-zA-Z0-9_-]{12,}/,
  /(?<![a-zA-Z0-9])re_[a-zA-Z0-9_]{12,}/,
  /(?<![a-zA-Z0-9])(?:rk_(?:live|test)_[a-zA-Z0-9]{12,}|rk_[a-zA-Z0-9]{16,}|whsec_[a-zA-Z0-9]{12,})/,
  /(?<![a-zA-Z0-9/])1\/\/0[a-zA-Z0-9_-]{16,}/,
  /(?<![A-Za-z0-9_./-])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])(?![0-9a-fA-F]{40}(?![A-Za-z0-9_./-]))[A-Za-z0-9_-]{40}(?![A-Za-z0-9_./-])/,
  /(?<![a-zA-Z0-9])(?:cfut|cfat)_[A-Za-z0-9_-]{16,}/,
  /MC4CAQAwBQYDK2VwBCIEI[A-Za-z0-9+/=]{20,}/,
  /\bed25519(?:_private_key|_secret|_seed)[=:\s'"]+[A-Za-z0-9+/=_-]{32,}/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
]

function assertNoPlaintextSecrets(obj: unknown, label: string): void {
  const serialized = JSON.stringify(obj)
  for (const re of SECRET_PATTERNS) {
    if (re.test(serialized)) {
      throw new Error(`SECURITY_VIOLATION: plaintext secret detected in ${label}`)
    }
  }
}

export interface HandoffClientOptions {
  dashboardBaseUrl: string
  dashboardToken?: string
  cloudLocks: CloudLockClient
  arbitrator?: CrossLoopArbitrator
  fetchFn?: typeof fetch
}

/**
 * Cross-Host Ticket Checkout & Handoff Continuity Client (Section 7.9):
 * Stateless replaceable agents restore full context (ticket + latest HandoffPacket + dead_ends + DurableMemory)
 * with monotonic cloud fencing_token takeover and thread_seq optimistic locking.
 */
export class HandoffClient {
  private readonly baseUrl: string
  private readonly fetchFn: typeof fetch

  constructor(private readonly opts: HandoffClientOptions) {
    this.baseUrl = opts.dashboardBaseUrl.replace(/\/+$/, '')
    this.fetchFn = opts.fetchFn ?? fetch
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' }
    if (this.opts.dashboardToken) {
      h['authorization'] = `Bearer ${this.opts.dashboardToken}`
    }
    return h
  }

  public async checkoutTicket(input: {
    ticket_id: string
    project_id: string
    runner_id: string
    agent_id: string
    model_profile_id: string
    lock_snapshot_digest?: string
    force_takeover?: boolean
    ttl_seconds?: number
  }): Promise<CheckoutResult> {
    // 1. Acquire cloud ticket_lease lock (increments fencing_token on takeover, invalidating old host!)
    const lockRes = await this.opts.cloudLocks.acquire({
      lock_key: `ticket:${input.ticket_id}`,
      kind: 'ticket_lease',
      project_id: input.project_id,
      holder_runner_id: input.runner_id,
      holder_agent_id: input.agent_id,
      ticket_id: input.ticket_id,
      ttl_seconds: input.ttl_seconds ?? 600,
      force_takeover: input.force_takeover ?? false,
    })

    if (!lockRes.ok) {
      throw new Error(`Ticket checkout lock failed: ${lockRes.reason}`)
    }

    // 2. Fetch ticket context (ticket + latest HandoffPacket + comments + matching DurableMemories)
    const url = `${this.baseUrl}${controlApiPath(`/tickets/${encodeURIComponent(input.ticket_id)}/context`)}`
    const res = await this.fetchFn(url, { method: 'GET', headers: this.headers() })
    if (!res.ok) {
      throw new Error(`Failed to fetch ticket context for '${input.ticket_id}': HTTP ${res.status}`)
    }
    const raw = (await res.json()) as {
      ticket: unknown
      latest_handoff: unknown | null
      comments?: TicketComment[]
      threads?: TicketComment[]
      memories?: unknown[]
    }

    const context: TicketContext = {
      ticket: ExtendedWorkOrderSchema.parse(raw.ticket),
      latest_handoff: raw.latest_handoff ? HandoffPacketSchema.parse(raw.latest_handoff) : null,
      comments: raw.comments ?? raw.threads ?? [],
      memories: (raw.memories ?? []).map((m) => DurableMemorySchema.parse(m)),
    }

    // 3. Freeze runtime aisaas.lock snapshot digest for this ticket
    const lockDigest = input.lock_snapshot_digest ?? context.ticket.lock_snapshot_digest ?? null
    if (lockDigest && this.opts.arbitrator) {
      this.opts.arbitrator.freezeLockSnapshot(input.ticket_id, lockDigest)
    }

    return {
      context,
      lease: lockRes.lease,
      frozen_lock_digest: lockDigest,
    }
  }

  public async submitHandoff(input: {
    ticket_id: string
    packet: Omit<HandoffPacket, 'handoff_id' | 'ticket_id' | 'created_at'> & {
      handoff_id?: string
      created_at?: string
    }
    expected_thread_seq: number
    fencing_token?: number
  }): Promise<{ ok: true; handoff: HandoffPacket; thread_seq: number } | { ok: false; code: 'THREAD_SEQ_CONFLICT' | 'STALE_FENCING_TOKEN'; reason: string }> {
    const packet = HandoffPacketSchema.parse({
      ...input.packet,
      handoff_id: input.packet.handoff_id ?? `ho-${randomUUID().slice(0, 8)}`,
      ticket_id: input.ticket_id,
      thread_seq: input.expected_thread_seq + 1,
      created_at: input.packet.created_at ?? new Date().toISOString(),
    })

    assertNoPlaintextSecrets(packet, 'HandoffPacket')

    const url = `${this.baseUrl}${controlApiPath(`/tickets/${encodeURIComponent(input.ticket_id)}/handoffs`)}`
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        ...packet,
        expected_thread_seq: input.expected_thread_seq,
        fencing_token: input.fencing_token,
        handoff: packet,
      }),
    })

    if (res.status === 409) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
      const code =
        errBody.error === 'stale_fencing_token' || errBody.code === 'STALE_FENCING_TOKEN'
          ? 'STALE_FENCING_TOKEN'
          : 'THREAD_SEQ_CONFLICT'
      return { ok: false, code, reason: errBody.error ?? 'Optimistic lock conflict' }
    }
    if (!res.ok) {
      throw new Error(`submitHandoff failed with HTTP ${res.status}`)
    }
    const data = (await res.json()) as { handoff?: unknown; thread_seq?: number }
    const saved = HandoffPacketSchema.parse(
      data && typeof data === 'object' && data.handoff ? data.handoff : data,
    )
    return {
      ok: true,
      handoff: saved,
      thread_seq: Number(data.thread_seq ?? saved.thread_seq),
    }
  }

  /**
   * Anti-pollution durable memory write (Section 7.9):
   * Rejects unverified model speculation, missing evidence_refs, or plaintext secrets.
   */
  public async addDurableMemory(
    memory: Omit<DurableMemory, 'memory_id' | 'created_at'> & {
      memory_id?: string
      created_at?: string
      independent_verified: boolean
    },
  ): Promise<DurableMemory> {
    if (!memory.independent_verified) {
      throw new Error(
        'MEMORY_POLLUTION_REJECTED: unverified model speculation cannot be written to durable memory',
      )
    }
    const parsed = DurableMemorySchema.parse({
      memory_id: memory.memory_id ?? `mem-${randomUUID().slice(0, 8)}`,
      scope: memory.scope,
      project_id: memory.project_id,
      ticket_id: memory.ticket_id,
      symptoms: memory.symptoms,
      summary: memory.summary,
      evidence_refs: memory.evidence_refs,
      effective_version: memory.effective_version,
      invalidation_condition: memory.invalidation_condition,
      status: memory.status ?? 'active',
      created_at: memory.created_at ?? new Date().toISOString(),
    })

    assertNoPlaintextSecrets(parsed, 'DurableMemory')

    const url = `${this.baseUrl}${controlApiPath('/memories')}`
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(parsed),
    })
    if (!res.ok) {
      throw new Error(`addDurableMemory failed with HTTP ${res.status}`)
    }
    return parsed
  }
}

/**
 * Deterministic in-memory Cloud Ticket + Handoff + Memory backend paired with InMemoryCloudLockBackend.
 */
export class InMemoryTicketCloudBackend {
  public readonly tickets = new Map<string, ExtendedWorkOrder>()
  public readonly handoffs = new Map<string, HandoffPacket[]>()
  public readonly comments = new Map<string, TicketComment[]>()
  public readonly memories: DurableMemory[] = []

  constructor(private readonly lockBackend?: InMemoryCloudLockBackend) {}

  public seedTicket(ticket: z.input<typeof ExtendedWorkOrderSchema>): void {
    const parsed = ExtendedWorkOrderSchema.parse(ticket)
    this.tickets.set(parsed.ticket_id, parsed)
    if (!this.handoffs.has(parsed.ticket_id)) this.handoffs.set(parsed.ticket_id, [])
    if (!this.comments.has(parsed.ticket_id)) this.comments.set(parsed.ticket_id, [])
  }

  public handleFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()

    // Delegate lock routes if combined
    if (url.includes('/v1/control/locks/') && this.lockBackend) {
      return this.lockBackend.handleFetch(input, init)
    }

    const ctxMatch = url.match(/\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ctxMatch) {
      const ticketId = decodeURIComponent(ctxMatch[1]!)
      const ticket = this.tickets.get(ticketId)
      if (!ticket) return new Response(JSON.stringify({ error: 'Ticket not found' }), { status: 404 })
      const list = this.handoffs.get(ticketId) ?? []
      const latest = list.length > 0 ? list[list.length - 1]! : null
      const matchedMemories = this.memories.filter(
        (m) =>
          m.status === 'active' &&
          (m.scope === 'platform' ||
            (m.scope === 'project' && m.project_id === ticket.project_id) ||
            (m.scope === 'ticket' && m.ticket_id === ticket.ticket_id)),
      )
      return new Response(
        JSON.stringify({
          ticket,
          latest_handoff: latest,
          comments: this.comments.get(ticketId) ?? [],
          memories: matchedMemories,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const hoMatch = url.match(/\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && hoMatch) {
      const ticketId = decodeURIComponent(hoMatch[1]!)
      const ticket = this.tickets.get(ticketId)
      if (!ticket) return new Response(JSON.stringify({ error: 'Ticket not found' }), { status: 404 })
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        expected_thread_seq: number
        fencing_token?: number
        handoff: unknown
      }

      // Check cloud lock fencing_token if present
      if (this.lockBackend && body.fencing_token !== undefined) {
        const currentToken = this.lockBackend.getCurrentFencingToken(`ticket:${ticketId}`)
        if (currentToken > 0 && body.fencing_token < currentToken) {
          return new Response(
            JSON.stringify({
              code: 'STALE_FENCING_TOKEN',
              error: `Fencing token ${body.fencing_token} invalidated by newer token ${currentToken}`,
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          )
        }
      }

      // Optimistic thread_seq check
      if (body.expected_thread_seq !== ticket.thread_seq) {
        return new Response(
          JSON.stringify({
            code: 'THREAD_SEQ_CONFLICT',
            error: `Expected thread_seq ${body.expected_thread_seq}, actual ${ticket.thread_seq}`,
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )
      }

      const packet = HandoffPacketSchema.parse(body.handoff)
      ticket.thread_seq = packet.thread_seq
      ticket.updated_at = new Date().toISOString()
      const list = this.handoffs.get(ticketId) ?? []
      list.push(packet)
      this.handoffs.set(ticketId, list)

      return new Response(
        JSON.stringify({ handoff: packet, thread_seq: ticket.thread_seq }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (method === 'POST' && url.endsWith('/v1/control/memories')) {
      const mem = DurableMemorySchema.parse(JSON.parse(String(init?.body ?? '{}')))
      this.memories.push(mem)
      return new Response(JSON.stringify({ memory: mem }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
  }
}
