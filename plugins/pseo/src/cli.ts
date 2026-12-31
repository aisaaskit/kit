import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { generatePseoArtifacts } from './generator.js'
import type { PseoManifest } from './types.js'
import { validatePseoManifest } from './validator.js'

export interface PseoCliContext {
  flags?: Record<string, unknown>
  dryRun?: boolean
  cwd?: string
}

function readManifestFile(manifestPath: string, cwd: string): PseoManifest {
  const resolved = resolve(cwd, manifestPath)
  const raw = readFileSync(resolved, 'utf8')
  return JSON.parse(raw) as PseoManifest
}

export async function executePseoPluginCommand(
  commandId: string,
  ctx: PseoCliContext = {},
): Promise<Record<string, unknown>> {
  const flags = ctx.flags ?? {}
  const cwd = typeof ctx.cwd === 'string' && ctx.cwd.trim() ? ctx.cwd : process.cwd()
  const manifestFlag = flags.manifest ?? flags.file
  if (typeof manifestFlag !== 'string' || !manifestFlag.trim()) {
    throw new Error(`Command "${commandId}" requires --manifest <path-to-manifest.json>`)
  }

  const manifest = readManifestFile(manifestFlag.trim(), cwd)

  if (commandId === 'pseo.validate') {
    const report = validatePseoManifest(manifest)
    return {
      command: commandId,
      manifest: resolve(cwd, manifestFlag.trim()),
      ...report,
    }
  }

  if (commandId === 'pseo.generate') {
    const strict = flags.strict !== false && flags['allow-invalid'] !== true
    const dryRun = Boolean(ctx.dryRun || flags['dry-run'] || flags.dryRun)
    const artifacts = generatePseoArtifacts(manifest, { strict })

    const outDirFlag = flags['out-dir'] ?? flags.outDir ?? flags.out
    const writtenFiles: string[] = []
    if (!dryRun && typeof outDirFlag === 'string' && outDirFlag.trim()) {
      const targetRoot = resolve(cwd, outDirFlag.trim())
      for (const [relPath, content] of Object.entries(artifacts.files)) {
        const dest = resolve(targetRoot, relPath)
        if (!dest.startsWith(`${targetRoot}/`) && dest !== targetRoot) {
          throw new Error(`Refusing to write artifact outside outDir: ${relPath}`)
        }
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, content, 'utf8')
        writtenFiles.push(dest)
      }
    }

    return {
      ok: artifacts.validation.ok,
      command: commandId,
      dry_run: dryRun,
      pages_generated: artifacts.pages.length,
      files: Object.keys(artifacts.files),
      written_files: writtenFiles,
      validation: artifacts.validation,
    }
  }

  throw new Error(`Unknown pseo plugin command: ${commandId}`)
}
