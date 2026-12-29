export interface Palette {
  bold: (s: string) => string
  dim: (s: string) => string
  green: (s: string) => string
  red: (s: string) => string
  yellow: (s: string) => string
  cyan: (s: string) => string
}

export function createPalette(enabled: boolean): Palette {
  if (!enabled) {
    const id = (s: string) => s
    return { bold: id, dim: id, green: id, red: id, yellow: id, cyan: id }
  }
  return {
    bold: (s) => `\x1b[1m${s}\x1b[0m`,
    dim: (s) => `\x1b[2m${s}\x1b[0m`,
    green: (s) => `\x1b[32m${s}\x1b[0m`,
    red: (s) => `\x1b[31m${s}\x1b[0m`,
    yellow: (s) => `\x1b[33m${s}\x1b[0m`,
    cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  }
}

export function shouldUseColor(opt?: boolean): boolean {
  if (typeof opt === 'boolean') return opt
  if (process.env.NO_COLOR !== undefined) return false
  if (process.env.FORCE_COLOR === '1') return true
  return Boolean(process.stdout?.isTTY)
}

export function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, '')
}

export function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff)
  ) {
    return 2
  }
  return 1
}

export function displayWidth(str: string): number {
  const plain = stripAnsi(str)
  let width = 0
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0
    width += charDisplayWidth(cp)
  }
  return width
}

export function truncateText(str: string, maxWidth: number): string {
  if (maxWidth <= 1) return str.slice(0, maxWidth)
  if (displayWidth(str) <= maxWidth) return str
  let out = ''
  let w = 0
  for (const ch of stripAnsi(str)) {
    const cw = charDisplayWidth(ch.codePointAt(0) ?? 0)
    if (w + cw + 1 > maxWidth) break
    out += ch
    w += cw
  }
  return out + '…'
}

export function padEndDisplay(str: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - displayWidth(str))
  return str + ' '.repeat(pad)
}

export function wrapTextDisplay(str: string, maxWidth: number): string[] {
  if (maxWidth <= 8 || displayWidth(str) <= maxWidth) {
    return [str]
  }
  const plain = stripAnsi(str)
  const tokens = plain.split(/(\s+)/)
  const lines: string[] = []
  let current = ''
  let currentWidth = 0

  const flush = () => {
    if (current.length > 0) {
      lines.push(current.trimEnd())
      current = ''
      currentWidth = 0
    }
  }

  for (const tok of tokens) {
    if (!tok) continue
    if (/^\s+$/.test(tok)) {
      if (currentWidth > 0 && currentWidth + 1 <= maxWidth) {
        current += ' '
        currentWidth += 1
      }
      continue
    }
    const tokWidth = displayWidth(tok)
    if (currentWidth > 0 && currentWidth + tokWidth <= maxWidth) {
      current += tok
      currentWidth += tokWidth
    } else if (tokWidth <= maxWidth) {
      flush()
      current = tok
      currentWidth = tokWidth
    } else {
      for (const ch of tok) {
        const cw = charDisplayWidth(ch.codePointAt(0) ?? 0)
        if (currentWidth + cw > maxWidth && currentWidth > 0) {
          flush()
        }
        current += ch
        currentWidth += cw
      }
    }
  }
  flush()
  return lines.length > 0 ? lines : [str]
}

let activeFormatMaxWidth: number | undefined

export function getActiveFormatMaxWidth(): number | undefined {
  return activeFormatMaxWidth
}

export function setActiveFormatMaxWidth(val: number | undefined): void {
  activeFormatMaxWidth = val
}

export function resolveTerminalMaxWidth(explicitMaxWidth?: number): number | undefined {
  const explicit = explicitMaxWidth ?? activeFormatMaxWidth
  if (typeof explicit === 'number' && explicit > 0) {
    return explicit
  }
  const envCols = Number(process.env.COLUMNS)
  if (Number.isFinite(envCols) && envCols >= 60) {
    return Math.trunc(envCols)
  }
  if (process.stdout?.isTTY && typeof process.stdout.columns === 'number' && process.stdout.columns >= 60) {
    return process.stdout.columns
  }
  return undefined
}

export function renderTable(
  headers: string[],
  rows: string[][],
  p: Palette,
  opts?: { maxColWidth?: number; indent?: string; maxWidth?: number; minWidths?: number[] },
): string[] {
  const maxCol = opts?.maxColWidth ?? 48
  const indent = opts?.indent ?? ''
  if (rows.length === 0) {
    return [`${indent}${p.dim('(none)')}`]
  }
  const lastIdx = headers.length - 1
  const clippedRows = rows.map((row) =>
    headers.map((_, idx) =>
      idx === lastIdx ? (row[idx] ?? '') : truncateText(row[idx] ?? '', maxCol),
    ),
  )
  const widths = headers.map((h, idx) => {
    let w = Math.max(displayWidth(h), opts?.minWidths?.[idx] ?? 0)
    for (const row of clippedRows) {
      w = Math.max(w, displayWidth(row[idx]))
    }
    return w
  })

  const headerLine =
    indent +
    headers
      .map((h, i) => p.bold(i === lastIdx ? h : padEndDisplay(h, widths[i])))
      .join('  ')
  const termWidth = resolveTerminalMaxWidth(opts?.maxWidth)
  const prefixWidth =
    displayWidth(indent) +
    (lastIdx > 0
      ? widths.slice(0, lastIdx).reduce((sum, w) => sum + w + 2, 0)
      : 0)
  const sepCapWidth = termWidth ? Math.min(termWidth, 108) : undefined
  const sepLastWidth = sepCapWidth
    ? Math.max(
        displayWidth(headers[lastIdx]),
        Math.min(widths[lastIdx], Math.max(12, sepCapWidth - prefixWidth)),
      )
    : Math.min(widths[lastIdx], 64)
  const sepLine =
    indent +
    p.dim(
      widths
        .map((w, i) => '─'.repeat(Math.max(2, i === lastIdx ? sepLastWidth : w)))
        .join('  '),
    )

  const availLastWidth = termWidth ? Math.max(24, termWidth - prefixWidth) : undefined
  const bodyLines: string[] = []
  const hangingPad = ' '.repeat(prefixWidth)

  for (const row of clippedRows) {
    const prefix =
      indent +
      (lastIdx > 0
        ? row
            .slice(0, lastIdx)
            .map((cell, i) => padEndDisplay(cell, widths[i]))
            .join('  ') + '  '
        : '')
    const lastCell = row[lastIdx] ?? ''
    if (availLastWidth && displayWidth(lastCell) > availLastWidth) {
      const wrapped = wrapTextDisplay(lastCell, availLastWidth)
      bodyLines.push(prefix + wrapped[0])
      for (let k = 1; k < wrapped.length; k++) {
        bodyLines.push(hangingPad + wrapped[k])
      }
    } else {
      bodyLines.push(prefix + lastCell)
    }
  }

  return [headerLine, sepLine, ...bodyLines]
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

export function formatStatusCell(val: unknown, p: Palette): string {
  if (typeof val === 'boolean') return val ? p.green('✓ pass') : p.red('✗ fail')
  const s = String(val ?? '-')
  const low = s.toLowerCase()
  if (
    [
      'ok',
      'pass',
      'passed',
      'online',
      'loaded',
      'healthy',
      'completed',
      'active',
      'connected',
      'idle',
      'true',
      'up_to_date',
      'success',
      'succeeded',
      'enabled',
      'available',
      'configured',
    ].includes(low)
  ) {
    return p.green(s)
  }
  if (
    [
      'fail',
      'failed',
      'error',
      'offline',
      'rejected',
      'blocked',
      'blocked_min_required',
      'critical',
      'false',
      'unhealthy',
      'taken',
      'unavailable',
    ].includes(low)
  ) {
    return p.red(s)
  }
  if (
    [
      'warn',
      'warning',
      'warn_recommended',
      'not_installed',
      'unreported',
      'degraded',
      'pending',
      'running',
      'skipped',
      'stale',
      'busy',
      'medium',
      'paused',
      'disabled',
      'unconfigured',
    ].includes(low)
  ) {
    return p.yellow(s)
  }
  return s
}

export function formatBytesHuman(bytes: unknown): string {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '-'
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}
