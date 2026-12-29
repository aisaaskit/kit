import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  compareSemver,
  controlApiPath,
  EXIT_CODES,
  parseSemver,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { loadAppLinksState } from '../../../core/app-links.js'
import { writeFileAtomicSecure } from '../../../core/atomic-fs.js'
import {
  AUTH_REQUIRED_CODE,
  AUTH_TOKEN_EXPIRED_CODE,
  FORBIDDEN_CODE,
  loginCommand,
} from '../../../core/auth-required.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveConsoleConnection,
} from '../../../core/console-client.js'
import {
  clearVaultCredentialCache,
  CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS,
  extractExpiringSoonCredentials,
  type ExpiringSoonCredential,
} from '../../../core/credential-vault.js'
import { CLI_API_VERSION, CLI_VERSION, resolveMonorepoRoot } from '../../../core/constants.js'
import {
  assertSecureConsoleUrl,
  loadGlobalConfig,
  resolveActiveWorkspaceId,
  resolveBootstrapContext,
  saveGlobalConfig,
  setActiveContextWorkspace,
  syncActiveContextCredentials,
} from '../../../core/context-store.js'
import { CliExecutionError, okResult } from '../../../core/envelope.js'
import { resolveConfigDir } from '../../../core/paths.js'
import { loadPluginsIntoRegistry } from '../../../core/plugins.js'
import { findAncestorWranglerConfigs, resolveWranglerConfigPath } from '../../../core/project-paths.js'
import { CommandRegistry } from '../../../core/registry.js'
import {
  evaluateGlobalCliPolicy,
  inspectGlobalDualPackageDrift,
  refreshGlobalCliPolicy,
} from '../../../core/update-notifier.js'
import { parseJsonc } from '../../../core/yaml.js'
import { inspectProjectTelemetryReadiness, probeProjectTelemetry } from '../../project/env/index.js'
import { runCliContractSelfAudit } from '../../project/qa/index.js'
import { runSkillDoctorAudit, type SkillDoctorWarning } from '../skill.js'
import {
  fetchRemoteSdkPolicy,
  inspectProjectSdkVersions,
} from '../../project/version-policy.js'

import {
  DEFAULT_DASHBOARD_URL,
  DEFAULT_LOGIN_TIMEOUT_SECONDS,
  LOGIN_SPEC,
  LOGOUT_SPEC,
  WHOAMI_SPEC,
} from './specs.js'
import {
  exchangeCliAuthCode,
  extractRemoteIdentityInfo,
  getCredentialsFilePath,
  inspectCredentialsProfile,
  parseEnvFile,
  probeWhoamiRemoteSession,
  revokeCliTokenBestEffort,
  runBrowserLoginFlow,
  validateAndNormalizeDashboardUrl,
  verifyControlToken,
  writeCredentialsFile,
} from './auth-helpers.js'

export function registerBaseAuthCommands(registry: CommandRegistry): void {
  registry.register(
    LOGIN_SPEC,
    async (ctx) => {
      const rawUrl = getStringFlag(ctx.flags, 'url') ?? DEFAULT_DASHBOARD_URL
      const allowInsecureHttp = getBooleanFlag(ctx.flags, 'allow-insecure-http')
      const normalizedUrl = validateAndNormalizeDashboardUrl(rawUrl, { allowInsecureHttp })
      const envFlag = getStringFlag(ctx.flags, 'env') ?? 'production'
      if (envFlag !== 'production' && envFlag !== 'sandbox') {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envFlag}". Expected one of: production, sandbox.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const tokenFlag = getStringFlag(ctx.flags, 'token')
      const noBrowser = getBooleanFlag(ctx.flags, 'no-browser')
      const timeoutRaw = getStringFlag(ctx.flags, 'timeout')
      let timeoutSeconds = DEFAULT_LOGIN_TIMEOUT_SECONDS
      if (timeoutRaw !== undefined) {
        const parsed = Number(timeoutRaw)
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new CliExecutionError({
            code: 'INVALID_TIMEOUT',
            category: 'args',
            reason: `Invalid --timeout "${timeoutRaw}". Expected a positive number of seconds.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        timeoutSeconds = parsed
      }

      let token: string
      let mode: 'token' | 'browser'
      let workspaceId: string | undefined

      if (tokenFlag !== undefined) {
        if (tokenFlag.trim().length === 0 || /[\r\n]/.test(tokenFlag)) {
          throw new CliExecutionError({
            code: 'INVALID_TOKEN_FORMAT',
            category: 'args',
            reason: 'Provided --token must be a non-empty single-line bearer token.',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        token = tokenFlag.trim()
        mode = 'token'
      } else {
        mode = 'browser'
        const callback = await runBrowserLoginFlow(normalizedUrl, {
          noBrowser,
          timeoutSeconds,
          stderr: ctx.stderr,
        })
        const exchanged = await exchangeCliAuthCode(
          normalizedUrl,
          callback.code,
          callback.state,
          callback.redirectUri,
          callback.codeVerifier,
        )
        token = exchanged.token
        workspaceId = exchanged.workspaceId
      }

      const verification = await verifyControlToken(normalizedUrl, token)
      const credentialsFile = writeCredentialsFile(envFlag, normalizedUrl, token)

      let configUpdated = false
      let updatedProfileName: string | undefined
      try {
        const synced = syncActiveContextCredentials({
          dashboardUrl: normalizedUrl,
          token,
          workspaceId,
          defaultEnv: envFlag,
          allowInsecureHttp,
        })
        configUpdated = true
        updatedProfileName = synced.context_name
      } catch {
        // Best-effort profile persistence; credentialsFile is already written
      }

      return okResult(
        LOGIN_SPEC.id,
        {
          authenticated: true,
          env: envFlag,
          dashboard_url: normalizedUrl,
          credentials_file: credentialsFile,
          mode,
          projects_count: verification.projectsCount,
          profile_updated: configUpdated,
          ...(updatedProfileName ? { active_context: updatedProfileName } : {}),
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
        },
        { verdict: 'passed' },
      )
    },
    { service: 'base', owner: 'builtin' },
  )

  registry.register(
    LOGOUT_SPEC,
    async (ctx) => {
      const envFlag = getStringFlag(ctx.flags, 'env') ?? 'all'
      if (envFlag !== 'production' && envFlag !== 'sandbox' && envFlag !== 'all') {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envFlag}". Expected one of: production, sandbox, all.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const targetEnvs: Array<'production' | 'sandbox'> =
        envFlag === 'all' ? ['production', 'sandbox'] : [envFlag]

      // Best-effort server-side token revocation BEFORE removing local credentials
      const revokedTargets = new Set<string>()
      const clearedTokens = new Set<string>()
      let revokedCount = 0
      const revokeOnce = async (url?: string, token?: string): Promise<void> => {
        if (token) clearedTokens.add(token)
        if (!url || !token) return
        const key = `${url}\0${token}`
        if (revokedTargets.has(key)) return
        revokedTargets.add(key)
        const ok = await revokeCliTokenBestEffort(url, token)
        if (ok) revokedCount += 1
      }

      const clearedEnvsSet = new Set<string>()
      for (const targetEnv of targetEnvs) {
        const filePath = getCredentialsFilePath(targetEnv)
        if (!existsSync(filePath)) continue
        const vars = parseEnvFile(filePath)
        const url =
          vars.AISAAS_CONSOLE_URL ||
          vars.AISAAS_DASHBOARD_URL ||
          vars.AISAAS_CONTROL_URL ||
          (targetEnv === 'sandbox' ? vars.DASHBOARD_SANDBOX_URL : vars.DASHBOARD_PROD_URL)
        const token =
          vars.AISAAS_CONSOLE_TOKEN ||
          vars.AISAAS_CONTROL_TOKEN ||
          vars.AISAAS_DASHBOARD_TOKEN ||
          vars.DASHBOARD_API_TOKEN
        await revokeOnce(url, token)
      }

      // Also revoke and strip `token` from matching profile(s) in config.json (preserving URL/name/workspace)
      const globalConfig = loadGlobalConfig()
      const clearedContexts: string[] = []
      const nowIso = new Date().toISOString()
      for (const profile of Object.values(globalConfig.contexts)) {
        if (!profile.token) continue
        const profileEnv = profile.default_env ?? 'production'
        const matches =
          envFlag === 'all' ||
          (envFlag === 'production' && profileEnv === 'production') ||
          (envFlag === 'sandbox' && profileEnv === 'sandbox')
        if (!matches) continue
        await revokeOnce(profile.dashboard_url, profile.token)
        delete profile.token
        profile.updated_at = nowIso
        clearedContexts.push(profile.name)
        clearedEnvsSet.add(profileEnv)
      }
      if (clearedContexts.length > 0) {
        saveGlobalConfig(globalConfig)
      }

      const removedFiles: string[] = []
      for (const targetEnv of targetEnvs) {
        const filePath = getCredentialsFilePath(targetEnv)
        if (existsSync(filePath)) {
          unlinkSync(filePath)
          removedFiles.push(filePath)
          clearedEnvsSet.add(targetEnv)
        }
      }

      // Clean ~/.config/aisaas/auth.json (revoking any matching tokens before removal)
      const authJsonPath = join(resolveConfigDir({ env: process.env }), 'auth.json')
      if (existsSync(authJsonPath)) {
        const authUrlKeys = [
          'console_url',
          'dashboard_url',
          'control_url',
          'url',
          'dashboardUrl',
          'controlUrl',
          'AISAAS_CONSOLE_URL',
          'AISAAS_CONTROL_URL',
          'AISAAS_DASHBOARD_URL',
          'DASHBOARD_URL',
        ]
        const authTokenKeys = [
          'token',
          'api_token',
          'access_token',
          'control_token',
          'apiToken',
          'AISAAS_CONSOLE_TOKEN',
          'AISAAS_CONTROL_TOKEN',
          'AISAAS_API_TOKEN',
          'DASHBOARD_API_TOKEN',
        ]
        const pickAuthStr = (
          obj: Record<string, unknown> | undefined,
          keys: string[],
        ): string | undefined => {
          if (!obj) return undefined
          for (const k of keys) {
            const val = obj[k]
            if (typeof val === 'string' && val.trim().length > 0) return val.trim()
          }
          return undefined
        }

        let parsedAuth: Record<string, unknown> | null = null
        try {
          const raw = JSON.parse(readFileSync(authJsonPath, 'utf8')) as unknown
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            parsedAuth = raw as Record<string, unknown>
          }
        } catch {
          parsedAuth = null
        }

        if (!parsedAuth || envFlag === 'all') {
          if (parsedAuth) {
            const topUrl = pickAuthStr(parsedAuth, authUrlKeys)
            const topTok = pickAuthStr(parsedAuth, authTokenKeys)
            await revokeOnce(topUrl, topTok)
            const profilesObj =
              parsedAuth.profiles && typeof parsedAuth.profiles === 'object'
                ? (parsedAuth.profiles as Record<string, unknown>)
                : undefined
            for (const envKey of ['production', 'sandbox'] as const) {
              const scopedA =
                profilesObj?.[envKey] && typeof profilesObj[envKey] === 'object'
                  ? (profilesObj[envKey] as Record<string, unknown>)
                  : undefined
              const scopedB =
                parsedAuth[envKey] && typeof parsedAuth[envKey] === 'object'
                  ? (parsedAuth[envKey] as Record<string, unknown>)
                  : undefined
              await revokeOnce(
                pickAuthStr(scopedA, authUrlKeys) ?? topUrl,
                pickAuthStr(scopedA, authTokenKeys),
              )
              await revokeOnce(
                pickAuthStr(scopedB, authUrlKeys) ?? topUrl,
                pickAuthStr(scopedB, authTokenKeys),
              )
            }
          }
          unlinkSync(authJsonPath)
          removedFiles.push(authJsonPath)
          for (const tEnv of targetEnvs) clearedEnvsSet.add(tEnv)
        } else {
          const topUrl = pickAuthStr(parsedAuth, authUrlKeys)
          const profilesObj =
            parsedAuth.profiles && typeof parsedAuth.profiles === 'object'
              ? (parsedAuth.profiles as Record<string, unknown>)
              : undefined
          let mutatedAuth = false
          for (const targetEnv of targetEnvs) {
            if (profilesObj && targetEnv in profilesObj) {
              const scoped =
                profilesObj[targetEnv] && typeof profilesObj[targetEnv] === 'object'
                  ? (profilesObj[targetEnv] as Record<string, unknown>)
                  : undefined
              await revokeOnce(
                pickAuthStr(scoped, authUrlKeys) ?? topUrl,
                pickAuthStr(scoped, authTokenKeys),
              )
              delete profilesObj[targetEnv]
              mutatedAuth = true
              clearedEnvsSet.add(targetEnv)
            }
            if (targetEnv in parsedAuth) {
              const scoped =
                parsedAuth[targetEnv] && typeof parsedAuth[targetEnv] === 'object'
                  ? (parsedAuth[targetEnv] as Record<string, unknown>)
                  : undefined
              await revokeOnce(
                pickAuthStr(scoped, authUrlKeys) ?? topUrl,
                pickAuthStr(scoped, authTokenKeys),
              )
              delete parsedAuth[targetEnv]
              mutatedAuth = true
              clearedEnvsSet.add(targetEnv)
            }
          }
          const topTok = pickAuthStr(parsedAuth, authTokenKeys)
          if (topTok) {
            await revokeOnce(topUrl, topTok)
            for (const tk of authTokenKeys) {
              if (tk in parsedAuth) {
                delete parsedAuth[tk]
                mutatedAuth = true
              }
            }
            for (const tEnv of targetEnvs) clearedEnvsSet.add(tEnv)
          }
          const otherEnv = envFlag === 'production' ? 'sandbox' : 'production'
          const hasRemainingProfileToken = Boolean(
            pickAuthStr(
              profilesObj?.[otherEnv] && typeof profilesObj[otherEnv] === 'object'
                ? (profilesObj[otherEnv] as Record<string, unknown>)
                : undefined,
              authTokenKeys,
            ) ||
              pickAuthStr(
                parsedAuth[otherEnv] && typeof parsedAuth[otherEnv] === 'object'
                  ? (parsedAuth[otherEnv] as Record<string, unknown>)
                  : undefined,
                authTokenKeys,
              ),
          )
          if (!hasRemainingProfileToken) {
            unlinkSync(authJsonPath)
            removedFiles.push(authJsonPath)
          } else if (mutatedAuth) {
            writeFileAtomicSecure(authJsonPath, JSON.stringify(parsedAuth, null, 2) + '\n', 0o600)
          }
        }
      }

      clearVaultCredentialCache()

      // Clear in-process bootstrapped or matching revoked tokens from process.env so chained/in-process runs cannot bleed
      const processTokenKeys = [
        'AISAAS_CONSOLE_TOKEN',
        'AISAAS_CONTROL_TOKEN',
        'AISAAS_DASHBOARD_TOKEN',
        'DASHBOARD_API_TOKEN',
        'AISAAS_API_TOKEN',
        'AISAAS_TOKEN',
      ] as const
      const wasBootstrapped = process.env.AISAAS_BOOTSTRAPPED_TOKEN === '1'
      for (const key of processTokenKeys) {
        const val = process.env[key]
        if (!val) continue
        if (wasBootstrapped || clearedTokens.has(val)) {
          delete process.env[key]
        }
      }
      if (wasBootstrapped) {
        delete process.env.AISAAS_BOOTSTRAPPED_TOKEN
      }
      if (process.env.AISAAS_BOOTSTRAPPED_URL && envFlag === 'all') {
        for (const urlKey of [
          'AISAAS_CONSOLE_URL',
          'AISAAS_DASHBOARD_URL',
          'AISAAS_CONTROL_URL',
        ] as const) {
          if (process.env[urlKey] === process.env.AISAAS_BOOTSTRAPPED_URL) {
            delete process.env[urlKey]
          }
        }
        delete process.env.AISAAS_BOOTSTRAPPED_URL
      }

      const clearedEnvironments = Array.from(clearedEnvsSet).sort()
      const scopeLabel = envFlag === 'all' ? 'all environments' : `env "${envFlag}"`
      const summary =
        removedFiles.length === 0 && clearedContexts.length === 0
          ? `No saved AISaaS Console credentials found for ${scopeLabel}.`
          : `Logged out of AISaaS Console (${scopeLabel}): removed ${removedFiles.length} credential file(s) and cleared ${clearedContexts.length} profile token(s)${revokedCount > 0 ? ` (${revokedCount} token(s) revoked remotely)` : ''}.`

      return okResult(
        LOGOUT_SPEC.id,
        {
          logged_out: true,
          env: envFlag,
          revoked_remote: revokedCount > 0,
          revoked_count: revokedCount,
          removed_files: removedFiles,
          cleared_contexts: clearedContexts,
          cleared_environments: clearedEnvironments,
          summary,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'base', owner: 'builtin' },
  )

  registry.register(
    WHOAMI_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const remote = getBooleanFlag(ctx.flags, 'remote')
      const preferredEnv = (getStringFlag(ctx.flags, 'env') ??
        (process.env.AISAAS_ENV === 'sandbox' || process.env.AISAAS_ENV === 'production'
          ? process.env.AISAAS_ENV
          : undefined)) as 'production' | 'sandbox' | undefined
      const hasCfToken = Boolean(process.env.CLOUDFLARE_API_TOKEN)
      const hasCfAccount = Boolean(process.env.CLOUDFLARE_ACCOUNT_ID)
      const hasAisaasToken = Boolean(process.env.AISAAS_TOKEN)
      const hasDashboardTokenEnv = Boolean(
        process.env.AISAAS_CONSOLE_TOKEN ||
          process.env.AISAAS_DASHBOARD_TOKEN ||
          process.env.DASHBOARD_API_TOKEN ||
          process.env.AISAAS_CONTROL_TOKEN,
      )
      const hasConfig = existsSync(resolve(dir, 'aisaas.config.ts'))
      const resolvedWrangler = resolveWranglerConfigPath(dir)
      let workerName: string | null = null
      if (resolvedWrangler) {
        try {
          const rawWrangler = readFileSync(resolvedWrangler.absolute, 'utf8')
          if (resolvedWrangler.absolute.endsWith('.toml')) {
            const headerPart = rawWrangler.split(/^\s*\[/m)[0] ?? rawWrangler
            workerName = /^\s*name\s*=\s*['"]([a-zA-Z0-9._-]+)['"]/m.exec(headerPart)?.[1] ?? null
          } else {
            const parsed = parseJsonc<{ name?: string }>(rawWrangler)
            workerName = parsed.name ?? null
          }
        } catch {
          workerName = null
        }
      }

      const contextFlag = getStringFlag(ctx.flags, 'context')?.trim()
      const resolvedContext = resolveBootstrapContext({
        argv: contextFlag ? ['--context', contextFlag] : undefined,
        env: process.env,
      })
      if (resolvedContext.missing_requested) {
        throw new CliExecutionError({
          code: 'CONTEXT_NOT_FOUND',
          category: 'args',
          reason: `Context "${resolvedContext.requested_name}" does not exist.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Run `aisaaskit console profile list --json` to inspect configured profiles.',
        })
      }

      const explicitEnvFlag = getStringFlag(ctx.flags, 'env')
      const activeCtxCompatible =
        Boolean(resolvedContext.profile) &&
        (resolvedContext.source === 'flag' ||
          resolvedContext.source === 'env' ||
          !explicitEnvFlag ||
          (resolvedContext.profile?.default_env ?? 'production') === explicitEnvFlag)
      const activeCtxProfile = activeCtxCompatible ? resolvedContext.profile : null

      const prodInfo = inspectCredentialsProfile('production')
      const sandboxInfo = inspectCredentialsProfile('sandbox')

      const authSources: string[] = []
      if (activeCtxProfile?.token) authSources.push(`context:${activeCtxProfile.name}`)
      if (prodInfo.authenticated) authSources.push('file:prod.env')
      if (sandboxInfo.authenticated) authSources.push('file:sandbox.env')
      if (hasDashboardTokenEnv) authSources.push('env:DASHBOARD_API_TOKEN')
      if (hasAisaasToken) authSources.push('env:AISAAS_TOKEN')

      const orderedProfiles =
        preferredEnv === 'sandbox' ? [sandboxInfo, prodInfo] : [prodInfo, sandboxInfo]
      const activeProfile =
        orderedProfiles.find((p) => p.authenticated) ??
        orderedProfiles.find((p) => p.exists) ??
        null

      const envDashboardUrl =
        process.env.AISAAS_CONSOLE_URL ||
        process.env.AISAAS_DASHBOARD_URL ||
        process.env.AISAAS_CONTROL_URL ||
        null

      const resolvedDashboardUrl =
        resolvedContext.source === 'flag'
          ? activeCtxProfile?.dashboard_url ?? envDashboardUrl ?? activeProfile?.dashboard_url ?? null
          : activeProfile?.dashboard_url ?? envDashboardUrl ?? activeCtxProfile?.dashboard_url ?? null

      const resolvedActiveEnv = activeProfile?.authenticated
        ? activeProfile.env
        : activeCtxProfile?.token
          ? activeCtxProfile.default_env ?? 'production'
          : 'none'

      const localCredentialsPresent = authSources.length > 0
      const notices: string[] = []
      let authenticated = localCredentialsPresent
      let credentialsPresent = localCredentialsPresent
      let sessionVerified = false
      let sessionStatus:
        | 'verified'
        | 'unverified'
        | 'expired'
        | 'forbidden'
        | 'unreachable'
        | 'unauthenticated' = localCredentialsPresent ? 'unverified' : 'unauthenticated'
      let sessionError: {
        code: string
        http_status: number | null
        message: string
        hint: string
      } | null = null
      let reauthCommand: string | null = null
      const explicitWorkspaceFlag = getStringFlag(ctx.flags, 'workspace')?.trim() || undefined
      const envWorkspace = process.env.AISAAS_WORKSPACE?.trim() || undefined
      let finalDashboardUrl = resolvedDashboardUrl
      let finalWorkspace: string | null =
        explicitWorkspaceFlag ||
        envWorkspace ||
        (activeCtxCompatible ? resolveActiveWorkspaceId(undefined, { contextName: contextFlag }) ?? null : null)
      let remoteProjectsCount: number | null | undefined
      let remoteIdentity: Record<string, unknown> | null = null
      let verdict: 'passed' | 'failed' | 'not_applicable' = 'not_applicable'

      if (remote) {
        const explicitConsoleEnv: 'production' | 'sandbox' | undefined =
          explicitEnvFlag === 'production' || explicitEnvFlag === 'sandbox'
            ? explicitEnvFlag
            : undefined
        const conn = resolveConsoleConnection({
          flags: ctx.flags,
          env: process.env,
          ...(explicitConsoleEnv ? { consoleEnv: explicitConsoleEnv } : {}),
          allowMissing: true,
        })
        const probeEnv =
          conn.env === 'sandbox' ? 'sandbox' : preferredEnv === 'sandbox' ? 'sandbox' : 'production'
        const loginCmd = loginCommand(probeEnv)
        if (conn.baseUrl) {
          finalDashboardUrl = conn.baseUrl
        }
        if (conn.workspaceId && !finalWorkspace && (activeCtxCompatible || Boolean(explicitWorkspaceFlag || envWorkspace))) {
          finalWorkspace = conn.workspaceId
        }
        if (!conn.token || !conn.baseUrl) {
          credentialsPresent = Boolean(conn.token)
          authenticated = false
          sessionVerified = false
          sessionStatus = 'unauthenticated'
          reauthCommand = loginCmd
          const missingDesc = !conn.token
            ? `No bearer token found for ${probeEnv} environment.`
            : `No Console URL configured for ${probeEnv} environment.`
          sessionError = {
            code: AUTH_REQUIRED_CODE,
            http_status: null,
            message: missingDesc,
            hint: `Run \`${loginCmd}\` to authenticate.`,
          }
          notices.push(`${missingDesc} Run \`${loginCmd}\` to authenticate.`)
          verdict = 'failed'
        } else {
          credentialsPresent = true
          const probe = await probeWhoamiRemoteSession(
            conn.baseUrl,
            conn.token,
            probeEnv,
            finalWorkspace ?? undefined,
          )
          authenticated = probe.authenticated
          sessionVerified = probe.sessionVerified
          sessionStatus = probe.sessionStatus
          sessionError = probe.sessionError
          reauthCommand = probe.reauthCommand
          if (probe.remoteWorkspace) {
            finalWorkspace = probe.remoteWorkspace
          }
          if (probe.projectsCount !== undefined) {
            remoteProjectsCount = probe.projectsCount
          }
          if (probe.remoteIdentity) {
            remoteIdentity = probe.remoteIdentity
          }
          verdict = probe.authenticated ? 'passed' : 'failed'
          if (probe.notice) {
            notices.push(probe.notice)
          }
        }
      } else if (localCredentialsPresent) {
        notices.push(
          'Local credentials present but not remotely verified; pass --remote to probe live session validity.',
        )
      }

      return okResult(
        WHOAMI_SPEC.id,
        {
          authenticated,
          credentials_present: credentialsPresent,
          session_verified: sessionVerified,
          session_status: sessionStatus,
          verification_mode: remote ? 'remote' : 'local',
          session_error: sessionError,
          reauth_command: reauthCommand,
          auth_source: authSources.length > 0 ? authSources.join(',') : 'none',
          cloudflare_authenticated: hasCfToken,
          linked_app: ctx.project ?? null,
          active_context: activeCtxProfile?.name ?? null,
          active_workspace: finalWorkspace,
          dashboard_url: finalDashboardUrl,
          ...(remoteIdentity ? { user: remoteIdentity, identity: remoteIdentity } : {}),
          ...(remoteProjectsCount !== undefined ? { projects_count: remoteProjectsCount } : {}),
          credentials_file: activeProfile?.exists ? activeProfile.credentials_file : null,
          cloudflare_account_configured: hasCfAccount,
          active_env: resolvedActiveEnv,
          profiles: {
            production: prodInfo,
            sandbox: sandboxInfo,
          },
          project_bound: hasConfig || workerName !== null,
          project_dir: dir,
          worker_name: workerName,
        },
        { verdict, notices },
      )
    },
    { service: 'base', owner: 'builtin' },
  )
}
