import type { CreditPreflightEstimate } from '../../core/credit-preflight.js'

export type FetchLike = typeof fetch

export const MAX_BATCH_SPY_URLS = 10

export const DEFAULT_SPY_BATCH_CONCURRENCY = 3

export const MAX_SPY_BATCH_CONCURRENCY = 5

export interface SuggestResult {
  query: string
  expanded: boolean
  count: number
  suggestions: Array<{ keyword: string; source_query: string }>
  errors: string[]
}

export interface PainSignal {
  source: 'hackernews' | 'github' | 'reddit'
  signal_kind?: 'user_pain' | 'supply_repo'
  title: string
  score: number
  comments: number
  url: string
  created_at?: string
  relevance_score?: number
  matched_snippet?: string
  matched_tokens?: string[]
}

export interface PainResult {
  query: string
  total: number
  filtered_irrelevant_count: number
  filtered_noise_count: number
  source_status: Record<string, string>
  signals: PainSignal[]
}

export const PAIN_SIGNAL_MAX_RAW_TITLE_CHARS = 300

export const PAIN_SIGNAL_MAX_DISPLAY_TITLE_CHARS = 180

export type PainSignalNoiseReason =
  | 'empty_title'
  | 'raw_title_too_long'
  | 'markdown_readme_dump'
  | 'url_wall'
  | 'zero_seed_token_overlap'

export interface PainSignalQualityResult {
  accepted: boolean
  reason?: PainSignalNoiseReason
  normalized_title: string
}

export interface GithubIssueCandidate {
  title: string
  body?: string | null
  labels?: ReadonlyArray<string | { name?: unknown }> | null
  repoSlug?: string | null
}

export interface GithubRepoCandidate {
  fullName: string
  description?: string | null
  topics?: ReadonlyArray<string> | null
}

export interface PainSignalCandidate {
  source: 'hackernews' | 'github' | 'reddit'
  title: string
  body?: string | null
  url?: string | null
  kind?: 'repo' | 'issue' | 'story' | 'comment' | 'post'
  repoSlug?: string | null
  labels?: ReadonlyArray<string | { name?: unknown }> | null
  topics?: ReadonlyArray<string> | null
}

export interface PainRelevanceAssessment {
  relevant: boolean
  relevance_score: number
  matched_meaningful_tokens: string[]
  matched_seed_tokens: string[]
  phrase_match: boolean
  reason: string
  matched_snippet?: string
}

export interface DomainCheckEntry {
  domain: string
  status: 'available' | 'registered' | 'unknown'
  method: 'rdap' | 'dns'
  registrar?: string
  expires_at?: string
  detail: string
}

export interface CompetitorPricingSignals {
  pricing_url: string | null
  pricing_page_fetched: boolean
  pricing_http_status: number | null
  billing_providers: string[]
  models: string[]
  has_free_tier: boolean
  has_subscription: boolean
  has_payg_credits: boolean
  has_enterprise: boolean
  detected_prices: string[]
}

export interface CompetitorSpySeoGeo {
  has_robots_txt: boolean
  has_llms_txt: boolean
  has_sitemap_in_robots: boolean
  has_sitemap_xml: boolean
  sitemap_url_count: number
  is_sitemap_index: boolean
  has_canonical: boolean
  has_pricing_link: boolean
  jsonld_types: string[]
}

export interface WafDetectionResult {
  blocked: boolean
  provider: string | null
  reason: string | null
}

export type CompetitorMonetizationTier = 'paid_saas' | 'ad_only' | 'free_lead_magnet' | 'unknown'

export interface CompetitorMonetizationClassification {
  monetization_tier: CompetitorMonetizationTier
  free_utility_threat: boolean
}

export interface CompetitorSpyReport {
  url: string
  origin: string
  http_status: number
  blocked_by_waf: boolean
  waf_provider: string | null
  waf_reason: string | null
  unverified: boolean
  title: string | null
  title_length: number
  h1: string | null
  monetization: string[]
  monetization_tier: CompetitorMonetizationTier
  free_utility_threat: boolean
  pricing_signals: CompetitorPricingSignals | null
  ads_txt_entries: number
  tech_stack: string[]
  seo_geo: CompetitorSpySeoGeo | null
}

export interface CompetitorSpyBatchItem {
  url: string
  ok: boolean
  data: CompetitorSpyReport | null
  error: string | null
}

export interface CompetitorSpyBatchComparison {
  titles: Array<{
    url: string
    title: string | null
    h1: string | null
    title_length: number
  }>
  pricing_signals: Array<{
    url: string
    has_pricing_link: boolean
    pricing_url: string | null
    pricing_page_fetched: boolean
    monetization: string[]
    monetization_tier: CompetitorMonetizationTier
    free_utility_threat: boolean
    models: string[]
    has_free_tier: boolean
    has_subscription: boolean
    has_payg_credits: boolean
    detected_prices: string[]
    ads_txt_entries: number
  }>
  monetization_signals: Record<string, number>
  tech_signals: Record<string, number>
  seo_geo_coverage: {
    has_robots_txt: number
    has_llms_txt: number
    has_sitemap_xml: number
    has_canonical: number
    has_pricing_link: number
    jsonld_types: Record<string, number>
    avg_sitemap_url_count: number
  }
  avg_title_length: number
}

export interface CompetitorSpyBatchReport {
  batch: true
  total: number
  succeeded: number
  failed: number
  concurrency: number
  results: CompetitorSpyBatchItem[]
  comparison: CompetitorSpyBatchComparison
}

export interface PortfolioSoftConflict {
  site: string
  source: 'wiki_site' | 'tracked_keyword' | 'tracked_competitor'
  match_type: 'semantic_keyword' | 'competitor_overlap' | 'wiki_summary'
  matched_terms: string[]
  shared_tokens: string[]
  overlap_score: number
  source_ref: string
  reason: string
}

export interface FleetTrackedCompetitor {
  site: string
  domain: string
  name: string
}

export interface PortfolioProjectSummary {
  project_id?: string
  id?: string
  name?: string
  domain?: string
}

export interface PortfolioWikiSitePage {
  slug?: string
  page_type?: string
  title?: string
  summary?: string
  markdown?: string
}

export interface PortfolioSeoProjectSnapshot {
  queries: string[]
  competitors: FleetTrackedCompetitor[]
}

export interface PortfolioRemoteSnapshot {
  projects: PortfolioProjectSummary[]
  wikiSitePages: PortfolioWikiSitePage[]
  graphsByProject: Record<string, Array<Record<string, unknown>>>
  seoByProject: Record<string, PortfolioSeoProjectSnapshot>
  zeroRevenueProdSitesCount?: number
  portfolioChecked: boolean
  portfolioUnverified: boolean
  error?: string
}

export interface NicheCandidateReport {
  slug: string
  score: number
  trademark_hits: Array<{ term: string; reason: string }>
  overlaps_portfolio: boolean
  solver_to_game_fit: boolean
  verdict: 'recommended' | 'caution' | 'blocked'
  reasons: string[]
}

export interface SerpResultItem {
  position: number
  title: string
  domain: string
  url: string
  kind:
    | 'ugc_forum'
    | 'editorial_blog'
    | 'emd_competitor'
    | 'game_portal'
    | 'dictionary_reference'
    | 'authority_giant'
    | 'other'
}

export interface SerpQualityAssessment {
  degraded: boolean
  reason?: string
  dictionary_count: number
  dictionary_ratio: number
  cjk_locale_mismatch_count: number
  multi_word_coverage_ratio: number
  effective_weakness_score: number
  warning?: string
}

export interface FreeIncumbentKillersReport {
  free_killer_count: number
  top5_free_killer_count: number
  free_killer_domains: string[]
  high_free_substitution_risk: boolean
  has_indie_on_page1: boolean
  indie_page1_count: number
}

export interface KeywordMetrics {
  search_volume?: number
  keyword_difficulty?: number
  cpc_usd?: number
  competition?: number
  competition_level?: string
  main_intent?: string
}

export interface DiscoverKeywordMetricsRow {
  keyword: string
  cache_hit: boolean
  search_volume?: number
  keyword_difficulty?: number
  cpc_usd?: number
  competition?: number
  competition_level?: string
  main_intent?: string
  metrics?: KeywordMetrics
}

export interface DiscoverKeywordsReport {
  provider?: 'openseo' | 'console_managed'
  billing_mode?: 'byok' | 'platform_managed'
  location_code: number
  language_code: string
  total: number
  fetched_count: number
  cache_hit_count: number
  missing_count: number
  mcp_calls: number
  elapsed_ms: number
  degraded: boolean
  degrade_reason?: string
  credits_charged?: number
  credits_remaining?: number
  cost_estimate?: CreditPreflightEstimate
  keywords: DiscoverKeywordMetricsRow[]
}

export interface OpportunityScoreInput {
  trademarkClean: boolean
  portfolioConflictsCount: number
  hasStrongSoftConflict?: boolean
  serpWeaknessScore: number
  serpDegraded?: boolean
  painSignals: ReadonlyArray<{ score: number; comments?: number; signal_kind?: 'user_pain' | 'supply_repo' }>
  filteredIrrelevantPainCount?: number
  suggestionsCount: number
  availableDomainsCount: number
  checkedDomainsCount: number
  keywordMetrics?: KeywordMetrics
  freeKillerCount?: number
}

export interface OpportunityScoreBreakdown {
  total: number
  trademark_blocked: boolean
  serp_raw_score: number
  serp_degraded: boolean
  serp_weight: number
  serp_component: number
  pain_raw_score: number
  pain_count_score: number
  pain_engagement_score: number
  pain_signal_count: number
  pain_user_signal_count: number
  pain_supply_repo_count: number
  pain_filtered_irrelevant_count: number
  pain_weight: number
  pain_component: number
  suggest_raw_score: number
  suggest_weight: number
  suggest_component: number
  domain_raw_score: number
  domain_weight: number
  domain_component: number
  seo_economics_adjustment: number
  portfolio_penalty: number
  soft_conflict_penalty: number
  free_substitution_penalty: number
}

export interface TrendSeriesPoint {
  date: string
  value: number
}

export type TrendsCurveClassification =
  | 'evergreen'
  | 'short_pulse'
  | 'declining'
  | 'rising_new'
  | 'insufficient'

export interface TrendsEvergreenAssessment {
  provider?: string
  window_years: number
  point_count: number
  peak_value: number
  median_value: number
  active_peak_weeks: number
  annual_peaks: Array<{ year: number; peak: number; point_count: number }>
  consecutive_declining_peak_years: number
  pulse_detected: boolean
  declining_detected: boolean
  rising_30d_queries: string[]
  classification: TrendsCurveClassification
  reason: string
  cache_hit?: boolean
}

export interface FirstPartyEvidenceSignals {
  has_live_external_fetch: boolean
  has_wayback_or_history: boolean
  has_external_regulatory_db: boolean
  has_recurring_monitor_hook: boolean
  looks_like_static_form_generator: boolean
  moat_verified: boolean
}

export interface PersonaHubDefaultRecommendation {
  preferred_hub: string | null
  action: 'merge_into_hub' | 'incubate_then_graduate_s5' | 'standalone_after_validation'
  graduation_criteria: string
}

export type UsageFrequencyHint = 'recurring' | 'seasonal' | 'once_per_year' | 'unknown'

export type CommercialKillGateCode =
  | 'FREE_INCUMBENT_KILLER'
  | 'LOW_FREQUENCY_SUBSCRIPTION_MISMATCH'
  | 'HIGH_CPC_LEADGEN_TRAP'
  | 'MERGE_BEFORE_MINT'
  | 'TINY_SEARCH_DEMAND'
  | 'COMPETITOR_FREE_UTILITY_THREAT'
  | 'PORTFOLIO_WIP_FREEZE'
  | 'SHORT_PULSE_TREND_ONLY'
  | 'DECLINING_TREND_DEMAND'
  | 'STATIC_FORM_NO_MOAT_SUBSCRIPTION'

export interface CommercialKillGateFailure {
  code: CommercialKillGateCode
  severity: 'blocker' | 'warning'
  reason: string
}

export type CommercialVerdict = 'go' | 'merge_into_existing' | 'watch' | 'no_go'

export interface CommercialKillGatesInput {
  seed: string
  siteType?: string
  expectsSubscription?: boolean
  serpResults: ReadonlyArray<
    Pick<SerpResultItem, 'domain'> & Partial<Pick<SerpResultItem, 'position' | 'url' | 'kind'>>
  >
  serpDegraded?: boolean
  serpWeaknessScore?: number
  keywordMetrics?: KeywordMetrics
  painSignals?: ReadonlyArray<{ title?: string; signal_kind?: 'user_pain' | 'supply_repo' }>
  painSignalCount?: number
  suggestionsCount?: number
  availableDomainsCount?: number
  trademarkClean?: boolean
  portfolioConflicts?: readonly string[]
  softConflicts?: readonly PortfolioSoftConflict[]
  portfolioUnverified?: boolean
  wipFreezeActive?: boolean
  zeroRevenueProdSitesCount?: number
  competitorSpy?:
    | (Pick<CompetitorSpyReport, 'url' | 'monetization_tier' | 'free_utility_threat'> &
        Partial<Pick<CompetitorSpyReport, 'blocked_by_waf' | 'unverified'>>)
    | null
  opportunityScore?: number
  trendsEvergreen?: TrendsEvergreenAssessment | null
  firstPartyEvidence?: Partial<FirstPartyEvidenceSignals>
  personaHubCandidate?: string | null
}

export interface CommercialViabilityAssessment {
  free_incumbent_killers: FreeIncumbentKillersReport
  usage_frequency_hint: UsageFrequencyHint
  cpc_trap_warning: boolean
  merge_recommended_project: string | null
  merge_recommendation: string | null
  kill_gate_failures: CommercialKillGateFailure[]
  commercial_verdict: CommercialVerdict
  trends_evergreen?: TrendsEvergreenAssessment | null
  first_party_evidence?: FirstPartyEvidenceSignals
  persona_hub_default?: PersonaHubDefaultRecommendation
}

export type DiscoveryResearchStatus = 'completed' | 'incomplete'

export type OpportunityVerdict =
  | 'proceed'
  | 'validate_first'
  | 'watch'
  | 'merge_into_existing'
  | 'stop'

export type EvidenceStrength = 'strong' | 'moderate' | 'weak' | 'insufficient'

export interface DemandValidationProfile {
  buyer_persona: string
  trigger_frequency: UsageFrequencyHint
  alternatives: string[]
  willingness_to_pay_friction: string[]
  source_date: string
  unknowns: string[]
  lowest_cost_validation: string
  stop_condition: string
  verified_payment_or_reuse_evidence: boolean
}

export interface OpportunityNextAction {
  kind: 'proceed_init' | 'validate_demand' | 'gather_evidence' | 'merge_into_existing' | 'stop'
  summary: string
  command: string | null
  merge_target: string | null
}

export interface OpportunityDecision {
  research_status: DiscoveryResearchStatus
  opportunity_verdict: OpportunityVerdict
  evidence_strength: EvidenceStrength
  envelope_verdict: 'passed' | 'inconclusive' | 'failed'
  missing_evidence: string[]
  reasons: string[]
  next_action: OpportunityNextAction
  validation_profile: DemandValidationProfile
}

export interface ProductDemandDecisionInput {
  seed: string
  siteType: string
  recommendedSlug: string
  templateName: 'game-portal' | 'tool-first'
  bestDomain: string | null
  opportunityScore: number
  recommendation: 'go_verify_openseo' | 'watch' | 'caution_conflict' | 'blocked_trademark'
  commercialViability: CommercialViabilityAssessment
  trademarkClean: boolean
  portfolioConflicts: readonly string[]
  portfolioUnverified?: boolean
  serpDegraded: boolean
  serpWeaknessScore: number
  suggestionsCount: number
  suggestErrors?: readonly string[]
  painSignals: ReadonlyArray<{ title?: string; signal_kind?: 'user_pain' | 'supply_repo' }>
  painDegraded?: boolean
  painDegradedSources?: readonly string[]
  keywordMetrics?: KeywordMetrics
  availableDomainsCount: number
  competitorSpy?: {
    url: string
    monetization_tier?: string
    free_utility_threat?: boolean
    blocked_by_waf?: boolean
    unverified?: boolean
  } | null
  verifiedPaymentOrReuseEvidence?: boolean
  recurringProcurementSignal?: boolean
  sourceDate?: string
}
