import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import {
  extname,
  join,
  posix,
  relative,
  resolve,
} from 'node:path'
import { stripJsCommentsPreservingLines } from '../../core/js-lexer.js'
import type {
  SdkDeadWrapperFinding,
  SdkHandWrittenDuplicateFinding,
  SdkShadowedPrimitiveFinding,
  SdkWiringAuditResult,
} from './types.js'

const SDK_WIRING_SCAN_ROOTS = ['server', 'worker', 'src', 'web/src'] as const

const SDK_WIRING_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.mjs', '.js', '.astro'])

const SDK_WIRING_IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.astro',
  '.wrangler',
  '.git',
  'tests',
  '__tests__',
])

const SDK_WIRING_TEST_FILE_RE = /\.(?:test|spec)\.[^.]+$/i

const SDK_SUBPATH_RE = /^@(?:aisaaskit|aisaas)\/(?:core|kit|agent|game-sdk|extractors)(?:\/[^\s'"]+)?$/

const SDK_WRAPPER_CANDIDATES = ['server/kit.ts', 'web/src/lib/tracker.ts'] as const

function projectDeclaresAisaasKitSdk(dir: string): boolean {
  const pkgPath = resolve(dir, 'package.json')
  if (!existsSync(pkgPath)) return false
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    const depBuckets = [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]
    return depBuckets.some((deps) =>
      Boolean(
        deps &&
          ('@aisaaskit/kit' in deps ||
            '@aisaaskit/core' in deps ||
            '@aisaaskit/agent' in deps ||
            '@aisaaskit/game-sdk' in deps ||
            '@aisaaskit/extractors' in deps),
      ),
    )
  } catch {
    return false
  }
}

function collectSdkWiringSourceFiles(dir: string): Array<{ absPath: string; relPath: string }> {
  const seen = new Set<string>()
  const out: Array<{ absPath: string; relPath: string }> = []

  const walk = (currentDir: string): void => {
    if (!existsSync(currentDir)) return
    let entries: string[]
    try {
      entries = readdirSync(currentDir).sort()
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(currentDir, entry)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (SDK_WIRING_IGNORED_DIRS.has(entry)) continue
        walk(full)
      } else {
        if (!SDK_WIRING_EXTENSIONS.has(extname(entry))) continue
        if (SDK_WIRING_TEST_FILE_RE.test(entry)) continue
        if (seen.has(full)) continue
        seen.add(full)
        out.push({
          absPath: full,
          relPath: relative(dir, full).split('\\').join('/'),
        })
      }
    }
  }

  for (const root of SDK_WIRING_SCAN_ROOTS) {
    walk(resolve(dir, root))
  }
  out.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return out
}

function stripCommentsForAudit(content: string, isAstro: boolean): string {
  return stripJsCommentsPreservingLines(content, { stripHtmlComments: isAstro })
}

function extractModuleSpecifiers(strippedContent: string): string[] {
  const specs = new Set<string>()
  const fromRe =
    /\b(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s+from\s+['"]([^'"]+)['"]/g
  for (const match of strippedContent.matchAll(fromRe)) {
    if (match[1]) specs.add(match[1])
  }
  const sideEffectImportRe = /^\s*import\s+['"]([^'"]+)['"]/gm
  for (const match of strippedContent.matchAll(sideEffectImportRe)) {
    if (match[1]) specs.add(match[1])
  }
  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of strippedContent.matchAll(dynamicImportRe)) {
    if (match[1]) specs.add(match[1])
  }
  return Array.from(specs)
}

function stripModuleExt(p: string): string {
  return p.replace(/\.(?:[cm]?[jt]sx?)$/, '')
}

function doesSpecifierImportWrapper(
  importerRelPath: string,
  specifier: string,
  wrapperRelPath: string,
): boolean {
  const wrapperNoExt = stripModuleExt(wrapperRelPath)
  const cleanSpec = specifier.split(/[?#]/)[0] ?? specifier
  if (cleanSpec.startsWith('.')) {
    const resolved = stripModuleExt(
      posix.normalize(posix.join(posix.dirname(importerRelPath), cleanSpec)),
    )
    return resolved === wrapperNoExt || resolved === `${wrapperNoExt}/index`
  }
  const aliasNorm = stripModuleExt(cleanSpec.replace(/^(?:@\/|~\/|\$)/, ''))
  if (wrapperRelPath === 'web/src/lib/tracker.ts') {
    return (
      aliasNorm === 'lib/tracker' ||
      aliasNorm === 'web/src/lib/tracker' ||
      aliasNorm.endsWith('/lib/tracker')
    )
  }
  if (wrapperRelPath === 'server/kit.ts') {
    return aliasNorm === 'server/kit' || aliasNorm.endsWith('/server/kit')
  }
  return aliasNorm === wrapperNoExt
}

export function auditSdkMainPathWiring(
  dir: string,
  options?: { strict?: boolean },
): SdkWiringAuditResult {
  if (!projectDeclaresAisaasKitSdk(dir)) {
    return {
      skipped: true,
      ok: true,
      passed: true,
      used_subpaths: [],
      shadowed_primitives: [],
      dead_sdk_wrappers: [],
      hand_written_duplicates: [],
      warnings: [],
    }
  }

  const strict = Boolean(options?.strict)
  const files = collectSdkWiringSourceFiles(dir)
  const parsedFiles = files.map((file) => {
    const raw = readFileSync(file.absPath, 'utf8')
    const isAstro = extname(file.relPath) === '.astro'
    const stripped = stripCommentsForAudit(raw, isAstro)
    const specifiers = extractModuleSpecifiers(stripped)
    return {
      ...file,
      isAstro,
      stripped,
      specifiers,
    }
  })

  const usedSubpathsSet = new Set<string>()
  const shadowedPrimitives: SdkShadowedPrimitiveFinding[] = []
  const deadSdkWrappers: SdkDeadWrapperFinding[] = []
  const handWrittenDuplicates: SdkHandWrittenDuplicateFinding[] = []

  const hasTrackerWrapper = existsSync(resolve(dir, 'web/src/lib/tracker.ts'))
  const commerceUsesKit = parsedFiles.some(
    (f) =>
      f.relPath === 'server/commerce.ts' &&
      f.specifiers.some(
        (s) =>
          s === '@aisaaskit/kit/commerce' ||
          s === '@aisaas/kit/commerce' ||
          s === '@aisaaskit/kit/billing' ||
          s === '@aisaas/kit/billing',
      ),
  )
  const explicitBillingFilePathRe = /(?:commerce|billing|paddle|payment|subscription)/i
  const genericWebhookFilePathRe = /webhook/i
  const billingWebhookRouteRe =
    /['"`]\/api\/(?:billing\/webhook|webhooks?\/paddle|paddle\/(?:pro-)?webhook|webhook)\b/

  const localDefineActionFnRe =
    /(?:^|[^\w$])(?:export\s+)?(?:async\s+)?function\s+defineAction\s*(?:<[^>{]*>)?\s*\(/m
  const localDefineActionVarRe =
    /(?:^|[^\w$])(?:export\s+)?(?:const|let|var)\s+defineAction\s*(?::[^=\n]+)?=/m
  const subtleHmacVerifyRe =
    /crypto\.subtle\.verify\s*\(\s*(?:['"`]HMAC['"`]|\{\s*name\s*:\s*['"`]HMAC['"`])/i
  const anyHmacSignalRe =
    /(?:crypto\.subtle\.(?:verify|sign|importKey)\s*\([^)]*['"`]HMAC['"`]|\bcreateHmac\s*\()/i
  const rawFetchAnalyticsRe = /\bfetch\s*\(\s*['"`]\/e(?:['"`?/#])/
  const faqJsonLdRe = /['"]@type['"]\s*:\s*['"]FAQPage['"]/

  for (const file of parsedFiles) {
    for (const spec of file.specifiers) {
      if (SDK_SUBPATH_RE.test(spec)) {
        usedSubpathsSet.add(spec)
      }
    }

    // 1. Shadowed primitives (hard failure)
    if (localDefineActionFnRe.test(file.stripped) || localDefineActionVarRe.test(file.stripped)) {
      shadowedPrimitives.push({
        file: file.relPath,
        symbol: 'defineAction',
        message: `${file.relPath} defines a local defineAction instead of importing { defineAction } from '@aisaaskit/core'.`,
      })
    }

    // 2. Hand-written duplicates (warning by default, blocking under --strict)
    const importsBilling = file.specifiers.some(
      (s) =>
        s === '@aisaaskit/kit/billing' ||
        s === '@aisaas/kit/billing' ||
        s === '@aisaaskit/kit/commerce' ||
        s === '@aisaas/kit/commerce',
    )
    const isFrontendFile = file.relPath.startsWith('web/') || file.isAstro
    const isToolActionFile = /(?:^|\/)actions\//i.test(file.relPath)
    const isBillingWebhookFile =
      explicitBillingFilePathRe.test(file.relPath) ||
      (!isToolActionFile && genericWebhookFilePathRe.test(file.relPath)) ||
      billingWebhookRouteRe.test(file.stripped)
    const hasSubtleHmac = subtleHmacVerifyRe.test(file.stripped)
    const hasExplicitPaddleSignature =
      (/\bts=/.test(file.stripped) && /\bh1=/.test(file.stripped)) ||
      (/paddle-signature/i.test(file.stripped) &&
        (hasSubtleHmac || anyHmacSignalRe.test(file.stripped)))
    if (
      !isFrontendFile &&
      !importsBilling &&
      (hasExplicitPaddleSignature ||
        (hasSubtleHmac && (!commerceUsesKit || isBillingWebhookFile)))
    ) {
      handWrittenDuplicates.push({
        file: file.relPath,
        kind: 'hand_written_paddle_hmac',
        recommendation:
          "Use verifyAndNormalizeBillingWebhook() from '@aisaaskit/kit/billing' instead of hand-written HMAC verification.",
        message: `${file.relPath} implements hand-written Paddle/HMAC webhook verification without importing '@aisaaskit/kit/billing'.`,
      })
    }

    if (
      hasTrackerWrapper &&
      file.relPath.startsWith('web/src/') &&
      file.relPath !== 'web/src/lib/tracker.ts' &&
      rawFetchAnalyticsRe.test(file.stripped)
    ) {
      handWrittenDuplicates.push({
        file: file.relPath,
        kind: 'raw_fetch_analytics_endpoint',
        recommendation:
          "Import getBrowserTracker() from 'web/src/lib/tracker.ts' instead of calling raw fetch('/e').",
        message: `${file.relPath} calls raw fetch('/e') directly while web/src/lib/tracker.ts exists.`,
      })
    }

    const importsSeo = file.specifiers.some(
      (s) => s === '@aisaaskit/kit/seo' || s === '@aisaas/kit/seo',
    )
    const isMarkupFile = file.isAstro || extname(file.relPath) === '.tsx'
    if (isMarkupFile && !importsSeo && faqJsonLdRe.test(file.stripped)) {
      handWrittenDuplicates.push({
        file: file.relPath,
        kind: 'hand_written_faq_jsonld',
        recommendation:
          "Use FAQ JSON-LD helpers from '@aisaaskit/kit/seo' instead of hand-writing '@type': 'FAQPage' in page/component files.",
        message: `${file.relPath} hand-writes '@type': 'FAQPage' JSON-LD without importing '@aisaaskit/kit/seo'.`,
      })
    }
  }

  // 3. Dead SDK wrappers (hard failure)
  for (const wrapperRel of SDK_WRAPPER_CANDIDATES) {
    const wrapperFile = parsedFiles.find((f) => f.relPath === wrapperRel)
    if (!wrapperFile) continue
    const wrapperSdkImports = wrapperFile.specifiers.filter((s) => SDK_SUBPATH_RE.test(s)).sort()
    if (wrapperSdkImports.length === 0) continue

    const isImportedElsewhere = parsedFiles.some(
      (other) =>
        other.relPath !== wrapperRel &&
        other.specifiers.some((spec) => doesSpecifierImportWrapper(other.relPath, spec, wrapperRel)),
    )
    if (!isImportedElsewhere) {
      deadSdkWrappers.push({
        file: wrapperRel,
        sdk_imports: wrapperSdkImports,
        message: `${wrapperRel} imports ${wrapperSdkImports.join(', ')} but is not imported by any other active source file.`,
      })
    }
  }

  const warnings = handWrittenDuplicates.map((d) => `${d.message} ${d.recommendation}`)
  const passed =
    shadowedPrimitives.length === 0 &&
    deadSdkWrappers.length === 0 &&
    (!strict || handWrittenDuplicates.length === 0)

  return {
    skipped: false,
    ok: passed,
    passed,
    used_subpaths: Array.from(usedSubpathsSet).sort(),
    shadowed_primitives: shadowedPrimitives,
    dead_sdk_wrappers: deadSdkWrappers,
    hand_written_duplicates: handWrittenDuplicates,
    warnings,
  }
}
