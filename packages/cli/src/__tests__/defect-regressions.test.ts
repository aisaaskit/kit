import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { resolveTemplatesDir } from '../core/constants.js'
import { formatHuman } from '../core/format.js'
import { createCliRuntime, runCli } from '../index.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import { runGoogleSuggest } from '../services/discover/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('End-to-end SaaS audit defect regressions', () => {
  it('falls back to DuckDuckGo autocomplete when Google Suggest returns empty', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('suggestqueries.google.com')) {
        return new Response(JSON.stringify(['webhook validator', []]), { status: 200 })
      }
      if (url.includes('duckduckgo.com/ac/')) {
        return new Response(
          JSON.stringify(['webhook validator', ['webhook validator online', 'webhook signature checker']]),
          { status: 200 },
        )
      }
      return new Response('', { status: 404 })
    }
    const res = await runGoogleSuggest('webhook validator', { fetchImpl: mockFetch })
    expect(res.count).toBe(2)
    expect(res.suggestions.map((s) => s.keyword)).toEqual([
      'webhook validator online',
      'webhook signature checker',
    ])
  })

  it('verifies ai capability as installed when @aisaaskit/kit AiRouter/runFourTierRoute is wired in server/', () => {
    const dir = makeTempDir('aisaas-cap-ai-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    writeFileSync(join(dir, 'server', 'index.ts'), 'export const ok = true\n', 'utf8')
    const missingRes = capabilityReport(dir, 'ai')
    expect(missingRes.state).toBe('declared')
    expect(missingRes.missing.length).toBeGreaterThan(0)

    writeFileSync(
      join(dir, 'server', 'ai.ts'),
      "import { ai } from '@aisaaskit/kit'\nexport const r = ai.runFourTierRoute\n",
      'utf8',
    )
    const installedRes = capabilityReport(dir, 'ai')
    expect(installedRes.state).toBe('installed')
    expect(installedRes.missing).toHaveLength(0)
  })

  it('formats plugin.verify payload and app.graph.query nested edge/node columns readably', () => {
    const pluginOut = formatHuman(
      {
        exitCode: EXIT_CODES.OK,
        envelope: {
          schema_version: 1,
          command_id: 'plugin.list',
          run_id: 'run-1',
          request_id: 'req-1',
          ok: true,
          status: 'completed',
          verdict: 'passed',
          data: {
            verified: true,
            loaded: [
              { plugin_id: 'aisaaskit-plugin-game', service: 'game', version: '0.1.0', command_count: 8, status: 'loaded' },
              { plugin_id: 'aisaaskit-plugin-ml', service: 'ml', version: '0.1.0', command_count: 10, status: 'loaded' },
            ],
            rejected: [],
          },
          error: null,
          notices: [],
        },
      },
      { color: false },
    )
    expect(pluginOut).toContain('2/2 loaded')
    expect(pluginOut).toContain('aisaaskit-plugin-game')
    expect(pluginOut).not.toContain('0/0 loaded')

    const graphOut = formatHuman(
      {
        exitCode: EXIT_CODES.OK,
        envelope: {
          schema_version: 1,
          command_id: 'project.graph.query',
          run_id: 'run-2',
          request_id: 'req-2',
          ok: true,
          status: 'completed',
          verdict: 'not_applicable',
          data: {
            node: { id: 'page:/', kind: 'page', name: '/' },
            outgoing: [
              {
                edge: { kind: 'calls', from: 'page:/', to: 'action:sdk_inspect', confidence: 'exact' },
                node: { id: 'action:sdk_inspect', kind: 'action', name: 'sdk_inspect' },
              },
            ],
          },
          error: null,
          notices: [],
        },
      },
      { color: false },
    )
    expect(graphOut).toContain('calls: page:/ -> action:sdk_inspect')
    expect(graphOut).toContain('action:sdk_inspect (action)')
    expect(graphOut).not.toContain('{4 fields}')
  })

  it('allows qa walkthrough --journey <yaml-id> without forcing tests/business.mjs browser guard', async () => {
    const workDir = makeTempDir('aisaas-wt-yaml-')
    const appDir = join(workDir, 'wt-demo')
    const initRes = await runCli(
      ['project', 'init', 'WT Demo', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const wtRes = await runCli(
      ['project', 'qa', 'walkthrough', '--dir', appDir, '--journey', 'core-tool', '--json'],
      { cwd: workDir },
    )
    expect(wtRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(wtRes.stdout)
    expect(parsed.data.journeys.some((j: { id: string }) => j.id === 'core-tool-journey')).toBe(true)
  })

  it('forwards --note and --author on ticket.close (including fallback comment), exposes rejected status, and aligns act-* prefix', async () => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      calls.push({ method, url, body })

      if (method === 'PATCH' && url.endsWith('/v1/control/tickets/TK-42')) {
        return new Response(
          JSON.stringify({ ticket_id: 'TK-42', status: 'rejected' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (method === 'POST' && url.endsWith('/v1/control/tickets/TK-42/comments')) {
        return new Response(
          JSON.stringify({ ok: true, comment_id: 'cmt-99' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (method === 'POST' && /\/v1\/control\/action-center\/[^/]+\/dismiss$/.test(url)) {
        return new Response(
          JSON.stringify({ ok: true, item_id: body.item_id, status: 'dismissed' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    })

    const closeRes = await runCli([
      'ops',
      'ticket',
      'close',
      'TK-42',
      '--env',
      'sandbox',
      '--reason',
      'dismissed',
      '--note',
      'Duplicate of TK-40',
      '--author',
      'qa-bot',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(closeRes.exitCode).toBe(EXIT_CODES.OK)
    const closeData = JSON.parse(closeRes.stdout).data as Record<string, unknown>
    expect(closeData.status).toBe('rejected')
    expect(closeData.note).toBe('Duplicate of TK-40')
    expect(closeData.author).toBe('qa-bot')
    expect(closeData.note_recorded).toBe(true)

    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      url: 'https://dash.test/v1/control/tickets/TK-42',
      body: {
        status: 'rejected',
        reason: 'dismissed',
        note: 'Duplicate of TK-40',
        author: 'qa-bot',
      },
    })
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: 'https://dash.test/v1/control/tickets/TK-42/comments',
      body: {
        author: 'qa-bot',
        author_id: 'qa-bot',
        body: 'Duplicate of TK-40',
      },
    })

    // Both act-* and act_* action-center IDs route to /action-center/dismiss
    for (const actId of ['act-a3e12e5914c2', 'act_legacy01']) {
      const actRes = await runCli([
        'ops',
        'ticket',
        'close',
        actId,
        '--env',
        'sandbox',
        '--reason',
        'dismissed',
        '--note',
        'Expected noise',
        '--url',
        'https://dash.test',
        '--token',
        'tok-test',
        '--json',
      ])
      expect(actRes.exitCode).toBe(EXIT_CODES.OK)
    }

    // Schema assertions: rejected in ticket.list status enum, act-* / act-01 in ticket.close spec
    const { registry } = createCliRuntime({ cwd: '/tmp' })
    const listSpec = registry.listAll().find((e) => e.spec.id === 'ops.ticket.list')?.spec
    const statusProp = (listSpec?.inputSchema?.properties as Record<string, { enum?: string[]; description?: string }>)?.status
    expect(statusProp?.enum).toContain('rejected')
    expect(statusProp?.description).toContain('rejected')

    const closeSpec = registry.listAll().find((e) => e.spec.id === 'ops.ticket.close')?.spec
    expect(closeSpec?.summary).toContain('act-*')
    expect(closeSpec?.examples?.some((ex) => ex.includes('act-01'))).toBe(true)
    expect(closeSpec?.examples?.some((ex) => ex.includes('act_01'))).toBe(false)
  })

  it('normalizes growth.breakdown --by error to unified { by, window_days, rows } while preserving days & open_findings', async () => {
    const sampleFindings = [
      { id: 'err-1', message: 'Unhandled TypeError in /api/export', count: 4 },
      { id: 'err-2', message: 'D1_BUSY timeout', count: 2 },
    ]
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/errors?')) {
        return new Response(
          JSON.stringify({ days: 7, open_findings: sampleFindings }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/mcp?')) {
        return new Response(
          JSON.stringify({ days: 7, tools: [{ name: 'analyze', calls: 12 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    })

    const errRes = await runCli([
      'growth',
      'breakdown',
      '--project',
      'demo-app',
      '--by',
      'error',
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
    expect(errRes.exitCode).toBe(EXIT_CODES.OK)
    const errData = JSON.parse(errRes.stdout).data as Record<string, unknown>
    expect(errData.by).toBe('error')
    expect(errData.window_days).toBe(7)
    expect(errData.days).toBe(7)
    expect(errData.open_findings).toEqual(sampleFindings)
    expect(errData.rows).toEqual(sampleFindings.map((item) => ({ ...item, source: 'open_findings' })))

    const mcpRes = await runCli([
      'growth',
      'breakdown',
      '--project',
      'demo-app',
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
    const mcpData = JSON.parse(mcpRes.stdout).data as Record<string, unknown>
    expect(mcpData.by).toBe('mcp')
    expect(mcpData.window_days).toBe(7)
    expect(mcpData.rows).toEqual([{ name: 'analyze', calls: 12 }])
  })

  it('ignores QA walkthrough artifacts and local sqlite/backups in template .gitignore files and forwards server events in tool-first workspace.ts', () => {
    const templatesDir = resolveTemplatesDir()
    const requiredIgnores = [
      '.aisaas/screenshots*',
      '.aisaas/walkthrough*',
      '.aisaas/local.sqlite',
      '.aisaas/local.sqlite-*',
      '.aisaas/backups/',
    ]
    for (const tpl of ['tool-first', 'game-portal'] as const) {
      const gitignorePath = resolve(templatesDir, tpl, '.gitignore')
      const lines = readFileSync(gitignorePath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      for (const pattern of requiredIgnores) {
        expect(lines, `${tpl}/.gitignore missing ${pattern}`).toContain(pattern)
      }
      expect(new Set(lines).size, `${tpl}/.gitignore has duplicate entries`).toBe(lines.length)
    }

    const workspaceSrc = readFileSync(
      resolve(templatesDir, 'tool-first', 'server', 'workspace.ts'),
      'utf8',
    )
    expect(workspaceSrc).toContain('createDashboardEventForwarder')
    expect(workspaceSrc).toContain('AISAAS_DASHBOARD_TOKEN')
    expect(workspaceSrc).toContain('DASHBOARD_API_TOKEN')
    expect(workspaceSrc).toContain('forwardInBackground')
  })
})
