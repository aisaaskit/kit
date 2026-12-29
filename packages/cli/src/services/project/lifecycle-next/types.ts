import type { DeployPlanReadiness } from '../deploy/index.js'
import type { VerificationScope } from '../qa-billing.js'

export type LifecycleStageId =
  | 'PLATFORM_MONOREPO'
  | 'S0_DISCOVERY'
  | 'S1_INIT'
  | 'S2_BUILD_VERIFY'
  | 'S3_SANDBOX_QA'
  | 'S4_PRODUCTION_LAUNCH'
  | 'S5_GROWTH_LOOP'

export type LifecycleStageCode = 'META' | 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'S5'

export type LifecycleRunMode = 'solo_local' | 'console_connected'

export interface LifecycleGateItem {
  id: string
  label: string
  blocking?: boolean
}

export interface LifecycleNextOption {
  id: string
  label: string
  when: string
  command: string
  /** Exact argv after the `aisaaskit` binary, with the real target directory (only for single aisaaskit commands without placeholders). */
  argv?: string[]
  skill: string
  mode: 'solo_local' | 'console_connected' | 'both'
}

export type GraduationConditionId =
  | 'business_journey'
  | 'seo_geo'
  | 'responsive_ui'
  | 'stability'
  | 'commercial_capability'
  | 'deliverable_output'
  | 'distribution_entry'

export type GraduationGateStatus = 'passed' | 'failed' | 'missing' | 'not_applicable'

export interface GraduationConditionEvaluation {
  id: GraduationConditionId
  label: string
  applicable: boolean
  applicability_reason: string
  status: GraduationGateStatus
  verification_scope: VerificationScope | null
  evidence_source: string | null
  executed_at: string | null
  gaps: string[]
  next_command: string | null
  visual_review_status?: 'approved' | 'pending_human_review'
}

export interface SandboxGraduationEvaluation {
  ready_for_s4: boolean
  current_sandbox_release: {
    release_id: string
    project_id: string
    env: 'sandbox'
    url: string | null
    commit_sha: string | null
    build_digest: string | null
    deployed_at: string
  } | null
  conditions: GraduationConditionEvaluation[]
  passed_count: number
  applicable_count: number
  failed_count: number
  missing_count: number
  not_applicable_count: number
  rejected_evidence: Array<{
    source: string
    reasons: string[]
  }>
}

export interface ProductionReadbackEvaluation {
  has_valid_release: boolean
  readback_passed: boolean
  readback_failed: boolean
  latest_release_failed: boolean
  current_production_release: {
    release_id: string
    project_id: string
    env: 'production'
    url: string | null
    commit_sha: string | null
    build_digest: string | null
    deployed_at: string
  } | null
  verification_scope: VerificationScope | null
  evidence_source: string | null
  executed_at: string | null
  gaps: string[]
  rejected_releases: Array<{ source: string; reasons: string[] }>
}

export interface LifecycleDetectedFacts {
  is_platform_monorepo: boolean
  is_protected_dir: boolean
  has_package_json: boolean
  package_name: string | null
  has_git_head: boolean
  current_commit_sha: string | null
  has_node_modules: boolean
  has_local_wrangler: boolean
  has_aisaas_config: boolean
  has_profile: boolean
  has_lockfile: boolean
  has_wrangler: boolean
  wrangler_configs: string[]
  has_app_graph: boolean
  has_build_proof: boolean
  /** True only when a sandbox plan passes the same gates `project deploy push` enforces (build-proof.json alone is not enough). */
  sandbox_plan_ready: boolean
  sandbox_plan_id: string | null
  sandbox_plan_issues: string[]
  has_journeys: boolean
  uses_credits: boolean
  credits_cron_ok: boolean
  credits_cron_missing: string[]
  has_sandbox_env: boolean
  sandbox_releases_count: number
  latest_sandbox_url: string | null
  sandbox_release_valid_current: boolean
  sandbox_walkthrough_detected: boolean
  sandbox_walkthrough_passed: boolean
  sandbox_walkthrough_failed: boolean
  sandbox_graduation_ready: boolean
  has_production_domain: boolean
  production_domains: string[]
  has_production_placeholder_resources: boolean
  production_releases_count: number
  latest_production_url: string | null
  production_readback_verified: boolean
  has_outreach_ledger: boolean
  project_linked: boolean
}

export interface LifecycleNextReport {
  stage: LifecycleStageId
  stage_code: LifecycleStageCode
  stage_title: string
  mode: LifecycleRunMode
  env: 'local' | 'sandbox' | 'production' | null
  dir: string
  project_id: string | null
  console_url: string | null
  entry_skill: 'aisaaskit-project-lifecycle' | 'aisaaskit-platform-evolve'
  satisfied_gates: LifecycleGateItem[]
  missing_gates: LifecycleGateItem[]
  next_options: LifecycleNextOption[]
  graduation_scorecard?: SandboxGraduationEvaluation
  production_readback?: ProductionReadbackEvaluation
  facts: LifecycleDetectedFacts
}

export interface ParsedReleaseRecord {
  release_id: string | null
  project_id: string | null
  env: 'local' | 'sandbox' | 'production'
  url: string | null
  commit_sha: string | null
  build_digest: string | null
  provider_version_id: string | null
  timestamp: string | null
  timestamp_ms: number | null
  failed: boolean
  simulated: boolean
  inline_readback_verified: boolean
  verification_scope: VerificationScope | null
  source_file: string
  order: number
}

export const STAGE_META: Record<LifecycleStageId, { code: LifecycleStageCode; title: string }> = {
  PLATFORM_MONOREPO: { code: 'META', title: 'Platform Monorepo (Pipeline 2 · M0-M4)' },
  S0_DISCOVERY: { code: 'S0', title: 'Discovery & Validation' },
  S1_INIT: { code: 'S1', title: 'Architecture & Scaffolding' },
  S2_BUILD_VERIFY: { code: 'S2', title: 'Build & Static Gates' },
  S3_SANDBOX_QA: { code: 'S3', title: 'Sandbox Deploy & Full QA' },
  S4_PRODUCTION_LAUNCH: { code: 'S4', title: 'Production Launch & Observability Baseline' },
  S5_GROWTH_LOOP: { code: 'S5', title: 'Cold-Start Acquisition & Growth Flywheel' },
}

export const PLACEHOLDER_DOMAINS = new Set([
  'localhost',
  '127.0.0.1',
  'example.com',
  'www.example.com',
  'yourdomain.com',
  'your-domain.com',
  'my-app.com',
])

