import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CliEnvelope } from '@aisaaskit/contracts'

// C01: `--brief` keeps the decision-relevant parts of a JSON envelope small for agents,
// and parks the full envelope in a local file that can be read on demand.

const MAX_ARRAY_ITEMS = 10
const MAX_STRING = 400
const MAX_DEPTH = 4
// Keys whose contents are always kept in full: blockers, failures, decisions and next steps.
const KEEP_FULL_RE = /^(blockers?|preview_blockers|failures?|failed(_\w+)?|errors?|next(_\w+)?|missing|blocked_by|evidence(_\w+)?|target|verdict|status|ok|summary)$/i

function isFailureItem(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  const o = item as Record<string, unknown>
  if (o.ok === false || o.passed === false) return true
  const s = String(o.status ?? o.verdict ?? o.severity ?? o.level ?? '').toLowerCase()
  return ['failed', 'fail', 'error', 'blocked', 'critical', 'high', 'inconclusive'].includes(s)
}

function shrink(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}… [${value.length} chars]` : value
  }
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) {
    return Array.isArray(value) ? { _omitted_items: value.length } : { _omitted_keys: Object.keys(value).length }
  }
  if (Array.isArray(value)) {
    if (value.length <= MAX_ARRAY_ITEMS) return value.map((v) => shrink(v, depth + 1))
    const failures = value.filter(isFailureItem)
    const kept = failures.length > 0 ? failures : value.slice(0, MAX_ARRAY_ITEMS)
    return {
      _total: value.length,
      _kept: failures.length > 0 ? 'failures' : `first_${MAX_ARRAY_ITEMS}`,
      items: kept.map((v) => shrink(v, depth + 1)),
    }
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = KEEP_FULL_RE.test(k) ? v : shrink(v, depth + 1)
  }
  return out
}

export function briefEnvelope(envelope: CliEnvelope): CliEnvelope & { full_output_path?: string } {
  let fullPath: string | undefined
  try {
    const dir = join(tmpdir(), 'aisaas-runs')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const rawId = String(envelope.run_id ?? envelope.request_id ?? Date.now())
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || String(Date.now())
    fullPath = join(dir, `${safeId}.json`)
    writeFileSync(fullPath, JSON.stringify(envelope), { mode: 0o600 })
  } catch {
    fullPath = undefined
  }
  return {
    ...envelope,
    data: shrink(envelope.data, 0),
    ...(fullPath ? { full_output_path: fullPath } : {}),
  }
}
