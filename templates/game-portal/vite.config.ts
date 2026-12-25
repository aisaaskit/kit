import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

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
