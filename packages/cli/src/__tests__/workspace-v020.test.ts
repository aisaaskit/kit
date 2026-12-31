import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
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
  it('enforces v0.6.0 Option A 7-domain + CLI tools service topology, strict <=4 depth bounds, removes ws/use/obs/platform complexity, and registers core project/growth/console/ops commands', async () => {
    const schemaRes = await runCli(['schema', '--all', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(schemaRes.stdout).data as {
      cli_version: string
      cli_api: string
      services: Array<{ service: string; command_count: number; group_counts: Record<string, number> }>
      commands: Array<{ id: string; path: string[]; summary: string }>
    }

    expect(data.cli_version).toBe(CLI_VERSION)
    expect(data.cli_api).toBe('2.0.0')

    const services = data.services.map((s) => s.service)
    expect(services).toEqual([
      'base',
      'console',
      'discover',
      'game',
      'growth',
      'ml',
      'ops',
      'plugin',
      'project',
      'schema',
      'skill',
    ])
    for (const removed of [
      'platform',
      'ai',
      'deploy',
      'mail',
      'meta',
      'qa',
      'wiki',
      'workspace',
      'db',
      'env',
      'app',
      'control',
      'context',
      'agent',
      'ticket',
      'promote',
      'obs',
      'ws',
    ]) {
      expect(services).not.toContain(removed)
    }

    // Strict depth <= 4 across ALL commands (0 depth-5 commands!), and <= 3 for `project`, `growth`, and non-wiki `discover`
    for (const cmd of data.commands) {
      expect(cmd.path.length, `Command "${cmd.path.join(' ')}" exceeds depth 4`).toBeLessThanOrEqual(4)
      if (
        cmd.path[0] === 'project' ||
        cmd.path[0] === 'growth' ||
        (cmd.path[0] === 'discover' && cmd.path[1] !== 'wiki')
      ) {
        expect(cmd.path.length, `Command "${cmd.path.join(' ')}" exceeds depth 3`).toBeLessThanOrEqual(3)
      }
    }

    const paths = new Set(data.commands.map((c) => c.path.join(' ')))
    for (const expected of [
      'update',
      'doctor',
      'discover wiki query',
      'discover wiki topic list',
      'console init',
      'console status',
      'console deploy',
      'console profile list',
      'console policy show',
      'console policy set',
      'console policy sync',
      'console workspace list',
      'project list',
      'project link',
      'project register',
      'project freeze',
      'project logs',
      'project env secrets',
      'project env set',
      'project env diff',
      'project env provision',
      'project deploy status',
      'project deploy push',
      'console ai gateways list',
      'console ai routing show',
      'console ai eval run',
      'project qa smoke',
      'project qa walkthrough',
      'project qa seo',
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
      'growth mail list',
      'ops ticket list',
      'ops ticket create',
      'ops ticket claim',
      'ops ticket close',
      'ops memory search',
      'ops meta next',
      'ops meta gate',
      'skill install',
      'plugin list',
      'plugin install',
    ]) {
      expect(paths.has(expected), `Expected command "${expected}" to be registered`).toBe(true)
    }

    // Retired stateful ws/use, v0.5 `platform *` wrapper, and legacy v0.1.x duplicates MUST NOT exist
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
      'platform console status',
      'platform ops ticket list',
      'platform skill install',
      'platform mcp serve',
      'platform ai gateways list',
      'platform wiki query',
      'platform mail list',
    ]) {
      expect(paths.has(retired), `Retired command "${retired}" should be removed`).toBe(false)
    }

    const discoverSvc = data.services.find((s) => s.service === 'discover')
    const projectSvc = data.services.find((s) => s.service === 'project')
    const growthSvc = data.services.find((s) => s.service === 'growth')
    const gameSvc = data.services.find((s) => s.service === 'game')
    const mlSvc = data.services.find((s) => s.service === 'ml')
    const consoleSvc = data.services.find((s) => s.service === 'console')
    const opsSvc = data.services.find((s) => s.service === 'ops')
    const skillSvc = data.services.find((s) => s.service === 'skill')
    const pluginSvc = data.services.find((s) => s.service === 'plugin')
    expect(data.services.find((s) => s.service === 'mcp')).toBeUndefined()
    expect(discoverSvc?.command_count).toBe(45)
    expect(discoverSvc?.group_counts.wiki).toBe(23)
    expect(projectSvc?.command_count).toBe(46)
    expect(projectSvc?.group_counts.deploy).toBe(7)
    expect(projectSvc?.group_counts.qa).toBe(6)
    expect(growthSvc?.command_count).toBe(65)
    expect(growthSvc?.group_counts.mail).toBe(6)
    expect(growthSvc?.group_counts.publish).toBe(9)
    expect(growthSvc?.group_counts.review).toBe(1)
    expect(gameSvc?.command_count).toBe(9)
    expect(gameSvc?.group_counts.policy).toBe(2)
    expect(gameSvc?.group_counts.ads).toBe(1)
    expect(mlSvc?.command_count).toBe(15)
    expect(mlSvc?.group_counts.dataset).toBe(4)
    expect(mlSvc?.group_counts.model).toBe(9)
    expect(mlSvc?.group_counts.provider).toBe(2)
    expect(consoleSvc?.command_count).toBe(40)
    expect(consoleSvc?.group_counts.ai).toBe(15)
    expect(consoleSvc?.group_counts.workspace).toBe(6)
    expect(opsSvc?.command_count).toBe(40)
    expect(opsSvc?.group_counts.cluster).toBe(12)
    expect(opsSvc?.group_counts.ticket).toBe(9)
    expect(opsSvc?.group_counts.lock).toBe(2)
    expect(opsSvc?.group_counts.meta).toBe(2)
    expect(skillSvc?.command_count).toBe(8)
    expect(pluginSvc?.command_count).toBe(2)
    expect(data.commands.length).toBe(279)

    for (const policyId of [
      'console.policy.show',
      'console.policy.set',
      'console.policy.sync',
    ]) {
      const cmd = data.commands.find((c) => c.id === policyId)
      expect(cmd?.summary.startsWith('[Console Global] ')).toBe(true)
    }
  })

  it('app link --scan reconciles local repos with Control Plane short IDs and enables stateless bidirectional --project <-> local_dir resolution', async () => {
    const fakeHome = makeTempDir('aisaas-apps-home-')
    process.env.AISAAS_HOME_DIR = fakeHome

    const reposRoot = makeTempDir('aisaas-apps-repos-')
    const marbleDir = join(reposRoot, 'example-app')
    const ccDir = join(reposRoot, 'challengecontract')
    mkdirSync(marbleDir, { recursive: true })
    mkdirSync(ccDir, { recursive: true })

    writeFileSync(
      join(marbleDir, 'package.json'),
      JSON.stringify({
        name: 'chaoschemy-site',
        dependencies: { '@aisaaskit/core': '^0.2.3', '@aisaaskit/kit': '^0.2.4' },
      }),
      'utf8',
    )
    writeFileSync(
      join(marbleDir, 'astro.config.mjs'),
      "export default { site: 'https://chaoschemy.com' }\n",
      'utf8',
    )
    writeFileSync(
      join(marbleDir, 'wrangler.toml'),
      'name = "chaoschemy"\ncompatibility_date = "2026-10-01"\n',
      'utf8',
    )

    writeFileSync(join(ccDir, 'package.json'), JSON.stringify({ name: 'challengecontract' }), 'utf8')
    writeFileSync(
      join(ccDir, 'wrangler.toml'),
      'name = "challengecontract"\nroutes = [{ pattern = "challengecontract.com", custom_domain = true }]\n',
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
                name: 'Chaoschemy',
                domain: 'chaoschemy.com',
                site_type: 'game_portal',
                is_frozen: false,
              },
              {
                project_id: 'cc',
                name: 'ChallengeContract',
                domain: 'challengecontract.com',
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
      const envListRes = await runCli(['project', 'env', 'list', '--project', 'chaos', '--json'], {
        cwd: outsideDir,
      })
      expect(envListRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(envListRes.stdout).data.config_path).toContain('wrangler.toml')

      // 4. Direction B: Inside `example-app` directory, running `growth diagnose` with ZERO `--project` flag infers `chaos`!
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
