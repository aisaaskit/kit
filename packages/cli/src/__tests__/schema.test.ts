import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/core/contracts'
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
    expect(serviceNames).not.toContain('app')
    expect(serviceNames).not.toContain('control')
    expect(serviceNames).not.toContain('context')
    expect(serviceNames).not.toContain('agent')
    expect(serviceNames).not.toContain('ticket')
    expect(serviceNames).not.toContain('promote')
    expect(serviceNames).not.toContain('ws')

    // Level 2: service groups
    const l2 = await runCli(['schema', 'qa', '--json'])
    expect(l2.exitCode).toBe(EXIT_CODES.OK)
    const d2 = JSON.parse(l2.stdout).data as {
      level: string
      service: string
      groups: Array<{ group: string }>
    }
    expect(d2.level).toBe('service')
    expect(d2.service).toBe('qa')
    expect(d2.groups.map((g) => g.group)).toEqual(['billing', 'mcp', 'pricing-parity', 'seo', 'smoke', 'walkthrough'])

    // Level 3: resource ops ("project graph")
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
