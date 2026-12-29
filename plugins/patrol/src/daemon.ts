import { createHash } from 'node:crypto'
import {
  ActionCenterClaimSchema,
  AutonomyPolicy,
  AutonomyPolicySchema,
  controlApiPath,
  FindingSeverity,
  LoopId,
  PipelineRunStatus,
  TargetEnv,
  Verdict,
} from '@aisaaskit/contracts'
import { OrchestratorStore } from './store.js'
import { AgentRegistry, StandardRoleId } from './registry.js'
import { PipelineRunRecord, StateMachineEngine, TaskAttemptRecord, TaskRecord } from './state-machine.js'
import { LocalLockManager } from './locks.js'
import { DagScheduler } from './scheduler.js'
import { LoopLogEmitter } from './looplog.js'

export interface ActionCenterItem {
  item_id: string
  project_id: string
  env: TargetEnv
  ticket_id?: string
  workflow_id: string
  loop_id: LoopId
  severity: FindingSeverity
  required_role: StandardRoleId
  estimated_cost_usd?: number
  status: 'open' | 'dispatched' | 'running' | 'blocked' | 'resolved'
  title: string
}

export interface ProjectAutonomyBudgetState {
  policy: Partial<AutonomyPolicy>
  daily_spent_usd: number
}

export interface PipelineDaemonOptions {
  runnerId: string
  dashboardBaseUrl: string
  dashboardToken?: string
  store: OrchestratorStore
  registry: AgentRegistry
  stateMachine: StateMachineEngine
  getProjectPolicy: (projectId: string) => ProjectAutonomyBudgetState | null
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  onPollError?: (err: unknown) => void
}

export interface PollItemOutcome {
  item_id: string
  action: 'claimed_and_started' | 'skipped_already_claimed' | 'skipped_budget' | 'skipped_pool_unavailable' | 'skipped_claim_conflict'
  run?: PipelineRunRecord
  reason?: string
}

/**
 * Safe Pull Daemon (Section 7.8):
 * Polls GET /v1/control/action-center?dispatchable=true, checks budget/autonomy/pool,
 * calls idempotent POST /v1/control/action-center/:id/claim, and creates a PipelineRun.
 */
export interface ScheduledTaskExecutionInput {
  run: PipelineRunRecord
  task: TaskRecord
  attempt: TaskAttemptRecord
}

export interface ScheduledTaskExecutionOutput {
  outcome: 'succeeded' | 'failed'
  verdict?: Verdict
  artifact_digest?: string
  actual_model?: string | null
  error_signature?: string
  evidence_digest?: string
  evidence_refs?: string[]
  cost_usd?: number
  duration_ms?: number
}

export type ScheduledTaskExecutor = (
  input: ScheduledTaskExecutionInput,
) => Promise<ScheduledTaskExecutionOutput> | ScheduledTaskExecutionOutput

export type ScheduledTaskVerifier = (
  input: ScheduledTaskExecutionInput & { output: ScheduledTaskExecutionOutput },
) =>
  | Promise<boolean | { verified: boolean; reason?: string }>
  | boolean
  | { verified: boolean; reason?: string }

export interface ExecuteQueuedRunResult {
  run: PipelineRunRecord
  status: PipelineRunStatus
  executed_tasks: number
  dispatched_attempts: number
  succeeded_tasks: number
  failed_tasks: number
  blocked_tasks: number
  remaining_tasks: number
  tasks: TaskRecord[]
}

/**
 * Executes a queued/running PipelineRun through DagScheduler + StateMachineEngine + LocalLockManager,
 * enforcing role pools, conflict-of-interest independence gates, builder/repairer `verifying` transitions,
 * and immutable LoopLog emission.
 */
export async function executeQueuedRunWithScheduler(params: {
  runId: string
  store: OrchestratorStore
  registry: AgentRegistry
  stateMachine: StateMachineEngine
  localLocks?: LocalLockManager
  scheduler?: DagScheduler
  loopLog?: LoopLogEmitter
  taskExecutor?: ScheduledTaskExecutor
  verifyTask?: ScheduledTaskVerifier
  independentVerifier?: ScheduledTaskVerifier
  actorId?: string
  maxIterations?: number
  maxTaskAttempts?: number
}): Promise<ExecuteQueuedRunResult> {
  const actorId = params.actorId ?? 'scheduler:patrol-run'
  const localLocks = params.localLocks ?? new LocalLockManager(params.store)
  const scheduler =
    params.scheduler ??
    new DagScheduler(params.store, params.registry, params.stateMachine, localLocks)
  const maxIterations = Math.max(1, params.maxIterations ?? 64)
  const maxTaskAttempts = Math.max(1, params.maxTaskAttempts ?? 3)

  let run = params.stateMachine.getRun(params.runId)
  if (!run) {
    throw new Error(`PipelineRun not found: ${params.runId}`)
  }

  if (run.status === 'planned') {
    run = params.stateMachine.transitionRun(run.run_id, 'queued', 'scheduler_enqueued', actorId)
  }
  if (run.status === 'queued') {
    run = params.stateMachine.transitionRun(run.run_id, 'running', 'scheduler_started', actorId)
  }

  const defaultExecutor: ScheduledTaskExecutor = ({ task, attempt }) => ({
    outcome: 'succeeded',
    verdict: 'passed',
    artifact_digest: `sha256:${task.task_id}`,
    actual_model: attempt.requested_model ?? attempt.model_profile_id,
    evidence_digest: `ev:${attempt.attempt_id}`,
    evidence_refs: [`task:${task.task_id}`, `attempt:${attempt.attempt_id}`],
    cost_usd: 0,
    duration_ms: 5,
  })
  const execFn = params.taskExecutor ?? defaultExecutor

  let dispatchedAttempts = 0

  for (let iter = 0; iter < maxIterations; iter++) {
    // Re-queue eligible retry_wait tasks before promoting/dispatching so transient first failures can retry
    const preTasks = params.stateMachine.listTasksForRun(run.run_id)
    for (const t of preTasks) {
      if (t.status !== 'retry_wait') continue
      if (t.attempt_count < maxTaskAttempts) {
        params.stateMachine.transitionTask(
          t.task_id,
          'queued',
          'retry_wait_requeued',
          actorId,
        )
      } else {
        params.stateMachine.transitionTask(
          t.task_id,
          'failed',
          'max_retries_exceeded',
          actorId,
        )
      }
    }

    scheduler.promoteReadyTasks(run.run_id, actorId)
    const runTasks = params.stateMachine.listTasksForRun(run.run_id)
    const queuedForRun = scheduler.sortQueuedTasks(
      runTasks.filter((t) => t.status === 'queued'),
    )
    if (queuedForRun.length === 0) {
      break
    }

    let progressed = false
    for (const queuedTask of queuedForRun) {
      const dispatch = scheduler.tryDispatchTask(queuedTask.task_id, new Date(), actorId)
      if (dispatch.routing.outcome === 'blocked') {
        progressed = true
        continue
      }
      if (dispatch.routing.outcome !== 'leased' || !dispatch.attempt) {
        continue
      }

      progressed = true
      dispatchedAttempts += 1
      const attempt = dispatch.attempt
      const startRes = params.stateMachine.startAttempt(
        attempt.attempt_id,
        attempt.fencing_token,
        actorId,
      )
      if (!startRes.accepted) {
        scheduler.releaseAttemptResources(attempt.attempt_id)
        continue
      }

      let execOut: ScheduledTaskExecutionOutput
      try {
        execOut = await execFn({
          run,
          task: startRes.task ?? dispatch.task,
          attempt: startRes.attempt ?? attempt,
        })
      } catch (err) {
        execOut = {
          outcome: 'failed',
          verdict: 'failed',
          error_signature: err instanceof Error ? err.message : String(err),
          duration_ms: 1,
        }
      }

      try {
        const repRes = params.stateMachine.reportAttemptResult({
          attempt_id: attempt.attempt_id,
          fencing_token: attempt.fencing_token,
          outcome: execOut.outcome,
          actor_id: actorId,
          artifact_digest: execOut.artifact_digest,
          actual_model: execOut.actual_model,
          error_signature: execOut.error_signature,
          evidence_digest: execOut.evidence_digest,
          cost_usd: execOut.cost_usd ?? 0,
          duration_ms: execOut.duration_ms ?? 1,
        })

        // StateMachine invariant: reportAttemptResult moves builder/repairer tasks to 'verifying'.
        // Never self-certify independent_verified=true without either:
        //   (1) an explicit independent verifier callback passing, OR
        //   (2) a downstream verification DAG task (validator / reviewer / evaluator) completing & passing.
        let currentTask = repRes.task ?? params.stateMachine.getTask(queuedTask.task_id)!
        const explicitVerifier = params.verifyTask ?? params.independentVerifier
        if (
          execOut.outcome === 'succeeded' &&
          currentTask.status === 'verifying' &&
          typeof explicitVerifier === 'function'
        ) {
          const verifyOut = await explicitVerifier({
            run,
            task: currentTask,
            attempt,
            output: execOut,
          })
          const passedVerify =
            typeof verifyOut === 'boolean' ? verifyOut : verifyOut?.verified === true
          if (passedVerify) {
            currentTask = params.stateMachine.transitionTask(
              currentTask.task_id,
              'succeeded',
              'explicit_verifier_gate_passed',
              actorId,
              {
                fencing_token: attempt.fencing_token,
                independent_verified: true,
              },
            )
          } else {
            currentTask = params.stateMachine.transitionTask(
              currentTask.task_id,
              'failed',
              'independent_verification_failed',
              actorId,
              {
                fencing_token: attempt.fencing_token,
              },
            )
          }
        }

        const isVerifierTask =
          currentTask.role_id === 'validator' ||
          currentTask.role_id === 'reviewer' ||
          currentTask.role_id === 'evaluator'
        if (isVerifierTask && currentTask.depends_on.length > 0) {
          const verifyPassed =
            execOut.outcome === 'succeeded' &&
            (execOut.verdict === undefined || execOut.verdict === 'passed')
          for (const depId of currentTask.depends_on) {
            const depTask = params.stateMachine.getTask(depId)
            if (!depTask || depTask.status !== 'verifying') continue
            if (verifyPassed) {
              params.stateMachine.transitionTask(
                depTask.task_id,
                'succeeded',
                'dag_verification_gate_passed',
                actorId,
                {
                  fencing_token: depTask.fencing_token,
                  independent_verified: true,
                },
              )
            } else {
              params.stateMachine.transitionTask(
                depTask.task_id,
                'failed',
                'dag_verification_gate_failed',
                actorId,
                {
                  fencing_token: depTask.fencing_token,
                },
              )
            }
          }
        }

        if (params.loopLog) {
          const phase =
            currentTask.role_id === 'builder' || currentTask.role_id === 'repairer'
              ? 'act'
              : currentTask.role_id === 'validator' ||
                  currentTask.role_id === 'reviewer' ||
                  currentTask.role_id === 'evaluator'
                ? 'verify'
                : currentTask.role_id === 'planner'
                  ? 'plan'
                  : currentTask.role_id === 'triage' || currentTask.role_id === 'diagnostician'
                    ? 'diagnose'
                    : 'detect'
          params.loopLog.emit({
            loop_id: (run.loop_id as LoopId) || 'L1_saas_qa_repair',
            workflow_id: run.workflow_id,
            project_id: run.project_id,
            env: run.env,
            ticket_id: run.ticket_id ?? `run:${run.run_id}`,
            run_id: run.run_id,
            attempt_id: attempt.attempt_id,
            step_id: currentTask.task_id,
            phase,
            graph_node_ids: [],
            agent_id: attempt.agent_id,
            model_profile_id: attempt.model_profile_id,
            duration_ms: execOut.duration_ms ?? 1,
            tokens_in: 0,
            tokens_out: 0,
            cost_usd: execOut.cost_usd ?? 0,
            outcome: execOut.outcome === 'succeeded' ? 'completed' : 'failed',
            verdict: execOut.verdict ?? (execOut.outcome === 'succeeded' ? 'passed' : 'failed'),
            failure_category: execOut.outcome === 'succeeded' ? null : 'product_defect',
            failure_code: execOut.outcome === 'succeeded' ? null : (execOut.error_signature ?? 'task_failed'),
            retry_of: null,
            caused_by_log_id: null,
            artifact_refs: execOut.evidence_refs ?? [`task:${currentTask.task_id}`],
          })
        }
      } finally {
        scheduler.releaseAttemptResources(attempt.attempt_id)
      }
    }

    if (!progressed) {
      break
    }
  }

  const finalTasks = params.stateMachine.listTasksForRun(run.run_id)
  const succeededTasks = finalTasks.filter((t) => t.status === 'succeeded').length
  const failedTasks = finalTasks.filter((t) => t.status === 'failed' || t.status === 'retry_wait').length
  const blockedTasks = finalTasks.filter((t) => t.status === 'blocked').length
  const remainingTasks = finalTasks.filter(
    (t) => !['succeeded', 'failed', 'canceled', 'skipped'].includes(t.status),
  ).length

  let updatedRun = params.stateMachine.getRun(run.run_id)!
  if (updatedRun.status === 'running') {
    if (finalTasks.length > 0 && succeededTasks === finalTasks.length) {
      updatedRun = params.stateMachine.transitionRun(
        run.run_id,
        'completed',
        'all_dag_tasks_succeeded',
        actorId,
      )
    } else if (failedTasks > 0) {
      updatedRun = params.stateMachine.transitionRun(
        run.run_id,
        'failed',
        'dag_task_failed',
        actorId,
      )
    } else if (blockedTasks > 0) {
      updatedRun = params.stateMachine.transitionRun(
        run.run_id,
        'blocked',
        'dag_task_blocked',
        actorId,
      )
    }
  }

  return {
    run: updatedRun,
    status: updatedRun.status,
    executed_tasks: dispatchedAttempts,
    dispatched_attempts: dispatchedAttempts,
    succeeded_tasks: succeededTasks,
    failed_tasks: failedTasks,
    blocked_tasks: blockedTasks,
    remaining_tasks: remainingTasks,
    tasks: finalTasks,
  }
}

export class PipelineDaemon {
  private readonly baseUrl: string
  private readonly fetchFn: typeof fetch
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight = false

  constructor(private readonly opts: PipelineDaemonOptions) {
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

  public async pollOnce(): Promise<PollItemOutcome[]> {
    const url = `${this.baseUrl}${controlApiPath('/action-center')}?dispatchable=true`
    const res = await this.fetchFn(url, { method: 'GET', headers: this.headers() })
    if (!res.ok) {
      throw new Error(`Action center poll failed with HTTP ${res.status}`)
    }
    const body = (await res.json()) as { items?: ActionCenterItem[] } | ActionCenterItem[]
    const items = Array.isArray(body) ? body : (body.items ?? [])

    const outcomes: PollItemOutcome[] = []
    for (const item of items) {
      outcomes.push(await this.processItem(item))
    }
    return outcomes
  }

  private async processItem(item: ActionCenterItem): Promise<PollItemOutcome> {
    // 1. Local idempotency check: skip if already claimed/running locally
    const existingClaim = this.opts.store.db
      .prepare(`SELECT run_id FROM claimed_action_items WHERE item_id = ?`)
      .get(item.item_id) as { run_id: string } | undefined

    if (existingClaim) {
      return {
        item_id: item.item_id,
        action: 'skipped_already_claimed',
        reason: `Already claimed locally as run '${existingClaim.run_id}'`,
      }
    }

    // 2. Check project autonomy policy & budget
    const projState = this.opts.getProjectPolicy(item.project_id)
    const policy = AutonomyPolicySchema.parse({
      auto_release_allowlist: {
        enabled: false,
        paths: [],
        require_independent_verify: true,
        allow_schema_migrations: false,
        ...(projState?.policy.auto_release_allowlist ?? {}),
      },
      ...(projState?.policy ?? {}),
    })
    const spent = projState?.daily_spent_usd ?? 0
    const estCost = item.estimated_cost_usd ?? 0.5
    if (spent + estCost > policy.daily_budget_usd) {
      return {
        item_id: item.item_id,
        action: 'skipped_budget',
        reason: `Daily budget exceeded ($${spent.toFixed(2)} + $${estCost.toFixed(2)} > $${policy.daily_budget_usd.toFixed(2)})`,
      }
    }

    // 3. Check pool availability
    const pool = this.opts.registry.queryPool({
      pool_id: `daemon:${item.required_role}`,
      role_id: item.required_role,
      env: item.env,
      only_online: true,
    })
    if (pool.total_physical_free_slots <= 0) {
      return {
        item_id: item.item_id,
        action: 'skipped_pool_unavailable',
        reason: `No free online slots for role '${item.required_role}' in env '${item.env}'`,
      }
    }

    // 4. Atomic idempotent claim on Dashboard (deterministic run_id based on action_item_id/ticket_id)
    const runIdSeed = `${item.item_id}:${item.ticket_id ?? ''}`
    const deterministicRunId = `run-${createHash('sha256').update(runIdSeed).digest('hex').slice(0, 12)}`
    const idempotencyKey = `claim:${item.item_id}:${this.opts.runnerId}`
    const claimBody = ActionCenterClaimSchema.parse({
      runner_id: this.opts.runnerId,
      run_id: deterministicRunId,
      idempotency_key: idempotencyKey,
    })

    const claimUrl = `${this.baseUrl}${controlApiPath(`/action-center/${encodeURIComponent(item.item_id)}/claim`)}`
    const claimRes = await this.fetchFn(claimUrl, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(claimBody),
    })

    if (claimRes.status === 409) {
      return {
        item_id: item.item_id,
        action: 'skipped_claim_conflict',
        reason: 'Item already claimed remotely',
      }
    }
    if (!claimRes.ok) {
      throw new Error(`Action center claim failed with HTTP ${claimRes.status}`)
    }

    const claimData = (await claimRes.json()) as { ticket_id?: string; run_id?: string }
    const runId = claimData.run_id?.trim() || deterministicRunId
    const ticketId = claimData.ticket_id ?? item.ticket_id ?? `TK-${item.item_id}`

    // 5. Persist claim & create PipelineRun atomically
    const run = this.opts.store.runInImmediateTransaction(() => {
      const now = new Date().toISOString()
      this.opts.store.db
        .prepare(
          `INSERT OR IGNORE INTO claimed_action_items (item_id, idempotency_key, run_id, ticket_id, claimed_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(item.item_id, idempotencyKey, runId, ticketId, now)

      const existingRun = this.opts.stateMachine.getRun(runId)
      if (existingRun) {
        return existingRun
      }

      const created = this.opts.stateMachine.createRun({
        run_id: runId,
        workflow_id: item.workflow_id,
        loop_id: item.loop_id,
        project_id: item.project_id,
        env: item.env,
        ticket_id: ticketId,
        budget_usd: Math.max(0.5, policy.daily_budget_usd - spent),
        metadata: { action_item_id: item.item_id, autonomy_level: policy.level, title: item.title },
        actor_id: `daemon:${this.opts.runnerId}`,
      })
      this.opts.stateMachine.transitionRun(
        created.run_id,
        'queued',
        'action_item_claimed',
        `daemon:${this.opts.runnerId}`,
      )
      return this.opts.stateMachine.transitionRun(
        created.run_id,
        'running',
        'daemon_dispatched',
        `daemon:${this.opts.runnerId}`,
      )
    })

    return {
      item_id: item.item_id,
      action: 'claimed_and_started',
      run,
    }
  }

  public start(): void {
    if (this.timer) return
    const interval = this.opts.pollIntervalMs ?? 120_000
    this.timer = setInterval(() => {
      if (this.inFlight) return
      this.inFlight = true
      void this.pollOnce()
        .catch((err) => {
          this.opts.onPollError?.(err)
        })
        .finally(() => {
          this.inFlight = false
        })
    }, interval)
    if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
      ;(this.timer as { unref: () => void }).unref()
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

/**
 * Deterministic in-memory Action Center mock for Safe Pull Daemon tests.
 */
export class InMemoryActionCenterBackend {
  public readonly items = new Map<string, ActionCenterItem>()
  public readonly claims = new Map<string, { runner_id: string; run_id: string; idempotency_key: string; ticket_id: string }>()

  public addItem(item: ActionCenterItem): void {
    this.items.set(item.item_id, { ...item })
  }

  public handleFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()

    if (method === 'GET' && url.includes('/v1/control/action-center')) {
      const dispatchable = [...this.items.values()].filter((i) => i.status === 'open')
      return new Response(JSON.stringify({ items: dispatchable }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const claimMatch = url.match(/\/v1\/control\/action-center\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const itemId = decodeURIComponent(claimMatch[1]!)
      const item = this.items.get(itemId)
      if (!item) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
      }
      const body = ActionCenterClaimSchema.parse(JSON.parse(String(init?.body ?? '{}')))
      const existing = this.claims.get(itemId)
      if (existing) {
        if (existing.idempotency_key === body.idempotency_key) {
          return new Response(JSON.stringify({ status: 'dispatched', ...existing }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ error: 'Already claimed', claim: existing }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      }

      item.status = 'dispatched'
      const ticketId = item.ticket_id ?? `TK-${item.item_id}`
      const claim = { ...body, ticket_id: ticketId }
      this.claims.set(itemId, claim)
      return new Response(JSON.stringify({ status: 'dispatched', ...claim }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
  }
}
