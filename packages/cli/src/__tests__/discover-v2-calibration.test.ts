import { describe, expect, it } from 'vitest'
import {
  checkPortfolioCollisions,
  classifySerpDomain,
  computeOpportunityScoreBreakdown,
  computeSeoEconomicsAdjustment,
  computeSerpWeaknessScore,
  type FetchLike,
  type SerpResultItem,
} from '../services/discover/index.js'

describe('discover v2 calibration: SERP competition, OpenSEO economics, pain vs supply, collision guard', () => {
  it('classifies giant authorities (Wikipedia/Microsoft/Cloudflare) as authority_giant and stops red-ocean SERPs from scoring 100', () => {
    expect(classifySerpDomain('en.wikipedia.org', 'dmarc spf dkim checker')).toBe('authority_giant')
    expect(classifySerpDomain('learn.microsoft.com', 'dmarc spf dkim checker')).toBe('authority_giant')
    expect(classifySerpDomain('cloudflare.com', 'dmarc spf dkim checker')).toBe('authority_giant')
    expect(classifySerpDomain('mxtoolbox.com', 'dmarc spf dkim checker')).toBe('other')
    expect(classifySerpDomain('reddit.com', 'classroom trivia game maker')).toBe('ugc_forum')

    const redOceanSerp: SerpResultItem[] = [
      { position: 1, title: 'DMARC - Wikipedia', domain: 'en.wikipedia.org', url: 'https://en.wikipedia.org/wiki/DMARC', kind: 'authority_giant' },
      { position: 2, title: 'dmarc.org', domain: 'dmarc.org', url: 'https://dmarc.org/', kind: 'other' },
      { position: 3, title: 'MxToolbox', domain: 'mxtoolbox.com', url: 'https://mxtoolbox.com/dmarc.aspx', kind: 'other' },
      { position: 4, title: 'Microsoft Learn', domain: 'learn.microsoft.com', url: 'https://learn.microsoft.com/dmarc', kind: 'authority_giant' },
      { position: 5, title: 'Cloudflare', domain: 'cloudflare.com', url: 'https://www.cloudflare.com/dmarc', kind: 'authority_giant' },
      { position: 6, title: 'dmarcian', domain: 'dmarcian.com', url: 'https://dmarcian.com/', kind: 'other' },
      { position: 7, title: 'dmarc.com', domain: 'dmarc.com', url: 'https://dmarc.com/', kind: 'other' },
    ]
    const redWeakness = computeSerpWeaknessScore(redOceanSerp)
    expect(redWeakness).toBeLessThanOrEqual(20)

    const blueOceanSerp: SerpResultItem[] = [
      { position: 1, title: 'Reddit thread', domain: 'reddit.com', url: 'https://reddit.com/r/teachers/1', kind: 'ugc_forum' },
      { position: 2, title: 'Pinterest board', domain: 'pinterest.com', url: 'https://pinterest.com/pin/1', kind: 'ugc_forum' },
      { position: 3, title: 'YouTube DIY', domain: 'youtube.com', url: 'https://youtube.com/watch?v=1', kind: 'ugc_forum' },
      { position: 4, title: 'Teacher blog', domain: 'myteacherblog.com', url: 'https://myteacherblog.com/trivia', kind: 'editorial_blog' },
      { position: 5, title: 'Medium guide', domain: 'medium.com', url: 'https://medium.com/trivia', kind: 'editorial_blog' },
      { position: 6, title: 'Small site', domain: 'smalltool.net', url: 'https://smalltool.net/', kind: 'other' },
    ]
    const blueWeakness = computeSerpWeaknessScore(blueOceanSerp)
    expect(blueWeakness).toBeGreaterThanOrEqual(75)
  })

  it('penalizes high-KD and tiny-volume keywords via OpenSEO economics while rewarding low-KD high-volume niches', () => {
    expect(
      computeSeoEconomicsAdjustment({ search_volume: 260, keyword_difficulty: 75, cpc_usd: 13.28 }),
    ).toBeLessThanOrEqual(-20)
    expect(
      computeSeoEconomicsAdjustment({ search_volume: 40, keyword_difficulty: 40, cpc_usd: 11.34 }),
    ).toBeLessThanOrEqual(-15)
    expect(
      computeSeoEconomicsAdjustment({ search_volume: 8100, keyword_difficulty: 12, cpc_usd: 3.5 }),
    ).toBeGreaterThanOrEqual(18)

    const supplyOnly = computeOpportunityScoreBreakdown({
      trademarkClean: true,
      portfolioConflictsCount: 0,
      serpWeaknessScore: 40,
      painSignals: Array.from({ length: 8 }, () => ({ score: 120, comments: 5, signal_kind: 'supply_repo' as const })),
      suggestionsCount: 10,
      availableDomainsCount: 2,
      checkedDomainsCount: 4,
    })
    const userPain = computeOpportunityScoreBreakdown({
      trademarkClean: true,
      portfolioConflictsCount: 0,
      serpWeaknessScore: 40,
      painSignals: Array.from({ length: 8 }, () => ({ score: 120, comments: 5, signal_kind: 'user_pain' as const })),
      suggestionsCount: 10,
      availableDomainsCount: 2,
      checkedDomainsCount: 4,
    })
    expect(supplyOnly.pain_raw_score).toBeLessThan(userPain.pain_raw_score)
    expect(supplyOnly.pain_supply_repo_count).toBe(8)
    expect(userPain.pain_user_signal_count).toBe(8)
  })

  it('prevents false portfolio collisions on generic nouns like contract/game/board while still catching genuine overlaps', async () => {
    const prevUrl = process.env.AISAAS_CONSOLE_URL
    const prevTok = process.env.AISAAS_CONSOLE_TOKEN
    process.env.AISAAS_CONSOLE_URL = 'https://console.aisaaskit.app'
    process.env.AISAAS_CONSOLE_TOKEN = 'test-token'
    try {
      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.endsWith('/v1/control/projects')) {
          return new Response(
            JSON.stringify({
              projects: [
                { project_id: 'wac', name: 'Winter Arc Contract', domain: 'winterarccontract.com' },
                { project_id: 'cc', name: 'Challenge Contract', domain: 'challengecontract.com' },
                { project_id: 'chaos', name: 'Chaoschemy', domain: 'chaoschemy.com' },
                { project_id: 'nts', name: 'Name Tracing Sheets', domain: 'nametracingsheets.com' },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.includes('/chaos/')) {
          return new Response(
            JSON.stringify({ nodes: [{ kind: 'page', route: '/water-sort-solver' }, { kind: 'page', route: '/games/board-puzzle' }] }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ nodes: [] }), { status: 200 })
      }

      const trivia = await checkPortfolioCollisions('classroom trivia game board maker', mockFetch)
      expect(trivia.conflicts).toEqual([])

      const legalContract = await checkPortfolioCollisions('contract clause risk checker', mockFetch)
      expect(legalContract.conflicts).toEqual([])

      const realOverlap = await checkPortfolioCollisions('water sort solver online', mockFetch)
      expect(realOverlap.conflicts.length).toBeGreaterThan(0)

      const winterOverlap = await checkPortfolioCollisions('winter arc contract generator', mockFetch)
      expect(winterOverlap.conflicts.length).toBeGreaterThan(0)
    } finally {
      if (prevUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
      else process.env.AISAAS_CONSOLE_URL = prevUrl
      if (prevTok === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
      else process.env.AISAAS_CONSOLE_TOKEN = prevTok
    }
  })
})
