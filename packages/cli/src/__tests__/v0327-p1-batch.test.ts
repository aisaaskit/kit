import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { getStringFlag, parseArgv } from '../core/argv.js'
import { createCliRuntime, runCli } from '../index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('v0.3.27 P1 batch regression tests', () => {
  describe('TK-d07bc9179cf9: CLI argv parser handles YAML frontmatter "---" and multiline values', () => {
    it('accepts --markdown starting with YAML frontmatter "---" and preserves following flags', () => {
      const md = '---\nslug: competitor/example\ntitle: Test\n---\n# Title\nBody'
      const parsed = parseArgv([
        'wiki',
        'write',
        'competitor/example',
        '--type',
        'competitor',
        '--title',
        'Test',
        '--markdown',
        md,
        '--env',
        'production',
        '--json',
      ])
      expect(parsed.positionals).toEqual(['wiki', 'write', 'competitor/example'])
      expect(getStringFlag(parsed.flags, 'markdown')).toBe(md)
      expect(getStringFlag(parsed.flags, 'env')).toBe('production')
      expect(parsed.flags['json']).toBe(true)
    })

    it('accepts single-line "---", markdown bullets, and negative numeric literals while rejecting missing flag values', () => {
      const parsed1 = parseArgv(['--markdown', '---', '--summary', '- first bullet', '--offset', '-5'])
      expect(getStringFlag(parsed1.flags, 'markdown')).toBe('---')
      expect(getStringFlag(parsed1.flags, 'summary')).toBe('- first bullet')
      expect(getStringFlag(parsed1.flags, 'offset')).toBe('-5')

      const parsed2 = parseArgv(['wiki', 'write', 'x', '--markdown', '--json'])
      expect(parsed2.flags['markdown']).toBe(true)
      expect(parsed2.flags['json']).toBe(true)
    })
  })

  describe('TK-f2483e042fb3: game-portal SolverPage renders inline role=alert on empty submit', () => {
    it('sets validationError and renders role="alert" when board input is empty', () => {
      const solverSrc = readFileSync(
        resolve(REPO_ROOT, 'templates/game-portal/web/src/pages/SolverPage.tsx'),
        'utf8',
      )
      expect(solverSrc).toContain('role="alert"')
      expect(solverSrc).toContain('setValidationError(')
      expect(solverSrc).toContain('aria-invalid=')
    })
  })

  describe('TK-b3a7231b7a26: html_handling:"none", /google*.html passthrough, and billing --model plan-a-credits', () => {
    it('configures html_handling: "none" and verbatim /google*.html passthrough in templates', () => {
      for (const tpl of ['tool-first', 'game-portal']) {
        const wrangler = readFileSync(resolve(REPO_ROOT, `templates/${tpl}/wrangler.jsonc`), 'utf8')
        expect(wrangler).toContain('"html_handling": "none"')
        const serverIndex = readFileSync(resolve(REPO_ROOT, `templates/${tpl}/server/index.ts`), 'utf8')
        expect(serverIndex).toMatch(/google\[a-f0-9\]\+\\\.html/)
      }
    })

    it('scaffolds Plan A credits ledger when running project add billing --model plan-a-credits', async () => {
      const root = makeTempDir('aisaas-v0327-billing-')
      const appDir = join(root, 'credits-app')
      const initRes = await runCli(
        ['project', 'init', 'Credits App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const addRes = await runCli(
        ['project', 'add', 'billing', '--model', 'plan-a-credits', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)
      const parsed = JSON.parse(addRes.stdout)
      expect(parsed.data.model).toBe('plan-a-credits')
      expect(parsed.data.capabilities).toContain('billing')
      expect(parsed.data.capabilities).toContain('credits')
      expect(parsed.data.credits_scaffold?.migration_file).toMatch(/kit_credits_ledger\.sql$/)
      expect(existsSync(join(appDir, 'server/credits.ts'))).toBe(true)
      expect(existsSync(join(appDir, parsed.data.credits_scaffold.migration_file))).toBe(true)
    })
  })

  describe('TK-6f065d588f3f: project add mcp-server --with-user-keys scaffolds D1 user_api_keys', () => {
    it('scaffolds D1 user_api_keys migration and actorKey lookup idempotently', async () => {
      const root = makeTempDir('aisaas-v0327-mcp-')
      const appDir = join(root, 'mcp-keys-app')
      const initRes = await runCli(
        ['project', 'init', 'MCP Keys App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const addRes = await runCli(
        ['project', 'add', 'mcp-server', '--with-user-keys', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(addRes.stdout).data
      expect(data.with_user_keys).toBe(true)
      expect(data.migration_file).toMatch(/mcp_user_api_keys\.sql$/)
      expect(existsSync(join(appDir, data.migration_file))).toBe(true)

      const mcpSrc = readFileSync(join(appDir, 'server/mcp.ts'), 'utf8')
      expect(mcpSrc).toContain('FROM user_api_keys WHERE key_hash = ?')
      expect(mcpSrc).toContain('account:${row.account_id}')
      expect(mcpSrc).toContain('ctx.auth.actorKey')

      // Idempotent second run does not create duplicate migration
      const secondRes = await runCli(
        ['project', 'add', 'mcp-server', '--with-user-keys', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(secondRes.exitCode).toBe(EXIT_CODES.OK)
      const data2 = JSON.parse(secondRes.stdout).data
      expect(data2.migration_file).toBeNull()
    })
  })

  describe('TK-d7e64aec60d9: qa walkthrough exposes --paths alias and rerun_command schema', () => {
    it('declares --paths, --path, and rerun_command in qa.walkthrough spec', () => {
      const { registry } = createCliRuntime({ cwd: REPO_ROOT })
      const spec = registry.getById('project.qa.walkthrough')?.spec
      const inProps = spec?.inputSchema?.properties as Record<string, { type?: string }> | undefined
      const outProps = spec?.outputSchema?.properties as Record<string, { type?: string }> | undefined
      expect(inProps?.['paths']?.type).toBe('string')
      expect(inProps?.['path']?.type).toBe('string')
      expect(outProps?.['rerun_command']?.type).toBe('string')
    })

    it('rejects empty --paths with INVALID_ROUTES error', async () => {
      const root = makeTempDir('aisaas-v0327-wt-')
      const appDir = join(root, 'wt-app')
      await runCli(['project', 'init', 'WT App', '--template', 'tool-first', '--dir', appDir, '--json'], {
        cwd: root,
      })
      const res = await runCli(['project', 'qa', 'walkthrough', '--dir', appDir, '--paths', ',,,', '--json'], {
        cwd: root,
      })
      expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const parsed = JSON.parse(res.stdout)
      expect(parsed.error?.code).toBe('INVALID_ROUTES')
    })
  })
})
