export {
  MAX_BATCH_SPY_URLS,
  DEFAULT_SPY_BATCH_CONCURRENCY,
  MAX_SPY_BATCH_CONCURRENCY,
  PAIN_SIGNAL_MAX_RAW_TITLE_CHARS,
  PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS,
} from './types.js'
export type {
  FetchLike,
  SuggestResult,
  PainSignal,
  PainResult,
  PainSignalNoiseReason,
  PainSignalQualityResult,
  GithubIssueCandidate,
  GithubRepoCandidate,
  PainSignalCandidate,
  PainRelevanceAssessment,
  DomainCheckEntry,
  CompetitorPricingSignals,
  CompetitorSpySeoGeo,
  WafDetectionResult,
  CompetitorMonetizationTier,
  CompetitorMonetizationClassification,
  CompetitorSpyReport,
  CompetitorSpyBatchItem,
  CompetitorSpyBatchComparison,
  CompetitorSpyBatchReport,
  PortfolioSoftConflict,
  FleetTrackedCompetitor,
  PortfolioProjectSummary,
  PortfolioWikiSitePage,
  PortfolioSeoProjectSnapshot,
  PortfolioRemoteSnapshot,
  NicheCandidateReport,
  SerpResultItem,
  SerpQualityAssessment,
  FreeIncumbentKillersReport,
  KeywordMetrics,
  DiscoverKeywordMetricsRow,
  DiscoverKeywordsReport,
  TrendSeriesPoint,
  TrendsCurveClassification,
  TrendsEvergreenAssessment,
  FirstPartyEvidenceSignals,
  PersonaHubDefaultRecommendation,
  OpportunityScoreInput,
  OpportunityScoreBreakdown,
  UsageFrequencyHint,
  CommercialKillGateCode,
  CommercialKillGateFailure,
  CommercialVerdict,
  CommercialKillGatesInput,
  CommercialViabilityAssessment,
  DiscoveryResearchStatus,
  OpportunityVerdict,
  EvidenceStrength,
  DemandValidationProfile,
  OpportunityNextAction,
  OpportunityDecision,
  ProductDemandDecisionInput,
} from './types.js'

export { decodeHtmlEntities, assertSafePublicHttpUrl, fetchSafePublicUrl } from './shared.js'

export {
  generateCandidateDomainsFromSeed,
  runGoogleSuggest,
  isNonRoutableOrFakeIp,
  checkDomainAvailability,
} from './domain.js'

export {
  normalizePainSignalTitle,
  assessPainSignalQuality,
  filterAndNormalizePainSignals,
  splitPainQueryOrClauses,
  tokenizeSeedForPain,
  isMegaListOrDirectoryRepo,
  evaluatePainSignalRelevance,
  evaluateGithubRepoRelevance,
  evaluateGithubIssueRelevance,
  runPainMining,
} from './pain.js'

export {
  resolveControlPlaneCredentials,
  extractWikiStructuredPhrases,
  detectSerpCompetitorSoftConflicts,
  fetchPortfolioRemoteSnapshot,
  checkPortfolioCollisions,
  TRADEMARK_REDLINES,
  checkTrademarks,
  collectExistingPortfolioSlugs,
  evaluateNiches,
} from './portfolio.js'

export {
  isDictionaryOrTranslationResult,
  classifySerpDomain,
  computeSerpWeaknessScore,
  assessSerpQuality,
  FREE_INCUMBENT_KILLER_DOMAINS,
  isFreeIncumbentKillerDomain,
  detectFreeIncumbentKillers,
  parseDuckDuckGoHtml,
  parseBraveSearchHtml,
  parseBingRss,
  parseYahooSearchHtml,
  parseBingHtml,
  parseDiscoverKeywordsInput,
  lookupKeywordsWithCache,
  probeSerpWithCache,
} from './serp.js'

export {
  detectWafChallenge,
  classifyCompetitorMonetizationTier,
  runCompetitorSpy,
  normalizeSpyUrl,
  normalizeAndDedupeSpyUrls,
  parseSpyUrlsFlag,
  runCompetitorSpyBatch,
} from './spy.js'

export {
  computeSingleSignalEngagementScore,
  computeSeoEconomicsAdjustment,
  computeOpportunityScoreBreakdown,
  computeOpportunityScore,
  inferUsageFrequencyHint,
  inferFirstPartyEvidenceSignals,
  evaluateCommercialKillGates,
  evaluateProductDemandDecision,
} from './scoring.js'

export { analyzeTrendsCurve, fetchDataForSeoTrends } from './trends.js'

export {
  ACTION_PAIN_KEYWORDS,
  buildUpworkAndActionDorkQueries,
  buildUs4KeywordKdSummary,
  classifyDeliveryFit,
  registerDiscoverDualFlywheelCommands,
  type DeliveryFitAssessment,
  type DeliveryFitClass,
  type UpworkActionDorkQuery,
  type Us4KeywordKdEntry,
  type Us4KeywordKdSummary,
} from './dual-flywheel.js'

export { registerDiscoverService } from './commands.js'
