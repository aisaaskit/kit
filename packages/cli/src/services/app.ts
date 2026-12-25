import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, posix, relative, resolve } from 'node:path'
import {
  AppGraphSchema,
  compareSemver,
  controlApiPath,
  DEFAULT_SDK_VERSION_POLICY,
  evaluateSdkVersionCompliance,
  EXIT_CODES,
  parseSemver,
  projectApiPath,
  TargetEnvSchema,
  type AppGraph,
  type CommandSpec,
  type SdkVersionComplianceReport,
} from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag } from '../core/argv.js'
import {
  attachIdempotentRequestHeaders,
  isRetryableHttp5xxResponse,
  resolveWriteRetryDelaysMs,
} from '../core/console-client.js'
import { CLI_API_VERSION, CLI_VERSION, resolveTemplatesDir } from '../core/constants.js'
import {
  AUTH_REQUIRED_CODE,
  authRequiredError,
  authRequiredLocalOnlyNotice,
} from '../core/auth-required.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../core/context-store.js'
import { CliExecutionError, gateFailedResult, okResult } from '../core/envelope.js'
import { stripJsCommentsPreservingLines } from '../core/js-lexer.js'
import { resolveTrackingFilePath, resolveWranglerConfigPath } from '../core/project-paths.js'
import { CommandRegistry, type CommandContext } from '../core/registry.js'
import { getGlobalStateDir } from '../core/telemetry.js'
import {
  inspectGitQuickStatus,
  inspectLocalAppDir,
  loadAppLinksState,
  reconcileAppsWithRemote,
  resolveAppsFilePath,
  saveAppLinksState,
  scanLocalRepoRoot,
  type LinkedAppEntry,
  type LocalRepoCandidate,
  type RemoteProjectRecord,
} from '../core/app-links.js'
import { parseJsonc, parseYaml, stringifyYaml } from '../core/yaml.js'
import {
  compileAppGraph,
  compileAppGraphWithDiagnostics,
  diffAppGraphs,
  parseAppGraphJson,
  parseTrackingEventsFromSource,
  pushAppGraphToDashboard,
  queryAppGraph,
} from './graph.js'
import { auditProjectSeoGeo } from './seo-audit.js'
import {
  auditCloudflareInsightsCsp,
  auditCreditsCronMaintenance,
  auditPricingLadderMonotonicity,
} from './credits-governance.js'
import {
  describeEjectedModule,
  detectManagedModules,
  MANAGED_MODULE_IDS,
  planModuleAdoption,
  type ManagedModuleId,
} from './managed-modules.js'
import {
  addAgentCapability,
  addCreditsCapability,
  addEmailCapability,
  addExtensionCapability,
  addMcpServerCapability,
  capabilityReport,
  inspectAgentWildcardRouting,
  probeCapabilities,
  syncGraphLock,
  verifyExtensionArchiveRoot,
} from './capabilities.js'
import {
  CANONICAL_DASHBOARD_SERVICE_NAME,
  DEPRECATED_DASHBOARD_SERVICE_NAME,
  inspectDeprecatedDashboardServiceBindings,
  inspectWranglerEnvironments,
  patchDeprecatedDashboardServiceBinding,
  runEnvCheck,
} from './env.js'
import { resolveControlPlaneCredentials } from './discover.js'
import {
  createConsoleAuthHttpError,
  extractCleanConsoleMessage,
  inspectProjectSdkVersions,
  loadEffectiveSdkVersionPolicy,
  reportProjectSdkVersions,
  runAppUpgrade,
  tryReportProjectSdkHeartbeat,
  type AppUpgradePlan,
} from './version-policy.js'

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.md',
  '.astro',
  '.html',
  '.css',
  '.txt',
  '.xml',
  '.sql',
  '.lock',
])

function toSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'my-saas'
}

export function sanitizeDomain(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^(?:https?:\/\/)+/i, '')
    .replace(/[/?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.+$/, '')
    .toLowerCase()
  return cleaned
}

export function deriveSandboxDomain(rawDomain: string): string {
  const domain = sanitizeDomain(rawDomain)
  if (!domain) return 'sandbox.example.com'
  if (domain.endsWith('.workers.dev')) {
    const dotIdx = domain.indexOf('.')
    const workerLabel = dotIdx > 0 ? domain.slice(0, dotIdx) : domain
    const rest = dotIdx > 0 ? domain.slice(dotIdx + 1) : ''
    if (domain.includes('-sandbox.') || workerLabel.endsWith('-sandbox')) {
      return domain
    }
    return rest ? `${workerLabel}-sandbox.${rest}` : domain
  }
  if (domain.startsWith('sandbox.')) return domain
  return `sandbox.${domain}`
}

function scaffoldMlWorkspace(
  projectDir: string,
  dryRun: boolean,
): string[] {
  const created: string[] = []
  const gitkeepRel = 'ml/datasets/.gitkeep'
  const gitkeepAbs = resolve(projectDir, gitkeepRel)
  if (!existsSync(gitkeepAbs)) {
    if (!dryRun) {
      mkdirSync(dirname(gitkeepAbs), { recursive: true })
      writeFileSync(gitkeepAbs, '', 'utf8')
    }
    created.push(gitkeepRel)
  }

  const rulesRel = 'spec/domain-rules.yaml'
  const rulesAbs = resolve(projectDir, rulesRel)
  if (!existsSync(rulesAbs)) {
    const domainSlug = basename(projectDir) || 'default'
    const starterRules = `schema_version: 1
domain: ${domainSlug}
rules:
  - id: starter_allow
    description: Starter deterministic rule placeholder for TS/Python parity checks.
    action: allow
    when:
      min_confidence: 0.5
`
    if (!dryRun) {
      mkdirSync(dirname(rulesAbs), { recursive: true })
      writeFileSync(rulesAbs, starterRules, 'utf8')
    }
    created.push(rulesRel)
  }
  return created
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function formatYamlScalar(value: string): string {
  if (/[:#[\]{}&*!|>'"%@`\n\r]/.test(value) || /^\s|\s$/.test(value)) {
    return JSON.stringify(value)
  }
  return value
}

function renderTemplateFileContent(
  raw: string,
  ext: string,
  replacements: Record<string, string>,
): string {
  let content = raw
  const isJsLike = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)
  const isHtml = ext === '.html'
  const isYaml = ext === '.yaml' || ext === '.yml'

  for (const [token, val] of Object.entries(replacements)) {
    if (token === '{{APP_NAME}}' && isJsLike) {
      const singleQuotedSafe = JSON.stringify(val).slice(1, -1).replace(/'/g, "\\'")
      content = content
        .split(`'${token}'`)
        .join(JSON.stringify(val))
        .split(`"${token}"`)
        .join(JSON.stringify(val))
        .split(token)
        .join(singleQuotedSafe)
    } else if (token === '{{APP_NAME}}' && isHtml) {
      content = content.split(token).join(escapeHtmlText(val))
    } else if (token === '{{APP_NAME}}' && isYaml) {
      content = content.split(token).join(formatYamlScalar(val))
    } else {
      content = content.split(token).join(val)
    }
  }
  return content
}

function copyTemplateDir(
  srcDir: string,
  destDir: string,
  replacements: Record<string, string>,
  createdFiles: string[],
  rootDest: string,
): void {
  mkdirSync(destDir, { recursive: true })
  const entries = readdirSync(srcDir).sort()
  const hasGitignoreTemplate = entries.includes('gitignore.template')
  for (const entry of entries) {
    if (['node_modules', 'dist', '.astro', '.wrangler', '.git'].includes(entry)) continue
    if (entry === '.gitignore' && hasGitignoreTemplate) continue
    if (basename(srcDir) === '.aisaas' && ['state', 'walkthrough', 'evidence'].includes(entry)) continue
    if (entry.startsWith('.dev.vars') || entry === '.env' || entry.startsWith('.env.')) continue
    const srcPath = join(srcDir, entry)
    const destPath = join(destDir, entry === 'gitignore.template' ? '.gitignore' : entry)
    let st
    try {
      st = statSync(srcPath)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      copyTemplateDir(srcPath, destPath, replacements, createdFiles, rootDest)
    } else {
      const ext = extname(entry)
      const isText = TEXT_EXTENSIONS.has(ext) || entry === 'aisaas.lock'
      if (isText) {
        const content = renderTemplateFileContent(readFileSync(srcPath, 'utf8'), ext, replacements)
        writeFileSync(destPath, content, 'utf8')
      } else {
        writeFileSync(destPath, readFileSync(srcPath))
      }
      createdFiles.push(relative(rootDest, destPath))
    }
  }
}

function walkRepoFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir).sort()) {
    if (
      entry === 'node_modules' ||
      entry === 'dist' ||
      entry === '.git' ||
      entry === '.astro' ||
      entry === '.wrangler' ||
      entry === '.claude'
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
      walkRepoFiles(full, out)
    } else if (st.isFile()) {
      out.push(full)
    }
  }
  return out
}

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
const SDK_SUBPATH_RE = /^@(?:aisaaskit|aisaas)\/(?:core|kit)(?:\/[^\s'"]+)?$/
const SDK_WRAPPER_CANDIDATES = ['server/kit.ts', 'web/src/lib/tracker.ts'] as const

export interface SdkShadowedPrimitiveFinding {
  file: string
  symbol: 'defineAction'
  message: string
}

export interface SdkDeadWrapperFinding {
  file: string
  sdk_imports: string[]
  message: string
}

export interface SdkHandWrittenDuplicateFinding {
  file: string
  kind: 'hand_written_paddle_hmac' | 'raw_fetch_analytics_endpoint' | 'hand_written_faq_jsonld'
  recommendation: string
  message: string
}

export interface SdkWiringAuditResult {
  skipped: boolean
  ok: boolean
  passed: boolean
  used_subpaths: string[]
  shadowed_primitives: SdkShadowedPrimitiveFinding[]
  dead_sdk_wrappers: SdkDeadWrapperFinding[]
  hand_written_duplicates: SdkHandWrittenDuplicateFinding[]
  warnings: string[]
}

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
    return depBuckets.some(
      (deps) => Boolean(deps && ('@aisaaskit/kit' in deps || '@aisaaskit/core' in deps)),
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

  const localDefineActionFnRe =
    /(?:^|[^\w$])(?:export\s+)?(?:async\s+)?function\s+defineAction\s*(?:<[^>{]*>)?\s*\(/m
  const localDefineActionVarRe =
    /(?:^|[^\w$])(?:export\s+)?(?:const|let|var)\s+defineAction\s*(?::[^=\n]+)?=/m
  const subtleHmacVerifyRe =
    /crypto\.subtle\.verify\s*\(\s*(?:['"`]HMAC['"`]|\{\s*name\s*:\s*['"`]HMAC['"`])/i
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
      (s) => s === '@aisaaskit/kit/billing' || s === '@aisaas/kit/billing',
    )
    if (
      !importsBilling &&
      (subtleHmacVerifyRe.test(file.stripped) ||
        (/\bts=/.test(file.stripped) && /\bh1=/.test(file.stripped)))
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

function loadGraphInput(refPath: string, cwd: string): AppGraph {
  const abs = resolve(cwd, refPath)
  if (!existsSync(abs)) {
    throw new CliExecutionError({
      code: 'GRAPH_INPUT_NOT_FOUND',
      category: 'args',
      reason: `Graph path "${refPath}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const st = statSync(abs)
  if (st.isDirectory()) {
    return compileAppGraph(abs)
  }
  try {
    const raw = JSON.parse(readFileSync(abs, 'utf8'))
    return parseAppGraphJson(raw)
  } catch (err) {
    throw new CliExecutionError({
      code: 'INVALID_GRAPH_FILE',
      category: 'contract',
      reason: `Failed to parse AppGraph JSON from "${refPath}": ${(err as Error).message}`,
      exitCode: EXIT_CODES.CONTRACT_CONFLICT,
    })
  }
}

function resolveBaselineGraphSnapshot(
  projectDir: string,
): { path: string; source: string; graph: AppGraph } | null {
  const tryLoadFile = (absPath: string): AppGraph | null => {
    if (!existsSync(absPath)) return null
    try {
      const st = statSync(absPath)
      if (!st.isFile()) return null
      const raw = JSON.parse(readFileSync(absPath, 'utf8'))
      return parseAppGraphJson(raw)
    } catch {
      return null
    }
  }

  // 1. Latest snapshot in .aisaas/state/graphs/*.json (sorted by mtime desc, then filename desc)
  const stateGraphsDir = resolve(projectDir, '.aisaas', 'state', 'graphs')
  if (existsSync(stateGraphsDir) && statSync(stateGraphsDir).isDirectory()) {
    const candidates = readdirSync(stateGraphsDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const abs = join(stateGraphsDir, name)
        let mtimeMs = 0
        try {
          mtimeMs = statSync(abs).mtimeMs
        } catch {
          mtimeMs = 0
        }
        return { name, abs, mtimeMs }
      })
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)))

    for (const candidate of candidates) {
      const graph = tryLoadFile(candidate.abs)
      if (graph) {
        return {
          path: candidate.abs,
          source: relative(projectDir, candidate.abs).split('\\').join('/'),
          graph,
        }
      }
    }
  }

  // 2. Explicit baseline & cached graph paths
  const directCandidates = [
    '.aisaas/app-graph.json',
    '.aisaas/state/graph-last-push.json',
    '.aisaas/graph.json',
  ]
  for (const relPath of directCandidates) {
    const abs = resolve(projectDir, relPath)
    const graph = tryLoadFile(abs)
    if (graph) {
      return { path: abs, source: relPath, graph }
    }
  }

  // 3. Latest deploy plan carrying an embedded graph snapshot (if present)
  const plansDir = resolve(projectDir, '.aisaas', 'state', 'plans')
  if (existsSync(plansDir) && statSync(plansDir).isDirectory()) {
    const planCandidates = readdirSync(plansDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const abs = join(plansDir, name)
        let mtimeMs = 0
        try {
          mtimeMs = statSync(abs).mtimeMs
        } catch {
          mtimeMs = 0
        }
        return { name, abs, mtimeMs }
      })
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)))

    for (const candidate of planCandidates) {
      try {
        const raw = JSON.parse(readFileSync(candidate.abs, 'utf8')) as Record<string, unknown>
        const embedded = raw.graph ?? raw.app_graph ?? raw.graph_snapshot
        if (embedded && typeof embedded === 'object') {
          const graph = parseAppGraphJson(embedded)
          return {
            path: candidate.abs,
            source: relative(projectDir, candidate.abs).split('\\').join('/'),
            graph,
          }
        }
      } catch {
        // ignore non-graph plan files
      }
    }
  }

  return null
}

function applyToolFirstMinimalPrune(
  targetDir: string,
  meta: { appName: string; slug: string; domain: string; sandboxDomain: string },
  createdFiles: string[],
): string[] {
  const removePaths = [
    'database',
    'server/commerce.ts',
    'server/workspace.ts',
    'server/jobs',
    'server/services',
    'server/actions',
    'server/kit.ts',
    'shared/schemas.ts',
    'public/js',
    'web/src/pages/AccountPage.tsx',
    'web/src/pages/BillingPage.tsx',
    'web/src/pages/LoginPage.tsx',
    'web/src/pages/PricingPage.tsx',
    'web/src/pages/LegalPage.tsx',
    'web/src/components/Workspace.tsx',
    'web/src/components/ToolWorkbench.tsx',
    'web/src/components/ui',
    'web/src/lib/auth.tsx',
    'web/src/lib/tracker.ts',
    'tests/commerce.test.mjs',
    'tests/business.mjs',
  ]

  for (const rel of removePaths) {
    const abs = resolve(targetDir, rel)
    if (existsSync(abs)) {
      rmSync(abs, { recursive: true, force: true })
    }
  }

  const minimalServerIndex = `import { Hono } from 'hono'
import { buildFaqPageJsonLd, buildWebApplicationJsonLd } from '@aisaaskit/kit/seo'
import { FAQ_ITEMS, LANDING_META } from '../web/src/data/landing.js'

export interface EnvBindings {
  ENVIRONMENT?: string
  ROBOTS_NOINDEX?: string
  ASSETS?: {
    fetch(request: Request): Promise<Response>
  }
}

const DEFAULT_HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://cloudflareinsights.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

export const app = new Hono<{ Bindings: EnvBindings }>()

function isSandboxNoindex(c: { env?: EnvBindings; req: { url: string } }): boolean {
  if (c.env?.ENVIRONMENT === 'sandbox' || c.env?.ROBOTS_NOINDEX === 'true') return true
  try {
    return new URL(c.req.url).hostname.endsWith('.workers.dev')
  } catch {
    return false
  }
}

export function enrichHtmlForRoute(
  html: string,
  _pathname: string,
  envNoindex: boolean,
  ssrRootHtml?: string,
): string {
  const robotsTag = envNoindex
    ? '<meta name="robots" content="noindex, nofollow" />'
    : '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />'
  const jsonLd = [
    buildWebApplicationJsonLd({
      name: ${JSON.stringify(meta.appName)},
      url: ${JSON.stringify(`https://${meta.domain}/`)},
      description: LANDING_META.description,
      applicationCategory: 'UtilitiesApplication',
      operatingSystem: 'Web',
      price: '0',
      priceCurrency: 'USD',
    }),
    buildFaqPageJsonLd(FAQ_ITEMS),
  ]
    .map((item) => \`<script type="application/ld+json">\${JSON.stringify(item).replace(/</g, '\\\\u003c')}</script>\`)
    .join('\\n    ')

  let next = html
  if (next.includes('<!--AISAAS_ROBOTS-->')) {
    next = next.replace('<!--AISAAS_ROBOTS-->', robotsTag)
  } else {
    next = next.replace(/<meta\\s+name="robots"\\s+content="[^"]*"\\s*\\/?>/i, robotsTag)
  }
  if (next.includes('<!--AISAAS_JSONLD-->')) {
    next = next.replace('<!--AISAAS_JSONLD-->', jsonLd)
  }
  if (ssrRootHtml !== undefined) {
    next = next.replace('<!--AISAAS_SSR_ROOT-->', () => ssrRootHtml)
  }
  return next
}

app.use('*', async (c, next) => {
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('X-Frame-Options', 'DENY')
  if (isSandboxNoindex(c)) {
    c.header('X-Robots-Tag', 'noindex, nofollow')
  }
  if ((c.res.headers.get('content-type') || '').includes('text/html')) {
    c.header('Content-Security-Policy', DEFAULT_HTML_CSP)
  }
})

app.get('/favicon.ico', (c) => c.redirect('/favicon.svg', 301))

app.get('/robots.txt', async (c) => {
  if (isSandboxNoindex(c)) {
    return c.text('User-agent: *\\nDisallow: /\\n', 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Robots-Tag': 'noindex, nofollow',
    })
  }
  if (c.env?.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw)
  }
  return c.text('User-agent: *\\nAllow: /\\n')
})

app.get('/api/health', (c) => {
  return c.json({
    ok: true,
    service: ${JSON.stringify(meta.slug)},
    env: c.env?.ENVIRONMENT ?? 'local',
    noindex: isSandboxNoindex(c),
    timestamp: new Date().toISOString(),
  })
})

app.all('*', async (c) => {
  if (c.env?.ASSETS) {
    const assetRes = await c.env.ASSETS.fetch(c.req.raw)
    if (c.req.method === 'GET' && (assetRes.headers.get('content-type') || '').includes('text/html')) {
      const pathname = new URL(c.req.url).pathname
      const enriched = enrichHtmlForRoute(await assetRes.text(), pathname, isSandboxNoindex(c))
      const headers = new Headers(assetRes.headers)
      headers.delete('content-length')
      headers.set('content-type', 'text/html; charset=utf-8')
      return new Response(enriched, { status: assetRes.status, headers })
    }
    return new Response(assetRes.body, assetRes)
  }
  return c.text('Not Found', 404)
})

export default app
`

  const minimalWranglerJsonc = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "${meta.slug}",
  "main": "server/index.ts",
  "compatibility_date": "2026-01-15",
  "assets": {
    "directory": "./dist",
    "binding": "ASSETS",
    "html_handling": "none",
    "not_found_handling": "single-page-application",
    "run_worker_first": true
  },
  "vars": {
    "ENVIRONMENT": "local",
    "ROBOTS_NOINDEX": "true"
  },
  "env": {
    "sandbox": {
      "name": "${meta.slug}-sandbox",
      // Optional same-account enterprise optimization:
      // "services": [{ "binding": "DASHBOARD", "service": "aisaas-dashboard" }],
      "vars": {
        "ENVIRONMENT": "sandbox",
        "ROBOTS_NOINDEX": "true",
        "AISAAS_DASHBOARD_URL": "https://console-sandbox.aisaaskit.app"
      }
    },
    "production": {
      "name": "${meta.slug}-production",
      // Optional same-account enterprise optimization:
      // "services": [{ "binding": "DASHBOARD", "service": "aisaas-dashboard" }],
      "vars": {
        "ENVIRONMENT": "production",
        "ROBOTS_NOINDEX": "false",
        "AISAAS_DASHBOARD_URL": "https://console.aisaaskit.app"
      }
    }
  }
}
`

  const minimalViteConfig = `import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const apiOrigin = process.env.API_ORIGIN || 'http://127.0.0.1:8787'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 4321,
    proxy: {
      '/api': { target: apiOrigin, changeOrigin: true },
      '/e': { target: apiOrigin, changeOrigin: true },
    },
  },
})
`

  const minimalDevScript = `import { spawnSync } from 'node:child_process'
const port = process.env.PORT || '4321'
const ip = process.env.HOST || '127.0.0.1'
const childEnv = { ...process.env, CI: '1' }
delete childEnv.CLOUDFLARE_API_TOKEN
for (const [bin, ...args] of [
  ['vite', 'build'],
  ['wrangler', 'dev', '--local', '--port', port, '--ip', ip, '--inspector-port', '0'],
]) {
  const result = spawnSync(bin, args, { stdio: 'inherit', env: childEnv })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
`

  const minimalTsConfig = `{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["web/src", "server", "shared", "tests", "aisaas.config.ts", "vite.config.ts"]
}
`

  const minimalAisaasConfig = `export const aisaasConfig = {
  projectId: ${JSON.stringify(meta.slug)},
  name: ${JSON.stringify(meta.appName)},
  template: 'tool-first',
  minimal: true,
  domains: {
    local: 'http://localhost:4321',
    sandbox: ${JSON.stringify(`https://${meta.sandboxDomain}`)},
    production: ${JSON.stringify(`https://${meta.domain}`)},
  },
  channels: ['web'],
  capabilities: ['seo'],
  plugins: [],
} as const

export default aisaasConfig
`

  const minimalProfileYaml = `project_id: ${meta.slug}
name: ${formatYamlScalar(meta.appName)}
template: tool-first
minimal: true
capabilities: [seo]
primary_goal: "Deliver a fast, clean Cloudflare Worker + React/Vite site with strong SEO/GEO foundations."
autonomy:
  level: A2
  pull_interval_seconds: 120
  daily_budget_usd: 15
  auto_release_allowlist:
    enabled: false
    paths: []
    require_independent_verify: true
    allow_schema_migrations: false
funnels:
  - id: core_site
    name: "Core Site Engagement Funnel"
    events: [page_view, page_engaged]
guardrails:
  - zero_login_wall_public_entry
  - faq_jsonld_exact_parity
  - zero_cross_env_resource_mixing
rollback:
  strategy: code_only
  require_health_check: true
`

  const minimalJourneyYaml = `id: core-site-journey
title: "Public visitor loads the entry page with core content and SEO metadata"
graph_node_ids: [page:/]
steps:
  - action: visit
    path: /
    expect:
      status: 200
      h1_count: 1
      ssr_words_min: 60
`

  const minimalTrackingTs = `import { z } from 'zod'

export interface TrackingEventDef<T extends z.ZodTypeAny = z.ZodTypeAny> {
  source: 'client' | 'server' | 'both'
  passive: boolean
  properties: T
  destinations: ReadonlyArray<'first_party' | 'ga4'>
}

export function defineTracking<
  TEvents extends Record<string, TrackingEventDef>,
>(config: { events: TEvents }) {
  return config
}

export const tracking = defineTracking({
  events: {
    page_view: {
      source: 'client',
      passive: true,
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    page_engaged: {
      source: 'client',
      passive: false,
      properties: z.object({
        trigger: z.enum(['scroll', 'tap', 'key', 'time']),
      }),
      destinations: ['first_party'],
    },
  },
})

export type TrackingEventName = keyof typeof tracking.events

export const ALLOWED_TRACKING_EVENTS = new Set<string>(
  Object.keys(tracking.events),
)
`

  const minimalSiteHeader = `export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/85 backdrop-blur-md">
      <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-4 py-3 sm:px-5">
        <a
          href="/"
          className="inline-flex items-center gap-2 text-base font-bold tracking-tight text-slate-950 no-underline"
        >
          <img src="/favicon.svg" alt="" width={24} height={24} className="block rounded-md" />
          <span>{${JSON.stringify(meta.appName)}}</span>
        </a>
        <nav className="inline-flex items-center gap-5" aria-label="Primary navigation">
          <a href="/" className="text-sm font-medium text-slate-600 no-underline hover:text-slate-950">
            Home
          </a>
          <a href="#faq" className="text-sm font-medium text-slate-600 no-underline hover:text-slate-950">
            FAQ
          </a>
        </nav>
      </div>
    </header>
  )
}
`

  const minimalHomePage = `import { AnswerCard } from '../components/AnswerCard'
import { ComparisonTable } from '../components/ComparisonTable'
import { FaqAccordion } from '../components/FaqAccordion'
import { RelatedLinks } from '../components/RelatedLinks'
import { ResultSpacer } from '../components/ResultSpacer'
import {
  ANSWER_CARD,
  COMPARISON_COLUMNS,
  COMPARISON_ROWS,
  FAQ_ITEMS,
  LANDING_META,
  RELATED_LINKS,
} from '../data/landing'

export function HomePage() {
  return (
    <article>
      <header className="mb-6">
        <h1 className="m-0 mb-3 text-3xl font-bold tracking-tight text-slate-950 sm:text-5xl">
          {${JSON.stringify(meta.appName)}}
        </h1>
        <p className="m-0 text-base text-slate-600 sm:text-lg">{LANDING_META.description}</p>
      </header>

      <ResultSpacer id="main-output" minHeight="120px" label="Primary output area">
        <p className="m-0 text-sm text-slate-600">
          Fast, login-free Cloudflare Worker + React/Vite starter ready for your content or tool.
        </p>
      </ResultSpacer>

      <AnswerCard
        heading={ANSWER_CARD.heading}
        summary={ANSWER_CARD.summary}
        highlights={ANSWER_CARD.highlights}
      />

      <ComparisonTable
        heading="Overview"
        caption="Key capabilities at a glance."
        columns={COMPARISON_COLUMNS}
        rows={COMPARISON_ROWS}
      />

      <FaqAccordion heading="Frequently Asked Questions" items={FAQ_ITEMS} />

      <RelatedLinks heading="Explore More" links={RELATED_LINKS} />
    </article>
  )
}
`

  const minimalAppTsx = `import { SiteFooter } from './components/SiteFooter'
import { SiteHeader } from './components/SiteHeader'
import { HomePage } from './pages/HomePage'

export function App() {
  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader />
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-5">
        <HomePage />
      </main>
      <SiteFooter />
    </div>
  )
}
`

  const minimalTestTs = `import { describe, expect, it } from 'vitest'
import app from '../server/index.js'

describe(${JSON.stringify(`${meta.slug} minimal worker`)}, () => {
  it('returns healthy JSON and security headers on /api/health', async () => {
    const res = await app.request('http://localhost/api/health')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    const body = (await res.json()) as { ok: boolean; service: string }
    expect(body.ok).toBe(true)
    expect(body.service).toBe(${JSON.stringify(meta.slug)})
  })
})
`

  const minimalEntryServerTsx = `import { StrictMode } from 'react'
import { renderToString } from 'react-dom/server'
import { App } from './App'

export const PRERENDER_ROUTES = ['/'] as const

export function render(): string {
  return renderToString(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
`

  writeFileSync(resolve(targetDir, 'server', 'index.ts'), minimalServerIndex, 'utf8')
  writeFileSync(resolve(targetDir, 'wrangler.jsonc'), minimalWranglerJsonc, 'utf8')
  writeFileSync(resolve(targetDir, 'vite.config.ts'), minimalViteConfig, 'utf8')
  writeFileSync(resolve(targetDir, 'scripts', 'dev.mjs'), minimalDevScript, 'utf8')
  writeFileSync(resolve(targetDir, 'tsconfig.json'), minimalTsConfig, 'utf8')
  writeFileSync(resolve(targetDir, 'aisaas.config.ts'), minimalAisaasConfig, 'utf8')
  writeFileSync(resolve(targetDir, '.aisaas', 'profile.yaml'), minimalProfileYaml, 'utf8')
  mkdirSync(resolve(targetDir, '.aisaas', 'journeys'), { recursive: true })
  writeFileSync(resolve(targetDir, '.aisaas', 'journeys', 'core-tool.yaml'), minimalJourneyYaml, 'utf8')
  writeFileSync(resolve(targetDir, 'shared', 'tracking.ts'), minimalTrackingTs, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'components', 'SiteHeader.tsx'), minimalSiteHeader, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'pages', 'HomePage.tsx'), minimalHomePage, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'App.tsx'), minimalAppTsx, 'utf8')
  writeFileSync(resolve(targetDir, 'web', 'src', 'entry-server.tsx'), minimalEntryServerTsx, 'utf8')
  writeFileSync(resolve(targetDir, 'tests', 'tool.test.ts'), minimalTestTs, 'utf8')

  return createdFiles.filter((rel) => existsSync(resolve(targetDir, rel)))
}

const INIT_THEME_PRESETS = {
  'studio-slate': {
    canvas: '#fafafa',
    surface: '#ffffff',
    chrome: '#f4f4f5',
    border: '#e4e4e7',
    borderStrong: '#d4d4d8',
    fg: '#09090b',
    fgSecondary: '#3f3f46',
    muted: '#71717a',
    primary: '#09090b',
    primaryHover: '#27272a',
    primaryFg: '#ffffff',
  },
  'warm-craft': {
    canvas: '#faf8f5',
    surface: '#ffffff',
    chrome: '#f5f1e8',
    border: '#e7e5e4',
    borderStrong: '#d6d3d1',
    fg: '#1c1917',
    fgSecondary: '#44403c',
    muted: '#78716c',
    primary: '#b45309',
    primaryHover: '#92400e',
    primaryFg: '#ffffff',
  },
  'dev-emerald': {
    canvas: '#fbfcfd',
    surface: '#ffffff',
    chrome: '#f1f5f9',
    border: '#e2e8f0',
    borderStrong: '#cbd5e1',
    fg: '#0b1220',
    fgSecondary: '#334155',
    muted: '#64748b',
    primary: '#059669',
    primaryHover: '#047857',
    primaryFg: '#ffffff',
  },
  'arcade-atlas': {
    canvas: '#f6f8fb',
    surface: '#ffffff',
    chrome: '#0b1f33',
    border: '#dbe4ee',
    borderStrong: '#cbd5e1',
    fg: '#0b1f33',
    fgSecondary: '#334155',
    muted: '#64748b',
    primary: '#f59e0b',
    primaryHover: '#d97706',
    primaryFg: '#0b1f33',
  },
} as const

type InitThemePresetId = keyof typeof INIT_THEME_PRESETS

function applyInitThemePreset(targetDir: string, presetId: InitThemePresetId): void {
  const theme = INIT_THEME_PRESETS[presetId]
  const cssPath = resolve(targetDir, 'web', 'src', 'styles', 'globals.css')
  if (existsSync(cssPath)) {
    let css = readFileSync(cssPath, 'utf8')
    const replacements: Array<[string, string]> = [
      ['--canvas', theme.canvas],
      ['--surface', theme.surface],
      ['--chrome', theme.chrome],
      ['--border', theme.border],
      ['--border-strong', theme.borderStrong],
      ['--fg', theme.fg],
      ['--fg-secondary', theme.fgSecondary],
      ['--muted', theme.muted],
      ['--primary', theme.primary],
      ['--primary-hover', theme.primaryHover],
      ['--primary-fg', theme.primaryFg],
    ]
    let matchedAny = false
    for (const [token, val] of replacements) {
      const re = new RegExp(`(${token}\\s*:\\s*)[^;]+;`)
      if (re.test(css)) {
        css = css.replace(re, `$1${val};`)
        matchedAny = true
      }
    }
    if (!matchedAny) {
      const tokenBlock = `:root {\n  --canvas: ${theme.canvas};\n  --surface: ${theme.surface};\n  --chrome: ${theme.chrome};\n  --border: ${theme.border};\n  --border-strong: ${theme.borderStrong};\n  --fg: ${theme.fg};\n  --fg-secondary: ${theme.fgSecondary};\n  --muted: ${theme.muted};\n  --primary: ${theme.primary};\n  --primary-hover: ${theme.primaryHover};\n  --primary-fg: ${theme.primaryFg};\n}\n\n`
      css = css.replace('@import "tailwindcss";\n', `@import "tailwindcss";\n\n${tokenBlock}`)
    }
    writeFileSync(cssPath, css, 'utf8')
  }
  const indexPath = resolve(targetDir, 'index.html')
  if (existsSync(indexPath)) {
    let html = readFileSync(indexPath, 'utf8')
    html = html
      .replace(/--ssr-bg:[^;}"']+/g, `--ssr-bg:${theme.canvas}`)
      .replace(/--ssr-fg:[^;}"']+/g, `--ssr-fg:${theme.fg}`)
      .replace(/--ssr-muted:[^;}"']+/g, `--ssr-muted:${theme.muted}`)
      .replace(/--ssr-border:[^;}"']+/g, `--ssr-border:${theme.border}`)
      .replace(/--ssr-primary:[^;}"']+/g, `--ssr-primary:${theme.primary}`)
      .replace(/--ssr-primary-fg:[^;}"']+/g, `--ssr-primary-fg:${theme.primaryFg}`)
    writeFileSync(indexPath, html, 'utf8')
  }
}

const APP_INIT_SPEC: CommandSpec = {
  id: 'project.init',
  path: ['project', 'init'],
  summary: 'Scaffold a Section 3.2 standard AISaaS project from an official template (tool-first or game-portal)',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Application name (positional)' },
      template: { type: 'string', enum: ['tool-first', 'game-portal'], default: 'tool-first' },
      dir: { type: 'string', description: 'Destination directory (defaults to ./<slug>)' },
      domain: { type: 'string', description: 'Optional production domain' },
      minimal: {
        type: 'boolean',
        default: false,
        description:
          'Scaffold a lean Cloudflare Worker + React + Vite site without demo commerce, billing, workspace, jobs, or database boilerplate (tool-first template)',
      },
      with: {
        type: 'string',
        description:
          'Optional comma-separated capabilities or extractor modules to scaffold (e.g. billing,credits,email,agent,extractors)',
      },
      theme: {
        type: 'string',
        enum: ['studio-slate', 'warm-craft', 'dev-emerald', 'arcade-atlas'],
        description:
          'Optional vertical design token preset applied to globals.css and inline critical .ssr-shell CSS (studio-slate | warm-craft | dev-emerald | arcade-atlas)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      template: { type: 'string' },
      theme: { type: 'string' },
      minimal: { type: 'boolean' },
      dir: { type: 'string' },
      files_created: { type: 'number' },
      graph_digest: { type: 'string' },
      git_initialized: { type: 'boolean' },
      git_init_command: { type: 'string' },
      extractors: { type: 'object' },
      next_steps: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Bootstrapping a new standalone Cloudflare Worker + React + Vite + Hono AISaaS product'],
  avoidWhen: ['Onboarding an existing repository (use `aisaaskit project adopt`)'],
  examples: [
    'aisaaskit project init my-tool --template tool-first --dir /tmp/my-tool --json',
    'aisaaskit project init my-docs --template tool-first --minimal --dir /tmp/my-docs --json',
    'aisaaskit project init my-tool --template tool-first --with extractors --dir /tmp/my-tool --json',
  ],
}

const APP_ADOPT_SPEC: CommandSpec = {
  id: 'project.adopt',
  path: ['project', 'adopt'],
  summary:
    'Adopt an existing repository into AISaaS (`--dir <path>`) or migrate an ejected kit module back onto @aisaaskit/kit (`<module> [--dry-run|--apply]`)',
  inputSchema: {
    type: 'object',
    properties: {
      module: {
        type: 'string',
        enum: [...MANAGED_MODULE_IDS],
        description:
          'Managed SDK module to adopt (also accepted as first positional: commerce, tracking-server, tracking-browser, billing-ui). Omit for whole-repo adoption.',
      },
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: {
        type: 'string',
        description: 'Path to repository (required for whole-repo adoption; defaults to cwd when adopting a module)',
      },
      apply: {
        type: 'boolean',
        description:
          'For module adoption: replace unmodified template copies with the thin kit wiring (preview only without --apply)',
      },
      'write-lock': {
        type: 'boolean',
        description: 'Write an initial aisaas.lock if missing (enabled automatically in non-dry-run whole-repo adopt)',
      },
      tier1: {
        type: 'boolean',
        description:
          'Non-invasive Tier-1 adoption for legacy Astro/multi-Worker repos: scaffold aisaas.config.ts, .aisaas/profile.yaml, aisaas.lock, and @aisaaskit/core + @aisaaskit/kit dependencies without rewriting existing Worker/billing runtimes',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string' },
      dry_run: { type: 'boolean' },
      tier: { type: 'string' },
      detected: { type: 'object' },
      gaps: { type: 'array' },
      warnings: { type: 'array' },
      tier1_actions: { type: 'array' },
      modified_files: { type: 'array' },
      module: { type: 'string' },
      status: { type: 'string', enum: ['managed', 'ejected', 'absent'] },
      kit_subpath: { type: 'string' },
      can_apply: { type: 'boolean' },
      applied: { type: 'boolean' },
      blockers: { type: 'array' },
      steps: { type: 'array' },
      hook_points: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Progressively onboarding an existing site (e.g. shopguard) without breaking existing code',
    'Migrating an ejected commerce/tracking/billing-ui template copy back onto @aisaaskit/kit (`aisaaskit project adopt <module> --dry-run`)',
  ],
  avoidWhen: ['Creating a brand new project from scratch (use `aisaaskit project init`)'],
  examples: [
    'aisaaskit project adopt --dir ./existing-site --dry-run --json',
    'aisaaskit project adopt --dir ./existing-site --tier1 --dry-run --json',
    'aisaaskit project adopt --dir ./existing-site --tier1 --json',
    'aisaaskit project adopt commerce --dry-run --json',
    'aisaaskit project adopt billing-ui --dir ./my-app --apply --json',
  ],
}

const APP_INSPECT_SPEC: CommandSpec = {
  id: 'project.inspect',
  path: ['project', 'inspect'],
  summary: 'Inspect project configuration, routes, tracking events, database tables, server/jobs/, and AppGraph summary',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      graph_digest: { type: 'string' },
      counts: { type: 'object' },
      job_count: { type: 'number' },
      jobs: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Getting a structured snapshot of an AISaaS project structure and declared background jobs'],
  avoidWhen: [],
  examples: ['aisaaskit project inspect --dir ./my-app --json', 'aisaaskit project inspect --project my-app --json'],
}

export interface SqlIndexDefinition {
  name: string
  table: string
  columns: string[]
}

export interface TemplateSchemaObjectsSummary {
  tables: string[]
  indexes: string[]
}

export interface TemplateSchemaObjects extends TemplateSchemaObjectsSummary {
  table_columns: Record<string, string[]>
  index_definitions: Record<string, SqlIndexDefinition>
  table_unique_keys?: Record<string, string[]>
}

export interface MissingUniqueConstraint {
  table: string
  column: string
  reason: string
  recommended_sql: string
}

export interface ChangedTemplateTable {
  table: string
  missing_columns: string[]
}

export interface ChangedTemplateIndex {
  index: string
  expected_table: string
  expected_columns: string[]
  actual_table: string | null
  actual_columns: string[]
}

export interface ChangedTemplateSchemaObjects {
  changed_tables: ChangedTemplateTable[]
  changed_indexes: ChangedTemplateIndex[]
}

export interface TemplateMigrationDriftAudit {
  template: string
  schema_check_mode: 'definition'
  missing_template_migrations: string[]
  satisfied_by_custom_migrations: string[]
  customized_starter_tables: string[]
  ignored_template_tables: string[]
  missing_template_schema_objects: TemplateSchemaObjectsSummary
  changed_template_schema_objects: ChangedTemplateSchemaObjects
  missing_unique_constraints: MissingUniqueConstraint[]
  drifted_template_migrations: string[]
}

const REQUIRED_ON_CONFLICT_UNIQUE_KEYS: ReadonlyArray<{
  table: string
  column: string
  indexName: string
}> = [
  {
    table: 'billing_orders',
    column: 'id',
    indexName: 'idx_billing_orders_id_unique',
  },
  {
    table: 'account_profiles',
    column: 'account',
    indexName: 'idx_account_profiles_account_unique',
  },
]

const TOOL_FIRST_STARTER_EXAMPLE_TABLES = new Set(['analyses'])

function loadIgnoredTemplateTables(projectDir: string): Set<string> {
  const ignored = new Set<string>()
  const profilePath = resolve(projectDir, '.aisaas', 'profile.yaml')
  if (!existsSync(profilePath)) return ignored
  try {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const raw = profile.ignored_template_tables
    const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
    for (const item of items) {
      if (typeof item === 'string' && item.trim().length > 0) {
        ignored.add(item.trim().toLowerCase())
      }
    }
  } catch {
    // ignore malformed profile.yaml
  }
  return ignored
}

export function simulateDryRunUpgradeAfter(
  projectDir: string,
  plan: AppUpgradePlan,
  policyPath?: string,
): SdkVersionComplianceReport {
  const { policy } = loadEffectiveSdkVersionPolicy(projectDir, policyPath)
  const hasPkgJson = existsSync(resolve(projectDir, 'package.json'))

  const resolvePlannedPackage = (
    pkgName: '@aisaaskit/core' | '@aisaaskit/kit',
  ): { declared: string | null; installed: string | null } => {
    const beforePkg = plan.before.packages.find((p) => p.package === pkgName)
    if (!hasPkgJson) {
      return {
        declared: beforePkg?.declared ?? null,
        installed: beforePkg?.installed ?? null,
      }
    }
    const change = plan.package_changes.find((c) => c.package === pkgName)
    const declared = change ? change.to : (beforePkg?.declared ?? null)
    if (change?.action === 'preserve_local_spec') {
      return { declared, installed: beforePkg?.installed ?? null }
    }
    if (declared && parseSemver(declared)) {
      return {
        declared,
        installed: declared.replace(/^[~^>=<\sv]+/, ''),
      }
    }
    return { declared, installed: beforePkg?.installed ?? null }
  }

  const corePlanned = resolvePlannedPackage('@aisaaskit/core')
  const kitPlanned = resolvePlannedPackage('@aisaaskit/kit')

  return evaluateSdkVersionCompliance({
    cliVersion: CLI_VERSION,
    coreDeclared: corePlanned.declared,
    coreInstalled: corePlanned.installed,
    kitDeclared: kitPlanned.declared,
    kitInstalled: kitPlanned.installed,
    lockCliVersion: plan.lock_changes.cli_version.to,
    lockSdkVersion: plan.lock_changes.sdk_version.to,
    policy,
  })
}

const SQL_IDENT_PART = '(?:`[^`]+`|"[^"]+"|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)'
const CREATE_TABLE_STATEMENT_RE = new RegExp(
  `\\bCREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)
const ALTER_TABLE_ADD_COLUMN_RE = new RegExp(
  `\\bALTER\\s+TABLE\\s+(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+ADD\\s+(COLUMN\\s+)?(${SQL_IDENT_PART})`,
  'gi',
)
const ALTER_TABLE_RENAME_TO_RE = new RegExp(
  `\\bALTER\\s+TABLE\\s+(?:ONLY\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+RENAME\\s+TO\\s+(${SQL_IDENT_PART})`,
  'gi',
)
const ALTER_TABLE_RENAME_COLUMN_RE = new RegExp(
  `\\bALTER\\s+TABLE\\s+(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+RENAME\\s+(?:COLUMN\\s+)?(?!TO\\b)(${SQL_IDENT_PART})\\s+TO\\s+(${SQL_IDENT_PART})`,
  'gi',
)
const DROP_TABLE_STATEMENT_RE = new RegExp(
  `\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)
const CREATE_INDEX_STATEMENT_RE = new RegExp(
  `\\bCREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})\\s+ON\\s+(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)
const DROP_INDEX_STATEMENT_RE = new RegExp(
  `\\bDROP\\s+INDEX\\s+(?:IF\\s+EXISTS\\s+)?(?:${SQL_IDENT_PART}\\s*\\.\\s*)?(${SQL_IDENT_PART})`,
  'gi',
)
const TABLE_CONSTRAINT_START_RE = /^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b/i
const ALTER_CONSTRAINT_KEYWORD_RE = /^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK)$/i
const LEADING_SQL_IDENT_RE = new RegExp(`^(${SQL_IDENT_PART})`)
const FULL_SQL_IDENT_RE = new RegExp(`^${SQL_IDENT_PART}$`)

function stripSqlComments(sql: string): string {
  let out = ''
  let i = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (quote) {
      out += ch
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          out += next
          i += 2
          continue
        }
        quote = null
      }
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '-' && next === '-') {
      out += ' '
      i += 2
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      out += ' '
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1
      if (i < sql.length) i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function unquoteSqlIdent(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function extractBalancedParens(
  sql: string,
  openParenIdx: number,
): { body: string; endIndex: number } | null {
  if (sql[openParenIdx] !== '(') return null
  let depth = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  for (let i = openParenIdx; i < sql.length; i += 1) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (quote) {
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          i += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth === 0) {
        return { body: sql.slice(openParenIdx + 1, i), endIndex: i }
      }
    }
  }
  return null
}

function splitTopLevelCommaItems(body: string): string[] {
  const items: string[] = []
  let depth = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  let start = 0
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!
    const next = body[i + 1]
    if (quote) {
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          i += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      const part = body.slice(start, i).trim()
      if (part) items.push(part)
      start = i + 1
    }
  }
  const tail = body.slice(start).trim()
  if (tail) items.push(tail)
  return items
}

function stripTopLevelParenthesizedGroups(sqlFragment: string): string {
  let out = ''
  let depth = 0
  let quote: "'" | '"' | '`' | '[' | null = null
  for (let i = 0; i < sqlFragment.length; i += 1) {
    const ch = sqlFragment[i]!
    const next = sqlFragment[i + 1]
    if (quote) {
      if (quote === '[') {
        if (ch === ']') quote = null
      } else if (ch === quote) {
        if (next === quote) {
          i += 1
          continue
        }
        quote = null
      }
      if (depth === 0) out += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      if (depth === 0) out += ' '
      continue
    }
    if (ch === '(') {
      depth += 1
      out += ' '
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
      out += ' '
    } else if (depth === 0) {
      out += ch
    }
  }
  return out
}

function parseCreateTableDefinition(body: string): { columns: string[]; uniqueKeys: string[] } {
  const cols = new Map<string, string>()
  const uniqueKeys = new Set<string>()
  for (const item of splitTopLevelCommaItems(body)) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const isQuotedStart =
      trimmed.startsWith('"') || trimmed.startsWith('`') || trimmed.startsWith('[')
    if (!isQuotedStart && TABLE_CONSTRAINT_START_RE.test(trimmed)) {
      const constraintMatch =
        /^(?:CONSTRAINT\s+(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+)?(?:PRIMARY\s+KEY|UNIQUE)\s*\(/i.exec(
          trimmed,
        )
      if (constraintMatch) {
        const openParenIdx = constraintMatch[0].length - 1
        const parens = extractBalancedParens(trimmed, openParenIdx)
        if (parens) {
          const keyCols = splitTopLevelCommaItems(parens.body)
            .map((part) => normalizeSqlIndexColumnExpr(part))
            .filter(Boolean)
          if (keyCols.length > 0) {
            uniqueKeys.add(keyCols.join(','))
          }
        }
      }
      continue
    }
    const identMatch = trimmed.match(LEADING_SQL_IDENT_RE)
    if (!identMatch?.[1]) continue
    const colName = unquoteSqlIdent(identMatch[1])
    if (!colName) continue
    const key = colName.toLowerCase()
    if (!cols.has(key)) cols.set(key, colName)
    const rest = trimmed.slice(identMatch[0].length)
    const topLevelRest = stripTopLevelParenthesizedGroups(rest)
    if (/\b(?:PRIMARY\s+KEY|UNIQUE)\b/i.test(topLevelRest)) {
      uniqueKeys.add(key)
    }
  }
  return {
    columns: Array.from(cols.values()),
    uniqueKeys: Array.from(uniqueKeys).sort(),
  }
}

function normalizeSqlIndexColumnExpr(raw: string): string {
  let expr = raw.trim()
  if (!expr) return ''
  for (let pass = 0; pass < 2; pass += 1) {
    expr = expr.replace(/\s+NULLS\s+(?:FIRST|LAST)\s*$/i, '').trim()
    expr = expr.replace(/\s+(?:ASC|DESC)\s*$/i, '').trim()
  }
  if (FULL_SQL_IDENT_RE.test(expr)) {
    return unquoteSqlIdent(expr).toLowerCase()
  }
  let out = ''
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]!
    if (ch === "'") {
      out += ch
      i += 1
      while (i < expr.length) {
        const c = expr[i]!
        out += c
        i += 1
        if (c === "'") {
          if (expr[i] === "'") {
            out += expr[i]!
            i += 1
          } else {
            break
          }
        }
      }
      continue
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      let ident = ''
      i += 1
      while (i < expr.length) {
        const c = expr[i]!
        i += 1
        if (c === close) {
          if (close !== ']' && expr[i] === close) {
            ident += close
            i += 1
          } else {
            break
          }
        } else {
          ident += c
        }
      }
      out += ident.trim().toLowerCase()
      continue
    }
    out += ch.toLowerCase()
    i += 1
  }
  return out
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim()
}

interface SqlSchemaAccumulator {
  tables: Map<string, string>
  tableNames: Map<string, string>
  tableColumns: Map<string, Map<string, string>>
  tableUniqueConstraints: Map<string, Set<string>>
  indexes: Map<string, string>
  indexDefinitions: Map<string, SqlIndexDefinition>
  uniqueIndexDefinitions: Map<string, { table: string; columns: string[] }>
}

function createSqlSchemaAccumulator(): SqlSchemaAccumulator {
  return {
    tables: new Map<string, string>(),
    tableNames: new Map<string, string>(),
    tableColumns: new Map<string, Map<string, string>>(),
    tableUniqueConstraints: new Map<string, Set<string>>(),
    indexes: new Map<string, string>(),
    indexDefinitions: new Map<string, SqlIndexDefinition>(),
    uniqueIndexDefinitions: new Map<string, { table: string; columns: string[] }>(),
  }
}

type SqlSchemaOperation =
  | { offset: number; kind: 'create_table'; name: string; columns: string[]; uniqueKeys: string[] }
  | { offset: number; kind: 'drop_table'; name: string }
  | { offset: number; kind: 'rename_table'; oldName: string; newName: string }
  | { offset: number; kind: 'add_column'; tableName: string; colName: string }
  | { offset: number; kind: 'rename_column'; tableName: string; oldCol: string; newCol: string }
  | {
      offset: number
      kind: 'create_index'
      name: string
      table: string
      columns: string[] | null
      unique: boolean
      partial: boolean
    }
  | { offset: number; kind: 'drop_index'; name: string }

function applySqlSchemaToAccumulator(sql: string, state: SqlSchemaAccumulator): void {
  const cleaned = stripSqlComments(sql)
  const ops: SqlSchemaOperation[] = []

  for (const match of cleaned.matchAll(CREATE_TABLE_STATEMENT_RE)) {
    const rawName = match[1]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    const afterMatchIdx = (match.index ?? 0) + match[0].length
    const rest = cleaned.slice(afterMatchIdx)
    const wsMatch = rest.match(/^\s*/)
    const parenIdx = afterMatchIdx + (wsMatch ? wsMatch[0].length : 0)
    const parens = extractBalancedParens(cleaned, parenIdx)
    const parsedDef = parens ? parseCreateTableDefinition(parens.body) : { columns: [], uniqueKeys: [] }
    ops.push({
      offset: match.index ?? 0,
      kind: 'create_table',
      name,
      columns: parsedDef.columns,
      uniqueKeys: parsedDef.uniqueKeys,
    })
  }

  for (const match of cleaned.matchAll(DROP_TABLE_STATEMENT_RE)) {
    const rawName = match[1]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'drop_table',
      name,
    })
  }

  for (const match of cleaned.matchAll(ALTER_TABLE_RENAME_TO_RE)) {
    const rawOld = match[1]
    const rawNew = match[2]
    if (!rawOld || !rawNew) continue
    const oldName = unquoteSqlIdent(rawOld)
    const newName = unquoteSqlIdent(rawNew)
    if (!oldName || !newName) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'rename_table',
      oldName,
      newName,
    })
  }

  for (const match of cleaned.matchAll(ALTER_TABLE_ADD_COLUMN_RE)) {
    const rawTable = match[1]
    const hasColumnKeyword = Boolean(match[2])
    const rawCol = match[3]
    if (!rawTable || !rawCol) continue
    const isQuotedCol =
      rawCol.startsWith('"') || rawCol.startsWith('`') || rawCol.startsWith('[')
    if (!hasColumnKeyword && !isQuotedCol && ALTER_CONSTRAINT_KEYWORD_RE.test(rawCol.trim())) {
      continue
    }
    const tableName = unquoteSqlIdent(rawTable)
    const colName = unquoteSqlIdent(rawCol)
    if (!tableName || !colName) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'add_column',
      tableName,
      colName,
    })
  }

  for (const match of cleaned.matchAll(ALTER_TABLE_RENAME_COLUMN_RE)) {
    const rawTable = match[1]
    const rawOldCol = match[2]
    const rawNewCol = match[3]
    if (!rawTable || !rawOldCol || !rawNewCol) continue
    const tableName = unquoteSqlIdent(rawTable)
    const oldCol = unquoteSqlIdent(rawOldCol)
    const newCol = unquoteSqlIdent(rawNewCol)
    if (!tableName || !oldCol || !newCol) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'rename_column',
      tableName,
      oldCol,
      newCol,
    })
  }

  for (const match of cleaned.matchAll(CREATE_INDEX_STATEMENT_RE)) {
    const isUnique = Boolean(match[1])
    const rawName = match[2]
    const rawTable = match[3]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    const table = rawTable ? unquoteSqlIdent(rawTable) : ''
    const afterMatchIdx = (match.index ?? 0) + match[0].length
    const rest = cleaned.slice(afterMatchIdx)
    const wsMatch = rest.match(/^\s*/)
    const parenIdx = afterMatchIdx + (wsMatch ? wsMatch[0].length : 0)
    const parens = extractBalancedParens(cleaned, parenIdx)
    const columns =
      table && parens
        ? splitTopLevelCommaItems(parens.body)
            .map((item) => normalizeSqlIndexColumnExpr(item))
            .filter(Boolean)
        : null
    const tailAfterParens = parens ? cleaned.slice(parens.endIndex + 1) : ''
    const isPartial = /^\s*WHERE\b/i.test(tailAfterParens)
    ops.push({
      offset: match.index ?? 0,
      kind: 'create_index',
      name,
      table,
      columns,
      unique: isUnique,
      partial: isPartial,
    })
  }

  for (const match of cleaned.matchAll(DROP_INDEX_STATEMENT_RE)) {
    const rawName = match[1]
    if (!rawName) continue
    const name = unquoteSqlIdent(rawName)
    if (!name) continue
    ops.push({
      offset: match.index ?? 0,
      kind: 'drop_index',
      name,
    })
  }

  ops.sort((a, b) => a.offset - b.offset)

  const addColumn = (tableKey: string, tableName: string, colName: string) => {
    if (!state.tableNames.has(tableKey)) state.tableNames.set(tableKey, tableName)
    let colMap = state.tableColumns.get(tableKey)
    if (!colMap) {
      colMap = new Map<string, string>()
      state.tableColumns.set(tableKey, colMap)
    }
    const colKey = colName.toLowerCase()
    if (!colMap.has(colKey)) colMap.set(colKey, colName)
  }

  for (const op of ops) {
    if (op.kind === 'create_table') {
      const key = op.name.toLowerCase()
      if (!state.tables.has(key)) state.tables.set(key, op.name)
      if (!state.tableNames.has(key)) state.tableNames.set(key, op.name)
      for (const col of op.columns) {
        addColumn(key, op.name, col)
      }
      if (op.uniqueKeys.length > 0) {
        let uqSet = state.tableUniqueConstraints.get(key)
        if (!uqSet) {
          uqSet = new Set<string>()
          state.tableUniqueConstraints.set(key, uqSet)
        }
        for (const uq of op.uniqueKeys) uqSet.add(uq)
      }
    } else if (op.kind === 'drop_table') {
      const key = op.name.toLowerCase()
      state.tables.delete(key)
      state.tableNames.delete(key)
      state.tableColumns.delete(key)
      state.tableUniqueConstraints.delete(key)
      for (const [idxKey, def] of Array.from(state.indexDefinitions.entries())) {
        if (def.table.toLowerCase() === key) {
          state.indexDefinitions.delete(idxKey)
          state.indexes.delete(idxKey)
        }
      }
      for (const [idxKey, def] of Array.from(state.uniqueIndexDefinitions.entries())) {
        if (def.table.toLowerCase() === key) {
          state.uniqueIndexDefinitions.delete(idxKey)
        }
      }
    } else if (op.kind === 'rename_table') {
      const oldKey = op.oldName.toLowerCase()
      const newKey = op.newName.toLowerCase()
      if (oldKey === newKey) continue
      const existingCols = state.tableColumns.get(oldKey)
      const existingUnique = state.tableUniqueConstraints.get(oldKey)
      const wasKnownTable = state.tables.has(oldKey) || Boolean(existingCols)
      state.tables.delete(oldKey)
      state.tableNames.delete(oldKey)
      state.tableColumns.delete(oldKey)
      state.tableUniqueConstraints.delete(oldKey)
      if (wasKnownTable) {
        state.tables.set(newKey, op.newName)
      }
      state.tableNames.set(newKey, op.newName)
      if (existingCols) {
        state.tableColumns.set(newKey, new Map(existingCols))
      }
      if (existingUnique) {
        state.tableUniqueConstraints.set(newKey, new Set(existingUnique))
      }
      for (const [idxKey, def] of state.indexDefinitions.entries()) {
        if (def.table.toLowerCase() === oldKey) {
          state.indexDefinitions.set(idxKey, { ...def, table: op.newName })
        }
      }
      for (const [idxKey, def] of state.uniqueIndexDefinitions.entries()) {
        if (def.table.toLowerCase() === oldKey) {
          state.uniqueIndexDefinitions.set(idxKey, { ...def, table: op.newName })
        }
      }
    } else if (op.kind === 'add_column') {
      addColumn(op.tableName.toLowerCase(), op.tableName, op.colName)
    } else if (op.kind === 'rename_column') {
      const tableKey = op.tableName.toLowerCase()
      const oldColKey = op.oldCol.toLowerCase()
      const newColKey = op.newCol.toLowerCase()
      const colMap = state.tableColumns.get(tableKey)
      if (colMap) {
        colMap.delete(oldColKey)
      }
      addColumn(tableKey, op.tableName, op.newCol)
      const existingUnique = state.tableUniqueConstraints.get(tableKey)
      if (existingUnique) {
        const updated = new Set<string>()
        for (const uq of existingUnique) {
          const parts = uq.split(',').map((p) => (p === oldColKey ? newColKey : p))
          updated.add(parts.join(','))
        }
        state.tableUniqueConstraints.set(tableKey, updated)
      }
    } else if (op.kind === 'create_index') {
      const key = op.name.toLowerCase()
      if (!state.indexes.has(key)) state.indexes.set(key, op.name)
      if (op.table && op.columns) {
        state.indexDefinitions.set(key, { name: op.name, table: op.table, columns: op.columns })
        if (op.unique && !op.partial) {
          state.uniqueIndexDefinitions.set(key, { table: op.table, columns: op.columns })
        } else {
          state.uniqueIndexDefinitions.delete(key)
        }
      }
    } else if (op.kind === 'drop_index') {
      const key = op.name.toLowerCase()
      state.indexes.delete(key)
      state.indexDefinitions.delete(key)
      state.uniqueIndexDefinitions.delete(key)
    }
  }
}

function finalizeSqlSchemaAccumulator(state: SqlSchemaAccumulator): TemplateSchemaObjects {
  const table_columns: Record<string, string[]> = {}
  for (const [key, colMap] of Array.from(state.tableColumns.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const canonicalName = state.tables.get(key) ?? state.tableNames.get(key) ?? key
    table_columns[canonicalName] = Array.from(colMap.values()).sort()
  }

  const index_definitions: Record<string, SqlIndexDefinition> = {}
  for (const [key, def] of Array.from(state.indexDefinitions.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const canonicalName = state.indexes.get(key) ?? def.name
    index_definitions[canonicalName] = {
      name: canonicalName,
      table: def.table,
      columns: def.columns,
    }
  }

  const mergedUniqueByTable = new Map<string, Set<string>>()
  for (const [tableKey, uqSet] of state.tableUniqueConstraints.entries()) {
    mergedUniqueByTable.set(tableKey, new Set(uqSet))
  }
  for (const def of state.uniqueIndexDefinitions.values()) {
    const tableKey = def.table.toLowerCase()
    let uqSet = mergedUniqueByTable.get(tableKey)
    if (!uqSet) {
      uqSet = new Set<string>()
      mergedUniqueByTable.set(tableKey, uqSet)
    }
    if (def.columns.length > 0) {
      uqSet.add(def.columns.join(','))
    }
  }
  const table_unique_keys: Record<string, string[]> = {}
  for (const [tableKey, uqSet] of Array.from(mergedUniqueByTable.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const canonicalName = state.tables.get(tableKey) ?? state.tableNames.get(tableKey) ?? tableKey
    table_unique_keys[canonicalName] = Array.from(uqSet).sort()
  }

  return {
    tables: Array.from(state.tables.values()).sort(),
    indexes: Array.from(state.indexes.values()).sort(),
    table_columns,
    index_definitions,
    table_unique_keys,
  }
}

export function extractSqlSchemaObjects(sql: string): TemplateSchemaObjects {
  const state = createSqlSchemaAccumulator()
  applySqlSchemaToAccumulator(sql, state)
  return finalizeSqlSchemaAccumulator(state)
}

export function auditTemplateMigrationDrift(
  projectDir: string,
  templateNameOverride?: string,
): TemplateMigrationDriftAudit {
  const templateName =
    templateNameOverride ?? inspectProjectSdkVersions(projectDir).template ?? 'tool-first'
  const templateMigDir = resolve(resolveTemplatesDir(), templateName, 'database', 'migrations')
  const projMigDir = resolve(projectDir, 'database', 'migrations')

  const emptyDriftResult = (): TemplateMigrationDriftAudit => ({
    template: templateName,
    schema_check_mode: 'definition',
    missing_template_migrations: [],
    satisfied_by_custom_migrations: [],
    customized_starter_tables: [],
    ignored_template_tables: [],
    missing_template_schema_objects: { tables: [], indexes: [] },
    changed_template_schema_objects: { changed_tables: [], changed_indexes: [] },
    missing_unique_constraints: [],
    drifted_template_migrations: [],
  })

  if (!existsSync(templateMigDir)) {
    return emptyDriftResult()
  }

  // Skip D1 migration drift auditing for DB-less sites (e.g. docs/marketing sites) that have
  // no database/migrations directory, no commerce/billing server modules, and a wrangler config
  // with zero d1_databases bindings.
  if (!existsSync(projMigDir)) {
    const wranglerCfg = resolveWranglerConfigPath(projectDir)
    const hasCommerceFiles =
      existsSync(resolve(projectDir, 'server', 'commerce.ts')) ||
      existsSync(resolve(projectDir, 'server', 'billing.ts'))
    if (wranglerCfg && !hasCommerceFiles) {
      try {
        const rawWrangler = readFileSync(wranglerCfg.absolute, 'utf8')
        const stripped = rawWrangler
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
        const hasD1Binding =
          /["']?d1_databases["']?\s*:\s*\[\s*\{/.test(stripped) ||
          /\[\[\s*(?:env\.[^.\]]+\.)?d1_databases\s*\]\]/.test(stripped)
        if (!hasD1Binding) {
          return emptyDriftResult()
        }
      } catch {
        // fall through to normal audit if wrangler file is unreadable
      }
    }
  }

  const projectMigrationFiles = existsSync(projMigDir)
    ? readdirSync(projMigDir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
    : []
  const projectMigrationSet = new Set(projectMigrationFiles)

  const projectSchemaState = createSqlSchemaAccumulator()
  for (const file of projectMigrationFiles) {
    try {
      const content = readFileSync(join(projMigDir, file), 'utf8')
      applySqlSchemaToAccumulator(content, projectSchemaState)
    } catch {
      // ignore unreadable migration file
    }
  }
  const cumulativeProjectObjs = finalizeSqlSchemaAccumulator(projectSchemaState)
  const projectTables = new Set<string>(cumulativeProjectObjs.tables.map((t) => t.toLowerCase()))
  const projectTableColumns = new Map<string, Set<string>>()
  for (const [tableName, cols] of Object.entries(cumulativeProjectObjs.table_columns)) {
    projectTableColumns.set(
      tableName.toLowerCase(),
      new Set(cols.map((c) => c.toLowerCase())),
    )
  }
  const projectIndexes = new Set<string>(cumulativeProjectObjs.indexes.map((i) => i.toLowerCase()))
  const projectIndexDefs = new Map<string, SqlIndexDefinition>()
  for (const def of Object.values(cumulativeProjectObjs.index_definitions)) {
    projectIndexDefs.set(def.name.toLowerCase(), def)
  }
  const projectTableUniqueKeys = new Map<string, Set<string>>()
  for (const [tableName, keys] of Object.entries(cumulativeProjectObjs.table_unique_keys ?? {})) {
    projectTableUniqueKeys.set(
      tableName.toLowerCase(),
      new Set(keys.map((k) => k.toLowerCase())),
    )
  }

  const ignoredTemplateTablesConfig = loadIgnoredTemplateTables(projectDir)
  const missingMigrations: string[] = []
  const satisfiedByCustomMigrations: string[] = []
  const customizedStarterTablesMap = new Map<string, string>()
  const ignoredTemplateTablesMap = new Map<string, string>()
  const missingTables = new Map<string, string>()
  const missingIndexes = new Map<string, string>()
  const changedTablesMap = new Map<string, { table: string; missingColumns: Map<string, string> }>()
  const changedIndexesMap = new Map<string, ChangedTemplateIndex>()
  const driftedMigrations: string[] = []

  const templateMigrationFiles = readdirSync(templateMigDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()

  // Pre-parse template migrations in order so we know all template tables and the final expected definition of any index
  const parsedTemplateMigrations: Array<{
    file: string
    relPath: string
    existsInProject: boolean
    objs: TemplateSchemaObjects
  }> = []
  const finalTemplateIndexOwner = new Map<string, string>()
  const allTemplateTables = new Set<string>()
  const templateTableUniqueKeys = new Map<string, Set<string>>()
  const templateTableMigrationFile = new Map<string, { relPath: string; existsInProject: boolean }>()

  for (const file of templateMigrationFiles) {
    const relPath = join('database/migrations', file)
    const existsInProject = projectMigrationSet.has(file)

    let templateSql = ''
    try {
      templateSql = readFileSync(join(templateMigDir, file), 'utf8')
    } catch {
      if (!existsInProject) missingMigrations.push(relPath)
      continue
    }
    const objs = extractSqlSchemaObjects(templateSql)
    for (const table of objs.tables) {
      const tableKey = table.toLowerCase()
      allTemplateTables.add(tableKey)
      templateTableMigrationFile.set(tableKey, { relPath, existsInProject })
    }
    for (const [tableName, uqKeys] of Object.entries(objs.table_unique_keys ?? {})) {
      const tableKey = tableName.toLowerCase()
      let set = templateTableUniqueKeys.get(tableKey)
      if (!set) {
        set = new Set<string>()
        templateTableUniqueKeys.set(tableKey, set)
      }
      for (const k of uqKeys) set.add(k.toLowerCase())
    }
    for (const def of Object.values(objs.index_definitions)) {
      finalTemplateIndexOwner.set(def.name.toLowerCase(), file)
    }
    parsedTemplateMigrations.push({ file, relPath, existsInProject, objs })
  }

  const hasCustomDomainTables = Array.from(projectTables).some((t) => !allTemplateTables.has(t))

  const classifySkippedTable = (
    tableKey: string,
    canonicalName: string,
  ): 'ignored' | 'customized_starter' | null => {
    if (ignoredTemplateTablesConfig.has(tableKey)) {
      if (!ignoredTemplateTablesMap.has(tableKey)) {
        ignoredTemplateTablesMap.set(tableKey, canonicalName)
      }
      return 'ignored'
    }
    if (
      templateName === 'tool-first' &&
      TOOL_FIRST_STARTER_EXAMPLE_TABLES.has(tableKey) &&
      !projectTables.has(tableKey) &&
      hasCustomDomainTables
    ) {
      if (!customizedStarterTablesMap.has(tableKey)) {
        customizedStarterTablesMap.set(tableKey, canonicalName)
      }
      return 'customized_starter'
    }
    return null
  }

  for (const { file, relPath, existsInProject, objs: tplObjs } of parsedTemplateMigrations) {
    const hasAnyTemplateObjects =
      tplObjs.tables.length > 0 ||
      Object.keys(tplObjs.table_columns).length > 0 ||
      tplObjs.indexes.length > 0
    let fileHasDrift = false

    for (const table of tplObjs.tables) {
      const key = table.toLowerCase()
      if (classifySkippedTable(key, table) !== null) continue
      if (!projectTables.has(key)) {
        fileHasDrift = true
        if (!missingTables.has(key)) missingTables.set(key, table)
      }
    }

    for (const [tableName, expectedCols] of Object.entries(tplObjs.table_columns)) {
      const tableKey = tableName.toLowerCase()
      if (classifySkippedTable(tableKey, tableName) !== null) continue
      if (!projectTables.has(tableKey)) {
        fileHasDrift = true
        if (!missingTables.has(tableKey)) missingTables.set(tableKey, tableName)
        continue
      }
      const projCols = projectTableColumns.get(tableKey) ?? new Set<string>()
      for (const col of expectedCols) {
        const colKey = col.toLowerCase()
        if (!projCols.has(colKey)) {
          fileHasDrift = true
          let entry = changedTablesMap.get(tableKey)
          if (!entry) {
            entry = { table: tableName, missingColumns: new Map<string, string>() }
            changedTablesMap.set(tableKey, entry)
          }
          if (!entry.missingColumns.has(colKey)) {
            entry.missingColumns.set(colKey, col)
          }
        }
      }
    }

    for (const idx of tplObjs.indexes) {
      const key = idx.toLowerCase()
      const expectedDef = tplObjs.index_definitions[idx]
      if (
        expectedDef &&
        classifySkippedTable(expectedDef.table.toLowerCase(), expectedDef.table) !== null
      ) {
        continue
      }
      if (!projectIndexes.has(key)) {
        fileHasDrift = true
        if (!missingIndexes.has(key)) missingIndexes.set(key, idx)
        continue
      }

      if (finalTemplateIndexOwner.get(key) !== file) continue
      if (!expectedDef) continue
      const actualDef = projectIndexDefs.get(key)
      const actualTable = actualDef ? actualDef.table : null
      const actualColumns = actualDef ? actualDef.columns : []
      const tableMatches =
        actualTable !== null && actualTable.toLowerCase() === expectedDef.table.toLowerCase()
      const columnsMatch =
        actualColumns.length === expectedDef.columns.length &&
        expectedDef.columns.every((col, i) => col === actualColumns[i])
      if (!tableMatches || !columnsMatch) {
        fileHasDrift = true
        changedIndexesMap.set(key, {
          index: idx,
          expected_table: expectedDef.table,
          expected_columns: expectedDef.columns,
          actual_table: actualTable,
          actual_columns: actualColumns,
        })
      }
    }

    if (existsInProject) {
      if (fileHasDrift) {
        driftedMigrations.push(relPath)
      }
    } else if (hasAnyTemplateObjects && !fileHasDrift) {
      satisfiedByCustomMigrations.push(relPath)
    } else {
      missingMigrations.push(relPath)
    }
  }

  const missingUniqueConstraints: MissingUniqueConstraint[] = []
  for (const req of REQUIRED_ON_CONFLICT_UNIQUE_KEYS) {
    const tableKey = req.table.toLowerCase()
    const colKey = req.column.toLowerCase()
    if (!templateTableUniqueKeys.get(tableKey)?.has(colKey)) continue
    if (classifySkippedTable(tableKey, req.table) !== null) continue
    if (!projectTables.has(tableKey)) continue
    const projCols = projectTableColumns.get(tableKey)
    if (!projCols?.has(colKey)) continue
    const projUnique = projectTableUniqueKeys.get(tableKey)
    if (!projUnique?.has(colKey)) {
      missingUniqueConstraints.push({
        table: req.table,
        column: req.column,
        reason: `Table "${req.table}" has column "${req.column}" without a PRIMARY KEY or UNIQUE constraint/index required for ON CONFLICT(${req.column}) upserts (e.g. legacy table added "${req.column}" via ALTER TABLE ADD COLUMN).`,
        recommended_sql: `CREATE UNIQUE INDEX IF NOT EXISTS ${req.indexName} ON ${req.table} (${req.column});`,
      })
      const owner = templateTableMigrationFile.get(tableKey)
      if (owner?.existsInProject && !driftedMigrations.includes(owner.relPath)) {
        driftedMigrations.push(owner.relPath)
      }
    }
  }

  const changedTables: ChangedTemplateTable[] = Array.from(changedTablesMap.values())
    .map((entry) => ({
      table: entry.table,
      missing_columns: Array.from(entry.missingColumns.values()).sort(),
    }))
    .sort((a, b) => a.table.localeCompare(b.table))

  const changedIndexes: ChangedTemplateIndex[] = Array.from(changedIndexesMap.values()).sort(
    (a, b) => a.index.localeCompare(b.index),
  )

  return {
    template: templateName,
    schema_check_mode: 'definition',
    missing_template_migrations: missingMigrations,
    satisfied_by_custom_migrations: satisfiedByCustomMigrations,
    customized_starter_tables: Array.from(customizedStarterTablesMap.values()).sort(),
    ignored_template_tables: Array.from(ignoredTemplateTablesMap.values()).sort(),
    missing_template_schema_objects: {
      tables: Array.from(missingTables.values()).sort(),
      indexes: Array.from(missingIndexes.values()).sort(),
    },
    changed_template_schema_objects: {
      changed_tables: changedTables,
      changed_indexes: changedIndexes,
    },
    missing_unique_constraints: missingUniqueConstraints,
    drifted_template_migrations: driftedMigrations,
  }
}

const APP_UPGRADE_SPEC: CommandSpec = {
  id: 'project.upgrade',
  path: ['project', 'upgrade'],
  summary: 'Check SDK dual-line version compliance, upgrade @aisaaskit/core & @aisaaskit/kit, and optionally report heartbeat to Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      target: { type: 'string', description: 'Target SDK version (defaults to policy recommended)' },
      policy: { type: 'string', description: 'Optional path to a custom version-policy.json' },
      apply: { type: 'boolean', description: 'Apply changes to package.json and aisaas.lock (preview only without --apply)' },
      install: {
        type: 'boolean',
        description: 'When used with --apply, run package manager install to refresh node_modules immediately',
      },
      report: {
        type: 'boolean',
        description: 'Report project SDK/CLI version compliance heartbeat to Control Plane',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target Control Plane environment when --report is enabled',
      },
      url: { type: 'string', description: 'Optional Control Plane base URL override for --report' },
      token: { type: 'string', description: 'Optional Control Plane bearer token override for --report' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      target_version: { type: 'string' },
      applied: { type: 'boolean' },
      package_changes: { type: 'array' },
      schema_check_mode: { type: 'string', enum: ['definition'] },
      missing_template_migrations: { type: 'array' },
      satisfied_by_custom_migrations: { type: 'array', items: { type: 'string' } },
      customized_starter_tables: { type: 'array', items: { type: 'string' } },
      ignored_template_tables: { type: 'array', items: { type: 'string' } },
      missing_template_schema_objects: {
        type: 'object',
        properties: {
          tables: { type: 'array', items: { type: 'string' } },
          indexes: { type: 'array', items: { type: 'string' } },
        },
      },
      changed_template_schema_objects: {
        type: 'object',
        properties: {
          changed_tables: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                table: { type: 'string' },
                missing_columns: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          changed_indexes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                index: { type: 'string' },
                expected_table: { type: 'string' },
                expected_columns: { type: 'array', items: { type: 'string' } },
                actual_table: { type: ['string', 'null'] },
                actual_columns: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      missing_unique_constraints: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            table: { type: 'string' },
            column: { type: 'string' },
            reason: { type: 'string' },
            recommended_sql: { type: 'string' },
          },
        },
      },
      drifted_template_migrations: { type: 'array', items: { type: 'string' } },
      managed_modules: {
        type: 'object',
        description: 'Per-module status summary: { managed: [], ejected: [], absent: [] }',
      },
      ejected_modules: {
        type: 'array',
        description: 'Ejected (copied) template modules that will NOT receive SDK fixes automatically via upgrade',
        items: {
          type: 'object',
          properties: {
            module: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
            loc: { type: 'integer' },
            customized: { type: 'boolean' },
            missing_fixes: { type: 'array' },
            message: { type: 'string' },
            adopt_hint: { type: 'string' },
          },
        },
      },
      wrangler_changes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            file: { type: 'string' },
            scope: { type: 'string' },
            env: { type: ['string', 'null'] },
            binding: { type: 'string' },
            kind: { type: 'string' },
            from: { type: 'string' },
            to: { type: 'string' },
            applied: { type: 'boolean' },
          },
        },
      },
      template_drift: {
        type: 'object',
        properties: {
          deprecated_dashboard_service_bindings: { type: 'array' },
          has_wrangler_drift: { type: 'boolean' },
          has_migration_drift: { type: 'boolean' },
        },
      },
      report: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Upgrading a site project to the recommended @aisaaskit SDK version or reporting SDK compliance heartbeat'],
  avoidWhen: [],
  examples: [
    'aisaaskit project upgrade --dir ./my-app --dry-run --json',
    'aisaaskit project upgrade --dir ./my-app --apply --json',
    'aisaaskit project upgrade --project my-app --report --env production --json',
  ],
}

const APP_VERIFY_SPEC: CommandSpec = {
  id: 'project.verify',
  path: ['project', 'verify'],
  summary:
    'Run static manifest, tracking-to-funnel consistency, env isolation, AppGraph, SEO/GEO, and SDK wiring guards',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      url: { type: 'string', description: 'Check running project, env and provider configuration (read-only)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      strict: {
        type: 'boolean',
        description:
          'Treat SDK wiring hand-written duplicate warnings and P1 security gaps in ejected modules (sdk.managed_modules) as blocking failures',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      passed: { type: 'boolean' },
      sdk_wiring: { type: 'object' },
      managed_modules: { type: 'object' },
      checks: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Running full pre-release local verification gate (exits 7 on failure)'],
  avoidWhen: [],
  examples: ['aisaaskit project verify --dir ./my-app --json', 'aisaaskit project verify --project my-app --json'],
}

const APP_GRAPH_EXPORT_SPEC: CommandSpec = {
  id: 'project.graph.export',
  path: ['project', 'graph', 'export'],
  summary: 'Compile deterministic local aisaas.app.graph/v1 snapshot from project sources',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      out: { type: 'string', description: 'Output JSON path (defaults to .aisaas/graph.json)' },
      'no-write': { type: 'boolean', description: 'Return graph without writing .aisaas/graph.json' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      output_path: { type: 'string' },
      dry_run: { type: 'boolean' },
      modified_files: { type: 'array', items: { type: 'string' } },
      graph: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Exporting deterministic AppGraph for impact analysis, CI gates, or AISaaS Console projection'],
  avoidWhen: [],
  examples: ['aisaaskit project graph export --dir ./my-app --json'],
}

const APP_GRAPH_QUERY_SPEC: CommandSpec = {
  id: 'project.graph.query',
  path: ['project', 'graph', 'query'],
  summary: 'Query a node in AppGraph to inspect incoming/outgoing relations and 1-hop impact set (detects stale .aisaas/graph.json)',
  inputSchema: {
    type: 'object',
    properties: {
      'node-id': { type: 'string', description: 'Target node ID (positional)' },
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      graph: { type: 'string', description: 'Optional explicit path to graph.json' },
      fresh: { type: 'boolean', description: 'Recompile AppGraph fresh from source instead of reading .aisaas/graph.json' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      node: { type: 'object' },
      incoming: { type: 'array' },
      outgoing: { type: 'array' },
      affected_node_ids: { type: 'array' },
      stale: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Finding what funnels, pages, or actions depend on a given table, action, or tracking_event'],
  avoidWhen: [],
  examples: ['aisaaskit project graph query tracking_event:tool_generated --dir ./my-app --fresh --json'],
}

const APP_GRAPH_PUSH_SPEC: CommandSpec = {
  id: 'project.graph.push',
  path: ['project', 'graph', 'push'],
  summary:
    'Compile fresh AppGraph and upload it to AISaaS Console (records snapshot in .aisaas/state/graph-last-push.json without mutating tracked .aisaas/graph.json)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target AISaaS Console environment (default: production)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      url: { type: 'string', description: 'Optional explicit AISaaS Console base URL' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      graph_id: { type: 'string' },
      graph_digest: { type: 'string' },
      node_count: { type: 'number' },
      edge_count: { type: 'number' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.write', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Syncing the latest compiled AppGraph to AISaaS Console for heatmaps, impact analysis, and remote diff baselines'],
  avoidWhen: [],
  examples: [
    'aisaaskit project graph push --project my-app --env sandbox --json',
    'aisaaskit project graph push --project chaos --env production --dir ~/repos/alchemix-game --json',
  ],
}

const APP_CAPABILITIES = [
  'auth',
  'billing',
  'credits',
  'email',
  'analytics',
  'seo',
  'ai',
  'agent',
  'game',
  'ml',
  'mcp-server',
  'extension',
] as const
type AppCapability = (typeof APP_CAPABILITIES)[number]

export const EXTRACTOR_MODULES = ['video', 'transcript', 'comments', 'web', 'analyze'] as const
export type ExtractorModule = (typeof EXTRACTOR_MODULES)[number]

const EXTRACTOR_CAPABILITY_ALIASES = new Set(['extractor', 'extractors', 'media'])
const EXTRACTOR_PACKAGE_NAME = '@aisaaskit/extractors'
const EXTRACTOR_PACKAGE_VERSION = '^0.1.0'

const EXTRACTOR_MODULE_ENV_VARS: Record<ExtractorModule, readonly string[]> = {
  video: ['SCRAPECREATORS_API_KEY', 'TIKHUB_API_KEY'],
  transcript: ['OPENAI_API_KEY', 'GROQ_API_KEY'],
  comments: ['SCRAPECREATORS_API_KEY', 'TIKHUB_API_KEY'],
  web: [],
  analyze: ['OPENROUTER_API_KEY', 'OPENAI_API_KEY'],
}

export interface AddExtractorCapabilityResult {
  dir: string
  capability: 'extractors'
  dry_run: boolean
  modules: ExtractorModule[]
  added_dependency: {
    name: string
    version: string
    added: boolean
    already_present: boolean
    package_json_found: boolean
    status: 'added' | 'planned' | 'already_present' | 'missing_package_json'
  }
  files_written: string[]
  modified_files: string[]
  preserved_files?: string[]
  route_file: string
  routes_scaffolded: string[]
  env_vars_required: string[]
  env_vars_added: string[]
  config_updated: boolean
  config_snippet?: string
  capabilities: string[]
  already_enabled: boolean
  state: 'installed' | 'planned'
  next_steps: string[]
  notices: string[]
}

export function parseExtractorModules(raw?: string): ExtractorModule[] {
  if (raw === undefined) return [...EXTRACTOR_MODULES]
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
  if (tokens.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_EXTRACTOR_MODULES',
      category: 'args',
      reason: `--modules cannot be empty. Allowed modules: ${EXTRACTOR_MODULES.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Example: aisaaskit project add extractor --modules video,comments,web --json',
    })
  }
  const invalid = tokens.filter((t) => !EXTRACTOR_MODULES.includes(t as ExtractorModule))
  if (invalid.length > 0) {
    throw new CliExecutionError({
      code: 'INVALID_EXTRACTOR_MODULE',
      category: 'args',
      reason: `Unknown extractor module(s): ${invalid.join(', ')}. Allowed modules: ${EXTRACTOR_MODULES.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: `Valid --modules values: ${EXTRACTOR_MODULES.join(',')}`,
    })
  }
  return Array.from(new Set(tokens)) as ExtractorModule[]
}

function parseInitWithFlag(raw?: string): {
  enableExtractors: boolean
  extractorModules: ExtractorModule[]
  extraCapabilities: AppCapability[]
} {
  if (raw === undefined) {
    return { enableExtractors: false, extractorModules: [], extraCapabilities: [] }
  }
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
  if (tokens.length === 0) {
    throw new CliExecutionError({
      code: 'INVALID_WITH_OPTION',
      category: 'args',
      reason: `--with cannot be empty. Pass "extractors", extractor modules (${EXTRACTOR_MODULES.join(', ')}), or capabilities (${APP_CAPABILITIES.join(', ')}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  let hasExtractorAlias = false
  const selectedModules: ExtractorModule[] = []
  const extraCapabilities: AppCapability[] = []
  const invalid: string[] = []

  for (const token of tokens) {
    if (EXTRACTOR_CAPABILITY_ALIASES.has(token)) {
      hasExtractorAlias = true
    } else if (EXTRACTOR_MODULES.includes(token as ExtractorModule)) {
      selectedModules.push(token as ExtractorModule)
    } else if (APP_CAPABILITIES.includes(token as AppCapability)) {
      extraCapabilities.push(token as AppCapability)
    } else {
      invalid.push(token)
    }
  }

  if (invalid.length > 0) {
    throw new CliExecutionError({
      code: 'INVALID_WITH_OPTION',
      category: 'args',
      reason: `Unknown --with option(s): ${invalid.join(', ')}. Allowed: extractors, ${EXTRACTOR_MODULES.join(', ')}, ${APP_CAPABILITIES.join(', ')}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const enableExtractors = hasExtractorAlias || selectedModules.length > 0
  const extractorModules: ExtractorModule[] = enableExtractors
    ? selectedModules.length > 0
      ? Array.from(new Set(selectedModules))
      : [...EXTRACTOR_MODULES]
    : []

  return {
    enableExtractors,
    extractorModules,
    extraCapabilities: Array.from(new Set(extraCapabilities)),
  }
}

function detectExtractorRouteRelPath(dir: string): string {
  if (existsSync(resolve(dir, 'server'))) return 'server/routes/extractors.ts'
  if (existsSync(resolve(dir, 'src'))) return 'src/routes/extractors.ts'
  return 'server/routes/extractors.ts'
}

function collectRequiredExtractorEnvVars(modules: readonly ExtractorModule[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const mod of modules) {
    for (const envVar of EXTRACTOR_MODULE_ENV_VARS[mod]) {
      if (!seen.has(envVar)) {
        seen.add(envVar)
        out.push(envVar)
      }
    }
  }
  return out
}

function renderExtractorRoutesSource(modules: readonly ExtractorModule[]): string {
  const selected = new Set<ExtractorModule>(modules)
  const envVars = collectRequiredExtractorEnvVars(modules)

  const imports: string[] = [
    `import type { Context, Hono } from 'hono'`,
    `import type { ExtractorEventHandler, ExtractorTelemetry, UsageEventHandler } from '@aisaaskit/extractors'`,
    `import { recordServerEvent, type RecordServerEventInput } from '@aisaaskit/kit/analytics'`,
    `import type { QuotaLedger } from '@aisaaskit/kit/usage'`,
  ]
  if (selected.has('video')) {
    imports.push(
      `import { createOEmbedVideoProvider, createScrapeCreatorsVideoProvider, createTikHubVideoProvider, createVideoExtractor } from '@aisaaskit/extractors/video'`,
    )
  }
  if (selected.has('transcript')) {
    imports.push(`import * as transcriptExtractor from '@aisaaskit/extractors/transcript'`)
  }
  if (selected.has('comments')) {
    imports.push(`import * as commentsExtractor from '@aisaaskit/extractors/comments'`)
  }
  if (selected.has('web')) {
    imports.push(`import { crawlWebPage, SsrfBlockedError } from '@aisaaskit/extractors/web'`)
  }
  if (selected.has('analyze')) {
    imports.push(`import * as analyzeExtractor from '@aisaaskit/extractors/analyze'`)
  }

  const envFields = ['  ENVIRONMENT?: string', ...envVars.map((k) => `  ${k}?: string`)]

  const routes: string[] = []
  if (selected.has('video')) {
    routes.push(`  app.post('/api/extract/video', async (c) => {
    return runTrackedExtraction(c, 'video', async (body, telemetry, env) => {
      const url = typeof body.url === 'string' ? body.url.trim() : ''
      if (!url) {
        throw createBadRequestError('Missing required field "url".')
      }
      const providers = [
        ...(env.SCRAPECREATORS_API_KEY
          ? [createScrapeCreatorsVideoProvider({ apiKey: env.SCRAPECREATORS_API_KEY })]
          : []),
        ...(env.TIKHUB_API_KEY
          ? [createTikHubVideoProvider({ apiKey: env.TIKHUB_API_KEY })]
          : []),
        createOEmbedVideoProvider(),
      ]
      const extractor = createVideoExtractor({
        providers,
        onUsage: telemetry.onUsage,
        onEvent: telemetry.onEvent,
      })
      return extractor.extract(url)
    })
  })`)
  }

  if (selected.has('transcript')) {
    routes.push(`  app.post('/api/extract/transcript', async (c) => {
    return runTrackedExtraction(c, 'transcript', async (body, telemetry, env) => {
      const mod = transcriptExtractor as Record<string, unknown>
      const fn = (mod.extractTranscript ?? mod.createTranscriptExtractor) as
        | ((input: unknown) => Promise<unknown> | { extract: (input: unknown) => Promise<unknown> })
        | undefined
      if (typeof fn !== 'function') {
        throw new Error('Transcript extractor export is not available in @aisaaskit/extractors/transcript')
      }
      const input = {
        ...body,
        openaiApiKey: env.OPENAI_API_KEY,
        groqApiKey: env.GROQ_API_KEY,
        ...telemetry,
      }
      const result = fn(input)
      if (result && typeof (result as { extract?: unknown }).extract === 'function') {
        return (result as { extract: (payload: unknown) => Promise<unknown> }).extract(input)
      }
      return result
    })
  })`)
  }

  if (selected.has('comments')) {
    routes.push(`  app.post('/api/extract/comments', async (c) => {
    return runTrackedExtraction(c, 'comments', async (body, telemetry, env) => {
      const url = typeof body.url === 'string' ? body.url.trim() : ''
      if (!url) {
        throw createBadRequestError('Missing required field "url".')
      }
      const mod = commentsExtractor as Record<string, unknown>
      const fn = (mod.extractComments ?? mod.createCommentsExtractor) as
        | ((input: unknown) => Promise<unknown> | { extract: (input: unknown) => Promise<unknown> })
        | undefined
      if (typeof fn !== 'function') {
        throw new Error('Comments extractor export is not available in @aisaaskit/extractors/comments')
      }
      const input = {
        url,
        maxPages: typeof body.maxPages === 'number' ? body.maxPages : undefined,
        scrapeCreatorsApiKey: env.SCRAPECREATORS_API_KEY,
        tikhubApiKey: env.TIKHUB_API_KEY,
        ...telemetry,
      }
      const result = fn(input)
      if (result && typeof (result as { extract?: unknown }).extract === 'function') {
        return (result as { extract: (payload: unknown) => Promise<unknown> }).extract(input)
      }
      return result
    })
  })`)
  }

  if (selected.has('web')) {
    routes.push(`  app.post('/api/extract/web', async (c) => {
    return runTrackedExtraction(c, 'web', async (body, telemetry) => {
      const url = typeof body.url === 'string' ? body.url.trim() : ''
      if (!url) {
        throw createBadRequestError('Missing required field "url".')
      }
      try {
        return await crawlWebPage(url, {
          onUsage: telemetry.onUsage,
          onEvent: telemetry.onEvent,
        })
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          throw createBadRequestError(err.message)
        }
        throw err
      }
    })
  })`)
  }

  if (selected.has('analyze')) {
    routes.push(`  app.post('/api/extract/analyze', async (c) => {
    return runTrackedExtraction(c, 'analyze', async (body, telemetry, env) => {
      const text = typeof body.text === 'string' ? body.text : ''
      if (!text.trim()) {
        throw createBadRequestError('Missing required field "text".')
      }
      const mod = analyzeExtractor as Record<string, unknown>
      const fn = (mod.runStructuredAnalysis ?? mod.analyzeStructured) as
        | ((input: unknown) => Promise<unknown>)
        | undefined
      if (typeof fn !== 'function') {
        throw new Error('Structured analysis export is not available in @aisaaskit/extractors/analyze')
      }
      return fn({
        ...body,
        text,
        openrouterApiKey: env.OPENROUTER_API_KEY,
        openaiApiKey: env.OPENAI_API_KEY,
        ...telemetry,
      })
    })
  })`)
  }

  return `${imports.join('\n')}

/**
 * Edge-native @aisaaskit/extractors routes scaffolded by \`aisaaskit project add extractor\`.
 * Enabled modules: ${modules.join(', ')}
 */

export interface ExtractorEnvBindings {
${envFields.join('\n')}
}

export interface ExtractorRouteHooks {
  quotaLedger?: QuotaLedger
  resolveActorKey?: (request: Request) => string
  onUsage?: UsageEventHandler
  onEvent?: ExtractorEventHandler
  telemetry?: Omit<RecordServerEventInput, 'eventName' | 'actorKey' | 'operationId' | 'path' | 'props'>
}

interface HttpError extends Error {
  status?: number
  code?: string
}

function createBadRequestError(message: string): HttpError {
  const err = new Error(message) as HttpError
  err.status = 400
  err.code = 'INVALID_REQUEST'
  return err
}

export function registerExtractorRoutes<
  E extends { Bindings?: object } = { Bindings: ExtractorEnvBindings },
>(app: Hono<E>, hooks: ExtractorRouteHooks = {}): void {
  async function runTrackedExtraction(
    c: Context<E>,
    moduleName: string,
    executor: (
      body: Record<string, unknown>,
      telemetry: Required<ExtractorTelemetry>,
      env: ExtractorEnvBindings,
    ) => Promise<unknown>,
  ) {
    let body: Record<string, unknown>
    try {
      const parsed = await c.req.json()
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ ok: false, code: 'INVALID_JSON', error: 'Request body must be a JSON object.' }, 400)
      }
      body = parsed as Record<string, unknown>
    } catch {
      return c.json({ ok: false, code: 'INVALID_JSON', error: 'Invalid JSON request body.' }, 400)
    }

    const operationId = \`ext_\${crypto.randomUUID().replace(/-/g, '')}\`
    const actorKey =
      hooks.resolveActorKey?.(c.req.raw) ?? c.req.header('x-visitor-id') ?? 'anon'
    const feature = \`extract.\${moduleName}\`
    const startedAt = Date.now()
    const env = (c.env ?? {}) as ExtractorEnvBindings

    let reserved = false
    if (hooks.quotaLedger) {
      try {
        await hooks.quotaLedger.reserve({ operationId, actorKey, feature, amount: 1 })
        reserved = true
      } catch (err) {
        return c.json(
          {
            ok: false,
            code: 'QUOTA_EXCEEDED',
            error: err instanceof Error ? err.message : 'Quota exceeded',
            operation_id: operationId,
          },
          429,
        )
      }
    }

    try {
      const data = await executor(
        body,
        {
          onUsage: (event) =>
            hooks.onUsage?.({
              ...event,
              operation_id: event.operation_id || operationId,
              meta: { ...event.meta, actor_key: actorKey },
            }),
          onEvent: (event) =>
            hooks.onEvent?.({
              ...event,
              operation_id: event.operation_id || operationId,
              data: { ...event.data, actor_key: actorKey },
            }),
        },
        env,
      )

      if (reserved && hooks.quotaLedger) {
        await hooks.quotaLedger.settle(operationId)
      }

      if (hooks.telemetry) {
        await recordServerEvent({
          ...hooks.telemetry,
          eventName: 'extractor_succeeded',
          actorKey,
          operationId,
          path: \`/api/extract/\${moduleName}\`,
          props: { module: moduleName, latency_ms: Date.now() - startedAt },
        })
      }

      return c.json({ ok: true, operation_id: operationId, module: moduleName, data })
    } catch (err) {
      if (reserved && hooks.quotaLedger) {
        await hooks.quotaLedger.release(operationId, 'extractor_failed').catch(() => undefined)
      }
      const httpErr = err as HttpError
      const status =
        typeof httpErr?.status === 'number' && httpErr.status >= 400 && httpErr.status < 600
          ? httpErr.status
          : 500
      return c.json(
        {
          ok: false,
          code: httpErr?.code ?? (status === 400 ? 'INVALID_REQUEST' : 'EXTRACTOR_FAILED'),
          error: err instanceof Error ? err.message : String(err),
          operation_id: operationId,
        },
        status as 400 | 500,
      )
    }
  }

${routes.join('\n\n')}
}
`
}

function patchServerEntryWithExtractorRoutes(source: string): {
  next: string
  changed: boolean
  wired: boolean
} {
  if (/\bregisterExtractorRoutes\s*\(/.test(source)) {
    return { next: source, changed: false, wired: true }
  }

  const appDeclMatch = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Hono\b/.exec(source)
  const appVar = appDeclMatch?.[1] ?? 'app'
  const canWire =
    Boolean(appDeclMatch) ||
    /\bregisterCommerce\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source) ||
    /\bregisterWorkspace\s*\(\s*[A-Za-z_$][\w$]*\b/.test(source)
  if (!canWire) {
    return { next: source, changed: false, wired: false }
  }

  let next = source
  if (!/\bfrom\s+['"]\.\/routes\/extractors(?:\.js)?['"]/.test(next)) {
    const importLine = `import { registerExtractorRoutes } from './routes/extractors.js'`
    const importMatches = Array.from(next.matchAll(/^import\s+[^\n]+$/gm))
    if (importMatches.length > 0) {
      const last = importMatches[importMatches.length - 1]!
      const insertPos = (last.index ?? 0) + last[0].length
      next = `${next.slice(0, insertPos)}\n${importLine}${next.slice(insertPos)}`
    } else {
      next = `${importLine}\n${next}`
    }
  }

  const escapedAppVar = appVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const appCatchAllRe = new RegExp(`^([ \\t]*${escapedAppVar}\\.all\\s*\\(\\s*['"]\\*['"])`, 'm')
  if (/^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerCommerce\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterExtractorRoutes($2)`,
    )
  } else if (/^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m.test(next)) {
    next = next.replace(
      /^([ \t]*registerWorkspace\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^\n]*)?\)[ \t]*;?)$/m,
      `$1\nregisterExtractorRoutes($2)`,
    )
  } else if (appCatchAllRe.test(next)) {
    next = next.replace(appCatchAllRe, `registerExtractorRoutes(${appVar})\n\n$1`)
  } else if (appDeclMatch) {
    const declLineRe = new RegExp(
      `^([ \\t]*(?:export\\s+)?const\\s+${escapedAppVar}\\s*=\\s*new\\s+Hono[^\\n]*)$`,
      'm',
    )
    next = next.replace(declLineRe, `$1\nregisterExtractorRoutes(${appVar})`)
  }

  return { next, changed: next !== source, wired: /\bregisterExtractorRoutes\s*\(/.test(next) }
}

function updateConfigCapabilitiesSafe(
  content: string,
  capability: string,
): {
  next: string
  capabilities: string[]
  alreadyPresent: boolean
  customAst: boolean
  snippet?: string
} {
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = content.match(capArrayRe)
  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes(capability)) {
      return { next: content, capabilities: existing, alreadyPresent: true, customAst: false }
    }
    const updated = [...existing, capability]
    const formatted = `capabilities: [${updated.map((c) => `'${c}'`).join(', ')}]`
    return {
      next: content.replace(capArrayRe, formatted),
      capabilities: updated,
      alreadyPresent: false,
      customAst: false,
    }
  }

  // Custom dynamic capabilities expression (e.g. `capabilities: buildCaps()`): do not corrupt AST
  if (/\bcapabilities\s*:/.test(content)) {
    return {
      next: content,
      capabilities: [],
      alreadyPresent: false,
      customAst: true,
      snippet: `capabilities: ['${capability}'],`,
    }
  }

  const line = `  capabilities: ['${capability}'],\n`
  if (/^\s*plugins\s*:/m.test(content)) {
    return {
      next: content.replace(/^(\s*plugins\s*:)/m, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
      customAst: false,
    }
  }
  if (/\}\s*as\s+const/.test(content)) {
    return {
      next: content.replace(/(\}\s*as\s+const)/, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
      customAst: false,
    }
  }
  if (/(?:export\s+const\s+\w+\s*=|export\s+default)\s*\{[\s\S]*\}/.test(content)) {
    const lastBrace = content.lastIndexOf('}')
    return {
      next: content.slice(0, lastBrace) + line + content.slice(lastBrace),
      capabilities: [capability],
      alreadyPresent: false,
      customAst: false,
    }
  }

  return {
    next: content,
    capabilities: [],
    alreadyPresent: false,
    customAst: true,
    snippet: `capabilities: ['${capability}'],`,
  }
}

export function addExtractorCapability(
  dir: string,
  options: {
    modules?: readonly ExtractorModule[]
    dryRun?: boolean
    force?: boolean
  } = {},
): AddExtractorCapabilityResult {
  const targetDir = resolve(dir)
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new CliExecutionError({
      code: 'DIR_NOT_FOUND',
      category: 'args',
      reason: `Directory "${targetDir}" does not exist.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const modules: ExtractorModule[] = options.modules
    ? Array.from(new Set(options.modules))
    : [...EXTRACTOR_MODULES]
  const routesScaffolded = modules.map((m) => `/api/extract/${m}`)
  const envVarsRequired = collectRequiredExtractorEnvVars(modules)
  const routeRelPath = detectExtractorRouteRelPath(targetDir)
  const routeAbsPath = resolve(targetDir, routeRelPath)

  const filesWritten: string[] = []
  const preservedFiles: string[] = []
  const notices: string[] = []
  const nextSteps: string[] = []

  // 1. package.json dependency
  const pkgPath = resolve(targetDir, 'package.json')
  let addedDependency: AddExtractorCapabilityResult['added_dependency']
  if (existsSync(pkgPath)) {
    let pkg: Record<string, unknown> & {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
    } catch (err) {
      throw new CliExecutionError({
        code: 'INVALID_PACKAGE_JSON',
        category: 'args',
        reason: `Failed to parse package.json: ${(err as Error).message}`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }

    const existingVer =
      pkg.dependencies?.[EXTRACTOR_PACKAGE_NAME] ?? pkg.devDependencies?.[EXTRACTOR_PACKAGE_NAME]
    if (existingVer) {
      addedDependency = {
        name: EXTRACTOR_PACKAGE_NAME,
        version: existingVer,
        added: false,
        already_present: true,
        package_json_found: true,
        status: 'already_present',
      }
    } else {
      const nextDeps: Record<string, string> = { ...(pkg.dependencies ?? {}) }
      nextDeps[EXTRACTOR_PACKAGE_NAME] = EXTRACTOR_PACKAGE_VERSION
      const sortedDeps: Record<string, string> = {}
      for (const key of Object.keys(nextDeps).sort()) {
        sortedDeps[key] = nextDeps[key]
      }
      pkg.dependencies = sortedDeps
      if (!dryRun) {
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      }
      filesWritten.push('package.json')
      addedDependency = {
        name: EXTRACTOR_PACKAGE_NAME,
        version: EXTRACTOR_PACKAGE_VERSION,
        added: true,
        already_present: false,
        package_json_found: true,
        status: dryRun ? 'planned' : 'added',
      }
      nextSteps.push('Install dependencies (`pnpm install` or `npm install`).')
    }
  } else {
    addedDependency = {
      name: EXTRACTOR_PACKAGE_NAME,
      version: EXTRACTOR_PACKAGE_VERSION,
      added: false,
      already_present: false,
      package_json_found: false,
      status: 'missing_package_json',
    }
    notices.push(
      `No package.json found in "${targetDir}"; skipped dependency update for ${EXTRACTOR_PACKAGE_NAME}@${EXTRACTOR_PACKAGE_VERSION}.`,
    )
    nextSteps.push(
      `Create package.json and add "${EXTRACTOR_PACKAGE_NAME}": "${EXTRACTOR_PACKAGE_VERSION}" to dependencies.`,
    )
  }

  // 2. Generate Edge-native extractor route module (preserve existing customized file unless --force)
  const routeContent = renderExtractorRoutesSource(modules)
  const existingRouteContent = existsSync(routeAbsPath) ? readFileSync(routeAbsPath, 'utf8') : null
  if (existingRouteContent !== routeContent) {
    if (existingRouteContent !== null && !force) {
      preservedFiles.push(routeRelPath)
      notices.push(
        `Preserved existing file(s) without overwriting: ${preservedFiles.join(', ')} (pass --force to overwrite).`,
      )
    } else {
      if (!dryRun) {
        mkdirSync(dirname(routeAbsPath), { recursive: true })
        writeFileSync(routeAbsPath, routeContent, 'utf8')
      }
      filesWritten.push(routeRelPath)
    }
  }

  // 3. Update .env.example idempotently
  const envExamplePath = resolve(targetDir, '.env.example')
  const existingEnvExample = existsSync(envExamplePath) ? readFileSync(envExamplePath, 'utf8') : ''
  const missingEnvVars = envVarsRequired.filter(
    (key) => !new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(existingEnvExample),
  )
  if (missingEnvVars.length > 0) {
    const header = '# @aisaaskit/extractors provider keys'
    const lines: string[] = []
    if (!existingEnvExample.includes(header)) {
      lines.push(header)
    }
    for (const key of missingEnvVars) {
      lines.push(`${key}=`)
    }
    const prefix =
      existingEnvExample.length === 0
        ? ''
        : existingEnvExample.endsWith('\n\n')
          ? ''
          : existingEnvExample.endsWith('\n')
            ? '\n'
            : '\n\n'
    const nextEnvExample = `${existingEnvExample}${prefix}${lines.join('\n')}\n`
    if (!dryRun) {
      writeFileSync(envExamplePath, nextEnvExample, 'utf8')
    }
    filesWritten.push('.env.example')
  }

  // 4. Update aisaas.config.ts and .aisaas/profile.yaml if present
  const configPath = resolve(targetDir, 'aisaas.config.ts')
  const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
  const capabilitiesSet = new Set<string>(['extractors'])
  let configUpdated = false
  let configSnippet: string | undefined

  if (existsSync(configPath)) {
    const origConfig = readFileSync(configPath, 'utf8')
    const res = updateConfigCapabilitiesSafe(origConfig, 'extractors')
    for (const c of res.capabilities) capabilitiesSet.add(c)
    if (res.customAst) {
      configSnippet = res.snippet
      notices.push(
        `aisaas.config.ts uses a custom structure; register 'extractors' manually: ${res.snippet}`,
      )
      nextSteps.push(`Add '${res.snippet}' to aisaas.config.ts.`)
    } else if (!res.alreadyPresent) {
      if (!dryRun) {
        writeFileSync(configPath, res.next, 'utf8')
      }
      filesWritten.push('aisaas.config.ts')
      configUpdated = true
    } else {
      configUpdated = true
    }
  } else {
    configSnippet = `capabilities: ['extractors'],`
  }

  if (existsSync(profilePath)) {
    const profile = parseYaml(readFileSync(profilePath, 'utf8'))
    const existingCaps = Array.isArray(profile.capabilities)
      ? profile.capabilities.map(String)
      : []
    for (const c of existingCaps) capabilitiesSet.add(c)
    if (!existingCaps.includes('extractors')) {
      profile.capabilities = [...existingCaps, 'extractors']
      if (!dryRun) {
        writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
      }
      filesWritten.push('.aisaas/profile.yaml')
    }
  }

  const entryHint = routeRelPath.startsWith('src/') ? 'src/index.ts' : 'server/index.ts'
  const entryAbsPath = resolve(targetDir, entryHint)
  let serverEntryWired = false
  if (existsSync(entryAbsPath)) {
    const origEntry = readFileSync(entryAbsPath, 'utf8')
    const patched = patchServerEntryWithExtractorRoutes(origEntry)
    serverEntryWired = patched.wired
    if (patched.changed) {
      if (!dryRun) {
        writeFileSync(entryAbsPath, patched.next, 'utf8')
      }
      filesWritten.push(entryHint)
    }
  }

  if (!serverEntryWired) {
    nextSteps.push(
      `Mount \`registerExtractorRoutes(app)\` from \`./routes/extractors\` in \`${entryHint}\`.`,
    )
  }
  if (envVarsRequired.length > 0) {
    nextSteps.push(
      `Set provider keys (${envVarsRequired.join(', ')}) in .dev.vars or Cloudflare Worker secrets.`,
    )
  }
  nextSteps.push('Run `aisaaskit project verify --json` after wiring routes.')

  return {
    dir: targetDir,
    capability: 'extractors',
    dry_run: dryRun,
    modules,
    added_dependency: addedDependency,
    files_written: filesWritten,
    modified_files: filesWritten,
    ...(preservedFiles.length > 0 ? { preserved_files: preservedFiles } : {}),
    route_file: routeRelPath,
    routes_scaffolded: routesScaffolded,
    env_vars_required: envVarsRequired,
    env_vars_added: missingEnvVars,
    config_updated: configUpdated,
    ...(configSnippet ? { config_snippet: configSnippet } : {}),
    capabilities: Array.from(capabilitiesSet),
    already_enabled: filesWritten.length === 0,
    state: dryRun ? 'planned' : 'installed',
    next_steps: nextSteps,
    notices,
  }
}

function detectPackageManager(projectDir: string, pkg: { packageManager?: string }): 'pnpm' | 'npm' {
  if (pkg.packageManager?.startsWith('pnpm') || existsSync(resolve(projectDir, 'pnpm-lock.yaml'))) {
    return 'pnpm'
  }
  return 'npm'
}

function inferDevPort(projectDir: string, devScript: string, explicitPort?: string): number {
  if (explicitPort !== undefined) {
    const parsed = Number(explicitPort)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new CliExecutionError({
        code: 'INVALID_PORT',
        category: 'args',
        reason: `Invalid --port "${explicitPort}". Expected an integer between 1 and 65535.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    return parsed
  }
  const flagMatch = devScript.match(/(?:--port|-p)(?:\s+|=)(\d+)/)
  if (flagMatch) return Number(flagMatch[1])

  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (existsSync(cfgPath)) {
    const cfg = readFileSync(cfgPath, 'utf8')
    const localUrlMatch = cfg.match(/local\s*:\s*['"]https?:\/\/[^:'"]+:(\d+)/)
    if (localUrlMatch) return Number(localUrlMatch[1])
  }

  if (/\bastro\b/i.test(devScript)) return 4321
  if (/\bwrangler\b/i.test(devScript)) return 8787
  if (/\bvite\b/i.test(devScript)) return 5173
  return 3000
}

function summarizeDistArtifacts(projectDir: string): {
  exists: boolean
  path: string
  file_count: number
  total_bytes: number
  digest: string | null
} {
  const distDir = resolve(projectDir, 'dist')
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    return {
      exists: false,
      path: distDir,
      file_count: 0,
      total_bytes: 0,
      digest: null,
    }
  }
  const files = walkRepoFiles(distDir)
    .map((abs) => {
      const buf = readFileSync(abs)
      const rel = relative(distDir, abs).split('\\').join(posix.sep)
      return {
        path: rel,
        bytes: buf.byteLength,
        sha256: createHash('sha256').update(buf).digest('hex'),
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
  const totalBytes = files.reduce((acc, f) => acc + f.bytes, 0)
  const digest = createHash('sha256')
    .update(files.map((f) => `${f.path}:${f.sha256}`).join('\n'))
    .digest('hex')
  return {
    exists: true,
    path: distDir,
    file_count: files.length,
    total_bytes: totalBytes,
    digest,
  }
}

function updateConfigCapabilities(
  content: string,
  capability: AppCapability,
): { next: string; capabilities: string[]; alreadyPresent: boolean } {
  const capArrayRe = /capabilities\s*:\s*\[([^\]]*)\]/
  const match = content.match(capArrayRe)
  if (match) {
    const existing = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1])
    if (existing.includes(capability)) {
      return { next: content, capabilities: existing, alreadyPresent: true }
    }
    const updated = [...existing, capability]
    const formatted = `capabilities: [${updated.map((c) => `'${c}'`).join(', ')}]`
    return {
      next: content.replace(capArrayRe, formatted),
      capabilities: updated,
      alreadyPresent: false,
    }
  }

  const line = `  capabilities: ['${capability}'],\n`
  if (/^\s*plugins\s*:/m.test(content)) {
    return {
      next: content.replace(/^(\s*plugins\s*:)/m, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
    }
  }
  if (/\}\s*as\s+const/.test(content)) {
    return {
      next: content.replace(/(\}\s*as\s+const)/, `${line}$1`),
      capabilities: [capability],
      alreadyPresent: false,
    }
  }
  const lastBrace = content.lastIndexOf('}')
  if (lastBrace !== -1) {
    return {
      next: content.slice(0, lastBrace) + line + content.slice(lastBrace),
      capabilities: [capability],
      alreadyPresent: false,
    }
  }
  return {
    next: content + `\nexport const capabilities = ['${capability}'] as const\n`,
    capabilities: [capability],
    alreadyPresent: false,
  }
}

const APP_ADD_SPEC: CommandSpec = {
  id: 'project.add',
  path: ['project', 'add'],
  summary:
    'Add a named capability (auth|billing|credits|email|analytics|seo|ai|agent|game|ml|mcp-server|extension|extractor) to an AISaaS project',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      capability: {
        type: 'string',
        enum: [
          'auth',
          'billing',
          'credits',
          'email',
          'analytics',
          'seo',
          'ai',
          'agent',
          'game',
          'ml',
          'mcp-server',
          'extension',
          'extractor',
          'extractors',
          'media',
        ],
        description:
          'Capability name to enable (also accepted as positional argument; extractor aliases: extractors, media)',
      },
      'with-sandbox': {
        type: 'boolean',
        description:
          'When adding the agent capability, also wire @aisaaskit/kit/sandbox container execution tools (Mode B; requireExecApproval: true)',
      },
      'sandbox-provider': {
        type: 'string',
        enum: ['auto', 'e2b', 'cloudflare', 'http'],
        description:
          'Sandbox runtime provider template when --with-sandbox is set (auto = default DO + HTTP fallback; e2b = E2B Firecracker microVM; cloudflare = @cloudflare/sandbox native; http = self-hosted @aisaaskit/sandbox-runner)',
      },
      'update-ui': {
        type: 'boolean',
        description:
          'When updating the agent capability, refresh ONLY web/src/components/AgentChat.tsx and web/src/pages/CopilotPage.tsx without modifying server/agent.ts or config files',
      },
      modules: {
        type: 'string',
        description:
          'Comma-separated extractor modules when adding extractor capability (video,transcript,comments,web,analyze)',
      },
      'with-user-keys': {
        type: 'boolean',
        description:
          'When adding mcp-server, also scaffold D1 user_api_keys migration and per-account ctx.auth.actorKey credit metering lookup',
      },
      model: {
        type: 'string',
        enum: ['plan-a-credits', 'classic'],
        description:
          'Billing model when adding billing capability (plan-a-credits also scaffolds @aisaaskit/kit/credits 3-table D1 ledger, hooks, and /api/credits guidance)',
      },
      force: {
        type: 'boolean',
        description: 'Overwrite existing scaffolded files when re-running project add',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      capability: { type: 'string' },
      mode: { type: 'string', enum: ['edge', 'sandbox'] },
      with_sandbox: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      already_enabled: { type: 'boolean' },
      capabilities: { type: 'array' },
      modified_files: { type: 'array' },
      added_dependency: { type: 'object' },
      files_written: { type: 'array' },
      routes_scaffolded: { type: 'array' },
      env_vars_required: { type: 'array' },
      required_env_vars: { type: 'array', items: { type: 'string' } },
      already_scaffolded_files: { type: 'array', items: { type: 'string' } },
      next_steps: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Enabling a standard AISaaS capability module or scaffolding @aisaaskit/extractors routes in a project'],
  avoidWhen: [],
  examples: [
    'aisaaskit project add billing --dir ./my-app --json',
    'aisaaskit project add credits --dir ./my-app --json',
    'aisaaskit project add email --dir ./my-app --json',
    'aisaaskit project add agent --dir ./my-app --json',
    'aisaaskit project add agent --with-sandbox --dir ./my-app --json',
    'aisaaskit project add mcp-server --dir ./my-app --json',
    'aisaaskit project add extension --dir ./my-app --json',
    'aisaaskit project add extractor --modules video,comments,web --dir ./my-app --json',
    'aisaaskit project add --capability ai --dry-run --json',
  ],
}

const APP_DEV_SPEC: CommandSpec = {
  id: 'project.dev',
  path: ['project', 'dev'],
  summary: 'Inspect package.json dev script & ports; return structured launch plan in --dry-run/--non-interactive or spawn dev server',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      port: { type: 'string', description: 'Optional dev server port override' },
      host: { type: 'string', description: 'Bind host (defaults to 127.0.0.1)' },
      wrangler: {
        type: 'boolean',
        description:
          'Directly launch local Cloudflare Workers dev via npx wrangler dev --local when a wrangler config exists',
      },
      'non-interactive': {
        type: 'boolean',
        description: 'Return structured launch plan without spawning an interactive dev server',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      package_manager: { type: 'string' },
      script_command: { type: 'string' },
      port: { type: 'number' },
      url: { type: 'string' },
      spawned: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'interactive',
  useWhen: ['Starting local development server or inspecting its launch command and port'],
  avoidWhen: [],
  examples: [
    'aisaaskit project dev --dir ./my-app --dry-run --json',
    'aisaaskit project dev --dir ./my-app --non-interactive --json',
  ],
}

const APP_BUILD_SPEC: CommandSpec = {
  id: 'project.build',
  path: ['project', 'build'],
  summary: 'Run project build (pnpm/npm run build) and return build status plus dist artifact digest summary',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      built: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      dist: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Building production bundle and computing dist artifact digest before deploy plan'],
  avoidWhen: [],
  examples: ['aisaaskit project build --dir ./my-app --json', 'aisaaskit project build --dir ./my-app --dry-run --json'],
}

const APP_GRAPH_DIFF_SPEC: CommandSpec = {
  id: 'project.graph.diff',
  path: ['project', 'graph', 'diff'],
  summary:
    'Diff two AppGraph snapshots (2-arg), a baseline against the current workspace (1-arg), or the auto-located latest baseline against current workspace (0-arg), exiting 7 on breaking changes',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory for compiling current workspace AppGraph and locating baseline snapshots (defaults to cwd)' },
      base: { type: 'string', description: 'Base graph.json path or project dir (positional 1; alias --from)' },
      head: { type: 'string', description: 'Head graph.json path or project dir (positional 2; alias --to; defaults to compiled current workspace when omitted)' },
      from: { type: 'string', description: 'Base graph.json path or project dir (alias for --base)' },
      to: { type: 'string', description: 'Head graph.json path or project dir (alias for --head)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      base_digest: { type: 'string' },
      head_digest: { type: 'string' },
      affected_node_ids: { type: 'array' },
      findings: { type: 'array' },
      has_breaking: { type: 'boolean' },
      diff_mode: { type: 'string', enum: ['explicit', 'baseline_vs_current', 'auto_baseline_vs_current'] },
      baseline_source: { type: 'string' },
      head_source: { type: 'string' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Computing targeted walkthrough scope and gating breaking tracking/table/entitlement removals'],
  avoidWhen: [],
  examples: [
    'aisaaskit project graph diff --json',
    'aisaaskit project graph diff .aisaas/app-graph.json --json',
    'aisaaskit project graph diff base-graph.json head-graph.json --json',
  ],
}

function readJsonlRecords<T = Record<string, unknown>>(filePath: string): T[] {
  if (!existsSync(filePath)) return []
  const lines = readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const items: T[] = []
  for (const line of lines) {
    try {
      items.push(JSON.parse(line) as T)
    } catch {
      // skip corrupt trailing line
    }
  }
  return items
}

export interface DeclaredProjectJob {
  job_id: string
  file: string
  exported_functions: string[]
  schedule: string | null
  run_count: number
  status: string
  last_run: Record<string, unknown> | null
}

export function inspectProjectJobs(dir: string): {
  jobs_dir: string
  job_count: number
  jobs: DeclaredProjectJob[]
} {
  const jobsDir = resolve(dir, 'server', 'jobs')
  const runSources = [
    resolve(dir, '.aisaas', 'state', 'jobs.jsonl'),
    resolve(dir, '.aisaas', 'jobs.jsonl'),
    resolve(dir, '.aisaas', 'state', 'sync-runs.jsonl'),
  ]
  const allRuns: Array<Record<string, unknown>> = []
  for (const rf of runSources) {
    if (existsSync(rf)) {
      allRuns.push(...readJsonlRecords<Record<string, unknown>>(rf))
    }
  }

  const runsByJob = new Map<string, Array<Record<string, unknown>>>()
  for (const run of allRuns) {
    const jId = String(run.job_id ?? run.job ?? run.name ?? '')
    if (!jId) continue
    const list = runsByJob.get(jId) ?? []
    list.push(run)
    runsByJob.set(jId, list)
  }

  const declaredJobs: DeclaredProjectJob[] = []
  if (existsSync(jobsDir)) {
    let jobsDirIsDir = false
    try {
      jobsDirIsDir = statSync(jobsDir).isDirectory()
    } catch {
      jobsDirIsDir = false
    }
    if (jobsDirIsDir) {
      for (const entry of readdirSync(jobsDir).sort()) {
        const full = join(jobsDir, entry)
        let isRegularFile = false
        try {
          isRegularFile = statSync(full).isFile()
        } catch {
          isRegularFile = false
        }
        if (!isRegularFile) continue
      const ext = extname(entry)
      if (!['.ts', '.js', '.mjs'].includes(ext)) continue
      const jobId = basename(entry, ext)
      const src = readFileSync(full, 'utf8')
      const exportedFns = new Set<string>()
      for (const m of src.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) {
        exportedFns.add(m[1])
      }
      for (const m of src.matchAll(/export\s+const\s+([A-Za-z0-9_]+)\s*=\s*(?:async\s+)?\(/g)) {
        exportedFns.add(m[1])
      }
      const scheduleMatch =
        src.match(/@cron\s+([^\r\n*]+)/)?.[1]?.trim() ??
        src.match(/schedule\s*[:=]\s*['"]([^'"]+)['"]/)?.[1]?.trim() ??
        null
      const jobRuns = runsByJob.get(jobId) ?? []
      const lastRun = jobRuns.length > 0 ? jobRuns[jobRuns.length - 1] : null
      declaredJobs.push({
        job_id: jobId,
        file: relative(dir, full),
        exported_functions: Array.from(exportedFns).sort(),
        schedule: scheduleMatch,
        run_count: jobRuns.length,
        status: lastRun ? String(lastRun.status ?? 'unknown') : 'idle',
        last_run: lastRun,
      })
    }
    }
  }

  return {
    jobs_dir: 'server/jobs',
    job_count: declaredJobs.length,
    jobs: declaredJobs,
  }
}

function resolveDashboardAuthToken(): string | undefined {
  return (
    process.env.AISAAS_CONSOLE_TOKEN ||
    process.env.AISAAS_DASHBOARD_TOKEN ||
    process.env.AISAAS_CONTROL_TOKEN ||
    process.env.AISAAS_API_TOKEN ||
    process.env.DASHBOARD_API_TOKEN ||
    process.env.AISAAS_TOKEN
  )
}

function resolveLocalLogFilePath(
  dir: string,
  explicitFile: string | undefined,
  fileName: string,
): string {
  if (explicitFile) return resolve(dir, explicitFile)
  const localPath = resolve(dir, '.aisaas', 'state', fileName)
  if (existsSync(localPath)) return localPath
  const globalPath = join(getGlobalStateDir(), fileName)
  if (existsSync(globalPath)) return globalPath
  return localPath
}

function deriveLogEntryLevel(entry: Record<string, unknown>): string {
  if (typeof entry.level === 'string' && entry.level.trim().length > 0) {
    return entry.level.trim().toLowerCase()
  }
  const outcome = typeof entry.outcome === 'string' ? entry.outcome.toLowerCase() : ''
  const verdict = typeof entry.verdict === 'string' ? entry.verdict.toLowerCase() : ''
  if (outcome === 'failed' || verdict === 'failed' || entry.failure_category || entry.error) {
    return 'error'
  }
  if (outcome === 'retrying' || verdict === 'inconclusive') {
    return 'warn'
  }
  return 'info'
}

export interface FailureCodeSummary {
  command: string
  code: string
  count: number
  last_seen: string | null
  sample_message: string
}

export interface SlowestCommandSummary {
  command: string
  count: number
  p50_ms: number
  max_ms: number
}

export interface LogFailureSummary {
  total_entries: number
  total_failures: number
  by_code: FailureCodeSummary[]
  slowest_commands: SlowestCommandSummary[]
}

function parseFiniteDurationMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw)
    if (Number.isFinite(num) && num >= 0) return num
  }
  return null
}

function pickLaterTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return tb >= ta ? b : a
  }
  return b >= a ? b : a
}

export function summarizeLogFailures(rawEntries: Array<Record<string, unknown>>): {
  entries: Array<Record<string, unknown>>
  failure_summary: LogFailureSummary
} {
  const failedEntries: Array<Record<string, unknown>> = []
  const byCodeMap = new Map<string, FailureCodeSummary>()
  const durationsByCommand = new Map<string, number[]>()

  for (const raw of rawEntries) {
    const command =
      (typeof raw.command === 'string' && raw.command.trim()) ||
      (typeof raw.command_id === 'string' && raw.command_id.trim()) ||
      (typeof raw.cmd === 'string' && raw.cmd.trim()) ||
      'unknown'

    const timestamp =
      (typeof raw.timestamp === 'string' && raw.timestamp.trim()) ||
      (typeof raw.created_at === 'string' && raw.created_at.trim()) ||
      (typeof raw.ts === 'string' && raw.ts.trim()) ||
      null

    const durationMs = parseFiniteDurationMs(raw.duration_ms)
    if (durationMs !== null) {
      const list = durationsByCommand.get(command) ?? []
      list.push(durationMs)
      durationsByCommand.set(command, list)
    }

    const outcomeRaw = typeof raw.outcome === 'string' ? raw.outcome.trim().toLowerCase() : ''
    const verdictRaw = typeof raw.verdict === 'string' ? raw.verdict.trim().toLowerCase() : ''
    const levelRaw = typeof raw.level === 'string' ? raw.level.trim().toLowerCase() : ''
    const exitCode = typeof raw.exit_code === 'number' && Number.isFinite(raw.exit_code) ? raw.exit_code : null

    const hasFailureOutcome =
      outcomeRaw === 'failed' ||
      outcomeRaw === 'error' ||
      outcomeRaw === 'blocked' ||
      outcomeRaw === 'timeout' ||
      verdictRaw === 'failed' ||
      verdictRaw === 'blocked'

    const isFailure =
      hasFailureOutcome ||
      (exitCode !== null && exitCode !== 0) ||
      raw.ok === false ||
      levelRaw === 'error' ||
      Boolean(raw.failure_code) ||
      Boolean(raw.failure_category) ||
      Boolean(raw.error)

    if (!isFailure) continue

    const errObj =
      raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
        ? (raw.error as Record<string, unknown>)
        : null

    const code =
      (typeof raw.failure_code === 'string' && raw.failure_code.trim()) ||
      (typeof raw.code === 'string' && raw.code.trim()) ||
      (typeof errObj?.code === 'string' && errObj.code.trim()) ||
      (typeof raw.failure_category === 'string' && raw.failure_category.trim()) ||
      (exitCode !== null && exitCode !== 0 ? `EXIT_${exitCode}` : 'UNKNOWN_ERROR')

    const message =
      (typeof raw.message === 'string' && raw.message.trim()) ||
      (typeof raw.reason === 'string' && raw.reason.trim()) ||
      (typeof raw.failure_reason === 'string' && raw.failure_reason.trim()) ||
      (typeof raw.error === 'string' && raw.error.trim()) ||
      (typeof errObj?.reason === 'string' && errObj.reason.trim()) ||
      (typeof errObj?.message === 'string' && errObj.message.trim()) ||
      ''

    failedEntries.push({
      ...raw,
      command,
      outcome: outcomeRaw || 'failed',
      code,
      timestamp,
      duration_ms: durationMs,
      ...(message ? { message } : {}),
    })

    const groupKey = `${command}::${code}`
    const existing = byCodeMap.get(groupKey)
    if (existing) {
      existing.count += 1
      existing.last_seen = pickLaterTimestamp(existing.last_seen, timestamp)
      if (!existing.sample_message && message) {
        existing.sample_message = message
      }
    } else {
      byCodeMap.set(groupKey, {
        command,
        code,
        count: 1,
        last_seen: timestamp,
        sample_message: message,
      })
    }
  }

  const by_code = Array.from(byCodeMap.values()).sort(
    (a, b) =>
      b.count - a.count || a.command.localeCompare(b.command) || a.code.localeCompare(b.code),
  )

  const slowest_commands: SlowestCommandSummary[] = Array.from(durationsByCommand.entries())
    .map(([command, durations]) => {
      const sorted = [...durations].sort((a, b) => a - b)
      const mid = Math.floor(sorted.length / 2)
      const p50 =
        sorted.length % 2 === 1
          ? sorted[mid]!
          : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
      return {
        command,
        count: sorted.length,
        p50_ms: p50,
        max_ms: sorted[sorted.length - 1]!,
      }
    })
    .sort(
      (a, b) =>
        b.max_ms - a.max_ms || b.p50_ms - a.p50_ms || a.command.localeCompare(b.command),
    )

  return {
    entries: failedEntries,
    failure_summary: {
      total_entries: rawEntries.length,
      total_failures: failedEntries.length,
      by_code,
      slowest_commands,
    },
  }
}

export interface TrackingEventParityFinding {
  event_name: string
  source_kind: 'data-track' | 'trackEvent'
  file: string
  line: number
  suggested_match?: string
  is_near_funnel_step: boolean
}

export interface TrackingEventParityReport {
  passed: boolean
  tracking_file: string | null
  declared_events: string[]
  funnel_steps: string[]
  referenced_events: string[]
  undeclared_events: TrackingEventParityFinding[]
  warnings: string[]
}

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

/**
 * Static `data-track` / `trackEvent(...)` parity audit against the project's declared tracking
 * schema (`shared/tracking.ts` or configured `trackingFile`) and `.aisaas/profile.yaml` funnel steps.
 * Flags undeclared or misspelled funnel event names with Levenshtein suggestions.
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

  const funnelStepsSet = new Set<string>()
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const profile = parseYaml(readFileSync(profilePath, 'utf8'))
      const funnels = Array.isArray(profile.funnels) ? profile.funnels : []
      for (const f of funnels) {
        if (f && typeof f === 'object' && Array.isArray((f as { steps?: unknown }).steps)) {
          for (const step of (f as { steps: unknown[] }).steps) {
            if (typeof step === 'string' && step.trim().length > 0) {
              funnelStepsSet.add(step.trim())
            }
          }
        }
      }
    } catch {
      // ignore invalid profile yaml
    }
  }

  const declaredEvents = Array.from(declaredSet).sort()
  const funnelSteps = Array.from(funnelStepsSet)
  const suggestionPool = Array.from(new Set([...declaredEvents, ...funnelSteps]))

  if (declaredSet.size === 0) {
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
  const seenFinding = new Set<string>()

  const dataTrackRe = /\bdata-track\s*=\s*(?:["']([a-zA-Z0-9_.:-]+)["']|\{\s*["']([a-zA-Z0-9_.:-]+)["']\s*\})/g
  const trackCallRe = /\b(?:trackEvent|tracker\.track|analytics\.track)\s*\(\s*["']([a-zA-Z0-9_.:-]+)["']/g

  // Detect apps that bind `[data-track]` elements as CTA placement labels delegated into `cta_click`
  let dataTrackDelegatesToCta = false
  if (declaredSet.has('cta_click')) {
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
        if (!declaredSet.has(eventName)) {
          const line = content.slice(0, match.index).split('\n').length
          const dedupKey = `${relFile}:${line}:${sourceKind}:${eventName}`
          if (seenFinding.has(dedupKey)) continue
          seenFinding.add(dedupKey)
          const suggested = findClosestEventName(eventName, suggestionPool)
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
    }

    inspectMatches(dataTrackRe, 'data-track')
    inspectMatches(trackCallRe, 'trackEvent')
  }

  const warnings = undeclared.map((u) => {
    const suggestionSuffix = u.suggested_match
      ? ` (did you mean "${u.suggested_match}"${u.is_near_funnel_step ? ', a declared funnel step' : ''}?)`
      : ''
    return `Undeclared ${u.source_kind} event "${u.event_name}" in ${u.file}:${u.line}${suggestionSuffix}`
  })

  return {
    passed: undeclared.length === 0,
    tracking_file: resolvedTracking?.relative ?? null,
    declared_events: declaredEvents,
    funnel_steps: funnelSteps,
    referenced_events: Array.from(referencedSet).sort(),
    undeclared_events: undeclared,
    warnings,
  }
}

export function registerAppService(registry: CommandRegistry): void {
  registry.registerService('project', 'builtin')

  registry.register(
    APP_INIT_SPEC,
    (ctx) => {
      const appName = ctx.positionals[0] ?? getStringFlag(ctx.flags, 'name')
      if (!appName) {
        throw new CliExecutionError({
          code: 'MISSING_APP_NAME',
          category: 'args',
          reason: 'project init requires a project <name>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project init my-tool --template tool-first --dir ./my-tool',
        })
      }

      const templateName = getStringFlag(ctx.flags, 'template') ?? 'tool-first'
      const minimal = getBooleanFlag(ctx.flags, 'minimal')
      const force = getBooleanFlag(ctx.flags, 'force')
      if (/[/\\]/.test(appName) || appName.includes('..') || !/[a-zA-Z0-9]/.test(appName)) {
        throw new CliExecutionError({
          code: 'INVALID_APP_NAME',
          category: 'args',
          reason: `Invalid project name "${appName}". Use letters, numbers, spaces, or hyphens (no path separators).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const slug = toSlug(appName)
      const rawDomain = getStringFlag(ctx.flags, 'domain')
      const domain = (rawDomain ? sanitizeDomain(rawDomain) : '') || `${slug}.example.com`
      const sandboxDomain = deriveSandboxDomain(domain)
      const targetDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? slug)
      const templateDir = resolve(resolveTemplatesDir(), templateName)
      const withPlan = parseInitWithFlag(getStringFlag(ctx.flags, 'with'))

      if (!existsSync(templateDir)) {
        throw new CliExecutionError({
          code: 'TEMPLATE_NOT_FOUND',
          category: 'args',
          reason: `Template "${templateName}" not found at ${templateDir}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (!ctx.dryRun && !force && existsSync(targetDir)) {
        const existingEntries = readdirSync(targetDir).filter(
          (entry) => entry !== '.git' && entry !== '.DS_Store',
        )
        if (existingEntries.length > 0) {
          throw new CliExecutionError({
            code: 'TARGET_DIR_NOT_EMPTY',
            category: 'contract',
            reason: `Target directory "${targetDir}" already exists and is not empty (${existingEntries.length} item(s)).`,
            exitCode: EXIT_CODES.CONTRACT_CONFLICT,
            hint: `Pass --force to overwrite existing files in "${targetDir}", or choose an empty --dir.`,
          })
        }
      }

      if (ctx.dryRun) {
        const dryGitInitialized = existsSync(join(targetDir, '.git'))
        const dryNotices = dryGitInitialized
          ? []
          : [
              `Git repository is not initialized in ${targetDir}. Run \`git init && git add -A && git commit -m "init"\` before \`aisaaskit deploy plan\` to avoid NO_GIT_HEAD.`,
            ]
        return okResult(
          APP_INIT_SPEC.id,
          {
            dry_run: true,
            project_id: slug,
            app_name: appName,
            template: templateName,
            ...(minimal ? { minimal: true } : {}),
            dir: targetDir,
            domain,
            sandbox_domain: sandboxDomain,
            git_initialized: dryGitInitialized,
            ...(!dryGitInitialized
              ? { git_init_command: 'git init && git add -A && git commit -m "init"' }
              : {}),
            ...(withPlan.enableExtractors
              ? {
                  with_extractors: {
                    modules: withPlan.extractorModules,
                    routes_scaffolded: withPlan.extractorModules.map((m) => `/api/extract/${m}`),
                    env_vars_required: collectRequiredExtractorEnvVars(withPlan.extractorModules),
                  },
                }
              : {}),
            ...(withPlan.extraCapabilities.includes('extension')
              ? {
                  with_extension: {
                    extension_dir: 'extension',
                    manifest_path: 'extension/manifest.json',
                    manifest_version: 3,
                  },
                }
              : {}),
          },
          { notices: dryNotices },
        )
      }

      let createdFiles: string[] = []
      const replacements: Record<string, string> = {
        '{{APP_NAME}}': appName,
        '{{APP_SLUG}}': slug,
        'https://sandbox.{{DOMAIN}}': `https://${sandboxDomain}`,
        '{{SANDBOX_DOMAIN}}': sandboxDomain,
        '{{DOMAIN}}': domain,
      }
      copyTemplateDir(templateDir, targetDir, replacements, createdFiles, targetDir)

      // Replace scaffold placeholder OG SVG with a branded 1200x630 SVG in the newly initialized app
      // so fresh projects immediately satisfy the seo.no_placeholder_og static guard.
      const scaffoldIndexHtmlPath = resolve(targetDir, 'index.html')
      const scaffoldPlaceholderPath = resolve(targetDir, 'public', 'preview-placeholder.svg')
      if (existsSync(scaffoldIndexHtmlPath)) {
        const indexHtmlRaw = readFileSync(scaffoldIndexHtmlPath, 'utf8')
        if (/\/preview-placeholder\.svg\b/i.test(indexHtmlRaw)) {
          const xmlEsc = (val: string) =>
            val
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#39;')
          const brandedOgSvg = [
            `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${xmlEsc(appName)}">`,
            '  <rect width="1200" height="630" fill="#0f172a" />',
            '  <rect x="48" y="48" width="1104" height="534" rx="24" fill="#1e293b" stroke="#334155" stroke-width="2" />',
            `  <text x="96" y="290" fill="#f8fafc" font-family="system-ui, -apple-system, sans-serif" font-size="64" font-weight="700">${xmlEsc(appName)}</text>`,
            `  <text x="96" y="365" fill="#94a3b8" font-family="system-ui, -apple-system, sans-serif" font-size="30">${xmlEsc(domain)}</text>`,
            '</svg>',
            '',
          ].join('\n')
          mkdirSync(resolve(targetDir, 'public'), { recursive: true })
          writeFileSync(resolve(targetDir, 'public', 'og-image.svg'), brandedOgSvg, 'utf8')
          writeFileSync(
            scaffoldIndexHtmlPath,
            indexHtmlRaw.replace(/\/preview-placeholder\.svg\b/gi, '/og-image.svg'),
            'utf8',
          )
          if (existsSync(scaffoldPlaceholderPath)) {
            rmSync(scaffoldPlaceholderPath, { force: true })
          }
          createdFiles = createdFiles.filter((f) => f !== 'public/preview-placeholder.svg')
          if (!createdFiles.includes('public/og-image.svg')) {
            createdFiles.push('public/og-image.svg')
          }
        }
      }

      const themeRaw = getStringFlag(ctx.flags, 'theme')?.trim().toLowerCase()
      let themePreset: InitThemePresetId | undefined
      if (themeRaw) {
        if (!(themeRaw in INIT_THEME_PRESETS)) {
          throw new CliExecutionError({
            code: 'INVALID_THEME',
            category: 'args',
            reason: `Unknown --theme "${themeRaw}". Expected one of: ${Object.keys(INIT_THEME_PRESETS).join(', ')}.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        themePreset = themeRaw as InitThemePresetId
      }

      if (minimal && templateName === 'tool-first') {
        createdFiles = applyToolFirstMinimalPrune(
          targetDir,
          { appName, slug, domain, sandboxDomain },
          createdFiles,
        )
      }

      if (themePreset) {
        applyInitThemePreset(targetDir, themePreset)
      }

      let extractorResult: AddExtractorCapabilityResult | undefined
      if (withPlan.enableExtractors) {
        extractorResult = addExtractorCapability(targetDir, {
          modules: withPlan.extractorModules,
          dryRun: false,
        })
        for (const f of extractorResult.files_written) {
          if (!createdFiles.includes(f)) createdFiles.push(f)
        }
      }

      if (withPlan.extraCapabilities.length > 0) {
        const configPath = resolve(targetDir, 'aisaas.config.ts')
        const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')
        const requested = withPlan.extraCapabilities.includes('billing')
          ? Array.from(new Set<AppCapability>(['auth', ...withPlan.extraCapabilities]))
          : withPlan.extraCapabilities
        if (existsSync(configPath)) {
          let nextCfg = readFileSync(configPath, 'utf8')
          for (const cap of requested) {
            nextCfg = updateConfigCapabilities(nextCfg, cap).next
          }
          writeFileSync(configPath, nextCfg, 'utf8')
        }
        if (existsSync(profilePath)) {
          const profile = parseYaml(readFileSync(profilePath, 'utf8'))
          const existingCaps = Array.isArray(profile.capabilities)
            ? profile.capabilities.map(String)
            : []
          profile.capabilities = Array.from(new Set([...existingCaps, ...requested]))
          writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
        }
        if (requested.includes('ml')) {
          for (const f of scaffoldMlWorkspace(targetDir, false)) {
            if (!createdFiles.includes(f)) createdFiles.push(f)
          }
        }
        if (requested.includes('agent')) {
          const agentRes = addAgentCapability(targetDir, { withSandbox: false, dryRun: false })
          for (const f of agentRes.files_written) {
            if (!createdFiles.includes(f)) createdFiles.push(f)
          }
        }
        if (requested.includes('credits')) {
          const creditsRes = addCreditsCapability(targetDir, { dryRun: false })
          for (const f of creditsRes.files_written) {
            if (!createdFiles.includes(f)) createdFiles.push(f)
          }
        }
        if (requested.includes('email')) {
          const emailRes = addEmailCapability(targetDir, { dryRun: false })
          for (const f of emailRes.files_written) {
            if (!createdFiles.includes(f)) createdFiles.push(f)
          }
        }
        if (requested.includes('mcp-server')) {
          const mcpRes = addMcpServerCapability(targetDir, { dryRun: false })
          for (const f of mcpRes.files_written) {
            if (!createdFiles.includes(f)) createdFiles.push(f)
          }
        }
        if (requested.includes('extension')) {
          const extRes = addExtensionCapability(targetDir, { dryRun: false })
          for (const f of extRes.files_written) {
            if (!createdFiles.includes(f)) createdFiles.push(f)
          }
        }
      }

      // Keep scaffolded @aisaaskit/core and @aisaaskit/kit dependencies aligned with current policy recommended lines
      const initPkgPath = resolve(targetDir, 'package.json')
      if (existsSync(initPkgPath)) {
        try {
          const pkgJson = JSON.parse(readFileSync(initPkgPath, 'utf8')) as {
            dependencies?: Record<string, string>
          }
          let pkgChanged = false
          for (const pkgName of ['@aisaaskit/core', '@aisaaskit/kit'] as const) {
            const recVer = DEFAULT_SDK_VERSION_POLICY.packages[pkgName].recommended
            const curVer = pkgJson.dependencies?.[pkgName]
            if (curVer && !curVer.startsWith('workspace:') && compareSemver(curVer, recVer) < 0) {
              pkgJson.dependencies![pkgName] = `^${recVer}`
              pkgChanged = true
            }
          }
          if (pkgChanged) {
            writeFileSync(initPkgPath, JSON.stringify(pkgJson, null, 2) + '\n', 'utf8')
          }
        } catch {
          // leave package.json untouched if non-standard
        }
      }

      // Compile initial AppGraph and persist to .aisaas/graph.json
      const graph = compileAppGraph(targetDir)
      const graphPath = resolve(targetDir, '.aisaas', 'graph.json')
      mkdirSync(resolve(targetDir, '.aisaas'), { recursive: true })
      writeFileSync(graphPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
      createdFiles.push('.aisaas/graph.json')

      // Stamp deterministic aisaas.lock with template + graph digest
      const lockDigest = createHash('sha256')
        .update(`${CLI_VERSION}:${templateName}:${graph.graph_digest}`)
        .digest('hex')
      const lockContent =
        stringifyYaml({
          lock_version: 1,
          cli_version: CLI_VERSION,
          sdk_version: CLI_VERSION,
          cli_api: CLI_API_VERSION,
          template: templateName,
          project_id: slug,
          graph_digest: graph.graph_digest,
          integrity: lockDigest,
          plugins: {},
          skills: {},
        }) + '\n'
      writeFileSync(resolve(targetDir, 'aisaas.lock'), lockContent, 'utf8')

      const gitInitialized = existsSync(join(targetDir, '.git'))
      const initNotices = gitInitialized
        ? []
        : [
            `Git repository is not initialized in ${targetDir}. Run \`git init && git add -A && git commit -m "init"\` before \`aisaaskit deploy plan\` to avoid NO_GIT_HEAD.`,
          ]

      const uniqueFiles = Array.from(new Set(createdFiles)).sort()

      return okResult(
        APP_INIT_SPEC.id,
        {
          project_id: slug,
          app_name: appName,
          template: templateName,
          ...(themePreset ? { theme: themePreset } : {}),
          ...(minimal ? { minimal: true } : {}),
          dir: targetDir,
          domain,
          sandbox_domain: sandboxDomain,
          git_initialized: gitInitialized,
          ...(!gitInitialized
            ? { git_init_command: 'git init && git add -A && git commit -m "init"' }
            : {}),
          files_created: uniqueFiles.length,
          files: uniqueFiles,
          graph_digest: graph.graph_digest,
          ...(extractorResult ? { extractors: extractorResult } : {}),
          next_steps: [
            `aisaaskit project link --project ${slug} --dir ${targetDir} --json`,
            `aisaaskit qa walkthrough --dir ${targetDir} --serve --browser --all-pages --json`,
          ],
        },
        { verdict: 'passed', notices: initNotices },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  const runModuleAdopt = (commandId: string, ctx: CommandContext, moduleArg: string | undefined) => {
    const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
    if (!moduleArg || !(MANAGED_MODULE_IDS as readonly string[]).includes(moduleArg)) {
      throw new CliExecutionError({
        code: 'INVALID_MODULE',
        category: 'args',
        reason: `project adopt <module> requires a module: one of ${MANAGED_MODULE_IDS.join(', ')}${moduleArg ? ` (got "${moduleArg}")` : ''}.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
        hint: `Run \`aisaaskit project verify --dir ${dir} --json\` to see which modules are ejected.`,
      })
    }
    const apply = getBooleanFlag(ctx.flags, 'apply') && !ctx.dryRun
    const plan = planModuleAdoption(dir, moduleArg as ManagedModuleId, { apply })
    if (apply && plan.status === 'ejected' && !plan.can_apply) {
      const customized = plan.blockers.some((b) => b.code === 'MODULE_CUSTOMIZED')
      throw new CliExecutionError({
        code: customized ? 'MODULE_CUSTOMIZED' : plan.blockers[0]?.code ?? 'MODULE_ADOPT_BLOCKED',
        category: customized ? 'gate' : 'capability',
        reason: `Refusing to adopt "${moduleArg}": ${plan.blockers.map((b) => b.message).join(' ')}`,
        exitCode: customized ? EXIT_CODES.GATE_FAILED : EXIT_CODES.CAPABILITY_UNAVAILABLE,
        hint: customized
          ? `Port customizations onto the kit hook points: ${plan.hook_points.join('; ')}.`
          : 'Resolve the listed blockers, then re-run with --apply.',
        data: plan,
      })
    }
    const notices: string[] = []
    if (plan.status === 'managed') notices.push(`Module "${moduleArg}" is already managed by ${plan.kit_subpath}; nothing to do.`)
    else if (!apply) notices.push('Preview only (pass --apply to replace unmodified template copies with the kit wiring).')
    for (const b of plan.blockers) notices.push(b.message)
    for (const s of plan.steps.filter((x) => x.action === 'manual')) notices.push(`Manual step: ${s.file} — ${s.detail}`)
    return okResult(commandId, plan, {
      verdict: plan.status === 'managed' || plan.applied ? 'passed' : 'inconclusive',
      notices,
    })
  }

  registry.register(
    APP_ADOPT_SPEC,
    (ctx) => {
      const moduleFlag = getStringFlag(ctx.flags, 'module')
      const dirFlag = getStringFlag(ctx.flags, 'dir')
      const pos0 = ctx.positionals[0]
      const isKnownModule = Boolean(pos0 && (MANAGED_MODULE_IDS as readonly string[]).includes(pos0))
      if (moduleFlag !== undefined || isKnownModule || (pos0 !== undefined && (dirFlag !== undefined || getBooleanFlag(ctx.flags, 'apply')))) {
        return runModuleAdopt(APP_ADOPT_SPEC.id, ctx, moduleFlag ?? pos0)
      }

      const dirArg = pos0 ?? dirFlag
      if (!dirArg) {
        throw new CliExecutionError({
          code: 'MISSING_DIR',
          category: 'args',
          reason: 'project adopt requires --dir <path>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const targetDir = resolve(ctx.cwd, dirArg)
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        throw new CliExecutionError({
          code: 'DIR_NOT_FOUND',
          category: 'args',
          reason: `Directory "${targetDir}" does not exist.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const allFiles = walkRepoFiles(targetDir)
      const relFiles = allFiles.map((f) => relative(targetDir, f))

      // Detect framework
      let framework = 'unknown'
      const pkgPath = resolve(targetDir, 'package.json')
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
            dependencies?: Record<string, string>
            devDependencies?: Record<string, string>
          }
          const deps = { ...pkg.dependencies, ...pkg.devDependencies }
          if (deps.astro) framework = 'astro'
          else if (deps.next) framework = 'next'
          else if (deps.react && deps.vite) framework = 'react-vite'
          else if (deps.hono) framework = 'hono'
          else if (deps.vite) framework = 'vite'
        } catch {
          // ignore
        }
      }

      // Detect routes/pages
      const routeFiles = relFiles.filter(
        (f) =>
          /(?:^|\/)(?:src|web\/src|site)\/pages\/.+\.(astro|tsx|ts|jsx|js|html)$/.test(f) ||
          /(?:^|\/)(?:src\/|web\/src\/)?app\/(?:.*\/)?page\.(tsx|ts|jsx|js)$/.test(f) ||
          /(?:^|\/)site\/content\/pages\/.+\.html$/.test(f),
      )

      // Detect API/worker routes
      const serverRouteFiles = relFiles.filter(
        (f) =>
          /(?:^|\/)(?:server|functions|worker|api)\/.+\.(ts|js|mjs)$/.test(f) ||
          /^src\/(?:index|worker)\.(ts|js|mjs)$/.test(f),
      )

      // Detect tracking
      let hasDefineTracking = false
      let hasSameOriginCollector = false
      let hasDataTrack = false
      let hasGa4 = false
      for (const f of allFiles) {
        const ext = extname(f)
        if (!['.ts', '.tsx', '.js', '.mjs', '.astro', '.html'].includes(ext)) continue
        const content = readFileSync(f, 'utf8')
        if (/defineTracking\s*\(/.test(content)) hasDefineTracking = true
        if (/['"]\/e['"]/.test(content)) hasSameOriginCollector = true
        if (/data-track=/.test(content)) hasDataTrack = true
        if (/gtag\s*\(|googletagmanager\.com/.test(content)) hasGa4 = true
      }

      // Detect wrangler config & tracking file
      const resolvedWrangler = resolveWranglerConfigPath(targetDir)
      const wranglerFile = resolvedWrangler?.relative ?? null
      const resolvedTracking = resolveTrackingFilePath(targetDir)
      const trackingFile = resolvedTracking?.relative ?? null
      const hasWorkerTracking = Boolean(
        resolvedTracking &&
          /(?:ALLOWED_EVENTS|recordServerEvent|eventName\s*:)/.test(
            readFileSync(resolvedTracking.absolute, 'utf8'),
          ),
      )

      let wranglerEnvs: string[] = []
      if (resolvedWrangler && (wranglerFile!.endsWith('.jsonc') || wranglerFile!.endsWith('.json'))) {
        try {
          const parsed = parseJsonc<{ env?: Record<string, unknown> }>(
            readFileSync(resolvedWrangler.absolute, 'utf8'),
          )
          wranglerEnvs = Object.keys(parsed.env ?? {})
        } catch {
          // ignore
        }
      } else if (resolvedWrangler && wranglerFile!.endsWith('.toml')) {
        const toml = readFileSync(resolvedWrangler.absolute, 'utf8')
        wranglerEnvs = Array.from(toml.matchAll(/\[env\.([a-zA-Z0-9_-]+)\]/g)).map((m) => m[1])
      }

      const gaps: Array<{ area: string; severity: 'high' | 'medium' | 'low'; message: string; action: string }> = []
      if (!existsSync(resolve(targetDir, 'aisaas.config.ts'))) {
        gaps.push({
          area: 'config',
          severity: 'high',
          message: 'Missing aisaas.config.ts project manifest.',
          action: 'Add aisaas.config.ts declaring projectId, template, and domains.',
        })
      }
      if (!existsSync(resolve(targetDir, '.aisaas', 'profile.yaml'))) {
        gaps.push({
          area: 'profile',
          severity: 'high',
          message: 'Missing .aisaas/profile.yaml (funnels, autonomy level A1-A4, and rollback rules).',
          action: 'Create .aisaas/profile.yaml with primary conversion funnel and autonomy policy.',
        })
      }
      if (!hasDefineTracking && !hasWorkerTracking) {
        gaps.push({
          area: 'tracking',
          severity: 'high',
          message: 'No declarative shared/tracking.ts (defineTracking) or worker analytics tracking file found.',
          action: 'Declare first-party events in shared/tracking.ts (or set trackingFile in aisaas.config.ts) for AppGraph funnel gating.',
        })
      }
      if (!hasSameOriginCollector) {
        gaps.push({
          area: 'tracking',
          severity: 'medium',
          message: 'No same-origin /e tracking endpoint detected.',
          action: 'Route client events through same-origin POST /e with QA utm_source=qa filtering.',
        })
      }
      if (!wranglerFile) {
        gaps.push({
          area: 'wrangler',
          severity: 'high',
          message: 'No wrangler.jsonc or wrangler.toml found.',
          action: 'Add wrangler.jsonc with isolated sandbox and production bindings.',
        })
      } else if (!wranglerEnvs.includes('sandbox') || !wranglerEnvs.includes('production')) {
        gaps.push({
          area: 'wrangler',
          severity: 'medium',
          message: `Wrangler config (${wranglerFile}) is missing explicit sandbox/production environment separation (found: [${wranglerEnvs.join(', ')}]).`,
          action: 'Define distinct env.sandbox and env.production blocks with isolated D1/R2 IDs.',
        })
      }
      const hasLlmsTxt =
        relFiles.some((f) => /(?:^|\/)llms\.txt(?:\.(?:js|ts|mjs))?$/.test(f)) ||
        existsSync(resolve(targetDir, 'dist', 'llms.txt')) ||
        existsSync(resolve(targetDir, 'web', 'dist', 'llms.txt'))
      if (!hasLlmsTxt) {
        gaps.push({
          area: 'seo_geo',
          severity: 'low',
          message: 'Missing public/llms.txt for GEO discovery.',
          action: 'Add public/llms.txt summarizing product capabilities and key public URLs.',
        })
      }

      const lockPath = resolve(targetDir, 'aisaas.lock')
      const hadLockfile = existsSync(lockPath)
      if (!hadLockfile) {
        gaps.push({
          area: 'lockfile',
          severity: 'low',
          message: 'Missing aisaas.lock lockfile.',
          action: 'Run `aisaaskit project adopt --dir <path>` (without --dry-run) to generate an initial aisaas.lock.',
        })
      }

      // Detect raw Miniflare worker/*.js test setups that disallow bare npm imports
      const rawWorkerJsFiles = relFiles.filter((f) =>
        /(?:^|\/)workers?\/[^/]+\.(?:js|mjs)$/.test(f),
      )
      let hasMiniflareRef = false
      const miniflareTestFiles: string[] = []
      if (existsSync(pkgPath)) {
        try {
          const rawPkgText = readFileSync(pkgPath, 'utf8')
          if (/miniflare/i.test(rawPkgText)) hasMiniflareRef = true
        } catch {
          // ignore
        }
      }
      for (const rel of relFiles) {
        if (!/\.(?:test|spec)\.(?:js|mjs|ts|cjs)$/.test(rel) && !/(?:^|\/)tests?\//.test(rel)) {
          continue
        }
        try {
          const content = readFileSync(resolve(targetDir, rel), 'utf8')
          if (/miniflare/i.test(content)) {
            hasMiniflareRef = true
            miniflareTestFiles.push(rel)
          }
        } catch {
          // ignore
        }
      }
      const miniflareRawWorkerWarning =
        hasMiniflareRef && rawWorkerJsFiles.length > 0
          ? `Detected raw Miniflare worker/*.js test setup (${rawWorkerJsFiles.slice(0, 5).join(', ')}); bare npm imports (e.g. '@aisaaskit/kit') are disallowed in unbundled worker/*.js tests. Keep Tier-1 governance non-invasive or bundle via Wrangler/esbuild before importing @aisaaskit/kit inside worker/*.js.`
          : null

      const warnings: string[] = []
      if (miniflareRawWorkerWarning) {
        warnings.push(miniflareRawWorkerWarning)
        gaps.push({
          area: 'runtime_compat',
          severity: 'medium',
          message: miniflareRawWorkerWarning,
          action:
            'Use `project adopt --tier1` to keep existing worker/*.js runtimes untouched while enabling AISaaS governance.',
        })
      }

      const tier1 = getBooleanFlag(ctx.flags, 'tier1')
      const explicitProjectFlag = (getStringFlag(ctx.flags, 'project') ?? ctx.project)?.trim()
      let rawPkgName: string | undefined
      let existingPkgObj: Record<string, unknown> | null = null
      if (existsSync(pkgPath)) {
        try {
          existingPkgObj = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
          if (typeof existingPkgObj.name === 'string') rawPkgName = existingPkgObj.name
        } catch {
          existingPkgObj = null
        }
      }
      const slugifyProjectId = (raw: string): string =>
        raw
          .replace(/^@[^/]+\//, '')
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'adopted-app'
      const resolvedProjectId =
        explicitProjectFlag || slugifyProjectId(rawPkgName || basename(targetDir))

      const existingDeps = {
        ...((existingPkgObj?.dependencies as Record<string, string> | undefined) ?? {}),
        ...((existingPkgObj?.devDependencies as Record<string, string> | undefined) ?? {}),
      }
      const hasCoreDep = Boolean(existingDeps['@aisaaskit/core'])
      const hasKitDep = Boolean(existingDeps['@aisaaskit/kit'])

      const tier1Actions: Array<{
        file: string
        action: 'create' | 'update' | 'skip'
        status: 'planned' | 'applied' | 'unchanged'
        detail: string
      }> = []

      const modifiedFiles: string[] = []
      const report = {
        dir: targetDir,
        project_name: basename(targetDir),
        dry_run: ctx.dryRun,
        ...(tier1 ? { tier: 'tier1' as const } : {}),
        detected: {
          framework,
          route_count: routeFiles.length,
          routes: routeFiles,
          server_routes: serverRouteFiles,
          wrangler_config: wranglerFile,
          wrangler_envs: wranglerEnvs,
          tracking_file: trackingFile,
          tracking: {
            define_tracking: hasDefineTracking,
            worker_tracking: hasWorkerTracking,
            same_origin_e: hasSameOriginCollector,
            data_track_attrs: hasDataTrack,
            ga4_detected: hasGa4,
          },
          has_profile_yaml: existsSync(resolve(targetDir, '.aisaas', 'profile.yaml')),
          has_aisaas_config: existsSync(resolve(targetDir, 'aisaas.config.ts')),
          has_lockfile: hadLockfile,
          has_agents_md: existsSync(resolve(targetDir, 'AGENTS.md')),
          has_sdk_deps: hasCoreDep && hasKitDep,
          miniflare_raw_worker_js_tests: {
            detected: Boolean(miniflareRawWorkerWarning),
            worker_js_files: rawWorkerJsFiles,
            miniflare_test_files: miniflareTestFiles,
          },
        },
        gap_count: gaps.length,
        gaps,
        warnings,
        ...(tier1 ? { tier1_actions: tier1Actions } : {}),
        modified_files: modifiedFiles,
      }

      if (tier1) {
        const configPath = resolve(targetDir, 'aisaas.config.ts')
        const profilePath = resolve(targetDir, '.aisaas', 'profile.yaml')

        // 1. aisaas.config.ts (non-invasive scaffold only if missing)
        if (!existsSync(configPath)) {
          const configLines = [
            `// Tier-1 non-invasive AISaaS governance manifest (existing Worker/billing runtimes untouched)`,
            `export default {`,
            `  projectId: ${JSON.stringify(resolvedProjectId)},`,
            `  name: ${JSON.stringify(basename(targetDir))},`,
            `  adoptionTier: 'tier1',`,
            `  framework: ${JSON.stringify(framework)},`,
            ...(wranglerFile ? [`  wranglerConfig: ${JSON.stringify(wranglerFile)},`] : []),
            ...(trackingFile ? [`  trackingFile: ${JSON.stringify(trackingFile)},`] : []),
            `  capabilities: {`,
            `    analytics: ${hasSameOriginCollector || hasWorkerTracking || hasDefineTracking},`,
            `    seo: true,`,
            `  },`,
            `} as const`,
            ``,
          ]
          if (ctx.dryRun) {
            tier1Actions.push({
              file: 'aisaas.config.ts',
              action: 'create',
              status: 'planned',
              detail: `Scaffold Tier-1 aisaas.config.ts for project "${resolvedProjectId}"`,
            })
          } else {
            writeFileSync(configPath, configLines.join('\n'), 'utf8')
            modifiedFiles.push('aisaas.config.ts')
            report.detected.has_aisaas_config = true
            tier1Actions.push({
              file: 'aisaas.config.ts',
              action: 'create',
              status: 'applied',
              detail: `Scaffolded Tier-1 aisaas.config.ts for project "${resolvedProjectId}"`,
            })
          }
        } else {
          tier1Actions.push({
            file: 'aisaas.config.ts',
            action: 'skip',
            status: 'unchanged',
            detail: 'Existing aisaas.config.ts preserved.',
          })
        }

        // 2. .aisaas/profile.yaml (non-invasive scaffold only if missing)
        if (!existsSync(profilePath)) {
          const profileYaml =
            stringifyYaml({
              project_id: resolvedProjectId,
              adoption_tier: 'tier1',
              framework,
              autonomy_level: 'A2',
              funnels: {
                primary: ['page_view', 'tool_used'],
              },
              rollback: {
                auto_on_smoke_fail: true,
              },
            }) + '\n'
          if (ctx.dryRun) {
            tier1Actions.push({
              file: '.aisaas/profile.yaml',
              action: 'create',
              status: 'planned',
              detail: 'Scaffold Tier-1 .aisaas/profile.yaml with A2 autonomy & rollback policy',
            })
          } else {
            mkdirSync(resolve(targetDir, '.aisaas'), { recursive: true })
            writeFileSync(profilePath, profileYaml, 'utf8')
            modifiedFiles.push('.aisaas/profile.yaml')
            report.detected.has_profile_yaml = true
            tier1Actions.push({
              file: '.aisaas/profile.yaml',
              action: 'create',
              status: 'applied',
              detail: 'Scaffolded Tier-1 .aisaas/profile.yaml',
            })
          }
        } else {
          tier1Actions.push({
            file: '.aisaas/profile.yaml',
            action: 'skip',
            status: 'unchanged',
            detail: 'Existing .aisaas/profile.yaml preserved.',
          })
        }

        // 3. package.json: add @aisaaskit/core & @aisaaskit/kit without touching runtime scripts/workers
        if (!hasCoreDep || !hasKitDep) {
          const addedDeps = [
            ...(!hasCoreDep ? ['@aisaaskit/core'] : []),
            ...(!hasKitDep ? ['@aisaaskit/kit'] : []),
          ]
          if (ctx.dryRun) {
            tier1Actions.push({
              file: 'package.json',
              action: existingPkgObj ? 'update' : 'create',
              status: 'planned',
              detail: `Add ${addedDeps.join(', ')} (^${CLI_VERSION}) to package.json dependencies`,
            })
          } else {
            const nextPkg: Record<string, unknown> = existingPkgObj
              ? { ...existingPkgObj }
              : { name: resolvedProjectId, private: true }
            const nextDeps: Record<string, string> = {
              ...((nextPkg.dependencies as Record<string, string> | undefined) ?? {}),
            }
            if (!hasCoreDep) nextDeps['@aisaaskit/core'] = `^${CLI_VERSION}`
            if (!hasKitDep) nextDeps['@aisaaskit/kit'] = `^${CLI_VERSION}`
            nextPkg.dependencies = nextDeps
            writeFileSync(pkgPath, JSON.stringify(nextPkg, null, 2) + '\n', 'utf8')
            modifiedFiles.push('package.json')
            report.detected.has_sdk_deps = true
            tier1Actions.push({
              file: 'package.json',
              action: existingPkgObj ? 'update' : 'create',
              status: 'applied',
              detail: `Added ${addedDeps.join(', ')} (^${CLI_VERSION}) to package.json dependencies`,
            })
          }
        } else {
          tier1Actions.push({
            file: 'package.json',
            action: 'skip',
            status: 'unchanged',
            detail: '@aisaaskit/core and @aisaaskit/kit already declared in package.json.',
          })
        }

        // 4. aisaas.lock (dry-run planned notice; actual write below)
        if (!hadLockfile && ctx.dryRun) {
          tier1Actions.push({
            file: 'aisaas.lock',
            action: 'create',
            status: 'planned',
            detail: `Generate Tier-1 aisaas.lock pinned to @aisaaskit/* ${CLI_VERSION}`,
          })
        } else if (hadLockfile) {
          tier1Actions.push({
            file: 'aisaas.lock',
            action: 'skip',
            status: 'unchanged',
            detail: 'Existing aisaas.lock preserved.',
          })
        }
      }

      if (!ctx.dryRun) {
        const aisaasDir = resolve(targetDir, '.aisaas')
        mkdirSync(aisaasDir, { recursive: true })
        const writeLockFlag = getBooleanFlag(ctx.flags, 'write-lock')
        if (!hadLockfile && (writeLockFlag || tier1 || !ctx.dryRun)) {
          const graph = compileAppGraph(targetDir)
          const lockDigest = createHash('sha256')
            .update(`${CLI_VERSION}:${tier1 ? 'adopted-tier1' : 'adopted'}:${graph.graph_digest}`)
            .digest('hex')
          const lockContent =
            stringifyYaml({
              lock_version: 1,
              cli_version: CLI_VERSION,
              sdk_version: CLI_VERSION,
              cli_api: CLI_API_VERSION,
              template: tier1 ? 'adopted-tier1' : 'adopted',
              ...(tier1 ? { adoption_tier: 'tier1' } : {}),
              project_id: graph.project_id,
              graph_digest: graph.graph_digest,
              integrity: lockDigest,
              plugins: {},
              skills: {},
            }) + '\n'
          writeFileSync(lockPath, lockContent, 'utf8')
          modifiedFiles.push('aisaas.lock')
          report.detected.has_lockfile = true
          if (tier1) {
            tier1Actions.push({
              file: 'aisaas.lock',
              action: 'create',
              status: 'applied',
              detail: `Generated Tier-1 aisaas.lock pinned to ${CLI_VERSION}`,
            })
          }
        }
        const reportFile = resolve(aisaasDir, 'adoption-report.json')
        modifiedFiles.push('.aisaas/adoption-report.json')
        writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8')
      }

      return okResult(APP_ADOPT_SPEC.id, report, {
        verdict: 'passed',
        ...(warnings.length > 0 ? { notices: warnings } : {}),
      })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_INSPECT_SPEC,
    (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const { graph, danglingFunnelEvents } = compileAppGraphWithDiagnostics(dir)
      const resolvedWrangler = resolveWranglerConfigPath(dir)
      const resolvedTracking = resolveTrackingFilePath(dir)
      const jobsReport = inspectProjectJobs(dir)
      const counts: Record<string, number> = {}
      for (const n of graph.nodes) {
        counts[n.kind] = (counts[n.kind] ?? 0) + 1
      }
      return okResult(APP_INSPECT_SPEC.id, {
        dir,
        app_id: ctx.project ?? graph.project_id,
        project_id: graph.project_id,
        commit_sha: graph.commit_sha ?? null,
        wrangler_config: resolvedWrangler?.relative ?? null,
        tracking_file: resolvedTracking?.relative ?? null,
        graph_digest: graph.graph_digest,
        node_count: graph.nodes.length,
        edge_count: graph.edges.length,
        counts,
        dangling_funnel_events: danglingFunnelEvents,
        job_count: jobsReport.job_count,
        jobs: jobsReport.jobs,
      })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_VERIFY_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const wranglerInspect = inspectWranglerEnvironments(dir)
      const targetEnv =
        ctx.env ??
        (wranglerInspect.environments.some((e) => e.env === 'sandbox')
          ? 'sandbox'
          : wranglerInspect.environments.some((e) => e.env === 'production')
            ? 'production'
            : 'sandbox')
      const checks: Array<{ id: string; passed: boolean; message: string; details?: unknown }> = []

      // 1. Required manifests (honoring workerConfig / trackingFile from aisaas.config.ts)
      for (const rf of ['aisaas.config.ts', '.aisaas/profile.yaml']) {
        const ok = existsSync(resolve(dir, rf))
        checks.push({
          id: `manifest.${rf.replace(/[^a-z0-9]+/gi, '_')}`,
          passed: ok,
          message: ok ? `${rf} exists.` : `Missing required file ${rf}.`,
        })
      }

      const resolvedTracking = resolveTrackingFilePath(dir)
      checks.push({
        id: 'manifest.shared_tracking_ts',
        passed: Boolean(resolvedTracking),
        message: resolvedTracking
          ? `${resolvedTracking.relative} exists.`
          : 'Missing required tracking file (checked trackingFile in aisaas.config.ts, shared/tracking.ts, worker/src/analytics.ts, src/analytics.ts, src/tracking.ts).',
        ...(resolvedTracking ? { details: { path: resolvedTracking.relative } } : {}),
      })

      const resolvedWrangler = resolveWranglerConfigPath(dir)
      checks.push({
        id: 'manifest.wrangler_jsonc',
        passed: Boolean(resolvedWrangler),
        message: resolvedWrangler
          ? `${resolvedWrangler.relative} exists.`
          : 'Missing required wrangler config (checked workerConfig in aisaas.config.ts, wrangler.jsonc/json/toml, worker/wrangler.*).',
        ...(resolvedWrangler ? { details: { path: resolvedWrangler.relative } } : {}),
      })

      // 2. AppGraph + tracking funnel consistency
      const { graph, danglingFunnelEvents } = compileAppGraphWithDiagnostics(dir)
      checks.push({
        id: 'graph.funnel_tracking_consistency',
        passed: danglingFunnelEvents.length === 0,
        message:
          danglingFunnelEvents.length === 0
            ? `AppGraph valid (${graph.nodes.length} nodes, ${graph.edges.length} edges, 0 dangling funnel events).`
            : `Dangling funnel event(s) missing from ${resolvedTracking?.relative ?? 'shared/tracking.ts'}: ${danglingFunnelEvents.map((d) => `${d.funnel_id}:${d.event_name}`).join(', ')}.`,
        details: { graph_digest: graph.graph_digest, dangling_funnel_events: danglingFunnelEvents },
      })

      // 2b. Static data-track / trackEvent(...) parity against declared tracking schema & funnel steps
      const strict = getBooleanFlag(ctx.flags, 'strict')
      const trackingParity = auditTrackingEventParity(dir)
      checks.push({
        id: 'tracking.event_parity',
        passed: trackingParity.passed || !strict,
        message: trackingParity.passed
          ? `Static data-track / trackEvent() parity passed (${trackingParity.referenced_events.length} referenced event(s) matched ${trackingParity.declared_events.length} declared event(s)).`
          : `Warning: ${trackingParity.undeclared_events.length} undeclared or misspelled tracking event reference(s)${strict ? ' (blocking under --strict)' : ''}: ${trackingParity.warnings.slice(0, 3).join('; ')}.`,
        details: trackingParity,
      })

      // 3. Env isolation & secret leakage
      const envResult = runEnvCheck(dir, targetEnv)
      checks.push({
        id: 'env.isolation',
        passed: envResult.passed,
        message: envResult.passed
          ? `Environment "${targetEnv}" isolation & secret leakage checks passed.`
          : `Environment "${targetEnv}" check failed (${envResult.findings.length} finding(s)).`,
        details: envResult.findings,
      })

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
      for (const cap of capabilities) {
        const inConfig = hasConfigFile ? configNames.includes(cap.name) : true
        const inProfile = hasProfileFile ? names.includes(cap.name) : true
        const missingBillingAuth = cap.name === 'billing' && !names.includes('auth')
        const installed =
          cap.state === 'installed' && inConfig && inProfile && !missingBillingAuth
        let failMessage = 'Missing implementation, dependency or inconsistent manifests.'
        let hint: string | undefined
        if (!installed) {
          if (cap.state === 'installed' && inConfig && !inProfile) {
            failMessage = `Manifest out of sync: '${cap.name}' is declared in aisaas.config.ts but missing from .aisaas/profile.yaml. Run 'aisaaskit project add ${cap.name}' to sync.`
            hint = `aisaaskit project add ${cap.name}`
          } else if (cap.state === 'installed' && !inConfig && inProfile) {
            failMessage = `Manifest out of sync: '${cap.name}' is in .aisaas/profile.yaml but missing from aisaas.config.ts. Run 'aisaaskit project add ${cap.name}' to sync.`
            hint = `aisaaskit project add ${cap.name}`
          } else if (missingBillingAuth) {
            failMessage = `Capability 'billing' requires 'auth' to be enabled in .aisaas/profile.yaml. Run 'aisaaskit project add auth' first.`
            hint = 'aisaaskit project add auth'
          }
        }
        checks.push({
          id: 'capability.' + cap.name.replace(/-/g, '_'),
          passed: installed,
          message: installed
            ? 'Static installation verified. Provider connectivity not tested.'
            : failMessage,
          details: {
            ...cap,
            in_config: configNames.includes(cap.name),
            in_profile: names.includes(cap.name),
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
            message: 'Read-only configuration probe. Run qa walkthrough --journey to test behavior.',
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

      const passed = checks.every((c) => c.passed)
      const payload = {
        dir,
        project_id: graph.project_id,
        graph_digest: graph.graph_digest,
        passed,
        sdk_version_status: sdkPolicy.report.status,
        sdk_wiring: sdkWiring,
        tracking_parity: trackingParity,
        managed_modules: managedModules,
        capabilities,
        scope:url?'configuration':'static',
        passed_count: checks.filter((c) => c.passed).length,
        failed_count: checks.filter((c) => !c.passed).length,
        checks,
      }

      if (!passed) {
        const isOnlySdkBlocked =
          !sdkPolicy.report.passed && checks.filter((c) => !c.passed).every((c) => c.id === 'sdk.version_policy')
        return gateFailedResult(
          APP_VERIFY_SPEC.id,
          payload,
          isOnlySdkBlocked
            ? `app verify blocked: ${sdkPolicy.report.violations.join('; ')}`
            : `app verify failed (${payload.failed_count} check(s) failed).`,
          isOnlySdkBlocked ? 'SDK_VERSION_BELOW_MIN_REQUIRED' : 'APP_VERIFY_FAILED',
          isOnlySdkBlocked
            ? (sdkPolicy.report.recommended_action ?? 'Run `aisaaskit project upgrade --apply`.')
            : !sdkWiring.passed
              ? 'Import { defineAction } from @aisaaskit/core and wire server/kit.ts & web/src/lib/tracker.ts from active application code.'
              : strict && p1Gaps.length > 0
                ? `Fix the P1 gap(s) in the ejected copy or adopt the kit module: ${Array.from(new Set(p1Gaps.map((g) => `aisaaskit project adopt ${g.module} --dry-run --dir ${dir}`))).join('; ')}`
                : undefined,
        )
      }
      return okResult(APP_VERIFY_SPEC.id, payload, {
        verdict: 'passed',
        notices: Array.from(
          new Set([
            ...sdkPolicy.report.warnings,
            ...sdkWiring.warnings,
            ...trackingParity.warnings,
            ...managedModuleWarnings,
            ...capabilityWarnings,
            ...agentRoutingWarnings,
          ]),
        ),
      })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_GRAPH_EXPORT_SPEC,
    (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const outFlag = getStringFlag(ctx.flags, 'out')
      const noWrite = getBooleanFlag(ctx.flags, 'no-write') || ctx.dryRun
      const outputPath = resolve(dir, outFlag ?? '.aisaas/graph.json')

      const { graph, danglingFunnelEvents } = compileAppGraphWithDiagnostics(dir)
      const modifiedFiles: string[] = []
      const notices: string[] = []
      if (!noWrite) {
        mkdirSync(resolve(outputPath, '..'), { recursive: true })
        if (outputPath === resolve(dir, '.aisaas/graph.json')) {
          const lockUpdated = syncGraphLock(dir, graph.graph_digest)
          if (lockUpdated) {
            modifiedFiles.push('aisaas.lock')
            notices.push(
              'Updated aisaas.lock with the latest graph_digest. Commit aisaas.lock before running `aisaaskit deploy plan` to avoid DIRTY_GIT_HEAD.',
            )
          }
        }
        writeFileSync(outputPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
        const relOut = relative(dir, outputPath).split('\\').join(posix.sep)
        if (relOut && !relOut.startsWith('..')) {
          modifiedFiles.push(relOut)
        }
      }

      return okResult(
        APP_GRAPH_EXPORT_SPEC.id,
        {
          output_path: noWrite ? null : outputPath,
          dry_run: noWrite,
          modified_files: modifiedFiles,
          dangling_funnel_events: danglingFunnelEvents,
          graph,
        },
        notices.length > 0 ? { notices } : undefined,
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_GRAPH_QUERY_SPEC,
    (ctx) => {
      const nodeId = ctx.positionals[0] ?? getStringFlag(ctx.flags, 'node-id')
      if (!nodeId) {
        throw new CliExecutionError({
          code: 'MISSING_NODE_ID',
          category: 'args',
          reason: 'app graph query requires <node_id>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const graphFlag = getStringFlag(ctx.flags, 'graph')
      const freshFlag = getBooleanFlag(ctx.flags, 'fresh')
      const defaultGraphPath = resolve(dir, '.aisaas', 'graph.json')

      let graph: AppGraph
      let stale = false
      const notices: string[] = []
      if (graphFlag) {
        graph = loadGraphInput(resolve(ctx.cwd, graphFlag), ctx.cwd)
      } else if (freshFlag || !existsSync(defaultGraphPath)) {
        graph = compileAppGraph(dir)
      } else {
        graph = loadGraphInput(defaultGraphPath, ctx.cwd)
        const liveGraph = compileAppGraph(dir)
        if (liveGraph.graph_digest !== graph.graph_digest) {
          stale = true
          notices.push(
            `Stale .aisaas/graph.json detected (cached=${graph.graph_digest.slice(0, 10)}, live=${liveGraph.graph_digest.slice(0, 10)}). Run \`aisaaskit project graph export\` or pass --fresh.`,
          )
        }
      }

      const result = queryAppGraph(graph, nodeId)
      if (!result) {
        throw new CliExecutionError({
          code: 'GRAPH_NODE_NOT_FOUND',
          category: 'args',
          reason: `Node "${nodeId}" not found in AppGraph (${graph.nodes.length} nodes).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      return okResult(APP_GRAPH_QUERY_SPEC.id, { ...result, stale }, { notices })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_GRAPH_PUSH_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env ?? 'production'
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: 'app graph push requires --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = parsedEnv.data
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const appFlag = getStringFlag(ctx.flags, 'project')?.trim() || ctx.project
      const linkedApps = loadAppLinksState().apps
      const projectOverride =
        appFlag && (Boolean(linkedApps?.[appFlag]) || appFlag !== basename(dir))
          ? appFlag
          : undefined
      const urlOverride = getStringFlag(ctx.flags, 'url')
      const tokenOverride = getStringFlag(ctx.flags, 'token')

      const compiled = compileAppGraph(dir)
      const graph: AppGraph = projectOverride
        ? AppGraphSchema.parse({ ...compiled, project_id: projectOverride })
        : compiled

      if (ctx.dryRun) {
        return okResult(
          APP_GRAPH_PUSH_SPEC.id,
          {
            dry_run: true,
            pushed: false,
            project_id: graph.project_id,
            env,
            graph_digest: graph.graph_digest,
            commit_sha: graph.commit_sha ?? null,
            node_count: graph.nodes.length,
            edge_count: graph.edges.length,
          },
          { verdict: 'passed', notices: ['Dry-run preview: graph not uploaded to AISaaS Console.'] },
        )
      }

      const pushRes = await pushAppGraphToDashboard(graph, env, {
        url: urlOverride,
        token: tokenOverride,
        projectDir: dir,
      })
      if (!pushRes.ok) {
        if (pushRes.code === AUTH_REQUIRED_CODE) {
          throw authRequiredError({ env, legacyCode: 'GRAPH_PUSH_FAILED', missing: ['url'] })
        }
        if (pushRes.status === 401 || pushRes.status === 403) {
          throw createConsoleAuthHttpError({
            status: pushRes.status,
            env,
            endpoint: projectApiPath(graph.project_id, env, '/graphs'),
            body: pushRes.error,
          })
        }
        throw new CliExecutionError({
          code: pushRes.code ?? 'GRAPH_PUSH_FAILED',
          category: 'remote',
          reason: `Failed to push AppGraph for "${graph.project_id}" (${env}): ${pushRes.error ?? `HTTP ${pushRes.status}`}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: pushRes.retryable ?? pushRes.status >= 500,
          data: {
            project_id: graph.project_id,
            env,
            status: pushRes.status,
            attempts: pushRes.attempts ?? 1,
            graph_digest: graph.graph_digest,
          },
        })
      }

      let snapshotPath: string | null = null
      if (existsSync(resolve(dir, '.aisaas'))) {
        const stateDir = resolve(dir, '.aisaas', 'state')
        mkdirSync(stateDir, { recursive: true })
        const lastPushPath = resolve(stateDir, 'graph-last-push.json')
        writeFileSync(lastPushPath, JSON.stringify(graph, null, 2) + '\n', 'utf8')
        snapshotPath = relative(dir, lastPushPath).split('\\').join('/')
      }

      await tryReportProjectSdkHeartbeat({
        dir,
        projectId: graph.project_id,
        env,
        source: 'graph_push',
        dryRun: ctx.dryRun,
        url: urlOverride,
        token: tokenOverride,
      })

      return okResult(
        APP_GRAPH_PUSH_SPEC.id,
        {
          dry_run: false,
          pushed: true,
          project_id: graph.project_id,
          env,
          graph_id: pushRes.graph_id ?? null,
          graph_digest: graph.graph_digest,
          commit_sha: graph.commit_sha ?? null,
          snapshot_path: snapshotPath,
          node_count: graph.nodes.length,
          edge_count: graph.edges.length,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_GRAPH_DIFF_SPEC,
    (ctx) => {
      const projectDir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const baseArg =
        ctx.positionals[0] ?? getStringFlag(ctx.flags, 'from') ?? getStringFlag(ctx.flags, 'base')
      const headArg =
        ctx.positionals[1] ?? getStringFlag(ctx.flags, 'to') ?? getStringFlag(ctx.flags, 'head')

      let baseGraph: AppGraph
      let headGraph: AppGraph
      let diffMode: 'explicit' | 'baseline_vs_current' | 'auto_baseline_vs_current'
      let baselineSource: string
      let headSource: string

      if (baseArg && headArg) {
        baseGraph = loadGraphInput(baseArg, ctx.cwd)
        headGraph = loadGraphInput(headArg, ctx.cwd)
        diffMode = 'explicit'
        baselineSource = baseArg
        headSource = headArg
      } else if (baseArg && !headArg) {
        baseGraph = loadGraphInput(baseArg, ctx.cwd)
        headGraph = compileAppGraph(projectDir)
        diffMode = 'baseline_vs_current'
        baselineSource = baseArg
        headSource = projectDir
      } else {
        const baseline = resolveBaselineGraphSnapshot(projectDir)
        if (!baseline) {
          throw new CliExecutionError({
            code: 'MISSING_BASELINE_GRAPH',
            category: 'args',
            reason:
              'No baseline AppGraph snapshot found in .aisaas/state/graphs/, .aisaas/app-graph.json, .aisaas/state/graph-last-push.json, or .aisaas/graph.json.',
            exitCode: EXIT_CODES.INVALID_ARGS,
            hint: 'Run `aisaaskit project graph export --out .aisaas/app-graph.json` first, or pass two graph files.',
          })
        }
        baseGraph = baseline.graph
        headGraph = headArg ? loadGraphInput(headArg, ctx.cwd) : compileAppGraph(projectDir)
        diffMode = 'auto_baseline_vs_current'
        baselineSource = baseline.source
        headSource = headArg ?? projectDir
      }

      const diff = diffAppGraphs(baseGraph, headGraph)
      const enriched = {
        ...diff,
        diff_mode: diffMode,
        baseline_source: baselineSource,
        head_source: headSource,
      }

      if (diff.has_breaking) {
        return gateFailedResult(
          APP_GRAPH_DIFF_SPEC.id,
          enriched,
          `Detected ${diff.findings.filter((f) => f.severity === 'breaking').length} breaking AppGraph change(s).`,
          'GRAPH_BREAKING_CHANGE',
          'Restore removed funnel-referenced tracking events / tables / entitlements or update the contract explicitly.',
        )
      }

      return okResult(APP_GRAPH_DIFF_SPEC.id, enriched, { verdict: 'passed' })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_ADD_SPEC,
    (ctx) => {
      const capRaw = getStringFlag(ctx.flags, 'capability') ?? ctx.positionals[0]
      if (!capRaw) {
        throw new CliExecutionError({
          code: 'MISSING_CAPABILITY',
          category: 'args',
          reason: `app add requires a capability (${[...APP_CAPABILITIES, 'extractor'].join(' | ')}).`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project add billing --dir ./my-app --json or aisaaskit project add extractor --modules video,comments,web --json',
        })
      }

      const normalizedCap = capRaw.trim().toLowerCase()
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const withSandbox = getBooleanFlag(ctx.flags, 'with-sandbox')
      const sandboxProviderRaw = getStringFlag(ctx.flags, 'sandbox-provider')?.trim().toLowerCase()
      const updateUi = getBooleanFlag(ctx.flags, 'update-ui')

      if (sandboxProviderRaw && normalizedCap !== 'agent') {
        throw new CliExecutionError({
          code: 'INVALID_CAPABILITY_FLAG',
          category: 'args',
          reason: `--sandbox-provider is only supported when adding the "agent" capability (got "${capRaw}").`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project add agent --with-sandbox --sandbox-provider e2b --dir ./my-app --json',
        })
      }

      if (
        sandboxProviderRaw &&
        sandboxProviderRaw !== 'auto' &&
        sandboxProviderRaw !== 'e2b' &&
        sandboxProviderRaw !== 'cloudflare' &&
        sandboxProviderRaw !== 'http'
      ) {
        throw new CliExecutionError({
          code: 'INVALID_SANDBOX_PROVIDER',
          category: 'args',
          reason: `Invalid --sandbox-provider "${sandboxProviderRaw}". Expected one of: auto, e2b, cloudflare, http.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (withSandbox && normalizedCap !== 'agent') {
        throw new CliExecutionError({
          code: 'INVALID_CAPABILITY_FLAG',
          category: 'args',
          reason: `--with-sandbox is only supported when adding the "agent" capability (got "${capRaw}").`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project add agent --with-sandbox --dir ./my-app --json',
        })
      }

      if (updateUi && normalizedCap !== 'agent') {
        throw new CliExecutionError({
          code: 'INVALID_CAPABILITY_FLAG',
          category: 'args',
          reason: `--update-ui is only supported when updating the "agent" capability (got "${capRaw}").`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project add agent --update-ui --dir ./my-app --json',
        })
      }

      if (normalizedCap === 'agent') {
        const force = getBooleanFlag(ctx.flags, 'force')
        const sandboxProvider = sandboxProviderRaw as
          | 'auto'
          | 'e2b'
          | 'cloudflare'
          | 'http'
          | undefined
        const result = addAgentCapability(dir, {
          withSandbox: withSandbox || Boolean(sandboxProvider),
          ...(sandboxProvider ? { sandboxProvider } : {}),
          updateUi,
          dryRun: ctx.dryRun,
          force,
        })
        return okResult(
          APP_ADD_SPEC.id,
          {
            ...result,
            runtime_verified: false,
          },
          {
            verdict: ctx.dryRun
              ? result.already_enabled
                ? 'passed'
                : 'inconclusive'
              : result.state === 'installed'
                ? 'passed'
                : 'inconclusive',
            notices: result.notices,
          },
        )
      }

      if (normalizedCap === 'credits') {
        const force = getBooleanFlag(ctx.flags, 'force')
        const result = addCreditsCapability(dir, { dryRun: ctx.dryRun, force })
        return okResult(
          APP_ADD_SPEC.id,
          {
            ...result,
            runtime_verified: false,
          },
          {
            verdict: ctx.dryRun
              ? result.already_enabled
                ? 'passed'
                : 'inconclusive'
              : result.state === 'installed'
                ? 'passed'
                : 'inconclusive',
            notices: result.notices,
          },
        )
      }

      if (normalizedCap === 'email') {
        const force = getBooleanFlag(ctx.flags, 'force')
        const result = addEmailCapability(dir, { dryRun: ctx.dryRun, force })
        return okResult(
          APP_ADD_SPEC.id,
          {
            ...result,
            runtime_verified: false,
          },
          {
            verdict: ctx.dryRun
              ? result.already_enabled
                ? 'passed'
                : 'inconclusive'
              : result.state === 'installed'
                ? 'passed'
                : 'inconclusive',
            notices: result.notices,
          },
        )
      }

      if (normalizedCap === 'mcp-server' || normalizedCap === 'mcp_server') {
        const force = getBooleanFlag(ctx.flags, 'force')
        const withUserKeys = getBooleanFlag(ctx.flags, 'with-user-keys')
        const result = addMcpServerCapability(dir, { dryRun: ctx.dryRun, force, withUserKeys })
        return okResult(
          APP_ADD_SPEC.id,
          {
            ...result,
            runtime_verified: false,
          },
          {
            verdict: ctx.dryRun
              ? result.already_enabled
                ? 'passed'
                : 'inconclusive'
              : result.state === 'installed'
                ? 'passed'
                : 'inconclusive',
            notices: result.notices,
          },
        )
      }

      if (
        normalizedCap === 'extension' ||
        normalizedCap === 'chrome-extension' ||
        normalizedCap === 'chrome_extension'
      ) {
        const force = getBooleanFlag(ctx.flags, 'force')
        const result = addExtensionCapability(dir, { dryRun: ctx.dryRun, force })
        const extDirCandidate = resolve(dir, 'extension')
        const archiveCheck =
          !ctx.dryRun && existsSync(extDirCandidate)
            ? verifyExtensionArchiveRoot(extDirCandidate)
            : null
        return okResult(
          APP_ADD_SPEC.id,
          {
            ...result,
            ...(archiveCheck ? { archive_root_check: archiveCheck } : {}),
            runtime_verified: false,
          },
          {
            verdict: ctx.dryRun
              ? result.already_enabled
                ? 'passed'
                : 'inconclusive'
              : result.state === 'installed'
                ? 'passed'
                : 'inconclusive',
            notices: result.notices,
          },
        )
      }

      if (EXTRACTOR_CAPABILITY_ALIASES.has(normalizedCap)) {
        const force = getBooleanFlag(ctx.flags, 'force')
        const modules = parseExtractorModules(getStringFlag(ctx.flags, 'modules'))
        const result = addExtractorCapability(dir, { modules, dryRun: ctx.dryRun, force })
        return okResult(
          APP_ADD_SPEC.id,
          {
            ...result,
            runtime_verified: false,
          },
          {
            verdict: ctx.dryRun ? 'inconclusive' : 'passed',
            notices: result.notices,
          },
        )
      }

      if (!APP_CAPABILITIES.includes(capRaw as AppCapability)) {
        throw new CliExecutionError({
          code: 'INVALID_CAPABILITY',
          category: 'args',
          reason: `Unknown capability "${capRaw}". Expected one of: ${[...APP_CAPABILITIES, 'extractor', 'extractors', 'media'].join(', ')}.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const capability = capRaw as AppCapability
      const configPath = resolve(dir, 'aisaas.config.ts')
      const profilePath = resolve(dir, '.aisaas', 'profile.yaml')

      if (!existsSync(configPath) && !existsSync(profilePath)) {
        throw new CliExecutionError({
          code: 'PROJECT_NOT_INITIALIZED',
          category: 'args',
          reason: `Neither aisaas.config.ts nor .aisaas/profile.yaml found in "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run `aisaaskit project init <name>` first or pass --dir pointing to an AISaaS project.',
        })
      }

      const modifiedFiles: string[] = []
      const requested: AppCapability[] = capability === 'billing' ? ['auth', 'billing'] : [capability]
      const capabilitiesSet = new Set<string>()
      let configAlready = false
      let profileAlready = false

      if (existsSync(configPath)) {
        const orig = readFileSync(configPath, 'utf8')
        let updated=updateConfigCapabilities(orig,requested[0]!)
        for(const dependency of requested.slice(1))updated=updateConfigCapabilities(updated.next,dependency)
        updated.alreadyPresent=updated.next===orig
        for (const c of updated.capabilities) capabilitiesSet.add(c)
        configAlready = updated.alreadyPresent
        if (!updated.alreadyPresent) {
          if (!ctx.dryRun) {
            writeFileSync(configPath, updated.next, 'utf8')
          }
          modifiedFiles.push('aisaas.config.ts')
        }
      }

      if (existsSync(profilePath)) {
        const profile = parseYaml(readFileSync(profilePath, 'utf8'))
        const existingCaps = Array.isArray(profile.capabilities)
          ? profile.capabilities.map(String)
          : []
        profileAlready = requested.every(c=>existingCaps.includes(c))
        const nextCaps = Array.from(new Set([...existingCaps,...requested]))
        for (const c of nextCaps) capabilitiesSet.add(c)
        if (!profileAlready) {
          profile.capabilities = nextCaps
          if (!ctx.dryRun) {
            writeFileSync(profilePath, stringifyYaml(profile) + '\n', 'utf8')
          }
          modifiedFiles.push('.aisaas/profile.yaml')
        }
      }

      if (capability === 'ml') {
        for (const f of scaffoldMlWorkspace(dir, ctx.dryRun)) {
          if (!modifiedFiles.includes(f)) modifiedFiles.push(f)
        }
      }

      const billingModelRaw = getStringFlag(ctx.flags, 'model')?.trim().toLowerCase()
      if (billingModelRaw && capability !== 'billing') {
        throw new CliExecutionError({
          code: 'INVALID_CAPABILITY_FLAG',
          category: 'args',
          reason: `--model is only supported when adding the "billing" capability (got "${capRaw}").`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project add billing --model plan-a-credits --dir ./my-app --json',
        })
      }
      if (billingModelRaw && billingModelRaw !== 'plan-a-credits' && billingModelRaw !== 'classic') {
        throw new CliExecutionError({
          code: 'INVALID_BILLING_MODEL',
          category: 'args',
          reason: `Invalid --model "${billingModelRaw}". Expected one of: plan-a-credits, classic.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      let creditsScaffold: ReturnType<typeof addCreditsCapability> | null = null
      const extraNextSteps: string[] = []
      if (capability === 'billing' && billingModelRaw === 'plan-a-credits') {
        const force = getBooleanFlag(ctx.flags, 'force')
        creditsScaffold = addCreditsCapability(dir, { dryRun: ctx.dryRun, force })
        for (const f of creditsScaffold.files_written) {
          if (!modifiedFiles.includes(f)) modifiedFiles.push(f)
        }
        capabilitiesSet.add('credits')
        extraNextSteps.push(
          'Wire `createProjectCreditsHooks()` into `registerCommerce(app, { hooks })`, expose `GET /api/credits` and `POST /api/credits/checkout` (return 405 on GET), and render the Credits balance panel in `/account`.',
        )
      }

      const installation = capabilityReport(dir, capability)
      const alreadyEnabled =
        modifiedFiles.length === 0 &&
        (existsSync(configPath) ? configAlready : true) &&
        (existsSync(profilePath) ? profileAlready : true)

      const capabilityEnvMap: Partial<Record<AppCapability, string[]>> = {
        auth: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
        billing: [
          'PADDLE_ENV',
          'PADDLE_API_KEY',
          'PADDLE_WEBHOOK_SECRET',
          'PADDLE_PRICE_ID',
          'PADDLE_CLIENT_TOKEN',
        ],
      }
      const capabilityScaffoldCandidates: Partial<Record<AppCapability, string[]>> = {
        auth: [
          'server/commerce.ts',
          'server/workspace.ts',
          'database/migrations/0002_accounts.sql',
          'web/src/pages/LoginPage.tsx',
          'web/src/pages/login.astro',
        ],
        billing: [
          'server/commerce.ts',
          'server/workspace.ts',
          'database/migrations/0003_commerce.sql',
        ],
      }
      const requiredEnvVars = capabilityEnvMap[capability]
      const scaffoldCandidates = capabilityScaffoldCandidates[capability]
      const alreadyScaffoldedFiles = scaffoldCandidates
        ? scaffoldCandidates.filter((f) => existsSync(resolve(dir, f)))
        : undefined

      const verdict = ctx.dryRun
        ? installation.missing.length === 0
          ? 'passed'
          : 'inconclusive'
        : installation.state === 'installed'
          ? 'passed'
          : 'inconclusive'

      return okResult(
        APP_ADD_SPEC.id,
        {
          dir,
          capability,
          ...(billingModelRaw ? { model: billingModelRaw } : {}),
          ...(creditsScaffold
            ? {
                credits_scaffold: {
                  migration_file: creditsScaffold.migration_file,
                  files_written: creditsScaffold.files_written,
                  state: creditsScaffold.state,
                },
              }
            : {}),
          ...(extraNextSteps.length > 0 ? { next_steps: extraNextSteps } : {}),
          dry_run: ctx.dryRun,
          already_enabled: alreadyEnabled,
          ...installation,
          ...(ctx.dryRun && !alreadyEnabled ? { state: 'planned' } : {}),
          ...(requiredEnvVars ? { required_env_vars: requiredEnvVars } : {}),
          ...(alreadyScaffoldedFiles ? { already_scaffolded_files: alreadyScaffoldedFiles } : {}),
          runtime_verified: false,
          capabilities: Array.from(capabilitiesSet),
          modified_files: modifiedFiles,
        },
        { verdict },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_DEV_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const useWrangler = getBooleanFlag(ctx.flags, 'wrangler')
      const wranglerConfig = resolveWranglerConfigPath(dir)
      const pkgPath = resolve(dir, 'package.json')
      let pkg: { name?: string; packageManager?: string; scripts?: Record<string, string> } = {}
      if (existsSync(pkgPath)) {
        try {
          pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
        } catch (err) {
          throw new CliExecutionError({
            code: 'INVALID_PACKAGE_JSON',
            category: 'args',
            reason: `Failed to parse package.json: ${(err as Error).message}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      } else if (!useWrangler) {
        throw new CliExecutionError({
          code: 'PACKAGE_JSON_NOT_FOUND',
          category: 'args',
          reason: `package.json not found in "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (useWrangler && !wranglerConfig) {
        throw new CliExecutionError({
          code: 'WRANGLER_CONFIG_NOT_FOUND',
          category: 'args',
          reason: `No wrangler config found in "${dir}" for --wrangler mode.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const devScript = pkg.scripts?.dev
      if (!useWrangler && !devScript) {
        throw new CliExecutionError({
          code: 'MISSING_DEV_SCRIPT',
          category: 'args',
          reason: `package.json in "${dir}" does not define a "dev" script.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const pm = detectPackageManager(dir, pkg)
      const host = getStringFlag(ctx.flags, 'host') ?? '127.0.0.1'
      const port = inferDevPort(
        dir,
        useWrangler ? 'wrangler dev' : (devScript ?? ''),
        getStringFlag(ctx.flags, 'port'),
      )
      const rootWranglerDefaults = new Set([
        resolve(dir, 'wrangler.jsonc'),
        resolve(dir, 'wrangler.json'),
        resolve(dir, 'wrangler.toml'),
      ])
      const wranglerArgs = [
        'wrangler',
        'dev',
        '--local',
        '--port',
        String(port),
        '--ip',
        host,
        '--inspector-port',
        '0',
      ]
      if (useWrangler && wranglerConfig && !rootWranglerDefaults.has(wranglerConfig.absolute)) {
        wranglerArgs.push('--config', wranglerConfig.absolute)
      }
      const command = useWrangler ? ['npx', ...wranglerArgs] : [pm, 'run', 'dev']
      const scriptName = useWrangler ? 'wrangler' : 'dev'
      const scriptCommand = useWrangler ? command.join(' ') : (devScript ?? '')

      if (ctx.dryRun || ctx.nonInteractive) {
        return okResult(APP_DEV_SPEC.id, {
          dir,
          package_name: pkg.name ?? basename(dir),
          package_manager: pm,
          script_name: scriptName,
          script_command: scriptCommand,
          command,
          wrangler: useWrangler,
          host,
          port,
          url: `http://${host}:${port}`,
          dry_run: ctx.dryRun,
          non_interactive: ctx.nonInteractive,
          spawned: false,
        })
      }

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PORT: String(port),
        HOST: host,
      }
      delete childEnv.CLOUDFLARE_API_TOKEN

      const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
        const [bin, ...spawnArgs] = command
        const child = spawn(bin, spawnArgs, {
          cwd: dir,
          stdio: 'inherit',
          env: childEnv,
        })
        child.on('error', rejectExit)
        child.on('close', (code) => resolveExit(code ?? 0))
      })

      if (exitCode !== 0) {
        throw new CliExecutionError({
          code: 'DEV_SERVER_EXITED',
          category: 'execution',
          reason: `Dev server exited with code ${exitCode}.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }

      return okResult(APP_DEV_SPEC.id, {
        dir,
        package_name: pkg.name ?? basename(dir),
        package_manager: pm,
        script_name: scriptName,
        script_command: scriptCommand,
        command,
        wrangler: useWrangler,
        host,
        port,
        url: `http://${host}:${port}`,
        dry_run: false,
        non_interactive: false,
        spawned: true,
        exit_code: exitCode,
      })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_BUILD_SPEC,
    (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const pkgPath = resolve(dir, 'package.json')
      if (!existsSync(pkgPath)) {
        throw new CliExecutionError({
          code: 'PACKAGE_JSON_NOT_FOUND',
          category: 'args',
          reason: `package.json not found in "${dir}".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      let pkg: { name?: string; packageManager?: string; scripts?: Record<string, string> }
      try {
        pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
      } catch (err) {
        throw new CliExecutionError({
          code: 'INVALID_PACKAGE_JSON',
          category: 'args',
          reason: `Failed to parse package.json: ${(err as Error).message}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const buildScript = pkg.scripts?.build
      if (!buildScript) {
        throw new CliExecutionError({
          code: 'MISSING_BUILD_SCRIPT',
          category: 'args',
          reason: `package.json in "${dir}" does not define a "build" script.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const pm = detectPackageManager(dir, pkg)
      const command = [pm, 'run', 'build']

      if (ctx.dryRun) {
        return okResult(APP_BUILD_SPEC.id, {
          dir,
          dry_run: true,
          built: false,
          package_manager: pm,
          script_command: buildScript,
          command,
          dist: summarizeDistArtifacts(dir),
        })
      }

      const started = Date.now()
      const proc = spawnSync(pm, ['run', 'build'], {
        cwd: dir,
        encoding: 'utf8',
        env: process.env,
        timeout: 300_000,
      })
      const durationMs = Date.now() - started

      if (proc.error || proc.status !== 0) {
        const stderrSnippet = (proc.stderr ?? proc.error?.message ?? '').trim().slice(-2000)
        throw new CliExecutionError({
          code: 'APP_BUILD_FAILED',
          category: 'execution',
          reason: `Project build failed (exit ${proc.status ?? 1}): ${stderrSnippet || 'build command exited non-zero'}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          data: {
            dir,
            command,
            exit_status: proc.status ?? 1,
            duration_ms: durationMs,
            stderr: stderrSnippet,
          },
        })
      }

      const dist = summarizeDistArtifacts(dir)
      return okResult(
        APP_BUILD_SPEC.id,
        {
          dir,
          dry_run: false,
          built: true,
          package_manager: pm,
          script_command: buildScript,
          command,
          duration_ms: durationMs,
          dist,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    APP_UPGRADE_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const target = getStringFlag(ctx.flags, 'target')
      const policyPath = getStringFlag(ctx.flags, 'policy')
      const apply = getBooleanFlag(ctx.flags, 'apply')
      const shouldInstall = getBooleanFlag(ctx.flags, 'install')
      const shouldReport = getBooleanFlag(ctx.flags, 'report')
      const dryRun = ctx.dryRun || !apply

      let plan
      try {
        plan = runAppUpgrade(dir, {
          targetVersion: target,
          policyPath,
          apply,
          dryRun,
        })
      } catch (err) {
        throw new CliExecutionError({
          code: 'APP_UPGRADE_INVALID_POLICY',
          category: 'args',
          reason: err instanceof Error ? err.message : String(err),
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (dryRun) {
        plan = {
          ...plan,
          after: simulateDryRunUpgradeAfter(dir, plan, policyPath),
        }
      }

      const migrationDrift = auditTemplateMigrationDrift(dir)
      const managedModulesReport = detectManagedModules(dir)
      const ejectedModules = managedModulesReport.modules
        .filter((m) => m.status === 'ejected')
        .map((m) => ({
          module: m.module,
          files: m.evidence.implementation_files.map((f) => f.file),
          loc: m.loc,
          customized: Boolean(m.customized),
          missing_fixes: m.missing_fixes,
          message: describeEjectedModule(m),
          adopt_hint: m.adopt_hint ?? '',
        }))
      const deprecatedDashboardAudit = inspectDeprecatedDashboardServiceBindings(dir)
      let wranglerPatched = false
      if (plan.applied && deprecatedDashboardAudit.configPath && deprecatedDashboardAudit.bindings.length > 0) {
        const rawWrangler = readFileSync(deprecatedDashboardAudit.configPath, 'utf8')
        const patchResult = patchDeprecatedDashboardServiceBinding(
          rawWrangler,
          deprecatedDashboardAudit.configPath,
        )
        if (patchResult.patched) {
          writeFileSync(deprecatedDashboardAudit.configPath, patchResult.content, 'utf8')
          wranglerPatched = true
        }
      }

      const wranglerChanges = deprecatedDashboardAudit.bindings.map((b) => ({
        file: b.file,
        scope: b.scope,
        env: b.env,
        binding: b.binding,
        kind: 'deprecated_dashboard_service_binding' as const,
        from: b.from,
        to: b.to,
        applied: wranglerPatched,
      }))

      const hasMigrationDrift =
        migrationDrift.missing_template_migrations.length > 0 ||
        migrationDrift.missing_template_schema_objects.tables.length > 0 ||
        migrationDrift.missing_template_schema_objects.indexes.length > 0 ||
        migrationDrift.changed_template_schema_objects.changed_tables.length > 0 ||
        migrationDrift.changed_template_schema_objects.changed_indexes.length > 0 ||
        migrationDrift.missing_unique_constraints.length > 0

      const templateDrift = {
        deprecated_dashboard_service_bindings: deprecatedDashboardAudit.bindings.map((b) => ({
          ...b,
          resolved: wranglerPatched,
        })),
        has_wrangler_drift: !wranglerPatched && deprecatedDashboardAudit.bindings.length > 0,
        has_migration_drift: hasMigrationDrift,
      }

      const migrationDriftFields = {
        schema_check_mode: migrationDrift.schema_check_mode,
        missing_template_migrations: migrationDrift.missing_template_migrations,
        satisfied_by_custom_migrations: migrationDrift.satisfied_by_custom_migrations,
        customized_starter_tables: migrationDrift.customized_starter_tables,
        ignored_template_tables: migrationDrift.ignored_template_tables,
        missing_template_schema_objects: migrationDrift.missing_template_schema_objects,
        changed_template_schema_objects: migrationDrift.changed_template_schema_objects,
        missing_unique_constraints: migrationDrift.missing_unique_constraints,
        drifted_template_migrations: migrationDrift.drifted_template_migrations,
        wrangler_changes: wranglerChanges,
        template_drift: templateDrift,
        managed_modules: managedModulesReport.summary,
        ejected_modules: ejectedModules,
      }

      let installed = false
      let installCommand: string | null = null
      let installRequired = false
      const hasNodeModules = existsSync(resolve(dir, 'node_modules'))
      if (plan.applied && (shouldInstall || hasNodeModules)) {
        const usePnpm = existsSync(resolve(dir, 'pnpm-lock.yaml'))
        const pmCmd = usePnpm ? 'pnpm' : 'npm'
        const pmArgs = usePnpm ? ['install', '--no-frozen-lockfile'] : ['install', '--no-audit', '--no-fund']
        installCommand = `${pmCmd} ${pmArgs.join(' ')}`
        if (shouldInstall) {
          const res = spawnSync(pmCmd, pmArgs, {
            cwd: dir,
            encoding: 'utf8',
            stdio: 'pipe',
            timeout: 300_000,
          })
          if (!res.error && res.status === 0) {
            installed = true
            const refreshedPlan = runAppUpgrade(dir, {
              targetVersion: target,
              policyPath,
              apply: false,
              dryRun: true,
            })
            plan = { ...plan, after: refreshedPlan.after }
          } else {
            const installExitCode = typeof res.status === 'number' ? res.status : 1
            const rawStderr = (
              res.stderr && res.stderr.trim().length > 0
                ? res.stderr
                : (res.error?.message ?? '')
            ).trim()
            const rawStdout = (res.stdout ?? '').trim()
            const installStderrTail = rawStderr.slice(-1200)
            const installStdoutTail = rawStdout.slice(-600)
            const summarySource =
              installStderrTail ||
              installStdoutTail ||
              res.error?.message ||
              'package manager install exited non-zero'
            const tailLines = summarySource
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(-4)
            const joinedTail = tailLines.join(' | ')
            const reasonSummary = joinedTail.length > 400 ? joinedTail.slice(-400) : joinedTail
            throw new CliExecutionError({
              code: 'UPGRADE_INSTALL_FAILED',
              category: 'execution',
              reason: `SDK upgrade install failed (${installCommand}, exit ${installExitCode}): ${reasonSummary}`,
              exitCode: EXIT_CODES.EXECUTION_FAILED,
              retryable: true,
              hint: `package.json and aisaas.lock were updated, but '${installCommand}' failed. Check registry availability or version constraints and re-run '${installCommand}'.`,
              data: {
                ...plan,
                ...migrationDriftFields,
                dry_run: false,
                applied: plan.applied,
                installed: false,
                install_required: true,
                install_command: installCommand,
                install_exit_code: installExitCode,
                install_stderr_tail: installStderrTail,
                install_stdout_tail: installStdoutTail,
                ...(res.error ? { install_error: res.error.message } : {}),
              },
            })
          }
        } else {
          installRequired =
            plan.after.status === 'warn_recommended' ||
            plan.package_changes.some((c) => c.action === 'update' || c.action === 'add')
        }
      }

      const notices: string[] = []
      if (!plan.applied && !shouldReport) {
        notices.push('Preview only (pass --apply to update package.json and aisaas.lock).')
      }
      if (plan.applied && installRequired && installCommand) {
        notices.push(
          `package.json & aisaas.lock updated; run '${installCommand}' (or re-run with --apply --install) to refresh node_modules.`,
        )
      }
      if (migrationDriftFields.missing_template_migrations.length > 0) {
        notices.push(
          `Missing template migration(s): ${migrationDriftFields.missing_template_migrations.join(', ')}`,
        )
      }
      const schemaDriftParts: string[] = []
      if (migrationDriftFields.missing_template_schema_objects.tables.length > 0) {
        schemaDriftParts.push(
          `missing table(s): ${migrationDriftFields.missing_template_schema_objects.tables.join(', ')}`,
        )
      }
      if (migrationDriftFields.missing_template_schema_objects.indexes.length > 0) {
        schemaDriftParts.push(
          `missing index(es): ${migrationDriftFields.missing_template_schema_objects.indexes.join(', ')}`,
        )
      }
      if (migrationDriftFields.changed_template_schema_objects.changed_tables.length > 0) {
        const tableSummaries = migrationDriftFields.changed_template_schema_objects.changed_tables.map(
          (t) => `${t.table} (missing column(s): ${t.missing_columns.join(', ')})`,
        )
        schemaDriftParts.push(`changed table(s): ${tableSummaries.join(', ')}`)
      }
      if (migrationDriftFields.changed_template_schema_objects.changed_indexes.length > 0) {
        const idxSummaries = migrationDriftFields.changed_template_schema_objects.changed_indexes.map(
          (idx) => {
            const actualDesc = idx.actual_table
              ? `${idx.actual_table}(${idx.actual_columns.join(', ')})`
              : 'unparsed'
            return `${idx.index} (expected ${idx.expected_table}(${idx.expected_columns.join(', ')}), actual ${actualDesc})`
          },
        )
        schemaDriftParts.push(`changed index(es): ${idxSummaries.join(', ')}`)
      }
      if (migrationDriftFields.missing_unique_constraints.length > 0) {
        const uqSummaries = migrationDriftFields.missing_unique_constraints.map(
          (u) =>
            `${u.table}(${u.column}) lacks PRIMARY KEY/UNIQUE constraint (add: ${u.recommended_sql})`,
        )
        schemaDriftParts.push(`missing unique constraint(s): ${uqSummaries.join('; ')}`)
      }
      if (schemaDriftParts.length > 0) {
        const driftedHint =
          migrationDriftFields.drifted_template_migrations.length > 0
            ? ` (drifted migration file(s): ${migrationDriftFields.drifted_template_migrations.join(', ')})`
            : ''
        notices.push(
          `Template schema drift detected — ${schemaDriftParts.join('; ')}${driftedHint}. Add and apply a new incremental migration under database/migrations/ (do not edit already-applied migrations) and run \`aisaaskit db migrate\`. Tip: prefer non-destructive \`ALTER TABLE ... ADD COLUMN\` over \`DROP TABLE\` table-rebuilds when possible to pass A4 \`DROP TABLE\` gates.`,
        )
      }
      if (migrationDriftFields.customized_starter_tables.length > 0) {
        notices.push(
          `Info: starter example table(s) replaced by project domain tables (${migrationDriftFields.customized_starter_tables.join(', ')}); not flagged as schema drift.`,
        )
      }
      if (wranglerChanges.length > 0) {
        const scopes = wranglerChanges.map((c) => `${c.scope}:${c.binding}`).join(', ')
        const targetFile = wranglerChanges[0]!.file
        if (wranglerPatched) {
          notices.push(
            `Updated deprecated Control Plane service binding(s) in ${targetFile} (${scopes}): "${DEPRECATED_DASHBOARD_SERVICE_NAME}" -> "${CANONICAL_DASHBOARD_SERVICE_NAME}".`,
          )
        } else {
          notices.push(
            `Wrangler template drift detected in ${targetFile} (${scopes}): deprecated service "${DEPRECATED_DASHBOARD_SERVICE_NAME}" will be rewritten to "${CANONICAL_DASHBOARD_SERVICE_NAME}" when run with --apply.`,
          )
        }
      }
      for (const w of plan.after.warnings) notices.push(w)
      for (const m of ejectedModules) notices.push(m.message)

      if (shouldReport) {
        const heartbeat = await reportProjectSdkVersions(ctx)
        for (const w of heartbeat.warnings) {
          if (!notices.includes(w)) notices.push(w)
        }
        return okResult(
          APP_UPGRADE_SPEC.id,
          {
            ...plan,
            ...migrationDriftFields,
            app_id: heartbeat.app_id,
            project_id: heartbeat.project_id,
            env: heartbeat.env,
            sent: heartbeat.sent,
            reported_versions: heartbeat.reported_versions,
            compliance: heartbeat.compliance,
            report: heartbeat,
          },
          {
            verdict: plan.after.passed && heartbeat.passed ? 'passed' : 'inconclusive',
            notices,
          },
        )
      }

      return okResult(
        APP_UPGRADE_SPEC.id,
        {
          ...plan,
          ...migrationDriftFields,
          installed,
          install_required: installRequired,
          ...(installCommand ? { install_command: installCommand } : {}),
        },
        {
          verdict: plan.after.passed ? 'passed' : 'inconclusive',
          notices,
        },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  const APP_LIST_SPEC: CommandSpec = {
    id: 'project.list',
    path: ['project', 'list'],
    summary: 'List AISaaS apps combining Control Plane metadata (domain, type, freeze state) with linked local repo paths, SDK versions, and Git status',
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
        local: { type: 'boolean', description: 'List locally linked/scanned apps offline without querying the Control Plane' },
        scan: { type: 'string', description: 'Scan a root directory for candidate local AISaaS repositories' },
        url: { type: 'string', description: 'Override Control Plane base URL' },
        token: { type: 'string', description: 'Override Control Plane API bearer token' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        env: { type: 'string' },
        apps_file: { type: 'string' },
        count: { type: 'number' },
        linked_local_count: { type: 'number' },
        apps: { type: 'array' },
      },
    },
    effects: { local: 'read', remote: 'read' },
    auth: 'required',
    risk: 'low',
    permissions: ['workspace.read', 'dashboard.read'],
    confirmation: 'none',
    mayIncurCost: false,
    supports: { dryRun: false, async: false, resume: false },
    outputMode: 'json',
    useWhen: ['Inspecting all registered AISaaS apps alongside local repo paths, SDK versions, Git cleanliness, and freeze windows'],
    avoidWhen: [],
    examples: [
      'aisaaskit project list --env production --json',
      'aisaaskit project list --local --json',
      'aisaaskit project list --local --scan ~/repos --json',
    ],
  }

  interface CanonicalAppListEntry {
    app_id: string
    project_id: string
    name: string | null
    domain: string | null
    local_dir: string | null
    site_type: string | null
    autonomy_level: string | null
    is_frozen: boolean
    freeze_until: string | null
    sdk_core: string | null
    sdk_kit: string | null
    git_status: string
    updated_at: string | null
  }

  function enrichWithLocalSignals(
    base: Omit<CanonicalAppListEntry, 'sdk_core' | 'sdk_kit' | 'git_status'>,
  ): CanonicalAppListEntry {
    const dir = base.local_dir && existsSync(base.local_dir) ? resolve(base.local_dir) : null
    const inspected = dir ? inspectLocalAppDir(dir) : null
    return {
      ...base,
      local_dir: dir,
      domain: base.domain ?? inspected?.domain ?? null,
      sdk_core: inspected?.sdk_core ?? null,
      sdk_kit: inspected?.sdk_kit ?? null,
      git_status: inspectGitQuickStatus(dir),
    }
  }

  function buildLocalAppEntries(
    linkedApps: Record<string, LinkedAppEntry>,
    candidates: LocalRepoCandidate[],
    onlyScanned: boolean,
  ): CanonicalAppListEntry[] {
    const byId = new Map<string, CanonicalAppListEntry>()
    const matchedDirs = new Set<string>()

    if (!onlyScanned) {
      for (const [key, linked] of Object.entries(linkedApps)) {
        const id = linked.app_id || key
        if (linked.local_dir) matchedDirs.add(resolve(linked.local_dir))
        byId.set(
          id,
          enrichWithLocalSignals({
            app_id: id,
            project_id: id,
            name: linked.name ?? id,
            domain: linked.domain ?? null,
            local_dir: linked.local_dir ?? null,
            site_type: linked.site_type ?? null,
            autonomy_level: null,
            is_frozen: false,
            freeze_until: null,
            updated_at: linked.updated_at ?? null,
          }),
        )
      }
    }

    for (const cand of candidates) {
      const absDir = resolve(cand.local_dir)
      const linkedMatch = Object.values(linkedApps).find(
        (a) => a.local_dir && resolve(a.local_dir) === absDir,
      )
      const id = linkedMatch?.app_id ?? cand.inferred_id
      if (matchedDirs.has(absDir) && byId.has(id)) continue
      matchedDirs.add(absDir)
      const existing = byId.get(id)
      byId.set(
        id,
        enrichWithLocalSignals({
          app_id: id,
          project_id: id,
          name: existing?.name ?? linkedMatch?.name ?? cand.package_name ?? id,
          domain: existing?.domain ?? linkedMatch?.domain ?? cand.domain ?? null,
          local_dir: absDir,
          site_type: existing?.site_type ?? linkedMatch?.site_type ?? null,
          autonomy_level: existing?.autonomy_level ?? null,
          is_frozen: existing?.is_frozen ?? false,
          freeze_until: existing?.freeze_until ?? null,
          updated_at: existing?.updated_at ?? linkedMatch?.updated_at ?? null,
        }),
      )
    }

    return Array.from(byId.values()).sort((a, b) => a.app_id.localeCompare(b.app_id))
  }

  registry.register(
    APP_LIST_SPEC,
    async (ctx) => {
      const linksState = loadAppLinksState()
      const appsFile = resolveAppsFilePath()
      const envRaw = getStringFlag(ctx.flags, 'env') ?? process.env.AISAAS_ENV ?? 'production'
      const envParsed = TargetEnvSchema.safeParse(envRaw)
      if (!envParsed.success) {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}". Expected local | sandbox | production.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = envParsed.data
      const scanFlag = getStringFlag(ctx.flags, 'scan')
      const scanRoot = scanFlag ? resolve(ctx.cwd, scanFlag) : undefined
      const localMode = getBooleanFlag(ctx.flags, 'local') || env === 'local'

      if (localMode) {
        const rootsToScan = scanRoot
          ? [scanRoot]
          : Array.from(
              new Set([
                resolve(ctx.cwd),
                ...(linksState.scan_roots ?? []).map((r) => resolve(ctx.cwd, r)),
              ]),
            )
        const scannedCandidates = rootsToScan.flatMap((r) => scanLocalRepoRoot(r))
        const apps = buildLocalAppEntries(linksState.apps ?? {}, scannedCandidates, Boolean(scanRoot))
        return okResult(
          APP_LIST_SPEC.id,
          {
            source: 'local_scan',
            env,
            apps_file: appsFile,
            root: scanRoot ?? resolve(ctx.cwd),
            count: apps.length,
            linked_local_count: apps.filter((a) => Boolean(a.local_dir)).length,
            apps,
          },
          { verdict: 'passed' },
        )
      }

      const creds = resolveControlPlaneCredentials(env)
      const baseUrl = (getStringFlag(ctx.flags, 'url') ?? creds.dashboardUrl ?? '')
        .trim()
        .replace(/\/+$/, '')
      const token = getStringFlag(ctx.flags, 'token') ?? creds.token
      if (!baseUrl || !token) {
        const missing: Array<'url' | 'token'> = []
        if (!baseUrl) missing.push('url')
        if (!token) missing.push('token')
        throw authRequiredError({
          env,
          legacyCode: 'MISSING_CONSOLE_CREDENTIALS',
          missing,
          extraHint: 'Or pass `--local` to list local project directories without signing in.',
        })
      }

      const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      const endpoint = `${safeBaseUrl}/v1/control/projects`
      const activeWs = resolveActiveWorkspaceId(getStringFlag(ctx.flags, 'workspace'), {
        contextName: getStringFlag(ctx.flags, 'context'),
      })
      let res: Response
      try {
        res = await fetch(endpoint, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'User-Agent': `aisaas-cli/${CLI_VERSION}`,
            ...(activeWs ? { 'X-Workspace-Id': activeWs } : {}),
          },
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        })
      } catch (err) {
        throw new CliExecutionError({
          code: 'DASHBOARD_UNREACHABLE',
          category: 'remote',
          reason: `Failed to fetch apps from ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: true,
        })
      }

      if (!res.ok) {
        const body = await res.text().catch(() => '')
        if (res.status === 401 || res.status === 403) {
          throw createConsoleAuthHttpError({
            status: res.status,
            env,
            endpoint,
            body,
          })
        }
        const detail = extractCleanConsoleMessage(body)
        throw new CliExecutionError({
          code: 'DASHBOARD_ERROR',
          category: 'remote',
          reason: detail
            ? `AISaaS Console returned HTTP ${res.status} from ${endpoint}: ${detail}`
            : `AISaaS Console returned HTTP ${res.status} from ${endpoint}.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        })
      }

      const payload = (await res.json()) as { projects?: Array<Record<string, unknown>> }
      const rawProjects = Array.isArray(payload.projects) ? payload.projects : []
      const remoteProjects: RemoteProjectRecord[] = rawProjects.map((p) => ({
        project_id: String(p.project_id ?? ''),
        name: typeof p.name === 'string' ? p.name : null,
        domain: typeof p.domain === 'string' ? p.domain : null,
        site_type: typeof p.site_type === 'string' ? p.site_type : null,
        autonomy_level: typeof p.autonomy_level === 'string' ? p.autonomy_level : null,
        is_frozen: Boolean(p.is_frozen),
        freeze_until: typeof p.freeze_until === 'string' ? p.freeze_until : null,
        updated_at: typeof p.updated_at === 'string' ? p.updated_at : null,
      }))

      const scannedReconciled = scanRoot
        ? reconcileAppsWithRemote(scanLocalRepoRoot(scanRoot), remoteProjects)
        : {}
      const linkedApps = linksState.apps ?? {}
      const apps: CanonicalAppListEntry[] = []

      for (const p of remoteProjects) {
        if (!p.project_id) continue
        const linked = linkedApps[p.project_id] ?? scannedReconciled[p.project_id]
        apps.push(
          enrichWithLocalSignals({
            app_id: p.project_id,
            project_id: p.project_id,
            name: p.name ?? linked?.name ?? null,
            domain: p.domain ?? linked?.domain ?? null,
            local_dir: linked?.local_dir ?? null,
            site_type: p.site_type ?? linked?.site_type ?? null,
            autonomy_level: p.autonomy_level ?? null,
            is_frozen: Boolean(p.is_frozen),
            freeze_until: p.freeze_until ?? null,
            updated_at: p.updated_at ?? linked?.updated_at ?? null,
          }),
        )
      }

      apps.sort((a, b) => a.app_id.localeCompare(b.app_id))

      return okResult(
        APP_LIST_SPEC.id,
        {
          source: 'remote_dashboard',
          env,
          dashboard_url: baseUrl,
          apps_file: appsFile,
          count: apps.length,
          linked_local_count: apps.filter((a) => Boolean(a.local_dir)).length,
          apps,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  const APP_LINK_SPEC: CommandSpec = {
    id: 'project.link',
    path: ['project', 'link'],
    summary: 'Link local repository directories to AISaaS Console project IDs in ~/.config/aisaas/apps.json (single repo or batch --scan)',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project ID to link (or unlink); inferred automatically when omitted' },
        dir: { type: 'string', description: 'Local repository directory to bind (defaults to cwd)' },
        scan: { type: 'string', description: 'Root directory to batch-scan and reconcile with AISaaS Console projects (e.g. ~/repos)' },
        unlink: { type: 'boolean', description: 'Remove the local path mapping for --project <id>' },
        env: {
          type: 'string',
          enum: ['local', 'sandbox', 'production'],
          description: 'Control Plane environment to reconcile remote apps against during --scan (default: production)',
        },
        url: { type: 'string', description: 'Override Control Plane base URL' },
        token: { type: 'string', description: 'Override Control Plane API bearer token' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string' },
        apps_file: { type: 'string' },
        app_id: { type: 'string' },
        local_dir: { type: ['string', 'null'] },
        linked_count: { type: 'number' },
        apps: { type: 'array' },
      },
    },
    effects: { local: 'write', remote: 'read' },
    auth: 'required',
    risk: 'low',
    permissions: ['workspace.write'],
    confirmation: 'none',
    mayIncurCost: false,
    supports: { dryRun: true, async: false, resume: false },
    outputMode: 'json',
    useWhen: ['Binding local git repositories to project IDs so `--project <id>` works from any directory without `cd`'],
    avoidWhen: [],
    examples: [
      'aisaaskit project link --scan ~/repos --json',
      'aisaaskit project link --project chaos --dir ~/repos/alchemix-game --json',
      'aisaaskit project link --project chaos --unlink --json',
    ],
  }

  registry.register(
    APP_LINK_SPEC,
    async (ctx) => {
      const state = loadAppLinksState()
      const scanFlag = getStringFlag(ctx.flags, 'scan')
      const unlinkFlag = getBooleanFlag(ctx.flags, 'unlink')
      const envRaw = (getStringFlag(ctx.flags, 'env') ?? process.env.AISAAS_ENV ?? 'production') as
        | 'local'
        | 'sandbox'
        | 'production'

      if (unlinkFlag) {
        const dirCandidate = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
        const inspected = inspectLocalAppDir(dirCandidate)
        const targetApp = (
          getStringFlag(ctx.flags, 'project') ??
          ctx.positionals[0] ??
          ctx.project ??
          inspected?.inferred_id ??
          ''
        ).trim()
        if (!targetApp) {
          throw new CliExecutionError({
            code: 'MISSING_APP_ID',
            category: 'args',
            reason: 'project link --unlink requires --project <id> (or running inside a linked project directory).',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const existed = Boolean(state.apps[targetApp])
        delete state.apps[targetApp]
        const appsFile = ctx.dryRun ? resolveAppsFilePath() : saveAppLinksState(state)
        return okResult(
          APP_LINK_SPEC.id,
          {
            mode: 'unlink',
            unlinked: existed,
            app_id: targetApp,
            apps_file: appsFile,
            dry_run: ctx.dryRun,
          },
          { verdict: 'passed' },
        )
      }

      if (scanFlag) {
        const scanDir = resolve(ctx.cwd, scanFlag)
        if (!existsSync(scanDir)) {
          throw new CliExecutionError({
            code: 'DIR_NOT_FOUND',
            category: 'args',
            reason: `Scan root "${scanDir}" does not exist.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const localCandidates = scanLocalRepoRoot(scanDir)
        let remoteProjects: RemoteProjectRecord[] = []
        let remoteError: string | undefined
        if (envRaw === 'production' || envRaw === 'sandbox') {
          const creds = resolveControlPlaneCredentials(envRaw)
          const baseUrl = (getStringFlag(ctx.flags, 'url') ?? creds.dashboardUrl ?? '')
            .trim()
            .replace(/\/+$/, '')
          const token = getStringFlag(ctx.flags, 'token') ?? creds.token
          if (baseUrl && token) {
            const safeBaseUrl = assertSecureConsoleUrl(baseUrl, {
              allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
            })
            try {
              const res = await fetch(`${safeBaseUrl}/v1/control/projects`, {
                headers: {
                  Authorization: `Bearer ${token}`,
                  Accept: 'application/json',
                  'User-Agent': `aisaas-cli/${CLI_VERSION}`,
                },
                redirect: 'error',
                signal: AbortSignal.timeout(15_000),
              })
              if (res.ok) {
                const payload = (await res.json()) as { projects?: RemoteProjectRecord[] }
                remoteProjects = Array.isArray(payload.projects) ? payload.projects : []
              } else {
                remoteError = `HTTP ${res.status}`
              }
            } catch (err) {
              remoteError = err instanceof Error ? err.message : String(err)
            }
          }
        }

        const reconciled =
          remoteProjects.length > 0
            ? reconcileAppsWithRemote(localCandidates, remoteProjects)
            : Object.fromEntries(
                localCandidates.map((c) => [
                  c.inferred_id,
                  {
                    app_id: c.inferred_id,
                    local_dir: c.local_dir,
                    domain: c.domain,
                    name: c.package_name ?? c.inferred_id,
                    updated_at: new Date().toISOString(),
                  } satisfies LinkedAppEntry,
                ]),
              )

        const mergedApps: Record<string, LinkedAppEntry> = {
          ...(state.apps ?? {}),
          ...reconciled,
        }
        for (const [id, prev] of Object.entries(state.apps ?? {})) {
          if (mergedApps[id] && !mergedApps[id].local_dir && prev.local_dir && existsSync(prev.local_dir)) {
            mergedApps[id].local_dir = prev.local_dir
          }
        }

        state.scan_roots = Array.from(new Set([...(state.scan_roots ?? []), scanDir]))
        state.apps = mergedApps
        const appsFile = ctx.dryRun ? resolveAppsFilePath() : saveAppLinksState(state)
        const appList = Object.values(mergedApps).sort((a, b) => a.app_id.localeCompare(b.app_id))
        const linkedCount = appList.filter((a) => Boolean(a.local_dir && existsSync(a.local_dir))).length

        return okResult(
          APP_LINK_SPEC.id,
          {
            mode: 'scan',
            env: envRaw,
            apps_file: appsFile,
            scan_root: scanDir,
            remote_projects_found: remoteProjects.length,
            local_repos_scanned: localCandidates.length,
            total_apps: appList.length,
            linked_count: linkedCount,
            dry_run: ctx.dryRun,
            apps: appList,
          },
          {
            verdict: 'passed',
            notices: remoteError
              ? [`Remote AISaaS Console fetch skipped/degraded (${remoteError}); linked from local scan.`]
              : [],
          },
        )
      }

      // Single-repo link mode
      const dirFlag = getStringFlag(ctx.flags, 'dir')
      const targetDir = resolve(ctx.cwd, dirFlag ?? '.')
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        throw new CliExecutionError({
          code: 'DIR_NOT_FOUND',
          category: 'args',
          reason: `Directory "${targetDir}" does not exist.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const inspected = inspectLocalAppDir(targetDir)
      const appId = (
        getStringFlag(ctx.flags, 'project') ??
        ctx.positionals[0] ??
        inspected?.inferred_id ??
        basename(targetDir)
      ).trim()
      if (!appId) {
        throw new CliExecutionError({
          code: 'MISSING_APP_ID',
          category: 'args',
          reason: 'Could not infer project ID from directory. Pass `--project <id>`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const existing = state.apps[appId]
      state.apps[appId] = {
        ...existing,
        app_id: appId,
        local_dir: targetDir,
        domain: inspected?.domain ?? existing?.domain ?? null,
        name: existing?.name ?? inspected?.package_name ?? appId,
        updated_at: new Date().toISOString(),
      }
      const appsFile = ctx.dryRun ? resolveAppsFilePath() : saveAppLinksState(state)

      return okResult(
        APP_LINK_SPEC.id,
        {
          mode: 'single',
          linked: true,
          app_id: appId,
          local_dir: targetDir,
          domain: state.apps[appId].domain ?? null,
          apps_file: appsFile,
          dry_run: ctx.dryRun,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  const APP_REGISTER_SPEC: CommandSpec = {
    id: 'project.register',
    path: ['project', 'register'],
    summary: 'Register or update an AISaaS project in AISaaS Console and link its local repository in ~/.config/aisaas/apps.json',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project ID (also accepted as positional <project>)' },
        name: { type: 'string', description: 'Human-readable project name' },
        domain: { type: 'string', description: 'Primary production domain (e.g. example.com)' },
        'repo-url': { type: 'string', description: 'Git repository URL' },
        'site-type': {
          type: 'string',
          enum: ['tool', 'ai_tool', 'game_portal', 'saas', 'content'],
          description: 'Site archetype (tool | ai_tool | game_portal | saas | content)',
        },
        'autonomy-level': {
          type: 'string',
          enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
          description: 'Autonomy governance level (A0..A4)',
        },
        'primary-funnel-id': { type: 'string', description: 'Primary conversion funnel ID' },
        dir: { type: 'string', description: 'Local project directory to inspect and link in workspace' },
        env: {
          type: 'string',
          enum: ['sandbox', 'production'],
          description: 'Target Control Plane environment (sandbox | production)',
        },
        file: { type: 'string', description: 'Optional JSON or YAML manifest file with registration defaults' },
        url: { type: 'string', description: 'Override Control Plane base URL' },
        token: { type: 'string', description: 'Override Control Plane API bearer token' },
      },
      required: ['env'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        registered: { type: 'boolean' },
        app_id: { type: 'string' },
        project_id: { type: 'string' },
        env: { type: 'string' },
        site_type: { type: 'string' },
        requested_site_type: { type: 'string' },
        canonical_site_type: { type: 'string' },
        journey: { type: 'array', items: { type: 'string' } },
        first_value: { type: ['string', 'null'] },
        paid_outcome: { type: ['string', 'null'] },
        local_dir: { type: ['string', 'null'] },
        project: { type: 'object' },
      },
    },
    effects: { local: 'write', remote: 'write' },
    auth: 'required',
    risk: 'low',
    permissions: ['workspace.write', 'dashboard.write'],
    confirmation: 'none',
    mayIncurCost: false,
    supports: { dryRun: true, async: false, resume: false },
    outputMode: 'json',
    useWhen: ['Registering a new or adopted AISaaS site in AISaaS Console and linking its local directory in workspace'],
    avoidWhen: [],
    examples: [
      'aisaaskit project register my-tool --domain my-tool.com --site-type tool --env production --json',
      'aisaaskit project register --project my-tool --dir ./my-tool --env sandbox --dry-run --json',
    ],
  }

  registry.register(
    APP_REGISTER_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
      if (envRaw !== 'sandbox' && envRaw !== 'production') {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: 'project register requires --env <sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = envRaw

      const positionalApp = ctx.positionals[0]?.trim()
      const flagApp = getStringFlag(ctx.flags, 'project')?.trim()
      const dirFlag = getStringFlag(ctx.flags, 'dir')
      // Guard against an unrelated active projectDir being auto-injected when registering a different positional <project>
      const candidateDir =
        positionalApp && positionalApp !== ctx.project && dirFlag === ctx.projectDir
          ? resolve(ctx.cwd)
          : resolve(ctx.cwd, dirFlag ?? '.')

      let fileDefaults: Record<string, unknown> = {}
      const fileFlag = getStringFlag(ctx.flags, 'file')
      if (fileFlag) {
        const absFile = resolve(ctx.cwd, fileFlag)
        if (!existsSync(absFile)) {
          throw new CliExecutionError({
            code: 'FILE_NOT_FOUND',
            category: 'args',
            reason: `Manifest file "${absFile}" does not exist.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        const rawText = readFileSync(absFile, 'utf8')
        try {
          fileDefaults = absFile.endsWith('.json')
            ? (JSON.parse(rawText) as Record<string, unknown>)
            : parseYaml(rawText)
        } catch (err) {
          throw new CliExecutionError({
            code: 'INVALID_MANIFEST_FILE',
            category: 'args',
            reason: `Failed to parse "${absFile}": ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }

      const inspectedLocal = inspectLocalAppDir(candidateDir)
      let inferredId: string | undefined
      let inferredName: string | undefined
      let inferredDomain: string | undefined = inspectedLocal?.domain ?? undefined
      let inferredRepoUrl: string | undefined
      let explicitProfileSiteType: string | undefined
      let templateInferredSiteType: string | undefined
      let inferredAutonomyLevel: string | undefined
      let inferredPrimaryFunnelId: string | undefined
      let inferredJourney: string[] | undefined
      let inferredFirstValue: string | undefined
      let inferredPaidOutcome: string | undefined
      const profileFunnels: Array<{ id: string; steps: string[] }> = []

      const normalizeStepList = (raw: unknown): string[] => {
        if (!Array.isArray(raw)) return []
        const seen = new Set<string>()
        const steps: string[] = []
        for (const item of raw) {
          const val = String(item ?? '').trim()
          if (val && !seen.has(val)) {
            seen.add(val)
            steps.push(val)
          }
        }
        return steps
      }

      const profilePath = join(candidateDir, '.aisaas', 'profile.yaml')
      if (existsSync(profilePath)) {
        try {
          const prof = parseYaml(readFileSync(profilePath, 'utf8'))
          if (typeof prof.project_id === 'string' && prof.project_id.trim()) {
            inferredId = prof.project_id.trim()
          }
          if (typeof prof.name === 'string' && prof.name.trim()) {
            inferredName = prof.name.trim()
          }
          if (typeof prof.domain === 'string' && prof.domain.trim()) {
            inferredDomain = sanitizeDomain(prof.domain)
          }
          const nestedProfileSiteType =
            (prof.project && typeof prof.project === 'object' && typeof (prof.project as Record<string, unknown>).site_type === 'string'
              ? String((prof.project as Record<string, unknown>).site_type).trim()
              : undefined) ||
            (prof.app && typeof prof.app === 'object' && typeof (prof.app as Record<string, unknown>).site_type === 'string'
              ? String((prof.app as Record<string, unknown>).site_type).trim()
              : undefined)
          if (typeof prof.site_type === 'string' && prof.site_type.trim()) {
            explicitProfileSiteType = prof.site_type.trim()
          } else if (nestedProfileSiteType) {
            explicitProfileSiteType = nestedProfileSiteType
          } else if (prof.template === 'game-portal') {
            templateInferredSiteType = 'game_portal'
          } else if (prof.template === 'tool-first') {
            templateInferredSiteType = 'tool'
          }
          const autonomyObj =
            prof.autonomy && typeof prof.autonomy === 'object'
              ? (prof.autonomy as Record<string, unknown>)
              : undefined
          if (typeof prof.autonomy_level === 'string') {
            inferredAutonomyLevel = prof.autonomy_level.trim()
          } else if (typeof autonomyObj?.level === 'string') {
            inferredAutonomyLevel = autonomyObj.level.trim()
          }
          if (Array.isArray(prof.funnels)) {
            for (const item of prof.funnels) {
              if (item && typeof item === 'object') {
                const obj = item as Record<string, unknown>
                const id = String(obj.id ?? obj.name ?? '').trim()
                const steps = normalizeStepList(obj.steps ?? obj.events)
                if (id) profileFunnels.push({ id, steps })
              }
            }
          } else if (prof.funnels && typeof prof.funnels === 'object') {
            for (const [key, val] of Object.entries(prof.funnels as Record<string, unknown>)) {
              const id = key.trim()
              if (!id) continue
              if (Array.isArray(val)) {
                profileFunnels.push({ id, steps: normalizeStepList(val) })
              } else if (val && typeof val === 'object') {
                const obj = val as Record<string, unknown>
                profileFunnels.push({ id, steps: normalizeStepList(obj.steps ?? obj.events) })
              }
            }
          } else if (prof.funnel && typeof prof.funnel === 'object') {
            const obj = prof.funnel as Record<string, unknown>
            const id = String(obj.id ?? obj.name ?? 'primary').trim()
            const steps = normalizeStepList(obj.steps ?? obj.events)
            if (id) profileFunnels.push({ id, steps })
          }

          if (typeof prof.primary_funnel_id === 'string' && prof.primary_funnel_id.trim()) {
            inferredPrimaryFunnelId = prof.primary_funnel_id.trim()
          } else if (profileFunnels.length > 0) {
            inferredPrimaryFunnelId = profileFunnels[0].id
          }
          if (Array.isArray(prof.journey)) {
            const parsedJourney = normalizeStepList(prof.journey)
            if (parsedJourney.length > 0) inferredJourney = parsedJourney
          }
          if (typeof prof.first_value === 'string' && prof.first_value.trim()) {
            inferredFirstValue = prof.first_value.trim()
          }
          if (typeof prof.paid_outcome === 'string' && prof.paid_outcome.trim()) {
            inferredPaidOutcome = prof.paid_outcome.trim()
          }
        } catch {
          // ignore unreadable profile
        }
      }

      const configPath = join(candidateDir, 'aisaas.config.ts')
      if (existsSync(configPath)) {
        try {
          const cfg = readFileSync(configPath, 'utf8')
          if (!inferredId) {
            const idMatch = cfg.match(/(?:projectId|project_id|id)\s*:\s*['"]([^'"]+)['"]/)
            if (idMatch?.[1]) inferredId = idMatch[1].trim()
          }
          if (!inferredName) {
            const nameMatch = cfg.match(/name\s*:\s*['"]([^'"]+)['"]/)
            if (nameMatch?.[1]) inferredName = nameMatch[1].trim()
          }
          if (!inferredDomain) {
            const domMatch =
              cfg.match(/domain\s*:\s*['"]([^'"]+)['"]/) ??
              cfg.match(/production\s*:\s*['"]https?:\/\/([^/'"]+)/)
            if (domMatch?.[1]) inferredDomain = sanitizeDomain(domMatch[1])
          }
          const repoMatch = cfg.match(/(?:repoUrl|repo_url)\s*:\s*['"]([^'"]+)['"]/)
          if (repoMatch?.[1]) inferredRepoUrl = repoMatch[1].trim()
          if (!explicitProfileSiteType) {
            const stMatch = cfg.match(/(?:siteType|site_type)\s*:\s*['"]([^'"]+)['"]/)
            if (stMatch?.[1]) explicitProfileSiteType = stMatch[1].trim()
          }
          if (!templateInferredSiteType) {
            if (/template\s*:\s*['"]game-portal['"]/.test(cfg)) templateInferredSiteType = 'game_portal'
            else if (/template\s*:\s*['"]tool-first['"]/.test(cfg)) templateInferredSiteType = 'tool'
          }
        } catch {
          // ignore unreadable config
        }
      }

      const appId =
        positionalApp ||
        flagApp ||
        (typeof fileDefaults.project_id === 'string' ? fileDefaults.project_id.trim() : undefined) ||
        (typeof fileDefaults.app === 'string' ? fileDefaults.app.trim() : undefined) ||
        inferredId ||
        inspectedLocal?.inferred_id
      if (!appId) {
        throw new CliExecutionError({
          code: 'MISSING_APP_ID',
          category: 'args',
          reason: 'project register requires <project> or --project <id> (or an AISaaS project in --dir).',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project register my-tool --domain my-tool.com --env production',
        })
      }

      const resolvedName =
        getStringFlag(ctx.flags, 'name')?.trim() ||
        (typeof fileDefaults.name === 'string' ? fileDefaults.name.trim() : undefined) ||
        inferredName ||
        appId
      const rawDomain =
        getStringFlag(ctx.flags, 'domain')?.trim() ||
        (typeof fileDefaults.domain === 'string' ? fileDefaults.domain.trim() : undefined) ||
        inferredDomain
      const resolvedDomain = rawDomain ? sanitizeDomain(rawDomain) : undefined
      const repoUrl =
        getStringFlag(ctx.flags, 'repo-url')?.trim() ||
        (typeof fileDefaults.repo_url === 'string' ? fileDefaults.repo_url.trim() : undefined) ||
        inferredRepoUrl
      const explicitSiteType =
        getStringFlag(ctx.flags, 'site-type')?.trim() ||
        (typeof fileDefaults.site_type === 'string' ? fileDefaults.site_type.trim() : undefined) ||
        explicitProfileSiteType
      const linksState = loadAppLinksState()
      const existingLinkedSiteType =
        typeof linksState.apps[appId]?.site_type === 'string' && linksState.apps[appId]?.site_type?.trim()
          ? linksState.apps[appId]!.site_type!.trim()
          : undefined
      let siteType = explicitSiteType || existingLinkedSiteType || templateInferredSiteType || 'tool'
      const autonomyLevel =
        getStringFlag(ctx.flags, 'autonomy-level')?.trim() ||
        (typeof fileDefaults.autonomy_level === 'string' ? fileDefaults.autonomy_level.trim() : undefined) ||
        inferredAutonomyLevel ||
        'A2'
      let primaryFunnelId =
        getStringFlag(ctx.flags, 'primary-funnel-id')?.trim() ||
        (typeof fileDefaults.primary_funnel_id === 'string'
          ? fileDefaults.primary_funnel_id.trim()
          : undefined) ||
        inferredPrimaryFunnelId

      const hasExplicitFileJourney = 'journey' in fileDefaults && fileDefaults.journey !== undefined
      const hasExplicitFileFirstValue =
        'first_value' in fileDefaults && fileDefaults.first_value !== undefined
      const hasExplicitFilePaidOutcome =
        'paid_outcome' in fileDefaults && fileDefaults.paid_outcome !== undefined

      // Derive journey / first_value / paid_outcome from project funnels, AppGraph, and shared/tracking.ts when not explicitly provided
      const shouldDeriveFunnelMeta =
        (!hasExplicitFileJourney && !inferredJourney) ||
        (!hasExplicitFileFirstValue && !inferredFirstValue) ||
        (!hasExplicitFilePaidOutcome && !inferredPaidOutcome)

      if (shouldDeriveFunnelMeta && existsSync(candidateDir)) {
        const candidateFunnels: Array<{ id: string; steps: string[] }> = [...profileFunnels]
        const trackingEvents: string[] = []
        const seenTracking = new Set<string>()
        const pushTrackingEvent = (name: string) => {
          const clean = name.trim()
          if (clean && !seenTracking.has(clean)) {
            seenTracking.add(clean)
            trackingEvents.push(clean)
          }
        }

        const extractBalancedBlock = (
          src: string,
          openIdx: number,
          openCh: '{' | '[',
          closeCh: '}' | ']',
        ): string | null => {
          if (openIdx < 0 || src[openIdx] !== openCh) return null
          let depth = 0
          let inStr: string | null = null
          let inLineComment = false
          let inBlockComment = false
          for (let i = openIdx; i < src.length; i++) {
            const ch = src[i]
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
            if (ch === '"' || ch === "'" || ch === '`') {
              inStr = ch
              continue
            }
            if (ch === openCh) depth++
            else if (ch === closeCh) {
              depth--
              if (depth === 0) return src.slice(openIdx + 1, i)
            }
          }
          return null
        }

        const resolvedTracking = resolveTrackingFilePath(candidateDir)
        if (resolvedTracking) {
          try {
            const trackingSrc = readFileSync(resolvedTracking.absolute, 'utf8')
            for (const ev of parseTrackingEventsFromSource(trackingSrc, resolvedTracking.relative)) {
              pushTrackingEvent(ev.name)
            }
            // Parse optional `funnels: { id: { steps/events: [...] } | [...] }` or `funnels: [{ id, steps/events: [...] }]`
            const funnelsDeclMatch =
              /\bfunnels\s*(?::\s*([\[{])|(?::[^=\n]+)?=\s*([\[{]))/.exec(trackingSrc)
            if (funnelsDeclMatch) {
              const delim = (funnelsDeclMatch[1] ?? funnelsDeclMatch[2]) as '{' | '['
              const openIdx = funnelsDeclMatch.index + funnelsDeclMatch[0].length - 1
              const block = extractBalancedBlock(trackingSrc, openIdx, delim, delim === '{' ? '}' : ']')
              if (block) {
                if (delim === '{') {
                  const entryRe =
                    /(?:['"]([a-zA-Z0-9_.-]+)['"]|([a-zA-Z_][a-zA-Z0-9_]*))\s*:\s*(?:\{([\s\S]*?)\}|\[([^\]]*)\])/g
                  for (const m of block.matchAll(entryRe)) {
                    const id = (m[1] ?? m[2] ?? '').trim()
                    if (!id || id === 'steps' || id === 'events') continue
                    let listRaw = m[4] ?? ''
                    if (m[3] !== undefined) {
                      const innerList = /\b(?:steps|events)\s*:\s*\[([^\]]*)\]/.exec(m[3])
                      listRaw = innerList?.[1] ?? ''
                    }
                    const steps = Array.from(listRaw.matchAll(/['"]([a-zA-Z0-9_.-]+)['"]/g)).map((sm) => sm[1])
                    if (steps.length > 0 && !candidateFunnels.some((f) => f.id === id)) {
                      candidateFunnels.push({ id, steps: normalizeStepList(steps) })
                    }
                  }
                } else {
                  const itemRe =
                    /\{\s*[^{}]*?\b(?:id|name)\s*:\s*['"]([a-zA-Z0-9_.-]+)['"][^{}]*?\b(?:steps|events)\s*:\s*\[([^\]]*)\]/g
                  for (const m of block.matchAll(itemRe)) {
                    const id = (m[1] ?? '').trim()
                    const steps = Array.from((m[2] ?? '').matchAll(/['"]([a-zA-Z0-9_.-]+)['"]/g)).map((sm) => sm[1])
                    if (id && steps.length > 0 && !candidateFunnels.some((f) => f.id === id)) {
                      candidateFunnels.push({ id, steps: normalizeStepList(steps) })
                    }
                  }
                }
              }
            }
          } catch {
            // ignore unreadable tracking file
          }
        }

        try {
          const graph = compileAppGraph(candidateDir)
          for (const node of graph.nodes) {
            if (node.kind === 'tracking_event') {
              pushTrackingEvent(node.name)
            } else if (node.kind === 'funnel') {
              const meta = (node.meta ?? {}) as Record<string, unknown>
              const steps = normalizeStepList(meta.steps ?? meta.declared_events)
              if (steps.length > 0 && !candidateFunnels.some((f) => f.id === node.name)) {
                candidateFunnels.push({ id: node.name, steps })
              }
            }
          }
        } catch {
          // ignore uncompilable directory
        }

        const nonEmptyFunnels = candidateFunnels.filter((f) => f.steps.length > 0)
        const selectedFunnel =
          (primaryFunnelId ? nonEmptyFunnels.find((f) => f.id === primaryFunnelId) : undefined) ??
          nonEmptyFunnels[0]

        if (selectedFunnel) {
          if (!primaryFunnelId) primaryFunnelId = selectedFunnel.id
          if (!hasExplicitFileJourney && !inferredJourney) {
            inferredJourney = selectedFunnel.steps
          }
        }

        const journeyForDerivation =
          (hasExplicitFileJourney ? normalizeStepList(fileDefaults.journey) : undefined) ??
          inferredJourney ??
          []
        const allCandidateEvents = normalizeStepList([...journeyForDerivation, ...trackingEvents])

        const PAID_OUTCOME_PREFERRED = [
          'payment_succeeded',
          'checkout_completed',
          'payment_confirmed',
          'subscription_activated',
          'purchase_completed',
          'order_completed',
          'demo_paid',
          'paid_converted',
        ]
        const isPaidOutcomeCandidate = (ev: string): boolean => {
          if (PAID_OUTCOME_PREFERRED.includes(ev)) return true
          const matchesPaid = /(?:^|_)(?:paid|payment|checkout|billing|subscription|purchase|order)(?:_|$)/i.test(
            ev,
          )
          if (!matchesPaid) return false
          return !/(?:revoked|failed|cancel|cancelled|canceled|refund|refunded|error|declined|expired|intent|clicked|viewed|started|opened|initiated)$/i.test(
            ev,
          )
        }

        if (!hasExplicitFilePaidOutcome && !inferredPaidOutcome) {
          const preferredInJourney = PAID_OUTCOME_PREFERRED.find((ev) => journeyForDerivation.includes(ev))
          const preferredInTracking = PAID_OUTCOME_PREFERRED.find((ev) => allCandidateEvents.includes(ev))
          if (preferredInJourney) {
            inferredPaidOutcome = preferredInJourney
          } else if (preferredInTracking) {
            inferredPaidOutcome = preferredInTracking
          } else {
            const paidInJourney = journeyForDerivation.filter(isPaidOutcomeCandidate)
            const paidInAll = allCandidateEvents.filter(isPaidOutcomeCandidate)
            inferredPaidOutcome =
              paidInJourney[paidInJourney.length - 1] ?? paidInAll[paidInAll.length - 1]
          }
        }

        if (!hasExplicitFileFirstValue && !inferredFirstValue) {
          const FIRST_VALUE_PREFERRED = [
            'tool_generated',
            'analysis_completed',
            'export_downloaded',
            'result_generated',
            'report_generated',
            'audit_completed',
            'scan_completed',
            'game_completed',
            'solver_result',
            'csv_exported',
            'export_copied',
          ]
          const PASSIVE_ENTRY_EVENTS = new Set([
            'page_view',
            'page_engaged',
            'session_start',
            'landing_view',
            'app_loaded',
            'game_loaded',
          ])
          const preferredInJourney = FIRST_VALUE_PREFERRED.find((ev) => journeyForDerivation.includes(ev))
          const completionInJourney = journeyForDerivation.find(
            (ev) =>
              !PASSIVE_ENTRY_EVENTS.has(ev) &&
              !isPaidOutcomeCandidate(ev) &&
              /(?:_generated|_completed|_downloaded|_exported|_result|_solved|_analyzed)$/i.test(ev),
          )
          const firstNonEntryNonPaid = journeyForDerivation.find(
            (ev) => !PASSIVE_ENTRY_EVENTS.has(ev) && !isPaidOutcomeCandidate(ev),
          )
          const firstNonPage = journeyForDerivation.find(
            (ev) => ev !== 'page_view' && ev !== 'page_engaged',
          )
          const preferredInTracking = FIRST_VALUE_PREFERRED.find((ev) => allCandidateEvents.includes(ev))
          inferredFirstValue =
            preferredInJourney ??
            completionInJourney ??
            firstNonEntryNonPaid ??
            firstNonPage ??
            preferredInTracking
        }
      }

      const resolvedJourney: string[] = hasExplicitFileJourney
        ? normalizeStepList(fileDefaults.journey)
        : (inferredJourney ?? [])
      const resolvedFirstValue: string | null = hasExplicitFileFirstValue
        ? typeof fileDefaults.first_value === 'string' && fileDefaults.first_value.trim()
          ? fileDefaults.first_value.trim()
          : null
        : (inferredFirstValue ?? null)
      const resolvedPaidOutcome: string | null = hasExplicitFilePaidOutcome
        ? typeof fileDefaults.paid_outcome === 'string' && fileDefaults.paid_outcome.trim()
          ? fileDefaults.paid_outcome.trim()
          : null
        : (inferredPaidOutcome ?? null)

      const registerNotices: string[] = []
      if (resolvedJourney.length === 0) {
        registerNotices.push(
          'Derived registration journey is empty (journey: []); `aisaaskit growth funnel` will have no steps until funnels are configured in .aisaas/profile.yaml, shared/tracking.ts, or --file.',
        )
      }

      const hasExplicitDir = Boolean(dirFlag && (!positionalApp || positionalApp === ctx.project || dirFlag !== ctx.projectDir))
      const linkedLocalDir =
        hasExplicitDir && existsSync(candidateDir)
          ? candidateDir
          : inspectedLocal
            ? inspectedLocal.local_dir
            : null

      const requestPayload: Record<string, unknown> = {
        ...fileDefaults,
        project_id: appId,
        name: resolvedName,
        ...(resolvedDomain ? { domain: resolvedDomain } : {}),
        ...(repoUrl ? { repo_url: repoUrl } : {}),
        site_type: siteType,
        autonomy_level: autonomyLevel,
        ...(primaryFunnelId ? { primary_funnel_id: primaryFunnelId } : {}),
        env,
        ...(resolvedJourney.length > 0 || hasExplicitFileJourney ? { journey: resolvedJourney } : {}),
        ...(resolvedFirstValue !== null || hasExplicitFileFirstValue
          ? { first_value: resolvedFirstValue }
          : {}),
        ...(resolvedPaidOutcome !== null || hasExplicitFilePaidOutcome
          ? { paid_outcome: resolvedPaidOutcome }
          : {}),
      }

      if (ctx.dryRun) {
        return okResult(
          APP_REGISTER_SPEC.id,
          {
            dry_run: true,
            registered: false,
            app_id: appId,
            project_id: appId,
            env,
            site_type: siteType,
            requested_site_type: siteType,
            journey: resolvedJourney,
            first_value: resolvedFirstValue,
            paid_outcome: resolvedPaidOutcome,
            local_dir: linkedLocalDir,
            payload: requestPayload,
          },
          { verdict: 'passed', notices: registerNotices },
        )
      }

      const creds = resolveControlPlaneCredentials(env)
      const rawBaseUrl = (getStringFlag(ctx.flags, 'url') ?? creds.dashboardUrl ?? '').trim()
      const token = (getStringFlag(ctx.flags, 'token') ?? creds.token ?? resolveDashboardAuthToken() ?? '').trim()
      if (!rawBaseUrl) {
        throw authRequiredError({
          env,
          legacyCode: 'DASHBOARD_URL_MISSING',
          missing: token ? ['url'] : ['url', 'token'],
        })
      }
      const baseUrl = assertSecureConsoleUrl(rawBaseUrl, {
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      if (!token) {
        throw authRequiredError({ env, legacyCode: 'DASHBOARD_TOKEN_MISSING', missing: ['token'] })
      }

      const activeWs = resolveActiveWorkspaceId(getStringFlag(ctx.flags, 'workspace'), {
        contextName: getStringFlag(ctx.flags, 'context'),
      })
      const baseHeaders: Record<string, string> = {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': `aisaas-cli/${CLI_VERSION}`,
        ...(activeWs ? { 'X-Workspace-Id': activeWs } : {}),
      }

      // Preserve existing remote site_type when neither --site-type, --file, nor .aisaas/profile.yaml specifies site_type
      if (!explicitSiteType) {
        const lookupRemoteSiteType = async (): Promise<string | undefined> => {
          for (const getPath of ['/v1/projects', controlApiPath('/projects')]) {
            try {
              const getRes = await fetch(`${baseUrl}${getPath}`, {
                method: 'GET',
                headers: baseHeaders,
                redirect: 'error',
                signal: AbortSignal.timeout(10_000),
              })
              if (getRes.status === 404) continue
              if (!getRes.ok) return undefined
              const body = (await getRes.json()) as unknown
              const list: unknown[] = Array.isArray(body)
                ? body
                : body && typeof body === 'object'
                  ? (Array.isArray((body as Record<string, unknown>).projects)
                      ? ((body as Record<string, unknown>).projects as unknown[])
                      : Array.isArray((body as Record<string, unknown>).apps)
                        ? ((body as Record<string, unknown>).apps as unknown[])
                        : [])
                  : []
              for (const item of list) {
                if (!item || typeof item !== 'object') continue
                const rec = item as Record<string, unknown>
                const id = String(rec.project_id ?? rec.app_id ?? rec.id ?? '').trim()
                if (id === appId && typeof rec.site_type === 'string' && rec.site_type.trim()) {
                  return rec.site_type.trim()
                }
              }
              return undefined
            } catch {
              return undefined
            }
          }
          return undefined
        }
        const remoteSiteType = await lookupRemoteSiteType()
        if (remoteSiteType) {
          if (remoteSiteType !== siteType) {
            registerNotices.push(
              `Preserved existing remote site_type "${remoteSiteType}" (pass --site-type or set site_type in .aisaas/profile.yaml to change it).`,
            )
          }
          siteType = remoteSiteType
          requestPayload.site_type = remoteSiteType
        }
      }

      const headers: Record<string, string> = {
        ...baseHeaders,
        'Content-Type': 'application/json',
      }
      const requestId = attachIdempotentRequestHeaders(headers, 'POST')
      const retryDelays = resolveWriteRetryDelaysMs()

      const postRegisterWithRetry = async (
        pathSuffix: string,
        bodyObj: Record<string, unknown>,
      ): Promise<{ res: Response; rawRespText: string; parsedResp: Record<string, unknown>; attempts: number }> => {
        const serialized = JSON.stringify(bodyObj)
        let attempts = 0
        for (let attempt = 0; ; attempt++) {
          attempts = attempt + 1
          let r: Response
          try {
            r = await fetch(`${baseUrl}${pathSuffix}`, {
              method: 'POST',
              headers,
              body: serialized,
              redirect: 'error',
              signal: AbortSignal.timeout(15_000),
            })
          } catch (err) {
            if (attempt < retryDelays.length) {
              await new Promise((resolveTimer) => setTimeout(resolveTimer, retryDelays[attempt] ?? 3000))
              continue
            }
            throw err
          }

          const rawText = await r.text().catch(() => '')
          let parsed: Record<string, unknown> = {}
          if (rawText.trim()) {
            try {
              const json = JSON.parse(rawText) as unknown
              if (json && typeof json === 'object' && !Array.isArray(json)) {
                parsed = json as Record<string, unknown>
              }
            } catch {
              // ignore non-json error body
            }
          }

          if (
            !r.ok &&
            attempt < retryDelays.length &&
            isRetryableHttp5xxResponse(
              r.status,
              Object.keys(parsed).length > 0 ? parsed : rawText,
              r.headers,
              { allowPlain5xx: true },
            )
          ) {
            await new Promise((resolveTimer) => setTimeout(resolveTimer, retryDelays[attempt] ?? 3000))
            continue
          }

          return { res: r, rawRespText: rawText, parsedResp: parsed, attempts }
        }
      }

      let usedPath = '/v1/projects'
      let compatMappedSiteType: string | undefined
      let res: Response
      let rawRespText = ''
      let parsedResp: Record<string, unknown> = {}
      let totalAttempts = 0
      try {
        let out = await postRegisterWithRetry(usedPath, requestPayload)
        totalAttempts += out.attempts
        if (out.res.status === 404) {
          usedPath = controlApiPath('/projects')
          out = await postRegisterWithRetry(usedPath, requestPayload)
          totalAttempts += out.attempts
        }
        if (out.res.status === 400 && (siteType === 'saas' || autonomyLevel === 'A0')) {
          if (siteType === 'saas') compatMappedSiteType = 'workspace'
          const compatPayload: Record<string, unknown> = {
            ...requestPayload,
            ...(siteType === 'saas' ? { site_type: 'workspace' } : {}),
            ...(autonomyLevel === 'A0' ? { autonomy_level: 'A1' } : {}),
          }
          out = await postRegisterWithRetry(usedPath, compatPayload)
          totalAttempts += out.attempts
        }
        res = out.res
        rawRespText = out.rawRespText
        parsedResp = out.parsedResp
      } catch (err) {
        throw new CliExecutionError({
          code: 'DASHBOARD_UNREACHABLE',
          category: 'remote',
          reason: `Failed to register app "${appId}" at ${baseUrl}${usedPath}: ${err instanceof Error ? err.message : String(err)}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: true,
          details: { attempts: Math.max(1, totalAttempts), request_id: requestId },
        })
      }

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw createConsoleAuthHttpError({
            status: res.status,
            env,
            endpoint: usedPath,
            body: Object.keys(parsedResp).length > 0 ? parsedResp : rawRespText,
          })
        }
        const detail = extractCleanConsoleMessage(
          Object.keys(parsedResp).length > 0 ? parsedResp : rawRespText,
        )
        throw new CliExecutionError({
          code: 'APP_REGISTER_FAILED',
          category: 'remote',
          reason: detail
            ? `AISaaS Console returned HTTP ${res.status} from ${usedPath}: ${detail}`
            : `AISaaS Console returned HTTP ${res.status} from ${usedPath}.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: res.status >= 500,
          details: { attempts: totalAttempts, request_id: requestId },
        })
      }

      const projectObj =
        parsedResp.project && typeof parsedResp.project === 'object' && !Array.isArray(parsedResp.project)
          ? (parsedResp.project as Record<string, unknown>)
          : parsedResp
      const requestedSiteType = siteType
      const returnedSiteType =
        typeof projectObj.site_type === 'string' && projectObj.site_type.trim()
          ? projectObj.site_type.trim()
          : undefined
      const canonicalSiteType = returnedSiteType ?? compatMappedSiteType ?? requestedSiteType
      if (requestedSiteType !== canonicalSiteType) {
        registerNotices.push(
          `AISaaS Console mapped requested site_type "${requestedSiteType}" to canonical "${canonicalSiteType}".`,
        )
      }

      const existingLinked = linksState.apps[appId]
      linksState.apps[appId] = {
        ...existingLinked,
        app_id: appId,
        local_dir: linkedLocalDir ?? existingLinked?.local_dir ?? null,
        domain: resolvedDomain ?? existingLinked?.domain ?? null,
        name: resolvedName ?? existingLinked?.name ?? null,
        site_type: canonicalSiteType ?? existingLinked?.site_type ?? null,
        updated_at: new Date().toISOString(),
      }
      const appsFile = saveAppLinksState(linksState)

      return okResult(
        APP_REGISTER_SPEC.id,
        {
          registered: true,
          app_id: appId,
          project_id: appId,
          name: resolvedName,
          domain: resolvedDomain ?? null,
          site_type: canonicalSiteType,
          requested_site_type: requestedSiteType,
          canonical_site_type: canonicalSiteType,
          autonomy_level: autonomyLevel,
          journey: resolvedJourney,
          first_value: resolvedFirstValue,
          paid_outcome: resolvedPaidOutcome,
          env,
          apps_file: appsFile,
          local_dir: linksState.apps[appId].local_dir ?? null,
          endpoint: usedPath,
          project: projectObj,
        },
        { verdict: 'passed', notices: registerNotices },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  const APP_FREEZE_SPEC: CommandSpec = {
    id: 'project.freeze',
    path: ['project', 'freeze'],
    summary: 'Freeze or unfreeze automated mutations on an AISaaS project in AISaaS Console during an observation window',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project ID to freeze or unfreeze (also accepted as positional <project>)' },
        env: {
          type: 'string',
          enum: ['sandbox', 'production'],
          description: 'Target Control Plane environment (sandbox | production)',
        },
        until: { type: 'string', description: 'Freeze expiration ISO-8601 date or timestamp (required unless --clear)' },
        reason: { type: 'string', description: 'Audit reason for freezing or unfreezing' },
        clear: { type: 'boolean', description: 'Clear active freeze (unfreeze the app)' },
        url: { type: 'string', description: 'Override Control Plane base URL' },
        token: { type: 'string', description: 'Override Control Plane API bearer token' },
      },
      required: ['env'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        app_id: { type: 'string' },
        project_id: { type: 'string' },
        is_frozen: { type: 'boolean' },
        freeze_until: { type: ['string', 'null'] },
        governance: { type: 'object' },
      },
    },
    effects: { local: 'none', remote: 'write' },
    auth: 'required',
    risk: 'medium',
    permissions: ['dashboard.write'],
    confirmation: 'none',
    mayIncurCost: false,
    supports: { dryRun: true, async: false, resume: false },
    outputMode: 'json',
    useWhen: ['Freezing autonomous site mutations during a growth experiment observation window or clearing an active freeze'],
    avoidWhen: [],
    examples: [
      'aisaaskit project freeze my-app --until 2026-12-31T00:00:00Z --reason "Experiment observation window" --env production --json',
      'aisaaskit project freeze --project my-app --clear --env production --json',
    ],
  }

  registry.register(
    APP_FREEZE_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
      if (envRaw !== 'sandbox' && envRaw !== 'production') {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: 'project freeze requires --env <sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const env = envRaw

      const appId = ctx.positionals[0]?.trim() || getStringFlag(ctx.flags, 'project')?.trim() || ctx.project
      if (!appId) {
        throw new CliExecutionError({
          code: 'MISSING_APP_ID',
          category: 'args',
          reason: 'project freeze requires <project> or --project <id>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const clear = getBooleanFlag(ctx.flags, 'clear')
      const until = getStringFlag(ctx.flags, 'until')?.trim()
      const reason = getStringFlag(ctx.flags, 'reason')?.trim()

      if (!clear && !until) {
        throw new CliExecutionError({
          code: 'MISSING_FREEZE_UNTIL',
          category: 'args',
          reason: 'project freeze requires --until <ISO-date> (or pass --clear to unfreeze).',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const endpointPath = controlApiPath(`/projects/${encodeURIComponent(appId)}/freeze`)
      const bodyPayload: Record<string, unknown> = clear
        ? { unfreeze: true, freeze_until: null, ...(reason ? { reason } : {}) }
        : { freeze_until: until, unfreeze: false, ...(reason ? { reason } : {}) }

      if (ctx.dryRun) {
        return okResult(
          APP_FREEZE_SPEC.id,
          {
            dry_run: true,
            app_id: appId,
            project_id: appId,
            env,
            action: clear ? 'unfreeze' : 'freeze',
            is_frozen: !clear,
            freeze_until: clear ? null : until,
            endpoint: endpointPath,
            payload: bodyPayload,
          },
          { verdict: 'passed' },
        )
      }

      const creds = resolveControlPlaneCredentials(env)
      const rawBaseUrl = (getStringFlag(ctx.flags, 'url') ?? creds.dashboardUrl ?? '').trim()
      const token = (getStringFlag(ctx.flags, 'token') ?? creds.token ?? resolveDashboardAuthToken() ?? '').trim()
      if (!rawBaseUrl) {
        throw authRequiredError({
          env,
          legacyCode: 'DASHBOARD_URL_MISSING',
          missing: token ? ['url'] : ['url', 'token'],
        })
      }
      const baseUrl = assertSecureConsoleUrl(rawBaseUrl, {
        allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
      })
      if (!token) {
        throw authRequiredError({ env, legacyCode: 'DASHBOARD_TOKEN_MISSING', missing: ['token'] })
      }

      const activeWs = resolveActiveWorkspaceId(getStringFlag(ctx.flags, 'workspace'), {
        contextName: getStringFlag(ctx.flags, 'context'),
      })
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': `aisaas-cli/${CLI_VERSION}`,
        ...(activeWs ? { 'X-Workspace-Id': activeWs } : {}),
      }
      const requestId = attachIdempotentRequestHeaders(headers, 'POST')
      const retryDelays = resolveWriteRetryDelaysMs()

      let res: Response | undefined
      let rawRespText = ''
      let parsedResp: Record<string, unknown> = {}
      let attempts = 0
      for (let attempt = 0; ; attempt++) {
        attempts = attempt + 1
        try {
          res = await fetch(`${baseUrl}${endpointPath}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyPayload),
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
          })
        } catch (err) {
          if (attempt < retryDelays.length) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt] ?? 3000))
            continue
          }
          throw new CliExecutionError({
            code: 'DASHBOARD_UNREACHABLE',
            category: 'remote',
            reason: `Failed to reach ${baseUrl}${endpointPath}: ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
            details: { attempts, request_id: requestId },
          })
        }

        rawRespText = await res.text().catch(() => '')
        parsedResp = {}
        if (rawRespText.trim()) {
          try {
            const json = JSON.parse(rawRespText) as unknown
            if (json && typeof json === 'object' && !Array.isArray(json)) {
              parsedResp = json as Record<string, unknown>
            }
          } catch {
            // ignore non-json error body
          }
        }

        if (
          !res.ok &&
          attempt < retryDelays.length &&
          isRetryableHttp5xxResponse(
            res.status,
            Object.keys(parsedResp).length > 0 ? parsedResp : rawRespText,
            res.headers,
            { allowPlain5xx: true },
          )
        ) {
          await new Promise((r) => setTimeout(r, retryDelays[attempt] ?? 3000))
          continue
        }
        break
      }

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw createConsoleAuthHttpError({
            status: res.status,
            env,
            endpoint: endpointPath,
            body: Object.keys(parsedResp).length > 0 ? parsedResp : rawRespText,
          })
        }
        const detail = extractCleanConsoleMessage(
          Object.keys(parsedResp).length > 0 ? parsedResp : rawRespText,
        )
        throw new CliExecutionError({
          code: 'APP_FREEZE_FAILED',
          category: 'remote',
          reason: detail
            ? `AISaaS Console returned HTTP ${res.status} from ${endpointPath}: ${detail}`
            : `AISaaS Console returned HTTP ${res.status} from ${endpointPath}.`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: res.status >= 500,
          details: { attempts, request_id: requestId },
        })
      }

      const governance =
        parsedResp.governance && typeof parsedResp.governance === 'object'
          ? (parsedResp.governance as Record<string, unknown>)
          : undefined
      const isFrozen =
        typeof governance?.is_frozen === 'boolean' ? governance.is_frozen : !clear
      const effectiveUntil =
        governance && 'freeze_until' in governance
          ? (governance.freeze_until as string | null)
          : clear
            ? null
            : (until ?? null)

      return okResult(
        APP_FREEZE_SPEC.id,
        {
          ok: true,
          app_id: appId,
          project_id: appId,
          env,
          action: clear ? 'unfreeze' : 'freeze',
          is_frozen: isFrozen,
          freeze_until: effectiveUntil,
          ...parsedResp,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  const APP_LOGS_SPEC: CommandSpec = {
    id: 'project.logs',
    path: ['project', 'logs'],
    summary:
      'Read Control Plane CLI LoopLogs or local JSONL logs (not Cloudflare Worker live runtime tail; use `wrangler tail` for Worker stdout/exceptions), or aggregate error groups and open findings (--errors)',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
        dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
        file: { type: 'string', description: 'Optional path to local JSONL log file' },
        local: {
          type: 'boolean',
          description: 'Read local JSONL logs offline without authenticating or querying AISaaS Console',
        },
        env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
        level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] },
        errors: {
          type: 'boolean',
          description: 'Aggregate recurring error groups via /v1/projects/:app/environments/:env/errors or local logs.jsonl',
        },
        failures: {
          type: 'boolean',
          description:
            'Normalize remote LoopLogs and local logs.jsonl entries, filter failing runs, and include a unified failure_summary (by_code + slowest_commands)',
        },
        days: { type: 'string', description: 'Lookback window in days when --errors is set (default: 7)' },
        limit: { type: 'string', description: 'Max number of log entries to return (default: 100)' },
        url: { type: 'string', description: 'Optional Control Plane base URL override' },
        token: { type: 'string', description: 'Optional Control Plane API bearer token override' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['remote_dashboard', 'local_state'] },
        log_source: { type: 'string' },
        worker_runtime_logs_hint: { type: 'string' },
        count: { type: 'number' },
        entries: { type: 'array' },
        failure_summary: { type: 'object' },
        total_errors: { type: 'number' },
        runtime_error_groups_count: { type: 'number' },
        open_findings_count: { type: 'number' },
        total_issues: { type: 'number' },
        groups: { type: 'array' },
      },
    },
    effects: { local: 'read', remote: 'read' },
    auth: 'required',
    risk: 'low',
    permissions: ['logs.read'],
    confirmation: 'none',
    mayIncurCost: false,
    supports: { dryRun: false, async: false, resume: false },
    outputMode: 'jsonl',
    useWhen: [
      'Inspecting local or remote AISaaS Console structured runtime and loop logs',
      'Aggregating recurring runtime error groups with --errors',
    ],
    avoidWhen: [],
    examples: [
      'aisaaskit project logs --level error --json',
      'aisaaskit project logs --project my-app --env sandbox --limit 50 --json',
      'aisaaskit project logs --project my-app --errors --days 7 --env production --json',
      'aisaaskit project logs --format jsonl',
    ],
  }

  registry.register(
    APP_LOGS_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const explicitFile = getStringFlag(ctx.flags, 'file')
      const appId = getStringFlag(ctx.flags, 'project')?.trim() || ctx.project
      const envRaw = getStringFlag(ctx.flags, 'env') ?? ctx.env
      const errorsMode = getBooleanFlag(ctx.flags, 'errors')
      const notices: string[] = []

      let remoteTarget: {
        appId: string
        env: 'sandbox' | 'production'
        dashboardUrl: string
        token: string
      } | null = null
      let localOnlyAuthEnv: string | null = null

      const localOnly = getBooleanFlag(ctx.flags, 'local')

      if (!localOnly && !explicitFile && appId && (envRaw === 'sandbox' || envRaw === 'production')) {
        const creds = resolveControlPlaneCredentials(envRaw)
        const explicitUrlFlag = getStringFlag(ctx.flags, 'url')?.trim()
        const rawDashboardUrl = (explicitUrlFlag ?? creds.dashboardUrl ?? '').trim()
        const resolvedToken = (
          getStringFlag(ctx.flags, 'token') ??
          creds.token ??
          resolveDashboardAuthToken() ??
          ''
        ).trim()
        if (rawDashboardUrl) {
          const safeDashboardUrl = assertSecureConsoleUrl(rawDashboardUrl, {
            allowInsecureHttp: getBooleanFlag(ctx.flags, 'allow-insecure-http'),
          })
          if (!resolvedToken) {
            if (explicitUrlFlag) {
              throw authRequiredError({
                env: envRaw,
                legacyCode: 'DASHBOARD_TOKEN_MISSING',
                missing: ['token'],
              })
            }
            localOnlyAuthEnv = envRaw
            notices.push(authRequiredLocalOnlyNotice(envRaw))
          } else {
            remoteTarget = {
              appId,
              env: envRaw,
              dashboardUrl: safeDashboardUrl,
              token: resolvedToken,
            }
          }
        } else {
          localOnlyAuthEnv = envRaw
          notices.push(authRequiredLocalOnlyNotice(envRaw))
        }
      }

      if (errorsMode) {
        if (remoteTarget) {
          const endpoint = projectApiPath(remoteTarget.appId, remoteTarget.env, '/errors')
          const url = new URL(endpoint, remoteTarget.dashboardUrl)
          const daysFlag = getStringFlag(ctx.flags, 'days')
          if (daysFlag && Number.isFinite(Number(daysFlag)) && Number(daysFlag) > 0) {
            url.searchParams.set('days', String(Math.floor(Number(daysFlag))))
          }
          const headers: Record<string, string> = {
            Accept: 'application/json',
            Authorization: `Bearer ${remoteTarget.token}`,
          }

          try {
            const res = await fetch(url.toString(), {
              headers,
              redirect: 'error',
              signal: AbortSignal.timeout(15_000),
            })
            if (res.ok) {
              const body = (await res.json()) as {
                days?: number
                window_from?: string
                window_to?: string
                generated_at?: string
                snapshot_health?: unknown
                mcp_errors?: { err?: number; real_server_errors?: number } | null
                event_failures?: Array<{
                  event_name?: string
                  error_code?: string | null
                  path?: string | null
                  cnt?: number
                  unique_visitors?: number
                }>
                snapshot_error_breakdown?: Array<Record<string, unknown>>
                open_findings?: Array<Record<string, unknown>>
              }
              const eventFailures = Array.isArray(body.event_failures) ? body.event_failures : []
              const groups = eventFailures
                .map((ef) => ({
                  code: String(ef.error_code ?? ef.event_name ?? 'UNKNOWN_ERROR'),
                  message: `${ef.event_name ?? 'error'}${ef.path ? ` (${ef.path})` : ''}`,
                  count: Number(ef.cnt ?? 0),
                  unique_visitors: Number(ef.unique_visitors ?? 0),
                  path: ef.path ?? null,
                  last_seen: body.generated_at ?? null,
                }))
                .sort((a, b) => b.count - a.count)
              const eventErrorTotal = groups.reduce((acc, g) => acc + g.count, 0)
              const mcpErrTotal =
                typeof body.mcp_errors?.real_server_errors === 'number'
                  ? body.mcp_errors.real_server_errors
                  : 0
              const openFindings = Array.isArray(body.open_findings) ? body.open_findings : []
              const runtimeErrorTotal = eventErrorTotal + mcpErrTotal
              const openFindingsCount = openFindings.length
              const runtimeErrorGroupsCount = groups.length
              const totalIssues = runtimeErrorTotal + openFindingsCount
              const errorNotices: string[] = []
              if (openFindingsCount > 0) {
                errorNotices.push(
                  runtimeErrorTotal === 0
                    ? `total_errors=0 counts runtime/MCP error events only; ${openFindingsCount} active open_findings exist (total_issues=${totalIssues}). Inspect open_findings or run \`wrangler tail\` for live Cloudflare Worker runtime logs.`
                    : `${openFindingsCount} active open_findings exist alongside ${runtimeErrorTotal} runtime/MCP error(s) across ${runtimeErrorGroupsCount} group(s) (total_issues=${totalIssues}).`,
                )
              }
              return okResult(
                APP_LOGS_SPEC.id,
                {
                  source: 'remote_dashboard',
                  log_source: 'control_plane_errors',
                  worker_runtime_logs_hint:
                    'Aggregates Control Plane error events, MCP errors, and open findings; for live Cloudflare Worker runtime stdout/exceptions, run `wrangler tail`.',
                  app_id: remoteTarget.appId,
                  project_id: remoteTarget.appId,
                  env: remoteTarget.env,
                  endpoint,
                  days: body.days ?? 7,
                  window_from: body.window_from ?? null,
                  window_to: body.window_to ?? null,
                  total_errors: runtimeErrorTotal,
                  runtime_error_groups_count: runtimeErrorGroupsCount,
                  open_findings_count: openFindingsCount,
                  total_issues: totalIssues,
                  groups,
                  event_failures: eventFailures,
                  mcp_errors: body.mcp_errors ?? null,
                  open_findings: openFindings,
                  snapshot_health: body.snapshot_health ?? null,
                  snapshot_error_breakdown: Array.isArray(body.snapshot_error_breakdown)
                    ? body.snapshot_error_breakdown
                    : [],
                },
                {
                  jsonlItems: groups,
                  ...(errorNotices.length > 0 ? { notices: errorNotices } : {}),
                },
              )
            }
            notices.push(
              `Remote AISaaS Console query (${endpoint}) returned HTTP ${res.status}; fell back to local state.`,
            )
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            notices.push(
              `Remote AISaaS Console query (${endpoint}) unavailable (${msg}); fell back to local state.`,
            )
          }
        }

        const file = resolveLocalLogFilePath(dir, explicitFile, 'logs.jsonl')
        const entries = readJsonlRecords<Record<string, unknown>>(file).filter(
          (e) => String(e.level ?? '').toLowerCase() === 'error' || Boolean(e.error),
        )

        const grouped = new Map<
          string,
          { code: string; message: string; count: number; last_seen: string | null }
        >()
        for (const e of entries) {
          const code = String(e.code ?? 'UNKNOWN_ERROR')
          const message = String(e.message ?? e.error ?? '')
          const key = `${code}::${message}`
          const ts =
            typeof e.timestamp === 'string'
              ? e.timestamp
              : typeof e.created_at === 'string'
                ? e.created_at
                : null
          const prev = grouped.get(key)
          if (prev) {
            prev.count++
            if (ts) prev.last_seen = ts
          } else {
            grouped.set(key, { code, message, count: 1, last_seen: ts })
          }
        }

        const groups = Array.from(grouped.values()).sort((a, b) => b.count - a.count)
        return okResult(
          APP_LOGS_SPEC.id,
          {
            source: 'local_state',
            log_source: 'local_cli_logs',
            worker_runtime_logs_hint:
              'Aggregates local CLI JSONL error records; for live Cloudflare Worker runtime stdout/exceptions, run `wrangler tail`.',
            file,
            total_errors: entries.length,
            runtime_error_groups_count: groups.length,
            open_findings_count: 0,
            total_issues: entries.length,
            groups,
          },
          {
            jsonlItems: groups,
            notices,
            ...(localOnlyAuthEnv ? { verdict: 'inconclusive' as const } : {}),
          },
        )
      }

      const level = getStringFlag(ctx.flags, 'level')
      const failuresMode = getBooleanFlag(ctx.flags, 'failures')
      const limitRaw = Number(getStringFlag(ctx.flags, 'limit') ?? '100')
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 100

      if (remoteTarget) {
        const endpoint = controlApiPath('/loop-logs')
        const url = new URL(endpoint, remoteTarget.dashboardUrl)
        url.searchParams.set('project_id', remoteTarget.appId)
        url.searchParams.set('env', remoteTarget.env)
        url.searchParams.set('limit', String(limit))
        const headers: Record<string, string> = {
          Accept: 'application/json',
          Authorization: `Bearer ${remoteTarget.token}`,
        }

        try {
          const res = await fetch(url.toString(), {
            headers,
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
          })
          if (res.ok) {
            const body = (await res.json()) as
              | {
                  logs?: unknown[]
                  entries?: unknown[]
                  data?: unknown[]
                }
              | unknown[]
            const rawList = Array.isArray(body)
              ? body
              : Array.isArray(body.logs)
                ? body.logs
                : Array.isArray(body.entries)
                  ? body.entries
                  : Array.isArray(body.data)
                    ? body.data
                    : []
            let entries = rawList.filter(
              (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
            )
            if (level) {
              const wanted = level.toLowerCase()
              entries = entries.filter((e) => deriveLogEntryLevel(e) === wanted)
            }
            const failureSummaryData = failuresMode ? summarizeLogFailures(entries) : null
            const returnedEntries = failureSummaryData
              ? failureSummaryData.entries.slice(-limit)
              : entries.slice(-limit)
            return okResult(
              APP_LOGS_SPEC.id,
              {
                source: 'remote_dashboard',
                log_source: 'control_plane_loop_logs',
                worker_runtime_logs_hint:
                  'Returns Control Plane CLI LoopLogs (/v1/control/loop-logs), not Cloudflare Worker runtime stdout/exceptions. For live Worker runtime logs, run `wrangler tail`.',
                app_id: remoteTarget.appId,
                project_id: remoteTarget.appId,
                env: remoteTarget.env,
                endpoint,
                count: returnedEntries.length,
                entries: returnedEntries,
                ...(failureSummaryData ? { failure_summary: failureSummaryData.failure_summary } : {}),
              },
              {
                jsonlItems: returnedEntries,
                notices: [
                  'Showing Control Plane CLI LoopLogs (log_source=control_plane_loop_logs), not Cloudflare Worker runtime logs. Run `wrangler tail` for live Worker stdout/exceptions.',
                ],
              },
            )
          }
          notices.push(
            `Remote AISaaS Console query (${endpoint}) returned HTTP ${res.status}; fell back to local state.`,
          )
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          notices.push(
            `Remote AISaaS Console query (${endpoint}) unavailable (${msg}); fell back to local state.`,
          )
        }
      }

      const file = resolveLocalLogFilePath(dir, explicitFile, 'logs.jsonl')
      let entries = readJsonlRecords<Record<string, unknown>>(file)
      if (level) {
        entries = entries.filter(
          (e) => String(e.level ?? '').toLowerCase() === level.toLowerCase(),
        )
      }
      const failureSummaryData = failuresMode ? summarizeLogFailures(entries) : null
      let returnedEntries: Array<Record<string, unknown>> = failureSummaryData
        ? failureSummaryData.entries
        : entries
      if (Number.isFinite(limit) && limit > 0) {
        returnedEntries = returnedEntries.slice(-limit)
      }

      return okResult(
        APP_LOGS_SPEC.id,
        {
          source: 'local_state',
          log_source: 'local_cli_logs',
          worker_runtime_logs_hint:
            'Reads local CLI JSONL logs, not Cloudflare Worker runtime stdout/exceptions. For live Worker runtime logs, run `wrangler tail`.',
          file,
          count: returnedEntries.length,
          entries: returnedEntries,
          ...(failureSummaryData ? { failure_summary: failureSummaryData.failure_summary } : {}),
        },
        {
          jsonlItems: returnedEntries,
          notices,
          ...(localOnlyAuthEnv ? { verdict: 'inconclusive' as const } : {}),
        },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  // SDK version policy commands are registered under `console policy *` in index.ts
}
