import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearVaultCredentialCache } from '../core/credential-vault.js'
import { normalizeFlags, parseArgv } from '../core/argv.js'
import {
  assertSafePublicHttpUrl,
  buildDiscoverVaultOptions,
  decodeHtmlEntities,
  fetchSafePublicUrl,
  fetchWithTimeout,
  hyphenSlug,
  isBlockedHost,
  isBlockedIpv4,
  normalizeHostname,
  normalizeSlugUnbounded,
  readResponseTextWithTimeout,
  runWithConcurrency,
} from '../services/discover/shared.js'
import {
  checkDomainAvailability,
  generateCandidateDomainsFromSeed,
  isNonRoutableOrFakeIp,
  runGoogleSuggest,
} from '../services/discover/domain.js'
import {
  FREE_INCUMBENT_KILLER_DOMAINS,
  assessSerpQuality,
  computeSerpWeaknessScore,
  detectFreeIncumbentKillers,
  lookupKeywordsWithCache,
  parseBingHtml,
  parseBingRss,
  parseBraveSearchHtml,
  parseDuckDuckGoHtml,
  parseYahooSearchHtml,
  probeSerpWithCache,
} from '../services/discover/serp.js'
import type { FetchLike, SerpResultItem } from '../services/discover/types.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  clearVaultCredentialCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('discover-hardening-core: argv.ts', () => {
  it('treats --no-cache as a boolean flag so positional arguments are not swallowed', () => {
    const parsed = parseArgv(['discover', 'keywords', '--no-cache', 'pdf merge'])
    expect(parsed.flags['no-cache']).toBe(true)
    expect(parsed.positionals).toEqual(['discover', 'keywords', 'pdf merge'])

    const explicitFalse = parseArgv(['discover', 'keywords', '--no-cache=false', 'pdf merge'])
    normalizeFlags(explicitFalse.flags)
    expect(explicitFalse.flags['no-cache']).toBe(false)
    expect(explicitFalse.positionals).toEqual(['discover', 'keywords', 'pdf merge'])

    const conflict = parseArgv(['discover', 'keywords', '--no-cache', '--no-cache=false'])
    expect(() => normalizeFlags(conflict.flags)).toThrow(/conflicting values/i)
  })
})

describe('discover-hardening-core: shared.ts', () => {
  it('exports normalizeSlugUnbounded without 32-char truncation while preserving hyphenSlug 32-char cap', () => {
    const longSeed = 'International Bibliography Citation Formatting Validator Tool'
    const unbounded = normalizeSlugUnbounded(longSeed)
    const bounded = hyphenSlug(longSeed)
    expect(unbounded).toBe('international-bibliography-citation-formatting-validator-tool')
    expect(unbounded.length).toBeGreaterThan(32)
    expect(bounded).toBe(unbounded.slice(0, 32))
    expect(bounded.length).toBe(32)
  })

  it('blocks extended SSRF IPv4 and IPv6 ranges (RFC2544, multicast, reserved, NAT64, IPv4-translated, IPv4-compatible, 6to4, ff00::/8)', () => {
    const blockedIpv4s = [
      '198.18.0.1',
      '198.19.255.254',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
    ]
    for (const ip of blockedIpv4s) {
      expect(isBlockedIpv4(ip), `expected IPv4 ${ip} blocked`).toBe(true)
      expect(() => assertSafePublicHttpUrl(`http://${ip}/`), `expected URL http://${ip}/ blocked`).toThrow()
    }
    expect(isBlockedIpv4('93.184.216.34')).toBe(false)

    const blockedIpv6Hosts = [
      '64:ff9b::127.0.0.1',
      '64:ff9b::7f00:1',
      '64:ff9b::169.254.169.254',
      '::ffff:0:127.0.0.1',
      '::ffff:0:7f00:1',
      '::127.0.0.1',
      '::7f00:1',
      '2002:7f00:0001::1',
      '2002:c0a8:0101::1',
      'ff02::1',
      'ff05::2',
    ]
    for (const host of blockedIpv6Hosts) {
      expect(isBlockedHost(host), `expected IPv6 ${host} blocked`).toBe(true)
      expect(() => assertSafePublicHttpUrl(`http://[${host}]/`), `expected URL http://[${host}]/ blocked`).toThrow()
    }
    expect(isBlockedHost('2606:4700:4700::1111')).toBe(false)
    expect(assertSafePublicHttpUrl('https://[2606:4700:4700::1111]/').protocol).toBe('https:')
  })

  it('hardens fetchSafePublicUrl redirects (invalid Location, body cancel, cross-origin sensitive header stripping, POST->GET downgrade, shared deadline)', async () => {
    // 1. Invalid Location throws UNSAFE_PUBLIC_URL and cancels body
    let cancelled = false
    const badLocRes = new Response('redirecting', {
      status: 302,
      headers: { location: 'http://[::1' },
    })
    const origCancel = badLocRes.body!.cancel.bind(badLocRes.body!)
    badLocRes.body!.cancel = async () => {
      cancelled = true
      return origCancel()
    }
    await expect(
      fetchSafePublicUrl('https://start.example/', {}, 3000, async () => badLocRes),
    ).rejects.toMatchObject({ code: 'UNSAFE_PUBLIC_URL' })
    expect(cancelled).toBe(true)

    // 2. Cross-origin 302 from POST strips sensitive headers and downgrades method to GET without body
    const seen: Array<{ url: string; method?: string; headers: Headers; body: unknown }> = []
    const redirectFetch: FetchLike = async (input, init) => {
      const url = String(input)
      seen.push({
        url,
        method: init?.method,
        headers: new Headers(init?.headers),
        body: init?.body,
      })
      if (url === 'https://origin-a.example/submit') {
        return new Response('moved', {
          status: 302,
          headers: { location: 'https://origin-b.example/landing' },
        })
      }
      return new Response('ok', { status: 200 })
    }
    const finalRes = await fetchSafePublicUrl(
      'https://origin-a.example/submit',
      {
        method: 'POST',
        headers: new Headers({
          Authorization: 'Bearer top-secret',
          'Proxy-Authorization': 'Basic abc',
          Cookie: 'sid=123',
          'X-Api-Key': 'secret-key',
          'X-Trace': 'keep-me',
        }),
        body: JSON.stringify({ hello: 'world' }),
      },
      3000,
      redirectFetch,
    )
    expect(finalRes.status).toBe(200)
    expect(seen).toHaveLength(2)
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer top-secret')
    expect(seen[1]!.method).toBe('GET')
    expect(seen[1]!.body).toBeUndefined()
    expect(seen[1]!.headers.get('authorization')).toBeNull()
    expect(seen[1]!.headers.get('proxy-authorization')).toBeNull()
    expect(seen[1]!.headers.get('cookie')).toBeNull()
    expect(seen[1]!.headers.get('x-api-key')).toBeNull()
    expect(seen[1]!.headers.get('x-trace')).toBe('keep-me')

    // 3. Shared deadline across hops (does not reset per hop)
    let hopCount = 0
    const slowRedirectFetch: FetchLike = async (_url, init) => {
      hopCount++
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 45)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t)
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
      return new Response(null, {
        status: 302,
        headers: { location: `https://slow.example/hop-${hopCount}` },
      })
    }
    await expect(
      fetchSafePublicUrl('https://slow.example/start', {}, 70, slowRedirectFetch, 5),
    ).rejects.toThrow()
    expect(hopCount).toBeLessThanOrEqual(2)
  })

  it('merges Headers instances cleanly in fetchWithTimeout, honors caller signal, and enforces readResponseTextWithTimeout limits', async () => {
    let capturedHeaders: Headers | undefined
    let capturedAborted = false
    const ac = new AbortController()
    const mockFetch: FetchLike = async (_url, init) => {
      capturedHeaders = new Headers(init?.headers)
      return await new Promise<Response>((resolve, reject) => {
        if (init?.signal?.aborted) {
          capturedAborted = true
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        init?.signal?.addEventListener('abort', () => {
          capturedAborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
        setTimeout(() => resolve(new Response('ok', { status: 200 })), 200)
      })
    }

    const reqPromise = fetchWithTimeout(
      'https://example.com/',
      {
        headers: new Headers({ 'User-Agent': 'CustomUA/2.0', 'X-Test': 'yes' }),
        signal: ac.signal,
      },
      5000,
      mockFetch,
    )
    ac.abort('user_cancelled')
    await expect(reqPromise).rejects.toThrow()
    expect(capturedAborted).toBe(true)
    expect(capturedHeaders?.get('user-agent')).toBe('CustomUA/2.0')
    expect(capturedHeaders?.get('x-test')).toBe('yes')

    // readResponseTextWithTimeout maxBytes truncation
    const largeRes = new Response('A'.repeat(2048), { status: 200 })
    const capped = await readResponseTextWithTimeout(largeRes, 2000, 128)
    expect(Buffer.byteLength(capped, 'utf8')).toBe(128)

    // readResponseTextWithTimeout timeout on stalled stream
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'))
      },
    })
    await expect(
      readResponseTextWithTimeout(new Response(stalledStream, { status: 200 }), 40, 1024),
    ).rejects.toThrow(/timed out/i)
  })

  it('guards runWithConcurrency against non-finite concurrency and stops pulling queued items on error', async () => {
    const out = await runWithConcurrency([1, 2, 3], Number.NaN, async (n) => n * 2)
    expect(out).toEqual([2, 4, 6])

    const started: number[] = []
    await expect(
      runWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
        started.push(item)
        if (item === 0) {
          await new Promise((r) => setTimeout(r, 5))
          throw new Error('boom')
        }
        await new Promise((r) => setTimeout(r, 30))
        return item
      }),
    ).rejects.toThrow('boom')
    // Wait briefly to confirm orphan worker did not pull later items
    await new Promise((r) => setTimeout(r, 50))
    expect(started).toEqual([0, 1])
  })

  it('honors --env, AISAAS_CONSOLE_ENV, AISAAS_ENV, --context, AISAAS_CONTEXT, and default sandbox profile in buildDiscoverVaultOptions', async () => {
    const homeWithSandboxProfile = makeTempDir('aisaas-vault-sbx-profile-')
    mkdirSync(join(homeWithSandboxProfile, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(homeWithSandboxProfile, '.config', 'aisaas', 'config.json'),
      JSON.stringify({
        schema_version: 1,
        active_context: 'default-sbx',
        contexts: {
          'default-sbx': {
            name: 'default-sbx',
            dashboard_url: 'https://sbx.example',
            default_env: 'sandbox',
            updated_at: '2026-01-01T00:00:00Z',
          },
          'prod-ctx': {
            name: 'prod-ctx',
            dashboard_url: 'https://prod.example',
            default_env: 'production',
            updated_at: '2026-01-01T00:00:00Z',
          },
        },
      }),
    )

    // Default active_context with sandbox default_env is NOT overridden to production
    const fromActiveProfile = buildDiscoverVaultOptions(['openseo_api_key'], undefined, {
      homeOverride: homeWithSandboxProfile,
      env: {},
    })
    expect(fromActiveProfile.env).toBe('sandbox')

    // Explicit --env sandbox wins even on clean home
    const emptyHome = makeTempDir('aisaas-vault-empty-home-')
    const fromEnvFlag = buildDiscoverVaultOptions(['openseo_api_key'], undefined, {
      homeOverride: emptyHome,
      env: {},
      flags: { env: 'sandbox' },
    })
    expect(fromEnvFlag.env).toBe('sandbox')

    // AISAAS_CONSOLE_ENV=sandbox wins over --env production
    const fromConsoleEnvVar = buildDiscoverVaultOptions(['openseo_api_key'], undefined, {
      homeOverride: emptyHome,
      env: { AISAAS_CONSOLE_ENV: 'sandbox' },
      flags: { env: 'production' },
    })
    expect(fromConsoleEnvVar.env).toBe('sandbox')

    // AISAAS_ENV=sandbox honored
    const fromEnvVar = buildDiscoverVaultOptions(['openseo_api_key'], undefined, {
      homeOverride: emptyHome,
      env: { AISAAS_ENV: 'sandbox' },
    })
    expect(fromEnvVar.env).toBe('sandbox')

    // AISAAS_CONTEXT selects context default_env
    const fromContextEnv = buildDiscoverVaultOptions(['openseo_api_key'], undefined, {
      homeOverride: homeWithSandboxProfile,
      env: { AISAAS_CONTEXT: 'prod-ctx' },
    })
    expect(fromContextEnv.env).toBe('production')

    // Workspace override alone does not force env: 'production'
    const fromWorkspaceOnly = buildDiscoverVaultOptions(['openseo_api_key'], undefined, {
      homeOverride: emptyHome,
      env: {},
      workspaceId: 'ws-custom',
    })
    expect(fromWorkspaceOnly.env).toBeUndefined()

    // No overrides & no active profile defaults to 'production'
    const fallbackProd = buildDiscoverVaultOptions(['openseo_api_key'], undefined, {
      homeOverride: emptyHome,
      env: {},
    })
    expect(fallbackProd.env).toBe('production')
  })

  it('decodes extended named HTML entities, rejects UTF-16 surrogates, and strips :port in normalizeHostname catch branch', () => {
    expect(
      decodeHtmlEntities(
        'Brand&trade; &reg; &copy; &middot; &bull; &euro;10 &pound;5 &laquo;Hi&raquo; 2&times;3&divide;1 &lsaquo;a&rsaquo; &sect;4 90&deg;',
      ),
    ).toBe('Brand™ ® © · • €10 £5 «Hi» 2×3÷1 ‹a› §4 90°')

    // Surrogate code points (0xD800-0xDFFF) must not throw and must stay intact
    expect(decodeHtmlEntities('bad &#55296; &#xD800; &#xDFFF; ok &#65;')).toBe(
      'bad &#55296; &#xD800; &#xDFFF; ok A',
    )

    // normalizeHostname strips :port even when URL parsing fails
    expect(normalizeHostname('bad host:8080/path')).toBe('bad host')
    expect(normalizeHostname('https://www.Example.COM:443/a')).toBe('example.com')
  })
})

describe('discover-hardening-core: domain.ts', () => {
  it('validates RFC domain syntax before querying RDAP/DNS, accepts IDN punycode, distinguishes unredirected rdap.org 404, and limits concurrency to 6', async () => {
    let fetchCalls = 0
    const mockFetch: FetchLike = async (input) => {
      fetchCalls++
      const u = String(input)
      if (u.includes('xn--mnchen-3ya.de')) {
        return new Response('Not Found', { status: 404 })
      }
      if (u.includes('unsupported.zz')) {
        const res = new Response('Not Found', { status: 404 })
        Object.defineProperty(res, 'url', { value: 'https://rdap.org/domain/unsupported.zz' })
        return res
      }
      if (u.includes('freeapp.io')) {
        const res = new Response('Not Found', { status: 404 })
        Object.defineProperty(res, 'url', { value: 'https://rdap.nic.io/domain/freeapp.io' })
        return res
      }
      return new Response('Not Found', { status: 404 })
    }

    const longLabel = `${'a'.repeat(64)}.com`
    const longDomain = `${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}.${'d'.repeat(50)}.${'e'.repeat(55)}.com`
    const invalids = [
      'example.com:8080',
      'bad domain.com',
      'bad_domain.com',
      'double..dot.com',
      '-leading.com',
      'trailing-.com',
      'nodot',
      '127.0.0.1',
      'foo.1234',
      longLabel,
      longDomain,
    ]
    const invalidRes = await checkDomainAvailability(invalids, {
      fetchImpl: mockFetch,
      dnsCheckImpl: async () => false,
    })
    expect(fetchCalls).toBe(0)
    for (const entry of invalidRes) {
      expect(entry.status).toBe('unknown')
      expect(entry.method).toBe('rdap')
      expect(entry.detail).toBe('Invalid domain syntax.')
    }

    // Valid IDN + rdap.org unredirected 404 vs redirected 404
    const mixedRes = await checkDomainAvailability(['münchen.de', 'unsupported.zz', 'freeapp.io'], {
      fetchImpl: mockFetch,
      dnsCheckImpl: async () => false,
    })
    expect(mixedRes[0]).toMatchObject({ domain: 'xn--mnchen-3ya.de', status: 'available' })
    expect(mixedRes[1]).toMatchObject({
      domain: 'unsupported.zz',
      status: 'unknown',
      method: 'rdap',
      detail: 'RDAP registry unsupported for this TLD and no DNS records detected (verify with registrar).',
    })
    expect(mixedRes[2]).toMatchObject({ domain: 'freeapp.io', status: 'available', method: 'rdap' })

    // Concurrency limit <= 6
    let inFlight = 0
    let maxInFlight = 0
    const slowFetch: FetchLike = async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 15))
      inFlight--
      return new Response('Not Found', { status: 404 })
    }
    const batch = Array.from({ length: 15 }, (_, i) => `brand${i}.com`)
    await checkDomainAvailability(batch, { fetchImpl: slowFetch, dnsCheckImpl: async () => false })
    expect(maxInFlight).toBeLessThanOrEqual(6)
    expect(maxInFlight).toBeGreaterThanOrEqual(2)
  })

  it('classifies RFC1918, CGNAT, link-local, and malformed IPv4 as non-routable in isNonRoutableOrFakeIp', () => {
    for (const bad of [
      '10.0.0.1',
      '172.16.5.1',
      '172.31.255.254',
      '192.168.1.10',
      '100.64.0.1',
      '100.127.255.254',
      '169.254.169.254',
      'not-an-ip',
      '999.1.1.1',
      '1.2.3',
    ]) {
      expect(isNonRoutableOrFakeIp(bad), `expected ${bad} non-routable`).toBe(true)
    }
    expect(isNonRoutableOrFakeIp('172.32.0.1')).toBe(false)
    expect(isNonRoutableOrFakeIp('1.1.1.1')).toBe(false)
  })

  it('generates brandable candidate domains without stop-word suffixes or offensive truncations', () => {
    const invoice = generateCandidateDomainsFromSeed('free invoice generator')
    expect(invoice).toContain('invoicegen.com')
    expect(invoice.some((d) => d.includes('free'))).toBe(false)

    const transcript = generateCandidateDomainsFromSeed('transcription assistant')
    expect(transcript).toContain('scriptassist.com')
    expect(transcript.some((d) => d.includes('ass.'))).toBe(false)
  })

  it('hardens runGoogleSuggest URL encoding, DDG locale normalization, non-EN expansion guard, word-boundary short-token filtering, and DDG error preservation', async () => {
    const seenUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      seenUrls.push(u)
      if (u.includes('suggestqueries.google.com')) {
        return new Response(JSON.stringify(['q', []]), { status: 200 })
      }
      return new Response('DDG rate limited', { status: 429 })
    }

    // 1. Non-EN lang + expand=true does NOT append English modifiers, normalizes ddgLocale, adds ie/oe=utf-8, and records DDG error
    const jaRes = await runGoogleSuggest('請求書 作成', {
      expand: true,
      lang: 'ja-JP',
      country: 'JP',
      fetchImpl: mockFetch,
    })
    expect(seenUrls.filter((u) => u.includes('suggestqueries.google.com'))).toHaveLength(1)
    expect(seenUrls[0]).toContain('ie=utf-8&oe=utf-8')
    expect(seenUrls.find((u) => u.includes('duckduckgo.com'))).toContain('kl=jp-ja')
    expect(jaRes.errors.length).toBeGreaterThan(0)
    expect(jaRes.errors[0]).toMatch(/DDG HTTP 429/i)

    // 2. Word-boundary matching for short tokens (<= 3 chars): 'ai' must NOT match 'email', 'tax' must NOT match 'syntax'
    const aiFetch: FetchLike = async () =>
      new Response(
        JSON.stringify(['ai', ['email marketing guide', 'free ai writer', 'ai assistant']]),
        { status: 200 },
      )
    const aiFiltered = await runGoogleSuggest('ai', { expand: true, fetchImpl: aiFetch })
    const aiKws = aiFiltered.suggestions.map((s) => s.keyword)
    expect(aiKws).not.toContain('email marketing guide')
    expect(aiKws).toContain('free ai writer')
    expect(aiKws).toContain('ai assistant')

    const taxFetch: FetchLike = async () =>
      new Response(
        JSON.stringify(['tax', ['syntax highlighter', 'tax calculator online']]),
        { status: 200 },
      )
    const taxFiltered = await runGoogleSuggest('tax', { expand: true, fetchImpl: taxFetch })
    const taxKws = taxFiltered.suggestions.map((s) => s.keyword)
    expect(taxKws).not.toContain('syntax highlighter')
    expect(taxKws).toContain('tax calculator online')
  })
})

describe('discover-hardening-core: serp.ts', () => {
  it('enforces zero network calls on probeSerpWithCache --dry-run (both cache miss and cache hit without metrics)', async () => {
    const cacheDir = makeTempDir('aisaas-serp-dryrun-')
    let fetchCalls = 0
    const strictFetch: FetchLike = async () => {
      fetchCalls++
      throw new Error('dry-run must never hit network')
    }

    // Cache miss -> dry_run_cache_miss
    const miss = await probeSerpWithCache({
      query: 'invoice parser',
      cacheDir,
      dryRun: true,
      fetchImpl: strictFetch,
    })
    expect(fetchCalls).toBe(0)
    expect(miss.cache_hit).toBe(false)
    expect(miss.degraded).toBe(true)
    expect(miss.serp_degraded).toBe(true)
    expect(miss.degrade_reason).toBe('dry_run_cache_miss')
    expect(miss.results).toEqual([])
    expect(miss.serp_weakness_score).toBe(0)

    // Cache hit without keyword_metrics -> still 0 network calls
    const query = 'invoice parser'
    const cacheKey = createHash('sha256').update(query).digest('hex').slice(0, 16)
    writeFileSync(
      join(cacheDir, `serp-${cacheKey}.json`),
      JSON.stringify({
        query,
        provider: 'duckduckgo_lite',
        cached_at: Date.now(),
        results: [
          {
            position: 1,
            title: 'Invoice Parser Discussion',
            domain: 'reddit.com',
            url: 'https://www.reddit.com/r/accounting/invoice-parser',
            kind: 'ugc_forum',
          },
        ],
      }),
    )
    const hit = await probeSerpWithCache({
      query,
      cacheDir,
      dryRun: true,
      fetchImpl: strictFetch,
    })
    expect(fetchCalls).toBe(0)
    expect(hit.cache_hit).toBe(true)
    expect(hit.degraded).toBe(false)
    expect(hit.results).toHaveLength(1)
  })

  it('persists negative cache marker metrics_checked: true so empty OpenSEO metrics are not re-queried on cache hit', async () => {
    const cacheDir = makeTempDir('aisaas-serp-negcache-')
    const fakeHome = makeTempDir('aisaas-serp-negcache-home-')
    const query = 'rare niche tool'
    const cacheKey = createHash('sha256').update(query).digest('hex').slice(0, 16)
    const cacheFile = join(cacheDir, `serp-${cacheKey}.json`)
    writeFileSync(
      cacheFile,
      JSON.stringify({
        query,
        provider: 'duckduckgo_lite',
        cached_at: Date.now(),
        results: [
          {
            position: 1,
            title: 'Rare Niche Tool Thread',
            domain: 'reddit.com',
            url: 'https://www.reddit.com/r/saas/rare-niche-tool',
            kind: 'ugc_forum',
          },
        ],
      }),
    )

    let metricsCalls = 0
    const mockFetch: FetchLike = async (input, init) => {
      const u = String(input)
      if (u === 'https://openseo-neg.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as { params?: { name?: string } }
        if (rpc.params?.name === 'list_projects') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p-neg' }] } } }),
            { status: 200 },
          )
        }
        if (rpc.params?.name === 'get_keyword_metrics') {
          metricsCalls++
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { keywords: [] } } }),
            { status: 200 },
          )
        }
      }
      return new Response('not found', { status: 404 })
    }

    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        OPENSEO_API_URL: 'https://openseo-neg.test',
        OPENSEO_API_KEY: 'key-neg-1',
      },
      async () => {
        const first = await probeSerpWithCache({ query, cacheDir, fetchImpl: mockFetch })
        expect(first.cache_hit).toBe(true)
        expect(first.keyword_metrics).toBeUndefined()
        expect(metricsCalls).toBe(1)

        const saved = JSON.parse(readFileSync(cacheFile, 'utf8')) as { metrics_checked?: boolean }
        expect(saved.metrics_checked).toBe(true)

        const second = await probeSerpWithCache({ query, cacheDir, fetchImpl: mockFetch })
        expect(second.cache_hit).toBe(true)
        expect(metricsCalls).toBe(1)
      },
    )
  })

  it('rewrites google.com/goto redirects to canonical https://${realDomain}, skips domainless goto entries, handles multi-line SSE & multi-content MCP payloads, isolates projectId by apiKey, and skips legacy REST on 401/402/429', async () => {
    const fakeHome = makeTempDir('aisaas-openseo-hardening-')
    const cacheDir = makeTempDir('aisaas-openseo-hardening-cache-')

    const seenProjectIdsByAuth = new Map<string, string>()
    let restFallbackHits = 0
    const mockFetch: FetchLike = async (input, init) => {
      const u = String(input)
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      if (u.endsWith('/serp') || u.endsWith('/keywords/metrics')) {
        restFallbackHits++
        return new Response('should not call legacy REST', { status: 500 })
      }
      if (u === 'https://openseo-hard.test/mcp') {
        if (auth === 'Bearer key-rate-limited') {
          return new Response('Too Many Requests', { status: 429 })
        }
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const toolName = rpc.params?.name
        if (toolName === 'list_projects') {
          const projId = auth === 'Bearer key-acct-A' ? 'proj-A' : 'proj-B'
          // Multi-line SSE data event + trailing notification that must NOT overwrite the JSON-RPC result
          const jsonPart = JSON.stringify(
            {
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: [
                  { text: 'Human readable summary text' },
                  { text: JSON.stringify({ projects: [{ id: projId }] }) },
                ],
              },
            },
            null,
            2,
          )
          const sseBody =
            `event: message\n${jsonPart
              .split('\n')
              .map((line) => `data: ${line}`)
              .join('\n')}\n\n` +
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 100 } })}\n\n`
          return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (toolName === 'get_keyword_metrics') {
          seenProjectIdsByAuth.set(auth, String(rpc.params?.arguments?.projectId ?? ''))
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: [
                    {
                      keyword: 'json diff tool',
                      search_volume: '',
                      keyword_difficulty: '  ',
                      cpc: false,
                      competition: [],
                    },
                  ],
                  meta: { creditsCharged: '', creditsRemaining: null },
                },
              },
            }),
            { status: 200 },
          )
        }
        if (toolName === 'get_serp_results') {
          seenProjectIdsByAuth.set(auth, String(rpc.params?.arguments?.projectId ?? ''))
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  results: [
                    {
                      keyword: 'json diff tool',
                      items: [
                        {
                          type: 'organic',
                          title: 'JSON Diff Tool Online',
                          url: 'https://google.com/goto?url=CAESopaqueToken1',
                          domain: 'www.jsondiff.dev',
                        },
                        {
                          type: 'organic',
                          title: 'Broken Google Goto Without Domain',
                          url: 'https://www.google.com/goto?url=CAESopaqueToken2',
                          domain: '',
                        },
                        {
                          type: 'organic',
                          title: 'JSON Diff Tool Guide',
                          url: 'https://google.com/url?q=https%3A%2F%2Fdevguide.io%2Fjson-diff',
                          domain: '',
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            { status: 200 },
          )
        }
      }
      return new Response('not found', { status: 404 })
    }

    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        OPENSEO_API_URL: 'https://openseo-hard.test',
        OPENSEO_API_KEY: 'key-acct-A',
      },
      async () => {
        const resA = await probeSerpWithCache({
          query: 'json diff tool',
          cacheDir,
          noCache: true,
          fetchImpl: mockFetch,
        })
        expect(resA.provider).toBe('openseo')
        expect(resA.results).toHaveLength(2)
        expect(resA.results[0]).toMatchObject({
          domain: 'jsondiff.dev',
          url: 'https://jsondiff.dev',
        })
        expect(resA.results[1]).toMatchObject({
          domain: 'devguide.io',
          url: 'https://devguide.io/json-diff',
        })
        expect(resA.results.some((r) => r.domain.includes('google.com'))).toBe(false)
        // Blank/boolean/array metrics must NOT be coerced to 0
        expect(resA.keyword_metrics).toBeUndefined()
        expect(seenProjectIdsByAuth.get('Bearer key-acct-A')).toBe('proj-A')
      },
    )

    // Switch API key on same URL -> must resolve proj-B, not reuse proj-A
    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        OPENSEO_API_URL: 'https://openseo-hard.test',
        OPENSEO_API_KEY: 'key-acct-B',
      },
      async () => {
        await probeSerpWithCache({
          query: 'json diff tool',
          cacheDir,
          noCache: true,
          fetchImpl: mockFetch,
        })
        expect(seenProjectIdsByAuth.get('Bearer key-acct-B')).toBe('proj-B')
      },
    )

    // HTTP 429 from /mcp must NOT fall back to legacy REST /serp
    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        OPENSEO_API_URL: 'https://openseo-hard.test',
        OPENSEO_API_KEY: 'key-rate-limited',
      },
      async () => {
        await probeSerpWithCache({
          query: 'json diff tool',
          cacheDir,
          noCache: true,
          fetchImpl: mockFetch,
        })
        expect(restFallbackHits).toBe(0)
      },
    )
  })

  it('survives cache write failures without degrading results, validates cache query/keyword integrity, deduplicates uncached keywords, and calculates multi-batch dry-run calls', async () => {
    const tmpRoot = makeTempDir('aisaas-cache-fault-')
    // Create a regular file where cacheDir points so mkdirSync fails
    const blockingFile = join(tmpRoot, 'not-a-dir')
    writeFileSync(blockingFile, 'blocker', 'utf8')

    const fakeHome = makeTempDir('aisaas-cache-fault-home-')
    let seenBatchKeywords: string[] = []
    const kwFetch: FetchLike = async (input, init) => {
      const u = String(input)
      if (u === 'https://openseo-fault.test/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: { keywords?: string[] } }
        }
        if (rpc.params?.name === 'list_projects') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { projects: [{ id: 'p-f' }] } } }),
            { status: 200 },
          )
        }
        if (rpc.params?.name === 'get_keyword_metrics') {
          seenBatchKeywords = rpc.params?.arguments?.keywords ?? []
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                structuredContent: {
                  keywords: [{ keyword: 'pdf merge', search_volume: 5000, keyword_difficulty: 20 }],
                  meta: { creditsCharged: '', creditsRemaining: '100' },
                },
              },
            }),
            { status: 200 },
          )
        }
      }
      return new Response('not found', { status: 404 })
    }

    await withEnv(
      {
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        OPENSEO_API_URL: 'https://openseo-fault.test',
        OPENSEO_API_KEY: 'key-fault',
      },
      async () => {
        const kwRes = await lookupKeywordsWithCache({
          keywords: ['PDF Merge', 'pdf merge'],
          cacheDir: blockingFile,
          cacheTtlHours: Number.NaN,
          timeoutMs: -1,
          fetchImpl: kwFetch,
        })
        expect(kwRes.degraded).toBe(false)
        expect(seenBatchKeywords).toHaveLength(1)
        expect(kwRes.fetched_count).toBe(2)
        expect(kwRes.credits_charged).toBeUndefined()
        expect(kwRes.credits_remaining).toBe(100)
      },
    )

    // Multi-batch dry-run message for 705 uncached keywords => 2 calls
    const manyKeywords = Array.from({ length: 705 }, (_, i) => `tool keyword ${i}`)
    const dryRes = await lookupKeywordsWithCache({
      keywords: manyKeywords,
      cacheDir: join(tmpRoot, 'dry-many'),
      dryRun: true,
      fetchImpl: async () => {
        throw new Error('dry-run must not fetch')
      },
    })
    expect(dryRes.degrade_reason).toContain('2 OpenSEO get_keyword_metrics calls')

    // Mismatched cached keyword is rejected as cache miss
    const validCacheDir = makeTempDir('aisaas-kw-mismatch-')
    const hash = createHash('sha256').update('2840:en:target keyword').digest('hex').slice(0, 16)
    writeFileSync(
      join(validCacheDir, `kw-${hash}.json`),
      JSON.stringify({
        keyword: 'other keyword',
        cached_at: Date.now(),
        metrics: { search_volume: 999 },
      }),
    )
    const mismatchRes = await lookupKeywordsWithCache({
      keywords: ['target keyword'],
      cacheDir: validCacheDir,
      offline: true,
    })
    expect(mismatchRes.cache_hit_count).toBe(0)
    expect(mismatchRes.degrade_reason).toBe('offline_mode_cache_miss')
  })

  it('fixes multi-engine SERP HTML/RSS parsers (DDG href-before-class & single entity decode, Brave card boundaries, Yahoo span text & ad filter, Bing RSS captcha & u=a1, Bing HTML </li> boundary)', () => {
    // 1. DuckDuckGo: href before class="result__a" + no double decodeHtmlEntities
    const ddgHtml = `<a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Ftool%3Fq%3D%26amp%3B1" class="result__a">Example Tool</a>`
    const ddgItems = parseDuckDuckGoHtml(ddgHtml, 'example tool')
    expect(ddgItems).toHaveLength(1)
    expect(ddgItems[0]!.url).toBe('https://example.org/tool?q=&amp;1')

    // 2. Brave: card without link does NOT swallow next card's link
    const braveHtml = `
      <div class="snippet"><div class="snippet-title">Adless Placeholder</div></div>
      <div class="snippet"><a href="https://indietool.io/csv"><div class="snippet-title">CSV Validator Tool</div></a></div>
    `
    const braveItems = parseBraveSearchHtml(braveHtml, 'csv validator')
    expect(braveItems).toHaveLength(1)
    expect(braveItems[0]!.domain).toBe('indietool.io')
    expect(braveItems[0]!.title).toBe('CSV Validator Tool')

    // 3. Yahoo: preserves text inside <span> tags and drops ad redirects
    const yahooHtml = `
      <h3 class="title"><a href="https://r.search.yahoo.com/cbclk/RU=https%3A%2F%2Fadsite.example/RK=1"><span>Sponsored Ad</span></a></h3>
      <h3 class="title"><a href="https://r.search.yahoo.com/_ylt=1/RU=https%3A%2F%2Frealtool.io%2Fcalc/RK=2"><span class="fc-falcon">Best</span> <span>Tax</span> Calculator</a></h3>
    `
    const yahooItems = parseYahooSearchHtml(yahooHtml, 'tax calculator')
    expect(yahooItems).toHaveLength(1)
    expect(yahooItems[0]!.domain).toBe('realtool.io')
    expect(yahooItems[0]!.title).toBe('Best Tax Calculator')

    // 4. Bing RSS: anti-bot rejection + u=a1 base64url decode
    expect(parseBingRss('<title>Captcha</title><item><title>x</title><link>https://a.com</link></item>', 'x')).toEqual([])
    const targetB64 = Buffer.from('https://toolcraft.dev/merge').toString('base64url')
    const bingRssItems = parseBingRss(
      `<rss><channel><item><title>ToolCraft Merge</title><link>https://www.bing.com/ck/a?p=1&amp;u=a1${targetB64}</link></item></channel></rss>`,
      'pdf merge',
    )
    expect(bingRssItems).toHaveLength(1)
    expect(bingRssItems[0]!.url).toBe('https://toolcraft.dev/merge')

    // 5. Bing HTML: does not cross </li> boundary
    const bingHtml = `
      <li class="b_algo"><p>No heading here</p></li>
      <li class="b_algo"><h2><a href="https://realbing.io/app">Real Bing Result</a></h2></li>
    `
    const bingItems = parseBingHtml(bingHtml, 'real bing')
    expect(bingItems).toHaveLength(1)
    expect(bingItems[0]!.domain).toBe('realbing.io')
  })

  it('hardens FREE_INCUMBENT_KILLER_DOMAINS, blog exemptions, dedup, has_indie_on_page1, position-weighted weakness score, and assessSerpQuality', async () => {
    for (const domain of [
      'adobe.com',
      'pdf24.org',
      'remove.bg',
      'photopea.com',
      'cloudconvert.com',
      'convertio.co',
      'ezgif.com',
      'regex101.com',
      'desmos.com',
      'timeanddate.com',
      'freeprivacypolicy.com',
      'termly.io',
      'pagespeed.web.dev',
      'developers.google.com',
    ]) {
      expect(FREE_INCUMBENT_KILLER_DOMAINS).toContain(domain)
    }

    // Blog paths on multi-purpose giants exempt from killer count, hubspot.com + tools.hubspot.com deduped,
    // and game_portal / big SaaS / platform subdomains excluded from has_indie_on_page1
    const killerReport = detectFreeIncumbentKillers([
      { position: 1, domain: 'blog.hubspot.com', url: 'https://blog.hubspot.com/marketing/guide', kind: 'authority_giant' },
      { position: 2, domain: 'ahrefs.com', url: 'https://ahrefs.com/blog/seo-tips/', kind: 'authority_giant' },
      { position: 3, domain: 'hubspot.com', url: 'https://www.hubspot.com/invoice-generator', kind: 'authority_giant' },
      { position: 4, domain: 'tools.hubspot.com', url: 'https://tools.hubspot.com/email-signature', kind: 'authority_giant' },
      { position: 5, domain: 'poki.com', url: 'https://poki.com/en/g/puzzle', kind: 'game_portal' },
      { position: 6, domain: 'notion.so', url: 'https://www.notion.so/templates', kind: 'other' },
      { position: 7, domain: 'sub.wordpress.com', url: 'https://sub.wordpress.com/', kind: 'other' },
      { position: 8, domain: 'amazon.co.uk', url: 'https://www.amazon.co.uk/dp/B0123', kind: 'other' },
      { position: 9, domain: 'figma.com', url: 'https://www.figma.com/templates/', kind: 'other' },
    ])
    expect(killerReport.free_killer_count).toBe(1)
    expect(killerReport.top5_free_killer_count).toBe(1)
    expect(killerReport.free_killer_domains).toEqual(['hubspot.com'])
    expect(killerReport.has_indie_on_page1).toBe(false)

    // Position weight & free incumbent killer penalty in computeSerpWeaknessScore
    const giantsTop: SerpResultItem[] = [
      { position: 1, title: 'G1', domain: 'wikipedia.org', url: 'https://wikipedia.org/1', kind: 'authority_giant' },
      { position: 2, title: 'G2', domain: 'microsoft.com', url: 'https://microsoft.com/2', kind: 'authority_giant' },
      { position: 3, title: 'G3', domain: 'adobe.com', url: 'https://adobe.com/3', kind: 'authority_giant' },
      { position: 4, title: 'U1', domain: 'reddit.com', url: 'https://reddit.com/4', kind: 'ugc_forum' },
      { position: 5, title: 'U2', domain: 'quora.com', url: 'https://quora.com/5', kind: 'ugc_forum' },
      { position: 6, title: 'U3', domain: 'youtube.com', url: 'https://youtube.com/6', kind: 'ugc_forum' },
    ]
    const ugcTop: SerpResultItem[] = [
      { position: 1, title: 'U1', domain: 'reddit.com', url: 'https://reddit.com/4', kind: 'ugc_forum' },
      { position: 2, title: 'U2', domain: 'quora.com', url: 'https://quora.com/5', kind: 'ugc_forum' },
      { position: 3, title: 'U3', domain: 'youtube.com', url: 'https://youtube.com/6', kind: 'ugc_forum' },
      { position: 4, title: 'G1', domain: 'wikipedia.org', url: 'https://wikipedia.org/1', kind: 'authority_giant' },
      { position: 5, title: 'G2', domain: 'microsoft.com', url: 'https://microsoft.com/2', kind: 'authority_giant' },
      { position: 6, title: 'G3', domain: 'adobe.com', url: 'https://adobe.com/3', kind: 'authority_giant' },
    ]
    expect(computeSerpWeaknessScore(ugcTop)).toBeGreaterThan(computeSerpWeaknessScore(giantsTop) + 15)

    const killersOnly: SerpResultItem[] = [
      { position: 1, title: 'SmallPDF', domain: 'smallpdf.com', url: 'https://smallpdf.com/merge-pdf', kind: 'other' },
      { position: 2, title: 'iLovePDF', domain: 'ilovepdf.com', url: 'https://ilovepdf.com/merge_pdf', kind: 'other' },
      { position: 3, title: 'PDF24', domain: 'pdf24.org', url: 'https://tools.pdf24.org/en/merge-pdf', kind: 'other' },
      { position: 4, title: 'CloudConvert', domain: 'cloudconvert.com', url: 'https://cloudconvert.com/merge-pdf', kind: 'other' },
      { position: 5, title: 'Convertio', domain: 'convertio.co', url: 'https://convertio.co/', kind: 'other' },
    ]
    expect(computeSerpWeaknessScore(killersOnly)).toBeLessThanOrEqual(20)

    // assessSerpQuality: does not falsely kill "free qr generator"
    const qrSerp: SerpResultItem[] = [
      { position: 1, title: 'QRCode Monkey', domain: 'qrcode-monkey.com', url: 'https://qrcode-monkey.com/', kind: 'other' },
      { position: 2, title: 'The QR Code App', domain: 'the-qrcode.io', url: 'https://the-qrcode.io/', kind: 'other' },
      { position: 3, title: 'QRStuff Creator', domain: 'qrstuff.com', url: 'https://qrstuff.com/', kind: 'other' },
    ]
    const qrQuality = assessSerpQuality(qrSerp, 'free qr generator')
    expect(qrQuality.degraded).toBe(false)

    // assessSerpQuality + probeSerpWithCache: catches 8 CN portals + 2 normal EN pages
    const cnHijackHtml = [
      '<a class="result-link" href="https://zhidao.baidu.com/1">Baidu 1</a>',
      '<a class="result-link" href="https://www.zhihu.com/2">Zhihu 2</a>',
      '<a class="result-link" href="https://blog.csdn.net/3">CSDN 3</a>',
      '<a class="result-link" href="https://www.jianshu.com/4">Jianshu 4</a>',
      '<a class="result-link" href="https://www.cnblogs.com/5">Cnblogs 5</a>',
      '<a class="result-link" href="https://news.sina.com.cn/6">Sina 6</a>',
      '<a class="result-link" href="https://www.163.com/7">163 7</a>',
      '<a class="result-link" href="https://news.qq.com/8">QQ 8</a>',
      '<a class="result-link" href="https://www.reddit.com/r/pdf/1">PDF Merge Reddit</a>',
      '<a class="result-link" href="https://indiepdf.io/merge">PDF Merge Indie</a>',
    ].join('\n')
    const hijackRes = await probeSerpWithCache({
      query: 'pdf merge',
      cacheDir: makeTempDir('aisaas-cn-hijack-'),
      fetchImpl: async (input) => {
        if (String(input).includes('lite.duckduckgo.com')) {
          return new Response(cnHijackHtml, { status: 200 })
        }
        return new Response('rate limited', { status: 429 })
      },
    })
    expect(hijackRes.degraded).toBe(true)
    expect(hijackRes.serp_degradation_reason).toBe('locale_mismatch_fallback')
  })
})
