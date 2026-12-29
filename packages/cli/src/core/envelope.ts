import { randomBytes } from 'node:crypto'
import {
  EXIT_CODES,
  type CliEnvelope,
  type CliError,
  type CliStatus,
  type ExitCode,
  type Verdict,
} from '@aisaaskit/contracts'

export class CliExecutionError extends Error {
  readonly code: string
  readonly category: string
  readonly reason: string
  readonly retryable: boolean
  readonly hint?: string
  readonly exitCode: ExitCode
  readonly data: unknown | null
  readonly verdict?: Verdict
  readonly details?: Record<string, unknown>

  constructor(opts: {
    code: string
    category: string
    reason: string
    exitCode: ExitCode
    retryable?: boolean
    hint?: string
    data?: unknown | null
    verdict?: Verdict
    details?: Record<string, unknown>
  }) {
    super(opts.reason)
    this.name = 'CliExecutionError'
    this.code = opts.code
    this.category = opts.category
    this.reason = opts.reason
    this.retryable = opts.retryable ?? false
    this.hint = opts.hint
    this.exitCode = opts.exitCode
    this.data = opts.data ?? null
    this.verdict = opts.verdict
    this.details = opts.details
  }

  toCliError(): CliError {
    const err: CliError = {
      code: this.code,
      category: this.category,
      reason: this.reason,
      retryable: this.retryable,
      exit_code: this.exitCode,
    }
    if (this.hint) {
      err.hint = this.hint
    }
    if (this.details) {
      err.details = this.details
    }
    return err
  }
}

export function makeId(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

export interface CommandResult<T = unknown> {
  exitCode: ExitCode
  envelope: CliEnvelope<T>
  jsonlItems?: unknown[]
  suppressStdout?: boolean
}

export function okResult<T>(
  commandId: string,
  data: T,
  opts?: {
    status?: CliStatus
    verdict?: Verdict
    notices?: string[]
    runId?: string
    requestId?: string
    jsonlItems?: unknown[]
  },
): CommandResult<T> {
  return {
    exitCode: EXIT_CODES.OK,
    envelope: {
      schema_version: 1,
      command_id: commandId,
      run_id: opts?.runId ?? makeId('run'),
      request_id: opts?.requestId ?? makeId('req'),
      ok: true,
      status: opts?.status ?? 'completed',
      verdict: opts?.verdict ?? 'not_applicable',
      data,
      error: null,
      notices: opts?.notices ?? [],
    },
    jsonlItems: opts?.jsonlItems,
  }
}

export function errorResult<T = unknown>(
  commandId: string,
  err: CliExecutionError,
  opts?: {
    status?: CliStatus
    notices?: string[]
    runId?: string
    requestId?: string
  },
): CommandResult<T> {
  const status: CliStatus =
    opts?.status ??
    (err.exitCode === EXIT_CODES.AWAITING_AUTH || err.exitCode === EXIT_CODES.FORBIDDEN
      ? 'blocked'
      : 'failed')

  return {
    exitCode: err.exitCode,
    envelope: {
      schema_version: 1,
      command_id: commandId,
      run_id: opts?.runId ?? makeId('run'),
      request_id: opts?.requestId ?? makeId('req'),
      ok: false,
      status,
      verdict: err.verdict ?? (err.exitCode === EXIT_CODES.GATE_FAILED ? 'failed' : 'not_applicable'),
      data: (err.data as T | null) ?? null,
      error: err.toCliError(),
      notices: opts?.notices ?? [],
      can_proceed: false,
    },
  }
}

export function gateFailedResult<T>(
  commandId: string,
  data: T,
  reason: string,
  code = 'GATE_FAILED',
  hint?: string,
  opts?: { notices?: string[] },
): CommandResult<T> {
  return errorResult<T>(
    commandId,
    new CliExecutionError({
      code,
      category: 'gate',
      reason,
      exitCode: EXIT_CODES.GATE_FAILED,
      retryable: false,
      hint,
      data,
      verdict: 'failed',
    }),
    opts,
  )
}

export type NormalizedCheckStatus = 'pass' | 'fail' | 'warn' | 'skip'

export function normalizeCheckStatus(
  check: {
    passed: boolean
    status?: string
    severity?: string
    skipped?: boolean
    message?: string
    details?: unknown
  },
  opts?: { treatPassedWarningAsWarn?: boolean },
): NormalizedCheckStatus {
  if (
    check.status === 'pass' ||
    check.status === 'fail' ||
    check.status === 'warn' ||
    check.status === 'skip'
  ) {
    return check.status
  }
  const detailsSkipped =
    Boolean(check.details) &&
    typeof check.details === 'object' &&
    (check.details as Record<string, unknown>).skipped === true
  if (check.skipped === true || detailsSkipped) {
    return 'skip'
  }
  if (!check.passed) {
    return check.severity === 'warning' ? 'warn' : 'fail'
  }
  if (opts?.treatPassedWarningAsWarn && check.severity === 'warning') {
    return 'warn'
  }
  if (check.message && /^warning\b|\(warning[;)]/i.test(check.message)) {
    return 'warn'
  }
  return 'pass'
}

export function withNormalizedCheckStatus<
  T extends {
    passed: boolean
    status?: NormalizedCheckStatus
    severity?: string
    skipped?: boolean
    message?: string
    details?: unknown
  },
>(checks: T[], opts?: { treatPassedWarningAsWarn?: boolean }): Array<T & { status: NormalizedCheckStatus }> {
  return checks.map((c) => ({
    ...c,
    status: normalizeCheckStatus(c, opts),
  }))
}
