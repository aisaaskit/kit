// Build-time React SSR prerenderer: renders real isomorphic React DOM into dist/<route>/index.html
// so initial HTML responses match client hydrateRoot() 100% with zero dual-track .ssr-* markup.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import react from '@vitejs/plugin-react'
import { build } from 'vite'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = resolve(rootDir, 'dist')
const ssrOutDir = resolve(distDir, '.ssr')
const distIndexPath = resolve(distDir, 'index.html')

if (!existsSync(distIndexPath)) {
  throw new Error('Missing dist/index.html — run `vite build` before `node scripts/prerender.mjs`.')
}

const clientTemplateHtml = readFileSync(distIndexPath, 'utf8')
if (!clientTemplateHtml.includes('<!--AISAAS_SSR_ROOT-->')) {
  throw new Error(
    'dist/index.html is already prerendered (missing <!--AISAAS_SSR_ROOT-->). Run `vite build` before `scripts/prerender.mjs`.',
  )
}

try {
  await build({
    root: rootDir,
    configFile: false,
    logLevel: 'silent',
    plugins: [react()],
    build: {
      ssr: true,
      outDir: ssrOutDir,
      emptyOutDir: true,
      rollupOptions: {
        input: {
          'entry-server': resolve(rootDir, 'web/src/entry-server.tsx'),
          'server-seo': resolve(rootDir, 'server/index.ts'),
        },
        output: {
          entryFileNames: '[name].mjs',
        },
      },
    },
  })

  const { render, PRERENDER_ROUTES } = await import(
    pathToFileURL(resolve(ssrOutDir, 'entry-server.mjs')).href
  )
  const { enrichHtmlForRoute } = await import(
    pathToFileURL(resolve(ssrOutDir, 'server-seo.mjs')).href
  )

  // Preserve an unhydrated SPA shell before overwriting dist/index.html so dynamic
  // parameterized routes (e.g. /p/:token, /portal/:token) can mount with createRoot()
  // instead of triggering a React #418 hydration mismatch against prerendered HomePage HTML.
  const spaShellHtml = clientTemplateHtml.replace('<!--AISAAS_SSR_ROOT-->', '')
  writeFileSync(resolve(distDir, 'spa-shell.html'), spaShellHtml, 'utf8')

  for (const route of PRERENDER_ROUTES) {
    const ssrHtml = render(route)
    const fullHtml = enrichHtmlForRoute(clientTemplateHtml, route, false, ssrHtml)
    const outPath =
      route === '/'
        ? distIndexPath
        : resolve(distDir, route.replace(/^\/+|\/+$/g, ''), 'index.html')
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, fullHtml, 'utf8')
  }

  const notFoundHtml = enrichHtmlForRoute(clientTemplateHtml, '/404', true, render('/404'))
  writeFileSync(resolve(distDir, '404.html'), notFoundHtml, 'utf8')
} finally {
  rmSync(ssrOutDir, { recursive: true, force: true })
}
