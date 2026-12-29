import * as fs from 'node:fs'
import * as path from 'node:path'
import type { TargetEnv } from '@aisaaskit/core'
import {
  EXIT_CODES,
  type CliEnvelope,
  type CliStatus,
  type ExitCode,
  type Verdict,
} from '@aisaaskit/contracts'
import type { ZodError } from 'zod'
import {
  parseDomainSpec,
  validateSpecIntegrity,
  type DomainRule,
  type DomainRuleSpec,
} from './sync-spec.js'
import type { CanaryMutexClient } from './train.js'

export class InvalidArgsError extends Error {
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
  spawnSyncFn?: (
    cmd: string,
    args: readonly string[],
    opts: { env?: Record<string, string | undefined>; encoding: 'utf8'; timeout?: number },
  ) => { status: number | null; stdout: string; stderr: string; error?: Error }
  sleepFn?: (ms: number) => Promise<void>
}

export function getDefaultCwd(): string {
  const proc = (globalThis as { process?: { cwd?: () => string } }).process
  return typeof proc?.cwd === 'function' ? proc.cwd() : '.'
}

export function okEnvelope<T>(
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

export function errEnvelope<T = unknown>(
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

export function getRawFlag(flags: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (flags[key] !== undefined) return flags[key]
  }
  return undefined
}

export function getStringFlag(flags: Record<string, unknown>, ...keys: string[]): string | undefined {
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

export function getNumberFlag(flags: Record<string, unknown>, ...keys: string[]): number | undefined {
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

export function getBooleanFlag(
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

export async function loadJsonValue(
  raw: unknown,
  cwd: string,
  label: string,
): Promise<unknown> {
  if (raw === undefined || raw === null) {
    throw new InvalidArgsError(`Missing required input "${label}".`)
  }
  if (typeof raw === 'string') {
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

export async function loadDomainSpecInput(raw: unknown, cwd: string): Promise<DomainRuleSpec> {
  if (raw === undefined || raw === null) {
    throw new InvalidArgsError('Missing required --spec <path-to-domain-rules.json|yaml>.')
  }
  let spec: DomainRuleSpec
  if (typeof raw === 'string') {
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

export function formatZodError(err: ZodError, contextPrefix?: string): string {
  const details = err.issues.map((issue) => {
    const pathStr = issue.path.length > 0 ? issue.path.join('.') : '<root>'
    return `${pathStr}: ${issue.message}`
  })
  const joined = details.join('; ')
  return contextPrefix ? `${contextPrefix} (${joined})` : joined
}

export function resolveRuleLabelClass(rule: DomainRule | null): string {
  if (!rule) return 'synthetic'
  if (rule.label && rule.label.trim().length > 0) return rule.label.trim()
  if (rule.category && rule.category.trim().length > 0) return rule.category.trim()
  return rule.id
}

export function computeLabelDistribution(
  records: ReadonlyArray<{ labelClass?: string }>,
): Record<string, number> {
  const dist: Record<string, number> = {}
  for (const rec of records) {
    const key = typeof rec.labelClass === 'string' && rec.labelClass.length > 0 ? rec.labelClass : 'unknown'
    dist[key] = (dist[key] ?? 0) + 1
  }
  return dist
}

export function parseSimpleConfigYaml(content: string): Record<string, unknown> {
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

export async function loadJsonOrJsonlValue(
  raw: unknown,
  cwd: string,
  label: string,
): Promise<unknown> {
  if (typeof raw === 'string' && /\.jsonl$/i.test(raw.trim())) {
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

export async function writeJsonFile(filePath: string, payload: unknown): Promise<void> {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

export async function writeJsonlFile(filePath: string, items: readonly unknown[]): Promise<void> {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const body = items.map((item) => JSON.stringify(item)).join('\n') + (items.length > 0 ? '\n' : '')
  fs.writeFileSync(filePath, body, 'utf8')
}

export async function resolveEvalVerdict(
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
      if (
        parsed.verdict === 'passed' &&
        parsed.promotable === false &&
        (parsed.baselineComparison !== null ||
          (Array.isArray(parsed.incomparabilityReasons) && parsed.incomparabilityReasons.length > 0))
      ) {
        return 'inconclusive'
      }
      return parsed.verdict as Verdict
    }
    throw new InvalidArgsError('Provided --eval-report does not contain a valid "verdict" field.')
  }
  return defaultVerdict
}

export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x100000000
  }
}

export function normalizeBboxTuple(raw: unknown): [number, number, number, number] {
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

export function parseOptionalTargetEnvFlag(flags: Record<string, unknown>): TargetEnv | undefined {
  const raw = getStringFlag(flags, 'env')
  if (raw === undefined) return undefined
  if (raw === 'local' || raw === 'sandbox' || raw === 'production') {
    return raw
  }
  throw new InvalidArgsError(`Invalid --env "${raw}". Expected local, sandbox, or production.`)
}

