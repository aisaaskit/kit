import { GameEngineSchema, GameOrientationSchema, type GameCatalog, type GameEngine, type GameOrientation, type GameRegistryEntry } from './types.js'

export interface AddGameInput {
  slug: string
  engine: GameEngine
  title?: string
  orientation?: GameOrientation
  withSolver?: boolean
  existingCatalog?: GameCatalog
}

export interface AddGameResult {
  slug: string
  engine: GameEngine
  entry: GameRegistryEntry
  files: Record<string, string>
  updatedCatalog: GameCatalog
}

function toDisplayTitle(slug: string): string {
  return slug
    .split('-')
    .map((part) => (part.length > 0 ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ')
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function renderStarterCoverSvg(slug: string, title: string, engine: GameEngine): string {
  const safeTitle = escapeXml(title)
  const safeSlug = escapeXml(slug)
  const safeEngine = escapeXml(engine.toUpperCase())
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360" role="img" aria-label="' + safeTitle + ' cover art">',
    '  <defs>',
    '    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
    '      <stop offset="0%" stop-color="#0f172a"/>',
    '      <stop offset="55%" stop-color="#1e293b"/>',
    '      <stop offset="100%" stop-color="#312e81"/>',
    '    </linearGradient>',
    '  </defs>',
    '  <rect width="640" height="360" rx="20" fill="url(#bg)"/>',
    '  <g stroke="#38bdf8" stroke-opacity="0.16" stroke-width="1">',
    '    <rect x="40" y="36" width="560" height="288" rx="14" fill="none"/>',
    '    <line x1="180" y1="36" x2="180" y2="324"/>',
    '    <line x1="320" y1="36" x2="320" y2="324"/>',
    '    <line x1="460" y1="36" x2="460" y2="324"/>',
    '    <line x1="40" y1="132" x2="600" y2="132"/>',
    '    <line x1="40" y1="228" x2="600" y2="228"/>',
    '  </g>',
    '  <rect x="48" y="48" width="96" height="28" rx="14" fill="#38bdf8" fill-opacity="0.18"/>',
    `  <text x="96" y="67" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="13" font-weight="700" fill="#7dd3fc">${safeEngine}</text>`,
    `  <text x="320" y="182" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="40" font-weight="800" fill="#f8fafc">${safeTitle}</text>`,
    `  <text x="320" y="218" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,monospace" font-size="15" fill="#94a3b8">/games/${safeSlug}/</text>`,
    '</svg>',
    '',
  ].join('\n')
}

function normalizeSitemapUrlKey(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

export interface SyncSitemapResult {
  xml: string
  addedUrls: string[]
}

/**
 * Idempotently appends /games/<slug> and /games/<slug>/play (plus optional /tools/<solverSlug>)
 * to an existing sitemap.xml while matching the sitemap's origin and trailing-slash convention.
 */
export function syncGameSitemapXml(
  xml: string,
  slug: string,
  options: { solverSlug?: string } = {},
): SyncSitemapResult {
  const closeMatch = /<\/urlset>/i.exec(xml)
  if (!closeMatch) {
    return { xml, addedUrls: [] }
  }

  const existingLocs: string[] = []
  const locRegex = /<loc>\s*([^<]+?)\s*<\/loc>/gi
  let match: RegExpExecArray | null
  while ((match = locRegex.exec(xml)) !== null) {
    existingLocs.push(match[1].trim())
  }

  let origin = 'https://{{DOMAIN}}'
  for (const loc of existingLocs) {
    const originMatch = /^(https?:\/\/[^/<]+)/i.exec(loc)
    if (originMatch) {
      origin = originMatch[1]
      break
    }
  }

  const nonRootLocs = existingLocs.filter((loc) => {
    const withoutOrigin = loc.replace(/^https?:\/\/[^/<]+/i, '')
    return withoutOrigin.length > 1
  })
  const useTrailingSlash =
    nonRootLocs.length === 0 ? true : nonRootLocs.some((loc) => loc.endsWith('/'))
  const suffix = useTrailingSlash ? '/' : ''

  const existingKeys = new Set(existingLocs.map(normalizeSitemapUrlKey))
  const candidates = [
    `${origin}/games/${slug}${suffix}`,
    `${origin}/games/${slug}/play${suffix}`,
    ...(options.solverSlug ? [`${origin}/tools/${options.solverSlug}${suffix}`] : []),
  ]

  const addedUrls = candidates.filter((url) => !existingKeys.has(normalizeSitemapUrlKey(url)))
  if (addedUrls.length === 0) {
    return { xml, addedUrls: [] }
  }

  const indentMatch = /^([ \t]*)<url>/m.exec(xml)
  const indent = indentMatch ? indentMatch[1] : '  '
  const newEntries = addedUrls.map((url) => `${indent}<url><loc>${escapeXml(url)}</loc></url>`).join('\n')

  const insertIndex = closeMatch.index
  const before = xml.slice(0, insertIndex)
  const after = xml.slice(insertIndex)
  const needsLeadingNewline = before.length > 0 && !before.endsWith('\n')
  const updated = `${before}${needsLeadingNewline ? '\n' : ''}${newEntries}\n${after}`
  return { xml: updated, addedUrls }
}

/**
 * Scaffolds a new game entry and updates the single games.json catalog
 * while wiring bidirectional Play Next links so the new game is never an orphan island.
 */
export function scaffoldGame(input: AddGameInput): AddGameResult {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.slug)) {
    throw new Error(`Invalid game slug "${input.slug}"`)
  }
  const engine = GameEngineSchema.parse(input.engine)
  const orientation = GameOrientationSchema.parse(input.orientation ?? 'responsive')
  const title = input.title?.trim() || toDisplayTitle(input.slug)

  const baseCatalog: GameCatalog = input.existingCatalog ?? {
    schema_version: 1,
    site_name: 'AISaaS Game Portal',
    games: [],
  }

  const peers = baseCatalog.games.filter((g) => !g.archived && !g.kids && g.slug !== input.slug)
  const defaultPlayNext = peers.slice(0, 2).map((g) => g.slug)

  const entry: GameRegistryEntry = {
    slug: input.slug,
    title,
    version: '1.0.0',
    engine,
    orientation,
    featured: peers.length === 0,
    kids: false,
    archived: false,
    ...(input.withSolver ? { solverSlug: `${input.slug}-solver` } : {}),
    playNext: defaultPlayNext,
    channels: engine === 'cocos' ? ['wx', 'tt', 'xhs', 'playgama'] : ['playgama', 'itch'],
  }

  const updatedGames = baseCatalog.games
    .filter((g) => g.slug !== input.slug)
    .map((g, idx) =>
      idx === 0 && !g.playNext.includes(input.slug)
        ? { ...g, playNext: [...g.playNext, input.slug] }
        : g,
    )
  updatedGames.push(entry)

  const files: Record<string, string> = {}
  if (engine === 'cocos') {
    files[`games/${input.slug}/build-configs/wechatgame.json`] = JSON.stringify(
      { platform: 'wechatgame', packages: { wechatgame: { appid: 'touristappid' } } },
      null,
      2,
    )
    files[`games/${input.slug}/build-configs/bytedance.json`] = JSON.stringify(
      { platform: 'bytedance-mini-game', packages: { 'bytedance-mini-game': { appid: 'testappId' } } },
      null,
      2,
    )
  } else {
    files[`games/${input.slug}/index.html`] = [
      '<!doctype html>',
      '<html lang="en">',
      `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>`,
      `<body><canvas id="game-canvas" width="960" height="640" aria-label="${title}"></canvas><script type="module" src="./main.js"></script></body>`,
      '</html>',
    ].join('\n')
    files[`games/${input.slug}/main.js`] = `// ${title} (${engine}) runtime entry using GameBridge\nexport const GAME_SLUG = '${input.slug}'\n`
  }
  files[`public/covers/${input.slug}.svg`] = renderStarterCoverSvg(input.slug, title, engine)

  return {
    slug: input.slug,
    engine,
    entry,
    files,
    updatedCatalog: {
      ...baseCatalog,
      games: updatedGames,
    },
  }
}
