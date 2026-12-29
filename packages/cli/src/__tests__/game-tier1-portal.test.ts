import { deflateSync } from 'node:zlib'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  execute,
  samplePngBufferColors,
  stripSiteShellAndExternalFonts,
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

function makeMinimalRgbaPng(width: number, height: number, pixelFn: (x: number, y: number) => [number, number, number, number]): Buffer {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff
    for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4))
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0 // filter 0
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y)
      const o = y * (1 + width * 4) + 1 + x * 4
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = b
      raw[o + 3] = a
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('Tier-1 site/games.json (v2) game portal compatibility', () => {
  it('scaffolds into site/games/<slug>/play/, preserves existing v2 catalog entries, builds, checks policy, and packs only the target game', async () => {
    const dir = makeTempDir('game-tier1-v2-')
    mkdirSync(join(dir, 'site', 'games', 'existing-game', 'play'), { recursive: true })
    mkdirSync(join(dir, 'content', 'pages'), { recursive: true })
    mkdirSync(join(dir, 'dist', 'games', 'existing-game', 'play'), { recursive: true })

    for (const slug of ['about', 'privacy', 'terms', 'contact']) {
      writeFileSync(join(dir, 'content', 'pages', `${slug}.html`), `<h1>${slug}</h1><p>${'word '.repeat(70)}</p>`)
    }
    writeFileSync(join(dir, 'site', 'ads.txt'), 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n')
    writeFileSync(
      join(dir, 'dist', 'about.html'),
      `<h1>About</h1><p>${'word '.repeat(75)}</p><script>localStorage.setItem("x","1")</script><a href="/games/existing-game/">Cross</a>`,
    )
    writeFileSync(join(dir, 'site', 'games', 'existing-game', 'play', 'index.html'), '<!doctype html><html><body>Existing</body></html>')

    const initialV2 = {
      version: 2,
      games: [
        {
          slug: 'existing-game',
          title: 'Existing Game',
          status: 'published',
          audience: 'general',
          popularity: 2,
          variants: [{ slug: 'default', playPath: '/games/existing-game/play/', image: '/media/covers/existing.jpg' }],
        },
      ],
      categories: [{ id: 'puzzle-strategy', title: 'Puzzle & Strategy' }],
    }
    writeFileSync(join(dir, 'site', 'games.json'), JSON.stringify(initialV2, null, 2))

    // 1. game.add preserves v2 schema and writes to site/games/mancala/play/
    const addRes = await execute('game.add', {
      cwd: dir,
      positionals: ['mancala'],
      flags: { engine: 'html5', title: 'Mancala' },
    })
    expect(addRes.ok).toBe(true)
    expect(existsSync(join(dir, 'content', 'games.json'))).toBe(false)
    expect(existsSync(join(dir, 'public', 'covers', 'mancala.svg'))).toBe(false)
    expect(existsSync(join(dir, 'site', 'games', 'mancala', 'play', 'index.html'))).toBe(true)
    expect(existsSync(join(dir, 'site', 'games', 'mancala', 'play', 'main.js'))).toBe(true)

    const savedV2 = JSON.parse(readFileSync(join(dir, 'site', 'games.json'), 'utf8'))
    expect(savedV2.version).toBe(2)
    expect(savedV2.games).toHaveLength(2)
    expect(savedV2.games[0].slug).toBe('existing-game')
    expect(savedV2.games[1].slug).toBe('mancala')
    expect(savedV2.games[1].variants[0].playPath).toBe('/games/mancala/play/')

    // 2. game.build resolves site/games/mancala/play
    const buildRes = await execute('game.build', {
      cwd: dir,
      positionals: ['mancala'],
      flags: { target: 'web' },
    })
    expect(buildRes.ok).toBe(true)
    expect(existsSync(join(dir, 'site', 'games', 'mancala', 'play', 'build', 'web', 'index.html'))).toBe(true)

    // 3. game.policy.check works on single game and --all adsense
    const policySingle = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['mancala'],
      flags: { channel: 'playgama' },
    })
    expect(policySingle.ok).toBe(true)

    const policyAdsenseAll = await execute('game.policy.check', {
      cwd: dir,
      flags: { all: true, channel: 'adsense' },
    })
    expect(policyAdsenseAll.ok).toBe(true)

    // 4. game.pack packages only site/games/mancala/play/build/web (NOT root dist/about.html!)
    const packRes = await execute('game.pack', {
      cwd: dir,
      positionals: ['mancala'],
      flags: { channel: 'playgama', 'dry-run': true },
    })
    expect(packRes.ok).toBe(true)
    const packedData = packRes.data as { file_count: number; violations: unknown[] }
    expect(packedData.violations).toHaveLength(0)
    expect(packedData.file_count).toBe(2) // index.html + main.js (playtest.json stripped)

    // Missing slug in multi-game portal fails cleanly instead of falling back to root dist/
    const missingPack = await execute('game.pack', {
      cwd: dir,
      positionals: ['non-existent-game'],
      flags: { channel: 'playgama', 'dry-run': true },
    })
    expect(missingPack.ok).toBe(false)
    expect(missingPack.error?.code).toBe('BUILD_OUTPUT_MISSING')
  })

  it('strips script and link tags marked with data-site-shell and skips static Play Next graph when catalog has no playNext arrays', () => {
    const html = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="/shared/play-about.css" data-site-shell="style">',
      '</head><body>',
      '<header data-site-shell="header"><a href="/games/">All games</a></header>',
      '<canvas id="game-canvas"></canvas>',
      '<section class="play-about" data-site-shell="about"><a href="/games/mancala/">Guide</a></section>',
      '<script src="/analytics.js" data-site-shell="script" defer></script>',
      '</body></html>',
    ].join('\n')
    const stripped = stripSiteShellAndExternalFonts(html)
    expect(stripped).not.toContain('play-about.css')
    expect(stripped).not.toContain('analytics.js')
    expect(stripped).not.toContain('/games/mancala/')
    expect(stripped).toContain('id="game-canvas"')

    const wt = validateGameWalkthrough({
      slug: 'mancala',
      target: 'web',
      qaTagged: true,
      gameReadyFired: true,
      gameReadyDurationMs: 120,
      consoleErrors: [],
      webglErrors: [],
      pausedOnBlur: true,
      audioMutedOnBlur: true,
      resumeButtonVisibleInViewport: true,
      resumedOnClick: true,
      keyScrollDelta: { space: 0, arrowDown: 0, arrowUp: 0 },
      asyncClsScore: 0,
      canvasNonBlank: true,
      canvasDistinctColors: 5,
      gamesCatalog: [{ slug: 'mancala', title: 'Mancala' } as never],
    })
    expect(wt.ok).toBe(true)
    expect(wt.graphReport).toBeNull()
  })

  it('samples multi-color vs solid-color PNG screenshot buffers accurately', () => {
    const solid = makeMinimalRgbaPng(32, 32, () => [16, 24, 32, 255])
    const solidSample = samplePngBufferColors(solid)
    expect(solidSample.found).toBe(true)
    expect(solidSample.nonBlank).toBe(false)
    expect(solidSample.distinctColors).toBe(1)

    const multi = makeMinimalRgbaPng(32, 32, (x, y) =>
      x < 16 ? (y < 16 ? [240, 180, 40, 255] : [30, 160, 120, 255]) : [50, 90, 210, 255],
    )
    const multiSample = samplePngBufferColors(multi)
    expect(multiSample.found).toBe(true)
    expect(multiSample.nonBlank).toBe(true)
    expect(multiSample.distinctColors).toBe(3)
  })
})
