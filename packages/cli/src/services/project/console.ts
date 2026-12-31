import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { controlApiPath, EXIT_CODES, TargetEnvSchema } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  attachIdempotentRequestHeaders,
  formatPlanOrCreditGateError,
  isRetryableHttp5xxResponse,
  resolveWriteRetryDelaysMs,
} from '../../core/console-client.js'
import { CLI_VERSION } from '../../core/constants.js'
import { authRequiredError } from '../../core/auth-required.js'
import { assertSecureConsoleUrl, resolveActiveWorkspaceId } from '../../core/context-store.js'
import { CliExecutionError, type CommandResult, okResult } from '../../core/envelope.js'
import { resolveTrackingFilePath } from '../../core/project-paths.js'
import type { CommandContext } from '../../core/registry.js'
import {
  inspectGitQuickStatus,
  inspectLocalAppDir,
  type LinkedAppEntry,
  loadAppLinksState,
  type LocalRepoCandidate,
  reconcileAppsWithRemote,
  type RemoteProjectRecord,
  resolveAppsFilePath,
  saveAppLinksState,
  scanLocalRepoRoot,
} from '../../core/app-links.js'
import { parseYaml } from '../../core/yaml.js'
import { compileAppGraph, parseTrackingEventsFromSource } from './graph.js'
import { resolveControlPlaneCredentials } from '../../core/console-client.js'
import { createConsoleAuthHttpError, extractCleanConsoleMessage } from '../../core/console-client.js'
import { APP_FREEZE_SPEC, APP_LINK_SPEC, APP_LIST_SPEC, APP_REGISTER_SPEC } from './specs.js'
import { inferSanitizedGitOriginUrl, resolveDashboardAuthToken, sanitizeDomain } from './shared.js'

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

export async function handleProjectList(ctx: CommandContext): Promise<CommandResult> {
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

  const consoleEnvRaw = (
    getStringFlag(ctx.flags, 'console-env') ??
    getStringFlag(ctx.flags, 'console_env') ??
    ''
  ).trim()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  const creds = resolveControlPlaneCredentials(env, {
    flags: ctx.flags,
    ...(consoleEnv ? { consoleEnv } : {}),
  })
  const explicitUrlFlag = getStringFlag(ctx.flags, 'url')?.trim()
  const baseUrl = (explicitUrlFlag || creds.dashboardUrl || '')
    .trim()
    .replace(/\/+$/, '')
  const token = getStringFlag(ctx.flags, 'token')?.trim() || creds.token || ''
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
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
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
    const gateError = formatPlanOrCreditGateError({
      status: res.status,
      body,
      consoleUrl: safeBaseUrl,
      endpoint,
      env,
    })
    if (gateError) {
      throw gateError
    }
    if (res.status === 401 || res.status === 403) {
      throw createConsoleAuthHttpError({
        status: res.status,
        env,
        endpoint,
        body,
        consoleUrl: safeBaseUrl,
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
}

export async function handleProjectLink(ctx: CommandContext): Promise<CommandResult> {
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
              'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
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
}

export async function handleProjectRegister(ctx: CommandContext): Promise<CommandResult> {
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
  const explicitOrConfigRepoUrl =
    getStringFlag(ctx.flags, 'repo-url')?.trim() ||
    (typeof fileDefaults.repo_url === 'string' ? fileDefaults.repo_url.trim() : undefined) ||
    inferredRepoUrl
  const repoUrl =
    explicitOrConfigRepoUrl ||
    (existsSync(candidateDir) ? inferSanitizedGitOriginUrl(candidateDir) : undefined)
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
  const reportsIndexUrl =
    getStringFlag(ctx.flags, 'reports-index-url')?.trim() ||
    (typeof fileDefaults.reports_index_url === 'string'
      ? fileDefaults.reports_index_url.trim()
      : undefined)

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
    ...(reportsIndexUrl ? { reports_index_url: reportsIndexUrl } : {}),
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

  const consoleEnvRaw = (
    getStringFlag(ctx.flags, 'console-env') ??
    getStringFlag(ctx.flags, 'console_env') ??
    ''
  ).trim()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  const creds = resolveControlPlaneCredentials(env, {
    flags: ctx.flags,
    ...(consoleEnv ? { consoleEnv } : {}),
  })
  const explicitUrlFlag = getStringFlag(ctx.flags, 'url')?.trim()
  const explicitTokenFlag = getStringFlag(ctx.flags, 'token')?.trim()
  const rawBaseUrl = (explicitUrlFlag || creds.dashboardUrl || '').trim()
  const token = (
    explicitTokenFlag ||
    creds.token ||
    (!explicitUrlFlag ? resolveDashboardAuthToken() : undefined) ||
    ''
  ).trim()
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
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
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
    const errBody = Object.keys(parsedResp).length > 0 ? parsedResp : rawRespText
    const gateError = formatPlanOrCreditGateError({
      status: res.status,
      body: errBody,
      consoleUrl: baseUrl,
      endpoint: usedPath,
      env,
    })
    if (gateError) {
      throw gateError
    }
    if (res.status === 401 || res.status === 403) {
      throw createConsoleAuthHttpError({
        status: res.status,
        env,
        endpoint: usedPath,
        body: errBody,
        consoleUrl: baseUrl,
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
}

export async function handleProjectFreeze(ctx: CommandContext): Promise<CommandResult> {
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

  const consoleEnvRaw = (
    getStringFlag(ctx.flags, 'console-env') ??
    getStringFlag(ctx.flags, 'console_env') ??
    ''
  ).trim()
  const consoleEnv: 'sandbox' | 'production' | undefined =
    consoleEnvRaw === 'sandbox' || consoleEnvRaw === 'production' ? consoleEnvRaw : undefined
  const creds = resolveControlPlaneCredentials(env, {
    flags: ctx.flags,
    ...(consoleEnv ? { consoleEnv } : {}),
  })
  const explicitUrlFlag = getStringFlag(ctx.flags, 'url')?.trim()
  const explicitTokenFlag = getStringFlag(ctx.flags, 'token')?.trim()
  const rawBaseUrl = (explicitUrlFlag || creds.dashboardUrl || '').trim()
  const token = (
    explicitTokenFlag ||
    creds.token ||
    (!explicitUrlFlag ? resolveDashboardAuthToken() : undefined) ||
    ''
  ).trim()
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
    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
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
    const errBody = Object.keys(parsedResp).length > 0 ? parsedResp : rawRespText
    const gateError = formatPlanOrCreditGateError({
      status: res.status,
      body: errBody,
      consoleUrl: baseUrl,
      endpoint: endpointPath,
      env,
    })
    if (gateError) {
      throw gateError
    }
    if (res.status === 401 || res.status === 403) {
      throw createConsoleAuthHttpError({
        status: res.status,
        env,
        endpoint: endpointPath,
        body: errBody,
        consoleUrl: baseUrl,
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
}
