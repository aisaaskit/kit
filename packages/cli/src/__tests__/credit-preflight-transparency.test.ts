import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { createCliRuntime, runCli } from '../index.js'
import {
  buildDiscoverKeywordsCreditPreflight,
  buildGeoEvolveCreditPreflight,
  buildGeoSweepCreditPreflight,
  buildWikiEvalCreditPreflight,
  probeConsoleWalletBalance,
} from '../core/credit-preflight.js'
import { lookupKeywordsWithCache } from '../services/discover/index.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('CLI pre-flight credit transparency, Platform vs BYO parity & --dry-run', () => {
  it('probeConsoleWalletBalance tries /v1/control/billing/wallet, falls back to /v1/console/billing/plans, and degrades gracefully offline', async () => {
    const seenPaths: string[] = []
    const walletRes = await probeConsoleWalletBalance(
      {
        env: 'production',
        baseUrl: 'https://console.example.test',
        token: 'tok_test_wallet',
      },
      {
        fetchImpl: async (input) => {
          const u = new URL(String(input))
          seenPaths.push(u.pathname)
          if (u.pathname === '/v1/control/billing/wallet') {
            return new Response(JSON.stringify({ balance: 320, plan: 'pro_indie' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('{}', { status: 404 })
        },
      },
    )
    expect(seenPaths).toEqual(['/v1/control/billing/wallet'])
    expect(walletRes).toMatchObject({
      available: true,
      balance: 320,
      plan: 'pro_indie',
      source: 'control_wallet',
    })

    // 404 on /v1/control/billing/wallet falls back to /v1/console/billing/plans
    const fallbackPaths: string[] = []
    const fallbackRes = await probeConsoleWalletBalance(
      {
        env: 'production',
        baseUrl: 'https://console.example.test',
        token: 'tok_test_plans',
      },
      {
        fetchImpl: async (input) => {
          const u = new URL(String(input))
          fallbackPaths.push(u.pathname)
          if (u.pathname === '/v1/control/billing/wallet') {
            return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
          }
          return new Response(
            JSON.stringify({
              plan: { id: 'studio_fleet', name: 'Studio Fleet' },
              patrol_credits: { balance: 1150, monthly_included: 1200 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      },
    )
    expect(fallbackPaths).toEqual(['/v1/control/billing/wallet', '/v1/console/billing/plans'])
    expect(fallbackRes).toMatchObject({
      available: true,
      balance: 1150,
      monthly_included: 1200,
      plan: 'Studio Fleet',
      source: 'console_billing_plans',
    })

    // Offline / network error gracefully degrades without throwing
    const offlineRes = await probeConsoleWalletBalance(
      {
        env: 'production',
        baseUrl: 'https://console.example.test',
        token: 'tok_test_offline',
      },
      {
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED')
        },
      },
    )
    expect(offlineRes.available).toBe(false)
    expect(offlineRes.balance).toBeNull()
    expect(offlineRes.source).toBe('unavailable')
  })

  it('computes exact Platform-Managed vs BYOK credit breakdowns for keywords, geo sweep, geo evolve, and wiki eval', () => {
    const wallet = {
      available: true,
      balance: 250,
      monthly_included: 250,
      plan: 'Pro Indie',
      source: 'control_wallet' as const,
    }

    const byokKw = buildDiscoverKeywordsCreditPreflight({
      uncachedCount: 50,
      billingMode: 'byok',
      wallet,
      dryRun: true,
    })
    expect(byokKw.billing_mode).toBe('byok')
    expect(byokKw.estimated_credits).toBe(0)
    expect(byokKw.summary).toContain('BYOK (0 cr)')

    const managedKw = buildDiscoverKeywordsCreditPreflight({
      uncachedCount: 30,
      billingMode: 'platform_managed',
      wallet,
      dryRun: true,
    })
    expect(managedKw.billing_mode).toBe('platform_managed')
    expect(managedKw.estimated_credits).toBe(2) // ceil(30 / 25) = 2 batches * 1 cr
    expect(managedKw.summary).toContain('current balance: 250 cr')

    const fullGeoSweep = buildGeoSweepCreditPreflight({
      engines: ['perplexity', 'chatgpt', 'google_aio', 'claude'],
      promptCount: 3,
      billingMode: 'platform_managed',
      wallet,
      dryRun: true,
    })
    // Perplexity 1 + ChatGPT 2 + Gemini 2 + Claude 2 = 7 cr/prompt * 3 = 21 cr
    expect(fullGeoSweep.estimated_credits).toBe(21)
    expect(fullGeoSweep.breakdown.map((b) => [b.item, b.unit_credits, b.subtotal_credits])).toEqual([
      ['geo_engine:perplexity', 1, 3],
      ['geo_engine:chatgpt', 2, 6],
      ['geo_engine:google_aio', 2, 6],
      ['geo_engine:claude', 2, 6],
    ])

    const byokGeoSweep = buildGeoSweepCreditPreflight({
      engines: ['perplexity', 'chatgpt', 'google_aio', 'claude'],
      promptCount: 3,
      billingMode: 'byok',
      wallet,
      dryRun: true,
    })
    expect(byokGeoSweep.estimated_credits).toBe(0)
    expect(byokGeoSweep.billing_mode).toBe('byok')

    const geoEvolve = buildGeoEvolveCreditPreflight({ wallet, dryRun: true })
    expect(geoEvolve.estimated_credits).toBe(1)

    const wikiDet = buildWikiEvalCreditPreflight({ dispatchJudge: false, wallet, dryRun: true })
    expect(wikiDet.estimated_credits).toBe(0)
    const wikiJudge = buildWikiEvalCreditPreflight({ dispatchJudge: true, wallet, dryRun: true })
    expect(wikiJudge.estimated_credits).toBe(2)
  })

  it('supports discover keywords --managed --dry-run (0 cr charged) and live Console managed proxy calls (1 cr / batch <= 25 keywords)', async () => {
    const cacheDir = makeTempDir('kw-managed-cache-')
    const keywords = Array.from({ length: 26 }, (_, i) => `saas metric ${i + 1}`)
    const seenUrls: string[] = []
    const batchSizes: number[] = []

    const dryRes = await lookupKeywordsWithCache({
      keywords,
      cacheDir,
      dryRun: true,
      managed: true,
      consoleOpts: {
        url: 'https://console.example.test',
        token: 'tok_managed_test',
      },
      fetchImpl: async (input) => {
        const u = new URL(String(input))
        seenUrls.push(u.pathname)
        if (u.pathname === '/v1/control/billing/wallet') {
          return new Response(JSON.stringify({ balance: 100 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        throw new Error(`dry-run must not call metered endpoint ${u.pathname}`)
      },
    })
    expect(seenUrls).toEqual(['/v1/control/billing/wallet'])
    expect(dryRes.billing_mode).toBe('platform_managed')
    expect(dryRes.cost_estimate?.estimated_credits).toBe(2)
    expect(dryRes.cost_estimate?.wallet.balance).toBe(100)
    expect(dryRes.cost_estimate?.dry_run).toBe(true)

    const liveRes = await lookupKeywordsWithCache({
      keywords,
      cacheDir,
      dryRun: false,
      managed: true,
      consoleOpts: {
        url: 'https://console.example.test',
        token: 'tok_managed_test',
      },
      fetchImpl: async (input, init) => {
        const u = new URL(String(input))
        if (u.pathname === '/v1/control/billing/wallet') {
          return new Response(JSON.stringify({ balance: 100 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (u.pathname === '/v1/control/discover/keyword-metrics') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { keywords?: string[] }
          batchSizes.push(body.keywords?.length ?? 0)
          return new Response(
            JSON.stringify({
              ok: true,
              credits_charged: 1,
              credits_remaining: 100 - batchSizes.length,
              metrics: (body.keywords ?? []).map((kw) => ({
                keyword: kw,
                search_volume: 420,
                keyword_difficulty: 18,
                cpc: 1.5,
              })),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('{}', { status: 404 })
      },
    })
    expect(batchSizes).toEqual([25, 1])
    expect(liveRes.provider).toBe('console_managed')
    expect(liveRes.fetched_count).toBe(26)
    expect(liveRes.credits_charged).toBe(2)
    expect(liveRes.credits_remaining).toBe(98)
  })

  it('supports --dry-run on growth geo sweep, growth geo-evolve, and discover wiki eval run with zero remote writes and shows wallet balance when online', async () => {
    const requests: Array<{ method: string; url: string }> = []
    const server = createServer((req, res) => {
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '' })
      if (req.url?.startsWith('/v1/control/billing/wallet')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ balance: 250, plan: 'Pro Indie' }))
        return
      }
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unexpected_write_during_dry_run' }))
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const commonFlags = ['--url', baseUrl, '--token', 'tok_cli_test', '--allow-insecure-http', '--json']

      const sweepRes = await runCli([
        'growth',
        'geo',
        'sweep',
        '--project',
        'demo-app',
        '--engines',
        'perplexity,chatgpt,gemini,claude',
        '--prompts',
        '2',
        '--dry-run',
        ...commonFlags,
      ])
      expect(sweepRes.exitCode).toBe(EXIT_CODES.OK)
      const sweepEnv = JSON.parse(sweepRes.stdout)
      expect(sweepEnv.data.dry_run).toBe(true)
      expect(sweepEnv.data.cost_estimate.estimated_credits).toBe(14)
      expect(sweepEnv.data.cost_estimate.wallet.balance).toBe(250)
      expect(sweepEnv.notices.join(' ')).toContain('current balance: 250 cr')

      const evolveRes = await runCli([
        'growth',
        'geo-evolve',
        '--project',
        'demo-app',
        '--dry-run',
        ...commonFlags,
      ])
      expect(evolveRes.exitCode).toBe(EXIT_CODES.OK)
      const evolveEnv = JSON.parse(evolveRes.stdout)
      expect(evolveEnv.data.dry_run).toBe(true)
      expect(evolveEnv.data.cost_estimate.estimated_credits).toBe(1)
      expect(evolveEnv.data.cost_estimate.wallet.balance).toBe(250)

      const wikiDetRes = await runCli([
        'discover',
        'wiki',
        'eval',
        'run',
        '--split',
        'all',
        '--dry-run',
        ...commonFlags,
      ])
      expect(wikiDetRes.exitCode).toBe(EXIT_CODES.OK)
      const wikiDetEnv = JSON.parse(wikiDetRes.stdout)
      expect(wikiDetEnv.data.dry_run).toBe(true)
      expect(wikiDetEnv.data.cost_estimate.estimated_credits).toBe(0)

      const wikiJudgeRes = await runCli([
        'discover',
        'wiki',
        'eval',
        'run',
        '--split',
        'all',
        '--dispatch-judge',
        '--dry-run',
        ...commonFlags,
      ])
      expect(wikiJudgeRes.exitCode).toBe(EXIT_CODES.OK)
      const wikiJudgeEnv = JSON.parse(wikiJudgeRes.stdout)
      expect(wikiJudgeEnv.data.dry_run).toBe(true)
      expect(wikiJudgeEnv.data.cost_estimate.estimated_credits).toBe(2)
      expect(wikiJudgeEnv.data.cost_estimate.wallet.balance).toBe(250)

      // Zero POST requests were made during any --dry-run
      expect(requests.every((r) => r.method === 'GET' && r.url.startsWith('/v1/control/billing/wallet'))).toBe(
        true,
      )
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('aligns seo-verify and growth sync run (seo/collectors) metadata as 0 cr BYO (included in Pro)', () => {
    const rt = createCliRuntime()
    const seoVerify = rt.registry.getById('growth.seo.verify')?.spec
    const syncRun = rt.registry.getById('growth.sync.run')?.spec
    const geoSweep = rt.registry.getById('growth.geo.sweep')?.spec
    const geoEvolve = rt.registry.getById('growth.geo.evolve')?.spec
    const wikiEvalRun = rt.registry.getById('discover.wiki.eval.run')?.spec

    expect(seoVerify?.mayIncurCost).toBe(false)
    expect(seoVerify?.summary).toContain('0 cr')
    expect(seoVerify?.summary).toContain('BYO GSC/Bing')
    expect(seoVerify?.summary).not.toContain('1 cr')

    expect(syncRun?.mayIncurCost).toBe(false)
    expect(syncRun?.summary).toContain('0 cr')
    expect(syncRun?.summary).toContain('GSC/Bing')
    expect(syncRun?.summary).not.toContain('1 cr')

    expect(geoSweep?.supports.dryRun).toBe(true)
    expect(geoSweep?.mayIncurCost).toBe(true)
    expect(geoEvolve?.supports.dryRun).toBe(true)
    expect(geoEvolve?.mayIncurCost).toBe(true)
    expect(wikiEvalRun?.supports.dryRun).toBe(true)
    expect(wikiEvalRun?.mayIncurCost).toBe(true)
  })
})
