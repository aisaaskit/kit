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
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/core/contracts'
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
        '.dev.vars.example',
        'aisaas.config.ts',
        '.aisaas/profile.yaml',
      ]),
    )
    expect(data.next_steps.length).toBeGreaterThan(0)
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

    expect(agentSrc).toContain("'@aisaaskit/kit/agent'")
    expect(agentSrc).toContain('createAgentLoop')
    expect(agentSrc).toContain('createMemoryAgentSessionStore')
    expect(agentSrc).toContain('createSqlAgentSessionStore')
    expect(agentSrc).toContain('createAgentHandlers')
    expect(agentSrc).toContain('defineAgentTool')

    expect(agentSrc).toContain("'@aisaaskit/kit/workspace-fs'")
    expect(agentSrc).toContain('createR2WorkspaceFS')
    expect(agentSrc).toContain('createMemoryWorkspaceFS')
    expect(agentSrc).toContain('createWorkspaceFsTools')

    expect(agentSrc).toContain("'@aisaaskit/kit/mcp-client'")
    expect(agentSrc).toContain('createMcpClientsFromEnv')
    expect(agentSrc).toContain('createMcpAgentTools')
    expect(agentSrc).toContain("'@aisaaskit/kit/agent-skills'")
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
    expect(agentSrc).not.toContain('@aisaaskit/kit/sandbox')

    // 2. Verify server/index.ts mounts registerAgentRoutes(app)
    const serverIndexSrc = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
    expect(serverIndexSrc).toContain('registerAgentRoutes')
    expect(serverIndexSrc).toContain('registerAgentRoutes(app)')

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
        '@aisaaskit/kit/agent',
        '@aisaaskit/kit/workspace-fs',
        '@aisaaskit/kit/mcp-client',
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

    expect((await runCli(['project', 'verify', '--dir', appDir, '--json'])).exitCode).toBe(
      EXIT_CODES.OK,
    )
  })

  it('scaffolds Mode B with --with-sandbox (@aisaaskit/kit/sandbox, requireExecApproval: true, env/wrangler hints) and passes aisaas project verify', async () => {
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
    expect(agentSrc).toContain("'@aisaaskit/kit/sandbox'")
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
    expect(verifyData.sdk_wiring.used_subpaths).toContain('@aisaaskit/kit/sandbox')
    const agentCapCheck = verifyData.checks.find((c) => c.id === 'capability.agent')
    expect(agentCapCheck?.passed).toBe(true)
    expect(agentCapCheck?.details).toMatchObject({
      name: 'agent',
      mode: 'sandbox',
      sandbox: true,
      state: 'installed',
    })

    // Removing @aisaaskit/kit/sandbox import when sandbox sub-option is enabled fails app verify
    writeFileSync(
      agentPath,
      agentSrc.replace("'@aisaaskit/kit/sandbox'", "'./unused-local-stub'"),
      'utf8',
    )
    const failSandboxVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(failSandboxVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(failSandboxVerify.stdout).toContain('@aisaaskit/kit/sandbox import')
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
})
