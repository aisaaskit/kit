export interface CreditsWiringInspection {
  server_source: string
  credits_path: string
  has_migration_tables: boolean
  missing_migration_tables: string[]
  has_runtime_integration: boolean
  route_wired: boolean
  has_explicit_wiring: boolean
  missing: string[]
  state: 'installed' | 'declared'
}

export interface AgentWildcardRoutingCheck {
  has_wildcard_delegation: boolean
  has_runs_endpoints: boolean
  warning: string | null
}

export type SandboxProviderKind = 'auto' | 'e2b' | 'cloudflare' | 'http'

export interface AddAgentCapabilityOptions {
  withSandbox?: boolean
  sandboxProvider?: SandboxProviderKind
  updateUi?: boolean
  dryRun?: boolean
  force?: boolean
}

export interface AddAgentCapabilityResult {
  dir: string
  capability: 'agent'
  mode: 'edge' | 'sandbox'
  with_sandbox: boolean
  sandbox_provider?: SandboxProviderKind
  update_ui?: boolean
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'planned' | 'declared'
  missing: string[]
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  routes_scaffolded: string[]
  server_wired: boolean
  env_vars_required: string[]
  required_env_vars: string[]
  optional_env_vars: string[]
  env_vars_added: string[]
  config_updated: boolean
  config_snippet?: string
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

export interface AddCreditsCapabilityOptions {
  dryRun?: boolean
  force?: boolean
}

export interface WireCreditsCommerceResult {
  next: string
  changed: boolean
  commerceHooksWired: boolean
  creditsPackPresent: boolean
  notices: string[]
}

export interface AddCreditsCapabilityResult {
  dir: string
  capability: 'credits'
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'declared' | 'planned'
  missing: string[]
  migration_file: string | null
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

export interface AddEmailCapabilityOptions {
  dryRun?: boolean
  force?: boolean
}

export interface AddEmailCapabilityResult {
  dir: string
  capability: 'email'
  dry_run: boolean
  already_enabled: boolean
  state: 'installed' | 'declared' | 'planned'
  missing: string[]
  migration_file: string | null
  routes_scaffolded: string[]
  optional_env_vars: string[]
  files_written: string[]
  modified_files: string[]
  already_scaffolded_files?: string[]
  capabilities: string[]
  next_steps: string[]
  notices: string[]
}

export interface ExtensionArchiveVerificationResult {
  ok: boolean
  manifest_at_root: boolean
  manifest_path: string | null
  nested_manifest_paths: string[]
  manifest_version?: number
  issues: string[]
}
