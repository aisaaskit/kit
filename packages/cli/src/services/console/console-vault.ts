import { spawnSync } from 'node:child_process'
import { controlApiPath, EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS,
  deriveVaultCredentialEnvVars,
  extractExpiringSoonCredentials,
  normalizeCredentialExpiresAt,
} from '../../core/credential-vault.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry } from '../../core/registry.js'
import {
  parsePositiveInt,
  parseStringList,
  requestDashboard,
  requireAppId,
  resolveDashboardConnection,
  resolveRemoteEnv,
  wrapDashboardError,
} from '../../core/dashboard-client.js'
import { BLOCKED_CRED_EXEC_ENV_KEYS, CONSOLE_BEARER_ENV_KEYS } from '../../core/dashboard-client.js'

const CONSOLE_COLLECTOR_LIST_SPEC: CommandSpec = {
  id: 'console.collector.list',
  path: ['console', 'collector', 'list'],
  summary: 'List configured native external data collectors (GSC, Bing, OpenSEO, AdSense, Adsterra, CWS) and last run statuses',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Optional filter by project ID' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment (default: production)' },
    },
  },
  outputSchema: { type: 'object', properties: { count: { type: 'number' }, collectors: { type: 'array' } } },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting which automated external collectors are enabled per project'],
  avoidWhen: [],
  examples: ['aisaaskit console collector list --env production --json'],
}

const CONSOLE_COLLECTOR_SET_SPEC: CommandSpec = {
  id: 'console.collector.set',
  path: ['console', 'collector', 'set'],
  summary: 'Create, update, enable, or disable a native external collector in Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      type: {
        type: 'string',
        enum: ['gsc', 'google_indexing', 'bing_indexing', 'openseo', 'adsense', 'adsterra', 'cws', 'cloudflare'],
        description: 'Collector type',
      },
      enabled: { type: 'boolean', default: true, description: 'Enable or disable the collector (default: true)' },
      config: { type: 'string', description: 'Optional JSON config object (e.g. {"gsc_property":"https://example.com/"})' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project', 'type'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Enabling or configuring GSC, Bing, OpenSEO, AdSense, Adsterra, or CWS collectors without manual SQL'],
  avoidWhen: [],
  examples: [
    'aisaaskit console collector set --project aisaaskit --type gsc --config \'{"gsc_property":"https://aisaaskit.app/"}\' --json',
  ],
}

const CONSOLE_COLLECTOR_DELETE_SPEC: CommandSpec = {
  id: 'console.collector.delete',
  path: ['console', 'collector', 'delete'],
  summary: 'Remove a configured native external collector from Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID' },
      type: { type: 'string', description: 'Collector type to remove' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production', description: 'Target environment' },
    },
    required: ['project', 'type'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, deleted: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Removing an unwanted collector configuration'],
  avoidWhen: [],
  examples: ['aisaaskit console collector delete --project chaos --type cloudflare --json'],
}

const CONSOLE_CRED_LIST_SPEC: CommandSpec = {
  id: 'console.cred.list',
  path: ['console', 'cred', 'list'],
  summary: 'List encrypted platform credentials, masked previews, and health status from the Console DB Credential Vault',
  inputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      credentials: { type: 'array' },
      expiring_soon: { type: 'array' },
      expiring_soon_count: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking status and expiry of platform credentials stored in the Console DB Vault'],
  avoidWhen: [],
  examples: ['aisaaskit console cred list --json'],
}

const CONSOLE_CRED_SET_SPEC: CommandSpec = {
  id: 'console.cred.set',
  path: ['console', 'cred', 'set'],
  summary: 'Encrypt and upsert a platform credential into the Console DB Credential Vault (zero local files)',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Credential key (e.g. bing_api_key, openseo_api_key, adsterra_api_token, google_oauth)' },
      value: { type: 'string', description: 'API key, token, or refresh_token value (encrypted AES-GCM in D1)' },
      'base-url': { type: 'string', description: 'Optional base URL (e.g. https://your-openseo-host.example)' },
      'expires-at': {
        type: 'string',
        description: 'Optional expiration date (YYYY-MM-DD or ISO-8601) stored in Console Vault for <=14d expiry alerts',
      },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
    required: ['key', 'value'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, credential: { type: 'object' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Saving or rotating a platform API key centrally in the Console DB Vault'],
  avoidWhen: [],
  examples: ['aisaaskit console cred set --key bing_api_key --value <secret> --json'],
}

const CONSOLE_CRED_DELETE_SPEC: CommandSpec = {
  id: 'console.cred.delete',
  path: ['console', 'cred', 'delete'],
  summary: 'Remove a database credential override from the Console DB Credential Vault',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Credential key to delete' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
    required: ['key'],
  },
  outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, deleted: { type: 'boolean' } } },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'high',
  permissions: ['dashboard.write'],
  confirmation: 'required',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Removing a stored DB override in the Console Credential Vault'],
  avoidWhen: [],
  examples: ['aisaaskit console cred delete --key openseo_api_key --json'],
}

const CONSOLE_CRED_CHECK_SPEC: CommandSpec = {
  id: 'console.cred.check',
  path: ['console', 'cred', 'check'],
  summary: 'Probe all (or one) Console DB Vault credentials, auto-renew OAuth tokens, and alert Feishu if expired',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Optional single credential key to check' },
      notify: { type: 'boolean', default: true, description: 'Send Feishu group human-takeover alert on expiry' },
      'force-notify': { type: 'boolean', default: false, description: 'Bypass 12h Feishu notification cooldown' },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      healthy: { type: 'number' },
      expired: { type: 'number' },
      expiring_soon: { type: 'array' },
      expiring_soon_count: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Probing health and auto-renewing platform credentials stored in Console DB Vault'],
  avoidWhen: [],
  examples: ['aisaaskit console cred check --json'],
}

export function collectVaultSecretRedactions(
  resolved: {
    env_vars?: Record<string, string>
    credentials?: Record<
      string,
      {
        payload?: Record<string, unknown>
        env_vars?: Record<string, string>
      }
    >
  },
  extraSecrets: readonly string[] = [],
): string[] {
  const candidates = new Set<string>()
  const isPlainBaseOriginUrl = (key: string, val: string): boolean => {
    if (!/(?:_BASE_URL|_API_URL|_MCP_URL|_ORIGIN)$/i.test(key)) return false
    try {
      const parsed = new URL(val)
      return (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        !parsed.username &&
        !parsed.password &&
        (parsed.pathname === '/' || parsed.pathname === '') &&
        !parsed.search
      )
    } catch {
      return false
    }
  }
  const addStringVariants = (trimmed: string): void => {
    candidates.add(trimmed)
    if (trimmed.length >= 6) {
      const jsonEscaped = JSON.stringify(trimmed).slice(1, -1)
      if (jsonEscaped && jsonEscaped !== trimmed) {
        candidates.add(jsonEscaped)
      }
      const encoded = encodeURIComponent(trimmed)
      if (encoded !== trimmed) {
        candidates.add(encoded)
        const encodedLower = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())
        if (encodedLower !== encoded) {
          candidates.add(encodedLower)
        }
      }
      candidates.add(Buffer.from(trimmed, 'utf8').toString('base64'))
      candidates.add(Buffer.from(trimmed, 'utf8').toString('base64url'))
      candidates.add(Buffer.from(`${trimmed}\n`, 'utf8').toString('base64'))
      candidates.add(Buffer.from(`${trimmed}\n`, 'utf8').toString('base64url'))
    }
  }
  const visited = new WeakSet<object>()
  const addCandidate = (raw: unknown, keyHint = '', depth = 0): void => {
    if (raw === null || raw === undefined || depth > 12) return
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (trimmed.length < 3) return
      if (keyHint && isPlainBaseOriginUrl(keyHint, trimmed)) return
      addStringVariants(trimmed)
      if (trimmed.includes('\n') || trimmed.includes('\r')) {
        const bodyLines: string[] = []
        for (const rawLine of trimmed.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line) continue
          if (/^-----+(?:BEGIN|END)\b.*-----+$/i.test(line)) continue
          bodyLines.push(line)
          if (line.length < 4) continue
          if (!/[A-Za-z0-9]/.test(line) || /^(?:true|false|null)$/i.test(line)) continue
          addStringVariants(line)
        }
        const compactBody = bodyLines.join('')
        if (compactBody.length >= 6 && compactBody !== trimmed) {
          addStringVariants(compactBody)
        }
        const joinedBody = bodyLines.join('\n')
        if (joinedBody.length >= 6 && joinedBody !== trimmed) {
          addStringVariants(joinedBody)
        }
      }
      return
    }
    if (Array.isArray(raw)) {
      if (visited.has(raw)) return
      visited.add(raw)
      for (const entry of raw) {
        addCandidate(entry, keyHint, depth + 1)
      }
      return
    }
    if (typeof raw === 'object') {
      if (visited.has(raw)) return
      visited.add(raw)
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (k === 'base_url' && typeof v === 'string' && isPlainBaseOriginUrl('BASE_URL', v.trim())) {
          continue
        }
        addCandidate(v, k, depth + 1)
      }
    }
  }

  for (const [k, v] of Object.entries(resolved.env_vars ?? {})) {
    addCandidate(v, k)
  }
  for (const item of Object.values(resolved.credentials ?? {})) {
    if (item?.payload && typeof item.payload === 'object') {
      addCandidate(item.payload, '')
    }
    for (const [ek, ev] of Object.entries(item?.env_vars ?? {})) {
      addCandidate(ev, ek)
    }
  }
  for (const s of extraSecrets) {
    addCandidate(s)
  }

  return Array.from(candidates).sort((a, b) => b.length - a.length)
}

function escapeRegExpLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function redactCredExecOutput(text: string, secrets: readonly string[]): string {
  if (!text || secrets.length === 0) return text
  let out = text
  for (const secret of secrets) {
    if (!secret) continue
    if (out.includes(secret)) {
      out = out.split(secret).join('***REDACTED***')
    }
    if (/%[0-9a-fA-F]{2}/.test(secret)) {
      const pattern = secret
        .split(/(%[0-9a-fA-F]{2})/)
        .map((part) => {
          if (/^%[0-9a-fA-F]{2}$/.test(part)) {
            const hex = part.slice(1)
            const hexPattern = hex
              .split('')
              .map((ch) =>
                /[a-fA-F]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch,
              )
              .join('')
            return `%${hexPattern}`
          }
          return escapeRegExpLiteral(part)
        })
        .join('')
      const re = new RegExp(pattern, 'g')
      out = out.replace(re, '***REDACTED***')
    }
  }
  return out
}

const CONSOLE_CRED_EXEC_SPEC: CommandSpec = {
  id: 'console.cred.exec',
  path: ['console', 'cred', 'exec'],
  summary: 'Run a local command with fresh decrypted credentials injected in-memory from the Console DB Vault (zero local secret files, output redacted)',
  inputSchema: {
    type: 'object',
    required: ['keys'],
    properties: {
      keys: {
        type: 'string',
        description: 'Required comma-separated credential keys to inject (empty full-vault dumps are rejected)',
      },
      cmd: {
        type: 'string',
        description: 'Command string to execute in non-login bash (-c), or omit and pass safe argv after `--` (or `--argv`)',
      },
      argv: {
        type: 'string',
        description: 'JSON array of argv tokens `[bin, ...args]` executed directly without a shell',
      },
      'timeout-ms': {
        type: 'integer',
        minimum: 100,
        default: 60000,
        description: 'Child process execution timeout in milliseconds (default: 60000)',
      },
      'keep-console-token': {
        type: 'boolean',
        default: false,
        description: 'Preserve AISAAS_CONSOLE_TOKEN in the child environment (stripped by default)',
      },
      env: { type: 'string', enum: ['sandbox', 'production'], default: 'production' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      exit_code: { type: 'number' },
      injected_vars: { type: 'array' },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'required',
  risk: 'high',
  permissions: ['dashboard.read'],
  confirmation: 'required',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Executing local scripts or tools using central Console DB Vault credentials instead of local .env files'],
  avoidWhen: [],
  examples: [
    'aisaaskit console cred exec --keys openseo_api_key --json -- curl -sS https://example.com',
    'aisaaskit console cred exec --keys openseo_api_key --cmd "curl -sS -H \\"Authorization: Bearer $OPENSEO_API_KEY\\" $OPENSEO_MCP_URL" --json',
  ],
}

export function registerConsoleVaultAndCollectorCommands(registry: CommandRegistry): void {
  registry.registerService('console', 'builtin')
  // 1. console.collector.list
  registry.register(
    CONSOLE_COLLECTOR_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const projectId = getStringFlag(ctx.flags, 'project')?.trim() || undefined
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const qs = new URLSearchParams({ env })
        if (projectId) qs.set('project_id', projectId)
        const data = await requestDashboard(conn, 'GET', `${controlApiPath('/collectors')}?${qs.toString()}`)
        return okResult(CONSOLE_COLLECTOR_LIST_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )

  // 2. console.collector.set
  registry.register(
    CONSOLE_COLLECTOR_SET_SPEC,
    async (ctx) => {
      const projectId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const collectorType = getStringFlag(ctx.flags, 'type')?.trim()
      if (!collectorType) {
        throw new CliExecutionError({
          code: 'MISSING_COLLECTOR_TYPE',
          category: 'args',
          reason: 'Required `--type <gsc|google_indexing|bing_indexing|openseo|adsense|adsterra|cws|cloudflare>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const rawEnabled = ctx.flags.enabled
      const enabled = rawEnabled === false || String(rawEnabled ?? '').toLowerCase() === 'false' ? false : true
      const rawCfg = getStringFlag(ctx.flags, 'config')?.trim()
      let configObj: Record<string, unknown> = {}
      if (rawCfg) {
        try {
          const parsed = JSON.parse(rawCfg) as unknown
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('config must be a JSON object')
          }
          configObj = parsed as Record<string, unknown>
        } catch (err) {
          throw new CliExecutionError({
            code: 'INVALID_COLLECTOR_CONFIG',
            category: 'args',
            reason: `Invalid JSON for --config: ${err instanceof Error ? err.message : String(err)}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = await requestDashboard(conn, 'PUT', controlApiPath('/collectors'), {
          project_id: projectId,
          env,
          collector_type: collectorType,
          enabled,
          config: configObj,
        })
        return okResult(CONSOLE_COLLECTOR_SET_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )

  // 3. console.collector.delete
  registry.register(
    CONSOLE_COLLECTOR_DELETE_SPEC,
    async (ctx) => {
      const projectId = requireAppId(ctx, { allowPositional: true })
      const env = resolveRemoteEnv(ctx, 'production')
      const collectorType = getStringFlag(ctx.flags, 'type')?.trim()
      if (!collectorType) {
        throw new CliExecutionError({
          code: 'MISSING_COLLECTOR_TYPE',
          category: 'args',
          reason: 'Required `--type <collector_type>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const qs = new URLSearchParams({ project_id: projectId, env, collector_type: collectorType })
        const data = await requestDashboard(conn, 'DELETE', `${controlApiPath('/collectors')}?${qs.toString()}`)
        return okResult(CONSOLE_COLLECTOR_DELETE_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )

  // 4. console.cred.list
  registry.register(
    CONSOLE_CRED_LIST_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = (await requestDashboard(conn, 'GET', controlApiPath('/credentials'))) as Record<
          string,
          unknown
        >
        const expiringSoon = extractExpiringSoonCredentials(data?.credentials)
        const notices =
          expiringSoon.length > 0
            ? [
                `${expiringSoon.length} Vault credential(s) expiring within ${CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS} days: ${expiringSoon.map((c) => `${c.cred_key} (${c.expired ? 'expired' : `${c.days_remaining}d left`})`).join(', ')}`,
              ]
            : []
        return okResult(
          CONSOLE_CRED_LIST_SPEC.id,
          {
            ...data,
            expiring_soon: expiringSoon,
            expiring_soon_count: expiringSoon.length,
          },
          { notices },
        )
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )

  // 5. console.cred.set
  registry.register(
    CONSOLE_CRED_SET_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const key = getStringFlag(ctx.flags, 'key')?.trim().toLowerCase()
      const value = getStringFlag(ctx.flags, 'value')?.trim()
      const baseUrl = getStringFlag(ctx.flags, 'base-url')?.trim()
      const rawExpiresAt = getStringFlag(ctx.flags, 'expires-at')?.trim()
      if (!key || !value) {
        throw new CliExecutionError({
          code: 'MISSING_CRED_ARGS',
          category: 'args',
          reason: 'Required `--key <cred_key>` and `--value <secret>` are missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      let expiresAtIso: string | undefined
      if (rawExpiresAt) {
        const normalized = normalizeCredentialExpiresAt(rawExpiresAt)
        if (!normalized) {
          throw new CliExecutionError({
            code: 'INVALID_EXPIRES_AT',
            category: 'args',
            reason: `Invalid --expires-at "${rawExpiresAt}". Expected YYYY-MM-DD or valid ISO-8601 timestamp.`,
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        expiresAtIso = normalized
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const payload =
          key === 'google_oauth'
            ? {
                cred_key: key,
                refresh_token: value,
                ...(expiresAtIso ? { expires_at: expiresAtIso } : {}),
              }
            : {
                cred_key: key,
                value,
                ...(baseUrl ? { base_url: baseUrl } : {}),
                ...(expiresAtIso ? { expires_at: expiresAtIso } : {}),
              }
        const data = await requestDashboard(conn, 'PUT', controlApiPath('/credentials'), payload)
        return okResult(CONSOLE_CRED_SET_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )

  // 6. console.cred.delete
  registry.register(
    CONSOLE_CRED_DELETE_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const key = getStringFlag(ctx.flags, 'key')?.trim().toLowerCase()
      if (!key) {
        throw new CliExecutionError({
          code: 'MISSING_CRED_KEY',
          category: 'args',
          reason: 'Required `--key <cred_key>` is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const qs = new URLSearchParams({ cred_key: key })
        const data = await requestDashboard(conn, 'DELETE', `${controlApiPath('/credentials')}?${qs.toString()}`)
        return okResult(CONSOLE_CRED_DELETE_SPEC.id, data)
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )

  // 7. console.cred.check
  registry.register(
    CONSOLE_CRED_CHECK_SPEC,
    async (ctx) => {
      const env = resolveRemoteEnv(ctx, 'production')
      const key = getStringFlag(ctx.flags, 'key')?.trim().toLowerCase() || undefined
      const notify = ctx.flags.notify === undefined ? true : getBooleanFlag(ctx.flags, 'notify')
      const forceNotify = getBooleanFlag(ctx.flags, 'force-notify')
      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const data = (await requestDashboard(conn, 'POST', controlApiPath('/credentials/check'), {
          ...(key ? { cred_key: key } : {}),
          notify_feishu: notify,
          force_notify: forceNotify,
        })) as Record<string, unknown>
        const expiringSoon = extractExpiringSoonCredentials(
          data?.credentials ?? data?.results,
        )
        const notices =
          expiringSoon.length > 0
            ? [
                `${expiringSoon.length} Vault credential(s) expiring within ${CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS} days: ${expiringSoon.map((c) => `${c.cred_key} (${c.expired ? 'expired' : `${c.days_remaining}d left`})`).join(', ')}`,
              ]
            : []
        return okResult(
          CONSOLE_CRED_CHECK_SPEC.id,
          {
            ...data,
            expiring_soon: expiringSoon,
            expiring_soon_count: expiringSoon.length,
          },
          { notices },
        )
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )

  // 8. console.cred.exec
  registry.register(
    CONSOLE_CRED_EXEC_SPEC,
    async (ctx) => {
      if (
        process.env.AISAAS_BLOCK_CRED_EXEC === '1' ||
        process.env.AISAAS_EXECUTION_MODE === 'read_only'
      ) {
        throw new CliExecutionError({
          code: 'CRED_EXEC_BLOCKED_READ_ONLY',
          category: 'auth',
          reason:
            'Refusing to execute `console cred exec` in read-only mode (AISAAS_BLOCK_CRED_EXEC=1 or AISAAS_EXECUTION_MODE=read_only).',
          exitCode: EXIT_CODES.FORBIDDEN,
          hint: 'Run credentialed commands outside read-only analysis or replay sandboxes.',
        })
      }
      const env = resolveRemoteEnv(ctx, 'production')
      const rawKeys = getStringFlag(ctx.flags, 'keys')?.trim() ?? ''
      const keys = rawKeys
        ? Array.from(
            new Set(parseStringList(rawKeys).map((k) => k.trim().toLowerCase()).filter(Boolean)),
          )
        : []
      if (keys.length === 0) {
        throw new CliExecutionError({
          code: 'MISSING_CRED_KEYS',
          category: 'args',
          reason:
            'Required non-empty `--keys <cred_key[,cred_key2]>` is missing; full Vault dumps are rejected.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Specify explicit Vault credential keys, e.g. `--keys openseo_api_key`.',
        })
      }

      const cmd = getStringFlag(ctx.flags, 'cmd')?.trim()
      const argvFlagRaw = getStringFlag(ctx.flags, 'argv')?.trim()
      let parsedArgvFlag: string[] | undefined
      if (argvFlagRaw) {
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(argvFlagRaw)
        } catch {
          throw new CliExecutionError({
            code: 'INVALID_ARGV',
            category: 'args',
            reason: 'Flag `--argv` must be a valid JSON array of strings, e.g. `["curl","-sS","https://example.com"]`.',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        if (
          !Array.isArray(parsedJson) ||
          parsedJson.length === 0 ||
          parsedJson.some((item) => typeof item !== 'string') ||
          !parsedJson[0]?.trim()
        ) {
          throw new CliExecutionError({
            code: 'INVALID_ARGV',
            category: 'args',
            reason: 'Flag `--argv` must be a non-empty JSON string array starting with an executable name.',
            exitCode: EXIT_CODES.INVALID_ARGS,
          })
        }
        parsedArgvFlag = parsedJson as string[]
      }

      const positionalArgv = ctx.positionals.length > 0 ? [...ctx.positionals] : undefined
      const directArgv = parsedArgvFlag ?? positionalArgv
      const modeCount =
        (cmd ? 1 : 0) + (parsedArgvFlag ? 1 : 0) + (positionalArgv ? 1 : 0)
      if (modeCount > 1) {
        throw new CliExecutionError({
          code: 'CONFLICTING_EXEC_ARGS',
          category: 'args',
          reason: 'Pass only one of `--cmd "<command>"`, `--argv \'[...]\'`, or `-- <bin> [args...]`.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (!cmd && !directArgv) {
        throw new CliExecutionError({
          code: 'MISSING_CMD',
          category: 'args',
          reason: 'Required `--cmd "<command>"` or `-- <bin> [args...]` (or `--argv`) is missing.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const timeoutMs = parsePositiveInt(ctx.flags['timeout-ms'], 60_000)
      const keepConsoleToken =
        getBooleanFlag(ctx.flags, 'keep-console-token') ||
        keys.includes('aisaas_console_token')

      const conn = resolveDashboardConnection(ctx, env)!
      try {
        const resolved = (await requestDashboard(conn, 'POST', controlApiPath('/credentials/resolve'), {
          keys,
        })) as {
          env_vars?: Record<string, string>
          credentials?: Record<
            string,
            { payload?: Record<string, unknown>; env_vars?: Record<string, string> }
          >
        }
        const filterSafeEnvVars = (source: Record<string, string>): Record<string, string> => {
          const out: Record<string, string> = {}
          for (const [k, v] of Object.entries(source)) {
            const upper = k.trim().toUpperCase()
            if (BLOCKED_CRED_EXEC_ENV_KEYS.has(upper) || upper === 'PATH') {
              continue
            }
            if (typeof v === 'string' && v.length > 0) {
              out[k] = v
            }
          }
          return out
        }

        const mergedEnvVars: Record<string, string> = { ...(resolved?.env_vars ?? {}) }
        const credentialsMap =
          resolved?.credentials && typeof resolved.credentials === 'object'
            ? resolved.credentials
            : undefined
        const perKeySafeVars = new Map<string, Record<string, string>>()

        for (const reqKey of keys) {
          const credItem = credentialsMap?.[reqKey]
          const derived = deriveVaultCredentialEnvVars(reqKey, credItem)
          for (const [envKey, envVal] of Object.entries(derived)) {
            if (!(envKey in mergedEnvVars)) {
              mergedEnvVars[envKey] = envVal
            }
          }
          perKeySafeVars.set(reqKey, filterSafeEnvVars(derived))
        }

        const safeInjectedVars = filterSafeEnvVars(mergedEnvVars)
        const unresolvedKeys: string[] = []
        for (const reqKey of keys) {
          const safeForKey = perKeySafeVars.get(reqKey) ?? {}
          if (Object.keys(safeForKey).length > 0) continue

          if (credentialsMap) {
            const credItem = credentialsMap[reqKey]
            // Preserve compatibility with legacy single-key mocks that populate top-level
            // `resolved.env_vars` while omitting `credentials[key].env_vars`.
            const legacyTopLevelMock =
              credItem !== undefined &&
              credItem.env_vars === undefined &&
              keys.length === 1 &&
              Object.keys(safeInjectedVars).length > 0
            if (!legacyTopLevelMock) {
              unresolvedKeys.push(reqKey)
            }
          } else if (Object.keys(safeInjectedVars).length === 0) {
            unresolvedKeys.push(reqKey)
          }
        }

        if (unresolvedKeys.length > 0 || Object.keys(safeInjectedVars).length === 0) {
          const missingList = unresolvedKeys.length > 0 ? unresolvedKeys : keys
          throw new CliExecutionError({
            code: 'CRED_EXEC_UNRESOLVED_KEYS',
            category: 'capability',
            reason: `Requested Vault credential key(s) resolved to zero injectable environment variables: ${missingList.join(', ')}.`,
            exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
            hint: `Verify the key(s) exist and contain valid values via \`aisaaskit console cred list --env ${env} --json\`.`,
            data: {
              ok: false,
              requested_keys: keys,
              unresolved_keys: missingList,
              injected_vars: Object.keys(safeInjectedVars).sort(),
            },
          })
        }

        const childEnv: NodeJS.ProcessEnv = { ...process.env }
        for (const blockedKey of Object.keys(childEnv)) {
          if (BLOCKED_CRED_EXEC_ENV_KEYS.has(blockedKey.toUpperCase())) {
            delete childEnv[blockedKey]
          }
        }
        if (!keepConsoleToken) {
          for (const tokenKey of CONSOLE_BEARER_ENV_KEYS) {
            delete childEnv[tokenKey]
          }
        }
        Object.assign(childEnv, safeInjectedVars)

        const execBin = directArgv ? directArgv[0]! : 'bash'
        const execArgs = directArgv ? directArgv.slice(1) : ['-c', cmd!]
        const child = spawnSync(execBin, execArgs, {
          cwd: ctx.cwd,
          env: childEnv,
          encoding: 'utf8',
          shell: false,
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
        })

        const secretsToRedact = collectVaultSecretRedactions(
          {
            ...resolved,
            env_vars: { ...(resolved?.env_vars ?? {}), ...safeInjectedVars },
          },
          [conn.token],
        )
        const redactedStdout = redactCredExecOutput(child.stdout ?? '', secretsToRedact)
        const redactedStderr = redactCredExecOutput(child.stderr ?? '', secretsToRedact)
        const injectedVarNames = Object.keys(safeInjectedVars).sort()
        const errCode = (child.error as NodeJS.ErrnoException | undefined)?.code

        if (errCode === 'ETIMEDOUT') {
          throw new CliExecutionError({
            code: 'CRED_EXEC_TIMEOUT',
            category: 'execution',
            reason: `Child command timed out after ${timeoutMs}ms.`,
            exitCode: EXIT_CODES.TIMEOUT,
            retryable: true,
            data: {
              ok: false,
              exit_code: child.status ?? 124,
              timed_out: true,
              timeout_ms: timeoutMs,
              injected_vars: injectedVarNames,
              stdout: redactedStdout,
              stderr: redactedStderr,
            },
          })
        }

        if (child.error || child.status !== 0) {
          const exitCode = typeof child.status === 'number' && child.status !== 0 ? child.status : 1
          const errDetail = child.error
            ? redactCredExecOutput(child.error.message, secretsToRedact)
            : redactedStderr.trim().slice(-400) || `exit status ${exitCode}`
          throw new CliExecutionError({
            code: 'CRED_EXEC_COMMAND_FAILED',
            category: 'execution',
            reason: `Child command exited with code ${exitCode}: ${errDetail}`,
            exitCode: EXIT_CODES.EXECUTION_FAILED,
            data: {
              ok: false,
              exit_code: exitCode,
              injected_vars: injectedVarNames,
              stdout: redactedStdout,
              stderr: redactedStderr,
            },
          })
        }

        return okResult(CONSOLE_CRED_EXEC_SPEC.id, {
          ok: true,
          exit_code: 0,
          mode: directArgv ? 'argv' : 'bash',
          injected_vars: injectedVarNames,
          stdout: redactedStdout,
          stderr: redactedStderr,
        })
      } catch (err) {
        wrapDashboardError(err)
      }
    },
    { service: 'console', owner: 'builtin' },
  )
}
