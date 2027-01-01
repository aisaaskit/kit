import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { KB_SOURCE_TYPES, KB_TOPIC_STATUSES, WIKI_USER_AGENT } from '../services/discover/wiki.js'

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
  it('registers all 25 discover.wiki.* commands in `schema "discover wiki" --json` and `schema "discover wiki topic" --json`', async () => {
    const res = await runCli(['schema', 'discover wiki', '--json'], { cwd })
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = env.data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string; path: string }>
    }
    expect(data.level).toBe('resource')
    expect(data.service).toBe('discover')
    expect(data.resource).toBe('discover wiki')
    const allWikiIds = data.commands.map((c) => c.id).sort()
    expect(allWikiIds).toEqual([
      'discover.wiki.compile',
      'discover.wiki.eval.optimize',
      'discover.wiki.eval.questions',
      'discover.wiki.eval.review',
      'discover.wiki.eval.run',
      'discover.wiki.eval.runs',
      'discover.wiki.eval.show',
      'discover.wiki.export',
      'discover.wiki.govern',
      'discover.wiki.graduate',
      'discover.wiki.index',
      'discover.wiki.lint',
      'discover.wiki.monitor',
      'discover.wiki.query',
      'discover.wiki.read',
      'discover.wiki.runs',
      'discover.wiki.source.add',
      'discover.wiki.source.list',
      'discover.wiki.source.remove',
      'discover.wiki.sync',
      'discover.wiki.topic.list',
      'discover.wiki.topic.promote',
      'discover.wiki.topic.show',
      'discover.wiki.topic.update',
      'discover.wiki.write',
    ])

    const topicRes = await runCli(['schema', 'discover wiki topic', '--json'], { cwd })
    expect(topicRes.exitCode).toBe(EXIT_CODES.OK)
    const topicData = JSON.parse(topicRes.stdout).data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string }>
    }
    expect(topicData.level).toBe('resource')
    expect(topicData.service).toBe('discover')
    expect(topicData.resource).toBe('discover wiki topic')
    expect(topicData.commands.map((c) => c.id).sort()).toEqual([
      'discover.wiki.topic.list',
      'discover.wiki.topic.promote',
      'discover.wiki.topic.show',
      'discover.wiki.topic.update',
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
        'discover', 'wiki',
        'topic',
        'list',
        '--domain',
        'ecommerce_dtc',
        '--type',
        'feature_gap',
        '--project',
        'dtcshield',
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
    expect(u.searchParams.get('matched_project_id')).toBe('dtcshield')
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
      ['discover', 'wiki', 'topic', 'show', 'top_42', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(resPos.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/topics/top_42`)
    expect(calls[0].headers['user-agent']).toBe(WIKI_USER_AGENT)

    const resFlag = await runCli(
      ['discover', 'wiki', 'topic', 'show', '--id', 'top_99', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(resFlag.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/topics/top_99`)
  })

  it('3. `discover kb update` sends PATCH with partial fields and rejects empty updates', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { topic: { topic_id: 'top_1', status: 'shortlisted', matched_project_id: 'dtcshield' } },
    }))

    const emptyRes = await runCli(
      ['discover', 'wiki', 'topic', 'update', 'top_1', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(emptyRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(emptyRes.stdout).error.code).toBe('EMPTY_UPDATE_PAYLOAD')
    expect(calls).toHaveLength(0)

    const res = await runCli(
      [
        'discover', 'wiki',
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
        'dtcshield',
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
      matched_project_id: 'dtcshield',
      notes: 'Strong Shopify merchant demand',
    })
  })

  it('4. `discover kb sync` sends canonical source_ids, notify_feishu, and dry_run', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { run_id: 'run_01', status: 'completed', dry_run: false },
    }))

    const r1 = await runCli(
      ['discover', 'wiki', 'sync', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(r1.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/sync`)
    expect(calls[0].body).toEqual({ dry_run: false, notify_feishu: true })

    const r2 = await runCli(
      [
        'discover', 'wiki',
        'sync',
        '--sources',
        'src_reddit,src_hackernews',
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
      notify_feishu: false,
      source_ids: ['src_reddit', 'src_hackernews'],
    })

    const r3 = await runCli(
      [
        'discover', 'wiki',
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
    expect(calls[2].body).toEqual({ dry_run: false, notify_feishu: false })

    const r4 = await runCli(
      [
        'discover', 'wiki',
        'sync',
        '--notify',
        'true',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(r4.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[3].body).toEqual({ dry_run: false, notify_feishu: true })
  })

  it('5. `discover kb runs` fetches sync run history with optional --limit', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { runs: [{ run_id: 'run_01', status: 'completed', signals_ingested: 42 }] },
    }))

    const res = await runCli(
      ['discover', 'wiki', 'runs', '--limit', '5', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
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
      ['discover', 'wiki', 'source', 'list', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/sources`)

    const addRes = await runCli(
      [
        'discover', 'wiki',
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
      schedule_interval_hours: 12,
    })

    const removeRes = await runCli(
      ['discover', 'wiki', 'source', 'remove', '--env', 'production', '--yes', 'src_reddit_dtc', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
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
        'discover', 'wiki',
        'topic',
        'promote',
        '--no-dispatch',
        'top_9',
        '--type',
        'competitor_research',
        '--project',
        'dtcshield',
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
      ticket_type: 'competitor_research',
      project_id: 'dtcshield',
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
      ['discover', 'wiki', 'index', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(indexRes.exitCode).toBe(EXIT_CODES.OK)
    const indexData = JSON.parse(indexRes.stdout).data as Record<string, unknown>
    expect(indexData.page_count).toBe(4)
    expect(indexData.counts_by_type).toEqual({ index: 1, log: 1, domain: 1, topic: 1 })

    // 11. wiki read
    const readRes = await runCli(
      ['discover', 'wiki', 'read', 'domain/ecommerce_dtc', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(readRes.exitCode).toBe(EXIT_CODES.OK)
    const readCall = calls.find((c) => c.url.includes('/wiki/page?slug=domain%2Fecommerce_dtc'))
    expect(readCall).toBeDefined()
    expect(readCall!.headers['user-agent']).toBe(WIKI_USER_AGENT)

    // 12. wiki query (with -q, --domain, --limit, --save-as, --title)
    const queryRes = await runCli(
      [
        'discover', 'wiki',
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
      ['discover', 'wiki', 'compile', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json'],
      { cwd },
    )
    expect(compileRes.exitCode).toBe(EXIT_CODES.OK)
    const compileCall = calls.find((c) => c.url.endsWith('/wiki/compile'))
    expect(compileCall?.method).toBe('POST')

    // 14. wiki lint (--fix + --stale-days)
    const lintRes = await runCli(
      [
        'discover', 'wiki',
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
        'discover', 'wiki',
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
        'discover', 'wiki',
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
      page_type: 'playbook',
      summary: 'Evidence-backed chargeback defense patterns',
      domain: 'ecommerce_dtc',
    })

    const localMdPath = join(cwd, 'acme-teardown.md')
    writeFileSync(localMdPath, '# Acme Competitor Teardown\n\nWeak mobile LCP.\n', 'utf8')

    const r2 = await runCli(
      [
        'discover', 'wiki',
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
      page_type: 'competitor',
    })
  })

  it('17. `discover kb wiki promote-to-skill` posts to /v1/control/opportunities/kb/wiki/promote-to-skill with --append', async () => {
    const { calls } = stubKbFetch(() => ({
      body: {
        slug: 'pitfall/ig-share-urls',
        skill_id: 'patrol-anglecue',
        reference_path: 'references/ig-url-pitfalls.md',
        appended: true,
      },
    }))

    const res = await runCli(
      [
        'discover', 'wiki',
        'graduate',
        'pitfall/ig-share-urls',
        '--skill',
        'patrol-anglecue',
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
      skill_id: 'patrol-anglecue',
      topic: 'ig-url-pitfalls',
      title: 'Instagram Share URL Pitfalls',
      append: true,
    })
  })

  it('18. `wiki query` exposes and forwards --type, --domain, and --min-score filters (TK-8f3ae0f46f89)', async () => {
    const schemaRes = await runCli(['schema', 'discover wiki query', '--compact', '--json'], { cwd })
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaParsed = JSON.parse(schemaRes.stdout)
    const props = schemaParsed.data.command.inputSchema.properties
    expect(props.type).toBeDefined()
    expect(props.domain).toBeDefined()
    expect(props['min-score']).toBeDefined()

    const dryRes = await runCli(
      [
        'discover', 'wiki',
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
        'discover', 'wiki',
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

  it('19. `discover wiki source add` enforces aligned KB_SOURCE_TYPES (accepts youtube/dataforseo/x, rejects shopify_app/tiktok_comments) and sends schedule_interval_hours', async () => {
    expect([...KB_SOURCE_TYPES]).toEqual([
      'reddit',
      'hackernews',
      'github',
      'producthunt',
      'cws',
      'youtube',
      'apify',
      'exa',
      'dataforseo',
      'x',
    ])

    const { calls } = stubKbFetch((call) => ({
      body: { source: call.body },
    }))

    for (const sourceType of ['youtube', 'dataforseo', 'x'] as const) {
      const res = await runCli(
        [
          'discover',
          'wiki',
          'source',
          'add',
          '--type',
          sourceType,
          '--name',
          `Source ${sourceType}`,
          '--queries',
          'saas pain',
          '--interval-hours',
          '24',
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(res.exitCode, `expected ${sourceType} to be accepted`).toBe(EXIT_CODES.OK)
      expect(JSON.parse(res.stdout).command_id).toBe('discover.wiki.source.add')
    }

    expect(calls).toHaveLength(3)
    expect(calls[0].body).toEqual({
      source_type: 'youtube',
      name: 'Source youtube',
      config: { queries: ['saas pain'] },
      enabled: true,
      schedule_interval_hours: 24,
    })
    expect(calls[1].body).toEqual({
      source_type: 'dataforseo',
      name: 'Source dataforseo',
      config: { queries: ['saas pain'] },
      enabled: true,
      schedule_interval_hours: 24,
    })
    expect(calls[2].body).toEqual({
      source_type: 'x',
      name: 'Source x',
      config: { queries: ['saas pain'] },
      enabled: true,
      schedule_interval_hours: 24,
    })

    for (const unsupported of ['shopify_app', 'tiktok_comments']) {
      const badRes = await runCli(
        [
          'discover',
          'wiki',
          'source',
          'add',
          '--type',
          unsupported,
          '--name',
          `Unsupported ${unsupported}`,
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(badRes.exitCode, `expected ${unsupported} to be rejected`).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badRes.stdout).error.code).toBe('INVALID_FLAG_VALUE')
    }
    expect(calls).toHaveLength(3)
  })

  it('20. `discover wiki compile --dry-run` forwards dry_run: true to backend preview endpoint and live compile sends { domain }', async () => {
    const { calls } = stubKbFetch((call) => {
      const body = (call.body ?? {}) as Record<string, unknown>
      return {
        body: {
          dry_run: Boolean(body.dry_run),
          compiled_pages: 12,
          index_updated: !body.dry_run,
          log_updated: !body.dry_run,
        },
      }
    })

    const dryDomainRes = await runCli(
      [
        'discover',
        'wiki',
        'compile',
        '--domain',
        'ecommerce_dtc',
        '--dry-run',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(dryDomainRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/wiki/compile`)
    expect(calls[0].body).toEqual({ domain: 'ecommerce_dtc', dry_run: true })
    const dryDomainEnv = CliEnvelopeSchema.parse(JSON.parse(dryDomainRes.stdout))
    expect(dryDomainEnv.command_id).toBe('discover.wiki.compile')
    expect(dryDomainEnv.execution).toEqual({ mode: 'preview', remote_applied: false })

    const dryAllRes = await runCli(
      [
        'discover',
        'wiki',
        'compile',
        '--dry-run',
        '--env',
        'sandbox',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(dryAllRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(2)
    expect(calls[1].body).toEqual({ dry_run: true })
    const dryAllEnv = CliEnvelopeSchema.parse(JSON.parse(dryAllRes.stdout))
    expect(dryAllEnv.command_id).toBe('discover.wiki.compile')
    expect(dryAllEnv.execution).toEqual({ mode: 'preview', remote_applied: false })

    const liveRes = await runCli(
      [
        'discover',
        'wiki',
        'compile',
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
    expect(liveRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(3)
    expect(calls[2].method).toBe('POST')
    expect(calls[2].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/wiki/compile`)
    expect(calls[2].body).toEqual({ domain: 'ecommerce_dtc' })
  })

  it('21. `discover wiki topic update` enforces backend status enum and clears matched_project_id on `--project ""` / `--project=`', async () => {
    expect([...KB_TOPIC_STATUSES]).toEqual([
      'new',
      'reviewing',
      'shortlisted',
      'converted',
      'dismissed',
    ])

    const schemaRes = await runCli(
      ['schema', 'discover wiki topic update', '--compact', '--json'],
      { cwd },
    )
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaCmd = JSON.parse(schemaRes.stdout).data.command
    expect(schemaCmd.id).toBe('discover.wiki.topic.update')
    const statusProp = schemaCmd.inputSchema.properties.status
    expect(statusProp.enum).toEqual(['new', 'reviewing', 'shortlisted', 'converted', 'dismissed'])

    const { calls } = stubKbFetch((call) => ({
      body: { topic: { topic_id: 'top_1', ...(call.body as Record<string, unknown>) } },
    }))

    for (const badStatus of ['watching', 'promoted', 'archived']) {
      const badRes = await runCli(
        [
          'discover',
          'wiki',
          'topic',
          'update',
          'top_1',
          '--status',
          badStatus,
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(badRes.exitCode, `expected status "${badStatus}" to be rejected`).toBe(
        EXIT_CODES.INVALID_ARGS,
      )
      expect(JSON.parse(badRes.stdout).error.code).toBe('INVALID_FLAG_VALUE')
    }
    expect(calls).toHaveLength(0)

    const reviewingRes = await runCli(
      [
        'discover',
        'wiki',
        'topic',
        'update',
        'top_1',
        '--status',
        'reviewing',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(reviewingRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0].body).toEqual({ status: 'reviewing' })

    const convertedRes = await runCli(
      [
        'discover',
        'wiki',
        'topic',
        'update',
        'top_1',
        '--status',
        'converted',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(convertedRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1].body).toEqual({ status: 'converted' })

    // Explicit empty string `--project ""` sends matched_project_id: '' (not dropped / not EMPTY_UPDATE_PAYLOAD)
    const clearSpaceRes = await runCli(
      [
        'discover',
        'wiki',
        'topic',
        'update',
        'top_1',
        '--project',
        '',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(clearSpaceRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[2].method).toBe('PATCH')
    expect(calls[2].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/topics/top_1`)
    expect(calls[2].body).toEqual({ matched_project_id: '' })

    // Explicit `--project=` also sends matched_project_id: ''
    const clearEqRes = await runCli(
      [
        'discover',
        'wiki',
        'topic',
        'update',
        'top_1',
        '--project=',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(clearEqRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[3].body).toEqual({ matched_project_id: '' })
  })

  it('22. `discover wiki topic list --source` forwards source_type query param cleanly for all canonical source types', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { topics: [], total: 0 },
    }))

    for (const source of ['youtube', 'dataforseo', 'x'] as const) {
      const res = await runCli(
        [
          'discover',
          'wiki',
          'topic',
          'list',
          '--source',
          source,
          '--status',
          'reviewing',
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(res.stdout).command_id).toBe('discover.wiki.topic.list')
    }

    expect(calls).toHaveLength(3)
    expect(new URL(calls[0].url).pathname).toBe('/v1/control/opportunities/kb/topics')
    expect(new URL(calls[0].url).searchParams.get('source_type')).toBe('youtube')
    expect(new URL(calls[0].url).searchParams.get('status')).toBe('reviewing')
    expect(new URL(calls[1].url).searchParams.get('source_type')).toBe('dataforseo')
    expect(new URL(calls[2].url).searchParams.get('source_type')).toBe('x')
  })

  it('23. `discover wiki topic promote --dry-run` previews ticket_type with 0 HTTP calls', async () => {
    const { calls } = stubKbFetch(() => ({
      body: { topic_id: 'top_9', ticket_id: 'tkt_1' },
    }))

    const res = await runCli(
      [
        'discover',
        'wiki',
        'topic',
        'promote',
        'top_9',
        '--type',
        'idea',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(calls).toHaveLength(0)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.command_id).toBe('discover.wiki.topic.promote')
    expect(env.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(env.data).toEqual({
      dry_run: true,
      env: 'production',
      topic_id: 'top_9',
      method: 'POST',
      path: '/v1/control/opportunities/kb/topics/top_9/promote',
      payload: {
        ticket_type: 'idea',
        auto_dispatch: true,
      },
    })
  })

  it('24. `SAFE_COMMAND_ALIASES` forwards retired `wiki`, `platform wiki`, and `mail` prefixes with trailing positionals & flags', async () => {
    const { calls } = stubKbFetch((call) => {
      if (call.url.endsWith('/wiki/query')) {
        return { body: { ok: true, query: 'shopify chargebacks', matched_pages: [] } }
      }
      if (call.url.endsWith('/wiki/lint')) {
        return { body: { ok: true, issues: [], repaired: ['index'] } }
      }
      return { status: 404, body: { error: 'not_found' } }
    })

    const wikiQueryRes = await runCli(
      [
        'wiki',
        'query',
        'shopify chargebacks',
        '--domain',
        'ecommerce_dtc',
        '--limit',
        '5',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(wikiQueryRes.exitCode).toBe(EXIT_CODES.OK)
    const wikiQueryEnv = CliEnvelopeSchema.parse(JSON.parse(wikiQueryRes.stdout))
    expect(wikiQueryEnv.command_id).toBe('discover.wiki.query')
    expect(wikiQueryEnv.notices?.some((n) => n.includes('discover wiki'))).toBe(true)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/wiki/query`)
    expect(calls[0].body).toEqual({
      query: 'shopify chargebacks',
      domain: 'ecommerce_dtc',
      limit: 5,
    })

    const platformWikiLintRes = await runCli(
      [
        'platform',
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
    expect(platformWikiLintRes.exitCode).toBe(EXIT_CODES.OK)
    const platformWikiLintEnv = CliEnvelopeSchema.parse(JSON.parse(platformWikiLintRes.stdout))
    expect(platformWikiLintEnv.command_id).toBe('discover.wiki.lint')
    expect(platformWikiLintEnv.notices?.some((n) => n.includes('platform wiki'))).toBe(true)
    expect(calls[1].method).toBe('POST')
    expect(calls[1].url).toBe(`${CONSOLE_URL}/v1/control/opportunities/kb/wiki/lint`)
    expect(calls[1].body).toEqual({ fix: true, stale_days: 14 })

    // Verify `mail` prefix forwards to `growth mail` (e.g. `mail list --help` or dispatch check)
    const mailDryRes = await runCli(
      [
        'mail',
        'send',
        '--to',
        'ops@example.com',
        '--subject',
        'Hi',
        '--body',
        'Hello',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    const mailEnv = CliEnvelopeSchema.parse(JSON.parse(mailDryRes.stdout))
    expect(mailEnv.command_id).toBe('growth.mail.send')
  })

  it('25. `discover wiki source remove --dry-run` includes `--env <env>` in confirm_example', async () => {
    const prodRes = await runCli(
      ['discover', 'wiki', 'source', 'remove', 'src_reddit_dtc', '--env', 'production', '--dry-run', '--json'],
      { cwd },
    )
    expect(prodRes.exitCode).toBe(EXIT_CODES.OK)
    const prodData = JSON.parse(prodRes.stdout).data as Record<string, unknown>
    expect(prodData.dry_run).toBe(true)
    expect(prodData.env).toBe('production')
    expect(prodData.confirm_example).toBe(
      'aisaaskit discover wiki source remove src_reddit_dtc --env production --yes',
    )

    const sandboxRes = await runCli(
      ['discover', 'wiki', 'source', 'remove', 'src_hn_01', '--env', 'sandbox', '--dry-run', '--json'],
      { cwd },
    )
    expect(sandboxRes.exitCode).toBe(EXIT_CODES.OK)
    const sandboxData = JSON.parse(sandboxRes.stdout).data as Record<string, unknown>
    expect(sandboxData.confirm_example).toBe(
      'aisaaskit discover wiki source remove src_hn_01 --env sandbox --yes',
    )
  })

  it('26. Wiki CLI attaches `x-wiki-eval-role` header when AISAAS_WIKI_EVAL_ROLE is judge or optimizer', async () => {
    const originalEvalRole = process.env.AISAAS_WIKI_EVAL_ROLE
    try {
      const { calls } = stubKbFetch(() => ({
        body: { ok: true, questions: [] },
      }))

      process.env.AISAAS_WIKI_EVAL_ROLE = 'optimizer'
      const optRes = await runCli(
        [
          'discover',
          'wiki',
          'eval',
          'questions',
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(optRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[0].headers['x-wiki-eval-role']).toBe('optimizer')

      process.env.AISAAS_WIKI_EVAL_ROLE = '  JUDGE  '
      const judgeRes = await runCli(
        [
          'discover',
          'wiki',
          'eval',
          'questions',
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(judgeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[1].headers['x-wiki-eval-role']).toBe('judge')

      process.env.AISAAS_WIKI_EVAL_ROLE = 'admin'
      const invalidRes = await runCli(
        [
          'discover',
          'wiki',
          'eval',
          'questions',
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(invalidRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[2].headers['x-wiki-eval-role']).toBeUndefined()

      delete process.env.AISAAS_WIKI_EVAL_ROLE
      const unsetRes = await runCli(
        [
          'discover',
          'wiki',
          'eval',
          'questions',
          '--url',
          CONSOLE_URL,
          '--token',
          CONSOLE_TOKEN,
          '--json',
        ],
        { cwd },
      )
      expect(unsetRes.exitCode).toBe(EXIT_CODES.OK)
      expect(calls[3].headers['x-wiki-eval-role']).toBeUndefined()
    } finally {
      if (originalEvalRole === undefined) delete process.env.AISAAS_WIKI_EVAL_ROLE
      else process.env.AISAAS_WIKI_EVAL_ROLE = originalEvalRole
    }
  })

  it('24-25. `discover wiki govern` and `discover wiki monitor` wire to exact Opportunity KB endpoints with dry-run & flag validation', async () => {
    const { calls } = stubKbFetch((call) => {
      if (call.url.endsWith('/opportunities/kb/govern')) {
        const reqBody = (call.body ?? {}) as Record<string, unknown>
        return {
          body: {
            ok: true,
            dry_run: Boolean(reqBody.dry_run),
            decayed_count: 4,
            zombies_retired: 2,
            noise_dismissed: 3,
            duplicates_merged: 1,
            retired_topic_ids: ['top_old_1', 'top_old_2'],
            noise_topic_ids: ['top_noise_1'],
            merged_pairs: [{ winner_id: 'top_a', loser_id: 'top_b', similarity: 0.88 }],
          },
        }
      }
      if (call.url.endsWith('/opportunities/kb/monitor')) {
        return {
          body: {
            ok: true,
            healthy: true,
            checked_at: '2027-01-01T08:00:00.000Z',
            workspace_id: 'ws_default',
            metrics: {
              enabled_sources: 9,
              recent_runs_24h: 12,
              error_runs_24h: 0,
              last_sync_at: '2027-01-01T07:30:00.000Z',
              last_eval_at: '2027-01-01T06:00:00.000Z',
              last_eval_score: 93.64,
              last_eval_verdict: 'passed',
              active_topics: 84,
              topic_wiki_pages: 84,
              stuck_curate_tickets: 0,
            },
            findings: [],
            tickets_created: [],
            notified: false,
          },
        }
      }
      return { status: 404, body: { error: 'unexpected_url' } }
    })

    // 1. govern --dry-run preview
    const dryRes = await runCli(
      [
        'discover',
        'wiki',
        'govern',
        '--dry-run',
        '--zombie-days',
        '21',
        '--duplicate-threshold',
        '0.8',
        '--no-enrich-seo',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryEnv = CliEnvelopeSchema.parse(JSON.parse(dryRes.stdout))
    expect(dryEnv.command_id).toBe('discover.wiki.govern')
    expect(dryEnv.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `${CONSOLE_URL}/v1/control/opportunities/kb/govern`,
      body: {
        dry_run: true,
        enrich_seo: false,
        zombie_days: 21,
        duplicate_threshold: 0.8,
      },
    })

    // 2. govern live apply
    const liveRes = await runCli(
      [
        'discover',
        'wiki',
        'govern',
        '--no-compile-wiki',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(liveRes.exitCode).toBe(EXIT_CODES.OK)
    const liveEnv = CliEnvelopeSchema.parse(JSON.parse(liveRes.stdout))
    expect(liveEnv.execution).toEqual({ mode: 'apply', remote_applied: true })
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: `${CONSOLE_URL}/v1/control/opportunities/kb/govern`,
      body: {
        dry_run: false,
        compile_wiki: false,
      },
    })

    // 3. invalid bounds fail fast without HTTP call
    const badDupRes = await runCli(
      [
        'discover',
        'wiki',
        'govern',
        '--duplicate-threshold',
        '0.2',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(badDupRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badDupRes.stdout).error.code).toBe('INVALID_FLAG_VALUE')
    expect(calls).toHaveLength(2)

    // 4. monitor read-only GET
    const monRes = await runCli(
      [
        'discover',
        'wiki',
        'monitor',
        '--url',
        CONSOLE_URL,
        '--token',
        CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(monRes.exitCode).toBe(EXIT_CODES.OK)
    const monEnv = CliEnvelopeSchema.parse(JSON.parse(monRes.stdout))
    expect(monEnv.command_id).toBe('discover.wiki.monitor')
    expect((monEnv.data as Record<string, unknown>).healthy).toBe(true)
    expect(calls[2]).toMatchObject({
      method: 'GET',
      url: `${CONSOLE_URL}/v1/control/opportunities/kb/monitor`,
    })
  })
})
