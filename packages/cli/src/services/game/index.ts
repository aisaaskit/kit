import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, extname, join, relative, resolve } from 'node:path'
import {
  EXIT_CODES,
  type CliEnvelope,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandRegistry } from '../../core/registry.js'
import { scaffoldGame, syncGameSitemapXml, type AddGameInput } from './add.js'
import {
  ANY_AD_MARKER_PATTERN,
  auditAdsConfig,
  KIDS_SCHOOL_PATH_PATTERN,
  type AdsAuditInput,
  type PageAdArtifact,
} from './ads.js'
import {
  buildGame,
  measureDirectoryPackageBytes,
  resolveGameProjectDir,
  type BuildGameOptions,
  type BuildGameResult,
} from './build.js'
import { GAME_COMMAND_SPECS } from './commands.js'
import {
  PACK_IGNORED_DIRS,
  packGameForChannel,
  shouldStripPortalJunkFile,
  stripSiteShellAndExternalFonts,
  summarizePackedFiles,
  type PackGameInput,
} from './pack.js'
import {
  checkPolicyCompliance,
  diffPolicyPack,
  loadBuiltinPolicyPack,
  PolicyPackSchema,
  recordRejectionFeedback,
  type GameComplianceContext,
  type PolicyPack,
} from './policy.js'
import { publishGame, type PublishGameRequest } from './publish.js'
import {
  resolveConfiguredPreviewUploader,
  type ResolvePreviewUploaderOptions,
} from './preview-uploader.js'
import {
  fetchRemoteAdTelemetry,
  type RemoteDashboardFetcher,
} from './remote-telemetry.js'
import {
  AdProviderSchema,
  isMiniGameChannel,
  PolicyChannelSchema,
  type AdProvider,
  type GameCatalog,
  type GameRegistryEntry,
  type PolicyChannel,
} from '@aisaaskit/game-sdk'
import {
  collectLivePlaytestEvidence,
  evaluatePlaytestReport,
  normalizePlaytestEvidenceFile,
  resolvePlayTargetUrl,
  samplePngBufferColors,
  samplePrimaryCanvasInPage,
  startEphemeralGameServer,
  type PlaytestEvidence,
  type PlaytestScript,
} from './playtest.js'
import {
  detectOrphanGames,
  validateGameWalkthrough,
  type ViewportCheck,
  type WalkthroughEvidence,
} from './walkthrough.js'

export * from './add.js'
export * from './build.js'
export * from './ads.js'
export * from './pack.js'
export * from './walkthrough.js'
export * from './playtest.js'
export * from './policy.js'
export * from './publish.js'
export * from './preview-uploader.js'
export * from './remote-telemetry.js'
export { GAME_COMMAND_SPECS } from './commands.js'

export const commandSpecs: CommandSpec[] = [...GAME_COMMAND_SPECS]

const VALID_GAME_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/

function isValidGameSlug(slug: string): boolean {
  return VALID_GAME_SLUG_RE.test(slug)
}

function invalidSlugEnvelope(commandId: string, slug: string): CliEnvelope<unknown> {
  return {
    schema_version: 1,
    command_id: commandId,
    ok: false,
    status: 'failed',
    verdict: 'not_applicable',
    data: null,
    error: {
      code: 'INVALID_SLUG',
      category: 'args',
      reason: `Invalid game slug "${slug}". Expected lowercase kebab-case matching /^[a-z0-9][a-z0-9-]*$/.`,
      retryable: false,
      exit_code: EXIT_CODES.INVALID_ARGS,
    },
    notices: [],
  }
}

function resolveNumericFlag(raw: unknown, fallback?: number): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function executeGameCommand(
  commandId: string,
  input: Record<string, unknown>,
): CliEnvelope<unknown> {
  switch (commandId) {
    case 'game.add': {
      const slug = String(input.slug ?? '')
      if (!isValidGameSlug(slug)) {
        return invalidSlugEnvelope(commandId, slug)
      }
      const res = scaffoldGame(input as unknown as AddGameInput)
      return {
        schema_version: 1,
        command_id: commandId,
        ok: true,
        status: 'completed',
        verdict: 'passed',
        data: {
          slug: res.slug,
          engine: res.engine,
          filesCreated: Object.keys(res.files),
          registryUpdated: true,
          updatedCatalog: res.updatedCatalog,
        },
        error: null,
        notices: [],
      }
    }
    case 'game.build': {
      const raw = input as Record<string, unknown>
      const slug = String(raw.slug ?? '')
      if (!isValidGameSlug(slug)) {
        return invalidSlugEnvelope(commandId, slug)
      }
      const rawChannelAppId =
        raw['channel-app-id'] ?? raw.channelAppId ?? raw['app-id'] ?? raw.appId
      const resolvedAppId = typeof rawChannelAppId === 'string' ? rawChannelAppId : undefined
      const dryRun = isTruthyFlag(raw.dryRun) || isTruthyFlag(raw['dry-run'])
      if (dryRun) {
        const engine = String(raw.engine ?? 'html5') as BuildGameOptions['engine']
        const target = String(raw.target ?? 'web') as BuildGameOptions['target']
        const baseProjectDir = typeof raw.projectDir === 'string' ? raw.projectDir : process.cwd()
        const effectiveProjectDir = resolveGameProjectDir(baseProjectDir, slug, engine)
        const outDir =
          typeof raw.outDir === 'string' ? raw.outDir : join(effectiveProjectDir, 'build', target)
        return {
          schema_version: 1,
          command_id: commandId,
          ok: true,
          status: 'completed',
          verdict: 'passed',
          data: {
            ok: true,
            exitCode: EXIT_CODES.OK,
            slug,
            engine,
            target,
            outDir,
            dryRun: true,
            attempts: 0,
            bytes: 0,
            mainBytes: 0,
            subpackageBytes: 0,
            totalBytes: 0,
            mb: '0.00',
            budget: null,
            totalBudget: null,
            xhsShimInjected: false,
            integrity: null,
            error: null,
          },
          error: null,
          notices: ['Dry-run mode: skipped game build execution and disk writes.'],
        }
      }
      const res = buildGame({
        ...(input as unknown as BuildGameOptions),
        ...(resolvedAppId ? { appId: resolvedAppId } : {}),
      })
      return {
        schema_version: 1,
        command_id: commandId,
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        verdict: res.ok ? 'passed' : 'failed',
        data: res,
        error: res.ok
          ? null
          : {
              code:
                (res.budget && !res.budget.pass) || (res.totalBudget && !res.totalBudget.pass)
                  ? 'PACKAGE_BUDGET_EXCEEDED'
                  : 'GAME_BUILD_FAILED',
              category: 'build',
              reason: res.error ?? 'Game build failed',
              retryable: false,
              exit_code: res.exitCode,
            },
        notices: [],
      }
    }
    case 'game.pack': {
      const raw = input as Record<string, unknown>
      const slug = String(raw.slug ?? '')
      if (!isValidGameSlug(slug)) {
        return invalidSlugEnvelope(commandId, slug)
      }
      if (!raw.files && typeof raw.sourceDir === 'string' && !existsSync(raw.sourceDir)) {
        const channelStr = String(raw.channel ?? 'playgama')
        const hintTarget = isMiniGameChannel(channelStr) ? channelStr : 'web'
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: {
            slug,
            channel: channelStr,
            sourceDir: raw.sourceDir,
          },
          error: {
            code: 'BUILD_OUTPUT_MISSING',
            category: 'pack',
            reason: `Build output directory not found for "${slug}": ${raw.sourceDir}`,
            hint: `Run aisaaskit game build --slug ${slug} --target ${hintTarget} or pnpm build first`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }
      const injectBridge =
        isTruthyFlag(raw.injectBridge) || isTruthyFlag(raw['inject-bridge'])
      const res = packGameForChannel({
        ...(input as unknown as PackGameInput),
        ...(injectBridge ? { injectBridge: true } : {}),
      })
      const fileSummary = summarizePackedFiles(res.files)
      const maxViolations = 50
      const cappedViolations = res.compliance.violations.slice(0, maxViolations)
      return {
        schema_version: 1,
        command_id: commandId,
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        verdict: res.ok ? 'passed' : 'failed',
        data: {
          ok: res.ok,
          exitCode: res.exitCode,
          slug: res.slug,
          channel: res.channel,
          bytes: res.totalBytes,
          mainBytes: res.mainBytes,
          subpackageBytes: res.subpackageBytes,
          totalBytes: res.totalBytes,
          total_bytes: fileSummary.total_bytes,
          file_count: fileSummary.file_count,
          files: fileSummary.files,
          sample_files: fileSummary.sample_files,
          files_truncated: fileSummary.truncated,
          compliance: {
            ...res.compliance,
            violation_count: res.compliance.violations.length,
            violations: cappedViolations,
            violations_truncated: res.compliance.violations.length > maxViolations,
          },
          violations: cappedViolations,
          writtenToDir: res.writtenToDir,
          zipBytes: res.zipBytes,
          zip_bytes: res.zipBytes,
          writtenZipPath: res.writtenZipPath,
          zip_path: res.writtenZipPath,
        },
        error: res.ok
          ? null
          : {
              code: 'CHANNEL_COMPLIANCE_FAILED',
              category: 'pack',
              reason: `Channel compliance gate failed with ${res.compliance.violations.length} violation(s)`,
              retryable: false,
              exit_code: res.exitCode,
            },
        notices: [],
      }
    }
    case 'game.walkthrough': {
      const raw = input as Record<string, unknown>
      const slug = String(raw.slug ?? '')
      if (!isValidGameSlug(slug)) {
        return invalidSlugEnvelope(commandId, slug)
      }
      const maxGameReadyMs = resolveNumericFlag(raw['max-game-ready-ms'] ?? raw.maxGameReadyMs)
      const res = validateGameWalkthrough(
        input as unknown as WalkthroughEvidence,
        maxGameReadyMs !== undefined ? { maxGameReadyMs } : {},
      )
      return {
        schema_version: 1,
        command_id: commandId,
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        verdict: res.verdict,
        data: {
          ...res,
          orphanSlugs: res.graphReport?.unreachableSlugs ?? [],
        },
        error: res.ok
          ? null
          : {
              code: 'GAME_WALKTHROUGH_FAILED',
              category: 'gate',
              reason: `Game walkthrough failed (${res.failed} assertion(s) failed for "${res.slug}")`,
              retryable: false,
              exit_code: res.exitCode,
            },
        notices: [],
      }
    }

    case 'game.playtest': {
      const raw = input as Record<string, unknown>
      const slug = String(raw.slug ?? '')
      if (!isValidGameSlug(slug)) {
        return invalidSlugEnvelope(commandId, slug)
      }
      const minFps = resolveNumericFlag(raw['min-fps'] ?? raw.minFps)
      const res = evaluatePlaytestReport(
        input as unknown as PlaytestEvidence,
        minFps !== undefined ? { minFps } : {},
      )
      return {
        schema_version: 1,
        command_id: commandId,
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        verdict: res.verdict,
        data: res,
        error: res.ok
          ? null
          : {
              code: 'GAME_PLAYTEST_FAILED',
              category: 'gate',
              reason: `Game playtest failed (${res.failed} assertion(s) failed for "${res.slug}")`,
              retryable: false,
              exit_code: res.exitCode,
            },
        notices: [],
      }
    }
    case 'game.ads.audit': {
      const res = auditAdsConfig(input as unknown as AdsAuditInput)
      return {
        schema_version: 1,
        command_id: commandId,
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        verdict: res.verdict,
        data: res,
        error: res.ok
          ? null
          : {
              code: 'ADS_AUDIT_FAILED',
              category: 'gate',
              reason: `Ads audit failed with ${res.findings.filter((f) => f.severity === 'error').length} error(s)`,
              retryable: false,
              exit_code: EXIT_CODES.GATE_FAILED,
            },
        notices: [],
      }
    }
    case 'game.policy.sync': {
      const channel = PolicyChannelSchema.parse(input.channel)
      const latest = loadBuiltinPolicyPack(channel)
      const previous = (input.previousPack as PolicyPack | undefined) ?? latest
      const diff = diffPolicyPack(previous, latest)
      return {
        schema_version: 1,
        command_id: commandId,
        ok: true,
        status: 'completed',
        verdict: 'passed',
        data: { channel, pack: latest, diff },
        error: null,
        notices: [],
      }
    }
    case 'game.policy.check': {
      const slug = String(input.slug ?? '')
      if (!isValidGameSlug(slug)) {
        return invalidSlugEnvelope(commandId, slug)
      }
      const channel = PolicyChannelSchema.parse(input.channel) as PolicyChannel
      const pack = (input.policyPack as PolicyPack | undefined) ?? loadBuiltinPolicyPack(channel)
      const res = checkPolicyCompliance(input as unknown as GameComplianceContext, pack)
      return {
        schema_version: 1,
        command_id: commandId,
        ok: res.ok,
        status: res.ok ? 'completed' : 'failed',
        verdict: res.verdict,
        data: res,
        error: res.ok
          ? null
          : {
              code: 'POLICY_CHECK_FAILED',
              category: 'policy',
              reason: `${res.failedRules.length} policy rule(s) failed for ${channel}`,
              retryable: false,
              exit_code: res.exitCode,
            },
        notices: [],
      }
    }
    case 'game.publish': {
      const raw = input as Record<string, unknown>
      const slug = String(raw.slug ?? '')
      if (!isValidGameSlug(slug)) {
        return invalidSlugEnvelope(commandId, slug)
      }
      const dryRun = isTruthyFlag(raw.dryRun) || isTruthyFlag(raw['dry-run'])
      const bypassQualification =
        isTruthyFlag(raw.bypassQualification) || isTruthyFlag(raw['bypass-qualification'])
      const res = publishGame({
        ...(input as unknown as PublishGameRequest),
        dryRun,
        bypassQualification,
      })
      const publishNotices =
        res.ok && !res.dryRun && !res.uploaded && !res.uploaderConfigured && res.uploadGuidance
          ? [res.uploadGuidance]
          : []
      return {
        schema_version: 1,
        command_id: commandId,
        ok: res.ok,
        status: res.status,
        verdict: res.verdict,
        data: res,
        error: res.error
          ? {
              code: res.error.code,
              category: 'publish',
              reason: res.error.reason,
              hint: res.error.hint,
              retryable: false,
              exit_code: res.exitCode,
            }
          : null,
        notices: publishNotices,
      }
    }
    default:
      return {
        schema_version: 1,
        command_id: commandId,
        ok: false,
        status: 'failed',
        verdict: 'not_applicable',
        data: null,
        error: {
          code: 'UNKNOWN_COMMAND',
          category: 'cli',
          reason: `Unknown game plugin command: ${commandId}`,
          retryable: false,
          exit_code: EXIT_CODES.INVALID_ARGS,
        },
        notices: [],
      }
  }
}

interface CliPluginContext {
  cwd?: string
  app?: string
  project?: string
  env?: string
  projectDir?: string
  positionals?: string[]
  flags?: Record<string, unknown>
  dryRun?: boolean
}

function isTruthyFlag(val: unknown): boolean {
  if (val === true) return true
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase()
    return lower === 'true' || lower === '1' || lower === 'yes'
  }
  return false
}

function resolveDryRun(ctx: CliPluginContext, flags: Record<string, unknown>): boolean {
  return Boolean(ctx.dryRun === true || isTruthyFlag(flags['dry-run']) || isTruthyFlag(flags.dryRun))
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

function walkDirFiles(
  dir: string,
  exts: Set<string>,
  out: string[] = [],
  skipDirs: Set<string> = new Set(['node_modules', '.git', '.astro']),
): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir).sort()) {
    if (skipDirs.has(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkDirFiles(full, exts, out, skipDirs)
    } else if (exts.has(extname(entry))) {
      out.push(full)
    }
  }
  return out
}

function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

export function detectBlurPauseMuteInSource(source: string): boolean {
  const code = stripJsComments(source)
  const hasBlurOrVisibilityListener =
    /(?:addEventListener\s*\(\s*['"](?:blur|visibilitychange|pagehide)['"]|\bon(?:blur|visibilitychange|pagehide)\s*=|\.onPause\s*\()/i.test(
      code,
    )
  const hasPauseLogic =
    /(?:\b(?:setPaused|pauseGame|pauseLoop|onPause|data-game-paused)\b|\bpaused\s*=|\.\s*pause\s*\()/i.test(
      code,
    )
  const hasMuteLogic =
    /(?:\b(?:mute|muted|audioMuted|setMuted|setAudioMuted|muteAudio|data-audio-muted)\b|\baudioContext\s*\.\s*suspend\s*\(|\.\s*suspend\s*\(|\bgain\s*\.\s*value\s*=\s*0)/i.test(
      code,
    )
  return hasBlurOrVisibilityListener && hasPauseLogic && hasMuteLogic
}

const SOURCE_SCAN_EXTS = new Set(['.tsx', '.jsx', '.ts', '.js', '.astro', '.html'])
const TRUST_PAGE_SLUGS = ['about', 'privacy', 'terms', 'contact'] as const

interface PortalCatalogInfo {
  path: string
  relPath: 'content/games.json' | 'site/games.json'
  isSiteV2: boolean
  raw: Record<string, unknown> | null
}

function resolvePortalCatalogFile(projectDir: string): PortalCatalogInfo {
  const contentPath = resolve(projectDir, 'content', 'games.json')
  if (existsSync(contentPath)) {
    return {
      path: contentPath,
      relPath: 'content/games.json',
      isSiteV2: false,
      raw: readJsonSafe(contentPath),
    }
  }
  const sitePath = resolve(projectDir, 'site', 'games.json')
  if (existsSync(sitePath)) {
    const raw = readJsonSafe(sitePath)
    return {
      path: sitePath,
      relPath: 'site/games.json',
      isSiteV2: true,
      raw,
    }
  }
  return {
    path: contentPath,
    relPath: 'content/games.json',
    isSiteV2: false,
    raw: null,
  }
}

function isMultiGamePortalDir(projectDir: string): boolean {
  if (existsSync(resolve(projectDir, 'dist', 'games'))) return true
  if (existsSync(resolve(projectDir, 'site', 'games.json'))) return true
  const catalog = resolvePortalCatalogFile(projectDir).raw
  const games = Array.isArray(catalog?.games) ? catalog.games : []
  return games.length > 1
}

function resolveExistingGameDirs(projectDir: string, slug: string): string[] {
  if (!slug) return []
  return [
    resolve(projectDir, 'games', slug),
    resolve(projectDir, 'site', 'games', slug, 'play'),
    resolve(projectDir, 'dist', 'games', slug, 'play'),
    resolve(projectDir, 'dist', 'games', slug, 'baseline'),
  ].filter((d) => existsSync(d))
}

function detectBlurPauseMuteFromDisk(projectDir: string, slug: string): boolean {
  const gameDirs = resolveExistingGameDirs(projectDir, slug)
  const gameExts = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.html'])
  const gameSkip = new Set(['node_modules', '.git', '.astro', '.aisaas', '.wrangler', 'build', 'dist'])

  for (const gameDir of gameDirs) {
    const gameFiles = walkDirFiles(gameDir, gameExts, [], gameSkip)
    if (gameFiles.length === 0) continue
    const gameCorpus = gameFiles.map((f) => readFileSync(f, 'utf8')).join('\n')
    if (detectBlurPauseMuteInSource(gameCorpus)) return true
  }
  if (gameDirs.length > 0) return false

  // Standalone single-game project without `games/<slug>`
  const standaloneCandidates = ['main.js', 'game.js', 'index.html']
    .map((f) => resolve(projectDir, f))
    .filter((f) => existsSync(f))
  if (standaloneCandidates.length > 0) {
    const standaloneCorpus = standaloneCandidates.map((f) => readFileSync(f, 'utf8')).join('\n')
    if (detectBlurPauseMuteInSource(standaloneCorpus)) {
      return true
    }
  }

  // Fallback for portal-only / Vite React template apps (e.g. web/src/pages/GamePlayPage.tsx or src/)
  for (const srcDir of [resolve(projectDir, 'web', 'src'), resolve(projectDir, 'src')]) {
    const webFiles = walkDirFiles(srcDir, SOURCE_SCAN_EXTS)
    if (webFiles.length === 0) continue
    const webCorpus = webFiles.map((f) => readFileSync(f, 'utf8')).join('\n')
    if (detectBlurPauseMuteInSource(webCorpus)) {
      return true
    }
  }
  return false
}

function hasTrustPageRouteInCode(code: string, slug: string): boolean {
  const routePattern = new RegExp(
    `(?:===?|\\bcase\\b|path\\s*[:=]|\\.get\\s*\\()\\s*['"]\\/${slug}\\/?['"]|['"]\\/${slug}\\/?['"]\\s*:`,
    'i',
  )
  return routePattern.test(code)
}

export function detectTrustPagesFromDisk(projectDir: string): boolean {
  const pagesDirs = [
    resolve(projectDir, 'web', 'src', 'pages'),
    resolve(projectDir, 'src', 'pages'),
    resolve(projectDir, 'content', 'pages'),
  ]
  const routeFiles = [
    resolve(projectDir, 'server', 'index.ts'),
    resolve(projectDir, 'server', 'index.js'),
    resolve(projectDir, 'src', 'server', 'index.ts'),
    resolve(projectDir, 'web', 'src', 'App.tsx'),
    resolve(projectDir, 'web', 'src', 'App.jsx'),
    resolve(projectDir, 'web', 'src', 'App.ts'),
    resolve(projectDir, 'web', 'src', 'App.js'),
  ].filter((f) => existsSync(f))

  const routeCorpus = routeFiles.map((f) => stripJsComments(readFileSync(f, 'utf8'))).join('\n')

  return TRUST_PAGE_SLUGS.every((slug) => {
    const candidateSlugs = slug === 'contact' ? ['contact', 'support'] : [slug]
    for (const candidate of candidateSlugs) {
      for (const pagesDir of pagesDirs) {
        if (
          existsSync(resolve(pagesDir, candidate)) ||
          existsSync(resolve(pagesDir, `${candidate}.astro`)) ||
          existsSync(resolve(pagesDir, `${candidate}.tsx`)) ||
          existsSync(resolve(pagesDir, `${candidate}.jsx`)) ||
          existsSync(resolve(pagesDir, `${candidate}.html`))
        ) {
          return true
        }
      }
      if (
        existsSync(resolve(projectDir, 'public', candidate, 'index.html')) ||
        existsSync(resolve(projectDir, 'site', candidate, 'index.html')) ||
        existsSync(resolve(projectDir, 'site', `${candidate}.html`)) ||
        existsSync(resolve(projectDir, 'dist', candidate, 'index.html')) ||
        existsSync(resolve(projectDir, 'dist', `${candidate}.html`))
      ) {
        return true
      }
      if (routeCorpus.length > 0 && hasTrustPageRouteInCode(routeCorpus, candidate)) {
        return true
      }
    }
    return false
  })
}

function findAdsTxtPath(projectDir: string): string | null {
  const candidates = [
    resolve(projectDir, 'public', 'ads.txt'),
    resolve(projectDir, 'web', 'public', 'ads.txt'),
    resolve(projectDir, 'site', 'ads.txt'),
    resolve(projectDir, 'dist', 'ads.txt'),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

function detectXhsShimFromDisk(
  projectDir: string,
  slug: string,
  builtTargetDir: string | null,
): boolean {
  const candidates = [
    ...(builtTargetDir ? [resolve(builtTargetDir, 'game.js')] : []),
    resolve(projectDir, 'games', slug, 'build', 'xhs', 'game.js'),
    resolve(projectDir, 'games', slug, 'build', 'xiaohongshu', 'game.js'),
    resolve(projectDir, 'site', 'games', slug, 'play', 'build', 'xhs', 'game.js'),
    resolve(projectDir, 'site', 'games', slug, 'play', 'build', 'xiaohongshu', 'game.js'),
    resolve(projectDir, 'games', slug, 'game.js'),
    resolve(projectDir, 'site', 'games', slug, 'play', 'game.js'),
    resolve(projectDir, 'game.js'),
  ]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const content = readFileSync(file, 'utf8')
      if (content.includes('globalThis.wx = xhs')) {
        return true
      }
    } catch {
      // ignore unreadable file
    }
  }
  return false
}

function resolveDedicatedGameFiles(
  projectDir: string,
  slug: string,
  builtTargetDir: string | null,
): string[] {
  const gameCodeExts = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.html', '.htm'])
  const skipDirs = new Set(['node_modules', '.git', '.astro', '.aisaas', '.wrangler', 'build', 'dist'])
  const portalDist = resolve(projectDir, 'dist')

  // Prefer the dedicated built target dir if it belongs to the game (not portal root `dist/`)
  if (builtTargetDir && builtTargetDir !== portalDist && existsSync(builtTargetDir)) {
    const files = walkDirFiles(builtTargetDir, gameCodeExts, [], skipDirs)
    if (files.length > 0) return files
  }

  for (const gameDir of resolveExistingGameDirs(projectDir, slug)) {
    const files = walkDirFiles(gameDir, gameCodeExts, [], skipDirs)
    if (files.length > 0) return files
  }

  // Standalone single-game repository without `games/<slug>`
  const standalone = ['main.js', 'game.js', 'index.html']
    .map((f) => resolve(projectDir, f))
    .filter((f) => existsSync(f))
  return standalone
}

function detectGameBundleRisksFromDisk(
  projectDir: string,
  slug: string,
  builtTargetDir: string | null,
): { usesDirectLocalStorage: boolean; hasOutboundOrCrossPromo: boolean } {
  const files = resolveDedicatedGameFiles(projectDir, slug, builtTargetDir)
  let usesDirectLocalStorage = false
  let hasOutboundOrCrossPromo = false

  for (const file of files) {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const isHtml = /\.html?$/i.test(file)
    const cleaned = isHtml
      ? stripSiteShellAndExternalFonts(raw).replace(/<!--[\s\S]*?-->/g, '')
      : stripJsComments(raw)

    if (!usesDirectLocalStorage && /\blocalStorage\b/.test(cleaned)) {
      usesDirectLocalStorage = true
    }

    if (!hasOutboundOrCrossPromo) {
      const hasOutbound =
        /<a\b[^>]*\bhref=["']https?:\/\/[^"']+["'][^>]*>/i.test(cleaned) ||
        /\bwindow\.open\s*\(\s*["']https?:\/\//i.test(cleaned)
      const hasCrossPromo =
        /\bdata-cross-promo\b/i.test(cleaned) ||
        /\bclass=["'][^"']*(?:play-next|more-games|cross-promo)[^"']*["']/i.test(cleaned) ||
        /<a\b[^>]*\bhref=["']\/games\/[^"']+["']/i.test(cleaned)
      if (hasOutbound || hasCrossPromo) {
        hasOutboundOrCrossPromo = true
      }
    }

    if (usesDirectLocalStorage && hasOutboundOrCrossPromo) break
  }

  return { usesDirectLocalStorage, hasOutboundOrCrossPromo }
}

function detectKidsPageAdsFromDisk(
  projectDir: string,
  games: Array<Record<string, unknown>>,
): boolean {
  const distDir = resolve(projectDir, 'dist')
  const kidsSlugs = new Set(
    games
      .filter((g) => (g.kids === true || g.audience === 'kids') && typeof g.slug === 'string')
      .map((g) => String(g.slug).toLowerCase()),
  )

  if (existsSync(distDir)) {
    for (const htmlFile of walkDirFiles(distDir, new Set(['.html']))) {
      const rel = '/' + relative(distDir, htmlFile).replace(/\\/g, '/')
      const matchesKidsSlug = [...kidsSlugs].some((s) =>
        new RegExp(`(?:^|/)games/${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`, 'i').test(rel),
      )
      if (!KIDS_SCHOOL_PATH_PATTERN.test(rel) && !matchesKidsSlug) continue
      const html = readFileSync(htmlFile, 'utf8')
      if (ANY_AD_MARKER_PATTERN.test(html)) {
        return true
      }
    }
  }

  for (const kidsSlug of kidsSlugs) {
    const gameDir = resolve(projectDir, 'games', kidsSlug)
    if (!existsSync(gameDir)) continue
    for (const htmlFile of walkDirFiles(gameDir, new Set(['.html', '.htm']))) {
      const html = readFileSync(htmlFile, 'utf8')
      if (ANY_AD_MARKER_PATTERN.test(html)) {
        return true
      }
    }
  }

  return false
}

function pickQualificationFields(
  raw: unknown,
): Partial<GameComplianceContext> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: Partial<GameComplianceContext> = {}

  if (
    src.entityType === 'personal' ||
    src.entityType === 'enterprise' ||
    src.entityType === 'individual_business' ||
    src.entityType === 'none'
  ) {
    out.entityType = src.entityType
  }
  if (src.monetization === 'iaa' || src.monetization === 'iap' || src.monetization === 'free') {
    out.monetization = src.monetization
  }
  if (typeof src.hasIsbnLicense === 'boolean') out.hasIsbnLicense = src.hasIsbnLicense
  if (typeof src.hasSoftwareCopyright === 'boolean') out.hasSoftwareCopyright = src.hasSoftwareCopyright
  if (typeof src.hasIcpFiling === 'boolean') out.hasIcpFiling = src.hasIcpFiling
  if (typeof src.ageRating === 'string' && src.ageRating.trim().length > 0) {
    out.ageRating = src.ageRating.trim()
  }
  if (typeof src.hasPrivacyPopup === 'boolean') out.hasPrivacyPopup = src.hasPrivacyPopup
  if (typeof src.hasAntiAddiction === 'boolean') out.hasAntiAddiction = src.hasAntiAddiction
  if (typeof src.hasIncentivizedShare === 'boolean') out.hasIncentivizedShare = src.hasIncentivizedShare
  if (typeof src.firstSubmissionBatchSize === 'number' && Number.isFinite(src.firstSubmissionBatchSize)) {
    out.firstSubmissionBatchSize = src.firstSubmissionBatchSize
  }
  if (typeof src.socialAccountIsolated === 'boolean') out.socialAccountIsolated = src.socialAccountIsolated
  if (typeof src.usesAiAssets === 'boolean') out.usesAiAssets = src.usesAiAssets
  if (typeof src.aiDisclosed === 'boolean') out.aiDisclosed = src.aiDisclosed
  if (typeof src.itchNoPaymentsSelected === 'boolean') out.itchNoPaymentsSelected = src.itchNoPaymentsSelected
  if (src.customFlags && typeof src.customFlags === 'object' && !Array.isArray(src.customFlags)) {
    const flags: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(src.customFlags as Record<string, unknown>)) {
      if (typeof v === 'boolean') flags[k] = v
    }
    out.customFlags = flags
  }
  return out
}

function loadGameQualificationsFromDisk(
  projectDir: string,
  slug: string,
  channel: string | undefined,
  entry: Record<string, unknown> | undefined,
): Partial<GameComplianceContext> {
  const manifest = readJsonSafe(resolve(projectDir, '.aisaas', 'game-qualifications.json'))
  const merged: Partial<GameComplianceContext> = {}

  if (manifest) {
    Object.assign(merged, pickQualificationFields(manifest))
    Object.assign(merged, pickQualificationFields(manifest.defaults))
    if (channel && manifest.channels && typeof manifest.channels === 'object') {
      Object.assign(
        merged,
        pickQualificationFields((manifest.channels as Record<string, unknown>)[channel]),
      )
    }
    if (manifest.games && typeof manifest.games === 'object') {
      const gameObj = (manifest.games as Record<string, unknown>)[slug]
      Object.assign(merged, pickQualificationFields(gameObj))
      if (
        channel &&
        gameObj &&
        typeof gameObj === 'object' &&
        (gameObj as Record<string, unknown>).channels &&
        typeof (gameObj as Record<string, unknown>).channels === 'object'
      ) {
        Object.assign(
          merged,
          pickQualificationFields(
            ((gameObj as Record<string, unknown>).channels as Record<string, unknown>)[channel],
          ),
        )
      }
    }
  }

  if (entry) {
    Object.assign(merged, pickQualificationFields(entry))
    Object.assign(merged, pickQualificationFields(entry.qualifications))
  }

  return merged
}

function resolveBuiltTargetDir(projectDir: string, slug: string, channel?: string): string | null {
  const targetSubdirs =
    channel === 'wx'
      ? ['wx', 'wechatgame']
      : channel === 'tt'
        ? ['tt', 'bytedance']
        : channel === 'xhs'
          ? ['xhs', 'xiaohongshu']
          : ['web', 'web-mobile']

  const multiGame = isMultiGamePortalDir(projectDir)
  const candidates = [
    ...targetSubdirs.map((sub) => resolve(projectDir, 'games', slug, 'build', sub)),
    ...targetSubdirs.map((sub) => resolve(projectDir, 'site', 'games', slug, 'play', 'build', sub)),
    ...targetSubdirs.map((sub) => resolve(projectDir, '..', 'chaoschemy-cocos', 'games', slug, 'build', sub)),
    resolve(projectDir, 'games', slug, 'dist'),
    ...(!isMiniGameChannel(channel ?? '')
      ? [
          resolve(projectDir, 'site', 'games', slug, 'play', 'app'),
          resolve(projectDir, 'site', 'games', slug, 'play'),
          resolve(projectDir, 'dist', 'games', slug, 'play', 'app'),
          resolve(projectDir, 'dist', 'games', slug, 'play'),
          resolve(projectDir, 'dist', 'games', slug, 'baseline'),
        ]
      : []),
    ...(!multiGame ? [resolve(projectDir, 'dist')] : []),
    resolve(projectDir, 'games', slug),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function countVisibleHtmlWords(html: string): number {
  const text = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.split(/\s+/).filter(Boolean).length : 0
}

function computeThinPageRatioFromDisk(
  projectDir: string,
  games: Array<Record<string, unknown>>,
  hasTrustPages: boolean,
): number {
  const distDir = resolve(projectDir, 'dist')
  const htmlFiles = existsSync(distDir) ? walkDirFiles(distDir, new Set(['.html'])) : []
  const pageFiles = htmlFiles.filter((abs) => {
    const rel = relative(distDir, abs).replace(/\\/g, '/')
    return rel !== '404.html' && !/^google[a-f0-9]+\.html$/i.test(rel)
  })

  if (pageFiles.length > 0) {
    let thinCount = 0
    for (const file of pageFiles) {
      const rel = '/' + relative(distDir, file).replace(/\\/g, '/')
      const html = readFileSync(file, 'utf8')
      const isPlayRoute = /\/games\/[^/]+\/play(?:\/index\.html|\.html|\/)?$/i.test(rel)
      const isNoindex = /<meta\b[^>]*name=["']robots["'][^>]*content=["'][^"']*noindex/i.test(html)
      const words = countVisibleHtmlWords(html)
      if ((isPlayRoute && words < 80) || (!isNoindex && words < 60)) {
        thinCount += 1
      }
    }
    return Number((thinCount / pageFiles.length).toFixed(4))
  }

  // Fallback before `dist/` is built: compute ratio from real active routes & pages on disk
  const activeGames = games.filter((g) => g.archived !== true && typeof g.slug === 'string')
  const hasPlayRouteInCode =
    existsSync(resolve(projectDir, 'web', 'src', 'pages', 'GamePlayPage.tsx')) ||
    existsSync(resolve(projectDir, 'web', 'src', 'pages', 'games', '[slug]', 'play'))
  const hasGamesIndex =
    existsSync(resolve(projectDir, 'web', 'src', 'pages', 'GamesIndexPage.tsx')) ||
    existsSync(resolve(projectDir, 'web', 'src', 'pages', 'games', 'index.astro'))
  const hasToolsIndex =
    existsSync(resolve(projectDir, 'web', 'src', 'pages', 'ToolsIndexPage.tsx')) ||
    existsSync(resolve(projectDir, 'web', 'src', 'pages', 'tools', 'index.astro'))

  let contentPages = 1 // '/'
  if (hasTrustPages) {
    contentPages += TRUST_PAGE_SLUGS.length
  } else {
    const pagesDir = resolve(projectDir, 'web', 'src', 'pages')
    for (const trustSlug of TRUST_PAGE_SLUGS) {
      if (
        existsSync(resolve(pagesDir, trustSlug)) ||
        existsSync(resolve(pagesDir, `${trustSlug}.tsx`)) ||
        existsSync(resolve(pagesDir, `${trustSlug}.astro`))
      ) {
        contentPages += 1
      }
    }
  }
  if (hasGamesIndex) contentPages += 1
  if (hasToolsIndex) contentPages += 1
  for (const g of activeGames) {
    contentPages += 1 // guide page `/games/<slug>/`
    if (typeof g.solverSlug === 'string' && g.solverSlug.trim().length > 0) {
      contentPages += 1 // solver page `/tools/<solverSlug>/`
    }
  }

  const thinPlayPages = hasPlayRouteInCode ? activeGames.length : 0
  const totalRoutes = contentPages + thinPlayPages
  return totalRoutes > 0 ? Number((thinPlayPages / totalRoutes).toFixed(4)) : 0
}

export function buildComplianceContextFromDisk(
  projectDir: string,
  slug: string,
  channel?: string,
): GameComplianceContext {
  const catalogRaw = resolvePortalCatalogFile(projectDir).raw
  const games = Array.isArray(catalogRaw?.games) ? (catalogRaw.games as Array<Record<string, unknown>>) : []
  const entry = games.find((g) => g.slug === slug)
  const adsTxtExists = findAdsTxtPath(projectDir) !== null
  const hasTrustPages = detectTrustPagesFromDisk(projectDir)
  const builtTargetDir = resolveBuiltTargetDir(projectDir, slug, channel)
  const mainPackageBytes = builtTargetDir
    ? measureDirectoryPackageBytes(builtTargetDir, {
        ignoreDirs: PACK_IGNORED_DIRS,
        skipFile: (_rel, entryName) => shouldStripPortalJunkFile(entryName),
      }).mainBytes
    : 0
  const srcCorpusParts: string[] = []
  for (const scanDir of [
    resolve(projectDir, 'web', 'src'),
    resolve(projectDir, 'server'),
    resolve(projectDir, 'src'),
  ]) {
    for (const f of walkDirFiles(scanDir, SOURCE_SCAN_EXTS)) {
      srcCorpusParts.push(readFileSync(f, 'utf8'))
    }
  }
  const rootIndexHtml = resolve(projectDir, 'index.html')
  if (existsSync(rootIndexHtml)) {
    srcCorpusParts.push(readFileSync(rootIndexHtml, 'utf8'))
  }
  const corpus = srcCorpusParts.join('\n')
  const hasPlaceholderCopy = /\b(?:Lorem ipsum|TODO:|TBD|coming soon placeholder)\b/i.test(corpus)
  const hasBlurPauseAndResume = detectBlurPauseMuteFromDisk(projectDir, slug)
  const thinPageRatio = computeThinPageRatioFromDisk(projectDir, games, hasTrustPages)
  const hasXhsShim = detectXhsShimFromDisk(projectDir, slug, builtTargetDir)
  const bundleRisks = detectGameBundleRisksFromDisk(projectDir, slug, builtTargetDir)
  const hasKidsPageAds = detectKidsPageAdsFromDisk(projectDir, games)
  const qualifications = loadGameQualificationsFromDisk(projectDir, slug, channel, entry)

  const dedicatedGameSource = resolveDedicatedGameFiles(projectDir, slug, builtTargetDir)
    .map((f) => {
      try {
        return readFileSync(f, 'utf8')
      } catch {
        return ''
      }
    })
    .filter(Boolean)
    .join('\n')

  return {
    slug,
    monetization: 'free',
    usesAiAssets: false,
    aiDisclosed: true,
    itchNoPaymentsSelected: true,
    ...qualifications,
    mainPackageBytes,
    hasXhsShim,
    usesDirectLocalStorage: bundleRisks.usesDirectLocalStorage,
    hasBlurPauseAndResume,
    hasOutboundOrCrossPromo: bundleRisks.hasOutboundOrCrossPromo,
    thinPageRatio,
    hasTrustPages,
    hasPlaceholderCopy,
    hasAdsTxt: adsTxtExists,
    hasKidsPageAds,
    sourceCorpus: [entry ? JSON.stringify(entry) : '', dedicatedGameSource].filter(Boolean).join('\n'),
  }
}

function toErrorStringList(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
  }
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return Array.from({ length: Math.min(Math.floor(val), 20) }, (_, idx) => `error_${idx + 1}`)
  }
  return []
}

function normalizeWalkthroughEvidenceFile(
  raw: Record<string, unknown>,
  defaults: {
    slug: string
    target: 'web' | 'portal' | 'minigame'
    gamesCatalog?: GameRegistryEntry[]
  },
): WalkthroughEvidence {
  const slug = typeof raw.slug === 'string' && raw.slug.trim().length > 0 ? raw.slug.trim() : defaults.slug
  const targetCandidate = typeof raw.target === 'string' ? raw.target : defaults.target
  const target: 'web' | 'portal' | 'minigame' =
    targetCandidate === 'portal' || targetCandidate === 'minigame' ? targetCandidate : 'web'

  const rawReadyMs = resolveNumericFlag(
    raw.gameReadyDurationMs ?? raw.game_ready_ms ?? raw.gameReadyMs,
  )
  const rawReadyFired = raw.gameReadyFired ?? raw.game_ready_fired ?? raw.game_ready
  const gameReadyFired =
    typeof rawReadyFired === 'boolean' ? rawReadyFired : rawReadyMs !== undefined
  const gameReadyDurationMs =
    rawReadyMs !== undefined ? rawReadyMs : gameReadyFired ? 0 : Number.MAX_SAFE_INTEGER

  const consoleErrors = [
    ...toErrorStringList(raw.consoleErrors ?? raw.console_errors),
    ...toErrorStringList(raw.pageErrors ?? raw.page_errors),
  ]
  const webglErrors = toErrorStringList(raw.webglErrors ?? raw.webgl_errors)

  let qaTagged: boolean
  if (typeof raw.qaTagged === 'boolean') {
    qaTagged = raw.qaTagged
  } else if (typeof raw.qa_tagged === 'boolean') {
    qaTagged = raw.qa_tagged
  } else if (typeof raw.url === 'string') {
    qaTagged = /[?&]utm_source=qa(?:&|$)/i.test(raw.url)
  } else {
    qaTagged = true
  }

  const hasCamelBlur =
    'pausedOnBlur' in raw ||
    'audioMutedOnBlur' in raw ||
    'resumeButtonVisibleInViewport' in raw ||
    'resumedOnClick' in raw
  const resolveBlurBool = (candidates: unknown[]): boolean => {
    for (const c of candidates) {
      if (typeof c === 'boolean') return c
    }
    return hasCamelBlur ? false : true
  }
  const pausedOnBlur = resolveBlurBool([
    raw.pausedOnBlur,
    raw.paused_on_blur,
    raw.blur_paused,
    raw.blurPaused,
  ])
  const audioMutedOnBlur = resolveBlurBool([
    raw.audioMutedOnBlur,
    raw.audio_muted_on_blur,
    raw.blur_muted,
    raw.audioMuted,
  ])
  const resumeButtonVisibleInViewport = resolveBlurBool([
    raw.resumeButtonVisibleInViewport,
    raw.resume_button_visible_in_viewport,
    raw.resume_button_visible,
    raw.resumeButtonVisible,
  ])
  const resumedOnClick = resolveBlurBool([
    raw.resumedOnClick,
    raw.resumed_on_click,
    raw.resume_clicked,
  ])

  const rawScroll = (raw.keyScrollDelta ?? raw.key_scroll_delta) as Record<string, unknown> | undefined
  let keyScrollDelta: { space: number; arrowDown: number; arrowUp: number }
  if (rawScroll && typeof rawScroll === 'object') {
    keyScrollDelta = {
      space: resolveNumericFlag(rawScroll.space, 0)!,
      arrowDown: resolveNumericFlag(rawScroll.arrowDown ?? rawScroll.arrow_down, 0)!,
      arrowUp: resolveNumericFlag(rawScroll.arrowUp ?? rawScroll.arrow_up, 0)!,
    }
  } else if (raw.scroll_locked === false || raw.key_scroll_prevented === false) {
    keyScrollDelta = { space: 1, arrowDown: 0, arrowUp: 0 }
  } else {
    keyScrollDelta = { space: 0, arrowDown: 0, arrowUp: 0 }
  }

  const asyncClsScore = resolveNumericFlag(
    raw.asyncClsScore ?? raw.async_cls_score ?? raw.cls_score ?? raw.cls,
    0,
  )!

  let viewports: ViewportCheck[] | undefined
  if (Array.isArray(raw.viewports)) {
    viewports = (raw.viewports as Array<Record<string, unknown>>).map((vp) => ({
      name: vp.name === 'mobile' ? 'mobile' : 'desktop',
      width: resolveNumericFlag(vp.width, vp.name === 'mobile' ? 390 : 1366)!,
      height: resolveNumericFlag(vp.height, vp.name === 'mobile' ? 844 : 900)!,
      canvasVisibleInInitialViewport: Boolean(
        vp.canvasVisibleInInitialViewport ??
          vp.canvas_visible_in_initial_viewport ??
          vp.canvas_visible ??
          true,
      ),
      horizontalOverflowPx: resolveNumericFlag(
        vp.horizontalOverflowPx ?? vp.horizontal_overflow_px,
        0,
      )!,
    }))
  } else if (
    typeof raw.horizontal_overflow_px === 'number' ||
    typeof raw.canvas_visible === 'boolean'
  ) {
    viewports = [
      {
        name: 'desktop',
        width: 1366,
        height: 900,
        canvasVisibleInInitialViewport: raw.canvas_visible !== false,
        horizontalOverflowPx: resolveNumericFlag(raw.horizontal_overflow_px, 0)!,
      },
    ]
  }

  const gamesCatalog = Array.isArray(raw.gamesCatalog)
    ? (raw.gamesCatalog as GameRegistryEntry[])
    : Array.isArray(raw.games_catalog)
      ? (raw.games_catalog as GameRegistryEntry[])
      : defaults.gamesCatalog

  return {
    slug,
    target,
    qaTagged,
    gameReadyFired,
    gameReadyDurationMs,
    consoleErrors,
    webglErrors,
    pausedOnBlur,
    audioMutedOnBlur,
    resumeButtonVisibleInViewport,
    resumedOnClick,
    keyScrollDelta,
    asyncClsScore,
    ...(viewports ? { viewports } : {}),
    ...(gamesCatalog ? { gamesCatalog } : {}),
  }
}

function directoryByteSize(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    total += st.isDirectory() ? directoryByteSize(full) : st.size
  }
  return total
}

async function loadPlaywrightChromium(projectDir?: string): Promise<{
  chromium: { launch(opts?: Record<string, unknown>): Promise<any> }
  isCore: boolean
} | null> {
  const req = createRequire(import.meta.url)
  const searchPaths = [
    ...(projectDir ? [projectDir, resolve(projectDir, 'node_modules')] : []),
    process.cwd(),
    resolve(process.cwd(), 'node_modules'),
  ]
  for (const pkg of ['playwright', 'playwright-core'] as const) {
    try {
      const mod = await import(pkg)
      const candidate = (mod.chromium ? mod : mod.default) as { chromium?: { launch?: unknown } }
      if (candidate?.chromium && typeof candidate.chromium.launch === 'function') {
        return { chromium: candidate.chromium as { launch(opts?: Record<string, unknown>): Promise<any> }, isCore: pkg === 'playwright-core' }
      }
    } catch {
      try {
        const resolved = req.resolve(pkg, { paths: searchPaths })
        const mod = await import(resolved)
        const candidate = (mod.chromium ? mod : mod.default) as { chromium?: { launch?: unknown } }
        if (candidate?.chromium && typeof candidate.chromium.launch === 'function') {
          return { chromium: candidate.chromium as { launch(opts?: Record<string, unknown>): Promise<any> }, isCore: pkg === 'playwright-core' }
        }
      } catch {
        // continue
      }
    }
  }
  return null
}

async function collectLiveGameWalkthroughEvidence(opts: {
  slug: string
  target: 'web' | 'portal' | 'minigame'
  baseUrl: string
  maxGameReadyMs: number
  projectDir?: string
  screenshotsDir?: string | null
  gamesCatalog?: GameRegistryEntry[]
}): Promise<WalkthroughEvidence | { unavailable: string }> {
  const pw = await loadPlaywrightChromium(opts.projectDir)
  if (!pw) {
    return { unavailable: 'Playwright is not installed in the current environment.' }
  }

  const playUrl = resolvePlayTargetUrl(opts.baseUrl, opts.slug)
  const isLocalHost = playUrl.hostname === '127.0.0.1' || playUrl.hostname === 'localhost'
  const screenshots: string[] = []
  if (opts.screenshotsDir) {
    mkdirSync(opts.screenshotsDir, { recursive: true })
  }

  const launchOpts: Record<string, unknown> = { headless: true }
  const execPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (execPath) {
    launchOpts.executablePath = execPath
  } else if (pw.isCore && existsSync('/usr/bin/chromium')) {
    launchOpts.executablePath = '/usr/bin/chromium'
  } else if (pw.isCore && existsSync(macChrome)) {
    launchOpts.executablePath = macChrome
  }

  const browser = await pw.chromium.launch(launchOpts)
  const consoleErrors: string[] = []
  const webglErrors: string[] = []
  const viewports: ViewportCheck[] = []

  try {
    // 1. Desktop walkthrough (1366x900)
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
    const page = await context.newPage()
    await page.route('**/*', async (route: any) => {
      const reqUrl = route.request().url()
      if (reqUrl.startsWith(playUrl.origin)) {
        if (isLocalHost && route.request().method() === 'POST') {
          try {
            if (new URL(reqUrl).pathname === '/e') {
              await route.fulfill({ status: 204, body: '' })
              return
            }
          } catch {
            // fall through
          }
        }
        const headers = { ...route.request().headers(), 'X-AISaaS-QA': '1' }
        await route.continue({ headers })
      } else {
        await route.continue()
      }
    })

    page.on('console', (msg: any) => {
      if (msg.type() === 'error') {
        const text = String(msg.text())
        if (/webgl|gl_|shader/i.test(text)) webglErrors.push(text)
        else consoleErrors.push(text)
      }
    })
    page.on('pageerror', (err: Error) => {
      consoleErrors.push(err.message)
    })

    await page.addInitScript(() => {
      ;(window as any).__AISAAS_CLS__ = 0
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as Array<{ value?: number; hadRecentInput?: boolean }>) {
            if (!entry.hadRecentInput && typeof entry.value === 'number') {
              ;(window as any).__AISAAS_CLS__ += entry.value
            }
          }
        })
        obs.observe({ type: 'layout-shift', buffered: true } as PerformanceObserverInit)
      } catch {
        // PerformanceObserver not supported
      }
    })

    const navStart = Date.now()
    await page.goto(playUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 15000 })

    // Wait for game_ready signal
    let gameReadyFired = false
    try {
      await page.waitForFunction(
        () => {
          if (
            (window as any).__AISAAS_GAME_STATE__?.ready === true ||
            document.querySelector('[data-game-ready="true"]') !== null
          ) {
            return true
          }
          if (document.body?.getAttribute('data-game-boot') === 'ready') {
            const loader = document.getElementById('stage-loader')
            return !loader || loader.classList.contains('is-ready')
          }
          return false
        },
        { timeout: opts.maxGameReadyMs },
      )
      gameReadyFired = true
    } catch {
      gameReadyFired = false
    }
    const gameReadyDurationMs = Date.now() - navStart

    // Check desktop canvas/board visibility & horizontal overflow
    const desktopMetrics = await page.evaluate(() => {
      const surface =
        document.querySelector('canvas') ??
        document.querySelector('#cocos-frame') ??
        document.querySelector('[data-game-board], #board, .board, .play-stage, #stage-card')
      const rect = surface?.getBoundingClientRect()
      const visible = Boolean(
        rect && rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight && rect.bottom > 0,
      )
      const overflow = Math.max(
        0,
        Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth),
      )
      const clip =
        rect && rect.width > 16 && rect.height > 16
          ? {
              x: Math.max(0, Math.floor(rect.left)),
              y: Math.max(0, Math.floor(rect.top)),
              width: Math.min(Math.floor(rect.width), Math.max(0, window.innerWidth - Math.max(0, Math.floor(rect.left)))),
              height: Math.min(Math.floor(rect.height), Math.max(0, window.innerHeight - Math.max(0, Math.floor(rect.top)))),
            }
          : null
      return { visible, overflow, clip }
    })
    viewports.push({
      name: 'desktop',
      width: 1366,
      height: 900,
      canvasVisibleInInitialViewport: desktopMetrics.visible,
      horizontalOverflowPx: desktopMetrics.overflow,
    })

    // Sample canvas pixels to detect blank/solid screen & capture desktop screenshot
    let canvasSample = await samplePrimaryCanvasInPage(page)
    if (
      !canvasSample.nonBlank &&
      desktopMetrics.clip &&
      desktopMetrics.clip.width > 16 &&
      desktopMetrics.clip.height > 16
    ) {
      const clipBuf = await page.screenshot({ clip: desktopMetrics.clip })
      const pngSample = samplePngBufferColors(clipBuf)
      if (pngSample.found) canvasSample = pngSample
    }
    if (opts.screenshotsDir) {
      const shot = join(opts.screenshotsDir, 'desktop-initial.png')
      await page.screenshot({ path: shot })
      screenshots.push(shot)
    }

    // Check Space / Arrow key scroll prevention
    const measureKeyScroll = async (key: string): Promise<number> => {
      const before = await page.evaluate(() => window.scrollY)
      await page.keyboard.press(key)
      await page.waitForTimeout(40)
      const after = await page.evaluate(() => window.scrollY)
      return Math.abs(after - before)
    }
    const keyScrollDelta = {
      space: await measureKeyScroll('Space'),
      arrowDown: await measureKeyScroll('ArrowDown'),
      arrowUp: await measureKeyScroll('ArrowUp'),
    }

    // Check blur auto-pause, audio mute, and in-viewport #resume-btn resume click
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'))
    })
    await page.waitForTimeout(60)
    const blurState = await page.evaluate(() => {
      const st = (window as any).__AISAAS_GAME_STATE__ ?? {}
      const stage = document.querySelector('.play-stage')
      const paused = st.paused === true || stage?.getAttribute('data-game-paused') === 'true'
      const muted = st.audioMuted === true || stage?.getAttribute('data-audio-muted') === 'true'
      const btn = document.getElementById('resume-btn')
      const rect = btn?.getBoundingClientRect()
      const btnVisible = Boolean(
        btn &&
          !btn.hidden &&
          rect &&
          rect.width > 0 &&
          rect.height > 0 &&
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight,
      )
      return { paused, muted, btnVisible }
    })

    let resumedOnClick = false
    if (opts.screenshotsDir) {
      const shot = join(opts.screenshotsDir, 'desktop-blur.png')
      await page.screenshot({ path: shot })
      screenshots.push(shot)
    }
    if (blurState.btnVisible) {
      await page.click('#resume-btn')
      await page.waitForTimeout(60)
      resumedOnClick = await page.evaluate(() => {
        const st = (window as any).__AISAAS_GAME_STATE__ ?? {}
        const stage = document.querySelector('.play-stage')
        return st.paused === false || stage?.getAttribute('data-game-paused') === 'false'
      })
    }

    const asyncClsScore = await page.evaluate(() => Number((window as any).__AISAAS_CLS__ ?? 0))
    await context.close()

    // 2. Mobile viewport check (390x844)
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const mobilePage = await mobileContext.newPage()
    await mobilePage.route('**/*', async (route: any) => {
      const reqUrl = route.request().url()
      if (reqUrl.startsWith(playUrl.origin)) {
        if (isLocalHost && route.request().method() === 'POST') {
          try {
            if (new URL(reqUrl).pathname === '/e') {
              await route.fulfill({ status: 204, body: '' })
              return
            }
          } catch {
            // fall through
          }
        }
        await route.continue({ headers: { ...route.request().headers(), 'X-AISaaS-QA': '1' } })
      } else {
        await route.continue()
      }
    })
    await mobilePage.goto(playUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 15000 })
    const mobileMetrics = await mobilePage.evaluate(() => {
      const surface =
        document.querySelector('canvas') ??
        document.querySelector('#cocos-frame') ??
        document.querySelector('[data-game-board], #board, .board, .play-stage, #stage-card')
      const rect = surface?.getBoundingClientRect()
      const visible = Boolean(
        rect && rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight && rect.bottom > 0,
      )
      const overflow = Math.max(
        0,
        Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth),
      )
      return { visible, overflow }
    })
    viewports.push({
      name: 'mobile',
      width: 390,
      height: 844,
      canvasVisibleInInitialViewport: mobileMetrics.visible,
      horizontalOverflowPx: mobileMetrics.overflow,
    })
    if (opts.screenshotsDir) {
      const shot = join(opts.screenshotsDir, 'mobile-initial.png')
      await mobilePage.screenshot({ path: shot })
      screenshots.push(shot)
    }
    await mobileContext.close()

    return {
      slug: opts.slug,
      target: opts.target,
      qaTagged: playUrl.searchParams.get('utm_source') === 'qa',
      gameReadyFired,
      gameReadyDurationMs,
      consoleErrors,
      webglErrors,
      pausedOnBlur: blurState.paused,
      audioMutedOnBlur: blurState.muted,
      resumeButtonVisibleInViewport: blurState.btnVisible,
      resumedOnClick,
      keyScrollDelta,
      asyncClsScore,
      canvasNonBlank: canvasSample.nonBlank,
      canvasDistinctColors: canvasSample.distinctColors,
      ...(screenshots.length > 0 ? { screenshots } : {}),
      viewports,
      gamesCatalog: opts.gamesCatalog,
    }
  } finally {
    await browser.close().catch(() => {})
  }
}

function resolveGitSourceBaseUrl(projectDir: string): string | null {
  try {
    const res = spawnSync('git', ['-C', projectDir, 'config', '--get', 'remote.origin.url'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 3000,
    })
    if (res.status !== 0 || !res.stdout) return null
    const raw = res.stdout.trim()
    const sshMatch = /^git@github\.com:([^/]+\/[^/.]+?)(?:\.git)?$/i.exec(raw)
    if (sshMatch) return `https://github.com/${sshMatch[1]}`
    const httpsMatch = /^(https?:\/\/github\.com\/[^/]+\/[^/.]+?)(?:\.git)?$/i.exec(raw)
    if (httpsMatch) return httpsMatch[1]
  } catch {
    // ignore
  }
  return null
}

async function generateCoverAssetsFromSource(opts: {
  projectDir: string
  cwd: string
  slug: string
  coverFrom: string
  isSiteV2: boolean
}): Promise<string[]> {
  const srcCandidateCwd = resolve(opts.cwd, opts.coverFrom)
  const srcCandidateProj = resolve(opts.projectDir, opts.coverFrom)
  const srcPath = existsSync(srcCandidateCwd)
    ? srcCandidateCwd
    : existsSync(srcCandidateProj)
      ? srcCandidateProj
      : null
  if (!srcPath) {
    throw new Error(`Cover source image not found: ${opts.coverFrom}`)
  }
  const sharpMod = await import('sharp')
  const sharpFn = (sharpMod.default ?? sharpMod) as unknown as (
    input: string,
  ) => {
    resize: (w: number, h: number, opts?: Record<string, unknown>) => {
      jpeg: (opts?: Record<string, unknown>) => { toFile: (dest: string) => Promise<unknown> }
      webp: (opts?: Record<string, unknown>) => { toFile: (dest: string) => Promise<unknown> }
    }
  }

  const written: string[] = []
  if (opts.isSiteV2) {
    const mainRel = `site/media/covers/${opts.slug}-cover-v1.jpg`
    const mainDest = resolve(opts.projectDir, mainRel)
    mkdirSync(dirname(mainDest), { recursive: true })
    await sharpFn(srcPath)
      .resize(1200, 750, { fit: 'cover', position: 'centre' })
      .jpeg({ quality: 86, mozjpeg: true })
      .toFile(mainDest)
    written.push(mainRel)

    for (const [w, h] of [
      [320, 200],
      [480, 300],
      [960, 600],
    ] as const) {
      const respRel = `site/media/covers/responsive/${opts.slug}-cover-v1-${w}.webp`
      const respDest = resolve(opts.projectDir, respRel)
      mkdirSync(dirname(respDest), { recursive: true })
      await sharpFn(srcPath)
        .resize(w, h, { fit: 'cover', position: 'centre' })
        .webp({ quality: 82 })
        .toFile(respDest)
      written.push(respRel)
    }
  } else {
    const webpRel = `public/covers/${opts.slug}.webp`
    const webpDest = resolve(opts.projectDir, webpRel)
    mkdirSync(dirname(webpDest), { recursive: true })
    await sharpFn(srcPath)
      .resize(640, 360, { fit: 'cover', position: 'centre' })
      .webp({ quality: 84 })
      .toFile(webpDest)
    written.push(webpRel)
  }
  return written
}

function enrichCatalogWithDynamicNextGames(
  projectDir: string,
  catalogRaw: Record<string, unknown> | null,
  gamesCatalog: GameRegistryEntry[] | undefined,
): GameRegistryEntry[] | undefined {
  if (!gamesCatalog || gamesCatalog.length === 0) return gamesCatalog
  const hasStaticPlayNext = gamesCatalog.some(
    (g) => Array.isArray(g.playNext) && g.playNext.length > 0,
  )
  if (hasStaticPlayNext || !catalogRaw) return gamesCatalog

  const nextGamesScript = resolve(projectDir, 'site', 'shared', 'next-games.js')
  if (!existsSync(nextGamesScript)) return gamesCatalog

  try {
    const req = createRequire(import.meta.url)
    const ng = req(nextGamesScript) as {
      entriesFrom?: (reg: Record<string, unknown>) => Array<{ id: string; audience: string }>
      recommend?: (
        entries: Array<{ id: string; audience: string }>,
        currentId: string,
        opts?: { session?: string },
      ) => { next?: { id: string } | null; more?: Array<{ id: string }> }
    }
    if (typeof ng.entriesFrom !== 'function' || typeof ng.recommend !== 'function') {
      return gamesCatalog
    }
    const entries = ng.entriesFrom(catalogRaw).filter((e) => e.audience === 'general')
    if (entries.length === 0) return gamesCatalog

    const edgesBySlug = new Map<string, string[]>()
    for (const e of entries) {
      const targets = new Set<string>()
      const base = ng.recommend(entries, e.id)
      if (base.next?.id) targets.add(base.next.id)
      for (const m of base.more ?? []) {
        if (m?.id) targets.add(m.id)
      }
      for (let s = 0; s < entries.length * 4; s++) {
        const seeded = ng.recommend(entries, e.id, { session: `seed-${s}` })
        if (seeded.next?.id) targets.add(seeded.next.id)
      }
      edgesBySlug.set(e.id, [...targets])
    }

    return entries.map((e, idx) => ({
      slug: e.id,
      title: e.id,
      version: '1.0.0',
      engine: 'html5',
      orientation: 'responsive',
      featured: idx === 0,
      kids: false,
      archived: false,
      playNext: edgesBySlug.get(e.id) ?? [],
      channels: [],
    }))
  } catch {
    return gamesCatalog
  }
}

function resolveLocalPortalServerParams(
  projectDir: string,
  slug: string,
  target: 'web' | 'portal' | 'minigame' = 'web',
): { rootDir: string; fallbackRoots?: string[]; startPath?: string } | null {
  if (target === 'portal') {
    const packedDir = [
      resolve(projectDir, '.aisaas', 'packages', `${slug}-playgama`),
      resolve(projectDir, '.aisaas', 'packages', slug),
    ].find((d) => existsSync(resolve(d, 'index.html')))
    if (packedDir) {
      return { rootDir: packedDir, startPath: '/index.html' }
    }
  }

  const standaloneCandidates = [
    resolve(projectDir, 'games', slug, 'build', 'web'),
    resolve(projectDir, 'site', 'games', slug, 'play', 'build', 'web'),
    resolve(projectDir, 'games', slug, 'dist'),
    resolve(projectDir, 'games', slug),
  ].filter((d) => existsSync(resolve(d, 'index.html')))
  if (standaloneCandidates.length > 0) {
    return { rootDir: standaloneCandidates[0], startPath: '/index.html' }
  }

  const siteRoot = resolve(projectDir, 'site')
  const distRoot = resolve(projectDir, 'dist')
  if (existsSync(resolve(siteRoot, 'games', slug, 'play', 'index.html'))) {
    const fallbackRoots = existsSync(distRoot) ? [distRoot] : []
    return {
      rootDir: siteRoot,
      fallbackRoots,
      startPath: `/games/${slug}/play/`,
    }
  }
  if (existsSync(resolve(distRoot, 'games', slug, 'play', 'index.html'))) {
    const fallbackRoots = existsSync(siteRoot) ? [siteRoot] : []
    return {
      rootDir: distRoot,
      fallbackRoots,
      startPath: `/games/${slug}/play/`,
    }
  }
  if (existsSync(resolve(distRoot, 'games', slug, 'baseline', 'index.html'))) {
    const fallbackRoots = existsSync(siteRoot) ? [siteRoot] : []
    return {
      rootDir: distRoot,
      fallbackRoots,
      startPath: `/games/${slug}/baseline/`,
    }
  }
  return null
}

function readActiveCatalogGames(projectDir: string): Array<Record<string, unknown>> {
  const catalogRaw = resolvePortalCatalogFile(projectDir).raw
  const games = Array.isArray(catalogRaw?.games) ? (catalogRaw.games as Array<Record<string, unknown>>) : []
  return games.filter(
    (g) =>
      g.archived !== true &&
      (!g.status || g.status === 'published') &&
      !g.redirectPath &&
      g.slug !== 'kids-game-garden' &&
      typeof g.slug === 'string' &&
      g.slug.trim().length > 0,
  )
}

function resolveSingleGameSlugOrError(
  commandId: string,
  projectDir: string,
  explicitSlug: unknown,
): { slug: string; inferred: boolean; notice?: string } | { errorEnvelope: CliEnvelope<unknown> } {
  const raw = typeof explicitSlug === 'string' ? explicitSlug.trim() : ''
  if (raw.length > 0) {
    if (!isValidGameSlug(raw)) {
      return { errorEnvelope: invalidSlugEnvelope(commandId, raw) }
    }
    return { slug: raw, inferred: false }
  }

  const activeGames = readActiveCatalogGames(projectDir)
  if (activeGames.length === 1) {
    const inferredSlug = String(activeGames[0].slug).trim()
    if (!isValidGameSlug(inferredSlug)) {
      return { errorEnvelope: invalidSlugEnvelope(commandId, inferredSlug) }
    }
    return {
      slug: inferredSlug,
      inferred: true,
      notice: `Inferred game slug "${inferredSlug}" from the single active game in content/games.json.`,
    }
  }

  if (activeGames.length > 1) {
    const slugs = activeGames.map((g) => String(g.slug).trim())
    return {
      errorEnvelope: {
        schema_version: 1,
        command_id: commandId,
        ok: false,
        status: 'failed',
        verdict: 'not_applicable',
        data: { availableSlugs: slugs },
        error: {
          code: 'MISSING_REQUIRED_FLAG',
          category: 'args',
          reason: `Multiple active games (${slugs.length}) found in content/games.json: ${slugs.join(', ')}. Specify --slug <slug> or pass --all.`,
          hint: `Re-run with --slug ${slugs[0]} or pass --all to run across all active games.`,
          retryable: false,
          exit_code: EXIT_CODES.INVALID_ARGS,
        },
        notices: [],
      },
    }
  }

  return {
    errorEnvelope: {
      schema_version: 1,
      command_id: commandId,
      ok: false,
      status: 'failed',
      verdict: 'not_applicable',
      data: null,
      error: {
        code: 'MISSING_REQUIRED_FLAG',
        category: 'args',
        reason: `Command "${commandId.replace(/\./g, ' ')}" requires --slug <slug> (no active games found in content/games.json).`,
        hint: 'Pass --slug <slug> or add a game with `aisaaskit game add <slug> --engine html5`.',
        retryable: false,
        exit_code: EXIT_CODES.INVALID_ARGS,
      },
      notices: [],
    },
  }
}

export async function execute(
  commandId: string,
  ctx: CliPluginContext = {},
): Promise<CliEnvelope<unknown>> {
  const flags = { ...(ctx.flags ?? {}) }
  const cwd = ctx.cwd ?? process.cwd()
  const projectDir = resolve(
    cwd,
    typeof flags.dir === 'string'
      ? flags.dir
      : typeof ctx.projectDir === 'string'
        ? ctx.projectDir
        : '.',
  )
  const positionalSlug = ctx.positionals?.[0]

  // Map positional <slug> when --slug is omitted (matches commands.json examples)
  if (typeof flags.slug !== 'string' && positionalSlug && !positionalSlug.startsWith('-')) {
    flags.slug = positionalSlug
  }

  // Normalize --project alias to --app when --app is omitted
  if (typeof flags.app !== 'string' && typeof flags.project === 'string' && flags.project.trim().length > 0) {
    flags.app = flags.project.trim()
  }

  // Centrally validate explicit slug before any filesystem path resolution to block path traversal
  if (typeof flags.slug === 'string' && flags.slug.length > 0 && !isValidGameSlug(flags.slug)) {
    return invalidSlugEnvelope(commandId, flags.slug)
  }

  if (commandId === 'game.add') {
    const slug = String(flags.slug ?? '')
    if (!isValidGameSlug(slug)) {
      return invalidSlugEnvelope(commandId, slug)
    }
    const catalogInfo = resolvePortalCatalogFile(projectDir)
    const catalogPath = catalogInfo.path
    const rawCatalog = catalogInfo.raw
    const existingCatalog =
      rawCatalog && !catalogInfo.isSiteV2 ? (rawCatalog as unknown as GameCatalog) : undefined
    const withSolver = flags.withSolver === true || flags['with-solver'] === true
    const res = scaffoldGame({
      slug: String(flags.slug ?? ''),
      engine: String(flags.engine ?? 'html5') as AddGameInput['engine'],
      title: typeof flags.title === 'string' ? flags.title : undefined,
      orientation: typeof flags.orientation === 'string' ? (flags.orientation as AddGameInput['orientation']) : undefined,
      withSolver,
      existingCatalog,
    })

    const dryRun = resolveDryRun(ctx, flags)

    // Tier-1 site/games.json (v2 variants catalog, e.g. Chaoschemy)
    if (catalogInfo.isSiteV2) {
      const remappedFiles: Record<string, string> = {}
      for (const [relPath, content] of Object.entries(res.files)) {
        if (relPath === `public/covers/${res.slug}.svg`) continue
        if (relPath.startsWith(`games/${res.slug}/`)) {
          const suffix = relPath.slice(`games/${res.slug}/`.length)
          remappedFiles[`site/games/${res.slug}/play/${suffix}`] = content
        } else {
          remappedFiles[relPath] = content
        }
      }

      const existingGames = Array.isArray(rawCatalog?.games)
        ? (rawCatalog.games as Array<Record<string, unknown>>)
        : []
      const todayUtc = new Date().toISOString().slice(0, 10)
      const repoBaseUrl =
        resolveGitSourceBaseUrl(projectDir) ?? 'https://github.com/convee/marble-alchemy'
      const resolvedSourcePath = `${repoBaseUrl}/tree/main/site/games/${res.slug}/play`
      const v2DefaultEntry: Record<string, unknown> = {
        slug: res.slug,
        title: res.entry.title,
        searchTitle: `${res.entry.title}: Play Free Online`.slice(0, 47),
        guideLabel: `${res.entry.title}: rules and strategy guide`,
        tagline: `Play ${res.entry.title} free in your browser.`,
        description: `Play ${res.entry.title} online with instant browser controls, zero downloads, and local progress saves.`,
        genre: ['Puzzle', 'Strategy'],
        status: 'published',
        audience: 'general',
        popularity: 1,
        releasedAt: todayUtc,
        dailyEligible: false,
        sourceVisibility: 'private',
        sourcePath: resolvedSourcePath,
        faq: [
          {
            question: `How do you play ${res.entry.title} online?`,
            answer: `Open ${res.entry.title} directly in your browser and use click, tap, or keyboard controls with no download or account required.`,
          },
          {
            question: `Does ${res.entry.title} work on mobile and desktop?`,
            answer: `Yes. The board adapts to touch and desktop screens and saves your local stats on your current device.`,
          },
        ],
        variants: [
          {
            slug: 'default',
            title: res.entry.title,
            description: `Play free ${res.entry.title} online in your browser with instant touch and keyboard controls.`,
            playPath: `/games/${res.slug}/play/`,
            sourcePath: resolvedSourcePath,
            image: `/media/covers/${res.slug}-cover-v1.jpg`,
            analyticsApp: res.slug,
            category: 'puzzle-strategy',
            playDuration: '3–5 minutes',
          },
        ],
      }

      const existingIdx = existingGames.findIndex((g) => g.slug === res.slug)
      const updatedV2Games =
        existingIdx >= 0
          ? existingGames.map((g, i) => (i === existingIdx ? { ...v2DefaultEntry, ...g } : g))
          : [...existingGames, v2DefaultEntry]

      const mergedV2Catalog = {
        ...(rawCatalog ?? { version: 2 }),
        games: updatedV2Games,
      }

      const filesWritten: string[] = []
      if (!dryRun) {
        for (const [relPath, content] of Object.entries(remappedFiles)) {
          const dest = resolve(projectDir, relPath)
          mkdirSync(dirname(dest), { recursive: true })
          writeFileSync(dest, content, 'utf8')
          filesWritten.push(relPath)
        }
        mkdirSync(dirname(catalogPath), { recursive: true })
        writeFileSync(catalogPath, JSON.stringify(mergedV2Catalog, null, 2) + '\n', 'utf8')
        filesWritten.push(catalogInfo.relPath)

        const rawCoverFrom =
          typeof flags['cover-from'] === 'string'
            ? flags['cover-from'].trim()
            : typeof flags.coverFrom === 'string'
              ? flags.coverFrom.trim()
              : ''
        if (rawCoverFrom.length > 0) {
          const coverWritten = await generateCoverAssetsFromSource({
            projectDir,
            cwd,
            slug: res.slug,
            coverFrom: rawCoverFrom,
            isSiteV2: true,
          })
          filesWritten.push(...coverWritten)
        }
      }

      return {
        schema_version: 1,
        command_id: commandId,
        ok: true,
        status: 'completed',
        verdict: 'passed',
        data: {
          slug: res.slug,
          engine: res.engine,
          dry_run: dryRun,
          dir: projectDir,
          catalogLayout: 'site_v2',
          filesCreated: Object.keys(remappedFiles),
          filesWritten,
          registryUpdated: !dryRun,
          sitemapUpdated: false,
          sitemapAddedUrls: [],
          updatedCatalog: mergedV2Catalog,
        },
        error: null,
        notices: [],
      }
    }

    // Merge rich portal metadata for existing entries + defaults for the new entry
    const rawGamesBySlug = new Map<string, Record<string, unknown>>()
    if (rawCatalog && Array.isArray(rawCatalog.games)) {
      for (const g of rawCatalog.games as Array<Record<string, unknown>>) {
        if (typeof g.slug === 'string') rawGamesBySlug.set(g.slug, g)
      }
    }

    const mergedGames = res.updatedCatalog.games.map((g) => {
      const existing = rawGamesBySlug.get(g.slug)
      if (existing) {
        return { ...existing, ...g, playNext: g.playNext }
      }
      return {
        ...g,
        genre: 'Logic Grid Puzzle',
        summary: `Play ${g.title} free in your browser with instant feedback and keyboard or touch controls.`,
        tldr: g.solverSlug
          ? `Master ${g.title} by identifying forced deductions first, avoiding contradictions, and using the companion solver whenever stuck.`
          : `Jump straight into ${g.title} in your browser with instant feedback, responsive desktop or mobile controls, and zero login friction.`,
        cover: {
          fallback: `/covers/${g.slug}.svg`,
          width: 640,
          height: 360,
          alt: `${g.title} browser logic puzzle board`,
        },
        metrics: {
          avgSessionMinutes: 6,
          difficulty: 'Easy to Expert',
          offlineReady: 'Yes',
          controls: 'Click / Tap / Keyboard',
        },
        ...(g.solverSlug
          ? {
              solverTitle: `${g.title} Solver`,
              solverSummary: `Enter any ${g.title} puzzle board to compute a valid step-by-step solution instantly.`,
            }
          : {}),
        faqs: [
          {
            question: `How do you play ${g.title} online?`,
            answer: `Launch ${g.title} directly in your browser with zero login wall, use click or tap to place moves, and follow live rule feedback until the board is solved.`,
          },
          g.solverSlug
            ? {
                question: `Is there a free solver for ${g.title}?`,
                answer: `Yes. You can test board positions and inspect valid logical deductions with zero layout shift, then jump straight into a fresh game.`,
              }
            : {
                question: `Does ${g.title} work on mobile and desktop browsers?`,
                answer: `Yes. ${g.title} adapts to both touch and keyboard/mouse input with zero installation required.`,
              },
        ],
      }
    })

    const mergedCatalog = {
      ...(rawCatalog ?? {
        schema_version: 1,
        site_name: res.updatedCatalog.site_name,
        brand_suffix: ` | ${res.updatedCatalog.site_name}`,
        ad_provider: 'none',
      }),
      games: mergedGames,
    }

    const coverRelPath = `public/covers/${res.slug}.svg`
    const sitemapPath = resolve(projectDir, 'public', 'sitemap.xml')
    let sitemapUpdated = false
    let sitemapAddedUrls: string[] = []
    const filesWritten: string[] = []
    if (!dryRun) {
      for (const [relPath, content] of Object.entries(res.files)) {
        const dest = resolve(projectDir, relPath)
        if (relPath === coverRelPath && existsSync(dest)) {
          continue
        }
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, content, 'utf8')
        filesWritten.push(relPath)
      }
      mkdirSync(dirname(catalogPath), { recursive: true })
      writeFileSync(catalogPath, JSON.stringify(mergedCatalog, null, 2) + '\n', 'utf8')
      filesWritten.push('content/games.json')

      if (existsSync(sitemapPath)) {
        const existingSitemap = readFileSync(sitemapPath, 'utf8')
        const synced = syncGameSitemapXml(existingSitemap, res.slug, {
          solverSlug: res.entry.solverSlug,
        })
        if (synced.addedUrls.length > 0) {
          writeFileSync(sitemapPath, synced.xml, 'utf8')
          filesWritten.push('public/sitemap.xml')
          sitemapUpdated = true
          sitemapAddedUrls = synced.addedUrls
        }
      }
    }

    return {
      schema_version: 1,
      command_id: commandId,
      ok: true,
      status: 'completed',
      verdict: 'passed',
      data: {
        slug: res.slug,
        engine: res.engine,
        dry_run: dryRun,
        dir: projectDir,
        filesCreated: Object.keys(res.files),
        filesWritten,
        registryUpdated: !dryRun,
        sitemapUpdated,
        sitemapAddedUrls,
        updatedCatalog: mergedCatalog,
      },
      error: null,
      notices: [],
    }
  }

  if (commandId === 'game.walkthrough' && !Array.isArray(flags.consoleErrors)) {
    if (isTruthyFlag(flags.all)) {
      const activeGames = readActiveCatalogGames(projectDir)
      const results: Array<Record<string, unknown>> = []
      const failedSlugs: string[] = []
      for (const entry of activeGames) {
        const entrySlug = String(entry.slug).trim()
        const single = await execute(commandId, {
          ...ctx,
          positionals: [entrySlug],
          flags: { ...flags, all: false, slug: entrySlug },
        })
        results.push((single.data ?? { slug: entrySlug, ok: single.ok }) as Record<string, unknown>)
        if (!single.ok || single.verdict === 'failed') failedSlugs.push(entrySlug)
      }
      const allOk = failedSlugs.length === 0
      return {
        schema_version: 1,
        command_id: commandId,
        ok: allOk,
        status: allOk ? 'completed' : 'failed',
        verdict: allOk ? 'passed' : 'failed',
        data: {
          all: true,
          total: results.length,
          passed: results.length - failedSlugs.length,
          failed: failedSlugs.length,
          failedSlugs,
          walkthroughs: results,
        },
        error: allOk
          ? null
          : {
              code: 'GAME_WALKTHROUGH_FAILED',
              category: 'gate',
              reason: `${failedSlugs.length}/${results.length} walkthrough(s) failed: ${failedSlugs.join(', ')}`,
              retryable: false,
              exit_code: EXIT_CODES.GATE_FAILED,
            },
        notices: [],
      }
    }
    const slug = String(flags.slug ?? '')
    if (!isValidGameSlug(slug)) {
      return invalidSlugEnvelope(commandId, slug)
    }
    const target = (typeof flags.target === 'string' ? flags.target : 'web') as 'web' | 'portal' | 'minigame'
    const maxGameReadyMs = resolveNumericFlag(
      flags['max-game-ready-ms'] ?? flags.maxGameReadyMs,
      8000,
    )!
    const catalogRaw = resolvePortalCatalogFile(projectDir).raw
      const rawGamesCatalog = Array.isArray(catalogRaw?.games)
      ? (catalogRaw.games as unknown as GameRegistryEntry[])
      : undefined
    const gamesCatalog = enrichCatalogWithDynamicNextGames(projectDir, catalogRaw, rawGamesCatalog)
    const evidenceFlag = typeof flags.evidence === 'string' ? flags.evidence.trim() : ''
    if (evidenceFlag.length > 0) {
      const candidateFromCwd = resolve(cwd, evidenceFlag)
      const candidateFromProject = resolve(projectDir, evidenceFlag)
      const resolvedEvidencePath = existsSync(candidateFromCwd)
        ? candidateFromCwd
        : existsSync(candidateFromProject)
          ? candidateFromProject
          : null

      if (!resolvedEvidencePath) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: { slug, target, evidencePath: candidateFromCwd },
          error: {
            code: 'EVIDENCE_FILE_NOT_FOUND',
            category: 'args',
            reason: `Walkthrough evidence file not found: ${evidenceFlag}`,
            hint: 'Provide a valid path to a walkthrough evidence JSON file via --evidence <path>.',
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }

      let rawEvidence: unknown
      try {
        rawEvidence = JSON.parse(readFileSync(resolvedEvidencePath, 'utf8'))
      } catch (err) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: { slug, target, evidencePath: resolvedEvidencePath },
          error: {
            code: 'INVALID_EVIDENCE_JSON',
            category: 'args',
            reason: `Failed to parse walkthrough evidence JSON "${resolvedEvidencePath}": ${(err as Error).message}`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }

      if (!rawEvidence || typeof rawEvidence !== 'object' || Array.isArray(rawEvidence)) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: { slug, target, evidencePath: resolvedEvidencePath },
          error: {
            code: 'INVALID_EVIDENCE_JSON',
            category: 'args',
            reason: `Walkthrough evidence JSON "${resolvedEvidencePath}" must be a JSON object.`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }

      const normalized = normalizeWalkthroughEvidenceFile(rawEvidence as Record<string, unknown>, {
        slug,
        target,
        gamesCatalog,
      })
      const evaluated = executeGameCommand(commandId, {
        ...(normalized as unknown as Record<string, unknown>),
        maxGameReadyMs,
      })
      return {
        ...evaluated,
        data:
          evaluated.data && typeof evaluated.data === 'object'
            ? { ...(evaluated.data as Record<string, unknown>), evidencePath: resolvedEvidencePath }
            : evaluated.data,
      }
    }

    const baseUrl = typeof flags.url === 'string' ? flags.url.trim() : undefined

    if (!baseUrl) {
      const hasStaticOrDynamicPlayNext = Boolean(
        gamesCatalog &&
          gamesCatalog.length > 0 &&
          gamesCatalog.some((g) => Array.isArray(g.playNext)),
      )
      const graphReport =
        hasStaticOrDynamicPlayNext && gamesCatalog ? detectOrphanGames(gamesCatalog) : null
      return {
        schema_version: 1,
        command_id: commandId,
        ok: true,
        status: 'completed',
        verdict: 'inconclusive',
        data: {
          slug,
          target,
          maxGameReadyMs,
          graphReport,
          orphanSlugs: graphReport?.unreachableSlugs ?? [],
          passed: graphReport?.ok ? 1 : 0,
          failed: graphReport && !graphReport.ok ? 1 : 0,
        },
        error: null,
        notices: [
          'Pass --url auto (for local auto-server), --url http://127.0.0.1:<port> for live Playwright checks, or --evidence <file.json> to evaluate captured evidence.',
        ],
      }
    }

    const rawScreenshotsDir =
      typeof flags['screenshots-dir'] === 'string'
        ? flags['screenshots-dir']
        : typeof flags.screenshotsDir === 'string'
          ? flags.screenshotsDir
          : undefined
    const screenshotsDir = rawScreenshotsDir
      ? resolve(cwd, rawScreenshotsDir)
      : resolve(projectDir, '.aisaas', 'walkthrough', slug)

    let ephemeralWalkthroughServer: Awaited<ReturnType<typeof startEphemeralGameServer>> | null = null
    let effectiveBaseUrl = baseUrl
    try {
      if (baseUrl === 'auto' || baseUrl === 'local') {
        const localSrv = resolveLocalPortalServerParams(projectDir, slug, target)
        if (!localSrv) {
          return {
            schema_version: 1,
            command_id: commandId,
            ok: true,
            status: 'completed',
            verdict: 'inconclusive',
            data: { slug, target, reason: `No local playable directory found for "${slug}".` },
            error: null,
            notices: [`No local playable directory found for "${slug}".`],
          }
        }
        ephemeralWalkthroughServer = await startEphemeralGameServer(localSrv.rootDir, {
          fallbackRoots: localSrv.fallbackRoots,
          startPath: localSrv.startPath,
        })
        effectiveBaseUrl = ephemeralWalkthroughServer.url
      }

      const evidenceOrErr = await collectLiveGameWalkthroughEvidence({
        slug,
        target,
        baseUrl: effectiveBaseUrl,
        maxGameReadyMs,
        projectDir,
        screenshotsDir,
        gamesCatalog,
      })
      if ('unavailable' in evidenceOrErr) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: true,
          status: 'completed',
          verdict: 'inconclusive',
          data: { slug, target, reason: evidenceOrErr.unavailable },
          error: null,
          notices: [evidenceOrErr.unavailable],
        }
      }
      return executeGameCommand(commandId, {
        ...(evidenceOrErr as unknown as Record<string, unknown>),
        maxGameReadyMs,
      })
    } finally {
      if (ephemeralWalkthroughServer) {
        await ephemeralWalkthroughServer.close()
      }
    }
  }

  if (commandId === 'game.playtest' && !Array.isArray(flags.consoleErrors)) {
    if (isTruthyFlag(flags.all)) {
      const activeGames = readActiveCatalogGames(projectDir)
      const results: Array<Record<string, unknown>> = []
      const failedSlugs: string[] = []
      for (const entry of activeGames) {
        const entrySlug = String(entry.slug).trim()
        const single = await execute(commandId, {
          ...ctx,
          positionals: [entrySlug],
          flags: { ...flags, all: false, slug: entrySlug },
        })
        results.push((single.data ?? { slug: entrySlug, ok: single.ok }) as Record<string, unknown>)
        if (!single.ok || single.verdict === 'failed') failedSlugs.push(entrySlug)
      }
      const allOk = failedSlugs.length === 0
      return {
        schema_version: 1,
        command_id: commandId,
        ok: allOk,
        status: allOk ? 'completed' : 'failed',
        verdict: allOk ? 'passed' : 'failed',
        data: {
          all: true,
          total: results.length,
          passed: results.length - failedSlugs.length,
          failed: failedSlugs.length,
          failedSlugs,
          playtests: results,
        },
        error: allOk
          ? null
          : {
              code: 'GAME_PLAYTEST_FAILED',
              category: 'gate',
              reason: `${failedSlugs.length}/${results.length} playtest(s) failed: ${failedSlugs.join(', ')}`,
              retryable: false,
              exit_code: EXIT_CODES.GATE_FAILED,
            },
        notices: [],
      }
    }
    const resolvedSlug = resolveSingleGameSlugOrError(commandId, projectDir, flags.slug)
    if ('errorEnvelope' in resolvedSlug) {
      return resolvedSlug.errorEnvelope
    }
    const slug = resolvedSlug.slug
    const minFps = resolveNumericFlag(flags['min-fps'] ?? flags.minFps, 15)!
    const maxGameReadyMs = resolveNumericFlag(
      flags['max-game-ready-ms'] ?? flags.maxGameReadyMs,
      8000,
    )!

    const evidenceFlag = typeof flags.evidence === 'string' ? flags.evidence.trim() : ''
    if (evidenceFlag.length > 0) {
      const candidateFromCwd = resolve(cwd, evidenceFlag)
      const candidateFromProject = resolve(projectDir, evidenceFlag)
      const resolvedEvidencePath = existsSync(candidateFromCwd)
        ? candidateFromCwd
        : existsSync(candidateFromProject)
          ? candidateFromProject
          : null
      if (!resolvedEvidencePath) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: { slug, evidencePath: candidateFromCwd },
          error: {
            code: 'EVIDENCE_FILE_NOT_FOUND',
            category: 'args',
            reason: `Playtest evidence file not found: ${evidenceFlag}`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }
      let rawEvidence: unknown
      try {
        rawEvidence = JSON.parse(readFileSync(resolvedEvidencePath, 'utf8'))
      } catch (err) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: { slug, evidencePath: resolvedEvidencePath },
          error: {
            code: 'INVALID_EVIDENCE_JSON',
            category: 'args',
            reason: `Failed to parse playtest evidence JSON "${resolvedEvidencePath}": ${(err as Error).message}`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }
      if (!rawEvidence || typeof rawEvidence !== 'object' || Array.isArray(rawEvidence)) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: { slug, evidencePath: resolvedEvidencePath },
          error: {
            code: 'INVALID_EVIDENCE_JSON',
            category: 'args',
            reason: `Playtest evidence JSON "${resolvedEvidencePath}" must be a JSON object.`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }
      const normalized = normalizePlaytestEvidenceFile(rawEvidence as Record<string, unknown>, {
        slug,
      })
      const evaluated = executeGameCommand(commandId, {
        ...(normalized as unknown as Record<string, unknown>),
        minFps,
      })
      return {
        ...evaluated,
        data:
          evaluated.data && typeof evaluated.data === 'object'
            ? { ...(evaluated.data as Record<string, unknown>), evidencePath: resolvedEvidencePath }
            : evaluated.data,
        notices: resolvedSlug.notice ? [resolvedSlug.notice, ...evaluated.notices] : evaluated.notices,
      }
    }

    // Load optional playtest script (explicit --script or games/<slug>/playtest.json or site/games/<slug>/play/playtest.json)
    let script: PlaytestScript | null = null
    const rawScriptFlag = typeof flags.script === 'string' ? flags.script.trim() : ''
    const defaultScriptCandidates = [
      resolve(projectDir, 'games', slug, 'playtest.json'),
      resolve(projectDir, 'site', 'games', slug, 'play', 'playtest.json'),
    ]
    const defaultScriptPath = defaultScriptCandidates.find((p) => existsSync(p)) ?? null
    const resolvedScriptPath = rawScriptFlag
      ? existsSync(resolve(cwd, rawScriptFlag))
        ? resolve(cwd, rawScriptFlag)
        : resolve(projectDir, rawScriptFlag)
      : defaultScriptPath
    if (rawScriptFlag && (!resolvedScriptPath || !existsSync(resolvedScriptPath))) {
      return {
        schema_version: 1,
        command_id: commandId,
        ok: false,
        status: 'failed',
        verdict: 'not_applicable',
        data: { slug, scriptPath: rawScriptFlag },
        error: {
          code: 'SCRIPT_FILE_NOT_FOUND',
          category: 'args',
          reason: `Playtest script file not found: ${rawScriptFlag}`,
          retryable: false,
          exit_code: EXIT_CODES.INVALID_ARGS,
        },
        notices: [],
      }
    }
    if (resolvedScriptPath && existsSync(resolvedScriptPath)) {
      const parsedScript = readJsonSafe(resolvedScriptPath)
      if (parsedScript && Array.isArray(parsedScript.steps)) {
        script = parsedScript as unknown as PlaytestScript
      }
    }

    const rawScreenshotsDir =
      typeof flags['screenshots-dir'] === 'string'
        ? flags['screenshots-dir']
        : typeof flags.screenshotsDir === 'string'
          ? flags.screenshotsDir
          : undefined
    const screenshotsDir = rawScreenshotsDir
      ? resolve(cwd, rawScreenshotsDir)
      : resolve(projectDir, '.aisaas', 'playtest', slug)

    const explicitUrl = typeof flags.url === 'string' && flags.url.trim().length > 0 ? flags.url.trim() : null
    let ephemeralServer: Awaited<ReturnType<typeof startEphemeralGameServer>> | null = null
    let targetUrl: URL

    try {
      if (explicitUrl && explicitUrl !== 'auto' && explicitUrl !== 'local') {
        targetUrl = resolvePlayTargetUrl(explicitUrl, slug)
      } else {
        const localSrv = resolveLocalPortalServerParams(projectDir, slug, 'web')
        if (!localSrv) {
          return {
            schema_version: 1,
            command_id: commandId,
            ok: true,
            status: 'completed',
            verdict: 'inconclusive',
            data: { slug, reason: 'No local games/<slug>/index.html found and --url was not provided.' },
            error: null,
            notices: [
              'Pass --url http://127.0.0.1:<port> for live Playwright playtest, --evidence <file.json> for offline evaluation, or add a game with `aisaaskit game add`.',
            ],
          }
        }
        ephemeralServer = await startEphemeralGameServer(localSrv.rootDir, {
          fallbackRoots: localSrv.fallbackRoots,
          startPath: localSrv.startPath,
        })
        targetUrl = resolvePlayTargetUrl(ephemeralServer.url, slug)
      }

      const evidenceOrErr = await collectLivePlaytestEvidence({
        slug,
        targetUrl,
        maxGameReadyMs,
        script,
        screenshotsDir,
        playwrightLoader: () => loadPlaywrightChromium(projectDir),
      })

      if ('unavailable' in evidenceOrErr) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: true,
          status: 'completed',
          verdict: 'inconclusive',
          data: { slug, url: targetUrl.toString(), reason: evidenceOrErr.unavailable },
          error: null,
          notices: [evidenceOrErr.unavailable],
        }
      }

      const res = executeGameCommand(commandId, {
        ...(evidenceOrErr as unknown as Record<string, unknown>),
        minFps,
      })
      return resolvedSlug.notice ? { ...res, notices: [resolvedSlug.notice, ...res.notices] } : res
    } finally {
      if (ephemeralServer) {
        await ephemeralServer.close()
      }
    }
  }

  if (commandId === 'game.ads.audit' && !flags.pages && !flags.sourceFiles) {
    const catalogRaw = resolvePortalCatalogFile(projectDir).raw
    const adsTxtPath = findAdsTxtPath(projectDir)
    const adsTxtContent = adsTxtPath ? readFileSync(adsTxtPath, 'utf8') : null

    const pages: PageAdArtifact[] = []
    const distDir = resolve(projectDir, 'dist')
    for (const htmlFile of walkDirFiles(distDir, new Set(['.html']))) {
      pages.push({
        path: '/' + relative(distDir, htmlFile).replace(/\\/g, '/'),
        html: readFileSync(htmlFile, 'utf8'),
      })
    }
    const sourceFiles: Record<string, string> = {}
    const auditSkipDirs = new Set([
      'node_modules',
      '.git',
      '.astro',
      '.aisaas',
      '.wrangler',
      'dist',
      'build',
    ])
    for (const scanDir of [
      resolve(projectDir, 'web', 'src'),
      resolve(projectDir, 'server'),
      resolve(projectDir, 'src'),
      resolve(projectDir, 'site'),
      resolve(projectDir, 'games'),
    ]) {
      for (const srcFile of walkDirFiles(scanDir, SOURCE_SCAN_EXTS, [], auditSkipDirs)) {
        sourceFiles[relative(projectDir, srcFile)] = readFileSync(srcFile, 'utf8')
      }
    }
    const rootIndexHtml = resolve(projectDir, 'index.html')
    if (existsSync(rootIndexHtml)) {
      sourceFiles['index.html'] = readFileSync(rootIndexHtml, 'utf8')
    }

    const explicitProvider =
      typeof flags.adProvider === 'string'
        ? flags.adProvider
        : typeof flags['ad-provider'] === 'string'
          ? flags['ad-provider']
          : typeof catalogRaw?.ad_provider === 'string'
            ? catalogRaw.ad_provider
            : null

    let inferredNotice: string | null = null
    let rawProvider: string
    if (explicitProvider !== null) {
      rawProvider = explicitProvider
    } else {
      const hasGoogleAdsTxt = Boolean(adsTxtContent && /google\.com\s*,\s*pub-/i.test(adsTxtContent))
      const hasGoogleAdPage = pages.some((p) =>
        /pagead2\.googlesyndication\.com|adsbygoogle/i.test(p.html),
      )
      if (hasGoogleAdsTxt || hasGoogleAdPage) {
        rawProvider = 'adsense'
        inferredNotice =
          'Inferred ad_provider="adsense" from local ads.txt / dist markup (no content/games.json ad_provider found).'
      } else {
        rawProvider = 'none'
      }
    }

    const adProvider: AdProvider = AdProviderSchema.safeParse(rawProvider).success
      ? (rawProvider as AdProvider)
      : 'none'

    const rawEnv = typeof flags.env === 'string' ? flags.env : ctx.env
    const remoteEnv: 'sandbox' | 'production' | null =
      rawEnv === 'production' || rawEnv === 'sandbox' ? rawEnv : null
    const resolvedProjectId = (
      (typeof flags.app === 'string' ? flags.app : '') ||
      (typeof flags.project === 'string' ? flags.project : '') ||
      ctx.project ||
      ctx.app ||
      ''
    ).trim()

    let remoteTelemetry: Awaited<ReturnType<typeof fetchRemoteAdTelemetry>> | null = null
    if (remoteEnv && resolvedProjectId) {
      const customFetcher =
        typeof flags.remoteFetcher === 'function'
          ? (flags.remoteFetcher as RemoteDashboardFetcher)
          : undefined
      remoteTelemetry = await fetchRemoteAdTelemetry({
        projectId: resolvedProjectId,
        env: remoteEnv,
        days: resolveNumericFlag(flags.days, 7),
        cwd,
        flags,
        ...(customFetcher ? { fetcher: customFetcher } : {}),
      })
    }

    const res = executeGameCommand(commandId, {
      adProvider,
      adsTxtContent,
      pages,
      sourceFiles,
      ...(remoteTelemetry?.slotTelemetry ? { slotTelemetry: remoteTelemetry.slotTelemetry } : {}),
      ...(remoteTelemetry?.geoAsnTelemetry
        ? { geoAsnTelemetry: remoteTelemetry.geoAsnTelemetry }
        : {}),
    })

    const notices = [...res.notices]
    if (inferredNotice) notices.unshift(inferredNotice)
    if (remoteTelemetry?.warning) notices.push(remoteTelemetry.warning)
    if (
      remoteTelemetry?.source === 'remote_dashboard' &&
      !remoteTelemetry.slotTelemetry &&
      adProvider !== 'none'
    ) {
      notices.push(
        'Connected to Control Plane telemetry, but zero ad-slot funnel events were recorded in the selected window; verify client ad event instrumentation or active ad serving.',
      )
    }

    const enrichedData =
      remoteTelemetry && res.data && typeof res.data === 'object'
        ? { ...(res.data as Record<string, unknown>), remoteTelemetry }
        : res.data

    return { ...res, data: enrichedData, notices }
  }

  if (commandId === 'game.policy.sync' && !flags.previousPack) {
    const channel = PolicyChannelSchema.parse(flags.channel) as PolicyChannel
    const latest = loadBuiltinPolicyPack(channel)
    const snapshotPath = resolve(projectDir, '.aisaas', 'policies', `${channel}.json`)
    const dryRun = resolveDryRun(ctx, flags)

    let previousPack: PolicyPack = latest
    const existingRaw = readJsonSafe(snapshotPath)
    if (existingRaw) {
      const parsedPrev = PolicyPackSchema.safeParse(existingRaw)
      if (parsedPrev.success) {
        previousPack = parsedPrev.data
      }
    }

    const registeredGames = readActiveCatalogGames(projectDir).map((g) => ({
      slug: String(g.slug),
      channels: Array.isArray(g.channels) ? g.channels.map(String) : undefined,
    }))

    const feedbackReason =
      typeof flags['feedback-reason'] === 'string'
        ? flags['feedback-reason'].trim()
        : typeof flags.feedbackReason === 'string'
          ? flags.feedbackReason.trim()
          : ''
    const feedbackTicket =
      typeof flags['feedback-ticket'] === 'string'
        ? flags['feedback-ticket'].trim()
        : typeof flags.feedbackTicket === 'string'
          ? flags.feedbackTicket.trim()
          : 'TK-LOCAL-FEEDBACK'
    const forbiddenPattern =
      typeof flags['forbidden-pattern'] === 'string'
        ? flags['forbidden-pattern'].trim()
        : typeof flags.forbiddenPattern === 'string'
          ? flags.forbiddenPattern.trim()
          : undefined

    let targetPack: PolicyPack = existingRaw && PolicyPackSchema.safeParse(existingRaw).success
      ? previousPack
      : latest
    let feedbackRecorded: ReturnType<typeof recordRejectionFeedback> | null = null
    if (feedbackReason.length > 0) {
      const resolvedProj =
        (typeof flags.app === 'string' ? flags.app : '') ||
        (typeof flags.project === 'string' ? flags.project : '') ||
        ctx.project ||
        ctx.app ||
        'local-project'
      feedbackRecorded = recordRejectionFeedback(
        targetPack,
        {
          project_id: resolvedProj,
          ticket_id: feedbackTicket,
          channel,
          rejection_reason: feedbackReason,
          evidence_refs: [],
        },
        { ...(forbiddenPattern ? { forbiddenPattern } : {}) },
      )
      targetPack = feedbackRecorded.updatedPolicyPack
    } else {
      targetPack = latest
    }

    const diff = diffPolicyPack(previousPack, targetPack, registeredGames)

    let snapshotWritten = false
    if (!dryRun) {
      mkdirSync(dirname(snapshotPath), { recursive: true })
      writeFileSync(snapshotPath, `${JSON.stringify(targetPack, null, 2)}\n`, 'utf8')
      snapshotWritten = true
    }

    return {
      schema_version: 1,
      command_id: commandId,
      ok: true,
      status: 'completed',
      verdict: 'passed',
      data: {
        channel,
        version: targetPack.version,
        pack: targetPack,
        diff,
        ...(feedbackRecorded
          ? { newRule: feedbackRecorded.newRule, memoryEntry: feedbackRecorded.memoryEntry }
          : {}),
        dryRun,
        snapshotPath,
        snapshotWritten,
      },
      error: null,
      notices: dryRun
        ? ['Dry-run mode: skipped writing local policy snapshot to .aisaas/policies/.']
        : [],
    }
  }

  if (commandId === 'game.policy.check' && flags.hasTrustPages === undefined) {
    const channel = PolicyChannelSchema.parse(flags.channel) as PolicyChannel
    const checkAll = isTruthyFlag(flags.all)

    if (checkAll) {
      const activeGames = readActiveCatalogGames(projectDir)
      if (activeGames.length === 0) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: null,
          error: {
            code: 'NO_GAMES_FOUND',
            category: 'args',
            reason: `No active games found in ${resolve(projectDir, 'content', 'games.json')} for --all policy check.`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }

      for (const entry of activeGames) {
        const entrySlug = String(entry.slug).trim()
        if (!isValidGameSlug(entrySlug)) {
          return invalidSlugEnvelope(commandId, entrySlug)
        }
      }

      const checks: Array<Record<string, unknown>> = []
      const failedChecks: Array<{ slug: string; failedCount: number }> = []
      const a4BlockerSet = new Set<string>()
      let policyVersion: string | undefined

      for (const entry of activeGames) {
        const entrySlug = String(entry.slug).trim()
        const ctxInput: GameComplianceContext & { channel: PolicyChannel } = {
          ...buildComplianceContextFromDisk(projectDir, entrySlug, channel),
          channel,
        }
        const singleRes = executeGameCommand(commandId, ctxInput as unknown as Record<string, unknown>)
        const singleData = (singleRes.data ?? {}) as Record<string, unknown>
        if (!policyVersion && typeof singleData.policyVersion === 'string') {
          policyVersion = singleData.policyVersion
        }
        if (Array.isArray(singleData.a4Blockers)) {
          for (const b of singleData.a4Blockers) {
            if (typeof b === 'string') a4BlockerSet.add(b)
          }
        }
        checks.push(singleData)
        if (!singleRes.ok) {
          const failedRules = Array.isArray(singleData.failedRules) ? singleData.failedRules : []
          failedChecks.push({ slug: entrySlug, failedCount: failedRules.length })
        }
      }

      const allOk = failedChecks.length === 0
      return {
        schema_version: 1,
        command_id: commandId,
        ok: allOk,
        status: allOk ? 'completed' : 'failed',
        verdict: allOk ? 'passed' : 'failed',
        data: {
          ok: allOk,
          all: true,
          channel,
          policyVersion: policyVersion ?? loadBuiltinPolicyPack(channel).version,
          total: checks.length,
          passed: checks.length - failedChecks.length,
          failed: failedChecks.length,
          failedSlugs: failedChecks.map((f) => f.slug),
          a4Blockers: Array.from(a4BlockerSet),
          checks,
        },
        error: allOk
          ? null
          : {
              code: 'POLICY_CHECK_FAILED',
              category: 'policy',
              reason: `${failedChecks.length}/${checks.length} game policy check(s) failed for ${channel} (${failedChecks.map((f) => `${f.slug}: ${f.failedCount} rule(s)`).join('; ')})`,
              retryable: false,
              exit_code: EXIT_CODES.GATE_FAILED,
            },
        notices: [],
      }
    }

    const resolvedSlug = resolveSingleGameSlugOrError(commandId, projectDir, flags.slug)
    if ('errorEnvelope' in resolvedSlug) {
      return resolvedSlug.errorEnvelope
    }
    const ctxInput: GameComplianceContext & { channel: PolicyChannel } = {
      ...buildComplianceContextFromDisk(projectDir, resolvedSlug.slug, channel),
      channel,
    }
    const res = executeGameCommand(commandId, ctxInput as unknown as Record<string, unknown>)
    if (resolvedSlug.notice) {
      return { ...res, notices: [resolvedSlug.notice, ...res.notices] }
    }
    return res
  }

  if (commandId === 'game.build') {
    const rawProjectDir =
      typeof flags.dir === 'string'
        ? flags.dir
        : typeof flags.projectDir === 'string'
          ? flags.projectDir
          : typeof flags['project-dir'] === 'string'
            ? flags['project-dir']
            : undefined
    const baseDir = rawProjectDir ? resolve(cwd, rawProjectDir) : projectDir
    const catalogRaw =
      resolvePortalCatalogFile(baseDir).raw ?? resolvePortalCatalogFile(projectDir).raw
    const games = Array.isArray(catalogRaw?.games) ? (catalogRaw.games as Array<Record<string, unknown>>) : []
    const target = String(flags.target ?? 'web') as BuildGameOptions['target']
    const rawChannelAppId =
      flags['channel-app-id'] ?? flags.channelAppId ?? flags['app-id'] ?? flags.appId
    const appId = typeof rawChannelAppId === 'string' ? rawChannelAppId : undefined
    const dryRun = resolveDryRun(ctx, flags)
    const buildAll = isTruthyFlag(flags.all)

    if (buildAll) {
      const activeGames = readActiveCatalogGames(baseDir)
      if (activeGames.length === 0) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: null,
          error: {
            code: 'NO_GAMES_FOUND',
            category: 'args',
            reason: `No active games found in ${resolve(baseDir, 'content', 'games.json')} for --all build.`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }

      for (const entry of activeGames) {
        const entrySlug = String(entry.slug)
        if (!isValidGameSlug(entrySlug)) {
          return invalidSlugEnvelope(commandId, entrySlug)
        }
      }

      if (dryRun) {
        const planned = activeGames.map((entry) => {
          const entrySlug = String(entry.slug)
          const entryEngine = String(flags.engine ?? entry.engine ?? 'html5') as BuildGameOptions['engine']
          const effectiveDir = resolveGameProjectDir(baseDir, entrySlug, entryEngine)
          return {
            ok: true,
            exitCode: EXIT_CODES.OK,
            slug: entrySlug,
            engine: entryEngine,
            target,
            outDir: join(effectiveDir, 'build', target),
            dryRun: true,
            attempts: 0,
            bytes: 0,
            mainBytes: 0,
            subpackageBytes: 0,
            totalBytes: 0,
            mb: '0.00',
            budget: null,
            totalBudget: null,
            xhsShimInjected: false,
            integrity: null,
            error: null,
          }
        })
        return {
          schema_version: 1,
          command_id: commandId,
          ok: true,
          status: 'completed',
          verdict: 'passed',
          data: {
            all: true,
            dryRun: true,
            target,
            total: planned.length,
            passed: planned.length,
            failed: 0,
            bytes: 0,
            builds: planned,
          },
          error: null,
          notices: ['Dry-run mode: skipped game build execution and disk writes.'],
        }
      }

      const builds: BuildGameResult[] = []
      for (const entry of activeGames) {
        const entrySlug = String(entry.slug)
        const entryEngine = String(flags.engine ?? entry.engine ?? 'html5') as BuildGameOptions['engine']
        builds.push(
          buildGame({
            slug: entrySlug,
            engine: entryEngine,
            target,
            projectDir: baseDir,
            ...(appId ? { appId } : {}),
          }),
        )
      }

      const failedBuilds = builds.filter((b) => !b.ok)
      const allOk = failedBuilds.length === 0
      const totalBytes = builds.reduce((sum, b) => sum + b.bytes, 0)
      const firstFailed = failedBuilds[0]
      return {
        schema_version: 1,
        command_id: commandId,
        ok: allOk,
        status: allOk ? 'completed' : 'failed',
        verdict: allOk ? 'passed' : 'failed',
        data: {
          all: true,
          dryRun: false,
          target,
          total: builds.length,
          passed: builds.length - failedBuilds.length,
          failed: failedBuilds.length,
          bytes: totalBytes,
          mainBytes: builds.reduce((sum, b) => sum + b.mainBytes, 0),
          subpackageBytes: builds.reduce((sum, b) => sum + b.subpackageBytes, 0),
          totalBytes,
          builds,
        },
        error: allOk
          ? null
          : {
              code:
                (firstFailed?.budget && !firstFailed.budget.pass) ||
                (firstFailed?.totalBudget && !firstFailed.totalBudget.pass)
                  ? 'PACKAGE_BUDGET_EXCEEDED'
                  : 'GAME_BUILD_FAILED',
              category: 'build',
              reason: `${failedBuilds.length}/${builds.length} game build(s) failed (${failedBuilds.map((b) => `${b.slug}: ${b.error ?? 'failed'}`).join('; ')})`,
              retryable: false,
              exit_code: firstFailed?.exitCode ?? EXIT_CODES.EXECUTION_FAILED,
            },
        notices: [],
      }
    }

    const slug = String(flags.slug ?? games[0]?.slug ?? 'demo-game')
    if (!isValidGameSlug(slug)) {
      return invalidSlugEnvelope(commandId, slug)
    }
    const matched = games.find((g) => g.slug === slug) ?? games[0]
    const engine = String(flags.engine ?? matched?.engine ?? 'html5')
    return executeGameCommand(commandId, {
      ...flags,
      slug,
      engine,
      target,
      dryRun,
      ...(appId ? { appId } : {}),
      projectDir: baseDir,
    })
  }

  if (commandId === 'game.pack' && !flags.files) {
    const rawSourceDir =
      typeof flags.sourceDir === 'string'
        ? flags.sourceDir
        : typeof flags['source-dir'] === 'string'
          ? flags['source-dir']
          : undefined
    const rawOutDir =
      typeof flags.outDir === 'string'
        ? flags.outDir
        : typeof flags['out-dir'] === 'string'
          ? flags['out-dir']
          : undefined
    const rawZipOut =
      typeof flags.zipOut === 'string'
        ? flags.zipOut
        : typeof flags['zip-out'] === 'string'
          ? flags['zip-out']
          : undefined
    const channelStr = String(flags.channel ?? 'playgama')
    const hintTarget = isMiniGameChannel(channelStr) ? channelStr : 'web'
    const buildSubdirs =
      channelStr === 'wx'
        ? ['wx', 'wechatgame']
        : channelStr === 'tt'
          ? ['tt', 'bytedance']
          : channelStr === 'xhs'
            ? ['xhs', 'xiaohongshu']
            : ['web', 'web-mobile']
    const dryRun = resolveDryRun(ctx, flags)

    const resolvePackSourceDir = (
      targetSlug: string,
      isBatch: boolean,
    ): { sourceDir: string | null; checkedPaths: string[] } => {
      const checkedPaths: string[] = []
      if (rawSourceDir) {
        if (isBatch) {
          const perGameExplicit = resolve(cwd, rawSourceDir, targetSlug)
          checkedPaths.push(perGameExplicit)
          if (existsSync(perGameExplicit)) {
            return { sourceDir: perGameExplicit, checkedPaths }
          }
        }
        const explicitDir = resolve(cwd, rawSourceDir)
        checkedPaths.push(explicitDir)
        return { sourceDir: existsSync(explicitDir) ? explicitDir : null, checkedPaths }
      }
      const multiGame = isMultiGamePortalDir(projectDir)
      const candidates = [
        ...buildSubdirs.map((sub) => resolve(projectDir, 'games', targetSlug, 'build', sub)),
        ...buildSubdirs.map((sub) => resolve(projectDir, 'site', 'games', targetSlug, 'play', 'build', sub)),
        ...buildSubdirs.map((sub) => resolve(projectDir, '..', 'chaoschemy-cocos', 'games', targetSlug, 'build', sub)),
        resolve(projectDir, 'games', targetSlug, 'dist'),
        ...(!isMiniGameChannel(channelStr)
          ? [
              resolve(projectDir, 'site', 'games', targetSlug, 'play', 'app'),
              resolve(projectDir, 'site', 'games', targetSlug, 'play'),
              resolve(projectDir, 'dist', 'games', targetSlug, 'play', 'app'),
              resolve(projectDir, 'dist', 'games', targetSlug, 'play'),
              resolve(projectDir, 'dist', 'games', targetSlug, 'baseline'),
            ]
          : []),
        resolve(projectDir, 'games', targetSlug),
        ...(!multiGame ? [resolve(projectDir, 'dist')] : []),
      ]
      checkedPaths.push(...candidates)
      return { sourceDir: candidates.find((candidate) => existsSync(candidate)) ?? null, checkedPaths }
    }

    const packAll = isTruthyFlag(flags.all)
    if (packAll) {
      const activeGames = readActiveCatalogGames(projectDir)
      if (activeGames.length === 0) {
        return {
          schema_version: 1,
          command_id: commandId,
          ok: false,
          status: 'failed',
          verdict: 'not_applicable',
          data: null,
          error: {
            code: 'NO_GAMES_FOUND',
            category: 'args',
            reason: `No active games found in ${resolve(projectDir, 'content', 'games.json')} for --all pack.`,
            retryable: false,
            exit_code: EXIT_CODES.INVALID_ARGS,
          },
          notices: [],
        }
      }

      for (const entry of activeGames) {
        const entrySlug = String(entry.slug).trim()
        if (!isValidGameSlug(entrySlug)) {
          return invalidSlugEnvelope(commandId, entrySlug)
        }
      }

      const packs: Array<Record<string, unknown>> = []
      const failedPacks: Array<{ slug: string; code: string; reason: string; exitCode: number }> = []
      let mainBytes = 0
      let subpackageBytes = 0
      let totalBytes = 0

      for (const entry of activeGames) {
        const entrySlug = String(entry.slug).trim()
        const { sourceDir, checkedPaths } = resolvePackSourceDir(entrySlug, true)
        if (!sourceDir) {
          const reason = `No build output or game directory found for "${entrySlug}".`
          packs.push({
            ok: false,
            slug: entrySlug,
            channel: channelStr,
            bytes: 0,
            checkedPaths,
            errorCode: 'BUILD_OUTPUT_MISSING',
            reason,
          })
          failedPacks.push({
            slug: entrySlug,
            code: 'BUILD_OUTPUT_MISSING',
            reason,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
          continue
        }

        const defaultBatchZip =
          !dryRun && !isMiniGameChannel(channelStr) && !rawOutDir
            ? resolve(projectDir, '.aisaas', 'packages', `${entrySlug}-${channelStr}.zip`)
            : undefined
        const singleRes = executeGameCommand(commandId, {
          ...flags,
          slug: entrySlug,
          sourceDir,
          ...(rawOutDir ? { outDir: resolve(cwd, rawOutDir, entrySlug) } : {}),
          ...(rawZipOut
            ? { zipPath: resolve(cwd, rawZipOut, `${entrySlug}-${channelStr}.zip`) }
            : defaultBatchZip
              ? { zipPath: defaultBatchZip }
              : {}),
          dryRun,
        })
        const singleData = (singleRes.data ?? {}) as Record<string, unknown>
        mainBytes += typeof singleData.mainBytes === 'number' ? singleData.mainBytes : 0
        subpackageBytes +=
          typeof singleData.subpackageBytes === 'number' ? singleData.subpackageBytes : 0
        totalBytes += typeof singleData.bytes === 'number' ? singleData.bytes : 0
        packs.push(singleData)
        if (!singleRes.ok) {
          failedPacks.push({
            slug: entrySlug,
            code: singleRes.error?.code ?? 'CHANNEL_COMPLIANCE_FAILED',
            reason: singleRes.error?.reason ?? 'Pack failed',
            exitCode: singleRes.error?.exit_code ?? EXIT_CODES.GATE_FAILED,
          })
        }
      }

      const allOk = failedPacks.length === 0
      const firstFailed = failedPacks[0]
      return {
        schema_version: 1,
        command_id: commandId,
        ok: allOk,
        status: allOk ? 'completed' : 'failed',
        verdict: allOk ? 'passed' : 'failed',
        data: {
          ok: allOk,
          all: true,
          dryRun,
          channel: channelStr,
          total: packs.length,
          passed: packs.length - failedPacks.length,
          failed: failedPacks.length,
          bytes: totalBytes,
          mainBytes,
          subpackageBytes,
          totalBytes,
          failedSlugs: failedPacks.map((f) => f.slug),
          packs,
        },
        error: allOk
          ? null
          : {
              code: firstFailed?.code ?? 'CHANNEL_COMPLIANCE_FAILED',
              category: 'pack',
              reason: `${failedPacks.length}/${packs.length} game pack(s) failed (${failedPacks.map((f) => `${f.slug}: ${f.reason}`).join('; ')})`,
              retryable: false,
              exit_code: (firstFailed?.exitCode ?? EXIT_CODES.GATE_FAILED) as typeof EXIT_CODES.GATE_FAILED,
            },
        notices: [],
      }
    }

    const resolvedSlug = resolveSingleGameSlugOrError(commandId, projectDir, flags.slug)
    if ('errorEnvelope' in resolvedSlug) {
      return resolvedSlug.errorEnvelope
    }
    const slug = resolvedSlug.slug
    const { sourceDir, checkedPaths } = resolvePackSourceDir(slug, false)

    if (!sourceDir) {
      return {
        schema_version: 1,
        command_id: commandId,
        ok: false,
        status: 'failed',
        verdict: 'not_applicable',
        data: {
          slug,
          channel: channelStr,
          checkedPaths,
        },
        error: {
          code: 'BUILD_OUTPUT_MISSING',
          category: 'pack',
          reason: `No build output or game directory found for "${slug}".`,
          hint: `Run aisaaskit game build --slug ${slug} --target ${hintTarget} or pnpm build first`,
          retryable: false,
          exit_code: EXIT_CODES.INVALID_ARGS,
        },
        notices: resolvedSlug.notice ? [resolvedSlug.notice] : [],
      }
    }

    const defaultSingleZip =
      !dryRun && !isMiniGameChannel(channelStr) && !rawOutDir && !rawZipOut
        ? resolve(projectDir, '.aisaas', 'packages', `${slug}-${channelStr}.zip`)
        : undefined
    const res = executeGameCommand(commandId, {
      ...flags,
      slug,
      sourceDir,
      ...(rawOutDir ? { outDir: resolve(cwd, rawOutDir) } : {}),
      ...(rawZipOut
        ? { zipPath: resolve(cwd, rawZipOut) }
        : defaultSingleZip
          ? { zipPath: defaultSingleZip }
          : {}),
      dryRun,
    })
    if (resolvedSlug.notice) {
      return { ...res, notices: [resolvedSlug.notice, ...res.notices] }
    }
    return res
  }

  if (commandId === 'game.publish' && !flags.complianceContext) {
    const catalogRaw = resolvePortalCatalogFile(projectDir).raw
    const games = Array.isArray(catalogRaw?.games) ? (catalogRaw.games as Array<Record<string, unknown>>) : []
    const slug = String(flags.slug ?? games[0]?.slug ?? 'demo-game')
    if (!isValidGameSlug(slug)) {
      return invalidSlugEnvelope(commandId, slug)
    }
    const channel = String(flags.channel ?? 'itch')
    const mode = String(flags.mode ?? 'preview_upload')
    const dryRun = resolveDryRun(ctx, flags)
    const complianceContext = buildComplianceContextFromDisk(projectDir, slug, channel)
    const entry = games.find((g) => g.slug === slug)
    const gameVersion = typeof entry?.version === 'string' ? entry.version : '1.0.0'
    const explicitUploader =
      typeof flags.previewUploader === 'function'
        ? (flags.previewUploader as PublishGameRequest['previewUploader'])
        : undefined
    const resolvedUploader =
      explicitUploader ??
      (!dryRun
        ? resolveConfiguredPreviewUploader({
            projectDir,
            slug,
            channel: channel as ResolvePreviewUploaderOptions['channel'],
            version: gameVersion,
          })
        : undefined)

    return executeGameCommand(commandId, {
      ...flags,
      slug,
      channel,
      mode,
      complianceContext,
      ...(resolvedUploader ? { previewUploader: resolvedUploader } : {}),
      dryRun,
      bypassQualification:
        isTruthyFlag(flags.bypassQualification) || isTruthyFlag(flags['bypass-qualification']),
    })
  }

  return executeGameCommand(commandId, flags)
}

export function registerGameService(registry: CommandRegistry): void {
  registry.registerService(
    'game',
    'builtin',
    'HTML5 & CN mini-game release, channel policies, and packaging',
  )
  for (const spec of GAME_COMMAND_SPECS) {
    registry.register(
      spec,
      async (ctx) => {
        if (
          !ctx.dryRun &&
          !ctx.yes &&
          (spec.confirmation === 'required' ||
            (spec.confirmation === 'production' && ctx.env === 'production'))
        ) {
          throw new CliExecutionError({
            code: 'CONFIRMATION_REQUIRED',
            category: 'authorization',
            reason: `Command "${spec.path.join(' ')}" requires explicit --yes confirmation${spec.confirmation === 'production' ? ' in production' : ''}.`,
            exitCode: EXIT_CODES.AWAITING_AUTH,
            hint: spec.supports.dryRun
              ? 'Pass --dry-run to preview or --yes to confirm execution.'
              : 'Pass --yes to confirm execution.',
          })
        }
        const env = await execute(spec.id, {
          cwd: ctx.cwd,
          app: ctx.app,
          project: ctx.project,
          env: ctx.env,
          projectDir: ctx.projectDir,
          positionals: ctx.positionals,
          flags: ctx.flags,
          dryRun: ctx.dryRun,
        })
        if (!env.ok) {
          throw new CliExecutionError({
            code: env.error?.code ?? 'GAME_EXECUTION_FAILED',
            category: env.error?.category ?? 'game',
            reason: env.error?.reason ?? `Command "${spec.id}" failed`,
            hint: env.error?.hint,
            retryable: env.error?.retryable ?? false,
            exitCode: (env.error?.exit_code ?? EXIT_CODES.EXECUTION_FAILED) as never,
            data: env.data ?? null,
            verdict: env.verdict,
          })
        }
        return okResult(spec.id, env.data ?? null, {
          verdict: env.verdict,
          notices: env.notices,
        })
      },
      { service: 'game' },
    )
  }
}
