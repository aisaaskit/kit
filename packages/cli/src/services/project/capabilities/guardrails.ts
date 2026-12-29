import { stripJsCommentsPreservingLines } from '../../../core/js-lexer.js'

const NUMERIC_LITERAL_RE =
  /^[+-]?(?:(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|0[xX][0-9a-fA-F_]+)$/
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/
const MEMBER_CHAIN_RE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/
const INVALID_GUARDRAIL_LITERALS = new Set([
  'Infinity',
  '+Infinity',
  '-Infinity',
  'Number.POSITIVE_INFINITY',
  'Number.NEGATIVE_INFINITY',
  'NaN',
  'Number.NaN',
  'null',
  'undefined',
  'true',
  'false',
])

function skipStringLiteral(src: string, start: number): number {
  const quote = src[start]
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) {
      return i + 1
    }
    i += 1
  }
  return src.length
}

function isContinuationLineStart(rest: string): boolean {
  const trimmed = rest.replace(/^[ \t]+/, '')
  return (
    trimmed.startsWith('?') ||
    trimmed.startsWith(':') ||
    trimmed.startsWith('.') ||
    trimmed.startsWith('||') ||
    trimmed.startsWith('&&') ||
    trimmed.startsWith('+') ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/')
  )
}

function endsWithContinuationOperator(exprSoFar: string): boolean {
  const trimmed = exprSoFar.trimEnd()
  if (!trimmed) return false
  return /[?:+\-*/.(|&]$/.test(trimmed)
}

function extractBalancedExpression(
  src: string,
  startIdx: number,
  stopOnComma = true,
): string {
  let i = startIdx
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1

  const begin = i
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let out = ''

  while (i < src.length) {
    const ch = src[i]!
    const next = src[i + 1]

    if (ch === '\'' || ch === '"' || ch === '`') {
      const end = skipStringLiteral(src, i)
      out += src.slice(i, end)
      i = end
      continue
    }

    if (ch === '/' && next === '/') {
      const nl = src.indexOf('\n', i)
      if (nl === -1) break
      i = nl
      continue
    }

    if (ch === '(') {
      parenDepth += 1
      out += ch
      i += 1
      continue
    }
    if (ch === ')') {
      if (parenDepth === 0) break
      parenDepth -= 1
      out += ch
      i += 1
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      out += ch
      i += 1
      continue
    }
    if (ch === ']') {
      if (bracketDepth === 0) break
      bracketDepth -= 1
      out += ch
      i += 1
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      out += ch
      i += 1
      continue
    }
    if (ch === '}') {
      if (braceDepth === 0) break
      braceDepth -= 1
      out += ch
      i += 1
      continue
    }

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === ';' || (stopOnComma && ch === ',')) {
        break
      }
      if (ch === '\n' || ch === '\r') {
        const afterNl = ch === '\r' && next === '\n' ? i + 2 : i + 1
        if (
          out.trim().length > 0 &&
          !endsWithContinuationOperator(out) &&
          !isContinuationLineStart(src.slice(afterNl))
        ) {
          break
        }
        out += ' '
        i = afterNl
        continue
      }
    }

    out += ch
    i += 1
  }

  return (i > begin ? out : '').trim()
}

function stripOuterAssertionsAndParens(raw: string): string {
  let expr = raw.trim()
  let changed = true
  while (changed && expr.length > 0) {
    changed = false
    // Strip trailing TypeScript type assertions (`as const`, `as number`, `satisfies number`) and `!`
    const strippedAssertion = expr
      .replace(/\s+(?:as|satisfies)\s+(?:const|number|readonly\s+[\w.<>,\s]+)\s*$/, '')
      .replace(/!+\s*$/, '')
      .trim()
    if (strippedAssertion !== expr) {
      expr = strippedAssertion
      changed = true
    }

    // Unwrap matching outer parentheses `(...)`
    if (expr.startsWith('(') && expr.endsWith(')')) {
      let depth = 0
      let wrapsWhole = true
      for (let i = 0; i < expr.length; i += 1) {
        const ch = expr[i]!
        if (ch === '\'' || ch === '"' || ch === '`') {
          i = skipStringLiteral(expr, i) - 1
          continue
        }
        if (ch === '(') depth += 1
        else if (ch === ')') {
          depth -= 1
          if (depth === 0 && i < expr.length - 1) {
            wrapsWhole = false
            break
          }
        }
      }
      if (wrapsWhole && depth === 0) {
        expr = expr.slice(1, -1).trim()
        changed = true
      }
    }
  }
  return expr
}

function extractLocalBindings(strippedContent: string): Map<string, string[]> {
  const bindings = new Map<string, string[]>()
  const declRe =
    /(?:^|[;\n])[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=;\n]+)?\s*=(?![=>])/g
  for (const m of strippedContent.matchAll(declRe)) {
    const name = m[1]
    if (!name || m.index === undefined) continue
    const rhsStart = m.index + m[0].length
    const rhs = extractBalancedExpression(strippedContent, rhsStart, false)
    if (!rhs) continue
    const existing = bindings.get(name)
    if (existing) existing.push(rhs)
    else bindings.set(name, [rhs])
  }
  return bindings
}

function extractObjectLiteralProperty(rawObjExpr: string, propKey: string): string | null {
  const cleaned = stripOuterAssertionsAndParens(rawObjExpr)
  if (!cleaned.startsWith('{') || !cleaned.endsWith('}')) return null
  const body = cleaned.slice(1, -1)
  let i = 0
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0

  while (i < body.length) {
    const ch = body[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(body, i)
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const rest = body.slice(i)
      const prevChar = i > 0 ? body[i - 1]! : ''
      if (!/[\w$]/.test(prevChar)) {
        const keyRe = new RegExp(`^(?:['"]${propKey}['"]|${propKey})\\s*:\\s*`)
        const hit = keyRe.exec(rest)
        if (hit) {
          return extractBalancedExpression(body, i + hit[0].length, true)
        }
      }
    }
    i += 1
  }
  return null
}

function splitTopLevelTernary(expr: string): { thenExpr: string; elseExpr: string } | null {
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let qIdx = -1
  let nestedTernaries = 0

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(expr, i) - 1
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const prev = i > 0 ? expr[i - 1] : ''
      const next = i + 1 < expr.length ? expr[i + 1] : ''
      const isTernaryQ = ch === '?' && prev !== '?' && next !== '?' && next !== '.'
      if (isTernaryQ) {
        if (qIdx === -1) qIdx = i
        else nestedTernaries += 1
      } else if (ch === ':' && qIdx !== -1) {
        if (nestedTernaries === 0) {
          return {
            thenExpr: expr.slice(qIdx + 1, i).trim(),
            elseExpr: expr.slice(i + 1).trim(),
          }
        }
        nestedTernaries -= 1
      }
    }
  }
  return null
}

function splitTopLevelOperator(
  expr: string,
  operators: readonly string[],
): { left: string; op: string; right: string } | null {
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let found: { index: number; op: string } | null = null

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(expr, i) - 1
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      for (const op of operators) {
        if (expr.startsWith(op, i)) {
          // For single-char +/-, skip unary leading sign or scientific notation exponent `1e-2`
          if ((op === '+' || op === '-') && i === 0) continue
          if (
            (op === '+' || op === '-') &&
            i > 0 &&
            /[eE]$/.test(expr.slice(0, i)) &&
            /\d/.test(expr[i - 2] ?? '')
          ) {
            continue
          }
          if ((op === '+' || op === '-') && /[+\-*/(&|?:,\s]$/.test(expr.slice(0, i).trimEnd().slice(-1))) {
            // Unary sign after another operator
            const beforeTrimmed = expr.slice(0, i).trimEnd()
            const lastBefore = beforeTrimmed[beforeTrimmed.length - 1] ?? ''
            if (/[+\-*/(&|?:,]/.test(lastBefore)) continue
          }
          found = { index: i, op }
          i += op.length - 1
          break
        }
      }
    }
  }

  if (!found) return null
  return {
    left: expr.slice(0, found.index).trim(),
    op: found.op,
    right: expr.slice(found.index + found.op.length).trim(),
  }
}

function splitTopLevelArgs(argsStr: string): string[] {
  const args: string[] = []
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let start = 0

  for (let i = 0; i < argsStr.length; i += 1) {
    const ch = argsStr[i]!
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(argsStr, i) - 1
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const part = argsStr.slice(start, i).trim()
      if (part) args.push(part)
      start = i + 1
    }
  }
  const tail = argsStr.slice(start).trim()
  if (tail) args.push(tail)
  return args
}

function parseNumericLiteral(expr: string): number | null {
  if (!NUMERIC_LITERAL_RE.test(expr)) return null
  const num = Number(expr.replace(/_/g, ''))
  return Number.isNaN(num) ? null : num
}

function isStringLiteral(expr: string): boolean {
  if (expr.length < 2) return false
  const quote = expr[0]
  if (quote !== '\'' && quote !== '"' && quote !== '`') return false
  return skipStringLiteral(expr, 0) === expr.length
}

function isTypeScriptTypeAnnotation(rawExpr: string): boolean {
  const expr = rawExpr.trim()
  return /^(?:readonly\s+)?number(?:\s*\|\s*(?:undefined|null))*$/.test(expr)
}

function evaluateGuardrailExpression(
  rawExpr: string,
  bindings: Map<string, string[]>,
  visited: Set<string>,
): 'valid' | 'invalid' {
  const expr = stripOuterAssertionsAndParens(rawExpr)
  if (!expr) return 'invalid'

  // Reject explicit invalid sentinels, strings, booleans, nullish, void, objects, arrays, functions
  if (INVALID_GUARDRAIL_LITERALS.has(expr)) return 'invalid'
  if (/^void\b/.test(expr)) return 'invalid'
  if (isStringLiteral(expr)) return 'invalid'
  if (
    expr.startsWith('{') ||
    expr.startsWith('[') ||
    expr.startsWith('function') ||
    /=>/.test(expr)
  ) {
    return 'invalid'
  }

  // Numeric literal (including unary +/-, underscores, decimals, hex, scientific notation)
  const literalNum = parseNumericLiteral(expr)
  if (literalNum !== null) {
    return Number.isFinite(literalNum) && literalNum > 0 ? 'valid' : 'invalid'
  }

  // Ternary expression: BOTH branches must be valid
  const ternary = splitTopLevelTernary(expr)
  if (ternary) {
    return evaluateGuardrailExpression(ternary.thenExpr, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(ternary.elseExpr, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }

  // Nullish coalescing or logical OR: neither side may be an invalid sentinel/non-positive literal
  const fallbackSplit = splitTopLevelOperator(expr, ['??', '||'])
  if (fallbackSplit) {
    return evaluateGuardrailExpression(fallbackSplit.left, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(fallbackSplit.right, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }

  // Binary arithmetic (+, -, *, /): compute if both sides are numeric literals, else validate operands
  const addSub = splitTopLevelOperator(expr, ['+', '-'])
  if (addSub) {
    const lNum = parseNumericLiteral(stripOuterAssertionsAndParens(addSub.left))
    const rNum = parseNumericLiteral(stripOuterAssertionsAndParens(addSub.right))
    if (lNum !== null && rNum !== null) {
      const result = addSub.op === '+' ? lNum + rNum : lNum - rNum
      return Number.isFinite(result) && result > 0 ? 'valid' : 'invalid'
    }
    return evaluateGuardrailExpression(addSub.left, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(addSub.right, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }
  const mulDiv = splitTopLevelOperator(expr, ['*', '/'])
  if (mulDiv) {
    const lNum = parseNumericLiteral(stripOuterAssertionsAndParens(mulDiv.left))
    const rNum = parseNumericLiteral(stripOuterAssertionsAndParens(mulDiv.right))
    if (lNum !== null && rNum !== null) {
      const result = mulDiv.op === '*' ? lNum * rNum : lNum / rNum
      return Number.isFinite(result) && result > 0 ? 'valid' : 'invalid'
    }
    return evaluateGuardrailExpression(mulDiv.left, bindings, visited) === 'valid' &&
      evaluateGuardrailExpression(mulDiv.right, bindings, visited) === 'valid'
      ? 'valid'
      : 'invalid'
  }

  // Unary negation of any non-literal expression (e.g. `-limit`, `-MAX_STEPS`)
  if (expr.startsWith('-')) {
    return 'invalid'
  }
  if (expr.startsWith('+')) {
    return evaluateGuardrailExpression(expr.slice(1), bindings, visited)
  }

  // Function or method call: e.g. `Math.min(10, limit)`, `Math.max(1, steps)`, `Number(...)`, `resolveCap()`
  const callMatch = /^([A-Za-z_$][\w$.?]*)\s*\(([\s\S]*)\)$/.exec(expr)
  if (callMatch) {
    const callee = callMatch[1]!
    const openIdx = expr.indexOf('(')
    // Verify the opening `(` actually matches the final `)`
    let depth = 0
    let matchesEnd = true
    for (let i = openIdx; i < expr.length; i += 1) {
      const ch = expr[i]!
      if (ch === '\'' || ch === '"' || ch === '`') {
        i = skipStringLiteral(expr, i) - 1
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0 && i < expr.length - 1) {
          matchesEnd = false
          break
        }
      }
    }
    if (matchesEnd && depth === 0) {
      const args = splitTopLevelArgs(callMatch[2] ?? '')
      if (callee === 'Math.min') {
        if (args.length === 0) return 'invalid'
        return args.every((arg) => evaluateGuardrailExpression(arg, bindings, visited) === 'valid')
          ? 'valid'
          : 'invalid'
      }
      if (callee === 'Math.max') {
        if (args.length === 0) return 'invalid'
        let hasPositive = false
        for (const arg of args) {
          const cleanedArg = stripOuterAssertionsAndParens(arg)
          if (
            cleanedArg === 'Infinity' ||
            cleanedArg === '+Infinity' ||
            cleanedArg === 'Number.POSITIVE_INFINITY' ||
            cleanedArg === 'NaN' ||
            cleanedArg === 'Number.NaN'
          ) {
            return 'invalid'
          }
          if (evaluateGuardrailExpression(arg, bindings, visited) === 'valid') {
            hasPositive = true
          }
        }
        return hasPositive ? 'valid' : 'invalid'
      }
      if (callee === 'Number' || callee === 'parseInt' || callee === 'parseFloat') {
        if (args.length === 0) return 'invalid'
        const firstArg = stripOuterAssertionsAndParens(args[0]!)
        if (isStringLiteral(firstArg)) {
          const inner = firstArg.slice(1, -1).trim()
          const parsed = callee === 'parseInt' ? Number.parseInt(inner, 10) : Number(inner)
          return Number.isFinite(parsed) && parsed > 0 ? 'valid' : 'invalid'
        }
        return evaluateGuardrailExpression(firstArg, bindings, visited)
      }
      return 'valid'
    }
  }

  // Simple local identifier: resolve same-file `const`/`let`/`var` bindings if present
  if (IDENTIFIER_RE.test(expr)) {
    const boundValues = bindings.get(expr)
    if (boundValues && boundValues.length > 0 && !visited.has(expr)) {
      const nextVisited = new Set(visited)
      nextVisited.add(expr)
      return boundValues.every(
        (boundExpr) => evaluateGuardrailExpression(boundExpr, bindings, nextVisited) === 'valid',
      )
        ? 'valid'
        : 'invalid'
    }
    return 'valid'
  }

  // Member chain (`MAX_COST_USD.member`, `config.maxSteps`, `opts?.maxSteps`):
  // if root is a local object literal binding, resolve and validate the property value
  if (MEMBER_CHAIN_RE.test(expr)) {
    const segments = expr.replace(/\?\./g, '.').split('.')
    const rootName = segments[0]!
    const boundValues = bindings.get(rootName)
    if (boundValues && boundValues.length > 0 && !visited.has(expr)) {
      const nextVisited = new Set(visited)
      nextVisited.add(expr)
      for (const boundExpr of boundValues) {
        let current: string | null = boundExpr
        for (let s = 1; s < segments.length && current !== null; s += 1) {
          current = extractObjectLiteralProperty(current, segments[s]!)
        }
        if (current !== null) {
          if (evaluateGuardrailExpression(current, bindings, nextVisited) !== 'valid') {
            return 'invalid'
          }
        }
      }
    }
    return 'valid'
  }

  return 'invalid'
}

export function hasPositiveNumericGuardrail(
  strippedContent: string,
  propName: 'maxSteps' | 'maxCostUsd',
): boolean {
  const bindings = extractLocalBindings(strippedContent)
  const propColonRe = new RegExp(`^${propName}\\s*:`)
  let runtimeMatches = 0

  for (let i = 0; i < strippedContent.length; i += 1) {
    const ch = strippedContent[i]!
    const next = strippedContent[i + 1]
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipStringLiteral(strippedContent, i) - 1
      continue
    }
    if (ch === '/' && next === '/') {
      const nl = strippedContent.indexOf('\n', i)
      if (nl === -1) break
      i = nl
      continue
    }

    if (ch !== propName[0]) continue
    const prevChar = i > 0 ? strippedContent[i - 1]! : ''
    if (/[\w$]/.test(prevChar)) continue

    // Skip ternary expressions (`cond ? maxSteps : other`) and member prefixes
    let prevNonWsIdx = i - 1
    while (prevNonWsIdx >= 0 && /\s/.test(strippedContent[prevNonWsIdx]!)) {
      prevNonWsIdx -= 1
    }
    const prevNonWs = prevNonWsIdx >= 0 ? strippedContent[prevNonWsIdx]! : ''
    if (prevNonWs === '?' || prevNonWs === '.') continue

    const hit = propColonRe.exec(strippedContent.slice(i))
    if (!hit) continue

    const expr = extractBalancedExpression(strippedContent, i + hit[0].length, true)
    if (isTypeScriptTypeAnnotation(expr)) {
      continue
    }

    runtimeMatches += 1
    if (evaluateGuardrailExpression(expr, bindings, new Set()) !== 'valid') {
      return false
    }
  }

  return runtimeMatches > 0
}

export function hasUnsafeInlineScript(source: string): boolean {
  const withoutFrontmatter = source
    .replace(/^---[\s\S]*?---/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  for (const match of withoutFrontmatter.matchAll(scriptRe)) {
    const attrs = match[1] ?? ''
    const inner = (match[2] ?? '').trim()
    if (/\btype\s*=\s*['"]application\/ld\+json['"]/i.test(attrs)) {
      continue
    }
    const hasSrc = /\bsrc\s*=\s*['"][^'"]+['"]/i.test(attrs)
    const hasDefineVars = /\bdefine:vars\b/i.test(attrs)
    const hasIsInline = /\bis:inline\b/i.test(attrs)
    if (!hasSrc || hasDefineVars || (hasIsInline && !hasSrc) || inner.length > 0) {
      return true
    }
  }
  const withoutScriptsAndStyles = withoutFrontmatter
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
  // Reject HTML inline string event handlers (onclick="...") while allowing React JSX props (onClick={...})
  if (/\bon(?:click|submit|change|input|keydown|keyup|load|error)\s*=\s*['"]/i.test(withoutScriptsAndStyles)) {
    return true
  }
  // Reject raw HTML injection via React dangerouslySetInnerHTML
  if (/\bdangerouslySetInnerHTML\b/.test(stripJsCommentsPreservingLines(withoutScriptsAndStyles))) {
    return true
  }
  return false
}
