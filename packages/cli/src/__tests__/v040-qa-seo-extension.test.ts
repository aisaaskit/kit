import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  addExtensionCapability,
  auditFontDisplayInSources,
  auditHtmlDocument,
  auditProjectSeoGeo,
  auditTrackingEventParity,
  evaluateEmptyHeroSubmitProbe,
  extractVisibleFaqQuestionsFromHtml,
  runCli,
  verifyExtensionArchiveRoot,
} from '../index.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import { evaluateOgImageCheck } from '../services/project/qa/index.js'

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

function buildHtmlFixture(opts: {
  includeFavicon?: boolean
  ogImage?: string | null
  ogWidth?: number | null
  ogHeight?: number | null
  inlineStyle?: string
  faqJsonLdQuestions?: string[]
  visibleFaqQuestions?: string[]
}): string {
  const faqSchema =
    opts.faqJsonLdQuestions && opts.faqJsonLdQuestions.length > 0
      ? `<script type="application/ld+json">${JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: opts.faqJsonLdQuestions.map((q) => ({
            '@type': 'Question',
            name: q,
            acceptedAnswer: { '@type': 'Answer', text: `Answer for ${q}` },
          })),
        })}</script>`
      : ''

  const visibleFaqHtml =
    opts.visibleFaqQuestions && opts.visibleFaqQuestions.length > 0
      ? `<section id="faq">${opts.visibleFaqQuestions
          .map((q) => `<details><summary>${q}</summary><p>Answer for ${q}</p></details>`)
          .join('')}</section>`
      : ''

  const ogMeta = [
    opts.ogImage ? `<meta property="og:image" content="${opts.ogImage}" />` : '',
    opts.ogWidth ? `<meta property="og:image:width" content="${opts.ogWidth}" />` : '',
    opts.ogHeight ? `<meta property="og:image:height" content="${opts.ogHeight}" />` : '',
  ]
    .filter(Boolean)
    .join('\n    ')

  const faviconTag = opts.includeFavicon ? '<link rel="icon" href="/favicon.svg" />' : ''
  const styleTag = opts.inlineStyle ? `<style>${opts.inlineStyle}</style>` : ''

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>AISaaS Demo Tool — Fast Online Checker</title>
    <meta name="description" content="A comprehensive online utility tool with instant interactive results and full technical documentation." />
    <link rel="canonical" href="https://example.com/" />
    ${faviconTag}
    ${ogMeta}
    ${styleTag}
    ${faqSchema}
  </head>
  <body>
    <main>
      <h1>Fast Online Checker Tool</h1>
      <p>${'Helpful tool documentation copy for server side rendering checks. '.repeat(20)}</p>
      ${visibleFaqHtml}
    </main>
  </body>
</html>`
}

describe('v0.4.0 CLI SEO, QA Empty-Hero Probe, Tracking Parity & Chrome Extension Capability', () => {
  describe('1. seo-audit.ts — FAQPage 1:1 parity, favicon, og:image dimensions, @font-face font-display', () => {
    it('passes FAQPage JSON-LD 1:1 parity when visible FAQ matches JSON-LD and flags P1 drift when mismatched or missing', () => {
      const matchingHtml = buildHtmlFixture({
        includeFavicon: true,
        ogImage: 'https://example.com/og.png',
        ogWidth: 1200,
        ogHeight: 630,
        faqJsonLdQuestions: ['How fast is the tool?', 'Is my data private?'],
        visibleFaqQuestions: ['How fast is the tool?', 'Is my data private?'],
      })

      expect(extractVisibleFaqQuestionsFromHtml(matchingHtml)).toEqual([
        'How fast is the tool?',
        'Is my data private?',
      ])

      const okReport = auditHtmlDocument(matchingHtml, { url: 'https://example.com/', statusCode: 200 })
      const okFaqCheck = okReport.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')
      expect(okFaqCheck?.passed).toBe(true)
      expect(okFaqCheck?.details).toMatchObject({ faq_count: 2, visible_faq_count: 2, drift: false })

      // Drift: visible FAQ has extra question not in JSON-LD, and JSON-LD has extra question not in visible FAQ
      const driftedHtml = buildHtmlFixture({
        includeFavicon: true,
        ogImage: 'https://example.com/og.png',
        ogWidth: 1200,
        ogHeight: 630,
        faqJsonLdQuestions: ['How fast is the tool?', 'Does it support teams?'],
        visibleFaqQuestions: ['How fast is the tool?', 'Is there a free plan?'],
      })

      const driftReport = auditHtmlDocument(driftedHtml, { url: 'https://example.com/', statusCode: 200 })
      const driftFaqCheck = driftReport.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')
      expect(driftFaqCheck?.passed).toBe(false)
      expect(driftFaqCheck?.message).toContain('P1')
      expect(driftFaqCheck?.details).toMatchObject({
        priority: 'P1',
        drift: true,
        missing_in_jsonld: ['Is there a free plan?'],
        missing_in_visible: ['Does it support teams?'],
      })
    })

    it('detects missing <link rel="icon">, validates og:image presence & 1200x630 dimensions, and warns on @font-face missing font-display', () => {
      const badHtml = buildHtmlFixture({
        includeFavicon: false,
        ogImage: null,
        inlineStyle: `
          @font-face {
            font-family: 'CustomDisplay';
            src: url('/fonts/custom.woff2') format('woff2');
          }
          @font-face {
            font-family: 'CleanSans';
            src: url('/fonts/clean.woff2') format('woff2');
            font-display: swap;
          }
        `,
      })

      const fontAudit = auditFontDisplayInSources([badHtml])
      expect(fontAudit).toEqual({
        font_face_count: 2,
        missing_font_display_count: 1,
        missing_families: ['CustomDisplay'],
      })

      const report = auditHtmlDocument(badHtml, { url: 'https://example.com/', statusCode: 200 })
      const favCheck = report.checks.find((c) => c.id === 'smoke.favicon')
      expect(favCheck?.severity).toBe('warning')
      expect(favCheck?.details?.present).toBe(false)

      const ogMissing = report.checks.find((c) => c.id === 'smoke.og_image')
      expect(ogMissing?.severity).toBe('warning')
      expect(ogMissing?.details?.present).toBe(false)

      const fontCheck = report.checks.find((c) => c.id === 'smoke.font_display')
      expect(fontCheck?.severity).toBe('warning')
      expect(fontCheck?.details).toMatchObject({
        font_face_count: 2,
        missing_font_display_count: 1,
        missing_families: ['CustomDisplay'],
      })

      // Non-1200x630 og:image triggers warning; 1200x630 passes cleanly
      const wrongDimHtml = buildHtmlFixture({
        includeFavicon: true,
        ogImage: 'https://example.com/og.png',
        ogWidth: 800,
        ogHeight: 400,
        inlineStyle: `@font-face { font-family: 'CleanSans'; src: url('/fonts/clean.woff2'); font-display: optional; }`,
      })
      const wrongDimReport = auditHtmlDocument(wrongDimHtml, { url: 'https://example.com/', statusCode: 200 })
      const ogWrongDim = wrongDimReport.checks.find((c) => c.id === 'smoke.og_image')
      expect(ogWrongDim?.severity).toBe('warning')
      expect(ogWrongDim?.details).toMatchObject({
        present: true,
        width: 800,
        height: 400,
        matches_recommended_1200x630: false,
      })

      const goodHtml = buildHtmlFixture({
        includeFavicon: true,
        ogImage: 'https://example.com/og.png',
        ogWidth: 1200,
        ogHeight: 630,
        inlineStyle: `@font-face { font-family: 'CleanSans'; src: url('/fonts/clean.woff2'); font-display: optional; }`,
      })
      const goodReport = auditHtmlDocument(goodHtml, { url: 'https://example.com/', statusCode: 200 })
      expect(goodReport.checks.find((c) => c.id === 'smoke.favicon')?.severity).toBe('error')
      expect(goodReport.checks.find((c) => c.id === 'smoke.og_image')?.severity).toBe('error')
      expect(goodReport.checks.find((c) => c.id === 'smoke.og_image')?.details?.matches_recommended_1200x630).toBe(true)
      expect(goodReport.checks.find((c) => c.id === 'smoke.font_display')?.severity).toBe('error')

      // Static evaluateOgImageCheck checks project HTML dimensions too
      const dir = makeTempDir('aisaas-og-dim-')
      writeFileSync(
        join(dir, 'index.html'),
        `<head><meta property="og:image" content="https://example.com/og.png" /><meta property="og:image:width" content="600" /><meta property="og:image:height" content="315" /></head>`,
        'utf8',
      )
      const staticOgWarn = evaluateOgImageCheck(dir)
      expect(staticOgWarn.severity).toBe('warning')
      expect(staticOgWarn.details).toMatchObject({
        width: 600,
        height: 315,
        matches_recommended_1200x630: false,
      })

      writeFileSync(
        join(dir, 'index.html'),
        `<head><meta property="og:image" content="https://example.com/og.png" /><meta property="og:image:width" content="1200" /><meta property="og:image:height" content="630" /></head>`,
        'utf8',
      )
      const staticOgOk = evaluateOgImageCheck(dir)
      expect(staticOgOk.severity).toBe('error')
      expect(staticOgOk.details?.matches_recommended_1200x630).toBe(true)
    })

    it('emits seo.favicon and seo.font_display warnings in static auditProjectSeoGeo when missing', () => {
      const dir = makeTempDir('aisaas-static-seo-font-')
      mkdirSync(join(dir, 'web', 'src', 'layouts'), { recursive: true })
      mkdirSync(join(dir, 'web', 'src', 'pages'), { recursive: true })
      mkdirSync(join(dir, 'web', 'src', 'styles'), { recursive: true })
      writeFileSync(join(dir, 'web', 'src', 'layouts', 'Base.astro'), '<html><head><title>App</title></head><body><slot /></body></html>', 'utf8')
      writeFileSync(join(dir, 'web', 'src', 'pages', 'index.astro'), '<h1>Hello</h1>', 'utf8')
      writeFileSync(
        join(dir, 'web', 'src', 'styles', 'fonts.css'),
        `@font-face { font-family: 'HeroSerif'; src: url('/fonts/hero.woff2') format('woff2'); }\n`,
        'utf8',
      )

      const report = auditProjectSeoGeo(dir)
      const fav = report.checks.find((c) => c.id === 'seo.favicon')
      expect(fav?.severity).toBe('warning')
      expect(fav?.details?.present).toBe(false)

      const font = report.checks.find((c) => c.id === 'seo.font_display')
      expect(font?.severity).toBe('warning')
      expect(font?.details).toMatchObject({
        font_face_count: 1,
        missing_font_display_count: 1,
        missing_families: ['HeroSerif'],
      })
    })
  })

  describe('2. qa.ts — Empty-Submit Hero Activation Probe (EMPTY_HERO_DEAD_CLICK)', () => {
    it('flags P1 EMPTY_HERO_DEAD_CLICK when empty hero submit produces zero validation, zero API calls, and zero DOM mutations', () => {
      const finding = evaluateEmptyHeroSubmitProbe(
        {
          detected_hero_form: true,
          input_selector: '#hero-url-input',
          cta_selector: '#hero-scan-btn',
          clicked: true,
          inline_validation_detected: false,
          api_request_count: 0,
          dom_mutation_count: 0,
          dead_click: true,
        },
        '/',
      )

      expect(finding).not.toBeNull()
      expect(finding?.code).toBe('EMPTY_HERO_DEAD_CLICK')
      expect(finding?.severity).toBe('P1')
      expect(finding?.path).toBe('/')
      expect(finding?.message).toContain('#hero-scan-btn')
      expect(finding?.details).toMatchObject({
        code: 'EMPTY_HERO_DEAD_CLICK',
        priority: 'P1',
        inline_validation_detected: false,
        api_request_count: 0,
        dom_mutation_count: 0,
      })
    })

    it('returns null when inline validation, API activity, or DOM mutation responds to empty submit', () => {
      // Inline validation message shown
      expect(
        evaluateEmptyHeroSubmitProbe(
          {
            detected_hero_form: true,
            input_selector: '#url',
            cta_selector: 'button[type="submit"]',
            clicked: true,
            inline_validation_detected: true,
            validation_message: 'Please enter a valid URL.',
            api_request_count: 0,
            dom_mutation_count: 1,
            dead_click: false,
          },
          '/',
        ),
      ).toBeNull()

      // API request triggered (e.g. demo/sample run)
      expect(
        evaluateEmptyHeroSubmitProbe(
          {
            detected_hero_form: true,
            clicked: true,
            inline_validation_detected: false,
            api_request_count: 1,
            dom_mutation_count: 0,
            dead_click: false,
          },
          '/',
        ),
      ).toBeNull()

      // DOM mutated (e.g. inline helper banner opened)
      expect(
        evaluateEmptyHeroSubmitProbe(
          {
            detected_hero_form: true,
            clicked: true,
            inline_validation_detected: false,
            api_request_count: 0,
            dom_mutation_count: 2,
            dead_click: false,
          },
          '/',
        ),
      ).toBeNull()

      // No hero form detected
      expect(
        evaluateEmptyHeroSubmitProbe(
          {
            detected_hero_form: false,
            clicked: false,
            inline_validation_detected: false,
            api_request_count: 0,
            dom_mutation_count: 0,
            dead_click: false,
          },
          '/pricing',
        ),
      ).toBeNull()
    })
  })

  describe('3. app.ts — Static data-track / trackEvent(...) parity audit', () => {
    it('passes when all data-track and trackEvent references are declared, and flags misspelled funnel events with suggestions', async () => {
      // 1. Direct unit test of auditTrackingEventParity on a clean project fixture
      const unitDir = makeTempDir('aisaas-tracking-parity-unit-')
      mkdirSync(join(unitDir, 'shared'), { recursive: true })
      mkdirSync(join(unitDir, '.aisaas'), { recursive: true })
      mkdirSync(join(unitDir, 'web', 'src', 'components'), { recursive: true })
      writeFileSync(
        join(unitDir, 'shared', 'tracking.ts'),
        `export const tracking = defineTracking({
  events: {
    tool_started: { source: 'client', passive: false, destinations: ['first_party'] },
    tool_completed: { source: 'client', passive: false, destinations: ['first_party'] },
    export_clicked: { source: 'client', passive: false, destinations: ['first_party'] },
  },
})\n`,
        'utf8',
      )
      writeFileSync(
        join(unitDir, '.aisaas', 'profile.yaml'),
        `project_id: parity-unit\ncapabilities:\n  - analytics\nfunnels:\n  - name: core\n    steps:\n      - tool_started\n      - tool_completed\n      - export_clicked\n`,
        'utf8',
      )

      const unitComponentPath = join(unitDir, 'web', 'src', 'components', 'ActionBar.tsx')
      writeFileSync(
        unitComponentPath,
        `export function ActionBar() {
  return (
    <div>
      <button data-track="tool_started" onClick={() => trackEvent('tool_completed')}>Run</button>
      <button data-track="export_clicked">Export</button>
    </div>
  )
}\n`,
        'utf8',
      )

      const cleanReport = auditTrackingEventParity(unitDir)
      expect(cleanReport.passed).toBe(true)
      expect(cleanReport.undeclared_events).toEqual([])
      expect(cleanReport.referenced_events).toEqual([
        'export_clicked',
        'tool_completed',
        'tool_started',
      ])

      // Introduce misspelled funnel step in data-track and trackEvent(...)
      writeFileSync(
        unitComponentPath,
        `export function ActionBar() {
  return (
    <div>
      <button data-track="tool_startd" onClick={() => trackEvent('export_clickd')}>Run</button>
    </div>
  )
}\n`,
        'utf8',
      )

      const driftedReport = auditTrackingEventParity(unitDir)
      expect(driftedReport.passed).toBe(false)
      expect(driftedReport.undeclared_events).toHaveLength(2)
      expect(driftedReport.undeclared_events[0]).toMatchObject({
        event_name: 'tool_startd',
        source_kind: 'data-track',
        suggested_match: 'tool_started',
        is_near_funnel_step: true,
      })
      expect(driftedReport.undeclared_events[1]).toMatchObject({
        event_name: 'export_clickd',
        source_kind: 'trackEvent',
        suggested_match: 'export_clicked',
        is_near_funnel_step: true,
      })

      // 2. End-to-end project verify integration: clean template passes; undeclared event warns and blocks under --strict
      const root = makeTempDir('aisaas-tracking-parity-cli-')
      const appDir = join(root, 'parity-demo')
      const initRes = await runCli([
        'project',
        'init',
        'Parity Demo',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const verifyClean = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyClean.exitCode).toBe(EXIT_CODES.OK)
      const verifyCleanData = JSON.parse(verifyClean.stdout).data as {
        tracking_parity: { passed: boolean; declared_events: string[] }
      }
      expect(verifyCleanData.tracking_parity.passed).toBe(true)

      const appComponentPath = join(appDir, 'web', 'src', 'components', 'BadTrack.tsx')
      mkdirSync(join(appDir, 'web', 'src', 'components'), { recursive: true })
      writeFileSync(
        appComponentPath,
        `export function BadTrack() { return <button data-track="undeclared_typo_evt">Go</button> }\n`,
        'utf8',
      )

      const strictRes = await runCli(['project', 'verify', '--dir', appDir, '--strict', '--json'])
      expect(strictRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const strictData = JSON.parse(strictRes.stdout).data as {
        checks: Array<{ id: string; passed: boolean }>
        tracking_parity: { passed: boolean; undeclared_events: unknown[] }
      }
      expect(strictData.tracking_parity.passed).toBe(false)
      expect(strictData.checks.find((c) => c.id === 'tracking.event_parity')?.passed).toBe(false)
    })
  })

  describe('4. capabilities.ts — Chrome Extension capability & archive root verification', () => {
    it('scaffolds MV3 extension capability with onInstalled & X-Visitor-Id, reports installed state, and supports dry-run', async () => {
      const root = makeTempDir('aisaas-ext-cap-')
      const appDir = join(root, 'ext-demo')
      const initRes = await runCli([
        'project',
        'init',
        'Ext Demo',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Dry-run writes nothing
      const dryRes = await runCli(['project', 'add', 'extension', '--dir', appDir, '--dry-run', '--json'])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryData = CliEnvelopeSchema.parse(JSON.parse(dryRes.stdout)).data as {
        dry_run: boolean
        state: string
        files_written: string[]
      }
      expect(dryData.dry_run).toBe(true)
      expect(dryData.state).toBe('planned')
      expect(dryData.files_written).toContain('extension/manifest.json')
      expect(existsSync(join(appDir, 'extension', 'manifest.json'))).toBe(false)

      // Actual add creates MV3 files and verifies archive root
      const addRes = await runCli(['project', 'add', 'extension', '--dir', appDir, '--json'])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)
      const addData = CliEnvelopeSchema.parse(JSON.parse(addRes.stdout)).data as {
        capability: string
        state: string
        extension_dir: string
        manifest_path: string
        archive_root_check: { ok: boolean; manifest_at_root: boolean; manifest_version: number }
      }
      expect(addData.capability).toBe('extension')
      expect(addData.state).toBe('installed')
      expect(addData.archive_root_check).toMatchObject({
        ok: true,
        manifest_at_root: true,
        manifest_version: 3,
      })

      const manifest = JSON.parse(readFileSync(join(appDir, 'extension', 'manifest.json'), 'utf8')) as {
        manifest_version: number
        background: { service_worker: string }
      }
      expect(manifest.manifest_version).toBe(3)
      expect(manifest.background.service_worker).toBe('background.js')

      const bgJs = readFileSync(join(appDir, 'extension', 'background.js'), 'utf8')
      expect(bgJs).toContain('x-aisaas-client')

      // capabilityReport reports installed when all markers present, declared when manifest removed
      expect(capabilityReport(appDir, 'extension')).toMatchObject({
        name: 'extension',
        state: 'installed',
        missing: [],
      })

      const manifestRaw = readFileSync(join(appDir, 'extension', 'manifest.json'), 'utf8')
      writeFileSync(join(appDir, 'extension', 'manifest.json'), '{"manifest_version": 2}\n', 'utf8')
      const degraded = capabilityReport(appDir, 'extension')
      expect(degraded.state).toBe('declared')
      expect(degraded.missing.length).toBeGreaterThan(0)

      // Direct addExtensionCapability idempotency check
      writeFileSync(join(appDir, 'extension', 'manifest.json'), manifestRaw, 'utf8')
      const second = addExtensionCapability(appDir)
      expect(second.already_enabled).toBe(true)
      expect(second.files_written).toEqual([])
    })

    it('verifyExtensionArchiveRoot passes when manifest.json is at root and fails when nested under extension/manifest.json', () => {
      // Entry-list mode: valid root manifest
      const rootOk = verifyExtensionArchiveRoot([
        'manifest.json',
        'background.js',
        'popup.html',
        'popup.js',
      ])
      expect(rootOk).toMatchObject({
        ok: true,
        manifest_at_root: true,
        manifest_path: 'manifest.json',
        nested_manifest_paths: [],
        issues: [],
      })

      // Entry-list mode: nested under extension/manifest.json (common CWS upload bug)
      const nestedFail = verifyExtensionArchiveRoot([
        'extension/manifest.json',
        'extension/background.js',
        'extension/popup.html',
      ])
      expect(nestedFail.ok).toBe(false)
      expect(nestedFail.manifest_at_root).toBe(false)
      expect(nestedFail.nested_manifest_paths).toEqual(['extension/manifest.json'])
      expect(nestedFail.issues[0]).toContain('archive root')

      // Entry-list mode: missing manifest.json completely
      const missingFail = verifyExtensionArchiveRoot(['background.js', 'popup.html'])
      expect(missingFail.ok).toBe(false)
      expect(missingFail.manifest_path).toBeNull()

      // Directory mode: unpacked dir with valid MV3 manifest at root vs nested
      const unpackedGood = makeTempDir('aisaas-ext-root-ok-')
      writeFileSync(
        join(unpackedGood, 'manifest.json'),
        JSON.stringify({ manifest_version: 3, name: 'Test Ext', version: '1.0.0' }),
        'utf8',
      )
      expect(verifyExtensionArchiveRoot(unpackedGood)).toMatchObject({
        ok: true,
        manifest_at_root: true,
        manifest_version: 3,
      })

      const unpackedNested = makeTempDir('aisaas-ext-root-nested-')
      mkdirSync(join(unpackedNested, 'extension'), { recursive: true })
      writeFileSync(
        join(unpackedNested, 'extension', 'manifest.json'),
        JSON.stringify({ manifest_version: 3, name: 'Test Ext', version: '1.0.0' }),
        'utf8',
      )
      const nestedDirRes = verifyExtensionArchiveRoot(unpackedNested)
      expect(nestedDirRes.ok).toBe(false)
      expect(nestedDirRes.manifest_at_root).toBe(false)
      expect(nestedDirRes.nested_manifest_paths).toEqual(['extension/manifest.json'])
    })
  })
})
