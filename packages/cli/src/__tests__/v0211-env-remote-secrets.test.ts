import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { parseEnv } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runWranglerWithAuthFallback } from '../core/wrangler.js'
import { createCliRuntime, runCli } from '../index.js'
import { parseWranglerSecretListOutput, setEnvStdinForTesting } from '../services/project/env/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  setEnvStdinForTesting(null)
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function initSampleApp(): Promise<string> {
  const root = makeTempDir('aisaas-v0211-env-')
  const appDir = join(root, 'sample-app')
  const res = await runCli([
    'project',
    'init',
    'Sample App',
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('v0.2.11 Cloudflare Worker remote secret management in aisaas env', () => {
  it('env set --env sandbox --remote pipes secret via stdin (never argv), masks output, and supports --value-stdin & OAuth auth fallback', async () => {
    const appDir = await initSampleApp()
    const binDir = makeTempDir('aisaas-v0211-wrangler-')
    const argvLog = join(binDir, 'argv.log')
    const stdinLog = join(binDir, 'stdin.log')
    const mockWrangler = join(binDir, 'wrangler-secret-put.sh')

    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${argvLog}"
cat > "${stdinLog}"
echo "Success! Uploaded secret $3"
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const secretVal = 'super-secret-val'
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler

      // 1. Direct --value with --remote pipes secret via stdin and NEVER exposes it in argv/stdout/stderr
      const res = await runCli(['project', 'env', 'set',
        '--env',
        'sandbox',
        '--key',
        'GOOGLE_CLIENT_SECRET',
        '--value',
        secretVal,
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(res.stdout).not.toContain(secretVal)
      expect(res.stderr).not.toContain(secretVal)

      const env = JSON.parse(res.stdout) as {
        ok: boolean
        data: {
          env: string
          key: string
          remote: boolean
          remote_pushed: boolean
          auth_fallback_used: boolean
          value_length: number
          masked: string
          cloudflare_plan: { command: string[] }
        }
      }
      expect(env.ok).toBe(true)
      expect(env.data.env).toBe('sandbox')
      expect(env.data.key).toBe('GOOGLE_CLIENT_SECRET')
      expect(env.data.remote).toBe(true)
      expect(env.data.remote_pushed).toBe(true)
      expect(env.data.auth_fallback_used).toBe(false)
      expect(env.data.value_length).toBe(secretVal.length)
      expect(env.data.masked).toBe('***')
      expect(env.data.cloudflare_plan.command).toEqual([
        'wrangler',
        'secret',
        'put',
        'GOOGLE_CLIENT_SECRET',
        '--config',
        'wrangler.jsonc',
        '--env',
        'sandbox',
      ])

      const capturedArgv = readFileSync(argvLog, 'utf8').trim().split('\n')
      const capturedStdin = readFileSync(stdinLog, 'utf8')
      expect(capturedArgv).toEqual([
        'secret',
        'put',
        'GOOGLE_CLIENT_SECRET',
        '--config',
        'wrangler.jsonc',
        '--env',
        'sandbox',
      ])
      expect(capturedArgv.join(' ')).not.toContain(secretVal)
      expect(capturedStdin).toBe(`${secretVal}\n`)

      // Remote push does not leave secret on disk in .env.sandbox
      expect(existsSync(join(appDir, '.env.sandbox'))).toBe(false)

      // 2. --value-stdin reads secret from stream (strips single trailing newline) without putting secret on CLI argv
      const stdinSecret = 'stdin-only-google-secret-999'
      setEnvStdinForTesting(Readable.from([`${stdinSecret}\n`]))
      const stdinRes = await runCli(['project', 'env', 'set',
        '--env',
        'sandbox',
        '--key',
        'GOOGLE_CLIENT_ID',
        '--value-stdin',
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(stdinRes.exitCode).toBe(EXIT_CODES.OK)
      expect(stdinRes.stdout).not.toContain(stdinSecret)
      expect(stdinRes.stderr).not.toContain(stdinSecret)
      expect(JSON.parse(stdinRes.stdout).data).toMatchObject({
        key: 'GOOGLE_CLIENT_ID',
        env: 'sandbox',
        remote_pushed: true,
        value_length: stdinSecret.length,
        masked: '***',
      })
      expect(readFileSync(stdinLog, 'utf8')).toBe(`${stdinSecret}\n`)

      // 3. --remote --dry-run does not invoke wrangler or write local files
      rmSync(argvLog, { force: true })
      const dryRes = await runCli(['project', 'env', 'set',
        '--env',
        'sandbox',
        '--key',
        'PADDLE_API_KEY',
        '--value',
        'pdl_sdbx_dry_secret',
        '--remote',
        '--dry-run',
        '--dir',
        appDir,
        '--json',
      ])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      expect(dryRes.stdout).not.toContain('pdl_sdbx_dry_secret')
      expect(existsSync(argvLog)).toBe(false)
      expect(JSON.parse(dryRes.stdout).data).toMatchObject({
        dry_run: true,
        remote: true,
        remote_pushed: false,
      })

      // 4. Stale CLOUDFLARE_API_TOKEN triggers OAuth fallback and STILL pipes stdin on retry;
      //    plus failing wrangler that echoes stdin has secret redacted from error output
      const fallbackBin = join(binDir, 'wrangler-auth-fallback.sh')
      writeFileSync(
        fallbackBin,
        `#!/usr/bin/env bash
PAYLOAD="$(cat)"
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Authentication error [code: 10000]" >&2
  exit 1
fi
printf '%s' "$PAYLOAD" > "${stdinLog}"
echo "Success!"
exit 0
`,
        'utf8',
      )
      chmodSync(fallbackBin, 0o755)

      const fakeHome = makeTempDir('aisaas-v0211-oauth-home-')
      mkdirSync(join(fakeHome, '.wrangler', 'config'), { recursive: true })
      writeFileSync(join(fakeHome, '.wrangler', 'config', 'default.toml'), 'oauth_token = "ok"\n', 'utf8')

      process.env.AISAAS_WRANGLER_BIN = fallbackBin
      const retryResult = runWranglerWithAuthFallback(['secret', 'put', 'TEST_SECRET', '--env', 'sandbox'], {
        cwd: appDir,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: 'stale-token' },
        homeDir: fakeHome,
        input: 'retry-piped-secret\n',
      })
      expect(retryResult.status).toBe(0)
      expect(retryResult.retriedWithoutApiToken).toBe(true)
      expect(retryResult.args.join(' ')).not.toContain('retry-piped-secret')
      expect(readFileSync(stdinLog, 'utf8')).toBe('retry-piped-secret')

      // Redaction when failing wrangler echoes stdin
      const leakyFailBin = join(binDir, 'wrangler-leaky-fail.sh')
      writeFileSync(
        leakyFailBin,
        `#!/usr/bin/env bash
LEAK="$(cat)"
echo "Upstream error while handling $LEAK" >&2
exit 1
`,
        'utf8',
      )
      chmodSync(leakyFailBin, 0o755)
      process.env.AISAAS_WRANGLER_BIN = leakyFailBin

      const leakedVal = 'never-appear-in-error-777'
      const failRes = await runCli(['project', 'env', 'set',
        '--env',
        'sandbox',
        '--key',
        'LEAK_TEST_KEY',
        '--value',
        leakedVal,
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(failRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      expect(failRes.stdout).not.toContain(leakedVal)
      expect(failRes.stderr).not.toContain(leakedVal)
      expect(JSON.parse(failRes.stdout).error.code).toBe('WRANGLER_SECRET_PUT_FAILED')
      expect(JSON.parse(failRes.stdout).error.reason).toContain('***REDACTED***')

      // 5. Top-level-only wrangler.jsonc (no env.sandbox block) omits --env
      const topLevelDir = makeTempDir('aisaas-v0211-toplevel-')
      writeFileSync(
        join(topLevelDir, 'wrangler.jsonc'),
        JSON.stringify({ name: 'single-worker', main: 'server/index.ts' }, null, 2),
        'utf8',
      )
      process.env.AISAAS_WRANGLER_BIN = mockWrangler
      const topRes = await runCli(['project', 'env', 'set',
        '--env',
        'sandbox',
        '--key',
        'TOP_LEVEL_SECRET',
        '--value',
        'top-secret-val',
        '--remote',
        '--dir',
        topLevelDir,
        '--json',
      ])
      expect(topRes.exitCode).toBe(EXIT_CODES.OK)
      expect(readFileSync(argvLog, 'utf8').trim().split('\n')).toEqual([
        'secret',
        'put',
        'TOP_LEVEL_SECRET',
        '--config',
        'wrangler.jsonc',
      ])
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 15_000)

  it('env set --env production --remote blocks without --yes (CONFIRMATION_REQUIRED) and succeeds with --yes', async () => {
    const appDir = await initSampleApp()
    const binDir = makeTempDir('aisaas-v0211-prod-wrangler-')
    const calledFlag = join(binDir, 'called.txt')
    const stdinLog = join(binDir, 'prod-stdin.log')
    const argvLog = join(binDir, 'prod-argv.log')
    const mockWrangler = join(binDir, 'wrangler-prod.sh')

    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
touch "${calledFlag}"
printf '%s\\n' "$@" > "${argvLog}"
cat > "${stdinLog}"
echo "Uploaded production secret"
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const prodSecret = 'pdl_live_super_secret_prod_42'
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler

      // Without --yes -> blocked with CONFIRMATION_REQUIRED / AWAITING_AUTH and wrangler is NOT called
      const blocked = await runCli(['project', 'env', 'set',
        '--env',
        'production',
        '--key',
        'PADDLE_API_KEY',
        '--value',
        prodSecret,
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(blocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(blocked.stdout).not.toContain(prodSecret)
      expect(blocked.stderr).not.toContain(prodSecret)
      expect(existsSync(calledFlag)).toBe(false)
      const blockedEnv = JSON.parse(blocked.stdout) as {
        ok: boolean
        status: string
        error: { code: string; category: string }
      }
      expect(blockedEnv.ok).toBe(false)
      expect(blockedEnv.status).toBe('blocked')
      expect(blockedEnv.error.code).toBe('CONFIRMATION_REQUIRED')

      // With --yes -> pushes cleanly via stdin
      const allowed = await runCli(['project', 'env', 'set',
        '--env',
        'production',
        '--key',
        'PADDLE_API_KEY',
        '--value',
        prodSecret,
        '--remote',
        '--yes',
        '--dir',
        appDir,
        '--json',
      ])
      expect(allowed.exitCode).toBe(EXIT_CODES.OK)
      expect(allowed.stdout).not.toContain(prodSecret)
      expect(allowed.stderr).not.toContain(prodSecret)
      expect(existsSync(calledFlag)).toBe(true)
      expect(readFileSync(argvLog, 'utf8').trim().split('\n')).toEqual([
        'secret',
        'put',
        'PADDLE_API_KEY',
        '--config',
        'wrangler.jsonc',
        '--env',
        'production',
      ])
      expect(readFileSync(stdinLog, 'utf8')).toBe(`${prodSecret}\n`)
      expect(JSON.parse(allowed.stdout).data).toMatchObject({
        env: 'production',
        key: 'PADDLE_API_KEY',
        remote_pushed: true,
        masked: '***',
        value_length: prodSecret.length,
      })
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  })

  it('env secrets --env sandbox --remote parses wrangler secret list --format json and returns key names only alongside local keys', async () => {
    expect(
      parseWranglerSecretListOutput(
        'Warning: minor notice\n[{"name":"PADDLE_API_KEY","type":"secret_text"},{"name":"GOOGLE_CLIENT_ID","type":"secret_text"}]',
      ),
    ).toEqual(['GOOGLE_CLIENT_ID', 'PADDLE_API_KEY'])

    const appDir = await initSampleApp()
    writeFileSync(join(appDir, '.env.sandbox'), 'LOCAL_ONLY_SECRET=do-not-expose-me\n', {
      encoding: 'utf8',
      mode: 0o600,
    })

    const binDir = makeTempDir('aisaas-v0211-list-wrangler-')
    const argvLog = join(binDir, 'list-argv.log')
    const mockWrangler = join(binDir, 'wrangler-secret-list.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${argvLog}"
cat <<'JSON'
[
  {"name": "PADDLE_API_KEY", "type": "secret_text"},
  {"name": "GOOGLE_CLIENT_SECRET", "type": "secret_text"},
  {"name": "GOOGLE_CLIENT_ID", "type": "secret_text"}
]
JSON
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler

      // --remote without --env fails with INVALID_ARGS
      const missingEnv = await runCli(['project', 'env', 'secrets', '--remote', '--dir', appDir, '--json'])
      expect(missingEnv.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(missingEnv.stdout).error.code).toBe('REMOTE_REQUIRES_TARGET_ENV')

      // --env sandbox --remote merges local + remote secret key names only
      const res = await runCli(['project', 'env', 'secrets',
        '--env',
        'sandbox',
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(res.stdout).not.toContain('do-not-expose-me')
      expect(res.stdout).not.toContain('secret_text')

      const data = JSON.parse(res.stdout).data as {
        env: string
        values_masked: boolean
        remote_secrets_checked: boolean
        remote_secret_names: string[]
        keys: string[]
        sources: Array<{ source: string; env: string; keys: string[] }>
      }
      expect(data.env).toBe('sandbox')
      expect(data.values_masked).toBe(true)
      expect(data.remote_secrets_checked).toBe(true)
      expect(data.remote_secret_names).toEqual([
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'PADDLE_API_KEY',
      ])
      expect(data.keys).toEqual([
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'LOCAL_ONLY_SECRET',
        'PADDLE_API_KEY',
      ])
      expect(data.sources.some((s) => s.source === 'cloudflare:worker:sandbox:secrets')).toBe(true)
      expect(readFileSync(argvLog, 'utf8').trim().split('\n')).toEqual([
        'secret',
        'list',
        '--format',
        'json',
        '--config',
        'wrangler.jsonc',
        '--env',
        'sandbox',
      ])
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  })

  it('env check --env sandbox --remote-secrets queries remote secret names and detects Google OAuth / Paddle keys while default remains offline', async () => {
    const appDir = await initSampleApp()
    const binDir = makeTempDir('aisaas-v0211-check-wrangler-')
    const calledFlag = join(binDir, 'check-called.txt')
    const mockWrangler = join(binDir, 'wrangler-check-secrets.sh')

    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
touch "${calledFlag}"
echo '[{"name":"AISAAS_DASHBOARD_TOKEN","type":"secret_text"},{"name":"GOOGLE_CLIENT_ID","type":"secret_text"},{"name":"GOOGLE_CLIENT_SECRET","type":"secret_text"},{"name":"PADDLE_API_KEY","type":"secret_text"}]'
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler

      // 1. Default offline check does NOT call wrangler
      const offlineRes = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(offlineRes.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(calledFlag)).toBe(false)
      const offlineCreds = JSON.parse(offlineRes.stdout).data.credentials_readiness as {
        remote_secrets_checked: boolean
        paddle_keys_found: string[]
        google_oauth_keys_found: string[]
      }
      expect(offlineCreds.remote_secrets_checked).toBe(false)
      expect(offlineCreds.paddle_keys_found).toEqual([])
      expect(offlineCreds.google_oauth_keys_found).toEqual([])

      // 2. With --remote-secrets, queries wrangler secret list --format json and detects keys
      const remoteRes = await runCli(['project', 'env', 'check',
        '--env',
        'sandbox',
        '--remote-secrets',
        '--dir',
        appDir,
        '--json',
      ])
      expect(remoteRes.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(calledFlag)).toBe(true)
      const remoteCreds = JSON.parse(remoteRes.stdout).data.credentials_readiness as {
        remote_secrets_checked: boolean
        remote_secret_names: string[]
        paddle_keys_found: string[]
        google_oauth_keys_found: string[]
        checked_sources: string[]
        note?: string
      }
      expect(remoteCreds.remote_secrets_checked).toBe(true)
      expect(remoteCreds.remote_secret_names).toEqual([
        'AISAAS_DASHBOARD_TOKEN',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'PADDLE_API_KEY',
      ])
      expect(remoteCreds.paddle_keys_found).toEqual(['PADDLE_API_KEY'])
      expect(remoteCreds.google_oauth_keys_found).toEqual([
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
      ])
      expect(remoteCreds.checked_sources).toContain('wrangler:remote-secrets:sandbox')
      expect(remoteCreds.note).toBeUndefined()
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  })

  it('reports WRANGLER_NOT_INSTALLED cleanly when wrangler is unavailable for remote secret operations', async () => {
    const appDir = await initSampleApp()
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevPath = process.env.PATH
    delete process.env.AISAAS_WRANGLER_BIN
    process.env.PATH = ''
    try {
      const setRes = await runCli(['project', 'env', 'set',
        '--env',
        'sandbox',
        '--key',
        'GOOGLE_CLIENT_SECRET',
        '--value',
        'secret-value',
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(setRes.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      expect(setRes.stdout).not.toContain('secret-value')
      expect(JSON.parse(setRes.stdout).error.code).toBe('WRANGLER_NOT_INSTALLED')

      const listRes = await runCli(['project', 'env', 'secrets',
        '--env',
        'sandbox',
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(listRes.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      expect(JSON.parse(listRes.stdout).error.code).toBe('WRANGLER_NOT_INSTALLED')

      const checkRes = await runCli(['project', 'env', 'check',
        '--env',
        'sandbox',
        '--remote-secrets',
        '--dir',
        appDir,
        '--json',
      ])
      expect(checkRes.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      expect(JSON.parse(checkRes.stdout).error.code).toBe('WRANGLER_NOT_INSTALLED')
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  })

  it('TK-98ed2fa45c40: env set --env local writes lossless .env values for quotes/#, supports --stdin alias, and rejects unrepresentable values cleanly', async () => {
    const appDir = await initSampleApp()
    const envFile = join(appDir, '.env.local')

    const readViaNodeEnvFile = (key: string): string => {
      const raw = execFileSync(
        process.execPath,
        [
          `--env-file=${envFile}`,
          '-e',
          `process.stdout.write(JSON.stringify(process.env[${JSON.stringify(key)}]))`,
        ],
        {
          cwd: appDir,
          encoding: 'utf8',
          env: { PATH: process.env.PATH ?? '' },
        },
      )
      return JSON.parse(raw) as string
    }

    // Schema exposes --stdin alias on env.set
    const { registry } = createCliRuntime({ cwd: appDir })
    const setSpec = registry.getById('project.env.set')?.spec
    const setProps = setSpec?.inputSchema?.properties as Record<string, { type?: string }> | undefined
    expect(setProps?.stdin?.type).toBe('boolean')

    // 1. Exact failing reproduction: demo"hash#sign (length 14)
    const doubleQuoteHash = 'demo"hash#sign'
    expect(doubleQuoteHash.length).toBe(14)
    const res1 = await runCli(['project', 'env', 'set',
      '--env',
      'local',
      '--key',
      'QA_DUMMY_TOKEN',
      '--value',
      doubleQuoteHash,
      '--dir',
      appDir,
      '--json',
    ])
    expect(res1.exitCode).toBe(EXIT_CODES.OK)
    expect(res1.stdout).not.toContain(doubleQuoteHash)
    expect(res1.stderr).not.toContain(doubleQuoteHash)
    expect(JSON.parse(res1.stdout).data.value_length).toBe(14)

    const parsed1 = parseEnv(readFileSync(envFile, 'utf8'))
    expect(parsed1.QA_DUMMY_TOKEN).toBe(doubleQuoteHash)
    expect(parsed1.QA_DUMMY_TOKEN?.length).toBe(14)
    const nodeRead1 = readViaNodeEnvFile('QA_DUMMY_TOKEN')
    expect(nodeRead1).toBe(doubleQuoteHash)
    expect(nodeRead1.length).toBe(14)

    // 2. Single quote + #, double quote + single quote + #, and single quote + literal \n + #
    const roundTripCases: Array<{ key: string; value: string }> = [
      { key: 'SINGLE_HASH_TOKEN', value: "demo'hash#sign" },
      { key: 'BOTH_QUOTES_HASH_TOKEN', value: `demo'"hash#sign` },
      { key: 'SINGLE_BACKSLASH_N_TOKEN', value: "demo'\\nhash#sign" },
      { key: 'SPACES_DOLLAR_TOKEN', value: '  lead $VAR # trail  ' },
    ]

    for (const tc of roundTripCases) {
      const res = await runCli(['project', 'env', 'set',
        '--env',
        'local',
        '--key',
        tc.key,
        '--value',
        tc.value,
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(res.stdout).not.toContain(tc.value)
      expect(res.stderr).not.toContain(tc.value)

      const parsed = parseEnv(readFileSync(envFile, 'utf8'))
      expect(parsed[tc.key]).toBe(tc.value)
      expect(readViaNodeEnvFile(tc.key)).toBe(tc.value)
    }

    // 3. --stdin alias works identically to --value-stdin and rejects conflict with --value
    const stdinValue = 'stdin"hash#alias-value'
    setEnvStdinForTesting(Readable.from([`${stdinValue}\n`]))
    const stdinAliasRes = await runCli(['project', 'env', 'set',
      '--env',
      'local',
      '--key',
      'STDIN_ALIAS_TOKEN',
      '--stdin',
      '--dir',
      appDir,
      '--json',
    ])
    expect(stdinAliasRes.exitCode).toBe(EXIT_CODES.OK)
    expect(stdinAliasRes.stdout).not.toContain(stdinValue)
    expect(stdinAliasRes.stderr).not.toContain(stdinValue)
    expect(parseEnv(readFileSync(envFile, 'utf8')).STDIN_ALIAS_TOKEN).toBe(stdinValue)
    expect(readViaNodeEnvFile('STDIN_ALIAS_TOKEN')).toBe(stdinValue)

    const conflictRes = await runCli(['project', 'env', 'set',
      '--env',
      'local',
      '--key',
      'STDIN_ALIAS_TOKEN',
      '--value',
      'should-conflict',
      '--stdin',
      '--dir',
      appDir,
      '--json',
    ])
    expect(conflictRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(conflictRes.stdout).error.code).toBe('CONFLICTING_SECRET_INPUT')

    // 4. Unrepresentable values (all three quote types simultaneously, newline, NUL, CR) are rejected cleanly
    const beforeFileContent = readFileSync(envFile, 'utf8')
    const unrepresentableValues = [
      `demo'"\`hash#sign`,
      'line1\nline2',
      'bad\rcarriage',
      'bad\u0000nul',
    ]

    for (const badVal of unrepresentableValues) {
      const badRes = await runCli(['project', 'env', 'set',
        '--env',
        'local',
        '--key',
        'UNREPRESENTABLE_TOKEN',
        '--value',
        badVal,
        '--dir',
        appDir,
        '--json',
      ])
      expect(badRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(badRes.stdout).not.toContain(badVal)
      expect(badRes.stderr).not.toContain(badVal)
      expect(JSON.parse(badRes.stdout).error.code).toBe('ENV_VALUE_UNREPRESENTABLE')
    }

    // Dry-run also rejects unrepresentable values before writing
    const badDry = await runCli(['project', 'env', 'set',
      '--env',
      'local',
      '--key',
      'UNREPRESENTABLE_TOKEN',
      '--value',
      `demo'"\`hash#sign`,
      '--dry-run',
      '--dir',
      appDir,
      '--json',
    ])
    expect(badDry.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badDry.stdout).error.code).toBe('ENV_VALUE_UNREPRESENTABLE')

    // Existing .env.local remains completely untouched after failed attempts
    expect(readFileSync(envFile, 'utf8')).toBe(beforeFileContent)
  }, 15_000)

  it('TK-b2ad7dd7af9d: env secrets discloses remote_secrets_checked=false and notice on sandbox/production without --remote, and remote_secrets_checked=true with --remote', async () => {
    const appDir = await initSampleApp()

    // Schema exposes remote_secrets_checked in env.secrets outputSchema
    const { registry } = createCliRuntime({ cwd: appDir })
    const secretsSpec = registry.getById('project.env.secrets')?.spec
    const outProps = secretsSpec?.outputSchema?.properties as Record<string, { type?: string }> | undefined
    expect(outProps?.remote_secrets_checked?.type).toBe('boolean')

    // 1. sandbox without --remote -> count=0, remote_secrets_checked=false, explicit notice
    const sbLocalOnly = await runCli(['project', 'env', 'secrets',
      '--env',
      'sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(sbLocalOnly.exitCode).toBe(EXIT_CODES.OK)
    const sbEnv = JSON.parse(sbLocalOnly.stdout) as {
      notices: string[]
      data: {
        env: string
        count: number
        keys: string[]
        remote_secrets_checked: boolean
      }
    }
    expect(sbEnv.data.env).toBe('sandbox')
    expect(sbEnv.data.count).toBe(0)
    expect(sbEnv.data.keys).toEqual([])
    expect(sbEnv.data.remote_secrets_checked).toBe(false)
    expect(sbEnv.notices).toContain(
      'Remote Cloudflare Worker secrets were not queried for env "sandbox"; pass --remote to list remote secret key names.',
    )

    // 2. production without --remote -> remote_secrets_checked=false, explicit notice for production
    const prodLocalOnly = await runCli(['project', 'env', 'secrets',
      '--env',
      'production',
      '--dir',
      appDir,
      '--json',
    ])
    expect(prodLocalOnly.exitCode).toBe(EXIT_CODES.OK)
    const prodEnv = JSON.parse(prodLocalOnly.stdout) as {
      notices: string[]
      data: { env: string; remote_secrets_checked: boolean }
    }
    expect(prodEnv.data.env).toBe('production')
    expect(prodEnv.data.remote_secrets_checked).toBe(false)
    expect(prodEnv.notices).toContain(
      'Remote Cloudflare Worker secrets were not queried for env "production"; pass --remote to list remote secret key names.',
    )

    // 3. local without --remote -> does NOT emit the remote Worker notice
    const localOnly = await runCli(['project', 'env', 'secrets', '--env', 'local', '--dir', appDir, '--json'])
    expect(localOnly.exitCode).toBe(EXIT_CODES.OK)
    const localEnv = JSON.parse(localOnly.stdout) as {
      notices: string[]
      data: { env: string; remote_secrets_checked: boolean }
    }
    expect(localEnv.data.remote_secrets_checked).toBe(false)
    expect(localEnv.notices.some((n) => n.includes('Remote Cloudflare Worker secrets were not queried'))).toBe(
      false,
    )

    // 4. sandbox WITH --remote -> remote_secrets_checked=true, returns remote secret names, no "not queried" notice
    const binDir = makeTempDir('aisaas-v0211-tk-b2ad-')
    const mockWrangler = join(binDir, 'wrangler-secret-list.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
echo '[{"name":"GOOGLE_CLIENT_ID","type":"secret_text"},{"name":"GOOGLE_CLIENT_SECRET","type":"secret_text"}]'
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler
      const sbRemote = await runCli(['project', 'env', 'secrets',
        '--env',
        'sandbox',
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(sbRemote.exitCode).toBe(EXIT_CODES.OK)
      const sbRemoteEnv = JSON.parse(sbRemote.stdout) as {
        notices: string[]
        data: {
          count: number
          keys: string[]
          remote_secrets_checked: boolean
          remote_secret_names: string[]
        }
      }
      expect(sbRemoteEnv.data.remote_secrets_checked).toBe(true)
      expect(sbRemoteEnv.data.count).toBe(2)
      expect(sbRemoteEnv.data.keys).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])
      expect(sbRemoteEnv.data.remote_secret_names).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])
      expect(
        sbRemoteEnv.notices.some((n) => n.includes('Remote Cloudflare Worker secrets were not queried')),
      ).toBe(false)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  })
})
