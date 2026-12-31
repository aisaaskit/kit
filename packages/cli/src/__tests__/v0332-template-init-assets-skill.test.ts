import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('v0.3.32 template/CLI/skill alignment (PADDLE_ENV, --sandbox-domain, og-image.png default, ui-craft AGY guidance)', () => {
  it('sets production PADDLE_ENV="production" (not "live") in templates/tool-first/wrangler.jsonc and README', () => {
    const wranglerRaw = readFileSync(resolve(REPO_ROOT, 'templates/tool-first/wrangler.jsonc'), 'utf8')
    expect(wranglerRaw).toContain('"PADDLE_ENV": "production"')
    expect(wranglerRaw).not.toContain('"PADDLE_ENV": "live"')

    const readmeRaw = readFileSync(resolve(REPO_ROOT, 'templates/tool-first/README.md'), 'utf8')
    expect(readmeRaw).toContain('`PADDLE_ENV` (`sandbox` or `production`)')
  })

  it('supports --sandbox-domain on project init (both dry-run and real scaffold) and exposes it in schema', async () => {
    const schemaRes = await runCli(['schema', 'project init', '--compact', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaData = JSON.parse(schemaRes.stdout).data as {
      command: { inputSchema?: { properties?: Record<string, unknown> } }
    }
    expect(schemaData.command.inputSchema?.properties?.['sandbox-domain']).toBeDefined()

    const root = makeTempDir('aisaas-v0332-sbx-')
    const dryDir = join(root, 'dry-app')
    const dryRes = await runCli(
      [
        'project',
        'init',
        'StoreVet',
        '--template',
        'tool-first',
        '--domain',
        'storevet.com',
        '--sandbox-domain',
        'https://storevet-sandbox.example-account.workers.dev/',
        '--dir',
        dryDir,
        '--dry-run',
        '--json',
      ],
      { cwd: root },
    )
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dryRes.stdout).data as { domain: string; sandbox_domain: string }
    expect(dryData.domain).toBe('storevet.com')
    expect(dryData.sandbox_domain).toBe('storevet-sandbox.example-account.workers.dev')

    const appDir = join(root, 'storevet')
    const initRes = await runCli(
      [
        'project',
        'init',
        'StoreVet',
        '--template',
        'tool-first',
        '--domain',
        'storevet.com',
        '--sandbox-domain',
        'storevet-sandbox.example-account.workers.dev',
        '--dir',
        appDir,
        '--json',
      ],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    const initData = JSON.parse(initRes.stdout).data as { domain: string; sandbox_domain: string }
    expect(initData.domain).toBe('storevet.com')
    expect(initData.sandbox_domain).toBe('storevet-sandbox.example-account.workers.dev')

    const cfg = readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')
    expect(cfg).toContain("production: 'https://storevet.com'")
    expect(cfg).toContain("sandbox: 'https://storevet-sandbox.example-account.workers.dev'")
    expect(cfg).not.toContain('https://sandbox.storevet.com')
  })

  it('defaults project assets optimize --og-out to public/og-image.png (+ public/og-image.webp)', async () => {
    const projectDir = makeTempDir('aisaas-v0332-og-')
    const srcDir = join(projectDir, 'assets-src')
    mkdirSync(srcDir, { recursive: true })
    const ogJpg = join(srcDir, 'og-raw.jpg')
    await sharp({
      create: { width: 1600, height: 900, channels: 3, background: { r: 9, g: 9, b: 11 } },
    })
      .jpeg({ quality: 90 })
      .toFile(ogJpg)

    const res = await runCli(
      [
        'project',
        'assets',
        'optimize',
        '--dir',
        projectDir,
        '--og',
        ogJpg,
        '--no-webp',
        '--no-favicons',
        '--json',
      ],
      { cwd: projectDir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as { og: { output: string } }
    expect(data.og.output).toBe('public/og-image.png')
    expect(existsSync(join(projectDir, 'public', 'og-image.png'))).toBe(true)
    expect(existsSync(join(projectDir, 'public', 'og.png'))).toBe(false)
  })

  it('documents AGY image-generator artifact-dir .jpg copy + project assets optimize workflow in aisaaskit-ui-craft', () => {
    const refDoc = readFileSync(
      resolve(REPO_ROOT, 'skills/aisaaskit-ui-craft/references/layout-archetypes-and-anti-slop.md'),
      'utf8',
    )
    expect(refDoc).not.toContain('Save to `<repo>/assets-src/')
    expect(refDoc).not.toContain('Save to `/tmp/brand-emblem.png`')
    expect(refDoc).toContain('artifact directory')
    expect(refDoc).toContain('aisaaskit project assets optimize')
  })
})
