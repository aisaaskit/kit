import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TK-ee2a26d463bd: project init & adopt default UTF-8 headers for /llms.txt, /robots.txt, /sitemap.xml', () => {
  it('project init (tool-first and game-portal) ships public/_headers and createUtf8StaticTextMiddleware', async () => {
    for (const template of ['tool-first', 'game-portal'] as const) {
      const targetDir = makeTempDir(`aisaas-init-utf8-${template}-`)
      const res = await runCli(
        ['project', 'init', `demo-${template}`, '--template', template, '--dir', targetDir, '--json'],
        { cwd: targetDir, disableTelemetry: true },
      )
      expect(res.exitCode, res.stdout).toBe(EXIT_CODES.OK)

      const headersPath = join(targetDir, 'public', '_headers')
      expect(existsSync(headersPath)).toBe(true)
      const headersText = readFileSync(headersPath, 'utf8')
      expect(headersText).toContain('/llms.txt\n  Content-Type: text/plain; charset=utf-8')
      expect(headersText).toContain('/robots.txt\n  Content-Type: text/plain; charset=utf-8')
      expect(headersText).toContain('/sitemap.xml\n  Content-Type: application/xml; charset=utf-8')

      const serverIndex = readFileSync(join(targetDir, 'server', 'index.ts'), 'utf8')
      expect(serverIndex).toContain('createUtf8StaticTextMiddleware')
    }
  })

  it('project adopt --tier1 creates or idempotently augments public/_headers while preserving existing HSTS headers', async () => {
    const dir = makeTempDir('aisaas-adopt-utf8-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'winterarccontract', private: true }, null, 2) + '\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'public', '_headers'),
      '/*\n  Strict-Transport-Security: max-age=31536000\n',
      'utf8',
    )

    // Dry-run plans update without mutating disk
    const dryRes = await runCli(
      ['project', 'adopt', '--dir', dir, '--tier1', '--dry-run', '--json'],
      { cwd: dir, disableTelemetry: true },
    )
    expect(dryRes.exitCode, dryRes.stdout).toBe(EXIT_CODES.OK)
    expect(readFileSync(join(dir, 'public', '_headers'), 'utf8')).not.toContain('/llms.txt')

    // Apply augments public/_headers
    const applyRes = await runCli(
      ['project', 'adopt', '--dir', dir, '--tier1', '--json'],
      { cwd: dir, disableTelemetry: true },
    )
    expect(applyRes.exitCode, applyRes.stdout).toBe(EXIT_CODES.OK)

    const updated = readFileSync(join(dir, 'public', '_headers'), 'utf8')
    expect(updated).toContain('Strict-Transport-Security: max-age=31536000')
    expect(updated).toContain('/llms.txt\n  Content-Type: text/plain; charset=utf-8')
    expect(updated).toContain('/robots.txt\n  Content-Type: text/plain; charset=utf-8')
    expect(updated).toContain('/sitemap.xml\n  Content-Type: application/xml; charset=utf-8')

    // Second apply is idempotent
    const secondRes = await runCli(
      ['project', 'adopt', '--dir', dir, '--tier1', '--json'],
      { cwd: dir, disableTelemetry: true },
    )
    expect(secondRes.exitCode, secondRes.stdout).toBe(EXIT_CODES.OK)
    expect(readFileSync(join(dir, 'public', '_headers'), 'utf8')).toBe(updated)
  })
})
