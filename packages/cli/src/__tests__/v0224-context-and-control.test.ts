import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  applyContextProfileToEnv,
  resolveBootstrapContext,
  runCli,
} from '../index.js'
import {
  PROD_D1_PLACEHOLDER,
  SANDBOX_D1_PLACEHOLDER,
} from '../services/console/console.js'

const tempDirs: string[] = []
const savedEnv = {
  AISAAS_HOME_DIR: process.env.AISAAS_HOME_DIR,
  AISAAS_CONTEXT: process.env.AISAAS_CONTEXT,
  AISAAS_WRANGLER_BIN: process.env.AISAAS_WRANGLER_BIN,
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function restoreEnv(): void {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

function createDashboardSourceFixture(baseDir: string): string {
  const srcDir = join(baseDir, 'dashboard-source')
  mkdirSync(join(srcDir, '.git'), { recursive: true })
  mkdirSync(join(srcDir, 'node_modules', 'pkg'), { recursive: true })
  mkdirSync(join(srcDir, '.wrangler'), { recursive: true })
  mkdirSync(join(srcDir, 'dist'), { recursive: true })
  mkdirSync(join(srcDir, 'src', 'worker'), { recursive: true })

  writeFileSync(join(srcDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  writeFileSync(join(srcDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}\n', 'utf8')
  writeFileSync(join(srcDir, '.wrangler', 'state.json'), '{}\n', 'utf8')
  writeFileSync(join(srcDir, 'dist', 'bundle.js'), '// built\n', 'utf8')
  writeFileSync(join(srcDir, 'src', 'worker', 'index.ts'), 'export default { fetch() { return new Response("ok") } }\n', 'utf8')
  writeFileSync(join(srcDir, 'package.json'), JSON.stringify({ name: 'aisaas-dashboard', private: true }, null, 2), 'utf8')

  // Include JSONC comments, trailing commas, upstream example.test & aisaaskit.app routes, hardcoded D1 IDs, and internal service binding
  const wranglerJsonc = `{
  // Upstream Control Plane Wrangler config
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "aisaas-dashboard-sandbox",
  "main": "src/worker/index.ts",
  "workers_dev": true,
  "routes": [
    { "pattern": "dashboard-sandbox.aisaaskit.app", "custom_domain": true },
    { "pattern": "console-sandbox.example.test", "custom_domain": true },
  ],
  "vars": {
    "DASHBOARD_ENV": "sandbox",
    "DOCS_URL": "https://docs.example.com/setup",
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "aisaas-dashboard-sandbox",
      "database_id": "8ddbae8a-0c6d-46bf-a9dc-0780fb41ac2f",
      "migrations_dir": "database/migrations",
    },
  ],
  "r2_buckets": [
    {
      "binding": "ARTIFACTS",
      "bucket_name": "aisaas-dashboard-artifacts-sandbox",
    },
  ],
  "env": {
    "production": {
      "name": "aisaas-dashboard",
      "routes": [
        { "pattern": "dashboard.aisaaskit.app", "custom_domain": true },
        { "pattern": "console.aisaaskit.app", "custom_domain": true },
      ],
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "aisaas-dashboard-prod",
          "database_id": "2ad9ca1f-6e4b-40ce-bfb5-883c90744a3e",
          "migrations_dir": "database/migrations",
        },
      ],
      "r2_buckets": [
        {
          "binding": "ARTIFACTS",
          "bucket_name": "aisaas-dashboard-artifacts-prod",
        },
      ],
      "services": [
        {
          "binding": "LEGACY_DASHBOARD",
          "service": "legacy-dashboard",
        },
      ],
    },
  },
}
`
  writeFileSync(join(srcDir, 'wrangler.jsonc'), wranglerJsonc, 'utf8')
  return srcDir
}

afterEach(() => {
  restoreEnv()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.24 Multi-Context Config Management (context) & Self-Hosted Control Plane (control)', () => {
  describe('1. context add / list / show / use / remove', () => {
    it('manages contexts with 0600 permissions, strict token masking, validation, and active switching', async () => {
      const home = makeTempDir('aisaas-ctx-home-')
      process.env.AISAAS_HOME_DIR = home

      // Initially empty, no legacy fallback
      const emptyList = await runCli(['console', 'profile', 'list', '--json'])
      expect(emptyList.exitCode).toBe(EXIT_CODES.OK)
      const emptyData = JSON.parse(emptyList.stdout).data as {
        active_context: string | null
        count: number
        contexts: unknown[]
        legacy_fallback: { present: boolean; prod_env: boolean; sandbox_env: boolean }
      }
      expect(emptyData.active_context).toBeNull()
      expect(emptyData.count).toBe(0)
      expect(emptyData.legacy_fallback.present).toBe(false)

      // Add a legacy prod.env to verify fallback detection
      const configDir = join(home, '.config', 'aisaas')
      mkdirSync(configDir, { recursive: true })
      writeFileSync(join(configDir, 'prod.env'), 'AISAAS_DASHBOARD_URL=https://legacy.example.com\n', 'utf8')

      // Add first context -> auto-activates & writes config.json with 0600
      const longSecret = 'tok_live_supersecret_998877665544'
      const addProd = await runCli([
        'console',
        'profile',
        'add',
        'prod',
        '--url',
        'https://dashboard.acme.com/',
        '--workspace',
        'acme',
        '--env',
        'production',
        '--adapter',
        'cloudflare',
        '--token',
        longSecret,
        '--json',
      ])
      expect(addProd.exitCode).toBe(EXIT_CODES.OK)
      expect(addProd.stdout).not.toContain(longSecret)

      const addProdData = JSON.parse(addProd.stdout).data as {
        config_path: string
        active_context: string
        activated: boolean
        context: Record<string, unknown>
      }
      expect(addProdData.active_context).toBe('prod')
      expect(addProdData.activated).toBe(true)
      expect(addProdData.context.dashboard_url).toBe('https://dashboard.acme.com')
      expect(addProdData.context.workspace).toBe('acme')
      expect(addProdData.context.has_token).toBe(true)
      expect(addProdData.context.token_preview).toBe('tok_live...')
      expect(addProdData.context.token).toBeUndefined()

      // Verify 0600 permissions on config.json
      const mode = statSync(addProdData.config_path).mode & 0o777
      expect(mode).toBe(0o600)

      // Add second context with short token (<= 12 chars -> "****") without --use -> keeps prod active
      const shortSecret = 'short123'
      const addStaging = await runCli([
        'console',
        'profile',
        'add',
        'staging',
        '--url',
        'https://staging.acme.com',
        '--env',
        'sandbox',
        '--token',
        shortSecret,
        '--json',
      ])
      expect(addStaging.exitCode).toBe(EXIT_CODES.OK)
      expect(addStaging.stdout).not.toContain(shortSecret)
      const addStagingData = JSON.parse(addStaging.stdout).data as {
        active_context: string
        activated: boolean
        context: Record<string, unknown>
      }
      expect(addStagingData.active_context).toBe('prod')
      expect(addStagingData.activated).toBe(false)
      expect(addStagingData.context.has_token).toBe(true)
      expect(addStagingData.context.token_preview).toBe('****')
      expect(addStagingData.context.token).toBeUndefined()

      // Add third context with --use and no token -> switches active immediately
      const addLocal = await runCli([
        'console',
        'profile',
        'add',
        'local-dev',
        '--url',
        'http://127.0.0.1:8787',
        '--env',
        'local',
        '--use',
        '--json',
      ])
      expect(addLocal.exitCode).toBe(EXIT_CODES.OK)
      const addLocalData = JSON.parse(addLocal.stdout).data as {
        active_context: string
        activated: boolean
        context: Record<string, unknown>
      }
      expect(addLocalData.active_context).toBe('local-dev')
      expect(addLocalData.activated).toBe(true)
      expect(addLocalData.context.has_token).toBe(false)
      expect(addLocalData.context.token_preview).toBeNull()

      // context list masks all tokens and reports legacy fallback
      const listRes = await runCli(['console', 'profile', 'list', '--json'])
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      expect(listRes.stdout).not.toContain(longSecret)
      expect(listRes.stdout).not.toContain(shortSecret)
      const listData = JSON.parse(listRes.stdout).data as {
        active_context: string
        count: number
        contexts: Array<{ name: string; active: boolean; has_token: boolean; token_preview: string | null; token?: string }>
        legacy_fallback: { present: boolean; prod_env: boolean; sandbox_env: boolean }
      }
      expect(listData.active_context).toBe('local-dev')
      expect(listData.count).toBe(3)
      expect(listData.legacy_fallback).toEqual({ present: true, prod_env: true, sandbox_env: false })
      for (const c of listData.contexts) {
        expect(c.token).toBeUndefined()
      }

      // context show (default active) and context show prod (named)
      const showActive = await runCli(['console', 'profile', 'show', '--json'])
      expect(showActive.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(showActive.stdout).data.context.name).toBe('local-dev')

      const showProd = await runCli(['console', 'profile', 'show', 'prod', '--json'])
      expect(showProd.exitCode).toBe(EXIT_CODES.OK)
      expect(showProd.stdout).not.toContain(longSecret)
      const showProdData = JSON.parse(showProd.stdout).data as {
        active: boolean
        context: { name: string; has_token: boolean; token_preview: string; token?: string }
      }
      expect(showProdData.active).toBe(false)
      expect(showProdData.context.token_preview).toBe('tok_live...')
      expect(showProdData.context.token).toBeUndefined()

      // context use prod
      const useProd = await runCli(['console', 'profile', 'use', 'prod', '--json'])
      expect(useProd.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(useProd.stdout).data.active_context).toBe('prod')

      // context use nonexistent -> CONTEXT_NOT_FOUND (INVALID_ARGS)
      const useMissing = await runCli(['console', 'profile', 'use', 'does-not-exist', '--json'])
      expect(useMissing.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(useMissing.stdout).error.code).toBe('CONTEXT_NOT_FOUND')

      // Validation: bad name & bad URL
      const badName = await runCli([
        'console',
        'profile',
        'add',
        '../escape',
        '--url',
        'https://ok.example.com',
        '--json',
      ])
      expect(badName.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badName.stdout).error.code).toBe('INVALID_CONTEXT_NAME')

      const badUrl = await runCli([
        'console',
        'profile',
        'add',
        'good-name',
        '--url',
        'ftp://unsupported.example.com',
        '--json',
      ])
      expect(badUrl.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badUrl.stdout).error.code).toBe('INVALID_DASHBOARD_URL')

      // context remove active context clears active_context
      const removeProd = await runCli(['console', 'profile', 'remove', 'prod', '--json'])
      expect(removeProd.exitCode).toBe(EXIT_CODES.OK)
      const removeData = JSON.parse(removeProd.stdout).data as {
        removed: string
        cleared_active: boolean
        active_context: string | null
        remaining_count: number
      }
      expect(removeData.removed).toBe('prod')
      expect(removeData.cleared_active).toBe(true)
      expect(removeData.active_context).toBeNull()
      expect(removeData.remaining_count).toBe(2)

      // Removing missing context -> CONTEXT_NOT_FOUND
      const removeMissing = await runCli(['console', 'profile', 'remove', 'prod', '--json'])
      expect(removeMissing.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(removeMissing.stdout).error.code).toBe('CONTEXT_NOT_FOUND')
    })
  })

  describe('2. resolveBootstrapContext() precedence & env application', () => {
    it('enforces --context > AISAAS_CONTEXT > active_context > legacy fallback and respects caller env overrides', async () => {
      const home = makeTempDir('aisaas-bootstrap-home-')
      process.env.AISAAS_HOME_DIR = home

      // Without config.json -> returns none (legacy fallback)
      const noCfg = resolveBootstrapContext({ argv: ['project', 'list'], env: {}, homeDir: home })
      expect(noCfg.source).toBe('none')
      expect(noCfg.profile).toBeNull()

      // Seed three contexts
      await runCli([
        'console',
        'profile',
        'add',
        'prod',
        '--url',
        'https://prod.example.com',
        '--workspace',
        'prod-ws',
        '--token',
        'tok_prod_secret_123456',
        '--use',
        '--json',
      ])
      await runCli([
        'console',
        'profile',
        'add',
        'staging',
        '--url',
        'https://staging.example.com',
        '--workspace',
        'stage-ws',
        '--token',
        'tok_stage_secret_123456',
        '--json',
      ])
      await runCli([
        'console',
        'profile',
        'add',
        'canary',
        '--url',
        'https://canary.example.com',
        '--workspace',
        'canary-ws',
        '--token',
        'tok_canary_secret_123456',
        '--json',
      ])

      // 1. Default -> active_context ("prod")
      const rActive = resolveBootstrapContext({ argv: ['project', 'list'], env: {}, homeDir: home })
      expect(rActive.source).toBe('active_context')
      expect(rActive.profile?.name).toBe('prod')

      // 2. AISAAS_CONTEXT overrides active_context
      const rEnv = resolveBootstrapContext({
        argv: ['project', 'list'],
        env: { AISAAS_CONTEXT: 'staging' },
        homeDir: home,
      })
      expect(rEnv.source).toBe('env')
      expect(rEnv.profile?.name).toBe('staging')

      // 3. --context flag overrides both AISAAS_CONTEXT and active_context
      const rFlag = resolveBootstrapContext({
        argv: ['project', 'list', '--context', 'canary'],
        env: { AISAAS_CONTEXT: 'staging' },
        homeDir: home,
      })
      expect(rFlag.source).toBe('flag')
      expect(rFlag.profile?.name).toBe('canary')

      // Also supports --context=<name> syntax
      const rFlagEq = resolveBootstrapContext({
        argv: ['--context=staging', 'project', 'list'],
        env: { AISAAS_CONTEXT: 'prod' },
        homeDir: home,
      })
      expect(rFlagEq.source).toBe('flag')
      expect(rFlagEq.profile?.name).toBe('staging')

      // 4. Applying profile populates unset env vars, but NEVER overwrites explicit caller env vars
      const cleanEnv: NodeJS.ProcessEnv = {}
      applyContextProfileToEnv(rFlag.profile!, cleanEnv)
      expect(cleanEnv.AISAAS_DASHBOARD_URL).toBe('https://canary.example.com')
      expect(cleanEnv.AISAAS_CONTROL_URL).toBe('https://canary.example.com')
      expect(cleanEnv.AISAAS_WORKSPACE).toBe('canary-ws')
      expect(cleanEnv.AISAAS_CONTROL_TOKEN).toBe('tok_canary_secret_123456')
      expect(cleanEnv.DASHBOARD_API_TOKEN).toBe('tok_canary_secret_123456')

      const callerOverrideEnv: NodeJS.ProcessEnv = {
        AISAAS_DASHBOARD_URL: 'https://override.example.com',
        AISAAS_WORKSPACE: 'override-ws',
        DASHBOARD_API_TOKEN: 'caller_explicit_token',
      }
      applyContextProfileToEnv(rFlag.profile!, callerOverrideEnv)
      expect(callerOverrideEnv.AISAAS_DASHBOARD_URL).toBe('https://override.example.com')
      expect(callerOverrideEnv.AISAAS_CONTROL_URL).toBe('https://override.example.com')
      expect(callerOverrideEnv.AISAAS_WORKSPACE).toBe('override-ws')
      expect(callerOverrideEnv.DASHBOARD_API_TOKEN).toBe('caller_explicit_token')
      expect(callerOverrideEnv.AISAAS_CONTROL_TOKEN).toBe('caller_explicit_token')
    })
  })

  describe('3. control init / status / deploy', () => {
    it('scaffolds self-hosted control plane from local source, sanitizes wrangler.jsonc, supports --dry-run, and refuses non-empty dir', async () => {
      const workRoot = makeTempDir('aisaas-ctrl-init-')
      const srcDir = createDashboardSourceFixture(workRoot)
      const dryDest = join(workRoot, 'dry-preview')

      // --dry-run creates nothing
      const dryRes = await runCli(
        [
          'console',
          'init',
          dryDest,
          '--name',
          'acme-ctrl',
          '--source',
          srcDir,
          '--dry-run',
          '--json',
        ],
        { cwd: workRoot },
      )
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryData = JSON.parse(dryRes.stdout).data as {
        dry_run: boolean
        dir: string
        adapter: string
        next_steps: string[]
      }
      expect(dryData.dry_run).toBe(true)
      expect(dryData.adapter).toBe('cloudflare')
      expect(dryData.next_steps.length).toBeGreaterThan(0)
      expect(existsSync(dryDest)).toBe(false)

      // Real init without custom domains -> strips upstream example.test & aisaaskit.app routes + D1 IDs
      const destNoDomain = join(workRoot, 'acme-ctrl')
      const initRes = await runCli(
        [
          'console',
          'init',
          destNoDomain,
          '--name',
          'acme-ctrl',
          '--source',
          srcDir,
          '--json',
        ],
        { cwd: workRoot },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const initData = JSON.parse(initRes.stdout).data as {
        dir: string
        config_path: string
        adapter: string
        next_steps: string[]
      }
      expect(initData.dir).toBe(destNoDomain)
      expect(initData.adapter).toBe('cloudflare')
      expect(existsSync(initData.config_path)).toBe(true)
      expect(existsSync(join(destNoDomain, '.dev.vars.example'))).toBe(true)
      expect(existsSync(join(destNoDomain, 'src', 'worker', 'index.ts'))).toBe(true)
      // Excluded directories must not be copied
      expect(existsSync(join(destNoDomain, '.git'))).toBe(false)
      expect(existsSync(join(destNoDomain, 'node_modules'))).toBe(false)
      expect(existsSync(join(destNoDomain, '.wrangler'))).toBe(false)
      expect(existsSync(join(destNoDomain, 'dist'))).toBe(false)

      // Verify sanitized wrangler.jsonc
      const patchedRaw = readFileSync(join(destNoDomain, 'wrangler.jsonc'), 'utf8')
      expect(patchedRaw).not.toContain('example.test')
      expect(patchedRaw).not.toContain('aisaaskit.app')
      expect(patchedRaw).not.toContain('8ddbae8a-0c6d-46bf-a9dc-0780fb41ac2f')
      expect(patchedRaw).not.toContain('2ad9ca1f-6e4b-40ce-bfb5-883c90744a3e')
      expect(patchedRaw).not.toContain('legacy-dashboard')
      const patched = JSON.parse(patchedRaw)
      expect(patched.name).toBe('acme-ctrl-sandbox')
      expect(patched.routes).toBeUndefined()
      expect(patched.workers_dev).toBe(true)
      expect(patched.d1_databases[0].database_id).toBe(SANDBOX_D1_PLACEHOLDER)
      expect(patched.d1_databases[0].database_name).toBe('acme-ctrl-sandbox')
      expect(patched.r2_buckets[0].bucket_name).toBe('acme-ctrl-artifacts-sandbox')
      expect(patched.vars.DOCS_URL).toBe('https://docs.example.com/setup')
      expect(patched.env.production.name).toBe('acme-ctrl')
      expect(patched.env.production.routes).toBeUndefined()
      expect(patched.env.production.d1_databases[0].database_id).toBe(PROD_D1_PLACEHOLDER)
      expect(patched.env.production.d1_databases[0].database_name).toBe('acme-ctrl-prod')
      expect(patched.env.production.r2_buckets[0].bucket_name).toBe('acme-ctrl-artifacts-prod')
      expect(patched.env.production.services).toBeUndefined()

      // Verify control.config.json & .dev.vars.example
      const ctrlCfg = JSON.parse(readFileSync(initData.config_path, 'utf8'))
      expect(ctrlCfg).toMatchObject({
        schema_version: 1,
        name: 'acme-ctrl',
        adapter: 'cloudflare',
        domain: null,
        sandbox_domain: null,
        workspace_mode: 'self-hosted',
      })
      const devVars = readFileSync(join(destNoDomain, '.dev.vars.example'), 'utf8')
      expect(devVars).toContain('DASHBOARD_API_TOKEN=')
      expect(devVars).toContain('BOOTSTRAP_OWNER_EMAIL=')
      expect(devVars).toContain('GOOGLE_CLIENT_ID=')
      expect(devVars).toContain('GOOGLE_CLIENT_SECRET=')

      // Refuses overwriting non-empty directory
      const overwriteRes = await runCli(
        ['console', 'init', destNoDomain, '--name', 'acme-ctrl', '--source', srcDir, '--json'],
        { cwd: workRoot },
      )
      expect(overwriteRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect(JSON.parse(overwriteRes.stdout).error.code).toBe('TARGET_DIR_NOT_EMPTY')

      // Real init WITH custom --domain & --sandbox-domain
      const destCustomDomain = join(workRoot, 'acme-custom')
      const customRes = await runCli(
        [
          'console',
          'init',
          destCustomDomain,
          '--name',
          'acme-custom',
          '--domain',
          'ctrl.acme.io',
          '--sandbox-domain',
          'ctrl-sbx.acme.io',
          '--source',
          srcDir,
          '--json',
        ],
        { cwd: workRoot },
      )
      expect(customRes.exitCode).toBe(EXIT_CODES.OK)
      const customWrangler = JSON.parse(
        readFileSync(join(destCustomDomain, 'wrangler.jsonc'), 'utf8'),
      )
      expect(customWrangler.routes).toEqual([{ pattern: 'ctrl-sbx.acme.io', custom_domain: true }])
      expect(customWrangler.env.production.routes).toEqual([
        { pattern: 'ctrl.acme.io', custom_domain: true },
      ])
    })

    it('control status detects REPLACE_WITH_* blockers vs provisioned bindings, and control deploy enforces plan, gate, adapter, and --register-context', async () => {
      const home = makeTempDir('aisaas-ctrl-deploy-home-')
      process.env.AISAAS_HOME_DIR = home
      const workRoot = makeTempDir('aisaas-ctrl-deploy-')
      const srcDir = createDashboardSourceFixture(workRoot)
      const ctrlDir = join(workRoot, 'my-ctrl')

      const initRes = await runCli(
        [
          'console',
          'init',
          ctrlDir,
          '--name',
          'my-ctrl',
          '--domain',
          'ctrl.example.org',
          '--sandbox-domain',
          'ctrl-sbx.example.org',
          '--source',
          srcDir,
          '--json',
        ],
        { cwd: workRoot },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // 1. control status sees placeholder D1 blockers
      const statusBlocked = await runCli(['console', 'status', '--dir', ctrlDir, '--env', 'sandbox', '--json'])
      expect(statusBlocked.exitCode).toBe(EXIT_CODES.OK)
      const statusBlockedData = JSON.parse(statusBlocked.stdout).data as {
        ready: boolean
        has_placeholder_d1: boolean
        worker_name: string
        domains: string[]
        blockers: string[]
      }
      expect(statusBlockedData.ready).toBe(false)
      expect(statusBlockedData.has_placeholder_d1).toBe(true)
      expect(statusBlockedData.worker_name).toBe('my-ctrl-sandbox')
      expect(statusBlockedData.domains).toEqual(['ctrl-sbx.example.org'])
      expect(statusBlockedData.blockers.length).toBeGreaterThan(0)

      // 2. control deploy --dry-run returns ordered migration + deploy plan (defaults to sandbox when --env omitted)
      const dryPlanRes = await runCli([
        'console',
        'deploy',
        '--dir',
        ctrlDir,
        '--register-context',
        'my-sbx',
        '--dry-run',
        '--json',
      ])
      expect(dryPlanRes.exitCode).toBe(EXIT_CODES.OK)
      const dryPlanData = JSON.parse(dryPlanRes.stdout).data as {
        dry_run: boolean
        env: string
        migrations_command: string[]
        deploy_command: string[]
        target_url: string
        register_context: string
      }
      const expectedWranglerPath = join(ctrlDir, 'wrangler.jsonc')
      expect(dryPlanData.dry_run).toBe(true)
      expect(dryPlanData.env).toBe('sandbox')
      expect(dryPlanData.migrations_command).toEqual([
        'wrangler',
        'd1',
        'migrations',
        'apply',
        'DB',
        '--remote',
        '--config',
        expectedWranglerPath,
      ])
      expect(dryPlanData.deploy_command).toEqual([
        'wrangler',
        'deploy',
        '--config',
        expectedWranglerPath,
      ])
      expect(dryPlanData.target_url).toBe('https://ctrl-sbx.example.org')
      expect(dryPlanData.register_context).toBe('my-sbx')

      // Production --dry-run appends --env production
      const prodPlanRes = await runCli([
        'console',
        'deploy',
        '--dir',
        ctrlDir,
        '--env',
        'production',
        '--dry-run',
        '--json',
      ])
      expect(prodPlanRes.exitCode).toBe(EXIT_CODES.OK)
      const prodPlanData = JSON.parse(prodPlanRes.stdout).data as {
        migrations_command: string[]
        deploy_command: string[]
        target_url: string
      }
      expect(prodPlanData.migrations_command).toEqual([
        'wrangler',
        'd1',
        'migrations',
        'apply',
        'DB',
        '--remote',
        '--config',
        expectedWranglerPath,
        '--env',
        'production',
      ])
      expect(prodPlanData.deploy_command).toEqual([
        'wrangler',
        'deploy',
        '--config',
        expectedWranglerPath,
        '--env',
        'production',
      ])
      expect(prodPlanData.target_url).toBe('https://ctrl.example.org')

      // 3. Real control deploy blocks on placeholder D1 IDs with CONTROL_BINDINGS_UNPROVISIONED (GATE_FAILED)
      const unprovRes = await runCli([
        'console',
        'deploy',
        '--dir',
        ctrlDir,
        '--env',
        'sandbox',
        '--json',
      ])
      expect(unprovRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const unprovEnv = JSON.parse(unprovRes.stdout) as {
        error: { code: string; hint: string }
      }
      expect(unprovEnv.error.code).toBe('CONTROL_BINDINGS_UNPROVISIONED')
      expect(unprovEnv.error.hint).toContain('wrangler d1 create my-ctrl-sandbox')
      expect(unprovEnv.error.hint).toContain('wrangler r2 bucket create my-ctrl-artifacts-sandbox')

      // 4. Provision D1 IDs -> control status becomes ready: true
      const wranglerPath = join(ctrlDir, 'wrangler.jsonc')
      const provisionedText = readFileSync(wranglerPath, 'utf8')
        .replace(SANDBOX_D1_PLACEHOLDER, '11111111-2222-3333-4444-555555555555')
        .replace(PROD_D1_PLACEHOLDER, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
      writeFileSync(wranglerPath, provisionedText, 'utf8')

      const statusReady = await runCli(['console', 'status', '--dir', ctrlDir, '--env', 'production', '--json'])
      expect(statusReady.exitCode).toBe(EXIT_CODES.OK)
      const statusReadyData = JSON.parse(statusReady.stdout).data as {
        ready: boolean
        has_placeholder_d1: boolean
        blockers: string[]
      }
      expect(statusReadyData.ready).toBe(true)
      expect(statusReadyData.has_placeholder_d1).toBe(false)
      expect(statusReadyData.blockers).toEqual([])

      // 5. Real control deploy with mock wrangler applies migrations, deploys, and registers context
      const wranglerLog = join(workRoot, 'wrangler-calls.log')
      const mockWrangler = join(workRoot, 'mock-wrangler.sh')
      writeFileSync(
        mockWrangler,
        `#!/bin/sh\necho "$@" >> "${wranglerLog}"\necho "Deployed https://ctrl-sbx.example.org"\nexit 0\n`,
        'utf8',
      )
      chmodSync(mockWrangler, 0o755)
      process.env.AISAAS_WRANGLER_BIN = mockWrangler

      const realDeploy = await runCli([
        'console',
        'deploy',
        '--dir',
        ctrlDir,
        '--env',
        'sandbox',
        '--register-context',
        'my-ctrl-sbx',
        '--json',
      ])
      expect(realDeploy.exitCode).toBe(EXIT_CODES.OK)
      const realDeployData = JSON.parse(realDeploy.stdout).data as {
        deployed: boolean
        migrations_applied: boolean
        target_url: string
        registered_context: { name: string; dashboard_url: string }
      }
      expect(realDeployData.deployed).toBe(true)
      expect(realDeployData.migrations_applied).toBe(true)
      expect(realDeployData.target_url).toBe('https://ctrl-sbx.example.org')
      expect(realDeployData.registered_context).toMatchObject({
        name: 'my-ctrl-sbx',
        dashboard_url: 'https://ctrl-sbx.example.org',
      })

      const calls = readFileSync(wranglerLog, 'utf8').trim().split('\n')
      expect(calls).toEqual([
        `d1 migrations apply DB --remote --config ${expectedWranglerPath}`,
        `deploy --config ${expectedWranglerPath}`,
      ])

      // Context was persisted to config.json and activated
      const ctxShow = await runCli(['console', 'profile', 'show', '--json'])
      expect(ctxShow.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(ctxShow.stdout).data.context).toMatchObject({
        name: 'my-ctrl-sbx',
        dashboard_url: 'https://ctrl-sbx.example.org',
        default_env: 'sandbox',
        adapter: 'cloudflare',
      })

      // 6. Clean ADAPTER_NOT_YET_SUPPORTED for --adapter vercel
      const vercelDir = join(workRoot, 'vercel-ctrl')
      const vercelInit = await runCli(
        [
          'console',
          'init',
          vercelDir,
          '--name',
          'vercel-ctrl',
          '--adapter',
          'vercel',
          '--source',
          srcDir,
          '--json',
        ],
        { cwd: workRoot },
      )
      expect(vercelInit.exitCode).toBe(EXIT_CODES.OK)

      const vercelDeploy = await runCli([
        'console',
        'deploy',
        '--dir',
        vercelDir,
        '--env',
        'sandbox',
        '--json',
      ])
      expect(vercelDeploy.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      const vercelErr = JSON.parse(vercelDeploy.stdout) as {
        error: { code: string; reason: string }
      }
      expect(vercelErr.error.code).toBe('ADAPTER_NOT_YET_SUPPORTED')
      expect(vercelErr.error.reason).toContain('cloudflare')
      expect(vercelErr.error.reason).toContain('control.config.json')
    })

    it('registers console domain (with profile, init, status, deploy groups) in schema catalog and bootstraps dist/bin.js from config.json with legacy prod.env fallback', async () => {
      const schemaRes = await runCli(['schema', '--json'])
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const catalogServices = (
        JSON.parse(schemaRes.stdout).data as {
          services: Array<{ service: string; groups: string[] }>
        }
      ).services
      const services = catalogServices.map((s) => s.service)
      expect(services).toContain('console')
      expect(services).not.toContain('platform')
      expect(services).not.toContain('context')
      expect(services).not.toContain('control')
      const consoleSvc = catalogServices.find((s) => s.service === 'console')
      expect(consoleSvc?.groups).toContain('profile')
      expect(consoleSvc?.groups).toContain('init')
      expect(consoleSvc?.groups).toContain('status')
      expect(consoleSvc?.groups).toContain('deploy')
      expect(consoleSvc?.groups).not.toContain('context')
      expect(consoleSvc?.groups).not.toContain('control')

      const binPath = resolve(process.cwd(), 'dist', 'bin.js')
      expect(existsSync(binPath)).toBe(true)

      // Case A: dist/bin.js bootstraps from config.json active_context and honors --context override
      const ctxHome = makeTempDir('aisaas-bin-ctx-')
      process.env.AISAAS_HOME_DIR = ctxHome
      await runCli([
        'console',
        'profile',
        'add',
        'primary',
        '--url',
        'https://primary.ctrl.example',
        '--token',
        'tok_primary_1234567890',
        '--use',
        '--json',
      ])
      await runCli([
        'console',
        'profile',
        'add',
        'secondary',
        '--url',
        'https://secondary.ctrl.example',
        '--token',
        'tok_secondary_1234567890',
        '--json',
      ])

      const cleanChildEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: ctxHome,
        AISAAS_HOME_DIR: ctxHome,
        AISAAS_DISABLE_GLOBAL_LOGS: '1',
      }
      const binPrimary = JSON.parse(
        execFileSync(process.execPath, [binPath, 'whoami', '--json'], {
          encoding: 'utf8',
          env: cleanChildEnv,
        }),
      ) as { ok: boolean; data: { authenticated: boolean; dashboard_url: string } }
      expect(binPrimary.ok).toBe(true)
      expect(binPrimary.data.authenticated).toBe(true)
      expect(binPrimary.data.dashboard_url).toBe('https://primary.ctrl.example')

      const binSecondary = JSON.parse(
        execFileSync(process.execPath, [binPath, 'whoami', '--context', 'secondary', '--json'], {
          encoding: 'utf8',
          env: cleanChildEnv,
        }),
      ) as { ok: boolean; data: { authenticated: boolean; dashboard_url: string } }
      expect(binSecondary.ok).toBe(true)
      expect(binSecondary.data.dashboard_url).toBe('https://secondary.ctrl.example')

      // Case B: legacy prod.env fallback still works when config.json is absent
      const legacyHome = makeTempDir('aisaas-bin-legacy-')
      const legacyCfgDir = join(legacyHome, '.config', 'aisaas')
      mkdirSync(legacyCfgDir, { recursive: true })
      writeFileSync(
        join(legacyCfgDir, 'prod.env'),
        'AISAAS_DASHBOARD_URL=https://legacy.ctrl.example\nDASHBOARD_API_TOKEN=tok_legacy_123456\n',
        'utf8',
      )
      const binLegacy = JSON.parse(
        execFileSync(process.execPath, [binPath, 'whoami', '--json'], {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: legacyHome,
            AISAAS_HOME_DIR: legacyHome,
            AISAAS_DISABLE_GLOBAL_LOGS: '1',
          },
        }),
      ) as { ok: boolean; data: { authenticated: boolean; dashboard_url: string } }
      expect(binLegacy.ok).toBe(true)
      expect(binLegacy.data.authenticated).toBe(true)
      expect(binLegacy.data.dashboard_url).toBe('https://legacy.ctrl.example')
    })
  })
})
