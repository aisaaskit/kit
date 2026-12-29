import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as root from '../index.js'

const pkgJson = JSON.parse(
  readFileSync(resolve(fileURLToPath(new URL('.', import.meta.url)), '../../package.json'), 'utf8'),
) as {
  sideEffects?: boolean
  homepage?: string
  exports?: Record<string, { types: string; default: string }>
}

describe('@aisaaskit/extractors barrel exports', () => {
  it('re-exports all 9 modules cleanly both as named exports and namespaces and declares ./types in package.json', () => {
    expect(typeof root.generateOperationId).toBe('function')
    expect(typeof root.createMemoryCache).toBe('function')
    expect(typeof root.parseVideoUrl).toBe('function')
    expect(typeof root.createVideoExtractor).toBe('function')
    expect(typeof root.createTranscriptExtractor).toBe('function')
    expect(typeof root.parseWebVtt).toBe('function')
    expect(typeof root.parseSrt).toBe('function')
    expect(typeof root.createCommentExtractor).toBe('function')
    expect(typeof root.exportCommentsToCsv).toBe('function')
    expect(typeof root.assertSafePublicUrl).toBe('function')
    expect(typeof root.crawlWebPage).toBe('function')
    expect(typeof root.createStructuredAnalyzer).toBe('function')
    expect(typeof root.runDeterministicRules).toBe('function')
    expect(typeof root.validateJsonLdBlocks).toBe('function')
    expect(typeof root.evaluateWcagHtml).toBe('function')
    expect(typeof root.contrastRatio).toBe('function')
    expect(typeof root.queryDohRecords).toBe('function')
    expect(typeof root.inspectDomainEmailPosture).toBe('function')
    expect(typeof root.groupTextItemsIntoLines).toBe('function')
    expect(typeof root.extractTransactionsFromLines).toBe('function')
    expect(typeof root.reconcileBalance).toBe('function')

    expect(root.types.createMemoryCache).toBe(root.createMemoryCache)
    expect(root.video.parseVideoUrl).toBe(root.parseVideoUrl)
    expect(root.transcript.parseWebVtt).toBe(root.parseWebVtt)
    expect(root.comments.exportCommentsToCsv).toBe(root.exportCommentsToCsv)
    expect(root.web.assertSafePublicUrl).toBe(root.assertSafePublicUrl)
    expect(root.analyze.createStructuredAnalyzer).toBe(root.createStructuredAnalyzer)
    expect(root.siteAudit.validateJsonLdBlocks).toBe(root.validateJsonLdBlocks)
    expect(root.dnsDoh.inspectDomainEmailPosture).toBe(root.inspectDomainEmailPosture)
    expect(root.pdfLocal.reconcileBalance).toBe(root.reconcileBalance)

    expect(pkgJson.sideEffects).toBe(false)
    expect(pkgJson.homepage).toBe('https://aisaaskit.app')
    expect(pkgJson.exports?.['./types']).toEqual({
      types: './dist/types.d.ts',
      default: './dist/types.js',
    })
  })

  it('evicts least-recently-used entries when createMemoryCache reaches maxEntries', () => {
    const cache = root.createMemoryCache<string>({ maxEntries: 3 })
    cache.set('a', '1')
    cache.set('b', '2')
    cache.set('c', '3')
    // Touch 'a' so 'b' becomes the oldest LRU key
    expect(cache.get('a')).toBe('1')
    cache.set('d', '4')
    expect(cache.get('b')).toBeNull()
    expect(cache.get('a')).toBe('1')
    expect(cache.get('c')).toBe('3')
    expect(cache.get('d')).toBe('4')
  })
})
