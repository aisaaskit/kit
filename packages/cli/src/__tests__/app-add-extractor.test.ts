import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { auditSdkMainPathWiring } from '../services/project/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGES_DIR = resolve(HERE, '..', '..', '..')
const WORKSPACE_ROOT = resolve(PACKAGES_DIR, '..')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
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
      version: '^0.7.14',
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
      version: '^0.7.14',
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
    expect(pkg.dependencies['@aisaaskit/extractors']).toBe('^0.7.14')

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
    expect(pkg1.dependencies['@aisaaskit/extractors']).toBe('^0.7.14')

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

  it('v0.4.1 P0-1: generated server/routes/extractors.ts uses static typed imports, compiles cleanly against @aisaaskit/extractors declarations, and executes comments/analyze/transcript ASR routes without 500s', async () => {
    const appDir = await initSampleApp('Runtime Extractor Demo')
    const addRes = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'video,transcript,comments,web,analyze',
      '--dir',
      appDir,
      '--json',
    ])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    const routeFile = join(appDir, 'server', 'routes', 'extractors.ts')
    const routeSrc = readFileSync(routeFile, 'utf8')

    // 1. Zero dynamic namespace-cast lookup hacks
    expect(routeSrc).not.toContain('import * as')
    expect(routeSrc).not.toContain('as Record<string, unknown>')
    expect(routeSrc).not.toContain('export is not available')

    // 2. Verify every imported value symbol from @aisaaskit/extractors/* exists as a runtime function
    const extractorDistDir = resolve(PACKAGES_DIR, 'extractors', 'dist')
    const importRe = /import\s+\{([^}]+)\}\s+from\s+['"]@aisaaskit\/extractors\/([a-z-]+)['"]/g
    const verifiedSubpaths = new Set<string>()
    for (const match of routeSrc.matchAll(importRe)) {
      const clause = match[1]!
      const subpath = match[2]!
      verifiedSubpaths.add(subpath)
      const mod = (await import(pathToFileURL(join(extractorDistDir, `${subpath}.js`)).href)) as Record<
        string,
        unknown
      >
      const symbols = clause
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.startsWith('type '))
      for (const sym of symbols) {
        const exportedName = sym.split(/\s+as\s+/)[0]!.trim()
        expect(typeof mod[exportedName], `@aisaaskit/extractors/${subpath}.${exportedName}`).toBe(
          'function',
        )
      }
    }
    expect(verifiedSubpaths).toEqual(new Set(['video', 'transcript', 'comments', 'web', 'analyze']))

    // 3. Strictly typecheck generated server/routes/extractors.ts against real @aisaaskit/extractors & @aisaaskit/kit declarations
    const checkDir = makeTempDir('aisaas-ext-tsc-')
    const generatedCopy = join(checkDir, 'extractors.ts')
    const honoAmbient = join(checkDir, 'hono.d.ts')
    writeFileSync(generatedCopy, routeSrc, 'utf8')
    writeFileSync(
      honoAmbient,
      `declare module 'hono' {
  export interface Context<E = unknown> {
    env: E extends { Bindings?: infer B } ? B : unknown
    req: {
      raw: Request
      json(): Promise<unknown>
      header(name: string): string | undefined
    }
    json(data: unknown, status?: number): Response
  }
  export class Hono<E = unknown> {
    post(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
  }
}
`,
      'utf8',
    )

    const kitDistDir = resolve(PACKAGES_DIR, 'kit', 'dist')
    const coreDistDir = resolve(PACKAGES_DIR, 'core', 'dist')
    const zodTypesDir = resolve(PACKAGES_DIR, 'extractors', 'node_modules', 'zod')
    const program = ts.createProgram([generatedCopy, honoAmbient], {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noUnusedLocals: true,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: WORKSPACE_ROOT,
      paths: {
        '@aisaaskit/extractors': [join(extractorDistDir, 'index.d.ts')],
        '@aisaaskit/extractors/*': [join(extractorDistDir, '*.d.ts')],
        '@aisaaskit/kit/*': [join(kitDistDir, '*.d.ts')],
        '@aisaaskit/core': [join(coreDistDir, 'index.d.ts')],
        zod: [join(zodTypesDir, 'index.d.ts')],
      },
    })
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file?.fileName === generatedCopy)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    expect(diagnostics).toEqual([])

    // 4. Transpile and execute the actual generated route handlers against mocked fetch
    const transpiled = ts.transpileModule(routeSrc, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
      },
    }).outputText

    const zodPkgDir = resolve(PACKAGES_DIR, 'extractors', 'node_modules', 'zod')
    const zodEntryPath = existsSync(join(zodPkgDir, 'index.js'))
      ? join(zodPkgDir, 'index.js')
      : join(zodPkgDir, 'lib', 'index.mjs')
    const rewrittenJs = transpiled
      .replace(
        /from\s+['"]@aisaaskit\/extractors\/([a-z-]+)['"]/g,
        (_m, sub: string) => `from '${pathToFileURL(join(extractorDistDir, `${sub}.js`)).href}'`,
      )
      .replace(
        /from\s+['"]@aisaaskit\/kit\/([a-z-]+)['"]/g,
        (_m, sub: string) => `from '${pathToFileURL(join(kitDistDir, `${sub}.js`)).href}'`,
      )
      .replace(/from\s+['"]zod['"]/g, `from '${pathToFileURL(zodEntryPath).href}'`)

    const runtimeFile = join(checkDir, 'extractors.runtime.mjs')
    writeFileSync(runtimeFile, rewrittenJs, 'utf8')
    const runtimeMod = (await import(pathToFileURL(runtimeFile).href)) as {
      registerExtractorRoutes: (app: {
        post: (
          path: string,
          handler: (c: {
            env: Record<string, string | undefined>
            req: {
              raw: Request
              json: () => Promise<unknown>
              header: (name: string) => string | undefined
            }
            json: (payload: unknown, status?: number) => Response
          }) => Promise<Response>,
        ) => void
      }) => void
    }

    const handlers = new Map<
      string,
      (c: {
        env: Record<string, string | undefined>
        req: {
          raw: Request
          json: () => Promise<unknown>
          header: (name: string) => string | undefined
        }
        json: (payload: unknown, status?: number) => Response
      }) => Promise<Response>
    >()
    runtimeMod.registerExtractorRoutes({
      post(path, handler) {
        handlers.set(path, handler)
      },
    })

    const invokeRoute = async (
      path: string,
      body: Record<string, unknown>,
      env: Record<string, string | undefined>,
    ): Promise<{ status: number; json: Record<string, unknown> }> => {
      const handler = handlers.get(path)
      expect(handler, `route ${path}`).toBeDefined()
      const res = await handler!({
        env,
        req: {
          raw: new Request(`https://app.example.com${path}`, { method: 'POST' }),
          json: async () => body,
          header: () => undefined,
        },
        json: (payload, status = 200) =>
          new Response(JSON.stringify(payload), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
      })
      return {
        status: res.status,
        json: (await res.json()) as Record<string, unknown>,
      }
    }

    const fetchCalls: Array<{ url: string; method: string; auth?: string | null }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input)
      const headers = new Headers(init?.headers)
      fetchCalls.push({
        url: u,
        method: init?.method ?? 'GET',
        auth: headers.get('authorization') ?? headers.get('x-api-key'),
      })

      if (u.includes('api.scrapecreators.com/v1/tiktok/video/comments')) {
        return new Response(
          JSON.stringify({
            success: true,
            comments: [
              {
                cid: 'c1',
                text: 'Love this breakdown!',
                digg_count: 14,
                reply_comment_total: 2,
                user: { unique_id: 'alice', nickname: 'Alice' },
              },
            ],
            has_more: false,
            total: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (u.includes('openrouter.ai/api/v1/chat/completions')) {
        return new Response(
          JSON.stringify({
            model: 'openai/gpt-4o-mini',
            choices: [
              {
                message: {
                  content: JSON.stringify({ summary: 'Clean compliant copy', risk: 'low' }),
                },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (u === 'https://cdn.example.com/audio/clip.mp3') {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        })
      }

      if (u.includes('api.openai.com/v1/audio/transcriptions')) {
        return new Response(
          JSON.stringify({
            text: 'Hello from OpenAI Whisper ASR.',
            language: 'en',
            duration: 4.5,
            segments: [{ start: 0, end: 4.5, text: 'Hello from OpenAI Whisper ASR.' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (u.includes('api.groq.com/openai/v1/audio/transcriptions')) {
        return new Response(
          JSON.stringify({
            text: 'Hello from Groq Whisper ASR.',
            language: 'en',
            duration: 3.0,
            segments: [{ start: 0, end: 3.0, text: 'Hello from Groq Whisper ASR.' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      return new Response('unexpected url', { status: 404 })
    })

    // Comments route -> calls ScrapeCreators comment provider cleanly (HTTP 200)
    const commentsRes = await invokeRoute(
      '/api/extract/comments',
      { url: 'https://www.tiktok.com/@creator/video/7123456789012345678', maxPages: 1 },
      { SCRAPECREATORS_API_KEY: 'sc-test-key' },
    )
    expect(commentsRes.status).toBe(200)
    expect(commentsRes.json.ok).toBe(true)
    expect(commentsRes.json.data).toMatchObject({
      ok: true,
      provider: 'scrapecreators_comments',
      pagesFetched: 1,
    })
    expect((commentsRes.json.data as { comments: Array<{ text: string }> }).comments[0]?.text).toBe(
      'Love this breakdown!',
    )

    // Analyze route -> calls OpenRouter structured analyzer cleanly (HTTP 200)
    const analyzeRes = await invokeRoute(
      '/api/extract/analyze',
      { text: 'Our moisturizer hydrates dry skin all day.' },
      { OPENROUTER_API_KEY: 'or-test-key' },
    )
    expect(analyzeRes.status).toBe(200)
    expect(analyzeRes.json.ok).toBe(true)
    expect(analyzeRes.json.data).toMatchObject({
      llmUsed: true,
      provider: 'openrouter',
      schemaOk: true,
      guardrailPassed: true,
      llmOutput: { summary: 'Clean compliant copy', risk: 'low' },
    })

    // Transcript route with OPENAI_API_KEY -> downloads audio and executes OpenAI ASR provider
    const openaiTranscriptRes = await invokeRoute(
      '/api/extract/transcript',
      { audioUrl: 'https://cdn.example.com/audio/clip.mp3', language: 'en' },
      { OPENAI_API_KEY: 'openai-test-key' },
    )
    expect(openaiTranscriptRes.status).toBe(200)
    expect(openaiTranscriptRes.json.ok).toBe(true)
    expect(openaiTranscriptRes.json.data).toMatchObject({
      status: 'available',
      source: 'asr',
      provider: 'openai_asr',
      text: 'Hello from OpenAI Whisper ASR.',
    })

    // Transcript route with GROQ_API_KEY -> executes Groq ASR fallback provider
    const groqTranscriptRes = await invokeRoute(
      '/api/extract/transcript',
      { audioUrl: 'https://cdn.example.com/audio/clip.mp3', language: 'en' },
      { GROQ_API_KEY: 'groq-test-key' },
    )
    expect(groqTranscriptRes.status).toBe(200)
    expect(groqTranscriptRes.json.ok).toBe(true)
    expect(groqTranscriptRes.json.data).toMatchObject({
      status: 'available',
      source: 'asr',
      provider: 'groq_asr',
      text: 'Hello from Groq Whisper ASR.',
    })
    expect(fetchCalls.some((c) => c.url.includes('api.openai.com/v1/audio/transcriptions'))).toBe(
      true,
    )
    expect(fetchCalls.some((c) => c.url.includes('api.groq.com/openai/v1/audio/transcriptions'))).toBe(
      true,
    )
  })

  it('v0.4.1 P2: auditSdkMainPathWiring recognizes @aisaaskit/extractors-only projects', () => {
    const extOnlyDir = makeTempDir('aisaas-ext-only-wiring-')
    mkdirSync(join(extOnlyDir, 'server'), { recursive: true })
    writeFileSync(
      join(extOnlyDir, 'package.json'),
      JSON.stringify({
        name: 'extractors-only-service',
        dependencies: { '@aisaaskit/extractors': '^0.4.0' },
      }),
      'utf8',
    )
    writeFileSync(
      join(extOnlyDir, 'server', 'index.ts'),
      `import { crawlWebPage } from '@aisaaskit/extractors/web'\nexport const run = (u: string) => crawlWebPage(u)\n`,
      'utf8',
    )

    const wiring = auditSdkMainPathWiring(extOnlyDir)
    expect(wiring.skipped).toBe(false)
    expect(wiring.passed).toBe(true)
    expect(wiring.used_subpaths).toContain('@aisaaskit/extractors/web')
  })

  it('v0.4.2 P0-3 + P1-5 + P2: OPENAI_API_KEY model gpt-4o-mini, transcript URL auto-resolve & full video forwarding, comments bare videoId, video invalid URL 400, soft-failure quota release & zod dep', async () => {
    // 1. Package without zod: analyze adds zod ^3.24.2, non-analyze does not
    const noZodNonAnalyzeDir = makeTempDir('aisaas-ext-nozod-video-')
    mkdirSync(join(noZodNonAnalyzeDir, 'server'), { recursive: true })
    writeFileSync(
      join(noZodNonAnalyzeDir, 'package.json'),
      JSON.stringify({ name: 'video-only-app', dependencies: { hono: '^4.0.0' } }, null, 2) + '\n',
      'utf8',
    )
    const addVideoOnly = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'video',
      '--dir',
      noZodNonAnalyzeDir,
      '--json',
    ])
    expect(addVideoOnly.exitCode).toBe(EXIT_CODES.OK)
    const videoOnlyPkg = JSON.parse(readFileSync(join(noZodNonAnalyzeDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(videoOnlyPkg.dependencies['@aisaaskit/extractors']).toBeDefined()
    expect(videoOnlyPkg.dependencies.zod).toBeUndefined()

    const noZodAnalyzeDir = makeTempDir('aisaas-ext-nozod-analyze-')
    mkdirSync(join(noZodAnalyzeDir, 'server'), { recursive: true })
    writeFileSync(
      join(noZodAnalyzeDir, 'package.json'),
      JSON.stringify({ name: 'analyze-app', dependencies: { hono: '^4.0.0' } }, null, 2) + '\n',
      'utf8',
    )
    const addAnalyze = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'analyze',
      '--dir',
      noZodAnalyzeDir,
      '--json',
    ])
    expect(addAnalyze.exitCode).toBe(EXIT_CODES.OK)
    const analyzePkg = JSON.parse(readFileSync(join(noZodAnalyzeDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(analyzePkg.dependencies.zod).toBe('^3.24.2')

    // 2. Scaffold full 5-module extractor routes AND transcript-only routes for runtime verification
    const appDir = await initSampleApp('V042 Runtime Extractor')
    const addAllRes = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'video,transcript,comments,web,analyze',
      '--dir',
      appDir,
      '--json',
    ])
    expect(addAllRes.exitCode).toBe(EXIT_CODES.OK)

    const transcriptOnlyDir = await initSampleApp('V042 Transcript Only')
    const addTranscriptOnlyRes = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'transcript',
      '--dir',
      transcriptOnlyDir,
      '--json',
    ])
    expect(addTranscriptOnlyRes.exitCode).toBe(EXIT_CODES.OK)

    const extractorDistDir = resolve(PACKAGES_DIR, 'extractors', 'dist')
    const kitDistDir = resolve(PACKAGES_DIR, 'kit', 'dist')
    const coreDistDir = resolve(PACKAGES_DIR, 'core', 'dist')
    const zodPkgDir = resolve(PACKAGES_DIR, 'extractors', 'node_modules', 'zod')
    const zodEntryPath = existsSync(join(zodPkgDir, 'index.js'))
      ? join(zodPkgDir, 'index.js')
      : join(zodPkgDir, 'lib', 'index.mjs')

    const compileAndLoadRoutes = async (src: string, tag: string) => {
      const checkDir = makeTempDir(`aisaas-v042-ext-${tag}-`)
      const generatedCopy = join(checkDir, 'extractors.ts')
      const honoAmbient = join(checkDir, 'hono.d.ts')
      writeFileSync(generatedCopy, src, 'utf8')
      writeFileSync(
        honoAmbient,
        `declare module 'hono' {
  export interface Context<E = unknown> {
    env: E extends { Bindings?: infer B } ? B : unknown
    req: {
      raw: Request
      json(): Promise<unknown>
      header(name: string): string | undefined
    }
    json(data: unknown, status?: number): Response
  }
  export class Hono<E = unknown> {
    post(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
  }
}
`,
        'utf8',
      )

      const program = ts.createProgram([generatedCopy, honoAmbient], {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        noUnusedLocals: true,
        noEmit: true,
        skipLibCheck: true,
        baseUrl: WORKSPACE_ROOT,
        paths: {
          '@aisaaskit/extractors': [join(extractorDistDir, 'index.d.ts')],
          '@aisaaskit/extractors/*': [join(extractorDistDir, '*.d.ts')],
          '@aisaaskit/kit/*': [join(kitDistDir, '*.d.ts')],
          '@aisaaskit/core': [join(coreDistDir, 'index.d.ts')],
          zod: [join(zodPkgDir, 'index.d.ts')],
        },
      })
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === generatedCopy)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      expect(diagnostics, `tsc diagnostics (${tag})`).toEqual([])

      const transpiled = ts.transpileModule(src, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText
      const rewrittenJs = transpiled
        .replace(
          /from\s+['"]@aisaaskit\/extractors\/([a-z-]+)['"]/g,
          (_m, sub: string) => `from '${pathToFileURL(join(extractorDistDir, `${sub}.js`)).href}'`,
        )
        .replace(
          /from\s+['"]@aisaaskit\/kit\/([a-z-]+)['"]/g,
          (_m, sub: string) => `from '${pathToFileURL(join(kitDistDir, `${sub}.js`)).href}'`,
        )
        .replace(/from\s+['"]zod['"]/g, `from '${pathToFileURL(zodEntryPath).href}'`)

      const runtimeFile = join(checkDir, 'extractors.runtime.mjs')
      writeFileSync(runtimeFile, rewrittenJs, 'utf8')
      const mod = (await import(pathToFileURL(runtimeFile).href)) as {
        registerExtractorRoutes: (app: unknown, hooks?: unknown) => void
      }

      const handlers = new Map<
        string,
        (c: {
          env: Record<string, string | undefined>
          req: {
            raw: Request
            json: () => Promise<unknown>
            header: (name: string) => string | undefined
          }
          json: (payload: unknown, status?: number) => Response
        }) => Promise<Response>
      >()

      const quotaEvents: Array<{ op: string; action: 'reserve' | 'settle' | 'release'; reason?: string }> = []
      const telemetryEvents: Array<{ eventName: string; props?: Record<string, unknown> }> = []

      mod.registerExtractorRoutes(
        {
          post(path: string, handler: typeof handlers extends Map<string, infer H> ? H : never) {
            handlers.set(path, handler)
          },
        },
        {
          quotaLedger: {
            async reserve(input: { operationId: string }) {
              quotaEvents.push({ op: input.operationId, action: 'reserve' })
            },
            async settle(op: string) {
              quotaEvents.push({ op, action: 'settle' })
            },
            async release(op: string, reason?: string) {
              quotaEvents.push({ op, action: 'release', reason })
            },
          },
          telemetry: {
            projectId: 'v042-ext-test',
            env: 'sandbox',
            source: 'server',
            whitelist: {
              validate(_eventName: string, props: Record<string, unknown>) {
                return { ok: true, data: props }
              },
            },
            sink(event: { event_name: string; props?: Record<string, unknown> }) {
              telemetryEvents.push({ eventName: event.event_name, props: event.props })
            },
          },
        },
      )

      const invoke = async (
        path: string,
        body: Record<string, unknown>,
        env: Record<string, string | undefined> = {},
      ) => {
        const handler = handlers.get(path)
        expect(handler, `route ${path}`).toBeDefined()
        const res = await handler!({
          env,
          req: {
            raw: new Request(`https://app.example.com${path}`, { method: 'POST' }),
            json: async () => body,
            header: () => undefined,
          },
          json: (payload, status = 200) =>
            new Response(JSON.stringify(payload), {
              status,
              headers: { 'content-type': 'application/json' },
            }),
        })
        return {
          status: res.status,
          json: (await res.json()) as Record<string, unknown>,
        }
      }

      return { invoke, quotaEvents, telemetryEvents }
    }

    const full = await compileAndLoadRoutes(
      readFileSync(join(appDir, 'server', 'routes', 'extractors.ts'), 'utf8'),
      'full',
    )
    const transcriptOnly = await compileAndLoadRoutes(
      readFileSync(join(transcriptOnlyDir, 'server', 'routes', 'extractors.ts'), 'utf8'),
      'transcript-only',
    )

    const openaiBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input)

      if (u === 'https://api.openai.com/v1/chat/completions') {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
        openaiBodies.push({ url: u, body: parsed })
        return new Response(
          JSON.stringify({
            model: parsed.model,
            choices: [
              {
                message: {
                  content: JSON.stringify({ verdict: 'ok', tone: 'neutral' }),
                },
              },
            ],
            usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (u.includes('api.scrapecreators.com/v1/tiktok/video/comments')) {
        return new Response(
          JSON.stringify({
            success: true,
            comments: [{ cid: 'c99', text: 'Bare videoId worked!', digg_count: 5, reply_comment_total: 0 }],
            has_more: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (u.includes('api.scrapecreators.com/v2/tiktok/video?')) {
        return new Response(
          JSON.stringify({
            success: true,
            aweme_detail: {
              aweme_id: '7123456789012345678',
              desc: 'Resolved video caption',
              video: {
                duration: 30_000,
                cla_info: {
                  caption_infos: [
                    {
                      url: 'https://captions.example.com/auto.vtt',
                      lang: 'en',
                      is_auto_generated: true,
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (u === 'https://captions.example.com/missing.vtt') {
        return new Response('Not found', { status: 404 })
      }

      if (u === 'https://captions.example.com/en-manual.vtt' || u === 'https://captions.example.com/auto.vtt') {
        return new Response(
          'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nHello from multi-track WebVTT!\n',
          { status: 200, headers: { 'content-type': 'text/vtt' } },
        )
      }

      return new Response('unexpected url: ' + u, { status: 404 })
    })

    // A. P0-3: OPENAI_API_KEY-only analyze sends model === 'gpt-4o-mini' to OpenAI endpoint
    const openaiAnalyze = await full.invoke(
      '/api/extract/analyze',
      { text: 'Our coffee beans are freshly roasted.' },
      { OPENAI_API_KEY: 'sk-openai-only-test' },
    )
    expect(openaiAnalyze.status).toBe(200)
    expect(openaiAnalyze.json.ok).toBe(true)
    expect(openaiBodies).toHaveLength(1)
    expect(openaiBodies[0]!.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(openaiBodies[0]!.body.model).toBe('gpt-4o-mini')
    expect(full.quotaEvents.filter((e) => e.action === 'settle')).toHaveLength(1)

    // B. P2: /api/extract/video returns HTTP 400 (not 500) on invalid URL / unsupported protocol
    const badProtoVideo = await full.invoke('/api/extract/video', { url: 'javascript:alert(1)' })
    expect(badProtoVideo.status).toBe(400)
    expect(badProtoVideo.json.ok).toBe(false)
    expect(badProtoVideo.json.code).toBe('INVALID_REQUEST')

    const badFtpVideo = await full.invoke('/api/extract/video', { url: 'ftp://example.com/clip.mp4' })
    expect(badFtpVideo.status).toBe(400)
    expect(badFtpVideo.json.ok).toBe(false)

    // C. P2: /api/extract/comments allows bare { videoId } without requiring body.url
    const bareComments = await full.invoke(
      '/api/extract/comments',
      { videoId: '7123456789012345678', maxPages: 1 },
      { SCRAPECREATORS_API_KEY: 'sc-test-key' },
    )
    expect(bareComments.status).toBe(200)
    expect(bareComments.json.ok).toBe(true)
    expect((bareComments.json.data as { comments: Array<{ text: string }> }).comments[0]?.text).toBe(
      'Bare videoId worked!',
    )

    // D. P1-5: /api/extract/transcript forwards entire body.video (multi-track fallback + language + isAutoGenerated + durationSeconds)
    const multiTrackTranscript = await full.invoke('/api/extract/transcript', {
      video: {
        platform: 'tiktok',
        id: 'vid-multi',
        url: 'https://www.tiktok.com/@c/video/7123456789012345678',
        canonicalUrl: 'https://www.tiktok.com/@c/video/7123456789012345678',
        provider: 'test',
        durationSeconds: 42,
        captionTracks: [
          { url: 'https://captions.example.com/missing.vtt', language: 'es', isAutoGenerated: true },
          { url: 'https://captions.example.com/en-manual.vtt', language: 'en', isAutoGenerated: false },
        ],
      },
    })
    expect(multiTrackTranscript.status).toBe(200)
    expect(multiTrackTranscript.json.ok).toBe(true)
    expect(multiTrackTranscript.json.data).toMatchObject({
      status: 'available',
      source: 'captions',
      language: 'en',
      isAutoGenerated: false,
      durationSeconds: 42,
      text: 'Hello from multi-track WebVTT!',
    })

    // E. P1-5: /api/extract/transcript with video module auto-resolves bare { url }
    const autoResolvedTranscript = await full.invoke(
      '/api/extract/transcript',
      { url: 'https://www.tiktok.com/@creator/video/7123456789012345678' },
      { SCRAPECREATORS_API_KEY: 'sc-test-key' },
    )
    expect(autoResolvedTranscript.status).toBe(200)
    expect(autoResolvedTranscript.json.ok).toBe(true)
    expect(autoResolvedTranscript.json.data).toMatchObject({
      status: 'available',
      text: 'Hello from multi-track WebVTT!',
    })

    // F. P1-5: /api/extract/transcript WITHOUT video module rejects bare { url } with HTTP 400
    const bareUrlWithoutVideo = await transcriptOnly.invoke('/api/extract/transcript', {
      url: 'https://www.tiktok.com/@creator/video/7123456789012345678',
    })
    expect(bareUrlWithoutVideo.status).toBe(400)
    expect(bareUrlWithoutVideo.json.ok).toBe(false)
    expect(bareUrlWithoutVideo.json.code).toBe('INVALID_REQUEST')

    // G. P1-5: Soft failure (e.g. transcript unavailable / comments ok=false) releases quota and emits extractor_failed instead of charging!
    const settlesBefore = full.quotaEvents.filter((e) => e.action === 'settle').length
    const releasesBefore = full.quotaEvents.filter((e) => e.action === 'release').length
    const failedTelemetryBefore = full.telemetryEvents.filter(
      (e) => e.eventName === 'extractor_failed',
    ).length

    const softFailComments = await full.invoke(
      '/api/extract/comments',
      { videoId: '7123456789012345678' },
      {}, // No API keys -> comment extractor returns { ok: false, error: 'No compatible comment provider configured' }
    )
    expect(softFailComments.json.ok).toBe(false)
    expect(softFailComments.json.code).toBe('EXTRACTOR_FAILED')
    expect(full.quotaEvents.filter((e) => e.action === 'settle').length).toBe(settlesBefore)
    expect(full.quotaEvents.filter((e) => e.action === 'release').length).toBe(releasesBefore + 1)
    expect(
      full.telemetryEvents.filter((e) => e.eventName === 'extractor_failed').length,
    ).toBe(failedTelemetryBefore + 1)
  })

  it('P0-07: never settles quota when analysis lacks capability, unifies operation_id/attempt_id, and covers all 7 analyze lifecycle scenarios on a real generated project', async () => {
    const appDir = await initSampleApp('P0-07 Analyze Lifecycle')
    const addRes = await runCli([
      'project',
      'add',
      'extractor',
      '--modules',
      'analyze',
      '--dir',
      appDir,
      '--json',
    ])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    const routeSrc = readFileSync(join(appDir, 'server', 'routes', 'extractors.ts'), 'utf8')
    const extractorDistDir = resolve(PACKAGES_DIR, 'extractors', 'dist')
    const kitDistDir = resolve(PACKAGES_DIR, 'kit', 'dist')
    const coreDistDir = resolve(PACKAGES_DIR, 'core', 'dist')
    const zodPkgDir = resolve(PACKAGES_DIR, 'extractors', 'node_modules', 'zod')
    const zodEntryPath = existsSync(join(zodPkgDir, 'index.js'))
      ? join(zodPkgDir, 'index.js')
      : join(zodPkgDir, 'lib', 'index.mjs')

    const { DailyCostCircuitBreaker, InMemoryAtomicQuotaStore, QuotaLedger } = (await import(
      pathToFileURL(join(kitDistDir, 'usage.js')).href
    )) as {
      DailyCostCircuitBreaker: new (opts: { globalDailyCostCapUsd: number }) => {
        recordCost: (rec: Record<string, unknown>) => { inserted: boolean; dailySpendUsd: number }
        getRecords: () => ReadonlyArray<Record<string, unknown>>
      }
      InMemoryAtomicQuotaStore: new () => unknown
      QuotaLedger: new (store?: unknown) => {
        setLimit: (actorKey: string, feature: string, limit: number) => Promise<void>
        getBalance: (
          actorKey: string,
          feature: string,
        ) => Promise<{ limit: number; used: number; reserved: number } | null>
        reserve: (input: {
          operationId: string
          actorKey: string
          feature: string
          amount: number
        }) => Promise<{ status: string; actorKey: string; feature: string }>
        settle: (operationId: string) => Promise<{ status: string }>
        release: (operationId: string, reason?: string) => Promise<{ status: string }>
      }
    }

    const checkDir = makeTempDir('aisaas-p007-ext-')
    const generatedCopy = join(checkDir, 'extractors.ts')
    const honoAmbient = join(checkDir, 'hono.d.ts')
    writeFileSync(generatedCopy, routeSrc, 'utf8')
    writeFileSync(
      honoAmbient,
      `declare module 'hono' {
  export interface Context<E = unknown> {
    env: E extends { Bindings?: infer B } ? B : unknown
    req: {
      raw: Request
      json(): Promise<unknown>
      header(name: string): string | undefined
    }
    json(data: unknown, status?: number): Response
  }
  export class Hono<E = unknown> {
    post(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
  }
}
`,
      'utf8',
    )

    const program = ts.createProgram([generatedCopy, honoAmbient], {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noUnusedLocals: true,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: WORKSPACE_ROOT,
      paths: {
        '@aisaaskit/extractors': [join(extractorDistDir, 'index.d.ts')],
        '@aisaaskit/extractors/*': [join(extractorDistDir, '*.d.ts')],
        '@aisaaskit/kit/*': [join(kitDistDir, '*.d.ts')],
        '@aisaaskit/core': [join(coreDistDir, 'index.d.ts')],
        zod: [join(zodPkgDir, 'index.d.ts')],
      },
    })
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file?.fileName === generatedCopy)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    expect(diagnostics).toEqual([])

    const transpiled = ts.transpileModule(routeSrc, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    const rewrittenJs = transpiled
      .replace(
        /from\s+['"]@aisaaskit\/extractors\/([a-z-]+)['"]/g,
        (_m, sub: string) => `from '${pathToFileURL(join(extractorDistDir, `${sub}.js`)).href}'`,
      )
      .replace(
        /from\s+['"]@aisaaskit\/kit\/([a-z-]+)['"]/g,
        (_m, sub: string) => `from '${pathToFileURL(join(kitDistDir, `${sub}.js`)).href}'`,
      )
      .replace(/from\s+['"]zod['"]/g, `from '${pathToFileURL(zodEntryPath).href}'`)

    const runtimeFile = join(checkDir, 'extractors.p007.mjs')
    writeFileSync(runtimeFile, rewrittenJs, 'utf8')
    const runtimeMod = (await import(pathToFileURL(runtimeFile).href)) as {
      registerExtractorRoutes: (app: unknown, hooks?: Record<string, unknown>) => void
    }

    const createHarness = (opts?: {
      sharedLedger?: InstanceType<typeof QuotaLedger>
      analyzeRules?: Array<{
        id: string
        severity: 'critical' | 'high' | 'medium' | 'low' | 'info'
        pattern?: RegExp
        message: string
      }>
    }) => {
      const ledger = opts?.sharedLedger ?? new QuotaLedger(new InMemoryAtomicQuotaStore())
      const breaker = new DailyCostCircuitBreaker({ globalDailyCostCapUsd: 100 })
      const quotaLog: Array<{ action: 'reserve' | 'settle' | 'release'; op: string; reason?: string }> = []
      const usageLog: Array<Record<string, unknown>> = []
      const wrappedLedger = {
        async reserve(input: { operationId: string; actorKey: string; feature: string; amount: number }) {
          quotaLog.push({ action: 'reserve', op: input.operationId })
          return ledger.reserve(input)
        },
        async settle(operationId: string) {
          quotaLog.push({ action: 'settle', op: operationId })
          return ledger.settle(operationId)
        },
        async release(operationId: string, reason?: string) {
          quotaLog.push({ action: 'release', op: operationId, reason })
          return ledger.release(operationId, reason)
        },
      }

      const handlers = new Map<
        string,
        (c: {
          env: Record<string, string | undefined>
          req: {
            raw: Request
            json: () => Promise<unknown>
            header: (name: string) => string | undefined
          }
          json: (payload: unknown, status?: number) => Response
        }) => Promise<Response>
      >()

      runtimeMod.registerExtractorRoutes(
        {
          post(path: string, handler: typeof handlers extends Map<string, infer H> ? H : never) {
            handlers.set(path, handler)
          },
        },
        {
          quotaLedger: wrappedLedger,
          resolveActorKey: () => 'actor-p007',
          ...(opts?.analyzeRules ? { analyzeRules: opts.analyzeRules } : {}),
          onUsage(event: Record<string, unknown>) {
            usageLog.push(event)
            breaker.recordCost({
              project_id: 'p007-app',
              env: 'sandbox',
              operation_id: String(event.operation_id),
              attempt_id: String(event.attempt_id),
              actor_key: 'actor-p007',
              feature: 'extract.analyze',
              provider: String(event.provider),
              model: String(event.model ?? event.provider),
              tokens_in: Number(event.tokens_in ?? 0),
              tokens_out: Number(event.tokens_out ?? 0),
              cost_usd: Number(event.cost_usd ?? 0),
              latency_ms: Number(event.latency_ms ?? 0),
              ok: Boolean(event.ok),
              error_code: (event.error_code as string | null | undefined) ?? null,
              schema_ok: Boolean(event.schema_ok),
              guardrail_passed: Boolean(event.guardrail_passed),
              occurred_at: String(event.occurred_at),
            })
          },
        },
      )

      const invoke = async (
        body: Record<string, unknown>,
        env: Record<string, string | undefined> = {},
        headers: Record<string, string> = {},
      ) => {
        const handler = handlers.get('/api/extract/analyze')!
        const lowerHeaders = new Map(
          Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
        )
        const res = await handler({
          env,
          req: {
            raw: new Request('https://app.example.com/api/extract/analyze', { method: 'POST' }),
            json: async () => body,
            header: (name) => lowerHeaders.get(name.toLowerCase()),
          },
          json: (payload, status = 200) =>
            new Response(JSON.stringify(payload), {
              status,
              headers: { 'content-type': 'application/json' },
            }),
        })
        return {
          status: res.status,
          json: (await res.json()) as Record<string, unknown>,
        }
      }

      return { ledger, breaker, quotaLog, usageLog, invoke }
    }

    // 1. No capability (no LLM keys, no rules) -> 503 CAPABILITY_MISSING, releases quota, 0 settles, 0 cost records
    const h1 = createHarness()
    await h1.ledger.setLimit('actor-p007', 'extract.analyze', 10)
    const noCapRes = await h1.invoke({ text: 'Analyze this copy' }, {})
    expect(noCapRes.status).toBe(503)
    expect(noCapRes.json.ok).toBe(false)
    expect(noCapRes.json.code).toBe('CAPABILITY_MISSING')
    expect(noCapRes.json.missing_capabilities).toEqual(['llmProvider', 'rules'])
    expect((noCapRes.json.data as Record<string, unknown>).operationId).toBe(
      noCapRes.json.operation_id,
    )
    expect(h1.quotaLog.map((e) => e.action)).toEqual(['reserve', 'release'])
    expect(await h1.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 0,
      reserved: 0,
    })
    expect(h1.usageLog).toHaveLength(0)

    // 2. Explicit rules configured & executed with 0 hits -> 200 ok, settles ONCE, unified ext_* operation_id + att_* attempt_id
    const h2 = createHarness({
      analyzeRules: [
        {
          id: 'PROHIBITED_CURE',
          severity: 'critical',
          pattern: /\bcures\s+cancer\b/i,
          message: 'Disease cure claim not allowed.',
        },
      ],
    })
    await h2.ledger.setLimit('actor-p007', 'extract.analyze', 10)
    const rulesZeroRes = await h2.invoke({ text: 'Gentle botanical hand cream.' }, {})
    expect(rulesZeroRes.status).toBe(200)
    expect(rulesZeroRes.json.ok).toBe(true)
    const rulesOpId = String(rulesZeroRes.json.operation_id)
    expect(rulesOpId).toMatch(/^ext_/)
    expect(rulesZeroRes.json.data).toMatchObject({
      ok: true,
      deliverable: true,
      executionMode: 'rules_only',
      rulesEvaluated: 1,
      ruleHits: [],
      operationId: rulesOpId,
    })
    expect(h2.quotaLog.map((e) => e.action)).toEqual(['reserve', 'settle'])
    expect(await h2.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 1,
      reserved: 0,
    })
    expect(h2.usageLog).toHaveLength(1)
    expect(h2.usageLog[0]?.operation_id).toBe(rulesOpId)
    expect(String(h2.usageLog[0]?.attempt_id)).toMatch(/^att_/)

    // 3. Model timeout -> 504, releases quota, used=0, cost event shares ext_* operation_id
    vi.stubGlobal('fetch', async () => {
      throw new DOMException('The operation timed out', 'TimeoutError')
    })
    const h3 = createHarness()
    await h3.ledger.setLimit('actor-p007', 'extract.analyze', 10)
    const timeoutRes = await h3.invoke(
      { text: 'Timeout scenario' },
      { OPENROUTER_API_KEY: 'or-test-key' },
    )
    expect(timeoutRes.status).toBe(504)
    expect(timeoutRes.json.ok).toBe(false)
    expect(timeoutRes.json.code).toBe('LLM_TIMEOUT')
    expect(h3.quotaLog.map((e) => e.action)).toEqual(['reserve', 'release'])
    expect(await h3.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 0,
      reserved: 0,
    })
    expect(h3.usageLog).toHaveLength(1)
    expect(h3.usageLog[0]?.operation_id).toBe(timeoutRes.json.operation_id)
    expect(h3.usageLog[0]?.ok).toBe(false)

    // 4. Schema/format error (invalid JSON) -> 502, releases quota, actual vendor cost STILL recorded under ext_*
    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({
          model: 'openai/gpt-4o-mini',
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
          choices: [{ message: { content: 'definitely not json' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const h4 = createHarness()
    await h4.ledger.setLimit('actor-p007', 'extract.analyze', 10)
    const badFormatRes = await h4.invoke(
      { text: 'Bad format scenario' },
      { OPENROUTER_API_KEY: 'or-test-key' },
    )
    expect(badFormatRes.status).toBe(502)
    expect(badFormatRes.json.ok).toBe(false)
    expect(badFormatRes.json.code).toBe('INVALID_JSON')
    expect(h4.quotaLog.map((e) => e.action)).toEqual(['reserve', 'release'])
    expect(await h4.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 0,
      reserved: 0,
    })
    expect(h4.usageLog).toHaveLength(1)
    expect(h4.usageLog[0]?.operation_id).toBe(badFormatRes.json.operation_id)
    expect(Number(h4.usageLog[0]?.cost_usd)).toBeGreaterThan(0)
    expect(h4.breaker.getRecords()).toHaveLength(1)

    // 5. Valid fallback (OpenRouter fails 503 -> OpenAI succeeds) -> BOTH attempts share ext_* operation_id with DISTINCT attempt_ids, settles ONCE
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes('openrouter.ai')) {
        return new Response('overloaded', { status: 503 })
      }
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
          choices: [{ message: { content: JSON.stringify({ summary: 'Fallback ok' }) } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const h5 = createHarness()
    await h5.ledger.setLimit('actor-p007', 'extract.analyze', 10)
    const fallbackRes = await h5.invoke(
      { text: 'Fallback provider scenario' },
      { OPENROUTER_API_KEY: 'or-key', OPENAI_API_KEY: 'sk-key' },
    )
    expect(fallbackRes.status).toBe(200)
    expect(fallbackRes.json.ok).toBe(true)
    const fbOpId = String(fallbackRes.json.operation_id)
    expect((fallbackRes.json.data as Record<string, unknown>).operationId).toBe(fbOpId)
    expect(h5.usageLog).toHaveLength(2)
    expect(h5.usageLog[0]?.operation_id).toBe(fbOpId)
    expect(h5.usageLog[1]?.operation_id).toBe(fbOpId)
    expect(h5.usageLog[0]?.attempt_id).not.toBe(h5.usageLog[1]?.attempt_id)
    expect(h5.breaker.getRecords()).toHaveLength(2)
    expect(h5.quotaLog.filter((e) => e.action === 'settle')).toHaveLength(1)
    expect(await h5.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 1,
      reserved: 0,
    })

    // 6. Retry success (attempt 1 times out & releases; attempt 2 retries with SAME Idempotency-Key & succeeds -> settles ONCE, distinct attempt_ids)
    let retryCalls = 0
    vi.stubGlobal('fetch', async () => {
      retryCalls += 1
      if (retryCalls === 1) {
        throw new DOMException('Timed out', 'TimeoutError')
      }
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 45, completion_tokens: 15, total_tokens: 60 },
          choices: [{ message: { content: JSON.stringify({ summary: 'Retry succeeded' }) } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const h6 = createHarness()
    await h6.ledger.setLimit('actor-p007', 'extract.analyze', 10)
    const retry1 = await h6.invoke(
      { text: 'Retry payload' },
      { OPENAI_API_KEY: 'sk-key' },
      { 'Idempotency-Key': 'ext_retry_op_001' },
    )
    expect(retry1.status).toBe(504)
    expect(retry1.json.ok).toBe(false)
    expect(await h6.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 0,
      reserved: 0,
    })

    const retry2 = await h6.invoke(
      { text: 'Retry payload' },
      { OPENAI_API_KEY: 'sk-key' },
      { 'Idempotency-Key': 'ext_retry_op_001' },
    )
    expect(retry2.status).toBe(200)
    expect(retry2.json.ok).toBe(true)
    expect(retry2.json.operation_id).toBe('ext_retry_op_001')
    expect(await h6.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 1,
      reserved: 0,
    })
    expect(h6.usageLog).toHaveLength(2)
    expect(h6.usageLog[0]?.operation_id).toBe('ext_retry_op_001')
    expect(h6.usageLog[1]?.operation_id).toBe('ext_retry_op_001')
    expect(h6.usageLog[0]?.attempt_id).not.toBe(h6.usageLog[1]?.attempt_id)
    expect(h6.breaker.getRecords()).toHaveLength(2)

    // 7. Duplicate submission (same Idempotency-Key on warm instance AND on cold instance sharing QuotaLedger -> settles AT MOST ONCE, LLM called ONCE)
    let dupProviderCalls = 0
    vi.stubGlobal('fetch', async () => {
      dupProviderCalls += 1
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
          choices: [{ message: { content: JSON.stringify({ summary: 'Delivered once' }) } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const sharedLedger = new QuotaLedger(new InMemoryAtomicQuotaStore())
    await sharedLedger.setLimit('actor-p007', 'extract.analyze', 10)
    const h7Warm = createHarness({ sharedLedger })
    const h7Cold = createHarness({ sharedLedger })

    const firstDeliver = await h7Warm.invoke(
      { text: 'Idempotent payload' },
      { OPENAI_API_KEY: 'sk-key' },
      { 'Idempotency-Key': 'ext_dup_op_001' },
    )
    expect(firstDeliver.status).toBe(200)
    expect(firstDeliver.json.ok).toBe(true)
    expect(firstDeliver.json.duplicate).toBeUndefined()
    expect(dupProviderCalls).toBe(1)

    // Warm duplicate replay
    const warmDup = await h7Warm.invoke(
      { text: 'Idempotent payload' },
      { OPENAI_API_KEY: 'sk-key' },
      { 'Idempotency-Key': 'ext_dup_op_001' },
    )
    expect(warmDup.status).toBe(200)
    expect(warmDup.json.ok).toBe(true)
    expect(warmDup.json.duplicate).toBe(true)
    expect(warmDup.json.operation_id).toBe('ext_dup_op_001')
    expect(dupProviderCalls).toBe(1)

    // Cold instance duplicate replay against shared QuotaLedger
    const coldDup = await h7Cold.invoke(
      { text: 'Idempotent payload' },
      { OPENAI_API_KEY: 'sk-key' },
      { 'Idempotency-Key': 'ext_dup_op_001' },
    )
    expect(coldDup.status).toBe(200)
    expect(coldDup.json.ok).toBe(true)
    expect(coldDup.json.duplicate).toBe(true)
    expect(coldDup.json.already_settled).toBe(true)
    expect(dupProviderCalls).toBe(1)

    // Quota settled AT MOST ONCE across original + warm duplicate + cold duplicate
    expect(await sharedLedger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 1,
      reserved: 0,
    })
    expect(h7Warm.quotaLog.filter((e) => e.action === 'settle')).toHaveLength(1)
    expect(h7Cold.quotaLog.filter((e) => e.action === 'settle')).toHaveLength(0)

    // Also verify cold duplicate replay AFTER a retry settled ('ext_retry_op_001')
    const h6Cold = createHarness({ sharedLedger: h6.ledger })
    const postRetryColdDup = await h6Cold.invoke(
      { text: 'Retry payload' },
      { OPENAI_API_KEY: 'sk-key' },
      { 'Idempotency-Key': 'ext_retry_op_001' },
    )
    expect(postRetryColdDup.status).toBe(200)
    expect(postRetryColdDup.json.ok).toBe(true)
    expect(postRetryColdDup.json.duplicate).toBe(true)
    expect(postRetryColdDup.json.already_settled).toBe(true)
    expect(await h6.ledger.getBalance('actor-p007', 'extract.analyze')).toMatchObject({
      used: 1,
      reserved: 0,
    })
  })
})
