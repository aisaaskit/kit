import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { DashboardHttpClient, DashboardHttpError } from '../dist/dashboard-http-client.js'
import { LocalLockManager } from '../dist/locks.js'
import { AgentRegistry, extractVendorModelFamily } from '../dist/registry.js'
import { OrchestratorStore } from '../dist/store.js'

function getFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined && flags[key] !== null && flags[key] !== '') {
      return flags[key]
    }
  }
  return undefined
}

function resolveUrl(flags = {}, ctx = {}) {
  const raw = flags.url || flags['dashboard-url'] || flags.dashboard_url || ctx.url
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveExplicitToken(flags = {}, ctx = {}) {
  const raw = flags.token || ctx.token
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveDryRun(flags = {}, ctx = {}) {
  return Boolean(ctx.dryRun || flags['dry-run'] || flags.dryRun || flags.dry_run)
}

function resolveHomeDir() {
  if (process.env.AISAAS_HOME_DIR?.trim()) {
    return process.env.AISAAS_HOME_DIR.trim()
  }
  if (process.env.VITEST) {
    return join(tmpdir(), `aisaas-vitest-home-${process.pid}`)
  }
  return homedir()
}

function resolveStateDir(flags = {}, ctx = {}) {
  const explicit =
    getFlag(flags, 'state-dir', 'state_dir') ?? ctx.stateDir ?? process.env.AISAAS_PATROL_STATE_DIR
  if (explicit && typeof explicit === 'string' && explicit.trim()) {
    return resolve(ctx.cwd ?? process.cwd(), explicit.trim())
  }
  return join(resolveHomeDir(), '.config', 'aisaas', 'patrol-daemon')
}

function resolveSqlitePath(flags = {}, ctx = {}) {
  return join(resolveStateDir(flags, ctx), 'orchestrator.sqlite')
}

function openLocalStore(flags = {}, ctx = {}) {
  const stateDir = resolveStateDir(flags, ctx)
  mkdirSync(stateDir, { recursive: true })
  return new OrchestratorStore(join(stateDir, 'orchestrator.sqlite'))
}

function openExistingLocalStore(flags = {}, ctx = {}) {
  const sqlitePath = resolveSqlitePath(flags, ctx)
  if (!existsSync(sqlitePath)) return null
  return new OrchestratorStore(sqlitePath)
}

function isLocalOnlyMode(flags = {}, ctx = {}) {
  const env = getFlag(flags, 'env') ?? ctx.env
  return String(env ?? '').trim() === 'local' && !resolveUrl(flags, ctx)
}

function resolveConsoleEnv(flags = {}, ctx = {}, fallbackEnv) {
  const raw =
    getFlag(flags, 'console-env', 'console_env') ??
    ctx.consoleEnv ??
    ctx.console_env ??
    fallbackEnv ??
    getFlag(flags, 'env') ??
    ctx.env
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function resolveAllowInsecureHttp(flags = {}, ctx = {}) {
  const raw =
    flags['allow-insecure-http'] ??
    flags.allow_insecure_http ??
    ctx.allowInsecureHttp ??
    ctx.allow_insecure_http
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'boolean') return raw
  return String(raw).trim().toLowerCase() === 'true' || String(raw).trim() === '1'
}

function getClient(flags = {}, ctx = {}, targetEnv) {
  const workspaceId = getFlag(flags, 'workspace') ?? ctx.workspace ?? ctx.workspaceId
  const contextName = getFlag(flags, 'context') ?? ctx.context ?? ctx.contextName
  const allowInsecureHttp = resolveAllowInsecureHttp(flags, ctx)
  const isolatedEnv =
    process.env.VITEST && !process.env.AISAAS_HOME_DIR && !process.env.AISAAS_CONFIG_DIR
      ? { ...process.env, AISAAS_HOME_DIR: resolveHomeDir() }
      : undefined
  return new DashboardHttpClient({
    baseUrl: resolveUrl(flags, ctx),
    token: resolveExplicitToken(flags, ctx),
    ...(workspaceId ? { workspaceId: String(workspaceId).trim() } : {}),
    ...(contextName ? { contextName: String(contextName).trim() } : {}),
    ...(allowInsecureHttp !== undefined ? { allowInsecureHttp } : {}),
    ...(isolatedEnv ? { env: isolatedEnv } : {}),
    envFilePath: flags['env-file'] || flags.env_file,
    targetEnv: resolveConsoleEnv(flags, ctx, targetEnv),
  })
}

function resolveAgentId(flags = {}, ctx = {}) {
  const raw =
    flags.id ?? flags['agent-id'] ?? flags.agent_id ?? flags.agent ?? ctx.positionals?.[0]
  if (typeof raw === 'string') return raw.trim()
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return ''
}

function expandHomePath(p) {
  if (typeof p !== 'string') return ''
  if (p === '~') return resolveHomeDir()
  if (p.startsWith('~/')) return join(resolveHomeDir(), p.slice(2))
  return p
}

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveExecutableOnPath(binaryName) {
  if (!binaryName) return false
  if (binaryName.includes('/') || binaryName.includes('\\')) {
    return isExecutableFile(expandHomePath(binaryName))
  }
  const pathEntries = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of pathEntries) {
    if (isExecutableFile(join(dir, binaryName))) {
      return true
    }
  }
  return false
}

function evaluateLocalAgentHealth(agent) {
  const tags = Array.isArray(agent.tags) ? agent.tags.map(String) : []
  for (const tag of tags) {
    if (tag.startsWith('binary:')) {
      const bin = tag.slice('binary:'.length).trim()
      if (bin && !resolveExecutableOnPath(bin)) {
        return { healthy: false, reason: `binary_not_found:${bin}` }
      }
    }
  }
  const credRef = typeof agent.credential_ref === 'string' ? agent.credential_ref.trim() : ''
  if (credRef.startsWith('file:')) {
    const refPath = expandHomePath(credRef.slice('file:'.length).trim())
    if (refPath && !existsSync(refPath)) {
      return { healthy: false, reason: `credential_file_missing:${refPath}` }
    }
  }
  return { healthy: true, reason: 'probe_passed' }
}

function extractInferredKeyEnv(lock) {
  for (const key of [lock.scope_key, lock.lock_key]) {
    if (typeof key !== 'string') continue
    for (const candidateEnv of ['local', 'sandbox', 'production']) {
      if (key.includes(`:${candidateEnv}:`) || key.endsWith(`:${candidateEnv}`)) {
        return candidateEnv
      }
    }
  }
  return null
}

function matchesLockEnv(lock, targetEnv) {
  if (!lock || typeof lock !== 'object') return false
  const explicitEnv =
    typeof lock.env === 'string' && lock.env.trim() !== '' ? lock.env.trim() : null
  if (explicitEnv !== null) {
    return explicitEnv === targetEnv
  }
  const metaEnv =
    typeof lock.metadata?.env === 'string' && lock.metadata.env.trim() !== ''
      ? lock.metadata.env.trim()
      : null
  if (metaEnv !== null) {
    return metaEnv === targetEnv
  }
  const keyEnv = extractInferredKeyEnv(lock)
  if (keyEnv !== null) {
    return keyEnv === targetEnv
  }
  // Env-agnostic global locks (e.g. canary:<project> or ticket:<id> with env: null) apply when returned by server
  return true
}

function isActiveLock(lock) {
  if (!lock || typeof lock !== 'object') return false
  if (lock.is_active === false || lock.is_active === 0) return false
  if (lock.released === true || lock.released === 1) return false
  if (typeof lock.released_at === 'string' && lock.released_at.trim() !== '') return false
  const status = typeof lock.status === 'string' ? lock.status.toLowerCase() : ''
  if (status === 'released' || status === 'expired') return false
  return true
}

function sanitizeQuotaGroupForSnapshot(qg) {
  const out = {
    quota_group_id: String(qg.quota_group_id),
    max_parallel: Math.max(1, Math.trunc(Number(qg.max_parallel ?? 1))),
  }
  if (
    qg.active_count !== undefined &&
    qg.active_count !== null &&
    Number.isFinite(Number(qg.active_count))
  ) {
    out.active_count = Math.max(0, Math.trunc(Number(qg.active_count)))
  } else if (
    qg.active_parallel !== undefined &&
    qg.active_parallel !== null &&
    Number.isFinite(Number(qg.active_parallel))
  ) {
    out.active_count = Math.max(0, Math.trunc(Number(qg.active_parallel)))
  } else if (
    qg.active_leases !== undefined &&
    qg.active_leases !== null &&
    Number.isFinite(Number(qg.active_leases))
  ) {
    out.active_leases = Math.max(0, Math.trunc(Number(qg.active_leases)))
  }
  if (qg.rpm_limit !== undefined && qg.rpm_limit !== null && Number(qg.rpm_limit) > 0) {
    out.rpm_limit = Math.trunc(Number(qg.rpm_limit))
  }
  if (qg.tpm_limit !== undefined && qg.tpm_limit !== null && Number(qg.tpm_limit) > 0) {
    out.tpm_limit = Math.trunc(Number(qg.tpm_limit))
  }
  const budgetRaw = qg.daily_budget_usd ?? qg.budget_usd
  if (budgetRaw !== undefined && budgetRaw !== null && Number(budgetRaw) > 0) {
    out.daily_budget_usd = Number(budgetRaw)
  }
  if (qg.cooldown_until !== undefined) {
    out.cooldown_until = qg.cooldown_until ? String(qg.cooldown_until) : null
  }
  return out
}

function mapLocalInstanceToView(inst, registry) {
  const profile = registry ? registry.getModelProfile(inst.model_profile_id) : null
  const familyTag = (inst.tags ?? []).find((t) => typeof t === 'string' && t.startsWith('family:'))
  const rawFamily = familyTag
    ? familyTag.slice('family:'.length)
    : profile?.model_family ?? inst.model_profile_id
  const modelFamily = extractVendorModelFamily(rawFamily, profile?.provider)
  return {
    agent_id: inst.agent_id,
    runner_id: inst.runner_id,
    runtime: inst.runtime,
    model_profile_id: inst.model_profile_id,
    model_family: modelFamily,
    roles: inst.roles,
    quota_group_id: inst.quota_group_id,
    slots: inst.slots,
    active_leases: inst.active_leases,
    busy_state: inst.busyness,
    status: inst.status,
    credential_ref: inst.credential_ref,
    config_digest: inst.config_digest,
    tags: inst.tags,
    allowed_envs: inst.allowed_envs,
    revision: inst.revision,
    last_probe_at: inst.last_probe_at,
  }
}

function serializeInstanceForSnapshot(inst, runnerId, statusOverride, lastProbeOverride) {
  const resolvedRunnerId = String(inst.runner_id || runnerId || 'default-runner')
  const resolvedStatus = statusOverride ?? String(inst.status ?? 'online')
  const resolvedProbeAt = lastProbeOverride ?? (inst.last_probe_at ? String(inst.last_probe_at) : undefined)
  return {
    agent_id: String(inst.agent_id),
    runner_id: resolvedRunnerId,
    runtime: inst.runtime === 'stateless-api' ? 'stateless-api' : 'workspace-cli',
    model_profile_id: String(inst.model_profile_id || 'default'),
    model_family: extractVendorModelFamily(
      String(inst.model_family || inst.model_profile_id || 'default'),
    ),
    roles: Array.isArray(inst.roles) ? inst.roles.map(String) : [],
    quota_group_id: String(inst.quota_group_id || `qg-${resolvedRunnerId}`),
    slots: Math.max(1, Math.trunc(Number(inst.slots ?? 1))),
    active_leases: Math.max(0, Math.trunc(Number(inst.active_leases ?? 0))),
    status: resolvedStatus,
    ...(inst.credential_ref ? { credential_ref: String(inst.credential_ref) } : {}),
    ...(inst.config_digest ? { config_digest: String(inst.config_digest) } : {}),
    ...(resolvedProbeAt ? { last_probe_at: resolvedProbeAt } : {}),
  }
}

async function syncRemoteAgentStatusUpdates({
  client,
  allInstances,
  allQuotaGroups,
  updates,
}) {
  if (updates.length === 0) return false
  const fallbackByRunner = new Map()
  for (const upd of updates) {
    try {
      await client.requestJson(
        'PATCH',
        `/v1/control/agents/${encodeURIComponent(upd.agent_id)}/status`,
        {
          status: upd.status,
          ...(upd.last_probe_at ? { last_probe_at: upd.last_probe_at } : {}),
        },
      )
    } catch (err) {
      if (err instanceof DashboardHttpError && err.status === 404) {
        const runnerId = String(upd.runner_id || 'default-runner')
        let map = fallbackByRunner.get(runnerId)
        if (!map) {
          map = new Map()
          fallbackByRunner.set(runnerId, map)
        }
        map.set(String(upd.agent_id), upd)
      } else {
        throw err
      }
    }
  }

  for (const [runnerId, runnerUpdates] of fallbackByRunner.entries()) {
    const runnerInstances = allInstances
      .filter((inst) => String(inst.runner_id || 'default-runner') === runnerId)
      .map((inst) => {
        const upd = runnerUpdates.get(String(inst.agent_id))
        return serializeInstanceForSnapshot(
          inst,
          runnerId,
          upd ? upd.status : String(inst.status ?? 'online'),
          upd?.last_probe_at,
        )
      })
    const usedQgIds = new Set(runnerInstances.map((i) => i.quota_group_id))
    const matchingQuotaGroups = allQuotaGroups
      .filter((qg) => qg && usedQgIds.has(String(qg.quota_group_id)))
      .map(sanitizeQuotaGroupForSnapshot)

    const snapshotBody = {
      runner_id: runnerId,
      quota_groups: matchingQuotaGroups,
      instances: runnerInstances,
    }
    try {
      await client.pushAgentsSnapshot(snapshotBody)
    } catch (err) {
      // If a sibling instance returned by Control Plane has a server-side status (e.g. 'paused')
      // not yet in local AgentInstanceStatusSchema, submit the snapshot directly without clobbering it.
      if (err && typeof err === 'object' && err.name === 'ZodError') {
        await client.requestJson('POST', '/v1/control/agents/snapshot', snapshotBody)
      } else {
        throw err
      }
    }
  }
  return true
}

function aggregateRolePools(instances, roleFilter = null) {
  const poolMap = new Map()
  for (const inst of instances) {
    const instRoles =
      Array.isArray(inst.roles) && inst.roles.length > 0
        ? [...new Set(inst.roles.map(String))]
        : ['unassigned']
    const status = String(inst.status ?? '')
    const activeLeases = Number(inst.active_leases ?? 0)
    const isBusy = activeLeases > 0 || inst.busy_state === 'busy' || inst.busy_state === 'full'

    for (const role of instRoles) {
      if (roleFilter && role !== roleFilter) continue
      let pool = poolMap.get(role)
      if (!pool) {
        pool = {
          role,
          total: 0,
          online: 0,
          idle: 0,
          busy: 0,
          draining: 0,
          paused: 0,
          offline: 0,
          other: 0,
          agents: new Set(),
          quota_groups: new Set(),
        }
        poolMap.set(role, pool)
      }
      pool.total += 1
      if (status === 'online') {
        pool.online += 1
        if (isBusy) pool.busy += 1
        else pool.idle += 1
      } else if (status === 'draining') {
        pool.draining += 1
        if (isBusy) pool.busy += 1
      } else if (status === 'paused') {
        pool.paused += 1
        if (isBusy) pool.busy += 1
      } else if (status === 'offline' || status === 'disabled' || status === 'registered') {
        pool.offline += 1
      } else {
        pool.other += 1
      }
      if (inst.agent_id) pool.agents.add(String(inst.agent_id))
      if (inst.quota_group_id) pool.quota_groups.add(String(inst.quota_group_id))
    }
  }

  return [...poolMap.values()]
    .sort((a, b) => a.role.localeCompare(b.role))
    .map((p) => ({
      role: p.role,
      total: p.total,
      online: p.online,
      idle: p.idle,
      busy: p.busy,
      draining: p.draining,
      paused: p.paused,
      offline: p.offline,
      other: p.other,
      agents: [...p.agents],
      quota_groups: [...p.quota_groups],
    }))
}

export async function execute(commandId, ctx = {}) {
  const flags = ctx.flags ?? {}
  switch (commandId) {
    case 'ops.patrol.agent.register': {
      const fileFlag = flags.file ?? flags.config ?? ctx.positionals?.[0]
      if (!fileFlag) {
        throw new Error(
          'ops.patrol.agent.register requires --file <path-to-agents.yaml> (tip: run `aisaaskit patrol init` to generate ~/.config/aisaas/agents.yaml)',
        )
      }
      const resolvedPath = resolve(ctx.cwd ?? process.cwd(), String(fileFlag))
      if (!existsSync(resolvedPath)) {
        throw new Error(
          `Agent config file not found: ${resolvedPath} (tip: run \`aisaaskit patrol init\` to create one)`,
        )
      }
      const content = readFileSync(resolvedPath, 'utf8')
      const dryRun = resolveDryRun(flags, ctx)
      const env = getFlag(flags, 'env') ? String(getFlag(flags, 'env')).trim() : undefined

      const existingStore = dryRun ? openExistingLocalStore(flags, ctx) : null
      const store = dryRun
        ? (existingStore ?? new OrchestratorStore(':memory:'))
        : openLocalStore(flags, ctx)

      let result
      let snapshotPayload = null
      try {
        const registry = new AgentRegistry(store)
        result = registry.registerFromYamlOrJson(content, { dryRun })

        if (!dryRun && (resolveUrl(flags, ctx) || env === 'sandbox' || env === 'production')) {
          const registeredIds = new Set(result.actions.map((a) => a.agent_id))
          const localInstances = registry
            .listInstances()
            .filter((inst) => inst.runner_id === result.runner_id && registeredIds.has(inst.agent_id))
          const usedQgs = new Set(localInstances.map((i) => i.quota_group_id))
          const localQgs = registry
            .listQuotaGroups()
            .filter((qg) => usedQgs.has(qg.quota_group_id))
            .map(sanitizeQuotaGroupForSnapshot)

          snapshotPayload = {
            runner_id: result.runner_id,
            quota_groups: localQgs,
            instances: localInstances.map((inst) => {
              const view = mapLocalInstanceToView(inst, registry)
              return {
                agent_id: view.agent_id,
                runner_id: view.runner_id,
                runtime: view.runtime,
                model_profile_id: view.model_profile_id,
                model_family: view.model_family,
                roles: view.roles,
                quota_group_id: view.quota_group_id,
                slots: view.slots,
                active_leases: view.active_leases,
                status: view.status === 'registered' ? 'online' : view.status,
                credential_ref: view.credential_ref,
                config_digest: view.config_digest,
                ...(view.last_probe_at ? { last_probe_at: view.last_probe_at } : {}),
              }
            }),
          }
        }
      } finally {
        store.close()
      }

      let remoteSynced = false
      if (snapshotPayload) {
        const client = getClient(flags, ctx, env)
        await client.pushAgentsSnapshot(snapshotPayload)
        remoteSynced = true
      }

      return {
        command_id: commandId,
        file: resolvedPath,
        ...(dryRun ? {} : { state_db: resolveSqlitePath(flags, ctx), synced: remoteSynced }),
        ...result,
      }
    }

    case 'ops.patrol.agent.list': {
      const byPool = Boolean(flags['by-pool'] ?? flags.by_pool)
      let data = null
      let instances = []
      let quotaGroups = []

      if (isLocalOnlyMode(flags, ctx)) {
        const store = openExistingLocalStore(flags, ctx)
        if (store) {
          try {
            const registry = new AgentRegistry(store)
            instances = registry.listInstances().map((i) => mapLocalInstanceToView(i, registry))
            quotaGroups = registry.listQuotaGroups()
          } finally {
            store.close()
          }
        }
        data = { source: 'local_store', env: 'local' }
      } else {
        const client = getClient(flags, ctx)
        data = await client.requestJson('GET', '/v1/control/agents')
        instances = Array.isArray(data?.instances) ? data.instances : []
        quotaGroups = Array.isArray(data?.quota_groups) ? data.quota_groups : []
      }

      if (flags.status) {
        instances = instances.filter((x) => x.status === String(flags.status))
      }
      const roleFilter = flags.role ? String(flags.role) : null
      if (roleFilter) {
        instances = instances.filter((x) => {
          const roles =
            Array.isArray(x.roles) && x.roles.length > 0 ? x.roles.map(String) : ['unassigned']
          return roles.includes(roleFilter)
        })
      }

      const pools = aggregateRolePools(instances, roleFilter)
      if (byPool) {
        return {
          ...(isLocalOnlyMode(flags, ctx) ? { source: 'local_store', env: 'local' } : {}),
          by_pool: true,
          ...(data && typeof data === 'object' && 'daily_budget_summary' in data
            ? { daily_budget_summary: data.daily_budget_summary }
            : {}),
          total_instances: instances.length,
          total_pools: pools.length,
          pools,
          quota_groups: quotaGroups,
          instances,
        }
      }

      return {
        ...(data && typeof data === 'object' ? data : {}),
        by_pool: false,
        total_instances: instances.length,
        total_pools: pools.length,
        instances,
        quota_groups: quotaGroups,
        pools,
      }
    }

    case 'ops.patrol.agent.show': {
      const id = resolveAgentId(flags, ctx)
      if (!id) {
        throw new Error('ops.patrol.agent.show requires --id <agent-id> or positional <agent-id>')
      }

      if (isLocalOnlyMode(flags, ctx)) {
        const store = openExistingLocalStore(flags, ctx)
        if (!store) return { error: 'agent_not_found', agent_id: id }
        try {
          const registry = new AgentRegistry(store)
          const inst = registry.getInstance(id)
          return inst ? mapLocalInstanceToView(inst, registry) : { error: 'agent_not_found', agent_id: id }
        } finally {
          store.close()
        }
      }

      const client = getClient(flags, ctx)
      const data = await client.requestJson('GET', '/v1/control/agents')
      const found = (data?.instances ?? []).find((x) => x.agent_id === id)
      return found ?? { error: 'agent_not_found', agent_id: id }
    }

    case 'ops.patrol.agent.locks': {
      const includeAll = flags.all === true || flags.all === 'true'
      const envFilter =
        flags.env !== undefined && flags.env !== null && String(flags.env).trim() !== ''
          ? String(flags.env).trim()
          : null

      if (isLocalOnlyMode(flags, ctx)) {
        const store = openExistingLocalStore(flags, ctx)
        let localLocks = []
        if (store) {
          try {
            const mgr = new LocalLockManager(store)
            localLocks = mgr.listActive().map((l) => ({
              ...l,
              scope: 'local_physical',
              env: 'local',
              is_active: true,
              status: 'active',
            }))
          } finally {
            store.close()
          }
        }
        return {
          source: 'local_store',
          env: 'local',
          count: localLocks.length,
          locks: localLocks,
        }
      }

      const appFilter =
        flags.app ??
        flags.project ??
        flags['app-id'] ??
        flags.app_id ??
        flags['project-id'] ??
        flags.project_id
      const params = new URLSearchParams()
      if (envFilter) params.set('env', envFilter)
      if (includeAll) {
        params.set('all', 'true')
      } else {
        params.set('active_only', 'true')
      }
      if (appFilter !== undefined && appFilter !== null && String(appFilter).trim() !== '') {
        params.set('project_id', String(appFilter).trim())
      }
      const qs = params.toString() ? `?${params.toString()}` : ''
      const client = getClient(flags, ctx, envFilter ?? undefined)
      const data = await client.requestJson('GET', `/v1/control/locks${qs}`)
      let locks = Array.isArray(data?.locks) ? data.locks : []
      if (envFilter) {
        locks = locks.filter((lock) => matchesLockEnv(lock, envFilter))
      }
      if (!includeAll) {
        locks = locks.filter(isActiveLock)
      }

      let localPhysicalLocks = []
      const existingStore = openExistingLocalStore(flags, ctx)
      if (existingStore) {
        try {
          localPhysicalLocks = new LocalLockManager(existingStore).listActive()
        } finally {
          existingStore.close()
        }
      }

      const out = {
        ...(data && typeof data === 'object' ? data : {}),
        locks,
        ...(localPhysicalLocks.length > 0 ? { local_physical_locks: localPhysicalLocks } : {}),
      }
      if (typeof out.count === 'number') {
        out.count = locks.length
      }
      return out
    }

    case 'ops.patrol.agent.probe': {
      const targetId = resolveAgentId(flags, ctx)

      if (isLocalOnlyMode(flags, ctx)) {
        const store = openExistingLocalStore(flags, ctx)
        if (!store) {
          if (targetId) return { error: 'agent_not_found', agent_id: targetId }
          return { probed_at: new Date().toISOString(), source: 'local_store', online: 0, total: 0, instances: [] }
        }
        try {
          const registry = new AgentRegistry(store)
          const allLocal = registry.listInstances()
          const candidates = targetId ? allLocal.filter((x) => x.agent_id === targetId) : allLocal
          if (targetId && candidates.length === 0) {
            return { error: 'agent_not_found', agent_id: targetId }
          }
          const probedInstances = []
          const skippedDraining = []
          for (const inst of candidates) {
            if (inst.status === 'draining') {
              if (targetId) {
                throw new Error(`Cannot probe agent '${inst.agent_id}' in status 'draining'`)
              }
              skippedDraining.push(inst.agent_id)
              probedInstances.push(mapLocalInstanceToView(inst, registry))
              continue
            }
            if (['registered', 'offline', 'degraded', 'disabled'].includes(inst.status)) {
              const updated = registry.probeAgent(
                inst.agent_id,
                evaluateLocalAgentHealth,
                'cli:ops.patrol.agent.probe',
              )
              probedInstances.push(mapLocalInstanceToView(updated, registry))
            } else if (inst.status === 'online') {
              const check = evaluateLocalAgentHealth(inst)
              if (!check.healthy) {
                const now = new Date().toISOString()
                store.runInImmediateTransaction(() => {
                  const current = registry.getInstance(inst.agent_id)
                  if (!current || current.status !== 'online') return
                  const nextRev = current.revision + 1
                  store.db
                    .prepare(
                      `UPDATE agent_instances SET status = 'degraded', revision = ?, updated_at = ? WHERE agent_id = ?`,
                    )
                    .run(nextRev, now, inst.agent_id)
                  store.appendStateEvent({
                    aggregate_type: 'agent',
                    aggregate_id: inst.agent_id,
                    revision: nextRev,
                    from_state: 'online',
                    to_state: 'degraded',
                    fencing_token: 0,
                    reason_code: 'probe_recheck_triggered',
                    actor_id: 'cli:ops.patrol.agent.probe',
                    occurred_at: now,
                  })
                })
                const updated = registry.probeAgent(
                  inst.agent_id,
                  () => check,
                  'cli:ops.patrol.agent.probe',
                )
                probedInstances.push(mapLocalInstanceToView(updated, registry))
              } else {
                probedInstances.push(mapLocalInstanceToView(inst, registry))
              }
            } else {
              probedInstances.push(mapLocalInstanceToView(inst, registry))
            }
          }
          return {
            probed_at: new Date().toISOString(),
            source: 'local_store',
            online: probedInstances.filter((x) => x.status === 'online').length,
            total: probedInstances.length,
            ...(skippedDraining.length > 0 ? { skipped_draining: skippedDraining } : {}),
            instances: probedInstances,
          }
        } finally {
          store.close()
        }
      }

      const client = getClient(flags, ctx)
      const data = await client.requestJson('GET', '/v1/control/agents')
      const all = Array.isArray(data?.instances) ? data.instances : []
      const allQuotaGroups = Array.isArray(data?.quota_groups) ? data.quota_groups : []
      const filtered = targetId ? all.filter((x) => x.agent_id === targetId) : all
      if (targetId && filtered.length === 0) {
        return { error: 'agent_not_found', agent_id: targetId }
      }

      const skippedDraining = []
      const results = []
      const remoteUpdates = []
      const existingStore = openExistingLocalStore(flags, ctx)
      try {
        const localRegistry = existingStore ? new AgentRegistry(existingStore) : null
        for (const inst of filtered) {
          if (inst.status === 'draining') {
            if (targetId) {
              throw new Error(`Cannot probe agent '${inst.agent_id}' in status 'draining'`)
            }
            skippedDraining.push(inst.agent_id)
            results.push(inst)
            continue
          }
          let view = inst
          const prevStatus = String(inst.status ?? '')
          if (localRegistry) {
            const localInst = localRegistry.getInstance(String(inst.agent_id))
            if (localInst) {
              if (['registered', 'offline', 'degraded', 'disabled'].includes(localInst.status)) {
                const updatedLocal = localRegistry.probeAgent(
                  localInst.agent_id,
                  evaluateLocalAgentHealth,
                  'cli:ops.patrol.agent.probe',
                )
                view = { ...inst, status: updatedLocal.status, last_probe_at: updatedLocal.last_probe_at }
              } else if (localInst.status === 'online') {
                const check = evaluateLocalAgentHealth(localInst)
                if (!check.healthy) {
                  const now = new Date().toISOString()
                  existingStore.runInImmediateTransaction(() => {
                    const current = localRegistry.getInstance(localInst.agent_id)
                    if (!current || current.status !== 'online') return
                    const nextRev = current.revision + 1
                    existingStore.db
                      .prepare(
                        `UPDATE agent_instances SET status = 'degraded', revision = ?, updated_at = ? WHERE agent_id = ?`,
                      )
                      .run(nextRev, now, localInst.agent_id)
                    existingStore.appendStateEvent({
                      aggregate_type: 'agent',
                      aggregate_id: localInst.agent_id,
                      revision: nextRev,
                      from_state: 'online',
                      to_state: 'degraded',
                      fencing_token: 0,
                      reason_code: 'probe_recheck_triggered',
                      actor_id: 'cli:ops.patrol.agent.probe',
                      occurred_at: now,
                    })
                  })
                  const updatedLocal = localRegistry.probeAgent(
                    localInst.agent_id,
                    () => check,
                    'cli:ops.patrol.agent.probe',
                  )
                  view = { ...inst, status: updatedLocal.status, last_probe_at: updatedLocal.last_probe_at }
                }
              }
            } else if (['registered', 'offline', 'degraded', 'disabled'].includes(prevStatus)) {
              const check = evaluateLocalAgentHealth(inst)
              const nextStatus = check.healthy ? 'online' : 'offline'
              view = { ...inst, status: nextStatus, last_probe_at: new Date().toISOString() }
            }
          } else if (['registered', 'offline', 'degraded', 'disabled'].includes(prevStatus)) {
            const check = evaluateLocalAgentHealth(inst)
            const nextStatus = check.healthy ? 'online' : 'offline'
            view = { ...inst, status: nextStatus, last_probe_at: new Date().toISOString() }
          } else if (prevStatus === 'online') {
            const check = evaluateLocalAgentHealth(inst)
            if (!check.healthy) {
              view = { ...inst, status: 'offline', last_probe_at: new Date().toISOString() }
            }
          }
          if (String(view.status ?? '') !== prevStatus) {
            remoteUpdates.push({
              agent_id: String(inst.agent_id),
              runner_id: String(inst.runner_id || 'default-runner'),
              status: String(view.status),
              last_probe_at: view.last_probe_at ? String(view.last_probe_at) : new Date().toISOString(),
            })
          }
          results.push(view)
        }
      } finally {
        existingStore?.close()
      }

      let remoteSynced = false
      let remoteSyncError = null
      if (remoteUpdates.length > 0) {
        try {
          remoteSynced = await syncRemoteAgentStatusUpdates({
            client,
            allInstances: all,
            allQuotaGroups,
            updates: remoteUpdates,
          })
        } catch (err) {
          remoteSynced = false
          remoteSyncError = err instanceof Error ? err.message : String(err)
        }
      }

      return {
        probed_at: new Date().toISOString(),
        online: results.filter((x) => x.status === 'online').length,
        total: results.length,
        remote_synced: remoteSynced,
        ...(remoteSyncError ? { remote_sync_error: remoteSyncError } : {}),
        ...(skippedDraining.length > 0 ? { skipped_draining: skippedDraining } : {}),
        instances: results,
      }
    }

    case 'ops.patrol.agent.drain':
    case 'ops.patrol.agent.enable': {
      const id = resolveAgentId(flags, ctx)
      if (!id) {
        throw new Error(`${commandId} requires --id <agent-id> or positional <agent-id>`)
      }
      const nextStatus = commandId === 'ops.patrol.agent.drain' ? 'draining' : 'online'
      const dryRun = resolveDryRun(flags, ctx)

      if (isLocalOnlyMode(flags, ctx)) {
        const store = openExistingLocalStore(flags, ctx)
        if (!store) {
          throw new Error(`agent_not_found: ${id}`)
        }
        try {
          const registry = new AgentRegistry(store)
          const target = registry.getInstance(id)
          if (!target) {
            throw new Error(`agent_not_found: ${id}`)
          }
          const previousStatus = target.status
          if (dryRun) {
            if (commandId === 'ops.patrol.agent.drain') {
              if (!['online', 'cooldown', 'degraded'].includes(previousStatus)) {
                throw new Error(`Cannot drain agent in status '${previousStatus}'`)
              }
            } else if (
              previousStatus !== 'online' &&
              !['registered', 'offline', 'degraded', 'disabled'].includes(previousStatus)
            ) {
              throw new Error(`Cannot probe agent in status '${previousStatus}'`)
            }
            return {
              ok: true,
              dry_run: true,
              agent_id: target.agent_id,
              previous_status: previousStatus,
              next_status:
                commandId === 'ops.patrol.agent.drain'
                  ? target.active_leases > 0
                    ? 'draining'
                    : 'disabled'
                  : 'online',
            }
          }
          const updated =
            commandId === 'ops.patrol.agent.drain'
              ? registry.drainAgent(id, `cli:${commandId}`)
              : registry.enableAgent(id, `cli:${commandId}`)
          return {
            ok: true,
            agent_id: updated.agent_id,
            runner_id: updated.runner_id,
            previous_status: previousStatus,
            status: updated.status,
            revision: updated.revision,
            active_leases: updated.active_leases,
            synced: false,
            source: 'local_store',
          }
        } finally {
          store.close()
        }
      }

      const client = getClient(flags, ctx)
      const data = await client.requestJson('GET', '/v1/control/agents')
      const allInstances = Array.isArray(data?.instances) ? data.instances : []
      const allQuotaGroups = Array.isArray(data?.quota_groups) ? data.quota_groups : []
      const target = allInstances.find((x) => x.agent_id === id)
      if (!target) {
        throw new Error(`agent_not_found: ${id}`)
      }

      const previousStatus = String(target.status ?? 'unknown')
      if (dryRun) {
        return {
          ok: true,
          dry_run: true,
          agent_id: target.agent_id,
          previous_status: previousStatus,
          next_status: nextStatus,
        }
      }

      const runnerId = String(target.runner_id || 'default-runner')

      // Prefer atomic PATCH /v1/control/agents/:id/status; fall back to full-runner snapshot upsert on 404
      await syncRemoteAgentStatusUpdates({
        client,
        allInstances,
        allQuotaGroups,
        updates: [
          {
            agent_id: String(target.agent_id),
            runner_id: runnerId,
            status: nextStatus,
          },
        ],
      })

      // Mirror status into existing local SQLite store via AgentRegistry state machine if registered on this runner
      const existingStore = openExistingLocalStore(flags, ctx)
      if (existingStore) {
        try {
          const registry = new AgentRegistry(existingStore)
          const localInst = registry.getInstance(id)
          if (localInst && localInst.status !== nextStatus) {
            try {
              if (commandId === 'ops.patrol.agent.drain') {
                registry.drainAgent(id, `cli:${commandId}`)
              } else {
                registry.enableAgent(id, `cli:${commandId}`)
              }
            } catch {
              // Local instance state may legitimately differ from remote Control Plane
            }
          }
        } finally {
          existingStore.close()
        }
      }

      return {
        ok: true,
        agent_id: String(target.agent_id),
        runner_id: runnerId,
        previous_status: previousStatus,
        status: nextStatus,
        synced: true,
      }
    }

    default:
      throw new Error(`Unknown patrol agent command: ${commandId}`)
  }
}
