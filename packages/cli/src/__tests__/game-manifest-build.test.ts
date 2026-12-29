import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { CommandRegistry } from '../core/registry.js'
import {
  buildGame,
  commandSpecs,
  evaluatePackageBudget,
  executeGameCommand,
  GAME_COMMAND_SPECS,
  injectXhsCompatShim,
  MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
  registerGameService,
  scaffoldGame,
  XHS_COMPAT_SHIM,
} from '../services/game/index.js'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function writeCocosBuildOutput(
  outDir: string,
  opts: { scenes?: Record<string, string>; paths?: Record<string, unknown>; payloadBytes?: number },
): void {
  mkdirSync(join(outDir, 'assets', 'main'), { recursive: true })
  mkdirSync(join(outDir, 'assets', 'resources'), { recursive: true })
  writeFileSync(
    join(outDir, 'assets', 'main', 'config.a1b2c.json'),
    JSON.stringify({ scenes: opts.scenes ?? { 'db://assets/main.scene': 'uuid-1' } }),
    'utf8',
  )
  writeFileSync(
    join(outDir, 'assets', 'resources', 'config.d3e4f.json'),
    JSON.stringify({ paths: opts.paths ?? { 'sprites/hero': ['uuid-2', 0] } }),
    'utf8',
  )
  writeFileSync(join(outDir, 'game.js'), "require('./application.js');\n", 'utf8')
  writeFileSync(join(outDir, 'project.config.json'), JSON.stringify({ appid: 'touristappid' }), 'utf8')
  if (opts.payloadBytes && opts.payloadBytes > 0) {
    writeFileSync(join(outDir, 'assets', 'resources', 'bundle.bin'), new Uint8Array(opts.payloadBytes))
  }
}

describe('Built-in CLI service "game" specs & registration', () => {
  it('registers single built-in top-level service "game" and all 9 valid CommandSpec[]', async () => {
    const expectedIds = [
      'game.add',
      'game.build',
      'game.pack',
      'game.walkthrough',
      'game.playtest',
      'game.ads.audit',
      'game.policy.sync',
      'game.policy.check',
      'game.publish',
    ]
    expect(GAME_COMMAND_SPECS.map((c) => c.id)).toEqual(expectedIds)
    expect(commandSpecs.map((c) => c.id)).toEqual(expectedIds)
    for (const spec of commandSpecs) {
      expect(spec.path[0]).toBe('game')
      expect(spec.id.startsWith('game.')).toBe(true)
      const props = (spec.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      expect(props['app-id']).toBeUndefined()
      expect(props['site-id']).toBeUndefined()
      expect(props['dashboard-url']).toBeUndefined()
      expect(props['control-url']).toBeUndefined()
    }
    const buildProps =
      (commandSpecs.find((c) => c.id === 'game.build')?.inputSchema as {
        properties?: Record<string, unknown>
      })?.properties ?? {}
    expect(buildProps['channel-app-id']).toBeDefined()

    const registry = new CommandRegistry()
    registerGameService(registry)
    expect(registry.getServiceOwner('game')).toBe('builtin')
    expect(registry.listAll().map((c) => c.spec.id)).toEqual([...expectedIds].sort())
    for (const id of expectedIds) {
      const registered = registry.getById(id)
      expect(registered).toBeDefined()
      expect(registered?.service).toBe('game')
      expect(registered?.owner).toBe('builtin')
    }

    // Confirmation guard on game.publish requires --yes when not --dry-run
    const pubCmd = registry.getById('game.publish')!
    await expect(
      pubCmd.handler({
        cwd: tmpdir(),
        positionals: ['demo-game'],
        flags: { channel: 'itch', env: 'sandbox' },
        format: 'json',
        dryRun: false,
        yes: false,
        nonInteractive: true,
        env: 'sandbox',
        registry,
        pluginStatuses: [],
        stderr: () => {},
      }),
    ).rejects.toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      exitCode: EXIT_CODES.AWAITING_AUTH,
    })
  })

  it('scaffolds new game via game.add without creating an orphan island', () => {
    const res = scaffoldGame({
      slug: 'crystal-drop',
      engine: 'cocos',
      withSolver: true,
    })
    expect(res.entry.slug).toBe('crystal-drop')
    expect(res.entry.solverSlug).toBe('crystal-drop-solver')
    expect(Object.keys(res.files)).toContain('games/crystal-drop/build-configs/wechatgame.json')

    const env = executeGameCommand('game.add', { slug: 'ember-dash', engine: 'html5' })
    expect(env.ok).toBe(true)
    expect(env.verdict).toBe('passed')
  })
})

describe('Multi-engine build, Cocos 3.8 integrity retry, 4MB gate & XHS shim', () => {
  it('enforces exact 4.00 MB primary package budget gate (<=4MB passes, >4MB fails non-zero)', () => {
    const exactPass = evaluatePackageBudget(MINIGAME_MAIN_PACKAGE_BUDGET_BYTES)
    expect(exactPass.pass).toBe(true)
    expect(exactPass.exitCode).toBe(EXIT_CODES.OK)
    expect(exactPass.overflowBytes).toBe(0)

    const overFail = evaluatePackageBudget(MINIGAME_MAIN_PACKAGE_BUDGET_BYTES + 1)
    expect(overFail.pass).toBe(false)
    expect(overFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(overFail.exitCode).not.toBe(0)
    expect(overFail.overflowBytes).toBe(1)
  })

  it('treats Cocos exit code 36 as success and auto-retries empty-scene asset-db race', () => {
    const projectDir = makeTempDir('aisaas-cocos-retry-')
    try {
      mkdirSync(join(projectDir, 'build-configs'), { recursive: true })
      writeFileSync(join(projectDir, 'build-configs', 'wechatgame.json'), JSON.stringify({}), 'utf8')
      mkdirSync(join(projectDir, 'temp'), { recursive: true })
      writeFileSync(join(projectDir, 'temp', 'stale.cache'), 'stale', 'utf8')

      const result = buildGame({
        slug: 'alchemy-breaker',
        engine: 'cocos',
        target: 'wx',
        projectDir,
        cocosBin: '/fake/CocosCreator',
        execCocos: ({ attempt }) => {
          const outDir = join(projectDir, 'build', 'wechatgame')
          if (attempt === 1) {
            // Simulate Cocos 3.8 headless asset-db race: exit 36 but empty scenes map!
            writeCocosBuildOutput(outDir, { scenes: {}, paths: { a: ['1', 0] } })
            return { status: 36 }
          }
          // Second attempt succeeds with valid scenes & paths and exit code 36
          writeCocosBuildOutput(outDir, {
            scenes: { 'db://assets/main.scene': 'uuid-1' },
            paths: { 'sprites/ball': ['uuid-2', 0] },
            payloadBytes: 1024 * 1024, // 1 MB
          })
          return { status: 36 }
        },
      })

      expect(result.ok).toBe(true)
      expect(result.exitCode).toBe(0)
      expect(result.attempts).toBe(2)
      expect(result.integrity?.ok).toBe(true)
      expect(result.integrity?.sceneCount).toBe(1)
      expect(result.budget?.pass).toBe(true)
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('fails non-zero when Cocos mini-game build exceeds 4.00 MB primary package budget', () => {
    const projectDir = makeTempDir('aisaas-cocos-over4mb-')
    try {
      mkdirSync(join(projectDir, 'build-configs'), { recursive: true })
      writeFileSync(join(projectDir, 'build-configs', 'wechatgame.json'), JSON.stringify({}), 'utf8')

      const result = buildGame({
        slug: 'heavy-game',
        engine: 'cocos',
        target: 'wx',
        projectDir,
        cocosBin: '/fake/CocosCreator',
        execCocos: () => {
          const outDir = join(projectDir, 'build', 'wechatgame')
          writeCocosBuildOutput(outDir, {
            payloadBytes: MINIGAME_MAIN_PACKAGE_BUDGET_BYTES + 2048,
          })
          return { status: 0 }
        },
      })

      expect(result.ok).toBe(false)
      expect(result.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(result.budget?.pass).toBe(false)
      expect(result.error).toContain('exceeds 4.00 MB budget')
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('injects Xiaohongshu wx -> xhs compatibility shim idempotently', () => {
    const first = injectXhsCompatShim("console.log('boot');")
    expect(first.injected).toBe(true)
    expect(first.content.startsWith(XHS_COMPAT_SHIM)).toBe(true)

    const second = injectXhsCompatShim(first.content)
    expect(second.injected).toBe(false)
    expect(second.content).toBe(first.content)

    const projectDir = makeTempDir('aisaas-cocos-xhs-')
    try {
      mkdirSync(join(projectDir, 'build-configs'), { recursive: true })
      writeFileSync(join(projectDir, 'build-configs', 'wechatgame.json'), JSON.stringify({}), 'utf8')

      const result = buildGame({
        slug: 'petal-ring',
        engine: 'cocos',
        target: 'xhs',
        appId: 'xhs_prod_123',
        projectDir,
        cocosBin: '/fake/CocosCreator',
        execCocos: () => {
          writeCocosBuildOutput(join(projectDir, 'build', 'wechatgame'), { payloadBytes: 256 * 1024 })
          return { status: 36 }
        },
      })

      expect(result.ok).toBe(true)
      expect(result.xhsShimInjected).toBe(true)
      const gameJs = readFileSync(join(result.outDir, 'game.js'), 'utf8')
      expect(gameJs).toContain('globalThis.wx = xhs')
      const projectCfg = JSON.parse(readFileSync(join(result.outDir, 'project.config.json'), 'utf8'))
      expect(projectCfg.appid).toBe('xhs_prod_123')
      expect(projectCfg.compileType).toBe('game')
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('builds HTML5/Phaser game and enforces 4MB cap on mini-game targets', () => {
    const projectDir = makeTempDir('aisaas-html5-build-')
    try {
      writeFileSync(join(projectDir, 'index.html'), '<html><body><canvas></canvas></body></html>', 'utf8')
      const webRes = buildGame({
        slug: 'water-sort',
        engine: 'html5',
        target: 'web',
        projectDir,
      })
      expect(webRes.ok).toBe(true)
      expect(webRes.budget).toBeNull()

      const xhsRes = buildGame({
        slug: 'water-sort',
        engine: 'phaser',
        target: 'xhs',
        projectDir,
      })
      expect(xhsRes.ok).toBe(true)
      expect(xhsRes.xhsShimInjected).toBe(true)
      expect(xhsRes.budget?.pass).toBe(true)
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })
})
