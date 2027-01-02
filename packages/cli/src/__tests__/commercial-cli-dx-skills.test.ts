import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const TEMP_BASE = process.env.TMPDIR || '/var/tmp'
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(TEMP_BASE, prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    if (d && existsSync(d)) {
      rmSync(d, { recursive: true, force: true })
    }
  }
})

describe('Commercial CLI DX, Cross-Stack Adopt/Verify, External SEO Score/Grade & MIT De-Internalization', () => {
  describe('1. Zero-arg `project adopt` & cross-stack `project verify`', () => {
    it('defaults `project adopt` target directory to cwd and lowers missing wrangler severity for Next.js/Astro/Node stacks', async () => {
      const nextDir = makeTempDir('aisaas-zeroarg-next-')
      mkdirSync(join(nextDir, 'src', 'app'), { recursive: true })
      writeFileSync(
        join(nextDir, 'package.json'),
        JSON.stringify({
          name: 'my-next-saas',
          dependencies: { next: '^15.1.0', react: '^19.0.0' },
        }),
        'utf8',
      )
      writeFileSync(
        join(nextDir, 'src', 'app', 'page.tsx'),
        'export default function Home() { return <main><h1>My Next SaaS</h1></main> }\n',
        'utf8',
      )

      // Zero-arg dry-run in cwd succeeds instead of throwing MISSING_DIR
      const dryRes = await runCli(['project', 'adopt', '--dry-run', '--json'], {
        cwd: nextDir,
        disableTelemetry: true,
      })
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryData = JSON.parse(dryRes.stdout).data as {
        dir: string
        detected: { framework: string; wrangler_config: string | null }
        gaps: Array<{ area: string; severity: 'high' | 'medium' | 'low'; message: string }>
      }
      expect(dryData.dir).toBe(nextDir)
      expect(dryData.detected.framework).toBe('next')
      expect(dryData.detected.wrangler_config).toBeNull()
      const wranglerGap = dryData.gaps.find((g) => g.area === 'wrangler')
      expect(wranglerGap?.severity).not.toBe('high')
      expect(wranglerGap?.severity).toBe('low')

      // Tier-1 zero-arg adopt + verify does NOT hard-fail manifest.wrangler_jsonc on non-Cloudflare Next.js repo
      const adoptRes = await runCli(['project', 'adopt', '--tier1', '--json'], {
        cwd: nextDir,
        disableTelemetry: true,
      })
      expect(adoptRes.exitCode).toBe(EXIT_CODES.OK)

      const verifyRes = await runCli(['project', 'verify', '--json'], {
        cwd: nextDir,
        disableTelemetry: true,
      })
      const verifyData = verifyRes.result.envelope.data as {
        checks: Array<{ id: string; passed: boolean; status?: string; message: string }>
      }
      const wranglerCheck = verifyData.checks.find((c) => c.id === 'manifest.wrangler_jsonc')
      expect(wranglerCheck?.passed).toBe(true)
      expect(wranglerCheck?.status).toBe('warn')
      const envIsolationCheck = verifyData.checks.find((c) => c.id === 'env.isolation')
      expect(envIsolationCheck?.passed).toBe(true)
    })

    it('keeps `manifest.wrangler_jsonc` strictly enforced on Cloudflare Worker projects', async () => {
      const workerDir = makeTempDir('aisaas-worker-missing-wrangler-')
      mkdirSync(join(workerDir, '.aisaas'), { recursive: true })
      writeFileSync(
        join(workerDir, 'package.json'),
        JSON.stringify({
          name: 'cf-worker-app',
          devDependencies: { wrangler: '^4.0.0' },
        }),
        'utf8',
      )
      writeFileSync(
        join(workerDir, 'aisaas.config.ts'),
        "export default { projectId: 'cf-worker-app', template: 'tool-first' } as const\n",
        'utf8',
      )
      writeFileSync(
        join(workerDir, '.aisaas', 'profile.yaml'),
        'project_id: cf-worker-app\nfunnels: []\n',
        'utf8',
      )

      const verifyRes = await runCli(['project', 'verify', '--dir', workerDir, '--json'], {
        cwd: workerDir,
        disableTelemetry: true,
      })
      expect(verifyRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const verifyData = verifyRes.result.envelope.data as {
        checks: Array<{ id: string; passed: boolean; message: string }>
      }
      const wranglerCheck = verifyData.checks.find((c) => c.id === 'manifest.wrangler_jsonc')
      expect(wranglerCheck?.passed).toBe(false)
    })
  })

  describe('2. `project qa seo --url` external site advisory Bing & 0-100 score/grade parity', () => {
    const externalHtml = `<!doctype html>
<html lang="en">
<head>
  <title>Vercel — Build and deploy the best web experiences</title>
  <meta name="description" content="Vercel's Frontend Cloud gives developers the frameworks, workflows, and infrastructure to build a faster, more personalized web." />
  <link rel="canonical" href="https://external-saas.example.com/" />
  <link rel="icon" href="/favicon.ico" />
  <meta name="robots" content="index, follow, max-image-preview:large" />
  <meta property="og:image" content="https://external-saas.example.com/og.png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:image" content="https://external-saas.example.com/og.png" />
</head>
<body>
  <main>
    <h1>Build and deploy on the AI Cloud</h1>
    <p>Short answer: ${'cloud edge deployment platform workflow '.repeat(16)}</p>
  </main>
</body>
</html>`

    function mockExternalSiteFetch() {
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const rawUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const pathname = new URL(rawUrl).pathname
        if (pathname === '/') {
          return new Response(externalHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        }
        if (pathname === '/robots.txt') {
          return new Response('User-agent: *\nAllow: /\nSitemap: https://external-saas.example.com/sitemap.xml\n', {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })
        }
        if (pathname === '/llms.txt') {
          return new Response('# External SaaS\n\n> Fast cloud platform.\n\n- [Docs](https://external-saas.example.com/docs)\n', {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })
        }
        if (pathname === '/sitemap.xml') {
          return new Response('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://external-saas.example.com/</loc></url></urlset>', {
            status: 200,
            headers: { 'content-type': 'application/xml; charset=utf-8' },
          })
        }
        // /BingSiteAuth.xml intentionally returns 404 on external sites
        return new Response('Not Found', { status: 404 })
      })
    }

    it('downgrades missing BingSiteAuth on standalone external --url (even under --env production) and outputs 0-100 score + letter grade', async () => {
      mockExternalSiteFetch()
      const emptyCwd = makeTempDir('aisaas-external-seo-cwd-')

      const jsonRes = await runCli(
        ['project', 'qa', 'seo', '--url', 'https://external-saas.example.com/', '--env', 'production', '--json'],
        { cwd: emptyCwd, disableTelemetry: true },
      )
      expect(jsonRes.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(jsonRes.stdout) as {
        ok: boolean
        notices: string[]
        data: {
          passed: boolean
          score: number
          grade: string
          total: number
          passed_count: number
          failed_count: number
          checks: Array<{ id: string; passed: boolean; status?: string; severity: string }>
        }
      }
      expect(parsed.ok).toBe(true)
      expect(parsed.data.passed).toBe(true)
      expect(parsed.data.failed_count).toBe(0)
      expect(parsed.data.score).toBeGreaterThanOrEqual(90)
      expect(parsed.data.score).toBeLessThanOrEqual(100)
      expect(['A+', 'A']).toContain(parsed.data.grade)
      const bingCheck = parsed.data.checks.find((c) => c.id === 'seo.bing_permanent_verification')
      expect(bingCheck?.passed).toBe(true)
      expect(bingCheck?.status).toBe('warn')

      // Human output shows Score + Grade
      const humanRes = await runCli(
        ['project', 'qa', 'seo', '--url', 'https://external-saas.example.com/'],
        { cwd: emptyCwd, disableTelemetry: true },
      )
      expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
      expect(humanRes.stdout).toMatch(/Score:\s+\d+\/100 \(Grade [A-F]\+?\)/)

      // --strict-bing enforces blocking error on external URL
      const strictRes = await runCli(
        ['project', 'qa', 'seo', '--url', 'https://external-saas.example.com/', '--strict-bing', '--json'],
        { cwd: emptyCwd, disableTelemetry: true },
      )
      expect(strictRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const strictData = JSON.parse(strictRes.stdout).data as {
        passed: boolean
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(strictData.passed).toBe(false)
      expect(strictData.checks.find((c) => c.id === 'seo.bing_permanent_verification')?.passed).toBe(false)

      // Bound AISaaS repo (with aisaas.lock) strictly enforces Bing verification on production
      const boundDir = makeTempDir('aisaas-bound-seo-cwd-')
      writeFileSync(join(boundDir, 'aisaas.lock'), 'lock_version: 1\nproject_id: demo\n', 'utf8')
      const boundRes = await runCli(
        ['project', 'qa', 'seo', '--url', 'https://external-saas.example.com/', '--json'],
        { cwd: boundDir, disableTelemetry: true },
      )
      expect(boundRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    })
  })

  describe('3. Node 20 LTS engines, zero top-level node:sqlite imports & Windows dev.mjs', () => {
    it('declares engines.node >=20.0.0 across all 4 CLI/patrol package manifests and avoids top-level node:sqlite imports', () => {
      for (const relPkg of [
        'packages/cli/package.json',
        'packages/aisaaskit/package.json',
        'packages/create-aisaaskit/package.json',
        'plugins/patrol/package.json',
      ]) {
        const pkg = JSON.parse(readFileSync(join(REPO_ROOT, relPkg), 'utf8')) as {
          engines?: { node?: string }
        }
        expect(pkg.engines?.node, relPkg).toBe('>=20.0.0')
      }

      const walkTsFiles = (dir: string): string[] => {
        const out: string[] = []
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') continue
          const full = join(dir, entry.name)
          if (entry.isDirectory()) out.push(...walkTsFiles(full))
          else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
        }
        return out
      }

      const runtimeFiles = [
        ...walkTsFiles(join(REPO_ROOT, 'packages', 'cli', 'src')),
        ...walkTsFiles(join(REPO_ROOT, 'plugins', 'patrol', 'src')),
      ]
      for (const file of runtimeFiles) {
        const src = readFileSync(file, 'utf8')
        // Allow `import type { ... } from 'node:sqlite'` and dynamic `import('node:sqlite')`, forbid static runtime `import { ... } from 'node:sqlite'`
        expect(src, file).not.toMatch(/^\s*import\s+(?!type\b)[^;\n]*from\s+['"]node:sqlite['"]/m)
        // Forbid Node 22+ `globSync` named import from node:fs
        expect(src, file).not.toMatch(/\bglobSync\b/)
      }

      const devMjs = readFileSync(join(REPO_ROOT, 'templates', 'tool-first', 'scripts', 'dev.mjs'), 'utf8')
      expect(devMjs).toContain("process.platform === 'win32'")
      const templateReadme = readFileSync(join(REPO_ROOT, 'templates', 'tool-first', 'README.md'), 'utf8')
      expect(templateReadme).toContain('Node.js 20+')
      expect(templateReadme).not.toContain('Node 24')
    })
  })

  describe('4. De-internalized specs & public MIT skills hygiene', () => {
    it('removes internal Section 3.2/3.6 and Nano Banana references from CLI specs and skills', async () => {
      const initHelp = await runCli(['project', 'init', '--help', '--json'])
      expect(initHelp.stdout).not.toContain('Section 3.2')
      expect(initHelp.stdout).toContain('standard Cloudflare Workers + D1 project')

      const seoHelp = await runCli(['project', 'qa', 'seo', '--help', '--json'])
      expect(seoHelp.stdout).not.toContain('Section 3.6')
      expect(seoHelp.stdout).toContain('2026 SEO & GEO readiness checks')

      const skillsDir = join(REPO_ROOT, 'skills')
      let totalSkillBytes = 0
      for (const skillEntry of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!skillEntry.isDirectory()) continue
        const skillRoot = join(skillsDir, skillEntry.name)
        const skillMd = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8')
        totalSkillBytes += Buffer.byteLength(skillMd, 'utf8')
        expect(skillMd, `${skillEntry.name}/SKILL.md`).not.toMatch(/Section 3\.[0-9]|Nano Banana/i)
        const refsDir = join(skillRoot, 'references')
        if (existsSync(refsDir)) {
          for (const refFile of readdirSync(refsDir)) {
            if (!refFile.endsWith('.md')) continue
            const refText = readFileSync(join(refsDir, refFile), 'utf8')
            expect(refText, `${skillEntry.name}/references/${refFile}`).not.toMatch(/Nano Banana/i)
          }
        }
      }
      expect(totalSkillBytes).toBeLessThanOrEqual(72_000)
    })
  })
})
