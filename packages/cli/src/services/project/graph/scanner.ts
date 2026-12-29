import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path'
import {
  APP_GRAPH_SCHEMA,
  AppGraphSchema,
  GraphDiffSchema,
  projectApiPath,
  type AppGraph,
  type GraphBreakingChange,
  type GraphEdge,
  type GraphNode,
  type GraphDiff,
  type TargetEnv,
} from '@aisaaskit/contracts'
import {
  attachIdempotentRequestHeaders,
  DEFAULT_WRITE_RETRY_DELAYS_MS,
  isRetryableHttp5xxResponse,
  readSavedProductionControlPlaneCredentials,
  resolveWriteRetryDelaysMs,
} from '../../../core/console-client.js'
import { CLI_VERSION } from '../../../core/constants.js'
import { extractCleanConsoleMessage } from '../../../core/console-client.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../../core/context-store.js'
import { getGitHeadSha } from '../../../core/git.js'
import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../../../core/project-paths.js'
import { parseJsonc, parseYaml } from '../../../core/yaml.js'
import { resolveControlPlaneCredentials } from '../../../core/console-client.js'


export function toPosixRel(rootDir: string, filePath: string): string {
  return relative(rootDir, filePath).split('\\').join(posix.sep)
}

export function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  const entries = readdirSync(dir).sort()
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.git' || entry === '.astro') {
      continue
    }
    const full = join(dir, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      walkFiles(full, exts, out)
    } else if (exts.has(extname(entry))) {
      out.push(full)
    }
  }
  return out
}

export function lineOfIndex(content: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++
  }
  return line
}

export function detectGitCommit(dir: string): string | undefined {
  return getGitHeadSha(dir) ?? undefined
}

export function extractProjectId(projectDir: string): { projectId: string; channels: string[] } {
  const channels: string[] = []
  const configPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    const content = readFileSync(configPath, 'utf8')
    const idMatch = /(?:projectId|project_id|id|slug|name)\s*:\s*['"]([a-zA-Z0-9._-]+)['"]/.exec(content)
    const chMatch = /channels\s*:\s*\[([^\]]*)\]/.exec(content)
    if (chMatch) {
      for (const m of chMatch[1].matchAll(/['"]([a-zA-Z0-9._-]+)['"]/g)) {
        channels.push(m[1])
      }
    }
    if (idMatch) {
      return { projectId: idMatch[1], channels }
    }
  }

  const profilePath = resolve(projectDir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    if (typeof profile.project_id === 'string' && profile.project_id.trim()) {
      return { projectId: profile.project_id.trim(), channels }
    }
    if (typeof profile.name === 'string' && profile.name.trim()) {
      return { projectId: profile.name.trim(), channels }
    }
  }

  return { projectId: basename(resolve(projectDir)) || 'aisaas-app', channels }
}

/**
 * Parses `events: { event_name: { ... } }` blocks from `shared/tracking.ts`
 * tracking brace depth so nested `properties: z.object({ ... })` keys are not misread.
 */
export function parseTrackingEventsFromSource(
  content: string,
  relFile: string,
): Array<{ name: string; line: number; source: string; passive: boolean; destinations: string[] }> {
  const results: Array<{
    name: string
    line: number
    source: string
    passive: boolean
    destinations: string[]
  }> = []

  const eventsKeyMatch = /\bevents\s*:\s*\{/.exec(content)
  if (!eventsKeyMatch) {
    return parseWorkerStyleTrackingEvents(content)
  }

  const openBraceIdx = eventsKeyMatch.index + eventsKeyMatch[0].length - 1
  let depth = 0
  let i = openBraceIdx
  let inStr: string | null = null
  let inLineComment = false
  let inBlockComment = false

  // Find direct children keys at depth === 1
  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]

    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      i++
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 2
        continue
      }
      i++
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === inStr) inStr = null
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      i++
      continue
    }

    if (ch === '{') {
      depth++
      i++
      continue
    }
    if (ch === '}') {
      depth--
      if (depth === 0) break
      i++
      continue
    }

    if (depth === 1) {
      // Try matching an event key: `identifier: {` or `'identifier': {`
      const slice = content.slice(i)
      const keyMatch = /^(?:['"]([a-zA-Z0-9_.-]+)['"]|([a-zA-Z_][a-zA-Z0-9_]*))\s*:\s*\{/.exec(slice)
      if (keyMatch) {
        const eventName = keyMatch[1] ?? keyMatch[2]
        const keyStart = i
        const bodyOpen = i + keyMatch[0].length - 1
        // Walk to matching closing brace of this event block (skipping strings and comments)
        let innerDepth = 0
        let j = bodyOpen
        let innerStr: string | null = null
        let innerLineComment = false
        let innerBlockComment = false
        while (j < content.length) {
          const c = content[j]
          const nextC = content[j + 1]
          if (innerLineComment) {
            if (c === '\n') innerLineComment = false
            j++
            continue
          }
          if (innerBlockComment) {
            if (c === '*' && nextC === '/') {
              innerBlockComment = false
              j += 2
              continue
            }
            j++
            continue
          }
          if (innerStr) {
            if (c === '\\') {
              j += 2
              continue
            }
            if (c === innerStr) innerStr = null
            j++
            continue
          }
          if (c === '/' && nextC === '/') {
            innerLineComment = true
            j += 2
            continue
          }
          if (c === '/' && nextC === '*') {
            innerBlockComment = true
            j += 2
            continue
          }
          if (c === '"' || c === "'" || c === '`') {
            innerStr = c
            j++
            continue
          }
          if (c === '{') innerDepth++
          else if (c === '}') {
            innerDepth--
            if (innerDepth === 0) break
          }
          j++
        }
        const body = content.slice(bodyOpen, j + 1)
        const srcMatch = /\bsource\s*:\s*['"](client|server|both)['"]/.exec(body)
        const passiveMatch = /\bpassive\s*:\s*(true|false)/.exec(body)
        const destMatch = /\bdestinations\s*:\s*\[([^\]]*)\]/.exec(body)
        const destinations: string[] = []
        if (destMatch) {
          for (const dm of destMatch[1].matchAll(/['"]([^'"]+)['"]/g)) {
            destinations.push(dm[1])
          }
        }
        results.push({
          name: eventName,
          line: lineOfIndex(content, keyStart),
          source: srcMatch?.[1] ?? 'both',
          passive: passiveMatch ? passiveMatch[1] === 'true' : false,
          destinations,
        })
        i = j + 1
        continue
      }
    }
    i++
  }

  void relFile
  return results
}

export function parseWorkerStyleTrackingEvents(
  content: string,
): Array<{ name: string; line: number; source: string; passive: boolean; destinations: string[] }> {
  const results: Array<{
    name: string
    line: number
    source: string
    passive: boolean
    destinations: string[]
  }> = []
  const seen = new Set<string>()
  const pushEvent = (name: string, index: number, source: string) => {
    const cleaned = name.trim()
    if (!cleaned || !/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(cleaned) || seen.has(cleaned)) return
    seen.add(cleaned)
    results.push({
      name: cleaned,
      line: lineOfIndex(content, index),
      source,
      passive: false,
      destinations: ['first_party'],
    })
  }

  // Pattern 1: ALLOWED_EVENTS = new Set([...]) (or similar *EVENTS = new Set([...]) / [...] as const)
  const setRe =
    /\b(?:ALLOWED_EVENTS|[A-Z0-9_]*EVENTS)\s*(?::[^=]+)?=\s*(?:new\s+Set(?:<[^>]+>)?\s*\(\s*\[([\s\S]*?)\]\s*\)|\[([\s\S]*?)\](?:\s+as\s+const)?)/g
  for (const m of content.matchAll(setRe)) {
    const block = m[1] ?? m[2] ?? ''
    const blockStart = (m.index ?? 0) + m[0].indexOf(block)
    for (const item of block.matchAll(/['"]([a-zA-Z][a-zA-Z0-9_.-]*)['"]/g)) {
      pushEvent(item[1], blockStart + (item.index ?? 0), 'both')
    }
  }

  // Pattern 2: recordServerEvent(..., { eventName: "..." }) or eventName: "..."
  const serverEventRe = /\beventName\s*:\s*['"]([a-zA-Z][a-zA-Z0-9_.-]*)['"]/g
  for (const m of content.matchAll(serverEventRe)) {
    pushEvent(m[1], m.index ?? 0, 'server')
  }

  return results
}

export function mergeHttpMethods(
  existingHttp: string | undefined,
  incomingMethod: string,
  routePath: string,
): string {
  const methods = new Set<string>()
  const addMethods = (raw: string) => {
    for (const part of raw.split('|')) {
      const cleaned = part.trim().toUpperCase()
      if (cleaned) methods.add(cleaned)
    }
  }
  if (existingHttp) {
    const spaceIdx = existingHttp.indexOf(' ')
    addMethods(spaceIdx >= 0 ? existingHttp.slice(0, spaceIdx) : existingHttp)
  }
  addMethods(incomingMethod)
  if (methods.size > 1 && methods.has('ANY')) {
    methods.delete('ANY')
  }
  const merged = Array.from(methods).sort().join('|') || 'ANY'
  return `${merged} ${routePath}`
}

export const MANAGED_COMMERCE_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  { method: 'GET', path: '/api/auth/status' },
  { method: 'POST', path: '/api/auth/logout' },
  { method: 'GET', path: '/api/auth/google' },
  { method: 'GET', path: '/api/auth/google/callback' },
  { method: 'GET', path: '/api/account/me' },
  { method: 'PATCH', path: '/api/account/profile' },
  { method: 'GET', path: '/api/billing/config' },
  { method: 'POST', path: '/api/billing/checkout' },
  { method: 'GET', path: '/api/billing/pay' },
  { method: 'POST', path: '/api/billing/webhook' },
  { method: 'POST', path: '/api/billing/sandbox-activate' },
  { method: 'POST', path: '/api/billing/sandbox-refund' },
]

export function extractBalancedObjectBlock(content: string, openBraceIdx: number): string {
  if (content[openBraceIdx] !== '{') return ''
  let depth = 0
  let i = openBraceIdx
  let str: string | null = null
  let inLineComment = false
  let inBlockComment = false
  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      i++
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 2
        continue
      }
      i++
      continue
    }
    if (str) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === str) str = null
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      str = ch
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return content.slice(openBraceIdx, i + 1)
    }
    i++
  }
  return content.slice(openBraceIdx)
}

export function detectManagedCommerceSource(
  scannedServerFiles: ReadonlyArray<{ rel: string; content: string }>,
): { file: string; line: number } | null {
  let importSite: { file: string; line: number; stripped: string } | null = null
  const registerFnAliases = new Set<string>(['registerCommerce'])

  const kitCommerceImportRe =
    /\bimport\s+(?!type\s)([\s\S]*?)\s+from\s*['"]@aisaaskit\/kit\/commerce['"]/g

  for (const sf of scannedServerFiles) {
    const stripped = stripJsCommentsPreservingLines(sf.content)
    for (const m of stripped.matchAll(kitCommerceImportRe)) {
      const clause = m[1] ?? ''
      if (!importSite) {
        importSite = {
          file: sf.rel,
          line: lineOfIndex(stripped, m.index ?? 0),
          stripped,
        }
      }
      for (const aliasMatch of clause.matchAll(/\bregisterCommerce\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
        if (aliasMatch[1]) registerFnAliases.add(aliasMatch[1])
      }
    }
  }

  if (!importSite) return null

  const aliasPattern = Array.from(registerFnAliases)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const registerCallRe = new RegExp(`(?:\\b(?:${aliasPattern})\\s*\\(|\\.\\s*register\\s*\\()`)

  const directMatch = registerCallRe.exec(importSite.stripped)
  if (directMatch) {
    return {
      file: importSite.file,
      line: lineOfIndex(importSite.stripped, directMatch.index),
    }
  }

  for (const sf of scannedServerFiles) {
    const stripped = stripJsCommentsPreservingLines(sf.content)
    const callMatch = registerCallRe.exec(stripped)
    if (callMatch) {
      return {
        file: sf.rel,
        line: lineOfIndex(stripped, callMatch.index),
      }
    }
  }

  return null
}


const PAGE_DEPENDENCY_EXTENSIONS = ['.astro', '.ts', '.tsx', '.js', '.mjs', '.jsx'] as const

export interface ExtractedSpaRoute {
  route: string
  componentFile: string | null
  line: number
}

function normalizeSpaRoutePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('*')) return null
  let route = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  if (route.length > 1) {
    route = route.replace(/\/+$/, '') || '/'
  }
  return route
}

export function loadActiveGamesCatalog(
  root: string,
): Array<{ slug: string; solverSlug?: string }> {
  const candidates = [
    resolve(root, 'content', 'games.json'),
    resolve(root, 'web', 'content', 'games.json'),
  ]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        games?: Array<{
          slug?: unknown
          solverSlug?: unknown
          archived?: unknown
        }>
      }
      if (!Array.isArray(parsed?.games)) continue
      return parsed.games
        .filter(
          (g) =>
            g &&
            typeof g === 'object' &&
            !g.archived &&
            typeof g.slug === 'string' &&
            g.slug.trim().length > 0,
        )
        .map((g) => ({
          slug: String(g.slug).trim(),
          ...(typeof g.solverSlug === 'string' && g.solverSlug.trim().length > 0
            ? { solverSlug: g.solverSlug.trim() }
            : {}),
        }))
    } catch {
      continue
    }
  }
  return []
}

export function extractSpaRoutesFromAppFile(
  root: string,
  pagesDir: string,
  readCachedFile: (filePath: string) => string,
): { appFile: string; routes: ExtractedSpaRoute[] } | null {
  const appCandidates = [
    resolve(pagesDir, '..', 'App.tsx'),
    resolve(pagesDir, '..', 'App.jsx'),
  ]
  const appFile = appCandidates.find((p) => existsSync(p))
  if (!appFile) return null

  const appContent = readCachedFile(appFile)
  const stripped = stripJsCommentsPreservingLines(appContent)

  // Map component names -> absolute page file paths
  const componentToPageFile = new Map<string, string>()
  for (const pf of walkFiles(pagesDir, new Set(['.tsx', '.ts', '.jsx', '.js']))) {
    const stem = basename(pf, extname(pf))
    if (!componentToPageFile.has(stem)) {
      componentToPageFile.set(stem, pf)
    }
  }

  // Also parse imports in App.tsx (handles renamed or non-pages imports)
  const importRe =
    /\bimport\s+(?!type\s)([\s\S]*?)\s+from\s*['"]([^'"\r\n]+)['"]/g
  for (const m of stripped.matchAll(importRe)) {
    const clause = m[1] ?? ''
    const spec = m[2] ?? ''
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue
    const resolvedTarget = probeModuleFile(resolve(dirname(appFile), spec))
    if (!resolvedTarget) continue

    const namedMatch = /\{([\s\S]*?)\}/.exec(clause)
    if (namedMatch) {
      for (const item of namedMatch[1]!.split(',')) {
        const cleaned = item.replace(/\btype\s+/, '').trim()
        if (!cleaned) continue
        const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned)
        const localName = asMatch ? asMatch[2]! : cleaned
        if (/^[A-Z]/.test(localName)) {
          componentToPageFile.set(localName, resolvedTarget)
        }
      }
    }
    const defaultPart = clause.replace(/\{[\s\S]*?\}/, '').replace(/,/g, '').trim()
    if (/^[A-Z][A-Za-z0-9_$]*$/.test(defaultPart)) {
      componentToPageFile.set(defaultPart, resolvedTarget)
    }
  }

  interface RawSpaRoute {
    route: string
    componentName?: string
    line: number
    isDynamic: boolean
  }

  const rawRoutes: RawSpaRoute[] = []
  let sawExplicitRouter = false

  // Pattern A: React Router `<Route path="..." element={<Page />} />` or `<Route index ... />`
  const routeTagRe = /<Route\b([\s\S]*?)\/?>/g
  for (const m of stripped.matchAll(routeTagRe)) {
    const attrs = m[1] ?? ''
    const line = lineOfIndex(stripped, m.index ?? 0)
    const pathMatch = /\bpath\s*=\s*(?:['"]([^'"]+)['"]|\{\s*['"]([^'"]+)['"]\s*\})/.exec(attrs)
    const rawPath = pathMatch?.[1] ?? pathMatch?.[2]
    const isIndex = /\bindex(?:\s*=\s*\{\s*true\s*\})?(?=[\s/>]|$)/.test(attrs)
    const componentName =
      /\belement\s*=\s*\{[\s\S]*?<([A-Z][A-Za-z0-9_]*)\b/.exec(attrs)?.[1] ??
      /\b(?:Component|component)\s*=\s*\{\s*([A-Z][A-Za-z0-9_]*)\s*\}/.exec(attrs)?.[1]

    if (rawPath !== undefined) {
      sawExplicitRouter = true
      const normalized = normalizeSpaRoutePath(rawPath)
      if (!normalized) continue // skip catch-all `*`
      rawRoutes.push({
        route: normalized,
        componentName,
        line,
        isDynamic: normalized.includes(':'),
      })
    } else if (isIndex) {
      sawExplicitRouter = true
      rawRoutes.push({
        route: '/',
        componentName,
        line,
        isDynamic: false,
      })
    }
  }

  // Pattern B: `switch (pathname) { case '/pricing': return <PricingPage /> ... default: return <HomePage /> }`
  const caseRe = /\bcase\s+['"](\/[^'"]*)['"]\s*:/g
  let foundSwitchCase = false
  for (const m of stripped.matchAll(caseRe)) {
    foundSwitchCase = true
    sawExplicitRouter = true
    const normalized = normalizeSpaRoutePath(m[1] ?? '')
    if (!normalized) continue
    const startAfterCase = (m.index ?? 0) + m[0].length
    const lookahead = stripped.slice(startAfterCase, startAfterCase + 360)
    const nextBranch = lookahead.search(/\b(?:case\s+['"]|default\s*:)/)
    const branchBody = nextBranch >= 0 ? lookahead.slice(0, nextBranch) : lookahead
    const componentName = /<([A-Z][A-Za-z0-9_]*)\b/.exec(branchBody)?.[1]
    rawRoutes.push({
      route: normalized,
      componentName,
      line: lineOfIndex(stripped, m.index ?? 0),
      isDynamic: normalized.includes(':'),
    })
  }
  if (foundSwitchCase && !rawRoutes.some((r) => r.route === '/')) {
    const defaultMatch = /\bdefault\s*:([\s\S]{0,200})/.exec(stripped)
    if (defaultMatch) {
      const comp = /<([A-Z][A-Za-z0-9_]*)\b/.exec(defaultMatch[1] ?? '')?.[1]
      if (comp && !/notfound|error/i.test(comp)) {
        rawRoutes.push({
          route: '/',
          componentName: comp,
          line: lineOfIndex(stripped, defaultMatch.index),
          isDynamic: false,
        })
      }
    }
  }

  // Pattern C: `if (pathname === '/...') page = <Comp />`
  const pathEqRe =
    /\b(?:pathname|path|clean|currentPath|route)\s*===?\s*['"](\/[^'"]*)['"]/g
  for (const m of stripped.matchAll(pathEqRe)) {
    sawExplicitRouter = true
    const normalized = normalizeSpaRoutePath(m[1] ?? '')
    if (!normalized) continue
    const startAfter = (m.index ?? 0) + m[0].length
    const lookahead = stripped.slice(startAfter, startAfter + 260)
    const nextBranch = lookahead.search(/\belse\s+if\b|\belse\b/)
    const branchBody = nextBranch >= 0 ? lookahead.slice(0, nextBranch) : lookahead
    const componentName = /<([A-Z][A-Za-z0-9_]*)\b/.exec(branchBody)?.[1]
    rawRoutes.push({
      route: normalized,
      componentName,
      line: lineOfIndex(stripped, m.index ?? 0),
      isDynamic: normalized.includes(':'),
    })
  }

  // Pattern D: Regex matchers on `pathname` (e.g. `const playMatch = /^\/games\/([^/]+)\/play$/.exec(pathname)`)
  const regexMatcherRe =
    /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\/\^((?:\\\/|\[[^\]]*\]|[^/\n])+?)\$\/\s*\.exec\s*\(\s*(?:pathname|path|clean)\s*\)/g
  for (const m of stripped.matchAll(regexMatcherRe)) {
    sawExplicitRouter = true
    const varName = m[1]!
    const rawPattern = (m[2] ?? '').replace(/\\\//g, '/')
    const templateRoute = normalizeSpaRoutePath(rawPattern.replace(/\([^)]+\)/g, ':slug'))
    if (!templateRoute) continue
    const usageRe = new RegExp(
      `\\bif\\s*\\(\\s*${escapeRegExp(varName)}\\s*\\)[^;\\n]{0,240}?<([A-Z][A-Za-z0-9_]*)\\b`,
    )
    const componentName = usageRe.exec(stripped)?.[1]
    rawRoutes.push({
      route: templateRoute,
      componentName,
      line: lineOfIndex(stripped, m.index ?? 0),
      isDynamic: templateRoute.includes(':'),
    })
  }

  if (!sawExplicitRouter) return null

  const activeGames = loadActiveGamesCatalog(root)
  const resolved: ExtractedSpaRoute[] = []
  const seenRoutes = new Set<string>()
  const pushResolved = (route: string, componentName: string | undefined, line: number) => {
    if (seenRoutes.has(route)) return
    seenRoutes.add(route)
    const componentFile = componentName ? (componentToPageFile.get(componentName) ?? null) : null
    resolved.push({ route, componentFile, line })
  }

  for (const item of rawRoutes) {
    if (!item.isDynamic) {
      pushResolved(item.route, item.componentName, item.line)
      continue
    }

    if (activeGames.length === 0) continue

    if (/^\/games\/:[^/]+\/play$/i.test(item.route)) {
      for (const g of activeGames) {
        pushResolved(`/games/${g.slug}/play`, item.componentName, item.line)
      }
    } else if (/^\/games\/:[^/]+$/i.test(item.route)) {
      for (const g of activeGames) {
        pushResolved(`/games/${g.slug}`, item.componentName, item.line)
      }
    } else if (/^\/tools\/:[^/]+$/i.test(item.route)) {
      for (const g of activeGames) {
        if (g.solverSlug) {
          pushResolved(`/tools/${g.solverSlug}`, item.componentName, item.line)
        }
      }
    }
    // Unexpanded `:param` routes are intentionally skipped so static crawl does not 404 on literal `:param`
  }

  return { appFile, routes: resolved }
}
const TS_REWRITE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.mjs', '.jsx', '.astro'] as const
const TRAVERSABLE_DEPENDENCY_EXTS = new Set([
  '.astro',
  '.ts',
  '.tsx',
  '.mts',
  '.js',
  '.mjs',
  '.jsx',
  '.cjs',
  '.html',
])
const MAX_PAGE_DEPENDENCY_DEPTH = 6

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isInsideNodeModules(filePath: string): boolean {
  return filePath.split(sep).includes('node_modules')
}

function probeModuleFile(basePath: string): string | null {
  if (isInsideNodeModules(basePath)) return null
  const ext = extname(basePath).toLowerCase()
  if (TRAVERSABLE_DEPENDENCY_EXTS.has(ext) && isRegularFile(basePath)) {
    return basePath
  }

  if (ext === '.js' || ext === '.mjs' || ext === '.jsx') {
    const stem = basePath.slice(0, -ext.length)
    for (const candidateExt of TS_REWRITE_EXTENSIONS) {
      const candidate = `${stem}${candidateExt}`
      if (isRegularFile(candidate)) return candidate
    }
  }

  for (const candidateExt of PAGE_DEPENDENCY_EXTENSIONS) {
    const candidate = `${basePath}${candidateExt}`
    if (isRegularFile(candidate)) return candidate
  }

  for (const candidateExt of PAGE_DEPENDENCY_EXTENSIONS) {
    const candidate = join(basePath, `index${candidateExt}`)
    if (isRegularFile(candidate)) return candidate
  }

  return null
}

function resolvePageDependencyTarget(
  fromFile: string,
  specifier: string,
  kind: 'import' | 'script',
  publicDirs: string[],
  aliasDirs: string[],
  sourceRoots: string[],
): string | null {
  const clean = specifier.split(/[?#]/)[0]?.trim()
  if (!clean) return null
  if (/^(?:https?:|data:|javascript:|mailto:|tel:|\/\/)/i.test(clean)) return null
  if (clean.includes('${') || clean.includes('{')) return null

  if (clean.startsWith('./') || clean.startsWith('../')) {
    return probeModuleFile(resolve(dirname(fromFile), clean))
  }

  if (clean.startsWith('/')) {
    const rel = clean.replace(/^\/+/, '')
    if (!rel) return null
    for (const pubDir of publicDirs) {
      const hit = probeModuleFile(resolve(pubDir, rel))
      if (hit) return hit
    }
    if (rel.startsWith('src/') || rel.startsWith('web/')) {
      for (const srcRoot of sourceRoots) {
        const hit = probeModuleFile(resolve(srcRoot, rel))
        if (hit) return hit
      }
    }
    return null
  }

  if (clean.startsWith('@/') || clean.startsWith('~/')) {
    const rel = clean.slice(2)
    if (!rel) return null
    for (const aliasDir of aliasDirs) {
      const hit = probeModuleFile(resolve(aliasDir, rel))
      if (hit) return hit
    }
    return null
  }

  if (kind === 'script') {
    const relHit = probeModuleFile(resolve(dirname(fromFile), clean))
    if (relHit) return relHit
    for (const pubDir of publicDirs) {
      const hit = probeModuleFile(resolve(pubDir, clean))
      if (hit) return hit
    }
  }

  return null
}

function extractStaticDependencyRefs(
  content: string,
): Array<{ specifier: string; kind: 'import' | 'script' }> {
  const refs: Array<{ specifier: string; kind: 'import' | 'script' }> = []
  const seen = new Set<string>()
  const addRef = (specifier: string, kind: 'import' | 'script') => {
    const trimmed = specifier.trim()
    if (!trimmed) return
    const key = `${kind}:${trimmed}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push({ specifier: trimmed, kind })
  }

  // 1. Static ES import / re-export with `from '...'` (skip `import type` / `export type`)
  const importExportFromRe =
    /(?:^|[;\n>])\s*(?:import|export)\s+(?!type\s)(?:[A-Za-z0-9_$,*{}\s]+?)\s+from\s*['"]([^'"\r\n]+)['"]/gm
  for (const m of content.matchAll(importExportFromRe)) {
    addRef(m[1], 'import')
  }

  // 2. Side-effect ES import: `import './init.ts'`
  const sideEffectImportRe = /(?:^|[;\n>])\s*import\s*['"]([^'"\r\n]+)['"]/gm
  for (const m of content.matchAll(sideEffectImportRe)) {
    addRef(m[1], 'import')
  }

  // 3. Dynamic ES import: `import('../lib/workbench')`
  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g
  for (const m of content.matchAll(dynamicImportRe)) {
    addRef(m[1], 'import')
  }

  // 4. External script tags: `<script ... src="/js/billing-page.js" ...>`
  const scriptSrcRe = /<script\b[^>]*\bsrc\s*=\s*['"]([^'"\r\n]+)['"][^>]*>/gi
  for (const m of content.matchAll(scriptSrcRe)) {
    addRef(m[1], 'script')
  }

  return refs
}

export function collectPageDependencies(
  pageFile: string,
  opts: {
    readFile: (filePath: string) => string
    publicDirs: string[]
    aliasDirs: string[]
    sourceRoots: string[]
    componentFilesByName: Map<string, string[]>
    skipFile?: string
    maxDepth?: number
  },
): Array<{ filePath: string; content: string }> {
  const maxDepth = opts.maxDepth ?? MAX_PAGE_DEPENDENCY_DEPTH
  const visited = new Set<string>([pageFile])
  const queue: Array<{ filePath: string; depth: number }> = [{ filePath: pageFile, depth: 0 }]
  const results: Array<{ filePath: string; content: string }> = []

  while (queue.length > 0) {
    const current = queue.shift()!
    let content = ''
    try {
      content = opts.readFile(current.filePath)
    } catch {
      continue
    }
    results.push({ filePath: current.filePath, content })

    if (current.depth >= maxDepth) continue

    const enqueue = (target: string | null) => {
      if (!target || target === opts.skipFile || visited.has(target)) return
      visited.add(target)
      queue.push({ filePath: target, depth: current.depth + 1 })
    }

    const refs = extractStaticDependencyRefs(content)
    for (const ref of refs) {
      const target = resolvePageDependencyTarget(
        current.filePath,
        ref.specifier,
        ref.kind,
        opts.publicDirs,
        opts.aliasDirs,
        opts.sourceRoots,
      )
      enqueue(target)
    }

    // Fallback for auto-imported PascalCase JSX components (`<ToolWorkbench />`)
    const ext = extname(current.filePath).toLowerCase()
    if (ext === '.astro' || ext === '.tsx' || ext === '.jsx' || ext === '.html') {
      for (const tagMatch of content.matchAll(/<([A-Z][A-Za-z0-9_]*)\b/g)) {
        const compPaths = opts.componentFilesByName.get(tagMatch[1])
        if (!compPaths) continue
        for (const compPath of compPaths) {
          enqueue(compPath)
        }
      }
    }
  }

  return results
}

export function extractApiEndpointRefs(content: string): string[] {
  const refs = new Set<string>()
  const pushRef = (rawPath: string) => {
    const cleaned = rawPath
      .split(/[?#]/)[0]
      .replace(/\/+/g, '/')
      .replace(/\/+$/, '')
    if (cleaned.startsWith('/api/') && cleaned.length > '/api/'.length) {
      refs.add(cleaned)
    }
  }

  let i = 0
  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]

    // Skip HTML comments <!-- ... -->
    if (ch === '<' && content.startsWith('<!--', i)) {
      const end = content.indexOf('-->', i + 4)
      i = end >= 0 ? end + 3 : content.length
      continue
    }

    // Skip JS block comments /* ... */
    if (ch === '/' && next === '*') {
      const end = content.indexOf('*/', i + 2)
      i = end >= 0 ? end + 2 : content.length
      continue
    }

    // Skip JS line comments // ... (avoid URL schemes like https:// in unquoted text)
    if (ch === '/' && next === '/' && (i === 0 || content[i - 1] !== ':')) {
      const end = content.indexOf('\n', i + 2)
      i = end >= 0 ? end + 1 : content.length
      continue
    }

    // Single- or double-quoted string literal (single-line safe for HTML apostrophes)
    if (ch === "'" || ch === '"') {
      const quote = ch
      const start = i
      let j = i + 1
      let closed = false
      while (j < content.length) {
        const c = content[j]
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === '\n' || c === '\r') {
          break
        }
        if (c === quote) {
          closed = true
          j++
          break
        }
        j++
      }
      if (!closed) {
        i = start + 1
        continue
      }
      const raw = content.slice(start + 1, j - 1)
      if (raw.includes('/api/')) {
        const tail = content.slice(j, j + 16)
        const isConcat = /^\s*(?:\+|\.concat\s*\()/.test(tail)
        for (const pm of raw.matchAll(/\/api\/[a-zA-Z0-9_./:~%+-]*/g)) {
          const pathPart = pm[0]
          const reachesEnd = (pm.index ?? 0) + pathPart.length === raw.length
          if (reachesEnd && pathPart.endsWith('/') && isConcat) {
            pushRef(`${pathPart}:param`)
          } else {
            pushRef(pathPart)
          }
        }
      }
      i = j
      continue
    }

    // Template literal `...` with `${...}` normalized to `:param`
    if (ch === '`') {
      const start = i
      let j = i + 1
      let normalized = ''
      let closed = false

      while (j < content.length) {
        const c = content[j]
        if (c === '\\') {
          normalized += content.slice(j, j + 2)
          j += 2
          continue
        }
        if (c === '`') {
          closed = true
          j++
          break
        }
        if (c === '$' && content[j + 1] === '{') {
          const closeBrace = findMatchingDelimiter(content, j + 1, '{', '}')
          if (closeBrace < 0) {
            closed = false
            break
          }
          normalized += ':param'
          j = closeBrace + 1
          continue
        }
        normalized += c
        j++
      }

      if (!closed) {
        i = start + 1
        continue
      }

      if (normalized.includes('/api/')) {
        for (const tm of normalized.matchAll(/\/api\/[a-zA-Z0-9_./:~%+-]+/g)) {
          pushRef(tm[0])
        }
      }
      i = j
      continue
    }

    i++
  }

  return Array.from(refs)
}

export function normalizeApiRoutePath(routePath: string): string {
  return routePath.replace(/\/+/g, '/').replace(/\/+$/, '')
}

function isDynamicRouteSegment(segment: string): boolean {
  return (
    segment.startsWith(':') ||
    segment === '*' ||
    (segment.startsWith('[') && segment.endsWith(']'))
  )
}

export function matchActionRoutes(
  candidatePath: string,
  actionRouteToId: Map<string, string>,
): string[] {
  const normalizedCandidate = normalizeApiRoutePath(candidatePath)
  if (!normalizedCandidate.startsWith('/api/')) return []

  // 1. Exact route match wins
  for (const [routePath, actionId] of actionRouteToId.entries()) {
    if (normalizeApiRoutePath(routePath) === normalizedCandidate) {
      return [actionId]
    }
  }

  // 2. Parameterized / wildcard route match (e.g. `/api/archive/:param` -> `/api/archive/:id`)
  const candSegs = normalizedCandidate.split('/').filter(Boolean)
  const paramMatches: string[] = []
  for (const [routePath, actionId] of actionRouteToId.entries()) {
    const routeSegs = normalizeApiRoutePath(routePath).split('/').filter(Boolean)
    if (!routeSegs.some((seg) => isDynamicRouteSegment(seg))) continue

    if (routeSegs[routeSegs.length - 1] === '*') {
      const prefix = routeSegs.slice(0, -1)
      if (
        candSegs.length >= prefix.length &&
        prefix.every((seg, idx) => isDynamicRouteSegment(seg) || seg === candSegs[idx])
      ) {
        paramMatches.push(actionId)
      }
      continue
    }

    if (
      routeSegs.length === candSegs.length &&
      routeSegs.every((seg, idx) => isDynamicRouteSegment(seg) || seg === candSegs[idx])
    ) {
      paramMatches.push(actionId)
    }
  }
  if (paramMatches.length > 0) return paramMatches

  // 3. Dynamic suffix prefix fallback: if client path has dynamic `:param` (e.g. `/api/archive/${id}`),
  //    match a registered route equal to the static prefix before the first dynamic segment (`/api/archive`).
  const firstDynIdx = candSegs.findIndex((seg) => isDynamicRouteSegment(seg))
  if (firstDynIdx >= 2) {
    const staticPrefix = '/' + candSegs.slice(0, firstDynIdx).join('/')
    for (const [routePath, actionId] of actionRouteToId.entries()) {
      if (normalizeApiRoutePath(routePath) === staticPrefix) {
        return [actionId]
      }
    }
  }

  return []
}

const REGEX_PRECEDING_CHARS = new Set([
  '=',
  '(',
  ',',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  ';',
  '{',
  '}',
  '~',
  '^',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
])

function skipRegexLiteral(content: string, startIdx: number): number {
  let i = startIdx + 1
  let inCharClass = false
  while (i < content.length) {
    const c = content[i]
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === '\n') return startIdx + 1
    if (c === '[') inCharClass = true
    else if (c === ']') inCharClass = false
    else if (c === '/' && !inCharClass) return i + 1
    i++
  }
  return startIdx + 1
}

function findMatchingDelimiter(
  content: string,
  openIdx: number,
  openChar: '(' | '{' | '[',
  closeChar: ')' | '}' | ']',
): number {
  if (openIdx < 0 || openIdx >= content.length || content[openIdx] !== openChar) return -1
  let depth = 0
  let i = openIdx
  let inStr: "'" | '"' | null = null
  let inLineComment = false
  let inBlockComment = false
  let inTemplate = false
  const templateBraceStack: number[] = []
  let lastNonWsChar = ''

  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]

    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      i++
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 2
        continue
      }
      i++
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === inStr) {
        inStr = null
        lastNonWsChar = ch
      }
      i++
      continue
    }
    if (inTemplate) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') {
        inTemplate = false
        lastNonWsChar = ch
        i++
        continue
      }
      if (ch === '$' && next === '{') {
        inTemplate = false
        templateBraceStack.push(0)
        lastNonWsChar = '{'
        i += 2
        continue
      }
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 2
      continue
    }
    if (ch === '/' && REGEX_PRECEDING_CHARS.has(lastNonWsChar)) {
      const afterRegex = skipRegexLiteral(content, i)
      if (afterRegex > i + 1) {
        i = afterRegex
        lastNonWsChar = '/'
        continue
      }
    }
    if (ch === "'" || ch === '"') {
      inStr = ch
      i++
      continue
    }
    if (ch === '`') {
      inTemplate = true
      i++
      continue
    }

    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1] += 1
      } else if (ch === '}') {
        const top = templateBraceStack[templateBraceStack.length - 1]
        if (top === 0) {
          templateBraceStack.pop()
          inTemplate = true
          i++
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] = top - 1
      }
    }

    if (ch === openChar) {
      depth++
    } else if (ch === closeChar) {
      depth--
      if (depth === 0) return i
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      lastNonWsChar = ch
    }
    i++
  }
  return -1
}

function findPropertyExpressionEnd(content: string, startIdx: number): number {
  let parenDepth = 0
  let braceDepth = 0
  let bracketDepth = 0
  let i = startIdx
  let inStr: "'" | '"' | null = null
  let inLineComment = false
  let inBlockComment = false
  let inTemplate = false
  const templateBraceStack: number[] = []

  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      i++
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 2
        continue
      }
      i++
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === inStr) inStr = null
      i++
      continue
    }
    if (inTemplate) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') {
        inTemplate = false
        i++
        continue
      }
      if (ch === '$' && next === '{') {
        inTemplate = false
        templateBraceStack.push(0)
        i += 2
        continue
      }
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      inStr = ch
      i++
      continue
    }
    if (ch === '`') {
      inTemplate = true
      i++
      continue
    }
    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1] += 1
      } else if (ch === '}') {
        const top = templateBraceStack[templateBraceStack.length - 1]
        if (top === 0) {
          templateBraceStack.pop()
          inTemplate = true
          i++
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] = top - 1
      }
    }

    if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (ch === ',' || ch === '}' || ch === ';') return i
    }
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '{') braceDepth++
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    i++
  }
  return content.length
}

const JS_RESERVED_IDENTIFIERS = new Set([
  'async',
  'await',
  'return',
  'new',
  'void',
  'typeof',
  'true',
  'false',
  'null',
  'undefined',
  'if',
  'else',
  'for',
  'while',
  'switch',
  'try',
  'catch',
  'throw',
  'const',
  'let',
  'var',
  'function',
])

function findLocalFunctionBody(content: string, fnName: string): string | null {
  if (!fnName || JS_RESERVED_IDENTIFIERS.has(fnName)) return null
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  // 1) function fnName(...) { ... }
  const fnDeclRe = new RegExp(`(?:^|[^\\w$])(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`, 'm')
  const fnMatch = fnDeclRe.exec(content)
  if (fnMatch) {
    const parenOpen = content.indexOf('(', fnMatch.index + fnMatch[0].length - 1)
    const parenClose = findMatchingDelimiter(content, parenOpen, '(', ')')
    if (parenClose >= 0) {
      const braceOpen = content.indexOf('{', parenClose + 1)
      if (braceOpen >= 0) {
        const braceClose = findMatchingDelimiter(content, braceOpen, '{', '}')
        if (braceClose >= 0) {
          return content.slice(braceOpen, braceClose + 1)
        }
      }
    }
  }

  // 2) const fnName = (async)? (...) => { ... }
  const arrowDeclRe = new RegExp(
    `(?:^|[^\\w$])(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::[^=\\n]+)?=\\s*(?:async\\s+)?(?:\\([^)]*\\)|[a-zA-Z_$][a-zA-Z0-9_$]*)\\s*=>\\s*\\{`,
    'm',
  )
  const arrowMatch = arrowDeclRe.exec(content)
  if (arrowMatch) {
    const braceOpen = arrowMatch.index + arrowMatch[0].length - 1
    const braceClose = findMatchingDelimiter(content, braceOpen, '{', '}')
    if (braceClose >= 0) {
      return content.slice(braceOpen, braceClose + 1)
    }
  }

  return null
}

export function extractRouteHandlerScope(
  content: string,
  matchIndex: number,
  mode: 'call' | 'property' | 'object',
  nextRouteIndex?: number,
): string {
  const fallbackEnd = nextRouteIndex ?? content.length
  let scope = ''

  if (mode === 'call') {
    const openParen = content.indexOf('(', matchIndex)
    const closeParen = openParen >= 0 ? findMatchingDelimiter(content, openParen, '(', ')') : -1
    scope = closeParen >= 0 ? content.slice(matchIndex, closeParen + 1) : content.slice(matchIndex, fallbackEnd)
  } else if (mode === 'object') {
    const closeBrace = findMatchingDelimiter(content, matchIndex, '{', '}')
    scope = closeBrace >= 0 ? content.slice(matchIndex, closeBrace + 1) : content.slice(matchIndex, fallbackEnd)
  } else {
    const colonIdx = content.indexOf(':', matchIndex)
    const endIdx = colonIdx >= 0 ? findPropertyExpressionEnd(content, colonIdx + 1) : fallbackEnd
    scope = content.slice(matchIndex, endIdx)
  }

  // Also include 1-hop same-file helper function body when the route delegates directly
  // (e.g. `app.post('/api/events', handleCollectEvents)` or `app.post('/api/auth/register', (c) => access(c, true))`).
  const helperCandidates = new Set<string>()
  const trailingArgMatch = /,\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\)\s*$/.exec(scope)
  if (trailingArgMatch?.[1]) helperCandidates.add(trailingArgMatch[1])
  const arrowDelegateMatch = /=>\s*(?:await\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/.exec(scope)
  if (arrowDelegateMatch?.[1]) helperCandidates.add(arrowDelegateMatch[1])
  if (mode === 'property') {
    const propIdentMatch = /:\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*$/.exec(scope)
    if (propIdentMatch?.[1]) helperCandidates.add(propIdentMatch[1])
  }
  if (mode === 'object') {
    const handlerPropMatch = /\bhandler\s*:\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\b/.exec(scope)
    if (handlerPropMatch?.[1]) helperCandidates.add(handlerPropMatch[1])
  }

  if (helperCandidates.size === 0) return scope
  const chunks = [scope]
  for (const fnName of helperCandidates) {
    const body = findLocalFunctionBody(content, fnName)
    if (body) chunks.push(body)
  }
  return chunks.join('\n')
}

