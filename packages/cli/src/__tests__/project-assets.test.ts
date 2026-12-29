import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aisaaskit-assets-'))
  tempDirs.push(dir)
  return dir
}

async function createSamplePng(
  filePath: string,
  width: number,
  height: number,
  color = { r: 34, g: 112, b: 220, alpha: 1 },
): Promise<void> {
  mkdirSync(join(filePath, '..'), { recursive: true })
  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: color,
    },
  })
    .png()
    .toFile(filePath)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('project assets optimize (built-in sharp)', () => {
  it('auto-discovers public/images, converts WebP with max-width cap, generates 1200x630 OG & favicons', async () => {
    const projectDir = makeTempProject()
    const imagesDir = join(projectDir, 'public', 'images')
    await createSamplePng(join(imagesDir, 'hero-workbench.png'), 2000, 1200)
    await createSamplePng(join(imagesDir, 'og-site.png'), 1600, 900, { r: 16, g: 185, b: 129, alpha: 1 })
    await createSamplePng(join(imagesDir, 'brand-icon.png'), 512, 512, { r: 245, g: 158, b: 11, alpha: 1 })

    const res = await runCli(['project', 'assets', 'optimize', '--dir', projectDir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)

    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    expect(env.command_id).toBe('project.assets.optimize')

    const data = env.data as {
      sharp_version: string
      dry_run: boolean
      webp: Array<{ source: string; output: string; width: number; height: number; output_bytes: number }>
      og: { output: string; webp_output: string; width: number; height: number; bytes: number; webp_bytes: number }
      favicons: Array<{ size: number; filename: string; output: string; bytes: number }>
      summary: { webp_count: number; og_generated: boolean; favicon_count: number }
    }

    expect(data.dry_run).toBe(false)
    expect(data.sharp_version).toMatch(/^\d+\.\d+/)
    expect(data.summary.webp_count).toBe(3)
    expect(data.summary.og_generated).toBe(true)
    expect(data.summary.favicon_count).toBe(3)

    // Verify WebP resizing capped hero at 1600px without enlarging smaller images
    const heroWebp = join(imagesDir, 'hero-workbench.webp')
    expect(existsSync(heroWebp)).toBe(true)
    const heroMeta = await sharp(heroWebp).metadata()
    expect(heroMeta.format).toBe('webp')
    expect(heroMeta.width).toBe(1600)
    expect(heroMeta.height).toBe(960)

    const iconWebp = join(imagesDir, 'brand-icon.webp')
    const iconMeta = await sharp(iconWebp).metadata()
    expect(iconMeta.width).toBe(512)
    expect(iconMeta.height).toBe(512)

    // Verify 1200x630 OG PNG and sibling WebP default to public/og-image.{png,webp}
    const ogPng = join(projectDir, 'public', 'og-image.png')
    const ogWebp = join(projectDir, 'public', 'og-image.webp')
    expect(data.og.output).toBe('public/og-image.png')
    expect(data.og.webp_output).toBe('public/og-image.webp')
    expect(existsSync(ogPng)).toBe(true)
    expect(existsSync(ogWebp)).toBe(true)
    const ogPngMeta = await sharp(ogPng).metadata()
    expect(ogPngMeta.format).toBe('png')
    expect(ogPngMeta.width).toBe(1200)
    expect(ogPngMeta.height).toBe(630)
    const ogWebpMeta = await sharp(ogWebp).metadata()
    expect(ogWebpMeta.format).toBe('webp')
    expect(ogWebpMeta.width).toBe(1200)
    expect(ogWebpMeta.height).toBe(630)

    // Verify PNG favicons
    const f16 = await sharp(join(projectDir, 'public', 'favicon-16x16.png')).metadata()
    const f32 = await sharp(join(projectDir, 'public', 'favicon-32x32.png')).metadata()
    const f180 = await sharp(join(projectDir, 'public', 'apple-touch-icon.png')).metadata()
    expect([f16.width, f16.height]).toEqual([16, 16])
    expect([f32.width, f32.height]).toEqual([32, 32])
    expect([f180.width, f180.height]).toEqual([180, 180])
  })

  it('supports explicit --og (in-place overwrite), SVG --favicon, custom sizes, --max-width, and --remove-source', async () => {
    const projectDir = makeTempProject()
    const imagesDir = join(projectDir, 'public', 'images')
    const heroPath = join(imagesDir, 'hero.png')
    const ogPath = join(projectDir, 'public', 'og.png')
    const svgIconPath = join(projectDir, 'public', 'favicon.svg')

    await createSamplePng(heroPath, 1400, 700)
    await createSamplePng(ogPath, 1500, 1000)
    writeFileSync(
      svgIconPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#0f172a"/><circle cx="32" cy="32" r="16" fill="#38bdf8"/></svg>',
    )

    const res = await runCli([
      'project',
      'assets',
      'optimize',
      '--dir',
      projectDir,
      '--og',
      ogPath,
      '--og-out',
      ogPath,
      '--favicon',
      svgIconPath,
      '--favicon-sizes',
      '16,32,180,192',
      '--max-width',
      '800',
      '--quality',
      '75',
      '--remove-source',
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout)
    expect(parsed.ok).toBe(true)

    // hero.png removed after WebP conversion; og.png safely resized in-place to 1200x630
    expect(existsSync(heroPath)).toBe(false)
    expect(existsSync(join(imagesDir, 'hero.webp'))).toBe(true)
    const heroMeta = await sharp(join(imagesDir, 'hero.webp')).metadata()
    expect(heroMeta.width).toBe(800)

    const ogMeta = await sharp(ogPath).metadata()
    expect(ogMeta.width).toBe(1200)
    expect(ogMeta.height).toBe(630)

    // 4 favicons including 192x192 from SVG source
    const f192 = await sharp(join(projectDir, 'public', 'favicon-192x192.png')).metadata()
    expect([f192.width, f192.height]).toEqual([192, 192])
  })

  it('supports --dry-run without writing any files', async () => {
    const projectDir = makeTempProject()
    const imagesDir = join(projectDir, 'public', 'images')
    await createSamplePng(join(imagesDir, 'og-preview.png'), 1400, 800)
    await createSamplePng(join(imagesDir, 'brand-mark.png'), 256, 256)

    const res = await runCli([
      'project',
      'assets',
      'optimize',
      '--dir',
      projectDir,
      '--dry-run',
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data
    expect(data.dry_run).toBe(true)
    expect(data.summary.webp_count).toBe(2)
    expect(data.summary.og_generated).toBe(true)
    expect(data.summary.favicon_count).toBe(3)

    expect(existsSync(join(imagesDir, 'og-preview.webp'))).toBe(false)
    expect(existsSync(join(projectDir, 'public', 'og-image.png'))).toBe(false)
    expect(existsSync(join(projectDir, 'public', 'favicon-32x32.png'))).toBe(false)
  })

  it('honors --no-webp, --no-og, and --no-favicons flags', async () => {
    const projectDir = makeTempProject()
    const imagesDir = join(projectDir, 'public', 'images')
    await createSamplePng(join(imagesDir, 'og-card.png'), 1400, 800)
    await createSamplePng(join(imagesDir, 'brand-icon.png'), 256, 256)

    const res = await runCli([
      'project',
      'assets',
      'optimize',
      '--dir',
      projectDir,
      '--no-webp',
      '--no-favicons',
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data
    expect(data.summary.webp_count).toBe(0)
    expect(data.summary.og_generated).toBe(true)
    expect(data.summary.favicon_count).toBe(0)
    expect(existsSync(join(projectDir, 'public', 'og-image.png'))).toBe(true)
    expect(existsSync(join(projectDir, 'public', 'og-image.webp'))).toBe(false)
    expect(existsSync(join(projectDir, 'public', 'favicon-32x32.png'))).toBe(false)
  })

  it('returns INVALID_ARGS when no assets exist or numeric flags are out of range', async () => {
    const emptyProject = makeTempProject()

    const missing = await runCli(['project', 'assets', 'optimize', '--dir', emptyProject, '--json'])
    expect(missing.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missing.stdout).error.code).toBe('ASSETS_INPUT_NOT_FOUND')

    const badQuality = await runCli([
      'project',
      'assets',
      'optimize',
      '--dir',
      emptyProject,
      '--quality',
      '150',
      '--json',
    ])
    expect(badQuality.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    const badSizes = await runCli([
      'project',
      'assets',
      'optimize',
      '--dir',
      emptyProject,
      '--favicon-sizes',
      '4,abc',
      '--json',
    ])
    expect(badSizes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
  })

  it('is discoverable via progressive schema commands', async () => {
    const l3 = await runCli(['schema', 'project assets', '--json'])
    expect(l3.exitCode).toBe(EXIT_CODES.OK)
    const d3 = JSON.parse(l3.stdout).data as { commands: Array<{ id: string }> }
    expect(d3.commands.map((c) => c.id)).toEqual(['project.assets.optimize'])

    const l4 = await runCli(['schema', 'project assets optimize', '--compact', '--json'])
    expect(l4.exitCode).toBe(EXIT_CODES.OK)
    const d4 = JSON.parse(l4.stdout).data as { command: { id: string; path: string[] } }
    expect(d4.command.id).toBe('project.assets.optimize')
    expect(d4.command.path).toEqual(['project', 'assets', 'optimize'])
  })
})
