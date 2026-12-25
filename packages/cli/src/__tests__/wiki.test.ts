import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'
import { WIKI_USER_AGENT } from '../services/wiki.js'

const CONSOLE_URL = 'https://console.test.aisaaskit.app'
const CONSOLE_TOKEN = 'tok_test_discover_kb_123'

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR
let cwd = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

function normalizeHeaders(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headersInit) return out
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k.toLowerCase()] = v
    })
  } else if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      out[k.toLowerCase()] = v
    }
  } else {
    for (const [k, v] of Object.entries(headersInit)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v)
    }
  }
  return out
}

function stubKbFetch(
  handler: (call: RecordedCall) => { status?: number; body: unknown },
): { calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = normalizeHeaders(init?.headers)
    const rawBody = typeof init?.body === 'string' ? init.body : undefined
    let body: unknown = undefined
    if (rawBody !== undefined) {
      try {
        body = JSON.parse(rawBody)
      } catch {
        body = rawBody
      }
    }
    const call: RecordedCall = { url, method, headers, body }
    calls.push(call)
    const reply = handler(call)
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { calls }
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-discover-kb-home-')
  cwd = makeTempDir('aisaas-discover-kb-cwd-')
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('wiki top-level service CLI suite', () => {
  it('registers all 17 wiki.* commands in `schema wiki --json` and `schema "wiki topic" --json`', async () => {
    const res = await runCli(['schema', 'wiki', '--json'], { cwd })
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = env.data as {
      service: string
      groups: Array<{ group: string; commands: Array<{ id: string; path: string }> }>
    }
    expect(data.service).toBe('wiki')
    const allWikiIds = data.groups.flatMap((g) => g.commands.map((c) => c.id)).sort()
    expect(allWikiIds).toEqual([
      'wiki.compile',
      'wiki.eval.optimize',
      'wiki.eval.questions',
      'wiki.eval.review',
      'wiki.eval.run',
      'wiki.eval.runs',
      'wiki.eval.show',
      'wiki.export',
      'wiki.graduate',
      'wiki.index',
      'wiki.lint',
      'wiki.query',
      'wiki.read',
      'wiki.runs',
      'wiki.source.add',
      'wiki.source.list',
      'wiki.source.remove',
      'wiki.sync',
      'wiki.topic.list',
      'wiki.topic.promote',
      'wiki.topic.show',
      'wiki.topic.update',
      'wiki.write',
    ])

    const topicRes = await runCli(['schema', 'wiki topic', '--json'], { cwd })
    expect(topicRes.exitCode).toBe(EXIT_CODES.OK)
    const topicData = JSON.parse(topicRes.stdout).data as {
      level: string
      commands: Array<{ id: string }>
    }
    expect(topicData.level).toBe('resource')
    expect(topicData.commands.map((c) => c.id).sort()).toEqual([
      'wiki.topic.list',
      'wiki.topic.promote',
      'wiki.topic.show',
      'wiki.topic.update',
    ])
  })

  it('1. `discover kb list` passes all query filters, -q alias, Bearer token, and AISaaSKit-CLI/1.0 User-Agent', async () => {
    const { calls } = stubKbFetch(() => ({
      body: {
        topics: [{ topic_id: 'top_1', title: 'Shopify chargeback automation', score: 84 }],
        total: 1,
      },
    }))

    const res = await runCli(
      [
        'wiki',
        'topic',
        'list',
        '--domain',
        'ecommerce_dtc',
        '--type',
        'feature_gap',
        '--project',
        'shopguard',
        '--status',
        'shortlisted',
        '--source',
        'reddit',
        '--min-score',
        '65',
        '-q',
        'chargeback',
        '--limit',
        '15',
        '--env',
        'production',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(1)
    const u = new URL(calls[0].url)
    expect(calls[0].method).toBe('GET')
    expect(u.pathname).toBe('/v1/control/opportunities/kb/topics')
    expect(u.searchParams.get('domain')).toBe('ecommerce_dtc')
    expect(u.searchParams.get('opportunity_type')).toBe('feature_gap')
    expect(u.searchParams.get('matched_project_id')).toBe('shopguard')
    expect(u.searchParams.get('status')).toBe('shortlisted')
    expect(u.searchParams.get('source_type')).toBe('reddit')
    expect(u.searchParams.get('min_score')).toBe('65')
    expect(u.searchParams.get('q')).toBe('chargeback')
    expect(u.searchParams.get('limit')).toBe('15')
    expect(calls[0].headers['authorization']).toBe(`Bearer ${CONSOLE_TOKEN}`)
    expect(calls[0].headers['user-agent']).toBe(WIKI_USER_AGENT)
  })

  it('2. `discover kb show` supports both positional <topic_id> and --id', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { topic: { topic_id: 'top_42', title: 'IG Share URL parser' }, signals: [] },
    }))

    const resPos = await runCli(
      ['wiki', 'topic', 'show', 'top_42', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(resPos.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/topics/top_42`)
    expect(calls[0].headers['user-agent']).toBe(WIKI_USER_AGENT)

    const resFlag = await runCli(
      ['wiki', 'topic', 'show', '--id', 'top_99', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(resFlag.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/topics/top_99`)
  })

  it('3. `discover kb update` sends PATCH with partial fields and rejects empty updates', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { topic: { topic_id: 'top_1', status: 'shortlisted', matched_project_id: 'shopguard' } },
    }))

    const emptyRes = await runCli(
      ['wiki', 'topic', 'update', 'top_1', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(emptyRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(emptyRes.stdout).error.code).toBe('EMPTY_UPDATE_PAYLOAD')
    expect(calls).toHaveLength(0)

    const res = await runCli(
      [
        'wiki',
        'topic',
        'update',
        'top_1',
        '--status',
        'shortlisted',
        '--domain',
        'ecommerce_dtc',
        '--type',
        'feature_gap',
        '--project',
        'shopguard',
        '--notes',
        'Strong Shopify merchant demand',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('PATCH')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/topics/top_1`)
    expect(calls[0].body).toEqual({
      status: 'shortlisted',
      domain: 'ecommerce_dtc',
      opportunity_type: 'feature_gap',
      matched_project_id: 'shopguard',
      notes: 'Strong Shopify merchant demand',
    })
  })

  it('4. `discover kb sync` handles default notify=true, --no-notify, --notify false, --sources, and --dry-run', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { run_id: 'run_01', status: 'completed', dry_run: false },
    }))

    const r1 = await runCli(
      ['wiki', 'sync', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(r1.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/sync`)
    expect(calls[0].body).toEqual({ dry_run: false, notify: true })

    const r2 = await runCli(
      [
        'wiki',
        'sync',
        '--sources',
        'reddit,hackernews',
        '--dry-run',
        '--no-notify',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(r2.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1].body).toEqual({
      dry_run: true,
      notify: false,
      sources: ['reddit', 'hackernews'],
    })

    const r3 = await runCli(
      [
        'wiki',
        'sync',
        '--notify',
        'false',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(r3.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[2].body).toEqual({ dry_run: false, notify: false })
  })

  it('5. `discover kb runs` fetches sync run history with optional --limit', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { runs: [{ run_id: 'run_01', status: 'completed', signals_ingested: 42 }] },
    }))

    const res = await runCli(
      ['wiki', 'runs', '--limit', '5', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/runs?limit=5`)
  })

  it('6-8. `discover kb source list|add|remove` calls GET/PUT/DELETE /v1/control/opportunities/kb/sources', async () => {
    const { calls } = stubKbFetch((call) => {
      if (call.method === 'GET') return { body: { sources: [{ source_id: 'src_1', source_type: 'reddit' }] } }
      if (call.method === 'PUT') return { body: { source: { source_id: 'src_reddit_dtc', enabled: false } } }
      return { body: { deleted: true, source_id: 'src_reddit_dtc' } }
    })

    const listRes = await runCli(
      ['wiki', 'source', 'list', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/sources`)

    const addRes = await runCli(
      [
        'wiki',
        'source',
        'add',
        '--id',
        'src_reddit_dtc',
        '--type',
        'reddit',
        '--name',
        'Shopify & DTC Pain',
        '--subreddits',
        'shopify,ecommerce',
        '--queries',
        'chargeback,returns',
        '--feed-url',
        'https://www.reddit.com/r/shopify/.rss',
        '--interval-hours',
        '12',
        '--enabled',
        'false',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1].method).toBe('PUT')
    expect(calls[1].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/sources`)
    expect(calls[1].body).toEqual({
      source_id: 'src_reddit_dtc',
      source_type: 'reddit',
      name: 'Shopify & DTC Pain',
      config: {
        subreddits: ['shopify', 'ecommerce'],
        queries: ['chargeback', 'returns'],
        feed_url: 'https://www.reddit.com/r/shopify/.rss',
      },
      enabled: false,
      interval_hours: 12,
    })

    const removeRes = await runCli(
      ['wiki', 'source', 'remove', 'src_reddit_dtc', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(removeRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[2].method).toBe('DELETE')
    expect(calls[2].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/sources/src_reddit_dtc`)
  })

  it('9. `discover kb promote` handles --type, --project, --priority, and --no-dispatch before positional', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { topic_id: 'top_9', ticket_id: 'tkt_123', dispatched: false },
    }))

    const res = await runCli(
      [
        'wiki',
        'topic',
        'promote',
        '--no-dispatch',
        'top_9',
        '--type',
        'competitor_research',
        '--project',
        'shopguard',
        '--priority',
        'P1',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/topics/top_9/promote`)
    expect(calls[0].body).toEqual({
      type: 'competitor_research',
      project_id: 'shopguard',
      priority: 'P1',
      auto_dispatch: false,
    })
  })

  it('10-14. `discover kb wiki index|read|query|compile|lint` hit exact Karpathy LLM Wiki endpoints', async () => {
    const { calls } = stubKbFetch((call) => {
      if (call.url.endsWith('/wiki/page?slug=index')) {
        return { body: { page: { slug: 'index', title: 'Opportunity Wiki Index', content_md: '# Index\n- [[domain/ecommerce_dtc]]' } } }
      }
      if (call.url.includes('/wiki/pages')) {
        return {
          body: {
            pages: [
              { slug: 'index', page_type: 'index' },
              { slug: 'log', page_type: 'log' },
              { slug: 'domain/ecommerce_dtc', page_type: 'domain' },
              { slug: 'topic/shopify-chargebacks', page_type: 'topic' },
            ],
          },
        }
      }
      if (call.url.includes('/wiki/page?slug=domain%2Fecommerce_dtc')) {
        return {
          body: {
            page: {
              slug: 'domain/ecommerce_dtc',
              content_md: '# Ecommerce DTC\nSee [[topic/shopify-chargebacks]]',
              wikilinks: ['topic/shopify-chargebacks'],
              backlinks: ['index'],
            },
            signals: [{ id: 'sig_1', title: 'Chargeback fees too high' }],
          },
        }
      }
      if (call.url.endsWith('/wiki/query')) {
        return { body: { query: 'shopify chargebacks', answer_md: '## Synthesis', matched_pages: ['domain/ecommerce_dtc'], saved_page: { slug: 'synthesis/shopify-chargebacks' } } }
      }
      if (call.url.endsWith('/wiki/compile')) {
        return { body: { compiled_pages: 14, index_updated: true, log_updated: true } }
      }
      if (call.url.endsWith('/wiki/lint')) {
        return { body: { ok: true, issues: [], repaired: ['index'] } }
      }
      return { status: 404, body: { error: 'not_found' } }
    })

    // 10. wiki index
    const indexRes = await runCli(
      ['wiki', 'index', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(indexRes.exitCode).toBe(EXIT_CODES.OK)
    const indexData = JSON.parse(indexRes.stdout).data as Record<string, unknown>
    expect(indexData.page_count).toBe(4)
    expect(indexData.counts_by_type).toEqual({ index: 1, log: 1, domain: 1, topic: 1 })

    // 11. wiki read
    const readRes = await runCli(
      ['wiki', 'read', 'domain/ecommerce_dtc', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(readRes.exitCode).toBe(EXIT_CODES.OK)
    const readCall = calls.find((c) => c.url.includes('/wiki/page?slug=domain%2Fecommerce_dtc'))
    expect(readCall).toBeDefined()
    expect(readCall!.headers['user-agent']).toBe(WIKI_USER_AGENT)

    // 12. wiki query (with -q, --domain, --limit, --save-as, --title)
    const queryRes = await runCli(
      [
        'wiki',
        'query',
        '-q',
        'shopify chargebacks',
        '--domain',
        'ecommerce_dtc',
        '--limit',
        '6',
        '--save-as',
        'synthesis/shopify-chargebacks',
        '--title',
        'Shopify Chargebacks Synthesis',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(queryRes.exitCode).toBe(EXIT_CODES.OK)
    const queryCall = calls.find((c) => c.url.endsWith('/wiki/query'))
    expect(queryCall?.method).toBe('POST')
    expect(queryCall?.body).toEqual({
      query: 'shopify chargebacks',
      domain: 'ecommerce_dtc',
      limit: 6,
      save_as_slug: 'synthesis/shopify-chargebacks',
      save_as: 'synthesis/shopify-chargebacks',
      save_title: 'Shopify Chargebacks Synthesis',
      title: 'Shopify Chargebacks Synthesis',
    })

    // 13. wiki compile
    const compileRes = await runCli(
      ['wiki', 'compile', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(compileRes.exitCode).toBe(EXIT_CODES.OK)
    const compileCall = calls.find((c) => c.url.endsWith('/wiki/compile'))
    expect(compileCall?.method).toBe('POST')

    // 14. wiki lint (--fix + --stale-days)
    const lintRes = await runCli(
      [
        'wiki',
        'lint',
        '--fix',
        '--stale-days',
        '14',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(lintRes.exitCode).toBe(EXIT_CODES.OK)
    const lintCall = calls.find((c) => c.url.endsWith('/wiki/lint'))
    expect(lintCall?.method).toBe('POST')
    expect(lintCall?.body).toEqual({ fix: true, stale_days: 14 })
  })

  it('15. `discover kb wiki export` materializes Obsidian/Git Markdown files and blocks path-traversal slugs', async () => {
    const pagesBySlug: Record<string, string> = {
      index: '# Opportunity Wiki Index\n\n- [[domain/ecommerce_dtc]]',
      log: '# Wiki Compilation Log\n\n- 2026-12-24 compiled 3 pages',
      'domain/ecommerce_dtc': '# Ecommerce DTC\n\nSee [[topic/shopify-chargebacks]]',
      'topic/shopify-chargebacks': '# Shopify Chargebacks\n\nHigh-intent merchant pain.',
      'synthesis/q4-review': '# Q4 Synthesis\n\nTop 3 niches.',
    }

    stubKbFetch((call) => {
      if (call.url.includes('/wiki/pages')) {
        return {
          body: {
            pages: [
              ...Object.keys(pagesBySlug).map((slug) => ({ slug })),
              { slug: '../escape-attempt' },
              { slug: '/etc/passwd' },
            ],
          },
        }
      }
      const u = new URL(call.url)
      const slug = u.searchParams.get('slug') ?? ''
      return { body: { page: { slug, content_md: pagesBySlug[slug] ?? '' } } }
    })

    const outRel = 'local-wiki-out'
    const res = await runCli(
      [
        'wiki',
        'export',
        '--dir',
        outRel,
        '--env',
        'production',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      export_dir: string
      page_count: number
      written_files: string[]
      skipped_invalid_slugs: string[]
    }
    const expectedDir = join(cwd, outRel)
    expect(data.export_dir).toBe(expectedDir)
    expect(data.page_count).toBe(5)
    expect(data.written_files).toEqual([
      'domain/ecommerce_dtc.md',
      'index.md',
      'log.md',
      'synthesis/q4-review.md',
      'topic/shopify-chargebacks.md',
    ])
    expect(data.skipped_invalid_slugs).toEqual(['../escape-attempt', '/etc/passwd'])
    expect(readFileSync(join(expectedDir, 'index.md'), 'utf8')).toContain('[[domain/ecommerce_dtc]]')
    expect(readFileSync(join(expectedDir, 'domain', 'ecommerce_dtc.md'), 'utf8')).toContain('# Ecommerce DTC')
    expect(existsSync(join(cwd, 'escape-attempt.md'))).toBe(false)
  })

  it('16. `discover kb wiki write` supports inline --markdown and local --file via PUT /v1/control/opportunities/kb/wiki/page', async () => {
    const { calls } = stubKbFetch((call) => ({
      body: { ok: true, page: call.body },
    }))

    const r1 = await runCli(
      [
        'wiki',
        'write',
        '--slug',
        'playbook/shopify-chargebacks',
        '--type',
        'playbook',
        '--title',
        'Shopify Chargeback Playbook',
        '--summary',
        'Evidence-backed chargeback defense patterns',
        '--markdown',
        '# Shopify Chargeback Playbook\n\nStep 1: Evidence bundle.',
        '--domain',
        'ecommerce_dtc',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(r1.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].method).toBe('PUT')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/wiki/page`)
    expect(calls[0].headers['user-agent']).toBe(WIKI_USER_AGENT)
    expect(calls[0].body).toEqual({
      slug: 'playbook/shopify-chargebacks',
      title: 'Shopify Chargeback Playbook',
      markdown: '# Shopify Chargeback Playbook\n\nStep 1: Evidence bundle.',
      content_md: '# Shopify Chargeback Playbook\n\nStep 1: Evidence bundle.',
      page_type: 'playbook',
      summary: 'Evidence-backed chargeback defense patterns',
      domain: 'ecommerce_dtc',
    })

    const localMdPath = join(cwd, 'acme-teardown.md')
    writeFileSync(localMdPath, '# Acme Competitor Teardown\n\nWeak mobile LCP.\n', 'utf8')

    const r2 = await runCli(
      [
        'wiki',
        'write',
        '--slug',
        'competitor/acme',
        '--type',
        'competitor',
        '--title',
        'Acme Teardown',
        '--file',
        localMdPath,
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(r2.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1].method).toBe('PUT')
    expect(calls[1].body).toEqual({
      slug: 'competitor/acme',
      title: 'Acme Teardown',
      markdown: '# Acme Competitor Teardown\n\nWeak mobile LCP.\n',
      content_md: '# Acme Competitor Teardown\n\nWeak mobile LCP.\n',
      page_type: 'competitor',
    })
  })

  it('17. `discover kb wiki promote-to-skill` posts to /v1/control/opportunities/kb/wiki/promote-to-skill with --append', async () => {
    const { calls } = stubKbFetch(() => ({
      body: {
        slug: 'pitfall/ig-share-urls',
        skill_id: 'patrol-adpulse',
        reference_path: 'references/ig-url-pitfalls.md',
        appended: true,
      },
    }))

    const res = await runCli(
      [
        'wiki',
        'graduate',
        'pitfall/ig-share-urls',
        '--skill',
        'patrol-adpulse',
        '--topic',
        'ig-url-pitfalls',
        '--title',
        'Instagram Share URL Pitfalls',
        '--append',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/wiki/promote-to-skill`)
    expect(calls[0].headers['user-agent']).toBe(WIKI_USER_AGENT)
    expect(calls[0].body).toEqual({
      slug: 'pitfall/ig-share-urls',
      skill_id: 'patrol-adpulse',
      topic: 'ig-url-pitfalls',
      title: 'Instagram Share URL Pitfalls',
      append: true,
    })
  })

  it('18. `wiki query` exposes and forwards --type, --domain, and --min-score filters (TK-8f3ae0f46f89)', async () => {
    const schemaRes = await runCli(['schema', 'wiki query', '--compact', '--json'], { cwd })
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaParsed = JSON.parse(schemaRes.stdout)
    const props = schemaParsed.data.command.inputSchema.properties
    expect(props.type).toBeDefined()
    expect(props.domain).toBeDefined()
    expect(props['min-score']).toBeDefined()

    const dryRes = await runCli(
      [
        'wiki',
        'query',
        'new site opportunity high cpc low kd',
        '--type',
        'synthesis,playbook,site',
        '--domain',
        'compliance_finance',
        '--min-score',
        '60',
        '--limit',
        '8',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryParsed = JSON.parse(dryRes.stdout)
    expect(dryParsed.data.payload).toEqual({
      query: 'new site opportunity high cpc low kd',
      page_types: ['synthesis', 'playbook', 'site'],
      type: 'synthesis,playbook,site',
      domain: 'compliance_finance',
      min_score: 60,
      limit: 8,
    })

    const { calls } = stubKbFetch(() => ({
      body: {
        ok: true,
        query: 'new site opportunity',
        matched_pages: [{ slug: 'synthesis/new-site-discovery-2026-12-25', page_type: 'synthesis', match_score: 25 }],
      },
    }))

    const liveRes = await runCli(
      [
        'wiki',
        'query',
        'new site opportunity',
        '--type',
        'synthesis,topic',
        '--domain',
        'compliance_finance',
        '--min-score',
        '50',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(liveRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/wiki/query`)
    expect(calls[0].body).toEqual({
      query: 'new site opportunity',
      page_types: ['synthesis', 'topic'],
      type: 'synthesis,topic',
      domain: 'compliance_finance',
      min_score: 50,
    })
  })
})
