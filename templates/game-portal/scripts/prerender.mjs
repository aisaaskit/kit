// Build-time React SSR prerenderer for game-portal: renders real isomorphic React DOM into
// dist/<route>/index.html so initial HTML responses match client hydrateRoot() 100%.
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

  const { render, getPrerenderRoutes } = await import(
    pathToFileURL(resolve(ssrOutDir, 'entry-server.mjs')).href
  )
  const { enrichPortalHtml } = await import(
    pathToFileURL(resolve(ssrOutDir, 'server-seo.mjs')).href
  )

  for (const route of getPrerenderRoutes()) {
    const ssrHtml = render(route)
    const fullHtml = enrichPortalHtml(clientTemplateHtml, route, false, ssrHtml)
    const outPath =
      route === '/'
        ? distIndexPath
        : resolve(distDir, route.replace(/^\/+|\/+$/g, ''), 'index.html')
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, fullHtml, 'utf8')
  }

  const notFoundHtml = enrichPortalHtml(clientTemplateHtml, '/404', true, render('/404'))
  writeFileSync(resolve(distDir, '404.html'), notFoundHtml, 'utf8')
} finally {
  rmSync(ssrOutDir, { recursive: true, force: true })
}
