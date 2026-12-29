import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  controlApiPath,
  FailureCategory,
  LoopId,
  LoopLogBatchSchema,
  LoopLogEntry,
  LoopLogEntrySchema,
  LoopPhase,
} from '@aisaaskit/contracts'
import { OrchestratorStore } from './store.js'

export interface LoopLogEmitterOptions {
  store: OrchestratorStore
  jsonlPath?: string
  dashboardBaseUrl?: string
  dashboardToken?: string
  fetchFn?: typeof fetch
  batchSize?: number
}

export type LoopLogInput = Omit<LoopLogEntry, 'log_id' | 'created_at'> & {
  log_id?: string
  created_at?: string
}

export class LoopLogEmitter {
  private readonly store: OrchestratorStore
  private readonly jsonlPath?: string
  private readonly dashboardBaseUrl?: string
  private readonly dashboardToken?: string
  private readonly fetchFn: typeof fetch
  private readonly batchSize: number

  constructor(options: LoopLogEmitterOptions) {
    this.store = options.store
    this.jsonlPath = options.jsonlPath
    this.dashboardBaseUrl = options.dashboardBaseUrl?.replace(/\/+$/, '')
    this.dashboardToken = options.dashboardToken
    this.fetchFn = options.fetchFn ?? fetch
    this.batchSize = options.batchSize ?? 100
  }

  /**
   * Emits an immutable LoopLogEntry: validates schema, writes append-only JSONL mirror,
   * and persists in local SQLite for async batch sync.
   */
  public emit(input: LoopLogInput): LoopLogEntry {
    const entry: LoopLogEntry = LoopLogEntrySchema.parse({
      ...input,
      log_id: input.log_id ?? `llog-${randomUUID().slice(0, 12)}`,
      created_at: input.created_at ?? new Date().toISOString(),
    })

    if (this.jsonlPath) {
      mkdirSync(dirname(this.jsonlPath), { recursive: true })
      appendFileSync(this.jsonlPath, `${JSON.stringify(entry)}\n`, 'utf8')
    }

    this.store.db
      .prepare(
        `INSERT INTO loop_logs (
          log_id, loop_id, workflow_id, project_id, env, ticket_id, run_id, attempt_id,
          step_id, phase, outcome, verdict, failure_category, failure_code, caused_by_log_id,
          synced, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        entry.log_id,
        entry.loop_id,
        entry.workflow_id,
        entry.project_id,
        entry.env,
        entry.ticket_id,
        entry.run_id,
        entry.attempt_id,
        entry.step_id,
        entry.phase,
        entry.outcome,
        entry.verdict ?? null,
        entry.failure_category,
        entry.failure_code,
        entry.caused_by_log_id,
        JSON.stringify(entry),
        entry.created_at,
      )

    return entry
  }

  public query(filter?: {
    loop_id?: LoopId
    project_id?: string
    phase?: LoopPhase
    run_id?: string
    ticket_id?: string
    failure_category?: FailureCategory
  }): LoopLogEntry[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.loop_id) {
      clauses.push('loop_id = ?')
      params.push(filter.loop_id)
    }
    if (filter?.project_id) {
      clauses.push('project_id = ?')
      params.push(filter.project_id)
    }
    if (filter?.phase) {
      clauses.push('phase = ?')
      params.push(filter.phase)
    }
    if (filter?.run_id) {
      clauses.push('run_id = ?')
      params.push(filter.run_id)
    }
    if (filter?.ticket_id) {
      clauses.push('ticket_id = ?')
      params.push(filter.ticket_id)
    }
    if (filter?.failure_category) {
      clauses.push('failure_category = ?')
      params.push(filter.failure_category)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.store.db
      .prepare(`SELECT payload_json FROM loop_logs ${where} ORDER BY rowid ASC`)
      .all(...params) as { payload_json: string }[]

    return rows.map((r) => LoopLogEntrySchema.parse(JSON.parse(r.payload_json)))
  }

  public countUnsynced(): number {
    const row = this.store.db
      .prepare(`SELECT COUNT(*) AS cnt FROM loop_logs WHERE synced = 0`)
      .get() as { cnt: number }
    return Number(row.cnt)
  }

  /**
   * Asynchronously flushes unsynced LoopLogs to Dashboard POST /v1/control/loop-logs/batch.
   * Leaves unsynced entries intact if Dashboard is unreachable.
   */
  public async flushBatch(): Promise<{ synced: number; remaining: number; error?: string }> {
    if (!this.dashboardBaseUrl) {
      return { synced: 0, remaining: this.countUnsynced() }
    }

    const rows = this.store.db
      .prepare(`SELECT log_id, payload_json FROM loop_logs WHERE synced = 0 ORDER BY rowid ASC LIMIT ?`)
      .all(this.batchSize) as { log_id: string; payload_json: string }[]

    if (rows.length === 0) {
      return { synced: 0, remaining: 0 }
    }

    const logs = rows.map((r) => LoopLogEntrySchema.parse(JSON.parse(r.payload_json)))
    const batchPayload = LoopLogBatchSchema.parse({ logs })
    const url = `${this.dashboardBaseUrl}${controlApiPath('/loop-logs/batch')}`
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.dashboardToken) {
      headers['authorization'] = `Bearer ${this.dashboardToken}`
    }

    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(batchPayload),
      })
      if (!res.ok) {
        return {
          synced: 0,
          remaining: this.countUnsynced(),
          error: `Batch sync failed with HTTP ${res.status}`,
        }
      }
    } catch (err) {
      return {
        synced: 0,
        remaining: this.countUnsynced(),
        error: err instanceof Error ? err.message : String(err),
      }
    }

    this.store.runInImmediateTransaction(() => {
      const stmt = this.store.db.prepare(`UPDATE loop_logs SET synced = 1 WHERE log_id = ?`)
      for (const r of rows) {
        stmt.run(r.log_id)
      }
    })

    return { synced: rows.length, remaining: this.countUnsynced() }
  }
}
