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

import {
  collectPageDependencies,
  detectGitCommit,
  detectManagedCommerceSource,
  escapeRegExp,
  extractApiEndpointRefs,
  extractBalancedObjectBlock,
  extractProjectId,
  extractRouteHandlerScope,
  extractSpaRoutesFromAppFile,
  lineOfIndex,
  loadActiveGamesCatalog,
  MANAGED_COMMERCE_ROUTES,
  matchActionRoutes,
  mergeHttpMethods,
  normalizeApiRoutePath,
  parseTrackingEventsFromSource,
  parseWorkerStyleTrackingEvents,
  toPosixRel,
  walkFiles,
  type ExtractedSpaRoute,
} from './scanner.js'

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
    } else if (profile.funnels && typeof profile.funnels === 'object') {
      for (const [rawId, val] of Object.entries(profile.funnels as Record<string, unknown>)) {
        const id = rawId.trim()
        if (!id) continue
        if (Array.isArray(val)) {
          funnelsList.push({
            id,
            events: val.map((e) => String(e)).filter((s) => s.trim().length > 0),
          })
        } else if (val && typeof val === 'object') {
          const obj = val as Record<string, unknown>
          const rawEvents = Array.isArray(obj.events)
            ? obj.events
            : Array.isArray(obj.steps)
              ? obj.steps
              : []
          funnelsList.push({
            id: String(obj.id ?? obj.name ?? id),
            events: rawEvents.map((e) => String(e)).filter((s) => s.trim().length > 0),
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

