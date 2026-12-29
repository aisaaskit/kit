import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  consoleFetchJson,
  formatPlanOrCreditGateError,
  resolveConsoleConnection,
  runCli,
} from '../index.js'

const tempDirs: string[] = []
const ENV_KEYS = [
  'XDG_CONFIG_HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_CONTEXT',
  'AISAAS_WORKSPACE',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
] as const

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const SECRET_TOKEN = 'tok_live_billing_test_secret_424242'

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.XDG_CONFIG_HOME = makeTempDir('aisaas-xdg-billing-')
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const key of ENV_KEYS) {
    const val = savedEnv[key]
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function seedProfile(opts?: {
  name?: string
  url?: string
  token?: string
  workspace?: string
  env?: 'production' | 'sandbox'
}): Promise<void> {
  const args = [
    'console',
    'profile',
    'add',
    opts?.name ?? 'prod',
    '--url',
    opts?.url ?? 'https://console.example.test',
    '--token',
    opts?.token ?? SECRET_TOKEN,
    '--use',
    '--json',
  ]
  if (opts?.workspace) args.push('--workspace', opts.workspace)
  if (opts?.env) args.push('--env', opts.env)
  const res = await runCli(args)
  expect(res.exitCode).toBe(EXIT_CODES.OK)
}

describe('Commercial workspace billing, plan/credit gates & qa seo human tip', () => {
  describe('1. aisaaskit workspace billing [--workspace <id>] [--env sandbox|production] [--json]', () => {
    it('fetches GET /v1/console/billing/plans, passes ?workspace=<id> when specified, and formats both JSON and human output', async () => {
      await seedProfile({ workspace: 'ws_default_ctx' })

      const seenRequests: Array<{ url: string; auth: string | null; wsHeader: string | null }> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          const headers = new Headers(init?.headers)
          seenRequests.push({
            url,
            auth: headers.get('authorization'),
            wsHeader: headers.get('x-workspace-id'),
          })
          return jsonResponse({
            workspace_id: 'ws_acme',
            plan: {
              id: 'pro_indie',
              name: 'Pro Indie',
              status: 'active',
              interval: 'month',
              current_period_end: '2027-01-26T00:00:00Z',
            },
            quotas: {
              apps: { used: 3, limit: 10 },
              seats: { used: 2, limit: 5 },
              monthly_events: { used: 42500, limit: 250000 },
            },
            patrol_credits: {
              balance: 175,
              monthly_included: 200,
              used_this_period: 25,
            },
          })
        }),
      )

      // 1a. Explicit --workspace + --env production + --json
      const jsonRes = await runCli([
        'console', 'workspace',
        'billing',
        '--workspace',
        'ws_acme',
        '--env',
        'production',
        '--json',
      ])
      expect(jsonRes.exitCode).toBe(EXIT_CODES.OK)
      expect(jsonRes.stdout).not.toContain(SECRET_TOKEN)

      const envJson = JSON.parse(jsonRes.stdout)
      expect(envJson.ok).toBe(true)
      expect(envJson.command_id).toBe('console.workspace.billing')
      expect(envJson.data).toMatchObject({
        workspace_id: 'ws_acme',
        env: 'production',
        plan: {
          id: 'pro_indie',
          name: 'Pro Indie',
          status: 'active',
          interval: 'month',
        },
        quotas: {
          apps: { used: 3, limit: 10 },
          seats: { used: 2, limit: 5 },
          monthly_events: { used: 42500, limit: 250000 },
        },
        patrol_credits: {
          balance: 175,
          monthly_included: 200,
          used_this_period: 25,
        },
        billing_url: 'https://console.example.test/access?tab=billing',
        upgrade_url: 'https://console.example.test/access?tab=billing',
      })

      expect(seenRequests[0]).toEqual({
        url: 'https://console.example.test/v1/console/billing/plans?workspace=ws_acme',
        auth: `Bearer ${SECRET_TOKEN}`,
        wsHeader: 'ws_acme',
      })

      // 1b. Without --workspace -> omits query param, still attaches active context header, renders human summary
      const humanRes = await runCli(['console', 'workspace', 'billing'])
      expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seenRequests[1]?.url).toBe('https://console.example.test/v1/console/billing/plans')
      expect(seenRequests[1]?.wsHeader).toBe('ws_default_ctx')
      expect(humanRes.stdout).toContain('AISaaS Workspace Billing')
      expect(humanRes.stdout).toContain('Pro Indie')
      expect(humanRes.stdout).toContain('active')
      expect(humanRes.stdout).toContain('3 / 10')
      expect(humanRes.stdout).toContain('2 / 5')
      expect(humanRes.stdout).toContain('42,500 / 250,000')
      expect(humanRes.stdout).toContain('175 balance (200 / mo included)')
      expect(humanRes.stdout).toContain('https://console.example.test/access?tab=billing')
      expect(humanRes.stdout).not.toContain(SECRET_TOKEN)
    })

    it('normalizes flat Console billing/plans payloads and supports --env sandbox', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          expect(String(input)).toBe('https://sandbox.example.test/v1/console/billing/plans')
          return jsonResponse({
            workspace_id: 'ws_studio',
            current_plan: 'studio_fleet',
            subscription_status: 'trialing',
            apps_used: 8,
            apps_limit: 50,
            seats_used: 6,
            seats_limit: 20,
            monthly_events_used: 120000,
            monthly_events_limit: 1000000,
            patrol_credits_balance: 950,
            monthly_patrol_credits: 1000,
          })
        }),
      )

      const res = await runCli([
        'console', 'workspace',
        'billing',
        '--env',
        'sandbox',
        '--url',
        'https://sandbox.example.test',
        '--token',
        SECRET_TOKEN,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(res.stdout)
      expect(parsed.data).toMatchObject({
        workspace_id: 'ws_studio',
        env: 'sandbox',
        plan: { id: 'studio_fleet', name: 'Studio Fleet', status: 'trialing' },
        quotas: {
          apps: { used: 8, limit: 50 },
          seats: { used: 6, limit: 20 },
          monthly_events: { used: 120000, limit: 1000000 },
        },
        patrol_credits: { balance: 950, monthly_included: 1000 },
        billing_url: 'https://sandbox.example.test/access?tab=billing',
      })
    })
  })

  describe('2. Unified 402 insufficient_patrol_credits & 403 plan_upgrade_required / plan_quota_exceeded formatting', () => {
    it('formats 402 insufficient_patrol_credits with balance, required_credits, plans & default upgrade_url', () => {
      const err = formatPlanOrCreditGateError({
        status: 402,
        consoleUrl: 'https://console.example.test',
        endpoint: '/v1/patrol/run',
        env: 'production',
        body: {
          error: 'insufficient_patrol_credits',
          message: 'Not enough Patrol credits to start this sweep.',
          current_plan: 'hobby',
          required_plan: 'pro_indie',
          balance: 5,
          required_credits: 25,
        },
      })

      expect(err).not.toBeNull()
      expect(err!.code).toBe('INSUFFICIENT_PATROL_CREDITS')
      expect(err!.exitCode).toBe(EXIT_CODES.BUDGET_EXCEEDED)
      expect(err!.hint).toContain('https://console.example.test/access?tab=billing')
      expect(err!.details).toMatchObject({
        status: 402,
        required_plan: 'pro_indie',
        current_plan: 'hobby',
        balance: 5,
        required_credits: 25,
        upgrade_url: 'https://console.example.test/access?tab=billing',
      })
    })

    it('formats 403 plan_upgrade_required and 403 plan_quota_exceeded while leaving regular RBAC 403 untouched', () => {
      const upgradeErr = formatPlanOrCreditGateError({
        status: 403,
        consoleUrl: 'https://console.example.test',
        endpoint: '/v1/control/agents',
        env: 'production',
        body: {
          error: 'plan_upgrade_required',
          message: 'Multi-agent fleet control requires Studio Fleet.',
          current_plan: 'pro_indie',
          required_plan: 'studio_fleet',
          upgrade_url: '/access?tab=billing&target=studio_fleet',
        },
      })
      expect(upgradeErr).not.toBeNull()
      expect(upgradeErr!.code).toBe('PLAN_UPGRADE_REQUIRED')
      expect(upgradeErr!.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(upgradeErr!.details).toMatchObject({
        required_plan: 'studio_fleet',
        current_plan: 'pro_indie',
        balance: null,
        required_credits: null,
        upgrade_url: 'https://console.example.test/access?tab=billing&target=studio_fleet',
      })
      expect(upgradeErr!.hint).toContain(
        'https://console.example.test/access?tab=billing&target=studio_fleet',
      )

      const quotaErr = formatPlanOrCreditGateError({
        status: 403,
        consoleUrl: 'https://console.example.test',
        endpoint: '/v1/control/projects',
        body: {
          code: 'plan_quota_exceeded',
          current_plan: 'hobby',
          required_plan: 'pro_indie',
          quota: 'apps',
          used: 1,
          limit: 1,
        },
      })
      expect(quotaErr).not.toBeNull()
      expect(quotaErr!.code).toBe('PLAN_QUOTA_EXCEEDED')
      expect(quotaErr!.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(quotaErr!.details).toMatchObject({
        required_plan: 'pro_indie',
        current_plan: 'hobby',
        quota: 'apps',
        used: 1,
        limit: 1,
        upgrade_url: 'https://console.example.test/access?tab=billing',
      })

      // Regular RBAC 403 must return null so authForbiddenError keeps handling it
      const rbac403 = formatPlanOrCreditGateError({
        status: 403,
        consoleUrl: 'https://console.example.test',
        body: { error: 'forbidden', message: 'Workspace owner role required.' },
      })
      expect(rbac403).toBeNull()
    })

    it('surfaces 402 insufficient_patrol_credits & 403 plan_upgrade_required across consoleFetchJson, growth, ticket, and cluster clients', async () => {
      // A. consoleFetchJson -> 402 insufficient_patrol_credits
      const conn = resolveConsoleConnection({
        url: 'https://console.example.test',
        token: SECRET_TOKEN,
        targetEnv: 'production',
      })
      await expect(
        consoleFetchJson(conn, '/v1/patrol/run', {
          method: 'POST',
          body: { target: 'demo' },
          maxRetries: 0,
          fetchImpl: async () =>
            jsonResponse(
              {
                error: 'insufficient_patrol_credits',
                current_plan: 'hobby',
                required_plan: 'pro_indie',
                balance: 0,
                required_credits: 10,
              },
              402,
            ),
        }),
      ).rejects.toMatchObject({
        code: 'INSUFFICIENT_PATROL_CREDITS',
        exitCode: EXIT_CODES.BUDGET_EXCEEDED,
        details: {
          current_plan: 'hobby',
          required_plan: 'pro_indie',
          balance: 0,
          required_credits: 10,
          upgrade_url: 'https://console.example.test/access?tab=billing',
        },
      })

      // B. growth diagnose -> 402 insufficient_patrol_credits (DashboardHttpError path)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse(
            {
              error: 'insufficient_patrol_credits',
              message: 'GEO check requires 15 credits.',
              current_plan: 'hobby',
              required_plan: 'pro_indie',
              balance: 2,
              required_credits: 15,
            },
            402,
          ),
        ),
      )
      const growth402 = await runCli([
        'growth',
        'diagnose',
        '--project',
        'demo',
        '--url',
        'https://console.example.test',
        '--token',
        SECRET_TOKEN,
        '--json',
      ])
      expect(growth402.exitCode).toBe(EXIT_CODES.BUDGET_EXCEEDED)
      const growthErr = JSON.parse(growth402.stdout).error
      expect(growthErr.code).toBe('INSUFFICIENT_PATROL_CREDITS')
      expect(growthErr.details).toMatchObject({
        current_plan: 'hobby',
        required_plan: 'pro_indie',
        balance: 2,
        required_credits: 15,
        upgrade_url: 'https://console.example.test/access?tab=billing',
      })

      // C. ops ticket list -> 403 plan_upgrade_required (TicketHttpError path)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse(
            {
              error: 'plan_upgrade_required',
              message: 'Upgrade to Pro Indie for shared ticket queues.',
              current_plan: 'hobby',
              required_plan: 'pro_indie',
            },
            403,
          ),
        ),
      )
      const ticket403 = await runCli([
        'ops',
        'ticket',
        'list',
        '--env',
        'production',
        '--url',
        'https://console.example.test',
        '--token',
        SECRET_TOKEN,
        '--json',
      ])
      expect(ticket403.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      const ticketErr = JSON.parse(ticket403.stdout).error
      expect(ticketErr.code).toBe('PLAN_UPGRADE_REQUIRED')
      expect(ticketErr.details).toMatchObject({
        current_plan: 'hobby',
        required_plan: 'pro_indie',
        upgrade_url: 'https://console.example.test/access?tab=billing',
      })

      // D. Human mode for ops cluster status -> 403 plan_upgrade_required surfaces upgrade_url in hint
      const cluster403Human = await runCli([
        'ops',
        'cluster',
        'status',
        '--env',
        'production',
        '--url',
        'https://console.example.test',
        '--token',
        SECRET_TOKEN,
      ])
      expect(cluster403Human.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(cluster403Human.stdout).toContain('PLAN_UPGRADE_REQUIRED')
      expect(cluster403Human.stdout).toContain('https://console.example.test/access?tab=billing')
    })
  })

  describe('3. Subtle human-only footer tip on aisaaskit qa seo --url <url>', () => {
    it('keeps --json 100% pure JSON while human output appends the concise weekly monitoring tip', async () => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (u.pathname === '/robots.txt') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('User-agent: *\nAllow: /\nUser-agent: OAI-SearchBot\nAllow: /\nUser-agent: ClaudeBot\nAllow: /\nUser-agent: PerplexityBot\nAllow: /\n')
          return
        }
        if (u.pathname === '/llms.txt') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('# Example Tool\n> Fast online utility\n\n## Core Pages\n- [Home](/): Main workspace\n')
          return
        }
        if (u.pathname === '/sitemap.xml') {
          res.writeHead(200, { 'content-type': 'application/xml' })
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://127.0.0.1:${(server.address() as AddressInfo).port}/</loc></url></urlset>`,
          )
          return
        }
        const port = (server.address() as AddressInfo).port
        if (u.pathname === '/broken') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html><head><title>x</title></head><body>hi</body></html>')
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Example SEO/GEO Ready Tool Page For Verification</title>
  <meta name="description" content="A complete example description for verifying live URL SEO and GEO audit output formatting." />
  <meta name="robots" content="index,follow,max-image-preview:large" />
  <link rel="canonical" href="http://127.0.0.1:${port}/" />
  <meta property="og:image" content="http://127.0.0.1:${port}/og.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <link rel="icon" href="/favicon.svg" />
</head>
<body>
  <main>
    <h1>Example SEO/GEO Ready Tool</h1>
    <p>This page provides immediate server-rendered content and clear structured data for live URL audits across search engines and AI answer engines.</p>
    <table><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Local CLI</td><td>$0</td></tr></tbody></table>
  </main>
</body>
</html>`)
      })

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      const port = (server.address() as AddressInfo).port
      const liveUrl = `http://127.0.0.1:${port}/`

      try {
        // --json must remain 100% pure JSON with zero extra lines and no tip text
        const jsonRes = await runCli(['project', 'qa', 'seo', '--url', liveUrl, '--json'])
        expect(() => JSON.parse(jsonRes.stdout)).not.toThrow()
        expect(jsonRes.stdout.trim().split('\n')).toHaveLength(1)
        expect(jsonRes.stdout).not.toContain('https://aisaaskit.app/pricing')
        expect(jsonRes.stdout).not.toContain('Monitor this URL weekly')

        // Human output must include the concise 1-line footer tip (both passing and failing)
        const humanRes = await runCli(['project', 'qa', 'seo', '--url', liveUrl])
        expect(humanRes.stdout).toContain(
          'Tip: Monitor this URL weekly across ChatGPT, Claude & Perplexity → https://aisaaskit.app/pricing',
        )
        expect(humanRes.stdout.trimStart().startsWith('{')).toBe(false)

        // Failing live URL also keeps --json pure and shows footer tip in human mode
        const brokenUrl = `http://127.0.0.1:${port}/broken`
        const brokenJson = await runCli(['project', 'qa', 'seo', '--url', brokenUrl, '--json'])
        expect(brokenJson.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        expect(() => JSON.parse(brokenJson.stdout)).not.toThrow()
        expect(brokenJson.stdout.trim().split('\n')).toHaveLength(1)
        expect(brokenJson.stdout).not.toContain('https://aisaaskit.app/pricing')

        const brokenHuman = await runCli(['project', 'qa', 'seo', '--url', brokenUrl])
        expect(brokenHuman.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        expect(brokenHuman.stdout).toContain(
          'Tip: Monitor this URL weekly across ChatGPT, Claude & Perplexity → https://aisaaskit.app/pricing',
        )
      } finally {
        server.close()
      }
    })
  })
})
