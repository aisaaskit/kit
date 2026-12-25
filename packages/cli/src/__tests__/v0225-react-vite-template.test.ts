import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function collectAllRelFiles(rootDir: string, current = rootDir, out: string[] = []): string[] {
  for (const entry of readdirSync(current)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue
    const abs = join(current, entry)
    if (statSync(abs).isDirectory()) {
      collectAllRelFiles(rootDir, abs, out)
    } else {
      out.push(abs.slice(rootDir.length + 1).replace(/\\/g, '/'))
    }
  }
  return out.sort()
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.25 unified React + TypeScript + Vite + Tailwind + Hono templates (Zero Astro)', () => {
  it('app init (tool-first full) creates React + Vite + Hono with ZERO Astro and passes app verify', async () => {
    const root = makeTempDir('aisaas-v0225-full-')
    const appDir = join(root, 'saas-app')

    const initRes = await runCli([
      'project',
      'init',
      'SaaS App',
      '--template',
      'tool-first',
      '--dir',
      appDir,
      '--domain',
      'saas.example.com',
      '--json',
    ])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const files = collectAllRelFiles(appDir)
    expect(files.some((f) => f.endsWith('.astro'))).toBe(false)
    expect(existsSync(join(appDir, 'astro.config.mjs'))).toBe(false)
    expect(existsSync(join(appDir, 'vite.config.ts'))).toBe(true)
    expect(existsSync(join(appDir, 'index.html'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/main.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/entry-server.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'scripts/prerender.mjs'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/App.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/lib/auth.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/HomePage.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/PricingPage.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/BillingPage.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/AccountPage.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/LoginPage.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/LegalPage.tsx'))).toBe(true)

    const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
      scripts: Record<string, string>
    }
    expect(pkg.dependencies.astro).toBeUndefined()
    expect(pkg.devDependencies.astro).toBeUndefined()
    expect(pkg.dependencies.react).toBeDefined()
    expect(pkg.dependencies['react-dom']).toBeDefined()
    expect(pkg.dependencies.hono).toBeDefined()
    expect(pkg.devDependencies.vite).toBeDefined()
    expect(pkg.devDependencies['@vitejs/plugin-react']).toBeDefined()
    expect(pkg.devDependencies.tailwindcss).toBeDefined()
    expect(pkg.scripts.build).toBe('vite build && node scripts/prerender.mjs')
    expect(pkg.scripts['dev:api']).toBe('node scripts/dev.mjs --api-only')
    expect(pkg.scripts['dev:web']).toBe('vite')

    const aisaasCfg = readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')
    expect(aisaasCfg).toContain("'auth'")
    expect(aisaasCfg).toContain("'billing'")
    expect(readFileSync(join(appDir, 'web/src/App.tsx'), 'utf8')).toContain("'/refund-policy'")

    // Synchronous zero-flash auth reads mp_ui cookie + localStorage cache
    const authSrc = readFileSync(join(appDir, 'web/src/lib/auth.tsx'), 'utf8')
    expect(authSrc).toContain('mp_ui')
    expect(authSrc).toContain('aisaas_nav_auth_v1')
    expect(authSrc).toContain('/api/auth/status')
    expect(authSrc).toContain('/api/auth/logout')

    // Edge SEO + strict CSP in server/index.ts
    const serverSrc = readFileSync(join(appDir, 'server/index.ts'), 'utf8')
    expect(serverSrc).toContain("script-src 'self'")
    expect(serverSrc).toContain('X-Robots-Tag')
    expect(serverSrc).toContain('buildWebApplicationJsonLd')
    expect(serverSrc).toContain('buildFaqPageJsonLd')

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyEnv = CliEnvelopeSchema.parse(JSON.parse(verifyRes.stdout))
    expect((verifyEnv.data as { passed: boolean }).passed).toBe(true)
  })

  it('app init --minimal creates lean React + Vite + Hono with ZERO Astro and passes app verify', async () => {
    const root = makeTempDir('aisaas-v0225-minimal-')
    const appDir = join(root, 'lean-app')

    const initRes = await runCli([
      'project',
      'init',
      'Lean App',
      '--template',
      'tool-first',
      '--minimal',
      '--dir',
      appDir,
      '--json',
    ])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const files = collectAllRelFiles(appDir)
    expect(files.some((f) => f.endsWith('.astro'))).toBe(false)
    expect(existsSync(join(appDir, 'astro.config.mjs'))).toBe(false)
    expect(existsSync(join(appDir, 'vite.config.ts'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/HomePage.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/PricingPage.tsx'))).toBe(false)

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(verifyRes.stdout).data as { passed: boolean }).passed).toBe(true)
  })

  it('app init (game-portal) creates React + Vite + Hono with ZERO Astro and passes app verify', async () => {
    const root = makeTempDir('aisaas-v0225-game-')
    const appDir = join(root, 'arcade-app')

    const initRes = await runCli([
      'project',
      'init',
      'Arcade App',
      '--template',
      'game-portal',
      '--dir',
      appDir,
      '--json',
    ])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const files = collectAllRelFiles(appDir)
    expect(files.some((f) => f.endsWith('.astro'))).toBe(false)
    expect(existsSync(join(appDir, 'astro.config.mjs'))).toBe(false)
    expect(existsSync(join(appDir, 'vite.config.ts'))).toBe(true)
    expect(existsSync(join(appDir, 'content/games.json'))).toBe(true)
    expect(existsSync(join(appDir, 'public/ads.txt'))).toBe(true)
    expect(existsSync(join(appDir, 'public/robots.txt'))).toBe(true)
    expect(existsSync(join(appDir, 'public/sitemap.xml'))).toBe(true)
    expect(existsSync(join(appDir, 'public/llms.txt'))).toBe(true)

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(verifyRes.stdout).data as { passed: boolean }).passed).toBe(true)
  })

  it('app add agent creates AgentChat.tsx + CopilotPage.tsx, supports --update-ui safely, and passes app verify', async () => {
    const root = makeTempDir('aisaas-v0225-agent-')
    const appDir = join(root, 'agent-app')

    expect(
      (await runCli(['project', 'init', 'Agent App', '--template', 'tool-first', '--dir', appDir, '--json']))
        .exitCode,
    ).toBe(EXIT_CODES.OK)

    const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(appDir, 'web/src/components/AgentChat.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/pages/CopilotPage.tsx'))).toBe(true)
    expect(existsSync(join(appDir, 'web/src/components/blocks/AgentChat.astro'))).toBe(false)

    // --update-ui is idempotent and leaves server/agent.ts untouched
    const updRes = await runCli(['project', 'add', 'agent', '--update-ui', '--dir', appDir, '--json'])
    expect(updRes.exitCode).toBe(EXIT_CODES.OK)
    const updData = JSON.parse(updRes.stdout).data as {
      update_ui: boolean
      already_enabled: boolean
      files_written: string[]
    }
    expect(updData.update_ui).toBe(true)
    expect(updData.already_enabled).toBe(true)
    expect(updData.files_written).toEqual([])

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(verifyRes.stdout).data as { passed: boolean }).passed).toBe(true)
  })
})
