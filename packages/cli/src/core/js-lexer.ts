export interface StripJsCommentsOptions {
  /** Also strip HTML / Astro `<!-- ... -->` comments outside JS string literals. */
  stripHtmlComments?: boolean
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'of',
  'yield',
  'await',
  'else',
  'do',
  'default',
  'export',
])

const CONTROL_FLOW_KEYWORDS = new Set(['if', 'while', 'for', 'with'])
const REGEX_FLAG_CHARS = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'])

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36
  )
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return isIdentStart(ch) || (c >= 48 && c <= 57)
}

/**
 * Attempts to read a single-line JS/TS regex literal starting at `content[start] === '/'`.
 * Returns the exclusive end index (including valid flags) or `-1` if not a valid regex literal.
 */
function tryReadRegexLiteral(content: string, start: number): number {
  let j = start + 1
  let inCharClass = false
  while (j < content.length) {
    const c = content[j]!
    if (c === '\n' || c === '\r') return -1
    if (c === '\\') {
      if (j + 1 >= content.length) return -1
      const escaped = content[j + 1]!
      if (escaped === '\n' || escaped === '\r') return -1
      j += 2
      continue
    }
    if (c === '[') {
      inCharClass = true
      j++
      continue
    }
    if (c === ']') {
      inCharClass = false
      j++
      continue
    }
    if (c === '/' && !inCharClass) {
      // Avoid mis-identifying trailing `/*` or `//` comments after a division as a regex close.
      if (content[j + 1] === '*') return -1
      if (content[j + 1] === '/' && content[j + 2] !== '/' && content[j + 2] !== '*') {
        return -1
      }
      let end = j + 1
      const seenFlags = new Set<string>()
      while (end < content.length && isIdentPart(content[end]!)) {
        const flag = content[end]!
        if (!REGEX_FLAG_CHARS.has(flag) || seenFlags.has(flag)) return -1
        seenFlags.add(flag)
        end++
      }
      return end
    }
    j++
  }
  return -1
}

/**
 * String-, template-, and regex-aware JS/TS (and optional HTML/Astro) comment stripper that
 * preserves exact line numbers (`\n` count) while leaving string literals (`'...'`, `"..."`,
 * `` `...` ``) and regex literals (`/.../`) intact so URLs like `https://...` or regexes like
 * `.replace(/"/g, '&quot;')` are never corrupted.
 */
export function stripJsCommentsPreservingLines(
  content: string,
  opts?: StripJsCommentsOptions,
): string {
  const stripHtml = Boolean(opts?.stripHtmlComments)
  let out = ''
  let i = 0
  let quote: "'" | '"' | null = null
  let inTemplate = false
  const templateBraceStack: number[] = []
  let canStartRegex = true
  let afterDot = false
  let lastControlKeyword: string | null = null
  const parenStack: boolean[] = []

  while (i < content.length) {
    const ch = content[i]!
    const next = content[i + 1]

    if (quote) {
      if (ch === '\\' && next !== undefined) {
        if (next === '\r' && content[i + 2] === '\n') {
          out += content.slice(i, i + 3)
          i += 3
          continue
        }
        out += ch + next
        i += 2
        continue
      }
      if (ch === '\n' || ch === '\r') {
        // Unescaped newline terminates single/double-quoted strings so stray quotes or JSX
        // apostrophes can never swallow subsequent lines.
        quote = null
        out += ch
        canStartRegex = true
        afterDot = false
        i++
        continue
      }
      out += ch
      if (ch === quote) {
        quote = null
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
      }
      i++
      continue
    }

    if (inTemplate) {
      if (ch === '\\' && next !== undefined) {
        out += ch + next
        i += 2
        continue
      }
      if (ch === '$' && next === '{') {
        out += '${'
        i += 2
        inTemplate = false
        templateBraceStack.push(0)
        canStartRegex = true
        afterDot = false
        lastControlKeyword = null
        continue
      }
      out += ch
      if (ch === '`') {
        inTemplate = false
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
      }
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      i += 2
      while (i < content.length && content[i] !== '\n') i++
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      let sawNewline = false
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') {
          out += '\n'
          sawNewline = true
        }
        i++
      }
      if (i < content.length) i += 2
      if (sawNewline) {
        canStartRegex = true
        afterDot = false
      }
      continue
    }

    if (
      stripHtml &&
      ch === '<' &&
      next === '!' &&
      content[i + 2] === '-' &&
      content[i + 3] === '-'
    ) {
      i += 4
      let sawNewline = false
      while (
        i < content.length &&
        !(content[i] === '-' && content[i + 1] === '-' && content[i + 2] === '>')
      ) {
        if (content[i] === '\n') {
          out += '\n'
          sawNewline = true
        }
        i++
      }
      if (i < content.length) i += 3
      if (sawNewline) {
        canStartRegex = true
        afterDot = false
      }
      continue
    }

    if (ch === '/' && canStartRegex) {
      const regexEnd = tryReadRegexLiteral(content, i)
      if (regexEnd !== -1) {
        out += content.slice(i, regexEnd)
        i = regexEnd
        canStartRegex = false
        afterDot = false
        lastControlKeyword = null
        continue
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      i++
      continue
    }

    if (ch === '`') {
      inTemplate = true
      out += ch
      i++
      continue
    }

    if (ch === '\n' || ch === '\r') {
      out += ch
      canStartRegex = true
      afterDot = false
      i++
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f') {
      out += ch
      i++
      continue
    }

    if (ch === '=' && next === '>') {
      out += '=>'
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 2
      continue
    }

    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      i += 2
      continue
    }

    if (ch === '.' && next === '.' && content[i + 2] === '.') {
      out += '...'
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      i += 3
      continue
    }

    if (
      ch === '?' &&
      next === '.' &&
      !(content[i + 2] !== undefined && content[i + 2]! >= '0' && content[i + 2]! <= '9')
    ) {
      out += '?.'
      canStartRegex = false
      afterDot = true
      lastControlKeyword = null
      i += 2
      continue
    }

    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < content.length && isIdentPart(content[end]!)) end++
      const word = content.slice(i, end)
      out += word
      i = end
      if (!afterDot && REGEX_PREFIX_KEYWORDS.has(word)) {
        canStartRegex = true
        lastControlKeyword = null
      } else if (!afterDot && CONTROL_FLOW_KEYWORDS.has(word)) {
        canStartRegex = false
        lastControlKeyword = word
      } else {
        canStartRegex = false
        lastControlKeyword = null
      }
      afterDot = false
      continue
    }

    if (ch >= '0' && ch <= '9') {
      let end = i + 1
      while (end < content.length && isIdentPart(content[end]!)) end++
      out += content.slice(i, end)
      i = end
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      continue
    }

    if (ch === '(') {
      parenStack.push(lastControlKeyword !== null)
      lastControlKeyword = null
      canStartRegex = true
      afterDot = false
      out += ch
      i++
      continue
    }

    if (ch === ')') {
      const isControl = parenStack.pop() ?? false
      lastControlKeyword = null
      canStartRegex = isControl
      afterDot = false
      out += ch
      i++
      continue
    }

    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! + 1
      }
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      out += ch
      i++
      continue
    }

    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          out += ch
          inTemplate = true
          i++
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! - 1
      }
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      out += ch
      i++
      continue
    }

    if (ch === '[') {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      out += ch
      i++
      continue
    }

    if (ch === ']') {
      canStartRegex = false
      afterDot = false
      lastControlKeyword = null
      out += ch
      i++
      continue
    }

    if (ch === '.') {
      canStartRegex = false
      afterDot = true
      lastControlKeyword = null
      out += ch
      i++
      continue
    }

    if (
      ch === ',' ||
      ch === ';' ||
      ch === ':' ||
      ch === '=' ||
      ch === '!' ||
      ch === '&' ||
      ch === '|' ||
      ch === '?' ||
      ch === '~' ||
      ch === '^' ||
      ch === '+' ||
      ch === '-' ||
      ch === '*' ||
      ch === '%' ||
      ch === '/'
    ) {
      canStartRegex = true
      afterDot = false
      lastControlKeyword = null
      out += ch
      i++
      continue
    }

    canStartRegex = false
    afterDot = false
    lastControlKeyword = null
    out += ch
    i++
  }

  return out
}
