export type {
  CwsBotInstallInflationAlert,
  CwsDiagnostics,
  EconomicsCompletenessStatus,
  EconomicsDataCompleteness,
  EconomicsWindowQuery,
  McpFunnelSummary,
  SuppressedEconomicsRecommendation,
} from './types.js'

export {
  computeMcpFunnel,
  detectCwsBotInstallInflation,
} from './audit-diagnose.js'

export {
  buildEconomicsQueryParams,
  evaluateEconomicsCompletenessAndGuardrails,
} from './economics.js'

export {
  evaluateCohortRetentionAndMargin,
  type CohortDedupUnit,
  type CohortEvaluationOptions,
  type CohortEvaluationReport,
  type CohortEventRecord,
  type CohortEventType,
  type ProductEconomicsModel,
  type VariableCostBreakdown,
} from './cohort-economics.js'

export {
  attachFlywheelDiagnostics,
  buildRetentionStopLossAlert,
  computeD7D13ReturnRateFromEvents,
  computeSampleVsOwnInputSplitFromEvents,
  DEFAULT_FIRST_VALUE_EVENTS,
  DEFAULT_VALUE_EVENTS,
  evaluateRetentionStopLoss,
  extractD7D13ReturnRate,
  extractPeerShareConversion,
  extractSampleVsOwnInputSplit,
  type AttachFlywheelOptions,
  type ComputeD7D13Options,
  type D7D13ReturnRateSummary,
  type FlywheelEventRecord,
  type PeerShareConversionSummary,
  type RetentionStopLossAlert,
  type RetentionStopLossRecommendation,
  type SampleVsOwnInputSplitSummary,
} from './flywheel-metrics.js'

export { normalizeDistributionChannel } from './distribution.js'

export {
  HUMAN_APPROVAL_PLATFORMS,
  OFFICIAL_API_PLATFORMS,
  PUBLISH_PLATFORMS,
  derivePublishDedupKey,
  isValidPublishPlatform,
  resolvePublishPlatformPolicy,
  type PublishAutonomyLevel,
  type PublishPlatform,
  type PublishPlatformPolicy,
} from './publish.js'

export { registerGrowthService } from './commands.js'
