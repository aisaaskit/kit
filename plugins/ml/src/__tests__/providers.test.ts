import { afterEach, describe, expect, it } from 'vitest'
import {
  CliEnvelopeSchema,
  CommandSpec,
  EXIT_CODES,
  UsageCostRecordSchema,
} from '@aisaaskit/core'
import {
  A4_ML_HUMAN_ACTION,
  CfWorkersAiAdapter,
  DashboardCanaryMutexClient,
  FourTierMlRouter,
  ModalAdapter,
  TogetherAdapter,
  buildCanaryMutexKey,
  execute,
  parseDomainSpec,
  resolveMlProvidersConfig,
  toTogetherJsonl,
  type CuratedDataset,
  type DomainRuleSpec,
} from '../index.js'

interface NodeFs {
  existsSync(path: string): boolean
  mkdirSync(path: string, opts?: { recursive?: boolean }): void
  mkdtempSync(prefix: string): string
  readFileSync(path: string, encoding: 'utf8'): string
  rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void
  writeFileSync(path: string, data: string, encoding: 'utf8'): void
}

interface NodePath {
  dirname(p: string): string
  join(...paths: string[]): string
  resolve(...paths: string[]): string
}

interface NodeOs {
  tmpdir(): string
}

interface NodeUrl {
  fileURLToPath(url: string): string
}

async function loadNodeTestDeps() {
  const fsMod = 'node:fs'
  const pathMod = 'node:path'
  const osMod = 'node:os'
  const urlMod = 'node:url'
  const [fs, path, os, url] = await Promise.all([
    import(fsMod) as Promise<NodeFs>,
    import(pathMod) as Promise<NodePath>,
    import(osMod) as Promise<NodeOs>,
    import(urlMod) as Promise<NodeUrl>,
  ])
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const pluginRoot = path.resolve(here, '..', '..')
  const specFixturePath = path.join(pluginRoot, 'fixtures', 'dtc-compliance-spec.json')
  const spec = parseDomainSpec(fs.readFileSync(specFixturePath, 'utf8'))
  return { fs, path, os, pluginRoot, specFixturePath, spec }
}

const tempDirs: string[] = []

afterEach(async () => {
  const { fs } = await loadNodeTestDeps()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const { fs, path, os } = await loadNodeTestDeps()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  rawBody: unknown
  jsonBody?: Record<string, unknown>
}

function headersToRecord(initHeaders: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!initHeaders) return out
  const h = new Headers(initHeaders)
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

describe('1. ml.provider.status & unified resolveMlProvidersConfig (zero secret leakage + --probe)', () => {
  it('reports unconfigured vs configured state from env and ~/.config/aisaas files, leaks ZERO secrets, and probes live HTTP endpoints', async () => {
    const { fs, path, pluginRoot } = await loadNodeTestDeps()
    const emptyHome = await makeTempDir('ml-home-empty-')

    // Verify commands.json declares ml.provider.status under ["ml", "provider", "status"]
    const allMlCommands = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, 'commands.json'), 'utf8'),
    ) as CommandSpec[]
    const providerCmd = allMlCommands.find((c) => c.id === 'ml.provider.status')
    expect(providerCmd).toBeDefined()
    expect(providerCmd?.path).toEqual(['ml', 'provider', 'status'])

    // 1) Completely unconfigured
    const unconfEnv = CliEnvelopeSchema.parse(
      await execute('ml.provider.status', {
        homeDir: emptyHome,
        envVars: {},
      }),
    )
    expect(unconfEnv.ok).toBe(true)
    expect(unconfEnv.command_id).toBe('ml.provider.status')
    const unconfData = unconfEnv.data as {
      probed: boolean
      providers: Record<
        string,
        { configured: boolean; capabilities: string[]; missing: string[] }
      >
      recommended: Record<string, string>
    }
    expect(unconfData.probed).toBe(false)
    expect(unconfData.providers.together.configured).toBe(false)
    expect(unconfData.providers.together.missing).toContain('TOGETHER_API_KEY')
    expect(unconfData.providers.modal.configured).toBe(false)
    expect(unconfData.providers.modal.missing).toEqual([
      'MODAL_TOKEN_ID',
      'MODAL_TOKEN_SECRET',
    ])
    expect(unconfData.providers['cf-workers-ai'].configured).toBe(false)
    expect(unconfData.providers['dashboard-locks'].configured).toBe(false)
    expect(unconfData.recommended).toEqual({
      text_train_and_l1: 'together',
      grpo_and_vlm_l1_5: 'modal',
      edge_l1: 'cf-workers-ai',
    })

    // 2) Configured via ~/.config/aisaas/ml-providers.json + ~/.config/aisaas/auth.json + AISAAS_HOME_DIR
    const fileHome = await makeTempDir('ml-home-configured-')
    const configDir = path.join(fileHome, '.config', 'aisaas')
    fs.mkdirSync(configDir, { recursive: true })

    const togetherSecret = 'tgp_v1_ULTRA_SECRET_TOGETHER_998877'
    const modalIdSecret = 'ak-MODAL_ID_SECRET_112233'
    const modalTokSecret = 'as-MODAL_TOK_SECRET_445566'
    const cfTokenSecret = 'cf_SUPER_SECRET_WORKERS_AI_778899'
    const dashTokenSecret = 'aisaas_pat_DASHBOARD_LOCK_SECRET_001122'

    fs.writeFileSync(
      path.join(configDir, 'ml-providers.json'),
      JSON.stringify({
        together: {
          apiKey: togetherSecret,
          baseUrl: 'https://api.together.xyz/v1',
        },
        modal: {
          tokenId: modalIdSecret,
          tokenSecret: modalTokSecret,
          trainUrl: 'https://modal.example.run/train',
          quantizeUrl: 'https://modal.example.run/quantize',
          deployUrl: 'https://modal.example.run/deploy',
          inferenceUrl: 'https://modal.example.run',
        },
        'cf-workers-ai': {
          accountId: 'cf-acct-12345',
          apiToken: cfTokenSecret,
        },
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(configDir, 'auth.json'),
      JSON.stringify({
        control_url: 'https://control.aisaas.example',
        access_token: dashTokenSecret,
      }),
      'utf8',
    )

    const resolved = await resolveMlProvidersConfig({
      env: { AISAAS_HOME_DIR: fileHome },
    })
    expect(resolved.together.configured).toBe(true)
    expect(resolved.modal.configured).toBe(true)
    expect(resolved.cfWorkersAi.configured).toBe(true)
    expect(resolved.dashboardLocks.configured).toBe(true)

    // Even JSON.stringify(resolved) MUST NOT leak any raw secret token!
    const serializedConfig = JSON.stringify(resolved)
    for (const secret of [
      togetherSecret,
      modalIdSecret,
      modalTokSecret,
      cfTokenSecret,
      dashTokenSecret,
    ]) {
      expect(serializedConfig).not.toContain(secret)
    }

    // 3) --probe pings all 4 configured providers and reports HTTP status + latency without leaking secrets
    const probeCalls: string[] = []
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      probeCalls.push(url)
      if (url === 'https://api.together.xyz/v1/models') {
        return jsonResponse({ data: [{ id: 'Qwen/Qwen2.5-3B-Instruct' }] }, 200)
      }
      if (url === 'https://modal.example.run/v1/models') {
        return jsonResponse({ data: [{ id: 'qwen3.5-vl-4b-lora' }] }, 200)
      }
      if (url === 'https://api.cloudflare.com/client/v4/accounts/cf-acct-12345/ai/finetunes') {
        return jsonResponse({ success: true, result: [] }, 200)
      }
      if (url === 'https://control.aisaas.example/health') {
        return jsonResponse({ ok: true }, 200)
      }
      return jsonResponse({ error: 'unexpected url' }, 404)
    }

    const probedEnv = CliEnvelopeSchema.parse(
      await execute('ml.provider.status', {
        envVars: { AISAAS_HOME_DIR: fileHome },
        fetchFn: mockFetch,
        flags: { probe: true },
      }),
    )
    expect(probedEnv.ok).toBe(true)
    const serializedEnvelope = JSON.stringify(probedEnv)
    for (const secret of [
      togetherSecret,
      modalIdSecret,
      modalTokSecret,
      cfTokenSecret,
      dashTokenSecret,
    ]) {
      expect(serializedEnvelope).not.toContain(secret)
    }

    expect(probeCalls.sort()).toEqual(
      [
        'https://api.together.xyz/v1/models',
        'https://modal.example.run/v1/models',
        'https://api.cloudflare.com/client/v4/accounts/cf-acct-12345/ai/finetunes',
        'https://control.aisaas.example/health',
      ].sort(),
    )

    const probedData = probedEnv.data as {
      probed: boolean
      providers: Record<
        string,
        {
          configured: boolean
          probe: { attempted: boolean; reachable: boolean; status: number; latencyMs: number }
        }
      >
    }
    expect(probedData.probed).toBe(true)
    for (const key of ['together', 'modal', 'cf-workers-ai', 'dashboard-locks']) {
      expect(probedData.providers[key].configured).toBe(true)
      expect(probedData.providers[key].probe.attempted).toBe(true)
      expect(probedData.providers[key].probe.reachable).toBe(true)
      expect(probedData.providers[key].probe.status).toBe(200)
      expect(probedData.providers[key].probe.latencyMs).toBeGreaterThanOrEqual(1)
    }
  })

  it('reports endpoints_not_deployed when Modal tokens exist without web endpoints (never probing gRPC api.modal.com/health), and handles 415/OPTIONS on configured endpoints', async () => {
    const emptyHome = await makeTempDir('ml-home-probe-415-')
    let unexpectedCalls = 0

    // 1) Token-only Modal without Web Endpoints MUST NOT send HTTP/JSON to gRPC api.modal.com/health
    const noEndpointsEnv = CliEnvelopeSchema.parse(
      await execute('ml.provider.status', {
        homeDir: emptyHome,
        envVars: {
          MODAL_TOKEN_ID: 'ak-test',
          MODAL_TOKEN_SECRET: 'as-test',
        },
        fetchFn: async () => {
          unexpectedCalls += 1
          return new Response('should not be called', { status: 415 })
        },
        flags: { probe: true },
      }),
    )
    expect(unexpectedCalls).toBe(0)
    expect(noEndpointsEnv.ok).toBe(true)
    expect(noEndpointsEnv.verdict).toBe('inconclusive')
    expect(noEndpointsEnv.notices.some((n) => n.includes('endpoints_not_deployed'))).toBe(true)
    const noEpData = noEndpointsEnv.data as {
      degraded: boolean
      unreachableProviders: string[]
      providers: { modal: { probe: { attempted: boolean; reachable: boolean; reason: string } } }
    }
    expect(noEpData.degraded).toBe(true)
    expect(noEpData.unreachableProviders).toEqual(['modal'])
    expect(noEpData.providers.modal.probe.attempted).toBe(false)
    expect(noEpData.providers.modal.probe.reachable).toBe(false)
    expect(noEpData.providers.modal.probe.reason).toBe('endpoints_not_deployed')

    // 2) Configured Modal Web Endpoint returning 415 tries OPTIONS fallback and reports degraded if still non-2xx
    const seenHeaders: Record<string, string>[] = []
    const seenMethods: string[] = []
    const fetch415: typeof fetch = async (_input, init) => {
      seenMethods.push(init?.method ?? 'GET')
      seenHeaders.push(headersToRecord(init?.headers))
      return new Response('Unsupported Media Type', { status: 415 })
    }

    const degradedEnv = CliEnvelopeSchema.parse(
      await execute('ml.provider.status', {
        homeDir: emptyHome,
        envVars: {
          MODAL_TOKEN_ID: 'ak-test',
          MODAL_TOKEN_SECRET: 'as-test',
          MODAL_INFERENCE_URL: 'https://modal.example.run',
        },
        fetchFn: fetch415,
        flags: { probe: true },
      }),
    )
    expect(degradedEnv.ok).toBe(true)
    expect(degradedEnv.verdict).toBe('inconclusive')
    expect(degradedEnv.notices.some((n) => n.includes('modal') && n.includes('415'))).toBe(true)
    expect(seenHeaders[0]['content-type']).toBe('application/json')
    expect(seenMethods).toEqual(['GET', 'OPTIONS'])

    const degradedData = degradedEnv.data as {
      degraded: boolean
      unreachableProviders: string[]
      providers: { modal: { probe: { reachable: boolean; status: number } } }
    }
    expect(degradedData.degraded).toBe(true)
    expect(degradedData.unreachableProviders).toEqual(['modal'])
    expect(degradedData.providers.modal.probe.reachable).toBe(false)
    expect(degradedData.providers.modal.probe.status).toBe(415)

    // 3) When OPTIONS fallback returns 204 after GET 415, probe succeeds with verdict: passed
    const fetchOptionsOk: typeof fetch = async (_input, init) => {
      if (init?.method === 'OPTIONS') {
        return new Response(null, { status: 204 })
      }
      return new Response('Unsupported Media Type', { status: 415 })
    }
    const recoveredEnv = CliEnvelopeSchema.parse(
      await execute('ml.provider.status', {
        homeDir: emptyHome,
        envVars: {
          MODAL_TOKEN_ID: 'ak-test',
          MODAL_TOKEN_SECRET: 'as-test',
          MODAL_INFERENCE_URL: 'https://modal.example.run',
        },
        fetchFn: fetchOptionsOk,
        flags: { probe: true },
      }),
    )
    expect(recoveredEnv.ok).toBe(true)
    expect(recoveredEnv.verdict).toBe('passed')
    expect((recoveredEnv.data as { degraded: boolean }).degraded).toBe(false)
  })
})

describe('2. TogetherAdapter: SFT/DPO upload & fine-tuning, GRPO rejection, missing auth, and live FourTierMlRouter L1', () => {
  it('handles missing auth (AWAITING_AUTH), rejects GRPO pointing to modal, uploads SFT & DPO JSONL, and runs live L1 routing', async () => {
    const { fs, path, spec } = await loadNodeTestDeps()
    const workDir = await makeTempDir('ml-together-')
    const emptyHome = await makeTempDir('ml-together-home-')

    const trainCfgPath = path.join(workDir, 'train-cfg.json')
    fs.writeFileSync(
      trainCfgPath,
      JSON.stringify({
        projectId: 'shopguard',
        env: 'sandbox',
        estimatedGpuHours: 2,
        gpuHourlyRateUsd: 2,
        budgetCapUsd: 10,
        nEpochs: 3,
      }),
      'utf8',
    )

    const curatedDataset: CuratedDataset & { dpoPairs: Array<Record<string, unknown>> } = {
      train: [
        {
          recordId: 'rec:1',
          contentHash: 'h1',
          sampleClass: 'l2_teacher_distillation',
          labelClass: 'fda_claim',
          surface: 'body_copy',
          prompt: 'Audit supplement claim',
          inputText: 'Daily magnesium capsule for calm evening routine.',
          outputText: '{"is_compliant":true,"violations":[]}',
          citations: ['21 U.S.C. 321(g)(1)(B)'],
          sourceTraceId: 'tr-1',
          piiRedactionsCount: 0,
        },
      ],
      val: [],
      frozen_golden: [],
      duplicatesRemoved: 0,
      rejectedSamples: [],
      classBalance: { counts: { fda_claim: 1 }, minCount: 1, maxCount: 1, imbalanceRatio: 1, warnings: [] },
      leakageCheckPassed: true,
      datasetDigest: 'digest-sft-dpo-001',
      dpoPairs: [
        {
          pairId: 'dpo:1',
          contentHash: 'h-dpo-1',
          sourceTraceId: 'tr-dpo-1',
          prompt: 'Rewrite acne cure claim safely',
          rejected: 'Cures acne overnight!',
          chosen: 'Helps visibly soothe blemish-prone skin.',
          violations: ['forbidden_term:cures'],
        },
      ],
    }
    const datasetPath = path.join(workDir, 'curated.json')
    fs.writeFileSync(datasetPath, JSON.stringify(curatedDataset), 'utf8')

    // 0) Passing --provider together WITHOUT --submit stays plan-only (zero remote calls / no accidental billing)
    const planOnlyTogether = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: {},
        flags: {
          stage: 'sft',
          base: 'Qwen/Qwen2.5-3B-Instruct',
          config: trainCfgPath,
          provider: 'together',
          dataset: datasetPath,
        },
      }),
    )
    expect(planOnlyTogether.ok).toBe(true)
    expect(planOnlyTogether.command_id).toBe('ml.model.train')
    expect((planOnlyTogether.data as { submitted: boolean; provider: string }).submitted).toBe(false)
    expect((planOnlyTogether.data as { submitted: boolean; provider: string }).provider).toBe('together')

    // 1) Missing TOGETHER_API_KEY with --submit -> AWAITING_AUTH + PROVIDER_AUTH_MISSING
    const missingAuth = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: {},
        flags: {
          stage: 'sft',
          base: 'Qwen/Qwen2.5-3B-Instruct',
          config: trainCfgPath,
          provider: 'together',
          submit: true,
          dataset: datasetPath,
        },
      }),
    )
    expect(missingAuth.ok).toBe(false)
    expect(missingAuth.status).toBe('blocked')
    expect(missingAuth.error?.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(missingAuth.error?.code).toBe('PROVIDER_AUTH_MISSING')
    expect(missingAuth.error?.hint).toContain('TOGETHER_API_KEY')

    // 2) GRPO stage on Together -> clean rejection recommending --provider modal
    const grpoCliRejected = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: { TOGETHER_API_KEY: 'tgp_test_key' },
        flags: {
          stage: 'grpo',
          base: 'Qwen/Qwen2.5-3B-Instruct',
          config: trainCfgPath,
          provider: 'together',
          dataset: datasetPath,
        },
      }),
    )
    expect(grpoCliRejected.ok).toBe(false)
    expect(grpoCliRejected.error?.hint).toContain('--provider modal')

    const directTogether = new TogetherAdapter({ apiKey: 'tgp_test_key' })
    await expect(
      directTogether.submitFineTuneJob({
        stage: 'grpo',
        baseModel: 'Qwen/Qwen2.5-3B-Instruct',
        trainingFileId: 'file-123',
      }),
    ).rejects.toThrow(/--provider modal/)

    // 3) SFT & DPO auto-serialization -> /files upload -> /fine-tuning submission
    const sftJsonl = toTogetherJsonl(curatedDataset, 'sft')
    expect(JSON.parse(sftJsonl).messages).toHaveLength(3)
    const dpoJsonl = toTogetherJsonl(curatedDataset, 'dpo')
    const parsedDpoLine = JSON.parse(dpoJsonl)
    expect(parsedDpoLine.preferred_output[0].content).toBe(
      'Helps visibly soothe blemish-prone skin.',
    )
    expect(parsedDpoLine.non_preferred_output[0].content).toBe('Cures acne overnight!')

    const calls: RecordedCall[] = []
    let uploadCounter = 0
    let jobCounter = 0
    const mockTogetherFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const headers = headersToRecord(init?.headers)
      const recorded: RecordedCall = { url, method, headers, rawBody: init?.body }
      if (typeof init?.body === 'string') {
        recorded.jsonBody = JSON.parse(init.body) as Record<string, unknown>
      }
      calls.push(recorded)

      if (url === 'https://api.together.xyz/v1/files' && method === 'POST') {
        uploadCounter += 1
        expect(init?.body).toBeInstanceOf(FormData)
        const fd = init?.body as FormData
        expect(fd.get('purpose')).toBe('fine-tune')
        return jsonResponse({
          id: `file-tg-${uploadCounter}`,
          filename: `shopguard-${uploadCounter}.jsonl`,
          bytes: 256,
        })
      }
      if (url === 'https://api.together.xyz/v1/fine-tuning' && method === 'POST') {
        jobCounter += 1
        return jsonResponse({
          id: `ft-tg-${jobCounter}`,
          status: 'queued',
        })
      }
      if (url === 'https://api.together.xyz/v1/fine-tuning/ft-tg-1' && method === 'GET') {
        return jsonResponse({
          id: 'ft-tg-1',
          status: 'completed',
          output_name: 'aisaas/qwen2.5-3b-dtc-sft',
        })
      }
      if (url === 'https://api.together.xyz/v1/chat/completions' && method === 'POST') {
        const body = recorded.jsonBody!
        const msgs = body.messages as Array<{ role: string; content: string }>
        const sys = msgs[0].content
        // First L1 attempt emits forbidden term 'cures'; reflexion retry fixes it!
        if (!sys.includes('failed guardrails')) {
          return jsonResponse({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    rewrite: 'This serum cures eczema rapidly.',
                    confidence: 0.93,
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 25 },
          })
        }
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  rewrite: 'Helps visibly calm dry, sensitive skin.',
                  confidence: 0.96,
                }),
              },
            },
          ],
          usage: { prompt_tokens: 150, completion_tokens: 28 },
        })
      }
      return jsonResponse({ error: `Unhandled ${method} ${url}` }, 404)
    }

    // SFT train via execute()
    const sftTrainEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: { TOGETHER_API_KEY: 'tgp_live_mock' },
        fetchFn: mockTogetherFetch,
        flags: {
          stage: 'sft',
          base: 'Qwen/Qwen2.5-3B-Instruct',
          config: trainCfgPath,
          provider: 'together',
          submit: true,
          dataset: datasetPath,
        },
      }),
    )
    expect(sftTrainEnv.ok).toBe(true)
    const sftTrainData = sftTrainEnv.data as {
      provider: string
      submitted: boolean
      trainingFileId: string
      remoteJob: { remoteJobId: string; status: string }
    }
    expect(sftTrainData.provider).toBe('together')
    expect(sftTrainData.submitted).toBe(true)
    expect(sftTrainData.trainingFileId).toBe('file-tg-1')
    expect(sftTrainData.remoteJob.remoteJobId).toBe('ft-tg-1')
    expect(calls[1].jsonBody?.training_method).toEqual({ method: 'sft' })
    expect(calls[1].jsonBody?.lora).toBe(true)

    // DPO train via execute()
    const dpoTrainEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: { TOGETHER_API_KEY: 'tgp_live_mock' },
        fetchFn: mockTogetherFetch,
        flags: {
          stage: 'dpo',
          base: 'Qwen/Qwen2.5-3B-Instruct',
          config: trainCfgPath,
          provider: 'together',
          submit: true,
          dataset: datasetPath,
        },
      }),
    )
    expect(dpoTrainEnv.ok).toBe(true)
    expect(calls[3].jsonBody?.training_method).toEqual({ method: 'dpo', dpo_beta: 0.1 })

    // Status poll
    const togetherLive = new TogetherAdapter({
      apiKey: 'tgp_live_mock',
      fetchFn: mockTogetherFetch,
    })
    const statusRes = await togetherLive.getFineTuneStatus('ft-tg-1')
    expect(statusRes.status).toBe('completed')
    expect(statusRes.fineTunedModel).toBe('aisaas/qwen2.5-3b-dtc-sft')

    // 4) Live FourTierMlRouter L1 invocation via Together /chat/completions (+ 1-shot reflexion retry)
    const router = new FourTierMlRouter({
      projectId: 'shopguard',
      env: 'production',
      spec,
      models: {
        l1: { provider: 'together', model: 'aisaas/qwen2.5-3b-dtc-sft', tier: 'L1' },
        l1_5: { provider: 'modal-vllm', model: 'qwen3.5-vl-4b', tier: 'L1.5' },
        l2: { provider: 'together', model: 'Qwen/Qwen2.5-72B-Instruct', tier: 'L2' },
      },
      invokeL1: togetherLive.createTierInvoker(),
      invokeL2: togetherLive.createTierInvoker(),
    })

    const routed = await router.route({
      operationId: 'op-tg-l1',
      actorKey: 'merchant:m1',
      feature: 'rewriteClaim',
      prompt: 'Rewrite skincare copy safely',
      text: 'Soothing botanical serum',
      surface: 'body_copy',
    })
    expect(routed.tier).toBe('L1')
    expect(routed.reflexionRetried).toBe(true)
    expect(routed.guardrailPassed).toBe(true)
    expect(routed.dpoPair).not.toBeNull()
    expect(routed.usageRecords).toHaveLength(2)
    expect(routed.usageRecords[0].tokens_in).toBe(120)
    expect(routed.usageRecords[1].tokens_in).toBe(150)
    expect(UsageCostRecordSchema.safeParse(routed.usageRecords[0]).success).toBe(true)

    // 5) CLI execute('ml.model.route', { action: 'status', live: true, requests }) + over-budget A4 block before remote submission
    const callsBeforeBlockedTrain = calls.length
    const overBudgetTogether = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: { TOGETHER_API_KEY: 'tgp_live_mock' },
        fetchFn: mockTogetherFetch,
        flags: {
          stage: 'sft',
          base: 'Qwen/Qwen2.5-3B-Instruct',
          config: trainCfgPath,
          'budget-cap-usd': 1,
          provider: 'together',
          submit: true,
          dataset: datasetPath,
        },
      }),
    )
    expect(overBudgetTogether.ok).toBe(false)
    expect(overBudgetTogether.error?.code).toBe(A4_ML_HUMAN_ACTION)
    expect(calls.length).toBe(callsBeforeBlockedTrain) // Zero remote HTTP calls when A4 budget gate blocks!

    const liveReqsPath = path.join(workDir, 'live-reqs.json')
    fs.writeFileSync(
      liveReqsPath,
      JSON.stringify([
        {
          operationId: 'op-cli-live-1',
          actorKey: 'merchant:m1',
          feature: 'rewriteClaim',
          prompt: 'Rewrite skincare copy safely',
          text: 'Gentle hydration serum',
          surface: 'body_copy',
        },
      ]),
      'utf8',
    )
    const { specFixturePath } = await loadNodeTestDeps()
    const cliLiveRoute = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: { TOGETHER_API_KEY: 'tgp_live_mock' },
        fetchFn: mockTogetherFetch,
        flags: {
          action: 'status',
          env: 'production',
          app: 'shopguard',
          candidate: 'aisaas/qwen2.5-3b-dtc-sft',
          spec: specFixturePath,
          requests: liveReqsPath,
          live: true,
        },
      }),
    )
    expect(cliLiveRoute.ok).toBe(true)
    const liveData = cliLiveRoute.data as {
      live: boolean
      simulation: { stats: { totalRequests: number; tierCounts: { L1: number } } }
    }
    expect(liveData.live).toBe(true)
    expect(liveData.simulation.stats.totalRequests).toBe(1)
    expect(liveData.simulation.stats.tierCounts.L1).toBe(1)
  })
})

describe('3. ModalAdapter: GRPO with auto-compiled rules.py verifier, quantize, canary/promote/rollback, and VLM L1.5', () => {
  it('bundles generated rules.py for GRPO, submits quantization after eval gate, updates Multi-LoRA canary/promote/rollback, and invokes VLM L1.5', async () => {
    const { fs, path, specFixturePath, spec } = await loadNodeTestDeps()
    const workDir = await makeTempDir('ml-modal-')
    const emptyHome = await makeTempDir('ml-modal-home-')

    const modalEnv = {
      MODAL_TOKEN_ID: 'ak-modal-test-id',
      MODAL_TOKEN_SECRET: 'as-modal-test-secret',
      MODAL_TRAIN_URL: 'https://aisaas--ml-train.modal.run',
      MODAL_QUANTIZE_URL: 'https://aisaas--ml-quantize.modal.run',
      MODAL_DEPLOY_URL: 'https://aisaas--ml-deploy.modal.run',
      MODAL_INFERENCE_URL: 'https://aisaas--vllm-serve.modal.run',
    }

    const calls: RecordedCall[] = []
    const mockModalFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const headers = headersToRecord(init?.headers)
      const jsonBody =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined
      calls.push({ url, method, headers, rawBody: init?.body, jsonBody })

      expect(headers['modal-key']).toBe('ak-modal-test-id')
      expect(headers['modal-secret']).toBe('as-modal-test-secret')

      if (url === modalEnv.MODAL_TRAIN_URL) {
        return jsonResponse({
          job_id: 'modal-grpo-job-007',
          status: 'running',
          checkpoint_uri: 'modal://vol-models/qwen3.5-4b-grpo-007',
        })
      }
      if (url === modalEnv.MODAL_QUANTIZE_URL) {
        return jsonResponse({
          job_id: 'modal-quant-007',
          artifact_tag: 'ckpt-007-fp8',
          artifact_uri: 'modal://vol-models/ckpt-007-fp8',
          estimated_vram_gb: 5.2,
          compression_ratio: 2,
        })
      }
      if (url === modalEnv.MODAL_DEPLOY_URL) {
        return jsonResponse({
          deployment_id: `modal-dep-${String(jsonBody?.action)}`,
          status: 'active',
        })
      }
      if (url === `${modalEnv.MODAL_INFERENCE_URL}/v1/chat/completions`) {
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_compliant: true,
                  violations: [],
                  confidence: 0.94,
                }),
              },
            },
          ],
          usage: { prompt_tokens: 480, completion_tokens: 42 },
        })
      }
      return jsonResponse({ error: `Unhandled ${url}` }, 404)
    }

    // 1) GRPO training via execute() auto-compiles and attaches Python rules.py verifier + specDigest
    const grpoCfgPath = path.join(workDir, 'grpo.json')
    fs.writeFileSync(
      grpoCfgPath,
      JSON.stringify({
        projectId: 'shopguard',
        env: 'sandbox',
        estimatedGpuHours: 3,
        gpuHourlyRateUsd: 2.5,
        budgetCapUsd: 15,
        groupSize: 8,
      }),
      'utf8',
    )

    const grpoEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: mockModalFetch,
        flags: {
          stage: 'grpo',
          base: 'Qwen/Qwen3.5-4B',
          config: grpoCfgPath,
          provider: 'modal',
          submit: true,
          spec: specFixturePath,
        },
      }),
    )
    expect(grpoEnv.ok).toBe(true)
    const grpoData = grpoEnv.data as {
      provider: string
      submitted: boolean
      bundledVerifier: boolean
      specDigest: string
      remoteJob: { remoteJobId: string; checkpointUri: string }
    }
    expect(grpoData.provider).toBe('modal')
    expect(grpoData.submitted).toBe(true)
    expect(grpoData.bundledVerifier).toBe(true)
    expect(grpoData.specDigest).toHaveLength(64)
    expect(grpoData.remoteJob.remoteJobId).toBe('modal-grpo-job-007')
    expect(grpoData.remoteJob.checkpointUri).toBe('modal://vol-models/qwen3.5-4b-grpo-007')

    const trainCall = calls[0]
    expect(trainCall.jsonBody?.stage).toBe('grpo')
    expect(typeof trainCall.jsonBody?.verifier_py_code).toBe('string')
    expect(String(trainCall.jsonBody?.verifier_py_code)).toContain('def evaluate_compliance')
    expect(trainCall.jsonBody?.spec_digest).toBe(grpoData.specDigest)

    // 2) Quantization job submission after Golden Eval gate passes
    const quantEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.quantize', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: mockModalFetch,
        flags: {
          candidate: 'ckpt-007',
          format: 'fp8',
          provider: 'modal',
          submit: true,
          'eval-verdict': 'passed',
        },
      }),
    )
    expect(quantEnv.ok).toBe(true)
    const quantData = quantEnv.data as {
      submitted: boolean
      artifactTag: string
      remoteJob: { artifactUri: string }
    }
    expect(quantData.submitted).toBe(true)
    expect(quantData.artifactTag).toBe('ckpt-007-fp8')
    expect(quantData.remoteJob.artifactUri).toBe('modal://vol-models/ckpt-007-fp8')

    // 3) Canary deploy (10%), A4 promote (100%), and rollback (0%) webhooks
    const deployEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: mockModalFetch,
        flags: {
          candidate: 'ckpt-007-fp8',
          target: 'modal-vllm',
          canary: 10,
          env: 'production',
          app: 'shopguard',
          'eval-verdict': 'passed',
          submit: true,
        },
      }),
    )
    expect(deployEnv.ok).toBe(true)
    expect((deployEnv.data as { submitted: boolean }).submitted).toBe(true)
    expect(calls[2].jsonBody).toMatchObject({
      project_id: 'shopguard',
      env: 'production',
      candidate_id: 'ckpt-007-fp8',
      canary_pct: 10,
      action: 'canary',
    })

    const approval = {
      approvedBy: 'lead@aisaas.dev',
      approvalToken: 'a4-approval-token-2026',
      approvedAt: '2026-12-20T08:00:00Z',
      action: A4_ML_HUMAN_ACTION,
    }
    const promoteEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: mockModalFetch,
        flags: {
          action: 'promote',
          env: 'production',
          app: 'shopguard',
          candidate: 'ckpt-007-fp8',
          'eval-verdict': 'passed',
          'human-approval': approval,
          provider: 'modal',
          submit: true,
        },
      }),
    )
    expect(promoteEnv.ok).toBe(true)
    expect(calls[3].jsonBody).toMatchObject({
      action: 'promote',
      canary_pct: 100,
      candidate_id: 'ckpt-007-fp8',
    })

    const rollbackEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        cwd: workDir,
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: mockModalFetch,
        flags: {
          action: 'rollback',
          env: 'production',
          app: 'shopguard',
          'baseline-model-id': 'qwen3-32b-baseline',
          provider: 'modal',
          submit: true,
        },
      }),
    )
    expect(rollbackEnv.ok).toBe(true)
    expect(calls[4].jsonBody).toMatchObject({
      action: 'rollback',
      canary_pct: 0,
    })

    // 4) Multimodal VLM (L1.5) invocation with OpenAI vision image_url message format
    const modalAdapter = new ModalAdapter({
      tokenId: modalEnv.MODAL_TOKEN_ID,
      tokenSecret: modalEnv.MODAL_TOKEN_SECRET,
      inferenceUrl: modalEnv.MODAL_INFERENCE_URL,
      fetchFn: mockModalFetch,
    })
    const vlmRouter = new FourTierMlRouter({
      projectId: 'shopguard',
      env: 'production',
      spec,
      models: {
        l1: { provider: 'modal-vllm', model: 'qwen3.5-4b-lora', tier: 'L1' },
        l1_5: { provider: 'modal-vllm', model: 'qwen3.5-vl-4b-lora', tier: 'L1.5' },
        l2: { provider: 'modal-vllm', model: 'qwen3-vl-32b-teacher', tier: 'L2' },
      },
      invokeL1_5: modalAdapter.createTierInvoker(),
      invokeL2: modalAdapter.createTierInvoker(),
    })

    const vlmResult = await vlmRouter.route({
      operationId: 'op-modal-vlm-1',
      actorKey: 'merchant:m2',
      feature: 'labelArtworkAudit',
      prompt: 'Inspect supplement bottle label image for compliance',
      text: 'Front panel dietary supplement 60 capsules',
      surface: 'label_artwork',
      hasVisualInput: true,
      imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      imageMimeType: 'image/png',
    })
    expect(vlmResult.tier).toBe('L1.5')
    expect(vlmResult.guardrailPassed).toBe(true)

    const vlmCall = calls[5]
    const vlmMessages = vlmCall.jsonBody?.messages as Array<{ role: string; content: unknown }>
    expect(Array.isArray(vlmMessages[1].content)).toBe(true)
    const contentParts = vlmMessages[1].content as Array<{
      type: string
      image_url?: { url: string }
    }>
    expect(contentParts[0].type).toBe('text')
    expect(contentParts[1].type).toBe('image_url')
    expect(contentParts[1].image_url?.url.startsWith('data:image/png;base64,')).toBe(true)
  })
})

describe('4. CfWorkersAiAdapter: finetunes list, LoRA deploy, and edge L1 inference', () => {
  it('lists finetunes, deploys LoRA adapter, and executes edge L1 inference with lora parameter', async () => {
    const { spec } = await loadNodeTestDeps()
    const calls: RecordedCall[] = []

    const mockCfFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const headers = headersToRecord(init?.headers)
      const jsonBody =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined
      calls.push({ url, method, headers, rawBody: init?.body, jsonBody })

      expect(headers.authorization).toBe('Bearer cf-edge-token')

      if (
        url === 'https://api.cloudflare.com/client/v4/accounts/acc-999/ai/finetunes' &&
        method === 'GET'
      ) {
        return jsonResponse({
          success: true,
          result: [{ id: 'ft-cf-1', name: 'dtc-lora-v1', model: '@cf/qwen/qwen2.5-3b-instruct' }],
        })
      }
      if (
        url === 'https://api.cloudflare.com/client/v4/accounts/acc-999/ai/finetunes' &&
        method === 'POST'
      ) {
        return jsonResponse({
          success: true,
          result: { id: 'ft-cf-2', status: 'active' },
        })
      }
      if (
        url ===
          'https://api.cloudflare.com/client/v4/accounts/acc-999/ai/run/@cf/qwen/qwen2.5-3b-instruct' &&
        method === 'POST'
      ) {
        return jsonResponse({
          success: true,
          result: {
            response: JSON.stringify({
              rewrite: 'Supports everyday wellness hydration.',
              confidence: 0.91,
            }),
            usage: { prompt_tokens: 95, completion_tokens: 20 },
          },
        })
      }
      return jsonResponse({ success: false }, 404)
    }

    const cf = new CfWorkersAiAdapter({
      accountId: 'acc-999',
      apiToken: 'cf-edge-token',
      fetchFn: mockCfFetch,
    })

    const listed = await cf.listFinetunes()
    expect(listed.finetunes).toHaveLength(1)
    expect(listed.finetunes[0].name).toBe('dtc-lora-v1')

    const deployed = await cf.deployLora({
      model: '@cf/qwen/qwen2.5-3b-instruct',
      candidateId: 'dtc-lora-v2',
      canaryPct: 15,
    })
    expect(deployed.finetuneId).toBe('ft-cf-2')
    expect(calls[1].jsonBody).toMatchObject({
      model: '@cf/qwen/qwen2.5-3b-instruct',
      name: 'dtc-lora-v2',
      public: false,
    })
    expect(calls[1].jsonBody).not.toHaveProperty('canary_pct')

    const router = new FourTierMlRouter({
      projectId: 'shopguard',
      env: 'production',
      spec,
      models: {
        l1: { provider: 'cf-workers-ai', model: '@cf/qwen/qwen2.5-3b-instruct', tier: 'L1' },
        l1_5: { provider: 'modal-vllm', model: 'qwen3.5-vl-4b', tier: 'L1.5' },
        l2: { provider: 'together', model: 'Qwen/Qwen2.5-72B-Instruct', tier: 'L2' },
      },
      invokeL1: cf.createTierInvoker({ candidateId: 'dtc-lora-v2' }),
      invokeL2: cf.createTierInvoker(),
    })

    const res = await router.route({
      operationId: 'op-cf-edge-1',
      actorKey: 'anon:edge-1',
      feature: 'edgeAudit',
      prompt: 'Audit hero headline',
      text: 'Daily botanical drink mix',
      surface: 'above_the_fold',
    })
    expect(res.tier).toBe('L1')
    expect(calls[2].jsonBody?.lora).toBe('dtc-lora-v2')
    expect(res.usageRecords[0].tokens_in).toBe(95)
    expect(res.usageRecords[0].tokens_out).toBe(20)
  })
})

describe('5. DashboardCanaryMutexClient: cloud HTTP acquire (200), contention block (409), inspect, and release (200)', () => {
  it('acquires cloud canary_mutex via HTTP 200, blocks concurrent canary on HTTP 409 current_holder, and releases cleanly', async () => {
    const emptyHome = await makeTempDir('ml-cloudlock-home-')
    const lockKey = buildCanaryMutexKey('shopguard', 'production')
    let heldLease: Record<string, unknown> | null = null
    let deployWebhookCalled = 0

    const mockControlFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {}

      if (url === 'https://control.aisaas.example/v1/control/locks/acquire' && method === 'POST') {
        if (heldLease) {
          return jsonResponse(
            {
              error: 'Canary mutex already held by active growth experiment',
              current_holder: heldLease,
            },
            409,
          )
        }
        heldLease = {
          lock_key: body.lock_key,
          kind: 'canary_mutex',
          lease_id: 'cloud-lease-001',
          fencing_token: 42,
          holder_runner_id: body.holder_runner_id,
          holder_agent_id: body.holder_agent_id,
          expires_at: '2026-12-20T12:00:00Z',
        }
        return jsonResponse(heldLease, 200)
      }

      if (url === 'https://control.aisaas.example/v1/control/locks?active=true' && method === 'GET') {
        return jsonResponse({ locks: heldLease ? [heldLease] : [] }, 200)
      }

      if (url === 'https://control.aisaas.example/v1/control/locks/release' && method === 'POST') {
        if (heldLease && heldLease.lease_id === body.lease_id) {
          heldLease = null
          return jsonResponse({ released: true }, 200)
        }
        return jsonResponse({ released: false }, 404)
      }

      if (url === 'https://aisaas--ml-deploy.modal.run' && method === 'POST') {
        deployWebhookCalled += 1
        return jsonResponse({ deployment_id: 'dep-cloud-1', status: 'active' }, 200)
      }

      return jsonResponse({ error: 'unknown' }, 404)
    }

    // 1) First deploy via CLI with --url and --token acquires cloud lock (200) and invokes Modal deploy
    const firstDeploy = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        homeDir: emptyHome,
        envVars: {
          MODAL_TOKEN_ID: 'm-id',
          MODAL_TOKEN_SECRET: 'm-sec',
          MODAL_DEPLOY_URL: 'https://aisaas--ml-deploy.modal.run',
        },
        fetchFn: mockControlFetch,
        flags: {
          candidate: 'ckpt-101-fp8',
          target: 'modal-vllm',
          canary: 10,
          env: 'production',
          app: 'shopguard',
          url: 'https://control.aisaas.example',
          token: 'ctrl-token-1',
          'holder-agent-id': 'ml-agent-1',
          'eval-verdict': 'passed',
          submit: true,
        },
      }),
    )
    expect(firstDeploy.ok).toBe(true)
    expect(firstDeploy.command_id).toBe('ml.model.deploy')
    expect((firstDeploy.data as { lockLeaseId: string; fencingToken: number }).lockLeaseId).toBe(
      'cloud-lease-001',
    )
    expect((firstDeploy.data as { fencingToken: number }).fencingToken).toBe(42)
    expect(deployWebhookCalled).toBe(1)

    // 2) Inspect active lease directly via DashboardCanaryMutexClient
    const client = new DashboardCanaryMutexClient({
      controlUrl: 'https://control.aisaas.example',
      apiToken: 'ctrl-token-1',
      fetchFn: mockControlFetch,
    })
    const active = await client.getActiveLease(lockKey)
    expect(active?.lease_id).toBe('cloud-lease-001')

    // 3) Second concurrent canary deploy hits HTTP 409 -> CONTRACT_CONFLICT and NEVER calls deploy webhook
    const secondDeploy = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        homeDir: emptyHome,
        envVars: {
          AISAAS_DASHBOARD_URL: 'https://control.aisaas.example',
          DASHBOARD_API_TOKEN: 'ctrl-token-1',
          MODAL_TOKEN_ID: 'm-id',
          MODAL_TOKEN_SECRET: 'm-sec',
          MODAL_DEPLOY_URL: 'https://aisaas--ml-deploy.modal.run',
        },
        fetchFn: mockControlFetch,
        flags: {
          candidate: 'ckpt-102-fp8',
          target: 'modal-vllm',
          canary: 20,
          env: 'production',
          app: 'shopguard',
          'holder-agent-id': 'ml-agent-2',
          'eval-verdict': 'passed',
          submit: true,
        },
      }),
    )
    expect(secondDeploy.ok).toBe(false)
    expect(secondDeploy.error?.exit_code).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    expect(
      (secondDeploy.data as { existingLease: { lease_id: string } }).existingLease.lease_id,
    ).toBe('cloud-lease-001')
    expect(deployWebhookCalled).toBe(1) // Still 1!

    // 4) Rollback releases cloud lock via HTTP 200
    const rollback = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        homeDir: emptyHome,
        envVars: {
          AISAAS_CONTROL_URL: 'https://control.aisaas.example',
          AISAAS_API_TOKEN: 'ctrl-token-1',
        },
        fetchFn: mockControlFetch,
        flags: {
          action: 'rollback',
          env: 'production',
          app: 'shopguard',
          'active-canary-lease-id': 'cloud-lease-001',
        },
      }),
    )
    expect(rollback.ok).toBe(true)
    expect((rollback.data as { releasedCanaryMutex: boolean }).releasedCanaryMutex).toBe(true)
    expect(await client.getActiveLease(lockKey)).toBeNull()
  })
})

describe('6. ml.dataset.synth: real Python generator script execution on disk vs virtual fallback', () => {
  it('executes a real temporary Python script (tmp/gen.py), redacts PII, normalizes contentHash, and falls back when virtual', async () => {
    const { fs, path, specFixturePath } = await loadNodeTestDeps()
    const workDir = await makeTempDir('ml-synth-py-')
    const tmpSubDir = path.join(workDir, 'tmp')
    fs.mkdirSync(tmpSubDir, { recursive: true })

    const pyScriptPath = path.join(tmpSubDir, 'gen.py')
    fs.writeFileSync(
      pyScriptPath,
      [
        'import argparse, json',
        'parser = argparse.ArgumentParser()',
        'parser.add_argument("--count", type=int, required=True)',
        'parser.add_argument("--seed", type=int, required=True)',
        'parser.add_argument("--spec", type=str, default="")',
        'args = parser.parse_args()',
        'items = []',
        'for i in range(args.count):',
        '    items.append({',
        '        "surface": "label_artwork",',
        '        "labelClass": "fda_claim",',
        '        "prompt": f"Audit synthetic label #{i} (seed={args.seed})",',
        '        "inputText": f"Contact founder-{i}@brand.io — clinically proven supplement #{i}",',
        '        "outputText": "Supports everyday wellness balance.",',
        '        "citations": ["21 U.S.C. 321(g)(1)(B)"],',
        '        "bbox_norm": [100, 150, 600, 420],',
        '    })',
        'print(json.dumps(items))',
        '',
      ].join('\n'),
      'utf8',
    )

    const outJsonPath = path.join(workDir, 'py-synth-out.json')
    const realEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.synth', {
        cwd: workDir,
        flags: {
          generator: 'tmp/gen.py',
          count: 4,
          seed: 99,
          spec: specFixturePath,
          out: outJsonPath,
        },
      }),
    )
    expect(realEnv.ok).toBe(true)
    const realData = realEnv.data as {
      out_path: string
      count: number
      generated: number
      executedScript: boolean
      datasetDigest: string
      label_distribution: Record<string, number>
      sample_preview: Array<{ contentHash: string; inputText: string }>
      samples?: unknown
    }
    expect(realData.executedScript).toBe(true)
    expect(realData.generated).toBe(4)
    expect(realData.count).toBe(4)
    expect(realData.out_path).toBe(outJsonPath)
    expect(realData.samples).toBeUndefined()
    expect(realData.sample_preview).toHaveLength(3)
    expect(realData.label_distribution).toEqual({ fda_claim: 4 })
    expect(realData.datasetDigest).toHaveLength(64)
    expect(fs.existsSync(outJsonPath)).toBe(true)
    const writtenOut = JSON.parse(fs.readFileSync(outJsonPath, 'utf8')) as {
      records: Array<{
        contentHash: string
        inputText: string
        piiRedactionsCount: number
        bbox_norm: [number, number, number, number]
      }>
    }
    expect(writtenOut.records).toHaveLength(4)
    for (const s of writtenOut.records) {
      expect(s.contentHash).toHaveLength(64)
      expect(s.inputText).not.toContain('@brand.io')
      expect(s.inputText).toContain('[REDACTED_EMAIL]')
      expect(s.piiRedactionsCount).toBe(1)
      expect(s.bbox_norm).toEqual([100, 150, 600, 420])
    }

    // Verify script-generated dataset passes curate + audit cleanly
    const curatedPath = path.join(workDir, 'py-curated.json')
    const curatedEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.curate', {
        cwd: workDir,
        flags: {
          input: outJsonPath,
          spec: specFixturePath,
          out: curatedPath,
        },
      }),
    )
    expect(curatedEnv.ok).toBe(true)
    const auditEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.audit', {
        cwd: workDir,
        flags: {
          dataset: curatedPath,
          spec: specFixturePath,
        },
      }),
    )
    expect(auditEnv.ok).toBe(true)

    // Virtual non-existent generator path falls back to built-in deterministic synthesizer
    const fallbackEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.synth', {
        cwd: workDir,
        flags: {
          generator: 'virtual/non-existent-gen.py',
          count: 3,
          seed: 99,
          spec: specFixturePath,
        },
      }),
    )
    expect(fallbackEnv.ok).toBe(true)
    const fallbackData = fallbackEnv.data as { generated: number; executedScript: boolean }
    expect(fallbackData.executedScript).toBe(false)
    expect(fallbackData.generated).toBe(3)
  })
})

describe('7. Modal 503 stub_gateway / live_weights_mounted=false traffic shift protection & Together/CF payload hygiene', () => {
  it('detects stub_gateway: true in provider status --probe, blocks production traffic shift to Modal 503 stub, and omits invalid canary_pct on Together/CF', async () => {
    const emptyHome = await makeTempDir('ml-modal-stub-home-')
    const modalEnv = {
      MODAL_TOKEN_ID: 'ak-stub-id',
      MODAL_TOKEN_SECRET: 'as-stub-sec',
      MODAL_DEPLOY_URL: 'https://aisaas--ml-gateway.modal.run/deploy',
      MODAL_INFERENCE_URL: 'https://aisaas--ml-gateway.modal.run',
    }

    const stubFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/models') || url.endsWith('/health')) {
        return jsonResponse({
          object: 'list',
          stub_gateway: true,
          live_weights_mounted: false,
          data: [],
        })
      }
      if (url.endsWith('/deploy')) {
        return jsonResponse(
          {
            detail: 'No live vLLM weights mounted',
            stub_gateway: true,
            live_weights_mounted: false,
          },
          503,
        )
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    }

    // 1) provider status --probe surfaces stub_gateway: true & live_weights_mounted: false as inconclusive
    const statusEnv = CliEnvelopeSchema.parse(
      await execute('ml.provider.status', {
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: stubFetch,
        flags: { probe: true },
      }),
    )
    expect(statusEnv.ok).toBe(true)
    expect(statusEnv.verdict).toBe('inconclusive')
    const statusData = statusEnv.data as {
      degraded: boolean
      stubProviders: string[]
      providers: {
        modal: { probe: { stub_gateway: boolean; live_weights_mounted: boolean } }
      }
    }
    expect(statusData.degraded).toBe(true)
    expect(statusData.stubProviders).toEqual(['modal'])
    expect(statusData.providers.modal.probe.stub_gateway).toBe(true)
    expect(statusData.providers.modal.probe.live_weights_mounted).toBe(false)

    // 2) ml.model.deploy refuses to shift production canary traffic to Modal 503 stub
    const blockedDeploy = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: stubFetch,
        flags: {
          candidate: 'ckpt-stub-001',
          target: 'modal-vllm',
          canary: 10,
          env: 'production',
          app: 'shopguard',
          'eval-verdict': 'passed',
          submit: true,
        },
      }),
    )
    expect(blockedDeploy.ok).toBe(false)
    expect(blockedDeploy.error?.code).toBe('MODAL_STUB_GATEWAY')
    expect(blockedDeploy.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)

    // 3) ml.model.route promote refuses to shift 100% production traffic to Modal 503 stub
    const blockedPromote = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        homeDir: emptyHome,
        envVars: modalEnv,
        fetchFn: stubFetch,
        flags: {
          action: 'promote',
          env: 'production',
          app: 'shopguard',
          candidate: 'ckpt-stub-001',
          'eval-verdict': 'passed',
          'human-approval': {
            approvedBy: 'lead@aisaas.dev',
            approvalToken: 'a4-approval-token-2026',
            approvedAt: '2026-12-25T08:00:00Z',
            action: A4_ML_HUMAN_ACTION,
          },
          provider: 'modal',
          submit: true,
        },
      }),
    )
    expect(blockedPromote.ok).toBe(false)
    expect(blockedPromote.error?.code).toBe('MODAL_STUB_GATEWAY')
    expect(blockedPromote.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)

    // 4) TogetherAdapter.deployCanary omits invalid canary_pct from /endpoints payload
    let togetherDeployBody: Record<string, unknown> | undefined
    const tg = new TogetherAdapter({
      apiKey: 'tgp_test',
      fetchFn: async (_url, init) => {
        togetherDeployBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return jsonResponse({ id: 'ep-tg-1', status: 'active' })
      },
    })
    const tgDep = await tg.deployCanary({
      projectId: 'shopguard',
      env: 'production',
      candidateId: 'aisaas/qwen2.5-3b-sft',
      canaryPct: 15,
      action: 'canary',
    })
    expect(tgDep.canaryPct).toBe(15)
    expect(togetherDeployBody).toBeDefined()
    expect(togetherDeployBody).not.toHaveProperty('canary_pct')
  })
})
