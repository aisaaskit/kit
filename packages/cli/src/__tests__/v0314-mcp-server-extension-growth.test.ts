import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { createMcpServerHandler } from '../../../agent/dist/mcp-server.js'
import { runCli } from '../index.js'
import { runMcpComplianceProbe } from '../services/project/qa/index.js'
import { computeMcpFunnel, detectCwsBotInstallInflation } from '../services/growth/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

async function initSampleApp(name = 'Platform Demo'): Promise<string> {
  const root = makeTempDir('aisaas-v0314-')
  const appDir = join(root, 'platform-demo')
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

describe('v0.3.14 project add mcp-server & capability.mcp_server verification', () => {
  it('supports --dry-run, scaffolds & wires server/mcp.ts idempotently, and verifies capability.mcp_server', async () => {
    const appDir = await initSampleApp('AngleCue Demo')
    const indexBefore = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
    const cfgBefore = readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')

    // 1. --dry-run preview with zero disk writes
    const dryRes = await runCli([
      'project',
      'add',
      'mcp-server',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryEnv = CliEnvelopeSchema.parse(JSON.parse(dryRes.stdout))
    const dryData = dryEnv.data as {
      capability: string
      dry_run: boolean
      state: string
      files_written: string[]
      routes_scaffolded: string[]
    }
    expect(dryData.capability).toBe('mcp-server')
    expect(dryData.dry_run).toBe(true)
    expect(dryData.state).toBe('planned')
    expect(dryData.files_written).toEqual(
      expect.arrayContaining(['server/mcp.ts', 'server.json', 'server/index.ts']),
    )
    expect(dryData.routes_scaffolded).toContain('/api/mcp')
    expect(dryData.routes_scaffolded).toContain('/.well-known/mcp/server-card.json')
    expect(existsSync(join(appDir, 'server', 'mcp.ts'))).toBe(false)
    expect(readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')).toBe(indexBefore)
    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toBe(cfgBefore)

    // 2. Real install
    const addRes = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    const addData = JSON.parse(addRes.stdout).data as {
      capability: string
      state: string
      already_enabled: boolean
      server_wired: boolean
      capabilities: string[]
      files_written: string[]
    }
    expect(addData.capability).toBe('mcp-server')
    expect(addData.state).toBe('installed')
    expect(addData.already_enabled).toBe(false)
    expect(addData.server_wired).toBe(true)
    expect(addData.capabilities).toContain('mcp-server')
    expect(existsSync(join(appDir, 'server', 'mcp.ts'))).toBe(true)
    expect(existsSync(join(appDir, 'server.json'))).toBe(true)
    expect(readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')).toContain(
      'registerMcpRoutes(app)',
    )
    expect(readFileSync(join(appDir, 'server', 'mcp.ts'), 'utf8')).toContain(
      '@aisaaskit/agent/mcp-server',
    )
    const mcpPkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(mcpPkg.dependencies?.['@aisaaskit/agent']).toBe('^0.7.14')

    // 3. Idempotent re-run
    const secondRes = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(secondRes.exitCode).toBe(EXIT_CODES.OK)
    const secondData = JSON.parse(secondRes.stdout).data as {
      already_enabled: boolean
      files_written: string[]
      modified_files: string[]
    }
    expect(secondData.already_enabled).toBe(true)
    expect(secondData.files_written).toEqual([])
    expect(secondData.modified_files).toEqual([])

    // 4. project verify passes capability.mcp_server & detects @aisaaskit/agent/mcp-server subpath
    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyData = JSON.parse(verifyRes.stdout).data as {
      checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      sdk_wiring: { used_subpaths: string[] }
    }
    const mcpCheck = verifyData.checks.find((c) => c.id === 'capability.mcp_server')
    expect(mcpCheck?.passed).toBe(true)
    expect(verifyData.sdk_wiring.used_subpaths).toContain('@aisaaskit/agent/mcp-server')

    // 5. Tampering with server/index.ts wiring fails capability.mcp_server
    const wiredIndex = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
    writeFileSync(
      join(appDir, 'server', 'index.ts'),
      wiredIndex.replace('registerMcpRoutes(app)', '// unwired'),
    )
    const verifyBroken = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyBroken.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const brokenCheck = (
      JSON.parse(verifyBroken.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.mcp_server')
    expect(brokenCheck?.passed).toBe(false)
    expect(brokenCheck?.details?.missing).toContain('server/index.ts registerMcpRoutes(app)')

    // 6. Removing @aisaaskit/agent dependency from package.json fails capability.mcp_server
    writeFileSync(join(appDir, 'server', 'index.ts'), wiredIndex)
    const pkgPath = join(appDir, 'package.json')
    const origPkg = readFileSync(pkgPath, 'utf8')
    const parsedPkg = JSON.parse(origPkg) as { dependencies?: Record<string, string> }
    delete parsedPkg.dependencies?.['@aisaaskit/agent']
    writeFileSync(pkgPath, JSON.stringify(parsedPkg, null, 2) + '\n')
    const verifyNoDep = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyNoDep.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const noDepCheck = (
      JSON.parse(verifyNoDep.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.mcp_server')
    expect(noDepCheck?.passed).toBe(false)
    expect(noDepCheck?.details?.missing).toContain('package.json @aisaaskit/agent dependency')
    writeFileSync(pkgPath, origPkg)
  })

  it('createMcpServerHandler passes 100% of runMcpComplianceProbe (qa.mcp) checks', async () => {
    const handler = createMcpServerHandler({
      name: 'probe-mcp',
      version: '1.0.0',
      freeApiKeyUrl: 'https://probe.example.com/account',
      upgradeUrl: 'https://probe.example.com/pricing',
      tools: [
        {
          name: 'inspect_site',
          description: 'Inspect site',
          access: 'authenticated',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ ok: true }),
        },
      ],
      authenticate: async () => ({ status: 'anonymous' }),
    })

    const report = await runMcpComplianceProbe('https://probe.example.com/api/mcp', {
      fetchImpl: (input, init) => handler(new Request(String(input), init)),
    })
    expect(report.passed).toBe(true)
    expect(report.server_name).toBe('probe-mcp')
    expect(report.tools).toEqual(['inspect_site'])
    expect(
      report.checks.find((c) => c.id === 'mcp.unauth_tool_call')?.details?.auth_guide_url_detected,
    ).toBe(true)
  })
})

describe('v0.3.14 project add extension & capability.extension verification', () => {
  it('scaffolds MV3 Side Panel extension + reproducible zip packer + strict origin guard and verifies all checks', async () => {
    const appDir = await initSampleApp('DTCShield Demo')

    // 1. --dry-run preview
    const dryRes = await runCli([
      'project',
      'add',
      'extension',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dryRes.stdout).data as {
      capability: string
      state: string
      files_written: string[]
    }
    expect(dryData.capability).toBe('extension')
    expect(dryData.state).toBe('planned')
    expect(dryData.files_written).toEqual(
      expect.arrayContaining([
        'extension/manifest.json',
        'extension/background.js',
        'extension/sidepanel.html',
        'extension/sidepanel.js',
        'scripts/pack-extension.mjs',
        'server/extension-cors.ts',
      ]),
    )
    expect(existsSync(join(appDir, 'extension', 'manifest.json'))).toBe(false)

    // 2. Real install
    const addRes = await runCli(['project', 'add', 'extension', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    const addData = JSON.parse(addRes.stdout).data as {
      state: string
      already_enabled: boolean
      capabilities: string[]
    }
    expect(addData.state).toBe('installed')
    expect(addData.already_enabled).toBe(false)
    expect(addData.capabilities).toContain('extension')

    const manifest = JSON.parse(
      readFileSync(join(appDir, 'extension', 'manifest.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.side_panel).toEqual({ default_path: 'sidepanel.html' })
    expect(manifest.background).toMatchObject({ service_worker: 'background.js' })
    expect(readFileSync(join(appDir, 'extension', 'background.js'), 'utf8')).toContain(
      'x-aisaas-client',
    )
    expect(readFileSync(join(appDir, 'server', 'extension-cors.ts'), 'utf8')).toContain(
      'createExtensionOriginGuard',
    )

    // 3. Idempotent re-run
    const reRun = await runCli(['project', 'add', 'extension', '--dir', appDir, '--json'])
    expect(JSON.parse(reRun.stdout).data.already_enabled).toBe(true)
    expect(JSON.parse(reRun.stdout).data.files_written).toEqual([])

    // 4. project verify passes before zip exists
    const verify1 = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verify1.exitCode).toBe(EXIT_CODES.OK)
    const verify1Data = JSON.parse(verify1.stdout).data as {
      checks: Array<{ id: string; passed: boolean }>
    }
    expect(verify1Data.checks.find((c) => c.id === 'capability.extension')?.passed).toBe(true)

    // 5. Run pack-extension.mjs twice -> byte-identical SHA-256 and passes zip sync verify
    execFileSync(process.execPath, [join(appDir, 'scripts', 'pack-extension.mjs')], {
      cwd: appDir,
    })
    const zip1 = readFileSync(join(appDir, 'dist', 'extension.zip'))
    const sha1 = createHash('sha256').update(zip1).digest('hex')
    execFileSync(process.execPath, [join(appDir, 'scripts', 'pack-extension.mjs')], {
      cwd: appDir,
    })
    const zip2 = readFileSync(join(appDir, 'dist', 'extension.zip'))
    const sha2 = createHash('sha256').update(zip2).digest('hex')
    expect(sha2).toBe(sha1)

    const verifyPacked = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyPacked.exitCode).toBe(EXIT_CODES.OK)

    // 6. Modifying extension/background.js without repacking fails zip sync check
    const origBg = readFileSync(join(appDir, 'extension', 'background.js'), 'utf8')
    writeFileSync(join(appDir, 'extension', 'background.js'), origBg + '\n// drifted\n')
    const verifyStale = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyStale.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const staleCheck = (
      JSON.parse(verifyStale.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.extension')
    expect(staleCheck?.passed).toBe(false)
    expect(staleCheck?.details?.missing?.some((m) => m.includes('out of sync'))).toBe(true)

    // Restore background.js & test <all_urls> and chrome-extension://* detection
    writeFileSync(join(appDir, 'extension', 'background.js'), origBg)
    const origManifest = readFileSync(join(appDir, 'extension', 'manifest.json'), 'utf8')
    writeFileSync(
      join(appDir, 'extension', 'manifest.json'),
      JSON.stringify({ ...manifest, host_permissions: ['<all_urls>'] }, null, 2),
    )
    const verifyBroad = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyBroad.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const broadCheck = (
      JSON.parse(verifyBroad.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.extension')
    expect(broadCheck?.passed).toBe(false)
    expect(broadCheck?.details?.missing?.some((m) => m.includes('<all_urls>'))).toBe(true)

    writeFileSync(join(appDir, 'extension', 'manifest.json'), origManifest)
    const origCors = readFileSync(join(appDir, 'server', 'extension-cors.ts'), 'utf8')
    writeFileSync(
      join(appDir, 'server', 'extension-cors.ts'),
      origCors + "\nexport const BAD = 'chrome-extension://*'\n",
    )
    const verifyWildcard = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyWildcard.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const wildcardCheck = (
      JSON.parse(verifyWildcard.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.extension')
    expect(wildcardCheck?.passed).toBe(false)
    expect(
      wildcardCheck?.details?.missing?.some((m) => m.includes('chrome-extension://*')),
    ).toBe(true)
  })
})

describe('v0.3.14 growth breakdown --by mcp funnel & CWS bot install inflation diagnostics', () => {
  it('attaches mcp_funnel metrics and P2 cws_bot_install_inflation alert on inflated CWS data', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/mcp?')) {
        return new Response(
          JSON.stringify({
            days: 7,
            handshakes: 80,
            tools: [
              { name: 'scan_store', calls: 15, successes: 12, errors: 3 },
              { name: 'check_policy', calls: 5, successes: 5, errors: 0 },
            ],
            cws: {
              summary: {
                installs: 60,
                pageViews: 8,
                latestUsers7d: 4,
                extension_usage: 11,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/diagnose?')) {
        return new Response(
          JSON.stringify({
            project_id: 'dtcshield',
            cws: {
              summary: {
                installs: 45,
                pageViews: 5,
                latestUsers7d: 3,
              },
            },
            alerts: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    })

    const mcpRes = await runCli([
      'growth',
      'breakdown',
      '--project',
      'dtcshield',
      '--by',
      'mcp',
      '--days',
      '7',
      '--env',
      'production',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(mcpRes.exitCode).toBe(EXIT_CODES.OK)
    const mcpData = JSON.parse(mcpRes.stdout).data as {
      by: string
      mcp_funnel: {
        handshakes: number
        tool_calls: number
        tool_successes: number
        tool_errors: number
        handshake_to_call_pct: number | null
        tool_success_rate_pct: number | null
      }
      cws_diagnostics: {
        bot_install_inflation_suspected: boolean
        severity: string
        code: string
        install_to_pageview_ratio: number
        true_activation_metrics: string[]
      }
      alerts: Array<{ code: string; severity: string; metrics: Record<string, number> }>
    }

    expect(mcpData.by).toBe('mcp')
    expect(mcpData.mcp_funnel).toEqual({
      handshakes: 80,
      tool_calls: 20,
      tool_successes: 17,
      tool_errors: 3,
      handshake_to_call_pct: 25,
      tool_success_rate_pct: 85,
    })
    expect(mcpData.cws_diagnostics).toMatchObject({
      bot_install_inflation_suspected: true,
      severity: 'P2',
      code: 'cws_bot_install_inflation',
      install_to_pageview_ratio: 7.5,
      true_activation_metrics: ['latestUsers7d', 'extension_usage'],
    })
    expect(mcpData.alerts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'cws_bot_install_inflation',
          severity: 'P2',
        }),
      ]),
    )

    // Also verified on growth diagnose
    const diagRes = await runCli([
      'growth',
      'diagnose',
      '--project',
      'dtcshield',
      '--days',
      '7',
      '--env',
      'production',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(diagRes.exitCode).toBe(EXIT_CODES.OK)
    const diagData = JSON.parse(diagRes.stdout).data as {
      cws_diagnostics: { bot_install_inflation_suspected: boolean }
      alerts: Array<{ code: string; severity: string }>
    }
    expect(diagData.cws_diagnostics.bot_install_inflation_suspected).toBe(true)
    expect(diagData.alerts[0]).toMatchObject({
      code: 'cws_bot_install_inflation',
      severity: 'P2',
    })
  })

  it('does not flag healthy CWS install ratios or low install counts, and handles zero-handshake mcp_funnel safely', () => {
    const healthy = detectCwsBotInstallInflation({
      cws: { summary: { installs: 30, pageViews: 200, latestUsers7d: 22 } },
    })
    expect(healthy?.diagnostics.bot_install_inflation_suspected).toBe(false)
    expect(healthy?.alert).toBeNull()

    const lowVolume = detectCwsBotInstallInflation({
      cws: { summary: { installs: 12, pageViews: 1, latestUsers7d: 1 } },
    })
    expect(lowVolume?.diagnostics.bot_install_inflation_suspected).toBe(false)
    expect(lowVolume?.alert).toBeNull()

    const highActive = detectCwsBotInstallInflation({
      cws: { summary: { installs: 100, pageViews: 10, latestUsers7d: 40 } },
    })
    expect(highActive?.diagnostics.bot_install_inflation_suspected).toBe(false)
    expect(highActive?.alert).toBeNull()

    const zeroFunnel = computeMcpFunnel({}, [])
    expect(zeroFunnel).toEqual({
      handshakes: 0,
      tool_calls: 0,
      tool_successes: 0,
      tool_errors: 0,
      handshake_to_call_pct: null,
      tool_success_rate_pct: null,
    })
  })
})

describe("computeMcpFunnel live Console mcp_summary camelCase parity", () => {
  it("reads handshakeCalls, toolCalls, toolOk, toolErr, and toolAuthFail from payload.mcp_summary", async () => {
    const { computeMcpFunnel } = await import("../services/growth/index.js")
    const res = computeMcpFunnel(
      {
        mcp_summary: {
          total: 8211,
          ok: 7928,
          authFail: 69,
          err: 214,
          toolCalls: 77,
          toolOk: 1,
          toolAuthFail: 69,
          toolErr: 7,
          handshakeCalls: 8134,
        },
      },
      [],
    )
    expect(res.handshakes).toBe(8134)
    expect(res.tool_calls).toBe(77)
    expect(res.tool_successes).toBe(1)
    expect(res.tool_errors).toBe(76)
    expect(res.handshake_to_call_pct).toBe(0.95)
    expect(res.tool_success_rate_pct).toBe(1.3)
  })
})

describe('v0.3.18 review fixes — non-destructive scaffold, multi-line Hono wiring, security & growth edge cases', () => {
  it('never overwrites customized user files on project add mcp-server/extension unless --force is passed', async () => {
    const appDir = await initSampleApp('Preserve Demo')

    // Configure real production domain via domains: { production: 'https://...' }
    const cfgPath = join(appDir, 'aisaas.config.ts')
    const cfgOrig = readFileSync(cfgPath, 'utf8')
    writeFileSync(
      cfgPath,
      cfgOrig.replace(
        /domains:\s*\{[^}]*\}/,
        `domains: {\n    sandbox: 'https://sbx.preserve-real.io/',\n    production: 'https://preserve-real.io/',\n  }`,
      ),
    )

    // Initial install of mcp-server & extension
    const addMcp = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(addMcp.exitCode).toBe(EXIT_CODES.OK)
    const addExt = await runCli(['project', 'add', 'extension', '--dir', appDir, '--json'])
    expect(addExt.exitCode).toBe(EXIT_CODES.OK)

    // Generated files use real production domain (not *.example.com) and SHA-256 auth + try/catch registry auth
    const mcpSrc = readFileSync(join(appDir, 'server', 'mcp.ts'), 'utf8')
    expect(mcpSrc).toContain('https://preserve-real.io/api/mcp')
    expect(mcpSrc).toContain("crypto.subtle.digest('SHA-256'")
    expect(mcpSrc).toContain('timingSafeEqualBytes')
    expect(mcpSrc).not.toContain('actorKey: `mcp_key:${cred.keyPrefix}`')
    expect(mcpSrc).toContain('Invalid MCP_REGISTRY_PUBLIC_KEY configuration')
    expect(readFileSync(join(appDir, 'server.json'), 'utf8')).toContain(
      'https://preserve-real.io/api/mcp',
    )
    expect(readFileSync(join(appDir, 'extension', 'manifest.json'), 'utf8')).toContain(
      'https://preserve-real.io/*',
    )

    // Customize user files, then remove capabilities from .aisaas/profile.yaml to simulate config resync
    const customMcp = mcpSrc + '\n// CUSTOM_USER_MCP_TOOL\n'
    writeFileSync(join(appDir, 'server', 'mcp.ts'), customMcp)
    const bgPath = join(appDir, 'extension', 'background.js')
    const customBg = readFileSync(bgPath, 'utf8') + '\n// CUSTOM_USER_EXT_CODE\n'
    writeFileSync(bgPath, customBg)

    const profilePath = join(appDir, '.aisaas', 'profile.yaml')
    const profileRaw = readFileSync(profilePath, 'utf8')
    writeFileSync(
      profilePath,
      profileRaw.replace(/capabilities:\s*\[[^\]]*\]/, 'capabilities: []').replace(/\s*-\s*(?:mcp-server|extension)\n?/g, '\n'),
    )

    // Re-run without --force -> resyncs profile.yaml WITHOUT touching customized files!
    const resyncMcp = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(resyncMcp.exitCode).toBe(EXIT_CODES.OK)
    const resyncMcpData = JSON.parse(resyncMcp.stdout).data as {
      files_written: string[]
      already_scaffolded_files: string[]
      notices: string[]
    }
    expect(readFileSync(join(appDir, 'server', 'mcp.ts'), 'utf8')).toBe(customMcp)
    expect(resyncMcpData.files_written).toContain('.aisaas/profile.yaml')
    expect(resyncMcpData.files_written).not.toContain('server/mcp.ts')
    expect(resyncMcpData.already_scaffolded_files).toContain('server/mcp.ts')
    expect(resyncMcpData.notices.some((n) => n.includes('Preserved existing'))).toBe(true)

    const resyncExt = await runCli(['project', 'add', 'extension', '--dir', appDir, '--json'])
    expect(resyncExt.exitCode).toBe(EXIT_CODES.OK)
    const resyncExtData = JSON.parse(resyncExt.stdout).data as {
      files_written: string[]
      already_scaffolded_files: string[]
    }
    expect(readFileSync(bgPath, 'utf8')).toBe(customBg)
    expect(resyncExtData.already_scaffolded_files).toContain('extension/background.js')

    // Re-run with --force -> overwrites customized file
    const forceMcp = await runCli([
      'project',
      'add',
      'mcp-server',
      '--dir',
      appDir,
      '--force',
      '--json',
    ])
    expect(forceMcp.exitCode).toBe(EXIT_CODES.OK)
    expect(readFileSync(join(appDir, 'server', 'mcp.ts'), 'utf8')).not.toContain(
      'CUSTOM_USER_MCP_TOOL',
    )
  })

  it('wires registerMcpRoutes cleanly with multi-line imports, existing ./mcp import, comments, and multi-line new Hono<...>()', async () => {
    const appDir = await initSampleApp('Multiline Hono')
    const indexPath = join(appDir, 'server', 'index.ts')
    writeFileSync(
      indexPath,
      [
        'import {',
        '  Hono,',
        '  type Context,',
        "} from 'hono'",
        "import { buildMcpServerCard } from './mcp.js'",
        '',
        '// registerMcpRoutes(app) — commented out, should NOT prevent wiring',
        'export const app = new Hono<{',
        '  Bindings: { ENV?: string; helper?: (x: string) => void }',
        '}>({',
        '  strict: false,',
        '})',
        '',
        'export const card = buildMcpServerCard',
        'export default app',
        '',
      ].join('\n'),
    )

    const addRes = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    const patched = readFileSync(indexPath, 'utf8')

    // Merged into existing named import from ./mcp.js without corrupting multi-line hono import
    expect(patched).toContain("import { buildMcpServerCard, registerMcpRoutes } from './mcp.js'")
    expect(patched).toContain("import {\n  Hono,\n  type Context,\n} from 'hono'")

    // registerMcpRoutes(app) placed AFTER complete multi-line new Hono<...>({ ... }), not inside generics!
    const declEndIdx = patched.indexOf('  strict: false,\n})')
    const callIdx = patched.indexOf('\nregisterMcpRoutes(app)')
    expect(declEndIdx).toBeGreaterThan(-1)
    expect(callIdx).toBeGreaterThan(declEndIdx)
  })

  it('hardens verifyExtensionCapability, pack-extension.mjs (cwd-independent, symlinks, UTF-8), and alias normalization in project verify', async () => {
    const appDir = await initSampleApp('Ext Security Demo')
    const addExt = await runCli(['project', 'add', 'extension', '--dir', appDir, '--json'])
    expect(addExt.exitCode).toBe(EXIT_CODES.OK)

    // 1. Run pack-extension.mjs from an UNRELATED cwd (tmpdir) and verify symlink skipping + UTF-8 flag 0x0800
    const symlinkTarget = join(appDir, 'aisaas.config.ts')
    const symlinkPath = join(appDir, 'extension', 'leaked-link.txt')
    symlinkSync(symlinkTarget, symlinkPath)
    const extraFile = join(appDir, 'extension', 'temp-extra.txt')
    writeFileSync(extraFile, 'temporary file')

    execFileSync(process.execPath, [join(appDir, 'scripts', 'pack-extension.mjs')], {
      cwd: tmpdir(),
    })
    const zipBuf = readFileSync(join(appDir, 'dist', 'extension.zip'))
    // Local header UTF-8 general purpose bit flag (offset 6) must include 0x0800
    expect(zipBuf.readUInt16LE(6) & 0x0800).toBe(0x0800)
    // Symlink must not be packed
    expect(zipBuf.toString('utf8')).not.toContain('leaked-link.txt')
    unlinkSync(symlinkPath)

    // 2. Deleting temp-extra.txt after packing -> bidirectional diff catches stale file in zip!
    unlinkSync(extraFile)
    const verifyStaleDel = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyStaleDel.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const staleDelCheck = (
      JSON.parse(verifyStaleDel.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.extension')
    expect(staleDelCheck?.passed).toBe(false)
    expect(staleDelCheck?.details?.missing?.some((m) => m.includes('stale in zip'))).toBe(true)

    // Repack cleanly so zip is in sync
    execFileSync(process.execPath, [join(appDir, 'scripts', 'pack-extension.mjs')], {
      cwd: tmpdir(),
    })

    // 3. Corrupt zip fails EOCD / bounds validation cleanly
    const goodZip = readFileSync(join(appDir, 'dist', 'extension.zip'))
    writeFileSync(join(appDir, 'dist', 'extension.zip'), Buffer.from('not-a-valid-zip-at-all'))
    const verifyCorruptZip = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyCorruptZip.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    writeFileSync(join(appDir, 'dist', 'extension.zip'), goodZip)

    // 4. Flag https://*/* and http://*/* in manifest.json
    const manifestPath = join(appDir, 'extension', 'manifest.json')
    const origManifest = readFileSync(manifestPath, 'utf8')
    const manifestObj = JSON.parse(origManifest) as Record<string, unknown>
    for (const broad of ['https://*/*', 'http://*/*']) {
      writeFileSync(
        manifestPath,
        JSON.stringify({ ...manifestObj, host_permissions: [broad] }, null, 2),
      )
      const vRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(vRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const c = (
        JSON.parse(vRes.stdout).data as {
          checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
        }
      ).checks.find((x) => x.id === 'capability.extension')
      expect(c?.passed).toBe(false)
      expect(c?.details?.missing?.some((m) => m.includes(broad))).toBe(true)
    }
    writeFileSync(manifestPath, origManifest)

    // 5. Flag commented-only x-aisaas-client
    const bgPath = join(appDir, 'extension', 'background.js')
    const origBg = readFileSync(bgPath, 'utf8')
    writeFileSync(bgPath, '// x-aisaas-client: extension/0.1.0\nconsole.log("no header")\n')
    const verifyCommentedHdr = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyCommentedHdr.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const commentedCheck = (
      JSON.parse(verifyCommentedHdr.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((x) => x.id === 'capability.extension')
    expect(commentedCheck?.details?.missing?.some((m) => m.includes('x-aisaas-client'))).toBe(true)
    writeFileSync(bgPath, origBg)

    // 6. Removing registerExtensionCors from server/index.ts fails guard-outside-helper check,
    //    and startsWith('chrome-extension://') is explicitly flagged
    const indexPath = join(appDir, 'server', 'index.ts')
    const origIndex = readFileSync(indexPath, 'utf8')
    writeFileSync(indexPath, origIndex.replace(/registerExtensionCors\s*\([^)]*\)/g, '// unwired'))
    const verifyUnwired = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyUnwired.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const unwiredCheck = (
      JSON.parse(verifyUnwired.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((x) => x.id === 'capability.extension')
    expect(unwiredCheck?.passed).toBe(false)
    expect(
      unwiredCheck?.details?.missing?.some((m) => m.includes('outside server/extension-cors.ts')),
    ).toBe(true)

    writeFileSync(
      indexPath,
      origIndex + "\nexport const badCheck = (o: string) => o.startsWith('chrome-extension://')\n",
    )
    const verifyStartsWith = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyStartsWith.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const swCheck = (
      JSON.parse(verifyStartsWith.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((x) => x.id === 'capability.extension')
    expect(swCheck?.details?.missing?.some((m) => m.includes("startsWith('chrome-extension://')"))).toBe(
      true,
    )
    writeFileSync(indexPath, origIndex)

    // 7. Capability alias normalization in project verify (mcp_server <-> mcp-server, chrome-extension <-> extension)
    const addMcp = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(addMcp.exitCode).toBe(EXIT_CODES.OK)
    const cfgPath = join(appDir, 'aisaas.config.ts')
    writeFileSync(
      cfgPath,
      readFileSync(cfgPath, 'utf8')
        .replace("'mcp-server'", "'mcp_server'")
        .replace("'extension'", "'chrome-extension'"),
    )
    const profilePath = join(appDir, '.aisaas', 'profile.yaml')
    writeFileSync(
      profilePath,
      readFileSync(profilePath, 'utf8').replace('extension', 'chrome_extension'),
    )
    const verifyAliases = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyAliases.exitCode).toBe(EXIT_CODES.OK)
    const aliasChecks = (
      JSON.parse(verifyAliases.stdout).data as {
        checks: Array<{ id: string; passed: boolean }>
      }
    ).checks
    expect(aliasChecks.filter((c) => c.id === 'capability.mcp_server')).toHaveLength(1)
    expect(aliasChecks.filter((c) => c.id === 'capability.extension')).toHaveLength(1)
    expect(aliasChecks.find((c) => c.id === 'capability.mcp_server')?.passed).toBe(true)
    expect(aliasChecks.find((c) => c.id === 'capability.extension')?.passed).toBe(true)
  })

  it('fixes detectCwsBotInstallInflation missing-field false positives, growth.audit bubbling + digest order, diagnose mcp_funnel, and computeMcpFunnel edge cases', async () => {
    // 1. Missing pageViews or latestUsers7d must return null (NOT default to 0!)
    expect(detectCwsBotInstallInflation({ cws: { summary: { installs: 100 } } })).toBeNull()
    expect(
      detectCwsBotInstallInflation({ cws: { summary: { installs: 100, pageViews: 5 } } }),
    ).toBeNull()
    expect(
      detectCwsBotInstallInflation({ cws: { summary: { installs: 100, latestUsers7d: 2 } } }),
    ).toBeNull()

    // 2. computeMcpFunnel: mixed row schemas, rowCallsSum over total_calls, empty mcp_summary not shadowing summary, clamping >= 0
    expect(
      computeMcpFunnel(
        {
          handshakes: 100,
          total_calls: 118, // includes handshakes + tool calls; rows.length > 0 must prefer rowCallsSum
        },
        [
          { name: 'tool_a', calls: 10, successes: 8 },
          { name: 'tool_b', calls: 5, errors: 1 },
          { name: 'tool_c', calls: 3 },
        ],
      ),
    ).toEqual({
      handshakes: 100,
      tool_calls: 18,
      tool_successes: 15,
      tool_errors: 3,
      handshake_to_call_pct: 18,
      tool_success_rate_pct: 83.33,
    })

    expect(
      computeMcpFunnel(
        {
          mcp_summary: {},
          summary: { handshakeCalls: 40, toolCalls: 10, toolOk: 9 },
        },
        [],
      ),
    ).toEqual({
      handshakes: 40,
      tool_calls: 10,
      tool_successes: 9,
      tool_errors: 1,
      handshake_to_call_pct: 25,
      tool_success_rate_pct: 90,
    })

    expect(
      computeMcpFunnel({ handshakes: -10, tool_calls: -5, tool_errors: -2 }, []),
    ).toEqual({
      handshakes: 0,
      tool_calls: 0,
      tool_successes: 0,
      tool_errors: 0,
      handshake_to_call_pct: null,
      tool_success_rate_pct: null,
    })

    // 3. growth.audit --digest bubbles site-level CWS alerts with project_id & enriches sites before fallback digest
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/audit?')) {
        return new Response(
          JSON.stringify({
            totals: { visitors: 120 },
            sites: [
              {
                project_id: 'dtcshield',
                domain: 'dtcshield.com',
                visitors: 80,
                cws: { summary: { installs: 75, pageViews: 5, latestUsers7d: 3 } },
              },
              {
                project_id: 'anglecue',
                domain: 'anglecue.app',
                visitors: 40,
                cws: { summary: { installs: 40, pageViews: 2, latestUsers7d: 1 } },
              },
            ],
            alerts: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/digest') && init?.method === 'POST') {
        return new Response('404 Not Found', { status: 404 })
      }
      if (url.includes('/portfolio?')) {
        return new Response('404 Not Found', { status: 404 })
      }
      if (url.includes('/diagnose?')) {
        return new Response(
          JSON.stringify({
            project_id: 'dtcshield',
            mcp_summary: { handshakeCalls: 50, toolCalls: 10, toolOk: 8, toolErr: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    })

    const auditRes = await runCli([
      'growth',
      'audit',
      '--days',
      '7',
      '--digest',
      '--env',
      'production',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(auditRes.exitCode).toBe(EXIT_CODES.OK)
    const auditData = JSON.parse(auditRes.stdout).data as {
      alerts: Array<{ code: string; project_id?: string }>
      digest: { summary_markdown: string }
    }
    expect(auditData.alerts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'cws_bot_install_inflation', project_id: 'dtcshield' }),
        expect.objectContaining({ code: 'cws_bot_install_inflation', project_id: 'anglecue' }),
      ]),
    )
    expect(auditData.digest.summary_markdown).toContain('[P2 cws_bot_install_inflation]')

    // 4. growth.diagnose attaches mcp_funnel when mcp_summary/mcp is present
    const diagRes = await runCli([
      'growth',
      'diagnose',
      '--project',
      'dtcshield',
      '--days',
      '7',
      '--env',
      'production',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(diagRes.exitCode).toBe(EXIT_CODES.OK)
    const diagData = JSON.parse(diagRes.stdout).data as {
      mcp_funnel: {
        handshakes: number
        tool_calls: number
        tool_successes: number
        tool_errors: number
        handshake_to_call_pct: number | null
        tool_success_rate_pct: number | null
      }
    }
    expect(diagData.mcp_funnel).toEqual({
      handshakes: 50,
      tool_calls: 10,
      tool_successes: 8,
      tool_errors: 2,
      handshake_to_call_pct: 20,
      tool_success_rate_pct: 80,
    })
  })

  it('v0.4.1 P0-5: passes project verify with a migration warning for legitimate legacy kit <0.4.0 mcp-server apps, while failing hard for kit >=0.4.0', async () => {
    const appDir = await initSampleApp('Legacy MCP App')
    const addRes = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
    }
    pkg.dependencies['@aisaaskit/core'] = '^0.3.25'
    pkg.dependencies['@aisaaskit/kit'] = '^0.3.25'
    delete pkg.dependencies['@aisaaskit/agent']
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    const mcpPath = join(appDir, 'server', 'mcp.ts')
    const v04McpSrc = readFileSync(mcpPath, 'utf8')
    writeFileSync(
      mcpPath,
      v04McpSrc.replaceAll("'@aisaaskit/agent/mcp-server'", "'@aisaaskit/kit/mcp-server'"),
      'utf8',
    )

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
    const mcpCheck = legacyEnv.data.checks.find((c) => c.id === 'capability.mcp_server')
    expect(mcpCheck?.passed).toBe(true)
    expect(mcpCheck?.details?.missing).toEqual([])
    expect(
      mcpCheck?.details?.warnings?.some((w) => w.includes('aisaaskit project upgrade --apply --migrate')),
    ).toBe(true)
    expect(
      legacyEnv.notices.some((n) => n.includes('aisaaskit project upgrade --apply --migrate')),
    ).toBe(true)

    // For kit >= 0.4.0, legacy imports & missing @aisaaskit/agent MUST fail hard
    pkg.dependencies['@aisaaskit/kit'] = '^0.4.0'
    pkg.dependencies['@aisaaskit/core'] = '^0.4.0'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    const strictVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(strictVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const strictCheck = (
      JSON.parse(strictVerify.stdout).data as {
        checks: Array<{ id: string; passed: boolean; details?: { missing?: string[] } }>
      }
    ).checks.find((c) => c.id === 'capability.mcp_server')
    expect(strictCheck?.passed).toBe(false)
    expect(strictCheck?.details?.missing).toEqual(
      expect.arrayContaining([
        'package.json @aisaaskit/agent dependency',
        'server/mcp.ts @aisaaskit/agent/mcp-server import',
      ]),
    )

    // v0.4.2: compound range checks (`^0.3.44 || ^0.4.1`, `0.4.0-rc.1`, `0.3.x`, `@aisaas/kit`)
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
      ).checks.find((c) => c.id === 'capability.mcp_server')
      expect(chk?.passed, `spec=${nonLegacySpec}`).toBe(false)
      expect(chk?.details?.missing).toContain('package.json @aisaaskit/agent dependency')
    }

    // `0.3.x` and legacy `@aisaas/kit` pass with migration warning
    pkg.dependencies['@aisaaskit/kit'] = '0.3.x'
    pkg.dependencies['@aisaaskit/core'] = '0.3.x'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    expect((await runCli(['project', 'verify', '--dir', appDir, '--json'])).exitCode).toBe(
      EXIT_CODES.OK,
    )

    delete pkg.dependencies['@aisaaskit/kit']
    pkg.dependencies['@aisaas/kit'] = '^0.3.25'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    expect((await runCli(['project', 'verify', '--dir', appDir, '--json'])).exitCode).toBe(
      EXIT_CODES.OK,
    )
  })
})
