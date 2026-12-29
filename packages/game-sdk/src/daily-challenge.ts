/**
 * Generalized UTC deterministic daily challenge toolkit:
 * - UTC date key formatting (`YYYY-MM-DD`)
 * - Deterministic FNV-1a seed hashing & Mulberry32 PRNG
 * - Deterministic shuffling & daily item selection
 * - Spoiler-free Emoji share card builder
 *
 * Edge/browser/Node compatible, zero dependencies.
 */

export type ChallengeTileResult =
  | boolean
  | 'correct'
  | 'first_try'
  | 'partial'
  | 'retry'
  | 'wrong'
  | 'missed'
  | 'skipped'

export interface ShareCardEmojiTheme {
  correct: string
  partial: string
  wrong: string
  skipped: string
}

export interface SpoilerFreeShareCardOptions {
  /** Game or challenge display title (e.g. "Daily Puzzle"). */
  title: string
  /** UTC challenge date key (`YYYY-MM-DD`) or challenge number label. */
  dateKey: string
  /** Achieved numeric score. */
  score: number
  /** Optional maximum possible score (renders `score/maxScore`). */
  maxScore?: number
  /** Ordered per-round outcome tokens rendered into a spoiler-free emoji grid. */
  results: readonly ChallengeTileResult[]
  /** Optional canonical play URL appended to the bottom line. */
  url?: string
  /** Optional elapsed completion time in milliseconds. */
  durationMs?: number
  /** Optional score unit label when `maxScore` is omitted (e.g. `"pts"`). */
  scoreUnit?: string
  /** Optional tiles-per-row wrapping width for multi-row grids. */
  columns?: number
  /** Optional emoji overrides for each outcome bucket. */
  emojis?: Partial<ShareCardEmojiTheme>
}

const DEFAULT_EMOJIS: ShareCardEmojiTheme = {
  correct: '🟩',
  partial: '🟨',
  wrong: '🟥',
  skipped: '⬜',
}

/**
 * Formats a `Date` (or timestamp / ISO string) into a UTC `YYYY-MM-DD` date key.
 */
export function getUtcDateKey(date: Date | number | string = new Date()): string {
  const resolved = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(resolved.getTime())) {
    throw new RangeError('Invalid date provided to getUtcDateKey')
  }
  return resolved.toISOString().slice(0, 10)
}

/**
 * Deterministic 32-bit unsigned FNV-1a string hash.
 */
export function hashSeed(input: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * Deterministic Mulberry32 PRNG returning floats in `[0, 1)`.
 * Accepts either a string seed (hashed via `hashSeed`) or a numeric 32-bit seed.
 */
export function createSeededRng(seed: string | number): () => number {
  let a = typeof seed === 'number' ? seed >>> 0 : hashSeed(seed)
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Deterministic Fisher-Yates shuffle returning a new array without mutating `items`.
 */
export function seededShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return arr
}

/**
 * Deterministically picks up to `count` distractor items from `pool` excluding matching items.
 */
export function pickDistractors<T>(
  pool: readonly T[],
  exclude: (item: T) => boolean,
  count: number,
  rng: () => number,
): T[] {
  const safeCount = Math.max(0, Math.floor(count))
  if (safeCount === 0) return []
  const filtered = pool.filter((item) => !exclude(item))
  return seededShuffle(filtered, rng).slice(0, safeCount)
}

/**
 * Deterministically selects `count` unique items from `pool` for a given UTC `dateKey`
 * and optional `salt` (e.g. game slug, difficulty, or challenge version).
 */
export function selectDailyItems<T>(
  pool: readonly T[],
  count: number,
  dateKey: string = getUtcDateKey(),
  salt?: string,
): T[] {
  const safeCount = Math.max(0, Math.min(pool.length, Math.floor(count)))
  if (safeCount === 0 || pool.length === 0) return []
  const seedKey = salt ? `${salt}:${dateKey}` : dateKey
  const rng = createSeededRng(seedKey)
  return seededShuffle(pool, rng).slice(0, safeCount)
}

function mapResultToEmoji(result: ChallengeTileResult, theme: ShareCardEmojiTheme): string {
  if (result === true || result === 'correct' || result === 'first_try') {
    return theme.correct
  }
  if (result === 'partial' || result === 'retry') {
    return theme.partial
  }
  if (result === 'skipped') {
    return theme.skipped
  }
  return theme.wrong
}

/**
 * Generates crisp, spoiler-free Emoji result grid text ready for clipboard sharing.
 */
export function buildSpoilerFreeShareCard(opts: SpoilerFreeShareCardOptions): string {
  const theme: ShareCardEmojiTheme = {
    correct: opts.emojis?.correct ?? DEFAULT_EMOJIS.correct,
    partial: opts.emojis?.partial ?? DEFAULT_EMOJIS.partial,
    wrong: opts.emojis?.wrong ?? DEFAULT_EMOJIS.wrong,
    skipped: opts.emojis?.skipped ?? DEFAULT_EMOJIS.skipped,
  }

  const header = `${opts.title.trim()} #${opts.dateKey.trim()}`

  const statParts: string[] = []
  if (opts.maxScore !== undefined && Number.isFinite(opts.maxScore)) {
    statParts.push(`${opts.score}/${opts.maxScore}`)
  } else if (opts.scoreUnit) {
    statParts.push(`${opts.score} ${opts.scoreUnit}`)
  } else {
    statParts.push(String(opts.score))
  }

  if (opts.durationMs !== undefined && Number.isFinite(opts.durationMs) && opts.durationMs >= 0) {
    statParts.push(`${(opts.durationMs / 1000).toFixed(1)}s`)
  }

  const tiles = opts.results.map((r) => mapResultToEmoji(r, theme))
  const gridLines: string[] = []
  if (tiles.length > 0) {
    const cols = opts.columns && opts.columns > 0 ? Math.floor(opts.columns) : 0
    if (cols > 0) {
      for (let i = 0; i < tiles.length; i += cols) {
        gridLines.push(tiles.slice(i, i + cols).join(''))
      }
    } else {
      gridLines.push(tiles.join(''))
    }
  }

  const lines = [header, statParts.join(' · '), ...gridLines]
  const trimmedUrl = opts.url?.trim()
  if (trimmedUrl) {
    lines.push(trimmedUrl)
  }

  return lines.join('\n')
}
