import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

async function initSampleApp(name = 'Agent Demo'): Promise<string> {
  const root = makeTempDir('aisaas-agent-app-')
  const appDir = join(root, 'agent-demo')
  const res = await runCli([
    'project',
    'init',
    name,
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('v0.2.17 aisaas project add agent [--with-sandbox] & capability.agent verification', () => {
  it('supports --dry-run preview with zero disk writes for both Mode A and Mode B', async () => {
    const appDir = await initSampleApp()
    const cfgBefore = readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')
    const profileBefore = readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8')
    const indexBefore = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')

    const res = await runCli([
      'project',
      'add',
      'agent',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    const data = env.data as {
      capability: string
      mode: string
      with_sandbox: boolean
      dry_run: boolean
      state: string
      files_written: string[]
      routes_scaffolded: string[]
      env_vars_required: string[]
      required_env_vars: string[]
      optional_env_vars: string[]
      next_steps: string[]
    }

    expect(data.capability).toBe('agent')
    expect(data.mode).toBe('edge')
    expect(data.with_sandbox).toBe(false)
    expect(data.dry_run).toBe(true)
    expect(data.state).toBe('planned')
    expect(data.routes_scaffolded).toEqual([
      '/api/agent/chat',
      '/api/agent/approve',
      '/api/agent/sessions/:id',
      '/api/agent/files',
      '/api/agent/files/download',
      '/api/agent/sessions',
    ])
    expect(data.env_vars_required).toEqual(['AI_GATEWAY_URL', 'AI_API_KEY'])
    expect(data.required_env_vars).toEqual(['AI_GATEWAY_URL', 'AI_API_KEY'])
    expect(data.optional_env_vars).toEqual([
      'AI_MODEL',
      'MCP_SERVER_URL',
      'MCP_SERVERS_JSON',
      'AGENT_SKILLS_JSON',
    ])
    expect(data.files_written).toEqual(
      expect.arrayContaining([
        'server/agent.ts',
        'server/index.ts',
        'web/src/components/AgentChat.tsx',
        'web/src/pages/CopilotPage.tsx',
        'web/src/App.tsx',
        'web/src/entry-server.tsx',
        '.dev.vars.example',
        'aisaas.config.ts',
        '.aisaas/profile.yaml',
      ]),
    )
    expect(data.next_steps.length).toBeGreaterThan(0)
    const installStepIdx = data.next_steps.findIndex((s) => s.includes('pnpm install'))
    const typecheckStepIdx = data.next_steps.findIndex((s) => s.includes('pnpm run typecheck'))
    expect(installStepIdx).toBeGreaterThanOrEqual(0)
    expect(typecheckStepIdx).toBeGreaterThan(installStepIdx)
    expect(
      data.next_steps.some(
        (s) =>
          s.includes('AI_GATEWAY_URL') &&
          s.includes('AI_API_KEY') &&
          s.includes('optional: AI_MODEL, MCP_SERVER_URL, MCP_SERVERS_JSON, AGENT_SKILLS_JSON'),
      ),
    ).toBe(true)

    // Also preview --with-sandbox in --dry-run
    const sandboxDry = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])
    expect(sandboxDry.exitCode).toBe(EXIT_CODES.OK)
    const sandboxDryData = JSON.parse(sandboxDry.stdout).data as {
      mode: string
      with_sandbox: boolean
      env_vars_required: string[]
      required_env_vars: string[]
      optional_env_vars: string[]
      files_written: string[]
      next_steps: string[]
    }
    expect(sandboxDryData.mode).toBe('sandbox')
    expect(sandboxDryData.with_sandbox).toBe(true)
    expect(sandboxDryData.env_vars_required).toEqual(['AI_GATEWAY_URL', 'AI_API_KEY'])
    expect(sandboxDryData.required_env_vars).toEqual(['AI_GATEWAY_URL', 'AI_API_KEY'])
    expect(sandboxDryData.optional_env_vars).toEqual([
      'AI_MODEL',
      'MCP_SERVER_URL',
      'MCP_SERVERS_JSON',
      'AGENT_SKILLS_JSON',
      'SANDBOX_URL',
      'SANDBOX_API_KEY',
    ])
    expect(
      sandboxDryData.next_steps.some(
        (s) =>
          s.includes('AI_GATEWAY_URL') &&
          s.includes('AI_API_KEY') &&
          s.includes(
            'optional: AI_MODEL, MCP_SERVER_URL, MCP_SERVERS_JSON, AGENT_SKILLS_JSON, SANDBOX_URL, SANDBOX_API_KEY',
          ),
      ),
    ).toBe(true)
    expect(
      sandboxDryData.next_steps.some(
        (s) => s.toLowerCase().includes('optional') && s.includes('SANDBOX_URL'),
      ),
    ).toBe(true)
    expect(sandboxDryData.files_written).toContain('wrangler.jsonc')

    // Zero disk mutations occurred
    expect(existsSync(join(appDir, 'server', 'agent.ts'))).toBe(false)
    expect(existsSync(join(appDir, 'web', 'src', 'components', 'AgentChat.tsx'))).toBe(false)
    expect(existsSync(join(appDir, 'web', 'src', 'pages', 'CopilotPage.tsx'))).toBe(false)
    expect(existsSync(join(appDir, '.dev.vars.example'))).toBe(false)
    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toBe(cfgBefore)
    expect(readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8')).toBe(profileBefore)
    expect(readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')).toBe(indexBefore)
  })

  it('scaffolds pure Edge Mode A (zero container, zero inline scripts) and passes aisaas project verify', async () => {
    const appDir = await initSampleApp()

    const res = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    const data = env.data as {
      capability: string
      mode: string
      with_sandbox: boolean
      state: string
      already_enabled: boolean
      capabilities: string[]
      files_written: string[]
      server_wired: boolean
    }

    expect(data.capability).toBe('agent')
    expect(data.mode).toBe('edge')
    expect(data.with_sandbox).toBe(false)
    expect(data.state).toBe('installed')
    expect(data.already_enabled).toBe(false)
    expect(data.server_wired).toBe(true)
    expect(data.capabilities).toContain('agent')

    // 1. Verify server/agent.ts exact kit subpath imports, guardrails, R2 fallback, and zero sandbox import
    const agentSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
    expect(agentSrc).toContain("'@aisaaskit/kit/ai'")
    expect(agentSrc).toContain('AiRouter')
    expect(agentSrc).toContain('buildCloudflareAiGatewayUrl')
    expect(agentSrc).toContain('createOpenAiCompatibleGatewayTransport')

    expect(agentSrc).toContain("'@aisaaskit/agent'")
    expect(agentSrc).toContain('createAgentLoop')
    expect(agentSrc).toContain('createMemoryAgentSessionStore')
    expect(agentSrc).toContain('createSqlAgentSessionStore')
    expect(agentSrc).toContain('createAgentHandlers')
    expect(agentSrc).toContain('defineAgentTool')

    expect(agentSrc).toContain("'@aisaaskit/agent/workspace-fs'")
    expect(agentSrc).toContain('createR2WorkspaceFS')
    expect(agentSrc).toContain('createMemoryWorkspaceFS')
    expect(agentSrc).toContain('createWorkspaceFsTools')

    expect(agentSrc).toContain("'@aisaaskit/agent/mcp-client'")
    expect(agentSrc).toContain('createMcpClientsFromEnv')
    expect(agentSrc).toContain('createMcpAgentTools')
    expect(agentSrc).toContain("'@aisaaskit/agent/skills'")
    expect(agentSrc).toContain('createAgentSkillRegistry')
    expect(agentSrc).toContain('createAgentSkillTools')
    expect(agentSrc).toContain('parseAgentSkillsEnv')
    expect(agentSrc).toContain('cachedSkillRegistries')
    expect(agentSrc).toContain('cachedMcpToolsets')
    expect(agentSrc).toContain('includeExternalCapabilities: false')

    expect(agentSrc).toContain("'@aisaaskit/kit/analytics'")
    expect(agentSrc).toContain('createDashboardUsageCostForwarder')
    expect(agentSrc).toContain('maxSteps: 10')
    expect(agentSrc).toContain('maxCostUsd: 0.25')
    expect(agentSrc).toContain("'/api/agent/chat'")
    expect(agentSrc).toContain("'/api/agent/approve'")
    expect(agentSrc).toContain("'/api/agent/files'")
    expect(agentSrc).toContain("'/api/agent/sessions/:id'")
    expect(agentSrc).not.toContain('@aisaaskit/agent/sandbox')

    // 1b. Verify package.json declares @aisaaskit/agent ^0.4.0
    const pkgJson = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(pkgJson.dependencies?.['@aisaaskit/agent']).toBe('^0.7.10')

    // 2. Verify server/index.ts mounts registerAgentRoutes(app) and wires /copilot SEO/prerender
    const serverIndexSrc = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
    expect(serverIndexSrc).toContain('registerAgentRoutes')
    expect(serverIndexSrc).toContain('registerAgentRoutes(app)')
    expect(serverIndexSrc).toContain("if (cleanPath === '/copilot')")
    expect(serverIndexSrc).toContain("'/copilot',")

    // 2b. Verify web/src/App.tsx and web/src/entry-server.tsx wire /copilot -> <CopilotPage />
    const appTsxSrc = readFileSync(join(appDir, 'web', 'src', 'App.tsx'), 'utf8')
    expect(appTsxSrc).toContain("import { CopilotPage } from './pages/CopilotPage'")
    expect(appTsxSrc).toContain("case '/copilot':")
    expect(appTsxSrc).toContain('<CopilotPage />')
    const entryServerSrc = readFileSync(join(appDir, 'web', 'src', 'entry-server.tsx'), 'utf8')
    expect(entryServerSrc).toContain("'/copilot',")

    // 2c. Verify tool-first template weeklyPatrol.ts env fallbacks & README Console telemetry docs
    const weeklyPatrolSrc = readFileSync(join(appDir, 'server', 'jobs', 'weeklyPatrol.ts'), 'utf8')
    expect(weeklyPatrolSrc).toContain('env.AISAAS_CONSOLE_URL || env.AISAAS_DASHBOARD_URL')
    expect(weeklyPatrolSrc).toContain(
      'env.AISAAS_CONTROL_TOKEN || env.AISAAS_DASHBOARD_TOKEN || env.DASHBOARD_API_TOKEN',
    )
    const readmeSrc = readFileSync(join(appDir, 'README.md'), 'utf8')
    expect(readmeSrc).toContain('Connect AISaaS Console Telemetry')
    expect(readmeSrc).toContain('aisaaskit login')
    expect(readmeSrc).toContain('wrangler secret put AISAAS_DASHBOARD_TOKEN --env production')
    expect(readmeSrc).toContain('aisaaskit project deploy ship --env sandbox')

    // 3. Verify CSP-safe React AgentChat.tsx + CopilotPage.tsx (zero inline scripts)
    const reactPath = join(appDir, 'web', 'src', 'components', 'AgentChat.tsx')
    const reactSrc = readFileSync(reactPath, 'utf8')
    expect(reactSrc).not.toMatch(/<script\b/i)
    expect(reactSrc).toContain('text/event-stream')
    expect(reactSrc).toContain('approval.required')
    expect(reactSrc).toContain('tool.start')
    expect(reactSrc).toContain('data-agent-chat="true"')

    const copilotSrc = readFileSync(join(appDir, 'web', 'src', 'pages', 'CopilotPage.tsx'), 'utf8')
    expect(copilotSrc).toContain('<AgentChat')

    // 4. Verify .dev.vars.example placeholders
    const devVarsSrc = readFileSync(join(appDir, '.dev.vars.example'), 'utf8')
    expect(devVarsSrc).toContain('AI_GATEWAY_URL=')
    expect(devVarsSrc).toContain('AI_API_KEY=')
    expect(devVarsSrc).toContain('MCP_SERVER_URL=')
    expect(devVarsSrc).not.toContain('SANDBOX_URL=')

    // 5. Passes aisaas project verify --json
    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyData = JSON.parse(verifyRes.stdout).data as {
      passed: boolean
      sdk_wiring: { used_subpaths: string[] }
      checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
    }
    expect(verifyData.passed).toBe(true)
    expect(verifyData.sdk_wiring.used_subpaths).toEqual(
      expect.arrayContaining([
        '@aisaaskit/kit/ai',
        '@aisaaskit/agent',
        '@aisaaskit/agent/workspace-fs',
        '@aisaaskit/agent/mcp-client',
      ]),
    )
    const agentCapCheck = verifyData.checks.find((c) => c.id === 'capability.agent')
    expect(agentCapCheck).toBeDefined()
    expect(agentCapCheck?.passed).toBe(true)
    expect(agentCapCheck?.details).toMatchObject({
      name: 'agent',
      mode: 'edge',
      sandbox: false,
      state: 'installed',
    })

    // 6. Verify capability.agent catches inline <script> and missing maxSteps/maxCostUsd guardrails
    writeFileSync(reactPath, `${reactSrc}\n<script>window.__inline = 1</script>\n`, 'utf8')
    const failInline = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(failInline.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(failInline.stdout).toContain('inline <script> prohibited by CSP')
    writeFileSync(reactPath, reactSrc, 'utf8')

    const agentPath = join(appDir, 'server', 'agent.ts')
    writeFileSync(agentPath, agentSrc.replaceAll('maxCostUsd: 0.25', 'costCapDisabled: 0'), 'utf8')
    const failGuardrail = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(failGuardrail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(failGuardrail.stdout).toContain('maxCostUsd guardrail')
    writeFileSync(agentPath, agentSrc, 'utf8')

    // 6b. Removing @aisaaskit/agent from package.json fails capability.agent
    const pkgPath = join(appDir, 'package.json')
    const origPkg = readFileSync(pkgPath, 'utf8')
    const parsedPkg = JSON.parse(origPkg) as { dependencies?: Record<string, string> }
    delete parsedPkg.dependencies?.['@aisaaskit/agent']
    writeFileSync(pkgPath, JSON.stringify(parsedPkg, null, 2) + '\n', 'utf8')
    const failMissingDep = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(failMissingDep.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(failMissingDep.stdout).toContain('package.json @aisaaskit/agent dependency')
    writeFileSync(pkgPath, origPkg, 'utf8')

    expect((await runCli(['project', 'verify', '--dir', appDir, '--json'])).exitCode).toBe(
      EXIT_CODES.OK,
    )
  })

  it('scaffolds Mode B with --with-sandbox (@aisaaskit/agent/sandbox, requireExecApproval: true, env/wrangler hints) and passes aisaas project verify', async () => {
    const appDir = await initSampleApp()

    const res = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    const data = env.data as {
      mode: string
      with_sandbox: boolean
      state: string
      env_vars_required: string[]
      required_env_vars: string[]
      optional_env_vars: string[]
      next_steps: string[]
    }
    expect(data.mode).toBe('sandbox')
    expect(data.with_sandbox).toBe(true)
    expect(data.state).toBe('installed')
    expect(data.env_vars_required).toEqual(['AI_GATEWAY_URL', 'AI_API_KEY'])
    expect(data.required_env_vars).toEqual(['AI_GATEWAY_URL', 'AI_API_KEY'])
    expect(data.optional_env_vars).toEqual([
      'AI_MODEL',
      'MCP_SERVER_URL',
      'MCP_SERVERS_JSON',
      'AGENT_SKILLS_JSON',
      'SANDBOX_URL',
      'SANDBOX_API_KEY',
    ])
    expect(
      data.next_steps.some(
        (s) =>
          s.includes('AI_GATEWAY_URL') &&
          s.includes('AI_API_KEY') &&
          s.includes(
            'optional: AI_MODEL, MCP_SERVER_URL, MCP_SERVERS_JSON, AGENT_SKILLS_JSON, SANDBOX_URL, SANDBOX_API_KEY',
          ),
      ),
    ).toBe(true)

    const agentPath = join(appDir, 'server', 'agent.ts')
    const agentSrc = readFileSync(agentPath, 'utf8')
    expect(agentSrc).toContain("'@aisaaskit/agent/sandbox'")
    expect(agentSrc).toContain('createCloudflareSandboxAdapter')
    expect(agentSrc).toContain('createHttpSandboxAdapter')
    expect(agentSrc).toContain('createSandboxTools')
    expect(agentSrc).toContain('requireExecApproval: true')

    const devVarsSrc = readFileSync(join(appDir, '.dev.vars.example'), 'utf8')
    expect(devVarsSrc).toContain('SANDBOX_URL=')
    expect(devVarsSrc).toContain('SANDBOX_API_KEY=')

    const wranglerSrc = readFileSync(join(appDir, 'wrangler.jsonc'), 'utf8')
    expect(wranglerSrc).toContain('SANDBOX')
    expect(wranglerSrc).toContain('durable_objects')

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyData = JSON.parse(verifyRes.stdout).data as {
      passed: boolean
      sdk_wiring: { used_subpaths: string[] }
      checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
    }
    expect(verifyData.passed).toBe(true)
    expect(verifyData.sdk_wiring.used_subpaths).toContain('@aisaaskit/agent/sandbox')
    const agentCapCheck = verifyData.checks.find((c) => c.id === 'capability.agent')
    expect(agentCapCheck?.passed).toBe(true)
    expect(agentCapCheck?.details).toMatchObject({
      name: 'agent',
      mode: 'sandbox',
      sandbox: true,
      state: 'installed',
    })

    // Removing @aisaaskit/agent/sandbox import when sandbox sub-option is enabled fails app verify
    writeFileSync(
      agentPath,
      agentSrc.replace("'@aisaaskit/agent/sandbox'", "'./unused-local-stub'"),
      'utf8',
    )
    const failSandboxVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(failSandboxVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(failSandboxVerify.stdout).toContain('@aisaaskit/agent/sandbox import')
    writeFileSync(agentPath, agentSrc, 'utf8')
  })

  it('is strictly idempotent when running app add agent (and --with-sandbox) multiple times and rejects invalid flag combinations', async () => {
    const appDir = await initSampleApp()

    // Reject --with-sandbox on non-agent capabilities
    const badFlag = await runCli([
      'project',
      'add',
      'billing',
      '--with-sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(badFlag.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    // Mode A run 1 & run 2
    const run1 = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(run1.exitCode).toBe(EXIT_CODES.OK)

    const snapshotFiles = [
      'server/agent.ts',
      'server/index.ts',
      'web/src/App.tsx',
      'web/src/entry-server.tsx',
      'web/src/components/AgentChat.tsx',
      'web/src/pages/CopilotPage.tsx',
      '.dev.vars.example',
      'aisaas.config.ts',
      '.aisaas/profile.yaml',
    ] as const
    const modeASnapshot = Object.fromEntries(
      snapshotFiles.map((rel) => [rel, readFileSync(join(appDir, rel), 'utf8')]),
    )

    const run2 = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(run2.exitCode).toBe(EXIT_CODES.OK)
    const data2 = JSON.parse(run2.stdout).data as {
      already_enabled: boolean
      files_written: string[]
      modified_files: string[]
      env_vars_added: string[]
    }
    expect(data2.already_enabled).toBe(true)
    expect(data2.files_written).toEqual([])
    expect(data2.modified_files).toEqual([])
    expect(data2.env_vars_added).toEqual([])

    for (const rel of snapshotFiles) {
      expect(readFileSync(join(appDir, rel), 'utf8')).toBe(modeASnapshot[rel])
    }

    // Upgrade Mode A -> Mode B (--with-sandbox), then verify Mode B idempotency
    const upgradeRun = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(upgradeRun.exitCode).toBe(EXIT_CODES.OK)

    const modeBFiles = [...snapshotFiles, 'wrangler.jsonc'] as const
    const modeBSnapshot = Object.fromEntries(
      modeBFiles.map((rel) => [rel, readFileSync(join(appDir, rel), 'utf8')]),
    )

    const sandboxRun2 = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(sandboxRun2.exitCode).toBe(EXIT_CODES.OK)
    const sandboxData2 = JSON.parse(sandboxRun2.stdout).data as {
      already_enabled: boolean
      files_written: string[]
      modified_files: string[]
    }
    expect(sandboxData2.already_enabled).toBe(true)
    expect(sandboxData2.files_written).toEqual([])
    expect(sandboxData2.modified_files).toEqual([])

    for (const rel of modeBFiles) {
      expect(readFileSync(join(appDir, rel), 'utf8')).toBe(modeBSnapshot[rel])
    }

    const verifyFinal = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyFinal.exitCode).toBe(EXIT_CODES.OK)
  })

  it('v0.4.1 P0-5: passes project verify with a migration warning for legitimate legacy kit <0.4.0 agent apps, while failing hard for kit >=0.4.0', async () => {
    const appDir = await initSampleApp('Legacy Agent App')
    const addRes = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    // Convert scaffolded app into a legitimate pre-v0.4.0 app: kit ^0.3.25, no @aisaaskit/agent dep, legacy @aisaaskit/kit/agent + @aisaaskit/kit/sandbox imports
    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
    }
    pkg.dependencies['@aisaaskit/core'] = '^0.3.25'
    pkg.dependencies['@aisaaskit/kit'] = '^0.3.25'
    delete pkg.dependencies['@aisaaskit/agent']
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    const agentPath = join(appDir, 'server', 'agent.ts')
    const v04AgentSrc = readFileSync(agentPath, 'utf8')
    const legacyAgentSrc = v04AgentSrc
      .replaceAll("'@aisaaskit/agent'", "'@aisaaskit/kit/agent'")
      .replaceAll("'@aisaaskit/agent/sandbox'", "'@aisaaskit/kit/sandbox'")
      .replaceAll("'@aisaaskit/agent/workspace-fs'", "'@aisaaskit/kit/workspace-fs'")
      .replaceAll("'@aisaaskit/agent/mcp-client'", "'@aisaaskit/kit/mcp-client'")
      .replaceAll("'@aisaaskit/agent/skills'", "'@aisaaskit/kit/agent-skills'")
    writeFileSync(agentPath, legacyAgentSrc, 'utf8')

    const legacyVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(legacyVerify.exitCode).toBe(EXIT_CODES.OK)
    const legacyEnv = JSON.parse(legacyVerify.stdout) as {
      notices: string[]
      data: {
        passed: boolean
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[]; warnings?: string[] } }>
      }
    }
    expect(legacyEnv.data.passed).toBe(true)
    const agentCheck = legacyEnv.data.checks.find((c) => c.id === 'capability.agent')
    expect(agentCheck?.passed).toBe(true)
    expect(agentCheck?.details?.missing).toEqual([])
    expect(
      agentCheck?.details?.warnings?.some((w) => w.includes('aisaaskit project upgrade --apply --migrate')),
    ).toBe(true)
    expect(
      legacyEnv.notices.some((n) => n.includes('aisaaskit project upgrade --apply --migrate')),
    ).toBe(true)

    // For kit >= 0.4.0, legacy imports & missing @aisaaskit/agent MUST still fail hard
    pkg.dependencies['@aisaaskit/kit'] = '^0.4.0'
    pkg.dependencies['@aisaaskit/core'] = '^0.4.0'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    const strictVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(strictVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const strictCheck = (
      JSON.parse(strictVerify.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.agent')
    expect(strictCheck?.passed).toBe(false)
    expect(strictCheck?.details?.missing).toEqual(
      expect.arrayContaining([
        'package.json @aisaaskit/agent dependency',
        'server/agent.ts @aisaaskit/agent import',
        'server/agent.ts @aisaaskit/agent/sandbox import (required when agent.sandbox is enabled)',
      ]),
    )

    // v0.4.2: compound range checks (`^0.3.44 || ^0.4.1`, `0.4.0-rc.1`, `0.3.x`, `@aisaas/kit`)
    // and accurate sandbox-only missing message for legacy 0.3 apps
    for (const nonLegacySpec of ['^0.3.44 || ^0.4.1', '0.4.0-rc.1']) {
      pkg.dependencies['@aisaaskit/kit'] = nonLegacySpec
      pkg.dependencies['@aisaaskit/core'] = '^0.4.0'
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      const res = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(res.exitCode, `spec=${nonLegacySpec}`).toBe(EXIT_CODES.GATE_FAILED)
      const chk = (
        JSON.parse(res.stdout).data as {
          checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
        }
      ).checks.find((c) => c.id === 'capability.agent')
      expect(chk?.passed, `spec=${nonLegacySpec}`).toBe(false)
      expect(chk?.details?.missing).toContain('package.json @aisaaskit/agent dependency')
    }

    // `0.3.x` is strictly pre-v0.4.0 -> passes with migration warning
    pkg.dependencies['@aisaaskit/kit'] = '0.3.x'
    pkg.dependencies['@aisaaskit/core'] = '0.3.x'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    const xRangeRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(xRangeRes.exitCode).toBe(EXIT_CODES.OK)

    // Legacy `@aisaas/kit` alias with pre-v0.4.0 range -> passes with migration warning
    delete pkg.dependencies['@aisaaskit/kit']
    pkg.dependencies['@aisaas/kit'] = '^0.3.25'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    const aliasRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(aliasRes.exitCode).toBe(EXIT_CODES.OK)

    // Sandbox-only missing on legacy 0.3 app -> reports ONLY missing @aisaaskit/kit/sandbox (noting 0.3 vs 0.4), NOT @aisaaskit/agent dependency!
    writeFileSync(
      agentPath,
      legacyAgentSrc.replaceAll("'@aisaaskit/kit/sandbox'", "'./local-stub'"),
      'utf8',
    )
    const sandboxOnlyMissing = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(sandboxOnlyMissing.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const sandboxChk = (
      JSON.parse(sandboxOnlyMissing.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.agent')
    expect(sandboxChk?.passed).toBe(false)
    expect(sandboxChk?.details?.missing).toEqual([
      'server/agent.ts @aisaaskit/kit/sandbox import (required when agent.sandbox is enabled on legacy v0.3; or upgrade to @aisaaskit/agent/sandbox on v0.4+)',
    ])
  })
})
