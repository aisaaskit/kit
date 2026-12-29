export {
  EXTRACTOR_MODULES,
  type AddExtractorCapabilityResult,
  type ChangedTemplateIndex,
  type ChangedTemplateSchemaObjects,
  type ChangedTemplateTable,
  type DeclaredProjectJob,
  type ExtractorModule,
  type FailureCodeSummary,
  type HeaderContainerConsistencyAudit,
  type JourneySchemaAlignmentReport,
  type JourneySchemaMismatch,
  type LogFailureSummary,
  type MissingUniqueConstraint,
  type SdkDeadWrapperFinding,
  type SdkHandWrittenDuplicateFinding,
  type SdkShadowedPrimitiveFinding,
  type SdkWiringAuditResult,
  type SlowestCommandSummary,
  type SqlIndexDefinition,
  type TemplateMigrationDriftAudit,
  type TemplateSchemaObjects,
  type TemplateSchemaObjectsSummary,
  type TrackingEventParityFinding,
  type TrackingEventParityReport,
} from './types.js'

export {
  deriveSandboxDomain,
  inferSanitizedGitOriginUrl,
  sanitizeDomain,
  sanitizeGitRemoteUrl,
} from './shared.js'

export { auditSdkMainPathWiring } from './sdk-wiring.js'

export { addExtractorCapability, parseExtractorModules } from './extractors.js'

export {
  auditTemplateMigrationDrift,
  extractSqlSchemaObjects,
  simulateDryRunUpgradeAfter,
} from './upgrade.js'

export {
  auditHeaderContainerConsistency,
  auditJourneySchemaAlignment,
  auditTrackingEventParity,
} from './verify.js'

export { inspectProjectJobs, summarizeLogFailures } from './lifecycle.js'

export { registerProjectService } from './commands.js'
