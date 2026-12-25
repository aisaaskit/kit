import { describe, expect, it, vi } from 'vitest'
import {
  createE2BSandboxAdapter,
  createSandboxTools,
  estimateSandboxExecCostUsd,
  sandboxUsageToCostRecord,
  type SandboxUsageEvent,
} from '../sandbox.js'
import { createDynamicAgentCapabilities } from '../agent-skills.js'

describe('Kit P0 Sandbox Billing Telemetry & P1 Dynamic Capabilities Resolver', () => {
  it('emits SandboxUsageEvent on bash_exec and converts to UsageCostRecord for Console', async () => {
    const events: SandboxUsageEvent[] = []
    const adapter = createE2BSandboxAdapter({
      sandboxId: 'e2b-bill-1',
      sandbox: {
        sandboxId: 'e2b-bill-1',
        commands: {
          async run() {
            await new Promise((r) => setTimeout(r, 25))
            return { exitCode: 0, stdout: 'ok', stderr: '' }
          },
        },
        files: {
          async read() {
            return ''
          },
          async write() {},
          async list() {
            return []
          },
          async exists() {
            return false
          },
          async remove() {},
        },
        async kill() {},
      },
    })

    const tools = createSandboxTools(adapter, {
      requireExecApproval: true,
      onUsage: (ev) => {
        events.push(ev)
      },
    })
    const bash = tools.find((t) => t.name === 'bash_exec')!
    await bash.execute({ command: 'echo bill' })

    expect(events).toHaveLength(1)
    expect(events[0]?.provider).toBe('e2b')
    expect(events[0]?.billedSeconds).toBeGreaterThanOrEqual(1)
    expect(events[0]?.estimatedCostUsd).toBeGreaterThan(0)

    const rec = sandboxUsageToCostRecord(events[0]!, {
      projectId: 'my-site',
      env: 'production',
      actorKey: 'acct_1',
    })
    expect(rec.feature).toBe('sandbox_exec')
    expect(rec.provider).toBe('e2b')
    expect(rec.tokens_in).toBe(0)
    expect(rec.cost_usd).toBe(events[0]!.estimatedCostUsd)

    const custom = estimateSandboxExecCostUsd('http-runner', 4500, 0.0001)
    expect(custom.billedSeconds).toBe(5)
    expect(custom.estimatedCostUsd).toBeCloseTo(0.0005, 6)
  })

  it('fetches dynamic Skills, MCP servers (with env secret header binding), and Sandbox policy from Console with TTL cache', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          configured: true,
          updated_at: '2026-12-24T10:00:00.000Z',
          config: {
            enabled: true,
            skills: [
              { id: 'seo', url: 'https://skills.test/seo/SKILL.md', enabled: true },
              { id: 'disabled-one', url: 'https://skills.test/off/SKILL.md', enabled: false },
            ],
            mcp_servers: [
              {
                id: 'stripe',
                name: 'Stripe MCP',
                url: 'https://mcp.stripe.test',
                auth_secret_name: 'MCP_SECRET_STRIPE',
                enabled: true,
              },
            ],
            sandbox: {
              provider: 'e2b',
              pricing_usd_per_sec: 0.000014,
              daily_budget_usd: 15,
              destroy_after_batch: true,
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const resolver = createDynamicAgentCapabilities({
      projectId: 'demo',
      environment: 'production',
      dashboardUrl: 'https://console.example.com',
      dashboardToken: 'tok-123',
      env: { MCP_SECRET_STRIPE: 'secret-runtime-val' },
      fetchImpl: fetchMock as unknown as typeof fetch,
      ttlMs: 60_000,
    })

    const first = await resolver.resolve()
    const second = await resolver.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(first.source).toBe('console')
    expect(first.skills.map((s) => s.id)).toEqual(['seo'])
    expect(first.mcpServers[0]?.headers?.Authorization).toBe('Bearer secret-runtime-val')
    expect(first.sandbox.provider).toBe('e2b')
    expect(second).toEqual(first)
  })
})
