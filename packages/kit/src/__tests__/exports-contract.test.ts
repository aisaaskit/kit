import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const KIT_DIR = resolve(__dirname, '..', '..')
const KIT_SRC_DIR = resolve(KIT_DIR, 'src')
const KIT_PKG_PATH = resolve(KIT_DIR, 'package.json')

const INTERNAL_ONLY_MODULES = new Set(['_crypto.ts', '_fetch.ts', 'ssrf.ts'])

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

  it('declares ./credits and ./email subpaths and exports every non-internal src module', () => {
    expect(pkg.name).toBe('@aisaaskit/kit')
    expect(pkg.files).toContain('dist')
    expect(pkg.exports['./credits']).toEqual({
      types: './dist/credits.d.ts',
      default: './dist/credits.js',
    })
    expect(pkg.exports['./email']).toEqual({
      types: './dist/email.d.ts',
      default: './dist/email.js',
    })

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

  it('ships compiled dist/*.js and dist/*.d.ts for every declared subpath export including ./credits and ./email', async () => {
    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      const jsPath = resolve(KIT_DIR, entry.default)
      const dtsPath = resolve(KIT_DIR, entry.types)
      expect(existsSync(jsPath), `Missing built JS for "${subpath}": ${jsPath}`).toBe(true)
      expect(existsSync(dtsPath), `Missing built d.ts for "${subpath}": ${dtsPath}`).toBe(true)
    }

    const creditsMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./credits'].default)).href)
    expect(typeof creditsMod.createCreditsLedger).toBe('function')
    expect(typeof creditsMod.createCommerceCreditsHooks).toBe('function')
    expect(typeof creditsMod.resolvePlanAQuotaOrCredits).toBe('function')

    const emailMod = await import(pathToFileURL(resolve(KIT_DIR, pkg.exports['./email'].default)).href)
    expect(typeof emailMod.createEmailCaptureHandler).toBe('function')
    expect(typeof emailMod.createEmailSender).toBe('function')
    expect(typeof emailMod.runLifecycleDripBatch).toBe('function')
  })
})
