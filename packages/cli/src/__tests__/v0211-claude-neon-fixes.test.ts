import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli, runPlaywrightWalkthrough } from '../index.js'
import { readLocalD1AppliedMigrations } from '../services/project/db.js'
import {
  classifyAppGraphPages,
  isDynamicRoutePattern,
  isNonHtmlEndpointPath,
  resolveAppPagesForBrowserAudit,
  resolvePublicAppGraphPages,
} from '../services/project/qa/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const FILLER_WORDS = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')

function makeValidHtml(opts: { title: string; canonical: string }): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${opts.title}</title>
  <link rel="canonical" href="${opts.canonical}" />
</head>
<body>
  <h1>${opts.title}</h1>
  <p>${FILLER_WORDS}</p>
</body>
</html>`
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.11 CLI defect fixes (Claude Opus 5 & Gemini Neon High reports)', () => {
  describe('TK-a07612263083: exclude machine/non-HTML endpoints & dynamic [param] routes from --all-pages HTML checks', () => {
    it('classifies machine endpoints and dynamic [param] patterns accurately', () => {
      for (const nonHtml of [
        '/llms.txt',
        '/llms-full.txt',
        '/sitemap.xml',
        '/robots.txt',
        '/feed.xml',
        '/rss.xml',
        '/manifest.json',
        '/site.webmanifest',
        '/api/schema.json',
        '/blog/feed.atom',
        '/favicon.ico',
        '/logo.svg',
        '/og.png',
        '/hero.webp',
        '/bundle.js',
        '/styles.css',
        '/sitemap.xml?utm_source=qa',
      ]) {
        expect(isNonHtmlEndpointPath(nonHtml), `${nonHtml} is non-HTML`).toBe(true)
      }

      for (const html of ['/', '/pricing', '/tools/return-calculator', '/hs-code/chapter-84']) {
        expect(isNonHtmlEndpointPath(html), `${html} is HTML`).toBe(false)
      }

      for (const dyn of ['/games/[slug]', '/items/[id]', '/docs/[...path]', '/blog/[slug]/edit']) {
        expect(isDynamicRoutePattern(dyn), `${dyn} is dynamic`).toBe(true)
      }
      expect(isDynamicRoutePattern('/games/tetris')).toBe(false)
    })

    it('qa smoke --all-pages skips /llms.txt, /sitemap.xml, /robots.txt, /manifest.json, and [slug]/[...path] without failing HTML checks', async () => {
      const projectDir = makeTempDir('aisaas-v0211-smoke-nonhtml-')
      mkdirSync(join(projectDir, 'web', 'src', 'pages', 'blog'), { recursive: true })
      mkdirSync(join(projectDir, 'web', 'src', 'pages', 'docs'), { recursive: true })
      writeFileSync(join(projectDir, 'aisaas.config.ts'), `export default { projectId: 'return-calc' }\n`)
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'index.astro'), '<h1>Home</h1>')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'calculator.astro'), '<h1>Calculator</h1>')
      // Machine endpoints authored inside Astro web/src/pages/
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'llms.txt.ts'), 'export function GET() { return new Response("# llms") }')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'sitemap.xml.ts'), 'export function GET() { return new Response("<urlset/>") }')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'robots.txt.ts'), 'export function GET() { return new Response("User-agent: *") }')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'feed.xml.ts'), 'export function GET() { return new Response("<rss/>") }')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'manifest.json.ts'), 'export function GET() { return new Response("{}") }')
      // Unresolved dynamic segments
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'blog', '[slug].astro'), '<h1>Post</h1>')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'docs', '[...path].astro'), '<h1>Docs</h1>')

      const classified = classifyAppGraphPages(projectDir)
      expect(classified.html_pages).toEqual(['/', '/calculator'])
      expect(classified.non_html_paths).toEqual([
        '/feed.xml',
        '/llms.txt',
        '/manifest.json',
        '/robots.txt',
        '/sitemap.xml',
      ])
      expect(classified.dynamic_paths).toEqual(['/blog/[slug]', '/docs/[...path]'])
      expect(resolvePublicAppGraphPages(projectDir)).toEqual(['/', '/calculator'])
      expect(resolveAppPagesForBrowserAudit(projectDir)).toEqual([
        { path: '/', role: 'public' },
        { path: '/calculator', role: 'public' },
      ])

      const hitPaths: string[] = []
      const hitHtmlAuditPaths: string[] = []
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        hitPaths.push(url.pathname)
        if (url.searchParams.get('utm_source') === 'qa') {
          hitHtmlAuditPaths.push(url.pathname)
        }
        if (url.pathname === '/llms.txt') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('# Return Calculator\nPlain text machine summary without HTML tags.')
          return
        }
        if (url.pathname === '/sitemap.xml') {
          res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' })
          res.end('<?xml version="1.0" encoding="UTF-8"?><urlset></urlset>')
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          makeValidHtml({
            title: `Page ${url.pathname}`,
            canonical: `https://example.com${url.pathname}`,
          }),
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      try {
        const smokeRes = await runCli([
          'project', 'qa',
          'smoke',
          '--dir',
          projectDir,
          '--url',
          baseUrl,
          '--all-pages',
          '--json',
        ])
        expect(smokeRes.exitCode).toBe(EXIT_CODES.OK)
        const smokeData = JSON.parse(smokeRes.stdout).data as {
          passed: boolean
          total_pages: number
          failed_pages: number
          pages: Array<{ path: string; passed: boolean }>
          skipped_non_html_paths: string[]
          skipped_dynamic_paths: string[]
        }
        expect(smokeData.passed).toBe(true)
        expect(smokeData.total_pages).toBe(2)
        expect(smokeData.failed_pages).toBe(0)
        expect(smokeData.pages.map((p) => p.path)).toEqual(['/', '/calculator'])
        expect(smokeData.skipped_non_html_paths).toEqual([
          '/feed.xml',
          '/llms.txt',
          '/manifest.json',
          '/robots.txt',
          '/sitemap.xml',
        ])
        expect(smokeData.skipped_dynamic_paths).toEqual(['/blog/[slug]', '/docs/[...path]'])
        expect(hitPaths).not.toContain('/llms.txt')
        expect(hitHtmlAuditPaths).not.toContain('/sitemap.xml')
        expect(hitPaths).not.toContain('/robots.txt')
        expect(hitPaths).not.toContain('/blog/[slug]')
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })

    it('qa walkthrough --all-pages & runPlaywrightWalkthrough skip non-HTML endpoints and dynamic routes', async () => {
      const projectDir = makeTempDir('aisaas-v0211-wt-nonhtml-')
      const initRes = await runCli([
        'project',
        'init',
        'HSCode Kit',
        '--template',
        'tool-first',
        '--dir',
        projectDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'llms.txt.ts'), 'export function GET() {}')
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'sitemap.xml.ts'), 'export function GET() {}')
      mkdirSync(join(projectDir, 'web', 'src', 'pages', 'hs'), { recursive: true })
      writeFileSync(join(projectDir, 'web', 'src', 'pages', 'hs', '[code].astro'), '<h1>HS Code</h1>')

      // 1. CLI qa walkthrough --all-pages surfaces skipped_non_html_paths and skipped_dynamic_paths
      const wtRes = await runCli([
        'project', 'qa',
        'walkthrough',
        '--dir',
        projectDir,
        '--all-pages',
        '--json',
      ])
      expect(wtRes.exitCode).toBe(EXIT_CODES.OK)
      const wtData = JSON.parse(wtRes.stdout).data as {
        skipped_non_html_paths: string[]
        skipped_dynamic_paths: string[]
      }
      expect(wtData.skipped_non_html_paths).toEqual(['/llms.txt', '/sitemap.xml'])
      expect(wtData.skipped_dynamic_paths).toEqual(['/hs/[code]'])

      // 2. Direct runPlaywrightWalkthrough skips non-HTML and dynamic extraPaths even if passed directly
      const visitedPaths: string[] = []
      const mockPlaywright = {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return {
                  async newPage() {
                    return {
                      on() {},
                      async addInitScript() {},
                      async setViewportSize() {},
                      async goto(url: string) {
                        visitedPaths.push(new URL(url).pathname)
                        return { status: () => 200 }
                      },
                      async waitForLoadState() {},
                      async evaluate(fn: () => unknown) {
                        const src = fn.toString()
                        if (src.includes('__AISAAS_CLS__')) return 0
                        if (src.includes('hiddenOverrides')) {
                          return { overflow: false, cspViolations: [], hiddenOverrides: [] }
                        }
                        return false
                      },
                      async content() {
                        return makeValidHtml({ title: 'Mock', canonical: 'https://example.com/' })
                      },
                      async screenshot() {},
                    }
                  },
                  async close() {},
                }
              },
              async close() {},
            }
          },
        },
      }

      const browserRes = await runPlaywrightWalkthrough({
        url: 'https://example.com/',
        screenshotDir: join(projectDir, '.aisaas', 'walkthrough'),
        extraPaths: ['/', '/pricing', '/llms.txt', '/sitemap.xml', '/hs/[code]'],
        mobileCheck: false,
        playwrightLoader: async () => mockPlaywright,
      })
      expect(browserRes.available).toBe(true)
      if (browserRes.available) {
        expect(browserRes.verdict).toBe('passed')
        expect(visitedPaths).toEqual(['/', '/pricing'])
        expect(browserRes.pages?.map((p) => p.path)).toEqual(['/', '/pricing'])
        expect(browserRes.skipped_non_html_paths).toEqual(['/llms.txt', '/sitemap.xml'])
      }
    })
  })

  describe('TK-dd5b78f4a8f8: db status --env local reconciles Wrangler local D1 d1_migrations table and db.seed', () => {
    it('merges Wrangler local D1 d1_migrations rows with .aisaas/state/migrations-local.json so pending_count is accurate', async () => {
      const root = makeTempDir('aisaas-v0211-db-status-')
      const appDir = join(root, 'local-d1-app')
      const initRes = await runCli([
        'project',
        'init',
        'Local D1 Status',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Add a second migration file
      writeFileSync(
        join(appDir, 'database', 'migrations', '0002_extra_index.sql'),
        'CREATE TABLE IF NOT EXISTS extra_items (id TEXT PRIMARY KEY);\n',
        'utf8',
      )

      // Before any local sqlite or state file exists -> both migrations pending
      const initialStatus = await runCli(['project', 'db', 'status', '--env', 'local', '--dir', appDir, '--json'])
      expect(initialStatus.exitCode).toBe(EXIT_CODES.OK)
      const initialData = JSON.parse(initialStatus.stdout).data as {
        pending_count: number
        migrations: Array<{ file: string; applied: boolean }>
      }
      expect(initialData.pending_count).toBeGreaterThanOrEqual(2)
      expect(initialData.migrations.find((m) => m.file === '0001_init.sql')?.applied).toBe(false)
      expect(initialData.migrations.find((m) => m.file === '0002_extra_index.sql')?.applied).toBe(false)

      // Simulate `wrangler d1 migrations apply --local` creating d1_migrations in Miniflare sqlite
      const miniflareDir = join(
        appDir,
        '.wrangler',
        'state',
        'v3',
        'd1',
        'miniflare-D1DatabaseObject',
      )
      mkdirSync(miniflareDir, { recursive: true })
      const wranglerDbPath = join(miniflareDir, 'wrangler-local.sqlite')
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(wranglerDbPath)
      db.exec(`
        CREATE TABLE d1_migrations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT UNIQUE,
          applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
        );
        INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');
      `)
      db.close()

      // Helper reads d1_migrations read-only from Wrangler D1 sqlite
      const d1Read = await readLocalD1AppliedMigrations(appDir)
      expect(d1Read.source).toBe('wrangler_d1')
      expect(d1Read.db_path).toBe(wranglerDbPath)
      expect(d1Read.applied).toEqual(['0001_init.sql'])

      // db status --env local reports 0001_init.sql as applied even without migrations-local.json!
      expect(existsSync(join(appDir, '.aisaas', 'state', 'migrations-local.json'))).toBe(false)
      const partialStatus = await runCli(['project', 'db', 'status', '--env', 'local', '--dir', appDir, '--json'])
      expect(partialStatus.exitCode).toBe(EXIT_CODES.OK)
      const partialData = JSON.parse(partialStatus.stdout).data as {
        pending_count: number
        local_sqlite_source: string
        local_sqlite_path: string
        d1_migrations_detected: number
        migrations: Array<{ file: string; applied: boolean }>
      }
      expect(partialData.local_sqlite_source).toBe('wrangler_d1')
      expect(partialData.local_sqlite_path).toBe(wranglerDbPath)
      expect(partialData.d1_migrations_detected).toBe(1)
      expect(partialData.migrations.find((m) => m.file === '0001_init.sql')?.applied).toBe(true)
      expect(partialData.migrations.find((m) => m.file === '0002_extra_index.sql')?.applied).toBe(false)

      // Merge: if remaining migrations are in migrations-local.json, union reports pending_count = 0
      const remainingFiles = partialData.migrations.filter((m) => !m.applied).map((m) => m.file)
      mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(
        join(appDir, '.aisaas', 'state', 'migrations-local.json'),
        JSON.stringify({ env: 'local', applied: remainingFiles }, null, 2),
        'utf8',
      )

      const mergedStatus = await runCli(['project', 'db', 'status', '--env', 'local', '--dir', appDir, '--json'])
      expect(mergedStatus.exitCode).toBe(EXIT_CODES.OK)
      const mergedData = JSON.parse(mergedStatus.stdout).data as {
        pending_count: number
        migrations: Array<{ file: string; applied: boolean }>
      }
      expect(mergedData.pending_count).toBe(0)
      expect(mergedData.migrations.every((m) => m.applied)).toBe(true)
    })

    it('records applied migrations during db seed --env local so db status --env local reports pending_count: 0', async () => {
      const root = makeTempDir('aisaas-v0211-db-seed-status-')
      const appDir = join(root, 'seed-status-app')
      const initRes = await runCli([
        'project',
        'init',
        'Seed Status App',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      writeFileSync(
        join(appDir, 'database', 'seed.sql'),
        `INSERT OR IGNORE INTO first_party_events (event_id, event_name, visitor_id, path, occurred_at)
VALUES ('ev-seed-status-1', 'page_view', 'v-1', '/', '2026-12-21T00:00:00.000Z');
`,
        'utf8',
      )

      const seedRes = await runCli(['project', 'db', 'seed', '--env', 'local', '--dir', appDir, '--json'])
      expect(seedRes.exitCode).toBe(EXIT_CODES.OK)

      const statusRes = await runCli(['project', 'db', 'status', '--env', 'local', '--dir', appDir, '--json'])
      expect(statusRes.exitCode).toBe(EXIT_CODES.OK)
      const statusData = JSON.parse(statusRes.stdout).data as {
        pending_count: number
        local_sqlite_source: string
        migrations: Array<{ file: string; applied: boolean }>
      }
      expect(statusData.local_sqlite_source).toBe('local_sqlite')
      expect(statusData.pending_count).toBe(0)
      expect(statusData.migrations.every((m) => m.applied)).toBe(true)
    })
  })

  describe('TK-e5a0781483a2: app.logs distinguishes CLI LoopLogs from Worker runtime tail and reports open_findings_count + total_issues honestly', () => {
    it('adds log_source=control_plane_loop_logs with wrangler tail hint, and surfaces open_findings_count + total_issues on --errors', async () => {
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        res.setHeader('Content-Type', 'application/json')
        if (url.pathname === '/v1/projects/return-app/environments/production/errors') {
          res.end(
            JSON.stringify({
              days: 7,
              window_from: '2026-12-14T00:00:00.000Z',
              window_to: '2026-12-21T00:00:00.000Z',
              generated_at: '2026-12-21T16:00:00.000Z',
              event_failures: [],
              mcp_errors: { err: 0, real_server_errors: 0 },
              open_findings: [
                { finding_id: 'F-1', severity: 'P1', status: 'open', title: 'P1 finding 1' },
                { finding_id: 'F-2', severity: 'P1', status: 'open', title: 'P1 finding 2' },
                { finding_id: 'F-3', severity: 'P1', status: 'open', title: 'P1 finding 3' },
                { finding_id: 'F-4', severity: 'P1', status: 'open', title: 'P1 finding 4' },
                { finding_id: 'F-5', severity: 'P1', status: 'open', title: 'P1 finding 5' },
              ],
            }),
          )
          return
        }
        if (url.pathname === '/v1/control/loop-logs') {
          res.end(
            JSON.stringify({
              total: 1,
              logs: [
                {
                  log_id: 'loop-1',
                  project_id: 'return-app',
                  env: 'production',
                  command: 'project.deploy.verify',
                  outcome: 'completed',
                  verdict: 'passed',
                },
              ],
            }),
          )
          return
        }
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found' }))
      })

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

      const prevUrl = process.env.AISAAS_DASHBOARD_URL
      const prevToken = process.env.AISAAS_CONTROL_TOKEN
      try {
        process.env.AISAAS_DASHBOARD_URL = baseUrl
        process.env.AISAAS_CONTROL_TOKEN = 'tok_v0211_logs'
        const workDir = makeTempDir('aisaas-v0211-logs-')

        // 1. Default remote app logs -> explicitly identifies control_plane_loop_logs & wrangler tail
        const logsRes = await runCli([
          'project',
          'logs',
          '--project',
          'return-app',
          '--env',
          'production',
          '--dir',
          workDir,
          '--json',
        ])
        expect(logsRes.exitCode).toBe(EXIT_CODES.OK)
        const logsEnv = JSON.parse(logsRes.stdout) as {
          notices: string[]
          data: {
            source: string
            log_source: string
            worker_runtime_logs_hint: string
            count: number
          }
        }
        expect(logsEnv.data.source).toBe('remote_dashboard')
        expect(logsEnv.data.log_source).toBe('control_plane_loop_logs')
        expect(logsEnv.data.worker_runtime_logs_hint).toContain('wrangler tail')
        expect(logsEnv.notices.some((n) => n.includes('control_plane_loop_logs') && n.includes('wrangler tail'))).toBe(true)

        // 2. app logs --errors with 0 event_failures and 5 P1 open_findings -> honest breakdown!
        const errorsRes = await runCli([
          'project',
          'logs',
          '--errors',
          '--project',
          'return-app',
          '--env',
          'production',
          '--dir',
          workDir,
          '--json',
        ])
        expect(errorsRes.exitCode).toBe(EXIT_CODES.OK)
        const errorsEnv = JSON.parse(errorsRes.stdout) as {
          notices: string[]
          data: {
            source: string
            log_source: string
            worker_runtime_logs_hint: string
            total_errors: number
            runtime_error_groups_count: number
            open_findings_count: number
            total_issues: number
            open_findings: Array<{ finding_id: string }>
          }
        }
        expect(errorsEnv.data.source).toBe('remote_dashboard')
        expect(errorsEnv.data.log_source).toBe('control_plane_errors')
        expect(errorsEnv.data.worker_runtime_logs_hint).toContain('wrangler tail')
        expect(errorsEnv.data.total_errors).toBe(0)
        expect(errorsEnv.data.runtime_error_groups_count).toBe(0)
        expect(errorsEnv.data.open_findings_count).toBe(5)
        expect(errorsEnv.data.total_issues).toBe(5)
        expect(errorsEnv.data.open_findings).toHaveLength(5)
        expect(
          errorsEnv.notices.some((n) => n.includes('5 active open_findings') && n.includes('total_issues=5')),
        ).toBe(true)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
        if (prevUrl === undefined) delete process.env.AISAAS_DASHBOARD_URL
        else process.env.AISAAS_DASHBOARD_URL = prevUrl
        if (prevToken === undefined) delete process.env.AISAAS_CONTROL_TOKEN
        else process.env.AISAAS_CONTROL_TOKEN = prevToken
      }
    })
  })

  describe('TK-8f4d386374ee: app init reports git_initialized and warns before deploy plan hits NO_GIT_HEAD', () => {
    it('reports git_initialized=false with actionable git init notice without auto-creating .git', async () => {
      const root = makeTempDir('aisaas-v0211-init-nogit-')
      const appDir = join(root, 'fresh-app')

      const initRes = await runCli([
        'project',
        'init',
        'Fresh App',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(initRes.stdout) as {
        notices: string[]
        data: {
          git_initialized: boolean
          git_init_command?: string
          next_steps: string[]
        }
      }
      // Must NOT auto-create .git so existing no-git deploy plan tests remain valid
      expect(existsSync(join(appDir, '.git'))).toBe(false)
      expect(env.data.git_initialized).toBe(false)
      expect(env.data.git_init_command).toBe('git init && git add -A && git commit -m "init"')
      expect(
        env.notices.some(
          (n) =>
            n.includes('git init && git add -A && git commit -m "init"') &&
            n.includes('aisaaskit project deploy plan') &&
            n.includes('NO_GIT_HEAD'),
        ),
      ).toBe(true)
      expect(env.data.next_steps).toEqual([
        `aisaaskit project link --project fresh-app --dir ${appDir} --json`,
        `aisaaskit project qa walkthrough --dir ${appDir} --serve --browser --all-pages --json`,
      ])
    })

    it('reports git_initialized=true with no missing-git notice when target directory already has .git', async () => {
      const root = makeTempDir('aisaas-v0211-init-withgit-')
      const appDir = join(root, 'git-app')
      mkdirSync(appDir, { recursive: true })
      execSync('git init -b main', { cwd: appDir, stdio: 'ignore' })

      const initRes = await runCli([
        'project',
        'init',
        'Git App',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(initRes.stdout) as {
        notices: string[]
        data: {
          git_initialized: boolean
          git_init_command?: string
        }
      }
      expect(env.data.git_initialized).toBe(true)
      expect(env.data.git_init_command).toBeUndefined()
      expect(env.notices).toEqual([])
    })
  })
})
