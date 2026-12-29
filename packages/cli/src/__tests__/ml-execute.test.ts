import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  A4_ML_HUMAN_ACTION,
  InMemoryCanaryMutex,
  ML_COMMAND_SPECS,
  execute,
  type CuratedDataset,
  type EvalCaseInput,
  type ProdTrace,
  type SitePrivacyPolicy,
} from '../services/ml/index.js'

interface NodeFs {
  existsSync(path: string): boolean
  mkdtempSync(prefix: string): string
  readFileSync(path: string, encoding: 'utf8'): string
  rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void
  writeFileSync(path: string, data: string, encoding: 'utf8'): void
}

interface NodePath {
  dirname(p: string): string
  join(...paths: string[]): string
  resolve(...paths: string[]): string
}

interface NodeOs {
  tmpdir(): string
}

interface NodeUrl {
  fileURLToPath(url: string): string
}

async function loadNodeUtils() {
  const fsMod = 'node:fs'
  const pathMod = 'node:path'
  const osMod = 'node:os'
  const urlMod = 'node:url'
  const [fs, path, os, url] = await Promise.all([
    import(fsMod) as Promise<NodeFs>,
    import(pathMod) as Promise<NodePath>,
    import(osMod) as Promise<NodeOs>,
    import(urlMod) as Promise<NodeUrl>,
  ])
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const specFixturePath = path.join(here, 'fixtures', 'dtc-compliance-spec.json')
  return { fs, path, os, specFixturePath }
}

const tempDirs: string[] = []

afterEach(async () => {
  const { fs } = await loadNodeUtils()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const { fs, path, os } = await loadNodeUtils()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('@aisaaskit/plugin-ml execute() command routing', () => {
  it('routes ml.dataset.export, ml.dataset.synth, ml.dataset.curate, and ml.dataset.audit end-to-end with files', async () => {
    const { fs, path, specFixturePath } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-dataset-')

    // 1. dataset.export
    const traces: ProdTrace[] = [
      {
        traceId: 't-1',
        siteId: 'site-dtc',
        occurredAt: '2026-06-01T00:00:00Z',
        tier: 'L2',
        prompt: 'Audit claim from user alice@example.com',
        inputText: 'Our serum cures eczema overnight.',
        surface: 'body_copy',
        outputText: 'Supports healthy-looking skin hydration.',
        labelClass: 'disease_claim',
        citations: ['21 U.S.C. 321(g)(1)(B)'],
        escalated: false,
        schemaOk: true,
        guardrailPassed: true,
        guardrailRejected: false,
        guardrailViolations: [],
        isKidsPage: false,
        isInternal: false,
        isQa: false,
        confidentialCustomer: false,
      },
      {
        traceId: 't-2',
        siteId: 'site-dtc',
        occurredAt: '2026-06-01T00:01:00Z',
        tier: 'L1',
        prompt: 'Audit claim on skincare page',
        inputText: 'Clinically proven to treat acne',
        surface: 'product_title',
        outputText: 'Formulated to help visibly soothe blemish-prone skin.',
        labelClass: 'disease_claim',
        citations: ['21 U.S.C. 321(g)(1)(B)'],
        confidence: 0.65,
        escalated: true,
        schemaOk: true,
        guardrailPassed: false,
        guardrailRejected: true,
        rejectedOutput: 'Cures acne in 24 hours!',
        chosenOutput: 'Helps visibly calm blemish-prone skin.',
        guardrailViolations: ['forbidden_term:cures'],
        isKidsPage: false,
        isInternal: false,
        isQa: false,
        confidentialCustomer: false,
      },
      {
        traceId: 't-kids',
        siteId: 'site-dtc',
        occurredAt: '2026-06-01T00:02:00Z',
        tier: 'L2',
        prompt: 'Kids lotion page',
        inputText: 'Safe for children',
        surface: 'body_copy',
        outputText: 'Gentle formula.',
        labelClass: 'kids',
        citations: ['21 U.S.C. 321(g)(1)(B)'],
        escalated: false,
        schemaOk: true,
        guardrailPassed: true,
        guardrailRejected: false,
        guardrailViolations: [],
        isKidsPage: true,
        isInternal: false,
        isQa: false,
        confidentialCustomer: false,
      },
    ]
    const policy: SitePrivacyPolicy = {
      siteId: 'site-dtc',
      privacyConsent: { trainingOptIn: true, consentVersion: 'v1' },
    }
    const tracesPath = path.join(workDir, 'traces.json')
    const policyPath = path.join(workDir, 'policy.json')
    const exportedPath = path.join(workDir, 'exported.json')
    fs.writeFileSync(tracesPath, JSON.stringify(traces), 'utf8')
    fs.writeFileSync(policyPath, JSON.stringify(policy), 'utf8')

    const exportEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.export', {
        cwd: workDir,
        flags: {
          from: 'prod-traces',
          traces: tracesPath,
          policy: policyPath,
          out: exportedPath,
        },
      }),
    )
    expect(exportEnv.ok).toBe(true)
    expect(exportEnv.command_id).toBe('ml.dataset.export')
    const exportData = exportEnv.data as {
      outputPath: string
      out_path: string
      kept: number
      exportedCount: number
      dpoPairs: number
      dpoPairCount: number
      totalPiiRedactions: number
      redactionCount: number
      droppedByReason: { kids_page_blocked: number }
      droppedCounts: { kids_page_blocked: number }
      datasetDigest: string
      records?: unknown
      dpoPairItems?: unknown
    }
    expect(exportData.outputPath).toBe(exportedPath)
    expect(exportData.out_path).toBe(exportedPath)
    expect(exportData.kept).toBe(2)
    expect(exportData.exportedCount).toBe(2)
    expect(exportData.dpoPairs).toBe(1)
    expect(exportData.dpoPairCount).toBe(1)
    expect(exportData.totalPiiRedactions).toBe(1)
    expect(exportData.redactionCount).toBe(1)
    expect(exportData.droppedByReason.kids_page_blocked).toBe(1)
    expect(exportData.droppedCounts.kids_page_blocked).toBe(1)
    expect(exportData.datasetDigest).toHaveLength(64)
    expect(exportData.records).toBeUndefined()
    expect(exportData.dpoPairItems).toBeUndefined()
    expect(fs.existsSync(exportedPath)).toBe(true)
    const writtenExport = JSON.parse(fs.readFileSync(exportedPath, 'utf8')) as {
      records: unknown[]
      dpoPairs: unknown[]
      datasetDigest: string
    }
    expect(writtenExport.records).toHaveLength(2)
    expect(writtenExport.dpoPairs).toHaveLength(1)
    expect(writtenExport.datasetDigest).toBe(exportData.datasetDigest)

    // 2. ml.dataset.synth (--out writes full file and returns concise summary without raw samples array)
    const synthOutPath = path.join(workDir, 'synth.json')
    const synthEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.synth', {
        cwd: workDir,
        flags: {
          generator: 'dtc-label-synth',
          count: 10,
          seed: 7,
          spec: specFixturePath,
          out: synthOutPath,
        },
      }),
    )
    expect(synthEnv.ok).toBe(true)
    expect(synthEnv.command_id).toBe('ml.dataset.synth')
    const synthData = synthEnv.data as {
      out_path: string
      count: number
      generated: number
      datasetDigest: string
      label_distribution: Record<string, number>
      sample_preview: Array<{ bbox_norm: [number, number, number, number]; labelClass: string }>
      samples?: unknown
    }
    expect(synthData.generated).toBe(10)
    expect(synthData.count).toBe(10)
    expect(synthData.out_path).toBe(synthOutPath)
    expect(synthData.samples).toBeUndefined()
    expect(synthData.sample_preview.length).toBe(3)
    expect(Object.keys(synthData.label_distribution).length).toBeGreaterThan(1)
    expect(synthData.datasetDigest).toHaveLength(64)
    expect(fs.existsSync(synthOutPath)).toBe(true)
    const writtenSynth = JSON.parse(fs.readFileSync(synthOutPath, 'utf8')) as {
      records: Array<{ bbox_norm: [number, number, number, number]; labelClass: string }>
    }
    expect(writtenSynth.records).toHaveLength(10)
    for (const s of writtenSynth.records) {
      const [x1, y1, x2, y2] = s.bbox_norm
      expect(x1).toBeGreaterThanOrEqual(0)
      expect(y1).toBeGreaterThanOrEqual(0)
      expect(x2).toBeLessThanOrEqual(1000)
      expect(y2).toBeLessThanOrEqual(1000)
      expect(x1).toBeLessThanOrEqual(x2)
      expect(y1).toBeLessThanOrEqual(y2)
    }

    // 3. ml.dataset.curate (--out writes full splits to file and returns concise summary without raw curated arrays)
    const curatedPath = path.join(workDir, 'curated.json')
    const curateEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.curate', {
        cwd: workDir,
        flags: {
          input: synthOutPath,
          spec: specFixturePath,
          out: curatedPath,
        },
      }),
    )
    expect(curateEnv.ok).toBe(true)
    expect(curateEnv.command_id).toBe('ml.dataset.curate')
    const curateData = curateEnv.data as {
      out_path: string
      count: number
      trainCount: number
      valCount: number
      goldenCount: number
      leakageCheckPassed: boolean
      label_distribution: Record<string, number>
      sample_preview: unknown[]
      curated?: unknown
    }
    expect(curateData.out_path).toBe(curatedPath)
    expect(curateData.count).toBe(10)
    expect(curateData.curated).toBeUndefined()
    expect(curateData.sample_preview.length).toBeGreaterThan(0)
    expect(Object.keys(curateData.label_distribution).length).toBeGreaterThan(1)
    expect(curateData.trainCount + curateData.valCount + curateData.goldenCount).toBe(10)
    expect(curateData.leakageCheckPassed).toBe(true)
    expect(fs.existsSync(curatedPath)).toBe(true)

    // 4. ml.dataset.audit (clean pass)
    const auditPass = CliEnvelopeSchema.parse(
      await execute('ml.dataset.audit', {
        cwd: workDir,
        flags: { dataset: curatedPath, spec: specFixturePath },
      }),
    )
    expect(auditPass.ok).toBe(true)
    expect(auditPass.command_id).toBe('ml.dataset.audit')
    expect(auditPass.verdict).toBe('passed')
    expect((auditPass.data as { passed: boolean }).passed).toBe(true)

    // 4b. ml.dataset.audit (fails with GATE_FAILED when leakage is injected)
    const tainted = JSON.parse(fs.readFileSync(curatedPath, 'utf8')) as CuratedDataset
    tainted.train.push(tainted.frozen_golden[0])
    const taintedPath = path.join(workDir, 'tainted.json')
    fs.writeFileSync(taintedPath, JSON.stringify(tainted), 'utf8')

    const auditFail = CliEnvelopeSchema.parse(
      await execute('ml.dataset.audit', {
        cwd: workDir,
        flags: { dataset: taintedPath, spec: specFixturePath },
      }),
    )
    expect(auditFail.ok).toBe(false)
    expect(auditFail.verdict).toBe('failed')
    expect(auditFail.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)
    expect((auditFail.data as { leakageViolations: number }).leakageViolations).toBeGreaterThan(0)
  })

  it('routes ml.model.sync-spec to generate TS + Python bundles and verify cross-language parity', async () => {
    const { fs, path, specFixturePath } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-sync-')

    const syncEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.sync-spec', {
        cwd: workDir,
        flags: {
          spec: specFixturePath,
          'out-dir': 'generated-rules',
          'verify-parity': true,
        },
      }),
    )
    expect(syncEnv.ok).toBe(true)
    expect(syncEnv.command_id).toBe('ml.model.sync-spec')
    const data = syncEnv.data as {
      specDigest: string
      tsPath: string
      pyPath: string
      parityPassed: boolean
    }
    expect(data.specDigest).toHaveLength(64)
    expect(data.parityPassed).toBe(true)
    expect(fs.existsSync(data.tsPath)).toBe(true)
    expect(fs.existsSync(data.pyPath)).toBe(true)
    expect(data.tsPath).toBe(path.join(workDir, 'generated-rules', 'rules.ts'))
    expect(data.pyPath).toBe(path.join(workDir, 'generated-rules', 'rules.py'))
  })

  it('routes ml.model.train, ml.model.eval, ml.model.quantize, ml.model.deploy, and ml.model.route', async () => {
    const { fs, path, specFixturePath } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-model-')

    // 1. ml.model.train: within budget -> accepted; over budget -> A4 blocked; over budget + approval -> accepted
    const trainCfgPath = path.join(workDir, 'sft.json')
    fs.writeFileSync(
      trainCfgPath,
      JSON.stringify({
        app: 'proj-dtc',
        env: 'sandbox',
        datasetDigest: 'digest-abc',
        estimatedGpuHours: 4,
        gpuHourlyRateUsd: 2.5,
        budgetCapUsd: 20,
      }),
      'utf8',
    )

    const trainOk = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        flags: { stage: 'sft', base: 'qwen3.5-4b', config: trainCfgPath },
      }),
    )
    expect(trainOk.ok).toBe(true)
    expect(trainOk.command_id).toBe('ml.model.train')
    expect((trainOk.data as { estimatedCostUsd: number }).estimatedCostUsd).toBe(10)

    const trainBlocked = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        flags: {
          stage: 'sft',
          base: 'qwen3.5-4b',
          config: trainCfgPath,
          'budget-cap-usd': 5,
        },
      }),
    )
    expect(trainBlocked.ok).toBe(false)
    expect(trainBlocked.status).toBe('blocked')
    expect(trainBlocked.error?.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(trainBlocked.error?.code).toBe(A4_ML_HUMAN_ACTION)

    // 2. model.eval: accurate prediction passes, hallucinated citation fails gate
    const predsPass: EvalCaseInput[] = [
      {
        caseId: 'c-1',
        completion: JSON.stringify({
          is_compliant: false,
          violations: [
            {
              category: 'disease_claim',
              citation_code: '21 U.S.C. 321(g)(1)(B)',
              safe_rewrite: 'Helps visibly soothe dry skin.',
              bbox_norm: [100, 100, 400, 300],
            },
          ],
        }),
        groundTruth: {
          is_compliant: false,
          violations: [
            {
              category: 'disease_claim',
              citation_code: '21 U.S.C. 321(g)(1)(B)',
              bbox_norm: [100, 100, 400, 300],
            },
          ],
        },
        latencyMs: 120,
        costUsd: 0.001,
      },
    ]
    const predsPath = path.join(workDir, 'preds.json')
    fs.writeFileSync(predsPath, JSON.stringify(predsPass), 'utf8')

    const evalPass = CliEnvelopeSchema.parse(
      await execute('ml.model.eval', {
        cwd: workDir,
        flags: {
          candidate: 'ckpt-042',
          suite: 'golden',
          spec: specFixturePath,
          predictions: predsPath,
        },
      }),
    )
    expect(evalPass.ok).toBe(true)
    expect(evalPass.command_id).toBe('ml.model.eval')
    expect(evalPass.verdict).toBe('passed')
    expect((evalPass.data as { meanScore: number }).meanScore).toBe(1)

    const predsBad: EvalCaseInput[] = [
      {
        ...predsPass[0],
        completion: JSON.stringify({
          is_compliant: false,
          violations: [
            {
              category: 'disease_claim',
              citation_code: 'FAKE-CITATION-999',
              safe_rewrite: 'Cures eczema completely.',
            },
          ],
        }),
      },
    ]
    const predsBadPath = path.join(workDir, 'preds-bad.json')
    fs.writeFileSync(predsBadPath, JSON.stringify(predsBad), 'utf8')

    const evalFail = CliEnvelopeSchema.parse(
      await execute('ml.model.eval', {
        cwd: workDir,
        flags: {
          candidate: 'ckpt-bad',
          suite: 'golden',
          spec: specFixturePath,
          predictions: predsBadPath,
        },
      }),
    )
    expect(evalFail.ok).toBe(false)
    expect(evalFail.verdict).toBe('failed')
    expect(evalFail.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)

    // 3. ml.model.quantize (non-dry-run requires explicit eval-verdict/eval-report; dryRun allows planning)
    const quantMissingVerdict = CliEnvelopeSchema.parse(
      await execute('ml.model.quantize', {
        cwd: workDir,
        flags: { candidate: 'ckpt-042', format: 'fp8', 'target-runtime': 'modal-vllm' },
      }),
    )
    expect(quantMissingVerdict.ok).toBe(false)
    expect(quantMissingVerdict.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)

    const quantDryRun = CliEnvelopeSchema.parse(
      await execute('ml.model.quantize', {
        cwd: workDir,
        dryRun: true,
        flags: { candidate: 'ckpt-042', format: 'fp8', 'target-runtime': 'modal-vllm' },
      }),
    )
    expect(quantDryRun.ok).toBe(true)

    const quantOk = CliEnvelopeSchema.parse(
      await execute('ml.model.quantize', {
        cwd: workDir,
        flags: {
          candidate: 'ckpt-042',
          format: 'fp8',
          'target-runtime': 'modal-vllm',
          'eval-verdict': 'passed',
        },
      }),
    )
    expect(quantOk.ok).toBe(true)
    expect(quantOk.command_id).toBe('ml.model.quantize')
    expect((quantOk.data as { artifactTag: string }).artifactTag).toBe('ckpt-042-fp8')

    const quantBlocked = CliEnvelopeSchema.parse(
      await execute('ml.model.quantize', {
        cwd: workDir,
        flags: { candidate: 'ckpt-bad', format: 'fp8', 'eval-verdict': 'failed' },
      }),
    )
    expect(quantBlocked.ok).toBe(false)
    expect(quantBlocked.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)

    // 4. ml.model.deploy with shared canary mutex contention (and golden eval gate + 50% cap)
    const mutex = new InMemoryCanaryMutex()
    const deployMissingVerdict = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        cwd: workDir,
        mutex,
        flags: {
          candidate: 'ckpt-042-fp8',
          target: 'modal-vllm',
          canary: 10,
          env: 'production',
          project: 'proj-dtc',
        },
      }),
    )
    expect(deployMissingVerdict.ok).toBe(false)
    expect(deployMissingVerdict.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)

    const deployOverCap = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        cwd: workDir,
        mutex,
        flags: {
          candidate: 'ckpt-042-fp8',
          target: 'modal-vllm',
          canary: 60,
          env: 'production',
          project: 'proj-dtc',
          'eval-verdict': 'passed',
        },
      }),
    )
    expect(deployOverCap.ok).toBe(false)
    expect(deployOverCap.error?.exit_code).toBe(EXIT_CODES.INVALID_ARGS)

    const deploy1 = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        cwd: workDir,
        mutex,
        flags: {
          candidate: 'ckpt-042-fp8',
          target: 'modal-vllm',
          canary: 10,
          env: 'production',
          app: 'proj-dtc',
          'eval-verdict': 'passed',
        },
      }),
    )
    expect(deploy1.ok).toBe(true)
    expect(deploy1.command_id).toBe('ml.model.deploy')
    const leaseId = (deploy1.data as { lockLeaseId: string }).lockLeaseId
    expect(leaseId).toBeTruthy()

    const deployConflict = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        cwd: workDir,
        mutex,
        flags: {
          candidate: 'ckpt-043-fp8',
          target: 'modal-vllm',
          canary: 10,
          env: 'production',
          app: 'proj-dtc',
          'eval-verdict': 'passed',
        },
      }),
    )
    expect(deployConflict.ok).toBe(false)
    expect(deployConflict.error?.exit_code).toBe(EXIT_CODES.CONTRACT_CONFLICT)

    // 5. ml.model.route: status (with 4-tier simulation), promote (blocked then approved), rollback
    const reqsPath = path.join(workDir, 'route-reqs.json')
    fs.writeFileSync(
      reqsPath,
      JSON.stringify([
        {
          operationId: 'op-1',
          actorKey: 'user-1',
          feature: 'claim_audit',
          prompt: 'Audit claim',
          text: 'Our supplement cures cancer overnight.',
          surface: 'above_the_fold',
          allowL0ShortCircuit: true,
        },
      ]),
      'utf8',
    )
    const routeStatus = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        cwd: workDir,
        mutex,
        flags: {
          action: 'status',
          env: 'production',
          app: 'proj-dtc',
          spec: specFixturePath,
          requests: reqsPath,
        },
      }),
    )
    expect(routeStatus.ok).toBe(true)
    expect(routeStatus.command_id).toBe('ml.model.route')
    const statusData = routeStatus.data as {
      trafficPct: number
      simulation: { stats: { totalRequests: number; tierCounts: { L0: number } } }
    }
    expect(statusData.trafficPct).toBe(10)
    expect(statusData.simulation.stats.totalRequests).toBe(1)
    expect(statusData.simulation.stats.tierCounts.L0).toBe(1)

    const promoteBlocked = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        cwd: workDir,
        mutex,
        flags: {
          action: 'promote',
          env: 'production',
          app: 'proj-dtc',
          candidate: 'ckpt-042-fp8',
          'eval-verdict': 'passed',
        },
      }),
    )
    expect(promoteBlocked.ok).toBe(false)
    expect(promoteBlocked.error?.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)

    const approvalPath = path.join(workDir, 'approval.json')
    fs.writeFileSync(
      approvalPath,
      JSON.stringify({
        approvedBy: 'ops-lead',
        approvalToken: 'a4-token-9876543210',
        approvedAt: '2026-06-01T12:00:00Z',
        action: A4_ML_HUMAN_ACTION,
      }),
      'utf8',
    )
    const promoteOk = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        cwd: workDir,
        mutex,
        flags: {
          action: 'promote',
          env: 'production',
          app: 'proj-dtc',
          candidate: 'ckpt-042-fp8',
          'eval-verdict': 'passed',
          'human-approval': approvalPath,
          'active-canary-lease-id': leaseId,
        },
      }),
    )
    expect(promoteOk.ok).toBe(true)
    expect((promoteOk.data as { trafficPct: number; releasedCanaryMutex: boolean }).trafficPct).toBe(
      100,
    )
    expect(
      (promoteOk.data as { trafficPct: number; releasedCanaryMutex: boolean }).releasedCanaryMutex,
    ).toBe(true)

    const rollbackOk = CliEnvelopeSchema.parse(
      await execute('ml.model.route', {
        cwd: workDir,
        mutex,
        flags: {
          action: 'rollback',
          env: 'production',
          app: 'proj-dtc',
          'baseline-model-id': 'baseline-v1',
        },
      }),
    )
    expect(rollbackOk.ok).toBe(true)
    expect((rollbackOk.data as { activeCandidate: string }).activeCandidate).toBe('baseline-v1')
  })

  it('returns clear INVALID_ARGS errors when required inputs are missing or command is unknown', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['ml.dataset.export', {}],
      ['ml.dataset.synth', { generator: 'g', count: 0 }],
      ['ml.dataset.curate', {}],
      ['ml.dataset.audit', {}],
      ['ml.model.sync-spec', {}],
      ['ml.model.train', { stage: 'invalid', base: 'qwen', config: 'c.json' }],
      ['ml.model.eval', { candidate: 'c1', suite: 'golden' }],
      ['ml.model.quantize', { candidate: 'c1', format: 'bad' }],
      ['ml.model.deploy', { candidate: 'c1', target: 'modal-vllm' }],
      ['ml.model.route', { action: 'promote', env: 'production' }],
      ['ml.model.nonexistent', {}],
    ]

    for (const [cmdId, flags] of cases) {
      const env = CliEnvelopeSchema.parse(await execute(cmdId, { flags }))
      expect(env.ok).toBe(false)
      expect(env.command_id).toBe(cmdId)
      expect(env.error?.exit_code).toBe(EXIT_CODES.INVALID_ARGS)
      expect(env.error?.reason.length).toBeGreaterThan(5)
    }
  })

  it('preserves semantic rule label/category/id instead of collapsing labelClass to "regex" and supports JSONL --out -> curate', async () => {
    const { fs, path } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-semantic-label-')
    const specYamlPath = path.join(workDir, 'security-rules.yaml')
    fs.writeFileSync(
      specYamlPath,
      [
        'spec_version: "1.0.0"',
        'domain: "api-security"',
        'surfaces:',
        '  - text',
        '  - payload',
        'valid_citations:',
        '  SEC-001: "Hardcoded secret leak"',
        '  SEC-002: "SQL injection pattern"',
        'forbidden_terms:',
        '  - "DROP TABLE"',
        'rules:',
        '  - id: "HARDCODED_SECRET"',
        '    engine: "regex"',
        '    label: "secret_leak"',
        '    severity: "critical"',
        '    pattern: "api_key\\\\s*="',
        '    citation_code: "SEC-001"',
        '    reason: "Secret found in payload"',
        '    safe_rewrite: "Use environment secrets"',
        '  - id: "SQL_INJECTION"',
        '    engine: "regex"',
        '    category: "sqli"',
        '    severity: "high"',
        '    pattern: "DROP\\\\s+TABLE"',
        '    citation_code: "SEC-002"',
        '    reason: "Destructive SQL statement"',
        '    safe_rewrite: "Use parameterized queries"',
        '  - id: "DEBUG_DUMP"',
        '    engine: "regex"',
        '    severity: "medium"',
        '    pattern: "stack_trace"',
        '    citation_code: "SEC-001"',
        '    reason: "Debug trace exposed"',
        '    safe_rewrite: "Strip debug stack traces"',
        '',
      ].join('\n'),
      'utf8',
    )

    // 1. ml.dataset.synth to JSONL preserves label / category / id (NEVER "regex"!)
    const jsonlOut = path.join(workDir, 'synth.jsonl')
    const synthEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.synth', {
        cwd: workDir,
        flags: { generator: 'sec-synth', count: 6, seed: 11, spec: specYamlPath, out: jsonlOut },
      }),
    )
    expect(synthEnv.ok).toBe(true)
    const synthData = synthEnv.data as {
      out_path: string
      count: number
      label_distribution: Record<string, number>
      sample_preview: Array<{ labelClass: string }>
      samples?: unknown
    }
    expect(synthData.samples).toBeUndefined()
    expect(synthData.out_path).toBe(jsonlOut)
    expect(synthData.count).toBe(6)
    expect(synthData.label_distribution).toEqual({
      secret_leak: 2,
      sqli: 2,
      DEBUG_DUMP: 2,
    })
    expect(synthData.label_distribution.regex).toBeUndefined()

    // 2. ml.dataset.curate reads JSONL cleanly and writes concise summary when --out is set
    const curatedOut = path.join(workDir, 'curated.json')
    const curateEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.curate', {
        cwd: workDir,
        flags: { input: jsonlOut, spec: specYamlPath, out: curatedOut },
      }),
    )
    expect(curateEnv.ok).toBe(true)
    const curateData = curateEnv.data as {
      out_path: string
      count: number
      label_distribution: Record<string, number>
      curated?: unknown
    }
    expect(curateData.curated).toBeUndefined()
    expect(curateData.out_path).toBe(curatedOut)
    expect(curateData.count).toBe(6)
    expect(curateData.label_distribution.regex).toBeUndefined()

    // 3. ml.model.sync-spec on non-ecommerce YAML emits zero shopify_tag / collection_url and passes TS<->Python parity
    const syncEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.sync-spec', {
        cwd: workDir,
        flags: { spec: specYamlPath, 'out-dir': 'gen', 'verify-parity': true },
      }),
    )
    expect(syncEnv.ok).toBe(true)
    const syncData = syncEnv.data as { tsPath: string; pyPath: string; parityPassed: boolean }
    expect(syncData.parityPassed).toBe(true)
    const tsCode = fs.readFileSync(syncData.tsPath, 'utf8')
    const pyCode = fs.readFileSync(syncData.pyPath, 'utf8')
    expect(tsCode).not.toContain('shopify_tag')
    expect(tsCode).not.toContain('collection_url')
    expect(pyCode).not.toContain('shopify_tag')
    expect(pyCode).not.toContain('collection_url')
  })

  it('documents required flags in ML_COMMAND_SPECS and returns readable INVALID_ARGS instead of opaque Zod crashes', async () => {
    const { fs, path, specFixturePath } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-validation-')

    // Verify ML_COMMAND_SPECS documents required flags on canonical ml.* IDs
    const allCmds = ML_COMMAND_SPECS as unknown as Array<{
      id: string
      inputSchema: { required?: string[]; properties?: Record<string, unknown> }
    }>
    const evalCmd = allCmds.find((c) => c.id === 'ml.model.eval')!
    expect(evalCmd.inputSchema.required).toContain('spec')
    expect(evalCmd.inputSchema.required).toContain('predictions')
    expect(evalCmd.inputSchema.properties?.spec).toBeDefined()

    const trainCmd = allCmds.find((c) => c.id === 'ml.model.train')!
    expect(trainCmd.inputSchema.properties?.['estimated-gpu-hours']).toBeDefined()
    expect(trainCmd.inputSchema.properties?.['gpu-hourly-rate-usd']).toBeDefined()
    expect(trainCmd.inputSchema.properties?.['budget-cap-usd']).toBeDefined()

    const exportCmd = allCmds.find((c) => c.id === 'ml.dataset.export')!
    expect(exportCmd.inputSchema.required).toContain('traces')

    // Malformed predictions entry (missing groundTruth) -> readable INVALID_ARGS (exit 2), NOT opaque root-path Zod crash
    const badPredsPath = path.join(workDir, 'bad-preds.json')
    fs.writeFileSync(
      badPredsPath,
      JSON.stringify([{ caseId: 'c-1', completion: '{}', latencyMs: 50, costUsd: 0.001 }]),
      'utf8',
    )
    const evalBadEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.eval', {
        cwd: workDir,
        flags: {
          candidate: 'ckpt-1',
          suite: 'golden',
          spec: specFixturePath,
          predictions: badPredsPath,
        },
      }),
    )
    expect(evalBadEnv.ok).toBe(false)
    expect(evalBadEnv.command_id).toBe('ml.model.eval')
    expect(evalBadEnv.error?.code).toBe('INVALID_ARGS')
    expect(evalBadEnv.error?.exit_code).toBe(EXIT_CODES.INVALID_ARGS)
    expect(evalBadEnv.error?.reason).toContain('predictions[0].groundTruth')

    // Malformed trace entry -> readable INVALID_ARGS (exit 2)
    const badTracesPath = path.join(workDir, 'bad-traces.json')
    fs.writeFileSync(badTracesPath, JSON.stringify([{ traceId: 't-1' }]), 'utf8')
    const exportBadEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.export', {
        cwd: workDir,
        flags: {
          from: 'prod-traces',
          traces: badTracesPath,
          app: 'site-1',
          'training-opt-in': true,
        },
      }),
    )
    expect(exportBadEnv.ok).toBe(false)
    expect(exportBadEnv.command_id).toBe('ml.dataset.export')
    expect(exportBadEnv.error?.code).toBe('INVALID_ARGS')
    expect(exportBadEnv.error?.exit_code).toBe(EXIT_CODES.INVALID_ARGS)
    expect(exportBadEnv.error?.reason).toContain('traces[0]')
  })

  it('filters --since in dataset.export, blocks outside-workspace synth scripts, forwards --ticket-id, and uses ctx.fetchFn in reportEvalToDashboard', async () => {
    const { fs, path, specFixturePath } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-sec-')
    const outsideDir = await makeTempDir('ml-exec-outside-')

    // 1. --since filters out older traces
    const nowIso = new Date().toISOString()
    const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString()
    const tracesPath = path.join(workDir, 'traces-since.json')
    fs.writeFileSync(
      tracesPath,
      JSON.stringify([
        {
          traceId: 't-old',
          siteId: 'proj-since',
          occurredAt: oldIso,
          tier: 'L2',
          prompt: 'Old claim',
          inputText: 'Old text',
          surface: 'body_copy',
          outputText: 'Old output',
          labelClass: 'disease_claim',
          citations: ['21 U.S.C. 321(g)(1)(B)'],
        },
        {
          traceId: 't-new',
          siteId: 'proj-since',
          occurredAt: nowIso,
          tier: 'L2',
          prompt: 'Recent claim',
          inputText: 'Recent text',
          surface: 'body_copy',
          outputText: 'Recent output',
          labelClass: 'disease_claim',
          citations: ['21 U.S.C. 321(g)(1)(B)'],
        },
      ]),
      'utf8',
    )
    const sinceEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.export', {
        cwd: workDir,
        flags: {
          from: 'prod-traces',
          traces: tracesPath,
          project: 'proj-since',
          'training-opt-in': true,
          since: '30d',
        },
      }),
    )
    expect(sinceEnv.ok).toBe(true)
    expect((sinceEnv.data as { kept: number }).kept).toBe(1)

    // 2. Workspace containment blocks generator scripts outside cwd
    const outsideScript = path.join(outsideDir, 'evil.mjs')
    fs.writeFileSync(outsideScript, 'console.log("[]")\n', 'utf8')
    const escapeEnv = CliEnvelopeSchema.parse(
      await execute('ml.dataset.synth', {
        cwd: workDir,
        flags: { generator: outsideScript, count: 1 },
      }),
    )
    expect(escapeEnv.ok).toBe(false)
    expect(escapeEnv.error?.exit_code).toBe(EXIT_CODES.INVALID_ARGS)

    // 3. --ticket-id is forwarded in ml.model.train
    const trainCfg = path.join(workDir, 'train-tk.json')
    fs.writeFileSync(
      trainCfg,
      JSON.stringify({ estimatedGpuHours: 1, gpuHourlyRateUsd: 2, budgetCapUsd: 10 }),
      'utf8',
    )
    const trainTkEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        flags: {
          stage: 'sft',
          base: 'qwen3.5-4b',
          config: trainCfg,
          project: 'proj-since',
          'ticket-id': 'TK-777',
        },
      }),
    )
    expect(trainTkEnv.ok).toBe(true)
    expect((trainTkEnv.data as { ticketId?: string }).ticketId).toBe('TK-777')

    // 4. reportEvalToDashboard uses ctx.fetchFn + --project
    const predsPath = path.join(workDir, 'preds-rep.json')
    fs.writeFileSync(
      predsPath,
      JSON.stringify([
        {
          caseId: 'c-1',
          completion: JSON.stringify({ is_compliant: true, violations: [] }),
          groundTruth: { is_compliant: true, violations: [] },
          latencyMs: 100,
          costUsd: 0.001,
        },
      ]),
      'utf8',
    )
    const calledUrls: string[] = []
    const evalRepEnv = CliEnvelopeSchema.parse(
      await execute('ml.model.eval', {
        cwd: workDir,
        fetchFn: (async (url: string | URL | Request) => {
          calledUrls.push(String(url))
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as typeof fetch,
        flags: {
          candidate: 'ckpt-99',
          suite: 'golden',
          spec: specFixturePath,
          predictions: predsPath,
          report: true,
          project: 'proj-since',
          url: 'https://dash.example',
          token: 'tok-123',
        },
      }),
    )
    expect(evalRepEnv.ok).toBe(true)
    expect(calledUrls).toHaveLength(2)
    expect(calledUrls[0]).toBe('https://dash.example/v1/control/evaluations')
    expect(calledUrls[1]).toBe('https://dash.example/v1/projects/proj-since/environments/production/ml-snapshot')
  })

  it('supports --in alias on ml.dataset.curate, concise --out vs full stdout on ml.dataset.export, raw exported.json auditing, and --dir across all ml.* commands', async () => {
    const { fs, path, specFixturePath } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-ergonomics-')
    const otherCwd = await makeTempDir('ml-exec-other-cwd-')

    // 1. ML_COMMAND_SPECS contract checks: --dir on all 11 commands, --in on curate without required "input", valid examples
    const allCmds = ML_COMMAND_SPECS as unknown as Array<{
      id: string
      inputSchema: {
        required?: string[]
        properties?: Record<string, { type?: string; description?: string }>
      }
      examples?: string[]
    }>
    expect(allCmds).toHaveLength(15)
    for (const cmd of allCmds) {
      expect(cmd.inputSchema.properties?.dir, `${cmd.id} missing --dir`).toEqual({
        type: 'string',
        description: 'Working project directory',
      })
    }

    const curateSpec = allCmds.find((c) => c.id === 'ml.dataset.curate')!
    expect(curateSpec.inputSchema.properties?.in).toBeDefined()
    expect(curateSpec.inputSchema.required).toEqual(['spec'])
    expect(curateSpec.examples?.every((ex) => ex.includes('--spec') && (ex.includes('--input') || ex.includes('--in')))).toBe(true)

    const auditSpec = allCmds.find((c) => c.id === 'ml.dataset.audit')!
    expect(auditSpec.examples?.every((ex) => ex.includes('--dataset') && ex.includes('--spec'))).toBe(true)

    // 2. ml.dataset.export: without --out returns full records & dpoPairItems; with --out returns concise summary only
    const traces: ProdTrace[] = [
      {
        traceId: 't-erg-1',
        siteId: 'site-erg',
        occurredAt: '2026-06-01T00:00:00Z',
        tier: 'L2',
        prompt: 'Audit skincare claim for user@brand.com',
        inputText: 'Our cream cures psoriasis.',
        surface: 'body_copy',
        outputText: 'Formulated to visibly soothe dry skin.',
        labelClass: 'disease_claim',
        citations: ['21 U.S.C. 321(g)(1)(B)'],
        escalated: false,
        schemaOk: true,
        guardrailPassed: true,
        guardrailRejected: false,
        guardrailViolations: [],
        isKidsPage: false,
        isInternal: false,
        isQa: false,
        confidentialCustomer: false,
      },
      {
        traceId: 't-erg-2',
        siteId: 'site-erg',
        occurredAt: '2026-06-01T00:01:00Z',
        tier: 'L1',
        prompt: 'Audit headline claim',
        inputText: 'Treats eczema overnight',
        surface: 'product_title',
        outputText: 'Supports healthy-looking skin barrier.',
        labelClass: 'disease_claim',
        citations: ['21 U.S.C. 321(g)(1)(B)'],
        confidence: 0.6,
        escalated: true,
        schemaOk: true,
        guardrailPassed: false,
        guardrailRejected: true,
        rejectedOutput: 'Guaranteed to cure eczema fast',
        chosenOutput: 'Helps visibly calm dry, sensitive skin.',
        guardrailViolations: ['forbidden_term:cure'],
        isKidsPage: false,
        isInternal: false,
        isQa: false,
        confidentialCustomer: false,
      },
    ]
    const tracesPath = path.join(workDir, 'traces.json')
    const exportedPath = path.join(workDir, 'exported.json')
    fs.writeFileSync(tracesPath, JSON.stringify(traces), 'utf8')

    const exportInline = CliEnvelopeSchema.parse(
      await execute('ml.dataset.export', {
        cwd: workDir,
        flags: {
          from: 'prod-traces',
          traces: 'traces.json',
          app: 'site-erg',
          'training-opt-in': true,
        },
      }),
    )
    expect(exportInline.ok).toBe(true)
    const inlineData = exportInline.data as {
      outputPath: string | null
      exportedCount: number
      dpoPairCount: number
      records: unknown[]
      dpoPairItems: unknown[]
    }
    expect(inlineData.outputPath).toBeNull()
    expect(inlineData.exportedCount).toBe(2)
    expect(inlineData.dpoPairCount).toBe(1)
    expect(inlineData.records).toHaveLength(2)
    expect(inlineData.dpoPairItems).toHaveLength(1)

    const exportToFile = CliEnvelopeSchema.parse(
      await execute('ml.dataset.export', {
        cwd: otherCwd,
        flags: {
          dir: workDir,
          from: 'prod-traces',
          traces: 'traces.json',
          app: 'site-erg',
          'training-opt-in': true,
          out: 'exported.json',
        },
      }),
    )
    expect(exportToFile.ok).toBe(true)
    const fileSummary = exportToFile.data as {
      outputPath: string
      exportedCount: number
      dpoPairCount: number
      droppedCounts: Record<string, number>
      redactionCount: number
      datasetDigest: string
      records?: unknown
      dpoPairItems?: unknown
    }
    expect(fileSummary.outputPath).toBe(exportedPath)
    expect(fileSummary.exportedCount).toBe(2)
    expect(fileSummary.dpoPairCount).toBe(1)
    expect(fileSummary.redactionCount).toBe(1)
    expect(fileSummary.droppedCounts.kids_page_blocked).toBe(0)
    expect(fileSummary.datasetDigest).toHaveLength(64)
    expect(fileSummary.records).toBeUndefined()
    expect(fileSummary.dpoPairItems).toBeUndefined()
    expect(fs.existsSync(exportedPath)).toBe(true)

    // 3. ml.dataset.curate accepts --in alias (symmetric with --out) and enforces --input/--in with exit 2
    const curatedPath = path.join(workDir, 'curated-via-in.json')
    const curateViaIn = CliEnvelopeSchema.parse(
      await execute('ml.dataset.curate', {
        cwd: otherCwd,
        flags: {
          dir: workDir,
          in: 'exported.json',
          spec: specFixturePath,
          out: 'curated-via-in.json',
        },
      }),
    )
    expect(curateViaIn.ok).toBe(true)
    const curateInData = curateViaIn.data as {
      outputPath: string
      count: number
      leakageCheckPassed: boolean
    }
    expect(curateInData.outputPath).toBe(curatedPath)
    expect(curateInData.count).toBe(2)
    expect(curateInData.leakageCheckPassed).toBe(true)
    expect(fs.existsSync(curatedPath)).toBe(true)

    const curateMissingInput = CliEnvelopeSchema.parse(
      await execute('ml.dataset.curate', {
        cwd: workDir,
        flags: { spec: specFixturePath },
      }),
    )
    expect(curateMissingInput.ok).toBe(false)
    expect(curateMissingInput.error?.exit_code).toBe(EXIT_CODES.INVALID_ARGS)
    expect(curateMissingInput.error?.reason).toContain('--in')

    // 4. ml.dataset.audit supports raw exported.json ({ records, dpoPairs }) AND top-level array JSON
    const auditRawPass = CliEnvelopeSchema.parse(
      await execute('ml.dataset.audit', {
        cwd: otherCwd,
        flags: {
          dir: workDir,
          dataset: 'exported.json',
          spec: specFixturePath,
        },
      }),
    )
    expect(auditRawPass.ok).toBe(true)
    expect(auditRawPass.verdict).toBe('passed')
    const rawPassData = auditRawPass.data as {
      passed: boolean
      datasetFormat: string
      splitLeakageChecked: boolean
      recordCount: number
      leakageViolations: number
      residualPiiCount: number
      invalidCitationCount: number
      emptyOutputCount: number
    }
    expect(rawPassData).toMatchObject({
      passed: true,
      datasetFormat: 'raw',
      splitLeakageChecked: false,
      recordCount: 2,
      leakageViolations: 0,
      residualPiiCount: 0,
      invalidCitationCount: 0,
      emptyOutputCount: 0,
    })

    // Top-level array JSON audit also succeeds
    const exportedJson = JSON.parse(fs.readFileSync(exportedPath, 'utf8')) as {
      records: Array<Record<string, unknown>>
      dpoPairs: Array<Record<string, unknown>>
    }
    const rawArrayPath = path.join(workDir, 'raw-array.json')
    fs.writeFileSync(rawArrayPath, JSON.stringify(exportedJson.records), 'utf8')
    const auditArrayPass = CliEnvelopeSchema.parse(
      await execute('ml.dataset.audit', {
        cwd: workDir,
        flags: { dataset: rawArrayPath, spec: specFixturePath },
      }),
    )
    expect(auditArrayPass.ok).toBe(true)
    expect((auditArrayPass.data as { datasetFormat: string; recordCount: number })).toMatchObject({
      datasetFormat: 'raw',
      recordCount: 2,
    })

    // Raw export with residual PII, invalid citation, and empty output fails with GATE_FAILED
    const badRawPath = path.join(workDir, 'bad-raw-exported.json')
    fs.writeFileSync(
      badRawPath,
      JSON.stringify({
        records: [
          {
            ...exportedJson.records[0],
            inputText: 'Leaked PII leak@example.com',
            outputText: '   ',
            citations: ['HALLUCINATED-CODE-404'],
          },
        ],
        dpoPairs: [
          {
            ...exportedJson.dpoPairs[0],
            rejected: 'Contact bob@secret.org for cure',
          },
        ],
      }),
      'utf8',
    )
    const auditRawFail = CliEnvelopeSchema.parse(
      await execute('ml.dataset.audit', {
        cwd: workDir,
        flags: { dataset: badRawPath, spec: specFixturePath },
      }),
    )
    expect(auditRawFail.ok).toBe(false)
    expect(auditRawFail.verdict).toBe('failed')
    expect(auditRawFail.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)
    expect(auditRawFail.data).toMatchObject({
      passed: false,
      datasetFormat: 'raw',
      splitLeakageChecked: false,
      leakageViolations: 0,
      residualPiiCount: 2,
      invalidCitationCount: 1,
      emptyOutputCount: 1,
    })
  })

  it('A04: ml.model.train and ml.model.deploy dry-run report dry_run_planned with persisted=false and no usable lease', async () => {
    const { fs, path } = await loadNodeUtils()
    const workDir = await makeTempDir('ml-exec-dry-')
    const trainCfg = path.join(workDir, 'train-dry.json')
    fs.writeFileSync(
      trainCfg,
      JSON.stringify({ estimatedGpuHours: 1, gpuHourlyRateUsd: 1.5, budgetCapUsd: 10 }),
      'utf8',
    )
    const trainDry = CliEnvelopeSchema.parse(
      await execute('ml.model.train', {
        cwd: workDir,
        dryRun: true,
        flags: {
          stage: 'sft',
          base: 'qwen3.5-4b',
          config: trainCfg,
          env: 'sandbox',
          project: 'dry-proj',
        },
      }),
    )
    expect(trainDry.ok).toBe(true)
    expect(trainDry.verdict).toBe('not_applicable')
    expect(trainDry.data).toMatchObject({
      status: 'dry_run_planned',
      dry_run: true,
      submitted: false,
      persisted: false,
    })
    expect((trainDry.data as { plan_id?: string }).plan_id).toMatch(/^plan-train-/)

    const deployDry = CliEnvelopeSchema.parse(
      await execute('ml.model.deploy', {
        cwd: workDir,
        dryRun: true,
        flags: {
          candidate: 'ckpt-dry-1',
          target: 'modal-vllm',
          canary: 10,
          env: 'sandbox',
          project: 'dry-proj',
        },
      }),
    )
    expect(deployDry.ok).toBe(true)
    expect(deployDry.verdict).toBe('not_applicable')
    expect(deployDry.data).toMatchObject({
      status: 'dry_run_planned',
      dry_run: true,
      submitted: false,
      persisted: false,
      lockLease: null,
      lockLeaseId: null,
      fencingToken: null,
    })
    expect((deployDry.data as { plan_id?: string }).plan_id).toMatch(/^plan-deploy-/)
  })
})
