import { describe, expect, it } from 'vitest'
import {
  buildSpoilerFreeShareCard,
  createSeededRng,
  getUtcDateKey,
  hashSeed,
  pickDistractors,
  seededShuffle,
  selectDailyItems,
} from '../daily-challenge.js'

describe('@aisaaskit/game-sdk/daily-challenge', () => {
  it('formats UTC YYYY-MM-DD date keys and rejects invalid dates', () => {
    expect(getUtcDateKey(new Date('2026-12-26T23:59:59.000Z'))).toBe('2026-12-26')
    // Timezone offset +09:00 at 02:00 local is still the previous UTC day
    expect(getUtcDateKey('2026-12-26T02:00:00+09:00')).toBe('2026-12-25')
    expect(getUtcDateKey(Date.UTC(2026, 0, 5, 12, 0, 0))).toBe('2026-01-05')
    expect(() => getUtcDateKey('not-a-date')).toThrow(RangeError)
  })

  it('produces deterministic 32-bit FNV-1a hashes and Mulberry32 PRNG sequences', () => {
    const h1 = hashSeed('daily:2026-12-26')
    const h2 = hashSeed('daily:2026-12-26')
    const h3 = hashSeed('daily:2026-12-27')
    expect(h1).toBe(h2)
    expect(h1).not.toBe(h3)
    expect(Number.isInteger(h1) && h1 >= 0 && h1 <= 0xffffffff).toBe(true)

    const rngA = createSeededRng('puzzle-v1:2026-12-26')
    const rngB = createSeededRng('puzzle-v1:2026-12-26')
    const rngNumeric = createSeededRng(hashSeed('puzzle-v1:2026-12-26'))

    const seqA = Array.from({ length: 10 }, () => rngA())
    const seqB = Array.from({ length: 10 }, () => rngB())
    const seqNum = Array.from({ length: 10 }, () => rngNumeric())

    expect(seqA).toEqual(seqB)
    expect(seqA).toEqual(seqNum)
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(1)
    }
  })

  it('deterministically selects daily items by dateKey and salt without mutating pool', () => {
    const pool = Array.from({ length: 30 }, (_, i) => ({ id: `item-${i + 1}`, value: i + 1 }))
    const snapshot = [...pool]

    const run1 = selectDailyItems(pool, 6, '2026-12-26', 'trivia-v1')
    const run2 = selectDailyItems(pool, 6, '2026-12-26', 'trivia-v1')
    const nextDay = selectDailyItems(pool, 6, '2026-12-27', 'trivia-v1')
    const otherSalt = selectDailyItems(pool, 6, '2026-12-26', 'trivia-v2')

    expect(run1).toEqual(run2)
    expect(run1).toHaveLength(6)
    expect(new Set(run1.map((x) => x.id)).size).toBe(6)
    expect(run1).not.toEqual(nextDay)
    expect(run1).not.toEqual(otherSalt)
    expect(pool).toEqual(snapshot)

    // Clamping edge cases
    expect(selectDailyItems(pool, 0, '2026-12-26')).toEqual([])
    expect(selectDailyItems(pool, 999, '2026-12-26')).toHaveLength(30)
  })

  it('shuffles and picks distractors deterministically without including excluded items', () => {
    const rng = createSeededRng('distractor-test')
    const items = ['A', 'B', 'C', 'D', 'E', 'F']
    const shuffled = seededShuffle(items, rng)
    expect(shuffled).toHaveLength(items.length)
    expect([...shuffled].sort()).toEqual(items)

    const distractors = pickDistractors(items, (x) => x === 'C', 3, createSeededRng('d-seed'))
    expect(distractors).toHaveLength(3)
    expect(distractors).not.toContain('C')
  })

  it('builds crisp spoiler-free Emoji share cards with optional URL, timing, and grid wrapping', () => {
    const card = buildSpoilerFreeShareCard({
      title: 'Word Sprint',
      dateKey: '2026-12-26',
      score: 4,
      maxScore: 6,
      results: [true, 'partial', false, 'first_try', 'retry', 'skipped'],
      durationMs: 42350,
      url: 'https://example.com/daily',
    })

    expect(card).toBe(
      [
        'Word Sprint #2026-12-26',
        '4/6 · 42.4s',
        '🟩🟨🟥🟩🟨⬜',
        'https://example.com/daily',
      ].join('\n'),
    )

    const multiRow = buildSpoilerFreeShareCard({
      title: 'Grid Daily',
      dateKey: '2026-12-26',
      score: 500,
      scoreUnit: 'pts',
      results: ['correct', 'correct', 'wrong', 'partial'],
      columns: 2,
      emojis: { correct: '🟦' },
    })

    expect(multiRow).toBe(['Grid Daily #2026-12-26', '500 pts', '🟦🟦', '🟥🟨'].join('\n'))
  })
})
