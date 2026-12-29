import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  buildScopedQueueFiles,
  flushLoopLogsOnce,
  HELD_LOOP_LOGS_FILE,
} from '../core/telemetry.js'
import { runCli } from '../index.js'
import { evaluateProjectLifecycle, type LifecycleNextReport } from '../services/project/lifecycle-next.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const ENV_KEYS = [
  'AISAAS_HOME_DIR',
  'AISAAS_CONFIG_DIR',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_URL',
  'DASHBOARD_PROD_URL',
  'DASHBOARD_SANDBOX_URL',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_CONSOLE_ENV',
  'AISAAS_PLAYWRIGHT_PATH',
  'AISAAS_NO_TELEMETRY',
] as const

let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = {}
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const GIT_COMMIT =
  'git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -q -m'

function createGitProject(opts: {
  projectId: string
  capabilities?: string[]
  monetization?: string
  appType?: string
  visibility?: string
}): { dir: string; headSha: string } {
  const dir = makeTempDir(`aisaas-p0-${opts.projectId}-`)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: opts.projectId }), 'utf8')
  const caps = opts.capabilities ?? ['seo', 'analytics']
  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export default { projectId: '${opts.projectId}', capabilities: ${JSON.stringify(caps)}, domain: '${opts.projectId}.example.org' }\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    JSON.stringify(
      {
        name: opts.projectId,
        env: { sandbox: { name: `${opts.projectId}-sandbox` } },
      },
      null,
      2,
    ),
    'utf8',
  )
  mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
  mkdirSync(join(dir, '.aisaas', 'walkthrough'), { recursive: true })
  const profileLines = [`project_id: ${opts.projectId}`, `capabilities: [${caps.join(', ')}]`]
  if (opts.monetization) profileLines.push(`monetization: ${opts.monetization}`)
  if (opts.appType) profileLines.push(`app_type: ${opts.appType}`)
  if (opts.visibility) profileLines.push(`visibility: ${opts.visibility}`)
  writeFileSync(join(dir, '.aisaas', 'profile.yaml'), profileLines.join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, '.aisaas', 'graph.json'), JSON.stringify({ nodes: [{ id: 'page:/' }] }), 'utf8')
  execSync(`git init -q -b main && git add -A && ${GIT_COMMIT} init`, { cwd: dir, stdio: 'ignore' })
  const headSha = execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim()
  return { dir, headSha }
}

function writeFullSandboxEvidence(opts: {
  dir: string
  projectId: string
  releaseId: string
  commitSha: string
  buildDigest?: string
  executedAt?: string
  includeBilling?: boolean
  billingScope?: 'local_miniflare' | 'payment_sandbox' | 'preview'
  billingRuntimeVerified?: boolean
  walkthroughVerdict?: 'passed' | 'failed' | 'inconclusive'
  screenshotsCount?: number
  verificationScope?: 'sandbox_deployed' | 'static' | 'local_browser'
}) {
  const digest = opts.buildDigest ?? 'sha256:digest-current-1'
  const ts = opts.executedAt ?? '2026-12-26T12:00:00.000Z'
  const scope = opts.verificationScope ?? 'sandbox_deployed'
  const verdict = opts.walkthroughVerdict ?? 'passed'
  const shots = opts.screenshotsCount ?? 2

  writeFileSync(
    join(opts.dir, '.aisaas', 'state', 'releases.json'),
    JSON.stringify([
      {
        release_id: opts.releaseId,
        project_id: opts.projectId,
        env: 'sandbox',
        commit_sha: opts.commitSha,
        build_proof_digest: digest,
        deployed_url: `https://${opts.projectId}-sandbox.workers.dev`,
        deployed_at: '2026-12-26T11:50:00.000Z',
      },
    ]),
    'utf8',
  )

  writeFileSync(
    join(opts.dir, '.aisaas', 'walkthrough', 'report.json'),
    JSON.stringify({
      ok: verdict !== 'failed',
      verdict,
      can_proceed: verdict === 'passed',
      data: {
        project_id: opts.projectId,
        env: 'sandbox',
        release_id: opts.releaseId,
        commit_sha: opts.commitSha,
        build_digest: digest,
        executed_at: ts,
        verification_scope: scope,
        runtime_verified: scope !== 'static' && verdict === 'passed',
        browser_verified: shots > 0 && verdict === 'passed',
        screenshots_count: shots,
        required: 3,
        passed: verdict === 'passed' ? 3 : 0,
        failed: verdict === 'failed' ? 1 : 0,
        deliverable_verified: verdict === 'passed',
        distribution_verified: verdict === 'passed',
        journeys: [
          { id: 'seo-geo-static-guard', status: 'passed' },
          { id: 'live-smoke', status: verdict === 'failed' ? 'failed' : 'passed' },
          { id: 'business:deliverable', status: verdict === 'failed' ? 'failed' : 'passed' },
        ],
        browser_evidence:
          shots > 0
            ? {
                available: true,
                verdict,
                cls_score: 0.01,
                horizontal_overflow_desktop: false,
                horizontal_overflow_mobile: false,
                screenshots: Array.from({ length: shots }, (_, i) => `.aisaas/walkthrough/shot-${i}.png`),
              }
            : undefined,
      },
    }),
    'utf8',
  )

  writeFileSync(
    join(opts.dir, '.aisaas', 'state', 'deploy-verify-sandbox.json'),
    JSON.stringify({
      ok: true,
      verdict: 'passed',
      can_proceed: true,
      data: {
        project_id: opts.projectId,
        env: 'sandbox',
        release_id: opts.releaseId,
        commit_sha: opts.commitSha,
        build_digest: digest,
        executed_at: '2026-12-26T11:55:00.000Z',
        verification_scope: 'sandbox_deployed',
        runtime_verified: true,
        verified: true,
        health_ok: true,
      },
    }),
    'utf8',
  )

  if (opts.includeBilling) {
    const bScope = opts.billingScope ?? 'payment_sandbox'
    const bRuntime = opts.billingRuntimeVerified ?? (bScope !== 'preview')
    writeFileSync(
      join(opts.dir, '.aisaas', 'state', 'qa-billing.json'),
      JSON.stringify({
        ok: true,
        verdict: bRuntime ? 'passed' : 'inconclusive',
        can_proceed: bRuntime,
        data: {
          project_id: opts.projectId,
          env: bScope === 'payment_sandbox' ? 'sandbox' : 'local',
          release_id: bScope === 'payment_sandbox' ? opts.releaseId : null,
          commit_sha: opts.commitSha,
          build_digest: digest,
          executed_at: ts,
          verification_scope: bScope,
          runtime_verified: bRuntime,
          preview_only: bScope === 'preview',
          passed: bRuntime,
        },
      }),
      'utf8',
    )
  }
}

describe('P0-01: Stage decisions require current-version valid evidence across all 8 input classes', () => {
  it('blocks S4 when no valid sandbox release exists and walkthrough report is ok=true, verdict=inconclusive, required=0, can_proceed=false', () => {
    const { dir } = createGitProject({ projectId: 'repro-a' })
    writeFileSync(
      join(dir, '.aisaas', 'walkthrough', 'report.json'),
      JSON.stringify({
        ok: true,
        verdict: 'inconclusive',
        can_proceed: false,
        data: { required: 0, passed: 0, failed: 0 },
      }),
      'utf8',
    )

    const rep = evaluateProjectLifecycle({ dir, offline: true })
    expect(rep.stage).not.toBe('S4_PRODUCTION_LAUNCH')
    expect(rep.facts.sandbox_walkthrough_passed).toBe(false)
    expect(rep.facts.sandbox_graduation_ready).toBe(false)
    expect(rep.satisfied_gates.some((g) => g.id === 'sandbox_qa_passed')).toBe(false)
    expect(rep.next_options.some((o) => o.command.includes('deploy plan --env production'))).toBe(false)
    expect(rep.next_options.some((o) => o.command.includes('deploy push --env production'))).toBe(false)
  })

  it('newer failing report ALWAYS overrides an older passing report and blocks S4', () => {
    const { dir, headSha } = createGitProject({ projectId: 'repro-b' })
    writeFullSandboxEvidence({
      dir,
      projectId: 'repro-b',
      releaseId: 'rel-sbx-b1',
      commitSha: headSha,
      executedAt: '2026-12-26T10:00:00.000Z',
    })

    // Sanity check: before newer failure, S4 is reached
    const before = evaluateProjectLifecycle({ dir, offline: true })
    expect(before.stage).toBe('S4_PRODUCTION_LAUNCH')

    // Add a NEWER failing walkthrough report
    writeFileSync(
      join(dir, '.aisaas', 'state', 'qa-walkthrough.json'),
      JSON.stringify({
        ok: false,
        verdict: 'failed',
        can_proceed: false,
        data: {
          project_id: 'repro-b',
          env: 'sandbox',
          release_id: 'rel-sbx-b1',
          commit_sha: headSha,
          executed_at: '2026-12-27T10:00:00.000Z',
          verification_scope: 'sandbox_deployed',
          required: 3,
          passed: 2,
          failed: 1,
        },
      }),
      'utf8',
    )

    const after = evaluateProjectLifecycle({ dir, offline: true })
    expect(after.stage).toBe('S3_SANDBOX_QA')
    expect(after.facts.sandbox_walkthrough_passed).toBe(false)
    expect(after.facts.sandbox_walkthrough_failed).toBe(true)
    expect(after.facts.sandbox_graduation_ready).toBe(false)
    expect(after.satisfied_gates.some((g) => g.id === 'sandbox_qa_passed')).toBe(false)
    expect(after.missing_gates.some((g) => g.id === 'sandbox_walkthrough_failed')).toBe(true)
    expect(after.next_options.some((o) => o.command.includes('deploy plan --env production'))).toBe(false)
  })

  it('rejects another project production release (failed or passing) and rejects current-project failed production release from entering S5', () => {
    const { dir, headSha } = createGitProject({ projectId: 'repro-c' })
    writeFileSync(
      join(dir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([
        {
          release_id: 'rel-other-fail',
          project_id: 'other-project',
          env: 'production',
          commit_sha: headSha,
          status: 'failed',
          ok: false,
          deployed_at: '2026-12-26T00:00:00.000Z',
        },
        {
          release_id: 'rel-other-pass',
          project_id: 'other-project',
          env: 'production',
          commit_sha: headSha,
          verified: true,
          verification_scope: 'production_readback',
          deployed_at: '2026-12-26T01:00:00.000Z',
        },
      ]),
      'utf8',
    )

    const foreignRep = evaluateProjectLifecycle({ dir, offline: true })
    expect(foreignRep.stage).not.toBe('S5_GROWTH_LOOP')
    expect(foreignRep.facts.production_releases_count).toBe(0)
    expect(foreignRep.production_readback?.rejected_releases.length).toBeGreaterThanOrEqual(2)

    // Current project has an older successful prod release, then a NEWER failed prod release -> must NOT enter S5!
    writeFileSync(
      join(dir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([
        {
          release_id: 'rel-c-prod-1',
          project_id: 'repro-c',
          env: 'production',
          commit_sha: headSha,
          verified: true,
          verification_scope: 'production_readback',
          deployed_at: '2026-12-26T01:00:00.000Z',
        },
        {
          release_id: 'rel-c-prod-2',
          project_id: 'repro-c',
          env: 'production',
          commit_sha: headSha,
          status: 'failed',
          ok: false,
          deployed_at: '2026-12-27T01:00:00.000Z',
        },
      ]),
      'utf8',
    )
    const failedLatestRep = evaluateProjectLifecycle({ dir, offline: true })
    expect(failedLatestRep.stage).not.toBe('S5_GROWTH_LOOP')
    expect(failedLatestRep.production_readback?.latest_release_failed).toBe(true)
  })

  it('rejects stale commit SHA, old release ID, static-only walkthrough, 0-screenshot walkthrough, and preview billing from entering S4', () => {
    const { dir, headSha } = createGitProject({
      projectId: 'repro-stale',
      capabilities: ['seo', 'analytics', 'billing'],
    })

    // 1. Stale commit SHA after new commit
    writeFullSandboxEvidence({
      dir,
      projectId: 'repro-stale',
      releaseId: 'rel-sbx-1',
      commitSha: headSha,
      includeBilling: true,
      billingScope: 'payment_sandbox',
    })
    expect(evaluateProjectLifecycle({ dir, offline: true }).stage).toBe('S4_PRODUCTION_LAUNCH')

    writeFileSync(join(dir, 'README.md'), '# new commit\n', 'utf8')
    execSync(`git add -A && ${GIT_COMMIT} bump`, { cwd: dir, stdio: 'ignore' })
    const newHeadSha = execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim()

    const staleRep = evaluateProjectLifecycle({ dir, offline: true })
    expect(staleRep.stage).toBe('S3_SANDBOX_QA')
    expect(staleRep.facts.sandbox_release_valid_current).toBe(false)
    expect(staleRep.facts.sandbox_walkthrough_passed).toBe(false)
    expect(staleRep.satisfied_gates.some((g) => g.id === 'sandbox_qa_passed')).toBe(false)

    // 2. Static-only walkthrough on current HEAD (0 screenshots) -> stays S3
    writeFullSandboxEvidence({
      dir,
      projectId: 'repro-stale',
      releaseId: 'rel-sbx-2',
      commitSha: newHeadSha,
      verificationScope: 'static',
      screenshotsCount: 0,
      includeBilling: true,
      billingScope: 'payment_sandbox',
    })
    const staticRep = evaluateProjectLifecycle({ dir, offline: true })
    expect(staticRep.stage).toBe('S3_SANDBOX_QA')
    expect(staticRep.facts.sandbox_walkthrough_passed).toBe(false)
    expect(staticRep.satisfied_gates.some((g) => g.id === 'sandbox_qa_passed')).toBe(false)

    // 3. Preview billing (runtime_verified=false) on commercial app -> stays S3, commercial_capability missing
    writeFullSandboxEvidence({
      dir,
      projectId: 'repro-stale',
      releaseId: 'rel-sbx-2',
      commitSha: newHeadSha,
      verificationScope: 'sandbox_deployed',
      screenshotsCount: 2,
      includeBilling: true,
      billingScope: 'preview',
      billingRuntimeVerified: false,
    })
    const previewBillRep = evaluateProjectLifecycle({ dir, offline: true })
    expect(previewBillRep.stage).toBe('S3_SANDBOX_QA')
    const commGate = previewBillRep.graduation_scorecard?.conditions.find(
      (c) => c.id === 'commercial_capability',
    )
    expect(commGate).toMatchObject({ applicable: true, status: 'missing' })
    expect(commGate?.next_command).toContain('qa billing --mode sandbox')
    expect(previewBillRep.satisfied_gates.some((g) => g.id === 'sandbox_qa_passed')).toBe(false)

    // 4. Runtime-verified local_miniflare billing on current HEAD -> all 7 gates pass -> enters S4!
    writeFullSandboxEvidence({
      dir,
      projectId: 'repro-stale',
      releaseId: 'rel-sbx-2',
      commitSha: newHeadSha,
      verificationScope: 'sandbox_deployed',
      screenshotsCount: 2,
      includeBilling: true,
      billingScope: 'local_miniflare',
      billingRuntimeVerified: true,
    })
    const readyRep = evaluateProjectLifecycle({ dir, offline: true })
    expect(readyRep.stage).toBe('S4_PRODUCTION_LAUNCH')
    expect(readyRep.graduation_scorecard?.passed_count).toBe(7)
    expect(readyRep.graduation_scorecard?.applicable_count).toBe(7)
    expect(readyRep.satisfied_gates.some((g) => g.id === 'sandbox_qa_passed')).toBe(true)
  })

  it('qa billing --dry-run (runtime_verified=false) and static-only qa walkthrough (0 screenshots) both emit verdict=inconclusive and can_proceed=false', async () => {
    const dir = makeTempDir('aisaas-p01-de-')
    const initRes = await runCli(
      ['project', 'init', 'Scope Demo', '--template', 'tool-first', '--dir', dir, '--json'],
      { cwd: dir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // (d) qa billing --dry-run
    const billRes = await runCli(['project', 'qa', 'billing', '--dir', dir, '--dry-run', '--json'], { cwd: dir })
    expect(billRes.exitCode).toBe(EXIT_CODES.OK)
    const billEnv = CliEnvelopeSchema.parse(JSON.parse(billRes.stdout))
    expect(billEnv.ok).toBe(true)
    expect(billEnv.verdict).toBe('inconclusive')
    expect(billEnv.can_proceed).toBe(false)
    expect(billEnv.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(billEnv.data).toMatchObject({
      dry_run: true,
      preview_only: true,
      passed: false,
      runtime_verified: false,
      verification_scope: 'preview',
    })

    // (e) static-only qa walkthrough (graph nodes only, 0 screenshots)
    const wtRes = await runCli(['project', 'qa', 'walkthrough', '--dir', dir, '--json'], { cwd: dir })
    expect(wtRes.exitCode).toBe(EXIT_CODES.OK)
    const wtEnv = CliEnvelopeSchema.parse(JSON.parse(wtRes.stdout))
    expect(wtEnv.ok).toBe(true)
    expect(wtEnv.verdict).toBe('inconclusive')
    expect(wtEnv.can_proceed).toBe(false)
    expect(wtEnv.data).toMatchObject({
      verification_scope: 'static',
      runtime_verified: false,
      browser_verified: false,
      screenshots_count: 0,
      remote_applied: false,
    })
  })

  it('evaluates N/A applicability rules explicitly for api_only + private + free apps and blocks S5 on newer failing production readback', () => {
    const { dir, headSha } = createGitProject({
      projectId: 'internal-api',
      capabilities: ['analytics'],
      monetization: 'free',
      appType: 'api_only',
      visibility: 'internal',
    })
    writeFullSandboxEvidence({
      dir,
      projectId: 'internal-api',
      releaseId: 'rel-sbx-api-1',
      commitSha: headSha,
    })
    const s4Rep = evaluateProjectLifecycle({ dir, offline: true })
    expect(s4Rep.stage).toBe('S4_PRODUCTION_LAUNCH')
    const naIds = s4Rep.graduation_scorecard?.conditions
      .filter((c) => !c.applicable && c.status === 'not_applicable')
      .map((c) => c.id)
      .sort()
    expect(naIds).toEqual(['commercial_capability', 'distribution_entry', 'responsive_ui', 'seo_geo'])
    for (const c of s4Rep.graduation_scorecard?.conditions ?? []) {
      expect(c.applicability_reason.length).toBeGreaterThan(5)
    }

    // Add valid prod release + passing readback -> S5; then add newer failing readback -> drops back to S4!
    writeFileSync(
      join(dir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([
        {
          release_id: 'rel-prod-api-1',
          project_id: 'internal-api',
          env: 'production',
          commit_sha: headSha,
          deployed_url: 'https://internal-api.example.org',
          deployed_at: '2026-12-26T12:00:00.000Z',
        },
      ]),
      'utf8',
    )
    writeFileSync(
      join(dir, '.aisaas', 'state', 'deploy-verify-production.json'),
      JSON.stringify({
        ok: true,
        verdict: 'passed',
        can_proceed: true,
        data: {
          project_id: 'internal-api',
          env: 'production',
          release_id: 'rel-prod-api-1',
          commit_sha: headSha,
          executed_at: '2026-12-26T12:05:00.000Z',
          verification_scope: 'production_readback',
          runtime_verified: true,
          verified: true,
          health_ok: true,
        },
      }),
      'utf8',
    )
    expect(evaluateProjectLifecycle({ dir, offline: true }).stage).toBe('S5_GROWTH_LOOP')

    writeFileSync(
      join(dir, '.aisaas', 'state', 'production-readback.json'),
      JSON.stringify({
        ok: false,
        verdict: 'failed',
        can_proceed: false,
        data: {
          project_id: 'internal-api',
          env: 'production',
          release_id: 'rel-prod-api-1',
          commit_sha: headSha,
          executed_at: '2026-12-27T12:05:00.000Z',
          verification_scope: 'production_readback',
          verified: false,
          health_ok: false,
        },
      }),
      'utf8',
    )
    const regressed = evaluateProjectLifecycle({ dir, offline: true })
    expect(regressed.stage).toBe('S4_PRODUCTION_LAUNCH')
    expect(regressed.missing_gates.some((g) => g.id === 'production_readback_failed')).toBe(true)
  })
})

describe('P0-02: Strict destination isolation for walkthrough artifacts & telemetry with dual mock Consoles', () => {
  it('qa walkthrough --env local (passing/inconclusive/failing) makes 0 POSTs to both Consoles, rejects mismatched env, and uploads redacted artifacts ONLY to matched sandbox when opted in', async () => {
    const fakeHome = makeTempDir('aisaas-p02-home-')
    const appDir = makeTempDir('aisaas-p02-app-')
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'auth.json'),
      JSON.stringify({
        profiles: {
          production: { url: 'https://prod-console.test', token: 'prod-secret-tok' },
          sandbox: { url: 'https://sbx-console.test', token: 'sbx-secret-tok' },
        },
      }),
      'utf8',
    )
    process.env.AISAAS_HOME_DIR = fakeHome

    const initRes = await runCli(
      ['project', 'init', 'Iso App', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const prodPosts: Array<{ url: string; body: Record<string, unknown> }> = []
    const sbxPosts: Array<{ url: string; body: Record<string, unknown> }> = []
    let sbxStatus = 201

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'POST' && url.includes('/v1/control/artifacts/upload')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          if (url.startsWith('https://prod-console.test')) {
            prodPosts.push({ url, body })
            return new Response(
              JSON.stringify({ ok: true, ref: `r2://prod/${body.filename}`, size: 120 }),
              { status: 201 },
            )
          }
          if (url.startsWith('https://sbx-console.test')) {
            sbxPosts.push({ url, body })
            if (sbxStatus !== 201) {
              return new Response(JSON.stringify({ error: 'R2 disabled' }), { status: sbxStatus })
            }
            return new Response(
              JSON.stringify({ ok: true, ref: `r2://sbx/${body.filename}`, size: 120 }),
              { status: 201 },
            )
          }
        }
        return new Response('<html><head><title>x</title></head><body></body></html>', { status: 200 })
      }),
    )

    // 1. Local walkthrough (inconclusive static) -> 0 POSTs to both Consoles
    const localStatic = await runCli(['project', 'qa', 'walkthrough', '--env', 'local', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    const localStaticEnv = CliEnvelopeSchema.parse(JSON.parse(localStatic.stdout))
    expect(localStaticEnv.execution?.remote_applied).toBe(false)
    expect((localStaticEnv.data as { remote_applied: boolean }).remote_applied).toBe(false)
    expect(prodPosts).toHaveLength(0)
    expect(sbxPosts).toHaveLength(0)

    // 2. Local walkthrough FAILING (break SEO static guard with placeholder og:image) -> STILL 0 POSTs to both Consoles
    const idxPath = join(appDir, 'index.html')
    const origIdx = readFileSync(idxPath, 'utf8')
    writeFileSync(
      idxPath,
      '<html><head><meta property="og:image" content="/preview-placeholder.svg" /></head><body>broken Bearer secretToken123 sk-live999999 alice@example.com</body></html>',
      'utf8',
    )
    const localFail = await runCli(['project', 'qa', 'walkthrough', '--env', 'local', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    expect(localFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(localFail.stdout).execution.remote_applied).toBe(false)
    expect(prodPosts).toHaveLength(0)
    expect(sbxPosts).toHaveLength(0)

    // 3. Local walkthrough WITH --upload-artifacts -> STILL 0 POSTs (never silently picks production!)
    const localOptIn = await runCli(
      ['project', 'qa', 'walkthrough', '--env', 'local', '--upload-artifacts', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    expect(JSON.parse(localOptIn.stdout).data.artifact_upload.skipped_reason).toBe('local_env_no_remote_destination')
    expect(prodPosts).toHaveLength(0)
    expect(sbxPosts).toHaveLength(0)

    // 4. Sandbox walkthrough WITHOUT --upload-artifacts -> 0 POSTs
    const sbxDefault = await runCli(
      ['project', 'qa', 'walkthrough', '--env', 'sandbox', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    expect(JSON.parse(sbxDefault.stdout).data.artifact_upload.skipped_reason).toBe('upload_not_requested')
    expect(prodPosts).toHaveLength(0)
    expect(sbxPosts).toHaveLength(0)

    // 5. Sandbox walkthrough WITH mismatched --console-env production -> 0 POSTs
    const sbxMismatch = await runCli(
      [
        'project', 'qa',
        'walkthrough',
        '--env',
        'sandbox',
        '--upload-artifacts',
        '--console-env',
        'production',
        '--dir',
        appDir,
        '--json',
      ],
      { cwd: appDir },
    )
    expect(JSON.parse(sbxMismatch.stdout).data.artifact_upload.skipped_reason).toBe('env_destination_mismatch')
    expect(prodPosts).toHaveLength(0)
    expect(sbxPosts).toHaveLength(0)

    // 6. Sandbox walkthrough WITH --upload-artifacts (failing run) -> ONLY sandbox receives POST, remote_applied=true!
    const sbxOptIn = await runCli(
      ['project', 'qa', 'walkthrough', '--env', 'sandbox', '--upload-artifacts', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    const sbxOptInEnv = CliEnvelopeSchema.parse(JSON.parse(sbxOptIn.stdout))
    expect(prodPosts).toHaveLength(0)
    expect(sbxPosts).toHaveLength(1)
    expect(sbxOptInEnv.execution?.remote_applied).toBe(true)
    expect(sbxOptInEnv.data).toMatchObject({
      remote_applied: true,
      artifact_upload: {
        enabled: true,
        authorized: true,
        destination_env: 'sandbox',
        destination_url: 'https://sbx-console.test',
        attempted: 1,
        succeeded: 1,
        failed: 0,
      },
    })

    // 7. Sandbox upload failure (HTTP 501) -> remote_applied=false, failed=1
    sbxStatus = 501
    const sbx501 = await runCli(
      ['project', 'qa', 'walkthrough', '--env', 'sandbox', '--upload-artifacts', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    const sbx501Env = CliEnvelopeSchema.parse(JSON.parse(sbx501.stdout))
    expect(prodPosts).toHaveLength(0)
    expect(sbx501Env.execution?.remote_applied).toBe(false)
    expect(sbx501Env.data).toMatchObject({
      remote_applied: false,
      artifact_upload: { attempted: 1, succeeded: 0, failed: 1 },
    })

    // 8. Sandbox walkthrough when ONLY production credentials exist -> 0 POSTs (never falls back to production!)
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'auth.json'),
      JSON.stringify({
        profiles: {
          production: { url: 'https://prod-console.test', token: 'prod-secret-tok' },
        },
      }),
      'utf8',
    )
    writeFileSync(idxPath, origIdx, 'utf8')
    const sbxProdOnlyCreds = await runCli(
      ['project', 'qa', 'walkthrough', '--env', 'sandbox', '--upload-artifacts', '--dir', appDir, '--json'],
      { cwd: appDir },
    )
    expect(prodPosts).toHaveLength(0)
    expect(JSON.parse(sbxProdOnlyCreds.stdout).data.artifact_upload.skipped_reason).toBe('missing_matched_credentials')
  })

  it('redacts sensitive tokens, keys, cookies, and emails before uploading walkthrough artifacts to matched sandbox Console', async () => {
    const fakeHome = makeTempDir('aisaas-p02-redact-home-')
    const appDir = makeTempDir('aisaas-p02-redact-app-')
    mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.config', 'aisaas', 'auth.json'),
      JSON.stringify({
        profiles: {
          sandbox: { url: 'https://sbx-console.test', token: 'sbx-secret-tok' },
        },
      }),
      'utf8',
    )
    process.env.AISAAS_HOME_DIR = fakeHome

    await runCli(['project', 'init', 'Redact App', '--template', 'tool-first', '--dir', appDir, '--json'], {
      cwd: appDir,
    })
    // Mock Playwright emits console error containing sensitive tokens, keys, cookies, and email
    const mockPwPath = join(appDir, 'mock-pw.cjs')
    writeFileSync(
      mockPwPath,
      `const fs = require('node:fs');
module.exports = {
  chromium: {
    async launch() {
      let i = 0;
      const listeners = {};
      const page = {
        on(ev, fn) { (listeners[ev] ||= []).push(fn); },
        async addInitScript() {}, async setViewportSize() {},
        async goto() {
          i = 0;
          for (const fn of listeners.console || []) {
            fn({ type: () => 'error', text: () => 'Failed with Bearer topSecretToken999 sk_live_abcdef123456 mp=cookieVal999 user@corp.test' });
          }
          return { status: () => 200 };
        },
        async waitForLoadState() {},
        async evaluate() { i++; return i === 1 ? 0.01 : false; },
        async screenshot(opts) { fs.writeFileSync(opts.path, Buffer.from([0x89, 0x50, 0x4e, 0x47])); },
        async content() { return '<html><head><link rel="icon" href="/favicon.svg" /></head></html>'; },
        request: { async get() { return { status: () => 200 }; } },
      };
      return {
        async newContext() { return { async newPage() { return page; }, async close() {} }; },
        async close() {},
      };
    },
  },
};`,
      'utf8',
    )
    process.env.AISAAS_PLAYWRIGHT_PATH = mockPwPath

    const server = createServer((_req, res) => {
      const words = Array.from({ length: 75 }, (_, i) => `word${i}`).join(' ')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<!doctype html><html><head><link rel="icon" href="/favicon.svg" /><title>Sandbox</title><meta name="robots" content="noindex, nofollow" /><link rel="canonical" href="https://redact-sandbox.workers.dev/" /></head><body><h1>Sandbox</h1><p>${words}</p></body></html>`,
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const localOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const origFetch = globalThis.fetch
    const uploadedBodies: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('https://sbx-console.test/v1/control/artifacts/upload')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          uploadedBodies.push(body)
          return new Response(
            JSON.stringify({ ok: true, ref: `r2://sbx/${body.filename}`, size: 64 }),
            { status: 201 },
          )
        }
        return origFetch(input, init)
      }),
    )

    try {
      const res = await runCli(
        [
          'project', 'qa',
          'walkthrough',
          '--env',
          'sandbox',
          '--url',
          localOrigin,
          '--browser',
          '--upload-artifacts',
          '--dir',
          appDir,
          '--json',
        ],
        { cwd: appDir },
      )
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const parsed = JSON.parse(res.stdout)
      expect(parsed.execution.remote_applied).toBe(true)
      expect(parsed.data.artifact_upload.succeeded).toBeGreaterThanOrEqual(2)
      expect(parsed.data.artifact_upload.redactions_count).toBeGreaterThanOrEqual(4)
      expect(uploadedBodies.some((b) => b.kind === 'walkthrough_screenshot')).toBe(true)
      const rawLog = uploadedBodies.find((b) => b.kind === 'raw_log')
      expect(rawLog).toBeDefined()
      const uploadedText = String(rawLog?.content ?? '')
      expect(uploadedText).not.toContain('topSecretToken999')
      expect(uploadedText).not.toContain('sk_live_abcdef123456')
      expect(uploadedText).not.toContain('cookieVal999')
      expect(uploadedText).not.toContain('user@corp.test')
      expect(uploadedText).toContain('[REDACTED_TOKEN]')
      expect(uploadedText).toContain('[REDACTED_KEY]')
      expect(uploadedText).toContain('[REDACTED_COOKIE]')
      expect(uploadedText).toContain('[REDACTED_EMAIL]')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('isolates scoped queues by (workspace, project, destination, env) and holds unattributable legacy entries on flush', async () => {
    const stateDir = makeTempDir('aisaas-p02-q-')
    const qA = buildScopedQueueFiles({
      env: 'sandbox',
      destination: 'https://sbx-console.test',
      workspaceId: 'ws-alpha',
      projectId: 'proj-1',
    })
    const qB = buildScopedQueueFiles({
      env: 'sandbox',
      destination: 'https://sbx-console.test',
      workspaceId: 'ws-beta',
      projectId: 'proj-1',
    })
    const qProd = buildScopedQueueFiles({
      env: 'production',
      destination: 'https://prod-console.test',
      workspaceId: 'ws-alpha',
      projectId: 'proj-1',
    })
    expect(new Set([qA.fileName, qB.fileName, qProd.fileName]).size).toBe(3)
    expect(new Set([qA.cursorFileName, qB.cursorFileName, qProd.cursorFileName]).size).toBe(3)

    // Mixed legacy queue with 4 classes: local, sandbox, production, unattributable
    writeFileSync(
      join(stateDir, 'loop-logs.jsonl'),
      [
        JSON.stringify({ log_id: 'm-local', env: 'local', project_id: 'proj-1' }),
        JSON.stringify({ log_id: 'm-sbx', env: 'sandbox', project_id: 'proj-1' }),
        JSON.stringify({ log_id: 'm-prod', env: 'production', project_id: 'proj-1' }),
        JSON.stringify({ log_id: 'm-unknown', project_id: 'proj-1' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const sbxIds: string[] = []
    const prodIds: string[] = []
    await flushLoopLogsOnce({
      stateDir,
      baseUrl: 'https://sbx-console.test',
      token: 'sbx-t',
      env: 'sandbox',
      projectId: 'proj-1',
      fetchImpl: async (_u, init) => {
        sbxIds.push(...(JSON.parse(String(init?.body)).logs as Array<{ log_id: string }>).map((l) => l.log_id))
        return new Response('{}', { status: 200 })
      },
    })
    await flushLoopLogsOnce({
      stateDir,
      baseUrl: 'https://prod-console.test',
      token: 'prod-t',
      env: 'production',
      projectId: 'proj-1',
      fetchImpl: async (_u, init) => {
        prodIds.push(...(JSON.parse(String(init?.body)).logs as Array<{ log_id: string }>).map((l) => l.log_id))
        return new Response('{}', { status: 200 })
      },
    })

    expect(sbxIds).toEqual(['m-sbx'])
    expect(prodIds).toEqual(['m-prod'])
    expect(existsSync(join(stateDir, HELD_LOOP_LOGS_FILE))).toBe(true)
    const held = readFileSync(join(stateDir, HELD_LOOP_LOGS_FILE), 'utf8')
    expect(held).toContain('m-unknown')
    expect(held).not.toContain('m-sbx')
    expect(held).not.toContain('m-prod')
  })
})
