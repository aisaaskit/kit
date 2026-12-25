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
} from '@aisaaskit/core/contracts'
import {
  attachIdempotentRequestHeaders,
  DEFAULT_WRITE_RETRY_DELAYS_MS,
  isRetryableHttp5xxResponse,
  resolveWriteRetryDelaysMs,
} from '../core/console-client.js'
import { CLI_VERSION } from '../core/constants.js'
import { extractCleanConsoleMessage } from './version-policy.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import { getGitHeadSha } from '../core/git.js'
import { stripJsCommentsPreservingLines } from '../core/js-lexer.js'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../core/project-paths.js'
import { parseJsonc, parseYaml } from '../core/yaml.js'
import { resolveControlPlaneCredentials } from './discover.js'

function toPosixRel(rootDir: string, filePath: string): string {
  return relative(rootDir, filePath).split('\\').join(posix.sep)
}

function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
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

function lineOfIndex(content: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++
  }
  return line
}

function detectGitCommit(dir: string): string | undefined {
  return getGitHeadSha(dir) ?? undefined
}

function extractProjectId(projectDir: string): { projectId: string; channels: string[] } {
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

function parseWorkerStyleTrackingEvents(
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

function mergeHttpMethods(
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

const MANAGED_COMMERCE_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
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

function extractBalancedObjectBlock(content: string, openBraceIdx: number): string {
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

function detectManagedCommerceSource(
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

export interface CompileGraphResult {
  graph: AppGraph
  danglingFunnelEvents: Array<{ funnel_id: string; event_name: string }>
}

export function compileAppGraphWithDiagnostics(projectDir: string): CompileGraphResult {
  const root = resolve(projectDir)
  const { projectId, channels } = extractProjectId(root)
  const commitSha = detectGitCommit(root)

  const nodeMap = new Map<string, GraphNode>()
  const edgeMap = new Map<string, GraphEdge>()
  const danglingFunnelEvents: Array<{ funnel_id: string; event_name: string }> = []

  const addNode = (node: GraphNode) => {
    if (!nodeMap.has(node.id)) {
      nodeMap.set(node.id, node)
    }
  }

  const addEdge = (edge: GraphEdge) => {
    const key = `${edge.from}|${edge.kind}|${edge.to}`
    if (!edgeMap.has(key)) {
      edgeMap.set(key, edge)
    }
  }

  // 1. Tracking events from resolved tracking file (shared/tracking.ts, worker/src/analytics.ts, or aisaas.config.ts trackingFile)
  const trackingEventNames = new Set<string>()
  const resolvedTracking = resolveTrackingFilePath(root)
  let usesDeclarativeDefineTracking = false
  if (resolvedTracking) {
    const content = readFileSync(resolvedTracking.absolute, 'utf8')
    const rel = resolvedTracking.relative
    usesDeclarativeDefineTracking = /\bevents\s*:\s*\{/.test(content)
    const parsedEvents = parseTrackingEventsFromSource(content, rel)
    for (const ev of parsedEvents) {
      trackingEventNames.add(ev.name)
      addNode({
        id: `tracking_event:${ev.name}`,
        kind: 'tracking_event',
        name: ev.name,
        source: { file: rel, line: ev.line },
        meta: {
          source: ev.source,
          passive: ev.passive,
          destinations: ev.destinations,
        },
      })
    }
  }

  // For Worker SSR projects without declarative defineTracking({ events: { ... } }),
  // also discover server-emitted `eventName: "..."` literals in worker source files.
  if (!usesDeclarativeDefineTracking) {
    const workerScanDirs = [
      resolve(root, 'worker', 'src'),
      resolve(root, 'src', 'worker'),
      resolve(root, 'src', 'api'),
    ]
    const seenWorkerFiles = new Set<string>()
    for (const wDir of workerScanDirs) {
      for (const wf of walkFiles(wDir, new Set(['.ts', '.tsx', '.js', '.mjs']))) {
        if (seenWorkerFiles.has(wf) || wf === resolvedTracking?.absolute) continue
        seenWorkerFiles.add(wf)
        const content = readFileSync(wf, 'utf8')
        const rel = toPosixRel(root, wf)
        for (const ev of parseWorkerStyleTrackingEvents(content)) {
          if (trackingEventNames.has(ev.name)) continue
          trackingEventNames.add(ev.name)
          addNode({
            id: `tracking_event:${ev.name}`,
            kind: 'tracking_event',
            name: ev.name,
            source: { file: rel, line: ev.line },
            meta: {
              source: ev.source,
              passive: ev.passive,
              destinations: ev.destinations,
            },
          })
        }
      }
    }
  }

  // 2. Database tables from database/schema.ts OR SQL files (schema.sql, migrations/, worker/migrations/)
  const tableVarToName = new Map<string, string>()
  const schemaFile = resolve(root, 'database', 'schema.ts')
  if (existsSync(schemaFile)) {
    const content = readFileSync(schemaFile, 'utf8')
    const rel = toPosixRel(root, schemaFile)
    const tableRe = /(?:export\s+const\s+([a-zA-Z0-9_]+)\s*=\s*)?(?:sqliteTable|pgTable|mysqlTable)\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/g
    for (const m of content.matchAll(tableRe)) {
      const varName = m[1]
      const tableName = m[2]
      if (varName) tableVarToName.set(varName, tableName)
      tableVarToName.set(tableName, tableName)
      addNode({
        id: `table:${tableName}`,
        kind: 'table',
        name: tableName,
        source: { file: rel, line: lineOfIndex(content, m.index ?? 0) },
        meta: varName ? { export_name: varName } : {},
      })
    }
  }
  const sqlCandidateFiles: string[] = []
  for (const singleSql of [resolve(root, 'schema.sql'), resolve(root, 'worker', 'schema.sql')]) {
    if (existsSync(singleSql)) sqlCandidateFiles.push(singleSql)
  }
  for (const migDir of [
    resolve(root, 'migrations'),
    resolve(root, 'worker', 'migrations'),
    resolve(root, 'database', 'migrations'),
  ]) {
    sqlCandidateFiles.push(...walkFiles(migDir, new Set(['.sql'])))
  }
  for (const sqlFile of sqlCandidateFiles) {
    const content = readFileSync(sqlFile, 'utf8')
    const rel = toPosixRel(root, sqlFile)
    const createTableRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([a-zA-Z0-9_]+)[`"']?/gi
    for (const m of content.matchAll(createTableRe)) {
      const tableName = m[1]
      if (!tableVarToName.has(tableName)) {
        tableVarToName.set(tableName, tableName)
        addNode({
          id: `table:${tableName}`,
          kind: 'table',
          name: tableName,
          source: { file: rel, line: lineOfIndex(content, m.index ?? 0) },
          meta: { source: 'sql' },
        })
      }
    }
  }

  // 3. Actions & routes from server/, worker/src/, worker/, functions/, infra/, src/api/
  const actionRouteToId = new Map<string, string>()
  const serverDirCandidates = [
    resolve(root, 'server'),
    resolve(root, 'worker', 'src'),
    resolve(root, 'functions'),
    resolve(root, 'infra'),
    resolve(root, 'src', 'api'),
    resolve(root, 'src', 'worker'),
  ]
  const seenServerFiles = new Set<string>()
  const serverFiles: string[] = []
  for (const sDir of serverDirCandidates) {
    for (const f of walkFiles(sDir, new Set(['.ts', '.tsx', '.js', '.mjs']))) {
      if (!seenServerFiles.has(f)) {
        seenServerFiles.add(f)
        serverFiles.push(f)
      }
    }
  }
  const scannedServerFiles: Array<{ rel: string; content: string }> = []
  for (const file of serverFiles) {
    const content = readFileSync(file, 'utf8')
    const rel = toPosixRel(root, file)
    if (!rel.startsWith('server/jobs/')) {
      scannedServerFiles.push({ rel, content })
    }

    // Jobs in server/jobs/
    if (rel.startsWith('server/jobs/')) {
      const jobName = basename(file, extname(file))
      const jobId = `job:${jobName}`
      addNode({
        id: jobId,
        kind: 'job',
        name: jobName,
        source: { file: rel, line: 1 },
        meta: {},
      })
      for (const [varName, tableName] of tableVarToName.entries()) {
        if (new RegExp(`\\b${varName}\\b`).test(content)) {
          addEdge({ from: jobId, to: `table:${tableName}`, kind: 'reads', meta: {} })
        }
      }
      continue
    }

    // Cloudflare Pages Functions / src/api file-based API routes
    if (rel.startsWith('functions/api/') || rel.startsWith('src/api/') || rel.includes('/src/api/')) {
      const basePart = rel.startsWith('functions/api/')
        ? rel.slice('functions/api/'.length)
        : rel.startsWith('src/api/')
          ? rel.slice('src/api/'.length)
          : rel.slice(rel.indexOf('/src/api/') + '/src/api/'.length)
      const cleaned = basePart.replace(/\.(ts|tsx|js|mjs)$/, '').replace(/\/index$/, '')
      if (cleaned && !cleaned.startsWith('_')) {
        const routePath = `/api/${cleaned.replace(/\[([^\]]+)\]/g, ':$1')}`
        if (!actionRouteToId.has(routePath)) {
          const actionName = cleaned.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
          if (actionName) {
            const actionId = `action:${actionName}`
            actionRouteToId.set(routePath, actionId)
            addNode({
              id: actionId,
              kind: 'action',
              name: actionName,
              source: { file: rel, line: 1 },
              meta: { http: `ANY ${routePath}` },
            })
            linkActionSemantics(actionId, content, rel, tableVarToName, trackingEventNames, addNode, addEdge)
          }
        }
      }
    }

    // defineAction declarations (httpMatch strictly scoped to each defineAction({...}) call block)
    const defineActionCallRe = /\bdefineAction\s*\(\s*\{/g
    let foundExplicitAction = false
    for (const m of content.matchAll(defineActionCallRe)) {
      const openBraceIdx = (m.index ?? 0) + m[0].length - 1
      const actionBlock = extractBalancedObjectBlock(content, openBraceIdx)
      const strippedBlock = stripJsCommentsPreservingLines(actionBlock)
      const nameMatch = /\bname\s*:\s*['"]([a-zA-Z0-9_.-]+)['"]/.exec(strippedBlock)
      if (!nameMatch) continue
      foundExplicitAction = true
      const actionName = nameMatch[1]!
      const actionId = `action:${actionName}`
      const httpMatch = /\bhttp\s*:\s*['"]([A-Z]+\s+\/[^'"]+)['"]/.exec(strippedBlock)
      const routePath = httpMatch ? httpMatch[1]!.split(/\s+/)[1] : undefined
      if (routePath) actionRouteToId.set(routePath, actionId)

      addNode({
        id: actionId,
        kind: 'action',
        name: actionName,
        source: { file: rel, line: lineOfIndex(content, m.index ?? 0) },
        meta: routePath ? { http: httpMatch?.[1] } : {},
      })

      linkActionSemantics(actionId, strippedBlock, rel, tableVarToName, trackingEventNames, addNode, addEdge)
    }

    // Router HTTP registrations (app/router.get/post/put/patch/delete/all('/api/...'), .on('METHOD', '/api/...'), or explicit route tables)
    const NON_ROUTER_RECEIVER_RE =
      /\b(?:headers|searchParams|cookies|map|cache|kv|storage|r2|store|formData|params)\s*$/i

    const extractedRoutes: Array<{
      method: string
      routePath: string
      matchIndex: number
      mode: 'call' | 'property' | 'object'
    }> = []

    // 1) app.get/post/put/patch/delete/all('/api/...') & router.*
    const routerMethodRe = /\.(get|post|put|patch|delete|all)\s*\(\s*['"](\/api\/[^'"]+)['"]/g
    for (const m of content.matchAll(routerMethodRe)) {
      const idx = m.index ?? 0
      const beforeDot = content.slice(Math.max(0, idx - 32), idx)
      if (NON_ROUTER_RECEIVER_RE.test(beforeDot)) continue
      extractedRoutes.push({
        method: m[1].toUpperCase(),
        routePath: m[2],
        matchIndex: idx,
        mode: 'call',
      })
    }

    // 2) Hono/router .on('POST', '/api/...'), .on(['GET', 'POST'], '/api/...'),
    //    .on('POST', ['/api/...', ...]), or .on(['GET', 'POST'], ['/api/...', ...])
    const routerOnRe =
      /\.on\s*\(\s*(?:['"]([A-Za-z]+)['"]|\[([^\]]+)\])\s*,\s*(?:['"](\/api\/[^'"]+)['"]|\[([^\]]+)\])/g
    for (const m of content.matchAll(routerOnRe)) {
      const idx = m.index ?? 0
      const beforeDot = content.slice(Math.max(0, idx - 32), idx)
      if (NON_ROUTER_RECEIVER_RE.test(beforeDot)) continue
      const rawMethod = m[1]
        ? m[1].toUpperCase()
        : Array.from((m[2] ?? '').matchAll(/['"]([A-Za-z]+)['"]/g))
            .map((mm) => mm[1].toUpperCase())
            .join('|') || 'ANY'
      const matchedPaths: string[] = m[3]
        ? [m[3]]
        : Array.from((m[4] ?? '').matchAll(/['"](\/api\/[^'"]+)['"]/g)).map((pm) => pm[1])
      for (const routePath of matchedPaths) {
        extractedRoutes.push({
          method: rawMethod,
          routePath,
          matchIndex: idx,
          mode: 'call',
        })
      }
    }

    // 3) Explicit route table declarations: { 'POST /api/scan': handler } or { method: 'POST', path: '/api/scan' }
    const routeTableKeyRe =
      /['"](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)\s+(\/api\/[a-zA-Z0-9/_:-]+)['"]\s*:/g
    for (const m of content.matchAll(routeTableKeyRe)) {
      extractedRoutes.push({
        method: m[1].toUpperCase(),
        routePath: m[2],
        matchIndex: m.index ?? 0,
        mode: 'property',
      })
    }

    const routeTableObjMethodFirstRe =
      /\{\s*[^{}]*?\bmethod\s*:\s*['"](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)['"][^{}]*?\b(?:path|route)\s*:\s*['"](\/api\/[a-zA-Z0-9/_:-]+)['"]/g
    for (const m of content.matchAll(routeTableObjMethodFirstRe)) {
      extractedRoutes.push({
        method: m[1].toUpperCase(),
        routePath: m[2],
        matchIndex: m.index ?? 0,
        mode: 'object',
      })
    }

    const routeTableObjPathFirstRe =
      /\{\s*[^{}]*?\b(?:path|route)\s*:\s*['"](\/api\/[a-zA-Z0-9/_:-]+)['"][^{}]*?\bmethod\s*:\s*['"](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)['"]/g
    for (const m of content.matchAll(routeTableObjPathFirstRe)) {
      extractedRoutes.push({
        method: m[2].toUpperCase(),
        routePath: m[1],
        matchIndex: m.index ?? 0,
        mode: 'object',
      })
    }

    extractedRoutes.sort((a, b) => a.matchIndex - b.matchIndex)
    const sortedRouteIndices = Array.from(new Set(extractedRoutes.map((r) => r.matchIndex))).sort(
      (a, b) => a - b,
    )

    for (const route of extractedRoutes) {
      const normalizedPath = route.routePath.replace(/\/+$/, '')
      if (!normalizedPath || normalizedPath === '/api') continue
      const nextIdx = sortedRouteIndices.find((idx) => idx > route.matchIndex)
      const routeScope = extractRouteHandlerScope(content, route.matchIndex, route.mode, nextIdx)
      const baseLineOffset = lineOfIndex(content, route.matchIndex) - 1

      const existingActionId = actionRouteToId.get(normalizedPath)
      if (existingActionId) {
        const existingNode = nodeMap.get(existingActionId)
        if (existingNode) {
          const prevHttp =
            typeof existingNode.meta.http === 'string' ? existingNode.meta.http : undefined
          existingNode.meta = {
            ...existingNode.meta,
            http: mergeHttpMethods(prevHttp, route.method, normalizedPath),
          }
        }
        linkActionSemantics(
          existingActionId,
          routeScope,
          rel,
          tableVarToName,
          trackingEventNames,
          addNode,
          addEdge,
          baseLineOffset,
        )
        continue
      }

      const actionName = normalizedPath
        .replace(/^\/api\//, '')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
      if (!actionName) continue
      const actionId = `action:${actionName}`
      actionRouteToId.set(normalizedPath, actionId)
      if (!foundExplicitAction || !nodeMap.has(actionId)) {
        addNode({
          id: actionId,
          kind: 'action',
          name: actionName,
          source: { file: rel, line: lineOfIndex(content, route.matchIndex) },
          meta: { http: mergeHttpMethods(undefined, route.method, normalizedPath) },
        })
        linkActionSemantics(
          actionId,
          routeScope,
          rel,
          tableVarToName,
          trackingEventNames,
          addNode,
          addEdge,
          baseLineOffset,
        )
      }
    }
  }

  // 3b. Synthesize managed @aisaaskit/kit/commerce routes when imported & registered in server/
  const managedCommerceSource = detectManagedCommerceSource(scannedServerFiles)
  if (managedCommerceSource) {
    for (const route of MANAGED_COMMERCE_ROUTES) {
      const normalizedPath = normalizeApiRoutePath(route.path)
      if (actionRouteToId.has(normalizedPath)) continue
      const actionName = normalizedPath
        .replace(/^\/api\//, '')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
      if (!actionName) continue
      const actionId = `action:${actionName}`
      actionRouteToId.set(normalizedPath, actionId)
      if (!nodeMap.has(actionId)) {
        addNode({
          id: actionId,
          kind: 'action',
          name: actionName,
          source: managedCommerceSource,
          meta: { http: mergeHttpMethods(undefined, route.method, normalizedPath) },
        })
      }
    }
  }

  // 4. Pages from all candidate page dirs + sitemap.xml supplement
  const pageDirCandidates = [
    resolve(root, 'web', 'src', 'pages'),
    resolve(root, 'site', 'src', 'pages'),
    resolve(root, 'site', 'pages'),
    resolve(root, 'src', 'pages'),
    resolve(root, 'content', 'pages'),
    resolve(root, 'worker', 'public', 'pages'),
  ]
  const activePageDirs = pageDirCandidates.filter((d) => existsSync(d))
  if (activePageDirs.length === 0) activePageDirs.push(resolve(root, 'src', 'pages'))

  const fileContentCache = new Map<string, string>()
  const readCachedFile = (filePath: string): string => {
    const cached = fileContentCache.get(filePath)
    if (cached !== undefined) return cached
    const text = readFileSync(filePath, 'utf8')
    fileContentCache.set(filePath, text)
    return text
  }

  for (const pagesDir of activePageDirs) {
    // Map PascalCase component basenames -> absolute paths for this page tree (JSX fallback)
    const componentFilesByName = new Map<string, string[]>()
    const componentsDir = resolve(pagesDir, '..', 'components')
    for (const compFile of walkFiles(componentsDir, new Set(['.astro', '.tsx', '.ts', '.jsx', '.js']))) {
      const name = basename(compFile, extname(compFile))
      const list = componentFilesByName.get(name) ?? []
      list.push(compFile)
      componentFilesByName.set(name, list)
    }

    const publicDirs = Array.from(
      new Set([
        resolve(root, 'public'),
        resolve(root, 'web', 'public'),
        resolve(pagesDir, '..', '..', 'public'),
        resolve(root, 'worker', 'public'),
        resolve(root, 'site', 'public'),
      ]),
    )
    const aliasDirs = Array.from(
      new Set([
        resolve(pagesDir, '..'),
        resolve(root, 'web', 'src'),
        resolve(root, 'src'),
      ]),
    )
    const sourceRoots = Array.from(
      new Set([
        resolve(pagesDir, '..', '..'),
        resolve(root, 'web'),
        root,
      ]),
    )

    const spaRoutes = extractSpaRoutesFromAppFile(root, pagesDir, readCachedFile)
    if (spaRoutes) {
      const registerSpaRoute = (entry: ExtractedSpaRoute) => {
        const entryFile = entry.componentFile ?? spaRoutes.appFile
        const content = readCachedFile(entryFile)
        const rel = toPosixRel(root, entryFile)
        const strippedPageContent = stripJsCommentsPreservingLines(content)
        const noindex =
          /<meta\b[^>]*name\s*=\s*['"]robots['"][^>]*content\s*=\s*['"][^'"]*noindex/i.test(
            strippedPageContent,
          ) ||
          /\bnoindex\s*(?::\s*true|=\s*\{?\s*true\b)/i.test(strippedPageContent) ||
          /x-robots-tag['"]?\s*[:=]\s*['"][^'"]*noindex/i.test(strippedPageContent)
        const pageId = `page:${entry.route}`
        addNode({
          id: pageId,
          kind: 'page',
          name: entry.route,
          source: { file: rel, line: entry.componentFile ? 1 : entry.line },
          meta: { noindex },
        })

        const traversedFiles = collectPageDependencies(entryFile, {
          readFile: readCachedFile,
          publicDirs,
          aliasDirs,
          sourceRoots,
          componentFilesByName,
          skipFile: resolvedTracking?.absolute,
        })

        for (const dep of traversedFiles) {
          const apiRefs = extractApiEndpointRefs(dep.content)
          for (const apiRef of apiRefs) {
            for (const actionId of matchActionRoutes(apiRef, actionRouteToId)) {
              addEdge({ from: pageId, to: actionId, kind: 'page_calls', meta: {} })
            }
          }
        }

        const combinedContent = traversedFiles.map((d) => d.content).join('\n')
        for (const evName of trackingEventNames) {
          const escapedEv = escapeRegExp(evName)
          const evRe = new RegExp(
            `(?:data-track\\s*=\\s*['"]${escapedEv}['"]|\\b(?:tracker\\s*\\.\\s*track|trackEvent|track|emit|aisaasTrack)\\s*\\(\\s*['"\`]${escapedEv}['"\`]|['"]${escapedEv}['"])`,
          )
          if (evRe.test(combinedContent)) {
            addEdge({ from: pageId, to: `tracking_event:${evName}`, kind: 'emits', meta: {} })
          }
        }

        for (const dep of traversedFiles) {
          const depRel = toPosixRel(root, dep.filePath)
          for (const adMatch of dep.content.matchAll(/data-ad-slot\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
            const slotName = adMatch[1]
            const slotId = `ad_slot:${slotName}`
            addNode({
              id: slotId,
              kind: 'ad_slot',
              name: slotName,
              source: { file: depRel, line: lineOfIndex(dep.content, adMatch.index ?? 0) },
              meta: {},
            })
            addEdge({ from: pageId, to: slotId, kind: 'renders_ad', meta: {} })
          }
        }
      }

      for (const entry of spaRoutes.routes) {
        registerSpaRoute(entry)
      }
    }

    // When App.tsx owns SPA routing, skip naive React component (*.tsx) filename inference
    // so phantom routes like /legal or /game-guide are never invented, while still discovering
    // file-based Astro/endpoint routes (.astro, .ts, .js, .html) if present alongside App.tsx.
    const pageFileExts = spaRoutes
      ? new Set(['.astro', '.ts', '.js', '.html'])
      : new Set(['.astro', '.tsx', '.ts', '.js', '.html'])
    const pageFiles = walkFiles(pagesDir, pageFileExts)
    for (const file of pageFiles) {
      const content = readCachedFile(file)
      const rel = toPosixRel(root, file)
      const relFromPages = toPosixRel(pagesDir, file).replace(/\.(astro|tsx|ts|js|html)$/, '')
      let route = '/' + relFromPages
      const pageComponentMatch = /^\/([A-Z][a-zA-Z0-9]*)Page$/.exec(route)
      if (pageComponentMatch) {
        const stem = pageComponentMatch[1]!
          .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
          .toLowerCase()
        route = stem === 'home' || stem === 'index' ? '/' : `/${stem}`
      } else if (route === '/index' || route === '/home') {
        route = '/'
      } else if (route.endsWith('/index')) {
        route = route.slice(0, -'/index'.length)
      }

      const strippedPageContent = stripJsCommentsPreservingLines(content)
      const noindex =
        /<meta\b[^>]*name\s*=\s*['"]robots['"][^>]*content\s*=\s*['"][^'"]*noindex/i.test(
          strippedPageContent,
        ) ||
        /\bnoindex\s*(?::\s*true|=\s*\{?\s*true\b)/i.test(strippedPageContent) ||
        /x-robots-tag['"]?\s*[:=]\s*['"][^'"]*noindex/i.test(strippedPageContent)
      const pageId = `page:${route}`
      addNode({
        id: pageId,
        kind: 'page',
        name: route,
        source: { file: rel, line: 1 },
        meta: { noindex },
      })

      // Bounded recursive static dependency traversal from page -> components -> modules -> public scripts
      const traversedFiles = collectPageDependencies(file, {
        readFile: readCachedFile,
        publicDirs,
        aliasDirs,
        sourceRoots,
        componentFilesByName,
        skipFile: resolvedTracking?.absolute,
      })

      // page_calls -> action (deduplicated via addEdge)
      for (const dep of traversedFiles) {
        const apiRefs = extractApiEndpointRefs(dep.content)
        for (const apiRef of apiRefs) {
          for (const actionId of matchActionRoutes(apiRef, actionRouteToId)) {
            addEdge({ from: pageId, to: actionId, kind: 'page_calls', meta: {} })
          }
        }
      }

      // emits -> tracking_event
      const combinedContent = traversedFiles.map((d) => d.content).join('\n')
      for (const evName of trackingEventNames) {
        const escapedEv = escapeRegExp(evName)
        const evRe = new RegExp(
          `(?:data-track\\s*=\\s*['"]${escapedEv}['"]|\\b(?:tracker\\s*\\.\\s*track|trackEvent|track|emit|aisaasTrack)\\s*\\(\\s*['"\`]${escapedEv}['"\`]|['"]${escapedEv}['"])`,
        )
        if (evRe.test(combinedContent)) {
          addEdge({ from: pageId, to: `tracking_event:${evName}`, kind: 'emits', meta: {} })
        }
      }

      // renders_ad -> ad_slot
      for (const dep of traversedFiles) {
        const depRel = toPosixRel(root, dep.filePath)
        for (const adMatch of dep.content.matchAll(/data-ad-slot\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
          const slotName = adMatch[1]
          const slotId = `ad_slot:${slotName}`
          addNode({
            id: slotId,
            kind: 'ad_slot',
            name: slotName,
            source: { file: depRel, line: lineOfIndex(dep.content, adMatch.index ?? 0) },
            meta: {},
          })
          addEdge({ from: pageId, to: slotId, kind: 'renders_ad', meta: {} })
        }
      }
    }
  }

  // Supplement pages discovered from sitemap.xml (for dynamically generated / static-built sites)
  const sitemapCandidates = [
    resolve(root, 'public', 'sitemap.xml'),
    resolve(root, 'site', 'sitemap.xml'),
    resolve(root, 'worker', 'public', 'sitemap.xml'),
    resolve(root, 'dist', 'sitemap.xml'),
  ]
  const sitemapFile = sitemapCandidates.find((p) => existsSync(p))
  if (sitemapFile) {
    const xml = readFileSync(sitemapFile, 'utf8')
    const rel = toPosixRel(root, sitemapFile)
    let addedFromSitemap = 0
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      if (addedFromSitemap >= 200) break
      try {
        const u = new URL(m[1])
        let route = u.pathname.replace(/\/+$/, '') || '/'
        if (!route.startsWith('/')) route = '/' + route
        const pageId = `page:${route}`
        if (!nodeMap.has(pageId)) {
          addNode({
            id: pageId,
            kind: 'page',
            name: route,
            source: { file: rel, line: lineOfIndex(xml, m.index ?? 0) },
            meta: { noindex: false, discovered_via: 'sitemap' },
          })
          addedFromSitemap += 1
        }
      } catch {
        // skip invalid loc
      }
    }
  }

  // 5. Funnels from .aisaas/profile.yaml
  const profilePath = resolve(root, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    const rawProfile = readFileSync(profilePath, 'utf8')
    const rel = toPosixRel(root, profilePath)
    const profile = parseYaml(rawProfile)
    const funnelsList: Array<{ id: string; events: string[] }> = []

    if (Array.isArray(profile.funnels)) {
      for (const f of profile.funnels) {
        if (f && typeof f === 'object') {
          const obj = f as Record<string, unknown>
          const id = String(obj.id ?? obj.name ?? 'primary')
          const rawEvents = Array.isArray(obj.events)
            ? obj.events
            : Array.isArray(obj.steps)
              ? obj.steps
              : []
          funnelsList.push({
            id,
            events: rawEvents.map((e) => String(e)),
          })
        }
      }
    } else if (profile.funnel && typeof profile.funnel === 'object') {
      const obj = profile.funnel as Record<string, unknown>
      const id = String(obj.id ?? obj.name ?? 'primary')
      const rawEvents = Array.isArray(obj.events)
        ? obj.events
        : Array.isArray(obj.steps)
          ? obj.steps
          : []
      funnelsList.push({ id, events: rawEvents.map((e) => String(e)) })
    }

    for (const fn of funnelsList) {
      const funnelId = `funnel:${fn.id}`
      const idx = rawProfile.indexOf(fn.id)
      addNode({
        id: funnelId,
        kind: 'funnel',
        name: fn.id,
        source: { file: rel, line: idx >= 0 ? lineOfIndex(rawProfile, idx) : 1 },
        meta: { declared_events: fn.events },
      })

      for (const evName of fn.events) {
        if (trackingEventNames.has(evName)) {
          addEdge({
            from: `tracking_event:${evName}`,
            to: funnelId,
            kind: 'feeds_funnel',
            meta: {},
          })
        } else {
          danglingFunnelEvents.push({ funnel_id: fn.id, event_name: evName })
        }
      }
    }
  }

  // 6. Channels from aisaas.config.ts
  for (const ch of channels) {
    const channelId = `channel:${ch}`
    addNode({
      id: channelId,
      kind: 'channel',
      name: ch,
      source: { file: 'aisaas.config.ts', line: 1 },
      meta: {},
    })
    if (nodeMap.has('page:/')) {
      addEdge({ from: 'page:/', to: channelId, kind: 'distributes_to', meta: {} })
    }
  }

  // Deterministic ordering
  const nodes = Array.from(nodeMap.values()).sort((a, b) => a.id.localeCompare(b.id))
  const edges = Array.from(edgeMap.values()).sort((a, b) => {
    const fc = a.from.localeCompare(b.from)
    if (fc !== 0) return fc
    const kc = a.kind.localeCompare(b.kind)
    if (kc !== 0) return kc
    return a.to.localeCompare(b.to)
  })

  const digest = createHash('sha256')
    .update(JSON.stringify({ project_id: projectId, nodes, edges }))
    .digest('hex')

  const graph = AppGraphSchema.parse({
    schema: APP_GRAPH_SCHEMA,
    project_id: projectId,
    ...(commitSha ? { commit_sha: commitSha } : {}),
    graph_digest: digest,
    nodes,
    edges,
  })

  return { graph, danglingFunnelEvents }
}

const PAGE_DEPENDENCY_EXTENSIONS = ['.astro', '.ts', '.tsx', '.js', '.mjs', '.jsx'] as const

interface ExtractedSpaRoute {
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

function loadActiveGamesCatalog(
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

function extractSpaRoutesFromAppFile(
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

function escapeRegExp(value: string): string {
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

function collectPageDependencies(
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

function extractApiEndpointRefs(content: string): string[] {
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

function normalizeApiRoutePath(routePath: string): string {
  return routePath.replace(/\/+/g, '/').replace(/\/+$/, '')
}

function isDynamicRouteSegment(segment: string): boolean {
  return (
    segment.startsWith(':') ||
    segment === '*' ||
    (segment.startsWith('[') && segment.endsWith(']'))
  )
}

function matchActionRoutes(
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

function extractRouteHandlerScope(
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

export function unwrapAppGraphPayload(raw: unknown): unknown {
  let current: unknown = raw
  for (let depth = 0; depth < 3; depth++) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) break
    const obj = current as Record<string, unknown>
    if (Array.isArray(obj.nodes) && Array.isArray(obj.edges) && typeof obj.project_id === 'string') {
      return obj
    }
    if (obj.graph && typeof obj.graph === 'object' && !Array.isArray(obj.graph)) {
      current = obj.graph
      continue
    }
    if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      current = obj.data
      continue
    }
    break
  }
  return current
}

export function parseAppGraphJson(raw: unknown): AppGraph {
  return AppGraphSchema.parse(unwrapAppGraphPayload(raw))
}

function linkActionSemantics(
  actionId: string,
  content: string,
  rel: string,
  tableVarToName: Map<string, string>,
  trackingEventNames: Set<string>,
  addNode: (n: GraphNode) => void,
  addEdge: (e: GraphEdge) => void,
  lineOffset = 0,
): void {
  const cleanContent = stripJsCommentsPreservingLines(content)

  // Tables reads/writes
  for (const [varName, tableName] of tableVarToName.entries()) {
    const writeRe = new RegExp(
      `(?:insert|update|delete)\\s*\\(\\s*${varName}\\b|(?:INSERT(?:\\s+OR\\s+(?:REPLACE|IGNORE))?\\s+INTO|UPDATE|DELETE\\s+FROM|REPLACE\\s+INTO)\\s+[\`"']?${tableName}\\b`,
      'i',
    )
    const readRe = new RegExp(
      `(?:from)\\s*\\(\\s*${varName}\\b|(?:FROM|JOIN)\\s+[\`"']?${tableName}\\b`,
      'i',
    )
    if (writeRe.test(cleanContent)) {
      addEdge({ from: actionId, to: `table:${tableName}`, kind: 'writes', meta: {} })
    }
    if (readRe.test(cleanContent)) {
      addEdge({ from: actionId, to: `table:${tableName}`, kind: 'reads', meta: {} })
    }
  }

  // Emitted tracking events
  for (const evName of trackingEventNames) {
    if (cleanContent.includes(`'${evName}'`) || cleanContent.includes(`"${evName}"`)) {
      addEdge({ from: actionId, to: `tracking_event:${evName}`, kind: 'emits', meta: {} })
    }
  }

  // Entitlement gates (capture all gates in the action)
  for (const entMatch of cleanContent.matchAll(/feature\s*:\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
    const entName = entMatch[1]
    const entId = `entitlement:${entName}`
    addNode({
      id: entId,
      kind: 'entitlement',
      name: entName,
      source: { file: rel, line: lineOffset + lineOfIndex(cleanContent, entMatch.index ?? 0) },
      meta: {},
    })
    addEdge({ from: actionId, to: entId, kind: 'gated_by', meta: {} })
  }

  // AI model invocations (capture all models including fallbacks)
  for (const modelMatch of cleanContent.matchAll(/\bmodel\s*:\s*['"]([a-zA-Z0-9_.:/-]+)['"]/g)) {
    const modelName = modelMatch[1]
    const modelId = `model:${modelName}`
    addNode({
      id: modelId,
      kind: 'model',
      name: modelName,
      source: { file: rel, line: lineOffset + lineOfIndex(cleanContent, modelMatch.index ?? 0) },
      meta: {},
    })
    addEdge({ from: actionId, to: modelId, kind: 'invokes_model', meta: {} })
  }
}

export function compileAppGraph(projectDir: string): AppGraph {
  return compileAppGraphWithDiagnostics(projectDir).graph
}

export function queryAppGraph(graph: AppGraph, nodeId: string) {
  const node = graph.nodes.find((n) => n.id === nodeId)
  if (!node) return null

  const incomingEdges = graph.edges.filter((e) => e.to === nodeId)
  const outgoingEdges = graph.edges.filter((e) => e.from === nodeId)
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))

  const affected = new Set<string>()
  for (const e of incomingEdges) affected.add(e.from)
  for (const e of outgoingEdges) affected.add(e.to)

  return {
    node,
    incoming: incomingEdges.map((e) => ({ edge: e, node: nodeById.get(e.from) ?? null })),
    outgoing: outgoingEdges.map((e) => ({ edge: e, node: nodeById.get(e.to) ?? null })),
    affected_node_ids: Array.from(affected).sort(),
  }
}

export function diffAppGraphs(base: AppGraph, head: AppGraph): GraphDiff {
  const baseNodes = new Map(base.nodes.map((n) => [n.id, n]))
  const headNodes = new Map(head.nodes.map((n) => [n.id, n]))

  const addedNodes: GraphNode[] = []
  const removedNodes: GraphNode[] = []
  const modifiedNodes: Array<{ before: GraphNode; after: GraphNode }> = []

  for (const [id, n] of headNodes.entries()) {
    const prev = baseNodes.get(id)
    if (!prev) {
      addedNodes.push(n)
    } else if (JSON.stringify(prev.meta) !== JSON.stringify(n.meta) || prev.name !== n.name) {
      modifiedNodes.push({ before: prev, after: n })
    }
  }
  for (const [id, n] of baseNodes.entries()) {
    if (!headNodes.has(id)) {
      removedNodes.push(n)
    }
  }

  const edgeKey = (e: GraphEdge) => `${e.from}|${e.kind}|${e.to}`
  const baseEdges = new Map(base.edges.map((e) => [edgeKey(e), e]))
  const headEdges = new Map(head.edges.map((e) => [edgeKey(e), e]))

  const addedEdges: GraphEdge[] = []
  const removedEdges: GraphEdge[] = []
  for (const [k, e] of headEdges.entries()) {
    if (!baseEdges.has(k)) addedEdges.push(e)
  }
  for (const [k, e] of baseEdges.entries()) {
    if (!headEdges.has(k)) removedEdges.push(e)
  }

  const findings: GraphBreakingChange[] = []
  const affectedSet = new Set<string>()

  const markAffected = (id: string) => {
    affectedSet.add(id)
    for (const e of base.edges) {
      if (e.from === id) affectedSet.add(e.to)
      if (e.to === id) affectedSet.add(e.from)
    }
    for (const e of head.edges) {
      if (e.from === id) affectedSet.add(e.to)
      if (e.to === id) affectedSet.add(e.from)
    }
  }

  for (const n of addedNodes) markAffected(n.id)
  for (const n of removedNodes) markAffected(n.id)
  for (const m of modifiedNodes) markAffected(m.after.id)

  // Detect breaking changes per Section 3.9
  for (const removed of removedNodes) {
    if (removed.kind === 'tracking_event') {
      const fedFunnels = base.edges
        .filter((e) => e.from === removed.id && e.kind === 'feeds_funnel')
        .map((e) => e.to)
      const emitters = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'emits')
        .map((e) => e.from)

      if (fedFunnels.length > 0) {
        const affected = Array.from(new Set([removed.id, ...fedFunnels, ...emitters])).sort()
        affected.forEach((id) => affectedSet.add(id))
        findings.push({
          severity: 'breaking',
          code: 'FUNNEL_TRACKING_EVENT_REMOVED',
          node_id: removed.id,
          message: `Tracking event "${removed.name}" referenced by funnel(s) [${fedFunnels.join(', ')}] was removed.`,
          affected_node_ids: affected,
        })
      } else {
        findings.push({
          severity: 'warning',
          code: 'TRACKING_EVENT_REMOVED',
          node_id: removed.id,
          message: `Tracking event "${removed.name}" was removed.`,
          affected_node_ids: Array.from(new Set([removed.id, ...emitters])).sort(),
        })
      }
    } else if (removed.kind === 'table') {
      const users = base.edges
        .filter((e) => e.to === removed.id && (e.kind === 'reads' || e.kind === 'writes'))
        .map((e) => e.from)
      const affected = Array.from(new Set([removed.id, ...users])).sort()
      affected.forEach((id) => affectedSet.add(id))
      findings.push({
        severity: 'breaking',
        code: 'REFERENCED_TABLE_REMOVED',
        node_id: removed.id,
        message: `Database table "${removed.name}" was removed (previously used by ${users.length} action/job node(s)).`,
        affected_node_ids: affected,
      })
    } else if (removed.kind === 'action') {
      const callers = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'page_calls')
        .map((e) => e.from)
      if (callers.length > 0) {
        const affected = Array.from(new Set([removed.id, ...callers])).sort()
        affected.forEach((id) => affectedSet.add(id))
        findings.push({
          severity: 'breaking',
          code: 'REFERENCED_ACTION_REMOVED',
          node_id: removed.id,
          message: `Action "${removed.name}" called by page(s) [${callers.join(', ')}] was removed.`,
          affected_node_ids: affected,
        })
      }
    } else if (removed.kind === 'entitlement') {
      const gated = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'gated_by')
        .map((e) => e.from)
      const affected = Array.from(new Set([removed.id, ...gated])).sort()
      affected.forEach((id) => affectedSet.add(id))
      findings.push({
        severity: 'breaking',
        code: 'ENTITLEMENT_GUARD_REMOVED',
        node_id: removed.id,
        message: `Entitlement guard "${removed.name}" protecting [${gated.join(', ')}] was removed.`,
        affected_node_ids: affected,
      })
    } else if (removed.kind === 'ad_slot') {
      const pages = base.edges
        .filter((e) => e.to === removed.id && e.kind === 'renders_ad')
        .map((e) => e.from)
      if (pages.length > 0) {
        const affected = Array.from(new Set([removed.id, ...pages])).sort()
        affected.forEach((id) => affectedSet.add(id))
        findings.push({
          severity: 'breaking',
          code: 'AD_SLOT_LINK_BROKEN',
          node_id: removed.id,
          message: `Ad slot "${removed.name}" referenced by page(s) [${pages.join(', ')}] was removed.`,
          affected_node_ids: affected,
        })
      }
    }
  }

  // Also check removed gated_by or feeds_funnel edges even when node still exists
  for (const edge of removedEdges) {
    if (edge.kind === 'gated_by' && headNodes.has(edge.from)) {
      affectedSet.add(edge.from)
      affectedSet.add(edge.to)
      findings.push({
        severity: 'breaking',
        code: 'ENTITLEMENT_GUARD_REMOVED',
        node_id: edge.from,
        message: `Entitlement gate "${edge.to}" was removed from "${edge.from}".`,
        affected_node_ids: [edge.from, edge.to].sort(),
      })
    } else if (edge.kind === 'feeds_funnel' && headNodes.has(edge.to) && !removedNodes.some((n) => n.id === edge.from)) {
      affectedSet.add(edge.from)
      affectedSet.add(edge.to)
      findings.push({
        severity: 'breaking',
        code: 'FUNNEL_EDGE_BROKEN',
        node_id: edge.from,
        message: `Funnel link "${edge.from}" -> "${edge.to}" was severed.`,
        affected_node_ids: [edge.from, edge.to].sort(),
      })
    }
  }

  const hasBreaking = findings.some((f) => f.severity === 'breaking')

  return GraphDiffSchema.parse({
    base_digest: base.graph_digest,
    head_digest: head.graph_digest,
    added_nodes: addedNodes.sort((a, b) => a.id.localeCompare(b.id)),
    removed_nodes: removedNodes.sort((a, b) => a.id.localeCompare(b.id)),
    modified_nodes: modifiedNodes.sort((a, b) => a.after.id.localeCompare(b.after.id)),
    added_edges: addedEdges,
    removed_edges: removedEdges,
    affected_node_ids: Array.from(affectedSet).sort(),
    findings,
    has_breaking: hasBreaking,
  })
}

function readWranglerDashboardUrl(projectDir: string, env: TargetEnv): string | undefined {
  const resolved = resolveWranglerConfigPath(projectDir)
  if (!resolved) return undefined
  try {
    const raw = readFileSync(resolved.absolute, 'utf8')
    if (resolved.absolute.endsWith('.toml')) {
      const envSectionRe = new RegExp(`\\[env\\.${env}\\.vars\\]([\\s\\S]*?)(?=\\n\\[|$)`)
      const envSection = envSectionRe.exec(raw)?.[1]
      const envMatch = envSection?.match(/\b(?:DASHBOARD_URL|AISAAS_DASHBOARD_URL)\s*=\s*['"]([^'"]+)['"]/)?.[1]
      if (envMatch?.trim()) return envMatch.trim()
      const topSection = /\[vars\]([\s\S]*?)(?=\n\[|$)/.exec(raw)?.[1]
      const topMatch = topSection?.match(/\b(?:DASHBOARD_URL|AISAAS_DASHBOARD_URL)\s*=\s*['"]([^'"]+)['"]/)?.[1]
      return topMatch?.trim() || undefined
    }
    const parsed = parseJsonc<{
      vars?: Record<string, unknown>
      env?: Record<string, { vars?: Record<string, unknown> }>
    }>(raw)
    const envVars = parsed?.env?.[env]?.vars
    const candidate =
      envVars?.DASHBOARD_URL ??
      envVars?.AISAAS_DASHBOARD_URL ??
      parsed?.vars?.DASHBOARD_URL ??
      parsed?.vars?.AISAAS_DASHBOARD_URL
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : undefined
  } catch {
    return undefined
  }
}

export function resolveGraphDashboardConfig(opts?: {
  url?: string
  token?: string
  env?: TargetEnv
  projectDir?: string
}): { baseUrl: string; token?: string } {
  const env = opts?.env ?? 'production'
  const controlEnv: 'sandbox' | 'production' = env === 'sandbox' ? 'sandbox' : 'production'
  const creds = resolveControlPlaneCredentials(controlEnv)
  const explicitEnvUrl =
    env === 'sandbox' ? process.env.DASHBOARD_SANDBOX_URL : process.env.DASHBOARD_PROD_URL
  const wranglerFallbackUrl = opts?.projectDir ? readWranglerDashboardUrl(opts.projectDir, env) : undefined

  let rawUrl = ''
  let urlSource: 'flag' | 'env' | 'credentials' | 'wrangler' | undefined
  if (opts?.url?.trim()) {
    rawUrl = opts.url
    urlSource = 'flag'
  } else if (env === 'sandbox') {
    if (explicitEnvUrl?.trim()) {
      rawUrl = explicitEnvUrl
      urlSource = 'env'
    } else if (creds.dashboardUrl?.trim()) {
      rawUrl = creds.dashboardUrl
      urlSource = 'credentials'
    } else if (wranglerFallbackUrl?.trim()) {
      rawUrl = wranglerFallbackUrl
      urlSource = 'wrangler'
    }
  } else {
    if (creds.dashboardUrl?.trim()) {
      rawUrl = creds.dashboardUrl
      urlSource = 'credentials'
    } else if (explicitEnvUrl?.trim()) {
      rawUrl = explicitEnvUrl
      urlSource = 'env'
    } else if (wranglerFallbackUrl?.trim()) {
      rawUrl = wranglerFallbackUrl
      urlSource = 'wrangler'
    }
  }

  const baseUrl = String(rawUrl).trim().replace(/\/+$/, '')
  // SECURITY: Never attach the user's saved global Bearer token (`creds.token`) to a
  // repository-controlled URL read solely from `wrangler.jsonc` / `wrangler.toml`.
  const token =
    opts?.token ?? (urlSource === 'wrangler' ? undefined : creds.token)
  return { baseUrl, token: token?.trim() || undefined }
}

const DEFAULT_GRAPH_PUSH_RETRY_DELAYS_MS = DEFAULT_WRITE_RETRY_DELAYS_MS

function formatTransportError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = (err as Error & { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const rec = cause as { code?: unknown; message?: unknown }
    const code = typeof rec.code === 'string' ? rec.code : undefined
    const msg = typeof rec.message === 'string' ? rec.message : undefined
    if (code && msg && !err.message.includes(code)) return `${err.message} (${code}: ${msg})`
    if (code && !err.message.includes(code)) return `${err.message} (${code})`
    if (msg && msg !== err.message) return `${err.message} (${msg})`
  }
  return err.message
}

function isTransientTransportError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const parts = [err.name, err.message]
  const cause = (err as Error & { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const rec = cause as { code?: unknown; message?: unknown; name?: unknown }
    if (typeof rec.code === 'string') parts.push(rec.code)
    if (typeof rec.message === 'string') parts.push(rec.message)
    if (typeof rec.name === 'string') parts.push(rec.name)
  }
  const combined = parts.join(' ')
  return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|socket hang up|network|timed?\s*out|UND_ERR_|AbortError|TimeoutError/i.test(
    combined,
  )
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms))
}

export async function pushAppGraphToDashboard(
  graph: AppGraph,
  env: TargetEnv,
  opts?: {
    url?: string
    token?: string
    projectDir?: string
    fetchImpl?: typeof fetch
    retryDelaysMs?: readonly number[]
    allowInsecureHttp?: boolean
  },
): Promise<{
  ok: boolean
  status: number
  code?: string
  retryable?: boolean
  attempts?: number
  request_id?: string
  graph_id?: string
  graph_digest: string
  error?: string
}> {
  const { baseUrl, token } = resolveGraphDashboardConfig({
    url: opts?.url,
    token: opts?.token,
    env,
    projectDir: opts?.projectDir,
  })
  if (!baseUrl) {
    return {
      ok: false,
      status: 0,
      code: 'AUTH_REQUIRED',
      retryable: false,
      attempts: 0,
      graph_digest: graph.graph_digest,
      error:
        `AISaaS Console URL not configured (set AISAAS_CONSOLE_URL / DASHBOARD_SANDBOX_URL / DASHBOARD_PROD_URL / AISAAS_DASHBOARD_URL, or run \`aisaaskit login --env ${env}\`).`,
    }
  }
  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
    allowInsecureHttp: opts?.allowInsecureHttp,
  })
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch
  const retryDelays = resolveWriteRetryDelaysMs(opts?.retryDelaysMs)
  const endpoint = `${safeBaseUrl}${projectApiPath(graph.project_id, env, '/graphs')}`
  const activeWs = resolveActiveWorkspaceId()
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': `aisaas-cli/${CLI_VERSION}`,
    ...(activeWs ? { 'x-workspace-id': activeWs } : {}),
  }
  if (token) headers.authorization = `Bearer ${token}`
  const requestId = attachIdempotentRequestHeaders(headers, 'POST')
  const body = JSON.stringify(graph)

  let res: Response | undefined
  let text = ''
  let parsed: Record<string, unknown> = {}
  let attempts = 0
  let lastTransportErr: unknown
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    attempts = attempt + 1
    try {
      res = await fetchFn(endpoint, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      lastTransportErr = undefined
    } catch (err) {
      lastTransportErr = err
      res = undefined
      if (attempt < retryDelays.length && isTransientTransportError(err)) {
        await sleepMs(retryDelays[attempt] ?? 0)
        continue
      }
      break
    }

    text = await res.text()
    parsed = {}
    try {
      const json = JSON.parse(text) as unknown
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>
      }
    } catch {
      // ignore
    }

    if (
      !res.ok &&
      attempt < retryDelays.length &&
      isRetryableHttp5xxResponse(
        res.status,
        Object.keys(parsed).length > 0 ? parsed : text,
        res.headers,
        { allowPlain5xx: true },
      )
    ) {
      await sleepMs(retryDelays[attempt] ?? 0)
      continue
    }
    break
  }

  if (!res) {
    return {
      ok: false,
      status: 0,
      code: 'DASHBOARD_UNREACHABLE',
      retryable: true,
      attempts,
      request_id: requestId,
      graph_digest: graph.graph_digest,
      error: `AISaaS Console unreachable at ${endpoint} after ${attempts} attempt(s): ${formatTransportError(lastTransportErr)}`,
    }
  }

  if (!res.ok) {
    const cleanMsg = extractCleanConsoleMessage(Object.keys(parsed).length > 0 ? parsed : text)
    return {
      ok: false,
      status: res.status,
      code:
        res.status === 401
          ? 'AUTH_TOKEN_EXPIRED'
          : res.status === 403
            ? 'FORBIDDEN'
            : 'GRAPH_PUSH_FAILED',
      retryable: res.status >= 500,
      attempts,
      request_id: requestId,
      graph_digest: graph.graph_digest,
      error: cleanMsg ?? `HTTP ${res.status}`,
    }
  }
  return {
    ok: true,
    status: res.status,
    attempts,
    request_id: requestId,
    graph_id: typeof parsed.graph_id === 'string' ? parsed.graph_id : undefined,
    graph_digest: graph.graph_digest,
  }
}

export async function fetchLatestGraphFromDashboard(
  projectId: string,
  env: TargetEnv,
  opts?: {
    url?: string
    token?: string
    projectDir?: string
    fetchImpl?: typeof fetch
    allowInsecureHttp?: boolean
  },
): Promise<AppGraph | null> {
  const { baseUrl, token } = resolveGraphDashboardConfig({
    url: opts?.url,
    token: opts?.token,
    env,
    projectDir: opts?.projectDir,
  })
  if (!baseUrl) return null
  const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
    allowInsecureHttp: opts?.allowInsecureHttp,
  })
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch
  const endpoint = `${safeBaseUrl}${projectApiPath(projectId, env, '/graphs/latest')}`
  const activeWs = resolveActiveWorkspaceId()
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': `aisaas-cli/${CLI_VERSION}`,
    ...(activeWs ? { 'x-workspace-id': activeWs } : {}),
  }
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetchFn(endpoint, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) return null
  const raw = (await res.json()) as Record<string, unknown>
  const parsed = AppGraphSchema.safeParse({
    schema: raw.schema ?? APP_GRAPH_SCHEMA,
    project_id: raw.project_id ?? projectId,
    ...(raw.commit_sha ? { commit_sha: raw.commit_sha } : {}),
    graph_digest: raw.graph_digest,
    nodes: raw.nodes,
    edges: raw.edges,
  })
  return parsed.success ? parsed.data : null
}
