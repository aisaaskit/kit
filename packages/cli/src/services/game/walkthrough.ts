import { EXIT_CODES, type ExitCode, type Verdict } from '@aisaaskit/contracts'
import type { GameRegistryEntry } from '@aisaaskit/game-sdk'

export interface RecommendationGraphReport {
  ok: boolean
  entrySlugs: string[]
  reachableSlugs: string[]
  unreachableSlugs: string[]
  brokenReferences: Array<{ from: string; to: string }>
  selfLoops: string[]
  deadEndSlugs: string[]
}

/**
 * Graph-reachability island detector for the Play Next recommendation graph.
 * Ensures zero unreachable orphan island games among active non-kids games.
 */
export function detectOrphanGames(
  games: readonly GameRegistryEntry[],
  entrySlugs?: readonly string[],
): RecommendationGraphReport {
  const activeGames = games.filter((g) => !g.archived && !g.kids)
  const bySlug = new Map<string, GameRegistryEntry>()
  for (const game of activeGames) {
    bySlug.set(game.slug, game)
  }

  const brokenReferences: Array<{ from: string; to: string }> = []
  const selfLoops: string[] = []
  const deadEndSlugs: string[] = []

  for (const game of activeGames) {
    const validTargets: string[] = []
    const playNextList = Array.isArray(game.playNext) ? game.playNext : []
    for (const nextSlug of playNextList) {
      if (nextSlug === game.slug) {
        selfLoops.push(game.slug)
      } else if (!bySlug.has(nextSlug)) {
        brokenReferences.push({ from: game.slug, to: nextSlug })
      } else {
        validTargets.push(nextSlug)
      }
    }
    if (activeGames.length > 1 && validTargets.length === 0) {
      deadEndSlugs.push(game.slug)
    }
  }

  let seeds: string[]
  if (entrySlugs && entrySlugs.length > 0) {
    seeds = entrySlugs.filter((slug) => bySlug.has(slug))
  } else {
    const featured = activeGames.filter((g) => g.featured).map((g) => g.slug)
    seeds = featured.length > 0 ? featured : activeGames.length > 0 ? [activeGames[0].slug] : []
  }

  const visited = new Set<string>()
  const queue: string[] = [...seeds]
  for (const seed of seeds) visited.add(seed)

  while (queue.length > 0) {
    const current = queue.shift()!
    const entry = bySlug.get(current)
    if (!entry) continue
    const playNextList = Array.isArray(entry.playNext) ? entry.playNext : []
    for (const neighbor of playNextList) {
      if (bySlug.has(neighbor) && !visited.has(neighbor)) {
        visited.add(neighbor)
        queue.push(neighbor)
      }
    }
  }

  const reachableSlugs = [...visited].sort()
  const unreachableSlugs = activeGames
    .map((g) => g.slug)
    .filter((slug) => !visited.has(slug))
    .sort()

  const ok =
    unreachableSlugs.length === 0 &&
    brokenReferences.length === 0 &&
    selfLoops.length === 0

  return {
    ok,
    entrySlugs: [...seeds].sort(),
    reachableSlugs,
    unreachableSlugs,
    brokenReferences,
    selfLoops: [...new Set(selfLoops)].sort(),
    deadEndSlugs: deadEndSlugs.sort(),
  }
}

export interface ViewportCheck {
  name: 'desktop' | 'mobile'
  width: number
  height: number
  canvasVisibleInInitialViewport: boolean
  horizontalOverflowPx: number
}

export interface WalkthroughEvidence {
  slug: string
  target: 'web' | 'portal' | 'minigame'
  qaTagged: boolean
  gameReadyFired: boolean
  gameReadyDurationMs: number
  consoleErrors: readonly string[]
  webglErrors: readonly string[]
  pausedOnBlur: boolean
  audioMutedOnBlur: boolean
  resumeButtonVisibleInViewport: boolean
  resumedOnClick: boolean
  keyScrollDelta: { space: number; arrowDown: number; arrowUp: number }
  asyncClsScore: number
  canvasNonBlank?: boolean
  canvasDistinctColors?: number
  screenshots?: readonly string[]
  viewports?: readonly ViewportCheck[]
  gamesCatalog?: readonly GameRegistryEntry[]
  entrySlugs?: readonly string[]
}

export interface WalkthroughAssertion {
  id:
    | 'QA_TAG_HYGIENE'
    | 'FIRST_SCREEN_VISIBLE'
    | 'CANVAS_NOT_BLANK'
    | 'GAME_READY_TIMEOUT'
    | 'ZERO_CONSOLE_WEBGL_ERRORS'
    | 'BLUR_PAUSE_AND_RESUME'
    | 'KEY_SCROLL_PREVENTED'
    | 'ASYNC_CLS_ZERO'
    | 'PLAY_NEXT_GRAPH_REACHABLE'
  passed: boolean
  message: string
  details?: Record<string, unknown>
}

export interface WalkthroughReport {
  ok: boolean
  exitCode: ExitCode
  verdict: Verdict
  slug: string
  target: 'web' | 'portal' | 'minigame'
  passed: number
  failed: number
  assertions: WalkthroughAssertion[]
  graphReport: RecommendationGraphReport | null
  screenshots?: string[]
}

export interface WalkthroughThresholds {
  maxGameReadyMs?: number
  maxCls?: number
}

export function validateGameWalkthrough(
  evidence: WalkthroughEvidence,
  thresholds: WalkthroughThresholds = {},
): WalkthroughReport {
  const maxGameReadyMs = thresholds.maxGameReadyMs ?? 8000
  const maxCls = thresholds.maxCls ?? 0
  const assertions: WalkthroughAssertion[] = []

  // 1. QA tag hygiene
  assertions.push({
    id: 'QA_TAG_HYGIENE',
    passed: evidence.qaTagged === true,
    message: evidence.qaTagged
      ? 'Walkthrough traffic properly tagged with QA marker (?utm_source=qa)'
      : 'Walkthrough missing QA marker (risk of polluting production analytics)',
  })

  // 2. First screen canvas visibility & zero horizontal overflow (desktop 1366x900 / mobile 390x844)
  if (evidence.viewports && evidence.viewports.length > 0) {
    const failingViewports = evidence.viewports.filter(
      (vp) => !vp.canvasVisibleInInitialViewport || vp.horizontalOverflowPx > 0,
    )
    assertions.push({
      id: 'FIRST_SCREEN_VISIBLE',
      passed: failingViewports.length === 0,
      message:
        failingViewports.length === 0
          ? `Core game canvas visible above the fold with zero horizontal overflow across ${evidence.viewports.length} viewports`
          : `Viewport layout violation on: ${failingViewports.map((v) => `${v.name}(${v.width}x${v.height})`).join(', ')}`,
      details: { viewports: evidence.viewports },
    })
  }

  // 2b. Optional anti-blank canvas check (populated by live Playwright pixel sampling)
  if (evidence.canvasNonBlank !== undefined) {
    const distinctColors = evidence.canvasDistinctColors ?? (evidence.canvasNonBlank ? 2 : 1)
    const nonBlankOk = evidence.canvasNonBlank === true && distinctColors >= 2
    assertions.push({
      id: 'CANVAS_NOT_BLANK',
      passed: nonBlankOk,
      message: nonBlankOk
        ? `Canvas rendered non-blank visuals (${distinctColors} distinct sampled colors)`
        : `Canvas rendered blank or solid-color frame (${distinctColors} distinct sampled color(s))`,
      details: {
        canvasNonBlank: evidence.canvasNonBlank,
        canvasDistinctColors: distinctColors,
      },
    })
  }

  // 3. game_ready timeout assertion
  const readyOk = evidence.gameReadyFired && evidence.gameReadyDurationMs <= maxGameReadyMs
  assertions.push({
    id: 'GAME_READY_TIMEOUT',
    passed: readyOk,
    message: readyOk
      ? `game_ready fired in ${evidence.gameReadyDurationMs}ms (<= ${maxGameReadyMs}ms)`
      : !evidence.gameReadyFired
        ? 'game_ready event never fired'
        : `game_ready took ${evidence.gameReadyDurationMs}ms, exceeding ${maxGameReadyMs}ms timeout`,
    details: {
      gameReadyFired: evidence.gameReadyFired,
      gameReadyDurationMs: evidence.gameReadyDurationMs,
      maxGameReadyMs,
    },
  })

  // 4. Zero WebGL / console errors
  const totalErrors = evidence.consoleErrors.length + evidence.webglErrors.length
  assertions.push({
    id: 'ZERO_CONSOLE_WEBGL_ERRORS',
    passed: totalErrors === 0,
    message:
      totalErrors === 0
        ? 'Zero console and WebGL errors'
        : `Detected ${evidence.consoleErrors.length} console error(s) and ${evidence.webglErrors.length} WebGL error(s)`,
    details: {
      consoleErrors: evidence.consoleErrors,
      webglErrors: evidence.webglErrors,
    },
  })

  // 5. visibilitychange / blur auto-pause, audio mute & clickable resume button in viewport
  const blurOk =
    evidence.pausedOnBlur &&
    evidence.audioMutedOnBlur &&
    evidence.resumeButtonVisibleInViewport &&
    evidence.resumedOnClick
  assertions.push({
    id: 'BLUR_PAUSE_AND_RESUME',
    passed: blurOk,
    message: blurOk
      ? 'Game auto-pauses and mutes audio on blur/visibilitychange with in-viewport resume button'
      : 'Blur/visibilitychange pause, mute, or in-viewport resume check failed',
    details: {
      pausedOnBlur: evidence.pausedOnBlur,
      audioMutedOnBlur: evidence.audioMutedOnBlur,
      resumeButtonVisibleInViewport: evidence.resumeButtonVisibleInViewport,
      resumedOnClick: evidence.resumedOnClick,
    },
  })

  // 6. Space / Arrow key scroll prevention
  const scrollOk =
    evidence.keyScrollDelta.space === 0 &&
    evidence.keyScrollDelta.arrowDown === 0 &&
    evidence.keyScrollDelta.arrowUp === 0
  assertions.push({
    id: 'KEY_SCROLL_PREVENTED',
    passed: scrollOk,
    message: scrollOk
      ? 'Space and Arrow keys prevented page scroll (delta=0)'
      : `Page scrolled on gameplay keys: ${JSON.stringify(evidence.keyScrollDelta)}`,
    details: { keyScrollDelta: evidence.keyScrollDelta },
  })

  // 7. Async CLS = 0
  const clsOk = evidence.asyncClsScore <= maxCls
  assertions.push({
    id: 'ASYNC_CLS_ZERO',
    passed: clsOk,
    message: clsOk
      ? `Async CLS is ${evidence.asyncClsScore} (<= ${maxCls})`
      : `Async CLS ${evidence.asyncClsScore} exceeds maximum allowed ${maxCls}`,
    details: { asyncClsScore: evidence.asyncClsScore, maxCls },
  })

  // 8. Play Next recommendation graph reachability (zero orphan islands)
  let graphReport: RecommendationGraphReport | null = null
  const hasStaticPlayNext = Boolean(
    evidence.gamesCatalog &&
      evidence.gamesCatalog.length > 0 &&
      evidence.gamesCatalog.some((g) => Array.isArray(g.playNext)),
  )
  if (hasStaticPlayNext && evidence.gamesCatalog) {
    graphReport = detectOrphanGames(evidence.gamesCatalog, evidence.entrySlugs)
    assertions.push({
      id: 'PLAY_NEXT_GRAPH_REACHABLE',
      passed: graphReport.ok,
      message: graphReport.ok
        ? `All ${graphReport.reachableSlugs.length} active games reachable in Play Next graph`
        : `Play Next graph issues: unreachable=${JSON.stringify(graphReport.unreachableSlugs)}, broken=${graphReport.brokenReferences.length}, selfLoops=${JSON.stringify(graphReport.selfLoops)}`,
      details: {
        unreachableSlugs: graphReport.unreachableSlugs,
        brokenReferences: graphReport.brokenReferences,
        selfLoops: graphReport.selfLoops,
      },
    })
  }

  const passed = assertions.filter((a) => a.passed).length
  const failed = assertions.length - passed
  const ok = failed === 0

  return {
    ok,
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.GATE_FAILED,
    verdict: ok ? 'passed' : 'failed',
    slug: evidence.slug,
    target: evidence.target,
    passed,
    failed,
    assertions,
    graphReport,
    ...(evidence.screenshots && evidence.screenshots.length > 0
      ? { screenshots: [...evidence.screenshots] }
      : {}),
  }
}
