import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')

describe('real build-time React SSR prerendering + hydrateRoot contract (zero fake .ssr-* dual-track)', () => {
  it('enforces entry-server.tsx + scripts/prerender.mjs + hydrateRoot and removes fake .ssr-* shadow markup/CSS in tool-first and game-portal', () => {
    for (const tpl of ['tool-first', 'game-portal']) {
      const tplDir = resolve(REPO_ROOT, `templates/${tpl}`)
      expect(existsSync(resolve(tplDir, 'web/src/entry-server.tsx'))).toBe(true)
      expect(existsSync(resolve(tplDir, 'scripts/prerender.mjs'))).toBe(true)

      const entryServer = readFileSync(resolve(tplDir, 'web/src/entry-server.tsx'), 'utf8')
      const mainClient = readFileSync(resolve(tplDir, 'web/src/main.tsx'), 'utf8')
      const indexHtml = readFileSync(resolve(tplDir, 'index.html'), 'utf8')
      const css = readFileSync(resolve(tplDir, 'web/src/styles/globals.css'), 'utf8')
      const server = readFileSync(resolve(tplDir, 'server/index.ts'), 'utf8')
      const pkg = JSON.parse(readFileSync(resolve(tplDir, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>
      }

      expect(entryServer).toContain('renderToString')
      expect(mainClient).toContain('hydrateRoot')
      expect(mainClient).toContain('createRoot')
      expect(pkg.scripts.build).toContain('scripts/prerender.mjs')

      expect(indexHtml).not.toContain('data-ssr-critical')
      expect(indexHtml).not.toContain('.ssr-shell')
      expect(css).not.toContain('.ssr-shell')
      expect(server).not.toContain('ssr-shell')
      const seoSources =
        tpl === 'game-portal'
          ? `${server}\n${readFileSync(resolve(tplDir, 'web/src/lib/portal.ts'), 'utf8')}`
          : server
      expect(seoSources).toContain('max-image-preview:large')
    }
  })
})
