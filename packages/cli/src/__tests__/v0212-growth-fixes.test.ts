import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []
const originalAisaasHome = process.env.AISAAS_HOME_DIR

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepoWithCommit(dir: string): string {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'qa@aisaas.test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'AISaaS QA'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'ignore' })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
}

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalAisaasHome === undefined) {
    delete process.env.AISAAS_HOME_DIR
  } else {
    process.env.AISAAS_HOME_DIR = originalAisaasHome
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.2.12 Growth L3 defect fixes (TK-195538d42d57)', () => {
  it('auto-resolves real git HEAD commit_sha and newest env-matched release_id via --dir, --project (apps.json), and cwd, and accepts --title alias', async () => {
    const repoDir = makeTempDir('aisaas-chg-repo-')
    const otherCwd = makeTempDir('aisaas-chg-cwd-')
    const fakeHome = makeTempDir('aisaas-chg-home-')
    process.env.AISAAS_HOME_DIR = fakeHome

    const headSha = initGitRepoWithCommit(repoDir)
    expect(headSha).toMatch(/^[0-9a-f]{40}$/)

    // Seed .aisaas/state/releases.json with multiple envs & timestamps (unsorted)
    mkdirSync(join(repoDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(repoDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify(
        [
          {
            release_id: 'rel-sandbox-older',
            project_id: 'hscodekit',
            env: 'sandbox',
            commit_sha: '1111111aaaaaaa',
            artifact_digest: 'sha256:old',
            deployed_at: '2026-12-20T10:00:00.000Z',
          },
          {
            release_id: 'rel-prod-newest',
            project_id: 'hscodekit',
            env: 'production',
            commit_sha: '2222222bbbbbbb',
            artifact_digest: 'sha256:prod',
            deployed_at: '2026-12-21T18:00:00.000Z',
          },
          {
            release_id: 'rel-sandbox-latest',
            project_id: 'hscodekit',
            env: 'sandbox',
            commit_sha: headSha,
            artifact_digest: 'sha256:latest',
            deployed_at: '2026-12-21T16:30:00.000Z',
          },
        ],
        null,
        2,
      ),
      'utf8',
    )

    // Link hscodekit -> repoDir in fake ~/.config/aisaas/apps.json
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'apps.json'),
      JSON.stringify(
        {
          schema_version: 1,
          apps: {
            hscodekit: {
              app_id: 'hscodekit',
              local_dir: repoDir,
              domain: 'hscodekit.com',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const postedBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      postedBodies.push({ url, body })
      return new Response(
        JSON.stringify({
          change_id: 'chg-live-1',
          idempotent_replay: false,
          change: body,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    })

    // 1. Resolve via explicit --dir (from unrelated cwd) for sandbox
    const resDir = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--dir',
        repoDir,
        '--env',
        'sandbox',
        '--summary',
        'Improve HS code lookup CTA',
        '--url',
        'https://dash.test',
        '--token',
        'tok-test',
        '--json',
      ],
      { cwd: otherCwd },
    )
    expect(resDir.exitCode).toBe(EXIT_CODES.OK)
    expect(postedBodies[0]!.url).toBe(
      'https://dash.test/v1/projects/hscodekit/environments/sandbox/changes',
    )
    expect(postedBodies[0]!.body.commit_sha).toBe(headSha)
    expect(postedBodies[0]!.body.release_id).toBe('rel-sandbox-latest')
    expect(postedBodies[0]!.body.deploy_id).toBe('rel-sandbox-latest')
    expect(postedBodies[0]!.body.title).toBe('Improve HS code lookup CTA')

    // 2. Resolve via --project linked in apps.json (from unrelated cwd) for production + --title alias
    const resAppLink = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--env',
        'production',
        '--title',
        'Ship tariff calculator quick presets',
        '--url',
        'https://dash.test',
        '--token',
        'tok-test',
        '--json',
      ],
      { cwd: otherCwd },
    )
    expect(resAppLink.exitCode).toBe(EXIT_CODES.OK)
    expect(postedBodies[1]!.url).toBe(
      'https://dash.test/v1/projects/hscodekit/environments/production/changes',
    )
    expect(postedBodies[1]!.body.commit_sha).toBe(headSha)
    expect(postedBodies[1]!.body.release_id).toBe('rel-prod-newest')
    expect(postedBodies[1]!.body.title).toBe('Ship tariff calculator quick presets')
    expect(postedBodies[1]!.body.summary).toBe('Ship tariff calculator quick presets')

    // 3. Resolve via cwd inside repoDir without --dir or --project (matched via apps.json)
    const resCwd = await runCli(
      [
        'growth',
        'change',
        'log',
        '--env',
        'sandbox',
        '--summary',
        'Add FAQ schema markup',
        '--dry-run',
        '--json',
      ],
      { cwd: repoDir },
    )
    expect(resCwd.exitCode).toBe(EXIT_CODES.OK)
    const dryPayload = JSON.parse(resCwd.stdout).data.payload as Record<string, unknown>
    expect(dryPayload.app_id).toBe('hscodekit')
    expect(dryPayload.commit_sha).toBe(headSha)
    expect(dryPayload.release_id).toBe('rel-sandbox-latest')
  })

  it('falls back to null instead of fabricating rel-0000000 / 0000000 when git or releases.json is absent', async () => {
    const plainDir = makeTempDir('aisaas-chg-nogit-')
    const gitOnlyDir = makeTempDir('aisaas-chg-gitonly-')
    const fakeHome = makeTempDir('aisaas-chg-home2-')
    process.env.AISAAS_HOME_DIR = fakeHome

    const gitOnlySha = initGitRepoWithCommit(gitOnlyDir)

    // 1. Neither git repo nor releases.json -> both null, never placeholders
    const resNoGit = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'unlinked-site',
        '--dir',
        plainDir,
        '--env',
        'sandbox',
        '--summary',
        'Uncommitted experiment note',
        '--dry-run',
        '--json',
      ],
      { cwd: plainDir },
    )
    expect(resNoGit.exitCode).toBe(EXIT_CODES.OK)
    const p1 = JSON.parse(resNoGit.stdout).data.payload as Record<string, unknown>
    expect(p1.commit_sha).toBeNull()
    expect(p1.release_id).toBeNull()
    expect(p1.deploy_id).toBeNull()
    expect(JSON.stringify(p1)).not.toContain('0000000')
    expect(JSON.stringify(p1)).not.toContain('rel-0000000')

    // 2. Real git repo without releases.json -> real commit_sha, release_id: null (no fabricated rel-<sha>)
    const resGitOnly = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'unlinked-site',
        '--dir',
        gitOnlyDir,
        '--env',
        'sandbox',
        '--summary',
        'Pre-deploy commit change',
        '--dry-run',
        '--json',
      ],
      { cwd: gitOnlyDir },
    )
    expect(resGitOnly.exitCode).toBe(EXIT_CODES.OK)
    const p2 = JSON.parse(resGitOnly.stdout).data.payload as Record<string, unknown>
    expect(p2.commit_sha).toBe(gitOnlySha)
    expect(p2.release_id).toBeNull()
    expect(p2.deploy_id).toBeNull()
  })

  it('supports explicit --release-id / --deploy-id / --commit-sha and rejects literal placeholder 0000000 / rel-0000000', async () => {
    const workDir = makeTempDir('aisaas-chg-explicit-')
    const fakeHome = makeTempDir('aisaas-chg-home3-')
    process.env.AISAAS_HOME_DIR = fakeHome

    // Explicit --release-id + --commit-sha accepted
    const okRes = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--dir',
        workDir,
        '--env',
        'production',
        '--title',
        'Manual release override',
        '--release-id',
        'rel-custom-42',
        '--commit-sha',
        'abcdef1234567',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(okRes.exitCode).toBe(EXIT_CODES.OK)
    const okPayload = JSON.parse(okRes.stdout).data.payload as Record<string, unknown>
    expect(okPayload.release_id).toBe('rel-custom-42')
    expect(okPayload.deploy_id).toBe('rel-custom-42')
    expect(okPayload.commit_sha).toBe('abcdef1234567')

    // Explicit --deploy-id alias accepted
    const deployIdRes = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--dir',
        workDir,
        '--env',
        'production',
        '--summary',
        'Deploy ID alias check',
        '--deploy-id',
        'rel-deploy-99',
        '--commit-sha',
        '9876543abcdef',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(deployIdRes.exitCode).toBe(EXIT_CODES.OK)
    const deployPayload = JSON.parse(deployIdRes.stdout).data.payload as Record<string, unknown>
    expect(deployPayload.release_id).toBe('rel-deploy-99')

    // Reject literal placeholder --commit-sha 0000000
    const badSha = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--dir',
        workDir,
        '--env',
        'sandbox',
        '--summary',
        'Placeholder SHA',
        '--commit-sha',
        '0000000',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(badSha.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badSha.stdout).error.code).toBe('INVALID_COMMIT_SHA')

    // Reject literal placeholder --release-id rel-0000000
    const badRel = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--dir',
        workDir,
        '--env',
        'sandbox',
        '--summary',
        'Placeholder release',
        '--release-id',
        'rel-0000000',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(badRel.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badRel.stdout).error.code).toBe('INVALID_RELEASE_ID')

    // Reject literal placeholder --deploy-id rel-0000000
    const badDeployId = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--dir',
        workDir,
        '--env',
        'sandbox',
        '--summary',
        'Placeholder deploy id',
        '--deploy-id',
        'rel-0000000',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(badDeployId.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badDeployId.stdout).error.code).toBe('INVALID_RELEASE_ID')

    // Reject too-short --commit-sha rather than zero-padding it
    const shortSha = await runCli(
      [
        'growth',
        'change',
        'log',
        '--project',
        'hscodekit',
        '--dir',
        workDir,
        '--env',
        'sandbox',
        '--summary',
        'Short SHA',
        '--commit-sha',
        'abc',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(shortSha.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(shortSha.stdout).error.code).toBe('INVALID_COMMIT_SHA')
  })

  it('forwards --verdict and --reason on growth experiment stop and reads persisted verdict back on evaluate', async () => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = []
    const persisted = new Map<
      string,
      { verdict: string; verdict_id: string; reason: string; stopped_at: string }
    >()

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
      calls.push({ method, url, body })

      const stopMatch = url.match(/\/experiments\/([^/]+)\/stop$/)
      if (method === 'POST' && stopMatch) {
        const expId = decodeURIComponent(stopMatch[1]!)
        const verdict = String(body?.verdict ?? '')
        const reason = String(body?.reason ?? '')
        const verdictId = `vrd-${expId}`
        const stoppedAt = '2026-12-21T17:30:00.000Z'
        persisted.set(expId, { verdict, verdict_id: verdictId, reason, stopped_at: stoppedAt })
        return new Response(
          JSON.stringify({
            ok: true,
            experiment_id: expId,
            stopped_at: stoppedAt,
            verdict,
            verdict_id: verdictId,
            reason,
            experiment: {
              experiment_id: expId,
              status: 'stopped',
              verdict,
              verdict_id: verdictId,
              reason,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      const evalMatch = url.match(/\/experiments\/([^/]+)\/evaluate$/)
      if (method === 'GET' && evalMatch) {
        const expId = decodeURIComponent(evalMatch[1]!)
        const rec = persisted.get(expId)
        if (!rec) {
          return new Response(JSON.stringify({ error: 'experiment_not_found' }), { status: 404 })
        }
        return new Response(
          JSON.stringify({
            experiment_id: expId,
            verdict_id: rec.verdict_id,
            experiment: {
              experiment_id: expId,
              status: 'stopped',
              verdict: rec.verdict,
              verdict_id: rec.verdict_id,
              reason: rec.reason,
            },
            verdict: {
              verdict_id: rec.verdict_id,
              outcome: rec.verdict,
              rationale: rec.reason,
              reason: rec.reason,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    })

    for (const verdict of ['win', 'loss', 'inconclusive', 'rollback'] as const) {
      const expId = `exp-${verdict}-1`
      const reason = `Verified ${verdict} in sandbox run`
      const stopRes = await runCli([
        'growth',
        'experiment',
        'stop',
        expId,
        '--project',
        'hscodekit',
        '--env',
        'sandbox',
        '--verdict',
        verdict,
        '--reason',
        reason,
        '--url',
        'https://dash.test',
        '--token',
        'tok-test',
        '--json',
      ])
      expect(stopRes.exitCode).toBe(EXIT_CODES.OK)
      const stopData = JSON.parse(stopRes.stdout).data as Record<string, unknown>
      expect(stopData.verdict).toBe(verdict)
      expect(stopData.verdict_id).toBe(`vrd-${expId}`)
      expect(stopData.reason).toBe(reason)

      const evalRes = await runCli([
        'growth',
        'experiment',
        'evaluate',
        expId,
        '--project',
        'hscodekit',
        '--env',
        'sandbox',
        '--url',
        'https://dash.test',
        '--token',
        'tok-test',
        '--json',
      ])
      expect(evalRes.exitCode).toBe(EXIT_CODES.OK)
      const evalData = JSON.parse(evalRes.stdout).data as {
        verdict_id: string
        verdict: { verdict_id: string; outcome: string; rationale: string }
      }
      expect(evalData.verdict_id).toBe(`vrd-${expId}`)
      expect(evalData.verdict.verdict_id).toBe(`vrd-${expId}`)
      expect(evalData.verdict.outcome).toBe(verdict)
      expect(evalData.verdict.rationale).toBe(reason)
    }

    // Verify all 4 stop requests forwarded verdict + reason
    const stopCalls = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/stop'))
    expect(stopCalls).toHaveLength(4)
    expect(stopCalls.map((c) => c.body?.verdict)).toEqual([
      'win',
      'loss',
      'inconclusive',
      'rollback',
    ])

    // Invalid verdict is rejected before sending network request
    const invalidRes = await runCli([
      'growth',
      'experiment',
      'stop',
      'exp-bad-1',
      '--project',
      'hscodekit',
      '--env',
      'sandbox',
      '--verdict',
      'bogus',
      '--url',
      'https://dash.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(invalidRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(invalidRes.stdout).error.code).toBe('INVALID_FLAG_VALUE')
  })
})
