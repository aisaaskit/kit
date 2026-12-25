export * from './sync-spec.js'
export * from './dataset.js'
export * from './eval.js'
export * from './train.js'
export * from './route.js'
export * from './cloud-lock.js'
export * from './providers.js'

import {
  AisaasError,
  EXIT_CODES,
  canonicalJson,
  sha256Hex,
  type AutonomyLevel,
  type CliEnvelope,
  type CliStatus,
  type ExitCode,
  type TargetEnv,
  type Verdict,
} from '@aisaaskit/core'
import { ZodError } from 'zod'
import { DashboardCanaryMutexClient } from './cloud-lock.js'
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
import {
  ClaimAuditOutputSchema,
  evaluatePredictions,
  type EvalCaseInput,
  type EvalGateThresholds,
  type EvalMetricsSummary,
} from './eval.js'
import {
  CfWorkersAiAdapter,
  ModalAdapter,
  ModalStubGatewayError,
  TogetherAdapter,
  buildMlProvidersStatusReport,
  probeMlProviders,
  resolveMlProvidersConfig,
  toTogetherJsonl,
  type ResolvedMlProvidersConfig,
  type TogetherUploadFileResult,
} from './providers.js'
import { FourTierMlRouter, type MlRouteRequest, type TierModelInvoker } from './route.js'
import {
  computeSpecDigest,
  generateRuleBundles,
  parseDomainSpec,
  syncSpecFiles,
  validateSpecIntegrity,
  verifyRuleParity,
  type DomainRule,
  type DomainRuleSpec,
  type ParityTestCase,
} from './sync-spec.js'
import {
  InMemoryCanaryMutex,
  planCanaryDeploy,
  planQuantization,
  planRoutePromote,
  planTrainingJob,
  type CanaryMutexClient,
  type DeployTargetRuntime,
  type HumanApproval,
  type MlLoopContext,
  type QuantFormat,
} from './train.js'

interface NodeFsMod {
  existsSync(path: string): boolean
  mkdirSync(path: string, opts?: { recursive?: boolean }): void
  readFileSync(path: string, encoding: 'utf8'): string
  realpathSync(path: string): string
  writeFileSync(path: string, data: string, encoding: 'utf8'): void
}

interface NodePathMod {
  dirname(p: string): string
  isAbsolute(p: string): boolean
  join(...paths: string[]): string
  relative(from: string, to: string): string
  resolve(...paths: string[]): string
}

interface NodeChildProcessMod {
  execFileSync(
    file: string,
    args: readonly string[],
    options: { cwd?: string; encoding: 'utf8'; maxBuffer?: number; timeout?: number },
  ): string
}

async function loadFsPath(): Promise<{ fs: NodeFsMod; path: NodePathMod }> {
  const fsMod = 'node:fs'
  const pathMod = 'node:path'
  const [fs, path] = await Promise.all([
    import(fsMod) as Promise<NodeFsMod>,
    import(pathMod) as Promise<NodePathMod>,
  ])
  return { fs, path }
}

async function loadChildProcess(): Promise<NodeChildProcessMod> {
  const cpMod = 'node:child_process'
  return (await import(cpMod)) as NodeChildProcessMod
}

class InvalidArgsError extends Error {
  readonly hint?: string
  constructor(message: string, hint?: string) {
    super(message)
    this.name = 'InvalidArgsError'
    this.hint = hint
  }
}

export interface MlExecuteContext {
  flags?: Record<string, unknown>
  cwd?: string
  app?: string
  projectDir?: string
  dryRun?: boolean
  mutex?: CanaryMutexClient
  fetchFn?: typeof fetch
  envVars?: Record<string, string | undefined>
  homeDir?: string
}

function getDefaultCwd(): string {
  const proc = (globalThis as { process?: { cwd?: () => string } }).process
  return typeof proc?.cwd === 'function' ? proc.cwd() : '.'
}

function okEnvelope<T>(
  commandId: string,
  data: T,
  verdict: Verdict = 'passed',
  notices: string[] = [],
): CliEnvelope<T> {
  return {
    schema_version: 1,
    command_id: commandId,
    ok: true,
    status: 'completed',
    verdict,
    data,
    error: null,
    notices,
  }
}

function errEnvelope<T = unknown>(
  commandId: string,
  opts: {
    code: string
    category: string
    reason: string
    exitCode: ExitCode
    hint?: string
    retryable?: boolean
    status?: CliStatus
    verdict?: Verdict
    data?: T | null
    notices?: string[]
  },
): CliEnvelope<T> {
  return {
    schema_version: 1,
    command_id: commandId,
    ok: false,
    status:
      opts.status ??
      (opts.exitCode === EXIT_CODES.AWAITING_AUTH || opts.exitCode === EXIT_CODES.FORBIDDEN
        ? 'blocked'
        : 'failed'),
    verdict: opts.verdict ?? 'failed',
    data: opts.data ?? null,
    error: {
      code: opts.code,
      category: opts.category,
      reason: opts.reason,
      retryable: opts.retryable ?? false,
      ...(opts.hint ? { hint: opts.hint } : {}),
      exit_code: opts.exitCode,
    },
    notices: opts.notices ?? [],
  }
}

function getRawFlag(flags: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (flags[key] !== undefined) return flags[key]
  }
  return undefined
}

function getStringFlag(flags: Record<string, unknown>, ...keys: string[]): string | undefined {
  const val = getRawFlag(flags, ...keys)
  if (typeof val === 'string') {
    const trimmed = val.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (Array.isArray(val) && val.length > 0 && typeof val[val.length - 1] === 'string') {
    const trimmed = (val[val.length - 1] as string).trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  return undefined
}

function getNumberFlag(flags: Record<string, unknown>, ...keys: string[]): number | undefined {
  const val = getRawFlag(flags, ...keys)
  if (val === undefined) return undefined
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new InvalidArgsError(`Flag --${keys[0]} must be a finite number.`)
    }
    return val
  }
  if (typeof val === 'string') {
    const parsed = Number(val)
    if (!Number.isFinite(parsed)) {
      throw new InvalidArgsError(`Flag --${keys[0]} must be a valid number (got "${val}").`)
    }
    return parsed
  }
  throw new InvalidArgsError(`Flag --${keys[0]} must be numeric.`)
}

function getBooleanFlag(
  flags: Record<string, unknown>,
  ...keys: string[]
): boolean | undefined {
  const val = getRawFlag(flags, ...keys)
  if (val === undefined) return undefined
  if (typeof val === 'boolean') return val
  if (typeof val === 'string') {
    if (val === 'true' || val === '1') return true
    if (val === 'false' || val === '0') return false
  }
  return Boolean(val)
}

async function loadJsonValue(
  raw: unknown,
  cwd: string,
  label: string,
): Promise<unknown> {
  if (raw === undefined || raw === null) {
    throw new InvalidArgsError(`Missing required input "${label}".`)
  }
  if (typeof raw === 'string') {
    const { fs, path } = await loadFsPath()
    const resolved = path.resolve(cwd, raw)
    if (!fs.existsSync(resolved)) {
      throw new InvalidArgsError(`File not found for --${label}: ${resolved}`)
    }
    const content = fs.readFileSync(resolved, 'utf8')
    try {
      return JSON.parse(content) as unknown
    } catch (err) {
      throw new InvalidArgsError(
        `Invalid JSON in --${label} file "${resolved}": ${(err as Error).message}`,
      )
    }
  }
  return raw
}

async function loadDomainSpecInput(raw: unknown, cwd: string): Promise<DomainRuleSpec> {
  if (raw === undefined || raw === null) {
    throw new InvalidArgsError('Missing required --spec <path-to-domain-rules.json|yaml>.')
  }
  let spec: DomainRuleSpec
  if (typeof raw === 'string') {
    const { fs, path } = await loadFsPath()
    const resolved = path.resolve(cwd, raw)
    if (!fs.existsSync(resolved)) {
      throw new InvalidArgsError(`Domain spec file not found: ${resolved}`)
    }
    const content = fs.readFileSync(resolved, 'utf8')
    try {
      spec = parseDomainSpec(content)
    } catch (err) {
      throw new InvalidArgsError(`Failed to parse domain spec "${resolved}": ${(err as Error).message}`)
    }
  } else {
    try {
      spec = parseDomainSpec(raw)
    } catch (err) {
      throw new InvalidArgsError(`Invalid domain spec object: ${(err as Error).message}`)
    }
  }
  validateSpecIntegrity(spec)
  return spec
}

function formatZodError(err: ZodError, contextPrefix?: string): string {
  const details = err.issues.map((issue) => {
    const pathStr = issue.path.length > 0 ? issue.path.join('.') : '<root>'
    return `${pathStr}: ${issue.message}`
  })
  const joined = details.join('; ')
  return contextPrefix ? `${contextPrefix} (${joined})` : joined
}

function resolveRuleLabelClass(rule: DomainRule | null): string {
  if (!rule) return 'synthetic'
  if (rule.label && rule.label.trim().length > 0) return rule.label.trim()
  if (rule.category && rule.category.trim().length > 0) return rule.category.trim()
  return rule.id
}

function computeLabelDistribution(
  records: ReadonlyArray<{ labelClass?: string }>,
): Record<string, number> {
  const dist: Record<string, number> = {}
  for (const rec of records) {
    const key = typeof rec.labelClass === 'string' && rec.labelClass.length > 0 ? rec.labelClass : 'unknown'
    dist[key] = (dist[key] ?? 0) + 1
  }
  return dist
}

function parseSimpleConfigYaml(content: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) continue
    const key = line.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, '')
    const valRaw = line.slice(colonIdx + 1).trim()
    if (!valRaw) continue
    if (valRaw === 'true') out[key] = true
    else if (valRaw === 'false') out[key] = false
    else if (/^-?\d+(?:\.\d+)?$/.test(valRaw)) out[key] = Number(valRaw)
    else if (
      (valRaw.startsWith('"') && valRaw.endsWith('"')) ||
      (valRaw.startsWith("'") && valRaw.endsWith("'"))
    ) {
      out[key] = valRaw.slice(1, -1)
    } else {
      out[key] = valRaw
    }
  }
  return out
}

async function loadJsonOrJsonlValue(
  raw: unknown,
  cwd: string,
  label: string,
): Promise<unknown> {
  if (typeof raw === 'string' && /\.jsonl$/i.test(raw.trim())) {
    const { fs, path } = await loadFsPath()
    const resolved = path.resolve(cwd, raw)
    if (!fs.existsSync(resolved)) {
      throw new InvalidArgsError(`File not found for --${label}: ${resolved}`)
    }
    const content = fs.readFileSync(resolved, 'utf8')
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
    return lines.map((line, idx) => {
      try {
        return JSON.parse(line) as unknown
      } catch (err) {
        throw new InvalidArgsError(
          `Invalid JSONL at line ${idx + 1} in --${label} file "${resolved}": ${(err as Error).message}`,
        )
      }
    })
  }
  return loadJsonValue(raw, cwd, label)
}

async function writeJsonFile(filePath: string, payload: unknown): Promise<void> {
  const { fs, path } = await loadFsPath()
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

async function writeJsonlFile(filePath: string, items: readonly unknown[]): Promise<void> {
  const { fs, path } = await loadFsPath()
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const body = items.map((item) => JSON.stringify(item)).join('\n') + (items.length > 0 ? '\n' : '')
  fs.writeFileSync(filePath, body, 'utf8')
}

async function resolveEvalVerdict(
  flags: Record<string, unknown>,
  cwd: string,
  defaultVerdict?: Verdict,
): Promise<Verdict | undefined> {
  const direct = getStringFlag(flags, 'evalVerdict', 'eval-verdict')
  if (direct !== undefined) {
    if (
      direct === 'passed' ||
      direct === 'failed' ||
      direct === 'inconclusive' ||
      direct === 'not_applicable'
    ) {
      return direct
    }
    throw new InvalidArgsError(
      `Invalid --eval-verdict "${direct}". Expected passed, failed, inconclusive, or not_applicable.`,
    )
  }
  const reportFlag = getRawFlag(flags, 'evalReport', 'eval-report')
  if (reportFlag !== undefined) {
    const parsed = (await loadJsonValue(reportFlag, cwd, 'eval-report')) as Record<string, unknown>
    if (typeof parsed?.verdict === 'string') {
      return parsed.verdict as Verdict
    }
    throw new InvalidArgsError('Provided --eval-report does not contain a valid "verdict" field.')
  }
  return defaultVerdict
}

function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function normalizeBboxTuple(raw: unknown): [number, number, number, number] {
  if (Array.isArray(raw) && raw.length === 4 && raw.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    const clamp = (v: number) => Math.max(0, Math.min(1000, Math.round(v)))
    const x1 = clamp(raw[0] as number)
    const y1 = clamp(raw[1] as number)
    const x2 = Math.max(x1, clamp(raw[2] as number))
    const y2 = Math.max(y1, clamp(raw[3] as number))
    return [x1, y1, x2, y2]
  }
  return [0, 0, 1000, 1000]
}

async function handleProviderStatus(
  commandId: string,
  flags: Record<string, unknown>,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const probe = getBooleanFlag(flags, 'probe') ?? false
  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const config = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
  })
  const report = probe
    ? await probeMlProviders(config, { fetchFn: ctx.fetchFn })
    : buildMlProvidersStatusReport(config)
  if (probe && report.degraded) {
    const notices: string[] = []
    for (const name of report.unreachableProviders ?? []) {
      const entry = report.providers[name as keyof typeof report.providers]
      const detail =
        entry?.probe?.reason ??
        (entry?.probe?.status ? `HTTP ${entry.probe.status}` : 'unreachable')
      if (name === 'modal' && detail === 'endpoints_not_deployed') {
        notices.push(
          'Provider "modal" tokens are configured, but no Web Endpoints are deployed yet (endpoints_not_deployed). Deploy plugins/ml/modal_worker.py via `modal deploy` and save the endpoint URLs in ~/.config/aisaas/ml-providers.json.',
        )
      } else {
        notices.push(`Provider "${name}" probe degraded/unreachable (${detail}).`)
      }
    }
    for (const name of report.stubProviders ?? []) {
      notices.push(
        `Provider "${name}" gateway is reachable, but live vLLM weights are NOT mounted (stub_gateway=true, live_weights_mounted=false); shifting live production traffic is blocked until quantized weights are mounted.`,
      )
    }
    return okEnvelope(commandId, report, 'inconclusive', notices)
  }
  return okEnvelope(commandId, report, 'passed')
}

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

async function handleDatasetExport(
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
        'Missing privacy policy: pass --policy <path-to-policy.json> or --app <appId>.',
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
      'Provide --policy <path.json> with { siteId, privacyConsent: { trainingOptIn } } or pass --app <appId> --training-opt-in.',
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
    const { path } = await loadFsPath()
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

async function handleDatasetSynth(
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

  const { fs, path } = await loadFsPath()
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
    const cp = await loadChildProcess()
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

async function handleDatasetCurate(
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
    const { path } = await loadFsPath()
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

async function handleDatasetAudit(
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

async function handleModelSyncSpec(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
): Promise<CliEnvelope<unknown>> {
  const spec = await loadDomainSpecInput(getRawFlag(flags, 'spec'), cwd)
  const outDirFlag = getStringFlag(flags, 'outDir', 'out-dir') ?? 'generated'
  const verifyParity = getBooleanFlag(flags, 'verifyParity', 'verify-parity') ?? true

  const { path } = await loadFsPath()
  const resolvedOutDir = path.resolve(cwd, outDirFlag)

  let specDigest: string
  let tsPath: string
  let pyPath: string
  if (dryRun) {
    const bundles = generateRuleBundles(spec)
    specDigest = bundles.specDigest
    tsPath = path.join(resolvedOutDir, 'rules.ts')
    pyPath = path.join(resolvedOutDir, 'rules.py')
  } else {
    const synced = await syncSpecFiles({ spec, outDir: resolvedOutDir })
    specDigest = synced.specDigest
    tsPath = synced.tsPath
    pyPath = synced.pyPath
  }

  let parityPassed = true
  let parityReport: Awaited<ReturnType<typeof verifyRuleParity>> | null = null
  if (verifyParity) {
    const rawCases = getRawFlag(flags, 'parityCases', 'parity-cases')
    let cases: ParityTestCase[]
    if (rawCases !== undefined) {
      const loaded = await loadJsonValue(rawCases, cwd, 'parity-cases')
      if (!Array.isArray(loaded)) {
        throw new InvalidArgsError('--parity-cases must be a JSON array of ParityTestCase.')
      }
      cases = loaded as ParityTestCase[]
    } else {
      const primarySurface = spec.surfaces[0]
      cases = [
        {
          id: 'default-benign',
          input: { text: 'Standard informational description.', surface: primarySurface },
        },
      ]
      if (spec.forbidden_terms.length > 0) {
        cases.push({
          id: 'default-forbidden-term',
          input: {
            text: `Sample containing ${spec.forbidden_terms[0]} claim.`,
            surface: primarySurface,
          },
        })
      }
    }
    parityReport = await verifyRuleParity(spec, cases)
    parityPassed = parityReport.passed
    if (!parityPassed) {
      return errEnvelope(commandId, {
        code: 'SPEC_PARITY_FAILED',
        category: 'gate',
        reason: `TS <-> Python rule parity failed on ${parityReport.mismatchedCases.length}/${parityReport.totalCases} case(s).`,
        exitCode: EXIT_CODES.GATE_FAILED,
        verdict: 'failed',
        data: { specDigest, tsPath, pyPath, parityPassed, parityReport },
      })
    }
  }

  return okEnvelope(commandId, {
    specDigest,
    tsPath,
    pyPath,
    parityPassed,
    parityReport,
  })
}

function extractDatasetRecordsAndPairs(loaded: unknown): {
  records: ExportedDatasetRecord[]
  dpoPairs: DpoPreferencePair[]
  datasetDigest?: string
} {
  if (Array.isArray(loaded)) {
    return { records: loaded as ExportedDatasetRecord[], dpoPairs: [] }
  }
  if (loaded && typeof loaded === 'object') {
    const obj = loaded as Record<string, unknown>
    const curatedObj =
      obj.curated && typeof obj.curated === 'object'
        ? (obj.curated as Record<string, unknown>)
        : obj
    const records: ExportedDatasetRecord[] = Array.isArray(curatedObj.train)
      ? (curatedObj.train as ExportedDatasetRecord[])
      : Array.isArray(obj.records)
        ? (obj.records as ExportedDatasetRecord[])
        : Array.isArray(obj.samples)
          ? (obj.samples as ExportedDatasetRecord[])
          : []
    const dpoPairs: DpoPreferencePair[] = Array.isArray(obj.dpoPairs)
      ? (obj.dpoPairs as DpoPreferencePair[])
      : Array.isArray(obj.dpoPairItems)
        ? (obj.dpoPairItems as DpoPreferencePair[])
        : []
    const digest =
      typeof curatedObj.datasetDigest === 'string' && curatedObj.datasetDigest.length > 0
        ? curatedObj.datasetDigest
        : typeof obj.datasetDigest === 'string' && obj.datasetDigest.length > 0
          ? obj.datasetDigest
          : undefined
    return { records, dpoPairs, datasetDigest: digest }
  }
  return { records: [], dpoPairs: [] }
}

async function handleModelTrain(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const stage = getStringFlag(flags, 'stage')
  if (stage !== 'sft' && stage !== 'dpo' && stage !== 'grpo') {
    throw new InvalidArgsError(
      'Missing or invalid flag --stage. Expected one of: sft, dpo, grpo.',
    )
  }
  const baseModel = getStringFlag(flags, 'base', 'baseModel', 'base-model')
  if (!baseModel) {
    throw new InvalidArgsError('Missing required flag --base <base-model-id>.')
  }
  const rawConfig = getRawFlag(flags, 'config')
  if (rawConfig === undefined) {
    throw new InvalidArgsError('Missing required flag --config <path-to-train-config.json>.')
  }

  let configPath = 'inline-config.json'
  let cfg: Record<string, unknown> = {}
  if (typeof rawConfig === 'string') {
    configPath = rawConfig
    const { fs, path } = await loadFsPath()
    const resolved = path.resolve(cwd, rawConfig)
    if (fs.existsSync(resolved)) {
      const text = fs.readFileSync(resolved, 'utf8')
      try {
        const parsed = JSON.parse(text) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cfg = parsed as Record<string, unknown>
        }
      } catch (err) {
        if (resolved.endsWith('.json')) {
          throw new InvalidArgsError(`Invalid JSON in --config "${resolved}": ${(err as Error).message}`)
        }
        if (/\.ya?ml$/i.test(resolved)) {
          cfg = parseSimpleConfigYaml(text)
        }
      }
    }
  } else if (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
    cfg = rawConfig as Record<string, unknown>
  }

  const providerFlag =
    getStringFlag(flags, 'provider') ??
    (typeof cfg.provider === 'string' ? cfg.provider.trim() : undefined)
  if (
    providerFlag !== undefined &&
    providerFlag !== 'local' &&
    providerFlag !== 'together' &&
    providerFlag !== 'modal'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, together, modal.`,
    )
  }
  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const effectiveProvider: 'local' | 'together' | 'modal' =
    (providerFlag as 'local' | 'together' | 'modal' | undefined) ??
    (submitFlag ? (stage === 'grpo' ? 'modal' : 'together') : 'local')

  let estimatedGpuHours =
    getNumberFlag(flags, 'estimatedGpuHours', 'estimated-gpu-hours') ??
    (typeof cfg.estimatedGpuHours === 'number'
      ? cfg.estimatedGpuHours
      : typeof cfg.estimated_gpu_hours === 'number'
        ? cfg.estimated_gpu_hours
        : undefined)
  let gpuHourlyRateUsd =
    getNumberFlag(flags, 'gpuHourlyRateUsd', 'gpu-hourly-rate-usd') ??
    (typeof cfg.gpuHourlyRateUsd === 'number'
      ? cfg.gpuHourlyRateUsd
      : typeof cfg.gpu_hourly_rate_usd === 'number'
        ? cfg.gpu_hourly_rate_usd
        : undefined)
  let budgetCapUsd =
    getNumberFlag(flags, 'budgetCapUsd', 'budget-cap-usd') ??
    (typeof cfg.budgetCapUsd === 'number'
      ? cfg.budgetCapUsd
      : typeof cfg.budget_cap_usd === 'number'
        ? cfg.budget_cap_usd
        : undefined)

  if (effectiveProvider !== 'local') {
    if (estimatedGpuHours === undefined) estimatedGpuHours = 1
    if (gpuHourlyRateUsd === undefined) gpuHourlyRateUsd = 1.5
    if (budgetCapUsd === undefined) budgetCapUsd = 25
  }

  if (
    estimatedGpuHours === undefined ||
    gpuHourlyRateUsd === undefined ||
    budgetCapUsd === undefined
  ) {
    throw new InvalidArgsError(
      'Training budget parameters missing: provide estimatedGpuHours, gpuHourlyRateUsd, and budgetCapUsd via --config JSON or explicit flags (--estimated-gpu-hours, --gpu-hourly-rate-usd, --budget-cap-usd).',
    )
  }

  const rawDataset = getRawFlag(flags, 'dataset') ?? cfg.dataset
  let loadedDataset: unknown = undefined
  let parsedDatasetInfo: ReturnType<typeof extractDatasetRecordsAndPairs> | null = null
  if (rawDataset !== undefined) {
    loadedDataset = await loadJsonValue(rawDataset, cwd, 'dataset')
    parsedDatasetInfo = extractDatasetRecordsAndPairs(loadedDataset)
  }

  const projectId =
    getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ??
    ctx.app ??
    (typeof cfg.app === 'string'
      ? cfg.app
      : typeof cfg.projectId === 'string'
        ? cfg.projectId
        : 'default')
  const envRaw =
    getStringFlag(flags, 'env') ?? (typeof cfg.env === 'string' ? cfg.env : 'sandbox')
  if (envRaw !== 'local' && envRaw !== 'sandbox' && envRaw !== 'production') {
    throw new InvalidArgsError(`Invalid --env "${envRaw}". Expected local, sandbox, or production.`)
  }
  const datasetDigest =
    getStringFlag(flags, 'datasetDigest', 'dataset-digest') ??
    (typeof cfg.datasetDigest === 'string' ? cfg.datasetDigest : undefined) ??
    parsedDatasetInfo?.datasetDigest ??
    sha256Hex(configPath)
  const autonomyLevel = (getStringFlag(flags, 'autonomyLevel', 'autonomy-level') ??
    (typeof cfg.autonomyLevel === 'string' ? cfg.autonomyLevel : undefined)) as
    | AutonomyLevel
    | undefined

  const ticketId =
    getStringFlag(flags, 'ticketId', 'ticket-id') ??
    (typeof cfg.ticketId === 'string' ? cfg.ticketId : undefined)
  const rawApproval = getRawFlag(flags, 'humanApproval', 'human-approval') ?? cfg.humanApproval
  const humanApproval =
    rawApproval !== undefined
      ? ((await loadJsonValue(rawApproval, cwd, 'human-approval')) as HumanApproval)
      : undefined
  const rawLoopContext = cfg.loopContext as MlLoopContext | undefined
  const loopContext =
    rawLoopContext && ticketId ? { ...rawLoopContext, ticketId } : rawLoopContext

  const result = planTrainingJob({
    projectId,
    env: envRaw as TargetEnv,
    stage,
    baseModel,
    configPath,
    datasetDigest,
    estimatedGpuHours,
    gpuHourlyRateUsd,
    budgetCapUsd,
    autonomyLevel,
    humanApproval,
    ticketId,
    loopContext,
  })

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: result.a4Action ?? 'TRAINING_BLOCKED',
      category: 'auth',
      reason: result.reason,
      exitCode: result.exitCode,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  if (effectiveProvider === 'local') {
    return okEnvelope(commandId, result, 'passed')
  }

  if (effectiveProvider === 'together' && stage === 'grpo') {
    return errEnvelope(commandId, {
      code: 'PROVIDER_STAGE_UNSUPPORTED',
      category: 'capability',
      reason:
        'Together Fine-Tuning API supports SFT and DPO stages only (requested stage: "grpo").',
      hint: 'Use --provider modal to execute custom Python rules.py GRPO reward training.',
      exitCode: EXIT_CODES.CAPABILITY_UNAVAILABLE,
      verdict: 'failed',
      data: result,
    })
  }

  if (dryRun || !submitFlag) {
    return okEnvelope(
      commandId,
      {
        ...result,
        provider: effectiveProvider,
        submitted: false,
        dryRun: true,
        ...(!dryRun
          ? {
              hint: `Plan-only preview for remote provider "${effectiveProvider}". Re-run with --submit to dispatch real GPU training.`,
            }
          : {}),
      },
      'passed',
    )
  }

  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const providersCfg = await resolveMlProvidersConfig({ env: ctx.envVars, homeDir })

  if (effectiveProvider === 'together') {
    if (!providersCfg.together.apiKey) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Together AI credentials are not configured (missing TOGETHER_API_KEY).',
        hint: 'Set TOGETHER_API_KEY in environment or configure {"together":{"apiKey":"..."}} in ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: result,
      })
    }

    const adapter = new TogetherAdapter({
      apiKey: providersCfg.together.apiKey,
      baseUrl: providersCfg.together.baseUrl,
      fetchFn: ctx.fetchFn,
    })

    let trainingFileId =
      getStringFlag(flags, 'trainingFile', 'training-file', 'trainingFileId', 'training-file-id') ??
      (typeof cfg.trainingFileId === 'string' ? cfg.trainingFileId : undefined)
    let uploadedFile: TogetherUploadFileResult | null = null

    if (!trainingFileId) {
      if (loadedDataset === undefined) {
        throw new InvalidArgsError(
          'Together fine-tuning requires --training-file <together-file-id> or --dataset <curated-or-exported.json>.',
        )
      }
      const jsonlContent = toTogetherJsonl(loadedDataset as never, stage)
      uploadedFile = await adapter.uploadTrainingFile({
        jsonlContent,
        filename: `${projectId}-${stage}.jsonl`,
      })
      trainingFileId = uploadedFile.fileId
    }

    const remoteJob = await adapter.submitFineTuneJob({
      stage,
      baseModel,
      trainingFileId,
      validationFileId:
        getStringFlag(flags, 'validationFile', 'validation-file') ??
        (typeof cfg.validationFileId === 'string' ? cfg.validationFileId : undefined),
      lora:
        getBooleanFlag(flags, 'lora') ??
        (typeof cfg.lora === 'boolean' ? cfg.lora : true),
      nEpochs:
        getNumberFlag(flags, 'nEpochs', 'n-epochs') ??
        (typeof cfg.nEpochs === 'number' ? cfg.nEpochs : undefined),
      learningRate:
        getNumberFlag(flags, 'learningRate', 'learning-rate') ??
        (typeof cfg.learningRate === 'number' ? cfg.learningRate : undefined),
      suffix:
        getStringFlag(flags, 'suffix') ??
        (typeof cfg.suffix === 'string' ? cfg.suffix : undefined),
    })

    return okEnvelope(
      commandId,
      {
        ...result,
        provider: 'together',
        submitted: true,
        trainingFileId,
        uploadedFile: uploadedFile
          ? {
              fileId: uploadedFile.fileId,
              filename: uploadedFile.filename,
              bytes: uploadedFile.bytes,
            }
          : null,
        remoteJob,
      },
      'passed',
    )
  }

  // effectiveProvider === 'modal'
  const missingModal: string[] = []
  if (!providersCfg.modal.tokenId) missingModal.push('MODAL_TOKEN_ID')
  if (!providersCfg.modal.tokenSecret) missingModal.push('MODAL_TOKEN_SECRET')
  if (!providersCfg.modal.trainUrl) missingModal.push('MODAL_TRAIN_URL')

  if (missingModal.length > 0) {
    return errEnvelope(commandId, {
      code: 'PROVIDER_AUTH_MISSING',
      category: 'auth',
      reason: `Modal training credentials/endpoint missing: ${missingModal.join(', ')}.`,
      hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_TRAIN_URL in environment or configure {"modal":{"tokenId":"...","tokenSecret":"...","trainUrl":"..."}} in ~/.config/aisaas/ml-providers.json.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  const rawSpec = getRawFlag(flags, 'spec') ?? cfg.spec
  let spec: DomainRuleSpec | undefined
  let verifierPyCode: string | undefined
  let specDigest: string | undefined
  if (rawSpec !== undefined) {
    spec = await loadDomainSpecInput(rawSpec, cwd)
    const bundles = generateRuleBundles(spec)
    specDigest = bundles.specDigest
    if (stage === 'grpo') {
      verifierPyCode = bundles.pyCode
    }
  }

  const modalAdapter = new ModalAdapter({
    tokenId: providersCfg.modal.tokenId!,
    tokenSecret: providersCfg.modal.tokenSecret!,
    trainUrl: providersCfg.modal.trainUrl,
    fetchFn: ctx.fetchFn,
  })

  const remoteJob = await modalAdapter.submitTrainingJob({
    stage,
    baseModel,
    datasetDigest,
    datasetRecords: parsedDatasetInfo?.records,
    dpoPairs: parsedDatasetInfo?.dpoPairs,
    verifierPyCode,
    specDigest,
    spec,
    config: ticketId ? { ...cfg, ticketId } : cfg,
  })

  return okEnvelope(
    commandId,
    {
      ...result,
      provider: 'modal',
      submitted: true,
      specDigest: remoteJob.specDigest,
      bundledVerifier: remoteJob.bundledVerifier,
      remoteJob,
    },
    'passed',
  )
}

async function reportEvalToDashboard(params: {
  flags: Record<string, unknown>
  ctx: MlExecuteContext
  candidateId: string
  suite: string
  report: ReturnType<typeof evaluatePredictions>
}): Promise<{ reported: boolean; reason?: string; evaluationStatus?: number; snapshotStatus?: number }> {
  const { flags, ctx, candidateId, suite, report } = params
  const projectId = getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ?? ctx.app
  if (!projectId) return { reported: false, reason: 'missing --app' }
  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const providersCfg = await resolveMlProvidersConfig({
    env: ctx.envVars,
    homeDir,
    controlUrlOverride: getStringFlag(flags, 'url', 'controlUrl', 'control-url'),
    apiTokenOverride: getStringFlag(flags, 'token', 'apiToken', 'api-token'),
  })
  const baseUrl = providersCfg.dashboardLocks.controlUrl?.replace(/\/+$/, '')
  const token = providersCfg.dashboardLocks.apiToken
  if (!baseUrl || !token) return { reported: false, reason: 'dashboard url/token not configured' }
  const env = getStringFlag(flags, 'env') ?? 'production'
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  const fetchImpl = ctx.fetchFn ?? fetch
  const evalVerdict =
    report.verdict === 'passed' ? 'passed' : report.verdict === 'failed' ? 'failed' : 'inconclusive'
  const baselineScore = report.baselineComparison
    ? report.metrics.meanScore - report.baselineComparison.scoreDelta
    : undefined
  try {
    const evalRes = await fetchImpl(`${baseUrl}/v1/control/evaluations`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        evaluation_id: `ml-eval-${candidateId}-${suite}`.slice(0, 120),
        project_id: projectId,
        env,
        run_id: getStringFlag(flags, 'runId', 'run-id') ?? `ml-${candidateId}`,
        suite: `ml_${suite}`,
        baseline_ref: getStringFlag(flags, 'baselineRef', 'baseline-ref') ?? 'baseline',
        candidate_ref: candidateId,
        status: 'completed',
        verdict: evalVerdict,
        revision: Math.floor(Date.now() / 1000),
        metrics: report.metrics,
        evidence_refs: report.regressionReasons,
      }),
    })
    const snapRes = await fetchImpl(`${baseUrl}/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(env)}/ml-snapshot`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        fine_tuned_model: candidateId,
        eval_score: report.metrics.meanScore,
        ...(typeof baselineScore === 'number' ? { baseline_score: baselineScore } : {}),
        eval_verdict: evalVerdict,
        rule_parity_passed: true,
        extra: { suite, sampleCount: report.metrics.sampleCount },
      }),
    })
    return { reported: evalRes.ok && snapRes.ok, evaluationStatus: evalRes.status, snapshotStatus: snapRes.status }
  } catch (err) {
    return { reported: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

async function handleModelEval(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const candidateId = getStringFlag(flags, 'candidate')
  if (!candidateId) {
    throw new InvalidArgsError('Missing required flag --candidate <checkpoint-id>.')
  }
  const suite = getStringFlag(flags, 'suite')
  if (!suite) {
    throw new InvalidArgsError('Missing required flag --suite <suite-name>.')
  }
  const spec = await loadDomainSpecInput(getRawFlag(flags, 'spec'), cwd)
  const rawPredictions = getRawFlag(flags, 'predictions', 'input')
  if (rawPredictions === undefined) {
    throw new InvalidArgsError(
      'Missing required evaluation predictions: pass --predictions <path-to-predictions.json>.',
    )
  }

  const loadedPreds = await loadJsonValue(rawPredictions, cwd, 'predictions')
  let predictions: EvalCaseInput[]
  let embeddedBaseline: EvalMetricsSummary | undefined
  let embeddedThresholds: EvalGateThresholds | undefined

  if (Array.isArray(loadedPreds)) {
    predictions = loadedPreds as EvalCaseInput[]
  } else if (
    loadedPreds &&
    typeof loadedPreds === 'object' &&
    Array.isArray((loadedPreds as Record<string, unknown>).predictions)
  ) {
    const obj = loadedPreds as {
      predictions: EvalCaseInput[]
      baseline?: EvalMetricsSummary
      thresholds?: EvalGateThresholds
    }
    predictions = obj.predictions
    embeddedBaseline = obj.baseline
    embeddedThresholds = obj.thresholds
  } else {
    throw new InvalidArgsError(
      'Predictions JSON must be an array of EvalCaseInput or an object with a "predictions" array.',
    )
  }

  const rawBaseline = getRawFlag(flags, 'baseline')
  const baseline =
    rawBaseline !== undefined
      ? ((await loadJsonValue(rawBaseline, cwd, 'baseline')) as EvalMetricsSummary)
      : embeddedBaseline

  const rawThresholds = getRawFlag(flags, 'thresholds')
  const thresholds =
    rawThresholds !== undefined
      ? ((await loadJsonValue(rawThresholds, cwd, 'thresholds')) as EvalGateThresholds)
      : embeddedThresholds

  for (let i = 0; i < predictions.length; i++) {
    const rawItem = predictions[i] as unknown
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new InvalidArgsError(
        `Invalid prediction entry at predictions[${i}]: expected an object.`,
        'Each prediction entry requires { caseId, completion, groundTruth: { is_compliant, violations }, latencyMs, costUsd }.',
      )
    }
    const item = rawItem as Record<string, unknown>
    if (typeof item.caseId !== 'string' || item.caseId.trim().length === 0) {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].caseId: expected a non-empty string.`,
      )
    }
    if (typeof item.completion !== 'string') {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].completion: expected a string.`,
      )
    }
    if (typeof item.latencyMs !== 'number' || !Number.isFinite(item.latencyMs)) {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].latencyMs: expected a finite number.`,
      )
    }
    if (typeof item.costUsd !== 'number' || !Number.isFinite(item.costUsd)) {
      throw new InvalidArgsError(
        `Missing or invalid predictions[${i}].costUsd: expected a finite number.`,
      )
    }
    const parsedGt = ClaimAuditOutputSchema.safeParse(item.groundTruth)
    if (!parsedGt.success) {
      throw new InvalidArgsError(
        formatZodError(parsedGt.error, `Invalid predictions[${i}].groundTruth`),
        'groundTruth must be { is_compliant: boolean, violations: Array<{ category, citation_code, bbox_norm? }> }.',
      )
    }
  }

  const report = evaluatePredictions({
    candidateId,
    suite,
    predictions,
    spec,
    baseline,
    thresholds,
  })

  const data = {
    candidateId: report.candidateId,
    suite: report.suite,
    verdict: report.verdict,
    meanScore: report.metrics.meanScore,
    formatValidityRate: report.metrics.formatValidityRate,
    meanClaimF1: report.metrics.meanClaimF1,
    meanBboxIoU: report.metrics.meanBboxIoU,
    meanCitationAccuracy: report.metrics.meanCitationAccuracy,
    regressionReasons: report.regressionReasons,
    metrics: report.metrics,
    baselineComparison: report.baselineComparison,
    perCase: report.perCase,
    ...(getBooleanFlag(flags, 'report') && !dryRun
      ? { dashboardReport: await reportEvalToDashboard({ flags, ctx, candidateId, suite, report }) }
      : {}),
  }

  if (report.verdict === 'failed') {
    return errEnvelope(commandId, {
      code: 'EVAL_GATE_FAILED',
      category: 'gate',
      reason: `Golden evaluation failed for "${candidateId}": ${report.regressionReasons.join(', ')}`,
      exitCode: EXIT_CODES.GATE_FAILED,
      verdict: 'failed',
      data,
    })
  }

  return okEnvelope(commandId, data, report.verdict)
}

async function handleModelQuantize(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const candidateId = getStringFlag(flags, 'candidate')
  if (!candidateId) {
    throw new InvalidArgsError('Missing required flag --candidate <checkpoint-id>.')
  }
  const format = getStringFlag(flags, 'format')
  if (format !== 'fp8' && format !== 'awq' && format !== 'gguf-q4' && format !== 'int8') {
    throw new InvalidArgsError(
      'Missing or invalid flag --format. Expected one of: fp8, awq, gguf-q4, int8.',
    )
  }
  const targetRuntime = getStringFlag(flags, 'targetRuntime', 'target-runtime') as
    | 'modal-vllm'
    | 'sglang'
    | 'ollama'
    | undefined
  if (
    targetRuntime !== undefined &&
    targetRuntime !== 'modal-vllm' &&
    targetRuntime !== 'sglang' &&
    targetRuntime !== 'ollama'
  ) {
    throw new InvalidArgsError(
      `Invalid --target-runtime "${targetRuntime}". Expected modal-vllm, sglang, or ollama.`,
    )
  }

  const providerFlag = getStringFlag(flags, 'provider')
  if (providerFlag !== undefined && providerFlag !== 'local' && providerFlag !== 'modal') {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, modal.`,
    )
  }
  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const effectiveProvider: 'local' | 'modal' =
    (providerFlag as 'local' | 'modal' | undefined) ?? (submitFlag ? 'modal' : 'local')

  const baseParamBillions = getNumberFlag(flags, 'baseParamBillions', 'base-param-billions') ?? 4
  const evalVerdict =
    (await resolveEvalVerdict(flags, cwd, dryRun ? 'passed' : 'inconclusive')) ?? 'inconclusive'

  const result = planQuantization({
    candidateId,
    baseParamBillions,
    format: format as QuantFormat,
    targetRuntime,
    evalVerdict,
  })

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: 'QUANTIZE_GATE_FAILED',
      category: 'gate',
      reason: result.reason,
      exitCode: result.exitCode,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  if (effectiveProvider === 'local' || dryRun || !submitFlag) {
    return okEnvelope(
      commandId,
      effectiveProvider === 'local'
        ? result
        : {
            ...result,
            provider: effectiveProvider,
            submitted: false,
            dryRun: true,
            ...(!dryRun
              ? {
                  hint: `Plan-only preview for remote provider "${effectiveProvider}". Re-run with --submit to dispatch quantization.`,
                }
              : {}),
          },
      'passed',
    )
  }

  const homeDir = getStringFlag(flags, 'homeDir', 'home-dir') ?? ctx.homeDir
  const providersCfg = await resolveMlProvidersConfig({ env: ctx.envVars, homeDir })
  const missingModal: string[] = []
  if (!providersCfg.modal.tokenId) missingModal.push('MODAL_TOKEN_ID')
  if (!providersCfg.modal.tokenSecret) missingModal.push('MODAL_TOKEN_SECRET')
  if (!providersCfg.modal.quantizeUrl) missingModal.push('MODAL_QUANTIZE_URL')

  if (missingModal.length > 0) {
    return errEnvelope(commandId, {
      code: 'PROVIDER_AUTH_MISSING',
      category: 'auth',
      reason: `Modal quantization credentials/endpoint missing: ${missingModal.join(', ')}.`,
      hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_QUANTIZE_URL in environment or configure {"modal":{"tokenId":"...","tokenSecret":"...","quantizeUrl":"..."}} in ~/.config/aisaas/ml-providers.json.',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  const modalAdapter = new ModalAdapter({
    tokenId: providersCfg.modal.tokenId!,
    tokenSecret: providersCfg.modal.tokenSecret!,
    quantizeUrl: providersCfg.modal.quantizeUrl,
    fetchFn: ctx.fetchFn,
  })

  const remoteJob = await modalAdapter.submitQuantizeJob({
    candidateId,
    format: format as QuantFormat,
    targetRuntime: result.targetRuntime,
    baseParamBillions,
  })

  return okEnvelope(
    commandId,
    {
      ...result,
      artifactTag: remoteJob.artifactTag,
      estimatedVramGb: remoteJob.estimatedVramGb,
      compressionRatio: remoteJob.compressionRatio,
      provider: 'modal',
      submitted: true,
      remoteJob,
    },
    'passed',
  )
}

async function resolveMutexAndProviders(params: {
  commandId: string
  flags: Record<string, unknown>
  env: TargetEnv
  dryRun: boolean
  ctx: MlExecuteContext
  defaultToInMemory: boolean
}): Promise<{
  providersCfg: ResolvedMlProvidersConfig
  mutex: CanaryMutexClient | undefined
  authError?: CliEnvelope<unknown>
}> {
  const controlUrlFlag = getStringFlag(params.flags, 'url', 'controlUrl', 'control-url')
  const apiTokenFlag = getStringFlag(params.flags, 'token', 'apiToken', 'api-token')
  const useCloudLockFlag = getBooleanFlag(params.flags, 'useCloudLock', 'use-cloud-lock')
  const homeDir = getStringFlag(params.flags, 'homeDir', 'home-dir') ?? params.ctx.homeDir

  const providersCfg = await resolveMlProvidersConfig({
    env: params.ctx.envVars,
    homeDir,
    controlUrlOverride: controlUrlFlag,
    apiTokenOverride: apiTokenFlag,
  })

  const injected = params.ctx.mutex ?? (params.flags.mutex as CanaryMutexClient | undefined)
  if (injected) {
    return { providersCfg, mutex: injected }
  }

  const shouldUseCloudLock =
    !params.dryRun &&
    (Boolean(controlUrlFlag) ||
      useCloudLockFlag === true ||
      (params.env !== 'local' &&
        useCloudLockFlag !== false &&
        providersCfg.dashboardLocks.configured))

  if (shouldUseCloudLock) {
    if (!providersCfg.dashboardLocks.controlUrl) {
      return {
        providersCfg,
        mutex: undefined,
        authError: errEnvelope(params.commandId, {
          code: 'PROVIDER_AUTH_MISSING',
          category: 'auth',
          reason:
            'Cloud canary mutex requested (--use-cloud-lock) without Dashboard Control Plane URL.',
          hint: 'Pass --url <url> or set AISAAS_CONTROL_URL and AISAAS_API_TOKEN (or run `aisaas login`).',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          status: 'blocked',
          verdict: 'failed',
        }),
      }
    }
    return {
      providersCfg,
      mutex: new DashboardCanaryMutexClient({
        controlUrl: providersCfg.dashboardLocks.controlUrl,
        apiToken: providersCfg.dashboardLocks.apiToken,
        fetchFn: params.ctx.fetchFn,
      }),
    }
  }

  return {
    providersCfg,
    mutex: params.defaultToInMemory ? new InMemoryCanaryMutex() : undefined,
  }
}

function checkRemoteDeployAuth(
  commandId: string,
  remoteKind: 'modal' | 'together' | 'cf-workers-ai',
  providersCfg: ResolvedMlProvidersConfig,
  data?: unknown,
): CliEnvelope<unknown> | null {
  if (remoteKind === 'modal') {
    const missing: string[] = []
    if (!providersCfg.modal.tokenId) missing.push('MODAL_TOKEN_ID')
    if (!providersCfg.modal.tokenSecret) missing.push('MODAL_TOKEN_SECRET')
    if (!providersCfg.modal.deployUrl) missing.push('MODAL_DEPLOY_URL')
    if (missing.length > 0) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: `Modal deployment credentials/endpoint missing: ${missing.join(', ')}.`,
        hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_DEPLOY_URL in environment or ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: data ?? null,
      })
    }
  } else if (remoteKind === 'together') {
    if (!providersCfg.together.apiKey) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: 'Together deployment credentials missing: TOGETHER_API_KEY.',
        hint: 'Set TOGETHER_API_KEY in environment or ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: data ?? null,
      })
    }
  } else if (remoteKind === 'cf-workers-ai') {
    const missing: string[] = []
    if (!providersCfg.cfWorkersAi.accountId) missing.push('CLOUDFLARE_ACCOUNT_ID')
    if (!providersCfg.cfWorkersAi.apiToken) missing.push('CLOUDFLARE_AI_API_TOKEN')
    if (missing.length > 0) {
      return errEnvelope(commandId, {
        code: 'PROVIDER_AUTH_MISSING',
        category: 'auth',
        reason: `Cloudflare Workers AI credentials missing: ${missing.join(', ')}.`,
        hint: 'Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN in environment or ~/.config/aisaas/ml-providers.json.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        status: 'blocked',
        verdict: 'failed',
        data: data ?? null,
      })
    }
  }
  return null
}

async function dispatchRemoteRouteUpdate(params: {
  remoteKind: 'modal' | 'together' | 'cf-workers-ai'
  providersCfg: ResolvedMlProvidersConfig
  projectId: string
  env: TargetEnv
  candidateId?: string
  baseModel?: string
  canaryPct: number
  action: 'canary' | 'promote' | 'rollback'
  fetchFn?: typeof fetch
}): Promise<unknown> {
  if (params.remoteKind === 'modal') {
    const modal = new ModalAdapter({
      tokenId: params.providersCfg.modal.tokenId!,
      tokenSecret: params.providersCfg.modal.tokenSecret!,
      deployUrl: params.providersCfg.modal.deployUrl,
      inferenceUrl: params.providersCfg.modal.inferenceUrl,
      fetchFn: params.fetchFn,
    })
    return await modal.deployCanary({
      projectId: params.projectId,
      env: params.env,
      candidateId: params.candidateId,
      canaryPct: params.canaryPct,
      action: params.action,
    })
  }
  if (params.remoteKind === 'together') {
    const together = new TogetherAdapter({
      apiKey: params.providersCfg.together.apiKey!,
      baseUrl: params.providersCfg.together.baseUrl,
      fetchFn: params.fetchFn,
    })
    return await together.deployCanary({
      projectId: params.projectId,
      env: params.env,
      candidateId: params.candidateId,
      canaryPct: params.canaryPct,
      action: params.action,
    })
  }
  const cf = new CfWorkersAiAdapter({
    accountId: params.providersCfg.cfWorkersAi.accountId!,
    apiToken: params.providersCfg.cfWorkersAi.apiToken!,
    baseUrl: params.providersCfg.cfWorkersAi.baseUrl,
    fetchFn: params.fetchFn,
  })
  return await cf.deployLora({
    model: params.baseModel ?? '@cf/qwen/qwen2.5-3b-instruct',
    candidateId: params.candidateId ?? 'baseline',
    canaryPct:
      params.action === 'promote' ? 100 : params.action === 'rollback' ? 0 : params.canaryPct,
  })
}

async function handleModelDeploy(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const candidateId = getStringFlag(flags, 'candidate')
  if (!candidateId) {
    throw new InvalidArgsError('Missing required flag --candidate <checkpoint-id>.')
  }
  const target = getStringFlag(flags, 'target')
  if (
    target !== 'modal-vllm' &&
    target !== 'together' &&
    target !== 'sglang' &&
    target !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      'Missing or invalid flag --target. Expected one of: modal-vllm, together, sglang, cf-workers-ai.',
    )
  }
  const canaryPct = getNumberFlag(flags, 'canary')
  if (canaryPct === undefined) {
    throw new InvalidArgsError('Missing required flag --canary <1..50>.')
  }

  const envRaw = getStringFlag(flags, 'env') ?? 'sandbox'
  if (envRaw !== 'sandbox' && envRaw !== 'production' && envRaw !== 'local') {
    throw new InvalidArgsError(`Invalid --env "${envRaw}". Expected sandbox or production.`)
  }

  const providerFlag = getStringFlag(flags, 'provider')
  if (
    providerFlag !== undefined &&
    providerFlag !== 'local' &&
    providerFlag !== 'modal' &&
    providerFlag !== 'together' &&
    providerFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, modal, together, cf-workers-ai.`,
    )
  }
  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const shouldSubmit = !dryRun && submitFlag
  const remoteKind: 'modal' | 'together' | 'cf-workers-ai' | null =
    providerFlag && providerFlag !== 'local'
      ? (providerFlag as 'modal' | 'together' | 'cf-workers-ai')
      : target === 'modal-vllm'
        ? 'modal'
        : target === 'together'
          ? 'together'
          : target === 'cf-workers-ai'
            ? 'cf-workers-ai'
            : null

  const projectId = getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ?? ctx.app ?? 'default'
  const evalVerdict =
    (await resolveEvalVerdict(flags, cwd, dryRun ? 'passed' : 'inconclusive')) ?? 'inconclusive'
  const holderRunnerId = getStringFlag(flags, 'holderRunnerId', 'holder-runner-id') ?? 'cli-runner'
  const holderAgentId = getStringFlag(flags, 'holderAgentId', 'holder-agent-id') ?? 'ml-deploy'
  const ticketId = getStringFlag(flags, 'ticketId', 'ticket-id')
  const ttlSeconds = getNumberFlag(flags, 'ttlSeconds', 'ttl-seconds')

  const { providersCfg, mutex, authError } = await resolveMutexAndProviders({
    commandId,
    flags,
    env: envRaw as TargetEnv,
    dryRun,
    ctx,
    defaultToInMemory: true,
  })
  if (authError) return authError

  // Pre-validate remote credentials before acquiring cloud canary mutex
  if (shouldSubmit && remoteKind && evalVerdict === 'passed' && canaryPct >= 1 && canaryPct <= 50) {
    const missingAuth = checkRemoteDeployAuth(commandId, remoteKind, providersCfg)
    if (missingAuth) return missingAuth
  }

  const effectiveMutex = mutex ?? new InMemoryCanaryMutex()

  const result = await planCanaryDeploy(
    {
      projectId,
      env: envRaw as TargetEnv,
      candidateId,
      target: target as DeployTargetRuntime,
      canaryPct,
      evalVerdict,
      holderRunnerId,
      holderAgentId,
      ticketId,
      ttlSeconds,
    },
    effectiveMutex,
  )

  const baseData = {
    ...result,
    lockLeaseId: result.lockLease?.lease_id ?? null,
    fencingToken: result.lockLease?.fencing_token ?? null,
  }

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: result.blocker ? result.blocker.toUpperCase() : 'CANARY_DEPLOY_BLOCKED',
      category: result.exitCode === EXIT_CODES.INVALID_ARGS ? 'args' : 'gate',
      reason: result.reason,
      exitCode: result.exitCode,
      status: result.exitCode === EXIT_CODES.INVALID_ARGS ? 'failed' : 'blocked',
      verdict: 'failed',
      data: baseData,
    })
  }

  if (shouldSubmit && remoteKind) {
    try {
      const remoteDeploy = await dispatchRemoteRouteUpdate({
        remoteKind,
        providersCfg,
        projectId,
        env: envRaw as TargetEnv,
        candidateId,
        baseModel: getStringFlag(flags, 'baseModel', 'base-model', 'base'),
        canaryPct,
        action: 'canary',
        fetchFn: ctx.fetchFn,
      })
      return okEnvelope(
        commandId,
        {
          ...baseData,
          submitted: true,
          remoteDeploy,
        },
        'passed',
      )
    } catch (err) {
      if (result.lockLease) {
        try {
          await effectiveMutex.release(result.lockLease.lock_key, result.lockLease.lease_id)
        } catch {
          // Best-effort lock release on downstream deploy failure
        }
      }
      throw err
    }
  }

  return okEnvelope(commandId, baseData, 'passed')
}

async function handleModelRoute(
  commandId: string,
  flags: Record<string, unknown>,
  cwd: string,
  dryRun: boolean,
  ctx: MlExecuteContext,
): Promise<CliEnvelope<unknown>> {
  const action = getStringFlag(flags, 'action')
  if (action !== 'status' && action !== 'promote' && action !== 'rollback') {
    throw new InvalidArgsError(
      'Missing or invalid flag --action. Expected one of: status, promote, rollback.',
    )
  }
  const envRaw = getStringFlag(flags, 'env')
  if (envRaw !== 'local' && envRaw !== 'sandbox' && envRaw !== 'production') {
    throw new InvalidArgsError(
      'Missing or invalid flag --env. Expected one of: local, sandbox, production.',
    )
  }

  const candidateId = getStringFlag(flags, 'candidate')
  if (action === 'promote' && !candidateId) {
    throw new InvalidArgsError('Flag --candidate is required when --action promote is specified.')
  }

  const providerFlag = getStringFlag(flags, 'provider')
  if (
    providerFlag !== undefined &&
    providerFlag !== 'local' &&
    providerFlag !== 'modal' &&
    providerFlag !== 'together' &&
    providerFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --provider "${providerFlag}". Expected one of: local, modal, together, cf-workers-ai.`,
    )
  }
  const targetFlag = getStringFlag(flags, 'target')
  if (
    targetFlag !== undefined &&
    targetFlag !== 'modal-vllm' &&
    targetFlag !== 'together' &&
    targetFlag !== 'sglang' &&
    targetFlag !== 'cf-workers-ai'
  ) {
    throw new InvalidArgsError(
      `Invalid --target "${targetFlag}". Expected one of: modal-vllm, together, sglang, cf-workers-ai.`,
    )
  }

  const submitFlag = getBooleanFlag(flags, 'submit') ?? false
  const liveFlag = getBooleanFlag(flags, 'live') ?? false
  const shouldSubmit = !dryRun && submitFlag
  const remoteKind: 'modal' | 'together' | 'cf-workers-ai' | null =
    providerFlag && providerFlag !== 'local'
      ? (providerFlag as 'modal' | 'together' | 'cf-workers-ai')
      : targetFlag === 'together'
        ? 'together'
        : targetFlag === 'cf-workers-ai'
          ? 'cf-workers-ai'
          : targetFlag === 'modal-vllm' || submitFlag
            ? 'modal'
            : null

  const projectId = getStringFlag(flags, 'project', 'app', 'projectId', 'project-id') ?? ctx.app ?? 'default'
  const baselineModelId = getStringFlag(flags, 'baselineModelId', 'baseline-model-id')
  const evalVerdict = await resolveEvalVerdict(flags, cwd)
  const autonomyLevel = getStringFlag(flags, 'autonomyLevel', 'autonomy-level') as
    | AutonomyLevel
    | undefined
  const activeCanaryLeaseId = getStringFlag(
    flags,
    'activeCanaryLeaseId',
    'active-canary-lease-id',
  )
  const rawApproval = getRawFlag(flags, 'humanApproval', 'human-approval')
  const humanApproval =
    rawApproval !== undefined
      ? ((await loadJsonValue(rawApproval, cwd, 'human-approval')) as HumanApproval)
      : undefined

  const { providersCfg, mutex: effectiveMutex, authError } = await resolveMutexAndProviders({
    commandId,
    flags,
    env: envRaw as TargetEnv,
    dryRun,
    ctx,
    defaultToInMemory: false,
  })
  if (authError) return authError

  if ((action === 'promote' || action === 'rollback') && shouldSubmit && remoteKind) {
    // Only pre-check remote auth when gates would otherwise pass so A4 / eval gate errors take priority
    const gatesCouldPass =
      action === 'rollback' || (evalVerdict === 'passed' && humanApproval !== undefined)
    if (gatesCouldPass) {
      const missingAuth = checkRemoteDeployAuth(commandId, remoteKind, providersCfg)
      if (missingAuth) return missingAuth
    }
  }

  const result = await planRoutePromote(
    {
      projectId,
      env: envRaw as TargetEnv,
      action,
      candidateId,
      baselineModelId,
      evalVerdict,
      autonomyLevel,
      humanApproval,
      activeCanaryLeaseId,
    },
    effectiveMutex,
  )

  if (result.status === 'blocked') {
    return errEnvelope(commandId, {
      code: result.a4Action ?? 'ROUTE_BLOCKED',
      category: result.exitCode === EXIT_CODES.AWAITING_AUTH ? 'auth' : 'gate',
      reason: result.reason,
      exitCode: result.exitCode,
      status: 'blocked',
      verdict: 'failed',
      data: result,
    })
  }

  let remoteRoute: unknown = undefined
  if ((action === 'promote' || action === 'rollback') && shouldSubmit && remoteKind) {
    remoteRoute = await dispatchRemoteRouteUpdate({
      remoteKind,
      providersCfg,
      projectId,
      env: envRaw as TargetEnv,
      candidateId: action === 'promote' ? candidateId : baselineModelId,
      baseModel: getStringFlag(flags, 'baseModel', 'base-model', 'base'),
      canaryPct: action === 'promote' ? 100 : 0,
      action,
      fetchFn: ctx.fetchFn,
    })
  }

  let simulation: {
    stats: ReturnType<FourTierMlRouter['getStats']>
    results: Awaited<ReturnType<FourTierMlRouter['route']>>[]
  } | null = null

  const rawSpec = getRawFlag(flags, 'spec')
  const rawRequests = getRawFlag(flags, 'requests')
  if (action === 'status' && rawSpec !== undefined && rawRequests !== undefined) {
    const spec = await loadDomainSpecInput(rawSpec, cwd)
    const loadedReqs = await loadJsonValue(rawRequests, cwd, 'requests')
    if (!Array.isArray(loadedReqs)) {
      throw new InvalidArgsError('--requests must be a JSON array of MlRouteRequest.')
    }

    let invokeL1: TierModelInvoker | undefined = undefined
    let invokeL1_5: TierModelInvoker | undefined = undefined
    let invokeL2: TierModelInvoker = async ({ request }) => ({
      outputText: JSON.stringify({ evaluated: request.operationId, surface: request.surface }),
      confidence: 0.99,
      tokensIn: 100,
      tokensOut: 50,
      costUsd: 0.015,
      latencyMs: 250,
      schemaOk: true,
    })
    let l1ProviderName = 'modal-vllm'
    let l15ProviderName = 'modal-vllm'
    let l2ProviderName = 'openrouter'

    if (liveFlag) {
      const selectedL1 =
        providerFlag && providerFlag !== 'local'
          ? (providerFlag as 'together' | 'modal' | 'cf-workers-ai')
          : providersCfg.together.configured
            ? 'together'
            : providersCfg.modal.configured && providersCfg.modal.inferenceUrl
              ? 'modal'
              : providersCfg.cfWorkersAi.configured
                ? 'cf-workers-ai'
                : null

      if (!selectedL1) {
        return errEnvelope(commandId, {
          code: 'PROVIDER_AUTH_MISSING',
          category: 'auth',
          reason:
            'Live 4-tier routing (--live) requires configured Together, Modal (with MODAL_INFERENCE_URL), or Cloudflare Workers AI credentials.',
          hint: 'Set TOGETHER_API_KEY, MODAL_TOKEN_ID+MODAL_TOKEN_SECRET+MODAL_INFERENCE_URL, or CLOUDFLARE_ACCOUNT_ID+CLOUDFLARE_AI_API_TOKEN.',
          exitCode: EXIT_CODES.AWAITING_AUTH,
          status: 'blocked',
          verdict: 'failed',
          data: result,
        })
      }

      if (selectedL1 === 'together') {
        if (!providersCfg.together.apiKey) {
          return errEnvelope(commandId, {
            code: 'PROVIDER_AUTH_MISSING',
            category: 'auth',
            reason: 'Missing TOGETHER_API_KEY for live Together L1 routing.',
            hint: 'Set TOGETHER_API_KEY in environment or ~/.config/aisaas/ml-providers.json.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            status: 'blocked',
            verdict: 'failed',
            data: result,
          })
        }
        const together = new TogetherAdapter({
          apiKey: providersCfg.together.apiKey,
          baseUrl: providersCfg.together.baseUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1 = together.createTierInvoker()
        invokeL2 = together.createTierInvoker({
          inputCostPer1kTokensUsd: 0.0008,
          outputCostPer1kTokensUsd: 0.0008,
        })
        l1ProviderName = 'together'
        l2ProviderName = 'together'
      } else if (selectedL1 === 'modal') {
        if (
          !providersCfg.modal.tokenId ||
          !providersCfg.modal.tokenSecret ||
          !providersCfg.modal.inferenceUrl
        ) {
          return errEnvelope(commandId, {
            code: 'PROVIDER_AUTH_MISSING',
            category: 'auth',
            reason:
              'Missing MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, or MODAL_INFERENCE_URL for live Modal routing.',
            hint: 'Set MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_INFERENCE_URL in environment or ~/.config/aisaas/ml-providers.json.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            status: 'blocked',
            verdict: 'failed',
            data: result,
          })
        }
        const modal = new ModalAdapter({
          tokenId: providersCfg.modal.tokenId,
          tokenSecret: providersCfg.modal.tokenSecret,
          inferenceUrl: providersCfg.modal.inferenceUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1 = modal.createTierInvoker()
        invokeL1_5 = modal.createTierInvoker()
        invokeL2 = modal.createTierInvoker({
          inputCostPer1kTokensUsd: 0.0009,
          outputCostPer1kTokensUsd: 0.0009,
        })
        l1ProviderName = 'modal-vllm'
        l15ProviderName = 'modal-vllm'
        l2ProviderName = 'modal-vllm'
      } else {
        if (!providersCfg.cfWorkersAi.accountId || !providersCfg.cfWorkersAi.apiToken) {
          return errEnvelope(commandId, {
            code: 'PROVIDER_AUTH_MISSING',
            category: 'auth',
            reason:
              'Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_AI_API_TOKEN for live Cloudflare Workers AI routing.',
            hint: 'Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN in environment or ~/.config/aisaas/ml-providers.json.',
            exitCode: EXIT_CODES.AWAITING_AUTH,
            status: 'blocked',
            verdict: 'failed',
            data: result,
          })
        }
        const cf = new CfWorkersAiAdapter({
          accountId: providersCfg.cfWorkersAi.accountId,
          apiToken: providersCfg.cfWorkersAi.apiToken,
          baseUrl: providersCfg.cfWorkersAi.baseUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1 = cf.createTierInvoker({ candidateId })
        l1ProviderName = 'cf-workers-ai'
      }

      if (
        !invokeL1_5 &&
        providersCfg.modal.configured &&
        providersCfg.modal.tokenId &&
        providersCfg.modal.tokenSecret &&
        providersCfg.modal.inferenceUrl
      ) {
        const modalVlm = new ModalAdapter({
          tokenId: providersCfg.modal.tokenId,
          tokenSecret: providersCfg.modal.tokenSecret,
          inferenceUrl: providersCfg.modal.inferenceUrl,
          fetchFn: ctx.fetchFn,
        })
        invokeL1_5 = modalVlm.createTierInvoker()
        l15ProviderName = 'modal-vllm'
      }
    }

    const router = new FourTierMlRouter({
      projectId,
      env: envRaw as TargetEnv,
      spec,
      models: {
        l1: {
          provider: l1ProviderName,
          model: candidateId ?? 'qwen3.5-4b-lora',
          tier: 'L1',
        },
        l1_5: {
          provider: l15ProviderName,
          model: getStringFlag(flags, 'vlmModel', 'vlm-model') ?? 'qwen3.5-vl-4b-lora',
          tier: 'L1.5',
        },
        l2: {
          provider: l2ProviderName,
          model: baselineModelId ?? 'teacher-l2',
          tier: 'L2',
        },
      },
      invokeL1,
      invokeL1_5,
      invokeL2,
    })
    const results = []
    for (const req of loadedReqs as MlRouteRequest[]) {
      results.push(await router.route(req))
    }
    simulation = {
      stats: router.getStats(),
      results,
    }
  }

  const data = {
    ...result,
    ...(remoteRoute !== undefined ? { submitted: true, remoteRoute } : {}),
    ...(liveFlag ? { live: true } : {}),
    ...(simulation ? { simulation } : {}),
  }

  return okEnvelope(commandId, data, 'passed')
}

const LEGACY_TO_CANONICAL_ML_COMMAND_ID: Record<string, string> = {
  'provider.status': 'ml.provider.status',
  'dataset.export': 'ml.dataset.export',
  'dataset.synth': 'ml.dataset.synth',
  'dataset.curate': 'ml.dataset.curate',
  'dataset.audit': 'ml.dataset.audit',
  'model.sync-spec': 'ml.model.sync-spec',
  'model.train': 'ml.model.train',
  'model.eval': 'ml.model.eval',
  'model.quantize': 'ml.model.quantize',
  'model.deploy': 'ml.model.deploy',
  'model.route': 'ml.model.route',
}

export async function execute(
  commandId: string,
  ctx: MlExecuteContext = {},
): Promise<CliEnvelope<unknown>> {
  const canonicalId = LEGACY_TO_CANONICAL_ML_COMMAND_ID[commandId] ?? commandId
  const flags = ctx.flags ?? {}
  const baseCwd = ctx.cwd ?? getDefaultCwd()
  const dirFlag = getStringFlag(flags, 'dir')
  let cwd = ctx.projectDir ?? baseCwd
  if (dirFlag) {
    const { path } = await loadFsPath()
    cwd = path.resolve(baseCwd, dirFlag)
  }
  const dryRun = Boolean(ctx.dryRun ?? getBooleanFlag(flags, 'dry-run', 'dryRun') ?? false)

  try {
    switch (canonicalId) {
      case 'ml.provider.status':
        return await handleProviderStatus(canonicalId, flags, ctx)
      case 'ml.dataset.export':
        return await handleDatasetExport(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.dataset.synth':
        return await handleDatasetSynth(canonicalId, flags, cwd, dryRun)
      case 'ml.dataset.curate':
        return await handleDatasetCurate(canonicalId, flags, cwd, dryRun)
      case 'ml.dataset.audit':
        return await handleDatasetAudit(canonicalId, flags, cwd)
      case 'ml.model.sync-spec':
        return await handleModelSyncSpec(canonicalId, flags, cwd, dryRun)
      case 'ml.model.train':
        return await handleModelTrain(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.eval':
        return await handleModelEval(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.quantize':
        return await handleModelQuantize(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.deploy':
        return await handleModelDeploy(canonicalId, flags, cwd, dryRun, ctx)
      case 'ml.model.route':
        return await handleModelRoute(canonicalId, flags, cwd, dryRun, ctx)
      default:
        return errEnvelope(canonicalId, {
          code: 'UNKNOWN_COMMAND',
          category: 'args',
          reason: `Unknown ML plugin command: ${commandId}`,
          exitCode: EXIT_CODES.INVALID_ARGS,
          verdict: 'not_applicable',
        })
    }
  } catch (err) {
    if (err instanceof ModalStubGatewayError) {
      return errEnvelope(canonicalId, {
        code: 'MODAL_STUB_GATEWAY',
        category: 'gate',
        reason: err.message,
        hint: 'Train, quantize, and mount live vLLM model weights on Modal volume `aisaas-ml-models` (live_weights_mounted=true) before shifting live traffic.',
        exitCode: EXIT_CODES.GATE_FAILED,
        status: 'blocked',
        verdict: 'failed',
        data: {
          stub_gateway: true,
          live_weights_mounted: false,
        },
      })
    }
    if (err instanceof InvalidArgsError) {
      return errEnvelope(canonicalId, {
        code: 'INVALID_ARGS',
        category: 'args',
        reason: err.message,
        hint: err.hint,
        exitCode: EXIT_CODES.INVALID_ARGS,
        verdict: 'not_applicable',
      })
    }
    if (
      err instanceof ZodError ||
      (err && typeof err === 'object' && (err as { name?: string }).name === 'ZodError' && Array.isArray((err as { issues?: unknown }).issues))
    ) {
      return errEnvelope(canonicalId, {
        code: 'INVALID_ARGS',
        category: 'args',
        reason: formatZodError(err as ZodError, 'Input schema validation failed'),
        hint: 'Inspect required flags and payload schema with `aisaas schema <command> --json`.',
        exitCode: EXIT_CODES.INVALID_ARGS,
        verdict: 'not_applicable',
      })
    }
    if (err instanceof AisaasError && err.code === 'VALIDATION_ERROR') {
      return errEnvelope(canonicalId, {
        code: 'INVALID_ARGS',
        category: 'args',
        reason: err.message,
        exitCode: EXIT_CODES.INVALID_ARGS,
        verdict: 'not_applicable',
      })
    }
    return errEnvelope(canonicalId, {
      code: 'ML_EXECUTION_FAILED',
      category: 'execution',
      reason: (err as Error)?.message ?? String(err),
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      verdict: 'failed',
    })
  }
}
