import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { StateEvent, StateEventSchema } from '@aisaaskit/contracts'

let cachedPatrolSqlite: typeof import('node:sqlite') | null = null

export async function loadPatrolSqliteModule(): Promise<typeof import('node:sqlite')> {
  if (cachedPatrolSqlite) return cachedPatrolSqlite
  try {
    cachedPatrolSqlite = await import('node:sqlite')
    return cachedPatrolSqlite
  } catch (err) {
    throw new Error(
      `Local Patrol SQLite state store requires Node.js >= 22.5.0 for built-in node:sqlite (detected ${process.version}). ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

function requirePatrolSqliteSync(): typeof import('node:sqlite') {
  if (cachedPatrolSqlite) return cachedPatrolSqlite
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as typeof import('node:sqlite')
    if (!mod || typeof mod.DatabaseSync !== 'function') {
      throw new Error('node:sqlite DatabaseSync unavailable')
    }
    cachedPatrolSqlite = mod
    return mod
  } catch (err) {
    throw new Error(
      `Local Patrol SQLite state store requires Node.js >= 22.5.0 for built-in node:sqlite (detected ${process.version}). ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

export interface AuditLogRecord {
  audit_id: string
  category: string
  aggregate_type: string
  aggregate_id: string
  fencing_token: number | null
  expected_revision: number | null
  actual_revision: number | null
  actor_id: string
  reason_code: string
  payload_json: string
  occurred_at: string
}

export interface TicketModelEscalationRecord {
  ticket_id: string
  from_model_profile_id: string
  to_model_profile_id: string
  created_at: string
}

export function parseAutoEscalateReason(
  reason?: string | null,
): { fromModelProfileId: string; toModelProfileId: string } | null {
  if (!reason) return null
  const match = /^auto_escalate:([^\s]+?)->([^\s]+)$/.exec(reason.trim())
  if (!match) return null
  const fromModelProfileId = match[1]?.trim() ?? ''
  const toModelProfileId = match[2]?.trim() ?? ''
  if (!fromModelProfileId || !toModelProfileId) return null
  return { fromModelProfileId, toModelProfileId }
}

export class OrchestratorStore {
  public readonly db: DatabaseSync
  private inTransaction = false

  constructor(dbPath = ':memory:') {
    const { DatabaseSync: SqliteDatabaseSync } = requirePatrolSqliteSync()
    this.db = new SqliteDatabaseSync(dbPath)
    this.db.exec('PRAGMA foreign_keys = ON;')
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;')
      this.db.exec('PRAGMA busy_timeout = 5000;')
    }
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runners (
        runner_id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        runtime TEXT NOT NULL,
        worktree_root TEXT,
        playwright_capacity INTEGER NOT NULL DEFAULT 0,
        max_parallel INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_profiles (
        model_profile_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model_family TEXT NOT NULL,
        model_version TEXT NOT NULL,
        reasoning_tier TEXT NOT NULL,
        modalities_json TEXT NOT NULL,
        supports_tools INTEGER NOT NULL DEFAULT 1,
        price_per_1m_in REAL NOT NULL DEFAULT 0,
        price_per_1m_out REAL NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS quota_groups (
        quota_group_id TEXT PRIMARY KEY,
        max_parallel INTEGER NOT NULL,
        active_parallel INTEGER NOT NULL DEFAULT 0,
        rpm_limit INTEGER,
        tpm_limit INTEGER,
        budget_usd REAL,
        spent_usd REAL NOT NULL DEFAULT 0,
        cooldown_until TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_instances (
        agent_id TEXT PRIMARY KEY,
        runner_id TEXT NOT NULL,
        model_profile_id TEXT NOT NULL,
        roles_json TEXT NOT NULL,
        quota_group_id TEXT NOT NULL,
        slots INTEGER NOT NULL DEFAULT 1,
        active_leases INTEGER NOT NULL DEFAULT 0,
        credential_ref TEXT NOT NULL,
        runtime TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        allowed_envs_json TEXT NOT NULL DEFAULT '["local","sandbox","production"]',
        status TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        config_digest TEXT NOT NULL,
        pending_config_json TEXT,
        last_probe_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_locks (
        lock_key TEXT PRIMARY KEY,
        lock_kind TEXT NOT NULL,
        owner_task_id TEXT NOT NULL,
        owner_attempt_id TEXT NOT NULL,
        agent_id TEXT,
        fencing_token INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pipeline_runs (
        run_id TEXT PRIMARY KEY,
        parent_run_id TEXT,
        workflow_id TEXT NOT NULL,
        loop_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        env TEXT NOT NULL,
        ticket_id TEXT,
        commit_sha TEXT,
        artifact_digest TEXT,
        lock_snapshot_digest TEXT,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        budget_usd REAL NOT NULL DEFAULT 10,
        spent_usd REAL NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        env TEXT NOT NULL,
        role_id TEXT NOT NULL,
        step_type TEXT NOT NULL DEFAULT 'skill',
        severity TEXT NOT NULL DEFAULT 'P2',
        critical_path_depth INTEGER NOT NULL DEFAULT 0,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        base_commit TEXT NOT NULL DEFAULT '',
        write_scope_json TEXT NOT NULL DEFAULT '[]',
        required_locks_json TEXT NOT NULL DEFAULT '[]',
        required_modalities_json TEXT NOT NULL DEFAULT '[]',
        verification_criteria TEXT NOT NULL,
        side_effect_kind TEXT NOT NULL DEFAULT 'read_only',
        isolation_level TEXT NOT NULL DEFAULT 'instance_independent',
        produced_by_agent_id TEXT,
        produced_by_session_id TEXT,
        produced_by_model_family TEXT,
        timeout_ms INTEGER NOT NULL DEFAULT 300000,
        budget_usd REAL NOT NULL DEFAULT 2,
        spent_usd REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        fencing_token INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_error_signature TEXT,
        same_error_streak INTEGER NOT NULL DEFAULT 0,
        last_evidence_digest TEXT,
        idempotency_key TEXT,
        enqueued_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_attempts (
        attempt_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        model_profile_id TEXT NOT NULL,
        requested_model TEXT,
        actual_model TEXT,
        receipt_status TEXT NOT NULL DEFAULT 'unverified',
        fencing_token INTEGER NOT NULL,
        lease_id TEXT NOT NULL,
        lease_expires_at TEXT NOT NULL,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        artifact_digest TEXT,
        error_signature TEXT,
        evidence_digest TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        resources_released INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS verdicts (
        verdict_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        artifact_digest TEXT NOT NULL,
        verdict TEXT NOT NULL,
        flaky INTEGER NOT NULL DEFAULT 0,
        superseded INTEGER NOT NULL DEFAULT 0,
        independent_verified INTEGER NOT NULL DEFAULT 0,
        instance_independent INTEGER NOT NULL DEFAULT 0,
        session_independent INTEGER NOT NULL DEFAULT 0,
        model_family_independent INTEGER NOT NULL DEFAULT 0,
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        missing_evidence_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS findings (
        finding_id TEXT PRIMARY KEY,
        dedup_key TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        env TEXT NOT NULL,
        journey TEXT NOT NULL,
        category TEXT NOT NULL,
        symptom TEXT NOT NULL,
        error_signature TEXT NOT NULL,
        severity TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'customer',
        expected TEXT NOT NULL,
        actual TEXT NOT NULL,
        reproduction TEXT NOT NULL DEFAULT 'confirmed',
        status TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        production_readback_release_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS finding_occurrences (
        occurrence_id TEXT PRIMARY KEY,
        finding_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        release_id TEXT,
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS state_events (
        event_id TEXT PRIMARY KEY,
        aggregate_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        from_state TEXT NOT NULL,
        to_state TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        reason_code TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        audit_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        aggregate_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        fencing_token INTEGER,
        expected_revision INTEGER,
        actual_revision INTEGER,
        actor_id TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS loop_logs (
        log_id TEXT PRIMARY KEY,
        loop_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        env TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        outcome TEXT NOT NULL,
        verdict TEXT,
        failure_category TEXT,
        failure_code TEXT,
        caused_by_log_id TEXT,
        synced INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS module_edit_history (
        edit_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        module_key TEXT NOT NULL,
        direction TEXT NOT NULL,
        loop_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lock_snapshots (
        ticket_id TEXT PRIMARY KEY,
        lock_digest TEXT NOT NULL,
        frozen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS claimed_action_items (
        item_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL,
        ticket_id TEXT,
        claimed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ticket_failure_cooldowns (
        ticket_id TEXT PRIMARY KEY,
        cooldown_until_ms INTEGER NOT NULL,
        reason TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ticket_model_escalations (
        ticket_id TEXT PRIMARY KEY,
        from_model_profile_id TEXT NOT NULL,
        to_model_profile_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS experiment_windows (
        experiment_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        experiment_window_tag TEXT NOT NULL,
        target_pages_json TEXT NOT NULL DEFAULT '[]',
        started_at TEXT NOT NULL,
        ends_at TEXT NOT NULL,
        confounded_by_release INTEGER NOT NULL DEFAULT 0,
        confounded_by_release_id TEXT,
        confounded_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_state_events_agg ON state_events(aggregate_type, aggregate_id, revision);
      CREATE INDEX IF NOT EXISTS idx_tasks_run_status ON tasks(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_attempts_task ON task_attempts(task_id, attempt_no);
      CREATE INDEX IF NOT EXISTS idx_loop_logs_lookup ON loop_logs(loop_id, project_id, phase);
      CREATE INDEX IF NOT EXISTS idx_module_edit_lookup ON module_edit_history(project_id, module_key, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_experiment_windows_project ON experiment_windows(project_id, ends_at);
    `)
    try {
      this.db.exec(`ALTER TABLE task_attempts ADD COLUMN resources_released INTEGER NOT NULL DEFAULT 0;`)
    } catch {
      // Column already exists on fresh or migrated databases
    }
  }

  public runInImmediateTransaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn()
    }
    this.db.exec('BEGIN IMMEDIATE;')
    this.inTransaction = true
    try {
      const result = fn()
      this.db.exec('COMMIT;')
      return result
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;')
      } catch {
        // Ignore rollback failure if already rolled back
      }
      throw err
    } finally {
      this.inTransaction = false
    }
  }

  public appendStateEvent(input: Omit<StateEvent, 'event_id' | 'occurred_at'> & {
    event_id?: string
    occurred_at?: string
  }): StateEvent {
    const event: StateEvent = StateEventSchema.parse({
      event_id: input.event_id ?? `evt-${randomUUID()}`,
      aggregate_type: input.aggregate_type,
      aggregate_id: input.aggregate_id,
      revision: input.revision,
      from_state: input.from_state,
      to_state: input.to_state,
      fencing_token: input.fencing_token,
      reason_code: input.reason_code,
      actor_id: input.actor_id,
      occurred_at: input.occurred_at ?? new Date().toISOString(),
    })

    this.db
      .prepare(
        `INSERT INTO state_events (
          event_id, aggregate_type, aggregate_id, revision,
          from_state, to_state, fencing_token, reason_code, actor_id, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.event_id,
        event.aggregate_type,
        event.aggregate_id,
        event.revision,
        event.from_state,
        event.to_state,
        event.fencing_token,
        event.reason_code,
        event.actor_id,
        event.occurred_at,
      )

    return event
  }

  public getStateEvents(aggregateType?: StateEvent['aggregate_type'], aggregateId?: string): StateEvent[] {
    let rows: Record<string, unknown>[]
    if (aggregateType && aggregateId) {
      rows = this.db
        .prepare(
          `SELECT * FROM state_events WHERE aggregate_type = ? AND aggregate_id = ? ORDER BY rowid ASC`,
        )
        .all(aggregateType, aggregateId) as Record<string, unknown>[]
    } else if (aggregateType) {
      rows = this.db
        .prepare(`SELECT * FROM state_events WHERE aggregate_type = ? ORDER BY rowid ASC`)
        .all(aggregateType) as Record<string, unknown>[]
    } else {
      rows = this.db.prepare(`SELECT * FROM state_events ORDER BY rowid ASC`).all() as Record<
        string,
        unknown
      >[]
    }
    return rows.map((row) => StateEventSchema.parse(row))
  }

  public appendAuditLog(input: {
    category: string
    aggregate_type: string
    aggregate_id: string
    fencing_token?: number | null
    expected_revision?: number | null
    actual_revision?: number | null
    actor_id: string
    reason_code: string
    payload?: Record<string, unknown>
    occurred_at?: string
  }): AuditLogRecord {
    const record: AuditLogRecord = {
      audit_id: `aud-${randomUUID()}`,
      category: input.category,
      aggregate_type: input.aggregate_type,
      aggregate_id: input.aggregate_id,
      fencing_token: input.fencing_token ?? null,
      expected_revision: input.expected_revision ?? null,
      actual_revision: input.actual_revision ?? null,
      actor_id: input.actor_id,
      reason_code: input.reason_code,
      payload_json: JSON.stringify(input.payload ?? {}),
      occurred_at: input.occurred_at ?? new Date().toISOString(),
    }

    this.db
      .prepare(
        `INSERT INTO audit_logs (
          audit_id, category, aggregate_type, aggregate_id,
          fencing_token, expected_revision, actual_revision,
          actor_id, reason_code, payload_json, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.audit_id,
        record.category,
        record.aggregate_type,
        record.aggregate_id,
        record.fencing_token,
        record.expected_revision,
        record.actual_revision,
        record.actor_id,
        record.reason_code,
        record.payload_json,
        record.occurred_at,
      )

    return record
  }

  public getAuditLogs(aggregateId?: string): AuditLogRecord[] {
    const rows = aggregateId
      ? (this.db
          .prepare(`SELECT * FROM audit_logs WHERE aggregate_id = ? ORDER BY rowid ASC`)
          .all(aggregateId) as Record<string, unknown>[])
      : (this.db.prepare(`SELECT * FROM audit_logs ORDER BY rowid ASC`).all() as Record<
          string,
          unknown
        >[])
    return rows as unknown as AuditLogRecord[]
  }

  public setTicketFailureCooldown(
    ticketId: string,
    cooldownUntilMs: number,
    reason?: string,
    nowMs = Date.now(),
  ): void {
    const cleanId = ticketId.trim()
    if (!cleanId) return
    const updatedAt = new Date(nowMs).toISOString()
    this.db
      .prepare(
        `INSERT INTO ticket_failure_cooldowns (ticket_id, cooldown_until_ms, reason, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET
           cooldown_until_ms = excluded.cooldown_until_ms,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .run(cleanId, Math.trunc(cooldownUntilMs), reason ?? null, updatedAt)

    const parsedEsc = parseAutoEscalateReason(reason)
    if (parsedEsc) {
      this.setTicketModelEscalation(
        cleanId,
        parsedEsc.fromModelProfileId,
        parsedEsc.toModelProfileId,
        nowMs,
      )
    }
  }

  public setTicketModelEscalation(
    ticketId: string,
    fromModelProfileId: string,
    toModelProfileId: string,
    nowMs = Date.now(),
  ): void {
    const cleanId = ticketId.trim()
    const cleanFrom = fromModelProfileId.trim()
    const cleanTo = toModelProfileId.trim()
    if (!cleanId || !cleanFrom || !cleanTo) return
    const createdAt = new Date(nowMs).toISOString()
    this.db
      .prepare(
        `INSERT INTO ticket_model_escalations (ticket_id, from_model_profile_id, to_model_profile_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET
           from_model_profile_id = excluded.from_model_profile_id,
           to_model_profile_id = excluded.to_model_profile_id,
           created_at = excluded.created_at`,
      )
      .run(cleanId, cleanFrom, cleanTo, createdAt)
  }

  public getTicketModelEscalation(ticketId: string): TicketModelEscalationRecord | null {
    const cleanId = ticketId.trim()
    if (!cleanId) return null
    const row = this.db
      .prepare(
        `SELECT ticket_id, from_model_profile_id, to_model_profile_id, created_at
         FROM ticket_model_escalations WHERE ticket_id = ?`,
      )
      .get(cleanId) as TicketModelEscalationRecord | undefined
    if (row && row.to_model_profile_id) {
      return {
        ticket_id: String(row.ticket_id),
        from_model_profile_id: String(row.from_model_profile_id),
        to_model_profile_id: String(row.to_model_profile_id),
        created_at: String(row.created_at),
      }
    }
    // Backward compatibility: read legacy auto_escalate:* stored only in ticket_failure_cooldowns
    const legacyRow = this.db
      .prepare(`SELECT reason, updated_at FROM ticket_failure_cooldowns WHERE ticket_id = ?`)
      .get(cleanId) as { reason?: string | null; updated_at?: string } | undefined
    const parsed = parseAutoEscalateReason(legacyRow?.reason)
    if (parsed) {
      return {
        ticket_id: cleanId,
        from_model_profile_id: parsed.fromModelProfileId,
        to_model_profile_id: parsed.toModelProfileId,
        created_at: String(legacyRow?.updated_at ?? new Date().toISOString()),
      }
    }
    return null
  }

  public clearTicketModelEscalation(ticketId: string): void {
    const cleanId = ticketId.trim()
    if (!cleanId) return
    this.db.prepare(`DELETE FROM ticket_model_escalations WHERE ticket_id = ?`).run(cleanId)
  }

  public getTicketFailureCooldown(ticketId: string, nowMs = Date.now()): number | null {
    const cleanId = ticketId.trim()
    if (!cleanId) return null
    const row = this.db
      .prepare(`SELECT cooldown_until_ms FROM ticket_failure_cooldowns WHERE ticket_id = ?`)
      .get(cleanId) as { cooldown_until_ms: number } | undefined
    if (!row) return null
    const until = Number(row.cooldown_until_ms)
    if (!Number.isFinite(until) || until <= nowMs) {
      this.db.prepare(`DELETE FROM ticket_failure_cooldowns WHERE ticket_id = ?`).run(cleanId)
      return null
    }
    return until
  }

  public clearTicketFailureCooldown(ticketId: string): void {
    const cleanId = ticketId.trim()
    if (!cleanId) return
    this.db.prepare(`DELETE FROM ticket_failure_cooldowns WHERE ticket_id = ?`).run(cleanId)
  }

  public pruneExpiredTicketCooldowns(nowMs = Date.now()): number {
    const res = this.db
      .prepare(`DELETE FROM ticket_failure_cooldowns WHERE cooldown_until_ms <= ?`)
      .run(Math.trunc(nowMs))
    return Number(res.changes ?? 0)
  }

  public close(): void {
    this.db.close()
  }
}
