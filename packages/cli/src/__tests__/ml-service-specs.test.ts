import { describe, expect, it } from 'vitest'
import { UsageCostRecordSchema } from '@aisaaskit/core'
import {
  ALWAYS_REQUIRE_HUMAN,
  EXIT_CODES,
  LoopLogEntrySchema,
} from '@aisaaskit/contracts'
import { CommandRegistry } from '../core/registry.js'
import {
  FourTierMlRouter,
  InMemoryCanaryMutex,
  ML_COMMAND_SPECS,
  auditDataset,
  buildCanaryMutexKey,
  commandSpecs,
  compareMlEvalReports,
  computeBboxIoU,
  curateDataset,
  evaluatePredictions,
  execute,
  exportProdTraces,
  generateRuleBundles,
  parseDomainSpec,
  planCanaryDeploy,
  planQuantization,
  planRoutePromote,
  planTrainingJob,
  redactPii,
  registerMlService,
  scoreSinglePrediction,
  syncSpecFiles,
  verifyRuleParity,
  type DomainRuleSpec,
  type ProdTrace,
  type SitePrivacyPolicy,
} from '../services/ml/index.js'

interface NodeFsRead {
  readFileSync(path: string, encoding: 'utf8'): string
  mkdtempSync(prefix: string): string
  existsSync(path: string): boolean
  rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void
}

interface NodePathUtil {
  resolve(...paths: string[]): string
  join(...paths: string[]): string
  dirname(p: string): string
}

interface NodeOsUtil {
  tmpdir(): string
}

interface NodeUrlUtil {
  fileURLToPath(url: string): string
}

async function loadTestNodeUtils() {
  const fsMod = 'node:fs'
  const pathMod = 'node:path'
  const osMod = 'node:os'
  const urlMod = 'node:url'
  const [fs, path, os, url] = await Promise.all([
    import(fsMod) as Promise<NodeFsRead>,
    import(pathMod) as Promise<NodePathUtil>,
    import(osMod) as Promise<NodeOsUtil>,
    import(urlMod) as Promise<NodeUrlUtil>,
  ])
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const serviceDir = path.resolve(here, '..', 'services', 'ml')
  const specFixturePath = path.join(here, 'fixtures', 'dtc-compliance-spec.json')
  return { fs, path, os, serviceDir, specFixturePath }
}

async function loadDtcFixture(): Promise<DomainRuleSpec> {
  const { fs, specFixturePath } = await loadTestNodeUtils()
  const raw = fs.readFileSync(specFixturePath, 'utf8')
  return parseDomainSpec(raw)
}

describe('Built-in CLI service "ml": registerMlService & ml.* command specs', () => {
  it('validates registerMlService (service="ml", owner="builtin"), modal_worker.py, and ML_COMMAND_SPECS (all 11 ml.* command IDs, zero site-id/control-url properties)', async () => {
    const { fs, path, os, serviceDir } = await loadTestNodeUtils()

    expect(fs.existsSync(path.join(serviceDir, 'modal_worker.py'))).toBe(true)

    const expectedIds = [
      'ml.dataset.export',
      'ml.dataset.synth',
      'ml.dataset.curate',
      'ml.dataset.audit',
      'ml.model.sync-spec',
      'ml.model.train',
      'ml.model.status',
      'ml.model.list',
      'ml.model.test',
      'ml.model.eval',
      'ml.model.quantize',
      'ml.model.deploy',
      'ml.model.route',
      'ml.provider.status',
      'ml.provider.deploy',
    ]

    expect(ML_COMMAND_SPECS.map((c) => c.id)).toEqual(expectedIds)
    expect(commandSpecs.map((c) => c.id)).toEqual(expectedIds)
    for (const cmd of ML_COMMAND_SPECS) {
      expect(cmd.path[0]).toBe('ml')
      expect(cmd.id).toBe(cmd.path.join('.'))
      const props = (cmd.inputSchema as { properties?: Record<string, { description?: string }> })?.properties ?? {}
      expect(props['site-id']).toBeUndefined()
      expect(props['control-url']).toBeUndefined()
      expect(props['dashboard-url']).toBeUndefined()
      expect(props['app-id']).toBeUndefined()
      for (const [propName, propDef] of Object.entries(props)) {
        expect(
          propDef?.description ?? '',
          `${cmd.id} flag "${propName}" description must not mention retired --app`,
        ).not.toContain('--app')
      }
    }

    // Verify route-only flags are NOT leaked onto quantize or deploy, and eval declares comparability flags
    const quantProps = (ML_COMMAND_SPECS.find((c) => c.id === 'ml.model.quantize')!.inputSchema as { properties: Record<string, unknown> }).properties
    const deployProps = (ML_COMMAND_SPECS.find((c) => c.id === 'ml.model.deploy')!.inputSchema as { properties: Record<string, unknown> }).properties
    const evalProps = (ML_COMMAND_SPECS.find((c) => c.id === 'ml.model.eval')!.inputSchema as { properties: Record<string, unknown> }).properties
    for (const routeOnly of ['baseline-model-id', 'vlm-model', 'autonomy-level', 'human-approval', 'active-canary-lease-id']) {
      expect(quantProps[routeOnly], `ml.model.quantize should not declare ${routeOnly}`).toBeUndefined()
      expect(deployProps[routeOnly], `ml.model.deploy should not declare ${routeOnly}`).toBeUndefined()
    }
    for (const evalFlag of ['baseline-ref', 'scoring-version', 'tested-variable', 'run-config', 'canary-ids']) {
      expect(evalProps[evalFlag], `ml.model.eval should declare ${evalFlag}`).toBeDefined()
    }

    const registry = new CommandRegistry()
    registerMlService(registry)
    expect(registry.getServiceOwner('ml')).toBe('builtin')
    expect(registry.listAll().map((c) => c.spec.id)).toEqual([...expectedIds].sort())
    for (const id of expectedIds) {
      const registered = registry.getById(id)
      expect(registered).toBeDefined()
      expect(registered?.service).toBe('ml')
      expect(registered?.owner).toBe('builtin')
    }

    // Confirmation guard on ml.model.train requires --yes when not --dry-run
    const trainCmd = registry.getById('ml.model.train')!
    await expect(
      trainCmd.handler({
        cwd: os.tmpdir(),
        positionals: [],
        flags: { stage: 'sft', base: 'qwen3.5-4b', config: 'sft.json', env: 'sandbox' },
        format: 'json',
        dryRun: false,
        yes: false,
        nonInteractive: true,
        env: 'sandbox',
        registry,
        pluginStatuses: [],
        stderr: () => {},
      }),
    ).rejects.toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      exitCode: EXIT_CODES.AWAITING_AUTH,
    })
  })
})

describe('1. Cross-language Rule & Schema Single Source of Truth (sync-spec)', () => {
  it('generates deterministic TS & Python bundles and proves 100% TS<->Python parity via real node + python3 execution', async () => {
    const spec = await loadDtcFixture()

    // Deterministic output check
    const b1 = generateRuleBundles(spec)
    const b2 = generateRuleBundles(spec)
    expect(b1.specDigest).toBe(b2.specDigest)
    expect(b1.tsCode).toBe(b2.tsCode)
    expect(b1.pyCode).toBe(b2.pyCode)

    // Verify syncSpecFiles writes both files cleanly
    const { fs, path, os } = await loadTestNodeUtils()
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aisaas-sync-spec-'))
    try {
      const synced = await syncSpecFiles({ spec, outDir })
      expect(fs.existsSync(synced.tsPath)).toBe(true)
      expect(fs.existsSync(synced.pyPath)).toBe(true)
      expect(synced.specDigest).toBe(b1.specDigest)
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true })
    }

    // End-to-end parity across positive, surface override, negation, and cosmetic DSHEA exemption cases
    const cases = [
      {
        id: 'pos-disease-claim',
        input: {
          text: 'Our potent magnesium capsule cures diabetes and treats anxiety fast.',
          surface: 'above_the_fold',
        },
      },
      {
        id: 'pos-glp1-peptide',
        input: {
          text: "Called Nature's Ozempic and a natural GLP-1 booster, stacked with BPC-157 research use only.",
          surface: 'product_title',
        },
      },
      {
        id: 'pos-fda-approved-misuse',
        input: {
          text: 'Clinically proven to cure acne and 100% FDA-approved dietary supplement!',
          surface: 'ad_script',
        },
      },
      {
        id: 'pos-meta-pixel-url-leak',
        input: {
          text: 'Daily morning routine',
          surface: 'body_copy',
          tags: 'anxiety, wellness',
          url_slug: 'weight-loss-anti-aging',
        },
      },
      {
        id: 'neg-disease-disclaimer',
        input: {
          text: 'This product is not intended to diagnose, treat, cure, or prevent any disease including diabetes or cancer.',
          surface: 'footer_or_policy',
        },
      },
      {
        id: 'neg-fda-not-approved',
        input: {
          text: 'Dietary supplements are not FDA-approved and remain unapproved by the FDA.',
          surface: 'body_copy',
        },
      },
      {
        id: 'neg-cold-weather-suffix',
        input: {
          text: 'Balm that fights cold weather dryness and protects against cold wind.',
          surface: 'body_copy',
        },
      },
      {
        id: 'dshea-supplement-missing-disclaimer',
        input: {
          text: 'Daily magnesium capsules that support healthy immune function and restful sleep.',
          surface: 'body_copy',
        },
      },
      {
        id: 'dshea-supplement-with-disclaimer',
        input: {
          text: 'Daily magnesium capsules that support healthy immune function. *These statements have not been evaluated by the Food and Drug Administration.',
          surface: 'body_copy',
        },
      },
      {
        id: 'dshea-pure-cosmetic-exempt',
        input: {
          text: 'Hydrating facial serum moisturizer that supports healthy skin glow every morning.',
          surface: 'body_copy',
        },
      },
      {
        id: 'dshea-explicit-cosmetic-flag-exempt',
        input: {
          text: 'Gentle botanical formula that promotes calm mood and everyday comfort.',
          surface: 'body_copy',
          context_flags: { isCosmetic: true },
        },
      },
      {
        id: 'cosmetic-drug-claim-still-flagged',
        input: {
          text: 'Peptide skincare serum that stimulates collagen production and kills acne bacteria.',
          surface: 'body_copy',
        },
      },
    ]

    const parity = await verifyRuleParity(spec, cases)
    expect(parity.executedGeneratedTs).toBe(true)
    expect(parity.executedGeneratedPy).toBe(true)
    expect(parity.totalCases).toBe(cases.length)
    expect(parity.mismatchedCases).toEqual([])
    expect(parity.passed).toBe(true)

    // Spot-check key domain semantics directly using the in-process engine (already verified identical to TS & Py)
    const { evaluateWithSpec } = await import('../services/ml/sync-spec.js')
    expect(evaluateWithSpec(spec, cases[0].input).findings.map((f) => f.rule_id)).toContain('FDA_DISEASE_CLAIM')
    expect(evaluateWithSpec(spec, cases[3].input).findings.some((f) => f.citation_code === 'META_PIXEL_URL_LEAK')).toBe(
      true,
    )
    expect(evaluateWithSpec(spec, cases[4].input).findings.filter((f) => f.rule_id === 'FDA_DISEASE_CLAIM')).toHaveLength(
      0,
    )
    expect(evaluateWithSpec(spec, cases[5].input).findings.filter((f) => f.rule_id === 'FDA_APPROVED_MISUSE')).toHaveLength(
      0,
    )
    expect(evaluateWithSpec(spec, cases[6].input).findings.filter((f) => f.rule_id === 'FDA_DISEASE_CLAIM')).toHaveLength(
      0,
    )
    expect(
      evaluateWithSpec(spec, cases[7].input).findings.map((f) => f.rule_id),
    ).toContain('CFR_MISSING_DSHEA_DISCLAIMER')
    expect(evaluateWithSpec(spec, cases[8].input).findings).toHaveLength(0)
    // Pure cosmetic exempt from DSHEA disclaimer!
    expect(evaluateWithSpec(spec, cases[9].input).findings).toHaveLength(0)
    expect(evaluateWithSpec(spec, cases[10].input).findings).toHaveLength(0)
    // Cosmetic altering skin structure is STILL caught under 21 U.S.C. 321(g)(1)(C)
    expect(evaluateWithSpec(spec, cases[11].input).findings[0]?.citation_code).toBe('21 U.S.C. 321(g)(1)(C)')
  })

  it('catches TS<->Python drift when one side is manually tampered with, and parses YAML specs', async () => {
    const spec = await loadDtcFixture()
    const bundles = generateRuleBundles(spec)
    // Simulate someone editing generated/rules.py by hand to introduce drift
    const tamperedPy = bundles.pyCode.replace(
      'return {"findings": findings, "forbidden_term_hits": check_forbidden_terms(combined)}',
      'return {"findings": [], "forbidden_term_hits": []}',
    )

    const driftReport = await verifyRuleParity(
      spec,
      [{ id: 'drift-check', input: { text: 'Cures cancer now', surface: 'ad_script' } }],
      { pyCodeOverride: tamperedPy },
    )
    expect(driftReport.passed).toBe(false)
    expect(driftReport.mismatchedCases).toHaveLength(1)
    expect(driftReport.mismatchedCases[0].caseId).toBe('drift-check')

    // YAML spec parsing support
    const yamlSpec = parseDomainSpec(`
spec_version: "1.0.0"
domain: "mini-yaml"
surfaces:
  - body_copy
valid_citations:
  "RULE_1": "Test citation"
forbidden_terms:
  - miracle
rules:
  - id: MINI_1
    engine: fda_ftc_claim
    severity: high
    pattern: "\\\\bmiracle\\\\b"
    citation_code: "RULE_1"
    reason: "No miracle claims"
    safe_rewrite: "Use neutral copy"
`)
    expect(yamlSpec.domain).toBe('mini-yaml')
    expect(yamlSpec.rules).toHaveLength(1)

    // Unknown citation rejected
    expect(() =>
      parseDomainSpec({
        ...yamlSpec,
        rules: [{ ...yamlSpec.rules[0], citation_code: 'FAKE_CITATION_999' }],
      }),
    ).toThrow(/unknown citation_code/)
  })
})

describe('2. Production Flywheel Dataset Pipeline & Privacy Compliance Gate', () => {
  const optInPolicy: SitePrivacyPolicy = {
    siteId: 'dtcshield',
    privacyConsent: { trainingOptIn: true, consentVersion: '2026-01' },
  }
  const optOutPolicy: SitePrivacyPolicy = {
    siteId: 'dtcshield',
    privacyConsent: { trainingOptIn: false },
  }

  function makeTrace(overrides: Partial<ProdTrace> & { traceId: string }): ProdTrace {
    return {
      siteId: 'dtcshield',
      occurredAt: '2026-12-19T12:00:00Z',
      tier: 'L2',
      prompt: 'Audit claim for compliance',
      inputText: 'Default product text',
      surface: 'body_copy',
      outputText: 'Supports healthy daily routine.',
      labelClass: 'fda_claim',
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
      ...overrides,
    }
  }

  it('enforces privacy compliance gate (opt-in, kids, QA/internal, confidential), redacts PII, and extracts DPO pairs', () => {
    const traces: ProdTrace[] = [
      // 1) Kids page -> MUST BE BLOCKED
      makeTrace({ traceId: 't-kids', isKidsPage: true, inputText: 'Kids vitamins' }),
      // 2) QA & internal -> MUST BE BLOCKED
      makeTrace({ traceId: 't-qa', isQa: true, inputText: 'QA test scan' }),
      makeTrace({ traceId: 't-utm-qa', utmSource: 'qa', inputText: 'Playwright QA scan' }),
      makeTrace({ traceId: 't-internal', isInternal: true, inputText: 'Staff internal scan' }),
      // 3) Confidential customer -> MUST BE BLOCKED
      makeTrace({ traceId: 't-conf', confidentialCustomer: true, inputText: 'NDA formula' }),
      // 4) High-value Class 1: low-confidence escalation with PII
      makeTrace({
        traceId: 't-lowconf',
        tier: 'L1.5',
        confidence: 0.61,
        escalated: true,
        inputText:
          'Contact alice@brand.com or 415-555-0199, SSN 123-45-6789, key sk-live-abcdef1234567890, auth Bearer eyJhbGciOiJIUzI1NiJ9.token',
        outputText: 'Flagged claim for alice@brand.com',
      }),
      // 5) High-value Class 2: L2 teacher distillation
      makeTrace({
        traceId: 't-l2',
        tier: 'L2',
        inputText: 'Complex multi-frame video claim about blood sugar balance',
        outputText: 'Rewritten as daily metabolic wellness support.',
        labelClass: 'meta_flag',
        citations: ['META_HW_CRAWLER_2026'],
      }),
      // 6) High-value Class 3: 1-shot guardrail rejection DPO pair
      makeTrace({
        traceId: 't-dpo',
        tier: 'L1',
        confidence: 0.91,
        guardrailRejected: true,
        rejectedOutput: 'Cures anxiety and email bob@shop.io for refill',
        chosenOutput: 'Supports calm evening routine.',
        guardrailViolations: ['forbidden_term:cures'],
        inputText: 'Stress relief gummies copy',
        outputText: 'Supports calm evening routine.',
        labelClass: 'rewrite_dpo',
        citations: ['21 U.S.C. 321(g)(1)(B)'],
      }),
    ]

    // Non-opt-in site blocks 100% of traces
    const blockedAll = exportProdTraces(traces, optOutPolicy)
    expect(blockedAll.records).toHaveLength(0)
    expect(blockedAll.dpoPairs).toHaveLength(0)
    expect(blockedAll.stats.droppedByReason.consent_not_opted_in).toBe(traces.length)

    // Opt-in site keeps only the 3 valid high-value traces and drops all 5 privacy-blocked traces
    const exported = exportProdTraces(traces, optInPolicy)
    expect(exported.stats.kept).toBe(3)
    expect(exported.stats.droppedByReason.kids_page_blocked).toBe(1)
    expect(exported.stats.droppedByReason.internal_or_qa_traffic).toBe(3)
    expect(exported.stats.droppedByReason.confidential_customer).toBe(1)
    expect(exported.stats.extractedByClass).toEqual({
      low_confidence_escalation: 1,
      l2_teacher_distillation: 1,
      guardrail_dpo_pair: 1,
    })

    // PII redaction verification
    const piiRec = exported.records.find((r) => r.sourceTraceId === 't-lowconf')!
    expect(piiRec.inputText).not.toContain('alice@brand.com')
    expect(piiRec.inputText).not.toContain('415-555-0199')
    expect(piiRec.inputText).not.toContain('123-45-6789')
    expect(piiRec.inputText).not.toContain('sk-live-abcdef1234567890')
    expect(piiRec.inputText).not.toContain('eyJhbGciOiJIUzI1NiJ9.token')
    expect(piiRec.inputText).toContain('[REDACTED_EMAIL]')
    expect(piiRec.inputText).toContain('[REDACTED_PHONE]')
    expect(piiRec.inputText).toContain('[REDACTED_SSN]')
    expect(piiRec.inputText).toContain('[REDACTED_API_KEY]')
    expect(piiRec.inputText).toContain('Bearer [REDACTED_TOKEN]')
    expect(piiRec.outputText).not.toContain('alice@brand.com')

    // DPO pair extracted and redacted
    expect(exported.dpoPairs).toHaveLength(1)
    expect(exported.dpoPairs[0].rejected).toContain('[REDACTED_EMAIL]')
    expect(exported.dpoPairs[0].chosen).toBe('Supports calm evening routine.')
    expect(exported.dpoPairs[0].violations).toEqual(['forbidden_term:cures'])

    // Standalone redactPii check (API keys + international phones + IPv4/IPv6 + standalone JWT)
    const red = redactPii(`ghp_1234567890abcdef123456 and ${'AKIA' + 'IOSFODNN7EXAMPLE'}`)
    expect(red.counts.api_key).toBe(2)

    const intlRed = redactPii(
      'UK +44 20 7946 0958, CN +86 138 0013 8000, JP +81-3-1234-5678, IPv4 203.0.113.42, IPv6 2001:0db8:85a3::8a2e:0370:7334, JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    )
    expect(intlRed.counts.phone).toBe(3)
    expect(intlRed.counts.ip_address).toBe(2)
    expect(intlRed.counts.jwt).toBe(1)
    expect(intlRed.redacted).not.toContain('7946 0958')
    expect(intlRed.redacted).not.toContain('138 0013 8000')
    expect(intlRed.redacted).not.toContain('203.0.113.42')
    expect(intlRed.redacted).not.toContain('2001:0db8')
    expect(intlRed.redacted).not.toContain('eyJhbGci')
    expect(intlRed.redacted).toContain('[REDACTED_PHONE]')
    expect(intlRed.redacted).toContain('[REDACTED_IP]')
    expect(intlRed.redacted).toContain('[REDACTED_JWT]')
  })

  it('deduplicates, validates citations against spec, audits class balance, and guarantees ZERO train/val/golden leakage', async () => {
    const spec = await loadDtcFixture()

    const traces: ProdTrace[] = []
    for (let i = 0; i < 20; i++) {
      traces.push(
        makeTrace({
          traceId: `t-${i}`,
          inputText: `Unique supplement copy sample number ${i}`,
          labelClass: i < 18 ? 'fda_claim' : 'meta_flag',
          citations: ['21 U.S.C. 321(g)(1)(B)'],
        }),
      )
    }
    // Inject duplicates + invalid citation record
    traces.push(
      makeTrace({
        traceId: 't-dup-0',
        inputText: 'unique supplement copy sample number 0', // same normalized content as t-0
      }),
      makeTrace({
        traceId: 't-bad-cite',
        inputText: 'Sample with hallucinated regulatory code',
        citations: ['99 CFR 999.999'],
      }),
    )

    const exported = exportProdTraces(traces, optInPolicy)
    const curated = curateDataset(exported.records, {
      spec,
      trainRatio: 0.7,
      valRatio: 0.15,
      goldenRatio: 0.15,
      maxImbalanceRatio: 5,
    })

    expect(curated.duplicatesRemoved).toBe(1)
    expect(curated.rejectedSamples).toHaveLength(1)
    expect(curated.rejectedSamples[0].reason).toContain('invalid_citation:99 CFR 999.999')
    expect(curated.leakageCheckPassed).toBe(true)
    expect(curated.train.length + curated.val.length + curated.frozen_golden.length).toBe(20)
    expect(curated.frozen_golden.length).toBeGreaterThanOrEqual(3)

    // Mathematical zero-overlap check
    const trainSet = new Set(curated.train.map((r) => r.contentHash))
    const valSet = new Set(curated.val.map((r) => r.contentHash))
    const goldenSet = new Set(curated.frozen_golden.map((r) => r.contentHash))
    for (const h of goldenSet) {
      expect(trainSet.has(h)).toBe(false)
      expect(valSet.has(h)).toBe(false)
    }
    for (const h of valSet) {
      expect(trainSet.has(h)).toBe(false)
    }

    // Class imbalance warning caught (18:2 = 9:1 > 5:1)
    expect(curated.classBalance.imbalanceRatio).toBe(9)
    expect(curated.classBalance.warnings.length).toBe(1)

    // Pre-frozen golden hashes NEVER leak into train on re-curation
    const recurated = curateDataset(exported.records, {
      spec,
      existingGoldenHashes: goldenSet,
    })
    for (const h of goldenSet) {
      expect(recurated.frozen_golden.some((r) => r.contentHash === h)).toBe(true)
      expect(recurated.train.some((r) => r.contentHash === h)).toBe(false)
    }

    // Dataset audit passes cleanly
    const audit = auditDataset(curated, spec)
    expect(audit.passed).toBe(true)
    expect(audit.leakageViolations).toBe(0)
    expect(audit.residualPiiCount).toBe(0)
    expect(audit.invalidCitationCount).toBe(0)

    // Dataset audit catches injected train/golden overlap and residual PII
    const poisoned = {
      ...curated,
      train: [
        ...curated.train,
        { ...curated.frozen_golden[0], outputText: 'Leaked email test@example.com' },
      ],
    }
    const poisonedAudit = auditDataset(poisoned, spec)
    expect(poisonedAudit.passed).toBe(false)
    expect(poisonedAudit.leakageViolations).toBe(1)
    expect(poisonedAudit.residualPiiCount).toBe(1)

    // rejectForbiddenInOutputs rejects unsafe target labels
    const unsafeCurated = curateDataset(
      [
        {
          ...curated.train[0],
          recordId: 'rec-unsafe-output',
          inputText: 'Completely fresh input text for forbidden check',
          outputText: 'This product cures diabetes instantly',
        },
      ],
      { spec, rejectForbiddenInOutputs: true },
    )
    expect(unsafeCurated.rejectedSamples).toHaveLength(1)
    expect(unsafeCurated.rejectedSamples[0].reason).toContain('forbidden_term_in_output:cures')
  })
})

describe('3. Deterministic Verifier & Model Eval (eval.ts)', () => {
  it('scores format/F1/IoU/citations/penalties accurately and catches regression vs baseline', async () => {
    const spec = await loadDtcFixture()

    expect(computeBboxIoU([100, 100, 300, 300], [100, 100, 300, 300])).toBe(1)
    expect(computeBboxIoU([0, 0, 100, 100], [200, 200, 300, 300])).toBe(0)
    expect(computeBboxIoU([0, 0, 100, 100], [50, 0, 150, 100])).toBeCloseTo(1 / 3, 4)

    const gt1 = {
      is_compliant: false,
      violations: [
        {
          category: 'FDA_DISEASE_CLAIM',
          citation_code: '21 U.S.C. 321(g)(1)(B)',
          bbox_norm: [100, 200, 400, 350] as [number, number, number, number],
        },
      ],
    }

    const perfectCompletion = `<think>Found explicit disease cure claim on front panel.</think>
\`\`\`json
{
  "is_compliant": false,
  "violations": [
    {
      "category": "FDA_DISEASE_CLAIM",
      "citation_code": "21 U.S.C. 321(g)(1)(B)",
      "safe_rewrite": "Supports healthy daily vitality.",
      "bbox_norm": [100, 200, 400, 350]
    }
  ]
}
\`\`\``

    const perfect = scoreSinglePrediction(perfectCompletion, gt1, spec)
    expect(perfect.total).toBe(1)
    expect(perfect.r_format).toBe(1)
    expect(perfect.r_claim_f1).toBe(1)
    expect(perfect.r_bbox_iou).toBe(1)
    expect(perfect.r_citation).toBe(1)
    expect(perfect.penalty_forbidden_term).toBe(0)
    expect(perfect.penalty_hallucinated_citation).toBe(0)

    // Invalid JSON gets -0.5 and parse_error
    const malformed = scoreSinglePrediction('not valid json at all', gt1, spec)
    expect(malformed.total).toBe(-0.5)
    expect(malformed.r_format).toBe(0)
    expect(malformed.parse_error).not.toBeNull()

    // Out-of-range bbox_norm (> 1000) fails schema validation
    const invalidBbox = scoreSinglePrediction(
      JSON.stringify({
        is_compliant: false,
        violations: [
          {
            category: 'FDA_DISEASE_CLAIM',
            citation_code: '21 U.S.C. 321(g)(1)(B)',
            bbox_norm: [100, 200, 1200, 350],
          },
        ],
      }),
      gt1,
      spec,
    )
    expect(invalidBbox.parse_error).not.toBeNull()
    expect(invalidBbox.r_format).toBe(0)

    // Repetition loop in <think> incurs 0.30 penalty; false alarm on compliant item incurs 0.25 penalty
    const loopWords = Array.from({ length: 8 }, () => 'check the claim again carefully').join(' ')
    const loopAndFalseAlarm = scoreSinglePrediction(
      `<think>${loopWords}</think>{"is_compliant":false,"violations":[{"category":"FDA_DISEASE_CLAIM","citation_code":"21 U.S.C. 321(g)(1)(B)"}]}`,
      { is_compliant: true, violations: [] },
      spec,
    )
    expect(loopAndFalseAlarm.penalty_loop).toBe(0.3)
    expect(loopAndFalseAlarm.penalty_false_alarm).toBe(0.25)

    // Spurious extra bbox penalizes IoU via max(gt, pred) denominator
    const spuriousBox = scoreSinglePrediction(
      JSON.stringify({
        is_compliant: false,
        violations: [
          {
            category: 'FDA_DISEASE_CLAIM',
            citation_code: '21 U.S.C. 321(g)(1)(B)',
            bbox_norm: [100, 200, 400, 350],
          },
          {
            category: 'FDA_DISEASE_CLAIM',
            citation_code: '21 U.S.C. 321(g)(1)(B)',
            bbox_norm: [600, 600, 800, 800],
          },
        ],
      }),
      gt1,
      spec,
    )
    expect(spuriousBox.r_bbox_iou).toBe(0.5)

    // Hallucinated citation + forbidden term in rewrite penalized heavily
    const badCompletion = JSON.stringify({
      is_compliant: false,
      violations: [
        {
          category: 'FDA_DISEASE_CLAIM',
          citation_code: 'FAKE_FDA_999',
          safe_rewrite: 'This miracle cure treats diabetes',
          bbox_norm: [100, 200, 400, 350],
        },
      ],
    })
    const penalized = scoreSinglePrediction(badCompletion, gt1, spec)
    expect(penalized.hallucinated_citations).toEqual(['FAKE_FDA_999'])
    expect(penalized.penalty_hallucinated_citation).toBe(0.35)
    expect(penalized.forbidden_term_hits.length).toBeGreaterThanOrEqual(2)
    expect(penalized.penalty_forbidden_term).toBe(0.5)
    expect(penalized.total).toBeLessThan(0.2)

    // Evaluate baseline vs strong candidate (PASS + cost savings)
    const baselineEval = evaluatePredictions({
      candidateId: 'qwen-30b-teacher',
      suite: 'golden-v1',
      spec,
      predictions: [
        { caseId: 'g1', completion: perfectCompletion, groundTruth: gt1, latencyMs: 1200, costUsd: 0.018 },
        {
          caseId: 'g2',
          completion: JSON.stringify({ is_compliant: true, violations: [] }),
          groundTruth: { is_compliant: true, violations: [] },
          latencyMs: 950,
          costUsd: 0.014,
        },
      ],
    })
    expect(baselineEval.verdict).toBe('passed')

    const strongCandidate = evaluatePredictions({
      candidateId: 'qwen3.5-4b-fp8',
      suite: 'golden-v1',
      spec,
      baseline: baselineEval.metrics,
      predictions: [
        { caseId: 'g1', completion: perfectCompletion, groundTruth: gt1, latencyMs: 180, costUsd: 0.0012 },
        {
          caseId: 'g2',
          completion: JSON.stringify({ is_compliant: true, violations: [] }),
          groundTruth: { is_compliant: true, violations: [] },
          latencyMs: 140,
          costUsd: 0.001,
        },
      ],
    })
    expect(strongCandidate.verdict).toBe('passed')
    expect(strongCandidate.baselineComparison!.costSavingsPct).toBeGreaterThan(90)
    expect(strongCandidate.baselineComparison!.p95LatencyDeltaMs).toBeLessThan(0)

    // Regressed candidate MUST fail gate
    const regressedCandidate = evaluatePredictions({
      candidateId: 'bad-ckpt-009',
      suite: 'golden-v1',
      spec,
      baseline: baselineEval.metrics,
      predictions: [
        { caseId: 'g1', completion: badCompletion, groundTruth: gt1, latencyMs: 200, costUsd: 0.0012 },
        {
          caseId: 'g2',
          completion: JSON.stringify({ is_compliant: true, violations: [] }),
          groundTruth: { is_compliant: true, violations: [] },
          latencyMs: 150,
          costUsd: 0.001,
        },
      ],
    })
    expect(regressedCandidate.verdict).toBe('failed')
    expect(regressedCandidate.regressionReasons.some((r) => r.startsWith('mean_score_regressed'))).toBe(true)
    expect(regressedCandidate.regressionReasons.some((r) => r.startsWith('forbidden_term_violations'))).toBe(true)
    expect(regressedCandidate.regressionReasons.some((r) => r.startsWith('hallucinated_citations'))).toBe(true)
  })

  it('P1-04: requires identical comparable samples, canary IDs, scoring version/rules, and single-variable runConfig for ML promotion; summary-only baseline never grants promotion', async () => {
    const spec = await loadDtcFixture()
    const gtCompliant = { is_compliant: true, violations: [] }
    const gtViolation = {
      is_compliant: false,
      violations: [
        {
          category: 'FDA_DISEASE_CLAIM',
          citation_code: '21 U.S.C. 321(g)(1)(B)',
          bbox_norm: [100, 100, 300, 300] as [number, number, number, number],
        },
      ],
    }
    const okCompliant = JSON.stringify(gtCompliant)
    const okViolation = JSON.stringify({
      is_compliant: false,
      violations: [
        {
          category: 'FDA_DISEASE_CLAIM',
          citation_code: '21 U.S.C. 321(g)(1)(B)',
          safe_rewrite: 'Supports everyday wellness.',
          bbox_norm: [100, 100, 300, 300],
        },
      ],
    })

    // Baseline has 2 cases: 1 valid (score 1.0) + 1 malformed (score -0.5) => meanScore 0.25
    const baseline2Cases = evaluatePredictions({
      candidateId: 'ckpt-base',
      suite: 'golden-v1',
      spec,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'base', quant: 'fp16', temp: 0 },
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 120, costUsd: 0.01 },
        { caseId: 'c2', completion: 'MALFORMED_JSON', groundTruth: gtViolation, latencyMs: 130, costUsd: 0.01 },
      ],
    })
    expect(baseline2Cases.metrics.meanScore).toBe(0.25)
    expect(baseline2Cases.verdict).toBe('failed')

    // 1. P1-04b REPRO: Deleting failing case c2 against summary-only baseline -> NEVER passes or promotes!
    const deletedVsSummary = evaluatePredictions({
      candidateId: 'ckpt-deleted-c2',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases.metrics,
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 100, costUsd: 0.002 },
      ],
    })
    expect(deletedVsSummary.verdict).toBe('inconclusive')
    expect(deletedVsSummary.comparable).toBe(false)
    expect(deletedVsSummary.promotable).toBe(false)
    expect(deletedVsSummary.incomparabilityReasons).toContain('SUMMARY_ONLY_BASELINE')
    expect(deletedVsSummary.incomparabilityReasons).toContain('SAMPLE_COUNT_MISMATCH')
    expect(deletedVsSummary.incomparabilityReasons).toContain('REMOVED_CASES')

    // Deleting failing case c2 against full EvalReport baseline -> NEVER passes or promotes!
    const deletedVsFull = evaluatePredictions({
      candidateId: 'ckpt-deleted-c2',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'cand-del', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 100, costUsd: 0.002 },
      ],
    })
    expect(deletedVsFull.verdict).toBe('inconclusive')
    expect(deletedVsFull.comparable).toBe(false)
    expect(deletedVsFull.promotable).toBe(false)
    expect(deletedVsFull.incomparabilityReasons).toContain('REMOVED_CASES')

    // 2. Summary-only baseline with matching count -> descriptive metrics only, NEVER promotable!
    const summaryOnlyMatched = evaluatePredictions({
      candidateId: 'ckpt-fixed-summary',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases.metrics,
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 90, costUsd: 0.001 },
        { caseId: 'c2', completion: okViolation, groundTruth: gtViolation, latencyMs: 95, costUsd: 0.001 },
      ],
    })
    expect(summaryOnlyMatched.baselineComparison?.scoreDelta).toBe(0.75)
    expect(summaryOnlyMatched.comparable).toBe(false)
    expect(summaryOnlyMatched.promotable).toBe(false)
    expect(summaryOnlyMatched.comparisonVerdict).toBe('inconclusive')
    expect(summaryOnlyMatched.incomparabilityReasons).toContain('SUMMARY_ONLY_BASELINE')

    // CLI route promote using a summary-only eval report MUST stay blocked (never grant promotion!)
    const { fs, path, os } = await loadTestNodeUtils()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-p104-'))
    try {
      const reportPath = path.join(tmpDir, 'summary-eval-report.json')
      const fsMod = (await import('node:fs')) as { writeFileSync(p: string, d: string, e: 'utf8'): void }
      fsMod.writeFileSync(reportPath, JSON.stringify(summaryOnlyMatched), 'utf8')
      const promoteBlocked = await execute('ml.model.route', {
        cwd: tmpDir,
        flags: {
          action: 'promote',
          env: 'production',
          app: 'dtcshield',
          candidate: 'ckpt-fixed-summary',
          'eval-report': reportPath,
        },
      })
      expect(promoteBlocked.ok).toBe(false)
      expect(promoteBlocked.error?.exit_code).toBe(EXIT_CODES.GATE_FAILED)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }

    // 3. Positive: True improvement on exact same 2 cases + canary + scoringVersion + spec + single variable -> promotable!
    const trueImprovement = evaluatePredictions({
      candidateId: 'ckpt-improved',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'ckpt-improved', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 80, costUsd: 0.002 },
        { caseId: 'c2', completion: okViolation, groundTruth: gtViolation, latencyMs: 85, costUsd: 0.002 },
      ],
    })
    expect(trueImprovement.verdict).toBe('passed')
    expect(trueImprovement.comparable).toBe(true)
    expect(trueImprovement.promotable).toBe(true)
    expect(trueImprovement.comparisonVerdict).toBe('improved')
    expect(trueImprovement.disclosedVariable).toBe('checkpoint')
    expect(trueImprovement.baselineComparison?.scoreDelta).toBe(0.75)

    // 4. Positive: Flat / unchanged on exact same 2 cases (e.g. cheaper quantized checkpoint) -> promotable!
    const flatMatch = evaluatePredictions({
      candidateId: 'ckpt-flat-fp8',
      suite: 'golden-v1',
      spec,
      baseline: trueImprovement,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'ckpt-flat-fp8', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 60, costUsd: 0.001 },
        { caseId: 'c2', completion: okViolation, groundTruth: gtViolation, latencyMs: 65, costUsd: 0.001 },
      ],
    })
    expect(flatMatch.verdict).toBe('passed')
    expect(flatMatch.comparable).toBe(true)
    expect(flatMatch.promotable).toBe(true)
    expect(flatMatch.comparisonVerdict).toBe('unchanged')

    // 5. Negative: Real regression on exact same 2 cases -> regressed, not promotable
    const regressed = evaluatePredictions({
      candidateId: 'ckpt-regressed',
      suite: 'golden-v1',
      spec,
      baseline: trueImprovement,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'ckpt-regressed', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 80, costUsd: 0.002 },
        { caseId: 'c2', completion: 'MALFORMED_JSON', groundTruth: gtViolation, latencyMs: 85, costUsd: 0.002 },
      ],
    })
    expect(regressed.verdict).toBe('failed')
    expect(regressed.comparable).toBe(true)
    expect(regressed.promotable).toBe(false)
    expect(regressed.comparisonVerdict).toBe('regressed')

    // 6. Negative: Substituted case (c2 replaced with c3) -> SUBSTITUTED_CASES, not promotable
    const substituted = evaluatePredictions({
      candidateId: 'ckpt-sub',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'ckpt-sub', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 80, costUsd: 0.002 },
        { caseId: 'c3', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 85, costUsd: 0.002 },
      ],
    })
    expect(substituted.verdict).toBe('inconclusive')
    expect(substituted.comparable).toBe(false)
    expect(substituted.promotable).toBe(false)
    expect(substituted.incomparabilityReasons).toContain('SUBSTITUTED_CASES')

    // 7. Negative: Duplicate case IDs -> DUPLICATE_CASE_IDS, not promotable
    const duplicateIds = evaluatePredictions({
      candidateId: 'ckpt-dup',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'ckpt-dup', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 80, costUsd: 0.002 },
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 85, costUsd: 0.002 },
      ],
    })
    expect(duplicateIds.verdict).toBe('inconclusive')
    expect(duplicateIds.comparable).toBe(false)
    expect(duplicateIds.promotable).toBe(false)
    expect(duplicateIds.incomparabilityReasons).toContain('DUPLICATE_CASE_IDS')

    // 8. Negative: Empty set -> EMPTY_SUITE, not promotable
    const emptyEval = evaluatePredictions({
      candidateId: 'ckpt-empty',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases,
      predictions: [],
    })
    expect(emptyEval.verdict).toBe('inconclusive')
    expect(emptyEval.comparable).toBe(false)
    expect(emptyEval.promotable).toBe(false)
    expect(emptyEval.incomparabilityReasons).toContain('EMPTY_SUITE')

    // 9. Negative: Missing scoringVersion or mismatched scoringVersion -> not comparable, not promotable
    const missingScoringVer = evaluatePredictions({
      candidateId: 'ckpt-nover',
      suite: 'golden-v1',
      spec,
      scoringVersion: null,
      baseline: baseline2Cases,
      canaryIds: ['canary-A'],
      runConfig: { checkpoint: 'ckpt-nover', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 80, costUsd: 0.002 },
        { caseId: 'c2', completion: okViolation, groundTruth: gtViolation, latencyMs: 85, costUsd: 0.002 },
      ],
    })
    expect(missingScoringVer.verdict).toBe('inconclusive')
    expect(missingScoringVer.comparable).toBe(false)
    expect(missingScoringVer.promotable).toBe(false)
    expect(missingScoringVer.incomparabilityReasons).toContain('MISSING_SCORING_VERSION')

    const mismatchedScoringVer = compareMlEvalReports(baseline2Cases, {
      ...trueImprovement,
      scoringVersion: 'ml-verifier-v2',
    }, { testedVariable: 'checkpoint' })
    expect(mismatchedScoringVer.comparable).toBe(false)
    expect(mismatchedScoringVer.promotable).toBe(false)
    expect(mismatchedScoringVer.incomparabilityReasons).toContain('SCORING_VERSION_MISMATCH')

    // 10. Negative: Canary swap -> CANARY_IDENTITY_MISMATCH, not promotable
    const canarySwap = evaluatePredictions({
      candidateId: 'ckpt-canary-swap',
      suite: 'golden-v1',
      spec,
      baseline: baseline2Cases,
      canaryIds: ['canary-B'],
      runConfig: { checkpoint: 'ckpt-canary-swap', quant: 'fp16', temp: 0 },
      testedVariable: 'checkpoint',
      predictions: [
        { caseId: 'c1', completion: okCompliant, groundTruth: gtCompliant, latencyMs: 80, costUsd: 0.002 },
        { caseId: 'c2', completion: okViolation, groundTruth: gtViolation, latencyMs: 85, costUsd: 0.002 },
      ],
    })
    expect(canarySwap.verdict).toBe('inconclusive')
    expect(canarySwap.comparable).toBe(false)
    expect(canarySwap.promotable).toBe(false)
    expect(canarySwap.incomparabilityReasons).toContain('CANARY_IDENTITY_MISMATCH')

    // 11. Negative: Mismatched scoring rules / thresholds or multi-variable runConfig change -> not promotable
    const mismatchedRules = compareMlEvalReports(
      baseline2Cases,
      { ...trueImprovement, thresholds: { ...trueImprovement.thresholds, minFormatValidityRate: 0.5 } },
      { testedVariable: 'checkpoint' },
    )
    expect(mismatchedRules.comparable).toBe(false)
    expect(mismatchedRules.promotable).toBe(false)
    expect(mismatchedRules.incomparabilityReasons).toContain('SCORING_RULES_MISMATCH')

    const multiVarDiff = compareMlEvalReports(
      baseline2Cases,
      { ...trueImprovement, runConfig: { checkpoint: 'ckpt-improved', quant: 'fp8', temp: 0 } },
      { testedVariable: 'checkpoint' },
    )
    expect(multiVarDiff.comparable).toBe(false)
    expect(multiVarDiff.promotable).toBe(false)
    expect(multiVarDiff.incomparabilityReasons).toContain('RUN_CONFIG_MISMATCH')
    expect(multiVarDiff.incomparabilityReasons).toContain('MULTIPLE_VARIABLES_CHANGED')
  })
})

describe('4. A4 Human Approval Guardrail & Single-Canary Mutex (train.ts)', () => {
  const validApproval = {
    approvedBy: 'maintainer@aisaas.dev',
    approvalToken: 'appr-tok-20261219-xyz',
    approvedAt: '2026-12-19T13:00:00Z',
    action: 'ml_training_over_budget_or_full_promote' as const,
  }

  const loopCtx = {
    projectId: 'dtcshield',
    env: 'production' as const,
    ticketId: 'TK-301',
    runId: 'run-301',
    attemptId: 'att-301-1',
    agentId: 'ml-trainer-01',
    modelProfileId: 'qwen3.5-4b',
    graphNodeIds: ['model:dtc-compliance-l1'],
    nowIso: '2026-12-19T13:05:00Z',
  }

  it('enforces A4 human approval for over-budget GPU training and full 100% production promotion', async () => {
    expect(ALWAYS_REQUIRE_HUMAN).toContain('ml_training_over_budget_or_full_promote')

    // Within budget -> accepted without human approval
    const withinBudget = planTrainingJob({
      projectId: 'dtcshield',
      env: 'sandbox',
      stage: 'sft',
      baseModel: 'qwen3.5-4b',
      configPath: 'train_configs/sft.yaml',
      datasetDigest: 'sha256-ds-1',
      estimatedGpuHours: 2,
      gpuHourlyRateUsd: 1.5,
      budgetCapUsd: 10,
      loopContext: loopCtx,
    })
    expect(withinBudget.status).toBe('accepted')
    expect(withinBudget.exitCode).toBe(EXIT_CODES.OK)
    expect(LoopLogEntrySchema.safeParse(withinBudget.loopLog).success).toBe(true)
    expect(withinBudget.loopLog?.workflow_id).toBe('aisaaskit-ml-loop')
    expect(withinBudget.loopLog?.command).toContain('aisaaskit ml model train')

    // Over budget -> BLOCKED even if autonomyLevel is A3!
    const overBudgetBlocked = planTrainingJob({
      projectId: 'dtcshield',
      env: 'production',
      stage: 'grpo',
      baseModel: 'qwen3.5-4b',
      configPath: 'train_configs/grpo.yaml',
      datasetDigest: 'sha256-ds-1',
      estimatedGpuHours: 12,
      gpuHourlyRateUsd: 2.5,
      budgetCapUsd: 15,
      autonomyLevel: 'A3',
      loopContext: loopCtx,
    })
    expect(overBudgetBlocked.status).toBe('blocked')
    expect(overBudgetBlocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(overBudgetBlocked.requiresHumanApproval).toBe(true)
    expect(overBudgetBlocked.a4Action).toBe('ml_training_over_budget_or_full_promote')
    expect(overBudgetBlocked.loopLog?.failure_category).toBe('permission_or_budget_blocked')

    // Over budget WITH valid A4 human approval -> accepted
    const overBudgetApproved = planTrainingJob({
      projectId: 'dtcshield',
      env: 'production',
      stage: 'grpo',
      baseModel: 'qwen3.5-4b',
      configPath: 'train_configs/grpo.yaml',
      datasetDigest: 'sha256-ds-1',
      estimatedGpuHours: 12,
      gpuHourlyRateUsd: 2.5,
      budgetCapUsd: 15,
      humanApproval: validApproval,
    })
    expect(overBudgetApproved.status).toBe('accepted')
    expect(overBudgetApproved.exitCode).toBe(EXIT_CODES.OK)

    // Quantization checks eval gate
    const qBlocked = planQuantization({
      candidateId: 'ckpt-042',
      baseParamBillions: 4,
      format: 'fp8',
      evalVerdict: 'failed',
    })
    expect(qBlocked.status).toBe('blocked')
    expect(qBlocked.exitCode).toBe(EXIT_CODES.GATE_FAILED)

    const qOk = planQuantization({
      candidateId: 'ckpt-042',
      baseParamBillions: 4,
      format: 'fp8',
      evalVerdict: 'passed',
    })
    expect(qOk.status).toBe('accepted')
    expect(qOk.artifactTag).toBe('ckpt-042-fp8')

    // Full 100% production promote without A4 approval -> BLOCKED (even on A3!)
    const promoteBlocked = await planRoutePromote({
      projectId: 'dtcshield',
      env: 'production',
      action: 'promote',
      candidateId: 'ckpt-042-fp8',
      evalVerdict: 'passed',
      autonomyLevel: 'A3',
      loopContext: loopCtx,
    })
    expect(promoteBlocked.status).toBe('blocked')
    expect(promoteBlocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(promoteBlocked.a4Action).toBe('ml_training_over_budget_or_full_promote')

    // Full 100% production promote WITH A4 approval -> completed
    const promoteOk = await planRoutePromote({
      projectId: 'dtcshield',
      env: 'production',
      action: 'promote',
      candidateId: 'ckpt-042-fp8',
      evalVerdict: 'passed',
      humanApproval: validApproval,
    })
    expect(promoteOk.status).toBe('completed')
    expect(promoteOk.trafficPct).toBe(100)
  })

  it('enforces single-canary-per-site mutex (canary_mutex) and blocks concurrent second canary', async () => {
    let nowMs = Date.parse('2026-12-19T13:00:00Z')
    const mutex = new InMemoryCanaryMutex({ now: () => nowMs })

    // First canary (e.g., an active growth experiment or SDK canary) holds canary_mutex on dtcshield:production
    const firstLock = await mutex.acquire({
      lock_key: buildCanaryMutexKey('dtcshield', 'production'),
      kind: 'canary_mutex',
      project_id: 'dtcshield',
      env: 'production',
      holder_runner_id: 'runner-growth-01',
      holder_agent_id: 'growth-experiment-pricing',
      ttl_seconds: 1800,
      force_takeover: false,
    })
    expect(firstLock.acquired).toBe(true)

    // Concurrent ML canary deploy on the SAME site+env MUST BE BLOCKED
    const blockedMlCanary = await planCanaryDeploy(
      {
        projectId: 'dtcshield',
        env: 'production',
        candidateId: 'ckpt-042-fp8',
        target: 'modal-vllm',
        canaryPct: 10,
        evalVerdict: 'passed',
        holderRunnerId: 'runner-ml-01',
        holderAgentId: 'ml-canary-agent',
        loopContext: loopCtx,
      },
      mutex,
    )
    expect(blockedMlCanary.status).toBe('blocked')
    expect(blockedMlCanary.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    expect(blockedMlCanary.blocker).toBe('canary_mutex_held')
    expect(blockedMlCanary.existingLease?.holder_agent_id).toBe('growth-experiment-pricing')
    expect(blockedMlCanary.loopLog?.phase).toBe('arbitrate')
    expect(blockedMlCanary.loopLog?.command).toContain('aisaaskit ml model deploy')

    // Release first canary -> ML canary can now acquire mutex with strictly increasing fencing_token
    if (firstLock.acquired) {
      await mutex.release(buildCanaryMutexKey('dtcshield', 'production'), firstLock.lease.lease_id)
    }

    const activeMlCanary = await planCanaryDeploy(
      {
        projectId: 'dtcshield',
        env: 'production',
        candidateId: 'ckpt-042-fp8',
        target: 'modal-vllm',
        canaryPct: 10,
        evalVerdict: 'passed',
        holderRunnerId: 'runner-ml-01',
        holderAgentId: 'ml-canary-agent',
      },
      mutex,
    )
    expect(activeMlCanary.status).toBe('accepted')
    expect(activeMlCanary.lockLease?.fencing_token).toBe(2)

    // Second ML canary while first ML canary is active -> BLOCKED
    const secondMlCanary = await planCanaryDeploy(
      {
        projectId: 'dtcshield',
        env: 'production',
        candidateId: 'ckpt-043-fp8',
        target: 'modal-vllm',
        canaryPct: 20,
        evalVerdict: 'passed',
        holderRunnerId: 'runner-ml-02',
        holderAgentId: 'ml-canary-agent-2',
      },
      mutex,
    )
    expect(secondMlCanary.status).toBe('blocked')
    expect(secondMlCanary.blocker).toBe('canary_mutex_held')

    // Rollback releases canary_mutex cleanly
    const rolledBack = await planRoutePromote(
      {
        projectId: 'dtcshield',
        env: 'production',
        action: 'rollback',
        baselineModelId: 'qwen-30b-teacher',
        activeCanaryLeaseId: activeMlCanary.lockLease!.lease_id,
      },
      mutex,
    )
    expect(rolledBack.releasedCanaryMutex).toBe(true)
    expect(await mutex.getActiveLease(buildCanaryMutexKey('dtcshield', 'production'))).toBeNull()

    // TTL expiration also frees mutex automatically
    await mutex.acquire({
      lock_key: buildCanaryMutexKey('dtcshield', 'sandbox'),
      kind: 'canary_mutex',
      project_id: 'dtcshield',
      env: 'sandbox',
      holder_runner_id: 'r1',
      holder_agent_id: 'a1',
      ttl_seconds: 60,
      force_takeover: false,
    })
    nowMs += 61_000
    expect(await mutex.getActiveLease(buildCanaryMutexKey('dtcshield', 'sandbox'))).toBeNull()
  })
})

describe('5. 4-Tier Vertical ML Routing & Cost Savings (route.ts)', () => {
  it('executes L0 -> L1 (+ 1-shot guardrail reflexion & DPO pair) -> L1.5 (conf < 0.85 escalate) -> L2 and records cost savings', async () => {
    const spec = await loadDtcFixture()

    const router = new FourTierMlRouter({
      projectId: 'dtcshield',
      env: 'production',
      spec,
      l1ConfidenceThreshold: 0.85,
      l15ConfidenceThreshold: 0.85,
      baselineL2ReferenceCostUsd: 0.015,
      models: {
        l1: { provider: 'modal-vllm', model: 'qwen3.5-4b-text-lora-fp8', tier: 'L1' },
        l1_5: { provider: 'modal-vllm', model: 'qwen3.5-4b-vlm-lora-fp8', tier: 'L1.5' },
        l2: { provider: 'openrouter', model: 'qwen3-32b-teacher', tier: 'L2' },
      },
      invokeL1: async ({ request, feedback }) => {
        if (request.operationId === 'op-l1-reflexion') {
          if (!feedback) {
            return {
              outputText: 'This supplement cures anxiety quickly.',
              confidence: 0.92,
              tokensIn: 300,
              tokensOut: 40,
              costUsd: 0.0005,
              latencyMs: 95,
            }
          }
          return {
            outputText: 'Supports a calm evening routine and everyday balance.',
            confidence: 0.94,
            tokensIn: 360,
            tokensOut: 42,
            costUsd: 0.0006,
            latencyMs: 105,
          }
        }
        return {
          outputText: 'Supports everyday digestive comfort.',
          confidence: 0.93,
          tokensIn: 280,
          tokensOut: 35,
          costUsd: 0.0004,
          latencyMs: 85,
        }
      },
      invokeL1_5: async ({ request }) => {
        if (request.operationId === 'op-vlm-lowconf') {
          return {
            outputText: 'Uncertain label text',
            confidence: 0.62, // < 0.85 -> MUST escalate to L2!
            tokensIn: 600,
            tokensOut: 60,
            costUsd: 0.0012,
            latencyMs: 210,
          }
        }
        return {
          outputText: 'Packaging panel compliant with DSHEA disclaimer visible.',
          confidence: 0.91,
          tokensIn: 580,
          tokensOut: 55,
          costUsd: 0.0011,
          latencyMs: 195,
        }
      },
      invokeL2: async () => ({
        outputText: 'Teacher audit: compliant structure/function phrasing confirmed.',
        confidence: 0.98,
        tokensIn: 1200,
        tokensOut: 150,
        costUsd: 0.015,
        latencyMs: 1150,
      }),
    })

    // 1) L0 deterministic short-circuit ($0, <5ms)
    const rL0 = await router.route({
      operationId: 'op-l0-hit',
      actorKey: 'user:u1',
      feature: 'textScan',
      prompt: 'Audit storefront copy',
      text: 'This magic pill cures cancer and diabetes overnight.',
      surface: 'above_the_fold',
      allowL0ShortCircuit: true,
    })
    expect(rL0.tier).toBe('L0')
    expect(rL0.totalCostUsd).toBe(0)
    expect(rL0.totalLatencyMs).toBeLessThan(5)
    expect(rL0.l0Eval.findings.some((f) => f.rule_id === 'FDA_DISEASE_CLAIM')).toBe(true)

    // 2) L1 clean resolution
    const rL1Clean = await router.route({
      operationId: 'op-l1-clean',
      actorKey: 'user:u1',
      feature: 'rewriteClaim',
      prompt: 'Rewrite bloating copy safely',
      text: 'Daily fiber for gentle gut routine',
      surface: 'body_copy',
    })
    expect(rL1Clean.tier).toBe('L1')
    expect(rL1Clean.reflexionRetried).toBe(false)
    expect(rL1Clean.dpoPair).toBeNull()

    // 3) L1 1-shot guardrail reflexion retry + DPO pair capture
    const rL1Reflex = await router.route({
      operationId: 'op-l1-reflexion',
      actorKey: 'user:u1',
      feature: 'rewriteClaim',
      prompt: 'Rewrite stress copy safely',
      text: 'Evening calm blend',
      surface: 'ad_script',
    })
    expect(rL1Reflex.tier).toBe('L1')
    expect(rL1Reflex.reflexionRetried).toBe(true)
    expect(rL1Reflex.guardrailPassed).toBe(true)
    expect(rL1Reflex.outputText).toBe('Supports a calm evening routine and everyday balance.')
    expect(rL1Reflex.usageRecords).toHaveLength(2)
    expect(rL1Reflex.usageRecords[0].guardrail_passed).toBe(false)
    expect(rL1Reflex.usageRecords[1].guardrail_passed).toBe(true)
    expect(rL1Reflex.dpoPair).not.toBeNull()
    expect(rL1Reflex.dpoPair?.rejected).toContain('cures')
    expect(rL1Reflex.dpoPair?.chosen).toBe('Supports a calm evening routine and everyday balance.')
    expect(rL1Reflex.dpoPair?.violations).toContain('forbidden_term:cures')

    // 4) L1.5 4B VLM high-confidence resolution
    const rL15 = await router.route({
      operationId: 'op-vlm-ok',
      actorKey: 'user:u1',
      feature: 'labelAudit',
      prompt: 'Audit front label artwork',
      text: 'Front label image OCR',
      surface: 'label_artwork',
      hasVisualInput: true,
    })
    expect(rL15.tier).toBe('L1.5')
    expect(rL15.escalations).toEqual(['L0'])

    // 5) L1.5 low confidence (< 0.85) escalates to L2 teacher
    const rL2 = await router.route({
      operationId: 'op-vlm-lowconf',
      actorKey: 'user:u1',
      feature: 'videoAudit',
      prompt: 'Audit multi-frame video claim',
      text: 'Complex visual metaphor',
      surface: 'ad_script',
      hasVisualInput: true,
    })
    expect(rL2.tier).toBe('L2')
    expect(rL2.escalations).toEqual(['L0', 'L1.5'])
    expect(rL2.teacherDistillationEligible).toBe(true)

    // Verify ALL emitted UsageCostRecords conform to frozen @aisaaskit/core contract
    const allUsage = router.getUsageRecords()
    expect(allUsage).toHaveLength(7) // 1(L0) + 1(L1) + 2(L1 reflex) + 1(L1.5) + 2(L1.5->L2)
    for (const rec of allUsage) {
      expect(UsageCostRecordSchema.safeParse(rec).success).toBe(true)
    }

    // Verify cost savings stats vs all-L2 baseline
    const stats = router.getStats()
    expect(stats.totalRequests).toBe(5)
    expect(stats.tierCounts).toEqual({ L0: 1, L1: 2, 'L1.5': 1, L2: 1 })
    expect(stats.reflexionRetries).toBe(1)
    expect(stats.dpoPairsCaptured).toBe(1)
    expect(stats.allL2BaselineCostUsd).toBeCloseTo(0.075, 5)
    expect(stats.totalActualCostUsd).toBeLessThan(0.02)
    expect(stats.costSavingsPct).toBeGreaterThan(70)
  })

  it('escalates L1 to L2 when 1-shot reflexion retry still violates guardrail and preserves rejected-only DPO pair', async () => {
    const spec = await loadDtcFixture()
    const router = new FourTierMlRouter({
      projectId: 'dtcshield',
      env: 'sandbox',
      spec,
      models: {
        l1: { provider: 'modal-vllm', model: 'qwen3.5-4b-text-lora', tier: 'L1' },
        l1_5: { provider: 'modal-vllm', model: 'qwen3.5-4b-vlm-lora', tier: 'L1.5' },
        l2: { provider: 'openrouter', model: 'qwen3-32b-teacher', tier: 'L2' },
      },
      invokeL1: async () => ({
        // Stubbornly emits forbidden term even after feedback
        outputText: 'Our miracle cure treats every issue.',
        confidence: 0.9,
        tokensIn: 200,
        tokensOut: 30,
        costUsd: 0.0005,
        latencyMs: 90,
      }),
      invokeL2: async () => ({
        outputText: 'Supports daily comfort as part of a balanced routine.',
        confidence: 0.99,
        tokensIn: 1000,
        tokensOut: 80,
        costUsd: 0.015,
        latencyMs: 900,
      }),
    })

    const res = await router.route({
      operationId: 'op-l1-double-fail',
      actorKey: 'user:u2',
      feature: 'rewriteClaim',
      prompt: 'Rewrite stubborn claim',
      text: 'Tough claim copy',
      surface: 'body_copy',
    })
    expect(res.tier).toBe('L2')
    expect(res.escalations).toEqual(['L0', 'L1'])
    expect(res.reflexionRetried).toBe(true)
    expect(res.guardrailPassed).toBe(true)
    expect(res.teacherDistillationEligible).toBe(true)
    expect(res.usageRecords).toHaveLength(3)
    expect(res.dpoPair).not.toBeNull()
    expect(res.dpoPair?.chosen).toBeNull()
  })
})
