import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  isCloudflareAuthFailure,
  isNetworkTransientCloudflareD1Error,
  isTransientCloudflareD1Error,
  runWranglerWithAuthFallback,
  runWranglerWithTransientRetry,
  type RunWranglerResult,
} from '../core/wrangler.js'
import { runCli } from '../index.js'
import { executeWranglerD1MigrateRemote, isTransientRemoteD1QueryError } from '../services/project/db.js'
import { checkPortfolioCollisions, type FetchLike } from '../services/discover/index.js'
import {
  evaluateVisualLayoutSnapshot,
  runMcpComplianceProbe,
  runPlaywrightWalkthrough,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createSamplePng(filePath: string, width: number, height: number): Promise<void> {
  mkdirSync(join(filePath, '..'), { recursive: true })
  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 4, g: 120, b: 87, alpha: 1 },
    },
  })
    .png()
    .toFile(filePath)
}

function makeWranglerResult(overrides: Partial<RunWranglerResult> = {}): RunWranglerResult {
  return {
    cmd: 'wrangler',
    args: ['d1', 'migrations', 'apply', 'DB', '--remote', '-y'],
    command: ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote', '-y'],
    status: 0,
    signal: null,
    stdout: '',
    stderr: '',
    retriedWithoutApiToken: false,
    ...overrides,
  }
}

function makeMockMcpFetch(card: Record<string, unknown>, serverInfoName: string): typeof fetch {
  return (async (input, init) => {
    const url = String(input)
    if (url.endsWith('/.well-known/mcp/server-card.json')) {
      return Response.json(card, { status: 200 })
    }
    if (url.endsWith('/.well-known/glama.json')) {
      return new Response('not found', { status: 404 })
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { id?: unknown; method?: string }
    if (body.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-03-26',
          serverInfo: { name: serverInfoName, version: '1.0.0' },
        },
      })
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (body.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping_tool' }] } })
    }
    if (body.method === 'prompts/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { prompts: [] } })
    }
    if (body.method === 'resources/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { resources: [] } })
    }
    if (body.method === 'resources/templates/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { resourceTemplates: [] } })
    }
    if (body.method === 'ping') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: {} })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.4.4 CLI ops & QA review hardening', () => {
  describe('1. [P1-1 + P2-4] project assets optimize OG cleanup, HTML rewrite, and favicon safety', () => {
    it('updates index.html and web/index.html from /og-image.svg to /og-image.png after removing project init scaffold og-image.svg', async () => {
      const root = makeTempDir('aisaas-v044-og-rewrite-')
      const appDir = join(root, 'fresh-og-app')

      const initRes = await runCli(
        ['project', 'init', 'Fresh OG App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(join(appDir, 'public', 'og-image.svg'))).toBe(true)
      expect(readFileSync(join(appDir, 'index.html'), 'utf8')).toContain('/og-image.svg')

      // Also place a secondary web/index.html referencing /og-image.svg
      mkdirSync(join(appDir, 'web'), { recursive: true })
      writeFileSync(
        join(appDir, 'web', 'index.html'),
        '<meta property="og:image" content="/og-image.svg" /><meta name="twitter:image" content="https://example.com/og-image.svg?v=1" />',
        'utf8',
      )

      const ogSrc = join(root, 'bespoke-og.png')
      await createSamplePng(ogSrc, 1400, 800)

      const optRes = await runCli(
        [
          'project',
          'assets',
          'optimize',
          '--dir',
          appDir,
          '--og',
          ogSrc,
          '--no-webp',
          '--no-favicons',
          '--json',
        ],
        { cwd: root },
      )
      expect(optRes.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(optRes.stdout) as {
        notices: string[]
        data: {
          cleaned_placeholders: string[]
          updated_html_files: string[]
          summary: { updated_html_count: number }
        }
      }

      expect(existsSync(join(appDir, 'public', 'og-image.png'))).toBe(true)
      expect(existsSync(join(appDir, 'public', 'og-image.svg'))).toBe(false)
      expect(parsed.data.cleaned_placeholders).toContain('public/og-image.svg')
      expect(parsed.data.updated_html_files).toEqual(
        expect.arrayContaining(['index.html', 'web/index.html']),
      )
      expect(parsed.data.summary.updated_html_count).toBe(2)
      expect(parsed.notices.some((n) => n.includes('/og-image.svg -> /og-image.png'))).toBe(true)

      const updatedRootHtml = readFileSync(join(appDir, 'index.html'), 'utf8')
      expect(updatedRootHtml).not.toContain('/og-image.svg')
      expect(updatedRootHtml).toContain('/og-image.png')

      const updatedWebHtml = readFileSync(join(appDir, 'web', 'index.html'), 'utf8')
      expect(updatedWebHtml).toContain('content="/og-image.png"')
      expect(updatedWebHtml).toContain('content="https://example.com/og-image.png?v=1"')
    })

    it('does NOT delete public/og-image.svg when --og-out points outside the project public dir or when og-image.svg is a custom rich SVG', async () => {
      const root = makeTempDir('aisaas-v044-og-scope-')
      const appDir = join(root, 'scoped-app')
      const publicDir = join(appDir, 'public')
      mkdirSync(publicDir, { recursive: true })

      // Case A: --og-out outside project public dir must not clean project placeholders
      writeFileSync(join(publicDir, 'og-image.svg'), '<svg><text>placeholder</text></svg>', 'utf8')
      writeFileSync(join(publicDir, 'preview-placeholder.svg'), '<svg><text>legacy</text></svg>', 'utf8')
      writeFileSync(
        join(appDir, 'index.html'),
        '<meta property="og:image" content="https://example.com/og-image.svg" />',
        'utf8',
      )

      const ogSrc = join(root, 'src-og.png')
      await createSamplePng(ogSrc, 1200, 630)
      const externalOut = join(root, 'external-out', 'og-image.png')

      const extRes = await runCli(
        [
          'project',
          'assets',
          'optimize',
          '--dir',
          appDir,
          '--og',
          ogSrc,
          '--og-out',
          externalOut,
          '--no-webp',
          '--no-favicons',
          '--json',
        ],
        { cwd: root },
      )
      expect(extRes.exitCode).toBe(EXIT_CODES.OK)
      const extData = JSON.parse(extRes.stdout).data as {
        cleaned_placeholders: string[]
        updated_html_files: string[]
      }
      expect(existsSync(externalOut)).toBe(true)
      expect(existsSync(join(publicDir, 'og-image.svg'))).toBe(true)
      expect(existsSync(join(publicDir, 'preview-placeholder.svg'))).toBe(true)
      expect(extData.cleaned_placeholders).toEqual([])
      expect(extData.updated_html_files).toEqual([])
      expect(readFileSync(join(appDir, 'index.html'), 'utf8')).toContain('/og-image.svg')

      // Case B: custom rich SVG in public/og-image.svg must NOT be deleted even when writing public/og-image.png
      const richSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">',
        '  <defs><linearGradient id="bg"><stop offset="0%" stop-color="#047857"/><stop offset="100%" stop-color="#0f172a"/></linearGradient></defs>',
        '  <rect width="1200" height="630" fill="url(#bg)"/>',
        '  <path d="M120 400 C 260 120, 540 120, 680 400 Z" fill="#34d399"/>',
        '</svg>',
      ].join('\n')
      writeFileSync(join(publicDir, 'og-image.svg'), richSvg, 'utf8')

      const richRes = await runCli(
        [
          'project',
          'assets',
          'optimize',
          '--dir',
          appDir,
          '--og',
          ogSrc,
          '--no-webp',
          '--no-favicons',
          '--json',
        ],
        { cwd: root },
      )
      expect(richRes.exitCode).toBe(EXIT_CODES.OK)
      const richData = JSON.parse(richRes.stdout).data as {
        cleaned_placeholders: string[]
        updated_html_files: string[]
      }
      expect(existsSync(join(publicDir, 'og-image.png'))).toBe(true)
      expect(existsSync(join(publicDir, 'og-image.svg'))).toBe(true)
      expect(readFileSync(join(publicDir, 'og-image.svg'), 'utf8')).toBe(richSvg)
      expect(richData.cleaned_placeholders).not.toContain('public/og-image.svg')
      expect(richData.updated_html_files).toEqual([])
    })

    it('protects symlinked --favicon from self-copy truncation and emits notice for raster --favicon when index.html only links /favicon.svg', async () => {
      const root = makeTempDir('aisaas-v044-favicon-')
      const appDir = join(root, 'fav-app')
      const publicDir = join(appDir, 'public')
      const srcDir = join(appDir, 'assets-src')
      mkdirSync(publicDir, { recursive: true })
      mkdirSync(srcDir, { recursive: true })

      const svgContent =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#047857"/></svg>'
      const realFavicon = join(publicDir, 'favicon.svg')
      writeFileSync(realFavicon, svgContent, 'utf8')
      const symlinkFavicon = join(srcDir, 'linked-favicon.svg')
      symlinkSync(realFavicon, symlinkFavicon)

      const symRes = await runCli(
        [
          'project',
          'assets',
          'optimize',
          '--dir',
          appDir,
          '--favicon',
          symlinkFavicon,
          '--no-webp',
          '--no-og',
          '--json',
        ],
        { cwd: root },
      )
      expect(symRes.exitCode).toBe(EXIT_CODES.OK)
      const symData = JSON.parse(symRes.stdout).data as { favicon_svg: unknown }
      expect(symData.favicon_svg).toBeNull()
      // File must remain intact (not truncated to 0 bytes by self-copy)
      expect(readFileSync(realFavicon, 'utf8')).toBe(svgContent)

      // Raster --favicon when index.html only references /favicon.svg emits a clear notice
      writeFileSync(
        join(appDir, 'index.html'),
        '<!doctype html><html><head><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head><body></body></html>',
        'utf8',
      )
      const rasterIcon = join(srcDir, 'brand-icon.png')
      await createSamplePng(rasterIcon, 512, 512)

      const rasterRes = await runCli(
        [
          'project',
          'assets',
          'optimize',
          '--dir',
          appDir,
          '--favicon',
          rasterIcon,
          '--no-webp',
          '--no-og',
          '--json',
        ],
        { cwd: root },
      )
      expect(rasterRes.exitCode).toBe(EXIT_CODES.OK)
      const rasterParsed = JSON.parse(rasterRes.stdout) as { notices: string[] }
      expect(
        rasterParsed.notices.some(
          (n) => n.includes('/favicon.svg') && n.includes('favicon-32x32.png'),
        ),
      ).toBe(true)
    })
  })

  describe('2. [P1-3] Wrangler auth vs transient classification, signal fast-fail, and idempotent d1 create', () => {
    it('triggers OAuth fallback on pure [code: 7403] and rejects non-HTTP bare 502/503/504 numbers & Invalid access token from transient retry', () => {
      // Pure 7403 is recognized as a Cloudflare auth failure for OAuth fallback
      expect(isCloudflareAuthFailure('A request to the Cloudflare API failed [code: 7403]')).toBe(true)
      expect(isCloudflareAuthFailure('D1 API error code: 7403')).toBe(true)

      const appDir = makeTempDir('aisaas-v044-cf-7403-')
      const homeDir = makeTempDir('aisaas-v044-cf-home-')
      const oauthDir = join(homeDir, '.config', '.wrangler', 'config')
      mkdirSync(oauthDir, { recursive: true })
      writeFileSync(join(oauthDir, 'default.toml'), 'oauth_token = "mock-oauth"\n', 'utf8')

      const binDir = makeTempDir('aisaas-v044-cf-bin-')
      const mockWrangler = join(binDir, 'wrangler-7403.sh')
      writeFileSync(
        mockWrangler,
        `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "A request to the Cloudflare API failed [code: 7403]" >&2
  exit 1
fi
echo "[]"
exit 0
`,
        'utf8',
      )
      chmodSync(mockWrangler, 0o755)

      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler
        const res = runWranglerWithAuthFallback(['d1', 'list', '--json'], {
          cwd: appDir,
          homeDir,
          env: { ...process.env, CLOUDFLARE_API_TOKEN: 'stale-token' },
        })
        expect(res.status).toBe(0)
        expect(res.signal).toBeNull()
        expect(res.retriedWithoutApiToken).toBe(true)
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }

      // Tightened HTTP 502/503/504 detection
      expect(isTransientCloudflareD1Error('502 Bad Gateway')).toBe(true)
      expect(isTransientCloudflareD1Error('503 Service Unavailable')).toBe(true)
      expect(isTransientCloudflareD1Error('504 Gateway Timeout')).toBe(true)
      expect(isTransientCloudflareD1Error('HTTP/1.1 503')).toBe(true)
      expect(isTransientCloudflareD1Error('HTTP 502')).toBe(true)
      expect(isTransientCloudflareD1Error('status code: 504')).toBe(true)

      expect(isTransientCloudflareD1Error('Invalid access token')).toBe(false)
      expect(isTransientCloudflareD1Error('failed on port 502')).toBe(false)
      expect(isTransientCloudflareD1Error('syntax check failed at line 504')).toBe(false)
      expect(isTransientCloudflareD1Error('row 503 missing')).toBe(false)
      expect(isTransientCloudflareD1Error('504 rows returned')).toBe(false)

      // Network-only vs auth-propagation split
      expect(isNetworkTransientCloudflareD1Error('[code: 7403]')).toBe(false)
      expect(isNetworkTransientCloudflareD1Error('[code: 9109]')).toBe(false)
      expect(isNetworkTransientCloudflareD1Error('503 Service Unavailable')).toBe(true)
      expect(isNetworkTransientCloudflareD1Error('connect ETIMEDOUT')).toBe(true)

      // db.ts remote query transient helper also rejects non-HTTP bare 502/503/504
      expect(isTransientRemoteD1QueryError('listening on port 502')).toBe(false)
      expect(isTransientRemoteD1QueryError('line 504 failed')).toBe(false)
      expect(isTransientRemoteD1QueryError('HTTP 502')).toBe(true)
      expect(isTransientRemoteD1QueryError('504 Gateway Timeout')).toBe(true)
    })

    it('fails immediately without retrying when wrangler is terminated by a signal (SIGINT/SIGTERM/SIGKILL)', async () => {
      const sleeps: number[] = []
      let calls = 0
      const out = await runWranglerWithTransientRetry(
        ['d1', 'list', '--json'],
        { cwd: '/tmp' },
        {
          sleep: async (ms) => {
            sleeps.push(ms)
          },
        },
        () => {
          calls += 1
          return makeWranglerResult({
            status: null,
            signal: 'SIGTERM',
            stderr: '503 Service Unavailable [code: 7403]',
          })
        },
      )
      expect(calls).toBe(1)
      expect(out.attempts).toBe(1)
      expect(out.retriedTransient).toBe(false)
      expect(out.res.signal).toBe('SIGTERM')
      expect(sleeps).toEqual([])
    })

    it('sets retryable=false on executeWranglerD1MigrateRemote when 7403/9109 retries are exhausted, and retryable=true for exhausted 503/ETIMEDOUT', async () => {
      const target = {
        hasWranglerConfig: true,
        configPath: '/tmp/wrangler.jsonc',
        hasEnvBlock: true,
        hasD1Binding: true,
        binding: 'DB',
        databaseName: 'demo-sandbox',
        databaseId: '11111111-2222-4333-8444-555555555555',
        migrationsDir: 'database/migrations',
        allDatabases: [],
      }

      let calls7403 = 0
      await expect(
        executeWranglerD1MigrateRemote('/tmp', 'sandbox', target, false, {
          sleep: async () => {},
          runner: () => {
            calls7403 += 1
            return makeWranglerResult({
              status: 1,
              stderr: 'A request to the Cloudflare API failed [code: 7403]',
            })
          },
        }),
      ).rejects.toMatchObject({
        code: 'WRANGLER_D1_MIGRATE_FAILED',
        retryable: false,
      })
      expect(calls7403).toBe(3)

      let calls9109 = 0
      await expect(
        executeWranglerD1MigrateRemote('/tmp', 'sandbox', target, false, {
          sleep: async () => {},
          runner: () => {
            calls9109 += 1
            return makeWranglerResult({
              status: 1,
              stderr: 'Unable to authenticate request [code: 9109]',
            })
          },
        }),
      ).rejects.toMatchObject({
        code: 'WRANGLER_D1_MIGRATE_FAILED',
        retryable: false,
      })
      expect(calls9109).toBe(3)

      let calls503 = 0
      await expect(
        executeWranglerD1MigrateRemote('/tmp', 'sandbox', target, false, {
          sleep: async () => {},
          runner: () => {
            calls503 += 1
            return makeWranglerResult({
              status: 1,
              stderr: '503 Service Unavailable',
            })
          },
        }),
      ).rejects.toMatchObject({
        code: 'WRANGLER_D1_MIGRATE_FAILED',
        retryable: true,
      })
      expect(calls503).toBe(3)
    })

    it('project env provision claims already-created D1 UUID via d1 list on transient 502 or [code: 7502] already-exists failure', async () => {
      const cases = [
        { name: 'transient-502', errLine: '502 Bad Gateway' },
        { name: 'code-7502', errLine: 'A database with that name already exists [code: 7502]' },
      ]

      for (const tc of cases) {
        const appDir = makeTempDir(`aisaas-v044-d1-claim-${tc.name}-`)
        const binDir = makeTempDir(`aisaas-v044-d1-bin-${tc.name}-`)
        writeFileSync(
          join(appDir, 'wrangler.jsonc'),
          JSON.stringify(
            {
              name: 'claim-demo',
              env: {
                sandbox: {
                  name: 'claim-demo-sandbox',
                  d1_databases: [
                    {
                      binding: 'DB',
                      database_name: 'claim-demo-sandbox-db',
                      database_id: 'REPLACE_WITH_D1_ID',
                    },
                  ],
                },
              },
            },
            null,
            2,
          ),
          'utf8',
        )

        const listCountFile = join(binDir, 'list-count.txt')
        const createCountFile = join(binDir, 'create-count.txt')
        const mockWrangler = join(binDir, 'wrangler-claim.sh')
        writeFileSync(
          mockWrangler,
          `#!/usr/bin/env bash
if [ "$1" = "d1" ] && [ "$2" = "list" ]; then
  COUNT=0
  if [ -f "${listCountFile}" ]; then COUNT=$(cat "${listCountFile}"); fi
  COUNT=$((COUNT + 1))
  echo "$COUNT" > "${listCountFile}"
  if [ "$COUNT" -eq 1 ]; then
    echo "[]"
    exit 0
  fi
  echo '[{"uuid":"12345678-1234-4123-8123-123456789abc","name":"claim-demo-sandbox-db"}]'
  exit 0
fi
if [ "$1" = "d1" ] && [ "$2" = "create" ]; then
  CCOUNT=0
  if [ -f "${createCountFile}" ]; then CCOUNT=$(cat "${createCountFile}"); fi
  CCOUNT=$((CCOUNT + 1))
  echo "$CCOUNT" > "${createCountFile}"
  echo "${tc.errLine}" >&2
  exit 1
fi
echo "unexpected args: $*" >&2
exit 1
`,
          'utf8',
        )
        chmodSync(mockWrangler, 0o755)

        const prevBin = process.env.AISAAS_WRANGLER_BIN
        try {
          process.env.AISAAS_WRANGLER_BIN = mockWrangler
          const res = await runCli(
            ['project', 'env', 'provision', '--env', 'sandbox', '--dir', appDir, '--json'],
            { cwd: appDir },
          )
          expect(res.exitCode).toBe(EXIT_CODES.OK)
          // Must have queried d1 list twice (initial + claim) and only called d1 create ONCE (no duplicate create!)
          expect(readFileSync(listCountFile, 'utf8').trim()).toBe('2')
          expect(readFileSync(createCountFile, 'utf8').trim()).toBe('1')

          const parsed = JSON.parse(res.stdout) as {
            notices: string[]
            data: { d1_reused: Array<{ database_id: string }> }
          }
          expect(parsed.data.d1_reused[0]?.database_id).toBe(
            '12345678-1234-4123-8123-123456789abc',
          )
          expect(parsed.notices.some((n) => n.includes('Claimed existing Cloudflare D1'))).toBe(
            true,
          )
          expect(readFileSync(join(appDir, 'wrangler.jsonc'), 'utf8')).toContain(
            '12345678-1234-4123-8123-123456789abc',
          )
        } finally {
          if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
          else process.env.AISAAS_WRANGLER_BIN = prevBin
        }
      }
    }, 15_000)
  })

  describe('3. [P1-5] discover checkPortfolioCollisions word-boundary, single-concept project, and 2-char domain terms', () => {
    it('eliminates TLD/substring false positives, catches single-concept project collisions, and preserves 2-char domain terms like qr', async () => {
      const prevUrl = process.env.AISAAS_CONSOLE_URL
      const prevTok = process.env.AISAAS_CONSOLE_TOKEN
      process.env.AISAAS_CONSOLE_URL = 'https://console.aisaaskit.app'
      process.env.AISAAS_CONSOLE_TOKEN = 'test-token'

      const mockFetch: FetchLike = async (url) => {
        const u = String(url)
        if (u.endsWith('/v1/control/projects')) {
          return new Response(
            JSON.stringify({
              projects: [
                { project_id: 'farmcalendar', name: 'Farm Calendar', domain: 'farmcalendar.com' },
                { project_id: 'mortgage', name: 'Mortgage', domain: 'mortgage.app' },
                { project_id: 'chaoschemy', name: 'Chaoschemy', domain: 'chaoschemy.com' },
                { project_id: 'listvaro', name: 'Listvaro', domain: 'listvaro.com' },
              ],
            }),
            { status: 200 },
          )
        }
        if (u.includes('/listvaro/') && u.includes('/graph')) {
          return new Response(
            JSON.stringify({
              nodes: [
                { kind: 'page', route: '/bulk-code-formatter' },
                { kind: 'page', route: '/qr-code-generator' },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ nodes: [], pages: [], top_queries: [] }), {
          status: 200,
        })
      }

      try {
        // 1. Word-boundary & TLD stripping prevent substring false positives
        const calEnd = await checkPortfolioCollisions('cal end tool', mockFetch)
        expect(calEnd.conflicts).toEqual([])

        const comSeed = await checkPortfolioCollisions('com app builder', mockFetch)
        expect(comSeed.conflicts).toEqual([])

        // 2. Project-level single-concept collision detection
        const mortgage = await checkPortfolioCollisions('mortgage calculator', mockFetch)
        expect(mortgage.conflicts).toContain('mortgage (mortgage.app)')

        const chaos = await checkPortfolioCollisions('chaoschemy generator', mockFetch)
        expect(chaos.conflicts).toContain('chaoschemy (chaoschemy.com)')

        // 3. Curated 2-char domain term "qr":
        // "qr code generator" -> ['qr', 'code'] must NOT collide with /bulk-code-formatter,
        // while colliding cleanly with /qr-code-generator
        const qrCode = await checkPortfolioCollisions('qr code generator', mockFetch)
        expect(qrCode.conflicts).not.toContain('listvaro:/bulk-code-formatter')
        expect(qrCode.conflicts).toContain('listvaro:/qr-code-generator')

        // "qr generator" -> ['qr'] properly collides with /qr-code-generator
        const qrOnly = await checkPortfolioCollisions('qr generator', mockFetch)
        expect(qrOnly.conflicts).toContain('listvaro:/qr-code-generator')
        expect(qrOnly.conflicts).not.toContain('listvaro:/bulk-code-formatter')
      } finally {
        if (prevUrl === undefined) delete process.env.AISAAS_CONSOLE_URL
        else process.env.AISAAS_CONSOLE_URL = prevUrl
        if (prevTok === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
        else process.env.AISAAS_CONSOLE_TOKEN = prevTok
      }
    })
  })

  describe('4. [P2-2 + P2-3] qa mcp host/protocol checks and qa walkthrough checkbox/radio label guards', () => {
    it('qa mcp only treats 127.0.0.0/8, 0.0.0.0, and IPv6 loopback as loopback, rejects non-http(s) websiteUrl, and warns on non-reverse-DNS cardName', async () => {
      // 127.0.0.0/8, 0.0.0.0, ::1, :: are loopback -> skip host alignment for valid reverse-DNS slug
      for (const endpoint of [
        'http://127.10.20.30:8787/api/mcp',
        'http://0.0.0.0:8787/api/mcp',
        'http://[::1]:8787/api/mcp',
        'http://[0:0:0:0:0:0:0:1]:8787/api/mcp',
      ]) {
        const rep = await runMcpComplianceProbe(endpoint, {
          skipAuthProbe: true,
          fetchImpl: makeMockMcpFetch(
            { name: 'com.demo/demo-mcp' },
            'com.demo/demo-mcp',
          ),
        })
        const slugCheck = rep.checks.find((c) => c.id === 'mcp.registry_slug_alignment')
        expect(slugCheck?.passed).toBe(true)
        expect(slugCheck?.status).toBe('skip')
      }

      // Public IPv4 (203.0.113.10) is NOT treated as loopback -> mismatch MUST fail (not skip)
      const publicIpReport = await runMcpComplianceProbe('http://203.0.113.10:8787/api/mcp', {
        skipAuthProbe: true,
        fetchImpl: makeMockMcpFetch(
          { name: 'com.demo/demo-mcp' },
          'com.demo/demo-mcp',
        ),
      })
      const publicIpSlug = publicIpReport.checks.find(
        (c) => c.id === 'mcp.registry_slug_alignment',
      )
      expect(publicIpSlug?.passed).toBe(false)
      expect(publicIpSlug?.status).toBe('fail')

      // Disallowed websiteUrl protocols (javascript:, file:) must be rejected
      for (const badWebsiteUrl of [
        'javascript://listvaro.com/%0aalert(1)',
        'file://listvaro.com/etc/passwd',
      ]) {
        const badProtoRep = await runMcpComplianceProbe(
          'https://listvaro-sandbox.example-account.workers.dev/api/mcp',
          {
            skipAuthProbe: true,
            fetchImpl: makeMockMcpFetch(
              { name: 'com.listvaro/listvaro-mcp', websiteUrl: badWebsiteUrl },
              'com.listvaro/listvaro-mcp',
            ),
          },
        )
        const protoCheck = badProtoRep.checks.find((c) => c.id === 'mcp.server_card_website_url')
        expect(protoCheck?.passed).toBe(false)
        expect(protoCheck?.severity).toBe('error')
        expect(badProtoRep.passed).toBe(false)
        // Also ensure alignmentHost did NOT adopt listvaro.com from the rejected URL
        const slugCheck = badProtoRep.checks.find((c) => c.id === 'mcp.registry_slug_alignment')
        expect(slugCheck?.details?.alignment_host).toBe('listvaro-sandbox.example-account.workers.dev')
      }

      // Preview/loopback host with non-reverse-DNS cardName emits warning (NOT passed+skipped)
      const loopbackWarnRep = await runMcpComplianceProbe('http://127.0.0.1:8787/api/mcp', {
        skipAuthProbe: true,
        fetchImpl: makeMockMcpFetch({ name: 'plain-server' }, 'plain-server'),
      })
      const loopbackWarnSlug = loopbackWarnRep.checks.find(
        (c) => c.id === 'mcp.registry_slug_alignment',
      )
      expect(loopbackWarnSlug?.passed).toBe(false)
      expect(loopbackWarnSlug?.severity).toBe('warning')
      expect(loopbackWarnSlug?.status).toBe('warn')
      expect(loopbackWarnSlug?.skipped).toBeUndefined()
    })

    it('qa walkthrough audits 0x0 sr-only checkbox/radio inputs with too-small labels and guards pointer-events:none / multi-control labels while preserving raw rect', async () => {
      // 1. evaluateVisualLayoutSnapshot computes effectiveRect BEFORE <= 0 skip check
      const srOnlySmallLabel = evaluateVisualLayoutSnapshot({
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        tapTargets: [
          {
            selector: 'input#sr-small',
            text: 'Tiny toggle',
            tagName: 'input',
            inputType: 'checkbox',
            rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
            labelRect: { left: 16, top: 200, right: 40, bottom: 224, width: 24, height: 24 },
          },
        ],
      })
      const smallCheck = srOnlySmallLabel.checks.find((c) => c.id === 'visual.mobile_tap_targets')
      expect(smallCheck?.passed).toBe(false)
      expect(smallCheck?.status).toBe('warn')
      expect(smallCheck?.details?.violation_count).toBe(1)

      const srOnlyLargeLabel = evaluateVisualLayoutSnapshot({
        viewport: 'mobile',
        viewportWidth: 390,
        viewportHeight: 844,
        documentScrollWidth: 390,
        tapTargets: [
          {
            selector: 'input#sr-large',
            text: 'Accessible toggle',
            tagName: 'input',
            inputType: 'radio',
            rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
            labelRect: { left: 16, top: 200, right: 216, bottom: 244, width: 200, height: 44 },
          },
        ],
      })
      const largeCheck = srOnlyLargeLabel.checks.find((c) => c.id === 'visual.mobile_tap_targets')
      expect(largeCheck?.passed).toBe(true)
      expect(largeCheck?.status).toBe('pass')
      expect(largeCheck?.details?.checked_count).toBe(1)

      // 2. Verify live DOM scanner callback preserves raw rect and enforces pointer-events !== 'none' & single-control label guard
      let capturedScannerFn: (() => unknown) | null = null
      const shotDir = makeTempDir('aisaas-v044-pw-scan-')
      const mockPw = {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return {
                  async route() {},
                  async clearCookies() {},
                  async newPage() {
                    return {
                      on() {},
                      async addInitScript() {},
                      async setViewportSize() {},
                      async goto() {
                        return { status: () => 200 }
                      },
                      async waitForLoadState() {},
                      async evaluate(fn: () => unknown) {
                        const src = fn.toString()
                        if (src.includes('__AISAAS_CLS__')) return 0
                        if (src.includes('tapTargets')) {
                          capturedScannerFn = fn
                          return {
                            viewportWidth: 390,
                            viewportHeight: 844,
                            documentScrollWidth: 390,
                            documentClientWidth: 390,
                            overflow: false,
                            overflowingElements: [],
                            interactiveElements: [],
                            textClipElements: [],
                            images: [],
                            contrastElements: [],
                            proseTextNodes: [],
                            tapTargets: [],
                            headerNavItems: [],
                            primaryAboveFoldCandidates: [],
                            cspViolations: [],
                          }
                        }
                        return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                      },
                      async content() {
                        return '<!doctype html><html><head><title>Demo</title></head><body><h1>Demo</h1><p>hello world</p></body></html>'
                      },
                      async screenshot(sOpts: { path: string }) {
                        writeFileSync(sOpts.path, Buffer.from('png'))
                      },
                    }
                  },
                  async close() {},
                }
              },
              async close() {},
            }
          },
        },
      }

      await runPlaywrightWalkthrough({
        url: 'https://example.com/',
        screenshotDir: shotDir,
        routes: ['/'],
        mobileCheck: true,
        playwrightLoader: async () => mockPw,
      })

      expect(capturedScannerFn).not.toBeNull()
      const scannerSrc = capturedScannerFn!.toString()
      expect(scannerSrc).toMatch(/pointerEvents\s*!==\s*['"]none['"]/)
      expect(scannerSrc).toMatch(/querySelectorAll\(\s*['"]input,select,textarea,button['"]\s*\)\.length\s*<=\s*1/)
      expect(scannerSrc).toContain('rect: rawBox')

      // Execute the captured DOM scanner against a minimal simulated DOM to verify runtime behavior
      type MockBox = { left: number; top: number; right: number; bottom: number; width: number; height: number }
      type MockStyle = { display: string; visibility: string; opacity: string; position: string; overflowX: string; overflowY: string; pointerEvents: string }
      interface MockEl {
        tagName: string
        id: string
        className: string
        type?: string
        textContent: string
        parentElement: MockEl | null
        _box: MockBox
        _style: MockStyle
        _closestLabel: MockEl | null
        _nestedControls: MockEl[]
        hasAttribute: (name: string) => boolean
        getAttribute: (name: string) => string | null
        getBoundingClientRect: () => MockBox
        closest: (sel: string) => MockEl | null
        querySelectorAll: (sel: string) => MockEl[]
      }

      const defaultStyle = (overrides: Partial<MockStyle> = {}): MockStyle => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        overflowX: 'visible',
        overflowY: 'visible',
        pointerEvents: 'auto',
        ...overrides,
      })

      const makeEl = (opts: {
        tagName: string
        id?: string
        type?: string
        text?: string
        box: MockBox
        style?: Partial<MockStyle>
        closestLabel?: MockEl | null
        nestedControls?: MockEl[]
      }): MockEl => {
        const el: MockEl = {
          tagName: opts.tagName,
          id: opts.id ?? '',
          className: '',
          type: opts.type,
          textContent: opts.text ?? '',
          parentElement: null,
          _box: opts.box,
          _style: defaultStyle(opts.style),
          _closestLabel: opts.closestLabel ?? null,
          _nestedControls: opts.nestedControls ?? [],
          hasAttribute: () => false,
          getAttribute: (name) => (name === 'id' ? opts.id ?? null : null),
          getBoundingClientRect: () => el._box,
          closest: (sel) => (sel === 'label' ? el._closestLabel : null),
          querySelectorAll: () => el._nestedControls,
        }
        return el
      }

      // 1. Valid single-control label wrapping 14x14 checkbox
      const goodLabel = makeEl({
        tagName: 'LABEL',
        text: 'Accept terms',
        box: { left: 10, top: 10, right: 210, bottom: 54, width: 200, height: 44 },
      })
      const goodCheckbox = makeEl({
        tagName: 'INPUT',
        id: 'good',
        type: 'checkbox',
        box: { left: 14, top: 24, right: 28, bottom: 38, width: 14, height: 14 },
        closestLabel: goodLabel,
      })
      goodLabel._nestedControls = [goodCheckbox]

      // 2. Label with pointer-events: none wrapping 14x14 checkbox -> must NOT provide labelRect
      const noPtrLabel = makeEl({
        tagName: 'LABEL',
        text: 'Non-clickable label',
        box: { left: 10, top: 70, right: 210, bottom: 114, width: 200, height: 44 },
        style: { pointerEvents: 'none' },
      })
      const noPtrCheckbox = makeEl({
        tagName: 'INPUT',
        id: 'noptr',
        type: 'checkbox',
        box: { left: 14, top: 84, right: 28, bottom: 98, width: 14, height: 14 },
        closestLabel: noPtrLabel,
      })
      noPtrLabel._nestedControls = [noPtrCheckbox]

      // 3. Label wrapping multiple controls (checkbox + button) -> must NOT provide labelRect
      const multiLabel = makeEl({
        tagName: 'LABEL',
        text: 'Multi control',
        box: { left: 10, top: 130, right: 260, bottom: 174, width: 250, height: 44 },
      })
      const multiCheckbox = makeEl({
        tagName: 'INPUT',
        id: 'multi',
        type: 'checkbox',
        box: { left: 14, top: 144, right: 28, bottom: 158, width: 14, height: 14 },
        closestLabel: multiLabel,
      })
      const extraButton = makeEl({
        tagName: 'BUTTON',
        text: 'Help',
        box: { left: 180, top: 136, right: 240, bottom: 168, width: 60, height: 32 },
      })
      multiLabel._nestedControls = [multiCheckbox, extraButton]

      // 4. 0x0 sr-only checkbox inside a visible 24x24 label -> must still emit with raw 0x0 rect + 24x24 labelRect
      const srLabel = makeEl({
        tagName: 'LABEL',
        text: 'Tiny SR label',
        box: { left: 10, top: 190, right: 34, bottom: 214, width: 24, height: 24 },
      })
      const srCheckbox = makeEl({
        tagName: 'INPUT',
        id: 'sronly',
        type: 'checkbox',
        box: { left: 10, top: 190, right: 10, bottom: 190, width: 0, height: 0 },
        closestLabel: srLabel,
      })
      srLabel._nestedControls = [srCheckbox]

      const prevWindow = (globalThis as Record<string, unknown>).window
      const prevDocument = (globalThis as Record<string, unknown>).document
      try {
        ;(globalThis as Record<string, unknown>).window = {
          innerWidth: 390,
          innerHeight: 844,
          location: { pathname: '/' },
          getComputedStyle: (el: MockEl) => el._style,
          __AISAAS_CSP__: [],
        }
        ;(globalThis as Record<string, unknown>).document = {
          documentElement: { scrollWidth: 390, clientWidth: 390 },
          body: {},
          querySelectorAll: (sel: string) =>
            sel.includes('input:not([type="hidden"])')
              ? [goodCheckbox, noPtrCheckbox, multiCheckbox, srCheckbox]
              : [],
          querySelector: () => null,
        }

        const scanned = capturedScannerFn!() as {
          visualSnapshot: {
            tapTargets: Array<{
              selector: string
              rect: MockBox
              labelRect?: MockBox
            }>
          }
        }
        const scannedTargets = scanned.visualSnapshot.tapTargets

        const good = scannedTargets.find((t) => t.selector === 'input#good')
        expect(good?.rect).toMatchObject({ width: 14, height: 14 })
        expect(good?.labelRect).toMatchObject({ width: 200, height: 44 })

        const noPtr = scannedTargets.find((t) => t.selector === 'input#noptr')
        expect(noPtr?.rect).toMatchObject({ width: 14, height: 14 })
        expect(noPtr?.labelRect).toBeUndefined()

        const multi = scannedTargets.find((t) => t.selector === 'input#multi')
        expect(multi?.rect).toMatchObject({ width: 14, height: 14 })
        expect(multi?.labelRect).toBeUndefined()

        const sr = scannedTargets.find((t) => t.selector === 'input#sronly')
        expect(sr?.rect).toMatchObject({ width: 0, height: 0 })
        expect(sr?.labelRect).toMatchObject({ width: 24, height: 24 })

        // Feed the scanned targets directly into evaluateVisualLayoutSnapshot:
        // good passes (200x44 label), while noPtr (14x14), multi (14x14), and sr (24x24 label) all trigger violations
        const evalFromScan = evaluateVisualLayoutSnapshot({
          viewport: 'mobile',
          viewportWidth: 390,
          viewportHeight: 844,
          documentScrollWidth: 390,
          tapTargets: scannedTargets.map((t) => ({
            ...t,
            tagName: 'input',
            inputType: 'checkbox',
          })),
        })
        const evalTap = evalFromScan.checks.find((c) => c.id === 'visual.mobile_tap_targets')
        expect(evalTap?.passed).toBe(false)
        expect(evalTap?.details?.checked_count).toBe(4)
        expect(evalTap?.details?.violation_count).toBe(3)
      } finally {
        ;(globalThis as Record<string, unknown>).window = prevWindow
        ;(globalThis as Record<string, unknown>).document = prevDocument
      }
    })
  })
})
