import { describe, expect, it } from 'vitest'
import * as root from '../index.js'

describe('@aisaaskit/extractors barrel exports', () => {
  it('re-exports all 5 modules cleanly both as named exports and namespaces', () => {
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

    expect(root.video.parseVideoUrl).toBe(root.parseVideoUrl)
    expect(root.transcript.parseWebVtt).toBe(root.parseWebVtt)
    expect(root.comments.exportCommentsToCsv).toBe(root.exportCommentsToCsv)
    expect(root.web.assertSafePublicUrl).toBe(root.assertSafePublicUrl)
    expect(root.analyze.createStructuredAnalyzer).toBe(root.createStructuredAnalyzer)
  })
})
