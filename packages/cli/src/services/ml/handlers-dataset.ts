import * as cp from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { canonicalJson, sha256Hex } from '@aisaaskit/core'
import { EXIT_CODES, type CliEnvelope } from '@aisaaskit/contracts'
import {
  ProdTraceSchema,
  SitePrivacyPolicySchema,
  auditDataset,
  curateDataset,
  exportProdTraces,
  redactPii,
  type CuratedDataset,
  type DpoPreferencePair,
  type ExportedDatasetRecord,
  type FlywheelSampleClass,
  type ProdTrace,
  type SitePrivacyPolicy,
} from './dataset.js'
import { computeSpecDigest, type DomainRuleSpec } from './sync-spec.js'
import {
  InvalidArgsError,
  computeLabelDistribution,
  createSeededRng,
  errEnvelope,
  formatZodError,
  getBooleanFlag,
  getNumberFlag,
  getRawFlag,
  getStringFlag,
  loadDomainSpecInput,
  loadJsonOrJsonlValue,
  loadJsonValue,
  normalizeBboxTuple,
  okEnvelope,
  resolveRuleLabelClass,
  writeJsonFile,
  writeJsonlFile,
  type MlExecuteContext,
} from './helpers.js'

function parseSinceCutoffMs(since: string, nowMs: number = Date.now()): number {
  const trimmed = since.trim()
  const relMatch = /^(\d+)\s*([smhdw])$/i.exec(trimmed)
  if (relMatch) {
    const amount = Number(relMatch[1])
    const unit = relMatch[2].toLowerCase()
    const unitMs: Record<string, number> = {
      s: 1_000,
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
      w: 7 * 86_400_000,
    }
    return nowMs - amount * unitMs[unit]
  }
  const parsed = Date.parse(trimmed)
  if (Number.isFinite(parsed)) {
    return parsed
  }
  throw new InvalidArgsError(
    `Invalid --since value "${since}". Expected a lookback window (e.g. "30d", "24h") or ISO date/datetime.`,
  )
}

export async function handleDatasetExport(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const from = getStringFlag(flags, 'from')
  if (!from) {
    throw new InvalidArgsError(
      'Missing required flag --from (e.g. --from prod-traces --traces <path.json>).',
    )
  }

  const redactPiiFlag = getBooleanFlag(flags, 'redactPii', 'redact-pii')
  if (redactPiiFlag === false) {
    throw new InvalidArgsError(
      'Flag --redact-pii cannot be disabled: deterministic PII redaction is mandatory for ML dataset exports.',
      'Remove --redact-pii=false or pass --redact-pii.',
    )
  }

  const rawTracesInput = getRawFlag(flags, 'traces', 'input') ?? (from !== 'prod-traces' ? from : undefined)
  if (rawTracesInput === undefined) {
    throw new InvalidArgsError(
      'Missing production traces input: pass --traces <path-to-traces.json> (or provide traces array programmatically).',
    )
  }

  const loaded = await loadJsonValue(rawTracesInput, cwd, 'traces')
  let traces: ProdTrace[]
  let embeddedPolicy: SitePrivacyPolicy | undefined
  if (Array.isArray(loaded)) {
    traces = loaded as ProdTrace[]
  } else if (loaded && typeof loaded === 'object' && Array.isArray((loaded as Record<string, unknown>).traces)) {
    const obj = loaded as { traces: ProdTrace[]; policy?: SitePrivacyPolicy }
    traces = obj.traces
    embeddedPolicy = obj.policy
  } else {
    throw new InvalidArgsError(
      'Traces JSON must be an array of ProdTrace or an object with a "traces" array.',
    )
  }

  const rawPolicyFlag = getRawFlag(flags, 'policy')
  let policy: SitePrivacyPolicy
  if (rawPolicyFlag !== undefined) {
    policy = (await loadJsonValue(rawPolicyFlag, cwd, 'policy')) as SitePrivacyPolicy
  } else if (embeddedPolicy) {
    policy = embeddedPolicy
  } else {
    const siteId = getStringFlag(flags, 'project', 'app', 'projectId', 'project-id', 'siteId', 'site-id') ?? ctx.app
    if (!siteId) {
      throw new InvalidArgsError(
        'Missing privacy policy: pass --policy <path-to-policy.json> or --project <projectId>.',
      )
    }
    const trainingOptIn = getBooleanFlag(flags, 'trainingOptIn', 'training-opt-in') ?? false
    policy = {
      siteId,
      privacyConsent: { trainingOptIn },
    }
  }

  const parsedPolicy = SitePrivacyPolicySchema.safeParse(policy)
  if (!parsedPolicy.success) {
    throw new InvalidArgsError(
      formatZodError(parsedPolicy.error, 'Invalid privacy policy input'),
      'Provide --policy <path.json> with { siteId, privacyConsent: { trainingOptIn } } or pass --project <projectId> --training-opt-in.',
    )
  }
  for (let i = 0; i < traces.length; i++) {
    const parsedTrace = ProdTraceSchema.safeParse(traces[i])
    if (!parsedTrace.success) {
      throw new InvalidArgsError(
        formatZodError(parsedTrace.error, `Invalid trace entry at traces[${i}]`),
        'Each trace requires traceId, siteId, occurredAt (ISO datetime), tier (L0|L1|L1.5|L2), prompt, inputText, and outputText.',
      )
    }
  }

  const sinceFlag = getStringFlag(flags, 'since')
  let filteredTraces = traces
  if (sinceFlag !== undefined) {
    const cutoffMs = parseSinceCutoffMs(sinceFlag)
    filteredTraces = traces.filter((t) => {
      const ts = Date.parse(t.occurredAt)
      return Number.isFinite(ts) && ts >= cutoffMs
    })
  }

  const confidenceThreshold = getNumberFlag(flags, 'confidenceThreshold', 'confidence-threshold')
  const exported = exportProdTraces(filteredTraces, parsedPolicy.data, {
    ...(confidenceThreshold !== undefined ? { confidenceThreshold } : {}),
  })

  const datasetDigest = sha256Hex(
    canonicalJson({ records: exported.records, dpoPairs: exported.dpoPairs }),
  )
  const label_distribution = computeLabelDistribution(exported.records)
  const sample_preview = exported.records.slice(0, 3)

  const outFlag = getStringFlag(flags, 'out')
  if (outFlag) {
        const outputPath = path.resolve(cwd, outFlag)
    if (!dryRun) {
      await writeJsonFile(outputPath, {
        ...exported,
        datasetDigest,
      })
    }
    return okEnvelope(commandId, {
      out_path: outputPath,
      outputPath,
      kept: exported.stats.kept,
      exportedCount: exported.stats.kept,
      dpoPairs: exported.stats.dpoPairsExtracted,
      dpoPairCount: exported.stats.dpoPairsExtracted,
      droppedByReason: exported.stats.droppedByReason,
      droppedCounts: exported.stats.droppedByReason,
      totalPiiRedactions: exported.stats.totalPiiRedactions,
      redactionCount: exported.stats.totalPiiRedactions,
      total: exported.stats.total,
      extractedByClass: exported.stats.extractedByClass,
      datasetDigest,
      label_distribution,
      sample_preview,
    })
  }

  return okEnvelope(commandId, {
    kept: exported.stats.kept,
    exportedCount: exported.stats.kept,
    dpoPairs: exported.stats.dpoPairsExtracted,
    dpoPairCount: exported.stats.dpoPairsExtracted,
    droppedByReason: exported.stats.droppedByReason,
    droppedCounts: exported.stats.droppedByReason,
    totalPiiRedactions: exported.stats.totalPiiRedactions,
    redactionCount: exported.stats.totalPiiRedactions,
    total: exported.stats.total,
    extractedByClass: exported.stats.extractedByClass,
    datasetDigest,
    label_distribution,
    records: exported.records,
    dpoPairItems: exported.dpoPairs,
    outputPath: null,
  })
}

export async function handleDatasetSynth(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
): Promise<CliEnvelope<unknown>> {
  const generator = getStringFlag(flags, 'generator')
  if (!generator) {
    throw new InvalidArgsError('Missing required flag --generator.')
  }
  const count = getNumberFlag(flags, 'count')
  if (count === undefined || !Number.isInteger(count) || count < 1) {
    throw new InvalidArgsError('Flag --count must be a positive integer >= 1.')
  }
  const seed = getNumberFlag(flags, 'seed') ?? 42
  if (!Number.isInteger(seed)) {
    throw new InvalidArgsError('Flag --seed must be an integer.')
  }

  const rawSpec = getRawFlag(flags, 'spec')
  let spec: DomainRuleSpec | null = null
  let specDigest: string | null = null
  if (rawSpec !== undefined) {
    spec = await loadDomainSpecInput(rawSpec, cwd)
    specDigest = computeSpecDigest(spec)
  }

    const resolvedCwd = path.resolve(cwd)
  const resolvedGenerator = path.resolve(resolvedCwd, generator)
  const isScriptFile =
    /\.(py|mjs|js)$/i.test(resolvedGenerator) && fs.existsSync(resolvedGenerator)

  const surfaces = spec?.surfaces ?? ['text', 'payload']
  const citations = spec ? Object.keys(spec.valid_citations) : ['SYNTH-001']
  const rules = spec?.rules ?? []

  let samples: Array<
    ExportedDatasetRecord & { bbox_norm: [number, number, number, number] }
  >
  let executedScript = false

  if (isScriptFile) {
    const realCwd = fs.realpathSync(resolvedCwd)
    const realGenerator = fs.realpathSync(resolvedGenerator)
    const relGenerator = path.relative(realCwd, realGenerator)
    if (relGenerator === '' || relGenerator.startsWith('..') || path.isAbsolute(relGenerator)) {
      throw new InvalidArgsError(
        `Generator script "${generator}" resolves outside workspace "${realCwd}".`,
        'Place generator scripts inside the active workspace directory.',
      )
    }
    executedScript = true
        const runnerBin = /\.py$/i.test(realGenerator) ? 'python3' : 'node'
    const scriptArgs = [
      realGenerator,
      '--count',
      String(count),
      '--seed',
      String(seed),
      ...(typeof rawSpec === 'string' ? ['--spec', String(rawSpec)] : []),
    ]
    const stdout = cp.execFileSync(runnerBin, scriptArgs, {
      cwd: realCwd,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 60_000,
    })

    let parsedOut: unknown
    try {
      parsedOut = JSON.parse(stdout) as unknown
    } catch (err) {
      throw new Error(
        `Failed to parse JSON output from generator script "${generator}": ${(err as Error).message}`,
      )
    }

    const rawItems: unknown[] | null = Array.isArray(parsedOut)
      ? parsedOut
      : parsedOut &&
          typeof parsedOut === 'object' &&
          Array.isArray((parsedOut as Record<string, unknown>).records)
        ? ((parsedOut as { records: unknown[] }).records)
        : parsedOut &&
            typeof parsedOut === 'object' &&
            Array.isArray((parsedOut as Record<string, unknown>).samples)
          ? ((parsedOut as { samples: unknown[] }).samples)
          : null

    if (!rawItems) {
      throw new Error(
        `Generator script "${generator}" must write a JSON array of samples to stdout.`,
      )
    }

    samples = rawItems.map((rawItem, idx) => {
      const item =
        rawItem && typeof rawItem === 'object'
          ? (rawItem as Record<string, unknown>)
          : {}
      const surface =
        typeof item.surface === 'string' && item.surface.trim().length > 0
          ? item.surface.trim()
          : surfaces[idx % surfaces.length]
      const rawPromptStr =
        typeof item.prompt === 'string' && item.prompt.trim().length > 0
          ? item.prompt
          : `Audit ${surface} sample #${idx + 1} via ${generator}`
      const rawInputStr =
        typeof item.inputText === 'string'
          ? item.inputText
          : typeof item.input_text === 'string'
            ? item.input_text
            : typeof item.text === 'string'
              ? item.text
              : `Synthetic sample #${idx + 1} on ${surface}`
      const rawOutputStr =
        typeof item.outputText === 'string'
          ? item.outputText
          : typeof item.output_text === 'string'
            ? item.output_text
            : typeof item.output === 'string'
              ? item.output
              : `Compliant rewrite for sample #${idx + 1}`

      const redPrompt = redactPii(rawPromptStr)
      const redInput = redactPii(rawInputStr)
      const redOutput = redactPii(rawOutputStr)
      const piiRedactionsCount =
        redPrompt.totalRedactions + redInput.totalRedactions + redOutput.totalRedactions

      const contentHash = sha256Hex(
        canonicalJson({
          prompt: redPrompt.redacted.trim().toLowerCase(),
          inputText: redInput.redacted.trim().toLowerCase(),
          surface,
        }),
      )

      const itemCitations = Array.isArray(item.citations)
        ? item.citations.map((c) => String(c))
        : typeof item.citation_code === 'string'
          ? [item.citation_code]
          : [citations[idx % citations.length]]

      const sampleClass: FlywheelSampleClass =
        item.sampleClass === 'low_confidence_escalation' ||
        item.sampleClass === 'l2_teacher_distillation' ||
        item.sampleClass === 'guardrail_dpo_pair'
          ? item.sampleClass
          : 'l2_teacher_distillation'

      return {
        recordId:
          typeof item.recordId === 'string' && item.recordId.trim().length > 0
            ? item.recordId
            : `synth:${seed}:${idx + 1}`,
        contentHash,
        sampleClass,
        labelClass:
          typeof item.labelClass === 'string' && item.labelClass.trim().length > 0
            ? item.labelClass
            : typeof item.label === 'string' && item.label.trim().length > 0
              ? item.label
              : typeof item.category === 'string' && item.category.trim().length > 0
                ? item.category
                : 'synthetic',
        surface,
        prompt: redPrompt.redacted,
        inputText: redInput.redacted,
        outputText: redOutput.redacted,
        citations: itemCitations,
        bbox_norm: normalizeBboxTuple(item.bbox_norm),
        sourceTraceId:
          typeof item.sourceTraceId === 'string' && item.sourceTraceId.trim().length > 0
            ? item.sourceTraceId
            : `synth-script-${seed}-${idx + 1}`,
        piiRedactionsCount,
      }
    })
  } else {
    const rng = createSeededRng(seed)
    samples = Array.from({ length: count }, (_, idx) => {
      const surface = surfaces[idx % surfaces.length]
      const rule = rules.length > 0 ? rules[idx % rules.length] : null
      const citationCode = rule?.citation_code ?? citations[idx % citations.length]
      const x1 = Math.floor(rng() * 500)
      const y1 = Math.floor(rng() * 500)
      const x2 = Math.min(1000, x1 + 50 + Math.floor(rng() * 450))
      const y2 = Math.min(1000, y1 + 50 + Math.floor(rng() * 450))
      const prompt = `Audit ${surface} sample #${idx + 1} via ${generator}`
      const inputText = rule
        ? `Synthetic ${rule.engine} sample on ${surface} referencing ${rule.id}`
        : `Synthetic sample #${idx + 1} on ${surface}`
      const outputText = redactPii(
        rule?.safe_rewrite ?? `Compliant rewrite for sample #${idx + 1}`,
      ).redacted
      const contentHash = sha256Hex(
        canonicalJson({
          prompt: prompt.toLowerCase(),
          inputText: inputText.toLowerCase(),
          surface,
        }),
      )
      return {
        recordId: `synth:${seed}:${idx + 1}`,
        contentHash,
        sampleClass: 'l2_teacher_distillation' as const,
        labelClass: resolveRuleLabelClass(rule),
        surface,
        prompt,
        inputText,
        outputText,
        citations: [citationCode],
        bbox_norm: [x1, y1, x2, y2] as [number, number, number, number],
        sourceTraceId: `synth-trace-${seed}-${idx + 1}`,
        piiRedactionsCount: 0,
      }
    })
  }

  const datasetDigest = sha256Hex(canonicalJson(samples))
  const label_distribution = computeLabelDistribution(samples)
  const sample_preview = samples.slice(0, 3)
  const outFlag = getStringFlag(flags, 'out')
  let outputPath: string | null = null
  if (outFlag) {
    outputPath = path.resolve(cwd, outFlag)
    if (!dryRun) {
      if (/\.jsonl$/i.test(outputPath)) {
        await writeJsonlFile(outputPath, samples)
      } else {
        await writeJsonFile(outputPath, {
          generator,
          executedScript,
          seed,
          specDigest,
          datasetDigest,
          records: samples,
        })
      }
    }
    return okEnvelope(commandId, {
      out_path: outputPath,
      outputPath,
      count: samples.length,
      generated: samples.length,
      generator,
      executedScript,
      seed,
      datasetDigest,
      specDigest,
      label_distribution,
      sample_preview,
    })
  }

  return okEnvelope(commandId, {
    generated: samples.length,
    count: samples.length,
    generator,
    executedScript,
    seed,
    outputPath: null,
    datasetDigest,
    specDigest,
    label_distribution,
    sample_preview,
    samples,
  })
}

export async function handleDatasetCurate(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
): Promise<CliEnvelope<unknown>> {
  const spec = await loadDomainSpecInput(getRawFlag(flags, 'spec'), cwd)
  const rawRecords = getRawFlag(flags, 'records', 'input', 'in', 'dataset')
  if (rawRecords === undefined) {
    throw new InvalidArgsError(
      'Missing dataset records input: provide --input <path-to-records.json> (or --in / --records / --dataset).',
    )
  }

  const loaded = await loadJsonOrJsonlValue(rawRecords, cwd, 'input')
  let records: ExportedDatasetRecord[]
  if (Array.isArray(loaded)) {
    records = loaded as ExportedDatasetRecord[]
  } else if (loaded && typeof loaded === 'object' && Array.isArray((loaded as Record<string, unknown>).records)) {
    records = (loaded as { records: ExportedDatasetRecord[] }).records
  } else {
    throw new InvalidArgsError(
      'Records JSON must be an array of ExportedDatasetRecord or an object with a "records" array.',
    )
  }

  const trainRatio = getNumberFlag(flags, 'trainRatio', 'train-ratio')
  const valRatio = getNumberFlag(flags, 'valRatio', 'val-ratio')
  const goldenRatio = getNumberFlag(flags, 'goldenRatio', 'golden-ratio')
  const maxImbalanceRatio = getNumberFlag(flags, 'maxImbalanceRatio', 'max-imbalance-ratio')
  const rejectForbiddenInOutputs = getBooleanFlag(
    flags,
    'rejectForbiddenInOutputs',
    'reject-forbidden-in-outputs',
  )

  const curated = curateDataset(records, {
    spec,
    ...(trainRatio !== undefined ? { trainRatio } : {}),
    ...(valRatio !== undefined ? { valRatio } : {}),
    ...(goldenRatio !== undefined ? { goldenRatio } : {}),
    ...(maxImbalanceRatio !== undefined ? { maxImbalanceRatio } : {}),
    ...(rejectForbiddenInOutputs !== undefined ? { rejectForbiddenInOutputs } : {}),
  })

  const outFlag = getStringFlag(flags, 'out')
  let outputPath: string | null = null
  const totalCount = curated.train.length + curated.val.length + curated.frozen_golden.length
  const sample_preview = [
    ...curated.train.slice(0, 2),
    ...curated.val.slice(0, 1),
    ...curated.frozen_golden.slice(0, 1),
  ].slice(0, 3)

  if (outFlag) {
        outputPath = path.resolve(cwd, outFlag)
    if (!dryRun) {
      await writeJsonFile(outputPath, curated)
    }
    return okEnvelope(commandId, {
      out_path: outputPath,
      outputPath,
      count: totalCount,
      trainCount: curated.train.length,
      valCount: curated.val.length,
      goldenCount: curated.frozen_golden.length,
      duplicatesRemoved: curated.duplicatesRemoved,
      leakageCheckPassed: curated.leakageCheckPassed,
      datasetDigest: curated.datasetDigest,
      rejectedCount: curated.rejectedSamples.length,
      rejectedSamples: curated.rejectedSamples.slice(0, 10),
      label_distribution: curated.classBalance.counts,
      classBalance: curated.classBalance,
      sample_preview,
    })
  }

  return okEnvelope(commandId, {
    count: totalCount,
    trainCount: curated.train.length,
    valCount: curated.val.length,
    goldenCount: curated.frozen_golden.length,
    duplicatesRemoved: curated.duplicatesRemoved,
    leakageCheckPassed: curated.leakageCheckPassed,
    datasetDigest: curated.datasetDigest,
    rejectedSamples: curated.rejectedSamples,
    label_distribution: curated.classBalance.counts,
    classBalance: curated.classBalance,
    sample_preview,
    outputPath: null,
    curated,
  })
}

export async function handleDatasetAudit(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
): Promise<CliEnvelope<unknown>> {
  const rawDataset = getRawFlag(flags, 'dataset')
  if (rawDataset === undefined) {
    throw new InvalidArgsError(
      'Missing required flag --dataset <path-to-curated-or-exported-dataset.json>.',
    )
  }
  const spec = await loadDomainSpecInput(getRawFlag(flags, 'spec'), cwd)
  const loaded = await loadJsonOrJsonlValue(rawDataset, cwd, 'dataset')

  let report: ReturnType<typeof auditDataset>

  if (Array.isArray(loaded)) {
    report = auditDataset(loaded as ExportedDatasetRecord[], spec)
  } else if (loaded && typeof loaded === 'object') {
    const obj = loaded as Record<string, unknown>
    const candidate =
      obj.curated && typeof obj.curated === 'object'
        ? (obj.curated as Record<string, unknown>)
        : obj

    if (
      Array.isArray(candidate.train) &&
      Array.isArray(candidate.val) &&
      Array.isArray(candidate.frozen_golden)
    ) {
      const normalized: CuratedDataset = {
        train: candidate.train as ExportedDatasetRecord[],
        val: candidate.val as ExportedDatasetRecord[],
        frozen_golden: candidate.frozen_golden as ExportedDatasetRecord[],
        duplicatesRemoved: Number(candidate.duplicatesRemoved ?? 0),
        rejectedSamples: Array.isArray(candidate.rejectedSamples)
          ? (candidate.rejectedSamples as CuratedDataset['rejectedSamples'])
          : [],
        classBalance: (candidate.classBalance as CuratedDataset['classBalance']) ?? undefined!,
        leakageCheckPassed: Boolean(candidate.leakageCheckPassed ?? true),
        datasetDigest: String(candidate.datasetDigest ?? ''),
      }
      report = auditDataset(normalized, spec)
    } else if (Array.isArray(obj.records)) {
      const dpoPairs = Array.isArray(obj.dpoPairs)
        ? (obj.dpoPairs as DpoPreferencePair[])
        : Array.isArray(obj.dpoPairItems)
          ? (obj.dpoPairItems as DpoPreferencePair[])
          : undefined
      report = auditDataset(
        {
          records: obj.records as ExportedDatasetRecord[],
          ...(dpoPairs ? { dpoPairs } : {}),
        },
        spec,
      )
    } else if (Array.isArray(obj.samples)) {
      report = auditDataset({ records: obj.samples as ExportedDatasetRecord[] }, spec)
    } else {
      throw new InvalidArgsError(
        'Dataset JSON must be a curated split object ({ train, val, frozen_golden }) or a raw exported dataset ({ records: [...] }, { samples: [...] }, or a top-level array of records).',
      )
    }
  } else {
    throw new InvalidArgsError(
      'Dataset JSON must be a curated split object ({ train, val, frozen_golden }) or a raw exported dataset ({ records: [...] }, { samples: [...] }, or a top-level array of records).',
    )
  }

  if (!report.passed) {
    return errEnvelope(commandId, {
      code: 'DATASET_AUDIT_FAILED',
      category: 'gate',
      reason: `Dataset audit failed (leakage=${report.leakageViolations}, residualPii=${report.residualPiiCount}, invalidCitations=${report.invalidCitationCount}, emptyOutputs=${report.emptyOutputCount}).`,
      exitCode: EXIT_CODES.GATE_FAILED,
      verdict: 'failed',
      data: report,
    })
  }

  return okEnvelope(commandId, report, 'passed')
}

