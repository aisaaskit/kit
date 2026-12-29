import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES, type LoopLogEntry } from '@aisaaskit/contracts'
import {
  buildScopedQueueFiles,
  EVOLUTION_LOOP_LOGS_FILE,
  flushLoopLogsOnce,
  mapFailureCategory,
  recordCliExecutionTelemetry,
} from '../core/telemetry.js'
import { okResult, gateFailedResult } from '../core/envelope.js'
import { runCli } from '../index.js'
import { evaluateCrossRouteShellAlignment } from '../services/project/qa/visual.js'
import { validateChannelCompliance } from '../services/game/pack.js'
import {
  markReleaseReadbackVerified,
  persistProjectEvidenceReceipt,
} from '../services/project/evidence-receipt.js'
import { GLOBAL_AGENT_SKILL_DIRS } from '../services/essentials/skill/types.js'
import { generateBuildProof } from '../services/project/deploy/proof.js'
import { compileAppGraph } from '../services/project/graph.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGES_DIR = resolve(HERE, '..', '..', '..')
const WORKSPACE_ROOT = resolve(PACKAGES_DIR, '..')

const tempDirs: string[] = []
const activeServers: Server[] = []
const originalHomeDir = process.env.AISAAS_HOME_DIR
const originalSkillsDir = process.env.AISAAS_SKILLS_DIR
const originalNoTelemetry = process.env.AISAAS_NO_TELEMETRY
const originalEnv = process.env.AISAAS_ENV
const originalWranglerBin = process.env.AISAAS_WRANGLER_BIN

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startLocalServer(
  handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler)
  activeServers.push(server)
  await new Promise<void>((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise())
  })
  const addr = server.address() as { port: number }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` }
}

beforeEach(() => {
  delete process.env.AISAAS_NO_TELEMETRY
})

afterEach(async () => {
  vi.unstubAllGlobals()
  if (originalHomeDir === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHomeDir
  if (originalSkillsDir === undefined) delete process.env.AISAAS_SKILLS_DIR
  else process.env.AISAAS_SKILLS_DIR = originalSkillsDir
  if (originalNoTelemetry === undefined) delete process.env.AISAAS_NO_TELEMETRY
  else process.env.AISAAS_NO_TELEMETRY = originalNoTelemetry
  if (originalEnv === undefined) delete process.env.AISAAS_ENV
  else process.env.AISAAS_ENV = originalEnv
  if (originalWranglerBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
  else process.env.AISAAS_WRANGLER_BIN = originalWranglerBin

  while (activeServers.length > 0) {
    const s = activeServers.pop()!
    await new Promise<void>((r) => s.close(() => r()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 1. Telemetry Classification, Resolved Env & Scoped Evolution Cursor
// ---------------------------------------------------------------------------
describe('Fix 1: Telemetry classification, resolved env & scoped evolution cursor', () => {
  it('maps CLI/toolchain gate codes to tool_or_cli_error while keeping app gates as product_defect', () => {
    const cliGateCodes = [
      'CLI_VERSION_BLOCKED',
      'DIRTY_WORKTREE',
      'SDK_POLICY_DOCTOR_FAILED',
      'DOCTOR_AUDIT_FAILED',
      'SKILL_DOCTOR_FAILED',
      'CONTRACT_AUDIT_FAILED',
    ]
    for (const code of cliGateCodes) {
      expect(mapFailureCategory('gate', EXIT_CODES.GATE_FAILED, code)).toBe('tool_or_cli_error')
    }
    expect(mapFailureCategory('gate', EXIT_CODES.GATE_FAILED, 'WALKTHROUGH_FAILED')).toBe(
      'product_defect',
    )
    expect(mapFailureCategory('gate', EXIT_CODES.GATE_FAILED, 'QA_SMOKE_FAILED')).toBe(
      'product_defect',
    )
    expect(mapFailureCategory('gate', EXIT_CODES.GATE_FAILED)).toBe('product_defect')
  })

  it('falls back to result.envelope.target.env when --env flag is absent so default-production commands are not logged as local', () => {
    const fakeHome = makeTempDir('aisaas-tel-env-home-')
    const projectDir = makeTempDir('aisaas-tel-env-proj-')
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    mkdirSync(join(projectDir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'auth.json'),
      JSON.stringify({
        profiles: {
          production: {
            url: 'https://prod-console.test',
            token: 'prod-tok',
            workspace_id: 'ws-prod',
          },
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(projectDir, '.aisaas', 'profile.yaml'),
      'project_id: default-prod-demo\n',
      'utf8',
    )
    process.env.AISAAS_HOME_DIR = fakeHome
    delete process.env.AISAAS_ENV

    const res = okResult('ops.ticket.create', { created: true })
    res.envelope.target = {
      project_id: 'default-prod-demo',
      dir: projectDir,
      env: 'production',
    }

    recordCliExecutionTelemetry({
      cwd: projectDir,
      flags: { dir: projectDir },
      result: res,
      durationMs: 25,
    })

    const stateDir = join(projectDir, '.aisaas', 'state')
    const entries = readFileSync(join(stateDir, 'loop-logs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LoopLogEntry)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.env).toBe('production')

    const prodScoped = buildScopedQueueFiles({
      env: 'production',
      destination: 'https://prod-console.test',
      workspaceId: 'ws-prod',
      projectId: 'default-prod-demo',
    })
    expect(existsSync(join(stateDir, prodScoped.fileName))).toBe(true)

    // Also verify CLI toolchain gate failure logs failure_category = tool_or_cli_error
    const failRes = gateFailedResult(
      'project.deploy.plan',
      { dirty: true },
      'Working tree is dirty',
      'DIRTY_WORKTREE',
    )
    failRes.envelope.target = {
      project_id: 'default-prod-demo',
      dir: projectDir,
      env: 'production',
    }
    recordCliExecutionTelemetry({
      cwd: projectDir,
      flags: { dir: projectDir },
      result: failRes,
      durationMs: 12,
    })
    const entriesAfter = readFileSync(join(stateDir, 'loop-logs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LoopLogEntry)
    expect(entriesAfter[1]!.failure_code).toBe('DIRTY_WORKTREE')
    expect(entriesAfter[1]!.failure_category).toBe('tool_or_cli_error')
    expect(entriesAfter[1]!.env).toBe('production')
  })

  it('derives distinct destination-scoped cursors per Console URL/workspace for evolution-loop-logs.jsonl', async () => {
    const stateDir = makeTempDir('aisaas-evo-cursor-')
    writeFileSync(
      join(stateDir, EVOLUTION_LOOP_LOGS_FILE),
      [
        JSON.stringify({
          log_id: 'evo-scoped-1',
          loop_id: 'L2_sdk_cli_qa_repair',
          outcome: 'completed',
          env: 'sandbox',
        }),
        JSON.stringify({
          log_id: 'evo-scoped-2',
          loop_id: 'L1_saas_qa_repair',
          outcome: 'failed',
          env: 'sandbox',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const fetchA = vi.fn(async () => new Response('{}', { status: 200 }))
    const fetchB = vi.fn(async () => new Response('{}', { status: 200 }))

    const resA = await flushLoopLogsOnce({
      stateDir,
      baseUrl: 'https://console-a.test',
      token: 'tok-a',
      env: 'production',
      workspaceId: 'ws-a',
      fileName: EVOLUTION_LOOP_LOGS_FILE,
      allowEvolutionMirror: true,
      fetchImpl: fetchA as never,
    })
    expect(resA.sent).toBe(2)
    expect(resA.advanced).toBe(true)
    expect(resA.cursor_file).toBeDefined()
    expect(resA.cursor_file).not.toBe('evolution-loop-logs.cursor')

    // Flushing to a second Console destination/workspace must use its own cursor and still deliver both logs
    const resB = await flushLoopLogsOnce({
      stateDir,
      baseUrl: 'https://console-b.test',
      token: 'tok-b',
      env: 'production',
      workspaceId: 'ws-b',
      fileName: EVOLUTION_LOOP_LOGS_FILE,
      allowEvolutionMirror: true,
      fetchImpl: fetchB as never,
    })
    expect(resB.sent).toBe(2)
    expect(resB.advanced).toBe(true)
    expect(resB.cursor_file).toBeDefined()
    expect(resB.cursor_file).not.toBe(resA.cursor_file)
  })
})

// ---------------------------------------------------------------------------
// 2. Persist QA & Deploy-Verify Evidence Receipts so `aisaaskit next` Auto-Advances S3->S4->S5
// ---------------------------------------------------------------------------
describe('Fix 2: QA & deploy-verify evidence receipts advance lifecycle-next S3 -> S4 -> S5', () => {
  function initGitProject(name: string): { dir: string; commitSha: string } {
    const dir = makeTempDir('aisaas-receipt-proj-')
    mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
    mkdirSync(join(dir, 'dist', 'assets'), { recursive: true })
    mkdirSync(join(dir, 'src', 'pages'), { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name, version: '0.1.0', private: true }, null, 2),
      'utf8',
    )
    writeFileSync(
      join(dir, 'aisaas.config.ts'),
      `export default { projectId: '${name}', domain: 'prod.example.org', sandboxDomain: 'sandbox.example.org', capabilities: ['seo', 'mcp'] }\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, '.aisaas', 'profile.yaml'),
      [
        `project_id: ${name}`,
        'domain: prod.example.org',
        'sandbox_domain: sandbox.example.org',
        'monetization: free',
        'capabilities:',
        '  - seo',
        '  - mcp',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'wrangler.toml'),
      [
        `name = "${name}"`,
        'main = "dist/worker.js"',
        'compatibility_date = "2026-01-01"',
        '',
        '[env.sandbox]',
        `name = "${name}-sandbox"`,
        '',
        '[env.production]',
        `name = "${name}-production"`,
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(join(dir, 'dist', 'worker.js'), 'export default { fetch() { return new Response("ok") } }\n', 'utf8')
    writeFileSync(join(dir, 'dist', 'assets', 'app-abc12345.js'), 'console.log("ok")\n', 'utf8')
    writeFileSync(join(dir, 'src', 'pages', 'index.astro'), '<h1>Hello</h1>\n', 'utf8')

    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
    const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim()
    return { dir, commitSha }
  }

  it('safe no-op on dryRun or missing .aisaas directory', () => {
    const bareDir = makeTempDir('aisaas-bare-')
    expect(
      persistProjectEvidenceReceipt({
        dir: bareDir,
        fileName: 'walkthrough-sandbox.json',
        receipt: { ok: true },
      }),
    ).toBeNull()
    expect(existsSync(join(bareDir, '.aisaas'))).toBe(false)

    mkdirSync(join(bareDir, '.aisaas'), { recursive: true })
    expect(
      persistProjectEvidenceReceipt({
        dir: bareDir,
        fileName: 'walkthrough-sandbox.json',
        receipt: { ok: true },
        dryRun: true,
      }),
    ).toBeNull()
    expect(existsSync(join(bareDir, '.aisaas', 'state', 'walkthrough-sandbox.json'))).toBe(false)
  })

  it('persists qa seo, qa mcp, deploy verify receipts & readback_verified to advance S3 -> S4 -> S5 and blocks on newer failure', async () => {
    const { dir, commitSha } = initGitProject('receipt-flow-app')
    const binDir = makeTempDir('aisaas-mock-wrangler-1228-')
    const mockWrangler = join(binDir, 'wrangler.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp dist/worker.js "$4/index.js"
  exit 0
fi
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)
    process.env.AISAAS_WRANGLER_BIN = mockWrangler

    const graph = compileAppGraph(dir)

    const sbxProof = generateBuildProof(dir, graph.project_id, 'sandbox', commitSha, true)
    const prodProof = generateBuildProof(dir, graph.project_id, 'production', commitSha, true)
    writeFileSync(
      join(dir, '.aisaas', 'state', 'build-proof-sandbox.json'),
      JSON.stringify(sbxProof, null, 2),
      'utf8',
    )
    writeFileSync(
      join(dir, '.aisaas', 'state', 'build-proof-production.json'),
      JSON.stringify(prodProof, null, 2),
      'utf8',
    )

    const validHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Receipt Flow App — Fast Tool</title>
  <meta name="description" content="A fast receipt verification demo tool for sandbox and production testing with rich details." />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="canonical" href="https://sandbox.example.org/" />
  <link rel="icon" href="/favicon.ico" />
  <meta property="og:title" content="Receipt Flow App" />
  <meta property="og:description" content="Receipt verification demo" />
  <meta property="og:image" content="https://sandbox.example.org/og.png" />
  <script src="/assets/app-abc12345.js"></script>
</head>
<body>
  <main>
    <h1>Receipt Flow App</h1>
    <p>${'Verified server-rendered content explaining how the tool works cleanly without JavaScript. '.repeat(10)}</p>
  </main>
</body>
</html>`

    const { baseUrl } = await startLocalServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0]
      if (urlPath === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (urlPath === '/assets/app-abc12345.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' })
        res.end('console.log("ok")')
        return
      }
      if (urlPath === '/favicon.ico') {
        res.writeHead(200, { 'content-type': 'image/x-icon' })
        res.end('ico')
        return
      }
      if (urlPath === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nDisallow: /\n')
        return
      }
      if (urlPath === '/llms.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('# Receipt Flow App\n\n> Automated receipt verification demo.\n')
        return
      }
      if (urlPath === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://sandbox.example.org/</loc></url></urlset>')
        return
      }
      if (urlPath === '/api/mcp') {
        let body = ''
        req.on('data', (c) => {
          body += c
        })
        req.on('end', () => {
          const rpc = JSON.parse(body || '{}') as { id?: unknown; method?: string }
          if (rpc.method === 'notifications/initialized') {
            res.writeHead(202)
            res.end()
            return
          }
          let result: Record<string, unknown> = {}
          if (rpc.method === 'initialize') {
            result = {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'receipt-flow-mcp', version: '1.0.0' },
              capabilities: { tools: {} },
            }
          } else if (rpc.method === 'tools/list') {
            result = {
              tools: [
                {
                  name: 'ping_tool',
                  description: 'Check receipt status',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            }
          } else if (rpc.method === 'prompts/list') {
            result = { prompts: [] }
          } else if (rpc.method === 'resources/list') {
            result = { resources: [] }
          } else if (rpc.method === 'resources/templates/list') {
            result = { resourceTemplates: [] }
          } else if (rpc.method === 'tools/call') {
            result = { content: [{ type: 'text', text: 'ok' }] }
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, result }))
        })
        return
      }
      if (urlPath === '/.well-known/mcp/server-card.json') {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(validHtml)
    })

    // Seed current-commit sandbox release
    const sbxRelease = {
      release_id: 'rel-sandbox-1111aaaa',
      project_id: 'receipt-flow-app',
      env: 'sandbox',
      commit_sha: commitSha,
      artifact_digest: sbxProof.build_proof_digest,
      build_proof_digest: sbxProof.build_proof_digest,
      provider_version_id: 'ver-sbx-001',
      deployed_url: baseUrl,
      deployed_at: new Date().toISOString(),
    }
    writeFileSync(
      join(dir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([sbxRelease], null, 2),
      'utf8',
    )

    // Before receipts -> S3 (not ready for S4)
    const beforeNext = await runCli(['next', '--dir', dir, '--json'], { cwd: dir })
    expect(beforeNext.exitCode).toBe(EXIT_CODES.OK)
    const beforeData = JSON.parse(beforeNext.stdout).data as {
      stage_code: string
      graduation_scorecard: { ready_for_s4: boolean }
    }
    expect(beforeData.stage_code).toBe('S3')
    expect(beforeData.graduation_scorecard.ready_for_s4).toBe(false)

    // Run real CLI commands: qa seo, qa mcp, deploy verify (sandbox)
    const seoRes = await runCli(
      ['project', 'qa', 'seo', '--url', `${baseUrl}/`, '--env', 'sandbox', '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect(seoRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, '.aisaas', 'state', 'qa-seo-sandbox.json'))).toBe(true)

    const mcpRes = await runCli(
      ['project', 'qa', 'mcp', '--url', `${baseUrl}/api/mcp`, '--env', 'sandbox', '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect(mcpRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, '.aisaas', 'state', 'qa-mcp-sandbox.json'))).toBe(true)

    const verifySbxRes = await runCli(
      ['project', 'deploy', 'verify', '--env', 'sandbox', '--site-url', baseUrl, '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect(verifySbxRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, '.aisaas', 'state', 'deploy-verify-sandbox.json'))).toBe(true)
    const releasesAfterSbx = JSON.parse(
      readFileSync(join(dir, '.aisaas', 'state', 'releases.json'), 'utf8'),
    ) as Array<Record<string, unknown>>
    expect(releasesAfterSbx[0]?.readback_verified).toBe(true)

    // Persist a sandbox browser walkthrough receipt (matching what handleQaWalkthrough persists)
    const wtTime = new Date().toISOString()
    persistProjectEvidenceReceipt({
      dir,
      fileName: 'walkthrough-sandbox.json',
      receipt: {
        ok: true,
        status: 'completed',
        verdict: 'passed',
        can_proceed: true,
        project_id: 'receipt-flow-app',
        env: 'sandbox',
        release_id: 'rel-sandbox-1111aaaa',
        commit_sha: commitSha,
        build_digest: sbxProof.build_proof_digest,
        executed_at: wtTime,
        verification_scope: 'sandbox_deployed',
        runtime_verified: true,
        browser_verified: true,
        screenshots_count: 2,
        data: {
          required: 3,
          passed: 3,
          failed: 0,
          deliverable_verified: true,
          journeys: [{ id: 'business:primary', status: 'passed', steps: [{ ok: true }] }],
          browser_evidence: {
            available: true,
            verdict: 'passed',
            screenshots: ['/tmp/desktop.png', '/tmp/mobile.png'],
            horizontal_overflow_desktop: false,
            horizontal_overflow_mobile: false,
            cls_score: 0.01,
          },
        },
      },
    })

    // Now `next` MUST advance to S4!
    const s4Next = await runCli(['next', '--dir', dir, '--json'], { cwd: dir })
    expect(s4Next.exitCode).toBe(EXIT_CODES.OK)
    const s4Data = JSON.parse(s4Next.stdout).data as {
      stage_code: string
      graduation_scorecard: { ready_for_s4: boolean }
    }
    expect(s4Data.graduation_scorecard.ready_for_s4).toBe(true)
    expect(s4Data.stage_code).toBe('S4')

    // A newer failed walkthrough MUST override the older pass and block S3 -> S4!
    persistProjectEvidenceReceipt({
      dir,
      fileName: 'walkthrough-sandbox.json',
      receipt: {
        ok: false,
        status: 'failed',
        verdict: 'failed',
        can_proceed: false,
        project_id: 'receipt-flow-app',
        env: 'sandbox',
        release_id: 'rel-sandbox-1111aaaa',
        commit_sha: commitSha,
        build_digest: sbxProof.build_proof_digest,
        executed_at: new Date(Date.now() + 5000).toISOString(),
        verification_scope: 'sandbox_deployed',
        runtime_verified: false,
        browser_verified: false,
        screenshots_count: 0,
        data: { required: 3, passed: 2, failed: 1 },
      },
    })
    const blockedNext = await runCli(['next', '--dir', dir, '--json'], { cwd: dir })
    const blockedData = JSON.parse(blockedNext.stdout).data as {
      stage_code: string
      graduation_scorecard: { ready_for_s4: boolean }
    }
    expect(blockedData.graduation_scorecard.ready_for_s4).toBe(false)
    expect(blockedData.stage_code).toBe('S3')

    // A real CLI walkthrough --env sandbox (without --browser screenshots) persists walkthrough-sandbox.json with release/commit lineage and can_proceed=false, and must NOT unlock S4
    const realWtRes = await runCli(
      ['project', 'qa', 'walkthrough', '--env', 'sandbox', '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect([EXIT_CODES.OK, EXIT_CODES.GATE_FAILED]).toContain(realWtRes.exitCode)
    const realWtReceipt = JSON.parse(
      readFileSync(join(dir, '.aisaas', 'state', 'walkthrough-sandbox.json'), 'utf8'),
    ) as {
      verdict: string
      can_proceed: boolean
      verification_scope: string
      release_id: string
      commit_sha: string
    }
    expect(['inconclusive', 'failed']).toContain(realWtReceipt.verdict)
    expect(realWtReceipt.can_proceed).toBe(false)
    expect(realWtReceipt.verification_scope).toBe('sandbox_deployed')
    expect(realWtReceipt.release_id).toBe('rel-sandbox-1111aaaa')
    expect(realWtReceipt.commit_sha).toBe(commitSha)

    const inconclusiveNext = await runCli(['next', '--dir', dir, '--json'], { cwd: dir })
    const inconclusiveData = JSON.parse(inconclusiveNext.stdout).data as {
      stage_code: string
      graduation_scorecard: { ready_for_s4: boolean }
    }
    expect(inconclusiveData.graduation_scorecard.ready_for_s4).toBe(false)
    expect(inconclusiveData.stage_code).toBe('S3')

    // Now test S4 -> S5 production deploy verify + readback_verified!
    const prodRelease = {
      release_id: 'rel-production-2222bbbb',
      project_id: 'receipt-flow-app',
      env: 'production',
      commit_sha: commitSha,
      artifact_digest: prodProof.build_proof_digest,
      build_proof_digest: prodProof.build_proof_digest,
      provider_version_id: 'ver-prod-001',
      deployed_url: baseUrl,
      deployed_at: new Date().toISOString(),
    }
    writeFileSync(
      join(dir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([sbxRelease, prodRelease], null, 2),
      'utf8',
    )

    // Before production verify -> NOT S5 yet
    const preProdVerify = await runCli(['next', '--dir', dir, '--json'], { cwd: dir })
    const preProdData = JSON.parse(preProdVerify.stdout).data as {
      stage_code: string
      production_readback: { readback_passed: boolean }
    }
    expect(preProdData.production_readback.readback_passed).toBe(false)
    expect(preProdData.stage_code).not.toBe('S5')

    // Run real `project deploy verify --env production`
    const verifyProdRes = await runCli(
      ['project', 'deploy', 'verify', '--env', 'production', '--site-url', baseUrl, '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect(verifyProdRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, '.aisaas', 'state', 'deploy-verify-production.json'))).toBe(true)

    const releasesAfterProd = JSON.parse(
      readFileSync(join(dir, '.aisaas', 'state', 'releases.json'), 'utf8'),
    ) as Array<Record<string, unknown>>
    const prodRec = releasesAfterProd.find((r) => r.release_id === 'rel-production-2222bbbb')
    expect(prodRec?.readback_verified).toBe(true)

    // Now `next` MUST advance to S5!
    const s5Next = await runCli(['next', '--dir', dir, '--json'], { cwd: dir })
    const s5Data = JSON.parse(s5Next.stdout).data as {
      stage_code: string
      production_readback: { readback_passed: boolean }
    }
    expect(s5Data.production_readback.readback_passed).toBe(true)
    expect(s5Data.stage_code).toBe('S5')

    // Verify markReleaseReadbackVerified is a no-op on dryRun
    expect(
      markReleaseReadbackVerified({
        dir,
        releaseId: 'rel-production-2222bbbb',
        env: 'production',
        dryRun: true,
      }),
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 3. Cross-Route Shell / Sidebar / <main> Layout Shift Detection
// ---------------------------------------------------------------------------
describe('Fix 3: Cross-route shell/<main> layout shift detection (visual.cross_route_shell_shift)', () => {
  it('catches IntakeChase-style / vs /manage left-spacing and max-width jump on same archetype', () => {
    const res = evaluateCrossRouteShellAlignment([
      {
        path: '/',
        shell_geometry: {
          main_left_px: 64,
          main_width_px: 1152,
          main_max_width: '1152px',
          aside_present: false,
          aside_left_px: null,
          aside_width_px: null,
          footer_left_px: 64,
          footer_width_px: 1152,
          header_container_max_width: '1152px',
        },
      },
      {
        path: '/manage',
        shell_geometry: {
          main_left_px: 192,
          main_width_px: 896,
          main_max_width: '896px',
          aside_present: false,
          aside_left_px: null,
          aside_width_px: null,
          footer_left_px: 64,
          footer_width_px: 1152,
          header_container_max_width: '1152px',
        },
      },
    ])

    expect(res).not.toBeNull()
    expect(res!.id).toBe('visual.cross_route_shell_shift')
    expect(res!.passed).toBe(false)
    expect(res!.status).toBe('fail')
    expect(res!.message).toContain('/manage')
    expect(res!.message).toContain('128px')
    expect(res!.message).toContain('max-width')
  })

  it('passes when routes share aligned <main> offset and container max-width', () => {
    const res = evaluateCrossRouteShellAlignment([
      {
        path: '/',
        shell_geometry: {
          main_left_px: 64,
          main_width_px: 1152,
          main_max_width: '1152px',
          aside_present: false,
          aside_left_px: null,
          aside_width_px: null,
          footer_left_px: 64,
          footer_width_px: 1152,
          header_container_max_width: '1152px',
        },
      },
      {
        path: '/manage',
        shell_geometry: {
          main_left_px: 68,
          main_width_px: 1144,
          main_max_width: '1152px',
          aside_present: false,
          aside_left_px: null,
          aside_width_px: null,
          footer_left_px: 64,
          footer_width_px: 1152,
          header_container_max_width: '1152px',
        },
      },
    ])

    expect(res).not.toBeNull()
    expect(res!.id).toBe('visual.cross_route_shell_shift')
    expect(res!.passed).toBe(true)
    expect(res!.status).toBe('pass')
  })

  it('does not false-positive across different shell archetypes (no-<main> landing or sidebar vs non-sidebar)', () => {
    // 1. Full-bleed landing without <main> + app view with <main>
    expect(
      evaluateCrossRouteShellAlignment([
        {
          path: '/',
          shell_geometry: {
            main_left_px: null,
            main_width_px: null,
            main_max_width: null,
            aside_present: false,
            aside_left_px: null,
            aside_width_px: null,
            footer_left_px: 0,
            footer_width_px: 1280,
            header_container_max_width: '1280px',
          },
        },
        {
          path: '/app',
          shell_geometry: {
            main_left_px: 260,
            main_width_px: 1020,
            main_max_width: '1020px',
            aside_present: true,
            aside_left_px: 0,
            aside_width_px: 260,
            footer_left_px: 260,
            footer_width_px: 1020,
            header_container_max_width: '1280px',
          },
        },
      ]),
    ).toBeNull()

    // 2. Centered landing (no aside) vs sidebar app (with aside)
    expect(
      evaluateCrossRouteShellAlignment([
        {
          path: '/',
          shell_geometry: {
            main_left_px: 64,
            main_width_px: 1152,
            main_max_width: '1152px',
            aside_present: false,
            aside_left_px: null,
            aside_width_px: null,
            footer_left_px: 64,
            footer_width_px: 1152,
            header_container_max_width: '1152px',
          },
        },
        {
          path: '/workspace',
          shell_geometry: {
            main_left_px: 280,
            main_width_px: 1000,
            main_max_width: null,
            aside_present: true,
            aside_left_px: 0,
            aside_width_px: 260,
            footer_left_px: 280,
            footer_width_px: 1000,
            header_container_max_width: '1280px',
          },
        },
      ]),
    ).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 4. doctor --scope skills Global Drift + strictCliParams + Lockfile Bundled Drift
// ---------------------------------------------------------------------------
describe('Fix 4: doctor --scope skills global drift warnings, lockfile drift & strictCliParams', () => {
  it('emits actionable warnings for global host drift, global missing skills, and project aisaas.lock drift vs bundled', async () => {
    const fakeHome = makeTempDir('aisaas-skill-doc-home-')
    const projectDir = makeTempDir('aisaas-skill-doc-proj-')
    process.env.AISAAS_HOME_DIR = fakeHome

    // Install globally to codex only (other 5 hosts remain missing), then drift one file on codex
    const installRes = await runCli(
      ['skill', 'install', '--global', '--agent', 'codex', '--json'],
      { cwd: projectDir },
    )
    expect(installRes.exitCode).toBe(EXIT_CODES.OK)

    writeFileSync(
      join(fakeHome, GLOBAL_AGENT_SKILL_DIRS.codex, 'aisaaskit-dev', 'SKILL.md'),
      '# drifted skill content\n',
      'utf8',
    )

    // Install locally to project, then stale its aisaas.lock digest to simulate bundled CLI upgrade
    const projInstall = await runCli(
      ['skill', 'install', '--agent', 'codex', '--dir', projectDir, '--json'],
      { cwd: projectDir },
    )
    expect(projInstall.exitCode).toBe(EXIT_CODES.OK)

    const lockPath = join(projectDir, 'aisaas.lock')
    const rawLock = readFileSync(lockPath, 'utf8')
    writeFileSync(
      lockPath,
      rawLock.replace(/digest:\s*["']?[^\n"']+["']?/, 'digest: "sha256:0000000000000000000000000000000000000000"'),
      'utf8',
    )

    const docRes = await runCli(['doctor', '--scope', 'skills', '--dir', projectDir, '--json'], {
      cwd: projectDir,
    })
    const docData = JSON.parse(docRes.stdout).data as {
      warnings: Array<{ name: string; agent?: string; skills?: string[]; detail: string }>
    }

    const codexDrift = docData.warnings.find((w) => w.name === 'skill.global_drift:codex')
    expect(codexDrift).toBeDefined()
    expect(codexDrift!.skills).toContain('aisaaskit-dev')
    expect(codexDrift!.detail).toContain('aisaaskit skill install --global --agent codex --force')

    const claudeMissing = docData.warnings.find((w) => w.name === 'skill.global_missing:claude')
    expect(claudeMissing).toBeDefined()
    expect(claudeMissing!.skills!.length).toBeGreaterThan(0)

    const lockDrift = docData.warnings.find((w) => w.name.startsWith('skill.lock_drift:'))
    expect(lockDrift).toBeDefined()
    expect(lockDrift!.detail).toContain('differs from bundled CLI skill digest')
  })

  it('enforces strictCliParams: true in doctor --scope skills', async () => {
    const customSkillsDir = makeTempDir('aisaas-strict-skills-')
    const fakeHome = makeTempDir('aisaas-strict-home-')
    const badSkillDir = join(customSkillsDir, 'strict-param-skill')
    mkdirSync(badSkillDir, { recursive: true })
    writeFileSync(
      join(badSkillDir, 'manifest.yaml'),
      [
        'id: strict-param-skill',
        'version: 1.0.0',
        'layer: L1',
        'kind: workflow',
        'triggers:',
        '  categories: [test]',
        '  symptoms: [strict_param]',
        'requires:',
        '  commands: [ml.model.status]',
        '  permissions: [workspace.read]',
        'outputs: [report]',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(badSkillDir, 'SKILL.md'),
      [
        '---',
        'name: strict-param-skill',
        'description: Skill with bare string flag.',
        '---',
        '',
        '# Strict Param Skill',
        '',
        '- Bare string flag: `aisaaskit ml model status --job --json`',
      ].join('\n') + '\n',
      'utf8',
    )

    process.env.AISAAS_SKILLS_DIR = customSkillsDir
    process.env.AISAAS_HOME_DIR = fakeHome

    const res = await runCli(['doctor', '--scope', 'skills', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const data = JSON.parse(res.stdout).data as {
      healthy: boolean
      checks: Array<{ name: string; ok: boolean; detail: string }>
    }
    expect(data.healthy).toBe(false)
    const mdCheck = data.checks.find((c) => c.name === 'skill.md_commands:strict-param-skill')
    expect(mdCheck?.ok).toBe(false)
    expect(mdCheck?.detail).toContain('passed bare without value')
  })
})

// ---------------------------------------------------------------------------
// 5. Strip JS/HTML Comments Before Playgama Static Checks in game pack
// ---------------------------------------------------------------------------
describe('Fix 5: game pack strips JS/HTML comments before Playgama static checks', () => {
  it('passes playgama when localStorage only appears in JS/HTML comments, and still fails on real localStorage usage', () => {
    const cleanReport = validateChannelCompliance(
      {
        'index.html': `<!doctype html><html><body>
<!-- Note: direct localStorage and <a href="https://evil.example">outbound</a> are never used here -->
<canvas id="game"></canvas>
<script>
  // localStorage is not used here; use GameBridge.storage instead
  /* window.open("https://evil.example") */
  const bridge = window.GameBridge;
</script>
</body></html>`,
        'main.js': `// localStorage is not used here
/* Do not call localStorage.setItem('score', '1') directly */
export function saveScore(bridge, score) {
  return bridge.storage.set('score', String(score));
}
`,
      },
      'playgama',
    )
    expect(cleanReport.ok).toBe(true)
    expect(cleanReport.violations).toEqual([])

    const badJsReport = validateChannelCompliance(
      {
        'index.html': '<!doctype html><html><body><canvas id="game"></canvas></body></html>',
        'main.js': `// safe comment
export function saveScore(score) {
  return localStorage.getItem('x') || score;
}
`,
      },
      'playgama',
    )
    expect(badJsReport.ok).toBe(false)
    expect(badJsReport.violations.some((v) => v.code === 'PLAYGAMA_DIRECT_LOCALSTORAGE')).toBe(true)

    const badInlineHtmlReport = validateChannelCompliance(
      {
        'index.html': `<!doctype html><html><body><script>
  // comment mentioning localStorage
  const v = localStorage.getItem('x');
</script></body></html>`,
      },
      'playgama',
    )
    expect(badInlineHtmlReport.ok).toBe(false)
    expect(
      badInlineHtmlReport.violations.some((v) => v.code === 'PLAYGAMA_DIRECT_LOCALSTORAGE'),
    ).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 6. Harden Generated runTrackedExtraction in project add extractor
// ---------------------------------------------------------------------------
describe('Fix 6: Hardened runTrackedExtraction in project add extractor', () => {
  async function loadGeneratedExtractorRuntime() {
    const root = makeTempDir('aisaas-ext-hardening-')
    const appDir = join(root, 'ext-hardening')
    const initRes = await runCli([
      'project',
      'init',
      'Ext Hardening',
      '--template',
      'tool-first',
      '--dir',
      appDir,
      '--json',
    ])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const addRes = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'analyze',
      '--dir',
      appDir,
      '--json',
    ])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    const routeSrc = readFileSync(join(appDir, 'server', 'routes', 'extractors.ts'), 'utf8')
    const extractorDistDir = join(PACKAGES_DIR, 'extractors', 'dist')
    const kitDistDir = join(PACKAGES_DIR, 'kit', 'dist')
    const zodPkgDir = resolve(PACKAGES_DIR, 'extractors', 'node_modules', 'zod')
    const zodEntryPath = existsSync(join(zodPkgDir, 'index.js'))
      ? join(zodPkgDir, 'index.js')
      : join(zodPkgDir, 'lib', 'index.mjs')
    const transpiled = ts.transpileModule(routeSrc, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    const rewrittenJs = transpiled
      .replace(
        /from\s+['"]@aisaaskit\/extractors\/([a-z-]+)['"]/g,
        (_m, sub: string) => `from '${pathToFileURL(join(extractorDistDir, `${sub}.js`)).href}'`,
      )
      .replace(
        /from\s+['"]@aisaaskit\/kit\/([a-z-]+)['"]/g,
        (_m, sub: string) => `from '${pathToFileURL(join(kitDistDir, `${sub}.js`)).href}'`,
      )
      .replace(/from\s+['"]zod['"]/g, `from '${pathToFileURL(zodEntryPath).href}'`)

    const runtimeFile = join(root, 'extractors.hardening.mjs')
    writeFileSync(runtimeFile, rewrittenJs, 'utf8')
    const mod = (await import(pathToFileURL(runtimeFile).href)) as {
      registerExtractorRoutes: (app: unknown, hooks?: Record<string, unknown>) => void
    }
    return mod
  }

  function bindAnalyzeRoute(
    mod: { registerExtractorRoutes: (app: unknown, hooks?: Record<string, unknown>) => void },
    hooks: Record<string, unknown>,
  ) {
    let handler!: (c: {
      env: Record<string, string | undefined>
      req: { raw: Request; json: () => Promise<unknown>; header: (n: string) => string | undefined }
      json: (payload: unknown, status?: number) => Response
    }) => Promise<Response>

    mod.registerExtractorRoutes(
      {
        post(path: string, fn: typeof handler) {
          if (path === '/api/extract/analyze') handler = fn
        },
      },
      hooks,
    )

    return async (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
      const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
      const res = await handler({
        env: {},
        req: {
          raw: new Request('https://app.example.com/api/extract/analyze', { method: 'POST' }),
          json: async () => body,
          header: (name) => lower.get(name.toLowerCase()),
        },
        json: (payload, status = 200) =>
          new Response(JSON.stringify(payload), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
      })
      return { status: res.status, json: (await res.json()) as Record<string, unknown> }
    }
  }

  it('enforces actorKey/feature conflict check on retryRes when initial reservation was released', async () => {
    const mod = await loadGeneratedExtractorRuntime()
    const invoke = bindAnalyzeRoute(mod, {
      resolveActorKey: () => 'actor-A',
      analyzeRules: [{ id: 'R1', severity: 'low', pattern: /nope/, message: 'ok' }],
      quotaLedger: {
        async reserve(input: { operationId: string }) {
          if (input.operationId === 'op-retry-conflict') {
            return { status: 'released', actorKey: 'actor-A', feature: 'extract.analyze' }
          }
          // Retry key belongs to a DIFFERENT actor -> must reject with 409!
          return { status: 'reserved', actorKey: 'actor-B', feature: 'extract.analyze' }
        },
        async settle() {},
        async release() {},
      },
    })

    const res = await invoke({ text: 'hello' }, { 'Idempotency-Key': 'op-retry-conflict' })
    expect(res.status).toBe(409)
    expect(res.json.ok).toBe(false)
    expect(res.json.code).toBe('OPERATION_ID_CONFLICT')
  })

  it('maps reserve errors accurately: 429 for quota limit, 409 for conflict, 503 for DB outage', async () => {
    const mod = await loadGeneratedExtractorRuntime()

    // 1. Quota exceeded -> 429
    const invokeQuota = bindAnalyzeRoute(mod, {
      resolveActorKey: () => 'actor-1',
      analyzeRules: [{ id: 'R1', severity: 'low', pattern: /nope/, message: 'ok' }],
      quotaLedger: {
        async reserve() {
          const e = Object.assign(new Error('Insufficient quota for actor'), {
            code: 'QUOTA_EXCEEDED',
          })
          throw e
        },
        async settle() {},
        async release() {},
      },
    })
    const quotaRes = await invokeQuota({ text: 'hello' })
    expect(quotaRes.status).toBe(429)
    expect(quotaRes.json.code).toBe('QUOTA_EXCEEDED')

    // 2. Conflict -> 409
    const invokeConflict = bindAnalyzeRoute(mod, {
      resolveActorKey: () => 'actor-1',
      analyzeRules: [{ id: 'R1', severity: 'low', pattern: /nope/, message: 'ok' }],
      quotaLedger: {
        async reserve() {
          const e = Object.assign(new Error('already bound to another actor'), {
            code: 'OPERATION_ID_CONFLICT',
          })
          throw e
        },
        async settle() {},
        async release() {},
      },
    })
    const conflictRes = await invokeConflict({ text: 'hello' })
    expect(conflictRes.status).toBe(409)
    expect(conflictRes.json.code).toBe('OPERATION_ID_CONFLICT')

    // 3. Unexpected storage/DB outage -> 503 QUOTA_STORE_UNAVAILABLE (NOT 429!)
    const invokeOutage = bindAnalyzeRoute(mod, {
      resolveActorKey: () => 'actor-1',
      analyzeRules: [{ id: 'R1', severity: 'low', pattern: /nope/, message: 'ok' }],
      quotaLedger: {
        async reserve() {
          throw new Error('D1_ERROR: SQLITE_BUSY database is locked')
        },
        async settle() {},
        async release() {},
      },
    })
    const outageRes = await invokeOutage({ text: 'hello' })
    expect(outageRes.status).toBe(503)
    expect(outageRes.json.code).toBe('QUOTA_STORE_UNAVAILABLE')
  })

  it('isolates settle() storage failure so successful extraction returns 200 with settlement_warning and never calls release()', async () => {
    const mod = await loadGeneratedExtractorRuntime()
    const releaseSpy = vi.fn(async () => {})
    const settleSpy = vi.fn(async () => {
      throw new Error('D1_ERROR: transient write timeout during settle')
    })

    const invoke = bindAnalyzeRoute(mod, {
      resolveActorKey: () => 'actor-settle',
      analyzeRules: [{ id: 'R1', severity: 'low', pattern: /forbidden/i, message: 'Forbidden claim' }],
      quotaLedger: {
        async reserve() {
          return { status: 'reserved', actorKey: 'actor-settle', feature: 'extract.analyze' }
        },
        settle: settleSpy,
        release: releaseSpy,
      },
    })

    const res = await invoke({ text: 'Clean copy with zero issues' })
    expect(res.status).toBe(200)
    expect(res.json.ok).toBe(true)
    expect(res.json.data).toMatchObject({ ok: true, deliverable: true, executionMode: 'rules_only' })
    expect(String(res.json.settlement_warning)).toContain('transient write timeout during settle')
    expect(settleSpy).toHaveBeenCalledTimes(1)
    expect(releaseSpy).not.toHaveBeenCalled()
  })
})
