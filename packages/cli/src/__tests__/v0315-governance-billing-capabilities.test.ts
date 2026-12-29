import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []
afterAll(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('v0.3.15 CLI Governance: ai capabilities show/set & ai sandbox costs', () => {
  it('supports ai capabilities show/set and ai sandbox costs against Console Control API', async () => {
    let savedCap: unknown = null
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/'
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const raw = Buffer.concat(chunks).toString('utf8')

      if (url === '/v1/projects/demo-site/environments/production/ai/capabilities') {
        if (req.method === 'PUT') {
          savedCap = JSON.parse(raw)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              project_id: 'demo-site',
              env: 'production',
              configured: true,
              config: savedCap,
              updated_by: 'cli-user',
              updated_at: '2026-12-24T10:00:00.000Z',
            }),
          )
          return
        }
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              project_id: 'demo-site',
              env: 'production',
              configured: Boolean(savedCap),
              config: savedCap ?? { enabled: true, skills: [], mcp_servers: [] },
              updated_by: savedCap ? 'cli-user' : null,
              updated_at: savedCap ? '2026-12-24T10:00:00.000Z' : null,
            }),
          )
          return
        }
      }
      if (url === '/v1/projects/demo-site/environments/production/unit-economics') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            layers: {
              ai_usage_cost_usd: 5,
              llm_usage_cost_usd: 2,
              sandbox_usage_cost_usd: 3,
            },
            usage_summary: {
              sandbox: {
                exec_count: 12,
                total_duration_ms: 48000,
                cost_usd: 3,
                by_provider: [{ provider: 'e2b', model: 'firecracker', exec_count: 12, total_duration_ms: 48000, cost_usd: 3 }],
              },
            },
            negative_margin_subscribers: [{ actor_key: 'acct_1', margin_usd: -1.2 }],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${port}`
    const dir = mkdtempSync(join(tmpdir(), 'aisaas-v0315-cap-'))
    tempDirs.push(dir)
    const capFile = join(dir, 'capabilities.json')
    writeFileSync(
      capFile,
      JSON.stringify({
        enabled: true,
        skills: [{ id: 'seo-audit', url: 'https://skills.test/seo/SKILL.md', enabled: true }],
        mcp_servers: [
          { id: 'docs', name: 'Docs', url: 'https://mcp.test', auth_secret_name: 'DOCS_TOKEN', enabled: true },
        ],
        sandbox: { provider: 'e2b', pricing_usd_per_sec: 0.000014, daily_budget_usd: 10 },
      }),
      'utf8',
    )

    try {
      const setRes = await runCli([
        'console', 'ai',
        'capabilities',
        'set',
        '--project',
        'demo-site',
        '--env',
        'production',
        '--file',
        capFile,
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--json',
      ])
      expect(setRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(setRes.stdout).data.configured).toBe(true)

      const showRes = await runCli([
        'console', 'ai',
        'capabilities',
        'show',
        '--project',
        'demo-site',
        '--env',
        'production',
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--json',
      ])
      expect(showRes.exitCode).toBe(EXIT_CODES.OK)
      const showData = JSON.parse(showRes.stdout).data
      expect(showData.config.skills[0].id).toBe('seo-audit')

      const costsRes = await runCli([
        'console', 'ai',
        'sandbox',
        'costs',
        '--project',
        'demo-site',
        '--env',
        'production',
        '--url',
        baseUrl,
        '--token',
        'tok-test',
        '--json',
      ])
      expect(costsRes.exitCode).toBe(EXIT_CODES.OK)
      const costsData = JSON.parse(costsRes.stdout).data as {
        llm_usage_cost_usd: number
        sandbox_usage_cost_usd: number
        sandbox_cost_share_pct: number
        exec_count: number
      }
      expect(costsData.llm_usage_cost_usd).toBe(2)
      expect(costsData.sandbox_usage_cost_usd).toBe(3)
      expect(costsData.sandbox_cost_share_pct).toBe(60)
      expect(costsData.exec_count).toBe(12)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('scaffolds server/agent.ts with createDynamicAgentCapabilities hot-reload, dynamic sandbox pricing, and sandboxUsageToCostRecord', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aisaas-v0318-cap-scaffold-'))
    tempDirs.push(root)
    const appDir = join(root, 'cap-agent')
    const initRes = await runCli([
      'project',
      'init',
      '--template',
      'tool-first',
      '--name',
      'cap-agent',
      '--dir',
      appDir,
      '--json',
    ])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const addRes = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--sandbox-provider',
      'e2b',
      '--dir',
      appDir,
      '--json',
    ])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    const agentSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
    expect(agentSrc).toContain('createDynamicAgentCapabilities')
    expect(agentSrc).toContain('getOrCreateDynamicAgentCapabilities')
    expect(agentSrc).toContain('getOrCreateSkillRegistryFromDynamic')
    expect(agentSrc).toContain('getOrLoadMcpToolsetFromDynamic')
    expect(agentSrc).toContain('pricingUsdPerSec: capSnapshot.sandbox.pricing_usd_per_sec')
    expect(agentSrc).toContain('sandboxUsageToCostRecord')
    expect(agentSrc).toContain("capabilitiesSource: capSnapshot?.source ?? 'env_fallback'")
    expect(agentSrc).not.toContain('as never')
  })
})
