import { expect, it } from 'vitest'
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../index.js'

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
