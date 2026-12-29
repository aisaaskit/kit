import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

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

describe('v0.3.29 P1 DX optimizations (isomorphic React SSR prerender, walkthrough* gitignore, dirty_files, --theme, OG placeholder cleanup)', () => {
  it('uses clean isomorphic React SSR root (without legacy .ssr-shell shadow CSS) in both templates and ignores .aisaas/walkthrough*', () => {
    for (const tpl of ['tool-first', 'game-portal']) {
      const html = readFileSync(resolve(REPO_ROOT, `templates/${tpl}/index.html`), 'utf8')
      expect(html).toContain('<!--AISAAS_SSR_ROOT-->')
      expect(html).not.toContain('<style data-ssr-critical>')
      expect(html).not.toContain('.ssr-shell')
      expect(existsSync(resolve(REPO_ROOT, `templates/${tpl}/web/src/entry-server.tsx`))).toBe(true)
      expect(existsSync(resolve(REPO_ROOT, `templates/${tpl}/scripts/prerender.mjs`))).toBe(true)
      const gi = readFileSync(resolve(REPO_ROOT, `templates/${tpl}/.gitignore`), 'utf8')
      expect(gi).toContain('.aisaas/walkthrough*')
      expect(gi).toContain('.aisaas/screenshots*')
    }
  })

  it('applies --theme presets to globals.css tokens during project init', async () => {
    const root = makeTempDir('aisaas-v0329-theme-')
    const appDir = join(root, 'craft-app')
    const initRes = await runCli(
      ['project', 'init', 'Craft Studio', '--template', 'tool-first', '--theme', 'warm-craft', '--dir', appDir, '--json'],
      { cwd: root },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(initRes.stdout)
    expect(parsed.data.theme).toBe('warm-craft')

    const css = readFileSync(join(appDir, 'web/src/styles/globals.css'), 'utf8')
    expect(css).toContain('--canvas: #faf8f5;')
    expect(css).toContain('--primary: #b45309;')

    const html = readFileSync(join(appDir, 'index.html'), 'utf8')
    expect(html).not.toContain('<style data-ssr-critical>')

    // Rejects unknown theme cleanly
    const badRes = await runCli(
      ['project', 'init', 'Bad App', '--theme', 'neon-lava', '--dir', join(root, 'bad'), '--json'],
      { cwd: root },
    )
    expect(badRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badRes.stdout).error?.code).toBe('INVALID_FLAG_VALUE')
  })

  it('surfaces exact uncommitted dirty_files when deploy plan hits DIRTY_GIT_HEAD', async () => {
    const root = makeTempDir('aisaas-v0329-dirty-')
    const appDir = join(root, 'dirty-app')
    await runCli(['project', 'init', 'Dirty App', '--template', 'tool-first', '--dir', appDir, '--json'], {
      cwd: root,
    })
    execFileSync('git', ['init', '-q'], { cwd: appDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: appDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: appDir })
    execFileSync('git', ['add', '-A'], { cwd: appDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: appDir })

    // Create an untracked file to trigger DIRTY_GIT_HEAD
    writeFileSync(join(appDir, 'UNTRACKED_NOTE.md'), 'temp\n', 'utf8')

    const planRes = await runCli(['project', 'deploy', 'plan', '--dir', appDir, '--env', 'local', '--json'], {
      cwd: root,
    })
    expect(planRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(planRes.stdout)
    expect(parsed.data.blockers).toContain('DIRTY_GIT_HEAD')
    expect(parsed.data.dirty_files).toContain('UNTRACKED_NOTE.md')
    expect(parsed.notices.some((n: string) => n.includes('UNTRACKED_NOTE.md'))).toBe(true)
  })

  it('removes legacy public/preview-placeholder.svg when project assets optimize generates an OG image', async () => {
    const root = makeTempDir('aisaas-v0329-og-')
    const appDir = join(root, 'og-app')
    await runCli(['project', 'init', 'OG App', '--template', 'tool-first', '--dir', appDir, '--json'], {
      cwd: root,
    })
    // Re-introduce legacy preview-placeholder.svg + a valid SVG OG source
    const publicDir = join(appDir, 'public')
    mkdirSync(publicDir, { recursive: true })
    const placeholderPath = join(publicDir, 'preview-placeholder.svg')
    writeFileSync(placeholderPath, '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"/>', 'utf8')
    const ogSource = join(root, 'hero.svg')
    writeFileSync(
      ogSource,
      '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><rect width="1200" height="630" fill="#059669"/></svg>',
      'utf8',
    )

    const optRes = await runCli(
      ['project', 'assets', 'optimize', '--dir', appDir, '--og', ogSource, '--json'],
      { cwd: root },
    )
    expect(optRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(optRes.stdout)
    expect(parsed.data.summary.og_generated).toBe(true)
    expect(parsed.data.cleaned_placeholders).toContain('public/preview-placeholder.svg')
    expect(existsSync(placeholderPath)).toBe(false)
  })
})
