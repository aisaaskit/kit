import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const AGENT_DIR = resolve(__dirname, '..', '..')
const AGENT_SRC_DIR = resolve(AGENT_DIR, 'src')
const AGENT_PKG_PATH = resolve(AGENT_DIR, 'package.json')

const INTERNAL_ONLY_MODULES = new Set(['_webcrypto.ts', 'agent.ts'])

const EXPECTED_SUBPATHS = [
  '.',
  './eval',
  './skills',
  './sandbox',
  './workspace-fs',
  './mcp-client',
  './mcp-server',
] as const

interface ExportEntry {
  types: string
  default: string
}

describe('@aisaaskit/agent subpath exports & packaging contract', () => {
  const pkg = JSON.parse(readFileSync(AGENT_PKG_PATH, 'utf8')) as {
    name: string
    version: string
    files?: string[]
    exports: Record<string, ExportEntry>
  }

  it('declares clean v0.4.0 subpaths (no legacy agent-eval/agent-skills names) and exports every non-internal src module', () => {
    expect(pkg.name).toBe('@aisaaskit/agent')
    expect(pkg.version).toBe('0.7.11')
    expect(pkg.files).toContain('dist')
    expect(Object.keys(pkg.exports).sort()).toEqual([...EXPECTED_SUBPATHS].sort())
    expect(pkg.exports['./agent-eval']).toBeUndefined()
    expect(pkg.exports['./agent-skills']).toBeUndefined()

    const srcModules = readdirSync(AGENT_SRC_DIR)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
      .filter((f) => !INTERNAL_ONLY_MODULES.has(f))

    const exportedModules = new Set(
      Object.values(pkg.exports).map((entry) => `${basename(entry.default, '.js')}.ts`),
    )

    for (const file of srcModules) {
      expect(
        exportedModules.has(file),
        `Non-internal module src/${file} is missing from packages/agent/package.json#exports`,
      ).toBe(true)
    }

    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      const srcFile = resolve(AGENT_SRC_DIR, `${basename(entry.default, '.js')}.ts`)
      expect(
        existsSync(srcFile),
        `Export "${subpath}" references missing source file ${srcFile}`,
      ).toBe(true)
    }
  })

  it('ships compiled dist/*.js and dist/*.d.ts for every declared subpath export', async () => {
    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      const jsPath = resolve(AGENT_DIR, entry.default)
      const dtsPath = resolve(AGENT_DIR, entry.types)
      expect(existsSync(jsPath), `Missing built JS for "${subpath}": ${jsPath}`).toBe(true)
      expect(existsSync(dtsPath), `Missing built d.ts for "${subpath}": ${dtsPath}`).toBe(true)
    }

    const rootMod = await import(pathToFileURL(resolve(AGENT_DIR, pkg.exports['.'].default)).href)
    expect(typeof rootMod.createAgent).toBe('function')
    expect(typeof rootMod.createAgentHandlers).toBe('function')
    expect(typeof rootMod.createSingletonAgentRuntime).toBe('function')
    expect(typeof rootMod.createMcpServer).toBe('function')
    expect(typeof rootMod.createHttpSandboxAdapter).toBe('function')
    expect(typeof rootMod.createMemoryWorkspaceFS).toBe('function')
    expect(typeof rootMod.agentEval?.runAgentEval).toBe('function')
    expect(typeof rootMod.skills?.createDynamicAgentCapabilities).toBe('function')

    const evalMod = await import(pathToFileURL(resolve(AGENT_DIR, pkg.exports['./eval'].default)).href)
    expect(typeof evalMod.runAgentEval).toBe('function')
    expect(typeof evalMod.compareAgentEvals).toBe('function')

    const skillsMod = await import(pathToFileURL(resolve(AGENT_DIR, pkg.exports['./skills'].default)).href)
    expect(typeof skillsMod.createAgentSkillRegistry).toBe('function')
    expect(typeof skillsMod.createDynamicAgentCapabilities).toBe('function')

    const sandboxMod = await import(pathToFileURL(resolve(AGENT_DIR, pkg.exports['./sandbox'].default)).href)
    expect(typeof sandboxMod.createHttpSandboxAdapter).toBe('function')
    expect(typeof sandboxMod.createSandboxTools).toBe('function')

    const wsMod = await import(pathToFileURL(resolve(AGENT_DIR, pkg.exports['./workspace-fs'].default)).href)
    expect(typeof wsMod.createMemoryWorkspaceFS).toBe('function')
    expect(typeof wsMod.createWorkspaceFsTools).toBe('function')

    const mcpClientMod = await import(pathToFileURL(resolve(AGENT_DIR, pkg.exports['./mcp-client'].default)).href)
    expect(typeof mcpClientMod.createMcpHttpClient).toBe('function')

    const mcpServerMod = await import(pathToFileURL(resolve(AGENT_DIR, pkg.exports['./mcp-server'].default)).href)
    expect(typeof mcpServerMod.createMcpServer).toBe('function')
    expect(typeof mcpServerMod.createMcpServerHandler).toBe('function')
  })
})
