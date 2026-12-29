import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { runCli } from '../index.js'

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      if (entry === 'node_modules' || entry === '.git') continue
      const full = join(dir, entry)
      const rel = relative(root, full).split('\\').join('/')
      // Ignore CLI audit logs written under .aisaas/state by the command dispatcher
      if (rel === '.aisaas/state' || rel.startsWith('.aisaas/state/')) continue
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else {
        out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex')
      }
    }
  }
  walk(root)
  return out
}

it('requires working auth + checkout modules, migration, journey and matching profile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aisaas-capability-'))
  try {
    const cmd = async (...args: string[]) =>
      JSON.parse(
        (await runCli(['project', ...args, '--dir', root, '--json'])).stdout,
      )
    expect((await cmd('init', 'Check')).ok).toBe(true)
    expect(existsSync(join(root, '.gitignore'))).toBe(true)
    const add = await cmd('add', 'billing')
    expect(add.data.capabilities).toContain('auth')
    expect(add.data.state).toBe('installed')
    expect((await cmd('add', 'billing')).data.modified_files).toEqual([])
    expect((await cmd('verify')).ok).toBe(true)
    for (const [file, pattern] of [
      ['server/commerce.ts', '@aisaaskit/kit/commerce'],
      ['server/index.ts', 'registerCommerce(app)'],
      ['database/migrations/0002_accounts.sql', 'accounts'],
      ['tests/business.mjs', 'upgrade'],
    ]) {
      const path = join(root, file)
      const orig = readFileSync(path, 'utf8')
      writeFileSync(path, orig.replaceAll(pattern, ''))
      expect((await cmd('verify')).ok, file).toBe(false)
      writeFileSync(path, orig)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('verifies dry-run, idempotent second add, and declared/installed/runtime_verified across all 13 capabilities (B09)', async () => {
  const all13 = [
    'auth',
    'billing',
    'credits',
    'email',
    'analytics',
    'seo',
    'ai',
    'agent',
    'game',
    'ml',
    'mcp-server',
    'extension',
    'extractor',
  ] as const
  const declaredOnly = new Set<string>(['ai', 'game'])

  for (const cap of all13) {
    const root = mkdtempSync(join(tmpdir(), `aisaas-cap-${cap}-`))
    try {
      const initRes = await runCli(['project', 'init', `Cap ${cap}`, '--dir', root, '--json'])
      expect(initRes.exitCode, `${cap} init`).toBe(0)

      const beforeDry = snapshotTree(root)
      const dryRes = await runCli(['project', 'add', cap, '--dir', root, '--dry-run', '--json'])
      expect(dryRes.exitCode, `${cap} dry-run`).toBe(0)
      const dryEnv = JSON.parse(dryRes.stdout)
      expect(dryEnv.ok, `${cap} dry-run ok`).toBe(true)
      expect(dryEnv.data.runtime_verified, `${cap} dry-run runtime_verified`).toBe(false)
      expect(snapshotTree(root), `${cap} dry-run must not touch disk`).toEqual(beforeDry)

      const firstRes = await runCli(['project', 'add', cap, '--dir', root, '--json'])
      expect(firstRes.exitCode, `${cap} first add`).toBe(0)
      const firstEnv = JSON.parse(firstRes.stdout)
      expect(firstEnv.ok, `${cap} first add ok`).toBe(true)
      expect(firstEnv.data.runtime_verified, `${cap} first add runtime_verified`).toBe(false)
      expect(Array.isArray(firstEnv.data.missing), `${cap} missing array`).toBe(true)

      if (declaredOnly.has(cap)) {
        expect(firstEnv.data.state, `${cap} must stay declared without impl`).toBe('declared')
        expect(firstEnv.verdict, `${cap} must not claim passed without impl`).toBe('inconclusive')
        expect(firstEnv.data.missing.length, `${cap} must report missing impl`).toBeGreaterThan(0)
      } else {
        expect(firstEnv.data.state, `${cap} state`).toBe('installed')
        expect(firstEnv.verdict, `${cap} verdict`).toBe('passed')
        expect(firstEnv.data.missing, `${cap} missing`).toEqual([])
      }

      const afterFirst = snapshotTree(root)
      const secondRes = await runCli(['project', 'add', cap, '--dir', root, '--json'])
      expect(secondRes.exitCode, `${cap} second add`).toBe(0)
      const secondEnv = JSON.parse(secondRes.stdout)
      expect(secondEnv.ok, `${cap} second add ok`).toBe(true)
      expect(secondEnv.data.modified_files ?? [], `${cap} second add modified_files`).toEqual([])
      expect(secondEnv.data.runtime_verified, `${cap} second add runtime_verified`).toBe(false)
      expect(snapshotTree(root), `${cap} second add must not mutate disk`).toEqual(afterFirst)
      if (declaredOnly.has(cap)) {
        expect(secondEnv.data.state, `${cap} second add stays declared`).toBe('declared')
        expect(secondEnv.verdict, `${cap} second add stays inconclusive`).toBe('inconclusive')
      }

      const verifyRes = await runCli(['project', 'verify', '--dir', root, '--json'])
      const verifyEnv = JSON.parse(verifyRes.stdout)
      if (declaredOnly.has(cap)) {
        expect(verifyEnv.ok, `${cap} verify must fail without impl`).toBe(false)
      } else {
        expect(verifyEnv.ok, `${cap} verify must pass`).toBe(true)
      }

      if (cap === 'credits') {
        const serverIndex = readFileSync(join(root, 'server', 'index.ts'), 'utf8')
        const serverCommerce = readFileSync(join(root, 'server', 'commerce.ts'), 'utf8')
        expect(serverIndex, 'credits must auto-wire GET /api/credits').toContain("app.get('/api/credits'")
        expect(serverCommerce, 'credits must auto-wire createProjectCreditsHooks').toContain(
          'createProjectCreditsHooks',
        )
        expect(serverCommerce, 'credits must auto-wire credits_pack').toContain("'credits_pack'")
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}, 60_000)
