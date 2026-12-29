import { randomUUID } from 'node:crypto'
import {
  AgentInstanceStatus,
  FindingSeverity,
  FindingStatus,
  PipelineRunStatus,
  TargetEnv,
  TaskAttemptStatus,
  TaskStatus,
  Verdict,
} from '@aisaaskit/contracts'
import { OrchestratorStore } from './store.js'
import {
  AgentRegistry,
  extractVendorModelFamily,
  StandardRoleId,
  verifyModelReceipt,
} from './registry.js'

// Legal transition tables for all 6 orthogonal state machines (Section 7.7)
export const AGENT_TRANSITIONS: Record<AgentInstanceStatus, readonly AgentInstanceStatus[]> = {
  registered: ['probing', 'disabled'],
  probing: ['online', 'offline', 'degraded'],
  online: ['paused', 'cooldown', 'degraded', 'offline', 'draining'],
  paused: ['online', 'probing', 'draining', 'disabled'],
  cooldown: ['online', 'paused', 'degraded', 'offline', 'draining'],
  degraded: ['online', 'paused', 'probing', 'offline', 'draining'],
  offline: ['probing', 'disabled'],
  draining: ['disabled'],
  disabled: ['registered', 'probing'],
}

export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ['queued', 'skipped', 'canceled', 'blocked'],
  queued: ['leased', 'blocked', 'canceled', 'skipped'],
  leased: ['running', 'retry_wait', 'reconciling', 'failed', 'canceled'],
  running: ['verifying', 'succeeded', 'retry_wait', 'reconciling', 'blocked', 'failed', 'canceled'],
  verifying: ['succeeded', 'retry_wait', 'failed', 'blocked', 'canceled'],
  retry_wait: ['queued', 'blocked', 'failed', 'canceled'],
  reconciling: ['verifying', 'queued', 'blocked', 'failed', 'canceled'],
  blocked: ['queued', 'canceled', 'failed'],
  succeeded: [],
  failed: [],
  canceled: [],
  skipped: [],
}

export const ATTEMPT_TRANSITIONS: Record<TaskAttemptStatus, readonly TaskAttemptStatus[]> = {
  leased: ['running', 'lost', 'timed_out', 'canceled', 'failed'],
  running: ['succeeded', 'failed', 'timed_out', 'lost', 'canceled'],
  succeeded: [],
  failed: [],
  timed_out: [],
  lost: [],
  canceled: [],
}

export const RUN_TRANSITIONS: Record<PipelineRunStatus, readonly PipelineRunStatus[]> = {
  planned: ['queued', 'canceled', 'failed'],
  queued: ['running', 'blocked', 'canceled', 'failed'],
  running: ['blocked', 'completed', 'failed', 'canceled'],
  blocked: ['running', 'completed', 'failed', 'canceled'],
  completed: [],
  failed: [],
  canceled: [],
}

export const FINDING_TRANSITIONS: Record<FindingStatus, readonly FindingStatus[]> = {
  open: ['triaged', 'needs_evidence', 'closed'],
  triaged: ['confirmed', 'needs_evidence', 'closed'],
  needs_evidence: ['triaged', 'confirmed', 'closed'],
  confirmed: ['fixing', 'needs_evidence', 'closed'],
  fixing: ['verified', 'confirmed', 'needs_evidence'],
  verified: ['closed', 'confirmed', 'reopened'],
  closed: ['reopened'],
  reopened: ['triaged', 'confirmed', 'fixing'],
}

export type SideEffectKind = 'read_only' | 'isolated_worktree' | 'external_write_or_deploy'
export type IsolationLevel =
  | 'instance_independent'
  | 'session_independent'
  | 'model_family_independent'

export interface IndependenceCheckInput {
  verifier_role: StandardRoleId
  producer: {
    agent_id: string
    session_id: string
    model_family: string
  }
  verifier: {
    agent_id: string
    session_id: string
    model_family: string
  }
  required_level?: IsolationLevel
}

export interface IndependenceCheckResult {
  allowed: boolean
  instance_independent: boolean
  session_independent: boolean
  model_family_independent: boolean
  reason: string | null
}

/**
 * Hard conflict-of-interest gate (Section 7.5 & 7.7):
 * reviewer / validator / evaluator CANNOT be the same agent_id or session that produced the patch.
 */
export function checkIndependenceGate(input: IndependenceCheckInput): IndependenceCheckResult {
  const isJudgeRole = ['reviewer', 'validator', 'evaluator'].includes(input.verifier_role)
  const instanceIndependent = input.producer.agent_id !== input.verifier.agent_id
  const sessionIndependent = input.producer.session_id !== input.verifier.session_id
  const producerVendorFamily = extractVendorModelFamily(input.producer.model_family)
  const verifierVendorFamily = extractVendorModelFamily(input.verifier.model_family)
  const modelFamilyIndependent =
    producerVendorFamily !== 'unknown' &&
    verifierVendorFamily !== 'unknown' &&
    producerVendorFamily !== verifierVendorFamily

  if (!isJudgeRole) {
    return {
      allowed: true,
      instance_independent: instanceIndependent,
      session_independent: sessionIndependent,
      model_family_independent: modelFamilyIndependent,
      reason: null,
    }
  }

  if (!instanceIndependent) {
    return {
      allowed: false,
      instance_independent: false,
      session_independent: sessionIndependent,
      model_family_independent: modelFamilyIndependent,
      reason: `CONFLICT_OF_INTEREST: ${input.verifier_role} (${input.verifier.agent_id}) cannot verify patch produced by same agent_id`,
    }
  }

  if (!sessionIndependent) {
    return {
      allowed: false,
      instance_independent: true,
      session_independent: false,
      model_family_independent: modelFamilyIndependent,
      reason: `CONFLICT_OF_INTEREST: ${input.verifier_role} cannot verify patch in same session (${input.verifier.session_id})`,
    }
  }

  if (input.required_level === 'model_family_independent' && !modelFamilyIndependent) {
    return {
      allowed: false,
      instance_independent: true,
      session_independent: true,
      model_family_independent: false,
      reason: `CONFLICT_OF_INTEREST: high-risk verification requires cross-model_family independence (both '${verifierVendorFamily}')`,
    }
  }

  return {
    allowed: true,
    instance_independent: instanceIndependent,
    session_independent: sessionIndependent,
    model_family_independent: modelFamilyIndependent,
    reason: null,
  }
}

export function assertValidTransition<T extends string>(
  table: Record<T, readonly T[]>,
  from: T,
  to: T,
  aggregateType: string,
): void {
  const allowed = table[from]
  if (!allowed || !allowed.includes(to)) {
    throw new Error(`Illegal ${aggregateType} transition: '${from}' -> '${to}'`)
  }
}

export interface PipelineRunRecord {
  run_id: string
  parent_run_id: string | null
  workflow_id: string
  loop_id: string
  project_id: string
  env: TargetEnv
  ticket_id: string | null
  commit_sha: string | null
  artifact_digest: string | null
  lock_snapshot_digest: string | null
  status: PipelineRunStatus
  revision: number
  budget_usd: number
  spent_usd: number
  metadata: Record<string, unknown>
}

export interface TaskRecord {
  task_id: string
  run_id: string
  project_id: string
  env: TargetEnv
  role_id: StandardRoleId
  step_type: 'command' | 'skill' | 'gate'
  severity: FindingSeverity
  critical_path_depth: number
  depends_on: string[]
  base_commit: string
  write_scope: string[]
  required_locks: string[]
  required_modalities: string[]
  verification_criteria: string
  side_effect_kind: SideEffectKind
  isolation_level: IsolationLevel
  produced_by_agent_id: string | null
  produced_by_session_id: string | null
  produced_by_model_family: string | null
  timeout_ms: number
  budget_usd: number
  spent_usd: number
  status: TaskStatus
  revision: number
  fencing_token: number
  attempt_count: number
  last_error_signature: string | null
  same_error_streak: number
  last_evidence_digest: string | null
  idempotency_key: string | null
  enqueued_at: string
}

export interface TaskAttemptRecord {
  attempt_id: string
  task_id: string
  run_id: string
  attempt_no: number
  agent_id: string
  session_id: string
  model_profile_id: string
  requested_model: string | null
  actual_model: string | null
  receipt_status: 'verified' | 'unverified'
  fencing_token: number
  lease_id: string
  lease_expires_at: string
  status: TaskAttemptStatus
  revision: number
  artifact_digest: string | null
  error_signature: string | null
  evidence_digest: string | null
  cost_usd: number
  duration_ms: number
}

export interface VerdictRecord {
  verdict_id: string
  run_id: string
  task_id: string
  attempt_id: string
  artifact_digest: string
  verdict: Verdict
  flaky: boolean
  superseded: boolean
  independent_verified: boolean
  instance_independent: boolean
  session_independent: boolean
  model_family_independent: boolean
  evidence_refs: string[]
  missing_evidence: string[]
  created_at: string
}

export interface FindingRecord {
  finding_id: string
  dedup_key: string
  project_id: string
  env: TargetEnv
  journey: string
  category: string
  symptom: string
  error_signature: string
  severity: FindingSeverity
  role: string
  expected: string
  actual: string
  reproduction: string
  status: FindingStatus
  revision: number
  production_readback_release_id: string | null
  occurrences: Array<{
    occurrence_id: string
    run_id: string
    release_id: string | null
    evidence_refs: string[]
    occurred_at: string
  }>
}

export interface AttemptReportResult {
  accepted: boolean
  reason?: 'stale_fencing_token' | 'stale_revision' | 'illegal_transition' | 'circuit_breaker_tripped'
  task?: TaskRecord
  attempt?: TaskAttemptRecord
}

export interface ExpiredLeaseRecoveryAction {
  task_id: string
  attempt_id: string
  old_fencing_token: number
  new_fencing_token: number
  side_effect_kind: SideEffectKind
  resulting_task_status: TaskStatus
}

export class StateMachineEngine {
  constructor(private readonly store: OrchestratorStore) {}

  // --- PipelineRun ---
  public createRun(input: {
    run_id?: string
    parent_run_id?: string
    workflow_id: string
    loop_id: string
    project_id: string
    env: TargetEnv
    ticket_id?: string
    commit_sha?: string
    artifact_digest?: string
    lock_snapshot_digest?: string
    budget_usd?: number
    metadata?: Record<string, unknown>
    actor_id?: string
  }): PipelineRunRecord {
    const runId = input.run_id ?? `run-${randomUUID().slice(0, 8)}`
    const now = new Date().toISOString()

    return this.store.runInImmediateTransaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO pipeline_runs (
            run_id, parent_run_id, workflow_id, loop_id, project_id, env,
            ticket_id, commit_sha, artifact_digest, lock_snapshot_digest,
            status, revision, budget_usd, spent_usd, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', 1, ?, 0, ?, ?, ?)`,
        )
        .run(
          runId,
          input.parent_run_id ?? null,
          input.workflow_id,
          input.loop_id,
          input.project_id,
          input.env,
          input.ticket_id ?? null,
          input.commit_sha ?? null,
          input.artifact_digest ?? null,
          input.lock_snapshot_digest ?? null,
          input.budget_usd ?? 10,
          JSON.stringify(input.metadata ?? {}),
          now,
          now,
        )
      this.store.appendStateEvent({
        aggregate_type: 'run',
        aggregate_id: runId,
        revision: 1,
        from_state: 'none',
        to_state: 'planned',
        fencing_token: 0,
        reason_code: 'run_created',
        actor_id: input.actor_id ?? 'orchestrator',
        occurred_at: now,
      })
      return this.getRun(runId)!
    })
  }

  public getRun(runId: string): PipelineRunRecord | null {
    const row = this.store.db
      .prepare(`SELECT * FROM pipeline_runs WHERE run_id = ?`)
      .get(runId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      run_id: String(row.run_id),
      parent_run_id: row.parent_run_id ? String(row.parent_run_id) : null,
      workflow_id: String(row.workflow_id),
      loop_id: String(row.loop_id),
      project_id: String(row.project_id),
      env: row.env as TargetEnv,
      ticket_id: row.ticket_id ? String(row.ticket_id) : null,
      commit_sha: row.commit_sha ? String(row.commit_sha) : null,
      artifact_digest: row.artifact_digest ? String(row.artifact_digest) : null,
      lock_snapshot_digest: row.lock_snapshot_digest ? String(row.lock_snapshot_digest) : null,
      status: row.status as PipelineRunStatus,
      revision: Number(row.revision),
      budget_usd: Number(row.budget_usd),
      spent_usd: Number(row.spent_usd),
      metadata: JSON.parse(String(row.metadata_json)),
    }
  }

  public transitionRun(
    runId: string,
    toStatus: PipelineRunStatus,
    reasonCode: string,
    actorId: string,
    expectedRevision?: number,
    options?: { preserveInFlightLocks?: boolean },
  ): PipelineRunRecord {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const run = this.getRun(runId)
      if (!run) throw new Error(`PipelineRun not found: ${runId}`)
      if (expectedRevision !== undefined && run.revision !== expectedRevision) {
        this.store.appendAuditLog({
          category: 'stale_revision',
          aggregate_type: 'run',
          aggregate_id: runId,
          expected_revision: expectedRevision,
          actual_revision: run.revision,
          actor_id: actorId,
          reason_code: 'run_revision_mismatch',
          payload: { attempted_to: toStatus },
        })
        throw new Error(`Stale run revision: expected ${expectedRevision}, actual ${run.revision}`)
      }
      assertValidTransition(RUN_TRANSITIONS, run.status, toStatus, 'PipelineRun')
      const nextRev = run.revision + 1
      this.store.db
        .prepare(`UPDATE pipeline_runs SET status = ?, revision = ?, updated_at = ? WHERE run_id = ?`)
        .run(toStatus, nextRev, now, runId)
      this.store.appendStateEvent({
        aggregate_type: 'run',
        aggregate_id: runId,
        revision: nextRev,
        from_state: run.status,
        to_state: toStatus,
        fencing_token: 0,
        reason_code: reasonCode,
        actor_id: actorId,
        occurred_at: now,
      })

      if (toStatus === 'canceled') {
        const tasks = this.listTasksForRun(runId)
        const registry = new AgentRegistry(this.store)
        const preserveInFlightLocks = Boolean(options?.preserveInFlightLocks)
        for (const task of tasks) {
          if (['succeeded', 'failed', 'canceled', 'skipped'].includes(task.status)) {
            continue
          }
          if (
            preserveInFlightLocks &&
            ['leased', 'running', 'verifying', 'reconciling'].includes(task.status)
          ) {
            continue
          }
          const nextTaskRev = task.revision + 1
          this.store.db
            .prepare(`UPDATE tasks SET status = 'canceled', revision = ?, updated_at = ? WHERE task_id = ?`)
            .run(nextTaskRev, now, task.task_id)
          this.store.appendStateEvent({
            aggregate_type: 'task',
            aggregate_id: task.task_id,
            revision: nextTaskRev,
            from_state: task.status,
            to_state: 'canceled',
            fencing_token: task.fencing_token,
            reason_code: 'run_canceled_cascade',
            actor_id: actorId,
            occurred_at: now,
          })

          const activeAttempts = this.store.db
            .prepare(
              `SELECT attempt_id FROM task_attempts WHERE task_id = ? AND status IN ('leased', 'running')`,
            )
            .all(task.task_id) as { attempt_id: string }[]
          for (const attRow of activeAttempts) {
            const att = this.getAttempt(attRow.attempt_id)
            if (!att) continue
            const nextAttRev = att.revision + 1
            const casAtt = this.store.db
              .prepare(
                `UPDATE task_attempts SET status = 'canceled', revision = ?, updated_at = ?
                 WHERE attempt_id = ? AND status IN ('leased', 'running')`,
              )
              .run(nextAttRev, now, att.attempt_id)
            if (Number(casAtt.changes) > 0) {
              this.store.appendStateEvent({
                aggregate_type: 'attempt',
                aggregate_id: att.attempt_id,
                revision: nextAttRev,
                from_state: att.status,
                to_state: 'canceled',
                fencing_token: att.fencing_token,
                reason_code: 'run_canceled_cascade',
                actor_id: actorId,
                occurred_at: now,
              })
            }
            this.store.db
              .prepare(`DELETE FROM local_locks WHERE owner_attempt_id = ?`)
              .run(att.attempt_id)
            const casRel = this.store.db
              .prepare(
                `UPDATE task_attempts SET resources_released = 1, updated_at = ?
                 WHERE attempt_id = ? AND resources_released = 0`,
              )
              .run(now, att.attempt_id)
            if (Number(casRel.changes) > 0) {
              this.store.db
                .prepare(
                  `UPDATE agent_instances
                   SET active_leases = MAX(0, active_leases - 1), updated_at = ?
                   WHERE agent_id = ?`,
                )
                .run(now, att.agent_id)
              this.store.db
                .prepare(
                  `UPDATE quota_groups
                   SET active_parallel = MAX(0, active_parallel - 1)
                   WHERE quota_group_id = (SELECT quota_group_id FROM agent_instances WHERE agent_id = ?)`,
                )
                .run(att.agent_id)
              if (registry.getInstance(att.agent_id)) {
                registry.completeDrainIfIdle(att.agent_id, actorId)
              }
            }
          }

          this.store.db
            .prepare(`DELETE FROM local_locks WHERE owner_task_id = ?`)
            .run(task.task_id)
        }
      }

      return this.getRun(runId)!
    })
  }

  // --- Task ---
  public createTask(input: {
    task_id?: string
    run_id: string
    project_id: string
    env: TargetEnv
    role_id: StandardRoleId
    step_type?: 'command' | 'skill' | 'gate'
    severity?: FindingSeverity
    critical_path_depth?: number
    depends_on?: string[]
    base_commit?: string
    write_scope?: string[]
    required_locks?: string[]
    required_modalities?: string[]
    verification_criteria: string
    side_effect_kind?: SideEffectKind
    isolation_level?: IsolationLevel
    produced_by?: { agent_id: string; session_id: string; model_family: string }
    timeout_ms?: number
    budget_usd?: number
    idempotency_key?: string
    initial_status?: 'pending' | 'queued'
    actor_id?: string
  }): TaskRecord {
    const taskId = input.task_id ?? `task-${randomUUID().slice(0, 8)}`
    const now = new Date().toISOString()
    const initialStatus: TaskStatus =
      input.initial_status ?? ((input.depends_on?.length ?? 0) === 0 ? 'queued' : 'pending')

    return this.store.runInImmediateTransaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO tasks (
            task_id, run_id, project_id, env, role_id, step_type, severity, critical_path_depth,
            depends_on_json, base_commit, write_scope_json, required_locks_json, required_modalities_json,
            verification_criteria, side_effect_kind, isolation_level,
            produced_by_agent_id, produced_by_session_id, produced_by_model_family,
            timeout_ms, budget_usd, spent_usd, status, revision, fencing_token, attempt_count,
            idempotency_key, enqueued_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1, 0, 0, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          input.run_id,
          input.project_id,
          input.env,
          input.role_id,
          input.step_type ?? 'skill',
          input.severity ?? 'P2',
          input.critical_path_depth ?? 0,
          JSON.stringify(input.depends_on ?? []),
          input.base_commit ?? '',
          JSON.stringify(input.write_scope ?? []),
          JSON.stringify(input.required_locks ?? []),
          JSON.stringify(input.required_modalities ?? []),
          input.verification_criteria,
          input.side_effect_kind ?? 'read_only',
          input.isolation_level ?? 'instance_independent',
          input.produced_by?.agent_id ?? null,
          input.produced_by?.session_id ?? null,
          input.produced_by?.model_family ?? null,
          input.timeout_ms ?? 300_000,
          input.budget_usd ?? 2,
          initialStatus,
          input.idempotency_key ?? null,
          now,
          now,
          now,
        )
      this.store.appendStateEvent({
        aggregate_type: 'task',
        aggregate_id: taskId,
        revision: 1,
        from_state: 'none',
        to_state: initialStatus,
        fencing_token: 0,
        reason_code: 'task_created',
        actor_id: input.actor_id ?? 'planner',
        occurred_at: now,
      })
      return this.getTask(taskId)!
    })
  }

  public getTask(taskId: string): TaskRecord | null {
    const row = this.store.db
      .prepare(`SELECT * FROM tasks WHERE task_id = ?`)
      .get(taskId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.hydrateTask(row)
  }

  public listTasksForRun(runId: string): TaskRecord[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM tasks WHERE run_id = ? ORDER BY rowid ASC`)
      .all(runId) as Record<string, unknown>[]
    return rows.map((r) => this.hydrateTask(r))
  }

  public transitionTask(
    taskId: string,
    toStatus: TaskStatus,
    reasonCode: string,
    actorId: string,
    options?: {
      expected_revision?: number
      fencing_token?: number
      independent_verified?: boolean
    },
  ): TaskRecord {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const task = this.getTask(taskId)
      if (!task) throw new Error(`Task not found: ${taskId}`)

      if (options?.expected_revision !== undefined && task.revision !== options.expected_revision) {
        this.store.appendAuditLog({
          category: 'stale_revision',
          aggregate_type: 'task',
          aggregate_id: taskId,
          fencing_token: options.fencing_token ?? task.fencing_token,
          expected_revision: options.expected_revision,
          actual_revision: task.revision,
          actor_id: actorId,
          reason_code: 'task_revision_mismatch',
          payload: { attempted_to: toStatus },
        })
        throw new Error(`Stale task revision for ${taskId}: expected ${options.expected_revision}, actual ${task.revision}`)
      }

      if (
        options?.fencing_token !== undefined &&
        task.fencing_token > 0 &&
        options.fencing_token !== task.fencing_token
      ) {
        this.store.appendAuditLog({
          category: 'stale_fencing_token',
          aggregate_type: 'task',
          aggregate_id: taskId,
          fencing_token: options.fencing_token,
          actual_revision: task.revision,
          actor_id: actorId,
          reason_code: 'task_fencing_token_mismatch',
          payload: { expected_fencing_token: task.fencing_token, attempted_to: toStatus },
        })
        throw new Error(
          `STALE_FENCING_TOKEN: task '${taskId}' fencing_token mismatch (provided ${options.fencing_token}, current ${task.fencing_token})`,
        )
      }

      assertValidTransition(TASK_TRANSITIONS, task.status, toStatus, 'Task')

      // Hard invariant: coding/repair tasks cannot skip verifying -> succeeded
      if (
        (task.role_id === 'builder' || task.role_id === 'repairer') &&
        task.status === 'running' &&
        toStatus === 'succeeded'
      ) {
        throw new Error(
          `Invariant violation: ${task.role_id} task '${taskId}' must enter 'verifying' before 'succeeded'`,
        )
      }

      if (
        task.status === 'verifying' &&
        toStatus === 'succeeded' &&
        options?.independent_verified !== true
      ) {
        throw new Error(
          `Invariant violation: task '${taskId}' cannot transition verifying -> succeeded without independent verification`,
        )
      }

      // Hard invariant: pending task cannot move to queued if dependencies are unfinished
      // (downstream verifier roles may queue to independently verify an upstream builder/repairer task in 'verifying')
      const isVerifierRole =
        task.role_id === 'validator' ||
        task.role_id === 'reviewer' ||
        task.role_id === 'evaluator'
      if (task.status === 'pending' && toStatus === 'queued' && task.depends_on.length > 0) {
        for (const depId of task.depends_on) {
          const dep = this.getTask(depId)
          const depSatisfied =
            Boolean(dep) &&
            (dep!.status === 'succeeded' ||
              (isVerifierRole &&
                dep!.status === 'verifying' &&
                (dep!.role_id === 'builder' || dep!.role_id === 'repairer')))
          if (!depSatisfied) {
            throw new Error(
              `Invariant violation: task '${taskId}' dependency '${depId}' is not succeeded`,
            )
          }
        }
      }

      const nextRev = task.revision + 1
      this.store.db
        .prepare(`UPDATE tasks SET status = ?, revision = ?, updated_at = ? WHERE task_id = ?`)
        .run(toStatus, nextRev, now, taskId)
      this.store.appendStateEvent({
        aggregate_type: 'task',
        aggregate_id: taskId,
        revision: nextRev,
        from_state: task.status,
        to_state: toStatus,
        fencing_token: options?.fencing_token ?? task.fencing_token,
        reason_code: reasonCode,
        actor_id: actorId,
        occurred_at: now,
      })
      return this.getTask(taskId)!
    })
  }

  // --- Atomic Attempt Lease & Fenced Report ---
  public leaseTaskAttempt(input: {
    task_id: string
    agent_id: string
    session_id?: string
    model_profile_id: string
    requested_model?: string
    lease_ttl_ms?: number
    fencing_token?: number
    actor_id?: string
    now?: Date
  }): { task: TaskRecord; attempt: TaskAttemptRecord } {
    const nowDate = input.now ?? new Date()
    const now = nowDate.toISOString()
    const expiresAt = new Date(nowDate.getTime() + (input.lease_ttl_ms ?? 60_000)).toISOString()

    return this.store.runInImmediateTransaction(() => {
      const task = this.getTask(input.task_id)
      if (!task) throw new Error(`Task not found: ${input.task_id}`)
      assertValidTransition(TASK_TRANSITIONS, task.status, 'leased', 'Task')

      const nextToken = input.fencing_token ?? task.fencing_token + 1
      const attemptNo = task.attempt_count + 1
      const attemptId = `att-${task.task_id}-${String(attemptNo).padStart(2, '0')}`
      const leaseId = `lease-${randomUUID().slice(0, 8)}`
      const sessionId = input.session_id ?? `sess-${randomUUID().slice(0, 8)}`
      const nextTaskRev = task.revision + 1

      this.store.db
        .prepare(
          `UPDATE tasks
           SET status = 'leased', revision = ?, fencing_token = ?, attempt_count = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(nextTaskRev, nextToken, attemptNo, now, task.task_id)

      this.store.db
        .prepare(
          `INSERT INTO task_attempts (
            attempt_id, task_id, run_id, attempt_no, agent_id, session_id, model_profile_id,
            requested_model, actual_model, receipt_status, fencing_token, lease_id, lease_expires_at,
            status, revision, cost_usd, duration_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unverified', ?, ?, ?, 'leased', 1, 0, 0, ?, ?)`,
        )
        .run(
          attemptId,
          task.task_id,
          task.run_id,
          attemptNo,
          input.agent_id,
          sessionId,
          input.model_profile_id,
          input.requested_model ?? input.model_profile_id,
          nextToken,
          leaseId,
          expiresAt,
          now,
          now,
        )

      this.store.appendStateEvent({
        aggregate_type: 'task',
        aggregate_id: task.task_id,
        revision: nextTaskRev,
        from_state: task.status,
        to_state: 'leased',
        fencing_token: nextToken,
        reason_code: 'attempt_leased',
        actor_id: input.actor_id ?? input.agent_id,
        occurred_at: now,
      })

      this.store.appendStateEvent({
        aggregate_type: 'attempt',
        aggregate_id: attemptId,
        revision: 1,
        from_state: 'none',
        to_state: 'leased',
        fencing_token: nextToken,
        reason_code: 'attempt_created',
        actor_id: input.actor_id ?? input.agent_id,
        occurred_at: now,
      })

      return {
        task: this.getTask(task.task_id)!,
        attempt: this.getAttempt(attemptId)!,
      }
    })
  }

  public startAttempt(
    attemptId: string,
    fencingToken: number,
    actorId: string,
  ): AttemptReportResult {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const attempt = this.getAttempt(attemptId)
      if (!attempt) throw new Error(`Attempt not found: ${attemptId}`)
      const task = this.getTask(attempt.task_id)!

      if (fencingToken !== task.fencing_token || fencingToken !== attempt.fencing_token) {
        this.store.appendAuditLog({
          category: 'stale_fencing_token',
          aggregate_type: 'attempt',
          aggregate_id: attemptId,
          fencing_token: fencingToken,
          actual_revision: task.revision,
          actor_id: actorId,
          reason_code: 'stale_token_start_rejected',
          payload: { current_task_token: task.fencing_token, attempt_token: attempt.fencing_token },
        })
        return { accepted: false, reason: 'stale_fencing_token' }
      }

      assertValidTransition(ATTEMPT_TRANSITIONS, attempt.status, 'running', 'TaskAttempt')
      assertValidTransition(TASK_TRANSITIONS, task.status, 'running', 'Task')

      const nextAttRev = attempt.revision + 1
      const nextTaskRev = task.revision + 1

      this.store.db
        .prepare(`UPDATE task_attempts SET status = 'running', revision = ?, updated_at = ? WHERE attempt_id = ?`)
        .run(nextAttRev, now, attemptId)
      this.store.db
        .prepare(`UPDATE tasks SET status = 'running', revision = ?, updated_at = ? WHERE task_id = ?`)
        .run(nextTaskRev, now, task.task_id)

      this.store.appendStateEvent({
        aggregate_type: 'attempt',
        aggregate_id: attemptId,
        revision: nextAttRev,
        from_state: attempt.status,
        to_state: 'running',
        fencing_token: fencingToken,
        reason_code: 'attempt_started',
        actor_id: actorId,
        occurred_at: now,
      })
      this.store.appendStateEvent({
        aggregate_type: 'task',
        aggregate_id: task.task_id,
        revision: nextTaskRev,
        from_state: task.status,
        to_state: 'running',
        fencing_token: fencingToken,
        reason_code: 'task_running',
        actor_id: actorId,
        occurred_at: now,
      })

      return {
        accepted: true,
        task: this.getTask(task.task_id)!,
        attempt: this.getAttempt(attemptId)!,
      }
    })
  }

  /**
   * Reports completion/failure for an attempt.
   * Rejects stale fencing_token or stale task_revision -> logs to audit_logs only, NEVER overwrites!
   */
  public reportAttemptResult(input: {
    attempt_id: string
    fencing_token: number
    expected_task_revision?: number
    outcome: 'succeeded' | 'failed' | 'timed_out'
    actor_id: string
    artifact_digest?: string
    actual_model?: string | null
    error_signature?: string
    evidence_digest?: string
    cost_usd?: number
    duration_ms?: number
    reason_code?: string
  }): AttemptReportResult {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const attempt = this.getAttempt(input.attempt_id)
      if (!attempt) throw new Error(`Attempt not found: ${input.attempt_id}`)
      const task = this.getTask(attempt.task_id)!

      // 1. Fencing token check (stale late report must NEVER overwrite state or free newer slot)
      if (input.fencing_token !== task.fencing_token || input.fencing_token !== attempt.fencing_token) {
        this.store.appendAuditLog({
          category: 'stale_late_report',
          aggregate_type: 'attempt',
          aggregate_id: attempt.attempt_id,
          fencing_token: input.fencing_token,
          expected_revision: input.expected_task_revision ?? null,
          actual_revision: task.revision,
          actor_id: input.actor_id,
          reason_code: 'stale_fencing_token_rejected',
          payload: {
            current_task_token: task.fencing_token,
            attempt_token: attempt.fencing_token,
            reported_outcome: input.outcome,
            provider_cost_usd: input.cost_usd ?? 0,
          },
        })
        return { accepted: false, reason: 'stale_fencing_token', task, attempt }
      }

      // 2. Optimistic revision check
      if (
        input.expected_task_revision !== undefined &&
        input.expected_task_revision !== task.revision
      ) {
        this.store.appendAuditLog({
          category: 'stale_late_report',
          aggregate_type: 'task',
          aggregate_id: task.task_id,
          fencing_token: input.fencing_token,
          expected_revision: input.expected_task_revision,
          actual_revision: task.revision,
          actor_id: input.actor_id,
          reason_code: 'stale_revision_rejected',
          payload: { reported_outcome: input.outcome, provider_cost_usd: input.cost_usd ?? 0 },
        })
        return { accepted: false, reason: 'stale_revision', task, attempt }
      }

      // 3. Check attempt is not already terminal
      if (!ATTEMPT_TRANSITIONS[attempt.status].includes(input.outcome)) {
        this.store.appendAuditLog({
          category: 'illegal_late_report',
          aggregate_type: 'attempt',
          aggregate_id: attempt.attempt_id,
          fencing_token: input.fencing_token,
          actual_revision: attempt.revision,
          actor_id: input.actor_id,
          reason_code: 'attempt_already_terminal',
          payload: { from: attempt.status, to: input.outcome },
        })
        return { accepted: false, reason: 'illegal_transition', task, attempt }
      }

      const receipt = verifyModelReceipt(
        attempt.requested_model ?? attempt.model_profile_id,
        input.actual_model,
      )
      const costDelta = input.cost_usd ?? 0
      const nextAttRev = attempt.revision + 1

      this.store.db
        .prepare(
          `UPDATE task_attempts
           SET status = ?, revision = ?, actual_model = ?, receipt_status = ?,
               artifact_digest = ?, error_signature = ?, evidence_digest = ?,
               cost_usd = cost_usd + ?, duration_ms = ?, updated_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          input.outcome,
          nextAttRev,
          receipt.actual_model,
          receipt.receipt_status,
          input.artifact_digest ?? null,
          input.error_signature ?? null,
          input.evidence_digest ?? null,
          costDelta,
          input.duration_ms ?? 0,
          now,
          attempt.attempt_id,
        )

      this.store.appendStateEvent({
        aggregate_type: 'attempt',
        aggregate_id: attempt.attempt_id,
        revision: nextAttRev,
        from_state: attempt.status,
        to_state: input.outcome,
        fencing_token: input.fencing_token,
        reason_code: input.reason_code ?? `attempt_${input.outcome}`,
        actor_id: input.actor_id,
        occurred_at: now,
      })

      // Update run, task & quota group spent cost
      this.store.db
        .prepare(`UPDATE pipeline_runs SET spent_usd = spent_usd + ?, updated_at = ? WHERE run_id = ?`)
        .run(costDelta, now, task.run_id)
      if (costDelta > 0) {
        this.store.db
          .prepare(
            `UPDATE quota_groups
             SET spent_usd = spent_usd + ?
             WHERE quota_group_id = (SELECT quota_group_id FROM agent_instances WHERE agent_id = ?)`,
          )
          .run(costDelta, attempt.agent_id)
      }

      let nextTaskStatus: TaskStatus
      let reasonCode = input.reason_code ?? `attempt_${input.outcome}`
      let newErrorSig = task.last_error_signature
      let newStreak = task.same_error_streak
      let newEvidenceDigest = task.last_evidence_digest
      let circuitTripped = false

      if (input.outcome === 'succeeded') {
        // Coding/repair tasks MUST go to verifying, never directly succeeded
        nextTaskStatus =
          task.role_id === 'builder' || task.role_id === 'repairer' ? 'verifying' : 'succeeded'
        newStreak = 0

        // Propagate producer provenance to downstream verifier/judge tasks in this run so
        // checkIndependenceGate prevents the same agent/session/model_family from self-verifying.
        const mpRow = this.store.db
          .prepare(`SELECT model_family FROM model_profiles WHERE model_profile_id = ?`)
          .get(attempt.model_profile_id) as { model_family?: string } | undefined
        const producerModelFamily =
          mpRow?.model_family?.trim() ||
          extractVendorModelFamily(attempt.actual_model ?? attempt.model_profile_id)
        const downstreamTasks = this.listTasksForRun(task.run_id)
        for (const downstream of downstreamTasks) {
          const isJudge =
            downstream.role_id === 'reviewer' ||
            downstream.role_id === 'validator' ||
            downstream.role_id === 'evaluator'
          if (!isJudge || !downstream.depends_on.includes(task.task_id)) continue
          this.store.db
            .prepare(
              `UPDATE tasks
               SET produced_by_agent_id = ?, produced_by_session_id = ?, produced_by_model_family = ?, updated_at = ?
               WHERE task_id = ?`,
            )
            .run(
              attempt.agent_id,
              attempt.session_id,
              producerModelFamily,
              now,
              downstream.task_id,
            )
        }

        // If new artifact produced, mark prior verdicts on older artifact as superseded
        if (input.artifact_digest) {
          this.supersedeStaleVerdicts(task.run_id, input.artifact_digest)
        }
      } else {
        // Check 2x same error_signature without new evidence circuit breaker (Section 7.6)
        const errSig = input.error_signature ?? 'unknown_error'
        const evDigest = input.evidence_digest ?? ''
        const sameError = task.last_error_signature === errSig
        const hasNewEvidence = evDigest !== '' && evDigest !== (task.last_evidence_digest ?? '')

        if (sameError && !hasNewEvidence) {
          newStreak = task.same_error_streak + 1
        } else {
          newStreak = 1
        }
        newErrorSig = errSig
        newEvidenceDigest = evDigest || task.last_evidence_digest

        const newTaskSpent = task.spent_usd + costDelta
        if (newStreak >= 2) {
          nextTaskStatus = 'blocked'
          reasonCode = 'circuit_breaker_repeated_error'
          circuitTripped = true
        } else if (newTaskSpent > task.budget_usd) {
          nextTaskStatus = 'blocked'
          reasonCode = 'budget_exceeded'
          circuitTripped = true
        } else {
          nextTaskStatus = 'retry_wait'
        }
      }

      const nextTaskRev = task.revision + 1
      this.store.db
        .prepare(
          `UPDATE tasks
           SET status = ?, revision = ?, spent_usd = spent_usd + ?,
               last_error_signature = ?, same_error_streak = ?, last_evidence_digest = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(
          nextTaskStatus,
          nextTaskRev,
          costDelta,
          newErrorSig,
          newStreak,
          newEvidenceDigest,
          now,
          task.task_id,
        )

      this.store.appendStateEvent({
        aggregate_type: 'task',
        aggregate_id: task.task_id,
        revision: nextTaskRev,
        from_state: task.status,
        to_state: nextTaskStatus,
        fencing_token: input.fencing_token,
        reason_code: reasonCode,
        actor_id: input.actor_id,
        occurred_at: now,
      })

      return {
        accepted: true,
        reason: circuitTripped ? 'circuit_breaker_tripped' : undefined,
        task: this.getTask(task.task_id)!,
        attempt: this.getAttempt(attempt.attempt_id)!,
      }
    })
  }

  public getAttempt(attemptId: string): TaskAttemptRecord | null {
    const row = this.store.db
      .prepare(`SELECT * FROM task_attempts WHERE attempt_id = ?`)
      .get(attemptId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      attempt_id: String(row.attempt_id),
      task_id: String(row.task_id),
      run_id: String(row.run_id),
      attempt_no: Number(row.attempt_no),
      agent_id: String(row.agent_id),
      session_id: String(row.session_id),
      model_profile_id: String(row.model_profile_id),
      requested_model: row.requested_model ? String(row.requested_model) : null,
      actual_model: row.actual_model ? String(row.actual_model) : null,
      receipt_status: row.receipt_status as 'verified' | 'unverified',
      fencing_token: Number(row.fencing_token),
      lease_id: String(row.lease_id),
      lease_expires_at: String(row.lease_expires_at),
      status: row.status as TaskAttemptStatus,
      revision: Number(row.revision),
      artifact_digest: row.artifact_digest ? String(row.artifact_digest) : null,
      error_signature: row.error_signature ? String(row.error_signature) : null,
      evidence_digest: row.evidence_digest ? String(row.evidence_digest) : null,
      cost_usd: Number(row.cost_usd),
      duration_ms: Number(row.duration_ms),
    }
  }

  public listAttemptsForTask(taskId: string): TaskAttemptRecord[] {
    const rows = this.store.db
      .prepare(`SELECT attempt_id FROM task_attempts WHERE task_id = ? ORDER BY attempt_no ASC`)
      .all(taskId) as { attempt_id: string }[]
    return rows.map((r) => this.getAttempt(r.attempt_id)!)
  }

  // --- Crash / Heartbeat Expiry Recovery (Section 7.7) ---
  public recoverExpiredLeases(
    now = new Date(),
    actorId = 'recovery-reaper',
    options?: { maxRetries?: number },
  ): ExpiredLeaseRecoveryAction[] {
    const nowIso = now.toISOString()
    const maxRetries = Math.max(1, options?.maxRetries ?? 3)
    return this.store.runInImmediateTransaction(() => {
      const expired = this.store.db
        .prepare(
          `SELECT attempt_id FROM task_attempts
           WHERE status IN ('leased', 'running') AND lease_expires_at <= ?`,
        )
        .all(nowIso) as { attempt_id: string }[]

      const actions: ExpiredLeaseRecoveryAction[] = []
      const registry = new AgentRegistry(this.store)

      for (const row of expired) {
        const attempt = this.getAttempt(row.attempt_id)!
        const task = this.getTask(attempt.task_id)!
        const oldToken = task.fencing_token
        const newToken = oldToken + 1

        // 1. Mark attempt lost atomically via CAS (WHERE status IN ('leased','running'))
        const nextAttRev = attempt.revision + 1
        const casAttempt = this.store.db
          .prepare(
            `UPDATE task_attempts SET status = 'lost', revision = ?, updated_at = ?
             WHERE attempt_id = ? AND status IN ('leased', 'running')`,
          )
          .run(nextAttRev, nowIso, attempt.attempt_id)
        if (Number(casAttempt.changes) === 0) {
          continue
        }
        this.store.appendStateEvent({
          aggregate_type: 'attempt',
          aggregate_id: attempt.attempt_id,
          revision: nextAttRev,
          from_state: attempt.status,
          to_state: 'lost',
          fencing_token: oldToken,
          reason_code: 'heartbeat_expired_lease_lost',
          actor_id: actorId,
          occurred_at: nowIso,
        })

        // 2. Release local physical locks & decrement active_leases/quota ONCE (CAS on resources_released)
        this.store.db
          .prepare(`DELETE FROM local_locks WHERE owner_attempt_id = ?`)
          .run(attempt.attempt_id)
        const casRelease = this.store.db
          .prepare(
            `UPDATE task_attempts SET resources_released = 1, updated_at = ?
             WHERE attempt_id = ? AND resources_released = 0`,
          )
          .run(nowIso, attempt.attempt_id)
        if (Number(casRelease.changes) > 0) {
          this.store.db
            .prepare(
              `UPDATE agent_instances
               SET active_leases = MAX(0, active_leases - 1), updated_at = ?
               WHERE agent_id = ?`,
            )
            .run(nowIso, attempt.agent_id)
          this.store.db
            .prepare(
              `UPDATE quota_groups
               SET active_parallel = MAX(0, active_parallel - 1)
               WHERE quota_group_id = (SELECT quota_group_id FROM agent_instances WHERE agent_id = ?)`,
            )
            .run(attempt.agent_id)
          if (registry.getInstance(attempt.agent_id)) {
            registry.completeDrainIfIdle(attempt.agent_id, actorId)
          }
        }

        // 3. Branch by side_effect_kind & retry cap
        if (task.side_effect_kind === 'external_write_or_deploy') {
          const nextTaskRev = task.revision + 1
          this.store.db
            .prepare(
              `UPDATE tasks SET status = 'reconciling', revision = ?, fencing_token = ?, updated_at = ? WHERE task_id = ?`,
            )
            .run(nextTaskRev, newToken, nowIso, task.task_id)
          this.store.appendStateEvent({
            aggregate_type: 'task',
            aggregate_id: task.task_id,
            revision: nextTaskRev,
            from_state: task.status,
            to_state: 'reconciling',
            fencing_token: newToken,
            reason_code: 'external_write_lost_requires_reconcile',
            actor_id: actorId,
            occurred_at: nowIso,
          })
          actions.push({
            task_id: task.task_id,
            attempt_id: attempt.attempt_id,
            old_fencing_token: oldToken,
            new_fencing_token: newToken,
            side_effect_kind: task.side_effect_kind,
            resulting_task_status: 'reconciling',
          })
        } else if (task.attempt_count >= maxRetries) {
          const blockedRev = task.revision + 1
          this.store.db
            .prepare(
              `UPDATE tasks SET status = 'blocked', revision = ?, fencing_token = ?, updated_at = ? WHERE task_id = ?`,
            )
            .run(blockedRev, newToken, nowIso, task.task_id)
          this.store.appendStateEvent({
            aggregate_type: 'task',
            aggregate_id: task.task_id,
            revision: blockedRev,
            from_state: task.status,
            to_state: 'blocked',
            fencing_token: newToken,
            reason_code: 'lease_expiry_max_retries_exceeded',
            actor_id: actorId,
            occurred_at: nowIso,
          })
          actions.push({
            task_id: task.task_id,
            attempt_id: attempt.attempt_id,
            old_fencing_token: oldToken,
            new_fencing_token: newToken,
            side_effect_kind: task.side_effect_kind,
            resulting_task_status: 'blocked',
          })
        } else {
          // read_only or isolated_worktree: retry_wait -> queued
          const retryRev = task.revision + 1
          this.store.db
            .prepare(
              `UPDATE tasks SET status = 'retry_wait', revision = ?, fencing_token = ?, updated_at = ? WHERE task_id = ?`,
            )
            .run(retryRev, newToken, nowIso, task.task_id)
          this.store.appendStateEvent({
            aggregate_type: 'task',
            aggregate_id: task.task_id,
            revision: retryRev,
            from_state: task.status,
            to_state: 'retry_wait',
            fencing_token: newToken,
            reason_code: 'heartbeat_expired_safe_retry',
            actor_id: actorId,
            occurred_at: nowIso,
          })

          const queuedRev = retryRev + 1
          this.store.db
            .prepare(`UPDATE tasks SET status = 'queued', revision = ?, updated_at = ? WHERE task_id = ?`)
            .run(queuedRev, nowIso, task.task_id)
          this.store.appendStateEvent({
            aggregate_type: 'task',
            aggregate_id: task.task_id,
            revision: queuedRev,
            from_state: 'retry_wait',
            to_state: 'queued',
            fencing_token: newToken,
            reason_code: 'requeued_after_clean_worktree_recovery',
            actor_id: actorId,
            occurred_at: nowIso,
          })
          actions.push({
            task_id: task.task_id,
            attempt_id: attempt.attempt_id,
            old_fencing_token: oldToken,
            new_fencing_token: newToken,
            side_effect_kind: task.side_effect_kind,
            resulting_task_status: 'queued',
          })
        }
      }

      return actions
    })
  }

  /**
   * Resolves a task stuck in `reconciling` after checking authoritative remote state (Section 7.7 & 8.4 Case 3).
   */
  public reconcileRemoteTask(
    taskId: string,
    remoteState: 'confirmed_applied' | 'confirmed_not_applied' | 'unknown',
    actorId: string,
  ): TaskRecord {
    const task = this.getTask(taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    if (task.status !== 'reconciling') {
      throw new Error(`Task '${taskId}' is not in reconciling state (actual: ${task.status})`)
    }
    if (remoteState === 'confirmed_applied') {
      return this.transitionTask(taskId, 'verifying', 'remote_reconcile_confirmed_applied', actorId)
    }
    if (remoteState === 'confirmed_not_applied') {
      return this.transitionTask(taskId, 'queued', 'remote_reconcile_not_applied_retry', actorId)
    }
    return this.transitionTask(taskId, 'blocked', 'remote_reconcile_unknown_blocked', actorId)
  }

  // --- Verdict (with flaky & superseded tags) ---
  public recordVerdict(input: {
    run_id: string
    task_id: string
    attempt_id: string
    artifact_digest: string
    verdict: Verdict
    evidence_refs: string[]
    required_evidence?: string[]
    independence?: IndependenceCheckResult
  }): VerdictRecord {
    const now = new Date().toISOString()
    const verdictId = `vrd-${randomUUID().slice(0, 8)}`

    return this.store.runInImmediateTransaction(() => {
      const missingEvidence = (input.required_evidence ?? []).filter(
        (req) => !input.evidence_refs.some((ev) => ev.includes(req)),
      )

      // Hard rule (Section 4.5 & 8.4 Case 1): missing required evidence MUST be inconclusive, never passed
      const effectiveVerdict: Verdict =
        missingEvidence.length > 0 && input.verdict === 'passed' ? 'inconclusive' : input.verdict

      // Flaky detection: prior failed attempt on same task + same artifact_digest, now passed
      let isFlaky = false
      if (effectiveVerdict === 'passed') {
        const priorFailed = this.store.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM verdicts
             WHERE task_id = ? AND artifact_digest = ? AND verdict = 'failed'`,
          )
          .get(input.task_id, input.artifact_digest) as { cnt: number }
        if (priorFailed.cnt > 0) {
          isFlaky = true
        }
      }

      const indep = input.independence
      const independentVerified = Boolean(indep?.allowed && indep.instance_independent && indep.session_independent)

      this.store.db
        .prepare(
          `INSERT INTO verdicts (
            verdict_id, run_id, task_id, attempt_id, artifact_digest, verdict,
            flaky, superseded, independent_verified, instance_independent, session_independent,
            model_family_independent, evidence_refs_json, missing_evidence_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          verdictId,
          input.run_id,
          input.task_id,
          input.attempt_id,
          input.artifact_digest,
          effectiveVerdict,
          isFlaky ? 1 : 0,
          independentVerified ? 1 : 0,
          indep?.instance_independent ? 1 : 0,
          indep?.session_independent ? 1 : 0,
          indep?.model_family_independent ? 1 : 0,
          JSON.stringify(input.evidence_refs),
          JSON.stringify(missingEvidence),
          now,
        )

      return this.getVerdict(verdictId)!
    })
  }

  public supersedeStaleVerdicts(runId: string, newArtifactDigest: string): number {
    const info = this.store.db
      .prepare(
        `UPDATE verdicts SET superseded = 1
         WHERE run_id = ? AND artifact_digest != ? AND superseded = 0`,
      )
      .run(runId, newArtifactDigest)
    return Number(info.changes)
  }

  public getVerdict(verdictId: string): VerdictRecord | null {
    const row = this.store.db
      .prepare(`SELECT * FROM verdicts WHERE verdict_id = ?`)
      .get(verdictId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.hydrateVerdict(row)
  }

  public listVerdictsForRun(runId: string): VerdictRecord[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM verdicts WHERE run_id = ? ORDER BY rowid ASC`)
      .all(runId) as Record<string, unknown>[]
    return rows.map((r) => this.hydrateVerdict(r))
  }

  // --- Finding (with dedup & close invariants) ---
  public reportFinding(input: {
    finding_id?: string
    run_id: string
    project_id: string
    env: TargetEnv
    journey: string
    category: string
    symptom: string
    error_signature: string
    severity: FindingSeverity
    role?: string
    release_id?: string
    expected: string
    actual: string
    evidence_refs: string[]
    reproduction?: string
    actor_id?: string
  }): { finding: FindingRecord; deduplicated: boolean } {
    const now = new Date().toISOString()
    const dedupKey = [
      input.project_id,
      input.env,
      input.journey,
      input.symptom,
      input.error_signature,
    ].join('::')

    return this.store.runInImmediateTransaction(() => {
      const existing = this.store.db
        .prepare(`SELECT finding_id FROM findings WHERE dedup_key = ?`)
        .get(dedupKey) as { finding_id: string } | undefined

      if (existing) {
        this.store.db
          .prepare(
            `INSERT INTO finding_occurrences (occurrence_id, finding_id, run_id, release_id, evidence_refs_json, occurred_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `occ-${randomUUID().slice(0, 8)}`,
            existing.finding_id,
            input.run_id,
            input.release_id ?? null,
            JSON.stringify(input.evidence_refs),
            now,
          )
        this.store.db
          .prepare(`UPDATE findings SET updated_at = ? WHERE finding_id = ?`)
          .run(now, existing.finding_id)
        return { finding: this.getFinding(existing.finding_id)!, deduplicated: true }
      }

      const findingId = input.finding_id ?? `F-${randomUUID().slice(0, 8)}`
      this.store.db
        .prepare(
          `INSERT INTO findings (
            finding_id, dedup_key, project_id, env, journey, category, symptom, error_signature,
            severity, role, expected, actual, reproduction, status, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)`,
        )
        .run(
          findingId,
          dedupKey,
          input.project_id,
          input.env,
          input.journey,
          input.category,
          input.symptom,
          input.error_signature,
          input.severity,
          input.role ?? 'customer',
          input.expected,
          input.actual,
          input.reproduction ?? 'confirmed',
          now,
          now,
        )

      this.store.db
        .prepare(
          `INSERT INTO finding_occurrences (occurrence_id, finding_id, run_id, release_id, evidence_refs_json, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `occ-${randomUUID().slice(0, 8)}`,
          findingId,
          input.run_id,
          input.release_id ?? null,
          JSON.stringify(input.evidence_refs),
          now,
        )

      this.store.appendStateEvent({
        aggregate_type: 'finding',
        aggregate_id: findingId,
        revision: 1,
        from_state: 'none',
        to_state: 'open',
        fencing_token: 0,
        reason_code: 'finding_created',
        actor_id: input.actor_id ?? 'inspector',
        occurred_at: now,
      })

      return { finding: this.getFinding(findingId)!, deduplicated: false }
    })
  }

  public transitionFinding(
    findingId: string,
    toStatus: FindingStatus,
    reasonCode: string,
    actorId: string,
    options?: {
      verdict?: VerdictRecord
      production_readback_release_id?: string
    },
  ): FindingRecord {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const finding = this.getFinding(findingId)
      if (!finding) throw new Error(`Finding not found: ${findingId}`)
      assertValidTransition(FINDING_TRANSITIONS, finding.status, toStatus, 'Finding')

      // Hard invariant: fixing -> verified requires independent passed verdict with zero missing evidence
      if (finding.status === 'fixing' && toStatus === 'verified') {
        const v = options?.verdict
        if (!v || v.verdict !== 'passed' || !v.independent_verified || v.missing_evidence.length > 0 || v.superseded) {
          throw new Error(
            `Cannot verify finding '${findingId}': requires non-superseded, independently verified 'passed' verdict with complete evidence`,
          )
        }
      }

      // Hard invariant: cannot close production finding without production readback release_id
      if (toStatus === 'closed' && finding.status === 'verified' && finding.env === 'production') {
        if (!options?.production_readback_release_id) {
          throw new Error(
            `Cannot close production finding '${findingId}' without production_readback_release_id`,
          )
        }
      }

      const nextRev = finding.revision + 1
      this.store.db
        .prepare(
          `UPDATE findings
           SET status = ?, revision = ?, production_readback_release_id = COALESCE(?, production_readback_release_id), updated_at = ?
           WHERE finding_id = ?`,
        )
        .run(toStatus, nextRev, options?.production_readback_release_id ?? null, now, findingId)

      this.store.appendStateEvent({
        aggregate_type: 'finding',
        aggregate_id: findingId,
        revision: nextRev,
        from_state: finding.status,
        to_state: toStatus,
        fencing_token: 0,
        reason_code: reasonCode,
        actor_id: actorId,
        occurred_at: now,
      })

      return this.getFinding(findingId)!
    })
  }

  public getFinding(findingId: string): FindingRecord | null {
    const row = this.store.db
      .prepare(`SELECT * FROM findings WHERE finding_id = ?`)
      .get(findingId) as Record<string, unknown> | undefined
    if (!row) return null
    const occRows = this.store.db
      .prepare(`SELECT * FROM finding_occurrences WHERE finding_id = ? ORDER BY rowid ASC`)
      .all(findingId) as Record<string, unknown>[]
    return {
      finding_id: String(row.finding_id),
      dedup_key: String(row.dedup_key),
      project_id: String(row.project_id),
      env: row.env as TargetEnv,
      journey: String(row.journey),
      category: String(row.category),
      symptom: String(row.symptom),
      error_signature: String(row.error_signature),
      severity: row.severity as FindingSeverity,
      role: String(row.role),
      expected: String(row.expected),
      actual: String(row.actual),
      reproduction: String(row.reproduction),
      status: row.status as FindingStatus,
      revision: Number(row.revision),
      production_readback_release_id: row.production_readback_release_id
        ? String(row.production_readback_release_id)
        : null,
      occurrences: occRows.map((o) => ({
        occurrence_id: String(o.occurrence_id),
        run_id: String(o.run_id),
        release_id: o.release_id ? String(o.release_id) : null,
        evidence_refs: JSON.parse(String(o.evidence_refs_json)),
        occurred_at: String(o.occurred_at),
      })),
    }
  }

  public listFindings(projectId?: string): FindingRecord[] {
    const rows = projectId
      ? (this.store.db
          .prepare(`SELECT finding_id FROM findings WHERE project_id = ? ORDER BY rowid ASC`)
          .all(projectId) as { finding_id: string }[])
      : (this.store.db
          .prepare(`SELECT finding_id FROM findings ORDER BY rowid ASC`)
          .all() as { finding_id: string }[])
    return rows.map((r) => this.getFinding(r.finding_id)!)
  }

  private hydrateTask(row: Record<string, unknown>): TaskRecord {
    return {
      task_id: String(row.task_id),
      run_id: String(row.run_id),
      project_id: String(row.project_id),
      env: row.env as TargetEnv,
      role_id: row.role_id as StandardRoleId,
      step_type: row.step_type as 'command' | 'skill' | 'gate',
      severity: row.severity as FindingSeverity,
      critical_path_depth: Number(row.critical_path_depth),
      depends_on: JSON.parse(String(row.depends_on_json)),
      base_commit: String(row.base_commit),
      write_scope: JSON.parse(String(row.write_scope_json)),
      required_locks: JSON.parse(String(row.required_locks_json)),
      required_modalities: JSON.parse(String(row.required_modalities_json)),
      verification_criteria: String(row.verification_criteria),
      side_effect_kind: row.side_effect_kind as SideEffectKind,
      isolation_level: row.isolation_level as IsolationLevel,
      produced_by_agent_id: row.produced_by_agent_id ? String(row.produced_by_agent_id) : null,
      produced_by_session_id: row.produced_by_session_id ? String(row.produced_by_session_id) : null,
      produced_by_model_family: row.produced_by_model_family
        ? String(row.produced_by_model_family)
        : null,
      timeout_ms: Number(row.timeout_ms),
      budget_usd: Number(row.budget_usd),
      spent_usd: Number(row.spent_usd),
      status: row.status as TaskStatus,
      revision: Number(row.revision),
      fencing_token: Number(row.fencing_token),
      attempt_count: Number(row.attempt_count),
      last_error_signature: row.last_error_signature ? String(row.last_error_signature) : null,
      same_error_streak: Number(row.same_error_streak),
      last_evidence_digest: row.last_evidence_digest ? String(row.last_evidence_digest) : null,
      idempotency_key: row.idempotency_key ? String(row.idempotency_key) : null,
      enqueued_at: String(row.enqueued_at),
    }
  }

  private hydrateVerdict(row: Record<string, unknown>): VerdictRecord {
    return {
      verdict_id: String(row.verdict_id),
      run_id: String(row.run_id),
      task_id: String(row.task_id),
      attempt_id: String(row.attempt_id),
      artifact_digest: String(row.artifact_digest),
      verdict: row.verdict as Verdict,
      flaky: Boolean(row.flaky),
      superseded: Boolean(row.superseded),
      independent_verified: Boolean(row.independent_verified),
      instance_independent: Boolean(row.instance_independent),
      session_independent: Boolean(row.session_independent),
      model_family_independent: Boolean(row.model_family_independent),
      evidence_refs: JSON.parse(String(row.evidence_refs_json)),
      missing_evidence: JSON.parse(String(row.missing_evidence_json)),
      created_at: String(row.created_at),
    }
  }
}
