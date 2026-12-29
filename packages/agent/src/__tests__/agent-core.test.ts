import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AisaasError, type UsageCostRecord } from '@aisaaskit/core'
import {
  createNodeSqliteAdapter,
  createPostgresAdapter,
  type NodeSqliteDatabaseLike,
  type PostgresPoolLike,
} from '@aisaaskit/kit/adapters'
import {
  AiRouter,
  GatewayHttpError,
  buildCloudflareAiGatewayUrl,
  createOpenAiCompatibleGatewayTransport,
  type ChatGatewayTurnRequest,
} from '@aisaaskit/kit/ai'
import {
  DEFAULT_ARTIFACT_READ_TOOL_NAME,
  createAgent,
  createAgentHttpHandler,
  createAgentLoop,
  createAgentSseResponse,
  createArtifactReadTool,
  createMemoryAgentSessionStore,
  createSqlAgentSessionStore,
  defineAgentTool,
  estimateTokens,
  parseAgentSseStream,
  zodToJsonSchema,
  type AgentStreamEvent,
} from '../agent.js'
import { createMemoryWorkspaceFS, createWorkspaceFsTools } from '../workspace-fs.js'

/**
 * Helper to create a mock SSE Response splitting raw SSE frames across arbitrary byte boundaries
 * to exercise streaming UTF-8 & partial-line buffering.
 */
function makeChunkedSseResponse(frames: string[], splitEveryBytes = 19, status = 200): Response {
  const fullPayload = frames.join('')
  const bytes = new TextEncoder().encode(fullPayload)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += splitEveryBytes) {
        controller.enqueue(bytes.slice(offset, offset + splitEveryBytes))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

async function openInMemoryNodeSqlite(): Promise<{
  db: NodeSqliteDatabaseLike & { close(): void }
}> {
  const modName = 'node:sqlite'
  const mod = (await import(modName)) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabaseLike & { close(): void }
  }
  return { db: new mod.DatabaseSync(':memory:') }
}

describe('@aisaaskit/kit/ai + @aisaaskit/kit/agent — AI Agent SDK Core', () => {
  it('builds Cloudflare AI Gateway URLs, parses fragmented SSE multi-tool deltas, falls back on 502, and emits UsageCostRecords', async () => {
    // 1. Cloudflare AI Gateway URL builder
    expect(
      buildCloudflareAiGatewayUrl({
        accountId: 'acc_123',
        gatewayId: 'prod-gw',
        provider: 'compat',
      }),
    ).toBe('https://gateway.ai.cloudflare.com/v1/acc_123/prod-gw/compat')

    expect(
      buildCloudflareAiGatewayUrl({
        accountId: 'acc_123',
        gatewayId: 'prod-gw',
        provider: 'openai',
        endpointPath: '/chat/completions',
      }),
    ).toBe('https://gateway.ai.cloudflare.com/v1/acc_123/prod-gw/openai/chat/completions')

    expect(
      buildCloudflareAiGatewayUrl({
        accountId: 'acc_123',
        gatewayId: 'prod-gw',
        provider: 'anthropic',
        endpointPath: 'v1/messages',
      }),
    ).toBe('https://gateway.ai.cloudflare.com/v1/acc_123/prod-gw/anthropic/v1/messages')

    expect(() =>
      buildCloudflareAiGatewayUrl({ accountId: '  ', gatewayId: 'gw', provider: 'compat' }),
    ).toThrow(AisaasError)

    // 2. OpenAI-compatible SSE transport + AiRouter 502 circuit breaker fallback + UsageCostRecord telemetry
    const usageRecords: UsageCostRecord[] = []
    const fetchCalls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = []
    let callCount = 0

    const mockFetch: typeof fetch = async (input, init) => {
      callCount += 1
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      fetchCalls.push({ url, auth: headers.get('authorization'), body })

      // First 2 turns (primary + same-request fallback = 4 upstream calls) simulate 502 Bad Gateway outage
      if (callCount <= 4) {
        return new Response('Bad Gateway: upstream provider timeout', { status: 502 })
      }

      // 3rd attempt hits fallback target and streams keepalive comments + text + 2 fragmented tool_calls + usage
      return makeChunkedSseResponse(
        [
          ': OPENROUTER PROCESSING\n\n',
          `data: ${JSON.stringify({
            id: 'chatcmpl_fallback_1',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me ' } }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl_fallback_1',
            choices: [{ index: 0, delta: { content: 'check both.' } }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl_fallback_1',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_w1',
                      type: 'function',
                      function: { name: 'get_weather', arguments: '{"ci' },
                    },
                    {
                      index: 1,
                      id: 'call_s1',
                      type: 'function',
                      function: { name: 'get_stock', arguments: '{"tic' },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl_fallback_1',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: 'ty":"Tokyo"}' } },
                    { index: 1, function: { arguments: 'ker":"NVDA"}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl_fallback_1',
            choices: [],
            usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ],
        17, // Tiny odd byte chunks to split mid-line & mid-JSON token
      )
    }

    const baseUrl = buildCloudflareAiGatewayUrl({
      accountId: 'acc_99',
      gatewayId: 'aisaas-gw',
      provider: 'compat',
    })

    const transport = createOpenAiCompatibleGatewayTransport({
      baseUrl,
      apiKey: (target) => `key_for_${target.provider}`,
      fetchImpl: mockFetch,
      pricing: {
        'openai/gpt-4o': { inputPer1M: 2.5, outputPer1M: 10 },
        'anthropic/claude-3.5-sonnet': { inputPer1M: 3, outputPer1M: 15 },
      },
    })

    const router = new AiRouter({
      projectId: 'proj_agent_test',
      env: 'production',
      routes: {
        'agent-primary': {
          primary: { provider: 'openai', model: 'openai/gpt-4o', tier: 'L2' },
          fallbacks: [{ provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet', tier: 'L2' }],
        },
      },
      chatTransport: transport,
      onUsageCost: (rec) => {
        usageRecords.push(rec)
      },
    })

    const baseParams = {
      model: 'agent-primary',
      healthKey: 'assistant-chat',
      actorKey: 'user:u_100',
      feature: 'chat_agent',
      messages: [
        {
          id: 'm1',
          role: 'user' as const,
          content: 'Check Tokyo weather and NVDA stock',
          createdAt: '2026-12-22T00:00:00.000Z',
        },
      ],
    }

    // Turn 1 & 2 fail across primary + fallback with 502 -> trips circuit breaker to `degraded` and emits 4 error UsageCostRecords
    await expect(
      router.runChatTurn({ ...baseParams, operationId: 'op_502_1' }),
    ).rejects.toBeInstanceOf(GatewayHttpError)
    expect(router.getHealthSnapshot('assistant-chat').state).toBe('closed')

    await expect(
      router.runChatTurn({ ...baseParams, operationId: 'op_502_2' }),
    ).rejects.toThrow(/502/)
    expect(router.getHealthSnapshot('assistant-chat').state).toBe('degraded')
    expect(usageRecords).toHaveLength(4)
    expect(usageRecords[0].schema_ok).toBe(false)
    expect(usageRecords[0].cost_usd).toBe(0)
    expect(usageRecords[0].provider).toBe('openai')
    expect(usageRecords[1].provider).toBe('openrouter')

    // Attempt 3 via streamChatTurn automatically uses fallback (`openrouter`), streams deltas, and recovers healthKey
    const chunks = []
    for await (const chunk of router.streamChatTurn({ ...baseParams, operationId: 'op_ok_3' })) {
      chunks.push(chunk)
    }

    expect(fetchCalls[4].url).toBe(
      'https://gateway.ai.cloudflare.com/v1/acc_99/aisaas-gw/compat/chat/completions',
    )
    expect(fetchCalls[4].auth).toBe('Bearer key_for_openrouter')
    expect(fetchCalls[4].body.stream).toBe(true)
    expect(fetchCalls[4].body.stream_options).toEqual({ include_usage: true })

    const textJoined = chunks
      .filter((c) => c.type === 'text_delta')
      .map((c) => c.text)
      .join('')
    expect(textJoined).toBe('Let me check both.')

    const completeChunk = chunks.find((c) => c.type === 'turn_complete')
    expect(completeChunk).toBeDefined()
    if (!completeChunk || completeChunk.type !== 'turn_complete') {
      throw new Error('Expected turn_complete chunk')
    }

    expect(completeChunk.usedFallback).toBe(true)
    expect(completeChunk.target.provider).toBe('openrouter')
    expect(completeChunk.toolCalls).toHaveLength(2)
    expect(completeChunk.toolCalls[0]).toMatchObject({
      id: 'call_w1',
      name: 'get_weather',
      arguments: { city: 'Tokyo' },
    })
    expect(completeChunk.toolCalls[1]).toMatchObject({
      id: 'call_s1',
      name: 'get_stock',
      arguments: { ticker: 'NVDA' },
    })

    // Pricing verification: (200 * 3 + 50 * 15) / 1_000_000 = (600 + 750) / 1_000_000 = 0.00135
    expect(completeChunk.usage.tokensIn).toBe(200)
    expect(completeChunk.usage.tokensOut).toBe(50)
    expect(completeChunk.usage.costUsd).toBe(0.00135)

    // Circuit recovered to closed & 5th UsageCostRecord validated
    expect(router.getHealthSnapshot('assistant-chat').state).toBe('closed')
    expect(usageRecords).toHaveLength(5)
    expect(usageRecords[4].provider).toBe('openrouter')
    expect(usageRecords[4].cost_usd).toBe(0.00135)
    expect(usageRecords[4].schema_ok).toBe(true)
  })

  it('executes multi-step parallel tools (Think -> 2 parallel tools -> Observe -> Final answer) and streams Edge SSE Response', async () => {
    const usageRecords: UsageCostRecord[] = []
    let activeTools = 0
    let peakConcurrentTools = 0

    // Barrier helper proving both tools genuinely start before either finishes
    let releaseBoth!: () => void
    let startedCount = 0
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve
    })

    const weatherTool = defineAgentTool({
      name: 'get_weather',
      description: 'Fetch live weather for a city',
      parameters: z.object({
        city: z.string().min(1).describe('City name'),
        units: z.enum(['celsius', 'fahrenheit']).default('celsius'),
      }),
      async execute(args) {
        activeTools += 1
        peakConcurrentTools = Math.max(peakConcurrentTools, activeTools)
        startedCount += 1
        if (startedCount >= 2) releaseBoth()
        await bothStarted
        activeTools -= 1
        return { city: args.city, temp: 22, units: args.units }
      },
    })

    const stockTool = defineAgentTool({
      name: 'get_stock',
      description: 'Fetch live stock quote',
      parameters: z.object({
        ticker: z.string().min(1),
      }),
      async execute(args) {
        activeTools += 1
        peakConcurrentTools = Math.max(peakConcurrentTools, activeTools)
        startedCount += 1
        if (startedCount >= 2) releaseBoth()
        await bothStarted
        activeTools -= 1
        return { ticker: args.ticker, priceUsd: 142.5 }
      },
    })

    // Verify Zod -> JSON Schema auto-conversion
    const weatherSchema = zodToJsonSchema(weatherTool.parameters as z.ZodTypeAny)
    expect(weatherSchema).toMatchObject({
      type: 'object',
      required: ['city'],
      properties: {
        city: { type: 'string', minLength: 1, description: 'City name' },
        units: { type: 'string', enum: ['celsius', 'fahrenheit'], default: 'celsius' },
      },
    })

    const capturedRequests: ChatGatewayTurnRequest[] = []
    let turnIdx = 0

    const router = new AiRouter({
      projectId: 'proj_parallel',
      env: 'production',
      routes: {
        'smart-agent': {
          primary: { provider: 'openai', model: 'gpt-4o', tier: 'L2' },
          fallbacks: [],
        },
      },
      onUsageCost: (r) => {
        usageRecords.push(r)
      },
      chatTransport: {
        async *streamTurn(req) {
          capturedRequests.push(req)
          turnIdx += 1
          if (turnIdx === 1) {
            yield { type: 'text_delta', text: 'Checking weather and stock in parallel...' }
            yield {
              type: 'tool_call_delta',
              index: 0,
              toolCallId: 'tc_weather',
              name: 'get_weather',
              argumentsDelta: '{"city":"NYC"}',
            }
            yield {
              type: 'tool_call_delta',
              index: 1,
              toolCallId: 'tc_stock',
              name: 'get_stock',
              argumentsDelta: '{"ticker":"ACME"}',
            }
            yield {
              type: 'complete',
              output: {
                content: 'Checking weather and stock in parallel...',
                toolCalls: [
                  {
                    id: 'tc_weather',
                    name: 'get_weather',
                    arguments: { city: 'NYC' },
                    rawArguments: '{"city":"NYC"}',
                  },
                  {
                    id: 'tc_stock',
                    name: 'get_stock',
                    arguments: { ticker: 'ACME' },
                    rawArguments: '{"ticker":"ACME"}',
                  },
                ],
                tokensIn: 120,
                tokensOut: 40,
                costUsd: 0.002,
              },
            }
            return
          }

          // Step 2: verify both tool observations were appended to prompt messages
          const toolMessages = req.messages.filter((m) => m.role === 'tool')
          expect(toolMessages).toHaveLength(2)
          expect(JSON.parse(toolMessages[0].content)).toEqual({
            city: 'NYC',
            temp: 22,
            units: 'celsius', // Zod default applied!
          })
          expect(JSON.parse(toolMessages[1].content)).toEqual({
            ticker: 'ACME',
            priceUsd: 142.5,
          })

          yield { type: 'text_delta', text: 'NYC is 22C ' }
          yield { type: 'text_delta', text: 'and ACME is $142.50.' }
          yield {
            type: 'complete',
            output: {
              content: 'NYC is 22C and ACME is $142.50.',
              toolCalls: [],
              tokensIn: 190,
              tokensOut: 25,
              costUsd: 0.0015,
            },
          }
        },
      },
    })

    const agent = createAgent({
      router,
      model: 'smart-agent',
      systemPrompt: 'You are a concise operations assistant.',
      tools: [weatherTool, stockTool],
    })

    const sseResponse = createAgentSseResponse(
      agent.stream({
        sessionId: 'sess_parallel_1',
        actorKey: 'user:alice',
        prompt: 'What is the weather in NYC and price of ACME?',
      }),
    )

    expect(sseResponse.status).toBe(200)
    expect(sseResponse.headers.get('content-type')).toContain('text/event-stream')
    expect(sseResponse.headers.get('cache-control')).toContain('no-cache')

    const events: AgentStreamEvent[] = []
    for await (const ev of parseAgentSseStream(sseResponse)) {
      events.push(ev)
    }

    // Both tools executed concurrently in parallel
    expect(peakConcurrentTools).toBe(2)

    // Tool definitions passed to model turn included converted JSON schemas + auto-registered artifact_read
    expect(capturedRequests[0].tools?.map((t) => t.name)).toEqual([
      'get_weather',
      'get_stock',
      DEFAULT_ARTIFACT_READ_TOOL_NAME,
    ])
    expect(capturedRequests[0].tools?.[0].parameters).toMatchObject({
      type: 'object',
      required: ['city'],
    })

    // Verify full lifecycle event stream
    const eventTypes = events.map((e) => e.type)
    expect(eventTypes).toContain('run_start')
    expect(eventTypes).toContain('step_start')
    expect(eventTypes).toContain('text_delta')
    expect(eventTypes).toContain('tool_call_delta')
    expect(eventTypes).toContain('turn_complete')
    expect(eventTypes.filter((t) => t === 'tool_execution_start')).toHaveLength(2)
    expect(eventTypes.filter((t) => t === 'tool_execution_end')).toHaveLength(2)
    expect(eventTypes[eventTypes.length - 1]).toBe('run_complete')

    const runComplete = events[events.length - 1]
    if (runComplete.type !== 'run_complete') {
      throw new Error('Expected final event to be run_complete')
    }
    expect(runComplete.result.stopReason).toBe('completed')
    expect(runComplete.result.steps).toBe(2)
    expect(runComplete.result.outputText).toBe('NYC is 22C and ACME is $142.50.')
    expect(runComplete.result.usage).toEqual({
      tokensIn: 310,
      tokensOut: 65,
      totalTokens: 375,
      costUsd: 0.0035,
    })
    expect(usageRecords).toHaveLength(2)
  })

  it('enforces maxSteps, maxCostUsd hard stops, and checkQuota pre-turn guardrails before runaway spend', async () => {
    let toolExecutions = 0
    const pingTool = defineAgentTool({
      name: 'ping_loop',
      description: 'Repeats forever if unchecked',
      parameters: z.object({ seq: z.number().int() }),
      async execute(args) {
        toolExecutions += 1
        return { pong: args.seq }
      },
    })

    let modelCalls = 0
    const router = new AiRouter({
      projectId: 'proj_guardrails',
      env: 'production',
      routes: {
        looping: {
          primary: { provider: 'openai', model: 'gpt-4o-mini' },
          fallbacks: [],
        },
      },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn() {
          modelCalls += 1
          return {
            content: `Loop step ${modelCalls}`,
            toolCalls: [
              {
                id: `call_loop_${modelCalls}`,
                name: 'ping_loop',
                arguments: { seq: modelCalls },
              },
            ],
            tokensIn: 100,
            tokensOut: 30,
            costUsd: 0.03,
          }
        },
      },
    })

    // 1. maxSteps hard limit (maxSteps = 2 -> executes tool after step 1, stops cleanly after step 2 without step 3)
    const stepCappedAgent = createAgent({
      router,
      model: 'looping',
      tools: [pingTool],
      maxSteps: 2,
      maxCostUsd: 1.0,
    })

    const stepRes = await stepCappedAgent.run({
      sessionId: 'sess_max_steps',
      prompt: 'Keep pinging forever',
    })

    expect(stepRes.stopReason).toBe('max_steps_exceeded')
    expect(stepRes.steps).toBe(2)
    expect(modelCalls).toBe(2)
    expect(toolExecutions).toBe(1) // Step 2 tool call was NOT executed once maxSteps was hit!
    // Unexecuted tool call is sealed in session history so future turns remain protocol-valid
    expect(stepRes.messages[stepRes.messages.length - 1]).toMatchObject({
      role: 'tool',
      toolCallId: 'call_loop_2',
    })

    // 2. maxCostUsd hard limit (maxCostUsd = 0.05, each turn costs $0.03 -> after 2 turns cost is $0.06 > $0.05)
    modelCalls = 0
    toolExecutions = 0
    const costCappedAgent = createAgent({
      router,
      model: 'looping',
      tools: [pingTool],
      maxSteps: 12,
      maxCostUsd: 0.05,
    })

    const costRes = await costCappedAgent.run({
      sessionId: 'sess_max_cost',
      prompt: 'Run expensive analysis',
    })

    expect(costRes.stopReason).toBe('max_cost_exceeded')
    expect(costRes.steps).toBe(2)
    expect(costRes.usage.costUsd).toBe(0.06)
    expect(modelCalls).toBe(2)
    expect(toolExecutions).toBe(1) // Stopped immediately before running step-2 tools or step-3 LLM call

    // 3. checkQuota pre-turn hook blocks before any model invocation
    modelCalls = 0
    const quotaGatedAgent = createAgent({
      router,
      model: 'looping',
      checkQuota: async ({ actorKey }) =>
        actorKey === 'user:free_exhausted'
          ? { allowed: false, reason: 'Free tier monthly agent runs exhausted' }
          : { allowed: true },
    })

    await expect(
      quotaGatedAgent.run({
        actorKey: 'user:free_exhausted',
        prompt: 'Hello',
      }),
    ).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 429,
      message: 'Free tier monthly agent runs exhausted',
    })
    expect(modelCalls).toBe(0)
  })

  it('pauses on requireApproval, persists pending tool state, and resumes both approved and rejected flows (direct + HTTP handler)', async () => {
    const deployedTargets: string[] = []

    const deployTool = defineAgentTool({
      name: 'deploy_service',
      description: 'Deploys service to staging or production',
      parameters: z.object({
        service: z.string(),
        environment: z.enum(['staging', 'production']),
      }),
      // Dynamic predicate: staging runs automatically, production requires human approval!
      requireApproval: (args) => args.environment === 'production',
      async execute(args) {
        deployedTargets.push(`${args.service}@${args.environment}`)
        return { deployed: true, target: `${args.service}@${args.environment}` }
      },
    })

    const router = new AiRouter({
      projectId: 'proj_approval',
      env: 'production',
      routes: {
        ops: {
          primary: { provider: 'openai', model: 'gpt-4o' },
          fallbacks: [],
        },
      },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn(req) {
          const lastMsg = req.messages[req.messages.length - 1]
          if (lastMsg.role === 'user') {
            const env = lastMsg.content.includes('production') ? 'production' : 'staging'
            return {
              content: `Requesting deployment to ${env}`,
              toolCalls: [
                {
                  id: `call_deploy_${env}`,
                  name: 'deploy_service',
                  arguments: { service: 'billing-worker', environment: env },
                },
              ],
              tokensIn: 80,
              tokensOut: 25,
              costUsd: 0.001,
            }
          }

          // After tool execution or rejection
          const parsedTool = JSON.parse(lastMsg.content) as Record<string, unknown>
          if (parsedTool.approved === false) {
            return {
              content: `Deployment aborted: ${String(parsedTool.reason ?? 'rejected')}`,
              toolCalls: [],
              tokensIn: 100,
              tokensOut: 20,
              costUsd: 0.001,
            }
          }
          return {
            content: `Successfully deployed ${String(parsedTool.target)}`,
            toolCalls: [],
            tokensIn: 100,
            tokensOut: 20,
            costUsd: 0.001,
          }
        },
      },
    })

    const sharedStore = createMemoryAgentSessionStore()
    const agentInstanceA = createAgent({
      router,
      model: 'ops',
      tools: [deployTool],
      sessionStore: sharedStore,
    })

    // A) Staging does NOT require approval -> runs straight through
    const stagingRes = await agentInstanceA.run({
      sessionId: 'sess_staging',
      prompt: 'Deploy billing-worker to staging',
    })
    expect(stagingRes.stopReason).toBe('completed')
    expect(deployedTargets).toEqual(['billing-worker@staging'])

    // B) Production DOES require approval -> pauses cleanly without executing tool
    const pauseEvents: AgentStreamEvent[] = []
    for await (const ev of agentInstanceA.stream({
      sessionId: 'sess_prod_approve',
      actorKey: 'user:lead',
      prompt: 'Deploy billing-worker to production',
    })) {
      pauseEvents.push(ev)
    }

    const approvalEv = pauseEvents.find((e) => e.type === 'approval_required')
    expect(approvalEv).toBeDefined()
    if (!approvalEv || approvalEv.type !== 'approval_required') {
      throw new Error('Expected approval_required event')
    }
    expect(approvalEv.pendingToolCalls).toHaveLength(1)
    expect(approvalEv.pendingToolCalls[0].id).toBe('call_deploy_production')
    expect(deployedTargets).toEqual(['billing-worker@staging']) // Production NOT executed yet!

    // Starting a new chat turn while awaiting approval is rejected with 409 IDEMPOTENCY_CONFLICT
    await expect(
      agentInstanceA.run({ sessionId: 'sess_prod_approve', prompt: 'Ignore and continue' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

    // Resume approval from a SEPARATE Stateless Agent instance (simulating separate Edge Worker request)
    const agentInstanceB = createAgent({
      router,
      model: 'ops',
      tools: [deployTool],
      sessionStore: sharedStore,
    })

    const approvedRes = await agentInstanceB.resumeApproval({
      sessionId: 'sess_prod_approve',
      approvals: {
        call_deploy_production: { approved: true },
      },
    })
    expect(approvedRes.stopReason).toBe('completed')
    expect(approvedRes.outputText).toBe('Successfully deployed billing-worker@production')
    expect(deployedTargets).toEqual(['billing-worker@staging', 'billing-worker@production'])

    // C) Rejected flow via createAgentHttpHandler (`POST /chat`, `GET /sessions/:id`, `POST /approve`)
    const httpHandler = createAgentHttpHandler(agentInstanceB, { basePath: '/api/agent' })

    const chatHttpRes = await httpHandler(
      new Request('https://worker.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess_prod_reject',
          prompt: 'Deploy billing-worker to production',
        }),
      }),
    )
    expect(chatHttpRes.status).toBe(200)
    const setCookieHeader = chatHttpRes.headers.get('set-cookie') ?? ''
    const sidCookiePair = setCookieHeader.split(';')[0] ?? ''
    expect(sidCookiePair).toMatch(/^aisaas_agent_sid=asid_[0-9a-f]{32}$/)
    const chatBody = (await chatHttpRes.json()) as { stopReason: string; pendingToolCalls: Array<{ id: string }> }
    expect(chatBody.stopReason).toBe('awaiting_approval')
    expect(chatBody.pendingToolCalls[0].id).toBe('call_deploy_production')

    // Inspect paused session via GET /sessions/:id (forwarding server-issued HttpOnly cookie)
    const getSessRes = await httpHandler(
      new Request('https://worker.example/api/agent/sessions/sess_prod_reject', {
        method: 'GET',
        headers: { cookie: sidCookiePair },
      }),
    )
    expect(getSessRes.status).toBe(200)
    const sessJson = (await getSessRes.json()) as { session: { status: string; pendingApprovals: unknown[] } }
    expect(sessJson.session.status).toBe('awaiting_approval')
    expect(sessJson.session.pendingApprovals).toHaveLength(1)

    // Reject via POST /approve (forwarding server-issued HttpOnly cookie)
    const rejectRes = await httpHandler(
      new Request('https://worker.example/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: sidCookiePair },
        body: JSON.stringify({
          sessionId: 'sess_prod_reject',
          approvals: {
            call_deploy_production: {
              approved: false,
              reason: 'Friday release freeze in effect',
            },
          },
        }),
      }),
    )
    expect(rejectRes.status).toBe(200)
    const rejectBody = (await rejectRes.json()) as { stopReason: string; outputText: string }
    expect(rejectBody.stopReason).toBe('completed')
    expect(rejectBody.outputText).toBe('Deployment aborted: Friday release freeze in effect')
    // Production deploy count did NOT increase!
    expect(deployedTargets).toEqual(['billing-worker@staging', 'billing-worker@production'])
  })

  it('offloads >8KB large tool outputs with explicit <tool_output_offloaded uri="..."> trace and allows artifact_read inspection', async () => {
    const secretMarker = 'ROOT_CAUSE_CODE=ERR_DB_POOL_EXHAUSTED_9941'
    const bigLog = `${'INFO: normal heartbeat line\n'.repeat(400)}${secretMarker}\n`
    expect(bigLog.length).toBeGreaterThan(8192)

    const offloadedPayloads: Array<{ uri: string; content: string; toolName: string }> = []

    const fetchLogsTool = defineAgentTool({
      name: 'fetch_production_logs',
      description: 'Downloads raw production logs',
      parameters: z.object({ service: z.string() }),
      async execute() {
        return bigLog
      },
    })

    let turn = 0
    let observedOffloadTrace = ''

    const router = new AiRouter({
      projectId: 'proj_offload',
      env: 'production',
      routes: {
        debugger: {
          primary: { provider: 'openai', model: 'gpt-4o' },
          fallbacks: [],
        },
      },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn(req) {
          turn += 1
          if (turn === 1) {
            return {
              content: 'Fetching logs...',
              toolCalls: [
                {
                  id: 'call_logs_1',
                  name: 'fetch_production_logs',
                  arguments: { service: 'checkout' },
                },
              ],
              tokensIn: 50,
              tokensOut: 20,
              costUsd: 0.001,
            }
          }

          if (turn === 2) {
            const toolMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call_logs_1')
            expect(toolMsg).toBeDefined()
            observedOffloadTrace = toolMsg!.content

            // Extract URI from <tool_output_offloaded uri="..." total_chars="...">
            const uriMatch = /<tool_output_offloaded uri="([^"]+)" total_chars="(\d+)">/.exec(
              observedOffloadTrace,
            )
            expect(uriMatch).not.toBeNull()
            const uri = uriMatch![1]
            const totalChars = Number(uriMatch![2])
            expect(totalChars).toBe(bigLog.length)

            // Model uses `artifact_read` on the offloaded URI to read the tail where ROOT_CAUSE_CODE lives!
            return {
              content: 'Inspecting tail of offloaded log artifact...',
              toolCalls: [
                {
                  id: 'call_artifact_read_1',
                  name: 'artifact_read',
                  arguments: { uri, offset: Math.max(0, totalChars - 200), limit: 200 },
                },
              ],
              tokensIn: 180,
              tokensOut: 30,
              costUsd: 0.001,
            }
          }

          const artifactReadMsg = req.messages.find(
            (m) => m.role === 'tool' && m.toolCallId === 'call_artifact_read_1',
          )
          expect(artifactReadMsg).toBeDefined()
          expect(artifactReadMsg!.content).toContain(secretMarker)

          return {
            content: `Found root cause: ${secretMarker}`,
            toolCalls: [],
            tokensIn: 220,
            tokensOut: 20,
            costUsd: 0.001,
          }
        },
      },
    })

    const agent = createAgent({
      router,
      model: 'debugger',
      tools: [fetchLogsTool, createArtifactReadTool()],
      offloadArtifact: async ({ sessionId, toolCallId, toolName, content }) => {
        const uri = `r2://agent-artifacts/${sessionId}/${toolCallId}.log`
        offloadedPayloads.push({ uri, content, toolName })
        return { uri }
      },
    })

    const res = await agent.run({
      sessionId: 'sess_offload_1',
      prompt: 'Find the root cause in checkout logs',
    })

    expect(res.stopReason).toBe('completed')
    expect(res.outputText).toContain(secretMarker)
    expect(res.offloadedArtifacts).toEqual(['r2://agent-artifacts/sess_offload_1/call_logs_1.log'])
    expect(offloadedPayloads).toHaveLength(1)
    expect(offloadedPayloads[0].content).toBe(bigLog) // Zero silent data loss!
    expect(observedOffloadTrace).toContain(
      '<tool_output_offloaded uri="r2://agent-artifacts/sess_offload_1/call_logs_1.log"',
    )
    expect(observedOffloadTrace).toContain(
      'use artifact_read with uri="r2://agent-artifacts/sess_offload_1/call_logs_1.log" to inspect]</tool_output_offloaded>',
    )
    expect(observedOffloadTrace).not.toContain('fs_read')
    expect(observedOffloadTrace.length).toBeLessThan(8192)
  })

  it('coexists cleanly with createWorkspaceFsTools() (fs_read) and auto-registers artifact_read with pagination and missing-URI handling (TK-7098c7b827e2)', async () => {
    // 1. Direct createArtifactReadTool unit verification: default name, bounded slicing, pagination, missing-ref
    const directTool = createArtifactReadTool({ maxChars: 10 })
    expect(directTool.name).toBe('artifact_read')

    const sessionStore = createMemoryAgentSessionStore()
    const sampleContent = '0123456789ABCDEFGHIJxyz' // 23 chars
    const mockCtx = {
      sessionId: 'sess_direct',
      operationId: 'op_direct',
      actorKey: 'user:test',
      toolCallId: 'tc_direct',
      step: 1,
      sessionStore,
      getArtifact: async (uri: string) =>
        uri === 'session://sess_direct/artifacts/call_1'
          ? {
              uri,
              sessionId: 'sess_direct',
              toolCallId: 'call_1',
              toolName: 'dump',
              content: sampleContent,
              sizeChars: sampleContent.length,
              createdAt: '2026-12-22T00:00:00.000Z',
            }
          : null,
    }

    // Page 1: limit exceeds maxChars (100 -> clamped to 10)
    const page1 = (await directTool.execute(
      { uri: 'session://sess_direct/artifacts/call_1', offset: 0, limit: 100 },
      mockCtx,
    )) as {
      ok: boolean
      uri: string
      offset: number
      returnedChars: number
      totalChars: number
      hasMore: boolean
      content: string
    }
    expect(page1).toEqual({
      ok: true,
      uri: 'session://sess_direct/artifacts/call_1',
      offset: 0,
      returnedChars: 10,
      totalChars: 23,
      hasMore: true,
      content: '0123456789',
    })

    // Page 2: middle slice
    const page2 = (await directTool.execute(
      { uri: 'session://sess_direct/artifacts/call_1', offset: 10, limit: 10 },
      mockCtx,
    )) as typeof page1
    expect(page2).toEqual({
      ok: true,
      uri: 'session://sess_direct/artifacts/call_1',
      offset: 10,
      returnedChars: 10,
      totalChars: 23,
      hasMore: true,
      content: 'ABCDEFGHIJ',
    })

    // Page 3: tail slice (hasMore: false)
    const page3 = (await directTool.execute(
      { uri: 'session://sess_direct/artifacts/call_1', offset: 20, limit: 10 },
      mockCtx,
    )) as typeof page1
    expect(page3).toEqual({
      ok: true,
      uri: 'session://sess_direct/artifacts/call_1',
      offset: 20,
      returnedChars: 3,
      totalChars: 23,
      hasMore: false,
      content: 'xyz',
    })

    // Missing artifact returns structured error
    const missing = (await directTool.execute(
      { uri: 'session://sess_direct/artifacts/does_not_exist' },
      mockCtx,
    )) as { ok: boolean; error: string }
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('Artifact not found')

    // 2. End-to-end createAgentLoop with WorkspaceFS (fs_read) + auto-registered artifact_read (no explicit createArtifactReadTool!)
    const workspaceFs = createMemoryWorkspaceFS({
      initialFiles: { 'policy.md': 'RETURN_WINDOW_DAYS=30' },
    })
    const fsTools = createWorkspaceFsTools(workspaceFs, { readOnly: true })

    const tailNeedle = 'FINAL_REFUND_TOKEN=RF_88421'
    const hugeReport = `${'ORDER_LINE_ITEM_OK\n'.repeat(600)}${tailNeedle}\n`
    expect(hugeReport.length).toBeGreaterThan(8192)

    const dumpOrdersTool = defineAgentTool({
      name: 'dump_orders',
      description: 'Dumps a large order ledger',
      parameters: z.object({}),
      async execute() {
        return hugeReport
      },
    })

    let turn = 0
    let observedPlaceholder = ''
    let observedFsRead = ''
    let observedArtifactRead = ''

    const router = new AiRouter({
      projectId: 'proj_fs_and_artifact',
      env: 'production',
      routes: {
        support: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] },
      },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn(req) {
          turn += 1
          if (turn === 1) {
            const toolNames = (req.tools ?? []).map((t) => t.name)
            expect(toolNames).toContain('fs_read')
            expect(toolNames).toContain('artifact_read')
            return {
              content: 'Reading policy and dumping orders...',
              toolCalls: [
                { id: 'tc_fs', name: 'fs_read', arguments: { path: 'policy.md' } },
                { id: 'tc_dump', name: 'dump_orders', arguments: {} },
              ],
              tokensIn: 60,
              tokensOut: 25,
              costUsd: 0.0005,
            }
          }

          if (turn === 2) {
            const fsMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc_fs')
            const dumpMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc_dump')
            observedFsRead = fsMsg?.content ?? ''
            observedPlaceholder = dumpMsg?.content ?? ''

            const match = /<tool_output_offloaded uri="([^"]+)" total_chars="(\d+)">/.exec(
              observedPlaceholder,
            )
            expect(match).not.toBeNull()
            const uri = match![1]
            const totalChars = Number(match![2])

            return {
              content: 'Reading tail of offloaded orders artifact...',
              toolCalls: [
                {
                  id: 'tc_art',
                  name: 'artifact_read',
                  arguments: { uri, offset: Math.max(0, totalChars - 120), limit: 120 },
                },
              ],
              tokensIn: 140,
              tokensOut: 25,
              costUsd: 0.0005,
            }
          }

          const artMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc_art')
          observedArtifactRead = artMsg?.content ?? ''
          return {
            content: `Policy & refund verified: ${tailNeedle}`,
            toolCalls: [],
            tokensIn: 180,
            tokensOut: 20,
            costUsd: 0.0005,
          }
        },
      },
    })

    // Case A: Auto-registered artifact_read alongside createWorkspaceFsTools (NO duplicate tool error!)
    const autoAgent = createAgentLoop({
      router,
      model: 'support',
      sessionStore,
      tools: [...fsTools, dumpOrdersTool],
    })
    expect(autoAgent.tools.has('fs_read')).toBe(true)
    expect(autoAgent.tools.has('artifact_read')).toBe(true)

    const res = await autoAgent.run({
      sessionId: 'sess_coexist_1',
      prompt: 'Check policy and inspect order dump',
    })
    expect(res.stopReason).toBe('completed')
    expect(observedFsRead).toContain('RETURN_WINDOW_DAYS=30')
    expect(observedPlaceholder).toContain('artifact_read')
    expect(observedPlaceholder).not.toContain('fs_read')
    expect(observedArtifactRead).toContain(tailNeedle)
    expect(res.outputText).toContain(tailNeedle)

    // Case B: Explicitly passing BOTH createWorkspaceFsTools() AND createArtifactReadTool() does NOT throw duplicate error
    const explicitAgent = createAgentLoop({
      router,
      model: 'support',
      sessionStore,
      tools: [...fsTools, createArtifactReadTool({ maxReadChars: 2048 })],
    })
    expect(explicitAgent.tools.has('fs_read')).toBe(true)
    expect(explicitAgent.tools.has('artifact_read')).toBe(true)

    // Case C: Opting out via autoRegisterArtifactReadTool: false leaves only explicitly supplied tools
    const optOutAgent = createAgentLoop({
      router,
      model: 'support',
      tools: [...fsTools],
      autoRegisterArtifactReadTool: false,
    })
    expect(optOutAgent.tools.has('fs_read')).toBe(true)
    expect(optOutAgent.tools.has('artifact_read')).toBe(false)
  })

  it('compacts older turns into <context_summary> at 75% token budget while preserving ALL original messages in SQL session store (Node SQLite + Postgres)', async () => {
    const { db } = await openInMemoryNodeSqlite()
    try {
      const sqliteAdapter = createNodeSqliteAdapter(db)
      const sqlSessionStore = createSqlAgentSessionStore(sqliteAdapter)

      const seenModelPrompts: Array<Array<{ role: string; content: string }>> = []

      const router = new AiRouter({
        projectId: 'proj_compaction',
        env: 'production',
        routes: {
          compact: {
            primary: { provider: 'openai', model: 'gpt-4o-mini' },
            fallbacks: [],
          },
        },
        onUsageCost: () => {},
        chatTransport: {
          async *streamTurn(req) {
            seenModelPrompts.push(req.messages.map((m) => ({ role: m.role, content: m.content })))
            const reply = `Ack turn #${seenModelPrompts.length}: ${'detailed analysis notes '.repeat(12)}`
            yield { type: 'text_delta', text: reply }
            yield {
              type: 'complete',
              output: {
                content: reply,
                toolCalls: [],
                tokensIn: estimateTokens(req.messages.map((m) => m.content).join('\n')),
                tokensOut: estimateTokens(reply),
                costUsd: 0.0005,
              },
            }
          },
        },
      })

      // maxContextTokens = 400 -> 75% compactTriggerTokens = 300 tokens
      const agent = createAgent({
        router,
        model: 'compact',
        sessionStore: sqlSessionStore,
        maxContextTokens: 400,
        compactTriggerRatio: 0.75,
        preserveRecentMessages: 2,
      })

      const compactionEvents: Extract<AgentStreamEvent, { type: 'compaction' }>[] = []

      for (let i = 1; i <= 5; i++) {
        for await (const ev of agent.stream({
          sessionId: 'sess_sql_compact',
          actorKey: 'user:sql_tester',
          prompt: `Turn ${i} user requirement: ${'context payload segment '.repeat(10)}`,
        })) {
          if (ev.type === 'compaction') {
            compactionEvents.push(ev)
          }
        }
      }

      // Compaction triggered automatically once active history exceeded 300 tokens (75% of 400)
      expect(compactionEvents.length).toBeGreaterThanOrEqual(1)
      expect(compactionEvents[0].summarizedCount).toBeGreaterThan(0)
      expect(compactionEvents[0].tokensBefore).toBeGreaterThan(300)
      expect(compactionEvents[0].tokensAfter).toBeLessThan(compactionEvents[0].tokensBefore)

      // Final model call received a <context_summary> checkpoint + preserved recent turns
      const lastPrompt = seenModelPrompts[seenModelPrompts.length - 1]
      const summaryMsg = lastPrompt.find((m) => m.content.includes('<context_summary>'))
      expect(summaryMsg).toBeDefined()
      expect(summaryMsg!.content).toContain('</context_summary>')
      expect(lastPrompt[lastPrompt.length - 1].content).toContain('Turn 5 user requirement')
      expect(lastPrompt.length).toBeLessThan(10)

      // Fresh SQL store instance on the same SQLite database retains ALL 10 original messages (5 user + 5 assistant)!
      const freshSqlStore = createSqlAgentSessionStore(createNodeSqliteAdapter(db))
      const persisted = await freshSqlStore.get('sess_sql_compact')
      expect(persisted).not.toBeNull()
      expect(persisted!.messages).toHaveLength(10)
      expect(persisted!.messages[0].content).toContain('Turn 1 user requirement')
      expect(persisted!.messages[9].content).toContain('Ack turn #5')
      expect(persisted!.compaction).not.toBeNull()
      expect(persisted!.compaction!.summaryMessage.content).toContain('<context_summary>')

      const listed = await freshSqlStore.listByActor!('user:sql_tester')
      expect(listed).toHaveLength(1)
      expect(listed[0].id).toBe('sess_sql_compact')

      expect(await freshSqlStore.delete('sess_sql_compact')).toBe(true)
      expect(await freshSqlStore.get('sess_sql_compact')).toBeNull()
    } finally {
      db.close()
    }

    // Verify Postgres adapter compatibility ($1, $2 placeholder rewriting) with createSqlAgentSessionStore
    const pgQueries: string[] = []
    const mockPgPool: PostgresPoolLike = {
      async query<T = Record<string, unknown>>(text: string) {
        pgQueries.push(text)
        return { rows: [] as T[], rowCount: 0 }
      },
    }
    const pgStore = createSqlAgentSessionStore(createPostgresAdapter(mockPgPool))
    const missing = await pgStore.get('sess_pg_1')
    expect(missing).toBeNull()
    expect(pgQueries.some((q) => q.includes('WHERE session_id = $1'))).toBe(true)
  })

  it('supports non-streaming OpenAI gateway invokeTurn and opens AiRouter circuit breaker after 4 consecutive failures', async () => {
    const costRecords: UsageCostRecord[] = []
    let failMode = false

    const transport = createOpenAiCompatibleGatewayTransport({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-static',
      headers: { 'x-custom-gateway': 'aisaas' },
      pricing: { 'gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6 } },
      fetchImpl: async (_input, init) => {
        if (failMode) {
          return new Response('Upstream overloaded', { status: 503 })
        }
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(reqBody.stream).toBe(false)
        expect(reqBody.tool_choice).toEqual({ type: 'function', function: { name: 'lookup' } })

        return new Response(
          JSON.stringify({
            id: 'chatcmpl_nonstream_1',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_ns_1',
                      type: 'function',
                      function: { name: 'lookup', arguments: '{"id":42}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 500 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const router = new AiRouter({
      projectId: 'proj_nonstream',
      env: 'sandbox',
      routes: {
        mini: {
          primary: { provider: 'openai', model: 'gpt-4o-mini' },
          fallbacks: [{ provider: 'openai', model: 'gpt-4o-mini' }],
        },
      },
      chatTransport: transport,
      onUsageCost: (r) => {
        costRecords.push(r)
      },
    })

    const okTurn = await router.runChatTurn({
      model: 'mini',
      healthKey: 'hk-nonstream',
      operationId: 'op_ns_ok',
      actorKey: 'user:1',
      feature: 'lookup',
      toolChoice: { type: 'function', name: 'lookup' },
      tools: [
        {
          name: 'lookup',
          description: 'Lookup item',
          parameters: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
      messages: [
        { id: 'm1', role: 'user', content: 'Find 42', createdAt: '2026-12-22T00:00:00.000Z' },
      ],
    })

    expect(okTurn.toolCalls).toEqual([
      {
        id: 'call_ns_1',
        name: 'lookup',
        arguments: { id: 42 },
        rawArguments: '{"id":42}',
      },
    ])
    // (1000 * 0.15 + 500 * 0.6) / 1_000_000 = (150 + 300) / 1_000_000 = 0.00045
    expect(okTurn.usage.costUsd).toBe(0.00045)

    // 4 consecutive failures open circuit breaker -> 5th call fast-fails with CIRCUIT_OPEN
    failMode = true
    for (let i = 1; i <= 4; i++) {
      await expect(
        router.runChatTurn({
          model: 'mini',
          healthKey: 'hk-nonstream',
          operationId: `op_ns_fail_${i}`,
          actorKey: 'user:1',
          feature: 'lookup',
          messages: [
            { id: 'm1', role: 'user', content: 'Find 42', createdAt: '2026-12-22T00:00:00.000Z' },
          ],
        }),
      ).rejects.toThrow(/503/)
    }
    expect(router.getHealthSnapshot('hk-nonstream').state).toBe('open')

    await expect(
      router.streamChatTurn({
        model: 'mini',
        healthKey: 'hk-nonstream',
        operationId: 'op_ns_open',
        actorKey: 'user:1',
        feature: 'lookup',
        messages: [
          { id: 'm1', role: 'user', content: 'Find 42', createdAt: '2026-12-22T00:00:00.000Z' },
        ],
      }).next(),
    ).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' })

    expect(costRecords).toHaveLength(5)
  })

  it('recovers gracefully from malformed tool JSON, Zod schema violations, and tool exceptions so the LLM can self-correct', async () => {
    const divideTool = defineAgentTool({
      name: 'divide_numbers',
      description: 'Divides a by b',
      parameters: z.object({
        a: z.number(),
        b: z.number(),
      }),
      async execute({ a, b }) {
        if (b === 0) {
          throw new Error('Division by zero is not allowed')
        }
        return { quotient: a / b }
      },
    })

    let step = 0
    const router = new AiRouter({
      projectId: 'proj_resilience',
      env: 'production',
      routes: {
        math: { primary: { provider: 'openai', model: 'gpt-4o' }, fallbacks: [] },
      },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn(req) {
          step += 1
          if (step === 1) {
            // Emit 1 malformed JSON call + 1 Zod-invalid call + 1 division-by-zero exception call
            return {
              content: 'Trying calls...',
              toolCalls: [
                {
                  id: 'c_bad_json',
                  name: 'divide_numbers',
                  arguments: {},
                  rawArguments: '{broken_json',
                  parseError: 'Unexpected token b in JSON',
                },
                {
                  id: 'c_bad_zod',
                  name: 'divide_numbers',
                  arguments: { a: 'not-a-number', b: 2 } as unknown as Record<string, unknown>,
                },
                {
                  id: 'c_div_zero',
                  name: 'divide_numbers',
                  arguments: { a: 10, b: 0 },
                },
              ],
              tokensIn: 50,
              tokensOut: 30,
              costUsd: 0.001,
            }
          }
          if (step === 2) {
            const toolMsgs = req.messages.filter((m) => m.role === 'tool')
            expect(toolMsgs).toHaveLength(3)
            expect(toolMsgs[0].content).toContain('Invalid JSON arguments')
            expect(toolMsgs[1].content).toContain('Invalid arguments for tool')
            expect(toolMsgs[2].content).toContain('Division by zero is not allowed')

            // Model self-corrects on step 2
            return {
              content: 'Retrying with valid divisor...',
              toolCalls: [
                {
                  id: 'c_valid',
                  name: 'divide_numbers',
                  arguments: { a: 10, b: 2 },
                },
              ],
              tokensIn: 100,
              tokensOut: 20,
              costUsd: 0.001,
            }
          }

          return {
            content: '10 / 2 = 5',
            toolCalls: [],
            tokensIn: 120,
            tokensOut: 10,
            costUsd: 0.0005,
          }
        },
      },
    })

    const agent = createAgent({
      router,
      model: 'math',
      tools: [divideTool],
    })

    const res = await agent.run({ prompt: 'Compute 10 / 2' })
    expect(res.stopReason).toBe('completed')
    expect(res.steps).toBe(3)
    expect(res.outputText).toBe('10 / 2 = 5')
  })

  it('streams SSE over createAgentHttpHandler POST /chat and POST /approve and persists offloaded artifacts in SQLite', async () => {
    const { db } = await openInMemoryNodeSqlite()
    try {
      const sqlStore = createSqlAgentSessionStore(createNodeSqliteAdapter(db))

      const exportDataTool = defineAgentTool({
        name: 'export_audit_csv',
        description: 'Exports large audit CSV requiring approval',
        parameters: z.object({ tenantId: z.string() }),
        requireApproval: true,
        async execute(args) {
          return `tenant=${args.tenantId}\n${'row_id,amount,status\n'.repeat(500)}`
        },
      })

      const router = new AiRouter({
        projectId: 'proj_http_sse',
        env: 'production',
        routes: {
          audit: { primary: { provider: 'openai', model: 'gpt-4o' }, fallbacks: [] },
        },
        onUsageCost: () => {},
        chatTransport: {
          async *streamTurn(req) {
            const last = req.messages[req.messages.length - 1]
            if (last.role === 'user') {
              yield { type: 'text_delta', text: 'Preparing CSV export...' }
              yield {
                type: 'complete',
                output: {
                  content: 'Preparing CSV export...',
                  toolCalls: [
                    {
                      id: 'call_csv_1',
                      name: 'export_audit_csv',
                      arguments: { tenantId: 't_900' },
                    },
                  ],
                  tokensIn: 60,
                  tokensOut: 20,
                  costUsd: 0.001,
                },
              }
              return
            }

            expect(last.role).toBe('tool')
            expect(last.content).toContain('<tool_output_offloaded')
            yield { type: 'text_delta', text: 'Audit CSV exported and archived.' }
            yield {
              type: 'complete',
              output: {
                content: 'Audit CSV exported and archived.',
                toolCalls: [],
                tokensIn: 110,
                tokensOut: 15,
                costUsd: 0.001,
              },
            }
          },
        },
      })

      const agent = createAgent({
        router,
        model: 'audit',
        tools: [exportDataTool],
        sessionStore: sqlStore,
      })

      const handler = createAgentHttpHandler(agent)

      // 1. POST /chat with Accept: text/event-stream -> pauses at approval_required
      const chatSseRes = await handler(
        new Request('https://agent.local/chat', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          body: JSON.stringify({
            sessionId: 'sess_http_sse_1',
            prompt: 'Export audit CSV for t_900',
          }),
        }),
      )
      expect(chatSseRes.headers.get('content-type')).toContain('text/event-stream')
      const sseSidCookie = (chatSseRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(sseSidCookie).toMatch(/^aisaas_agent_sid=asid_[0-9a-f]{32}$/)

      const chatEvents: AgentStreamEvent[] = []
      for await (const ev of parseAgentSseStream(chatSseRes)) {
        chatEvents.push(ev)
      }
      expect(chatEvents.some((e) => e.type === 'approval_required')).toBe(true)

      // 2. POST /approve with stream: true -> executes tool, offloads >8KB CSV into SQLite artifacts table, streams completion
      const approveSseRes = await handler(
        new Request('https://agent.local/approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: sseSidCookie },
          body: JSON.stringify({
            sessionId: 'sess_http_sse_1',
            stream: true,
            approvals: {
              call_csv_1: { approved: true },
            },
          }),
        }),
      )
      expect(approveSseRes.headers.get('content-type')).toContain('text/event-stream')

      const approveEvents: AgentStreamEvent[] = []
      for await (const ev of parseAgentSseStream(approveSseRes)) {
        approveEvents.push(ev)
      }
      const offloadEv = approveEvents.find((e) => e.type === 'tool_output_offloaded')
      expect(offloadEv).toBeDefined()
      const doneEv = approveEvents[approveEvents.length - 1]
      expect(doneEv.type).toBe('run_complete')
      if (doneEv.type === 'run_complete') {
        expect(doneEv.result.stopReason).toBe('completed')
        expect(doneEv.result.outputText).toBe('Audit CSV exported and archived.')
      }

      // Verify full >8KB CSV artifact is persisted in SQLite `aisaas_agent_artifacts`
      const defaultUri = 'session://sess_http_sse_1/artifacts/call_csv_1'
      const storedArtifact = await sqlStore.getArtifact!('sess_http_sse_1', defaultUri)
      expect(storedArtifact).not.toBeNull()
      expect(storedArtifact!.sizeChars).toBeGreaterThan(8192)
      expect(storedArtifact!.content).toContain('tenant=t_900')
    } finally {
      db.close()
    }
  })

  it('supports custom compactor callbacks without splitting assistant tool_calls from their tool results', async () => {
    const customSummaries: number[] = []
    const echoTool = defineAgentTool({
      name: 'echo_blob',
      description: 'Echoes text',
      parameters: z.object({ text: z.string() }),
      async execute(args) {
        return args.text
      },
    })

    const capturedRolesPerCall: string[][] = []
    let callNum = 0

    const router = new AiRouter({
      projectId: 'proj_custom_compact',
      env: 'production',
      routes: {
        m: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] },
      },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn(req) {
          callNum += 1
          capturedRolesPerCall.push(req.messages.map((m) => m.role))
          // Verify NO prompt ever starts its conversation window with an orphaned `tool` message after system messages
          const firstNonSystemIdx = req.messages.findIndex((m) => m.role !== 'system')
          if (firstNonSystemIdx !== -1) {
            expect(req.messages[firstNonSystemIdx].role).not.toBe('tool')
          }

          if (callNum === 1) {
            return {
              content: 'Calling echo_blob',
              toolCalls: [
                {
                  id: 'call_echo_1',
                  name: 'echo_blob',
                  arguments: { text: 'payload_alpha '.repeat(40) },
                },
              ],
              tokensIn: 50,
              tokensOut: 30,
              costUsd: 0.0002,
            }
          }
          return {
            content: `Completed response #${callNum}: ${'summary text '.repeat(20)}`,
            toolCalls: [],
            tokensIn: 80,
            tokensOut: 40,
            costUsd: 0.0002,
          }
        },
      },
    })

    const agent = createAgent({
      router,
      model: 'm',
      systemPrompt: 'System instructions.',
      tools: [echoTool],
      maxContextTokens: 240,
      compactTriggerTokens: 180,
      preserveRecentMessages: 2,
      compactor: async ({ messagesToSummarize }) => {
        customSummaries.push(messagesToSummarize.length)
        return `Custom summary of ${messagesToSummarize.length} messages`
      },
    })

    await agent.run({ sessionId: 'sess_custom_cmp', prompt: 'First request with tool' })
    await agent.run({
      sessionId: 'sess_custom_cmp',
      prompt: `Second request pushing over budget: ${'extra words '.repeat(25)}`,
    })

    expect(customSummaries.length).toBeGreaterThanOrEqual(1)
    const session = await agent.getSession('sess_custom_cmp')
    expect(session?.compaction?.summaryMessage.content).toContain(
      '<context_summary>\nCustom summary of ',
    )
    // All 6 original messages (user1, assistant_tc1, tool1, assistant1, user2, assistant2) remain persisted!
    expect(session?.messages).toHaveLength(6)
  })
})
