import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

async function initSampleApp(name = 'Extractor Demo'): Promise<string> {
  const root = makeTempDir('aisaas-ext-app-')
  const appDir = join(root, 'ext-demo')
  const res = await runCli([
    'project',
    'init',
    name,
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('aisaas project add extractor & app init --with extractors', () => {
  it('supports --dry-run preview with zero disk writes', async () => {
    const appDir = await initSampleApp()
    const pkgBefore = readFileSync(join(appDir, 'package.json'), 'utf8')
    const cfgBefore = readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')

    const res = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'video,comments,web',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    const data = env.data as {
      dry_run: boolean
      modules: string[]
      added_dependency: { name: string; version: string; status: string; added: boolean }
      files_written: string[]
      route_file: string
      routes_scaffolded: string[]
      env_vars_required: string[]
      next_steps: string[]
    }

    expect(data.dry_run).toBe(true)
    expect(data.modules).toEqual(['video', 'comments', 'web'])
    expect(data.added_dependency).toMatchObject({
      name: '@aisaaskit/extractors',
      version: '^0.1.0',
      status: 'planned',
      added: true,
    })
    expect(data.route_file).toBe('server/routes/extractors.ts')
    expect(data.routes_scaffolded).toEqual([
      '/api/extract/video',
      '/api/extract/comments',
      '/api/extract/web',
    ])
    expect(data.env_vars_required).toEqual(['SCRAPECREATORS_API_KEY', 'TIKHUB_API_KEY'])
    expect(data.files_written).toEqual(
      expect.arrayContaining([
        'package.json',
        'server/routes/extractors.ts',
        '.env.example',
        'aisaas.config.ts',
        '.aisaas/profile.yaml',
      ]),
    )
    expect(data.next_steps.length).toBeGreaterThan(0)

    // Verify no disk mutations occurred
    expect(existsSync(join(appDir, 'server', 'routes', 'extractors.ts'))).toBe(false)
    expect(existsSync(join(appDir, '.env.example'))).toBe(false)
    expect(readFileSync(join(appDir, 'package.json'), 'utf8')).toBe(pkgBefore)
    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toBe(cfgBefore)
  })

  it('adds dependency, scaffolds selected routes & env vars, and is idempotent on second run', async () => {
    const appDir = await initSampleApp()

    const first = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'video,transcript,comments,web,analyze',
      '--dir',
      appDir,
      '--json',
    ])

    expect(first.exitCode).toBe(EXIT_CODES.OK)
    const parsed1 = CliEnvelopeSchema.parse(JSON.parse(first.stdout))
    expect(parsed1.ok).toBe(true)
    const data1 = parsed1.data as {
      added_dependency: { name: string; version: string; status: string }
      files_written: string[]
      routes_scaffolded: string[]
      env_vars_required: string[]
      next_steps: string[]
    }

    expect(data1.added_dependency).toMatchObject({
      name: '@aisaaskit/extractors',
      version: '^0.1.0',
      status: 'added',
    })
    expect(data1.routes_scaffolded).toEqual([
      '/api/extract/video',
      '/api/extract/transcript',
      '/api/extract/comments',
      '/api/extract/web',
      '/api/extract/analyze',
    ])
    expect(data1.env_vars_required).toEqual([
      'SCRAPECREATORS_API_KEY',
      'TIKHUB_API_KEY',
      'OPENAI_API_KEY',
      'GROQ_API_KEY',
      'OPENROUTER_API_KEY',
    ])

    // package.json dependency added
    const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(pkg.dependencies['@aisaaskit/extractors']).toBe('^0.1.0')

    // Route file written with exact @aisaaskit/extractors/* subpaths & @aisaaskit/kit hooks
    const routeSrc = readFileSync(join(appDir, 'server', 'routes', 'extractors.ts'), 'utf8')
    expect(routeSrc).toContain("'@aisaaskit/extractors/video'")
    expect(routeSrc).toContain("'@aisaaskit/extractors/transcript'")
    expect(routeSrc).toContain("'@aisaaskit/extractors/comments'")
    expect(routeSrc).toContain("'@aisaaskit/extractors/web'")
    expect(routeSrc).toContain("'@aisaaskit/extractors/analyze'")
    expect(routeSrc).toContain("'@aisaaskit/kit/usage'")
    expect(routeSrc).toContain("'@aisaaskit/kit/analytics'")
    expect(routeSrc).toContain("'/api/extract/video'")
    expect(routeSrc).toContain("'/api/extract/transcript'")
    expect(routeSrc).toContain("'/api/extract/comments'")
    expect(routeSrc).toContain("'/api/extract/web'")
    expect(routeSrc).toContain("'/api/extract/analyze'")

    // .env.example contains all 5 keys
    const envExample1 = readFileSync(join(appDir, '.env.example'), 'utf8')
    for (const key of [
      'SCRAPECREATORS_API_KEY',
      'TIKHUB_API_KEY',
      'OPENAI_API_KEY',
      'GROQ_API_KEY',
      'OPENROUTER_API_KEY',
    ]) {
      expect(envExample1).toContain(`${key}=`)
    }

    // aisaas.config.ts and .aisaas/profile.yaml updated
    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toContain("'extractors'")
    expect(readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8')).toContain('extractors')

    // Second run is strictly idempotent
    const second = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'video,transcript,comments,web,analyze',
      '--dir',
      appDir,
      '--json',
    ])
    expect(second.exitCode).toBe(EXIT_CODES.OK)
    const data2 = JSON.parse(second.stdout).data as {
      already_enabled: boolean
      files_written: string[]
      added_dependency: { status: string; already_present: boolean }
      env_vars_added: string[]
    }
    expect(data2.already_enabled).toBe(true)
    expect(data2.files_written).toEqual([])
    expect(data2.added_dependency).toMatchObject({
      status: 'already_present',
      already_present: true,
    })
    expect(data2.env_vars_added).toEqual([])

    // .env.example unchanged with no duplicate keys
    const envExample2 = readFileSync(join(appDir, '.env.example'), 'utf8')
    expect(envExample2).toBe(envExample1)
    expect(envExample2.match(/^SCRAPECREATORS_API_KEY=/gm)?.length).toBe(1)

    // app verify passes with extractors capability installed
    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
  })

  it('detects src/ layout, imports only selected subpaths, supports aliases, and handles custom AST / missing package.json', async () => {
    const srcProj = makeTempDir('aisaas-src-layout-')
    mkdirSync(join(srcProj, 'src'), { recursive: true })
    writeFileSync(
      join(srcProj, 'aisaas.config.ts'),
      'export default defineConfig(() => ({ capabilities: resolveCaps() }))\n',
      'utf8',
    )

    const res = await runCli([
      'project',
      'add',
      'media',
      '--modules',
      'video,web',
      '--dir',
      srcProj,
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = parsed.data as {
      route_file: string
      routes_scaffolded: string[]
      added_dependency: { status: string; package_json_found: boolean }
      config_updated: boolean
      config_snippet?: string
    }

    expect(data.route_file).toBe('src/routes/extractors.ts')
    expect(data.routes_scaffolded).toEqual(['/api/extract/video', '/api/extract/web'])
    expect(data.added_dependency).toMatchObject({
      status: 'missing_package_json',
      package_json_found: false,
    })
    expect(data.config_updated).toBe(false)
    expect(data.config_snippet).toContain('extractors')

    // Only selected subpaths imported
    const routeSrc = readFileSync(join(srcProj, 'src', 'routes', 'extractors.ts'), 'utf8')
    expect(routeSrc).toContain("'@aisaaskit/extractors/video'")
    expect(routeSrc).toContain("'@aisaaskit/extractors/web'")
    expect(routeSrc).not.toContain("'@aisaaskit/extractors/transcript'")
    expect(routeSrc).not.toContain("'@aisaaskit/extractors/comments'")
    expect(routeSrc).not.toContain("'@aisaaskit/extractors/analyze'")
    // Custom AST aisaas.config.ts was not corrupted
    expect(readFileSync(join(srcProj, 'aisaas.config.ts'), 'utf8')).toBe(
      'export default defineConfig(() => ({ capabilities: resolveCaps() }))\n',
    )
  })

  it('rejects invalid module names with INVALID_ARGS exit code', async () => {
    const appDir = await initSampleApp()
    const res = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'video,nonexistent',
      '--dir',
      appDir,
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(false)
    expect(env.error?.code).toBe('INVALID_EXTRACTOR_MODULE')
    expect(existsSync(join(appDir, 'server', 'routes', 'extractors.ts'))).toBe(false)
  })

  it('scaffolds extractors automatically via aisaas project init --with extractors and --with subset', async () => {
    const root1 = makeTempDir('aisaas-init-ext-')
    const appDir1 = join(root1, 'my-video-tool')
    const res1 = await runCli([
      'project',
      'init',
      'My Video Tool',
      '--template',
      'tool-first',
      '--with',
      'extractors',
      '--dir',
      appDir1,
      '--json',
    ])

    expect(res1.exitCode).toBe(EXIT_CODES.OK)
    const env1 = CliEnvelopeSchema.parse(JSON.parse(res1.stdout))
    const data1 = env1.data as {
      extractors: {
        modules: string[]
        routes_scaffolded: string[]
        added_dependency: { status: string }
      }
    }
    expect(data1.extractors.modules).toEqual(['video', 'transcript', 'comments', 'web', 'analyze'])
    expect(data1.extractors.added_dependency.status).toBe('added')
    expect(existsSync(join(appDir1, 'server', 'routes', 'extractors.ts'))).toBe(true)
    expect(existsSync(join(appDir1, '.env.example'))).toBe(true)
    const pkg1 = JSON.parse(readFileSync(join(appDir1, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(pkg1.dependencies['@aisaaskit/extractors']).toBe('^0.1.0')

    // app verify passes immediately on the freshly initialized app
    const verify1 = await runCli(['project', 'verify', '--dir', appDir1, '--json'])
    expect(verify1.exitCode).toBe(EXIT_CODES.OK)

    // Subset --with video,comments,web
    const root2 = makeTempDir('aisaas-init-ext-subset-')
    const appDir2 = join(root2, 'subset-tool')
    const res2 = await runCli([
      'project',
      'init',
      'Subset Tool',
      '--template',
      'tool-first',
      '--with',
      'video,comments,web',
      '--dir',
      appDir2,
      '--json',
    ])
    expect(res2.exitCode).toBe(EXIT_CODES.OK)
    const routeSrc2 = readFileSync(join(appDir2, 'server', 'routes', 'extractors.ts'), 'utf8')
    expect(routeSrc2).toContain("'@aisaaskit/extractors/video'")
    expect(routeSrc2).toContain("'@aisaaskit/extractors/comments'")
    expect(routeSrc2).toContain("'@aisaaskit/extractors/web'")
    expect(routeSrc2).not.toContain("'@aisaaskit/extractors/transcript'")
    expect(routeSrc2).not.toContain("'@aisaaskit/extractors/analyze'")
  })
})
