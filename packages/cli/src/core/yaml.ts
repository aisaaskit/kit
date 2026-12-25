/**
 * Lightweight, zero-dependency YAML + JSONC parsers for AISaaS manifests,
 * profiles, lockfiles, and wrangler.jsonc.
 */

export function parseJsonc<T = Record<string, unknown>>(text: string): T {
  let out = ''
  let inString = false
  let escaped = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  // Remove trailing commas before } or ] ONLY outside string literals
  let cleaned = ''
  let cleanInString = false
  let cleanEscaped = false
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]
    if (cleanInString) {
      cleaned += ch
      if (cleanEscaped) {
        cleanEscaped = false
      } else if (ch === '\\') {
        cleanEscaped = true
      } else if (ch === '"') {
        cleanInString = false
      }
      continue
    }
    if (ch === '"') {
      cleanInString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let k = j + 1
      while (k < out.length && (out[k] === ' ' || out[k] === '\t' || out[k] === '\r' || out[k] === '\n')) {
        k++
      }
      if (k < out.length && (out[k] === '}' || out[k] === ']')) {
        continue
      }
    }
    cleaned += ch
  }
  return JSON.parse(cleaned) as T
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed)
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    return splitInlineList(inner).map((item) => parseScalar(item))
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return {}
    const obj: Record<string, unknown> = {}
    for (const part of splitInlineList(inner)) {
      const idx = part.indexOf(':')
      if (idx !== -1) {
        const k = part.slice(0, idx).trim()
        const v = part.slice(idx + 1).trim()
        obj[k] = parseScalar(v)
      }
    }
    return obj
  }
  return trimmed
}

function splitInlineList(input: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: string | null = null
  let depth = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      current += ch
      if (ch === quote && input[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    if (ch === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim().length > 0) {
    parts.push(current.trim())
  }
  return parts
}

function stripInlineComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i)
    }
  }
  return line
}

interface YamlLine {
  indent: number
  text: string
}

export function parseYaml(input: string): Record<string, unknown> {
  const rawLines = input.split(/\r?\n/)
  const lines: YamlLine[] = []
  for (const raw of rawLines) {
    const cleaned = stripInlineComment(raw)
    if (cleaned.trim().length === 0) continue
    if (cleaned.trim() === '---' || cleaned.trim() === '...') continue
    const indent = cleaned.length - cleaned.trimStart().length
    lines.push({ indent, text: cleaned.trim() })
  }
  if (lines.length === 0) return {}
  const { value } = parseBlock(lines, 0, lines[0].indent)
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function parseBlock(
  lines: YamlLine[],
  startIndex: number,
  baseIndent: number,
): { value: unknown; nextIndex: number } {
  if (startIndex >= lines.length) return { value: {}, nextIndex: startIndex }
  const first = lines[startIndex]
  if (first.text.startsWith('- ') || first.text === '-') {
    return parseSequence(lines, startIndex, baseIndent)
  }
  return parseMapping(lines, startIndex, baseIndent)
}

function parseSequence(
  lines: YamlLine[],
  startIndex: number,
  baseIndent: number,
): { value: unknown[]; nextIndex: number } {
  const arr: unknown[] = []
  let i = startIndex
  while (i < lines.length && lines[i].indent === baseIndent && (lines[i].text.startsWith('- ') || lines[i].text === '-')) {
    const rest = lines[i].text === '-' ? '' : lines[i].text.slice(2).trim()
    i++
    if (!rest) {
      if (i < lines.length && lines[i].indent > baseIndent) {
        const nested = parseBlock(lines, i, lines[i].indent)
        arr.push(nested.value)
        i = nested.nextIndex
      } else {
        arr.push(null)
      }
      continue
    }
    const colonIdx = findMappingColon(rest)
    if (colonIdx !== -1) {
      const k = rest.slice(0, colonIdx).trim()
      const vRaw = rest.slice(colonIdx + 1).trim()
      const itemObj: Record<string, unknown> = {}
      if (vRaw.length > 0) {
        itemObj[k] = parseScalar(vRaw)
      } else if (i < lines.length && lines[i].indent > baseIndent) {
        const nested = parseBlock(lines, i, lines[i].indent)
        itemObj[k] = nested.value
        i = nested.nextIndex
      } else {
        itemObj[k] = null
      }
      if (i < lines.length && lines[i].indent > baseIndent) {
        const more = parseMapping(lines, i, lines[i].indent)
        Object.assign(itemObj, more.value)
        i = more.nextIndex
      }
      arr.push(itemObj)
    } else {
      arr.push(parseScalar(rest))
    }
  }
  return { value: arr, nextIndex: i }
}

function parseMapping(
  lines: YamlLine[],
  startIndex: number,
  baseIndent: number,
): { value: Record<string, unknown>; nextIndex: number } {
  const obj: Record<string, unknown> = {}
  let i = startIndex
  while (i < lines.length && lines[i].indent === baseIndent) {
    const line = lines[i].text
    if (line.startsWith('- ')) break
    const colonIdx = findMappingColon(line)
    if (colonIdx === -1) {
      i++
      continue
    }
    const key = line.slice(0, colonIdx).trim()
    const valRaw = line.slice(colonIdx + 1).trim()
    i++
    if (valRaw.length > 0) {
      obj[key] = parseScalar(valRaw)
    } else if (i < lines.length && lines[i].indent > baseIndent) {
      const nested = parseBlock(lines, i, lines[i].indent)
      obj[key] = nested.value
      i = nested.nextIndex
    } else {
      obj[key] = null
    }
  }
  return { value: obj, nextIndex: i }
}

function findMappingColon(text: string): number {
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ':' && (i === text.length - 1 || text[i + 1] === ' ')) {
      return i
    }
  }
  return -1
}

export function stringifyYaml(data: unknown, indent = 0): string {
  const pad = ' '.repeat(indent)
  if (data === null || data === undefined) return 'null'
  if (typeof data === 'boolean' || typeof data === 'number') return String(data)
  if (typeof data === 'string') {
    if (
      data === '' ||
      /[:#\[\]{},&*!?|<>=%@`"\n]/.test(data) ||
      /^\s|\s$/.test(data) ||
      data === 'true' ||
      data === 'false' ||
      data === 'null'
    ) {
      return JSON.stringify(data)
    }
    return data
  }
  if (Array.isArray(data)) {
    if (data.length === 0) return '[]'
    if (data.every((item) => typeof item !== 'object' || item === null)) {
      return `[${data.map((item) => stringifyYaml(item, 0)).join(', ')}]`
    }
    return data
      .map((item) => {
        if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const entries = Object.entries(item as Record<string, unknown>)
          if (entries.length === 0) return `${pad}- {}`
          const [firstK, firstV] = entries[0]
          const firstLine = `${pad}- ${firstK}: ${formatChild(firstV, indent + 4)}`
          const rest = entries
            .slice(1)
            .map(([k, v]) => `${pad}  ${k}: ${formatChild(v, indent + 4)}`)
          return [firstLine, ...rest].join('\n')
        }
        return `${pad}- ${stringifyYaml(item, indent + 2)}`
      })
      .join('\n')
  }
  if (typeof data === 'object') {
    const entries = Object.entries(data as Record<string, unknown>)
    if (entries.length === 0) return '{}'
    return entries
      .map(([k, v]) => {
        if (typeof v === 'object' && v !== null) {
          if (Array.isArray(v)) {
            if (v.length === 0) return `${pad}${k}: []`
            if (v.every((item) => typeof item !== 'object' || item === null)) {
              return `${pad}${k}: [${v.map((item) => stringifyYaml(item, 0)).join(', ')}]`
            }
            return `${pad}${k}:\n${stringifyYaml(v, indent + 2)}`
          }
          if (Object.keys(v).length === 0) return `${pad}${k}: {}`
          return `${pad}${k}:\n${stringifyYaml(v, indent + 2)}`
        }
        return `${pad}${k}: ${stringifyYaml(v, 0)}`
      })
      .join('\n')
  }
  return String(data)
}

function formatChild(v: unknown, indent: number): string {
  if (typeof v === 'object' && v !== null) {
    if (Array.isArray(v) && (v.length === 0 || v.every((i) => typeof i !== 'object' || i === null))) {
      return stringifyYaml(v, 0)
    }
    return `\n${stringifyYaml(v, indent)}`
  }
  return stringifyYaml(v, 0)
}
