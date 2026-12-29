import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluatePlaytestReport,
  execute,
  GAME_COMMAND_SPECS,
  packGameForChannel,
  validateGameWalkthrough,
} from '../services/game/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('game playtest, walkthrough anti-blank canvas, and playable starter', () => {
  it('registers game.playtest in GAME_COMMAND_SPECS with kebab-case flags and explicit auth', () => {
    const spec = GAME_COMMAND_SPECS.find((c) => c.id === 'game.playtest')
    expect(spec).toBeDefined()
    expect(spec!.path).toEqual(['game', 'playtest'])
    expect(['none', 'optional', 'required']).toContain(spec!.auth)
    const props = Object.keys((spec!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})
    expect(props).toEqual(expect.arrayContaining(['slug', 'url', 'script', 'evidence', 'screenshots-dir', 'min-fps']))
    expect(props.some((k) => /[A-Z]/.test(k))).toBe(false)
  })

  it('game.walkthrough fails CANVAS_NOT_BLANK when canvas is solid black/white and passes when multi-color rendered', () => {
    const baseEvidence = {
      slug: 'neon-grid',
      target: 'web' as const,
      qaTagged: true,
      gameReadyFired: true,
      gameReadyDurationMs: 200,
      consoleErrors: [],
      webglErrors: [],
      pausedOnBlur: true,
      audioMutedOnBlur: true,
      resumeButtonVisibleInViewport: true,
      resumedOnClick: true,
      keyScrollDelta: { space: 0, arrowDown: 0, arrowUp: 0 },
      asyncClsScore: 0,
    }

    const blankRes = validateGameWalkthrough({
      ...baseEvidence,
      canvasNonBlank: false,
      canvasDistinctColors: 1,
    })
    expect(blankRes.ok).toBe(false)
    expect(blankRes.assertions.find((a) => a.id === 'CANVAS_NOT_BLANK')?.passed).toBe(false)

    const renderedRes = validateGameWalkthrough({
      ...baseEvidence,
      canvasNonBlank: true,
      canvasDistinctColors: 6,
    })
    expect(renderedRes.ok).toBe(true)
    expect(renderedRes.assertions.find((a) => a.id === 'CANVAS_NOT_BLANK')?.passed).toBe(true)
  })

  it('evaluatePlaytestReport validates non-blank canvas, interaction pixel/state delta, fps, errors, script assertions, and mobile viewport', () => {
    const passReport = evaluatePlaytestReport(
      {
        slug: 'water-sort',
        url: 'http://127.0.0.1:4123/games/water-sort/index.html',
        canvasNonBlank: true,
        canvasDistinctColors: 5,
        interactionsAttempted: 4,
        canvasPixelDeltaPct: 12.5,
        stateDeltaDetected: true,
        measuredFps: 58,
        consoleErrors: [],
        webglErrors: [],
        scriptAssertions: [{ name: 'moves_incremented', passed: true, message: 'moves=2 >= 1' }],
        mobileViewportOk: true,
        screenshots: ['/tmp/initial.png', '/tmp/after-input.png'],
      },
      { minFps: 15 },
    )
    expect(passReport.ok).toBe(true)
    expect(passReport.verdict).toBe('passed')
    expect(passReport.failed).toBe(0)

    const failReport = evaluatePlaytestReport(
      {
        slug: 'broken-game',
        url: 'http://127.0.0.1:4123/games/broken-game/index.html',
        canvasNonBlank: false,
        canvasDistinctColors: 1,
        interactionsAttempted: 3,
        canvasPixelDeltaPct: 0,
        stateDeltaDetected: false,
        measuredFps: 4,
        consoleErrors: ['ReferenceError: x is not defined'],
        webglErrors: [],
        scriptAssertions: [{ name: 'score_up', passed: false, message: 'score stayed 0' }],
        mobileViewportOk: false,
        screenshots: [],
      },
      { minFps: 15 },
    )
    expect(failReport.ok).toBe(false)
    expect(failReport.verdict).toBe('failed')
    const failedIds = failReport.assertions.filter((a) => !a.passed).map((a) => a.id)
    expect(failedIds).toEqual(
      expect.arrayContaining([
        'CANVAS_RENDERED_NON_BLANK',
        'INTERACTION_MUTATES_FRAME',
        'ZERO_RUNTIME_ERRORS',
        'FPS_ACCEPTABLE',
        'SCRIPT_ASSERTIONS_PASSED',
        'MOBILE_VIEWPORT_USABLE',
      ]),
    )
  })

  it('game.playtest --evidence evaluates captured playtest JSON via CLI execute()', async () => {
    const dir = makeTempDir('game-playtest-ev-')
    const evPath = join(dir, 'playtest-evidence.json')
    writeFileSync(
      evPath,
      JSON.stringify({
        slug: 'puzzle-one',
        canvasNonBlank: true,
        canvasDistinctColors: 4,
        interactionsAttempted: 3,
        canvasPixelDeltaPct: 8.4,
        stateDeltaDetected: true,
        measuredFps: 45,
        consoleErrors: [],
        webglErrors: [],
        mobileViewportOk: true,
      }),
      'utf8',
    )

    const res = await execute('game.playtest', {
      cwd: dir,
      positionals: ['puzzle-one'],
      flags: { evidence: evPath, 'min-fps': 20 },
    })
    expect(res.ok).toBe(true)
    expect(res.verdict).toBe('passed')
  })

  it('game.add scaffolds a playable HTML5 starter that passes playgama policy check and packs cleanly without dev-host-bar leakage', async () => {
    const dir = makeTempDir('game-playable-starter-')
    const addRes = await execute('game.add', {
      cwd: dir,
      positionals: ['orbit-tap'],
      flags: { engine: 'html5', title: 'Orbit Tap' },
    })
    expect(addRes.ok).toBe(true)

    const htmlPath = join(dir, 'games', 'orbit-tap', 'index.html')
    const jsPath = join(dir, 'games', 'orbit-tap', 'main.js')
    const scriptPath = join(dir, 'games', 'orbit-tap', 'playtest.json')
    expect(existsSync(htmlPath)).toBe(true)
    expect(existsSync(jsPath)).toBe(true)
    expect(existsSync(scriptPath)).toBe(true)

    const html = readFileSync(htmlPath, 'utf8')
    expect(html).toContain('id="resume-btn"')
    expect(html).toContain('data-site-shell="dev-host-bar"')

    const js = readFileSync(jsPath, 'utf8')
    expect(js).toContain('__AISAAS_GAME_STATE__')
    expect(js).not.toMatch(/\blocalStorage\b/)

    // Starter passes playgama policy check out of the box!
    const policyRes = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['orbit-tap'],
      flags: { channel: 'playgama' },
    })
    expect(policyRes.ok).toBe(true)

    // Starter packs cleanly for playgama with dev-host-bar stripped!
    const packRes = packGameForChannel({
      slug: 'orbit-tap',
      channel: 'playgama',
      sourceDir: join(dir, 'games', 'orbit-tap'),
      dryRun: true,
    })
    expect(packRes.ok).toBe(true)
    expect(String(packRes.files['index.html'])).not.toContain('dev-host-bar')
  })
})
