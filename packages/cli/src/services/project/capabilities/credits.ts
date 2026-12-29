import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseYaml, stringifyYaml } from '../../../core/yaml.js'
import { CliExecutionError } from '../../../core/envelope.js'
import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'
import { ensureWranglerTriggersCronsInProject } from '../../../core/wrangler.js'
import type {
  AddCreditsCapabilityOptions,
  AddCreditsCapabilityResult,
  WireCreditsCommerceResult,
} from './types.js'
import {
  CREDITS_LEDGER_SQL_SCHEMA_CANONICAL,
  computeNextMigrationRelPath,
  extractTopLevelArrayObjectElements,
  extractTopLevelMaskedProps,
  findMatchingClose,
  hasHonoApp,
  hasRuntimeBinding,
  hasRuntimeExport,
  maskJsComments,
  migrationContainsAnyMarker,
  updateConfigCapabilityEntrySafe,
} from './shared.js'
import { capabilityReport } from './inspect.js'

function renderCreditsServerSource(): string {
  return `import {
  createCommerceCreditsHooks,
  createCreditsLedger,
  createSqlCreditsLedgerStore,
  type CommerceCreditsHooksOptions,
  type CreditBalanceSnapshot,
  type CreditsLedger,
  type CreditsSqlBackend,
} from '@aisaaskit/kit/credits'

/**
 * Credits ledger runtime scaffolded by \`aisaaskit project add credits\`.
 * Wraps \`@aisaaskit/kit/credits\` for Cloudflare D1 / SQLite-backed hybrid billing.
 */

export function createProjectCreditsLedger(db: CreditsSqlBackend): CreditsLedger {
  const store = createSqlCreditsLedgerStore(db)
  return createCreditsLedger(store)
}

export function createProjectCreditsHooks(options: CommerceCreditsHooksOptions = {}) {
  return createCommerceCreditsHooks({
    getLedger: (db) => createProjectCreditsLedger(db),
    ...options,
  })
}

export interface AccountCreditSummary {
  accountId: string
  available: number
  reserved: number
  totalRemaining: number
  nextExpiresAtMs: number | null
  activeGrantsCount: number
  balance: CreditBalanceSnapshot
}

export async function getAccountCreditSummary(
  db: CreditsSqlBackend,
  accountId: string,
): Promise<AccountCreditSummary> {
  const ledger = createProjectCreditsLedger(db)
  await ledger.init()
  const balance = await ledger.getBalance(accountId)
  return {
    accountId: balance.accountId,
    available: balance.available,
    reserved: balance.reserved,
    totalRemaining: balance.totalRemaining,
    nextExpiresAtMs: balance.nextExpiresAtMs,
    activeGrantsCount: balance.activeGrants.length,
    balance,
  }
}
`
}

const CREDITS_BALANCE_ROUTE_RE = /(?:^|[^/\w-])\/api\/(?:account\/)?credits\/?(?=['"`$\s?,)])/

function findCommercePlansArrayBounds(masked: string): { openIdx: number; closeIdx: number } | null {
  const declRe = /\b(?:export\s+)?const\s+COMMERCE_PLANS\b/g
  let m: RegExpExecArray | null
  while ((m = declRe.exec(masked)) !== null) {
    let i = m.index + m[0].length
    let angleDepth = 0
    let parenDepth = 0
    let bracketDepth = 0
    let braceDepth = 0
    while (i < masked.length) {
      const ch = masked[i]!
      const next = masked[i + 1]
      if (ch === ';' && angleDepth === 0 && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        break
      }
      if (ch === '=' && next === '>') {
        i += 2
        continue
      }
      if (ch === '<') angleDepth++
      else if (ch === '>') angleDepth = Math.max(0, angleDepth - 1)
      else if (ch === '(') parenDepth++
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
      else if (ch === '[') bracketDepth++
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
      else if (ch === '{') braceDepth++
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
      else if (
        ch === '=' &&
        next !== '=' &&
        masked[i - 1] !== '=' &&
        angleDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0
      ) {
        let j = i + 1
        while (j < masked.length && /\s/.test(masked[j]!)) j++
        if (masked[j] === '[') {
          const closeIdx = findMatchingClose(masked, j, '[', ']')
          if (closeIdx !== -1) {
            return { openIdx: j, closeIdx }
          }
        }
        break
      }
      i++
    }
  }
  return null
}

export function wireCreditsIntoCommerceSource(source: string): WireCreditsCommerceResult {
  let next = source
  const notices: string[] = []

  // 1. Extend CommerceEnvBindings with PADDLE_CREDITS_PACK_* keys if present (comment-aware)
  {
    const masked = maskJsComments(next)
    const envMatch = /type\s+CommerceEnvBindings\s*=\s*EnvBindings\s*&\s*\{/.exec(masked)
    if (envMatch && !masked.includes('PADDLE_CREDITS_PACK_PRICE_ID')) {
      const insertAt = envMatch.index + envMatch[0].length
      next =
        next.slice(0, insertAt) +
        `\n  PADDLE_CREDITS_PACK_PRICE_ID?: string\n  PADDLE_CREDITS_PACK_LABEL?: string` +
        next.slice(insertAt)
    }
  }

  // 2. Ensure pro_monthly has credits: 2000 ($19/2000 = $0.0095/cr) using strict brace-depth bounds
  {
    const masked = maskJsComments(next)
    const plansBounds = findCommercePlansArrayBounds(masked)
    const candidateObjects = plansBounds
      ? extractTopLevelArrayObjectElements(masked, plansBounds.openIdx, plansBounds.closeIdx)
      : []

    for (const obj of candidateObjects) {
      const props = extractTopLevelMaskedProps(masked, obj.start + 1, obj.end)
      const idProp = props.find((p) => p.key === 'id')
      if (!idProp) continue
      const isProMonthly =
        /^(?:PRICING_PLANS\.(?:pro_monthly|proMonthly)\.id|['"`]pro_monthly['"`])$/.test(
          idProp.valueMasked.trim(),
        )
      if (!isProMonthly) continue

      const objBodyMasked = masked.slice(obj.start + 1, obj.end)
      const hasCreditsInObj =
        props.some((p) => p.key === 'credits') || /\bcredits\s*:/.test(objBodyMasked)
      if (hasCreditsInObj) break

      const amountProp = props.find((p) => p.key === 'amountCents')
      if (!amountProp) break

      const lineStartIdx = next.lastIndexOf('\n', amountProp.keyStart)
      const indentMatch = /^([ \t]*)/.exec(next.slice(lineStartIdx + 1, amountProp.keyStart))
      const indent = indentMatch?.[1] || '    '
      const anchor = amountProp.hasComma ? amountProp.commaIdx + 1 : amountProp.valEnd
      const nlIdx = next.indexOf('\n', anchor)
      const lineEnd = nlIdx === -1 ? next.length : nlIdx
      const restOfLineMasked = masked.slice(anchor, lineEnd)

      if (restOfLineMasked.trim() === '') {
        if (amountProp.hasComma) {
          next = next.slice(0, lineEnd) + `\n${indent}credits: 2000,` + next.slice(lineEnd)
        } else {
          next =
            next.slice(0, amountProp.valEnd) +
            ',' +
            next.slice(amountProp.valEnd, lineEnd) +
            `\n${indent}credits: 2000,` +
            next.slice(lineEnd)
        }
      } else if (amountProp.hasComma) {
        next = next.slice(0, anchor) + ' credits: 2000,' + next.slice(anchor)
      } else {
        next = next.slice(0, amountProp.valEnd) + ', credits: 2000' + next.slice(amountProp.valEnd)
      }
      break
    }
  }

  // 3. Add monotonic credits_pack plan ($15 / 1000 cr = $0.015/cr >= $0.0095/cr) if not already defined
  let creditsPackPresent = false
  {
    const masked = maskJsComments(next)
    if (/['"`]credits_pack['"`]/.test(masked)) {
      creditsPackPresent = true
    } else {
      const plansBounds = findCommercePlansArrayBounds(masked)
      if (plansBounds) {
        const creditsPackPlan = `  {
    id: 'credits_pack',
    label: '1,000 Credit Top-Up Pack',
    labelEnvKey: 'PADDLE_CREDITS_PACK_LABEL',
    mode: 'one_time',
    amountCents: 1500,
    priceEnvKeys: ['PADDLE_CREDITS_PACK_PRICE_ID'],
    aliases: ['topup', 'top_up', 'pack'],
    grantsPro: false,
    repeatable: true,
    credits: 1000,
  },
`
        let lastNonWsIdx = -1
        for (let k = plansBounds.closeIdx - 1; k > plansBounds.openIdx; k--) {
          if (!/\s/.test(masked[k]!)) {
            lastNonWsIdx = k
            break
          }
        }
        if (lastNonWsIdx === -1) {
          next =
            next.slice(0, plansBounds.closeIdx) +
            `\n${creditsPackPlan}` +
            next.slice(plansBounds.closeIdx)
        } else {
          const needsComma = masked[lastNonWsIdx] !== ','
          const tailBetween = next.slice(lastNonWsIdx + 1, plansBounds.closeIdx)
          const lastNlRel = tailBetween.lastIndexOf('\n')
          if (lastNlRel !== -1) {
            const insertAt = lastNonWsIdx + 1 + lastNlRel + 1
            next =
              next.slice(0, lastNonWsIdx + 1) +
              (needsComma ? ',' : '') +
              next.slice(lastNonWsIdx + 1, insertAt) +
              creditsPackPlan +
              next.slice(insertAt)
          } else {
            next =
              next.slice(0, lastNonWsIdx + 1) +
              (needsComma ? ',' : '') +
              tailBetween +
              `\n${creditsPackPlan}` +
              next.slice(plansBounds.closeIdx)
          }
        }
        creditsPackPresent = true
      } else {
        notices.push(
          'Could not locate exported `COMMERCE_PLANS` array in server/commerce.ts; add a monotonic `credits_pack` plan manually.',
        )
      }
    }
  }

  // 4. Wire hooks: createProjectCreditsHooks() into createCommerce({ ... }) via brace-depth matching
  let commerceHooksWired = false
  {
    const masked = maskJsComments(next)
    const createCommerceMatch = /\bcreateCommerce\s*\(\s*\{/.exec(masked)
    if (createCommerceMatch) {
      const openBraceIdx = createCommerceMatch.index + createCommerceMatch[0].length - 1
      const closeBraceIdx = findMatchingClose(masked, openBraceIdx, '{', '}')
      if (closeBraceIdx !== -1) {
        const props = extractTopLevelMaskedProps(masked, openBraceIdx + 1, closeBraceIdx)
        const hooksProp = props.find((p) => p.key === 'hooks')
        if (hooksProp) {
          const hooksVal = hooksProp.valueMasked.trim()
          const alreadyUsesCreditsHooks =
            /\bcreateProjectCreditsHooks\b/.test(hooksVal) ||
            (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(hooksVal) &&
              /\bcreateProjectCreditsHooks\s*\(/.test(masked))
          if (alreadyUsesCreditsHooks) {
            commerceHooksWired = true
          } else {
            commerceHooksWired = false
            notices.push(
              'server/commerce.ts `createCommerce({ ... })` already defines custom `hooks`; skipped inserting a duplicate `hooks` property. Compose `createProjectCreditsHooks()` from `./credits` manually (e.g. `composeCommerceHooks(createProjectCreditsHooks(), existingHooks)` from `@aisaaskit/kit/credits`).',
            )
          }
        } else {
          next =
            next.slice(0, openBraceIdx + 1) +
            `\n  hooks: createProjectCreditsHooks(),` +
            next.slice(openBraceIdx + 1)
          commerceHooksWired = true
        }
      } else {
        notices.push(
          'Could not match closing `}` for `createCommerce({ ... })` in server/commerce.ts; wire `hooks: createProjectCreditsHooks()` manually.',
        )
      }
    } else if (/\bcreateProjectCreditsHooks\s*\(/.test(masked)) {
      commerceHooksWired = true
    } else {
      notices.push(
        'Could not locate `createCommerce({ ... })` in server/commerce.ts; wire `hooks: createProjectCreditsHooks()` manually.',
      )
    }
  }

  // 5. Import createProjectCreditsHooks from './credits' when hooks are wired (comment-aware)
  if (commerceHooksWired) {
    const stripped = stripJsCommentsPreservingLines(next)
    if (!hasRuntimeBinding(stripped, 'createProjectCreditsHooks')) {
      const masked = maskJsComments(next)
      const localImportRe = /^[ \t]*import\s+[^\n]*from\s+['"]\.\/[^'"]+['"][ \t]*;?[ \t]*$/m
      const localMatch = localImportRe.exec(masked)
      if (localMatch) {
        const lineEndIdx = next.indexOf('\n', localMatch.index + localMatch[0].length)
        const insertAt = lineEndIdx === -1 ? next.length : lineEndIdx
        next =
          next.slice(0, insertAt) +
          `\nimport { createProjectCreditsHooks } from './credits'` +
          next.slice(insertAt)
      } else {
        next = `import { createProjectCreditsHooks } from './credits'\n${next}`
      }
    }
  }

  return {
    next,
    changed: next !== source,
    commerceHooksWired,
    creditsPackPresent,
    notices,
  }
}

export function wireCreditsRouteIntoServerIndex(source: string): { next: string; changed: boolean } {
  const strippedInitial = stripJsCommentsPreservingLines(source)
  if (CREDITS_BALANCE_ROUTE_RE.test(strippedInitial)) {
    return { next: source, changed: false }
  }

  let next = source

  // 1. Ensure getSession and resolvePlanPriceId are imported from './commerce' (comment-aware)
  {
    const stripped = stripJsCommentsPreservingLines(next)
    const missingFromCommerce = (['getSession', 'resolvePlanPriceId'] as const).filter(
      (sym) => !hasRuntimeBinding(stripped, sym),
    )
    if (missingFromCommerce.length > 0) {
      const masked = maskJsComments(next)
      const commerceImportRe =
        /import\s+(?!type\b)\{([^}]*)\}\s*from\s*(['"]\.\/commerce(?:\.js)?['"])/
      const commerceMatch = commerceImportRe.exec(masked)
      if (commerceMatch) {
        const existingNames = commerceMatch[1]!
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        for (const needed of missingFromCommerce) {
          if (
            !existingNames.some(
              (n) => !/^type\s+/.test(n) && (n === needed || n.endsWith(` as ${needed}`)),
            )
          ) {
            existingNames.push(needed)
          }
        }
        const replacement = `import { ${existingNames.join(', ')} } from ${commerceMatch[2]}`
        next =
          next.slice(0, commerceMatch.index) +
          replacement +
          next.slice(commerceMatch.index + commerceMatch[0].length)
      } else {
        next = `import { ${missingFromCommerce.join(', ')} } from './commerce'\n${next}`
      }
    }
  }

  // 2. Import getAccountCreditSummary from './credits' (comment-aware)
  {
    const stripped = stripJsCommentsPreservingLines(next)
    if (!hasRuntimeBinding(stripped, 'getAccountCreditSummary')) {
      const masked = maskJsComments(next)
      const afterCommerceImportRe =
        /^[ \t]*import\s+(?!type\b)\{[^}]*\}\s+from\s+['"]\.\/commerce(?:\.js)?['"][ \t]*;?[ \t]*$/m
      const match = afterCommerceImportRe.exec(masked)
      if (match) {
        const lineEndIdx = next.indexOf('\n', match.index + match[0].length)
        const insertAt = lineEndIdx === -1 ? next.length : lineEndIdx
        next =
          next.slice(0, insertAt) +
          `\nimport { getAccountCreditSummary } from './credits'` +
          next.slice(insertAt)
      } else {
        next = `import { getAccountCreditSummary } from './credits'\n${next}`
      }
    }
  }

  // 3. Mount GET /api/credits right after registerCommerce(app);? or before app.all/get('*', ...)
  const creditsRouteSnippet = `
app.get('/api/credits', async (c) => {
  c.header('Cache-Control', 'no-store')
  if (!enabled('credits')) return c.json({ ok: false, error: 'Credits capability disabled' }, 404)
  const user = await getSession(c)
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401)
  if (!c.env?.DB) return c.json({ ok: false, error: 'Database unavailable' }, 503)
  const summary = await getAccountCreditSummary(c.env.DB, user.account)
  const topupPrice = resolvePlanPriceId(c.env, 'credits_pack')
  const topupConfigured = Boolean(
    topupPrice?.priceId ||
      c.env.ENVIRONMENT === 'sandbox' ||
      c.env.ENVIRONMENT === 'local' ||
      c.env.PADDLE_ENV === 'sandbox',
  )
  return c.json({
    ok: true,
    available: summary.available,
    reserved: summary.reserved,
    total_remaining: summary.totalRemaining,
    next_expires_at_ms: summary.nextExpiresAtMs,
    active_grants_count: summary.activeGrantsCount,
    active_grants: summary.balance.activeGrants.map((g) => ({
      grant_id: g.grantId,
      source: g.source,
      plan_id: g.planId,
      remaining: g.remainingAmount,
      reserved: g.reservedAmount,
      available: Math.max(0, g.remainingAmount - g.reservedAmount),
      expires_at_ms: g.expiresAtMs,
      rollover_cap: g.rolloverCap,
    })),
    topup_configured: topupConfigured,
  })
})
`

  const masked = maskJsComments(next)
  const registerMatch = /^[ \t]*registerCommerce\s*\(\s*app\s*\)[ \t]*;?[ \t]*$/m.exec(masked)
  const catchAllMatch = /^[ \t]*app\.(?:all|get)\s*\(\s*['"`]\*['"`]/m.exec(masked)
  const appDeclMatch = /\b(?:export\s+)?(?:const|let|var)\s+app\s*=/.exec(masked)

  if (registerMatch) {
    const lineEndIdx = next.indexOf('\n', registerMatch.index + registerMatch[0].length)
    const insertAt = lineEndIdx === -1 ? next.length : lineEndIdx
    next = next.slice(0, insertAt) + `\n${creditsRouteSnippet}` + next.slice(insertAt)
  } else if (catchAllMatch) {
    next = next.slice(0, catchAllMatch.index) + `${creditsRouteSnippet}\n` + next.slice(catchAllMatch.index)
  } else if (appDeclMatch) {
    const exportDefaultMatch = /^[ \t]*export\s+default\b/m.exec(masked)
    if (exportDefaultMatch) {
      next =
        next.slice(0, exportDefaultMatch.index) +
        `${creditsRouteSnippet}\n` +
        next.slice(exportDefaultMatch.index)
    } else {
      next = `${next.trimEnd()}\n${creditsRouteSnippet}`
    }
  } else {
    return { next: source, changed: false }
  }

  return { next, changed: next !== source }
}

export function addCreditsCapability(
  dir: string,
  options: AddCreditsCapabilityOptions = {},
): AddCreditsCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  if (!existsSync(configPath) && !existsSync(profilePath)) {
    throw new CliExecutionError({
      code: 'PROJECT_NOT_INITIALIZED',
      category: 'args',
      reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${targetDir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const filesWritten: string[] = []
  const alreadyScaffoldedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  // 1. Canonical credits SQL migration (idempotent: skip if aisaas_credit_grants already exists)
  let migrationFile: string | null = null
  if (!migrationContainsAnyMarker(targetDir, ['aisaas_credit_grants'])) {
    const migRel = computeNextMigrationRelPath(targetDir, 'kit_credits_ledger')
    const migAbs = resolve(targetDir, migRel)
    if (!dryRun) {
      mkdirSync(dirname(migAbs), { recursive: true })
      writeFileSync(migAbs, CREDITS_LEDGER_SQL_SCHEMA_CANONICAL, 'utf8')
    }
    filesWritten.push(migRel)
    migrationFile = migRel
  } else {
    notices.push('Existing credits migration containing aisaas_credit_grants detected; skipped migration creation.')
  }

  // 2. Scaffold server/credits.ts (preserve existing unless --force)
  const serverCreditsRel = 'server/credits.ts'
  const serverCreditsAbs = resolve(targetDir, serverCreditsRel)
  const serverCreditsContent = renderCreditsServerSource()
  if (existsSync(serverCreditsAbs)) {
    const current = readFileSync(serverCreditsAbs, 'utf8')
    if (!force) {
      alreadyScaffoldedFiles.push(serverCreditsRel)
    } else if (current !== serverCreditsContent) {
      if (!dryRun) {
        writeFileSync(serverCreditsAbs, serverCreditsContent, 'utf8')
      }
      filesWritten.push(serverCreditsRel)
    }
  } else {
    if (!dryRun) {
      mkdirSync(dirname(serverCreditsAbs), { recursive: true })
      writeFileSync(serverCreditsAbs, serverCreditsContent, 'utf8')
    }
    filesWritten.push(serverCreditsRel)
  }

  if (alreadyScaffoldedFiles.length > 0) {
    notices.push(
      `Preserved existing file(s) without overwriting: ${alreadyScaffoldedFiles.join(', ')} (pass --force to overwrite).`,
    )
  }

  // 3. Update aisaas.config.ts and .aisaas/profile.yaml
  const capabilitiesSet = new Set<string>(['credits'])
  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const cfgRes = updateConfigCapabilityEntrySafe(origConfig, 'credits')
    for (const c of cfgRes.capabilities) capabilitiesSet.add(c)
    if (cfgRes.customAst) {
      notices.push(`aisaas.config.ts uses a custom structure; register 'credits' manually: ${cfgRes.snippet}`)
    } else if (cfgRes.changed) {
      if (!dryRun) {
        writeFileSync(configPath, cfgRes.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
    }
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    if (!existingCaps.includes('credits')) {
      profile.capabilities = [...existingCaps, 'credits']
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  // 4. Wire createProjectCreditsHooks() + monotonic credits_pack plan into server/commerce.ts
  const serverCommerceRel = 'server/commerce.ts'
  const serverCommerceAbs = resolve(targetDir, serverCommerceRel)
  let commerceHooksWired = false
  let commerceWired = false
  let commerceSourceForCheck: string | null = null
  if (existsSync(serverCommerceAbs)) {
    const origCommerce = readFileSync(serverCommerceAbs, 'utf8')
    const wiredCommerce = wireCreditsIntoCommerceSource(origCommerce)
    commerceSourceForCheck = wiredCommerce.next
    commerceHooksWired = wiredCommerce.commerceHooksWired
    for (const notice of wiredCommerce.notices) {
      notices.push(notice)
    }
    if (wiredCommerce.changed) {
      if (!dryRun) {
        writeFileSync(serverCommerceAbs, wiredCommerce.next, 'utf8')
      }
      filesWritten.push(serverCommerceRel)
    }
    commerceWired = wiredCommerce.commerceHooksWired && wiredCommerce.creditsPackPresent
  }

  // 5. Wire GET /api/credits balance route into server/index.ts only when prerequisites exist
  const serverIndexRel = 'server/index.ts'
  const serverIndexAbs = resolve(targetDir, serverIndexRel)
  let creditsRouteWired = false
  if (existsSync(serverIndexAbs)) {
    const origIndex = readFileSync(serverIndexAbs, 'utf8')
    const strippedIndex = stripJsCommentsPreservingLines(origIndex)
    if (CREDITS_BALANCE_ROUTE_RE.test(strippedIndex)) {
      creditsRouteWired = true
    } else {
      const prereqMissing: string[] = []
      if (!existsSync(serverCommerceAbs)) {
        prereqMissing.push('server/commerce.ts not found')
      } else {
        const strippedCommerce = stripJsCommentsPreservingLines(
          commerceSourceForCheck ?? readFileSync(serverCommerceAbs, 'utf8'),
        )
        const missingExports: string[] = []
        if (!hasRuntimeExport(strippedCommerce, 'getSession')) missingExports.push('getSession')
        if (!hasRuntimeExport(strippedCommerce, 'resolvePlanPriceId')) {
          missingExports.push('resolvePlanPriceId')
        }
        if (missingExports.length > 0) {
          prereqMissing.push(
            `server/commerce.ts does not export ${missingExports.join(' and ')}`,
          )
        }
      }
      if (!hasRuntimeBinding(strippedIndex, 'enabled')) {
        prereqMissing.push('server/index.ts does not bind or import `enabled`')
      }
      if (!hasHonoApp(strippedIndex)) {
        prereqMissing.push('server/index.ts does not use a Hono `app`')
      }

      if (prereqMissing.length === 0) {
        const wiredIndex = wireCreditsRouteIntoServerIndex(origIndex)
        if (wiredIndex.changed) {
          if (!dryRun) {
            writeFileSync(serverIndexAbs, wiredIndex.next, 'utf8')
          }
          filesWritten.push(serverIndexRel)
          creditsRouteWired = true
        } else {
          notices.push(
            'Skipped auto-wiring GET /api/credits into server/index.ts: no compatible mount point found; wire GET /api/credits manually using `getAccountCreditSummary` from `server/credits.ts`.',
          )
        }
      } else {
        notices.push(
          `Skipped auto-wiring GET /api/credits into server/index.ts (${prereqMissing.join('; ')}); left server/index.ts untouched. Wire GET /api/credits manually using \`getAccountCreditSummary\` from \`server/credits.ts\`.`,
        )
      }
    }
  } else {
    notices.push(
      'server/index.ts not found; wire GET /api/credits manually using `getAccountCreditSummary` from `server/credits.ts`.',
    )
  }

  // 6. Wire hourly triggers.crons into wrangler config top-level AND declared env.sandbox / env.production blocks
  const wranglerCronSync = ensureWranglerTriggersCronsInProject(targetDir, {
    defaultCrons: ['0 * * * *'],
    dryRun,
  })
  if (wranglerCronSync.changed && wranglerCronSync.file) {
    filesWritten.push(wranglerCronSync.file)
    notices.push(
      `Wired credits maintenance triggers.crons (${wranglerCronSync.crons.join(', ')}) into ${wranglerCronSync.file} (${wranglerCronSync.updatedScopes.join(', ')}).`,
    )
  }

  nextSteps.push(
    'Apply the credits SQL migration (`npx wrangler d1 migrations apply <DB> --local` / `--remote`).',
  )
  if (!commerceHooksWired || !commerceWired || !creditsRouteWired) {
    nextSteps.push(
      'Wire `hooks: createProjectCreditsHooks()` from `server/credits.ts` into `createCommerce({ ..., hooks: createProjectCreditsHooks() })` in `server/commerce.ts` (or compose with existing hooks via `composeCommerceHooks`) and mount `GET /api/credits` using `getAccountCreditSummary(db, accountId)` in `server/index.ts`.',
    )
  } else {
    nextSteps.push(
      'Configure `PADDLE_CREDITS_PACK_PRICE_ID` in secrets/env (or run `aisaaskit project env secrets-sync --env sandbox --provision-catalog`) and run `aisaaskit project qa billing` to verify the credits ledger end-to-end.',
    )
  }

  const alreadyEnabled = filesWritten.length === 0
  const postReport = !dryRun || alreadyEnabled ? capabilityReport(targetDir, 'credits') : null

  return {
    dir: targetDir,
    capability: 'credits',
    dry_run: dryRun,
    already_enabled: alreadyEnabled,
    state:
      dryRun && !alreadyEnabled
        ? 'planned'
        : postReport?.state === 'declared'
          ? 'declared'
          : 'installed',
    missing: dryRun && !alreadyEnabled ? [] : (postReport?.missing ?? []),
    migration_file: migrationFile,
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(alreadyScaffoldedFiles.length > 0
      ? { already_scaffolded_files: alreadyScaffoldedFiles }
      : {}),
    capabilities: Array.from(capabilitiesSet),
    next_steps: nextSteps,
    notices,
  }
}
