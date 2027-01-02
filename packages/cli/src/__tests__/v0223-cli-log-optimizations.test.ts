import { execSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { findLatestValidDeployPlan } from '../services/project/deploy/index.js'
import { formatWranglerErrorTail } from '../services/project/env/index.js'
import { isTransientSmokeFetchError } from '../services/project/qa/index.js'
import { extractReportJsonFromStdout, resolveEvalRunnerCommand } from '../services/console/ai/eval.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const FILLER_WORDS = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')

function makeValidHtml(opts: { title: string; canonical: string }): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${opts.title}</title>
  <link rel="canonical" href="${opts.canonical}" />
</head>
<body>
  <h1>${opts.title}</h1>
  <p>${FILLER_WORDS}</p>
</body>
</html>`
}

async function initDeployableApp(): Promise<{ appDir: string; mockWranglerBin: string }> {
  const root = makeTempDir('aisaas-v0223-deploy-')
  const appDir = join(root, 'deploy-demo')
  const initRes = await runCli([
    'project',
    'init',
    'Deploy Demo',
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(initRes.exitCode).toBe(EXIT_CODES.OK)

  // Provide real UUIDs for sandbox & production D1 + static dist/ + clean git HEAD
  const cfgPath = join(appDir, 'wrangler.jsonc')
  const rawCfg = readFileSync(cfgPath, 'utf8')
    .replace('sandbox-deploy-demo-d1', '12345678-aaaa-bbbb-cccc-1234567890ab')
    .replace('prod-deploy-demo-d1', '87654321-dddd-eeee-ffff-0987654321ba')
  writeFileSync(cfgPath, rawCfg, 'utf8')

  mkdirSync(join(appDir, 'dist'), { recursive: true })
  writeFileSync(join(appDir, 'dist', 'index.html'), '<!doctype html><h1>Deploy Demo</h1>\n', 'utf8')

  execSync(
    'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m fixture',
    { cwd: appDir, stdio: 'ignore' },
  )

  const binDir = makeTempDir('aisaas-v0223-wrangler-bin-')
  const mockWranglerBin = join(binDir, 'wrangler.sh')
  writeFileSync(
    mockWranglerBin,
    `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
echo "Uploaded deploy-demo-sandbox (0.50 sec)"
echo "  https://deploy-demo-sandbox.workers.dev"
echo "Current Version ID: 12345678-aaaa-bbbb-cccc-1234567890ab"
`,
    'utf8',
  )
  chmodSync(mockWranglerBin, 0o755)
  return { appDir, mockWranglerBin }
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.23 CLI optimizations from 4-site LoopLog audit', () => {
  describe('1. deploy push --plan latest & actionable MISSING_DEPLOY_PLAN hint', () => {
    it('resolves --plan latest to the newest valid non-preview plan, ignores expired/preview/blocked plans, and includes latest plan ID in MISSING_DEPLOY_PLAN hint', async () => {
      const { appDir, mockWranglerBin } = await initDeployableApp()
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWranglerBin

        // 0. Schema exposes <plan_id|latest>
        const schemaRes = await runCli(['schema', 'project deploy push', '--json'])
        expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
        const schemaData = JSON.parse(schemaRes.stdout).data as {
          command: { inputSchema: { properties: { plan: { description: string } } } }
        }
        expect(schemaData.command.inputSchema.properties.plan.description).toContain('<plan_id|latest>')

        // 1. No plans yet: MISSING_DEPLOY_PLAN falls back to deploy plan hint
        const missingNone = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--yes',
          '--dir',
          appDir,
          '--json',
        ])
        expect(missingNone.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        const missingNoneJson = JSON.parse(missingNone.stdout) as {
          error: { code: string; hint: string }
        }
        expect(missingNoneJson.error.code).toBe('MISSING_DEPLOY_PLAN')
        expect(missingNoneJson.error.hint).toContain('aisaaskit project deploy plan --env sandbox --json')
        expect(missingNoneJson.error.hint).not.toContain('Latest valid plan')

        // 2. --plan latest with no valid plan -> NO_VALID_DEPLOY_PLAN (FORBIDDEN) even with --yes
        const noValidLatest = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--plan',
          'latest',
          '--yes',
          '--dir',
          appDir,
          '--json',
        ])
        expect(noValidLatest.exitCode).toBe(EXIT_CODES.FORBIDDEN)
        const noValidJson = JSON.parse(noValidLatest.stdout) as {
          error: { code: string; hint: string }
        }
        expect(noValidJson.error.code).toBe('NO_VALID_DEPLOY_PLAN')
        expect(noValidJson.error.hint).toContain('aisaaskit project deploy plan --env sandbox --json')

        // 3. Create a real valid sandbox plan
        const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
        expect(planRes.exitCode).toBe(EXIT_CODES.OK)
        const validPlan = JSON.parse(planRes.stdout).data as {
          plan_id: string
          preview_only: boolean
          created_at: string
          expires_at: string
        }
        expect(validPlan.preview_only).toBe(false)

        // Inject newer-timestamped decoy plans that MUST be ignored:
        // (a) expired plan, (b) preview_only plan, (c) blocked verdict plan, (d) production plan
        const plansDir = join(appDir, '.aisaas', 'state', 'plans')
        const validRaw = JSON.parse(readFileSync(join(plansDir, `${validPlan.plan_id}.json`), 'utf8'))
        const futureCreated = new Date(Date.now() + 60_000).toISOString()
        const futureExpires = new Date(Date.now() + 30 * 60_000).toISOString()
        const pastExpires = new Date(Date.now() - 60_000).toISOString()

        writeFileSync(
          join(plansDir, 'plan-sandbox-aaaaaaaaaa.json'),
          JSON.stringify({
            ...validRaw,
            plan_id: 'plan-sandbox-aaaaaaaaaa',
            created_at: futureCreated,
            expires_at: pastExpires,
          }),
          'utf8',
        )
        writeFileSync(
          join(plansDir, 'plan-sandbox-bbbbbbbbbb.json'),
          JSON.stringify({
            ...validRaw,
            plan_id: 'plan-sandbox-bbbbbbbbbb',
            preview_only: true,
            created_at: futureCreated,
            expires_at: futureExpires,
          }),
          'utf8',
        )
        writeFileSync(
          join(plansDir, 'plan-sandbox-cccccccccc.json'),
          JSON.stringify({
            ...validRaw,
            plan_id: 'plan-sandbox-cccccccccc',
            verdict: 'blocked',
            created_at: futureCreated,
            expires_at: futureExpires,
          }),
          'utf8',
        )
        writeFileSync(
          join(plansDir, 'plan-production-dddddddddd.json'),
          JSON.stringify({
            ...validRaw,
            env: 'production',
            plan_id: 'plan-production-dddddddddd',
            created_at: futureCreated,
            expires_at: futureExpires,
          }),
          'utf8',
        )

        const resolved = findLatestValidDeployPlan(appDir, 'sandbox')
        expect(resolved?.planId).toBe(validPlan.plan_id)

        // 4. Omitted --plan now includes latest valid plan ID & --plan latest in hint
        const missingWithPlan = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--dir',
          appDir,
          '--json',
        ])
        expect(missingWithPlan.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        const missingWithPlanJson = JSON.parse(missingWithPlan.stdout) as {
          error: { code: string; hint: string }
        }
        expect(missingWithPlanJson.error.code).toBe('MISSING_DEPLOY_PLAN')
        expect(missingWithPlanJson.error.hint).toContain(validPlan.plan_id)
        expect(missingWithPlanJson.error.hint).toContain('--plan latest')

        // 5. deploy push --plan latest resolves to validPlan.plan_id and passes through all gates
        const latestPush = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--plan',
          'latest',
          '--dry-run',
          '--dir',
          appDir,
          '--json',
        ])
        expect(latestPush.exitCode).toBe(EXIT_CODES.OK)
        const latestPushJson = JSON.parse(latestPush.stdout) as {
          notices: string[]
          data: { plan_id: string; resolved_from_plan_alias?: string; dry_run: boolean }
        }
        expect(latestPushJson.data.plan_id).toBe(validPlan.plan_id)
        expect(latestPushJson.data.resolved_from_plan_alias).toBe('latest')
        expect(latestPushJson.notices.some((n) => n.includes(validPlan.plan_id))).toBe(true)

        // 6. Production --plan latest --yes STILL enforces PRODUCTION_APPROVAL_REQUIRED
        const prodPlanRes = await runCli(['project', 'deploy', 'plan', '--env', 'production', '--dir', appDir, '--json'])
        expect(prodPlanRes.exitCode).toBe(EXIT_CODES.OK)
        const prodPushNoToken = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'production',
          '--plan',
          'latest',
          '--yes',
          '--dir',
          appDir,
          '--json',
        ])
        expect(prodPushNoToken.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
        expect(JSON.parse(prodPushNoToken.stdout).error.code).toBe('PRODUCTION_APPROVAL_REQUIRED')
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    })
  })

  describe('2. qa smoke retries transient UND_ERR_SOCKET resets before failing', () => {
    it('classifies transient socket resets vs non-transient ECONNREFUSED/TimeoutError accurately', () => {
      const socketErr = new TypeError('fetch failed')
      ;(socketErr as { cause?: unknown }).cause = Object.assign(new Error('other side closed'), {
        code: 'UND_ERR_SOCKET',
      })
      expect(isTransientSmokeFetchError(socketErr)).toBe(true)

      const resetErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      expect(isTransientSmokeFetchError(resetErr)).toBe(true)

      const refusedErr = new TypeError('fetch failed')
      ;(refusedErr as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4444'), {
        code: 'ECONNREFUSED',
      })
      expect(isTransientSmokeFetchError(refusedErr)).toBe(false)

      const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      })
      expect(isTransientSmokeFetchError(timeoutErr)).toBe(false)
    })

    it('retries transient UND_ERR_SOCKET on attempt 1 and attempt 2, succeeding on retry #2', async () => {
      let attempts = 0
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        if (pathname === '/sitemap.xml' || pathname === '/reports/index.json') {
          res.statusCode = 404
          res.end()
          return
        }
        attempts += 1
        if (attempts <= 2) {
          req.socket.destroy()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(
          makeValidHtml({
            title: 'Recovered Smoke Page',
            canonical: 'https://recovered.example.com/',
          }),
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const res = await runCli(['project', 'qa', 'smoke', '--url', baseUrl, '--json'])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          data: { passed: boolean; network_failures: number; status_code: number }
        }
        expect(env.ok).toBe(true)
        expect(env.data.passed).toBe(true)
        expect(env.data.network_failures).toBe(0)
        expect(env.data.status_code).toBe(200)
        expect(attempts).toBe(3)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('fails with SMOKE_NETWORK_FAILED after exhausting all 3 attempts on persistent UND_ERR_SOCKET', async () => {
      let attempts = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        attempts += 1
        const err = new TypeError('fetch failed')
        ;(err as { cause?: unknown }).cause = Object.assign(new Error('other side closed'), {
          code: 'UND_ERR_SOCKET',
        })
        throw err
      })

      const res = await runCli(['project', 'qa', 'smoke', '--url', 'https://flaky.example.test', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      const env = JSON.parse(res.stdout) as {
        ok: boolean
        error: { code: string; retryable: boolean }
        data: { network_failures: number; cause: string }
      }
      expect(env.ok).toBe(false)
      expect(env.error.code).toBe('SMOKE_NETWORK_FAILED')
      expect(env.error.retryable).toBe(true)
      expect(env.data.network_failures).toBe(1)
      expect(env.data.cause).toContain('UND_ERR_SOCKET')
      expect(attempts).toBe(3)
    })
  })

  describe('3. formatWranglerErrorTail & env.secrets clean Wrangler error formatting', () => {
    it('strips ANSI codes and drops Wrangler boilerplate while preserving ✘ [ERROR] and code details', () => {
      const stdout = [
        ' ⛅️ wrangler 4.14.0 (update available 4.20.0)',
        '─────────────────────────────────────────────',
        'Note that there is a newer version of wrangler available.',
        'To install the latest version, run npm install --save-dev wrangler',
      ].join('\n')
      const stderr = [
        '\x1b[31m✘ \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mA request to the Cloudflare API (/accounts/abc/workers/scripts/demo/secrets) failed.\x1b[0m',
        '',
        '  Authentication error [code: 10000]',
        '',
        '\x1b[32mIf you think this is a bug then please create an issue at https://github.com/cloudflare/workers-sdk/issues/new/choose\x1b[0m',
        '🪵  Logs were written to "/Users/dev/.config/.wrangler/logs/wrangler-2026-12-22.log"',
      ].join('\n')

      const formatted = formatWranglerErrorTail(stdout, stderr)
      expect(formatted).not.toMatch(/\x1b\[/)
      expect(formatted).not.toContain('If you think this is a bug')
      expect(formatted).not.toContain('Please create an issue')
      expect(formatted).not.toContain('Note that there is a newer version')
      expect(formatted).not.toContain('Logs were written to')
      expect(formatted).not.toContain('⛅️ wrangler')
      expect(formatted).toContain('✘ [ERROR] A request to the Cloudflare API')
      expect(formatted).toContain('Authentication error [code: 10000]')
    })

    it('env secrets formats WRANGLER_SECRET_LIST_FAILED cleanly without ANSI or boilerplate', async () => {
      const appDir = makeTempDir('aisaas-v0223-env-secrets-')
      writeFileSync(
        join(appDir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'secret-demo',
          env: { sandbox: { name: 'secret-demo-sandbox' } },
        }),
        'utf8',
      )

      const binDir = makeTempDir('aisaas-v0223-wrangler-err-')
      const errWrangler = join(binDir, 'wrangler-err.sh')
      writeFileSync(
        errWrangler,
        `#!/usr/bin/env bash
printf ' ⛅️ wrangler 4.14.0\\n'
printf '─────────────────────────────────────────────\\n'
printf '\\033[31m✘ \\033[41;31m[\\033[41;97mERROR\\033[41;31m]\\033[0m Script not found for secret-demo-sandbox\\n' >&2
printf '  Could not find worker script [code: 10007]\\n' >&2
printf '\\033[32mIf you think this is a bug then please create an issue at https://github.com/cloudflare/workers-sdk/issues/new\\033[0m\\n' >&2
printf '🪵  Logs were written to "/tmp/wrangler.log"\\n' >&2
exit 1
`,
        'utf8',
      )
      chmodSync(errWrangler, 0o755)

      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = errWrangler
        const res = await runCli(['project', 'env', 'secrets',
          '--env',
          'sandbox',
          '--remote',
          '--dir',
          appDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        const env = JSON.parse(res.stdout) as { error: { code: string; reason: string } }
        expect(env.error.code).toBe('WRANGLER_SECRET_LIST_FAILED')
        expect(env.error.reason).not.toMatch(/\x1b\[/)
        expect(env.error.reason).not.toContain('If you think this is a bug')
        expect(env.error.reason).not.toContain('Logs were written to')
        expect(env.error.reason).toContain('✘ [ERROR] Script not found for secret-demo-sandbox')
        expect(env.error.reason).toContain('[code: 10007]')
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    })
  })

  describe('4. agent eval run resilient tsx invocation & stdout JSON extraction', () => {
    it('resolveEvalRunnerCommand prefers local tsx, falls back to cwd tsx or local node TS stripping, and never uses implicit network npx', () => {
      const localRes = resolveEvalRunnerCommand({
        suitePath: '/proj/tests/agent.eval.ts',
        projectDir: '/proj',
        cwd: '/work',
        tmpOutPath: '/tmp/out.json',
        existsFn: (p) => p.startsWith('/proj/node_modules/.bin/tsx'),
      })
      expect(localRes.runner).toBe('local_tsx')
      expect(localRes.cmd).toContain('/proj/node_modules/.bin/tsx')

      const cwdRes = resolveEvalRunnerCommand({
        suitePath: '/proj/tests/agent.eval.ts',
        projectDir: '/proj',
        cwd: '/work',
        tmpOutPath: '/tmp/out.json',
        existsFn: (p) => p.startsWith('/work/node_modules/.bin/tsx'),
      })
      expect(cwdRes.runner).toBe('cwd_tsx')
      expect(cwdRes.cmd).toContain('/work/node_modules/.bin/tsx')

      const nodeTsRes = resolveEvalRunnerCommand({
        suitePath: '/proj/tests/agent.eval.ts',
        projectDir: '/proj',
        cwd: '/work',
        tmpOutPath: '/tmp/out.json',
        existsFn: () => false,
        nodeSupportsTypeStripping: true,
      })
      expect(nodeTsRes.runner).toBe('node_ts')
      expect(nodeTsRes.cmd).toBe(process.execPath)

      expect(() =>
        resolveEvalRunnerCommand({
          suitePath: '/proj/tests/agent.eval.ts',
          projectDir: '/proj',
          cwd: '/work',
          tmpOutPath: '/tmp/out.json',
          existsFn: () => false,
          nodeSupportsTypeStripping: false,
        }),
      ).toThrow(/No local TypeScript eval runner found/)
    })

    it('extractReportJsonFromStdout extracts valid multi-line or single-line AgentEvalReport despite npm/tsx warnings, ANSI, and trailing logs', () => {
      const report = {
        schema_version: 1,
        suite: 'noisy-suite',
        verdict: 'passed',
        status: 'completed',
        totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
        canary: { total: 1, killed: 1, survived: 0, kill_rate: 1, valid: true, cases: [{ id: 'c1', killed: true }] },
        cases: [{ id: 'case-1', passed: true, final_text: 'braces {inside} string' }],
        created_at: '2026-12-22T06:00:00.000Z',
      }
      const noisyStdout = [
        '\x1b[33mnpm warn exec The following package was not found and will be installed: tsx@4\x1b[0m',
        '[eval] boot {unbalanced prefix log',
        JSON.stringify(report, null, 2),
        '[eval] summary {"elapsed_ms": 42}',
      ].join('\n')

      const extracted = extractReportJsonFromStdout(noisyStdout) as Record<string, unknown> | null
      expect(extracted).not.toBeNull()
      expect(extracted?.suite).toBe('noisy-suite')
      expect(extracted?.verdict).toBe('passed')
      expect((extracted?.totals as { passed: number }).passed).toBe(1)
    })

    it('agent eval run executes .ts suite via local node_modules/.bin/tsx and parses noisy multi-line stdout JSON', async () => {
      const dir = makeTempDir('aisaas-v0223-agent-eval-')
      mkdirSync(join(dir, 'tests'), { recursive: true })
      mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })

      const suitePath = join(dir, 'tests', 'agent.eval.ts')
      writeFileSync(suitePath, '// TypeScript eval suite fixture\n', 'utf8')

      // Stub local node_modules/.bin/tsx that emits noisy prefix + pretty-printed JSON to stdout (without writing AISAAS_AGENT_EVAL_OUT)
      const localTsx = join(dir, 'node_modules', '.bin', 'tsx')
      writeFileSync(
        localTsx,
        `#!/usr/bin/env bash
echo "npm warn exec The following package was not found and will be installed: tsx@4" >&2
echo "[tsx-local] starting suite $1"
cat <<'JSON'
{
  "schema_version": 1,
  "suite": "ts-local-suite",
  "verdict": "passed",
  "status": "completed",
  "totals": { "total": 1, "passed": 1, "failed": 0, "skipped": 0, "pass_rate": 1 },
  "canary": { "total": 1, "killed": 1, "survived": 0, "kill_rate": 1, "valid": true, "cases": [{ "id": "canary-1", "killed": true }] },
  "cases": [{ "id": "case-ts-1", "passed": true }]
}
JSON
echo "[tsx-local] completed"
`,
        'utf8',
      )
      chmodSync(localTsx, 0o755)

      const res = await runCli(['console', 'ai', 'eval', 'run', '--dir', dir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout) as {
        ok: boolean
        verdict: string
        data: { verdict: string; report: { suite: string; totals: { passed: number } } }
      }
      expect(env.ok).toBe(true)
      expect(env.verdict).toBe('passed')
      expect(env.data.report.suite).toBe('ts-local-suite')
      expect(env.data.report.totals.passed).toBe(1)
    })
  })
})
