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

import { DOCTOR_SPEC } from './specs.js'
import {
  cloneBuiltinSurface,
  evaluateDoctorNodeVersion,
  inspectCredentialsProfile,
  probeWhoamiRemoteSession,
} from './auth-helpers.js'

export function registerBaseDoctorCommand(registry: CommandRegistry): void {
  registry.register(
    DOCTOR_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        const needle = basename(dir).toLowerCase()
        const needleCompact = needle.replace(/[^a-z0-9]/g, '')
        const suggestions: Array<{ app_id: string; local_dir: string; exists: boolean }> = []
        try {
          const linkedApps = loadAppLinksState().apps ?? {}
          for (const [appId, entry] of Object.entries(linkedApps)) {
            const localDir = entry?.local_dir?.trim()
            if (!localDir) continue
            const idLower = appId.toLowerCase()
            const dirBase = basename(localDir).toLowerCase()
            const nameCompact = (entry?.name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
            const matched =
              needle.length > 0 &&
              (idLower === needle ||
                idLower.includes(needle) ||
                needle.includes(idLower) ||
                dirBase === needle ||
                dirBase.includes(needle) ||
                needle.includes(dirBase) ||
                (needleCompact.length > 0 &&
                  nameCompact.length > 0 &&
                  (nameCompact.includes(needleCompact) || needleCompact.includes(nameCompact))))
            if (matched) {
              suggestions.push({
                app_id: appId,
                local_dir: localDir,
                exists: existsSync(localDir),
              })
            }
          }
        } catch {
          // ignore apps.json read errors
        }
        suggestions.sort((a, b) => Number(b.exists) - Number(a.exists))
        const topSuggestions = suggestions.slice(0, 3)
        const suggestionText =
          topSuggestions.length > 0
            ? ` Similar registered project(s) in apps.json: ${topSuggestions.map((s) => `${s.app_id} -> ${s.local_dir}`).join(', ')}.`
            : ''
        throw new CliExecutionError({
          code: 'DIR_NOT_FOUND',
          category: 'args',
          reason: `Directory "${dir}" does not exist.${suggestionText}`,
          hint:
            topSuggestions.length > 0
              ? `Run with \`--dir ${topSuggestions[0]!.local_dir}\` or \`--project ${topSuggestions[0]!.app_id}\`.`
              : 'Pass an existing project directory via `--dir <path>` or a linked `--project <id>`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          details: {
            dir,
            suggestions: topSuggestions,
          },
        })
      }
      const remote = getBooleanFlag(ctx.flags, 'remote')
      const remoteSecrets = getBooleanFlag(ctx.flags, 'remote-secrets')
      const probeTelemetry = getBooleanFlag(ctx.flags, 'probe-telemetry')
      const siteUrl = getStringFlag(ctx.flags, 'site-url')
      const scopeRaw = getStringFlag(ctx.flags, 'scope') ?? 'all'
      const validScopes = new Set([
        'all',
        'toolchain',
        'sdk',
        'skills',
        'plugins',
        'contract',
        'telemetry',
      ])
      if (!validScopes.has(scopeRaw)) {
        throw new CliExecutionError({
          code: 'INVALID_SCOPE',
          category: 'args',
          reason: `Invalid --scope "${scopeRaw}". Expected one of: all, toolchain, sdk, skills, plugins, contract, telemetry.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const scope = scopeRaw as
        | 'all'
        | 'toolchain'
        | 'sdk'
        | 'skills'
        | 'plugins'
        | 'contract'
        | 'telemetry'
      const envRaw = getStringFlag(ctx.flags, 'env')
      if (envRaw !== undefined && envRaw !== 'production' && envRaw !== 'sandbox') {
        throw new CliExecutionError({
          code: 'INVALID_ENV',
          category: 'args',
          reason: `Invalid --env "${envRaw}". Expected one of: production, sandbox.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const targetEnv: 'production' | 'sandbox' = envRaw ?? 'production'
      const checks: Array<{
        name: string
        ok: boolean
        skipped?: boolean
        detail: string
        warnings?: SkillDoctorWarning[]
      }> = []
      const details: Record<string, unknown> = {}
      const notices: string[] = []
      let sdkCompatFields: Record<string, unknown> = {}
      let remoteExpiringSoon: ExpiringSoonCredential[] | undefined
      let remoteDashboardUrl: string | null = null

      const resolvedWrangler = resolveWranglerConfigPath(dir)
      const wranglerSubdir =
        resolvedWrangler && dirname(resolvedWrangler.absolute) !== resolve(dir)
          ? dirname(resolvedWrangler.absolute)
          : null
      const resolveProjectManifest = (relPath: string): string | null => {
        const rootAbs = resolve(dir, relPath)
        if (existsSync(rootAbs)) return relPath
        if (wranglerSubdir) {
          const subAbs = resolve(wranglerSubdir, relPath)
          if (existsSync(subAbs)) return relative(resolve(dir), subAbs).split('\\').join('/')
        }
        return null
      }
      const foundConfigRel = resolveProjectManifest('aisaas.config.ts')
      const foundProfileRel = resolveProjectManifest('.aisaas/profile.yaml')
      const foundLockRel = resolveProjectManifest('aisaas.lock')
      const hasConfig = Boolean(foundConfigRel)
      const hasProfile = Boolean(foundProfileRel)
      const hasLock = Boolean(foundLockRel)
      const isAisaasProjectDir =
        hasConfig || hasProfile || hasLock || Boolean(resolvedWrangler)
      const explicitProjectTarget = Boolean(
        getStringFlag(ctx.flags, 'dir') || getStringFlag(ctx.flags, 'project') || ctx.project,
      )
      const skipProjectChecks = !isAisaasProjectDir && !explicitProjectTarget
      const skippedProjectDetail =
        'Skipped (cwd is not an AISaaS project; pass --project <id> or --dir <path> to audit a project)'

      // 1. Toolchain & project file checks
      if (scope === 'all' || scope === 'toolchain') {
        const nodeVerCheck = evaluateDoctorNodeVersion(process.versions.node)
        checks.push({
          name: 'node_version',
          ok: nodeVerCheck.ok,
          detail: nodeVerCheck.detail,
        })

        let gitAvailable = false
        try {
          const gitRes = spawnSync('git', ['--version'], {
            stdio: ['ignore', 'pipe', 'ignore'],
            encoding: 'utf8',
          })
          gitAvailable = gitRes.status === 0 && (gitRes.stdout ?? '').trim().length > 0
        } catch {
          gitAvailable = false
        }
        checks.push({
          name: 'git',
          ok: gitAvailable,
          detail: gitAvailable ? 'git available' : 'git not found in PATH',
        })

        if (skipProjectChecks) {
          checks.push({
            name: 'aisaas_config',
            ok: true,
            skipped: true,
            detail: skippedProjectDetail,
          })
          checks.push({
            name: 'profile_yaml',
            ok: true,
            skipped: true,
            detail: skippedProjectDetail,
          })
          checks.push({
            name: 'lockfile',
            ok: true,
            skipped: true,
            detail: skippedProjectDetail,
          })
        } else {
          checks.push({
            name: 'aisaas_config',
            ok: hasConfig,
            detail: foundConfigRel
              ? `${foundConfigRel} found`
              : 'aisaas.config.ts not found in target directory',
          })
          checks.push({
            name: 'profile_yaml',
            ok: hasProfile,
            detail: foundProfileRel ? `${foundProfileRel} found` : '.aisaas/profile.yaml missing',
          })
          checks.push({
            name: 'lockfile',
            ok: hasLock,
            detail: foundLockRel ? `${foundLockRel} found` : 'aisaas.lock missing',
          })
        }

        const ancestorWranglerConfigs = findAncestorWranglerConfigs(dir)
        checks.push({
          name: 'wrangler_ancestor_config',
          ok: ancestorWranglerConfigs.length === 0,
          detail:
            ancestorWranglerConfigs.length === 0
              ? 'No stray wrangler config found in ancestor directories'
              : `Stray wrangler config(s) detected in ancestor directories: ${ancestorWranglerConfigs.join(', ')} (risk of Wrangler autoconfig mis-scan; remove stray file or pass explicit --config)`,
        })
        if (ancestorWranglerConfigs.length > 0) {
          notices.push(
            `Stray wrangler config(s) found in ancestor directories: ${ancestorWranglerConfigs.join(', ')}. Remove them or ensure --config is always passed explicitly.`,
          )
        }

        details.toolchain = {
          node_version: process.version,
          git_available: gitAvailable,
          project_detected: isAisaasProjectDir,
          aisaas_config: hasConfig,
          profile_yaml: hasProfile,
          lockfile: hasLock,
          wrangler_config: resolvedWrangler?.relative ?? null,
          ancestor_wrangler_configs: ancestorWranglerConfigs,
        }
      }

      // 2. Plugins check
      if (scope === 'all' || scope === 'plugins') {
        const explicitPluginsDir = getStringFlag(ctx.flags, 'plugins-dir')
        let statuses = ctx.pluginStatuses
        let checkRegistry = ctx.registry
        if (explicitPluginsDir) {
          const tempReg = cloneBuiltinSurface(ctx.registry)
          statuses = loadPluginsIntoRegistry(tempReg, dir, [resolve(ctx.cwd, explicitPluginsDir)])
          checkRegistry = tempReg
        }

        const verifiedStatuses = statuses.map((st) => {
          if (st.status === 'rejected') return st
          const missingReqs = st.requires.filter((reqId) => !checkRegistry.hasCommandId(reqId))
          if (missingReqs.length > 0) {
            return {
              ...st,
              status: 'rejected' as const,
              rejection_reason: `Missing required command(s): ${missingReqs.join(', ')}`,
              exit_code: EXIT_CODES.CONTRACT_CONFLICT,
            }
          }
          return st
        })

        const loadedPlugins = verifiedStatuses.filter((p) => p.status === 'loaded')
        const rejectedPlugins = verifiedStatuses.filter((p) => p.status === 'rejected')
        checks.push({
          name: 'plugins',
          ok: rejectedPlugins.length === 0,
          detail:
            rejectedPlugins.length === 0
              ? `${verifiedStatuses.length} plugin(s) healthy`
              : `${rejectedPlugins.length} plugin(s) rejected: ${rejectedPlugins
                  .map((r) => `${r.plugin_id} (${r.rejection_reason ?? 'rejected'})`)
                  .join('; ')}`,
        })
        if (scope === 'plugins') {
          for (const st of verifiedStatuses) {
            checks.push({
              name: `plugin:${st.plugin_id}`,
              ok: st.status === 'loaded',
              detail:
                st.status === 'loaded'
                  ? `service=${st.service}, version=${st.version}, cli_api=${st.cli_api}, commands=${st.command_count}`
                  : st.rejection_reason ?? 'rejected',
            })
          }
        }
        details.plugins = {
          verified: rejectedPlugins.length === 0,
          cli_api: CLI_API_VERSION,
          total: verifiedStatuses.length,
          loaded: loadedPlugins,
          rejected: rejectedPlugins,
        }
      }

      // 3. SDK dual-line compliance check
      if (scope === 'all' || scope === 'sdk') {
        let sdkInspect = inspectProjectSdkVersions(dir)

        if (remote) {
          const conn = resolveConsoleConnection({
            flags: ctx.flags,
            targetEnv,
            requireUrl: false,
            requireToken: false,
          })
          const baseUrl = conn.baseUrl
          const token = conn.token
          remoteDashboardUrl = baseUrl || null

          if (!baseUrl) {
            checks.push({
              name: 'dashboard_connectivity',
              ok: false,
              detail: `AUTH_REQUIRED: AISaaS Console URL not configured for env "${targetEnv}" (run \`aisaaskit login --env ${targetEnv}\` or set AISAAS_CONSOLE_URL)`,
            })
          } else {
            const healthUrl = `${baseUrl}/health`
            try {
              await consoleFetchJson(conn, '/health', {
                method: 'GET',
                requireToken: false,
                maxRetries: 0,
                timeoutMs: 5000,
              })
              checks.push({
                name: 'dashboard_connectivity',
                ok: true,
                detail: `AISaaS Console reachable (HTTP 200, ${healthUrl})`,
              })
            } catch (err) {
              if (err instanceof ConsoleHttpError) {
                checks.push({
                  name: 'dashboard_connectivity',
                  ok: false,
                  detail: `AISaaS Console health check failed (HTTP ${err.status}, ${healthUrl})`,
                })
              } else if (
                err instanceof CliExecutionError &&
                typeof err.details?.status === 'number'
              ) {
                checks.push({
                  name: 'dashboard_connectivity',
                  ok: false,
                  detail: `AISaaS Console health check failed (HTTP ${err.details.status}, ${healthUrl})`,
                })
              } else {
                checks.push({
                  name: 'dashboard_connectivity',
                  ok: false,
                  detail: `AISaaS Console unreachable (${healthUrl}): ${err instanceof Error ? err.message : String(err)}`,
                })
              }
            }

            const remotePolicy = await fetchRemoteSdkPolicy({
              baseUrl,
              token,
              env: targetEnv,
              timeoutMs: Math.max(50, Number(process.env.AISAAS_SDK_POLICY_TIMEOUT_MS) || 5000),
            })
            if (remotePolicy.ok) {
              sdkInspect = inspectProjectSdkVersions(dir, {
                policyOverride: remotePolicy.policy,
                policySource: 'dashboard',
              })
            } else {
              notices.push(
                `Live SDK policy unavailable (${remotePolicy.error}); evaluated against local policy (${sdkInspect.policy_source}).`,
              )
            }

            // Best-effort remote Vault credential expiry audit (<=14d); strictly skipped when offline (--remote=false)
            if (token && scope === 'all') {
              try {
                const credRes = await consoleFetchJson<{ credentials?: unknown[] }>(
                  conn,
                  controlApiPath('/credentials'),
                  {
                    method: 'GET',
                    maxRetries: 0,
                    timeoutMs: 4000,
                  },
                )
                if (Array.isArray(credRes?.credentials)) {
                  const expiringSoon = extractExpiringSoonCredentials(credRes.credentials)
                  remoteExpiringSoon = expiringSoon
                  checks.push({
                    name: 'credentials_expiring_soon',
                    ok: true,
                    detail:
                      expiringSoon.length === 0
                        ? `No Console Vault credentials expiring within ${CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS} days`
                        : `Warning: ${expiringSoon.length} Console Vault credential(s) expiring within ${CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS} days: ${expiringSoon.map((c) => `${c.cred_key} (${c.expired ? 'expired' : `${c.days_remaining}d left`})`).join(', ')}`,
                  })
                  if (expiringSoon.length > 0) {
                    notices.push(
                      `Console Vault credentials expiring within ${CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS} days: ${expiringSoon.map((c) => `${c.cred_key} (${c.expires_at.slice(0, 10)})`).join(', ')}. Rotate via \`aisaaskit console cred set --key <key> --value <secret> --expires-at <YYYY-MM-DD>\`.`,
                    )
                  }
                  details.credentials = {
                    total: credRes.credentials.length,
                    expiring_soon_count: expiringSoon.length,
                    expiring_soon: expiringSoon,
                  }
                }
              } catch {
                // Gracefully degrade when Console endpoint is unavailable or token lacks vault read scope
              }
            }
          }
        }

        const policySourceNote =
          sdkInspect.policy_source === 'builtin_default'
            ? remote
              ? 'Live AISaaS Console policy unavailable; evaluated against builtin_default.'
              : 'Using builtin_default policy; pass --remote [--env sandbox|production] to verify against live AISaaS Console policy.'
            : `Evaluated against ${sdkInspect.policy_source} policy (${targetEnv}).`
        const policyLabel =
          sdkInspect.policy_source === 'builtin_default' && !remote
            ? 'policy=builtin_default; pass --remote to check live AISaaS Console policy'
            : sdkInspect.policy_source === 'dashboard'
              ? `policy=dashboard, env=${targetEnv}`
              : `policy=${sdkInspect.policy_source}`
        if (skipProjectChecks) {
          checks.push({
            name: 'sdk_version_policy',
            ok: true,
            skipped: true,
            detail: skippedProjectDetail,
          })
        } else {
          checks.push({
            name: 'sdk_version_policy',
            ok: sdkInspect.report.passed,
            detail:
              sdkInspect.report.status === 'up_to_date'
                ? `SDK compliant (cli=${CLI_VERSION}, ${policyLabel})`
                : sdkInspect.report.status === 'warn_recommended'
                  ? `Below recommended line (${policyLabel}): ${sdkInspect.report.warnings.join('; ')}`
                  : `Blocked by min_required line (${policyLabel}): ${sdkInspect.report.violations.join('; ')}`,
          })
          notices.push(...sdkInspect.report.warnings)
        }

        details.sdk = {
          sdk_policy_source: sdkInspect.policy_source,
          policy_note: policySourceNote,
          sdk_version_status: sdkInspect.report.status,
          sdk_version_policy: sdkInspect.report,
          ...(remote
            ? {
                remote: true,
                dashboard_url: remoteDashboardUrl,
                policy_source: sdkInspect.policy_source,
              }
            : {}),
        }
        sdkCompatFields = {
          sdk_policy_source: sdkInspect.policy_source,
          policy_note: policySourceNote,
          sdk_version_status: sdkInspect.report.status,
          sdk_version_policy: sdkInspect.report,
          ...(remote
            ? {
                remote: true,
                dashboard_url: remoteDashboardUrl,
                policy_source: sdkInspect.policy_source,
              }
            : {}),
        }
      }

      // 4. Skills check
      if (scope === 'all' || scope === 'skills') {
        const skillAudit = await runSkillDoctorAudit(ctx)
        const skillWarnings = Array.isArray(skillAudit.details.warnings)
          ? (skillAudit.details.warnings as SkillDoctorWarning[])
          : []
        if (scope === 'skills' && Array.isArray(skillAudit.details.checks)) {
          for (const sc of skillAudit.details.checks as Array<{
            name: string
            ok: boolean
            detail: string
          }>) {
            checks.push(sc)
          }
        } else {
          checks.push({
            name: 'skills',
            ok: skillAudit.healthy,
            detail: skillAudit.summary,
            warnings: skillWarnings,
          })
        }
        details.skills = skillAudit.details
      }

      // 5. CLI contract & template self-audit check
      if (scope === 'all' || scope === 'contract') {
        const contractAudit = runCliContractSelfAudit(ctx)
        if (scope === 'contract') {
          for (const cc of contractAudit.checks) {
            checks.push({
              name: cc.id,
              ok: cc.passed,
              detail: cc.message,
            })
          }
        } else {
          checks.push({
            name: 'contract',
            ok: contractAudit.healthy,
            detail: contractAudit.summary,
          })
        }
        details.contract = contractAudit.details
      }

      // 6. 1P telemetry forwarding readiness & optional live probe
      const enforceTelemetryStrict =
        scope === 'telemetry' || remoteSecrets || probeTelemetry
      if (scope === 'all' || scope === 'telemetry' || remoteSecrets || probeTelemetry) {
        if (skipProjectChecks && !probeTelemetry && scope !== 'telemetry') {
          checks.push({
            name: 'telemetry_readiness',
            ok: true,
            skipped: true,
            detail: skippedProjectDetail,
          })
        } else {
          let telemetryInspect: ReturnType<typeof inspectProjectTelemetryReadiness>
          if (remoteSecrets) {
            telemetryInspect = inspectProjectTelemetryReadiness(dir, targetEnv, {
              remoteSecrets: true,
            })
          } else {
            telemetryInspect = inspectProjectTelemetryReadiness(dir, targetEnv, {
              remoteSecrets: false,
            })
            const isLoopbackMockConsole = Boolean(
              remoteDashboardUrl &&
                /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(remoteDashboardUrl),
            )
            const shouldAttemptRemoteSecrets =
              remote &&
              telemetryInspect.wrangler_found &&
              telemetryInspect.readiness.required &&
              !telemetryInspect.readiness.ready &&
              (!isLoopbackMockConsole || Boolean(process.env.AISAAS_WRANGLER_BIN?.trim()))
            if (shouldAttemptRemoteSecrets) {
              try {
                telemetryInspect = inspectProjectTelemetryReadiness(dir, targetEnv, {
                  remoteSecrets: true,
                })
              } catch (err) {
                notices.push(
                  `Remote Worker secrets check unavailable (${err instanceof Error ? err.message : String(err)}); evaluated 1P telemetry readiness locally.`,
                )
              }
            }
          }
          const { readiness } = telemetryInspect
          if (!readiness.required) {
            checks.push({
              name: 'telemetry_readiness',
              ok: true,
              detail: telemetryInspect.wrangler_found
                ? `No 1P telemetry forwarding contract detected for ${targetEnv}.`
                : `No wrangler config detected for ${targetEnv}; 1P telemetry check not applicable.`,
            })
          } else if (readiness.ready) {
            const urlMode = readiness.dashboard_service_binding
              ? 'DASHBOARD service binding'
              : readiness.dashboard_url_keys_found.join(', ')
            checks.push({
              name: 'telemetry_readiness',
              ok: true,
              detail: `1P telemetry forwarding ready for ${targetEnv} (${urlMode}; token=${readiness.dashboard_token_keys_found.join(', ')})`,
            })
          } else {
            const missingLabel = readiness.missing.join(', ')
            const missingDetail =
              `1P telemetry forwarding incomplete for ${targetEnv}: missing ${missingLabel}. ` +
              (readiness.remediation.join(' ') ||
                `Run \`aisaaskit project env check --env ${targetEnv} --remote-secrets --json\` to verify Worker vars/secrets.`)
            if (enforceTelemetryStrict) {
              checks.push({
                name: 'telemetry_readiness',
                ok: false,
                detail: missingDetail,
              })
            } else {
              checks.push({
                name: 'telemetry_readiness',
                ok: true,
                detail: `Warning (unverified locally): ${missingDetail}`,
              })
              if (!readiness.dashboard_url_configured) {
                notices.push(
                  `1P telemetry readiness warning (${targetEnv}): missing ${missingLabel}. Verify with \`aisaaskit doctor --scope telemetry --env ${targetEnv} --remote-secrets --json\` or \`--probe-telemetry\`.`,
                )
              }
            }
          }

          let probeResult: Awaited<ReturnType<typeof probeProjectTelemetry>> | undefined
          if (probeTelemetry) {
            probeResult = await probeProjectTelemetry(dir, targetEnv, {
              projectId: getStringFlag(ctx.flags, 'project') ?? ctx.project,
              siteUrl,
              flags: ctx.flags,
            })
            checks.push({
              name: 'telemetry_probe',
              ok: probeResult.ok,
              detail: probeResult.ok
                ? `1P telemetry probe verified (${probeResult.collect_endpoint} -> HTTP ${probeResult.collect_status}; Console QA events delta=+${probeResult.console_qa_events_delta ?? 'verified'})`
                : probeResult.error ?? '1P telemetry probe failed.',
            })
          }

          details.telemetry = {
            ...telemetryInspect,
            ...(probeResult ? { probe: probeResult } : {}),
          }
        }
      }

      const healthy = checks.every((c) => c.ok)
      const payload = {
        healthy,
        project_detected: isAisaasProjectDir,
        scope,
        cli_version: CLI_VERSION,
        cli_api: CLI_API_VERSION,
        dir,
        ...(ctx.project ? { project: ctx.project, app: ctx.project } : {}),
        env: targetEnv,
        ...sdkCompatFields,
        ...(remoteExpiringSoon !== undefined
          ? {
              expiring_soon: remoteExpiringSoon,
              expiring_soon_count: remoteExpiringSoon.length,
            }
          : {}),
        ...(scope === 'skills' && details.skills && typeof details.skills === 'object'
          ? (details.skills as Record<string, unknown>)
          : {}),
        ...(scope === 'plugins' && details.plugins && typeof details.plugins === 'object'
          ? (details.plugins as Record<string, unknown>)
          : {}),
        checks,
        details,
      }
      if (!healthy && scope === 'plugins') {
        throw new CliExecutionError({
          code: 'PLUGIN_CONTRACT_CONFLICT',
          category: 'contract',
          reason: 'One or more CLI plugins failed contract verification.',
          exitCode: EXIT_CODES.CONTRACT_CONFLICT,
          data: payload,
          verdict: 'failed',
        })
      }
      if (
        !healthy &&
        (scope === 'skills' || scope === 'contract' || scope === 'sdk' || scope === 'telemetry')
      ) {
        throw new CliExecutionError({
          code:
            scope === 'skills'
              ? 'SKILL_DOCTOR_FAILED'
              : scope === 'sdk'
                ? 'SDK_POLICY_DOCTOR_FAILED'
                : scope === 'telemetry'
                  ? 'TELEMETRY_DOCTOR_FAILED'
                  : 'CONTRACT_AUDIT_FAILED',
          category: 'gate',
          reason: `Doctor ${scope} audit failed.`,
          exitCode: EXIT_CODES.GATE_FAILED,
          data: payload,
          verdict: 'failed',
        })
      }
      if (!healthy && scope === 'all') {
        const pluginsFailed = checks.some((c) => c.name === 'plugins' && !c.ok)
        if (pluginsFailed) {
          throw new CliExecutionError({
            code: 'PLUGIN_CONTRACT_CONFLICT',
            category: 'contract',
            reason: 'One or more CLI plugins failed contract verification.',
            exitCode: EXIT_CODES.CONTRACT_CONFLICT,
            data: payload,
            verdict: 'failed',
          })
        }
        const hardGateFailed = checks.some(
          (c) =>
            !c.ok &&
            (c.name === 'skills' ||
              c.name === 'contract' ||
              c.name === 'sdk_version_policy' ||
              c.name === 'telemetry_probe' ||
              (enforceTelemetryStrict && c.name === 'telemetry_readiness')),
        )
        if (hardGateFailed) {
          throw new CliExecutionError({
            code: 'DOCTOR_AUDIT_FAILED',
            category: 'gate',
            reason: 'Doctor audit failed one or more required checks.',
            exitCode: EXIT_CODES.GATE_FAILED,
            data: payload,
            verdict: 'failed',
          })
        }
      }
      return okResult(DOCTOR_SPEC.id, payload, {
        verdict: healthy ? 'passed' : 'failed',
        notices,
      })
    },
    { service: 'base', owner: 'builtin' },
  )
}
