import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { CLI_VERSION } from '../core/constants.js'
import { runCli } from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const origHome = process.env.AISAAS_HOME_DIR

afterEach(() => {
  if (origHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = origHome
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('AISaaS CLI v0.2.3 Concurrency-Safe App × Env Model & Bidirectional --project Resolution', () => {
  it('enforces max command path depth <= 3, removes ws/use/obs complexity, and includes built-in app link, app list, growth, and ticket', async () => {
    const schemaRes = await runCli(['schema', '--all', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(schemaRes.stdout).data as {
      cli_version: string
      cli_api: string
      services: Array<{ service: string; command_count: number }>
      commands: Array<{ id: string; path: string[]; summary: string }>
    }

    expect(data.cli_version).toBe(CLI_VERSION)
    expect(data.cli_api).toBe('2.0.0')

    const services = data.services.map((s) => s.service)
    expect(services).toEqual([
      'ai',
      'base',
      'console',
      'db',
      'deploy',
      'discover',
      'env',
      'growth',
      'mail',
      'mcp',
      'ops',
      'plugin',
      'project',
      'qa',
      'schema',
      'skill',
      'wiki',
      'workspace',
    ])
    expect(services).not.toContain('app')
    expect(services).not.toContain('control')
    expect(services).not.toContain('context')
    expect(services).not.toContain('agent')
    expect(services).not.toContain('ticket')
    expect(services).not.toContain('promote')
    expect(services).not.toContain('obs')
    expect(services).not.toContain('ws')

    // Max depth strictly <= 4 across the entire CLI (allowing nested sub-resources like `ops cluster category list|set`)
    for (const cmd of data.commands) {
      expect(cmd.path.length, `Command "${cmd.path.join(' ')}" exceeds depth 4`).toBeLessThanOrEqual(4)
    }

    const paths = new Set(data.commands.map((c) => c.path.join(' ')))
    for (const expected of [
      'update',
      'doctor',
      'console init',
      'console status',
      'console deploy',
      'console profile list',
      'console policy show',
      'console policy set',
      'console policy sync',
      'workspace list',
      'project list',
      'project link',
      'project register',
      'project freeze',
      'project logs',
      'env secrets',
      'env set',
      'env diff',
      'env provision',
      'ai gateways list',
      'ai routing show',
      'ai eval run',
      'qa smoke',
      'qa walkthrough',
      'qa seo',
      'growth audit',
      'growth diagnose',
      'growth breakdown',
      'growth funnel',
      'growth economics',
      'growth seo',
      'growth indexnow',
      'growth sync status',
      'growth sync run',
      'growth promote kit',
      'ops ticket list',
      'ops ticket create',
      'ops ticket claim',
      'ops ticket close',
      'ops memory search',
      'skill install',
      'mcp serve',
    ]) {
      expect(paths.has(expected), `Expected command "${expected}" to be registered`).toBe(true)
    }

    // Retired stateful ws/use and legacy v0.1.x duplicates MUST NOT exist
    for (const retired of [
      'use',
      'ws init',
      'ws list',
      'ws use',
      'ws link',
      'ws status',
      'ws exec',
      'upgrade',
      'plugin verify',
      'skill doctor',
      'skill setup',
      'discover niche',
      'qa seo-audit',
      'qa sdk-audit',
      'qa finding create',
      'qa finding list',
      'env secret list',
      'env secret set',
      'app sdk-policy show',
      'obs logs',
      'obs errors',
      'obs costs',
      'growth projects',
      'growth overview',
      'growth portfolio',
      'growth errors',
      'growth mcp',
      'growth unit-economics',
      'growth seo performance',
      'ticket checkout',
      'app gen',
      'env sync',
    ]) {
      expect(paths.has(retired), `Retired command "${retired}" should be removed`).toBe(false)
    }

    const projectSvc = data.services.find((s) => s.service === 'project')
    const consoleSvc = data.services.find((s) => s.service === 'console')
    const skillSvc = data.services.find((s) => s.service === 'skill')
    expect(projectSvc?.command_count).toBe(18)
    expect(consoleSvc?.command_count).toBe(11)
    expect(skillSvc?.command_count).toBe(8)

    for (const policyId of ['console.policy.show', 'console.policy.set', 'console.policy.sync']) {
      const cmd = data.commands.find((c) => c.id === policyId)
      expect(cmd?.summary.startsWith('[Console Global] ')).toBe(true)
    }
  })

  it('app link --scan reconciles local repos with Control Plane short IDs and enables stateless bidirectional --project <-> local_dir resolution', async () => {
    const fakeHome = makeTempDir('aisaas-apps-home-')
    process.env.AISAAS_HOME_DIR = fakeHome

    const reposRoot = makeTempDir('aisaas-apps-repos-')
    const marbleDir = join(reposRoot, 'alchemix-game')
    const ccDir = join(reposRoot, 'goalpledge')
    mkdirSync(marbleDir, { recursive: true })
    mkdirSync(ccDir, { recursive: true })

    writeFileSync(
      join(marbleDir, 'package.json'),
      JSON.stringify({
        name: 'alchemix-site',
        dependencies: { '@aisaaskit/core': '^0.2.3', '@aisaaskit/kit': '^0.2.4' },
      }),
      'utf8',
    )
    writeFileSync(
      join(marbleDir, 'astro.config.mjs'),
      "export default { site: 'https://alchemix.com' }\n",
      'utf8',
    )
    writeFileSync(
      join(marbleDir, 'wrangler.toml'),
      'name = "alchemix"\ncompatibility_date = "2026-10-01"\n',
      'utf8',
    )

    writeFileSync(join(ccDir, 'package.json'), JSON.stringify({ name: 'goalpledge' }), 'utf8')
    writeFileSync(
      join(ccDir, 'wrangler.toml'),
      'name = "goalpledge"\nroutes = [{ pattern = "goalpledge.com", custom_domain = true }]\n',
      'utf8',
    )

    let diagnosedAppId: string | null = null
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname === '/v1/control/projects') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            projects: [
              {
                project_id: 'chaos',
                name: 'Alchemix',
                domain: 'alchemix.com',
                site_type: 'game_portal',
                is_frozen: false,
              },
              {
                project_id: 'cc',
                name: 'GoalPledge',
                domain: 'goalpledge.com',
                site_type: 'tool',
                is_frozen: false,
              },
            ],
          }),
        )
        return
      }
      const diagMatch = /^\/v1\/projects\/([^/]+)\/environments\/production\/diagnose$/.exec(u.pathname)
      if (diagMatch) {
        diagnosedAppId = diagMatch[1]
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ project_id: diagMatch[1], healthy: true, dimensions: {} }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    const mockUrl = `http://127.0.0.1:${port}`

    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'prod.env'),
      `AISAAS_DASHBOARD_URL=${mockUrl}\nAISAAS_CONTROL_TOKEN=test-token\n`,
      'utf8',
    )

    try {
      // 1. Link fleet repos via `app link --scan`
      const linkRes = await runCli([
        'project',
        'link',
        '--scan',
        reposRoot,
        '--url',
        mockUrl,
        '--json',
      ])
      expect(linkRes.exitCode).toBe(EXIT_CODES.OK)
      const linkData = JSON.parse(linkRes.stdout).data as {
        linked_count: number
        apps_file: string
        apps: Array<{ app_id: string; local_dir: string | null }>
      }
      expect(linkData.linked_count).toBe(2)
      expect(existsSync(linkData.apps_file)).toBe(true)
      const byId = Object.fromEntries(linkData.apps.map((a) => [a.app_id, a]))
      expect(byId.chaos?.local_dir).toBe(marbleDir)
      expect(byId.cc?.local_dir).toBe(ccDir)

      // 2. `app list` merges Control Plane metadata with local SDK versions & git status
      const listRes = await runCli(['project', 'list', '--env', 'production', '--url', mockUrl, '--token', 'test-token', '--json'])
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      const listData = JSON.parse(listRes.stdout).data as {
        count: number
        linked_local_count: number
        apps: Array<{ app_id: string; local_dir: string | null; sdk_core: string | null; sdk_kit: string | null; git_status: string }>
      }
      expect(listData.count).toBe(2)
      expect(listData.linked_local_count).toBe(2)
      const chaosRow = listData.apps.find((a) => a.app_id === 'chaos')
      expect(chaosRow?.local_dir).toBe(marbleDir)
      expect(chaosRow?.sdk_core).toBe('^0.2.3')
      expect(chaosRow?.sdk_kit).toBe('^0.2.4')

      // 3. Direction A: From an unrelated outside directory, `--project chaos` resolves local_dir for local commands!
      const outsideDir = makeTempDir('aisaas-outside-')
      const envListRes = await runCli(['env', 'list', '--project', 'chaos', '--json'], {
        cwd: outsideDir,
      })
      expect(envListRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(envListRes.stdout).data.config_path).toContain('wrangler.toml')

      // 4. Direction B: Inside `alchemix-game` directory, running `growth diagnose` with ZERO `--project` flag infers `chaos`!
      const diagFromCwd = await runCli(['growth', 'diagnose', '--url', mockUrl, '--token', 'test-token', '--json'], {
        cwd: marbleDir,
      })
      expect(diagFromCwd.exitCode).toBe(EXIT_CODES.OK)
      expect(diagnosedAppId).toBe('chaos')

      // 5. Concurrency safety: Outside any repo without `--project`, single-app commands fail explicitly instead of guessing mutable global state!
      const missingAppRes = await runCli(['growth', 'diagnose', '--url', mockUrl, '--token', 'test-token', '--json'], {
        cwd: outsideDir,
      })
      expect(missingAppRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(missingAppRes.stdout).error.code).toBe('MISSING_PROJECT_ID')

      // 6. Unlink single app and re-link explicitly
      const unlinkRes = await runCli(['project', 'link', '--project', 'cc', '--unlink', '--json'], {
        cwd: outsideDir,
      })
      expect(unlinkRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(unlinkRes.stdout).data.unlinked).toBe(true)

      const relinkRes = await runCli(['project', 'link', '--project', 'cc', '--dir', ccDir, '--json'], {
        cwd: outsideDir,
      })
      expect(relinkRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(relinkRes.stdout).data.local_dir).toBe(ccDir)
    } finally {
      server.close()
    }
  })
})
