import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, posix, relative, resolve } from 'node:path'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import { resolveAllWranglerConfigPaths } from '../../core/project-paths.js'
import {
  inspectWranglerNamedEnvCronsForFile,
  WRANGLER_NAMED_ENV_CRONS_HINT,
  type WranglerNamedCronEnv,
} from '../../core/wrangler.js'
import { parseJsonc } from '../../core/yaml.js'
import { inspectWranglerEnvironments, stripJsoncCommentsAndTrailingCommas } from './env/index.js'

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs'])
const SKIP_DIRS = new Set(['node_modules', 'dist', '.astro', '.git', 'migrations', '__tests__'])

export interface SourceFileEntry {
  relPath: string
  absPath: string
  raw: string
  stripped: string
}

export function collectGovernanceSourceFiles(projectDir: string): SourceFileEntry[] {
  const root = resolve(projectDir)
  const searchRoots = ['shared', 'server', 'worker', 'src']
  const out: SourceFileEntry[] = []

  const visit = (dir: string, depth: number) => {
    if (depth > 5 || !existsSync(dir)) return
    let entries: string[]
    try {
      entries = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue
      const full = join(dir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        visit(full, depth + 1)
      } else if (st.isFile()) {
        const ext = extname(entry)
        if (!CODE_EXTS.has(ext)) continue
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry)) continue
        try {
          const raw = readFileSync(full, 'utf8')
          const relPath = relative(root, full).split('\\').join(posix.sep)
          out.push({
            relPath,
            absPath: full,
            raw,
            stripped: stripJsCommentsPreservingLines(raw),
          })
        } catch {
          // ignore unreadable file
        }
      }
    }
  }

  for (const sub of searchRoots) {
    visit(resolve(root, sub), 0)
  }
  return out
}

function collectMigrationSqlFiles(projectDir: string): string[] {
  const root = resolve(projectDir)
  const dirs = [
    resolve(root, 'database', 'migrations'),
    resolve(root, 'worker', 'migrations'),
    resolve(root, 'migrations'),
  ]
  const texts: string[] = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    try {
      for (const entry of readdirSync(dir).sort()) {
        if (!entry.endsWith('.sql')) continue
        texts.push(readFileSync(join(dir, entry), 'utf8'))
      }
    } catch {
      // ignore
    }
  }
  const baselineSchema = resolve(root, 'worker', 'schema.sql')
  if (existsSync(baselineSchema)) {
    try {
      texts.push(readFileSync(baselineSchema, 'utf8'))
    } catch {
      // ignore
    }
  }
  return texts
}

function buildNumericConstMap(source: string): Map<string, number> {
  const map = new Map<string, number>()
  const re = /\b(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*number)?\s*=\s*(\d[\d_]*)\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) {
    const num = Number(m[2]!.replace(/_/g, ''))
    if (Number.isFinite(num)) {
      map.set(m[1]!, num)
    }
  }
  return map
}

function resolveNumericExpr(raw: string | undefined, constMap: Map<string, number>): number | null {
  if (!raw) return null
  const cleaned = raw.trim().replace(/\s+as\s+const\b/g, '').trim()
  if (/^\d[\d_]*$/.test(cleaned)) {
    const val = Number(cleaned.replace(/_/g, ''))
    return Number.isFinite(val) ? val : null
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
    const fromMap = constMap.get(cleaned)
    return fromMap !== undefined ? fromMap : null
  }
  return null
}

function unquoteStringLiteral(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\s+as\s+const\b/g, '').trim()
  const m = /^(['"`])([^'"`]+)\1$/.exec(trimmed)
  return m ? m[2]! : null
}

/**
 * Extracts direct top-level `key: value` entries from the interior of a JS/TS object literal.
 */
function extractTopLevelObjectProps(body: string): Map<string, string> {
  const props = new Map<string, string>()
  const len = body.length
  let i = 0
  let depthBrace = 0
  let depthBracket = 0
  let depthParen = 0
  let quote: string | null = null
  let escaped = false
  let segmentStart = 0

  const commitSegment = (endIdx: number) => {
    const seg = body.slice(segmentStart, endIdx).trim()
    if (!seg) return
    // Find top-level colon in segment
    let colIdx = -1
    let q: string | null = null
    let esc = false
    for (let k = 0; k < seg.length; k++) {
      const ch = seg[k]!
      if (q) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === q) q = null
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        q = ch
        continue
      }
      if (ch === ':') {
        colIdx = k
        break
      }
    }
    if (colIdx <= 0) return
    const keyRaw = seg.slice(0, colIdx).trim()
    const key = keyRaw.replace(/^['"]|['"]$/g, '')
    if (!/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key)) return
    const val = seg.slice(colIdx + 1).trim()
    if (val) props.set(key, val)
  }

  for (; i < len; i++) {
    const ch = body[i]!
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') depthBrace++
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1)
    else if (ch === '[') depthBracket++
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === '(') depthParen++
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === ',' && depthBrace === 0 && depthBracket === 0 && depthParen === 0) {
      commitSegment(i)
      segmentStart = i + 1
    }
  }
  commitSegment(len)
  return props
}

interface ScannedObjectLiteralEntry {
  body: string
  outerKey: string | null
}

function scanObjectLiteralEntries(source: string): ScannedObjectLiteralEntry[] {
  const entries: ScannedObjectLiteralEntry[] = []
  const stack: number[] = []
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') {
      stack.push(i)
    } else if (ch === '}') {
      const start = stack.pop()
      if (start !== undefined) {
        const inner = source.slice(start + 1, i)
        if ((inner.includes('amountCents') || inner.includes('credits')) && inner.length <= 2500) {
          const prefix = source.slice(Math.max(0, start - 120), start)
          const propKeyMatch =
            /(?:^|[{,;\r\n])\s*(?:['"]([A-Za-z_$][A-Za-z0-9_$-]*)['"]|([A-Za-z_$][A-Za-z0-9_$]*))\s*:\s*$/.exec(
              prefix,
            )
          const outerKey = propKeyMatch ? (propKeyMatch[1] ?? propKeyMatch[2] ?? null) : null
          entries.push({ body: inner, outerKey })
        }
      }
    }
  }
  return entries
}

// ---------------------------------------------------------------------------
// 1. billing.pricing_ladder_monotonic
// ---------------------------------------------------------------------------

export interface DetectedCreditPlanPricing {
  id: string
  kind: 'subscription' | 'topup'
  amountCents: number
  credits: number
  usdPerCredit: number
  file: string
}

export interface PricingLadderInversion {
  topupId: string
  topupAmountCents: number
  topupCredits: number
  topupUsdPerCredit: number
  subscriptionId: string
  subscriptionAmountCents: number
  subscriptionCredits: number
  subscriptionUsdPerCredit: number
  message: string
}

export interface PricingLadderAuditResult {
  applicable: boolean
  passed: boolean
  skipped: boolean
  subscriptions: DetectedCreditPlanPricing[]
  topups: DetectedCreditPlanPricing[]
  inversions: PricingLadderInversion[]
  message: string
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

function formatUsdPerCredit(usd: number): string {
  return `$${usd.toFixed(4)}/credit`
}

export function auditPricingLadderMonotonicityFromSources(
  files: readonly Pick<SourceFileEntry, 'relPath' | 'stripped'>[],
): PricingLadderAuditResult {
  const combinedSource = files.map((f) => f.stripped).join('\n')
  const globalConstMap = buildNumericConstMap(combinedSource)

  // Index shared plan metadata literals (e.g. PRICING_PLANS.proMonthly = { id: 'pro_monthly', mode: 'subscription', amountCents: 1900, credits: 2000 })
  // Always prioritize shared/ files before server/ so local server objects never shadow shared/pricing.ts.
  const filesForMetaIndex = [...files].sort((a, b) => {
    const aShared = /(?:^|\/)shared\//.test(a.relPath) ? 0 : 1
    const bShared = /(?:^|\/)shared\//.test(b.relPath) ? 0 : 1
    return aShared - bShared
  })

  interface IndexedPlanMeta {
    id: string | null
    mode: string | null
    amountCents: number | null
    credits: number | null
  }

  const planMetaByKey = new Map<string, IndexedPlanMeta>()
  for (const file of filesForMetaIndex) {
    if (!file.stripped.includes('amountCents') && !file.stripped.includes('credits')) continue
    const constMap = new Map([...globalConstMap, ...buildNumericConstMap(file.stripped)])
    for (const { body, outerKey } of scanObjectLiteralEntries(file.stripped)) {
      const props = extractTopLevelObjectProps(body)
      const id = unquoteStringLiteral(props.get('id'))
      const rawAmount = resolveNumericExpr(props.get('amountCents'), constMap)
      const amountCents = rawAmount && rawAmount > 0 ? rawAmount : null
      let rawCredits = resolveNumericExpr(props.get('credits'), constMap)
      if (!rawCredits) {
        const grantsExpr = props.get('grants')
        if (grantsExpr && grantsExpr.startsWith('{') && grantsExpr.endsWith('}')) {
          const grantProps = extractTopLevelObjectProps(grantsExpr.slice(1, -1))
          rawCredits = resolveNumericExpr(grantProps.get('credits'), constMap)
        }
      }
      const credits = rawCredits && rawCredits > 0 ? rawCredits : null
      if (!amountCents && !credits) continue

      const mode = unquoteStringLiteral(props.get('mode'))
      const meta: IndexedPlanMeta = {
        id: id ?? outerKey,
        mode,
        amountCents,
        credits,
      }
      const keys = new Set<string>()
      if (outerKey) keys.add(outerKey)
      if (id) keys.add(id)
      for (const key of keys) {
        const existing = planMetaByKey.get(key)
        if (!existing) {
          planMetaByKey.set(key, { ...meta })
        } else {
          if (!existing.id && meta.id) existing.id = meta.id
          if (!existing.mode && meta.mode) existing.mode = meta.mode
          if (!existing.amountCents && meta.amountCents) existing.amountCents = meta.amountCents
          if (!existing.credits && meta.credits) existing.credits = meta.credits
        }
      }
    }
  }

  const resolveDottedPlanMeta = (raw: string | undefined) => {
    if (!raw) return null
    const cleaned = raw.trim().replace(/\s+as\s+const\b/g, '').trim()
    const m = /^[A-Za-z_$][A-Za-z0-9_$]*\.([A-Za-z_$][A-Za-z0-9_$]*)\.([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(
      cleaned,
    )
    if (!m) return null
    const meta = planMetaByKey.get(m[1]!)
    if (!meta) return null
    return { meta, prop: m[2]! }
  }

  const subscriptions: DetectedCreditPlanPricing[] = []
  const topups: DetectedCreditPlanPricing[] = []
  const seen = new Set<string>()

  const pushPlan = (entry: DetectedCreditPlanPricing) => {
    const key = `${entry.kind}:${entry.id}:${entry.amountCents}:${entry.credits}`
    if (seen.has(key)) return
    seen.add(key)
    if (entry.kind === 'subscription') subscriptions.push(entry)
    else topups.push(entry)
  }

  for (const file of files) {
    if (!file.stripped.includes('amountCents')) continue
    const constMap = new Map([...globalConstMap, ...buildNumericConstMap(file.stripped)])
    for (const { body, outerKey } of scanObjectLiteralEntries(file.stripped)) {
      if (!body.includes('amountCents')) continue
      const props = extractTopLevelObjectProps(body)
      let amountCents = resolveNumericExpr(props.get('amountCents'), constMap)
      if (!amountCents) {
        const dottedAmount = resolveDottedPlanMeta(props.get('amountCents'))
        if (dottedAmount && dottedAmount.prop === 'amountCents' && dottedAmount.meta.amountCents) {
          amountCents = dottedAmount.meta.amountCents
        }
      }
      if (!amountCents || amountCents <= 0) continue

      let credits = resolveNumericExpr(props.get('credits'), constMap)
      if (!credits) {
        const dottedCredits = resolveDottedPlanMeta(props.get('credits'))
        if (dottedCredits && dottedCredits.prop === 'credits' && dottedCredits.meta.credits) {
          credits = dottedCredits.meta.credits
        }
      }
      if (!credits) {
        const grantsExpr = props.get('grants')
        if (grantsExpr && grantsExpr.startsWith('{') && grantsExpr.endsWith('}')) {
          const grantProps = extractTopLevelObjectProps(grantsExpr.slice(1, -1))
          credits = resolveNumericExpr(grantProps.get('credits'), constMap)
          if (!credits) {
            const dottedGrantCredits = resolveDottedPlanMeta(grantProps.get('credits'))
            if (
              dottedGrantCredits &&
              dottedGrantCredits.prop === 'credits' &&
              dottedGrantCredits.meta.credits
            ) {
              credits = dottedGrantCredits.meta.credits
            }
          }
        }
      }
      if (!credits || credits <= 0) continue

      const dottedId = resolveDottedPlanMeta(props.get('id'))
      const id =
        unquoteStringLiteral(props.get('id')) ??
        (dottedId && dottedId.prop === 'id' ? dottedId.meta.id : null) ??
        outerKey ??
        'unnamed_plan'
      const dottedMode = resolveDottedPlanMeta(props.get('mode'))
      const mode =
        unquoteStringLiteral(props.get('mode')) ??
        (dottedMode && dottedMode.prop === 'mode' ? dottedMode.meta.mode : null)
      const grantsProRaw = props.get('grantsPro')?.trim()
      const grantsProFalse = grantsProRaw === 'false'

      if (mode === 'subscription') {
        pushPlan({
          id,
          kind: 'subscription',
          amountCents,
          credits,
          usdPerCredit: amountCents / 100 / credits,
          file: file.relPath,
        })
      } else if (
        mode === 'one_time' &&
        (grantsProFalse || /(?:credit|pack|topup|top_up|bundle)/i.test(id))
      ) {
        pushPlan({
          id,
          kind: 'topup',
          amountCents,
          credits,
          usdPerCredit: amountCents / 100 / credits,
          file: file.relPath,
        })
      }
    }
  }

  // Fallback for legacy constant-based pricing definitions (e.g. PRO_MONTHLY_PRICE_CENTS + CREDITS_PACK_PRICE_CENTS)
  const firstConst = (names: readonly string[]): number | null => {
    for (const name of names) {
      const v = globalConstMap.get(name)
      if (v !== undefined && v > 0) return v
    }
    return null
  }

  if (subscriptions.length === 0) {
    const subCents = firstConst([
      'PRO_MONTHLY_PRICE_CENTS',
      'PRO_PRICE_CENTS',
      'SUBSCRIPTION_PRICE_CENTS',
      'MONTHLY_PRICE_CENTS',
    ])
    const subCredits = firstConst([
      'PRO_MONTHLY_CREDITS',
      'PRO_CREDITS',
      'SUBSCRIPTION_CREDITS',
      'MONTHLY_CREDITS',
    ])
    if (subCents && subCredits) {
      pushPlan({
        id: 'pro_monthly',
        kind: 'subscription',
        amountCents: subCents,
        credits: subCredits,
        usdPerCredit: subCents / 100 / subCredits,
        file: '(constants)',
      })
    }
  }

  if (topups.length === 0) {
    const packCents = firstConst([
      'CREDITS_PACK_PRICE_CENTS',
      'TOPUP_PRICE_CENTS',
      'TOPUP_PACK_PRICE_CENTS',
      'CREDIT_PACK_PRICE_CENTS',
    ])
    const packCredits = firstConst([
      'CREDITS_PACK_CREDITS',
      'CREDITS_PACK_AMOUNT',
      'TOPUP_CREDITS',
      'TOPUP_PACK_CREDITS',
      'CREDIT_PACK_CREDITS',
    ])
    if (packCents && packCredits) {
      pushPlan({
        id: 'credits_pack',
        kind: 'topup',
        amountCents: packCents,
        credits: packCredits,
        usdPerCredit: packCents / 100 / packCredits,
        file: '(constants)',
      })
    }
  }

  if (subscriptions.length === 0 || topups.length === 0) {
    return {
      applicable: false,
      passed: true,
      skipped: true,
      subscriptions,
      topups,
      inversions: [],
      message:
        'Skipped pricing-ladder check (project does not define both a credit-bearing recurring subscription and a top-up/credits_pack plan).',
    }
  }

  const inversions: PricingLadderInversion[] = []
  for (const sub of subscriptions) {
    for (const pack of topups) {
      if (pack.usdPerCredit + 1e-9 < sub.usdPerCredit) {
        inversions.push({
          topupId: pack.id,
          topupAmountCents: pack.amountCents,
          topupCredits: pack.credits,
          topupUsdPerCredit: Number(pack.usdPerCredit.toFixed(6)),
          subscriptionId: sub.id,
          subscriptionAmountCents: sub.amountCents,
          subscriptionCredits: sub.credits,
          subscriptionUsdPerCredit: Number(sub.usdPerCredit.toFixed(6)),
          message: `MRR cannibalization: permanent top-up "${pack.id}" (${formatUsd(pack.amountCents)} / ${pack.credits} cr = ${formatUsdPerCredit(pack.usdPerCredit)}) is cheaper per credit than recurring subscription "${sub.id}" (${formatUsd(sub.amountCents)} / ${sub.credits} cr = ${formatUsdPerCredit(sub.usdPerCredit)}).`,
        })
      }
    }
  }

  if (inversions.length > 0) {
    return {
      applicable: true,
      passed: false,
      skipped: false,
      subscriptions,
      topups,
      inversions,
      message: inversions.map((inv) => inv.message).join(' '),
    }
  }

  const minTopup = topups.reduce((a, b) => (a.usdPerCredit <= b.usdPerCredit ? a : b))
  const maxSub = subscriptions.reduce((a, b) => (a.usdPerCredit >= b.usdPerCredit ? a : b))
  return {
    applicable: true,
    passed: true,
    skipped: false,
    subscriptions,
    topups,
    inversions: [],
    message: `Pricing ladder monotonic: top-up "${minTopup.id}" (${formatUsdPerCredit(minTopup.usdPerCredit)}) >= subscription "${maxSub.id}" (${formatUsdPerCredit(maxSub.usdPerCredit)}).`,
  }
}

export function auditPricingLadderMonotonicity(projectDir: string): PricingLadderAuditResult {
  const files = collectGovernanceSourceFiles(projectDir)
  return auditPricingLadderMonotonicityFromSources(files)
}

// ---------------------------------------------------------------------------
// 2. credits.cron_maintenance_wired
// ---------------------------------------------------------------------------

export interface CreditsCronMaintenanceAuditResult {
  applicable: boolean
  passed: boolean
  skipped: boolean
  uses_credits: boolean
  crons: string[]
  named_env_crons?: Record<string, Partial<Record<WranglerNamedCronEnv, string[]>>>
  missing_named_env_crons?: Array<{ file: string; env: WranglerNamedCronEnv }>
  warnings?: string[]
  has_scheduled_handler: boolean
  has_maintenance_call: boolean
  missing: string[]
  message: string
}

function extractCronsFromWranglerFile(absPath: string): string[] {
  let raw: string
  try {
    raw = readFileSync(absPath, 'utf8')
  } catch {
    return []
  }

  const crons = new Set<string>()
  const ext = extname(absPath).toLowerCase()

  if (ext === '.json' || ext === '.jsonc') {
    try {
      const parsed = parseJsonc(raw) as {
        triggers?: { crons?: unknown[] }
        env?: Record<string, { triggers?: { crons?: unknown[] } }>
      }
      for (const c of parsed?.triggers?.crons ?? []) {
        if (typeof c === 'string' && c.trim()) crons.add(c.trim())
      }
      for (const envBlock of Object.values(parsed?.env ?? {})) {
        for (const c of envBlock?.triggers?.crons ?? []) {
          if (typeof c === 'string' && c.trim()) crons.add(c.trim())
        }
      }
    } catch {
      // fallback regex if malformed jsonc
      const clean = stripJsoncCommentsAndTrailingCommas(raw)
      for (const m of clean.matchAll(/"crons"\s*:\s*\[([^\]]*)\]/g)) {
        for (const s of m[1]!.matchAll(/"([^"]+)"/g)) {
          if (s[1]!.trim()) crons.add(s[1]!.trim())
        }
      }
    }
    return Array.from(crons)
  }

  // TOML parser for [triggers] and [env.<name>.triggers]
  let inTriggers = false
  let inCronsArray = false
  const pushFromSegment = (seg: string) => {
    for (const m of seg.matchAll(/["']([^"']+)["']/g)) {
      if (m[1]!.trim()) crons.add(m[1]!.trim())
    }
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    if (inCronsArray) {
      const closeIdx = line.indexOf(']')
      if (closeIdx >= 0) {
        pushFromSegment(line.slice(0, closeIdx))
        inCronsArray = false
      } else {
        pushFromSegment(line)
      }
      continue
    }
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      const section = header[1]!.trim()
      inTriggers = section === 'triggers' || /^env\.[^.]+\.triggers$/.test(section)
      continue
    }
    if (inTriggers) {
      const m = /^crons\s*=\s*\[(.*)$/.exec(line)
      if (m) {
        const rest = m[1]!
        const closeIdx = rest.indexOf(']')
        if (closeIdx >= 0) {
          pushFromSegment(rest.slice(0, closeIdx))
        } else {
          pushFromSegment(rest)
          inCronsArray = true
        }
      }
    }
  }
  return Array.from(crons)
}

export function auditCreditsCronMaintenance(projectDir: string): CreditsCronMaintenanceAuditResult {
  const root = resolve(projectDir)
  const files = collectGovernanceSourceFiles(root)
  const migrationTexts = collectMigrationSqlFiles(root)

  const combinedCode = files.map((f) => f.stripped).join('\n')
  const combinedMigrations = migrationTexts.join('\n')

  const usesCredits =
    /\b(?:createCreditsLedger|SqlCreditsLedgerStore|createSqlCreditsLedgerStore|aisaas_credit_grants)\b/.test(
      combinedCode,
    ) || /\baisaas_credit_grants\b/.test(combinedMigrations)

  if (!usesCredits) {
    return {
      applicable: false,
      passed: true,
      skipped: true,
      uses_credits: false,
      crons: [],
      missing_named_env_crons: [],
      warnings: [],
      has_scheduled_handler: false,
      has_maintenance_call: false,
      missing: [],
      message: 'Skipped credits cron check (project does not use @aisaaskit/kit/credits or aisaas_credit_grants).',
    }
  }

  const cronsSet = new Set<string>()
  const namedEnvCronsByFile: Record<string, Partial<Record<WranglerNamedCronEnv, string[]>>> = {}
  const missingNamedEnvCrons: Array<{ file: string; env: WranglerNamedCronEnv }> = []
  const wranglerInspect = inspectWranglerEnvironments(root)
  for (const envInfo of wranglerInspect.environments) {
    for (const c of envInfo.crons) {
      if (c.trim()) cronsSet.add(c.trim())
    }
  }

  const allConfigs = resolveAllWranglerConfigPaths(root)
  const inspectedConfigs = allConfigs.map((cfg) => {
    const fileCronsSet = new Set<string>()
    for (const c of extractCronsFromWranglerFile(cfg.absolute)) {
      fileCronsSet.add(c)
      cronsSet.add(c)
    }
    const inspected = inspectWranglerNamedEnvCronsForFile(cfg.absolute, cfg.relative)
    if (inspected) {
      for (const c of inspected.top_level_crons) {
        fileCronsSet.add(c)
        cronsSet.add(c)
      }
      for (const envName of inspected.declared_named_envs) {
        for (const c of inspected.named_env_crons[envName] ?? []) {
          fileCronsSet.add(c)
          cronsSet.add(c)
        }
      }
    }
    return { cfg, inspected, fileCronsCount: fileCronsSet.size }
  })

  const anyConfigDeclaresCrons = inspectedConfigs.some((entry) => entry.fileCronsCount > 0)
  for (let idx = 0; idx < inspectedConfigs.length; idx++) {
    const { cfg, inspected, fileCronsCount } = inspectedConfigs[idx]!
    if (!inspected || inspected.declared_named_envs.length === 0) continue
    // Only audit named-env cron completeness on configs that declare crons themselves
    // (or on the primary config alone when no config declares any crons yet),
    // avoiding false positives on static/frontend sibling workers.
    const shouldAuditFile = anyConfigDeclaresCrons ? fileCronsCount > 0 : idx === 0
    if (!shouldAuditFile) continue

    namedEnvCronsByFile[cfg.relative] = inspected.named_env_crons
    for (const envName of inspected.declared_named_envs) {
      const envCronList = inspected.named_env_crons[envName] ?? []
      if (!inspected.explicit_named_env_crons?.[envName] && envCronList.length === 0) {
        missingNamedEnvCrons.push({ file: cfg.relative, env: envName })
      }
    }
  }
  const crons = Array.from(cronsSet)

  const hasScheduledHandler =
    /\bexport\s+(?:async\s+)?function\s+scheduled\b/.test(combinedCode) ||
    /\bexport\s+(?:const|let)\s+scheduled\s*=/.test(combinedCode) ||
    /\b(?:async\s+)?scheduled\s*\(\s*[A-Za-z_$][\w$]*\s*(?::[^,)]+)?,\s*[A-Za-z_$][\w$]*/.test(
      combinedCode,
    ) ||
    /\bscheduled\s*:\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*)/.test(combinedCode)

  const hasMaintenanceCall =
    /\b(?:runMaintenance|runCreditsMaintenance|runProjectCreditsMaintenance)\s*\(/.test(
      combinedCode,
    ) ||
    (/\breclaimExpiredReservations\s*\(/.test(combinedCode) &&
      /\bexpireGrants\s*\(/.test(combinedCode))

  const missing: string[] = []
  if (crons.length === 0) {
    missing.push('wrangler config declares no triggers.crons schedule (e.g. "triggers": { "crons": ["0 * * * *"] })')
  }
  if (!hasScheduledHandler) {
    missing.push('server code defines no scheduled() Worker handler')
  }
  if (!hasMaintenanceCall) {
    missing.push('server code does not invoke ledger.runMaintenance() (or reclaimExpiredReservations() + expireGrants())')
  }

  const warnings: string[] = []
  if (crons.length > 0 && missingNamedEnvCrons.length > 0) {
    const missingDesc = missingNamedEnvCrons.map((m) => `${m.file}: env.${m.env}`).join(', ')
    warnings.push(
      `Credits maintenance cron is missing inside named Wrangler env block(s) (${missingDesc}). ${WRANGLER_NAMED_ENV_CRONS_HINT}`,
    )
  }

  return {
    applicable: true,
    passed: missing.length === 0,
    skipped: false,
    uses_credits: true,
    crons,
    ...(Object.keys(namedEnvCronsByFile).length > 0 ? { named_env_crons: namedEnvCronsByFile } : {}),
    missing_named_env_crons: missingNamedEnvCrons,
    warnings,
    has_scheduled_handler: hasScheduledHandler,
    has_maintenance_call: hasMaintenanceCall,
    missing,
    message:
      missing.length === 0
        ? warnings.length > 0
          ? `Credits cron maintenance wired (${crons.join(', ')}) with scheduled() handler calling maintenance, but warning: ${warnings.join(' ')}`
          : `Credits cron maintenance wired (${crons.join(', ')}) with scheduled() handler calling maintenance.`
        : `Credits cron maintenance incomplete: ${missing.join('; ')}.`,
  }
}

// ---------------------------------------------------------------------------
// 3. csp.cloudflare_insights_custom_domain
// ---------------------------------------------------------------------------

export interface CspBeaconViolation {
  file: string
  directive: string
  missing: string
}

export interface CloudflareInsightsCspAuditResult {
  applicable: boolean
  passed: boolean
  skipped: boolean
  has_custom_domain: boolean
  custom_domain_configs: string[]
  violations: CspBeaconViolation[]
  message: string
}

function wranglerDeclaresCustomDomain(absPath: string): boolean {
  let raw: string
  try {
    raw = readFileSync(absPath, 'utf8')
  } catch {
    return false
  }
  const ext = extname(absPath).toLowerCase()
  if (ext === '.json' || ext === '.jsonc') {
    const clean = stripJsoncCommentsAndTrailingCommas(raw)
    return /"custom_domain"\s*:\s*true\b/.test(clean)
  }
  const cleanToml = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n')
  return /\bcustom_domain\s*=\s*true\b/.test(cleanToml)
}

function extractStringLiteralContents(source: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      let buf = ''
      i += 1
      while (i < source.length) {
        const c = source[i]!
        if (c === '\\' && i + 1 < source.length) {
          buf += source[i + 1]!
          i += 2
          continue
        }
        if (c === quote) {
          i += 1
          break
        }
        buf += c
        i += 1
      }
      if (buf) out.push(buf)
      continue
    }
    i += 1
  }
  return out
}

export function auditCloudflareInsightsCsp(projectDir: string): CloudflareInsightsCspAuditResult {
  const root = resolve(projectDir)
  const wranglerConfigs = resolveAllWranglerConfigPaths(root)
  const customDomainConfigs = wranglerConfigs
    .filter((cfg) => wranglerDeclaresCustomDomain(cfg.absolute))
    .map((cfg) => cfg.relative)

  if (customDomainConfigs.length === 0) {
    return {
      applicable: false,
      passed: true,
      skipped: true,
      has_custom_domain: false,
      custom_domain_configs: [],
      violations: [],
      message: 'Skipped Cloudflare Web Analytics CSP check (no custom_domain: true route declared in wrangler config).',
    }
  }

  const files = collectGovernanceSourceFiles(root)
  const anyFileSetsCspHeader = files.some((f) => /Content-Security-Policy/i.test(f.stripped))
  if (!anyFileSetsCspHeader) {
    return {
      applicable: true,
      passed: true,
      skipped: false,
      has_custom_domain: true,
      custom_domain_configs: customDomainConfigs,
      violations: [],
      message: 'Custom domain declared; no custom Content-Security-Policy header found in server source.',
    }
  }

  const violations: CspBeaconViolation[] = []
  for (const file of files) {
    const mentionsCsp =
      /Content-Security-Policy/i.test(file.stripped) || /\b[A-Z0-9_]*CSP\b/.test(file.stripped)
    if (!mentionsCsp || !file.stripped.includes('script-src')) continue

    const fileHasBeaconToken = /(?:static\.cloudflareinsights\.com|\*\.cloudflareinsights\.com)/i.test(
      file.stripped,
    )
    for (const literal of extractStringLiteralContents(file.stripped)) {
      if (!literal.includes('script-src')) continue
      const re = /\bscript-src\s+([^;\r\n]+)/g
      let m: RegExpExecArray | null
      while ((m = re.exec(literal)) !== null) {
        const value = m[1]!.trim()
        if (!value || value === "'none'") continue
        // Skip prose/error strings that are not real CSP source lists
        if (!/(?:'self'|https?:|'unsafe-|'nonce-|'strict-dynamic'|\*)/.test(value)) continue
        if (/(?:static\.cloudflareinsights\.com|\*\.cloudflareinsights\.com)/i.test(value)) continue
        // Avoid false positives when template interpolation pulls beacon from a sibling const in the same file
        if (value.includes('${') && fileHasBeaconToken) continue
        violations.push({
          file: file.relPath,
          directive: `script-src ${value}`,
          missing: 'https://static.cloudflareinsights.com',
        })
      }
    }
  }

  if (violations.length === 0) {
    return {
      applicable: true,
      passed: true,
      skipped: false,
      has_custom_domain: true,
      custom_domain_configs: customDomainConfigs,
      violations: [],
      message: `Custom domain CSP allows Cloudflare Web Analytics beacon (static.cloudflareinsights.com) across ${customDomainConfigs.join(', ')}.`,
    }
  }

  const affectedFiles = Array.from(new Set(violations.map((v) => v.file)))
  return {
    applicable: true,
    passed: false,
    skipped: false,
    has_custom_domain: true,
    custom_domain_configs: customDomainConfigs,
    violations,
    message: `Custom domain (${customDomainConfigs.join(', ')}) sets Content-Security-Policy script-src without https://static.cloudflareinsights.com in ${affectedFiles.join(', ')} (Cloudflare Web Analytics beacon will fail CSP in production; also add https://cloudflareinsights.com to connect-src).`,
  }
}

// ---------------------------------------------------------------------------
// 4. project qa billing helpers: welcomeCredits detection & exhausted-credits contract
// ---------------------------------------------------------------------------

export function detectWelcomeCreditsFromSource(srcText: string): number {
  const stripped = stripJsCommentsPreservingLines(srcText)
  const constMap = buildNumericConstMap(stripped)

  const hookPatterns = [
    /createCommerceCreditsHooks\s*\(\s*\{[\s\S]{0,800}?\bwelcomeCredits\s*:\s*([A-Za-z0-9_$]+)/,
    /createProjectCreditsHooks\s*\(\s*\{[\s\S]{0,800}?\bwelcomeCredits\s*:\s*([A-Za-z0-9_$]+)/,
    /\bwelcomeCredits\s*:\s*(\d[\d_]*|[A-Z][A-Z0-9_]*)\b/,
  ]

  for (const re of hookPatterns) {
    const m = re.exec(stripped)
    if (!m) continue
    const val = resolveNumericExpr(m[1], constMap)
    if (val !== null && val >= 0) return Math.floor(val)
  }

  for (const name of ['WELCOME_CREDITS', 'FREE_WELCOME_CREDITS', 'SIGNUP_WELCOME_CREDITS']) {
    const v = constMap.get(name)
    if (v !== undefined && v >= 0) return Math.floor(v)
  }

  return 0
}

export interface ExhaustedCreditsContractDiagnostic {
  detected: boolean
  http_statuses: number[]
  uses_402: boolean
  uses_429_limit_scope_credits: boolean
  note: string
}

export function detectExhaustedCreditsContract(srcText: string): ExhaustedCreditsContractDiagnostic {
  const stripped = stripJsCommentsPreservingLines(srcText)

  const uses402 =
    /\bhttpStatus\s*:\s*402\b/.test(stripped) ||
    /\bstatus\s*:\s*402\b/.test(stripped) ||
    /,\s*402\s*\)/.test(stripped) ||
    /\bresolvePlanAQuotaOrCredits\b/.test(stripped) ||
    (/\binsufficient_credits\b/i.test(stripped) && /\b402\b/.test(stripped))

  const uses429LimitScopeCredits =
    /\blimitScope\s*:\s*['"]credits['"]/.test(stripped) ||
    /\blimit_scope\s*:\s*['"]credits['"]/.test(stripped)

  const httpStatuses: number[] = []
  if (uses402) httpStatuses.push(402)
  if (uses429LimitScopeCredits) httpStatuses.push(429)

  let note: string
  if (uses402 && uses429LimitScopeCredits) {
    note =
      'Exhausted-credits handlers detected for both HTTP 402 (insufficient_credits) and HTTP 429 with limitScope: "credits". Ensure frontend paywall handles both contracts consistently.'
  } else if (uses429LimitScopeCredits) {
    note =
      'Exhausted-credits contract returns HTTP 429 with limitScope: "credits" (accepted negative-contract variant alongside canonical HTTP 402 insufficient_credits).'
  } else if (uses402) {
    note = 'Canonical HTTP 402 (insufficient_credits) exhausted-credits contract detected.'
  } else {
    note =
      'No explicit HTTP 402 or HTTP 429 (limitScope: "credits") exhausted-credits handler detected in source; confirm depleted paid requests return 402 or 429 with limitScope: "credits".'
  }

  return {
    detected: uses402 || uses429LimitScopeCredits,
    http_statuses: httpStatuses,
    uses_402: uses402,
    uses_429_limit_scope_credits: uses429LimitScopeCredits,
    note,
  }
}

export interface ExhaustedCreditsResponseClassification {
  is_exhausted_credits: boolean
  contract: 'http_402' | 'http_429_limit_scope_credits' | 'none'
  detail: string
}

export function classifyExhaustedCreditsResponse(
  status: number,
  body: unknown,
): ExhaustedCreditsResponseClassification {
  const rec =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null
  if (status === 402) {
    const code = typeof rec?.code === 'string' ? rec.code : typeof rec?.error === 'string' ? rec.error : 'insufficient_credits'
    return {
      is_exhausted_credits: true,
      contract: 'http_402',
      detail: `HTTP 402 Payment Required (${code})`,
    }
  }
  if (status === 429 && (rec?.limitScope === 'credits' || rec?.limit_scope === 'credits')) {
    const code = typeof rec?.code === 'string' ? rec.code : typeof rec?.error === 'string' ? rec.error : 'credits_exhausted'
    return {
      is_exhausted_credits: true,
      contract: 'http_429_limit_scope_credits',
      detail: `HTTP 429 Too Many Requests with limitScope="credits" (${code})`,
    }
  }
  return {
    is_exhausted_credits: false,
    contract: 'none',
    detail: `HTTP ${status} (not an exhausted-credits 402 or 429 limitScope="credits" response)`,
  }
}
