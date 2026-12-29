import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { auditJourneySchemaAlignment } from '../services/project/index.js'
import { resolveChromiumExecutable, runCli } from '../index.js'

const TEMPLATE_DIR = resolve(__dirname, '../../../../templates/tool-first')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('TK-db440d46bd1f: templates/tool-first hardening & project verify journey schema alignment', () => {
  describe('1. Playwright version alignment & shared resolveChromiumExecutable()', () => {
    it('does not pin outdated playwright 1.63.0 in templates/tool-first/package.json', () => {
      const pkg = JSON.parse(readFileSync(join(TEMPLATE_DIR, 'package.json'), 'utf8')) as {
        devDependencies?: Record<string, string>
      }
      const pwVersion = pkg.devDependencies?.playwright ?? ''
      expect(pwVersion).not.toBe('1.63.0')
      expect(pwVersion).toMatch(/^\^1\.6[6-9]\.|^\^1\.[7-9]\d\.|^\^2\./)
    })

    it('exports shared resolveChromiumExecutable() from templates/tool-first/tests/chromium.mjs and @aisaaskit/cli', async () => {
      const helperPath = join(TEMPLATE_DIR, 'tests', 'chromium.mjs')
      expect(existsSync(helperPath)).toBe(true)

      const mod = (await import(pathToFileURL(helperPath).href)) as {
        resolveChromiumExecutable?: (opts?: {
          env?: NodeJS.ProcessEnv
          existsFn?: (p: string) => boolean
        }) => string | undefined
      }
      expect(typeof mod.resolveChromiumExecutable).toBe('function')
      expect(typeof resolveChromiumExecutable).toBe('function')

      // Resolves explicit env override when file exists
      const fakeBin = '/fake/chromium-bin'
      expect(
        mod.resolveChromiumExecutable!({
          env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: fakeBin },
          existsFn: (p) => p === fakeBin,
        }),
      ).toBe(fakeBin)

      // Resolves PLAYWRIGHT_BROWSERS_PATH cache dir
      const fakeCacheRoot = makeTempDir('pw-cache-')
      const fakeShellDir = join(fakeCacheRoot, 'chromium_headless_shell-1299', 'chrome-headless-shell-linux64')
      mkdirSync(fakeShellDir, { recursive: true })
      const fakeShellBin = join(fakeShellDir, 'chrome-headless-shell')
      writeFileSync(fakeShellBin, '#!/bin/sh\n', 'utf8')

      expect(
        mod.resolveChromiumExecutable!({
          env: { PLAYWRIGHT_BROWSERS_PATH: fakeCacheRoot },
        }),
      ).toBe(fakeShellBin)
    })
  })

  describe('2. UI ToastTone and export_copied format types', () => {
    it("includes 'info' in ToastTone in templates/tool-first/web/src/components/ui/toast.tsx", () => {
      const toastSrc = readFileSync(
        join(TEMPLATE_DIR, 'web', 'src', 'components', 'ui', 'toast.tsx'),
        'utf8',
      )
      const toneMatch = toastSrc.match(/export\s+type\s+ToastTone\s*=\s*([^\n]+)/)
      expect(toneMatch).not.toBeNull()
      expect(toneMatch![1]).toContain("'info'")
      expect(toastSrc).toContain("toast.tone === 'info'")
    })

    it('accepts png, svg, pdf, csv, html, print, markdown, text, json in export_copied.properties.format', async () => {
      const trackingMod = (await import(
        pathToFileURL(join(TEMPLATE_DIR, 'shared', 'tracking.ts')).href
      )) as {
        tracking: {
          events: {
            export_copied: {
              properties: { safeParse: (input: unknown) => { success: boolean } }
            }
          }
        }
      }
      const schema = trackingMod.tracking.events.export_copied.properties
      for (const fmt of ['text', 'json', 'png', 'svg', 'pdf', 'csv', 'html', 'print', 'markdown']) {
        expect(schema.safeParse({ format: fmt }).success, `expected format "${fmt}" to be valid`).toBe(true)
      }
      expect(schema.safeParse({ format: '' }).success).toBe(false)
    })
  })

  describe('3. Static journey schema alignment check in project verify', () => {
    it('passes on templates/tool-first out of the box', () => {
      const report = auditJourneySchemaAlignment(TEMPLATE_DIR)
      expect(report.passed).toBe(true)
      expect(report.checked_steps).toBeGreaterThanOrEqual(1)
      expect(report.mismatches).toEqual([])
    })

    it('detects journey payload drift when AnalyzeInputSchema is replaced with a custom tool schema', () => {
      const dir = makeTempDir('journey-drift-')
      mkdirSync(join(dir, '.aisaas', 'journeys'), { recursive: true })
      mkdirSync(join(dir, 'server', 'actions'), { recursive: true })
      mkdirSync(join(dir, 'shared'), { recursive: true })

      writeFileSync(
        join(dir, '.aisaas', 'journeys', 'core-tool.yaml'),
        readFileSync(join(TEMPLATE_DIR, '.aisaas', 'journeys', 'core-tool.yaml'), 'utf8'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'actions', 'analyzeTool.ts'),
        readFileSync(join(TEMPLATE_DIR, 'server', 'actions', 'analyzeTool.ts'), 'utf8'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'shared', 'schemas.ts'),
        `import { z } from 'zod'
export const AnalyzeInputSchema = z.object({
  barcodeValue: z.string().min(1),
  format: z.enum(['CODE128', 'EAN13']),
})
`,
        'utf8',
      )

      const drifted = auditJourneySchemaAlignment(dir)
      expect(drifted.passed).toBe(false)
      expect(drifted.mismatches.length).toBeGreaterThan(0)
      expect(drifted.mismatches[0]?.missing_required).toEqual(
        expect.arrayContaining(['barcodeValue', 'format']),
      )
      expect(drifted.mismatches[0]?.unknown_keys).toEqual(
        expect.arrayContaining(['input', 'mode']),
      )

      // Updating core-tool.yaml to match the new schema makes the check pass
      writeFileSync(
        join(dir, '.aisaas', 'journeys', 'core-tool.yaml'),
        `id: core-tool-journey
title: "Barcode generation"
steps:
  - action: submit
    endpoint: /api/tool/analyze
    payload:
      barcodeValue: "123456789012"
      format: CODE128
    expect:
      status: 200
`,
        'utf8',
      )
      const aligned = auditJourneySchemaAlignment(dir)
      expect(aligned.passed).toBe(true)
      expect(aligned.mismatches).toEqual([])
    })

    it('ignores negative test submit steps expecting HTTP 4xx', () => {
      const dir = makeTempDir('journey-4xx-')
      mkdirSync(join(dir, '.aisaas', 'journeys'), { recursive: true })
      mkdirSync(join(dir, 'server', 'actions'), { recursive: true })
      mkdirSync(join(dir, 'shared'), { recursive: true })

      writeFileSync(
        join(dir, 'server', 'actions', 'analyzeTool.ts'),
        readFileSync(join(TEMPLATE_DIR, 'server', 'actions', 'analyzeTool.ts'), 'utf8'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'shared', 'schemas.ts'),
        readFileSync(join(TEMPLATE_DIR, 'shared', 'schemas.ts'), 'utf8'),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'journeys', 'negative.yaml'),
        `id: negative-validation
steps:
  - action: submit
    endpoint: /api/tool/analyze
    payload: {}
    expect:
      status: 400
`,
        'utf8',
      )

      const report = auditJourneySchemaAlignment(dir)
      expect(report.passed).toBe(true)
    })

    it('wires journey.schema_alignment into `aisaaskit project verify`', async () => {
      const dir = makeTempDir('verify-journey-drift-')
      mkdirSync(join(dir, '.aisaas', 'journeys'), { recursive: true })
      mkdirSync(join(dir, 'server', 'actions'), { recursive: true })
      mkdirSync(join(dir, 'shared'), { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'drift-app', dependencies: {} }, null, 2),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'journeys', 'core-tool.yaml'),
        readFileSync(join(TEMPLATE_DIR, '.aisaas', 'journeys', 'core-tool.yaml'), 'utf8'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'actions', 'analyzeTool.ts'),
        readFileSync(join(TEMPLATE_DIR, 'server', 'actions', 'analyzeTool.ts'), 'utf8'),
        'utf8',
      )
      writeFileSync(
        join(dir, 'shared', 'schemas.ts'),
        `import { z } from 'zod'
export const AnalyzeInputSchema = z.object({
  invoiceNumber: z.string().min(1),
})
`,
        'utf8',
      )

      const res = await runCli(['project', 'verify', '--dir', dir, '--json'], {
        disableTelemetry: true,
      })
      const parsed = JSON.parse(res.stdout) as {
        ok: boolean
        data: { checks: Array<{ id: string; passed: boolean; message: string }> }
      }
      const check = parsed.data.checks.find((c) => c.id === 'journey.schema_alignment')
      expect(check).toBeDefined()
      expect(check?.passed).toBe(false)
      expect(check?.message).toContain('invoiceNumber')
    })
  })

  describe('4. Single shared/pricing.ts source of truth', () => {
    it('exports PRICING_PLANS and formatPlanPrice from templates/tool-first/shared/pricing.ts', async () => {
      const pricingPath = join(TEMPLATE_DIR, 'shared', 'pricing.ts')
      expect(existsSync(pricingPath)).toBe(true)

      const mod = (await import(pathToFileURL(pricingPath).href)) as {
        PRICING_PLANS: Record<string, { amountCents: number; priceDisplay: string; suffix: string; label: string }>
        formatPlanPrice: (
          plan: { amount_cents?: number | null; interval?: string | null } | undefined,
          planId: string,
        ) => { price: string; suffix: string }
      }
      expect(mod.PRICING_PLANS.pro_monthly.amountCents).toBe(1900)
      expect(mod.PRICING_PLANS.pro_monthly.priceDisplay).toBe('$19')
      expect(mod.PRICING_PLANS.lifetime.amountCents).toBe(4900)
      expect(mod.PRICING_PLANS.lifetime.priceDisplay).toBe('$49')
      expect(mod.formatPlanPrice(undefined, 'pro_monthly')).toEqual({ price: '$19', suffix: '/ month' })
      expect(mod.formatPlanPrice({ amount_cents: 2900, interval: 'month' }, 'pro_monthly')).toEqual({
        price: '$29',
        suffix: '/ month',
      })
    })

    it('removes duplicated $19 / $49 / 1900 / 4900 literals from PricingPage, BillingPage, landing.ts, and server/commerce.ts', () => {
      const consumerFiles = [
        join(TEMPLATE_DIR, 'web', 'src', 'pages', 'PricingPage.tsx'),
        join(TEMPLATE_DIR, 'web', 'src', 'pages', 'BillingPage.tsx'),
        join(TEMPLATE_DIR, 'web', 'src', 'data', 'landing.ts'),
        join(TEMPLATE_DIR, 'server', 'commerce.ts'),
      ]
      for (const filePath of consumerFiles) {
        const src = readFileSync(filePath, 'utf8')
        expect(src, `${filePath} should import from shared/pricing`).toMatch(/shared\/pricing/)
        expect(src, `${filePath} should not hardcode $19`).not.toContain('$19')
        expect(src, `${filePath} should not hardcode $49`).not.toContain('$49')
        expect(src, `${filePath} should not hardcode 1900`).not.toMatch(/\b1900\b/)
        expect(src, `${filePath} should not hardcode 4900`).not.toMatch(/\b4900\b/)
      }
    })
  })
})
