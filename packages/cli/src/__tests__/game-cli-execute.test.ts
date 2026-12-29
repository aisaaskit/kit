import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildGame, commandSpecs, detectBlurPauseMuteInSource, execute } from '../services/game/index.js'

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

describe('aisaaskit-plugin-game CLI execute() filesystem adapters', () => {
  it('game.add writes scaffolded game files and updates content/games.json on disk, and honors dryRun', async () => {
    const dir = makeTempDir('aisaas-game-add-')

    // Dry run should NOT write files
    const dryRes = await execute('game.add', {
      cwd: dir,
      positionals: ['light-up'],
      flags: { engine: 'html5', title: 'Light Up', withSolver: true },
      dryRun: true,
    })
    expect(dryRes.ok).toBe(true)
    expect(existsSync(join(dir, 'content', 'games.json'))).toBe(false)

    // Real run writes files + catalog
    const res1 = await execute('game.add', {
      cwd: dir,
      positionals: ['light-up'],
      flags: { engine: 'html5', title: 'Light Up', withSolver: true },
      dryRun: false,
    })
    expect(res1.ok).toBe(true)
    expect(existsSync(join(dir, 'games', 'light-up', 'index.html'))).toBe(true)
    expect(existsSync(join(dir, 'games', 'light-up', 'main.js'))).toBe(true)
    expect(existsSync(join(dir, 'content', 'games.json'))).toBe(true)

    // Second game wires bidirectional Play Next links without dropping first game metadata
    const res2 = await execute('game.add', {
      cwd: dir,
      positionals: ['hitori'],
      flags: { engine: 'html5', title: 'Hitori', withSolver: true },
      dryRun: false,
    })
    expect(res2.ok).toBe(true)
    const catalog = JSON.parse(readFileSync(join(dir, 'content', 'games.json'), 'utf8'))
    expect(catalog.games).toHaveLength(2)
    expect(catalog.games[0].playNext).toContain('hitori')
    expect(catalog.games[1].playNext).toContain('light-up')
    expect(catalog.games[1].solverSlug).toBe('hitori-solver')
  })

  it('game.walkthrough without --url returns inconclusive with real Play Next graphReport instead of crashing', async () => {
    const dir = makeTempDir('aisaas-game-wt-')
    await execute('game.add', { cwd: dir, positionals: ['light-up'], flags: { engine: 'html5' } })
    await execute('game.add', { cwd: dir, positionals: ['hitori'], flags: { engine: 'html5' } })

    const res = await execute('game.walkthrough', {
      cwd: dir,
      positionals: ['light-up'],
      flags: { target: 'web' },
    })
    expect(res.ok).toBe(true)
    expect(res.verdict).toBe('inconclusive')
    const data = res.data as { graphReport: { ok: boolean; unreachableSlugs: string[] } }
    expect(data.graphReport.ok).toBe(true)
    expect(data.graphReport.unreachableSlugs).toEqual([])
  })

  it('game.ads.audit and game.policy.check inspect real project files from disk', async () => {
    const dir = makeTempDir('aisaas-game-policy-')
    await execute('game.add', { cwd: dir, positionals: ['light-up'], flags: { engine: 'html5' } })
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public', 'ads.txt'), 'google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0\n')
    for (const p of ['about', 'privacy', 'terms', 'contact']) {
      mkdirSync(join(dir, 'web', 'src', 'pages', p), { recursive: true })
      writeFileSync(join(dir, 'web', 'src', 'pages', p, 'index.astro'), `<h1>${p}</h1>`)
    }

    const adsRes = await execute('game.ads.audit', { cwd: dir, flags: {} })
    expect(adsRes.ok).toBe(true)
    expect(adsRes.verdict).toBe('passed')

    const policyRes = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['light-up'],
      flags: { channel: 'adsense' },
    })
    expect(policyRes.ok).toBe(true)
    expect(policyRes.verdict).toBe('passed')
  })

  it('game.add generates starter public/covers/<slug>.svg when missing without overwriting existing cover', async () => {
    const dir = makeTempDir('aisaas-game-cover-')

    // Dry run must NOT write SVG cover
    const dryRes = await execute('game.add', {
      cwd: dir,
      positionals: ['star-battle'],
      flags: { engine: 'html5', title: 'Star & Battle', 'dry-run': true },
      dryRun: false,
    })
    expect(dryRes.ok).toBe(true)
    expect(existsSync(join(dir, 'public', 'covers', 'star-battle.svg'))).toBe(false)

    // Real run creates starter SVG cover matching games.json cover path
    const res = await execute('game.add', {
      cwd: dir,
      positionals: ['star-battle'],
      flags: { engine: 'html5', title: 'Star & Battle' },
    })
    expect(res.ok).toBe(true)
    const coverPath = join(dir, 'public', 'covers', 'star-battle.svg')
    expect(existsSync(coverPath)).toBe(true)
    const svg = readFileSync(coverPath, 'utf8')
    expect(svg).toContain('<svg')
    expect(svg).toContain('Star &amp; Battle')

    // Re-running game.add preserves an existing custom cover
    const customSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>CUSTOM</text></svg>\n'
    writeFileSync(coverPath, customSvg, 'utf8')
    const rerun = await execute('game.add', {
      cwd: dir,
      positionals: ['star-battle'],
      flags: { engine: 'html5', title: 'Star & Battle' },
    })
    expect(rerun.ok).toBe(true)
    expect(readFileSync(coverPath, 'utf8')).toBe(customSvg)
  })

  it('game.policy.check fails playgama.blur_pause_mute on 2-line stub main.js even if portal shell has blur handler, and passes with real pause+mute', async () => {
    const dir = makeTempDir('aisaas-game-blur-')
    await execute('game.add', { cwd: dir, positionals: ['stub-game'], flags: { engine: 'html5' } })

    // Simulate portal shell having blur + resume-btn (must NOT mask stub games/<slug>/main.js!)
    mkdirSync(join(dir, 'web', 'src', 'pages', 'games', '[slug]', 'play'), { recursive: true })
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'games', '[slug]', 'play', 'index.astro'),
      `<button id="resume-btn">Resume</button><script>window.addEventListener('blur', () => { state.paused = true; state.audioMuted = true; })</script>`,
      'utf8',
    )

    // Simulate a 2-line stub main.js (must NOT be masked by portal shell's blur handler!)
    writeFileSync(
      join(dir, 'games', 'stub-game', 'main.js'),
      "// Stub Game (html5)\nexport const GAME_SLUG = 'stub-game'\n",
      'utf8',
    )

    // Stub 2-line main.js MUST fail playgama.blur_pause_mute
    const stubCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['stub-game'],
      flags: { channel: 'playgama' },
    })
    expect(stubCheck.ok).toBe(false)
    const stubData = stubCheck.data as { failedRules: Array<{ ruleId: string }> }
    expect(stubData.failedRules.map((r) => r.ruleId)).toContain('playgama.blur_pause_mute')

    // Comments-only mention must STILL fail
    writeFileSync(
      join(dir, 'games', 'stub-game', 'main.js'),
      "// TODO: addEventListener('blur') pause() mute()\nexport const GAME_SLUG = 'stub-game'\n",
      'utf8',
    )
    expect(detectBlurPauseMuteInSource(readFileSync(join(dir, 'games', 'stub-game', 'main.js'), 'utf8'))).toBe(false)

    // Real visibilitychange/blur listener + pause + audio mute passes!
    writeFileSync(
      join(dir, 'games', 'stub-game', 'main.js'),
      [
        "export const GAME_SLUG = 'stub-game'",
        'let paused = false',
        'let audioMuted = false',
        "document.addEventListener('visibilitychange', () => {",
        '  if (document.hidden) { paused = true; audioMuted = true; }',
        '})',
      ].join('\n'),
      'utf8',
    )
    const realCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['stub-game'],
      flags: { channel: 'playgama' },
    })
    expect(realCheck.ok).toBe(true)
    expect(realCheck.verdict).toBe('passed')
  })

  it('game.policy.check --channel playgama scans web/src/pages/GamePlayPage.tsx even when Vite root index.html exists (game-portal template)', async () => {
    const dir = makeTempDir('aisaas-game-portal-blur-')
    // Vite root index.html does NOT contain blur/pause logic; GamePlayPage.tsx does
    writeFileSync(
      join(dir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div><script type="module" src="/web/src/main.tsx"></script></body></html>',
      'utf8',
    )
    mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'GamePlayPage.tsx'),
      [
        'export function GamePlayPage() {',
        "  window.addEventListener('blur', () => setPaused(true))",
        "  document.addEventListener('visibilitychange', () => { if (document.hidden) setPaused(true) })",
        '  return <div data-game-paused={String(paused)} data-audio-muted={String(paused)}><button id="resume-btn">Resume</button></div>',
        '}',
      ].join('\n'),
      'utf8',
    )

    const check = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['us-states-map'],
      flags: { channel: 'playgama' },
    })
    expect(check.ok).toBe(true)
    expect(check.verdict).toBe('passed')

    // Also verify templates/game-portal itself passes playgama policy check
    const templateDir = new URL('../../../../templates/game-portal', import.meta.url).pathname
    const templatePlaygama = await execute('game.policy.check', {
      cwd: templateDir,
      positionals: ['water-sort-alchemy'],
      flags: { channel: 'playgama' },
    })
    expect(templatePlaygama.ok).toBe(true)
    expect(templatePlaygama.verdict).toBe('passed')
  })

  it('game.build auto-resolves games/<slug> when --projectDir . points to portal root', async () => {
    const dir = makeTempDir('aisaas-game-build-root-')
    await execute('game.add', { cwd: dir, positionals: ['water-sort'], flags: { engine: 'html5' } })

    const cliBuild = await execute('game.build', {
      cwd: dir,
      positionals: ['water-sort'],
      flags: { target: 'web', projectDir: '.' },
    })
    expect(cliBuild.ok).toBe(true)
    const cliData = cliBuild.data as { outDir: string; bytes: number }
    expect(cliData.outDir).toBe(join(dir, 'games', 'water-sort', 'build', 'web'))
    expect(cliData.bytes).toBeGreaterThan(0)

    const directBuild = buildGame({
      slug: 'water-sort',
      engine: 'html5',
      target: 'web',
      projectDir: dir,
    })
    expect(directBuild.ok).toBe(true)
    expect(directBuild.outDir).toBe(join(dir, 'games', 'water-sort', 'build', 'web'))

    const xhsCliBuild = await execute('game.build', {
      cwd: dir,
      positionals: ['water-sort'],
      flags: { target: 'xhs', 'channel-app-id': 'xhs_chan_999' },
    })
    expect(xhsCliBuild.ok).toBe(true)
    const xhsProjCfg = JSON.parse(
      readFileSync(join(dir, 'games', 'water-sort', 'build', 'xhs', 'project.config.json'), 'utf8'),
    )
    expect(xhsProjCfg.appid).toBe('xhs_chan_999')
  })

  it('game.publish commands.json advertises --dry-run and required --env, and execute() honors both --dry-run and --dryRun even when ctx.dryRun is false', async () => {
    const publishSpec = commandSpecs.find((c) => c.id === 'game.publish')
    expect(publishSpec).toBeDefined()
    const schema = publishSpec!.inputSchema as {
      required?: string[]
      properties?: Record<string, unknown>
    }
    expect(schema.required).toContain('env')
    expect(schema.properties?.env).toBeDefined()
    expect(schema.properties?.['dry-run']).toBeDefined()
    expect(schema.properties?.dryRun).toBeUndefined()

    const dir = makeTempDir('aisaas-game-pub-dry-')
    await execute('game.add', { cwd: dir, positionals: ['puzzle-one'], flags: { engine: 'html5' } })

    // --dryRun alias must work even when CLI passes ctx.dryRun: false
    const camelAliasRes = await execute('game.publish', {
      cwd: dir,
      positionals: ['puzzle-one'],
      flags: { channel: 'itch', env: 'sandbox', mode: 'preview_upload', dryRun: true },
      dryRun: false,
    })
    expect(camelAliasRes.ok).toBe(true)
    expect((camelAliasRes.data as { dryRun: boolean; previewVersion: string }).dryRun).toBe(true)
    expect((camelAliasRes.data as { previewVersion: string }).previewVersion).toBe('dry-run-preview')

    // Standard --dry-run flag works identically
    const kebabRes = await execute('game.publish', {
      cwd: dir,
      positionals: ['puzzle-one'],
      flags: { channel: 'itch', env: 'sandbox', mode: 'preview_upload', 'dry-run': true },
      dryRun: false,
    })
    expect(kebabRes.ok).toBe(true)
    expect((kebabRes.data as { dryRun: boolean }).dryRun).toBe(true)
  })

  it('blocks path-traversal slugs, supports game.build --all & --dry-run, and passes numeric --max-game-ready-ms to walkthrough', async () => {
    const dir = makeTempDir('aisaas-game-fixes-')
    await execute('game.add', { cwd: dir, positionals: ['alpha-one'], flags: { engine: 'html5' } })
    await execute('game.add', { cwd: dir, positionals: ['beta-two'], flags: { engine: 'html5' } })

    // Path traversal slug is rejected cleanly across commands
    const badSlug = await execute('game.build', {
      cwd: dir,
      positionals: ['../../etc'],
      flags: { target: 'web' },
    })
    expect(badSlug.ok).toBe(false)
    expect(badSlug.error?.code).toBe('INVALID_SLUG')

    // game.build --dry-run does not create build outputs
    const dryBuild = await execute('game.build', {
      cwd: dir,
      positionals: ['alpha-one'],
      flags: { target: 'web', 'dry-run': true },
    })
    expect(dryBuild.ok).toBe(true)
    expect((dryBuild.data as { dryRun: boolean }).dryRun).toBe(true)
    expect(existsSync(join(dir, 'games', 'alpha-one', 'build', 'web'))).toBe(false)

    // game.build --all builds all active games
    const allBuild = await execute('game.build', {
      cwd: dir,
      flags: { all: true, target: 'web' },
    })
    expect(allBuild.ok).toBe(true)
    const allData = allBuild.data as { all: boolean; total: number; passed: number }
    expect(allData.all).toBe(true)
    expect(allData.total).toBe(2)
    expect(allData.passed).toBe(2)
    expect(existsSync(join(dir, 'games', 'alpha-one', 'build', 'web'))).toBe(true)
    expect(existsSync(join(dir, 'games', 'beta-two', 'build', 'web'))).toBe(true)

    // game.walkthrough accepts numeric --max-game-ready-ms and enforces it in validateGameWalkthrough
    const wtFail = await execute('game.walkthrough', {
      cwd: dir,
      flags: {
        slug: 'alpha-one',
        target: 'web',
        qaTagged: true,
        gameReadyFired: true,
        gameReadyDurationMs: 1500,
        consoleErrors: [],
        webglErrors: [],
        pausedOnBlur: true,
        audioMutedOnBlur: true,
        resumeButtonVisibleInViewport: true,
        resumedOnClick: true,
        keyScrollDelta: { space: 0, arrowDown: 0, arrowUp: 0 },
        asyncClsScore: 0,
        'max-game-ready-ms': 1000,
      },
    })
    expect(wtFail.ok).toBe(false)
  })

  it('Fix 1: game.pack refuses projectDir fallback with BUILD_OUTPUT_MISSING (exit 2), ignores nested build/node_modules, and emits compact JSON metadata', async () => {
    const dir = makeTempDir('aisaas-game-pack-hardening-')
    // Simulate a fresh game-portal with node_modules & content/games.json, but NO dist/ and NO games/water-sort-alchemy/
    mkdirSync(join(dir, 'content'), { recursive: true })
    writeFileSync(
      join(dir, 'content', 'games.json'),
      JSON.stringify({ schema_version: 1, site_name: 'Prism Arcade', games: [{ slug: 'water-sort-alchemy', title: 'Water Sort Alchemy', engine: 'html5', playNext: [] }] }),
      'utf8',
    )
    mkdirSync(join(dir, 'node_modules', 'giant-dep'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'giant-dep', 'index.js'), 'window.open("https://evil.example"); localStorage.setItem("x","1");')

    // 1a. Before build -> must NOT scan projectDir or node_modules; returns structured BUILD_OUTPUT_MISSING (exit 2)
    const missingRes = await execute('game.pack', {
      cwd: dir,
      positionals: ['water-sort-alchemy'],
      flags: { channel: 'playgama' },
    })
    expect(missingRes.ok).toBe(false)
    expect(missingRes.error?.code).toBe('BUILD_OUTPUT_MISSING')
    expect(missingRes.error?.exit_code).toBe(2)
    expect(missingRes.error?.hint).toContain('aisaaskit game build --slug water-sort-alchemy --target web or pnpm build first')

    // 1b. Add a game, build it, and also plant node_modules + .git + .aisaas + .wrangler inside games/<slug>/
    await execute('game.add', { cwd: dir, positionals: ['neon-stack'], flags: { engine: 'html5' } })
    writeFileSync(join(dir, 'games', 'neon-stack', 'asset.bin'), new Uint8Array(64 * 1024))
    await execute('game.build', { cwd: dir, positionals: ['neon-stack'], flags: { target: 'web' } })
    mkdirSync(join(dir, 'games', 'neon-stack', 'node_modules', 'leak'), { recursive: true })
    writeFileSync(join(dir, 'games', 'neon-stack', 'node_modules', 'leak', 'bad.js'), 'localStorage.setItem("bad", "1")')
    mkdirSync(join(dir, 'games', 'neon-stack', '.wrangler'), { recursive: true })
    writeFileSync(join(dir, 'games', 'neon-stack', '.wrangler', 'state.json'), '{"bad":true}')

    // Explicit --source-dir games/neon-stack must NOT pack nested build/, node_modules/, or .wrangler/
    const sourcePackRes = await execute('game.pack', {
      cwd: dir,
      positionals: ['neon-stack'],
      flags: { channel: 'playgama', 'source-dir': 'games/neon-stack', 'dry-run': true },
    })
    expect(sourcePackRes.ok).toBe(true)
    const sourceData = sourcePackRes.data as {
      file_count: number
      total_bytes: number
      files: Array<{ path: string; bytes: number }>
    }
    expect(sourceData.files.map((f) => f.path)).toEqual(['asset.bin', 'index.html', 'main.js'])
    expect(sourceData.files.some((f) => f.path.startsWith('build/'))).toBe(false)
    expect(sourceData.files.some((f) => f.path.includes('node_modules'))).toBe(false)
    expect(sourceData.files.some((f) => f.path.includes('.wrangler'))).toBe(false)

    // 1c. Compact stdout JSON: 64 KB binary asset must NOT be dumped as raw bytes/Buffer in JSON output!
    const serialized = JSON.stringify(sourcePackRes)
    expect(serialized.length).toBeLessThan(4096)
    expect(sourceData.file_count).toBe(3)
    expect(sourceData.total_bytes).toBeGreaterThan(64 * 1024)
  })

  it('Fix 2: game.policy.check --channel adsense & game.ads.audit support React/Hono game-portal trust routes and .tsx/.jsx/.html scanning', async () => {
    // 2a. Fresh templates/game-portal passes adsense policy check cleanly via server/index.ts & web/src/App.tsx
    const templateDir = new URL('../../../../templates/game-portal', import.meta.url).pathname
    const templatePolicy = await execute('game.policy.check', {
      cwd: templateDir,
      positionals: ['water-sort-alchemy'],
      flags: { channel: 'adsense' },
    })
    expect(templatePolicy.ok).toBe(true)
    expect(templatePolicy.verdict).toBe('passed')

    // 2b. Verify .tsx files are scanned in BOTH game.policy.check (placeholder copy) and game.ads.audit (stripAdsense residue)
    const dir = makeTempDir('aisaas-game-react-hono-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public', 'ads.txt'), 'google.com, pub-1111222233334444, DIRECT, f08c47fec0942fa0\n')
    mkdirSync(join(dir, 'server'), { recursive: true })
    writeFileSync(
      join(dir, 'server', 'index.ts'),
      [
        "if (clean === '/about') return 'about'",
        "if (clean === '/privacy') return 'privacy'",
        "if (clean === '/terms') return 'terms'",
        "if (clean === '/contact') return 'contact'",
      ].join('\n'),
      'utf8',
    )
    mkdirSync(join(dir, 'web', 'src', 'components'), { recursive: true })
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'AdBanner.tsx'),
      'export function AdBanner() { const stripAdsense = true; return <div>Lorem ipsum</div> }',
      'utf8',
    )

    const policyFail = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['neon-stack'],
      flags: { channel: 'adsense' },
    })
    expect(policyFail.ok).toBe(false)
    const failedRuleIds = (policyFail.data as { failedRules: Array<{ ruleId: string }> }).failedRules.map(
      (r) => r.ruleId,
    )
    expect(failedRuleIds).not.toContain('adsense.trust_chain_pages')
    expect(failedRuleIds).toContain('adsense.zero_placeholder_copy')

    const adsFail = await execute('game.ads.audit', {
      cwd: dir,
      flags: { 'ad-provider': 'adsense' },
    })
    expect(adsFail.ok).toBe(false)
    const findingCodes = (adsFail.data as { findings: Array<{ code: string }> }).findings.map((f) => f.code)
    expect(findingCodes).toContain('STRIP_ADSENSE_RESIDUE')
  })

  it('Fix 3: game.add omits bogus .svg from cover.avif/cover.webp and idempotently syncs public/sitemap.xml', async () => {
    const dir = makeTempDir('aisaas-game-add-sitemap-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(
      join(dir, 'public', 'sitemap.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        '  <url><loc>https://prismarcade.com/</loc></url>',
        '  <url><loc>https://prismarcade.com/games/water-sort-alchemy/</loc></url>',
        '</urlset>',
        '',
      ].join('\n'),
      'utf8',
    )

    const res = await execute('game.add', {
      cwd: dir,
      positionals: ['neon-stack'],
      flags: { engine: 'html5', title: 'Neon Stack' },
    })
    expect(res.ok).toBe(true)

    const catalog = JSON.parse(readFileSync(join(dir, 'content', 'games.json'), 'utf8'))
    const added = catalog.games.find((g: { slug: string }) => g.slug === 'neon-stack')
    expect(added.cover.fallback).toBe('/covers/neon-stack.svg')
    expect(added.cover.avif).toBeUndefined()
    expect(added.cover.webp).toBeUndefined()

    const sitemap1 = readFileSync(join(dir, 'public', 'sitemap.xml'), 'utf8')
    expect(sitemap1).toContain('<url><loc>https://prismarcade.com/games/neon-stack/</loc></url>')
    expect(sitemap1).toContain('<url><loc>https://prismarcade.com/games/neon-stack/play/</loc></url>')

    // Re-running game.add must be idempotent (no duplicate <url> entries)
    const rerun = await execute('game.add', {
      cwd: dir,
      positionals: ['neon-stack'],
      flags: { engine: 'html5', title: 'Neon Stack' },
    })
    expect(rerun.ok).toBe(true)
    const sitemap2 = readFileSync(join(dir, 'public', 'sitemap.xml'), 'utf8')
    expect(sitemap2).toBe(sitemap1)
    expect(sitemap2.match(/games\/neon-stack\/play\//g)).toHaveLength(1)
  })

  it('Fix 4: game.walkthrough --evidence <file> evaluates pre-captured JSON and returns real passed/failed verdict', async () => {
    const wtSpec = commandSpecs.find((c) => c.id === 'game.walkthrough')
    const wtProps = (wtSpec?.inputSchema as { properties?: Record<string, { type?: string }> })?.properties
    expect(wtProps?.evidence?.type).toBe('string')

    const dir = makeTempDir('aisaas-game-wt-evidence-')
    await execute('game.add', { cwd: dir, positionals: ['neon-stack'], flags: { engine: 'html5' } })

    // 4a. Passing evidence JSON
    const passFile = join(dir, 'evidence-pass.json')
    writeFileSync(
      passFile,
      JSON.stringify({
        url: 'http://127.0.0.1:8787/games/neon-stack/play?utm_source=qa',
        game_ready_ms: 420,
        console_errors: [],
        page_errors: [],
        webgl_errors: [],
        blur_paused: true,
        audio_muted_on_blur: true,
        resume_button_visible: true,
        resumed_on_click: true,
        cls: 0,
        horizontal_overflow_px: 0,
      }),
      'utf8',
    )
    const passRes = await execute('game.walkthrough', {
      cwd: dir,
      positionals: ['neon-stack'],
      flags: { target: 'web', evidence: passFile, 'max-game-ready-ms': 5000 },
    })
    expect(passRes.ok).toBe(true)
    expect(passRes.verdict).toBe('passed')
    expect((passRes.data as { failed: number; evidencePath: string }).failed).toBe(0)
    expect((passRes.data as { evidencePath: string }).evidencePath).toBe(passFile)

    // 4b. Failing evidence JSON (slow game_ready_ms + page_errors + console_errors)
    const failFile = join(dir, 'evidence-fail.json')
    writeFileSync(
      failFile,
      JSON.stringify({
        url: 'http://127.0.0.1:8787/games/neon-stack/play?utm_source=qa',
        game_ready_ms: 9200,
        console_errors: ['Failed to load texture'],
        page_errors: ['Uncaught ReferenceError: board is not defined'],
      }),
      'utf8',
    )
    const failRes = await execute('game.walkthrough', {
      cwd: dir,
      positionals: ['neon-stack'],
      flags: { target: 'web', evidence: failFile, 'max-game-ready-ms': 5000 },
    })
    expect(failRes.ok).toBe(false)
    expect(failRes.verdict).toBe('failed')
    expect(failRes.error?.code).toBe('GAME_WALKTHROUGH_FAILED')
    const failedIds = (
      failRes.data as { assertions: Array<{ id: string; passed: boolean }> }
    ).assertions
      .filter((a) => !a.passed)
      .map((a) => a.id)
    expect(failedIds).toContain('GAME_READY_TIMEOUT')
    expect(failedIds).toContain('ZERO_CONSOLE_WEBGL_ERRORS')

    // 4c. Missing evidence file returns structured error (exit 2)
    const missingEvidence = await execute('game.walkthrough', {
      cwd: dir,
      positionals: ['neon-stack'],
      flags: { target: 'web', evidence: 'nonexistent-evidence.json' },
    })
    expect(missingEvidence.ok).toBe(false)
    expect(missingEvidence.error?.code).toBe('EVIDENCE_FILE_NOT_FOUND')
    expect(missingEvidence.error?.exit_code).toBe(2)
  })

  it('TK-c89b5d42e675: game.pack and game.policy.check support --all and single-game auto-slug inference', async () => {
    const packSpec = commandSpecs.find((c) => c.id === 'game.pack')
    const policySpec = commandSpecs.find((c) => c.id === 'game.policy.check')
    expect((packSpec?.inputSchema as { required?: string[] })?.required).toEqual(['channel'])
    expect((policySpec?.inputSchema as { required?: string[] })?.required).toEqual(['channel'])
    expect((packSpec?.inputSchema as { properties?: Record<string, unknown> })?.properties?.all).toBeDefined()
    expect((policySpec?.inputSchema as { properties?: Record<string, unknown> })?.properties?.all).toBeDefined()

    const dir = makeTempDir('aisaas-game-all-autoslug-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public', 'ads.txt'), 'google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0\n')
    for (const p of ['about', 'privacy', 'terms', 'contact']) {
      mkdirSync(join(dir, 'web', 'src', 'pages', p), { recursive: true })
      writeFileSync(join(dir, 'web', 'src', 'pages', p, 'index.astro'), `<h1>${p}</h1>`)
    }

    // 0 games -> --all fails with NO_GAMES_FOUND, omitted slug fails with MISSING_REQUIRED_FLAG
    const emptyPackAll = await execute('game.pack', { cwd: dir, flags: { all: true, channel: 'itch' } })
    expect(emptyPackAll.ok).toBe(false)
    expect(emptyPackAll.error?.code).toBe('NO_GAMES_FOUND')

    const emptyPolicyAll = await execute('game.policy.check', { cwd: dir, flags: { all: true, channel: 'adsense' } })
    expect(emptyPolicyAll.ok).toBe(false)
    expect(emptyPolicyAll.error?.code).toBe('NO_GAMES_FOUND')

    // 1 active game -> auto-infers slug on both game.pack and game.policy.check
    await execute('game.add', { cwd: dir, positionals: ['solo-map'], flags: { engine: 'html5' } })
    writeFileSync(
      join(dir, 'games', 'solo-map', 'main.js'),
      "export const GAME_SLUG = 'solo-map'\nlet paused = false, audioMuted = false\ndocument.addEventListener('visibilitychange', () => { paused = true; audioMuted = true })\n",
      'utf8',
    )

    const inferredPack = await execute('game.pack', { cwd: dir, flags: { channel: 'itch' } })
    expect(inferredPack.ok).toBe(true)
    expect((inferredPack.data as { slug: string }).slug).toBe('solo-map')
    expect(inferredPack.notices.join('\n')).toContain('solo-map')

    const inferredPolicy = await execute('game.policy.check', { cwd: dir, flags: { channel: 'playgama' } })
    expect(inferredPolicy.ok).toBe(true)
    expect((inferredPolicy.data as { slug: string }).slug).toBe('solo-map')
    expect(inferredPolicy.notices.join('\n')).toContain('solo-map')

    // 2 active games -> omitting slug & --all returns MISSING_REQUIRED_FLAG with availableSlugs
    await execute('game.add', { cwd: dir, positionals: ['second-map'], flags: { engine: 'html5' } })
    // Force second-map main.js to a bare stub (missing blur pause/mute) to verify partial failure aggregation on playgama
    writeFileSync(
      join(dir, 'games', 'second-map', 'main.js'),
      "// Stub without blur pause\nexport const GAME_SLUG = 'second-map'\n",
      'utf8',
    )
    const multiPolicyNoSlug = await execute('game.policy.check', { cwd: dir, flags: { channel: 'playgama' } })
    expect(multiPolicyNoSlug.ok).toBe(false)
    expect(multiPolicyNoSlug.error?.code).toBe('MISSING_REQUIRED_FLAG')
    expect((multiPolicyNoSlug.data as { availableSlugs: string[] }).availableSlugs).toEqual([
      'solo-map',
      'second-map',
    ])

    // --all on playgama catches second-map failure while reporting solo-map pass
    const multiPolicyAllFail = await execute('game.policy.check', {
      cwd: dir,
      flags: { all: true, channel: 'playgama' },
    })
    expect(multiPolicyAllFail.ok).toBe(false)
    expect(multiPolicyAllFail.error?.code).toBe('POLICY_CHECK_FAILED')
    const multiPolicyData = multiPolicyAllFail.data as {
      total: number
      passed: number
      failed: number
      failedSlugs: string[]
    }
    expect(multiPolicyData.total).toBe(2)
    expect(multiPolicyData.passed).toBe(1)
    expect(multiPolicyData.failed).toBe(1)
    expect(multiPolicyData.failedSlugs).toEqual(['second-map'])

    // --all on itch pack succeeds for both
    const multiPackAll = await execute('game.pack', {
      cwd: dir,
      flags: { all: true, channel: 'itch' },
    })
    expect(multiPackAll.ok).toBe(true)
    const multiPackData = multiPackAll.data as { total: number; passed: number; failed: number }
    expect(multiPackData.total).toBe(2)
    expect(multiPackData.passed).toBe(2)
    expect(multiPackData.failed).toBe(0)
  })
})
