import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { formatHuman } from '../core/format.js'
import { runCli } from '../index.js'

describe('human-readable default CLI output', () => {
  it('renders a compact one-screen default `--help` (<=24 lines) focused on 7 First-Class Domains & ESSENTIALS & CLI TOOLS', async () => {
    const res = await runCli([])
    expect(res.exitCode).toBe(0)
    const lines = res.stdout.trimEnd().split('\n')
    expect(lines.length).toBeLessThanOrEqual(24)
    expect(res.stdout).toContain('AISaaS CLI')
    expect(res.stdout).toContain('QUICKSTART')
    expect(res.stdout).toContain('npx aisaaskit project qa seo --url https://your-app.com')
    expect(res.stdout).toContain('npm create aisaaskit@latest my-app')
    expect(res.stdout).toContain('npx aisaaskit project adopt')
    expect(res.stdout).toContain('aisaaskit next --json')
    expect(res.stdout).toContain('DOMAINS')
    expect(res.stdout).toMatch(/^\s{2}game\s+(?:plugin|\d+)\s+/m)
    expect(res.stdout).toMatch(/^\s{2}ml\s+(?:plugin|\d+)\s+/m)
    expect(res.stdout).toContain('ESSENTIALS & CLI TOOLS')
    expect(res.stdout).toContain('CLI tools: skill (8), plugin (2)')
    expect(res.stdout).not.toContain('mcp (2)')
    expect(res.stdout).toContain(
      'More: `aisaaskit --help --all` (expand sub-resources under all 7 domains)',
    )
    // Ultra-wide terminals cap table separator lines at <=108 chars
    const wideRendered = formatHuman(res.result, { color: false, maxWidth: 180 })
    const sepLines = wideRendered.split('\n').filter((l) => /^\s*─+/.test(l))
    expect(sepLines.length).toBeGreaterThan(0)
    for (const s of sepLines) {
      expect(s.length).toBeLessThanOrEqual(108)
    }
    expect(res.stdout).toContain('DOMAIN')
    expect(res.stdout).toContain('SUMMARY')
    expect(res.stdout).not.toContain('…')
    expect(res.stdout).toContain('db, env, graph, assets, deploy & qa')
    expect(res.stdout).toContain('brief, SERP, spy & wiki')
    // Only the 7 first-class domains appear in the default DOMAINS table
    const tableLines = lines.filter((l) =>
      /^\s{2}(?:discover|project|growth|game|ml|platform|deploy|qa|db|env|ai|console|ops|meta|wiki|mail|mcp|skill|plugin|workspace)\s+(?:plugin|\d+)\s+/.test(
        l,
      ),
    )
    expect(tableLines.map((l) => l.trim().split(/\s+/)[0])).toEqual([
      'discover',
      'project',
      'growth',
      'game',
      'ml',
      'console',
      'ops',
    ])
    // Legacy v0.4 headings & SERVICE header are gone
    expect(res.stdout).not.toContain('PROJECT PIPELINE (S0–S5)')
    expect(res.stdout).not.toContain('QUICK COMMANDS')
    expect(res.stdout).not.toContain('CONSOLE & ACCESS')
    expect(res.stdout).not.toContain('BUILD & SHIP')
    expect(res.stdout).not.toContain('AI, OPS & GROWTH')
    expect(res.stdout).not.toContain('AGENT META')
    expect(res.stdout).not.toContain('OTHER PLUGINS')
    expect(res.stdout).not.toContain('VERTICAL PLUGINS')
    expect(res.stdout.trimStart().startsWith('{')).toBe(false)
  })

  it('renders 7 unified aligned blocks with consistent column widths for `--help --all`', async () => {
    const res = await runCli(['--help', '--all'])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('DOMAINS (7 FIRST-CLASS PILLARS)')
    expect(res.stdout).toContain('PROJECT SUB-RESOURCES')
    expect(res.stdout).toContain('CONSOLE SUB-RESOURCES')
    expect(res.stdout).toContain('OPS SUB-RESOURCES')
    expect(res.stdout).toContain('DISCOVER & GROWTH SUB-RESOURCES')
    expect(res.stdout).toContain('GAME & ML SUB-RESOURCES')
    expect(res.stdout).toContain('CLI TOOLS')
    expect(res.stdout).not.toContain('VERTICALS (OPTIONAL PLUGINS)')
    expect(res.stdout).not.toContain('PLATFORM SUB-RESOURCES')
    expect(res.stdout).not.toContain('PROJECT PIPELINE (S0–S5)')
    expect(res.stdout).not.toContain('PLATFORM & OPS (M0–M4)')
    expect(res.stdout).not.toContain('PLUGINS & CAPABILITIES')
    expect(res.stdout).toContain('ESSENTIALS')
    expect(res.stdout).toContain('Platform Evolution (M0-M4): aisaaskit ops meta next -> aisaaskit ops meta gate')
    expect(res.stdout).not.toContain('OTHER PLUGINS')
    expect(res.stdout).not.toContain('VERTICAL PLUGINS')
    expect(res.stdout).not.toMatch(/^\s+SERVICE\s+CMDS/m)
    // Built-in game & ml domains + sub-resources appear natively; optional ops patrol plugin shows plugin hint when uninstalled
    expect(res.stdout).not.toContain('@aisaaskit/plugin-game')
    expect(res.stdout).not.toContain('@aisaaskit/plugin-ml')
    expect(res.stdout).toContain('(plugin: @aisaaskit/plugin-patrol)')
    expect(res.stdout).toMatch(/^\s{2}game\s+9\s+/m)
    expect(res.stdout).toMatch(/^\s{2}ml\s+15\s+/m)
    expect(res.stdout).toMatch(/^\s{2}ml model\s+9\s+/m)
    // Domain sub-resources & CLI tools appear in their v0.6.0+ blocks
    expect(res.stdout).toMatch(/^\s{2}console ai\s+15\s+/m)
    expect(res.stdout).toMatch(/^\s{2}discover wiki\s+25\s+/m)
    expect(res.stdout).toMatch(/^\s{2}growth mail\s+6\s+/m)
    expect(res.stdout).toMatch(/^\s{2}skill\s+8\s+/m)
    expect(res.stdout).toMatch(/^\s{2}plugin\s+2\s+/m)
    expect(res.stdout).not.toMatch(/^\s{2}mcp\s+/m)
    // Folded/retired top-level domains are completely removed
    expect(res.stdout).not.toMatch(/^\s{2}platform\s+\d+\s+/m)
    expect(res.stdout).not.toMatch(/^\s{2}db\s+\d+\s+/m)
    expect(res.stdout).not.toMatch(/^\s{2}env\s+\d+\s+/m)
    expect(res.stdout).not.toMatch(/^\s{2}deploy\s+\d+\s+/m)
    expect(res.stdout).not.toMatch(/^\s{2}qa\s+\d+\s+/m)
    expect(res.stdout).not.toMatch(/^\s{2}ai\s+\d+\s+/m)

    // Every section table shares identical CMDS & SUMMARY column alignment
    const headerLines = res.stdout
      .split('\n')
      .filter((l) => /^\s+(?:DOMAIN|SUB-RESOURCE|TOOL)\s+CMDS\s+SUMMARY/.test(l))
    expect(headerLines.length).toBe(7)
    expect(new Set(headerLines.map((l) => l.indexOf('CMDS'))).size).toBe(1)
    expect(new Set(headerLines.map((l) => l.indexOf('SUMMARY'))).size).toBe(1)
  })

  it('folds `project db (6)`, `project env (7)`, `project graph (4)`, `project deploy (7)`, and `project qa (6)` under `project --help` with <=3 depth and zero legacy top-level aliases', async () => {
    const projFolded = await runCli(['project', '--help'])
    expect(projFolded.exitCode).toBe(0)
    expect(projFolded.stdout).toContain('RESOURCE GROUPS')
    expect(projFolded.stdout).toContain('DIRECT COMMANDS')
    expect(projFolded.stdout).toContain('project assets')
    expect(projFolded.stdout).toContain('project db')
    expect(projFolded.stdout).toContain('project env')
    expect(projFolded.stdout).toContain('project graph')
    expect(projFolded.stdout).toContain('project deploy')
    expect(projFolded.stdout).toContain('project qa')
    expect(projFolded.stdout).not.toContain('project db migrate')
    expect(projFolded.stdout).not.toContain('project env provision')
    expect(projFolded.stdout).not.toContain('project assets optimize')

    // All domain overview help screens stay cleanly within 80 columns
    const prevCols = process.env.COLUMNS
    process.env.COLUMNS = '80'
    try {
      for (const domainArgs of [
        ['discover', '--help'],
        ['project', '--help'],
        ['growth', '--help'],
        ['console', '--help'],
        ['ops', '--help'],
      ]) {
        const narrowRes = await runCli(domainArgs)
        expect(narrowRes.exitCode, domainArgs.join(' ')).toBe(0)
        for (const line of narrowRes.stdout.split('\n')) {
          expect(line.length, `${domainArgs.join(' ')} overflow: "${line}"`).toBeLessThanOrEqual(80)
        }
      }
    } finally {
      if (prevCols === undefined) delete process.env.COLUMNS
      else process.env.COLUMNS = prevCols
    }

    const dbGroup = await runCli(['project', 'db', '--help'])
    expect(dbGroup.exitCode).toBe(0)
    expect(dbGroup.stdout).toContain('aisaaskit project db')
    for (const verb of ['backup', 'generate', 'migrate', 'query', 'seed', 'status']) {
      expect(dbGroup.stdout).toContain(`project db ${verb}`)
    }

    const envGroup = await runCli(['project', 'env', '--help'])
    expect(envGroup.exitCode).toBe(0)
    expect(envGroup.stdout).toContain('aisaaskit project env')
    for (const verb of ['check', 'diff', 'list', 'provision', 'secrets', 'secrets-sync', 'set']) {
      expect(envGroup.stdout).toContain(`project env ${verb}`)
    }

    const projAll = await runCli(['project', '--help', '--all'])
    expect(projAll.exitCode).toBe(0)
    expect(projAll.stdout).not.toContain('RESOURCE GROUPS')
    expect(projAll.stdout).toContain('project db migrate')
    expect(projAll.stdout).toContain('project env secrets-sync')
    expect(projAll.stdout).toContain('project graph diff')
    expect(projAll.stdout).toContain('project deploy push')
    expect(projAll.stdout).toContain('project qa smoke')

    // Zero legacy alias baggage: top-level `db`, `env`, `deploy`, `qa`, and `platform` domains are removed
    for (const oldArgv of [
      ['db', 'status', '--json'],
      ['env', 'list', '--json'],
      ['deploy', 'status', '--json'],
      ['qa', 'smoke', '--json'],
      ['platform', 'console', 'status', '--json'],
    ]) {
      const oldRes = await runCli(oldArgv)
      expect(oldRes.exitCode, oldArgv.join(' ')).toBe(EXIT_CODES.INVALID_ARGS)
    }

    // Strict <=3 depth across `project`, `growth`, and non-wiki `discover`; strict <=4 depth across ALL commands
    const allSchema = await runCli(['schema', '--all', '--json'])
    const commands = (JSON.parse(allSchema.stdout).data.commands as Array<{ id: string; path: string[] }>)
    const overDepth3 = commands.filter(
      (c) =>
        (c.path[0] === 'project' ||
          c.path[0] === 'growth' ||
          (c.path[0] === 'discover' && c.path[1] !== 'wiki')) &&
        c.path.length > 3,
    )
    expect(overDepth3).toEqual([])
    const overDepth4 = commands.filter((c) => c.path.length > 4)
    expect(overDepth4).toEqual([])
  })

  it('progressively folds resource groups in large domains (`growth --help`, `console --help`), expands groups (`growth experiment --help`, `console cred --help`), and flattens with `--help --all`', async () => {
    const growthFolded = await runCli(['growth', '--help'])
    expect(growthFolded.exitCode).toBe(0)
    expect(growthFolded.stdout).not.toContain('…')
    expect(growthFolded.stdout).toContain('growth diagnose')
    expect(growthFolded.stdout).toContain('RESOURCE GROUPS')
    expect(growthFolded.stdout).toContain('growth experiment')
    expect(growthFolded.stdout).toContain('growth promote')
    expect(growthFolded.stdout).toContain('growth distribution')
    expect(growthFolded.stdout).toContain('growth outreach')
    expect(growthFolded.stdout).toContain('growth email')
    expect(growthFolded.stdout).toContain('growth --help --all')
    expect(growthFolded.stdout).not.toContain('growth experiment create')
    // cred & collector moved out of growth into console
    expect(growthFolded.stdout).not.toContain('growth cred')
    expect(growthFolded.stdout).not.toContain('growth collector')

    const growthExpGroup = await runCli(['growth', 'experiment', '--help'])
    expect(growthExpGroup.exitCode).toBe(0)
    expect(growthExpGroup.stdout).toContain('aisaaskit growth experiment')
    expect(growthExpGroup.stdout).toContain('growth experiment create')
    expect(growthExpGroup.stdout).toContain('growth experiment list')
    expect(growthExpGroup.stdout).toContain('growth experiment evaluate')
    expect(growthExpGroup.stdout).toContain('growth experiment stop')

    const growthAll = await runCli(['growth', '--help', '--all'])
    expect(growthAll.exitCode).toBe(0)
    expect(growthAll.stdout).not.toContain('RESOURCE GROUPS')
    expect(growthAll.stdout).toContain('growth experiment create')
    expect(growthAll.stdout).toContain('growth promote kit')

    // console now owns cred & collector and folds resource groups cleanly
    const consoleFolded = await runCli(['console', '--help'])
    expect(consoleFolded.exitCode).toBe(0)
    expect(consoleFolded.stdout).toContain('RESOURCE GROUPS')
    expect(consoleFolded.stdout).toContain('console cred')
    expect(consoleFolded.stdout).toContain('console collector')
    expect(consoleFolded.stdout).toContain('console policy')
    expect(consoleFolded.stdout).toContain('console profile')

    const consoleCredGroup = await runCli(['console', 'cred', '--help'])
    expect(consoleCredGroup.exitCode).toBe(0)
    expect(consoleCredGroup.stdout).toContain('aisaaskit console cred')
    expect(consoleCredGroup.stdout).toContain('console cred list')
    expect(consoleCredGroup.stdout).toContain('console cred exec')

    const consoleCollectorGroup = await runCli(['console', 'collector', '--help'])
    expect(consoleCollectorGroup.exitCode).toBe(0)
    expect(consoleCollectorGroup.stdout).toContain('console collector list')
    expect(consoleCollectorGroup.stdout).toContain('console collector set')
    expect(consoleCollectorGroup.stdout).toContain('console collector delete')

    // Zero legacy alias baggage: `growth cred list` & `growth collector list` are rejected
    const oldCred = await runCli(['growth', 'cred', 'list', '--json'])
    expect(oldCred.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const oldCollector = await runCli(['growth', 'collector', 'list', '--json'])
    expect(oldCollector.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    // Schema contracts resolve under console.cred.* & console.collector.*
    const credSchema = await runCli(['schema', 'console.cred.exec', '--json'])
    expect(credSchema.exitCode).toBe(0)
    expect(JSON.parse(credSchema.stdout).data.command.id).toBe('console.cred.exec')
    const colSchema = await runCli(['schema', 'console.collector.list', '--json'])
    expect(colSchema.exitCode).toBe(0)
    expect(JSON.parse(colSchema.stdout).data.command.id).toBe('console.collector.list')

    const cmdHelp = await runCli(['growth', 'diagnose', '--help'])
    expect(cmdHelp.exitCode).toBe(0)
    expect(cmdHelp.stdout).not.toContain('…')

    // Narrow terminal width wraps the last column with hanging indentation instead of truncating with `…`
    const narrow = formatHuman(growthFolded.result, { color: false, maxWidth: 88 })
    expect(narrow).not.toContain('…')
    expect(narrow).toContain('growth diagnose')
  })

  it('renders resource command table for `aisaaskit project qa` and `aisaaskit project qa --help`', async () => {
    const res1 = await runCli(['project', 'qa'])
    expect(res1.exitCode).toBe(0)
    expect(res1.stdout).toContain('aisaaskit project qa')
    expect(res1.stdout).toContain('project qa smoke')
    expect(res1.stdout.trimStart().startsWith('{')).toBe(false)

    const res2 = await runCli(['project', 'qa', '--help'])
    expect(res2.exitCode).toBe(0)
    expect(res2.stdout).toContain('project qa walkthrough')
  })

  it('renders command flags table for `aisaaskit project qa smoke --help`', async () => {
    const res = await runCli(['project', 'qa', 'smoke', '--help'])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('aisaaskit project qa smoke')
    expect(res.stdout).toContain('FLAGS')
    expect(res.stdout).toContain('--url')
    expect(res.stdout.trimStart().startsWith('{')).toBe(false)
  })

  it('renders readable checks for `aisaas doctor` and identity card for `aisaas whoami`', async () => {
    const doc = await runCli(['doctor'])
    expect(doc.stdout).toContain('AISaaS Doctor')
    expect(doc.stdout).toContain('CHECK')
    expect(doc.stdout.trimStart().startsWith('{')).toBe(false)

    const who = await runCli(['whoami'])
    expect(who.stdout).toContain('AISaaS Identity')
    expect(who.stdout).toContain('Active Env:')
    expect(who.stdout.trimStart().startsWith('{')).toBe(false)
  })

  it('preserves strict JSON envelope when `--json` is passed', async () => {
    const res = await runCli(['version', '--json'])
    expect(res.exitCode).toBe(0)
    const env = JSON.parse(res.stdout)
    expect(env.schema_version).toBe(1)
    expect(env.ok).toBe(true)
    expect(env.command_id).toBe('base.version')
  })

  it('renders dedicated readable tables for game, ml, discover, and project.runtime commands', () => {
    const makeRes = (command_id: string, data: Record<string, unknown>, verdict: 'passed' | 'failed' = 'passed') => ({
      exitCode: EXIT_CODES.OK,
      envelope: {
        schema_version: 1 as const,
        command_id,
        run_id: 'run-fmt',
        request_id: 'req-fmt',
        ok: verdict === 'passed',
        status: 'completed' as const,
        verdict,
        data,
        error: null,
        notices: [],
      },
    })

    const gameOut = formatHuman(
      makeRes('game.pack', {
        ok: true,
        slug: 'neon-runner',
        channel: 'poki',
        file_count: 14,
        bytes: 1_572_864,
        zip_bytes: 512_000,
        zip_path: '.aisaas/packages/neon-runner-poki.zip',
        violations: [],
      }),
      { color: false, maxWidth: 80 },
    )
    expect(gameOut).toContain('AISaaS Game Pack')
    expect(gameOut).toContain('neon-runner')
    expect(gameOut).toContain('1.50 MB')

    const mlOut = formatHuman(
      makeRes('ml.provider.status', {
        probed: true,
        providers: {
          together: {
            configured: false,
            missing: ['TOGETHER_API_KEY'],
            probe: { attempted: false, reachable: false, reason: 'not_configured' },
          },
          modal: {
            configured: true,
            endpoints: { train: true, quantize: true, deploy: true, inference: true },
            probe: { attempted: true, reachable: true, status: 200, latencyMs: 120 },
          },
        },
        recommended: { text_train_and_l1: 'together', grpo_and_vlm_l1_5: 'modal' },
      }),
      { color: false, maxWidth: 100 },
    )
    expect(mlOut).toContain('AISaaS ML Providers')
    expect(mlOut).toContain('PROVIDER')
    expect(mlOut).toContain('together')
    expect(mlOut).toContain('missing: TOGETHER_API_KEY')
    expect(mlOut).toContain('HTTP 200')
    expect(mlOut).toContain('120ms')
    expect(mlOut).toContain('endpoints 4/4')
    expect(mlOut).toContain('Recommended:')

    const mlJobOut = formatHuman(
      makeRes('ml.model.status', {
        jobId: 'modal-train-grpo-abc123',
        provider: 'modal',
        kind: 'train',
        stage: 'grpo',
        status: 'completed',
        checkpointUri: 'modal://volumes/aisaas-ml-models/checkpoints/modal-train-grpo-abc123',
        stubRunner: true,
      }),
      { color: false, maxWidth: 100 },
    )
    expect(mlJobOut).toContain('AISaaS ML Model Job Status')
    expect(mlJobOut).toContain('modal-train-grpo-abc123')
    expect(mlJobOut).toContain('stub_runner mode')

    const discoverOut = formatHuman(
      makeRes('discover.keywords', {
        keywords: [
          { keyword: 'ai resume checker', search_volume: 14800, keyword_difficulty: 28, cpc: 1.45, intent: 'commercial' },
        ],
      }),
      { color: false, maxWidth: 80 },
    )
    expect(discoverOut).toContain('AISaaS Keyword Metrics')
    expect(discoverOut).toContain('ai resume checker')
    expect(discoverOut).toContain('14800')

    const runtimeOut = formatHuman(
      makeRes('project.runtime', {
        env: 'production',
        since: '12h',
        health_status: 'healthy',
        warnings: [],
        workers: [
          { wrangler_config: 'wrangler.jsonc', worker_name: 'demo-prod', active_version_id: 'ver-1', deployed_at: '2026-12-27T10:00:00Z' },
        ],
        events_summary: {
          database: 'demo-db',
          table: 'events',
          qa_split_supported: true,
          total_events: 42,
          breakdown: [{ event: 'page_view', is_qa: 0, cnt: 42 }],
        },
        credits_ledger: { grants: 5, total_remaining: 500, active_reservations: 0, ledger_entries: 12 },
        webhooks: { table: 'paddle_webhook_events', total_recorded: 3 },
        alerts: [],
      }),
      { color: false, maxWidth: 80 },
    )
    expect(runtimeOut).toContain('AISaaS Project Runtime')
    expect(runtimeOut).toContain('demo-prod')
    expect(runtimeOut).toContain('page_view')
    expect(runtimeOut).toContain('Credits Ledger')
  })
})
