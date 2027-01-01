import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  auditHtmlDocument,
  auditNonFaqDetailsDisclosures,
  auditProjectSeoGeo,
  buildLlmsTxtSyncCheck,
  escapeHtmlTitleEntities,
} from '../services/project/seo-audit.js'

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

function scaffoldMinimalAstroProject(root: string, opts?: { title?: string; extraPage?: string; distLlms?: string | null }) {
  mkdirSync(join(root, 'web', 'src', 'pages'), { recursive: true })
  mkdirSync(join(root, 'web', 'src', 'components'), { recursive: true })
  mkdirSync(join(root, 'web', 'src', 'data'), { recursive: true })
  mkdirSync(join(root, 'public'), { recursive: true })

  const title = opts?.title ?? 'Fast Audit Tool — Free Online Check'
  writeFileSync(
    join(root, 'index.html'),
    `<!doctype html><html><head><title>${title}</title><link rel="canonical" href="https://example.com/" /><link rel="icon" href="/favicon.svg" /><meta name="robots" content="index, follow, max-image-preview:large" /></head><body><div id="root"></div></body></html>`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'data', 'landing.ts'),
    `export const FAQ_ITEMS = [
  { question: 'Is it free?', answer: 'Yes, start free with no login wall.' },
  { question: 'How fast is it?', answer: 'Runs in under a second.' },
]`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'components', 'AnswerCard.tsx'),
    `export function AnswerCard() { return <section className="answer-capsule"><p>Short answer: instant check.</p></section> }`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'components', 'ComparisonTable.tsx'),
    `export function ComparisonTable() { return <table><thead><tr><th>Plan</th></tr></thead><tbody><tr><td>Free</td></tr></tbody></table> }`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'components', 'FaqAccordion.tsx'),
    `import { buildFaqPageJsonLd } from '@aisaaskit/kit/seo'
export function FaqAccordion({ items }: { items: Array<{ question: string; answer: string }> }) {
  const ld = buildFaqPageJsonLd(items)
  return <section id="faq"><script type="application/ld+json">{JSON.stringify(ld)}</script>{items.map((item) => <details key={item.question}><summary>{item.question}</summary><p>{item.answer}</p></details>)}</section>
}`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'components', 'ResultSpacer.tsx'),
    `export function ResultSpacer({ children }: { children?: unknown }) { return <div style={{ minHeight: 240 }}>{children as any}</div> }`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'components', 'RelatedLinks.tsx'),
    `export function RelatedLinks() { return <nav><a href="/pricing">Pricing</a></nav> }`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'components', 'ResponsivePicture.tsx'),
    `export function ResponsivePicture() { return <picture><img src="/hero.webp" width={1200} height={630} alt="Hero" /></picture> }`,
    'utf8',
  )
  writeFileSync(
    join(root, 'web', 'src', 'pages', 'HomePage.tsx'),
    `export function HomePage() {
  return <main><h1>Fast Audit</h1><AnswerCard /><ComparisonTable /><ResultSpacer /><FaqAccordion items={[]} /><RelatedLinks /><ResponsivePicture /></main>
}`,
    'utf8',
  )
  if (opts?.extraPage) {
    writeFileSync(join(root, 'web', 'src', 'pages', 'PlaygroundPage.tsx'), opts.extraPage, 'utf8')
  }
  writeFileSync(join(root, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n', 'utf8')
  writeFileSync(join(root, 'public', 'sitemap.xml'), '<urlset></urlset>\n', 'utf8')
  writeFileSync(join(root, 'public', 'llms.txt'), '# Demo Tool\n\n- [Home](https://example.com/)\n', 'utf8')

  if (opts?.distLlms !== undefined) {
    mkdirSync(join(root, 'dist'), { recursive: true })
    writeFileSync(join(root, 'dist', 'index.html'), '<!doctype html><html><head><title>App</title></head><body><h1>App</h1></body></html>', 'utf8')
    if (opts.distLlms !== null) {
      writeFileSync(join(root, 'dist', 'llms.txt'), opts.distLlms, 'utf8')
    }
  }
}

describe('CLI SEO/GEO hard gates (non-FAQ <details>, entity-escaped <title> <= 60, llms.txt dist sync)', () => {
  it('1. flags non-FAQ <details> disclosures with <button aria-expanded> hint while allowing FaqAccordion, FAQ containers, and Agent Copilot', () => {
    const badRoot = makeTempDir('seo-details-bad-')
    scaffoldMinimalAstroProject(badRoot, {
      extraPage: `export function PlaygroundPage() {
        return (
          <main>
            <details><summary>Advanced JSON options</summary><pre>{"a":1}</pre></details>
            <details className="agent-tool"><summary>Tool call</summary></details>
          </main>
        )
      }`,
    })
    const badReport = auditProjectSeoGeo(badRoot)
    const badCheck = badReport.checks.find((c) => c.id === 'geo.faq_details_semantic_alignment')
    expect(badCheck?.passed).toBe(false)
    expect(badCheck?.message).toContain('<button aria-expanded>')
    expect(badCheck?.message).toContain('PlaygroundPage.tsx (1)')

    // Replacing non-FAQ <details> with <button aria-expanded> (while keeping Agent Copilot & explicit FAQ containers) passes
    const goodRoot = makeTempDir('seo-details-good-')
    scaffoldMinimalAstroProject(goodRoot, {
      extraPage: `export function PlaygroundPage() {
        return (
          <main>
            <button type="button" aria-expanded={false}>Advanced JSON options</button>
            <details className="agent-tool" data-tool-call-id="tc_1"><summary>Tool call</summary></details>
            <section id="faq"><details><summary>Scoped FAQ?</summary><p>Yes.</p></details></section>
          </main>
        )
      }`,
    })
    const goodReport = auditProjectSeoGeo(goodRoot)
    const goodCheck = goodReport.checks.find((c) => c.id === 'geo.faq_details_semantic_alignment')
    expect(goodCheck?.passed).toBe(true)

    // Live HTML smoke drift message also includes <button aria-expanded> remediation
    const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    const liveDrift = auditHtmlDocument(
      `<!doctype html><html><head><title>Playground</title><link rel="canonical" href="https://example.com/playground" /></head><body><h1>Playground</h1><p>${words}</p><details><summary>Show raw payload</summary><p>JSON output</p></details></body></html>`,
      { url: 'https://example.com/playground', statusCode: 200 },
    )
    const liveFaqCheck = liveDrift.checks.find((c) => c.id === 'smoke.faq_jsonld_parity')
    expect(liveFaqCheck?.passed).toBe(false)
    expect(liveFaqCheck?.message).toContain('<button aria-expanded>')

    // Unit helper check directly
    const directRes = auditNonFaqDetailsDisclosures(goodRoot, [
      { file: join(goodRoot, 'src', 'Card.tsx'), content: '<details><summary>Raw</summary></details>' },
    ])
    expect(directRes.passed).toBe(false)
  })

  it('2. enforces visible decoded <title> length <= 60 (recording raw_escaped_length for diagnostics) in both static audit and live HTML smoke', () => {
    expect(escapeHtmlTitleEntities('A & B — Free')).toBe('A &amp; B — Free')
    expect(escapeHtmlTitleEntities('A &amp; B &#39;Pro&#39;')).toBe('A &amp; B &#39;Pro&#39;')

    // Decoded length = 58 chars (<= 60 visible budget); `&` -> `&amp;` makes raw_escaped = 62, must PASS while preserving diagnostic raw_escaped_length
    const decoded58WithAmp = 'Free Invoice & Receipt Generator for Small Business Owners'
    expect(decoded58WithAmp.length).toBe(58)
    expect(escapeHtmlTitleEntities(decoded58WithAmp).length).toBe(62)

    const staticRoot = makeTempDir('seo-title-entity-')
    scaffoldMinimalAstroProject(staticRoot, { title: decoded58WithAmp })
    const staticReport = auditProjectSeoGeo(staticRoot)
    const staticTitleCheck = staticReport.checks.find((c) => c.id === 'seo.title_budget')
    expect(staticTitleCheck?.passed).toBe(true)
    expect(staticTitleCheck?.details?.raw_escaped_length).toBe(62)
    expect(staticTitleCheck?.details?.decoded_length).toBe(58)

    // Live HTML smoke with entity-escaped &amp; where decoded <= 60 passes and records raw_escaped_length
    const words = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
    const liveReport = auditHtmlDocument(
      `<!doctype html><html><head><title>Free Invoice &amp; Receipt Generator for Small Business Owners</title><link rel="canonical" href="https://example.com/" /></head><body><h1>Invoices</h1><p>${words}</p></body></html>`,
      { url: 'https://example.com/', statusCode: 200 },
    )
    const liveTitleCheck = liveReport.checks.find((c) => c.id === 'smoke.title')
    expect(liveTitleCheck?.passed).toBe(true)
    expect(liveTitleCheck?.details?.raw_escaped_length).toBe(62)
    expect(liveTitleCheck?.details?.decoded_length).toBe(58)

    // Decoded length = 61 chars (> 60 visible budget) MUST fail both static and live checks
    const decoded61WithAmp = 'Free Invoice & Receipt Generator for Small Business Owners 99'
    expect(decoded61WithAmp.length).toBe(61)
    const overStaticRoot = makeTempDir('seo-title-over60-')
    scaffoldMinimalAstroProject(overStaticRoot, { title: decoded61WithAmp })
    const overStaticCheck = auditProjectSeoGeo(overStaticRoot).checks.find((c) => c.id === 'seo.title_budget')
    expect(overStaticCheck?.passed).toBe(false)
    expect(overStaticCheck?.details?.decoded_length).toBe(61)
    expect(overStaticCheck?.details?.raw_escaped_length).toBe(65)

    const overLive = auditHtmlDocument(
      `<!doctype html><html><head><title>Free Invoice &amp; Receipt Generator for Small Business Owners 99</title><link rel="canonical" href="https://example.com/" /></head><body><h1>Invoices</h1><p>${words}</p></body></html>`,
      { url: 'https://example.com/', statusCode: 200 },
    )
    expect(overLive.checks.find((c) => c.id === 'smoke.title')?.passed).toBe(false)
  })

  it('3. detects public/llms.txt vs built dist/llms.txt content drift and missing dist/llms.txt', () => {
    // Drifted dist/llms.txt fails
    const driftedRoot = makeTempDir('seo-llms-drift-')
    scaffoldMinimalAstroProject(driftedRoot, {
      distLlms: '# Stale Demo Tool\n\n- [Old](https://example.com/old)\n',
    })
    const driftedReport = auditProjectSeoGeo(driftedRoot)
    const driftedCheck = driftedReport.checks.find((c) => c.id === 'geo.llms_txt_sync')
    expect(driftedCheck?.passed).toBe(false)
    expect(driftedCheck?.message).toContain('drift detected')
    expect(driftedCheck?.details?.drifted).toEqual(['dist/llms.txt'])

    // Missing dist/llms.txt when dist/index.html exists fails
    const missingRoot = makeTempDir('seo-llms-missing-')
    scaffoldMinimalAstroProject(missingRoot, { distLlms: null })
    const missingReport = auditProjectSeoGeo(missingRoot)
    const missingCheck = missingReport.checks.find((c) => c.id === 'geo.llms_txt_sync')
    expect(missingCheck?.passed).toBe(false)
    expect(missingCheck?.details?.missing).toEqual(['dist/llms.txt'])

    // Synced dist/llms.txt passes (even with CRLF vs LF)
    const syncedRoot = makeTempDir('seo-llms-synced-')
    scaffoldMinimalAstroProject(syncedRoot, {
      distLlms: '# Demo Tool\r\n\r\n- [Home](https://example.com/)\r\n',
    })
    const syncedReport = auditProjectSeoGeo(syncedRoot)
    const syncedCheck = syncedReport.checks.find((c) => c.id === 'geo.llms_txt_sync')
    expect(syncedCheck?.passed).toBe(true)

    // Unbuilt project (no dist/) skips cleanly
    const unbuiltRoot = makeTempDir('seo-llms-unbuilt-')
    scaffoldMinimalAstroProject(unbuiltRoot)
    expect(buildLlmsTxtSyncCheck(unbuiltRoot, [])).toBeNull()
  })
})
