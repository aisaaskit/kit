import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  analyzePricingParity,
  executeYamlJourneySteps,
} from '../services/project/qa/index.js'
import { parseYaml } from '../core/yaml.js'
import { runCli } from '../index.js'
import { EXIT_CODES } from '@aisaaskit/contracts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('v0.3.34: qa pricing-parity reachability + --env sandbox/--serve & strict YAML expect.status', () => {
  describe('1. analyzePricingParity and qa pricing-parity CLI', () => {
    it('fails when 0 pages are reachable (status_code: 0 or 4xx/5xx)', () => {
      const report = analyzePricingParity('https://unpurchased-example.test', [
        { path: '/pricing', url: 'https://unpurchased-example.test/pricing', status_code: 0, html: '' },
        { path: '/developers', url: 'https://unpurchased-example.test/developers', status_code: 0, html: '' },
        { path: '/extension', url: 'https://unpurchased-example.test/extension', status_code: 0, html: '' },
      ])
      expect(report.passed).toBe(false)
      expect(report.findings.some((f) => f.id === 'parity.no_reachable_pages')).toBe(true)
      expect(report.summary).toContain('0/3')
      expect(report.summary.toLowerCase()).toContain('failed')
    })

    it('CLI returns GATE_FAILED (verdict: failed, ok: false) when all probed URLs are unreachable', async () => {
      const server = createServer((_req, res) => {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not Found')
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const res = await runCli([
          'project', 'qa',
          'pricing-parity',
          '--url',
          origin,
          '--pages',
          '/pricing,/developers,/extension',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          verdict: string
          data: { passed: boolean; findings: Array<{ id: string }>; summary: string }
        }
        expect(env.ok).toBe(false)
        expect(env.verdict).toBe('failed')
        expect(env.data.passed).toBe(false)
        expect(env.data.findings.some((f) => f.id === 'parity.no_reachable_pages')).toBe(true)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('resolves sandbox URL from --dir + --env sandbox (releases.json) instead of unpurchased production domain', async () => {
      const server = createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (u.pathname === '/pricing') {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html><body><h1>Pricing</h1><p>Pro $9/month</p></body></html>')
          return
        }
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not Found')
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const sandboxOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const dir = makeTempDir('aisaas-parity-sandbox-')
      mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(
        join(dir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-sandbox-1',
            project_id: 'admockupkit',
            env: 'sandbox',
            commit_sha: 'abcdef1',
            artifact_digest: 'sha256:test',
            deployed_at: '2026-12-25T00:00:00Z',
            deployed_url: sandboxOrigin,
          },
        ]),
        'utf8',
      )

      try {
        const res = await runCli([
          'project', 'qa',
          'pricing-parity',
          '--dir',
          dir,
          '--env',
          'sandbox',
          '--pages',
          '/pricing',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          verdict: string
          data: { origin: string; passed: boolean; pages_checked: Array<{ path: string; ok: boolean }> }
        }
        expect(env.ok).toBe(true)
        expect(env.verdict).toBe('passed')
        expect(env.data.origin).toBe(sandboxOrigin)
        expect(env.data.passed).toBe(true)
        expect(env.data.pages_checked[0]?.ok).toBe(true)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('exposes dir, env, serve, and no-build flags in qa.pricing_parity schema and refuses sandbox fallback to production', async () => {
      const res = await runCli(['schema', 'project qa pricing-parity', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout) as {
        data: { command: { inputSchema: { properties: Record<string, unknown> } } }
      }
      const props = env.data.command.inputSchema.properties
      expect(props).toHaveProperty('dir')
      expect(props).toHaveProperty('env')
      expect(props).toHaveProperty('serve')
      expect(props).toHaveProperty('no-build')

      const emptyDir = makeTempDir('aisaas-parity-no-sandbox-')
      const missingRes = await runCli([
        'project', 'qa',
        'pricing-parity',
        '--dir',
        emptyDir,
        '--env',
        'sandbox',
        '--json',
      ])
      expect(missingRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const missingEnv = JSON.parse(missingRes.stdout) as {
        ok: boolean
        error?: { code: string; reason: string }
      }
      expect(missingEnv.ok).toBe(false)
      expect(missingEnv.error?.code).toBe('MISSING_ORIGIN')
      expect(missingEnv.error?.reason).toContain('sandbox')
    })
  })

  describe('2. executeYamlJourneySteps strict expect.status & sample payload support', () => {
    it('fails strictly when submit step expects status 200 but receives HTTP 400 (even with empty body)', async () => {
      const seenBodies: unknown[] = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed: Record<string, unknown> = {}
          try {
            parsed = JSON.parse(raw || '{}') as Record<string, unknown>
          } catch {
            parsed = {}
          }
          seenBodies.push(parsed)
          if (typeof parsed.input === 'string' && parsed.input.trim().length >= 3) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, input: parsed.input }))
          } else {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'Validation failed' }))
          }
        })
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        // 1. No payload/body + expect.status: 200 -> HTTP 400 MUST FAIL (no false positive)
        const emptyFail = await executeYamlJourneySteps(baseUrl, [
          { action: 'submit', endpoint: '/api/tool/analyze', expect: { status: 200 } },
        ])
        expect(emptyFail.passed).toBe(false)
        expect(emptyFail.steps[0]?.passed).toBe(false)
        expect(emptyFail.steps[0]?.status).toBe(400)
        expect(emptyFail.detail).toContain('expected HTTP 200, got 400')

        // 2. Explicit `payload` field sends sample request payload and passes with HTTP 200
        const payloadPass = await executeYamlJourneySteps(baseUrl, [
          {
            action: 'submit',
            endpoint: '/api/tool/analyze',
            payload: { input: 'Sample QA input text', mode: 'quick' },
            expect: { status: 200 },
          },
        ])
        expect(payloadPass.passed).toBe(true)
        expect(payloadPass.steps[0]?.status).toBe(200)
        expect(seenBodies[seenBodies.length - 1]).toEqual({ input: 'Sample QA input text', mode: 'quick' })

        // 3. Explicit `sample_payload` alias also works
        const samplePayloadPass = await executeYamlJourneySteps(baseUrl, [
          {
            action: 'submit',
            endpoint: '/api/tool/analyze',
            sample_payload: { input: 'Another sample input' },
            expect: { status: 200 },
          },
        ])
        expect(samplePayloadPass.passed).toBe(true)
        expect(samplePayloadPass.steps[0]?.status).toBe(200)
        expect(seenBodies[seenBodies.length - 1]).toEqual({ input: 'Another sample input' })

        // 4. Explicit `expect: { status: 400 }` passes when server returns 400
        const expect400Pass = await executeYamlJourneySteps(baseUrl, [
          { action: 'submit', endpoint: '/api/tool/analyze', expect: { status: 400 } },
        ])
        expect(expect400Pass.passed).toBe(true)
        expect(expect400Pass.steps[0]?.status).toBe(400)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('templates/tool-first/.aisaas/journeys/core-tool.yaml includes a valid sample payload for /api/tool/analyze', () => {
      const yamlPath = resolve(__dirname, '../../../../templates/tool-first/.aisaas/journeys/core-tool.yaml')
      const parsed = parseYaml(readFileSync(yamlPath, 'utf8'))
      const steps = parsed.steps as Array<Record<string, unknown>>
      const submitStep = steps.find((s) => s.action === 'submit')
      expect(submitStep).toBeDefined()
      const body = (submitStep?.payload ?? submitStep?.body ?? submitStep?.sample_payload) as
        | Record<string, unknown>
        | undefined
      expect(body).toBeDefined()
      expect(typeof body?.input).toBe('string')
      expect(String(body?.input).trim().length).toBeGreaterThanOrEqual(3)
    })
  })
})
