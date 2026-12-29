import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { EXIT_CODES, type ExitCode } from '@aisaaskit/contracts'
import {
  isMiniGameChannel,
  type BuildTarget,
  type GameEngine,
  type PolicyChannel,
} from '@aisaaskit/game-sdk'
import { BUILTIN_POLICY_CHANNELS, loadBuiltinPolicyPack } from './policy.js'

export const MINIGAME_MAIN_PACKAGE_BUDGET_BYTES = 4 * 1024 * 1024 // 4.00 MB (4,194,304 bytes)
export const MINIGAME_TOTAL_PACKAGE_BUDGET_BYTES = 30 * 1024 * 1024 // 30.00 MB (31,457,280 bytes)
export const COCOS_SUCCESS_EXIT_CODES: readonly number[] = [0, 36]
export const XHS_COMPAT_SHIM =
  "if (typeof wx === 'undefined' && typeof xhs !== 'undefined') { globalThis.wx = xhs; }"

export type CocosPlatformKey = 'web-mobile' | 'wechatgame' | 'bytedance' | 'xiaohongshu'

export function mapTargetToCocosPlatform(target: BuildTarget): CocosPlatformKey {
  switch (target) {
    case 'web':
      return 'web-mobile'
    case 'wx':
      return 'wechatgame'
    case 'tt':
      return 'bytedance'
    case 'xhs':
      return 'xiaohongshu'
  }
}

export interface PackageBudgetResult {
  pass: boolean
  bytes: number
  mb: string
  limitBytes: number
  limitMb: string
  overflowBytes: number
  exitCode: ExitCode
}

export function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(2)
}

export function evaluatePackageBudget(
  bytes: number,
  limitBytes: number = MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
): PackageBudgetResult {
  const pass = bytes <= limitBytes
  return {
    pass,
    bytes,
    mb: formatMb(bytes),
    limitBytes,
    limitMb: formatMb(limitBytes),
    overflowBytes: pass ? 0 : bytes - limitBytes,
    exitCode: pass ? EXIT_CODES.OK : EXIT_CODES.GATE_FAILED,
  }
}

export function getDirectorySizeBytes(dirPath: string): number {
  let total = 0
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      total += getDirectorySizeBytes(full)
    } else if (entry.isFile()) {
      total += statSync(full).size
    }
  }
  return total
}

export interface MiniGamePackageByteBreakdown {
  mainBytes: number
  subpackageBytes: number
  totalBytes: number
  subpackageRoots: string[]
}

export function resolveMiniGamePackageLimits(channel: string): {
  maxMainBytes: number
  maxTotalBytes: number
} {
  if (BUILTIN_POLICY_CHANNELS.includes(channel as PolicyChannel)) {
    const pack = loadBuiltinPolicyPack(channel as PolicyChannel)
    return {
      maxMainBytes: pack.package_limits.max_main_bytes,
      maxTotalBytes: pack.package_limits.max_total_bytes,
    }
  }
  return {
    maxMainBytes: MINIGAME_MAIN_PACKAGE_BUDGET_BYTES,
    maxTotalBytes: MINIGAME_TOTAL_PACKAGE_BUDGET_BYTES,
  }
}

export function parseMiniGameSubpackageRoots(
  rawGameJson: string | Uint8Array | Record<string, unknown> | null | undefined,
): string[] {
  if (!rawGameJson) return []
  let parsed: unknown = rawGameJson
  if (typeof rawGameJson === 'string') {
    try {
      parsed = JSON.parse(rawGameJson)
    } catch {
      return []
    }
  } else if (rawGameJson instanceof Uint8Array) {
    try {
      parsed = JSON.parse(new TextDecoder().decode(rawGameJson))
    } catch {
      return []
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []

  const doc = parsed as Record<string, unknown>
  const entries = [
    ...(Array.isArray(doc.subpackages) ? doc.subpackages : []),
    ...(Array.isArray(doc.subPackages) ? doc.subPackages : []),
  ]
  const roots = new Set<string>()
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rawRoot = (item as Record<string, unknown>).root
    if (typeof rawRoot !== 'string') continue
    let norm = rawRoot.replace(/\\/g, '/').trim()
    while (norm.startsWith('./')) {
      norm = norm.slice(2)
    }
    norm = norm.replace(/^\/+|\/+$/g, '')
    if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
      continue
    }
    roots.add(norm)
  }
  return [...roots].sort()
}

export function isPathInSubpackageRoots(relPath: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return false
  let clean = relPath.replace(/\\/g, '/').trim()
  while (clean.startsWith('./')) {
    clean = clean.slice(2)
  }
  clean = clean.replace(/^\/+/, '')
  return roots.some((root) => clean === root || clean.startsWith(`${root}/`))
}

export function measureFilesPackageBytes(
  files: Record<string, string | Uint8Array>,
): MiniGamePackageByteBreakdown {
  let gameJsonRaw: string | Uint8Array | undefined = files['game.json']
  if (gameJsonRaw === undefined) {
    for (const [k, v] of Object.entries(files)) {
      const cleanKey = k.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
      if (cleanKey === 'game.json') {
        gameJsonRaw = v
        break
      }
    }
  }
  const subpackageRoots = parseMiniGameSubpackageRoots(gameJsonRaw)
  const encoder = new TextEncoder()
  let totalBytes = 0
  let subpackageBytes = 0

  for (const [filePath, content] of Object.entries(files)) {
    const size = typeof content === 'string' ? encoder.encode(content).byteLength : content.byteLength
    totalBytes += size
    if (isPathInSubpackageRoots(filePath, subpackageRoots)) {
      subpackageBytes += size
    }
  }

  return {
    mainBytes: totalBytes - subpackageBytes,
    subpackageBytes,
    totalBytes,
    subpackageRoots,
  }
}

export function measureDirectoryPackageBytes(
  dirPath: string,
  opts?: {
    ignoreDirs?: ReadonlySet<string>
    skipFile?: (relPath: string, entryName: string) => boolean
  },
): MiniGamePackageByteBreakdown {
  if (!existsSync(dirPath)) {
    return { mainBytes: 0, subpackageBytes: 0, totalBytes: 0, subpackageRoots: [] }
  }
  const gameJsonPath = join(dirPath, 'game.json')
  const subpackageRoots = existsSync(gameJsonPath)
    ? parseMiniGameSubpackageRoots(readFileSync(gameJsonPath, 'utf8'))
    : []

  let totalBytes = 0
  let subpackageBytes = 0

  const walk = (currentDir: string): void => {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const full = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (opts?.ignoreDirs?.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile()) {
        const rel = relative(dirPath, full).replace(/\\/g, '/')
        if (opts?.skipFile?.(rel, entry.name)) continue
        const size = statSync(full).size
        totalBytes += size
        if (isPathInSubpackageRoots(rel, subpackageRoots)) {
          subpackageBytes += size
        }
      }
    }
  }

  walk(dirPath)
  return {
    mainBytes: totalBytes - subpackageBytes,
    subpackageBytes,
    totalBytes,
    subpackageRoots,
  }
}

export interface CocosIntegrityResult {
  ok: boolean
  sceneCount: number
  resourcePathCount: number
  error: string | null
}

function findConfigJson(dirPath: string): string | null {
  if (!existsSync(dirPath)) return null
  const hit = readdirSync(dirPath).find((name) => /^config(\.[a-f0-9]+)?\.json$/i.test(name))
  return hit ? join(dirPath, hit) : null
}

/**
 * Verifies Cocos 3.8 headless build output to catch the asset-db race
 * that produces empty scenes or empty resources paths (white-screen bug).
 */
export function verifyCocosBundleIntegrity(outDir: string): CocosIntegrityResult {
  const mainDir = join(outDir, 'assets', 'main')
  const resDir = join(outDir, 'assets', 'resources')
  const mainCfgPath = findConfigJson(mainDir)
  const resCfgPath = findConfigJson(resDir)

  if (!mainCfgPath) {
    return {
      ok: false,
      sceneCount: 0,
      resourcePathCount: 0,
      error: `Missing main config*.json under ${mainDir}`,
    }
  }

  let mainCfg: Record<string, unknown>
  try {
    mainCfg = JSON.parse(readFileSync(mainCfgPath, 'utf8')) as Record<string, unknown>
  } catch (err) {
    return {
      ok: false,
      sceneCount: 0,
      resourcePathCount: 0,
      error: `Invalid JSON in ${mainCfgPath}: ${String(err)}`,
    }
  }

  const scenes = (mainCfg.scenes ?? {}) as Record<string, unknown>
  const sceneCount = Object.keys(scenes).length
  if (sceneCount === 0) {
    return {
      ok: false,
      sceneCount: 0,
      resourcePathCount: 0,
      error: `Empty scenes map in ${mainCfgPath} (Cocos CLI headless asset-db race)`,
    }
  }

  if (!resCfgPath) {
    return {
      ok: false,
      sceneCount,
      resourcePathCount: 0,
      error: `Missing resources config*.json under ${resDir}`,
    }
  }

  let resCfg: Record<string, unknown>
  try {
    resCfg = JSON.parse(readFileSync(resCfgPath, 'utf8')) as Record<string, unknown>
  } catch (err) {
    return {
      ok: false,
      sceneCount,
      resourcePathCount: 0,
      error: `Invalid JSON in ${resCfgPath}: ${String(err)}`,
    }
  }

  const paths = (resCfg.paths ?? {}) as Record<string, unknown>
  const resourcePathCount = Object.keys(paths).length
  if (resourcePathCount === 0) {
    return {
      ok: false,
      sceneCount,
      resourcePathCount: 0,
      error: `Empty resources paths in ${resCfgPath} (Cocos CLI headless asset-db race)`,
    }
  }

  return {
    ok: true,
    sceneCount,
    resourcePathCount,
    error: null,
  }
}

export function injectXhsCompatShim(gameJsContent: string): {
  content: string
  injected: boolean
} {
  if (gameJsContent.includes('globalThis.wx = xhs')) {
    return { content: gameJsContent, injected: false }
  }
  return {
    content: `${XHS_COMPAT_SHIM}\n${gameJsContent}`,
    injected: true,
  }
}

export function patchMiniGameProjectConfig(
  outDir: string,
  updates: Record<string, unknown>,
): string {
  const cfgPath = join(outDir, 'project.config.json')
  const existing = existsSync(cfgPath)
    ? (JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>)
    : {}
  const merged = { ...existing, ...updates }
  writeFileSync(cfgPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  return cfgPath
}

export function injectXhsCompatShimInDir(
  outDir: string,
  slug: string,
  appId?: string,
): { gameJsPath: string; injected: boolean } {
  const gameJsPath = join(outDir, 'game.js')
  if (!existsSync(gameJsPath)) {
    throw new Error(`Missing game.js in xiaohongshu package: ${gameJsPath}`)
  }
  const original = readFileSync(gameJsPath, 'utf8')
  const { content, injected } = injectXhsCompatShim(original)
  if (injected) {
    writeFileSync(gameJsPath, content, 'utf8')
  }
  patchMiniGameProjectConfig(outDir, {
    compileType: 'game',
    appid: appId || 'xhs_test_appid',
    projectname: slug,
  })
  return { gameJsPath, injected }
}

export type CocosExecFn = (params: {
  cocosBin: string
  projectDir: string
  configPath: string
  platformKey: Exclude<CocosPlatformKey, 'xiaohongshu'>
  attempt: number
}) => { status: number | null; stderr?: string }

function defaultCocosExec(params: {
  cocosBin: string
  projectDir: string
  configPath: string
}): { status: number | null; stderr?: string } {
  const res = spawnSync(
    params.cocosBin,
    ['--project', params.projectDir, '--build', `configPath=${params.configPath}`],
    { encoding: 'utf8', stdio: 'pipe' },
  )
  return { status: res.status, stderr: res.stderr }
}

export function findCocosBinary(): string | null {
  const envBin = process.env.COCOS_CREATOR_BIN
  if (envBin && existsSync(envBin)) {
    return envBin
  }
  const roots = [
    '/Applications/Cocos/Creator',
    '/Applications/CocosCreator/Creator',
    join(process.env.HOME || '', 'Cocos/Creator'),
  ]
  for (const base of roots) {
    if (!existsSync(base)) continue
    const versions = readdirSync(base)
      .filter((name) => /^3\.8\./.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const ver of versions) {
      const bin = join(base, ver, 'CocosCreator.app/Contents/MacOS/CocosCreator')
      if (existsSync(bin)) return bin
    }
  }
  const direct = '/Applications/CocosCreator.app/Contents/MacOS/CocosCreator'
  if (existsSync(direct)) return direct
  return null
}

export interface BuildGameOptions {
  slug: string
  engine: GameEngine
  target: BuildTarget
  projectDir: string
  outDir?: string
  appId?: string
  cocosBin?: string
  maxAttempts?: number
  budgetLimitBytes?: number
  totalBudgetLimitBytes?: number
  execCocos?: CocosExecFn
}

export interface BuildGameResult {
  ok: boolean
  exitCode: ExitCode
  slug: string
  engine: GameEngine
  target: BuildTarget
  outDir: string
  attempts: number
  bytes: number
  mainBytes: number
  subpackageBytes: number
  totalBytes: number
  mb: string
  budget: PackageBudgetResult | null
  totalBudget?: PackageBudgetResult | null
  xhsShimInjected: boolean
  integrity: CocosIntegrityResult | null
  error: string | null
}

function isCocosExitSuccess(status: number | null): boolean {
  return status !== null && COCOS_SUCCESS_EXIT_CODES.includes(status)
}

/**
 * Resolves a portal root directory (containing `games/<slug>`) to the target game's
 * directory so callers can pass `--projectDir .` from the portal root cleanly.
 */
export function resolveGameProjectDir(
  projectDir: string,
  slug: string,
  engine: GameEngine,
): string {
  if (!slug) return projectDir
  const candidates =
    engine === 'cocos'
      ? [
          join(projectDir, 'games', slug),
          resolve(projectDir, '..', 'chaoschemy-cocos', 'games', slug),
          join(projectDir, 'site', 'games', slug, 'play'),
        ]
      : [
          join(projectDir, 'games', slug),
          join(projectDir, 'site', 'games', slug, 'play'),
          join(projectDir, 'site', 'games', slug),
          join(projectDir, 'dist', 'games', slug, 'play'),
          join(projectDir, 'dist', 'games', slug, 'baseline'),
        ]
  let nestedGameDir = candidates.find((candidate) => existsSync(candidate))
  if (!nestedGameDir && engine === 'phaser' && existsSync(projectDir)) {
    for (const sub of readdirSync(projectDir, { withFileTypes: true })) {
      if (!sub.isDirectory() || sub.name.startsWith('.') || sub.name === 'node_modules') continue
      const pkgPath = join(projectDir, sub.name, 'package.json')
      if (!existsSync(pkgPath)) continue
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: string
          dependencies?: Record<string, string>
        }
        if (pkg.name === slug && pkg.dependencies?.phaser) {
          nestedGameDir = join(projectDir, sub.name)
          break
        }
      } catch {
        // ignore invalid subproject package.json
      }
    }
  }
  if (!nestedGameDir) return projectDir

  const isPortalRoot =
    existsSync(join(projectDir, 'content', 'games.json')) ||
    existsSync(join(projectDir, 'site', 'games.json'))
  const hasDirectEntry =
    engine === 'cocos'
      ? existsSync(join(projectDir, 'build-configs'))
      : existsSync(join(projectDir, 'index.html')) || existsSync(join(projectDir, 'game.js'))

  if (isPortalRoot || !hasDirectEntry) {
    return nestedGameDir
  }
  return projectDir
}

export function buildCocosGame(options: BuildGameOptions): BuildGameResult {
  const effectiveProjectDir = resolveGameProjectDir(options.projectDir, options.slug, 'cocos')
  const platformKey = mapTargetToCocosPlatform(options.target)
  const buildPlatform: Exclude<CocosPlatformKey, 'xiaohongshu'> =
    platformKey === 'xiaohongshu' ? 'wechatgame' : platformKey
  const maxAttempts = options.maxAttempts ?? 3
  const cocosBin = options.cocosBin ?? findCocosBinary()
  const baseOutDir = join(effectiveProjectDir, 'build', buildPlatform)
  const finalOutDir = options.outDir ?? join(effectiveProjectDir, 'build', platformKey)

  if (!cocosBin) {
    return {
      ok: false,
      exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
      slug: options.slug,
      engine: 'cocos',
      target: options.target,
      outDir: finalOutDir,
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
      error: 'Cocos Creator 3.8 binary not found (set COCOS_CREATOR_BIN)',
    }
  }

  const baseConfigPath = join(effectiveProjectDir, 'build-configs', `${buildPlatform}.json`)
  if (!existsSync(baseConfigPath)) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_ARGS,
      slug: options.slug,
      engine: 'cocos',
      target: options.target,
      outDir: finalOutDir,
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
      error: `Missing Cocos build config: ${baseConfigPath}`,
    }
  }

  const execCocos = options.execCocos ?? defaultCocosExec
  let lastIntegrity: CocosIntegrityResult | null = null
  let lastError: string | null = null
  let attempts = 0

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt
    let configToUse = baseConfigPath
    let tempCfgDir: string | null = null

    try {
      if (attempt > 1) {
        rmSync(join(effectiveProjectDir, 'temp'), { recursive: true, force: true })
        rmSync(baseOutDir, { recursive: true, force: true })
      }

      if (options.appId && platformKey !== 'xiaohongshu') {
        const cfg = JSON.parse(readFileSync(baseConfigPath, 'utf8')) as Record<string, unknown>
        const pkgKey = buildPlatform === 'bytedance' ? 'bytedance-mini-game' : buildPlatform
        const packages = (cfg.packages ?? {}) as Record<string, Record<string, unknown>>
        packages[pkgKey] = { ...(packages[pkgKey] ?? {}), appid: options.appId }
        cfg.packages = packages
        tempCfgDir = mkdtempSync(join(tmpdir(), 'aisaas-cocos-cfg-'))
        configToUse = join(tempCfgDir, `${buildPlatform}.json`)
        writeFileSync(configToUse, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
      }

      const res = execCocos({
        cocosBin,
        projectDir: effectiveProjectDir,
        configPath: configToUse,
        platformKey: buildPlatform,
        attempt,
      })

      if (!isCocosExitSuccess(res.status)) {
        lastError = `Cocos build failed on attempt ${attempt}/${maxAttempts} with exit code ${res.status}`
        continue
      }

      const integrity = verifyCocosBundleIntegrity(baseOutDir)
      lastIntegrity = integrity
      if (integrity.ok) {
        lastError = null
        break
      }
      lastError = `Cocos integrity check failed on attempt ${attempt}/${maxAttempts}: ${integrity.error}`
    } finally {
      if (tempCfgDir) {
        rmSync(tempCfgDir, { recursive: true, force: true })
      }
    }
  }

  if (lastError || !lastIntegrity?.ok) {
    return {
      ok: false,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      slug: options.slug,
      engine: 'cocos',
      target: options.target,
      outDir: finalOutDir,
      attempts,
      bytes: 0,
      mainBytes: 0,
      subpackageBytes: 0,
      totalBytes: 0,
      mb: '0.00',
      budget: null,
      totalBudget: null,
      xhsShimInjected: false,
      integrity: lastIntegrity,
      error: lastError ?? 'Cocos bundle integrity check failed',
    }
  }

  let xhsShimInjected = false
  if (platformKey === 'xiaohongshu') {
    rmSync(finalOutDir, { recursive: true, force: true })
    cpSync(baseOutDir, finalOutDir, { recursive: true })
    const shimRes = injectXhsCompatShimInDir(finalOutDir, options.slug, options.appId)
    xhsShimInjected = shimRes.injected
  } else if (finalOutDir !== baseOutDir) {
    rmSync(finalOutDir, { recursive: true, force: true })
    cpSync(baseOutDir, finalOutDir, { recursive: true })
  }

  if (options.appId && (platformKey === 'wechatgame' || platformKey === 'bytedance')) {
    patchMiniGameProjectConfig(finalOutDir, { appid: options.appId })
  }

  const pkgSizes = measureDirectoryPackageBytes(finalOutDir)
  const bytes = pkgSizes.totalBytes
  const mb = formatMb(bytes)
  const channelLimits = resolveMiniGamePackageLimits(options.target)
  const mainLimit = options.budgetLimitBytes ?? channelLimits.maxMainBytes
  const totalLimit =
    options.totalBudgetLimitBytes ?? Math.max(channelLimits.maxTotalBytes, mainLimit)
  const budget = isMiniGameChannel(options.target)
    ? evaluatePackageBudget(pkgSizes.mainBytes, mainLimit)
    : null
  const totalBudget = isMiniGameChannel(options.target)
    ? evaluatePackageBudget(pkgSizes.totalBytes, totalLimit)
    : null

  if (budget && !budget.pass) {
    return {
      ok: false,
      exitCode: budget.exitCode,
      slug: options.slug,
      engine: 'cocos',
      target: options.target,
      outDir: finalOutDir,
      attempts,
      bytes,
      mainBytes: pkgSizes.mainBytes,
      subpackageBytes: pkgSizes.subpackageBytes,
      totalBytes: pkgSizes.totalBytes,
      mb,
      budget,
      totalBudget,
      xhsShimInjected,
      integrity: lastIntegrity,
      error: `Mini-game main package size ${budget.mb} MB exceeds ${budget.limitMb} MB budget by ${budget.overflowBytes} bytes`,
    }
  }

  if (totalBudget && !totalBudget.pass) {
    return {
      ok: false,
      exitCode: totalBudget.exitCode,
      slug: options.slug,
      engine: 'cocos',
      target: options.target,
      outDir: finalOutDir,
      attempts,
      bytes,
      mainBytes: pkgSizes.mainBytes,
      subpackageBytes: pkgSizes.subpackageBytes,
      totalBytes: pkgSizes.totalBytes,
      mb,
      budget,
      totalBudget,
      xhsShimInjected,
      integrity: lastIntegrity,
      error: `Mini-game total package size ${totalBudget.mb} MB exceeds ${totalBudget.limitMb} MB total budget by ${totalBudget.overflowBytes} bytes`,
    }
  }

  return {
    ok: true,
    exitCode: EXIT_CODES.OK,
    slug: options.slug,
    engine: 'cocos',
    target: options.target,
    outDir: finalOutDir,
    attempts,
    bytes,
    mainBytes: pkgSizes.mainBytes,
    subpackageBytes: pkgSizes.subpackageBytes,
    totalBytes: pkgSizes.totalBytes,
    mb,
    budget,
    totalBudget,
    xhsShimInjected,
    integrity: lastIntegrity,
    error: null,
  }
}

export function buildHtml5OrPhaserGame(options: BuildGameOptions): BuildGameResult {
  const effectiveProjectDir = resolveGameProjectDir(options.projectDir, options.slug, options.engine)
  const pkgJsonPath = join(effectiveProjectDir, 'package.json')
  if (
    existsSync(pkgJsonPath) &&
    !existsSync(join(effectiveProjectDir, 'dist', 'index.html')) &&
    existsSync(join(effectiveProjectDir, 'src'))
  ) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        scripts?: Record<string, string>
      }
      if (pkg.scripts?.build) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
        spawnSync(npmCmd, ['run', 'build'], {
          cwd: effectiveProjectDir,
          encoding: 'utf8',
          stdio: 'pipe',
          timeout: 120_000,
        })
      }
    } catch {
      // Fall back to direct static file copy check below
    }
  }
  const srcDir = existsSync(join(effectiveProjectDir, 'dist'))
    ? join(effectiveProjectDir, 'dist')
    : effectiveProjectDir
  const outDir = options.outDir ?? join(effectiveProjectDir, 'build', options.target)

  const entryFile = existsSync(join(srcDir, 'index.html'))
    ? 'index.html'
    : existsSync(join(srcDir, 'game.js'))
      ? 'game.js'
      : null

  if (!entryFile) {
    return {
      ok: false,
      exitCode: EXIT_CODES.INVALID_ARGS,
      slug: options.slug,
      engine: options.engine,
      target: options.target,
      outDir,
      attempts: 1,
      bytes: 0,
      mainBytes: 0,
      subpackageBytes: 0,
      totalBytes: 0,
      mb: '0.00',
      budget: null,
      totalBudget: null,
      xhsShimInjected: false,
      integrity: null,
      error: `Missing index.html or game.js in ${srcDir}`,
    }
  }

  mkdirSync(outDir, { recursive: true })
  if (outDir !== srcDir) {
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.name === 'build' || entry.name === 'node_modules') continue
      cpSync(join(srcDir, entry.name), join(outDir, entry.name), { recursive: true })
    }
  }

  let xhsShimInjected = false
  if (options.target === 'xhs') {
    const gameJsPath = join(outDir, 'game.js')
    if (!existsSync(gameJsPath)) {
      writeFileSync(gameJsPath, `${XHS_COMPAT_SHIM}\n// ${options.slug} XHS entry\n`, 'utf8')
      xhsShimInjected = true
      patchMiniGameProjectConfig(outDir, {
        compileType: 'game',
        appid: options.appId || 'xhs_test_appid',
        projectname: options.slug,
      })
    } else {
      const shimRes = injectXhsCompatShimInDir(outDir, options.slug, options.appId)
      xhsShimInjected = shimRes.injected
    }
  }

  const pkgSizes = measureDirectoryPackageBytes(outDir)
  const bytes = pkgSizes.totalBytes
  const mb = formatMb(bytes)
  const channelLimits = resolveMiniGamePackageLimits(options.target)
  const mainLimit = options.budgetLimitBytes ?? channelLimits.maxMainBytes
  const totalLimit =
    options.totalBudgetLimitBytes ?? Math.max(channelLimits.maxTotalBytes, mainLimit)
  const budget = isMiniGameChannel(options.target)
    ? evaluatePackageBudget(pkgSizes.mainBytes, mainLimit)
    : null
  const totalBudget = isMiniGameChannel(options.target)
    ? evaluatePackageBudget(pkgSizes.totalBytes, totalLimit)
    : null

  if (budget && !budget.pass) {
    return {
      ok: false,
      exitCode: budget.exitCode,
      slug: options.slug,
      engine: options.engine,
      target: options.target,
      outDir,
      attempts: 1,
      bytes,
      mainBytes: pkgSizes.mainBytes,
      subpackageBytes: pkgSizes.subpackageBytes,
      totalBytes: pkgSizes.totalBytes,
      mb,
      budget,
      totalBudget,
      xhsShimInjected,
      integrity: null,
      error: `Mini-game main package size ${budget.mb} MB exceeds ${budget.limitMb} MB budget by ${budget.overflowBytes} bytes`,
    }
  }

  if (totalBudget && !totalBudget.pass) {
    return {
      ok: false,
      exitCode: totalBudget.exitCode,
      slug: options.slug,
      engine: options.engine,
      target: options.target,
      outDir,
      attempts: 1,
      bytes,
      mainBytes: pkgSizes.mainBytes,
      subpackageBytes: pkgSizes.subpackageBytes,
      totalBytes: pkgSizes.totalBytes,
      mb,
      budget,
      totalBudget,
      xhsShimInjected,
      integrity: null,
      error: `Mini-game total package size ${totalBudget.mb} MB exceeds ${totalBudget.limitMb} MB total budget by ${totalBudget.overflowBytes} bytes`,
    }
  }

  return {
    ok: true,
    exitCode: EXIT_CODES.OK,
    slug: options.slug,
    engine: options.engine,
    target: options.target,
    outDir,
    attempts: 1,
    bytes,
    mainBytes: pkgSizes.mainBytes,
    subpackageBytes: pkgSizes.subpackageBytes,
    totalBytes: pkgSizes.totalBytes,
    mb,
    budget,
    totalBudget,
    xhsShimInjected,
    integrity: null,
    error: null,
  }
}

export function buildGame(options: BuildGameOptions): BuildGameResult {
  if (options.engine === 'cocos') {
    return buildCocosGame(options)
  }
  return buildHtml5OrPhaserGame(options)
}
