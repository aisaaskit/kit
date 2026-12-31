import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { acquireProductionDeployCloudLock } from '../services/project/deploy/console.js'
import {
  signControlledHost2pcProductionContext,
  validateControlledHost2pcProductionContext,
  validateProductionApprovalToken,
} from '../services/project/deploy/shared.js'

describe('Host 2PC controlled production deployment context gate & cloud lock verification', () => {
  const keyDir = mkdtempSync(join(tmpdir(), 'aisaas-host-2pc-key-'))
  const hostKeyFilePath = join(keyDir, 'host-2pc.key')
  const signingSecret = 'test-host-2pc-signing-secret-9999'
  writeFileSync(hostKeyFilePath, `${signingSecret}\n`, { encoding: 'utf8', mode: 0o600 })

  afterAll(() => {
    rmSync(keyDir, { recursive: true, force: true })
  })

  const signed = signControlledHost2pcProductionContext(
    {
      autonomy: 'A3',
      projectId: 'anglecue',
      ticketId: 'TK-123456',
      leaseId: 'lease-abc123',
      lockKey: 'deploy:anglecue:production',
      fencingToken: 42,
    },
    signingSecret,
  )
  const validEnv: NodeJS.ProcessEnv = {
    AISAAS_HOST_2PC_CONTROLLED_DEPLOY: '1',
    AISAAS_HOST_2PC_AUTONOMY: 'A3',
    AISAAS_HOST_2PC_PROJECT_ID: 'anglecue',
    AISAAS_HOST_2PC_TICKET_ID: 'TK-123456',
    AISAAS_HOST_2PC_LEASE_ID: 'lease-abc123',
    AISAAS_DEPLOY_LOCK_KEY: 'deploy:anglecue:production',
    AISAAS_DEPLOY_LOCK_FENCING_TOKEN: '42',
    AISAAS_HOST_2PC_ISSUED_AT: signed.issuedAt,
    AISAAS_HOST_2PC_SIGNATURE: signed.signature,
  }

  it('authorizes ONLY A3 non-protected production sites with valid HMAC signature verified against the host key file (rejects A2, unsigned env, and self-signed process.env secrets)', () => {
    const resA3 = validateControlledHost2pcProductionContext(validEnv, {
      env: 'production',
      projectId: 'anglecue',
      hostKeyFilePath,
    })
    expect(resA3).toEqual({
      ok: true,
      autonomy: 'A3',
      projectId: 'anglecue',
      ticketId: 'TK-123456',
      leaseId: 'lease-abc123',
      lockKey: 'deploy:anglecue:production',
      fencingToken: 42,
    })

    // P0-3 regression: a child process supplying its OWN AISAAS_APPROVAL_SIGNING_SECRET and
    // self-signing the HMAC MUST BE REJECTED because verification only trusts the host key file.
    const attackerSecret = 'attacker-controlled-env-signing-secret-1234'
    const attackerSigned = signControlledHost2pcProductionContext(
      {
        autonomy: 'A3',
        projectId: 'anglecue',
        ticketId: 'TK-123456',
        leaseId: 'lease-abc123',
        lockKey: 'deploy:anglecue:production',
        fencingToken: 42,
      },
      attackerSecret,
    )
    const selfSignedRes = validateControlledHost2pcProductionContext(
      {
        ...validEnv,
        AISAAS_APPROVAL_SIGNING_SECRET: attackerSecret,
        AISAAS_HOST_2PC_ISSUED_AT: attackerSigned.issuedAt,
        AISAAS_HOST_2PC_SIGNATURE: attackerSigned.signature,
      },
      {
        env: 'production',
        projectId: 'anglecue',
        hostKeyFilePath,
      },
    )
    expect(selfSignedRes).toEqual({ ok: false, reason: 'invalid_host_2pc_signature' })

    // Missing host key file MUST fail closed even if caller passes AISAAS_APPROVAL_SIGNING_SECRET
    const missingKeyRes = validateControlledHost2pcProductionContext(
      {
        ...validEnv,
        AISAAS_APPROVAL_SIGNING_SECRET: attackerSecret,
        AISAAS_HOST_2PC_ISSUED_AT: attackerSigned.issuedAt,
        AISAAS_HOST_2PC_SIGNATURE: attackerSigned.signature,
      },
      {
        env: 'production',
        projectId: 'anglecue',
        hostKeyFilePath: join(keyDir, 'does-not-exist.key'),
      },
    )
    expect(missingKeyRes).toEqual({ ok: false, reason: 'missing_host_2pc_key_file' })

    // P0-3: A2 MUST be rejected for automatic production deployment
    const resA2 = validateControlledHost2pcProductionContext(
      { ...validEnv, AISAAS_HOST_2PC_AUTONOMY: 'A2' },
      { env: 'production', projectId: 'anglecue', hostKeyFilePath },
    )
    expect(resA2.ok).toBe(false)

    // P0-3: Unsigned / forged plain env vars MUST be rejected
    const unsignedEnv = { ...validEnv }
    delete unsignedEnv.AISAAS_HOST_2PC_SIGNATURE
    expect(
      validateControlledHost2pcProductionContext(unsignedEnv, {
        env: 'production',
        projectId: 'anglecue',
        hostKeyFilePath,
      }).ok,
    ).toBe(false)

    // P0-3: Tampered signature or expired timestamp MUST be rejected
    expect(
      validateControlledHost2pcProductionContext(
        { ...validEnv, AISAAS_HOST_2PC_SIGNATURE: '0'.repeat(64) },
        { env: 'production', projectId: 'anglecue', hostKeyFilePath },
      ).ok,
    ).toBe(false)
    expect(
      validateControlledHost2pcProductionContext(validEnv, {
        env: 'production',
        projectId: 'anglecue',
        hostKeyFilePath,
        nowMs: Number(signed.issuedAt) + 15 * 60 * 1000,
      }).ok,
    ).toBe(false)
  })

  it('strictly blocks protected projects (_console, _platform, _*), A1/A2/A4 levels, read_only mode, and mismatched locks', () => {
    // Protected projects
    for (const proj of ['_console', '_platform', '_internal']) {
      const res = validateControlledHost2pcProductionContext(
        {
          ...validEnv,
          AISAAS_HOST_2PC_PROJECT_ID: proj,
          AISAAS_DEPLOY_LOCK_KEY: `deploy:${proj}:production`,
        },
        { env: 'production', projectId: proj },
      )
      expect(res.ok).toBe(false)
    }

    // A1, A2, and A4 strictly rejected
    for (const level of ['A1', 'A2', 'A4', '']) {
      const res = validateControlledHost2pcProductionContext(
        { ...validEnv, AISAAS_HOST_2PC_AUTONOMY: level },
        { env: 'production', projectId: 'anglecue' },
      )
      expect(res.ok).toBe(false)
    }

    // Read-only execution mode rejected
    expect(
      validateControlledHost2pcProductionContext(
        { ...validEnv, AISAAS_EXECUTION_MODE: 'read_only' },
        { env: 'production', projectId: 'anglecue' },
      ).ok,
    ).toBe(false)

    // Project mismatch rejected
    expect(
      validateControlledHost2pcProductionContext(validEnv, {
        env: 'production',
        projectId: 'dtcshield',
      }).ok,
    ).toBe(false)

    // Missing or invalid fencing token rejected
    expect(
      validateControlledHost2pcProductionContext(
        { ...validEnv, AISAAS_DEPLOY_LOCK_FENCING_TOKEN: '0' },
        { env: 'production', projectId: 'anglecue' },
      ).ok,
    ).toBe(false)

    // Forged self-signed token prefix still strictly rejected by token validator
    expect(validateProductionApprovalToken('patrol-host-deploy:runner-01:TK-1')).toMatchObject({
      ok: false,
      reason: 'forged_prefix',
    })
  })

  it('rejects low-entropy forged approval tokens (all-same chars, sequential digits/letters, repeated motifs) while preserving valid tokens', () => {
    for (const forged of [
      'aaaaaaaa',
      'AAAAAAAAA',
      '11111111',
      'aaaa-aaaa',
      '12345678',
      '123456789',
      '1234567890',
      '87654321',
      '9876543210',
      'abcdefgh',
      'hgfedcba',
      'abababab',
      '12121212',
    ]) {
      expect(validateProductionApprovalToken(forged), `should reject ${forged}`).toMatchObject({
        ok: false,
        reason: 'low_entropy',
      })
    }

    for (const placeholder of ['password', 'password123', 'changeme', 'placeholder']) {
      expect(validateProductionApprovalToken(placeholder)).toMatchObject({
        ok: false,
        reason: 'placeholder',
      })
    }

    for (const valid of [
      'tok-prod-verify-001',
      'appr-test-123',
      'a4-approval-token-2026',
      'appr_super_secret_prod_b03_888',
    ]) {
      expect(validateProductionApprovalToken(valid)).toEqual({
        ok: true,
        token: valid,
      })
    }
  })

  it('verifies controlled Host 2PC lock against Console GET /v1/control/locks and throws FORGED_HOST_2PC_LOCK (exit 4) on forged/mismatched env vars', async () => {
    // 1. Unconfigured Console credentials -> remains cleanly testable offline
    const offlineRes = await acquireProductionDeployCloudLock({
      projectId: 'anglecue',
      env: 'production',
      planId: 'plan-production-0123456789',
      commitSha: 'abcdef1',
      dir: process.cwd(),
      flags: {},
      envVars: { ...validEnv },
      hostKeyFilePath,
    })
    expect(offlineRes.lock).toBeNull()
    expect(offlineRes.notice).toContain('deploy:anglecue:production')

    // 2. Configured Console credentials -> MUST verify live lease via GET /v1/control/locks
    let activeLocks: Array<Record<string, unknown>> = []
    const lockQueries: string[] = []
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/v1/control/locks') {
        lockQueries.push(url.search)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ locks: activeLocks }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      // 2a. Forged env vars with NO matching remote lock -> throws FORGED_HOST_2PC_LOCK (exit 4)
      await expect(
        acquireProductionDeployCloudLock({
          projectId: 'anglecue',
          env: 'production',
          planId: 'plan-production-0123456789',
          commitSha: 'abcdef1',
          dir: process.cwd(),
          flags: {
            url: baseUrl,
            token: 'tok-console-live',
            'allow-insecure-http': true,
          },
          envVars: { ...validEnv },
          hostKeyFilePath,
        }),
      ).rejects.toMatchObject({
        code: 'FORGED_HOST_2PC_LOCK',
        exitCode: EXIT_CODES.AWAITING_AUTH,
      })
      expect(lockQueries[0]).toContain('prefix=deploy%3Aanglecue%3Aproduction')
      expect(lockQueries[0]).toContain('project_id=anglecue')

      // 2b. Remote lock exists, but lease_id or fencing_token mismatches -> throws FORGED_HOST_2PC_LOCK
      activeLocks = [
        {
          lock_key: 'deploy:anglecue:production',
          lease_id: 'lease-different-999',
          fencing_token: 42,
          is_active: true,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
      ]
      await expect(
        acquireProductionDeployCloudLock({
          projectId: 'anglecue',
          env: 'production',
          planId: 'plan-production-0123456789',
          commitSha: 'abcdef1',
          dir: process.cwd(),
          flags: {
            url: baseUrl,
            token: 'tok-console-live',
            'allow-insecure-http': true,
          },
          envVars: { ...validEnv },
          hostKeyFilePath,
        }),
      ).rejects.toMatchObject({
        code: 'FORGED_HOST_2PC_LOCK',
        exitCode: EXIT_CODES.AWAITING_AUTH,
      })

      activeLocks = [
        {
          lock_key: 'deploy:anglecue:production',
          lease_id: 'lease-abc123',
          fencing_token: 41,
          is_active: true,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
      ]
      await expect(
        acquireProductionDeployCloudLock({
          projectId: 'anglecue',
          env: 'production',
          planId: 'plan-production-0123456789',
          commitSha: 'abcdef1',
          dir: process.cwd(),
          flags: {
            url: baseUrl,
            token: 'tok-console-live',
            'allow-insecure-http': true,
          },
          envVars: { ...validEnv },
          hostKeyFilePath,
        }),
      ).rejects.toMatchObject({
        code: 'FORGED_HOST_2PC_LOCK',
        exitCode: EXIT_CODES.AWAITING_AUTH,
      })

      // 2c. Exact match (lock_key, lease_id, fencing_token, active & unexpired) -> succeeds!
      activeLocks = [
        {
          lock_key: 'deploy:anglecue:production',
          lease_id: 'lease-abc123',
          fencing_token: 42,
          is_active: true,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
      ]
      const verified = await acquireProductionDeployCloudLock({
        projectId: 'anglecue',
        env: 'production',
        planId: 'plan-production-0123456789',
        commitSha: 'abcdef1',
        dir: process.cwd(),
        flags: {
          url: baseUrl,
          token: 'tok-console-live',
          'allow-insecure-http': true,
        },
        envVars: { ...validEnv },
        hostKeyFilePath,
      })
      expect(verified.lock).toBeNull()
      expect(verified.notice).toContain('Verified host-managed cloud deploy lock')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
