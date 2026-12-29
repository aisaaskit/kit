import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import { checkGitBehindOriginDefaultBranch } from '../core/git.js'

const tempDirs: string[] = []
const prevWranglerBin = process.env.AISAAS_WRANGLER_BIN

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function useMockWrangler(): void {
  const binDir = makeTempDir('cli-behind-origin-bin-')
  const bin = join(binDir, 'wrangler.sh')
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "deploy" ]; then
  IS_DRY=0
  OUTDIR=""
  PREV=""
  for ARG in "$@"; do
    if [ "$ARG" = "--dry-run" ]; then IS_DRY=1; fi
    if [ "$PREV" = "--outdir" ]; then OUTDIR="$ARG"; fi
    PREV="$ARG"
  done
  if [ "$IS_DRY" = "1" ] && [ -n "$OUTDIR" ]; then
    cp server/index.ts "$OUTDIR/index.js"
    exit 0
  fi
fi
exit 0
`,
    'utf8',
  )
  chmodSync(bin, 0o755)
  process.env.AISAAS_WRANGLER_BIN = bin
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function createDeployableApp(appDir: string): void {
  mkdirSync(join(appDir, 'dist'), { recursive: true })
  mkdirSync(join(appDir, 'server'), { recursive: true })
  writeFileSync(join(appDir, 'dist', 'index.html'), '<html><body>ok</body></html>\n', 'utf8')
  writeFileSync(
    join(appDir, 'server', 'index.ts'),
    'export default { fetch: () => new Response("ok") }\n',
    'utf8',
  )
  writeFileSync(
    join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'demo-app',
        version: '0.1.0',
        dependencies: { '@aisaaskit/kit': '^0.3.35' },
      },
      null,
      2,
    ),
    'utf8',
  )
  writeFileSync(
    join(appDir, 'aisaas.config.ts'),
    `export default { projectId: 'demo-app', domain: 'https://demo-app.example.com' }\n`,
    'utf8',
  )
  writeFileSync(
    join(appDir, 'wrangler.jsonc'),
    JSON.stringify(
      {
        name: 'demo-app',
        main: 'server/index.ts',
        compatibility_date: '2026-01-01',
        assets: { directory: 'dist' },
        env: {
          sandbox: {
            name: 'demo-app-sandbox',
            vars: { AISAAS_ENV: 'sandbox' },
          },
          production: {
            name: 'demo-app-production',
            vars: { AISAAS_ENV: 'production' },
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  )
}

afterEach(() => {
  if (prevWranglerBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
  else process.env.AISAAS_WRANGLER_BIN = prevWranglerBin
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('deploy push behind-origin/main freshness guard', () => {
  it('blocks production deploy push when origin/main advances after plan, allows --allow-behind override, and skips sandbox', async () => {
    useMockWrangler()
    const root = makeTempDir('cli-behind-origin-')
    const bareDir = join(root, 'origin.git')
    const appDir = join(root, 'local-app')
    const peerDir = join(root, 'peer-app')
    mkdirSync(bareDir, { recursive: true })
    mkdirSync(appDir, { recursive: true })

    git(bareDir, ['init', '--bare', '-b', 'main'])
    git(appDir, ['init', '-b', 'main'])
    git(appDir, ['config', 'user.email', 'test@example.com'])
    git(appDir, ['config', 'user.name', 'Test User'])
    createDeployableApp(appDir)
    git(appDir, ['add', '.'])
    git(appDir, ['commit', '-m', 'feat: initial deployable app'])
    git(appDir, ['remote', 'add', 'origin', bareDir])
    git(appDir, ['push', '-u', 'origin', 'main'])

    // Plan production & sandbox while up-to-date with origin/main
    const prodPlanRes = await runCli([
      'project', 'deploy',
      'plan',
      '--env',
      'production',
      '--dir',
      appDir,
      '--json',
    ])
    const prodPlanJson = JSON.parse(prodPlanRes.stdout) as {
      ok: boolean
      data: { plan_id: string }
    }
    expect(prodPlanJson.ok).toBe(true)
    const prodPlanId = prodPlanJson.data.plan_id

    const sbxPlanRes = await runCli([
      'project', 'deploy',
      'plan',
      '--env',
      'sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    const sbxPlanJson = JSON.parse(sbxPlanRes.stdout) as {
      ok: boolean
      data: { plan_id: string }
    }
    expect(sbxPlanJson.ok).toBe(true)
    const sbxPlanId = sbxPlanJson.data.plan_id

    // Another collaborator pushes a newer commit to origin/main
    git(root, ['clone', bareDir, peerDir])
    git(peerDir, ['config', 'user.email', 'peer@example.com'])
    git(peerDir, ['config', 'user.name', 'Peer Dev'])
    writeFileSync(join(peerDir, 'PEER_CHANGE.md'), 'newer production commit\n', 'utf8')
    git(peerDir, ['add', 'PEER_CHANGE.md'])
    git(peerDir, ['commit', '-m', 'fix: peer hotfix on main'])
    git(peerDir, ['push', 'origin', 'main'])

    // Helper detects behind=1 after lightweight git fetch
    const check = checkGitBehindOriginDefaultBranch(appDir, { fetch: true })
    expect(check.checked).toBe(true)
    expect(check.fetched).toBe(true)
    expect(check.targetRef).toBe('origin/main')
    expect(check.behindCount).toBe(1)

    // Production deploy push is BLOCKED with GIT_BEHIND_ORIGIN
    const blockedPush = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'production',
      '--plan',
      prodPlanId,
      '--dir',
      appDir,
      '--approval-token',
      'appr-test-123',
      '--simulate',
      '--json',
    ])
    const blockedJson = JSON.parse(blockedPush.stdout) as {
      ok: boolean
      error?: { code?: string; reason?: string }
    }
    expect(blockedJson.ok).toBe(false)
    expect(blockedJson.error?.code).toBe('GIT_BEHIND_ORIGIN')
    expect(blockedJson.error?.reason).toContain('behind origin/main by 1 commit(s)')

    // Production deploy push WITH --allow-behind succeeds
    const overridePush = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'production',
      '--plan',
      prodPlanId,
      '--dir',
      appDir,
      '--approval-token',
      'appr-test-123',
      '--allow-behind',
      '--simulate',
      '--json',
    ])
    const overrideJson = JSON.parse(overridePush.stdout) as { ok: boolean }
    expect(overrideJson.ok).toBe(true)

    // Sandbox deploy push is NOT blocked by production origin/main freshness guard
    const sandboxPush = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'sandbox',
      '--plan',
      sbxPlanId,
      '--dir',
      appDir,
      '--simulate',
      '--json',
    ])
    const sandboxJson = JSON.parse(sandboxPush.stdout) as { ok: boolean }
    expect(sandboxJson.ok).toBe(true)
  })

  it('safely returns checked=false for non-git directories and git repos without an origin remote', () => {
    const nonGitDir = makeTempDir('cli-nongit-')
    expect(checkGitBehindOriginDefaultBranch(nonGitDir, { fetch: true })).toEqual({
      checked: false,
      fetched: false,
      targetRef: null,
      behindCount: null,
    })

    const noOriginDir = makeTempDir('cli-noorigin-')
    git(noOriginDir, ['init', '-b', 'main'])
    git(noOriginDir, ['config', 'user.email', 'test@example.com'])
    git(noOriginDir, ['config', 'user.name', 'Test User'])
    writeFileSync(join(noOriginDir, 'a.txt'), 'a\n', 'utf8')
    git(noOriginDir, ['add', 'a.txt'])
    git(noOriginDir, ['commit', '-m', 'init'])

    expect(checkGitBehindOriginDefaultBranch(noOriginDir, { fetch: true })).toEqual({
      checked: false,
      fetched: false,
      targetRef: null,
      behindCount: null,
    })
  })
})
