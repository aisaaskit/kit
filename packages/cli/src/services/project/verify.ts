import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import {
  dirname,
  extname,
  join,
  relative,
  resolve,
} from 'node:path'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  type CommandResult,
  type NormalizedCheckStatus,
  gateFailedResult,
  okResult,
  withNormalizedCheckStatus,
} from '../../core/envelope.js'
import { ensureAisaasRuntimeGitignore } from '../../core/git.js'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../../core/project-paths.js'
import { inspectWranglerNamedEnvCrons } from '../../core/wrangler.js'
import type { CommandContext } from '../../core/registry.js'
import { parseYaml } from '../../core/yaml.js'
import { compileAppGraphWithDiagnostics, parseTrackingEventsFromSource } from './graph.js'
import { auditProjectSeoGeo } from './seo-audit.js'
import {
  auditCloudflareInsightsCsp,
  auditCreditsCronMaintenance,
  auditPricingLadderMonotonicity,
} from './credits-governance.js'
import { describeEjectedModule, detectManagedModules } from './managed-modules.js'
import {
  capabilityReport,
  inspectAgentWildcardRouting,
  probeCapabilities,
} from './capabilities/index.js'
import { inspectWranglerEnvironments, runEnvCheck, scanClientDirsForSecrets } from './env/index.js'
import { inspectProjectSdkVersions } from './version-policy.js'
import type {
  HeaderContainerConsistencyAudit,
  JourneySchemaAlignmentReport,
  JourneySchemaMismatch,
  TrackingEventParityFinding,
  TrackingEventParityReport,
} from './types.js'
import { APP_VERIFY_SPEC } from './specs.js'
import { auditSdkMainPathWiring } from './sdk-wiring.js'
import {
  auditIndexNowKeyPinned,
  auditLocalSdkVersionDrift,
  auditNoBareNewDate,
  auditNoCfRedirectError,
  auditNoUnguardedD1Like,
  auditNoUntrustedXff,
  auditWranglerProdHygiene,
} from './distill-gates.js'

function levenshteinDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  const prev = Array.from({ length: n + 1 }, (_, j) => j)
  const curr = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j]
  }
  return prev[n]
}

function findClosestEventName(candidate: string, pool: readonly string[]): string | undefined {
  let best: string | undefined
  let bestDist = Infinity
  const normCandidate = candidate.toLowerCase()
  for (const known of pool) {
    const dist = levenshteinDistance(normCandidate, known.toLowerCase())
    const threshold = Math.max(2, Math.floor(known.length * 0.35))
    if (dist <= threshold && dist < bestDist) {
      bestDist = dist
      best = known
    }
  }
  return best
}

function collectTrackingParitySourceFiles(projectDir: string): string[] {
  const roots = [
    resolve(projectDir, 'web', 'src'),
    resolve(projectDir, 'src'),
    resolve(projectDir, 'server'),
    resolve(projectDir, 'worker', 'src'),
    resolve(projectDir, 'worker', 'public'),
    resolve(projectDir, 'site'),
  ]
  const exts = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.astro', '.html'])
  const out: string[] = []
  const seen = new Set<string>()
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir).sort()) {
      if (
        entry === 'node_modules' ||
        entry === '.git' ||
        entry === 'dist' ||
        entry === '.astro' ||
        entry === '__tests__'
      ) {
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
        walk(full)
      } else if (exts.has(extname(entry)) && !/\.(?:test|spec)\.[jt]sx?$/i.test(entry)) {
        if (!seen.has(full)) {
          seen.add(full)
          out.push(full)
        }
      }
    }
  }
  for (const r of roots) walk(r)
  const rootIndex = resolve(projectDir, 'index.html')
  if (existsSync(rootIndex) && !seen.has(rootIndex)) out.push(rootIndex)
  return out
}

interface ParsedZodField {
  name: string
  optional: boolean
  enumValues?: string[]
}

interface ParsedZodObjectSchema {
  name: string
  fields: Map<string, ParsedZodField>
  passthrough: boolean
}

function extractBalancedSlice(src: string, openIndex: number, openChar: string, closeChar: string): number {
  let depth = 0
  let inStr: "'" | '"' | '`' | null = null
  let inLineComment = false
  let inBlockComment = false
  for (let i = openIndex; i < src.length; i++) {
    const ch = src[i]!
    const next = src[i + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevelObjectEntries(body: string): string[] {
  const entries: string[] = []
  let start = 0
  let paren = 0
  let brace = 0
  let bracket = 0
  let inStr: "'" | '"' | '`' | null = null
  let inLineComment = false
  let inBlockComment = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    const next = body[i + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '{') brace++
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if (ch === '[') bracket++
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0) {
      const piece = body.slice(start, i).trim()
      if (piece) entries.push(piece)
      start = i + 1
    }
  }
  const tail = body.slice(start).trim()
  if (tail) entries.push(tail)
  return entries
}

function parseZodObjectSchemaFromSource(
  src: string,
  schemaName: string,
): ParsedZodObjectSchema | null {
  const escaped = schemaName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const declRe = new RegExp(`\\b${escaped}\\s*=\\s*z\\.object\\s*\\(`, 'm')
  const match = declRe.exec(src)
  if (!match) return null
  const callOpenIdx = match.index + match[0].length - 1
  const braceOpenIdx = src.indexOf('{', callOpenIdx)
  if (braceOpenIdx === -1) return null
  const braceCloseIdx = extractBalancedSlice(src, braceOpenIdx, '{', '}')
  if (braceCloseIdx === -1) return null
  const callCloseIdx = extractBalancedSlice(src, callOpenIdx, '(', ')')
  const afterCall = callCloseIdx !== -1 ? src.slice(callCloseIdx + 1, callCloseIdx + 80) : ''
  const passthrough = /^\s*\.passthrough\s*\(/.test(afterCall)

  const body = src.slice(braceOpenIdx + 1, braceCloseIdx)
  const fields = new Map<string, ParsedZodField>()
  for (const rawEntry of splitTopLevelObjectEntries(body)) {
    const cleaned = rawEntry
      .replace(/^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
      .trim()
    if (!cleaned || cleaned.startsWith('...')) continue
    const propMatch = cleaned.match(
      /^(?:['"]([A-Za-z0-9_$-]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))\s*:\s*([\s\S]+)$/,
    )
    if (!propMatch) continue
    const name = (propMatch[1] ?? propMatch[2])!
    const expr = propMatch[3]!
    const optional = /(?:\.optional\s*\(|\.default\s*\(|\.nullish\s*\()/.test(expr)
    let enumValues: string[] | undefined
    const enumMatch = expr.match(/z\.enum\s*\(\s*\[([^\]]+)\]\s*\)/)
    if (enumMatch) {
      const vals = Array.from(enumMatch[1]!.matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1]!)
      if (vals.length > 0) enumValues = vals
    }
    fields.set(name, { name, optional, ...(enumValues ? { enumValues } : {}) })
  }
  return { name: schemaName, fields, passthrough }
}

function resolveEndpointInputSchema(
  projectDir: string,
  endpoint: string,
): ParsedZodObjectSchema | null {
  const normalizedEndpoint = endpoint.trim().replace(/\?.*$/, '')
  const candidateSources: string[] = []
  const actionsDir = resolve(projectDir, 'server', 'actions')
  let matchedSchemaName: string | null = null

  if (existsSync(actionsDir)) {
    for (const file of readdirSync(actionsDir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))) {
      const content = readFileSync(join(actionsDir, file), 'utf8')
      candidateSources.push(content)
      const httpRe = /http\s*:\s*['"](?:[A-Z]+\s+)?([^'"]+)['"]/g
      let m: RegExpExecArray | null
      while ((m = httpRe.exec(content)) !== null) {
        if (m[1]?.trim() === normalizedEndpoint) {
          const inputMatch = content.match(/\binput\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/)
          if (inputMatch) {
            matchedSchemaName = inputMatch[1]!
            break
          }
        }
      }
      if (matchedSchemaName) break
    }
  }

  const serverIndexPath = resolve(projectDir, 'server', 'index.ts')
  if (existsSync(serverIndexPath)) {
    const serverSrc = readFileSync(serverIndexPath, 'utf8')
    candidateSources.push(serverSrc)
    if (!matchedSchemaName) {
      const escapedEp = normalizedEndpoint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const routeRe = new RegExp(
        `app\\.(?:post|put|patch)\\s*\\(\\s*['"]${escapedEp}['"][\\s\\S]{0,600}?([A-Za-z_$][A-Za-z0-9_$]*)\\.(?:safeParse|parse)\\s*\\(`,
      )
      const routeMatch = routeRe.exec(serverSrc)
      if (routeMatch) {
        matchedSchemaName = routeMatch[1]!
      }
    }
  }

  if (!matchedSchemaName) return null

  const sharedDir = resolve(projectDir, 'shared')
  if (existsSync(sharedDir)) {
    for (const file of readdirSync(sharedDir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))) {
      candidateSources.unshift(readFileSync(join(sharedDir, file), 'utf8'))
    }
  }

  for (const src of candidateSources) {
    const parsed = parseZodObjectSchemaFromSource(src, matchedSchemaName)
    if (parsed) return parsed
  }
  return null
}

/**
 * Static check that `.aisaas/journeys/*.yaml` submit step sample payloads stay aligned
 * with the corresponding Zod input schema in `shared/schemas.ts` / `server/actions/*.ts`.
 */
export function auditJourneySchemaAlignment(projectDir: string): JourneySchemaAlignmentReport {
  const dir = resolve(projectDir)
  const journeysDir = resolve(dir, '.aisaas', 'journeys')
  if (!existsSync(journeysDir)) {
    return {
      passed: true,
      skipped: true,
      checked_steps: 0,
      mismatches: [],
      message: 'No .aisaas/journeys/*.yaml files found (skipped).',
    }
  }

  const files = readdirSync(journeysDir)
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort()
  if (files.length === 0) {
    return {
      passed: true,
      skipped: true,
      checked_steps: 0,
      mismatches: [],
      message: 'No .aisaas/journeys/*.yaml files found (skipped).',
    }
  }

  let checkedSteps = 0
  const mismatches: JourneySchemaMismatch[] = []

  for (const file of files) {
    let parsed: Record<string, unknown>
    try {
      parsed = parseYaml(readFileSync(join(journeysDir, file), 'utf8'))
    } catch {
      continue
    }
    const steps = Array.isArray(parsed.steps) ? parsed.steps : []
    for (const rawStep of steps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue
      const step = rawStep as Record<string, unknown>
      if (step.action !== 'submit' || typeof step.endpoint !== 'string') continue

      const expectRec =
        step.expect && typeof step.expect === 'object' && !Array.isArray(step.expect)
          ? (step.expect as Record<string, unknown>)
          : undefined
      if (typeof expectRec?.status === 'number' && expectRec.status >= 400) {
        continue
      }

      const schema = resolveEndpointInputSchema(dir, step.endpoint)
      if (!schema || schema.fields.size === 0) continue

      checkedSteps++
      const rawPayload = step.payload ?? step.body ?? step.sample_payload
      const payloadObj: Record<string, unknown> =
        rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
          ? (rawPayload as Record<string, unknown>)
          : {}

      const missingRequired: string[] = []
      for (const field of schema.fields.values()) {
        if (!field.optional && !(field.name in payloadObj)) {
          missingRequired.push(field.name)
        }
      }

      const unknownKeys: string[] = []
      if (!schema.passthrough) {
        for (const key of Object.keys(payloadObj)) {
          if (!schema.fields.has(key)) {
            unknownKeys.push(key)
          }
        }
      }

      const invalidEnums: Array<{ field: string; value: string; allowed: string[] }> = []
      for (const [key, val] of Object.entries(payloadObj)) {
        const field = schema.fields.get(key)
        if (field?.enumValues && typeof val === 'string' && !field.enumValues.includes(val)) {
          invalidEnums.push({ field: key, value: val, allowed: field.enumValues })
        }
      }

      if (missingRequired.length > 0 || unknownKeys.length > 0 || invalidEnums.length > 0) {
        const parts: string[] = []
        if (missingRequired.length > 0) {
          parts.push(`missing required field(s): ${missingRequired.join(', ')}`)
        }
        if (unknownKeys.length > 0) {
          parts.push(`unknown/stale payload key(s): ${unknownKeys.join(', ')}`)
        }
        if (invalidEnums.length > 0) {
          parts.push(
            `invalid enum value(s): ${invalidEnums
              .map((e) => `${e.field}="${e.value}" (allowed: ${e.allowed.join('|')})`)
              .join(', ')}`,
          )
        }
        mismatches.push({
          journey_file: `.aisaas/journeys/${file}`,
          endpoint: step.endpoint,
          schema_name: schema.name,
          missing_required: missingRequired,
          unknown_keys: unknownKeys,
          invalid_enums: invalidEnums,
          message: `.aisaas/journeys/${file} (${step.endpoint} -> ${schema.name}): ${parts.join('; ')}`,
        })
      }
    }
  }

  if (checkedSteps === 0) {
    return {
      passed: true,
      skipped: true,
      checked_steps: 0,
      mismatches: [],
      message: 'No submit journey steps matched a local Zod input schema (skipped).',
    }
  }

  return {
    passed: mismatches.length === 0,
    skipped: false,
    checked_steps: checkedSteps,
    mismatches,
    message:
      mismatches.length === 0
        ? `Journey submit payloads aligned with Zod input schemas across ${checkedSteps} step(s).`
        : `Journey schema drift detected: ${mismatches.map((m) => m.message).join(' | ')}. Update .aisaas/journeys/*.yaml payloads to match shared/schemas.ts.`,
  }
}

const SERVER_ALLOWLIST_DECL_RE =
  /\b(?:ALLOWED_EVENTS|ALLOWED_CLIENT_EVENTS|VALID_EVENTS)\b(?:\s*:\s*[^=]+)?\s*=\s*(?:new\s+Set\s*(?:<[^>]*>)?\s*\(\s*(?:\[([\s\S]*?)\](?:\s+as\s+const)?|([A-Za-z_$][A-Za-z0-9_$]*))\s*,?\s*\)|Object\.freeze\s*\(\s*\[([\s\S]*?)\](?:\s+as\s+const)?\s*,?\s*\)|\[([\s\S]*?)\](?:\s+as\s+const)?)/g

const CANONICAL_EVENT_PAIR_HINTS: Readonly<Record<string, string>> = {
  engaged_view: 'page_engaged',
  page_engaged: 'engaged_view',
}

function resolveRelativeImportSource(fromFileAbs: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
  const baseDir = dirname(fromFileAbs)
  const strippedExt = specifier.replace(/\.[cm]?[jt]sx?$/i, '')
  const candidates = [
    resolve(baseDir, specifier),
    resolve(baseDir, `${strippedExt}.ts`),
    resolve(baseDir, `${strippedExt}.tsx`),
    resolve(baseDir, `${strippedExt}.js`),
    resolve(baseDir, `${strippedExt}.mjs`),
    resolve(baseDir, strippedExt, 'index.ts'),
    resolve(baseDir, strippedExt, 'index.js'),
  ]
  for (const cand of candidates) {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) {
        return cand
      }
    } catch {
      // ignore
    }
  }
  return null
}

function collectEventsFromAllowlistExpr(
  innerExpr: string,
  directIdent: string | undefined,
  fileStripped: string,
  fileAbs: string,
  out: Set<string>,
  visited: Set<string>,
  depth = 0,
): boolean {
  let matched = false
  if (innerExpr) {
    for (const lit of innerExpr.matchAll(/['"`]([a-zA-Z0-9_.:-]+)['"`]/g)) {
      const name = lit[1]?.trim()
      if (name) {
        out.add(name)
        matched = true
      }
    }
  }

  if (depth >= 3) return matched

  const referencedIdents = new Set<string>()
  if (directIdent) referencedIdents.add(directIdent)
  if (innerExpr) {
    for (const spread of innerExpr.matchAll(/\.\.\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
      if (spread[1]) referencedIdents.add(spread[1])
    }
  }

  for (const ident of referencedIdents) {
    const visitKey = `${fileAbs}:${ident}`
    if (visited.has(visitKey)) continue
    visited.add(visitKey)

    const declRe = new RegExp(
      `\\b(?:const|let|var)\\s+${ident}\\b(?:\\s*:\\s*[^=]+)?\\s*=\\s*(?:new\\s+Set\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:\\[([\\s\\S]*?)\\](?:\\s+as\\s+const)?|([A-Za-z_$][A-Za-z0-9_$]*))\\s*,?\\s*\\)|Object\\.freeze\\s*\\(\\s*\\[([\\s\\S]*?)\\](?:\\s+as\\s+const)?\\s*,?\\s*\\)|\\[([\\s\\S]*?)\\](?:\\s+as\\s+const)?)`,
      'g',
    )
    let foundLocal = false
    let dm: RegExpExecArray | null
    while ((dm = declRe.exec(fileStripped)) !== null) {
      foundLocal = true
      const subInner = dm[1] ?? dm[3] ?? dm[4] ?? ''
      const subIdent = dm[2]
      if (
        collectEventsFromAllowlistExpr(
          subInner,
          subIdent,
          fileStripped,
          fileAbs,
          out,
          visited,
          depth + 1,
        )
      ) {
        matched = true
      }
    }

    if (!foundLocal) {
      const importRe = new RegExp(
        `import\\s+\\{[^}]*\\b(?:[A-Za-z_$][A-Za-z0-9_$]*\\s+as\\s+)?${ident}\\b[^}]*\\}\\s+from\\s+['"]([^'"]+)['"]`,
      )
      const im = importRe.exec(fileStripped)
      if (im?.[1]) {
        const importedAbs = resolveRelativeImportSource(fileAbs, im[1])
        if (importedAbs) {
          try {
            const importedStripped = stripJsCommentsPreservingLines(readFileSync(importedAbs, 'utf8'))
            const impDeclRe = new RegExp(
              `\\b(?:const|let|var)\\s+${ident}\\b(?:\\s*:\\s*[^=]+)?\\s*=\\s*(?:new\\s+Set\\s*(?:<[^>]*>)?\\s*\\(\\s*(?:\\[([\\s\\S]*?)\\](?:\\s+as\\s+const)?|([A-Za-z_$][A-Za-z0-9_$]*))\\s*,?\\s*\\)|Object\\.freeze\\s*\\(\\s*\\[([\\s\\S]*?)\\](?:\\s+as\\s+const)?\\s*,?\\s*\\)|\\[([\\s\\S]*?)\\](?:\\s+as\\s+const)?)`,
              'g',
            )
            let idm: RegExpExecArray | null
            while ((idm = impDeclRe.exec(importedStripped)) !== null) {
              const subInner = idm[1] ?? idm[3] ?? idm[4] ?? ''
              const subIdent = idm[2]
              if (
                collectEventsFromAllowlistExpr(
                  subInner,
                  subIdent,
                  importedStripped,
                  importedAbs,
                  out,
                  visited,
                  depth + 1,
                )
              ) {
                matched = true
              }
            }
          } catch {
            // ignore unreadable imported file
          }
        }
      }
    }
  }

  return matched
}

function extractServerEventAllowlists(projectDir: string): {
  files: string[]
  events: Set<string>
} {
  const dir = resolve(projectDir)
  const roots = ['server', 'worker', 'functions', 'src/server', 'src/worker', 'src/api']
  const allowlistFiles: string[] = []
  const allowedEvents = new Set<string>()
  const skipDirs = new Set(['node_modules', '.git', 'dist', '.wrangler', '__tests__', 'coverage'])

  const scanDir = (cur: string, depth: number) => {
    if (depth > 6 || !existsSync(cur)) return
    let entries: string[]
    try {
      entries = readdirSync(cur).sort()
    } catch {
      return
    }
    for (const entry of entries) {
      if (skipDirs.has(entry)) continue
      const abs = join(cur, entry)
      const rel = relative(dir, abs).split('\\').join('/')
      // Exclude frontend static assets under `worker/public/` from server allowlist scanning
      if (/^worker\/public(?:\/|$)/i.test(rel)) continue
      let st
      try {
        st = statSync(abs)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        scanDir(abs, depth + 1)
      } else if (st.isFile() && /\.[cm]?[jt]sx?$/i.test(entry) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry)) {
        try {
          const raw = readFileSync(abs, 'utf8')
          const stripped = stripJsCommentsPreservingLines(raw)
          SERVER_ALLOWLIST_DECL_RE.lastIndex = 0
          let m: RegExpExecArray | null
          let matchedInFile = false
          const visited = new Set<string>()
          while ((m = SERVER_ALLOWLIST_DECL_RE.exec(stripped)) !== null) {
            const inner = m[1] ?? m[3] ?? m[4] ?? ''
            const directIdent = m[2]
            if (
              collectEventsFromAllowlistExpr(
                inner,
                directIdent,
                stripped,
                abs,
                allowedEvents,
                visited,
              )
            ) {
              matchedInFile = true
            }
          }
          if (matchedInFile) {
            allowlistFiles.push(rel)
          }
        } catch {
          // ignore unreadable server file
        }
      }
    }
  }

  for (const r of roots) {
    scanDir(resolve(dir, r), 0)
  }

  return { files: allowlistFiles, events: allowedEvents }
}

/**
 * Static `data-track` / `trackEvent(...)` parity audit against the project's declared tracking
 * schema (`shared/tracking.ts` or configured `trackingFile`), `.aisaas/profile.yaml` funnel steps,
 * and `server/`/`worker/` allowlists (`ALLOWED_EVENTS` / `ALLOWED_CLIENT_EVENTS` / `VALID_EVENTS`).
 * Flags undeclared, misspelled, or server-rejected frontend events (including `engaged_view` vs `page_engaged`).
 */
export function auditTrackingEventParity(projectDir: string): TrackingEventParityReport {
  const dir = resolve(projectDir)
  const resolvedTracking = resolveTrackingFilePath(dir)
  const declaredSet = new Set<string>()
  if (resolvedTracking && existsSync(resolvedTracking.absolute)) {
    const parsed = parseTrackingEventsFromSource(
      readFileSync(resolvedTracking.absolute, 'utf8'),
      resolvedTracking.relative,
    )
    for (const ev of parsed) {
      declaredSet.add(ev.name)
    }
  }

  const serverAllowlist = extractServerEventAllowlists(dir)
  const serverAllowedSet = serverAllowlist.events
  const serverAllowedEvents = Array.from(serverAllowedSet).sort()

  const funnelStepsSet = new Set<string>()
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      const addSteps = (arr: unknown): void => {
        if (!Array.isArray(arr)) return
        for (const step of arr) {
          if (typeof step === 'string' && step.trim().length > 0) {
            funnelStepsSet.add(step.trim())
          }
        }
      }
      if (Array.isArray(profile.funnels)) {
        for (const f of profile.funnels) {
          if (f && typeof f === 'object') {
            addSteps((f as { steps?: unknown }).steps)
            addSteps((f as { events?: unknown }).events)
          }
        }
      } else if (profile.funnels && typeof profile.funnels === 'object') {
        for (const val of Object.values(profile.funnels as Record<string, unknown>)) {
          if (Array.isArray(val)) {
            addSteps(val)
          } else if (val && typeof val === 'object') {
            addSteps((val as { steps?: unknown }).steps)
            addSteps((val as { events?: unknown }).events)
          }
        }
      }
    } catch {
      // ignore invalid profile yaml
    }
  }

  const declaredEvents = Array.from(declaredSet).sort()
  const funnelSteps = Array.from(funnelStepsSet)
  const suggestionPool = Array.from(new Set([...declaredEvents, ...funnelSteps, ...serverAllowedEvents]))

  if (declaredSet.size === 0 && serverAllowedSet.size === 0) {
    return {
      passed: true,
      tracking_file: resolvedTracking?.relative ?? null,
      declared_events: [],
      funnel_steps: funnelSteps,
      referenced_events: [],
      undeclared_events: [],
      warnings: [],
    }
  }

  const sourceFiles = collectTrackingParitySourceFiles(dir)
  const referencedSet = new Set<string>()
  const undeclared: TrackingEventParityFinding[] = []
  const unallowedServer: TrackingEventParityFinding[] = []
  const seenFinding = new Set<string>()
  const seenServerFinding = new Set<string>()

  const dataTrackRe = /\bdata-track\s*=\s*(?:["']([a-zA-Z0-9_.:-]+)["']|\{\s*["']([a-zA-Z0-9_.:-]+)["']\s*\})/g
  const trackCallRe = /\b(?:trackEvent|tracker\.track|analytics\.track|track)\s*\(\s*["']([a-zA-Z0-9_.:-]+)["']/g

  // Detect apps that bind `[data-track]` elements as CTA placement labels delegated into `cta_click`
  let dataTrackDelegatesToCta = false
  if (declaredSet.has('cta_click') || serverAllowedSet.has('cta_click')) {
    for (const absFile of sourceFiles) {
      if (!/\.(?:[cm]?[jt]sx?|html)$/.test(absFile)) continue
      try {
        const txt = readFileSync(absFile, 'utf8')
        const readsDataTrack =
          /closest\s*\(\s*['"]\[data-track\]['"]\s*\)|getAttribute\s*\(\s*['"]data-track['"]\s*\)|\.dataset\.track\b/.test(txt)
        const emitsCtaClick = /['"]cta_click['"]/.test(txt)
        if (readsDataTrack && emitsCtaClick) {
          dataTrackDelegatesToCta = true
          break
        }
      } catch {
        // ignore unreadable file
      }
    }
  }

  for (const absFile of sourceFiles) {
    if (resolvedTracking && absFile === resolvedTracking.absolute) continue
    const relFile = relative(dir, absFile).split('\\').join('/')
    const isServerFile = /^(?:server|worker\/(?!public\/)|functions|src\/(?:server|worker|api))\//i.test(relFile)
    const raw = readFileSync(absFile, 'utf8')
    const isCode = /\.(?:[cm]?[jt]sx?)$/.test(absFile)
    const content = isCode ? stripJsCommentsPreservingLines(raw) : raw

    const inspectMatches = (re: RegExp, sourceKind: 'data-track' | 'trackEvent') => {
      re.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = re.exec(content)) !== null) {
        const eventName = (match[1] ?? match[2] ?? '').trim()
        if (!eventName) continue
        if (sourceKind === 'data-track' && dataTrackDelegatesToCta) {
          referencedSet.add('cta_click')
          continue
        }
        referencedSet.add(eventName)
        const line = content.slice(0, match.index).split('\n').length
        if (declaredSet.size > 0 && !declaredSet.has(eventName)) {
          const dedupKey = `${relFile}:${line}:${sourceKind}:${eventName}`
          if (!seenFinding.has(dedupKey)) {
            seenFinding.add(dedupKey)
            const canonicalHint =
              CANONICAL_EVENT_PAIR_HINTS[eventName] &&
              (declaredSet.has(CANONICAL_EVENT_PAIR_HINTS[eventName]!) ||
                serverAllowedSet.has(CANONICAL_EVENT_PAIR_HINTS[eventName]!))
                ? CANONICAL_EVENT_PAIR_HINTS[eventName]
                : undefined
            const suggested = canonicalHint ?? findClosestEventName(eventName, suggestionPool)
            const isNearFunnel = Boolean(suggested && funnelStepsSet.has(suggested))
            undeclared.push({
              event_name: eventName,
              source_kind: sourceKind,
              file: relFile,
              line,
              ...(suggested ? { suggested_match: suggested } : {}),
              is_near_funnel_step: isNearFunnel,
            })
          }
        }
        if (serverAllowedSet.size > 0 && !isServerFile && !serverAllowedSet.has(eventName)) {
          const dedupKey = `${relFile}:${line}:${sourceKind}:${eventName}`
          if (!seenServerFinding.has(dedupKey)) {
            seenServerFinding.add(dedupKey)
            const canonicalPair = CANONICAL_EVENT_PAIR_HINTS[eventName]
            const suggested =
              canonicalPair && serverAllowedSet.has(canonicalPair)
                ? canonicalPair
                : findClosestEventName(eventName, serverAllowedEvents)
            const isNearFunnel = Boolean(suggested && funnelStepsSet.has(suggested))
            unallowedServer.push({
              event_name: eventName,
              source_kind: sourceKind,
              file: relFile,
              line,
              ...(suggested ? { suggested_match: suggested } : {}),
              is_near_funnel_step: isNearFunnel,
            })
          }
        }
      }
    }

    inspectMatches(dataTrackRe, 'data-track')
    inspectMatches(trackCallRe, 'trackEvent')
  }

  const warnings: string[] = undeclared.map((u) => {
    const suggestionSuffix = u.suggested_match
      ? ` (did you mean "${u.suggested_match}"${u.is_near_funnel_step ? ', a declared funnel step' : ''}?)`
      : ''
    return `Undeclared ${u.source_kind} event "${u.event_name}" in ${u.file}:${u.line}${suggestionSuffix}`
  })

  for (const u of unallowedServer) {
    const pairHint =
      (u.event_name === 'engaged_view' && serverAllowedSet.has('page_engaged')) ||
      (u.event_name === 'page_engaged' && serverAllowedSet.has('engaged_view'))
        ? ` (known mismatch: "${u.event_name}" vs "${u.suggested_match}" in server allowlist)`
        : u.suggested_match
          ? ` (closest allowed server event: "${u.suggested_match}")`
          : ''
    warnings.push(
      `Frontend ${u.source_kind} event "${u.event_name}" in ${u.file}:${u.line} is NOT in server/worker allowlist (${serverAllowlist.files.join(', ')})${pairHint}`,
    )
  }

  return {
    passed: undeclared.length === 0 && unallowedServer.length === 0,
    tracking_file: resolvedTracking?.relative ?? null,
    declared_events: declaredEvents,
    funnel_steps: funnelSteps,
    referenced_events: Array.from(referencedSet).sort(),
    undeclared_events: undeclared,
    ...(serverAllowlist.files.length > 0
      ? {
          server_allowlist_files: serverAllowlist.files,
          server_allowed_events: serverAllowedEvents,
          unallowed_server_events: unallowedServer,
        }
      : {}),
    warnings,
  }
}

const inferTargetEnvForProjectVerify = (
  wranglerInspect: ReturnType<typeof inspectWranglerEnvironments>,
  projectDir: string,
): { targetEnv: 'local' | 'sandbox' | 'production'; notice: string | null } => {
  if (wranglerInspect.environments.some((e) => e.env === 'sandbox')) {
    return { targetEnv: 'sandbox', notice: null }
  }
  if (wranglerInspect.environments.some((e) => e.env === 'production')) {
    return { targetEnv: 'production', notice: null }
  }
  const localVars = wranglerInspect.environments.find((e) => e.env === 'local')?.vars ?? {}
  for (const key of ['AISAAS_ENV', 'ENVIRONMENT'] as const) {
    const raw = localVars[key]
    if (typeof raw !== 'string' || !raw.trim()) continue
    const norm = raw.trim().toLowerCase()
    if (norm === 'production' || norm === 'prod') {
      const configLabel = wranglerInspect.configPath
        ? relative(projectDir, wranglerInspect.configPath).split('\\').join('/')
        : 'wrangler config'
      return {
        targetEnv: 'production',
        notice: `Inferred target env="production" because ${configLabel} has no env.sandbox block and top-level vars declare ${key}="${raw.trim()}". Pass --env sandbox|production to override.`,
      }
    }
    break
  }
  return { targetEnv: 'sandbox', notice: null }
}

export async function handleProjectVerify(ctx: CommandContext): Promise<CommandResult> {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const wranglerInspect = inspectWranglerEnvironments(dir)
  const inferredEnv = ctx.env ? null : inferTargetEnvForProjectVerify(wranglerInspect, dir)
  const targetEnv = ctx.env ?? inferredEnv!.targetEnv
  const inferredEnvNotice = inferredEnv?.notice ?? null
  const checks: Array<{
    id: string
    passed: boolean
    status?: NormalizedCheckStatus
    message: string
    details?: unknown
  }> = []

  const detectAdoptionTier = (): 'tier1' | null => {
    const lockFilePath = resolve(dir, 'aisaas.lock')
    if (existsSync(lockFilePath)) {
      try {
        const lockParsed = parseYaml(readFileSync(lockFilePath, 'utf8'))
        if (
          lockParsed.adoption_tier === 'tier1' ||
          lockParsed.template === 'adopted-tier1' ||
          lockParsed.template === 'adopted'
        ) {
          return 'tier1'
        }
      } catch {
        // ignore
      }
    }
    const profFilePath = resolve(dir, '.aisaas', 'profile.yaml')
    if (existsSync(profFilePath)) {
      try {
        const profParsed = parseYaml(readFileSync(profFilePath, 'utf8'))
        if (profParsed.adoption_tier === 'tier1') return 'tier1'
      } catch {
        // ignore
      }
    }
    const cfgFilePath = resolve(dir, 'aisaas.config.ts')
    if (existsSync(cfgFilePath)) {
      try {
        const cfgRaw = readFileSync(cfgFilePath, 'utf8')
        if (/\badoptionTier\s*:\s*['"]tier1['"]/.test(cfgRaw)) return 'tier1'
      } catch {
        // ignore
      }
    }
    return null
  }
  const adoptionTier = detectAdoptionTier()

  // 1. Required manifests (honoring workerConfig / wranglerConfig / trackingFile from aisaas.config.ts)
  for (const rf of ['aisaas.config.ts', '.aisaas/profile.yaml']) {
    const ok = existsSync(resolve(dir, rf))
    checks.push({
      id: `manifest.${rf.replace(/[^a-z0-9]+/gi, '_')}`,
      passed: ok,
      message: ok ? `${rf} exists.` : `Missing required file ${rf}.`,
    })
  }

  const resolvedTracking = resolveTrackingFilePath(dir)
  const trackingHasDefineTracking = Boolean(
    resolvedTracking &&
      existsSync(resolvedTracking.absolute) &&
      /defineTracking\s*\(/.test(readFileSync(resolvedTracking.absolute, 'utf8')),
  )
  const isTier1LegacyTracking = adoptionTier === 'tier1' && !trackingHasDefineTracking

  const resolvedWrangler = resolveWranglerConfigPath(dir)
  const detectNonCloudflareAdoptedStack = (): { nonWorker: boolean; label: string } => {
    if (resolvedWrangler) return { nonWorker: false, label: '' }

    const cfgFilePath = resolve(dir, 'aisaas.config.ts')
    const cfgRaw = existsSync(cfgFilePath) ? readFileSync(cfgFilePath, 'utf8') : ''
    // Explicit workerConfig / wranglerConfig or standard Worker template -> strictly enforce wrangler
    if (/\b(?:workerConfig|wranglerConfig)\s*:/.test(cfgRaw)) {
      return { nonWorker: false, label: '' }
    }
    if (/\btemplate\s*:\s*['"](?:tool-first|game-portal)['"]/.test(cfgRaw)) {
      return { nonWorker: false, label: '' }
    }
    if (/\bruntime\s*:\s*['"](?:cloudflare|cloudflare-workers|workers)['"]/i.test(cfgRaw)) {
      return { nonWorker: false, label: '' }
    }

    const lockFilePath = resolve(dir, 'aisaas.lock')
    if (existsSync(lockFilePath)) {
      try {
        const lockParsed = parseYaml(readFileSync(lockFilePath, 'utf8'))
        if (lockParsed.template === 'tool-first' || lockParsed.template === 'game-portal') {
          return { nonWorker: false, label: '' }
        }
      } catch {
        // ignore
      }
    }

    const profFilePath = resolve(dir, '.aisaas', 'profile.yaml')
    const profParsed = existsSync(profFilePath)
      ? (() => {
          try {
            return parseYaml(readFileSync(profFilePath, 'utf8'))
          } catch {
            return {} as Record<string, unknown>
          }
        })()
      : ({} as Record<string, unknown>)

    const profRuntime =
      typeof profParsed.runtime === 'string' ? profParsed.runtime.trim().toLowerCase() : ''
    if (
      profRuntime === 'cloudflare' ||
      profRuntime === 'cloudflare-workers' ||
      profRuntime === 'workers'
    ) {
      return { nonWorker: false, label: '' }
    }

    const pkgPath = resolve(dir, 'package.json')
    let pkgDeps: Record<string, string> = {}
    let hasNodePkgEntry = false
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          main?: string
          bin?: unknown
          exports?: unknown
          dependencies?: Record<string, string>
          devDependencies?: Record<string, string>
        }
        pkgDeps = { ...pkg.dependencies, ...pkg.devDependencies }
        hasNodePkgEntry = Boolean(pkg.main || pkg.bin || pkg.exports)
      } catch {
        // ignore
      }
    }
    if (
      pkgDeps.wrangler ||
      pkgDeps['@cloudflare/workers-types'] ||
      pkgDeps['@cloudflare/vite-plugin'] ||
      pkgDeps['@opennextjs/cloudflare'] ||
      pkgDeps['@astrojs/cloudflare'] ||
      pkgDeps.miniflare
    ) {
      return { nonWorker: false, label: '' }
    }

    const NON_WORKER_RUNTIMES = new Set([
      'node',
      'nodejs',
      'vercel',
      'netlify',
      'fly',
      'docker',
      'railway',
      'aws',
      'bun',
      'deno',
      'static',
    ])
    const NON_WORKER_FRAMEWORKS = new Set([
      'next',
      'nextjs',
      'astro',
      'nuxt',
      'remix',
      'sveltekit',
      'node',
      'express',
      'fastify',
      'nestjs',
      'react-vite',
      'vite',
    ])

    const cfgRuntime = /\bruntime\s*:\s*['"]([^'"]+)['"]/.exec(cfgRaw)?.[1]?.trim().toLowerCase() ?? ''
    if (profRuntime && NON_WORKER_RUNTIMES.has(profRuntime)) {
      return { nonWorker: true, label: profRuntime }
    }
    if (cfgRuntime && NON_WORKER_RUNTIMES.has(cfgRuntime)) {
      return { nonWorker: true, label: cfgRuntime }
    }

    const profFramework =
      typeof profParsed.framework === 'string' ? profParsed.framework.trim().toLowerCase() : ''
    const cfgFramework =
      /\bframework\s*:\s*['"]([^'"]+)['"]/.exec(cfgRaw)?.[1]?.trim().toLowerCase() ?? ''
    if (profFramework && NON_WORKER_FRAMEWORKS.has(profFramework)) {
      return { nonWorker: true, label: profFramework }
    }
    if (cfgFramework && NON_WORKER_FRAMEWORKS.has(cfgFramework)) {
      return { nonWorker: true, label: cfgFramework }
    }

    let detectedPkgFramework = ''
    if (pkgDeps.next) detectedPkgFramework = 'next'
    else if (pkgDeps.astro) detectedPkgFramework = 'astro'
    else if (pkgDeps.nuxt) detectedPkgFramework = 'nuxt'
    else if (
      pkgDeps['@remix-run/react'] ||
      pkgDeps['@remix-run/node'] ||
      pkgDeps['@react-router/dev'] ||
      pkgDeps['@react-router/node'] ||
      pkgDeps.remix
    )
      detectedPkgFramework = 'remix'
    else if (pkgDeps['@sveltejs/kit']) detectedPkgFramework = 'sveltekit'
    else if (
      pkgDeps.express ||
      pkgDeps.fastify ||
      pkgDeps.koa ||
      pkgDeps['@nestjs/core'] ||
      pkgDeps['@hono/node-server'] ||
      (adoptionTier === 'tier1' && hasNodePkgEntry)
    )
      detectedPkgFramework = 'node'

    if (detectedPkgFramework) {
      return { nonWorker: true, label: detectedPkgFramework }
    }
    if (adoptionTier === 'tier1' && (profFramework === 'unknown' || cfgFramework === 'unknown')) {
      return { nonWorker: true, label: 'adopted-non-worker' }
    }

    return { nonWorker: false, label: '' }
  }
  const nonCloudflareStack = detectNonCloudflareAdoptedStack()
  const hasTier1SameOriginOr1p = (() => {
    if (adoptionTier !== 'tier1') return false
    const wranglerDir = resolvedWrangler ? dirname(resolvedWrangler.absolute) : null
    const candidatePaths = [
      ...(resolvedTracking ? [resolvedTracking.absolute] : []),
      ...(resolvedWrangler ? [resolvedWrangler.absolute] : []),
      ...(wranglerDir
        ? [
            resolve(wranglerDir, 'index.js'),
            resolve(wranglerDir, 'index.ts'),
            resolve(wranglerDir, 'src', 'index.js'),
            resolve(wranglerDir, 'src', 'index.ts'),
          ]
        : []),
      resolve(dir, 'server', 'index.ts'),
      resolve(dir, 'worker', 'index.js'),
      resolve(dir, 'worker', 'src', 'index.ts'),
      resolve(dir, 'worker', 'src', 'index.js'),
      resolve(dir, 'src', 'index.ts'),
      resolve(dir, 'src', 'index.js'),
      resolve(dir, 'site', 'analytics.js'),
      resolve(dir, 'src', 'analytics.ts'),
    ]
    for (const p of candidatePaths) {
      if (!existsSync(p)) continue
      try {
        const txt = readFileSync(p, 'utf8')
        if (
          /['"]\/e['"]/.test(txt) ||
          txt.includes('createTrackingRoutes') ||
          txt.includes('createCollectHandler') ||
          txt.includes('forwardToDashboard') ||
          txt.includes('AISAAS_DASHBOARD_URL') ||
          txt.includes('AISAAS_DASHBOARD_TOKEN') ||
          txt.includes('AISAAS_API_TOKEN') ||
          /binding\s*[:=]\s*["']DASHBOARD["']/.test(txt)
        ) {
          return true
        }
      } catch {
        // ignore
      }
    }
    return false
  })()

  checks.push({
    id: 'manifest.shared_tracking_ts',
    passed: Boolean(resolvedTracking) || (isTier1LegacyTracking && hasTier1SameOriginOr1p),
    message: resolvedTracking
      ? `${resolvedTracking.relative} exists.`
      : isTier1LegacyTracking && hasTier1SameOriginOr1p
        ? 'Tier-1 legacy site: same-origin /e or 1P telemetry forwarding contract detected (shared/tracking.ts optional).'
        : 'Missing required tracking file (checked trackingFile in aisaas.config.ts, shared/tracking.ts, worker/src/analytics.ts, src/analytics.ts, src/tracking.ts).',
    ...(resolvedTracking ? { details: { path: resolvedTracking.relative } } : {}),
  })

  checks.push({
    id: 'manifest.wrangler_jsonc',
    passed: Boolean(resolvedWrangler) || nonCloudflareStack.nonWorker,
    ...(!resolvedWrangler && nonCloudflareStack.nonWorker ? { status: 'warn' as const } : {}),
    message: resolvedWrangler
      ? `${resolvedWrangler.relative} exists.`
      : nonCloudflareStack.nonWorker
        ? `Non-Cloudflare stack detected (${nonCloudflareStack.label}); wrangler config is optional (non-blocking).`
        : 'Missing required wrangler config (checked workerConfig/wranglerConfig in aisaas.config.ts, wrangler.jsonc/json/toml, worker/wrangler.*, apps/*/wrangler.*, infra/*/wrangler.*).',
    ...(resolvedWrangler
      ? { details: { path: resolvedWrangler.relative } }
      : nonCloudflareStack.nonWorker
        ? {
            details: {
              non_cloudflare_stack: true,
              stack: nonCloudflareStack.label,
              advisory: true,
            },
          }
        : {}),
  })

  // 2. AppGraph + tracking funnel consistency
  const tier1VerifyWarnings: string[] = []
  const { graph, danglingFunnelEvents } = compileAppGraphWithDiagnostics(dir)
  const funnelConsistencyPassed =
    danglingFunnelEvents.length === 0 || isTier1LegacyTracking
  if (danglingFunnelEvents.length > 0 && isTier1LegacyTracking) {
    tier1VerifyWarnings.push(
      `Tier-1 legacy tracking (${resolvedTracking?.relative ?? 'custom script'}): downgraded ${danglingFunnelEvents.length} undeclared funnel event(s) to warning (${danglingFunnelEvents.map((d) => `${d.funnel_id}:${d.event_name}`).join(', ')}).`,
    )
  }
  checks.push({
    id: 'graph.funnel_tracking_consistency',
    passed: funnelConsistencyPassed,
    message:
      danglingFunnelEvents.length === 0
        ? `AppGraph valid (${graph.nodes.length} nodes, ${graph.edges.length} edges, 0 dangling funnel events).`
        : isTier1LegacyTracking
          ? `Warning (Tier-1 legacy tracking): ${danglingFunnelEvents.length} funnel event(s) not declared in ${resolvedTracking?.relative ?? 'shared/tracking.ts'} (non-blocking for adoption_tier: tier1): ${danglingFunnelEvents.map((d) => `${d.funnel_id}:${d.event_name}`).join(', ')}.`
          : `Dangling funnel event(s) missing from ${resolvedTracking?.relative ?? 'shared/tracking.ts'}: ${danglingFunnelEvents.map((d) => `${d.funnel_id}:${d.event_name}`).join(', ')}.`,
    details: {
      graph_digest: graph.graph_digest,
      dangling_funnel_events: danglingFunnelEvents,
      ...(isTier1LegacyTracking
        ? { adoption_tier: 'tier1', downgraded_to_warning: danglingFunnelEvents.length > 0 }
        : {}),
    },
  })

  // 2b. Static data-track / trackEvent(...) parity against declared tracking schema & funnel steps
  const strict = getBooleanFlag(ctx.flags, 'strict')
  const trackingParity = auditTrackingEventParity(dir)
  const trackingParityPassed =
    trackingParity.passed || !strict || isTier1LegacyTracking
  if (!trackingParity.passed && isTier1LegacyTracking) {
    tier1VerifyWarnings.push(
      `Tier-1 legacy tracking (${resolvedTracking?.relative ?? 'custom script'}, non-defineTracking): downgraded ${trackingParity.undeclared_events.length} custom event(s) to warning; same-origin /e or 1P forwarding ${hasTier1SameOriginOr1p ? 'detected' : 'not detected locally'}.`,
    )
  }
  checks.push({
    id: 'tracking.event_parity',
    passed: trackingParityPassed,
    message: trackingParity.passed
      ? `Static data-track / trackEvent() parity passed (${trackingParity.referenced_events.length} referenced event(s) matched ${trackingParity.declared_events.length} declared event(s)).`
      : isTier1LegacyTracking
        ? `Warning (Tier-1 legacy tracking, non-defineTracking): downgraded ${trackingParity.undeclared_events.length} custom event reference(s) to non-blocking warning (same-origin /e or 1P forwarding ${hasTier1SameOriginOr1p ? 'detected' : 'not detected locally'}).`
        : `Warning: ${trackingParity.undeclared_events.length} undeclared or misspelled tracking event reference(s)${strict ? ' (blocking under --strict)' : ''}: ${trackingParity.warnings.slice(0, 3).join('; ')}.`,
    details: {
      ...trackingParity,
      ...(isTier1LegacyTracking
        ? {
            adoption_tier: 'tier1',
            legacy_tracking_mode: true,
            same_origin_e_or_1p_detected: hasTier1SameOriginOr1p,
          }
        : {}),
    },
  })

  // 3. Env isolation & secret leakage
  const envResult = runEnvCheck(dir, targetEnv)
  const inferredSuffix = inferredEnvNotice ? ' (inferred from top-level wrangler vars)' : ''
  if (!resolvedWrangler && nonCloudflareStack.nonWorker) {
    const clientSecretLeaks = scanClientDirsForSecrets(dir)
    const nonWorkerEnvPassed = clientSecretLeaks.length === 0
    checks.push({
      id: 'env.isolation',
      passed: nonWorkerEnvPassed,
      ...(nonWorkerEnvPassed ? { status: 'warn' as const } : {}),
      message: nonWorkerEnvPassed
        ? `Non-Cloudflare stack (${nonCloudflareStack.label}): Wrangler binding isolation check skipped; 0 client bundle secret leaks detected.`
        : `Client bundle secret leak check failed (${clientSecretLeaks.length} finding(s)).`,
      details: clientSecretLeaks,
    })
  } else {
    checks.push({
      id: 'env.isolation',
      passed: envResult.passed,
      message: envResult.passed
        ? `Environment "${targetEnv}"${inferredSuffix} isolation & secret leakage checks passed.`
        : `Environment "${targetEnv}"${inferredSuffix} check failed (${envResult.findings.length} finding(s)).`,
      details: envResult.findings,
    })
  }

  // 4. SEO/GEO static guards
  const seoResult = auditProjectSeoGeo(dir)
  checks.push({
    id: 'seo.geo_guards',
    passed: seoResult.passed,
    message: seoResult.passed
      ? `All ${seoResult.total} SEO/GEO static guards passed.`
      : `SEO/GEO audit failed (${seoResult.failed_count}/${seoResult.total} failed).`,
    details: seoResult.checks.filter((c) => !c.passed),
  })

  const normalizeCapabilityAlias = (raw: string): string => {
    const lower = raw.trim().toLowerCase()
    if (lower === 'mcp_server') return 'mcp-server'
    if (lower === 'chrome-extension' || lower === 'chrome_extension') return 'extension'
    return raw.trim()
  }
  const profilePath = resolve(dir, '.aisaas/profile.yaml')
  const profile = existsSync(profilePath) ? parseYaml(readFileSync(profilePath, 'utf8')) : {}
  const names = Array.isArray(profile.capabilities)
    ? profile.capabilities.map((n) => normalizeCapabilityAlias(String(n)))
    : []
  const configPath = resolve(dir, 'aisaas.config.ts')
  const config = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  const configNames = Array.from(
    (config.match(/capabilities\s*:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/['"]([^'"]+)['"]/g),
    (m) => normalizeCapabilityAlias(m[1]!),
  )
  const capabilities = Array.from(new Set([...configNames, ...names])).map((name) =>
    capabilityReport(dir, name),
  )
  const hasConfigFile = existsSync(configPath)
  const hasProfileFile = existsSync(profilePath)
  const profileDeclaresCapabilities = Array.isArray(profile.capabilities)
  const hasTier1StaticSeoArtifacts = (() => {
    if (adoptionTier !== 'tier1') return false
    if (seoResult.passed) return true
    const seoDirs = ['public', 'site', 'dist', 'www', '.']
    for (const sub of seoDirs) {
      for (const fname of ['robots.txt', 'sitemap.xml', 'llms.txt']) {
        if (existsSync(resolve(dir, sub, fname))) return true
      }
    }
    return false
  })()
  const hasTier1BillingContract = (() => {
    if (adoptionTier !== 'tier1') return false
    const wranglerDir = resolvedWrangler ? dirname(resolvedWrangler.absolute) : null
    const billingCandidates = [
      ...(resolvedWrangler ? [resolvedWrangler.absolute] : []),
      ...(wranglerDir
        ? [
            resolve(wranglerDir, 'index.js'),
            resolve(wranglerDir, 'src', 'index.js'),
            resolve(wranglerDir, 'src', 'index.ts'),
          ]
        : []),
      resolve(dir, 'src', 'index.js'),
      resolve(dir, 'src', 'index.ts'),
      resolve(dir, 'worker', 'index.js'),
      resolve(dir, 'server', 'index.ts'),
      resolve(dir, 'schema.sql'),
    ]
    for (const p of billingCandidates) {
      if (!existsSync(p)) continue
      try {
        const txt = readFileSync(p, 'utf8')
        if (
          /\b(?:paddle|stripe|PACK_CHECKOUT|checkout|webhook|billing)\b/i.test(txt)
        ) {
          return true
        }
      } catch {
        // ignore
      }
    }
    return false
  })()
  for (const cap of capabilities) {
    const inConfig = hasConfigFile ? configNames.includes(cap.name) : true
    const inProfile = hasProfileFile
      ? profileDeclaresCapabilities
        ? names.includes(cap.name)
        : adoptionTier === 'tier1' && inConfig
      : true
    const isGuestCheckoutBilling =
      cap.name === 'billing' && !names.includes('auth') && !configNames.includes('auth')
    const installed = cap.state === 'installed' && inConfig && inProfile

    if (
      !installed &&
      adoptionTier === 'tier1' &&
      (cap.name === 'analytics' ||
        cap.name === 'seo' ||
        cap.name === 'billing' ||
        cap.name === 'auth' ||
        cap.name === 'ai' ||
        cap.name === 'mcp-server')
    ) {
      if (cap.name === 'analytics') {
        const tier1Verified = hasTier1SameOriginOr1p || Boolean(resolvedTracking)
        checks.push({
          id: 'capability.' + cap.name.replace(/-/g, '_'),
          passed: true,
          message: tier1Verified
            ? 'Tier-1 legacy analytics contract verified (same-origin /e or 1P telemetry forwarding).'
            : 'Advisory (Tier-1): full-stack first_party_events migration not required for adoption_tier: tier1; verify 1P /e forwarding in production.',
          details: {
            ...cap,
            in_config: configNames.includes(cap.name),
            in_profile: names.includes(cap.name),
            adoption_tier: 'tier1',
            tier1_contract_verified: tier1Verified,
            advisory: !tier1Verified,
          },
        })
        continue
      }
      if (cap.name === 'seo') {
        checks.push({
          id: 'capability.' + cap.name.replace(/-/g, '_'),
          passed: true,
          message: hasTier1StaticSeoArtifacts
            ? 'Tier-1 static/Worker SEO contract verified.'
            : 'Advisory (Tier-1): React FaqAccordion scaffold not required for adoption_tier: tier1; see seo.geo_guards for static SEO/GEO checks.',
          details: {
            ...cap,
            in_config: configNames.includes(cap.name),
            in_profile: names.includes(cap.name),
            adoption_tier: 'tier1',
            tier1_contract_verified: hasTier1StaticSeoArtifacts,
            advisory: !hasTier1StaticSeoArtifacts,
          },
        })
        continue
      }
      if (cap.name === 'billing' && hasTier1BillingContract) {
        checks.push({
          id: 'capability.' + cap.name.replace(/-/g, '_'),
          passed: true,
          message: isGuestCheckoutBilling
            ? 'Tier-1 guest-checkout billing contract verified (auth not required).'
            : 'Tier-1 billing contract verified.',
          details: {
            ...cap,
            in_config: configNames.includes(cap.name),
            in_profile: names.includes(cap.name),
            adoption_tier: 'tier1',
            tier1_contract_verified: true,
            guest_checkout_mode: isGuestCheckoutBilling,
          },
        })
        continue
      }
      if (cap.name === 'auth' || cap.name === 'ai' || cap.name === 'mcp-server') {
        const msg = `Warning (Tier-1): legacy repository layout skips standard full-stack template path check for '${cap.name}' (adoption_tier: tier1; align standard paths after Wave 2 migration).`
        tier1VerifyWarnings.push(msg)
        checks.push({
          id: 'capability.' + cap.name.replace(/-/g, '_'),
          passed: true,
          status: 'warn',
          message: msg,
          details: {
            ...cap,
            in_config: configNames.includes(cap.name),
            in_profile: names.includes(cap.name),
            adoption_tier: 'tier1',
            downgraded_to_warning: true,
            advisory: true,
            wave2_deferred: true,
          },
        })
        continue
      }
    }

    let failMessage = 'Missing implementation, dependency or inconsistent manifests.'
    let hint: string | undefined
    if (!installed) {
      if (cap.state === 'installed' && inConfig && !inProfile) {
        failMessage = `Manifest out of sync: '${cap.name}' is declared in aisaas.config.ts but missing from .aisaas/profile.yaml. Run 'aisaaskit project add ${cap.name}' to sync.`
        hint = `aisaaskit project add ${cap.name}`
      } else if (cap.state === 'installed' && !inConfig && inProfile) {
        failMessage = `Manifest out of sync: '${cap.name}' is in .aisaas/profile.yaml but missing from aisaas.config.ts. Run 'aisaaskit project add ${cap.name}' to sync.`
        hint = `aisaaskit project add ${cap.name}`
      }
    }
    checks.push({
      id: 'capability.' + cap.name.replace(/-/g, '_'),
      passed: installed,
      message: installed
        ? isGuestCheckoutBilling
          ? 'Static installation verified (guest-checkout mode: auth not enabled). Provider connectivity not tested.'
          : 'Static installation verified. Provider connectivity not tested.'
        : failMessage,
      details: {
        ...cap,
        in_config: configNames.includes(cap.name),
        in_profile: names.includes(cap.name),
        ...(isGuestCheckoutBilling ? { guest_checkout_mode: true } : {}),
        ...(hint ? { hint } : {}),
      },
    })
  }
  const url = getStringFlag(ctx.flags, 'url')
  if (url) {
    try {
      const runtime = await probeCapabilities(url, graph.project_id, targetEnv, names)
      checks.push({
        id: 'runtime.configuration',
        passed: runtime.configured,
        message: 'Read-only configuration probe. Run project qa walkthrough --journey to test behavior.',
        details: runtime,
      })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      checks.push({
        id: 'runtime.configuration',
        passed: false,
        message: `Worker, project, environment or capability endpoint mismatch: ${detail}`,
      })
    }
  }
  // 4b. Agent wildcard route delegation check (non-blocking warning when server/agent.ts omits /api/agent/* and /runs/)
  const agentServerPath = resolve(dir, 'server', 'agent.ts')
  const agentRoutingWarnings: string[] = []
  if (existsSync(agentServerPath)) {
    const routingAudit = inspectAgentWildcardRouting(readFileSync(agentServerPath, 'utf8'))
    if (routingAudit.warning) {
      agentRoutingWarnings.push(routingAudit.warning)
    }
    checks.push({
      id: 'agent.wildcard_routing',
      passed: true,
      message: routingAudit.warning
        ? `Warning: ${routingAudit.warning}`
        : routingAudit.has_wildcard_delegation
          ? "server/agent.ts delegates '/api/agent/*' wildcard routes to handlers.handleRequest."
          : 'server/agent.ts mounts /api/agent/runs/ endpoints.',
      details: {
        code: 'agent_wildcard_routing',
        wildcard_routing: routingAudit.has_wildcard_delegation,
        has_runs_routes: routingAudit.has_runs_endpoints,
        warning: routingAudit.warning,
      },
    })
  }

  const capabilityWarnings = capabilities.flatMap((cap) => {
    const rec = cap as { warnings?: unknown }
    return Array.isArray(rec.warnings)
      ? rec.warnings.filter((w): w is string => typeof w === 'string')
      : []
  })

  // 5. SDK dual-line version policy check (min_required hard block, recommended warning)
  const sdkPolicy = inspectProjectSdkVersions(dir)
  checks.push({
    id: 'sdk.version_policy',
    passed: sdkPolicy.report.passed,
    message:
      sdkPolicy.report.status === 'up_to_date'
        ? `SDK version compliant (policy: ${sdkPolicy.policy_source}).`
        : sdkPolicy.report.status === 'warn_recommended'
          ? `SDK below recommended line (non-blocking): ${sdkPolicy.report.warnings.join('; ')}`
          : `SDK version blocked: ${sdkPolicy.report.violations.join('; ')}`,
    details: sdkPolicy.report,
  })

  // 6. SDK main-path wiring audit (shadowed primitives & dead wrappers hard block; duplicates warn unless --strict)
  const sdkWiring = auditSdkMainPathWiring(dir, { strict })
  const sdkWiringFailureParts: string[] = []
  if (sdkWiring.shadowed_primitives.length > 0) {
    sdkWiringFailureParts.push(
      `shadowed primitive(s): ${sdkWiring.shadowed_primitives.map((f) => `${f.file} (${f.symbol})`).join(', ')}`,
    )
  }
  if (sdkWiring.dead_sdk_wrappers.length > 0) {
    sdkWiringFailureParts.push(
      `dead SDK wrapper(s): ${sdkWiring.dead_sdk_wrappers.map((f) => f.file).join(', ')}`,
    )
  }
  if (strict && sdkWiring.hand_written_duplicates.length > 0) {
    sdkWiringFailureParts.push(
      `hand-written duplicate(s) under --strict: ${sdkWiring.hand_written_duplicates.map((f) => `${f.file} (${f.kind})`).join(', ')}`,
    )
  }
  checks.push({
    id: 'sdk.wiring_audit',
    passed: sdkWiring.passed,
    message: sdkWiring.skipped
      ? 'SDK wiring audit skipped (project does not declare @aisaaskit/core or @aisaaskit/kit).'
      : sdkWiring.passed
        ? sdkWiring.hand_written_duplicates.length > 0
          ? `SDK wiring audit passed (${sdkWiring.used_subpaths.length} subpath(s) used, ${sdkWiring.hand_written_duplicates.length} hand-written duplicate warning(s)).`
          : `SDK wiring audit passed (${sdkWiring.used_subpaths.length} subpath(s) used, 0 shadowed primitives, 0 dead wrappers).`
        : `SDK wiring audit failed: ${sdkWiringFailureParts.join('; ')}.`,
    details: sdkWiring,
  })

  // 7. Managed vs ejected kit modules (ejected = warn; P1 security gap in an ejected copy blocks only under --strict)
  const managedModules = detectManagedModules(dir)
  const ejectedModules = managedModules.modules.filter((m) => m.status === 'ejected')
  const p1Gaps = managedModules.p1_security_gaps
  const managedModuleWarnings = ejectedModules.map(describeEjectedModule)
  checks.push({
    id: 'sdk.managed_modules',
    passed: !(strict && p1Gaps.length > 0),
    message:
      ejectedModules.length === 0
        ? `No ejected kit modules (managed: ${managedModules.summary.managed.join(', ') || 'none'}).`
        : p1Gaps.length > 0
          ? `Ejected module(s) with P1 security gap(s)${strict ? '' : ' (warning; blocking under --strict)'}: ${p1Gaps.map((g) => `${g.module} ${g.ticket} in ${g.file}`).join(', ')}.`
          : `Warning: ${ejectedModules.length} ejected module(s) will NOT receive SDK fixes automatically: ${managedModules.summary.ejected.join(', ')}.`,
    details: managedModules,
  })

  // 8. Credits & Billing Governance static guards (pricing ladder monotonicity, credits cron maintenance, custom-domain CSP beacon)
  const pricingLadder = auditPricingLadderMonotonicity(dir)
  checks.push({
    id: 'billing.pricing_ladder_monotonic',
    passed: pricingLadder.passed,
    message: pricingLadder.message,
    details: pricingLadder,
  })

  const wranglerNamedEnvCrons = inspectWranglerNamedEnvCrons(dir)
  checks.push({
    id: 'wrangler.named_env_crons',
    passed: wranglerNamedEnvCrons.passed,
    message: wranglerNamedEnvCrons.message,
    details: wranglerNamedEnvCrons,
  })

  const headerContainerConsistency = auditHeaderContainerConsistency(dir)
  checks.push({
    id: 'layout.consistent_header_container',
    passed: headerContainerConsistency.passed,
    message: headerContainerConsistency.message,
    details: headerContainerConsistency,
  })

  const creditsCron = auditCreditsCronMaintenance(dir)
  checks.push({
    id: 'credits.cron_maintenance_wired',
    passed: creditsCron.passed,
    message: creditsCron.message,
    details: creditsCron,
  })

  const cfInsightsCsp = auditCloudflareInsightsCsp(dir)
  checks.push({
    id: 'csp.cloudflare_insights_custom_domain',
    passed: cfInsightsCsp.passed,
    message: cfInsightsCsp.message,
    details: cfInsightsCsp,
  })

  // 9. Journey YAML sample payload vs Zod input schema alignment check
  const journeySchemaAlignment = auditJourneySchemaAlignment(dir)
  checks.push({
    id: 'journey.schema_alignment',
    passed: journeySchemaAlignment.passed,
    message: journeySchemaAlignment.message,
    details: journeySchemaAlignment,
  })

  // 10. Runtime .aisaas/ gitignore hygiene check (keeps .aisaas/profile.yaml tracked)
  const runtimeGitignore = ensureAisaasRuntimeGitignore(dir, { dryRun: true })
  const runtimeGitignoreApplicable =
    runtimeGitignore.existed || existsSync(resolve(dir, '.git'))
  checks.push({
    id: 'git.runtime_gitignore',
    passed: !runtimeGitignoreApplicable || !runtimeGitignore.changed,
    message: !runtimeGitignoreApplicable
      ? 'Skipped (.gitignore and .git not present in target directory).'
      : !runtimeGitignore.changed
        ? 'Runtime .aisaas/ artifacts are properly ignored in .gitignore (keeping .aisaas/profile.yaml tracked).'
        : `Missing AISaaS runtime ignore entries in .gitignore: ${runtimeGitignore.added.join(', ')}. Add them or run \`aisaaskit project adopt --dir .\` (keeping .aisaas/profile.yaml tracked).`,
    details: {
      applicable: runtimeGitignoreApplicable,
      ...runtimeGitignore,
    },
  })

  // 11. Pinned IndexNow key immutability guard
  const allowIndexNowRotation = getBooleanFlag(ctx.flags, 'allow-indexnow-key-rotation')
  const indexNowPin = auditIndexNowKeyPinned(dir, { allowRotation: allowIndexNowRotation })
  checks.push({
    id: indexNowPin.id,
    passed: indexNowPin.passed,
    message: indexNowPin.message,
    details: indexNowPin,
  })

  // 12. Static Edge security & Wrangler production hygiene guards
  const noCfRedirectError = auditNoCfRedirectError(dir)
  checks.push({
    id: noCfRedirectError.id,
    passed: noCfRedirectError.passed,
    message: noCfRedirectError.message,
    details: noCfRedirectError,
  })

  const noUntrustedXff = auditNoUntrustedXff(dir)
  checks.push({
    id: noUntrustedXff.id,
    passed: noUntrustedXff.passed,
    message: noUntrustedXff.message,
    details: noUntrustedXff,
  })

  const wranglerProdHygiene = auditWranglerProdHygiene(dir)
  checks.push({
    id: wranglerProdHygiene.id,
    passed: wranglerProdHygiene.passed,
    message: wranglerProdHygiene.message,
    details: wranglerProdHygiene,
  })

  const noUnguardedD1Like = auditNoUnguardedD1Like(dir)
  checks.push({
    id: noUnguardedD1Like.id,
    passed: noUnguardedD1Like.passed,
    message: noUnguardedD1Like.message,
    details: noUnguardedD1Like,
  })

  const noBareNewDate = auditNoBareNewDate(dir)
  checks.push({
    id: noBareNewDate.id,
    passed: noBareNewDate.passed,
    message: noBareNewDate.message,
    details: noBareNewDate,
  })

  // 13. Local SDK version drift & --security patch enforcement
  const securityMode = getBooleanFlag(ctx.flags, 'security')
  const localSdkDrift = auditLocalSdkVersionDrift(dir, { security: securityMode })
  checks.push({
    id: localSdkDrift.id,
    passed: localSdkDrift.passed,
    message: localSdkDrift.message,
    details: localSdkDrift,
  })

  const effectiveTrackingParity = isTier1LegacyTracking
    ? {
        ...trackingParity,
        passed: true,
        legacy_tracking_mode: true,
        advisory_only: !trackingParity.passed,
      }
    : trackingParity
  const normalizedChecks = withNormalizedCheckStatus(checks)
  const passed = normalizedChecks.every((c) => c.passed)
  const payload = {
    dir,
    project_id: graph.project_id,
    target_env: targetEnv,
    ...(inferredEnvNotice ? { inferred_env_notice: inferredEnvNotice } : {}),
    graph_digest: graph.graph_digest,
    passed,
    sdk_version_status: sdkPolicy.report.status,
    sdk_wiring: sdkWiring,
    tracking_parity: effectiveTrackingParity,
    managed_modules: managedModules,
    capabilities,
    scope:url?'configuration':'static',
    passed_count: normalizedChecks.filter((c) => c.passed).length,
    failed_count: normalizedChecks.filter((c) => !c.passed).length,
    checks: normalizedChecks,
  }

  if (!passed) {
    const isOnlySdkBlocked =
      !sdkPolicy.report.passed &&
      checks
        .filter((c) => !c.passed)
        .every((c) => c.id === 'sdk.version_policy' || c.id === 'sdk.local_version_drift')
    return gateFailedResult(
      APP_VERIFY_SPEC.id,
      payload,
      isOnlySdkBlocked
        ? `project verify blocked: ${sdkPolicy.report.violations.join('; ')}`
        : `project verify failed (${payload.failed_count} check(s) failed).`,
      isOnlySdkBlocked ? 'SDK_VERSION_BELOW_MIN_REQUIRED' : 'APP_VERIFY_FAILED',
      isOnlySdkBlocked
        ? (sdkPolicy.report.recommended_action ?? 'Run `aisaaskit project upgrade --apply`.')
        : !sdkWiring.passed
          ? 'Import { defineAction } from @aisaaskit/core and wire server/kit.ts & web/src/lib/tracker.ts from active application code.'
          : strict && p1Gaps.length > 0
            ? `Fix the P1 gap(s) in the ejected copy or adopt the kit module: ${Array.from(new Set(p1Gaps.map((g) => `aisaaskit project adopt ${g.module} --dry-run --dir ${dir}`))).join('; ')}`
            : !wranglerNamedEnvCrons.passed
              ? wranglerNamedEnvCrons.hint
              : undefined,
      inferredEnvNotice ? { notices: [inferredEnvNotice] } : undefined,
    )
  }
  return okResult(APP_VERIFY_SPEC.id, payload, {
    verdict: 'passed',
    notices: Array.from(
      new Set([
        ...(inferredEnvNotice ? [inferredEnvNotice] : []),
        ...sdkPolicy.report.warnings,
        ...sdkWiring.warnings,
        ...tier1VerifyWarnings,
        ...(isTier1LegacyTracking ? [] : trackingParity.warnings),
        ...managedModuleWarnings,
        ...capabilityWarnings,
        ...agentRoutingWarnings,
        ...(creditsCron.warnings ?? []),
        ...(indexNowPin.overridden ? [indexNowPin.message] : []),
        ...(localSdkDrift.passed && localSdkDrift.drift_findings.length > 0
          ? [localSdkDrift.message]
          : []),
      ]),
    ),
  })
}

const ROUTE_CONDITIONAL_MAX_WIDTH_RE =
  /(?:pathname|isStudioRoute|isHome(?:Route|Page)?)\s*(?:===|!==|\?)\s*[^;\n]*max-w-(?:\[[^\]]+\]|[a-z0-9]+)/i

function extractContainerMaxWidthClass(source: string): string | null {
  const m = source.match(
    /(?:^|[\s'"`])(max-w-(?:\[[^\]]+\]|(?:xs|sm|md|lg|xl|[2-7]xl|screen-[a-z0-9]+)))(?=$|[\s'"`])/,
  )
  return m ? m[1]! : null
}

/**
 * Static guardrail preventing cross-route horizontal header/footer jumps caused by
 * route-conditional container widths (e.g. `pathname === '/' ? 'max-w-[1400px]' : 'max-w-6xl'`)
 * or mismatched header/footer max-width classes.
 */
export function auditHeaderContainerConsistency(
  projectDir: string,
): HeaderContainerConsistencyAudit {
  const candidates = [
    'web/src/components/SiteHeader.tsx',
    'web/src/components/SiteHeader.jsx',
    'web/src/components/SiteFooter.tsx',
    'web/src/components/SiteFooter.jsx',
  ]
  const checkedFiles: string[] = []
  const conditionalWidthFiles: string[] = []
  let headerMaxWidthClass: string | null = null
  let footerMaxWidthClass: string | null = null

  for (const rel of candidates) {
    const abs = resolve(projectDir, rel)
    if (!existsSync(abs)) continue
    checkedFiles.push(rel)
    const content = readFileSync(abs, 'utf8')
    if (ROUTE_CONDITIONAL_MAX_WIDTH_RE.test(content)) {
      conditionalWidthFiles.push(rel)
    }
    const maxW = extractContainerMaxWidthClass(content)
    if (rel.includes('SiteHeader')) headerMaxWidthClass = maxW
    if (rel.includes('SiteFooter')) footerMaxWidthClass = maxW
  }

  let hasScrollbarGutterStable: boolean | null = null
  for (const cssRel of ['web/src/styles/globals.css', 'web/src/index.css', 'src/styles/globals.css']) {
    const abs = resolve(projectDir, cssRel)
    if (!existsSync(abs)) continue
    const css = readFileSync(abs, 'utf8')
    hasScrollbarGutterStable = /scrollbar-gutter\s*:\s*stable/i.test(css)
    break
  }

  if (checkedFiles.length === 0) {
    return {
      passed: true,
      checked_files: [],
      conditional_width_files: [],
      header_max_width_class: null,
      footer_max_width_class: null,
      has_scrollbar_gutter_stable: hasScrollbarGutterStable,
      message: 'Skipped (no SiteHeader/SiteFooter components detected).',
    }
  }

  const mismatchedHeaderFooter =
    Boolean(headerMaxWidthClass && footerMaxWidthClass) &&
    headerMaxWidthClass !== footerMaxWidthClass

  if (conditionalWidthFiles.length > 0 || mismatchedHeaderFooter) {
    const reasons: string[] = []
    if (conditionalWidthFiles.length > 0) {
      reasons.push(
        `route-conditional container max-width in ${conditionalWidthFiles.join(', ')} (causes horizontal header/nav jump when switching menus)`,
      )
    }
    if (mismatchedHeaderFooter) {
      reasons.push(
        `SiteHeader (${headerMaxWidthClass}) and SiteFooter (${footerMaxWidthClass}) use different container max-width classes`,
      )
    }
    return {
      passed: false,
      checked_files: checkedFiles,
      conditional_width_files: conditionalWidthFiles,
      header_max_width_class: headerMaxWidthClass,
      footer_max_width_class: footerMaxWidthClass,
      has_scrollbar_gutter_stable: hasScrollbarGutterStable,
      message: `Inconsistent cross-route header/footer container width: ${reasons.join('; ')}.`,
      remediation:
        'Use one uniform container max-width (e.g. max-w-[1280px]) across SiteHeader, SiteFooter, and non-portal <main> routes, and add `html { scrollbar-gutter: stable; }` in globals.css.',
    }
  }

  const gutterNote =
    hasScrollbarGutterStable === false
      ? ' (advisory: add `html { scrollbar-gutter: stable; }` in globals.css to prevent vertical scrollbar layout shift)'
      : ''
  return {
    passed: true,
    checked_files: checkedFiles,
    conditional_width_files: [],
    header_max_width_class: headerMaxWidthClass,
    footer_max_width_class: footerMaxWidthClass,
    has_scrollbar_gutter_stable: hasScrollbarGutterStable,
    message: `Header/footer container max-width is consistent across routes (${headerMaxWidthClass ?? footerMaxWidthClass ?? 'fluid'})${gutterNote}.`,
  }
}
