import {
  chmodSync,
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
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { renderAgentChatTsxSource } from '../services/project/agent-chat-react.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import { compileAppGraph } from '../services/project/graph.js'
import { analyzePromotionGap } from '../services/growth/promote.js'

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

describe('v0.3.7 Round 2 CLI Core, Security & DX Optimizations', () => {
  describe('1. P0 Security/PII redaction in ai eval harvest', () => {
    it('redacts emails and API keys BEFORE slicing prompt into candidates[].title so boundary-straddling PII never leaks', async () => {
      const dir = makeTempDir('aisaas-r2-harvest-pii-')
      const sessionFile = join(dir, 'failed-sessions.jsonl')
      // Place an email and an API key right across the 80-character slice boundary
      const boundaryEmailPrompt =
        'Investigate failed billing reconciliation for enterprise customer contact alice.wonderland@secret-corp.example.com immediately'
      const fakeOpenAiKey = ['sk', 'proj', '9876543210abcdef1234567890xyz'].join('-')
      const boundaryKeyPrompt =
        `Troubleshoot webhook retry timeout using live provider credential ${fakeOpenAiKey} in worker`

      writeFileSync(
        sessionFile,
        [
          JSON.stringify({
            session_id: 'sess-email-boundary',
            status: 'failed',
            prompt: boundaryEmailPrompt,
            error: 'Timeout while notifying alice.wonderland@secret-corp.example.com',
          }),
          JSON.stringify({
            session_id: 'sess-key-boundary',
            status: 'failed',
            prompt: boundaryKeyPrompt,
            error: `Upstream 401 with ${fakeOpenAiKey}`,
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      const res = await runCli([
        'console', 'ai',
        'eval',
        'harvest',
        '--project',
        'demo-pii',
        '--dir',
        dir,
        '--session-file',
        sessionFile,
        '--json',
      ])

      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
      const data = env.data as {
        harvested_count: number
        redactions_count: number
        candidates: Array<{ title: string; input: Record<string, unknown>; expected: Record<string, unknown> }>
      }
      expect(data.harvested_count).toBe(2)
      expect(data.redactions_count).toBeGreaterThanOrEqual(4)

      const serialized = JSON.stringify(data.candidates)
      expect(serialized).not.toContain('alice.wonderland')
      expect(serialized).not.toContain('secret-corp')
      expect(serialized).not.toContain('@secret')
      expect(serialized).not.toContain('sk-proj-9876543210')

      expect(data.candidates[0]!.title).not.toContain('alice')
      expect(data.candidates[0]!.title).not.toContain('@')
      expect(data.candidates[1]!.title).not.toContain('sk-proj-')
    })
  })

  describe('2. P1 project init --with extractors typing & automatic server/index.ts mounting', () => {
    it('generates Hono 4.13-compatible Context<E> + typed extractor hooks and auto-mounts registerExtractorRoutes(app) in server/index.ts', async () => {
      const root = makeTempDir('aisaas-r2-extractors-')
      const appDir = join(root, 'pulse-audit')

      const initRes = await runCli([
        'project',
        'init',
        'Pulse Audit',
        '--template',
        'tool-first',
        '--with',
        'extractors',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const routeSrc = readFileSync(join(appDir, 'server', 'routes', 'extractors.ts'), 'utf8')
      // Uses Context<E> instead of broken Parameters<Parameters<Hono<E>['post']>[1]>[0]
      expect(routeSrc).toContain("import type { Context, Hono } from 'hono'")
      expect(routeSrc).toContain('c: Context<E>')
      expect(routeSrc).not.toContain("Parameters<Parameters<Hono<E>['post']>")
      // Uses typed UsageEventHandler / ExtractorEventHandler / ExtractorTelemetry
      expect(routeSrc).toContain(
        "import type { ExtractorEventHandler, ExtractorTelemetry, UsageEventHandler } from '@aisaaskit/extractors'",
      )
      expect(routeSrc).toContain('onUsage?: UsageEventHandler')
      expect(routeSrc).toContain('onEvent?: ExtractorEventHandler')
      expect(routeSrc).toContain('telemetry: Required<ExtractorTelemetry>')
      expect(routeSrc).toContain('E extends { Bindings?: object } = { Bindings: ExtractorEnvBindings }')

      // Automatically mounted in server/index.ts
      const serverIndexSrc = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      expect(serverIndexSrc).toContain(
        "import { registerExtractorRoutes } from './routes/extractors.js'",
      )
      expect(serverIndexSrc).toContain('registerExtractorRoutes(app)')

      // Second run is strictly idempotent (does not duplicate import or mount)
      const secondAdd = await runCli([
        'project',
        'add',
        'extractor',
        '--dir',
        appDir,
        '--json',
      ])
      expect(secondAdd.exitCode).toBe(EXIT_CODES.OK)
      const secondData = JSON.parse(secondAdd.stdout).data as {
        already_enabled: boolean
        files_written: string[]
      }
      expect(secondData.already_enabled).toBe(true)
      expect(secondData.files_written).toEqual([])
      const serverIndexAfter = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      expect(serverIndexAfter.match(/registerExtractorRoutes\(app\)/g)?.length).toBe(1)
    })
  })

  describe('3. P1 AppGraph SPA route inference & aisaas.lock reporting on graph export', () => {
    it('extracts real SPA routes on tool-first (no phantom /legal) and expands real game-portal slugs (no phantom /game-guide etc.)', async () => {
      const root = makeTempDir('aisaas-r2-graph-spa-')

      // tool-first
      const toolDir = join(root, 'tool-app')
      const toolInit = await runCli([
        'project',
        'init',
        'Tool App',
        '--template',
        'tool-first',
        '--dir',
        toolDir,
        '--json',
      ])
      expect(toolInit.exitCode).toBe(EXIT_CODES.OK)
      const toolGraph = compileAppGraph(toolDir)
      const toolCodePages = toolGraph.nodes
        .filter((n) => n.kind === 'page' && n.meta.discovered_via !== 'sitemap')
        .map((n) => n.name)
        .sort()
      expect(toolCodePages).toEqual(
        expect.arrayContaining([
          '/',
          '/account',
          '/billing',
          '/login',
          '/pricing',
          '/privacy',
          '/terms',
        ]),
      )
      expect(toolGraph.nodes.some((n) => n.id === 'page:/legal')).toBe(false)

      // game-portal
      const gameDir = join(root, 'arcade-app')
      const gameInit = await runCli([
        'project',
        'init',
        'Arcade App',
        '--template',
        'game-portal',
        '--dir',
        gameDir,
        '--json',
      ])
      expect(gameInit.exitCode).toBe(EXIT_CODES.OK)
      const gameGraph = compileAppGraph(gameDir)
      const gamePages = gameGraph.nodes
        .filter((n) => n.kind === 'page')
        .map((n) => n.name)
        .sort()
      expect(gamePages).toEqual(
        expect.arrayContaining([
          '/',
          '/about',
          '/contact',
          '/games',
          '/games/water-sort-alchemy',
          '/games/water-sort-alchemy/play',
          '/privacy',
          '/terms',
          '/tools',
          '/tools/water-sort-solver',
        ]),
      )
      for (const phantom of [
        '/game-guide',
        '/game-play',
        '/games-index',
        '/info',
        '/solver',
        '/tools-index',
      ]) {
        expect(gamePages).not.toContain(phantom)
      }
    })

    it('extracts React Router <Route path="..."> declarations, skips catch-all * and dynamic :param, and falls back to filename inference without App.tsx', () => {
      const root = makeTempDir('aisaas-r2-react-router-')

      // React Router SPA
      const rrDir = join(root, 'rr-app')
      mkdirSync(join(rrDir, 'web', 'src', 'pages'), { recursive: true })
      writeFileSync(join(rrDir, 'web', 'src', 'pages', 'HomePage.tsx'), 'export function HomePage() { return <h1>Home</h1> }\n')
      writeFileSync(join(rrDir, 'web', 'src', 'pages', 'DocsPage.tsx'), 'export function DocsPage() { return <h1>Docs</h1> }\n')
      writeFileSync(join(rrDir, 'web', 'src', 'pages', 'ItemDetailPage.tsx'), 'export function ItemDetailPage() { return <h1>Item</h1> }\n')
      writeFileSync(join(rrDir, 'web', 'src', 'pages', 'NotFoundPage.tsx'), 'export function NotFoundPage() { return <h1>404</h1> }\n')
      writeFileSync(
        join(rrDir, 'web', 'src', 'App.tsx'),
        `import { Routes, Route } from 'react-router-dom'
import { HomePage } from './pages/HomePage'
import { DocsPage } from './pages/DocsPage'
import { ItemDetailPage } from './pages/ItemDetailPage'
import { NotFoundPage } from './pages/NotFoundPage'

export function App() {
  return (
    <Routes>
      <Route path="/" element={<HomePage />} />
      <Route path="/docs" element={<DocsPage />} />
      <Route path="/items/:id" element={<ItemDetailPage />} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  )
}
`,
        'utf8',
      )

      const rrGraph = compileAppGraph(rrDir)
      const rrPages = rrGraph.nodes
        .filter((n) => n.kind === 'page')
        .map((n) => n.name)
        .sort()
      expect(rrPages).toEqual(['/', '/docs'])

      // File-based Astro project (no App.tsx) falls back to filename inference
      const astroDir = join(root, 'astro-app')
      mkdirSync(join(astroDir, 'src', 'pages'), { recursive: true })
      writeFileSync(join(astroDir, 'src', 'pages', 'index.astro'), '<h1>Home</h1>\n')
      writeFileSync(join(astroDir, 'src', 'pages', 'pricing.astro'), '<h1>Pricing</h1>\n')

      const astroGraph = compileAppGraph(astroDir)
      const astroPages = astroGraph.nodes
        .filter((n) => n.kind === 'page')
        .map((n) => n.name)
        .sort()
      expect(astroPages).toEqual(['/', '/pricing'])
    })

    it('reports aisaas.lock in modified_files and notices when project graph export updates aisaas.lock', async () => {
      const root = makeTempDir('aisaas-r2-graph-lock-')
      const appDir = join(root, 'lock-app')
      expect(
        (await runCli(['project', 'init', 'Lock App', '--template', 'tool-first', '--dir', appDir, '--json']))
          .exitCode,
      ).toBe(EXIT_CODES.OK)

      // Force a stale digest in aisaas.lock so graph export has to update it
      const lockPath = join(appDir, 'aisaas.lock')
      const staleLock = readFileSync(lockPath, 'utf8').replace(
        /graph_digest:\s*.+/,
        'graph_digest: deadbeef00000000000000000000000000000000000000000000000000000000',
      )
      writeFileSync(lockPath, staleLock, 'utf8')

      const expRes = await runCli(['project', 'graph', 'export', '--dir', appDir, '--json'])
      expect(expRes.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(expRes.stdout))
      const data = env.data as { modified_files: string[] }
      expect(data.modified_files).toContain('aisaas.lock')
      expect(data.modified_files).toContain('.aisaas/graph.json')
      expect(env.notices.some((n) => n.includes('aisaas.lock') && n.includes('DIRTY_GIT_HEAD'))).toBe(
        true,
      )
    })
  })

  describe('4. P1 AgentChat.tsx avoids 404 session fetch for brand-new client UUIDs', () => {
    it('only fetches session history/files when session is restored or persisted, not for fresh random UUIDs', () => {
      const tsx = renderAgentChatTsxSource()
      expect(tsx).toContain('persistedSessionsRef')
      expect(tsx).toContain('return { id: crypto.randomUUID(), persisted: false }')
      expect(tsx).toContain("new URLSearchParams(window.location.search).get('sessionId')")
      expect(tsx).toContain('if (persistedSessionsRef.current.has(sessionId))')
      expect(tsx).toContain('markSessionPersisted(sessionId)')
      // Stale 404 session gets evicted from localStorage
      expect(tsx).toContain('if (res.status === 404)')
      expect(tsx).toContain('window.localStorage.removeItem(storageKey)')
    })
  })

  describe('5. CLI DX & Contract Consistency Fixes', () => {
    it('supports dot-notation command_id and resource lookup in aisaas schema', async () => {
      const envDiff = await runCli(['schema', 'project.env.diff', '--json'])
      expect(envDiff.exitCode).toBe(EXIT_CODES.OK)
      const d1 = JSON.parse(envDiff.stdout).data as {
        level: string
        command: { id: string; path: string[] }
      }
      expect(d1.level).toBe('command')
      expect(d1.command.id).toBe('project.env.diff')
      expect(d1.command.path).toEqual(['project', 'env', 'diff'])

      const ticketCreate = await runCli(['schema', 'ops.ticket.create', '--compact', '--json'])
      expect(ticketCreate.exitCode).toBe(EXIT_CODES.OK)
      const d2 = JSON.parse(ticketCreate.stdout).data as {
        level: string
        compact: boolean
        command: { id: string; path: string[] }
      }
      expect(d2.level).toBe('command')
      expect(d2.compact).toBe(true)
      expect(d2.command.id).toBe('ops.ticket.create')
      expect(d2.command.path).toEqual(['ops', 'ticket', 'create'])

      const baseVersion = await runCli(['schema', 'base.version', '--json'])
      expect(baseVersion.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(baseVersion.stdout).data.command.id).toBe('base.version')

      const projectGraph = await runCli(['schema', 'project.graph', '--json'])
      expect(projectGraph.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(projectGraph.stdout).data.level).toBe('resource')
    })

    it('emits --channel community for community targets in growth promote gap register_command', async () => {
      const report = await analyzePromotionGap({
        app: {
          app_id: 'pulse-audit',
          name: 'Pulse Audit',
          domain: 'pulseaudit.app',
          base_url: 'https://pulseaudit.app',
          site_type: 'tool',
          tagline: 'Fast audit tool',
          summary: 'Fast audit tool for developers',
          key_routes: ['/'],
          og_image_url: null,
          pricing_url: null,
          has_free_tier: true,
        },
        existingAssets: [],
      })

      const ph = report.missing_targets.find((t) => t.id === 'producthunt')
      const hn = report.missing_targets.find((t) => t.id === 'show-hn')
      const ih = report.missing_targets.find((t) => t.id === 'indiehackers')
      const saashub = report.missing_targets.find((t) => t.id === 'saashub')
      const gh = report.missing_targets.find((t) => t.id === 'github-awesome')

      expect(ph?.register_command).toContain('--channel community')
      expect(hn?.register_command).toContain('--channel community')
      expect(ih?.register_command).toContain('--channel community')
      expect(saashub?.register_command).toContain('--channel directory')
      expect(gh?.register_command).toContain('--channel github_pr')
    })

    it('documents --local boolean flag in project.logs inputSchema', async () => {
      const res = await runCli(['schema', 'project.logs', '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const props = (
        JSON.parse(res.stdout).data as {
          command: { inputSchema: { properties: Record<string, { type: string }> } }
        }
      ).command.inputSchema.properties
      expect(props.local).toBeDefined()
      expect(props.local.type).toBe('boolean')
    })

    it('forces CI=true non-interactive mode on db migrate --env local even when parent env has CI=false', async () => {
      const root = makeTempDir('aisaas-r2-db-ci-')
      const appDir = join(root, 'db-ci-app')
      expect(
        (await runCli(['project', 'init', 'DB CI App', '--template', 'tool-first', '--dir', appDir, '--json']))
          .exitCode,
      ).toBe(EXIT_CODES.OK)

      const binDir = makeTempDir('aisaas-r2-wrangler-bin-')
      const mockWrangler = join(binDir, 'wrangler')
      const ciLog = join(binDir, 'ci.log')
      writeFileSync(
        mockWrangler,
        `#!/usr/bin/env bash
echo "CI=\${CI:-}" > "${ciLog}"
exit 0
`,
        'utf8',
      )
      chmodSync(mockWrangler, 0o755)

      const prevBin = process.env.AISAAS_WRANGLER_BIN
      const prevCi = process.env.CI
      const prevTestFlag = process.env.AISAAS_D1_LOCAL_WRANGLER_TEST
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler
        process.env.AISAAS_D1_LOCAL_WRANGLER_TEST = '1'
        process.env.CI = 'false'

        const res = await runCli(['project', 'db', 'migrate', '--env', 'local', '--dir', appDir, '--json'])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        expect(readFileSync(ciLog, 'utf8').trim()).toBe('CI=true')
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
        if (prevCi === undefined) delete process.env.CI
        else process.env.CI = prevCi
        if (prevTestFlag === undefined) delete process.env.AISAAS_D1_LOCAL_WRANGLER_TEST
        else process.env.AISAAS_D1_LOCAL_WRANGLER_TEST = prevTestFlag
      }
    })

    it('recognizes analytics capability on game-portal and custom registerAnalyticsRoutes / /api/events projects', async () => {
      const root = makeTempDir('aisaas-r2-analytics-cap-')
      const gpDir = join(root, 'prism-arcade')
      expect(
        (
          await runCli([
            'project',
            'init',
            'Prism Arcade',
            '--template',
            'game-portal',
            '--dir',
            gpDir,
            '--json',
          ])
        ).exitCode,
      ).toBe(EXIT_CODES.OK)

      const gpAnalytics = capabilityReport(gpDir, 'analytics')
      expect(gpAnalytics.state).toBe('installed')
      expect(gpAnalytics.missing).toEqual([])

      // Also verify custom server/index.ts using registerAnalyticsRoutes without tool_generated
      const customDir = join(root, 'custom-analytics')
      mkdirSync(join(customDir, 'server'), { recursive: true })
      mkdirSync(join(customDir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(customDir, 'server', 'index.ts'),
        `import { Hono } from 'hono'
import { registerAnalyticsRoutes } from './routes/analytics'
const app = new Hono()
registerAnalyticsRoutes(app)
export default app
`,
        'utf8',
      )
      writeFileSync(
        join(customDir, 'database', 'migrations', '0001_init.sql'),
        'CREATE TABLE IF NOT EXISTS first_party_events (event_id TEXT PRIMARY KEY);\n',
        'utf8',
      )
      const customAnalytics = capabilityReport(customDir, 'analytics')
      expect(customAnalytics.state).toBe('installed')
      expect(customAnalytics.missing).toEqual([])
    })

    it('emits actionable UNKNOWN_FLAG notice with Did-you-mean suggestion on typos', async () => {
      const root = makeTempDir('aisaas-r3-unknown-flag-')
      const appDir = join(root, 'typo-app')
      expect(
        (await runCli(['project', 'init', 'Typo App', '--template', 'tool-first', '--dir', appDir, '--json']))
          .exitCode,
      ).toBe(EXIT_CODES.OK)

      const res = await runCli([
        'ops',
        'ticket',
        'create',
        '--env',
        'local',
        '--dir',
        appDir,
        '--title',
        'Check typo notice',
        '--priorty',
        'P1',
        '--json',
      ])
      // Typo'd flags on write commands are refused (exit 2) instead of silently dropped.
      expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const parsed = JSON.parse(res.stdout) as { error?: { code?: string; reason?: string } }
      expect(parsed.error?.code).toBe('UNKNOWN_FLAG')
      expect(parsed.error?.reason).toContain('Did you mean "--priority"')
    })

    it('supports env diff --from <envA> --to <envB> pairwise comparison and ops ticket ergonomic aliases', async () => {
      const root = makeTempDir('aisaas-r3-env-ticket-')
      const appDir = join(root, 'alias-app')
      expect(
        (await runCli(['project', 'init', 'Alias App', '--template', 'tool-first', '--dir', appDir, '--json']))
          .exitCode,
      ).toBe(EXIT_CODES.OK)

      const diffRes = await runCli(['project', 'env', 'diff',
        '--from',
        'local',
        '--to',
        'production',
        '--dir',
        appDir,
        '--json',
      ])
      expect(diffRes.exitCode).toBe(EXIT_CODES.OK)
      const diffData = JSON.parse(diffRes.stdout).data as {
        pair_diff?: { from: string; to: string; shared_keys: string[]; only_in_from: string[]; only_in_to: string[] }
      }
      expect(diffData.pair_diff?.from).toBe('local')
      expect(diffData.pair_diff?.to).toBe('production')
      expect(Array.isArray(diffData.pair_diff?.shared_keys)).toBe(true)

      const createRes = await runCli([
        'ops',
        'ticket',
        'create',
        '--env',
        'local',
        '--dir',
        appDir,
        '--title',
        'Alias ticket',
        '--summary',
        'Captured via summary alias',
        '--severity',
        'P1',
        '--json',
      ])
      expect(createRes.exitCode).toBe(EXIT_CODES.OK)
      const created = JSON.parse(createRes.stdout).data.ticket as {
        ticket_id: string
        description: string
        priority: string
      }
      expect(created.description).toBe('Captured via summary alias')
      expect(created.priority).toBe('P1')

      const closeRes = await runCli([
        'ops',
        'ticket',
        'close',
        created.ticket_id,
        '--env',
        'local',
        '--dir',
        appDir,
        '--resolution',
        'wontfix',
        '--summary',
        'Closed via alias flags',
        '--json',
      ])
      expect(closeRes.exitCode).toBe(EXIT_CODES.OK)
      const closed = JSON.parse(closeRes.stdout).data.ticket as {
        close_reason: string
        close_note: string
      }
      expect(closed.close_reason).toBe('wontfix')
      expect(closed.close_note).toBe('Closed via alias flags')
    })
  })
})
