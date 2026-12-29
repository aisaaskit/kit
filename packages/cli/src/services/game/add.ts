import { GameEngineSchema, GameOrientationSchema, type GameCatalog, type GameEngine, type GameOrientation, type GameRegistryEntry } from '@aisaaskit/game-sdk'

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
    const cocosOrientation =
      orientation === 'portrait'
        ? { landscapeLeft: false, landscapeRight: false, portrait: true, upsideDown: false }
        : orientation === 'landscape'
          ? { landscapeLeft: true, landscapeRight: true, portrait: false, upsideDown: false }
          : { landscapeLeft: true, landscapeRight: true, portrait: true, upsideDown: false }
    files[`games/${input.slug}/package.json`] = `${JSON.stringify(
      {
        name: input.slug,
        version: '1.0.0',
        private: true,
        creator: { version: '3.8.5' },
      },
      null,
      2,
    )}\n`
    files[`games/${input.slug}/build-configs/web-mobile.json`] = JSON.stringify(
      {
        name: input.slug,
        platform: 'web-mobile',
        buildPath: 'project://build',
        outputName: 'web-mobile',
        packages: { 'web-mobile': { orientation: orientation === 'responsive' ? 'auto' : orientation, ...cocosOrientation } },
      },
      null,
      2,
    )
    files[`games/${input.slug}/build-configs/wechatgame.json`] = JSON.stringify(
      { platform: 'wechatgame', packages: { wechatgame: { appid: 'touristappid', orientation: orientation === 'landscape' ? 'landscape' : 'portrait' } } },
      null,
      2,
    )
    files[`games/${input.slug}/build-configs/bytedance.json`] = JSON.stringify(
      { platform: 'bytedance-mini-game', packages: { 'bytedance-mini-game': { appid: 'testappId', orientation: orientation === 'landscape' ? 'landscape' : 'portrait' } } },
      null,
      2,
    )
  } else {
    const safeTitleHtml = escapeXml(title)
    const canvasW = orientation === 'portrait' ? 540 : 960
    const canvasH = orientation === 'portrait' ? 810 : 640
    const aspectCss = orientation === 'portrait' ? '2/3' : '3/2'
    const maxWidthCss = orientation === 'portrait' ? '540px' : '960px'
    files[`games/${input.slug}/index.html`] = [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '  <meta charset="utf-8">',
      '  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">',
      `  <title>${safeTitleHtml}</title>`,
      '  <style>',
      '    html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0f172a;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;}',
      '    .play-stage{position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;flex-direction:column;}',
      `    #game-canvas{display:block;max-width:100%;max-height:100%;width:min(100vw,${maxWidthCss});height:auto;aspect-ratio:${aspectCss};border-radius:12px;touch-action:none;cursor:pointer;}`,
      '    .pause-overlay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,0.72);}',
      '    .pause-overlay[hidden]{display:none;}',
      '    #resume-btn{padding:12px 28px;font-size:16px;font-weight:700;border:0;border-radius:999px;background:#38bdf8;color:#0f172a;cursor:pointer;}',
      '  </style>',
      '</head>',
      '<body>',
      `  <main class="play-stage" data-game-ready="false" data-game-paused="false" data-audio-muted="false" data-engine="${engine}">`,
      `    <canvas id="game-canvas" width="${canvasW}" height="${canvasH}" aria-label="${safeTitleHtml}"></canvas>`,
      '    <div class="pause-overlay" id="pause-overlay" hidden>',
      '      <button id="resume-btn" type="button" hidden>Resume</button>',
      '    </div>',
      '  </main>',
      '  <div id="dev-host-bar" data-site-shell="dev-host-bar" style="position:fixed;bottom:8px;right:8px;display:none;gap:6px;align-items:center;padding:6px 10px;border-radius:8px;background:rgba(30,41,59,0.92);font-size:12px;z-index:20;">',
      '    <span>Host:</span>',
      '    <select id="dev-host-select" aria-label="Simulated host">',
      '      <option value="web">web</option>',
      '      <option value="playgama">playgama</option>',
      '      <option value="poki">poki</option>',
      '      <option value="wx">wx</option>',
      '    </select>',
      '  </div>',
      '  <script type="module" src="./main.js"></script>',
      '</body>',
      '</html>',
      '',
    ].join('\n')

    files[`games/${input.slug}/main.js`] = [
      `// ${title} (${engine}) playable starter wired for GameBridge, walkthrough & playtest`,
      `export const GAME_SLUG = '${input.slug}'`,
      `export const GAME_ENGINE = '${engine}'`,
      '',
      'const canvas = document.getElementById("game-canvas")',
      'const ctx = canvas ? canvas.getContext("2d") : null',
      'const stage = document.querySelector(".play-stage")',
      'const pauseOverlay = document.getElementById("pause-overlay")',
      'const resumeBtn = document.getElementById("resume-btn")',
      'const devHostBar = document.getElementById("dev-host-bar")',
      'const devHostSelect = document.getElementById("dev-host-select")',
      '',
      'const memoryStore = new Map()',
      'const state = {',
      '  slug: GAME_SLUG,',
      '  ready: false,',
      '  paused: false,',
      '  audioMuted: false,',
      '  host: "web",',
      '  moves: 0,',
      '  score: 0,',
      '  player: { x: 2, y: 2 },',
      '  target: { x: 5, y: 3 },',
      '}',
      'window.__AISAAS_GAME_STATE__ = state',
      '',
      'const COLS = 8',
      'const ROWS = 5',
      '',
      'function syncStateAttributes() {',
      '  if (!stage) return',
      '  stage.setAttribute("data-game-ready", String(state.ready))',
      '  stage.setAttribute("data-game-paused", String(state.paused))',
      '  stage.setAttribute("data-audio-muted", String(state.audioMuted))',
      '  if (pauseOverlay) pauseOverlay.hidden = !state.paused',
      '  if (resumeBtn) resumeBtn.hidden = !state.paused',
      '}',
      '',
      'function setPaused(paused) {',
      '  state.paused = paused',
      '  state.audioMuted = paused',
      '  syncStateAttributes()',
      '  render()',
      '}',
      '',
      'function stepMove(dx, dy) {',
      '  if (state.paused) return',
      '  state.player.x = Math.max(0, Math.min(COLS - 1, state.player.x + dx))',
      '  state.player.y = Math.max(0, Math.min(ROWS - 1, state.player.y + dy))',
      '  state.moves += 1',
      '  if (state.player.x === state.target.x && state.player.y === state.target.y) {',
      '    state.score += 100',
      '    state.target = {',
      '      x: (state.target.x + 3) % COLS,',
      '      y: (state.target.y + 2) % ROWS,',
      '    }',
      '  } else {',
      '    state.score += 10',
      '  }',
      '  memoryStore.set("score", String(state.score))',
      '  render()',
      '}',
      '',
      'function render() {',
      '  if (!canvas || !ctx) return',
      '  const w = canvas.width',
      '  const h = canvas.height',
      '  ctx.fillStyle = "#0f172a"',
      '  ctx.fillRect(0, 0, w, h)',
      '',
      '  const padX = 80',
      '  const padY = 110',
      '  const cellW = (w - padX * 2) / COLS',
      '  const cellH = (h - padY - 50) / ROWS',
      '',
      '  ctx.fillStyle = "#f8fafc"',
      '  ctx.font = "700 28px system-ui, -apple-system, sans-serif"',
      `  ctx.fillText(${JSON.stringify(title)}, padX, 54)`,
      '  ctx.fillStyle = "#94a3b8"',
      '  ctx.font = "500 18px system-ui, -apple-system, sans-serif"',
      '  ctx.fillText(`Moves: ${state.moves}   Score: ${state.score}   Host: ${state.host}`, padX, 86)',
      '',
      '  for (let r = 0; r < ROWS; r++) {',
      '    for (let c = 0; c < COLS; c++) {',
      '      const x = padX + c * cellW',
      '      const y = padY + r * cellH',
      '      ctx.fillStyle = (r + c) % 2 === 0 ? "#1e293b" : "#172554"',
      '      ctx.fillRect(x + 4, y + 4, cellW - 8, cellH - 8)',
      '      if (c === state.target.x && r === state.target.y) {',
      '        ctx.fillStyle = "#f59e0b"',
      '        ctx.beginPath()',
      '        ctx.arc(x + cellW / 2, y + cellH / 2, Math.min(cellW, cellH) * 0.28, 0, Math.PI * 2)',
      '        ctx.fill()',
      '      }',
      '      if (c === state.player.x && r === state.player.y) {',
      '        ctx.fillStyle = "#38bdf8"',
      '        ctx.fillRect(x + 14, y + 14, cellW - 28, cellH - 28)',
      '      }',
      '    }',
      '  }',
      '}',
      '',
      'window.addEventListener("keydown", (e) => {',
      '  if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(e.key) || ["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.code)) {',
      '    e.preventDefault()',
      '  }',
      '  if (e.code === "ArrowRight") stepMove(1, 0)',
      '  else if (e.code === "ArrowLeft") stepMove(-1, 0)',
      '  else if (e.code === "ArrowDown") stepMove(0, 1)',
      '  else if (e.code === "ArrowUp") stepMove(0, -1)',
      '  else if (e.code === "Space") stepMove(1, 0)',
      '}, { passive: false })',
      '',
      'canvas?.addEventListener("pointerdown", (e) => {',
      '  if (state.paused || !canvas) return',
      '  const rect = canvas.getBoundingClientRect()',
      '  const rx = (e.clientX - rect.left) / Math.max(1, rect.width)',
      '  const ry = (e.clientY - rect.top) / Math.max(1, rect.height)',
      '  stepMove(rx >= 0.5 ? 1 : -1, ry >= 0.5 ? 1 : -1)',
      '})',
      '',
      'window.addEventListener("blur", () => setPaused(true))',
      'document.addEventListener("visibilitychange", () => {',
      '  if (document.hidden) setPaused(true)',
      '})',
      'resumeBtn?.addEventListener("click", () => setPaused(false))',
      '',
      'if (devHostBar && (location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.search.includes("debug_host=1"))) {',
      '  devHostBar.style.display = "flex"',
      '  devHostSelect?.addEventListener("change", (e) => {',
      '    state.host = e.target.value',
      '    render()',
      '  })',
      '}',
      '',
      'state.ready = true',
      'syncStateAttributes()',
      'render()',
      'let lastTs = performance.now()',
      'requestAnimationFrame(function loop(now) {',
      '  const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000))',
      '  lastTs = now',
      '  state.dt = dt',
      '  if (!state.paused) render()',
      '  requestAnimationFrame(loop)',
      '})',
      '',
    ].join('\n')

    files[`games/${input.slug}/playtest.json`] = `${JSON.stringify(
      {
        schema_version: 1,
        steps: [
          { action: 'click', rx: 0.65, ry: 0.55 },
          { action: 'wait', ms: 60 },
          { action: 'press', key: 'ArrowRight' },
          { action: 'wait', ms: 60 },
          { action: 'assertState', name: 'moves_incremented', stateKey: 'moves', min: 2 },
          { action: 'assertState', name: 'score_positive', stateKey: 'score', min: 10 },
        ],
      },
      null,
      2,
    )}\n`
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
