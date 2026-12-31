import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const BIN_PATH = resolve(process.cwd(), 'dist', 'bin.js')

describe('CLI 4-level progressive schema discovery & envelope contract', () => {
  it('supports all 4 progressive discovery levels and --all export', async () => {
    // Level 1: service catalog
    const l1 = await runCli(['schema', '--json'])
    expect(l1.exitCode).toBe(EXIT_CODES.OK)
    const env1 = CliEnvelopeSchema.parse(JSON.parse(l1.stdout))
    const d1 = env1.data as { level: string; services: Array<{ service: string }> }
    expect(d1.level).toBe('catalog')
    const serviceNames = d1.services.map((s) => s.service)
    expect(serviceNames).toEqual([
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
      'ws',
    ]) {
      expect(serviceNames).not.toContain(removed)
    }

    // Level 2: service groups ("project", "console", "ops")
    const l2Project = await runCli(['schema', 'project', '--json'])
    expect(l2Project.exitCode).toBe(EXIT_CODES.OK)
    const d2Project = JSON.parse(l2Project.stdout).data as {
      level: string
      service: string
      groups: Array<{ group: string }>
    }
    expect(d2Project.level).toBe('service')
    expect(d2Project.service).toBe('project')
    expect(d2Project.groups.map((g) => g.group)).toEqual(
      expect.arrayContaining(['assets', 'db', 'deploy', 'env', 'graph', 'qa', 'init', 'verify']),
    )

    const l2Console = await runCli(['schema', 'console', '--json'])
    expect(l2Console.exitCode).toBe(EXIT_CODES.OK)
    const d2Console = JSON.parse(l2Console.stdout).data as {
      level: string
      service: string
      groups: Array<{ group: string }>
    }
    expect(d2Console.level).toBe('service')
    expect(d2Console.service).toBe('console')
    expect(d2Console.groups.map((g) => g.group)).toEqual([
      'ai',
      'collector',
      'cred',
      'deploy',
      'init',
      'policy',
      'profile',
      'status',
      'workspace',
    ])

    const l2Ops = await runCli(['schema', 'ops', '--json'])
    expect(l2Ops.exitCode).toBe(EXIT_CODES.OK)
    const d2Ops = JSON.parse(l2Ops.stdout).data as {
      level: string
      service: string
      groups: Array<{ group: string }>
    }
    expect(d2Ops.level).toBe('service')
    expect(d2Ops.service).toBe('ops')
    expect(d2Ops.groups.map((g) => g.group)).toEqual([
      'brief',
      'cluster',
      'cron',
      'delay-queue',
      'inbox',
      'lock',
      'loops',
      'memory',
      'meta',
      'skill-metrics',
      'ticket',
    ])

    // Retired `platform` domain is rejected in schema lookup
    const l2RemovedPlatform = await runCli(['schema', 'platform', '--json'])
    expect(l2RemovedPlatform.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    // Level 3: resource ops ("project qa" & "project graph")
    const l3Qa = await runCli(['schema', 'project qa', '--json'])
    expect(l3Qa.exitCode).toBe(EXIT_CODES.OK)
    const d3Qa = JSON.parse(l3Qa.stdout).data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string }>
    }
    expect(d3Qa.level).toBe('resource')
    expect(d3Qa.service).toBe('project')
    expect(d3Qa.resource).toBe('project qa')
    expect(d3Qa.commands.map((c) => c.id)).toEqual([
      'project.qa.billing',
      'project.qa.mcp',
      'project.qa.pricing_parity',
      'project.qa.seo',
      'project.qa.smoke',
      'project.qa.walkthrough',
    ])

    const l3 = await runCli(['schema', 'project graph', '--json'])
    expect(l3.exitCode).toBe(EXIT_CODES.OK)
    const d3 = JSON.parse(l3.stdout).data as {
      level: string
      resource: string
      commands: Array<{ id: string }>
    }
    expect(d3.level).toBe('resource')
    expect(d3.commands.map((c) => c.id)).toEqual([
      'project.graph.diff',
      'project.graph.export',
      'project.graph.push',
      'project.graph.query',
    ])

    // Level 4: single command spec with --compact
    const l4 = await runCli(['schema', 'project graph diff', '--compact', '--json'])
    expect(l4.exitCode).toBe(EXIT_CODES.OK)
    const d4 = JSON.parse(l4.stdout).data as {
      level: string
      compact: boolean
      command: { id: string; path: string[]; risk: string; effects: Record<string, string> }
    }
    expect(d4.level).toBe('command')
    expect(d4.compact).toBe(true)
    expect(d4.command.id).toBe('project.graph.diff')
    expect(d4.command.path).toEqual(['project', 'graph', 'diff'])

    // --all full contract export
    const allRes = await runCli(['schema', '--all', '--format', 'json'])
    expect(allRes.exitCode).toBe(EXIT_CODES.OK)
    const dAll = (JSON.parse(allRes.stdout).data) as {
      level: string
      exit_codes: Record<string, number>
      commands: Array<{ id: string; path: string[] }>
    }
    expect(dAll.level).toBe('all')
    expect(dAll.exit_codes).toEqual(EXIT_CODES)
    expect(dAll.commands.length).toBeGreaterThanOrEqual(30)
    // Verify unique IDs and sorted order
    const ids = dAll.commands.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect([...ids].sort()).toEqual(ids)
  })

  it('outputs a single valid JSON object on stdout when invoked via dist/bin.js', () => {
    const raw = execFileSync(process.execPath, [BIN_PATH, 'version', '--json'], {
      encoding: 'utf8',
    })
    const trimmedLines = raw.trim().split('\n')
    expect(trimmedLines.length).toBe(1)
    const parsed = CliEnvelopeSchema.parse(JSON.parse(raw))
    expect(parsed.ok).toBe(true)
    expect(parsed.command_id).toBe('base.version')
  })
})
