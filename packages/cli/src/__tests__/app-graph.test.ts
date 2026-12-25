import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppGraphSchema, DEFAULT_SDK_VERSION_POLICY, EXIT_CODES, GraphDiffSchema } from '@aisaaskit/core/contracts'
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

describe('app init, AppGraph export/query/diff breaking gate, and app adopt --dry-run', () => {
  it('scaffolds tool-first app, exports AppGraph, and exits 7 when a funnel-referenced tracking_event is removed', async () => {
    const workDir = makeTempDir('aisaas-app-init-')
    const appDir = join(workDir, 'demo-tool')

    // 1. app init
    const initRes = await runCli(
      ['project', 'init', 'Demo Tool', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(appDir, '.aisaas', 'profile.yaml'))).toBe(true)
    expect(existsSync(join(appDir, 'shared', 'tracking.ts'))).toBe(true)
    expect(existsSync(join(appDir, 'aisaas.lock'))).toBe(true)
    expect(existsSync(join(appDir, 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(appDir, 'wrangler.jsonc'))).toBe(true)

    // Auth, billing and browser adapters shipped in Kit 0.2. Pinned versions match policy recommended.
    const dependencies = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).dependencies
    expect(dependencies['@aisaaskit/core']).toBe(`^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}`)
    expect(dependencies['@aisaaskit/kit']).toBe(`^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended}`)

    // 2. app verify passes cleanly on freshly scaffolded app
    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: workDir })
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(verifyRes.stdout).verdict).toBe('passed')

    // 3. Export base graph
    const baseGraphFile = join(workDir, 'base-graph.json')
    const exp1 = await runCli(
      ['project', 'graph', 'export', '--dir', appDir, '--out', baseGraphFile, '--json'],
      { cwd: workDir },
    )
    expect(exp1.exitCode).toBe(EXIT_CODES.OK)
    const baseGraph = AppGraphSchema.parse(JSON.parse(readFileSync(baseGraphFile, 'utf8')))
    expect(baseGraph.nodes.some((n) => n.id === 'tracking_event:tool_generated')).toBe(true)
    expect(baseGraph.nodes.some((n) => n.id === 'funnel:core_tool')).toBe(true)
    expect(
      baseGraph.edges.some(
        (e) =>
          e.from === 'tracking_event:tool_generated' &&
          e.to === 'funnel:core_tool' &&
          e.kind === 'feeds_funnel',
      ),
    ).toBe(true)

    // Query node
    const queryRes = await runCli(
      ['project', 'graph', 'query', 'tracking_event:tool_generated', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(queryRes.exitCode).toBe(EXIT_CODES.OK)
    const queryData = JSON.parse(queryRes.stdout).data as { affected_node_ids: string[] }
    expect(queryData.affected_node_ids).toContain('funnel:core_tool')

    // 4. Delete funnel-referenced tracking_event `tool_generated` from shared/tracking.ts
    const trackingPath = join(appDir, 'shared', 'tracking.ts')
    const origTracking = readFileSync(trackingPath, 'utf8')
    const mutatedTracking = origTracking.replace(
      /\s*tool_generated:\s*\{[\s\S]*?destinations:\s*\[[^\]]*\],\s*\},/,
      '',
    )
    expect(mutatedTracking).not.toContain('tool_generated:')
    writeFileSync(trackingPath, mutatedTracking, 'utf8')

    // Export head graph
    const headGraphFile = join(workDir, 'head-graph.json')
    const exp2 = await runCli(
      ['project', 'graph', 'export', '--dir', appDir, '--out', headGraphFile, '--json'],
      { cwd: workDir },
    )
    expect(exp2.exitCode).toBe(EXIT_CODES.OK)

    // 5. app graph diff MUST exit with 7 (GATE_FAILED), has_breaking: true, and list affected_node_ids
    const diffRes = await runCli(['project', 'graph', 'diff', baseGraphFile, headGraphFile, '--json'], {
      cwd: workDir,
    })
    expect(diffRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const diffEnv = JSON.parse(diffRes.stdout)
    expect(diffEnv.ok).toBe(false)
    expect(diffEnv.verdict).toBe('failed')
    const diff = GraphDiffSchema.parse(diffEnv.data)
    expect(diff.has_breaking).toBe(true)
    expect(diff.affected_node_ids).toEqual(
      expect.arrayContaining(['tracking_event:tool_generated', 'funnel:core_tool']),
    )
    expect(diff.findings.some((f) => f.severity === 'breaking' && f.code === 'FUNNEL_TRACKING_EVENT_REMOVED')).toBe(
      true,
    )
  })

  it('app adopt --dry-run inspects a fixture repo cleanly without modifying or creating any file', async () => {
    const fixtureDir = makeTempDir('aisaas-adopt-fixture-')
    mkdirSync(join(fixtureDir, 'src', 'pages'), { recursive: true })
    mkdirSync(join(fixtureDir, 'worker'), { recursive: true })
    writeFileSync(
      join(fixtureDir, 'package.json'),
      JSON.stringify({ name: 'shopguard-fixture', dependencies: { astro: '^5.0.0' } }),
      'utf8',
    )
    writeFileSync(join(fixtureDir, 'src', 'pages', 'index.astro'), '<h1>DTC Fixture</h1>', 'utf8')
    writeFileSync(join(fixtureDir, 'worker', 'index.ts'), 'export default { fetch() {} }', 'utf8')
    writeFileSync(join(fixtureDir, 'wrangler.toml'), 'name = "shopguard"\n[env.production]\nname = "shopguard-prod"\n', 'utf8')

    const beforeEntries = readdirSync(fixtureDir).sort()

    const adoptRes = await runCli(['project', 'adopt', '--dir', fixtureDir, '--dry-run', '--json'])
    expect(adoptRes.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(adoptRes.stdout).data as {
      dry_run: boolean
      detected: { framework: string; route_count: number; wrangler_config: string }
      gaps: Array<{ area: string }>
      modified_files: string[]
    }

    expect(data.dry_run).toBe(true)
    expect(data.detected.framework).toBe('astro')
    expect(data.detected.route_count).toBe(1)
    expect(data.detected.wrangler_config).toBe('wrangler.toml')
    expect(data.gaps.map((g) => g.area)).toEqual(expect.arrayContaining(['config', 'profile', 'tracking']))
    expect(data.modified_files).toEqual([])

    // Verify ZERO files were created or altered
    const afterEntries = readdirSync(fixtureDir).sort()
    expect(afterEntries).toEqual(beforeEntries)
    expect(existsSync(join(fixtureDir, '.aisaas'))).toBe(false)
  })
})
