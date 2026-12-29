import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  A4_ML_HUMAN_ACTION,
  HumanApprovalSchema,
  evaluateWithSpec,
  generateRuleBundles,
  isValidA4ApprovalToken,
  parseDomainSpec,
  planTrainingJob,
  resolveMlProvidersConfig,
  verifyRuleParity,
  type DomainRuleSpec,
} from '../services/ml/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MODAL_WORKER_PY = resolve(__dirname, '../services/ml/modal_worker.py')
const DTC_SPEC_PATH = resolve(__dirname, 'fixtures/dtc-compliance-spec.json')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

interface ModalHarnessCallResult {
  status: number
  body: Record<string, unknown>
}

interface ModalHarnessOutput {
  trainResult?: Record<string, unknown>
  trainMeta?: Record<string, unknown>
  quantResult?: Record<string, unknown>
  quantMeta?: Record<string, unknown>
  responses: ModalHarnessCallResult[]
}

function runModalWorkerHarness(params: {
  modelsRoot: string
  setupFiles?: Record<string, string>
  envOverrides?: Record<string, string | undefined>
  runStubTrainingJobId?: string
  runStubQuantizeJob?: { jobId: string; candidateId: string; artifactTag: string }
  startLiveVllmMock?: boolean
  requests: Array<{
    method: 'GET' | 'POST'
    path: string
    payload?: Record<string, unknown>
  }>
}): ModalHarnessOutput {
  const pyScript = `
import asyncio, http.server, importlib.util, json, os, pathlib, sys, threading, types

class _DummyImage:
    @classmethod
    def debian_slim(cls, **kw): return cls()
    def pip_install(self, *a, **kw): return self

class _DummyVolume:
    @classmethod
    def from_name(cls, *a, **kw): return cls()
    def reload(self): pass
    def commit(self): pass

class _DummySecret:
    @classmethod
    def from_name(cls, *a, **kw): return cls()

class _DummyApp:
    def __init__(self, name): self.name = name
    def function(self, **kw):
        def dec(fn):
            fn.spawn = lambda *a, **k: types.SimpleNamespace(object_id="call-1")
            return fn
        return dec

modal_mod = types.ModuleType("modal")
modal_mod.App = _DummyApp
modal_mod.Image = _DummyImage
modal_mod.Volume = _DummyVolume
modal_mod.Secret = _DummySecret
modal_mod.asgi_app = lambda **kw: (lambda fn: fn)
sys.modules["modal"] = modal_mod

class HTTPException(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail

class JSONResponse:
    def __init__(self, status_code: int, content):
        self.status_code = status_code
        self.content = content

class Request:
    def __init__(self, body, path="/deploy"):
        self._body = body
        self.headers = {}
        self.url = types.SimpleNamespace(path=path)
    async def json(self):
        return self._body

class FastAPI:
    def __init__(self, **kw):
        self.routes = {}
    def middleware(self, kind):
        def dec(fn): return fn
        return dec
    def get(self, path):
        def dec(fn):
            self.routes[("GET", path)] = fn
            return fn
        return dec
    def post(self, path):
        def dec(fn):
            self.routes[("POST", path)] = fn
            return fn
        return dec

fastapi_mod = types.ModuleType("fastapi")
fastapi_mod.FastAPI = FastAPI
fastapi_mod.HTTPException = HTTPException
fastapi_mod.Request = Request
fastapi_resp_mod = types.ModuleType("fastapi.responses")
fastapi_resp_mod.JSONResponse = JSONResponse
sys.modules["fastapi"] = fastapi_mod
sys.modules["fastapi.responses"] = fastapi_resp_mod

cfg = json.loads(sys.argv[2])
server = None
if cfg.get("startLiveVllmMock"):
    class _VllmHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            body = json.dumps({"ok": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req_data = json.loads(raw.decode("utf-8"))
            body = json.dumps({
                "id": "chatcmpl-live-mock",
                "model": req_data.get("model"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}}],
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _VllmHandler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    os.environ["AISAAS_MODAL_VLLM_BACKEND_URL"] = f"http://127.0.0.1:{port}"

spec = importlib.util.spec_from_file_location("modal_worker_v062", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

models_root = pathlib.Path(cfg["modelsRoot"])
mod.MODELS_ROOT = models_root

out = {"responses": []}

train_job_id = cfg.get("runStubTrainingJobId")
if train_job_id:
    job_dir = models_root / "jobs" / train_job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / "manifest.json").write_text(json.dumps({
        "job_id": train_job_id,
        "stage": "sft",
        "base_model": "qwen2.5-3b-instruct",
        "status": "submitted",
    }), encoding="utf-8")
    out["trainResult"] = mod.run_training_gpu(train_job_id)
    out["trainMeta"] = json.loads((models_root / "checkpoints" / train_job_id / "adapter_meta.json").read_text("utf-8"))

quant_cfg = cfg.get("runStubQuantizeJob")
if quant_cfg:
    q_job_id = quant_cfg["jobId"]
    q_dir = models_root / "jobs" / q_job_id
    q_dir.mkdir(parents=True, exist_ok=True)
    (q_dir / "manifest.json").write_text(json.dumps({
        "job_id": q_job_id,
        "candidate_id": quant_cfg["candidateId"],
        "artifact_tag": quant_cfg["artifactTag"],
        "format": "fp8",
        "target_runtime": "modal-vllm",
        "status": "submitted",
    }), encoding="utf-8")
    out["quantResult"] = mod.run_quantize_gpu(q_job_id)
    out["quantMeta"] = json.loads((models_root / "quantized" / quant_cfg["artifactTag"] / "quantize_meta.json").read_text("utf-8"))

for rel, content in (cfg.get("setupFiles") or {}).items():
    p = models_root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")

web = mod.api()

async def run():
    for req_spec in cfg["requests"]:
        fn = web.routes[(req_spec["method"], req_spec["path"])]
        try:
            if req_spec["method"] == "GET":
                res = fn()
            else:
                res = await fn(Request(req_spec.get("payload") or {}, req_spec["path"]))
            if isinstance(res, JSONResponse):
                out["responses"].append({"status": res.status_code, "body": res.content})
            else:
                out["responses"].append({"status": 200, "body": res})
        except HTTPException as exc:
            out["responses"].append({"status": exc.status_code, "body": {"detail": exc.detail}})

try:
    asyncio.run(run())
finally:
    if server is not None:
        server.shutdown()
        server.server_close()

print(json.dumps(out))
`

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.AISAAS_MODAL_LIVE_WEIGHTS_MOUNTED
  delete env.AISAAS_MODAL_LIVE_INFERENCE_ENABLED
  delete env.AISAAS_MODAL_VLLM_BACKEND_URL
  delete env.AISAAS_MODAL_VLLM_URL
  delete env.AISAAS_MODAL_VLLM_ENGINE_READY
  delete env.AISAAS_MODAL_STUB_GATEWAY
  for (const [k, v] of Object.entries(params.envOverrides ?? {})) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }

  const raw = execFileSync('python3', ['-c', pyScript, MODAL_WORKER_PY, JSON.stringify(params)], {
    encoding: 'utf8',
    env,
  }).trim()

  return JSON.parse(raw) as ModalHarnessOutput
}

describe('v0.6.2 plugin-ml regressions: modal_worker.py stub & live vLLM guards', () => {
  it('blocks production canary/promote (503) and chat for stub_runner=true or empty .safetensors even with AISAAS_MODAL_LIVE_INFERENCE_ENABLED=1 when no live vLLM backend is healthy', () => {
    const root1 = makeTempDir('ml-modal-stub-artifact-')

    // 1. Plant stub_runner=true metadata alongside forged .safetensors inside artifact dirs
    const stubArtifactRes = runModalWorkerHarness({
      modelsRoot: root1,
      setupFiles: {
        'quantized/cand-stub-fp8/quantize_meta.json': JSON.stringify({
          candidate_id: 'cand-stub',
          artifact_tag: 'cand-stub-fp8',
          stub_runner: true,
        }),
        'quantized/cand-stub-fp8/model.safetensors': 'forged-non-empty-safetensors-bytes',
        'checkpoints/train-job-1/adapter_meta.json': JSON.stringify({
          job_id: 'train-job-1',
          stub_runner: true,
        }),
        'checkpoints/train-job-1/adapter.safetensors': 'forged-adapter-bytes',
        'quantized/cand-empty/model.safetensors': '',
      },
      envOverrides: {
        AISAAS_MODAL_LIVE_INFERENCE_ENABLED: '1',
      },
      requests: [
        {
          method: 'POST',
          path: '/deploy',
          payload: {
            project_id: 'proj-ml',
            env: 'production',
            candidate_id: 'cand-stub',
            action: 'canary',
            canary_pct: 10,
          },
        },
        {
          method: 'POST',
          path: '/deploy',
          payload: {
            project_id: 'proj-ml',
            env: 'production',
            candidate_id: 'cand-stub',
            action: 'promote',
            canary_pct: 100,
          },
        },
        {
          method: 'POST',
          path: '/deploy',
          payload: {
            project_id: 'proj-ml',
            env: 'production',
            candidate_id: 'cand-empty',
            action: 'promote',
            canary_pct: 100,
          },
        },
        {
          method: 'POST',
          path: '/v1/chat/completions',
          payload: {
            model: 'cand-stub',
            messages: [{ role: 'user', content: 'ping' }],
          },
        },
      ],
    })

    const [canaryStub, promoteStub, promoteEmpty, chatNoBackend] = stubArtifactRes.responses
    expect(canaryStub.status).toBe(503)
    expect(canaryStub.body.stub_gateway).toBe(true)
    expect(canaryStub.body.live_weights_mounted).toBe(false)

    expect(promoteStub.status).toBe(503)
    expect(promoteStub.body.stub_gateway).toBe(true)
    expect(promoteStub.body.live_weights_mounted).toBe(false)

    expect(promoteEmpty.status).toBe(503)
    expect(promoteEmpty.body.stub_gateway).toBe(true)
    expect(promoteEmpty.body.live_weights_mounted).toBe(false)

    // Without a live vLLM backend URL, /v1/chat/completions stays 503 stub_gateway=true
    expect(chatNoBackend.status).toBe(503)
    expect(chatNoBackend.body.stub_gateway).toBe(true)
    expect(chatNoBackend.body.live_vllm_engine).toBe(false)

    // 2. Non-empty forged .safetensors (no stub meta) + AISAAS_MODAL_LIVE_INFERENCE_ENABLED=1 + unreachable vLLM backend URL -> 503
    const root2 = makeTempDir('ml-modal-dead-vllm-')
    const deadVllmRes = runModalWorkerHarness({
      modelsRoot: root2,
      setupFiles: {
        'quantized/cand-real-file/model.safetensors': 'forged-weight-payload',
      },
      envOverrides: {
        AISAAS_MODAL_LIVE_INFERENCE_ENABLED: '1',
        AISAAS_MODAL_VLLM_BACKEND_URL: 'http://127.0.0.1:1',
      },
      requests: [
        {
          method: 'POST',
          path: '/deploy',
          payload: {
            project_id: 'proj-ml',
            env: 'production',
            candidate_id: 'cand-real-file',
            action: 'canary',
            canary_pct: 15,
          },
        },
        {
          method: 'POST',
          path: '/deploy',
          payload: {
            project_id: 'proj-ml',
            env: 'production',
            candidate_id: 'cand-real-file',
            action: 'promote',
            canary_pct: 100,
          },
        },
        {
          method: 'GET',
          path: '/health',
        },
      ],
    })

    const [deadCanary, deadPromote, deadHealth] = deadVllmRes.responses
    expect(deadCanary.status).toBe(503)
    expect(deadCanary.body.stub_gateway).toBe(true)
    expect(deadCanary.body.live_vllm_engine).toBe(false)

    expect(deadPromote.status).toBe(503)
    expect(deadPromote.body.stub_gateway).toBe(true)
    expect(deadPromote.body.live_vllm_engine).toBe(false)

    expect(deadHealth.status).toBe(200)
    expect(deadHealth.body.stub_gateway).toBe(true)
    expect(deadHealth.body.live_vllm_engine).toBe(false)

    // 3. Positive contrast: healthy local vLLM backend + non-stub weights -> deploy 200 & chat proxy 200
    const root3 = makeTempDir('ml-modal-live-vllm-')
    const liveVllmRes = runModalWorkerHarness({
      modelsRoot: root3,
      setupFiles: {
        'quantized/cand-live/model.safetensors': 'real-quantized-weights',
      },
      startLiveVllmMock: true,
      requests: [
        {
          method: 'POST',
          path: '/deploy',
          payload: {
            project_id: 'proj-ml',
            env: 'production',
            candidate_id: 'cand-live',
            action: 'promote',
            canary_pct: 100,
          },
        },
        {
          method: 'POST',
          path: '/v1/chat/completions',
          payload: {
            model: 'cand-live',
            messages: [{ role: 'user', content: 'hello' }],
          },
        },
      ],
    })

    const [livePromote, liveChat] = liveVllmRes.responses
    expect(livePromote.status).toBe(200)
    expect(livePromote.body.stub_gateway).toBe(false)
    expect(livePromote.body.live_vllm_engine).toBe(true)
    expect(liveChat.status).toBe(200)
    expect(liveChat.body.id).toBe('chatcmpl-live-mock')
  })
})

describe('v0.6.2 plugin-ml regressions: resolveMlProvidersConfig targetEnv isolation & AISAAS_CONSOLE_*', () => {
  it('never leaks prod.env into targetEnv="sandbox" and supports AISAAS_CONSOLE_URL/AISAAS_CONSOLE_TOKEN', async () => {
    // 1. prod.env exists, sandbox.env does NOT exist -> targetEnv: 'sandbox' MUST NOT read prod.env
    const homeNoSandbox = makeTempDir('ml-home-no-sandbox-')
    const cfgDir1 = join(homeNoSandbox, '.config', 'aisaas')
    mkdirSync(cfgDir1, { recursive: true })
    writeFileSync(
      join(cfgDir1, 'prod.env'),
      [
        'AISAAS_CONSOLE_URL=https://prod.console.example.com',
        'AISAAS_CONSOLE_TOKEN=prod-secret-token-xyz',
      ].join('\n'),
      'utf8',
    )

    const sandboxWithoutFile = await resolveMlProvidersConfig({
      env: {},
      homeDir: homeNoSandbox,
      targetEnv: 'sandbox',
    })
    expect(sandboxWithoutFile.dashboardLocks.controlUrl).toBeUndefined()
    expect(sandboxWithoutFile.dashboardLocks.apiToken).toBeUndefined()
    expect(sandboxWithoutFile.dashboardLocks.configured).toBe(false)

    // 2. Both prod.env and sandbox.env (with export AISAAS_CONSOLE_*) exist -> strictly isolated per targetEnv
    const homeBoth = makeTempDir('ml-home-both-envs-')
    const cfgDir2 = join(homeBoth, '.config', 'aisaas')
    mkdirSync(cfgDir2, { recursive: true })
    writeFileSync(
      join(cfgDir2, 'prod.env'),
      [
        'AISAAS_CONTROL_URL=https://prod.control.example.com/',
        'AISAAS_API_TOKEN=prod-api-token-999',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(cfgDir2, 'sandbox.env'),
      [
        'export AISAAS_CONSOLE_URL="https://sandbox.console.example.com/"',
        'export AISAAS_CONSOLE_TOKEN="sbx-console-token-123"',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(cfgDir2, 'auth.json'),
      JSON.stringify({
        console_url: 'https://auth-fallback.example.com',
        access_token: 'auth-fallback-token',
      }),
      'utf8',
    )

    const sandboxCfg = await resolveMlProvidersConfig({
      env: {},
      homeDir: homeBoth,
      targetEnv: 'sandbox',
    })
    expect(sandboxCfg.dashboardLocks.configured).toBe(true)
    expect(sandboxCfg.dashboardLocks.controlUrl).toBe('https://sandbox.console.example.com')
    expect(sandboxCfg.dashboardLocks.apiToken).toBe('sbx-console-token-123')

    const prodCfg = await resolveMlProvidersConfig({
      env: {},
      homeDir: homeBoth,
      targetEnv: 'production',
    })
    expect(prodCfg.dashboardLocks.configured).toBe(true)
    expect(prodCfg.dashboardLocks.controlUrl).toBe('https://prod.control.example.com')
    expect(prodCfg.dashboardLocks.apiToken).toBe('prod-api-token-999')

    // 3. Partial sandbox.env (URL only, no token) MUST NOT stitch token from prod.env or auth.json
    const homePartial = makeTempDir('ml-home-partial-sandbox-')
    const cfgDir3 = join(homePartial, '.config', 'aisaas')
    mkdirSync(cfgDir3, { recursive: true })
    writeFileSync(
      join(cfgDir3, 'prod.env'),
      [
        'AISAAS_CONSOLE_URL=https://prod.example.com',
        'AISAAS_CONSOLE_TOKEN=prod-tok',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(cfgDir3, 'sandbox.env'),
      'AISAAS_CONSOLE_URL=https://sandbox-only-url.example.com\n',
      'utf8',
    )
    writeFileSync(
      join(cfgDir3, 'auth.json'),
      JSON.stringify({ access_token: 'leaked-auth-token' }),
      'utf8',
    )

    const partialSandbox = await resolveMlProvidersConfig({
      env: {},
      homeDir: homePartial,
      targetEnv: 'sandbox',
    })
    expect(partialSandbox.dashboardLocks.controlUrl).toBe('https://sandbox-only-url.example.com')
    expect(partialSandbox.dashboardLocks.apiToken).toBeUndefined()
    expect(partialSandbox.dashboardLocks.configured).toBe(false)

    // 4. Process env AISAAS_CONSOLE_URL / AISAAS_CONSOLE_TOKEN take priority over legacy env names
    const envPriority = await resolveMlProvidersConfig({
      env: {
        AISAAS_CONSOLE_URL: 'https://console-env.example.com/',
        AISAAS_CONSOLE_TOKEN: 'console-env-token',
        AISAAS_CONTROL_URL: 'https://legacy-control.example.com',
        AISAAS_API_TOKEN: 'legacy-api-token',
      },
      homeDir: homeBoth,
      targetEnv: 'sandbox',
    })
    expect(envPriority.dashboardLocks.controlUrl).toBe('https://console-env.example.com')
    expect(envPriority.dashboardLocks.apiToken).toBe('console-env-token')
  })
})

describe('v0.6.2 plugin-ml regressions: sync-spec lookbehind guard & re.ASCII non-ASCII parity', () => {
  function loadBaseSpec(): DomainRuleSpec {
    return parseDomainSpec(readFileSync(DTC_SPEC_PATH, 'utf8'))
  }

  it('rejects JS variable-length lookbehind patterns like (?<=a+) while accepting fixed-width lookbehind', () => {
    const base = loadBaseSpec()

    const badPatterns = ['(?<=a+)cure', '(?<!\\w+)miracle', '(?<=ab|abc)claim']
    for (const pattern of badPatterns) {
      const brokenSpec = {
        ...base,
        rules: [
          {
            ...base.rules[0],
            id: 'TEST_VAR_LOOKBEHIND',
            pattern,
            negation_rules: [],
          },
        ],
        contextual_checks: [],
      }

      expect(() => parseDomainSpec(brokenSpec)).toThrowError(AisaasError)
      expect(() => parseDomainSpec(brokenSpec)).toThrow(/variable-length lookbehind/i)
    }

    // Fixed-width positive/negative lookbehind & equal-width alternation are valid in both JS and Python re
    const fixedSpec = parseDomainSpec({
      ...base,
      rules: [
        {
          ...base.rules[0],
          id: 'TEST_FIXED_LOOKBEHIND',
          pattern: '(?<=no |un-)cure',
          negation_rules: [],
        },
      ],
      contextual_checks: [],
    })
    expect(fixedSpec.rules[0].pattern).toBe('(?<=no |un-)cure')
  })

  it('emits re.ASCII in generated rules.py and preserves exact TS<->Python parity on non-ASCII text', async () => {
    const base = loadBaseSpec()
    const nonAsciiSpec = parseDomainSpec({
      ...base,
      forbidden_terms: ['miracle'],
      rules: [
        {
          ...base.rules[0],
          id: 'ASCII_WORD_BOUNDARY_CURE',
          pattern: '\\bcure\\b',
          negation_rules: [],
        },
        {
          ...base.rules[0],
          id: 'ASCII_DIGITS_PCT',
          pattern: '\\b\\d{2,}%',
          negation_rules: [],
        },
      ],
      contextual_checks: [],
    })

    const bundles = generateRuleBundles(nonAsciiSpec)
    expect(bundles.pyCode).toContain('re.ASCII')
    expect(bundles.pyCode).toContain('re.IGNORECASE | re.ASCII')

    // Non-ASCII cases where Python WITHOUT re.ASCII diverges from JavaScript:
    // 1) CJK chars adjacent to ASCII word ("治疗cure疗效", "奇迹miracle效果"):
    //    JS \b is ASCII-only (matches); Python Unicode \b treats CJK as \w (would fail without re.ASCII).
    // 2) Full-width & Arabic-Indic digits ("１００%", "١٢٣%"):
    //    JS \d is ASCII [0-9] (no match); Python Unicode \d matches them without re.ASCII.
    const testCases = [
      {
        id: 'cjk-adjacent-word-boundary',
        input: {
          text: '这款产品号称治疗cure疗效显著，不要相信奇迹miracle效果',
          surface: 'pdp',
        },
      },
      {
        id: 'unicode-fullwidth-and-arabic-digits',
        input: {
          text: '宣称有效率高达１００%以及١٢٣%临床数据',
          surface: 'pdp',
        },
      },
      {
        id: 'ascii-digits-match',
        input: {
          text: '宣称有效率高达100%临床数据',
          surface: 'pdp',
        },
      },
    ]

    const parity = await verifyRuleParity(nonAsciiSpec, testCases)
    expect(parity.executedGeneratedTs).toBe(true)
    expect(parity.executedGeneratedPy).toBe(true)
    expect(parity.mismatchedCases).toEqual([])
    expect(parity.passed).toBe(true)

    // Sanity-check exact semantics on the non-ASCII cases (not vacuously empty)
    const cjkEval = evaluateWithSpec(nonAsciiSpec, testCases[0].input)
    expect(cjkEval.findings.map((f) => f.rule_id)).toEqual(['ASCII_WORD_BOUNDARY_CURE'])
    expect(cjkEval.forbidden_term_hits).toEqual(['miracle'])

    const unicodeDigitsEval = evaluateWithSpec(nonAsciiSpec, testCases[1].input)
    expect(unicodeDigitsEval.findings).toEqual([])

    const asciiDigitsEval = evaluateWithSpec(nonAsciiSpec, testCases[2].input)
    expect(asciiDigitsEval.findings.map((f) => f.rule_id)).toEqual(['ASCII_DIGITS_PCT'])
  })
})

describe('v0.6.2 plugin-ml regressions: train A4 approvalToken hardening', () => {
  const rejectedTokens = [
    'aaaaaaaa',
    'aaaaaaaaaaaaaaaa',
    'placeholder',
    'placeholder-token-2026',
    'test-token-20261227',
    'none-approved-2026',
    'abcdabcdabcdabcd',
    '1234567890123456',
    'too-short-1',
    'bad token with space 123',
  ]

  const acceptedTokens = [
    'hmac-sha256:9f86d081884c7d659a2feaa0c55ad015',
    'a4-human-approved-20261227',
    'k9M2pQ7xR4vN8wL5zT3bC6fJ',
    'eyJhbGciOiJIUzI1NiJ9.eyJhcHByb3ZlZCI6dHJ1ZX0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ]

  it('rejects low-entropy and placeholder approvalToken values in HumanApprovalSchema and over-budget planTrainingJob', () => {
    for (const badToken of rejectedTokens) {
      expect(isValidA4ApprovalToken(badToken), `expected "${badToken}" to be rejected`).toBe(false)

      const schemaRes = HumanApprovalSchema.safeParse({
        approvedBy: 'ml-owner@example.com',
        approvalToken: badToken,
        approvedAt: '2026-12-27T12:00:00Z',
        action: A4_ML_HUMAN_ACTION,
      })
      expect(schemaRes.success).toBe(false)

      const plan = planTrainingJob({
        projectId: 'proj-ml',
        env: 'sandbox',
        stage: 'sft',
        baseModel: 'qwen2.5-3b-instruct',
        configPath: 'ml/configs/sft.json',
        datasetDigest: 'a'.repeat(64),
        estimatedGpuHours: 10,
        gpuHourlyRateUsd: 5,
        budgetCapUsd: 20,
        humanApproval: {
          approvedBy: 'ml-owner@example.com',
          approvalToken: badToken,
          approvedAt: '2026-12-27T12:00:00Z',
          action: A4_ML_HUMAN_ACTION,
        },
      })
      expect(plan.status, `expected planTrainingJob to block "${badToken}"`).toBe('blocked')
      expect(plan.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(plan.requiresHumanApproval).toBe(true)
      expect(plan.a4Action).toBe(A4_ML_HUMAN_ACTION)
    }
  })

  it('accepts signed and high-entropy compliant A4 approvalToken values in over-budget planTrainingJob', () => {
    for (const goodToken of acceptedTokens) {
      expect(isValidA4ApprovalToken(goodToken), `expected "${goodToken}" to be accepted`).toBe(true)

      const plan = planTrainingJob({
        projectId: 'proj-ml',
        env: 'sandbox',
        stage: 'sft',
        baseModel: 'qwen2.5-3b-instruct',
        configPath: 'ml/configs/sft.json',
        datasetDigest: 'a'.repeat(64),
        estimatedGpuHours: 10,
        gpuHourlyRateUsd: 5,
        budgetCapUsd: 20,
        humanApproval: {
          approvedBy: 'ml-owner@example.com',
          approvalToken: goodToken,
          approvedAt: '2026-12-27T12:00:00Z',
          action: A4_ML_HUMAN_ACTION,
        },
      })
      expect(plan.status, `expected planTrainingJob to accept "${goodToken}"`).toBe('accepted')
      expect(plan.exitCode).toBe(EXIT_CODES.OK)
      expect(plan.overBudget).toBe(true)
    }
  })
})
