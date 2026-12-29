import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const GAME_PLUGIN_DIR = join(REPO_ROOT, 'plugins', 'game')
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

function setupCleanGame(dir: string, slug: string): void {
  const gameDir = join(dir, 'games', slug)
  mkdirSync(gameDir, { recursive: true })
  writeFileSync(
    join(gameDir, 'index.html'),
    '<!doctype html><html><body><canvas id="game"></canvas><script src="./main.js"></script></body></html>\n',
    'utf8',
  )
  writeFileSync(
    join(gameDir, 'main.js'),
    [
      `export const GAME_SLUG = '${slug}'`,
      'let paused = false',
      'let audioMuted = false',
      "document.addEventListener('visibilitychange', () => {",
      '  if (document.hidden) { paused = true; audioMuted = true; }',
      '})',
    ].join('\n'),
    'utf8',
  )
}

function setupTrustAndAds(dir: string): void {
  mkdirSync(join(dir, 'public'), { recursive: true })
  writeFileSync(
    join(dir, 'public', 'ads.txt'),
    'google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0\n',
    'utf8',
  )
  for (const slug of ['about', 'privacy', 'terms', 'contact']) {
    mkdirSync(join(dir, 'web', 'src', 'pages', slug), { recursive: true })
    writeFileSync(join(dir, 'web', 'src', 'pages', slug, 'index.astro'), `<h1>${slug}</h1>\n`, 'utf8')
  }
}

describe('TK-c89b5d42e675: game pack/policy --all & auto-slug, deploy plan stale graph auto-refresh, and app verify alias', () => {
  it('supports single-game auto-slug inference and --all on game pack & game policy check via CLI without MISSING_REQUIRED_FLAG', async () => {
    const dir = makeTempDir('aisaas-tk-game-cli-')
    mkdirSync(join(dir, 'content'), { recursive: true })
    setupTrustAndAds(dir)
    setupCleanGame(dir, 'world-capitals')
    writeFileSync(
      join(dir, 'content', 'games.json'),
      JSON.stringify({
        schema_version: 1,
        site_name: 'MapQuizHQ',
        games: [{ slug: 'world-capitals', title: 'World Capitals', engine: 'html5' }],
      }),
      'utf8',
    )

    // 1. Single-game auto-slug on `game pack --channel itch`
    const packSingle = await runCli(
      ['game', 'pack', '--channel', 'itch', '--dir', dir, '--json'],
      { cwd: dir, pluginDirs: [GAME_PLUGIN_DIR], disableTelemetry: true },
    )
    expect(packSingle.exitCode, packSingle.stdout).toBe(EXIT_CODES.OK)
    const packSingleData = packSingle.result.envelope.data as { slug: string; ok: boolean }
    expect(packSingleData.slug).toBe('world-capitals')
    expect(packSingleData.ok).toBe(true)
    expect(packSingle.result.envelope.notices.join('\n')).toContain('world-capitals')

    // 2. Single-game auto-slug on `game policy check --channel adsense`
    const policySingle = await runCli(
      ['game', 'policy', 'check', '--channel', 'adsense', '--dir', dir, '--json'],
      { cwd: dir, pluginDirs: [GAME_PLUGIN_DIR], disableTelemetry: true },
    )
    expect(policySingle.exitCode, policySingle.stdout).toBe(EXIT_CODES.OK)
    const policySingleData = policySingle.result.envelope.data as { slug: string; ok: boolean }
    expect(policySingleData.slug).toBe('world-capitals')
    expect(policySingleData.ok).toBe(true)
    expect(policySingle.result.envelope.notices.join('\n')).toContain('world-capitals')

    // 3. Multi-game: omitting --slug and --all returns MISSING_REQUIRED_FLAG with availableSlugs hint
    setupCleanGame(dir, 'us-states')
    writeFileSync(
      join(dir, 'content', 'games.json'),
      JSON.stringify({
        schema_version: 1,
        site_name: 'MapQuizHQ',
        games: [
          { slug: 'world-capitals', title: 'World Capitals', engine: 'html5' },
          { slug: 'us-states', title: 'US States', engine: 'html5' },
        ],
      }),
      'utf8',
    )

    const packAmbiguous = await runCli(
      ['game', 'pack', '--channel', 'itch', '--dir', dir, '--json'],
      { cwd: dir, pluginDirs: [GAME_PLUGIN_DIR], disableTelemetry: true },
    )
    expect(packAmbiguous.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(packAmbiguous.result.envelope.error?.code).toBe('MISSING_REQUIRED_FLAG')
    expect(packAmbiguous.result.envelope.error?.hint).toContain('--all')

    // 4. Multi-game `--all` on `game pack` and `game policy check`
    const outDir = join(dir, 'packed-out')
    const packAll = await runCli(
      ['game', 'pack', '--all', '--channel', 'itch', '--out-dir', outDir, '--dir', dir, '--json'],
      { cwd: dir, pluginDirs: [GAME_PLUGIN_DIR], disableTelemetry: true },
    )
    expect(packAll.exitCode, packAll.stdout).toBe(EXIT_CODES.OK)
    const packAllData = packAll.result.envelope.data as {
      all: boolean
      total: number
      passed: number
      failed: number
      packs: Array<{ slug: string; ok: boolean }>
    }
    expect(packAllData.all).toBe(true)
    expect(packAllData.total).toBe(2)
    expect(packAllData.passed).toBe(2)
    expect(packAllData.failed).toBe(0)
    expect(existsSync(join(outDir, 'world-capitals', 'index.html'))).toBe(true)
    expect(existsSync(join(outDir, 'us-states', 'index.html'))).toBe(true)

    const policyAll = await runCli(
      ['game', 'policy', 'check', '--all', '--channel', 'adsense', '--dir', dir, '--json'],
      { cwd: dir, pluginDirs: [GAME_PLUGIN_DIR], disableTelemetry: true },
    )
    expect(policyAll.exitCode, policyAll.stdout).toBe(EXIT_CODES.OK)
    const policyAllData = policyAll.result.envelope.data as {
      all: boolean
      total: number
      passed: number
      failed: number
      checks: Array<{ slug: string; ok: boolean }>
    }
    expect(policyAllData.all).toBe(true)
    expect(policyAllData.total).toBe(2)
    expect(policyAllData.passed).toBe(2)
    expect(policyAllData.failed).toBe(0)
  })

  it('auto-refreshes stale .aisaas/graph.json in deploy plan when source files are newer without dirtying git', async () => {
    const root = makeTempDir('aisaas-tk-deploy-graph-')
    const appDir = join(root, 'demo-app')

    const initRes = await runCli(
      ['project', 'init', 'demo-app', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: root, disableTelemetry: true },
    )
    expect(initRes.exitCode, initRes.stdout).toBe(EXIT_CODES.OK)

    // Ensure git repo is initialized and clean
    if (!existsSync(join(appDir, '.git'))) {
      execSync(
        'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m "init"',
        { cwd: appDir, stdio: 'ignore' },
      )
    }

    const graphPath = join(appDir, '.aisaas', 'graph.json')
    expect(existsSync(graphPath)).toBe(true)

    // Make .aisaas/graph.json older than a source file and tamper its digest to verify refresh
    const staleGraph = JSON.parse(readFileSync(graphPath, 'utf8')) as { graph_digest: string }
    staleGraph.graph_digest = '0000000000stale'
    writeFileSync(graphPath, JSON.stringify(staleGraph, null, 2) + '\n', 'utf8')
    const past = new Date(Date.now() - 60_000)
    utimesSync(graphPath, past, past)

    const configPath = join(appDir, 'aisaas.config.ts')
    const now = new Date()
    utimesSync(configPath, now, now)

    const plan1 = await runCli(
      ['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'],
      { cwd: appDir, disableTelemetry: true },
    )
    expect(plan1.exitCode, plan1.stdout).toBe(EXIT_CODES.OK)
    const plan1Data = plan1.result.envelope.data as {
      graph_digest: string
      graph_refreshed: boolean
      graph_refresh_reason: string
      clean_head: boolean
    }
    expect(plan1Data.graph_refreshed).toBe(true)
    expect(plan1Data.graph_refresh_reason).toBe('source_newer')
    expect(plan1Data.clean_head).toBe(true)
    expect(plan1.result.envelope.notices.join('\n')).toContain('Auto-refreshed stale .aisaas/graph.json')

    const refreshedGraph = JSON.parse(readFileSync(graphPath, 'utf8')) as { graph_digest: string }
    expect(refreshedGraph.graph_digest).toBe(plan1Data.graph_digest)
    expect(refreshedGraph.graph_digest).not.toBe('0000000000stale')

    // Second deploy plan with no newer source files does NOT rewrite .aisaas/graph.json
    const mtimeAfterFirst = statSync(graphPath).mtimeMs
    const plan2 = await runCli(
      ['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'],
      { cwd: appDir, disableTelemetry: true },
    )
    expect(plan2.exitCode, plan2.stdout).toBe(EXIT_CODES.OK)
    const plan2Data = plan2.result.envelope.data as {
      graph_refreshed: boolean
      graph_refresh_reason: string
    }
    expect(plan2Data.graph_refreshed).toBe(false)
    expect(plan2Data.graph_refresh_reason).toBe('up_to_date')
    expect(statSync(graphPath).mtimeMs).toBe(mtimeAfterFirst)
  })

  it('rejects removed `app verify` alias under v0.5.0 zero-compatibility with `project verify` suggestion and runs canonical `project verify`', async () => {
    const retired = await runCli(
      ['app', 'verify', '--dir', join(REPO_ROOT, 'templates', 'tool-first'), '--json'],
      { cwd: REPO_ROOT, disableTelemetry: true },
    )
    expect(retired.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(retired.result.envelope.error?.code).toBe('UNKNOWN_COMMAND')
    expect(retired.result.envelope.error?.hint).toContain('aisaaskit project verify')

    const canonical = await runCli(
      ['project', 'verify', '--dir', join(REPO_ROOT, 'templates', 'tool-first'), '--json'],
      { cwd: REPO_ROOT, disableTelemetry: true },
    )
    expect(canonical.result.envelope.command_id).toBe('project.verify')
  })
})
