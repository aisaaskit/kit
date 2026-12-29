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
  CONFIG_SPEC,
  SCHEMA_SPEC,
  UPDATE_SPEC,
  VERSION_SPEC,
} from './specs.js'
import {
  getConfigFilePath,
  isSensitiveConfigKey,
  readUserConfig,
  writeUserConfig,
} from './auth-helpers.js'
import { registerBaseAuthCommands } from './register-auth.js'
import { registerBaseDoctorCommand } from './register-doctor.js'

export { buildBrowserOpenCommand, cloneBuiltinSurface, evaluateDoctorNodeVersion } from './auth-helpers.js'

export function registerBaseService(registry: CommandRegistry): void {
  registry.registerService('base', 'builtin')
  registry.registerService('schema', 'builtin')
  registerBaseAuthCommands(registry)
  registerBaseDoctorCommand(registry)

  registry.register(
    VERSION_SPEC,
    (ctx) => {
      const capability = ctx.registry.getCapabilitySummary(ctx.entryFilePath)
      return okResult(VERSION_SPEC.id, {
        cli_version: CLI_VERSION,
        cli_api: CLI_API_VERSION,
        cli_entry_path: capability.cli_entry_path,
        builtin_command_count: capability.builtin_command_count,
        plugin_command_count: capability.plugin_command_count,
        total_command_count: capability.total_command_count,
        capability_digest: capability.capability_digest,
        node_version: process.version,
        schema_version: 1,
      })
    },
    { service: 'base', owner: 'builtin' },
  )

  registry.register(
    CONFIG_SPEC,
    (ctx) => {
      const actionFlag = getStringFlag(ctx.flags, 'action')
      const posAction =
        !actionFlag &&
        ctx.positionals[0] &&
        ['get', 'set', 'list'].includes(ctx.positionals[0])
          ? ctx.positionals[0]
          : undefined
      const action = actionFlag ?? posAction ?? 'list'
      const posOffset = posAction ? 1 : 0

      if (action !== 'get' && action !== 'set' && action !== 'list') {
        throw new CliExecutionError({
          code: 'INVALID_CONFIG_ACTION',
          category: 'args',
          reason: `Invalid --action "${action}". Expected one of: get, set, list.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const configPath = getConfigFilePath()
      const current = readUserConfig(configPath)

      if (action === 'list') {
        const maskedEntries: Record<string, { value: string; masked: boolean }> = {}
        const maskedConfig: Record<string, string> = {}
        for (const k of Object.keys(current).sort()) {
          const sensitive = isSensitiveConfigKey(k)
          const outVal = sensitive ? '***REDACTED***' : current[k]
          maskedConfig[k] = outVal
          maskedEntries[k] = { value: outVal, masked: sensitive }
        }
        return okResult(CONFIG_SPEC.id, {
          action: 'list',
          config_file: configPath,
          exists: existsSync(configPath),
          count: Object.keys(maskedConfig).length,
          config: maskedConfig,
          entries: maskedEntries,
        })
      }

      const key = getStringFlag(ctx.flags, 'key') ?? ctx.positionals[posOffset]
      if (!key || key.trim().length === 0 || /[\r\n]/.test(key)) {
        throw new CliExecutionError({
          code: 'MISSING_CONFIG_KEY',
          category: 'args',
          reason: `config --action ${action} requires a non-empty --key <key>.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const trimmedKey = key.trim()
      const sensitive = isSensitiveConfigKey(trimmedKey)

      if (action === 'get') {
        const found = Object.prototype.hasOwnProperty.call(current, trimmedKey)
        const rawVal = found ? current[trimmedKey] : null
        return okResult(CONFIG_SPEC.id, {
          action: 'get',
          config_file: configPath,
          key: trimmedKey,
          found,
          value: rawVal === null ? null : sensitive ? '***REDACTED***' : rawVal,
          masked: found && sensitive,
        })
      }

      // action === 'set'
      const value = getStringFlag(ctx.flags, 'value') ?? ctx.positionals[posOffset + 1]
      if (value === undefined) {
        throw new CliExecutionError({
          code: 'MISSING_CONFIG_VALUE',
          category: 'args',
          reason: 'config --action set requires --value <value>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (/[\r\n]/.test(value)) {
        throw new CliExecutionError({
          code: 'INVALID_CONFIG_VALUE',
          category: 'args',
          reason: 'Config value must not contain newline characters.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      if (!ctx.dryRun) {
        const next: Record<string, string> = { ...current, [trimmedKey]: value }
        writeUserConfig(configPath, next)
      }

      return okResult(
        CONFIG_SPEC.id,
        {
          action: 'set',
          config_file: configPath,
          key: trimmedKey,
          value: sensitive ? '***REDACTED***' : value,
          masked: sensitive,
          file_mode: '0600',
          dry_run: ctx.dryRun,
          updated: !ctx.dryRun,
        },
        { verdict: 'passed' },
      )
    },
    { service: 'base', owner: 'builtin' },
  )

  registry.register(
    UPDATE_SPEC,
    async (ctx) => {
      const apply = getBooleanFlag(ctx.flags, 'apply')
      const dirFlag = getStringFlag(ctx.flags, 'dir')
      const repoDir = dirFlag ? resolve(ctx.cwd, dirFlag) : resolveMonorepoRoot()

      const runGit = (args: string[]): string | null => {
        const res = spawnSync('git', args, {
          cwd: repoDir,
          stdio: ['ignore', 'pipe', 'ignore'],
          encoding: 'utf8',
        })
        if (res.error || res.status !== 0) return null
        return (res.stdout ?? '').trim()
      }

      const isGitRepo = existsSync(repoDir) && runGit(['rev-parse', '--is-inside-work-tree']) === 'true'
      const branch = isGitRepo ? runGit(['rev-parse', '--abbrev-ref', 'HEAD']) : null
      const commitSha = isGitRepo ? runGit(['rev-parse', '--short', 'HEAD']) : null
      const porcelain = isGitRepo ? (runGit(['status', '--porcelain']) ?? '') : ''
      const dirtyFiles = porcelain
        ? porcelain.split(/\r?\n/).filter((l) => l.trim().length > 0)
        : []
      const cleanTree = isGitRepo ? dirtyFiles.length === 0 : null

      let aheadCount: number | null = null
      let behindCount: number | null = null
      if (isGitRepo) {
        const lr = runGit(['rev-list', '--left-right', '--count', 'HEAD...@{u}'])
        if (lr) {
          const parts = lr.split(/\s+/)
          if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
            aheadCount = Number(parts[0])
            behindCount = Number(parts[1])
          }
        }
      }

      const refreshedPolicy =
        process.env.AISAAS_NO_UPDATE_CHECK === '1'
          ? null
          : await refreshGlobalCliPolicy({ timeoutMs: 2_500 })
      const policyEval = evaluateGlobalCliPolicy()
      const latestVersion = refreshedPolicy?.cli.latest ?? policyEval.latest
      const recommendedVersion = refreshedPolicy?.cli.recommended ?? policyEval.recommended
      const minRequiredVersion = refreshedPolicy?.cli.min_required ?? policyEval.min_required
      const blockedVersions = refreshedPolicy?.cli.blocked_versions ?? policyEval.blocked_versions
      const updateAvailable = Boolean(
        (recommendedVersion &&
          parseSemver(recommendedVersion) &&
          parseSemver(CLI_VERSION) &&
          compareSemver(recommendedVersion, CLI_VERSION) > 0) ||
          (latestVersion &&
            parseSemver(latestVersion) &&
            parseSemver(CLI_VERSION) &&
            compareSemver(latestVersion, CLI_VERSION) > 0) ||
          policyEval.status === 'blocked_min_required',
      )

      const npmTargetSpec =
        updateAvailable && (recommendedVersion || latestVersion)
          ? `aisaaskit@${recommendedVersion ?? latestVersion}`
          : 'aisaaskit@latest'
      const homeFlag = getStringFlag(ctx.flags, 'home')
      const forceSkills = getBooleanFlag(ctx.flags, 'force-skills')
      const syncSkillsEnabled =
        getBooleanFlag(ctx.flags, 'no-sync-skills') || getBooleanFlag(ctx.flags, 'no-skills')
          ? false
          : ctx.flags['sync-skills'] !== undefined
            ? getBooleanFlag(ctx.flags, 'sync-skills')
            : true
      const syncSkillsCmd = forceSkills
        ? 'aisaaskit skill install --global --agent all --force'
        : 'aisaaskit skill install --global --agent all --skip-conflicting'
      const capability = ctx.registry.getCapabilitySummary(ctx.entryFilePath)
      const dualPackageDrift = inspectGlobalDualPackageDrift()

      const plan: string[] = isGitRepo
        ? [
            `cd ${repoDir}`,
            'git pull --ff-only',
            'pnpm install --prefer-offline',
            'pnpm --filter @aisaaskit/core build && pnpm --filter @aisaaskit/contracts build && pnpm --filter @aisaaskit/cli build',
            ...(syncSkillsEnabled ? [syncSkillsCmd] : []),
          ]
        : [
            ...(dualPackageDrift.detected && dualPackageDrift.can_auto_clean
              ? ['npm uninstall -g @aisaaskit/cli']
              : []),
            `npm i -g ${npmTargetSpec} --prefer-online`,
            ...(syncSkillsEnabled ? [syncSkillsCmd] : []),
          ]

      const notices: string[] = []
      if (policyEval.notice) {
        notices.push(policyEval.notice)
      }
      if (dualPackageDrift.detected && dualPackageDrift.reason) {
        notices.push(
          `${dualPackageDrift.reason}${dualPackageDrift.remediation ? ` ${dualPackageDrift.remediation}` : ''}`,
        )
      }

      if (!apply || ctx.dryRun) {
        return okResult(
          UPDATE_SPEC.id,
          {
            current_version: CLI_VERSION,
            latest_version: latestVersion,
            recommended_version: recommendedVersion,
            min_required_version: minRequiredVersion,
            blocked_versions: blockedVersions,
            compliance_status: policyEval.status,
            policy_source: policyEval.source,
            update_available: updateAvailable,
            cli_api: CLI_API_VERSION,
            cli_entry_path: capability.cli_entry_path,
            capability_digest: capability.capability_digest,
            builtin_command_count: capability.builtin_command_count,
            total_command_count: capability.total_command_count,
            node_version: process.version,
            install_kind: isGitRepo ? 'git_checkout' : 'package',
            repo_dir: repoDir,
            branch,
            commit_sha: commitSha,
            clean_tree: cleanTree,
            dirty_files_count: dirtyFiles.length,
            ahead_count: aheadCount,
            behind_count: behindCount,
            apply_requested: apply,
            dry_run: ctx.dryRun,
            applied: false,
            sync_skills_enabled: syncSkillsEnabled,
            force_skills: forceSkills,
            dual_package_drift: dualPackageDrift,
            plan,
          },
          { notices },
        )
      }

      const runGlobalSkillsSync = async (mode: 'package' | 'git_checkout'): Promise<{
        attempted: boolean
        skipped: boolean
        ok: boolean
        force: boolean
        installed_count: number
        unchanged_count: number
        skipped_conflicts_count: number
        skipped_conflicts: unknown[]
        pruned_legacy_count: number
        error: string | null
        command: string
      }> => {
        if (!syncSkillsEnabled) {
          return {
            attempted: false,
            skipped: true,
            ok: true,
            force: forceSkills,
            installed_count: 0,
            unchanged_count: 0,
            skipped_conflicts_count: 0,
            skipped_conflicts: [],
            pruned_legacy_count: 0,
            error: null,
            command: syncSkillsCmd,
          }
        }

        if (mode === 'package') {
          const cliBin = process.platform === 'win32' ? 'aisaaskit.cmd' : 'aisaaskit'
          const args = [
            'skill',
            'install',
            '--global',
            '--agent',
            'all',
            forceSkills ? '--force' : '--skip-conflicting',
            '--json',
            ...(homeFlag ? ['--home', homeFlag] : []),
          ]
          try {
            const syncRes = spawnSync(cliBin, args, {
              cwd: ctx.cwd,
              env: { ...process.env, AISAAS_NO_UPDATE_CHECK: '1' },
              stdio: ['ignore', 'pipe', 'pipe'],
              encoding: 'utf8',
              timeout: 30_000,
            })
            if (syncRes.error || syncRes.status !== 0) {
              const errMsg =
                syncRes.error?.message ??
                syncRes.stderr?.trim() ??
                syncRes.stdout?.trim() ??
                `exit ${syncRes.status}`
              return {
                attempted: true,
                skipped: false,
                ok: false,
                force: forceSkills,
                installed_count: 0,
                unchanged_count: 0,
                skipped_conflicts_count: 0,
                skipped_conflicts: [],
                pruned_legacy_count: 0,
                error: errMsg.slice(0, 240),
                command: syncSkillsCmd,
              }
            }
            const parsed = JSON.parse(syncRes.stdout || '{}') as {
              data?: {
                installed_count?: number
                unchanged_count?: number
                skipped_conflicts_count?: number
                skipped_conflicts?: unknown[]
                pruned_legacy_count?: number
              }
            }
            return {
              attempted: true,
              skipped: false,
              ok: true,
              force: forceSkills,
              installed_count: Number(parsed?.data?.installed_count ?? 0),
              unchanged_count: Number(parsed?.data?.unchanged_count ?? 0),
              skipped_conflicts_count: Number(parsed?.data?.skipped_conflicts_count ?? 0),
              skipped_conflicts: Array.isArray(parsed?.data?.skipped_conflicts)
                ? parsed.data.skipped_conflicts
                : [],
              pruned_legacy_count: Number(parsed?.data?.pruned_legacy_count ?? 0),
              error: null,
              command: syncSkillsCmd,
            }
          } catch (err) {
            return {
              attempted: true,
              skipped: false,
              ok: false,
              force: forceSkills,
              installed_count: 0,
              unchanged_count: 0,
              skipped_conflicts_count: 0,
              skipped_conflicts: [],
              pruned_legacy_count: 0,
              error: err instanceof Error ? err.message : String(err),
              command: syncSkillsCmd,
            }
          }
        }

        const skillInstallCmd = ctx.registry.getById('skill.install')
        if (!skillInstallCmd) {
          return {
            attempted: true,
            skipped: false,
            ok: false,
            force: forceSkills,
            installed_count: 0,
            unchanged_count: 0,
            skipped_conflicts_count: 0,
            skipped_conflicts: [],
            pruned_legacy_count: 0,
            error: 'skill.install command is not registered.',
            command: syncSkillsCmd,
          }
        }
        try {
          const repoSkillsDir = join(repoDir, 'skills')
          const syncFlags: Record<string, string | boolean | string[]> = {
            global: true,
            agent: 'all',
            ...(forceSkills ? { force: true } : { 'skip-conflicting': true }),
            ...(homeFlag ? { home: homeFlag } : {}),
            ...(existsSync(repoSkillsDir) ? { source: repoSkillsDir } : {}),
          }
          const res = await skillInstallCmd.handler({
            ...ctx,
            positionals: [],
            flags: syncFlags,
            dryRun: false,
          })
          const d = (res.envelope?.data ?? {}) as {
            installed_count?: number
            unchanged_count?: number
            skipped_conflicts_count?: number
            skipped_conflicts?: unknown[]
            pruned_legacy_count?: number
          }
          return {
            attempted: true,
            skipped: false,
            ok: true,
            force: forceSkills,
            installed_count: Number(d.installed_count ?? 0),
            unchanged_count: Number(d.unchanged_count ?? 0),
            skipped_conflicts_count: Number(d.skipped_conflicts_count ?? 0),
            skipped_conflicts: Array.isArray(d.skipped_conflicts) ? d.skipped_conflicts : [],
            pruned_legacy_count: Number(d.pruned_legacy_count ?? 0),
            error: null,
            command: syncSkillsCmd,
          }
        } catch (err) {
          return {
            attempted: true,
            skipped: false,
            ok: false,
            force: forceSkills,
            installed_count: 0,
            unchanged_count: 0,
            skipped_conflicts_count: 0,
            skipped_conflicts: [],
            pruned_legacy_count: 0,
            error: err instanceof Error ? err.message : String(err),
            command: syncSkillsCmd,
          }
        }
      }

      if (!isGitRepo) {
        if (dirFlag) {
          throw new CliExecutionError({
            code: 'NOT_GIT_CHECKOUT',
            category: 'capability',
            reason: `Directory "${repoDir}" is not a git checkout; cannot run git pull self-update.`,
            exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
            hint: 'Upgrade via npm: npm i -g aisaaskit@latest',
          })
        }

        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
        const applyNotices: string[] = []
        if (dualPackageDrift.detected && dualPackageDrift.can_auto_clean) {
          const cleanRes = spawnSync(npmBin, ['uninstall', '-g', '@aisaaskit/cli'], {
            cwd: ctx.cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            encoding: 'utf8',
            timeout: 60_000,
          })
          if (!cleanRes.error && cleanRes.status === 0) {
            dualPackageDrift.cleaned = true
            applyNotices.push(
              `Removed duplicate global @aisaaskit/cli@${dualPackageDrift.cli_package_version} to prevent dual-package drift.`,
            )
          } else {
            applyNotices.push(
              `Could not auto-remove stale global @aisaaskit/cli@${dualPackageDrift.cli_package_version}; run \`npm uninstall -g @aisaaskit/cli\` manually.`,
            )
          }
        } else if (dualPackageDrift.detected && dualPackageDrift.reason) {
          applyNotices.push(
            `${dualPackageDrift.reason}${dualPackageDrift.remediation ? ` ${dualPackageDrift.remediation}` : ''}`,
          )
        }

        const installRes = spawnSync(npmBin, ['i', '-g', npmTargetSpec, '--prefer-online'], {
          cwd: ctx.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: 120_000,
        })
        if (installRes.error || installRes.status !== 0) {
          const detail =
            installRes.error?.message ??
            installRes.stderr ??
            installRes.stdout ??
            `exit ${installRes.status}`
          throw new CliExecutionError({
            code: 'UPGRADE_NPM_FAILED',
            category: 'execution',
            reason: `npm i -g ${npmTargetSpec} --prefer-online failed: ${String(detail).trim().slice(0, 240)}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            retryable: true,
            hint: `Retry manually with \`npm i -g ${npmTargetSpec} --prefer-online\`.`,
          })
        }

        // Verify post-install CLI version so we never report false success when npm latest lags policy
        const cliBin = process.platform === 'win32' ? 'aisaaskit.cmd' : 'aisaaskit'
        let installedVersion: string | null = null
        try {
          const verRes = spawnSync(cliBin, ['version', '--json'], {
            cwd: ctx.cwd,
            env: { ...process.env, AISAAS_NO_UPDATE_CHECK: '1' },
            stdio: ['ignore', 'pipe', 'ignore'],
            encoding: 'utf8',
            timeout: 5_000,
          })
          if (!verRes.error && verRes.status === 0 && verRes.stdout) {
            const parsedVer = JSON.parse(verRes.stdout) as { data?: { cli_version?: unknown } }
            if (typeof parsedVer?.data?.cli_version === 'string') {
              installedVersion = parsedVer.data.cli_version.trim()
            }
          }
        } catch {
          // ignore verification failure; leave installedVersion null
        }

        const effectiveInstalled = installedVersion ?? CLI_VERSION
        const targetVersion = recommendedVersion ?? latestVersion
        const upgraded =
          Boolean(installedVersion && parseSemver(installedVersion) && parseSemver(CLI_VERSION)) &&
          compareSemver(installedVersion!, CLI_VERSION) > 0
        const stillBehindPolicy = Boolean(
          targetVersion &&
            parseSemver(targetVersion) &&
            parseSemver(effectiveInstalled) &&
            compareSemver(effectiveInstalled, targetVersion) < 0,
        )

        if (upgraded && !stillBehindPolicy) {
          applyNotices.push(`Upgraded AISaaS CLI: ${CLI_VERSION} → ${installedVersion}.`)
        } else if (stillBehindPolicy && targetVersion) {
          applyNotices.push(
            `Installed version is still ${effectiveInstalled} (policy target: ${targetVersion}). The new release may still be propagating on npm; retry in a few minutes.`,
          )
        }

        const skillsSync = await runGlobalSkillsSync('package')
        if (skillsSync.attempted && skillsSync.ok) {
          applyNotices.push(
            `Synced global agent skills (${skillsSync.installed_count} updated, ${skillsSync.unchanged_count} up-to-date, ${skillsSync.skipped_conflicts_count} local edits preserved, ${skillsSync.pruned_legacy_count} legacy pruned).`,
          )
        } else if (skillsSync.attempted && !skillsSync.ok) {
          applyNotices.push(
            `Global skill sync failed (${skillsSync.error ?? 'unknown error'}). Run \`${syncSkillsCmd}\` manually.`,
          )
        }

        return okResult(
          UPDATE_SPEC.id,
          {
            current_version: CLI_VERSION,
            installed_version: installedVersion,
            latest_version: latestVersion,
            recommended_version: recommendedVersion,
            min_required_version: minRequiredVersion,
            update_available: updateAvailable,
            upgraded,
            cli_api: CLI_API_VERSION,
            cli_entry_path: capability.cli_entry_path,
            capability_digest: capability.capability_digest,
            builtin_command_count: capability.builtin_command_count,
            total_command_count: capability.total_command_count,
            node_version: process.version,
            install_kind: 'package',
            applied: upgraded || !stillBehindPolicy,
            force_skills: forceSkills,
            dual_package_drift: dualPackageDrift,
            skills_sync: skillsSync,
            output: (installRes.stdout ?? '').trim(),
            plan,
          },
          {
            verdict: stillBehindPolicy ? 'inconclusive' : 'passed',
            notices: applyNotices,
          },
        )
      }

      if (!cleanTree) {
        throw new CliExecutionError({
          code: 'DIRTY_WORKTREE',
          category: 'gate',
          reason: `Refusing to run git pull on dirty worktree (${dirtyFiles.length} uncommitted change(s)).`,
          exitCode: EXIT_CODES.GATE_FAILED,
          hint: 'Commit or stash local changes before running `aisaaskit update --apply`.',
          data: { repo_dir: repoDir, dirty_files_count: dirtyFiles.length },
        })
      }

      const pullRes = spawnSync('git', ['pull', '--ff-only'], {
        cwd: repoDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      })
      if (pullRes.error || pullRes.status !== 0) {
        const stderr = pullRes.error?.message ?? pullRes.stderr ?? pullRes.stdout ?? `exit ${pullRes.status}`
        throw new CliExecutionError({
          code: 'UPGRADE_PULL_FAILED',
          category: 'execution',
          reason: `git pull --ff-only failed: ${String(stderr).trim()}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
          retryable: true,
        })
      }
      const pullOutput = (pullRes.stdout ?? '').trim()

      const nextSha = runGit(['rev-parse', '--short', 'HEAD'])
      const skillsSync = await runGlobalSkillsSync('git_checkout')
      const gitApplyNotices: string[] = [...notices]
      if (skillsSync.attempted && skillsSync.ok) {
        gitApplyNotices.push(
          `Synced global agent skills (${skillsSync.installed_count} updated, ${skillsSync.unchanged_count} up-to-date, ${skillsSync.skipped_conflicts_count} local edits preserved, ${skillsSync.pruned_legacy_count} legacy pruned).`,
        )
      } else if (skillsSync.attempted && !skillsSync.ok) {
        gitApplyNotices.push(
          `Global skill sync failed (${skillsSync.error ?? 'unknown error'}). Run \`${syncSkillsCmd}\` manually.`,
        )
      }

      return okResult(
        UPDATE_SPEC.id,
        {
          current_version: CLI_VERSION,
          cli_api: CLI_API_VERSION,
          cli_entry_path: capability.cli_entry_path,
          capability_digest: capability.capability_digest,
          builtin_command_count: capability.builtin_command_count,
          total_command_count: capability.total_command_count,
          install_kind: 'git_checkout',
          repo_dir: repoDir,
          branch,
          previous_commit_sha: commitSha,
          commit_sha: nextSha,
          clean_tree: true,
          applied: true,
          force_skills: forceSkills,
          dual_package_drift: dualPackageDrift,
          skills_sync: skillsSync,
          output: pullOutput,
          plan,
        },
        {
          verdict: 'passed',
          ...(gitApplyNotices.length > 0 ? { notices: gitApplyNotices } : {}),
        },
      )
    },
    { service: 'base', owner: 'builtin' },
  )

  registry.register(
    SCHEMA_SPEC,
    (ctx) => {
      const compact = getBooleanFlag(ctx.flags, 'compact')
      const all = getBooleanFlag(ctx.flags, 'all')
      const queryFlag = getStringFlag(ctx.flags, 'query')
      const query =
        queryFlag !== undefined && queryFlag.trim().length > 0
          ? queryFlag.trim()
          : ctx.positionals.length > 0
            ? ctx.positionals.join(' ')
            : undefined
      const data = ctx.registry.getSchemaForQuery(query, {
        compact,
        all,
        entryFilePath: ctx.entryFilePath,
      })
      return okResult(SCHEMA_SPEC.id, data)
    },
    { service: 'schema', owner: 'builtin' },
  )
}
