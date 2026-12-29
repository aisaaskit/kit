import { createHash } from 'node:crypto'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import {
  AgentInstanceStatus,
  AgentInstanceStatusSchema,
  GlobalLockKind,
  TargetEnv,
  TargetEnvSchema,
} from '@aisaaskit/contracts'
import { OrchestratorStore } from './store.js'

// 9 standard roles across 4 functional tiers (with evaluator supported alongside validator)
export const RoleTierSchema = z.enum([
  'fast',
  'reasoning',
  'engineering',
  'multimodal',
  'judge',
])
export type RoleTier = z.infer<typeof RoleTierSchema>

export const StandardRoleIdSchema = z.enum([
  'triage',
  'growth-analyst',
  'planner',
  'diagnostician',
  'builder',
  'repairer',
  'inspector',
  'reviewer',
  'validator',
  'evaluator',
])
export type StandardRoleId = z.infer<typeof StandardRoleIdSchema>

export const RuntimeKindSchema = z.enum(['stateless-api', 'workspace-cli'])
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>

export interface RoleDefinition {
  role_id: StandardRoleId
  tier: RoleTier
  allowed_runtimes: readonly RuntimeKind[]
  allowed_skills: readonly string[]
  tool_permissions: readonly string[]
  required_modalities: readonly string[]
  read_only: boolean
  requires_independence: boolean
}

export const ROLE_ALIASES: Readonly<Record<string, StandardRoleId>> = {
  coder: 'repairer',
  debugger: 'diagnostician',
  architect: 'planner',
  researcher: 'planner',
  analyst: 'growth-analyst',
  growth: 'growth-analyst',
  seo: 'growth-analyst',
  ops: 'triage',
  qa: 'inspector',
}

export function normalizeStandardRoleAlias(role: string): StandardRoleId | null {
  const key = role.trim().toLowerCase()
  if (!key) return null
  if ((StandardRoleIdSchema.options as readonly string[]).includes(key)) {
    return key as StandardRoleId
  }
  return ROLE_ALIASES[key] ?? null
}

export const STANDARD_ROLES: Record<StandardRoleId, RoleDefinition> = {
  triage: {
    role_id: 'triage',
    tier: 'fast',
    allowed_runtimes: ['stateless-api', 'workspace-cli'],
    allowed_skills: [
      'aisaaskit-intake-triage',
      'aisaaskit-project-lifecycle',
      'aisaaskit-project-walkthrough',
      'aisaaskit-platform-evolve',
    ],
    tool_permissions: ['logs.read', 'findings.write'],
    required_modalities: ['text'],
    read_only: true,
    requires_independence: false,
  },
  'growth-analyst': {
    role_id: 'growth-analyst',
    tier: 'fast',
    allowed_runtimes: ['stateless-api', 'workspace-cli'],
    allowed_skills: ['aisaaskit-loop-growth', 'aisaaskit-seo-geo', 'aisaaskit-site-discovery', 'aisaaskit-research'],
    tool_permissions: ['analytics.read', 'growth.read'],
    required_modalities: ['text'],
    read_only: true,
    requires_independence: false,
  },
  planner: {
    role_id: 'planner',
    tier: 'reasoning',
    allowed_runtimes: ['stateless-api', 'workspace-cli'],
    allowed_skills: [
      'aisaaskit-project-lifecycle',
      'aisaaskit-dev',
      'aisaaskit-site-discovery',
      'aisaaskit-loop-growth',
      'aisaaskit-platform-evolve',
      'aisaaskit-research',
    ],
    tool_permissions: ['workspace.read', 'dag.write'],
    required_modalities: ['text'],
    read_only: true,
    requires_independence: false,
  },
  diagnostician: {
    role_id: 'diagnostician',
    tier: 'reasoning',
    allowed_runtimes: ['workspace-cli'],
    allowed_skills: [
      'aisaaskit-project-walkthrough',
      'aisaaskit-loop-qa',
      'aisaaskit-loop-sdk',
      'aisaaskit-dev',
    ],
    tool_permissions: ['logs.read', 'db.read', 'workspace.read'],
    required_modalities: ['text'],
    read_only: true,
    requires_independence: false,
  },
  builder: {
    role_id: 'builder',
    tier: 'engineering',
    allowed_runtimes: ['workspace-cli'],
    allowed_skills: ['aisaaskit-dev', 'aisaaskit-ui-craft', 'aisaaskit-seo-geo', 'aisaaskit-game-release'],
    tool_permissions: ['workspace.read', 'workspace.write', 'tests.run'],
    required_modalities: ['text'],
    read_only: false,
    requires_independence: false,
  },
  repairer: {
    role_id: 'repairer',
    tier: 'engineering',
    allowed_runtimes: ['workspace-cli'],
    allowed_skills: [
      'aisaaskit-dev',
      'aisaaskit-loop-qa',
      'aisaaskit-ui-craft',
      'aisaaskit-loop-sdk',
      'aisaaskit-seo-geo',
      'aisaaskit-ml-loop',
    ],
    tool_permissions: ['workspace.read', 'workspace.write', 'tests.run'],
    required_modalities: ['text'],
    read_only: false,
    requires_independence: false,
  },
  inspector: {
    role_id: 'inspector',
    tier: 'multimodal',
    allowed_runtimes: ['workspace-cli'],
    allowed_skills: ['aisaaskit-project-walkthrough', 'aisaaskit-ui-craft', 'aisaaskit-seo-geo', 'aisaaskit-game-release'],
    tool_permissions: ['browser.playwright', 'project.qa.walkthrough'],
    required_modalities: ['text', 'vision'],
    read_only: true,
    requires_independence: false,
  },
  reviewer: {
    role_id: 'reviewer',
    tier: 'judge',
    allowed_runtimes: ['workspace-cli', 'stateless-api'],
    allowed_skills: ['aisaaskit-loop-sdk', 'aisaaskit-seo-geo', 'aisaaskit-dev'],
    tool_permissions: ['workspace.read', 'diff.read'],
    required_modalities: ['text'],
    read_only: true,
    requires_independence: true,
  },
  validator: {
    role_id: 'validator',
    tier: 'judge',
    allowed_runtimes: ['workspace-cli', 'stateless-api'],
    allowed_skills: [
      'aisaaskit-project-walkthrough',
      'aisaaskit-loop-qa',
      'aisaaskit-loop-sdk',
      'aisaaskit-platform-evolve',
    ],
    tool_permissions: ['project.qa.walkthrough', 'ops.patrol.eval.run'],
    required_modalities: ['text'],
    read_only: true,
    requires_independence: true,
  },
  evaluator: {
    role_id: 'evaluator',
    tier: 'judge',
    allowed_runtimes: ['workspace-cli', 'stateless-api'],
    allowed_skills: ['aisaaskit-platform-evolve', 'aisaaskit-loop-growth', 'aisaaskit-ml-loop'],
    tool_permissions: ['ops.patrol.eval.run', 'ops.patrol.eval.compare'],
    required_modalities: ['text'],
    read_only: true,
    requires_independence: true,
  },
}

export const ModelProfileSchema = z.object({
  model_profile_id: z.string().min(1),
  provider: z.string().min(1),
  model_family: z.string().min(1),
  model_version: z.string().min(1),
  reasoning_tier: z.enum(['fast', 'standard', 'strong']).default('standard'),
  modalities: z.array(z.string()).default(['text']),
  supports_tools: z.boolean().default(true),
  price_per_1m_in: z.number().nonnegative().default(0),
  price_per_1m_out: z.number().nonnegative().default(0),
})
export type ModelProfile = z.infer<typeof ModelProfileSchema>

export interface ModelReceipt {
  requested_model: string
  actual_model: string | null
  receipt_status: 'verified' | 'unverified'
}

export function verifyModelReceipt(
  requestedModel: string,
  upstreamReceiptModel?: string | null,
): ModelReceipt {
  const trimmed = upstreamReceiptModel?.trim()
  if (!trimmed) {
    return {
      requested_model: requestedModel,
      actual_model: null,
      receipt_status: 'unverified',
    }
  }
  return {
    requested_model: requestedModel,
    actual_model: trimmed,
    receipt_status: 'verified',
  }
}

/**
 * Extracts the canonical vendor model family ('gemini' | 'claude' | 'openai' | 'deepseek' | 'qwen' | 'glm' | 'minimax' | ...)
 * from a model_profile_id, model name, or provider hint so two profiles from the same vendor
 * (e.g. `gemini-4-neon-medium` vs `gemini-4-neon-high`) are NEVER treated as cross-family independent.
 */
export function extractVendorModelFamily(
  rawModelOrProfile?: string | null,
  providerHint?: string | null,
): string {
  const combined = `${providerHint ?? ''} ${rawModelOrProfile ?? ''}`.trim().toLowerCase()
  if (!combined) return 'unknown'
  if (/(gemini|antigravity|(?:^|[^a-z0-9])agy(?:$|[^a-z0-9])|neon|carbon|helium|hydrogen|gemma|google)/i.test(combined)) {
    return 'gemini'
  }
  if (/(claude|anthropic|sonnet|opus|haiku)/i.test(combined)) {
    return 'claude'
  }
  if (/(openai|codex|(?:^|[^a-z0-9])gpt[-_0-9o]|(?:^|[^a-z0-9])o[134](?:$|[-_a-z0-9])|chatgpt)/i.test(combined)) {
    return 'openai'
  }
  if (/deepseek/i.test(combined)) {
    return 'deepseek'
  }
  if (/qwen/i.test(combined)) {
    return 'qwen'
  }
  if (/(?:^|[^a-z0-9])glm|zhipu/i.test(combined)) {
    return 'glm'
  }
  if (/minimax/i.test(combined)) {
    return 'minimax'
  }
  if (/llama|meta/i.test(combined)) {
    return 'meta'
  }
  if (/mistral/i.test(combined)) {
    return 'mistral'
  }
  const cleanRaw = (rawModelOrProfile ?? '').trim().toLowerCase()
  return cleanRaw || 'unknown'
}

export const RunnerSchema = z.object({
  runner_id: z.string().min(1),
  host: z.string().min(1).default('localhost'),
  runtime: RuntimeKindSchema.default('workspace-cli'),
  worktree_root: z.string().optional(),
  playwright_capacity: z.number().int().nonnegative().default(2),
  max_parallel: z.number().int().positive().default(4),
})
export type Runner = z.infer<typeof RunnerSchema>

export const QuotaGroupSchema = z.object({
  quota_group_id: z.string().min(1),
  max_parallel: z.number().int().positive(),
  active_parallel: z.number().int().nonnegative().default(0),
  rpm_limit: z.number().int().positive().nullable().optional(),
  tpm_limit: z.number().int().positive().nullable().optional(),
  budget_usd: z.number().positive().nullable().optional(),
  spent_usd: z.number().nonnegative().default(0),
  cooldown_until: z.string().datetime().nullable().optional(),
})
export type QuotaGroup = z.infer<typeof QuotaGroupSchema>

export const AgentInstanceInputSchema = z.object({
  agent_id: z.string().min(1),
  runner_id: z.string().min(1),
  model_profile_id: z.string().min(1),
  roles: z.array(StandardRoleIdSchema).min(1),
  quota_group_id: z.string().min(1),
  slots: z.number().int().positive().default(1),
  credential_ref: z.string().min(1).default('env:DEFAULT_CREDENTIAL'),
  runtime: RuntimeKindSchema.default('workspace-cli'),
  tags: z.array(z.string()).default([]),
  allowed_envs: z.array(TargetEnvSchema).default(['local', 'sandbox', 'production']),
})
export type AgentInstanceInput = z.infer<typeof AgentInstanceInputSchema>

export type InstanceBusyness = 'idle' | 'busy' | 'full'

export interface AgentInstanceRecord extends AgentInstanceInput {
  status: AgentInstanceStatus
  active_leases: number
  busyness: InstanceBusyness
  revision: number
  config_digest: string
  pending_config: AgentInstanceInput | null
  last_probe_at: string | null
}

export interface PoolFilter {
  pool_id: string
  role_id: StandardRoleId
  env?: TargetEnv
  required_modalities?: string[]
  required_tags?: string[]
  only_online?: boolean
}

export interface PoolView {
  pool_id: string
  role_id: StandardRoleId
  candidates: AgentInstanceRecord[]
  total_physical_free_slots: number
}

export type LocalLockKind = 'slot' | 'worktree' | 'port'

export interface ResourceLockView {
  scope: 'local_physical' | 'remote_global'
  lock_key: string
  kind: LocalLockKind | GlobalLockKind
  holder: string
  fencing_token: number
  expires_at: string
}

export const RegistryConfigFileSchema = z.object({
  runner_id: z.string().min(1),
  host: z.string().min(1).optional(),
  runtime: RuntimeKindSchema.optional(),
  worktree_root: z.string().optional(),
  playwright_capacity: z.number().int().nonnegative().optional(),
  max_parallel: z.number().int().positive().default(4),
  model_profiles: z.record(ModelProfileSchema.omit({ model_profile_id: true })).optional(),
  quota_groups: z.record(
    z.object({
      max_parallel: z.number().int().positive(),
      rpm_limit: z.number().int().positive().optional(),
      tpm_limit: z.number().int().positive().optional(),
      budget_usd: z.number().positive().optional(),
    }),
  ),
  instances: z.array(
    z.object({
      agent_id: z.string().min(1),
      runtime: RuntimeKindSchema.default('workspace-cli'),
      model_profile_id: z.string().min(1),
      roles: z.array(StandardRoleIdSchema).min(1),
      quota_group_id: z.string().min(1),
      slots: z.number().int().positive().default(1),
      credential_ref: z.string().min(1).optional(),
      tags: z.array(z.string()).optional(),
      allowed_envs: z.array(TargetEnvSchema).optional(),
    }),
  ),
})
export type RegistryConfigFile = z.infer<typeof RegistryConfigFileSchema>

export interface RegistrationAction {
  agent_id: string
  action: 'created' | 'unchanged' | 'updated' | 'draining_for_update'
  config_digest: string
}

export function computeBusyness(activeLeases: number, slots: number): InstanceBusyness {
  if (activeLeases <= 0) return 'idle'
  if (activeLeases >= slots) return 'full'
  return 'busy'
}

function assertSafeCredentialRef(ref: string): void {
  // Reject obvious plaintext API keys / secrets across providers
  if (
    /^(sk-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[a-zA-Z0-9_]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)/.test(
      ref,
    ) ||
    /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(ref)
  ) {
    throw new Error('credential_ref must be an opaque reference, never a plaintext secret')
  }
}

export function normalizeRegistryConfigInput(rawInput: unknown): unknown {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return rawInput
  }
  const raw = rawInput as Record<string, unknown>
  const runnerId = typeof raw.runner_id === 'string' && raw.runner_id.trim() ? raw.runner_id.trim() : undefined
  const topMaxParallel =
    Number.isFinite(Number(raw.max_parallel)) && Number(raw.max_parallel) > 0
      ? Math.trunc(Number(raw.max_parallel))
      : 4

  // Normalize quota_groups: support record, array, or top-level quota_group_id
  let normalizedQuotaGroups: Record<string, Record<string, unknown>> | undefined
  if (Array.isArray(raw.quota_groups)) {
    normalizedQuotaGroups = {}
    for (const item of raw.quota_groups) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const q = item as Record<string, unknown>
      const id = String(q.quota_group_id ?? q.id ?? '').trim()
      if (!id) continue
      const budget = q.budget_usd ?? q.daily_budget_usd
      normalizedQuotaGroups[id] = {
        max_parallel:
          Number.isFinite(Number(q.max_parallel)) && Number(q.max_parallel) > 0
            ? Math.trunc(Number(q.max_parallel))
            : topMaxParallel,
        ...(q.rpm_limit !== undefined && q.rpm_limit !== null ? { rpm_limit: Number(q.rpm_limit) } : {}),
        ...(q.tpm_limit !== undefined && q.tpm_limit !== null ? { tpm_limit: Number(q.tpm_limit) } : {}),
        ...(budget !== undefined && budget !== null && Number(budget) > 0
          ? { budget_usd: Number(budget) }
          : {}),
      }
    }
  } else if (raw.quota_groups && typeof raw.quota_groups === 'object') {
    normalizedQuotaGroups = {}
    for (const [k, item] of Object.entries(raw.quota_groups as Record<string, unknown>)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const q = item as Record<string, unknown>
      const budget = q.budget_usd ?? q.daily_budget_usd
      normalizedQuotaGroups[k] = {
        ...q,
        ...(budget !== undefined && budget !== null && q.budget_usd === undefined
          ? { budget_usd: Number(budget) }
          : {}),
      }
    }
  } else if (typeof raw.quota_group_id === 'string' && raw.quota_group_id.trim()) {
    const budget = raw.budget_usd ?? raw.daily_budget_usd
    normalizedQuotaGroups = {
      [raw.quota_group_id.trim()]: {
        max_parallel: topMaxParallel,
        ...(budget !== undefined && budget !== null && Number(budget) > 0
          ? { budget_usd: Number(budget) }
          : {}),
      },
    }
  }

  const defaultQuotaGroupId =
    (typeof raw.quota_group_id === 'string' && raw.quota_group_id.trim()) ||
    (normalizedQuotaGroups ? Object.keys(normalizedQuotaGroups)[0] : undefined)

  // Normalize model_profiles: support record or array ([{ model_profile_id, cli_args, tier, ... }])
  let normalizedModelProfiles: Record<string, Record<string, unknown>> | undefined
  const mapTier = (t: unknown): 'fast' | 'standard' | 'strong' => {
    if (t === 'fast') return 'fast'
    if (t === 'strong' || t === 'coding' || t === 'flagship') return 'strong'
    return 'standard'
  }
  if (Array.isArray(raw.model_profiles)) {
    normalizedModelProfiles = {}
    for (const item of raw.model_profiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const mp = item as Record<string, unknown>
      const id = String(mp.model_profile_id ?? mp.id ?? '').trim()
      if (!id) continue
      const isMultimodal = mp.tier === 'multimodal'
      const rawProvider = String(mp.provider ?? mp.vendor ?? 'cli')
      const rawModelRef = String(mp.model_family ?? mp.model_version ?? mp.model ?? id)
      normalizedModelProfiles[id] = {
        provider: rawProvider,
        model_family: extractVendorModelFamily(rawModelRef, rawProvider),
        model_version: String(mp.model_version ?? mp.model ?? 'latest'),
        reasoning_tier: mapTier(mp.reasoning_tier ?? mp.tier),
        modalities: Array.isArray(mp.modalities)
          ? mp.modalities
          : isMultimodal
            ? ['text', 'vision']
            : ['text'],
        supports_tools: mp.supports_tools !== false,
        price_per_1m_in: Number(mp.price_per_1m_in ?? 0),
        price_per_1m_out: Number(mp.price_per_1m_out ?? 0),
      }
    }
  } else if (raw.model_profiles && typeof raw.model_profiles === 'object') {
    normalizedModelProfiles = raw.model_profiles as Record<string, Record<string, unknown>>
  }

  // Normalize instances vs agents array
  const rawInstances = Array.isArray(raw.instances)
    ? raw.instances
    : Array.isArray(raw.agents)
      ? raw.agents
      : undefined
  const normalizedInstances = Array.isArray(rawInstances)
    ? rawInstances.map((inst) => {
        if (!inst || typeof inst !== 'object' || Array.isArray(inst)) return inst
        const rec = inst as Record<string, unknown>
        const tags = Array.isArray(rec.tags) ? [...rec.tags.map(String)] : []
        if (typeof rec.binary === 'string' && rec.binary.trim()) {
          tags.push(`binary:${rec.binary.trim()}`)
        }
        if (typeof rec.model_family === 'string' && rec.model_family.trim()) {
          tags.push(`family:${extractVendorModelFamily(rec.model_family.trim())}`)
        }
        return {
          ...rec,
          quota_group_id: rec.quota_group_id ?? defaultQuotaGroupId,
          ...(tags.length > 0 ? { tags: [...new Set(tags)] } : {}),
        }
      })
    : raw.instances

  return {
    ...raw,
    ...(runnerId ? { runner_id: runnerId } : {}),
    ...(normalizedQuotaGroups ? { quota_groups: normalizedQuotaGroups } : {}),
    ...(normalizedModelProfiles ? { model_profiles: normalizedModelProfiles } : {}),
    ...(normalizedInstances !== undefined ? { instances: normalizedInstances } : {}),
  }
}

export function computeInstanceConfigDigest(input: AgentInstanceInput): string {
  const canonical = JSON.stringify({
    agent_id: input.agent_id,
    runner_id: input.runner_id,
    model_profile_id: input.model_profile_id,
    roles: [...input.roles].sort(),
    quota_group_id: input.quota_group_id,
    slots: input.slots,
    credential_ref: input.credential_ref,
    runtime: input.runtime,
    tags: [...input.tags].sort(),
    allowed_envs: [...input.allowed_envs].sort(),
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

export class AgentRegistry {
  constructor(private readonly store: OrchestratorStore) {}

  public upsertRunner(input: Runner): Runner {
    const runner = RunnerSchema.parse(input)
    const now = new Date().toISOString()
    this.store.db
      .prepare(
        `INSERT INTO runners (runner_id, host, runtime, worktree_root, playwright_capacity, max_parallel, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(runner_id) DO UPDATE SET
           host = excluded.host,
           runtime = excluded.runtime,
           worktree_root = excluded.worktree_root,
           playwright_capacity = excluded.playwright_capacity,
           max_parallel = excluded.max_parallel,
           updated_at = excluded.updated_at`,
      )
      .run(
        runner.runner_id,
        runner.host,
        runner.runtime,
        runner.worktree_root ?? null,
        runner.playwright_capacity,
        runner.max_parallel,
        now,
        now,
      )
    return runner
  }

  public getRunner(runnerId: string): Runner | null {
    const row = this.store.db
      .prepare(`SELECT * FROM runners WHERE runner_id = ?`)
      .get(runnerId) as Record<string, unknown> | undefined
    if (!row) return null
    return RunnerSchema.parse({
      runner_id: row.runner_id,
      host: row.host,
      runtime: row.runtime,
      worktree_root: row.worktree_root ?? undefined,
      playwright_capacity: row.playwright_capacity,
      max_parallel: row.max_parallel,
    })
  }

  public upsertModelProfile(input: ModelProfile): ModelProfile {
    const profile = ModelProfileSchema.parse(input)
    this.store.db
      .prepare(
        `INSERT INTO model_profiles (
          model_profile_id, provider, model_family, model_version,
          reasoning_tier, modalities_json, supports_tools, price_per_1m_in, price_per_1m_out
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(model_profile_id) DO UPDATE SET
          provider = excluded.provider,
          model_family = excluded.model_family,
          model_version = excluded.model_version,
          reasoning_tier = excluded.reasoning_tier,
          modalities_json = excluded.modalities_json,
          supports_tools = excluded.supports_tools,
          price_per_1m_in = excluded.price_per_1m_in,
          price_per_1m_out = excluded.price_per_1m_out`,
      )
      .run(
        profile.model_profile_id,
        profile.provider,
        profile.model_family,
        profile.model_version,
        profile.reasoning_tier,
        JSON.stringify(profile.modalities),
        profile.supports_tools ? 1 : 0,
        profile.price_per_1m_in,
        profile.price_per_1m_out,
      )
    return profile
  }

  public getModelProfile(modelProfileId: string): ModelProfile | null {
    const row = this.store.db
      .prepare(`SELECT * FROM model_profiles WHERE model_profile_id = ?`)
      .get(modelProfileId) as Record<string, unknown> | undefined
    if (!row) return null
    return ModelProfileSchema.parse({
      model_profile_id: row.model_profile_id,
      provider: row.provider,
      model_family: row.model_family,
      model_version: row.model_version,
      reasoning_tier: row.reasoning_tier,
      modalities: JSON.parse(String(row.modalities_json)),
      supports_tools: Boolean(row.supports_tools),
      price_per_1m_in: Number(row.price_per_1m_in),
      price_per_1m_out: Number(row.price_per_1m_out),
    })
  }

  public upsertQuotaGroup(input: Omit<QuotaGroup, 'active_parallel' | 'spent_usd'> & {
    active_parallel?: number
    spent_usd?: number
  }): QuotaGroup {
    const group = QuotaGroupSchema.parse({
      ...input,
      active_parallel: input.active_parallel ?? 0,
      spent_usd: input.spent_usd ?? 0,
    })
    this.store.db
      .prepare(
        `INSERT INTO quota_groups (
          quota_group_id, max_parallel, active_parallel, rpm_limit, tpm_limit, budget_usd, spent_usd, cooldown_until
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(quota_group_id) DO UPDATE SET
          max_parallel = excluded.max_parallel,
          rpm_limit = excluded.rpm_limit,
          tpm_limit = excluded.tpm_limit,
          budget_usd = excluded.budget_usd`,
      )
      .run(
        group.quota_group_id,
        group.max_parallel,
        group.active_parallel,
        group.rpm_limit ?? null,
        group.tpm_limit ?? null,
        group.budget_usd ?? null,
        group.spent_usd,
        group.cooldown_until ?? null,
      )
    return this.getQuotaGroup(group.quota_group_id)!
  }

  public getQuotaGroup(quotaGroupId: string): QuotaGroup | null {
    const row = this.store.db
      .prepare(`SELECT * FROM quota_groups WHERE quota_group_id = ?`)
      .get(quotaGroupId) as Record<string, unknown> | undefined
    if (!row) return null
    return QuotaGroupSchema.parse({
      quota_group_id: row.quota_group_id,
      max_parallel: Number(row.max_parallel),
      active_parallel: Number(row.active_parallel),
      rpm_limit: row.rpm_limit === null ? null : Number(row.rpm_limit),
      tpm_limit: row.tpm_limit === null ? null : Number(row.tpm_limit),
      budget_usd: row.budget_usd === null ? null : Number(row.budget_usd),
      spent_usd: Number(row.spent_usd),
      cooldown_until: row.cooldown_until ? String(row.cooldown_until) : null,
    })
  }

  public listQuotaGroups(): QuotaGroup[] {
    const rows = this.store.db
      .prepare(`SELECT quota_group_id FROM quota_groups ORDER BY quota_group_id ASC`)
      .all() as { quota_group_id: string }[]
    return rows.map((r) => this.getQuotaGroup(r.quota_group_id)!)
  }

  public triggerQuotaGroupCooldown(
    quotaGroupId: string,
    cooldownMs: number,
    actorId = 'scheduler',
    now = new Date(),
  ): { quota_group_id: string; cooldown_until: string; affected_agents: string[] } {
    const until = new Date(now.getTime() + cooldownMs).toISOString()
    return this.store.runInImmediateTransaction(() => {
      const group = this.getQuotaGroup(quotaGroupId)
      if (!group) {
        throw new Error(`Unknown quota group: ${quotaGroupId}`)
      }
      this.store.db
        .prepare(`UPDATE quota_groups SET cooldown_until = ? WHERE quota_group_id = ?`)
        .run(until, quotaGroupId)

      const agents = this.listInstances().filter(
        (a) => a.quota_group_id === quotaGroupId && a.status === 'online',
      )
      const affected: string[] = []
      for (const agent of agents) {
        const nextRev = agent.revision + 1
        this.store.db
          .prepare(
            `UPDATE agent_instances SET status = 'cooldown', revision = ?, updated_at = ? WHERE agent_id = ?`,
          )
          .run(nextRev, now.toISOString(), agent.agent_id)
        this.store.appendStateEvent({
          aggregate_type: 'agent',
          aggregate_id: agent.agent_id,
          revision: nextRev,
          from_state: agent.status,
          to_state: 'cooldown',
          fencing_token: 0,
          reason_code: 'quota_group_429_cooldown',
          actor_id: actorId,
          occurred_at: now.toISOString(),
        })
        affected.push(agent.agent_id)
      }
      return { quota_group_id: quotaGroupId, cooldown_until: until, affected_agents: affected }
    })
  }

  public expireCooldowns(now = new Date(), actorId = 'scheduler'): string[] {
    const nowIso = now.toISOString()
    return this.store.runInImmediateTransaction(() => {
      const expired = this.store.db
        .prepare(
          `SELECT quota_group_id FROM quota_groups WHERE cooldown_until IS NOT NULL AND cooldown_until <= ?`,
        )
        .all(nowIso) as { quota_group_id: string }[]
      const recoveredAgents: string[] = []
      for (const g of expired) {
        this.store.db
          .prepare(`UPDATE quota_groups SET cooldown_until = NULL WHERE quota_group_id = ?`)
          .run(g.quota_group_id)
        const agents = this.listInstances().filter(
          (a) => a.quota_group_id === g.quota_group_id && a.status === 'cooldown',
        )
        for (const agent of agents) {
          const nextRev = agent.revision + 1
          this.store.db
            .prepare(
              `UPDATE agent_instances SET status = 'online', revision = ?, updated_at = ? WHERE agent_id = ?`,
            )
            .run(nextRev, nowIso, agent.agent_id)
          this.store.appendStateEvent({
            aggregate_type: 'agent',
            aggregate_id: agent.agent_id,
            revision: nextRev,
            from_state: 'cooldown',
            to_state: 'online',
            fencing_token: 0,
            reason_code: 'cooldown_expired',
            actor_id: actorId,
            occurred_at: nowIso,
          })
          recoveredAgents.push(agent.agent_id)
        }
      }
      return recoveredAgents
    })
  }

  public registerInstance(
    input: AgentInstanceInput,
    options?: { dryRun?: boolean; actorId?: string },
  ): RegistrationAction {
    const parsed = AgentInstanceInputSchema.parse(input)
    assertSafeCredentialRef(parsed.credential_ref)
    const digest = computeInstanceConfigDigest(parsed)
    const actorId = options?.actorId ?? 'registry'
    const now = new Date().toISOString()

    return this.store.runInImmediateTransaction(() => {
      const existing = this.getInstance(parsed.agent_id)
      if (!existing) {
        if (options?.dryRun) {
          return { agent_id: parsed.agent_id, action: 'created', config_digest: digest }
        }
        this.store.db
          .prepare(
            `INSERT INTO agent_instances (
              agent_id, runner_id, model_profile_id, roles_json, quota_group_id,
              slots, active_leases, credential_ref, runtime, tags_json, allowed_envs_json,
              status, revision, config_digest, pending_config_json, last_probe_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'registered', 1, ?, NULL, NULL, ?, ?)`,
          )
          .run(
            parsed.agent_id,
            parsed.runner_id,
            parsed.model_profile_id,
            JSON.stringify(parsed.roles),
            parsed.quota_group_id,
            parsed.slots,
            parsed.credential_ref,
            parsed.runtime,
            JSON.stringify(parsed.tags),
            JSON.stringify(parsed.allowed_envs),
            digest,
            now,
            now,
          )
        this.store.appendStateEvent({
          aggregate_type: 'agent',
          aggregate_id: parsed.agent_id,
          revision: 1,
          from_state: 'none',
          to_state: 'registered',
          fencing_token: 0,
          reason_code: 'agent_registered',
          actor_id: actorId,
          occurred_at: now,
        })
        return { agent_id: parsed.agent_id, action: 'created', config_digest: digest }
      }

      if (existing.config_digest === digest) {
        return { agent_id: parsed.agent_id, action: 'unchanged', config_digest: digest }
      }

      // Config changed while leases active: graceful drain first
      if (existing.active_leases > 0) {
        if (options?.dryRun) {
          return { agent_id: parsed.agent_id, action: 'draining_for_update', config_digest: digest }
        }
        const nextRev = existing.revision + 1
        this.store.db
          .prepare(
            `UPDATE agent_instances
             SET status = 'draining', revision = ?, pending_config_json = ?, updated_at = ?
             WHERE agent_id = ?`,
          )
          .run(nextRev, JSON.stringify(parsed), now, parsed.agent_id)
        this.store.appendStateEvent({
          aggregate_type: 'agent',
          aggregate_id: parsed.agent_id,
          revision: nextRev,
          from_state: existing.status,
          to_state: 'draining',
          fencing_token: 0,
          reason_code: 'config_changed_graceful_drain',
          actor_id: actorId,
          occurred_at: now,
        })
        return { agent_id: parsed.agent_id, action: 'draining_for_update', config_digest: digest }
      }

      if (options?.dryRun) {
        return { agent_id: parsed.agent_id, action: 'updated', config_digest: digest }
      }
      const nextRev = existing.revision + 1
      this.store.db
        .prepare(
          `UPDATE agent_instances
           SET runner_id = ?, model_profile_id = ?, roles_json = ?, quota_group_id = ?,
               slots = ?, credential_ref = ?, runtime = ?, tags_json = ?, allowed_envs_json = ?,
               config_digest = ?, pending_config_json = NULL, revision = ?, updated_at = ?
           WHERE agent_id = ?`,
        )
        .run(
          parsed.runner_id,
          parsed.model_profile_id,
          JSON.stringify(parsed.roles),
          parsed.quota_group_id,
          parsed.slots,
          parsed.credential_ref,
          parsed.runtime,
          JSON.stringify(parsed.tags),
          JSON.stringify(parsed.allowed_envs),
          digest,
          nextRev,
          now,
          parsed.agent_id,
        )
      return { agent_id: parsed.agent_id, action: 'updated', config_digest: digest }
    })
  }

  public registerFromYamlOrJson(
    content: string | Record<string, unknown>,
    options?: { dryRun?: boolean; actorId?: string },
  ): { runner_id: string; dry_run: boolean; actions: RegistrationAction[] } {
    const raw = typeof content === 'string' ? parseYaml(content) : content
    const cfg = RegistryConfigFileSchema.parse(normalizeRegistryConfigInput(raw))
    for (const inst of cfg.instances) {
      if (!(inst.quota_group_id in cfg.quota_groups)) {
        throw new Error(
          `Agent '${inst.agent_id}' references unknown quota_group_id '${inst.quota_group_id}'`,
        )
      }
    }
    const dryRun = options?.dryRun ?? false

    return this.store.runInImmediateTransaction(() => {
      if (!dryRun) {
        this.upsertRunner({
          runner_id: cfg.runner_id,
          host: cfg.host ?? 'localhost',
          runtime: cfg.runtime ?? 'workspace-cli',
          worktree_root: cfg.worktree_root,
          playwright_capacity: cfg.playwright_capacity ?? 2,
          max_parallel: cfg.max_parallel,
        })

        if (cfg.model_profiles) {
          for (const [id, mp] of Object.entries(cfg.model_profiles)) {
            this.upsertModelProfile({ model_profile_id: id, ...mp })
          }
        }

        for (const [qgId, qg] of Object.entries(cfg.quota_groups)) {
          this.upsertQuotaGroup({
            quota_group_id: qgId,
            max_parallel: qg.max_parallel,
            rpm_limit: qg.rpm_limit,
            tpm_limit: qg.tpm_limit,
            budget_usd: qg.budget_usd,
          })
        }
      }

      const actions: RegistrationAction[] = []
      for (const inst of cfg.instances) {
        if (!dryRun && !this.getModelProfile(inst.model_profile_id)) {
          const isVision = inst.roles.includes('inspector')
          const vendorFamily = extractVendorModelFamily(inst.model_profile_id)
          this.upsertModelProfile({
            model_profile_id: inst.model_profile_id,
            provider: vendorFamily !== 'unknown' ? vendorFamily : 'default',
            model_family: vendorFamily,
            model_version: 'latest',
            reasoning_tier:
              inst.roles.includes('planner') || inst.roles.includes('reviewer')
                ? 'strong'
                : inst.roles.includes('triage')
                  ? 'fast'
                  : 'standard',
            modalities: isVision ? ['text', 'vision'] : ['text'],
            supports_tools: true,
            price_per_1m_in: 1,
            price_per_1m_out: 3,
          })
        }

        const action = this.registerInstance(
          {
            agent_id: inst.agent_id,
            runner_id: cfg.runner_id,
            model_profile_id: inst.model_profile_id,
            roles: inst.roles,
            quota_group_id: inst.quota_group_id,
            slots: inst.slots,
            credential_ref: inst.credential_ref ?? `env:${inst.quota_group_id.toUpperCase()}_KEY`,
            runtime: inst.runtime,
            tags: inst.tags ?? [],
            allowed_envs: inst.allowed_envs ?? ['local', 'sandbox', 'production'],
          },
          { dryRun, actorId: options?.actorId },
        )
        actions.push(action)
      }

      return { runner_id: cfg.runner_id, dry_run: dryRun, actions }
    })
  }

  public probeAgent(
    agentId: string,
    probeFn: (agent: AgentInstanceRecord) => { healthy: boolean; degraded?: boolean; reason?: string } = () => ({
      healthy: true,
    }),
    actorId = 'health-prober',
  ): AgentInstanceRecord {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const agent = this.getInstance(agentId)
      if (!agent) {
        throw new Error(`Agent not found: ${agentId}`)
      }
      if (!['registered', 'offline', 'degraded', 'disabled'].includes(agent.status)) {
        throw new Error(`Cannot probe agent in status '${agent.status}'`)
      }

      // Step 1: transition to probing
      const probingRev = agent.revision + 1
      this.store.db
        .prepare(
          `UPDATE agent_instances SET status = 'probing', revision = ?, updated_at = ? WHERE agent_id = ?`,
        )
        .run(probingRev, now, agentId)
      this.store.appendStateEvent({
        aggregate_type: 'agent',
        aggregate_id: agentId,
        revision: probingRev,
        from_state: agent.status,
        to_state: 'probing',
        fencing_token: 0,
        reason_code: 'probe_started',
        actor_id: actorId,
        occurred_at: now,
      })

      // Step 2: evaluate probe -> online / degraded / offline
      const result = probeFn({ ...agent, status: 'probing', revision: probingRev })
      const finalStatus: AgentInstanceStatus = !result.healthy
        ? 'offline'
        : result.degraded
          ? 'degraded'
          : 'online'
      const finalRev = probingRev + 1
      this.store.db
        .prepare(
          `UPDATE agent_instances SET status = ?, revision = ?, last_probe_at = ?, updated_at = ? WHERE agent_id = ?`,
        )
        .run(finalStatus, finalRev, now, now, agentId)
      this.store.appendStateEvent({
        aggregate_type: 'agent',
        aggregate_id: agentId,
        revision: finalRev,
        from_state: 'probing',
        to_state: finalStatus,
        fencing_token: 0,
        reason_code: result.reason ?? (result.healthy ? 'probe_passed' : 'probe_failed'),
        actor_id: actorId,
        occurred_at: now,
      })

      return this.getInstance(agentId)!
    })
  }

  public drainAgent(agentId: string, actorId = 'operator'): AgentInstanceRecord {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const agent = this.getInstance(agentId)
      if (!agent) {
        throw new Error(`Agent not found: ${agentId}`)
      }
      if (!['online', 'cooldown', 'degraded'].includes(agent.status)) {
        throw new Error(`Cannot drain agent in status '${agent.status}'`)
      }
      const nextRev = agent.revision + 1
      this.store.db
        .prepare(
          `UPDATE agent_instances SET status = 'draining', revision = ?, updated_at = ? WHERE agent_id = ?`,
        )
        .run(nextRev, now, agentId)
      this.store.appendStateEvent({
        aggregate_type: 'agent',
        aggregate_id: agentId,
        revision: nextRev,
        from_state: agent.status,
        to_state: 'draining',
        fencing_token: 0,
        reason_code: 'graceful_drain_requested',
        actor_id: actorId,
        occurred_at: now,
      })

      // If zero active leases, immediately complete drain -> disabled
      if (agent.active_leases === 0) {
        return this.completeDrainIfIdle(agentId, actorId)
      }
      return this.getInstance(agentId)!
    })
  }

  public completeDrainIfIdle(agentId: string, actorId = 'scheduler'): AgentInstanceRecord {
    const now = new Date().toISOString()
    return this.store.runInImmediateTransaction(() => {
      const agent = this.getInstance(agentId)
      if (!agent) throw new Error(`Agent not found: ${agentId}`)
      if (agent.status !== 'draining' || agent.active_leases > 0) {
        return agent
      }
      const nextRev = agent.revision + 1
      if (agent.pending_config) {
        const pending = agent.pending_config
        const nextDigest = computeInstanceConfigDigest(pending)
        this.store.db
          .prepare(
            `UPDATE agent_instances
             SET runner_id = ?, model_profile_id = ?, roles_json = ?, quota_group_id = ?,
                 slots = ?, credential_ref = ?, runtime = ?, tags_json = ?, allowed_envs_json = ?,
                 config_digest = ?, pending_config_json = NULL,
                 status = 'disabled', revision = ?, updated_at = ?
             WHERE agent_id = ?`,
          )
          .run(
            pending.runner_id,
            pending.model_profile_id,
            JSON.stringify(pending.roles),
            pending.quota_group_id,
            pending.slots,
            pending.credential_ref,
            pending.runtime,
            JSON.stringify(pending.tags),
            JSON.stringify(pending.allowed_envs),
            nextDigest,
            nextRev,
            now,
            agentId,
          )
      } else {
        this.store.db
          .prepare(
            `UPDATE agent_instances SET status = 'disabled', revision = ?, updated_at = ? WHERE agent_id = ?`,
          )
          .run(nextRev, now, agentId)
      }
      this.store.appendStateEvent({
        aggregate_type: 'agent',
        aggregate_id: agentId,
        revision: nextRev,
        from_state: 'draining',
        to_state: 'disabled',
        fencing_token: 0,
        reason_code: 'drain_completed',
        actor_id: actorId,
        occurred_at: now,
      })
      return this.getInstance(agentId)!
    })
  }

  public enableAgent(agentId: string, actorId = 'operator'): AgentInstanceRecord {
    const agent = this.getInstance(agentId)
    if (!agent) throw new Error(`Agent not found: ${agentId}`)
    if (agent.status === 'online') return agent
    // Must pass health probe before going online
    return this.probeAgent(agentId, () => ({ healthy: true, reason: 'enabled_and_probed' }), actorId)
  }

  public getInstance(agentId: string): AgentInstanceRecord | null {
    const row = this.store.db
      .prepare(`SELECT * FROM agent_instances WHERE agent_id = ?`)
      .get(agentId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.hydrateInstance(row)
  }

  public listInstances(): AgentInstanceRecord[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM agent_instances ORDER BY agent_id ASC`)
      .all() as Record<string, unknown>[]
    return rows.map((r) => this.hydrateInstance(r))
  }

  public queryPool(filter: PoolFilter): PoolView {
    const all = this.listInstances()
    const seen = new Set<string>()
    const candidates: AgentInstanceRecord[] = []
    let freeSlots = 0

    for (const inst of all) {
      if (!inst.roles.includes(filter.role_id)) continue
      if (filter.only_online && inst.status !== 'online') continue
      if (filter.env && !inst.allowed_envs.includes(filter.env)) continue
      if (filter.required_tags && !filter.required_tags.every((t) => inst.tags.includes(t))) {
        continue
      }
      if (filter.required_modalities && filter.required_modalities.length > 0) {
        const profile = this.getModelProfile(inst.model_profile_id)
        if (!profile || !filter.required_modalities.every((m) => profile.modalities.includes(m))) {
          continue
        }
      }
      candidates.push(inst)
      if (!seen.has(inst.agent_id) && inst.status === 'online') {
        seen.add(inst.agent_id)
        freeSlots += Math.max(0, inst.slots - inst.active_leases)
      }
    }

    return {
      pool_id: filter.pool_id,
      role_id: filter.role_id,
      candidates,
      total_physical_free_slots: freeSlots,
    }
  }

  private hydrateInstance(row: Record<string, unknown>): AgentInstanceRecord {
    const slots = Number(row.slots)
    const activeLeases = Number(row.active_leases)
    return {
      agent_id: String(row.agent_id),
      runner_id: String(row.runner_id),
      model_profile_id: String(row.model_profile_id),
      roles: JSON.parse(String(row.roles_json)),
      quota_group_id: String(row.quota_group_id),
      slots,
      active_leases: activeLeases,
      busyness: computeBusyness(activeLeases, slots),
      credential_ref: String(row.credential_ref),
      runtime: RuntimeKindSchema.parse(row.runtime),
      tags: JSON.parse(String(row.tags_json)),
      allowed_envs: JSON.parse(String(row.allowed_envs_json)),
      status: AgentInstanceStatusSchema.parse(row.status),
      revision: Number(row.revision),
      config_digest: String(row.config_digest),
      pending_config: row.pending_config_json
        ? AgentInstanceInputSchema.parse(JSON.parse(String(row.pending_config_json)))
        : null,
      last_probe_at: row.last_probe_at ? String(row.last_probe_at) : null,
    }
  }
}
