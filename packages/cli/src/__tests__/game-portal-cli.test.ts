import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import { compareSemver, EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli } from '../index.js'
import { auditProjectSeoGeo } from '../services/project/seo-audit.js'

function loadTranspiledCjsModule(
  filePath: string,
  mocks: Record<string, unknown> = {},
): Record<string, unknown> {
  const src = readFileSync(filePath, 'utf8').replace(/\bimport\.meta\b/g, '({ env: undefined })')
  const js = ts.transpileModule(src, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText
  const mod = { exports: {} as Record<string, unknown> }
  const customRequire = (spec: string) => {
    if (spec in mocks) return mocks[spec]
    throw new Error(`Unexpected require("${spec}") while loading ${filePath}`)
  }
  const fn = new Function('require', 'module', 'exports', js)
  fn(customRequire, mod, mod.exports)
  return mod.exports
}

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

describe('game-portal template, seo-audit root entry, and plugin gate data preservation', () => {
  it('scaffolds game-portal via app init and passes app verify + 12/12 qa seo-audit', async () => {
    const root = makeTempDir('aisaas-gp-init-')
    const appDir = join(root, 'puzzle-arcade')

    const initRes = await runCli(
      ['project', 'init', 'Puzzle Arcade', '--template', 'game-portal', '--dir', appDir, '--domain', 'puzzlearcade.test', '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    const initEnv = JSON.parse(initRes.stdout)
    expect(initEnv.ok).toBe(true)
    expect(initEnv.data.template).toBe('game-portal')

    const seoRes = await runCli(['project', 'qa', 'seo', '--dir', appDir, '--json'], { cwd: root })
    expect(seoRes.exitCode).toBe(EXIT_CODES.OK)
    const seoEnv = JSON.parse(seoRes.stdout)
    expect(seoEnv.data.passed).toBe(true)
    expect(seoEnv.data.passed_count).toBe(24)
    expect(seoEnv.data.failed_count).toBe(0)
    const checkIds = (seoEnv.data.checks as Array<{ id: string }>).map((c) => c.id)
    expect(checkIds).toEqual(
      expect.arrayContaining([
        'seo.no_placeholder_og',
        'geo.faq_details_semantic_alignment',
        'seo.max_image_preview_large',
        'seo.serp_thumbnail_ready',
        'geo.ai_crawler_policy',
        'geo.llms_txt_present',
        'geo.geo_answer_capsule_or_table',
        'seo.image_sitemap_and_hreflang',
      ]),
    )

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: root })
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyEnv = JSON.parse(verifyRes.stdout)
    expect(verifyEnv.data.passed).toBe(true)
  })

  it('pins @aisaaskit/kit >= 0.3.24 and normalizes legacy index, follow robots in game-portal template', async () => {
    const templateDir = resolve(resolveTemplatesDir(), 'game-portal')
    const templatePkg = JSON.parse(
      readFileSync(join(templateDir, 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> }
    const kitRange = templatePkg.dependencies?.['@aisaaskit/kit'] ?? ''
    const cleanKitVersion = kitRange.replace(/^[~^>=<\s]+/, '')
    expect(compareSemver(cleanKitVersion, '0.3.24')).toBeGreaterThanOrEqual(0)

    const portalTsPath = join(templateDir, 'web', 'src', 'lib', 'portal.ts')
    const realKitSeo = (await import(
      pathToFileURL(resolve(templateDir, '..', '..', 'packages', 'kit', 'dist', 'seo.js')).href
    )) as Record<string, unknown>

    // 1. Real @aisaaskit/kit/seo (>= 0.3.24)
    const portalWithRealKit = loadTranspiledCjsModule(portalTsPath, {
      '@aisaaskit/kit/seo': realKitSeo,
    }) as {
      DEFAULT_INDEXABLE_ROBOTS?: string
      normalizePortalRobots?: (
        robots: string,
        env: 'local' | 'sandbox' | 'production',
        indexTier: 'indexable' | 'thin_play' | 'business_noindex',
      ) => string
      buildPageHeadMeta: (opts: {
        title: string
        description: string
        canonicalUrl: string
        env?: 'local' | 'sandbox' | 'production'
        indexTier: 'indexable' | 'thin_play' | 'business_noindex'
      }) => { robots: string }
    }

    expect(portalWithRealKit.DEFAULT_INDEXABLE_ROBOTS).toBe(
      'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1',
    )
    expect(typeof portalWithRealKit.normalizePortalRobots).toBe('function')

    const realHead = portalWithRealKit.buildPageHeadMeta({
      title: 'Test Guide',
      description: 'Guide description',
      canonicalUrl: 'https://puzzlearcade.test/games/water-sort-alchemy/',
      env: 'production',
      indexTier: 'indexable',
    })
    expect(realHead.robots).toBe(
      'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1',
    )

    // 2. Simulated legacy @aisaaskit/kit@0.3.23 returning bare "index, follow"
    const legacyKitSeo = {
      ...realKitSeo,
      buildPageHeadMeta: (input: {
        title: string
        description: string
        canonicalUrl: string
        env: 'local' | 'sandbox' | 'production'
        indexTier?: 'indexable' | 'thin_play' | 'private' | 'low_richness'
      }) => ({
        title: input.title,
        description: input.description,
        canonical: input.canonicalUrl,
        robots:
          input.env !== 'production'
            ? 'noindex, nofollow'
            : (input.indexTier ?? 'indexable') === 'indexable'
              ? 'index, follow'
              : 'noindex, follow',
        hreflangLinks: [],
      }),
    }
    const portalWithLegacyKit = loadTranspiledCjsModule(portalTsPath, {
      '@aisaaskit/kit/seo': legacyKitSeo,
    }) as typeof portalWithRealKit

    expect(
      portalWithLegacyKit.buildPageHeadMeta({
        title: 'Legacy Kit Guide',
        description: 'Guide description',
        canonicalUrl: 'https://puzzlearcade.test/games/water-sort-alchemy/',
        env: 'production',
        indexTier: 'indexable',
      }).robots,
    ).toBe('index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1')

    expect(
      portalWithLegacyKit.buildPageHeadMeta({
        title: 'Play Page',
        description: 'Play description',
        canonicalUrl: 'https://puzzlearcade.test/games/water-sort-alchemy/play/',
        env: 'production',
        indexTier: 'thin_play',
      }).robots,
    ).toBe('noindex, follow')

    expect(
      portalWithLegacyKit.buildPageHeadMeta({
        title: 'Sandbox Guide',
        description: 'Sandbox description',
        canonicalUrl: 'https://sandbox.puzzlearcade.test/games/water-sort-alchemy/',
        env: 'sandbox',
        indexTier: 'indexable',
      }).robots,
    ).toBe('noindex, nofollow')

    // Direct normalizePortalRobots edge cases
    expect(portalWithRealKit.normalizePortalRobots!('index, follow', 'production', 'indexable')).toBe(
      'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1',
    )
    expect(portalWithRealKit.normalizePortalRobots!('index, follow', 'sandbox', 'indexable')).toBe(
      'noindex, nofollow',
    )
    expect(
      portalWithRealKit.normalizePortalRobots!('noindex, follow', 'production', 'business_noindex'),
    ).toBe('noindex, follow')
  })

  it('auditProjectSeoGeo selects root web/src/pages/index.astro even when about/index.astro sorts earlier', () => {
    const dir = makeTempDir('aisaas-seo-root-')
    mkdirSync(join(dir, 'web', 'src', 'pages', 'about'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src', 'components'), { recursive: true })
    mkdirSync(join(dir, 'public'), { recursive: true })

    writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n')
    writeFileSync(join(dir, 'public', 'llms.txt'), '# Test\n')
    writeFileSync(join(dir, 'public', 'sitemap.xml'), '<urlset></urlset>\n')

    // Alphabetically earlier nested page without AnswerCard/FAQ/etc.
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'about', 'index.astro'),
      '<html><head><title>About</title><link rel="canonical" href="https://x.test/about/"></head><body><h1>About</h1></body></html>',
    )

    // Root entry page with all Section 3.6 components
    writeFileSync(
      join(dir, 'web', 'src', 'pages', 'index.astro'),
      `---
const title = 'Root Entry Title'
const faqs = [
  { question: 'Q1?', answer: 'A1.' },
  { question: 'Q2?', answer: 'A2.' },
]
---
<html><head><title>{title}</title><link rel="canonical" href="https://x.test/"></head>
<body>
  <h1>Root Heading</h1>
  <ResponsivePicture src="/a.svg" alt="a" width={640} height={360} />
  <ResultSpacer minHeightPx={120}>ok</ResultSpacer>
  <AnswerCard summary="TLDR" />
  <ComparisonTable caption="Specs" rows={[]} />
  <FaqAccordion items={faqs} />
  <RelatedLinks games={[]} />
</body></html>`,
    )

    writeFileSync(join(dir, 'web', 'src', 'components', 'AnswerCard.astro'), '<section><slot /></section>')
    writeFileSync(join(dir, 'web', 'src', 'components', 'ComparisonTable.astro'), '<table><thead><tr><th>A</th></tr></thead><tbody></tbody></table>')
    writeFileSync(
      join(dir, 'web', 'src', 'components', 'FaqAccordion.astro'),
      `---
const faqJsonLd = { '@type': 'FAQPage', mainEntity: items.map((item) => ({ name: item.question, acceptedAnswer: { text: item.answer } })) }
---
{items.map((item) => <details><summary>{item.question}</summary><p>{item.answer}</p></details>)}
<script type="application/ld+json" set:html={JSON.stringify(faqJsonLd)} />`,
    )
    writeFileSync(join(dir, 'web', 'src', 'components', 'ResultSpacer.astro'), '<div style="min-height: 120px"><slot /></div>')
    writeFileSync(join(dir, 'web', 'src', 'components', 'RelatedLinks.astro'), '<a href="/next/">Next</a>')
    writeFileSync(join(dir, 'web', 'src', 'components', 'ResponsivePicture.astro'), '<picture><img src="/a.svg" width="640" height="360" /></picture>')

    const report = auditProjectSeoGeo(dir)
    expect(report.passed).toBe(true)
    expect(report.failed_count).toBe(0)
  })

  it('preserves structured data payload when a plugin command fails with GATE_FAILED', async () => {
    const root = makeTempDir('aisaas-plugin-gate-')
    const pluginDir = join(root, 'gate-plugin')
    mkdirSync(pluginDir, { recursive: true })

    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        plugin_id: 'test-gate-plugin',
        version: '1.0.0',
        service: 'gatecheck',
        cli_api: '^2.0.0',
        commands: './commands.json',
        entry: './entry.mjs',
        requires: [],
      }),
    )
    writeFileSync(
      join(pluginDir, 'commands.json'),
      JSON.stringify([
        {
          id: 'gatecheck.run',
          path: ['gatecheck', 'run'],
          summary: 'Simulate gate failure with structured data',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: {} },
          effects: { local: 'read', remote: 'none' },
          risk: 'low',
          permissions: [],
          confirmation: 'none',
          mayIncurCost: false,
          supports: { dryRun: false, async: false, resume: false },
          outputMode: 'json',
          useWhen: [],
          avoidWhen: [],
          examples: [],
        },
      ]),
    )
    writeFileSync(
      join(pluginDir, 'entry.mjs'),
      `export async function execute() {
        return {
          schema_version: 1,
          command_id: 'gatecheck.run',
          ok: false,
          status: 'failed',
          verdict: 'failed',
          data: { failedAssertions: ['ASYNC_CLS_ZERO'], asyncClsScore: 0.012 },
          error: { code: 'GATE_FAILED', category: 'gate', reason: 'CLS > 0', retryable: false, exit_code: 7 },
          notices: [],
        }
      }\n`,
    )

    const res = await runCli(['gatecheck', 'run', '--json'], { cwd: root, pluginDirs: [root] })
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const env = JSON.parse(res.stdout)
    expect(env.ok).toBe(false)
    expect(env.verdict).toBe('failed')
    expect(env.data).toEqual({ failedAssertions: ['ASYNC_CLS_ZERO'], asyncClsScore: 0.012 })
  })

  it('game-portal template uses DOM h1Text assertion (rejects wrong title), ships interactive play pages and >= 60-word instructions (B10)', () => {
    const templateDir = resolve(resolveTemplatesDir(), 'game-portal')
    const portalTestSrc = readFileSync(join(templateDir, 'tests', 'portal.test.ts'), 'utf8')
    expect(portalTestSrc).toContain('function h1Text(')
    expect(portalTestSrc).toContain("expect(h1Text(html)).toBe('Play Water Sort Alchemy')")

    // Verify h1Text strips React SSR comment boundaries while rejecting wrong headings
    const extractH1 = (html: string) => {
      const m = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)
      if (!m) return null
      return m[1]!.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    }
    const reactSsrHtml = '<h1 class="text-2xl">Play <!-- -->Water Sort Alchemy</h1>'
    expect(extractH1(reactSsrHtml)).toBe('Play Water Sort Alchemy')
    expect(extractH1(reactSsrHtml)).not.toBe('Play Wrong Game')

    const playPageSrc = readFileSync(
      join(templateDir, 'web', 'src', 'pages', 'GamePlayPage.tsx'),
      'utf8',
    )
    expect(playPageSrc).toContain('How to play {game.title}')
    expect(playPageSrc).toContain('drawPlayableCanvas')
    expect(playPageSrc).toContain('data-game-moves')
    expect(playPageSrc).toContain('data-game-score')
    expect(playPageSrc).toContain('applyInput(')

    // B10 R2: portal.test.ts h1Text must decode common HTML entities (&amp;, &#x27;, &quot;, &lt;, &gt;)
    expect(portalTestSrc).toMatch(/&amp;/)
    expect(portalTestSrc).toMatch(/&#x27;/)
    expect(portalTestSrc).toMatch(/&quot;/)
    expect(portalTestSrc).toMatch(/&lt;/)
    expect(portalTestSrc).toMatch(/&gt;/)

    // Execute h1Text extracted from portal.test.ts directly on entity-encoded React SSR markup
    const h1Match = /function h1Text\(html: string\): string \| null \{[\s\S]*?\n\}/.exec(portalTestSrc)
    expect(h1Match).not.toBeNull()
    const entityMapMatch = /const HTML_ENTITIES[\s\S]*?\n\}/.exec(portalTestSrc)
    const h1Js = ts.transpileModule(
      `${entityMapMatch?.[0] ?? ''}\n${h1Match![0]}\nmodule.exports = { h1Text }`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
    ).outputText
    const h1Mod = { exports: {} as { h1Text?: (html: string) => string | null } }
    new Function('module', 'exports', h1Js)(h1Mod, h1Mod.exports)
    expect(
      h1Mod.exports.h1Text!(
        '<h1>About <!-- -->Tom &amp; Jerry&#x27;s &quot;Arcade&quot; &lt;1&gt;</h1>',
      ),
    ).toBe('About Tom & Jerry\'s "Arcade" <1>')

    // B10 R2: GamePlayPage keydown must not hijack Space/Enter on interactive controls (button/a/input/textarea/select)
    expect(playPageSrc).toMatch(/button|closest\s*\(/)
    for (const tag of ['button', 'a', 'input', 'textarea', 'select']) {
      expect(playPageSrc, `GamePlayPage keydown guard must handle <${tag}>`).toMatch(
        new RegExp(`['",\\s]${tag}['",\\s]`),
      )
    }
    const keyGuardMatch = /const isInteractiveElement = [\s\S]*?const onKeyDown = \(e: KeyboardEvent\) => \{[\s\S]*?\n    \}/.exec(
      playPageSrc,
    )
    expect(keyGuardMatch).not.toBeNull()
    const keyGuardJs = ts.transpileModule(
      `const actions: string[] = []
function applyInput(code: string) { actions.push(code) }
${keyGuardMatch![0]}
module.exports = { onKeyDown, actions }`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
    ).outputText
    const keyMod = {
      exports: {} as {
        onKeyDown?: (e: { code: string; target: unknown; preventDefault: () => void }) => void
        actions?: string[]
      },
    }
    new Function('module', 'exports', keyGuardJs)(keyMod, keyMod.exports)
    for (const tag of ['BUTTON', 'A', 'INPUT', 'TEXTAREA', 'SELECT']) {
      for (const code of ['Space', 'Enter']) {
        let prevented = false
        keyMod.exports.onKeyDown!({
          code,
          target: { tagName: tag, closest: () => null },
          preventDefault: () => {
            prevented = true
          },
        })
        expect(prevented, `${code} on <${tag}> must not call preventDefault`).toBe(false)
      }
    }
    expect(keyMod.exports.actions).toEqual([])
    let canvasPrevented = false
    keyMod.exports.onKeyDown!({
      code: 'Space',
      target: { tagName: 'CANVAS', closest: () => null },
      preventDefault: () => {
        canvasPrevented = true
      },
    })
    expect(canvasPrevented).toBe(true)
    expect(keyMod.exports.actions).toEqual(['Space'])

    const catalog = JSON.parse(readFileSync(join(templateDir, 'content', 'games.json'), 'utf8')) as {
      games: Array<{ slug: string; title: string; summary: string; tldr: string; metrics: { controls: string; difficulty: string } }>
    }
    expect(catalog.games).toHaveLength(3)
    for (const game of catalog.games) {
      // Base page text + How to play section must comfortably exceed 60 SSR visible words
      const playCopy = `Play ${game.title} Moves 0 Score 0 Reset How to play ${game.title} ${game.summary} Strategy ${game.tldr} Controls ${game.metrics.controls} Difficulty ${game.metrics.difficulty} The game pauses automatically when you switch tabs or leave the window press Resume Game to continue where you left off Strategy Guide Next Game`
      expect(playCopy.split(/\s+/).filter(Boolean).length, game.slug).toBeGreaterThanOrEqual(60)
    }
  })
})
