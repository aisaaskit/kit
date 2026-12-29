import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { formatHuman } from '../core/format.js'
import { runCli } from '../index.js'

interface GatewayModel {
  id: string
  input_per_1m_usd: number
  output_per_1m_usd: number
}

interface GatewayRecord {
  id: string
  name: string
  provider: string
  base_url: string
  api_key_secret_name: string
  enabled: boolean
  models: GatewayModel[]
}

const servers: Server[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

async function startMockConsole(initialGateways: GatewayRecord[]): Promise<{
  baseUrl: string
  state: { gateways: GatewayRecord[]; putCount: number }
}> {
  const state = {
    gateways: structuredClone(initialGateways),
    putCount: 0,
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? ''
    if (url === '/v1/control/ai/gateways' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          gateways: state.gateways,
          updated_by: 'tester',
          updated_at: '2026-12-27T14:00:00Z',
        }),
      )
      return
    }
    if (url === '/v1/control/ai/gateways' && req.method === 'PUT') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          gateways: GatewayRecord[]
        }
        state.gateways = body.gateways
        state.putCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            gateways: state.gateways,
            updated_by: 'tester',
            updated_at: '2026-12-27T14:05:00Z',
          }),
        )
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, state }
}

const SEED_GATEWAYS: GatewayRecord[] = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    provider: 'openrouter',
    base_url: 'https://openrouter.ai/api/v1',
    api_key_secret_name: 'AI_API_KEY',
    enabled: true,
    models: [
      { id: 'minimax/minimax-m3', input_per_1m_usd: 0.3, output_per_1m_usd: 1.2 },
      { id: 'deepseek/deepseek-v3.2', input_per_1m_usd: 0.26, output_per_1m_usd: 0.38 },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek Direct',
    provider: 'deepseek',
    base_url: 'https://api.deepseek.com/v1',
    api_key_secret_name: 'DEEPSEEK_API_KEY',
    enabled: true,
    models: [{ id: 'deepseek-chat', input_per_1m_usd: 0.27, output_per_1m_usd: 1.1 }],
  },
]

describe('v0.7.3 console ai models CRUD (list / set / delete) & human formatter', () => {
  it('lists all models across gateways, filters by --gateway, and rejects unknown gateway', async () => {
    const { baseUrl } = await startMockConsole(SEED_GATEWAYS)
    const common = ['--url', baseUrl, '--token', 'tok-test', '--allow-insecure-http']

    const allRes = await runCli(['console', 'ai', 'models', 'list', '--env', 'production', ...common, '--json'])
    expect(allRes.exitCode).toBe(EXIT_CODES.OK)
    const allData = JSON.parse(allRes.stdout).data as {
      gateway_count: number
      model_count: number
      models: Array<{ gateway_id: string; model_id: string; input_per_1m_usd: number }>
    }
    expect(allData.gateway_count).toBe(2)
    expect(allData.model_count).toBe(3)
    expect(allData.models.map((m) => `${m.gateway_id}:${m.model_id}`)).toEqual([
      'openrouter:minimax/minimax-m3',
      'openrouter:deepseek/deepseek-v3.2',
      'deepseek:deepseek-chat',
    ])

    // Human table rendering
    const human = formatHuman(allRes.result, { color: false, maxWidth: 100 })
    expect(human).toContain('AISaaS Console AI Models')
    expect(human).toContain('openrouter')
    expect(human).toContain('deepseek/deepseek-v3.2')
    expect(human).toContain('$0.26')

    // Filtered by gateway
    const filtered = await runCli([
      'console',
      'ai',
      'models',
      'list',
      '--gateway',
      'deepseek',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(filtered.exitCode).toBe(EXIT_CODES.OK)
    const fData = JSON.parse(filtered.stdout).data as { model_count: number; gateway_filter: string }
    expect(fData.gateway_filter).toBe('deepseek')
    expect(fData.model_count).toBe(1)

    // Unknown gateway
    const unknown = await runCli([
      'console',
      'ai',
      'models',
      'list',
      '--gateway',
      'nonexistent',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(unknown.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(unknown.stdout).error.code).toBe('GATEWAY_NOT_FOUND')
  })

  it('supports creating, partially updating, and dry-run previewing models via console ai models set', async () => {
    const { baseUrl, state } = await startMockConsole(SEED_GATEWAYS)
    const common = ['--url', baseUrl, '--token', 'tok-test', '--allow-insecure-http']

    // Dry-run create does NOT send PUT
    const dryCreate = await runCli([
      'console',
      'ai',
      'models',
      'set',
      '--gateway',
      'openrouter',
      '--model',
      'google/gemini-2.5-flash',
      '--input-per-1m',
      '0.15',
      '--output-per-1m',
      '0.6',
      '--env',
      'production',
      '--dry-run',
      ...common,
      '--json',
    ])
    expect(dryCreate.exitCode).toBe(EXIT_CODES.OK)
    expect(state.putCount).toBe(0)
    const dryBody = JSON.parse(dryCreate.stdout).data as { action: string; dry_run: boolean; before: unknown }
    expect(dryBody.action).toBe('created')
    expect(dryBody.dry_run).toBe(true)
    expect(dryBody.before).toBeNull()

    // Apply create
    const created = await runCli([
      'console',
      'ai',
      'models',
      'set',
      '--gateway',
      'openrouter',
      '--model',
      'google/gemini-2.5-flash',
      '--input-per-1m',
      '0.15',
      '--output-per-1m',
      '0.6',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(created.exitCode).toBe(EXIT_CODES.OK)
    expect(state.putCount).toBe(1)
    expect(state.gateways[0]!.models).toHaveLength(3)
    expect(state.gateways[1]!.models).toHaveLength(1) // sibling gateway untouched!

    // Partial update (only --output-per-1m preserves input_per_1m_usd=0.15)
    const updated = await runCli([
      'console',
      'ai',
      'models',
      'set',
      '--gateway',
      'openrouter',
      '--model',
      'google/gemini-2.5-flash',
      '--output-per-1m',
      '0.55',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(updated.exitCode).toBe(EXIT_CODES.OK)
    expect(state.putCount).toBe(2)
    const updData = JSON.parse(updated.stdout).data as {
      action: string
      before: GatewayModel
      after: GatewayModel
    }
    expect(updData.action).toBe('updated')
    expect(updData.before.output_per_1m_usd).toBe(0.6)
    expect(updData.after).toEqual({
      id: 'google/gemini-2.5-flash',
      input_per_1m_usd: 0.15,
      output_per_1m_usd: 0.55,
    })

    const humanUpd = formatHuman(updated.result, { color: false, maxWidth: 100 })
    expect(humanUpd).toContain('AISaaS Console AI Model')
    expect(humanUpd).toContain('google/gemini-2.5-flash')

    // Missing price on new model fails cleanly
    const missingPrice = await runCli([
      'console',
      'ai',
      'models',
      'set',
      '--gateway',
      'openrouter',
      '--model',
      'brand/new-model',
      '--input-per-1m',
      '0.1',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(missingPrice.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingPrice.stdout).error.code).toBe('MISSING_MODEL_PRICING')
  })

  it('enforces --yes in production on console ai models delete, supports --dry-run, and removes only target model', async () => {
    const { baseUrl, state } = await startMockConsole(SEED_GATEWAYS)
    const common = ['--url', baseUrl, '--token', 'tok-test', '--allow-insecure-http']

    // Production without --yes is blocked before touching server
    const blocked = await runCli([
      'console',
      'ai',
      'models',
      'delete',
      '--gateway',
      'openrouter',
      '--model',
      'minimax/minimax-m3',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(blocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(blocked.stdout).error.code).toBe('CONFIRMATION_REQUIRED')
    expect(state.putCount).toBe(0)

    // Dry-run works without --yes and does not send PUT
    const dryDel = await runCli([
      'console',
      'ai',
      'models',
      'delete',
      '--gateway',
      'openrouter',
      '--model',
      'minimax/minimax-m3',
      '--env',
      'production',
      '--dry-run',
      ...common,
      '--json',
    ])
    expect(dryDel.exitCode).toBe(EXIT_CODES.OK)
    expect(state.putCount).toBe(0)
    expect(JSON.parse(dryDel.stdout).data.remaining_in_gateway).toBe(1)

    // Confirmed production delete succeeds and leaves other models/gateways intact
    const deleted = await runCli([
      'console',
      'ai',
      'models',
      'delete',
      '--gateway',
      'openrouter',
      '--model',
      'minimax/minimax-m3',
      '--env',
      'production',
      '--yes',
      ...common,
      '--json',
    ])
    expect(deleted.exitCode).toBe(EXIT_CODES.OK)
    expect(state.putCount).toBe(1)
    expect(state.gateways[0]!.models.map((m) => m.id)).toEqual(['deepseek/deepseek-v3.2'])
    expect(state.gateways[1]!.models.map((m) => m.id)).toEqual(['deepseek-chat'])

    const humanDel = formatHuman(deleted.result, { color: false, maxWidth: 100 })
    expect(humanDel).toContain('AISaaS Console AI Model')
    expect(humanDel).toContain('minimax/minimax-m3')
    expect(humanDel).toContain('1 model(s) in gateway')

    // Deleting missing model fails cleanly
    const missing = await runCli([
      'console',
      'ai',
      'models',
      'delete',
      '--gateway',
      'openrouter',
      '--model',
      'minimax/minimax-m3',
      '--env',
      'sandbox',
      ...common,
      '--json',
    ])
    expect(missing.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missing.stdout).error.code).toBe('MODEL_NOT_FOUND')
  })
})
