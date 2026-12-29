import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_WIKI_QUERY_TIMEOUT_MS,
  classifyAgyExecutionOutcome,
  hydrateWikiKnowledgeForWorkItem,
} from '../src/cli-daemon.js'

describe('Patrol Wiki RAG Cache & Exit-0 Output Error Precision (2026-12-29)', () => {
  it('caches positive wiki_rag hits per client for TTL and skips redundant remote queries', async () => {
    expect(DEFAULT_WIKI_QUERY_TIMEOUT_MS).toBeGreaterThanOrEqual(5000)

    const queryMock = vi.fn(async () => ({
      pages: [{ slug: 'site/aisaaskit', title: 'AISaaS Kit', content: 'Summary' }],
      timedOut: false,
      latencyMs: 2400,
    }))
    const client = {
      queryOpportunityWiki: vi.fn(async () => []),
      queryOpportunityWikiWithMeta: queryMock,
    }
    const logs: string[] = []

    const r1 = await hydrateWikiKnowledgeForWorkItem({
      client,
      ticketId: 'TK-wiki-cache-1',
      projectId: 'aisaaskit',
      title: 'GEO visibility gap',
      nowMs: 1_000_000,
      onLog: (l) => logs.push(l),
    })
    expect(r1.pages).toHaveLength(1)
    expect(r1.cacheHit).toBe(false)
    expect(queryMock).toHaveBeenCalledTimes(1)

    const r2 = await hydrateWikiKnowledgeForWorkItem({
      client,
      ticketId: 'TK-wiki-cache-1',
      projectId: 'aisaaskit',
      title: 'GEO visibility gap',
      nowMs: 1_060_000,
      onLog: (l) => logs.push(l),
    })
    expect(r2.pages).toHaveLength(1)
    expect(r2.cacheHit).toBe(true)
    expect(r2.latencyMs).toBe(0)
    expect(queryMock).toHaveBeenCalledTimes(1)

    const r3 = await hydrateWikiKnowledgeForWorkItem({
      client,
      ticketId: 'TK-wiki-cache-1',
      projectId: 'aisaaskit',
      title: 'GEO visibility gap',
      nowMs: 1_000_000 + 6 * 60 * 1000,
      onLog: (l) => logs.push(l),
    })
    expect(r3.cacheHit).toBe(false)
    expect(queryMock).toHaveBeenCalledTimes(2)
  })

  it('emits agy_output_error / agy_timeout instead of nonsensical agy_exit_0 when exit_code=0 fails', () => {
    const outErr = classifyAgyExecutionOutcome(
      {
        ok: false,
        process_ok: false,
        verdict: 'failed',
        model: 'gemini-4-neon-medium',
        effort: 'medium',
        mode: 'scoped_repair',
        duration_ms: 1200,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
        exit_code: 0,
        command: 'agy -p ...',
        summary: 'model error',
        error: 'transient_model_error',
        verified_facts: [],
        completed_steps: [],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      },
      'agy',
    )
    expect(outErr.failureCode).toBe('agy_output_error')

    const timeoutErr = classifyAgyExecutionOutcome(
      {
        ok: false,
        process_ok: false,
        timed_out: true,
        verdict: 'failed',
        model: 'gemini-4-neon-medium',
        effort: 'medium',
        mode: 'scoped_repair',
        duration_ms: 900_000,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
        exit_code: 0,
        command: 'agy -p ...',
        summary: 'timed out',
        error: 'timed out',
        verified_facts: [],
        completed_steps: [],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      },
      'agy',
    )
    expect(timeoutErr.failureCode).toBe('agy_timeout')
    expect(timeoutErr.runReason).toBe('agy_execution_timed_out')
  })
})
