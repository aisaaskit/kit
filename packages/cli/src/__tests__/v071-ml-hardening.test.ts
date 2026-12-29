import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  DEFAULT_ML_TEXT_BASE_MODEL,
  execute,
} from '../services/ml/index.js'

const tempDirs: string[] = []
function makeEmptyHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aisaas-v071-ml-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.7.3 ML hardening: ml.model.status, PII redaction guard & default model constants', () => {
  it('exposes canonical default model constant', () => {
    expect(DEFAULT_ML_TEXT_BASE_MODEL).toBe('qwen3.5-4b')
  })

  it('rejects --redact-pii=false on ml.dataset.export instead of silently ignoring it', async () => {
    const res = await execute('ml.dataset.export', {
      flags: {
        from: 'prod-traces',
        'redact-pii': false,
        traces: [],
        project: 'demo-proj',
        'training-opt-in': true,
      },
    })
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe('INVALID_ARGS')
    expect(res.error?.exit_code).toBe(EXIT_CODES.INVALID_ARGS)
    expect(res.error?.reason).toContain('--redact-pii')
  })

  it('supports ml.model.status for Together AI (auto-detected ft-* prefix, status & --cancel)', async () => {
    const homeDir = makeEmptyHome()
    const calls: Array<{ url: string; method: string }> = []
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (url.endsWith('/fine-tuning/ft-abc123/cancel') && method === 'POST') {
        return new Response(
          JSON.stringify({ id: 'ft-abc123', status: 'cancelled' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/fine-tuning/ft-abc123') && method === 'GET') {
        return new Response(
          JSON.stringify({
            id: 'ft-abc123',
            status: 'completed',
            output_name: 'org/qwen3.5-4b-lora-abc123',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 404 })
    }) as typeof fetch

    const statusRes = await execute('ml.model.status', {
      flags: { job: 'ft-abc123' },
      envVars: { TOGETHER_API_KEY: 'tok-test-123' },
      homeDir,
      fetchFn,
    })
    expect(statusRes.ok).toBe(true)
    expect(statusRes.verdict).toBe('passed')
    const data = statusRes.data as Record<string, unknown>
    expect(data.provider).toBe('together')
    expect(data.jobId).toBe('ft-abc123')
    expect(data.status).toBe('completed')
    expect(data.fineTunedModel).toBe('org/qwen3.5-4b-lora-abc123')
    expect(data.cancelled).toBe(false)

    const cancelRes = await execute('ml.model.status', {
      flags: { job: 'ft-abc123', cancel: true },
      envVars: { TOGETHER_API_KEY: 'tok-test-123' },
      homeDir,
      fetchFn,
    })
    expect(cancelRes.ok).toBe(true)
    expect((cancelRes.data as Record<string, unknown>).cancelled).toBe(true)
    expect((cancelRes.data as Record<string, unknown>).status).toBe('cancelled')
    expect(calls).toEqual([
      { url: 'https://api.together.xyz/v1/fine-tuning/ft-abc123', method: 'GET' },
      { url: 'https://api.together.xyz/v1/fine-tuning/ft-abc123/cancel', method: 'POST' },
    ])
  })

  it('supports ml.model.status for Modal (auto-detected modal-* prefix, stubRunner notice & --cancel)', async () => {
    const homeDir = makeEmptyHome()
    const calls: Array<{ url: string; method: string }> = []
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (url.endsWith('/jobs/modal-train-grpo-111/cancel') && method === 'POST') {
        return new Response(
          JSON.stringify({
            job_id: 'modal-train-grpo-111',
            kind: 'train',
            stage: 'grpo',
            status: 'cancelled',
            cancelled_at: '2026-12-27T14:00:00Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/jobs/modal-train-grpo-111') && method === 'GET') {
        return new Response(
          JSON.stringify({
            job_id: 'modal-train-grpo-111',
            kind: 'train',
            stage: 'grpo',
            status: 'completed',
            stub_runner: true,
            checkpoint_uri: 'modal://volumes/aisaas-ml-models/checkpoints/modal-train-grpo-111',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
    }) as typeof fetch

    const envVars = {
      MODAL_TOKEN_ID: 'ak-test',
      MODAL_TOKEN_SECRET: 'as-secret',
      MODAL_TRAIN_URL: 'https://modal.example.app/train',
    }

    const statusRes = await execute('ml.model.status', {
      flags: { job: 'modal-train-grpo-111' },
      envVars,
      homeDir,
      fetchFn,
    })
    expect(statusRes.ok).toBe(true)
    expect(statusRes.verdict).toBe('inconclusive')
    expect(statusRes.notices.some((n) => n.includes('stub_runner'))).toBe(true)
    const data = statusRes.data as Record<string, unknown>
    expect(data.provider).toBe('modal')
    expect(data.stubRunner).toBe(true)
    expect(data.checkpointUri).toBe('modal://volumes/aisaas-ml-models/checkpoints/modal-train-grpo-111')

    const cancelRes = await execute('ml.model.status', {
      flags: { job: 'modal-train-grpo-111', cancel: true },
      envVars,
      homeDir,
      fetchFn,
    })
    expect(cancelRes.ok).toBe(true)
    expect((cancelRes.data as Record<string, unknown>).cancelled).toBe(true)
    expect(calls).toEqual([
      { url: 'https://modal.example.app/jobs/modal-train-grpo-111', method: 'GET' },
      { url: 'https://modal.example.app/jobs/modal-train-grpo-111/cancel', method: 'POST' },
    ])
  })

  it('supports ml.model.status --dry-run and blocks cleanly when credentials are missing', async () => {
    const homeDir = makeEmptyHome()
    const dryRes = await execute('ml.model.status', {
      flags: { job: 'modal-train-sft-999' },
      dryRun: true,
      envVars: {},
      homeDir,
    })
    expect(dryRes.ok).toBe(true)
    expect(dryRes.verdict).toBe('not_applicable')
    expect((dryRes.data as Record<string, unknown>).status).toBe('dry_run_status')

    const blockedRes = await execute('ml.model.status', {
      flags: { job: 'ft-missing-key' },
      envVars: {},
      homeDir,
    })
    expect(blockedRes.ok).toBe(false)
    expect(blockedRes.error?.code).toBe('PROVIDER_AUTH_MISSING')
    expect(blockedRes.error?.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)
  })
})
