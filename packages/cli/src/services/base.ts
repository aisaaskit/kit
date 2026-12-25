import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  unlinkSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { compareSemver, EXIT_CODES, parseSemver, type CommandSpec } from '@aisaaskit/core/contracts'
import { getBooleanFlag, getStringFlag } from '../core/argv.js'
import { writeFileAtomicSecure } from '../core/atomic-fs.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveConsoleConnection,
} from '../core/console-client.js'
import { clearVaultCredentialCache } from '../core/credential-vault.js'
import { CLI_API_VERSION, CLI_VERSION, resolveMonorepoRoot } from '../core/constants.js'
import {
  assertSecureConsoleUrl,
  loadGlobalConfig,
  resolveActiveWorkspaceId,
  resolveBootstrapContext,
  saveGlobalConfig,
  setActiveContextWorkspace,
} from '../core/context-store.js'
import { CliExecutionError, okResult } from '../core/envelope.js'
import { resolveConfigDir } from '../core/paths.js'
import { loadPluginsIntoRegistry } from '../core/plugins.js'
import { resolveWranglerConfigPath } from '../core/project-paths.js'
import { CommandRegistry } from '../core/registry.js'
import {
  evaluateGlobalCliPolicy,
  inspectGlobalDualPackageDrift,
  refreshGlobalCliPolicy,
} from '../core/update-notifier.js'
import { parseJsonc } from '../core/yaml.js'
import { inspectProjectTelemetryReadiness, probeProjectTelemetry } from './env.js'
import { runCliContractSelfAudit } from './qa.js'
import { runSkillDoctorAudit } from './skill.js'
import {
  fetchRemoteSdkPolicy,
  inspectProjectSdkVersions,
} from './version-policy.js'

const DEFAULT_DASHBOARD_URL = 'https://console.aisaaskit.app'
const DEFAULT_LOGIN_TIMEOUT_SECONDS = 180

const LOGIN_SPEC: CommandSpec = {
  id: 'base.login',
  path: ['login'],
  summary: 'Authenticate the AISaaS CLI via browser OAuth (mints a revocable per-device token) or a Console-issued scoped CI/CD token',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: `AISaaS Console URL (defaults to ${DEFAULT_DASHBOARD_URL})`,
      },
      token: {
        type: 'string',
        description: 'Console-issued scoped bearer token (minted in Console /access) for non-interactive CI/CD',
      },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Credentials environment profile (defaults to production)',
      },
      'no-browser': {
        type: 'boolean',
        description: 'Print authorization URL to stderr without opening a browser (for headless SSH)',
      },
      timeout: {
        type: 'number',
        description: `Browser callback timeout in seconds (defaults to ${DEFAULT_LOGIN_TIMEOUT_SECONDS})`,
      },
      'allow-insecure-http': {
        type: 'boolean',
        description: 'Allow plain http:// for non-loopback private LAN Console URLs',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      authenticated: { type: 'boolean' },
      env: { type: 'string' },
      dashboard_url: { type: 'string' },
      credentials_file: { type: 'string' },
      mode: { type: 'string' },
      workspace_id: { type: ['string', 'null'] },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'none',
  risk: 'low',
  permissions: ['auth.login'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Authenticating CLI access to AISaaS Console via OAuth (or scoped CI/CD token)'],
  avoidWhen: ['Authenticating end users inside a generated SaaS app'],
  examples: [
    'aisaaskit login --json',
    'aisaaskit login --no-browser --json',
    'aisaaskit login --env sandbox --url https://console-sandbox.aisaaskit.app --no-browser --json',
    'aisaaskit login --token <scoped-token> --json',
  ],
}

const LOGOUT_SPEC: CommandSpec = {
  id: 'base.logout',
  path: ['logout'],
  summary: 'Revoke active CLI token(s) server-side (best-effort) and remove saved local AISaaS Console credentials',
  inputSchema: {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        enum: ['production', 'sandbox', 'all'],
        default: 'all',
        description: 'Target credentials profile to revoke and remove (defaults to all environments and profiles)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      logged_out: { type: 'boolean' },
      env: { type: 'string' },
      revoked_remote: { type: 'boolean' },
      revoked_count: { type: 'number' },
      removed_files: { type: 'array', items: { type: 'string' } },
      cleared_contexts: { type: 'array', items: { type: 'string' } },
      cleared_environments: { type: 'array', items: { type: 'string' } },
      summary: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'none',
  risk: 'low',
  permissions: ['auth.logout'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Revoking per-device CLI token(s) and clearing saved AISaaS Console credentials on logout'],
  avoidWhen: [],
  examples: [
    'aisaaskit logout --json',
    'aisaaskit logout --env production --json',
    'aisaaskit logout --env sandbox --json',
    'aisaaskit logout --env all --json',
  ],
}

const WHOAMI_SPEC: CommandSpec = {
  id: 'base.whoami',
  path: ['whoami'],
  summary: 'Show developer identity source, saved CLI credentials status (secrets masked), Cloudflare binding presence, and bound project',
  inputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Optional credentials profile to prioritize',
      },
      context: {
        type: 'string',
        description: 'Optional named Console profile from ~/.config/aisaas/config.json',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      authenticated: { type: 'boolean' },
      auth_source: { type: 'string' },
      linked_app: { type: ['string', 'null'] },
      dashboard_url: { type: ['string', 'null'] },
      credentials_file: { type: ['string', 'null'] },
      project_bound: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking current developer auth and project context before running deploy or env commands'],
  avoidWhen: ['Need to inspect end-user application accounts'],
  examples: ['aisaaskit whoami --json'],
}

const DOCTOR_SPEC: CommandSpec = {
  id: 'base.doctor',
  path: ['doctor'],
  summary: 'Unified diagnostic self-audit across toolchain, SDK dual-line policy, plugins, skills, and CLI contracts',
  inputSchema: {
    type: 'object',
    properties: {
      scope: {
        type: 'string',
        enum: ['all', 'toolchain', 'sdk', 'skills', 'plugins', 'contract', 'telemetry'],
        default: 'all',
        description: 'Diagnostic scope to inspect (default: all)',
      },
      project: { type: 'string', description: 'Optional target project ID' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      env: {
        type: 'string',
        enum: ['production', 'sandbox'],
        default: 'production',
        description: 'Target AISaaS Console environment when checking live policy with --remote or telemetry readiness (default: production)',
      },
      remote: {
        type: 'boolean',
        description:
          'Check live AISaaS Console connectivity and evaluate SDK versions against live policy',
      },
      'remote-secrets': {
        type: 'boolean',
        description:
          'Query remote Cloudflare Worker secrets via wrangler secret list when verifying 1P telemetry readiness',
      },
      'probe-telemetry': {
        type: 'boolean',
        description:
          'Send 1 QA-tagged (utm_source=qa) event to the target site /e endpoint and verify AISaaS Console receives it',
      },
      'site-url': {
        type: 'string',
        description: 'Optional target site base URL override for --probe-telemetry',
      },
      'plugins-dir': {
        type: 'string',
        description: 'Optional directory containing plugin manifest(s) to verify',
      },
      'templates-dir': {
        type: 'string',
        description: 'Optional templates root directory for contract self-audit',
      },
      agent: {
        type: 'string',
        enum: ['codex', 'claude', 'antigravity', 'cursor', 'agents', 'windsurf', 'all'],
        description: 'Optional coding agent filter for skill inspection',
      },
      home: {
        type: 'string',
        description: 'Optional home directory override for global skill inspection',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      healthy: { type: 'boolean' },
      project_detected: { type: 'boolean' },
      scope: { type: 'string' },
      cli_version: { type: 'string' },
      cli_api: { type: 'string' },
      dir: { type: 'string' },
      checks: { type: 'array' },
      details: { type: 'object' },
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
  useWhen: ['Verifying local environment readiness, SDK compliance, plugins, skills, and CLI contracts'],
  avoidWhen: ['Running production remote health checks (use deploy verify)'],
  examples: [
    'aisaaskit doctor --json',
    'aisaaskit doctor --scope skills --json',
    'aisaaskit doctor --scope contract --json',
    'aisaaskit doctor --remote --env production --json',
  ],
}

const VERSION_SPEC: CommandSpec = {
  id: 'base.version',
  path: ['version'],
  summary: 'Print AISaaS CLI version, CLI API contract version, and Node runtime',
  inputSchema: { type: 'object', properties: {} },
  outputSchema: {
    type: 'object',
    properties: {
      cli_version: { type: 'string' },
      cli_api: { type: 'string' },
      node_version: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking CLI version compatibility or logging tool metadata'],
  avoidWhen: [],
  examples: ['aisaaskit version --json'],
}

const CONFIG_SPEC: CommandSpec = {
  id: 'base.config',
  path: ['config'],
  summary: 'Read or write local AISaaS CLI preferences (~/.config/aisaas/preferences.json, 0600, sensitive keys masked)',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['get', 'set', 'list'],
        default: 'list',
        description: 'Config operation (default: list)',
      },
      key: { type: 'string', description: 'Config key name (required for get/set)' },
      value: { type: 'string', description: 'Config value (required for set)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string' },
      config_file: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Managing local CLI defaults and user preferences in ~/.config/aisaas/preferences.json'],
  avoidWhen: ['Storing project-level production secrets (use env set)'],
  examples: [
    'aisaaskit config --json',
    'aisaaskit config --action set --key default_env --value sandbox --json',
    'aisaaskit config --action get --key default_env --json',
  ],
}

const UPDATE_SPEC: CommandSpec = {
  id: 'base.update',
  path: ['update'],
  summary: 'Inspect CLI version and git checkout status, or run git pull --ff-only / npm global upgrade with --apply and auto-sync global skills',
  inputSchema: {
    type: 'object',
    properties: {
      apply: {
        type: 'boolean',
        description: 'Run git pull --ff-only (git checkout) or npm i -g (package install) and sync global agent skills (defaults to read-only check)',
      },
      dir: {
        type: 'string',
        description: 'Optional git checkout directory to inspect (defaults to CLI repo root)',
      },
      'sync-skills': {
        type: 'boolean',
        description: 'Automatically sync bundled skills into all 6 global agent directories after --apply (defaults to true)',
      },
      'no-sync-skills': {
        type: 'boolean',
        description: 'Skip automatic global agent skills sync after --apply',
      },
      home: {
        type: 'string',
        description: 'Override home directory for global skill sync (or set AISAAS_HOME_DIR)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      current_version: { type: 'string' },
      cli_api: { type: 'string' },
      install_kind: { type: 'string' },
      applied: { type: 'boolean' },
      plan: { type: 'array' },
      dual_package_drift: { type: 'object' },
      skills_sync: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking for CLI updates or safely pulling latest commits on a clean checkout'],
  avoidWhen: ['Upgrading a dirty git worktree without committing local changes'],
  examples: ['aisaaskit update --json', 'aisaaskit update --apply --dry-run --json'],
}

const SCHEMA_SPEC: CommandSpec = {
  id: 'schema.query',
  path: ['schema'],
  summary: 'Progressive 4-level discovery of CLI services, groups, resource ops, and command contracts',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Optional service, resource, or full command path' },
      compact: { type: 'boolean', description: 'Compact output for single command spec' },
      all: { type: 'boolean', description: 'Export complete CLI contract for CI diffing' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      schema_version: { type: 'number' },
      level: { type: 'string' },
    },
  },
  effects: { local: 'none', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Discovering CLI commands, schemas, side effects, and examples before calling them'],
  avoidWhen: [],
  examples: [
    'aisaaskit schema --json',
    'aisaaskit schema qa --json',
    'aisaaskit schema "project graph" --json',
    'aisaaskit schema "project graph push" --compact --json',
    'aisaaskit schema --all --json',
  ],
}

const PLUGIN_LIST_SPEC: CommandSpec = {
  id: 'plugin.list',
  path: ['plugin', 'list'],
  summary: 'List discovered CLI plugins with version, owned service, compatibility, and rejection reasons',
  inputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      'plugins-dir': { type: 'string', description: 'Optional directory containing plugin manifest(s)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      cli_api: { type: 'string' },
      plugins: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting installed optional CLI plugins and diagnosing rejected plugins'],
  avoidWhen: [],
  examples: ['aisaaskit plugin list --json'],
}

export function registerBaseService(registry: CommandRegistry): void {
  registry.registerService('base', 'builtin')
  registry.registerService('schema', 'builtin')
  registry.registerService('plugin', 'builtin')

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
        )
        token = exchanged.token
        workspaceId = exchanged.workspaceId
      }

      const verification = await verifyControlToken(normalizedUrl, token)
      const credentialsFile = writeCredentialsFile(envFlag, normalizedUrl, token)

      let configUpdated = false
      if (workspaceId) {
        try {
          setActiveContextWorkspace(workspaceId, {
            dashboardUrl: normalizedUrl,
            token,
            allowInsecureHttp,
          })
          configUpdated = true
        } catch {
          // Best-effort profile persistence; credentialsFile is already written
        }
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
          ...(workspaceId ? { workspace_id: workspaceId, profile_updated: configUpdated } : {}),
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
    (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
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

      return okResult(WHOAMI_SPEC.id, {
        authenticated: authSources.length > 0,
        auth_source: authSources.length > 0 ? authSources.join(',') : 'none',
        cloudflare_authenticated: hasCfToken,
        linked_app: ctx.project ?? null,
        active_context: activeCtxProfile?.name ?? null,
        active_workspace: resolveActiveWorkspaceId(undefined, { contextName: contextFlag }) ?? null,
        dashboard_url: resolvedDashboardUrl,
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
      })
    },
    { service: 'base', owner: 'builtin' },
  )

  registry.register(
    DOCTOR_SPEC,
    async (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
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
      const checks: Array<{ name: string; ok: boolean; skipped?: boolean; detail: string }> = []
      const details: Record<string, unknown> = {}
      const notices: string[] = []
      let sdkCompatFields: Record<string, unknown> = {}

      const hasConfig = existsSync(resolve(dir, 'aisaas.config.ts'))
      const hasProfile = existsSync(resolve(dir, '.aisaas', 'profile.yaml'))
      const hasLock = existsSync(resolve(dir, 'aisaas.lock'))
      const isAisaasProjectDir =
        hasConfig || hasProfile || hasLock || Boolean(resolveWranglerConfigPath(dir))
      const explicitProjectTarget = Boolean(
        getStringFlag(ctx.flags, 'dir') || getStringFlag(ctx.flags, 'project') || ctx.project,
      )
      const skipProjectChecks = !isAisaasProjectDir && !explicitProjectTarget
      const skippedProjectDetail =
        'Skipped (cwd is not an AISaaS project; pass --project <id> or --dir <path> to audit a project)'

      // 1. Toolchain & project file checks
      if (scope === 'all' || scope === 'toolchain') {
        const nodeMajor = Number(process.versions.node.split('.')[0])
        checks.push({
          name: 'node_version',
          ok: nodeMajor >= 18,
          detail: `Node ${process.version}`,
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
            detail: hasConfig
              ? 'aisaas.config.ts found'
              : 'aisaas.config.ts not found in target directory',
          })
          checks.push({
            name: 'profile_yaml',
            ok: hasProfile,
            detail: hasProfile ? '.aisaas/profile.yaml found' : '.aisaas/profile.yaml missing',
          })
          checks.push({
            name: 'lockfile',
            ok: hasLock,
            detail: hasLock ? 'aisaas.lock found' : 'aisaas.lock missing',
          })
        }

        details.toolchain = {
          node_version: process.version,
          git_available: gitAvailable,
          project_detected: isAisaasProjectDir,
          aisaas_config: hasConfig,
          profile_yaml: hasProfile,
          lockfile: hasLock,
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
        let remoteDashboardUrl: string | null = null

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
          const telemetryInspect = inspectProjectTelemetryReadiness(dir, targetEnv, {
            remoteSecrets,
          })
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
                `Run \`aisaaskit env check --env ${targetEnv} --remote-secrets --json\` to verify Worker vars/secrets.`)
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

  registry.register(
    VERSION_SPEC,
    () =>
      okResult(VERSION_SPEC.id, {
        cli_version: CLI_VERSION,
        cli_api: CLI_API_VERSION,
        node_version: process.version,
        schema_version: 1,
      }),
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
      const syncSkillsEnabled = getBooleanFlag(ctx.flags, 'no-sync-skills')
        ? false
        : ctx.flags['sync-skills'] !== undefined
          ? getBooleanFlag(ctx.flags, 'sync-skills')
          : true
      const syncSkillsCmd = 'aisaaskit skill install --global --agent all --force'
      const dualPackageDrift = inspectGlobalDualPackageDrift()

      const plan: string[] = isGitRepo
        ? [
            `cd ${repoDir}`,
            'git pull --ff-only',
            'pnpm install --prefer-offline',
            'pnpm --filter @aisaaskit/core build && pnpm --filter @aisaaskit/cli build',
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
        installed_count: number
        unchanged_count: number
        pruned_legacy_count: number
        error: string | null
        command: string
      }> => {
        if (!syncSkillsEnabled) {
          return {
            attempted: false,
            skipped: true,
            ok: true,
            installed_count: 0,
            unchanged_count: 0,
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
            '--force',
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
                installed_count: 0,
                unchanged_count: 0,
                pruned_legacy_count: 0,
                error: errMsg.slice(0, 240),
                command: syncSkillsCmd,
              }
            }
            const parsed = JSON.parse(syncRes.stdout || '{}') as {
              data?: {
                installed_count?: number
                unchanged_count?: number
                pruned_legacy_count?: number
              }
            }
            return {
              attempted: true,
              skipped: false,
              ok: true,
              installed_count: Number(parsed?.data?.installed_count ?? 0),
              unchanged_count: Number(parsed?.data?.unchanged_count ?? 0),
              pruned_legacy_count: Number(parsed?.data?.pruned_legacy_count ?? 0),
              error: null,
              command: syncSkillsCmd,
            }
          } catch (err) {
            return {
              attempted: true,
              skipped: false,
              ok: false,
              installed_count: 0,
              unchanged_count: 0,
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
            installed_count: 0,
            unchanged_count: 0,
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
            force: true,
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
            pruned_legacy_count?: number
          }
          return {
            attempted: true,
            skipped: false,
            ok: true,
            installed_count: Number(d.installed_count ?? 0),
            unchanged_count: Number(d.unchanged_count ?? 0),
            pruned_legacy_count: Number(d.pruned_legacy_count ?? 0),
            error: null,
            command: syncSkillsCmd,
          }
        } catch (err) {
          return {
            attempted: true,
            skipped: false,
            ok: false,
            installed_count: 0,
            unchanged_count: 0,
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
            `Synced global agent skills (${skillsSync.installed_count} updated, ${skillsSync.unchanged_count} up-to-date, ${skillsSync.pruned_legacy_count} legacy pruned).`,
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
            node_version: process.version,
            install_kind: 'package',
            applied: upgraded || !stillBehindPolicy,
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
          `Synced global agent skills (${skillsSync.installed_count} updated, ${skillsSync.unchanged_count} up-to-date, ${skillsSync.pruned_legacy_count} legacy pruned).`,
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
          install_kind: 'git_checkout',
          repo_dir: repoDir,
          branch,
          previous_commit_sha: commitSha,
          commit_sha: nextSha,
          clean_tree: true,
          applied: true,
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
      const data = ctx.registry.getSchemaForQuery(query, { compact, all })
      return okResult(SCHEMA_SPEC.id, data)
    },
    { service: 'schema', owner: 'builtin' },
  )

  registry.register(
    PLUGIN_LIST_SPEC,
    (ctx) => {
      const explicitDir = getStringFlag(ctx.flags, 'plugins-dir')
      const dirFlag = getStringFlag(ctx.flags, 'dir')
      let statuses = ctx.pluginStatuses
      if (explicitDir || dirFlag) {
        const scanCwd = dirFlag ? resolve(ctx.cwd, dirFlag) : ctx.cwd
        const tempReg = cloneBuiltinSurface(ctx.registry)
        statuses = loadPluginsIntoRegistry(tempReg, scanCwd, explicitDir ? [explicitDir] : [])
      }
      return okResult(PLUGIN_LIST_SPEC.id, {
        cli_api: CLI_API_VERSION,
        total: statuses.length,
        loaded_count: statuses.filter((s) => s.status === 'loaded').length,
        rejected_count: statuses.filter((s) => s.status === 'rejected').length,
        plugins: statuses,
      })
    },
    { service: 'plugin', owner: 'builtin' },
  )
}

function cloneBuiltinSurface(source: CommandRegistry): CommandRegistry {
  const fresh = new CommandRegistry()
  for (const cmd of source.listAll()) {
    if (cmd.owner === 'builtin') {
      fresh.register(cmd.spec, cmd.handler, { service: cmd.service, owner: 'builtin' })
    }
  }
  return fresh
}

function getCredentialsFilePath(env: 'production' | 'sandbox'): string {
  return join(resolveConfigDir(), env === 'sandbox' ? 'sandbox.env' : 'prod.env')
}

function getConfigFilePath(): string {
  return join(resolveConfigDir(), 'preferences.json')
}

const SENSITIVE_CONFIG_KEY_RE = /(?:token|secret|password|key)/i

function isSensitiveConfigKey(key: string): boolean {
  return SENSITIVE_CONFIG_KEY_RE.test(key)
}

function readUserConfig(configPath: string): Record<string, string> {
  if (!existsSync(configPath)) return {}
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v !== undefined && v !== null) {
        out[k] = typeof v === 'string' ? v : JSON.stringify(v)
      }
    }
    return out
  } catch {
    return {}
  }
}

function writeUserConfig(configPath: string, data: Record<string, string>): void {
  const sorted: Record<string, string> = {}
  for (const k of Object.keys(data).sort()) {
    sorted[k] = data[k]
  }
  writeFileAtomicSecure(configPath, JSON.stringify(sorted, null, 2) + '\n', 0o600)
}

function validateAndNormalizeDashboardUrl(
  rawUrl: string,
  opts?: { allowInsecureHttp?: boolean },
): string {
  return assertSecureConsoleUrl(rawUrl, opts)
}

function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  let content: string
  try {
    content = readFileSync(filePath, 'utf8')
  } catch {
    return {}
  }
  const result: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, '')
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    let val = line.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    result[key] = val
  }
  return result
}

function inspectCredentialsProfile(env: 'production' | 'sandbox'): {
  env: 'production' | 'sandbox'
  credentials_file: string
  exists: boolean
  authenticated: boolean
  dashboard_url: string | null
} {
  const filePath = getCredentialsFilePath(env)
  const exists = existsSync(filePath)
  if (!exists) {
    return {
      env,
      credentials_file: filePath,
      exists: false,
      authenticated: false,
      dashboard_url: null,
    }
  }
  const vars = parseEnvFile(filePath)
  const hasToken = Boolean(
    (vars.AISAAS_CONSOLE_TOKEN && vars.AISAAS_CONSOLE_TOKEN.trim().length > 0) ||
      (vars.AISAAS_DASHBOARD_TOKEN && vars.AISAAS_DASHBOARD_TOKEN.trim().length > 0) ||
      (vars.DASHBOARD_API_TOKEN && vars.DASHBOARD_API_TOKEN.trim().length > 0) ||
      (vars.AISAAS_CONTROL_TOKEN && vars.AISAAS_CONTROL_TOKEN.trim().length > 0),
  )
  const dashboardUrl =
    vars.AISAAS_CONSOLE_URL ||
    vars.AISAAS_DASHBOARD_URL ||
    vars.AISAAS_CONTROL_URL ||
    (env === 'sandbox' ? vars.DASHBOARD_SANDBOX_URL : vars.DASHBOARD_PROD_URL) ||
    null

  return {
    env,
    credentials_file: filePath,
    exists: true,
    authenticated: hasToken,
    dashboard_url: dashboardUrl,
  }
}

function writeCredentialsFile(
  env: 'production' | 'sandbox',
  dashboardUrl: string,
  token: string,
): string {
  if (/[\r\n]/.test(dashboardUrl) || /[\r\n]/.test(token)) {
    throw new CliExecutionError({
      code: 'INVALID_CREDENTIALS_VALUE',
      category: 'auth',
      reason: 'Refusing to write credentials containing newline characters.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }
  const credPath = getCredentialsFilePath(env)
  const envUrlKey = env === 'sandbox' ? 'DASHBOARD_SANDBOX_URL' : 'DASHBOARD_PROD_URL'
  const lines = [
    `AISAAS_CONSOLE_URL=${dashboardUrl}`,
    `AISAAS_DASHBOARD_URL=${dashboardUrl}`,
    `AISAAS_CONTROL_URL=${dashboardUrl}`,
    `AISAAS_CONSOLE_TOKEN=${token}`,
    `DASHBOARD_API_TOKEN=${token}`,
    `AISAAS_CONTROL_TOKEN=${token}`,
    `${envUrlKey}=${dashboardUrl}`,
  ]
  writeFileAtomicSecure(credPath, lines.join('\n') + '\n', 0o600)
  return credPath
}

async function revokeCliTokenBestEffort(dashboardUrl: string, token: string): Promise<boolean> {
  try {
    const baseUrl = assertSecureConsoleUrl(dashboardUrl).replace(/\/+$/, '')
    const res = await fetch(`${baseUrl}/v1/auth/revoke-self`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': `aisaas-cli/${CLI_VERSION}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    })
    return res.ok
  } catch {
    return false
  }
}

async function verifyControlToken(
  dashboardUrl: string,
  token: string,
): Promise<{ projectsCount: number | null }> {
  let response: Response
  try {
    response = await fetch(`${dashboardUrl}/v1/control/projects`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': `aisaas-cli/${CLI_VERSION}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new CliExecutionError({
      code: 'AUTH_NETWORK_ERROR',
      category: 'auth',
      reason: `Failed to connect to ${dashboardUrl}/v1/control/projects: ${(err as Error).message}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  if (response.status === 401 || response.status === 403) {
    throw new CliExecutionError({
      code: 'AUTH_INVALID_TOKEN',
      category: 'auth',
      reason: `Authentication rejected by ${dashboardUrl} (HTTP ${response.status}).`,
      exitCode: response.status === 401 ? EXIT_CODES.AWAITING_AUTH : EXIT_CODES.FORBIDDEN,
      hint: 'Verify your bearer token or re-run `aisaaskit login`.',
    })
  }

  if (!response.ok) {
    throw new CliExecutionError({
      code: 'AUTH_VERIFICATION_FAILED',
      category: 'auth',
      reason: `Token verification failed against ${dashboardUrl}/v1/control/projects (HTTP ${response.status}).`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: response.status >= 500,
    })
  }

  let projectsCount: number | null = null
  try {
    const body = (await response.json()) as unknown
    if (Array.isArray(body)) {
      projectsCount = body.length
    } else if (body && typeof body === 'object') {
      const rec = body as Record<string, unknown>
      if (Array.isArray(rec.projects)) projectsCount = rec.projects.length
      else if (Array.isArray(rec.data)) projectsCount = rec.data.length
    }
  } catch {
    projectsCount = null
  }

  return { projectsCount }
}

async function exchangeCliAuthCode(
  dashboardUrl: string,
  code: string,
  state: string,
  redirectUri: string,
): Promise<{ token: string; workspaceId?: string }> {
  let response: Response
  try {
    response = await fetch(`${dashboardUrl}/v1/auth/cli-exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `aisaas-cli/${CLI_VERSION}`,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        code,
        state,
        redirect_uri: redirectUri,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new CliExecutionError({
      code: 'AUTH_NETWORK_ERROR',
      category: 'auth',
      reason: `Failed to reach ${dashboardUrl}/v1/auth/cli-exchange: ${(err as Error).message}`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: true,
    })
  }

  if (response.status === 401 || response.status === 403) {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_FORBIDDEN',
      category: 'auth',
      reason: `CLI authorization code exchange rejected (HTTP ${response.status}).`,
      exitCode: EXIT_CODES.FORBIDDEN,
    })
  }

  if (!response.ok) {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_FAILED',
      category: 'auth',
      reason: `CLI authorization code exchange failed (HTTP ${response.status}).`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      retryable: response.status >= 500,
    })
  }

  let body: Record<string, unknown>
  try {
    body = (await response.json()) as Record<string, unknown>
  } catch {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_INVALID_RESPONSE',
      category: 'auth',
      reason: 'CLI exchange endpoint returned non-JSON response.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  const nested = body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : null
  const rawToken =
    body.token ??
    body.access_token ??
    body.api_token ??
    nested?.token ??
    nested?.access_token ??
    nested?.api_token

  if (typeof rawToken !== 'string' || rawToken.trim().length === 0 || /[\r\n]/.test(rawToken)) {
    throw new CliExecutionError({
      code: 'AUTH_EXCHANGE_INVALID_RESPONSE',
      category: 'auth',
      reason: 'CLI exchange response did not include a valid bearer token.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  const rawWorkspace =
    body.workspace_id ??
    nested?.workspace_id ??
    body.workspace ??
    nested?.workspace
  const workspaceId =
    typeof rawWorkspace === 'string' && rawWorkspace.trim().length > 0
      ? rawWorkspace.trim()
      : undefined

  return { token: rawToken.trim(), workspaceId }
}

function safeStateEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function isLoopbackHost(hostname: string): boolean {
  const lowered = hostname.toLowerCase()
  return (
    lowered === 'localhost' ||
    lowered === '127.0.0.1' ||
    lowered === '[::1]' ||
    lowered === '::1' ||
    lowered.endsWith('.localhost')
  )
}

/**
 * Build a safe, shell-free browser launch command (rejecting anything except https:// or loopback http://).
 * Avoids Windows `cmd /c start` `&` truncation and shell metacharacter injection.
 */
export function buildBrowserOpenCommand(
  rawUrl: string,
  platform: NodeJS.Platform = process.platform,
): { bin: string; args: string[] } | null {
  if (/[\r\n\0]/.test(rawUrl)) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  const allowed =
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!allowed) return null

  const safeHref = parsed.href
  if (platform === 'darwin') {
    return { bin: 'open', args: [safeHref] }
  }
  if (platform === 'win32') {
    return { bin: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeHref] }
  }
  return { bin: 'xdg-open', args: [safeHref] }
}

async function runBrowserLoginFlow(
  dashboardUrl: string,
  opts: {
    noBrowser: boolean
    timeoutSeconds: number
    stderr: (line: string) => void
  },
): Promise<{ code: string; state: string; redirectUri: string }> {
  const expectedState = randomBytes(24).toString('hex')

  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let redirectUri = ''

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let reqUrl: URL
      try {
        reqUrl = new URL(req.url ?? '/', redirectUri || 'http://127.0.0.1')
      } catch {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Connection', 'close')
        res.end('Invalid request URL')
        return
      }

      if (reqUrl.pathname !== '/callback') {
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Connection', 'close')
        res.end('Not found')
        return
      }

      const errorParam = reqUrl.searchParams.get('error')
      const code = reqUrl.searchParams.get('code')
      const state = reqUrl.searchParams.get('state')

      if (errorParam) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Connection', 'close')
        if (!state || !safeStateEquals(state, expectedState)) {
          res.end(
            '<html><body><h1>Invalid callback</h1><p>Missing or invalid state parameter.</p></body></html>',
          )
          return
        }
        res.end(
          '<html><body><h1>Authorization failed</h1><p>You may close this tab.</p></body></html>',
          () => {
            finishWithError(
              new CliExecutionError({
                code: 'AUTH_CALLBACK_ERROR',
                category: 'auth',
                reason: `Authorization denied: ${errorParam}`,
                exitCode: EXIT_CODES.FORBIDDEN,
              }),
            )
          },
        )
        return
      }

      // Reject missing/invalid state or missing code with HTTP 400 WITHOUT aborting the active listener!
      if (!code || !state || !safeStateEquals(state, expectedState)) {
        res.statusCode = 400
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Connection', 'close')
        res.end(
          '<html><body><h1>Invalid callback</h1><p>Missing code or state mismatch.</p></body></html>',
        )
        return
      }

      res.statusCode = 200
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Connection', 'close')
      res.end(
        '<html><body><h1>AISaaS CLI Authenticated</h1><p>You may close this tab and return to your terminal.</p></body></html>',
        () => {
          finishWithSuccess({ code, state, redirectUri })
        },
      )
    })

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      server.close()
      server.closeAllConnections?.()
    }

    const finishWithSuccess = (value: { code: string; state: string; redirectUri: string }) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(value)
    }

    const finishWithError = (err: CliExecutionError) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(err)
    }

    server.on('error', (err) => {
      finishWithError(
        new CliExecutionError({
          code: 'AUTH_CALLBACK_SERVER_ERROR',
          category: 'auth',
          reason: `Failed to start local OAuth callback server: ${err.message}`,
          exitCode: EXIT_CODES.EXECUTION_FAILED,
        }),
      )
    })

    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo | null
      if (!address) {
        finishWithError(
          new CliExecutionError({
            code: 'AUTH_CALLBACK_SERVER_ERROR',
            category: 'auth',
            reason: 'Failed to determine local callback server port.',
            exitCode: EXIT_CODES.EXECUTION_FAILED,
          }),
        )
        return
      }

      redirectUri = `http://127.0.0.1:${address.port}/callback`
      const authorizeUrl = `${dashboardUrl}/cli/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(expectedState)}`

      opts.stderr(`Open this URL to authorize AISaaS CLI:\n${authorizeUrl}`)

      if (!opts.noBrowser) {
        try {
          const openCmd = buildBrowserOpenCommand(authorizeUrl)
          if (openCmd) {
            const child = spawn(openCmd.bin, openCmd.args, { detached: true, stdio: 'ignore' })
            child.on('error', () => {})
            child.unref()
          }
        } catch {
          // Best-effort browser open; URL is already printed to stderr.
        }
      }

      timer = setTimeout(() => {
        finishWithError(
          new CliExecutionError({
            code: 'AUTH_TIMEOUT',
            category: 'auth',
            reason: `Timed out after ${opts.timeoutSeconds}s waiting for browser login callback.`,
            exitCode: EXIT_CODES.TIMEOUT,
            hint: 'Retry `aisaaskit login` (or `aisaaskit login --no-browser` over SSH). For headless CI/CD, use a Console-issued scoped token via `aisaaskit login --token <scoped-token>`.',
          }),
        )
      }, opts.timeoutSeconds * 1000)
      timer.unref?.()
    })
  })
}
