import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..', '..')
const BUILD_SCRIPT_PATH = resolve(REPO_ROOT, 'scripts', 'build-cli-atomic.mjs')

interface AtomicBuildModule {
  buildCliAtomic: (options?: {
    cliDir?: string
    tsconfig?: string
    distDir?: string
    nodeBin?: string
    tscBin?: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    smokeOnly?: boolean
    binPath?: string
  }) => {
    ok: boolean
    mode: string
    distDir: string
    binPath: string
  }
}

async function loadAtomicBuildModule(): Promise<AtomicBuildModule> {
  return (await import(pathToFileURL(BUILD_SCRIPT_PATH).href)) as AtomicBuildModule
}

function makeValidBinJs(version: string): string {
  return [
    `const args = process.argv.slice(2);`,
    `if (args.includes('--version')) {`,
    `  process.stdout.write(JSON.stringify({`,
    `    ok: true,`,
    `    command_id: 'base.version',`,
    `    data: { cli_version: ${JSON.stringify(version)}, cli_api: '2.0.0' },`,
    `  }) + '\\n');`,
    `} else if (args[0] === 'doctor' && args.includes('contract')) {`,
    `  process.stdout.write(JSON.stringify({`,
    `    ok: true,`,
    `    command_id: 'base.doctor',`,
    `    data: {`,
    `      healthy: true,`,
    `      scope: 'contract',`,
    `      checks: [{ name: 'sdk.schema_all_complete', ok: true, detail: 'ok' }],`,
    `      details: {`,
    `        contract: {`,
    `          passed: true,`,
    `          command_count: 93,`,
    `          checks: [{ id: 'sdk.schema_all_complete', passed: true, message: 'ok' }],`,
    `        },`,
    `      },`,
    `    },`,
    `  }) + '\\n');`,
    `} else {`,
    `  process.exitCode = 1;`,
    `}`,
    '',
  ].join('\n')
}

function makeValidBinTs(version: string): string {
  return [
    `declare const process: { argv: string[]; stdout: { write(s: string): void }; exitCode?: number }`,
    makeValidBinJs(version),
    `export {}`,
    '',
  ].join('\n')
}

function createSyntheticCliProject(
  root: string,
  opts: { pkgVersion?: string; existingDistVersion?: string; srcBinTs: string },
): { distDir: string; distBin: string } {
  const pkgVersion = opts.pkgVersion ?? opts.existingDistVersion ?? '0.2.10'
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'synthetic-cli', type: 'module', version: pkgVersion }, null, 2),
  )
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          rootDir: 'src',
          outDir: 'dist',
        },
        include: ['src'],
      },
      null,
      2,
    ),
  )
  writeFileSync(join(root, 'src', 'bin.ts'), opts.srcBinTs)

  const distDir = join(root, 'dist')
  const distBin = join(distDir, 'bin.js')
  if (opts.existingDistVersion) {
    mkdirSync(distDir, { recursive: true })
    writeFileSync(distBin, makeValidBinJs(opts.existingDistVersion))
  }

  return { distDir, distBin }
}

function listTempBuildArtifacts(dir: string): string[] {
  return readdirSync(dir).filter(
    (name) => name.startsWith('.dist-staging-') || name.startsWith('.dist-prev-'),
  )
}

describe('atomic CLI build + startup smoke gate', () => {
  it('atomically swaps new dist/bin.js into place and cleans staging/backup dirs on success', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-ok-'))
    try {
      const { distDir, distBin } = createSyntheticCliProject(tmp, {
        pkgVersion: '0.2.9-next',
        existingDistVersion: '0.2.8-prev',
        srcBinTs: makeValidBinTs('0.2.9-next'),
      })

      const { buildCliAtomic } = await loadAtomicBuildModule()
      const res = buildCliAtomic({ cliDir: tmp })
      expect(res.ok).toBe(true)
      expect(res.distDir).toBe(distDir)
      expect(existsSync(distBin)).toBe(true)

      const versionOut = JSON.parse(
        execFileSync(process.execPath, [distBin, '--version', '--json'], { encoding: 'utf8' }),
      ) as { ok: boolean; data: { cli_version: string } }
      expect(versionOut.ok).toBe(true)
      expect(versionOut.data.cli_version).toBe('0.2.9-next')

      expect(listTempBuildArtifacts(tmp)).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('preserves previous working dist/bin.js untouched and cleans staging when smoke gate fails on broken CommandSpec.effects', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-smoke-fail-'))
    try {
      const { distBin } = createSyntheticCliProject(tmp, {
        existingDistVersion: '0.2.9-good',
        srcBinTs: [
          `// Simulates a broken CommandSpec.effects throwing during CLI boot`,
          `const brokenSpec = { effects: undefined as unknown as Record<string, string> }`,
          `if (!brokenSpec.effects || !brokenSpec.effects.kind) {`,
          `  throw new Error('CommandSpec.effects is invalid during createBuiltinRegistry()')`,
          `}`,
          `export {}`,
          '',
        ].join('\n'),
      })

      const prevBytes = readFileSync(distBin, 'utf8')
      const { buildCliAtomic } = await loadAtomicBuildModule()

      expect(() => buildCliAtomic({ cliDir: tmp })).toThrow(
        /Startup smoke gate failed[\s\S]*CommandSpec\.effects is invalid/,
      )

      // Previous good dist/bin.js must remain byte-for-byte intact and runnable.
      expect(readFileSync(distBin, 'utf8')).toBe(prevBytes)
      const versionOut = JSON.parse(
        execFileSync(process.execPath, [distBin, '--version', '--json'], { encoding: 'utf8' }),
      ) as { ok: boolean; data: { cli_version: string } }
      expect(versionOut.ok).toBe(true)
      expect(versionOut.data.cli_version).toBe('0.2.9-good')

      // Staging and backup dirs must be cleaned up.
      expect(listTempBuildArtifacts(tmp)).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('preserves previous working dist/bin.js untouched when doctor --scope contract returns ok: false', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-contract-fail-'))
    try {
      const { distBin } = createSyntheticCliProject(tmp, {
        pkgVersion: '0.2.9-bad-contract',
        existingDistVersion: '0.2.9-good',
        srcBinTs: [
          `declare const process: { argv: string[]; stdout: { write(s: string): void }; exitCode?: number }`,
          `const args: string[] = process.argv.slice(2)`,
          `if (args.includes('--version')) {`,
          `  process.stdout.write(JSON.stringify({ ok: true, command_id: 'base.version', data: { cli_version: '0.2.9-bad-contract' } }) + '\\n')`,
          `} else if (args[0] === 'doctor' && args.includes('contract')) {`,
          `  process.stdout.write(JSON.stringify({ ok: false, command_id: 'base.doctor', error: { message: 'contract check failed' } }) + '\\n')`,
          `  process.exitCode = 0`,
          `}`,
          `export {}`,
          '',
        ].join('\n'),
      })

      const prevBytes = readFileSync(distBin, 'utf8')
      const { buildCliAtomic } = await loadAtomicBuildModule()

      expect(() => buildCliAtomic({ cliDir: tmp })).toThrow(/ok !== true/)
      expect(readFileSync(distBin, 'utf8')).toBe(prevBytes)
      expect(listTempBuildArtifacts(tmp)).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('preserves previous working dist/bin.js untouched and cleans staging when tsc fails', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-tsc-fail-'))
    try {
      const { distBin } = createSyntheticCliProject(tmp, {
        existingDistVersion: '0.2.9-good',
        srcBinTs: `const broken: number = 'not-a-number'\nexport { broken }\n`,
      })

      const prevBytes = readFileSync(distBin, 'utf8')
      const { buildCliAtomic } = await loadAtomicBuildModule()

      expect(() => buildCliAtomic({ cliDir: tmp })).toThrow(/TypeScript compile failed/)
      expect(readFileSync(distBin, 'utf8')).toBe(prevBytes)
      expect(listTempBuildArtifacts(tmp)).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports --smoke-only CLI mode and exits non-zero with stderr on failure', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-smoke-only-'))
    try {
      const { distBin } = createSyntheticCliProject(tmp, {
        existingDistVersion: '0.2.9-smoke',
        srcBinTs: `export {}\n`,
      })

      const okRes = spawnSync(
        process.execPath,
        [BUILD_SCRIPT_PATH, '--smoke-only', '--bin', distBin],
        { encoding: 'utf8' },
      )
      expect(okRes.status).toBe(0)

      writeFileSync(distBin, `throw new Error('broken boot')\n`)
      const failRes = spawnSync(
        process.execPath,
        [BUILD_SCRIPT_PATH, '--smoke-only', '--bin', distBin],
        { encoding: 'utf8' },
      )
      expect(failRes.status).not.toBe(0)
      expect(failRes.stderr).toContain('broken boot')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('TK-89aaeec046a6: rejects stub entrypoint printing only {"ok":true} and preserves previous dist/bin.js', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-stub-reject-'))
    try {
      const { distBin } = createSyntheticCliProject(tmp, {
        pkgVersion: '0.2.11',
        existingDistVersion: '0.2.10-good',
        srcBinTs: [
          `declare const console: { log(s: string): void }`,
          `console.log(JSON.stringify({ ok: true }))`,
          `export {}`,
          '',
        ].join('\n'),
      })

      const prevBytes = readFileSync(distBin, 'utf8')
      const { buildCliAtomic } = await loadAtomicBuildModule()

      expect(() => buildCliAtomic({ cliDir: tmp })).toThrow(/base\.version/)
      expect(readFileSync(distBin, 'utf8')).toBe(prevBytes)
      expect(listTempBuildArtifacts(tmp)).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it(
    'TK-89aaeec046a6: rejects --version --json when cli_version does not match package.json version',
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-version-mismatch-'))
      try {
        const { distBin } = createSyntheticCliProject(tmp, {
          pkgVersion: '0.2.11',
          existingDistVersion: '0.2.10-good',
          srcBinTs: makeValidBinTs('0.2.10-stale'),
        })

        const prevBytes = readFileSync(distBin, 'utf8')
        const { buildCliAtomic } = await loadAtomicBuildModule()

        expect(() => buildCliAtomic({ cliDir: tmp })).toThrow(/does not match package\.json version/)
        expect(readFileSync(distBin, 'utf8')).toBe(prevBytes)
        expect(listTempBuildArtifacts(tmp)).toEqual([])
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    },
    30_000,
  )

  it('TK-89aaeec046a6: rejects doctor --scope contract with missing or empty contract checks and preserves previous dist/bin.js', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aisaas-atomic-doctor-stub-'))
    try {
      const { distBin } = createSyntheticCliProject(tmp, {
        pkgVersion: '0.2.11',
        existingDistVersion: '0.2.10-good',
        srcBinTs: [
          `declare const process: { argv: string[]; stdout: { write(s: string): void }; exitCode?: number }`,
          `const args: string[] = process.argv.slice(2)`,
          `if (args.includes('--version')) {`,
          `  process.stdout.write(JSON.stringify({ ok: true, command_id: 'base.version', data: { cli_version: '0.2.11' } }) + '\\n')`,
          `} else if (args[0] === 'doctor' && args.includes('contract')) {`,
          `  process.stdout.write(JSON.stringify({`,
          `    ok: true,`,
          `    command_id: 'base.doctor',`,
          `    data: { healthy: true, scope: 'contract', details: { contract: { passed: true, command_count: 0, checks: [] } } },`,
          `  }) + '\\n')`,
          `}`,
          `export {}`,
          '',
        ].join('\n'),
      })

      const prevBytes = readFileSync(distBin, 'utf8')
      const { buildCliAtomic } = await loadAtomicBuildModule()

      expect(() => buildCliAtomic({ cliDir: tmp })).toThrow(/command_count > 0/)
      expect(readFileSync(distBin, 'utf8')).toBe(prevBytes)
      expect(listTempBuildArtifacts(tmp)).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
