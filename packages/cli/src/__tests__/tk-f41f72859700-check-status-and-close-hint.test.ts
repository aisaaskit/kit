import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import {
  evaluateVisualLayoutSnapshot,
  evaluateZeroJsSnapshot,
  runMcpComplianceProbe,
} from '../services/project/qa/index.js'
import { auditHtmlDocument, auditProjectSeoGeo } from '../services/project/seo-audit.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const VALID_STATUSES = new Set(['pass', 'fail', 'warn', 'skip'])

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

describe('TK-f41f72859700: normalized check status, ops ticket close --reason hint, and AnswerCard skill rule', () => {
  it('qa mcp check items include normalized status alongside passed (pass/fail/warn)', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/.well-known/mcp/server-card.json')) {
        return new Response(JSON.stringify({ name: 'demo-server' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/.well-known/glama.json')) {
        return new Response(
          JSON.stringify({ claim: 'tok_123', $schema: 'https://glama.ai/mcp/schemas/connector.json' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      const method = String(body.method ?? '')
      if (method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'demo-server', version: '1.0.0' } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (method === 'notifications/initialized') {
        return new Response('', { status: 202 })
      }
      if (method === 'tools/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping_tool' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (method === 'prompts/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { prompts: [] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (method === 'resources/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resources: [] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (method === 'ping') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('Not found', { status: 404 })
    }

    const report = await runMcpComplianceProbe('https://example.com/api/mcp', {
      skipAuthProbe: true,
      fetchImpl: mockFetch,
    })

    expect(report.checks.length).toBeGreaterThan(0)
    for (const check of report.checks) {
      expect(typeof check.passed).toBe('boolean')
      expect(VALID_STATUSES.has(String(check.status))).toBe(true)
    }

    const initCheck = report.checks.find((c) => c.id === 'mcp.initialize')
    expect(initCheck?.passed).toBe(true)
    expect(initCheck?.status).toBe('pass')

    const slugWarn = report.checks.find((c) => c.id === 'mcp.registry_slug_alignment')
    expect(slugWarn?.passed).toBe(false)
    expect(slugWarn?.severity).toBe('warning')
    expect(slugWarn?.status).toBe('warn')

    const glamaPass = report.checks.find((c) => c.id === 'mcp.glama_claim_schema')
    expect(glamaPass?.passed).toBe(true)
    expect(glamaPass?.status).toBe('pass')
  })

  it('qa seo static and live HTML checks include normalized status alongside passed', async () => {
    const htmlReport = auditHtmlDocument(
      '<!doctype html><html><head><title>Short Title</title><link rel="canonical" href="https://example.com/"></head><body><h1>Hello</h1><p>Some content.</p></body></html>',
      { url: 'https://example.com/', statusCode: 200 },
    )
    expect(htmlReport.checks.length).toBeGreaterThan(0)
    for (const check of htmlReport.checks) {
      expect(typeof check.passed).toBe('boolean')
      expect(VALID_STATUSES.has(String(check.status))).toBe(true)
      if (check.passed && check.severity === 'warning') {
        expect(check.status).toBe('warn')
      } else if (check.passed) {
        expect(check.status).toBe('pass')
      } else if (check.severity === 'warning') {
        expect(check.status).toBe('warn')
      } else {
        expect(check.status).toBe('fail')
      }
    }

    const dir = makeTempDir('aisaas-seo-status-')
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><head><title>Test</title></head><body><h1>Hi</h1></body></html>')
    const staticReport = auditProjectSeoGeo(dir)
    expect(staticReport.checks.length).toBeGreaterThan(0)
    for (const check of staticReport.checks) {
      expect(typeof check.passed).toBe('boolean')
      expect(VALID_STATUSES.has(String(check.status))).toBe(true)
    }

    const res = await runCli(['project', 'qa', 'seo', '--dir', dir, '--json'], { cwd: dir })
    const env = JSON.parse(res.stdout) as { data: { checks: Array<{ id: string; passed: boolean; status?: string }> } }
    const data = env.data
    expect(Array.isArray(data.checks)).toBe(true)
    expect(data.checks.length).toBeGreaterThan(0)
    for (const check of data.checks) {
      expect(typeof check.passed).toBe('boolean')
      expect(VALID_STATUSES.has(String(check.status))).toBe(true)
    }
  })

  it('project verify checks include normalized status alongside passed (including skip and fail)', async () => {
    const dir = makeTempDir('aisaas-verify-status-')
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'demo-app', version: '0.0.1' }, null, 2),
    )

    const res = await runCli(['project', 'verify', '--dir', dir, '--json'], { cwd: dir })
    const env = JSON.parse(res.stdout) as {
      data: { checks: Array<{ id: string; passed: boolean; status?: string }> }
    }
    const data = env.data
    expect(Array.isArray(data.checks)).toBe(true)
    expect(data.checks.length).toBeGreaterThan(0)
    for (const check of data.checks) {
      expect(typeof check.passed).toBe('boolean')
      expect(VALID_STATUSES.has(String(check.status))).toBe(true)
    }
    const skippedCheck = data.checks.find((c) => c.id === 'sdk.wiring_audit')
    expect(skippedCheck?.passed).toBe(true)
    expect(skippedCheck?.status).toBe('skip')

    const failedCheck = data.checks.find((c) => !c.passed)
    expect(failedCheck).toBeDefined()
    expect(failedCheck?.status).toBe('fail')
  })

  it('qa walkthrough visual layout and zero-JS FOUC checks include normalized status alongside passed', () => {
    const layoutRes = evaluateVisualLayoutSnapshot({
      viewport: 'desktop',
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1280,
      overflowingElements: [],
      interactiveElements: [],
      textClipElements: [],
      images: [],
      contrastElements: [],
    })
    expect(layoutRes.checks.length).toBeGreaterThan(0)
    for (const check of layoutRes.checks) {
      expect(typeof check.passed).toBe('boolean')
      expect(VALID_STATUSES.has(String(check.status))).toBe(true)
      expect(check.status).toBe('pass')
    }

    const foucFail = evaluateZeroJsSnapshot({
      path: '/',
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1600,
      hasStylesheets: false,
      hasSsrShell: false,
      rawTextLength: 400,
      styledElementCount: 0,
      headerExists: false,
      headerHeight: 0,
    })
    expect(foucFail.passed).toBe(false)
    expect(foucFail.status).toBe('fail')

    const foucPass = evaluateZeroJsSnapshot({
      path: '/',
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1280,
      hasStylesheets: true,
      hasSsrShell: false,
      rawTextLength: 400,
      styledElementCount: 25,
      headerExists: true,
      headerHeight: 60,
    })
    expect(foucPass.passed).toBe(true)
    expect(foucPass.status).toBe('pass')
  })

  it('ops ticket close emits a clear --note hint when --reason or --resolution is free-text', async () => {
    const dir = makeTempDir('aisaas-ticket-close-hint-')
    mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'state', 'tickets.json'),
      JSON.stringify({
        tickets: [
          {
            ticket_id: 'TK-101',
            type: 'bug',
            app_id: 'demo',
            project_id: 'demo',
            env: 'local',
            title: 'Sample bug',
            description: 'desc',
            status: 'open',
            priority: 'P2',
            symptoms: [],
            evidence_refs: [],
            comments: [],
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      }),
    )

    const badReason = await runCli(
      ['ops', 'ticket', 'close', 'TK-101', '--reason', 'Fixed in PR #42', '--env', 'local', '--dir', dir, '--json'],
      { cwd: dir },
    )
    const badReasonEnv = JSON.parse(badReason.stdout) as { ok: boolean; error?: { hint?: string } }
    expect(badReason.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(badReasonEnv.ok).toBe(false)
    expect(badReasonEnv.error?.hint).toBeTruthy()
    expect(badReasonEnv.error?.hint).toContain('--note')
    expect(badReasonEnv.error?.hint).toContain('--reason fixed')

    const badResolution = await runCli(
      ['ops', 'ticket', 'close', 'TK-101', '--resolution', 'Already resolved', '--env', 'local', '--dir', dir, '--json'],
      { cwd: dir },
    )
    const badResolutionEnv = JSON.parse(badResolution.stdout) as { error?: { hint?: string } }
    expect(badResolution.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(badResolutionEnv.error?.hint).toContain('--note')

    const goodClose = await runCli(
      ['ops', 'ticket', 'close', 'TK-101', '--reason', 'fixed', '--note', 'Fixed in PR #42', '--env', 'local', '--dir', dir, '--json'],
      { cwd: dir },
    )
    const goodCloseEnv = JSON.parse(goodClose.stdout) as { ok: boolean }
    expect(goodClose.exitCode).toBe(EXIT_CODES.OK)
    expect(goodCloseEnv.ok).toBe(true)
  })

  it('aisaaskit-ui-craft and aisaaskit-seo-geo SKILL.md enforce AnswerCard placement below primary tool/pricing UI', () => {
    const uiCraftMd = readFileSync(join(REPO_ROOT, 'skills', 'aisaaskit-ui-craft', 'SKILL.md'), 'utf8')
    const seoGuardMd = readFileSync(join(REPO_ROOT, 'skills', 'aisaaskit-seo-geo', 'SKILL.md'), 'utf8')

    expect(uiCraftMd).toMatch(/AnswerCard/i)
    expect(uiCraftMd).toMatch(/above the fold/i)
    expect(uiCraftMd).toMatch(/pricing/i)
    expect(uiCraftMd).toMatch(/<=\s*2\s*lines/i)

    expect(seoGuardMd).toMatch(/AnswerCard/i)
    expect(seoGuardMd).toMatch(/above the fold/i)
    expect(seoGuardMd).toMatch(/pricing/i)
    expect(seoGuardMd).toMatch(/<=\s*2\s*lines/i)
  })
})
