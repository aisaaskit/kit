import { CLI_VERSION } from '../../core/constants.js'

export interface SdkShadowedPrimitiveFinding {
  file: string
  symbol: 'defineAction'
  message: string
}

export interface SdkDeadWrapperFinding {
  file: string
  sdk_imports: string[]
  message: string
}

export interface SdkHandWrittenDuplicateFinding {
  file: string
  kind: 'hand_written_paddle_hmac' | 'raw_fetch_analytics_endpoint' | 'hand_written_faq_jsonld'
  recommendation: string
  message: string
}

export interface SdkWiringAuditResult {
  skipped: boolean
  ok: boolean
  passed: boolean
  used_subpaths: string[]
  shadowed_primitives: SdkShadowedPrimitiveFinding[]
  dead_sdk_wrappers: SdkDeadWrapperFinding[]
  hand_written_duplicates: SdkHandWrittenDuplicateFinding[]
  warnings: string[]
}

export const INIT_THEME_PRESETS = {
  'studio-slate': {
    canvas: '#fafafa',
    surface: '#ffffff',
    chrome: '#f4f4f5',
    border: '#e4e4e7',
    borderStrong: '#d4d4d8',
    fg: '#09090b',
    fgSecondary: '#3f3f46',
    muted: '#71717a',
    primary: '#09090b',
    primaryHover: '#27272a',
    primaryFg: '#ffffff',
  },
  'warm-craft': {
    canvas: '#faf8f5',
    surface: '#ffffff',
    chrome: '#f5f1e8',
    border: '#e7e5e4',
    borderStrong: '#d6d3d1',
    fg: '#1c1917',
    fgSecondary: '#44403c',
    muted: '#78716c',
    primary: '#b45309',
    primaryHover: '#92400e',
    primaryFg: '#ffffff',
  },
  'dev-emerald': {
    canvas: '#fbfcfd',
    surface: '#ffffff',
    chrome: '#f1f5f9',
    border: '#e2e8f0',
    borderStrong: '#cbd5e1',
    fg: '#0b1220',
    fgSecondary: '#334155',
    muted: '#64748b',
    primary: '#047857',
    primaryHover: '#065f46',
    primaryFg: '#ffffff',
  },
  'arcade-atlas': {
    canvas: '#f6f8fb',
    surface: '#ffffff',
    chrome: '#0b1f33',
    border: '#dbe4ee',
    borderStrong: '#cbd5e1',
    fg: '#0b1f33',
    fgSecondary: '#334155',
    muted: '#64748b',
    primary: '#f59e0b',
    primaryHover: '#d97706',
    primaryFg: '#0b1f33',
  },
} as const

export type InitThemePresetId = keyof typeof INIT_THEME_PRESETS

export interface SqlIndexDefinition {
  name: string
  table: string
  columns: string[]
}

export interface TemplateSchemaObjectsSummary {
  tables: string[]
  indexes: string[]
}

export interface TemplateSchemaObjects extends TemplateSchemaObjectsSummary {
  table_columns: Record<string, string[]>
  index_definitions: Record<string, SqlIndexDefinition>
  table_unique_keys?: Record<string, string[]>
}

export interface MissingUniqueConstraint {
  table: string
  column: string
  reason: string
  recommended_sql: string
}

export interface ChangedTemplateTable {
  table: string
  missing_columns: string[]
}

export interface ChangedTemplateIndex {
  index: string
  expected_table: string
  expected_columns: string[]
  actual_table: string | null
  actual_columns: string[]
}

export interface ChangedTemplateSchemaObjects {
  changed_tables: ChangedTemplateTable[]
  changed_indexes: ChangedTemplateIndex[]
}

export interface TemplateMigrationDriftAudit {
  template: string
  schema_check_mode: 'definition'
  missing_template_migrations: string[]
  satisfied_by_custom_migrations: string[]
  customized_starter_tables: string[]
  ignored_template_tables: string[]
  missing_template_schema_objects: TemplateSchemaObjectsSummary
  changed_template_schema_objects: ChangedTemplateSchemaObjects
  missing_unique_constraints: MissingUniqueConstraint[]
  drifted_template_migrations: string[]
}

export const APP_CAPABILITIES = [
  'auth',
  'billing',
  'credits',
  'email',
  'analytics',
  'seo',
  'ai',
  'agent',
  'game',
  'ml',
  'mcp-server',
  'extension',
] as const

export type AppCapability = (typeof APP_CAPABILITIES)[number]

export const EXTRACTOR_MODULES = ['video', 'transcript', 'comments', 'web', 'analyze'] as const

export type ExtractorModule = (typeof EXTRACTOR_MODULES)[number]

export const EXTRACTOR_CAPABILITY_ALIASES = new Set(['extractor', 'extractors', 'media'])

export const EXTRACTOR_PACKAGE_NAME = '@aisaaskit/extractors'

export const EXTRACTOR_PACKAGE_VERSION = `^${CLI_VERSION}`

export const EXTRACTOR_MODULE_ENV_VARS: Record<ExtractorModule, readonly string[]> = {
  video: ['SCRAPECREATORS_API_KEY', 'TIKHUB_API_KEY'],
  transcript: ['OPENAI_API_KEY', 'GROQ_API_KEY'],
  comments: ['SCRAPECREATORS_API_KEY', 'TIKHUB_API_KEY'],
  web: [],
  analyze: ['OPENROUTER_API_KEY', 'OPENAI_API_KEY'],
}

export interface AddExtractorCapabilityResult {
  dir: string
  capability: 'extractors'
  dry_run: boolean
  modules: ExtractorModule[]
  added_dependency: {
    name: string
    version: string
    added: boolean
    already_present: boolean
    package_json_found: boolean
    status: 'added' | 'planned' | 'already_present' | 'missing_package_json'
  }
  files_written: string[]
  modified_files: string[]
  preserved_files?: string[]
  route_file: string
  routes_scaffolded: string[]
  env_vars_required: string[]
  env_vars_added: string[]
  config_updated: boolean
  config_snippet?: string
  capabilities: string[]
  already_enabled: boolean
  state: 'installed' | 'declared' | 'planned'
  missing: string[]
  next_steps: string[]
  notices: string[]
}

export interface DeclaredProjectJob {
  job_id: string
  file: string
  exported_functions: string[]
  schedule: string | null
  run_count: number
  status: string
  last_run: Record<string, unknown> | null
}

export interface FailureCodeSummary {
  command: string
  code: string
  count: number
  last_seen: string | null
  sample_message: string
}

export interface SlowestCommandSummary {
  command: string
  count: number
  p50_ms: number
  max_ms: number
}

export interface LogFailureSummary {
  total_entries: number
  total_failures: number
  by_code: FailureCodeSummary[]
  slowest_commands: SlowestCommandSummary[]
}

export interface TrackingEventParityFinding {
  event_name: string
  source_kind: 'data-track' | 'trackEvent'
  file: string
  line: number
  suggested_match?: string
  is_near_funnel_step: boolean
}

export interface TrackingEventParityReport {
  passed: boolean
  tracking_file: string | null
  declared_events: string[]
  funnel_steps: string[]
  referenced_events: string[]
  undeclared_events: TrackingEventParityFinding[]
  server_allowlist_files?: string[]
  server_allowed_events?: string[]
  unallowed_server_events?: TrackingEventParityFinding[]
  warnings: string[]
}

export interface JourneySchemaMismatch {
  journey_file: string
  endpoint: string
  schema_name: string
  missing_required: string[]
  unknown_keys: string[]
  invalid_enums: Array<{ field: string; value: string; allowed: string[] }>
  message: string
}

export interface JourneySchemaAlignmentReport {
  passed: boolean
  skipped: boolean
  checked_steps: number
  mismatches: JourneySchemaMismatch[]
  message: string
}

export interface HeaderContainerConsistencyAudit {
  passed: boolean
  checked_files: string[]
  conditional_width_files: string[]
  header_max_width_class: string | null
  footer_max_width_class: string | null
  has_scrollbar_gutter_stable: boolean | null
  message: string
  remediation?: string
}
