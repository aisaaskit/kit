import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  evaluateGithubIssueRelevance,
  evaluateGithubRepoRelevance,
  runPainMining,
  splitPainQueryOrClauses,
  type FetchLike,
} from '../services/discover/index.js'
import { clearVaultCredentialCache } from '../core/credential-vault.js'

describe('TK-c9f33f3af464: discover pain OR-clause relevance & Reddit OAuth/timeout resilience', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    clearVaultCredentialCache()
    delete process.env.REDDIT_ACCESS_TOKEN
    delete process.env.AISAAS_DASHBOARD_URL
    delete process.env.AISAAS_DASHBOARD_TOKEN
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    clearVaultCredentialCache()
    vi.restoreAllMocks()
  })

  describe('splitPainQueryOrClauses', () => {
    it('splits boolean OR clauses while preserving single-clause and lowercase natural phrases', () => {
      expect(splitPainQueryOrClauses('csv deduplicate OR email extractor')).toEqual([
        'csv deduplicate',
        'email extractor',
      ])
      expect(splitPainQueryOrClauses('email list cleaner OR csv validator')).toEqual([
        'email list cleaner',
        'csv validator',
      ])
      expect(splitPainQueryOrClauses('(csv deduplicate) OR ("email extractor")')).toEqual([
        'csv deduplicate',
        'email extractor',
      ])
      expect(splitPainQueryOrClauses('catalog feed errors')).toEqual(['catalog feed errors'])
      expect(splitPainQueryOrClauses('clean or validate csv')).toEqual(['clean or validate csv'])
    })
  })

  describe('multi-term OR GitHub relevance filtering', () => {
    const query = 'csv deduplicate OR email extractor'

    it('rejects real-world false positives matching only generic token "extractor" or cross-clause tokens', () => {
      const cveIssue = evaluateGithubIssueRelevance(query, {
        repoSlug: 'lcool-lgtm/cve-vuln-archive',
        title: 'CVE-2023-23397 Kiokva/IOC-EXTRACTOR',
        body: 'Exploit IOC extractor for Microsoft Outlook email vulnerability CVE-2023-23397.',
      })
      expect(cveIssue.relevant).toBe(false)

      const osintIssue = evaluateGithubIssueRelevance(query, {
        repoSlug: 'lockfale/OSINT-Framework',
        title: 'Max Intel IOC Extractor',
        body: 'Add Max Intel IOC Extractor link under threat intelligence tools.',
      })
      expect(osintIssue.relevant).toBe(false)

      const uberIssue = evaluateGithubIssueRelevance(query, {
        repoSlug: 'Wa6m/unexport',
        title: 'extractor: Uber',
        body: 'Implement Uber receipt extractor and save raw rows to csv.',
      })
      expect(uberIssue.relevant).toBe(false)

      const scoutRepo = evaluateGithubRepoRelevance(query, {
        fullName: 'kiryano/Scout',
        description: 'Instagram/TikTok scraper with csv export and email notifications',
        topics: ['instagram', 'tiktok', 'scraper'],
      })
      expect(scoutRepo.relevant).toBe(false)

      // Cross-clause mixing: csv (from clause 1) + extractor (from clause 2) must NOT pass
      const crossClauseRepo = evaluateGithubRepoRelevance(query, {
        fullName: 'random/csv-table-extractor',
        description: 'Extract tables from PDF to CSV format',
        topics: ['pdf', 'csv', 'extractor'],
      })
      expect(crossClauseRepo.relevant).toBe(false)
    })

    it('accepts genuine repos and issues satisfying at least one full OR clause', () => {
      const csvDedupRepo = evaluateGithubRepoRelevance(query, {
        fullName: 'acme/csv-deduplicator',
        description: 'Fast CSV deduplicate CLI for cleaning large contact exports',
        topics: ['csv', 'deduplicate'],
      })
      expect(csvDedupRepo.relevant).toBe(true)

      const emailExtractorRepo = evaluateGithubRepoRelevance(query, {
        fullName: 'acme/email-extractor',
        description: 'Fast bulk email extractor for sales prospect lists',
        topics: ['email-extractor'],
      })
      expect(emailExtractorRepo.relevant).toBe(true)

      const emailExtractorIssue = evaluateGithubIssueRelevance(query, {
        repoSlug: 'acme/lead-tools',
        title: 'Email extractor misses mailto links with subdomains',
        body: 'When running the email extractor on agency pages, subdomain addresses are skipped.',
      })
      expect(emailExtractorIssue.relevant).toBe(true)

      const csvDedupIssue = evaluateGithubIssueRelevance(query, {
        repoSlug: 'acme/data-cli',
        title: 'CSV deduplicate runs out of memory on 500k rows',
        body: 'Trying to deduplicate a 500k row CSV file crashes Node heap.',
      })
      expect(csvDedupIssue.relevant).toBe(true)
    })

    it('filters unrelated GitHub hits in runPainMining and groups OR clauses in GitHub search URLs', async () => {
      const seenGithubUrls: string[] = []
      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }
        if (u.includes('api.github.com/search/repositories')) {
          seenGithubUrls.push(u)
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: 'kiryano/Scout',
                  description: 'Instagram/TikTok scraper with csv export and email notifications',
                  stargazers_count: 420,
                  open_issues_count: 12,
                  html_url: 'https://github.com/kiryano/Scout',
                  topics: ['scraper'],
                },
                {
                  full_name: 'acme/email-extractor-cli',
                  description: 'Bulk email extractor from text and HTML documents',
                  stargazers_count: 95,
                  open_issues_count: 4,
                  html_url: 'https://github.com/acme/email-extractor-cli',
                  topics: ['email', 'extractor'],
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.includes('api.github.com/search/issues')) {
          seenGithubUrls.push(u)
          return new Response(
            JSON.stringify({
              items: [
                {
                  title: 'CVE-2023-23397 Kiokva/IOC-EXTRACTOR',
                  body: 'Outlook email IOC extractor',
                  html_url: 'https://github.com/lcool-lgtm/cve-vuln-archive/issues/1',
                  repository_url: 'https://api.github.com/repos/lcool-lgtm/cve-vuln-archive',
                  comments: 2,
                  reactions: { total_count: 1 },
                },
                {
                  title: 'Max Intel IOC Extractor',
                  body: 'OSINT framework entry',
                  html_url: 'https://github.com/lockfale/OSINT-Framework/issues/5',
                  repository_url: 'https://api.github.com/repos/lockfale/OSINT-Framework',
                  comments: 1,
                  reactions: { total_count: 0 },
                },
                {
                  title: 'extractor: Uber',
                  body: 'Uber receipt extractor to csv',
                  html_url: 'https://github.com/Wa6m/unexport/issues/9',
                  repository_url: 'https://api.github.com/repos/Wa6m/unexport',
                  comments: 3,
                  reactions: { total_count: 1 },
                },
                {
                  title: 'CSV deduplicate drops UTF-8 BOM rows',
                  body: 'Running csv deduplicate on exported leads drops the first row.',
                  html_url: 'https://github.com/acme/csv-tools/issues/42',
                  repository_url: 'https://api.github.com/repos/acme/csv-tools',
                  comments: 7,
                  reactions: { total_count: 5 },
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.includes('reddit.com') || u.includes('pullpush.io')) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({}), { status: 404 })
      }

      const pain = await runPainMining(query, { limit: 8, fetchImpl: mockFetch })
      expect(pain.filtered_irrelevant_count).toBe(4)
      expect(pain.signals.map((s) => s.url).sort()).toEqual([
        'https://github.com/acme/csv-tools/issues/42',
        'https://github.com/acme/email-extractor-cli',
      ])
      expect(seenGithubUrls).toHaveLength(2)
      for (const ghUrl of seenGithubUrls) {
        expect(decodeURIComponent(ghUrl)).toContain('("csv deduplicate" OR "email extractor")')
      }
    })
  })

  describe('Reddit OAuth via Console Vault, isolated per-attempt timeouts & 403 remediation', () => {
    it('uses Console Vault reddit_access_token against oauth.reddit.com when env token is unset', async () => {
      process.env.AISAAS_DASHBOARD_URL = 'https://console.test.local'
      process.env.AISAAS_DASHBOARD_TOKEN = 'test-console-token'

      const seenAuthHeaders: string[] = []
      const seenUrls: string[] = []

      const mockFetch: FetchLike = async (url, init) => {
        const u = String(url)
        seenUrls.push(u)
        if (u === 'https://console.test.local/v1/control/credentials/resolve') {
          return new Response(
            JSON.stringify({
              ok: true,
              source: 'credential_vault',
              count: 1,
              credentials: {
                reddit_access_token: {
                  cred_key: 'reddit_access_token',
                  source: 'database',
                  status: 'healthy',
                  payload: { value: 'vault-reddit-oauth-token' },
                  env_vars: { REDDIT_ACCESS_TOKEN: 'vault-reddit-oauth-token' },
                },
              },
              env_vars: { REDDIT_ACCESS_TOKEN: 'vault-reddit-oauth-token' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (u.startsWith('https://oauth.reddit.com/search')) {
          const headers = new Headers(init?.headers)
          seenAuthHeaders.push(headers.get('authorization') ?? '')
          return new Response(
            JSON.stringify({
              data: {
                children: [
                  {
                    data: {
                      subreddit: 'sales',
                      title: 'Best free email extractor for B2B outreach?',
                      score: 42,
                      num_comments: 19,
                      permalink: '/r/sales/comments/abc123/best_free_email_extractor/',
                      created_utc: 1766500000,
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }
        if (u.includes('api.github.com')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 })
        }
        return new Response('Forbidden', { status: 403 })
      }

      const pain = await runPainMining('csv deduplicate OR email extractor', {
        limit: 5,
        fetchImpl: mockFetch,
      })

      expect(seenAuthHeaders).toEqual(['Bearer vault-reddit-oauth-token'])
      expect(pain.source_status.reddit).toBe('ok (1)')
      expect(pain.signals).toHaveLength(1)
      expect(pain.signals[0].source).toBe('reddit')
      expect(pain.signals[0].title).toContain('email extractor')
      // Should not need to fall back to public pullpush when oauth succeeded
      expect(seenUrls.some((u) => u.includes('pullpush.io'))).toBe(false)
    })

    it('gives each Reddit endpoint an isolated per-attempt timeout so one slow/aborted host does not starve fallbacks', async () => {
      const attemptedHosts: string[] = []
      const mockFetch: FetchLike = async (url, init) => {
        const u = String(url)
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }
        if (u.includes('api.github.com')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 })
        }
        if (u.includes('old.reddit.com')) {
          attemptedHosts.push('old.reddit.com')
          // Simulate slow endpoint that hits its per-attempt abort timeout
          return await new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('This operation was aborted', 'AbortError'))
            })
          })
        }
        if (u.includes('www.reddit.com')) {
          attemptedHosts.push('www.reddit.com')
          return new Response('Forbidden', { status: 403 })
        }
        if (u.includes('api.pullpush.io')) {
          attemptedHosts.push('api.pullpush.io')
          return new Response(
            JSON.stringify({
              data: [
                {
                  subreddit: 'spreadsheets',
                  title: 'How to csv deduplicate 100k contacts without Excel crashing',
                  score: 31,
                  num_comments: 11,
                  permalink: '/r/spreadsheets/comments/xyz/csv_deduplicate/',
                  created_utc: 1766500000,
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('Not Found', { status: 404 })
      }

      const pain = await runPainMining('csv deduplicate OR email extractor', {
        limit: 5,
        timeoutMs: 60,
        fetchImpl: mockFetch,
      })

      expect(attemptedHosts).toEqual(['old.reddit.com', 'www.reddit.com', 'api.pullpush.io'])
      expect(pain.source_status.reddit).toBe('ok (1)')
      expect(pain.signals).toHaveLength(1)
      expect(pain.signals[0].source).toBe('reddit')
    })

    it('reports clear 403/auth remediation instead of raw abort error when Reddit blocks VPS without OAuth token', async () => {
      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.includes('hn.algolia.com')) {
          return new Response(JSON.stringify({ hits: [] }), { status: 200 })
        }
        if (u.includes('api.github.com')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 })
        }
        if (u.includes('old.reddit.com') || u.includes('www.reddit.com')) {
          return new Response('Blocked', { status: 403 })
        }
        if (u.includes('api.pullpush.io')) {
          throw new DOMException('This operation was aborted', 'AbortError')
        }
        return new Response('Not Found', { status: 404 })
      }

      const pain = await runPainMining('csv deduplicate OR email extractor', {
        limit: 5,
        timeoutMs: 100,
        fetchImpl: mockFetch,
      })

      expect(pain.source_status.reddit).toContain('degraded:')
      expect(pain.source_status.reddit).toContain('403')
      expect(pain.source_status.reddit).toMatch(/REDDIT_ACCESS_TOKEN|reddit_access_token/)
      expect(pain.source_status.reddit).not.toContain('This operation was aborted')
    })
  })
})
