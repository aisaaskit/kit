import { AisaasError, canonicalJson, sha256Hex } from '@aisaaskit/core'
import { z } from 'zod'

export const RuleSeveritySchema = z.enum(['critical', 'high', 'medium', 'low'])
export type RuleSeverity = z.infer<typeof RuleSeveritySchema>

export const NegationRuleSchema = z.object({
  scope: z.enum(['clause_prefix', 'sentence_prefix', 'suffix']),
  window_chars: z.number().int().positive().max(500),
  stop_at_comma: z.boolean().optional(),
  match_suffix_condition: z.string().min(1).optional(),
  pattern: z.string().min(1),
})
export type NegationRule = z.infer<typeof NegationRuleSchema>

export const DomainRuleSchema = z.object({
  id: z.string().min(1),
  engine: z.string().min(1),
  label: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
  severity: RuleSeveritySchema,
  hot_surfaces: z.array(z.string().min(1)).optional(),
  hot_severity: RuleSeveritySchema.optional(),
  pattern: z.string().min(1),
  case_insensitive: z.boolean().default(true),
  normalize_separators: z.boolean().default(true),
  citation_code: z.string().min(1),
  surface_citation_overrides: z.record(z.string().min(1)).optional(),
  reason: z.string().min(1),
  safe_rewrite: z.string().min(1),
  negation_rules: z.array(NegationRuleSchema).default([]),
})
export type DomainRule = z.infer<typeof DomainRuleSchema>

export const ContextualExemptionSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  context_flag: z.string().min(1).optional(),
  include_pattern: z.string().min(1).optional(),
  exclude_pattern: z.string().min(1).optional(),
})
export type ContextualExemption = z.infer<typeof ContextualExemptionSchema>

export const ContextualCheckSchema = z.object({
  id: z.string().min(1),
  engine: z.string().min(1),
  severity: RuleSeveritySchema,
  surface: z.string().min(1),
  trigger_pattern: z.string().min(1),
  required_pattern: z.string().min(1),
  citation_code: z.string().min(1),
  reason: z.string().min(1),
  safe_rewrite: z.string().min(1),
  exemptions: z.array(ContextualExemptionSchema).default([]),
})
export type ContextualCheck = z.infer<typeof ContextualCheckSchema>

export const DomainRuleSpecSchema = z.object({
  spec_version: z.string().min(1),
  domain: z.string().min(1),
  surfaces: z.array(z.string().min(1)).min(1).default(['text', 'payload']),
  valid_citations: z.record(z.string().min(1)),
  forbidden_terms: z.array(z.string().min(1)).default([]),
  output_schema: z.record(z.unknown()).default({}),
  rules: z.array(DomainRuleSchema).default([]),
  contextual_checks: z.array(ContextualCheckSchema).default([]),
})
export type DomainRuleSpec = z.infer<typeof DomainRuleSpecSchema>

export interface RuleFinding {
  rule_id: string
  engine: string
  severity: RuleSeverity
  surface: string
  matched_text: string
  context_snippet: string
  citation_code: string
  reason: string
  safe_rewrite: string
  source_url: string | null
}

export interface ComplianceEvalInput {
  text: string
  surface: string
  tags?: string
  url_slug?: string
  source_url?: string | null
  context_flags?: Record<string, boolean>
}

export interface ComplianceEvalResult {
  findings: RuleFinding[]
  forbidden_term_hits: string[]
}

export interface ParityTestCase {
  id: string
  input: ComplianceEvalInput
}

export interface ParityMismatch {
  caseId: string
  tsResult: ComplianceEvalResult
  pyResult: ComplianceEvalResult
}

export interface ParityReport {
  passed: boolean
  specDigest: string
  totalCases: number
  mismatchedCases: ParityMismatch[]
  executedGeneratedTs: boolean
  executedGeneratedPy: boolean
}

export interface GeneratedBundles {
  specDigest: string
  tsCode: string
  pyCode: string
}

/**
 * Parses a minimal indentation-based YAML document or JSON document into a plain JS value.
 * Supports mappings, lists, quoted strings, numbers, booleans, null, and inline JSON literals.
 */
function parseScalarYaml(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed)
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    return JSON.parse(trimmed)
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function parseSimpleYaml(content: string): unknown {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.replace(/\t/g, '  '))
    .filter((line) => {
      const t = line.trim()
      return t.length > 0 && !t.startsWith('#')
    })

  let idx = 0

  function indentOf(line: string): number {
    let n = 0
    while (n < line.length && line[n] === ' ') n++
    return n
  }

  function parseBlock(minIndent: number): unknown {
    if (idx >= lines.length) return null
    const first = lines[idx]
    const baseIndent = indentOf(first)
    if (baseIndent < minIndent) return null
    if (first.trim().startsWith('- ')) {
      const arr: unknown[] = []
      while (idx < lines.length) {
        const line = lines[idx]
        const ind = indentOf(line)
        if (ind < baseIndent || !line.trim().startsWith('- ')) break
        const rest = line.slice(ind + 2).trim()
        idx++
        if (rest === '') {
          arr.push(parseBlock(ind + 2))
        } else {
          const colonIdx = findKeyValueColon(rest)
          if (colonIdx !== -1) {
            const obj: Record<string, unknown> = {}
            const k = unquoteKey(rest.slice(0, colonIdx).trim())
            const vRaw = rest.slice(colonIdx + 1).trim()
            obj[k] = vRaw === '' ? parseBlock(ind + 4) : parseScalarYaml(vRaw)
            while (idx < lines.length && indentOf(lines[idx]) >= ind + 2 && !lines[idx].trim().startsWith('- ')) {
              const subLine = lines[idx]
              const subInd = indentOf(subLine)
              const subTrim = subLine.trim()
              const subColon = findKeyValueColon(subTrim)
              if (subColon === -1) break
              idx++
              const sk = unquoteKey(subTrim.slice(0, subColon).trim())
              const sv = subTrim.slice(subColon + 1).trim()
              obj[sk] = sv === '' ? parseBlock(subInd + 2) : parseScalarYaml(sv)
            }
            arr.push(obj)
          } else {
            arr.push(parseScalarYaml(rest))
          }
        }
      }
      return arr
    }

    const obj: Record<string, unknown> = {}
    while (idx < lines.length) {
      const line = lines[idx]
      const ind = indentOf(line)
      if (ind < baseIndent) break
      if (ind > baseIndent) break
      const trimmed = line.trim()
      const colonIdx = findKeyValueColon(trimmed)
      if (colonIdx === -1) {
        throw new AisaasError('VALIDATION_ERROR', `Invalid YAML line: "${trimmed}"`)
      }
      idx++
      const key = unquoteKey(trimmed.slice(0, colonIdx).trim())
      const valRaw = trimmed.slice(colonIdx + 1).trim()
      obj[key] = valRaw === '' ? parseBlock(ind + 2) : parseScalarYaml(valRaw)
    }
    return obj
  }

  return parseBlock(0)
}

function unquoteKey(k: string): string {
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return k.slice(1, -1)
  }
  return k
}

function findKeyValueColon(s: string): number {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && inDouble) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === ':' && !inSingle && !inDouble) {
      const next = s[i + 1]
      if (next === undefined || next === ' ') return i
    }
  }
  return -1
}

/**
 * Parse and validate a language-agnostic domain rule spec from JSON or YAML string, or an already-parsed object.
 */
export function parseDomainSpec(raw: string | unknown): DomainRuleSpec {
  let parsedObj: unknown
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new AisaasError('VALIDATION_ERROR', 'Domain rule spec input is empty')
    }
    try {
      parsedObj = trimmed.startsWith('{') ? JSON.parse(trimmed) : parseSimpleYaml(trimmed)
    } catch (err) {
      if (err instanceof AisaasError) throw err
      throw new AisaasError('VALIDATION_ERROR', `Failed to parse domain spec: ${(err as Error).message}`, {
        cause: err,
      })
    }
  } else {
    parsedObj = raw
  }

  const result = DomainRuleSpecSchema.safeParse(parsedObj)
  if (!result.success) {
    throw new AisaasError('VALIDATION_ERROR', `Invalid domain rule spec: ${result.error.message}`, {
      details: { issues: result.error.issues },
    })
  }

  validateSpecIntegrity(result.data)
  return result.data
}

/**
 * Validates closed-vocabulary citation references and regex compilability.
 */
export function validateSpecIntegrity(spec: DomainRuleSpec): void {
  const validCites = new Set(Object.keys(spec.valid_citations))
  const seenRuleIds = new Set<string>()

  for (const rule of spec.rules) {
    if (seenRuleIds.has(rule.id)) {
      throw new AisaasError('VALIDATION_ERROR', `Duplicate rule id "${rule.id}" in domain spec`)
    }
    seenRuleIds.add(rule.id)

    if (!validCites.has(rule.citation_code)) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Rule "${rule.id}" references unknown citation_code "${rule.citation_code}" not in valid_citations`,
      )
    }
    if (rule.surface_citation_overrides) {
      for (const [surface, cite] of Object.entries(rule.surface_citation_overrides)) {
        if (!validCites.has(cite)) {
          throw new AisaasError(
            'VALIDATION_ERROR',
            `Rule "${rule.id}" override for surface "${surface}" references unknown citation_code "${cite}"`,
          )
        }
      }
    }

    assertRegexValid(rule.pattern, `rule:${rule.id}`)
    for (const neg of rule.negation_rules) {
      assertRegexValid(neg.pattern, `rule:${rule.id}:negation`)
      if (neg.match_suffix_condition) {
        assertRegexValid(neg.match_suffix_condition, `rule:${rule.id}:match_suffix_condition`)
      }
    }
  }

  for (const check of spec.contextual_checks) {
    if (seenRuleIds.has(check.id)) {
      throw new AisaasError('VALIDATION_ERROR', `Duplicate contextual check id "${check.id}" in domain spec`)
    }
    seenRuleIds.add(check.id)
    if (!validCites.has(check.citation_code)) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Contextual check "${check.id}" references unknown citation_code "${check.citation_code}"`,
      )
    }
    assertRegexValid(check.trigger_pattern, `check:${check.id}:trigger`)
    assertRegexValid(check.required_pattern, `check:${check.id}:required`)
    for (const ex of check.exemptions) {
      if (ex.include_pattern) assertRegexValid(ex.include_pattern, `check:${check.id}:ex:${ex.id}:include`)
      if (ex.exclude_pattern) assertRegexValid(ex.exclude_pattern, `check:${check.id}:ex:${ex.id}:exclude`)
    }
  }
}

function findMatchingGroupClose(pattern: string, openParenIdx: number): number {
  let depth = 0
  let inCharClass = false
  for (let i = openParenIdx; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevelRegexBranches(expr: string): string[] {
  const branches: string[] = []
  let depth = 0
  let inCharClass = false
  let start = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === '|' && depth === 0) {
      branches.push(expr.slice(start, i))
      start = i + 1
    }
  }
  branches.push(expr.slice(start))
  return branches
}

/**
 * Computes fixed character width of a regex sub-expression for Python `re` lookbehind compatibility.
 * Returns `null` whenever any variable-length quantifier (`*`, `+`, `?`, `{m,}`, `{m,n}` with m!=n)
 * or unequal-width alternation branch is present.
 */
function computeFixedRegexWidth(expr: string): number | null {
  const branches = splitTopLevelRegexBranches(expr)
  if (branches.length > 1) {
    let commonWidth: number | null = null
    for (const branch of branches) {
      const w = computeFixedRegexWidth(branch)
      if (w === null) return null
      if (commonWidth === null) commonWidth = w
      else if (commonWidth !== w) return null
    }
    return commonWidth ?? 0
  }

  let totalWidth = 0
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    let atomWidth = 1

    if (ch === '\\') {
      const next = expr[i + 1]
      if (next === undefined) return null
      if (next === 'b' || next === 'B' || next === 'A' || next === 'Z' || next === 'z') {
        atomWidth = 0
        i += 2
      } else if (next === 'x' && /^[0-9a-fA-F]{2}/.test(expr.slice(i + 2, i + 4))) {
        atomWidth = 1
        i += 4
      } else if (next === 'u') {
        const braceMatch = /^\{[0-9a-fA-F]+\}/.exec(expr.slice(i + 2))
        if (braceMatch) {
          atomWidth = 1
          i += 2 + braceMatch[0].length
        } else if (/^[0-9a-fA-F]{4}/.test(expr.slice(i + 2, i + 6))) {
          atomWidth = 1
          i += 6
        } else {
          atomWidth = 1
          i += 2
        }
      } else if (next === 'c' && expr[i + 2] !== undefined) {
        atomWidth = 1
        i += 3
      } else {
        atomWidth = 1
        i += 2
      }
    } else if (ch === '^' || ch === '$') {
      atomWidth = 0
      i += 1
    } else if (ch === '[') {
      let j = i + 1
      if (expr[j] === '^') j += 1
      if (expr[j] === ']') j += 1
      while (j < expr.length) {
        if (expr[j] === '\\') {
          j += 2
          continue
        }
        if (expr[j] === ']') break
        j += 1
      }
      atomWidth = 1
      i = j + 1
    } else if (ch === '(') {
      const closeIdx = findMatchingGroupClose(expr, i)
      if (closeIdx === -1) return null
      const body = expr.slice(i + 1, closeIdx)
      if (body.startsWith('?=') || body.startsWith('?!')) {
        atomWidth = 0
      } else if (body.startsWith('?<=') || body.startsWith('?<!')) {
        if (computeFixedRegexWidth(body.slice(3)) === null) return null
        atomWidth = 0
      } else if (body.startsWith('?:')) {
        const innerW = computeFixedRegexWidth(body.slice(2))
        if (innerW === null) return null
        atomWidth = innerW
      } else if (body.startsWith('?<')) {
        const gtIdx = body.indexOf('>')
        if (gtIdx === -1) return null
        const innerW = computeFixedRegexWidth(body.slice(gtIdx + 1))
        if (innerW === null) return null
        atomWidth = innerW
      } else {
        const innerW = computeFixedRegexWidth(body)
        if (innerW === null) return null
        atomWidth = innerW
      }
      i = closeIdx + 1
    } else {
      atomWidth = 1
      i += 1
    }

    // Inspect optional quantifier following this atom
    if (i < expr.length) {
      const q = expr[i]
      if (q === '*' || q === '+' || q === '?') {
        if (atomWidth !== 0) return null
        i += 1
        if (expr[i] === '?') i += 1
        continue
      }
      if (q === '{') {
        const quantMatch = /^\{(\d+)(?:,(\d*))?\}(\??)/.exec(expr.slice(i))
        if (quantMatch) {
          const minRep = Number(quantMatch[1])
          const hasComma = quantMatch[0].includes(',')
          const maxRaw = quantMatch[2]
          i += quantMatch[0].length
          if (hasComma) {
            if (!maxRaw) {
              if (atomWidth !== 0) return null
              continue
            }
            const maxRep = Number(maxRaw)
            if (minRep !== maxRep && atomWidth !== 0) return null
          }
          totalWidth += atomWidth * minRep
          continue
        }
      }
    }

    totalWidth += atomWidth
  }

  return totalWidth
}

function findVariableLengthLookbehind(pattern: string): string | null {
  let inCharClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (pattern.slice(i, i + 4) === '(?<=' || pattern.slice(i, i + 4) === '(?<!') {
      const closeIdx = findMatchingGroupClose(pattern, i)
      if (closeIdx === -1) return pattern.slice(i)
      const fullGroup = pattern.slice(i, closeIdx + 1)
      const inner = pattern.slice(i + 4, closeIdx)
      if (computeFixedRegexWidth(inner) === null) {
        return fullGroup
      }
    }
  }
  return null
}

function assertRegexValid(pattern: string, label: string): void {
  try {
    new RegExp(pattern, 'i')
  } catch (err) {
    throw new AisaasError('VALIDATION_ERROR', `Invalid regex pattern in ${label}: ${(err as Error).message}`, {
      cause: err,
    })
  }
  const badLookbehind = findVariableLengthLookbehind(pattern)
  if (badLookbehind) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Unsupported variable-length lookbehind "${badLookbehind}" in ${label}: Python re requires fixed-width lookbehind patterns for TS<->Python parity`,
    )
  }
}

export function computeSpecDigest(spec: DomainRuleSpec): string {
  return sha256Hex(canonicalJson(spec))
}

function extractSnippet(text: string, start: number, end: number, radius = 55): string {
  const lo = Math.max(0, start - radius)
  const hi = Math.min(text.length, end + radius)
  let snippet = text.slice(lo, hi).replace(/\s+/g, ' ').trim()
  if (lo > 0) snippet = '...' + snippet
  if (hi < text.length) snippet = snippet + '...'
  return snippet
}

function getClausePrefix(text: string, index: number, maxChars: number, stopAtComma: boolean): string {
  const raw = text.slice(Math.max(0, index - maxChars), index)
  const boundaryRe = stopAtComma ? /[.!?;,\n]/g : /[.!?;\n]/g
  let lastEnd = -1
  let m: RegExpExecArray | null
  while ((m = boundaryRe.exec(raw)) !== null) {
    lastEnd = m.index + m[0].length
  }
  return (lastEnd >= 0 ? raw.slice(lastEnd) : raw).toLowerCase()
}

function escapeRegexLiteral(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function checkForbiddenTermsWithSpec(spec: DomainRuleSpec, text: string): string[] {
  if (!text || !text.trim() || spec.forbidden_terms.length === 0) return []
  const hits: string[] = []
  for (const term of spec.forbidden_terms) {
    const re = new RegExp(`\\b${escapeRegexLiteral(term)}\\b`, 'i')
    if (re.test(text)) {
      hits.push(term)
    }
  }
  return hits.sort()
}

/**
 * In-process TypeScript deterministic rule evaluator executing directly from DomainRuleSpec.
 */
export function evaluateTextSurfaceWithSpec(
  spec: DomainRuleSpec,
  text: string,
  surface: string,
  sourceUrl: string | null = null,
): RuleFinding[] {
  if (!text || !text.trim()) return []
  const findings: RuleFinding[] = []
  const seen = new Set<string>()
  const normalizedText = text.replace(/[-_]/g, ' ')

  for (const rule of spec.rules) {
    const flags = rule.case_insensitive ? 'gi' : 'g'
    const re = new RegExp(rule.pattern, flags)
    const targetText = rule.normalize_separators ? normalizedText : text
    let m: RegExpExecArray | null

    while ((m = re.exec(targetText)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      const start = m.index
      const end = start + m[0].length
      const matchedOrig = text.slice(start, end).trim()

      let negated = false
      for (const neg of rule.negation_rules) {
        const negRe = new RegExp(neg.pattern, 'i')
        if (neg.scope === 'clause_prefix') {
          const prefix = getClausePrefix(text, start, neg.window_chars, neg.stop_at_comma ?? true)
          if (negRe.test(prefix)) {
            negated = true
            break
          }
        } else if (neg.scope === 'sentence_prefix') {
          const prefix = getClausePrefix(text, start, neg.window_chars, false)
          if (negRe.test(prefix)) {
            negated = true
            break
          }
        } else if (neg.scope === 'suffix') {
          const condOk = neg.match_suffix_condition
            ? new RegExp(neg.match_suffix_condition, 'i').test(matchedOrig)
            : true
          if (condOk && negRe.test(text.slice(end, end + neg.window_chars))) {
            negated = true
            break
          }
        }
      }
      if (negated) continue

      const key = `${rule.id}|${surface}|${matchedOrig.replace(/[-_]/g, ' ').toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)

      const severity: RuleSeverity =
        rule.hot_surfaces && rule.hot_severity && rule.hot_surfaces.includes(surface)
          ? rule.hot_severity
          : rule.severity
      const citationCode = rule.surface_citation_overrides?.[surface] ?? rule.citation_code

      findings.push({
        rule_id: rule.id,
        engine: rule.engine,
        severity,
        surface,
        matched_text: matchedOrig,
        context_snippet: extractSnippet(text, start, end),
        citation_code: citationCode,
        reason: rule.reason,
        safe_rewrite: rule.safe_rewrite,
        source_url: sourceUrl,
      })
    }
  }

  return findings
}

export function evaluateContextualChecksWithSpec(
  spec: DomainRuleSpec,
  fullCorpus: string,
  options: {
    tags?: string
    sourceUrl?: string | null
    contextFlags?: Record<string, boolean>
  } = {},
): RuleFinding[] {
  if (!fullCorpus || !fullCorpus.trim()) return []
  const findings: RuleFinding[] = []
  const contextStr = `${fullCorpus}\n${options.tags ?? ''}`
  const flags = options.contextFlags ?? {}

  for (const check of spec.contextual_checks) {
    let exempt = false
    for (const ex of check.exemptions) {
      if (ex.context_flag && flags[ex.context_flag] === true) {
        exempt = true
        break
      }
      if (ex.include_pattern) {
        const incMatch = new RegExp(ex.include_pattern, 'i').test(contextStr)
        const excMatch = ex.exclude_pattern ? new RegExp(ex.exclude_pattern, 'i').test(contextStr) : false
        if (incMatch && !excMatch) {
          exempt = true
          break
        }
      }
    }
    if (exempt) continue

    const hasRequired = new RegExp(check.required_pattern, 'i').test(fullCorpus)
    if (hasRequired) continue

    const triggerMatch = new RegExp(check.trigger_pattern, 'i').exec(fullCorpus)
    if (triggerMatch) {
      const start = triggerMatch.index
      const end = start + triggerMatch[0].length
      findings.push({
        rule_id: check.id,
        engine: check.engine,
        severity: check.severity,
        surface: check.surface,
        matched_text: triggerMatch[0],
        context_snippet: extractSnippet(fullCorpus, start, end),
        citation_code: check.citation_code,
        reason: check.reason,
        safe_rewrite: check.safe_rewrite,
        source_url: options.sourceUrl ?? null,
      })
    }
  }

  return findings
}

export function resolveSpecSurfaces(surfaces: readonly string[]): {
  defaultSurface: string
  tagSurface: string
  urlSurface: string
} {
  const list = surfaces.length > 0 ? surfaces : ['text', 'payload']
  const defaultSurface = list[0]
  const fallbackMeta = list.includes('payload')
    ? 'payload'
    : list.includes('text')
      ? 'text'
      : defaultSurface
  const tagSurface = list.find((s) => /tag/i.test(s)) ?? fallbackMeta
  const urlSurface = list.find((s) => /(?:url|slug|path)/i.test(s)) ?? fallbackMeta
  return { defaultSurface, tagSurface, urlSurface }
}

export function evaluateWithSpec(spec: DomainRuleSpec, input: ComplianceEvalInput): ComplianceEvalResult {
  const { defaultSurface, tagSurface, urlSurface } = resolveSpecSurfaces(spec.surfaces)
  const primarySurface = input.surface && input.surface.trim() ? input.surface : defaultSurface
  const findings: RuleFinding[] = [
    ...evaluateTextSurfaceWithSpec(spec, input.text, primarySurface, input.source_url ?? null),
    ...(input.tags && input.tags.trim()
      ? evaluateTextSurfaceWithSpec(spec, input.tags, tagSurface, input.source_url ?? null)
      : []),
    ...(input.url_slug && input.url_slug.trim()
      ? evaluateTextSurfaceWithSpec(spec, input.url_slug, urlSurface, input.source_url ?? null)
      : []),
    ...evaluateContextualChecksWithSpec(spec, input.text, {
      tags: `${input.tags ?? ''} ${input.url_slug ?? ''}`.trim(),
      sourceUrl: input.source_url ?? null,
      contextFlags: input.context_flags,
    }),
  ]

  const combinedText = [input.text, input.tags ?? '', input.url_slug ?? ''].filter(Boolean).join('\n')
  return {
    findings,
    forbidden_term_hits: checkForbiddenTermsWithSpec(spec, combinedText),
  }
}

/**
 * Deterministically generates BOTH TypeScript runtime rule bundle (`generated/rules.ts`)
 * AND Python verifier rule bundle (`generated/rules.py`) from a single DomainRuleSpec.
 */
export function generateRuleBundles(spec: DomainRuleSpec): GeneratedBundles {
  validateSpecIntegrity(spec)
  const specDigest = computeSpecDigest(spec)
  const specJson = JSON.stringify(spec, null, 2)
  const { defaultSurface, tagSurface, urlSurface } = resolveSpecSurfaces(spec.surfaces)

  const tsCode = [
    `// AUTO-GENERATED BY @aisaaskit/cli (ml model sync-spec). DO NOT EDIT MANUALLY.`,
    `// spec_version: ${spec.spec_version} | domain: ${spec.domain} | spec_digest: ${specDigest}`,
    ``,
    `export const SPEC_VERSION = ${JSON.stringify(spec.spec_version)} as const`,
    `export const SPEC_DOMAIN = ${JSON.stringify(spec.domain)} as const`,
    `export const SPEC_DIGEST = ${JSON.stringify(specDigest)} as const`,
    ``,
    `export interface RuleFinding {`,
    `  rule_id: string`,
    `  engine: string`,
    `  severity: 'critical' | 'high' | 'medium' | 'low'`,
    `  surface: string`,
    `  matched_text: string`,
    `  context_snippet: string`,
    `  citation_code: string`,
    `  reason: string`,
    `  safe_rewrite: string`,
    `  source_url: string | null`,
    `}`,
    ``,
    `export interface ComplianceEvalInput {`,
    `  text: string`,
    `  surface: string`,
    `  tags?: string`,
    `  url_slug?: string`,
    `  source_url?: string | null`,
    `  context_flags?: Record<string, boolean>`,
    `}`,
    ``,
    `export interface ComplianceEvalResult {`,
    `  findings: RuleFinding[]`,
    `  forbidden_term_hits: string[]`,
    `}`,
    ``,
    `interface SpecPayload {`,
    `  spec_version: string`,
    `  domain: string`,
    `  surfaces: string[]`,
    `  valid_citations: Record<string, string>`,
    `  forbidden_terms: string[]`,
    `  output_schema: Record<string, unknown>`,
    `  rules: Array<{`,
    `    id: string`,
    `    engine: string`,
    `    severity: 'critical' | 'high' | 'medium' | 'low'`,
    `    hot_surfaces?: string[]`,
    `    hot_severity?: 'critical' | 'high' | 'medium' | 'low'`,
    `    pattern: string`,
    `    case_insensitive: boolean`,
    `    normalize_separators: boolean`,
    `    citation_code: string`,
    `    surface_citation_overrides?: Record<string, string>`,
    `    reason: string`,
    `    safe_rewrite: string`,
    `    negation_rules: Array<{`,
    `      scope: 'clause_prefix' | 'sentence_prefix' | 'suffix'`,
    `      window_chars: number`,
    `      stop_at_comma?: boolean`,
    `      match_suffix_condition?: string`,
    `      pattern: string`,
    `    }>`,
    `  }>`,
    `  contextual_checks: Array<{`,
    `    id: string`,
    `    engine: string`,
    `    severity: 'critical' | 'high' | 'medium' | 'low'`,
    `    surface: string`,
    `    trigger_pattern: string`,
    `    required_pattern: string`,
    `    citation_code: string`,
    `    reason: string`,
    `    safe_rewrite: string`,
    `    exemptions: Array<{`,
    `      id: string`,
    `      description: string`,
    `      context_flag?: string`,
    `      include_pattern?: string`,
    `      exclude_pattern?: string`,
    `    }>`,
    `  }>`,
    `}`,
    ``,
    `export const SPEC: SpecPayload = ${specJson}`,
    `export const SURFACES: readonly string[] = SPEC.surfaces`,
    `export const DEFAULT_SURFACE = ${JSON.stringify(defaultSurface)} as const`,
    `export const TAG_SURFACE = ${JSON.stringify(tagSurface)} as const`,
    `export const URL_SURFACE = ${JSON.stringify(urlSurface)} as const`,
    `export const VALID_CITATIONS: Record<string, string> = SPEC.valid_citations`,
    `export const FORBIDDEN_TERMS: readonly string[] = SPEC.forbidden_terms`,
    `export const OUTPUT_SCHEMA: Record<string, unknown> = SPEC.output_schema`,
    ``,
    `function extractSnippet(text: string, start: number, end: number, radius = 55): string {`,
    `  const lo = Math.max(0, start - radius)`,
    `  const hi = Math.min(text.length, end + radius)`,
    `  let snippet = text.slice(lo, hi).replace(/\\s+/g, ' ').trim()`,
    `  if (lo > 0) snippet = '...' + snippet`,
    `  if (hi < text.length) snippet = snippet + '...'`,
    `  return snippet`,
    `}`,
    ``,
    `function getClausePrefix(text: string, index: number, maxChars: number, stopAtComma: boolean): string {`,
    `  const raw = text.slice(Math.max(0, index - maxChars), index)`,
    `  const boundaryRe = stopAtComma ? /[.!?;,\\n]/g : /[.!?;\\n]/g`,
    `  let lastEnd = -1`,
    `  let m: RegExpExecArray | null`,
    `  while ((m = boundaryRe.exec(raw)) !== null) {`,
    `    lastEnd = m.index + m[0].length`,
    `  }`,
    `  return (lastEnd >= 0 ? raw.slice(lastEnd) : raw).toLowerCase()`,
    `}`,
    ``,
    `function escapeRegexLiteral(term: string): string {`,
    `  return term.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&')`,
    `}`,
    ``,
    `export function checkForbiddenTerms(text: string): string[] {`,
    `  if (!text || !text.trim() || SPEC.forbidden_terms.length === 0) return []`,
    `  const hits: string[] = []`,
    `  for (const term of SPEC.forbidden_terms) {`,
    `    const re = new RegExp('\\\\b' + escapeRegexLiteral(term) + '\\\\b', 'i')`,
    `    if (re.test(text)) hits.push(term)`,
    `  }`,
    `  return hits.sort()`,
    `}`,
    ``,
    `export function evaluateTextSurface(text: string, surface: string, sourceUrl: string | null = null): RuleFinding[] {`,
    `  if (!text || !text.trim()) return []`,
    `  const findings: RuleFinding[] = []`,
    `  const seen = new Set<string>()`,
    `  const normalizedText = text.replace(/[-_]/g, ' ')`,
    `  for (const rule of SPEC.rules) {`,
    `    const re = new RegExp(rule.pattern, rule.case_insensitive ? 'gi' : 'g')`,
    `    const targetText = rule.normalize_separators ? normalizedText : text`,
    `    let m: RegExpExecArray | null`,
    `    while ((m = re.exec(targetText)) !== null) {`,
    `      if (m[0].length === 0) { re.lastIndex += 1; continue }`,
    `      const start = m.index`,
    `      const end = start + m[0].length`,
    `      const matchedOrig = text.slice(start, end).trim()`,
    `      let negated = false`,
    `      for (const neg of rule.negation_rules) {`,
    `        const negRe = new RegExp(neg.pattern, 'i')`,
    `        if (neg.scope === 'clause_prefix') {`,
    `          if (negRe.test(getClausePrefix(text, start, neg.window_chars, neg.stop_at_comma ?? true))) { negated = true; break }`,
    `        } else if (neg.scope === 'sentence_prefix') {`,
    `          if (negRe.test(getClausePrefix(text, start, neg.window_chars, false))) { negated = true; break }`,
    `        } else if (neg.scope === 'suffix') {`,
    `          const condOk = neg.match_suffix_condition ? new RegExp(neg.match_suffix_condition, 'i').test(matchedOrig) : true`,
    `          if (condOk && negRe.test(text.slice(end, end + neg.window_chars))) { negated = true; break }`,
    `        }`,
    `      }`,
    `      if (negated) continue`,
    `      const key = rule.id + '|' + surface + '|' + matchedOrig.replace(/[-_]/g, ' ').toLowerCase()`,
    `      if (seen.has(key)) continue`,
    `      seen.add(key)`,
    `      const severity = rule.hot_surfaces && rule.hot_severity && rule.hot_surfaces.includes(surface) ? rule.hot_severity : rule.severity`,
    `      const citationCode = rule.surface_citation_overrides?.[surface] ?? rule.citation_code`,
    `      findings.push({`,
    `        rule_id: rule.id,`,
    `        engine: rule.engine,`,
    `        severity,`,
    `        surface,`,
    `        matched_text: matchedOrig,`,
    `        context_snippet: extractSnippet(text, start, end),`,
    `        citation_code: citationCode,`,
    `        reason: rule.reason,`,
    `        safe_rewrite: rule.safe_rewrite,`,
    `        source_url: sourceUrl,`,
    `      })`,
    `    }`,
    `  }`,
    `  return findings`,
    `}`,
    ``,
    `export function evaluateContextualChecks(fullCorpus: string, options: { tags?: string; sourceUrl?: string | null; contextFlags?: Record<string, boolean> } = {}): RuleFinding[] {`,
    `  if (!fullCorpus || !fullCorpus.trim()) return []`,
    `  const findings: RuleFinding[] = []`,
    `  const contextStr = fullCorpus + '\\n' + (options.tags ?? '')`,
    `  const flags = options.contextFlags ?? {}`,
    `  for (const check of SPEC.contextual_checks) {`,
    `    let exempt = false`,
    `    for (const ex of check.exemptions) {`,
    `      if (ex.context_flag && flags[ex.context_flag] === true) { exempt = true; break }`,
    `      if (ex.include_pattern) {`,
    `        const incMatch = new RegExp(ex.include_pattern, 'i').test(contextStr)`,
    `        const excMatch = ex.exclude_pattern ? new RegExp(ex.exclude_pattern, 'i').test(contextStr) : false`,
    `        if (incMatch && !excMatch) { exempt = true; break }`,
    `      }`,
    `    }`,
    `    if (exempt) continue`,
    `    if (new RegExp(check.required_pattern, 'i').test(fullCorpus)) continue`,
    `    const triggerMatch = new RegExp(check.trigger_pattern, 'i').exec(fullCorpus)`,
    `    if (triggerMatch) {`,
    `      const start = triggerMatch.index`,
    `      const end = start + triggerMatch[0].length`,
    `      findings.push({`,
    `        rule_id: check.id,`,
    `        engine: check.engine,`,
    `        severity: check.severity,`,
    `        surface: check.surface,`,
    `        matched_text: triggerMatch[0],`,
    `        context_snippet: extractSnippet(fullCorpus, start, end),`,
    `        citation_code: check.citation_code,`,
    `        reason: check.reason,`,
    `        safe_rewrite: check.safe_rewrite,`,
    `        source_url: options.sourceUrl ?? null,`,
    `      })`,
    `    }`,
    `  }`,
    `  return findings`,
    `}`,
    ``,
    `export function evaluateCompliance(input: ComplianceEvalInput): ComplianceEvalResult {`,
    `  const primarySurface = input.surface && input.surface.trim() ? input.surface : DEFAULT_SURFACE`,
    `  const findings: RuleFinding[] = [`,
    `    ...evaluateTextSurface(input.text, primarySurface, input.source_url ?? null),`,
    `    ...(input.tags && input.tags.trim() ? evaluateTextSurface(input.tags, TAG_SURFACE, input.source_url ?? null) : []),`,
    `    ...(input.url_slug && input.url_slug.trim() ? evaluateTextSurface(input.url_slug, URL_SURFACE, input.source_url ?? null) : []),`,
    `    ...evaluateContextualChecks(input.text, {`,
    `      tags: ((input.tags ?? '') + ' ' + (input.url_slug ?? '')).trim(),`,
    `      sourceUrl: input.source_url ?? null,`,
    `      contextFlags: input.context_flags,`,
    `    }),`,
    `  ]`,
    `  const combined = [input.text, input.tags ?? '', input.url_slug ?? ''].filter(Boolean).join('\\n')`,
    `  return { findings, forbidden_term_hits: checkForbiddenTerms(combined) }`,
    `}`,
    ``,
  ].join('\n')

  // Embed canonical JSON string in Python via json.loads so escaping is 100% lossless across all regexes.
  const pySpecLiteral = JSON.stringify(JSON.stringify(spec))

  const pyCode = [
    `# AUTO-GENERATED BY @aisaaskit/cli (ml model sync-spec). DO NOT EDIT MANUALLY.`,
    `# spec_version: ${spec.spec_version} | domain: ${spec.domain} | spec_digest: ${specDigest}`,
    `from __future__ import annotations`,
    ``,
    `import json`,
    `import re`,
    `import sys`,
    `from typing import Any`,
    ``,
    `SPEC_VERSION: str = ${JSON.stringify(spec.spec_version)}`,
    `SPEC_DOMAIN: str = ${JSON.stringify(spec.domain)}`,
    `SPEC_DIGEST: str = ${JSON.stringify(specDigest)}`,
    ``,
    `SPEC: dict[str, Any] = json.loads(${pySpecLiteral})`,
    `SURFACES: list[str] = SPEC["surfaces"]`,
    `DEFAULT_SURFACE: str = ${JSON.stringify(defaultSurface)}`,
    `TAG_SURFACE: str = ${JSON.stringify(tagSurface)}`,
    `URL_SURFACE: str = ${JSON.stringify(urlSurface)}`,
    `VALID_CITATIONS: dict[str, str] = SPEC["valid_citations"]`,
    `FORBIDDEN_TERMS: list[str] = SPEC["forbidden_terms"]`,
    `OUTPUT_SCHEMA: dict[str, Any] = SPEC["output_schema"]`,
    ``,
    ``,
    `def _extract_snippet(text: str, start: int, end: int, radius: int = 55) -> str:`,
    `    lo = max(0, start - radius)`,
    `    hi = min(len(text), end + radius)`,
    `    snippet = re.sub(r"\\s+", " ", text[lo:hi]).strip()`,
    `    if lo > 0:`,
    `        snippet = "..." + snippet`,
    `    if hi < len(text):`,
    `        snippet = snippet + "..."`,
    `    return snippet`,
    ``,
    ``,
    `def _get_clause_prefix(text: str, index: int, max_chars: int, stop_at_comma: bool) -> str:`,
    `    raw = text[max(0, index - max_chars) : index]`,
    `    boundary = r"[.!?;,\\n]" if stop_at_comma else r"[.!?;\\n]"`,
    `    last_end = -1`,
    `    for m in re.finditer(boundary, raw):`,
    `        last_end = m.end()`,
    `    return (raw[last_end:] if last_end >= 0 else raw).lower()`,
    ``,
    ``,
    `def check_forbidden_terms(text: str) -> list[str]:`,
    `    if not text or not text.strip() or not FORBIDDEN_TERMS:`,
    `        return []`,
    `    hits: list[str] = []`,
    `    for term in FORBIDDEN_TERMS:`,
    `        if re.search(r"\\b" + re.escape(term) + r"\\b", text, re.IGNORECASE | re.ASCII):`,
    `            hits.append(term)`,
    `    hits.sort()`,
    `    return hits`,
    ``,
    ``,
    `def evaluate_text_surface(`,
    `    text: str,`,
    `    surface: str,`,
    `    source_url: str | None = None,`,
    `) -> list[dict[str, Any]]:`,
    `    if not text or not text.strip():`,
    `        return []`,
    `    findings: list[dict[str, Any]] = []`,
    `    seen: set[str] = set()`,
    `    normalized_text = re.sub(r"[-_]", " ", text)`,
    `    for rule in SPEC["rules"]:`,
    `        flags = (re.IGNORECASE | re.ASCII) if rule.get("case_insensitive", True) else re.ASCII`,
    `        target_text = normalized_text if rule.get("normalize_separators", True) else text`,
    `        for m in re.finditer(rule["pattern"], target_text, flags):`,
    `            if m.start() == m.end():`,
    `                continue`,
    `            start = m.start()`,
    `            end = m.end()`,
    `            matched_orig = text[start:end].strip()`,
    `            negated = False`,
    `            for neg in rule.get("negation_rules", []):`,
    `                scope = neg["scope"]`,
    `                win = neg["window_chars"]`,
    `                if scope == "clause_prefix":`,
    `                    prefix = _get_clause_prefix(text, start, win, neg.get("stop_at_comma", True))`,
    `                    if re.search(neg["pattern"], prefix, re.IGNORECASE | re.ASCII):`,
    `                        negated = True`,
    `                        break`,
    `                elif scope == "sentence_prefix":`,
    `                    prefix = _get_clause_prefix(text, start, win, False)`,
    `                    if re.search(neg["pattern"], prefix, re.IGNORECASE | re.ASCII):`,
    `                        negated = True`,
    `                        break`,
    `                elif scope == "suffix":`,
    `                    cond = neg.get("match_suffix_condition")`,
    `                    cond_ok = bool(re.search(cond, matched_orig, re.IGNORECASE | re.ASCII)) if cond else True`,
    `                    if cond_ok and re.search(neg["pattern"], text[end : end + win], re.IGNORECASE | re.ASCII):`,
    `                        negated = True`,
    `                        break`,
    `            if negated:`,
    `                continue`,
    `            key = f'{rule["id"]}|{surface}|{re.sub(r"[-_]", " ", matched_orig).lower()}'`,
    `            if key in seen:`,
    `                continue`,
    `            seen.add(key)`,
    `            hot_surfaces = rule.get("hot_surfaces") or []`,
    `            severity = (`,
    `                rule["hot_severity"]`,
    `                if (rule.get("hot_severity") and surface in hot_surfaces)`,
    `                else rule["severity"]`,
    `            )`,
    `            overrides = rule.get("surface_citation_overrides") or {}`,
    `            citation_code = overrides.get(surface, rule["citation_code"])`,
    `            findings.append(`,
    `                {`,
    `                    "rule_id": rule["id"],`,
    `                    "engine": rule["engine"],`,
    `                    "severity": severity,`,
    `                    "surface": surface,`,
    `                    "matched_text": matched_orig,`,
    `                    "context_snippet": _extract_snippet(text, start, end),`,
    `                    "citation_code": citation_code,`,
    `                    "reason": rule["reason"],`,
    `                    "safe_rewrite": rule["safe_rewrite"],`,
    `                    "source_url": source_url,`,
    `                }`,
    `            )`,
    `    return findings`,
    ``,
    ``,
    `def evaluate_contextual_checks(`,
    `    full_corpus: str,`,
    `    tags: str = "",`,
    `    source_url: str | None = None,`,
    `    context_flags: dict[str, bool] | None = None,`,
    `) -> list[dict[str, Any]]:`,
    `    if not full_corpus or not full_corpus.strip():`,
    `        return []`,
    `    findings: list[dict[str, Any]] = []`,
    `    context_str = full_corpus + "\\n" + (tags or "")`,
    `    flags = context_flags or {}`,
    `    for check in SPEC.get("contextual_checks", []):`,
    `        exempt = False`,
    `        for ex in check.get("exemptions", []):`,
    `            cflag = ex.get("context_flag")`,
    `            if cflag and flags.get(cflag) is True:`,
    `                exempt = True`,
    `                break`,
    `            inc = ex.get("include_pattern")`,
    `            if inc:`,
    `                inc_match = bool(re.search(inc, context_str, re.IGNORECASE | re.ASCII))`,
    `                exc = ex.get("exclude_pattern")`,
    `                exc_match = bool(re.search(exc, context_str, re.IGNORECASE | re.ASCII)) if exc else False`,
    `                if inc_match and not exc_match:`,
    `                    exempt = True`,
    `                    break`,
    `        if exempt:`,
    `            continue`,
    `        if re.search(check["required_pattern"], full_corpus, re.IGNORECASE | re.ASCII):`,
    `            continue`,
    `        m = re.search(check["trigger_pattern"], full_corpus, re.IGNORECASE | re.ASCII)`,
    `        if m:`,
    `            findings.append(`,
    `                {`,
    `                    "rule_id": check["id"],`,
    `                    "engine": check["engine"],`,
    `                    "severity": check["severity"],`,
    `                    "surface": check["surface"],`,
    `                    "matched_text": m.group(0),`,
    `                    "context_snippet": _extract_snippet(full_corpus, m.start(), m.end()),`,
    `                    "citation_code": check["citation_code"],`,
    `                    "reason": check["reason"],`,
    `                    "safe_rewrite": check["safe_rewrite"],`,
    `                    "source_url": source_url,`,
    `                }`,
    `            )`,
    `    return findings`,
    ``,
    ``,
    `def evaluate_compliance(input_data: dict[str, Any]) -> dict[str, Any]:`,
    `    text = input_data.get("text", "")`,
    `    surface = input_data.get("surface") or DEFAULT_SURFACE`,
    `    tags = input_data.get("tags") or ""`,
    `    url_slug = input_data.get("url_slug") or ""`,
    `    source_url = input_data.get("source_url", None)`,
    `    context_flags = input_data.get("context_flags") or {}`,
    `    findings: list[dict[str, Any]] = []`,
    `    findings.extend(evaluate_text_surface(text, surface, source_url))`,
    `    if tags.strip():`,
    `        findings.extend(evaluate_text_surface(tags, TAG_SURFACE, source_url))`,
    `    if url_slug.strip():`,
    `        findings.extend(evaluate_text_surface(url_slug, URL_SURFACE, source_url))`,
    `    combined_tags = f"{tags} {url_slug}".strip()`,
    `    findings.extend(evaluate_contextual_checks(text, combined_tags, source_url, context_flags))`,
    `    combined = "\\n".join([p for p in [text, tags, url_slug] if p])`,
    `    return {"findings": findings, "forbidden_term_hits": check_forbidden_terms(combined)}`,
    ``,
    ``,
    `if __name__ == "__main__":`,
    `    payload = json.loads(sys.stdin.read())`,
    `    out = [`,
    `        {"id": case["id"], "result": evaluate_compliance(case["input"])}`,
    `        for case in payload`,
    `    ]`,
    `    sys.stdout.write(json.dumps(out))`,
    ``,
  ].join('\n')

  return { specDigest, tsCode, pyCode }
}

interface NodeFsMod {
  mkdirSync(path: string, opts?: { recursive?: boolean }): void
  mkdtempSync(prefix: string): string
  writeFileSync(path: string, data: string, encoding?: string): void
  rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void
}

interface NodePathMod {
  join(...paths: string[]): string
}

interface NodeOsMod {
  tmpdir(): string
}

interface NodeChildProcessMod {
  execFileSync(
    file: string,
    args: readonly string[],
    options: { input?: string; encoding: 'utf8'; maxBuffer?: number },
  ): string
}

async function loadNodeModules(): Promise<{
  fs: NodeFsMod
  path: NodePathMod
  os: NodeOsMod
  cp: NodeChildProcessMod
}> {
  const fsMod = 'node:fs'
  const pathMod = 'node:path'
  const osMod = 'node:os'
  const cpMod = 'node:child_process'
  const [fs, path, os, cp] = await Promise.all([
    import(fsMod) as Promise<NodeFsMod>,
    import(pathMod) as Promise<NodePathMod>,
    import(osMod) as Promise<NodeOsMod>,
    import(cpMod) as Promise<NodeChildProcessMod>,
  ])
  return { fs, path, os, cp }
}

/**
 * Writes generated/rules.ts and generated/rules.py to `outDir`.
 */
export async function syncSpecFiles(params: {
  spec: DomainRuleSpec
  outDir: string
}): Promise<{
  specDigest: string
  tsPath: string
  pyPath: string
  tsCode: string
  pyCode: string
}> {
  const { fs, path } = await loadNodeModules()
  const { specDigest, tsCode, pyCode } = generateRuleBundles(params.spec)
  fs.mkdirSync(params.outDir, { recursive: true })
  const tsPath = path.join(params.outDir, 'rules.ts')
  const pyPath = path.join(params.outDir, 'rules.py')
  fs.writeFileSync(tsPath, tsCode, 'utf8')
  fs.writeFileSync(pyPath, pyCode, 'utf8')
  return { specDigest, tsPath, pyPath, tsCode, pyCode }
}

async function transpileTsBundleToEsmJs(tsSource: string): Promise<string> {
  // 1. Prefer `typescript` transpileModule when available (zero ExperimentalWarning on Node 20/22/24)
  try {
    const tsPkg = 'typescript'
    const tsMod = (await import(tsPkg)) as {
      default?: {
        transpileModule: (
          input: string,
          opts: { compilerOptions: Record<string, unknown> },
        ) => { outputText: string }
        ScriptTarget: { ES2022: number }
        ModuleKind: { ES2022: number }
      }
      transpileModule?: (
        input: string,
        opts: { compilerOptions: Record<string, unknown> },
      ) => { outputText: string }
      ScriptTarget?: { ES2022: number }
      ModuleKind?: { ES2022: number }
    }
    const tsApi = tsMod.default ?? tsMod
    if (typeof tsApi.transpileModule === 'function' && tsApi.ScriptTarget && tsApi.ModuleKind) {
      return tsApi.transpileModule(tsSource, {
        compilerOptions: {
          target: tsApi.ScriptTarget.ES2022,
          module: tsApi.ModuleKind.ES2022,
        },
      }).outputText
    }
  } catch {
    // Fall through to deterministic stripper or Node 24+ stripTypeScriptTypes
  }

  // 3. Zero-dependency fallback stripper for generated rules.ts bundles across Node 20/22/24
  let out = tsSource
  // Remove top-level `export interface ... { ... }` and `interface ... { ... }` blocks with balanced braces
  const ifaceRe = /\b(?:export\s+)?interface\s+[A-Za-z0-9_]+\s*\{/g
  let match: RegExpExecArray | null
  while ((match = ifaceRe.exec(out)) !== null) {
    const start = match.index
    let depth = 0
    let end = start
    for (let i = match.index + match[0].length - 1; i < out.length; i++) {
      if (out[i] === '{') depth += 1
      else if (out[i] === '}') {
        depth -= 1
        if (depth === 0) {
          end = i + 1
          break
        }
      }
    }
    out = out.slice(0, start) + out.slice(end)
    ifaceRe.lastIndex = start
  }

  return out
    .replace(/\s+as\s+const\b/g, '')
    .replace(/\bexport\s+const\s+([A-Za-z0-9_]+)\s*:[^=]+=/g, 'export const $1 =')
    .replace(/\bconst\s+([A-Za-z0-9_]+)\s*:[^=]+=/g, 'const $1 =')
    .replace(/\blet\s+([A-Za-z0-9_]+)\s*:[^=\n;]+(\s*[=;])/g, 'let $1$2')
    .replace(/new\s+Set<[^>]+>\(\)/g, 'new Set()')
    .replace(
      /function\s+extractSnippet\(text:\s*string,\s*start:\s*number,\s*end:\s*number,\s*radius\s*=\s*55\):\s*string/g,
      'function extractSnippet(text, start, end, radius = 55)',
    )
    .replace(
      /function\s+getClausePrefix\(text:\s*string,\s*index:\s*number,\s*maxChars:\s*number,\s*stopAtComma:\s*boolean\):\s*string/g,
      'function getClausePrefix(text, index, maxChars, stopAtComma)',
    )
    .replace(
      /function\s+escapeRegexLiteral\(term:\s*string\):\s*string/g,
      'function escapeRegexLiteral(term)',
    )
    .replace(
      /export\s+function\s+checkForbiddenTerms\(text:\s*string\):\s*string\[\]/g,
      'export function checkForbiddenTerms(text)',
    )
    .replace(
      /export\s+function\s+evaluateTextSurface\(text:\s*string,\s*surface:\s*string,\s*sourceUrl:\s*string\s*\|\s*null\s*=\s*null\):\s*RuleFinding\[\]/g,
      'export function evaluateTextSurface(text, surface, sourceUrl = null)',
    )
    .replace(
      /export\s+function\s+evaluateContextualChecks\(fullCorpus:\s*string,\s*options:\s*\{[^}]*\}\s*=\s*\{\}\):\s*RuleFinding\[\]/g,
      'export function evaluateContextualChecks(fullCorpus, options = {})',
    )
    .replace(
      /export\s+function\s+evaluateCompliance\(input:\s*ComplianceEvalInput\):\s*ComplianceEvalResult/g,
      'export function evaluateCompliance(input)',
    )
}

/**
 * Cross-language parity validator: runs the EXACT same test cases through BOTH
 * the generated TypeScript bundle (`rules.ts`, transpiled to standard ESM for Node 20/22/24)
 * and the generated Python verifier bundle (`rules.py`, executed via `python3`), proving zero TS<->Python drift.
 */
export async function verifyRuleParity(
  spec: DomainRuleSpec,
  testCases: readonly ParityTestCase[],
  options: {
    pythonBin?: string
    nodeBin?: string
    tsCodeOverride?: string
    pyCodeOverride?: string
  } = {},
): Promise<ParityReport> {
  const { fs, path, os, cp } = await loadNodeModules()
  const bundles = generateRuleBundles(spec)
  const tsCode = options.tsCodeOverride ?? bundles.tsCode
  const pyCode = options.pyCodeOverride ?? bundles.pyCode
  const pythonBin = options.pythonBin ?? 'python3'
  const nodeBin = options.nodeBin ?? 'node'

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aisaas-ml-parity-'))
  try {
    const tsFile = path.join(tmpDir, 'rules.ts')
    const mjsFile = path.join(tmpDir, 'rules.mjs')
    const pyFile = path.join(tmpDir, 'rules.py')
    const tsRunner = path.join(tmpDir, 'run_ts.mjs')
    const transpiledEsm = await transpileTsBundleToEsmJs(tsCode)
    fs.writeFileSync(tsFile, tsCode, 'utf8')
    fs.writeFileSync(mjsFile, transpiledEsm, 'utf8')
    fs.writeFileSync(pyFile, pyCode, 'utf8')
    fs.writeFileSync(
      tsRunner,
      [
        `import { readFileSync } from 'node:fs'`,
        `import { evaluateCompliance } from './rules.mjs'`,
        `const cases = JSON.parse(readFileSync(0, 'utf8'))`,
        `const out = cases.map((c) => ({ id: c.id, result: evaluateCompliance(c.input) }))`,
        `process.stdout.write(JSON.stringify(out))`,
        ``,
      ].join('\n'),
      'utf8',
    )

    const stdinPayload = JSON.stringify(testCases)

    const pyStdout = cp.execFileSync(pythonBin, [pyFile], {
      input: stdinPayload,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    })
    const pyParsed = JSON.parse(pyStdout) as Array<{ id: string; result: ComplianceEvalResult }>
    const pyById = new Map(pyParsed.map((item) => [item.id, item.result]))

    const tsStdout = cp.execFileSync(nodeBin, [tsRunner], {
      input: stdinPayload,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    })
    const tsParsed = JSON.parse(tsStdout) as Array<{ id: string; result: ComplianceEvalResult }>
    const tsById = new Map(tsParsed.map((item) => [item.id, item.result]))

    const mismatchedCases: ParityMismatch[] = []
    for (const tc of testCases) {
      const tsRes = tsById.get(tc.id)
      const pyRes = pyById.get(tc.id)
      if (!tsRes || !pyRes || canonicalJson(tsRes) !== canonicalJson(pyRes)) {
        mismatchedCases.push({
          caseId: tc.id,
          tsResult: tsRes ?? { findings: [], forbidden_term_hits: [] },
          pyResult: pyRes ?? { findings: [], forbidden_term_hits: [] },
        })
        continue
      }
      // Also verify in-process evaluator matches when no overrides were injected
      if (!options.tsCodeOverride && !options.pyCodeOverride) {
        const inProc = evaluateWithSpec(spec, tc.input)
        if (canonicalJson(inProc) !== canonicalJson(pyRes)) {
          mismatchedCases.push({
            caseId: tc.id,
            tsResult: inProc,
            pyResult: pyRes,
          })
        }
      }
    }

    return {
      passed: mismatchedCases.length === 0,
      specDigest: bundles.specDigest,
      totalCases: testCases.length,
      mismatchedCases,
      executedGeneratedTs: true,
      executedGeneratedPy: true,
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}
