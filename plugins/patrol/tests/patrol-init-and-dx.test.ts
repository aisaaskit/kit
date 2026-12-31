import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { execute as executePatrol } from '../entry.mjs'
import {
  AgentRegistry,
  buildAgentsSnapshotFromYaml,
  buildHostingSnippets,
  loadDashboardConfig,
  normalizeRunnerIdInput,
  OrchestratorStore,
  parseDaemonCliArgs,
  probePatrolEnvironment,
  renderAgentsYaml,
  runPatrolInit,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'aisaas-patrol-init-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('patrol init wizard & external developer DX fixes', () => {
  it('1. probes coding agent CLIs and toolchain prerequisites with actionable install hints', () => {
    const probe = probePatrolEnvironment({
      envVars: { PATH: '/nonexistent' },
      binaryExistsFn: (bin) => bin === 'claude' || bin === 'git' || bin === 'node',
      nodeVersion: 'v22.14.0',
    })

    expect(probe.node_version_ok).toBe(true)
    expect(probe.detected_harnesses).toEqual(['claude'])
    expect(probe.recommended_harness).toBe('claude')
    expect(probe.ready_for_pr_repair).toBe(true)
    expect(probe.missing_required).toEqual([])
    expect(probe.missing_optional.map((m) => m.name)).toEqual(['pnpm', 'gh'])

    const missingGitAndCli = probePatrolEnvironment({
      envVars: { PATH: '/nonexistent' },
      binaryExistsFn: (bin) => bin === 'node',
      nodeVersion: 'v20.11.0',
    })
    expect(missingGitAndCli.node_version_ok).toBe(false)
    expect(missingGitAndCli.detected_harnesses).toEqual([])
    expect(missingGitAndCli.recommended_harness).toBeNull()
    expect(missingGitAndCli.ready_for_pr_repair).toBe(false)
    expect(missingGitAndCli.missing_required.map((m) => m.name)).toEqual(['git', 'node'])
    for (const item of missingGitAndCli.missing_required) {
      expect(item.install_hint.length).toBeGreaterThan(5)
    }
    for (const cli of missingGitAndCli.coding_clis) {
      expect(cli.install_hint.length).toBeGreaterThan(5)
    }
  })

  it('2. generates clean portable A2 agents.yaml under $HOME/.config/aisaas/agents.yaml (never hardcodes /root) and registers cleanly in AgentRegistry', async () => {
    const fakeHome = makeTempDir('patrol-home-')
    const res = await runPatrolInit({
      envVars: { HOME: fakeHome, PATH: '/usr/bin' },
      yes: true,
      skipPing: true,
      binaryExistsFn: (bin) => bin === 'claude' || bin === 'git' || bin === 'node' || bin === 'pnpm',
      hostnameFn: () => 'indie-macbook.local',
      nodeVersion: 'v22.14.0',
    })

    const expectedConfigPath = join(fakeHome, '.config', 'aisaas', 'agents.yaml')
    expect(res.ok).toBe(true)
    expect(res.harness).toBe('claude')
    expect(res.harness_available).toBe(true)
    expect(res.autonomy).toBe('A2')
    expect(res.runner_id).toBe('patrol-indie-macbook-local')
    expect(res.config_path).toBe(expectedConfigPath)
    expect(res.config_status).toBe('created')
    expect(res.written).toBe(true)
    expect(existsSync(expectedConfigPath)).toBe(true)

    const yamlText = readFileSync(expectedConfigPath, 'utf8')
    expect(yamlText).not.toContain('/root')
    expect(yamlText).not.toContain('antigravity-oauth-token')
    expect(yamlText).not.toContain('gemini-4-neon')
    expect(yamlText).toContain('default_autonomy: A2')
    expect(yamlText).toContain('delivery_mode: pull_request')
    expect(yamlText).toContain('claude-sonnet-4-6')
    expect(yamlText).toContain('Studio Fleet')

    // Generated YAML must validate cleanly through AgentRegistry AND buildAgentsSnapshotFromYaml
    const store = new OrchestratorStore(':memory:')
    try {
      const registry = new AgentRegistry(store)
      const regRes = registry.registerFromYamlOrJson(yamlText)
      expect(regRes.runner_id).toBe('patrol-indie-macbook-local')
      expect(regRes.actions).toHaveLength(1)
      expect(regRes.actions[0]?.agent_id).toBe('claude-worker-1')
      expect(regRes.actions[0]?.action).toBe('created')
    } finally {
      store.close()
    }

    const parsedDoc = parseYaml(yamlText) as Record<string, unknown>
    const snapshot = buildAgentsSnapshotFromYaml(parsedDoc, 'fallback-runner')
    expect(snapshot).not.toBeNull()
    expect(snapshot!.instances?.[0]?.agent_id).toBe('claude-worker-1')
    expect(snapshot!.instances?.[0]?.model_family).toBe('claude')
    expect(snapshot!.instances?.[0]?.credential_ref).toBe('env:CLAUDE_CLI_AUTH')

    // Hosting snippets and next commands never hardcode /root
    expect(res.next_commands.some((c) => c.includes(`aisaaskit patrol daemon`) && c.includes(`--config ${expectedConfigPath}`))).toBe(true)
    expect(res.hosting_snippets.systemd_unit).toContain(`--config "${expectedConfigPath}"`)
    expect(res.hosting_snippets.systemd_unit).not.toContain('/root')
    expect(res.hosting_snippets.docker_compose).toContain('.claude:/home/runner/.claude:ro')
    expect(res.hosting_snippets.docker_compose).not.toContain('/root')
  })

  it('3. supports --dry-run preview without writing files and preserves existing config unless --force is passed', async () => {
    const fakeHome = makeTempDir('patrol-dry-')
    const customConfig = join(fakeHome, 'custom', 'my-agents.yaml')

    const dryRes = await runPatrolInit({
      envVars: { HOME: fakeHome },
      yes: true,
      dryRun: true,
      skipPing: true,
      harness: 'codex',
      autonomy: 'A1',
      configPath: customConfig,
      binaryExistsFn: (bin) => bin === 'codex' || bin === 'git' || bin === 'node',
      nodeVersion: 'v22.14.0',
    })
    expect(dryRes.dry_run).toBe(true)
    expect(dryRes.written).toBe(false)
    expect(dryRes.config_status).toBe('dry_run_preview')
    expect(dryRes.yaml_preview).toContain('gpt-5-codex')
    expect(dryRes.yaml_preview).toContain('default_autonomy: A1')
    expect(existsSync(customConfig)).toBe(false)

    // Pre-existing config must NOT be clobbered without --force
    mkdirSync(join(fakeHome, 'custom'), { recursive: true })
    writeFileSync(customConfig, '# user-customized\n', 'utf8')
    const skipRes = await runPatrolInit({
      envVars: { HOME: fakeHome },
      yes: true,
      skipPing: true,
      harness: 'codex',
      configPath: customConfig,
      binaryExistsFn: (bin) => bin === 'codex' || bin === 'git' || bin === 'node',
      nodeVersion: 'v22.14.0',
    })
    expect(skipRes.written).toBe(false)
    expect(skipRes.config_status).toBe('exists_skipped')
    expect(readFileSync(customConfig, 'utf8')).toBe('# user-customized\n')

    // With --force, overwrites cleanly
    const overwriteRes = await runPatrolInit({
      envVars: { HOME: fakeHome },
      yes: true,
      force: true,
      skipPing: true,
      harness: 'codex',
      configPath: customConfig,
      binaryExistsFn: (bin) => bin === 'codex' || bin === 'git' || bin === 'node',
      nodeVersion: 'v22.14.0',
    })
    expect(overwriteRes.written).toBe(true)
    expect(overwriteRes.config_status).toBe('overwritten')
    expect(readFileSync(customConfig, 'utf8')).toContain('codex-worker-1')
  })

  it('4. gives friendly `aisaaskit login` guidance when Console credentials are missing and never crashes', async () => {
    const fakeHome = makeTempDir('patrol-no-auth-')
    const res = await runPatrolInit({
      envVars: { HOME: fakeHome },
      yes: true,
      dryRun: true,
      binaryExistsFn: (bin) => bin === 'claude' || bin === 'git' || bin === 'node',
      nodeVersion: 'v22.14.0',
    })

    expect(res.ok).toBe(true)
    expect(res.console.configured).toBe(false)
    expect(res.console.authenticated).toBe(false)
    expect(res.console.ping_status).toBe('not_logged_in')
    expect(res.console.remediation).toContain('aisaaskit login')
    expect(res.next_commands[0]).toBe('aisaaskit login')
  })

  it('5. performs live Console connectivity ping & queue dry-run check, handling 200 OK and 401 Unauthorized without leaking tokens', async () => {
    let requireValidToken = true
    const seenAuthHeaders: string[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const auth = String(req.headers.authorization ?? '')
      seenAuthHeaders.push(auth)
      if (requireValidToken && auth !== 'Bearer tok_live_patrol_init_secret') {
        res.statusCode = 401
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.startsWith('/v1/control/agents')) {
        res.end(
          JSON.stringify({
            instances: [
              { agent_id: 'claude-worker-1', status: 'online' },
              { agent_id: 'codex-worker-2', status: 'offline' },
            ],
          }),
        )
        return
      }
      if (req.url?.startsWith('/v1/control/action-center')) {
        res.end(JSON.stringify({ items: [{ item_id: 'act-1' }, { item_id: 'act-2' }] }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const fakeHome = makeTempDir('patrol-live-ping-')
      const cfgDir = join(fakeHome, '.config', 'aisaas')
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(
        join(cfgDir, 'config.json'),
        JSON.stringify({
          schema_version: 1,
          active_context: 'indie',
          contexts: {
            indie: {
              name: 'indie',
              dashboard_url: baseUrl,
              token: 'tok_live_patrol_init_secret',
              workspace: 'ws_indie_01',
              default_env: 'production',
            },
          },
        }),
        'utf8',
      )

      const okRes = await runPatrolInit({
        envVars: { HOME: fakeHome },
        yes: true,
        dryRun: true,
        binaryExistsFn: (bin) => bin === 'claude' || bin === 'git' || bin === 'node',
        nodeVersion: 'v22.14.0',
      })
      expect(okRes.console.authenticated).toBe(true)
      expect(okRes.console.ping_status).toBe('ok')
      expect(okRes.console.agents_online).toBe(1)
      expect(okRes.console.dispatchable_items).toBe(2)
      expect(okRes.console.workspace_id).toBe('ws_indie_01')
      expect(okRes.next_commands[0]).not.toBe('aisaaskit login')
      // Token must NEVER appear in serialized result
      expect(JSON.stringify(okRes)).not.toContain('tok_live_patrol_init_secret')

      // 401 Unauthorized handling
      const badTokenRes = await runPatrolInit({
        envVars: { HOME: fakeHome },
        baseUrl,
        token: 'tok_expired_wrong_secret',
        yes: true,
        dryRun: true,
        binaryExistsFn: (bin) => bin === 'claude' || bin === 'git' || bin === 'node',
        nodeVersion: 'v22.14.0',
      })
      expect(badTokenRes.console.authenticated).toBe(false)
      expect(badTokenRes.console.ping_status).toBe('unauthorized')
      expect(badTokenRes.console.remediation).toContain('aisaaskit login')
      expect(JSON.stringify(badTokenRes)).not.toContain('tok_expired_wrong_secret')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('6. supports interactive prompt flow and routes both ops.patrol.init & patrol.init via entry.mjs', async () => {
    const fakeHome = makeTempDir('patrol-interactive-')
    const customPath = join(fakeHome, 'wizard-agents.yaml')
    const answers = ['codex', 'A3', customPath]
    let idx = 0

    const res = await executePatrol('patrol.init', {
      envVars: { HOME: fakeHome },
      interactive: true,
      skipPing: true,
      binaryExistsFn: (bin) => bin === 'claude' || bin === 'codex' || bin === 'git' || bin === 'node',
      nodeVersion: 'v22.14.0',
      promptFn: async () => answers[idx++] ?? '',
    })

    expect(res.command_id).toBe('ops.patrol.init')
    expect(res.interactive).toBe(true)
    expect(res.harness).toBe('codex')
    expect(res.autonomy).toBe('A3')
    expect(res.config_path).toBe(customPath)
    expect(res.written).toBe(true)
    expect(readFileSync(customPath, 'utf8')).toContain('default_autonomy: A3')

    // Also route via canonical ops.patrol.init with --yes --dry-run --json
    const jsonRes = await executePatrol('ops.patrol.init', {
      envVars: { HOME: fakeHome },
      flags: {
        yes: true,
        'dry-run': true,
        'skip-ping': true,
        harness: 'claude',
        autonomy: 'A2',
        json: true,
      },
      binaryExistsFn: (bin) => bin === 'claude' || bin === 'git' || bin === 'node',
      nodeVersion: 'v22.14.0',
    })
    expect(jsonRes.command_id).toBe('ops.patrol.init')
    expect(jsonRes.interactive).toBe(false)
    expect(jsonRes.dry_run).toBe(true)
    expect(jsonRes.autonomy).toBe('A2')
  })

  it('7. DX fixes: parseDaemonCliArgs supports --config & HOME isolation; buildAgentsSnapshotFromYaml avoids agy defaults for Claude/Codex; missing Console URL suggests aisaaskit login', async () => {
    const fakeHome = makeTempDir('patrol-dx-args-')
    const parsed = parseDaemonCliArgs(
      ['--config', '/custom/path/agents.yaml', '--delivery-mode', 'pull_request', '--no-host-deploy'],
      { HOME: fakeHome },
    )
    expect(parsed.agentsConfigPath).toBe('/custom/path/agents.yaml')
    expect(parsed.deliveryMode).toBe('pull_request')
    expect(parsed.hostDeploy).toBe(false)
    expect(parsed.stateDir).toBe(join(fakeHome, '.config', 'aisaas', 'patrol-daemon'))

    // Default agentsConfigPath respects passed envVars.HOME instead of module-load homedir
    const defaultParsed = parseDaemonCliArgs([], { HOME: fakeHome })
    expect(defaultParsed.agentsConfigPath).toBe(join(fakeHome, '.config', 'aisaas', 'agents.yaml'))

    // pipeline.mjs ops.patrol.daemon forwards --config, --delivery-mode, --no-host-deploy
    let capturedArgv: string[] = []
    await executePatrol('ops.patrol.daemon', {
      flags: {
        env: 'sandbox',
        once: true,
        config: '/tmp/my-agents.yaml',
        executor: 'auto',
        'delivery-mode': 'pull_request',
        'no-host-deploy': true,
      },
      runDaemonCli: async (argv: string[]) => {
        capturedArgv = argv
        return 0
      },
    })
    expect(capturedArgv).toContain('--agents-config')
    expect(capturedArgv).toContain('/tmp/my-agents.yaml')
    expect(capturedArgv).toContain('--delivery-mode')
    expect(capturedArgv).toContain('pull_request')
    expect(capturedArgv).toContain('--no-host-deploy')

    // buildAgentsSnapshotFromYaml without credential_ref for Claude/Codex does NOT leak ~/.gemini/antigravity-cli/...
    const claudeSnap = buildAgentsSnapshotFromYaml(
      {
        runner_id: 'indie-vps',
        instances: [
          {
            agent_id: 'claude-1',
            model_profile_id: 'claude-sonnet-4-6',
            roles: ['repairer'],
            tags: ['binary:claude'],
          },
          {
            agent_id: 'codex-1',
            model_profile_id: 'gpt-5-codex',
            roles: ['validator'],
            tags: ['binary:codex'],
          },
        ],
      },
      'fallback',
    )
    expect(claudeSnap?.instances?.[0]?.credential_ref).toBe('env:CLAUDE_CLI_AUTH')
    expect(claudeSnap?.instances?.[1]?.credential_ref).toBe('env:CODEX_CLI_AUTH')
    expect(JSON.stringify(claudeSnap)).not.toContain('antigravity-oauth-token')

    // Missing Dashboard URL error includes actionable `aisaaskit login` hint
    expect(() => loadDashboardConfig({ env: {} })).toThrow(/Dashboard URL not configured/)
    expect(() => loadDashboardConfig({ env: {} })).toThrow(/aisaaskit login/)

    // renderAgentsYaml rejects no internal leaks and uses clean portable structure
    const yaml = renderAgentsYaml({
      runnerId: 'patrol-dev',
      harness: 'claude',
      autonomy: 'A2',
      host: 'dev-laptop',
      worktreeRoot: '/tmp',
    })
    expect(yaml).not.toContain('/root')
  })

  it('8. v0.8.1 P2 hardening: validates --runner-id against ^[a-zA-Z0-9._-]{1,64}$ and quotes systemd ExecStart --config path', async () => {
    expect(normalizeRunnerIdInput('runner_prod-01.eu')).toBe('runner_prod-01.eu')
    expect(() => normalizeRunnerIdInput('bad; rm -rf /')).toThrow(/Invalid --runner-id/)
    expect(() => normalizeRunnerIdInput('bad\nnewline')).toThrow(/Invalid --runner-id/)
    expect(() => normalizeRunnerIdInput('$(whoami)')).toThrow(/Invalid --runner-id/)
    expect(() => normalizeRunnerIdInput('a'.repeat(65))).toThrow(/Invalid --runner-id/)

    const fakeHome = makeTempDir('patrol-runnerid-')
    await expect(
      runPatrolInit({
        envVars: { HOME: fakeHome },
        yes: true,
        dryRun: true,
        skipPing: true,
        runnerId: 'evil; echo pwned',
        binaryExistsFn: (bin) => bin === 'claude' || bin === 'git' || bin === 'node',
        nodeVersion: 'v22.14.0',
      }),
    ).rejects.toThrow(/Invalid --runner-id/)

    const snippets = buildHostingSnippets({
      configPath: '/Users/Jane Doe/.config/aisaas/agents.yaml',
      harness: 'claude',
      autonomy: 'A2',
      env: 'production',
      runnerId: 'runner_mac.01',
    })
    expect(snippets.systemd_unit).toContain(
      '--config "/Users/Jane Doe/.config/aisaas/agents.yaml"',
    )
    expect(snippets.systemd_unit).toContain('--runner-id runner_mac.01')
  })
})
