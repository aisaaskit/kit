export type AisaasErrorCode =
  | 'VALIDATION_ERROR'
  | 'SECRET_IN_CONFIG'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'DAILY_COST_CAP_EXCEEDED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SSRF_BLOCKED'
  | 'CIRCUIT_OPEN'
  | 'WEBHOOK_INVALID_SIGNATURE'
  | 'GRAPH_INVALID'
  | 'INTERNAL_ERROR'

export interface AisaasErrorOptions {
  status?: number
  category?: string
  retryable?: boolean
  details?: Record<string, unknown>
  cause?: unknown
}

const AISAAS_ERROR_BRAND = Symbol.for('@aisaaskit/core/AisaasError')

export class AisaasError extends Error {
  readonly [AISAAS_ERROR_BRAND] = true as const
  readonly code: AisaasErrorCode
  readonly status: number
  readonly category: string
  readonly retryable: boolean
  readonly details?: Record<string, unknown>

  constructor(code: AisaasErrorCode, message: string, options: AisaasErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'AisaasError'
    this.code = code
    this.status = options.status ?? defaultStatusForCode(code)
    this.category = options.category ?? defaultCategoryForCode(code)
    this.retryable = options.retryable ?? defaultRetryableForCode(code)
    this.details = options.details
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      category: this.category,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    }
  }
}

export function isAisaasError(err: unknown): err is AisaasError {
  return (
    err instanceof AisaasError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as Record<symbol, unknown>)[AISAAS_ERROR_BRAND] === true)
  )
}

function defaultRetryableForCode(code: AisaasErrorCode): boolean {
  return code === 'RATE_LIMITED' || code === 'CIRCUIT_OPEN'
}

function defaultStatusForCode(code: AisaasErrorCode): number {
  switch (code) {
    case 'VALIDATION_ERROR':
    case 'SECRET_IN_CONFIG':
    case 'GRAPH_INVALID':
      return 400
    case 'UNAUTHORIZED':
    case 'WEBHOOK_INVALID_SIGNATURE':
      return 401
    case 'FORBIDDEN':
    case 'SSRF_BLOCKED':
      return 403
    case 'NOT_FOUND':
      return 404
    case 'IDEMPOTENCY_CONFLICT':
      return 409
    case 'QUOTA_EXCEEDED':
    case 'RATE_LIMITED':
    case 'DAILY_COST_CAP_EXCEEDED':
      return 429
    case 'CIRCUIT_OPEN':
      return 503
    case 'INTERNAL_ERROR':
      return 500
  }
}

function defaultCategoryForCode(code: AisaasErrorCode): string {
  switch (code) {
    case 'VALIDATION_ERROR':
    case 'SECRET_IN_CONFIG':
    case 'GRAPH_INVALID':
      return 'validation'
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
    case 'WEBHOOK_INVALID_SIGNATURE':
      return 'auth'
    case 'QUOTA_EXCEEDED':
    case 'RATE_LIMITED':
    case 'DAILY_COST_CAP_EXCEEDED':
      return 'entitlement'
    case 'SSRF_BLOCKED':
      return 'security'
    case 'CIRCUIT_OPEN':
      return 'upstream'
    case 'IDEMPOTENCY_CONFLICT':
      return 'conflict'
    case 'NOT_FOUND':
      return 'not_found'
    case 'INTERNAL_ERROR':
      return 'internal'
  }
}
