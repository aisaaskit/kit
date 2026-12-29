import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compositeBackgroundLayers,
  computeContrastRatio,
  evaluateVisualLayoutSnapshot,
  runPlaywrightWalkthrough,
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

describe('TK-e78f5881278b: rgba() translucent background compositing over ancestor dark backgrounds', () => {
  it('composites multi-layer translucent rgba/oklch backgrounds bottom-up onto the opaque ancestor', () => {
    // Ticket example 1: li.done rgba(70,168,120,0.14) over #0a1420 (rgb(10,20,32))
    const liDoneBg = compositeBackgroundLayers(['rgba(70, 168, 120, 0.14)', 'rgb(10, 20, 32)'])
    expect(liDoneBg).not.toBeNull()
    expect(Math.round(liDoneBg!.r)).toBe(18)
    expect(Math.round(liDoneBg!.g)).toBe(41)
    expect(Math.round(liDoneBg!.b)).toBe(44)
    expect(liDoneBg!.a).toBeCloseTo(1, 3)

    const liDoneRatio = computeContrastRatio('rgb(223, 243, 232)', [
      'rgba(70, 168, 120, 0.14)',
      'rgb(10, 20, 32)',
    ])
    expect(liDoneRatio).not.toBeNull()
    expect(liDoneRatio!).toBeGreaterThan(12)

    // Ticket example 2: p.eyebrow rgba(10,20,32,0.45) over #0a1420
    const eyebrowRatio = computeContrastRatio('rgb(210, 226, 240)', [
      'rgba(10, 20, 32, 0.45)',
      'rgb(10, 20, 32)',
    ])
    expect(eyebrowRatio).not.toBeNull()
    expect(eyebrowRatio!).toBeGreaterThan(13)

    // Multi-layer stack: rgba(70,168,120,0.14) over rgba(255,255,255,0.05) over #0a1420
    const stackedRatio = computeContrastRatio('rgb(223, 243, 232)', [
      'rgba(70, 168, 120, 0.14)',
      'rgba(255, 255, 255, 0.05)',
      'rgb(10, 20, 32)',
    ])
    expect(stackedRatio).not.toBeNull()
    expect(stackedRatio!).toBeGreaterThan(10)

    // CSS Color 4 oklch translucent layer over dark oklch ancestor
    const oklchLayeredRatio = computeContrastRatio('oklch(0.95 0.01 180)', [
      'oklch(0.65 0.12 160 / 0.15)',
      'oklch(0.18 0.02 250)',
    ])
    expect(oklchLayeredRatio).not.toBeNull()
    expect(oklchLayeredRatio!).toBeGreaterThan(10)
  })

  it('uses backgroundLayers in evaluateVisualLayoutSnapshot and still flags genuinely low contrast', () => {
    const passSnap = evaluateVisualLayoutSnapshot({
      viewport: 'desktop',
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1280,
      contrastElements: [
        {
          selector: 'li.done',
          text: 'Daily training completed',
          color: 'rgb(223, 243, 232)',
          backgroundColor: 'rgba(70, 168, 120, 0.14)',
          backgroundLayers: ['rgba(70, 168, 120, 0.14)', 'rgb(10, 20, 32)'],
          fontSizePx: 16,
          fontWeight: 400,
        },
      ],
    })
    expect(passSnap.passed).toBe(true)

    const failSnap = evaluateVisualLayoutSnapshot({
      viewport: 'desktop',
      viewportWidth: 1280,
      viewportHeight: 800,
      documentScrollWidth: 1280,
      contrastElements: [
        {
          selector: 'p.unreadable',
          text: 'Dark on dark',
          color: 'rgb(24, 40, 56)',
          backgroundColor: 'rgba(10, 20, 32, 0.45)',
          backgroundLayers: ['rgba(10, 20, 32, 0.45)', 'rgb(10, 20, 32)'],
          fontSizePx: 15,
          fontWeight: 400,
        },
      ],
    })
    expect(failSnap.passed).toBe(false)
    const finding = failSnap.checks.find((c) => c.id === 'visual.low_contrast')
    expect(finding?.passed).toBe(false)
    expect(finding?.message).toContain('bg=rgb(10, 20, 32)')
  })

  it('reproduces and passes live Chromium contrast audit on dark-theme translucent elements (winterarccontract.com pattern)', async () => {
    const htmlGood = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Dark Theme Translucent Contrast Test</title>
    <style>
      body {
        margin: 0;
        padding: 24px;
        background-color: #0a1420;
        color: rgb(223, 243, 232);
        font-family: system-ui, sans-serif;
      }
      p.eyebrow {
        display: inline-block;
        padding: 6px 12px;
        background-color: rgba(10, 20, 32, 0.45);
        color: rgb(210, 226, 240);
        font-size: 14px;
      }
      section.card {
        margin-top: 16px;
        padding: 16px;
        background-color: rgba(255, 255, 255, 0.05);
      }
      li.done {
        padding: 8px 12px;
        background-color: rgba(70, 168, 120, 0.14);
        color: rgb(223, 243, 232);
        font-size: 16px;
      }
    </style>
  </head>
  <body>
    <main>
      <p class="eyebrow">WINTER ARC CONTRACT</p>
      <section class="card">
        <ul>
          <li class="done">Daily training completed</li>
        </ul>
      </section>
    </main>
  </body>
</html>`

    const htmlBad = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Dark Theme Real Low Contrast Test</title>
    <style>
      body {
        margin: 0;
        padding: 24px;
        background-color: #0a1420;
        font-family: system-ui, sans-serif;
      }
      p.unreadable {
        padding: 8px 12px;
        background-color: rgba(10, 20, 32, 0.45);
        color: rgb(24, 40, 56);
        font-size: 15px;
      }
    </style>
  </head>
  <body>
    <main>
      <p class="unreadable">Actually unreadable dark text on dark translucent surface</p>
    </main>
  </body>
</html>`

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (u.pathname === '/bad') {
        res.end(htmlBad)
        return
      }
      res.end(htmlGood)
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`
    const shotDir = makeTempDir('aisaas-tk-e78f-contrast-')

    try {
      const goodResult = await runPlaywrightWalkthrough({
        url: `${baseUrl}/`,
        screenshotDir: shotDir,
        mobileCheck: false,
        zeroJsCheck: false,
      })

      expect(goodResult.available).toBe(true)
      if (!goodResult.available) return

      const desktopContrast = goodResult.visual_layout_checks?.find(
        (c) => c.id === 'visual.low_contrast' && c.viewport === 'desktop',
      )
      expect(desktopContrast).toBeDefined()
      expect(desktopContrast?.passed).toBe(true)

      const badResult = await runPlaywrightWalkthrough({
        url: `${baseUrl}/bad`,
        screenshotDir: shotDir,
        mobileCheck: false,
        zeroJsCheck: false,
      })

      expect(badResult.available).toBe(true)
      if (!badResult.available) return

      const badContrast = badResult.visual_layout_checks?.find(
        (c) => c.id === 'visual.low_contrast' && c.viewport === 'desktop',
      )
      expect(badContrast).toBeDefined()
      expect(badContrast?.passed).toBe(false)
      expect(badContrast?.selector).toContain('unreadable')
    } finally {
      server.close()
    }
  }, 30000)
})
