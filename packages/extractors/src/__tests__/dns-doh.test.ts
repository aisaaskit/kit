import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BATCH_MAX_DOMAINS,
  buildEmailDnsFixRecords,
  cleanTxtData,
  createDohClient,
  DomainValidationError,
  inspectDkim,
  inspectDomainEmailPosture,
  inspectDomainsEmailPosture,
  inspectSpf,
  normalizeDomain,
  parseDmarcRecord,
  parseSpfMechanisms,
  queryDohRecords,
  type DohResponse,
} from '../dns-doh.js'

function createMockDohFetch(
  records: Record<string, DohResponse>,
  opts: {
    delayMs?: number
    onCall?: (url: string, init?: RequestInit) => void
  } = {},
) {
  let inFlight = 0
  let maxInFlight = 0
  let callCount = 0

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    callCount += 1
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    const urlStr = String(input)
    opts.onCall?.(urlStr, init)

    try {
      if (opts.delayMs) {
        await new Promise((r) => setTimeout(r, opts.delayMs))
      }
      const parsed = new URL(urlStr)
      const name = (parsed.searchParams.get('name') ?? '').toLowerCase()
      const type = (parsed.searchParams.get('type') ?? '').toUpperCase()
      const key = `${type}:${name}`
      const payload = records[key] ?? { Status: 0, Answer: [] }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/dns-json' },
      })
    } finally {
      inFlight -= 1
    }
  }

  return {
    fetchImpl,
    getStats: () => ({ callCount, maxInFlight }),
  }
}

describe('@aisaaskit/extractors/dns-doh', () => {
  it('normalizes domains from URLs and emails and rejects malformed hosts', () => {
    expect(normalizeDomain('https://www.Example.COM:443/path')).toBe('example.com')
    expect(normalizeDomain('user@mail.example.org.')).toBe('mail.example.org')
    expect(() => normalizeDomain('not_a_domain')).toThrow(DomainValidationError)
    expect(() => normalizeDomain('')).toThrow(DomainValidationError)
  })

  it('unquotes multi-chunk Cloudflare DoH TXT strings', () => {
    expect(cleanTxtData('"v=spf1 " "include:_spf.google.com ~all"')).toBe(
      'v=spf1 include:_spf.google.com ~all',
    )
    expect(cleanTxtData('"v=DMARC1; p=reject;"')).toBe('v=DMARC1; p=reject;')
  })

  it('queries Cloudflare DoH with application/dns-json header and manual redirect mode', async () => {
    let observedAccept: string | null = null
    let observedRedirect: RequestRedirect | undefined
    const mock = createMockDohFetch(
      {
        'MX:acme.example': {
          Status: 0,
          Answer: [{ name: 'acme.example.', type: 15, TTL: 300, data: '10 mail.acme.example.' }],
        },
      },
      {
        onCall: (_url, init) => {
          observedRedirect = init?.redirect
          observedAccept = new Headers(init?.headers).get('accept')
        },
      },
    )

    const res = await queryDohRecords('acme.example', 'MX', { fetchImpl: mock.fetchImpl })
    expect(observedAccept).toBe('application/dns-json')
    expect(observedRedirect).toBe('manual')
    expect(res.ok).toBe(true)
    expect(res.nxdomain).toBe(false)
    expect(res.answers).toHaveLength(1)
  })

  it('deduplicates identical (name, type) queries and bounds concurrency in createDohClient', async () => {
    const mock = createMockDohFetch(
      {
        'MX:a.example': { Status: 0, Answer: [] },
        'MX:b.example': { Status: 0, Answer: [] },
        'MX:c.example': { Status: 0, Answer: [] },
        'MX:d.example': { Status: 0, Answer: [] },
      },
      { delayMs: 15 },
    )

    const client = createDohClient({
      fetchImpl: mock.fetchImpl,
      concurrency: 2,
      dedupe: true,
    })

    await Promise.all([
      client.query('a.example', 'MX'),
      client.query('a.example', 'MX'), // deduped
      client.query('b.example', 'MX'),
      client.query('c.example', 'MX'),
      client.query('d.example', 'MX'),
    ])

    const stats = mock.getStats()
    expect(stats.callCount).toBe(4)
    expect(stats.maxInFlight).toBeLessThanOrEqual(2)
  })

  it('inspects strong email posture with nested SPF includes, DMARC reject, optional DKIM, and BIMI/MTA-STS', async () => {
    const mock = createMockDohFetch({
      'MX:good.example': {
        Status: 0,
        Answer: [
          { name: 'good.example.', type: 15, TTL: 300, data: '20 mx2.good.example.' },
          { name: 'good.example.', type: 15, TTL: 300, data: '10 mx1.good.example.' },
        ],
      },
      'TXT:good.example': {
        Status: 0,
        Answer: [
          {
            name: 'good.example.',
            type: 16,
            TTL: 300,
            data: '"v=spf1 include:_spf.provider.example -all"',
          },
        ],
      },
      'TXT:_spf.provider.example': {
        Status: 0,
        Answer: [
          {
            name: '_spf.provider.example.',
            type: 16,
            TTL: 300,
            data: '"v=spf1 ip4:203.0.113.0/24 -all"',
          },
        ],
      },
      'TXT:_dmarc.good.example': {
        Status: 0,
        Answer: [
          {
            name: '_dmarc.good.example.',
            type: 16,
            TTL: 300,
            data: '"v=DMARC1; p=reject; pct=100; rua=mailto:dmarc@good.example; adkim=s; aspf=s"',
          },
        ],
      },
      'TXT:google._domainkey.good.example': {
        Status: 0,
        Answer: [
          {
            name: 'google._domainkey.good.example.',
            type: 16,
            TTL: 300,
            data: '"v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQ=="',
          },
        ],
      },
      'TXT:default._bimi.good.example': {
        Status: 0,
        Answer: [
          {
            name: 'default._bimi.good.example.',
            type: 16,
            TTL: 300,
            data: '"v=BIMI1; l=https://good.example/logo.svg; a="',
          },
        ],
      },
      'TXT:_mta-sts.good.example': {
        Status: 0,
        Answer: [{ name: '_mta-sts.good.example.', type: 16, TTL: 300, data: '"v=STSv1; id=20261226"' }],
      },
    })

    // Default skips DKIM & BIMI/MTA-STS
    const fast = await inspectDomainEmailPosture('good.example', { fetchImpl: mock.fetchImpl })
    expect(fast.deliverable).toBe(true)
    expect(fast.mx.hosts).toEqual(['mx1.good.example', 'mx2.good.example'])
    expect(fast.spf.status).toBe('pass')
    expect(fast.spf.dns_lookups).toBe(1)
    expect(fast.dmarc.policy).toBe('reject')
    expect(fast.dkim.status).toBe('skipped')
    expect(fast.score).toBe(100)
    expect(fast.grade).toBe('A+')

    // Full check with DKIM + BIMI + MTA-STS
    const full = await inspectDomainEmailPosture('good.example', {
      fetchImpl: mock.fetchImpl,
      checkDkim: true,
      checkBimiMtaSts: true,
    })
    expect(full.dkim.status).toBe('pass')
    expect(full.dkim.found_selectors[0]?.selector).toBe('google')
    expect(full.bimi.status).toBe('pass')
    expect(full.mta_sts.status).toBe('pass')
    expect(full.score).toBe(100)
    expect(full.grade).toBe('A+')
    expect(full.warnings).toHaveLength(0)
  })

  it('detects RFC 7208 SPF >10 lookup limit, permissive +all, NXDOMAIN, and generates fix records', async () => {
    const parsedSpf = parseSpfMechanisms('v=spf1 a mx include:a.test include:b.test +all')
    expect(parsedSpf.lookupsAdded).toBe(4)
    expect(parsedSpf.qualifier).toBe('+all')

    const missingDmarc = parseDmarcRecord(null)
    expect(missingDmarc.status).toBe('missing')

    const mock = createMockDohFetch({
      'MX:bloated.example': {
        Status: 0,
        Answer: [{ name: 'bloated.example.', type: 15, TTL: 300, data: '10 mx.bloated.example.' }],
      },
      'TXT:bloated.example': {
        Status: 0,
        Answer: [
          {
            name: 'bloated.example.',
            type: 16,
            TTL: 300,
            data: '"v=spf1 a mx include:i1.test include:i2.test include:i3.test include:i4.test include:i5.test include:i6.test include:i7.test include:i8.test include:i9.test +all"',
          },
        ],
      },
      'MX:ghost.example': { Status: 3 },
      'TXT:ghost.example': { Status: 3 },
      'TXT:_dmarc.ghost.example': { Status: 3 },
    })

    const bloated = await inspectDomainEmailPosture('bloated.example', {
      fetchImpl: mock.fetchImpl,
    })
    expect(bloated.spf.status).toBe('fail')
    expect(bloated.spf.exceeds_limit).toBe(true)
    expect(bloated.spf.dns_lookups).toBe(11)
    expect(bloated.dmarc.status).toBe('missing')
    expect(bloated.fix_records.map((f) => f.protocol)).toEqual(
      expect.arrayContaining(['SPF', 'DMARC']),
    )

    const ghost = await inspectDomainEmailPosture('ghost.example', { fetchImpl: mock.fetchImpl })
    expect(ghost.dns_status).toBe('nxdomain')
    expect(ghost.deliverable).toBe(false)
    expect(ghost.score).toBe(0)
    expect(ghost.grade).toBe('F')
  })

  it('deduplicates batch domains and separates invalid entries', async () => {
    const mock = createMockDohFetch({
      'MX:alpha.example': {
        Status: 0,
        Answer: [{ name: 'alpha.example.', type: 15, TTL: 300, data: '10 mx.alpha.example.' }],
      },
      'MX:beta.example': {
        Status: 0,
        Answer: [{ name: 'beta.example.', type: 15, TTL: 300, data: '10 mx.beta.example.' }],
      },
    })

    const batch = await inspectDomainsEmailPosture(
      [
        'alice@alpha.example',
        'https://www.ALPHA.example/contact',
        'beta.example',
        'bad-host',
      ],
      { fetchImpl: mock.fetchImpl, concurrency: 2 },
    )

    expect(batch.unique_domains_checked).toBe(2)
    expect(batch.deliverable_count).toBe(2)
    expect(batch.invalid_domains).toEqual(['bad-host'])
    expect(Object.keys(batch.by_domain).sort()).toEqual(['alpha.example', 'beta.example'])
  })

  it('enforces strict concurrency ceiling without semaphore handoff races', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const resolvers: Array<() => void> = []

    const fetchImpl = async (): Promise<Response> => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise<void>((resolve) => {
        resolvers.push(resolve)
      })
      inFlight -= 1
      return new Response(JSON.stringify({ Status: 0, Answer: [] }), {
        status: 200,
        headers: { 'content-type': 'application/dns-json' },
      })
    }

    const client = createDohClient({ fetchImpl, concurrency: 1, dedupe: false })

    // Task 1 acquires the only slot; Task 2 queues behind it
    const p1 = client.query('one.example', 'MX')
    const p2 = client.query('two.example', 'MX')
    expect(maxInFlight).toBe(1)

    // Complete Task 1, then SYNCHRONOUSLY enqueue Task 3 before Task 2's microtask resumes.
    // Without strict slot-ownership handoff, Task 3 would slip in and drive inFlight to 2!
    resolvers.shift()!()
    const p3 = client.query('three.example', 'MX')

    // Drain remaining tasks
    while (resolvers.length > 0 || inFlight > 0) {
      await Promise.resolve()
      if (resolvers.length > 0) {
        resolvers.shift()!()
      }
      await new Promise((r) => setTimeout(r, 2))
    }

    await Promise.all([p1, p2, p3])
    expect(maxInFlight).toBe(1)
  })

  it('implements RFC 7208 §6.1 SPF redirect= qualifier inheritance and never appends ~all to redirect= records', async () => {
    const mock = createMockDohFetch({
      'MX:redir.example': {
        Status: 0,
        Answer: [{ name: 'redir.example.', type: 15, TTL: 300, data: '10 mx.redir.example.' }],
      },
      'TXT:redir.example': {
        Status: 0,
        Answer: [
          {
            name: 'redir.example.',
            type: 16,
            TTL: 300,
            data: '"v=spf1 redirect=_spf.hosted.example"',
          },
        ],
      },
      'TXT:_spf.hosted.example': {
        Status: 0,
        Answer: [
          {
            name: '_spf.hosted.example.',
            type: 16,
            TTL: 300,
            data: '"v=spf1 ip4:203.0.113.0/24 -all"',
          },
        ],
      },
      'TXT:_dmarc.redir.example': {
        Status: 0,
        Answer: [
          {
            name: '_dmarc.redir.example.',
            type: 16,
            TTL: 300,
            data: '"v=DMARC1; p=reject; pct=100; rua=mailto:dmarc@redir.example"',
          },
        ],
      },
    })

    const client = createDohClient({ fetchImpl: mock.fetchImpl })
    const spf = await inspectSpf('redir.example', client.query)
    expect(spf.qualifier).toBe('-all')
    expect(spf.status).toBe('pass')
    expect(spf.issues).toEqual([])

    const posture = await inspectDomainEmailPosture('redir.example', { fetchImpl: mock.fetchImpl })
    expect(posture.spf.qualifier).toBe('-all')
    expect(posture.spf.status).toBe('pass')
    expect(posture.score).toBe(100)
    expect(posture.grade).toBe('A+')
    expect(posture.fix_records).toEqual([])

    // Even if redirect target had no qualifier, buildEmailDnsFixRecords MUST NOT append ~all to redirect=
    const fixes = buildEmailDnsFixRecords(
      'redir.example',
      {
        status: 'warn',
        record: 'v=spf1 redirect=_spf.unresolved.example',
        record_count: 1,
        dns_lookups: 1,
        max_lookups: 10,
        exceeds_limit: false,
        near_limit: false,
        qualifier: 'none',
        includes: [],
        lookup_tree: [],
        issues: [],
      },
      parseDmarcRecord('v=DMARC1; p=reject; rua=mailto:dmarc@redir.example'),
    )
    expect(fixes.filter((f) => f.protocol === 'SPF')).toEqual([])
  })

  it('marks dns_status=lookup_failed and returns empty fix_records on transient DoH 503 failures', async () => {
    const makePartial503Fetch =
      (failKey: string) =>
      async (input: RequestInfo | URL): Promise<Response> => {
        const parsed = new URL(String(input))
        const key = `${(parsed.searchParams.get('type') ?? '').toUpperCase()}:${(parsed.searchParams.get('name') ?? '').toLowerCase()}`
        if (key === failKey) {
          return new Response('Service Unavailable', { status: 503 })
        }
        if (key === 'MX:transient.example') {
          return new Response(
            JSON.stringify({
              Status: 0,
              Answer: [
                { name: 'transient.example.', type: 15, TTL: 300, data: '10 mx.transient.example.' },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 })
      }

    for (const failKey of [
      'MX:transient.example',
      'TXT:transient.example',
      'TXT:_dmarc.transient.example',
    ]) {
      const report = await inspectDomainEmailPosture('transient.example', {
        fetchImpl: makePartial503Fetch(failKey),
      })
      expect(report.dns_status, `failed key=${failKey}`).toBe('lookup_failed')
      expect(report.deliverable, `failed key=${failKey}`).toBe(false)
      expect(report.fix_records, `failed key=${failKey}`).toEqual([])
      expect(report.summary).toMatch(/DNS lookup failed/i)
      expect(report.warnings.some((w) => /No SPF|No DMARC/i.test(w))).toBe(false)
    }
  })

  it('aborts hanging DoH JSON response bodies and validates/caps DKIM selectors', async () => {
    // 1. Slow/hanging JSON body after 200 headers aborts within timeoutMs via readJsonWithAbort
    const started = Date.now()
    const slowJsonRes = await queryDohRecords('slow.example', 'TXT', {
      timeoutMs: 80,
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"Status":0,"Answer":['))
              // Never closes
            },
          }),
          { status: 200, headers: { 'content-type': 'application/dns-json' } },
        ),
    })
    expect(slowJsonRes.ok).toBe(false)
    expect(slowJsonRes.status).toBe(-1)
    expect(slowJsonRes.error).toMatch(/timed out/i)
    expect(Date.now() - started).toBeLessThan(1500)

    // 2. DKIM selector validation & MAX_DKIM_SELECTORS (25) cap
    const queriedHosts: string[] = []
    const manySelectors = [
      '../evil',
      'bad selector',
      '-leading',
      'double..dot',
      'a'.repeat(64),
      ...Array.from({ length: 40 }, (_, i) => `sel${i + 1}`),
    ]
    const dkim = await inspectDkim(
      'dkim.example',
      async (host, type) => {
        queriedHosts.push(host)
        return { name: host, type, status: 0, ok: true, nxdomain: false, answers: [] }
      },
      {
        customSelector: 'invalid selector!',
        selectors: manySelectors,
      },
    )

    expect(dkim.custom_selector).toBeNull()
    expect(dkim.probed_selectors).toHaveLength(25)
    expect(queriedHosts).toHaveLength(25)
    expect(queriedHosts.every((h) => /^sel\d+\._domainkey\.dkim\.example$/.test(h))).toBe(true)
    expect(dkim.issues.some((i) => /Invalid DKIM selector/i.test(i))).toBe(true)
  })

  it('does not cache failed (!ok) DoH responses, respects answer min TTL (<=300s) and maxCacheEntries, and defaults batch maxDomains to 15', async () => {
    expect(DEFAULT_BATCH_MAX_DOMAINS).toBe(15)

    let clockMs = 1_000_000
    let attempts = 0
    const client = createDohClient({
      now: () => clockMs,
      maxCacheEntries: 2,
      fetchImpl: async (input) => {
        attempts += 1
        const name = new URL(String(input)).searchParams.get('name') ?? ''
        if (name === 'flaky.example' && attempts === 1) {
          return new Response('Upstream 503', { status: 503 })
        }
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ name: `${name}.`, type: 15, TTL: 20, data: `10 mx.${name}.` }],
          }),
          { status: 200, headers: { 'content-type': 'application/dns-json' } },
        )
      },
    })

    // 1st query fails (!ok) -> MUST NOT be cached
    const first = await client.query('flaky.example', 'MX')
    expect(first.ok).toBe(false)
    const retry = await client.query('flaky.example', 'MX')
    expect(retry.ok).toBe(true)
    expect(attempts).toBe(2)

    // Within 20s TTL -> served from cache without network call
    clockMs += 10_000
    await client.query('flaky.example', 'MX')
    expect(attempts).toBe(2)

    // After 20s TTL -> expired, triggers fresh lookup
    clockMs += 15_000
    await client.query('flaky.example', 'MX')
    expect(attempts).toBe(3)

    // maxCacheEntries=2 evicts oldest key when 3rd distinct domain is cached
    await client.query('second.example', 'MX')
    await client.query('third.example', 'MX')
    const beforeRequery = attempts
    await client.query('flaky.example', 'MX')
    expect(attempts).toBe(beforeRequery + 1)

    // Batch default maxDomains = 15 caps subrequests safely under Workers 50-subrequest limit
    const twentyDomains = Array.from({ length: 20 }, (_, i) => `d${i + 1}.example.com`)
    const mock = createMockDohFetch({})
    const batch = await inspectDomainsEmailPosture(twentyDomains, { fetchImpl: mock.fetchImpl })
    expect(batch.unique_domains_checked).toBe(15)
  })
})
