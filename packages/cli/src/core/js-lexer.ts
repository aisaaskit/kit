export interface StripJsCommentsOptions {
  /** Also strip HTML / Astro `<!-- ... -->` comments outside JS string literals. */
  stripHtmlComments?: boolean
}

/**
 * String-aware JS/TS (and optional HTML/Astro) comment stripper that preserves
 * exact line numbers (`\n` count) while leaving string literals (`'...'`, `"..."`,
 * `` `...` ``) intact so URLs like `https://...` or regex-like strings are never corrupted.
 */
export function stripJsCommentsPreservingLines(
  content: string,
  opts?: StripJsCommentsOptions,
): string {
  const stripHtml = Boolean(opts?.stripHtmlComments)
  let out = ''
  let i = 0
  let quote: "'" | '"' | '`' | null = null

  while (i < content.length) {
    const ch = content[i]!
    const next = content[i + 1]

    if (quote) {
      out += ch
      if (ch === '\\' && next !== undefined) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i++
      continue
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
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
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') out += '\n'
        i++
      }
      if (i < content.length) i += 2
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
      while (
        i < content.length &&
        !(content[i] === '-' && content[i + 1] === '-' && content[i + 2] === '>')
      ) {
        if (content[i] === '\n') out += '\n'
        i++
      }
      if (i < content.length) i += 3
      continue
    }

    out += ch
    i++
  }

  return out
}
