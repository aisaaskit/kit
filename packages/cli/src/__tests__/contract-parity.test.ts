import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CommandSpec } from '@aisaaskit/contracts'
import { resolveMonorepoRoot } from '../core/constants.js'
import { EXPLICIT_ENV_COMMANDS, requiresExplicitEnvFlag } from '../core/registry.js'
import { createCliRuntime } from '../index.js'
import { MCP_READONLY_TOOLS } from '../services/essentials/mcp/server.js'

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
    'plugins/patrol/commands.json',
  ]

  for (const relPath of pluginCommandFiles) {
    const absPath = resolve(repoRoot, relPath)
    expect(existsSync(absPath), `Missing bundled plugin command file: ${relPath}`).toBe(true)
    const parsed = JSON.parse(readFileSync(absPath, 'utf8')) as unknown
    const raw = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { commands?: unknown[] })?.commands)
        ? (parsed as { commands: unknown[] }).commands
        : null
    expect(Array.isArray(raw), `${relPath} must export a JSON array or { commands: [] } of command specs`).toBe(true)
    for (const item of raw as unknown[]) {
      const spec = item as CommandSpec
      expect(typeof spec.id).toBe('string')
      expect(Array.isArray(spec.path)).toBe(true)
      audited.push({ source: relPath, spec })
    }
  }

  return audited
}

describe('CLI & bundled plugin contract parity', () => {
  const commands = collectAllAuditedCommands()

  it('discovers all built-in commands (including game & ml) and bundled patrol plugin specs', () => {
    const builtinCount = commands.filter((c) => c.source.startsWith('builtin:')).length
    const gameCount = commands.filter((c) => c.source === 'builtin:game').length
    const mlCount = commands.filter((c) => c.source === 'builtin:ml').length
    const patrolCount = commands.filter(
      (c) => c.source === 'plugins/patrol/commands.json',
    ).length

    expect(builtinCount).toBeGreaterThanOrEqual(240)
    expect(gameCount).toBe(9)
    expect(mlCount).toBe(15)
    expect(patrolCount).toBe(23)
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

  it('enforces zero legacy app/app-id flags in inputSchema.properties across all built-ins and patrol commands', () => {
    const violations: string[] = []
    for (const { source, spec } of commands) {
      const props = (spec.inputSchema?.properties ?? {}) as Record<string, unknown>
      if ('app' in props || 'app-id' in props) {
        violations.push(`${source} -> ${spec.id}: legacy "app"/"app-id" flag must be unified to "project"`)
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

  it('P1-01: keeps registry runtime --env enforcement in strict parity with schema --all, help metadata, and MCP tool bindings across built-ins + official patrol plugin', () => {
    const repoRoot = resolveMonorepoRoot()
    const { registry } = createCliRuntime({
      cwd: repoRoot,
      pluginDirs: [
        resolve(repoRoot, 'plugins', 'patrol'),
      ],
    })

    const allRegistered = registry.listAll()
    expect(allRegistered.length).toBeGreaterThanOrEqual(254)

    const envParityViolations: string[] = []
    for (const entry of allRegistered) {
      const spec = entry.spec
      if (!requiresExplicitEnvFlag(spec)) continue
      const inputSchema = spec.inputSchema as {
        properties?: { env?: { default?: unknown; description?: string } }
        required?: string[]
      }
      const envProp = inputSchema?.properties?.env
      const required = Array.isArray(inputSchema?.required) ? inputSchema.required : []
      if (!envProp) {
        envParityViolations.push(`${spec.id}: missing inputSchema.properties.env`)
        continue
      }
      if (envProp.default !== undefined) {
        envParityViolations.push(
          `${spec.id}: declares env.default="${String(envProp.default)}" despite runtime MISSING_REQUIRED_ENV enforcement`,
        )
      }
      if (!required.includes('env')) {
        envParityViolations.push(
          `${spec.id}: missing "env" in inputSchema.required despite runtime MISSING_REQUIRED_ENV enforcement`,
        )
      }
      if (typeof envProp.description === 'string' && /\(default(?:s)?\s*(?::|to)\s*[^)]*production/i.test(envProp.description)) {
        envParityViolations.push(
          `${spec.id}: env.description still claims production default ("${envProp.description}")`,
        )
      }
    }
    expect(envParityViolations).toEqual([])

    // Verify all explicit-env commands are marked required in registered specs
    for (const cmdId of EXPLICIT_ENV_COMMANDS) {
      const reg = registry.getById(cmdId)
      expect(reg, `Expected built-in command ${cmdId}`).toBeDefined()
      const required = (reg!.spec.inputSchema as { required?: string[] })?.required ?? []
      expect(required, `${cmdId} must require env in schema`).toContain('env')
    }

    // Verify every MCP read-only tool binds to an actual registered CLI command
    const mcpMismatches: string[] = []
    for (const tool of MCP_READONLY_TOOLS) {
      const matched = registry.matchCommand(tool.commandPath)
      if (!matched.command) {
        mcpMismatches.push(`${tool.name}: commandPath "${tool.commandPath.join(' ')}" not registered`)
      }
    }
    expect(mcpMismatches).toEqual([])

    // Verify schema --all exposes runtime capability metadata
    const schemaAll = registry.getSchemaForQuery(undefined, { all: true }) as {
      cli_entry_path?: string
      builtin_command_count?: number
      plugin_command_count?: number
      total_command_count?: number
      capability_digest?: string
    }
    expect(typeof schemaAll.cli_entry_path).toBe('string')
    expect(schemaAll.builtin_command_count).toBeGreaterThanOrEqual(231)
    expect(schemaAll.plugin_command_count).toBe(23)
    expect(schemaAll.total_command_count).toBe(allRegistered.length)
    expect(schemaAll.capability_digest).toMatch(/^[0-9a-f]{64}$/)
  })
})
