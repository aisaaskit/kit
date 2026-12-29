import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildComplianceContextFromDisk,
  execute,
  packGameForChannel,
  stripSiteShellAndExternalFonts,
} from '../services/game/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('game P0 fixes: nested site shell stripping in pack', () => {
  it('strips nested same-tag elements inside data-site-shell without truncating early', () => {
    const html = [
      '<!doctype html><html><body>',
      '<div data-site-shell="header"><div class="inner"><div class="brand">Portal</div></div><a href="https://leaked.example">Leaked</a></div>',
      '<main><canvas id="game"></canvas></main>',
      '<footer data-site-footer="1"><div class="links"><a href="https://footer.example">Footer</a></div></footer>',
      '</body></html>',
    ].join('\n')

    const stripped = stripSiteShellAndExternalFonts(html)
    expect(stripped).not.toContain('leaked.example')
    expect(stripped).not.toContain('footer.example')
    expect(stripped).not.toContain('class="inner"')
    expect(stripped).toContain('<main><canvas id="game"></canvas></main>')

    const packRes = packGameForChannel({
      slug: 'nested-shell-game',
      channel: 'playgama',
      dryRun: true,
      files: {
        'index.html': html,
        'main.js': 'export const ok = true;\n',
      },
    })
    expect(packRes.ok).toBe(true)
    expect(packRes.compliance.violations).toEqual([])
  })
})

describe('game P0 fixes: real disk compliance detection & qualification manifest', () => {
  it('detects injected XHS compat shim on disk and honors .aisaas/game-qualifications.json', async () => {
    const dir = makeTempDir('game-p0-xhs-')
    await execute('game.add', { cwd: dir, positionals: ['water-sort'], flags: { engine: 'html5' } })
    const buildRes = await execute('game.build', {
      cwd: dir,
      positionals: ['water-sort'],
      flags: { target: 'xhs', 'channel-app-id': 'xhs_test_1' },
    })
    expect(buildRes.ok).toBe(true)

    // After xhs build, hasXhsShim MUST be true (no false positive on xhs.compat_shim)
    const ctxAfterBuild = buildComplianceContextFromDisk(dir, 'water-sort', 'xhs')
    expect(ctxAfterBuild.hasXhsShim).toBe(true)

    const preQualCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['water-sort'],
      flags: { channel: 'xhs' },
    })
    expect(preQualCheck.ok).toBe(false)
    const preFailedIds = ((preQualCheck.data as { failedRules: Array<{ ruleId: string }> }).failedRules).map(
      (r) => r.ruleId,
    )
    expect(preFailedIds).not.toContain('xhs.compat_shim')
    expect(preFailedIds).toContain('xhs.entity_qualification')

    // Supplying real qualification manifest allows xhs policy check to pass cleanly
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'game-qualifications.json'),
      JSON.stringify(
        {
          defaults: {
            entityType: 'enterprise',
            monetization: 'iaa',
            hasSoftwareCopyright: true,
            hasIcpFiling: true,
            hasPrivacyPopup: true,
            hasAntiAddiction: true,
          },
          games: {
            'water-sort': {
              ageRating: '8+',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const postQualCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['water-sort'],
      flags: { channel: 'xhs' },
    })
    expect(postQualCheck.ok).toBe(true)
    expect(postQualCheck.verdict).toBe('passed')
  })

  it('catches direct localStorage in playgama policy check and ignores comments', async () => {
    const dir = makeTempDir('game-p0-ls-')
    await execute('game.add', { cwd: dir, positionals: ['ls-game'], flags: { engine: 'html5' } })

    // Comment-only localStorage + real blur pause/mute must PASS
    writeFileSync(
      join(dir, 'games', 'ls-game', 'main.js'),
      [
        '// Never use localStorage directly on Playgama',
        'let paused = false, audioMuted = false;',
        "window.addEventListener('blur', () => { paused = true; audioMuted = true; });",
      ].join('\n'),
      'utf8',
    )
    const commentCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['ls-game'],
      flags: { channel: 'playgama' },
    })
    expect(commentCheck.ok).toBe(true)

    // Real localStorage usage MUST FAIL playgama.forbid_direct_localstorage
    writeFileSync(
      join(dir, 'games', 'ls-game', 'main.js'),
      [
        'let paused = false, audioMuted = false;',
        "window.addEventListener('blur', () => { paused = true; audioMuted = true; });",
        "localStorage.setItem('best', '100');",
      ].join('\n'),
      'utf8',
    )
    const lsCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['ls-game'],
      flags: { channel: 'playgama' },
    })
    expect(lsCheck.ok).toBe(false)
    const failedIds = ((lsCheck.data as { failedRules: Array<{ ruleId: string }> }).failedRules).map(
      (r) => r.ruleId,
    )
    expect(failedIds).toContain('playgama.forbid_direct_localstorage')
  })

  it('catches outbound/cross-promo in game bundle and kids page ads in adsense policy check', async () => {
    const dir = makeTempDir('game-p0-kids-outbound-')
    await execute('game.add', { cwd: dir, positionals: ['promo-game'], flags: { engine: 'html5' } })
    writeFileSync(
      join(dir, 'games', 'promo-game', 'main.js'),
      "let paused = false, audioMuted = false; window.addEventListener('blur', () => { paused = true; audioMuted = true; });\n",
      'utf8',
    )
    writeFileSync(
      join(dir, 'games', 'promo-game', 'index.html'),
      '<!doctype html><html><body><a href="https://other-site.example">More</a><canvas id="c"></canvas></body></html>',
      'utf8',
    )

    const pokiCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['promo-game'],
      flags: { channel: 'poki' },
    })
    expect(pokiCheck.ok).toBe(false)
    const pokiFailed = ((pokiCheck.data as { failedRules: Array<{ ruleId: string }> }).failedRules).map(
      (r) => r.ruleId,
    )
    expect(pokiFailed).toContain('poki.no_outbound_or_cross_promo')

    // Kids page with AdSense must fail adsense.zero_kids_page_ads
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public', 'ads.txt'), 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n')
    for (const p of ['about', 'privacy', 'terms', 'contact']) {
      mkdirSync(join(dir, 'src', 'pages'), { recursive: true })
      writeFileSync(join(dir, 'src', 'pages', `${p}.astro`), `<h1>${p}</h1>`)
    }
    mkdirSync(join(dir, 'dist', 'kids', 'puzzle'), { recursive: true })
    writeFileSync(
      join(dir, 'dist', 'kids', 'puzzle', 'index.html'),
      '<html><head><script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script></head><body>Kids</body></html>',
    )

    const adsenseCheck = await execute('game.policy.check', {
      cwd: dir,
      positionals: ['promo-game'],
      flags: { channel: 'adsense' },
    })
    expect(adsenseCheck.ok).toBe(false)
    const adsenseFailed = ((adsenseCheck.data as { failedRules: Array<{ ruleId: string }> }).failedRules).map(
      (r) => r.ruleId,
    )
    expect(adsenseFailed).toContain('adsense.zero_kids_page_ads')
    expect(adsenseFailed).not.toContain('adsense.trust_chain_pages')
  })
})

describe('game P0 fixes: game ads audit Tier-1 Astro / legacy layout support', () => {
  it('reads site/ads.txt, infers adsense when games.json is absent, and scans src/ for stripAdsense residue', async () => {
    const dir = makeTempDir('game-p0-astro-ads-')
    mkdirSync(join(dir, 'site'), { recursive: true })
    mkdirSync(join(dir, 'src', 'layouts'), { recursive: true })
    mkdirSync(join(dir, 'dist'), { recursive: true })

    writeFileSync(join(dir, 'site', 'ads.txt'), 'google.com, pub-7212549467877333, DIRECT, f08c47fec0942fa0\n')
    writeFileSync(
      join(dir, 'src', 'layouts', 'Base.astro'),
      '---\nconst stripAdsense = true;\n---\n<html><body><slot /></body></html>',
    )
    writeFileSync(join(dir, 'dist', 'index.html'), '<html><body>Hello</body></html>')

    const res = await execute('game.ads.audit', { cwd: dir, flags: {} })
    expect(res.ok).toBe(false)
    const data = res.data as { adProvider: string; findings: Array<{ code: string; details?: { file?: string } }> }
    expect(data.adProvider).toBe('adsense')
    const codes = data.findings.map((f) => f.code)
    expect(codes).not.toContain('MISSING_ADS_TXT')
    expect(codes).toContain('STRIP_ADSENSE_RESIDUE')
    expect(data.findings.some((f) => f.details?.file === 'src/layouts/Base.astro')).toBe(true)
  })
})

describe('game P0 fixes: game.add solver copy accuracy', () => {
  it('does not claim a free solver exists when --with-solver is omitted', async () => {
    const dir = makeTempDir('game-p0-add-copy-')
    await execute('game.add', { cwd: dir, positionals: ['neon-snake'], flags: { engine: 'phaser' } })
    const catalog = JSON.parse(readFileSync(join(dir, 'content', 'games.json'), 'utf8'))
    const entry = catalog.games[0] as { tldr: string; faqs: Array<{ question: string; answer: string }> }
    expect(entry.tldr.toLowerCase()).not.toContain('companion solver')
    expect(entry.faqs.some((f) => /free solver/i.test(f.question))).toBe(false)
  })
})
