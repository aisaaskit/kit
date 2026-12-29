import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { loadAppLinksState } from '../../../core/app-links.js'
import { resolveOptionalConsoleCredentials } from '../../../core/console-client.js'
import { okResult } from '../../../core/envelope.js'
import { getGitHeadSha } from '../../../core/git.js'
import { resolveAllWranglerConfigPaths } from '../../../core/project-paths.js'
import { CommandRegistry, type CommandContext } from '../../../core/registry.js'
import { parseJsonc, parseYaml } from '../../../core/yaml.js'
import { auditCreditsCronMaintenance } from '../credits-governance.js'
import { inspectDeployPlanReadiness, type DeployPlanReadiness } from '../deploy/index.js'
import type { VerificationScope } from '../qa-billing.js'

import {
  STAGE_META,
  type LifecycleDetectedFacts,
  type LifecycleGateItem,
  type LifecycleNextOption,
  type LifecycleNextReport,
  type LifecycleRunMode,
  type LifecycleStageCode,
  type LifecycleStageId,
} from './types.js'
import {
  evaluateCurrentReleaseSelection,
  inspectWalkthroughEvidence,
  inspectWranglerLifecycleSignals,
  isProductionCustomDomain,
  readAisaasConfigMeta,
  readBuildProofDigestForEnv,
  readLocalReleases,
  readProfileMeta,
} from './evidence.js'
import {
  evaluateProductionReadback,
  evaluateSandboxGraduationScorecard,
} from './scorecard.js'

function detectRunMode(offline: boolean): {
  mode: LifecycleRunMode
  consoleUrl: string | null
} {
  if (offline) {
    return { mode: 'solo_local', consoleUrl: null }
  }
  const prodCreds = resolveOptionalConsoleCredentials('production')
  if (prodCreds.dashboardUrl && prodCreds.token) {
    return { mode: 'console_connected', consoleUrl: prodCreds.dashboardUrl }
  }
  const sandboxCreds = resolveOptionalConsoleCredentials('sandbox')
  if (sandboxCreds.dashboardUrl && sandboxCreds.token) {
    return { mode: 'console_connected', consoleUrl: sandboxCreds.dashboardUrl }
  }
  return { mode: 'solo_local', consoleUrl: null }
}

function findLinkedProjectId(dir: string): string | null {
  try {
    const absDir = resolve(dir)
    const state = loadAppLinksState()
    for (const entry of Object.values(state.apps)) {
      if (entry.local_dir && resolve(entry.local_dir) === absDir) {
        return entry.app_id
      }
    }
  } catch {
    // ignore unreadable local app links state
  }
  return null
}

function hasYamlJourneys(dir: string): boolean {
  const journeysDir = resolve(dir, '.aisaas', 'journeys')
  if (!existsSync(journeysDir)) return false
  try {
    return readdirSync(journeysDir).some((f) => /\.ya?ml$/i.test(f))
  } catch {
    return false
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function isProtectedSystemOrHomeDir(absDir: string): boolean {
  const candidates = [
    '/',
    '/tmp',
    '/var/tmp',
    '/Users',
    '/home',
    homedir(),
    tmpdir(),
    ...(process.env.HOME && process.env.HOME.trim() ? [process.env.HOME.trim()] : []),
  ]
  const protectedSet = new Set<string>()
  for (const c of candidates) {
    const resolved = resolve(c)
    protectedSet.add(resolved)
    protectedSet.add(safeRealpath(resolved))
  }
  const norm = resolve(absDir)
  return protectedSet.has(norm) || protectedSet.has(safeRealpath(norm))
}

function detectPlatformMonorepo(
  absDir: string,
  packageName: string | null,
  hasProjectConfig: boolean,
): boolean {
  if (hasProjectConfig) return false
  if (packageName === 'aisaas-monorepo' || packageName === '@aisaaskit/monorepo') {
    return true
  }
  return (
    existsSync(resolve(absDir, 'packages', 'cli')) &&
    existsSync(resolve(absDir, 'packages', 'kit')) &&
    existsSync(resolve(absDir, 'skills'))
  )
}

function describePlanReadiness(r: DeployPlanReadiness): string {
  const head = r.plan_id ? `${r.env} deploy plan ${r.plan_id} is not releasable` : `No ${r.env} deploy plan`
  return `${head}: ${r.issues.map((i) => `${i.code}: ${i.detail}`).join('; ')}`
}

/** Concrete repair steps for plan blockers/issues, using the same codes `project deploy plan` / `project deploy push` emit. */
function planRepairOptions(r: DeployPlanReadiness): LifecycleNextOption[] {
  const codes = new Set([...r.blockers, ...r.issues.map((i) => i.code)])
  const out: LifecycleNextOption[] = []
  if (codes.has('NO_GIT_HEAD')) {
    out.push({
      id: 'init_git',
      label: 'Initialize git and create the first commit (deploy plans pin a commit)',
      when: 'project deploy plan reported NO_GIT_HEAD',
      command: 'git init && git add -A && git commit -m "chore: initial commit"',
      skill: 'aisaaskit-dev',
      mode: 'both',
    })
  }
  if (codes.has('DIRTY_GIT_HEAD')) {
    out.push({
      id: 'commit_changes',
      label: 'Commit (or stash) uncommitted changes before re-planning',
      when: 'project deploy plan/push reported DIRTY_GIT_HEAD',
      command: 'git add -A && git commit -m "chore: prepare deploy"',
      skill: 'aisaaskit-dev',
      mode: 'both',
    })
  }
  if (codes.has('UNRESOLVED_BINDINGS')) {
    out.push({
      id: 'check_env_bindings',
      label: `Resolve placeholder ${r.env} bindings (D1/KV/R2 ids)`,
      when: 'project deploy plan reported UNRESOLVED_BINDINGS',
      command: `aisaaskit project env check --env ${r.env} --dir . --json`,
      skill: 'aisaaskit-dev',
      mode: 'both',
    })
  }
  if (codes.has('NO_WORKER_BUNDLE') || codes.has('NO_STATIC_BUILD')) {
    out.push({
      id: 'build_project',
      label: 'Install dependencies and build (worker bundle needs the local wrangler; static assets need dist/)',
      when: 'project deploy plan reported NO_WORKER_BUNDLE or NO_STATIC_BUILD',
      command: 'npm install && npm run build',
      skill: 'aisaaskit-dev',
      mode: 'both',
    })
  }
  if (codes.has('DESTRUCTIVE_MIGRATION_IN_PLAN')) {
    out.push({
      id: 'review_destructive_migrations',
      label: `Review destructive database migrations before ${r.env} deploy`,
      when: 'project deploy plan contains destructive database migrations',
      command: `aisaaskit project db status --env ${r.env} --dir . --json`,
      skill: 'aisaaskit-dev',
      mode: 'both',
    })
  }
  return out
}

function shellQuote(p: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

/**
 * Bind recommended commands to the real target directory: add exact `argv` for single aisaaskit
 * commands, and rewrite `--dir .` / prefix `cd <dir>` when the caller's cwd is not the project.
 */
function bindOptionsToDir(options: LifecycleNextOption[], absDir: string, cwd: string | undefined): void {
  const outsideDir = cwd !== undefined && resolve(cwd) !== absDir
  for (const o of options) {
    const isSingleCli = o.command.startsWith('aisaaskit ') && !/["'<>&|;]/.test(o.command)
    if (isSingleCli) {
      const tokens = o.command.split(/\s+/).slice(1)
      o.argv = tokens.map((t, i) => (t === '.' && tokens[i - 1] === '--dir' ? absDir : t))
    }
    if (!outsideDir) continue
    if (o.command.startsWith('aisaaskit ')) {
      o.command = o.command.replace(/--dir \.(?=\s|$)/g, `--dir ${shellQuote(absDir)}`)
    } else {
      o.command = `cd ${shellQuote(absDir)} && ${o.command}`
    }
  }
}

export function evaluateProjectLifecycle(opts: {
  dir: string
  env?: 'local' | 'sandbox' | 'production'
  offline?: boolean
  /** Caller working directory; used to bind recommended commands to the real target dir. */
  cwd?: string
}): LifecycleNextReport {
  const absDir = resolve(opts.dir)
  const targetEnv = opts.env ?? null
  const { mode, consoleUrl } = detectRunMode(Boolean(opts.offline))

  // Package.json
  const pkgPath = resolve(absDir, 'package.json')
  const hasPackageJson = existsSync(pkgPath)
  let packageName: string | null = null
  if (hasPackageJson) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown }
      if (typeof pkg.name === 'string' && pkg.name.trim()) {
        packageName = pkg.name.trim()
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const configMeta = readAisaasConfigMeta(absDir)
  const profileMeta = readProfileMeta(absDir)
  const hasLockfile = existsSync(resolve(absDir, 'aisaas.lock'))
  const wranglerPaths = resolveAllWranglerConfigPaths(absDir)
  const hasWrangler = wranglerPaths.length > 0
  const wranglerSignals = inspectWranglerLifecycleSignals(wranglerPaths)

  const hasAppGraph =
    existsSync(resolve(absDir, '.aisaas', 'graph.json')) ||
    existsSync(resolve(absDir, '.aisaas', 'app-graph.json'))
  const hasBuildProof =
    existsSync(resolve(absDir, '.aisaas', 'state', 'build-proof.json')) ||
    existsSync(resolve(absDir, '.aisaas', 'state', 'build-proof-sandbox.json')) ||
    existsSync(resolve(absDir, '.aisaas', 'state', 'build-proof-production.json')) ||
    existsSync(resolve(absDir, '.aisaas', 'state', 'build-proof-local.json'))
  const hasJourneys = hasYamlJourneys(absDir)
  const hasOutreachLedger = existsSync(resolve(absDir, '.aisaas', 'outreach-ledger.json'))

  const linkedProjectId = findLinkedProjectId(absDir)
  const projectId =
    profileMeta.projectId ??
    configMeta.projectId ??
    linkedProjectId ??
    wranglerSignals.workerName ??
    packageName ??
    null

  const prodDomainsSet = new Set<string>(wranglerSignals.productionDomains)
  for (const candidate of [configMeta.domain, profileMeta.domain]) {
    const d = isProductionCustomDomain(candidate)
    if (d) prodDomainsSet.add(d)
  }
  const productionDomains = Array.from(prodDomainsSet).sort()
  const hasProductionDomain = productionDomains.length > 0

  const isInitialized = configMeta.exists || profileMeta.exists
  const isProtectedDir = !configMeta.exists && isProtectedSystemOrHomeDir(absDir)
  const currentCommitSha = isProtectedDir ? null : getGitHeadSha(absDir)
  const hasGitHead = Boolean(currentCommitSha)
  const hasNodeModules = !isProtectedDir && existsSync(resolve(absDir, 'node_modules'))
  const hasLocalWrangler =
    !isProtectedDir &&
    Boolean(process.env.AISAAS_WRANGLER_BIN || existsSync(resolve(absDir, 'node_modules', '.bin', 'wrangler')))
  const isPlatformMonorepo = !isProtectedDir && detectPlatformMonorepo(absDir, packageName, isInitialized)
  const isEmptyDir = !isInitialized && !hasPackageJson && !hasWrangler
  const isExistingUnadopted = !isProtectedDir && !isInitialized && (hasPackageJson || hasWrangler)
  const effectiveProjectId = isProtectedDir ? null : projectId

  const currentSandboxBuildDigest = isProtectedDir
    ? null
    : readBuildProofDigestForEnv(absDir, 'sandbox')
  const currentProdBuildDigest = isProtectedDir
    ? null
    : readBuildProofDigestForEnv(absDir, 'production')

  const releases = isProtectedDir ? [] : readLocalReleases(absDir)
  const sandboxReleaseEval = evaluateCurrentReleaseSelection(releases, {
    env: 'sandbox',
    expectedProjectId: effectiveProjectId,
    currentCommitSha,
    currentBuildDigest: currentSandboxBuildDigest,
  })
  const prodReleaseEval = evaluateCurrentReleaseSelection(releases, {
    env: 'production',
    expectedProjectId: effectiveProjectId,
    currentCommitSha,
    currentBuildDigest: currentProdBuildDigest,
  })
  const sandboxReleases = sandboxReleaseEval.nonForeignValidForAwareness
  const productionReleases = prodReleaseEval.nonForeignValidForAwareness
  const latestSandboxUrl =
    sandboxReleaseEval.validCurrentRelease?.url ??
    sandboxReleases.at(-1)?.url ??
    configMeta.sandboxDomain ??
    profileMeta.sandboxDomain ??
    null
  const latestProductionUrl =
    prodReleaseEval.validCurrentRelease?.url ??
    productionReleases.at(-1)?.url ??
    (productionDomains[0] ? `https://${productionDomains[0]}` : null)

  let usesCredits = false
  let creditsCronOk = true
  let creditsCronMissing: string[] = []
  if (hasPackageJson || hasWrangler || configMeta.exists || profileMeta.exists) {
    try {
      const cronAudit = auditCreditsCronMaintenance(absDir)
      usesCredits = cronAudit.uses_credits
      creditsCronOk = cronAudit.passed
      creditsCronMissing = cronAudit.missing
    } catch {
      // non-fatal local check
    }
  }

  const mergedCaps = new Set<string>([...configMeta.capabilities, ...profileMeta.capabilities])
  const explicitFreeArchetype =
    profileMeta.monetization !== null &&
    ['free', 'lead_gen', 'lead-gen', 'ads', 'sponsorship', 'none', 'non_commercial'].includes(
      profileMeta.monetization,
    )
  const explicitCommercialArchetype =
    profileMeta.monetization !== null &&
    ['subscription', 'one_time', 'one-time', 'credits', 'saas', 'freemium', 'paid', 'commerce'].includes(
      profileMeta.monetization,
    )
  const isCommercialApp =
    !explicitFreeArchetype &&
    (mergedCaps.has('billing') ||
      mergedCaps.has('credits') ||
      mergedCaps.has('commerce') ||
      usesCredits ||
      explicitCommercialArchetype ||
      existsSync(resolve(absDir, 'server', 'commerce.ts')))
  const isApiOnlyApp =
    profileMeta.seoApplicable === false ||
    profileMeta.appType === 'api_only' ||
    profileMeta.appType === 'api' ||
    profileMeta.appType === 'headless'
  const isPrivateInternalApp =
    profileMeta.distributionApplicable === false ||
    profileMeta.visibility === 'private' ||
    profileMeta.visibility === 'internal'
  const hasMcpServer = mergedCaps.has('mcp-server') || mergedCaps.has('mcp')

  const walkthrough = inspectWalkthroughEvidence(absDir, {
    expectedProjectId: effectiveProjectId,
    currentReleaseId: sandboxReleaseEval.validCurrentRelease?.release_id ?? null,
    currentCommitSha: currentCommitSha ?? sandboxReleaseEval.validCurrentRelease?.commit_sha ?? null,
    currentBuildDigest:
      currentSandboxBuildDigest ?? sandboxReleaseEval.validCurrentRelease?.build_digest ?? null,
  })
  const graduationScorecard = evaluateSandboxGraduationScorecard({
    dir: absDir,
    expectedProjectId: effectiveProjectId,
    currentCommitSha,
    currentSandboxBuildDigest,
    validSandboxRelease: sandboxReleaseEval.validCurrentRelease,
    latestSandboxUrl,
    walkthrough,
    isCommercialApp,
    isApiOnlyApp,
    isPrivateInternalApp,
    hasMcpServer,
    usesCredits,
    creditsCronOk,
    creditsCronMissing,
  })
  const productionReadback = evaluateProductionReadback({
    dir: absDir,
    expectedProjectId: effectiveProjectId,
    currentCommitSha,
    currentProdBuildDigest,
    prodReleaseEval,
  })

  // Match compileAppGraph projectId derivation (aisaas.config.ts -> .aisaas/profile.yaml -> basename)
  const graphProjectId = configMeta.projectId ?? profileMeta.projectId ?? (basename(absDir) || 'aisaas-app')

  const sandboxPlan: DeployPlanReadiness =
    !isProtectedDir && isInitialized && hasWrangler
      ? inspectDeployPlanReadiness(absDir, 'sandbox', { projectId: graphProjectId })
      : {
          env: 'sandbox',
          ready: false,
          plan_id: null,
          blockers: [],
          issues: [{ code: 'NO_DEPLOY_PLAN', detail: 'no deploy plan generated for "sandbox" yet' }],
        }

  const facts: LifecycleDetectedFacts = {
    is_platform_monorepo: isPlatformMonorepo,
    is_protected_dir: isProtectedDir,
    has_package_json: hasPackageJson,
    package_name: packageName,
    has_git_head: hasGitHead,
    current_commit_sha: currentCommitSha,
    has_node_modules: hasNodeModules,
    has_local_wrangler: hasLocalWrangler,
    has_aisaas_config: configMeta.exists,
    has_profile: profileMeta.exists,
    has_lockfile: hasLockfile,
    has_wrangler: hasWrangler,
    wrangler_configs: wranglerPaths.map((p) => p.relative),
    has_app_graph: hasAppGraph,
    has_build_proof: hasBuildProof,
    sandbox_plan_ready: sandboxPlan.ready,
    sandbox_plan_id: sandboxPlan.plan_id,
    sandbox_plan_issues: sandboxPlan.issues.map((i) => i.code),
    has_journeys: hasJourneys,
    uses_credits: usesCredits,
    credits_cron_ok: creditsCronOk,
    credits_cron_missing: creditsCronMissing,
    has_sandbox_env: wranglerSignals.hasSandboxEnv || Boolean(configMeta.sandboxDomain || profileMeta.sandboxDomain),
    sandbox_releases_count: sandboxReleases.length,
    latest_sandbox_url: latestSandboxUrl,
    sandbox_release_valid_current: Boolean(sandboxReleaseEval.validCurrentRelease),
    sandbox_walkthrough_detected: walkthrough.detected,
    sandbox_walkthrough_passed: walkthrough.passed,
    sandbox_walkthrough_failed: walkthrough.failed,
    sandbox_graduation_ready: graduationScorecard.ready_for_s4,
    has_production_domain: hasProductionDomain,
    production_domains: productionDomains,
    has_production_placeholder_resources: wranglerSignals.hasProductionPlaceholderResource,
    production_releases_count: productionReleases.length,
    latest_production_url: latestProductionUrl,
    production_readback_verified: productionReadback.readback_passed,
    has_outreach_ledger: hasOutreachLedger,
    project_linked: Boolean(linkedProjectId),
  }

  // Determine lifecycle stage — strictly bound to current-version evidence (P0-01)
  let stage: LifecycleStageId
  if (isPlatformMonorepo) {
    stage = 'PLATFORM_MONOREPO'
  } else if (isProtectedDir || isEmptyDir) {
    stage = 'S0_DISCOVERY'
  } else if (isExistingUnadopted || (!hasPackageJson && !hasWrangler)) {
    stage = 'S1_INIT'
  } else if (productionReadback.has_valid_release && productionReadback.readback_passed) {
    stage = 'S5_GROWTH_LOOP'
  } else if (
    (productionReadback.has_valid_release && !productionReadback.readback_passed) ||
    graduationScorecard.ready_for_s4
  ) {
    stage = 'S4_PRODUCTION_LAUNCH'
  } else if (
    sandboxReleases.length > 0 ||
    sandboxReleaseEval.latestReleaseFailed ||
    (targetEnv === 'sandbox' && hasWrangler && creditsCronOk) ||
    (hasWrangler && hasAppGraph && sandboxPlan.ready && creditsCronOk && targetEnv !== 'local')
  ) {
    stage = 'S3_SANDBOX_QA'
  } else {
    stage = 'S2_BUILD_VERIFY'
  }

  const satisfied: LifecycleGateItem[] = []
  const missing: LifecycleGateItem[] = []
  const options: LifecycleNextOption[] = []

  const projectFlag = projectId ? `--project ${projectId}` : '--project <project_id>'
  const dirSuffix = basename(absDir) ? '' : ''
  void dirSuffix

  switch (stage) {
    case 'PLATFORM_MONOREPO': {
      satisfied.push(
        {
          id: 'platform_monorepo_detected',
          label: `AISaaS platform monorepo detected (${packageName ?? basename(absDir)}) — Pipeline 2 (M0-M4 Self-Evolution)`,
        },
        {
          id: 'cli_ready',
          label:
            mode === 'console_connected'
              ? `Console connected (${consoleUrl}) for fleet-wide friction & breaker inspection`
              : 'Running in solo_local mode (local SDK/Skill/edge hygiene gates available without Console)',
        },
      )
      missing.push({
        id: 'platform_pipeline_routing',
        label:
          'This directory is the AISaaS platform repository itself (do not run `project adopt`); use Pipeline 2 (`ops meta next` / `ops meta gate`) and `aisaaskit-platform-evolve`',
        blocking: false,
      })
      options.push(
        {
          id: 'meta_next',
          label: 'Inspect fleet friction & Top 3 platform evolution proposals (M0-M1)',
          when: 'Aggregate Console circuit breakers, stale crons, in_review tickets, and local SDK/skill hygiene',
          command: 'aisaaskit ops meta next --env production --json',
          skill: 'aisaaskit-platform-evolve',
          mode: 'both',
        },
        {
          id: 'meta_gate',
          label: 'Run local platform hygiene, skill & edge redline gate (M2)',
          when: 'Verify all bundled skills, CF Workers redirect redlines, and dual-line SDK version parity',
          command: 'aisaaskit ops meta gate --dir . --json',
          skill: 'aisaaskit-platform-evolve',
          mode: 'both',
        },
        {
          id: 'meta_gate_full',
          label: 'Run full monorepo build & typecheck gate before SDK release',
          when: 'Verify all workspace packages compile cleanly before publishing a new @aisaaskit/* version',
          command: 'aisaaskit ops meta gate --dir . --full --json',
          skill: 'aisaaskit-loop-sdk',
          mode: 'both',
        },
      )
      break
    }

    case 'S0_DISCOVERY': {
      satisfied.push({
        id: 'cli_ready',
        label:
          mode === 'console_connected'
            ? `CLI ready in console_connected mode (${consoleUrl})`
            : 'CLI ready in solo_local mode (no Console account required for S0-S4)',
      })
      if (isProtectedDir) {
        missing.push({
          id: 'protected_home_or_system_dir',
          label: `You are in your home/system directory (${absDir}), not inside a project repository. cd into a project directory, or start a new one:`,
          blocking: true,
        })
        options.push(
          {
            id: 'validate_idea',
            label: 'Validate a new product/tool opportunity (S0 Discovery)',
            when: 'You want keyword, SERP, pain-point, and domain checks before writing code',
            command: 'aisaaskit discover brief "<idea>" --json',
            skill: 'aisaaskit-site-discovery',
            mode: 'both',
          },
          {
            id: 'scaffold_tool',
            label: 'Scaffold a brand-new tool-first AISaaS project (S1 Init)',
            when: 'Create a dedicated project directory (never adopt your home directory)',
            command: 'aisaaskit project init <my-app> --template tool-first --json',
            skill: 'aisaaskit-project-lifecycle',
            mode: 'both',
          },
          {
            id: 'list_projects',
            label: 'List your existing AISaaS projects & find a repo to cd into',
            when: 'Jump into an already linked repository instead of starting from scratch',
            command:
              mode === 'console_connected'
                ? 'aisaaskit project list --env production --json'
                : 'aisaaskit project list --local --json',
            skill: 'aisaaskit-project-lifecycle',
            mode: 'both',
          },
        )
        break
      }
      missing.push(
        {
          id: 'no_project_files',
          label: 'No AISaaS project detected in this directory (missing aisaas.config.ts, package.json, and wrangler config)',
          blocking: true,
        },
        {
          id: 'discovery_pending',
          label: 'Run pre-build demand/SERP validation or scaffold a new project before coding',
          blocking: false,
        },
      )
      options.push(
        {
          id: 'validate_idea',
          label: 'Validate a new product/tool opportunity (S0 Discovery)',
          when: 'You want keyword, SERP, pain-point, and domain checks before writing code',
          command: 'aisaaskit discover brief "<seed keyword>" --json',
          skill: 'aisaaskit-site-discovery',
          mode: 'both',
        },
        {
          id: 'scaffold_tool',
          label: 'Scaffold a brand-new tool-first AISaaS project (S1 Init)',
          when: 'Your idea is already validated and you want a standard Worker + React + Vite app',
          command: 'aisaaskit project init <my-app> --template tool-first --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        },
        {
          id: 'scaffold_game',
          label: 'Scaffold an HTML5 mini-game portal (S1 Init)',
          when: 'You are building a browser game portal or CN mini-game site',
          command: 'aisaaskit project init <my-game> --template game-portal --json',
          skill: 'aisaaskit-game-release',
          mode: 'both',
        },
      )
      break
    }

    case 'S1_INIT': {
      if (hasPackageJson) {
        satisfied.push({
          id: 'existing_package',
          label: `Existing codebase detected (${packageName ?? 'package.json'})`,
        })
      }
      if (hasWrangler) {
        satisfied.push({
          id: 'existing_wrangler',
          label: `Wrangler config detected (${facts.wrangler_configs[0]})`,
        })
      }
      missing.push({
        id: 'missing_aisaas_scaffold',
        label: 'Not yet onboarded into AISaaS lifecycle (missing aisaas.config.ts and .aisaas/profile.yaml)',
        blocking: true,
      })
      if (!hasLockfile) {
        missing.push({
          id: 'missing_lockfile',
          label: 'Missing aisaas.lock (SDK & skill provenance lockfile)',
          blocking: false,
        })
      }
      options.push(
        {
          id: 'adopt_existing',
          label: 'Adopt this existing repository (non-invasive)',
          when: 'Keep your existing Worker/Astro/Vite runtime while enabling AISaaS verify, QA, and deploy gates',
          command: 'aisaaskit project adopt --dir . --json',
          skill: 'aisaaskit-dev',
          mode: 'both',
        },
        {
          id: 'init_fresh',
          label: 'Start a fresh AISaaS project in a sibling folder',
          when: 'You prefer the standard template instead of adopting this repo',
          command: 'aisaaskit project init <my-app> --template tool-first --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        },
        {
          id: 'doctor_toolchain',
          label: 'Check local toolchain & SDK health first',
          when: 'Verify Node, Wrangler, and skill installations before scaffolding',
          command: 'aisaaskit doctor --dir . --json',
          skill: 'aisaaskit-dev',
          mode: 'both',
        },
      )
      break
    }

    case 'S2_BUILD_VERIFY': {
      satisfied.push({
        id: 'project_initialized',
        label: `AISaaS project initialized (${projectId ?? basename(absDir)})`,
      })
      if (hasWrangler) {
        satisfied.push({
          id: 'wrangler_present',
          label: `Wrangler config present (${facts.wrangler_configs[0]})`,
        })
      }
      if (hasAppGraph) {
        satisfied.push({
          id: 'app_graph_present',
          label: 'AppGraph exported (.aisaas/graph.json)',
        })
      }

      if (!hasWrangler) {
        missing.push({
          id: 'missing_wrangler',
          label: 'Missing wrangler.jsonc / wrangler.toml for Cloudflare Workers deployment',
          blocking: true,
        })
      }
      if (usesCredits && !creditsCronOk) {
        missing.push({
          id: 'credits_cron_incomplete',
          label: `Credits ledger detected without complete cron maintenance: ${creditsCronMissing.join('; ')}`,
          blocking: true,
        })
      }
      if (!hasAppGraph) {
        missing.push({
          id: 'missing_app_graph',
          label: 'Missing AppGraph (.aisaas/graph.json) — required for targeted walkthroughs and deploy lineage',
          blocking: true,
        })
      }
      if (!sandboxPlan.ready) {
        missing.push({
          id: 'sandbox_plan_not_ready',
          label: `${describePlanReadiness(sandboxPlan)} — build-proof.json alone does not authorize project deploy push`,
          blocking: true,
        })
      }
      if (!sandboxPlan.plan_id && (!hasNodeModules || !hasLocalWrangler)) {
        missing.push({
          id: 'missing_local_dependencies',
          label: 'Local dependencies or wrangler binary not installed yet — install dependencies before building/planning',
          blocking: false,
        })
      }
      if (!sandboxPlan.plan_id && !hasGitHead) {
        missing.push({
          id: 'missing_git_head',
          label: 'No git commit detected yet — initialize git and create an initial commit before project deploy plan',
          blocking: false,
        })
      }

      options.push({
        id: 'verify_static',
        label: 'Run static verification & AppGraph gates',
        when: 'Validate SDK contracts, AppGraph, pricing ladder, credits cron, and build health',
        command: 'aisaaskit project verify --dir . --json',
        skill: 'aisaaskit-dev',
        mode: 'both',
      })
      if (sandboxPlan.plan_id) {
        options.push(...planRepairOptions(sandboxPlan))
      } else {
        if (!hasNodeModules || !hasLocalWrangler) {
          options.push({
            id: 'install_dependencies',
            label: 'Install project dependencies (includes local wrangler and build tools)',
            when: 'Fresh scaffold missing node_modules or local wrangler binary',
            command: 'npm install',
            skill: 'aisaaskit-dev',
            mode: 'both',
          })
        }
        if (!hasGitHead) {
          options.push({
            id: 'init_git',
            label: 'Initialize git and create the first commit (deploy plans pin a commit)',
            when: 'No git HEAD commit detected in project directory',
            command: 'git init && git add -A && git commit -m "chore: initial commit"',
            skill: 'aisaaskit-dev',
            mode: 'both',
          })
        }
      }
      options.push(
        {
          id: 'seo_static_audit',
          label: 'Run SEO/GEO & SSR first-paint audit',
          when: 'Check canonical, FAQ JSON-LD parity, AI crawler robots.txt, and zero-JS SSR shell',
          command: 'aisaaskit project qa seo --dir . --json',
          skill: 'aisaaskit-seo-geo',
          mode: 'both',
        },
        {
          id: 'plan_sandbox_deploy',
          label: sandboxPlan.plan_id
            ? 'Re-generate the sandbox deploy plan after resolving the issues above'
            : 'Generate sandbox deploy plan & build-proof.json',
          when: 'Static checks are green and you are ready to move to S3 Sandbox QA',
          command: 'aisaaskit project deploy plan --env sandbox --dir . --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        },
      )
      break
    }

    case 'S3_SANDBOX_QA': {
      satisfied.push({
        id: 'static_ready',
        label: `Project scaffolded (${projectId ?? basename(absDir)}) with Wrangler config`,
      })
      if (sandboxReleaseEval.validCurrentRelease) {
        satisfied.push({
          id: 'sandbox_deployed',
          label: `Current sandbox release verified in ledger (${sandboxReleaseEval.validCurrentRelease.release_id}${latestSandboxUrl ? `, ${latestSandboxUrl}` : ''})`,
        })
      } else if (sandboxReleases.length > 0) {
        satisfied.push({
          id: 'sandbox_deployed',
          label: `Sandbox release recorded (${sandboxReleases.length} release(s)${latestSandboxUrl ? `, ${latestSandboxUrl}` : ''})`,
        })
      } else if (hasAppGraph && sandboxPlan.ready) {
        satisfied.push({
          id: 'sandbox_plan_ready',
          label: `Sandbox deploy plan ${sandboxPlan.plan_id} passes project deploy push plan gates`,
        })
      }

      if (usesCredits && !creditsCronOk) {
        missing.push({
          id: 'credits_cron_incomplete',
          label: `Credits ledger maintenance incomplete before graduation: ${creditsCronMissing.join('; ')}`,
          blocking: true,
        })
      }
      if (sandboxReleaseEval.latestReleaseFailed) {
        missing.push({
          id: 'sandbox_release_failed',
          label: `Latest sandbox release failed (${sandboxReleaseEval.gaps.join('; ')}) — re-deploy sandbox before QA graduation`,
          blocking: true,
        })
      } else if (sandboxReleases.length === 0) {
        missing.push({
          id: 'sandbox_not_deployed',
          label: 'No sandbox release recorded in .aisaas/state/releases.json yet',
          blocking: true,
        })
      } else if (!sandboxReleaseEval.validCurrentRelease) {
        missing.push({
          id: 'sandbox_release_stale_or_unbound',
          label: `Sandbox release does not bind current version (${sandboxReleaseEval.gaps.join('; ')})`,
          blocking: true,
        })
      }
      if (sandboxReleases.length === 0 && !sandboxPlan.ready) {
        missing.push({
          id: 'sandbox_plan_not_ready',
          label: `${describePlanReadiness(sandboxPlan)} — build-proof.json alone does not authorize project deploy push`,
          blocking: true,
        })
      }
      if (walkthrough.failed) {
        missing.push({
          id: 'sandbox_walkthrough_failed',
          label: 'Latest sandbox walkthrough report failed — newer failure overrides older passes; fix regressions before production graduation',
          blocking: true,
        })
      } else if (!walkthrough.passed) {
        missing.push({
          id: 'sandbox_walkthrough_pending',
          label: 'Sandbox QA walkthrough not yet passed for current sandbox release (requires sandbox_deployed scope, required > 0, and browser screenshots > 0)',
          blocking: true,
        })
      }

      // Surface every incomplete or failed applicable condition from the 7-gate Graduation Scorecard
      for (const cond of graduationScorecard.conditions) {
        if (!cond.applicable) continue
        if (cond.status === 'passed') {
          satisfied.push({
            id: `graduation_${cond.id}_passed`,
            label: `${cond.label} passed (${cond.verification_scope ?? 'verified'})`,
          })
        } else {
          missing.push({
            id: `graduation_${cond.id}_${cond.status}`,
            label: `${cond.label}: ${cond.gaps.join('; ') || cond.status}`,
            blocking: true,
          })
        }
      }

      if (prodReleaseEval.latestReleaseFailed) {
        missing.push({
          id: 'production_release_failed',
          label: `Latest production release failed (${prodReleaseEval.gaps.join('; ')}) — resolve in sandbox before retrying production`,
          blocking: true,
        })
      }

      const addedCommands = new Set<string>()
      const pushUniqueOption = (opt: LifecycleNextOption) => {
        if (addedCommands.has(opt.command)) return
        addedCommands.add(opt.command)
        options.push(opt)
      }

      if ((sandboxReleases.length === 0 || sandboxReleaseEval.latestReleaseFailed) && sandboxPlan.ready) {
        pushUniqueOption({
          id: 'push_sandbox',
          label: 'Deploy to Sandbox and verify /api/health',
          when: 'Publish to your sandbox *.workers.dev URL before running live QA',
          command: `aisaaskit project deploy push --env sandbox --plan ${sandboxPlan.plan_id} --verify --dir . --json`,
          skill: 'aisaaskit-dev',
          mode: 'both',
        })
      } else if (sandboxReleases.length === 0 || sandboxReleaseEval.latestReleaseFailed) {
        for (const repair of planRepairOptions(sandboxPlan)) {
          pushUniqueOption(repair)
        }
        pushUniqueOption({
          id: 'plan_sandbox_deploy',
          label: sandboxPlan.plan_id
            ? 'Re-generate the sandbox deploy plan after resolving the issues above'
            : 'Generate sandbox deploy plan & build-proof.json',
          when: 'A non-preview, unexpired plan for the current commit is required before project deploy push',
          command: 'aisaaskit project deploy plan --env sandbox --dir . --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        })
      }
      pushUniqueOption({
        id: 'run_sandbox_walkthrough',
        label: 'Run QA-isolated sandbox browser walkthrough',
        when: 'Verify core user journeys, console errors, and desktop/mobile screenshots (?utm_source=qa)',
        command: 'aisaaskit project qa walkthrough --env sandbox --browser --dir . --json',
        skill: 'aisaaskit-project-walkthrough',
        mode: 'both',
      })
      if (isCommercialApp) {
        pushUniqueOption({
          id: 'run_billing_qa',
          label: 'Verify billing, credits, and webhook idempotency (runtime E2E)',
          when: 'Your app includes paid plans, credits ledger, or checkout webhooks',
          command: 'aisaaskit project qa billing --mode sandbox --dir . --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        })
      } else {
        pushUniqueOption({
          id: 'run_billing_qa',
          label: 'Verify billing, credits, and webhook idempotency (if monetized)',
          when: 'Your app includes paid plans, credits ledger, or checkout webhooks',
          command: 'aisaaskit project qa billing --mode sandbox --dir . --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        })
      }
      if (sandboxReleases.length > 0) {
        const stabilityGate = graduationScorecard.conditions.find((c) => c.id === 'stability')
        if (stabilityGate && stabilityGate.status !== 'passed') {
          pushUniqueOption({
            id: 'verify_sandbox_deploy',
            label: 'Verify deployed sandbox health & bundle parity',
            when: 'Confirm /api/health and served static assets match the current build proof',
            command: 'aisaaskit project deploy verify --env sandbox --dir . --json',
            skill: 'aisaaskit-dev',
            mode: 'both',
          })
        }
        pushUniqueOption({
          id: 'check_seo_sandbox',
          label: 'Run SEO/GEO audit against sandbox build',
          when: 'Confirm SSR first paint, structured data, and meta tags before buying a domain',
          command: latestSandboxUrl
            ? `aisaaskit project qa seo --url ${latestSandboxUrl} --env sandbox --dir . --json`
            : 'aisaaskit project qa seo --dir . --json',
          skill: 'aisaaskit-seo-geo',
          mode: 'both',
        })
        const distGate = graduationScorecard.conditions.find((c) => c.id === 'distribution_entry')
        if (distGate && distGate.applicable && distGate.status !== 'passed' && distGate.next_command) {
          pushUniqueOption({
            id: 'verify_sandbox_distribution',
            label: 'Verify endogenous distribution entry on sandbox (Hosted MCP or share/embed)',
            when: 'At least one built-in distribution loop is required before S4 graduation',
            command: distGate.next_command,
            skill: 'aisaaskit-project-walkthrough',
            mode: 'both',
          })
        }
      }
      break
    }

    case 'S4_PRODUCTION_LAUNCH': {
      const awaitingProdReadback =
        productionReadback.has_valid_release && !productionReadback.readback_passed

      if (graduationScorecard.ready_for_s4) {
        satisfied.push({
          id: 'sandbox_qa_passed',
          label: `Sandbox Graduation Scorecard passed (${graduationScorecard.passed_count}/${graduationScorecard.applicable_count} applicable gates on ${graduationScorecard.current_sandbox_release?.release_id ?? 'sandbox'})`,
        })
      }
      if (sandboxReleaseEval.validCurrentRelease) {
        satisfied.push({
          id: 'sandbox_deployed',
          label: `Sandbox release lineage verified (${sandboxReleaseEval.validCurrentRelease.release_id})`,
        })
      }
      if (hasProductionDomain) {
        satisfied.push({
          id: 'production_domain_configured',
          label: `Production domain configured (${productionDomains.join(', ')})`,
        })
      }
      if (awaitingProdReadback && productionReadback.current_production_release) {
        satisfied.push({
          id: 'production_release_recorded',
          label: `Production release recorded (${productionReadback.current_production_release.release_id}) — awaiting production_readback verification before S5`,
        })
      }

      const responsiveGate = graduationScorecard.conditions.find((c) => c.id === 'responsive_ui')
      if (responsiveGate?.applicable && responsiveGate.visual_review_status === 'pending_human_review') {
        missing.push({
          id: 'human_visual_review_pending',
          label: 'Automated responsive checks passed, but manual human visual review of desktop & mobile screenshots is still pending (automated checks never replace human visual inspection)',
          blocking: false,
        })
      }

      if (awaitingProdReadback) {
        missing.push({
          id: productionReadback.readback_failed
            ? 'production_readback_failed'
            : 'production_readback_pending',
          label: productionReadback.gaps.join('; '),
          blocking: true,
        })
        options.push(
          {
            id: 'verify_production_readback',
            label: 'Run live production readback & health verification before entering S5',
            when: 'A current-project production release is recorded, but production_readback evidence is missing or failed',
            command: 'aisaaskit project deploy verify --env production --dir . --json',
            skill: 'aisaaskit-dev',
            mode: 'both',
          },
          {
            id: 'verify_production_telemetry',
            label: 'Verify production telemetry, SDK, and observability baseline',
            when: 'Confirm 1P /e events, Cron heartbeat, and IndexNow readiness',
            command: 'aisaaskit doctor --scope telemetry --env production --dir . --json',
            skill: 'aisaaskit-project-lifecycle',
            mode: 'both',
          },
        )
        break
      }

      if (!hasProductionDomain) {
        missing.push({
          id: 'missing_production_domain',
          label: 'No custom production domain configured in wrangler config or aisaas.config.ts yet',
          blocking: true,
        })
      }
      missing.push({
        id: 'production_not_deployed',
        label: 'No verified production release + readback recorded in .aisaas/state/releases.json yet',
        blocking: true,
      })
      const productionPlan = inspectDeployPlanReadiness(absDir, 'production', { projectId: graphProjectId })
      if (!productionPlan.ready && productionPlan.plan_id) {
        missing.push({
          id: 'production_plan_not_ready',
          label: describePlanReadiness(productionPlan),
          blocking: true,
        })
      }

      options.push(
        ...(!productionPlan.ready && productionPlan.plan_id ? planRepairOptions(productionPlan) : []),
        {
          id: 'plan_production',
          label: 'Create audited production deploy plan',
          when: 'Custom domain + DNS are configured and Sandbox Graduation Scorecard passed',
          command: 'aisaaskit project deploy plan --env production --dir . --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        },
        ...(productionPlan.ready
          ? [
              {
                id: 'push_production',
                label: 'Deploy to production and verify live health + lineage',
                when: 'You have reviewed the production plan and are ready to launch',
                command: `aisaaskit project deploy push --env production --plan ${productionPlan.plan_id} --verify --dir . --json`,
                skill: 'aisaaskit-dev',
                mode: 'both' as const,
              },
            ]
          : []),
        {
          id: 'verify_production_telemetry',
          label: 'Verify production telemetry, SDK, and observability baseline',
          when: 'Confirm 1P /e events, Cron heartbeat, and IndexNow readiness immediately after launch',
          command: 'aisaaskit doctor --scope telemetry --env production --dir . --json',
          skill: 'aisaaskit-project-lifecycle',
          mode: 'both',
        },
      )
      break
    }

    case 'S5_GROWTH_LOOP': {
      satisfied.push({
        id: 'production_live',
        label:
          productionReleases.length > 0
            ? `Production live (${latestProductionUrl ?? productionDomains[0] ?? projectId ?? basename(absDir)})`
            : `Production live (${latestProductionUrl ?? productionDomains[0] ?? projectId ?? basename(absDir)}) — detected via custom domain & Console link`,
      })
      if (walkthrough.passed) {
        satisfied.push({
          id: 'qa_verified',
          label: 'Walkthrough QA report passed',
        })
      }
      if (usesCredits && creditsCronOk) {
        satisfied.push({
          id: 'credits_cron_ok',
          label: 'Credits cron maintenance wired',
        })
      }

      if (usesCredits && !creditsCronOk) {
        missing.push({
          id: 'credits_cron_incomplete',
          label: `Credits cron maintenance incomplete in production repo: ${creditsCronMissing.join('; ')}`,
          blocking: true,
        })
      }
      if (productionReleases.length === 0) {
        missing.push({
          id: 'missing_local_release_lineage',
          label:
            'No local .aisaas/state/releases.json recorded yet — run `aisaaskit project verify --dir . --json` or `aisaaskit project deploy verify --env production --dir . --json` to sync local lineage',
          blocking: false,
        })
      }
      if (!hasAppGraph) {
        missing.push({
          id: 'missing_app_graph',
          label: 'Missing local AppGraph (.aisaas/graph.json) — run `aisaaskit project verify --dir . --json` to backfill contract graph',
          blocking: false,
        })
      }
      if (!hasOutreachLedger) {
        missing.push({
          id: 'cold_start_distribution',
          label: 'No local distribution/outreach ledger yet — prioritize breaking InLinks = 0 if <100 UV',
          blocking: false,
        })
      }
      if (mode === 'solo_local') {
        missing.push({
          id: 'console_optional',
          label: 'Running in solo_local mode — connect AISaaS Console (`aisaaskit login`) to unlock D1 funnel forensics, GSC rollup, and unit economics',
          blocking: false,
        })
      }

      // Tiered S5 options
      options.push({
        id: 's5_cold_start_promote',
        label: '0-100 UV (Cold Start): find missing directories & break InLinks = 0',
        when: 'New production site with near-zero backlinks or initial traffic',
        command:
          mode === 'console_connected'
            ? `aisaaskit growth promote gap ${projectFlag} --env production --json`
            : 'aisaaskit growth promote kit --dir . --json',
        skill: 'aisaaskit-project-lifecycle',
        mode: 'both',
      })

      if (mode === 'console_connected') {
        options.push(
          {
            id: 's5_conversion_diagnose',
            label: '100-1000 UV (Conversion): run 8D funnel & SEO/GEO diagnosis',
            when: 'Site has steady traffic; locate biggest funnel drop-off and design a 14-day experiment',
            command: `aisaaskit growth diagnose ${projectFlag} --env production --json`,
            skill: 'aisaaskit-loop-growth',
            mode: 'console_connected',
          },
          {
            id: 's5_compounding_economics',
            label: '1000+ UV / Revenue (Compounding): audit unit economics & expand keywords',
            when: 'Scale profitable pages, review 4-layer margins, and run lifecycle email campaigns',
            command: `aisaaskit growth economics ${projectFlag} --env production --json`,
            skill: 'aisaaskit-loop-growth',
            mode: 'console_connected',
          },
        )
      } else {
        options.push(
          {
            id: 's5_solo_seo_audit',
            label: '100+ UV (Solo Local): audit SEO/GEO & run QA smoke on production',
            when: 'Verify SSR first paint, structured data, and live routes without a Console server',
            command: 'aisaaskit project qa seo --dir . --json',
            skill: 'aisaaskit-seo-geo',
            mode: 'solo_local',
          },
          {
            id: 's5_connect_console',
            label: 'Optional: connect AISaaS Console for full D1 funnels & experiments',
            when: 'Unlock automated GSC/D1 rollup, 8D diagnosis, and 14-day experiment tracking',
            command: 'aisaaskit login --json',
            skill: 'aisaaskit-loop-growth',
            mode: 'solo_local',
          },
        )
      }
      if (productionReleases.length === 0 || !hasAppGraph) {
        options.push({
          id: 's5_sync_local_verify',
          label: 'Backfill local verification & AppGraph lineage',
          when: 'Production is already live & linked, but local .aisaas/graph.json or releases.json is missing',
          command: 'aisaaskit project verify --dir . --json',
          skill: 'aisaaskit-dev',
          mode: 'both',
        })
      }
      break
    }
  }

  const meta = STAGE_META[stage]
  bindOptionsToDir(options, absDir, opts.cwd)
  const entrySkill =
    stage === 'PLATFORM_MONOREPO' ? 'aisaaskit-platform-evolve' : 'aisaaskit-project-lifecycle'
  return {
    stage,
    stage_code: meta.code,
    stage_title: meta.title,
    mode,
    env: targetEnv,
    dir: absDir,
    project_id: effectiveProjectId,
    console_url: consoleUrl,
    entry_skill: entrySkill,
    satisfied_gates: satisfied,
    missing_gates: missing,
    next_options: options,
    ...(!isPlatformMonorepo && !isProtectedDir && isInitialized
      ? {
          graduation_scorecard: graduationScorecard,
          production_readback: productionReadback,
        }
      : {}),
    facts,
  }
}

export const NEXT_INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    dir: {
      type: 'string',
      description: 'Project directory to inspect (defaults to cwd)',
    },
    env: {
      type: 'string',
      enum: ['local', 'sandbox', 'production'],
      description: 'Optional target environment hint (local | sandbox | production)',
    },
    offline: {
      type: 'boolean',
      description: 'Force pure solo_local detection without inspecting saved Console credentials',
    },
  },
}

export const NEXT_OUTPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    stage: {
      type: 'string',
      enum: [
        'PLATFORM_MONOREPO',
        'S0_DISCOVERY',
        'S1_INIT',
        'S2_BUILD_VERIFY',
        'S3_SANDBOX_QA',
        'S4_PRODUCTION_LAUNCH',
        'S5_GROWTH_LOOP',
      ],
    },
    stage_code: { type: 'string', enum: ['META', 'S0', 'S1', 'S2', 'S3', 'S4', 'S5'] },
    stage_title: { type: 'string' },
    mode: { type: 'string', enum: ['solo_local', 'console_connected'] },
    env: { type: ['string', 'null'] },
    dir: { type: 'string' },
    project_id: { type: ['string', 'null'] },
    console_url: { type: ['string', 'null'] },
    entry_skill: { type: 'string' },
    satisfied_gates: { type: 'array' },
    missing_gates: { type: 'array' },
    next_options: { type: 'array' },
    graduation_scorecard: { type: 'object' },
    production_readback: { type: 'object' },
    facts: { type: 'object' },
  },
}

