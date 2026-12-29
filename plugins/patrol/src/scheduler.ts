import { posix } from 'node:path'
import { FindingSeverity, TargetEnv } from '@aisaaskit/contracts'
import { OrchestratorStore } from './store.js'
import {
  AgentInstanceRecord,
  AgentRegistry,
  extractVendorModelFamily,
  StandardRoleId,
} from './registry.js'
import {
  checkIndependenceGate,
  IsolationLevel,
  SideEffectKind,
  StateMachineEngine,
  TaskAttemptRecord,
  TaskRecord,
} from './state-machine.js'
import { LocalLockManager } from './locks.js'

export interface DagNodeSpec {
  task_id: string
  role_id: StandardRoleId
  step_type?: 'command' | 'skill' | 'gate'
  severity?: FindingSeverity
  depends_on?: string[]
  base_commit: string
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
}

export interface CompiledDagNode extends DagNodeSpec {
  depends_on: string[]
  write_scope: string[]
  critical_path_depth: number
}

export interface CompiledDag {
  ordered_ids: string[]
  nodes: Map<string, CompiledDagNode>
}

export class DagValidationError extends Error {
  constructor(
    public readonly code:
      | 'CYCLE_DETECTED'
      | 'UNKNOWN_DEPENDENCY'
      | 'OVERLAPPING_WRITE_SCOPE'
      | 'MISSING_VERIFICATION_CRITERIA'
      | 'DUPLICATE_TASK_ID',
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'DagValidationError'
  }
}

function normalizeScopePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (!trimmed) return ''
  if (trimmed === '/' || trimmed === '.' || trimmed === './' || trimmed === '**' || trimmed === '**/*') {
    return '**'
  }
  let norm = posix.normalize(trimmed)
  norm = norm.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!norm || norm === '.') return '**'
  if (norm === '*' || norm === '**' || norm === '**/*') return '**'
  return norm
}

function hasGlobMeta(pattern: string): boolean {
  return /[*?]/.test(pattern)
}

function segmentPatternsMayOverlap(a: string, b: string): boolean {
  const memo = new Map<number, boolean>()
  const m = a.length
  const n = b.length
  const solve = (i: number, j: number): boolean => {
    const key = i * (n + 1) + j
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    let res = false
    if (i === m && j === n) {
      res = true
    } else if (i < m && a[i] === '*') {
      res = solve(i + 1, j) || (j < n && solve(i, j + 1))
    } else if (j < n && b[j] === '*') {
      res = solve(i, j + 1) || (i < m && solve(i + 1, j))
    } else if (i < m && j < n && (a[i] === '?' || b[j] === '?' || a[i] === b[j])) {
      res = solve(i + 1, j + 1)
    }
    memo.set(key, res)
    return res
  }
  return solve(0, 0)
}

function normalizedScopesOverlap(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === '**' || b === '**' || a === b) return true

  const segsA = a.split('/')
  const segsB = b.split('/')
  const aIsPrefixDir = !hasGlobMeta(a)
  const bIsPrefixDir = !hasGlobMeta(b)

  const matchSegs = (sa: string[], sb: string[]): boolean => {
    const memo = new Map<number, boolean>()
    const m = sa.length
    const n = sb.length
    const solve = (i: number, j: number): boolean => {
      const key = i * (n + 1) + j
      const cached = memo.get(key)
      if (cached !== undefined) return cached
      let res = false
      if (i === m && j === n) {
        res = true
      } else if (i < m && sa[i] === '**') {
        res = i === m - 1 || solve(i + 1, j) || (j < n && solve(i, j + 1))
      } else if (j < n && sb[j] === '**') {
        res = j === n - 1 || solve(i, j + 1) || (i < m && solve(i + 1, j))
      } else if (i < m && j < n && segmentPatternsMayOverlap(sa[i]!, sb[j]!)) {
        res = solve(i + 1, j + 1)
      }
      memo.set(key, res)
      return res
    }
    return solve(0, 0)
  }

  if (matchSegs(segsA, segsB)) return true
  if (aIsPrefixDir && matchSegs([...segsA, '**'], segsB)) return true
  if (bIsPrefixDir && matchSegs(segsA, [...segsB, '**'])) return true
  return false
}

export function writeScopesOverlap(scopesA: string[], scopesB: string[]): boolean {
  for (const rawA of scopesA) {
    for (const rawB of scopesB) {
      const a = normalizeScopePath(rawA)
      const b = normalizeScopePath(rawB)
      if (normalizedScopesOverlap(a, b)) return true
    }
  }
  return false
}

/**
 * Compiles a Task DAG (Section 7.6):
 * - Rejects duplicate task_ids, unknown dependencies, cycles
 * - Rejects missing verification_criteria
 * - Rejects overlapping write_scope without a serial dependency path
 * - Computes critical_path_depth for fair priority queue ordering
 */
export function compileTaskDag(nodesInput: DagNodeSpec[]): CompiledDag {
  const nodeMap = new Map<string, DagNodeSpec>()
  for (const node of nodesInput) {
    if (nodeMap.has(node.task_id)) {
      throw new DagValidationError('DUPLICATE_TASK_ID', `Duplicate task_id '${node.task_id}'`)
    }
    if (!node.verification_criteria || node.verification_criteria.trim().length === 0) {
      throw new DagValidationError(
        'MISSING_VERIFICATION_CRITERIA',
        `Task '${node.task_id}' is missing verification_criteria`,
        { task_id: node.task_id },
      )
    }
    nodeMap.set(node.task_id, node)
  }

  // Validate dependencies & build adjacency
  const inDegree = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const node of nodesInput) {
    inDegree.set(node.task_id, 0)
    children.set(node.task_id, [])
  }

  for (const node of nodesInput) {
    for (const dep of node.depends_on ?? []) {
      if (!nodeMap.has(dep)) {
        throw new DagValidationError(
          'UNKNOWN_DEPENDENCY',
          `Task '${node.task_id}' depends on unknown task '${dep}'`,
          { task_id: node.task_id, dep },
        )
      }
      children.get(dep)!.push(node.task_id)
      inDegree.set(node.task_id, (inDegree.get(node.task_id) ?? 0) + 1)
    }
  }

  // Kahn's algorithm for cycle detection + topological order
  const queue: string[] = []
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id)
  }
  const orderedIds: string[] = []
  while (queue.length > 0) {
    const curr = queue.shift()!
    orderedIds.push(curr)
    for (const child of children.get(curr) ?? []) {
      const nextDeg = (inDegree.get(child) ?? 1) - 1
      inDegree.set(child, nextDeg)
      if (nextDeg === 0) queue.push(child)
    }
  }

  if (orderedIds.length !== nodesInput.length) {
    throw new DagValidationError(
      'CYCLE_DETECTED',
      'Task DAG contains a cycle and cannot be scheduled',
    )
  }

  // Compute reachability (ancestors) to verify overlapping write_scope pairs have a serial edge
  const ancestors = new Map<string, Set<string>>()
  for (const id of orderedIds) {
    const anc = new Set<string>()
    for (const dep of nodeMap.get(id)!.depends_on ?? []) {
      anc.add(dep)
      for (const grand of ancestors.get(dep) ?? []) {
        anc.add(grand)
      }
    }
    ancestors.set(id, anc)
  }

  for (let i = 0; i < nodesInput.length; i++) {
    for (let j = i + 1; j < nodesInput.length; j++) {
      const a = nodesInput[i]!
      const b = nodesInput[j]!
      const scopesA = a.write_scope ?? []
      const scopesB = b.write_scope ?? []
      if (scopesA.length === 0 || scopesB.length === 0) continue

      if (writeScopesOverlap(scopesA, scopesB)) {
        const serialized =
          ancestors.get(a.task_id)!.has(b.task_id) || ancestors.get(b.task_id)!.has(a.task_id)
        if (!serialized) {
          throw new DagValidationError(
            'OVERLAPPING_WRITE_SCOPE',
            `Tasks '${a.task_id}' and '${b.task_id}' have overlapping write_scope without a serial dependency edge`,
            { task_a: a.task_id, task_b: b.task_id, scopes_a: scopesA, scopes_b: scopesB },
          )
        }
      }
    }
  }

  // Compute critical path depth (longest path from node to any sink)
  const depth = new Map<string, number>()
  for (let i = orderedIds.length - 1; i >= 0; i--) {
    const id = orderedIds[i]!
    const ch = children.get(id) ?? []
    if (ch.length === 0) {
      depth.set(id, 0)
    } else {
      depth.set(id, 1 + Math.max(...ch.map((c) => depth.get(c) ?? 0)))
    }
  }

  const compiled = new Map<string, CompiledDagNode>()
  for (const id of orderedIds) {
    const raw = nodeMap.get(id)!
    compiled.set(id, {
      ...raw,
      depends_on: [...(raw.depends_on ?? [])],
      write_scope: [...(raw.write_scope ?? [])],
      critical_path_depth: depth.get(id) ?? 0,
    })
  }

  return { ordered_ids: orderedIds, nodes: compiled }
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
}

export interface AgentPerformanceHint {
  first_fix_rate?: number // 0..1
  effective_cost_per_fix?: number // USD
  avg_duration_ms?: number
}

export interface RoutingDecision {
  task_id: string
  selected_agent_id: string | null
  outcome: 'leased' | 'queued' | 'blocked'
  reason: string
  rejected_candidates: Array<{ agent_id: string; reason: string }>
  policy_version: string
}

export interface DispatchResult {
  task: TaskRecord
  attempt?: TaskAttemptRecord
  routing: RoutingDecision
}

export class DagScheduler {
  private readonly policyVersion = 'cost-aware-v1'
  private readonly perfHints = new Map<string, AgentPerformanceHint>()

  constructor(
    private readonly store: OrchestratorStore,
    private readonly registry: AgentRegistry,
    private readonly stateMachine: StateMachineEngine,
    private readonly localLocks: LocalLockManager,
  ) {}

  public setAgentPerformanceHint(agentId: string, hint: AgentPerformanceHint): void {
    this.perfHints.set(agentId, hint)
  }

  /**
   * Compiles and persists all tasks of a DAG for a PipelineRun.
   */
  public submitDag(input: {
    run_id: string
    project_id: string
    env: TargetEnv
    nodes: DagNodeSpec[]
    actor_id?: string
  }): { compiled: CompiledDag; tasks: TaskRecord[] } {
    const compiled = compileTaskDag(input.nodes)
    const tasks: TaskRecord[] = []

    this.store.runInImmediateTransaction(() => {
      for (const id of compiled.ordered_ids) {
        const node = compiled.nodes.get(id)!
        const task = this.stateMachine.createTask({
          task_id: node.task_id,
          run_id: input.run_id,
          project_id: input.project_id,
          env: input.env,
          role_id: node.role_id,
          step_type: node.step_type,
          severity: node.severity,
          critical_path_depth: node.critical_path_depth,
          depends_on: node.depends_on,
          base_commit: node.base_commit,
          write_scope: node.write_scope,
          required_locks: node.required_locks,
          required_modalities: node.required_modalities,
          verification_criteria: node.verification_criteria,
          side_effect_kind: node.side_effect_kind,
          isolation_level: node.isolation_level,
          produced_by: node.produced_by,
          timeout_ms: node.timeout_ms,
          budget_usd: node.budget_usd,
          idempotency_key: node.idempotency_key,
          initial_status: node.depends_on.length === 0 ? 'queued' : 'pending',
          actor_id: input.actor_id,
        })
        tasks.push(task)
      }
    })

    return { compiled, tasks }
  }

  /**
   * Unblocks pending tasks whose dependencies are all succeeded -> moves them to queued.
   * Cascades pending tasks to blocked if any upstream dependency is failed/blocked/canceled.
   * Also propagates upstream producer provenance to downstream verifier tasks.
   */
  public promoteReadyTasks(runId: string, actorId = 'scheduler'): TaskRecord[] {
    const promoted: TaskRecord[] = []
    let changed = true
    while (changed) {
      changed = false
      const tasks = this.stateMachine.listTasksForRun(runId)
      const taskMap = new Map(tasks.map((t) => [t.task_id, t]))

      for (const task of tasks) {
        if (task.status !== 'pending') continue

        const hasFailedOrBlockedDep = task.depends_on.some((d) => {
          const dep = taskMap.get(d)
          return (
            dep !== undefined &&
            (dep.status === 'failed' || dep.status === 'blocked' || dep.status === 'canceled')
          )
        })
        if (hasFailedOrBlockedDep) {
          this.stateMachine.transitionTask(
            task.task_id,
            'blocked',
            'upstream_dependency_failed_or_blocked',
            actorId,
          )
          changed = true
          continue
        }

        const isVerifierRole =
          task.role_id === 'validator' ||
          task.role_id === 'reviewer' ||
          task.role_id === 'evaluator'
        const allDepsDone = task.depends_on.every((d) => {
          const dep = taskMap.get(d)
          if (!dep) return false
          if (dep.status === 'succeeded') return true
          return (
            isVerifierRole &&
            dep.status === 'verifying' &&
            (dep.role_id === 'builder' || dep.role_id === 'repairer')
          )
        })
        if (allDepsDone) {
          if (isVerifierRole && !task.produced_by_agent_id) {
            this.propagateProducerProvenance(task, taskMap)
          }
          const updated = this.stateMachine.transitionTask(
            task.task_id,
            'queued',
            'dependencies_satisfied',
            actorId,
          )
          promoted.push(updated)
          changed = true
        }
      }
    }
    return promoted
  }

  private propagateProducerProvenance(
    verifierTask: TaskRecord,
    taskMap: Map<string, TaskRecord>,
  ): void {
    const orderedDeps = [...verifierTask.depends_on].sort((a, b) => {
      const ta = taskMap.get(a)
      const tb = taskMap.get(b)
      const rankA = ta && (ta.role_id === 'builder' || ta.role_id === 'repairer') ? 0 : 1
      const rankB = tb && (tb.role_id === 'builder' || tb.role_id === 'repairer') ? 0 : 1
      return rankA - rankB
    })
    for (const depId of orderedDeps) {
      const attempts = this.stateMachine.listAttemptsForTask(depId)
      const winningAttempt =
        [...attempts].reverse().find((a) => a.status === 'succeeded') ??
        attempts[attempts.length - 1]
      if (!winningAttempt) continue
      const profile = this.registry.getModelProfile(winningAttempt.model_profile_id)
      const modelFamily =
        profile?.model_family ??
        extractVendorModelFamily(winningAttempt.actual_model ?? winningAttempt.model_profile_id)
      this.store.db
        .prepare(
          `UPDATE tasks
           SET produced_by_agent_id = ?, produced_by_session_id = ?, produced_by_model_family = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(
          winningAttempt.agent_id,
          winningAttempt.session_id,
          modelFamily,
          new Date().toISOString(),
          verifierTask.task_id,
        )
      break
    }
  }

  /**
   * Fair priority queue ordering (Section 7.6):
   * severity -> critical path depth -> wait time -> project fairness (fewer active tasks first)
   */
  public sortQueuedTasks(tasks: TaskRecord[]): TaskRecord[] {
    const activeByProject = new Map<string, number>()
    const activeRows = this.store.db
      .prepare(`SELECT project_id, COUNT(*) AS cnt FROM tasks WHERE status IN ('leased', 'running') GROUP BY project_id`)
      .all() as { project_id: string; cnt: number }[]
    for (const row of activeRows) {
      activeByProject.set(row.project_id, Number(row.cnt))
    }

    return [...tasks].sort((a, b) => {
      const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
      if (sevDiff !== 0) return sevDiff

      const cpDiff = b.critical_path_depth - a.critical_path_depth
      if (cpDiff !== 0) return cpDiff

      const waitDiff =
        new Date(a.enqueued_at).getTime() - new Date(b.enqueued_at).getTime()
      if (waitDiff !== 0) return waitDiff

      const fairA = activeByProject.get(a.project_id) ?? 0
      const fairB = activeByProject.get(b.project_id) ?? 0
      if (fairA !== fairB) return fairA - fairB

      return a.task_id.localeCompare(b.task_id)
    })
  }

  /**
   * Dispatches all eligible queued tasks across runs using hard capability/independence filters,
   * cost-aware routing, QuotaGroup capacity & cooldown checks, and atomic SQLite lease acquisition.
   */
  public dispatchQueued(now = new Date(), actorId = 'scheduler'): DispatchResult[] {
    this.registry.expireCooldowns(now, actorId)

    const queuedRows = this.store.db
      .prepare(`SELECT task_id FROM tasks WHERE status = 'queued'`)
      .all() as { task_id: string }[]
    const queuedTasks = queuedRows.map((r) => this.stateMachine.getTask(r.task_id)!)
    const sorted = this.sortQueuedTasks(queuedTasks)

    const results: DispatchResult[] = []
    for (const task of sorted) {
      try {
        const res = this.tryDispatchTask(task.task_id, now, actorId)
        results.push(res)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/Local lock conflict/i.test(msg)) {
          const freshTask = this.stateMachine.getTask(task.task_id) ?? task
          results.push({
            task: freshTask,
            routing: {
              task_id: task.task_id,
              selected_agent_id: null,
              outcome: 'queued',
              reason: msg,
              rejected_candidates: [],
              policy_version: this.policyVersion,
            },
          })
          continue
        }
        throw err
      }
    }
    return results
  }

  public tryDispatchTask(
    taskId: string,
    now = new Date(),
    actorId = 'scheduler',
  ): DispatchResult {
    try {
      return this.tryDispatchTaskInTransaction(taskId, now, actorId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/Local lock conflict/i.test(msg)) {
        const freshTask = this.stateMachine.getTask(taskId)
        if (freshTask) {
          return {
            task: freshTask,
            routing: {
              task_id: taskId,
              selected_agent_id: null,
              outcome: 'queued',
              reason: msg,
              rejected_candidates: [],
              policy_version: this.policyVersion,
            },
          }
        }
      }
      throw err
    }
  }

  private tryDispatchTaskInTransaction(
    taskId: string,
    now = new Date(),
    actorId = 'scheduler',
  ): DispatchResult {
    return this.store.runInImmediateTransaction(() => {
      const task = this.stateMachine.getTask(taskId)
      if (!task) throw new Error(`Task not found: ${taskId}`)
      if (task.status !== 'queued') {
        return {
          task,
          routing: {
            task_id: taskId,
            selected_agent_id: null,
            outcome: task.status === 'blocked' ? 'blocked' : 'queued',
            reason: `Task not in queued state (${task.status})`,
            rejected_candidates: [],
            policy_version: this.policyVersion,
          },
        }
      }

      const allAgents = this.registry.listInstances()
      const rejected: Array<{ agent_id: string; reason: string }> = []
      const structurallyCapable: AgentInstanceRecord[] = []
      const currentlyEligible: AgentInstanceRecord[] = []

      for (const agent of allAgents) {
        if (!agent.roles.includes(task.role_id)) {
          rejected.push({ agent_id: agent.agent_id, reason: `missing_role:${task.role_id}` })
          continue
        }
        if (!agent.allowed_envs.includes(task.env)) {
          rejected.push({ agent_id: agent.agent_id, reason: `env_not_allowed:${task.env}` })
          continue
        }
        const profile = this.registry.getModelProfile(agent.model_profile_id)
        if (
          task.required_modalities.length > 0 &&
          (!profile || !task.required_modalities.every((m) => profile.modalities.includes(m)))
        ) {
          rejected.push({ agent_id: agent.agent_id, reason: 'missing_required_modality' })
          continue
        }

        // Conflict-of-interest hard gate for reviewer / validator / evaluator
        if (task.produced_by_agent_id) {
          const indep = checkIndependenceGate({
            verifier_role: task.role_id,
            producer: {
              agent_id: task.produced_by_agent_id,
              session_id: task.produced_by_session_id ?? 'unknown',
              model_family: task.produced_by_model_family ?? 'unknown',
            },
            verifier: {
              agent_id: agent.agent_id,
              session_id: `new-session-${task.task_id}`,
              model_family: profile?.model_family ?? agent.model_profile_id,
            },
            required_level: task.isolation_level,
          })
          if (!indep.allowed) {
            rejected.push({ agent_id: agent.agent_id, reason: indep.reason ?? 'conflict_of_interest' })
            continue
          }
        }

        // Agent is structurally capable of executing this task
        if (agent.status !== 'disabled') {
          structurallyCapable.push(agent)
        }

        // Runtime availability checks (online, slots, quota group, cooldown, runner capacity)
        if (agent.status !== 'online') {
          rejected.push({ agent_id: agent.agent_id, reason: `status_${agent.status}` })
          continue
        }
        if (agent.active_leases >= agent.slots) {
          rejected.push({ agent_id: agent.agent_id, reason: 'slots_full' })
          continue
        }

        const qg = this.registry.getQuotaGroup(agent.quota_group_id)
        if (!qg) {
          rejected.push({ agent_id: agent.agent_id, reason: 'missing_quota_group' })
          continue
        }
        if (qg.cooldown_until && new Date(qg.cooldown_until).getTime() > now.getTime()) {
          rejected.push({ agent_id: agent.agent_id, reason: 'quota_group_cooldown' })
          continue
        }
        if (qg.active_parallel >= qg.max_parallel) {
          rejected.push({ agent_id: agent.agent_id, reason: 'quota_group_full' })
          continue
        }
        if (qg.budget_usd !== null && qg.budget_usd !== undefined && qg.spent_usd >= qg.budget_usd) {
          rejected.push({ agent_id: agent.agent_id, reason: 'quota_group_budget_exhausted' })
          continue
        }

        const runner = this.registry.getRunner(agent.runner_id)
        if (runner) {
          const activeOnRunner = this.store.db
            .prepare(`SELECT COALESCE(SUM(active_leases), 0) AS total FROM agent_instances WHERE runner_id = ?`)
            .get(agent.runner_id) as { total: number }
          if (Number(activeOnRunner.total) >= runner.max_parallel) {
            rejected.push({ agent_id: agent.agent_id, reason: 'runner_max_parallel_reached' })
            continue
          }
        }

        currentlyEligible.push(agent)
      }

      // No structurally capable instance exists -> immediately mark blocked (Section 7.6)
      if (structurallyCapable.length === 0) {
        const blockedTask = this.stateMachine.transitionTask(
          task.task_id,
          'blocked',
          'no_capable_agent_registered',
          actorId,
        )
        return {
          task: blockedTask,
          routing: {
            task_id: task.task_id,
            selected_agent_id: null,
            outcome: 'blocked',
            reason: `No registered agent satisfies role '${task.role_id}' and isolation constraints`,
            rejected_candidates: rejected,
            policy_version: this.policyVersion,
          },
        }
      }

      // Capable agents exist, but all are busy or cooling down -> keep queued
      if (currentlyEligible.length === 0) {
        return {
          task,
          routing: {
            task_id: task.task_id,
            selected_agent_id: null,
            outcome: 'queued',
            reason: 'All capable agents are busy or in quota cooldown',
            rejected_candidates: rejected,
            policy_version: this.policyVersion,
          },
        }
      }

      // Cost-aware routing among eligible candidates
      const ranked = this.rankCandidatesByCostAndQuality(task, currentlyEligible)
      const chosen = ranked[0]!
      const profile = this.registry.getModelProfile(chosen.model_profile_id)

      // Lease attempt + acquire local physical locks + increment slot & quota atomically
      const { task: leasedTask, attempt } = this.stateMachine.leaseTaskAttempt({
        task_id: task.task_id,
        agent_id: chosen.agent_id,
        model_profile_id: chosen.model_profile_id,
        requested_model: profile?.model_version ?? chosen.model_profile_id,
        lease_ttl_ms: task.timeout_ms,
        actor_id: actorId,
        now,
      })

      const locksToAcquire = [
        {
          lock_key: `slot:${chosen.agent_id}:${attempt.attempt_id}`,
          lock_kind: 'slot' as const,
          owner_task_id: task.task_id,
          owner_attempt_id: attempt.attempt_id,
          agent_id: chosen.agent_id,
          fencing_token: attempt.fencing_token,
          ttl_ms: task.timeout_ms,
        },
        ...task.required_locks.map((lk) => ({
          lock_key: lk,
          lock_kind: (lk.startsWith('port:') ? 'port' : 'worktree') as 'port' | 'worktree',
          owner_task_id: task.task_id,
          owner_attempt_id: attempt.attempt_id,
          agent_id: chosen.agent_id,
          fencing_token: attempt.fencing_token,
          ttl_ms: task.timeout_ms,
        })),
      ]

      const lockRes = this.localLocks.acquireBatch(locksToAcquire, now)
      if (!lockRes.ok) {
        throw new Error(`Local lock conflict on '${lockRes.conflict_key}', rolling back lease`)
      }

      this.store.db
        .prepare(
          `UPDATE agent_instances SET active_leases = active_leases + 1, updated_at = ? WHERE agent_id = ?`,
        )
        .run(now.toISOString(), chosen.agent_id)
      this.store.db
        .prepare(
          `UPDATE quota_groups SET active_parallel = active_parallel + 1 WHERE quota_group_id = ?`,
        )
        .run(chosen.quota_group_id)

      return {
        task: leasedTask,
        attempt,
        routing: {
          task_id: task.task_id,
          selected_agent_id: chosen.agent_id,
          outcome: 'leased',
          reason: `Selected '${chosen.agent_id}' (${chosen.model_profile_id}, quota=${chosen.quota_group_id})`,
          rejected_candidates: rejected,
          policy_version: this.policyVersion,
        },
      }
    })
  }

  /**
   * Releases slot, quota_group active_parallel, and local physical locks when an attempt finishes,
   * and completes graceful drain if the agent was draining.
   * Uses CAS on task_attempts.resources_released so double-release / post-recovery calls never double-decrement.
   */
  public releaseAttemptResources(attemptId: string, now = new Date()): void {
    this.store.runInImmediateTransaction(() => {
      const attempt = this.stateMachine.getAttempt(attemptId)
      if (!attempt) return

      this.localLocks.releaseByAttempt(attemptId)
      const casRelease = this.store.db
        .prepare(
          `UPDATE task_attempts
           SET resources_released = 1, updated_at = ?
           WHERE attempt_id = ? AND resources_released = 0 AND status != 'lost'`,
        )
        .run(now.toISOString(), attemptId)
      if (Number(casRelease.changes) === 0) {
        return
      }
      this.store.db
        .prepare(
          `UPDATE agent_instances
           SET active_leases = MAX(0, active_leases - 1), updated_at = ?
           WHERE agent_id = ?`,
        )
        .run(now.toISOString(), attempt.agent_id)
      this.store.db
        .prepare(
          `UPDATE quota_groups
           SET active_parallel = MAX(0, active_parallel - 1)
           WHERE quota_group_id = (SELECT quota_group_id FROM agent_instances WHERE agent_id = ?)`,
        )
        .run(attempt.agent_id)

      this.registry.completeDrainIfIdle(attempt.agent_id, 'scheduler')
    })
  }

  /**
   * Handles upstream 429 rate limit: puts QuotaGroup into cooldown, fails current attempt,
   * releases resources, requeues task, and immediately attempts fallback handoff to another idle QuotaGroup!
   */
  public handleRateLimit429(input: {
    attempt_id: string
    cooldown_ms: number
    now?: Date
    actor_id?: string
  }): {
    cooldown_until: string
    fallback_dispatch: DispatchResult
  } {
    const now = input.now ?? new Date()
    const actorId = input.actor_id ?? 'scheduler'
    const attempt = this.stateMachine.getAttempt(input.attempt_id)
    if (!attempt) throw new Error(`Attempt not found: ${input.attempt_id}`)
    const agent = this.registry.getInstance(attempt.agent_id)
    if (!agent) throw new Error(`Agent not found: ${attempt.agent_id}`)

    // 1. Trigger QuotaGroup cooldown
    const cd = this.registry.triggerQuotaGroupCooldown(
      agent.quota_group_id,
      input.cooldown_ms,
      actorId,
      now,
    )

    // 2. Mark attempt failed & release resources
    this.stateMachine.reportAttemptResult({
      attempt_id: attempt.attempt_id,
      fencing_token: attempt.fencing_token,
      outcome: 'failed',
      actor_id: actorId,
      error_signature: `rate_limit_429:${agent.quota_group_id}`,
      evidence_digest: `429-${agent.quota_group_id}-${now.getTime()}`,
      reason_code: 'provider_429_rate_limited',
    })
    this.releaseAttemptResources(attempt.attempt_id, now)

    // 3. Requeue task from retry_wait -> queued and try immediate fallback to another QuotaGroup
    const task = this.stateMachine.getTask(attempt.task_id)!
    if (task.status === 'retry_wait') {
      this.stateMachine.transitionTask(
        task.task_id,
        'queued',
        'requeued_for_fallback_quota_group',
        actorId,
      )
    }

    const fallbackDispatch = this.tryDispatchTask(task.task_id, now, actorId)
    return {
      cooldown_until: cd.cooldown_until,
      fallback_dispatch: fallbackDispatch,
    }
  }

  private rankCandidatesByCostAndQuality(
    task: TaskRecord,
    candidates: AgentInstanceRecord[],
  ): AgentInstanceRecord[] {
    const needsStrong =
      task.severity === 'P0' ||
      task.severity === 'P1' ||
      task.attempt_count >= 1 ||
      task.role_id === 'planner' ||
      task.role_id === 'reviewer' ||
      task.role_id === 'validator' ||
      task.role_id === 'evaluator'

    return [...candidates].sort((a, b) => {
      const scoreA = this.scoreCandidate(a, needsStrong)
      const scoreB = this.scoreCandidate(b, needsStrong)
      if (scoreB !== scoreA) return scoreB - scoreA
      return a.agent_id.localeCompare(b.agent_id)
    })
  }

  private scoreCandidate(agent: AgentInstanceRecord, needsStrong: boolean): number {
    const profile = this.registry.getModelProfile(agent.model_profile_id)
    const hint = this.perfHints.get(agent.agent_id)

    const tierScore =
      profile?.reasoning_tier === 'strong'
        ? needsStrong
          ? 40
          : 10
        : profile?.reasoning_tier === 'standard'
          ? 20
          : needsStrong
            ? 5
            : 30 // fast tier favored for routine low-severity work

    const fixRateScore = (hint?.first_fix_rate ?? 0.75) * 40
    const unitPrice =
      (profile?.price_per_1m_in ?? 1) + (profile?.price_per_1m_out ?? 3)
    const costPenalty = Math.min(25, (hint?.effective_cost_per_fix ?? unitPrice * 0.5) * 2)
    const loadPenalty = agent.active_leases * 5

    return tierScore + fixRateScore - costPenalty - loadPenalty
  }
}
