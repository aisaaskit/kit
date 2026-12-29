import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MODAL_WORKER_PY = resolve(__dirname, '../services/ml/modal_worker.py')

const tempDirs: string[] = []
function makeTempDir(prefix = 'ml-modal-worker-'): string {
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

interface ModalWorkerHarnessResult {
  status: number
  body: Record<string, unknown>
}

function invokeModalDeploy(params: {
  modelsRoot: string
  payload: Record<string, unknown>
  setupFiles?: Record<string, string>
  envOverrides?: Record<string, string | undefined>
}): ModalWorkerHarnessResult {
  const pyScript = `
import asyncio, importlib.util, json, os, pathlib, sys, types

# Minimal in-process shims for modal & fastapi so we execute the REAL modal_worker.py logic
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
    def __init__(self, body):
        self._body = body
        self.headers = {}
        self.url = types.SimpleNamespace(path="/deploy")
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

spec = importlib.util.spec_from_file_location("modal_worker_under_test", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

models_root = pathlib.Path(sys.argv[2])
mod.MODELS_ROOT = models_root
setup_files = json.loads(sys.argv[3])
for rel, content in setup_files.items():
    p = models_root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")

web = mod.api()
deploy_fn = web.routes[("POST", "/deploy")]
payload = json.loads(sys.argv[4])

async def run():
    try:
        res = await deploy_fn(Request(payload))
        if isinstance(res, JSONResponse):
            return {"status": res.status_code, "body": res.content}
        return {"status": 200, "body": res}
    except HTTPException as exc:
        return {"status": exc.status_code, "body": {"detail": exc.detail}}

print(json.dumps(asyncio.run(run())))
`
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.AISAAS_MODAL_LIVE_WEIGHTS_MOUNTED
  delete env.AISAAS_MODAL_LIVE_INFERENCE_ENABLED
  for (const [k, v] of Object.entries(params.envOverrides ?? {})) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }

  const out = execFileSync(
    'python3',
    [
      '-c',
      pyScript,
      MODAL_WORKER_PY,
      params.modelsRoot,
      JSON.stringify(params.setupFiles ?? {}),
      JSON.stringify(params.payload),
    ],
    { encoding: 'utf8', env },
  ).trim()

  return JSON.parse(out) as ModalWorkerHarnessResult
}

describe('modal_worker.py 503 stub guard & cross-candidate isolation', () => {
  it('normalizes uppercase env="PRODUCTION" and refuses 503 stub promotion, and rejects invalid env="prod" with 400', () => {
    const root = makeTempDir()

    const upperProd = invokeModalDeploy({
      modelsRoot: root,
      payload: {
        project_id: 'proj-1',
        env: 'PRODUCTION',
        candidate_id: 'cand-a',
        action: 'promote',
        canary_pct: 100,
      },
    })
    expect(upperProd.status).toBe(503)
    expect(upperProd.body.stub_gateway).toBe(true)

    const invalidProd = invokeModalDeploy({
      modelsRoot: root,
      payload: {
        project_id: 'proj-1',
        env: 'prod',
        candidate_id: 'cand-a',
        action: 'promote',
        canary_pct: 100,
      },
    })
    expect(invalidProd.status).toBe(400)
    expect(String(invalidProd.body.detail)).toContain('sandbox | production')
  })

  it('enforces cross-candidate weight isolation and requires live inference runtime flag before production deploy', () => {
    const root = makeTempDir()
    const setupFiles = {
      'quantized/cand-a/model.safetensors': 'dummy-weights',
    }

    // Even when cand-a has weights mounted, production deploy is STILL blocked with 503 while inference is in stub mode
    const stubInferenceBlocked = invokeModalDeploy({
      modelsRoot: root,
      setupFiles,
      payload: {
        project_id: 'proj-1',
        env: 'production',
        candidate_id: 'cand-a',
        action: 'promote',
        canary_pct: 100,
      },
    })
    expect(stubInferenceBlocked.status).toBe(503)
    expect(stubInferenceBlocked.body.live_weights_mounted).toBe(true)
    expect(stubInferenceBlocked.body.live_inference_enabled).toBe(false)

    // With live inference enabled, cand-b MUST STILL be blocked because only cand-a has weights (no global fallback!)
    const crossCandidateBlocked = invokeModalDeploy({
      modelsRoot: root,
      setupFiles,
      envOverrides: { AISAAS_MODAL_LIVE_INFERENCE_ENABLED: '1' },
      payload: {
        project_id: 'proj-1',
        env: 'production',
        candidate_id: 'cand-b',
        action: 'canary',
        canary_pct: 25,
      },
    })
    expect(crossCandidateBlocked.status).toBe(503)
    expect(crossCandidateBlocked.body.live_weights_mounted).toBe(false)

    // With BOTH cand-a weights mounted AND live inference enabled, cand-a production deploy succeeds
    const allowed = invokeModalDeploy({
      modelsRoot: root,
      setupFiles,
      envOverrides: { AISAAS_MODAL_LIVE_INFERENCE_ENABLED: '1' },
      payload: {
        project_id: 'proj-1',
        env: 'PRODUCTION',
        candidate_id: 'cand-a',
        action: 'promote',
        canary_pct: 100,
      },
    })
    expect(allowed.status).toBe(200)
    expect(allowed.body.env).toBe('production')
    expect(allowed.body.stub_gateway).toBe(false)
    expect(allowed.body.live_weights_mounted).toBe(true)
    expect(allowed.body.live_inference_enabled).toBe(true)
  })
})
