import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { EXIT_CODES, type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import { resolveTargetContext } from '../../core/app-links.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import { CommandRegistry } from '../../core/registry.js'

const RASTER_EXT_RE = /\.(?:png|jpe?g|tiff?|avif)$/i
const GENERATED_FAVICON_RE = /^(?:favicon-\d+x\d+\.png|apple-touch-icon\.png)$/i
const AUTO_OG_RE = /^og(?:[-_][a-z0-9-]+)?\.(?:png|jpe?g|webp)$/i
const AUTO_FAVICON_RE =
  /^(?:brand[-_]?icon|brand[-_]?mark|logo[-_]?icon|app[-_]?icon|icon)\.(?:png|jpe?g|webp|svg)$/i

const DEFAULT_QUALITY = 82
const DEFAULT_MAX_WIDTH = 1600
const DEFAULT_OG_WIDTH = 1200
const DEFAULT_OG_HEIGHT = 630
const DEFAULT_FAVICON_SIZES = [16, 32, 180] as const

export interface WebpAssetResult {
  source: string
  output: string
  source_bytes: number
  output_bytes: number | null
  saved_bytes: number | null
  saved_pct: number | null
  width: number | null
  height: number | null
  removed_source: boolean
}

export interface OgAssetResult {
  source: string
  output: string
  webp_output: string | null
  width: number
  height: number
  bytes: number | null
  webp_bytes: number | null
}

export interface FaviconAssetResult {
  size: number
  filename: string
  output: string
  bytes: number | null
}

export interface FaviconSvgSyncResult {
  source: string
  output: string
  bytes: number | null
}

const PROJECT_ASSETS_OPTIMIZE_SPEC: CommandSpec = {
  id: 'project.assets.optimize',
  path: ['project', 'assets', 'optimize'],
  summary:
    'Optimize project visual assets in zero-setup mode using bundled sharp: batch-convert raster images to WebP, generate a 1200x630 OG PNG (+ WebP), and render crisp PNG favicons (16x16, 32x32, 180x180 apple-touch-icon)',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)',
      },
      dir: {
        type: 'string',
        description: 'Project root directory (defaults to cwd)',
      },
      input: {
        type: 'string',
        description:
          'Source image file or directory for WebP conversion and auto-detection (defaults to <project>/public/images)',
      },
      out: {
        type: 'string',
        description:
          'Output directory for WebP files (defaults to --input directory, or <public-dir>/images for single-file input)',
      },
      'public-dir': {
        type: 'string',
        description: 'Public root directory for favicons and default OG output (defaults to <project>/public)',
      },
      og: {
        type: 'string',
        description: 'Explicit source image for 1200x630 OG PNG generation (auto-detects og*.png/jpg in --input if omitted)',
      },
      'og-out': {
        type: 'string',
        description: 'Output path for the 1200x630 OG PNG (defaults to <public-dir>/og-image.png)',
      },
      'og-width': {
        type: 'string',
        default: '1200',
        description: 'OG image width in pixels (default: 1200)',
      },
      'og-height': {
        type: 'string',
        default: '630',
        description: 'OG image height in pixels (default: 630)',
      },
      favicon: {
        type: 'string',
        description:
          'Explicit source image (PNG/SVG/WebP/JPG) for favicon generation (auto-detects brand-icon/brand-mark/icon in --input if omitted)',
      },
      'favicon-sizes': {
        type: 'string',
        default: '16,32,180',
        description: 'Comma-separated square favicon sizes in pixels (default: 16,32,180; 180 writes apple-touch-icon.png)',
      },
      quality: {
        type: 'string',
        default: '82',
        description: 'WebP encoding quality from 1 to 100 (default: 82)',
      },
      'max-width': {
        type: 'string',
        default: '1600',
        description: 'Maximum width in pixels for WebP resize without enlargement; 0 disables resizing (default: 1600)',
      },
      'no-webp': {
        type: 'boolean',
        default: false,
        description: 'Skip batch WebP conversion',
      },
      'no-og': {
        type: 'boolean',
        default: false,
        description: 'Skip 1200x630 OG PNG generation',
      },
      'no-favicons': {
        type: 'boolean',
        default: false,
        description: 'Skip PNG favicon generation',
      },
      'remove-source': {
        type: 'boolean',
        default: false,
        description: 'Delete original PNG/JPG source files after writing their WebP counterparts (default: false)',
      },
      'dry-run': {
        type: 'boolean',
        default: false,
        description: 'Preview planned WebP, OG, and favicon outputs without writing files',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_dir: { type: 'string' },
      public_dir: { type: 'string' },
      input_path: { type: ['string', 'null'] },
      output_dir: { type: 'string' },
      dry_run: { type: 'boolean' },
      sharp_version: { type: 'string' },
      webp: { type: 'array' },
      og: { type: ['object', 'null'] },
      favicons: { type: 'array' },
      favicon_svg: { type: ['object', 'null'] },
      cleaned_placeholders: { type: 'array' },
      updated_html_files: { type: 'array' },
      summary: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'none',
  risk: 'low',
  permissions: ['fs.read', 'fs.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Converting generated PNG/JPG visual assets to WebP with optional width capping before sandbox or production release',
    'Generating a 1200x630 OG PNG (+ sibling WebP) and crisp PNG favicons (16x16, 32x32, 180x180 apple-touch-icon) without installing sharp per repo',
  ],
  avoidWhen: [
    'Generating new images from text prompts (use an image generator first, then run project assets optimize)',
  ],
  examples: [
    'aisaaskit project assets optimize --project my-app --json',
    'aisaaskit project assets optimize --dir ./my-app --og public/images/hero.png --favicon public/images/brand-icon.png --json',
    'aisaaskit project assets optimize --dir ./my-app --quality 80 --max-width 1440 --dry-run --json',
  ],
}

function parseIntFlag(
  raw: string | undefined,
  flagName: string,
  fallback: number,
  bounds: { min: number; max: number },
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw.trim())
  if (!Number.isInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    throw new CliExecutionError({
      code: 'INVALID_ARGS',
      category: 'args',
      reason: `Invalid --${flagName} "${raw}". Expected an integer between ${bounds.min} and ${bounds.max}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  return parsed
}

function parseFaviconSizes(raw: string | undefined): number[] {
  if (!raw || raw.trim() === '') return [...DEFAULT_FAVICON_SIZES]
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return [...DEFAULT_FAVICON_SIZES]
  const sizes: number[] = []
  const seen = new Set<number>()
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 8 || n > 1024) {
      throw new CliExecutionError({
        code: 'INVALID_ARGS',
        category: 'args',
        reason: `Invalid size "${part}" in --favicon-sizes. Expected comma-separated integers between 8 and 1024.`,
        exitCode: EXIT_CODES.INVALID_ARGS,
      })
    }
    if (!seen.has(n)) {
      seen.add(n)
      sizes.push(n)
    }
  }
  return sizes
}

function resolveInputPath(raw: string, cwd: string, projectDir: string): string {
  if (isAbsolute(raw)) return raw
  const fromCwd = resolve(cwd, raw)
  if (existsSync(fromCwd)) return fromCwd
  return resolve(projectDir, raw)
}

function resolveOutputPath(
  raw: string,
  cwd: string,
  projectDir: string,
  preferProjectDir: boolean,
): string {
  if (isAbsolute(raw)) return raw
  return preferProjectDir ? resolve(projectDir, raw) : resolve(cwd, raw)
}

function toDisplayPath(projectDir: string, absPath: string): string {
  const rel = relative(projectDir, absPath).split('\\').join('/')
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel
  return absPath
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return resolve(filePath)
  }
}

function isPathWithinDir(targetPath: string, dirPath: string): boolean {
  const rel = relative(resolve(dirPath), resolve(targetPath))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isScaffoldOgImageSvg(filePath: string): boolean {
  try {
    const st = statSync(filePath)
    if (st.size > 2048) return false
    const content = readFileSync(filePath, 'utf8').trim()
    if (!content) return true
    if (!/^<svg\b/i.test(content)) return false
    // Branded 1200x630 scaffold SVG emitted by `project init` (app.ts)
    if (
      /width="1200"\s+height="630"\s+viewBox="0 0 1200 630"/i.test(content) &&
      /fill="#0f172a"/i.test(content) &&
      /fill="#1e293b"/i.test(content)
    ) {
      return true
    }
    const hasComplexVectorArt =
      /<(?:path|polygon|polyline|circle|ellipse|image|linearGradient|radialGradient|filter|mask|clipPath|defs|symbol|use)\b/i.test(
        content,
      )
    if (hasComplexVectorArt) return false
    return /\b(?:placeholder|replace\s+before\s+launch|scaffold)\b/i.test(content)
  } catch {
    return false
  }
}

function faviconFilenameForSize(size: number): string {
  return size === 180 ? 'apple-touch-icon.png' : `favicon-${size}x${size}.png`
}

function pickPreferredCandidate(files: string[], re: RegExp): string | null {
  const matches = files.filter((f) => re.test(basename(f)))
  if (matches.length === 0) return null
  const rank = (filePath: string): number => {
    const ext = extname(filePath).toLowerCase()
    if (ext === '.png') return 0
    if (ext === '.svg') return 1
    if (ext === '.jpg' || ext === '.jpeg') return 2
    return 3
  }
  matches.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return matches[0]
}

export type SharpFn = (typeof import('sharp'))['default']

export async function loadSharpModule(
  importer: () => Promise<{ default?: SharpFn }> = () => import('sharp'),
): Promise<SharpFn> {
  try {
    const sharpMod = await importer()
    if (!sharpMod || typeof sharpMod.default !== 'function') {
      throw new Error('sharp default export is unavailable')
    }
    return sharpMod.default
  } catch (err) {
    throw new CliExecutionError({
      code: 'CAPABILITY_UNAVAILABLE',
      category: 'capability',
      reason: `Optional image processing dependency "sharp" is not installed or failed to load (${err instanceof Error ? err.message : String(err)}).`,
      exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
      hint: 'Install sharp (`npm install sharp` or `pnpm add -D sharp`) to use `aisaaskit project assets optimize`.',
    })
  }
}

export function registerProjectAssetsCommands(registry: CommandRegistry): void {
  registry.register(
    PROJECT_ASSETS_OPTIMIZE_SPEC,
    async (ctx) => {
      const target = resolveTargetContext({ cwd: ctx.cwd, flags: ctx.flags })
      const projectDir = resolve(target.projectDir)
      const preferProjectDir =
        target.appExplicitOrMatched && resolve(ctx.cwd) !== projectDir

      const quality = parseIntFlag(getStringFlag(ctx.flags, 'quality'), 'quality', DEFAULT_QUALITY, {
        min: 1,
        max: 100,
      })
      const maxWidth = parseIntFlag(
        getStringFlag(ctx.flags, 'max-width'),
        'max-width',
        DEFAULT_MAX_WIDTH,
        { min: 0, max: 16384 },
      )
      const ogWidth = parseIntFlag(
        getStringFlag(ctx.flags, 'og-width'),
        'og-width',
        DEFAULT_OG_WIDTH,
        { min: 64, max: 4096 },
      )
      const ogHeight = parseIntFlag(
        getStringFlag(ctx.flags, 'og-height'),
        'og-height',
        DEFAULT_OG_HEIGHT,
        { min: 64, max: 4096 },
      )
      const faviconSizes = parseFaviconSizes(getStringFlag(ctx.flags, 'favicon-sizes'))

      const skipWebp = getBooleanFlag(ctx.flags, 'no-webp')
      const skipOg = getBooleanFlag(ctx.flags, 'no-og')
      const skipFavicons = getBooleanFlag(ctx.flags, 'no-favicons')
      const removeSource = getBooleanFlag(ctx.flags, 'remove-source')
      const dryRun = getBooleanFlag(ctx.flags, 'dry-run')

      const rawPublicDir = getStringFlag(ctx.flags, 'public-dir')
      const publicDir = rawPublicDir
        ? resolveOutputPath(rawPublicDir, ctx.cwd, projectDir, preferProjectDir)
        : resolve(projectDir, 'public')

      const rawInput = getStringFlag(ctx.flags, 'input')
      const rawOut = getStringFlag(ctx.flags, 'out')
      const rawOg = getStringFlag(ctx.flags, 'og')
      const rawOgOut = getStringFlag(ctx.flags, 'og-out')
      const rawFavicon = getStringFlag(ctx.flags, 'favicon')

      let inputPath: string | null = null
      let inputIsDir = false
      let discoveredDirFiles: string[] = []

      if (rawInput) {
        inputPath = resolveInputPath(rawInput, ctx.cwd, projectDir)
        if (!existsSync(inputPath)) {
          throw new CliExecutionError({
            code: 'ASSETS_INPUT_NOT_FOUND',
            category: 'args',
            reason: `Asset input path does not exist: ${inputPath}`,
            exitCode: EXIT_CODES.INVALID_ARGS,
            hint: 'Pass an existing image file or directory via --input, or provide --og / --favicon explicitly.',
          })
        }
        inputIsDir = statSync(inputPath).isDirectory()
      } else {
        const defaultImagesDir = resolve(publicDir, 'images')
        if (existsSync(defaultImagesDir) && statSync(defaultImagesDir).isDirectory()) {
          inputPath = defaultImagesDir
          inputIsDir = true
        }
      }

      if (inputPath && inputIsDir) {
        discoveredDirFiles = readdirSync(inputPath)
          .sort()
          .map((entry) => join(inputPath!, entry))
          .filter((full) => {
            try {
              return statSync(full).isFile()
            } catch {
              return false
            }
          })
      }

      const ogSource = skipOg
        ? null
        : rawOg
          ? resolveInputPath(rawOg, ctx.cwd, projectDir)
          : pickPreferredCandidate(discoveredDirFiles, AUTO_OG_RE)

      if (rawOg && ogSource && !existsSync(ogSource)) {
        throw new CliExecutionError({
          code: 'ASSETS_INPUT_NOT_FOUND',
          category: 'args',
          reason: `OG source image does not exist: ${ogSource}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const faviconSource = skipFavicons
        ? null
        : rawFavicon
          ? resolveInputPath(rawFavicon, ctx.cwd, projectDir)
          : pickPreferredCandidate(discoveredDirFiles, AUTO_FAVICON_RE)

      if (rawFavicon && faviconSource && !existsSync(faviconSource)) {
        throw new CliExecutionError({
          code: 'ASSETS_INPUT_NOT_FOUND',
          category: 'args',
          reason: `Favicon source image does not exist: ${faviconSource}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
        })
      }

      const webpCandidates: string[] = []
      if (!skipWebp && inputPath) {
        if (inputIsDir) {
          for (const file of discoveredDirFiles) {
            const name = basename(file)
            if (RASTER_EXT_RE.test(name) && !GENERATED_FAVICON_RE.test(name)) {
              webpCandidates.push(file)
            }
          }
        } else {
          const name = basename(inputPath)
          if (RASTER_EXT_RE.test(name)) {
            webpCandidates.push(inputPath)
          }
        }
      }

      if (webpCandidates.length === 0 && !ogSource && !faviconSource) {
        throw new CliExecutionError({
          code: 'ASSETS_INPUT_NOT_FOUND',
          category: 'args',
          reason: inputPath
            ? `No optimizable raster images found in ${inputPath} (and no --og or --favicon source matched).`
            : `Default assets directory ${resolve(publicDir, 'images')} does not exist and neither --input, --og, nor --favicon was provided.`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          hint: 'Place PNG/JPG images in public/images/ or pass --input <path>, --og <path>, or --favicon <path>.',
        })
      }

      const outputDir = rawOut
        ? resolveOutputPath(rawOut, ctx.cwd, projectDir, preferProjectDir)
        : inputPath && inputIsDir
          ? inputPath
          : resolve(publicDir, 'images')

      const ogOutputPath = ogSource
        ? rawOgOut
          ? resolveOutputPath(rawOgOut, ctx.cwd, projectDir, preferProjectDir)
          : resolve(publicDir, 'og-image.png')
        : null

      // Lazy-load optional sharp so non-asset CLI commands incur zero startup overhead and degrade gracefully when absent.
      const sharp = await loadSharpModule()
      const sharpVersion = sharp.versions?.sharp ?? 'unknown'

      const protectedPaths = new Set<string>()
      if (ogOutputPath) protectedPaths.add(resolve(ogOutputPath))
      for (const size of faviconSizes) {
        protectedPaths.add(resolve(publicDir, faviconFilenameForSize(size)))
      }

      // 1. Batch WebP optimization
      const webpResults: WebpAssetResult[] = []
      let totalSourceBytes = 0
      let totalOutputBytes = 0

      for (const srcPath of webpCandidates) {
        const srcStat = statSync(srcPath)
        const stem = basename(srcPath, extname(srcPath))
        const outPath = resolve(outputDir, `${stem}.webp`)
        const meta = await sharp(srcPath).metadata()

        const origWidth: number | null = meta.width ?? null
        const origHeight: number | null = meta.height ?? null
        let targetWidth: number | null = origWidth
        let targetHeight: number | null = origHeight
        if (maxWidth > 0 && origWidth && origWidth > maxWidth) {
          targetWidth = maxWidth
          targetHeight = origHeight ? Math.round((origHeight * maxWidth) / origWidth) : null
        }

        totalSourceBytes += srcStat.size

        if (dryRun) {
          webpResults.push({
            source: toDisplayPath(projectDir, srcPath),
            output: toDisplayPath(projectDir, outPath),
            source_bytes: srcStat.size,
            output_bytes: null,
            saved_bytes: null,
            saved_pct: null,
            width: targetWidth,
            height: targetHeight,
            removed_source: false,
          })
          continue
        }

        let pipeline = sharp(srcPath).rotate()
        if (maxWidth > 0 && origWidth && origWidth > maxWidth) {
          pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true })
        }
        const { data, info } = await pipeline
          .webp({ quality, effort: 4 })
          .toBuffer({ resolveWithObject: true })

        mkdirSync(dirname(outPath), { recursive: true })
        writeFileSync(outPath, data)

        totalOutputBytes += info.size
        const savedBytes = srcStat.size - info.size
        const savedPct =
          srcStat.size > 0 ? Math.round((savedBytes / srcStat.size) * 1000) / 10 : 0

        let removed = false
        if (
          removeSource &&
          resolve(srcPath) !== resolve(outPath) &&
          !protectedPaths.has(resolve(srcPath)) &&
          (!ogSource || resolve(srcPath) !== resolve(ogSource)) &&
          (!faviconSource || resolve(srcPath) !== resolve(faviconSource))
        ) {
          unlinkSync(srcPath)
          removed = true
        }

        webpResults.push({
          source: toDisplayPath(projectDir, srcPath),
          output: toDisplayPath(projectDir, outPath),
          source_bytes: srcStat.size,
          output_bytes: info.size,
          saved_bytes: savedBytes,
          saved_pct: savedPct,
          width: info.width,
          height: info.height,
          removed_source: removed,
        })
      }

      // 2. 1200x630 OG PNG (+ optional sibling WebP)
      let ogResult: OgAssetResult | null = null
      if (ogSource && ogOutputPath) {
        const ogWebpOut = skipWebp
          ? null
          : resolve(dirname(ogOutputPath), `${basename(ogOutputPath, extname(ogOutputPath))}.webp`)

        if (dryRun) {
          ogResult = {
            source: toDisplayPath(projectDir, ogSource),
            output: toDisplayPath(projectDir, ogOutputPath),
            webp_output: ogWebpOut ? toDisplayPath(projectDir, ogWebpOut) : null,
            width: ogWidth,
            height: ogHeight,
            bytes: null,
            webp_bytes: null,
          }
        } else {
          const baseOg = sharp(ogSource)
            .rotate()
            .resize({ width: ogWidth, height: ogHeight, fit: 'cover', position: 'centre' })
          const pngBuf = await baseOg.clone().png({ compressionLevel: 9 }).toBuffer()
          mkdirSync(dirname(ogOutputPath), { recursive: true })
          writeFileSync(ogOutputPath, pngBuf)

          let webpBytes: number | null = null
          if (ogWebpOut) {
            const webpBuf = await baseOg.clone().webp({ quality, effort: 4 }).toBuffer()
            writeFileSync(ogWebpOut, webpBuf)
            webpBytes = webpBuf.length
          }

          ogResult = {
            source: toDisplayPath(projectDir, ogSource),
            output: toDisplayPath(projectDir, ogOutputPath),
            webp_output: ogWebpOut ? toDisplayPath(projectDir, ogWebpOut) : null,
            width: ogWidth,
            height: ogHeight,
            bytes: pngBuf.length,
            webp_bytes: webpBytes,
          }
        }
      }

      // 3. PNG Favicons (16x16, 32x32, 180x180 apple-touch-icon, or custom sizes) + SVG favicon sync
      const notices: string[] = []
      const faviconResults: FaviconAssetResult[] = []
      let faviconSvgResult: FaviconSvgSyncResult | null = null
      if (faviconSource) {
        const isSvg = extname(faviconSource).toLowerCase() === '.svg'
        for (const size of faviconSizes) {
          const filename = faviconFilenameForSize(size)
          const outPath = resolve(publicDir, filename)
          if (dryRun) {
            faviconResults.push({
              size,
              filename,
              output: toDisplayPath(projectDir, outPath),
              bytes: null,
            })
            continue
          }

          const inputOpts = isSvg ? { density: 300 } : undefined
          const buf = await sharp(faviconSource, inputOpts)
            .resize({
              width: size,
              height: size,
              fit: 'contain',
              background: { r: 0, g: 0, b: 0, alpha: 0 },
            })
            .png({ compressionLevel: 9 })
            .toBuffer()

          mkdirSync(dirname(outPath), { recursive: true })
          writeFileSync(outPath, buf)

          faviconResults.push({
            size,
            filename,
            output: toDisplayPath(projectDir, outPath),
            bytes: buf.length,
          })
        }

        if (isSvg) {
          const destSvgPath = resolve(publicDir, 'favicon.svg')
          const sameSvgTarget =
            resolve(faviconSource) === destSvgPath ||
            (existsSync(destSvgPath) && safeRealpath(faviconSource) === safeRealpath(destSvgPath))
          if (!sameSvgTarget) {
            let syncedBytes: number | null = null
            if (!dryRun) {
              mkdirSync(dirname(destSvgPath), { recursive: true })
              copyFileSync(faviconSource, destSvgPath)
              syncedBytes = statSync(destSvgPath).size
            }
            faviconSvgResult = {
              source: toDisplayPath(projectDir, faviconSource),
              output: toDisplayPath(projectDir, destSvgPath),
              bytes: syncedBytes,
            }
          }
        } else {
          const htmlCandidates = Array.from(
            new Set([resolve(projectDir, 'index.html'), resolve(projectDir, 'web', 'index.html')]),
          )
          for (const htmlPath of htmlCandidates) {
            if (!existsSync(htmlPath)) continue
            try {
              const html = readFileSync(htmlPath, 'utf8')
              const refsSvgFavicon =
                /<link\b[^>]*rel=["'][^"']*icon[^"']*["'][^>]*href=["'][^"']*\/favicon\.svg(?:[?#][^"']*)?["'][^>]*>/i.test(
                  html,
                ) ||
                /<link\b[^>]*href=["'][^"']*\/favicon\.svg(?:[?#][^"']*)?["'][^>]*rel=["'][^"']*icon[^"']*["'][^>]*>/i.test(
                  html,
                )
              const refsPngFavicon =
                /\/(?:favicon-\d+x\d+\.png|apple-touch-icon\.png)\b/i.test(html)
              if (refsSvgFavicon && !refsPngFavicon) {
                notices.push(
                  `${toDisplayPath(projectDir, htmlPath)} only references /favicon.svg, while --favicon used a raster image (${basename(faviconSource)}). Update <link rel="icon"> to point to /favicon-32x32.png (and /apple-touch-icon.png) or pass an .svg --favicon so public/favicon.svg is updated.`,
                )
              }
            } catch {
              // ignore unreadable HTML file
            }
          }
        }
      }

      // 4. Clean up legacy scaffold placeholders (preview-placeholder.svg & scaffold og-image.svg) once a real OG asset is generated inside the project's public dir
      const cleanedPlaceholders: string[] = []
      const updatedHtmlFiles: string[] = []
      if (ogResult && ogOutputPath) {
        const projectPublicDirs = Array.from(
          new Set([
            resolve(publicDir),
            resolve(projectDir, 'public'),
            resolve(projectDir, 'web', 'public'),
          ]),
        )
        const matchingPublicDir = projectPublicDirs.find((dirPath) =>
          isPathWithinDir(ogOutputPath, dirPath),
        )
        const resolvedOgSourceReal = ogSource ? safeRealpath(ogSource) : null
        const seen = new Set<string>()

        if (matchingPublicDir) {
          const previewPlaceholderCandidates = [
            resolve(dirname(ogOutputPath), 'preview-placeholder.svg'),
            ...projectPublicDirs.map((dirPath) => resolve(dirPath, 'preview-placeholder.svg')),
          ]
          for (const candidate of previewPlaceholderCandidates) {
            const resolvedCandidate = resolve(candidate)
            if (seen.has(resolvedCandidate)) continue
            seen.add(resolvedCandidate)
            if (resolvedOgSourceReal && safeRealpath(resolvedCandidate) === resolvedOgSourceReal) {
              continue
            }
            if (existsSync(resolvedCandidate)) {
              if (!dryRun) {
                unlinkSync(resolvedCandidate)
              }
              cleanedPlaceholders.push(toDisplayPath(projectDir, resolvedCandidate))
            }
          }

          let removedOgImageSvg = false
          if (basename(ogOutputPath).toLowerCase() === 'og-image.png') {
            const ogSvgCandidate = join(dirname(ogOutputPath), 'og-image.svg')
            const resolvedOgSvg = resolve(ogSvgCandidate)
            if (
              !seen.has(resolvedOgSvg) &&
              (!resolvedOgSourceReal || safeRealpath(resolvedOgSvg) !== resolvedOgSourceReal) &&
              existsSync(resolvedOgSvg) &&
              isScaffoldOgImageSvg(resolvedOgSvg)
            ) {
              seen.add(resolvedOgSvg)
              if (!dryRun) {
                unlinkSync(resolvedOgSvg)
                removedOgImageSvg = true
              }
              cleanedPlaceholders.push(toDisplayPath(projectDir, resolvedOgSvg))
            }
          }

          if (!dryRun && removedOgImageSvg) {
            const relFromPublic = relative(matchingPublicDir, dirname(ogOutputPath))
              .split('\\')
              .join('/')
            const urlPrefix =
              relFromPublic && !relFromPublic.startsWith('..') && !isAbsolute(relFromPublic)
                ? `/${relFromPublic.replace(/^\/+|\/+$/g, '')}`
                : ''
            const oldOgUrlPath = `${urlPrefix}/og-image.svg`
            const newOgUrlPath = `${urlPrefix}/og-image.png`
            const ogRefRe = new RegExp(
              `${escapeRegExp(oldOgUrlPath)}(?=(?:[?#"'&\\s>]|$))`,
              'gi',
            )
            const htmlCandidates = Array.from(
              new Set([resolve(projectDir, 'index.html'), resolve(projectDir, 'web', 'index.html')]),
            )
            for (const htmlPath of htmlCandidates) {
              if (!existsSync(htmlPath)) continue
              const originalHtml = readFileSync(htmlPath, 'utf8')
              const nextHtml = originalHtml.replace(ogRefRe, newOgUrlPath)
              if (nextHtml !== originalHtml) {
                writeFileSync(htmlPath, nextHtml, 'utf8')
                updatedHtmlFiles.push(toDisplayPath(projectDir, htmlPath))
              }
            }
            if (updatedHtmlFiles.length > 0) {
              notices.push(
                `Updated OG image references (${oldOgUrlPath} -> ${newOgUrlPath}) in ${updatedHtmlFiles.join(', ')}.`,
              )
            }
          }
        }
      }

      return okResult(
        'project.assets.optimize',
        {
          project_dir: projectDir,
          public_dir: toDisplayPath(projectDir, publicDir),
          input_path: inputPath ? toDisplayPath(projectDir, inputPath) : null,
          output_dir: toDisplayPath(projectDir, outputDir),
          dry_run: dryRun,
          sharp_version: sharpVersion,
          webp: webpResults,
          og: ogResult,
          favicons: faviconResults,
          favicon_svg: faviconSvgResult,
          cleaned_placeholders: cleanedPlaceholders,
          updated_html_files: updatedHtmlFiles,
          summary: {
            webp_count: webpResults.length,
            og_generated: Boolean(ogResult),
            favicon_count: faviconResults.length,
            favicon_svg_synced: Boolean(faviconSvgResult),
            cleaned_placeholder_count: cleanedPlaceholders.length,
            updated_html_count: updatedHtmlFiles.length,
            total_source_bytes: totalSourceBytes,
            total_output_bytes: dryRun ? null : totalOutputBytes,
            total_saved_bytes: dryRun ? null : totalSourceBytes - totalOutputBytes,
          },
        },
        notices.length > 0 ? { notices } : undefined,
      )
    },
  )
}
