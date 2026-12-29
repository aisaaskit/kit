import type {
  KeywordMetrics,
  OpportunityScoreInput,
  OpportunityScoreBreakdown,
  CommercialVerdict,
  UsageFrequencyHint,
  FirstPartyEvidenceSignals,
  PersonaHubDefaultRecommendation,
  CommercialKillGatesInput,
  CommercialViabilityAssessment,
  CommercialKillGateFailure,
  PortfolioSoftConflict,
  ProductDemandDecisionInput,
  OpportunityDecision,
  DiscoveryResearchStatus,
  EvidenceStrength,
  OpportunityVerdict,
  OpportunityNextAction,
} from './types.js'
import { detectFreeIncumbentKillers } from './serp.js'

const MAX_SINGLE_SIGNAL_ENGAGEMENT_PTS = 10

function finiteNonNeg(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return n
}

export function computeSingleSignalEngagementScore(signal: {
  score: number
  comments?: number
}): number {
  const eng = finiteNonNeg(signal.score) + finiteNonNeg(signal.comments ?? 0)
  if (eng <= 0) return 0
  return Math.min(MAX_SINGLE_SIGNAL_ENGAGEMENT_PTS, Math.round(Math.log2(1 + eng) * 1.5))
}

export function computeSeoEconomicsAdjustment(
  metrics?: KeywordMetrics,
  opts?: { freeKillerCount?: number },
): number {
  if (!metrics) return 0
  let adj = 0
  if (
    typeof metrics.keyword_difficulty === 'number' &&
    Number.isFinite(metrics.keyword_difficulty) &&
    metrics.keyword_difficulty >= 0
  ) {
    const kd = metrics.keyword_difficulty
    if (kd >= 65) adj -= 28
    else if (kd >= 45) adj -= 16
    else if (kd >= 30) adj -= 6
    else if (kd <= 15) adj += 10
    else if (kd <= 25) adj += 5
  }
  if (
    typeof metrics.search_volume === 'number' &&
    Number.isFinite(metrics.search_volume) &&
    metrics.search_volume >= 0
  ) {
    const vol = metrics.search_volume
    if (vol < 100) adj -= 18
    else if (vol < 300) adj -= 8
    else if (vol >= 2000) adj += 10
    else if (vol >= 800) adj += 5
  }
  if (
    typeof metrics.cpc_usd === 'number' &&
    Number.isFinite(metrics.cpc_usd) &&
    metrics.cpc_usd >= 0
  ) {
    const cpc = metrics.cpc_usd
    const freeKillerCount = finiteNonNeg(opts?.freeKillerCount ?? 0)
    const isHighCpcTrapWithFreeIncumbent = cpc >= 15 && freeKillerCount >= 1
    if (!isHighCpcTrapWithFreeIncumbent) {
      if (cpc >= 5) adj += 6
      else if (cpc >= 2) adj += 3
    }
  }
  return Math.max(-35, Math.min(20, adj))
}

export function computeOpportunityScoreBreakdown(
  input: OpportunityScoreInput,
): OpportunityScoreBreakdown {
  const filteredIrrelevant = Math.floor(finiteNonNeg(input.filteredIrrelevantPainCount ?? 0))
  const serpDegraded = Boolean(input.serpDegraded)
  const userPainSignals = input.painSignals.filter((s) => s.signal_kind !== 'supply_repo')
  const supplyRepoSignals = input.painSignals.filter((s) => s.signal_kind === 'supply_repo')

  if (!input.trademarkClean) {
    return {
      total: 0,
      trademark_blocked: true,
      serp_raw_score: 0,
      serp_degraded: serpDegraded,
      serp_weight: 0.45,
      serp_component: 0,
      pain_raw_score: 0,
      pain_count_score: 0,
      pain_engagement_score: 0,
      pain_signal_count: input.painSignals.length,
      pain_user_signal_count: userPainSignals.length,
      pain_supply_repo_count: supplyRepoSignals.length,
      pain_filtered_irrelevant_count: filteredIrrelevant,
      pain_weight: 0.25,
      pain_component: 0,
      suggest_raw_score: 0,
      suggest_weight: 0.15,
      suggest_component: 0,
      domain_raw_score: 0,
      domain_weight: 0.15,
      domain_component: 0,
      seo_economics_adjustment: 0,
      portfolio_penalty: 0,
      soft_conflict_penalty: 0,
      free_substitution_penalty: 0,
    }
  }

  const clampedSerp = Math.max(0, Math.min(100, finiteNonNeg(input.serpWeaknessScore)))
  const serpScore = serpDegraded ? Math.min(50, clampedSerp) : clampedSerp

  // Only genuine user pain (issues/HN/Reddit) earns score; GitHub supply repos are tracked for observation only.
  const painCountScore = Math.min(60, Math.round(userPainSignals.length * 10))
  const cappedEngageSum = userPainSignals.reduce(
    (sum, s) => sum + computeSingleSignalEngagementScore(s),
    0,
  )
  const painEngageScore = Math.min(40, cappedEngageSum)
  const painScore = Math.min(100, painCountScore + painEngageScore)

  const suggestionsCount = finiteNonNeg(input.suggestionsCount)
  const suggestScore = Math.min(100, Math.round((suggestionsCount / 20) * 100))

  const availableDomainsCount = finiteNonNeg(input.availableDomainsCount)
  const checkedDomainsCount = Math.max(1, finiteNonNeg(input.checkedDomainsCount, 1))
  const domainScore =
    availableDomainsCount > 0
      ? Math.min(100, 40 + Math.round((availableDomainsCount / checkedDomainsCount) * 60))
      : 0

  const serpComponent = Number((serpScore * 0.45).toFixed(2))
  const painComponent = Number((painScore * 0.25).toFixed(2))
  const suggestComponent = Number((suggestScore * 0.15).toFixed(2))
  const domainComponent = Number((domainScore * 0.15).toFixed(2))
  const freeKillerCount = serpDegraded ? 0 : Math.floor(finiteNonNeg(input.freeKillerCount ?? 0))
  const seoEconomicsAdjustment = computeSeoEconomicsAdjustment(input.keywordMetrics, {
    freeKillerCount,
  })
  const portfolioPenalty = finiteNonNeg(input.portfolioConflictsCount) > 0 ? 40 : 0
  const softConflictPenalty =
    portfolioPenalty === 0 && input.hasStrongSoftConflict ? 8 : 0
  const freeSubstitutionPenalty =
    freeKillerCount >= 4 ? 30 : freeKillerCount === 3 ? 25 : freeKillerCount === 2 ? 20 : 0

  let score = Math.round(
    serpScore * 0.45 + painScore * 0.25 + suggestScore * 0.15 + domainScore * 0.15,
  )
  score += seoEconomicsAdjustment
  score -= portfolioPenalty
  score -= softConflictPenalty
  score -= freeSubstitutionPenalty
  const total = Math.max(0, Math.min(100, score))

  return {
    total,
    trademark_blocked: false,
    serp_raw_score: serpScore,
    serp_degraded: serpDegraded,
    serp_weight: 0.45,
    serp_component: serpComponent,
    pain_raw_score: painScore,
    pain_count_score: painCountScore,
    pain_engagement_score: painEngageScore,
    pain_signal_count: input.painSignals.length,
    pain_user_signal_count: userPainSignals.length,
    pain_supply_repo_count: supplyRepoSignals.length,
    pain_filtered_irrelevant_count: filteredIrrelevant,
    pain_weight: 0.25,
    pain_component: painComponent,
    suggest_raw_score: suggestScore,
    suggest_weight: 0.15,
    suggest_component: suggestComponent,
    domain_raw_score: domainScore,
    domain_weight: 0.15,
    domain_component: domainComponent,
    seo_economics_adjustment: seoEconomicsAdjustment,
    portfolio_penalty: portfolioPenalty,
    soft_conflict_penalty: softConflictPenalty,
    free_substitution_penalty: freeSubstitutionPenalty,
  }
}

export function computeOpportunityScore(input: OpportunityScoreInput): number {
  return computeOpportunityScoreBreakdown(input).total
}

export const COMMERCIAL_VERDICT_SORT_RANK: Record<CommercialVerdict, number> = {
  go: 0,
  watch: 1,
  merge_into_existing: 2,
  no_go: 3,
}

export const OPPORTUNITY_VERDICT_SORT_RANK: Record<OpportunityVerdict, number> = {
  proceed: 0,
  validate_first: 1,
  watch: 2,
  merge_into_existing: 3,
  stop: 4,
}

const ONCE_PER_YEAR_FREQUENCY_RE =
  /\b(?:return\s+policy|refund\s+policy|privacy\s+policy|cookie\s+policy|shipping\s+policy|terms\s+(?:of\s+(?:service|use)|and\s+conditions|generator)|tos\s+generator|disclaimer\s+generator|eula\s+generator|nda\s+generator|board\s+foot|board\s+feet|deck\s+calculator|stair\s+calculator|concrete\s+calculator|mulch\s+calculator|gravel\s+calculator|fence\s+calculator|roof\s+pitch|rafter\s+calculator|paint\s+calculator|tile\s+calculator|wallpaper\s+calculator|lumber\s+calculator|cubic\s+yard|mortgage\s+calculator|loan\s+calculator|bmi\s+calculator|resume\s+builder|cover\s+letter|qr\s+code\s+generator|password\s+generator|uuid\s+generator|schema\s+markup|json[\s-]?ld|robots[\s.-]?txt|llms[\s.-]?txt|sitemap\s+generator|favicon\s+generator|meta\s+tag\s+generator|open\s+graph\s+generator|htaccess\s+generator|seating\s+chart|wedding\s+seating|business\s+name\s+generator|brand\s+name\s+generator|slogan\s+generator|resignation\s+letter|lease\s+agreement|prenup|will\s+generator)\b/i

const RECURRING_OVERRIDE_RE =
  /\b(?:monitor(?:ing)?|recurring|weekly|daily|monthly\s+audit|continuous|automated\s+sync)\b/i

const RECURRING_FREQUENCY_RE =
  /\b(?:invoic(?:e|ing)|bank\s+statement|statement\s+converter|receipt\s+(?:scanner|parser|extractor)|expense\s+tracker|bookkeeping|reconciliation|payroll|email\s+cleaner|email\s+verif(?:ier|ication)|list\s+cleaner|lead\s+enrichment|cold\s+email|deliverability|ad\s+approval|ad\s+compliance|ad\s+creative|compliance\s+monitor(?:ing)?|compliance\s+checker|claim\s+checker|label\s+compliance|accessibility\s+monitor|wcag\s+monitor|uptime\s+monitor|transcri(?:pt|ption)|meeting\s+notes|subtitle|caption|social\s+scheduler|content\s+calendar|bulk\s+\w+|batch\s+\w+|product\s+feed|shopping\s+feed|catalog\s+feed|csv\s+(?:cleaner|validator|converter|merger)|timesheet|time\s+tracker|code\s+review|log\s+analyzer|pdf\s+extract|grade\s+rubric|worksheet\s+generator)\b/i

const SEASONAL_FREQUENCY_RE =
  /\b(?:tax\s+(?:calculator|estimator|return|prep)|1099|w-?2|quarterly\s+tax|estimated\s+tax|black\s+friday|cyber\s+monday|christmas|halloween|holiday\s+planner|back\s+to\s+school|winter\s+arc|planting\s+calendar|frost\s+date|harvest\s+calendar|fantasy\s+football|march\s+madness|bracket\s+generator|open\s+enrollment|year[\s-]+end|annual\s+report)\b/i

function normalizeFrequencyInput(text: string): string {
  return text.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function classifyFrequencyText(text: string): UsageFrequencyHint {
  const normalized = normalizeFrequencyInput(text)
  if (!normalized) return 'unknown'
  const isRecurring = RECURRING_FREQUENCY_RE.test(normalized) || RECURRING_OVERRIDE_RE.test(normalized)
  if (ONCE_PER_YEAR_FREQUENCY_RE.test(normalized) && !isRecurring) {
    return 'once_per_year'
  }
  if (isRecurring) {
    return 'recurring'
  }
  if (SEASONAL_FREQUENCY_RE.test(normalized)) {
    return 'seasonal'
  }
  return 'unknown'
}

export function inferUsageFrequencyHint(
  seed: string,
  painSignals?: ReadonlyArray<{ title?: string }>,
): UsageFrequencyHint {
  const fromSeed = classifyFrequencyText(seed)
  if (fromSeed !== 'unknown') return fromSeed
  if (!painSignals || painSignals.length === 0) return 'unknown'

  const titles = painSignals.map((s) => (s.title ?? '').trim()).filter(Boolean)
  if (titles.length === 0) return 'unknown'

  let recurringCount = 0
  let oncePerYearCount = 0
  let seasonalCount = 0
  for (const title of titles) {
    const hint = classifyFrequencyText(title)
    if (hint === 'recurring') recurringCount++
    else if (hint === 'once_per_year') oncePerYearCount++
    else if (hint === 'seasonal') seasonalCount++
  }

  if (
    oncePerYearCount >= 2 &&
    oncePerYearCount > recurringCount &&
    oncePerYearCount >= seasonalCount
  ) {
    return 'once_per_year'
  }
  if (recurringCount > oncePerYearCount && recurringCount >= 2 && recurringCount >= seasonalCount) {
    return 'recurring'
  }
  if (seasonalCount >= 2 && seasonalCount > oncePerYearCount && seasonalCount > recurringCount) {
    return 'seasonal'
  }
  return 'unknown'
}

const LIVE_EXTERNAL_FETCH_RE =
  /\b(?:crawl(?:er|ing)?|scrap(?:e|er|ing)|fetch(?:er|ing)?|live\s+url|website\s+audit|site\s+audit|uptime|http\s+headers?|headers?\s+(?:checker|audit|inspector)|dns\s+(?:lookup|check|audit|monitor)|ssl\s+(?:check|monitor|audit)|backlink|serp\s+(?:check|monitor|tracker)|price\s+check(?:er|ing)?|store\s+audit)\b/i

const WAYBACK_OR_HISTORY_RE =
  /\b(?:wayback|archive\.org|historical\s+snapshot|changelog\s+diff|history\s+diff|snapshot\s+diff|version\s+history)\b/i

const EXTERNAL_REGULATORY_DB_RE =
  /\b(?:fda|ftc|gdpr|hipaa|wcag|ada\s+compliance|soc\s*2|iso\s*\d{4,5}|iso\s+compliance|sec\s+filing|epa|osha|regulatory|compliance\s+database|legal\s+statute)\b/i

const RECURRING_MONITOR_HOOK_RE =
  /\b(?:monitor(?:ing)?|patrol|weekly|daily|alert(?:s|ing)?|watch(?:er|ing)?|continuous|recurring|scheduled|cron|digest)\b/i

const STATIC_FORM_GENERATOR_RE =
  /\b(?:(?:privacy|return|refund|cookie|shipping)\s+policy|(?:legal\s+)?disclaimer|template|bio|slogan|caption|(?:ad|sales|marketing|website)\s+copy|cover\s+letter|resignation\s+letter|letter|resume|email\s+copy|prompt|business\s+name|brand\s+name|contract|checklist|meta\s+tag|robots[\s.]?txt|llms[\s.]?txt|schema(?:\s+markup)?|faq|terms(?:\s+of\s+(?:service|use)|\s+and\s+conditions)?)\s+(?:generator|builder|maker|writer|creator|template)\b|\b(?:policy|disclaimer|bio|slogan|caption|cover\s+letter|email\s+copy|prompt|business\s+name|meta\s+tag|robots[\s.]?txt|llms[\s.]?txt|faq|terms)\s+generator\b|\b(?:resume|cover\s+letter)\s+builder\b/i

export function inferFirstPartyEvidenceSignals(
  seed: string,
  painSignals?: ReadonlyArray<{ title?: string }>,
  explicit?: Partial<FirstPartyEvidenceSignals>,
): FirstPartyEvidenceSignals {
  const normalizedSeed = normalizeFrequencyInput(seed)
  const painText = (painSignals ?? [])
    .map((s) => normalizeFrequencyInput(s.title ?? ''))
    .filter(Boolean)
    .join(' ')
  const combined = `${normalizedSeed} ${painText}`.trim()

  const hasLiveExternalFetch =
    explicit?.has_live_external_fetch ?? LIVE_EXTERNAL_FETCH_RE.test(combined)
  const hasWaybackOrHistory =
    explicit?.has_wayback_or_history ?? WAYBACK_OR_HISTORY_RE.test(combined)
  const hasExternalRegulatoryDb =
    explicit?.has_external_regulatory_db ?? EXTERNAL_REGULATORY_DB_RE.test(combined)
  const hasRecurringMonitorHook =
    explicit?.has_recurring_monitor_hook ?? RECURRING_MONITOR_HOOK_RE.test(combined)
  const looksLikeStaticFormGenerator =
    explicit?.looks_like_static_form_generator ?? STATIC_FORM_GENERATOR_RE.test(normalizedSeed)

  const hasExternalEvidence =
    hasLiveExternalFetch || hasWaybackOrHistory || hasExternalRegulatoryDb
  const moatVerified =
    explicit?.moat_verified ?? (hasExternalEvidence && hasRecurringMonitorHook)

  return {
    has_live_external_fetch: hasLiveExternalFetch,
    has_wayback_or_history: hasWaybackOrHistory,
    has_external_regulatory_db: hasExternalRegulatoryDb,
    has_recurring_monitor_hook: hasRecurringMonitorHook,
    looks_like_static_form_generator: looksLikeStaticFormGenerator,
    moat_verified: moatVerified,
  }
}

function normalizeOverlapRatio(score: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0
  return score > 1 ? Math.min(1, score / 100) : score
}

export function isStrongSoftConflict(sc: PortfolioSoftConflict): boolean {
  return (
    Boolean(sc.site?.trim()) &&
    (normalizeOverlapRatio(sc.overlap_score) >= 0.75 ||
      sc.match_type === 'competitor_overlap' ||
      sc.source === 'tracked_competitor')
  )
}

export function evaluateCommercialKillGates(
  input: CommercialKillGatesInput,
): CommercialViabilityAssessment {
  const serpDegraded = Boolean(input.serpDegraded)
  const freeIncumbentKillers = serpDegraded
    ? detectFreeIncumbentKillers([])
    : detectFreeIncumbentKillers(input.serpResults)
  const usageFrequencyHint = inferUsageFrequencyHint(input.seed, input.painSignals)
  const cpcUsd = input.keywordMetrics?.cpc_usd
  const cpcTrapWarning =
    !serpDegraded &&
    typeof cpcUsd === 'number' &&
    Number.isFinite(cpcUsd) &&
    cpcUsd >= 15 &&
    (freeIncumbentKillers.free_killer_count >= 1 || !freeIncumbentKillers.has_indie_on_page1)

  const sortedSoftConflicts = (input.softConflicts ?? [])
    .filter((sc) => Boolean(sc.site?.trim()))
    .slice()
    .sort(
      (a, b) =>
        normalizeOverlapRatio(b.overlap_score) - normalizeOverlapRatio(a.overlap_score) ||
        a.site.localeCompare(b.site),
    )

  const strongMergeCandidates = sortedSoftConflicts.filter((sc) => isStrongSoftConflict(sc))
  const moderateMergeCandidates = sortedSoftConflicts.filter(
    (sc) => !isStrongSoftConflict(sc) && normalizeOverlapRatio(sc.overlap_score) >= 0.45,
  )

  const topStrongMerge = strongMergeCandidates[0] ?? null
  const topModerateMerge = moderateMergeCandidates[0] ?? null
  let mergeRecommendedProject = topStrongMerge ? topStrongMerge.site.trim() : null
  let mergeRecommendation = mergeRecommendedProject ? `MERGE_INTO:${mergeRecommendedProject}` : null

  const killGateFailures: CommercialKillGateFailure[] = []
  const firstPartyEvidence = inferFirstPartyEvidenceSignals(
    input.seed,
    input.painSignals,
    input.firstPartyEvidence,
  )
  const trendsEvergreen = input.trendsEvergreen ?? null
  const expectsSub = input.siteType === 'ai_tool' || input.expectsSubscription === true

  if (!serpDegraded && freeIncumbentKillers.high_free_substitution_risk) {
    killGateFailures.push({
      code: 'FREE_INCUMBENT_KILLER',
      severity: 'blocker',
      reason: `Top-5 SERP contains ${freeIncumbentKillers.top5_free_killer_count} zero-login free official/giant utilities (${freeIncumbentKillers.free_killer_domains.slice(0, 5).join(', ')}); default NO-GO unless you have an unmistakable workflow moat (batch, hosted MCP, client approval link, or zero-upload privacy).`,
    })
  }

  if (usageFrequencyHint === 'once_per_year') {
    if (expectsSub) {
      killGateFailures.push({
        code: 'LOW_FREQUENCY_SUBSCRIPTION_MISMATCH',
        severity: 'blocker',
        reason: `"${input.seed}" is a once-per-year / setup-once utility; recurring subscription billing (ai_tool) will suffer severe churn. Switch to one-time unlock, ads, lead-gen capture, or skip.`,
      })
    } else if (input.siteType !== 'game_portal') {
      killGateFailures.push({
        code: 'LOW_FREQUENCY_SUBSCRIPTION_MISMATCH',
        severity: 'warning',
        reason: `"${input.seed}" looks like a low-frequency (once-per-year) utility; avoid monthly subscriptions and validate one-time pack, ad RPM, or lead-gen conversion instead.`,
      })
    }
  }

  if (expectsSub && firstPartyEvidence.looks_like_static_form_generator && !firstPartyEvidence.moat_verified) {
    killGateFailures.push({
      code: 'STATIC_FORM_NO_MOAT_SUBSCRIPTION',
      severity: 'blocker',
      reason: `"${input.seed}" looks like a static-form text generator lacking external first-party evidence (live fetch, Wayback/history, or regulatory DB) and a recurring monitor hook; monthly subscription billing is blocked.`,
    })
  }

  if (trendsEvergreen && (trendsEvergreen.classification === 'short_pulse' || trendsEvergreen.pulse_detected)) {
    const pulseHubCandidate =
      mergeRecommendedProject ??
      topModerateMerge?.site.trim() ??
      (input.personaHubCandidate?.trim() || null)
    if (pulseHubCandidate) {
      mergeRecommendedProject = pulseHubCandidate
      mergeRecommendation = `MERGE_INTO:${pulseHubCandidate}`
    }
    killGateFailures.push({
      code: 'SHORT_PULSE_TREND_ONLY',
      severity: 'blocker',
      reason: pulseHubCandidate
        ? `${mergeRecommendation} — 5-year Google Trends shows a short viral pulse (${trendsEvergreen.active_peak_weeks} active week(s) < 6; median=${trendsEvergreen.median_value}, peak=${trendsEvergreen.peak_value}). Capture inside existing hub "${pulseHubCandidate}" as /tools/<slug> rather than running standalone project init.`
        : `5-year Google Trends shows a short viral pulse (${trendsEvergreen.active_peak_weeks} active week(s) < 6; median=${trendsEvergreen.median_value}, peak=${trendsEvergreen.peak_value}) with no matching hub site; standalone domain launch is blocked.`,
    })
  } else if (
    trendsEvergreen &&
    (trendsEvergreen.classification === 'declining' || trendsEvergreen.declining_detected)
  ) {
    killGateFailures.push({
      code: 'DECLINING_TREND_DEMAND',
      severity: 'blocker',
      reason: `5-year Google Trends shows ${trendsEvergreen.consecutive_declining_peak_years} consecutive declining annual peak year(s) (${trendsEvergreen.reason}); standalone build is blocked.`,
    })
  }

  if (cpcTrapWarning) {
    killGateFailures.push({
      code: 'HIGH_CPC_LEADGEN_TRAP',
      severity: 'warning',
      reason: `High CPC ($${cpcUsd!.toFixed(2)}) paired with ${freeIncumbentKillers.free_killer_count} free incumbent(s)${freeIncumbentKillers.has_indie_on_page1 ? '' : ' and zero indie domains on Page 1'} indicates enterprise lead-gen ads rather than standalone tool willingness-to-pay.`,
    })
  }

  if (topStrongMerge && mergeRecommendedProject && mergeRecommendation) {
    const overlapPct = Math.round(normalizeOverlapRatio(topStrongMerge.overlap_score) * 100)
    const matchedSummary =
      topStrongMerge.matched_terms.length > 0
        ? `: ${topStrongMerge.matched_terms.slice(0, 3).join(', ')}`
        : ''
    killGateFailures.push({
      code: 'MERGE_BEFORE_MINT',
      severity: 'blocker',
      reason: `${mergeRecommendation} — strong fleet overlap (${overlapPct}% via ${topStrongMerge.source}${matchedSummary}) with existing site "${mergeRecommendedProject}". Ship under existing domain (/tools/<slug>) first instead of minting a brand-new domain.`,
    })
  } else if (topModerateMerge) {
    const overlapPct = Math.round(normalizeOverlapRatio(topModerateMerge.overlap_score) * 100)
    const matchedSummary =
      topModerateMerge.matched_terms.length > 0
        ? `: ${topModerateMerge.matched_terms.slice(0, 3).join(', ')}`
        : ''
    killGateFailures.push({
      code: 'MERGE_BEFORE_MINT',
      severity: 'warning',
      reason: `Moderate fleet overlap (${overlapPct}% via ${topModerateMerge.source}${matchedSummary}) with existing site "${topModerateMerge.site.trim()}". Review whether to incubate under the existing domain before minting a new site.`,
    })
  }

  const zeroRevCount = input.zeroRevenueProdSitesCount
  const wipFreezeTriggered =
    Boolean(input.wipFreezeActive) ||
    (typeof zeroRevCount === 'number' && Number.isFinite(zeroRevCount) && zeroRevCount >= 3)
  if (wipFreezeTriggered) {
    killGateFailures.push({
      code: 'PORTFOLIO_WIP_FREEZE',
      severity: 'blocker',
      reason: `Portfolio WIP freeze active${typeof zeroRevCount === 'number' && Number.isFinite(zeroRevCount) ? ` (${zeroRevCount} zero-revenue production sites >= 3)` : ''}; do not launch new standalone domains until existing production sites convert or are consolidated.`,
    })
  }

  if (
    input.competitorSpy &&
    !input.competitorSpy.blocked_by_waf &&
    !input.competitorSpy.unverified &&
    input.competitorSpy.free_utility_threat === true
  ) {
    killGateFailures.push({
      code: 'COMPETITOR_FREE_UTILITY_THREAT',
      severity: 'warning',
      reason: `Inspected competitor (${input.competitorSpy.url}) operates as a free utility without a visible paywall (monetization_tier=${input.competitorSpy.monetization_tier}); validate direct willingness-to-pay and workflow moat before building.`,
    })
  }

  const userPainCount =
    input.painSignals !== undefined
      ? input.painSignals.filter((s) => s.signal_kind !== 'supply_repo').length
      : Math.max(0, input.painSignalCount ?? 0)
  const searchVolume = input.keywordMetrics?.search_volume
  const hasStrongSerpWeakness =
    !serpDegraded &&
    typeof input.serpWeaknessScore === 'number' &&
    input.serpWeaknessScore >= 65

  if (typeof searchVolume === 'number' && Number.isFinite(searchVolume) && searchVolume === 0) {
    killGateFailures.push({
      code: 'TINY_SEARCH_DEMAND',
      severity: userPainCount < 3 ? 'blocker' : 'warning',
      reason: `Zero monthly search volume (0/mo) with ${userPainCount} non-supply user pain signal(s); SEO acquisition is non-viable without a verified keyword cluster or explicit non-SEO distribution channel.`,
    })
  } else if (
    typeof searchVolume === 'number' &&
    Number.isFinite(searchVolume) &&
    searchVolume < 300 &&
    userPainCount < 3
  ) {
    killGateFailures.push({
      code: 'TINY_SEARCH_DEMAND',
      severity: searchVolume < 100 ? 'blocker' : 'warning',
      reason: `Low monthly search demand (${searchVolume}/mo < 300) with weak user pain (${userPainCount} non-supply signal(s)); require a 15-30 keyword cluster (>=3,000/mo) or an explicit non-SEO distribution channel.`,
    })
  } else if (
    searchVolume === undefined &&
    typeof input.suggestionsCount === 'number' &&
    Number.isFinite(input.suggestionsCount) &&
    input.suggestionsCount < 3 &&
    userPainCount === 0 &&
    !hasStrongSerpWeakness
  ) {
    killGateFailures.push({
      code: 'TINY_SEARCH_DEMAND',
      severity: 'warning',
      reason: `Weak zero-cost demand signals (${input.suggestionsCount} autocomplete suggestion(s) and 0 non-supply pain signals without OpenSEO volume); verify a 15-30 keyword OpenSEO cluster (>=3,000/mo) or an explicit non-SEO distribution channel.`,
    })
  }

  const trademarkClean = input.trademarkClean ?? true
  const hasHardPortfolioConflict = (input.portfolioConflicts?.length ?? 0) > 0
  const hasMergeBlocker = killGateFailures.some(
    (f) => f.severity === 'blocker' && f.code === 'MERGE_BEFORE_MINT',
  )
  const hasShortPulseBlocker = killGateFailures.some(
    (f) => f.severity === 'blocker' && f.code === 'SHORT_PULSE_TREND_ONLY',
  )
  const hasShortPulseWithHub = hasShortPulseBlocker && Boolean(mergeRecommendedProject)
  const hasNonMergeNonWipBlocker = killGateFailures.some(
    (f) =>
      f.severity === 'blocker' &&
      f.code !== 'MERGE_BEFORE_MINT' &&
      f.code !== 'PORTFOLIO_WIP_FREEZE' &&
      !(f.code === 'SHORT_PULSE_TREND_ONLY' && hasShortPulseWithHub),
  )
  const hasWipFreezeBlocker = killGateFailures.some(
    (f) => f.severity === 'blocker' && f.code === 'PORTFOLIO_WIP_FREEZE',
  )
  const hasAnyWarning = killGateFailures.some((f) => f.severity === 'warning')
  const highKdSaturated =
    typeof input.keywordMetrics?.keyword_difficulty === 'number' &&
    input.keywordMetrics.keyword_difficulty >= 55
  const serpHeavilySaturated =
    !serpDegraded &&
    input.serpResults.length >= 5 &&
    typeof input.serpWeaknessScore === 'number' &&
    input.serpWeaknessScore <= 30
  const lowScore = typeof input.opportunityScore === 'number' && input.opportunityScore < 50
  const noAvailableDomains =
    typeof input.availableDomainsCount === 'number' && input.availableDomainsCount <= 0

  let commercialVerdict: CommercialVerdict = 'go'
  if (!trademarkClean || hasNonMergeNonWipBlocker || hasHardPortfolioConflict) {
    commercialVerdict = 'no_go'
  } else if (hasMergeBlocker || hasShortPulseWithHub) {
    // Allow merge_into_existing even when PORTFOLIO_WIP_FREEZE is active (shipping under existing domain)
    commercialVerdict = 'merge_into_existing'
  } else if (hasWipFreezeBlocker) {
    commercialVerdict = 'no_go'
  } else if (
    input.portfolioUnverified ||
    hasAnyWarning ||
    serpDegraded ||
    highKdSaturated ||
    serpHeavilySaturated ||
    lowScore ||
    noAvailableDomains
  ) {
    commercialVerdict = 'watch'
  }

  const preferredHub =
    mergeRecommendedProject ??
    topModerateMerge?.site.trim() ??
    (input.personaHubCandidate?.trim() || null)
  const personaHubDefault: PersonaHubDefaultRecommendation = {
    preferred_hub: preferredHub,
    action: mergeRecommendedProject
      ? 'merge_into_hub'
      : preferredHub
        ? 'incubate_then_graduate_s5'
        : 'standalone_after_validation',
    graduation_criteria:
      'Incubate as /tools/<slug> inside the matched persona hub first; standalone domain spin-out is an S5 graduation action unlocked only after verified organic clicks + upgrade_intent.',
  }

  return {
    free_incumbent_killers: freeIncumbentKillers,
    usage_frequency_hint: usageFrequencyHint,
    cpc_trap_warning: cpcTrapWarning,
    merge_recommended_project: mergeRecommendedProject,
    merge_recommendation: mergeRecommendation,
    kill_gate_failures: killGateFailures,
    commercial_verdict: commercialVerdict,
    ...(trendsEvergreen ? { trends_evergreen: trendsEvergreen } : {}),
    first_party_evidence: firstPartyEvidence,
    persona_hub_default: personaHubDefault,
  }
}

const B2B_PROCUREMENT_RE =
  /\b(?:invoice|invoicing|reconciliation|bookkeeping|payroll|compliance|vendor|procurement|audit|client|agency|b2b|accountant|onboarding|intake|tax|billing|expense|erp|crm|rfp|soc\s*2|hipaa|gdpr|wcag|label\s+compliance|product\s+feed|catalog\s+feed|deliverability|dmarc)\b/i

function inferBuyerPersona(seed: string, siteType: string, painSignals: ReadonlyArray<{ title?: string }>): string {
  const combined = `${seed} ${painSignals.map((p) => p.title ?? '').join(' ')}`
  if (siteType === 'game_portal') {
    return 'Browser casual/puzzle players (ad-supported or portal retention)'
  }
  if (B2B_PROCUREMENT_RE.test(combined)) {
    return 'B2B ops / finance / compliance buyer with recurring workflow pain'
  }
  if (siteType === 'ai_tool') {
    return 'Prosumer or SMB operator paying for repeated AI-assisted output'
  }
  return 'Self-serve web utility user (buyer persona unconfirmed — verify before building)'
}

function extractCleanMergeTarget(raw?: string | null): string | null {
  if (!raw) return null
  const cleaned = raw
    .trim()
    .replace(/^local:/, '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/:\/.*$/, '')
    .trim()
  return cleaned || null
}

function buildGatherEvidenceCommand(
  missingEvidence: readonly string[],
  input: ProductDemandDecisionInput,
): string | null {
  if (missingEvidence.includes('live_serp_results')) {
    return `aisaaskit discover serp --query "${input.seed}" --json`
  }
  if (missingEvidence.includes('portfolio_collision_check')) {
    return 'aisaaskit whoami --env production --remote --json'
  }
  if (missingEvidence.includes('pain_mining_signals')) {
    return `aisaaskit discover pain --query "${input.seed}" --json`
  }
  if (missingEvidence.includes('search_autocomplete_data')) {
    return `aisaaskit discover suggest --query "${input.seed}" --expand --json`
  }
  if (missingEvidence.includes('verified_search_volume')) {
    return `aisaaskit discover keywords --queries "${input.seed}" --json`
  }
  if (missingEvidence.includes('competitor_pricing_inspection') && input.competitorSpy?.url) {
    return `aisaaskit discover spy --url "${input.competitorSpy.url}" --json`
  }
  return `aisaaskit discover serp --query "${input.seed}" --json`
}

export function evaluateProductDemandDecision(
  input: ProductDemandDecisionInput,
): OpportunityDecision {
  const sourceDate = input.sourceDate ?? new Date().toISOString().slice(0, 10)
  const userPainCount = input.painSignals.filter((s) => s.signal_kind !== 'supply_repo').length
  const searchVolume = input.keywordMetrics?.search_volume
  const hasVerifiedSearchVolume =
    typeof searchVolume === 'number' && Number.isFinite(searchVolume)
  const hasSuggestFailure = (input.suggestErrors?.length ?? 0) > 0 && input.suggestionsCount === 0
  const hasPainDegraded = Boolean(input.painDegraded)
  const hasCompetitorUnverified = Boolean(
    input.competitorSpy && (input.competitorSpy.blocked_by_waf || input.competitorSpy.unverified),
  )

  const missingEvidence: string[] = []
  if (input.serpDegraded) missingEvidence.push('live_serp_results')
  if (hasSuggestFailure) missingEvidence.push('search_autocomplete_data')
  if (hasPainDegraded) missingEvidence.push('pain_mining_signals')
  if (!hasVerifiedSearchVolume) missingEvidence.push('verified_search_volume')
  if (input.portfolioUnverified) missingEvidence.push('portfolio_collision_check')
  if (hasCompetitorUnverified) missingEvidence.push('competitor_pricing_inspection')

  const researchStatus: DiscoveryResearchStatus =
    input.serpDegraded ||
    hasSuggestFailure ||
    hasPainDegraded ||
    Boolean(input.portfolioUnverified) ||
    (!hasVerifiedSearchVolume && input.suggestionsCount === 0 && userPainCount === 0)
      ? 'incomplete'
      : 'completed'

  const hasStrongSerpWeakness = !input.serpDegraded && input.serpWeaknessScore >= 65
  const evidenceStrength: EvidenceStrength =
    input.serpDegraded ||
    hasSuggestFailure ||
    (!hasVerifiedSearchVolume && input.suggestionsCount < 3 && userPainCount === 0)
      ? 'insufficient'
      : (hasVerifiedSearchVolume && searchVolume! >= 1000) ||
          (userPainCount >= 3 && !input.serpDegraded) ||
          (hasStrongSerpWeakness && input.suggestionsCount >= 5)
        ? 'strong'
        : input.suggestionsCount >= 3 ||
            userPainCount >= 1 ||
            (hasVerifiedSearchVolume && searchVolume! >= 300)
          ? 'moderate'
          : 'weak'

  const combinedText = `${input.seed} ${input.painSignals.map((p) => p.title ?? '').join(' ')}`
  const hasRecurringProcurement =
    Boolean(input.recurringProcurementSignal) ||
    (input.commercialViability.usage_frequency_hint === 'recurring' &&
      (userPainCount >= 2 || (userPainCount >= 1 && B2B_PROCUREMENT_RE.test(combinedText))))
  const isLowSearchVolume = hasVerifiedSearchVolume && searchVolume! < 300
  const hasConflict =
    input.portfolioConflicts.length > 0 ||
    input.commercialViability.commercial_verdict === 'merge_into_existing'
  const mergeTarget =
    extractCleanMergeTarget(input.commercialViability.merge_recommended_project) ??
    extractCleanMergeTarget(input.portfolioConflicts[0])
  const hasMergeBeforeMintBlocker = input.commercialViability.kill_gate_failures.some(
    (f) => f.severity === 'blocker' && f.code === 'MERGE_BEFORE_MINT',
  )
  const hasShortPulseBlocker = input.commercialViability.kill_gate_failures.some(
    (f) => f.severity === 'blocker' && f.code === 'SHORT_PULSE_TREND_ONLY',
  )
  const shortPulseRoutableToMerge = hasShortPulseBlocker && Boolean(mergeTarget)
  const commercialNonMergeBlockers = input.commercialViability.kill_gate_failures.filter(
    (f) =>
      f.severity === 'blocker' &&
      f.code !== 'MERGE_BEFORE_MINT' &&
      !(f.code === 'SHORT_PULSE_TREND_ONLY' && shortPulseRoutableToMerge),
  )
  const onlyWipFreezeBlocker =
    commercialNonMergeBlockers.length > 0 &&
    commercialNonMergeBlockers.every((f) => f.code === 'PORTFOLIO_WIP_FREEZE')
  const hasCommercialStopBlocker =
    input.commercialViability.free_incumbent_killers.high_free_substitution_risk ||
    (commercialNonMergeBlockers.length > 0 &&
      !(
        onlyWipFreezeBlocker &&
        (hasMergeBeforeMintBlocker || shortPulseRoutableToMerge || input.portfolioConflicts.length > 0)
      ) &&
      !(
        isLowSearchVolume &&
        hasRecurringProcurement &&
        commercialNonMergeBlockers.every((f) => f.code === 'TINY_SEARCH_DEMAND')
      )) ||
    (input.commercialViability.commercial_verdict === 'no_go' &&
      !hasConflict &&
      !(isLowSearchVolume && hasRecurringProcurement))

  const alternatives: string[] = []
  for (const killer of input.commercialViability.free_incumbent_killers.free_killer_domains) {
    alternatives.push(`Free incumbent utility: ${killer}`)
  }
  if (input.competitorSpy && !hasCompetitorUnverified) {
    alternatives.push(
      `Inspected competitor: ${input.competitorSpy.url} (${input.competitorSpy.monetization_tier ?? 'unknown'})`,
    )
  }
  if (alternatives.length === 0) {
    alternatives.push('Manual spreadsheets / ad-hoc scripts / generic free web utilities')
  }

  const friction: string[] = []
  for (const f of input.commercialViability.kill_gate_failures) {
    friction.push(`[${f.code}] ${f.reason}`)
  }
  if (input.commercialViability.cpc_trap_warning) {
    friction.push('High CPC paired with free incumbents suggests enterprise lead-gen ads rather than tool WTP.')
  }
  if (isLowSearchVolume) {
    friction.push(`Low monthly search volume (${searchVolume}/mo < 300) limits pure SEO acquisition; requires direct or partner distribution.`)
  }
  if (!input.verifiedPaymentOrReuseEvidence) {
    friction.push('No verified payment or repeat-usage evidence yet (discovery-stage signals only).')
  }

  const unknowns: string[] = [
    ...missingEvidence,
    ...(input.verifiedPaymentOrReuseEvidence ? [] : ['verified_payment_or_reuse_evidence']),
    ...(input.commercialViability.usage_frequency_hint === 'unknown' ? ['usage_trigger_frequency'] : []),
  ]

  const reasons: string[] = []
  let opportunityVerdict: OpportunityVerdict
  let envelopeVerdict: 'passed' | 'inconclusive' | 'failed'
  let nextAction: OpportunityNextAction
  let lowestCostValidation: string
  let stopCondition: string

  // Priority 1: Trademark conflict ALWAYS stops unconditionally (never merges a trademarked brand).
  if (!input.trademarkClean) {
    opportunityVerdict = 'stop'
    envelopeVerdict = 'failed'
    reasons.push('Trademark conflict detected; do not build or purchase domains under protected brand terms.')
    nextAction = {
      kind: 'stop',
      summary: `Stop on "${input.seed}" due to trademark conflict; choose a generic problem keyword instead.`,
      command: null,
      merge_target: null,
    }
    lowestCostValidation = 'Reframe around a non-trademarked problem statement and re-run zero-cost discovery.'
    stopCondition = 'Immediate stop on trademarked brand names.'
  } else if (hasCommercialStopBlocker) {
    // Priority 2: Commercial stop blockers (FREE_INCUMBENT_KILLER, LOW_FREQUENCY_SUBSCRIPTION_MISMATCH, PORTFOLIO_WIP_FREEZE without merge target, etc.)
    opportunityVerdict = 'stop'
    envelopeVerdict = 'failed'
    const blockerCodes = commercialNonMergeBlockers.map((f) => f.code)
    reasons.push(
      blockerCodes.length > 0
        ? `Commercial kill-gate blocker(s) triggered (${blockerCodes.join(', ')}); standalone launch is not justified.`
        : 'Commercial viability returned no_go; do not initialize a standalone project.',
    )
    if (hasMergeBeforeMintBlocker && mergeTarget) {
      reasons.push(
        `Overlap with existing site "${mergeTarget}" also detected — if narrowed to a defensible sub-feature, incubate inside "${mergeTarget}" rather than minting a standalone site.`,
      )
    }
    nextAction = {
      kind: 'stop',
      summary:
        input.commercialViability.free_incumbent_killers.high_free_substitution_risk
          ? `Stop generic standalone build: top-5 SERP has ${input.commercialViability.free_incumbent_killers.top5_free_killer_count} dominant free incumbent(s) (${input.commercialViability.free_incumbent_killers.free_killer_domains.slice(0, 3).join(', ')}).${hasMergeBeforeMintBlocker && mergeTarget ? ` Only consider a narrow workflow subpage inside "${mergeTarget}" if validated.` : ' Narrow to a defensible paid workflow wedge or drop.'}`
          : `Stop standalone build for "${input.seed}" until commercial kill-gate blockers (${blockerCodes.join(', ') || 'no_go'}) are resolved.${hasMergeBeforeMintBlocker && mergeTarget ? ` Consider incubating inside "${mergeTarget}" instead of a new domain.` : ''}`,
      command: null,
      merge_target: hasMergeBeforeMintBlocker ? mergeTarget : null,
    }
    lowestCostValidation =
      'Only reconsider if 5 target buyers commit to a narrow paid workflow (batch/API/approval/privacy moat) that free incumbents refuse to serve.'
    stopCondition =
      'Stop permanently if free incumbents satisfy >=80% of the job-to-be-done with zero login or if <2 of 5 buyers confirm paid moat value.'
  } else if (hasConflict || shortPulseRoutableToMerge) {
    // Priority 3: Portfolio hard/strong-soft conflict or short-pulse trend routed to hub -> merge_into_existing
    opportunityVerdict = 'merge_into_existing'
    envelopeVerdict = 'failed'
    reasons.push(
      shortPulseRoutableToMerge && mergeTarget
        ? `Short-pulse trend (<6 active weeks) detected; capture traffic via /tools/${input.recommendedSlug} inside existing hub "${mergeTarget}" instead of launching a standalone domain.`
        : mergeTarget
          ? `High overlap with existing portfolio site "${mergeTarget}"; incubate inside existing property instead of minting a standalone domain.`
          : 'Portfolio collision detected; merge into existing site instead of launching a duplicate site.',
    )
    nextAction = {
      kind: 'merge_into_existing',
      summary: mergeTarget
        ? `Incubate "${input.seed}" as /tools/${input.recommendedSlug} inside existing hub "${mergeTarget}" instead of initializing a new standalone domain; standalone domain spin-out is an S5 graduation step only after real organic clicks + upgrade_intent.`
        : `Review existing portfolio overlap (${input.portfolioConflicts.join(', ')}) and merge into the existing site.`,
      command: null,
      merge_target: mergeTarget,
    }
    lowestCostValidation = mergeTarget
      ? `Ship a lightweight /tools/${input.recommendedSlug} subpage inside "${mergeTarget}" first; consider S5 standalone domain spin-out only after real organic clicks + upgrade_intent prove durable separation.`
      : 'Audit overlapping portfolio site pages and ship inside the highest-authority existing domain before considering S5 standalone spin-out.'
    stopCondition = 'Stop standalone domain creation unless S5 subpage data proves sustained organic clicks, upgrade_intent, and distinct buyer ICP.'
  } else if (researchStatus === 'incomplete') {
    opportunityVerdict = 'watch'
    envelopeVerdict = 'inconclusive'
    reasons.push(
      `Research is incomplete (missing: ${missingEvidence.join(', ')}); cannot justify project init or domain purchase from missing search data.`,
    )
    nextAction = {
      kind: 'gather_evidence',
      summary: `Gather missing evidence (${missingEvidence.join(', ')}) before making a build decision; do not purchase a domain or run project init yet.`,
      command: buildGatherEvidenceCommand(missingEvidence, input),
      merge_target: null,
    }
    lowestCostValidation = `Re-collect missing discovery evidence (${missingEvidence.join(', ')}) without buying a domain or triggering paid outreach.`
    stopCondition = 'Stop if verified search volume is <300/mo without recurring B2B procurement or if top-5 SERP is dominated by free official tools.'
  } else if (isLowSearchVolume && hasRecurringProcurement) {
    opportunityVerdict = 'validate_first'
    envelopeVerdict = 'inconclusive'
    reasons.push(
      `Low SEO search volume (${searchVolume}/mo) but clear recurring procurement signal (${input.commercialViability.usage_frequency_hint}, ${userPainCount} pain signal(s)); validate direct buyer willingness-to-pay before building.`,
    )
    nextAction = {
      kind: 'validate_demand',
      summary: `Validate recurring buyer willingness-to-pay directly for "${input.seed}" (low SEO volume ${searchVolume}/mo rules out SEO-only launch; test concierge delivery with 5 target buyers before project init).`,
      command: null,
      merge_target: null,
    }
    lowestCostValidation =
      'Run 5 manual/concierge buyer validations (sample output + explicit price/frequency check) with target B2B buyers before buying a domain or writing product code.'
    stopCondition =
      'Stop if <2 of 5 interviewed buyers confirm recurring monthly/weekly need and willingness to pay within 14 days.'
  } else if (
    input.commercialViability.commercial_verdict === 'watch' ||
    input.recommendation === 'watch'
  ) {
    opportunityVerdict = 'watch'
    envelopeVerdict = 'inconclusive'
    reasons.push(
      input.commercialViability.kill_gate_failures.length > 0
        ? `Watchlist status due to unresolved commercial warning(s): ${input.commercialViability.kill_gate_failures.map((f) => f.code).join(', ')}.`
        : `Watchlist status (opportunity_score=${input.opportunityScore}, available_domains=${input.availableDomainsCount}); insufficient conviction to initialize a new project.`,
    )
    nextAction = {
      kind: 'validate_demand',
      summary: `Keep "${input.seed}" on watchlist; narrow scope or resolve warnings (${input.commercialViability.kill_gate_failures.map((f) => f.code).join(', ') || 'weak demand / domain availability'}) before running project init.`,
      command: `aisaaskit discover pain --query "${input.seed}" --json`,
      merge_target: null,
    }
    lowestCostValidation =
      'Collect direct buyer pain quotes, narrow to a recurring workflow wedge, and verify non-saturated long-tail queries before domain purchase.'
    stopCondition =
      'Stop if narrowing does not remove free-competitor substitution risk or fails to uncover >=3 concrete recurring buyer pain points.'
  } else if (!hasVerifiedSearchVolume) {
    opportunityVerdict = 'validate_first'
    envelopeVerdict = 'inconclusive'
    reasons.push(
      'Zero-cost SERP and demand signals are positive, but external search volume / KD / CPC are still unverified; verify before committing to domain purchase or project init.',
    )
    nextAction = {
      kind: 'validate_demand',
      summary: `Verify keyword volume, KD, and CPC for "${input.seed}" (and confirm buyer frequency/WTP) before initializing or buying a domain.`,
      command: `aisaaskit discover keywords --queries "${input.seed}" --json`,
      merge_target: null,
    }
    lowestCostValidation =
      'Verify keyword cluster volume/KD/CPC and confirm buyer willingness-to-pay on the core deliverable before domain purchase.'
    stopCondition =
      'Stop if verified KD >= 55, verified cluster volume < 300/mo without recurring B2B channel, or free incumbents dominate the narrowed intent.'
  } else {
    opportunityVerdict = 'proceed'
    envelopeVerdict = 'passed'
    reasons.push(
      `Verified search demand (${searchVolume}/mo), clean SERP, zero portfolio/trademark conflicts, and available domain (${input.bestDomain ?? 'candidate available'}).`,
    )
    const initCmd = input.bestDomain
      ? `aisaaskit project init ${input.recommendedSlug} --template ${input.templateName} --domain ${input.bestDomain}`
      : `aisaaskit project init ${input.recommendedSlug} --template ${input.templateName}`
    nextAction = {
      kind: 'proceed_init',
      summary: `Proceed to scaffold "${input.recommendedSlug}" and validate first real user delivery + conversion.`,
      command: initCmd,
      merge_target: null,
    }
    lowestCostValidation =
      'Scaffold lean MVP, ship to sandbox, and validate first-value completion and willingness-to-pay with real target users.'
    stopCondition =
      'Pause investment if first 20 target users show <15% first-value completion or zero repeat/paid conversion intent.'
  }

  return {
    research_status: researchStatus,
    opportunity_verdict: opportunityVerdict,
    evidence_strength: evidenceStrength,
    envelope_verdict: envelopeVerdict,
    missing_evidence: missingEvidence,
    reasons,
    next_action: nextAction,
    validation_profile: {
      buyer_persona: inferBuyerPersona(input.seed, input.siteType, input.painSignals),
      trigger_frequency: input.commercialViability.usage_frequency_hint,
      alternatives,
      willingness_to_pay_friction: friction,
      source_date: sourceDate,
      unknowns: Array.from(new Set(unknowns)),
      lowest_cost_validation: lowestCostValidation,
      stop_condition: stopCondition,
      verified_payment_or_reuse_evidence: Boolean(input.verifiedPaymentOrReuseEvidence),
    },
  }
}
