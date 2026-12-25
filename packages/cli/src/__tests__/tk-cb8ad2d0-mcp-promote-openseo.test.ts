import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'
import {
  analyzePromotionGap,
  CURATED_PROMOTE_DIRECTORY,
  type PromoteAppContext,
} from '../services/promote.js'
import { runMcpComplianceProbe } from '../services/qa.js'
import { executeOpenSeoRun } from '../services/openseo-run.js'

describe('TK-cb8ad2d0ad40: qa mcp registry slug, promote gap free-tier, and growth openseo run', () => {
  describe('1. qa mcp canonical Registry slug alignment & Glama schema check', () => {
    function makeMockMcpFetch(opts: {
      serverCard?: Record<string, unknown> | null
      glama?: Record<string, unknown> | null
      serverInfoName?: string
    }): typeof fetch {
      return (async (input, init) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (method === 'GET' && url.endsWith('/.well-known/mcp/server-card.json')) {
          return opts.serverCard
            ? Response.json(opts.serverCard, { status: 200 })
            : new Response('not found', { status: 404 })
        }
        if (method === 'GET' && url.endsWith('/.well-known/glama.json')) {
          return opts.glama
            ? Response.json(opts.glama, { status: 200 })
            : new Response('not found', { status: 404 })
        }
        const msg = JSON.parse(String(init?.body ?? '{}')) as { id?: unknown; method?: string }
        if (msg.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: opts.serverInfoName ?? 'com.rankcraft/rankcraft-mcp', version: '1.0.0' },
            },
          })
        }
        if (msg.method === 'notifications/initialized') {
          return msg.id === undefined
            ? new Response(null, { status: 202 })
            : Response.json({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
        if (msg.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'clean_list' }] } })
        }
        if (msg.method === 'prompts/list') return Response.json({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } })
        if (msg.method === 'resources/list') return Response.json({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } })
        if (msg.method === 'resources/templates/list') return Response.json({ jsonrpc: '2.0', id: msg.id, result: { resourceTemplates: [] } })
        if (msg.method === 'ping') return Response.json({ jsonrpc: '2.0', id: msg.id, result: {} })
        if (msg.method === 'tools/call') {
          return Response.json({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: '{"ok":true}' }] },
          })
        }
        return Response.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
      }) as typeof fetch
    }

    it('passes when canonical reverse-DNS slug & Glama claim schema align with host', async () => {
      const report = await runMcpComplianceProbe('https://rankcraft.com/api/mcp', {
        registrySlug: 'com.rankcraft/rankcraft-mcp',
        fetchImpl: makeMockMcpFetch({
          serverCard: { name: 'com.rankcraft/rankcraft-mcp', version: '1.0.0' },
          glama: { claim: 'claim_tok_123', $schema: 'https://glama.ai/mcp/schemas/connector.json' },
        }),
      })
      expect(report.passed).toBe(true)
      expect(report.registry_slug).toBe('com.rankcraft/rankcraft-mcp')
      expect(report.checks.find((c) => c.id === 'mcp.registry_slug_alignment')?.passed).toBe(true)
      expect(report.checks.find((c) => c.id === 'mcp.glama_claim_schema')?.passed).toBe(true)
    })

    it('fails when observed or expected Registry slug mismatches host domain', async () => {
      const report = await runMcpComplianceProbe('https://rankcraft.com/api/mcp', {
        fetchImpl: makeMockMcpFetch({
          serverCard: { name: 'com.wrongdomain/rankcraft-mcp', version: '1.0.0' },
          serverInfoName: 'com.wrongdomain/rankcraft-mcp',
          glama: { maintainers: ['legacy'], $schema: 'https://glama.ai/mcp/schemas/connector.json' },
        }),
      })
      expect(report.passed).toBe(false)
      expect(report.checks.find((c) => c.id === 'mcp.registry_slug_alignment')?.passed).toBe(false)
      const glamaCheck = report.checks.find((c) => c.id === 'mcp.glama_claim_schema')
      expect(glamaCheck?.severity).toBe('warning')
      expect(glamaCheck?.passed).toBe(false)
    })
  })

  describe('2. growth promote gap free-tier constraints & --free-only filtering', () => {
    it('populates free_tier_constraint, auth_gate, and tagline_max_chars on curated targets', () => {
      const byId = new Map(CURATED_PROMOTE_DIRECTORY.map((e) => [e.id, e]))
      expect(byId.get('extensionlaunch')?.free_tier_constraint).toMatch(/1\/day/i)
      expect(byId.get('extensionlaunch')?.auth_gate).toBe('facebook_share')
      expect(byId.get('microlaunch')?.cost).toBe('paid')
      expect(byId.get('microlaunch')?.auth_gate).toBe('paid_only')
      expect(byId.get('uneed')?.free_tier_constraint).toMatch(/1 active product/i)
      expect(byId.get('peerlist')?.tagline_max_chars).toBe(60)
      expect(byId.get('peerlist')?.auth_gate).toBe('profile_verification')
      expect(byId.get('saashub')?.auth_gate).toBe('cloudflare_challenge')
    })

    it('filters out paid-only and unreliable free-tier targets when freeOnly=true', async () => {
      const app: PromoteAppContext = {
        app_id: 'rankcraft',
        name: 'RankCraft',
        domain: 'rankcraft.com',
        base_url: 'https://rankcraft.com',
        site_type: 'tool',
        tagline: 'Privacy-first B2B list studio',
        summary: 'Clean and verify CSV lead lists',
        key_routes: ['/'],
        og_image_url: null,
        pricing_url: 'https://rankcraft.com/pricing',
        has_free_tier: true,
        has_mcp: true,
        has_extension: true,
      }

      const full = await analyzePromotionGap({ app, existingAssets: [] })
      const freeOnly = await analyzePromotionGap({ app, existingAssets: [], freeOnly: true })

      expect(full.missing_targets.some((t) => t.id === 'microlaunch')).toBe(true)
      expect(full.missing_targets.some((t) => t.id === 'extensionlaunch')).toBe(true)

      expect(freeOnly.free_only).toBe(true)
      expect(freeOnly.missing_targets.some((t) => t.id === 'microlaunch')).toBe(false)
      expect(freeOnly.missing_targets.some((t) => t.id === 'extensionlaunch')).toBe(false)
      expect(freeOnly.missing_targets.some((t) => t.id === 'peerlist')).toBe(true)
      expect(freeOnly.excluded_by_free_only?.map((e) => e.id).sort()).toEqual([
        'extensionlaunch',
        'microlaunch',
      ])
    })
  })

  describe('3. growth openseo run with cost preview and budget guard', () => {
    function makeOpenSeoFetch(calls: Array<{ tool: string; args: Record<string, unknown> }>): typeof fetch {
      return (async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        const tool = body.params?.name ?? ''
        const args = body.params?.arguments ?? {}
        calls.push({ tool, args })

        if (tool === 'list_projects') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                projects: [{ id: '47ebe087-0000-4000-8000-000000000001', domain: 'rankcraft.com' }],
              },
            },
          })
        }
        if (tool === 'estimate_ai_visibility_cost') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                status: 'success',
                data: {
                  promptCount: 10,
                  engineCount: 5,
                  observations: 50,
                  costUsd: 0.024,
                  runNowCostUsd: 0.036,
                  runNowCostCredits: 4,
                  currency: 'USD',
                  warnings: [],
                },
              },
            },
          })
        }
        if (tool === 'run_ai_visibility_check') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                status: 'success',
                data: {
                  id: 'run-aivis-001',
                  status: 'queued',
                  trigger: 'manual',
                  expected: 50,
                  completed: 0,
                  failed: 0,
                  pending: 50,
                  pollAfterSeconds: 15,
                },
                meta: { creditsCharged: 4, creditsRemaining: 996 },
              },
            },
          })
        }
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `Unknown tool: ${tool}` } })
      }) as typeof fetch
    }

    it('previews exact ~$0.036 cost in --dry-run without triggering a paid run', async () => {
      const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
      const res = await executeOpenSeoRun(
        {
          projectId: 'rankcraft',
          domain: 'rankcraft.com',
          env: 'production',
          dryRun: true,
        },
        {
          fetchImpl: makeOpenSeoFetch(calls),
          resolveVaultImpl: async () => ({
            ok: true,
            source: 'credential_vault',
            count: 1,
            credentials: {
              openseo_api_key: {
                cred_key: 'openseo_api_key',
                source: 'database',
                status: 'active',
                payload: { value: 'oseo_test_key', base_url: 'https://openseo.test' },
                env_vars: {},
              },
            },
            env_vars: {},
          }),
        },
      )

      expect(res.dry_run).toBe(true)
      expect(res.triggered).toBe(false)
      expect(res.status).toBe('dry_run_preview')
      expect(res.cost_preview.estimated_total_usd).toBe(0.036)
      expect(res.cost_preview.ai_visibility?.observations).toBe(50)
      expect(calls.map((c) => c.tool)).toEqual(['list_projects', 'estimate_ai_visibility_cost'])
    })

    it('triggers run_ai_visibility_check when not dry-run and within --max-cost-usd', async () => {
      const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
      const res = await executeOpenSeoRun(
        {
          projectId: 'rankcraft',
          domain: 'rankcraft.com',
          env: 'production',
          maxCostUsd: 0.1,
          dryRun: false,
        },
        {
          fetchImpl: makeOpenSeoFetch(calls),
          resolveVaultImpl: async () => ({
            ok: true,
            source: 'credential_vault',
            count: 1,
            credentials: {
              openseo_api_key: {
                cred_key: 'openseo_api_key',
                source: 'database',
                status: 'active',
                payload: { value: 'oseo_test_key', base_url: 'https://openseo.test' },
                env_vars: {},
              },
            },
            env_vars: {},
          }),
        },
      )

      expect(res.triggered).toBe(true)
      expect(res.status).toBe('triggered')
      expect(res.ai_visibility_run?.run_id).toBe('run-aivis-001')
      expect(res.ai_visibility_run?.expected).toBe(50)
      expect(calls.map((c) => c.tool)).toEqual([
        'list_projects',
        'estimate_ai_visibility_cost',
        'run_ai_visibility_check',
      ])
      expect(calls[2]?.args.maxCostUsd).toBe(0.036)
    })

    it('aborts with COST_CAP_EXCEEDED when estimated cost exceeds maxCostUsd', async () => {
      const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
      await expect(
        executeOpenSeoRun(
          {
            projectId: 'rankcraft',
            domain: 'rankcraft.com',
            env: 'production',
            maxCostUsd: 0.01,
            dryRun: false,
          },
          {
            fetchImpl: makeOpenSeoFetch(calls),
            resolveVaultImpl: async () => ({
              ok: true,
              source: 'credential_vault',
              count: 1,
              credentials: {
                openseo_api_key: {
                  cred_key: 'openseo_api_key',
                  source: 'database',
                  status: 'active',
                  payload: { value: 'oseo_test_key', base_url: 'https://openseo.test' },
                  env_vars: {},
                },
              },
              env_vars: {},
            }),
          },
        ),
      ).rejects.toMatchObject({ code: 'COST_CAP_EXCEEDED' })
      expect(calls.map((c) => c.tool)).toEqual(['list_projects', 'estimate_ai_visibility_cost'])
    })

    it('exposes growth openseo run in CLI schema registry', async () => {
      const res = await runCli(['schema', 'growth openseo run', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout) as { data: { command?: { id?: string } } }
      expect(env.data.command?.id).toBe('growth.openseo.run')
    })
  })
})
