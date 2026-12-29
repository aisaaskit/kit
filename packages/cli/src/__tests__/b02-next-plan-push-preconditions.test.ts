import { execSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import type { LifecycleNextReport } from '../services/project/lifecycle-next.js'

// B02: `next`, `deploy plan`, and `deploy push` share one plan-validity judgement.

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const prevWranglerBin = process.env.AISAAS_WRANGLER_BIN
afterEach(() => {
  if (prevWranglerBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
  else process.env.AISAAS_WRANGLER_BIN = prevWranglerBin
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

/** Local mock wrangler: only `deploy --dry-run --outdir` bundles; nothing is uploaded. */
function useMockWrangler(): void {
  const bin = join(makeTempDir('aisaas-b02-bin-'), 'wrangler.sh')
  writeFileSync(
    bin,
    '#!/usr/bin/env bash\nif [ "$1" = "deploy" ] && [ "$2" = "--dry-run" ]; then cp server/index.ts "$4/index.js"; exit 0; fi\nexit 0\n',
    'utf8',
  )
  chmodSync(bin, 0o755)
  process.env.AISAAS_WRANGLER_BIN = bin
}

const GIT_COMMIT =
  'git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -q -m'

async function scaffold(name: string): Promise<{ root: string; appDir: string }> {
  const root = makeTempDir('aisaas-b02-')
  const appDir = join(root, name)
  const res = await runCli(['project', 'init', name, '--template', 'tool-first', '--dir', appDir, '--json'])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return { root, appDir }
}

/** Scaffold that can produce a non-preview sandbox plan (git, real D1 id, static build). */
async function scaffoldDeployable(name: string): Promise<string> {
  const { appDir } = await scaffold(name)
  useMockWrangler()
  const cfgPath = join(appDir, 'wrangler.jsonc')
  writeFileSync(
    cfgPath,
    readFileSync(cfgPath, 'utf8').replace(`sandbox-${name}-d1`, '12345678-aaaa-bbbb-cccc-1234567890ab'),
    'utf8',
  )
  mkdirSync(join(appDir, 'dist', 'assets'), { recursive: true })
  if (existsSync(join(appDir, 'public'))) cpSync(join(appDir, 'public'), join(appDir, 'dist'), { recursive: true })
  writeFileSync(join(appDir, 'dist', 'index.html'), '<!doctype html><html><body>ok</body></html>\n', 'utf8')
  execSync(`git init -q -b main && git add . && ${GIT_COMMIT} fixture`, { cwd: appDir, stdio: 'ignore' })
  return appDir
}

async function next(args: string[], cwd?: string): Promise<LifecycleNextReport> {
  const res = await runCli(['next', ...args, '--offline', '--json'], cwd ? { cwd } : undefined)
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return JSON.parse(res.stdout).data as LifecycleNextReport
}

const recommendsPush = (r: LifecycleNextReport) => r.next_options.some((o) => o.command.includes('deploy push'))
const planGate = (r: LifecycleNextReport) => r.missing_gates.find((g) => g.id === 'sandbox_plan_not_ready')

describe('B02: next / deploy plan / deploy push share plan preconditions', () => {
  it('fresh scaffold: next -> deploy plan --env sandbox (4 blockers) -> next never recommends push', async () => {
    const { appDir } = await scaffold('alpha')

    const before = await next(['--dir', appDir])
    expect(recommendsPush(before)).toBe(false)

    const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(planRes.exitCode).toBe(EXIT_CODES.OK)
    const plan = JSON.parse(planRes.stdout).data as { preview_only: boolean; blockers: string[]; plan_id: string }
    expect(plan.preview_only).toBe(true)
    expect(plan.blockers).toEqual(
      expect.arrayContaining(['NO_GIT_HEAD', 'UNRESOLVED_BINDINGS', 'NO_WORKER_BUNDLE', 'NO_STATIC_BUILD']),
    )
    expect(before.facts.has_git_head).toBe(false)
    expect(before.facts.has_node_modules).toBe(false)
    expect(before.facts.has_local_wrangler).toBe(false)

    const after = await next(['--dir', appDir])
    expect(recommendsPush(after)).toBe(false)
    // build-proof.json alone is not a satisfied deploy precondition
    expect(after.satisfied_gates.some((g) => g.id === 'build_proof_ready')).toBe(false)
    const gate = planGate(after)
    expect(gate?.blocking).toBe(true)
    for (const b of plan.blockers) expect(gate?.label).toContain(b)
    expect(after.facts.sandbox_plan_ready).toBe(false)
    expect(after.facts.sandbox_plan_id).toBe(plan.plan_id)
    // Concrete repair actions for the blockers, and a re-plan action
    expect(after.next_options.some((o) => o.id === 'init_git')).toBe(true)
    expect(after.next_options.some((o) => o.command.includes('project env check --env sandbox'))).toBe(true)
    expect(after.next_options.some((o) => o.command.includes('project deploy plan --env sandbox'))).toBe(true)

    // Same judgement as push: dry-run reports preview_only=true and real push rejects with PLAN_PREVIEW_ONLY.
    const pushDryRes = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', plan.plan_id, '--dry-run', '--dir', appDir, '--json'])
    expect(pushDryRes.exitCode).toBe(EXIT_CODES.OK)
    const pushDryEnv = JSON.parse(pushDryRes.stdout)
    expect(pushDryEnv.data.preview_only).toBe(true)
    expect(pushDryEnv.data.deployed).toBe(false)

    const pushRealRes = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', plan.plan_id, '--dir', appDir, '--json'])
    expect(pushRealRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const pushRealEnv = JSON.parse(pushRealRes.stdout)
    expect(pushRealEnv.ok).toBe(false)
    expect(pushRealEnv.error.code).toBe('PLAN_PREVIEW_ONLY')
    expect(pushRealEnv.data.preview_only).toBe(true)
    expect(pushRealEnv.data.deployed).toBe(false)

    // Even with an explicit sandbox env hint, push is not recommended.
    const hinted = await next(['--dir', appDir, '--env', 'sandbox'])
    expect(recommendsPush(hinted)).toBe(false)
  }, 30_000)

  it('valid plan recommends push with the concrete plan id/argv; dirty, changed, expired and wrong-env plans do not', async () => {
    const appDir = await scaffoldDeployable('gamma')
    const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(planRes.exitCode).toBe(EXIT_CODES.OK)
    const plan = JSON.parse(planRes.stdout).data as { preview_only: boolean; blockers: string[]; plan_id: string }
    expect(plan.blockers).toEqual([])
    expect(plan.preview_only).toBe(false)

    const ready = await next(['--dir', appDir])
    expect(ready.stage).toBe('S3_SANDBOX_QA')
    expect(ready.facts.sandbox_plan_ready).toBe(true)
    const push = ready.next_options.find((o) => o.id === 'push_sandbox')
    expect(push?.command).toContain(`--plan ${plan.plan_id}`)
    expect(push?.argv).toEqual(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', plan.plan_id, '--verify', '--dir', appDir, '--json'])
    // Push agrees the plan is releasable.
    const dry = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', plan.plan_id, '--dry-run', '--dir', appDir, '--json'])
    expect(dry.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(dry.stdout).data.preview_only).toBe(false)

    // Dirty working tree -> no push
    writeFileSync(join(appDir, 'server', 'extra.ts'), 'export const x = 1\n', 'utf8')
    execSync('git add -A', { cwd: appDir, stdio: 'ignore' })
    const dirty = await next(['--dir', appDir])
    expect(recommendsPush(dirty)).toBe(false)
    expect(planGate(dirty)?.label).toContain('DIRTY_GIT_HEAD')

    // Committed change -> plan inputs changed -> no push
    execSync(`${GIT_COMMIT} change`, { cwd: appDir, stdio: 'ignore' })
    const changed = await next(['--dir', appDir])
    expect(recommendsPush(changed)).toBe(false)
    expect(planGate(changed)?.label).toContain('PLAN_INPUTS_CHANGED')

    // Fresh plan on new HEAD, then expire it -> no push
    const plan2Res = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
    const plan2Id = (JSON.parse(plan2Res.stdout).data as { plan_id: string }).plan_id
    expect(recommendsPush(await next(['--dir', appDir]))).toBe(true)
    const plansDir = join(appDir, '.aisaas', 'state', 'plans')
    for (const f of readdirSync(plansDir)) {
      const p = join(plansDir, f)
      const j = JSON.parse(readFileSync(p, 'utf8'))
      j.expires_at = '2000-01-01T00:00:00.000Z'
      writeFileSync(p, JSON.stringify(j), 'utf8')
    }
    const expired = await next(['--dir', appDir])
    expect(recommendsPush(expired)).toBe(false)
    expect(planGate(expired)?.label).toContain('PLAN_EXPIRED')
    expect(expired.facts.sandbox_plan_id).toBe(plan2Id)

    // A valid production plan does not make sandbox push recommendable
    rmSync(plansDir, { recursive: true, force: true })
    const prodPlan = await runCli(['project', 'deploy', 'plan', '--env', 'production', '--dir', appDir, '--json'])
    expect(prodPlan.exitCode).toBe(EXIT_CODES.OK)
    const wrongEnv = await next(['--dir', appDir, '--env', 'sandbox'])
    expect(recommendsPush(wrongEnv)).toBe(false)
    expect(planGate(wrongEnv)?.label).toContain('NO_DEPLOY_PLAN')
  }, 60_000)

  it('existing sandbox release awaiting QA routes to walkthrough, not to another push', async () => {
    const appDir = await scaffoldDeployable('delta')
    mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(appDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([{ release_id: 'rel-sandbox-1', env: 'sandbox', url: 'https://delta-sandbox.workers.dev', deployed_at: '2026-12-26T00:00:00Z' }]),
      'utf8',
    )
    const r = await next(['--dir', appDir])
    expect(r.stage).toBe('S3_SANDBOX_QA')
    expect(recommendsPush(r)).toBe(false)
    expect(r.next_options[0]?.command).toContain('project qa walkthrough --env sandbox')
  }, 30_000)

  it('`next --dir beta` from the parent directory targets beta in every recommended command', async () => {
    const { root, appDir } = await scaffold('beta')
    const r = await next(['--dir', 'beta'], root)
    expect(r.dir).toBe(appDir)
    expect(r.next_options[0]?.command).toContain('project verify')
    expect(r.next_options[0]?.command).toContain(appDir)
    expect(r.next_options[0]?.argv).toEqual(['project', 'verify', '--dir', appDir, '--json'])
    for (const o of r.next_options) expect(o.command).not.toMatch(/--dir \.(\s|$)/)

    // Running inside the project keeps the short `--dir .` form.
    const inPlace = await next([], appDir)
    expect(inPlace.next_options[0]?.command).toBe('aisaaskit project verify --dir . --json')
    expect(inPlace.next_options[0]?.argv).toEqual(['project', 'verify', '--dir', appDir, '--json'])
  }, 30_000)

  it('blocks push recommendation for each individual blocker, gitignored build-input drift, and project mismatch', async () => {
    // 1. Individual blocker: NO_GIT_HEAD only
    {
      const { appDir } = await scaffold('blk-nogit')
      useMockWrangler()
      const cfg = join(appDir, 'wrangler.jsonc')
      writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('sandbox-blk-nogit-d1', '12345678-aaaa-bbbb-cccc-1234567890ab'), 'utf8')
      mkdirSync(join(appDir, 'dist', 'assets'), { recursive: true })
      if (existsSync(join(appDir, 'public'))) cpSync(join(appDir, 'public'), join(appDir, 'dist'), { recursive: true })
      writeFileSync(join(appDir, 'dist', 'index.html'), '<!doctype html><html><body>ok</body></html>\n', 'utf8')
      const p = JSON.parse((await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])).stdout).data
      expect(p.blockers).toEqual(['NO_GIT_HEAD'])
      const r = await next(['--dir', appDir])
      expect(recommendsPush(r)).toBe(false)
      expect(planGate(r)?.label).toContain('NO_GIT_HEAD')
    }

    // 2. Individual blocker: UNRESOLVED_BINDINGS only
    {
      const { appDir } = await scaffold('blk-bind')
      useMockWrangler()
      mkdirSync(join(appDir, 'dist', 'assets'), { recursive: true })
      if (existsSync(join(appDir, 'public'))) cpSync(join(appDir, 'public'), join(appDir, 'dist'), { recursive: true })
      writeFileSync(join(appDir, 'dist', 'index.html'), '<!doctype html><html><body>ok</body></html>\n', 'utf8')
      execSync(`git init -q -b main && git add . && ${GIT_COMMIT} fixture`, { cwd: appDir, stdio: 'ignore' })
      const p = JSON.parse((await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])).stdout).data
      expect(p.blockers).toEqual(['UNRESOLVED_BINDINGS'])
      const r = await next(['--dir', appDir])
      expect(recommendsPush(r)).toBe(false)
      expect(planGate(r)?.label).toContain('UNRESOLVED_BINDINGS')
    }

    // 3. Individual blocker: NO_WORKER_BUNDLE only (missing wrangler binary)
    {
      const appDir = await scaffoldDeployable('blk-noworker')
      process.env.AISAAS_WRANGLER_BIN = join(makeTempDir('aisaas-missing-wrangler-'), 'nonexistent-wrangler')
      const p = JSON.parse((await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])).stdout).data
      expect(p.blockers).toEqual(['NO_WORKER_BUNDLE'])
      const r = await next(['--dir', appDir])
      expect(recommendsPush(r)).toBe(false)
      expect(planGate(r)?.label).toContain('NO_WORKER_BUNDLE')
    }

    // 4. Individual blocker: NO_STATIC_BUILD + NO_WORKER_BUNDLE when dist/ is absent
    {
      const appDir = await scaffoldDeployable('blk-nodist')
      rmSync(join(appDir, 'dist'), { recursive: true, force: true })
      const p = JSON.parse((await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])).stdout).data
      expect(p.blockers).toContain('NO_STATIC_BUILD')
      const r = await next(['--dir', appDir])
      expect(recommendsPush(r)).toBe(false)
      expect(planGate(r)?.label).toContain('NO_STATIC_BUILD')
    }

    // 5. Gitignored build-input drift on clean git tree -> BUILD_PROOF_CHANGED
    {
      const appDir = await scaffoldDeployable('blk-drift')
      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      expect(recommendsPush(await next(['--dir', appDir]))).toBe(true)

      // Modify gitignored dist/index.html -> git stays clean, but build inputs drifted!
      writeFileSync(join(appDir, 'dist', 'index.html'), '<!doctype html><html><body>rebuilt</body></html>\n', 'utf8')
      const drifted = await next(['--dir', appDir])
      expect(recommendsPush(drifted)).toBe(false)
      expect(planGate(drifted)?.label).toContain('BUILD_PROOF_CHANGED')
    }

    // 6. Plan targeting a different project -> PLAN_PROJECT_MISMATCH
    {
      const appDir = await scaffoldDeployable('blk-proj')
      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id
      const planPath = join(appDir, '.aisaas', 'state', 'plans', `${planId}.json`)
      const planJson = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>
      planJson.project_id = 'different-project'
      writeFileSync(planPath, JSON.stringify(planJson), 'utf8')
      const mismatch = await next(['--dir', appDir])
      expect(recommendsPush(mismatch)).toBe(false)
      expect(planGate(mismatch)?.label).toContain('PLAN_PROJECT_MISMATCH')
    }
  }, 60_000)

  it('P1 parity: --plan latest matches next, env-scoped build-proof survives cross-env plan, new dist files trigger drift, destructive/unbundled plans block, and adopted profile.yaml enforces project mismatch', async () => {
    // 1. Cross-env build-proof isolation + new static file drift + --plan latest parity with next
    {
      const appDir = await scaffoldDeployable('p1-parity')
      const cfg = join(appDir, 'wrangler.jsonc')
      writeFileSync(
        cfg,
        readFileSync(cfg, 'utf8').replace('prod-p1-parity-d1', '87654321-dddd-eeee-ffff-0987654321ba'),
        'utf8',
      )
      execSync(`git add -A && ${GIT_COMMIT} prod-binding`, { cwd: appDir, stdio: 'ignore' })

      const sbxPlanRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(sbxPlanRes.exitCode).toBe(EXIT_CODES.OK)
      const sbxPlanId = (JSON.parse(sbxPlanRes.stdout).data as { plan_id: string }).plan_id

      // Planning production afterwards MUST NOT overwrite sandbox build proof
      const prodPlanRes = await runCli(['project', 'deploy', 'plan', '--env', 'production', '--dir', appDir, '--json'])
      expect(prodPlanRes.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(join(appDir, '.aisaas', 'state', 'build-proof-sandbox.json'))).toBe(true)
      expect(existsSync(join(appDir, '.aisaas', 'state', 'build-proof-production.json'))).toBe(true)

      // Both next and --plan latest still see sandbox plan as ready
      const readyAfterProd = await next(['--dir', appDir])
      expect(readyAfterProd.facts.sandbox_plan_ready).toBe(true)
      expect(readyAfterProd.facts.sandbox_plan_id).toBe(sbxPlanId)
      const latestOk = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', 'latest', '--dry-run', '--dir', appDir, '--json'])
      expect(latestOk.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(latestOk.stdout).data.plan_id).toBe(sbxPlanId)

      // Adding a brand-new gitignored file inside dist/ MUST be detected as BUILD_PROOF_CHANGED by BOTH next and --plan latest
      writeFileSync(join(appDir, 'dist', 'assets', 'added-chunk.js'), 'console.log("new chunk")\n', 'utf8')
      const driftedNext = await next(['--dir', appDir])
      expect(recommendsPush(driftedNext)).toBe(false)
      expect(planGate(driftedNext)?.label).toContain('BUILD_PROOF_CHANGED')

      const latestAfterNewFile = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', 'latest', '--dry-run', '--dir', appDir, '--json'])
      expect(latestAfterNewFile.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(latestAfterNewFile.stdout).error.code).toBe('NO_VALID_DEPLOY_PLAN')
    }

    // 2. Plan with has_destructive_migrations=true or worker_bundled=false is blocked by next & --plan latest
    {
      const appDir = await scaffoldDeployable('p1-destr')
      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id
      const planPath = join(appDir, '.aisaas', 'state', 'plans', `${planId}.json`)
      const basePlan = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>

      // 2a. Destructive migration flag set on non-preview plan
      writeFileSync(planPath, JSON.stringify({ ...basePlan, has_destructive_migrations: true }), 'utf8')
      const destrNext = await next(['--dir', appDir])
      expect(recommendsPush(destrNext)).toBe(false)
      expect(planGate(destrNext)?.label).toContain('DESTRUCTIVE_MIGRATION_IN_PLAN')
      const destrLatest = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', 'latest', '--dry-run', '--dir', appDir, '--json'])
      expect(destrLatest.exitCode).toBe(EXIT_CODES.FORBIDDEN)

      // 2b. worker_bundled=false on non-preview plan
      writeFileSync(planPath, JSON.stringify({ ...basePlan, has_destructive_migrations: false, worker_bundled: false }), 'utf8')
      const unbundledNext = await next(['--dir', appDir])
      expect(recommendsPush(unbundledNext)).toBe(false)
      expect(planGate(unbundledNext)?.label).toContain('NO_WORKER_BUNDLE')
      const unbundledLatest = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', 'latest', '--dry-run', '--dir', appDir, '--json'])
      expect(unbundledLatest.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    }

    // 3. Adopted project (profile.yaml, no aisaas.config.ts) enforces PLAN_PROJECT_MISMATCH in next
    {
      const appDir = await scaffoldDeployable('p1-adopted')
      rmSync(join(appDir, 'aisaas.config.ts'), { force: true })
      mkdirSync(join(appDir, '.aisaas'), { recursive: true })
      writeFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'project_id: adopted-real-id\n', 'utf8')
      execSync(`git add -A && ${GIT_COMMIT} adopt-profile`, { cwd: appDir, stdio: 'ignore' })

      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id
      const planPath = join(appDir, '.aisaas', 'state', 'plans', `${planId}.json`)
      const planJson = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>
      planJson.project_id = 'wrong-adopted-id'
      writeFileSync(planPath, JSON.stringify(planJson), 'utf8')

      const adoptedNext = await next(['--dir', appDir])
      expect(recommendsPush(adoptedNext)).toBe(false)
      expect(planGate(adoptedNext)?.label).toContain('PLAN_PROJECT_MISMATCH')
    }
  }, 60_000)
})
