import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES, type SdkVersionPolicy } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  evaluateAutoSelfUpdateEligibility,
  isSourceCheckoutRuntime,
  type SelfUpdateSpawnFn,
} from '../core/self-update.js'
import {
  CLI_POLICY_BYPASS_COMMANDS,
  POLICY_CACHE_TTL_MS,
  SYNC_POLICY_REFRESH_TIMEOUT_MS,
  ensureFreshGlobalCliPolicy,
  refreshGlobalCliPolicy,
  resolveUpdateCachePath,
} from '../core/update-notifier.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('CLI auto-self-update, 15m policy TTL & --enforce-cli dual-line policy sync', () => {
  it('uses a 15-minute policy cache TTL in update-notifier.ts', () => {
    expect(POLICY_CACHE_TTL_MS).toBe(15 * 60 * 1000)
  })

  it('strengthens top-level `aisaaskit update` with --no-skills & --dry-run (without duplicating a self-update verb)', async () => {
    const schemaRes = await runCli(['schema', 'update', '--compact', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaData = JSON.parse(schemaRes.stdout).data as { command: { id: string } }
    expect(schemaData.command.id).toBe('base.update')

    const prevNoCheck = process.env.AISAAS_NO_UPDATE_CHECK
    process.env.AISAAS_NO_UPDATE_CHECK = '1'
    try {
      const dryRes = await runCli(['update', '--dry-run', '--json'])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryData = JSON.parse(dryRes.stdout).data as {
        dry_run: boolean
        sync_skills_enabled: boolean
        plan: string[]
      }
      expect(dryData.dry_run).toBe(true)
      expect(dryData.sync_skills_enabled).toBe(true)
      expect(
        dryData.plan.some((step) => step.includes('aisaaskit skill install --global --agent all --skip-conflicting')),
      ).toBe(true)
      expect(
        dryData.plan.some((step) => step.includes('skill install --global --agent all --force')),
      ).toBe(false)

      const forceSkillsRes = await runCli(['update', '--force-skills', '--dry-run', '--json'])
      expect(forceSkillsRes.exitCode).toBe(EXIT_CODES.OK)
      const forceSkillsData = JSON.parse(forceSkillsRes.stdout).data as {
        force_skills: boolean
        plan: string[]
      }
      expect(forceSkillsData.force_skills).toBe(true)
      expect(
        forceSkillsData.plan.some((step) => step.includes('aisaaskit skill install --global --agent all --force')),
      ).toBe(true)

      const noSkillsRes = await runCli(['update', '--no-skills', '--dry-run', '--json'])
      expect(noSkillsRes.exitCode).toBe(EXIT_CODES.OK)
      const noSkillsData = JSON.parse(noSkillsRes.stdout).data as {
        sync_skills_enabled: boolean
        plan: string[]
      }
      expect(noSkillsData.sync_skills_enabled).toBe(false)
      expect(noSkillsData.plan.some((step) => step.includes('skill install'))).toBe(false)
    } finally {
      if (prevNoCheck === undefined) delete process.env.AISAAS_NO_UPDATE_CHECK
      else process.env.AISAAS_NO_UPDATE_CHECK = prevNoCheck
    }
  })

  it('exempts source checkouts, AISAAS_NO_AUTO_UPDATE=1, CI=true, and AISAAS_SELF_UPDATED=1 from auto self-update', () => {
    // Current monorepo file is detected as source checkout
    expect(isSourceCheckoutRuntime()).toBe(true)
    expect(evaluateAutoSelfUpdateEligibility({ env: {} })).toEqual({
      eligible: false,
      reason: 'source_checkout_runtime',
    })

    const globalNpmEntry = '/usr/local/lib/node_modules/aisaaskit/node_modules/@aisaaskit/cli/dist/bin.js'
    expect(isSourceCheckoutRuntime(globalNpmEntry)).toBe(false)
    expect(
      evaluateAutoSelfUpdateEligibility({ env: {}, entryFilePath: globalNpmEntry, commandId: 'project.list' }),
    ).toEqual({ eligible: true })
    expect(
      evaluateAutoSelfUpdateEligibility({
        env: { AISAAS_NO_AUTO_UPDATE: '1' },
        entryFilePath: globalNpmEntry,
        commandId: 'project.list',
      }),
    ).toEqual({ eligible: false, reason: 'disabled_by_env' })
    expect(
      evaluateAutoSelfUpdateEligibility({
        env: { AISAAS_SELF_UPDATED: '1' },
        entryFilePath: globalNpmEntry,
        commandId: 'project.list',
      }),
    ).toEqual({ eligible: false, reason: 'already_self_updated_guard' })
    expect(
      evaluateAutoSelfUpdateEligibility({
        env: { CI: 'true' },
        entryFilePath: globalNpmEntry,
        commandId: 'project.list',
      }),
    ).toEqual({ eligible: false, reason: 'ci_environment' })
    expect(
      evaluateAutoSelfUpdateEligibility({
        env: {},
        entryFilePath: globalNpmEntry,
        commandId: 'base.update',
      }),
    ).toEqual({ eligible: false, reason: 'bypass_command' })

    // v0.3.42 tightened whitelist: base.next, project.guide, base.doctor, ops.meta.next, ops.meta.gate are NOT bypassed
    expect(Array.from(CLI_POLICY_BYPASS_COMMANDS).sort()).toEqual([
      'base.config',
      'base.login',
      'base.logout',
      'base.update',
      'base.version',
      'base.whoami',
      'console.policy.show',
      'schema.query',
    ])
    for (const nonBypassId of [
      'base.next',
      'project.guide',
      'base.doctor',
      'ops.meta.next',
      'ops.meta.gate',
    ]) {
      expect(CLI_POLICY_BYPASS_COMMANDS.has(nonBypassId)).toBe(false)
      expect(
        evaluateAutoSelfUpdateEligibility({
          env: {},
          entryFilePath: globalNpmEntry,
          commandId: nonBypassId,
        }),
      ).toEqual({ eligible: true })
    }
  })

  it('synchronously refreshes expired/missing cache on 1st execution of `next` / `meta next` when Console-connected and immediately triggers auto-upgrade, while skipping network on fresh cache or --help/--version', async () => {
    expect(SYNC_POLICY_REFRESH_TIMEOUT_MS).toBe(1_500)

    const fakeCfg = makeTempDir('aisaas-sync-refresh-cfg-')
    const workDir = makeTempDir('aisaas-sync-refresh-work-')
    const prevCfg = process.env.AISAAS_CONFIG_DIR
    const prevEnforce = process.env.AISAAS_ENFORCE_CLI_POLICY
    const prevCi = process.env.CI
    const prevNoAuto = process.env.AISAAS_NO_AUTO_UPDATE
    const prevSelfUpdated = process.env.AISAAS_SELF_UPDATED
    const prevConsoleUrl = process.env.AISAAS_CONSOLE_URL
    const prevConsoleToken = process.env.AISAAS_CONSOLE_TOKEN
    process.env.AISAAS_CONFIG_DIR = fakeCfg
    process.env.AISAAS_ENFORCE_CLI_POLICY = '1'
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'tok_sync_refresh_connected'
    delete process.env.CI
    delete process.env.AISAAS_NO_AUTO_UPDATE
    delete process.env.AISAAS_SELF_UPDATED

    const globalNpmEntry = '/usr/local/lib/node_modules/aisaaskit/node_modules/@aisaaskit/cli/dist/bin.js'
    const blockingPolicyBody = JSON.stringify({
      schema_version: 1,
      cli_api: '2.0.0',
      updated_at: '2026-12-26T09:55:00.000Z',
      packages: {
        '@aisaaskit/cli': { latest: '9.9.9', recommended: '9.9.9', min_required: '9.9.9', blocked_versions: [] },
        '@aisaaskit/core': { latest: '9.9.9', recommended: '9.9.9', min_required: '0.1.0', blocked_versions: [] },
        '@aisaaskit/kit': { latest: '9.9.9', recommended: '9.9.9', min_required: '0.1.0', blocked_versions: [] },
      },
      advisories: [],
    })

    try {
      // 1. `--help`, `next --help`, `--version`, `version` MUST make ZERO network calls even with missing cache
      let helpFetchCount = 0
      const countingFetch: typeof fetch = async () => {
        helpFetchCount++
        return new Response(blockingPolicyBody, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const helpRes = await runCli(['--help'], { cwd: workDir, policyFetchImpl: countingFetch })
      expect(helpRes.exitCode).toBe(EXIT_CODES.OK)
      const cmdHelpRes = await runCli(['next', '--help'], { cwd: workDir, policyFetchImpl: countingFetch })
      expect(cmdHelpRes.exitCode).toBe(EXIT_CODES.OK)
      const verRes = await runCli(['--version', '--json'], { cwd: workDir, policyFetchImpl: countingFetch })
      expect(verRes.exitCode).toBe(EXIT_CODES.OK)
      expect(helpFetchCount).toBe(0)

      // 2. Write a STALE cache (20 minutes old, old min_required = 0.1.0)
      const cachePath = resolveUpdateCachePath(process.env)
      mkdirSync(dirname(cachePath), { recursive: true })
      writeFileSync(
        cachePath,
        JSON.stringify({
          checked_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          source: 'console',
          cli: { latest: '0.3.41', recommended: '0.3.41', min_required: '0.1.0', blocked_versions: [] },
        }),
        'utf8',
      )

      // 1st execution of Console-connected `aisaaskit project list` synchronously refreshes policy and immediately auto-upgrades!
      let fetchCalls = 0
      const mockFetch: typeof fetch = async () => {
        fetchCalls++
        return new Response(blockingPolicyBody, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const spawnCalls: Array<{ args: readonly string[]; envSelfUpdated?: string }> = []
      const okSpawn: SelfUpdateSpawnFn = (_cmd, args, options) => {
        spawnCalls.push({ args, envSelfUpdated: options.env?.AISAAS_SELF_UPDATED })
        return { pid: 2001, output: ['', '', ''], stdout: '', stderr: '', status: 0, signal: null }
      }

      const firstListRes = await runCli(['project', 'list', '--json'], {
        cwd: workDir,
        entryFilePath: globalNpmEntry,
        selfUpdateSpawnFn: okSpawn,
        policyFetchImpl: mockFetch,
      })
      expect(firstListRes.exitCode).toBe(EXIT_CODES.OK)
      expect(fetchCalls).toBe(1)
      expect(spawnCalls).toHaveLength(3)
      expect(spawnCalls[0]?.args).toEqual(['install', '-g', 'aisaaskit@latest'])
      expect(spawnCalls[1]?.args).toEqual(['skill', 'install', '--global', '--agent', 'all', '--skip-conflicting', '--json'])
      expect(spawnCalls[2]?.args).toEqual(['project', 'list', '--json'])
      expect(spawnCalls[2]?.envSelfUpdated).toBe('1')

      // 3. Cache is now fresh (within 15m TTL): `ops meta next --env production` hits cache with ZERO extra network calls and still triggers auto-upgrade
      spawnCalls.length = 0
      const metaNextRes = await runCli(['ops', 'meta', 'next', '--env', 'production', '--json'], {
        cwd: workDir,
        entryFilePath: globalNpmEntry,
        selfUpdateSpawnFn: okSpawn,
        policyFetchImpl: mockFetch,
      })
      expect(metaNextRes.exitCode).toBe(EXIT_CODES.OK)
      expect(fetchCalls).toBe(1) // zero additional network fetch while within 15m TTL
      expect(spawnCalls).toHaveLength(3)
      expect(spawnCalls[2]?.args).toEqual(['ops', 'meta', 'next', '--env', 'production', '--json'])
    } finally {
      if (prevCfg === undefined) delete process.env.AISAAS_CONFIG_DIR
      else process.env.AISAAS_CONFIG_DIR = prevCfg
      if (prevEnforce === undefined) delete process.env.AISAAS_ENFORCE_CLI_POLICY
      else process.env.AISAAS_ENFORCE_CLI_POLICY = prevEnforce
      if (prevCi === undefined) delete process.env.CI
      else process.env.CI = prevCi
      if (prevNoAuto === undefined) delete process.env.AISAAS_NO_AUTO_UPDATE
      else process.env.AISAAS_NO_AUTO_UPDATE = prevNoAuto
      if (prevSelfUpdated === undefined) delete process.env.AISAAS_SELF_UPDATED
      else process.env.AISAAS_SELF_UPDATED = prevSelfUpdated
      if (prevConsoleUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
      else process.env.AISAAS_CONSOLE_URL = prevConsoleUrl
      if (prevConsoleToken === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
      else process.env.AISAAS_CONSOLE_TOKEN = prevConsoleToken
    }
  })

  it('degrades gracefully and fast on network timeout / offline without blocking solo offline commands', async () => {
    const fakeCfg = makeTempDir('aisaas-offline-cfg-')
    const workDir = makeTempDir('aisaas-offline-work-')
    const prevCfg = process.env.AISAAS_CONFIG_DIR
    const prevEnforce = process.env.AISAAS_ENFORCE_CLI_POLICY
    const prevCi = process.env.CI
    const prevNoAuto = process.env.AISAAS_NO_AUTO_UPDATE
    process.env.AISAAS_CONFIG_DIR = fakeCfg
    process.env.AISAAS_ENFORCE_CLI_POLICY = '1'
    delete process.env.CI
    delete process.env.AISAAS_NO_AUTO_UPDATE

    try {
      // 1. Offline DNS / connection error -> immediate silent fallback, `aisaaskit next` succeeds
      const offlineFetch: typeof fetch = async () => {
        throw new Error('getaddrinfo ENOTFOUND console.aisaaskit.app')
      }
      const offlineStart = Date.now()
      const offlineRes = await runCli(['next', '--json'], {
        cwd: workDir,
        policyFetchImpl: offlineFetch,
        policyRefreshTimeoutMs: 250,
      })
      expect(offlineRes.exitCode).toBe(EXIT_CODES.OK)
      expect(Date.now() - offlineStart).toBeLessThan(1_000)
      const offlineJson = JSON.parse(offlineRes.stdout)
      expect(offlineJson.ok).toBe(true)
      expect(offlineJson.command_id).toBe('base.next')

      // 2. Hanging blackhole fetch -> bounded timeout aborts promptly and does not block command
      const hangingFetch: typeof fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      const timeoutStart = Date.now()
      const timeoutRes = await runCli(['next', '--json'], {
        cwd: workDir,
        policyFetchImpl: hangingFetch,
        policyRefreshTimeoutMs: 120,
      })
      const elapsed = Date.now() - timeoutStart
      expect(timeoutRes.exitCode).toBe(EXIT_CODES.OK)
      expect(elapsed).toBeLessThan(800)

      // 3. AISAAS_NO_AUTO_UPDATE=1 skips network refresh completely
      let skippedFetchCount = 0
      const ensureRes = await ensureFreshGlobalCliPolicy({
        env: { ...process.env, AISAAS_NO_AUTO_UPDATE: '1' },
        fetchImpl: async () => {
          skippedFetchCount++
          return new Response('{}', { status: 200 })
        },
      })
      expect(ensureRes.refreshed).toBe(false)
      expect(skippedFetchCount).toBe(0)
    } finally {
      if (prevCfg === undefined) delete process.env.AISAAS_CONFIG_DIR
      else process.env.AISAAS_CONFIG_DIR = prevCfg
      if (prevEnforce === undefined) delete process.env.AISAAS_ENFORCE_CLI_POLICY
      else process.env.AISAAS_ENFORCE_CLI_POLICY = prevEnforce
      if (prevCi !== undefined) process.env.CI = prevCi
      if (prevNoAuto !== undefined) process.env.AISAAS_NO_AUTO_UPDATE = prevNoAuto
    }
  })

  it('auto-upgrades global npm CLI + syncs skills + re-execs command with AISAAS_SELF_UPDATED=1 on CLI_VERSION_BLOCKED when Console-connected, while downgrading Solo Local commands to non-blocking warnings', async () => {
    const fakeCfg = makeTempDir('aisaas-auto-upgrade-cfg-')
    const prevCfg = process.env.AISAAS_CONFIG_DIR
    const prevEnforce = process.env.AISAAS_ENFORCE_CLI_POLICY
    const prevCi = process.env.CI
    const prevNoAuto = process.env.AISAAS_NO_AUTO_UPDATE
    const prevSelfUpdated = process.env.AISAAS_SELF_UPDATED
    const prevConsoleUrl = process.env.AISAAS_CONSOLE_URL
    const prevConsoleToken = process.env.AISAAS_CONSOLE_TOKEN
    process.env.AISAAS_CONFIG_DIR = fakeCfg
    process.env.AISAAS_ENFORCE_CLI_POLICY = '1'
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'tok_console_auto_upgrade'
    delete process.env.CI
    delete process.env.AISAAS_NO_AUTO_UPDATE
    delete process.env.AISAAS_SELF_UPDATED

    try {
      await refreshGlobalCliPolicy({
        consoleUrl: 'https://console.example.test',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              schema_version: 1,
              cli_api: '2.0.0',
              updated_at: '2026-12-26T00:00:00.000Z',
              packages: {
                '@aisaaskit/cli': { latest: '9.9.9', recommended: '9.9.9', min_required: '9.9.9', blocked_versions: [] },
                '@aisaaskit/core': { latest: '9.9.9', recommended: '9.9.9', min_required: '0.1.0', blocked_versions: [] },
                '@aisaaskit/kit': { latest: '9.9.9', recommended: '9.9.9', min_required: '0.1.0', blocked_versions: [] },
              },
              advisories: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      })

      const globalNpmEntry = '/usr/local/lib/node_modules/aisaaskit/node_modules/@aisaaskit/cli/dist/bin.js'
      const calls: Array<{ cmd: string; args: readonly string[]; envSelfUpdated?: string }> = []
      const okSpawn: SelfUpdateSpawnFn = (cmd, args, options) => {
        calls.push({
          cmd,
          args,
          envSelfUpdated: options.env?.AISAAS_SELF_UPDATED,
        })
        return {
          pid: 1234,
          output: ['', '', ''],
          stdout: '',
          stderr: '',
          status: 0,
          signal: null,
        }
      }

      const stderrLines: string[] = []
      const autoRes = await runCli(['project', 'list', '--json'], {
        entryFilePath: globalNpmEntry,
        selfUpdateSpawnFn: okSpawn,
        onStderr: (line) => stderrLines.push(line),
      })

      expect(autoRes.exitCode).toBe(EXIT_CODES.OK)
      expect(autoRes.stdout).toBe('') // suppressed because re-executed child inherits stdout
      expect(calls).toHaveLength(3)
      expect(calls[0]?.args).toEqual(['install', '-g', 'aisaaskit@latest'])
      expect(calls[1]?.args).toEqual(['skill', 'install', '--global', '--agent', 'all', '--skip-conflicting', '--json'])
      expect(calls[2]?.args).toEqual(['project', 'list', '--json'])
      expect(calls[2]?.envSelfUpdated).toBe('1')
      expect(stderrLines.some((l) => l.includes('Auto-upgrading global CLI'))).toBe(true)

      // When npm install fails on a Console-connected command, fall back cleanly with clear manual upgrade instructions
      const failingSpawn: SelfUpdateSpawnFn = () => ({
        pid: 1235,
        output: ['', '', 'EACCES permission denied'],
        stdout: '',
        stderr: 'EACCES permission denied',
        status: 1,
        signal: null,
      })
      const failRes = await runCli(['project', 'list', '--json'], {
        entryFilePath: globalNpmEntry,
        selfUpdateSpawnFn: failingSpawn,
      })
      expect(failRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const failJson = JSON.parse(failRes.stdout)
      expect(failJson.error?.code).toBe('CLI_VERSION_BLOCKED')
      expect(failJson.error?.hint).toContain('npm install -g aisaaskit@latest')
      expect(failJson.error?.hint).toContain('aisaaskit skill install --global --agent all --skip-conflicting')

      // Solo Local mode (auth:'none' command OR unauthenticated developer): NEVER throws CLI_VERSION_BLOCKED!
      const soloWorkDir = makeTempDir('aisaas-solo-no-killswitch-')
      const authNoneRes = await runCli(['project', 'init', 'demo-local-safe', '--json'], {
        cwd: soloWorkDir,
        entryFilePath: globalNpmEntry,
        selfUpdateSpawnFn: failingSpawn,
      })
      expect(authNoneRes.exitCode).toBe(EXIT_CODES.OK)
      const authNoneJson = JSON.parse(authNoneRes.stdout)
      expect(authNoneJson.ok).toBe(true)
      expect(authNoneJson.notices.some((n: string) => n.includes('Update recommended:'))).toBe(true)

      delete process.env.AISAAS_CONSOLE_TOKEN
      const unauthNextRes = await runCli(['next', '--json'], {
        cwd: soloWorkDir,
        entryFilePath: globalNpmEntry,
        selfUpdateSpawnFn: failingSpawn,
      })
      expect(unauthNextRes.exitCode).toBe(EXIT_CODES.OK)
      const unauthNextJson = JSON.parse(unauthNextRes.stdout)
      expect(unauthNextJson.ok).toBe(true)
      expect(unauthNextJson.notices.some((n: string) => n.includes('Update recommended:'))).toBe(true)

      // Exact blocked_versions match in Solo Local mode also downgrades to non-blocking notice instead of locking out developer
      await refreshGlobalCliPolicy({
        consoleUrl: 'https://console.example.test',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              schema_version: 1,
              cli_api: '2.0.0',
              updated_at: '2026-12-26T00:00:00.000Z',
              packages: {
                '@aisaaskit/cli': { latest: '9.9.9', recommended: '9.9.9', min_required: '0.1.0', blocked_versions: ['0.7.10'] },
                '@aisaaskit/core': { latest: '9.9.9', recommended: '9.9.9', min_required: '0.1.0', blocked_versions: [] },
                '@aisaaskit/kit': { latest: '9.9.9', recommended: '9.9.9', min_required: '0.1.0', blocked_versions: [] },
              },
              advisories: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      })
      const blockedExactSoloRes = await runCli(['next', '--json'], {
        cwd: soloWorkDir,
        entryFilePath: globalNpmEntry,
        selfUpdateSpawnFn: failingSpawn,
      })
      expect(blockedExactSoloRes.exitCode).toBe(EXIT_CODES.OK)
      expect(
        JSON.parse(blockedExactSoloRes.stdout).notices.some((n: string) =>
          n.includes('Update recommended:'),
        ),
      ).toBe(true)
    } finally {
      if (prevCfg === undefined) delete process.env.AISAAS_CONFIG_DIR
      else process.env.AISAAS_CONFIG_DIR = prevCfg
      if (prevEnforce === undefined) delete process.env.AISAAS_ENFORCE_CLI_POLICY
      else process.env.AISAAS_ENFORCE_CLI_POLICY = prevEnforce
      if (prevCi === undefined) delete process.env.CI
      else process.env.CI = prevCi
      if (prevNoAuto === undefined) delete process.env.AISAAS_NO_AUTO_UPDATE
      else process.env.AISAAS_NO_AUTO_UPDATE = prevNoAuto
      if (prevSelfUpdated === undefined) delete process.env.AISAAS_SELF_UPDATED
      else process.env.AISAAS_SELF_UPDATED = prevSelfUpdated
      if (prevConsoleUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
      else process.env.AISAAS_CONSOLE_URL = prevConsoleUrl
      if (prevConsoleToken === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
      else process.env.AISAAS_CONSOLE_TOKEN = prevConsoleToken
    }
  })

  it('console policy sync --promote-recommended defaults to --enforce-cli=false (soft latest/recommended only), raises @aisaaskit/cli min_required only with explicit --enforce-cli, and respects --no-enforce-cli', async () => {
    let policyState: SdkVersionPolicy = {
      schema_version: 1,
      cli_api: '2.0.0',
      updated_at: '2026-12-26T00:00:00.000Z',
      packages: {
        '@aisaaskit/cli': { latest: '0.3.38', recommended: '0.3.38', min_required: '0.1.0', blocked_versions: [] },
        '@aisaaskit/core': { latest: '0.3.38', recommended: '0.3.38', min_required: '0.1.0', blocked_versions: [] },
        '@aisaaskit/kit': { latest: '0.3.38', recommended: '0.3.38', min_required: '0.1.0', blocked_versions: [] },
      },
      advisories: [],
    }
    let putCalls = 0

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET' && url.pathname === '/v1/control/sdk-policy') {
          res.end(JSON.stringify(policyState))
          return
        }
        if (req.method === 'POST' && url.pathname === '/v1/control/sdk-policy/sync-npm') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            promote_recommended?: boolean
          }
          for (const pkg of ['@aisaaskit/cli', '@aisaaskit/core', '@aisaaskit/kit'] as const) {
            policyState.packages[pkg].latest = '0.3.39'
            if (body.promote_recommended) {
              policyState.packages[pkg].recommended = '0.3.39'
            }
          }
          res.end(
            JSON.stringify({
              ok: true,
              changed: true,
              npm_latest: {
                '@aisaaskit/cli': '0.3.39',
                '@aisaaskit/core': '0.3.39',
                '@aisaaskit/kit': '0.3.39',
              },
              policy: policyState,
            }),
          )
          return
        }
        if (req.method === 'PUT' && url.pathname === '/v1/control/sdk-policy') {
          putCalls++
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            policy?: SdkVersionPolicy
          }
          if (body.policy) policyState = body.policy
          res.end(JSON.stringify({ ok: true, policy: policyState }))
          return
        }
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found' }))
      })
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      // 1. Default (--enforce-cli = false): updates latest & recommended only, does NOT raise min_required
      const defaultRes = await runCli([
        'console',
        'policy',
        'sync',
        '--env',
        'production',
        '--promote-recommended',
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(defaultRes.exitCode).toBe(EXIT_CODES.OK)
      expect(putCalls).toBe(0)
      const defaultData = JSON.parse(defaultRes.stdout).data as {
        enforce_cli: boolean
        policy: SdkVersionPolicy
      }
      expect(defaultData.enforce_cli).toBe(false)
      expect(defaultData.policy.packages['@aisaaskit/cli'].latest).toBe('0.3.39')
      expect(defaultData.policy.packages['@aisaaskit/cli'].recommended).toBe('0.3.39')
      expect(defaultData.policy.packages['@aisaaskit/cli'].min_required).toBe('0.1.0')
      expect(defaultData.policy.packages['@aisaaskit/core'].min_required).toBe('0.1.0')
      expect(defaultData.policy.packages['@aisaaskit/kit'].min_required).toBe('0.1.0')

      // 2. Explicit --enforce-cli: raises @aisaaskit/cli.min_required to 0.3.39, keeps core/kit at 0.1.0
      const enforceRes = await runCli([
        'console',
        'policy',
        'sync',
        '--env',
        'production',
        '--promote-recommended',
        '--enforce-cli',
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(enforceRes.exitCode).toBe(EXIT_CODES.OK)
      expect(putCalls).toBe(1)
      const enforceData = JSON.parse(enforceRes.stdout).data as {
        enforce_cli: boolean
        policy: SdkVersionPolicy
      }
      expect(enforceData.enforce_cli).toBe(true)
      expect(enforceData.policy.packages['@aisaaskit/cli'].min_required).toBe('0.3.39')
      expect(enforceData.policy.packages['@aisaaskit/core'].min_required).toBe('0.1.0')
      expect(enforceData.policy.packages['@aisaaskit/kit'].min_required).toBe('0.1.0')

      // 3. --no-enforce-cli (even combined with --enforce-cli): does NOT raise @aisaaskit/cli.min_required
      policyState.packages['@aisaaskit/cli'].min_required = '0.1.0'
      const noEnforceRes = await runCli([
        'console',
        'policy',
        'sync',
        '--env',
        'production',
        '--promote-recommended',
        '--enforce-cli',
        '--no-enforce-cli',
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(noEnforceRes.exitCode).toBe(EXIT_CODES.OK)
      expect(putCalls).toBe(1) // no extra PUT
      const noEnforceData = JSON.parse(noEnforceRes.stdout).data as {
        enforce_cli: boolean
        policy: SdkVersionPolicy
      }
      expect(noEnforceData.enforce_cli).toBe(false)
      expect(noEnforceData.policy.packages['@aisaaskit/cli'].min_required).toBe('0.1.0')
    } finally {
      server.close()
    }
  })
})
