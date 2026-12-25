import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const require = createRequire(import.meta.url)

// Emit @aisaaskit/kit/billing-ui as /js/aisaas-billing-ui.js so /api/billing/pay
// (public/js/paddle-pay.js) receives SDK fixes via npm under strict CHECKOUT_CSP.
function aisaasBillingUi(): Plugin[] {
  const readSource = () =>
    readFileSync(require.resolve('@aisaaskit/kit/billing-ui'), 'utf8').replace(
      /\n\/\/# sourceMappingURL=.*\s*$/,
      '\n',
    )
  let resolvedOutDir = resolve(process.cwd(), 'dist')

  return [
    {
      name: 'aisaas-billing-ui:serve',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use('/js/aisaas-billing-ui.js', (_req, res) => {
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
          res.end(readSource())
        })
      },
    },
    {
      name: 'aisaas-billing-ui',
      apply: 'build',
      configResolved(config) {
        resolvedOutDir = resolve(config.root, config.build.outDir)
      },
      closeBundle() {
        if (process.env.VITEST || resolvedOutDir.includes('dummy-non-existing-folder')) return
        const jsDir = join(resolvedOutDir, 'js')
        mkdirSync(jsDir, { recursive: true })
        writeFileSync(join(jsDir, 'aisaas-billing-ui.js'), readSource(), 'utf8')
      },
    },
  ]
}

const apiOrigin = process.env.API_ORIGIN || 'http://127.0.0.1:8787'

export default defineConfig(({ command, isSsrBuild }) => {
  // Activate @cloudflare/vite-plugin only during unified local dev (`vite` / `vite dev`) so:
  // - Local dev runs Worker API + React HMR on a single port with shared local D1/R2 persistence.
  // - `vite build && node scripts/prerender.mjs` emits clean static HTML into ./dist for Wrangler deploy.
  // - `vite build --ssr` and `vitest run` stay fast and never collide with the Workers environment.
  const useCloudflarePlugin =
    command === 'serve' &&
    !isSsrBuild &&
    !process.env.VITEST &&
    process.env.AISAAS_LEGACY_PROXY !== '1'

  return {
    plugins: [
      react(),
      tailwindcss(),
      aisaasBillingUi(),
      ...(useCloudflarePlugin ? [cloudflare()] : []),
    ],
    publicDir: 'public',
    build: {
      outDir: 'dist',
      emptyOutDir: true,
    },
    server: {
      port: 4321,
      ...(useCloudflarePlugin
        ? {}
        : {
            proxy: {
              '/api': { target: apiOrigin, changeOrigin: true },
              '/e': { target: apiOrigin, changeOrigin: true },
            },
          }),
    },
  }
})
