import { execSync } from 'node:child_process'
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
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { isTransientWranglerDeployError } from '../services/project/deploy/index.js'
import { parseWranglerJsonc } from '../services/project/env/index.js'
import {
  executeRemoteD1QueryWithRetry,
  formatWranglerD1Error,
  isTransientRemoteD1QueryError,
} from '../services/project/db.js'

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

async function initDeployableApp(): Promise<{ appDir: string; mockWranglerBin: string }> {
  const root = makeTempDir('aisaas-v0223-fixes-deploy-')
  const appDir = join(root, 'deploy-fixes-demo')
  const initRes = await runCli([
    'project',
    'init',
    'Deploy Fixes Demo',
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(initRes.exitCode).toBe(EXIT_CODES.OK)

  const cfgPath = join(appDir, 'wrangler.jsonc')
  const rawCfg = readFileSync(cfgPath, 'utf8')
    .replace('sandbox-deploy-fixes-demo-d1', '12345678-aaaa-bbbb-cccc-1234567890ab')
    .replace('prod-deploy-fixes-demo-d1', '87654321-dddd-eeee-ffff-0987654321ba')
  writeFileSync(cfgPath, rawCfg, 'utf8')

  mkdirSync(join(appDir, 'dist'), { recursive: true })
  writeFileSync(join(appDir, 'dist', 'index.html'), '<!doctype html><h1>Deploy Fixes</h1>\n', 'utf8')
  writeFileSync(join(appDir, '.gitignore'), '.aisaas/state/\ndist/\n', 'utf8')

  execSync(
    'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m fixture',
    { cwd: appDir, stdio: 'ignore' },
  )

  const binDir = makeTempDir('aisaas-v0223-fixes-bin-')
  const mockWranglerBin = join(binDir, 'wrangler-ok.sh')
  writeFileSync(
    mockWranglerBin,
    `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
echo "Uploaded deploy-fixes-demo-sandbox (0.50 sec)"
echo "  https://deploy-fixes-demo-sandbox.workers.dev"
echo "Current Version ID: 12345678-aaaa-bbbb-cccc-1234567890ab"
`,
    'utf8',
  )
  chmodSync(mockWranglerBin, 0o755)
  return { appDir, mockWranglerBin }
}

describe('v0.2.23 P0 fixes: deploy.ts, env.ts, and db.ts', () => {
  describe('1. deploy.ts: actionable PLAN_PREVIEW_ONLY blockers + Wrangler deploy timeout & transient retry', () => {
    it('returns explicit preview_blockers in data and error.reason when releasing a preview-only plan (dirty git tree / unbuilt worker / unresolved bindings)', async () => {
      const root = makeTempDir('aisaas-v0223-preview-blockers-')
      const appDir = join(root, 'preview-app')
      const initRes = await runCli([
        'project',
        'init',
        'Preview App',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Initialize git and leave an uncommitted file so clean_head=false; also no dist/worker bundle & placeholder bindings
      execSync(
        'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m init',
        { cwd: appDir, stdio: 'ignore' },
      )
      writeFileSync(join(appDir, 'dirty.txt'), 'uncommitted change\n', 'utf8')

      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

      const pushRes = await runCli([
        'project', 'deploy',
        'push',
        '--env',
        'sandbox',
        '--plan',
        planId,
        '--dir',
        appDir,
        '--json',
      ])
      expect(pushRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const envelope = JSON.parse(pushRes.stdout) as {
        error: { code: string; reason: string }
        data: { preview_only: boolean; preview_blockers: string[] }
      }
      expect(envelope.error.code).toBe('PLAN_PREVIEW_ONLY')
      expect(envelope.data.preview_only).toBe(true)
      expect(Array.isArray(envelope.data.preview_blockers)).toBe(true)
      expect(
        envelope.data.preview_blockers.some((b) =>
          b.includes('Git working tree has uncommitted changes'),
        ),
      ).toBe(true)
      expect(
        envelope.data.preview_blockers.some((b) =>
          b.includes('Worker bundle missing or unbuilt'),
        ),
      ).toBe(true)
      expect(
        envelope.data.preview_blockers.some((b) =>
          b.includes('Environment isolation check marked preview_only') &&
          b.includes('UNRESOLVED_BINDINGS'),
        ),
      ).toBe(true)
      expect(
        envelope.data.preview_blockers.some((b) =>
          b.includes('Deploy plan was generated in preview_only mode') &&
          b.includes('DIRTY_GIT_HEAD'),
        ),
      ).toBe(true)

      // Error reason itself includes the concrete blockers
      expect(envelope.error.reason).toContain('Git working tree has uncommitted changes')
      expect(envelope.error.reason).toContain('Worker bundle missing or unbuilt')
      expect(envelope.error.reason).toContain('DIRTY_GIT_HEAD')
    })

    it('includes local target reason in preview_blockers when attempting deploy push --env local', async () => {
      const { appDir, mockWranglerBin } = await initDeployableApp()
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWranglerBin
        const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'local', '--dir', appDir, '--json'])
        expect(planRes.exitCode).toBe(EXIT_CODES.OK)
        const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

        const pushRes = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'local',
          '--plan',
          planId,
          '--dir',
          appDir,
          '--json',
        ])
        expect(pushRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const envelope = JSON.parse(pushRes.stdout) as {
          error: { code: string; reason: string }
          data: { preview_blockers: string[] }
        }
        expect(envelope.error.code).toBe('PLAN_PREVIEW_ONLY')
        expect(envelope.data.preview_blockers).toContain(
          'Target env is "local" (local plans are preview-only)',
        )
        expect(envelope.error.reason).toContain(
          'Target env is "local" (local plans are preview-only)',
        )
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    })

    it('classifies transient vs non-transient wrangler deploy errors accurately', () => {
      expect(isTransientWranglerDeployError('TypeError: fetch failed')).toBe(true)
      expect(isTransientWranglerDeployError('read ECONNRESET')).toBe(true)
      expect(isTransientWranglerDeployError('connect ETIMEDOUT 104.16.0.1:443')).toBe(true)
      expect(isTransientWranglerDeployError('cause: UND_ERR_SOCKET')).toBe(true)
      expect(
        isTransientWranglerDeployError(
          'No internet connection or network connectivity problems detected',
        ),
      ).toBe(true)
      expect(isTransientWranglerDeployError('Error: socket hang up')).toBe(true)
      expect(isTransientWranglerDeployError('getaddrinfo EAI_AGAIN api.cloudflare.com')).toBe(true)

      // Non-transient auth / syntax / binding / size errors MUST NOT retry
      expect(isTransientWranglerDeployError('Authentication error [code: 10000]')).toBe(false)
      expect(isTransientWranglerDeployError('SyntaxError: Unexpected token')).toBe(false)
      expect(isTransientWranglerDeployError('Missing binding DB in wrangler.jsonc')).toBe(false)
      expect(isTransientWranglerDeployError('Your worker exceeded the size limit of 3 MiB')).toBe(
        false,
      )
    })

    it('retries once on transient network error during wrangler deploy, does not retry auth/syntax errors, formats errors cleanly, and enforces AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS', async () => {
      const { appDir, mockWranglerBin } = await initDeployableApp()
      const binDir = makeTempDir('aisaas-v0223-deploy-retry-')
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
      const prevTimeout = process.env.AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS

      try {
        process.env.AISAAS_WRANGLER_BIN = mockWranglerBin
        process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'

        const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
        expect(planRes.exitCode).toBe(EXIT_CODES.OK)
        const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

        // 1. Transient failure on attempt 1 -> retries once and succeeds on attempt 2
        const flakyCounter = join(binDir, 'flaky-count.txt')
        const flakyWrangler = join(binDir, 'wrangler-flaky.sh')
        writeFileSync(
          flakyWrangler,
          `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
COUNT=0
if [ -f "${flakyCounter}" ]; then
  COUNT=$(cat "${flakyCounter}")
fi
COUNT=$((COUNT + 1))
echo "$COUNT" > "${flakyCounter}"
if [ "$COUNT" -eq 1 ]; then
  echo "✘ [ERROR] TypeError: fetch failed (UND_ERR_SOCKET)" >&2
  exit 1
fi
echo "Uploaded deploy-fixes-demo-sandbox (0.40 sec)"
echo "  https://deploy-fixes-demo-sandbox.workers.dev"
echo "Current Version ID: 12345678-aaaa-bbbb-cccc-1234567890ab"
exit 0
`,
          'utf8',
        )
        chmodSync(flakyWrangler, 0o755)
        process.env.AISAAS_WRANGLER_BIN = flakyWrangler

        const flakyPush = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--plan',
          planId,
          '--dir',
          appDir,
          '--json',
        ])
        expect(flakyPush.exitCode).toBe(EXIT_CODES.OK)
        expect(readFileSync(flakyCounter, 'utf8').trim()).toBe('2')
        const flakyJson = JSON.parse(flakyPush.stdout) as { notices: string[] }
        expect(flakyJson.notices.some((n) => n.includes('transient network error'))).toBe(true)

        // 2. Non-transient syntax/size error -> NO retry (count stays 1) and clean ANSI-stripped output
        const nonTransientCounter = join(binDir, 'nontransient-count.txt')
        const nonTransientWrangler = join(binDir, 'wrangler-nontransient.sh')
        writeFileSync(
          nonTransientWrangler,
          `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
COUNT=0
if [ -f "${nonTransientCounter}" ]; then
  COUNT=$(cat "${nonTransientCounter}")
fi
COUNT=$((COUNT + 1))
echo "$COUNT" > "${nonTransientCounter}"
printf ' ⛅️ wrangler 4.14.0\\n'
printf '\\033[31m✘ \\033[41;31m[\\033[41;97mERROR\\033[41;31m]\\033[0m Worker exceeded size limit (12 MiB > 10 MiB)\\n' >&2
printf '\\033[32mIf you think this is a bug then please create an issue at https://github.com/cloudflare/workers-sdk/issues/new\\033[0m\\n' >&2
printf '🪵  Logs were written to "/tmp/wrangler.log"\\n' >&2
exit 1
`,
          'utf8',
        )
        chmodSync(nonTransientWrangler, 0o755)
        process.env.AISAAS_WRANGLER_BIN = nonTransientWrangler

        const nonTransientPush = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--plan',
          planId,
          '--dir',
          appDir,
          '--json',
        ])
        expect(nonTransientPush.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        expect(readFileSync(nonTransientCounter, 'utf8').trim()).toBe('1')
        const errEnv = JSON.parse(nonTransientPush.stdout) as {
          error: { code: string; reason: string; retryable: boolean }
        }
        expect(errEnv.error.code).toBe('WRANGLER_DEPLOY_FAILED')
        expect(errEnv.error.retryable).toBe(false)
        expect(errEnv.error.reason).not.toMatch(/\x1b\[/)
        expect(errEnv.error.reason).not.toContain('If you think this is a bug')
        expect(errEnv.error.reason).not.toContain('Logs were written to')
        expect(errEnv.error.reason).toContain('✘ [ERROR] Worker exceeded size limit')

        // 3. Timeout via AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS
        const slowWrangler = join(binDir, 'wrangler-slow.sh')
        writeFileSync(
          slowWrangler,
          `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
sleep 15
exit 0
`,
          'utf8',
        )
        chmodSync(slowWrangler, 0o755)
        process.env.AISAAS_WRANGLER_BIN = slowWrangler
        process.env.AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS = '250'

        const start = Date.now()
        const timeoutPush = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--plan',
          planId,
          '--dir',
          appDir,
          '--json',
        ])
        const elapsedMs = Date.now() - start
        expect(timeoutPush.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        expect(elapsedMs).toBeLessThan(10_000)
        const timeoutEnv = JSON.parse(timeoutPush.stdout) as {
          error: { code: string; reason: string }
          data: { timed_out: boolean; timeout_ms: number }
        }
        expect(timeoutEnv.error.code).toBe('WRANGLER_DEPLOY_FAILED')
        expect(timeoutEnv.error.reason).toContain('timed out after 250ms')
        expect(timeoutEnv.data.timed_out).toBe(true)
        expect(timeoutEnv.data.timeout_ms).toBe(250)
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
        if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
        else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
        if (prevTimeout === undefined) delete process.env.AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS
        else process.env.AISAAS_WRANGLER_DEPLOY_TIMEOUT_MS = prevTimeout
      }
    }, 20_000)
  })

  describe('2. env.ts: rock-solid JSONC parsing in env.diff (wrangler.jsonc)', () => {
    it('parseWranglerJsonc strips // comments, /* */ block comments, and trailing commas without corrupting URLs or comma-brace sequences inside string literals', () => {
      const jsonc = `\uFEFF{
  // Top-level comment with https://example.com
  "name": "jsonc-demo",
  /* Multi-line block comment
     containing "quotes", // slashes, and trailing commas ,}
  */
  "vars": {
    "SITE_URL": "https://jsonc-demo.example.com/path?a=1&b=2", // inline comment
    "LITERAL_COMMENT": "keep /* this */ and // this",
    "LITERAL_COMMA_BRACE": "keep ,} and , ] inside strings",
  },
  "routes": [
    { "pattern": "jsonc-demo.example.com/*", }, // trailing comma in object + array
  ],
}`
      const parsed = parseWranglerJsonc<{
        name: string
        vars: Record<string, string>
        routes: Array<{ pattern: string }>
      }>(jsonc)
      expect(parsed.name).toBe('jsonc-demo')
      expect(parsed.vars.SITE_URL).toBe('https://jsonc-demo.example.com/path?a=1&b=2')
      expect(parsed.vars.LITERAL_COMMENT).toBe('keep /* this */ and // this')
      expect(parsed.vars.LITERAL_COMMA_BRACE).toBe('keep ,} and , ] inside strings')
      expect(parsed.routes).toEqual([{ pattern: 'jsonc-demo.example.com/*' }])
    })

    it('env.diff parses a realistic wrangler.jsonc with comments, URLs, and trailing commas without crashing', async () => {
      const appDir = makeTempDir('aisaas-v0223-env-diff-jsonc-')
      const realisticWranglerJsonc = `\uFEFF{
  // Cloudflare Worker config for AngleCue-style app
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "anglecue-app",
  "compatibility_date": "2026-01-15",
  /* Local development defaults
     note: URLs contain // and must survive comment stripping */
  "vars": {
    "ENVIRONMENT": "local",
    "APP_URL": "http://localhost:8787", // local dev URL
    "WEBHOOK_HINT": "Format: {event, } // literal",
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "anglecue-local-db",
      "database_id": "local-anglecue-d1", // placeholder for local
    },
  ],
  "env": {
    "sandbox": {
      "name": "anglecue-sandbox",
      /* Sandbox vars */
      "vars": {
        "ENVIRONMENT": "sandbox",
        "APP_URL": "https://anglecue-sandbox.workers.dev", // https URL with trailing comma
        "ROBOTS_NOINDEX": "true",
      },
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "anglecue-sandbox-db",
          "database_id": "11111111-2222-4333-8444-555555555555",
        },
      ],
    },
    "production": {
      "name": "anglecue-prod",
      "vars": {
        "ENVIRONMENT": "production",
        "APP_URL": "https://anglecue.com",
      },
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "anglecue-prod-db",
          "database_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        },
      ],
    }, // trailing comma on env.production
  }, // trailing comma on env
}
`
      writeFileSync(join(appDir, 'wrangler.jsonc'), realisticWranglerJsonc, 'utf8')
      writeFileSync(
        join(appDir, '.env.example'),
        'ENVIRONMENT=\nAPP_URL=\nROBOTS_NOINDEX=\n',
        'utf8',
      )

      const res = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const envelope = JSON.parse(res.stdout) as {
        ok: boolean
        verdict: string
        data: {
          in_sync: boolean
          missing_keys: string[]
          wrangler_var_keys: string[]
          environments_diff: {
            shared_var_keys: string[]
            only_in_sandbox: string[]
            d1_bindings_by_env: {
              sandbox: Array<{ binding: string; database_name: string; database_id: string }>
            }
          }
        }
      }
      expect(envelope.ok).toBe(true)
      expect(envelope.verdict).toBe('passed')
      expect(envelope.data.in_sync).toBe(true)
      expect(envelope.data.missing_keys).toEqual([])
      expect(envelope.data.wrangler_var_keys).toEqual([
        'APP_URL',
        'ENVIRONMENT',
        'ROBOTS_NOINDEX',
      ])
      expect(envelope.data.environments_diff.shared_var_keys).toEqual(['APP_URL', 'ENVIRONMENT'])
      expect(envelope.data.environments_diff.only_in_sandbox).toEqual(['ROBOTS_NOINDEX'])
      expect(envelope.data.environments_diff.d1_bindings_by_env.sandbox).toEqual([
        {
          binding: 'DB',
          database_name: 'anglecue-sandbox-db',
          database_id: '11111111-2222-4333-8444-555555555555',
        },
      ])
    })
  })

  describe('3. db.ts: db.query --remote transient retry + cleaned Wrangler error output', () => {
    it('classifies transient Cloudflare/network errors vs non-transient SQLite syntax/table errors', () => {
      expect(isTransientRemoteD1QueryError('A request to the Cloudflare API failed: 503')).toBe(true)
      expect(isTransientRemoteD1QueryError('TypeError: fetch failed')).toBe(true)
      expect(isTransientRemoteD1QueryError('connect ETIMEDOUT')).toBe(true)
      expect(isTransientRemoteD1QueryError('read ECONNRESET')).toBe(true)
      expect(isTransientRemoteD1QueryError('UND_ERR_SOCKET: other side closed')).toBe(true)
      expect(isTransientRemoteD1QueryError('502 Bad Gateway')).toBe(true)
      expect(isTransientRemoteD1QueryError('504 Gateway Timeout')).toBe(true)
      expect(isTransientRemoteD1QueryError('socket hang up')).toBe(true)
      expect(isTransientRemoteD1QueryError('Service temporarily unavailable')).toBe(true)

      // NEVER retry SQLite syntax / missing table errors, even inside Wrangler's outer Cloudflare API wrapper
      expect(
        isTransientRemoteD1QueryError(
          JSON.stringify({
            error: {
              text: 'A request to the Cloudflare API (/accounts/a/d1/database/b/query) failed.',
              notes: [{ text: 'no such table: ghosts: SQLITE_ERROR [code: 7500]' }],
            },
          }),
        ),
      ).toBe(false)
      expect(isTransientRemoteD1QueryError('near "SELEC": syntax error: SQLITE_ERROR')).toBe(false)
      expect(isTransientRemoteD1QueryError('SQLITE_ERROR: no such column: bogus')).toBe(false)
    })

    it('extracts concise error text from Wrangler JSON { error: { text, notes } } and strips ANSI/boilerplate', () => {
      const stderrJson = [
        '\x1b[31m{',
        '  "error": {',
        '    "text": "A request to the Cloudflare API (/accounts/acc/d1/database/db/query) failed.",',
        '    "notes": [',
        '      { "text": "no such table: users: SQLITE_ERROR [code: 7500]" },',
        '      { "text": "If you think this is a bug then please create an issue at https://github.com/cloudflare/workers-sdk/issues/new" }',
        '    ]',
        '  }',
        '}\x1b[0m',
        '🪵  Logs were written to "/Users/dev/.config/.wrangler/logs/wrangler.log"',
      ].join('\n')

      const cleaned = formatWranglerD1Error('', stderrJson)
      expect(cleaned).not.toMatch(/\x1b\[/)
      expect(cleaned).not.toContain('If you think this is a bug')
      expect(cleaned).not.toContain('Logs were written to')
      expect(cleaned).not.toContain('"notes"')
      expect(cleaned).toContain('A request to the Cloudflare API')
      expect(cleaned).toContain('no such table: users: SQLITE_ERROR [code: 7500]')

      // Non-JSON ANSI stderr fallback
      const stderrPlain = [
        ' ⛅️ wrangler 4.14.0',
        '──────────────────────',
        '\x1b[31m✘ [ERROR]\x1b[0m 503 Service Temporarily Unavailable',
        'If you think this is a bug then please create an issue at https://github.com/cloudflare/workers-sdk/issues',
        '🪵  Logs were written to "/tmp/wrangler.log"',
      ].join('\n')
      const cleanedPlain = formatWranglerD1Error('', stderrPlain)
      expect(cleanedPlain).not.toMatch(/\x1b\[/)
      expect(cleanedPlain).not.toContain('If you think this is a bug')
      expect(cleanedPlain).not.toContain('Logs were written to')
      expect(cleanedPlain).toContain('503 Service Temporarily Unavailable')
    })

    it('executeRemoteD1QueryWithRetry retries transient Cloudflare API errors and succeeds on retry #2, and does NOT retry SQLite syntax errors', async () => {
      let transientCalls = 0
      const okPayload = JSON.stringify([{ results: [{ cnt: 42 }], success: true }])
      const transientRes = await executeRemoteD1QueryWithRetry(
        ['d1', 'execute', 'demo-db', '--remote', '--json', '--command', 'SELECT 42 AS cnt'],
        { cwd: '/tmp', backoffsMs: [10, 20] },
        () => {
          transientCalls += 1
          if (transientCalls <= 2) {
            return {
              cmd: 'wrangler',
              args: [],
              command: ['wrangler', 'd1', 'execute'],
              status: 1,
              stdout: '',
              stderr: 'A request to the Cloudflare API failed: 503 Service Temporarily Unavailable',
              retriedWithoutApiToken: false,
            }
          }
          return {
            cmd: 'wrangler',
            args: [],
            command: ['wrangler', 'd1', 'execute'],
            status: 0,
            stdout: okPayload,
            stderr: '',
            retriedWithoutApiToken: false,
          }
        },
      )
      expect(transientCalls).toBe(3)
      expect(transientRes.attempts).toBe(3)
      expect(transientRes.retriedTransient).toBe(true)
      expect(transientRes.res.status).toBe(0)

      let syntaxCalls = 0
      const syntaxRes = await executeRemoteD1QueryWithRetry(
        ['d1', 'execute', 'demo-db', '--remote', '--json', '--command', 'SELECT * FROM nope'],
        { cwd: '/tmp', backoffsMs: [10, 20] },
        () => {
          syntaxCalls += 1
          return {
            cmd: 'wrangler',
            args: [],
            command: ['wrangler', 'd1', 'execute'],
            status: 1,
            stdout: '',
            stderr: JSON.stringify({
              error: {
                text: 'A request to the Cloudflare API (/accounts/1/d1/database/2/query) failed.',
                notes: [{ text: 'no such table: nope: SQLITE_ERROR [code: 7500]' }],
              },
            }),
            retriedWithoutApiToken: false,
          }
        },
      )
      expect(syntaxCalls).toBe(1)
      expect(syntaxRes.attempts).toBe(1)
      expect(syntaxRes.retriedTransient).toBe(false)
      expect(syntaxRes.res.status).toBe(1)
    })

    it('db query --remote CLI retries transient Cloudflare errors to succeed on attempt 3 and cleans Wrangler JSON/ANSI error output without retrying syntax errors', async () => {
      const appDir = makeTempDir('aisaas-v0223-db-query-remote-')
      writeFileSync(
        join(appDir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'anglecue',
          env: {
            sandbox: {
              name: 'anglecue-sandbox',
              d1_databases: [
                {
                  binding: 'DB',
                  database_name: 'anglecue-sandbox-db',
                  database_id: '11111111-2222-4333-8444-555555555555',
                },
              ],
            },
          },
        }),
        'utf8',
      )

      const binDir = makeTempDir('aisaas-v0223-db-wrangler-bin-')
      const prevBin = process.env.AISAAS_WRANGLER_BIN

      try {
        // 1. Transient failure x2 -> succeeds on retry #2 (attempt 3)
        const retryCounter = join(binDir, 'd1-retry-count.txt')
        const flakyD1 = join(binDir, 'wrangler-d1-flaky.sh')
        writeFileSync(
          flakyD1,
          `#!/usr/bin/env bash
COUNT=0
if [ -f "${retryCounter}" ]; then
  COUNT=$(cat "${retryCounter}")
fi
COUNT=$((COUNT + 1))
echo "$COUNT" > "${retryCounter}"
if [ "$COUNT" -le 2 ]; then
  echo '{"error":{"text":"A request to the Cloudflare API (/accounts/acc/d1/database/db/query) failed.","notes":[{"text":"503 Service Temporarily Unavailable"}]}}' >&2
  exit 1
fi
echo '[{"results":[{"id":1,"slug":"anglecue"}],"success":true,"meta":{"rows_read":1}}]'
exit 0
`,
          'utf8',
        )
        chmodSync(flakyD1, 0o755)
        process.env.AISAAS_WRANGLER_BIN = flakyD1

        const okRes = await runCli(['project', 'db', 'query',
          '--env',
          'sandbox',
          '--remote',
          '--sql',
          'SELECT id, slug FROM sites',
          '--dir',
          appDir,
          '--json',
        ])
        expect(okRes.exitCode).toBe(EXIT_CODES.OK)
        expect(readFileSync(retryCounter, 'utf8').trim()).toBe('3')
        const okJson = JSON.parse(okRes.stdout) as {
          notices: string[]
          data: { rows: Array<{ id: number; slug: string }> }
        }
        expect(okJson.data.rows).toEqual([{ id: 1, slug: 'anglecue' }])
        expect(okJson.notices.some((n) => n.includes('attempt 3'))).toBe(true)

        // 2. Non-transient SQLite error -> NO retry (count = 1) + cleaned error output
        const syntaxCounter = join(binDir, 'd1-syntax-count.txt')
        const syntaxD1 = join(binDir, 'wrangler-d1-syntax.sh')
        writeFileSync(
          syntaxD1,
          `#!/usr/bin/env bash
COUNT=0
if [ -f "${syntaxCounter}" ]; then
  COUNT=$(cat "${syntaxCounter}")
fi
COUNT=$((COUNT + 1))
echo "$COUNT" > "${syntaxCounter}"
printf '\\033[31m{"error":{"text":"A request to the Cloudflare API (/accounts/acc/d1/database/db/query) failed.","notes":[{"text":"no such table: missing_table: SQLITE_ERROR [code: 7500]"},{"text":"If you think this is a bug then please create an issue at https://github.com/cloudflare/workers-sdk/issues/new"}]}}\\033[0m\\n' >&2
printf '🪵  Logs were written to "/tmp/wrangler.log"\\n' >&2
exit 1
`,
          'utf8',
        )
        chmodSync(syntaxD1, 0o755)
        process.env.AISAAS_WRANGLER_BIN = syntaxD1

        const syntaxRes = await runCli(['project', 'db', 'query',
          '--env',
          'sandbox',
          '--remote',
          '--sql',
          'SELECT * FROM missing_table',
          '--dir',
          appDir,
          '--json',
        ])
        expect(syntaxRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        expect(readFileSync(syntaxCounter, 'utf8').trim()).toBe('1')
        const syntaxJson = JSON.parse(syntaxRes.stdout) as {
          error: { code: string; reason: string; retryable: boolean }
          data: { attempts: number; output: string }
        }
        expect(syntaxJson.error.code).toBe('SQL_QUERY_FAILED')
        expect(syntaxJson.error.retryable).toBe(false)
        expect(syntaxJson.data.attempts).toBe(1)
        expect(syntaxJson.error.reason).not.toMatch(/\x1b\[/)
        expect(syntaxJson.error.reason).not.toContain('If you think this is a bug')
        expect(syntaxJson.error.reason).not.toContain('Logs were written to')
        expect(syntaxJson.error.reason).not.toContain('"notes"')
        expect(syntaxJson.error.reason).toContain('no such table: missing_table: SQLITE_ERROR [code: 7500]')
        expect(syntaxJson.data.output).toContain('no such table: missing_table: SQLITE_ERROR [code: 7500]')
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    }, 15_000)
  })
})
