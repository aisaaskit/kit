import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_WORKTREE_BASE_DIR,
  NEVER_BASELINE_EXEMPT_CHECK_IDS,
  extractProjectVerifyFailedCheckIds,
  isTier1AdoptedProject,
  runHostDeterministicVerification,
  type HostVerifyResult,
} from '../src/cli-daemon.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(DEFAULT_WORKTREE_BASE_DIR, prefix))
  tempDirs.push(dir)
  return dir
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

function makeVerifyEnvelope(failedChecks: Array<{ id: string; details?: unknown }>): HostVerifyResult {
  if (failedChecks.length === 0) {
    return {
      ok: true,
      exit_code: 0,
      command: 'aisaaskit project verify --json',
      stdout: JSON.stringify({
        ok: true,
        status: 'completed',
        data: {
          passed: true,
          checks: [{ id: 'manifest.aisaas_config_ts', passed: true, status: 'pass' }],
        },
        error: null,
      }),
      stderr: '',
    }
  }
  return {
    ok: false,
    exit_code: 7,
    command: 'aisaaskit project verify --json',
    stdout: JSON.stringify({
      ok: false,
      status: 'failed',
      data: {
        passed: false,
        checks: [
          { id: 'manifest.aisaas_config_ts', passed: true, status: 'pass' },
          ...failedChecks.map((c) => ({
            id: c.id,
            passed: false,
            status: 'fail',
            message: `${c.id} failed`,
            ...(c.details !== undefined ? { details: c.details } : {}),
          })),
        ],
      },
      error: {
        code: 'APP_VERIFY_FAILED',
        reason: `project verify failed (${failedChecks.length} check(s) failed).`,
        exit_code: 7,
      },
    }),
    stderr: '',
  }
}

function createTier1Repo(opts?: { tier1?: boolean }): { repoDir: string; baseCommit: string } {
  const repoDir = makeTempDir('patrol-diff-verify-')
  gitSync(repoDir, ['init', '-b', 'main'])
  mkdirSync(join(repoDir, '.aisaas'), { recursive: true })
  writeFileSync(
    join(repoDir, 'aisaas.config.ts'),
    `export default { projectId: 'anglecue'${opts?.tier1 === false ? '' : ", adoptionTier: 'tier1'"} }\n`,
    'utf8',
  )
  writeFileSync(
    join(repoDir, 'aisaas.lock'),
    opts?.tier1 === false
      ? 'lock_version: 1\ntemplate: tool-first\nproject_id: std\n'
      : 'lock_version: 1\ntemplate: adopted\nadoption_tier: tier1\nproject_id: anglecue\n',
    'utf8',
  )
  writeFileSync(
    join(repoDir, '.aisaas', 'profile.yaml'),
    opts?.tier1 === false ? 'project_id: std\n' : 'project_id: anglecue\nadoption_tier: tier1\n',
    'utf8',
  )
  writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'baseline' }), 'utf8')
  gitSync(repoDir, ['add', '.'])
  gitSync(repoDir, ['commit', '-m', 'chore: baseline'])
  const baseCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])
  return { repoDir, baseCommit }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TK-a8ed44522f57: Host Independent Verifier diff-scoped baseline regression gate', () => {
  it('extracts failed check IDs including granular seo.geo_guards sub-check IDs and detects Tier-1 repos', () => {
    const res = makeVerifyEnvelope([
      { id: 'security.no_untrusted_xff' },
      {
        id: 'seo.geo_guards',
        details: [
          { id: 'seo.title_budget', passed: false },
          { id: 'seo.h1_single', passed: false },
        ],
      },
    ])
    expect(extractProjectVerifyFailedCheckIds(res.stdout)).toEqual([
      'security.no_untrusted_xff',
      'seo.geo_guards:seo.h1_single',
      'seo.geo_guards:seo.title_budget',
    ])

    const { repoDir } = createTier1Repo({ tier1: true })
    expect(isTier1AdoptedProject(repoDir)).toBe(true)
    const { repoDir: stdDir } = createTier1Repo({ tier1: false })
    expect(isTier1AdoptedProject(stdDir)).toBe(false)
  })

  it('PASSES with baseline_verify_warnings when HEAD has zero new failures vs baseCommit and cleans up temp worktree', async () => {
    const { repoDir, baseCommit } = createTier1Repo({ tier1: true })
    writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'head-unchanged-failures' }), 'utf8')
    gitSync(repoDir, ['add', 'state.json'])
    gitSync(repoDir, ['commit', '-m', 'fix: unrelated UX copy'])
    const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

    const seenCwds: string[] = []
    const res = await runHostDeterministicVerification({
      workdir: repoDir,
      ticketId: 'TK-diff-pass',
      projectId: 'anglecue',
      baseCommit,
      headCommit,
      projectVerifyExec: async (cwd) => {
        seenCwds.push(cwd)
        // Both baseline and HEAD have the exact same 2 pre-existing legacy failures
        return makeVerifyEnvelope([
          { id: 'security.no_untrusted_xff' },
          { id: 'sdk.local_version_drift' },
        ])
      },
    })

    expect(res.ok).toBe(true)
    expect(res.exit_code).toBe(0)
    expect(res.baseline_verify_warnings).toHaveLength(2)
    expect(res.baseline_verify_warnings?.join('\n')).toContain('security.no_untrusted_xff')
    expect(res.baseline_verify_warnings?.join('\n')).toContain('sdk.local_version_drift')
    expect(res.diff_scoped_regression).toMatchObject({
      enabled: true,
      adoption_tier: 'tier1',
      base_commit: baseCommit,
      head_failed_ids: ['sdk.local_version_drift', 'security.no_untrusted_xff'],
      base_failed_ids: ['sdk.local_version_drift', 'security.no_untrusted_xff'],
      new_failed_ids: [],
      resolved_failed_ids: [],
    })
    // Executed on HEAD + detached baseline worktree in DEFAULT_WORKTREE_BASE_DIR (/var/tmp)
    expect(seenCwds).toHaveLength(2)
    expect(seenCwds[1]).toContain(DEFAULT_WORKTREE_BASE_DIR)

    // Verify temporary baseline worktree was cleanly removed
    const worktrees = gitSync(repoDir, ['worktree', 'list', '--porcelain'])
    expect(worktrees.split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1)
  })

  it('STRICTLY BLOCKS (host_verify_failed, exit=7) when HEAD introduces even 1 new failure ID over baseline', async () => {
    const { repoDir, baseCommit } = createTier1Repo({ tier1: true })
    writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'head-with-regression' }), 'utf8')
    gitSync(repoDir, ['add', 'state.json'])
    gitSync(repoDir, ['commit', '-m', 'feat: introduces regression'])
    const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

    const res = await runHostDeterministicVerification({
      workdir: repoDir,
      ticketId: 'TK-diff-block',
      projectId: 'anglecue',
      baseCommit,
      headCommit,
      projectVerifyExec: async (cwd) => {
        const state = JSON.parse(readFileSync(join(cwd, 'state.json'), 'utf8')) as { state: string }
        if (state.state === 'baseline') {
          return makeVerifyEnvelope([
            { id: 'security.no_untrusted_xff' },
            { id: 'sdk.local_version_drift' },
          ])
        }
        return makeVerifyEnvelope([
          { id: 'security.no_untrusted_xff' },
          { id: 'sdk.local_version_drift' },
          {
            id: 'wrangler.prod_hygiene',
            details: {
              findings: [{ file: 'wrangler.jsonc', scope: 'top-level' }],
            },
          },
        ])
      },
    })

    expect(res.ok).toBe(false)
    expect(res.exit_code).toBe(7)
    expect(res.baseline_verify_warnings).toBeUndefined()
    expect(res.diff_scoped_regression?.new_failed_ids).toEqual([
      'wrangler.prod_hygiene:wrangler.jsonc:top-level',
    ])
    expect(res.stderr).toContain('diff_scoped_regression')
    expect(res.stderr).toContain('wrangler.prod_hygiene:wrangler.jsonc:top-level')

    const worktrees = gitSync(repoDir, ['worktree', 'list', '--porcelain'])
    expect(worktrees.split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1)
  })

  it('STRICTLY BLOCKS when HEAD introduces a new seo.geo_guards sub-check regression even though baseline also failed seo.geo_guards', async () => {
    const { repoDir, baseCommit } = createTier1Repo({ tier1: true })
    writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'head-seo-regression' }), 'utf8')
    gitSync(repoDir, ['add', 'state.json'])
    gitSync(repoDir, ['commit', '-m', 'feat: breaks h1'])
    const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

    const res = await runHostDeterministicVerification({
      workdir: repoDir,
      ticketId: 'TK-diff-seo-sub',
      projectId: 'anglecue',
      baseCommit,
      headCommit,
      projectVerifyExec: async (cwd) => {
        const state = JSON.parse(readFileSync(join(cwd, 'state.json'), 'utf8')) as { state: string }
        if (state.state === 'baseline') {
          return makeVerifyEnvelope([
            { id: 'seo.geo_guards', details: [{ id: 'seo.llms_txt', passed: false }] },
          ])
        }
        return makeVerifyEnvelope([
          {
            id: 'seo.geo_guards',
            details: [
              { id: 'seo.llms_txt', passed: false },
              { id: 'seo.h1_single', passed: false },
            ],
          },
        ])
      },
    })

    expect(res.ok).toBe(false)
    expect(res.exit_code).toBe(7)
    expect(res.diff_scoped_regression?.new_failed_ids).toEqual(['seo.geo_guards:seo.h1_single'])
  })

  it('STRICTLY BLOCKS when Tier-1 baseline was clean (0 failures) and HEAD fails', async () => {
    const { repoDir, baseCommit } = createTier1Repo({ tier1: true })
    writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'head-broken' }), 'utf8')
    gitSync(repoDir, ['add', 'state.json'])
    gitSync(repoDir, ['commit', '-m', 'feat: breaks clean repo'])
    const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

    const res = await runHostDeterministicVerification({
      workdir: repoDir,
      ticketId: 'TK-diff-clean-base',
      projectId: 'anglecue',
      baseCommit,
      headCommit,
      projectVerifyExec: async (cwd) => {
        const state = JSON.parse(readFileSync(join(cwd, 'state.json'), 'utf8')) as { state: string }
        if (state.state === 'baseline') {
          return makeVerifyEnvelope([])
        }
        return makeVerifyEnvelope([{ id: 'security.no_untrusted_xff' }])
      },
    })

    expect(res.ok).toBe(false)
    expect(res.exit_code).toBe(7)
    expect(res.baseline_verify_warnings).toBeUndefined()
    expect(res.diff_scoped_regression?.base_failed_ids).toEqual([])
    expect(res.diff_scoped_regression?.new_failed_ids).toEqual(['security.no_untrusted_xff'])
  })

  it('NEVER bypasses SDK_VERSION_BELOW_MIN_REQUIRED even if baseline had the same error', async () => {
    const { repoDir, baseCommit } = createTier1Repo({ tier1: true })
    writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'head-min-req' }), 'utf8')
    gitSync(repoDir, ['add', 'state.json'])
    gitSync(repoDir, ['commit', '-m', 'chore: bump'])
    const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

    let calls = 0
    const res = await runHostDeterministicVerification({
      workdir: repoDir,
      ticketId: 'TK-diff-min-req',
      projectId: 'anglecue',
      baseCommit,
      headCommit,
      projectVerifyExec: async () => {
        calls += 1
        return {
          ok: false,
          exit_code: 7,
          command: 'aisaaskit project verify --json',
          stdout: JSON.stringify({
            ok: false,
            data: {
              checks: [{ id: 'sdk.version_policy', passed: false, status: 'fail' }],
            },
            error: {
              code: 'SDK_VERSION_BELOW_MIN_REQUIRED',
              reason: 'SDK below min_required',
              exit_code: 7,
            },
          }),
          stderr: '',
        }
      },
    })

    expect(res.ok).toBe(false)
    expect(res.exit_code).toBe(7)
    expect(res.error_code).toBe('SDK_VERSION_BELOW_MIN_REQUIRED')
    expect(calls).toBe(1)
  })

  it('STRICTLY BLOCKS (host_verify_failed) when base has legacy XFF in worker/util.js and HEAD introduces XFF in new file worker/billing.js (finding-level signature)', async () => {
    const { repoDir, baseCommit } = createTier1Repo({ tier1: true })
    writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'head-new-xff-file' }), 'utf8')
    gitSync(repoDir, ['add', 'state.json'])
    gitSync(repoDir, ['commit', '-m', 'feat: adds billing endpoint with raw xff'])
    const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

    const res = await runHostDeterministicVerification({
      workdir: repoDir,
      ticketId: 'TK-diff-xff-new-file',
      projectId: 'anglecue',
      baseCommit,
      headCommit,
      projectVerifyExec: async (cwd) => {
        const state = JSON.parse(readFileSync(join(cwd, 'state.json'), 'utf8')) as { state: string }
        if (state.state === 'baseline') {
          return makeVerifyEnvelope([
            {
              id: 'security.no_untrusted_xff',
              details: {
                violations: [
                  { file: 'worker/util.js', line: 12, snippet: "req.headers.get('x-forwarded-for')" },
                ],
              },
            },
          ])
        }
        return makeVerifyEnvelope([
          {
            id: 'security.no_untrusted_xff',
            details: {
              violations: [
                // Line number shifted in existing file (should not churn), plus NEW file violation
                { file: 'worker/util.js', line: 28, snippet: "req.headers.get('x-forwarded-for')" },
                { file: 'worker/billing.js', line: 9, snippet: "req.headers.get('x-forwarded-for')" },
              ],
            },
          },
        ])
      },
    })

    expect(res.ok).toBe(false)
    expect(res.exit_code).toBe(7)
    expect(res.baseline_verify_warnings).toBeUndefined()
    expect(res.diff_scoped_regression?.base_failed_ids).toEqual([
      'security.no_untrusted_xff:worker/util.js',
    ])
    expect(res.diff_scoped_regression?.head_failed_ids).toEqual([
      'security.no_untrusted_xff:worker/billing.js',
      'security.no_untrusted_xff:worker/util.js',
    ])
    expect(res.diff_scoped_regression?.new_failed_ids).toEqual([
      'security.no_untrusted_xff:worker/billing.js',
    ])
    expect(res.stderr).toContain('security.no_untrusted_xff:worker/billing.js')

    // Also verifies same-file count increase (#2) and multi-finding checks (sdk.wiring_audit / wrangler.prod_hygiene)
    const multiFindingEnv = makeVerifyEnvelope([
      {
        id: 'security.no_untrusted_xff',
        details: {
          violations: [
            { file: './worker/util.js', line: 10 },
            { file: 'worker\\util.js', line: 45 },
          ],
        },
      },
      {
        id: 'sdk.wiring_audit',
        details: {
          shadowed_primitives: [{ file: 'server/auth.ts', symbol: 'verifySession' }],
          dead_sdk_wrappers: [{ file: 'server/kit.ts' }],
        },
      },
    ])
    expect(extractProjectVerifyFailedCheckIds(multiFindingEnv.stdout)).toEqual([
      'sdk.wiring_audit:dead_wrapper:server/kit.ts',
      'sdk.wiring_audit:shadowed:server/auth.ts:verifySession',
      'security.no_untrusted_xff:worker/util.js',
      'security.no_untrusted_xff:worker/util.js#2',
    ])
  })

  it('NEVER baseline-exempts sdk.version_policy, env.isolation, or security.no_cf_redirect_error even when combined with legacy failures under APP_VERIFY_FAILED', async () => {
    expect(NEVER_BASELINE_EXEMPT_CHECK_IDS.has('sdk.version_policy')).toBe(true)
    expect(NEVER_BASELINE_EXEMPT_CHECK_IDS.has('env.isolation')).toBe(true)
    expect(NEVER_BASELINE_EXEMPT_CHECK_IDS.has('security.no_cf_redirect_error')).toBe(true)

    const criticalCases: Array<{
      id: string
      details?: unknown
      expectedPrefix: string
    }> = [
      {
        id: 'sdk.version_policy',
        details: { violations: ['@aisaaskit/kit@0.5.0 below min_required 0.7.0'] },
        expectedPrefix: 'sdk.version_policy:',
      },
      {
        id: 'env.isolation',
        details: [{ file: 'wrangler.jsonc', code: 'SECRET_LEAK', message: 'secret in vars' }],
        expectedPrefix: 'env.isolation:',
      },
      {
        id: 'security.no_cf_redirect_error',
        details: { violations: [{ file: 'worker/fetch.ts', line: 42 }] },
        expectedPrefix: 'security.no_cf_redirect_error:worker/fetch.ts',
      },
    ]

    for (const tc of criticalCases) {
      const { repoDir, baseCommit } = createTier1Repo({ tier1: true })
      writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: `head-${tc.id}` }), 'utf8')
      gitSync(repoDir, ['add', 'state.json'])
      gitSync(repoDir, ['commit', '-m', `chore: combined failure ${tc.id}`])
      const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

      let calls = 0
      const res = await runHostDeterministicVerification({
        workdir: repoDir,
        ticketId: `TK-never-exempt-${tc.id}`,
        projectId: 'anglecue',
        baseCommit,
        headCommit,
        projectVerifyExec: async () => {
          calls += 1
          // Combined failure produces top-level error.code === 'APP_VERIFY_FAILED'
          return makeVerifyEnvelope([
            {
              id: 'security.no_untrusted_xff',
              details: { violations: [{ file: 'worker/util.js', line: 5 }] },
            },
            { id: tc.id, ...(tc.details !== undefined ? { details: tc.details } : {}) },
          ])
        },
      })

      expect(res.ok).toBe(false)
      expect(res.exit_code).toBe(7)
      expect(res.error_code).toBe('APP_VERIFY_FAILED')
      expect(res.baseline_verify_warnings).toBeUndefined()
      expect(res.diff_scoped_regression?.enabled).toBe(false)
      expect(res.diff_scoped_regression?.skipped_reason).toBe('never_baseline_exempt')
      expect(
        res.diff_scoped_regression?.never_exempt_failed_ids?.some((id) =>
          id.startsWith(tc.expectedPrefix),
        ),
      ).toBe(true)
      expect(res.stderr).toContain('never_baseline_exempt')
      // Short-circuits before creating any baseline worktree
      expect(calls).toBe(1)
    }
  })

  it('STRICTLY BLOCKS non-tier1 standard projects with pre-existing failures without enabling baseline downgrade', async () => {
    const { repoDir, baseCommit } = createTier1Repo({ tier1: false })
    writeFileSync(join(repoDir, 'state.json'), JSON.stringify({ state: 'head-std-unchanged' }), 'utf8')
    gitSync(repoDir, ['add', 'state.json'])
    gitSync(repoDir, ['commit', '-m', 'chore: unrelated change on standard repo'])
    const headCommit = gitSync(repoDir, ['rev-parse', 'HEAD'])

    let calls = 0
    const res = await runHostDeterministicVerification({
      workdir: repoDir,
      ticketId: 'TK-non-tier1-strict',
      projectId: 'std-site',
      baseCommit,
      headCommit,
      projectVerifyExec: async () => {
        calls += 1
        // Even if baseline and HEAD have identical pre-existing failures, standard repos must NOT downgrade
        return makeVerifyEnvelope([
          {
            id: 'security.no_untrusted_xff',
            details: { violations: [{ file: 'server/index.ts', line: 10 }] },
          },
        ])
      },
    })

    expect(res.ok).toBe(false)
    expect(res.exit_code).toBe(7)
    expect(res.baseline_verify_warnings).toBeUndefined()
    expect(res.diff_scoped_regression?.enabled).toBe(false)
    expect(res.diff_scoped_regression?.adoption_tier).toBeNull()
    expect(res.diff_scoped_regression?.skipped_reason).toBe('non_tier1_project')
    // Must not spawn baseline worktree for non-tier1 standard repos
    expect(calls).toBe(1)
  })
})
