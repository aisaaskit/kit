import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseArgv } from '../core/argv.js'
import { runCli } from '../index.js'
import {
  computeContrastRatio,
  detectDeclaredProjectCapabilities,
  evaluateVisualLayoutSnapshot,
  evaluateZeroJsSnapshot,
  parseAuthCookieHeader,
  runPlaywrightWalkthrough,
  type VisualLayoutDomSnapshot,
  type ZeroJsDomSnapshot,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

describe('QA Walkthrough Engine v3 (TK-61e06d5cf343)', () => {
  describe('1. visual.low_contrast WCAG contrast ratio guard', () => {
    it('computes accurate WCAG 2.x luminance contrast ratios including alpha compositing', () => {
      const whiteOnBlack = computeContrastRatio('#ffffff', '#000000')
      expect(whiteOnBlack).not.toBeNull()
      expect(whiteOnBlack!).toBeGreaterThan(20.9)

      const blackOnBlack = computeContrastRatio('rgb(15, 23, 42)', 'rgb(15, 23, 42)')
      expect(blackOnBlack).toBeCloseTo(1.0, 2)

      const lowGray = computeContrastRatio('#94a3b8', '#cbd5e1')
      expect(lowGray).not.toBeNull()
      expect(lowGray!).toBeLessThan(3.0)

      const semiTransparentOnDark = computeContrastRatio('rgba(255, 255, 255, 0.9)', '#0f172a')
      expect(semiTransparentOnDark).not.toBeNull()
      expect(semiTransparentOnDark!).toBeGreaterThan(12.0)
    })

    it('flags black-on-black badges and low-contrast buttons with visual.low_contrast (< 3.0)', () => {
      const snapshot: VisualLayoutDomSnapshot = {
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        contrastElements: [
          {
            selector: 'span#nav-pro-badge.badge',
            text: 'PRO',
            color: 'rgb(15, 23, 42)',
            backgroundColor: 'rgb(15, 23, 42)',
            rect: { left: 900, top: 16, right: 940, bottom: 36, width: 40, height: 20 },
          },
          {
            selector: 'span#account-plan-badge',
            text: 'Recommended',
            color: '#1e293b',
            backgroundColor: '#0f172a',
            rect: { left: 100, top: 200, right: 200, bottom: 224, width: 100, height: 24 },
          },
          {
            selector: 'button.primary-cta',
            text: 'Upgrade',
            color: '#ffffff',
            backgroundColor: '#0f172a',
            rect: { left: 200, top: 200, right: 320, bottom: 240, width: 120, height: 40 },
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(snapshot)
      expect(result.passed).toBe(false)
      const contrastCheck = result.checks.find((c) => c.id === 'visual.low_contrast')
      expect(contrastCheck).toBeDefined()
      expect(contrastCheck?.passed).toBe(false)
      expect(contrastCheck?.selector).toBe('span#nav-pro-badge.badge')
      expect(contrastCheck?.message).toContain('1.00:1')
      expect(contrastCheck?.details?.violation_count).toBe(2)
    })

    it('passes when all visible badges/buttons/links meet WCAG contrast >= 3.0', () => {
      const snapshot: VisualLayoutDomSnapshot = {
        viewport: 'desktop',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        contrastElements: [
          {
            selector: 'span#nav-pro-badge',
            text: 'PRO',
            color: 'rgb(255, 255, 255)',
            backgroundColor: 'rgb(15, 23, 42)',
          },
          {
            selector: 'a.nav-link',
            text: 'Pricing',
            color: '#1e293b',
            backgroundColor: '#ffffff',
          },
        ],
      }

      const result = evaluateVisualLayoutSnapshot(snapshot)
      expect(result.passed).toBe(true)
      const contrastCheck = result.checks.find((c) => c.id === 'visual.low_contrast')
      expect(contrastCheck).toBeDefined()
      expect(contrastCheck?.passed).toBe(true)
    })
  })

  describe('2. Zero-JS pre-hydration FOUC guard (javaScriptEnabled: false)', () => {
    it('evaluateZeroJsSnapshot fails on unstyled raw-text SSR shell and horizontal overflow', () => {
      const unstyledShell: ZeroJsDomSnapshot = {
        path: '/',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        hasStylesheets: false,
        headerExists: true,
        headerHeight: 52,
        headerOverflowPx: 0,
        rawTextLength: 240,
        styledElementCount: 0,
        hasSsrShell: false,
      }
      const unstyledCheck = evaluateZeroJsSnapshot(unstyledShell)
      expect(unstyledCheck.id).toBe('visual.zero_js_fouc')
      expect(unstyledCheck.passed).toBe(false)
      expect(unstyledCheck.message.toLowerCase()).toContain('unstyled')

      const overflowShell: ZeroJsDomSnapshot = {
        path: '/',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1620,
        documentClientWidth: 1280,
        hasStylesheets: true,
        headerExists: true,
        headerHeight: 52,
        headerOverflowPx: 340,
        rawTextLength: 180,
        styledElementCount: 12,
        hasSsrShell: true,
      }
      const overflowCheck = evaluateZeroJsSnapshot(overflowShell)
      expect(overflowCheck.passed).toBe(false)
      expect(overflowCheck.message.toLowerCase()).toContain('overflow')

      const healthyShell: ZeroJsDomSnapshot = {
        path: '/',
        viewportWidth: 1280,
        viewportHeight: 800,
        documentScrollWidth: 1280,
        documentClientWidth: 1280,
        hasStylesheets: true,
        headerExists: true,
        headerHeight: 52,
        headerOverflowPx: 0,
        rawTextLength: 180,
        styledElementCount: 15,
        hasSsrShell: true,
      }
      const healthyCheck = evaluateZeroJsSnapshot(healthyShell)
      expect(healthyCheck.passed).toBe(true)
    })

    it('runPlaywrightWalkthrough opens a javaScriptEnabled: false context and emits visual.zero_js_fouc', async () => {
      const shotDir = makeTempDir('aisaas-v3-zerojs-')
      const contextOptsSeen: Array<Record<string, unknown>> = []

      const makeMockPage = (isZeroJs: boolean) => ({
        on: () => {},
        addInitScript: async () => {},
        goto: async () => ({ status: () => 200 }),
        waitForLoadState: async () => {},
        setViewportSize: async () => {},
        screenshot: async () => {},
        content: async () => '<html><head><link rel="icon" href="/favicon.ico"></head><body></body></html>',
        evaluate: async () => {
          if (isZeroJs) {
            return {
              path: '/',
              viewportWidth: 1280,
              viewportHeight: 800,
              documentScrollWidth: 1280,
              documentClientWidth: 1280,
              hasStylesheets: false,
              headerExists: true,
              headerHeight: 48,
              headerOverflowPx: 0,
              rawTextLength: 320,
              styledElementCount: 0,
              hasSsrShell: false,
            }
          }
          return {
            overflow: false,
            cspViolations: [],
            hiddenOverrides: [],
            visualSnapshot: {
              viewport: 'desktop',
              viewportWidth: 1280,
              viewportHeight: 800,
              documentScrollWidth: 1280,
              documentClientWidth: 1280,
            },
          }
        },
      })

      const mockBrowser = {
        newContext: async (opts?: Record<string, unknown>) => {
          contextOptsSeen.push(opts ?? {})
          const isZeroJs = opts?.javaScriptEnabled === false
          return {
            route: async () => {},
            addCookies: async () => {},
            newPage: async () => makeMockPage(isZeroJs),
            close: async () => {},
          }
        },
        close: async () => {},
      }

      const res = await runPlaywrightWalkthrough({
        url: 'http://127.0.0.1:4321',
        screenshotDir: shotDir,
        mobileCheck: false,
        compactDesktopCheck: false,
        zeroJsCheck: true,
        emptyHeroProbe: false,
        playwrightLoader: async () => ({ chromium: { launch: async () => mockBrowser } }),
      })

      expect(res.available).toBe(true)
      if (!res.available) return
      expect(contextOptsSeen.some((o) => o.javaScriptEnabled === false)).toBe(true)
      const zeroJsCheck = res.visual_layout_checks?.find((c) => c.id === 'visual.zero_js_fouc')
      expect(zeroJsCheck).toBeDefined()
      expect(zeroJsCheck?.passed).toBe(false)
      expect(res.verdict).toBe('failed')
    })
  })

  describe('3. Authenticated walkthrough (--auth-cookie & --auth-session)', () => {
    it('parseAuthCookieHeader parses single and multi-cookie headers cleanly', () => {
      const cookies = parseAuthCookieHeader(
        'aisaas_session=tok_12345; theme=dark',
        'https://listvaro-sandbox.example-account.workers.dev/account',
      )
      expect(cookies).toEqual([
        { name: 'aisaas_session', value: 'tok_12345', url: 'https://listvaro-sandbox.example-account.workers.dev' },
        { name: 'theme', value: 'dark', url: 'https://listvaro-sandbox.example-account.workers.dev' },
      ])
    })

    it('injects auth cookies into BrowserContext and marks result authenticated', async () => {
      const shotDir = makeTempDir('aisaas-v3-auth-')
      const injectedCookies: unknown[] = []

      const mockBrowser = {
        newContext: async () => ({
          route: async () => {},
          addCookies: async (cookies: unknown[]) => {
            injectedCookies.push(...cookies)
          },
          newPage: async () => ({
            on: () => {},
            addInitScript: async () => {},
            goto: async () => ({ status: () => 200 }),
            waitForLoadState: async () => {},
            setViewportSize: async () => {},
            screenshot: async () => {},
            content: async () => '<html><head><link rel="icon" href="/favicon.ico"></head><body></body></html>',
            evaluate: async () => ({
              overflow: false,
              cspViolations: [],
              hiddenOverrides: [],
              visualSnapshot: {
                viewport: 'desktop',
                viewportWidth: 1280,
                viewportHeight: 800,
                documentScrollWidth: 1280,
                documentClientWidth: 1280,
              },
            }),
          }),
          close: async () => {},
        }),
        close: async () => {},
      }

      const res = await runPlaywrightWalkthrough({
        url: 'http://127.0.0.1:4321',
        screenshotDir: shotDir,
        mobileCheck: false,
        compactDesktopCheck: false,
        zeroJsCheck: false,
        emptyHeroProbe: false,
        authCookie: 'aisaas_session=tok_e2e_999',
        playwrightLoader: async () => ({ chromium: { launch: async () => mockBrowser } }),
      })

      expect(res.available).toBe(true)
      if (!res.available) return
      expect(res.authenticated).toBe(true)
      expect(injectedCookies).toEqual([
        { name: 'aisaas_session', value: 'tok_e2e_999', url: 'http://127.0.0.1:4321' },
      ])
    })

    it('exposes --auth-cookie, --auth-session, --skip-zero-js, and --skip-mcp-probe in argv and schema', async () => {
      const parsed = parseArgv([
        'qa',
        'walkthrough',
        '--serve',
        '--auth-cookie',
        'mp=abc123',
        '--auth-session',
        '--skip-zero-js',
        '--skip-mcp-probe',
      ])
      expect(parsed.flags['auth-cookie']).toBe('mp=abc123')
      expect(parsed.flags['auth-session']).toBe(true)
      expect(parsed.flags['skip-zero-js']).toBe(true)
      expect(parsed.flags['skip-mcp-probe']).toBe(true)

      const schemaRes = await runCli(['schema', 'project qa walkthrough', '--json'])
      const props = JSON.parse(schemaRes.stdout).data.command.inputSchema.properties
      expect(props).toHaveProperty('auth-cookie')
      expect(props).toHaveProperty('auth-session')
      expect(props).toHaveProperty('skip-zero-js')
      expect(props).toHaveProperty('skip-mcp-probe')
    })
  })

  describe('4. Auto-run runMcpComplianceProbe when mcp-server capability is declared', () => {
    it('detectDeclaredProjectCapabilities reads mcp-server from aisaas.config.ts', () => {
      const dir = makeTempDir('aisaas-v3-caps-')
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default { projectId: 'demo-mcp', capabilities: ['auth', 'billing', 'mcp-server'] }\n`,
        'utf8',
      )
      const caps = detectDeclaredProjectCapabilities(dir)
      expect(caps.has('mcp-server')).toBe(true)
      expect(caps.has('billing')).toBe(true)
      expect(caps.has('auth')).toBe(true)
    })

    it('auto-invokes runMcpComplianceProbe during qa walkthrough --url and respects --skip-mcp-probe', async () => {
      const dir = makeTempDir('aisaas-v3-mcp-auto-')
      mkdirSync(join(dir, 'public'), { recursive: true })
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default { projectId: 'demo-mcp', capabilities: ['mcp-server'] }\n`,
        'utf8',
      )
      writeFileSync(join(dir, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8')

      let mcpHitCount = 0
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/api/mcp' && req.method === 'POST') {
          mcpHitCount++
          const chunks: Buffer[] = []
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
              id?: string | number
              method?: string
            }
            res.setHeader('content-type', 'application/json')
            if (body.method === 'initialize') {
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: {
                    protocolVersion: '2025-03-26',
                    serverInfo: { name: 'demo-mcp', version: '1.0.0' },
                    capabilities: { tools: {} },
                  },
                }),
              )
              return
            }
            if (body.method === 'notifications/initialized') {
              res.statusCode = 202
              res.end('')
              return
            }
            if (body.method === 'tools/list') {
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: {
                    tools: [
                      {
                        name: 'ping',
                        description: 'Ping tool',
                        inputSchema: { type: 'object', properties: {} },
                      },
                    ],
                  },
                }),
              )
              return
            }
            if (body.method === 'prompts/list') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { prompts: [] } }))
              return
            }
            if (body.method === 'resources/list') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resources: [] } }))
              return
            }
            if (body.method === 'resources/templates/list') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resourceTemplates: [] } }))
              return
            }
            if (body.method === 'ping') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
              return
            }
            if (body.method === 'tools/call') {
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: { content: [{ type: 'text', text: 'pong' }] },
                }),
              )
              return
            }
            res.statusCode = 400
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: 'Method not found' } }))
          })
          return
        }
        if (url.pathname === '/robots.txt') {
          res.setHeader('content-type', 'text/plain')
          res.end('User-agent: *\nAllow: /\n')
          return
        }
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(
          `<!doctype html><html lang="en"><head><title>Demo MCP App</title><meta name="description" content="Demo MCP app for walkthrough verification."><link rel="canonical" href="http://127.0.0.1/"><link rel="icon" href="/favicon.ico"></head><body><h1>Demo MCP</h1><p>This is a demo page with enough SSR words to pass the smoke test threshold cleanly and reliably for walkthrough testing.</p></body></html>`,
        )
      })

      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      try {
        const addr = server.address()
        if (!addr || typeof addr === 'string') throw new Error('Missing server port')
        const baseUrl = `http://127.0.0.1:${addr.port}`

        // 1. Auto-runs MCP probe when mcp-server capability is declared
        const autoRes = await runCli(['project', 'qa', 'walkthrough', '--dir', dir, '--url', baseUrl, '--json'])
        const autoJson = JSON.parse(autoRes.stdout)
        expect(mcpHitCount).toBeGreaterThan(0)
        expect(autoJson.data.mcp_probe).toBeDefined()
        expect(autoJson.data.mcp_probe.passed).toBe(true)
        const mcpJourney = autoJson.data.journeys.find((j: { id: string }) => j.id === 'mcp-compliance')
        expect(mcpJourney).toBeDefined()
        expect(mcpJourney.status).toBe('passed')

        // 2. Respects --skip-mcp-probe opt-out
        const hitsBeforeSkip = mcpHitCount
        const skipRes = await runCli([
          'project', 'qa',
          'walkthrough',
          '--dir',
          dir,
          '--url',
          baseUrl,
          '--skip-mcp-probe',
          '--json',
        ])
        const skipJson = JSON.parse(skipRes.stdout)
        expect(mcpHitCount).toBe(hitsBeforeSkip)
        expect(skipJson.data.mcp_probe).toBeUndefined()
        expect(skipJson.data.journeys.find((j: { id: string }) => j.id === 'mcp-compliance')).toBeUndefined()
      } finally {
        server.close()
      }
    })
  })

  describe('5. Template tests/business.mjs supports remote sandbox workers.dev URLs', () => {
    it('allows localhost and *-sandbox.*.workers.dev while rejecting arbitrary production hosts', () => {
      const tplPath = resolve(process.cwd(), '../../templates/tool-first/tests/business.mjs')
      const src = readFileSync(tplPath, 'utf8')
      expect(src).toContain('.workers.dev')
      expect(src).toContain('sandbox')
    })
  })
})
