import { describe, expect, it, vi } from 'vitest'
import { UsageCostRecordSchema, type UsageCostRecord } from '@aisaaskit/core'
import { AiRouter } from '@aisaaskit/kit/ai'
import {
  createAgentLoop,
  createMemoryAgentSessionStore,
  createSqlAgentSessionStore,
  defineAgentTool,
  isQaAgentRequest,
} from '../agent.js'
import {
  createDashboardUsageCostForwarder,
  forwardUsageCostsToDashboard,
  type DashboardUsageCostRecord,
} from '@aisaaskit/kit/analytics'
import type { SqlDatabaseAdapter } from '@aisaaskit/kit/adapters'

function makeUsageRecord(overrides: Partial<DashboardUsageCostRecord> = {}): DashboardUsageCostRecord {
  return {
    project_id: 'demo-proj',
    env: 'sandbox',
    operation_id: 'op-1',
    attempt_id: 'att-1',
    actor_key: 'user-1',
    feature: 'agent',
    provider: 'openai',
    model: 'gpt-4o-mini',
    tokens_in: 120,
    tokens_out: 40,
    cost_usd: 0.0012,
    latency_ms: 210,
    schema_ok: true,
    guardrail_passed: true,
    occurred_at: '2026-12-24T00:00:00.000Z',
    ...overrides,
  }
}

function makeInMemorySqlAdapter(): SqlDatabaseAdapter {
  const sessions = new Map<string, Record<string, unknown>>()
  const messages = new Map<string, Map<number, Record<string, unknown>>>()
  const artifacts = new Map<string, Map<string, Record<string, unknown>>>()

  return {
    dialect: 'sqlite',
    async run(sql: string, params: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.startsWith('CREATE TABLE')) return { changes: 0 }
      if (normalized.startsWith('INSERT INTO aisaas_agent_sessions')) {
        const [session_id, actor_key, status, state_json, created_at_ms, updated_at_ms] = params
        sessions.set(String(session_id), {
          session_id: String(session_id),
          actor_key: String(actor_key),
          status: String(status),
          state_json: String(state_json),
          created_at_ms,
          updated_at_ms,
        })
        return { changes: 1 }
      }
      if (normalized.startsWith('INSERT INTO aisaas_agent_messages')) {
        const [session_id, seq, message_id, role, message_json, created_at_ms] = params
        const sid = String(session_id)
        if (!messages.has(sid)) messages.set(sid, new Map())
        messages.get(sid)!.set(Number(seq), {
          seq: Number(seq),
          message_id: String(message_id),
          role: String(role),
          message_json: String(message_json),
          created_at_ms,
        })
        return { changes: 1 }
      }
      if (normalized.startsWith('DELETE FROM aisaas_agent_messages WHERE session_id = ? AND seq >= ?')) {
        const [session_id, minSeq] = params
        const map = messages.get(String(session_id))
        if (map) {
          for (const k of [...map.keys()]) {
            if (k >= Number(minSeq)) map.delete(k)
          }
        }
        return { changes: 0 }
      }
      if (normalized.startsWith('INSERT INTO aisaas_agent_artifacts')) {
        const [session_id, uri, tool_call_id, tool_name, content, size_chars, created_at] = params
        const sid = String(session_id)
        if (!artifacts.has(sid)) artifacts.set(sid, new Map())
        artifacts.get(sid)!.set(String(uri), {
          session_id: sid,
          uri: String(uri),
          tool_call_id: String(tool_call_id),
          tool_name: String(tool_name),
          content: String(content),
          size_chars: Number(size_chars),
          created_at: String(created_at),
        })
        return { changes: 1 }
      }
      return { changes: 0 }
    },
    async first<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.includes('FROM aisaas_agent_sessions WHERE session_id = ?')) {
        return (sessions.get(String(params[0])) as T | undefined) ?? null
      }
      return null
    },
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.includes('FROM aisaas_agent_messages WHERE session_id = ?')) {
        const map = messages.get(String(params[0]))
        if (!map) return []
        return [...map.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, v]) => v as T)
      }
      if (normalized.includes('FROM aisaas_agent_artifacts WHERE session_id = ?')) {
        const map = artifacts.get(String(params[0]))
        return map ? ([...map.values()] as T[]) : []
      }
      return []
    },
  }
}

describe('v0.3.22 AgentSession failure persistence & QA usage-cost filtering', () => {
  describe('TK-63f1143ec05e: AgentSession persists failed status, stopReason, and error on max_steps_exceeded, max_cost_exceeded, and gateway 500', () => {
    it('persists status="failed" and stopReason="max_steps_exceeded" in both Memory and SQL session stores', async () => {
      const makeRouter = () =>
        new AiRouter({
          projectId: 'demo',
          env: 'local',
          routes: {
            default: {
              primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
              fallbacks: [],
            },
          },
          chatTransport: {
            invokeTurn: async () => ({
              content: '',
              toolCalls: [{ id: 'tc-loop', name: 'ping', arguments: {} }],
              tokensIn: 20,
              tokensOut: 10,
              costUsd: 0.0001,
              finishReason: 'tool_calls',
            }),
          },
          onUsageCost: () => undefined,
        })

      const pingTool = defineAgentTool({
        name: 'ping',
        description: 'Returns pong',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ ok: true }),
      })

      for (const store of [
        createMemoryAgentSessionStore(),
        createSqlAgentSessionStore(makeInMemorySqlAdapter()),
      ]) {
        const agent = createAgentLoop({
          router: makeRouter(),
          model: 'default',
          sessionStore: store,
          tools: [pingTool],
          maxSteps: 2,
          maxCostUsd: 0.5,
        })

        const res = await agent.run({
          sessionId: 'sess-max-steps',
          actorKey: 'actor-1',
          prompt: 'Keep pinging forever',
        })
        expect(res.stopReason).toBe('max_steps_exceeded')

        const stored = await store.get('sess-max-steps')
        expect(stored).not.toBeNull()
        expect(stored?.status).toBe('failed')
        expect(stored?.stopReason).toBe('max_steps_exceeded')
      }
    })

    it('persists status="failed" and stopReason="max_cost_exceeded" when cost budget is exceeded', async () => {
      const store = createMemoryAgentSessionStore()
      const router = new AiRouter({
        projectId: 'demo',
        env: 'local',
        routes: {
          default: {
            primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
            fallbacks: [],
          },
        },
        chatTransport: {
          invokeTurn: async () => ({
            content: 'Expensive response',
            toolCalls: [],
            tokensIn: 1000,
            tokensOut: 500,
            costUsd: 0.25,
            finishReason: 'stop',
          }),
        },
        onUsageCost: () => undefined,
      })

      const agent = createAgentLoop({
        router,
        model: 'default',
        sessionStore: store,
        maxSteps: 5,
        maxCostUsd: 0.1,
      })

      const res = await agent.run({
        sessionId: 'sess-max-cost',
        actorKey: 'actor-1',
        prompt: 'Do expensive work',
      })
      expect(res.stopReason).toBe('max_cost_exceeded')

      const stored = await store.get('sess-max-cost')
      expect(stored?.status).toBe('failed')
      expect(stored?.stopReason).toBe('max_cost_exceeded')
    })

    it('catches uncaught gateway 500 errors in run() and stream(), persists status="failed" + stopReason="error" + error, and rethrows', async () => {
      const gateway500Error = new Error('AI Gateway returned HTTP 500 Internal Server Error')
      const failingRouter = new AiRouter({
        projectId: 'demo',
        env: 'local',
        routes: {
          default: {
            primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
            fallbacks: [],
          },
        },
        chatTransport: {
          invokeTurn: async () => {
            throw gateway500Error
          },
          streamTurn: async function* () {
            throw gateway500Error
          },
        },
        onUsageCost: () => undefined,
      })

      // 1. Non-streaming run() with SQL store
      const sqlStore = createSqlAgentSessionStore(makeInMemorySqlAdapter())
      const runAgent = createAgentLoop({
        router: failingRouter,
        model: 'default',
        sessionStore: sqlStore,
        maxSteps: 3,
        maxCostUsd: 0.5,
      })

      await expect(
        runAgent.run({
          sessionId: 'sess-gw-500-run',
          actorKey: 'actor-1',
          prompt: 'Trigger gateway 500',
        }),
      ).rejects.toThrow(/500/)

      const persistedRun = await sqlStore.get('sess-gw-500-run')
      expect(persistedRun).not.toBeNull()
      expect(persistedRun?.status).toBe('failed')
      expect(persistedRun?.stopReason).toBe('error')
      expect(persistedRun?.error).toContain('500')

      // 2. Streaming stream() with Memory store
      const memStore = createMemoryAgentSessionStore()
      const streamAgent = createAgentLoop({
        router: failingRouter,
        model: 'default',
        sessionStore: memStore,
        maxSteps: 3,
        maxCostUsd: 0.5,
      })

      await expect(async () => {
        for await (const _evt of streamAgent.stream({
          sessionId: 'sess-gw-500-stream',
          actorKey: 'actor-1',
          prompt: 'Trigger streaming gateway 500',
        })) {
          // consume
        }
      }).rejects.toThrow(/500/)

      const persistedStream = await memStore.get('sess-gw-500-stream')
      expect(persistedStream).not.toBeNull()
      expect(persistedStream?.status).toBe('failed')
      expect(persistedStream?.stopReason).toBe('error')
      expect(persistedStream?.error).toContain('500')
    })

    it('persists status="completed" and stopReason="completed" on clean completion and clears prior error on subsequent successful turn', async () => {
      let shouldFail = true
      const store = createMemoryAgentSessionStore()
      const router = new AiRouter({
        projectId: 'demo',
        env: 'local',
        routes: {
          default: {
            primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
            fallbacks: [],
          },
        },
        chatTransport: {
          invokeTurn: async () => {
            if (shouldFail) {
              throw new Error('Transient gateway 500')
            }
            return {
              content: 'Recovered successfully.',
              toolCalls: [],
              tokensIn: 30,
              tokensOut: 10,
              costUsd: 0.0002,
              finishReason: 'stop',
            }
          },
        },
        onUsageCost: () => undefined,
      })

      const agent = createAgentLoop({
        router,
        model: 'default',
        sessionStore: store,
        maxSteps: 3,
        maxCostUsd: 0.5,
      })

      await expect(
        agent.run({ sessionId: 'sess-recover', actorKey: 'actor-1', prompt: 'First try' }),
      ).rejects.toThrow(/500/)
      expect((await store.get('sess-recover'))?.status).toBe('failed')

      shouldFail = false
      const ok = await agent.run({
        sessionId: 'sess-recover',
        actorKey: 'actor-1',
        prompt: 'Retry now',
      })
      expect(ok.stopReason).toBe('completed')

      const stored = await store.get('sess-recover')
      expect(stored?.status).toBe('completed')
      expect(stored?.stopReason).toBe('completed')
      expect(stored?.error).toBeUndefined()
    })
  })

  describe('TK-a50bb41fe34c: UsageCostRecord QA tagging, isQaAgentRequest, and forwardUsageCostsToDashboard skipQa filtering', () => {
    it('accepts optional is_qa and traffic_class in UsageCostRecordSchema while preserving backwards compatibility', () => {
      const legacyParsed = UsageCostRecordSchema.parse(makeUsageRecord())
      expect(legacyParsed.is_qa).toBeUndefined()
      expect(legacyParsed.traffic_class).toBeUndefined()

      const qaParsed = UsageCostRecordSchema.parse(
        makeUsageRecord({ is_qa: true, traffic_class: 'qa' }),
      )
      expect(qaParsed.is_qa).toBe(true)
      expect(qaParsed.traffic_class).toBe('qa')
    })

    it('detects QA requests via X-AISaaS-QA, X-Visitor-Id qa-*, ?utm_source=qa, ?internal=1, cookie, and referer', () => {
      expect(
        isQaAgentRequest(
          new Request('https://app.example.com/api/agent/chat', {
            headers: { 'X-AISaaS-QA': '1' },
          }),
        ),
      ).toBe(true)
      expect(
        isQaAgentRequest(
          new Request('https://app.example.com/api/agent/chat', {
            headers: { 'x-aisaas-qa': 'TRUE' },
          }),
        ),
      ).toBe(true)
      expect(
        isQaAgentRequest(
          new Request('https://app.example.com/api/agent/chat', {
            headers: { 'X-Visitor-Id': 'qa-walkthrough-999' },
          }),
        ),
      ).toBe(true)
      expect(
        isQaAgentRequest(new Request('https://app.example.com/api/agent/chat?utm_source=qa')),
      ).toBe(true)
      expect(
        isQaAgentRequest(new Request('https://app.example.com/api/agent/chat?internal=1')),
      ).toBe(true)
      expect(
        isQaAgentRequest(
          new Request('https://app.example.com/api/agent/chat', {
            headers: { Referer: 'https://app.example.com/copilot?utm_source=qa' },
          }),
        ),
      ).toBe(true)
      expect(
        isQaAgentRequest(
          new Request('https://app.example.com/api/agent/chat', {
            headers: { Cookie: 'mp=abc; aisaas_qa=1' },
          }),
        ),
      ).toBe(true)

      // Real human traffic must not be flagged
      expect(
        isQaAgentRequest(
          new Request('https://app.example.com/api/agent/chat?utm_source=google', {
            headers: {
              'X-Visitor-Id': 'v_realhuman1234',
              Referer: 'https://app.example.com/copilot',
            },
          }),
        ),
      ).toBe(false)
    })

    it('skips is_qa: true and traffic_class: "qa" records by default in forwardUsageCostsToDashboard and createDashboardUsageCostForwarder, unless skipQa: false', async () => {
      const fetchCalls: Array<{ url: string; records: UsageCostRecord[] }> = []
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { records: UsageCostRecord[] }
        fetchCalls.push({ url: String(input), records: parsed.records })
        return new Response(
          JSON.stringify({ accepted: parsed.records.length, duplicates: 0, rejected: 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      })

      // 1. All-QA batch -> skipped cleanly with zero network requests
      const qaOnlyRes = await forwardUsageCostsToDashboard(
        [
          makeUsageRecord({ attempt_id: 'qa-1', is_qa: true }),
          makeUsageRecord({ attempt_id: 'qa-2', traffic_class: 'qa' }),
        ],
        {
          baseUrl: 'https://console.example.test',
          projectId: 'demo-proj',
          env: 'sandbox',
          token: 'tok-test',
          fetchImpl: fetchImpl as unknown as typeof fetch,
        },
      )
      expect(qaOnlyRes).toMatchObject({
        ok: true,
        attempted: 0,
        accepted: 0,
        chunksSent: 0,
        failedChunks: 0,
      })
      expect(fetchImpl).not.toHaveBeenCalled()

      // 2. Mixed batch -> only non-QA records forwarded
      const forwarder = createDashboardUsageCostForwarder({
        baseUrl: 'https://console.example.test',
        projectId: 'demo-proj',
        env: 'sandbox',
        token: 'tok-test',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
      const mixedRes = await forwarder.forward([
        makeUsageRecord({ attempt_id: 'qa-skip', is_qa: true }),
        makeUsageRecord({ attempt_id: 'human-keep', traffic_class: 'human' }),
      ])
      expect(mixedRes).toMatchObject({ ok: true, attempted: 1, accepted: 1, chunksSent: 1 })
      expect(fetchCalls).toHaveLength(1)
      expect(fetchCalls[0]!.records.map((r) => r.attempt_id)).toEqual(['human-keep'])

      // 3. Explicit skipQa: false -> QA records are forwarded with is_qa preserved
      const optInRes = await forwardUsageCostsToDashboard(
        [makeUsageRecord({ attempt_id: 'qa-opt-in', is_qa: true, traffic_class: 'qa' })],
        {
          baseUrl: 'https://console.example.test',
          projectId: 'demo-proj',
          env: 'sandbox',
          token: 'tok-test',
          skipQa: false,
          fetchImpl: fetchImpl as unknown as typeof fetch,
        },
      )
      expect(optInRes).toMatchObject({ ok: true, attempted: 1, accepted: 1, chunksSent: 1 })
      expect(fetchCalls).toHaveLength(2)
      expect(fetchCalls[1]!.records[0]).toMatchObject({
        attempt_id: 'qa-opt-in',
        is_qa: true,
        traffic_class: 'qa',
      })
    })
  })
})
