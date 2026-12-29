import { execSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { auditTemplateMigrationDrift, extractSqlSchemaObjects } from '../services/project/index.js'
import { inspectStalePublicStaticAssets } from '../services/project/deploy/index.js'
import { compileAppGraph } from '../services/project/graph.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const CLI_DIR = resolve(__dirname, '..', '..')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function initSampleApp(name = 'Soak Hardening Demo'): Promise<string> {
  const root = makeTempDir('aisaas-v0218-soak-')
  const appDir = join(root, 'soak-demo')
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

function linkWorkspaceNodeModules(appDir: string): void {
  const nmDir = join(appDir, 'node_modules')
  const scopeDir = join(nmDir, '@aisaaskit')
  mkdirSync(scopeDir, { recursive: true })
  symlinkSync(resolve(REPO_ROOT, 'packages', 'core'), join(scopeDir, 'core'), 'dir')
  symlinkSync(resolve(REPO_ROOT, 'packages', 'kit'), join(scopeDir, 'kit'), 'dir')
  symlinkSync(resolve(REPO_ROOT, 'packages', 'agent'), join(scopeDir, 'agent'), 'dir')

  // Link direct runtime/type deps used by server/agent.ts & tests/agent.eval.ts
  for (const dep of ['hono', 'zod']) {
    const candidates = [
      resolve(REPO_ROOT, 'packages', 'kit', 'node_modules', dep),
      resolve(CLI_DIR, 'node_modules', dep),
      resolve(REPO_ROOT, 'node_modules', dep),
    ]
    const found = candidates.find((p) => existsSync(p))
    if (found && !existsSync(join(nmDir, dep))) {
      symlinkSync(found, join(nmDir, dep), 'dir')
    }
  }

  // Link @types/node for strict tsc --noEmit on tests/agent.eval.ts
  const typesNodeCandidates = [
    resolve(CLI_DIR, 'node_modules', '@types', 'node'),
    resolve(REPO_ROOT, 'node_modules', '@types', 'node'),
  ]
  const foundTypesNode = typesNodeCandidates.find((p) => existsSync(p))
  if (foundTypesNode) {
    mkdirSync(join(nmDir, '@types'), { recursive: true })
    if (!existsSync(join(nmDir, '@types', 'node'))) {
      symlinkSync(foundTypesNode, join(nmDir, '@types', 'node'), 'dir')
    }
  }
}

describe('v0.2.18 soak-lab hardening (5 critical CLI tickets)', () => {
  describe('TK-da52034872fe & TK-0cb6023cf77a: Agent scaffold visitor isolation, zero casts, and E2E compile/run', () => {
    it('scaffolds public/js/agent-chat.js sending X-Visitor-Id + X-AISaaS-QA on all endpoints and server/agent.ts with strict actor isolation and zero as-never casts', async () => {
      const appDir = await initSampleApp()
      const addRes = await runCli([
        'project',
        'add',
        'agent',
        '--with-sandbox',
        '--dir',
        appDir,
        '--json',
      ])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      const agentServerPath = join(appDir, 'server', 'agent.ts')
      const agentServerSrc = readFileSync(agentServerPath, 'utf8')
      const agentEvalPath = join(appDir, 'tests', 'agent.eval.ts')
      const agentEvalSrc = readFileSync(agentEvalPath, 'utf8')
      const agentChatTsxPath = join(appDir, 'web', 'src', 'components', 'AgentChat.tsx')
      const agentChatTsxSrc = readFileSync(agentChatTsxPath, 'utf8')

      // Zero `as never` casts in scaffolded server/agent.ts and tests/agent.eval.ts
      expect(agentServerSrc).not.toContain('as never')
      expect(agentEvalSrc).not.toContain('as never')

      // Never falls back to shared 'default' or 'anonymous' actor buckets
      expect(agentServerSrc).not.toContain("|| 'default'")
      expect(agentServerSrc).not.toContain("?? 'anonymous'")
      expect(agentServerSrc).toContain('anon_${crypto.randomUUID()}')
      expect(agentServerSrc).toContain('^(?:v_|visitor-)[a-zA-Z0-9_-]{6,64}$')

      // React AgentChat.tsx visitor & QA isolation checks
      expect(agentChatTsxSrc).toContain('aisaas_visitor_id')
      expect(agentChatTsxSrc).toContain('aisaasVisitor')
      expect(agentChatTsxSrc).toContain('X-Visitor-Id')
      expect(agentChatTsxSrc).toContain('X-AISaaS-QA')
      expect(agentChatTsxSrc).toContain('aisaas_qa')

      // Link local workspace packages so we can E2E typecheck server/agent.ts + tests/agent.eval.ts AND execute tests/agent.eval.ts
      linkWorkspaceNodeModules(appDir)

  // Typecheck scaffolded server/agent.ts and tests/agent.eval.ts with strict tsc --noEmit
      // Provide minimal ambient Hono types if hono is not installed in the monorepo workspace
      if (!existsSync(join(appDir, 'node_modules', 'hono'))) {
        const honoStubDir = join(appDir, 'node_modules', 'hono')
        mkdirSync(honoStubDir, { recursive: true })
        writeFileSync(
          join(honoStubDir, 'package.json'),
          JSON.stringify({ name: 'hono', version: '4.0.0', types: './index.d.ts' }),
          'utf8',
        )
        writeFileSync(
          join(honoStubDir, 'index.d.ts'),
          `export interface Context<E extends { Bindings?: object } = { Bindings?: object }> {
  env: E['Bindings']
  req: { raw: Request }
  executionCtx?: { waitUntil?(p: Promise<unknown>): void }
}
export class Hono<E extends { Bindings?: object } = { Bindings?: object }> {
  get(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
  post(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
  all(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
}
`,
          'utf8',
        )
      }

      const tsconfigEvalPath = join(appDir, 'tsconfig.soak-check.json')
      writeFileSync(
        tsconfigEvalPath,
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
              strict: true,
              noEmit: true,
              skipLibCheck: true,
              types: ['node'],
            },
            include: ['server/agent.ts', 'tests/agent.eval.ts'],
          },
          null,
          2,
        ),
        'utf8',
      )

      const tscBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsc')
      const tscRun = spawnSync(tscBin, ['-p', tsconfigEvalPath], {
        cwd: appDir,
        encoding: 'utf8',
      })
      expect(tscRun.status, `tsc failed:\n${tscRun.stdout}\n${tscRun.stderr}`).toBe(0)

      // Runtime test of resolveAgentActorKey priority (authenticated account > validated X-Visitor-Id > per-request anon_<uuid>)
      const actorProbeScript = join(appDir, 'tests', 'actor-probe.ts')
      writeFileSync(
        actorProbeScript,
        `import { resolveAgentActorKey } from '../server/agent.ts'
const reqWithVisitor = new Request('https://example.test/api/agent/chat', {
  headers: { 'x-visitor-id': 'v_abc123456789' },
})
const reqWithUuid = new Request('https://example.test/api/agent/chat', {
  headers: { 'x-visitor-id': '550e8400-e29b-41d4-a716-446655440000' },
})
const reqWithInvalid = new Request('https://example.test/api/agent/chat', {
  headers: { 'x-visitor-id': 'default' },
})
const reqNoHeader = new Request('https://example.test/api/agent/chat')

const fromSession = await resolveAgentActorKey({}, reqWithVisitor, {
  getSession: async () => ({ accountId: 'user_42' }),
})
const fromVisitor = await resolveAgentActorKey({}, reqWithVisitor)
const fromUuid = await resolveAgentActorKey({}, reqWithUuid)
const fromInvalid1 = await resolveAgentActorKey({}, reqWithInvalid)
const fromInvalid2 = await resolveAgentActorKey({}, reqWithInvalid)
const fromNone1 = await resolveAgentActorKey({}, reqNoHeader)
const fromNone2 = await resolveAgentActorKey({}, reqNoHeader)

process.stdout.write(JSON.stringify({
  fromSession,
  fromVisitor,
  fromUuid,
  fromInvalid1,
  fromInvalid2,
  fromNone1,
  fromNone2,
}))
`,
        'utf8',
      )
      const probeRun = spawnSync(process.execPath, [actorProbeScript], {
        cwd: appDir,
        encoding: 'utf8',
      })
      expect(probeRun.status, `actor probe failed:\n${probeRun.stderr}`).toBe(0)
      const probeData = JSON.parse(probeRun.stdout) as Record<string, string | undefined>
      expect(probeData.fromSession).toBe('acct_user_42')
      // Security hardening (B05 R2): unsigned X-Visitor-Id headers are never trusted as actor keys;
      // unauthenticated requests return undefined so createAgentHandlers binds HttpOnly aisaas_agent_sid cookie.
      expect(probeData.fromVisitor).toBeUndefined()
      expect(probeData.fromUuid).toBeUndefined()
      expect(probeData.fromInvalid1).toBeUndefined()
      expect(probeData.fromInvalid2).toBeUndefined()
      expect(probeData.fromNone1).toBeUndefined()
      expect(probeData.fromNone2).toBeUndefined()

      // E2E run of scaffolded tests/agent.eval.ts via `aisaas ai eval run --json`
      const evalRunRes = await runCli([
        'console', 'ai',
        'eval',
        'run',
        '--dir',
        appDir,
        '--json',
      ])
      expect(evalRunRes.exitCode, `agent eval run failed:\n${evalRunRes.stdout}\n${evalRunRes.stderr}`).toBe(
        EXIT_CODES.OK,
      )
      const evalEnv = CliEnvelopeSchema.parse(JSON.parse(evalRunRes.stdout))
      expect(evalEnv.ok).toBe(true)
      expect(evalEnv.verdict).toBe('passed')
      const evalData = evalEnv.data as {
        verdict: string
        report: {
          totals: { total: number; passed: number; failed: number }
          canary: { total: number; killed: number; survived: number; valid: boolean }
        }
      }
      expect(evalData.verdict).toBe('passed')
      expect(evalData.report.totals).toMatchObject({ total: 2, passed: 2, failed: 0 })
      expect(evalData.report.canary).toMatchObject({ total: 1, killed: 1, survived: 0, valid: true })
    }, 120_000)
  })

  describe('TK-a295d4e62d9a: optional agent services do not fail env diff', () => {
    it('marks optional agent env vars with # optional in .dev.vars.example and treats them as optional_keys in env diff while keeping AI_GATEWAY_URL + AI_API_KEY required', async () => {
      const appDir = await initSampleApp()
      const addRes = await runCli([
        'project',
        'add',
        'agent',
        '--with-sandbox',
        '--dir',
        appDir,
        '--json',
      ])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      const examplePath = join(appDir, '.dev.vars.example')
      const exampleSrc = readFileSync(examplePath, 'utf8')
      expect(exampleSrc).toMatch(/^MCP_SERVER_URL=.*#\s*optional/m)
      expect(exampleSrc).toMatch(/^MCP_SERVERS_JSON=.*#\s*optional/m)
      expect(exampleSrc).toMatch(/^AGENT_SKILLS_JSON=.*#\s*optional/m)
      expect(exampleSrc).toMatch(/^SANDBOX_URL=.*#\s*optional/m)
      expect(exampleSrc).toMatch(/^SANDBOX_API_KEY=.*#\s*optional/m)
      expect(exampleSrc).toMatch(/^AI_MODEL=.*#\s*optional/m)

      // Also declare CF_AI_GATEWAY_ACCOUNT_ID and CF_AI_GATEWAY_ID in .dev.vars.example
      writeFileSync(
        examplePath,
        `${exampleSrc}CF_AI_GATEWAY_ACCOUNT_ID= # optional\nCF_AI_GATEWAY_ID= # optional\n`,
        'utf8',
      )

      // 1. Configure ONLY AI_GATEWAY_URL + AI_API_KEY in .dev.vars -> in_sync: true
      writeFileSync(
        join(appDir, '.dev.vars'),
        'AI_GATEWAY_URL=https://gateway.example.test/v1\nAI_API_KEY=test-key-123\n',
        'utf8',
      )

      const diffOk = await runCli(['project', 'env', 'diff', '--env', 'local', '--dir', appDir, '--json'])
      expect(diffOk.exitCode).toBe(EXIT_CODES.OK)
      const diffOkData = JSON.parse(diffOk.stdout).data as {
        in_sync: boolean
        missing_keys: string[]
        required_keys: string[]
        optional_keys: string[]
        optional_missing_keys: string[]
      }
      expect(diffOkData.in_sync).toBe(true)
      expect(diffOkData.missing_keys).toEqual([])
      expect(diffOkData.required_keys).toEqual(
        expect.arrayContaining(['AI_GATEWAY_URL', 'AI_API_KEY']),
      )
      expect(diffOkData.optional_keys).toEqual([
        'AGENT_SKILLS_JSON',
        'AI_MODEL',
        'CF_AI_GATEWAY_ACCOUNT_ID',
        'CF_AI_GATEWAY_ID',
        'MCP_SERVERS_JSON',
        'MCP_SERVER_URL',
        'SANDBOX_API_KEY',
        'SANDBOX_URL',
      ])
      expect(diffOkData.optional_missing_keys).toEqual([
        'AGENT_SKILLS_JSON',
        'AI_MODEL',
        'CF_AI_GATEWAY_ACCOUNT_ID',
        'CF_AI_GATEWAY_ID',
        'MCP_SERVERS_JSON',
        'MCP_SERVER_URL',
        'SANDBOX_API_KEY',
        'SANDBOX_URL',
      ])

      // 2. Removing AI_API_KEY fails in_sync (required keys still enforced)
      writeFileSync(
        join(appDir, '.dev.vars'),
        'AI_GATEWAY_URL=https://gateway.example.test/v1\n',
        'utf8',
      )
      const diffMissingReq = await runCli(['project', 'env', 'diff',
        '--env',
        'local',
        '--dir',
        appDir,
        '--json',
      ])
      expect(diffMissingReq.exitCode).toBe(EXIT_CODES.OK)
      const diffMissingData = JSON.parse(diffMissingReq.stdout).data as {
        in_sync: boolean
        missing_keys: string[]
      }
      expect(diffMissingData.in_sync).toBe(false)
      expect(diffMissingData.missing_keys).toContain('AI_API_KEY')
    })
  })

  describe('TK-f2c2e1402f82: AppGraph parses Hono app.on string and array route overloads', () => {
    it('emits action nodes for every path in app.on([methods], [paths], handler) and app.on(method, path, handler)', async () => {
      const dir = makeTempDir('aisaas-graph-app-on-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default { projectId: 'hono-on-demo' }\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'agent.ts'),
        `import { Hono } from 'hono'
const app = new Hono()

app.on(
  ['POST', 'GET'],
  ['/api/agent/chat', '/api/agent/approve', '/api/agent/sessions/:id'],
  async (c) => c.json({ ok: true }),
)

app.on('POST', '/api/agent/ping', async (c) => c.json({ pong: true }))

app.on('DELETE', ['/api/agent/cache', '/api/agent/temp'], async (c) => c.json({ cleared: true }))

export default app
`,
        'utf8',
      )

      const graph = compileAppGraph(dir)
      const actionNodes = graph.nodes.filter((n) => n.kind === 'action')
      const byId = new Map(actionNodes.map((n) => [n.id, n]))

      expect(byId.get('action:agent_chat')?.meta.http).toBe('GET|POST /api/agent/chat')
      expect(byId.get('action:agent_approve')?.meta.http).toBe('GET|POST /api/agent/approve')
      expect(byId.get('action:agent_sessions_id')?.meta.http).toBe(
        'GET|POST /api/agent/sessions/:id',
      )
      expect(byId.get('action:agent_ping')?.meta.http).toBe('POST /api/agent/ping')
      expect(byId.get('action:agent_cache')?.meta.http).toBe('DELETE /api/agent/cache')
      expect(byId.get('action:agent_temp')?.meta.http).toBe('DELETE /api/agent/temp')
    })
  })

  describe('TK-23992d32b525: deploy plan / push / verify fail closed on stale public/ static assets', () => {
    it('blocks deploy plan & deploy push with STALE_STATIC_ASSETS when public/js/agent-chat.js differs from web/dist/js/agent-chat.js and prevents bundle_match: true', async () => {
      const appDir = await initSampleApp()

      // Configure wrangler.jsonc assets.directory -> ./web/dist
      const wranglerPath = join(appDir, 'wrangler.jsonc')
      const wranglerRaw = readFileSync(wranglerPath, 'utf8')
      writeFileSync(
        wranglerPath,
        wranglerRaw
          .replace('"directory": "./dist"', '"directory": "./web/dist"')
          .replace('sandbox-soak-hardening-demo-d1', '12345678-aaaa-bbbb-cccc-1234567890ab'),
        'utf8',
      )

      // Mirror all public/ files into web/dist/ + add agent-chat.js
      const publicDir = join(appDir, 'public')
      const webDistDir = join(appDir, 'web', 'dist')
      mkdirSync(join(publicDir, 'js'), { recursive: true })
      mkdirSync(join(webDistDir, 'js'), { recursive: true })
      mkdirSync(join(webDistDir, '_astro'), { recursive: true })

      writeFileSync(
        join(webDistDir, 'index.html'),
        '<!doctype html><html><head><link rel="stylesheet" href="/_astro/app.ABC123.css"></head><body><script type="module" src="/js/agent-chat.js"></script></body></html>',
        'utf8',
      )
      writeFileSync(join(webDistDir, '_astro', 'app.ABC123.css'), 'body{color:#111}', 'utf8')

      // Copy existing public files cleanly to web/dist
      const copyMatching = (rel: string) => {
        const src = join(publicDir, rel)
        if (existsSync(src)) {
          const dst = join(webDistDir, rel)
          mkdirSync(dirname(dst), { recursive: true })
          writeFileSync(dst, readFileSync(src))
        }
      }
      for (const rel of [
        'favicon.svg',
        'llms.txt',
        'og-image.svg',
        'preview-placeholder.svg',
        '_headers',
        'robots.txt',
        'sitemap.xml',
        'js/account-page.js',
        'js/billing-page.js',
        'js/login-page.js',
        'js/nav-auth.js',
        'js/paddle-pay.js',
        'js/pricing-page.js',
      ]) {
        copyMatching(rel)
      }

      // Write mismatched agent-chat.js in public/ vs web/dist/
      writeFileSync(
        join(publicDir, 'js', 'agent-chat.js'),
        'export const version = "v2-fresh-visitor-id";\n',
        'utf8',
      )
      writeFileSync(
        join(webDistDir, 'js', 'agent-chat.js'),
        'export const version = "v1-stale";\n',
        'utf8',
      )

      // 1. deploy plan fails closed with STALE_STATIC_ASSETS
      const stalePlan = await runCli([
        'project', 'deploy',
        'plan',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--json',
      ])
      expect(stalePlan.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const staleEnv = CliEnvelopeSchema.parse(JSON.parse(stalePlan.stdout))
      expect(staleEnv.ok).toBe(false)
      expect(staleEnv.error?.code).toBe('STALE_STATIC_ASSETS')
      expect(staleEnv.error?.hint).toContain('Run npm run build before project deploy plan')
      const staleData = staleEnv.data as {
        assets_dir: string
        stale_assets: Array<{
          path: string
          reason: string
          source_sha256: string
          dist_sha256: string | null
        }>
      }
      expect(staleData.assets_dir).toBe('web/dist')
      expect(staleData.stale_assets).toHaveLength(1)
      expect(staleData.stale_assets[0]).toMatchObject({
        path: 'js/agent-chat.js',
        reason: 'hash_mismatch',
      })
      expect(staleData.stale_assets[0]!.source_sha256).not.toBe(
        staleData.stale_assets[0]!.dist_sha256,
      )

      // 2. deploy verify NEVER allows bundle_match: true when public/js/agent-chat.js is stale
      const server = createServer((req, res) => {
        if (req.url === '/api/health') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (req.url === '/') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html')
          res.end(
            '<!doctype html><link rel="stylesheet" href="/_astro/app.ABC123.css"><script type="module" src="/js/agent-chat.js"></script>',
          )
          return
        }
        res.statusCode = 200
        res.end('ok')
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
      const port = (server.address() as { port: number }).port
      try {
        const verifyStale = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          `http://127.0.0.1:${port}`,
          '--dir',
          appDir,
          '--json',
        ])
        expect(verifyStale.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const verifyData = JSON.parse(verifyStale.stdout).data as {
          bundle_match: boolean | null
          assets_ready: boolean
        }
        expect(verifyData.bundle_match).toBe(false)
        expect(verifyData.assets_ready).toBe(false)
      } finally {
        server.close()
      }

      // 3. Missing file in web/dist/ also fails closed
      writeFileSync(
        join(webDistDir, 'js', 'agent-chat.js'),
        readFileSync(join(publicDir, 'js', 'agent-chat.js')),
      )
      writeFileSync(join(publicDir, 'js', 'brand-new.js'), 'export const fresh = 1;\n', 'utf8')
      const missingReport = inspectStalePublicStaticAssets(appDir, 'sandbox')
      expect(missingReport.stale_assets).toHaveLength(1)
      expect(missingReport.stale_assets[0]).toMatchObject({
        path: 'js/brand-new.js',
        reason: 'missing_in_dist',
        dist_sha256: null,
      })

      // 4. Sync web/dist with public -> deploy plan passes; mutating public before push blocks deploy push with STALE_STATIC_ASSETS
      writeFileSync(
        join(webDistDir, 'js', 'brand-new.js'),
        readFileSync(join(publicDir, 'js', 'brand-new.js')),
      )
      execSync(
        'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m synced',
        { cwd: appDir, stdio: 'ignore' },
      )
      const okPlan = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(okPlan.exitCode).toBe(EXIT_CODES.OK)
      const planId = (JSON.parse(okPlan.stdout).data as { plan_id: string }).plan_id

      // Mutate public/js/agent-chat.js without rebuilding web/dist
      writeFileSync(
        join(publicDir, 'js', 'agent-chat.js'),
        'export const version = "v3-unbuilt";\n',
        'utf8',
      )
      const stalePush = await runCli([
        'project', 'deploy',
        'push',
        '--env',
        'sandbox',
        '--plan',
        planId,
        '--dry-run',
        '--dir',
        appDir,
        '--json',
      ])
      expect(stalePush.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const stalePushEnv = CliEnvelopeSchema.parse(JSON.parse(stalePush.stdout))
      expect(stalePushEnv.error?.code).toBe('STALE_STATIC_ASSETS')
    })
  })

  describe('TK-1ad29b0fa468: app.upgrade detects missing PRIMARY KEY / UNIQUE index on billing_orders(id) and account_profiles(account)', () => {
    it('reports missing unique constraints when legacy tables add id/account via ALTER TABLE ADD COLUMN without UNIQUE index, and clears after CREATE UNIQUE INDEX', async () => {
      // Direct parser check for table_unique_keys
      const parsed = extractSqlSchemaObjects(`
        CREATE TABLE billing_orders (
          legacy_pk INTEGER PRIMARY KEY,
          account TEXT NOT NULL,
          plan TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT 'paddle',
          amount_cents INTEGER NOT NULL DEFAULT 0,
          currency TEXT NOT NULL DEFAULT 'USD',
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        ALTER TABLE billing_orders ADD COLUMN id TEXT;
      `)
      expect(parsed.table_columns.billing_orders).toContain('id')
      expect(parsed.table_unique_keys?.billing_orders).toEqual(['legacy_pk'])

      const appDir = await initSampleApp()

      // Simulate legacy 0004_user_center.sql where billing_orders(id) and account_profiles(account) were added via ALTER TABLE without UNIQUE/PK
      writeFileSync(
        join(appDir, 'database', 'migrations', '0004_user_center.sql'),
        `CREATE TABLE IF NOT EXISTS account_profiles (
  legacy_id INTEGER PRIMARY KEY,
  email TEXT,
  display_name TEXT,
  company_name TEXT,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
ALTER TABLE account_profiles ADD COLUMN account TEXT;

CREATE TABLE IF NOT EXISTS billing_orders (
  legacy_seq INTEGER PRIMARY KEY,
  account TEXT NOT NULL,
  plan TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'paddle',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
ALTER TABLE billing_orders ADD COLUMN id TEXT;

CREATE INDEX IF NOT EXISTS idx_billing_orders_account_created
  ON billing_orders (account, created_at DESC);
`,
        'utf8',
      )

      const driftAudit = auditTemplateMigrationDrift(appDir)
      expect(driftAudit.missing_template_schema_objects).toEqual({ tables: [], indexes: [] })
      expect(driftAudit.changed_template_schema_objects).toEqual({
        changed_tables: [],
        changed_indexes: [],
      })
      expect(driftAudit.missing_unique_constraints).toHaveLength(2)
      expect(driftAudit.missing_unique_constraints).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: 'billing_orders',
            column: 'id',
            recommended_sql:
              'CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_orders_id_unique ON billing_orders (id);',
          }),
          expect.objectContaining({
            table: 'account_profiles',
            column: 'account',
            recommended_sql:
              'CREATE UNIQUE INDEX IF NOT EXISTS idx_account_profiles_account_unique ON account_profiles (account);',
          }),
        ]),
      )

      const upgradeRes = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'])
      expect(upgradeRes.exitCode).toBe(EXIT_CODES.OK)
      const upgradeEnv = JSON.parse(upgradeRes.stdout) as {
        notices: string[]
        data: {
          missing_unique_constraints: Array<{
            table: string
            column: string
            recommended_sql: string
          }>
          template_drift: { has_migration_drift: boolean }
        }
      }
      expect(upgradeEnv.data.template_drift.has_migration_drift).toBe(true)
      expect(upgradeEnv.data.missing_unique_constraints).toHaveLength(2)
      expect(
        upgradeEnv.notices.some(
          (n) =>
            n.includes('billing_orders(id)') &&
            n.includes('CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_orders_id_unique'),
        ),
      ).toBe(true)

      // Add incremental migration creating the missing UNIQUE indexes -> drift clears
      writeFileSync(
        join(appDir, 'database', 'migrations', '0006_unique_on_conflict_indexes.sql'),
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_orders_id_unique ON billing_orders (id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_account_profiles_account_unique ON account_profiles (account);
`,
        'utf8',
      )

      const cleanAudit = auditTemplateMigrationDrift(appDir)
      expect(cleanAudit.missing_unique_constraints).toEqual([])
      expect(cleanAudit.drifted_template_migrations).toEqual([])

      const cleanUpgradeRes = await runCli([
        'project',
        'upgrade',
        '--dir',
        appDir,
        '--dry-run',
        '--json',
      ])
      expect(cleanUpgradeRes.exitCode).toBe(EXIT_CODES.OK)
      const cleanUpgradeEnv = JSON.parse(cleanUpgradeRes.stdout) as {
        notices: string[]
        data: {
          missing_unique_constraints: unknown[]
          template_drift: { has_migration_drift: boolean }
        }
      }
      expect(cleanUpgradeEnv.data.missing_unique_constraints).toEqual([])
      expect(cleanUpgradeEnv.data.template_drift.has_migration_drift).toBe(false)
      expect(cleanUpgradeEnv.notices.some((n) => n.includes('Template schema drift'))).toBe(false)
    })
  })
})
