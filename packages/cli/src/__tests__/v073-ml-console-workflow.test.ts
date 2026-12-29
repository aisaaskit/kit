import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { formatHuman } from '../core/format.js'
import { runCli } from '../index.js'
import { execute } from '../services/ml/index.js'

const tempDirs: string[] = []
const servers: Server[] = []

function makeEmptyHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aisaas-v073-ml-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

describe('v0.7.3 ML workflow & Console gateway CRUD', () => {
  it('polls ml.model.status --wait to completion, exposes training metrics, and renders loss/GPU/weights in human format', async () => {
    const homeDir = makeEmptyHome()
    let calls = 0
    const fetchFn = (async () => {
      calls++
      if (calls === 1) {
        return new Response(
          JSON.stringify({ job_id: 'modal-train-sft-abc', status: 'submitted', stub_runner: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (calls === 2) {
        return new Response(
          JSON.stringify({ job_id: 'modal-train-sft-abc', status: 'running', stub_runner: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          job_id: 'modal-train-sft-abc',
          kind: 'train',
          stage: 'sft',
          status: 'completed',
          stub_runner: false,
          checkpoint_uri: 'modal://volumes/aisaas-ml-models/checkpoints/modal-train-sft-abc',
          metrics: {
            initial_loss: 2.62,
            final_loss: 0.47,
            gpu: 'NVIDIA A10',
            duration_sec: 32.1,
            adapter_bytes: 14783648,
            optimizer_steps: 12,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const res = await execute('ml.model.status', {
      flags: { job: 'modal-train-sft-abc', wait: true, 'poll-interval-ms': 100 },
      envVars: {
        MODAL_TOKEN_ID: 'ak-1',
        MODAL_TOKEN_SECRET: 'as-1',
        MODAL_TRAIN_URL: 'https://modal.example/train',
      },
      homeDir,
      fetchFn,
      sleepFn: async () => {},
    })

    expect(res.ok).toBe(true)
    expect(calls).toBe(3)
    const data = res.data as Record<string, unknown>
    expect(data.status).toBe('completed')
    expect(data.polls).toBe(3)
    expect((data.metrics as Record<string, unknown>).final_loss).toBe(0.47)

    const human = formatHuman({ exitCode: EXIT_CODES.OK, envelope: res }, { color: false, maxWidth: 100 })
    expect(human).toContain('loss 2.62 -> 0.47')
    expect(human).toContain('NVIDIA A10')
    expect(human).toContain('32.1s')
    expect(human).toContain('14.10 MB')
  })

  it('lists remote models via ml.model.list and tests live inference with --expect-json via ml.model.test', async () => {
    const homeDir = makeEmptyHome()
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            stub_gateway: false,
            live_weights_mounted: true,
            data: [
              { id: 'qwen2.5-3b-instruct', owned_by: 'aisaas-modal', modality: 'text' },
              { id: 'modal-train-sft-abc', owned_by: 'aisaas-lora' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/v1/chat/completions')) {
        return new Response(
          JSON.stringify({
            model: 'modal-train-sft-abc',
            choices: [{ message: { content: '{"is_compliant":false}' } }],
            usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 })
    }) as typeof fetch

    const envVars = {
      MODAL_TOKEN_ID: 'ak-1',
      MODAL_TOKEN_SECRET: 'as-1',
      MODAL_INFERENCE_URL: 'https://modal.example',
    }

    const listRes = await execute('ml.model.list', {
      flags: { provider: 'modal' },
      envVars,
      homeDir,
      fetchFn,
    })
    expect(listRes.ok).toBe(true)
    expect((listRes.data as { total: number }).total).toBe(2)

    const testRes = await execute('ml.model.test', {
      flags: {
        model: 'modal-train-sft-abc',
        prompt: 'Audit this copy',
        'expect-json': true,
      },
      envVars,
      homeDir,
      fetchFn,
    })
    expect(testRes.ok).toBe(true)
    expect(testRes.verdict).toBe('passed')
    expect((testRes.data as { jsonValid: boolean }).jsonValid).toBe(true)
    expect((testRes.data as { parsedJson: { is_compliant: boolean } }).parsedJson.is_compliant).toBe(false)

    // Invalid JSON fails with MODEL_TEST_INVALID_JSON when --expect-json is true
    const badFetch = (async () =>
      new Response(
        JSON.stringify({
          model: 'modal-train-sft-abc',
          choices: [{ message: { content: 'not json at all' } }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch

    const badRes = await execute('ml.model.test', {
      flags: { model: 'modal-train-sft-abc', prompt: 'Audit', 'expect-json': true },
      envVars,
      homeDir,
      fetchFn: badFetch,
    })
    expect(badRes.ok).toBe(false)
    expect(badRes.error?.code).toBe('MODEL_TEST_INVALID_JSON')
    expect(badRes.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)
  })

  it('supports ml.provider.deploy (--dry-run, payment method translation, and --sync-console)', async () => {
    const homeDir = makeEmptyHome()
    const envVars = {
      MODAL_TOKEN_ID: 'ak-test',
      MODAL_TOKEN_SECRET: 'as-test',
      AISAAS_CONTROL_URL: 'https://console.example',
      AISAAS_API_TOKEN: 'tok-console',
    }

    const dry = await execute('ml.provider.deploy', {
      flags: { provider: 'modal', gpu: 'L4,A10G', 'sync-console': true },
      dryRun: true,
      envVars,
      homeDir,
    })
    expect(dry.ok).toBe(true)
    expect((dry.data as { gpuSpec: string }).gpuSpec).toBe('L4,A10G')

    // Payment method error translated cleanly
    const payBlocked = await execute('ml.provider.deploy', {
      flags: { provider: 'modal' },
      envVars,
      homeDir,
      spawnSyncFn: (_cmd, args) => {
        if (args.includes('--version') || args.includes('secret')) {
          return { status: 0, stdout: 'ok', stderr: '' }
        }
        return { status: 1, stdout: '', stderr: 'Error: Please add a payment method to use L4 GPU functions.' }
      },
    })
    expect(payBlocked.ok).toBe(false)
    expect(payBlocked.error?.code).toBe('MODAL_PAYMENT_METHOD_REQUIRED')
    expect(payBlocked.error?.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)

    // Successful deploy + --sync-console
    const consoleCalls: string[] = []
    const okDeploy = await execute('ml.provider.deploy', {
      flags: { provider: 'modal', 'sync-console': true, env: 'production' },
      envVars,
      homeDir,
      spawnSyncFn: (_cmd, args) => {
        if (args.includes('deploy')) {
          return {
            status: 0,
            stdout: 'https://acme-ml--aisaas-ml-gateway-api.us-east.modal.run\nApp deployed!',
            stderr: '',
          }
        }
        return { status: 0, stdout: 'ok', stderr: '' }
      },
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        consoleCalls.push(`${init?.method ?? 'GET'} ${url}`)
        if (url.endsWith('/ai/gateways') && (!init?.method || init.method === 'GET')) {
          return new Response(JSON.stringify({ gateways: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
    })
    expect(okDeploy.ok).toBe(true)
    const depData = okDeploy.data as { deployed: boolean; endpointUrl: string; consoleSynced: boolean }
    expect(depData.deployed).toBe(true)
    expect(depData.endpointUrl).toBe('https://acme-ml--aisaas-ml-gateway-api.us-east.modal.run')
    expect(depData.consoleSynced).toBe(true)
    expect(consoleCalls).toContain('PUT https://console.example/v1/control/credentials/modal_ml_api_key')
    expect(consoleCalls).toContain('PUT https://console.example/v1/control/ai/gateways')
  })

  it('supports single-gateway upsert via console ai gateways set --id and deletion via console ai gateways delete', async () => {
    let gateways: Array<Record<string, unknown>> = [
      {
        id: 'openrouter',
        name: 'OpenRouter',
        provider: 'openrouter',
        base_url: 'https://openrouter.ai/api/v1',
        api_key_secret_name: 'AI_API_KEY',
        enabled: true,
        models: [],
      },
    ]
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/v1/control/ai/gateways' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ gateways }))
        return
      }
      if (req.url === '/v1/control/ai/gateways' && req.method === 'PUT') {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        req.on('end', () => {
          gateways = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { gateways: Array<Record<string, unknown>> }).gateways
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ gateways }))
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const common = ['--url', baseUrl, '--token', 'tok-test', '--allow-insecure-http']

    const created = await runCli([
      'console',
      'ai',
      'gateways',
      'set',
      '--id',
      'modal-ml',
      '--name',
      'Modal ML',
      '--provider',
      'openai-compatible',
      '--base-url',
      'https://modal.example/v1',
      '--secret-name',
      'MODAL_ML_API_KEY',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(created.exitCode).toBe(EXIT_CODES.OK)
    expect(gateways).toHaveLength(2)
    expect(JSON.parse(created.stdout).data.action).toBe('created')

    // Production delete requires --yes
    const blockedDel = await runCli([
      'console',
      'ai',
      'gateways',
      'delete',
      '--id',
      'modal-ml',
      '--env',
      'production',
      ...common,
      '--json',
    ])
    expect(blockedDel.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)

    const okDel = await runCli([
      'console',
      'ai',
      'gateways',
      'delete',
      '--id',
      'modal-ml',
      '--env',
      'production',
      '--yes',
      ...common,
      '--json',
    ])
    expect(okDel.exitCode).toBe(EXIT_CODES.OK)
    expect(gateways).toHaveLength(1)
    expect(gateways[0]!.id).toBe('openrouter')

    // Creating modal-ml without --base-url reads AISAAS_ML_GATEWAY_URL, and fails cleanly when unset
    const prevGwEnv = process.env.AISAAS_ML_GATEWAY_URL
    try {
      delete process.env.AISAAS_ML_GATEWAY_URL
      const missingBaseRes = await runCli([
        'console',
        'ai',
        'gateways',
        'set',
        '--id',
        'modal-ml',
        '--provider',
        'openai-compatible',
        '--secret-name',
        'MODAL_ML_API_KEY',
        '--env',
        'production',
        ...common,
        '--json',
      ])
      expect(missingBaseRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(missingBaseRes.stdout).error.code).toBe('MISSING_GATEWAY_FIELDS')

      process.env.AISAAS_ML_GATEWAY_URL = 'https://tenant-ml--aisaas-ml-gateway-api.modal.run/v1'
      const fromEnvRes = await runCli([
        'console',
        'ai',
        'gateways',
        'set',
        '--id',
        'modal-ml',
        '--provider',
        'openai-compatible',
        '--secret-name',
        'MODAL_ML_API_KEY',
        '--env',
        'production',
        ...common,
        '--json',
      ])
      expect(fromEnvRes.exitCode).toBe(EXIT_CODES.OK)
      const modalEntry = gateways.find((g) => g.id === 'modal-ml')
      expect(modalEntry?.base_url).toBe('https://tenant-ml--aisaas-ml-gateway-api.modal.run/v1')
    } finally {
      if (prevGwEnv === undefined) delete process.env.AISAAS_ML_GATEWAY_URL
      else process.env.AISAAS_ML_GATEWAY_URL = prevGwEnv
    }
  })
})
