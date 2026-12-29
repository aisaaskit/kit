import { resolve } from 'node:path'
import { EXIT_CODES, TargetEnvSchema, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, gateFailedResult, okResult } from '../../../core/envelope.js'
import { CommandRegistry } from '../../../core/registry.js'
import { inspectWranglerEnvironments } from './wrangler-jsonc.js'
import { executeEnvSecretsList, executeEnvSet } from './secrets.js'
import { syncPaddleSecretsToWrangler } from './paddle.js'
import { executeEnvDiff, runEnvCheck, runEnvCheckAsync } from './audit.js'
import { executeEnvProvision } from './provision.js'
const ENV_LIST_SPEC: CommandSpec = {
  id: 'project.env.list',
  path: ['project', 'env', 'list'],
  summary:
    'List configured Cloudflare environments, resource bindings (D1/R2/KV/Queues), and Cron triggers from wrangler.jsonc / wrangler.toml',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      config_path: { type: 'string' },
      environments: { type: 'array' },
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
  useWhen: ['Inspecting local, sandbox, and production resource bindings'],
  avoidWhen: [],
  examples: ['aisaaskit project env list --json', 'aisaaskit project env list --project my-app --json'],
}
const ENV_CHECK_SPEC: CommandSpec = {
  id: 'project.env.check',
  path: ['project', 'env', 'check'],
  summary: 'Validate environment isolation (blocks cross-env D1/R2/KV mixing and client bundle secret leaks)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      from: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Source environment for pairwise env-to-env comparison' },
      to: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment for pairwise env-to-env comparison' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      'remote-secrets': {
        type: 'boolean',
        description:
          'Query remote Cloudflare Worker secret names via wrangler secret list --format json (sandbox/production only; default false)',
      },
      'verify-paddle': {
        type: 'boolean',
        description:
          'Perform read-only Paddle catalog alignment verification (GET /prices/{priceId}?include=product) when PADDLE_API_KEY and PADDLE_*PRICE_ID are readable locally',
      },
      'probe-telemetry': {
        type: 'boolean',
        description:
          'Send 1 QA-tagged (utm_source=qa) probe event to the site /e endpoint and verify AISaaS Console receives it (sandbox/production only)',
      },
      'site-url': {
        type: 'string',
        description: 'Optional target site base URL override for --probe-telemetry (defaults to wrangler routes/PUBLIC_BASE_URL)',
      },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      passed: { type: 'boolean' },
      dashboard_binding_drift: { type: 'boolean' },
      findings: { type: 'array' },
      credentials_readiness: { type: 'object' },
      telemetry_readiness: { type: 'object' },
      telemetry_probe: { type: 'object' },
      paddle_catalog_check: { type: 'object' },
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
  useWhen: ['Running pre-deploy isolation and secret leakage checks before any push'],
  avoidWhen: [],
  examples: [
    'aisaaskit project env check --env sandbox --json',
    'aisaaskit project env check --env sandbox --remote-secrets --json',
    'aisaaskit project env check --env sandbox --verify-paddle --json',
    'aisaaskit project env check --project my-app --env production --json',
  ],
}

const ENV_SET_SPEC: CommandSpec = {
  id: 'project.env.set',
  path: ['project', 'env', 'set'],
  summary: 'Validate secret key & target --env, write local .env.<env> (0600) or push Cloudflare Worker secret via stdin (--remote) without echoing value',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      key: { type: 'string', description: 'UPPER_SNAKE_CASE secret key name (or positional 1)' },
      value: { type: 'string', description: 'Secret value (never echoed in output; or positional 2, or use --value-stdin / --stdin)' },
      'value-stdin': {
        type: 'boolean',
        description: 'Read secret value from stdin so it never appears in shell history or process argv',
      },
      stdin: {
        type: 'boolean',
        description: 'Alias for --value-stdin; read secret value from stdin so it never appears in shell history or process argv',
      },
      remote: {
        type: 'boolean',
        description: 'Push secret directly to Cloudflare Worker via wrangler secret put (stdin piped; requires --env sandbox|production and --yes for production)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
    required: ['env', 'key'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      key: { type: 'string' },
      masked: { type: 'string' },
      value_masked: { type: 'string' },
      value_length: { type: 'number' },
      dry_run: { type: 'boolean' },
      remote: { type: 'boolean' },
      remote_pushed: { type: 'boolean' },
      auth_fallback_used: { type: 'boolean' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['env.secret.write'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Setting an environment secret in local .env.<env> (mode 0600) or pushing a Cloudflare Worker secret with --remote'],
  avoidWhen: ['Committing secrets into git-tracked files or client bundles'],
  examples: [
    'aisaaskit project env set --env local --key OPENAI_API_KEY --value <secret> --json',
    'aisaaskit project env set --project my-app --env sandbox --key PADDLE_API_KEY --value <secret> --remote --json',
    'printf "%s" "$SECRET" | aisaaskit project env set --project my-app --env production --key PADDLE_API_KEY --value-stdin --remote --yes --json',
  ],
}

const ENV_SECRETS_SPEC: CommandSpec = {
  id: 'project.env.secrets',
  path: ['project', 'env', 'secrets'],
  summary: 'List configured secret KEY NAMES only (values strictly omitted/masked) from project .env* files, wrangler.jsonc, and optionally remote Cloudflare Worker secrets (--remote)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      remote: {
        type: 'boolean',
        description: 'Query remote Cloudflare Worker secret names via wrangler secret list --format json (requires --env sandbox|production)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      count: { type: 'number' },
      keys: { type: 'array', items: { type: 'string' } },
      sources: { type: 'array' },
      remote_secrets_checked: { type: 'boolean' },
      remote_secret_names: { type: 'array', items: { type: 'string' } },
      auth_fallback_used: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['env.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Auditing which secret key names are configured locally or remotely without ever exposing secret values'],
  avoidWhen: [],
  examples: [
    'aisaaskit project env secrets --json',
    'aisaaskit project env secrets --project my-app --env sandbox --json',
    'aisaaskit project env secrets --project my-app --env sandbox --remote --json',
  ],
}

const ENV_SECRETS_SYNC_SPEC: CommandSpec = {
  id: 'project.env.secrets-sync',
  path: ['project', 'env', 'secrets-sync'],
  summary:
    'Read provider credentials from Console Vault in-memory and pipe them directly to `wrangler secret bulk` via stdin (zero temp files on disk), optionally provisioning Paddle product/price IDs from server/commerce.ts',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target remote Cloudflare Worker environment',
      },
      provider: {
        type: 'string',
        enum: ['paddle'],
        description: 'Secret provider to sync from Console Vault (currently: paddle)',
      },
      'provision-catalog': {
        type: 'boolean',
        description:
          'When true, parse server/commerce.ts plans, idempotently ensure Paddle product/prices exist, and bind PADDLE_*_PRICE_ID secrets in the same stdin bulk sync',
      },
      'vault-env': {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Console Vault environment to resolve credentials from (default: production)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
    required: ['env', 'provider'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      env: { type: 'string' },
      vault_env: { type: 'string' },
      dry_run: { type: 'boolean' },
      values_masked: { type: 'boolean' },
      zero_temp_files: { type: 'boolean' },
      vault_keys: { type: 'array', items: { type: 'string' } },
      synced_keys: { type: 'array', items: { type: 'string' } },
      secret_count: { type: 'number' },
      skipped_optional_keys: { type: 'array', items: { type: 'string' } },
      provision_catalog: { type: 'boolean' },
      catalog: { type: 'object' },
      auth_fallback_used: { type: 'boolean' },
      cloudflare_plan: { type: 'object' },
    },
  },
  effects: { local: 'read', remote: 'write' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['env.secrets.sync'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Syncing Paddle Sandbox or Live credentials from Console Vault into Cloudflare Worker secrets via stdin without writing temporary JSON files',
    'Provisioning Paddle Sandbox product/price IDs from server/commerce.ts and binding them directly to a Worker',
  ],
  avoidWhen: ['Local development (use .dev.vars or .env.local)'],
  examples: [
    'aisaaskit project env secrets-sync --project my-app --env sandbox --provider paddle --dry-run --json',
    'aisaaskit project env secrets-sync --project my-app --env sandbox --provider paddle --json',
    'aisaaskit project env secrets-sync --project my-app --env sandbox --provider paddle --provision-catalog --json',
    'aisaaskit project env secrets-sync --project my-app --env production --provider paddle --yes --json',
  ],
}

const ENV_DIFF_SPEC: CommandSpec = {
  id: 'project.env.diff',
  path: ['project', 'env', 'diff'],
  summary:
    'Diff required env keys in .env.example (or .dev.vars.example) / aisaas.config.ts against target --env file and report missing/extra keys (read-only)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      from: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Source environment for pairwise env-to-env comparison' },
      to: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment for pairwise env-to-env comparison' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
      example: {
        type: 'string',
        description: 'Path to example env file (defaults to .env.example, falling back to .dev.vars.example)',
      },
      'remote-secrets': {
        type: 'boolean',
        description:
          'Query remote Cloudflare Worker secret names via wrangler secret list --format json (sandbox/production only; default false) so deployed Worker secrets count as configured',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      in_sync: { type: 'boolean' },
      missing_keys: { type: 'array', items: { type: 'string' } },
      optional_keys: { type: 'array', items: { type: 'string' } },
      optional_missing_keys: { type: 'array', items: { type: 'string' } },
      required_any: { type: 'array' },
      extra_keys: { type: 'array', items: { type: 'string' } },
      wrangler_var_keys: { type: 'array', items: { type: 'string' } },
      environments_diff: { type: 'object' },
      remote_secrets_checked: { type: 'boolean' },
      remote_secret_names: { type: 'array', items: { type: 'string' } },
      auth_fallback_used: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['env.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Checking for missing or undocumented environment keys before deploying or running locally'],
  avoidWhen: [],
  examples: [
    'aisaaskit project env diff --env local --json',
    'aisaaskit project env diff --project my-app --env sandbox --json',
    'aisaaskit project env diff --project my-app --env sandbox --remote-secrets --json',
  ],
}
const ENV_PROVISION_SPEC: CommandSpec = {
  id: 'project.env.provision',
  path: ['project', 'env', 'provision'],
  summary:
    'Ensure Cloudflare D1 databases, R2 buckets, KV namespaces, and Queues exist for sandbox/production, patch placeholder IDs in wrangler config, and optionally sync Paddle Sandbox secrets from Console Vault (--with-paddle-sandbox)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['sandbox', 'production'], description: 'Target remote Cloudflare environment' },
      'with-paddle-sandbox': {
        type: 'boolean',
        description:
          'When --env sandbox, also sync Paddle Sandbox secrets from Console Vault via `wrangler secret bulk` stdin (zero temp files)',
      },
      'provision-catalog': {
        type: 'boolean',
        description:
          'When combined with --with-paddle-sandbox, also provision/bind Paddle Sandbox product & price IDs from server/commerce.ts',
      },
      'vault-env': {
        type: 'string',
        enum: ['production', 'sandbox'],
        description: 'Console Vault environment when --with-paddle-sandbox is set (default: production)',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      config: { type: 'string', description: 'Optional wrangler config file path override' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      wrangler_config_path: { type: 'string' },
      d1_to_create: { type: 'array' },
      r2_to_create: { type: 'array' },
      kv_to_create: { type: 'array' },
      kv_provisioned: { type: 'array' },
      kv_existing: { type: 'array' },
      queues_to_create: { type: 'array' },
      queues_provisioned: { type: 'array' },
      queues_existing: { type: 'array' },
      patched_config: { type: 'boolean' },
      paddle_sandbox_sync: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['env.provision'],
  confirmation: 'production',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Provisioning missing D1 databases, R2 buckets, KV namespaces, and Queues and patching wrangler.jsonc before first remote migration or deploy',
  ],
  avoidWhen: ['Local development (use local D1 via `aisaaskit project db migrate --env local`)'],
  examples: [
    'aisaaskit project env provision --env sandbox --dry-run --json',
    'aisaaskit project env provision --project my-app --env sandbox --json',
    'aisaaskit project env provision --project my-app --env sandbox --with-paddle-sandbox --json',
    'aisaaskit project env provision --project my-app --env production --dry-run --json',
  ],
}
export function registerEnvService(registry: CommandRegistry): void {
  registry.register(
    ENV_LIST_SPEC,
    (ctx) => {
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const { configPath, environments } = inspectWranglerEnvironments(dir, configOverride)
      return okResult(ENV_LIST_SPEC.id, {
        config_path: configPath,
        environments: environments.map((e) => ({
          env: e.env,
          worker_name: e.worker_name,
          d1_ids: e.d1_ids,
          r2_buckets: e.r2_buckets,
          kv_ids: e.kv_ids,
          queues: e.queues,
          queue_bindings: e.queue_bindings,
          crons: e.crons,
          vars_keys: e.vars_keys,
        })),
      })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    ENV_CHECK_SPEC,
    async (ctx) => {
      const envRaw = getStringFlag(ctx.flags, 'env')
      const parsedEnv = TargetEnvSchema.safeParse(envRaw)
      if (!parsedEnv.success) {
        throw new CliExecutionError({
          code: 'MISSING_OR_INVALID_ENV',
          category: 'args',
          reason: 'env check requires explicit --env <local|sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const remoteSecrets = getBooleanFlag(ctx.flags, 'remote-secrets')
      const verifyPaddle = getBooleanFlag(ctx.flags, 'verify-paddle')
      const probeTelemetry = getBooleanFlag(ctx.flags, 'probe-telemetry')
      if (remoteSecrets && parsedEnv.data === 'local') {
        throw new CliExecutionError({
          code: 'REMOTE_NOT_SUPPORTED_FOR_LOCAL',
          category: 'args',
          reason: 'env check --remote-secrets is only supported with --env sandbox or --env production.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      if (probeTelemetry && parsedEnv.data === 'local') {
        throw new CliExecutionError({
          code: 'PROBE_TELEMETRY_NOT_SUPPORTED_FOR_LOCAL',
          category: 'args',
          reason: 'env check --probe-telemetry is only supported with --env sandbox or --env production.',
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }
      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const result =
        verifyPaddle || probeTelemetry
          ? await runEnvCheckAsync(dir, parsedEnv.data, {
              remoteSecrets,
              verifyPaddle,
              probeTelemetry,
              projectId: getStringFlag(ctx.flags, 'project') ?? ctx.project,
              siteUrl: getStringFlag(ctx.flags, 'site-url'),
              flags: ctx.flags,
              configPath: configOverride,
            })
          : runEnvCheck(dir, parsedEnv.data, { remoteSecrets, configPath: configOverride })
      if (!result.passed) {
        return gateFailedResult(
          ENV_CHECK_SPEC.id,
          result,
          `Environment isolation check failed with ${result.findings.length} finding(s).`,
          'ENV_ISOLATION_FAILED',
          'Ensure D1/R2/KV/Queue IDs are distinct across local/sandbox/production and no secrets exist in client bundles.',
        )
      }
      const notices = result.findings.map((f) => f.message)
      if (result.credentials_readiness?.paddle_key_prefix_notice) {
        notices.push(result.credentials_readiness.paddle_key_prefix_notice)
      }
      if (result.credentials_readiness?.auth_fallback_used) {
        notices.push(
          'Automatically retried Wrangler without CLOUDFLARE_API_TOKEN using local Wrangler OAuth session.',
        )
      }
      const inconclusive =
        result.preview_only ||
        Boolean(result.paddle_catalog_check && !result.paddle_catalog_check.checked)
      return okResult(ENV_CHECK_SPEC.id, result, {
        verdict: inconclusive ? 'inconclusive' : 'passed',
        notices,
      })
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    ENV_SET_SPEC,
    (ctx) => executeEnvSet(ctx, ENV_SET_SPEC.id),
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    ENV_SECRETS_SPEC,
    (ctx) => executeEnvSecretsList(ctx, ENV_SECRETS_SPEC.id),
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    ENV_SECRETS_SYNC_SPEC,
    async (ctx) => {
      const envRaw = ctx.env ?? getStringFlag(ctx.flags, 'env')
      if (envRaw !== 'sandbox' && envRaw !== 'production') {
        throw new CliExecutionError({
          code: 'MISSING_OR_INVALID_ENV',
          category: 'args',
          reason: 'project env secrets-sync requires explicit --env <sandbox|production>.',
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project env secrets-sync --env sandbox --provider paddle --json',
        })
      }

      const providerRaw = (getStringFlag(ctx.flags, 'provider') ?? '').trim().toLowerCase()
      if (providerRaw !== 'paddle') {
        throw new CliExecutionError({
          code: 'UNSUPPORTED_SECRET_PROVIDER',
          category: 'args',
          reason: `Unsupported --provider "${providerRaw}". Supported providers: paddle.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Example: aisaaskit project env secrets-sync --env sandbox --provider paddle --json',
        })
      }

      const vaultEnvRaw = (getStringFlag(ctx.flags, 'vault-env') ?? 'production').trim().toLowerCase()
      if (vaultEnvRaw !== 'production' && vaultEnvRaw !== 'sandbox') {
        throw new CliExecutionError({
          code: 'INVALID_VAULT_ENV',
          category: 'args',
          reason: `Invalid --vault-env "${vaultEnvRaw}". Expected "production" or "sandbox".`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
      const configOverride = getStringFlag(ctx.flags, 'config')
      const provisionCatalog = getBooleanFlag(ctx.flags, 'provision-catalog')

      const syncResult = await syncPaddleSecretsToWrangler({
        dir,
        cwd: ctx.cwd,
        env: envRaw,
        vaultEnv: vaultEnvRaw,
        configOverride,
        provisionCatalog,
        dryRun: ctx.dryRun,
        yes: ctx.yes,
        flags: ctx.flags,
      })

      const { notices, ...data } = syncResult
      return okResult(
        ENV_SECRETS_SYNC_SPEC.id,
        {
          dir,
          ...data,
        },
        { verdict: 'passed', notices },
      )
    },
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    ENV_DIFF_SPEC,
    (ctx) => executeEnvDiff(ctx, ENV_DIFF_SPEC.id),
    { service: 'project', owner: 'builtin' },
  )

  registry.register(
    ENV_PROVISION_SPEC,
    (ctx) => executeEnvProvision(ctx, ENV_PROVISION_SPEC.id),
    { service: 'project', owner: 'builtin' },
  )
}
