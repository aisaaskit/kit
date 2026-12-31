import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { formatPlanOrCreditGateError } from '../core/console-client.js'
import { createCliRuntime, runCli } from '../index.js'
import {
  probeWhoamiRemoteSession,
  verifyControlToken,
} from '../services/essentials/base/auth-helpers.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Security Audit Regressions: P1-2 (Solo auth optional), P1-3 (High-risk gates), P1-4 (Commercial gate & credits parity)', () => {
  it('[P1-2] marks project.list, project.link, and project.logs as auth: optional for free Solo local use', () => {
    const { registry } = createCliRuntime()
    for (const id of ['project.list', 'project.link', 'project.logs']) {
      expect(registry.getById(id)?.spec.auth, id).toBe('optional')
    }
  })

  it('[P1-3] upgrades console.cred.exec/delete, ops.lock.release, ops.cluster.remove, and console.workspace.invite to risk: high with confirmation gates', async () => {
    const { registry } = createCliRuntime()
    for (const id of [
      'console.cred.exec',
      'console.cred.delete',
      'ops.lock.release',
      'ops.cluster.remove',
      'console.workspace.invite',
    ]) {
      expect(registry.getById(id)?.spec.risk, `${id} risk`).toBe('high')
    }
    for (const id of [
      'console.cred.exec',
      'console.cred.delete',
      'ops.cluster.remove',
      'console.workspace.invite',
    ]) {
      expect(registry.getById(id)?.spec.confirmation, `${id} confirmation`).toBe('required')
    }

    const cwd = makeTempDir('aisaas-p1-3-gates-')
    const authFlags = ['--url', 'https://console.example.test', '--token', 'tok_test_123']
    const fetchSpy = vi.fn(async () => {
      throw new Error('should be blocked before remote fetch')
    })
    vi.stubGlobal('fetch', fetchSpy)

    const blockedInvocations: string[][] = [
      ['console', 'cred', 'exec', '--keys', 'demo_key', '--cmd', 'echo hi', ...authFlags, '--json'],
      ['console', 'cred', 'delete', '--key', 'demo_key', '--env', 'production', ...authFlags, '--json'],
      ['ops', 'lock', 'release', 'deploy:demo:production', '--force', '--env', 'production', ...authFlags, '--json'],
      ['ops', 'cluster', 'remove', '--id', 'w1', '--env', 'production', ...authFlags, '--json'],
      ['console', 'workspace', 'invite', '--email', 'dev@example.com', '--env', 'production', ...authFlags, '--json'],
    ]

    for (const argv of blockedInvocations) {
      const res = await runCli(argv, { cwd })
      expect(res.exitCode, argv.join(' ')).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(res.stdout).error?.code, argv.join(' ')).toBe('CONFIRMATION_REQUIRED')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('[P1-4] preserves generic INSUFFICIENT_CREDITS error code and routes auth-helpers 403 commercial gates through formatPlanOrCreditGateError', async () => {
    const genericErr = formatPlanOrCreditGateError({
      status: 402,
      body: { code: 'insufficient_credits', balance: 0, required_credits: 5 },
      consoleUrl: 'https://console.aisaaskit.app',
    })
    expect(genericErr?.code).toBe('INSUFFICIENT_CREDITS')
    expect(genericErr?.exitCode).toBe(EXIT_CODES.BUDGET_EXCEEDED)

    const patrolErr = formatPlanOrCreditGateError({
      status: 402,
      body: { code: 'insufficient_patrol_credits', balance: 0, required_credits: 5 },
      consoleUrl: 'https://console.aisaaskit.app',
    })
    expect(patrolErr?.code).toBe('INSUFFICIENT_PATROL_CREDITS')

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            code: 'plan_upgrade_required',
            current_plan: 'hobby',
            required_plan: 'pro_indie',
            message: 'Upgrade to Pro Indie to access Control Plane projects',
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        ),
      ),
    )

    const whoamiRes = await probeWhoamiRemoteSession(
      'https://console.aisaaskit.app',
      'tok_test',
      'production',
    )
    expect(whoamiRes.sessionStatus).toBe('forbidden')
    expect(whoamiRes.sessionError?.code).toBe('PLAN_UPGRADE_REQUIRED')

    await expect(
      verifyControlToken('https://console.aisaaskit.app', 'tok_test'),
    ).rejects.toMatchObject({
      code: 'PLAN_UPGRADE_REQUIRED',
      exitCode: EXIT_CODES.FORBIDDEN,
    })
  })
})
