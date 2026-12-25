import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CommandSpec } from '@aisaaskit/core/contracts'
import { resolveMonorepoRoot } from '../core/constants.js'
import { createCliRuntime } from '../index.js'

const GLOBAL_FLAGS = new Set<string>([
  'json',
  'format',
  'dir',
  'env',
  'dry-run',
  'yes',
  'help',
  'url',
  'token',
  'project',
])

interface AuditedCommand {
  source: string
  spec: CommandSpec
}

function extractLongFlagsFromExample(example: string): string[] {
  const flags: string[] = []
  const re = /(?:^|\s)--([a-zA-Z0-9][a-zA-Z0-9_-]*)(?==|\s|$)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(example)) !== null) {
    flags.push(match[1])
  }
  return flags
}

function collectAllAuditedCommands(): AuditedCommand[] {
  const repoRoot = resolveMonorepoRoot()
  const { registry } = createCliRuntime({ cwd: '/tmp' })
  const audited: AuditedCommand[] = registry.listAll().map((entry) => ({
    source: `builtin:${entry.service}`,
    spec: entry.spec,
  }))

  const pluginCommandFiles = [
    'plugins/game/commands.json',
    'plugins/ml/commands.json',
  ]

  for (const relPath of pluginCommandFiles) {
    const absPath = resolve(repoRoot, relPath)
    expect(existsSync(absPath), `Missing bundled plugin command file: ${relPath}`).toBe(true)
    const raw = JSON.parse(readFileSync(absPath, 'utf8')) as unknown[]
    expect(Array.isArray(raw), `${relPath} must export a JSON array of command specs`).toBe(true)
    for (const item of raw) {
      const spec = item as CommandSpec
      expect(typeof spec.id).toBe('string')
      expect(Array.isArray(spec.path)).toBe(true)
      audited.push({ source: relPath, spec })
    }
  }

  const patrolCommandsPath = resolve(
    repoRoot,
    '..',
    'site-growth-patrol',
    'orchestrator',
    'plugins',
    'patrol',
    'commands.json',
  )
  if (existsSync(patrolCommandsPath)) {
    const rawPatrol = JSON.parse(readFileSync(patrolCommandsPath, 'utf8')) as unknown
    const patrolArr = Array.isArray(rawPatrol)
      ? rawPatrol
      : Array.isArray((rawPatrol as { commands?: unknown[] })?.commands)
        ? (rawPatrol as { commands: unknown[] }).commands
        : []
    for (const item of patrolArr) {
      const spec = item as CommandSpec
      audited.push({ source: 'patrol/commands.json', spec })
    }
  }

  return audited
}

describe('CLI & bundled plugin contract parity', () => {
  const commands = collectAllAuditedCommands()

  it('discovers all built-in commands and bundled game/ml plugin specs', () => {
    const builtinCount = commands.filter((c) => c.source.startsWith('builtin:')).length
    const gameCount = commands.filter((c) => c.source === 'plugins/game/commands.json').length
    const mlCount = commands.filter((c) => c.source === 'plugins/ml/commands.json').length

    expect(builtinCount).toBeGreaterThanOrEqual(70)
    expect(gameCount).toBeGreaterThanOrEqual(8)
    expect(mlCount).toBeGreaterThanOrEqual(10)
  })

  it('enforces zero camelCase long flags in inputSchema.properties across built-ins and plugins', () => {
    const violations: string[] = []
    for (const { source, spec } of commands) {
      const props = (spec.inputSchema?.properties ?? {}) as Record<string, unknown>
      for (const flagKey of Object.keys(props)) {
        if (/[A-Z]/.test(flagKey)) {
          violations.push(`${source} -> ${spec.id}: camelCase flag "${flagKey}" (use kebab-case)`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('verifies every --<flag> referenced in examples[] is declared in inputSchema.properties or global flags', () => {
    const violations: string[] = []
    for (const { source, spec } of commands) {
      const props = (spec.inputSchema?.properties ?? {}) as Record<string, unknown>
      const declared = new Set(Object.keys(props))
      for (const example of spec.examples ?? []) {
        for (const flag of extractLongFlagsFromExample(example)) {
          if (!declared.has(flag) && !GLOBAL_FLAGS.has(flag)) {
            violations.push(
              `${source} -> ${spec.id}: example flag "--${flag}" not declared in inputSchema.properties (example: "${example}")`,
            )
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('verifies every inputSchema.required entry exists in inputSchema.properties', () => {
    const violations: string[] = []
    for (const { source, spec } of commands) {
      const props = (spec.inputSchema?.properties ?? {}) as Record<string, unknown>
      const declared = new Set(Object.keys(props))
      const required = Array.isArray(spec.inputSchema?.required)
        ? (spec.inputSchema.required as string[])
        : []
      for (const reqKey of required) {
        if (!declared.has(reqKey)) {
          violations.push(
            `${source} -> ${spec.id}: required key "${reqKey}" missing from inputSchema.properties`,
          )
        }
      }
    }
    expect(violations).toEqual([])
  })
})
