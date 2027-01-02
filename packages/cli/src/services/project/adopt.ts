import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, extname, relative, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { CLI_API_VERSION, CLI_VERSION } from '../../core/constants.js'
import { CliExecutionError, type CommandResult, okResult } from '../../core/envelope.js'
import { ensureAisaasRuntimeGitignore } from '../../core/git.js'
import {
  resolveTrackingFilePath,
  resolveWranglerAssetsDirectory,
  resolveWranglerConfigPath,
} from '../../core/project-paths.js'
import type { CommandContext } from '../../core/registry.js'
import { parseJsonc, stringifyYaml } from '../../core/yaml.js'
import { compileAppGraph } from './graph.js'
import { MANAGED_MODULE_IDS, type ManagedModuleId, planModuleAdoption } from './managed-modules.js'
import { APP_ADOPT_SPEC } from './specs.js'
import { walkRepoFiles } from './shared.js'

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
  const includeDiff = getBooleanFlag(ctx.flags, 'diff')
  const plan = planModuleAdoption(dir, moduleArg as ManagedModuleId, { apply, includeDiff })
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

export function handleProjectAdopt(ctx: CommandContext): CommandResult {
  const moduleFlag = getStringFlag(ctx.flags, 'module')
  const dirFlag = getStringFlag(ctx.flags, 'dir')
  const pos0 = ctx.positionals[0]
  const isKnownModule = Boolean(pos0 && (MANAGED_MODULE_IDS as readonly string[]).includes(pos0))
  if (moduleFlag !== undefined || isKnownModule || (pos0 !== undefined && (dirFlag !== undefined || getBooleanFlag(ctx.flags, 'apply') || getBooleanFlag(ctx.flags, 'diff')))) {
    return runModuleAdopt(APP_ADOPT_SPEC.id, ctx, moduleFlag ?? pos0)
  }

  const dirArg = pos0 ?? dirFlag ?? '.'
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

  // Detect framework & runtime target
  let framework = 'unknown'
  let hasCloudflareRuntimeDep = false
  const pkgPath = resolve(targetDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        main?: string
        bin?: string | Record<string, string>
        exports?: unknown
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const deps = { ...pkg.dependencies, ...pkg.devDependencies }
      hasCloudflareRuntimeDep = Boolean(
        deps.wrangler ||
          deps['@cloudflare/workers-types'] ||
          deps['@cloudflare/vite-plugin'] ||
          deps['@opennextjs/cloudflare'] ||
          deps['@astrojs/cloudflare'] ||
          deps.miniflare,
      )
      if (deps.astro) framework = 'astro'
      else if (deps.next) framework = 'next'
      else if (deps.nuxt) framework = 'nuxt'
      else if (
        deps['@remix-run/react'] ||
        deps['@remix-run/node'] ||
        deps['@react-router/dev'] ||
        deps['@react-router/node'] ||
        deps.remix
      )
        framework = 'remix'
      else if (deps['@sveltejs/kit']) framework = 'sveltekit'
      else if (deps.react && deps.vite) framework = 'react-vite'
      else if (deps.hono) framework = 'hono'
      else if (deps.vite) framework = 'vite'
      else if (
        deps.express ||
        deps.fastify ||
        deps.koa ||
        deps['@nestjs/core'] ||
        deps['@hono/node-server'] ||
        pkg.main ||
        pkg.bin ||
        pkg.exports
      )
        framework = 'node'
    } catch {
      // ignore
    }
  }
  const NON_CLOUDFLARE_FRAMEWORKS = new Set([
    'next',
    'nextjs',
    'astro',
    'nuxt',
    'remix',
    'sveltekit',
    'node',
    'react-vite',
    'vite',
  ])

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

  const wranglerAssetsDir = resolveWranglerAssetsDirectory(targetDir, resolvedWrangler)
  const staticAssetSearchDirs = Array.from(
    new Set([
      ...(wranglerAssetsDir ? [wranglerAssetsDir.relative] : []),
      'public',
      'site',
      'dist',
      'web/dist',
      'web/public',
    ]),
  )
  const hasStaticSeoFile = (filename: string): boolean => {
    const escaped = filename.replace(/\./g, '\\.')
    const relPattern = new RegExp(`(?:^|/)${escaped}(?:\\.(?:js|ts|mjs))?$`)
    if (relFiles.some((f) => relPattern.test(f))) return true
    return staticAssetSearchDirs.some((d) => existsSync(resolve(targetDir, d, filename)))
  }
  const hasLlmsTxt = hasStaticSeoFile('llms.txt')
  const hasRobotsTxt = hasStaticSeoFile('robots.txt')
  const hasSitemapXml = hasStaticSeoFile('sitemap.xml')
  const preferredAssetsDir =
    wranglerAssetsDir?.relative ??
    (existsSync(resolve(targetDir, 'site')) && !existsSync(resolve(targetDir, 'public'))
      ? 'site'
      : 'public')

  const lockPath = resolve(targetDir, 'aisaas.lock')
  const hadLockfile = existsSync(lockPath)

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
  }

  const computeGaps = (): Array<{
    area: string
    severity: 'high' | 'medium' | 'low'
    message: string
    action: string
  }> => {
    const nextGaps: Array<{
      area: string
      severity: 'high' | 'medium' | 'low'
      message: string
      action: string
    }> = []
    if (!existsSync(resolve(targetDir, 'aisaas.config.ts'))) {
      nextGaps.push({
        area: 'config',
        severity: 'high',
        message: 'Missing aisaas.config.ts project manifest.',
        action: 'Add aisaas.config.ts declaring projectId, template, and domains.',
      })
    }
    if (!existsSync(resolve(targetDir, '.aisaas', 'profile.yaml'))) {
      nextGaps.push({
        area: 'profile',
        severity: 'high',
        message: 'Missing .aisaas/profile.yaml (funnels, autonomy level A1-A4, and rollback rules).',
        action: 'Create .aisaas/profile.yaml with primary conversion funnel and autonomy policy.',
      })
    }
    if (!hasDefineTracking && !hasWorkerTracking) {
      nextGaps.push({
        area: 'tracking',
        severity: 'high',
        message: 'No declarative shared/tracking.ts (defineTracking) or worker analytics tracking file found.',
        action: 'Declare first-party events in shared/tracking.ts (or set trackingFile in aisaas.config.ts) for AppGraph funnel gating.',
      })
    }
    if (!hasSameOriginCollector) {
      nextGaps.push({
        area: 'tracking',
        severity: 'medium',
        message: 'No same-origin /e tracking endpoint detected.',
        action: 'Route client events through same-origin POST /e with QA utm_source=qa filtering.',
      })
    }
    if (!wranglerFile) {
      const isNonCloudflareFramework =
        !hasCloudflareRuntimeDep && NON_CLOUDFLARE_FRAMEWORKS.has(framework)
      nextGaps.push({
        area: 'wrangler',
        severity: isNonCloudflareFramework ? 'low' : 'high',
        message: isNonCloudflareFramework
          ? `No wrangler.jsonc or wrangler.toml found (optional for non-Cloudflare ${framework} stack).`
          : 'No wrangler.jsonc or wrangler.toml found.',
        action: isNonCloudflareFramework
          ? 'Optional: add wrangler.jsonc only if deploying on Cloudflare Workers.'
          : 'Add wrangler.jsonc with isolated sandbox and production bindings.',
      })
    } else if (!wranglerEnvs.includes('sandbox') || !wranglerEnvs.includes('production')) {
      nextGaps.push({
        area: 'wrangler',
        severity: 'medium',
        message: `Wrangler config (${wranglerFile}) is missing explicit sandbox/production environment separation (found: [${wranglerEnvs.join(', ')}]).`,
        action: 'Define distinct env.sandbox and env.production blocks with isolated D1/R2 IDs.',
      })
    }
    if (!hasLlmsTxt) {
      nextGaps.push({
        area: 'seo_geo',
        severity: 'low',
        message: `Missing ${preferredAssetsDir}/llms.txt for GEO discovery.`,
        action: `Add ${preferredAssetsDir}/llms.txt summarizing product capabilities and key public URLs.`,
      })
    }
    if (wranglerAssetsDir && !hasRobotsTxt) {
      nextGaps.push({
        area: 'seo_geo',
        severity: 'low',
        message: `Missing ${wranglerAssetsDir.relative}/robots.txt for crawler discovery.`,
        action: `Add ${wranglerAssetsDir.relative}/robots.txt allowing public crawl and referencing sitemap.xml.`,
      })
    }
    if (wranglerAssetsDir && !hasSitemapXml) {
      nextGaps.push({
        area: 'seo_geo',
        severity: 'low',
        message: `Missing ${wranglerAssetsDir.relative}/sitemap.xml for search indexing.`,
        action: `Add ${wranglerAssetsDir.relative}/sitemap.xml listing canonical public URLs.`,
      })
    }
    if (!existsSync(lockPath)) {
      nextGaps.push({
        area: 'lockfile',
        severity: 'low',
        message: 'Missing aisaas.lock lockfile.',
        action: 'Run `npx aisaaskit project adopt` (without --dry-run) to generate an initial aisaas.lock.',
      })
    }
    if (miniflareRawWorkerWarning) {
      nextGaps.push({
        area: 'runtime_compat',
        severity: 'medium',
        message: miniflareRawWorkerWarning,
        action:
          'Use `project adopt --tier1` to keep existing worker/*.js runtimes untouched while enabling AISaaS governance.',
      })
    }
    return nextGaps
  }

  const gaps = computeGaps()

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
  const resolvedProjectName =
    explicitProjectFlag || rawPkgName?.trim() || basename(targetDir)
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
    project_name: resolvedProjectName,
    dry_run: ctx.dryRun,
    ...(tier1 ? { tier: 'tier1' as const } : {}),
    detected: {
      framework,
      route_count: routeFiles.length,
      routes: routeFiles,
      server_routes: serverRouteFiles,
      wrangler_config: wranglerFile,
      wrangler_envs: wranglerEnvs,
      assets_directory: wranglerAssetsDir?.relative ?? null,
      seo_files: {
        llms_txt: hasLlmsTxt,
        robots_txt: hasRobotsTxt,
        sitemap_xml: hasSitemapXml,
      },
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
        `  name: ${JSON.stringify(resolvedProjectName)},`,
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
          funnels: [
            {
              id: 'primary',
              steps: ['page_view', 'tool_used'],
            },
          ],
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

    // 4. public/_headers (or static assets _headers): ensure UTF-8 charset for /llms.txt, /robots.txt, /sitemap.xml
    const headersDirRel =
      existsSync(resolve(targetDir, 'public'))
        ? 'public'
        : wranglerAssetsDir && !/^(?:dist|web\/dist|build|out)$/i.test(wranglerAssetsDir.relative)
          ? wranglerAssetsDir.relative
          : 'public'
    const headersRelPath = `${headersDirRel}/_headers`
    const headersAbsPath = resolve(targetDir, headersDirRel, '_headers')
    const hadHeadersFile = existsSync(headersAbsPath)
    const existingHeadersText = hadHeadersFile ? readFileSync(headersAbsPath, 'utf8') : ''
    const staticUtf8Rules: Array<{ path: string; contentType: string }> = [
      { path: '/llms.txt', contentType: 'text/plain; charset=utf-8' },
      { path: '/robots.txt', contentType: 'text/plain; charset=utf-8' },
      { path: '/sitemap.xml', contentType: 'application/xml; charset=utf-8' },
    ]
    const normalizedHeadersText = existingHeadersText.replace(/\r\n/g, '\n')
    const missingHeaderBlocks: string[] = []
    for (const rule of staticUtf8Rules) {
      const escaped = rule.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const blockRe = new RegExp(`^${escaped}[ \\t]*\\n((?:[ \\t]+[^\\n]+\\n?)*)`, 'm')
      const match = blockRe.exec(normalizedHeadersText)
      const hasUtf8 = Boolean(
        match && /content-type\s*:\s*[^;\n]+;\s*charset\s*=\s*utf-8/i.test(match[1]),
      )
      if (!hasUtf8) {
        missingHeaderBlocks.push(`${rule.path}\n  Content-Type: ${rule.contentType}`)
      }
    }
    if (missingHeaderBlocks.length > 0) {
      const trimmedExisting = normalizedHeadersText.trimEnd()
      const nextHeadersText = `${trimmedExisting ? `${trimmedExisting}\n\n` : ''}${missingHeaderBlocks.join('\n\n')}\n`
      if (ctx.dryRun) {
        tier1Actions.push({
          file: headersRelPath,
          action: hadHeadersFile ? 'update' : 'create',
          status: 'planned',
          detail: `Inject UTF-8 Content-Type headers for /llms.txt, /robots.txt, /sitemap.xml in ${headersRelPath}`,
        })
      } else {
        mkdirSync(resolve(targetDir, headersDirRel), { recursive: true })
        writeFileSync(headersAbsPath, nextHeadersText, 'utf8')
        modifiedFiles.push(headersRelPath)
        tier1Actions.push({
          file: headersRelPath,
          action: hadHeadersFile ? 'update' : 'create',
          status: 'applied',
          detail: `Injected UTF-8 Content-Type headers for /llms.txt, /robots.txt, /sitemap.xml in ${headersRelPath}`,
        })
      }
    } else {
      tier1Actions.push({
        file: headersRelPath,
        action: 'skip',
        status: 'unchanged',
        detail: `${headersRelPath} already declares UTF-8 Content-Type for /llms.txt, /robots.txt, and /sitemap.xml.`,
      })
    }

    // 5. aisaas.lock (dry-run planned notice; actual write below)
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

  const gitignoreRes = ensureAisaasRuntimeGitignore(targetDir, { dryRun: ctx.dryRun })
  if (gitignoreRes.changed) {
    if (ctx.dryRun) {
      if (tier1) {
        tier1Actions.push({
          file: '.gitignore',
          action: gitignoreRes.existed ? 'update' : 'create',
          status: 'planned',
          detail: `Ensure .gitignore ignores ${gitignoreRes.added.join(', ')} (keep .aisaas/profile.yaml tracked)`,
        })
      }
    } else {
      modifiedFiles.push('.gitignore')
      if (tier1) {
        tier1Actions.push({
          file: '.gitignore',
          action: gitignoreRes.existed ? 'update' : 'create',
          status: 'applied',
          detail: `Updated .gitignore to ignore ${gitignoreRes.added.join(', ')} (kept .aisaas/profile.yaml tracked)`,
        })
      }
    }
  } else if (tier1) {
    tier1Actions.push({
      file: '.gitignore',
      action: 'skip',
      status: 'unchanged',
      detail: 'Existing .gitignore already ignores AISaaS runtime artifacts.',
    })
  }

  if (!ctx.dryRun) {
    if (!tier1) {
      const headersDirRel =
        existsSync(resolve(targetDir, 'public'))
          ? 'public'
          : wranglerAssetsDir && !/^(?:dist|web\/dist|build|out)$/i.test(wranglerAssetsDir.relative)
            ? wranglerAssetsDir.relative
            : 'public'
      const headersRelPath = `${headersDirRel}/_headers`
      const headersAbsPath = resolve(targetDir, headersDirRel, '_headers')
      const existingHeadersText = existsSync(headersAbsPath)
        ? readFileSync(headersAbsPath, 'utf8')
        : ''
      const normalizedHeadersText = existingHeadersText.replace(/\r\n/g, '\n')
      const staticUtf8Rules: Array<{ path: string; contentType: string }> = [
        { path: '/llms.txt', contentType: 'text/plain; charset=utf-8' },
        { path: '/robots.txt', contentType: 'text/plain; charset=utf-8' },
        { path: '/sitemap.xml', contentType: 'application/xml; charset=utf-8' },
      ]
      const missingHeaderBlocks: string[] = []
      for (const rule of staticUtf8Rules) {
        const escaped = rule.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const blockRe = new RegExp(`^${escaped}[ \\t]*\\n((?:[ \\t]+[^\\n]+\\n?)*)`, 'm')
        const match = blockRe.exec(normalizedHeadersText)
        const hasUtf8 = Boolean(
          match && /content-type\s*:\s*[^;\n]+;\s*charset\s*=\s*utf-8/i.test(match[1]),
        )
        if (!hasUtf8) {
          missingHeaderBlocks.push(`${rule.path}\n  Content-Type: ${rule.contentType}`)
        }
      }
      if (missingHeaderBlocks.length > 0) {
        const trimmedExisting = normalizedHeadersText.trimEnd()
        const nextHeadersText = `${trimmedExisting ? `${trimmedExisting}\n\n` : ''}${missingHeaderBlocks.join('\n\n')}\n`
        mkdirSync(resolve(targetDir, headersDirRel), { recursive: true })
        writeFileSync(headersAbsPath, nextHeadersText, 'utf8')
        modifiedFiles.push(headersRelPath)
      }
    }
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
    // Recompute gaps after writing aisaas.config.ts / .aisaas/profile.yaml / aisaas.lock
    const refreshedGaps = computeGaps()
    report.gaps = refreshedGaps
    report.gap_count = refreshedGaps.length

    const reportFile = resolve(aisaasDir, 'adoption-report.json')
    modifiedFiles.push('.aisaas/adoption-report.json')
    writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8')
  }

  return okResult(APP_ADOPT_SPEC.id, report, {
    verdict: 'passed',
    ...(warnings.length > 0 ? { notices: warnings } : {}),
  })
}
