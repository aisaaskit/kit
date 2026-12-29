import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import type { GameRegistryEntry } from '@aisaaskit/game-sdk'
import {
  buildComplianceContextFromDisk,
  detectOrphanGames,
  packGameForChannel,
  stripSiteShellAndExternalFonts,
  summarizePackedFiles,
  syncGameSitemapXml,
  validateChannelCompliance,
  validateGameWalkthrough,
} from '../services/game/index.js'

function parseZipEntries(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const decoder = new TextDecoder()
  const out = new Map<string, string>()
  let offset = 0
  while (offset + 4 <= zip.byteLength) {
    const sig = view.getUint32(offset, true)
    if (sig !== 0x04034b50) break
    const method = view.getUint16(offset + 8, true)
    const compSize = view.getUint32(offset + 18, true)
    const nameLen = view.getUint16(offset + 26, true)
    const extraLen = view.getUint16(offset + 28, true)
    const name = decoder.decode(zip.subarray(offset + 30, offset + 30 + nameLen))
    const dataStart = offset + 30 + nameLen + extraLen
    const rawPayload = zip.subarray(dataStart, dataStart + compSize)
    const bytes = method === 8 ? inflateRawSync(rawPayload) : rawPayload
    out.set(name, decoder.decode(bytes))
    offset = dataStart + compSize
  }
  return out
}

describe('Portal & mini-game packager compliance gates', () => {
  it('strips site shell and external Google Fonts when packing', () => {
    const rawHtml = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700">',
      '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script>',
      '</head><body>',
      '<header data-site-shell="header"><a href="https://example.com">Home</a></header>',
      '<canvas id="game"></canvas>',
      '<footer data-site-shell="footer"><a href="/privacy/">Privacy</a></footer>',
      '</body></html>',
    ].join('\n')

    const stripped = stripSiteShellAndExternalFonts(rawHtml)
    expect(stripped).not.toContain('fonts.googleapis.com')
    expect(stripped).not.toContain('adsbygoogle.js')
    expect(stripped).not.toContain('data-site-shell')
    expect(stripped).toContain('<canvas id="game"></canvas>')
  })

  it('catches Playgama direct localStorage violation and passes clean GameBridge bundle', () => {
    const badPack = packGameForChannel({
      slug: 'rune-blocks',
      channel: 'playgama',
      dryRun: true,
      files: {
        'index.html': '<!doctype html><html><body><canvas></canvas><script src="./main.js"></script></body></html>',
        'main.js': 'window.localStorage.setItem("score", "42");',
      },
    })
    expect(badPack.ok).toBe(false)
    expect(badPack.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(badPack.compliance.violations.map((v) => v.code)).toContain('PLAYGAMA_DIRECT_LOCALSTORAGE')

    const goodPack = packGameForChannel({
      slug: 'rune-blocks',
      channel: 'playgama',
      dryRun: true,
      files: {
        'index.html': '<!doctype html><html><body><canvas></canvas><script src="./main.js"></script></body></html>',
        'main.js': 'bridge.storage.set("score", "42");',
      },
    })
    expect(goodPack.ok).toBe(true)
    expect(goodPack.compliance.violations).toHaveLength(0)
  })

  it('enforces Y8 and Kongregate noOutbound, noCrossPromo, and offline zero-external-request gates', () => {
    const badY8 = validateChannelCompliance(
      {
        'index.html':
          '<html><body><a href="https://example.com">Visit site</a><div class="play-next"><a href="/games/other/">Next</a></div></body></html>',
        'main.js': 'fetch("https://api.external.test/leaderboard");',
      },
      'y8',
    )
    expect(badY8.ok).toBe(false)
    const codes = badY8.violations.map((v) => v.code)
    expect(codes).toContain('CHANNEL_OUTBOUND_LINK')
    expect(codes).toContain('CHANNEL_CROSS_PROMO')
    expect(codes).toContain('OFFLINE_EXTERNAL_REQUEST')

    const badKong = validateChannelCompliance(
      {
        'index.html': '<html><body><div data-cross-promo="true">More games</div></body></html>',
        'main.js': 'window.open("https://discord.gg/abc");',
      },
      'kongregate',
    )
    expect(badKong.ok).toBe(false)
    expect(badKong.violations.map((v) => v.code)).toContain('CHANNEL_OUTBOUND_LINK')
    expect(badKong.violations.map((v) => v.code)).toContain('CHANNEL_CROSS_PROMO')
  })

  it('auto-injects XHS shim when packing for xhs and rejects >4MB mini-game bundles', () => {
    const okXhs = packGameForChannel({
      slug: 'alchemy-breaker',
      channel: 'xhs',
      dryRun: true,
      files: {
        'game.js': "console.log('start');",
      },
    })
    expect(okXhs.ok).toBe(true)
    expect(String(okXhs.files['game.js'])).toContain('globalThis.wx = xhs')

    const bigWx = packGameForChannel({
      slug: 'too-big',
      channel: 'wx',
      dryRun: true,
      files: {
        'game.js': 'console.log(1);',
        'assets.bin': new Uint8Array(4 * 1024 * 1024 + 512),
      },
    })
    expect(bigWx.ok).toBe(false)
    expect(bigWx.compliance.violations.map((v) => v.code)).toContain('MINIGAME_BUDGET_EXCEEDED')
  })

  it('ignores node_modules, .git, .aisaas, .wrangler, and nested build/ when reading sourceDir and summarizes files compactly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aisaas-pack-ignore-'))
    try {
      writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body><canvas></canvas></body></html>')
      writeFileSync(join(dir, 'main.js'), 'console.log("ok")')
      for (const ignored of ['node_modules', '.git', '.aisaas', '.wrangler', 'build']) {
        mkdirSync(join(dir, ignored, 'sub'), { recursive: true })
        writeFileSync(join(dir, ignored, 'sub', 'leak.js'), 'localStorage.setItem("x","1")')
      }

      const res = packGameForChannel({
        slug: 'neon-stack',
        channel: 'playgama',
        sourceDir: dir,
        dryRun: true,
      })
      expect(res.ok).toBe(true)
      expect(Object.keys(res.files).sort()).toEqual(['index.html', 'main.js'])

      const summary = summarizePackedFiles(res.files)
      expect(summary.file_count).toBe(2)
      expect(summary.truncated).toBe(false)
      expect(summary.files.map((f) => f.path)).toEqual(['index.html', 'main.js'])
      expect(summary.total_bytes).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('syncGameSitemapXml preserves non-trailing-slash style and deduplicates existing entries', () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      '  <url><loc>https://prism.example/games/water-sort</loc></url>',
      '</urlset>',
      '',
    ].join('\n')

    const first = syncGameSitemapXml(xml, 'neon-stack')
    expect(first.addedUrls).toEqual([
      'https://prism.example/games/neon-stack',
      'https://prism.example/games/neon-stack/play',
    ])
    expect(first.xml).toContain('<url><loc>https://prism.example/games/neon-stack</loc></url>')
    expect(first.xml).toContain('<url><loc>https://prism.example/games/neon-stack/play</loc></url>')

    const second = syncGameSitemapXml(first.xml, 'neon-stack')
    expect(second.addedUrls).toEqual([])
    expect(second.xml).toBe(first.xml)
  })

  it('ignores non-request URLs (React error links, Tailwind CSS comments, RFC 2606 .invalid, HTML canonical/OG meta, clipboard share-card URLs) while still catching real external requests', () => {
    const cleanReactTailwindBundle = validateChannelCompliance(
      {
        'index.html': [
          '<!doctype html><html><head>',
          '<link rel="canonical" href="https://mapquizhq.com/" />',
          '<meta property="og:url" content="https://mapquizhq.com/" />',
          '<meta property="og:image" content="https://mapquizhq.com/og-image.webp" />',
          '<meta name="twitter:image" content="https://mapquizhq.com/og-image.webp" />',
          '<script type="application/ld+json">{"@context":"https://schema.org","url":"https://mapquizhq.com/"}</script>',
          '<script type="module" src="/assets/index.js"></script>',
          '<link rel="stylesheet" href="/assets/index.css">',
          '</head><body><div id="root"></div></body></html>',
        ].join('\n'),
        'assets/index.css': [
          '/*! tailwindcss v4.1.12 | MIT License | https://tailwindcss.com */',
          'body{margin:0;background:#fff}',
        ].join('\n'),
        'assets/index.js': [
          'function reactErr(n){var p="https://react.dev/errors/"+n;return new Error("Minified React error #"+n+"; visit "+p)}',
          'function parseRel(o){return new URL(o,"https://example.invalid").pathname}',
          'function shareCard(score){return ["MapQuizHQ Daily #2026-12-25","Score: "+score,"https://mapquizhq.com/games/daily-geo-challenge/play/"].join(`\\n`)}',
          'async function copyShare(){await navigator.clipboard.writeText("I got 50/50!\\nhttps://mapquizhq.com/games/us-states-map/play/")}',
        ].join('\n'),
      },
      'playgama',
    )
    expect(cleanReactTailwindBundle.ok).toBe(true)
    expect(cleanReactTailwindBundle.violations).toEqual([])

    const realExternalRequests = validateChannelCompliance(
      {
        'index.html':
          '<!doctype html><html><head><script src="https://cdn.evil.test/sdk.js"></script></head><body><img src="https://cdn.evil.test/hero.png"></body></html>',
        'assets/index.css': 'body{background:url("https://cdn.evil.test/bg.png")}',
        'assets/index.js': 'const API="https://api.evil.test/scores";fetch(API);',
      },
      'playgama',
    )
    expect(realExternalRequests.ok).toBe(false)
    const offlineViolations = realExternalRequests.violations.filter(
      (v) => v.code === 'OFFLINE_EXTERNAL_REQUEST',
    )
    expect(offlineViolations.map((v) => v.file).sort()).toEqual([
      'assets/index.css',
      'assets/index.js',
      'index.html',
    ])
  })
})

describe('Game walkthrough validator & Play Next recommendation graph island detector', () => {
  const connectedGames: GameRegistryEntry[] = [
    {
      slug: 'water-sort',
      title: 'Water Sort',
      version: '1.0.0',
      engine: 'html5',
      orientation: 'portrait',
      featured: true,
      kids: false,
      archived: false,
      playNext: ['rune-blocks'],
      channels: ['playgama'],
    },
    {
      slug: 'rune-blocks',
      title: 'Rune Blocks',
      version: '1.0.0',
      engine: 'cocos',
      orientation: 'portrait',
      featured: false,
      kids: false,
      archived: false,
      playNext: ['potion-2048'],
      channels: ['wx'],
    },
    {
      slug: 'potion-2048',
      title: 'Potion 2048',
      version: '1.0.0',
      engine: 'phaser',
      orientation: 'responsive',
      featured: false,
      kids: false,
      archived: false,
      playNext: ['water-sort'],
      channels: ['itch'],
    },
  ]

  it('detects unreachable orphan island games in Play Next recommendation graph', () => {
    const withOrphan: GameRegistryEntry[] = [
      ...connectedGames,
      {
        slug: 'lonely-island',
        title: 'Lonely Island',
        version: '1.0.0',
        engine: 'html5',
        orientation: 'responsive',
        featured: false,
        kids: false,
        archived: false,
        playNext: ['island-buddy'],
        channels: [],
      },
      {
        slug: 'island-buddy',
        title: 'Island Buddy',
        version: '1.0.0',
        engine: 'html5',
        orientation: 'responsive',
        featured: false,
        kids: false,
        archived: false,
        playNext: ['lonely-island'],
        channels: [],
      },
    ]

    const graphReport = detectOrphanGames(withOrphan)
    expect(graphReport.ok).toBe(false)
    expect(graphReport.unreachableSlugs).toEqual(['island-buddy', 'lonely-island'])
    expect(graphReport.reachableSlugs).toEqual(['potion-2048', 'rune-blocks', 'water-sort'])
  })

  it('validates all walkthrough assertions (game_ready, WebGL=0, blur pause/resume, scroll lock, CLS=0, graph)', () => {
    const passReport = validateGameWalkthrough({
      slug: 'water-sort',
      target: 'web',
      qaTagged: true,
      gameReadyFired: true,
      gameReadyDurationMs: 1200,
      consoleErrors: [],
      webglErrors: [],
      pausedOnBlur: true,
      audioMutedOnBlur: true,
      resumeButtonVisibleInViewport: true,
      resumedOnClick: true,
      keyScrollDelta: { space: 0, arrowDown: 0, arrowUp: 0 },
      asyncClsScore: 0,
      viewports: [
        { name: 'desktop', width: 1366, height: 900, canvasVisibleInInitialViewport: true, horizontalOverflowPx: 0 },
        { name: 'mobile', width: 390, height: 844, canvasVisibleInInitialViewport: true, horizontalOverflowPx: 0 },
      ],
      gamesCatalog: connectedGames,
    })

    expect(passReport.ok).toBe(true)
    expect(passReport.verdict).toBe('passed')
    expect(passReport.failed).toBe(0)

    const failReport = validateGameWalkthrough({
      slug: 'broken-game',
      target: 'web',
      qaTagged: true,
      gameReadyFired: true,
      gameReadyDurationMs: 12_500,
      consoleErrors: ['Uncaught TypeError'],
      webglErrors: ['WEBGL_CONTEXT_LOST'],
      pausedOnBlur: false,
      audioMutedOnBlur: false,
      resumeButtonVisibleInViewport: false,
      resumedOnClick: false,
      keyScrollDelta: { space: 180, arrowDown: 40, arrowUp: 0 },
      asyncClsScore: 0.14,
      gamesCatalog: connectedGames,
    })

    expect(failReport.ok).toBe(false)
    expect(failReport.verdict).toBe('failed')
    const failedIds = failReport.assertions.filter((a) => !a.passed).map((a) => a.id)
    expect(failedIds).toContain('GAME_READY_TIMEOUT')
    expect(failedIds).toContain('ZERO_CONSOLE_WEBGL_ERRORS')
    expect(failedIds).toContain('BLUR_PAUSE_AND_RESUME')
    expect(failedIds).toContain('KEY_SCROLL_PREVENTED')
    expect(failedIds).toContain('ASYNC_CLS_ZERO')
  })

  it('verifies templates/game-portal/content/games.json has zero orphan island games', () => {
    const catalogUrl = new URL('../../../../templates/game-portal/content/games.json', import.meta.url)
    const catalog = JSON.parse(readFileSync(catalogUrl, 'utf8')) as { games: GameRegistryEntry[] }
    const report = detectOrphanGames(catalog.games)
    expect(report.ok).toBe(true)
    expect(report.unreachableSlugs).toEqual([])
    expect(report.brokenReferences).toEqual([])
  })

  it('outputs a clean portal-uploadable .zip archive stripping .map and .DS_Store, and measures built target bytes + real thinPageRatio', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aisaas-portal-zip-'))
    try {
      const srcDir = join(dir, 'games', 'orbit-merge', 'build', 'web')
      mkdirSync(srcDir, { recursive: true })
      writeFileSync(
        join(srcDir, 'index.html'),
        '<!doctype html><html><body><header data-site-shell="header">Nav</header><canvas id="game"></canvas></body></html>',
      )
      writeFileSync(
        join(srcDir, 'main.js'),
        'console.log("orbit");\n//# sourceMappingURL=main.js.map\n',
      )
      writeFileSync(join(srcDir, 'main.js.map'), '{"version":3,"sources":["main.ts"]}')
      writeFileSync(join(srcDir, '.DS_Store'), 'mac-finder-junk')

      const outDir = join(dir, 'packed-poki')
      const res = packGameForChannel({
        slug: 'orbit-merge',
        channel: 'poki',
        sourceDir: srcDir,
        outDir,
      })
      expect(res.ok).toBe(true)
      expect(Object.keys(res.files).sort()).toEqual(['index.html', 'main.js'])
      expect(String(res.files['main.js'])).not.toContain('sourceMappingURL')
      expect(res.writtenZipPath).toBe(join(outDir, 'orbit-merge-poki.zip'))
      expect(existsSync(res.writtenZipPath!)).toBe(true)
      expect(res.zipBytes).toBeGreaterThan(0)

      const zipBytesOnDisk = readFileSync(res.writtenZipPath!)
      const extracted = parseZipEntries(zipBytesOnDisk)
      expect(Array.from(extracted.keys()).sort()).toEqual(['index.html', 'main.js'])
      expect(extracted.get('index.html')).toContain('<canvas id="game"></canvas>')
      expect(extracted.get('index.html')).not.toContain('data-site-shell')
      expect(extracted.get('main.js')).not.toContain('sourceMappingURL')

      // Verify buildComplianceContextFromDisk measures built target bytes (excluding .map/.DS_Store) and real thinPageRatio
      mkdirSync(join(dir, 'dist', 'games', 'a', 'play'), { recursive: true })
      mkdirSync(join(dir, 'dist', 'games', 'b', 'play'), { recursive: true })
      writeFileSync(join(dir, 'dist', 'index.html'), `<html><body><h1>Home</h1><p>${'word '.repeat(90)}</p></body></html>`)
      writeFileSync(join(dir, 'dist', 'games', 'a', 'play', 'index.html'), '<html><head><meta name="robots" content="noindex, follow"></head><body><h1>Play A</h1></body></html>')
      writeFileSync(join(dir, 'dist', 'games', 'b', 'play', 'index.html'), '<html><head><meta name="robots" content="noindex, follow"></head><body><h1>Play B</h1></body></html>')

      const ctx = buildComplianceContextFromDisk(dir, 'orbit-merge', 'poki')
      expect(ctx.mainPackageBytes).toBeGreaterThan(0)
      // 2 thin play pages out of 3 built HTML pages = 0.6667 (NOT hardcoded 0.2!)
      expect(ctx.thinPageRatio).toBeCloseTo(2 / 3, 3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
