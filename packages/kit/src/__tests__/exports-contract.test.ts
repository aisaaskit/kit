import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const KIT_DIR = resolve(__dirname, '..', '..')
const KIT_SRC_DIR = resolve(KIT_DIR, 'src')
const KIT_PKG_PATH = resolve(KIT_DIR, 'package.json')

const INTERNAL_ONLY_MODULES = new Set(['_crypto.ts', '_fetch.ts'])

const REMOVED_AGENT_SUBPATHS = [
  './agent',
  './agent-eval',
  './agent-skills',
  './sandbox',
  './workspace-fs',
  './mcp-client',
  './mcp-server',
] as const

interface ExportEntry {
  types: string
  default: string
}

describe('@aisaaskit/kit subpath exports & packaging contract', () => {
  const pkg = JSON.parse(readFileSync(KIT_PKG_PATH, 'utf8')) as {
    name: string
    version: string
    files?: string[]
    exports: Record<string, ExportEntry>
  }

  it('declares clean v0.4.0 SaaS-only subpaths (including ./credits, ./email, ./ssrf) and omits all 7 @aisaaskit/agent subpaths', () => {
    expect(pkg.name).toBe('@aisaaskit/kit')
    expect(pkg.version).toBe('0.8.3')
    expect(pkg.files).toContain('dist')
    expect(pkg.exports['./credits']).toEqual({
      types: './dist/credits.d.ts',
      default: './dist/credits.js',
    })
    expect(pkg.exports['./email']).toEqual({
      types: './dist/email.d.ts',
      default: './dist/email.js',
    })
    expect(pkg.exports['./ssrf']).toEqual({
      types: './dist/ssrf.d.ts',
      default: './dist/ssrf.js',
    })

    for (const removed of REMOVED_AGENT_SUBPATHS) {
      expect(
        pkg.exports[removed],
        `Legacy agent/sandbox/mcp subpath "${removed}" must NOT be exported by @aisaaskit/kit`,
      ).toBeUndefined()
    }

    const srcModules = readdirSync(KIT_SRC_DIR)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
      .filter((f) => !INTERNAL_ONLY_MODULES.has(f))

    const exportedModules = new Set(
      Object.values(pkg.exports).map((entry) => `${basename(entry.default, '.js')}.ts`),
    )

    for (const file of srcModules) {
      expect(
        exportedModules.has(file),
        `Non-internal module src/${file} is missing from packages/kit/package.json#exports`,
      ).toBe(true)
    }

    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      const srcFile = resolve(KIT_SRC_DIR, `${basename(entry.default, '.js')}.ts`)
      expect(
        existsSync(srcFile),
        `Export "${subpath}" references missing source file ${srcFile}`,
      ).toBe(true)
    }
  })

  it('ships compiled dist/*.js and dist/*.d.ts for every declared subpath export and excludes agent symbols from root barrel', async () => {
    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      const jsPath = resolve(KIT_DIR, entry.default)
      const dtsPath = resolve(KIT_DIR, entry.types)
      expect(existsSync(jsPath), `Missing built JS for "${subpath}": ${jsPath}`).toBe(true)
      expect(existsSync(dtsPath), `Missing built d.ts for "${subpath}": ${dtsPath}`).toBe(true)
    }

    const rootMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['.'].default)).href)
    expect(rootMod.agent).toBeUndefined()
    expect(rootMod.agentEval).toBeUndefined()
    expect(rootMod.agentSkills).toBeUndefined()
    expect(rootMod.sandbox).toBeUndefined()
    expect(rootMod.workspaceFs).toBeUndefined()
    expect(rootMod.mcpClient).toBeUndefined()
    expect(rootMod.mcpServer).toBeUndefined()
    expect(rootMod.createAgentHandlers).toBeUndefined()
    expect(rootMod.createMcpServer).toBeUndefined()
    expect(typeof rootMod.ssrf?.assertSafePublicUrl).toBe('function')

    const ssrfMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./ssrf'].default)).href)
    expect(typeof ssrfMod.assertSafePublicUrl).toBe('function')
    expect(typeof ssrfMod.isSafePublicUrl).toBe('function')

    const creditsMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./credits'].default)).href)
    expect(typeof creditsMod.createCreditsLedger).toBe('function')
    expect(typeof creditsMod.createCommerceCreditsHooks).toBe('function')
    expect(typeof creditsMod.resolvePlanAQuotaOrCredits).toBe('function')

    const emailMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./email'].default)).href)
    expect(typeof emailMod.createEmailCaptureHandler).toBe('function')
    expect(typeof emailMod.createEmailSender).toBe('function')
    expect(typeof emailMod.runLifecycleDripBatch).toBe('function')
    expect(typeof emailMod.wireCommerceAndCreditsEmails).toBe('function')
    expect(typeof emailMod.createPostmarkEmailTransport).toBe('function')
    expect(typeof emailMod.createAwsSesEmailTransport).toBe('function')
    expect(typeof emailMod.createCloudflareEmailWorkerTransport).toBe('function')

    const aiMeterMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./ai-meter'].default)).href)
    expect(typeof aiMeterMod.wrapOpenAIClient).toBe('function')
    expect(typeof aiMeterMod.wrapAnthropicClient).toBe('function')
    expect(typeof aiMeterMod.createVercelAiMeterMiddleware).toBe('function')
    expect(typeof aiMeterMod.DistributedCostBreaker).toBe('function')

    const shieldMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./shield'].default)).href)
    expect(typeof shieldMod.verifyTurnstileToken).toBe('function')
    expect(typeof shieldMod.canonicalizeEmailForAntiAbuse).toBe('function')
    expect(typeof shieldMod.isDisposableEmail).toBe('function')
    expect(typeof shieldMod.createTrialAbuseGuard).toBe('function')
    expect(typeof shieldMod.createAntiAbuseMiddleware).toBe('function')

    const flagsMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./flags'].default)).href)
    expect(typeof flagsMod.createEdgeFlagsClient).toBe('function')
    expect(typeof flagsMod.buildZeroClsFlagBootstrapScript).toBe('function')
    expect(typeof flagsMod.fnv1a32).toBe('function')

    const apiKeysMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./api-keys'].default)).href)
    expect(typeof apiKeysMod.createApiKeyStore).toBe('function')
    expect(typeof apiKeysMod.createApiKeyMeteredMiddleware).toBe('function')

    const ormMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./orm'].default)).href)
    expect(typeof ormMod.createDrizzleSqlAdapter).toBe('function')
    expect(typeof ormMod.createPrismaSqlAdapter).toBe('function')

    const nextMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./next'].default)).href)
    expect(typeof nextMod.createNextAisaasMiddleware).toBe('function')
    expect(typeof nextMod.createNextEventIngestHandler).toBe('function')

    const astroMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./astro'].default)).href)
    expect(typeof astroMod.createAstroAisaasMiddleware).toBe('function')
    expect(typeof astroMod.renderAstroSeoHead).toBe('function')
  }, 15_000)

  it('re-exports v0.7.6 analytics & commerce helpers from root barrel without conflicts', async () => {
    const rootMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['.'].default)).href)
    expect(typeof rootMod.parseAckCounts).toBe('function')
    expect(typeof rootMod.minorUnitsToUsd).toBe('function')
    expect(typeof rootMod.minorUnitsToMajor).toBe('function')
    expect(typeof rootMod.buildDashboardPaymentFact).toBe('function')
    expect(typeof rootMod.ISO_CURRENCY_MINOR_UNITS).toBe('object')
    expect(rootMod.ISO_CURRENCY_MINOR_UNITS.JPY).toBe(0)
    expect(rootMod.ISO_CURRENCY_MINOR_UNITS.USD).toBe(2)
    expect(rootMod.ISO_CURRENCY_MINOR_UNITS.KWD).toBe(3)
    expect(typeof rootMod.normalizeCurrencyCode).toBe('function')
    expect(typeof rootMod.getCurrencyMinorUnitExponent).toBe('function')
    expect(typeof rootMod.parseMinorUnitsInt).toBe('function')
    expect(typeof rootMod.deriveBillingIntervalInfo).toBe('function')

    expect(rootMod.parseAckCounts({ queued: ['e1'] }, 1)).toMatchObject({
      valid: true,
      queued: 1,
      queuedIds: ['e1'],
      unconfirmed: 0,
    })
    expect(rootMod.normalizeCurrencyCode('eur')).toBe('EUR')
    expect(rootMod.getCurrencyMinorUnitExponent('JPY')).toBe(0)
    expect(rootMod.parseMinorUnitsInt('1900')).toBe(1900)
    expect(rootMod.minorUnitsToMajor(12000, 'JPY')).toBe(12000)
    expect(rootMod.minorUnitsToUsd(1900, 'USD')).toBe(19)
    expect(
      rootMod.deriveBillingIntervalInfo({ isSubscription: true, rawInterval: 'year' }),
    ).toMatchObject({
      plan_mode: 'subscription',
      billing_interval: 'year',
      billing_interval_months: 12,
    })
    expect(
      rootMod.buildDashboardPaymentFact({
        provider: 'paddle',
        event_id: 'evt_smoke',
        actor_key: 'user:u1',
        fact_type: 'one_time_charge',
        gross_minor: 1900,
        currency: 'USD',
        occurred_at: '2026-12-27T00:00:00.000Z',
      }),
    ).toMatchObject({
      gross_minor: 1900,
      gross_usd: 19,
      currency: 'USD',
    })
  })
})
